/**
 * Face motion (port of Mate `outputs/face/render.py`, `Motion` half, lines 55-100 and 377-874).
 *
 * Tweens between expressions, weights/ramps, blink, micro-saccades, breathing, float drift, the speaking
 * layer and the per-expression signature animations. Every method takes the time `now` in seconds; nothing
 * reads a clock, so every value is a function of time. The tests replay `fixtures/motion.json`, written by the
 * PC's own `Motion` with an injected `random.Random`, against this class with the bit-exact `PyRandom`.
 */
import * as glyphs from './glyphs';
import type { FaceFx } from './render';
import { clamp, fxRngFrom, mathRandomRng, mix, pmod, pyRound, PyRandom, type Rng } from './pyrandom';
import {
  BROW_OFFSET_MAX,
  EXPRESSIONS,
  EYE_OFFSET_MAX,
  MOUTH_OFFSET_MAX,
  type Expression,
} from './spec';

// Motion (spec §4), seconds.
export const TRANSITION_MIN_S = 0.15;
export const TRANSITION_MAX_S = 0.4;
export const SURPRISE_S = 0.08;
export const SLEEP_S = 1.5;
export const BLINK_S = 0.18;
export const BLINK_CLOSE = 0.9;
export const SACCADE_MIN_S = 0.4;
export const SACCADE_MAX_S = 1.2;
export const SACCADE_AMP = 0.15;
export const BREATH_AMP = 0.02;
export const BREATH_PERIOD_S = 4.0;
export const SPEECH_STEP_S = 0.05;
export const LEVEL_STALE_S = 1.0;
export const FLOAT_EYES = 0.06;
export const FLOAT_BROWS = 0.08;
export const FLOAT_MOUTH = 0.05;
export const FLOAT_SHARED = 0.5;
export const FLOAT_PERIOD_MIN_S = 6.0;

// Signature animations (MF-FT6g).
export const LEAN_SCALE = 0.05;
export const LEAN_UP_S = 0.15;
export const LEAN_DOWN_S = 0.3;
export const LEAN_LEVEL = 0.12;
export const SPEECH_WIDTH = 0.12;
export const SPEECH_CURVE = 0.15;
export const SPEECH_RATE_FULL = 0.5;
export const SHAKE_PX = 6;
export const SHAKE_CYCLES = 2;
export const SHAKE_S = 0.4;
export const SLEEP_BREATH = 0.02;
export const SLEEP_BREATH_S = 5.0;
export const SLEEP_DROP_PX = 8;
export const SLOW_BLINK_S = 0.4;
export const SLOW_BLINK_EVERY_S: readonly [number, number] = [8.0, 10.0];
export const SLOW_BLINK_SMILE = 0.25;
export const GLANCE_S = 0.8;
export const GLANCE_EVERY_S: readonly [number, number] = [4.0, 6.0];
export const HOP_PX = 18;
export const HOP_COUNT = 2;
export const HOP_S = 0.6;
export const POP_SCALE = 0.15;
export const POP_S = 0.35;
export const BROW_JUMP_S = 0.06;
export const BROW_SETTLE_S = 0.3;
export const TILT_DEG = 10.0;
export const TILT_PERIOD_S = 4.0;
export const DIM_FOCUS = 0.7;
export const AWAY_GAZE = 0.7;
export const AWAY_SWEEP_S = 6.0;
export const AWAY_PAUSE_S = 2.0;
export const SIGH_EVERY_S: readonly [number, number] = [10.0, 15.0];
export const SIGH_DROP_PX = 6;
export const SIGH_DOWN_S = 0.8;
export const SIGH_UP_S = 1.2;
export const WEIGHT_RAMP_S = 0.4;
export const ONE_SHOT_OUT_S = 0.2;

/** Smoothstep ease-in-out on 0..1; ease(0.5) == 0.5. */
export function ease(p: number): number {
  p = clamp(p, 0.0, 1.0);
  return p * p * (3.0 - 2.0 * p);
}

/** Seconds to tween from `a` to `b`: 80 ms into surprise, 1.5 s into sleep, else 150-400 ms by distance. */
export function transitionDuration(a: Expression, b: Expression): number {
  if (b.name === 'surprise') return SURPRISE_S;
  if (b.name === 'sleep') return SLEEP_S;
  const hue = Math.abs(pmod(b.colour.hue - a.colour.hue + 180.0, 360.0) - 180.0) / 360.0;
  const dist = Math.max(
    Math.abs(b.eyes.openness - a.eyes.openness),
    Math.abs(b.eyes.pupil_size - a.eyes.pupil_size),
    Math.abs(b.eyes.lid_angle - a.eyes.lid_angle),
    Math.abs(b.eyes.lower_lid - a.eyes.lower_lid),
    Math.abs(b.brows.height - a.brows.height),
    Math.abs(b.brows.angle - a.brows.angle),
    Math.abs(b.mouth.curve - a.mouth.curve),
    Math.abs(b.mouth.openness - a.mouth.openness),
    Math.abs(b.eyes.offset_x - a.eyes.offset_x) / EYE_OFFSET_MAX,
    Math.abs(b.eyes.offset_y - a.eyes.offset_y) / EYE_OFFSET_MAX,
    Math.abs(b.brows.offset_y_left - a.brows.offset_y_left) / BROW_OFFSET_MAX,
    Math.abs(b.brows.offset_y_right - a.brows.offset_y_right) / BROW_OFFSET_MAX,
    Math.abs(b.mouth.offset_x - a.mouth.offset_x) / MOUTH_OFFSET_MAX,
    Math.abs(b.mouth.offset_y - a.mouth.offset_y) / MOUTH_OFFSET_MAX,
    Math.abs(b.colour.saturation - a.colour.saturation),
    hue,
  );
  return TRANSITION_MIN_S + (TRANSITION_MAX_S - TRANSITION_MIN_S) * clamp(dist, 0.0, 1.0);
}

/** `a` moved toward `b` at linear progress p (eased inside). Discrete fields switch at p = 0.5. */
export function lerpExpression(a: Expression, b: Expression, p: number): Expression {
  const e = ease(p);
  const past = p >= 0.5;
  const hueStep = pmod(b.colour.hue - a.colour.hue + 180.0, 360.0) - 180.0;
  return {
    name: b.name,
    caption: b.caption,
    eyes: {
      openness: mix(a.eyes.openness, b.eyes.openness, e),
      shape: past ? b.eyes.shape : a.eyes.shape,
      pupil_size: mix(a.eyes.pupil_size, b.eyes.pupil_size, e),
      pupil_x: mix(a.eyes.pupil_x, b.eyes.pupil_x, e),
      pupil_y: mix(a.eyes.pupil_y, b.eyes.pupil_y, e),
      lid_angle: mix(a.eyes.lid_angle, b.eyes.lid_angle, e),
      lower_lid: mix(a.eyes.lower_lid, b.eyes.lower_lid, e),
      offset_x: mix(a.eyes.offset_x, b.eyes.offset_x, e),
      offset_y: mix(a.eyes.offset_y, b.eyes.offset_y, e),
    },
    brows: {
      height: mix(a.brows.height, b.brows.height, e),
      angle: mix(a.brows.angle, b.brows.angle, e),
      offset_y_left: mix(a.brows.offset_y_left, b.brows.offset_y_left, e),
      offset_y_right: mix(a.brows.offset_y_right, b.brows.offset_y_right, e),
    },
    mouth: {
      curve: mix(a.mouth.curve, b.mouth.curve, e),
      openness: mix(a.mouth.openness, b.mouth.openness, e),
      offset_x: mix(a.mouth.offset_x, b.mouth.offset_x, e),
      offset_y: mix(a.mouth.offset_y, b.mouth.offset_y, e),
    },
    colour: {
      hue: pmod(a.colour.hue + hueStep * e, 360.0),
      saturation: mix(a.colour.saturation, b.colour.saturation, e),
      mode: past ? b.colour.mode : a.colour.mode,
    },
    behaviour: {
      blink_s: [mix(a.behaviour.blink_s[0], b.behaviour.blink_s[0], e), mix(a.behaviour.blink_s[1], b.behaviour.blink_s[1], e)],
      gaze: past ? b.behaviour.gaze : a.behaviour.gaze,
      micro_motion: mix(a.behaviour.micro_motion, b.behaviour.micro_motion, e),
      float: mix(a.behaviour.float, b.behaviour.float, e),
    },
  };
}

/** Whole-face scale for breathing: 1 ± BREATH_AMP over BREATH_PERIOD_S. */
export const breathScale = (now: number): number => 1.0 + BREATH_AMP * Math.sin((2.0 * Math.PI * now) / BREATH_PERIOD_S);

const FLOAT_CHANNELS: Readonly<Record<string, readonly [number, number]>> = {
  shared_x: [11.0, 0.0],
  shared_y: [13.0, 1.3],
  eyes_x: [8.0, 2.1],
  eyes_y: [9.5, 3.4],
  brows_y: [7.0, 4.2],
  mouth_x: [10.0, 5.1],
  mouth_y: [8.5, 0.7],
};

/** A smooth, never-repeating-looking wave in -1..1: two sines with a golden-ratio period ratio. */
function wave(now: number, channel: string): number {
  const [period, phase] = FLOAT_CHANNELS[channel];
  return (
    0.6 * Math.sin((2.0 * Math.PI * now) / period + phase) +
    0.4 * Math.sin((2.0 * Math.PI * now) / (period * 1.618) + 2.3 * phase + 1.0)
  );
}

/** The float at time `now` for behaviour.float = `amount`, in offset units: (eyes_x, eyes_y, brows_y, mouth_x, mouth_y). */
export function floatDrift(now: number, amount: number): [number, number, number, number, number] {
  amount = clamp(amount, 0.0, 1.0);
  if (amount === 0.0) return [0, 0, 0, 0, 0];
  const own = 1.0 - FLOAT_SHARED;
  const mixed = (shared: string, mine: string): number => FLOAT_SHARED * wave(now, shared) + own * wave(now, mine);
  return [
    amount * FLOAT_EYES * mixed('shared_x', 'eyes_x'),
    amount * FLOAT_EYES * mixed('shared_y', 'eyes_y'),
    amount * FLOAT_BROWS * mixed('shared_y', 'brows_y'),
    amount * FLOAT_MOUTH * mixed('shared_x', 'mouth_x'),
    amount * FLOAT_MOUTH * mixed('shared_y', 'mouth_y'),
  ];
}

// ── signature animations ──────────────────────────────────────────────────
/** listening: is the owner speaking? Without a level the meter idles and the lean follows its swell. */
export function leanWanted(level: number | null, t: number): boolean {
  if (level === null) return Math.sin((2.0 * Math.PI * t) / glyphs.IDLE_PERIOD_S) > 0.0;
  return level > LEAN_LEVEL;
}

/** speaking: the envelope's rate of change at `x` (in 50 ms steps), -1 (closing fast) .. 1 (opening fast). */
export function speechRate(envelope: readonly number[], x: number): number {
  if (!(x >= 0.0 && x < envelope.length)) return 0.0;
  const i = Math.floor(x);
  const step = (k: number): number => {
    const before = k >= 1 ? envelope[k - 1] : 0.0;
    const after = k < envelope.length ? envelope[k] : 0.0;
    return after - before;
  };
  const rate = mix(step(i), step(i + 1), x - i);
  return clamp(rate / SPEECH_RATE_FULL, -1.0, 1.0);
}

export function shakeOffset(since: number): number {
  if (!(since >= 0.0 && since < SHAKE_S)) return 0.0;
  return SHAKE_PX * Math.sin((2.0 * Math.PI * SHAKE_CYCLES * since) / SHAKE_S);
}

export const sleepBreath = (now: number): number => 1.0 + SLEEP_BREATH * Math.sin((2.0 * Math.PI * now) / SLEEP_BREATH_S);

export function slowBlink(since: number | null): number {
  if (since === null || !(since >= 0.0 && since < SLOW_BLINK_S)) return 0.0;
  return Math.sin((Math.PI * since) / SLOW_BLINK_S);
}

export function glanceAmount(since: number | null): number {
  if (since === null || !(since >= 0.0 && since < GLANCE_S)) return 0.0;
  const edge = 0.2 * GLANCE_S;
  return ease(Math.min(since / edge, (GLANCE_S - since) / edge, 1.0));
}

export function hopOffset(since: number): number {
  if (!(since >= 0.0 && since < HOP_S)) return 0.0;
  const p = pmod(since, HOP_S / HOP_COUNT) / (HOP_S / HOP_COUNT);
  return -HOP_PX * 4.0 * p * (1.0 - p);
}

export function popScale(since: number): number {
  if (!(since >= 0.0 && since < POP_S)) return 1.0;
  return 1.0 + POP_SCALE * Math.sin((Math.PI * since) / POP_S);
}

export function browJump(since: number): number {
  const rise = ease(since / BROW_JUMP_S);
  return rise * (1.0 - ease((since - POP_S) / BROW_SETTLE_S));
}

export const tiltAngle = (since: number): number => TILT_DEG * Math.sin((2.0 * Math.PI * since) / TILT_PERIOD_S);

export function awayGaze(since: number): number {
  const u = pmod(since, AWAY_SWEEP_S + AWAY_PAUSE_S);
  if (u >= AWAY_SWEEP_S) return -AWAY_GAZE;
  return -AWAY_GAZE * Math.cos((2.0 * Math.PI * u) / AWAY_SWEEP_S);
}

export function sighOffset(since: number | null): number {
  if (since === null || !(since >= 0.0 && since < SIGH_DOWN_S + SIGH_UP_S)) return 0.0;
  if (since < SIGH_DOWN_S) return SIGH_DROP_PX * ease(since / SIGH_DOWN_S);
  return SIGH_DROP_PX * (1.0 - ease((since - SIGH_DOWN_S) / SIGH_UP_S));
}

/** A weight 0..1 that eases toward a goal over `dur` seconds (0 = at once). */
class Ramp {
  a0: number;
  goal: number;
  t0 = 0.0;
  dur = 0.0;
  constructor(value = 0.0) {
    this.a0 = value;
    this.goal = value;
  }
  value(now: number): number {
    if (this.dur <= 0.0) return this.goal;
    return this.a0 + (this.goal - this.a0) * ease((now - this.t0) / this.dur);
  }
  go(goal: number, now: number, dur: number): void {
    if (goal !== this.goal) {
      this.a0 = this.value(now);
      this.goal = goal;
      this.t0 = now;
      this.dur = dur;
    }
  }
}

/** Something that starts at random times, `every` = (min, max) seconds apart, counted start to start. */
class Recurring {
  nextAt = Infinity;
  lastAt: number | null = null;
  constructor(readonly every: readonly [number, number]) {}
  restart(now: number, rng: Rng): void {
    this.nextAt = now + rng.uniform(this.every[0], this.every[1]);
    this.lastAt = null;
  }
  advance(now: number, rng: Rng): void {
    if (now >= this.nextAt) {
      this.lastAt = this.nextAt;
      this.nextAt = this.lastAt + rng.uniform(this.every[0], this.every[1]);
    }
  }
  since(now: number): number | null {
    return this.lastAt === null ? null : now - this.lastAt;
  }
}

/** What a state's weight does when the state starts and when it ends (seconds). */
const RAMP_S: Readonly<Record<string, readonly [number, number]>> = {
  sleep: [SLEEP_S, WEIGHT_RAMP_S],
  joy: [0.0, ONE_SHOT_OUT_S],
  problem: [0.0, ONE_SHOT_OUT_S],
  surprise: [0.0, ONE_SHOT_OUT_S],
};

export class Motion {
  private rng: Rng;
  private fxRng: Rng;
  private from: Expression;
  private to: Expression;
  private t0: number;
  private dur = 0.0;
  lastBlink: number | null = null;
  nextBlink: number;
  private saccAt: number;
  private sacc: [number, number] = [0.0, 0.0];
  private speech: { envelope: readonly number[]; start: number } | null = null;
  private levelNow: { level: number; at: number } | null = null;
  private spinOn: boolean;
  private spinT0: number;
  private spinA0 = 0.0;
  private spinSwitch: number;
  private origin: number;
  private weights: Record<string, Ramp> = {};
  private entered: Record<string, number> = {};
  private lean = new Ramp(0.0);
  private timers: Record<string, Recurring> = {
    calm: new Recurring(SLOW_BLINK_EVERY_S),
    waiting: new Recurring(GLANCE_EVERY_S),
    away: new Recurring(SIGH_EVERY_S),
  };
  private sparkles: readonly glyphs.Sparkle[] = [];
  private burst: readonly number[] = [];

  /**
   * `rng` drives blink and saccades. The signature animations draw from their own stream, taken from the state
   * of the first one after its two start-up draws (render.py:683); pass `fxRng` to override (tests, or any `Rng`).
   */
  constructor(start: Expression, now: number, rng: Rng = mathRandomRng, fxRng?: Rng) {
    this.rng = rng;
    this.from = start;
    this.to = start;
    this.t0 = now;
    this.nextBlink = now + rng.uniform(start.behaviour.blink_s[0], start.behaviour.blink_s[1]);
    this.saccAt = now + rng.uniform(SACCADE_MIN_S, SACCADE_MAX_S);
    this.spinOn = start.name === 'search';
    this.spinT0 = now;
    this.spinSwitch = now - glyphs.SPIN_RAMP_S;
    this.fxRng = fxRng ?? (rng instanceof PyRandom ? fxRngFrom(rng) : mathRandomRng);
    this.origin = now;
    for (const name of EXPRESSIONS) {
      this.weights[name] = new Ramp(name === start.name ? 1.0 : 0.0);
      this.entered[name] = now;
    }
    this.begin(start.name, now);
  }

  get target(): Expression {
    return this.to;
  }

  /** Tween from the pose on screen now to `expr`. The same expression again changes nothing. */
  setTarget(expr: Expression, now: number): void {
    if (expr.name === this.to.name) return;
    const on = expr.name === 'search';
    if (on !== this.spinOn) {
      const a = this.spin(now);
      this.spinA0 = a > 180.0 ? a - 360.0 : a;
      this.spinSwitch = now;
      this.spinOn = on;
      if (on) this.spinT0 = now;
    }
    this.from = this.base(now);
    this.to = expr;
    this.t0 = now;
    this.dur = transitionDuration(this.from, expr);
    this.begin(expr.name, now);
    this.followLean(now);
    for (const [name, ramp] of Object.entries(this.weights)) {
      const [fadeIn, fadeOut] = RAMP_S[name] ?? [WEIGHT_RAMP_S, WEIGHT_RAMP_S];
      ramp.go(name === expr.name ? 1.0 : 0.0, now, name === expr.name ? fadeIn : fadeOut);
    }
  }

  private begin(name: string, now: number): void {
    this.entered[name] = now;
    if (name in this.timers) this.timers[name].restart(now, this.fxRng);
    if (name === 'joy') this.sparkles = glyphs.makeSparkles(this.fxRng);
    else if (name === 'surprise') this.burst = glyphs.makeBurst(this.fxRng);
  }

  /** The search spin at `now`: clockwise degrees, 0 (upright) .. 360. */
  spin(now: number): number {
    const sweep = this.spinOn ? glyphs.spinAngle(now - this.spinT0) : 0.0;
    const back = this.spinA0 * (1.0 - ease((now - this.spinSwitch) / glyphs.SPIN_RAMP_S));
    return pmod(sweep + back, 360.0);
  }

  base(now: number): Expression {
    if (this.dur <= 0.0 || now - this.t0 >= this.dur) return this.to;
    return lerpExpression(this.from, this.to, (now - this.t0) / this.dur);
  }

  /** Start the speaking layer: envelope[i] is the mouth openness for the 50 ms from start + 50 ms * i. */
  speak(envelope: readonly number[], start: number): void {
    this.speech = envelope.length ? { envelope: [...envelope], start } : null;
  }

  setLevel(level: number, now: number): void {
    this.levelNow = { level: clamp(Number(level), 0.0, 1.0), at: now };
  }

  /** The mic level if one arrived within LEVEL_STALE_S, else null (the meter idles). */
  level(now: number): number | null {
    if (this.levelNow === null || now - this.levelNow.at > LEVEL_STALE_S) return null;
    return this.levelNow.level;
  }

  /** When the target's next timed animation starts, or null. For the gallery. */
  nextSignatureAt(): number | null {
    const timer = this.timers[this.to.name];
    if (timer !== undefined) return timer.nextAt;
    return this.to.name === 'focus' ? this.nextBlink : null;
  }

  weight(name: string, now: number): number {
    return this.weights[name].value(now);
  }

  private since(name: string, now: number): number {
    return now - this.entered[name];
  }

  /** (mouth openness, rate of change -1..1) of the speech at `now`, or null when none is playing. */
  private speechNow(now: number): [number, number] | null {
    if (this.speech === null) return null;
    const { envelope, start } = this.speech;
    const x = (now - start) / SPEECH_STEP_S;
    const index = Math.floor(x);
    if (!(index >= 0 && index < envelope.length)) return null;
    return [envelope[index], speechRate(envelope, x)];
  }

  /** The expression on screen at `now`: the tween plus blink, saccades, speaking and signature layers. */
  pose(now: number): Expression {
    this.advance(now);
    const base = this.base(now);
    let openness = base.eyes.openness;
    if (this.lastBlink !== null && now - this.lastBlink >= 0.0 && now - this.lastBlink < BLINK_S) {
      const phase = (now - this.lastBlink) / BLINK_S;
      openness *= 1.0 - BLINK_CLOSE * Math.sin(Math.PI * phase);
    }
    const slow = slowBlink(this.timers.calm.since(now)) * this.weight('calm', now);
    openness *= 1.0 - BLINK_CLOSE * slow;
    let mouth = base.mouth.openness;
    let curve = base.mouth.curve + SLOW_BLINK_SMILE * slow;
    const speech = this.speechNow(now);
    if (speech !== null) {
      mouth = speech[0];
      curve += SPEECH_CURVE * speech[1] * this.weight('speaking', now);
    }
    const [sx, sy] = this.sacc;
    let pupilX = base.eyes.pupil_x;
    let pupilY = base.eyes.pupil_y;
    const glance = glanceAmount(this.timers.waiting.since(now)) * this.weight('waiting', now);
    pupilX *= 1.0 - glance;
    pupilY *= 1.0 - glance;
    pupilX += awayGaze(this.since('away', now)) * this.weight('away', now);
    const jump = browJump(this.since('surprise', now)) * this.weight('surprise', now);
    const [fx, fy, fb, fmx, fmy] = floatDrift(now, base.behaviour.float);
    return {
      ...base,
      eyes: {
        ...base.eyes,
        openness,
        pupil_x: clamp(pupilX + sx, -1.0, 1.0),
        pupil_y: clamp(pupilY + sy, -1.0, 1.0),
        offset_x: clamp(base.eyes.offset_x + fx, -EYE_OFFSET_MAX, EYE_OFFSET_MAX),
        offset_y: clamp(base.eyes.offset_y + fy, -EYE_OFFSET_MAX, EYE_OFFSET_MAX),
      },
      brows: {
        ...base.brows,
        offset_y_left: clamp(mix(base.brows.offset_y_left, BROW_OFFSET_MAX, jump) + fb, -BROW_OFFSET_MAX, BROW_OFFSET_MAX),
        offset_y_right: clamp(mix(base.brows.offset_y_right, BROW_OFFSET_MAX, jump) + fb, -BROW_OFFSET_MAX, BROW_OFFSET_MAX),
      },
      mouth: {
        ...base.mouth,
        openness: mouth,
        curve: clamp(curve, -1.0, 1.0),
        offset_x: clamp(base.mouth.offset_x + fmx, -MOUTH_OFFSET_MAX, MOUTH_OFFSET_MAX),
        offset_y: clamp(base.mouth.offset_y + fmy, -MOUTH_OFFSET_MAX, MOUTH_OFFSET_MAX),
      },
    };
  }

  /** The whole-face part of the signature animations at `now`. */
  fx(now: number): FaceFx {
    this.advance(now);
    const w = (name: string): number => this.weight(name, now);
    let breath = (breathScale(now) - 1.0) * (1.0 - w('speaking')) * (1.0 - w('sleep'));
    breath += (sleepBreath(now) - 1.0) * w('sleep');
    const scale = (1.0 + breath) * (1.0 + LEAN_SCALE * this.lean.value(now)) * mix(1.0, popScale(this.since('surprise', now)), w('surprise'));
    const dx = shakeOffset(this.since('problem', now)) * w('problem');
    const dy = hopOffset(this.since('joy', now)) * w('joy') + SLEEP_DROP_PX * w('sleep') + sighOffset(this.timers.away.since(now)) * w('away');
    const angle = tiltAngle(this.since('pensive', now)) * w('pensive');
    const speech = this.speechNow(now);
    const width = 1.0 + SPEECH_WIDTH * (speech ? speech[1] : 0.0) * w('speaking');
    let stars: FaceFx['stars'] = [];
    let rays: FaceFx['rays'] = [];
    if (w('joy') > 0.0) {
      stars = glyphs.sparklesAlive(this.sparkles, this.since('joy', now)).map(([x, y, r]) => [x, y, Math.max(1, pyRound(r * w('joy')))] as const);
    }
    if (w('surprise') > 0.0) rays = glyphs.burstSegments(this.burst, this.since('surprise', now));
    return { scale, dx, dy, angle, dim: 1.0 - (1.0 - DIM_FOCUS) * w('focus'), mouth_width: width, stars, rays };
  }

  /** Fire a due blink, saccade or timed signature animation, and follow the listening lean. */
  private advance(now: number): void {
    if (now >= this.nextBlink) {
      this.lastBlink = this.nextBlink;
      const [lo, hi] = this.target.behaviour.blink_s;
      this.nextBlink = this.lastBlink + this.rng.uniform(lo, hi);
    }
    if (now >= this.saccAt) {
      const amp = this.target.behaviour.micro_motion * SACCADE_AMP;
      this.sacc = [this.rng.uniform(-amp, amp), this.rng.uniform(-amp, amp)];
      this.saccAt = now + this.rng.uniform(SACCADE_MIN_S, SACCADE_MAX_S);
    }
    const timer = this.timers[this.target.name];
    if (timer !== undefined) timer.advance(now, this.fxRng);
    this.followLean(now);
  }

  /** listening: lean in while the owner speaks, ease back upright when they stop (or leave listening). */
  private followLean(now: number): void {
    const leaning = this.target.name === 'listening' && leanWanted(this.level(now), now - this.origin);
    this.lean.go(leaning ? 1.0 : 0.0, now, leaning ? LEAN_UP_S : LEAN_DOWN_S);
  }
}
