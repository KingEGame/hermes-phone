import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DOC_SIZE,
  FACT_SIZE,
  cellRadius,
  layoutGraph,
  legalizeCells,
  memoryOffsets,
  packCircles,
  relaxCells,
  tightestGap,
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

/** Every drawn node of a layout: the note card (50 wide) and each fact hexagon (36 wide), as circles. */
function allNodes(layout: ReturnType<typeof layoutGraph>, input: readonly LayoutDoc[]): Array<{ id: string; x: number; y: number; r: number }> {
  const out: Array<{ id: string; x: number; y: number; r: number }> = [];
  for (const d of input) {
    const at = layout.docs.get(d.id)!;
    out.push({ id: d.id, x: at.x, y: at.y, r: DOC_SIZE / 2 });
    memoryOffsets(d.memories).forEach((o, i) => out.push({ id: `${d.id}#${i}`, x: at.x + o.x, y: at.y + o.y, r: FACT_SIZE / 2 }));
  }
  return out;
}

describe('nothing overlaps at any zoom', () => {
  // About the live vault: ~2 300 notes, ~13 700 facts, most notes small, a few huge (up to 150 facts), one huge
  // island and many small ones, heavy cross-links inside islands (the pull that used to overlap cells).
  const realSize = (): LayoutDoc[] => {
    const rand = lcg(11);
    const projects = Array.from({ length: 48 }, (_, i) => `p${i}`);
    const input: LayoutDoc[] = [];
    for (let i = 0; i < 2300; i++) {
      const group = projects[Math.floor(rand() ** 2.2 * projects.length)]!;
      const links: string[] = [];
      for (let k = 0; k < 4; k++) if (i > 0) links.push(`n${Math.floor(rand() * i)}`);
      const memories = i % 80 === 0 ? 100 + Math.floor(rand() * 51) : Math.floor(rand() * 10);
      input.push({ id: `n${i}`, group, time: i, memories, links });
    }
    return input;
  };

  it('the fixture is the size of the real memory', () => {
    const input = realSize();
    const facts = input.reduce((s, d) => s + d.memories, 0);
    assert.equal(input.length, 2300);
    assert.ok(facts > 13000 && facts < 14500, `${facts} facts`);
    assert.ok(Math.max(...input.map((d) => d.memories)) >= 140);
  });

  it('any two nodes (note cards and fact hexagons, all notes, big ones too) are at least their radii + a gap apart', () => {
    const input = realSize();
    const layout = layoutGraph(input, 1.6);
    const nodes = allNodes(layout, input);
    assert.ok(nodes.length > 15000);
    const worst = tightestGap(nodes);
    assert.ok(worst.gap >= 4, `${worst.a} / ${worst.b} are only ${worst.gap.toFixed(2)} apart`);
  });

  it('cells (a note + its ring of facts) of different notes keep the whole cell gap, in a dense linked island too', () => {
    const input = realSize();
    const layout = layoutGraph(input, 1.6);
    const cells = input.map((d) => ({ id: d.id, ...layout.docs.get(d.id)!, r: cellRadius(d.memories) }));
    const worst = tightestGap(cells, 2 * 320 + 24);
    assert.ok(worst.gap >= 24 - 1e-6, `${worst.a} / ${worst.b} cells are ${worst.gap.toFixed(2)} apart`);
  });

  it('islands (projects) keep apart from each other and every cell stays inside its island', () => {
    const input = realSize();
    const layout = layoutGraph(input, 1.6);
    const worst = tightestGap(layout.clusters.map((c) => ({ id: c.key, x: c.x, y: c.y, r: c.r })), 6000);
    assert.ok(worst.gap >= 170 - 1e-6, `${worst.a} / ${worst.b}: ${worst.gap.toFixed(1)}`);
    const group = new Map(input.map((d) => [d.id, d]));
    for (const [id, p] of layout.docs) {
      const d = group.get(id)!;
      const c = layout.clusters.find((x) => x.key === d.group)!;
      assert.ok(dist(p, c) + cellRadius(d.memories) <= c.r + 1e-6, `${id} sticks out of its island`);
    }
  });

  it('at the whole-memory zoom the 3 px dots of the notes do not touch (even the notes without facts)', () => {
    const input = realSize();
    const layout = layoutGraph(input, 1.6);
    const { minX, maxX, minY, maxY } = layout.bounds;
    const fit = Math.min(412 / (maxX - minX), 860 / (maxY - minY));
    const centres = input.map((d) => ({ id: d.id, ...layout.docs.get(d.id)!, r: 0 }));
    const nearest = tightestGap(centres, 160);
    const air = nearest.gap * fit - 3; // screen px between two 3 px note squares
    assert.ok(air >= 0.5, `${nearest.a} / ${nearest.b}: ${air.toFixed(2)} px between the squares at zoom ${fit.toFixed(4)}`);
  });

  it('the note frame, glow and the fact glow all fit inside the cell: decorations of two cells never meet', () => {
    // package: card 50 + 2.5 px selected frame, selection glow ring 1.15x (+2 px stroke); hexagon 36, ring 1.15x
    const cardReach = (DOC_SIZE * 1.15) / 2 + 1.25;
    const hexReach = (FACT_SIZE * 1.15) / 2 + 1;
    for (const n of [0, 1, 8, 40, 150]) {
      const cell = cellRadius(n);
      assert.ok(cardReach < cell, `${n} facts: the card glow leaves the cell`);
      for (const o of memoryOffsets(n)) {
        assert.ok(Math.hypot(o.x, o.y) - hexReach > cardReach, `${n} facts: a fact's glow reaches the card's`);
        assert.ok(Math.hypot(o.x, o.y) + hexReach <= cell, `${n} facts: a fact's glow leaves the cell`);
      }
    }
  });

  it('is still quick and deterministic after the overlap guarantee', () => {
    const input = realSize();
    const t0 = performance.now();
    const a = layoutGraph(input, 1.6);
    const ms = performance.now() - t0;
    assert.ok(ms < 2500, `layout took ${ms.toFixed(0)} ms`);
    assert.deepEqual([...a.docs], [...layoutGraph(input, 1.6).docs]);
  });
});

describe('legalizeCells', () => {
  it('separates circles that overlap, leaves the ones that already fit exactly where they are', () => {
    const radii = [50, 50, 50, 30, 30];
    const pos: Point[] = [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 400, y: 400 }, { x: 5, y: 5 }, { x: -400, y: 0 }];
    const before = pos.map((p) => ({ ...p }));
    legalizeCells(pos, radii, 10);
    for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) assert.ok(dist(pos[i]!, pos[j]!) >= radii[i]! + radii[j]! + 10 - 1e-9, `${i}/${j}`);
    assert.deepEqual(pos[0], before[0], 'the first cell never moves');
    assert.deepEqual(pos[2], before[2]);
    assert.deepEqual(pos[4], before[4]);
  });

  it('piles of cells on one point still come out disjoint and deterministic', () => {
    const radii = Array.from({ length: 80 }, (_, i) => 30 + (i % 5) * 20);
    const make = () => radii.map(() => ({ x: 0, y: 0 }));
    const a = make();
    legalizeCells(a, radii, 12);
    for (let i = 0; i < a.length; i++) for (let j = i + 1; j < a.length; j++) assert.ok(dist(a[i]!, a[j]!) >= radii[i]! + radii[j]! + 12 - 1e-9);
    const b = make();
    legalizeCells(b, radii, 12);
    assert.deepEqual(a, b);
  });

  it('does nothing for zero or one cell', () => {
    const one: Point[] = [{ x: 3, y: 4 }];
    legalizeCells(one, [10], 5);
    assert.deepEqual(one, [{ x: 3, y: 4 }]);
    legalizeCells([], [], 5);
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
