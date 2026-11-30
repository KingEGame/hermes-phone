/**
 * Pure helpers for the graph page's own touch and label behaviour (DOM-free; `view.test.ts` pins them).
 *
 * The package already does the single-finger pan, the two-finger pinch (anchored on the fingers' midpoint) and
 * the desktop wheel / double-click. What it does NOT do on a touch screen is a double tap - its `touchstart`
 * calls preventDefault, so the browser never synthesises `dblclick` - hence `TapTracker`.
 */

export interface TapOptions {
  /** Longest pause between the two taps of a double tap. */
  gapMs: number;
  /** How far apart (px) the two taps may land. */
  slop: number;
  /** A finger that moves more than this (px) is a pan, not a tap. */
  moveSlop: number;
  /** A finger held longer than this (ms) is not a tap. */
  holdMs: number;
}

export const TAP_DEFAULTS: TapOptions = { gapMs: 300, slop: 36, moveSlop: 10, holdMs: 400 };

export type TapResult = 'tap' | 'double' | null;

/**
 * Double tap = the second finger lands within `gapMs` of the first lifting, near it (the way Android measures
 * it), and both are short and still. Timestamps are the events' own (`event.timeStamp`), so a busy main thread
 * does not stretch the gap.
 */
export class TapTracker {
  private opts: TapOptions;
  private down: { t: number; x: number; y: number } | null = null;
  private valid = false;
  private second = false;
  private last: { t: number; x: number; y: number } | null = null;

  constructor(opts: Partial<TapOptions> = {}) {
    this.opts = { ...TAP_DEFAULTS, ...opts };
  }

  /** `touches` = fingers on the screen after this touchstart. A second finger turns the gesture into a pinch. */
  start(t: number, x: number, y: number, touches: number): void {
    if (touches !== 1) {
      this.valid = false;
      this.second = false;
      this.down = null;
      this.last = null;
      return;
    }
    const prev = this.last;
    this.second = !!prev && t - prev.t <= this.opts.gapMs && Math.hypot(x - prev.x, y - prev.y) <= this.opts.slop;
    this.down = { t, x, y };
    this.valid = true;
  }

  move(x: number, y: number): void {
    if (!this.down || !this.valid) return;
    if (Math.hypot(x - this.down.x, y - this.down.y) > this.opts.moveSlop) {
      this.valid = false;
      this.last = null;
    }
  }

  /** `touches` = fingers still on the screen after this touchend. */
  end(t: number, x: number, y: number, touches: number): TapResult {
    if (touches > 0) {
      this.valid = false;
      return null;
    }
    const down = this.down;
    const valid = this.valid;
    const second = this.second;
    this.down = null;
    this.valid = false;
    this.second = false;
    if (!down || !valid || t - down.t > this.opts.holdMs) {
      this.last = null;
      return null;
    }
    if (second) {
      this.last = null;
      return 'double';
    }
    this.last = { t, x, y };
    return 'tap';
  }

  reset(): void {
    this.down = null;
    this.valid = false;
    this.second = false;
    this.last = null;
  }
}

/** Zoom factor of a double tap, of the −/+ buttons (kept as one constant so the test pins the feel). */
export const DOUBLE_TAP_ZOOM = 2.2;
export const BUTTON_ZOOM = 1.6;

// ── labels ─────────────────────────────────────────────────────────────────

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * Which captions are drawn at which zoom (the package draws none of its own): project names while the
 * whole memory is in view, note titles once cards are big enough to read, fact names when hexagons are.
 * Each fades across a band so nothing pops.
 */
export const LABEL_ZOOM = {
  clusterFadeStart: 0.34, // project names are fully opaque below this ...
  clusterFadeEnd: 0.52, // ... and gone above this
  docStart: 0.22,
  docFull: 0.36,
  factStart: 0.5,
  factFull: 0.8,
} as const;

export function clusterLabelAlpha(zoom: number): number {
  return clamp01((LABEL_ZOOM.clusterFadeEnd - zoom) / (LABEL_ZOOM.clusterFadeEnd - LABEL_ZOOM.clusterFadeStart));
}

export function docLabelAlpha(zoom: number): number {
  return clamp01((zoom - LABEL_ZOOM.docStart) / (LABEL_ZOOM.docFull - LABEL_ZOOM.docStart));
}

export function factLabelAlpha(zoom: number): number {
  return clamp01((zoom - LABEL_ZOOM.factStart) / (LABEL_ZOOM.factFull - LABEL_ZOOM.factStart));
}

export function ellipsize(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/** Same naming as the RN chips (`projectChips`): the owner's own notes and the unfiled ones get Russian names. */
export function projectTitle(key: string): string {
  if (key === 'user') return 'Обо мне';
  if (key === 'unsorted') return 'Без проекта';
  return key;
}

/**
 * Greedy label collision: `place` says whether a box is free and, if it is, books it. Boxes are bucketed on a
 * coarse grid so a screenful of candidates stays cheap.
 */
export class LabelPlacer {
  private cells = new Map<number, Array<[number, number, number, number]>>();
  private count = 0;

  constructor(
    private readonly cell = 96,
    private readonly limit = 400,
  ) {}

  get placed(): number {
    return this.count;
  }

  /** Box = [x, y, width, height], top-left origin. */
  place(x: number, y: number, w: number, h: number): boolean {
    if (this.count >= this.limit) return false;
    const x0 = Math.floor(x / this.cell);
    const x1 = Math.floor((x + w) / this.cell);
    const y0 = Math.floor(y / this.cell);
    const y1 = Math.floor((y + h) / this.cell);
    const key = (cx: number, cy: number) => (cx + 4096) * 8192 + (cy + 4096);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const bucket = this.cells.get(key(cx, cy));
        if (!bucket) continue;
        for (const [bx, by, bw, bh] of bucket) {
          if (x < bx + bw && x + w > bx && y < by + bh && y + h > by) return false;
        }
      }
    }
    const box: [number, number, number, number] = [x, y, w, h];
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const k = key(cx, cy);
        const bucket = this.cells.get(k);
        if (bucket) bucket.push(box);
        else this.cells.set(k, [box]);
      }
    }
    this.count++;
    return true;
  }
}
