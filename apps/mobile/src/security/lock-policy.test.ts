import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decideLock, parseLockSettings, RELOCK_AFTER_MS, shouldRelock } from './lock-policy';

describe('decideLock', () => {
  it('prompts only when enabled and the phone can authenticate', () => {
    assert.equal(decideLock(false, { hasHardware: true, enrolled: true }), 'skip');
    assert.equal(decideLock(true, { hasHardware: true, enrolled: true }), 'prompt');
    assert.equal(decideLock(true, { hasHardware: true, enrolled: false }), 'unavailable');
    assert.equal(decideLock(true, { hasHardware: false, enrolled: false }), 'unavailable');
  });
  it('never blocks the operator on a phone without biometrics (fallback is "let it through")', () => {
    // No hardware / nothing enrolled → no prompt can appear, so a send must not hang or fail.
    assert.equal(decideLock(true, { hasHardware: false, enrolled: false }), 'unavailable');
    assert.equal(decideLock(true, { hasHardware: true, enrolled: false }), 'unavailable');
    // A screen lock without fingerprint hardware still answers the prompt (PIN / pattern).
    assert.equal(decideLock(true, { hasHardware: false, enrolled: true }), 'prompt');
  });
});

describe('shouldRelock', () => {
  it('re-locks after five minutes in the background', () => {
    assert.equal(shouldRelock(null, 10), false);
    assert.equal(shouldRelock(0, RELOCK_AFTER_MS - 1), false);
    assert.equal(shouldRelock(0, RELOCK_AFTER_MS), true);
  });
});

describe('parseLockSettings', () => {
  it('defaults every lock off (approve on) and survives bad stored data', () => {
    assert.deepEqual(parseLockSettings(null), {
      lockSend: false,
      lockOpen: false,
      lockApprove: true,
      notifyPreview: false,
    });
    assert.deepEqual(parseLockSettings('{"lockOpen":true}'), {
      lockSend: false,
      lockOpen: true,
      lockApprove: true,
      notifyPreview: false,
    });
    assert.deepEqual(parseLockSettings('nope'), {
      lockSend: false,
      lockOpen: false,
      lockApprove: true,
      notifyPreview: false,
    });
  });
  it('keeps an explicit lockSend / notifyPreview choice (both are opt-in)', () => {
    assert.equal(parseLockSettings('{"lockSend":true}').lockSend, true);
    assert.equal(parseLockSettings('{"notifyPreview":true}').notifyPreview, true);
    assert.equal(parseLockSettings('{"notifyPreview":false}').notifyPreview, false);
  });
  it('keeps an explicit lockApprove choice, and defaults it on for old stored settings', () => {
    assert.equal(parseLockSettings('{"lockApprove":false}').lockApprove, false);
    assert.equal(parseLockSettings('{"lockOpen":false}').lockApprove, true);
  });
  it('ignores junk field types instead of locking the user out', () => {
    const s = parseLockSettings('{"lockSend":"yes","lockOpen":1,"notifyPreview":null}');
    assert.deepEqual(s, { lockSend: false, lockOpen: false, lockApprove: true, notifyPreview: false });
  });
});
