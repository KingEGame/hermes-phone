/**
 * Desk schedule (MP-N5 step 2): when the screen is dark and how bright it may be.
 *
 * Pure. The quiet window is the one the PC sends as `quiet_hours` (`HH:MM-HH:MM`, may wrap midnight, same rule as
 * the engine). The levels come from `desk` in the node config (spec §3.4). Brightness here is the **level** the
 * screen should have, 0..1; the drawing side turns it into a window brightness or a dim overlay (`dim.ts`).
 */
import { inQuietHours } from '../node/configCache';
import type { NodeConfig } from '../node/protocol';

/** Day level [proposal]: the config has no day key. The floor and the night maximum bound it from below and above. */
export const DAY_BRIGHTNESS = 0.6;

export type DeskConfig = NodeConfig['desk'];

/** Minutes since local midnight for a wall-clock instant. */
export function minutesOfDay(nowMs: number): number {
  const d = new Date(nowMs);
  return d.getHours() * 60 + d.getMinutes();
}

/** True inside `quiet_hours` at `minutes` past local midnight. An empty or bad string is never quiet. */
export function isQuietAt(quietHours: string, minutes: number): boolean {
  return inQuietHours(quietHours, minutes);
}

/**
 * The scheduled level before thermal dimming: the night maximum in quiet hours, the day level otherwise, then
 * clamped into [brightness_floor, 1]. The floor always wins over the night maximum, so a bad pair in the config
 * can never make the screen darker than the floor the owner asked for.
 */
export function scheduledLevel(desk: DeskConfig, quiet: boolean): number {
  const wanted = quiet ? desk.brightness_night_max : DAY_BRIGHTNESS;
  return clamp01(Math.max(wanted, desk.brightness_floor));
}

export function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}
