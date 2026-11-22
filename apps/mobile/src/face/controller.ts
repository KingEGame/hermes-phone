/**
 * The live face (MP-N4 step 6-7): the bus-driven state behind `FaceView`. Port of Mate's `LiveFace`
 * (`outputs/face/app.py`) fed by the node channel instead of the bus: one `Motion`, the current caption, the
 * "PC offline" mark and the frame rate. Pure and clock-injected, so it is unit-tested without React.
 *
 * What the channel already guarantees before it emits a face event (`src/node/channel.ts`, spec §4.1): an
 * `express` is younger than 120 s after skew, `bus_id` order is kept, and 120 s without any frame from the PC
 * produces `calm{reason:'offline'}`; an expression shown for 120 s without a refresh produces `calm{reason:
 * 'stale'}`. The controller trusts that, keeps its own `bus_id` guard (cheap, and replays must never go back),
 * and turns `calm` and the link state into the calm idle plus the mark.
 */
import type { FaceEvent, LinkKind } from '../node/events';
import type { DrawList } from './draw';
import { Motion } from './motion';
import { mathRandomRng, type Rng } from './pyrandom';
import { renderExpression } from './render';
import { isExpressionName, type FaceSpec } from './spec';

export const FIRST_EXPRESSION = 'calm';
export const FPS_ACTIVE = 30;
export const FPS_IDLE = 12; // calm, away, asleep (spec §6: 10-15 fps idle)
export const FPS_TILT = 20; // pensive: the tilted face is the costly one to draw
export const IDLE_EXPRESSIONS: readonly string[] = ['calm', 'away', 'sleep'];
/** Frame caps while the phone is hot (Android thermal status): the face gets cheaper before the OS throttles it. */
export const FPS_THERMAL_MODERATE = 15;
export const FPS_THERMAL_SEVERE = 6;

/** Frames per second for an expression, as `app.py frame_fps`: 12 calm/away/sleep, 20 pensive, else 30. */
export function frameFps(expression: string): number {
  if (expression === 'pensive') return FPS_TILT;
  return IDLE_EXPRESSIONS.includes(expression) ? FPS_IDLE : FPS_ACTIVE;
}

/** `frameFps` lowered by the phone's thermal state (`none|light|moderate|severe|critical|emergency|shutdown`). */
export function thermalFps(expression: string, thermal: string | null | undefined): number {
  const fps = frameFps(expression);
  switch (thermal) {
    case 'moderate':
      return Math.min(fps, FPS_THERMAL_MODERATE);
    case 'severe':
    case 'critical':
    case 'emergency':
    case 'shutdown':
      return Math.min(fps, FPS_THERMAL_SEVERE);
    default:
      return fps;
  }
}

/** The caption for a `cmd.body.express`: the payload's `caption` if it has one, else the default (app.py). */
export function expressCaption(payload: { caption?: unknown }, defaultCaption: string): string {
  const text = payload.caption;
  return typeof text === 'string' && text.trim() ? text.trim() : defaultCaption;
}

/** A lip-sync envelope clamped to 0..1, non-numbers dropped (app.py `speak_envelope`). */
export function speakEnvelope(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).map((v) => Math.max(0, Math.min(1, v)));
}

export interface FaceFrame {
  list: DrawList;
  caption: string;
  /** Show the small "PC offline" mark. */
  offline: boolean;
  expression: string;
  /** How long to wait before the next frame, ms. */
  intervalMs: number;
}

export interface FaceControllerOptions {
  /** Local wall clock in ms. Injected for tests. */
  clock?: () => number;
  rng?: Rng;
}

export class FaceController {
  private readonly clock: () => number;
  private readonly startMs: number;
  private motion: Motion;
  private current = FIRST_EXPRESSION;
  private caption: string;
  private offline = false;
  private thermal: string | null = null;
  private fpsCap: number | null = null;
  private lastBusId = 0;

  constructor(
    private readonly spec: FaceSpec,
    opts: FaceControllerOptions = {},
  ) {
    this.clock = opts.clock ?? Date.now;
    this.startMs = this.clock();
    this.motion = new Motion(spec[FIRST_EXPRESSION], 0, opts.rng ?? mathRandomRng);
    this.caption = spec[FIRST_EXPRESSION].caption;
  }

  /** Seconds on the face's own clock. */
  private seconds(): number {
    return (this.clock() - this.startMs) / 1000;
  }

  get expression(): string {
    return this.current;
  }

  /** What the channel tells the face (`nodeEvents.face`). */
  apply(event: FaceEvent): void {
    const now = this.seconds();
    switch (event.type) {
      case 'express': {
        const name = event.payload.expression;
        if (!isExpressionName(name, this.spec)) return; // the renderer ignores unknown names (app.py express_name)
        if (event.busId > 0 && event.busId < this.lastBusId) return; // §4.1 rule 3: never go back
        if (event.busId > 0) this.lastBusId = event.busId;
        this.current = name;
        this.caption = expressCaption(event.payload, this.spec[name].caption);
        this.offline = false; // a frame from the PC just arrived
        this.motion.setTarget(this.spec[name], now);
        return;
      }
      case 'speak': {
        const envelope = speakEnvelope(event.payload.envelope);
        // `ts` is the emit time: the mouth starts then, never in the future (app.py speech_start).
        const start = Math.min(now, (event.startLocalMs - this.startMs) / 1000);
        this.motion.speak(envelope, start);
        return;
      }
      case 'calm': {
        this.current = FIRST_EXPRESSION;
        this.caption = this.spec[FIRST_EXPRESSION].caption;
        this.motion.setTarget(this.spec[FIRST_EXPRESSION], now);
        if (event.reason === 'offline') this.offline = true;
        return;
      }
    }
  }

  /** The link state (`nodeEvents.link`): "PC offline" is shown while it says so, and only then. */
  setLink(kind: LinkKind): void {
    if (kind === 'offline') this.offline = true;
    else if (kind === 'live') this.offline = false;
  }

  /** Android thermal status of the phone (`none … shutdown`), from the status loop. */
  setThermal(status: string | null | undefined): void {
    this.thermal = status ?? null;
  }

  /** A frame-rate cap from the battery temperature (desk mode, `pause_heavy_above_c`); null lifts it. */
  setFpsCap(cap: number | null): void {
    this.fpsCap = cap;
  }

  /** A mic level for the listening meter (no producer in Phase 1: the meter idles). */
  setLevel(level: number): void {
    this.motion.setLevel(level, this.seconds());
  }

  /** The frame to draw now. */
  frame(): FaceFrame {
    const now = this.seconds();
    const expr = this.motion.pose(now);
    const fx = this.motion.fx(now);
    const list = renderExpression(expr, now, { level: this.motion.level(now), spin: this.motion.spin(now), fx });
    return {
      list,
      caption: this.caption,
      offline: this.offline,
      expression: this.current,
      intervalMs: 1000 / Math.min(thermalFps(this.current, this.thermal), this.fpsCap ?? Infinity),
    };
  }
}
