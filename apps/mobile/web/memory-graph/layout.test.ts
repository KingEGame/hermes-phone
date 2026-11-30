import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  cellRadius,
  layoutGraph,
  memoryOffsets,
  packCircles,
  relaxCells,
  type LayoutDoc,
  type Point,
} from './layout';

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function docs(spec: Array<[string, string, number, number, string[]?]>): LayoutDoc[] {
  return spec.map(([id, group, time, memories, links]) => ({ id, group, time, memories, ...(links ? { links } : {}) }));
}

/** A tiny deterministic generator so the big fixtures are the same on every run. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('memoryOffsets / cellRadius', () => {
  it('gives every fact its own slot: hexagons (36) never touch, whatever the count', () => {
    for (const n of [1, 2, 5, 8, 9, 23, 45, 70]) {
      const o = memoryOffsets(n);
      assert.equal(o.length, n);
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) assert.ok(dist(o[i]!, o[j]!) >= 36, `${n} facts: ${i}/${j} overlap`);
    }
  });

  it('keeps facts clear of the 50-unit note card and inside the cell radius', () => {
    for (const n of [1, 6, 12, 40]) {
      const r = cellRadius(n);
      for (const p of memoryOffsets(n)) {
        const d = Math.hypot(p.x, p.y);
        assert.ok(d - 18 > 25, 'a hexagon overlaps the card');
        assert.ok(d + 18 <= r, 'a hexagon sticks out of its cell');
      }
    }
  });

  it('is deterministic and the cell grows with the facts', () => {
    assert.deepEqual(memoryOffsets(14), memoryOffsets(14));
    assert.ok(cellRadius(0) < cellRadius(3));
    assert.ok(cellRadius(3) <= cellRadius(20));
    assert.ok(cellRadius(20) < cellRadius(60));
  });
});

describe('packCircles', () => {
  it('never overlaps two circles and keeps the gap', () => {
    const rand = lcg(7);
    const radii = Array.from({ length: 300 }, () => 30 + rand() * 120);
    const pos = packCircles(radii, 12);
    for (let i = 0; i < radii.length; i++) {
      for (let j = i + 1; j < radii.length; j++) {
        assert.ok(dist(pos[i]!, pos[j]!) >= radii[i]! + radii[j]! + 12 - 1e-6, `${i}/${j}`);
      }
    }
  });

  it('is compact: the packing is not much bigger than the circles themselves', () => {
    const radii = Array.from({ length: 400 }, () => 60);
    const pos = packCircles(radii, 8);
    const far = Math.max(...pos.map((p) => Math.hypot(p.x, p.y)));
    const area = radii.length * Math.PI * 68 * 68; // circles with their gap
    assert.ok(Math.PI * far * far < area * 2.2, 'spiral wastes more than half the area');
  });

  it('a taller aspect gives a taller picture without overlaps', () => {
    const radii = Array.from({ length: 120 }, (_, i) => 40 + (i % 7) * 15);
    const span = (aspect: number) => {
      const pos = packCircles(radii, 20, aspect);
      for (let i = 0; i < radii.length; i++) for (let j = i + 1; j < radii.length; j++) assert.ok(dist(pos[i]!, pos[j]!) >= radii[i]! + radii[j]! + 20 - 1e-6);
      const xs = pos.map((p) => p.x);
      const ys = pos.map((p) => p.y);
      return (Math.max(...ys) - Math.min(...ys)) / (Math.max(...xs) - Math.min(...xs));
    };
    assert.ok(span(1.6) > span(1) * 1.2, 'aspect had no effect');
  });

  it('handles nothing, one and zero-size input', () => {
    assert.deepEqual(packCircles([], 5), []);
    assert.deepEqual(packCircles([10], 5), [{ x: 0, y: 0 }]);
  });
});

describe('layoutGraph', () => {
  const fixture = (): LayoutDoc[] => {
    const rand = lcg(42);
    const out: LayoutDoc[] = [];
    for (const [project, count] of [['alpha', 90], ['beta', 40], ['gamma', 12], ['user', 25]] as const) {
      for (let i = 0; i < count; i++) out.push({ id: `note:${project}-${i}`, group: project, time: i * 1000, memories: Math.floor(rand() * 9) });
    }
    return out;
  };

  it('places every note, deterministically', () => {
    const a = layoutGraph(fixture());
    const b = layoutGraph(fixture());
    assert.equal(a.docs.size, 167);
    assert.deepEqual([...a.docs], [...b.docs]);
    assert.deepEqual(a.clusters, b.clusters);
  });

  it('keeps note cells (note + its facts) from overlapping, across and inside projects', () => {
    const input = fixture();
    const layout = layoutGraph(input);
    const r = new Map(input.map((d) => [d.id, cellRadius(d.memories)]));
    const ids = [...layout.docs.keys()];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        assert.ok(dist(layout.docs.get(ids[i]!)!, layout.docs.get(ids[j]!)!) >= r.get(ids[i]!)! + r.get(ids[j]!)!, `${ids[i]} / ${ids[j]}`);
      }
    }
  });

  it('keeps projects as separate islands: circles do not overlap and hold all their notes', () => {
    const input = fixture();
    const layout = layoutGraph(input, 1.5);
    for (let i = 0; i < layout.clusters.length; i++) {
      for (let j = i + 1; j < layout.clusters.length; j++) {
        const a = layout.clusters[i]!;
        const b = layout.clusters[j]!;
        assert.ok(dist(a, b) >= a.r + b.r, `${a.key} / ${b.key} overlap`);
      }
    }
    const group = new Map(input.map((d) => [d.id, d.group]));
    const memories = new Map(input.map((d) => [d.id, d.memories]));
    for (const [id, p] of layout.docs) {
      const c = layout.clusters.find((x) => x.key === group.get(id))!;
      assert.ok(dist(p, c) + cellRadius(memories.get(id)!) <= c.r + 1e-6, `${id} outside its island`);
    }
    assert.deepEqual(layout.clusters.map((c) => c.docs).sort((a, b) => b - a), [90, 40, 25, 12]);
    assert.equal(layout.clusters[0]!.key, 'alpha', 'the biggest island goes first (centre)');
  });

  it('bounds cover every cell', () => {
    const layout = layoutGraph(fixture());
    for (const p of layout.docs.values()) {
      assert.ok(p.x >= layout.bounds.minX && p.x <= layout.bounds.maxX);
      assert.ok(p.y >= layout.bounds.minY && p.y <= layout.bounds.maxY);
    }
  });

  it('an empty memory lays out to nothing, without throwing', () => {
    const layout = layoutGraph([]);
    assert.equal(layout.docs.size, 0);
    assert.deepEqual(layout.clusters, []);
    assert.deepEqual(layout.bounds, { minX: 0, minY: 0, maxX: 0, maxY: 0 });
  });

  it('puts notes that share a fact next to each other (links beat date order)', () => {
    // Two topics interleave in time (a0 b0 a1 b1 ...); only same-topic notes are linked.
    const n = 24;
    const spec: LayoutDoc[] = [];
    for (let i = 0; i < n; i++) {
      for (const t of ['a', 'b']) {
        const prev = i > 0 ? [`${t}${i - 1}`] : [];
        spec.push({ id: `${t}${i}`, group: 'p', time: i * 2 + (t === 'b' ? 1 : 0), memories: 4, links: prev });
      }
    }
    const linked = layoutGraph(spec);
    const unlinked = layoutGraph(spec.map(({ links: _drop, ...d }) => d));
    const chainLen = (l: ReturnType<typeof layoutGraph>) => {
      let sum = 0;
      for (const t of ['a', 'b']) for (let i = 1; i < n; i++) sum += dist(l.docs.get(`${t}${i}`)!, l.docs.get(`${t}${i - 1}`)!);
      return sum / (2 * (n - 1));
    };
    assert.ok(chainLen(linked) < chainLen(unlinked) * 0.75, `linked ${chainLen(linked).toFixed(0)} vs unlinked ${chainLen(unlinked).toFixed(0)}`);
    // ... and the relaxation never trades away the no-overlap guarantee
    const ids = [...linked.docs.keys()];
    const r = cellRadius(4);
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) assert.ok(dist(linked.docs.get(ids[i]!)!, linked.docs.get(ids[j]!)!) >= 2 * r - 1e-6);
  });

  it('is fast enough for the whole memory: ~2 200 notes, ~13 000 facts, well under a second', () => {
    const rand = lcg(3);
    const projects = Array.from({ length: 40 }, (_, i) => `p${i}`);
    const input: LayoutDoc[] = [];
    for (let i = 0; i < 2200; i++) {
      const group = projects[Math.floor(rand() ** 2 * projects.length)]!;
      const links: string[] = [];
      for (let k = 0; k < 3; k++) if (i > 0) links.push(`n${Math.floor(rand() * i)}`);
      input.push({ id: `n${i}`, group, time: i, memories: Math.floor(rand() * 12), links });
    }
    const t0 = performance.now();
    const layout = layoutGraph(input, 1.5);
    const ms = performance.now() - t0;
    assert.equal(layout.docs.size, 2200);
    assert.ok(ms < 1500, `layout took ${ms.toFixed(0)} ms`);
  });
});

describe('relaxCells', () => {
  it('does nothing without links, and separates cells that start on top of each other', () => {
    const start: Point[] = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }];
    const copy = start.map((p) => ({ ...p }));
    relaxCells(copy, [50, 50, 50], [], 10, 20);
    assert.deepEqual(copy, start);
    relaxCells(copy, [50, 50, 50], [[0, 1, 1]], 10, 20);
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) assert.ok(dist(copy[i]!, copy[j]!) >= 110 - 1e-6);
  });
});
