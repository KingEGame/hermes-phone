/**
 * Desk layout (MP-N8), pure: where the face and its caption go on a screen of a given size.
 *
 * The phone stands sideways on the desk, so the normal case is landscape: the face is a square centred on the screen,
 * its side is the screen height minus the caption strip, the caption sits under it. Portrait gets the same rule (the
 * limit is then the width). The burn-in drift (MP-N5) moves the whole block by up to `driftPx` on each axis, so the
 * block is sized with that margin on every side and never leaves the screen.
 *
 * The background colour is the face's own (`BG`): the area around the square and the square itself are one colour.
 */
import { BG } from '../face/render';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DeskLayoutInput {
  width: number;
  height: number;
  /** Height of the caption strip (`CAPTION_H`); only used when `caption` is on. */
  captionH: number;
  caption: boolean;
  /** Burn-in drift amplitude in dp (`desk.drift_px`). */
  driftPx: number;
}

export interface DeskLayout {
  /** The square the face is drawn in. */
  face: Rect;
  /** The caption strip under the face (as wide as the face); null when the caption is off. */
  caption: Rect | null;
  /** Side of the face square. */
  size: number;
  landscape: boolean;
}

const num = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

export function deskLayout(input: DeskLayoutInput): DeskLayout {
  const width = num(input.width);
  const height = num(input.height);
  const drift = num(input.driftPx);
  const captionH = input.caption ? num(input.captionH) : 0;

  const size = Math.max(0, Math.floor(Math.min(width - 2 * drift, height - captionH - 2 * drift)));
  // The face + caption block is centred in both directions; the face is the upper part of it.
  const blockH = size + captionH;
  const x = (width - size) / 2;
  const y = (height - blockH) / 2;
  return {
    face: { x, y, w: size, h: size },
    caption: input.caption ? { x, y: y + size, w: size, h: captionH } : null,
    size,
    landscape: width > height,
  };
}

/** `rgb(r, g, b)` of the face background: the desk root and stage use it so the face square has no visible edge. */
export const DESK_BG = `rgb(${BG[0]}, ${BG[1]}, ${BG[2]})`;
