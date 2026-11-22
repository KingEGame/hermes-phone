import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultNodeConfig } from '../node/configCache';
import {
  IDLE_PIXEL,
  PAUSE_HEAVY_FPS,
  SPEAK_CAPPED_PIXEL,
  SPEAK_WHITE_MAX_S,
  THERMAL_LEVEL_FACTOR,
  deskLevel,
  fpsCapForTemp,
  overlayAlpha,
  pixelDim,
} from './dim';
import { DAY_BRIGHTNESS } from './schedule';

const desk = defaultNodeConfig().desk;
const WARN = 38;
const PAUSE = 40;

describe('pixel dim', () => {
  it('draws the idle expressions dimmer and the active ones at full strength', () => {
    for (const e of ['calm', 'away', 'sleep']) assert.equal(pixelDim(e, 0), IDLE_PIXEL, e);
    for (const e of ['thinking', 'joy', 'problem', 'listening']) assert.equal(pixelDim(e, 0), 1, e);
  });

  it('caps a long speaking face, and not a short one', () => {
    assert.equal(pixelDim('speaking', SPEAK_WHITE_MAX_S), 1);
    assert.equal(pixelDim('speaking', SPEAK_WHITE_MAX_S + 0.5), SPEAK_CAPPED_PIXEL);
  });

  it('the cap never raises an already dimmer idle face', () => {
    assert.equal(pixelDim('sleep', 9999), IDLE_PIXEL);
  });
});

describe('desk level', () => {
  it('day, no heat: the day level and no reason', () => {
    assert.deepEqual(deskLevel(desk, false, 30, WARN), { level: DAY_BRIGHTNESS, reason: null });
  });

  it('quiet hours: the night maximum and reason night', () => {
    assert.deepEqual(deskLevel(desk, true, null, WARN), { level: desk.brightness_night_max, reason: 'night' });
  });

  it('above warn_temp_c: multiplied down, reason thermal, never below the floor', () => {
    const hot = deskLevel(desk, false, WARN + 0.1, WARN);
    assert.equal(hot.reason, 'thermal');
    assert.equal(hot.level, Math.max(DAY_BRIGHTNESS * THERMAL_LEVEL_FACTOR, desk.brightness_floor));
    const floored = deskLevel(desk, true, WARN + 5, WARN);
    assert.equal(floored.level, desk.brightness_floor);
  });

  it('exactly at warn_temp_c is not hot (strictly above)', () => {
    assert.equal(deskLevel(desk, false, WARN, WARN).reason, null);
  });

  it('no temperature reading means no thermal dimming', () => {
    assert.equal(deskLevel(desk, false, null, WARN).reason, null);
  });
});

describe('heat frame cap', () => {
  it('drops to 12 fps only above pause_heavy_above_c', () => {
    assert.equal(fpsCapForTemp(PAUSE + 0.1, PAUSE), PAUSE_HEAVY_FPS);
    assert.equal(fpsCapForTemp(PAUSE, PAUSE), null);
    assert.equal(fpsCapForTemp(null, PAUSE), null);
    assert.equal(fpsCapForTemp(Number.NaN, PAUSE), null);
  });
});

describe('overlay alpha', () => {
  it('with hardware brightness the overlay only applies the pixel dim', () => {
    assert.equal(overlayAlpha(1, 0.1, true), 0);
    assert.ok(Math.abs(overlayAlpha(IDLE_PIXEL, 0.1, true) - (1 - IDLE_PIXEL)) < 1e-12);
  });

  it('without hardware brightness the overlay carries the level too', () => {
    assert.ok(Math.abs(overlayAlpha(1, 0.25, false) - 0.75) < 1e-12);
    assert.ok(Math.abs(overlayAlpha(IDLE_PIXEL, 0.5, false) - (1 - 0.3)) < 1e-12);
  });

  it('off is opaque black, and the result stays in 0..1', () => {
    assert.equal(overlayAlpha(0, 0.5, true), 1);
    assert.equal(overlayAlpha(2, 2, false), 0);
    assert.equal(overlayAlpha(-1, -1, false), 1);
  });
});
