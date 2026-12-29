import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ABOUT_ITEMS,
  CONSENT_FOOTNOTE,
  CONSENT_KEY,
  CONSENT_TEXT,
  EMPTY_PERMISSIONS,
  NO_LOCAL_CONSENT,
  WIZARD_STEPS,
  consentDraft,
  consentOptions,
  consentSummary,
  enableEntry,
  finishPlan,
  nextStep,
  parseConsent,
  permissionRows,
  permissionsSummary,
  prevStep,
  serializeConsent,
  shouldAutoOpen,
  stepIndex,
  toggleConsent,
  withLocalConsent,
  type PermissionStates,
} from './onboarding';

const perms = (over: Partial<PermissionStates> = {}): PermissionStates => ({ ...EMPTY_PERMISSIONS, ...over });
const ALL: PermissionStates = { mic: 'granted', camera: 'granted', notifications: 'granted', battery: 'granted' };

describe('wizard steps', () => {
  it('goes about → permissions → consent and stops at both ends', () => {
    assert.deepEqual([...WIZARD_STEPS], ['about', 'permissions', 'consent']);
    assert.equal(nextStep('about'), 'permissions');
    assert.equal(nextStep('permissions'), 'consent');
    assert.equal(nextStep('consent'), null);
    assert.equal(prevStep('consent'), 'permissions');
    assert.equal(prevStep('about'), null);
    assert.equal(stepIndex('consent'), 2);
  });

  it('the first screen says what Mate does with each sensor, and that frames stay on the phone', () => {
    assert.deepEqual(ABOUT_ITEMS.map((i) => i.id), ['face', 'voice', 'presence', 'status']);
    assert.match(ABOUT_ITEMS.find((i) => i.id === 'presence')!.text, /Кадры остаются в телефоне/);
  });
});

describe('permission rows', () => {
  it('lists the microphone, camera, notifications and the battery exemption, in that order', () => {
    assert.deepEqual(permissionRows(EMPTY_PERMISSIONS).map((r) => r.id), ['mic', 'camera', 'notifications', 'battery']);
  });

  it('chooses the button from the state: ask, open settings once blocked, nothing when granted', () => {
    const rows = Object.fromEntries(permissionRows(perms({ mic: 'granted', camera: 'blocked', notifications: 'denied' })).map((r) => [r.id, r]));
    assert.equal(rows.mic!.action, 'none');
    assert.equal(rows.mic!.done, true);
    assert.equal(rows.camera!.action, 'settings');
    assert.equal(rows.camera!.done, false);
    assert.equal(rows.notifications!.action, 'request');
    assert.equal(rows.notifications!.value, 'не разрешено');
  });

  it('an unasked permission is asked; the battery list is opened, and only the owner can mark it', () => {
    const fresh = Object.fromEntries(permissionRows(EMPTY_PERMISSIONS).map((r) => [r.id, r]));
    assert.equal(fresh.mic!.action, 'request');
    assert.equal(fresh.mic!.value, 'не запрошено');
    assert.equal(fresh.battery!.action, 'battery');
    assert.equal(fresh.battery!.done, false);
    const marked = permissionRows(perms({ battery: 'granted' })).find((r) => r.id === 'battery')!;
    assert.equal(marked.done, true);
    assert.equal(marked.value, 'отмечено'); // not «разрешено»: Android does not tell
    assert.equal(marked.action, 'battery'); // it can be opened again
  });

  it('counts the done ones', () => {
    assert.equal(permissionsSummary(EMPTY_PERMISSIONS), '0 из 4');
    assert.equal(permissionsSummary(perms({ mic: 'granted', camera: 'denied' })), '1 из 4');
    assert.equal(permissionsSummary(ALL), '4 из 4');
  });
});

describe('consent (decision #127)', () => {
  it('starts off: an explicit yes is the only way to be on', () => {
    assert.deepEqual(consentDraft(NO_LOCAL_CONSENT), { mic: false, camera: false });
    assert.deepEqual(consentDraft({ mic: true, camera: false }), { mic: true, camera: false });
    assert.deepEqual(consentDraft({ mic: null, camera: true }), { mic: false, camera: true });
  });

  it('a switch is usable only once Android allows the sensor', () => {
    const none = consentOptions({ mic: true, camera: true }, perms({ mic: 'granted', camera: 'blocked' }));
    assert.deepEqual(none.map((o) => o.sensor), ['mic', 'camera']);
    assert.equal(none[0]!.available, true);
    assert.equal(none[0]!.on, true);
    assert.equal(none[0]!.hint, null);
    assert.equal(none[1]!.available, false);
    assert.equal(none[1]!.on, false); // a stale yes is not shown as on
    assert.match(none[1]!.hint ?? '', /Сначала разрешите в Android/);
  });

  it('toggling an unavailable sensor on does nothing; off always works', () => {
    const d = { mic: false, camera: false };
    assert.deepEqual(toggleConsent(d, 'camera', true, perms()), { mic: false, camera: false });
    assert.deepEqual(toggleConsent(d, 'mic', true, perms({ mic: 'granted' })), { mic: true, camera: false });
    assert.deepEqual(toggleConsent({ mic: true, camera: true }, 'mic', false, ALL), { mic: false, camera: true });
  });

  it('the text names where the frames stay and that the PC has a say too', () => {
    assert.match(CONSENT_TEXT.camera.text, /Кадры не покидают телефон/);
    assert.match(CONSENT_TEXT.mic.text, /VAD/);
    assert.match(CONSENT_FOOTNOTE, /#127/);
    assert.match(CONSENT_FOOTNOTE, /и здесь, и на ПК/);
  });

  it('«Готово» stores an explicit yes/no for both, switches the node on, and marks the wizard done', () => {
    const plan = finishPlan({ mic: true, camera: false }, ALL);
    assert.deepEqual(plan, { consent: { mic: true, camera: false }, enable: true, onboarded: true });
  });

  it('«Готово» never stores a yes for a sensor Android refuses', () => {
    const plan = finishPlan({ mic: true, camera: true }, perms({ mic: 'granted', camera: 'denied' }));
    assert.deepEqual(plan.consent, { mic: true, camera: false });
    assert.deepEqual(finishPlan({ mic: true, camera: true }, EMPTY_PERMISSIONS).consent, { mic: false, camera: false });
  });

  it('one-line summary', () => {
    assert.equal(consentSummary({ mic: true, camera: false }), 'Микрофон: да · Камера: нет');
  });

  it('storage round trip: only an explicit 1/0 is a decision', () => {
    assert.equal(parseConsent(serializeConsent(true)), true);
    assert.equal(parseConsent(serializeConsent(false)), false);
    assert.equal(parseConsent(null), null);
    assert.equal(parseConsent(undefined), null);
    assert.equal(parseConsent(''), null);
    assert.equal(parseConsent('true'), null);
    assert.deepEqual(CONSENT_KEY, { mic: 'node_consent_mic', camera: 'node_consent_camera' });
  });
});

describe('withLocalConsent', () => {
  const pc = { name: 'cfg', consent: { mic: true, camera: true, sensors: false } };

  it('a refusal on the phone wins over the PC', () => {
    assert.deepEqual(withLocalConsent(pc, { mic: false, camera: true }).consent, { mic: false, camera: true, sensors: false });
    assert.deepEqual(withLocalConsent(pc, { mic: false, camera: false }).consent, { mic: false, camera: false, sensors: false });
  });

  it('never turns a consent on: a yes here does not override a no on the PC', () => {
    const off = { name: 'cfg', consent: { mic: false, camera: false, sensors: false } };
    assert.equal(withLocalConsent(off, { mic: true, camera: true }), off);
  });

  it('a phone that was never asked leaves the PC to decide, and the same object comes back', () => {
    assert.equal(withLocalConsent(pc, NO_LOCAL_CONSENT), pc);
    assert.equal(withLocalConsent(pc, { mic: true, camera: null }), pc);
  });

  it('does not touch the object it was given and keeps the other fields', () => {
    const out = withLocalConsent(pc, { mic: false, camera: null });
    assert.notEqual(out, pc);
    assert.equal(out.name, 'cfg');
    assert.equal(pc.consent.mic, true);
  });
});

describe('entry points', () => {
  it('«Включить Mate» opens the wizard until the owner has been through it', () => {
    assert.equal(enableEntry(false), 'wizard');
    assert.equal(enableEntry(true), 'enable');
  });

  it('the panel opens the wizard by itself only on a first, untried visit with the node off', () => {
    const base = { ready: true, onboarded: false, enabled: false, alreadyOpened: false };
    assert.equal(shouldAutoOpen(base), true);
    assert.equal(shouldAutoOpen({ ...base, ready: false }), false); // flags not read yet
    assert.equal(shouldAutoOpen({ ...base, onboarded: true }), false);
    assert.equal(shouldAutoOpen({ ...base, enabled: true }), false); // set up in Settings before the wizard existed
    assert.equal(shouldAutoOpen({ ...base, alreadyOpened: true }), false); // backed out: no nagging loop
  });
});
