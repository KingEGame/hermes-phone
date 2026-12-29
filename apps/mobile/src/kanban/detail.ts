/**
 * The card detail's logic, ported from the desktop's `drawer.tsx` and kept apart from React so it is
 * unit-tested (`detail.test.ts`): the activity feed's prose, the tab set, diagnostics tones and
 * actions, the meta rows, run durations. Times are epoch SECONDS on the PC's clock.
 */
import type { KanbanDiagnostic, KanbanEvent, KanbanRunRow, KanbanTask, KanbanTaskDetail } from '../bridge/types';
import { coarseElapsed } from './arc';
import { columnLabel, ru, type KanbanText } from './i18n';

// ── time ─────────────────────────────────────────────────────────────────────

/** «только что» / «3 мин назад» / «5 ч назад» / «2 дн назад»; null without a stamp. */
export function agoRu(seconds: number | null | undefined, nowSec: number): string | null {
  if (!seconds) return null;
  const { unit, value } = coarseElapsed((nowSec - seconds) * 1000);
  if (unit === 's') return value < 45 ? 'только что' : '1 мин назад';
  return `${value} ${unit === 'm' ? 'мин' : unit === 'h' ? 'ч' : 'дн'} назад`;
}

/** «42s», «3m» — how long a run took; null while it is still going or when the stamps are unusable. */
export function durationLabel(start: number | null | undefined, end: number | null | undefined): string | null {
  if (!start || !end || end < start) return null;
  const { unit, value } = coarseElapsed((end - start) * 1000);
  return `${value}${unit}`;
}

// ── activity feed ────────────────────────────────────────────────────────────

export interface EventLine {
  label: string;
  detail?: string;
}

function payloadOf(event: KanbanEvent): { p: Record<string, unknown>; raw?: string } {
  const payload = event.payload;
  if (typeof payload === 'string' && payload) {
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (parsed && typeof parsed === 'object') return { p: parsed as Record<string, unknown> };
    } catch {
      return { p: {}, raw: payload };
    }
    return { p: {}, raw: payload };
  }
  if (payload && typeof payload === 'object') return { p: payload as Record<string, unknown> };
  return { p: {} };
}

/**
 * One `task_events` row as an operator-readable line (desktop `eventText`): known kinds become prose
 * with the payload folded in; an unknown kind keeps its name plus a compact `key=value` detail so a
 * new backend event still says something.
 */
export function eventLine(event: KanbanEvent, k: KanbanText = ru): EventLine {
  const { p, raw } = payloadOf(event);
  if (raw !== undefined) return { label: event.kind.replace(/_/g, ' '), detail: raw };
  const str = (key: string): string | null => {
    const value = p[key];
    return typeof value === 'string' && value ? value : null;
  };
  const col = (key: string): string | null => {
    const value = str(key);
    return value ? columnLabel(value, k) : null;
  };
  switch (event.kind) {
    case 'created':
      return { label: k.evtCreated(col('status') ?? '', str('assignee') ?? '') };
    case 'status': {
      const reason = str('reason');
      return {
        label: k.evtMovedTo(col('status') ?? '?'),
        detail: reason === 'parent_reopened' ? k.evtParentReopened(str('parent') ?? '') : (reason ?? undefined),
      };
    }
    case 'assigned': {
      const assignee = str('assignee');
      return { label: assignee ? k.evtAssignedTo(assignee) : k.evtUnassigned };
    }
    case 'commented':
      return { label: k.evtCommentBy(str('author') ?? k.someone) };
    case 'claimed':
      return { label: str('source_status') === 'review' ? k.evtClaimedReview : k.evtClaimedWorker };
    case 'spawned':
      return { label: k.evtWorkerStarted, detail: p.pid != null ? `pid ${String(p.pid)}` : undefined };
    case 'completed':
      return { label: k.evtCompleted };
    case 'blocked':
      return { label: k.evtBlocked, detail: str('reason') ?? undefined };
    case 'unblocked':
      return { label: k.evtUnblocked(col('status') ?? '') };
    case 'reclaimed':
      return { label: k.evtReclaimed, detail: str('reason') ?? undefined };
    case 'specified':
      return { label: k.evtSpecified };
    case 'promoted':
      return { label: k.evtPromoted };
    case 'scheduled':
      return { label: k.evtScheduled, detail: str('reason') ?? undefined };
    case 'archived':
      return { label: k.evtArchived };
    case 'reprioritized':
      return { label: k.evtReprioritized(String(p.priority ?? '?')) };
    default: {
      const detail = Object.entries(p)
        .filter(([, value]) => value != null && typeof value !== 'object')
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(' ');
      return { label: event.kind.replace(/_/g, ' '), detail: detail || undefined };
    }
  }
}

// ── feed tabs ────────────────────────────────────────────────────────────────

export type FeedTab = 'comments' | 'activity' | 'runs' | 'log';

export interface FeedTabSpec {
  id: FeedTab;
  label: string;
}

/**
 * Comments always; Activity / Runs / Log only when there is something in them (desktop: «the control
 * hides itself when only comments exist — nothing to switch to»).
 */
export function feedTabs(
  detail: Pick<KanbanTaskDetail, 'comments' | 'events' | 'runs'>,
  hasLog: boolean,
  k: KanbanText = ru,
): FeedTabSpec[] {
  const events = detail.events?.length ?? 0;
  const runs = detail.runs?.length ?? 0;
  const tabs: FeedTabSpec[] = [{ id: 'comments', label: k.comments(detail.comments.length) }];
  if (events > 0) tabs.push({ id: 'activity', label: k.activity(events) });
  if (runs > 0) tabs.push({ id: 'runs', label: k.runs(runs) });
  if (hasLog) tabs.push({ id: 'log', label: k.workerLog });
  return tabs;
}

/** The tab to show: the chosen one while it still exists, else comments. */
export function activeTab(chosen: FeedTab, tabs: readonly FeedTabSpec[]): FeedTab {
  return tabs.some((t) => t.id === chosen) ? chosen : 'comments';
}

/** Newest first reads better on a phone than the bridge's oldest-first order. */
export function newestFirst<T>(items: readonly T[] | undefined): T[] {
  return items ? [...items].reverse() : [];
}

export const FAILED_OUTCOMES = ['crashed', 'failed', 'timed_out', 'gave_up'] as const;

export function runFailed(run: Pick<KanbanRunRow, 'outcome' | 'status'>): boolean {
  return (FAILED_OUTCOMES as readonly string[]).includes(run.outcome ?? run.status);
}

// ── summaries ────────────────────────────────────────────────────────────────

/**
 * `latest_summary` is the newest non-null run summary; a reclaim writes an administrative note into
 * that slot. Hide those (Runs still shows them).
 */
export function isAdminSummary(summary: string): boolean {
  return /^status changed to \w+ \(dashboard\/direct\)$/.test(summary);
}

/** The «Последняя сводка» text, or null when there is nothing worth a section. */
export function summaryToShow(task: Pick<KanbanTask, 'latest_summary'>): string | null {
  const text = task.latest_summary?.trim();
  return text && !isAdminSummary(text) ? text : null;
}

// ── diagnostics ──────────────────────────────────────────────────────────────

const SEVERITY_TONE: Record<string, string> = { critical: '#f87171', error: '#f87171', warning: '#fbbf24' };

/** Desktop `SEVERITY_TONE`: critical/error red, warning amber (unknown severities read as a warning). */
export function severityTone(severity: string | null | undefined): string {
  return SEVERITY_TONE[severity ?? ''] ?? SEVERITY_TONE.warning;
}

export function diagnosticTitle(diag: Pick<KanbanDiagnostic, 'title' | 'count'>): string {
  return `${diag.title}${diag.count && diag.count > 1 ? ` ×${diag.count}` : ''}`;
}

export type DiagnosticStep =
  | { kind: 'unblock'; label: string; suggested: boolean }
  | { kind: 'copy'; label: string; suggested: boolean; command: string };

/**
 * The diagnostics' recovery steps this phone can run. `unblock` is a status move to ready; a
 * `cli_hint` is a command to copy and run on the PC. `reclaim` is NOT offered: the bridge has no
 * route that releases a worker without a note (the composer's «Перезапуск с заметкой» does), and
 * `reassign` is the Assignee control on the desktop — also not on the phone.
 */
export function diagnosticSteps(diag: Pick<KanbanDiagnostic, 'actions'>): DiagnosticStep[] {
  const out: DiagnosticStep[] = [];
  for (const action of diag.actions ?? []) {
    const suggested = Boolean(action.suggested);
    if (action.kind === 'unblock') out.push({ kind: 'unblock', label: action.label || ru.unblockAction, suggested });
    else if (action.kind === 'cli_hint') {
      const command = String(action.payload?.command ?? action.label ?? '').trim();
      if (command) out.push({ kind: 'copy', label: action.label || command, suggested, command });
    }
  }
  return out;
}

/** A ready card with nobody to run it — the desktop's amber «will never run» callout. */
export function readyUnassigned(task: Pick<KanbanTask, 'status' | 'assignee'>, fallbackAssignee = ''): boolean {
  return task.status === 'ready' && !task.assignee && !fallbackAssignee;
}

// ── meta rows ────────────────────────────────────────────────────────────────

export interface MetaRow {
  key: string;
  label: string;
  value: string;
  /** Muted when there is nothing to show («без исполнителя»). */
  muted?: boolean;
  mono?: boolean;
  /** Red, like the desktop's block kind. */
  danger?: boolean;
  /** The row's value can be copied (a path). */
  copy?: boolean;
  /** Extra small badge before the value (workspace kind when it says more than «a directory»). */
  badge?: string;
  hint?: string;
}

/**
 * The desktop sidebar's property rows, in its order, each only when it has something to say. The
 * assignee row is always there (a card nobody owns is a fact). Links, attachments and the model
 * override editors are not rows: they are chips and sections, or desktop-only.
 */
export function metaRows(
  detail: Pick<KanbanTaskDetail, 'task'>,
  nowSec: number,
  k: KanbanText = ru,
): MetaRow[] {
  const t = detail.task;
  const rows: MetaRow[] = [];
  rows.push(
    t.assignee
      ? { key: 'assignee', label: k.assignee, value: t.assignee }
      : { key: 'assignee', label: k.assignee, value: k.unassigned, muted: true },
  );
  if (typeof t.priority === 'number') rows.push({ key: 'priority', label: k.metaPriority, value: String(t.priority) });
  if (t.tenant) rows.push({ key: 'tenant', label: k.metaTenant, value: t.tenant });
  if (t.status === 'blocked' && t.block_kind) {
    rows.push({ key: 'block', label: k.blockReason, value: t.block_kind, danger: true, hint: k.blockKindTip(t.block_kind) });
  }
  if (typeof t.block_recurrences === 'number' && t.block_recurrences > 0) {
    rows.push({ key: 'recurrences', label: k.blockRecurrences, value: `×${t.block_recurrences}` });
  }
  if (typeof t.consecutive_failures === 'number' && t.consecutive_failures > 0) {
    rows.push({ key: 'failures', label: k.consecutiveFailures, value: String(t.consecutive_failures) });
  }
  if (t.last_failure_error) {
    rows.push({ key: 'failure', label: k.lastFailureError, value: t.last_failure_error, mono: true });
  }
  if (t.workspace_path) {
    const kind = t.workspace_kind && t.workspace_kind !== 'dir' ? t.workspace_kind : undefined;
    rows.push({ key: 'workspace', label: k.workspace, value: t.workspace_path, mono: true, copy: true, badge: kind });
  }
  const model = [t.model_override, t.reasoning_effort].filter(Boolean).join(' · ');
  if (model) rows.push({ key: 'model', label: k.model, value: model });
  if (t.created_by) rows.push({ key: 'created_by', label: k.metaCreatedBy, value: t.created_by });
  const created = agoRu(t.created_at_ts, nowSec);
  if (created) rows.push({ key: 'created', label: k.metaCreated, value: created });
  if (t.status === 'running' && t.worker_pid) rows.push({ key: 'pid', label: k.metaWorkerPid, value: String(t.worker_pid) });
  return rows;
}

// ── links ────────────────────────────────────────────────────────────────────

export interface LinkChip {
  id: string;
  label: string;
}

/**
 * «Ждёт» (parents) and «Блокирует» (children) as chips labelled with the linked card's title;
 * `link_tasks` carries the titles, and a card the bridge did not resolve falls back to the short id.
 */
export function linkChips(
  detail: Pick<KanbanTaskDetail, 'links' | 'link_tasks' | 'parents' | 'children'>,
  shortIdOf: (id: string) => string,
): { parents: LinkChip[]; children: LinkChip[] } {
  const titles = new Map<string, string>();
  for (const ref of [...(detail.link_tasks ?? []), ...detail.parents, ...detail.children]) {
    if (ref.title) titles.set(ref.id, ref.title);
  }
  const ids = (side: 'parents' | 'children'): string[] => {
    const linked = detail.links?.[side];
    if (linked && linked.length) return linked;
    return detail[side].map((ref) => ref.id);
  };
  const chip = (id: string): LinkChip => ({ id, label: titles.get(id) || shortIdOf(id) });
  return { parents: ids('parents').map(chip), children: ids('children').map(chip) };
}

/** `1.2 KB` — attachment sizes. */
export function sizeLabel(bytes: number | null | undefined): string {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} КБ`;
  return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
}
