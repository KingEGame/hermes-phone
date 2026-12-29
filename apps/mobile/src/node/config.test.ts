import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyConfig, defaultNodeConfig, inQuietHours, metaConfigStore } from './configCache';
import { fixture, makeOutbox } from './testkit';

describe('applyConfig', () => {
  it('the fixture config applies cleanly over the defaults', () => {
    const r = applyConfig(defaultNodeConfig(), fixture('node.config').config);
    assert.deepEqual(r.rejected, []);
    assert.deepEqual(r.revoked, []);
    assert.equal(r.config.quiet_hours, '23:00-07:00');
    assert.equal(r.config.desk.brightness_night_max, 0.1);
  });

  it('does not touch its input (atomic: the caller swaps the whole object or none)', () => {
    const prev = defaultNodeConfig();
    const copy = JSON.stringify(prev);
    applyConfig(prev, { desk: { drift_px: 9 }, quiet_hours: '01:00-02:00' });
    assert.equal(JSON.stringify(prev), copy);
  });

  it('rejects per key and keeps the old value: wrong type, out of range, bad quiet_hours', () => {
    const r = applyConfig(defaultNodeConfig(), {
      face: { caption: 'yes' },
      desk: { brightness_floor: 2, drift_px: -1, drift_period_s: 0, screen_off_when_away_s: 60 },
      status: { interval_s: 4.5 },
      charge: { limit_expected_pct: 101, warn_temp_c: 36 },
      thermal: { pause_heavy_above_c: 'hot' },
      quiet_hours: '25:00-07:00',
      consent: { mic: 'true', camera: false },
    });
    assert.deepEqual(r.rejected.sort(), [
      'charge.limit_expected_pct',
      'consent.mic',
      'desk.brightness_floor',
      'desk.drift_period_s',
      'desk.drift_px',
      'face.caption',
      'quiet_hours',
      'status.interval_s',
      'thermal.pause_heavy_above_c',
    ]);
    assert.equal(r.config.desk.screen_off_when_away_s, 60, 'valid keys in the same frame still apply');
    assert.equal(r.config.charge.warn_temp_c, 36);
    assert.equal(r.config.face.caption, true);
    assert.equal(r.config.desk.drift_px, 4);
    assert.equal(r.config.consent.mic, false);
  });

  it('a non-object group is rejected as a whole; unknown groups and keys are ignored', () => {
    const r = applyConfig(defaultNodeConfig(), { desk: 5, whatever: { a: 1 }, status: { interval_s: 30, future_key: 1 } });
    assert.deepEqual(r.rejected, ['desk']);
    assert.equal(r.config.status.interval_s, 30);
    assert.ok(!('whatever' in r.config));
    assert.ok(!('future_key' in r.config.status));
    assert.deepEqual(applyConfig(defaultNodeConfig(), 'garbage').rejected, []);
  });

  it('the presence group (MP-N17): defaults are the spec\'s, ranges are the gateway\'s, the fixture applies cleanly', () => {
    const d = defaultNodeConfig().presence;
    assert.deepEqual(d, { period_present_s: 30, period_absent_s: 10, burst_frames: 5, pose_every: 3, pause_above_c: 40, resume_below_c: 38 });
    const ok = applyConfig(defaultNodeConfig(), fixture('node.config.av').config);
    assert.deepEqual(ok.rejected, []);
    assert.deepEqual(ok.config.presence, d);
    const r = applyConfig(defaultNodeConfig(), {
      presence: { period_present_s: 0, period_absent_s: 3601, burst_frames: 31, pose_every: 0, pause_above_c: 101, resume_below_c: 'cool', period_future: 1 },
    });
    assert.deepEqual(r.rejected.sort(), ['presence.burst_frames', 'presence.pause_above_c', 'presence.period_absent_s', 'presence.period_present_s', 'presence.pose_every', 'presence.resume_below_c']);
    assert.deepEqual(r.config.presence, d, 'every bad key keeps its old value');
    const good = applyConfig(defaultNodeConfig(), { presence: { period_present_s: 45, burst_frames: 8, pause_above_c: 41.5 } });
    assert.deepEqual(good.rejected, []);
    assert.equal(good.config.presence.period_present_s, 45);
    assert.equal(good.config.presence.burst_frames, 8);
    assert.equal(good.config.presence.pause_above_c, 41.5);
    assert.equal(good.config.presence.period_absent_s, 10, 'untouched keys keep their value');
    assert.equal(applyConfig(defaultNodeConfig(), { presence: 3 }).rejected[0], 'presence');
  });

  it('reports consent that went true → false as revoked', () => {
    const on = applyConfig(defaultNodeConfig(), { consent: { mic: true, camera: true, sensors: false } }).config;
    const r = applyConfig(on, { consent: { mic: false, camera: true } });
    assert.deepEqual(r.revoked, ['mic']);
    assert.equal(r.config.consent.camera, true);
    assert.deepEqual(applyConfig(defaultNodeConfig(), { consent: { mic: false } }).revoked, []);
  });

  it('the defaults keep every sensor off', () => {
    assert.deepEqual(defaultNodeConfig().consent, { mic: false, camera: false, sensors: false });
  });
});

describe('config cache', () => {
  it('round-trips through the outbox meta table', async () => {
    const o = await makeOutbox();
    const store = metaConfigStore(o);
    assert.equal(await store.load(), null);
    const config = applyConfig(defaultNodeConfig(), { quiet_hours: '22:00-06:00', diag: { express_ack: true } }).config;
    await store.save({ version: 4, config });
    assert.deepEqual(await store.load(), { version: 4, config });
  });

  it('a corrupt or tampered cache is ignored or sanitised, never trusted', async () => {
    const o = await makeOutbox();
    const store = metaConfigStore(o);
    await o.setMeta('config', '{not json');
    assert.equal(await store.load(), null);
    await o.setMeta('config', JSON.stringify({ version: -3, config: {} }));
    assert.equal(await store.load(), null);
    await o.setMeta('config', JSON.stringify({ version: 2, config: { desk: { drift_px: 'x' }, status: { interval_s: 120 } } }));
    const loaded = await store.load();
    assert.equal(loaded?.version, 2);
    assert.equal(loaded?.config.desk.drift_px, 4);
    assert.equal(loaded?.config.status.interval_s, 120);
  });
});

describe('quiet hours (same rule as the engine: HH:MM-HH:MM, half-open, may wrap midnight)', () => {
  const at = (h: number, m = 0) => h * 60 + m;
  it('a wrapping window', () => {
    assert.equal(inQuietHours('23:00-07:00', at(23)), true);
    assert.equal(inQuietHours('23:00-07:00', at(3)), true);
    assert.equal(inQuietHours('23:00-07:00', at(6, 59)), true);
    assert.equal(inQuietHours('23:00-07:00', at(7)), false, 'end is exclusive');
    assert.equal(inQuietHours('23:00-07:00', at(12)), false);
  });
  it('a same-day window, an empty one, junk', () => {
    assert.equal(inQuietHours('13:00-15:00', at(14)), true);
    assert.equal(inQuietHours('13:00-15:00', at(15)), false);
    assert.equal(inQuietHours('10:00-10:00', at(10)), false);
    assert.equal(inQuietHours('', at(1)), false);
    assert.equal(inQuietHours('nonsense', at(1)), false);
  });
});
