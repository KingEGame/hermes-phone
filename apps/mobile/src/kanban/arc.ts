/**
 * The running card's «machine activity» — pure logic, ported from the desktop plugin's `ui.tsx`
 * (`arcState`, `RunClock`, `useTicking`) and `kanban.css` (`.kanban-arc`).
 *
 * Desktop paints a conic-gradient highlight that travels the card's border. React Native has no
 * conic gradients, so the phone strokes the rounded border with dashes of decreasing opacity that
 * all end at the same moving head (a comet). Everything that can be decided without a screen lives
 * here and is unit-tested: which state a card is in, how long it has been running (against the PC's
 * clock, not the phone's), and the dash geometry of the ring.
 */
import type { KanbanTask } from '../bridge/types';

export type ArcState = 'queued' | 'running' | 'stale';

/** No heartbeat for more than this many seconds = the worker may be dead (desktop: 120). */
export const STALE_HEARTBEAT_SECONDS = 120;

/** One lap of the highlight, in ms: brisk while running, a slow amber crawl when stale. */
export const ARC_PERIOD_MS = 2200;
export const ARC_STALE_PERIOD_MS = 6000;

/** The stale ring is amber whatever the column's tone is (desktop `.kanban-arc--stale`). */
export const STALE_TONE = '#fbbf24';

type ArcTask = Pick<KanbanTask, 'status' | 'assignee' | 'last_heartbeat_at'>;

/**
 * The card's machine-activity state. Only the working states animate the ring: `running` = brisk
 * sweep, `stale` = amber crawl. `queued` (triage / review / ready with someone to pick it up) is the
 * footer's named-agent chip — motion means work.
 *
 * `nowSec` is the PC's clock in epoch seconds (see {@link clockSkew}): comparing a PC timestamp to the
 * phone's own clock would paint a card stale on a phone that is two minutes fast.
 */
export function arcState(task: ArcTask, fallbackAssignee: string, nowSec: number): ArcState | null {
  if (task.status === 'running') {
    const beat = task.last_heartbeat_at;
    // A missing heartbeat is NOT stale: older workers never wrote one, and the desktop agrees.
    const stale = beat ? nowSec - beat > STALE_HEARTBEAT_SECONDS : false;
    return stale ? 'stale' : 'running';
  }
  const queued =
    task.status === 'triage' ||
    task.status === 'review' ||
    (task.status === 'ready' && Boolean(task.assignee || fallbackAssignee));
  return queued ? 'queued' : null;
}

/**
 * Offset (ms) to add to the phone's `Date.now()` to read the PC's clock. A page carries `now` (epoch
 * seconds at answer time); a bridge too old to send it gives 0 — the phone's own clock is the best
 * guess left. The correction is taken once per fetch and held until the next one, so the clock keeps
 * ticking between polls without trusting the phone's time-of-day.
 */
export function clockSkew(pcNowSec: number | null | undefined, phoneNowMs: number): number {
  if (typeof pcNowSec !== 'number' || !Number.isFinite(pcNowSec) || pcNowSec <= 0) return 0;
  return pcNowSec * 1000 - phoneNowMs;
}

/** The PC's «now» in epoch seconds, from the phone's clock and the held skew. */
export function pcNowSeconds(phoneNowMs: number, skewMs: number): number {
  return (phoneNowMs + skewMs) / 1000;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Coarsest elapsed bucket, floored (desktop `coarseElapsed`): «42s», «3m», «5h», «2d». */
export function coarseElapsed(deltaMs: number): { unit: 'd' | 'h' | 'm' | 's'; value: number } {
  const ms = Math.max(0, Number.isFinite(deltaMs) ? deltaMs : 0);
  if (ms >= DAY) return { unit: 'd', value: Math.floor(ms / DAY) };
  if (ms >= HOUR) return { unit: 'h', value: Math.floor(ms / HOUR) };
  if (ms >= MINUTE) return { unit: 'm', value: Math.floor(ms / MINUTE) };
  return { unit: 's', value: Math.floor(ms / SECOND) };
}

/** «34s» since `startSec` (epoch seconds); null when the card has no start to count from. */
export function elapsedLabel(startSec: number | null | undefined, nowSec: number): string | null {
  if (!startSec) return null;
  const { unit, value } = coarseElapsed((nowSec - startSec) * 1000);
  return `${value}${unit}`;
}

/**
 * Where the run clock counts from. A retried card's `started_at` is its FIRST-ever start, so the
 * current run's own start wins; a bridge without it falls back to `started_at`.
 */
export function runStart(task: Pick<KanbanTask, 'current_run_started_at' | 'started_at'>): number | null {
  return task.current_run_started_at ?? task.started_at ?? null;
}

/** «работает · 34s», or null when there is nothing to count. */
export function runClockLabel(
  task: Pick<KanbanTask, 'current_run_started_at' | 'started_at'>,
  nowSec: number,
  workingWord: string,
): string | null {
  const elapsed = elapsedLabel(runStart(task), nowSec);
  return elapsed ? `${workingWord} · ${elapsed}` : null;
}

// ── ring geometry ────────────────────────────────────────────────────────────

/** Length of a rounded rectangle's outline; the corner radius is clamped to what fits. */
export function ringPerimeter(width: number, height: number, radius: number): number {
  const w = Math.max(0, width);
  const h = Math.max(0, height);
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  return 2 * (w - 2 * r) + 2 * (h - 2 * r) + 2 * Math.PI * r;
}

export interface ArcLayer {
  /** `strokeDasharray`: one lit dash, then the rest of the lap dark — the pattern period is the perimeter. */
  dash: [number, number];
  opacity: number;
  /**
   * Where this layer's dash STARTS relative to the comet's head, in px (the layer is `behind` long).
   * `strokeDashoffset` for a head at distance `s` along the outline is `behind - s`, so every layer
   * ends exactly at the head and only the length of the tail differs.
   */
  behind: number;
}

/**
 * The comet: three dashes that share one head. The longest is faint, the shortest solid — a lit
 * span of about 30 % of the border, the way the desktop's 110° conic highlight reads on a card.
 */
export function arcLayers(perimeter: number): ArcLayer[] {
  const p = Math.max(1, perimeter);
  const spec: [number, number][] = [
    [0.3, 0.16],
    [0.2, 0.4],
    [0.1, 1],
  ];
  return spec.map(([fraction, opacity]) => {
    const len = Math.min(p - 1, Math.max(1, p * fraction));
    return { dash: [len, p - len], opacity, behind: len };
  });
}

/** `strokeDashoffset` of a layer when the head is `head` px along the outline (wraps every lap). */
export function arcOffset(layer: ArcLayer, head: number, perimeter: number): number {
  const p = Math.max(1, perimeter);
  const h = ((head % p) + p) % p;
  return layer.behind - h;
}
