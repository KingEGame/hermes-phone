import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DRIFT_RING, driftOffset, driftStep } from './drift';

describe('drift step (fake clock: elapsed seconds)', () => {
  it('moves once per period, starting at 0', () => {
    assert.equal(driftStep(0, 45), 0);
    assert.equal(driftStep(44.9, 45), 0);
    assert.equal(driftStep(45, 45), 1);
    assert.equal(driftStep(135, 45), 3);
  });

  it('never moves with a period of 0 or less, or with a bad clock', () => {
    assert.equal(driftStep(1000, 0), 0);
    assert.equal(driftStep(1000, -5), 0);
    assert.equal(driftStep(-1, 45), 0);
    assert.equal(driftStep(Number.NaN, 45), 0);
  });
});

describe('drift offset', () => {
  it('stays within ±drift_px on both axes for every step', () => {
    for (let step = -20; step < 60; step++) {
      const { dx, dy } = driftOffset(step, 4);
      assert.ok(Math.abs(dx) <= 4 && Math.abs(dy) <= 4, `step ${step}: ${dx},${dy}`);
    }
  });

  it('visits every ring position, and wraps every 8 steps', () => {
    const seen = new Set<string>();
    for (let step = 0; step < 8; step++) {
      const { dx, dy } = driftOffset(step, 4);
      seen.add(`${dx},${dy}`);
    }
    assert.equal(seen.size, DRIFT_RING.length);
    assert.deepEqual(driftOffset(8, 4), driftOffset(0, 4));
    assert.deepEqual(driftOffset(-1, 4), driftOffset(7, 4));
  });

  it('consecutive steps are different positions', () => {
    for (let step = 0; step < 16; step++) {
      assert.notDeepEqual(driftOffset(step, 4), driftOffset(step + 1, 4));
    }
  });

  it('drift_px 0 means no offset at all', () => {
    assert.deepEqual(driftOffset(3, 0), { dx: 0, dy: 0 });
    assert.deepEqual(driftOffset(3, -2), { dx: 0, dy: 0 });
  });
});
