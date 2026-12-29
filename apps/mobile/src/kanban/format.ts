/**
 * Pure display helpers for the task board — unit-tested, no React.
 *
 * Nothing here invents state: statuses are the dispatcher's own words, `updated_at` is a stamp the
 * PC computed, and a card with a status this app has never heard of still lands in a column of its
 * own instead of disappearing from the board.
 */
import type { KanbanTask } from '../bridge/types';
import { relativeTime } from '../bridge/format';

/** Column order the PC uses (work first, finished last; archived is off the board). */
export const STATUS_ORDER = ['triage', 'todo', 'ready', 'running', 'review', 'blocked', 'scheduled', 'done'] as const;

export type KanbanTone = 'running' | 'blocked' | 'attention' | 'done' | 'neutral';

export interface KanbanColumn {
  status: string;
  label: string;
  tasks: KanbanTask[];
  /** Count from the PC's whole board, so a filtered page still shows the real column size. */
  total: number;
}

export function statusLabel(status: string): string {
  const key = (status ?? '').trim().toLowerCase();
  switch (key) {
    case 'triage':
      return 'Triage';
    case 'todo':
      return 'To do';
    case 'ready':
      return 'Ready';
    case 'running':
      return 'Running';
    case 'review':
      return 'Review';
    case 'blocked':
      return 'Blocked';
    case 'scheduled':
      return 'Scheduled';
    case 'done':
      return 'Done';
    case 'archived':
      return 'Archived';
    default:
      return key ? key.charAt(0).toUpperCase() + key.slice(1) : 'Unknown';
  }
}

/** Badge colour family per status — one glance tells work, a stop, a decision, or history. */
export function statusTone(status: string): KanbanTone {
  switch ((status ?? '').trim().toLowerCase()) {
    case 'running':
      return 'running';
    case 'blocked':
      return 'blocked';
    case 'review':
    case 'scheduled':
      return 'attention';
    case 'done':
      return 'done';
    default:
      return 'neutral';
  }
}

/**
 * Cards grouped into columns. A status the app has not seen gets its own column at the end — cards
 * are never dropped from the board just because this build is older than the PC.
 */
export function groupByStatus(
  tasks: KanbanTask[],
  columns: readonly string[] = STATUS_ORDER,
  counts: Record<string, number> = {},
): KanbanColumn[] {
  const buckets = new Map<string, KanbanTask[]>();
  for (const status of columns) buckets.set(status, []);
  for (const task of tasks) {
    const key = (task.status ?? '').trim().toLowerCase() || 'unknown';
    const bucket = buckets.get(key);
    if (bucket) bucket.push(task);
    else buckets.set(key, [...(buckets.get(key) ?? []), task]);
  }
  return [...buckets.entries()].map(([status, group]) => ({
    status,
    label: statusLabel(status),
    tasks: group,
    total: counts[status] ?? group.length,
  }));
}

/** Priority is the dispatcher's tiebreaker, not a user-facing score: 0/absent shows nothing. */
export function priorityLabel(priority: number | null | undefined): string | null {
  const value = Number(priority ?? 0);
  return Number.isFinite(value) && value > 0 ? `P${value}` : null;
}

export type PriorityTone = 'high' | 'medium' | 'low';

/**
 * How loud a priority badge is. Thresholds follow the dispatcher's own use of the field (a card
 * ranked 90+ is pulled before everything else; 50 is the ordinary "next" slot); 0 means unranked.
 */
export function priorityTone(priority: number | null | undefined): PriorityTone | null {
  const value = Number(priority ?? 0);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value >= 90) return 'high';
  if (value >= 50) return 'medium';
  return 'low';
}

/** "3 comments", or null when the card has no thread yet. */
export function commentsLabel(count: number | null | undefined): string | null {
  const raw = Number(count ?? 0);
  const n = Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
  return n ? `${n} ${n === 1 ? 'comment' : 'comments'}` : null;
}

/** "just now" / "3h ago" / "" — the PC's stamp turned into a distance, never a recomputed time. */
export function updatedLabel(iso: string | null | undefined, now = Date.now()): string {
  const rel = relativeTime(iso, now);
  if (!rel) return '';
  return rel === 'now' ? 'just now' : `${rel} ago`;
}

/** "1 parent · 2 subtasks", or null when the card stands alone. */
export function linksLabel(task: Pick<KanbanTask, 'parent_count' | 'child_count'>): string | null {
  const parents = Math.max(0, task.parent_count ?? 0);
  const children = Math.max(0, task.child_count ?? 0);
  const parts: string[] = [];
  if (parents) parts.push(`${parents} ${parents === 1 ? 'parent' : 'parents'}`);
  if (children) parts.push(`${children} ${children === 1 ? 'subtask' : 'subtasks'}`);
  return parts.length ? parts.join(' · ') : null;
}

/** Cards on the board, archived excluded — what the switcher/total line should count. */
export function totalCards(counts: Record<string, number>): number {
  return Object.entries(counts).reduce((sum, [status, n]) => (status === 'archived' ? sum : sum + (n || 0)), 0);
}
