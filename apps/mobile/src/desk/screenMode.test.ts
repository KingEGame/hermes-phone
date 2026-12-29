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

// ── wake on presence (MP-N17, voice spec §5.6) ───────────────────────────────
describe('wake on presence: a label change false → true wakes the screen', () => {
  /** The screen asleep because the PC says away for a long time. */
  function asleep(): DeskScreen {
    const s = new DeskScreen();
    tick(s, { nowMs: NOON, expression: 'away' });
    assert.equal(tick(s, { nowMs: NOON + 1800 * 1000, expression: 'away' }), 'off');
    return s;
  }

  it('someone sits down: nobody → somebody wakes the screen from off, for the touch window', () => {
    const s = asleep();
    const t = NOON + 1900 * 1000;
    assert.equal(s.presence(false, t - 10_000, false), false, 'nobody is not a wake');
    assert.equal(s.presence(true, t, false), true);
    assert.equal(tick(s, { nowMs: t + 1, expression: 'away' }), 'face', 'awake, though the PC still says away');
    assert.equal(tick(s, { nowMs: t + TOUCH_WAKE_MS - 1, expression: 'away' }), 'face');
    assert.equal(tick(s, { nowMs: t + TOUCH_WAKE_MS, expression: 'away' }), 'off', 'then the PC\'s away decides again');
  });

  it('wakes from dark too (away for a short time)', () => {
    const s = new DeskScreen();
    assert.equal(tick(s, { nowMs: NOON, expression: 'away' }), 'dark');
    s.presence(false, NOON + 1000, false);
    assert.equal(s.presence(true, NOON + 12_000, false), true);
    assert.equal(tick(s, { nowMs: NOON + 12_001, expression: 'away' }), 'face');
  });

  it('not in quiet hours: the room stays dark at night', () => {
    const s = new DeskScreen();
    s.presence(false, NOON, true);
    assert.equal(s.presence(true, NOON + 10_000, true), false);
    assert.equal(tick(s, { nowMs: NOON + 10_001, quiet: true }), 'off');
  });

  it('only a CHANGE counts: present → present, absent → absent and the first label of a session do not wake', () => {
    const s = asleep();
    const t = NOON + 1900 * 1000;
    assert.equal(s.presence(true, t, false), false, 'the first label has nothing to change from');
    assert.equal(s.presence(true, t + 10_000, false), false, 'still there');
    assert.equal(tick(s, { nowMs: t + 10_001, expression: 'away' }), 'off');
    assert.equal(s.presence(false, t + 20_000, false), false);
    assert.equal(s.presence(false, t + 30_000, false), false);
  });

  it('unknown (null) is neither a change nor remembered: false → unknown → true still wakes', () => {
    const s = asleep();
    const t = NOON + 1900 * 1000;
    s.presence(false, t, false);
    assert.equal(s.presence(null, t + 10_000, false), false);
    assert.equal(s.presence(null, t + 20_000, false), false);
    assert.equal(s.presence(true, t + 30_000, false), true);
    // and unknown after "present" does not turn it into "absent": leaving and returning is what wakes
    assert.equal(s.presence(null, t + 40_000, false), false);
    assert.equal(s.presence(true, t + 50_000, false), false);
  });

  it('a quiet-hours label is remembered: sitting down at night, then the morning label "present" is no change', () => {
    const s = new DeskScreen();
    s.presence(false, NOON, true);
    s.presence(true, NOON + 1, true); // night: no wake, but remembered as present
    assert.equal(s.presence(true, NOON + 2, false), false);
  });

  it('an ask or a touch still wake it as before', () => {
    const s = asleep();
    s.wake(NOON + 1900 * 1000);
    assert.equal(tick(s, { nowMs: NOON + 1900 * 1000 + 1, expression: 'away' }), 'face');
  });
});
