/**
 * Gallery model (port of Mate `app.py run_gallery`): cycles the 13 expressions with their captions, driving a
 * live `Motion` so every one shows its signature animation (spin, dimming, sparkles, …). `speaking` is fed a
 * made-up lip-sync envelope when it comes up, `listening` a moving mic level. Pure and clock-injected;
 * `gallery.tsx` is the screen, and the gallery test renders every frame headlessly.
 */
import type { DrawList } from './draw';
import { thermalFps } from './controller';
import { Motion, SPEECH_STEP_S } from './motion';
import { pmod, mathRandomRng, type Rng } from './pyrandom';
import { renderExpression } from './render';
import { EXPRESSIONS, type Expression, type FaceSpec } from './spec';

export const GALLERY_HOLD_S = 6.0; // long enough for the slow signatures (blink, sigh, glance)

export const galleryCaption = (expr: Expression): string => (expr.caption ? `${expr.name} — ${expr.caption}` : expr.name);

/** A made-up lip-sync envelope: syllables of 0.2-0.3 s, phrases of about a second and a half. */
export function galleryEnvelope(seconds: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.trunc(seconds / SPEECH_STEP_S); i++) {
    const t = i * SPEECH_STEP_S;
    const syllable = Math.abs(Math.sin((Math.PI * t) / 0.24 + 0.4 * Math.sin(2.3 * t)));
    const phrase = 0.55 + 0.45 * Math.sin((2.0 * Math.PI * t) / 1.7 + 0.8);
    out.push(Math.round(Math.min(1.0, 0.08 + 0.95 * syllable * phrase) * 1000) / 1000);
  }
  return out;
}

/** A made-up mic level, `since` seconds after listening came up: quiet, then bursts of speech. */
export function galleryLevel(since: number): number {
  const talking = pmod(since, 3.0) >= 0.5 && pmod(since, 3.0) < 2.3;
  return talking ? 0.55 + 0.3 * Math.sin((2.0 * Math.PI * since) / 0.45) : 0.02;
}

export interface GalleryFrame {
  list: DrawList;
  caption: string;
  index: number;
  expression: string;
  intervalMs: number;
}

/** The 13 stills at t = 0, as the PC's `--snapshot` draws them, with their gallery captions. */
export function galleryStills(spec: FaceSpec): { name: string; caption: string; list: DrawList }[] {
  return EXPRESSIONS.map((name) => ({ name, caption: galleryCaption(spec[name]), list: renderExpression(spec[name], 0) }));
}

export class GalleryDriver {
  private readonly startMs: number;
  private shownAt: number;
  private idx = 0;
  private readonly motion: Motion;

  constructor(
    private readonly spec: FaceSpec,
    private readonly clock: () => number = Date.now,
    rng: Rng = mathRandomRng,
    private readonly holdS = GALLERY_HOLD_S,
  ) {
    this.startMs = clock();
    this.shownAt = 0;
    this.motion = new Motion(spec[EXPRESSIONS[0]], 0, rng);
  }

  private seconds(): number {
    return (this.clock() - this.startMs) / 1000;
  }

  get index(): number {
    return this.idx;
  }

  /** Step to another expression: +1 next, -1 previous (the PC's left/right keys). */
  step(delta: number): void {
    this.switchTo(pmod(this.idx + delta, EXPRESSIONS.length), this.seconds());
  }

  private switchTo(index: number, now: number): void {
    this.idx = index;
    this.shownAt = now;
    this.motion.setTarget(this.spec[EXPRESSIONS[index]], now);
    if (EXPRESSIONS[index] === 'speaking') this.motion.speak(galleryEnvelope(this.holdS), now);
  }

  frame(): GalleryFrame {
    let now = this.seconds();
    if (now - this.shownAt >= this.holdS) {
      this.switchTo((this.idx + 1) % EXPRESSIONS.length, now);
      now = this.seconds();
    }
    const name = EXPRESSIONS[this.idx];
    if (name === 'listening') this.motion.setLevel(galleryLevel(now - this.shownAt), now);
    const expr = this.motion.pose(now);
    const list = renderExpression(expr, now, { level: this.motion.level(now), spin: this.motion.spin(now), fx: this.motion.fx(now) });
    return { list, caption: galleryCaption(this.spec[name]), index: this.idx, expression: name, intervalMs: 1000 / thermalFps(name, null) };
  }
}
