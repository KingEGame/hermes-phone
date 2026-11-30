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

const smooth = (t: number) => {
  const c = clamp01(t);
  return c * c * (3 - 2 * c);
};

// ── fact level of detail ───────────────────────────────────────────────────

/**
 * The package draws a fact narrower than 8 screen px as a dot of AT LEAST 2 px radius (plus a faint halo), however
 * small the fact really is - so far out, the dots of one note, 4 px wide at a 4 px pitch, melt into one smear and
 * run into the next note's. A dot only has room once the pitch between two facts covers its diameter (+1 px air).
 */
export function factScreenRadius(zoom: number, factSize = 36): number {
  const size = factSize * zoom;
  return size < 8 ? Math.max(2, size * 0.45) : size / 2;
}

/** Are facts drawn at this zoom? `pitch` = nearest two facts of one note (world units, `FACT_PITCH`). */
export function factsVisible(zoom: number, pitch: number): boolean {
  return pitch * zoom >= 2 * factScreenRadius(zoom) + 1;
}

// ── bridges between islands ────────────────────────────────────────────────

/**
 * Cross-project links come in two forms that trade places by zoom: one aggregated arc per pair of islands while
 * the islands are small on the screen, and the individual fact-to-fact lines once facts have room.
 */
export const BRIDGE_ZOOM = { detailStart: 0.22, detailFull: 0.45 } as const;

export function bridgeDetailAlpha(zoom: number): number {
  return smooth((zoom - BRIDGE_ZOOM.detailStart) / (BRIDGE_ZOOM.detailFull - BRIDGE_ZOOM.detailStart));
}

/** Complement of `bridgeDetailAlpha`: the two views always add up to one, so there is no zoom without a link. */
export function bridgeArcAlpha(zoom: number): number {
  return 1 - bridgeDetailAlpha(zoom);
}

/** Arc thickness in screen px, by how many links the pair of islands shares (sqrt: 1 link and 400 stay comparable). */
export function bridgeWidth(links: number, maxLinks: number): number {
  const t = maxLinks > 0 ? Math.sqrt(Math.min(1, links / maxLinks)) : 0;
  return 1.4 + 4.6 * t;
}

/** Arc brightness, same scale. Never below 0.2: a pair that shares a single fact is still there, just faint. */
export function bridgeBrightness(links: number, maxLinks: number): number {
  const t = maxLinks > 0 ? Math.sqrt(Math.min(1, links / maxLinks)) : 0;
  return 0.22 + 0.6 * t;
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

// ── caption planning ───────────────────────────────────────────────────────

export interface CaptionBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CaptionCandidate<T> {
  /** 0 is the most important kind of caption (picked node), then islands, bridges, note titles, fact names. */
  tier: number;
  /** Inside a tier: higher wins a contested spot. */
  priority: number;
  /** Final tie-break, so the picture does not depend on the order the candidates were collected in. */
  id: string;
  /** Places the caption may take, best first (e.g. over the island, just below it, just above it). */
  spots: CaptionBox[];
  payload: T;
}

/**
 * Decides which captions are drawn. Every candidate is tried most important first and takes its first free
 * spot; one that finds none is DROPPED - a caption is never drawn over another one, a button or the open card
 * (`reserved`). Deterministic, and `limit` bounds the work and the clutter of one frame.
 */
export function planCaptions<T>(
  items: readonly CaptionCandidate<T>[],
  reserved: readonly CaptionBox[] = [],
  limit = 400,
): Array<{ item: CaptionCandidate<T>; spot: CaptionBox }> {
  const placer = new LabelPlacer(96, limit + reserved.length);
  for (const r of reserved) placer.place(r.x, r.y, r.w, r.h);
  const order = [...items].sort(
    (a, b) => a.tier - b.tier || b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const out: Array<{ item: CaptionCandidate<T>; spot: CaptionBox }> = [];
  for (const item of order) {
    for (const spot of item.spots) {
      if (placer.place(spot.x, spot.y, spot.w, spot.h)) {
        out.push({ item, spot });
        break;
      }
    }
  }
  return out;
}
