/**
 * Static, readable layout of the memory graph: DOM-free and deterministic so `layout.test.ts` can pin it.
 *
 * Why not the package's own layout: `@supermemory/memory-graph` places notes on one golden-angle spiral and
 * their facts on rings 260+ units around them. With ~2 100 notes that spiral is only ~100 units between
 * neighbours, so a note's facts land among the OTHER notes' facts, and above 6 000 nodes the package skips its
 * force simulation altogether (there is no settling to wait for). The page therefore keeps the package's
 * renderer, hit-testing and gestures and only chooses the positions itself:
 *
 *   - every project is a compact cluster of note «cells» (a note plus the ring of its facts, about 60-150
 *     units across), packed along a spiral in date order, so date neighbours - the ones the server joins with
 *     `extends` lines - sit next to each other and those lines stay short;
 *   - clusters are packed against each other with a wide gap, so zoomed out you see the projects as islands
 *     and zoomed in the facts hug their own note.
 *
 * Units are the package's world units (note 50, fact 36).
 */

export const DOC_SIZE = 50;
export const FACT_SIZE = 36;

const RING0 = 56; // first ring of facts around a note: clear of the 50-unit card, room for the link line
const RING_GAP = 46; // 36-unit hexagon + 10 of air
const SLOT = 44; // arc length one fact needs on a ring: 36 of hexagon + room for the 1.15x selection glow ring of both neighbours
const HEX_R = FACT_SIZE / 2;
const CELL_PAD = 6;
/** A note without facts is still a 50-unit card with a frame; kept big enough (centres >= 176 apart) that the 3 px dots of the whole-memory view (zoom ~0.02) never touch. */
const EMPTY_CELL_R = 76;
/** Air between the cells of one project / between whole projects (so islands read when zoomed out). */
const CELL_GAP = 24;
const CLUSTER_GAP = 170;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

export interface Point {
  x: number;
  y: number;
}

export interface LayoutDoc {
  id: string;
  /** Project key (`metadata.project || spaceContainerTag`): documents of one group form one island. */
  group: string;
  /** Sort key inside the island, oldest first (the island grows outwards from its oldest note). */
  time: number;
  /** How many facts this note carries. */
  memories: number;
  /** Ids of OTHER notes that share a fact with this one (an `extends` line between their facts). Repeats add weight. */
  links?: readonly string[];
}

export interface Cluster {
  key: string;
  x: number;
  y: number;
  r: number;
  docs: number;
  facts: number;
}

export interface Layout {
  /** Centre of every note card. */
  docs: Map<string, Point>;
  clusters: Cluster[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

function ringSlots(ring: number): number {
  return Math.max(6, Math.floor((2 * Math.PI * (RING0 + ring * RING_GAP)) / SLOT));
}

/** How many rings `count` facts need. */
function ringsFor(count: number): number {
  let rings = 0;
  let left = count;
  while (left > 0) {
    left -= ringSlots(rings);
    rings++;
  }
  return rings;
}

/** Offsets (relative to the note centre) of its `count` facts: evenly spread ring by ring, first ring first. */
export function memoryOffsets(count: number): Point[] {
  const out: Point[] = [];
  let ring = 0;
  while (out.length < count) {
    const n = Math.min(ringSlots(ring), count - out.length);
    const radius = RING0 + ring * RING_GAP;
    const phase = -Math.PI / 2 + ring * 0.55;
    for (let i = 0; i < n; i++) {
      const a = phase + (2 * Math.PI * i) / n;
      out.push({ x: Math.cos(a) * radius, y: Math.sin(a) * radius });
    }
    ring++;
  }
  return out;
}

/** Radius of the circle that holds a note and all of its facts. */
export function cellRadius(memories: number): number {
  if (memories <= 0) return EMPTY_CELL_R;
  return RING0 + (ringsFor(memories) - 1) * RING_GAP + HEX_R + CELL_PAD;
}

/**
 * Nearest two facts of one note ever get to each other (centre to centre): the chord of a full ring or the step
 * between rings, whichever is smaller. The page needs it to know from which zoom on a fact dot has room.
 */
export const FACT_PITCH: number = (() => {
  let pitch = RING_GAP;
  for (let ring = 0; ring < 12; ring++) {
    const n = ringSlots(ring);
    pitch = Math.min(pitch, 2 * (RING0 + ring * RING_GAP) * Math.sin(Math.PI / n));
  }
  return pitch;
})();

/**
 * Greedy circle packing along a Fermat spiral: the first circle goes to the origin, every next one to the first
 * spiral point where it clears all placed circles by `gap`. Deterministic; roughly O(n) thanks to a spatial hash
 * and a walk pointer that only moves forward (a small look-back lets later circles fill early holes).
 * `aspect` > 1 stretches the spiral vertically (circles still never overlap), so the whole picture takes the
 * shape of a portrait screen instead of leaving bands of empty canvas above and below.
 */
export function packCircles(radii: readonly number[], gap: number, aspect = 1): Point[] {
  const n = radii.length;
  const out: Point[] = new Array(n);
  if (n === 0) return out;
  let maxR = 0;
  let sum = 0;
  for (const r of radii) {
    maxR = Math.max(maxR, r);
    sum += r;
  }
  const cell = 2 * maxR + gap;
  const grid = new Map<number, number[]>();
  const key = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768);
  const add = (i: number) => {
    const k = key(Math.floor(out[i]!.x / cell), Math.floor(out[i]!.y / cell));
    const bucket = grid.get(k);
    if (bucket) bucket.push(i);
    else grid.set(k, [i]);
  };
  const fits = (i: number, x: number, y: number): boolean => {
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(key(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const j of bucket) {
          const need = radii[i]! + radii[j]! + gap;
          const ex = x - out[j]!.x;
          const ey = y - out[j]!.y;
          if (ex * ex + ey * ey < need * need) return false;
        }
      }
    }
    return true;
  };
  const pitch = (sum / n) * 1.05;
  out[0] = { x: 0, y: 0 };
  add(0);
  let start = 1;
  for (let i = 1; i < n; i++) {
    for (let t = start; ; t++) {
      const r = pitch * Math.sqrt(t);
      const a = t * GOLDEN;
      const x = Math.cos(a) * r;
      const y = Math.sin(a) * r * aspect;
      if (!fits(i, x, y)) continue;
      out[i] = { x, y };
      add(i);
      start = Math.max(start, t - 40);
      break;
    }
  }
  return out;
}

/**
 * Pull linked cells together without ever letting two cells overlap: each pass moves a cell part of the way to the
 * weighted centre of the cells it is linked to (plus a faint pull to the island centre so it stays compact),
 * then pushes overlapping pairs apart. Sequential (Gauss-Seidel) updates, no randomness: same input, same picture.
 * Cost per pass is O(links + cells) thanks to the spatial hash.
 */
export function relaxCells(
  pos: Point[],
  radii: readonly number[],
  links: ReadonlyArray<readonly [number, number, number]>,
  gap: number,
  iterations: number,
): void {
  const n = pos.length;
  if (n < 2 || links.length === 0 || iterations <= 0) return;
  const adj: Array<Array<[number, number]>> = Array.from({ length: n }, () => []);
  for (const [a, b, w] of links) {
    if (a === b) continue;
    adj[a]!.push([b, w]);
    adj[b]!.push([a, w]);
  }
  const xs = Float64Array.from(pos, (p) => p.x);
  const ys = Float64Array.from(pos, (p) => p.y);
  let maxR = 0;
  for (const r of radii) maxR = Math.max(maxR, r);
  const cell = 2 * maxR + gap;
  for (let it = 0; it < iterations; it++) {
    const pull = 0.3 * (1 - it / (iterations * 1.25)); // firm first, gentle at the end
    for (let i = 0; i < n; i++) {
      const nb = adj[i]!;
      if (nb.length === 0) continue;
      let sw = 0;
      let tx = 0;
      let ty = 0;
      for (const [j, w] of nb) {
        sw += w;
        tx += xs[j]! * w;
        ty += ys[j]! * w;
      }
      xs[i] = xs[i]! + (tx / sw - xs[i]!) * pull;
      ys[i] = ys[i]! + (ty / sw - ys[i]!) * pull;
      xs[i] = xs[i]! * 0.995;
      ys[i] = ys[i]! * 0.995;
    }
    for (let pass = 0; pass < 2; pass++) {
      const grid = new Map<number, number[]>();
      const key = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768);
      for (let i = 0; i < n; i++) {
        const k = key(Math.floor(xs[i]! / cell), Math.floor(ys[i]! / cell));
        const bucket = grid.get(k);
        if (bucket) bucket.push(i);
        else grid.set(k, [i]);
      }
      for (let i = 0; i < n; i++) {
        const cx = Math.floor(xs[i]! / cell);
        const cy = Math.floor(ys[i]! / cell);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const bucket = grid.get(key(cx + dx, cy + dy));
            if (!bucket) continue;
            for (const j of bucket) {
              if (j <= i) continue;
              let ex = xs[j]! - xs[i]!;
              let ey = ys[j]! - ys[i]!;
              let d = Math.hypot(ex, ey);
              const need = radii[i]! + radii[j]! + gap;
              if (d >= need) continue;
              if (d < 1e-6) {
                ex = Math.cos(i * GOLDEN);
                ey = Math.sin(i * GOLDEN);
                d = 1;
              }
              const push = (need - d) / 2 / d;
              xs[i] = xs[i]! - ex * push;
              ys[i] = ys[i]! - ey * push;
              xs[j] = xs[j]! + ex * push;
              ys[j] = ys[j]! + ey * push;
            }
          }
        }
      }
    }
  }
  // The last pass may leave a sliver of overlap; one more sweep guarantees none.
  for (let sweep = 0; sweep < 8; sweep++) {
    let moved = false;
    const grid = new Map<number, number[]>();
    const key = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768);
    for (let i = 0; i < n; i++) {
      const k = key(Math.floor(xs[i]! / cell), Math.floor(ys[i]! / cell));
      const bucket = grid.get(k);
      if (bucket) bucket.push(i);
      else grid.set(k, [i]);
    }
    for (let i = 0; i < n; i++) {
      const cx = Math.floor(xs[i]! / cell);
      const cy = Math.floor(ys[i]! / cell);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const bucket = grid.get(key(cx + dx, cy + dy));
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue;
            const ex = xs[j]! - xs[i]!;
            const ey = ys[j]! - ys[i]!;
            const d = Math.hypot(ex, ey) || 1e-6;
            const need = radii[i]! + radii[j]! + gap;
            if (d >= need - 0.01) continue;
            const push = (need - d) / 2 / d + 0.005;
            xs[i] = xs[i]! - ex * push;
            ys[i] = ys[i]! - ey * push;
            xs[j] = xs[j]! + ex * push;
            ys[j] = ys[j]! + ey * push;
            moved = true;
          }
        }
      }
    }
    if (!moved) break;
  }
  for (let i = 0; i < n; i++) pos[i] = { x: xs[i]!, y: ys[i]! };
  // Sweeps are bounded and a dense island (hundreds of notes pulled towards their neighbours) can still be left
  // with overlaps - measured on the live vault: 655 overlapping pairs, up to 185 units deep. Relaxation is a
  // heuristic for «nice»; this is the guarantee.
  legalizeCells(pos, radii, gap);
}

/**
 * Makes a set of circles disjoint (centre distance >= r_i + r_j + gap) by moving as few as possible: cells go
 * in order, one that clears everything already placed stays where relaxation left it, one that does not walks
 * outwards along a spiral from its own position to the first free spot. Deterministic, always terminates (the
 * spiral eventually leaves the cluster), roughly O(n) with the spatial hash.
 */
export function legalizeCells(pos: Point[], radii: readonly number[], gap: number): void {
  const n = pos.length;
  if (n < 2) return;
  let maxR = 0;
  for (const r of radii) maxR = Math.max(maxR, r);
  const cell = 2 * maxR + gap;
  const grid = new Map<number, number[]>();
  const key = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768);
  const fits = (i: number, x: number, y: number): boolean => {
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(key(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const j of bucket) {
          const need = radii[i]! + radii[j]! + gap;
          const ex = x - pos[j]!.x;
          const ey = y - pos[j]!.y;
          if (ex * ex + ey * ey < need * need) return false;
        }
      }
    }
    return true;
  };
  const add = (i: number) => {
    const k = key(Math.floor(pos[i]!.x / cell), Math.floor(pos[i]!.y / cell));
    const bucket = grid.get(k);
    if (bucket) bucket.push(i);
    else grid.set(k, [i]);
  };
  const moved: number[] = [];
  for (let i = 0; i < n; i++) {
    if (fits(i, pos[i]!.x, pos[i]!.y)) add(i);
    else moved.push(i);
  }
  // Big cells first: they have the fewest places they fit into.
  moved.sort((a, b) => radii[b]! - radii[a]! || a - b);
  for (const i of moved) {
    const { x: x0, y: y0 } = pos[i]!;
    const pitch = Math.max(8, radii[i]! * 0.5);
    for (let t = 1; ; t++) {
      const r = pitch * Math.sqrt(t);
      const a = t * GOLDEN;
      const x = x0 + Math.cos(a) * r;
      const y = y0 + Math.sin(a) * r;
      if (!fits(i, x, y)) continue;
      pos[i] = { x, y };
      add(i);
      break;
    }
  }
}

/**
 * Smallest `distance - r1 - r2` over all pairs of circles (spatial hash: only neighbours closer than `reach` are
 * looked at, so `reach` must be at least the largest r1 + r2 + gap the caller cares about). Used by the tests and
 * by the page's own `audit()` to check what is really on the canvas.
 */
export function tightestGap(
  nodes: ReadonlyArray<{ id: string; x: number; y: number; r: number }>,
  reach = 64,
): { gap: number; a: string; b: string } {
  const grid = new Map<string, number[]>();
  nodes.forEach((n, i) => {
    const k = `${Math.floor(n.x / reach)},${Math.floor(n.y / reach)}`;
    const bucket = grid.get(k);
    if (bucket) bucket.push(i);
    else grid.set(k, [i]);
  });
  let best = { gap: Infinity, a: '', b: '' };
  nodes.forEach((n, i) => {
    const cx = Math.floor(n.x / reach);
    const cy = Math.floor(n.y / reach);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const j of grid.get(`${cx + dx},${cy + dy}`) ?? []) {
          if (j <= i) continue;
          const m = nodes[j]!;
          const gap = Math.hypot(n.x - m.x, n.y - m.y) - n.r - m.r;
          if (gap < best.gap) best = { gap, a: n.id, b: m.id };
        }
      }
    }
  });
  return best;
}

/** Passes of `relaxCells` per island; the pull fades over them. */
const RELAX_PASSES = 60;

export function layoutGraph(docs: readonly LayoutDoc[], aspect = 1): Layout {
  const groups = new Map<string, LayoutDoc[]>();
  for (const d of docs) {
    const list = groups.get(d.group);
    if (list) list.push(d);
    else groups.set(d.group, [d]);
  }

  interface Island {
    key: string;
    members: LayoutDoc[];
    local: Point[]; // cell centres around the island centre
    r: number;
    facts: number;
  }
  const islands: Island[] = [];
  for (const [key, members] of groups) {
    members.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const radii = members.map((m) => cellRadius(m.memories));
    const raw = packCircles(radii, CELL_GAP);
    // Notes linked by a shared fact end up next to each other: the lines between them are the short ones.
    const index = new Map<string, number>();
    members.forEach((m, i) => index.set(m.id, i));
    const weights = new Map<number, number>();
    members.forEach((m, i) => {
      for (const other of m.links ?? []) {
        const j = index.get(other);
        if (j === undefined || j === i) continue;
        const k = Math.min(i, j) * members.length + Math.max(i, j);
        weights.set(k, Math.min(3, (weights.get(k) ?? 0) + 1));
      }
    });
    const links: Array<[number, number, number]> = [];
    for (const [k, w] of weights) links.push([Math.floor(k / members.length), k % members.length, w]);
    relaxCells(raw, radii, links, CELL_GAP, RELAX_PASSES);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    raw.forEach((p, i) => {
      minX = Math.min(minX, p.x - radii[i]!);
      maxX = Math.max(maxX, p.x + radii[i]!);
      minY = Math.min(minY, p.y - radii[i]!);
      maxY = Math.max(maxY, p.y + radii[i]!);
    });
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    let r = 0;
    const local = raw.map((p, i) => {
      const q = { x: p.x - cx, y: p.y - cy };
      r = Math.max(r, Math.hypot(q.x, q.y) + radii[i]!);
      return q;
    });
    islands.push({ key, members, local, r, facts: members.reduce((s, m) => s + m.memories, 0) });
  }
  // The biggest island sits in the middle; ties break by name so the picture does not shuffle between runs.
  islands.sort((a, b) => b.members.length - a.members.length || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const centres = packCircles(
    islands.map((i) => i.r),
    CLUSTER_GAP,
    aspect,
  );

  const placed = new Map<string, Point>();
  const clusters: Cluster[] = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  islands.forEach((isl, i) => {
    const c = centres[i]!;
    clusters.push({ key: isl.key, x: c.x, y: c.y, r: isl.r, docs: isl.members.length, facts: isl.facts });
    isl.members.forEach((m, j) => {
      const p = { x: c.x + isl.local[j]!.x, y: c.y + isl.local[j]!.y };
      placed.set(m.id, p);
      const rr = cellRadius(m.memories);
      minX = Math.min(minX, p.x - rr);
      maxX = Math.max(maxX, p.x + rr);
      minY = Math.min(minY, p.y - rr);
      maxY = Math.max(maxY, p.y + rr);
    });
  });
  if (!Number.isFinite(minX)) {
    minX = maxX = minY = maxY = 0;
  }
  return { docs: placed, clusters, bounds: { minX, minY, maxX, maxY } };
}
