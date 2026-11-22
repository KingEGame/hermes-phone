/**
 * The node microphone's brain in JS (MP-N15): WHEN the microphone may run. The audio itself — `AudioRecord`, echo
 * cancellation, the Silero gate, the chunker, `audio.*` frames — is native (`modules/hermes-background`, NodeAudio.kt)
 * and goes straight to the node socket, so JS is never in the hot path; this class only starts, stops and reports.
 *
 * Spec: Mate repo `docs/superpowers/specs/2026-11-21-mate-node-voice-presence.md` §2.2 (start rules), §3 (arbitration),
 * §6.2 (fail closed). What it enforces, all pure and tested with a fake native module and a fake clock:
 *
 *  - the microphone is wanted only when ALL hold: consent.mic, the gateway lists `features.audio`, the link is live,
 *    not in quiet hours, the PC has not paused it (`audio.ctl`), nobody else holds the mic (yield), and the 65 s
 *    silence rule has not released it;
 *  - it is started only from the visible activity (`appActive`), on a resume, a config change or a new live session;
 *    never from a receiver (nothing in this file is reachable from native code) — and at most ONE attempt per resume:
 *    a refused start (`blocked:<reason>`) is reported as `fact.node.event sensor_blocked` once and not retried until the
 *    next resume (§6.2 rule 5);
 *  - a consent flip, `audio.ctl pause` and the sensor stops of the channel release it synchronously, before the
 *    config ack is sent (§6.2 rule 2);
 *  - while the owner dictates (`micBusy()`), it yields: AudioRecord released, `audio.hb state: "yielded"` (the PC mic
 *    takes over), and it resumes when the mic has been free for 3 s (§2.2);
 *  - `sensors_on.mic` is true only while the native side says `listening` (§6.2 rule 8).
 */
import type { NodeAudioNativeEvent } from '../../modules/hermes-background';
import type { Clock, SensorControl, TimerHandle } from './channel';
import { inQuietHours } from './configCache';
import type { LinkInfo } from './events';
import type { AudioConfig, AudioCtlFrame, ConsentKey, NodeConfig, NodeEventPayload } from './protocol';

export type MicState = 'stopped' | 'starting' | 'listening' | 'paused' | 'yielded' | 'blocked';

/** The owner's dictation must be over for this long before the node takes the microphone back (§2.2). */
export const YIELD_RESUME_MS = 3_000;

/** The slice of `HermesBackground` this brain uses; a fake of this shape is the test's native module. */
export interface NativeAudio {
  readonly available: boolean;
  /** `"ok"` or `"blocked:<reason>"`. Re-attaches to a new socket when already running. */
  start(socketId: number, config: Record<string, unknown>): string;
  stop(state: 'stopped' | 'paused' | 'yielded', reason: string): void;
  config(config: Record<string, unknown>): void;
  onEvent(handler: (e: NodeAudioNativeEvent) => void): (() => void) | undefined;
}

export interface AudioDeps {
  native: NativeAudio;
  clock: Clock;
  /** The config the channel holds now. */
  config: () => NodeConfig;
  /** The id of the native node socket once the handshake is done (null on the platform WebSocket: no uplink possible). */
  socketId: () => number | null;
  /** The visible desk activity (AppState `active`). */
  appActive: () => boolean;
  /** Someone else (dictation, a dialogue) holds the microphone. */
  micBusy: () => boolean;
  /** Local time of day, minutes since midnight (quiet hours). */
  minutesNow: () => number;
  /** A node → gateway event through the outbox (`fact.node.event`). */
  emitEvent: (payload: NodeEventPayload) => void;
  /** The state changed: poke the status reporter and any UI. */
  onChange?: (state: MicState) => void;
  /** The phone's own gate opened or closed (MP-N16): the face's mic glyph follows it within a frame. */
  onGate?: (open: boolean) => void;
  /** The app's own wake listener must be off while the node listens (micLock). */
  setNodeMic?: (on: boolean) => void;
  log?: (line: string) => void;
}

const isBlocked = (r: string) => r.startsWith('blocked:');

/** Capture-level settings: a change needs a new AudioRecord (the gate values apply live). */
export function captureDiffers(a: AudioConfig, b: AudioConfig): boolean {
  return a.source !== b.source || a.aec !== b.aec || a.ns !== b.ns || a.agc !== b.agc;
}

export class NodeAudioController {
  private st: MicState = 'stopped';
  private live = false;
  private features: LinkInfo['features'];
  private ctlPause: AudioCtlFrame['reason'] | null = null;
  private yielded = false;
  private silent = false;
  /** A start was refused (or the service died) since the last resume: no new attempt until the next one. */
  private blockedUntilResume = false;
  private lastBlockedReason: string | null = null;
  /** The native socket id the uplink is attached to (a reconnect gives a new one). */
  private attachedId: number | null = null;
  /** What the app's wake listener was last told (only changes are sent). */
  private nodeMicFlag = false;
  private unyieldTimer: TimerHandle | null = null;
  private offNative: (() => void) | undefined;
  private disposed = false;
  private started = false;
  /** Why the microphone is not wanted right now (`consent`, `quiet_hours`, `silent`, a pause reason, `yield`), or null. */
  private why: string | null = null;
  /** The phone's own gate is open (someone is talking): native tells us within a frame of it (§6.3). */
  private gateOpen = false;

  constructor(private readonly deps: AudioDeps) {}

  // ── public surface ────────────────────────────────────────────────────
  /** The microphone's state as this brain knows it. */
  state(): MicState {
    return this.st;
  }

  /**
   * What the face's indicator strip needs about the microphone (voice spec §6.3): the state, why it is not listening, and
   * whether the local gate is open. A gate that is open while the mic is not listening is not shown (it cannot be).
   */
  indicator(): { state: MicState; why: string | null; gate: boolean } {
    return { state: this.st, why: this.why, gate: this.st === 'listening' && this.gateOpen };
  }

  /** `sensors_on.mic` of `fact.node.status`: true only while the native side is really listening (§6.2 rule 8). */
  listening(): boolean {
    return this.st === 'listening';
  }

  /** What the channel's `SensorControl` is given: the microphone counts as running from the start request on. */
  readonly sensors: SensorControl = {
    on: () => ({ mic: this.st === 'listening' || this.st === 'starting', camera: false, sensors: false } as Record<ConsentKey, boolean>),
    stop: (names, why) => {
      if (!names.includes('mic')) return;
      if (why === 'silent') this.silent = true; // §6.2 rule 1: stays released until the gateway talks again
      this.release('stopped', why === 'consent_revoked' ? 'consent' : why);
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
    this.clearUnyield();
    // Fail closed: switching the node off releases the microphone with it.
    if (this.st !== 'stopped') this.deps.native.stop('stopped', 'switched_off');
    this.setState('stopped');
  }

  // ── inputs ────────────────────────────────────────────────────────────
  /** Every link event of the channel (live / connecting / offline …, with `features` on a live session). */
  onLink(info: LinkInfo): void {
    const live = info.kind === 'live';
    if (live && !this.live) {
      // A new session: the gateway's old `pause` does not carry over (it re-sends one when it still means it).
      this.ctlPause = null;
    }
    this.live = live;
    this.features = live ? info.features : undefined;
    this.evaluate();
  }

  /** The config changed (after the channel stored it). A new consent starts the microphone; new values reach it. */
  onConfig(previous: NodeConfig, next: NodeConfig): void {
    if ((this.st === 'listening' || this.st === 'starting') && captureDiffers(previous.audio, next.audio)) {
      // Source, AEC, NS or AGC changed: a new AudioRecord, so release now; `evaluate` starts it again (one attempt).
      this.release('stopped', 'capture_config');
    } else if (this.st === 'listening' || this.st === 'starting') {
      this.deps.native.config({ ...next.audio });
    }
    this.evaluate();
  }

  /** `audio.ctl` from the gateway (§2.6). A pause releases the microphone before anything else is looked at. */
  onCtl(e: { mic: 'pause' | 'resume'; reason?: string }): void {
    this.ctlPause = e.mic === 'pause' ? ((e.reason as AudioCtlFrame['reason']) ?? 'pc_not_listening') : null;
    this.evaluate();
  }

  /** AppState: a resume is the one moment a refused start may be tried again (§2.2 step 4, §6.2 rule 5). */
  onApp(active: boolean): void {
    if (active) this.blockedUntilResume = false;
    this.evaluate();
  }

  /** `micBusy()` or the node-mic flag changed: yield now when the owner took the microphone. */
  onMicChange(): void {
    this.evaluate();
  }

  /** The 1 s heartbeat of the provider: quiet hours begin and end on the clock, not on an event. */
  tick(): void {
    this.evaluate();
  }

  // ── decisions ─────────────────────────────────────────────────────────
  private evaluate(): void {
    if (this.disposed || !this.started || !this.deps.native.available) return;
    const cfg = this.deps.config();

    if (this.deps.micBusy()) {
      this.clearUnyield();
      this.yielded = true;
    } else if (this.yielded && this.unyieldTimer === null) {
      // Free again: take the microphone back only after it stayed free for 3 s (the owner may dictate again).
      this.unyieldTimer = this.deps.clock.setTimeout(() => {
        this.unyieldTimer = null;
        if (this.deps.micBusy()) return;
        this.yielded = false;
        this.evaluate();
      }, YIELD_RESUME_MS);
    }

    const off = !cfg.consent.mic
      ? 'consent'
      : inQuietHours(cfg.quiet_hours, this.deps.minutesNow())
        ? 'quiet_hours'
        : this.silent
          ? 'silent'
          : this.live && (this.features?.audio ?? 0) < 1
            ? 'no_audio_feature' // an older gateway cannot take `audio.*`: never send what it would reject
            : null;
    if (off) {
      this.why = off;
      this.release('stopped', off);
      return;
    }
    if (this.ctlPause) {
      this.why = this.ctlPause;
      this.release('paused', this.ctlPause);
      return;
    }
    if (this.yielded) {
      this.why = 'yield';
      this.release('yielded', 'yield');
      return;
    }
    this.why = null;
    // From here the microphone is wanted — if the link and the gateway can take it.
    if (!this.live || (this.features?.audio ?? 0) < 1) return; // a short reconnect keeps a running mic; the 65 s rule ends it
    if (this.st === 'listening' || this.st === 'starting') {
      // Running across a reconnect: the new socket gets the uplink (native `start` only swaps it; allowed from the
      // background because nothing is started). The old socket's stream died with it.
      const id = this.deps.socketId();
      if (id !== null && id !== this.attachedId) {
        this.attachedId = id;
        const r = this.deps.native.start(id, { ...cfg.audio });
        if (isBlocked(r)) this.refused(r.slice('blocked:'.length) || 'refused');
      }
      return;
    }
    if (!this.deps.appActive() || this.blockedUntilResume) return;
    const id = this.deps.socketId();
    if (id === null) return; // no native socket (platform WebSocket): the uplink cannot exist
    this.attemptStart(id, cfg);
  }

  private attemptStart(socketId: number, cfg: NodeConfig): void {
    this.attachedId = socketId;
    const r = this.deps.native.start(socketId, { ...cfg.audio });
    if (!isBlocked(r)) {
      this.setState('starting'); // `listening` (or `blocked`) arrives as a native event
      return;
    }
    this.refused(r.slice('blocked:'.length) || 'refused');
  }

  /** A refused start, from the synchronous answer or from the service: once per resume, one event, no retry loop. */
  private refused(reason: string): void {
    this.blockedUntilResume = true;
    this.setState('blocked');
    // `not_visible` is our own guard (the activity was not on screen yet), not something the owner needs to be told.
    if (reason !== 'not_visible') this.emitBlocked(reason);
  }

  private emitBlocked(reason: string): void {
    if (this.lastBlockedReason === reason) return;
    this.lastBlockedReason = reason;
    this.deps.emitEvent({ kind: 'sensor_blocked', sensor: 'mic', reason: reason.slice(0, 64) });
  }

  /** Release the microphone for `target` (stopped | paused | yielded) if it is running or reporting; synchronous. */
  private release(target: 'stopped' | 'paused' | 'yielded', reason: string): void {
    const s = this.st;
    if (s === target) return;
    const running = s === 'listening' || s === 'starting';
    // paused / yielded / blocked still send `audio.hb`; only `stopped` silences it.
    const reporting = s === 'paused' || s === 'yielded' || s === 'blocked';
    if (!running && !(reporting && target === 'stopped')) return;
    this.deps.native.stop(target, reason);
    this.setState(target);
  }

  private onNative(e: NodeAudioNativeEvent): void {
    if (this.disposed) return;
    if (e.type === 'dropped') {
      this.deps.emitEvent({ kind: 'audio_dropped', ms: Math.max(0, Math.round(e.ms)) });
      return;
    }
    if (e.type === 'noisy') {
      this.deps.emitEvent({ kind: 'audio_gate_noisy', gate_duty_10m: clamp01(e.gate_duty_10m), threshold: clamp01(e.threshold) });
      return;
    }
    if (e.type === 'gate') {
      if (this.gateOpen === e.open) return;
      this.gateOpen = e.open === true;
      this.deps.onGate?.(this.gateOpen);
      return;
    }
    switch (e.state) {
      case 'listening':
        this.lastBlockedReason = null;
        this.setState('listening');
        this.evaluate(); // a late `listening` after a consent flip or a yield must not stand
        return;
      case 'blocked': {
        this.blockedUntilResume = true;
        this.setState('blocked');
        this.emitBlocked(e.reason ?? 'blocked');
        return;
      }
      case 'stopped':
      case 'paused':
      case 'yielded': {
        const ours = this.st === e.state;
        this.setState(e.state);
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

  private setState(s: MicState): void {
    if (this.st === s) return;
    this.st = s;
    if (s !== 'listening' && s !== 'starting') {
      this.attachedId = null;
      this.gateOpen = false; // a new AudioRecord starts with a closed gate and says nothing until it opens
    }
    this.deps.log?.(`mic ${s}`);
    const on = s === 'listening';
    if (on !== this.nodeMicFlag) {
      this.nodeMicFlag = on;
      this.deps.setNodeMic?.(on);
    }
    this.deps.onChange?.(s);
  }

  private clearUnyield(): void {
    if (this.unyieldTimer !== null) this.deps.clock.clearTimeout(this.unyieldTimer);
    this.unyieldTimer = null;
  }
}

function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}
