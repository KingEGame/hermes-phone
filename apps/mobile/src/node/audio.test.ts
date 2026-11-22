import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { holdMic, micBusy, nodeMicOn, setNodeMic, subscribeMic } from '../audio/micLock';
import { NodeAudioController, YIELD_RESUME_MS, captureDiffers, type NativeAudio } from './audio';
import { SENSOR_SILENCE_MS } from './channel';
import { applyConfig, defaultNodeConfig } from './configCache';
import type { LinkInfo } from './events';
import {
  AUDIO,
  CLOSE,
  FrameError,
  MAX_FRAME,
  base64Size,
  eventFrame,
  validateFrame,
  type NodeConfig,
  type NodeEventPayload,
} from './protocol';
import { FakeClock, fixture, makeRig, settle, type Rig } from './testkit';

const S = 1000;
const HERE = dirname(fileURLToPath(import.meta.url));
const MOBILE = join(HERE, '..', '..');
const MODULE_SRC = join(MOBILE, 'modules', 'hermes-background', 'android', 'src', 'main', 'java', 'expo', 'modules', 'hermesbackground');

// ── a fake native module and a bench around the controller ───────────────
type Call = { op: 'start'; id: number; config: Record<string, unknown> } | { op: 'stop'; state: string; reason: string } | { op: 'config'; config: Record<string, unknown> };

function fakeNative() {
  const calls: Call[] = [];
  const handlers = new Set<(e: any) => void>();
  const native = {
    available: true,
    startResult: 'ok',
    calls,
    start(id: number, config: Record<string, unknown>) {
      calls.push({ op: 'start', id, config });
      return native.startResult;
    },
    stop(state: 'stopped' | 'paused' | 'yielded', reason: string) {
      calls.push({ op: 'stop', state, reason });
    },
    config(config: Record<string, unknown>) {
      calls.push({ op: 'config', config });
    },
    onEvent(h: (e: any) => void) {
      handlers.add(h);
      return () => handlers.delete(h);
    },
    emit(e: unknown) {
      for (const h of [...handlers]) h(e);
    },
    starts: () => calls.filter((c) => c.op === 'start'),
    stops: () => calls.filter((c) => c.op === 'stop') as Array<Extract<Call, { op: 'stop' }>>,
  };
  return native satisfies NativeAudio & Record<string, unknown>;
}

const LIVE: LinkInfo = { kind: 'live', sinceMs: 0, skewMs: 0, rttMs: 5, configVersion: 9, features: { audio: 1, tts: 1, presence: 1 } };

function bench(over: { consent?: boolean; active?: boolean; socketId?: number | null; quiet?: string; minutes?: number } = {}) {
  const clock = new FakeClock();
  const native = fakeNative();
  const w = { active: over.active ?? true, busy: false, socketId: over.socketId === undefined ? 7 : over.socketId, minutes: over.minutes ?? 12 * 60 };
  let cfg: NodeConfig = defaultNodeConfig();
  cfg.consent.mic = over.consent ?? true;
  cfg.quiet_hours = over.quiet ?? '';
  const events: NodeEventPayload[] = [];
  const nodeMic: boolean[] = [];
  const changes: string[] = [];
  const gates: boolean[] = [];
  const ctl = new NodeAudioController({
    native,
    clock,
    config: () => cfg,
    socketId: () => w.socketId,
    appActive: () => w.active,
    micBusy: () => w.busy,
    minutesNow: () => w.minutes,
    emitEvent: (e) => events.push(e),
    onChange: (s) => changes.push(s),
    onGate: (open) => gates.push(open),
    setNodeMic: (on) => nodeMic.push(on),
  });
  ctl.start();
  return {
    clock,
    native,
    ctl,
    w,
    events,
    nodeMic,
    changes,
    gates,
    cfg: () => cfg,
    /** Replace the config the way the channel does: previous and next go to the controller. */
    setConfig(mutate: (c: NodeConfig) => void) {
      const prev = cfg;
      cfg = JSON.parse(JSON.stringify(cfg)) as NodeConfig;
      mutate(cfg);
      ctl.onConfig(prev, cfg);
    },
    live(info: LinkInfo = LIVE) {
      ctl.onLink(info);
    },
    listening() {
      native.emit({ type: 'state', state: 'listening' });
    },
    resume() {
      ctl.onApp(false);
      ctl.onApp(true);
    },
  };
}

describe('microphone: when it may start (§2.2)', () => {
  it('starts only when consent, the gateway feature, a live link, the visible activity and a socket are all there', () => {
    const b = bench({ consent: false });
    b.live();
    assert.equal(b.native.starts().length, 0, 'no consent');
    b.setConfig((c) => (c.consent.mic = true));
    assert.equal(b.native.starts().length, 1, 'consent arrived: the config change starts it');

    const f = bench();
    f.live({ ...LIVE, features: undefined });
    assert.equal(f.native.starts().length, 0, 'an older gateway without features: never');
    f.live({ ...LIVE, features: { audio: 0 } });
    assert.equal(f.native.starts().length, 0);
    f.live();
    assert.equal(f.native.starts().length, 1);

    const n = bench();
    n.ctl.onLink({ ...LIVE, kind: 'connecting' });
    assert.equal(n.native.starts().length, 0, 'link not live');

    const g = bench({ socketId: null });
    g.live();
    assert.equal(g.native.starts().length, 0, 'no native socket: no uplink can exist');
  });

  it('passes the native socket id and the audio group of the config, and waits for the native event before sensors_on', () => {
    const b = bench();
    b.live();
    const start = b.native.starts()[0] as Extract<Call, { op: 'start' }>;
    assert.equal(start.id, 7);
    assert.deepEqual(start.config, b.cfg().audio);
    assert.equal(b.ctl.state(), 'starting');
    assert.equal(b.ctl.listening(), false, 'sensors_on.mic is not true until audio.hb says listening');
    assert.equal(b.ctl.sensors.on().mic, true, 'but a starting microphone counts as running for the stop-before-ack rule');
    b.listening();
    assert.equal(b.ctl.state(), 'listening');
    assert.equal(b.ctl.listening(), true);
    assert.deepEqual(b.nodeMic, [true], 'the app wake listener is told to stay off');
    assert.deepEqual(b.changes, ['starting', 'listening']);
  });

  it('never starts while the activity is not visible; the next resume starts it', () => {
    const b = bench({ active: false });
    b.live();
    b.ctl.tick();
    b.ctl.onConfig(b.cfg(), b.cfg());
    assert.equal(b.native.starts().length, 0);
    b.w.active = true;
    b.ctl.onApp(true);
    assert.equal(b.native.starts().length, 1);
  });

  it('a refused start is one sensor_blocked event and one attempt per resume — no retry loop', () => {
    const b = bench();
    b.native.startResult = 'blocked:ForegroundServiceStartNotAllowedException';
    b.live();
    assert.equal(b.native.starts().length, 1);
    assert.equal(b.ctl.state(), 'blocked');
    assert.deepEqual(b.events, [{ kind: 'sensor_blocked', sensor: 'mic', reason: 'ForegroundServiceStartNotAllowedException' }]);
    // tick, link flaps, config changes: nothing tries again
    for (let i = 0; i < 20; i++) b.ctl.tick();
    b.live();
    b.setConfig((c) => (c.audio.volume = 0.5));
    b.ctl.onCtl({ mic: 'pause', reason: 'pc_not_listening' });
    b.ctl.onCtl({ mic: 'resume' });
    assert.equal(b.native.starts().length, 1);
    assert.equal(b.events.length, 1);
    // the next resume is one more attempt; the same reason is not announced twice
    b.resume();
    assert.equal(b.native.starts().length, 2);
    assert.equal(b.events.length, 1);
    // and a start that works clears it: the next refusal is news again
    b.native.startResult = 'ok';
    b.resume();
    b.listening();
    assert.equal(b.ctl.state(), 'listening');
    b.native.emit({ type: 'state', state: 'blocked', reason: 'mic_unavailable' });
    assert.equal(b.events.length, 2);
    assert.equal((b.events[1] as { reason: string }).reason, 'mic_unavailable');
  });

  it('a refusal reported by the service later is the same thing: blocked, announced once, no retry until a resume', () => {
    const b = bench();
    b.live();
    b.native.emit({ type: 'state', state: 'blocked', reason: 'no_permission' });
    assert.equal(b.ctl.state(), 'blocked');
    assert.deepEqual(b.events, [{ kind: 'sensor_blocked', sensor: 'mic', reason: 'no_permission' }]);
    b.ctl.tick();
    b.live();
    assert.equal(b.native.starts().length, 1);
    assert.equal(b.ctl.listening(), false);
  });

  it('the native "not visible" guard is not an owner-facing event, but it is still one attempt per resume', () => {
    const b = bench();
    b.native.startResult = 'blocked:not_visible';
    b.live();
    assert.equal(b.ctl.state(), 'blocked');
    assert.deepEqual(b.events, []);
    b.ctl.tick();
    assert.equal(b.native.starts().length, 1);
  });

  it('a service killed by the OS is not restarted by anything but the next resume (START_NOT_STICKY)', () => {
    const b = bench();
    b.live();
    b.listening();
    b.native.emit({ type: 'state', state: 'stopped', reason: 'service_gone' });
    assert.equal(b.ctl.state(), 'stopped');
    assert.equal((b.events.at(-1) as { reason: string }).reason, 'service_gone');
    for (let i = 0; i < 10; i++) b.ctl.tick();
    b.live();
    assert.equal(b.native.starts().length, 1);
    b.resume();
    assert.equal(b.native.starts().length, 2);
  });

  it('keeps running across a reconnect and re-attaches to the new socket, also from the background', () => {
    const b = bench();
    b.live();
    b.listening();
    b.ctl.onLink({ ...LIVE, kind: 'connecting' });
    assert.equal(b.native.stops().length, 0, 'a short reconnect keeps the microphone (the 65 s rule ends a long one)');
    b.w.active = false;
    b.w.socketId = 8;
    b.live();
    const starts = b.native.starts() as Array<Extract<Call, { op: 'start' }>>;
    assert.deepEqual(starts.map((s) => s.id), [7, 8]);
    assert.equal(b.ctl.state(), 'listening');
    b.live(); // the same socket again: nothing
    assert.equal(b.native.starts().length, 2);
  });
});

describe('microphone: fail closed (§6.2)', () => {
  it('a consent flip to false releases it synchronously (this runs before the config ack)', () => {
    const b = bench();
    b.live();
    b.listening();
    b.setConfig((c) => (c.consent.mic = false));
    assert.deepEqual(b.native.stops(), [{ op: 'stop', state: 'stopped', reason: 'consent' }]);
    assert.equal(b.ctl.state(), 'stopped');
    assert.deepEqual(b.nodeMic, [true, false]);
    // and nothing comes back by itself
    b.ctl.tick();
    b.resume();
    assert.equal(b.native.starts().length, 1);
  });

  it('the channel\'s own stops (consent_revoked, offline, revoked …) release it and are not mistaken for a wish', () => {
    const b = bench();
    b.live();
    b.listening();
    b.ctl.sensors.stop(['mic'], 'consent_revoked');
    assert.deepEqual(b.native.stops(), [{ op: 'stop', state: 'stopped', reason: 'consent' }]);
    const c = bench();
    c.live();
    c.listening();
    c.ctl.sensors.stop(['camera'], 'offline'); // not the microphone: untouched
    assert.equal(c.native.stops().length, 0);
    c.ctl.sensors.stop(['mic', 'camera'], 'offline');
    assert.deepEqual(c.native.stops(), [{ op: 'stop', state: 'stopped', reason: 'offline' }]);
    assert.deepEqual(c.ctl.sensors.on(), { mic: false, camera: false, sensors: false });
  });

  it('audio.ctl pause releases it at once with state "paused"; resume starts it again; a new session forgets an old pause', () => {
    const b = bench();
    b.live();
    b.listening();
    b.ctl.onCtl({ mic: 'pause', reason: 'pc_not_listening' });
    assert.deepEqual(b.native.stops(), [{ op: 'stop', state: 'paused', reason: 'pc_not_listening' }]);
    assert.equal(b.ctl.state(), 'paused');
    assert.equal(b.ctl.listening(), false);
    b.ctl.tick();
    assert.equal(b.native.starts().length, 1, 'paused means paused');
    b.ctl.onCtl({ mic: 'resume' });
    assert.equal(b.native.starts().length, 2);
    b.listening();
    b.ctl.onCtl({ mic: 'pause', reason: 'quiet_hours' });
    // the link drops and comes back as a new session: the gateway re-sends a pause when it still means one
    b.ctl.onLink({ ...LIVE, kind: 'connecting' });
    b.live();
    assert.equal(b.native.starts().length, 3);
  });

  it('quiet hours release it on the clock and give it back when they end', () => {
    const b = bench({ quiet: '23:00-07:00', minutes: 22 * 60 + 59 });
    b.live();
    b.listening();
    b.w.minutes = 23 * 60;
    b.ctl.tick();
    assert.deepEqual(b.native.stops(), [{ op: 'stop', state: 'stopped', reason: 'quiet_hours' }]);
    for (let i = 0; i < 5; i++) b.ctl.tick();
    assert.equal(b.native.stops().length, 1);
    b.w.minutes = 7 * 60;
    b.ctl.tick();
    assert.equal(b.native.starts().length, 2);
    // and a start inside quiet hours never happens
    const q = bench({ quiet: '23:00-07:00', minutes: 3 * 60 });
    q.live();
    assert.equal(q.native.starts().length, 0);
  });

  it('the 65 s rule: released and kept released until the gateway talks again', () => {
    const b = bench();
    b.live();
    b.listening();
    b.ctl.sensors.stop(['mic'], 'silent');
    assert.deepEqual(b.native.stops(), [{ op: 'stop', state: 'stopped', reason: 'silent' }]);
    for (let i = 0; i < 10; i++) b.ctl.tick();
    b.resume();
    b.live();
    assert.equal(b.native.starts().length, 1, 'still silent: no restart, whatever else happens');
    b.ctl.sensors.resume?.();
    assert.equal(b.native.starts().length, 2);
  });

  it('an older gateway after a reconnect (no audio feature) releases a running microphone', () => {
    const b = bench();
    b.live();
    b.listening();
    b.live({ ...LIVE, features: undefined });
    assert.deepEqual(b.native.stops(), [{ op: 'stop', state: 'stopped', reason: 'no_audio_feature' }]);
  });

  it('dispose releases the microphone: switching the node off is not a way to leave it open', () => {
    const b = bench();
    b.live();
    b.listening();
    b.ctl.dispose();
    assert.deepEqual(b.native.stops(), [{ op: 'stop', state: 'stopped', reason: 'switched_off' }]);
    b.ctl.tick();
    b.live();
    assert.equal(b.native.starts().length, 1);
  });

  it('sensors_on.mic is true only in "listening"', () => {
    const b = bench();
    const seen: Record<string, boolean> = {};
    b.live();
    seen.starting = b.ctl.listening();
    b.listening();
    seen.listening = b.ctl.listening();
    b.ctl.onCtl({ mic: 'pause', reason: 'consent' });
    seen.paused = b.ctl.listening();
    b.ctl.onCtl({ mic: 'resume' });
    b.listening();
    b.w.busy = true;
    b.ctl.onMicChange();
    seen.yielded = b.ctl.listening();
    assert.deepEqual(seen, { starting: false, listening: true, paused: false, yielded: false });
  });
});

describe('microphone: yield to the owner\'s dictation (§2.2)', () => {
  it('releases at once when the mic gets busy, with state "yielded", and takes it back after 3 s of quiet', async () => {
    const b = bench();
    b.live();
    b.listening();
    b.w.busy = true;
    b.ctl.onMicChange();
    assert.deepEqual(b.native.stops(), [{ op: 'stop', state: 'yielded', reason: 'yield' }]);
    assert.equal(b.ctl.state(), 'yielded');
    b.w.busy = false;
    b.ctl.onMicChange();
    await b.clock.advance(YIELD_RESUME_MS - 100);
    assert.equal(b.native.starts().length, 1, 'not before the mic has been free for 3 s');
    await b.clock.advance(200);
    assert.equal(b.native.starts().length, 2);
  });

  it('busy again within the 3 s starts the wait over', async () => {
    const b = bench();
    b.live();
    b.listening();
    b.w.busy = true;
    b.ctl.onMicChange();
    b.w.busy = false;
    b.ctl.onMicChange();
    await b.clock.advance(2 * S);
    b.w.busy = true;
    b.ctl.onMicChange();
    await b.clock.advance(10 * S);
    assert.equal(b.native.starts().length, 1);
    b.w.busy = false;
    b.ctl.onMicChange();
    await b.clock.advance(YIELD_RESUME_MS + 100);
    assert.equal(b.native.starts().length, 2);
  });

  it('does not start while someone holds the mic, and yielding with nothing running is silent', async () => {
    const b = bench();
    b.w.busy = true;
    b.live();
    assert.equal(b.native.starts().length, 0);
    assert.equal(b.native.stops().length, 0);
    b.w.busy = false;
    b.ctl.onMicChange();
    await b.clock.advance(YIELD_RESUME_MS + 100);
    assert.equal(b.native.starts().length, 1);
  });

  it('works through the real micLock: holdMic yields, release gives it back; the node flag keeps the wake listener off', async () => {
    const b = bench();
    b.w.busy = false;
    const off = subscribeMic(() => {
      b.w.busy = micBusy();
      b.ctl.onMicChange();
    });
    try {
      b.live();
      b.listening();
      const release = holdMic(); // the owner starts dictating
      assert.equal(b.ctl.state(), 'yielded');
      release();
      release(); // idempotent
      await b.clock.advance(YIELD_RESUME_MS + 100);
      assert.equal(b.native.starts().length, 2);
      assert.equal(nodeMicOn(), false);
      setNodeMic(true);
      assert.equal(nodeMicOn(), true);
      setNodeMic(false);
      assert.equal(nodeMicOn(), false);
    } finally {
      off();
    }
  });
});

describe('microphone: config and native events', () => {
  it('captureDiffers: only source, AEC, NS and AGC need a new AudioRecord', () => {
    const a = defaultNodeConfig().audio;
    assert.equal(captureDiffers(a, { ...a, gate_start: 0.4, hangover_ms: 3000, volume: 0.2 }), false);
    for (const k of [{ source: 'voice_recognition' as const }, { aec: false }, { ns: false }, { agc: true }]) assert.equal(captureDiffers(a, { ...a, ...k }), true);
  });

  it('a gate value reaches the running microphone; a capture change restarts it once', () => {
    const b = bench();
    b.live();
    b.listening();
    b.setConfig((c) => (c.audio.gate_start = 0.4));
    assert.equal(b.native.calls.at(-1)?.op, 'config');
    assert.equal(((b.native.calls.at(-1) as unknown as { config: { gate_start: number } }).config).gate_start, 0.4);
    assert.equal(b.native.starts().length, 1);
    b.setConfig((c) => (c.audio.source = 'voice_recognition'));
    assert.deepEqual(b.native.stops(), [{ op: 'stop', state: 'stopped', reason: 'capture_config' }]);
    assert.equal(b.native.starts().length, 2);
    assert.equal(((b.native.starts()[1] as Extract<Call, { op: 'start' }>).config as { source: string }).source, 'voice_recognition');
  });

  it('native "dropped" and "noisy" become fact.node.event frames the gateway accepts', () => {
    const b = bench();
    b.live();
    b.listening();
    b.native.emit({ type: 'dropped', ms: 450.4 });
    b.native.emit({ type: 'noisy', gate_duty_10m: 0.61, threshold: 0.45 });
    b.ctl.sensors.stop(['mic'], 'offline');
    assert.deepEqual(b.events.slice(0, 2), [
      { kind: 'audio_dropped', ms: 450 },
      { kind: 'audio_gate_noisy', gate_duty_10m: 0.61, threshold: 0.45 },
    ]);
    const blocked = bench();
    blocked.native.startResult = 'blocked:SecurityException';
    blocked.live();
    for (const [i, payload] of [...b.events, ...blocked.events].entries()) {
      const row = { seq: i + 1, id: `n-3f9c1c2e-${String(i + 1).padStart(6, '0')}`, topic: 'fact.node.event', ts: 1, payload };
      validateFrame(eventFrame(row, false), 'node->gw');
    }
  });

  it('events of a long reason are cut to the 64 characters the wire allows', () => {
    const b = bench();
    b.native.startResult = `blocked:${'x'.repeat(100)}`;
    b.live();
    assert.equal((b.events[0] as { reason: string }).reason.length, 64);
  });
});

// ── with the real channel: hello, features, audio.ctl, ack order, the 65 s rule ─────
function pong(r: Rig) {
  return { ...fixture('pong'), ts: r.clock.now(), server_time_ms: r.clock.now(), ack_seq: 0, config_version: r.ch.info().configVersion };
}

async function withChannel() {
  const native = fakeNative();
  let ctl!: NodeAudioController;
  let rig!: Rig;
  const order: string[] = [];
  const nativeOrdered = {
    ...native,
    available: true,
    onEvent: native.onEvent,
    start: (id: number, c: Record<string, unknown>) => {
      order.push('native.start');
      return native.start(id, c);
    },
    stop: (s: 'stopped' | 'paused' | 'yielded', why: string) => {
      order.push(`native.stop:${rig.sock().sent.length}`); // how many frames the socket had seen when the mic was released
      native.stop(s, why);
    },
    config: native.config,
  } satisfies NativeAudio;
  const holder: { active: boolean } = { active: true };
  const events: NodeEventPayload[] = [];
  rig = await makeRig({
    extraCapabilities: ['mic'],
    sensors: {
      on: () => ctl.sensors.on(),
      stop: (n, w) => ctl.sensors.stop(n, w),
      resume: () => ctl.sensors.resume?.(),
    },
  });
  ctl = new NodeAudioController({
    native: nativeOrdered,
    clock: rig.clock,
    config: () => rig.ch.getConfig(),
    socketId: () => rig.ch.nativeSocketId(),
    appActive: () => holder.active,
    micBusy: () => false,
    minutesNow: () => 12 * 60,
    emitEvent: (e) => events.push(e),
  });
  rig.events.link.on((l) => ctl.onLink(l));
  rig.events.config.on((c) => ctl.onConfig(c.previous, c.config));
  rig.events.audio.on((e) => ctl.onCtl(e));
  ctl.start();
  await rig.ch.start();
  await settle();
  return { rig, ctl, native, order, events, holder };
}

const FEATURES = { features: { audio: 1, tts: 1, presence: 1 } };
const configAv = (over: Record<string, unknown> = {}, version = 9) => ({ ...fixture('node.config.av'), config_version: version, config: { ...fixture('node.config.av').config, ...over } });

describe('microphone with the real channel', () => {
  it('node.hello declares `mic`; gw.hello.features reaches the link event; the socket id is the native one', async () => {
    const { rig } = await withChannel();
    rig.sock().open();
    await settle();
    const hello = rig.sock().sent[0];
    validateFrame(hello, 'node->gw');
    assert.deepEqual(hello.capabilities, ['face', 'notify', 'status', 'mic']);
    rig.sock().recv({ ...fixture('gw.hello.features'), server_time_ms: rig.clock.now(), ack_seq: 0, config_version: 0 });
    await settle();
    assert.deepEqual(rig.ch.info().features, { audio: 1, tts: 1, presence: 1 });
    assert.equal(rig.ch.nativeSocketId(), rig.sock().nativeId);
    rig.sock().serverClose(1006);
    assert.equal(rig.ch.nativeSocketId(), null);
  });

  it('live + consent in the pushed config starts it on the socket that is live; consent false does not', async () => {
    const { rig, native } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    assert.equal(native.starts().length, 0, 'no consent yet: the default config has mic false');
    sock.recv(configAv({ consent: { mic: false, camera: false, sensors: false } }, 8));
    await settle();
    assert.equal(native.starts().length, 0);
    sock.recv(configAv());
    await settle();
    const starts = native.starts() as Array<Extract<Call, { op: 'start' }>>;
    assert.equal(starts.length, 1);
    assert.equal(starts[0]!.id, sock.nativeId);
    assert.equal(starts[0]!.config.source, 'voice_communication');
  });

  it('a gateway without `features` never gets a microphone', async () => {
    const { rig, native } = await withChannel();
    const sock = await rig.goLive();
    sock.recv(configAv());
    await settle();
    assert.equal(native.starts().length, 0);
  });

  it('a consent flip to false stops the microphone BEFORE node.config.ack is sent (§6.2 rule 2)', async () => {
    const { rig, native, order } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    sock.recv(configAv());
    await settle();
    native.emit({ type: 'state', state: 'listening' });
    const before = sock.sent.length;
    sock.recv(configAv({ consent: { mic: false, camera: false, sensors: false } }, 10));
    await settle();
    const stopAt = order.find((o) => o.startsWith('native.stop:'));
    assert.ok(stopAt, 'the microphone was stopped');
    assert.deepEqual(native.stops(), [{ op: 'stop', state: 'stopped', reason: 'consent' }]);
    const framesWhenStopped = Number(stopAt!.split(':')[1]);
    const ackAt = sock.sent.findIndex((f) => f.type === 'node.config.ack' && f.config_version === 10);
    assert.ok(ackAt >= 0, 'the ack was sent');
    assert.ok(ackAt >= framesWhenStopped, `ack is frame ${ackAt}, the microphone stopped when ${framesWhenStopped} frames were out`);
    assert.ok(framesWhenStopped >= before);
  });

  it('audio.ctl from the gateway reaches the microphone: pause stops it, resume starts it', async () => {
    const { rig, native } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    sock.recv(configAv());
    await settle();
    native.emit({ type: 'state', state: 'listening' });
    sock.recv(fixture('audio.ctl'));
    await settle();
    assert.deepEqual(native.stops(), [{ op: 'stop', state: 'paused', reason: 'pc_not_listening' }]);
    sock.recv({ type: 'audio.ctl', mic: 'resume' });
    await settle();
    assert.equal(native.starts().length, 2);
  });

  it('the 65 s rule: a microphone nobody listens to is released, and comes back when the gateway talks again', async () => {
    const { rig, native } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    sock.recv(configAv());
    await settle();
    native.emit({ type: 'state', state: 'listening' });
    assert.equal(SENSOR_SILENCE_MS, 65 * S);
    await rig.clock.advance(64 * S);
    assert.equal(native.stops().length, 0);
    await rig.clock.advance(2 * S);
    assert.deepEqual(native.stops(), [{ op: 'stop', state: 'stopped', reason: 'silent' }]);
    assert.equal(rig.ch.info().kind, 'live', 'the face still shows the Phase 1 "PC offline" mark only at 120 s');
    sock.recv(pong(rig));
    await settle();
    assert.equal(native.starts().length, 2, 'a gateway frame is the way back');
  });

  it('pongs every 30 s keep a running microphone running for ten minutes', async () => {
    const { rig, native } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    sock.recv(configAv());
    await settle();
    native.emit({ type: 'state', state: 'listening' });
    for (let i = 0; i < 20; i++) {
      await rig.clock.advance(30 * S);
      sock.recv(pong(rig));
      await settle();
    }
    assert.equal(native.stops().length, 0);
    assert.equal(rig.ch.info().kind, 'live');
  });

  it('a dropped socket keeps the microphone until 65 s and the new socket gets the uplink', async () => {
    const { rig, native } = await withChannel();
    let sock = await rig.goLive(FEATURES);
    sock.recv(configAv());
    await settle();
    native.emit({ type: 'state', state: 'listening' });
    sock.serverClose(1006);
    await rig.clock.advance(3 * S);
    assert.equal(native.stops().length, 0);
    sock = await rig.goLive({ ...FEATURES, config_version: 9 });
    await settle();
    const starts = native.starts() as Array<Extract<Call, { op: 'start' }>>;
    assert.equal(starts.length, 2);
    assert.equal(starts[1]!.id, sock.nativeId);
    assert.notEqual(starts[0]!.id, starts[1]!.id);
  });

  it('4003 (revoked) releases the microphone through the channel, and the switch-off does too', async () => {
    const { rig, native, ctl } = await withChannel();
    const sock = await rig.goLive(FEATURES);
    sock.recv(configAv());
    await settle();
    native.emit({ type: 'state', state: 'listening' });
    sock.serverClose(CLOSE.REVOKED);
    await settle();
    assert.deepEqual(native.stops(), [{ op: 'stop', state: 'stopped', reason: 'revoked' }]);
    assert.equal(ctl.state(), 'stopped');
  });
});

// ── the numbers of §2.5 ─────────────────────────────────────────────────
describe('audio.* frames: sizes and rates (§2.5)', () => {
  const frameOf = (frames: number, n: number) => {
    const bytes = frames * AUDIO.FRAME_BYTES;
    return { ...fixture('audio.chunk'), n, frames, data: Buffer.from(new Uint8Array(bytes).fill(1)).toString('base64') };
  };

  it('the constants are the spec\'s', () => {
    assert.deepEqual(
      { rate: AUDIO.RATE, ch: AUDIO.CH, frame: AUDIO.FRAME_MS, bytes: AUDIO.FRAME_BYTES, steady: AUDIO.CHUNK_MAX_FRAMES, first: AUDIO.FIRST_CHUNK_MAX_FRAMES, maxBytes: AUDIO.CHUNK_MAX_BYTES, perS: AUDIO.CHUNKS_PER_S, rotate: AUDIO.STREAM_MAX_MS, queue: AUDIO.QUEUE_MAX_MS, hb: AUDIO.HB_PERIOD_MS },
      { rate: 16_000, ch: 1, frame: 30, bytes: 960, steady: 16, first: 34, maxBytes: 32_768, perS: 15, rotate: 120_000, queue: 2_000, hb: 1_000 },
    );
    assert.equal(AUDIO.FRAME_BYTES, (AUDIO.RATE * AUDIO.FRAME_MS * 2) / 1000, '30 ms of 16 kHz s16le');
  });

  it('the steady chunk is 3 frames: 2 880 B raw, 3 840 B base64, about 4 KB of JSON, 11.1 chunks per second', () => {
    const f = fixture('audio.chunk');
    assert.equal(f.frames, 3);
    assert.equal(base64Size(f.data), 2_880);
    assert.equal(f.data.length, 3_840);
    const json = JSON.stringify(frameOf(3, 5));
    assert.ok(json.length > 3_900 && json.length < 4_200, `${json.length} B`);
    const perSecond = 1000 / (3 * AUDIO.FRAME_MS);
    assert.ok(Math.abs(perSecond - 11.11) < 0.01);
    assert.ok(perSecond <= AUDIO.CHUNKS_PER_S);
    // the tail upload after the end of speech is at most one 90 ms chunk
    assert.equal(3 * AUDIO.FRAME_MS, 90);
  });

  it('the largest chunks stay inside the 64 KiB frame limit: 16 frames steady, 34 frames for chunk 0', () => {
    for (const [frames, n] of [[AUDIO.CHUNK_MAX_FRAMES, 4], [AUDIO.FIRST_CHUNK_MAX_FRAMES, 0]] as const) {
      const f = frameOf(frames, n);
      validateFrame(f, 'node->gw');
      const size = JSON.stringify(f).length;
      assert.ok(size < MAX_FRAME, `${frames} frames: ${size} B`);
      assert.ok(size < 44 * 1024, `${frames} frames: ${size} B is under 44 KiB`);
    }
    assert.equal(AUDIO.FIRST_CHUNK_MAX_FRAMES * AUDIO.FRAME_BYTES <= AUDIO.CHUNK_MAX_BYTES, true);
  });

  it('a stream cut at 120 s with the 2 s queue holds at most 4 000 frames; an opening burst can carry 480 ms of pre-roll', () => {
    assert.equal(AUDIO.STREAM_MAX_MS / AUDIO.FRAME_MS, 4_000);
    assert.equal(480 / AUDIO.FRAME_MS, 16);
    assert.ok(16 + 1 <= AUDIO.FIRST_CHUNK_MAX_FRAMES, 'pre-roll + the onset frame fit chunk 0');
  });

  it('the validators reject what the gateway rejects', () => {
    const bad = (f: unknown, dir: 'node->gw' | 'gw->node' = 'node->gw') => {
      try {
        validateFrame(f, dir);
      } catch (e) {
        assert.ok(e instanceof FrameError);
        return e;
      }
      return assert.fail('accepted');
    };
    const start = fixture('audio.start');
    bad({ ...start, codec: 'opus' });
    bad({ ...start, rate: 24_000 });
    bad({ ...start, src: 'mic' });
    bad({ ...frameOf(17, 3) }); // only chunk 0 may carry the pre-roll
    validateFrame(frameOf(34, 0), 'node->gw');
    bad({ ...frameOf(3, 1), frames: 4 }); // frames does not match data
    bad({ ...frameOf(3, 1), data: '!!!' });
    bad({ ...frameOf(3, 1), data: Buffer.from(new Uint8Array(1000)).toString('base64') });
    bad({ ...fixture('audio.hb'), state: 'recording' });
    bad({ ...fixture('audio.hb'), state: 'blocked' }); // a blocked heartbeat names its reason
    validateFrame({ ...fixture('audio.hb'), state: 'blocked', reason: 'no_permission' }, 'node->gw');
    bad({ ...fixture('audio.end'), reason: 'because' });
    bad({ type: 'audio.ctl', mic: 'pause' }, 'gw->node'); // a pause names its reason
    bad({ type: 'audio.ctl', mic: 'pause', reason: 'whim' }, 'gw->node');
    validateFrame({ type: 'audio.ctl', mic: 'resume' }, 'gw->node');
    // direction: audio.* flows one way
    bad(fixture('audio.ctl'), 'node->gw');
    bad(fixture('audio.chunk'), 'gw->node');
  });

  it('the event kinds of 1.1 validate; a sensor name outside mic/camera does not', () => {
    const row = (payload: unknown) => ({ seq: 1, id: 'n-3f9c1c2e-000001', topic: 'fact.node.event', ts: 1, payload });
    for (const payload of [
      { kind: 'sensor_blocked', sensor: 'mic', reason: 'no_permission' },
      { kind: 'audio_dropped', ms: 300 },
      { kind: 'audio_gate_noisy', gate_duty_10m: 0.6, threshold: 0.45 },
    ]) validateFrame(eventFrame(row(payload), false), 'node->gw');
    assert.throws(() => validateFrame(eventFrame(row({ kind: 'sensor_blocked', sensor: 'sensors', reason: 'x' }), false), 'node->gw'), FrameError);
    assert.throws(() => validateFrame(eventFrame(row({ kind: 'audio_dropped', ms: -1 }), false), 'node->gw'), FrameError);
  });
});

describe('node.config audio group', () => {
  it('the 1.1 config fixture applies cleanly and carries the §2.9 values', () => {
    const r = applyConfig(defaultNodeConfig(), fixture('node.config.av').config);
    assert.deepEqual(r.rejected, []);
    assert.equal(r.config.consent.mic, true);
    assert.deepEqual(r.config.audio, { source: 'voice_communication', aec: true, ns: true, agc: false, gate_start: 0.35, gate_stop: 0.25, preroll_ms: 480, hangover_ms: 2100, chunk_frames: 3, tts_gate: 0.6, tts_min_voiced_ms: 150, duck_db: -12, volume: 0.7 });
    assert.deepEqual(defaultNodeConfig().audio, r.config.audio, 'the defaults are the fixture');
  });

  it('a bad audio key is rejected on its own; the rest of the group applies', () => {
    const r = applyConfig(defaultNodeConfig(), { audio: { source: 'mars', gate_start: 2, chunk_frames: 17, hangover_ms: 3000, duck_db: 5, volume: 0.2 } });
    assert.deepEqual(r.rejected.sort(), ['audio.chunk_frames', 'audio.duck_db', 'audio.gate_start', 'audio.source']);
    assert.equal(r.config.audio.hangover_ms, 3000);
    assert.equal(r.config.audio.volume, 0.2);
    assert.equal(r.config.audio.source, 'voice_communication');
  });
});

// ── what this card must not contain, and what must not be able to start the microphone ─────
function walk(dir: string, accept: (p: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'node_modules' || name === 'build' || name === '.cxx') continue;
    if (statSync(p).isDirectory()) walk(p, accept, out);
    else if (accept(p)) out.push(p);
  }
  return out;
}

describe('microphone: the gate and the indicator (MP-N16, §6.3)', () => {
  it('the phone\'s own gate is reported at once, only on a change, and reads as `gate` only while listening', () => {
    const b = bench();
    b.live();
    b.listening();
    assert.deepEqual(b.ctl.indicator(), { state: 'listening', why: null, gate: false });
    b.native.emit({ type: 'gate', open: true });
    b.native.emit({ type: 'gate', open: true }); // the same value again changes nothing
    assert.deepEqual(b.gates, [true]);
    assert.equal(b.ctl.indicator().gate, true);
    b.native.emit({ type: 'gate', open: false });
    assert.deepEqual(b.gates, [true, false]);
    assert.equal(b.ctl.indicator().gate, false);
  });

  it('a gate that was open when the microphone stopped does not come back with the next start', () => {
    const b = bench();
    b.live();
    b.listening();
    b.native.emit({ type: 'gate', open: true });
    b.ctl.onCtl({ mic: 'pause', reason: 'pc_not_listening' });
    assert.equal(b.ctl.indicator().gate, false, 'not listening: no gate');
    b.ctl.onCtl({ mic: 'resume' });
    b.listening();
    assert.equal(b.ctl.indicator().gate, false, 'a new AudioRecord starts with a closed gate');
  });

  it('says why the microphone is not wanted: consent, quiet hours, the PC\'s pause, the owner\'s dictation', () => {
    const consent = bench({ consent: false });
    consent.live();
    assert.deepEqual(consent.ctl.indicator(), { state: 'stopped', why: 'consent', gate: false });

    const quiet = bench({ quiet: '22:00-07:00', minutes: 23 * 60 });
    quiet.live();
    assert.deepEqual(quiet.ctl.indicator(), { state: 'stopped', why: 'quiet_hours', gate: false });

    const paused = bench();
    paused.live();
    paused.listening();
    paused.ctl.onCtl({ mic: 'pause', reason: 'pc_not_listening' });
    assert.deepEqual(paused.ctl.indicator(), { state: 'paused', why: 'pc_not_listening', gate: false });
    paused.ctl.onCtl({ mic: 'resume' });
    assert.equal(paused.ctl.indicator().why, null);

    const yielded = bench();
    yielded.live();
    yielded.listening();
    yielded.w.busy = true;
    yielded.ctl.onMicChange();
    assert.deepEqual(yielded.ctl.indicator(), { state: 'yielded', why: 'yield', gate: false });
  });
});

describe('boundaries of this card', () => {
  const CAMERA = /expo-camera|CameraManager|CameraDevice|android\.hardware\.camera|androidx\.camera|CameraX|ImageReader|camera2|FOREGROUND_SERVICE_TYPE_CAMERA|\.CAMERA\b/;
  const moduleKt = walk(join(MOBILE, 'modules', 'hermes-background'), (p) => p.endsWith('.kt') || p.endsWith('AndroidManifest.xml'));
  const nodeSensorFiles = [join(MOBILE, 'plugins', 'with-node-sensors.js'), join(HERE, 'audio.ts'), join(HERE, 'audio.device.ts')];

  it('has no camera code outside the presence package: no camera API in the rest of the module, the plugin or the microphone brain', () => {
    assert.ok(moduleKt.length >= 8);
    // MP-N17 owns the camera: its native files are `NodePresence*.kt` (guarded by `presence.privacy.test.ts`).
    const rest = moduleKt.filter((f) => !/NodePresence/.test(f.split('/').at(-1)!));
    for (const f of [...rest, ...nodeSensorFiles]) {
      // the plugin may only NAME the camera service it declares
      const text = readFileSync(f, 'utf8').replace(/FOREGROUND_SERVICE_CAMERA|PRESENCE_SERVICE|NodePresenceService/g, '');
      assert.ok(!CAMERA.test(text), `${relative(MOBILE, f)} mentions a camera API`);
    }
    assert.ok(moduleKt.some((f) => f.endsWith('NodePresenceService.kt')), 'the presence service is MP-N17');
  });

  it('no receiver, boot hook or notification action can start the microphone: only the module does', () => {
    for (const f of moduleKt) {
      const base = f.split('/').at(-1)!;
      const text = readFileSync(f, 'utf8');
      const refersToAudio = /NodeAudio\b|NodeAudioService/.test(text);
      if (['NodeAudio.kt', 'NodeAudioService.kt', 'HermesBackgroundModule.kt', 'NodeAudioCore.kt', 'SileroOrt.kt', 'NodeSpeaker.kt'].includes(base) || base === 'NodeAudioCoreTest.kt') continue;
      assert.ok(!refersToAudio, `${base} must not touch the microphone`);
    }
    const callers = moduleKt.filter((f) => /NodeAudio\.start\(/.test(readFileSync(f, 'utf8'))).map((f) => f.split('/').at(-1));
    assert.deepEqual(callers, ['HermesBackgroundModule.kt'], 'NodeAudio.start is called from the module (JS-driven) and nowhere else');
    const receivers = moduleKt.filter((f) => /BroadcastReceiver\(\)/.test(readFileSync(f, 'utf8')));
    assert.ok(receivers.length >= 3, 'the three existing receivers are still there');
    for (const r of receivers) assert.ok(!/NodeAudio/.test(readFileSync(r, 'utf8')), r);
  });

  it('the service is not sticky, refuses a start without a fresh permit and is only declared by the plugin', () => {
    const svc = readFileSync(join(MODULE_SRC, 'NodeAudioService.kt'), 'utf8');
    assert.ok(/START_NOT_STICKY/.test(svc));
    assert.ok(!/START_STICKY|START_REDELIVER_INTENT/.test(svc.replace(/START_NOT_STICKY/g, '')));
    assert.ok(/permitFresh\(\)/.test(svc) && /appVisible\(/.test(svc));
    assert.ok(/FOREGROUND_SERVICE_TYPE_MICROPHONE/.test(svc));
    const manifest = readFileSync(join(MOBILE, 'modules', 'hermes-background', 'android', 'src', 'main', 'AndroidManifest.xml'), 'utf8');
    assert.ok(!/NodeAudioService/.test(manifest), 'one source of truth: plugins/with-node-sensors.js');
  });

  it('the app\'s wake listener stands down while the node microphone listens (useWakeWord reads the flag)', () => {
    const hook = readFileSync(join(MOBILE, 'src', 'navigation', 'useWakeWord.ts'), 'utf8');
    assert.ok(/nodeMicOn\(\)/.test(hook) && /subscribeMic/.test(hook));
  });

  it('the model asset is shipped with the module and the ORT runtime is a dependency', () => {
    const asset = join(MODULE_SRC, '..', '..', '..', '..', 'assets', 'silero_vad.onnx');
    assert.ok(statSync(asset).size > 1_000_000, 'silero_vad.onnx is in the module assets');
    const gradle = readFileSync(join(MOBILE, 'modules', 'hermes-background', 'android', 'build.gradle'), 'utf8');
    assert.ok(/onnxruntime-android/.test(gradle));
    const rules = readFileSync(join(MOBILE, 'modules', 'hermes-background', 'android', 'proguard-rules.pro'), 'utf8');
    assert.ok(/ai\.onnxruntime/.test(rules), 'R8 must keep the classes ORT\'s JNI calls by name');
  });
});
