/**
 * A small software rasteriser for the draw list (MP-N4), with anti-aliasing OFF: pixel-centre sampling, the
 * same rule as an SVG renderer with `shape-rendering: crispEdges`, and as the PC's non-AA `pygame.draw` calls.
 *
 * It exists for the headless parity tests (`parity.test.ts`) and the gallery test: the Node test runner has
 * no canvas, and the shipped surface (react-native-svg) only runs on the phone. The SVG mapping the phone uses
 * (`svg.ts`) is cross-checked against a real SVG renderer by `scripts/face-svg-parity.ts`.
 *
 * Output is RGBA, 8 bit, straight alpha, always opaque for a whole frame.
 */
import type { DrawList, Op, Pt, RGB } from './draw';
import { isIdentity } from './draw';
import { SPIN_CENTRE } from './glyphs';

export interface Image {
  w: number;
  h: number;
  /** RGBA, row-major. */
  data: Uint8Array;
}

function blank(w: number, h: number): Image {
  return { w, h, data: new Uint8Array(w * h * 4) };
}

type Inside = (x: number, y: number) => boolean;

/** Source-over of an opaque colour with alpha 0..1 (a destination pixel may itself be transparent). */
function over(img: Image, i: number, c: RGB, a: number): void {
  const d = img.data;
  const da = d[i + 3] / 255;
  const oa = a + da * (1 - a);
  if (oa <= 0) return;
  for (let k = 0; k < 3; k++) d[i + k] = Math.round((c[k] * a + d[i + k] * da * (1 - a)) / oa);
  d[i + 3] = Math.round(oa * 255);
}

function forPixels(img: Image, x0: number, y0: number, x1: number, y1: number, fn: (x: number, y: number, i: number) => void): void {
  const ax = Math.max(0, Math.floor(x0));
  const ay = Math.max(0, Math.floor(y0));
  const bx = Math.min(img.w, Math.ceil(x1));
  const by = Math.min(img.h, Math.ceil(y1));
  for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) fn(x + 0.5, y + 0.5, (y * img.w + x) * 4);
}

function pointInPolygon(pts: readonly Pt[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function insideRoundRect(x: number, y: number, rx: number, ry: number, w: number, h: number, r: number): boolean {
  if (x < rx || x > rx + w || y < ry || y > ry + h) return false;
  r = Math.min(r, w / 2, h / 2);
  const cx = x < rx + r ? rx + r : x > rx + w - r ? rx + w - r : x;
  const cy = y < ry + r ? ry + r : y > ry + h - r ? ry + h - r : y;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/** The test for "is this sample inside the shape", and its bounding box. Null for ops that are not plain shapes. */
function shape(op: Op): { box: [number, number, number, number]; inside: Inside } | null {
  switch (op.k) {
    case 'circle':
      return { box: [op.cx - op.r, op.cy - op.r, op.cx + op.r, op.cy + op.r], inside: (x, y) => (x - op.cx) ** 2 + (y - op.cy) ** 2 <= op.r * op.r };
    case 'ellipse': {
      const cx = op.x + op.w / 2;
      const cy = op.y + op.h / 2;
      return { box: [op.x, op.y, op.x + op.w, op.y + op.h], inside: (x, y) => ((x - cx) / (op.w / 2)) ** 2 + ((y - cy) / (op.h / 2)) ** 2 <= 1 };
    }
    case 'rect':
      return { box: [op.x, op.y, op.x + op.w, op.y + op.h], inside: (x, y) => insideRoundRect(x, y, op.x, op.y, op.w, op.h, op.radius) };
    case 'poly': {
      const xs = op.pts.map((p) => p[0]);
      const ys = op.pts.map((p) => p[1]);
      return { box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], inside: (x, y) => pointInPolygon(op.pts, x, y) };
    }
    case 'line': {
      const [ax, ay] = op.a;
      const [bx, by] = op.b;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const half = op.w / 2;
      const pad = half + 1;
      return {
        box: [Math.min(ax, bx) - pad, Math.min(ay, by) - pad, Math.max(ax, bx) + pad, Math.max(ay, by) + pad],
        inside: (x, y) => {
          if (len2 === 0) return false;
          const t = ((x - ax) * dx + (y - ay) * dy) / len2;
          if (t < 0 || t > 1) return false; // butt ends
          const px = ax + t * dx;
          const py = ay + t * dy;
          return (x - px) ** 2 + (y - py) ** 2 <= half * half;
        },
      };
    }
    default:
      return null;
  }
}

function draw(img: Image, op: Op, erase: boolean): void {
  if (op.k === 'glow') {
    const rings = [...op.rings].sort((p, q) => p.r - q.r); // innermost first: the first one that contains the sample wins
    const outer = rings[rings.length - 1].r;
    forPixels(img, op.cx - outer, op.cy - outer, op.cx + outer, op.cy + outer, (x, y, i) => {
      const d2 = (x - op.cx) ** 2 + (y - op.cy) ** 2;
      const ring = rings.find((r) => d2 <= r.r * r.r);
      if (ring) over(img, i, op.c, ring.a / 255);
    });
    return;
  }
  if (op.k === 'layer') {
    const layer = blank(op.w, op.h);
    for (const f of op.fills) draw(layer, f, false);
    for (const e of op.erases) draw(layer, e, true);
    forPixels(img, op.x, op.y, op.x + op.w, op.y + op.h, (x, y, i) => {
      const j = (Math.floor(y - op.y) * op.w + Math.floor(x - op.x)) * 4;
      const a = layer.data[j + 3] / 255;
      if (a > 0) over(img, i, [layer.data[j], layer.data[j + 1], layer.data[j + 2]], a);
    });
    return;
  }
  const s = shape(op);
  if (!s) return;
  forPixels(img, s.box[0], s.box[1], s.box[2], s.box[3], (x, y, i) => {
    if (!s.inside(x, y)) return;
    if (erase) img.data.fill(0, i, i + 4);
    else over(img, i, op.c, 1);
  });
}

type Mat = readonly [number, number, number, number, number, number]; // a b c d e f: x' = ax + cy + e, y' = bx + dy + f

const mul = (m: Mat, n: Mat): Mat => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const translate = (x: number, y: number): Mat => [1, 0, 0, 1, x, y];
const scaleM = (s: number): Mat => [s, 0, 0, s, 0, 0];
const rotate = (deg: number, cx = 0, cy = 0): Mat => {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return mul(mul(translate(cx, cy), [c, s, -s, c, 0, 0]), translate(-cx, -cy));
};
function invert(m: Mat): Mat {
  const det = m[0] * m[3] - m[1] * m[2];
  const a = m[3] / det;
  const b = -m[1] / det;
  const c = -m[2] / det;
  const d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}

/** Rasterise a draw list at its design size (480): the picture, background included. */
export function rasterise(list: DrawList): Image {
  const n = list.size;
  const design = blank(n, n);
  for (let i = 0; i < n * n; i++) {
    design.data[i * 4] = list.bg[0];
    design.data[i * 4 + 1] = list.bg[1];
    design.data[i * 4 + 2] = list.bg[2];
    design.data[i * 4 + 3] = 255;
  }
  for (const op of list.ops) draw(design, op, false);
  if (isIdentity(list.transform)) return design;

  // The frame transform (spin, then scale/tilt about the middle, then shift), applied by sampling backwards,
  // as the PC does with rotozoom / smoothscale.
  const { spin, scale, tilt, dx, dy } = list.transform;
  const mid = n / 2;
  let m: Mat = translate(mid + dx, mid + dy);
  m = mul(m, rotate(tilt));
  m = mul(m, scaleM(scale));
  m = mul(m, translate(-mid, -mid));
  m = mul(m, rotate(spin, SPIN_CENTRE[0], SPIN_CENTRE[1]));
  const inv = invert(m);
  const out = blank(n, n);
  const bgAt = (k: number): number => list.bg[k];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const sx = inv[0] * (x + 0.5) + inv[2] * (y + 0.5) + inv[4] - 0.5;
      const sy = inv[1] * (x + 0.5) + inv[3] * (y + 0.5) + inv[5] - 0.5;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const o = (y * n + x) * 4;
      for (let k = 0; k < 3; k++) {
        const at = (px: number, py: number): number => (px < 0 || py < 0 || px >= n || py >= n ? bgAt(k) : design.data[(py * n + px) * 4 + k]);
        out.data[o + k] = Math.round(
          at(x0, y0) * (1 - fx) * (1 - fy) + at(x0 + 1, y0) * fx * (1 - fy) + at(x0, y0 + 1) * (1 - fx) * fy + at(x0 + 1, y0 + 1) * fx * fy,
        );
      }
      out.data[o + 3] = 255;
    }
  }
  return out;
}

export interface Metrics {
  /** Mean absolute difference over the R, G and B channels, 0..255. */
  mad: number;
  /** Share of pixels, in percent, where any channel differs by more than `threshold`. */
  pctOver: number;
}

/** The metrics of acceptance criterion A8 (spec §6). */
export function compare(a: Image, b: Image, threshold = 24): Metrics {
  if (a.w !== b.w || a.h !== b.h) throw new Error(`size mismatch ${a.w}x${a.h} vs ${b.w}x${b.h}`);
  const px = a.w * a.h;
  let sum = 0;
  let over = 0;
  for (let i = 0; i < px; i++) {
    let worst = 0;
    for (let k = 0; k < 3; k++) {
      const d = Math.abs(a.data[i * 4 + k] - b.data[i * 4 + k]);
      sum += d;
      if (d > worst) worst = d;
    }
    if (worst > threshold) over++;
  }
  return { mad: sum / (px * 3), pctOver: (100 * over) / px };
}

/** Pixels that are not the background colour: "is there a face in this picture". */
export function inkPixels(img: Image, bg: RGB): number {
  let n = 0;
  for (let i = 0; i < img.w * img.h; i++) if (img.data[i * 4] !== bg[0] || img.data[i * 4 + 1] !== bg[1] || img.data[i * 4 + 2] !== bg[2]) n++;
  return n;
}
