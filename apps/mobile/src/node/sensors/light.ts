/**
 * The light sensor's brain (MATE-A4): lux → four buckets with hysteresis, and what the desk does with them.
 * Pure; the thresholds are [proposal] numbers to tune on the Pixel 7.
 *
 *   dark    < 5 lx      a room at night
 *   dim     5 … 60      a lamp in another corner, dusk
 *   normal  60 … 1000   an office, a bright room
 *   bright  ≥ 1000      daylight at a window
 */

export type LightBucket = 'dark' | 'dim' | 'normal' | 'bright';
export const LIGHT_BUCKETS: readonly LightBucket[] = ['dark', 'dim', 'normal', 'bright'];

/** Upper edge of each bucket but the last, lux. */
export const EDGES: readonly [number, number, number] = [5, 60, 1000];
/** A reading must cross an edge by this share to change the bucket (stops flicker around an edge). */
export const HYSTERESIS = 0.25;
/** A median of this many one-second windows is what is classified (a hand passing over the sensor is not «dark»). */
export const MEDIAN_OF = 5;
export const STALE_MS = 5_000;

const validLux = (lux: number): boolean => Number.isFinite(lux) && lux >= 0 && lux < 200_000;

/** The bucket for `lux`, given the previous one (null = no history, the plain edges apply). */
export function bucketFor(lux: number, prev: LightBucket | null): LightBucket {
  const plain = (): LightBucket => (lux < EDGES[0] ? 'dark' : lux < EDGES[1] ? 'dim' : lux < EDGES[2] ? 'normal' : 'bright');
  if (prev === null) return plain();
  const i = LIGHT_BUCKETS.indexOf(prev);
  const lo = i === 0 ? -Infinity : EDGES[i - 1]! * (1 - HYSTERESIS); // fall below this to go down
  const hi = i === 3 ? Infinity : EDGES[i]! * (1 + HYSTERESIS); // rise above this to go up
  return lux >= lo && lux < hi ? prev : plain();
}

export class LightTracker {
  private recent: number[] = [];
  private cur: LightBucket | null = null;
  private lastAtMs: number | null = null;

  push(lux: number, nowMs: number): { bucket: LightBucket; lux: number; changed: boolean } | null {
    if (!validLux(lux)) return null;
    this.recent.push(lux);
    if (this.recent.length > MEDIAN_OF) this.recent.shift();
    this.lastAtMs = nowMs;
    const sorted = [...this.recent].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    const before = this.cur;
    this.cur = bucketFor(median, this.cur);
    return { bucket: this.cur, lux: Math.round(median), changed: this.cur !== before };
  }

  /** The bucket now, or null before the first reading / after a silence. */
  bucket(nowMs: number): { bucket: LightBucket; lux: number } | null {
    if (this.cur === null || this.lastAtMs === null || nowMs - this.lastAtMs > STALE_MS) return null;
    const sorted = [...this.recent].sort((a, b) => a - b);
    return { bucket: this.cur, lux: Math.round(sorted[Math.floor(sorted.length / 2)]!) };
  }

  reset(): void {
    this.recent = [];
    this.cur = null;
    this.lastAtMs = null;
  }
}

export const LIGHT_TEXT: Record<LightBucket, string> = { dark: 'темно', dim: 'сумерки', normal: 'светло', bright: 'очень светло' };

/** How much of the desk's own level is kept in a room this dark: the face is not a lamp. */
const AMBIENT_FACTOR: Record<LightBucket, number> = { dark: 0.5, dim: 0.8, normal: 1, bright: 1 };

/**
 * The desk screen's level with the room's light laid over it: never brighter than the schedule asks, never below the
 * floor. `bucket` null (sensor off / no reading) leaves the level as the clock made it.
 */
export function ambientLevel(level: number, floor: number, bucket: LightBucket | null): number {
  if (bucket === null || level <= 0) return level;
  const dimmed = level * AMBIENT_FACTOR[bucket];
  return Math.min(level, Math.max(dimmed, Math.min(floor, level)));
}
