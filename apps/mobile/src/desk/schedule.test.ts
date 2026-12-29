import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultNodeConfig } from '../node/configCache';
import { DAY_BRIGHTNESS, isQuietAt, minutesOfDay, scheduledLevel } from './schedule';

const desk = defaultNodeConfig().desk; // floor 0.05, night max 0.10

describe('quiet hours', () => {
  it('is half-open and may wrap midnight, as the engine reads it', () => {
    assert.equal(isQuietAt('23:00-07:00', 23 * 60), true);
    assert.equal(isQuietAt('23:00-07:00', 7 * 60), false);
    assert.equal(isQuietAt('23:00-07:00', 2 * 60), true);
    assert.equal(isQuietAt('09:00-10:00', 9 * 60 + 30), true);
  });

  it('an empty or malformed window is never quiet', () => {
    assert.equal(isQuietAt('', 0), false);
    assert.equal(isQuietAt('25:00-07:00', 60), false);
  });

  it('minutesOfDay reads the local wall clock', () => {
    const d = new Date(2026, 10, 21, 22, 15, 30);
    assert.equal(minutesOfDay(d.getTime()), 22 * 60 + 15);
  });
});

describe('scheduled level', () => {
  it('uses the day level outside quiet hours and the night maximum inside them', () => {
    assert.equal(scheduledLevel(desk, false), DAY_BRIGHTNESS);
    assert.equal(scheduledLevel(desk, true), desk.brightness_night_max);
  });

  it('never goes below the floor, even when the night maximum is set lower than it', () => {
    const odd = { ...desk, brightness_floor: 0.2, brightness_night_max: 0.1 };
    assert.equal(scheduledLevel(odd, true), 0.2);
  });

  it('stays in 0..1', () => {
    assert.equal(scheduledLevel({ ...desk, brightness_floor: 1.5 }, false), 1);
    assert.equal(scheduledLevel({ ...desk, brightness_night_max: Number.NaN, brightness_floor: 0 }, true), 0);
  });
});
