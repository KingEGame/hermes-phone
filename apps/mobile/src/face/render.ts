/**
 * Face renderer (port of Mate `outputs/face/render.py`, drawing half): one expression → a draw list on the
 * 480 × 480 design canvas (MP-N4). Pure: a function of (expression, t, level, spin, fx).
 *
 * Style (MF-FT6d): filled cartoon. Two round eyes with pupils, thick rounded-bar brows, one filled mouth,
 * and five glyph states (glyphs.ts). Numbers and rounding follow the Python line by line so the stills match
 * the PC's PNGs (`fixtures/golden`). Motion (tweens, blink, saccades, breathing, speaking) is in motion.ts.
 */
import { IDENTITY, type DrawList, type FrameTransform, type Op, type Pt, type RGB } from './draw';
import * as glyphs from './glyphs';
import { pmod, pyRound } from './pyrandom';
import { GLYPH_STATES, type Brows, type Expression, type Eyes, type Mouth } from './spec';

export const DESIGN = 480;
export const BG: RGB = [12, 14, 22];
export const EYE_X: Readonly<Record<number, number>> = { [-1]: 160, 1: 320 };
export const EYE_Y = 200;
export const EYE_W = 96;
export const EYE_H = 120;
export const UPPER_LID_REACH = 0.55;
export const LOWER_FOLLOW_REACH = 0.45;
export const LOWER_LID_REACH = 0.7;
export const LID_TILT = 0.25;
export const CHEEK_W = 1.5;
export const CHEEK_H = 1.2;
export const SLIT_PX = 12;
export const BROW_Y = 118;
export const BROW_HALF = 52;
export const BROW_TILT_PX = 20;
export const BROW_RISE_PX = 30;
export const BROW_W = 18;
export const MOUTH_X = 240;
export const MOUTH_Y = 336;
export const MOUTH_HALF = 56;
export const MOUTH_CURVE_PX = 40;
export const MOUTH_MIN_PX = 22;
export const MOUTH_GAP_PX = 80;
export const MOUTH_STEPS = 32;
export const FEATURE_VAL = 0.95;
export const GLOW_R = 110;
export const GLOW_STEPS = 12;

/** What the signature animations do to the whole picture at one moment (render.py FaceFx). */
export interface FaceFx {
  scale: number;
  dx: number;
  dy: number;
  /** Counter-clockwise degrees, as the Python (pygame rotozoom) has it. */
  angle: number;
  dim: number;
  mouth_width: number;
  stars: readonly (readonly [number, number, number])[];
  rays: readonly (readonly [Pt, Pt])[];
}
export const NO_FX: FaceFx = { scale: 1, dx: 0, dy: 0, angle: 0, dim: 1, mouth_width: 1, stars: [], rays: [] };

/** colorsys.hsv_to_rgb */
function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  if (s === 0.0) return [v, v, v];
  const i = Math.trunc(h * 6.0);
  const f = h * 6.0 - i;
  const p = v * (1.0 - s);
  const q = v * (1.0 - s * f);
  const t = v * (1.0 - s * (1.0 - f));
  switch (i % 6) {
    case 0:
      return [v, t, p];
    case 1:
      return [q, v, p];
    case 2:
      return [p, v, t];
    case 3:
      return [p, q, v];
    case 4:
      return [t, p, v];
    default:
      return [v, p, q];
  }
}

/** RGB for the feature colour: hue in degrees, saturation 0..1, full value. */
export function featureColour(hue: number, saturation: number): RGB {
  const [r, g, b] = hsvToRgb(pmod(hue, 360.0) / 360.0, saturation, FEATURE_VAL);
  return [pyRound(r * 255), pyRound(g * 255), pyRound(b * 255)];
}

/** Glow strength 0..1 for one eye at time t (s). steady / pulse / running. */
export function glowLevel(mode: string, t: number, side = 0): number {
  if (mode === 'pulse') return 0.2 + 0.2 * (0.5 + 0.5 * Math.sin((2 * Math.PI * t) / 2.0));
  if (mode === 'running') {
    const phase = side < 0 ? 0.0 : Math.PI;
    return 0.2 + 0.2 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 0.5 * t + phase));
  }
  return 0.3;
}

export function dimmed(colour: RGB, dim: number): RGB {
  if (dim >= 1.0) return colour;
  return [0, 1, 2].map((i) => pyRound(BG[i] + (colour[i] - BG[i]) * dim)) as unknown as RGB;
}

export const glyphOf = (expr: Expression): string | null => (GLYPH_STATES.includes(expr.name) ? expr.name : null);

function upright(degrees: number): boolean {
  const d = pmod(degrees, 360.0);
  return d < 1e-9 || d > 360.0 - 1e-9;
}

function glow(cx: number, cy: number, level: number, colour: RGB): Op {
  const rings: { r: number; a: number }[] = [];
  for (let k = 0; k < GLOW_STEPS; k++) {
    const r = Math.trunc(GLOW_R * (1 - k / GLOW_STEPS));
    const a = Math.trunc(((255 * level * (k + 1)) / GLOW_STEPS) * 0.5);
    if (r > 0) rings.push({ r, a });
  }
  return { k: 'glow', cx, cy, c: colour, rings };
}

/** Design-pixel shift of both eyes (dx right, dy down). Offsets are fractions of EYE_H, y is up. */
export function eyeShift(eyes: Eyes): [number, number] {
  return [pyRound(eyes.offset_x * EYE_H), -pyRound(eyes.offset_y * EYE_H)];
}

function eye(eyes: Eyes, side: number, colour: RGB): Op {
  const [dx, dy] = eyeShift(eyes);
  const cx = EYE_X[side] + dx;
  const top = EYE_Y + dy - EYE_H / 2;
  const bottom = EYE_Y + dy + EYE_H / 2;
  const close = 1.0 - eyes.openness;
  const lidY = top + close * EYE_H * UPPER_LID_REACH;
  const floorY = bottom - close * EYE_H * LOWER_FOLLOW_REACH;
  const cheekY = bottom - eyes.lower_lid * EYE_H * LOWER_LID_REACH;
  if (Math.min(floorY, cheekY) - lidY < SLIT_PX) {
    const mid = Math.min(Math.max((lidY + Math.min(floorY, cheekY)) / 2, top + SLIT_PX / 2), bottom - SLIT_PX / 2);
    const w = pyRound(EYE_W * 0.9);
    return { k: 'rect', x: pyRound(cx - w / 2), y: pyRound(mid - SLIT_PX / 2), w, h: SLIT_PX, c: colour, radius: Math.floor(SLIT_PX / 2) };
  }
  const pad = 8;
  const ox = pyRound(cx - EYE_W / 2) - pad;
  const oy = pyRound(top) - pad;
  const lw = EYE_W + 2 * pad;
  const lh = EYE_H + 2 * pad;
  const pupilR = (0.1 + 0.22 * eyes.pupil_size) * EYE_W;
  const offX = eyes.pupil_x * Math.max(0.0, EYE_W / 2 - pupilR) * 0.7;
  const offY = eyes.pupil_y * Math.max(0.0, EYE_H / 2 - pupilR) * 0.7;
  const fills: Op[] = [
    { k: 'ellipse', x: pad, y: pad, w: EYE_W, h: EYE_H, c: colour },
    { k: 'circle', cx: pyRound(pad + EYE_W / 2 + offX), cy: pyRound(pad + EYE_H / 2 + offY), r: pyRound(pupilR), c: BG },
  ];
  const slope = eyes.lid_angle * LID_TILT * EYE_H;
  const innerY = lidY + slope;
  const outerY = lidY - slope;
  const [leftY, rightY] = side > 0 ? [innerY, outerY] : [outerY, innerY];
  const erases: Op[] = [
    {
      k: 'poly',
      c: colour,
      pts: [
        [0, 0],
        [lw, 0],
        [lw, pyRound(rightY - oy) - 1],
        [0, pyRound(leftY - oy) - 1],
      ],
    },
  ];
  if (close > 0) erases.push({ k: 'rect', x: 0, y: pyRound(floorY - oy), w: lw, h: lh, c: colour, radius: 0 });
  if (eyes.lower_lid > 0) {
    const cheekW = pyRound(EYE_W * CHEEK_W);
    const cheekH = pyRound(EYE_H * CHEEK_H);
    erases.push({ k: 'ellipse', x: pyRound(pad + EYE_W / 2 - cheekW / 2), y: pyRound(cheekY - oy), w: cheekW, h: cheekH, c: colour });
  }
  return { k: 'layer', x: ox, y: oy, w: lw, h: lh, fills, erases };
}

function brow(brows: Brows, side: number, colour: RGB): Op[] {
  const cx = EYE_X[side];
  const half = BROW_HALF;
  const lift = side < 0 ? brows.offset_y_left : brows.offset_y_right;
  const y = BROW_Y - brows.height * BROW_RISE_PX - pyRound(lift * EYE_H);
  const tilt = brows.angle * BROW_TILT_PX;
  const outer: Pt = [pyRound(cx + side * half), pyRound(y + tilt)];
  const inner: Pt = [pyRound(cx - side * half), pyRound(y - tilt)];
  return [
    { k: 'line', a: outer, b: inner, w: BROW_W, c: colour },
    { k: 'circle', cx: outer[0], cy: outer[1], r: Math.floor(BROW_W / 2), c: colour },
    { k: 'circle', cx: inner[0], cy: inner[1], r: Math.floor(BROW_W / 2), c: colour },
  ];
}

/** Where the mouth sits: (x of its middle, y of its upper lip at the ends), offsets applied. */
export function mouthOrigin(mouth: Mouth): [number, number] {
  return [MOUTH_X + pyRound(mouth.offset_x * 2 * MOUTH_HALF), MOUTH_Y - pyRound(mouth.offset_y * 2 * MOUTH_HALF)];
}

/** Upper and lower edge of the filled mouth, left to right. */
export function mouthPoints(mouth: Mouth, width = 1.0): [Pt[], Pt[]] {
  const [mx, my] = mouthOrigin(mouth);
  const half = MOUTH_HALF * width;
  const total = MOUTH_MIN_PX + mouth.openness * (MOUTH_GAP_PX - MOUTH_MIN_PX);
  const power = 4.0 - 2.0 * mouth.openness;
  const upper: Pt[] = [];
  const lower: Pt[] = [];
  for (let i = 0; i <= MOUTH_STEPS; i++) {
    const u = i / MOUTH_STEPS;
    const s = 2 * u - 1;
    const x = mx - half + 2 * half * u;
    const y = my + mouth.curve * MOUTH_CURVE_PX * (1 - s * s);
    const hang = total * Math.max(0.0, 1.0 - Math.abs(s) ** power) ** (1.0 / power);
    upper.push([pyRound(x), pyRound(y)]);
    lower.push([pyRound(x), pyRound(y + hang)]);
  }
  return [upper, lower];
}

function mouthOp(mouth: Mouth, colour: RGB, width: number): Op {
  const [upper, lower] = mouthPoints(mouth, width);
  return { k: 'poly', pts: [...upper, ...lower.reverse()], c: colour };
}

/**
 * Draw `expr` on the 480 design canvas.
 *
 * `level` is the mic level 0..1 for the listening meter (null: its idle animation). `spin` is the search spin
 * in clockwise degrees about SPIN_CENTRE (Motion.spin(now) when the live face draws; null: the steady spin for
 * `t`: stills, gallery); every other expression stays upright. `fx` brings the signature animations; its
 * whole-face moves (scale, shift, tilt) go to `transform`, as in `render_to_size`. `breath` multiplies fx.scale.
 */
export function renderExpression(
  expr: Expression,
  t = 0.0,
  opts: { level?: number | null; spin?: number | null; fx?: FaceFx; breath?: number } = {},
): DrawList {
  const fx = opts.fx ?? NO_FX;
  const level = opts.level ?? null;
  const gl = glyphOf(expr);
  let spin = opts.spin ?? null;
  if (gl !== 'search') spin = 0.0;
  else if (spin === null) spin = glyphs.spinAngle(t);
  const colour = dimmed(featureColour(expr.colour.hue, expr.colour.saturation), fx.dim);
  const ops: Op[] = [];
  const [dx, dy] = eyeShift(expr.eyes);
  for (const side of [-1, 1]) ops.push(glow(EYE_X[side] + dx, EYE_Y + dy, glowLevel(expr.colour.mode, t, side), colour));
  for (const [x, y, radius] of fx.stars) ops.push(glyphs.drawStar(colour, x, y, radius));
  ops.push(...glyphs.drawBurst(colour, fx.rays));
  if (gl === 'thinking') ops.push(...glyphs.drawThoughtBubble(colour, EYE_X[1] + dx, EYE_Y + dy, t));
  for (const side of [-1, 1]) {
    ops.push(eye(expr.eyes, side, colour));
    ops.push(...brow(expr.brows, side, colour));
  }
  if (gl === 'listening') {
    const [mx, my] = mouthOrigin(expr.mouth);
    ops.push(...glyphs.drawMeter(colour, mx, my + glyphs.METER_DROP, level, t));
  } else {
    ops.push(mouthOp(expr.mouth, colour, fx.mouth_width));
  }
  if (gl === 'sleep') ops.push(...glyphs.drawSleepZ(colour, BG, t));
  else if (gl === 'problem') ops.push(...glyphs.drawBadge(colour, BG));
  else if (expr.name === 'waiting') ops.push(...glyphs.drawQuestion(colour, BG, EYE_X[1] + dx, EYE_Y + dy, t));
  const transform: FrameTransform = {
    ...IDENTITY,
    spin: upright(spin) ? 0 : spin,
    scale: (opts.breath ?? 1.0) * fx.scale,
    tilt: -fx.angle,
    dx: fx.dx,
    dy: fx.dy,
  };
  return { size: DESIGN, bg: BG, ops, transform };
}
