/**
 * The desk screen's state (MP-N5 step 3): face, dark or off, and what wakes it. Pure, clock-injected through the
 * `nowMs` of each call.
 *
 *  - `face`  the face at its presentation level: the day, nobody away;
 *  - `dark`  the face at the dark presentation: quiet hours, or the PC says away but not for long enough to switch off;
 *  - `off`   black: quiet hours with `screen_off_in_quiet_hours`, or away for `screen_off_when_away_s`.
 *
 * Wake (back to `face`): a touch (for TOUCH_WAKE_MS), or any ask on screen that is still open. An ask is a
 * question from the PC, urgent or not; an urgent tell is treated as a touch by the caller. Since MP-N17 also: the
 * presence camera seeing someone sit down (`presence()`), outside quiet hours.
 */
import type { DeskConfig } from './schedule';

export type ScreenMode = 'face' | 'dark' | 'off';

/** How long a touch keeps the screen awake [proposal]. */
export const TOUCH_WAKE_MS = 60_000;
/** Expressions that mean "the PC says the owner is away" (spec §3.4 / MP-N5 step 3). */
export const AWAY_EXPRESSIONS: readonly string[] = ['away', 'sleep'];

export interface ScreenInput {
  nowMs: number;
  quiet: boolean;
  desk: Pick<DeskConfig, 'screen_off_when_away_s' | 'screen_off_in_quiet_hours'>;
  expression: string;
  /** An ask from the PC is on screen and not yet answered or expired. */
  askOpen: boolean;
}

export class DeskScreen {
  private mode: ScreenMode = 'face';
  private wakeUntil = -Infinity;
  /** When the current run of away/sleep began, or null. */
  private awaySince: number | null = null;
  /** The last known (non-null) label of the node's presence camera. */
  private lastPresent: boolean | null = null;

  get current(): ScreenMode {
    return this.mode;
  }

  /** A touch on the screen (or an urgent tell): awake for TOUCH_WAKE_MS. */
  wake(nowMs: number): void {
    this.wakeUntil = nowMs + TOUCH_WAKE_MS;
  }

  /**
   * The presence camera's verdict (MP-N17, voice spec §5.6). A change `present: false → true` (someone sat down) wakes
   * the screen from `dark` / `off`, the same wake as a touch — locally, so it does not wait for the PC. Quiet hours are
   * the one exception: the room stays dark at night. An unknown label (`null`: the camera was busy, a dark frame) is not
   * a change and is not remembered, so `false → unknown → true` still counts; the very first label of a session does not
   * wake anything (there is nothing it changed from). Returns whether the screen was woken.
   */
  presence(present: boolean | null, nowMs: number, quiet: boolean): boolean {
    if (present === null) return false;
    const sat = this.lastPresent === false && present;
    this.lastPresent = present;
    if (!sat || quiet) return false;
    this.wake(nowMs);
    return true;
  }

  /** Re-evaluate with the latest inputs and return the mode. Call it on every tick. */
  update(i: ScreenInput): ScreenMode {
    if (AWAY_EXPRESSIONS.includes(i.expression)) {
      if (this.awaySince === null) this.awaySince = i.nowMs;
    } else {
      this.awaySince = null;
    }
    const awake = i.askOpen || i.nowMs < this.wakeUntil;
    this.mode = awake ? 'face' : this.asleepMode(i);
    return this.mode;
  }

  private asleepMode(i: ScreenInput): ScreenMode {
    const awayS = i.desk.screen_off_when_away_s;
    const awayLong = this.awaySince !== null && awayS > 0 && i.nowMs - this.awaySince >= awayS * 1000;
    if (awayLong) return 'off';
    if (i.quiet && i.desk.screen_off_in_quiet_hours) return 'off';
    if (i.quiet || this.awaySince !== null) return 'dark';
    return 'face';
  }
}
