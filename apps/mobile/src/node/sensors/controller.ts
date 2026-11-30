/**
 * WHEN each passive phone sensor may run, and what it does (MATE-A4). Pure: the native side, the clock and every fact it
 * needs are injected, so `sensors.test.ts` drives it with a fake phone. `NodeProvider` builds one per live channel and
 * calls `tick()` once a second, like the microphone's and the camera's brains.
 *
 *   motion, light   SensorManager (native windows the samples). Only while the app is on screen (spec: sensors start from
 *                   the visible activity). Local effects: motion wakes the desk screen, light dims the face. They need
 *                   only the owner's flag here; what goes to the PC needs the PC's consent too (see `mayReportToPc`).
 *   notifications   the system's listener, switched on only while it can be reported; counts and app labels, no content.
 *   usage           three numbers for the last hour, polled every USAGE_EVERY_MS, only while it can be reported.
 *
 * Fail closed: every `tick()` re-reads the gate, so a flag turned off, a pause, quiet hours, a lost link or a PC that
 * withdrew its consent releases the sensor within a second. `dispose()` releases all of it (the node switched off).
 * `SensorsDeps.consent()` returning null (flags not read yet) allows nothing.
 */
import type { NodeNotifNativeEvent, NodeSensorNativeEvent, NodeSystemAccess, NodeUsageStats } from '../../../modules/hermes-background';
import type { SensorControl } from '../channel';
import type { SensorsPayload } from '../protocol';
import { NotifTally, SensorsThrottle, buildSensorsPayload, usageStats, type SensorParts, type UsagePayload } from './data';
import { mayReportToPc, sensorGate, type GateResult, type GateWhy, type PassiveSensorId, type SensorConsent, type SensorId } from './gate';
import { LightTracker, type LightBucket } from './light';
import { MotionTracker } from './motion';

export const USAGE_EVERY_MS = 5 * 60_000;
export const USAGE_WINDOW_MIN = 60;
/** The system's access answer is cheap but not free: asked at most this often. */
export const ACCESS_TTL_MS = 3_000;

export interface SensorsNative {
  motionLightAvailable: boolean;
  notifAvailable: boolean;
  usageAvailable: boolean;
  startMotionLight(kinds: Array<'motion' | 'light'>): string;
  stopMotionLight(): void;
  onSensor(handler: (e: NodeSensorNativeEvent) => void): (() => void) | undefined;
  notifAccess(): NodeSystemAccess;
  setNotifActive(on: boolean): void;
  onNotif(handler: (e: NodeNotifNativeEvent) => void): (() => void) | undefined;
  usageAccess(): NodeSystemAccess;
  usageQuery(windowMin: number): NodeUsageStats | null;
}

export interface SensorsDeps {
  native: SensorsNative;
  now(): number;
  /** The saved flags; null until they are read (nothing runs then). */
  consent(): SensorConsent | null;
  pausedUntil(): number | null;
  /** Quiet hours are on now (the PC's window or the local one). */
  quiet(): boolean;
  /** `config.consent.sensors` the PC pushed. */
  pcConsent(): boolean;
  link(): { live: boolean; sensorsFeature: number };
  appActive(): boolean;
  /** One live frame; false when it could not go out. */
  send(payload: SensorsPayload): boolean;
  /** `fact.node.event {kind:"picked_up"}` (reliable, through the outbox). */
  emitPickedUp(): void;
  /** Local effect: the phone was picked up (wake the desk screen). */
  onPickup(): void;
  /** Local effect: the room's brightness bucket, or null when the light sensor is off. */
  onAmbient(bucket: LightBucket | null): void;
  /** The panel's indicators changed. */
  onChange(views: SensorViews): void;
}

export type PassiveId = PassiveSensorId;

export type SensorViewState =
  | 'on' // it is reading / counting
  | 'idle' // allowed, nothing to do now (app in the background, the PC is not listening)
  | 'off' // the owner's flag is off
  | 'paused' // «Пауза»
  | 'quiet' // quiet hours
  | 'permission' // Android's own access page has not been granted
  | 'unavailable' // this build / phone has no such sensor
  | 'blocked' // the system refused the start
  | 'unread'; // the saved flags are not read yet

export interface SensorView {
  state: SensorViewState;
  /** The last reading in words, when there is one (`лежит`, `темно`, `3 уведомления`, …). Never content. */
  detail: string | null;
  /** What it sees is being sent to the PC now. */
  reporting: boolean;
}

export type SensorViews = Record<PassiveId, SensorView>;

const OFF_VIEW: SensorView = { state: 'off', detail: null, reporting: false };
export const EMPTY_VIEWS: SensorViews = { motion: OFF_VIEW, light: OFF_VIEW, notifications: OFF_VIEW, usage: OFF_VIEW };

const WHY_STATE: Record<Exclude<GateWhy, 'ok'>, SensorViewState> = { unread: 'unread', paused: 'paused', consent: 'off', quiet: 'quiet' };

export class NodeSensorsController {
  private readonly motion = new MotionTracker();
  private readonly light = new LightTracker();
  private readonly tally = new NotifTally();
  private readonly throttle = new SensorsThrottle();
  private running = new Set<'motion' | 'light'>();
  /** Kinds the system refused: not retried until the next resume (one attempt per resume, never a loop). */
  private blocked = new Set<'motion' | 'light'>();
  private notifOn = false;
  private notifSeen = false;
  private usage: UsagePayload | null = null;
  private usageAt = -Infinity;
  private access: { at: number; notif: NodeSystemAccess; usage: NodeSystemAccess } | null = null;
  private views: SensorViews = EMPTY_VIEWS;
  private lastViewsJson = JSON.stringify(EMPTY_VIEWS);
  private wasLive = false;
  private offs: Array<() => void> = [];
  private disposed = false;
  /** Why what goes to the PC was stopped by the channel (consent withdrawn, 65 s of silence, a close code); null = not held. */
  private held: string | null = null;

  constructor(private readonly deps: SensorsDeps) {}

  /**
   * What the channel's rules work on (§6.2): `on()` is what is really being reported (the status says so, and the gateway
   * compares it with the consent it pushed); `stop` releases the PC-bound sensors BEFORE a consent ack, on 4003/4010 and
   * after 65 s of silence; `resume` is the gateway talking again after such a silence.
   */
  control(): SensorControl {
    return {
      on: () => ({ mic: false, camera: false, sensors: this.reporting() }),
      stop: (names, why) => {
        if (names.includes('sensors')) this.holdReporting(why);
      },
      resume: () => this.releaseReporting(),
    };
  }

  /** Stop everything that goes to the PC now (the local effects of motion and light are not the PC's business). */
  holdReporting(why: string): void {
    this.held = why;
    this.tick();
  }

  releaseReporting(): void {
    if (this.held === null) return;
    this.held = null;
    this.tick();
  }

  /** The PC pushed a config: its consent for sensors going false holds the reporting, going true lets it go on. */
  onConfig(consentSensors: boolean): void {
    if (consentSensors) this.releaseReporting();
    else this.holdReporting('consent');
  }

  /** The link changed: a fresh live session starts clean. */
  onLink(live: boolean): void {
    if (live) this.held = null;
    this.tick();
  }

  /** What this build can read at all (declared as the `sensors` capability when any of it exists). */
  available(): boolean {
    const n = this.deps.native;
    return n.motionLightAvailable || n.notifAvailable || n.usageAvailable;
  }

  start(): void {
    const n = this.deps.native;
    const a = n.onSensor((e) => this.onSensor(e));
    if (a) this.offs.push(a);
    const b = n.onNotif((e) => this.onNotif(e));
    if (b) this.offs.push(b);
    this.tick();
  }

  /** The app came to the front: the one moment a refused start may be tried again. */
  onApp(active: boolean): void {
    if (active) this.blocked.clear();
    this.tick();
  }

  currentViews(): SensorViews {
    return this.views;
  }

  /** True while something is being reported to the PC: the honest `sensors_on.sensors` of the status. */
  reporting(): boolean {
    return Object.values(this.views).some((v) => v.reporting);
  }

  private gate(id: SensorId): GateResult {
    return sensorGate(id, { consent: this.deps.consent(), pausedUntilMs: this.deps.pausedUntil(), nowMs: this.deps.now(), quiet: this.deps.quiet() });
  }

  private canReport(id: SensorId): boolean {
    if (this.held !== null) return false;
    const l = this.deps.link();
    return mayReportToPc(id, this.gate(id), { pcConsent: this.deps.pcConsent(), linkLive: l.live, featureLevel: l.sensorsFeature });
  }

  private systemAccess(): { notif: NodeSystemAccess; usage: NodeSystemAccess } {
    const t = this.deps.now();
    if (!this.access || t - this.access.at >= ACCESS_TTL_MS) {
      this.access = { at: t, notif: this.deps.native.notifAvailable ? this.deps.native.notifAccess() : 'unavailable', usage: this.deps.native.usageAvailable ? this.deps.native.usageAccess() : 'unavailable' };
    }
    return this.access;
  }

  tick(): void {
    if (this.disposed) return;
    const t = this.deps.now();
    const n = this.deps.native;
    const link = this.deps.link();
    if (link.live !== this.wasLive) {
      this.wasLive = link.live;
      this.throttle.forget(); // the first frame of a new session goes out at once
    }

    // ── motion + light ──────────────────────────────────────────────────────────────────────────────────────────
    const want = new Set<'motion' | 'light'>();
    for (const id of ['motion', 'light'] as const) {
      if (n.motionLightAvailable && this.gate(id).allowed && this.deps.appActive() && !this.blocked.has(id)) want.add(id);
    }
    this.syncMotionLight(want);

    // ── notifications (only while they can be reported: they have no use on the phone itself) ────────────────────
    const acc = this.systemAccess();
    const wantNotif = n.notifAvailable && this.canReport('notifications') && acc.notif === 'granted';
    if (wantNotif !== this.notifOn) {
      this.notifOn = wantNotif;
      this.notifSeen = false;
      n.setNotifActive(wantNotif); // off = native emits nothing and keeps nothing
      if (!wantNotif) this.tally.clear();
    }

    // ── usage ───────────────────────────────────────────────────────────────────────────────────────────────────
    const wantUsage = n.usageAvailable && this.canReport('usage') && acc.usage === 'granted';
    if (!wantUsage) this.usage = null;
    else if (t - this.usageAt >= USAGE_EVERY_MS) {
      this.usageAt = t;
      this.usage = usageStats(n.usageQuery(USAGE_WINDOW_MIN));
    }

    // ── the frame: only the parts that may be reported right now ────────────────────────────────────────────────
    const light = this.canReport('light') && this.running.has('light') ? this.light.bucket(t) : null;
    const parts: SensorParts = {
      motion: this.canReport('motion') && this.running.has('motion') ? this.motion.state(t) : null,
      light,
      notif: this.canReport('notifications') && this.notifOn && this.notifSeen ? this.tally.summary() : null,
      usage: wantUsage ? this.usage : null,
    };
    const payload = buildSensorsPayload(parts);
    if (payload && this.throttle.due(payload, t) && this.deps.send(payload)) this.throttle.sent(payload, t);

    this.refreshViews(t, acc, parts);
  }

  private syncMotionLight(want: Set<'motion' | 'light'>): void {
    const same = want.size === this.running.size && [...want].every((k) => this.running.has(k));
    if (same) return;
    const n = this.deps.native;
    if (!want.has('motion')) this.motion.reset();
    if (!want.has('light')) {
      this.light.reset();
      this.deps.onAmbient(null);
    }
    if (want.size === 0) {
      n.stopMotionLight();
      this.running = new Set();
      return;
    }
    const r = n.startMotionLight([...want]);
    if (r === 'ok') this.running = new Set(want);
    else {
      // Refused (no such sensor, system said no): nothing runs, and nothing is retried until the next resume.
      for (const k of want) this.blocked.add(k);
      n.stopMotionLight();
      this.running = new Set();
    }
  }

  private onSensor(e: NodeSensorNativeEvent): void {
    if (this.disposed) return;
    const t = this.deps.now();
    if (e.type === 'motion') {
      if (!this.running.has('motion') || !this.gate('motion').allowed) return; // a late window after a switch-off is dropped
      const u = this.motion.push({ meanDev: e.meanDev, peakDev: e.peakDev, n: e.n }, t);
      if (u?.pickedUp) {
        this.deps.onPickup();
        if (this.canReport('motion')) this.deps.emitPickedUp();
      }
    } else if (e.type === 'light') {
      if (!this.running.has('light') || !this.gate('light').allowed) return;
      const u = this.light.push(e.lux, t);
      if (u?.changed) this.deps.onAmbient(u.bucket);
    }
  }

  private onNotif(e: NodeNotifNativeEvent): void {
    if (this.disposed || !this.notifOn) return; // while off, nothing native says is kept
    if (e.type === 'snapshot') this.notifSeen = true;
    this.tally.apply(e);
  }

  private refreshViews(t: number, acc: { notif: NodeSystemAccess; usage: NodeSystemAccess }, parts: SensorParts): void {
    const n = this.deps.native;
    const base = (id: SensorId, present: boolean): SensorView | null => {
      if (!present) return { state: 'unavailable', detail: null, reporting: false };
      const g = this.gate(id);
      return g.allowed ? null : { state: WHY_STATE[g.why as Exclude<GateWhy, 'ok'>], detail: null, reporting: false };
    };
    const motion =
      base('motion', n.motionLightAvailable) ??
      (this.blocked.has('motion')
        ? { state: 'blocked' as const, detail: null, reporting: false }
        : this.running.has('motion')
          ? { state: 'on' as const, detail: this.motion.state(t), reporting: parts.motion !== null }
          : { state: 'idle' as const, detail: null, reporting: false });
    const light =
      base('light', n.motionLightAvailable) ??
      (this.blocked.has('light')
        ? { state: 'blocked' as const, detail: null, reporting: false }
        : this.running.has('light')
          ? { state: 'on' as const, detail: this.light.bucket(t)?.bucket ?? null, reporting: parts.light !== null }
          : { state: 'idle' as const, detail: null, reporting: false });
    const notifications =
      base('notifications', n.notifAvailable) ??
      (acc.notif !== 'granted'
        ? { state: 'permission' as const, detail: null, reporting: false }
        : this.notifOn
          ? { state: 'on' as const, detail: this.notifSeen ? String(this.tally.summary().total) : null, reporting: parts.notif !== null }
          : { state: 'idle' as const, detail: null, reporting: false });
    const usage =
      base('usage', n.usageAvailable) ??
      (acc.usage !== 'granted'
        ? { state: 'permission' as const, detail: null, reporting: false }
        : parts.usage
          ? { state: 'on' as const, detail: `${parts.usage.switches}`, reporting: true }
          : { state: 'idle' as const, detail: null, reporting: false });
    const next: SensorViews = { motion, light, notifications, usage };
    const json = JSON.stringify(next);
    if (json === this.lastViewsJson) return;
    this.lastViewsJson = json;
    this.views = next;
    this.deps.onChange(next);
  }

  /** The node was switched off (or paused: the provider tears the channel down): release everything now. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs) off();
    this.offs = [];
    if (this.running.size > 0) this.deps.native.stopMotionLight();
    this.running = new Set();
    if (this.notifOn) this.deps.native.setNotifActive(false);
    this.notifOn = false;
    this.tally.clear();
    this.motion.reset();
    this.light.reset();
    this.usage = null;
    this.deps.onAmbient(null);
    this.views = EMPTY_VIEWS;
    this.lastViewsJson = JSON.stringify(EMPTY_VIEWS);
    this.deps.onChange(EMPTY_VIEWS);
  }
}
