import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultNodeConfig } from './configCache';
import {
  BATTERY_LOW_PCT,
  ChargeTracker,
  HIGH_CHARGE_MS,
  STATUS_CHECK_MS,
  STATUS_MIN_GAP_MS,
  StatusReporter,
  buildStatus,
  changeKey,
  detectEvents,
  initialEventState,
  parseStartReason,
  type NativeSnapshot,
  type StatusInput,
} from './status';
import { TOPIC_EVENT, TOPIC_STATUS } from './outbox';
import { validateFrame } from './protocol';
import { FakeClock, fixture, settle } from './testkit';

const MIN = 60_000;

function input(over: Partial<StatusInput> & { snapshot?: NativeSnapshot } = {}): StatusInput {
  return {
    nowMs: 1_795_300_380_000,
    snapshot: {
      battery: { pct: 78, charging: true, plugged: 'ac', tempC: 33.44, health: 'good' },
      thermalStatus: 'none',
      screenOn: true,
      locked: false,
      net: { type: 'wifi', rssiDbm: -58 },
      device: { model: 'Pixel 7', os: 'Android 17', patch: '2026-11-05' },
      startReason: 'boot',
      sinceBootS: 41,
    },
    app: { version: '0.15.0', build: 215, startedAtMs: 1_795_300_380_000 - 86_400_000 },
    startReason: 'boot',
    configVersion: 8,
    config: defaultNodeConfig(),
    netPath: 'lan',
    screenMode: 'face',
    face: { expression: 'calm', sinceMs: 1_795_299_900_000, fps: 12 },
    outbox: { pending: 0, oldestAgeS: 0 },
    sensorsOn: { mic: false, camera: false, sensors: false },
    ...over,
  };
}

function wrap(payload: unknown) {
  return { ...fixture('fact.node.status'), payload };
}

describe('buildStatus (§3.7)', () => {
  it('produces the fixture shape, and it validates as a node → gateway frame', () => {
    const t = new ChargeTracker();
    t.record(1_795_300_380_000 - 60_000, 78);
    const s = buildStatus(input(), t)!;
    validateFrame(wrap(s), 'node->gw');
    const want = fixture('fact.node.status').payload;
    assert.deepEqual(Object.keys(s).sort(), Object.keys(want).sort());
    assert.deepEqual(s.battery, { pct: 78, charging: true, plugged: 'ac', temp_c: 33.4, health: 'good' });
    assert.deepEqual(s.screen, { on: true, mode: 'face' });
    assert.deepEqual(s.net, { type: 'wifi', rssi_dbm: -58, path: 'lan' });
    assert.deepEqual(s.app, { version: '0.15.0', build: 215, protocol: 1, uptime_s: 86_400, last_start_reason: 'boot' });
    assert.deepEqual(s.device, { model: 'Pixel 7', os: 'Android 17', patch: '2026-11-05', thermal_status: 'none' });
    assert.deepEqual(s.face, { expression: 'calm', since_ms: 1_795_299_900_000, fps: 12 });
    assert.deepEqual(s.sensors_on, { mic: false, camera: false, sensors: false });
    assert.equal(s.config_version, 8);
  });

  it('no battery reading → no status (nothing is invented)', () => {
    assert.equal(buildStatus(input({ snapshot: { screenOn: true } }), new ChargeTracker()), null);
  });

  it('carries the desk screen mode, brightness and dim reason, and validates against the wire schema', () => {
    const s = buildStatus(input({ screenMode: 'dark', screenBrightness: 0.0523, dimReason: 'night' }), new ChargeTracker())!;
    assert.deepEqual(s.screen, { on: true, mode: 'dark', brightness: 0.05, dim_reason: 'night' });
    validateFrame(wrap(s), 'node->gw');
  });

  it('leaves the desk fields out when no desk is running', () => {
    const s = buildStatus(input({ screenBrightness: null, dimReason: null }), new ChargeTracker())!;
    assert.deepEqual(s.screen, { on: true, mode: 'face' });
  });

  it('missing optional parts are left out, not nulled', () => {
    const s = buildStatus(input({ snapshot: { battery: { pct: 50, charging: false } }, face: null, netPath: null }), new ChargeTracker())!;
    assert.deepEqual(s.battery, { pct: 50, charging: false });
    for (const k of ['screen', 'net', 'device', 'face']) assert.ok(!(k in s), k);
    validateFrame(wrap(s), 'node->gw');
  });

  it('reports sensors as the node really has them (the gateway compares with consent)', () => {
    const s = buildStatus(input({ sensorsOn: { mic: true, camera: false, sensors: false } }), new ChargeTracker())!;
    assert.equal(s.sensors_on.mic, true);
  });

  it('parseStartReason falls back to "unknown"', () => {
    assert.equal(parseStartReason('boot'), 'boot');
    assert.equal(parseStartReason('whim'), 'unknown');
    assert.equal(parseStartReason(null), 'unknown');
  });
});

describe('ChargeTracker', () => {
  it('max over 24 h and minutes above the limit (with the gauge tolerance), samples older than 24 h forgotten', () => {
    const t = new ChargeTracker();
    const t0 = 1_795_300_000_000;
    for (let i = 0; i < 10; i++) t.record(t0 + i * MIN, 99); // 99 % for 10 minutes, sampled every minute
    t.record(t0 + 10 * MIN, 81); // within tolerance of an 80 limit
    t.record(t0 + 20 * MIN, 70);
    const s = t.summary(t0 + 30 * MIN, 80);
    assert.equal(s.max_pct_24h, 99);
    assert.equal(s.minutes_above_limit_24h, 10);
    const later = t.summary(t0 + 25 * 3_600_000, 80);
    assert.deepEqual(later, { max_pct_24h: 0, minutes_above_limit_24h: 0 });
  });

  it('a gap with no samples (app killed) is not counted as hours above the limit', () => {
    const t = new ChargeTracker();
    const t0 = 1_795_300_000_000;
    t.record(t0, 95);
    t.record(t0 + 5 * 3_600_000, 50);
    assert.equal(t.summary(t0 + 6 * 3_600_000, 80).minutes_above_limit_24h, 5);
  });

  it('warns once when the level stays at or above 95 % for more than 6 h, and again only after a dip', () => {
    const t = new ChargeTracker();
    const t0 = 1_795_300_000_000;
    t.record(t0, 96);
    assert.equal(t.highChargeAlert(t0 + HIGH_CHARGE_MS), null, 'exactly 6 h is not "more than"');
    t.record(t0 + HIGH_CHARGE_MS + MIN, 97);
    assert.equal(t.highChargeAlert(t0 + HIGH_CHARGE_MS + MIN), 361);
    assert.equal(t.highChargeAlert(t0 + HIGH_CHARGE_MS + 2 * MIN), null, 'once per episode');
    t.record(t0 + HIGH_CHARGE_MS + 3 * MIN, 80);
    t.record(t0 + 2 * HIGH_CHARGE_MS, 96);
    assert.equal(t.highChargeAlert(t0 + 3 * HIGH_CHARGE_MS + MIN), 361);
  });

  it('a dip below 95 % resets the 6 h count (the recalibration to 100 % now and then is not a warning)', () => {
    const t = new ChargeTracker();
    const t0 = 1_795_300_000_000;
    t.record(t0, 100);
    t.record(t0 + 5 * 3_600_000, 94);
    t.record(t0 + 5 * 3_600_000 + MIN, 100);
    assert.equal(t.highChargeAlert(t0 + 8 * 3_600_000), null);
  });
});

describe('detectEvents (§3.8)', () => {
  it('app_started fires once, with the reason and the time since boot', () => {
    const st = initialEventState();
    const t = new ChargeTracker();
    const first = detectEvents(input(), st, t);
    assert.deepEqual(first, [{ kind: 'app_started', reason: 'boot', since_boot_s: 41 }]);
    validateFrame({ ...fixture('fact.node.event'), payload: first[0] }, 'node->gw');
    assert.deepEqual(detectEvents(input(), st, t), []);
  });

  it('unlocked: only on a locked → unlocked transition', () => {
    const st = initialEventState();
    const t = new ChargeTracker();
    detectEvents(input({ snapshot: { battery: { pct: 50, charging: true }, locked: true } }), st, t);
    const out = detectEvents(input({ snapshot: { battery: { pct: 50, charging: true }, locked: false } }), st, t);
    assert.deepEqual(out, [{ kind: 'unlocked' }]);
    assert.deepEqual(detectEvents(input({ snapshot: { battery: { pct: 50, charging: true }, locked: false } }), st, t), []);
  });

  it('thermal: on a change of status, not on the first reading', () => {
    const st = initialEventState();
    const t = new ChargeTracker();
    const snap = (thermalStatus: string): NativeSnapshot => ({ battery: { pct: 50, charging: true }, thermalStatus });
    detectEvents(input({ snapshot: snap('none') }), st, t);
    assert.deepEqual(detectEvents(input({ snapshot: snap('light') }), st, t), [{ kind: 'thermal', status: 'light' }]);
    assert.deepEqual(detectEvents(input({ snapshot: snap('light') }), st, t), []);
    assert.deepEqual(detectEvents(input({ snapshot: snap('none') }), st, t), [{ kind: 'thermal', status: 'none' }]);
  });

  it('battery_low: once per episode while unplugged; re-armed by charging or a recovery above 20 %', () => {
    const st = initialEventState();
    const t = new ChargeTracker();
    const at = (pct: number, charging = false): StatusInput => input({ snapshot: { battery: { pct, charging } } });
    detectEvents(at(50), st, t); // swallow app_started
    assert.deepEqual(detectEvents(at(BATTERY_LOW_PCT), st, t), [{ kind: 'battery_low', pct: BATTERY_LOW_PCT }]);
    assert.deepEqual(detectEvents(at(12), st, t), []);
    assert.deepEqual(detectEvents(at(10, true), st, t), [], 'charging: no alarm, and it re-arms');
    assert.deepEqual(detectEvents(at(14), st, t), [{ kind: 'battery_low', pct: 14 }]);
  });

  it('charge_limit_exceeded carries the minutes at 95 %+', () => {
    const st = initialEventState();
    const t = new ChargeTracker();
    const t0 = 1_795_300_000_000;
    t.record(t0, 100);
    const out = detectEvents(input({ nowMs: t0 + HIGH_CHARGE_MS + 5 * MIN, snapshot: { battery: { pct: 100, charging: true } } }), st, t);
    assert.deepEqual(out.filter((e) => e.kind === 'charge_limit_exceeded'), [{ kind: 'charge_limit_exceeded', minutes: 365 }]);
    for (const e of out) validateFrame({ ...fixture('fact.node.event'), payload: e }, 'node->gw');
  });
});

describe('StatusReporter', () => {
  function rig(read?: () => StatusInput | null) {
    const clock = new FakeClock();
    const sent: Array<{ topic: string; payload: any; at: number }> = [];
    let current = input({ nowMs: clock.now() });
    const reporter = new StatusReporter({
      clock,
      read: async () => (read ? read() : { ...current, nowMs: clock.now() }),
      emit: async (topic, payload) => void sent.push({ topic, payload, at: clock.now() }),
      intervalS: () => 60,
    });
    return {
      clock,
      sent,
      reporter,
      set: (over: Partial<StatusInput>) => (current = { ...current, ...over }),
      statuses: () => sent.filter((s) => s.topic === TOPIC_STATUS),
    };
  }

  it('reports on start (on connect), then every status.interval_s', async () => {
    const r = rig();
    r.reporter.start();
    await settle();
    assert.equal(r.statuses().length, 1);
    await r.clock.advance(59_000);
    assert.equal(r.statuses().length, 1);
    await r.clock.advance(2_000);
    assert.equal(r.statuses().length, 2);
    await r.clock.advance(60_000);
    assert.equal(r.statuses().length, 3);
    r.reporter.stop();
    await r.clock.advance(10 * MIN);
    assert.equal(r.statuses().length, 3, 'stopped means stopped');
  });

  it('app_started goes out once, as an event, ahead of the first status', async () => {
    const r = rig();
    r.reporter.start();
    await settle();
    assert.deepEqual(r.sent.map((s) => s.topic), [TOPIC_EVENT, TOPIC_STATUS]);
    assert.equal(r.sent[0]!.payload.kind, 'app_started');
    await r.clock.advance(5 * MIN);
    assert.equal(r.sent.filter((s) => s.topic === TOPIC_EVENT).length, 1);
  });

  it('a change (unplug) is reported within the check period, never more than once per 5 s', async () => {
    const r = rig();
    r.reporter.start();
    await settle();
    r.set({ snapshot: { ...input().snapshot, battery: { pct: 78, charging: false, plugged: null } } });
    await r.clock.advance(STATUS_CHECK_MS);
    assert.equal(r.statuses().length, 2);
    assert.equal(r.statuses()[1]!.payload.battery.charging, false);
    const times = r.statuses().map((s) => s.at);
    assert.ok(times[1]! - times[0]! >= STATUS_MIN_GAP_MS);
  });

  it('poke() is rate limited: two pokes inside 5 s make one status', async () => {
    const r = rig();
    r.reporter.start();
    await settle();
    r.reporter.poke();
    r.reporter.poke();
    await r.clock.advance(STATUS_MIN_GAP_MS - 1);
    assert.equal(r.statuses().length, 1);
    await r.clock.advance(1);
    assert.equal(r.statuses().length, 2);
  });

  it('every payload it emits is a valid fact.node.status', async () => {
    const r = rig();
    r.reporter.start();
    await r.clock.advance(3 * MIN);
    assert.ok(r.statuses().length >= 3);
    for (const s of r.statuses()) validateFrame(wrap(s.payload), 'node->gw');
  });

  it('without a battery reading it sends no status but keeps trying', async () => {
    let n = 0;
    const r = rig(() => (n++ < 2 ? input({ snapshot: { screenOn: true } }) : input()));
    r.reporter.start();
    await settle();
    assert.equal(r.statuses().length, 0);
    await r.clock.advance(3 * STATUS_CHECK_MS);
    assert.ok(r.statuses().length >= 1);
  });

  it('changeKey covers plug, screen, thermal and network path', () => {
    const base = changeKey(input());
    assert.notEqual(base, changeKey(input({ netPath: 'tailscale' })));
    assert.notEqual(base, changeKey(input({ screenMode: 'dark' })));
    assert.notEqual(base, changeKey(input({ snapshot: { ...input().snapshot, thermalStatus: 'moderate' } })));
    assert.notEqual(base, changeKey(input({ snapshot: { ...input().snapshot, battery: { pct: 78, charging: false } } })));
    assert.equal(base, changeKey(input({ snapshot: { ...input().snapshot, battery: { ...input().snapshot.battery!, pct: 60 } } })), 'the level alone is not a change');
  });
});
