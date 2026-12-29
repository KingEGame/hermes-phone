/**
 * Acceptance criterion A8 (node protocol spec §6): PNG parity of the 13 stills.
 *
 * The goldens are written by the PC (`scripts/face_export_for_node.py` → `write_snapshots`, 480×480, t = 0,
 * anti-aliasing off). Each is compared with the phone's draw list rasterised without anti-aliasing.
 * Pass per image: mean absolute difference ≤ MAX_MAD of 255 AND ≤ MAX_PCT % of pixels differing by more than
 * 24 in any channel. The spec first proposed 2.0 / 1.5; the measured worst case is 0.84 / 0.35, so
 * the limits are tightened to 1.0 / 0.5 (a note, not a loosening). All 13 must be non-empty and pairwise distinct.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { decodePng } from './png';
import { compare, inkPixels, rasterise, type Image, type Metrics } from './raster';
import { BG, renderExpression } from './render';
import { EXPRESSIONS, parseSpec } from './spec';

export const MAX_MAD = 1.0;
export const MAX_PCT = 0.5;

const DIR = dirname(fileURLToPath(import.meta.url));
const spec = parseSpec(JSON.parse(readFileSync(join(DIR, 'assets', 'expressions.json'), 'utf8')));
const golden = (name: string): Image => decodePng(readFileSync(join(DIR, 'fixtures', 'golden', `${name}.png`)));
const mine = (name: string): Image => rasterise(renderExpression(spec[name], 0));

describe('A8 PNG parity at t = 0, 480x480, AA off', () => {
  const table: { name: string; m: Metrics; ink: number }[] = [];

  for (const name of EXPRESSIONS) {
    it(`${name}: within tolerance of the PC's PNG`, () => {
      const g = golden(name);
      assert.equal(g.w, 480);
      assert.equal(g.h, 480);
      const m = compare(mine(name), g);
      table.push({ name, m, ink: inkPixels(g, BG) });
      assert.ok(m.mad <= MAX_MAD, `${name}: mean abs diff ${m.mad.toFixed(3)} > ${MAX_MAD}`);
      assert.ok(m.pctOver <= MAX_PCT, `${name}: ${m.pctOver.toFixed(3)} % of pixels differ by > 24, limit ${MAX_PCT}`);
    });
  }

  it('metrics table', () => {
    const lines = ['expression  mean|d|  >24 px %   limit'];
    for (const { name, m } of table) lines.push(`${name.padEnd(11)}  ${m.mad.toFixed(3).padStart(6)}  ${m.pctOver.toFixed(3).padStart(8)}   ${MAX_MAD} / ${MAX_PCT}`);
    console.log(lines.join('\n'));
    assert.equal(table.length, 13);
  });

  it('the goldens themselves are 13 non-empty, pairwise distinct pictures', () => {
    const images = EXPRESSIONS.map((n) => golden(n));
    images.forEach((img, i) => assert.ok(inkPixels(img, BG) > 2000, `${EXPRESSIONS[i]} golden is empty`));
    for (let i = 0; i < 13; i++) for (let j = i + 1; j < 13; j++) assert.ok(compare(images[i], images[j]).mad > 0.05, `${EXPRESSIONS[i]} and ${EXPRESSIONS[j]} goldens are alike`);
  });

  it('the phone draws 13 non-empty, pairwise distinct pictures', () => {
    const images = EXPRESSIONS.map((n) => mine(n));
    images.forEach((img, i) => assert.ok(inkPixels(img, BG) > 2000, `${EXPRESSIONS[i]} is empty`));
    for (let i = 0; i < 13; i++) for (let j = i + 1; j < 13; j++) assert.ok(compare(images[i], images[j]).mad > 0.05, `${EXPRESSIONS[i]} and ${EXPRESSIONS[j]} look the same`);
  });

  it('the comparison is not blind: a different expression fails it', () => {
    const wrong = compare(mine('joy'), golden('calm'));
    assert.ok(wrong.mad > MAX_MAD || wrong.pctOver > MAX_PCT, `joy vs calm golden: ${wrong.mad.toFixed(2)} / ${wrong.pctOver.toFixed(2)}`);
    const shifted = renderExpression(spec.calm, 0, { fx: { scale: 1, dx: 3, dy: 0, angle: 0, dim: 1, mouth_width: 1, stars: [], rays: [] } });
    const m = compare(rasterise(shifted), golden('calm'));
    assert.ok(m.mad > MAX_MAD || m.pctOver > MAX_PCT, `a 3 px shift must fail: ${m.mad.toFixed(2)} / ${m.pctOver.toFixed(2)}`);
  });
});
