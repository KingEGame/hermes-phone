/**
 * The accelerometer's brain (MATE-A4): one-second windows from native → «лежит / в руках / движется» and «взял в руки».
 * Pure. Native sends `meanDev` / `peakDev`: the mean / max of |‖a‖ − g| in m/s² over the window; the thresholds are here
 * (the first numbers to tune on the Pixel 7 — marked [proposal]).
 *
 *   still   a phone on a desk: the deviation is sensor noise (< STILL_MEAN)
 *   held    in a hand: a steady small tremor (STILL_MEAN … MOVING_MEAN)
 *   moving  carried, shaken, in a pocket on a walk (≥ MOVING_MEAN)
 *
 * A label changes only after ENTER_WINDOWS agreeing windows (going back to still: LEAVE_WINDOWS), so one bump on the
 * desk does not flicker it. A pickup is the one exception: a still phone (STILL_BEFORE windows of still) whose next
 * window has a peak of PICKUP_PEAK or more; it is reported at once, at most once per PICKUP_GAP_MS.
 */

export type MotionState = 'still' | 'held' | 'moving';

export interface MotionWindow {
  meanDev: number;
  peakDev: number;
  n: number;
}

/** m/s² [proposal]. */
export const STILL_MEAN = 0.12;
export const MOVING_MEAN = 0.9;
export const PICKUP_PEAK = 2.5;
/** Windows (seconds) [proposal]. */
export const ENTER_WINDOWS = 2;
export const LEAVE_WINDOWS = 3;
export const STILL_BEFORE = 3;
export const PICKUP_GAP_MS = 10_000;
/** Native sends a window only when it had samples; this long without one the state is unknown again. */
export const STALE_MS = 5_000;

export const classifyWindow = (w: MotionWindow): MotionState => (w.meanDev < STILL_MEAN ? 'still' : w.meanDev < MOVING_MEAN ? 'held' : 'moving');

/** A window that cannot be real (NaN, negative, absurd) is ignored. */
export const validWindow = (w: MotionWindow): boolean =>
  Number.isFinite(w.meanDev) && Number.isFinite(w.peakDev) && w.meanDev >= 0 && w.peakDev >= w.meanDev && w.peakDev < 400 && w.n >= 1;

export interface MotionUpdate {
  state: MotionState;
  /** The label changed on this window. */
  changed: boolean;
  /** The phone was picked up on this window (rate-limited). */
  pickedUp: boolean;
}

export class MotionTracker {
  private cur: MotionState | null = null;
  private candidate: MotionState | null = null;
  private candidateRun = 0;
  private stillRun = 0;
  private lastPickupMs = -Infinity;
  private lastAtMs: number | null = null;

  /** The label now, or null before the first window / after a silence (`STALE_MS`). */
  state(nowMs: number): MotionState | null {
    if (this.lastAtMs === null || nowMs - this.lastAtMs > STALE_MS) return null;
    return this.cur;
  }

  push(w: MotionWindow, nowMs: number): MotionUpdate | null {
    if (!validWindow(w)) return null;
    const seen = classifyWindow(w);
    const wasStill = this.stillRun >= STILL_BEFORE;
    this.stillRun = seen === 'still' ? this.stillRun + 1 : 0;
    this.lastAtMs = nowMs;

    let pickedUp = false;
    if (wasStill && seen !== 'still' && w.peakDev >= PICKUP_PEAK && nowMs - this.lastPickupMs >= PICKUP_GAP_MS) {
      pickedUp = true;
      this.lastPickupMs = nowMs;
    }

    const before = this.cur;
    if (this.cur === null) {
      // The first window is taken as it is: there is nothing to flicker from.
      this.cur = seen;
      this.candidate = null;
      this.candidateRun = 0;
    } else if (seen === this.cur) {
      this.candidate = null;
      this.candidateRun = 0;
    } else {
      this.candidateRun = this.candidate === seen ? this.candidateRun + 1 : 1;
      this.candidate = seen;
      const need = seen === 'still' ? LEAVE_WINDOWS : ENTER_WINDOWS;
      // A pickup is a state change by itself: «held» at once, not two seconds later.
      if (this.candidateRun >= need || (pickedUp && seen !== 'still')) {
        this.cur = seen;
        this.candidate = null;
        this.candidateRun = 0;
      }
    }
    return { state: this.cur, changed: this.cur !== before, pickedUp };
  }

  reset(): void {
    this.cur = null;
    this.candidate = null;
    this.candidateRun = 0;
    this.stillRun = 0;
    this.lastAtMs = null;
    // `lastPickupMs` is kept: switching the sensor off and on again is not a way around the rate limit.
  }
}

export const MOTION_TEXT: Record<MotionState, string> = { still: 'лежит', held: 'в руках', moving: 'движется' };
