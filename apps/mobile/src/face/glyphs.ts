/**
 * Glyph states of the face (port of Mate `outputs/face/glyphs.py`, 301 lines, MF-FT6d/e/g).
 *
 * Five system states: thinking (thought bubble), search (the whole face spins), sleep («z»), problem («!»
 * badge), listening (5-bar meter); plus the waiting «?», the joy sparkles and the surprise burst lines.
 * Every function is a function of the time `t` (and the mic level); drawing returns draw-list ops.
 */
import type { Op, Pt, RGB } from './draw';
import { clamp, pmod, pyRound, type Rng } from './pyrandom';

// thinking
export const BUBBLE_OFFSETS: readonly Pt[] = [
  [72, -80],
  [96, -114],
  [100, -156],
];
export const BUBBLE_R = [8, 13, 20] as const;
export const THINK_PERIOD_S = 1.4;
export const BUBBLE_STAGGER = 0.12;
export const BUBBLE_GROW = 0.16;
export const BUBBLE_OUT_AT = 0.86;
export const BUBBLE_PULSE = 0.08;
export const BUBBLE_BOB = 3;

// search
export const SPIN_TURN_S = 2.0;
export const SPIN_PAUSE_S = 0.6;
export const SPIN_RAMP_S = 0.3;
export const SPIN_CENTRE: Pt = [227, 203];

// sleep
export const Z_PERIOD_S = 4.0;
export const Z_SIZES = [40, 28] as const;
export const Z_LEFT = 396;
export const Z_TOP = 112;
export const Z_RISE = 84;
export const Z_SWAY_PX = 6;
export const Z_STROKE = 9;

// problem
export const BADGE_X = 420;
export const BADGE_Y = 62;
export const BADGE_R = 28;

// listening
export const METER_BARS = 5;
export const BAR_W = 14;
export const BAR_GAP = 10;
export const BAR_MIN = 16;
export const BAR_MAX = 64;
export const METER_PROFILE = [0.55, 0.85, 1.0, 0.85, 0.55] as const;
export const IDLE_PERIOD_S = 2.6;
export const METER_DROP = 16;

// waiting «?»
export const QMARK_OFFSET: Pt = [112, -146];
export const QMARK_R = 11;
export const QMARK_STROKE = 7;
export const QMARK_PERIOD_S = 1.5;
export const QMARK_ALPHA: readonly [number, number] = [0.6, 1.0];

// joy sparkles, surprise burst
export const CENTRE: Pt = [240, 240];
export const SPARKLES_MIN = 5;
export const SPARKLES_MAX = 7;
export const SPARKLE_REACH: Pt = [205, 200];
export const SPARKLE_R: readonly [number, number] = [10, 17];
export const SPARKLE_DELAY_S = 0.45;
export const SPARKLE_LIFE_S = 0.55;
export const BURST_MIN = 6;
export const BURST_MAX = 8;
export const BURST_S = 0.4;
export const BURST_R0 = 150;
export const BURST_DRIFT = 14;
export const BURST_LEN: readonly [number, number] = [6, 26];
export const BURST_WIDTH = 8;

const smooth = (p: number): number => {
  p = clamp(p, 0, 1);
  return p * p * (3 - 2 * p);
};

/** `colour` faded toward `bg` by `alpha` (glyphs.py `_blend`). */
export function blend(colour: RGB, bg: RGB, alpha: number): RGB {
  return [pyRound(bg[0] + (colour[0] - bg[0]) * alpha), pyRound(bg[1] + (colour[1] - bg[1]) * alpha), pyRound(bg[2] + (colour[2] - bg[2]) * alpha)];
}

// ── thinking ──────────────────────────────────────────────────────────────
export type Circle = readonly [number, number, number];

/** (x, y, radius) of the small, medium and large circle at time t; radius 0 = not there. */
export function thoughtBubble(cx: number, cy: number, t: number): Circle[] {
  const p = pmod(t / THINK_PERIOD_S, 1.0);
  const fade = 1.0 - smooth((p - BUBBLE_OUT_AT) / (1.0 - BUBBLE_OUT_AT));
  return BUBBLE_OFFSETS.map(([ox, oy], k) => {
    const radius = BUBBLE_R[k];
    const scale = smooth((p - k * BUBBLE_STAGGER) / BUBBLE_GROW) * fade;
    const swell = Math.sin(2.0 * Math.PI * (p - 0.12 * k));
    const bob = BUBBLE_BOB * scale * Math.sin(2.0 * Math.PI * (p - 0.15 * k));
    return [cx + ox, cy + oy - pyRound(bob), pyRound(radius * scale * (1.0 + BUBBLE_PULSE * swell))] as const;
  });
}

export function drawThoughtBubble(colour: RGB, cx: number, cy: number, t: number): Op[] {
  const ops: Op[] = [];
  for (const [x, y, r] of thoughtBubble(cx, cy, t)) if (r >= 2) ops.push({ k: 'circle', cx: x, cy: y, r, c: colour });
  return ops;
}

// ── search ────────────────────────────────────────────────────────────────
/** The search spin at time t from its own start, clockwise degrees (0 while upright). */
export function spinAngle(t: number): number {
  const u = pmod(t, SPIN_TURN_S + SPIN_PAUSE_S);
  if (u >= SPIN_TURN_S) return 0.0;
  return 360.0 * smooth(u / SPIN_TURN_S);
}

// ── sleep ─────────────────────────────────────────────────────────────────
/** (left, top, alpha) of floating z number `index` at time t. */
export function zState(t: number, index: number): [number, number, number] {
  const p = pmod(t / Z_PERIOD_S + [0.5, 0.0][index], 1.0);
  const left = Z_LEFT + pyRound(Z_SWAY_PX * Math.sin(2.0 * Math.PI * (p + 0.3 * index)));
  const top = Z_TOP + pyRound(Z_RISE * (1.0 - p));
  const alpha = clamp(4.0 * Math.min(p, 1.0 - p), 0.0, 1.0);
  return [left, top, alpha];
}

/** A thick polyline: pygame.draw.lines (butt segments) plus a disc at every joint, as the glyph code does. */
function strokeWithJoints(pts: readonly Pt[], width: number, colour: RGB, jointR: number): Op[] {
  const ops: Op[] = [];
  for (let i = 0; i + 1 < pts.length; i++) ops.push({ k: 'line', a: pts[i], b: pts[i + 1], w: width, c: colour });
  for (const [x, y] of pts) ops.push({ k: 'circle', cx: x, cy: y, r: jointR, c: colour });
  return ops;
}

export function drawZ(colour: RGB, left: number, top: number, size: number): Op[] {
  const pts: Pt[] = [
    [left, top],
    [left + size, top],
    [left, top + size],
    [left + size, top + size],
  ];
  return strokeWithJoints(pts, Z_STROKE, colour, Math.trunc(Z_STROKE / 2));
}

export function drawSleepZ(colour: RGB, bg: RGB, t: number): Op[] {
  const ops: Op[] = [];
  Z_SIZES.forEach((size, index) => {
    const [left, top, alpha] = zState(t, index);
    if (alpha > 0.02) ops.push(...drawZ(blend(colour, bg, alpha), left, top, size));
  });
  return ops;
}

// ── problem ───────────────────────────────────────────────────────────────
/** A filled disc with a «!» cut out of it, at the top right. */
export function drawBadge(colour: RGB, bg: RGB): Op[] {
  return [
    { k: 'circle', cx: BADGE_X, cy: BADGE_Y, r: BADGE_R, c: colour },
    { k: 'rect', x: BADGE_X - 4, y: BADGE_Y - 17, w: 8, h: 24, c: bg, radius: 4 },
    { k: 'circle', cx: BADGE_X, cy: BADGE_Y + 16, r: 5, c: bg },
  ];
}

// ── listening ─────────────────────────────────────────────────────────────
/** Heights (px) of the five bars. `level` null: no level on the bus, an idle animation runs. */
export function meterHeights(level: number | null, t: number): number[] {
  let base: number;
  let wobble: number;
  if (level === null) {
    base = 0.35 + 0.2 * Math.sin((2.0 * Math.PI * t) / IDLE_PERIOD_S);
    wobble = 0.35;
  } else {
    base = clamp(level, 0.0, 1.0);
    wobble = 0.2;
  }
  return METER_PROFILE.map((weight, k) => {
    const own = 0.5 + 0.5 * Math.sin((2.0 * Math.PI * t) / 1.7 + k * 1.3);
    const share = clamp(base * weight * (1.0 - wobble + wobble * 2.0 * own), 0.0, 1.0);
    return pyRound(BAR_MIN + (BAR_MAX - BAR_MIN) * share);
  });
}

export const meterSpan = (): number => METER_BARS * BAR_W + (METER_BARS - 1) * BAR_GAP;

export function drawMeter(colour: RGB, cx: number, cy: number, level: number | null, t: number): Op[] {
  const left = cx - Math.floor(meterSpan() / 2);
  return meterHeights(level, t).map((height, k) => ({
    k: 'rect' as const,
    x: left + k * (BAR_W + BAR_GAP),
    y: cy - Math.floor(height / 2),
    w: BAR_W,
    h: height,
    c: colour,
    radius: Math.floor(BAR_W / 2),
  }));
}

// ── waiting «?» ───────────────────────────────────────────────────────────
export function questionAlpha(t: number): number {
  const [lo, hi] = QMARK_ALPHA;
  return lo + (hi - lo) * (0.5 + 0.5 * Math.sin((2.0 * Math.PI * t) / QMARK_PERIOD_S));
}

/** The stroke of a «?» centred on (gx, gy): a hook over the top, then down to the stem. */
export function questionPoints(gx: number, gy: number): Pt[] {
  const acy = gy - 10;
  const pts: Pt[] = [];
  for (let step = 0; step < 21; step++) {
    const angle = ((205.0 - (245.0 * step) / 20) * Math.PI) / 180;
    pts.push([pyRound(gx + QMARK_R * Math.cos(angle)), pyRound(acy - QMARK_R * Math.sin(angle))]);
  }
  pts.push([gx + 2, acy + 13], [gx, gy + 6]);
  return pts;
}

export function drawQuestion(colour: RGB, bg: RGB, cx: number, cy: number, t: number): Op[] {
  const gx = cx + QMARK_OFFSET[0];
  const gy = cy + QMARK_OFFSET[1];
  const shade = blend(colour, bg, questionAlpha(t));
  const ops = strokeWithJoints(questionPoints(gx, gy), QMARK_STROKE, shade, Math.trunc(QMARK_STROKE / 2));
  ops.push({ k: 'circle', cx: gx, cy: gy + 20, r: Math.trunc(QMARK_STROKE / 2) + 1, c: shade });
  return ops;
}

// ── joy sparkles and surprise burst lines ─────────────────────────────────
/** (x, y, tip radius, delay s) */
export type Sparkle = readonly [number, number, number, number];
export type Star = readonly [number, number, number];
export type Segment = readonly [Pt, Pt];

export function makeSparkles(rng: Rng): Sparkle[] {
  const count = rng.randint(SPARKLES_MIN, SPARKLES_MAX);
  const turn0 = rng.uniform(0.0, 2.0 * Math.PI);
  const stars: Sparkle[] = [];
  for (let k = 0; k < count; k++) {
    const angle = turn0 + (2.0 * Math.PI * (k + rng.uniform(-0.2, 0.2))) / count;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const x = CENTRE[0] + SPARKLE_REACH[0] * Math.sign(c) * Math.abs(c) ** 0.7;
    const y = CENTRE[1] + SPARKLE_REACH[1] * Math.sign(s) * Math.abs(s) ** 0.7;
    stars.push([pyRound(x), pyRound(y), rng.randint(SPARKLE_R[0], SPARKLE_R[1]), rng.uniform(0.0, SPARKLE_DELAY_S)]);
  }
  return stars;
}

export function sparklesAlive(layout: readonly Sparkle[], since: number): Star[] {
  const out: Star[] = [];
  for (const [x, y, radius, delay] of layout) {
    const p = (since - delay) / SPARKLE_LIFE_S;
    if (p > 0.0 && p < 1.0) out.push([x, y, Math.max(1, pyRound(radius * Math.sin(Math.PI * p)))]);
  }
  return out;
}

/** A 4-point star: tips up, down, left and right, pinched in between. */
export function drawStar(colour: RGB, x: number, y: number, radius: number): Op {
  const waist = radius * 0.3;
  const pts: Pt[] = [];
  for (let k = 0; k < 8; k++) {
    const reach = k % 2 === 0 ? radius : waist;
    const angle = (k * Math.PI) / 4;
    pts.push([x + reach * Math.cos(angle), y + reach * Math.sin(angle)]);
  }
  return { k: 'poly', pts, c: colour };
}

export function makeBurst(rng: Rng): number[] {
  const count = rng.randint(BURST_MIN, BURST_MAX);
  const turn0 = rng.uniform(0.0, 2.0 * Math.PI);
  const angles: number[] = [];
  for (let k = 0; k < count; k++) angles.push(turn0 + (2.0 * Math.PI * (k + rng.uniform(-0.15, 0.15))) / count);
  return angles;
}

export function burstSegments(layout: readonly number[], since: number): Segment[] {
  const p = since / BURST_S;
  if (!(p >= 0.0 && p < 1.0)) return [];
  const r0 = BURST_R0 + BURST_DRIFT * p;
  const r1 = r0 + BURST_LEN[0] + BURST_LEN[1] * Math.sin(Math.PI * p);
  return layout.map(
    (a) =>
      [
        [pyRound(CENTRE[0] + r0 * Math.cos(a)), pyRound(CENTRE[1] + r0 * Math.sin(a))],
        [pyRound(CENTRE[0] + r1 * Math.cos(a)), pyRound(CENTRE[1] + r1 * Math.sin(a))],
      ] as const,
  );
}

export function drawBurst(colour: RGB, segments: readonly Segment[]): Op[] {
  const ops: Op[] = [];
  for (const [a, b] of segments) {
    ops.push({ k: 'line', a, b, w: BURST_WIDTH, c: colour });
    ops.push({ k: 'circle', cx: a[0], cy: a[1], r: Math.trunc(BURST_WIDTH / 2), c: colour });
    ops.push({ k: 'circle', cx: b[0], cy: b[1], r: Math.trunc(BURST_WIDTH / 2), c: colour });
  }
  return ops;
}
