/**
 * MATE-A4: the phone's other sensors — consent gate, the two brains (motion, light), what may leave for the PC, the
 * controller on a FAKE phone, the store, the panel rows and the wire. No React, no native.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LiveDesk } from '../../desk/liveDesk';
import type { KV } from '../../bridge/pairing';
import { defaultNodeConfig } from '../configCache';
import { LIVE_PAYLOAD_MAX, SENSORS_TOPIC, SENSOR_LIGHT_BUCKETS, SENSOR_MOTION_STATES, sensorsLiveFrame, utf8Size, validateFrame, type SensorsPayload } from '../protocol';
import { NodeSensorsController, EMPTY_VIEWS, USAGE_EVERY_MS, type SensorsDeps, type SensorsNative, type SensorViews } from './controller';
import { HEARTBEAT_MS, MIN_GAP_MS, NotifTally, SensorsThrottle, buildSensorsPayload, cleanAppLabel, usageStats, EMPTY_PARTS } from './data';
import { NO_SENSOR_CONSENT, PASSIVE_SENSORS, SENSOR_CONSENT_KEY, SENSOR_IDS, gateWhyText, isPassive, mayReportToPc, parseSensorConsent, sensorGate, type SensorConsent, type SensorId } from './gate';
import { EDGES, LightTracker, ambientLevel, bucketFor, LIGHT_BUCKETS } from './light';
import { ENTER_WINDOWS, MOTION_TEXT, MotionTracker, PICKUP_GAP_MS, PICKUP_PEAK, STALE_MS, classifyWindow, validWindow } from './motion';
import { SensorPrefs } from './prefs';
import { extraSensorRows, plural, withExtraRows } from './rows';

const ALL_ON: SensorConsent = { motion: true, light: true, geo: true, notifications: true, calendar: true, usage: true };
const T0 = 1_800_000_000_000;

// ── gate ────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('consent flags fail closed', () => {
  it('only an explicit 1 is yes; absent, 0 and garbage are not', () => {
    assert.equal(parseSensorConsent('1'), true);
    assert.equal(parseSensorConsent('0'), false);
    for (const raw of [null, undefined, '', 'true', 'yes', '2', ' 1', '1 ', 'on']) assert.equal(parseSensorConsent(raw), null, String(raw));
  });

  it('every sensor has its own key, and the six keys are distinct', () => {
    assert.equal(new Set(Object.values(SENSOR_CONSENT_KEY)).size, SENSOR_IDS.length);
    assert.deepEqual(Object.keys(SENSOR_CONSENT_KEY).sort(), [...SENSOR_IDS].sort());
    for (const k of Object.values(SENSOR_CONSENT_KEY)) assert.match(k, /^node_consent_[a-z]+$/);
  });

  it('nothing is allowed until the flags are read, nor while they are off', () => {
    for (const id of SENSOR_IDS) {
      assert.deepEqual(sensorGate(id, { consent: null, pausedUntilMs: null, nowMs: T0, quiet: false }), { allowed: false, why: 'unread' }, id);
      assert.deepEqual(sensorGate(id, { consent: NO_SENSOR_CONSENT, pausedUntilMs: null, nowMs: T0, quiet: false }), { allowed: false, why: 'consent' }, id);
      assert.equal(sensorGate(id, { consent: { ...ALL_ON, [id]: false }, pausedUntilMs: null, nowMs: T0, quiet: false }).why, 'consent', id);
    }
  });

  it('one flag allows only its own sensor', () => {
    for (const id of SENSOR_IDS) {
      const only = { ...NO_SENSOR_CONSENT, [id]: true };
      for (const other of SENSOR_IDS) assert.equal(sensorGate(other, { consent: only, pausedUntilMs: null, nowMs: T0, quiet: false }).allowed, other === id, `${id}/${other}`);
    }
  });

  it('«Пауза» turns every sensor off, and ends by itself', () => {
    for (const id of SENSOR_IDS) {
      assert.deepEqual(sensorGate(id, { consent: ALL_ON, pausedUntilMs: T0 + 1, nowMs: T0, quiet: false }), { allowed: false, why: 'paused' }, id);
      assert.equal(sensorGate(id, { consent: ALL_ON, pausedUntilMs: T0, nowMs: T0, quiet: false }).allowed, true, 'the end of the window is the end');
      assert.equal(sensorGate(id, { consent: ALL_ON, pausedUntilMs: Number.NaN, nowMs: T0, quiet: false }).allowed, true, 'a garbled pause is no pause');
    }
  });

  it('quiet hours stop the four that listen on their own, not the two the agent asks for', () => {
    for (const id of SENSOR_IDS) {
      const r = sensorGate(id, { consent: ALL_ON, pausedUntilMs: null, nowMs: T0, quiet: true });
      assert.equal(r.allowed, !isPassive(id), id);
      if (!r.allowed) assert.equal(r.why, 'quiet');
    }
    assert.deepEqual([...PASSIVE_SENSORS].sort(), ['light', 'motion', 'notifications', 'usage']);
  });

  it('refusals have words the agent and the owner can read', () => {
    assert.match(gateWhyText('geo', 'consent'), /Геолокация/);
    assert.match(gateWhyText('calendar', 'paused'), /пауз/);
    assert.match(gateWhyText('geo', 'unread'), /ещё не прочитало/);
    assert.equal(gateWhyText('geo', 'ok'), '');
  });
});

describe('what may go to the PC', () => {
  const ok = { allowed: true, why: 'ok' as const };
  const live = { pcConsent: true, linkLive: true, featureLevel: 1 };

  it('needs the phone\'s gate AND the PC\'s consent AND a live link AND a gateway that listens', () => {
    for (const id of PASSIVE_SENSORS) {
      assert.equal(mayReportToPc(id, ok, live), true, id);
      assert.equal(mayReportToPc(id, { allowed: false, why: 'consent' }, live), false, `${id} gate`);
      assert.equal(mayReportToPc(id, ok, { ...live, pcConsent: false }), false, `${id} pc consent`);
      assert.equal(mayReportToPc(id, ok, { ...live, linkLive: false }), false, `${id} link`);
      assert.equal(mayReportToPc(id, ok, { ...live, featureLevel: 0 }), false, `${id} features.sensors`);
    }
  });

  it('geo and calendar never report on their own', () => {
    assert.equal(mayReportToPc('geo', ok, live), false);
    assert.equal(mayReportToPc('calendar', ok, live), false);
  });
});

// ── motion ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe('motion: лежит / в руках / движется', () => {
  const still = { meanDev: 0.02, peakDev: 0.05, n: 5 };
  const held = { meanDev: 0.3, peakDev: 0.7, n: 5 };
  const moving = { meanDev: 1.4, peakDev: 3, n: 5 };
  const lift = { meanDev: 0.6, peakDev: PICKUP_PEAK + 1, n: 5 };

  const feed = (m: MotionTracker, ws: Array<typeof still>, start = T0) => ws.map((w, i) => m.push(w, start + i * 1000));

  it('classifies a window by its mean', () => {
    assert.deepEqual([still, held, moving].map(classifyWindow), ['still', 'held', 'moving']);
    assert.deepEqual([...SENSOR_MOTION_STATES], ['still', 'held', 'moving'], 'the labels are the wire\'s');
    assert.deepEqual(Object.keys(MOTION_TEXT).sort(), [...SENSOR_MOTION_STATES].sort());
  });

  it('refuses a window that cannot be real', () => {
    for (const w of [{ meanDev: NaN, peakDev: 1, n: 1 }, { meanDev: -1, peakDev: 1, n: 1 }, { meanDev: 2, peakDev: 1, n: 1 }, { meanDev: 1, peakDev: 1e6, n: 1 }, { meanDev: 0, peakDev: 0, n: 0 }]) {
      assert.equal(validWindow(w), false, JSON.stringify(w));
      assert.equal(new MotionTracker().push(w, T0), null);
    }
  });

  it('the first window is taken as it is; a change needs two agreeing windows; back to still needs three', () => {
    const m = new MotionTracker();
    assert.equal(m.push(still, T0)?.state, 'still');
    assert.equal(m.push(held, T0 + 1000)?.state, 'still', 'one window is not enough');
    assert.equal(m.push(still, T0 + 2000)?.state, 'still');
    assert.equal(m.push(held, T0 + 3000)?.state, 'still');
    const r = m.push(held, T0 + 4000)!;
    assert.deepEqual([r.state, r.changed], ['held', true]);
    assert.equal(ENTER_WINDOWS, 2);
    assert.equal(m.push(still, T0 + 5000)?.state, 'held');
    assert.equal(m.push(still, T0 + 6000)?.state, 'held');
    assert.equal(m.push(still, T0 + 7000)?.state, 'still');
  });

  it('a lift of a phone that lay still is a pickup, at once, once per ten seconds', () => {
    const m = new MotionTracker();
    feed(m, [still, still, still, still]);
    const u = m.push(lift, T0 + 4000)!;
    assert.deepEqual([u.pickedUp, u.state], [true, 'held'], 'held immediately, not two seconds later');
    // put down, still again, lifted again inside the gap: no second pickup
    feed(m, [still, still, still, still], T0 + 5000);
    assert.equal(m.push(lift, T0 + 9000)!.pickedUp, false, 'rate limited');
    feed(m, [still, still, still, still], T0 + 10_000);
    assert.equal(m.push(lift, T0 + 4000 + PICKUP_GAP_MS + 10_000)!.pickedUp, true, 'after the gap it counts again');
  });

  it('a phone already in a hand is not «picked up»; a bump on the desk is not either', () => {
    const m = new MotionTracker();
    feed(m, [held, held, held, held]);
    assert.equal(m.push(lift, T0 + 5000)!.pickedUp, false, 'was not still before');
    const d = new MotionTracker();
    feed(d, [still, still, still]);
    assert.equal(d.push({ meanDev: 0.5, peakDev: 1.2, n: 5 }, T0 + 3000)!.pickedUp, false, 'peak too small');
    const fresh = new MotionTracker();
    feed(fresh, [still, still]);
    assert.equal(fresh.push(lift, T0 + 2000)!.pickedUp, false, 'not still for long enough to know');
  });

  it('silence makes the state unknown again; reset forgets it but not the rate limit', () => {
    const m = new MotionTracker();
    feed(m, [still, still, still, still]);
    m.push(lift, T0 + 4000);
    assert.equal(m.state(T0 + 4000 + STALE_MS), 'held');
    assert.equal(m.state(T0 + 4001 + STALE_MS), null);
    m.reset();
    assert.equal(m.state(T0 + 4001), null);
    feed(m, [still, still, still, still], T0 + 5000);
    assert.equal(m.push(lift, T0 + 9000)!.pickedUp, false, 'switching the sensor off and on is not a way around the limit');
  });
});

// ── light ───────────────────────────────────────────────────────────────────────────────────────────────────────

describe('light: four buckets with hysteresis', () => {
  it('the plain edges, and the labels are the wire\'s', () => {
    assert.deepEqual([0, 4.9, 5, 59, 60, 999, 1000, 50_000].map((l) => bucketFor(l, null)), ['dark', 'dark', 'dim', 'dim', 'normal', 'normal', 'bright', 'bright']);
    assert.deepEqual([...LIGHT_BUCKETS], [...SENSOR_LIGHT_BUCKETS]);
  });

  it('an edge is not crossed by a hair: it takes a quarter more or less', () => {
    assert.equal(bucketFor(5.5, 'dark'), 'dark');
    assert.equal(bucketFor(6.3, 'dark'), 'dim');
    assert.equal(bucketFor(4.5, 'dim'), 'dim');
    assert.equal(bucketFor(3.6, 'dim'), 'dark');
    assert.equal(bucketFor(1100, 'normal'), 'normal');
    assert.equal(bucketFor(1300, 'normal'), 'bright');
    assert.equal(EDGES.length, 3);
  });

  it('a hand over the sensor (one dark second) does not change the room', () => {
    const t = new LightTracker();
    for (let i = 0; i < 5; i++) t.push(300, T0 + i * 1000);
    const dip = t.push(0, T0 + 5000)!;
    assert.deepEqual([dip.bucket, dip.changed], ['normal', false]);
    for (let i = 6; i < 12; i++) t.push(1, T0 + i * 1000);
    assert.equal(t.bucket(T0 + 12_000)?.bucket, 'dark', 'a lasting change does');
  });

  it('refuses nonsense and goes unknown after silence', () => {
    const t = new LightTracker();
    for (const lux of [NaN, -1, Infinity, 1e9]) assert.equal(t.push(lux, T0), null);
    t.push(40, T0);
    assert.deepEqual(t.bucket(T0 + 1000), { bucket: 'dim', lux: 40 });
    assert.equal(t.bucket(T0 + 60_000), null);
    t.reset();
    assert.equal(t.bucket(T0), null);
  });

  it('the desk level: darker in a dark room, never brighter than the clock asked, never below the floor', () => {
    assert.equal(ambientLevel(0.8, 0.1, null), 0.8, 'sensor off: the clock alone');
    assert.equal(ambientLevel(0.8, 0.1, 'bright'), 0.8);
    assert.equal(ambientLevel(0.8, 0.1, 'normal'), 0.8);
    assert.equal(ambientLevel(0.8, 0.1, 'dim'), 0.8 * 0.8);
    assert.equal(ambientLevel(0.8, 0.1, 'dark'), 0.4);
    assert.equal(ambientLevel(0.15, 0.1, 'dark'), 0.1, 'the floor wins');
    assert.equal(ambientLevel(0.05, 0.1, 'dark'), 0.05, 'never above what was asked');
    assert.equal(ambientLevel(0, 0.1, 'dark'), 0, 'a screen that is off stays off');
  });

  it('the desk reads it: dark room → lower level; sensor off → as before', () => {
    const desk = new LiveDesk();
    desk.setConfig(defaultNodeConfig());
    const base = desk.evaluate(T0, { tempC: null, expression: 'idle' }).level;
    desk.setAmbient('dark');
    const dark = desk.evaluate(T0, { tempC: null, expression: 'idle' }).level;
    assert.ok(dark <= base && dark >= defaultNodeConfig().desk.brightness_floor, `${dark} vs ${base}`);
    desk.setAmbient(null);
    assert.equal(desk.evaluate(T0, { tempC: null, expression: 'idle' }).level, base);
  });
});

// ── what leaves ─────────────────────────────────────────────────────────────────────────────────────────────────

describe('notifications: a count and an app label, never content', () => {
  it('counts by key, groups by app, orders by count then name', () => {
    const t = new NotifTally();
    t.apply({ type: 'snapshot', items: [{ key: 'a', app: 'Telegram' }, { key: 'b', app: 'Telegram' }, { key: 'c', app: 'Почта' }] });
    t.apply({ type: 'posted', key: 'd', app: 'Почта' });
    t.apply({ type: 'posted', key: 'e', app: 'Банк' });
    assert.deepEqual(t.summary(), { total: 5, apps: [{ app: 'Telegram', n: 2 }, { app: 'Почта', n: 2 }, { app: 'Банк', n: 1 }] });
    t.apply({ type: 'removed', key: 'a' });
    assert.equal(t.summary().total, 4);
  });

  it('an update of the same notification does not count twice; a snapshot replaces, not adds', () => {
    const t = new NotifTally();
    t.apply({ type: 'posted', key: 'a', app: 'X' });
    t.apply({ type: 'posted', key: 'a', app: 'X' });
    assert.equal(t.summary().total, 1);
    t.apply({ type: 'snapshot', items: [{ key: 'z', app: 'Y' }] });
    assert.deepEqual(t.summary(), { total: 1, apps: [{ app: 'Y', n: 1 }] });
  });

  it('keeps at most five apps in the summary but counts every notification', () => {
    const t = new NotifTally();
    for (let i = 0; i < 9; i++) t.apply({ type: 'posted', key: `k${i}`, app: `App${i}` });
    const s = t.summary();
    assert.equal(s.total, 9);
    assert.equal(s.apps.length, 5);
  });

  it('is bounded: an app that spams cannot grow the memory', () => {
    const t = new NotifTally();
    for (let i = 0; i < 2000; i++) t.apply({ type: 'posted', key: `k${i}`, app: 'Spam' });
    assert.equal(t.size(), 500);
  });

  it('whatever extra a native event carries (a title, a text, a package) is not kept and cannot be sent', () => {
    const t = new NotifTally();
    const evil = { type: 'posted', key: 'k', app: 'Telegram', title: 'СЕКРЕТ-ЗАГОЛОВОК', text: 'СЕКРЕТ-ТЕКСТ', pkg: 'org.secret.package', extras: { a: 1 } };
    t.apply(evil as never);
    t.apply({ type: 'snapshot', items: [{ key: 's', app: 'Telegram', text: 'СЕКРЕТ-ТЕКСТ' } as never] });
    const payload = buildSensorsPayload({ ...EMPTY_PARTS, notif: t.summary() });
    const wire = JSON.stringify(payload);
    assert.doesNotMatch(wire, /СЕКРЕТ|org\.secret|extras|title|text|pkg/);
    assert.deepEqual(Object.keys(payload!.notif!).sort(), ['apps', 'total']);
    validateFrame(sensorsLiveFrame('n-1', T0, payload!), 'node->gw');
  });

  it('garbled input is ignored: no key, no label, a label of control characters', () => {
    const t = new NotifTally();
    for (const e of [{ type: 'posted', key: '', app: 'X' }, { type: 'posted', key: 'a', app: '' }, { type: 'posted', key: 'a', app: '\u0000\u0007 ' }, { type: 'posted', key: 5, app: 'X' }, { type: 'snapshot', items: 'nope' }, { type: 'what' }]) {
      t.apply(e as never);
    }
    assert.equal(t.size(), 0);
  });

  it('app labels are one clean short line that the wire accepts', () => {
    assert.equal(cleanAppLabel('  Tele\u0000gram\n\tApp  '), 'Tele gram App');
    assert.equal(cleanAppLabel('x'.repeat(40)), 'x'.repeat(24), 'cut at 24, no ellipsis (it is not a name character)');
    assert.equal(cleanAppLabel('😀'.repeat(30)), '', 'an emoji is not a name character');
    assert.equal(cleanAppLabel('я'.repeat(30)), 'я'.repeat(24));
    assert.equal(cleanAppLabel(7), '');
  });

  it('every label it makes passes the gateway rule (letters, digits . - _ and spaces; 1..24; no newline)', () => {
    const raws = ['Gmail (work)', 'AT&T: Messages', 'a/b\\c', '<b>x</b>', 'Gmail\n', '\tx', 'Hi\nbob: секрет 1234', 'Ёж', 'Mail-2', 'com.x', 'x'.repeat(100), 'Очень длинное название приложения!', '😀 Fun 😀', 'a\u2028b', ' . ', '…'];
    for (const raw of raws) {
      const label = cleanAppLabel(raw);
      if (label === '') continue; // nothing usable: the tally leaves it out
      const payload = buildSensorsPayload({ ...EMPTY_PARTS, notif: { total: 1, apps: [{ app: raw, n: 1 }] } })!;
      assert.equal(payload.notif!.apps[0]!.app, label, raw);
      assert.match(label, /^[\p{L}\p{N}_.\- ]{1,24}$/u, raw);
      validateFrame(sensorsLiveFrame('n-1', T0, payload), 'node->gw');
    }
  });
});

describe('usage: three numbers, no names', () => {
  it('clamps to what the wire takes, and refuses numbers that are not numbers', () => {
    assert.deepEqual(usageStats({ windowMin: 60, screenOnMin: 20, switches: 14, longestFocusMin: 9 }), { window_min: 60, screen_on_min: 20, switches: 14, longest_focus_min: 9 });
    assert.deepEqual(usageStats({ windowMin: 60, screenOnMin: 99, switches: 3, longestFocusMin: 70 }), { window_min: 60, screen_on_min: 60, switches: 3, longest_focus_min: 60 });
    assert.equal(usageStats(null), null);
    assert.equal(usageStats({ windowMin: 60, screenOnMin: NaN, switches: 1, longestFocusMin: 1 }), null);
    assert.equal(usageStats({ windowMin: 60, screenOnMin: -1, switches: 1, longestFocusMin: 1 }), null);
  });

  it('whatever extra native says (an app name) is dropped', () => {
    const p = usageStats({ windowMin: 60, screenOnMin: 1, switches: 1, longestFocusMin: 1, topApp: 'Instagram' } as never)!;
    assert.deepEqual(Object.keys(p).sort(), ['longest_focus_min', 'screen_on_min', 'switches', 'window_min']);
  });
});

describe('the frame: only what is allowed, small, and not too often', () => {
  it('has only the parts it was given; nothing at all = no frame', () => {
    assert.equal(buildSensorsPayload(EMPTY_PARTS), null);
    assert.deepEqual(buildSensorsPayload({ ...EMPTY_PARTS, motion: 'held' }), { motion: { state: 'held' } });
    assert.deepEqual(buildSensorsPayload({ ...EMPTY_PARTS, light: { bucket: 'dim', lux: 41.6 } }), { light: { bucket: 'dim', lux: 42 } });
  });

  it('always fits the live-frame limit: the app list shrinks first', () => {
    const apps = Array.from({ length: 5 }, (_, i) => ({ app: `Очень длинное название ${i}`.slice(0, 24), n: 9999 }));
    const p = buildSensorsPayload({
      motion: 'moving', light: { bucket: 'bright', lux: 200_000 },
      notif: { total: 9999, apps }, usage: { window_min: 180, screen_on_min: 180, switches: 9999, longest_focus_min: 180 },
    })!;
    assert.ok(utf8Size(JSON.stringify(p)) <= LIVE_PAYLOAD_MAX, String(utf8Size(JSON.stringify(p))));
    assert.equal(p.notif!.total, 9999, 'the total stays');
    validateFrame(sensorsLiveFrame('n-1', T0, p), 'node->gw');
  });

  it('the total is never below the sum of the apps (the gateway refuses such a frame): the smallest apps are dropped', () => {
    const p = buildSensorsPayload({ ...EMPTY_PARTS, notif: { total: 7, apps: [{ app: 'Telegram', n: 4 }, { app: 'Gmail', n: 3 }, { app: 'Mail', n: 2 }] } })!;
    assert.deepEqual(p.notif, { total: 7, apps: [{ app: 'Telegram', n: 4 }, { app: 'Gmail', n: 3 }] });
    validateFrame(sensorsLiveFrame('n-1', T0, p), 'node->gw');
    const q = buildSensorsPayload({ ...EMPTY_PARTS, notif: { total: 3, apps: [{ app: 'Telegram', n: 4 }] } })!;
    assert.deepEqual(q.notif, { total: 3, apps: [] });
    validateFrame(sensorsLiveFrame('n-1', T0, q), 'node->gw');
    for (let i = 0; i < 60; i++) { // whatever the tally holds, its summary is a frame the gateway takes
      const t = new NotifTally();
      for (let k = 0; k < i * 7; k++) t.apply({ type: 'posted', key: `k${k}`, app: `App ${k % (i + 1)}` });
      const payload = buildSensorsPayload({ ...EMPTY_PARTS, notif: t.summary() });
      if (payload) validateFrame(sensorsLiveFrame('n-1', T0, payload), 'node->gw');
    }
  });

  it('a changed reading goes out after the minimum gap, an unchanged one at the heartbeat', () => {
    const th = new SensorsThrottle();
    const a: SensorsPayload = { motion: { state: 'still' } };
    const b: SensorsPayload = { motion: { state: 'held' } };
    assert.equal(th.due(null, T0), false);
    assert.equal(th.due(a, T0), true, 'the first frame goes at once');
    th.sent(a, T0);
    assert.equal(th.due(a, T0 + MIN_GAP_MS), false, 'the same reading is not repeated');
    assert.equal(th.due(b, T0 + MIN_GAP_MS - 1), false, 'a change waits for the gap');
    assert.equal(th.due(b, T0 + MIN_GAP_MS), true);
    assert.equal(th.due(a, T0 + HEARTBEAT_MS), true, 'but a silent sensor is repeated every minute');
    th.forget();
    assert.equal(th.due(a, T0 + 1), true, 'a new session starts clean');
  });
});

describe('the wire: closed lists at every level', () => {
  const frame = (payload: unknown, over: Record<string, unknown> = {}) => ({ ...sensorsLiveFrame('n-abc-L000001', T0, payload as SensorsPayload), ...over });
  const bad = (f: unknown) => {
    try {
      validateFrame(f, 'node->gw');
    } catch (e) {
      return (e as Error).message;
    }
    return null;
  };

  it('a full payload passes, and so does a partial one', () => {
    validateFrame(frame({ motion: { state: 'held' }, light: { bucket: 'dark', lux: 3 }, notif: { total: 2, apps: [{ app: 'A', n: 2 }] }, usage: { window_min: 60, screen_on_min: 5, switches: 3, longest_focus_min: 2 } }), 'node->gw');
    validateFrame(frame({ light: { bucket: 'dim', lux: 0 } }), 'node->gw');
  });

  it('refuses an empty snapshot: it is not a reading (the gateway refuses it too)', () => {
    for (const p of [{}, { motion: null }, { motion: null, light: null, notif: null, usage: null }]) {
      assert.match(bad(frame(p)) ?? 'PASSED', /at least one reading/, JSON.stringify(p));
    }
  });

  it('refuses a key that could carry content, at every level', () => {
    for (const p of [
      { text: 'hi' }, { title: 'x' }, { body: 'x' }, { package: 'a.b' }, { pkg: 'a.b' }, { position: { lat: 1, lon: 2 } },
      { motion: { state: 'held', x: 1 } }, { light: { bucket: 'dim', lux: 1, raw: [1] } },
      { notif: { total: 1, apps: [], text: 'x' } }, { notif: { total: 1, apps: [{ app: 'A', n: 1, title: 'x' }] } },
      { notif: { total: 1, apps: [{ app: 'A', n: 1, package: 'a.b' }] } },
      { usage: { window_min: 60, screen_on_min: 1, switches: 1, longest_focus_min: 1, top_app: 'X' } },
    ]) {
      // a reading alongside, so that the key (not the lack of a reading) is what is refused
      assert.match(bad(frame({ motion: { state: 'held' }, ...p })) ?? 'PASSED', /not a sensors field/, JSON.stringify(p));
    }
  });

  it('refuses values off the lists and numbers off the ranges', () => {
    for (const p of [
      { motion: { state: 'running' } }, { light: { bucket: 'blinding', lux: 1 } }, { light: { bucket: 'dim', lux: -1 } }, { light: { bucket: 'dim', lux: 1.5 } },
      { notif: { total: 1, apps: Array.from({ length: 6 }, () => ({ app: 'A', n: 1 })) } },
      { notif: { total: 1, apps: [{ app: 'x'.repeat(25), n: 1 }] } }, { notif: { total: 1, apps: [{ app: '', n: 1 }] } },
      { notif: { total: 1, apps: [{ app: 'A', n: 0 }] } }, { notif: { total: 1, apps: ['A'] } },
      { usage: { window_min: 0, screen_on_min: 0, switches: 0, longest_focus_min: 0 } },
      { usage: { window_min: 60, screen_on_min: 181, switches: 0, longest_focus_min: 0 } },
    ]) {
      assert.notEqual(bad(frame(p)), null, JSON.stringify(p));
    }
  });

  it('is a live frame: no seq, at most 768 bytes for this topic (Mate: 512 for the others), the topic is live-capable', () => {
    assert.equal(SENSORS_TOPIC, 'fact.sensor.node');
    assert.equal((frame({}) as { live?: boolean }).live, true);
    assert.match(bad(frame({}, { seq: 3 })) ?? 'PASSED', /live frame has none/);
    const wide = { notif: { total: 9999, apps: Array.from({ length: 5 }, () => ({ app: 'Я'.repeat(24), n: 1999 })) }, usage: { window_min: 180, screen_on_min: 180, switches: 9999, longest_focus_min: 180 }, light: { bucket: 'bright', lux: 200000 }, motion: { state: 'moving' } };
    const size = utf8Size(JSON.stringify(wide));
    assert.ok(size > LIVE_PAYLOAD_MAX && size <= 768, String(size));
    assert.equal(bad(frame(wide)), null, 'over 512 B but within the sensors cap');
    assert.match(bad(frame({ ...wide, pad: 'x'.repeat(300) })) ?? 'PASSED', /at most 768 bytes/);
  });

  it('picked_up is the event and nothing else', () => {
    const ev = (payload: Record<string, unknown>) => ({ type: 'event', topic: 'fact.node.event', id: 'n-abc-000001', ts: T0, seq: 1, payload });
    validateFrame(ev({ kind: 'picked_up' }), 'node->gw');
    assert.match(bad(ev({ kind: 'picked_up', x: 1 })) ?? 'PASSED', /no other field/);
    assert.match(bad(ev({ kind: 'picked_up', lat: 55.7 })) ?? 'PASSED', /no other field/);
  });
});

// ── the controller on a fake phone ──────────────────────────────────────────────────────────────────────────────

interface Rig {
  c: NodeSensorsController;
  native: FakeNative;
  s: {
    consent: SensorConsent | null; pausedUntil: number | null; quiet: boolean; pcConsent: boolean; live: boolean; feature: number; active: boolean; now: number; sendOk: boolean;
  };
  sent: SensorsPayload[];
  pickups: number;
  events: number;
  ambient: Array<string | null>;
  views: SensorViews[];
}

class FakeNative implements SensorsNative {
  motionLightAvailable = true;
  notifAvailable = true;
  usageAvailable = true;
  startResult = 'ok';
  starts: string[][] = [];
  stops = 0;
  notifAccessState: 'granted' | 'denied' | 'unavailable' = 'granted';
  usageAccessState: 'granted' | 'denied' | 'unavailable' = 'granted';
  notifActive: boolean[] = [];
  usageCalls = 0;
  usage: { windowMin: number; screenOnMin: number; switches: number; longestFocusMin: number } | null = { windowMin: 60, screenOnMin: 20, switches: 14, longestFocusMin: 9 };
  sensorHandler: ((e: never) => void) | null = null;
  notifHandler: ((e: never) => void) | null = null;
  startMotionLight(kinds: Array<'motion' | 'light'>): string {
    this.starts.push([...kinds]);
    return this.startResult;
  }
  stopMotionLight(): void {
    this.stops++;
  }
  onSensor(h: (e: never) => void): () => void {
    this.sensorHandler = h;
    return () => (this.sensorHandler = null);
  }
  notifAccess() {
    return this.notifAccessState;
  }
  setNotifActive(on: boolean): void {
    this.notifActive.push(on);
  }
  onNotif(h: (e: never) => void): () => void {
    this.notifHandler = h;
    return () => (this.notifHandler = null);
  }
  usageAccess() {
    return this.usageAccessState;
  }
  usageQuery() {
    this.usageCalls++;
    return this.usage;
  }
  motion(meanDev: number, peakDev: number): void {
    this.sensorHandler?.({ type: 'motion', meanDev, peakDev, n: 5 } as never);
  }
  light(lux: number): void {
    this.sensorHandler?.({ type: 'light', lux } as never);
  }
  notif(e: unknown): void {
    this.notifHandler?.(e as never);
  }
}

function rig(over: Partial<Rig['s']> = {}, nativeOver: Partial<FakeNative> = {}): Rig {
  const native = Object.assign(new FakeNative(), nativeOver);
  const r: Rig = {
    native, sent: [], pickups: 0, events: 0, ambient: [], views: [],
    s: { consent: ALL_ON, pausedUntil: null, quiet: false, pcConsent: true, live: true, feature: 1, active: true, now: T0, sendOk: true, ...over },
    c: undefined as unknown as NodeSensorsController,
  };
  const deps: SensorsDeps = {
    native,
    now: () => r.s.now,
    consent: () => r.s.consent,
    pausedUntil: () => r.s.pausedUntil,
    quiet: () => r.s.quiet,
    pcConsent: () => r.s.pcConsent,
    link: () => ({ live: r.s.live, sensorsFeature: r.s.feature }),
    appActive: () => r.s.active,
    send: (p) => {
      if (!r.s.sendOk) return false;
      r.sent.push(p);
      validateFrame(sensorsLiveFrame('n-1', r.s.now, p), 'node->gw'); // every frame this controller makes is a valid one
      return true;
    },
    emitPickedUp: () => void r.events++,
    onPickup: () => void r.pickups++,
    onAmbient: (b) => void r.ambient.push(b),
    onChange: (v) => void r.views.push(v),
  };
  r.c = new NodeSensorsController(deps);
  return r;
}

/** Advance the fake clock and tick, `n` times a second apart. */
const step = (r: Rig, n = 1, ms = 1000) => {
  for (let i = 0; i < n; i++) {
    r.s.now += ms;
    r.c.tick();
  }
};
const settle = (r: Rig) => step(r, 4); // the motion tracker needs a few still windows before a pickup counts
const stillWindows = (r: Rig, n = 4) => {
  for (let i = 0; i < n; i++) {
    r.native.motion(0.02, 0.05);
    step(r);
  }
};

describe('controller: nothing runs without the owner', () => {
  it('flags not read yet, or all off → no sensor is started, nothing is sent, the views say why', () => {
    for (const consent of [null, NO_SENSOR_CONSENT]) {
      const r = rig({ consent });
      r.c.start();
      step(r, 3);
      assert.deepEqual([r.native.starts.length, r.native.notifActive.length, r.native.usageCalls, r.sent.length], [0, 0, 0, 0]);
      for (const id of PASSIVE_SENSORS) assert.equal(r.c.currentViews()[id].state, consent === null ? 'unread' : 'off', id);
      assert.equal(r.c.reporting(), false);
    }
  });

  it('every sensor starts only on its own flag', () => {
    const only = (id: SensorId) => rig({ consent: { ...NO_SENSOR_CONSENT, [id]: true } });
    const m = only('motion');
    m.c.start();
    assert.deepEqual(m.native.starts, [['motion']]);
    const l = only('light');
    l.c.start();
    assert.deepEqual(l.native.starts, [['light']]);
    const n = only('notifications');
    n.c.start();
    assert.deepEqual(n.native.notifActive, [true]);
    assert.deepEqual(n.native.starts, []);
    const u = only('usage');
    u.c.start();
    assert.equal(u.native.usageCalls, 1);
    const g = only('geo');
    g.c.start();
    assert.deepEqual([g.native.starts.length, g.native.notifActive.length, g.native.usageCalls], [0, 0, 0], 'geo and calendar have no background reader');
  });

  it('a build without the native part has no sensors and says so', () => {
    const r = rig({}, { motionLightAvailable: false, notifAvailable: false, usageAvailable: false });
    assert.equal(r.c.available(), false);
    r.c.start();
    step(r);
    for (const id of PASSIVE_SENSORS) assert.equal(r.c.currentViews()[id].state, 'unavailable', id);
    assert.deepEqual(r.native.starts, []);
  });
});

describe('controller: motion and light', () => {
  it('run only while the app is on screen', () => {
    const r = rig();
    r.c.start();
    assert.deepEqual(r.native.starts.at(-1), ['motion', 'light']);
    r.s.active = false;
    step(r);
    assert.equal(r.native.stops, 1);
    assert.equal(r.c.currentViews().motion.state, 'idle');
    r.s.active = true;
    step(r);
    assert.deepEqual(r.native.starts.at(-1), ['motion', 'light']);
  });

  it('«Пауза» and quiet hours release them within a second; the end of either brings them back', () => {
    const r = rig();
    r.c.start();
    r.s.pausedUntil = r.s.now + 3_600_000;
    step(r);
    assert.equal(r.native.stops, 1);
    assert.equal(r.c.currentViews().motion.state, 'paused');
    assert.equal(r.c.currentViews().light.state, 'paused');
    r.s.pausedUntil = null;
    r.s.quiet = true;
    step(r);
    assert.equal(r.c.currentViews().motion.state, 'quiet');
    r.s.quiet = false;
    step(r);
    assert.deepEqual(r.native.starts.at(-1), ['motion', 'light']);
    assert.equal(r.c.currentViews().motion.state, 'on');
  });

  it('withdrawing one flag restarts the sensor set without it and forgets what it saw', () => {
    const r = rig();
    r.c.start();
    r.native.light(2);
    step(r);
    assert.ok(r.ambient.includes('dark'));
    r.s.consent = { ...ALL_ON, light: false };
    step(r);
    assert.deepEqual(r.native.starts.at(-1), ['motion']);
    assert.equal(r.ambient.at(-1), null, 'the desk is told the light sensor is off');
    r.native.light(500); // a late window after the switch-off is dropped
    assert.equal(r.ambient.at(-1), null);
  });

  it('a pickup wakes the desk even when the PC is not involved, and tells the PC only when it may', () => {
    const local = rig({ pcConsent: false });
    local.c.start();
    stillWindows(local);
    local.native.motion(0.8, 5);
    assert.deepEqual([local.pickups, local.events], [1, 0], 'local effect only: the PC has not consented');
    const wired = rig();
    wired.c.start();
    stillWindows(wired);
    wired.native.motion(0.8, 5);
    assert.deepEqual([wired.pickups, wired.events], [1, 1]);
    const mute = rig({ feature: 0 });
    mute.c.start();
    stillWindows(mute);
    mute.native.motion(0.8, 5);
    assert.deepEqual([mute.pickups, mute.events], [1, 0], 'a gateway that does not list sensors hears nothing');
  });

  it('a pickup with the flag off does nothing at all', () => {
    const r = rig({ consent: { ...ALL_ON, motion: false } });
    r.c.start();
    r.native.motion(0.8, 5);
    assert.deepEqual([r.pickups, r.events], [0, 0]);
  });

  it('a start the system refuses is not retried until the app is resumed', () => {
    const r = rig({}, { startResult: 'blocked:no_sensor' });
    r.c.start();
    step(r, 5);
    assert.equal(r.native.starts.length, 1, 'one attempt, no loop');
    assert.equal(r.c.currentViews().motion.state, 'blocked');
    r.native.startResult = 'ok';
    r.c.onApp(true);
    assert.equal(r.native.starts.length, 2);
    assert.equal(r.c.currentViews().motion.state, 'on');
  });

  it('what it reports: the labels, once the link, the PC and the gateway all say yes', () => {
    const r = rig();
    r.c.start();
    stillWindows(r);
    r.native.light(300);
    step(r);
    const last = r.sent.at(-1)!;
    assert.deepEqual(last.motion, { state: 'still' });
    assert.deepEqual(last.light, { bucket: 'normal', lux: 300 });
    assert.equal(r.c.reporting(), true);
    assert.equal(r.c.control().on().sensors, true);
    assert.equal(r.c.control().on().mic, false, 'this controller owns no microphone');
  });

  it('nothing goes out while the PC has not consented, the gateway does not list sensors, or the link is down', () => {
    for (const over of [{ pcConsent: false }, { feature: 0 }, { live: false }]) {
      const r = rig(over);
      r.c.start();
      stillWindows(r);
      step(r, 3);
      assert.equal(r.sent.length, 0, JSON.stringify(over));
      assert.equal(r.c.reporting(), false);
    }
  });
});

describe('controller: notifications', () => {
  const snapshot = { type: 'snapshot', items: [{ key: 'a', app: 'Telegram' }, { key: 'b', app: 'Telegram' }, { key: 'c', app: 'Почта' }] };

  it('listen only while they can be reported and Android has granted the access; counts reach the PC', () => {
    const r = rig();
    r.c.start();
    assert.deepEqual(r.native.notifActive, [true]);
    r.native.notif(snapshot);
    r.native.notif({ type: 'posted', key: 'd', app: 'Почта' });
    step(r, 6); // the first frame (usage) went out at start; a changed reading waits for the minimum gap
    assert.deepEqual(r.sent.at(-1)!.notif, { total: 4, apps: [{ app: 'Telegram', n: 2 }, { app: 'Почта', n: 2 }] });
    assert.equal(r.c.currentViews().notifications.state, 'on');
    assert.equal(r.c.currentViews().notifications.reporting, true);
  });

  it('without the Android access the owner is asked, and nothing is switched on', () => {
    const r = rig({}, { notifAccessState: 'denied' });
    r.c.start();
    step(r, 3);
    assert.deepEqual(r.native.notifActive, []);
    assert.equal(r.c.currentViews().notifications.state, 'permission');
  });

  it('while the PC cannot hear them, the listener is off (they have no use on the phone)', () => {
    for (const over of [{ pcConsent: false }, { feature: 0 }, { live: false }]) {
      const r = rig(over);
      r.c.start();
      step(r, 2);
      assert.deepEqual(r.native.notifActive, [], JSON.stringify(over));
    }
  });

  it('a withdrawn flag, the pause or a closed link switch the listener off at once and forget every count', () => {
    for (const withdraw of [
      (r: Rig) => (r.s.consent = { ...ALL_ON, notifications: false }),
      (r: Rig) => (r.s.pausedUntil = r.s.now + 60_000),
      (r: Rig) => (r.s.live = false),
      (r: Rig) => (r.s.pcConsent = false),
    ]) {
      const r = rig();
      r.c.start();
      r.native.notif(snapshot);
      step(r, 6);
      assert.ok(r.sent.at(-1)?.notif);
      withdraw(r);
      step(r);
      assert.deepEqual(r.native.notifActive, [true, false]);
      r.native.notif({ type: 'posted', key: 'late', app: 'Late' }); // a late native event is not kept
      const before = r.sent.length;
      r.s.consent = ALL_ON;
      r.s.pausedUntil = null;
      r.s.live = true;
      r.s.pcConsent = true;
      step(r, 7);
      assert.deepEqual(r.native.notifActive, [true, false, true]);
      const after = r.sent.slice(before);
      assert.ok(after.every((p) => p.notif === undefined), 'a fresh session waits for a fresh snapshot: no old counts');
      assert.doesNotMatch(JSON.stringify(after), /Late|Telegram/, 'and no late event');
    }
  });

  it('nothing but a total and app labels is ever sent, whatever native sends', () => {
    const r = rig();
    r.c.start();
    r.native.notif({ type: 'snapshot', items: [{ key: 'a', app: 'Bank', title: 'ВАШ КОД 1234', text: 'не говорите никому', pkg: 'ru.bank' }] });
    step(r, 7);
    const wire = JSON.stringify(r.sent);
    assert.match(wire, /Bank/);
    assert.doesNotMatch(wire, /1234|не говорите|ru\.bank|title|text|pkg/);
  });
});

describe('controller: usage', () => {
  it('asks for the hour every five minutes while it can be reported, and sends three numbers', () => {
    const r = rig();
    r.c.start();
    assert.equal(r.native.usageCalls, 1);
    step(r, 10, 1000);
    assert.equal(r.native.usageCalls, 1, 'not on every tick');
    step(r, 1, USAGE_EVERY_MS);
    assert.equal(r.native.usageCalls, 2);
    assert.deepEqual(r.sent.at(-1)!.usage, { window_min: 60, screen_on_min: 20, switches: 14, longest_focus_min: 9 });
  });

  it('no Android access, flag off, PC silent → no query at all; a bad answer sends nothing', () => {
    const noAccess = rig({}, { usageAccessState: 'denied' });
    noAccess.c.start();
    step(noAccess, 3);
    assert.equal(noAccess.native.usageCalls, 0);
    assert.equal(noAccess.c.currentViews().usage.state, 'permission');
    const off = rig({ consent: { ...ALL_ON, usage: false } });
    off.c.start();
    assert.equal(off.native.usageCalls, 0);
    const bad = rig({}, { usage: null });
    bad.c.start();
    step(bad, 3);
    assert.equal(bad.sent.some((p) => p.usage), false);
  });

  it('a withdrawn flag drops the numbers from the next frame', () => {
    const r = rig();
    r.c.start();
    r.native.motion(0.02, 0.05);
    step(r);
    assert.ok(r.sent.at(-1)!.usage);
    r.s.consent = { ...ALL_ON, usage: false };
    step(r, 6);
    assert.equal(r.sent.at(-1)!.usage, undefined);
  });
});

describe('controller: the channel\'s rules (§6.2)', () => {
  it('stop(\'sensors\') holds everything that goes to the PC, but not the phone\'s own use; resume lets it go on', () => {
    const r = rig();
    r.c.start();
    r.native.notif({ type: 'snapshot', items: [{ key: 'a', app: 'X' }] });
    stillWindows(r);
    const before = r.sent.length;
    r.c.control().stop(['sensors'], 'silent');
    assert.deepEqual(r.native.notifActive.at(-1), false, 'the listener is off at once');
    stillWindows(r, 3);
    assert.equal(r.sent.length, before, 'nothing is sent while held');
    r.native.motion(0.8, 5); // still lifted: the desk still wakes
    assert.equal(r.pickups, 1);
    assert.equal(r.events, 0);
    r.c.control().resume?.();
    step(r, 2);
    assert.ok(r.sent.length > before);
    assert.equal(r.native.notifActive.at(-1), true);
  });

  it('stop of the microphone or the camera is not its business', () => {
    const r = rig();
    r.c.start();
    r.c.control().stop(['mic', 'camera'], 'x');
    stillWindows(r, 2);
    assert.ok(r.sent.length > 0);
  });

  it('the PC withdrawing consent.sensors holds the reporting; granting it again lets it go', () => {
    const r = rig();
    r.c.start();
    stillWindows(r, 2);
    r.c.onConfig(false);
    r.s.pcConsent = false;
    const n = r.sent.length;
    stillWindows(r, 3);
    assert.equal(r.sent.length, n);
    r.s.pcConsent = true;
    r.c.onConfig(true);
    stillWindows(r, 2);
    assert.ok(r.sent.length > n);
  });

  it('dispose releases everything and the late native events are ignored', () => {
    const r = rig();
    r.c.start();
    r.native.notif({ type: 'snapshot', items: [{ key: 'a', app: 'X' }] });
    r.c.dispose();
    assert.equal(r.native.stops, 1);
    assert.equal(r.native.notifActive.at(-1), false);
    assert.equal(r.native.sensorHandler, null);
    assert.equal(r.native.notifHandler, null);
    assert.deepEqual(r.c.currentViews(), EMPTY_VIEWS);
    const n = r.sent.length;
    r.c.tick();
    assert.equal(r.sent.length, n);
    assert.equal(r.c.reporting(), false);
  });

  it('a frame that could not be sent is tried again, not counted as sent', () => {
    const r = rig({ sendOk: false });
    r.c.start();
    stillWindows(r, 2);
    assert.equal(r.sent.length, 0);
    r.s.sendOk = true;
    step(r);
    assert.equal(r.sent.length, 1);
  });
});

// ── the store ───────────────────────────────────────────────────────────────────────────────────────────────────

function memoryKv(initial: Record<string, string> = {}, failGet = false): KV & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: async (k) => {
      if (failGet) throw new Error('keystore locked');
      return data.get(k) ?? null;
    },
    set: async (k, v) => void data.set(k, v),
    del: async (k) => void data.delete(k),
  };
}

describe('the store: flags the owner set, read before anything is allowed', () => {
  it('nothing is allowed before the first read, and a flag is what was saved', async () => {
    const p = new SensorPrefs(memoryKv({ node_consent_motion: '1', node_consent_geo: '0', node_consent_usage: 'garbage' }));
    p.setPausedUntil(null);
    assert.equal(p.getConsent(), null);
    assert.deepEqual(p.gate('motion'), { allowed: false, why: 'unread' });
    await p.load();
    assert.deepEqual(p.getConsent(), { ...NO_SENSOR_CONSENT, motion: true, geo: false });
    assert.equal(p.gate('motion').allowed, true);
    assert.equal(p.gate('geo').allowed, false);
    assert.equal(p.gate('usage').allowed, false, 'garbage is no');
  });

  it('a keystore that cannot be read means off, not on', async () => {
    const p = new SensorPrefs(memoryKv({ node_consent_motion: '1' }, true));
    p.setPausedUntil(null);
    await p.load();
    assert.deepEqual(p.getConsent(), NO_SENSOR_CONSENT);
    assert.equal(p.gate('motion').allowed, false);
  });

  it('an unknown pause is as closed as unread flags', async () => {
    const p = new SensorPrefs(memoryKv({ node_consent_geo: '1' }));
    await p.load();
    assert.deepEqual(p.gate('geo'), { allowed: false, why: 'unread' }, 'the provider has not said whether the pause is on');
    p.setPausedUntil(null);
    assert.equal(p.gate('geo').allowed, true);
    p.setPausedUntil(Date.now() + 60_000);
    assert.deepEqual(p.gate('geo'), { allowed: false, why: 'paused' });
    p.setPausedUntil(Date.now() - 1);
    assert.equal(p.gate('geo').allowed, true, 'a window that has ended is over');
  });

  it('a switch is saved as 1 or 0, and the in-memory flag moves first', async () => {
    const kv = memoryKv();
    const p = new SensorPrefs(kv);
    p.setPausedUntil(null);
    await p.load();
    const saving = p.setConsent('calendar', true);
    assert.equal(p.gate('calendar').allowed, true, 'effective before the write finishes');
    await saving;
    assert.equal(kv.data.get('node_consent_calendar'), '1');
    await p.setConsent('calendar', false);
    assert.equal(kv.data.get('node_consent_calendar'), '0');
    assert.equal(p.gate('calendar').allowed, false);
    await p.setConsent('calendar', null);
    assert.equal(kv.data.has('node_consent_calendar'), false);
  });

  it('a flip that happens while the saved flags are still being read wins over the old value', async () => {
    const kv = memoryKv({ node_consent_light: '1' });
    const p = new SensorPrefs(kv);
    p.setPausedUntil(null);
    const loading = p.load();
    await p.setConsent('light', false);
    await loading;
    assert.equal(p.getConsent()!.light, false);
  });

  it('tells subscribers, and only the subscribed', async () => {
    const p = new SensorPrefs(memoryKv());
    let n = 0;
    const off = p.subscribe(() => n++);
    await p.load();
    p.setPausedUntil(null);
    p.setViews(EMPTY_VIEWS);
    assert.ok(n >= 3);
    const seen = n;
    off();
    p.setPausedUntil(5);
    assert.equal(n, seen);
  });
});

// ── the panel ───────────────────────────────────────────────────────────────────────────────────────────────────

describe('the panel rows', () => {
  const present = { motion: true, light: true, geo: true, notifications: true, calendar: true, usage: true };
  const rows = (consent: SensorConsent | null, views: SensorViews = EMPTY_VIEWS, over: Record<string, unknown> = {}) =>
    extraSensorRows({ consent, pausedUntilMs: null, nowMs: T0, views, present, ...over } as never);
  const by = (rs: ReturnType<typeof rows>, id: string) => rs.find((r) => r.id === id)!;

  it('six rows in the table\'s order, every one always shown', () => {
    assert.deepEqual(rows(NO_SENSOR_CONSENT).map((r) => r.id), ['motion', 'light', 'geo', 'notifications', 'calendar', 'usage']);
  });

  it('off says off; unread says it is waiting; paused says pause; an old APK says it has no such sensor', () => {
    assert.deepEqual(rows(NO_SENSOR_CONSENT).map((r) => r.value), Array(6).fill('выключен'));
    assert.deepEqual(rows(null).map((r) => r.value), Array(6).fill('ждёт настроек'));
    assert.deepEqual(rows(ALL_ON, EMPTY_VIEWS, { pausedUntilMs: T0 + 1 }).map((r) => r.value), Array(6).fill('пауза'));
    const old = extraSensorRows({ consent: ALL_ON, pausedUntilMs: null, nowMs: T0, views: EMPTY_VIEWS, present: { ...present, motion: false } });
    assert.deepEqual([by(old, 'motion').tone, by(old, 'motion').value], ['absent', 'нет в этой сборке']);
  });

  it('geo and calendar are «по запросу» / «готов» once allowed — no live reading exists', () => {
    const r = rows(ALL_ON);
    assert.match(by(r, 'geo').value, /по запросу/);
    assert.equal(by(r, 'calendar').value, 'готов');
    assert.equal(by(r, 'geo').tone, 'idle');
  });

  it('live readings come from the controller\'s views, with «на ПК» when they are being reported', () => {
    const views: SensorViews = {
      motion: { state: 'on', detail: 'held', reporting: true },
      light: { state: 'on', detail: 'dark', reporting: false },
      notifications: { state: 'on', detail: '3', reporting: true },
      usage: { state: 'permission', detail: null, reporting: false },
    };
    const r = rows(ALL_ON, views);
    assert.equal(by(r, 'motion').value, 'в руках · на ПК');
    assert.equal(by(r, 'light').value, 'темно');
    assert.equal(by(r, 'notifications').value, '3 уведомления · на ПК');
    assert.deepEqual([by(r, 'usage').tone, by(r, 'usage').value], ['warn', 'нужно разрешение Android']);
  });

  it('the sensor rows sit before the link row, which stays last', () => {
    const base = [{ id: 'mic' }, { id: 'link' }] as never[];
    assert.deepEqual(withExtraRows(base, rows(NO_SENSOR_CONSENT)).map((r) => r.id), ['mic', 'motion', 'light', 'geo', 'notifications', 'calendar', 'usage', 'link']);
    assert.deepEqual(withExtraRows([{ id: 'mic' }] as never[], rows(NO_SENSOR_CONSENT)).at(-1)!.id, 'usage');
  });

  it('plural', () => {
    assert.deepEqual([0, 1, 2, 4, 5, 11, 12, 21, 22, 25].map((n) => plural(n, 'уведомление', 'уведомления', 'уведомлений')), [
      '0 уведомлений', '1 уведомление', '2 уведомления', '4 уведомления', '5 уведомлений', '11 уведомлений', '12 уведомлений', '21 уведомление', '22 уведомления', '25 уведомлений',
    ]);
  });
});
