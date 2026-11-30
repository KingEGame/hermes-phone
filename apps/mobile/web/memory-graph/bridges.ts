/**
 * Bridges: what links one project to another. DOM-free; `bridges.test.ts` pins it.
 *
 * The bridge builds one cross-project `extends` per shared entity and pair of neighbouring projects (the chain of a
 * shared entity jumps from project to project at most once per pair, see `memgraph._chain_shared_entities`). On the
 * live vault that is ~1 600 relations between ~270 pairs of projects - and none of it was visible: the package
 * draws `extends` as 0.8 px lines at 16 % opacity, and samples them down to ~260 when zoomed out.
 *
 * So the page draws them itself, in two forms that trade places by zoom (view.ts `bridgeDetailAlpha`):
 *   - far out: ONE arc per pair of projects, island to island - thickness / brightness by the number of links,
 *     the strongest ones captioned «N общих»;
 *   - close in: the individual fact-to-fact lines, dashed like the package's own `extends`.
 * A tap on either opens the list of shared entities (who ties the two projects together).
 */

import { plural, projectOf, type GraphDocument } from './protocol';
import { projectTitle } from './view';

export interface Point {
  x: number;
  y: number;
}

export interface Circle extends Point {
  r: number;
}

export interface Bridge {
  /** `a|b`, `a` < `b`. */
  key: string;
  a: string;
  b: string;
  /** Cross-project relations between the two (of any type). */
  links: number;
  /** Distinct entities among them. */
  shared: number;
  /** The entities, most-linked first (capped). */
  entities: Array<{ name: string; n: number }>;
  /** Fact-to-fact `extends` pairs (memory ids): the lines drawn close in. */
  pairs: Array<[string, string]>;
}

export interface BridgeSet {
  bridges: Bridge[];
  /** Ids of the package's own edges for those pairs (`rel-<target>-<memory>`): left out of what the package draws. */
  edgeIds: Set<string>;
  maxLinks: number;
}

/** How many entities a bridge keeps for its card. */
export const MAX_ENTITIES = 40;

export function bridgeKey(p: string, q: string): string {
  return p < q ? `${p}|${q}` : `${q}|${p}`;
}

/** Same project rule as everywhere else (metadata.project || spaceContainerTag), «unsorted» for none. */
const projectKey = (doc: GraphDocument): string => projectOf(doc) ?? 'unsorted';

export function collectBridges(documents: readonly GraphDocument[]): BridgeSet {
  const owner = new Map<string, { project: string; name: string }>();
  for (const d of documents) {
    const project = projectKey(d);
    for (const m of d.memories) owner.set(m.id, { project, name: m.memory });
  }
  interface Acc {
    a: string;
    b: string;
    links: number;
    names: Map<string, { name: string; n: number }>;
    pairs: Array<[string, string]>;
  }
  const acc = new Map<string, Acc>();
  const edgeIds = new Set<string>();
  for (const d of documents) {
    const project = projectKey(d);
    for (const m of d.memories) {
      const rel = m.memoryRelations;
      if (!rel) continue;
      for (const [target, type] of Object.entries(rel)) {
        const other = owner.get(target);
        if (!other || other.project === project) continue;
        const key = bridgeKey(project, other.project);
        let b = acc.get(key);
        if (!b) {
          const [p, q] = key.split('|') as [string, string];
          b = { a: p, b: q, links: 0, names: new Map(), pairs: [] };
          acc.set(key, b);
        }
        b.links++;
        const name = (m.memory || other.name || '').trim();
        if (name) {
          const norm = name.toLowerCase();
          const hit = b.names.get(norm);
          if (hit) hit.n++;
          else b.names.set(norm, { name, n: 1 });
        }
        if (type === 'extends') {
          b.pairs.push([target, m.id]);
          // The package's edge id for this relation (use-graph-data.ts computeEdges).
          edgeIds.add(`rel-${target}-${m.id}`);
        }
      }
    }
  }
  const bridges: Bridge[] = [];
  for (const [key, b] of acc) {
    const entities = [...b.names.values()].sort((x, y) => y.n - x.n || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    bridges.push({ key, a: b.a, b: b.b, links: b.links, shared: entities.length, entities: entities.slice(0, MAX_ENTITIES), pairs: b.pairs });
  }
  bridges.sort((x, y) => y.links - x.links || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  return { bridges, edgeIds, maxLinks: bridges[0]?.links ?? 0 };
}

// ── geometry ───────────────────────────────────────────────────────────────

export interface Curve {
  p0: Point;
  c: Point;
  p1: Point;
}

/**
 * Island to island: leaves each island's rim along the line between the centres and bows sideways a little (always
 * to the same side for a pair, whichever way it is read), so two arcs that share an island do not lie on one line.
 * `a` must be the bridge's first project (`Bridge.a`), the one that sorts first.
 */
export function bridgeCurve(a: Circle, b: Circle, bulge = 0.12): Curve {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy) || 1;
  const ux = dx / d;
  const uy = dy / d;
  const p0 = { x: a.x + ux * a.r, y: a.y + uy * a.r };
  const p1 = { x: b.x - ux * b.r, y: b.y - uy * b.r };
  const len = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  return {
    p0,
    p1,
    c: { x: (p0.x + p1.x) / 2 - uy * len * bulge, y: (p0.y + p1.y) / 2 + ux * len * bulge },
  };
}

export function curvePoint(curve: Curve, t: number): Point {
  const s = 1 - t;
  return {
    x: s * s * curve.p0.x + 2 * s * t * curve.c.x + t * t * curve.p1.x,
    y: s * s * curve.p0.y + 2 * s * t * curve.c.y + t * t * curve.p1.y,
  };
}

export function distanceToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** Distance from a point to the curve (polyline of `steps` pieces: plenty for a finger-sized tolerance). */
export function distanceToCurve(curve: Curve, px: number, py: number, steps = 40): number {
  let best = Infinity;
  let prev = curve.p0;
  for (let i = 1; i <= steps; i++) {
    const q = curvePoint(curve, i / steps);
    best = Math.min(best, distanceToSegment(px, py, prev.x, prev.y, q.x, q.y));
    prev = q;
  }
  return best;
}

/** The arc nearest to the point within `tolerance` (world units); the stronger bridge wins a tie. */
export function pickBridge(
  arcs: ReadonlyArray<{ key: string; links: number; curve: Curve }>,
  px: number,
  py: number,
  tolerance: number,
): string | null {
  let best: { key: string; d: number; links: number } | null = null;
  for (const arc of arcs) {
    // Cheap reject first: the curve lies inside the hull of its three points.
    const { p0, c, p1 } = arc.curve;
    if (
      px < Math.min(p0.x, c.x, p1.x) - tolerance ||
      px > Math.max(p0.x, c.x, p1.x) + tolerance ||
      py < Math.min(p0.y, c.y, p1.y) - tolerance ||
      py > Math.max(p0.y, c.y, p1.y) + tolerance
    ) {
      continue;
    }
    const d = distanceToCurve(arc.curve, px, py);
    if (d > tolerance) continue;
    if (!best || d < best.d - 1e-9 || (Math.abs(d - best.d) <= 1e-9 && arc.links > best.links)) {
      best = { key: arc.key, d, links: arc.links };
    }
  }
  return best?.key ?? null;
}

/**
 * The bridge whose individual fact-to-fact line (the close-in form) passes nearest to the point, within
 * `tolerance` world units. `pos` = where each fact sits. Lines with an end that is not placed are skipped.
 */
export function pickPair(
  bridges: readonly Bridge[],
  pos: ReadonlyMap<string, Point>,
  px: number,
  py: number,
  tolerance: number,
): string | null {
  let best: { key: string; d: number } | null = null;
  for (const b of bridges) {
    for (const [from, to] of b.pairs) {
      const p = pos.get(from);
      const q = pos.get(to);
      if (!p || !q) continue;
      if (
        px < Math.min(p.x, q.x) - tolerance ||
        px > Math.max(p.x, q.x) + tolerance ||
        py < Math.min(p.y, q.y) - tolerance ||
        py > Math.max(p.y, q.y) + tolerance
      ) {
        continue;
      }
      const d = distanceToSegment(px, py, p.x, p.y, q.x, q.y);
      if (d <= tolerance && (!best || d < best.d)) best = { key: b.key, d };
    }
  }
  return best?.key ?? null;
}

// ── the card ───────────────────────────────────────────────────────────────

export interface BridgeCard {
  title: string;
  meta: string;
  /** Shared entities, most-linked first, as lines of the card. */
  lines: string[];
  /** How many more entities there are than lines. */
  more: number;
}

export function describeBridge(bridge: Bridge, maxLines = 12): BridgeCard {
  const lines = bridge.entities.slice(0, maxLines).map((e) => (e.n > 1 ? `${e.name} · ${e.n}` : e.name));
  return {
    title: `${projectTitle(bridge.a)} ↔ ${projectTitle(bridge.b)}`,
    meta: `${bridge.shared} ${plural(bridge.shared, 'общая сущность', 'общие сущности', 'общих сущностей')} · ${bridge.links} ${plural(bridge.links, 'связь', 'связи', 'связей')}`,
    lines,
    more: Math.max(0, bridge.shared - lines.length),
  };
}
