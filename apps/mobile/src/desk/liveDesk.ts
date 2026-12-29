/**
 * The desk's live state (MP-N5): one `DeskScreen`, the node config the channel holds, the asks on screen and how
 * long the face has been speaking, fed by the node channel. Outside React, like `liveFace`, so the status loop can
 * read the desk's screen mode and brightness without a screen mounted.
 *
 * `evaluate()` is the only mutation the clock drives. `DeskMode` calls it once a second while it is on screen;
 * `current()` is null when no desk is running, and the status then reports the app's own screen mode as before.
 */
import { defaultNodeConfig } from '../node/configCache';
import { nodeEvents, type NotifyEvent } from '../node/events';
import type { NodeConfig } from '../node/protocol';
import { ambientLevel, type LightBucket } from '../node/sensors/light';
import { deskLevel, fpsCapForTemp, pixelDim, type DimReason } from './dim';
import { isQuietAt, minutesOfDay } from './schedule';
import { DeskScreen, type ScreenMode } from './screenMode';

export interface DeskView {
  mode: ScreenMode;
  /** The screen brightness the desk asks for, 0..1; 0 while the screen is off. */
  level: number;
  /** Why the level is what it is: `night`, `thermal`, or null (day). */
  reason: DimReason;
  /** Strength of the face's pixels now (idle and long speech are below 1). */
  pixel: number;
  /** Frame-rate cap from heat, or null. */
  fpsCap: number | null;
  quiet: boolean;
}

export interface DeskInput {
  /** Battery temperature in °C, or null when the platform has no reading. */
  tempC: number | null;
  /** The face's current expression (`liveFace().expression`). */
  expression: string;
}

export class LiveDesk {
  private config: NodeConfig = defaultNodeConfig();
  private readonly screen = new DeskScreen();
  /** Open asks → their expiry on this phone's clock. */
  private readonly asks = new Map<string, number>();
  private speakingSince: number | null = null;
  private view: DeskView | null = null;
  /** The room's light bucket from the phone's light sensor (MATE-A4), or null when that sensor is off. */
  private ambient: LightBucket | null = null;

  getConfig(): NodeConfig {
    return this.config;
  }

  setConfig(config: NodeConfig): void {
    this.config = config;
  }

  /** The light sensor's bucket (null = sensor off: the clock alone decides the level, as before). */
  setAmbient(bucket: LightBucket | null): void {
    this.ambient = bucket;
  }

  /** A touch, or an urgent tell: the screen is awake for a while. */
  wake(nowMs: number): void {
    this.screen.wake(nowMs);
  }

  /**
   * The node's presence camera gave a verdict (MP-N17): `false → true` wakes the screen (never in quiet hours).
   * Returns whether it did. `nowMs` is injectable for tests.
   */
  onPresence(present: boolean | null, nowMs: number = Date.now()): boolean {
    const quiet = isQuietAt(this.config.quiet_hours, minutesOfDay(nowMs));
    return this.screen.presence(present, nowMs, quiet);
  }

  /** The desk left the screen: no view, no status override. */
  stop(): void {
    this.view = null;
    this.speakingSince = null;
  }

  /** One pass of the clock: the mode, the level and the pixel dim for `nowMs`. */
  evaluate(nowMs: number, input: DeskInput): DeskView {
    const { desk, quiet_hours, charge, thermal } = this.config;
    const quiet = isQuietAt(quiet_hours, minutesOfDay(nowMs));
    if (input.expression === 'speaking') this.speakingSince ??= nowMs;
    else this.speakingSince = null;
    const speakingForS = this.speakingSince === null ? 0 : (nowMs - this.speakingSince) / 1000;
    let askOpen = false;
    for (const [id, expiresMs] of this.asks) {
      if (expiresMs <= nowMs) this.asks.delete(id);
      else askOpen = true;
    }
    const mode = this.screen.update({ nowMs, quiet, desk, expression: input.expression, askOpen });
    const lvl = deskLevel(desk, quiet, input.tempC, charge.warn_temp_c);
    this.view = {
      mode,
      level: mode === 'off' ? 0 : ambientLevel(lvl.level, desk.brightness_floor, this.ambient),
      reason: lvl.reason,
      pixel: pixelDim(input.expression, speakingForS),
      fpsCap: fpsCapForTemp(input.tempC, thermal.pause_heavy_above_c),
      quiet,
    };
    return this.view;
  }

  current(): DeskView | null {
    return this.view;
  }

  /** Notifications from the channel: asks keep the screen awake until answered or expired; urgent tells wake it. */
  onNotify(e: NotifyEvent, nowMs: number = Date.now()): void {
    if (e.type === 'ask') {
      this.asks.set(e.questionId, e.localExpiresMs);
      this.screen.wake(nowMs);
    } else if (e.type === 'ask_close') {
      this.asks.delete(e.questionId);
    } else if (e.type === 'tell' && e.urgent) {
      this.screen.wake(nowMs);
    }
  }
}

export const liveDesk = new LiveDesk();

nodeEvents.config.on((e) => liveDesk.setConfig(e.config));
nodeEvents.notify.on((e) => liveDesk.onNotify(e));
