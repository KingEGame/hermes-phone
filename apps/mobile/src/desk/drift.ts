/**
 * Whole-face drift (MP-N5 step 3, research §3.3): the face moves by `drift_px` every `drift_period_s`, so no pixel
 * stays lit in one place. Pure: the position is a function of elapsed seconds, so a fake clock drives it in tests.
 *
 * The positions are the eight points of a square ring (the face's corners and edges around its centre). Every
 * axis stays within ±drift_px, so the face never leaves the screen margin the layout leaves for it.
 */
export const DRIFT_RING: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
];

export interface DriftOffset {
  dx: number;
  dy: number;
}

/** Which drift position is current: a new one every `periodS` seconds, counted from `elapsedS` = 0. Period ≤ 0 never moves. */
export function driftStep(elapsedS: number, periodS: number): number {
  if (!(periodS > 0) || !Number.isFinite(elapsedS) || elapsedS < 0) return 0;
  return Math.floor(elapsedS / periodS);
}

/** Offset in px for a step. `driftPx` ≤ 0 means no drift. */
export function driftOffset(step: number, driftPx: number): DriftOffset {
  if (!(driftPx > 0)) return { dx: 0, dy: 0 };
  const i = ((Math.floor(step) % DRIFT_RING.length) + DRIFT_RING.length) % DRIFT_RING.length;
  const [ux, uy] = DRIFT_RING[i]!;
  return { dx: ux * driftPx, dy: uy * driftPx };
}
