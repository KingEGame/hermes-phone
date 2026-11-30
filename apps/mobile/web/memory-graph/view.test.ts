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
  projectTitle,
} from './view';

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
