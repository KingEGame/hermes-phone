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
import type { FaceEvent, LinkKind, TtsEvent } from '../node/events';
import { meterLevel, type IndicatorView } from '../node/indicators';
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
  /** The mic / camera indicator strip (voice spec §6.3); null while nothing feeds it (tests, the gallery). */
  indicators: IndicatorView | null;
}

/** A cmd.pet.speak for a reply the node is (or just was) speaking itself is not driven a second time (§4.6 rule 1). */
export const TTS_HOLD_MS = 1_500;
const TTS_CORR_KEEP = 16;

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
  /** Sentences of the node's own speaker that are audible now (utt → correlation id). */
  private ttsActive = new Map<string, string>();
  private ttsCorrs: string[] = [];
  private ttsHoldUntil = 0;
  private indicatorSource: ((expression: string) => IndicatorView) | null = null;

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
        // The node's own speaker drives the mouth from its envelope, anchored to the first audible sample (`applyTts`).
        // A cmd.pet.speak for the same reply (or one that arrives while the node speaks) would drive it a second time.
        if (this.ttsOwnsMouth(event.payload.id)) return;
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

  /**
   * What the node's own speaker tells the face (MP-N16, `nodeEvents.tts`). `started` anchors the envelope to the first
   * AUDIBLE sample on this phone's clock — it may lie a few ms in the past (the event took a moment to get here) or in
   * the future (the speaker's timestamp runs ahead of the head): the mouth is silent until it, and exact after it, so it is
   * deliberately not clamped to "now" like a `cmd.pet.speak`. A stop (barge-in) closes the mouth at once.
   */
  applyTts(event: TtsEvent): void {
    const now = this.seconds();
    switch (event.type) {
      case 'started': {
        this.ttsActive.set(event.utt, event.corr);
        this.ttsCorrs = [...this.ttsCorrs.filter((c) => c !== event.corr), event.corr].slice(-TTS_CORR_KEEP);
        this.motion.speak(speakEnvelope(event.envelope), (event.startedLocalMs - this.startMs) / 1000);
        return;
      }
      case 'ended': {
        this.ttsActive.delete(event.utt);
        this.ttsHoldUntil = this.clock() + TTS_HOLD_MS;
        // `done` lets the envelope run out; the next sentence's `started` replaces it. A cut sentence closes the mouth now.
        if (event.state !== 'done' && this.ttsActive.size === 0) this.motion.speak([], now);
        return;
      }
      case 'duck':
        return; // the indicator strip pulses; the face itself does nothing
    }
  }

  private ttsOwnsMouth(speakId: string): boolean {
    return this.ttsActive.size > 0 || this.clock() < this.ttsHoldUntil || this.ttsCorrs.includes(speakId);
  }

  /** The strip's source: `(expression) → what to draw`. Read once per frame. */
  setIndicatorSource(source: ((expression: string) => IndicatorView) | null): void {
    this.indicatorSource = source;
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

  /** A mic level for the listening meter, 0..1 (fed from the local microphone by `feedMicDb`). */
  setLevel(level: number): void {
    this.motion.setLevel(level, this.seconds());
  }

  /**
   * The node microphone's level (dBFS power of the last ~30 ms) for the 5-bar meter of `listening`: the face reacts to
   * the voice without a round trip to the PC (§6.3). Ignored in any other expression, so a polling timer can call it
   * unconditionally.
   */
  feedMicDb(db: number): void {
    if (this.current === 'listening' && !this.offline) this.setLevel(meterLevel(db));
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
      indicators: this.indicatorSource ? this.indicatorSource(this.current) : null,
    };
  }
}
