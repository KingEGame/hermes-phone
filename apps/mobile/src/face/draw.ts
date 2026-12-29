/**
 * The draw list (MP-N4): what one face frame is made of, with no framework in sight.
 *
 * `renderExpression()` returns a `DrawList`; a surface (react-native-svg in `FaceView`, the headless
 * rasteriser in the tests) paints it. Everything is in the 480 × 480 design space of the PC renderer,
 * filled and opaque except the glow, so the ops map one to one onto the `pygame.draw` calls of `render.py`.
 */

export type RGB = readonly [number, number, number];
export type Pt = readonly [number, number];

export type Op =
  /** Concentric discs, outer first, each REPLACING the pixels under it with (colour, alpha 0..255), the
   * whole stack then alpha-blended onto the canvas (render.py `_glow`). Rings are listed outer → inner. */
  | { k: 'glow'; cx: number; cy: number; c: RGB; rings: readonly { r: number; a: number }[] }
  | { k: 'circle'; cx: number; cy: number; r: number; c: RGB }
  /** The ellipse inscribed in the rect (pygame.draw.ellipse). */
  | { k: 'ellipse'; x: number; y: number; w: number; h: number; c: RGB }
  | { k: 'rect'; x: number; y: number; w: number; h: number; c: RGB; radius: number }
  | { k: 'poly'; pts: readonly Pt[]; c: RGB }
  /** A thick segment with butt ends (pygame.draw.line with width). */
  | { k: 'line'; a: Pt; b: Pt; w: number; c: RGB }
  /** An offscreen layer at (x, y): `fills` are drawn, then `erases` punch holes (alpha 0) through
   * everything the layer has, then the layer is composited. Coordinates inside are layer-local. */
  | { k: 'layer'; x: number; y: number; w: number; h: number; fills: readonly Op[]; erases: readonly Op[] };

/** How the drawn design canvas sits in the frame (render_to_size). Angles are clockwise on screen. */
export interface FrameTransform {
  /** Search spin about SPIN_CENTRE, applied first. */
  spin: number;
  /** Whole-face scale about the canvas centre (breathing, lean, pop). */
  scale: number;
  /** Whole-face tilt about the canvas centre. */
  tilt: number;
  /** Shift in design px. */
  dx: number;
  dy: number;
}

export interface DrawList {
  size: number;
  bg: RGB;
  ops: readonly Op[];
  transform: FrameTransform;
}

export const IDENTITY: FrameTransform = { spin: 0, scale: 1, tilt: 0, dx: 0, dy: 0 };

export function isIdentity(t: FrameTransform): boolean {
  return t.spin === 0 && t.scale === 1 && t.tilt === 0 && t.dx === 0 && t.dy === 0;
}
