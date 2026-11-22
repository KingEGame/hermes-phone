import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DESK_BG, deskLayout, type DeskLayout } from './layout';
import { driftOffset } from './drift';

const CAP = 56;

const inside = (l: DeskLayout, w: number, h: number, dx: number, dy: number) => {
  const rects = [l.face, ...(l.caption ? [l.caption] : [])];
  for (const r of rects) {
    assert.ok(r.x + dx >= 0 && r.y + dy >= 0, `top-left in bounds: ${JSON.stringify(r)} +${dx},${dy}`);
    assert.ok(r.x + r.w + dx <= w && r.y + r.h + dy <= h, `bottom-right in bounds: ${JSON.stringify(r)} +${dx},${dy}`);
  }
};

describe('desk layout', () => {
  it('landscape Pixel 7 (915×412): the face is a square limited by the height, centred, caption under it', () => {
    const l = deskLayout({ width: 915, height: 412, captionH: CAP, caption: true, driftPx: 4 });
    assert.equal(l.landscape, true);
    assert.equal(l.size, 412 - CAP - 8); // height minus the caption strip minus the drift margin
    assert.equal(l.face.w, l.face.h);
    assert.equal(l.face.x, (915 - l.size) / 2); // horizontally centred
    // The face + caption block is centred vertically: equal space above the face and below the caption.
    assert.equal(l.face.y, 412 - (l.caption!.y + l.caption!.h));
    // Caption right under the face, as wide as the face.
    assert.deepEqual(l.caption, { x: l.face.x, y: l.face.y + l.size, w: l.size, h: CAP });
  });

  it('landscape face is bigger than the old portrait-locked one would be on the same panel, and fills the height', () => {
    const l = deskLayout({ width: 915, height: 412, captionH: CAP, caption: true, driftPx: 4 });
    const blockH = l.size + CAP;
    assert.ok(blockH + 8 <= 412 && blockH + 8 >= 412 - 1, 'block + drift margin uses the whole height');
  });

  it('portrait (412×915): the width is the limit, the block is still centred', () => {
    const l = deskLayout({ width: 412, height: 915, captionH: CAP, caption: true, driftPx: 4 });
    assert.equal(l.landscape, false);
    assert.equal(l.size, 412 - 8);
    assert.equal(l.face.x, 4);
    assert.equal(l.face.y, (915 - (l.size + CAP)) / 2);
  });

  it('without a caption the face alone is centred and no caption rect exists', () => {
    const l = deskLayout({ width: 915, height: 412, captionH: CAP, caption: false, driftPx: 4 });
    assert.equal(l.caption, null);
    assert.equal(l.size, 412 - 8);
    assert.equal(l.face.y, 4);
  });

  it('stays inside the screen for every drift position, in landscape, portrait and an odd size', () => {
    for (const [w, h] of [
      [915, 412],
      [412, 915],
      [800, 800],
      [640, 360],
    ] as const) {
      for (const caption of [true, false]) {
        const drift = 6;
        const l = deskLayout({ width: w, height: h, captionH: CAP, caption, driftPx: drift });
        assert.ok(l.size > 0);
        for (let step = 0; step < 8; step++) {
          const { dx, dy } = driftOffset(step, drift);
          inside(l, w, h, dx, dy);
        }
      }
    }
  });

  it('is a square of whole dp', () => {
    const l = deskLayout({ width: 914.5, height: 411.3, captionH: CAP, caption: true, driftPx: 3 });
    assert.equal(Number.isInteger(l.size), true);
    assert.equal(l.face.w, l.face.h);
  });

  it('degrades to an empty face on a screen that is too small, or with bad numbers', () => {
    assert.equal(deskLayout({ width: 100, height: 40, captionH: CAP, caption: true, driftPx: 4 }).size, 0);
    const bad = deskLayout({ width: Number.NaN, height: -3, captionH: CAP, caption: true, driftPx: Number.NaN });
    assert.equal(bad.size, 0);
  });

  it('the desk background is the face background colour (seamless square)', () => {
    assert.equal(DESK_BG, 'rgb(12, 14, 22)');
  });
});
