import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NodePresenceNativeEvent } from '../../modules/hermes-background';
import { SENSOR_SILENCE_MS } from './channel';
import { defaultNodeConfig } from './configCache';
import type { LinkInfo } from './events';
import {
  BURST_WATCHDOG_MS,
  HEAT_SAMPLE_MS,
  NodePresenceController,
  heatPaused,
  mergeSensors,
  periodSeconds,
  thermalLevel,
  type CameraState,
  type CameraView,
  type Heat,
  type NativePresence,
} from './presence';
import { eventFrame, validateFrame, type NodeConfig, type NodeEventPayload, type PresencePayload } from './protocol';
import { FakeClock, fixture, makeRig, settle } from './testkit';

const S = 1000;
const MIN = 60 * S;

// ── a fake native camera, a fake clock and a bench around the controller ───────────────
type Burst = { id: number; frames: number; posture: boolean };

function fakeNative() {
  const bursts: Burst[] = [];
  const stops: string[] = [];
  const handlers = new Set<(e: NodePresenceNativeEvent) => void>();
  const native = {
    available: true,
    startResult: 'ok',
    burstResult: 'ok',
    starts: 0,
    bursts,
    stops,
    start() {
      native.starts++;
      return native.startResult;
    },
    stop(reason: string) {
      stops.push(reason);
    },
    burst(id: number, req: { frames: number; posture: boolean }) {
      bursts.push({ id, ...req });
      return native.burstResult;
    },
    onEvent(h: (e: NodePresenceNativeEvent) => void) {
      handlers.add(h);
      return () => handlers.delete(h);
    },
    emit(e: NodePresenceNativeEvent) {
      for (const h of [...handlers]) h(e);
    },
    ready() {
      native.emit({ type: 'state', state: 'ready' });
    },
    /** The labels of the burst the controller just asked for. */
    answer(over: Partial<Extract<NodePresenceNativeEvent, { type: 'burst' }>> = {}) {
      const id = bursts[bursts.length - 1]!.id;
      native.emit({ type: 'camera', open: true });
      native.emit({ type: 'camera', open: false });
      native.emit({ type: 'burst', id, present: true, posture: 'upright', confidence: 0.82, upright_deg: 14.5, frames: 5, burst_ms: 1380, stage: 'pose', reason: '', ...over });
    },
  };
  return native satisfies NativePresence & Record<string, unknown>;
}

const LIVE: LinkInfo = { kind: 'live', sinceMs: 0, skewMs: 0, rttMs: 5, configVersion: 9, features: { audio: 1, tts: 1, presence: 1 } };

function bench(over: { consent?: boolean; active?: boolean; quiet?: string; minutes?: number; heat?: Heat } = {}) {
  const clock = new FakeClock();
  const native = fakeNative();
  const w = { active: over.active ?? true, minutes: over.minutes ?? 12 * 60, heat: over.heat ?? ({ tempC: 30, status: 0 } as Heat), sendOk: true };
  let cfg: NodeConfig = defaultNodeConfig();
  cfg.consent.camera = over.consent ?? true;
  cfg.quiet_hours = over.quiet ?? '';
  const sent: PresencePayload[] = [];
  const events: NodeEventPayload[] = [];
  const results: Array<boolean | null> = [];
  const changes: Array<{ state: CameraState; view: CameraView }> = [];
  const heatReads: number[] = [];
  const ctl = new NodePresenceController({
    native,
    clock,
    config: () => cfg,
    appActive: () => w.active,
    minutesNow: () => w.minutes,
    heat: () => {
      heatReads.push(clock.now());
      return w.heat;
    },
    sendPresence: (p) => {
      if (w.sendOk) sent.push(p);
      return w.sendOk;
    },
    emitEvent: (e) => events.push(e),
    onChange: (state, view) => changes.push({ state, view }),
    onResult: (p) => results.push(p),
  });
  ctl.start();
  return {
    clock,
    native,
    ctl,
    w,
    sent,
    events,
    results,
    changes,
    heatReads,
    cfg: () => cfg,
    setConfig(mutate: (c: NodeConfig) => void) {
      const prev = cfg;
      cfg = JSON.parse(JSON.stringify(cfg)) as NodeConfig;
      mutate(cfg);
      ctl.onConfig(prev, cfg);
    },
    live(info: LinkInfo = LIVE) {
      ctl.onLink(info);
    },
    /** Go live and let the service come up: the state of a node that is working. */
    up() {
      ctl.onLink(LIVE);
      native.ready();
    },
    /** `ms` of wall time in 1 s ticks, the way the provider's interval drives the controller. */
    run(ms: number) {
      for (let t = 0; t < ms; t += S) {
        clock.t += S;
        ctl.tick();
      }
    },
    resume() {
      ctl.onApp(false);
      ctl.onApp(true);
    },
  };
}

describe('presence: when the camera may start (§2.2, §6.2)', () => {
  it('starts only with consent, the gateway feature, a live link and the visible activity', () => {
    const b = bench({ consent: false });
    b.live();
    assert.equal(b.native.starts, 0, 'no consent');
    b.setConfig((c) => (c.consent.camera = true));
    assert.equal(b.native.starts, 1, 'consent arrived: the config change starts it');

    const f = bench();
    f.live({ ...LIVE, features: undefined });
    assert.equal(f.native.starts, 0, 'an older gateway without features: never');
    f.live({ ...LIVE, features: { audio: 1, presence: 0 } });
    assert.equal(f.native.starts, 0);
    f.live();
    assert.equal(f.native.starts, 1);

    const n = bench();
    n.ctl.onLink({ ...LIVE, kind: 'connecting' });
    assert.equal(n.native.starts, 0, 'link not live');

    const g = bench({ active: false });
    g.live();
    assert.equal(g.native.starts, 0, 'the activity is not visible: a camera service cannot be started from the background');
    g.w.active = true;
    g.ctl.onApp(true);
    assert.equal(g.native.starts, 1, 'a resume starts it');
  });

  it('one attempt per resume: a refused start is sensor_blocked once and not retried until the next resume', () => {
    const b = bench();
    b.native.startResult = 'blocked:ForegroundServiceStartNotAllowedException';
    b.live();
    assert.equal(b.native.starts, 1);
    assert.deepEqual(b.events, [{ kind: 'sensor_blocked', sensor: 'camera', reason: 'ForegroundServiceStartNotAllowedException' }]);
    assert.equal(b.ctl.state(), 'blocked');
    for (let i = 0; i < 30; i++) b.run(S);
    assert.equal(b.native.starts, 1, 'no retry loop, however long it waits');
    b.setConfig((c) => (c.presence.period_absent_s = 5));
    b.live();
    assert.equal(b.native.starts, 1);
    b.native.startResult = 'ok';
    b.resume();
    assert.equal(b.native.starts, 2, 'the next resume is the one retry');
    assert.equal(b.events.length, 1, 'the same reason is not reported again');
  });

  it('a start the service refuses later (native event) is the same: blocked, reported once, no loop', () => {
    const b = bench();
    b.live();
    b.native.emit({ type: 'state', state: 'blocked', reason: 'no_permission' });
    assert.deepEqual(b.events, [{ kind: 'sensor_blocked', sensor: 'camera', reason: 'no_permission' }]);
    b.run(60 * S);
    assert.equal(b.native.starts, 1);
    assert.equal(b.native.bursts.length, 0);
  });

  it('`not_visible` is our own guard, not an event for the owner', () => {
    const b = bench();
    b.native.startResult = 'blocked:not_visible';
    b.live();
    assert.equal(b.events.length, 0);
    assert.equal(b.ctl.state(), 'blocked');
  });

  it('the service dying on its own is not restarted until the next resume (START_NOT_STICKY)', () => {
    const b = bench();
    b.up();
    b.native.emit({ type: 'state', state: 'stopped', reason: 'service_gone' });
    assert.deepEqual(b.events.at(-1), { kind: 'sensor_blocked', sensor: 'camera', reason: 'service_gone' });
    b.run(30 * S);
    assert.equal(b.native.starts, 1);
    b.resume();
    assert.equal(b.native.starts, 2);
  });

  it('a long reason is cut to the 64 characters the wire allows, and every event validates', () => {
    const b = bench();
    b.native.startResult = `blocked:${'x'.repeat(100)}`;
    b.live();
    assert.equal((b.events[0] as { reason: string }).reason.length, 64);
    for (const [i, payload] of b.events.entries()) validateFrame(eventFrame({ seq: i + 1, id: `n-3f9c1c2e-${String(i + 1).padStart(6, '0')}`, topic: 'fact.node.event', ts: 1, payload }, false), 'node->gw');
  });
});

describe('presence: the burst loop with a fake camera and a fake clock (§5.1)', () => {
  it('the first burst is due at once; the next one after period_absent_s while nobody is there', () => {
    const b = bench();
    b.up();
    assert.equal(b.native.bursts.length, 1);
    assert.deepEqual(b.native.bursts[0], { id: 1, frames: 5, posture: true });
    b.native.answer({ present: false, posture: null, confidence: 1, upright_deg: null, stage: 'pose' });
    b.run(9 * S);
    assert.equal(b.native.bursts.length, 1, '9 s: not yet');
    b.run(S);
    assert.equal(b.native.bursts.length, 2, '10 s: the absent tempo');
    b.native.answer({ present: false, posture: null, confidence: 1, upright_deg: null });
    b.run(10 * S);
    assert.equal(b.native.bursts.length, 3);
  });

  it('while someone is present the period is period_present_s (30 s)', () => {
    const b = bench();
    b.up();
    b.native.answer(); // present
    b.run(29 * S);
    assert.equal(b.native.bursts.length, 1);
    b.run(S);
    assert.equal(b.native.bursts.length, 2);
    b.native.answer();
    b.run(29 * S);
    assert.equal(b.native.bursts.length, 2);
    b.run(S);
    assert.equal(b.native.bursts.length, 3);
  });

  it('unknown (camera in use) is not "present": it is sampled at the absent tempo', () => {
    const b = bench();
    b.up();
    b.native.answer({ present: null, posture: null, confidence: 0, upright_deg: null, frames: 0, stage: 'none', reason: 'camera_in_use' });
    b.run(10 * S);
    assert.equal(b.native.bursts.length, 2);
  });

  it('the posture is asked for on the 1st, then every 3rd burst, and whenever the last label was not "present"', () => {
    const b = bench();
    b.up();
    const asked: boolean[] = [];
    for (let i = 0; i < 7; i++) {
      asked.push(b.native.bursts.at(-1)!.posture);
      b.native.answer();
      b.run(30 * S);
    }
    // burst index 0 and 3 and 6 are pose bursts; the others follow a "present" label
    assert.deepEqual(asked, [true, false, false, true, false, false, true]);
    // after an absent burst the next one asks for the posture (someone may sit down)
    b.native.answer({ present: false, posture: null, upright_deg: null, confidence: 1 });
    b.run(10 * S);
    assert.equal(b.native.bursts.at(-1)!.posture, true);
  });

  it('burst_frames and pose_every come from the config, and a new tempo applies at once', () => {
    const b = bench();
    b.setConfig((c) => {
      c.presence.burst_frames = 8;
      c.presence.pose_every = 1;
      c.presence.period_present_s = 60;
    });
    b.up();
    assert.deepEqual(b.native.bursts[0], { id: 1, frames: 8, posture: true });
    b.native.answer();
    b.run(30 * S);
    assert.equal(b.native.bursts.length, 1, 'the period is 60 s now');
    b.setConfig((c) => (c.presence.period_present_s = 20));
    b.run(S);
    assert.equal(b.native.bursts.length, 2, 'the shorter period applies at once: the burst is already overdue');
    assert.equal(b.native.bursts[1]!.posture, true, 'pose_every 1: every burst');
  });

  it('no second burst while one is in flight; a late answer of a burst that was given up on is ignored', () => {
    const b = bench();
    b.up();
    b.run(7 * S);
    assert.equal(b.native.bursts.length, 1, 'nothing asked while the first has not answered');
    b.run(2 * S); // past the watchdog
    assert.equal(b.sent.length, 1);
    assert.equal(b.sent[0]!.present, null);
    assert.equal(b.sent[0]!.reason, 'timeout');
    const lateId = b.native.bursts[0]!.id;
    b.native.emit({ type: 'burst', id: lateId, present: true, posture: 'upright', confidence: 0.9, upright_deg: 10, frames: 5, burst_ms: 9000, stage: 'pose', reason: '' });
    assert.equal(b.sent.length, 1, 'the late answer does not make a second frame');
    assert.ok(BURST_WATCHDOG_MS === 8 * S);
  });

  it('a busy native side is waited out for one period, not hammered', () => {
    const b = bench();
    b.up();
    b.native.answer();
    b.run(30 * S);
    assert.equal(b.native.bursts.length, 2);
    b.native.burstResult = 'busy';
    b.native.answer(); // (the previous burst of the fake answered; the next is asked below)
    b.native.burstResult = 'busy';
    b.run(30 * S);
    const asked = b.native.bursts.length;
    b.run(5 * S);
    assert.equal(b.native.bursts.length, asked, 'after a busy answer it waits a whole period');
  });

  it('nothing is sent while the link is down, and no burst is taken for nobody', () => {
    const b = bench();
    b.up();
    b.native.answer();
    b.ctl.onLink({ ...LIVE, kind: 'offline' });
    b.run(120 * S);
    assert.equal(b.native.bursts.length, 1, 'a camera that nobody can hear is not opened');
    assert.equal(b.native.stops.length, 0, 'a short outage keeps the running service; the 65 s rule ends it');
  });

  it('the frame is the §5.2 payload: labels and numbers, validated like the gateway does', () => {
    const b = bench();
    b.up();
    b.native.answer();
    assert.equal(b.sent.length, 1);
    assert.deepEqual(b.sent[0], { present: true, posture: 'upright', confidence: 0.82, upright_deg: 14.5, frames: 5, period_s: 30, burst_ms: 1380, stage: 'pose', reason: '' });
    validateFrame({ type: 'event', topic: 'fact.presence.node', id: 'n-3f9c1c2e-L000001', ts: 1, live: true, payload: b.sent[0] }, 'node->gw');
    assert.deepEqual(b.results, [true]);
  });

  it('absent: period_absent_s in the frame, no posture, no angle', () => {
    const b = bench();
    b.up();
    b.native.answer({ present: false, posture: 'upright', confidence: 0.9, upright_deg: 12, stage: 'pose' });
    assert.deepEqual(b.sent[0], { present: false, posture: null, confidence: 0.9, frames: 5, period_s: 10, burst_ms: 1380, stage: 'pose', reason: '' });
  });

  it('camera in use or a dark frame: present null with the reason — unknown, not absent', () => {
    const b = bench();
    b.up();
    b.native.answer({ present: null, posture: null, confidence: 0, upright_deg: null, frames: 0, burst_ms: 60, stage: 'none', reason: 'camera_in_use' });
    assert.equal(b.sent[0]!.present, null);
    assert.equal(b.sent[0]!.reason, 'camera_in_use');
    assert.equal(b.sent[0]!.posture, null);
    assert.ok(!('upright_deg' in b.sent[0]!));
    validateFrame({ type: 'event', topic: 'fact.presence.node', id: 'n-3f9c1c2e-L000002', ts: 1, live: true, payload: b.sent[0] }, 'node->gw');
    b.run(10 * S);
    b.native.answer({ present: null, posture: null, confidence: 0, upright_deg: null, frames: 0, stage: 'none', reason: 'dark' });
    assert.equal(b.sent[1]!.reason, 'dark');
    assert.deepEqual(b.results, [null, null]);
    assert.equal(b.ctl.view().result, null, 'unknown shows no result on the face');
  });

  it('a label that could not be sent is dropped, never queued', () => {
    const b = bench();
    b.up();
    b.w.sendOk = false;
    b.native.answer();
    assert.equal(b.sent.length, 0);
    b.w.sendOk = true;
    b.run(30 * S);
    b.native.answer();
    assert.equal(b.sent.length, 1, 'only the new label goes out');
  });

  it('a burst the native side refuses (blocked) is a refused start: one event, no loop', () => {
    const b = bench();
    b.native.burstResult = 'blocked:no_permission';
    b.up();
    assert.deepEqual(b.events, [{ kind: 'sensor_blocked', sensor: 'camera', reason: 'no_permission' }]);
    b.run(60 * S);
    assert.equal(b.native.bursts.length, 1);
    assert.equal(b.ctl.state(), 'blocked');
  });
});

describe('presence: heat (§5.1): pause at 40 °C, resume below 38 °C', () => {
  it('heatPaused is a hysteresis, not a threshold', () => {
    const cfg = { pause_above_c: 40, resume_below_c: 38 };
    assert.equal(heatPaused(false, { tempC: 39.9, status: 0 }, cfg), false);
    assert.equal(heatPaused(false, { tempC: 40, status: 0 }, cfg), true, 'at 40 it pauses');
    assert.equal(heatPaused(true, { tempC: 39, status: 0 }, cfg), true, 'between 38 and 40 a paused camera stays paused');
    assert.equal(heatPaused(true, { tempC: 38, status: 0 }, cfg), true, '38.0 is not below 38');
    assert.equal(heatPaused(true, { tempC: 37.9, status: 0 }, cfg), false, 'below 38 it resumes');
    assert.equal(heatPaused(false, { tempC: 39, status: 0 }, cfg), false, 'between 38 and 40 a running camera keeps running');
  });

  it('Android thermal status 2 (MODERATE) pauses, and the status must also be below 2 to resume', () => {
    const cfg = { pause_above_c: 40, resume_below_c: 38 };
    assert.equal(heatPaused(false, { tempC: 30, status: 1 }, cfg), false);
    assert.equal(heatPaused(false, { tempC: 30, status: 2 }, cfg), true);
    assert.equal(heatPaused(true, { tempC: 30, status: 2 }, cfg), true, 'cool battery, hot SoC: still paused');
    assert.equal(heatPaused(true, { tempC: 30, status: 1 }, cfg), false);
    assert.equal(heatPaused(false, { tempC: null, status: null }, cfg), false, 'no reading: never paused');
    assert.equal(heatPaused(true, { tempC: null, status: null }, cfg), false, 'no reading: resumes');
  });

  it('thermalLevel reads the names the native status uses', () => {
    assert.deepEqual(['none', 'light', 'moderate', 'severe', 'critical', 'emergency', 'shutdown'].map(thermalLevel), [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(thermalLevel('unknown'), null);
    assert.equal(thermalLevel(null), null);
    assert.equal(thermalLevel(undefined), null);
  });

  it('the loop pauses at 40 °C, sends nothing while paused, tells the PC once, and resumes below 38 °C', () => {
    const b = bench();
    b.up();
    b.native.answer();
    b.w.heat = { tempC: 40.2, status: 0 };
    b.run(30 * S + HEAT_SAMPLE_MS); // the next burst is due and the reading is 40.2
    assert.equal(b.ctl.state(), 'paused');
    assert.equal(b.native.bursts.length, 1, 'no new burst at 40 °C');
    assert.deepEqual(b.events, [{ kind: 'thermal_pause', sensor: 'camera', temp_c: 40.2 }]);
    validateFrame(eventFrame({ seq: 1, id: 'n-3f9c1c2e-000001', topic: 'fact.node.event', ts: 1, payload: b.events[0]! }, false), 'node->gw');
    assert.equal(b.ctl.view().pause, 'thermal');
    assert.equal(b.ctl.view().result, null);

    b.run(5 * MIN);
    assert.equal(b.native.bursts.length, 1, 'five minutes of heat: still nothing');
    assert.equal(b.events.length, 1, 'the pause is told once, not every sample');

    b.w.heat = { tempC: 38.5, status: 0 }; // cooler, but not below 38
    b.run(2 * HEAT_SAMPLE_MS);
    assert.equal(b.ctl.state(), 'paused');
    b.w.heat = { tempC: 37.9, status: 0 };
    b.run(HEAT_SAMPLE_MS);
    assert.equal(b.native.bursts.length, 2, 'resumed below 38 °C: a burst at once');
    assert.equal(b.ctl.state(), 'ready');
    assert.equal(b.ctl.view().pause, null);
  });

  it('while warm (≥ charge.warn_temp_c, 38 °C) both periods are doubled, in the schedule and in the frame', () => {
    const b = bench({ heat: { tempC: 38.4, status: 0 } });
    b.up();
    b.native.answer(); // present, warm: 60 s
    assert.equal(b.sent[0]!.period_s, 60);
    b.run(59 * S);
    assert.equal(b.native.bursts.length, 1);
    b.run(S);
    assert.equal(b.native.bursts.length, 2);
    b.native.answer({ present: false, posture: null, upright_deg: null });
    assert.equal(b.sent[1]!.period_s, 20);
    assert.equal(periodSeconds(true, defaultNodeConfig().presence, true), 60);
    assert.equal(periodSeconds(false, defaultNodeConfig().presence, true), 20);
    assert.equal(periodSeconds(null, defaultNodeConfig().presence, false), 10);
  });

  it('the heat is read at most every 5 s, not every tick', () => {
    const b = bench();
    b.up();
    b.native.answer();
    b.run(60 * S);
    assert.ok(b.heatReads.length <= 13, `${b.heatReads.length} reads in 60 s`);
    assert.ok(b.heatReads.length >= 10);
  });

  it('a broken heat reader counts as "no reading", not as a crash', () => {
    const b = bench();
    b.w.heat = null as unknown as Heat;
    b.up();
    assert.equal(b.native.bursts.length, 1);
  });

  it('pause_above_c and resume_below_c are the config\'s, and a resume threshold above the pause one cannot make it flap', () => {
    const b = bench();
    b.setConfig((c) => {
      c.presence.pause_above_c = 35;
      c.presence.resume_below_c = 50; // nonsense: clamped to the pause threshold
    });
    b.up();
    b.native.answer();
    b.w.heat = { tempC: 36, status: 0 };
    b.run(30 * S + HEAT_SAMPLE_MS);
    assert.equal(b.ctl.state(), 'paused');
    b.w.heat = { tempC: 36, status: 0 };
    b.run(2 * HEAT_SAMPLE_MS);
    assert.equal(b.ctl.state(), 'paused', 'still above the pause threshold: it must not resume');
  });
});

describe('presence: quiet hours, consent, the 65 s rule (§6.2)', () => {
  it('quiet hours: the camera is released and never opened; it starts again when they end', () => {
    const b = bench({ quiet: '23:00-07:00', minutes: 22 * 60 + 59 });
    b.up();
    assert.equal(b.native.bursts.length, 1);
    b.native.answer();
    b.w.minutes = 23 * 60;
    b.ctl.tick();
    assert.deepEqual(b.native.stops, ['quiet_hours']);
    assert.equal(b.ctl.view().pause, 'quiet_hours');
    b.run(10 * MIN);
    assert.equal(b.native.bursts.length, 1, 'no burst all night');
    assert.equal(b.native.starts, 1);
    b.w.minutes = 7 * 60;
    b.ctl.tick();
    assert.equal(b.native.starts, 2, 'morning: the visible activity starts it again');
    b.native.ready();
    assert.equal(b.native.bursts.length, 2);
  });

  it('a burst that finishes after quiet hours began is not sent', () => {
    const b = bench({ quiet: '23:00-07:00', minutes: 22 * 60 + 59 });
    b.up();
    b.w.minutes = 23 * 60;
    b.ctl.tick();
    b.native.emit({ type: 'burst', id: b.native.bursts[0]!.id, present: true, posture: 'upright', confidence: 0.8, upright_deg: 10, frames: 5, burst_ms: 900, stage: 'pose', reason: '' });
    assert.equal(b.sent.length, 0);
  });

  it('consent turned off releases the camera at once; the camera stays off', () => {
    const b = bench();
    b.up();
    b.setConfig((c) => (c.consent.camera = false));
    assert.deepEqual(b.native.stops, ['consent']);
    assert.equal(b.ctl.state(), 'stopped');
    assert.equal(b.ctl.view().pause, 'off');
    b.run(MIN);
    assert.equal(b.native.bursts.length, 1);
  });

  it('sensors.stop (consent revoked, the PC revoked the pairing) releases the camera synchronously', () => {
    const b = bench();
    b.up();
    assert.equal(b.ctl.sensors.on().camera, true);
    b.ctl.sensors.stop(['camera'], 'consent_revoked');
    assert.deepEqual(b.native.stops, ['consent']);
    assert.equal(b.ctl.sensors.on().camera, false);
    b.ctl.sensors.stop(['mic'], 'revoked'); // not ours
    assert.equal(b.native.stops.length, 1);
  });

  it('the 65 s rule: the camera is released and comes back when the gateway talks again', () => {
    const b = bench();
    b.up();
    b.ctl.sensors.stop(['camera'], 'silent');
    assert.deepEqual(b.native.stops, ['silent']);
    b.run(60 * S);
    assert.equal(b.native.starts, 1, 'stays released while the gateway is silent');
    b.ctl.sensors.resume?.();
    assert.equal(b.native.starts, 2);
    assert.equal(SENSOR_SILENCE_MS, 65 * S);
  });

  it('`resume` after any other stop does nothing', () => {
    const b = bench();
    b.up();
    b.ctl.sensors.stop(['camera'], 'revoked');
    b.ctl.sensors.resume?.();
    assert.equal(b.native.starts, 1);
  });

  it('dispose releases the camera (switching the node off) and ignores the late events', () => {
    const b = bench();
    b.up();
    b.ctl.dispose();
    assert.deepEqual(b.native.stops, ['switched_off']);
    b.native.emit({ type: 'camera', open: true });
    b.run(60 * S);
    assert.equal(b.native.bursts.length, 1);
  });
});

describe('presence: sensors_on.camera and the face glyph (§6.2 rule 8, §6.3)', () => {
  it('cameraOpen is true only while a burst has the camera open', () => {
    const b = bench();
    b.up();
    assert.equal(b.ctl.cameraOpen(), false, 'the service is up, the camera is closed');
    b.native.emit({ type: 'camera', open: true });
    assert.equal(b.ctl.cameraOpen(), true);
    assert.equal(b.ctl.view().burst, true);
    b.native.emit({ type: 'camera', open: false });
    assert.equal(b.ctl.cameraOpen(), false);
  });

  it('the view follows: result near / none, pauses, blocked', () => {
    const b = bench();
    assert.deepEqual(b.ctl.view(), { present: true, burst: false, result: null, pause: null });
    b.up();
    b.native.answer();
    assert.equal(b.ctl.view().result, 'near');
    b.run(30 * S);
    b.native.answer({ present: false, posture: null, upright_deg: null });
    assert.equal(b.ctl.view().result, 'none');
    b.w.heat = { tempC: 41, status: 0 };
    b.run(10 * S + HEAT_SAMPLE_MS);
    assert.equal(b.ctl.view().pause, 'thermal');
    assert.ok(b.changes.some((c) => c.state === 'paused'));

    const blocked = bench();
    blocked.native.startResult = 'blocked:SecurityException';
    blocked.live();
    assert.equal(blocked.ctl.view().pause, 'blocked');
  });

  it('an APK without the native camera does nothing at all', () => {
    const b = bench();
    b.native.available = false;
    b.live();
    b.run(30 * S);
    assert.equal(b.native.starts, 0);
    assert.equal(b.ctl.view().present, false);
  });
});

describe('mergeSensors: the microphone and the camera under one channel', () => {
  const part = (name: 'mic' | 'camera') => {
    const calls: string[] = [];
    return {
      calls,
      control: {
        on: () => ({ mic: name === 'mic', camera: name === 'camera', sensors: false }),
        stop: (names: string[], why: string) => void calls.push(`${name}:${names.join('+')}:${why}`),
        resume: () => void calls.push(`${name}:resume`),
      },
    };
  };

  it('on() is the union; stop and resume reach both', async () => {
    const a = part('mic');
    const c = part('camera');
    const m = mergeSensors(a.control, c.control)!;
    assert.deepEqual(m.on(), { mic: true, camera: true, sensors: false });
    await m.stop(['camera'], 'silent');
    m.resume?.();
    assert.deepEqual(a.calls, ['mic:camera:silent', 'mic:resume']);
    assert.deepEqual(c.calls, ['camera:camera:silent', 'camera:resume']);
  });

  it('one part is returned as it is; none is undefined', () => {
    const a = part('mic');
    assert.equal(mergeSensors(a.control, undefined), a.control);
    assert.equal(mergeSensors(undefined, undefined), undefined);
  });
});

// ── with the real channel: hello, features, the live frame, ack order, the 65 s rule ─────
const FEATURES = { features: { audio: 1, tts: 1, presence: 1 } };
const configAv = (over: Record<string, unknown> = {}, version = 9) => ({ ...fixture('node.config.av'), config_version: version, config: { ...fixture('node.config.av').config, ...over } });
const pong = (r: { clock: FakeClock; ch: { info(): { configVersion: number } } }) => ({ ...fixture('pong'), ts: r.clock.now(), server_time_ms: r.clock.now(), ack_seq: 0, config_version: r.ch.info().configVersion });

async function withChannel() {
  const native = fakeNative();
  const order: string[] = [];
  let ctl!: NodePresenceController;
  let rig!: Awaited<ReturnType<typeof makeRig>>;
  const holder = { active: true };
  const wrapped = {
    ...native,
    available: true,
    onEvent: native.onEvent,
    start: () => native.start(),
    burst: native.burst,
    stop: (why: string) => {
      order.push(`native.stop:${rig.sock().sent.length}`);
      native.stop(why);
    },
  } satisfies NativePresence;
  rig = await makeRig({
    extraCapabilities: ['camera'],
    sensors: { on: () => ctl.sensors.on(), stop: (n, w) => ctl.sensors.stop(n, w), resume: () => ctl.sensors.resume?.() },
  });
  ctl = new NodePresenceController({
    native: wrapped,
    clock: rig.clock,
    config: () => rig.ch.getConfig(),
    appActive: () => holder.active,
    minutesNow: () => 12 * 60,
    heat: () => ({ tempC: 30, status: 0 }),
    sendPresence: (p) => rig.ch.sendPresence(p),
    emitEvent: (e) => void rig.ch.emit('fact.node.event', e),
  });
  rig.events.link.on((l) => ctl.onLink(l));
  rig.events.config.on((c) => ctl.onConfig(c.previous, c.config));
  ctl.start();
  await rig.ch.start();
  await settle();
  return { rig, ctl, native, order };
}

describe('presence with the real channel', () => {
  it('node.hello declares `camera`; a live presence frame has no seq, no outbox row, and validates', async () => {
    const { rig, native } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    const hello = sock.sent[0];
    assert.ok(hello.capabilities.includes('camera'));
    sock.recv(configAv());
    await settle();
    native.ready();
    assert.equal(native.bursts.length, 1, 'consent.camera + features.presence + live: the first burst');
    const pending = (await rig.outbox.stats()).pending;
    native.answer();
    await settle();
    const frames = sock.sent.filter((f) => f.type === 'event' && f.topic === 'fact.presence.node');
    assert.equal(frames.length, 1);
    const f = frames[0];
    assert.equal(f.live, true);
    assert.ok(!('seq' in f), 'a live frame has no seq');
    assert.match(f.id, /^n-[0-9a-f]{8}-L000001$/);
    assert.equal(f.payload.present, true);
    assert.equal(f.payload.posture, 'upright');
    validateFrame(f, 'node->gw');
    assert.ok(JSON.stringify(f.payload).length <= 512);
    assert.equal((await rig.outbox.stats()).pending, pending, 'nothing was queued: no outbox, no ack, latest wins');
  });

  it('a gateway without features.presence never gets a camera frame, and the camera is not even started', async () => {
    const { rig, native } = await withChannel();
    const sock = await rig.goLive();
    sock.recv(configAv());
    await settle();
    assert.equal(native.starts, 0);
    assert.equal(rig.ch.sendPresence({ present: true, posture: null, confidence: 1, frames: 1, period_s: 30, burst_ms: 1, stage: 'face', reason: '' }), false);
  });

  it('ids of live frames count up per channel and never collide with outbox ids', async () => {
    const { rig, native } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    sock.recv(configAv());
    await settle();
    native.ready();
    native.answer();
    await rig.clock.advance(30 * S);
    native.ready();
    native.answer();
    await settle();
    const ids = sock.sent.filter((f) => f.topic === 'fact.presence.node').map((f) => f.id);
    assert.equal(ids.length, 2);
    assert.match(ids[1]!, /-L000002$/);
  });

  it('a consent flip to false releases the camera BEFORE node.config.ack is sent (§6.2 rule 2)', async () => {
    const { rig, native, order } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    sock.recv(configAv());
    await settle();
    native.ready();
    sock.recv(configAv({ consent: { mic: true, camera: false, sensors: false } }, 10));
    await settle();
    const stopAt = order.find((o) => o.startsWith('native.stop:'));
    assert.ok(stopAt, 'the camera was released');
    assert.deepEqual(native.stops, ['consent']);
    const framesWhenStopped = Number(stopAt!.split(':')[1]);
    const ackAt = sock.sent.findIndex((f) => f.type === 'node.config.ack' && f.config_version === 10);
    assert.ok(ackAt >= 0, 'the ack was sent');
    assert.ok(ackAt >= framesWhenStopped, `ack is frame ${ackAt}, the camera stopped when ${framesWhenStopped} frames were out`);
  });

  it('the 65 s rule releases the camera and a gateway frame brings it back', async () => {
    const { rig, native } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    sock.recv(configAv());
    await settle();
    native.ready();
    await rig.clock.advance(64 * S);
    assert.equal(native.stops.length, 0);
    await rig.clock.advance(2 * S);
    assert.deepEqual(native.stops, ['silent']);
    sock.recv(pong(rig));
    await settle();
    assert.equal(native.starts, 2);
  });

  it('4003 (revoked) releases the camera through the channel', async () => {
    const { rig, native, ctl } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    sock.recv(configAv());
    await settle();
    native.ready();
    sock.serverClose(4003);
    await settle();
    assert.deepEqual(native.stops, ['revoked']);
    assert.equal(ctl.state(), 'stopped');
  });
});
