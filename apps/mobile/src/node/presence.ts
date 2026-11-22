/**
 * The presence camera's brain in JS (MP-N17): WHEN a front-camera burst may run and what is sent after it. The camera,
 * the face detector, the Pose Landmarker and the PC's posture geometry are native (`modules/hermes-background`,
 * NodePresence.kt); a burst comes back as LABELS — present / posture / confidence / angle — and nothing else. This class
 * only starts, schedules, pauses and reports. No image data exists in this file, in its types or in its tests.
 *
 * Spec: Mate repo `docs/superpowers/specs/2026-11-21-mate-node-voice-presence.md` §5.1 (the loop), §5.2 (the frame),
 * §6.2 (fail closed), §6.3 (indicators). What it enforces, all pure and tested with a fake native module and a fake clock:
 *
 *  - the camera is wanted only when ALL hold: consent.camera, the gateway lists `features.presence`, not in quiet hours,
 *    the 65 s silence rule has not released it, and the link is live (a burst nobody can receive is not taken);
 *  - the service is started only from the visible activity (`appActive`), on a resume, a config change or a new live
 *    session; never from a receiver; at most ONE attempt per resume: a refused start is `sensor_blocked` once, not retried
 *    until the next resume (§6.2 rule 5);
 *  - tempo: a burst every `period_present_s` while someone is present, `period_absent_s` when absent or unknown; both
 *    doubled while the battery is at or above `charge.warn_temp_c`;
 *  - heat: paused at `presence.pause_above_c` (or Android thermal status ≥ 2) and resumed only below `resume_below_c`
 *    (hysteresis); a `thermal_pause` event goes out once per pause; no frame is sent while paused, so the PC's own camera
 *    serves (fusion treats a stale node file as unknown, never as absent);
 *  - the posture is asked for every `pose_every`-th burst and whenever the last label was not "present";
 *  - a burst the camera could not take (another app, the USB webcam mode, a dark frame, an error) is sent as
 *    `present: null` with its `reason` — unknown, which is not absent;
 *  - a consent flip, the 65 s silence rule and quiet hours release the camera synchronously, before the config ack;
 *  - `sensors_on.camera` is true only while a burst has the camera open (§6.2 rule 8).
 *
 * The frame goes out as a live frame (`NodeChannel.sendPresence`): no outbox, no ack, latest wins.
 */
import type { NodePresenceNativeEvent } from '../../modules/hermes-background';
import type { Clock, SensorControl } from './channel';
import { inQuietHours } from './configCache';
import type { LinkInfo } from './events';
import type { ConsentKey, NodeConfig, NodeEventPayload, PresenceConfig, PresencePayload } from './protocol';

export type CameraState = 'stopped' | 'starting' | 'ready' | 'paused' | 'blocked';

/** What the camera glyph needs to know (`liveIndicators.setCamera`). */
export interface CameraView {
  /** This build has the native presence camera and the owner consented. */
  present: boolean;
  /** A burst has the camera open right now. */
  burst: boolean;
  /** The newest label: someone is there / nobody. `null` while unknown. */
  result: 'near' | 'none' | null;
  /** Why the camera is not taking bursts: heat, quiet hours, switched off (consent, the PC went quiet) or refused by the OS. */
  pause: 'thermal' | 'quiet_hours' | 'off' | 'blocked' | null;
}

/** The slice of `HermesBackground` this brain uses; a fake of this shape is the test's native module. */
export interface NativePresence {
  readonly available: boolean;
  /** `"ok"` or `"blocked:<reason>"`. Idempotent. */
  start(): string;
  stop(reason: string): void;
  /** `"ok"` (the labels arrive as a `burst` event), `"busy"` or `"blocked:<reason>"`. */
  burst(id: number, request: { frames: number; posture: boolean }): string;
  onEvent(handler: (e: NodePresenceNativeEvent) => void): (() => void) | undefined;
}

/** Heat readings: the battery temperature (°C) and Android's thermal status as a number (0 none … 6 shutdown). */
export interface Heat {
  tempC: number | null;
  status: number | null;
}

export interface PresenceDeps {
  native: NativePresence;
  clock: Clock;
  /** The config the channel holds now. */
  config: () => NodeConfig;
  /** The visible desk activity (AppState `active`). */
  appActive: () => boolean;
  /** Local time of day, minutes since midnight (quiet hours). */
  minutesNow: () => number;
  /** Read the battery temperature and the OS thermal status. Called at most every `HEAT_SAMPLE_MS`. */
  heat: () => Heat;
  /** One live frame to the gateway; false when it could not go out (the label is dropped, never queued). */
  sendPresence: (payload: PresencePayload) => boolean;
  /** A node → gateway event through the outbox (`fact.node.event`). */
  emitEvent: (payload: NodeEventPayload) => void;
  /** The state or the glyph changed: poke the status reporter and the indicator strip. */
  onChange?: (state: CameraState, view: CameraView) => void;
  /** A burst's verdict (also `null` = unknown): the desk's wake-on-present rule listens to it. */
  onResult?: (present: boolean | null) => void;
  log?: (line: string) => void;
}

/** A burst that does not answer within this long is given up on (the camera may be wedged); the next one is tried later. */
export const BURST_WATCHDOG_MS = 8_000;
/** How often the battery temperature and thermal status are read. */
export const HEAT_SAMPLE_MS = 5_000;
/** Android PowerManager thermal status at which the camera pauses (MODERATE). */
export const THERMAL_PAUSE_STATUS = 2;

const THERMAL_NAMES = ['none', 'light', 'moderate', 'severe', 'critical', 'emergency', 'shutdown'];

/** `NodeBridge.nodeStatus().thermalStatus` (a name) → the number; `null` when unknown. */
export function thermalLevel(name: string | null | undefined): number | null {
  if (!name) return null;
  const i = THERMAL_NAMES.indexOf(name);
  return i < 0 ? null : i;
}

/** The pause decision with hysteresis: pause at `pause_above_c` / thermal status ≥ 2, resume only below `resume_below_c`. */
export function heatPaused(wasPaused: boolean, heat: Heat, cfg: Pick<PresenceConfig, 'pause_above_c' | 'resume_below_c'>): boolean {
  const resumeBelow = Math.min(cfg.resume_below_c, cfg.pause_above_c);
  const hot = (heat.tempC !== null && heat.tempC >= cfg.pause_above_c) || (heat.status !== null && heat.status >= THERMAL_PAUSE_STATUS);
  if (!wasPaused) return hot;
  const cool = (heat.tempC === null || heat.tempC < resumeBelow) && (heat.status === null || heat.status < THERMAL_PAUSE_STATUS);
  return !cool;
}

/** Seconds until the next burst: the present tempo or the absent one, doubled while the battery is warm. */
export function periodSeconds(present: boolean | null, cfg: PresenceConfig, warn: boolean): number {
  const base = present === true ? cfg.period_present_s : cfg.period_absent_s;
  return warn ? base * 2 : base;
}

const isBlocked = (r: string) => r.startsWith('blocked:');

export class NodePresenceController {
  private st: 'stopped' | 'starting' | 'ready' | 'blocked' = 'stopped';
  private live = false;
  private features: LinkInfo['features'];
  private silent = false;
  /** A start was refused (or the service died) since the last resume: no new attempt until the next one. */
  private blockedUntilResume = false;
  private lastBlockedReason: string | null = null;
  private offReason: 'consent' | 'quiet_hours' | 'silent' | 'no_feature' | null = null;

  private paused = false;
  private heat: Heat = { tempC: null, status: null };
  private heatAt = -Infinity;

  private nextId = 1;
  private burstIndex = 0;
  private lastStartAt: number | null = null;
  private inFlight: { id: number; at: number } | null = null;
  private open = false;
  /** The last burst's verdict (`null` = unknown or none yet). */
  private lastPresent: boolean | null = null;
  private lastResult: CameraView['result'] = null;

  private offNative: (() => void) | undefined;
  private disposed = false;
  private started = false;

  constructor(private readonly deps: PresenceDeps) {}

  // ── public surface ────────────────────────────────────────────────────
  state(): CameraState {
    return this.paused && this.st === 'ready' ? 'paused' : this.st;
  }

  /** `sensors_on.camera` of `fact.node.status`: true only while a burst has the camera open (§6.2 rule 8). */
  cameraOpen(): boolean {
    return this.open;
  }

  view(): CameraView {
    let pause: CameraView['pause'] = null;
    if (this.st === 'blocked') pause = 'blocked';
    else if (this.offReason === 'quiet_hours') pause = 'quiet_hours';
    else if (this.offReason !== null) pause = 'off'; // consent off, the PC went quiet (65 s), an old gateway: the strike says so
    else if (this.paused) pause = 'thermal';
    return { present: this.deps.native.available, burst: this.open, result: pause === null ? this.lastResult : null, pause };
  }

  /** What the channel's `SensorControl` is given: the camera counts as running from the start request on (stop before ack). */
  readonly sensors: SensorControl = {
    on: () => ({ mic: false, camera: this.st === 'ready' || this.st === 'starting', sensors: false } as Record<ConsentKey, boolean>),
    stop: (names, why) => {
      if (!names.includes('camera')) return;
      if (why === 'silent') this.silent = true; // §6.2 rule 1: stays released until the gateway talks again
      this.release(why === 'consent_revoked' ? 'consent' : why);
    },
    resume: () => {
      if (!this.silent) return;
      this.silent = false;
      this.evaluate();
    },
  };

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.offNative = this.deps.native.onEvent((e) => this.onNative(e));
    this.evaluate();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offNative?.();
    this.offNative = undefined;
    // Fail closed: switching the node off releases the camera with it.
    if (this.st !== 'stopped') this.deps.native.stop('switched_off');
    this.st = 'stopped';
    this.inFlight = null;
    this.open = false;
    this.notify();
  }

  // ── inputs ────────────────────────────────────────────────────────────
  onLink(info: LinkInfo): void {
    const live = info.kind === 'live';
    this.live = live;
    this.features = live ? info.features : undefined;
    this.evaluate();
  }

  /** The config changed (after the channel stored it): a new consent starts the camera, new tempos apply at once. */
  onConfig(_previous: NodeConfig, _next: NodeConfig): void {
    this.evaluate();
  }

  /** AppState: a resume is the one moment a refused start may be tried again (§2.2 step 4, §6.2 rule 5). */
  onApp(active: boolean): void {
    if (active) this.blockedUntilResume = false;
    this.evaluate();
  }

  /** The 1 s heartbeat of the provider: bursts are due, quiet hours and heat change on the clock, not on an event. */
  tick(): void {
    this.evaluate();
  }

  // ── decisions ─────────────────────────────────────────────────────────
  private evaluate(): void {
    if (this.disposed || !this.started || !this.deps.native.available) return;
    const cfg = this.deps.config();
    const now = this.deps.clock.now();

    this.watchdog(now);

    const off = !cfg.consent.camera
      ? 'consent'
      : inQuietHours(cfg.quiet_hours, this.deps.minutesNow())
        ? 'quiet_hours'
        : this.silent
          ? 'silent'
          : this.live && (this.features?.presence ?? 0) < 1
            ? 'no_feature' // an older gateway cannot take presence frames: never send what it would reject
            : null;
    const changedOff = off !== this.offReason;
    this.offReason = off;
    if (off) {
      this.release(off);
      if (changedOff) this.notify();
      return;
    }
    if (!this.live) {
      if (changedOff) this.notify();
      return; // a short reconnect keeps a running service; the 65 s rule ends it; but no burst is taken for nobody
    }

    // From here the camera is wanted. The service first (visible activity, one attempt per resume).
    if (this.st === 'stopped' || this.st === 'blocked') {
      if (this.st === 'blocked' && this.blockedUntilResume) return;
      if (this.blockedUntilResume || !this.deps.appActive()) return;
      this.attemptStart();
      return;
    }
    if (this.st !== 'ready') return;

    // Heat, with hysteresis (sampled, not read every second).
    this.sampleHeat(now, cfg);
    if (this.paused) return;
    if (this.inFlight) return;
    if (this.lastStartAt !== null && now < this.lastStartAt + this.periodMs(cfg)) return;
    this.startBurst(cfg, now);
  }

  private sampleHeat(now: number, cfg: NodeConfig): void {
    if (now - this.heatAt >= HEAT_SAMPLE_MS) {
      try {
        this.heat = this.deps.heat() ?? { tempC: null, status: null };
      } catch {
        this.heat = { tempC: null, status: null };
      }
      this.heatAt = now;
    }
    const was = this.paused;
    this.paused = heatPaused(was, this.heat, cfg.presence);
    if (this.paused === was) return;
    this.deps.log?.(`camera heat ${this.paused ? 'pause' : 'resume'}`);
    if (this.paused) {
      const e: NodeEventPayload = { kind: 'thermal_pause', sensor: 'camera' };
      if (this.heat.tempC !== null) e.temp_c = this.heat.tempC;
      this.deps.emitEvent(e);
    } else {
      this.lastStartAt = null; // cool again: the next burst is due now
    }
    this.notify();
  }

  private periodMs(cfg: NodeConfig): number {
    const warm = this.heat.tempC !== null && this.heat.tempC >= cfg.charge.warn_temp_c;
    return periodSeconds(this.lastPresent, cfg.presence, warm) * 1000;
  }

  private attemptStart(): void {
    const r = this.deps.native.start();
    if (!isBlocked(r)) {
      this.setSt('starting'); // `ready` (or `blocked`) arrives as a native event
      return;
    }
    this.refused(r.slice('blocked:'.length) || 'refused');
  }

  private startBurst(cfg: NodeConfig, now: number): void {
    const id = this.nextId++;
    const posture = this.burstIndex % cfg.presence.pose_every === 0 || this.lastPresent !== true;
    const r = this.deps.native.burst(id, { frames: cfg.presence.burst_frames, posture });
    if (r === 'busy') {
      this.lastStartAt = now; // the previous one has not finished: look again after a period
      return;
    }
    if (isBlocked(r)) {
      this.refused(r.slice('blocked:'.length) || 'refused');
      return;
    }
    this.burstIndex++;
    this.lastStartAt = now;
    this.inFlight = { id, at: now };
  }

  /** A burst that never answered: unknown, and the next one is tried after a period. */
  private watchdog(now: number): void {
    if (this.inFlight && now - this.inFlight.at >= BURST_WATCHDOG_MS) {
      this.deps.log?.('camera burst timed out');
      this.inFlight = null;
      this.open = false;
      this.finish({ present: null, posture: null, confidence: 0, upright: null, frames: 0, burstMs: BURST_WATCHDOG_MS, stage: 'none', reason: 'timeout' });
    }
  }

  /** A refused start, from the synchronous answer or from the service: once per resume, one event, no retry loop. */
  private refused(reason: string): void {
    this.blockedUntilResume = true;
    this.inFlight = null;
    this.open = false;
    this.setSt('blocked');
    // `not_visible` is our own guard (the activity was not on screen yet), not something the owner needs to be told.
    if (reason !== 'not_visible') this.emitBlocked(reason);
  }

  private emitBlocked(reason: string): void {
    if (this.lastBlockedReason === reason) return;
    this.lastBlockedReason = reason;
    this.deps.emitEvent({ kind: 'sensor_blocked', sensor: 'camera', reason: reason.slice(0, 64) });
  }

  /** Release the camera now (a consent flip, quiet hours, the 65 s rule, a PC that went quiet); synchronous. */
  private release(reason: string): void {
    const running = this.st === 'ready' || this.st === 'starting' || this.st === 'blocked';
    this.inFlight = null;
    this.open = false;
    this.lastStartAt = null;
    if (!running) return;
    this.deps.native.stop(reason);
    this.setSt('stopped');
  }

  private onNative(e: NodePresenceNativeEvent): void {
    if (this.disposed) return;
    if (e.type === 'camera') {
      this.open = e.open;
      this.notify();
      return;
    }
    if (e.type === 'burst') {
      if (!this.inFlight || this.inFlight.id !== e.id) return; // a late answer of a burst that was given up on
      this.inFlight = null;
      this.open = false;
      this.finish({
        present: e.present,
        posture: e.posture,
        confidence: e.confidence,
        upright: e.upright_deg,
        frames: e.frames,
        burstMs: e.burst_ms,
        stage: e.stage,
        reason: e.reason,
      });
      return;
    }
    switch (e.state) {
      case 'ready':
        this.lastBlockedReason = null;
        this.setSt('ready');
        this.evaluate(); // a late `ready` after a consent flip must not stand; a due burst starts now
        return;
      case 'blocked':
        this.blockedUntilResume = true;
        this.inFlight = null;
        this.open = false;
        this.setSt('blocked');
        this.emitBlocked(e.reason ?? 'blocked');
        return;
      case 'stopped': {
        const ours = this.st === 'stopped';
        this.inFlight = null;
        this.open = false;
        this.setSt('stopped');
        // The service died or the runtime went away on its own: START_NOT_STICKY means nothing restarts it; the next
        // resume does (§2.2 step 5). Not a loop: one attempt per resume.
        if (!ours && (e.reason === 'service_gone' || e.reason === 'module_destroyed')) {
          this.blockedUntilResume = true;
          this.emitBlocked(e.reason);
        }
        return;
      }
      default:
        return;
    }
  }

  /** One burst's labels → the frame, the glyph and the desk. */
  private finish(r: { present: boolean | null; posture: PresencePayload['posture']; confidence: number; upright: number | null; frames: number; burstMs: number; stage: string; reason: string }): void {
    const cfg = this.deps.config();
    this.lastPresent = r.present;
    this.lastResult = r.present === true ? 'near' : r.present === false ? 'none' : null;
    const warm = this.heat.tempC !== null && this.heat.tempC >= cfg.charge.warn_temp_c;
    const payload: PresencePayload = {
      present: r.present,
      posture: r.present === true ? r.posture : null,
      confidence: round3(r.confidence),
      frames: Math.max(0, Math.round(r.frames)),
      period_s: Math.round(periodSeconds(r.present, cfg.presence, warm)),
      burst_ms: Math.max(0, Math.round(r.burstMs)),
      stage: r.stage.slice(0, 16),
      reason: r.reason.slice(0, 32),
    };
    if (payload.posture !== null && r.upright !== null && Number.isFinite(r.upright)) payload.upright_deg = Math.round(r.upright * 10) / 10;
    // Not while the camera is wanted off: a frame of a burst that finished after quiet hours began must not go out.
    if (this.offReason === null && this.live) this.deps.sendPresence(payload);
    this.deps.onResult?.(r.present);
    this.notify();
  }

  private setSt(s: 'stopped' | 'starting' | 'ready' | 'blocked'): void {
    if (this.st === s) return;
    this.st = s;
    this.deps.log?.(`camera ${s}`);
    this.notify();
  }

  private notify(): void {
    this.deps.onChange?.(this.state(), this.view());
  }
}

function round3(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, Math.round(n * 1000) / 1000)) : 0;
}

/** Two sensors' `SensorControl`s as one: the channel stops what is running and resumes what the silence rule released. */
export function mergeSensors(...parts: Array<SensorControl | undefined>): SensorControl | undefined {
  const list = parts.filter((p): p is SensorControl => p !== undefined);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  return {
    on: () => {
      const out = { mic: false, camera: false, sensors: false } as Record<ConsentKey, boolean>;
      for (const p of list) {
        const on = p.on();
        for (const k of Object.keys(out) as ConsentKey[]) out[k] = out[k] || on[k];
      }
      return out;
    },
    stop: async (names, why) => {
      for (const p of list) await p.stop(names, why);
    },
    resume: () => {
      for (const p of list) p.resume?.();
    },
  };
}
