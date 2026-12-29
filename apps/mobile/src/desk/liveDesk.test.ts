import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultNodeConfig } from '../node/configCache';
import type { NotifyEvent } from '../node/events';
import { LiveDesk } from './liveDesk';
import { DAY_BRIGHTNESS } from './schedule';
import { TOUCH_WAKE_MS } from './screenMode';

const T0 = new Date(2026, 10, 21, 12, 0, 0).getTime(); // noon, local
const TEN_MIN = 10 * 60_000;

function ask(questionId: string, localExpiresMs: number, urgent = false): NotifyEvent {
  return { type: 'ask', id: `bus:${questionId}`, questionId, text: 'Сделаем?', options: ['Да', 'Нет'], urgent, expiresMs: localExpiresMs, localExpiresMs };
}

function fresh(quietHours = '') {
  const d = new LiveDesk();
  const cfg = defaultNodeConfig();
  cfg.quiet_hours = quietHours;
  d.setConfig(cfg);
  return d;
}

const CALM = { tempC: 30, expression: 'calm' };

describe('live desk', () => {
  it('no view until the clock has run, and none after stop()', () => {
    const d = fresh();
    assert.equal(d.current(), null);
    d.evaluate(T0, CALM);
    assert.notEqual(d.current(), null);
    d.stop();
    assert.equal(d.current(), null);
  });

  it('an open ask keeps the screen awake through quiet hours, until it is closed and the wake lapses', () => {
    const d = fresh('00:00-23:59');
    assert.equal(d.evaluate(T0, CALM).mode, 'off');
    d.onNotify(ask('q1', T0 + TEN_MIN), T0);
    assert.equal(d.evaluate(T0 + 1000, CALM).mode, 'face');
    d.onNotify({ type: 'ask_close', questionId: 'q1', reason: 'answered', choice: 'Да' }, T0 + 2000);
    // The ask's own wake is a touch-length hold: the screen goes back to off once it has lapsed.
    assert.equal(d.evaluate(T0 + 2000 + 1000, CALM).mode, 'face');
    assert.equal(d.evaluate(T0 + TOUCH_WAKE_MS + 2000, CALM).mode, 'off');
  });

  it('an ask that expires on this phone clock stops keeping the screen awake', () => {
    const d = fresh('00:00-23:59');
    d.onNotify(ask('q2', T0 + 5_000), T0);
    assert.equal(d.evaluate(T0 + 4_000, CALM).mode, 'face');
    assert.equal(d.evaluate(T0 + TOUCH_WAKE_MS + 1, CALM).mode, 'off');
  });

  it('an urgent tell wakes the screen, a normal one does not', () => {
    const d = fresh('00:00-23:59');
    const tell = (urgent: boolean): NotifyEvent => ({ type: 'tell', id: 't', text: 'x', urgent, expiresMs: 0, localExpiresMs: T0 + TEN_MIN });
    d.onNotify(tell(false), T0);
    assert.equal(d.evaluate(T0 + 1000, CALM).mode, 'off');
    d.onNotify(tell(true), T0 + 1000);
    assert.equal(d.evaluate(T0 + 2000, CALM).mode, 'face');
  });

  it('the level follows the schedule and the heat, and is 0 while off', () => {
    const d = fresh('23:00-07:00');
    const day = d.evaluate(T0, { tempC: 30, expression: 'thinking' });
    assert.equal(day.reason, null);
    assert.equal(day.level, DAY_BRIGHTNESS);
    const hot = d.evaluate(T0, { tempC: 39, expression: 'thinking' });
    assert.equal(hot.reason, 'thermal');
    assert.ok(hot.level < day.level);
    const quietNow = fresh('00:00-23:59').evaluate(T0, CALM);
    assert.equal(quietNow.mode, 'off', 'quiet hours with screen_off_in_quiet_hours (default on)');
    assert.equal(quietNow.level, 0);
  });

  it('the speaking clock restarts when the face stops speaking', () => {
    const d = fresh();
    assert.equal(d.evaluate(T0, { tempC: 30, expression: 'speaking' }).pixel, 1);
    assert.equal(d.evaluate(T0 + 61_000, { tempC: 30, expression: 'speaking' }).pixel, 0.75);
    assert.equal(d.evaluate(T0 + 62_000, { tempC: 30, expression: 'thinking' }).pixel, 1);
    assert.equal(d.evaluate(T0 + 63_000, { tempC: 30, expression: 'speaking' }).pixel, 1);
  });

  it('reports the heat frame cap above pause_heavy_above_c', () => {
    const d = fresh();
    assert.equal(d.evaluate(T0, { tempC: 41, expression: 'joy' }).fpsCap, 12);
    assert.equal(d.evaluate(T0, { tempC: 35, expression: 'joy' }).fpsCap, null);
  });

  it('presence (MP-N17): someone sitting down wakes a sleeping screen, locally, outside quiet hours', () => {
    const d = fresh();
    const away = { tempC: 30, expression: 'away' };
    assert.equal(d.evaluate(T0, away).mode, 'dark');
    assert.equal(d.evaluate(T0 + 1800_000, away).mode, 'off');
    assert.equal(d.onPresence(false, T0 + 1801_000), false);
    assert.equal(d.onPresence(true, T0 + 1812_000), true);
    assert.equal(d.evaluate(T0 + 1812_001, away).mode, 'face');
    assert.equal(d.evaluate(T0 + 1812_000 + TOUCH_WAKE_MS, away).mode, 'off');
  });

  it('presence in quiet hours does not light the room', () => {
    const d = fresh('00:00-23:59');
    assert.equal(d.evaluate(T0, CALM).mode, 'off');
    d.onPresence(false, T0 + 1000);
    assert.equal(d.onPresence(true, T0 + 11_000), false);
    assert.equal(d.evaluate(T0 + 11_001, CALM).mode, 'off');
  });
});
