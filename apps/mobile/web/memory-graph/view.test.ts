import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BUTTON_ZOOM,
  DOUBLE_TAP_ZOOM,
  LABEL_ZOOM,
  LabelPlacer,
  TapTracker,
  clusterLabelAlpha,
  docLabelAlpha,
  ellipsize,
  factLabelAlpha,
  factScreenRadius,
  factsVisible,
  planCaptions,
  projectTitle,
  type CaptionBox,
  type CaptionCandidate,
} from './view';
import { FACT_PITCH, FACT_SIZE, memoryOffsets } from './layout';

describe('TapTracker: double tap on a touch screen', () => {
  it('two quick, still taps near each other are a double tap', () => {
    const t = new TapTracker();
    t.start(1000, 100, 100, 1);
    assert.equal(t.end(1060, 100, 100, 0), 'tap');
    t.start(1180, 104, 98, 1);
    assert.equal(t.end(1240, 104, 98, 0), 'double');
  });

  it('a third tap right after a double tap starts over (no triple zoom)', () => {
    const t = new TapTracker();
    t.start(0, 50, 50, 1);
    t.end(50, 50, 50, 0);
    t.start(150, 50, 50, 1);
    assert.equal(t.end(200, 50, 50, 0), 'double');
    t.start(300, 50, 50, 1);
    assert.equal(t.end(350, 50, 50, 0), 'tap');
  });

  it('a long pause between the taps is two single taps', () => {
    const t = new TapTracker();
    t.start(0, 50, 50, 1);
    t.end(60, 50, 50, 0);
    t.start(900, 50, 50, 1);
    assert.equal(t.end(960, 50, 50, 0), 'tap');
  });

  it('taps far apart are not a double tap', () => {
    const t = new TapTracker();
    t.start(0, 50, 50, 1);
    t.end(60, 50, 50, 0);
    t.start(150, 250, 300, 1);
    assert.equal(t.end(200, 250, 300, 0), 'tap');
  });

  it('a pan (finger moved) is not a tap, and cancels a pending double tap', () => {
    const t = new TapTracker();
    t.start(0, 50, 50, 1);
    t.move(90, 50);
    assert.equal(t.end(80, 90, 50, 0), null);
    t.start(150, 50, 50, 1);
    assert.equal(t.end(200, 50, 50, 0), 'tap');
  });

  it('a long press is not a tap', () => {
    const t = new TapTracker();
    t.start(0, 50, 50, 1);
    assert.equal(t.end(900, 50, 50, 0), null);
  });

  it('a pinch (two fingers) never counts, and neither does the tap that follows it directly', () => {
    const t = new TapTracker();
    t.start(0, 50, 50, 1);
    t.end(40, 50, 50, 0); // first tap
    t.start(100, 50, 50, 2); // second finger lands: pinch
    t.start(105, 80, 80, 2);
    assert.equal(t.end(300, 60, 60, 1), null);
    assert.equal(t.end(320, 60, 60, 0), null);
    t.start(380, 50, 50, 1);
    assert.equal(t.end(420, 50, 50, 0), 'tap');
  });

  it('the gap is measured between the events own timestamps (a slow main thread does not stretch it)', () => {
    const t = new TapTracker({ gapMs: 300 });
    t.start(0, 10, 10, 1);
    t.end(30, 10, 10, 0);
    t.start(310, 10, 10, 1); // 280 ms after the first finger lifted
    assert.equal(t.end(330, 10, 10, 0), 'double');
  });
});

describe('zoom feel', () => {
  it('a double tap zooms in noticeably, a button step is a bit gentler, both stay under the 5x limit step', () => {
    assert.ok(DOUBLE_TAP_ZOOM > BUTTON_ZOOM && BUTTON_ZOOM > 1.2);
    assert.ok(DOUBLE_TAP_ZOOM <= 3);
  });
});

describe('caption fade bands', () => {
  it('project names are there for the whole-memory view and gone before notes are readable', () => {
    assert.equal(clusterLabelAlpha(0.03), 1);
    assert.equal(clusterLabelAlpha(LABEL_ZOOM.clusterFadeEnd), 0);
    assert.equal(clusterLabelAlpha(1), 0);
    const mid = clusterLabelAlpha((LABEL_ZOOM.clusterFadeStart + LABEL_ZOOM.clusterFadeEnd) / 2);
    assert.ok(mid > 0 && mid < 1);
  });

  it('note titles appear before fact names, and every band is monotonic', () => {
    assert.equal(docLabelAlpha(LABEL_ZOOM.docStart), 0);
    assert.equal(docLabelAlpha(LABEL_ZOOM.docFull), 1);
    assert.equal(factLabelAlpha(LABEL_ZOOM.factStart), 0);
    assert.equal(factLabelAlpha(LABEL_ZOOM.factFull), 1);
    assert.ok(LABEL_ZOOM.docStart < LABEL_ZOOM.factStart);
    let prevDoc = -1;
    let prevFact = -1;
    let prevCluster = 2;
    for (let z = 0.01; z <= 5; z *= 1.07) {
      assert.ok(docLabelAlpha(z) >= prevDoc);
      assert.ok(factLabelAlpha(z) >= prevFact);
      assert.ok(clusterLabelAlpha(z) <= prevCluster);
      prevDoc = docLabelAlpha(z);
      prevFact = factLabelAlpha(z);
      prevCluster = clusterLabelAlpha(z);
    }
  });

  it('project names fade out only after note titles begin: no dead zoom range without any caption', () => {
    assert.ok(LABEL_ZOOM.docStart < LABEL_ZOOM.clusterFadeEnd);
  });
});

describe('ellipsize / projectTitle', () => {
  it('flattens whitespace and cuts with an ellipsis', () => {
    assert.equal(ellipsize('  a\n  b   c ', 20), 'a b c');
    assert.equal(ellipsize('abcdefghij', 6), 'abcde…');
    assert.equal(ellipsize('abc', 3), 'abc');
    assert.equal(ellipsize('', 5), '');
  });

  it('names the owner and unfiled islands in Russian, like the chips', () => {
    assert.equal(projectTitle('user'), 'Обо мне');
    assert.equal(projectTitle('unsorted'), 'Без проекта');
    assert.equal(projectTitle('Mate'), 'Mate');
  });
});

describe('LabelPlacer', () => {
  it('books free boxes and refuses overlapping ones', () => {
    const p = new LabelPlacer();
    assert.ok(p.place(10, 10, 50, 12));
    assert.ok(!p.place(30, 15, 50, 12));
    assert.ok(p.place(61, 10, 40, 12));
    assert.ok(p.place(10, 23, 50, 12));
    assert.equal(p.placed, 3);
  });

  it('works across grid cells and with negative coordinates', () => {
    const p = new LabelPlacer(32);
    assert.ok(p.place(-70, -20, 200, 10));
    assert.ok(!p.place(40, -22, 30, 14));
    assert.ok(p.place(40, -5, 30, 14));
  });

  it('stops at its limit', () => {
    const p = new LabelPlacer(96, 3);
    for (let i = 0; i < 3; i++) assert.ok(p.place(i * 100, 0, 50, 10));
    assert.ok(!p.place(500, 0, 50, 10));
  });
});

const overlap = (a: CaptionBox, b: CaptionBox) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('planCaptions: no caption over another one', () => {
  const cand = (id: string, tier: number, priority: number, ...spots: CaptionBox[]): CaptionCandidate<string> => ({ id, tier, priority, spots, payload: id });

  it('the more important caption wins a contested spot, whatever order they were collected in', () => {
    const box = { x: 10, y: 10, w: 60, h: 14 };
    const items = [cand('fact', 3, 0, box), cand('note', 2, 5, { ...box, x: 20 }), cand('island', 1, 0, { ...box, x: 15 }), cand('picked', 0, 0, { ...box, x: 18 })];
    for (const order of [items, [...items].reverse()]) {
      const out = planCaptions(order);
      assert.deepEqual(out.map((p) => p.item.id), ['picked']);
    }
  });

  it('inside a tier priority decides, then the id (deterministic)', () => {
    const box = { x: 0, y: 0, w: 40, h: 12 };
    assert.deepEqual(planCaptions([cand('a', 2, 1, box), cand('b', 2, 9, box)]).map((p) => p.item.id), ['b']);
    assert.deepEqual(planCaptions([cand('b', 2, 1, box), cand('a', 2, 1, box)]).map((p) => p.item.id), ['a']);
  });

  it('tries the alternative spots in order and drops a caption that has none left', () => {
    const over = { x: 100, y: 100, w: 80, h: 30 };
    const below = { x: 100, y: 135, w: 80, h: 30 };
    const out = planCaptions([cand('big', 1, 5, over), cand('small', 1, 1, over, below), cand('third', 1, 0, over, below)]);
    assert.deepEqual(out.map((p) => [p.item.id, p.spot]), [['big', over], ['small', below]]);
  });

  it('never draws under a button or the open card', () => {
    const reserved = [{ x: 0, y: 0, w: 200, h: 54 }];
    const out = planCaptions([cand('under', 0, 9, { x: 20, y: 20, w: 50, h: 12 }), cand('free', 3, 0, { x: 20, y: 80, w: 50, h: 12 })], reserved);
    assert.deepEqual(out.map((p) => p.item.id), ['free']);
  });

  it('a thousand random captions of every kind: whatever is drawn is pairwise disjoint and clear of the reserved boxes', () => {
    const rand = lcg(9);
    const reserved = [{ x: 0, y: 0, w: 220, h: 52 }, { x: 150, y: 780, w: 250, h: 80 }];
    const items: Array<CaptionCandidate<number>> = [];
    for (let i = 0; i < 1000; i++) {
      const w = 30 + rand() * 90;
      const h = 10 + rand() * 6;
      const x = rand() * (412 - w);
      const y = rand() * (860 - h);
      const spots = [{ x, y, w, h }];
      if (i % 3 === 0) spots.push({ x, y: y + h + 3, w, h }, { x, y: y - h - 3, w, h });
      items.push({ id: `c${i}`, tier: Math.floor(rand() * 5), priority: rand(), spots, payload: i });
    }
    const out = planCaptions(items, reserved, 5000);
    assert.ok(out.length > 100 && out.length < 1000, `${out.length} drawn`);
    for (let i = 0; i < out.length; i++) {
      for (const r of reserved) assert.ok(!overlap(out[i]!.spot, r), `${out[i]!.item.id} is under a reserved box`);
      for (let j = i + 1; j < out.length; j++) assert.ok(!overlap(out[i]!.spot, out[j]!.spot), `${out[i]!.item.id} / ${out[j]!.item.id}`);
    }
    // Greedy by importance: nothing that was dropped could have been drawn in a spot that is still free.
    const kept = new Set(out.map((p) => p.item.id));
    for (const it of items) {
      if (kept.has(it.id)) continue;
      const blockedBy = it.spots.every((s) => out.some((p) => overlap(p.spot, s)) || reserved.some((r) => overlap(r, s)));
      assert.ok(blockedBy, `${it.id} was dropped although a spot was free`);
    }
  });

  it('the limit bounds how many are drawn, most important first', () => {
    const items = Array.from({ length: 50 }, (_, i) => cand(`c${i}`, i < 5 ? 0 : 3, 0, { x: i * 100, y: 0, w: 50, h: 10 }));
    const out = planCaptions(items, [], 10);
    assert.equal(out.length, 10);
    for (let i = 0; i < 5; i++) assert.equal(out[i]!.item.tier, 0);
  });
});

describe('fact level of detail: a fact dot is only there when it has room', () => {
  it('the package floors a dot at 2 px radius and switches to hexagons at 8 px', () => {
    assert.equal(factScreenRadius(0.01), 2);
    assert.equal(factScreenRadius(0.1), 2);
    assert.ok(Math.abs(factScreenRadius(0.2) - 0.2 * 36 * 0.45) < 1e-9);
    assert.equal(factScreenRadius(1), 18);
  });

  it('facts are hidden far out (the whole-memory view) and there from a clearly readable zoom on', () => {
    assert.ok(!factsVisible(0.03, FACT_PITCH));
    assert.ok(!factsVisible(0.1, FACT_PITCH), '10 %: the zoom where the owner saw dots running into each other');
    assert.ok(factsVisible(0.2, FACT_PITCH));
    assert.ok(factsVisible(1, FACT_PITCH));
  });

  it('whenever facts are drawn, two neighbours of one note are apart by more than their drawn size, at every zoom', () => {
    for (let z = 0.02; z <= 5; z *= 1.02) {
      if (!factsVisible(z, FACT_PITCH)) continue;
      assert.ok(FACT_PITCH * z >= 2 * factScreenRadius(z) + 1 - 1e-9, `zoom ${z.toFixed(3)}`);
    }
  });

  it('is monotonic: once facts are shown, zooming in never hides them again', () => {
    let seen = false;
    for (let z = 0.02; z <= 5; z *= 1.01) {
      const on = factsVisible(z, FACT_PITCH);
      if (seen) assert.ok(on, `hidden again at ${z.toFixed(3)}`);
      seen = seen || on;
    }
    assert.ok(seen);
  });
});

describe('FACT_PITCH is the real nearest-neighbour distance of the ring layout', () => {
  it('no two facts of any note (up to 150 facts) are closer, and the glow rings of neighbours (1.15x) stay apart', () => {
    for (const n of [2, 8, 9, 23, 45, 74, 109, 150]) {
      const o = memoryOffsets(n);
      let nearest = Infinity;
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) nearest = Math.min(nearest, Math.hypot(o[i]!.x - o[j]!.x, o[i]!.y - o[j]!.y));
      assert.ok(nearest >= FACT_PITCH - 1e-9, `${n} facts: ${nearest} < ${FACT_PITCH}`);
    }
    const glow = FACT_SIZE * 1.15 + 2; // dashed selection ring of the package (1.15x the hexagon), plus its 2 px stroke
    assert.ok(FACT_PITCH > glow, `pitch ${FACT_PITCH.toFixed(1)} vs glow ${glow.toFixed(1)}`);
  });
});
