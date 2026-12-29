/**
 * Launcher shortcuts: the deep links the home screen accepts, and that the generated
 * `shortcuts.xml` fires exactly those.
 *
 * The second half matters more than it looks: a typo in the plugin's URL (or a renamed action in
 * the parser) is invisible until someone long-presses the icon on a device and nothing happens.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { QUICK_ACTIONS, parseQuickUrl, quickUrl } from './quick';

// The plugin side is plain CommonJS on purpose (it runs inside `npx expo prebuild`).
const shortcuts = require('../../plugins/shortcuts.js') as {
  QUICK_PREFIX: string;
  SHORTCUTS: { id: string; action: string; shortLabel: string; longLabel: string; icon: string }[];
  DRAWABLES: Record<string, string>;
  shortcutUrl: (action: string) => string;
  buildShortcutsXml: (pkg: string) => string;
  buildStringsXml: () => string;
};

describe('parseQuickUrl', () => {
  it('understands every action the app writes into shortcuts.xml', () => {
    for (const s of shortcuts.SHORTCUTS) {
      assert.equal(parseQuickUrl(shortcuts.shortcutUrl(s.action)), s.action);
      assert.equal(parseQuickUrl(quickUrl(s.action as never)), s.action);
    }
  });

  it('is tolerant of the shapes Android actually delivers', () => {
    assert.equal(parseQuickUrl('hermes-phone://quick/new-chat/'), 'new-chat');
    assert.equal(parseQuickUrl('HERMES-PHONE://QUICK/dictate'), 'dictate');
    assert.equal(parseQuickUrl(' hermes-phone://quick/last-chat?ts=1#x '), 'last-chat');
  });

  it('leaves every other link alone', () => {
    const others = [
      null,
      undefined,
      '',
      'hermes-phone://pair?hubUrl=https%3A%2F%2F10.0.0.2%3A8097&code=12345678',
      'hermes-phone://session/abc123',
      'hermes-phone://sessions',
      'hermes-phone://project/hermes-phone',
      'hermes-phone://quick/',
      'hermes-phone://quick/unknown',
      'hermes-phone://quick/new-chat/extra',
      'https://quick/new-chat',
      'hermes-phone:quick/new-chat',
    ];
    for (const url of others) assert.equal(parseQuickUrl(url), null, String(url));
  });

  it('keeps the action list in one order for both sides', () => {
    assert.deepEqual(
      shortcuts.SHORTCUTS.map((s) => s.action),
      [...QUICK_ACTIONS],
    );
  });
});

describe('shortcuts.xml', () => {
  const pkg = 'local.hermes.phone';
  const xml = shortcuts.buildShortcutsXml(pkg);

  it('fires one explicit ACTION_VIEW intent per shortcut', () => {
    const intents = xml.match(/<intent[\s\S]*?\/>/g) ?? [];
    assert.equal(intents.length, shortcuts.SHORTCUTS.length);
    for (const s of shortcuts.SHORTCUTS) {
      const at = xml.indexOf(`android:shortcutId="${s.id}"`);
      assert.ok(at > 0, `missing shortcut ${s.id}`);
      const block = xml.slice(at, xml.indexOf('</shortcut>', at));
      assert.match(block, /android:action="android\.intent\.action\.VIEW"/);
      assert.match(block, new RegExp(`android:targetPackage="${pkg}"`));
      assert.match(block, new RegExp(`android:targetClass="${pkg}\\.MainActivity"`));
      assert.ok(block.includes(`android:data="${shortcuts.shortcutUrl(s.action)}"`), s.id);
      assert.ok(block.includes(`@string/shortcut_${s.id}_short`), s.id);
    }
  });

  it('references only resources the plugin also writes', () => {
    const labels = shortcuts.buildStringsXml();
    for (const m of xml.matchAll(/@string\/([a-z0-9_]+)/g)) {
      assert.ok(labels.includes(`name="${m[1]}"`), `no string resource ${m[1]}`);
    }
    for (const m of xml.matchAll(/@drawable\/([a-z0-9_]+)/g)) {
      assert.ok(m[1] in shortcuts.DRAWABLES, `no drawable ${m[1]}`);
    }
  });

  it('is well-formed enough for aapt (every tag closed, no stray ampersand)', () => {
    assert.equal((xml.match(/<shortcut[\s>]/g) ?? []).length, (xml.match(/<\/shortcut>/g) ?? []).length);
    assert.doesNotMatch(xml, /&(?!amp;|lt;|gt;|quot;)/);
    assert.match(xml, /^<\?xml version="1\.0" encoding="utf-8"\?>\n<shortcuts /);
  });
});
