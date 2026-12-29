/**
 * What the PC may be told about the owner's phone sensors, and how often (MATE-A4). Pure.
 *
 * Three things live here, none of which can see content:
 *  - `NotifTally`: native tells it «a notification from <app label> with an opaque key appeared / went away»; it keeps
 *    ONLY key → app label and answers with a total and the busiest apps. There is no input here that carries a title or
 *    a text, so nothing of the kind can leak out of it.
 *  - `usageStats`: native's usage numbers, clamped to what the wire accepts.
 *  - `buildSensorsPayload` / `SensorsThrottle`: the frame — only the parts that are allowed to be reported right now,
 *    shrunk to fit the live-frame byte limit, sent on a change but not faster than every MIN_GAP_MS, and repeated
 *    every HEARTBEAT_MS so the PC's «last seen» does not go stale.
 */
import { LIVE_PAYLOAD_MAX, SENSOR_APP_LABEL_MAX, SENSOR_NOTIF_APPS_MAX, utf8Size, type SensorsPayload } from '../protocol';
import type { LightBucket } from './light';
import type { MotionState } from './motion';

/** At most this many live notifications are remembered (an app that spams cannot grow the map without bound). */
export const TALLY_MAX = 500;
export const MIN_GAP_MS = 5_000;
export const HEARTBEAT_MS = 60_000;

/**
 * An app's display label as it goes on the wire. The gateway accepts only a name — Unicode letters, digits, `_`, `.`, `-`
 * and space, 1..24 code points (Mate `SENSOR_APP_LABEL_RE`) — so every other character (control characters, quotes, colon,
 * brackets, emoji, an ellipsis) becomes a space, spaces collapse and are trimmed, and a long label is cut at 24 code points
 * (no ellipsis: `…` is not a name character and the gateway would refuse the whole frame).
 */
export function cleanAppLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const flat = raw.replace(/[^\p{L}\p{N}_.\- ]+/gu, ' ').replace(/ {2,}/g, ' ').trim();
  // Cut by code point (the gateway counts code points, and a surrogate pair is never split).
  return [...flat].slice(0, SENSOR_APP_LABEL_MAX).join('').trimEnd();
}

export type NotifInput =
  | { type: 'snapshot'; items: Array<{ key: string; app: string }> }
  | { type: 'posted'; key: string; app: string }
  | { type: 'removed'; key: string };

export interface NotifSummary {
  total: number;
  apps: Array<{ app: string; n: number }>;
}

export class NotifTally {
  /** key → app label. Insertion order = age (a re-post keeps its place). */
  private readonly live = new Map<string, string>();

  apply(e: NotifInput): void {
    if (e.type === 'snapshot') {
      this.live.clear();
      for (const it of Array.isArray(e.items) ? e.items : []) this.add(it?.key, it?.app);
    } else if (e.type === 'posted') this.add(e.key, e.app);
    else if (e.type === 'removed' && typeof e.key === 'string') this.live.delete(e.key);
  }

  private add(key: unknown, app: unknown): void {
    if (typeof key !== 'string' || !key || key.length > 512) return;
    const label = cleanAppLabel(app);
    if (!label) return;
    this.live.set(key, label);
    while (this.live.size > TALLY_MAX) this.live.delete(this.live.keys().next().value as string);
  }

  size(): number {
    return this.live.size;
  }

  clear(): void {
    this.live.clear();
  }

  /** The total and the busiest apps (by count, then by name), at most `SENSOR_NOTIF_APPS_MAX`. */
  summary(): NotifSummary {
    const counts = new Map<string, number>();
    for (const app of this.live.values()) counts.set(app, (counts.get(app) ?? 0) + 1);
    const apps = [...counts.entries()]
      .map(([app, n]) => ({ app, n }))
      .sort((a, b) => b.n - a.n || a.app.localeCompare(b.app))
      .slice(0, SENSOR_NOTIF_APPS_MAX);
    return { total: this.live.size, apps };
  }
}

export interface UsageStatsIn {
  windowMin: number;
  screenOnMin: number;
  switches: number;
  longestFocusMin: number;
}

export type UsagePayload = NonNullable<SensorsPayload['usage']>;

const clampInt = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(v)));

/** Native's numbers → the wire's, or null when they do not make sense (a bad number is not guessed at). */
export function usageStats(s: UsageStatsIn | null | undefined): UsagePayload | null {
  if (!s) return null;
  const all = [s.windowMin, s.screenOnMin, s.switches, s.longestFocusMin];
  if (!all.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) return null;
  const window_min = clampInt(s.windowMin, 1, 180);
  return {
    window_min,
    screen_on_min: clampInt(s.screenOnMin, 0, window_min),
    switches: clampInt(s.switches, 0, 9999),
    longest_focus_min: clampInt(s.longestFocusMin, 0, window_min),
  };
}

/** What the reporter may say right now: a part that is not allowed (or has no reading) is `null` and never appears. */
export interface SensorParts {
  motion: MotionState | null;
  light: { bucket: LightBucket; lux: number } | null;
  notif: NotifSummary | null;
  usage: UsagePayload | null;
}

export const EMPTY_PARTS: SensorParts = { motion: null, light: null, notif: null, usage: null };

export const hasParts = (p: SensorParts): boolean => p.motion !== null || p.light !== null || p.notif !== null || p.usage !== null;

/**
 * The payload for these parts, or null when there is nothing to say. If it is over the live-frame limit the app list is
 * shortened (the total stays), then dropped; the other parts are numbers and always fit.
 */
export function buildSensorsPayload(p: SensorParts): SensorsPayload | null {
  if (!hasParts(p)) return null;
  const out: SensorsPayload = {};
  if (p.motion !== null) out.motion = { state: p.motion };
  if (p.light !== null) out.light = { bucket: p.light.bucket, lux: Math.min(200_000, Math.max(0, Math.round(p.light.lux))) };
  if (p.usage !== null) out.usage = { ...p.usage };
  if (p.notif !== null) {
    const apps = p.notif.apps.slice(0, SENSOR_NOTIF_APPS_MAX).map((a) => ({ app: cleanAppLabel(a.app), n: Math.min(9999, Math.max(1, Math.round(a.n))) })).filter((a) => a.app);
    const total = Math.min(9999, Math.max(0, Math.round(p.notif.total)));
    // The gateway refuses a total below the sum of the apps' counts: keep the total, drop the smallest apps (the tail) until it holds.
    while (apps.length > 0 && apps.reduce((sum, a) => sum + a.n, 0) > total) apps.pop();
    out.notif = { total, apps };
    while (utf8Size(JSON.stringify(out)) > LIVE_PAYLOAD_MAX && out.notif.apps.length > 0) out.notif.apps.pop();
  }
  return out;
}

/** Same reading? (the throttle sends on a change; a re-sent frame carries nothing new) */
export const samePayload = (a: SensorsPayload | null, b: SensorsPayload | null): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * When a frame may go out: a changed payload no sooner than `MIN_GAP_MS` after the last one, an unchanged one every
 * `HEARTBEAT_MS`, never an empty one. `forget()` after a link change so the first frame of a new session goes out.
 */
export class SensorsThrottle {
  private last: SensorsPayload | null = null;
  private lastAt = -Infinity;

  due(next: SensorsPayload | null, nowMs: number): boolean {
    if (next === null) return false;
    const gap = nowMs - this.lastAt;
    if (!samePayload(next, this.last)) return gap >= MIN_GAP_MS;
    return gap >= HEARTBEAT_MS;
  }

  sent(payload: SensorsPayload, nowMs: number): void {
    this.last = payload;
    this.lastAt = nowMs;
  }

  forget(): void {
    this.last = null;
    this.lastAt = -Infinity;
  }
}
