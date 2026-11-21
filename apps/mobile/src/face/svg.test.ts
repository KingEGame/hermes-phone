import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IDENTITY, type DrawList, type RGB } from './draw';
import { defaultSpec } from './defaultSpec';
import { Motion } from './motion';
import { PyRandom } from './pyrandom';
import { rasterise } from './raster';
import { BG, NO_FX, renderExpression } from './render';
import { frameTransform, serialize, toSvg, type SvgNode } from './svg';
import { EXPRESSIONS } from './spec';

const walk = (n: SvgNode, fn: (n: SvgNode) => void): void => {
  fn(n);
  n.children?.forEach((c) => walk(c, fn));
};
const find = (n: SvgNode, tag: SvgNode['tag']): SvgNode[] => {
  const out: SvgNode[] = [];
  walk(n, (x) => x.tag === tag && out.push(x));
  return out;
};

describe('draw list → SVG tree', () => {
  it('every expression, every frame of a sweep: finite numbers, balanced markup, unique ids', () => {
    const lists: DrawList[] = EXPRESSIONS.map((n) => renderExpression(defaultSpec[n], 0));
    const m = new Motion(defaultSpec.calm, 0, new PyRandom(5));
    EXPRESSIONS.forEach((name, i) => {
      m.setTarget(defaultSpec[name], i * 2);
      if (name === 'speaking') m.speak([0.2, 0.9, 0.5, 0.1], i * 2);
      for (let k = 0; k < 8; k++) {
        const t = i * 2 + k * 0.25;
        lists.push(renderExpression(m.pose(t), t, { level: m.level(t), spin: m.spin(t), fx: m.fx(t) }));
      }
    });
    for (const list of lists) {
      const tree = toSvg(list, { aa: true, pixels: 320 });
      const markup = serialize(tree);
      assert.ok(!/NaN|undefined|Infinity/.test(markup), markup.slice(0, 200));
      const opens = markup.match(/<[a-zA-Z]/g)!.length;
      const closes = (markup.match(/<\/[a-zA-Z]+>/g) ?? []).length + (markup.match(/\/>/g) ?? []).length;
      assert.equal(opens, closes);
      const ids: string[] = [];
      walk(tree, (n) => typeof n.props.id === 'string' && ids.push(n.props.id));
      assert.equal(new Set(ids).size, ids.length);
      for (const n of find(tree, 'g')) {
        const ref = n.props.mask;
        if (typeof ref === 'string') assert.ok(ids.includes(ref.slice(5, -1)), `mask ${ref} is defined`);
      }
    }
  });

  it('root: viewBox is the design canvas, width/height the requested pixels, crisp edges only when AA is off', () => {
    const list = renderExpression(defaultSpec.calm, 0);
    const on = toSvg(list, { aa: true, pixels: 320 });
    assert.equal(on.props.viewBox, '0 0 480 480');
    assert.equal(on.props.width, 320);
    assert.equal(on.props.shapeRendering, undefined);
    assert.equal(toSvg(list, { aa: false }).props.shapeRendering, 'crispEdges');
    assert.match(serialize(toSvg(list, { aa: false })), /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="480" height="480" viewBox="0 0 480 480" shape-rendering="crispEdges">/);
  });

  it('a glow is one hard-stop radial gradient: two stops per ring, offsets rising, alpha rising inwards', () => {
    const tree = toSvg(renderExpression(defaultSpec.calm, 0));
    const gradients = find(tree, 'radialGradient');
    assert.equal(gradients.length, 2, 'one per eye');
    for (const g of gradients) {
      const stops = g.children!;
      assert.equal(stops.length, 24);
      const offsets = stops.map((s) => Number(s.props.offset));
      assert.deepEqual([...offsets].sort((a, b) => a - b), offsets);
      assert.equal(offsets[0], 0);
      assert.equal(offsets[offsets.length - 1], 1);
      const alphas = stops.map((s) => Number(s.props.stopOpacity));
      assert.ok(alphas[0] > alphas[alphas.length - 1], 'inner ring is stronger than the outer');
    }
  });

  it('an eye is a masked layer: fills inside, erasers black in the mask', () => {
    const tree = toSvg(renderExpression(defaultSpec.joy, 0)); // joy has a lower lid: the eraser ellipse too
    const masks = find(tree, 'mask');
    assert.equal(masks.length, 2);
    for (const m of masks) {
      assert.equal(m.children![0].props.fill, '#ffffff');
      const erasers = m.children![1].children!;
      assert.ok(erasers.length >= 2);
      assert.ok(erasers.every((e) => e.props.fill === '#000000'));
    }
  });

  it('frame transform: identity has none; spin, scale, tilt and shift compose in the order render_to_size applies them', () => {
    const base: DrawList = { size: 480, bg: BG, ops: [], transform: IDENTITY };
    assert.equal(frameTransform(base), '');
    assert.equal(frameTransform({ ...base, transform: { ...IDENTITY, spin: 90 } }), 'rotate(90 227 203)');
    assert.equal(
      frameTransform({ ...base, transform: { spin: 45, scale: 1.05, tilt: -10, dx: 6, dy: -2 } }),
      'translate(246 238) rotate(-10) scale(1.05) translate(-240 -240) rotate(45 227 203)',
    );
  });

  it('rasterising the transform: spin turns clockwise, a positive fx.angle tilts counter-clockwise, scale is about the middle', () => {
    const dot = (x: number, y: number): DrawList['ops'] => [{ k: 'circle', cx: x, cy: y, r: 6, c: [255, 255, 255] as RGB }];
    const lit = (img: ReturnType<typeof rasterise>, x: number, y: number): boolean => img.data[(y * img.w + x) * 4] === 255;
    const spun = rasterise({ size: 480, bg: BG, ops: dot(327, 203), transform: { ...IDENTITY, spin: 90 } });
    assert.ok(lit(spun, 227, 303), 'a point right of the spin centre goes below it');
    const tilted = rasterise(renderExpression(defaultSpec.calm, 0)); // sanity: identity path draws
    assert.ok(tilted.data.length === 480 * 480 * 4);
    const up = rasterise({ size: 480, bg: BG, ops: dot(340, 240), transform: { ...IDENTITY, tilt: -90 } });
    assert.ok(lit(up, 240, 140), 'fx.angle +90 (counter-clockwise) lifts a point on the right');
    const big = rasterise({ size: 480, bg: BG, ops: dot(340, 240), transform: { ...IDENTITY, scale: 1.5 } });
    assert.ok(lit(big, 390, 240), 'scale 1.5 pushes it from 100 to 150 px off the middle');
    const shifted = rasterise(renderExpression(defaultSpec.calm, 0, { fx: { ...NO_FX, dx: 10 } }));
    assert.notDeepEqual(shifted.data, rasterise(renderExpression(defaultSpec.calm, 0)).data);
  });
});
