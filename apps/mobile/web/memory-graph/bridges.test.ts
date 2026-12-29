import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  bridgeCurve,
  bridgeKey,
  collectBridges,
  curvePoint,
  describeBridge,
  distanceToCurve,
  distanceToSegment,
  pickBridge,
  pickPair,
  type Bridge,
  type Circle,
} from './bridges';
import { layoutGraph } from './layout';
import type { GraphDocument, GraphMemory } from './protocol';
import { bridgeArcAlpha, bridgeBrightness, bridgeDetailAlpha, bridgeWidth } from './view';

type Rel = Record<string, 'updates' | 'extends' | 'derives'>;

function mem(id: string, name: string, rel?: Rel): GraphMemory {
  return { id, memory: name, ...(rel ? { memoryRelations: rel } : {}) };
}

function doc(id: string, project: string, memories: GraphMemory[]): GraphDocument {
  return {
    id,
    title: id,
    documentType: 'hermes',
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    spaceContainerTag: project,
    metadata: { project },
    memories,
  };
}

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('collectBridges', () => {
  const docs = (): GraphDocument[] => [
    doc('note:a1', 'alpha', [mem('tls@a1', 'TLS'), mem('expo@a1', 'Expo'), mem('hub@a1', 'Hermes')]),
    doc('note:a2', 'alpha', [mem('tls@a2', 'TLS', { 'tls@a1': 'extends' })]), // same project: no bridge
    doc('note:b1', 'beta', [
      mem('tls@b1', 'tls', { 'tls@a2': 'extends' }), // another case of the same entity
      mem('expo@b1', 'Expo', { 'expo@a1': 'extends' }),
      mem('hub@b1', 'Hermes', { 'hub@a1': 'updates' }),
    ]),
    doc('note:c1', 'gamma', [mem('tls@c1', 'TLS', { 'tls@b1': 'extends', 'ghost@x': 'extends' })]),
  ];

  it('one bridge per pair of projects, counting every cross-project relation and every shared entity once', () => {
    const { bridges, maxLinks } = collectBridges(docs());
    assert.deepEqual(bridges.map((b) => [b.key, b.links, b.shared]), [
      ['alpha|beta', 3, 3],
      ['beta|gamma', 1, 1],
    ]);
    assert.equal(maxLinks, 3);
    const ab = bridges[0]!;
    assert.deepEqual(ab.entities.map((e) => e.name).sort(), ['Expo', 'Hermes', 'tls']);
    assert.equal(ab.entities.find((e) => e.name.toLowerCase() === 'tls')!.n, 1);
  });

  it('the same entity under different spellings is one entity of the bridge', () => {
    const both = collectBridges([
      doc('n1', 'p', [mem('x@1', 'Tailscale'), mem('y@1', 'Expo')]),
      doc('n2', 'q', [mem('x@2', 'tailscale', { 'x@1': 'extends' }), mem('x@3', 'Tailscale', { 'x@1': 'extends' }), mem('y@2', 'Expo', { 'y@1': 'extends' })]),
    ]).bridges[0]!;
    assert.equal(both.links, 3);
    assert.equal(both.shared, 2);
    assert.deepEqual(both.entities.map((e) => [e.name.toLowerCase(), e.n]), [['tailscale', 2], ['expo', 1]]);
  });

  it('the fact-to-fact lines are the extends ones; the package keeps drawing updates', () => {
    const { bridges, edgeIds } = collectBridges(docs());
    const ab = bridges.find((b) => b.key === 'alpha|beta')!;
    assert.deepEqual([...ab.pairs].sort(), [['expo@a1', 'expo@b1'], ['tls@a2', 'tls@b1']]);
    assert.ok(edgeIds.has('rel-tls@a2-tls@b1'));
    assert.ok(edgeIds.has('rel-expo@a1-expo@b1'));
    assert.ok(!edgeIds.has('rel-hub@a1-hub@b1'), 'updates stay with the package (arrow + glow)');
    assert.ok(!edgeIds.has('rel-tls@a1-tls@a2'), 'a line inside a project is not a bridge');
    assert.ok(edgeIds.has('rel-tls@b1-tls@c1'));
    assert.equal(edgeIds.size, 3);
  });

  it('relations to facts that are not there (filtered project, cut graph) are not bridges', () => {
    const only = collectBridges(docs().filter((d) => d.id !== 'note:b1'));
    assert.deepEqual(only.bridges, []);
    assert.equal(only.maxLinks, 0);
  });

  it('a bridge is the same whichever side the relation points from', () => {
    assert.equal(bridgeKey('b', 'a'), 'a|b');
    assert.equal(bridgeKey('a', 'b'), 'a|b');
  });

  it('unfiled notes are a project like any other (unsorted)', () => {
    const d1 = doc('n1', 'p', [mem('x@1', 'X')]);
    const d2: GraphDocument = { ...doc('n2', '', [mem('x@2', 'X', { 'x@1': 'extends' })]), spaceContainerTag: null, metadata: null };
    assert.deepEqual(collectBridges([d1, d2]).bridges.map((b) => b.key), ['p|unsorted']);
  });

  it('keeps only the strongest entities on a huge bridge, but still counts all of them', () => {
    const left = doc('l', 'p', Array.from({ length: 80 }, (_, i) => mem(`e${i}@l`, `entity ${i}`)));
    const right = doc('r', 'q', Array.from({ length: 80 }, (_, i) => mem(`e${i}@r`, `entity ${i}`, { [`e${i}@l`]: 'extends' })));
    const b = collectBridges([left, right]).bridges[0]!;
    assert.equal(b.shared, 80);
    assert.equal(b.entities.length, 40);
    assert.equal(b.pairs.length, 80);
  });
});

describe('bridge geometry', () => {
  const A: Circle = { x: 0, y: 0, r: 100 };
  const B: Circle = { x: 600, y: 0, r: 150 };

  it('runs from rim to rim, along the line between the islands', () => {
    const c = bridgeCurve(A, B);
    assert.ok(Math.abs(Math.hypot(c.p0.x - A.x, c.p0.y - A.y) - A.r) < 1e-9);
    assert.ok(Math.abs(Math.hypot(c.p1.x - B.x, c.p1.y - B.y) - B.r) < 1e-9);
    assert.deepEqual(curvePoint(c, 0), c.p0);
    assert.deepEqual(curvePoint(c, 1), c.p1);
  });

  it('bows to one side only, and stays within a hair of the straight line', () => {
    const c = bridgeCurve(A, B);
    const mid = curvePoint(c, 0.5);
    assert.ok(Math.abs(mid.y) > 1, 'a straight line would run through every island between');
    assert.ok(Math.abs(mid.y) < 0.15 * 350, 'a modest bow');
    assert.deepEqual(bridgeCurve({ ...A }, { ...B }), c);
  });

  it('a point on the curve is at distance 0, one off to the side is at about its offset', () => {
    const c = bridgeCurve(A, B);
    const on = curvePoint(c, 0.3);
    assert.ok(distanceToCurve(c, on.x, on.y) < 1e-6);
    const off = distanceToCurve(c, on.x, on.y + 40);
    assert.ok(off > 25 && off <= 40 + 1e-6, `${off}`);
  });

  it('distanceToSegment handles the ends and a degenerate segment', () => {
    assert.equal(distanceToSegment(5, 5, 0, 0, 10, 0), 5);
    assert.equal(distanceToSegment(-3, 4, 0, 0, 10, 0), 5);
    assert.equal(distanceToSegment(3, 4, 7, 7, 7, 7), Math.hypot(4, 3));
  });

  it('picks the arc under the finger, nothing in empty space, the stronger one when two cross', () => {
    const arcs = [
      { key: 'a|b', links: 3, curve: bridgeCurve(A, B) },
      { key: 'a|c', links: 9, curve: bridgeCurve(A, { x: 0, y: 700, r: 80 }) },
    ];
    const p = curvePoint(arcs[0]!.curve, 0.5);
    assert.equal(pickBridge(arcs, p.x, p.y + 6, 20), 'a|b');
    assert.equal(pickBridge(arcs, p.x, p.y + 90, 20), null);
    const q = curvePoint(arcs[1]!.curve, 0.5);
    assert.equal(pickBridge(arcs, q.x + 3, q.y, 20), 'a|c');
    const same = [
      { key: 'x', links: 1, curve: bridgeCurve(A, B) },
      { key: 'y', links: 5, curve: bridgeCurve(A, B) },
    ];
    assert.equal(pickBridge(same, p.x, p.y, 20), 'y');
    assert.equal(pickBridge([], 0, 0, 20), null);
  });
});

describe('pickPair: a tap on one of the individual fact-to-fact lines', () => {
  const bridges: Bridge[] = [
    { key: 'a|b', a: 'a', b: 'b', links: 2, shared: 2, entities: [], pairs: [['f1', 'f2'], ['f3', 'f4']] },
    { key: 'a|c', a: 'a', b: 'c', links: 1, shared: 1, entities: [], pairs: [['f1', 'f5']] },
  ];
  const pos = new Map([
    ['f1', { x: 0, y: 0 }],
    ['f2', { x: 400, y: 0 }],
    ['f3', { x: 0, y: 300 }],
    ['f4', { x: 400, y: 300 }],
    ['f5', { x: 0, y: -400 }],
  ]);

  it('finds the line under the finger and says which bridge it belongs to', () => {
    assert.equal(pickPair(bridges, pos, 200, 6, 12), 'a|b');
    assert.equal(pickPair(bridges, pos, 200, 296, 12), 'a|b');
    assert.equal(pickPair(bridges, pos, 4, -200, 12), 'a|c');
  });

  it('nothing between the lines, beyond the tolerance, or on lines whose ends are not placed', () => {
    assert.equal(pickPair(bridges, pos, 200, 150, 12), null);
    assert.equal(pickPair(bridges, pos, 200, 30, 12), null);
    assert.equal(pickPair(bridges, new Map(), 200, 0, 12), null);
  });

  it('where two lines meet the nearer one wins', () => {
    assert.equal(pickPair(bridges, pos, 2, -3, 12), 'a|c'); // 3 off the a|b line, 2 off the a|c one: a|c is nearer
  });
});

describe('bridge look', () => {
  it('thicker and brighter with more links, never thinner than a hairline or dimmer than a faint hint', () => {
    let w = 0;
    let b = 0;
    for (const links of [1, 2, 5, 20, 100, 400]) {
      assert.ok(bridgeWidth(links, 400) >= w);
      assert.ok(bridgeBrightness(links, 400) >= b);
      w = bridgeWidth(links, 400);
      b = bridgeBrightness(links, 400);
    }
    assert.ok(bridgeWidth(1, 400) >= 1.4);
    assert.ok(bridgeBrightness(1, 400) >= 0.2);
    assert.ok(bridgeWidth(400, 400) <= 6.1);
    assert.ok(bridgeBrightness(400, 400) <= 0.9);
    assert.ok(bridgeWidth(5, 0) >= 1.4, 'no division by zero');
  });

  it('the arcs hand over to the fact lines smoothly: the two always add up to one, no zoom without a link', () => {
    let detail = -1;
    for (let z = 0.01; z <= 5; z *= 1.05) {
      assert.ok(Math.abs(bridgeArcAlpha(z) + bridgeDetailAlpha(z) - 1) < 1e-12);
      assert.ok(bridgeDetailAlpha(z) >= detail, 'monotonic');
      detail = bridgeDetailAlpha(z);
    }
    assert.equal(bridgeArcAlpha(0.03), 1, 'the whole-memory view shows arcs only');
    assert.equal(bridgeDetailAlpha(1), 1, 'close in only the individual lines');
    const mid = bridgeDetailAlpha(0.33);
    assert.ok(mid > 0.2 && mid < 0.8, 'a real cross-fade in between');
  });
});

describe('describeBridge', () => {
  const bridge: Bridge = {
    key: 'Mate|user',
    a: 'Mate',
    b: 'user',
    links: 7,
    shared: 3,
    entities: [{ name: 'Tailscale', n: 4 }, { name: 'Expo', n: 2 }, { name: 'TLS', n: 1 }],
    pairs: [],
  };

  it('names the islands like the chips do and counts in Russian', () => {
    const card = describeBridge(bridge);
    assert.equal(card.title, 'Mate ↔ Обо мне');
    assert.equal(card.meta, '3 общие сущности · 7 связей');
    assert.deepEqual(card.lines, ['Tailscale · 4', 'Expo · 2', 'TLS']);
    assert.equal(card.more, 0);
    assert.equal(describeBridge({ ...bridge, shared: 1, links: 1 }).meta, '1 общая сущность · 1 связь');
    assert.equal(describeBridge({ ...bridge, shared: 5, links: 21 }).meta, '5 общих сущностей · 21 связь');
  });

  it('says how many more there are than the card lists', () => {
    const card = describeBridge({ ...bridge, shared: 30 }, 2);
    assert.equal(card.lines.length, 2);
    assert.equal(card.more, 28);
  });
});

describe('bridges on a real-size layout', () => {
  it('every pair of projects that shares something gets an arc between two islands that exist, none starting or ending inside a third island', () => {
    const rand = lcg(5);
    const projects = Array.from({ length: 40 }, (_, i) => `p${i}`);
    const documents: GraphDocument[] = [];
    const all: Array<{ id: string; project: string }> = [];
    for (let i = 0; i < 600; i++) {
      const project = projects[Math.floor(rand() ** 2 * projects.length)]!;
      const memories: GraphMemory[] = [];
      for (let k = 0; k < 4; k++) {
        const id = `m${i}-${k}`;
        const earlier = all.length > 0 && rand() < 0.5 ? all[Math.floor(rand() * all.length)]! : null;
        memories.push(mem(id, `entity ${Math.floor(rand() * 200)}`, earlier ? { [earlier.id]: 'extends' } : undefined));
        all.push({ id, project });
      }
      documents.push(doc(`n${i}`, project, memories));
    }
    const { bridges } = collectBridges(documents);
    assert.ok(bridges.length > 100, `${bridges.length} bridges`);
    const layout = layoutGraph(
      documents.map((d) => ({ id: d.id, group: d.metadata!.project as string, time: Date.parse(d.createdAt), memories: d.memories.length })),
      1.6,
    );
    const byKey = new Map(layout.clusters.map((c) => [c.key, c]));
    for (const b of bridges) {
      const a = byKey.get(b.a);
      const z = byKey.get(b.b);
      assert.ok(a && z, `${b.key}: an island is missing`);
      const curve = bridgeCurve(a!, z!);
      for (const c of layout.clusters) {
        if (c.key === b.a || c.key === b.b) continue;
        assert.ok(Math.hypot(curve.p0.x - c.x, curve.p0.y - c.y) >= c.r - 1e-6, `${b.key} starts inside ${c.key}`);
        assert.ok(Math.hypot(curve.p1.x - c.x, curve.p1.y - c.y) >= c.r - 1e-6, `${b.key} ends inside ${c.key}`);
      }
    }
  });
});
