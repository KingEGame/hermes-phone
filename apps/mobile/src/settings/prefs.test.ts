/**
 * Privacy settings: the settings reducer, the notification preview rules and the send gate.
 *
 * The last block reads the native side (Kotlin + strings) because the notification is built while
 * no React code is running: a renamed string or a dropped privacy check there is invisible in the
 * app until a reply lands on a locked phone.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LOCK_SETTINGS, type LockSettings } from '../security/lock-policy';
import {
  PREVIEW_PLACEHOLDER,
  gateSend,
  locksApp,
  notificationBody,
  previewLine,
  reduceSettings,
  stripMarkdown,
} from './prefs';

const settings = (patch: Partial<LockSettings> = {}): LockSettings => ({ ...DEFAULT_LOCK_SETTINGS, ...patch });

const INITIAL = DEFAULT_LOCK_SETTINGS;

describe('reduceSettings', () => {
  it('starts from the defaults: every lock opt-in, previews off', () => {
    assert.deepEqual(INITIAL, { lockSend: false, lockOpen: false, lockApprove: true, notifyPreview: false });
  });

  it('loads the persisted blob and falls back to defaults on junk', () => {
    assert.equal(reduceSettings(INITIAL, { type: 'load', raw: '{"notifyPreview":true,"lockSend":true}' }).notifyPreview, true);
    assert.equal(reduceSettings(INITIAL, { type: 'load', raw: '{"notifyPreview":true,"lockSend":true}' }).lockSend, true);
    assert.deepEqual(reduceSettings(settings({ lockOpen: true }), { type: 'load', raw: 'not json' }), DEFAULT_LOCK_SETTINGS);
  });

  it('flips one switch at a time and ignores keys it does not own', () => {
    const next = reduceSettings(INITIAL, { type: 'set', key: 'notifyPreview', value: true });
    assert.deepEqual(next, { ...DEFAULT_LOCK_SETTINGS, notifyPreview: true });
    assert.equal(next.lockOpen, false);
    const junk = reduceSettings(INITIAL, { type: 'set', key: 'nope' as never, value: true });
    assert.deepEqual(junk, DEFAULT_LOCK_SETTINGS);
    assert.equal('nope' in junk, false);
  });

  it('resets to the defaults', () => {
    assert.deepEqual(
      reduceSettings({ lockSend: true, lockOpen: true, lockApprove: false, notifyPreview: true }, { type: 'reset' }),
      DEFAULT_LOCK_SETTINGS,
    );
  });
});

describe('previewLine', () => {
  it('takes the first readable line of the reply', () => {
    assert.equal(previewLine('Hello\nsecond line'), 'Hello');
    assert.equal(previewLine('\n\n  \nFirst real line\nmore'), 'First real line');
  });

  it('removes markdown instead of showing it in the shade', () => {
    assert.equal(previewLine('## Deploy **done** ✅'), 'Deploy done ✅');
    assert.equal(previewLine('- fixed `bridge.ts` and _polish_'), 'fixed bridge.ts and polish');
    assert.equal(previewLine('> quoted reply'), 'quoted reply');
    assert.equal(previewLine('See [the diff](https://x/y) for details'), 'See the diff for details');
    assert.equal(previewLine('1. first step'), 'first step');
  });

  it('keeps identifiers that merely look like emphasis', () => {
    assert.equal(previewLine('check_session and snake_case_name'), 'check_session and snake_case_name');
  });

  it('caps the line and never returns markdown leftovers', () => {
    const long = `**${'a'.repeat(400)}**`;
    const out = previewLine(long);
    assert.equal(out.length, 160);
    assert.ok(out.endsWith('…'));
    assert.equal(stripMarkdown(''), '');
    assert.equal(previewLine('   '), '');
  });
});

describe('notificationBody', () => {
  const reply = '## Ответ\nBridge is green, 264 tests passed.';

  it('shows only the neutral placeholder by default (previews opt-in)', () => {
    assert.deepEqual(notificationBody(reply, settings(), { locked: false }), {
      preview: false,
      text: 'Hermes replied',
      showTitle: false,
    });
  });

  it('shows the first line, without markdown, when previews are on and the phone is free', () => {
    assert.deepEqual(notificationBody(reply, settings({ notifyPreview: true }), { locked: false }), {
      preview: true,
      text: 'Ответ',
      showTitle: true,
    });
  });

  it('hides the text when the app is locked and the device is locked (privacy > convenience)', () => {
    for (const lock of ['lockOpen', 'lockSend'] as const) {
      const on = settings({ notifyPreview: true, [lock]: true });
      assert.equal(notificationBody(reply, on, { locked: true }).preview, false, lock);
      assert.equal(notificationBody(reply, on, { locked: true }).text, PREVIEW_PLACEHOLDER, lock);
      // Unlocked phone: the same setting shows the text again — it is about the lock screen.
      assert.equal(notificationBody(reply, on, { locked: false }).preview, true, lock);
    }
  });

  it('never falls back to content when the reply is unreadable', () => {
    assert.deepEqual(notificationBody('   \n\n', settings({ notifyPreview: true }), { locked: false }), {
      preview: false,
      text: PREVIEW_PLACEHOLDER,
      showTitle: false,
    });
  });

  it('treats approve-on-PC as not an app lock (it does not hide previews)', () => {
    assert.equal(locksApp(settings({ lockApprove: true })), false);
    assert.equal(notificationBody(reply, settings({ notifyPreview: true }), { locked: true }).preview, true);
  });
});

describe('gateSend', () => {
  const enrolled = { hasHardware: true, enrolled: true };

  it('does not prompt while the switch is off', async () => {
    let asked = 0;
    const ok = await gateSend(settings({ lockSend: false }), enrolled, async () => {
      asked++;
      return true;
    });
    assert.equal(ok, true);
    assert.equal(asked, 0);
  });

  it('blocks the send when the unlock is cancelled — the draft stays on screen', async () => {
    let asked = '';
    const ok = await gateSend(settings({ lockSend: true }), enrolled, async (m) => {
      asked = m;
      return false;
    });
    assert.equal(ok, false);
    assert.match(asked, /Unlock to send/);
  });

  it('lets the message through after a successful unlock', async () => {
    assert.equal(await gateSend(settings({ lockSend: true }), enrolled, async () => true), true);
  });

  it('falls back to sending when the phone cannot authenticate at all', async () => {
    let asked = 0;
    const ok = await gateSend(settings({ lockSend: true }), { hasHardware: false, enrolled: false }, async () => {
      asked++;
      return false;
    });
    assert.equal(ok, true);
    assert.equal(asked, 0);
  });
});

// ── the native side must keep saying the same thing ────────────────────────────────────────────────
const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(HERE, rel), 'utf8');
const ANDROID = '../../modules/hermes-background/android/src/main/java/expo/modules/hermesbackground/';

describe('native notification privacy', () => {
  it('uses the same placeholder string the Kotlin card prints', () => {
    const strings = read('../../modules/hermes-background/android/src/main/res/values/strings.xml');
    assert.match(strings, new RegExp(`<string name="hermes_replied">${PREVIEW_PLACEHOLDER}</string>`));
    const text = read(`${ANDROID}NotificationText.kt`);
    assert.ok(text.includes(`PLACEHOLDER = "${PREVIEW_PLACEHOLDER}"`), 'NotificationText.PLACEHOLDER');
    assert.ok(text.includes('MAX = 160'), 'the same 160-character cap as PREVIEW_MAX');
  });

  it('asks the service-side prefs before it puts text on the card', () => {
    const service = read(`${ANDROID}HermesBridgeService.kt`);
    assert.ok(service.includes('BridgePrefs.privacy('), 'notifyReply reads the privacy prefs');
    assert.ok(service.includes('NotificationText.replyPreview('), 'notifyReply builds the body through NotificationText');
    assert.ok(service.includes('isDeviceLocked()'), 'a locked device hides the preview');
    const prefs = read(`${ANDROID}BridgePrefs.kt`);
    assert.ok(prefs.includes('notifyPreview') && prefs.includes('lockSend'), 'privacy flags are persisted for the service');
    const module = read(`${ANDROID}HermesBackgroundModule.kt`);
    assert.ok(module.includes('Function("setPrivacy")'), 'JS can push the flags');
  });
});
