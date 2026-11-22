import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultSpec } from './defaultSpec';
import { GalleryDriver, galleryCaption, galleryEnvelope, galleryLevel, galleryStills } from './galleryModel';
import { compare, inkPixels, rasterise } from './raster';
import { BG } from './render';
import { EXPRESSIONS } from './spec';
import { PyRandom } from './pyrandom';

describe('gallery: renders 13 non-empty, distinct frames', () => {
  it('the 13 stills are non-empty and pairwise distinct, with captions', () => {
    const stills = galleryStills(defaultSpec);
    assert.deepEqual(stills.map((s) => s.name), [...EXPRESSIONS]);
    const images = stills.map((s) => rasterise(s.list));
    images.forEach((img, i) => assert.ok(inkPixels(img, BG) > 2000, `${stills[i].name} is empty`));
    for (let i = 0; i < 13; i++) for (let j = i + 1; j < 13; j++) assert.ok(compare(images[i], images[j]).mad > 0.05, `${stills[i].name} ~ ${stills[j].name}`);
    assert.equal(stills[8].caption, 'away — Меня нет');
    assert.equal(stills[0].caption, 'calm'); // no caption: the name alone
    assert.equal(galleryCaption(defaultSpec.calm), 'calm');
  });

  it('the live gallery steps through all 13 on its 6 s timer, each frame drawn and different', () => {
    let nowMs = 1_000_000;
    const driver = new GalleryDriver(defaultSpec, () => nowMs, new PyRandom(7));
    const seen: string[] = [];
    const images = [];
    for (let i = 0; i < 13; i++) {
      if (i > 0) {
        nowMs += 1001; // cross the 6 s hold: the next frame() switches to the next expression
        assert.equal(driver.frame().expression, EXPRESSIONS[i]);
      }
      nowMs += 5000; // late in the hold: tweens settled, signatures running
      const frame = driver.frame();
      assert.equal(frame.expression, EXPRESSIONS[i]);
      assert.equal(frame.index, i);
      seen.push(frame.expression);
      const img = rasterise(frame.list);
      assert.ok(inkPixels(img, BG) > 1500, `${frame.expression} is empty`);
      images.push(img);
    }
    assert.deepEqual(seen, [...EXPRESSIONS]);
    for (let i = 0; i < 13; i++) for (let j = i + 1; j < 13; j++) assert.ok(compare(images[i], images[j]).mad > 0.02, `${seen[i]} ~ ${seen[j]}`);
    nowMs += 1001;
    assert.equal(driver.frame().expression, 'calm', 'wraps round after the 13th');
  });

  it('left/right keys step and wrap', () => {
    const driver = new GalleryDriver(defaultSpec, () => 0, new PyRandom(1));
    driver.step(-1);
    assert.equal(driver.frame().expression, 'pensive');
    driver.step(1);
    assert.equal(driver.frame().expression, 'calm');
    driver.step(1);
    assert.equal(driver.frame().expression, 'listening');
  });

  it('feeds speaking an envelope (the mouth moves) and listening a mic level (the meter moves)', () => {
    let nowMs = 0;
    const driver = new GalleryDriver(defaultSpec, () => nowMs, new PyRandom(3));
    for (let i = 0; i < 3; i++) driver.step(1); // calm → listening → thinking → speaking
    assert.equal(driver.frame().expression, 'speaking');
    const mouths = new Set<string>();
    for (let k = 0; k < 20; k++) {
      nowMs += 70;
      const poly = driver.frame().list.ops.filter((o) => o.k === 'poly');
      mouths.add(JSON.stringify(poly[poly.length - 1]));
    }
    assert.ok(mouths.size > 5, `mouth looked the same in ${20 - mouths.size + 1} of 20 frames`);

    const d2 = new GalleryDriver(defaultSpec, () => nowMs, new PyRandom(3));
    d2.step(1);
    const bars = new Set<string>();
    for (let k = 0; k < 20; k++) {
      nowMs += 150;
      bars.add(JSON.stringify(d2.frame().list.ops.filter((o) => o.k === 'rect')));
    }
    assert.ok(bars.size > 5);
  });

  it('helpers: the envelope is 0..1 at 50 ms steps, the level bursts', () => {
    const env = galleryEnvelope(6);
    assert.equal(env.length, 120);
    assert.ok(env.every((v) => v >= 0.08 - 1e-9 && v <= 1));
    assert.equal(galleryLevel(0.1), 0.02);
    assert.ok(galleryLevel(1.0) > 0.2);
    assert.equal(galleryLevel(2.5), 0.02);
  });
});
