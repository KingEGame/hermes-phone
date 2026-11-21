/**
 * Draw list → SVG element tree (MP-N4). This is the one place that knows SVG: `FaceView` maps the tree
 * onto react-native-svg components, the parity tests serialise the SAME tree to markup and rasterise it
 * with resvg, so the test exercises exactly what ships. Pure, no React.
 *
 * Props use react-native-svg's camelCase names; `serialize` turns them into attribute names.
 */
import type { DrawList, Op, RGB } from './draw';
import { isIdentity } from './draw';
import { SPIN_CENTRE } from './glyphs';

export interface SvgNode {
  tag: 'svg' | 'g' | 'defs' | 'rect' | 'circle' | 'ellipse' | 'polygon' | 'line' | 'radialGradient' | 'stop' | 'mask';
  props: Record<string, string | number>;
  children?: SvgNode[];
}

const hex = (c: RGB): string => '#' + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
/** Numbers as short as is safe: 3 decimals is a thousandth of a design pixel. */
const n = (v: number): number => Math.round(v * 1000) / 1000 || 0;
const pts = (list: readonly (readonly [number, number])[]): string => list.map(([x, y]) => `${n(x)},${n(y)}`).join(' ');

class Ids {
  private i = 0;
  next(prefix: string): string {
    return `${prefix}${this.i++}`;
  }
}

/** One op as a node. `erase` paints it black for a mask (an erased pixel is where the mask is black). */
function opNode(op: Op, ids: Ids, defs: SvgNode[], erase: boolean): SvgNode {
  const fill = (c: RGB): string => (erase ? '#000000' : hex(c));
  switch (op.k) {
    case 'circle':
      return { tag: 'circle', props: { cx: n(op.cx), cy: n(op.cy), r: n(op.r), fill: fill(op.c) } };
    case 'ellipse':
      return { tag: 'ellipse', props: { cx: n(op.x + op.w / 2), cy: n(op.y + op.h / 2), rx: n(op.w / 2), ry: n(op.h / 2), fill: fill(op.c) } };
    case 'rect': {
      const props: Record<string, string | number> = { x: n(op.x), y: n(op.y), width: n(op.w), height: n(op.h), fill: fill(op.c) };
      if (op.radius > 0) props.rx = n(Math.min(op.radius, op.w / 2, op.h / 2));
      return { tag: 'rect', props };
    }
    case 'poly':
      return { tag: 'polygon', props: { points: pts(op.pts), fill: fill(op.c) } };
    case 'line':
      return { tag: 'line', props: { x1: n(op.a[0]), y1: n(op.a[1]), x2: n(op.b[0]), y2: n(op.b[1]), stroke: fill(op.c), strokeWidth: n(op.w) } };
    case 'glow': {
      // Rings, outer first, each replacing the ones under it: from the middle out, the innermost ring's alpha
      // holds to its radius, then the next ring's. One radial gradient with hard stops draws the whole stack.
      const id = ids.next('glow');
      const outer = op.rings[0]?.r ?? 1;
      const stops: SvgNode[] = [];
      let from = 0;
      for (let i = op.rings.length - 1; i >= 0; i--) {
        const ring = op.rings[i];
        const to = ring.r / outer;
        const stopProps = { stopColor: hex(op.c), stopOpacity: n(ring.a / 255) };
        stops.push({ tag: 'stop', props: { offset: n(from), ...stopProps } }, { tag: 'stop', props: { offset: n(to), ...stopProps } });
        from = to;
      }
      defs.push({ tag: 'radialGradient', props: { id, cx: n(op.cx), cy: n(op.cy), r: n(outer), gradientUnits: 'userSpaceOnUse' }, children: stops });
      return { tag: 'circle', props: { cx: n(op.cx), cy: n(op.cy), r: n(outer), fill: `url(#${id})` } };
    }
    case 'layer': {
      // Fills, then holes punched through them: a mask that is white everywhere and black where erased.
      const id = ids.next('layer');
      const shift = `translate(${n(op.x)} ${n(op.y)})`;
      defs.push({
        tag: 'mask',
        props: { id, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 480, height: 480 },
        children: [
          { tag: 'rect', props: { x: 0, y: 0, width: 480, height: 480, fill: '#ffffff' } },
          { tag: 'g', props: { transform: shift }, children: op.erases.map((e) => opNode(e, ids, defs, true)) },
        ],
      });
      return {
        tag: 'g',
        props: { mask: `url(#${id})` },
        children: [{ tag: 'g', props: { transform: shift }, children: op.fills.map((f) => opNode(f, ids, defs, false)) }],
      };
    }
  }
}

/** The SVG transform string of the frame: spin about SPIN_CENTRE, then scale/tilt about the middle, then shift. */
export function frameTransform(list: DrawList): string {
  const { spin, scale, tilt, dx, dy } = list.transform;
  const mid = list.size / 2;
  const parts: string[] = [];
  if (scale !== 1 || tilt !== 0 || dx !== 0 || dy !== 0) {
    parts.push(`translate(${n(mid + dx)} ${n(mid + dy)})`);
    if (tilt !== 0) parts.push(`rotate(${n(tilt)})`);
    if (scale !== 1) parts.push(`scale(${n(scale)})`);
    parts.push(`translate(${-mid} ${-mid})`);
  }
  if (spin !== 0) parts.push(`rotate(${n(spin)} ${SPIN_CENTRE[0]} ${SPIN_CENTRE[1]})`);
  return parts.join(' ');
}

/**
 * The whole frame as an element tree. `aa: false` asks for crisp edges (the parity tests; the PC's pygame draws
 * without anti-aliasing), `aa: true` is the screen. `pixels` is the side of the output in px.
 */
export function toSvg(list: DrawList, opts: { aa?: boolean; pixels?: number } = {}): SvgNode {
  const ids = new Ids();
  const defs: SvgNode[] = [];
  const body = list.ops.map((op) => opNode(op, ids, defs, false));
  const transform = isIdentity(list.transform) ? '' : frameTransform(list);
  const size = list.size;
  const px = opts.pixels ?? size;
  const props: Record<string, string | number> = { width: px, height: px, viewBox: `0 0 ${size} ${size}` };
  if (opts.aa === false) props.shapeRendering = 'crispEdges';
  const group: SvgNode = { tag: 'g', props: transform ? { transform } : {}, children: body };
  return {
    tag: 'svg',
    props,
    children: [
      ...(defs.length ? [{ tag: 'defs' as const, props: {}, children: defs }] : []),
      { tag: 'rect', props: { x: 0, y: 0, width: size, height: size, fill: hex(list.bg) } },
      group,
    ],
  };
}

const CAMEL_ATTRS = new Set(['viewBox', 'gradientUnits', 'maskUnits']);
const kebab = (key: string): string => (CAMEL_ATTRS.has(key) ? key : key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()));

/** Markup for headless rendering (resvg) and for eyeballing. */
export function serialize(node: SvgNode): string {
  const attrs = Object.entries(node.props)
    .map(([k, v]) => ` ${kebab(k)}="${String(v)}"`)
    .join('');
  const root = node.tag === 'svg' ? ' xmlns="http://www.w3.org/2000/svg"' : '';
  const tag = node.tag === 'radialGradient' ? 'radialGradient' : node.tag;
  if (!node.children?.length) return `<${tag}${root}${attrs}/>`;
  return `<${tag}${root}${attrs}>${node.children.map(serialize).join('')}</${tag}>`;
}
