/**
 * Dimming curve (MP-N5 steps 2, 3, 6): how bright the desk screen is, and how much of the face is drawn at full
 * strength. Pure; the numbers marked [proposal] are not in the spec and are the first values to tune on the device.
 *
 * Two independent knobs, multiplied:
 *  - the **level** (`deskLevel`): the screen brightness the schedule and the heat ask for. It goes to the window
 *    brightness when the native side can set it, and to the overlay otherwise;
 *  - the **pixel dim** (`pixelDim`): idle states drawn dimmer, and the speaking face limited in time. This is what
 *    burn-in cares about, so it always goes through the overlay.
 */
import { IDLE_EXPRESSIONS } from '../face/controller';
import { clamp01, scheduledLevel, type DeskConfig } from './schedule';

/** Idle states (calm, away, sleep) are drawn at this fraction of full strength [proposal]. */
export const IDLE_PIXEL = 0.6;
/** Continuous `speaking` longer than this is drawn at SPEAK_CAPPED_PIXEL [proposal]: the white mouth is limited in time. */
export const SPEAK_WHITE_MAX_S = 60;
export const SPEAK_CAPPED_PIXEL = 0.75;
/** Above `charge.warn_temp_c` the level is multiplied by this, never below the floor [proposal]. */
export const THERMAL_LEVEL_FACTOR = 0.5;
/** Above `thermal.pause_heavy_above_c` the face is drawn at this many frames per second (spec §6, MP-N5 step 6). */
export const PAUSE_HEAVY_FPS = 12;

/** Strength of the face's pixels for this expression: 1 = as drawn; idle and long speech are dimmer. */
export function pixelDim(expression: string, speakingForS: number): number {
  let dim = (IDLE_EXPRESSIONS as readonly string[]).includes(expression) ? IDLE_PIXEL : 1;
  if (expression === 'speaking' && speakingForS > SPEAK_WHITE_MAX_S) dim = Math.min(dim, SPEAK_CAPPED_PIXEL);
  return dim;
}

export type DimReason = 'night' | 'thermal' | null;

export interface DeskLevel {
  /** Screen brightness the desk asks for, 0..1 (never below the floor unless the level is 0 by design). */
  level: number;
  reason: DimReason;
}

/**
 * The screen level: the schedule's level (night maximum in quiet hours, day otherwise), and below the floor
 * never. Above `warnTempC` (the phone's battery temperature) it is multiplied down, clamped at the floor, and the
 * reason is `thermal`. `tempC` null (no reading) means no thermal dimming.
 */
export function deskLevel(desk: DeskConfig, quiet: boolean, tempC: number | null, warnTempC: number): DeskLevel {
  const base = scheduledLevel(desk, quiet);
  if (tempC !== null && Number.isFinite(tempC) && tempC > warnTempC) {
    return { level: clamp01(Math.max(base * THERMAL_LEVEL_FACTOR, desk.brightness_floor)), reason: 'thermal' };
  }
  return { level: base, reason: quiet ? 'night' : null };
}

/** Frame cap from heat: 12 fps above `pauseHeavyAboveC`, no cap otherwise (the face's own thermal cap still applies). */
export function fpsCapForTemp(tempC: number | null, pauseHeavyAboveC: number): number | null {
  if (tempC === null || !Number.isFinite(tempC)) return null;
  return tempC > pauseHeavyAboveC ? PAUSE_HEAVY_FPS : null;
}

/**
 * Opacity of the black overlay on top of the face. `hardwareLevel` true means the window brightness already
 * carries the level, so the overlay only applies the pixel dim; false means the overlay carries both.
 */
export function overlayAlpha(pixel: number, level: number, hardwareLevel: boolean): number {
  const drawn = clamp01(pixel) * (hardwareLevel ? 1 : clamp01(level));
  return 1 - drawn;
}
