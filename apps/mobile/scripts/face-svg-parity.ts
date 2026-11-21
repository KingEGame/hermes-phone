/**
 * Cross-check of the SVG the phone paints (MP-N4): renders `toSvg()`'s markup for the 13 stills with a real SVG
 * renderer (resvg, crisp edges = anti-aliasing off) and compares with the PC's goldens by the same A8 metrics as
 * `src/face/parity.test.ts`, which uses the in-repo rasteriser. Together they show the draw list matches the PC
 * AND that the SVG mapping (gradients for the glow, masks for the lids) means what the draw list means.
 *
 * Not part of `npm test`: resvg is a native dev tool, not an app dependency, and is not in package.json.
 *
 *   npm i --no-save @resvg/resvg-js && npx tsx scripts/face-svg-parity.ts
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng } from '../src/face/png';
import { compare } from '../src/face/raster';
import { renderExpression } from '../src/face/render';
import { EXPRESSIONS, parseSpec } from '../src/face/spec';
import { serialize, toSvg } from '../src/face/svg';

const MAX_MAD = 1.0;
const MAX_PCT = 0.5;
const FACE = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'face');

type ResvgCtor = new (svg: string, opts?: object) => { render(): { pixels: Uint8Array } };
let Resvg: ResvgCtor | undefined;
try {
  Resvg = createRequire(import.meta.url)('@resvg/resvg-js').Resvg;
} catch {
  console.error('resvg is not installed. Run:  npm i --no-save @resvg/resvg-js');
  process.exit(2);
}

if (!Resvg) {
  console.error('resvg is not installed. Run:  npm i --no-save @resvg/resvg-js');
  process.exit(2);
}
const spec = parseSpec(JSON.parse(readFileSync(join(FACE, 'assets', 'expressions.json'), 'utf8')));
let failed = 0;
console.log('expression   mean|d|  >24 px %   (SVG via resvg, AA off, vs PC golden)');
for (const name of EXPRESSIONS) {
  const svg = serialize(toSvg(renderExpression(spec[name], 0), { aa: false }));
  const pixels = new Resvg(svg, { fitTo: { mode: 'width', value: 480 } }).render().pixels;
  const m = compare({ w: 480, h: 480, data: new Uint8Array(pixels) }, decodePng(readFileSync(join(FACE, 'fixtures', 'golden', `${name}.png`))));
  const ok = m.mad <= MAX_MAD && m.pctOver <= MAX_PCT;
  if (!ok) failed++;
  console.log(`${name.padEnd(11)}  ${m.mad.toFixed(3).padStart(6)}  ${m.pctOver.toFixed(3).padStart(8)}   ${ok ? 'ok' : 'FAIL'}`);
}
process.exit(failed ? 1 : 0);
