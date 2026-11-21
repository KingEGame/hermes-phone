import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AWAY_EXPRESSIONS, DeskScreen, TOUCH_WAKE_MS, type ScreenInput } from './screenMode';

const MIN = 60_000;
const NOON = 12 * 60 * MIN;
const desk = { screen_off_when_away_s: 1800, screen_off_in_quiet_hours: true };

/** One tick with defaults: day, calm, no ask, desk config above. */
function tick(s: DeskScreen, over: Partial<ScreenInput> & { nowMs: number }) {
  const input: ScreenInput = { quiet: false, desk, expression: 'calm', askOpen: false, ...over };
  return s.update(input);
}

describe('desk screen state machine', () => {
  it('day, calm: face', () => {
    const s = new DeskScreen();
    assert.equal(tick(s, { nowMs: NOON }), 'face');
  });

  it('quiet hours with screen-off: off', () => {
    const s = new DeskScreen();
    assert.equal(tick(s, { nowMs: NOON, quiet: true }), 'off');
  });

  it('quiet hours with screen-off disabled: dark, not off', () => {
    const s = new DeskScreen();
    const d = { ...desk, screen_off_in_quiet_hours: false };
    assert.equal(tick(s, { nowMs: NOON, quiet: true, desk: d }), 'dark');
  });

  it('an open ask wakes the screen out of quiet hours, and it goes back to off when the ask closes', () => {
    const s = new DeskScreen();
    assert.equal(tick(s, { nowMs: NOON, quiet: true, askOpen: true }), 'face');
    assert.equal(tick(s, { nowMs: NOON + MIN, quiet: true, askOpen: false }), 'off');
  });

  it('a touch wakes the screen for TOUCH_WAKE_MS, then it goes back to sleep', () => {
    const s = new DeskScreen();
    assert.equal(tick(s, { nowMs: NOON, quiet: true }), 'off');
    s.wake(NOON);
    assert.equal(tick(s, { nowMs: NOON + TOUCH_WAKE_MS - 1, quiet: true }), 'face');
    assert.equal(tick(s, { nowMs: NOON + TOUCH_WAKE_MS, quiet: true }), 'off');
  });

  it('away for less than screen_off_when_away_s: dark; for long enough: off', () => {
    const s = new DeskScreen();
    assert.equal(tick(s, { nowMs: NOON, expression: 'away' }), 'dark');
    assert.equal(tick(s, { nowMs: NOON + 1799 * 1000, expression: 'away' }), 'dark');
    assert.equal(tick(s, { nowMs: NOON + 1800 * 1000, expression: 'away' }), 'off');
  });

  it('sleep counts as away, the same way', () => {
    assert.ok(AWAY_EXPRESSIONS.includes('sleep'));
    const s = new DeskScreen();
    tick(s, { nowMs: NOON, expression: 'sleep' });
    assert.equal(tick(s, { nowMs: NOON + 1800 * 1000, expression: 'sleep' }), 'off');
  });

  it('a non-away expression resets the away clock', () => {
    const s = new DeskScreen();
    tick(s, { nowMs: NOON, expression: 'away' });
    tick(s, { nowMs: NOON + 1000 * 1000, expression: 'calm' });
    assert.equal(tick(s, { nowMs: NOON + 1100 * 1000, expression: 'away' }), 'dark');
    assert.equal(tick(s, { nowMs: NOON + 1100 * 1000 + 1800 * 1000, expression: 'away' }), 'off');
  });

  it('a PC that says away wakes for an ask, and goes off again once the ask is gone', () => {
    const s = new DeskScreen();
    tick(s, { nowMs: NOON, expression: 'away' });
    assert.equal(tick(s, { nowMs: NOON + 1800 * 1000, expression: 'away', askOpen: true }), 'face');
    assert.equal(tick(s, { nowMs: NOON + 1801 * 1000, expression: 'away', askOpen: false }), 'off');
  });

  it('screen_off_when_away_s 0 never switches off for being away', () => {
    const s = new DeskScreen();
    const d = { ...desk, screen_off_when_away_s: 0 };
    tick(s, { nowMs: NOON, expression: 'away', desk: d });
    assert.equal(tick(s, { nowMs: NOON + 99999 * 1000, expression: 'away', desk: d }), 'dark');
  });

  it('current reflects the last update', () => {
    const s = new DeskScreen();
    assert.equal(s.current, 'face');
    tick(s, { nowMs: NOON, quiet: true });
    assert.equal(s.current, 'off');
  });
});
