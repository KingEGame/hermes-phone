/**
 * Board presentation logic ported from the desktop plugin (`types.ts` COLUMN_META, `ui.tsx`
 * LOCKED_COLUMNS / Avatar / shortId, `board.tsx` Card footer, lane collapse and «lanes by profile»).
 * Pure and React-free so every rule is unit-tested; the components only paint what these return.
 */
import type { KanbanTask } from '../bridge/types';
import { arcState, type ArcState } from './arc';

// ── columns ──────────────────────────────────────────────────────────────────

/**
 * Column tones from the desktop's COLUMN_META. The neutral columns (triage/todo/done/archived) use
 * theme text colours there, so they take the phone's own `neutral` value instead of a fixed hex.
 */
const FIXED_TONES: Record<string, string> = {
  scheduled: '#a78bfa',
  ready: '#60a5fa',
  running: '#34d399',
  blocked: '#f87171',
  review: '#fbbf24',
};

export function columnTone(name: string, neutral: string): string {
  return FIXED_TONES[name] ?? neutral;
}

/** System-owned targets: a card can leave these, never be put into them (desktop LOCKED_COLUMNS). */
export const LOCKED_COLUMNS = ['review', 'running', 'scheduled'] as const;

export function isLockedTarget(name: string): boolean {
  return (LOCKED_COLUMNS as readonly string[]).includes(name);
}

/** `t_485dee13` → `485dee`. */
export function shortId(id: string | null | undefined): string {
  return (id ?? '').replace(/^t_/, '').slice(0, 6);
}

/**
 * Columns to draw, in the PC's order. The archive is off the board (desktop hides it unless the
 * filter asks), and a status the PC added that this build does not know still gets its column.
 */
export function boardColumnNames(pcColumns: readonly string[] | undefined, fallback: readonly string[]): string[] {
  const base = pcColumns && pcColumns.length ? pcColumns : fallback;
  return base.filter((name) => name !== 'archived');
}

// ── collapse (empty lane → rail) ─────────────────────────────────────────────

/** An empty column folds into a rail — but only once the board has work, so a fresh board shows its shape. */
export function autoCollapsed(columnCount: number, boardHasWork: boolean): boolean {
  return boardHasWork && columnCount === 0;
}

export type CollapseOverrides = Record<string, boolean>;

export function isCollapsed(name: string, columnCount: number, boardHasWork: boolean, overrides: CollapseOverrides): boolean {
  return overrides[name] ?? autoCollapsed(columnCount, boardHasWork);
}

/** Tap on a rail / chevron: flip the column; an override equal to the automatic state is dropped. */
export function toggleCollapse(
  overrides: CollapseOverrides,
  name: string,
  columnCount: number,
  boardHasWork: boolean,
): CollapseOverrides {
  const auto = autoCollapsed(columnCount, boardHasWork);
  const next = !(overrides[name] ?? auto);
  const out = { ...overrides };
  if (next === auto) delete out[name];
  else out[name] = next;
  return out;
}

/** `name:empty|full` per column — the signature whose change retires a stale override. */
export function lanePhase(columns: { name: string; count: number }[]): string {
  return columns.map((c) => `${c.name}:${c.count === 0 ? 'empty' : 'full'}`).join('|');
}

/**
 * An override only lives for the column's current empty/non-empty phase: when the last card leaves
 * (or the first arrives) the override is dropped and the automatic rule takes over again, so a drained
 * column folds even if it was expanded long ago. Returns the same object when nothing changed.
 */
export function reconcileOverrides(
  previousPhase: string | null,
  phase: string,
  overrides: CollapseOverrides,
): CollapseOverrides {
  if (previousPhase === null || previousPhase === phase) return overrides;
  const before = new Map(previousPhase.split('|').map((e) => e.split(':') as [string, string]));
  let out = overrides;
  for (const entry of phase.split('|')) {
    const [name, p] = entry.split(':');
    const was = before.get(name);
    if (was !== undefined && was !== p && name in out) {
      if (out === overrides) out = { ...overrides };
      delete out[name];
    }
  }
  return out;
}

export const RAIL_WIDTH = 36;
export const COLUMN_GAP = 8;

/** Width of an expanded column: most of the screen, so the next column peeks in. */
export function columnWidth(screenWidth: number): number {
  return Math.max(240, Math.min(360, Math.round(screenWidth * 0.85)));
}

/**
 * Scroll offsets that snap the strip to the left edge of each column. Columns are of mixed width
 * (rails are narrow), so `snapToInterval` cannot do it.
 */
export function snapOffsets(collapsed: boolean[], expandedWidth: number, gap = COLUMN_GAP): number[] {
  const offsets: number[] = [];
  let x = 0;
  for (const isRail of collapsed) {
    offsets.push(x);
    x += (isRail ? RAIL_WIDTH : expandedWidth) + gap;
  }
  return offsets;
}

// ── lanes by profile ─────────────────────────────────────────────────────────

export const UNASSIGNED_LANE = 'unassigned';

/**
 * «Lanes by profile»: the Running column sub-grouped by assignee so a fleet's in-flight work reads
 * per worker. null = flat (off, another column, or nothing in it).
 */
export function runningLanes(
  columnName: string,
  tasks: KanbanTask[],
  enabled: boolean,
): [string, KanbanTask[]][] | null {
  if (!enabled || columnName !== 'running' || tasks.length === 0) return null;
  const groups = new Map<string, KanbanTask[]>();
  for (const task of tasks) {
    const key = task.assignee || UNASSIGNED_LANE;
    groups.set(key, [...(groups.get(key) ?? []), task]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

// ── identity ─────────────────────────────────────────────────────────────────

function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  return hash;
}

const PROFILE_SATURATION = 68;
const PROFILE_LIGHTNESS = 58;

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const sat = s / 100;
  const lig = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sat * Math.min(lig, 1 - lig);
  const f = (n: number) => lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

export interface ProfileColor {
  hue: number;
  /** Glyph colour, `#rrggbb`. */
  fg: string;
  /** Soft tag fill: the same colour at 22 % (desktop `profileColorSoft(color, 22)`). */
  soft: string;
}

/**
 * Same deterministic hue as the desktop's `profileColor`: a profile reads the same colour on both.
 * The default/empty profile has none (rendered neutral).
 */
export function profileColor(name: string | null | undefined): ProfileColor | null {
  const key = (name ?? '').trim();
  if (!key || key === 'default') return null;
  const hue = hashString(key) % 360;
  const [r, g, b] = hslToRgb(hue, PROFILE_SATURATION, PROFILE_LIGHTNESS);
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  return { hue, fg: `#${hex(r)}${hex(g)}${hex(b)}`, soft: `rgba(${r}, ${g}, ${b}, 0.22)` };
}

/** `mate-dev` → `MD`, `planner` → `P`. */
export function initials(name: string): string {
  const parts = name
    .trim()
    .split(/[\s_\-./]+/)
    .filter(Boolean);
  return `${parts[0]?.[0] ?? '?'}${parts[1]?.[0] ?? ''}`.toUpperCase();
}

// ── card text ────────────────────────────────────────────────────────────────

/** The card's second line: the newest worker summary, else the (≤200-char) body — one flat paragraph. */
export function cardSummary(task: Pick<KanbanTask, 'latest_summary' | 'body'>): string {
  const raw = task.latest_summary || task.body || '';
  return raw.replace(/\s+/g, ' ').trim();
}

// ── card footer ──────────────────────────────────────────────────────────────

/** Compact «age» of a card — «3m», «5h», «2d» — from an epoch-seconds stamp. */
export function agoLabel(seconds: number | null | undefined, nowSec: number): string | null {
  if (!seconds) return null;
  const delta = Math.max(0, (nowSec - seconds) * 1000);
  const mins = Math.floor(delta / 60_000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export interface FooterContext {
  /** The PC's clock, epoch seconds. */
  nowSec: number;
  /** `kanban.default_assignee` when known — the phone has no orchestration endpoint, so usually ''. */
  fallbackAssignee?: string;
  /** The profile that specs triage cards, when known. */
  orchestrator?: string;
}

export interface CardFooterModel {
  arc: ArcState | null;
  /** Queued card: the agent on the hook, shown as a named chip in the column tone. */
  attached: string | null;
  /** True when `attached` was inferred (auto-assign / orchestrator) rather than named on the card. */
  attachedInferred: boolean;
  /** Plain avatar for an assigned card that is not showing the queued chip. */
  avatar: string | null;
  clock: boolean;
  noHeartbeat: boolean;
  blockKind: string | null;
  wontRun: boolean;
  priority: number | null;
  progress: { done: number; total: number } | null;
  comments: number;
  links: number;
  warnings: number;
  created: string | null;
  shortId: string;
}

/** Everything the card footer shows, decided exactly as the desktop's `CardFooter` does. */
export function footerModel(task: KanbanTask, ctx: FooterContext): CardFooterModel {
  const fallback = ctx.fallbackAssignee ?? '';
  const arc = arcState(task, fallback, ctx.nowSec);
  const unassignedReady = task.status === 'ready' && !task.assignee;
  // The agent on the hook for a queued card: the explicit assignee, else the auto-default (ready),
  // else the specifier that rewrites triage cards.
  const attached =
    task.assignee || (task.status === 'ready' ? fallback : task.status === 'triage' ? (ctx.orchestrator ?? '') : '');
  const chip = arc === 'queued' && Boolean(attached);
  const links = task.link_counts ? task.link_counts.parents + task.link_counts.children : 0;
  const progress = task.progress && task.progress.total > 0 ? task.progress : null;
  const created = task.created_at_ts && !task.assignee && !unassignedReady ? agoLabel(task.created_at_ts, ctx.nowSec) : null;
  return {
    arc,
    attached: chip ? attached : null,
    attachedInferred: chip && !task.assignee,
    avatar: !chip && task.assignee ? task.assignee : null,
    clock: arc === 'running',
    noHeartbeat: arc === 'stale',
    blockKind: task.status === 'blocked' && task.block_kind ? task.block_kind : null,
    wontRun: unassignedReady && !fallback,
    priority: typeof task.priority === 'number' && task.priority > 0 ? task.priority : null,
    progress,
    comments: task.comment_count > 0 ? task.comment_count : 0,
    links,
    warnings: task.warnings && task.warnings.count > 0 ? task.warnings.count : 0,
    created,
    shortId: shortId(task.id),
  };
}

/** The desktop's hover tooltips, as the lines a long-press on the card shows. */
export function cardHints(
  task: KanbanTask,
  footer: CardFooterModel,
  k: {
    arcRunning: string;
    arcStale: string;
    reviewChecking: string;
    wontRunTip: string;
    attachedTip: (n: string) => string;
    orchestratorTip: (n: string) => string;
    autoAssignTip: (n: string) => string;
    blockKindTip: (kind: string) => string;
  },
): string[] {
  const out: string[] = [];
  if (footer.arc === 'running') out.push(k.arcRunning);
  if (footer.arc === 'stale') out.push(k.arcStale);
  if (footer.attached) {
    out.push(
      task.status === 'review'
        ? k.reviewChecking
        : task.assignee
          ? k.attachedTip(footer.attached)
          : task.status === 'triage'
            ? k.orchestratorTip(footer.attached)
            : k.autoAssignTip(footer.attached),
    );
  }
  if (footer.blockKind) out.push(k.blockKindTip(footer.blockKind));
  if (footer.wontRun) out.push(k.wontRunTip);
  return out;
}
