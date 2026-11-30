/**
 * What the phone may do to a card, decided without a screen — unit-tested in `actions.test.ts`.
 *
 * The PC is the only writer of `kanban.db`: every action here becomes a `hermes kanban …` call on the
 * PC (see `server/phone_bridge/kanban_actions.py`), and the CLI owns the workflow rules. This module
 * mirrors the bridge's own tables so the app never offers a move the bridge will refuse, validates
 * what a form may send, and turns an answer — `ok:false` with the CLI's own words, or a 409 — into
 * one sentence for the screen.
 */
import { isBridgeError } from '../bridge/client';
import type { KanbanActionResponse, KanbanCreateRequest, KanbanTask } from '../bridge/types';
import { isLockedTarget } from './board';
import { columnLabel, lockedReason, ru } from './i18n';

// ── limits (the bridge's own: kanban_actions.py) ─────────────────────────────

export const MAX_COMMENT_CHARS = 8000;
export const MAX_TITLE_CHARS = 300;
export const MAX_BODY_CHARS = 20000;
export const MAX_PRIORITY = 1_000_000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// ── status moves ─────────────────────────────────────────────────────────────

/** Targets the bridge accepts (`MOVABLE_STATUSES`). `todo`/`triage` are columns but have no CLI verb. */
export const MOVABLE_STATUSES = ['ready', 'blocked', 'done', 'archived'] as const;

/**
 * Statuses a card in `current` can be moved to — the bridge's `status_argv` table, row for row:
 * `ready` from blocked / scheduled / review / todo; `blocked` and `done` from any live card; the
 * archive from anything but the archive. Never the card's own status (that is a 409), never a
 * locked column, never one with no CLI verb.
 */
export function statusTargets(current: string): string[] {
  const from = (current ?? '').trim().toLowerCase();
  const out: string[] = [];
  if (['blocked', 'scheduled', 'review', 'todo'].includes(from)) out.push('ready');
  if (from !== 'done' && from !== 'archived') {
    if (from !== 'blocked') out.push('blocked');
    out.push('done');
  }
  if (from !== 'archived') out.push('archived');
  return out;
}

export interface StatusOption {
  name: string;
  label: string;
  /** The card's current status — shown checked, not offered as a move. */
  current: boolean;
}

/**
 * The status menu's rows, in the board's column order: the current status first-class (checked)
 * and every legal target. A status this build has never heard of keeps the PC's own word.
 */
export function statusOptions(current: string, columns: readonly string[]): StatusOption[] {
  const cur = (current ?? '').trim().toLowerCase();
  const names = new Set<string>([cur, ...statusTargets(cur)]);
  const order = [...columns, ...MOVABLE_STATUSES, 'archived'];
  const seen = new Set<string>();
  const out: StatusOption[] = [];
  for (const name of order) {
    if (!names.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, label: columnLabel(name), current: name === cur });
  }
  // A status outside the column list (a foreign board): still show where the card is.
  if (cur && !seen.has(cur)) out.unshift({ name: cur, label: columnLabel(cur), current: true });
  return out;
}

/** A move that needs the user's «are you sure»: it takes the card off the board or closes it. */
export function needsConfirm(target: string): 'archived' | 'done' | null {
  return target === 'archived' ? 'archived' : target === 'done' ? 'done' : null;
}

/** Why a target cannot be picked, for the unlikely tap on one that slipped through (desktop `lockedReason`). */
export function refusedTarget(target: string): string | null {
  if (isLockedTarget(target)) return lockedReason(target) || ru.statusLockedHere;
  if (!(MOVABLE_STATUSES as readonly string[]).includes(target)) return ru.statusUnsupported;
  return null;
}

// ── comments ─────────────────────────────────────────────────────────────────

export type CommentCheck = { ok: true; body: string } | { ok: false; reason: 'empty' | 'too_long' };

export function checkComment(text: string): CommentCheck {
  const body = (text ?? '').trim();
  if (!body) return { ok: false, reason: 'empty' };
  if (body.length > MAX_COMMENT_CHARS) return { ok: false, reason: 'too_long' };
  return { ok: true, body };
}

/** Only a card a worker holds can be restarted with a note (the bridge answers 409 otherwise). */
export function canRequeue(status: string | null | undefined): boolean {
  return status === 'running';
}

// ── a new card ───────────────────────────────────────────────────────────────

/** Columns a card can be created in from the phone: the CLI knows `--triage`, and otherwise makes a ready card. */
export const CREATE_COLUMNS = ['triage', 'ready'] as const;

export function canCreateIn(column: string): boolean {
  return (CREATE_COLUMNS as readonly string[]).includes(column);
}

export interface NewCardForm {
  title: string;
  body: string;
  assignee: string | null;
  /** Free text from the field; empty = the board's default (0). */
  priority: string;
  parent: string | null;
  triage: boolean;
}

export const emptyCardForm = (triage = false): NewCardForm => ({
  title: '',
  body: '',
  assignee: null,
  priority: '',
  parent: null,
  triage,
});

export type CreateCheck = { ok: true; request: KanbanCreateRequest } | { ok: false; error: string };

/** The request a filled form sends, or the sentence that says what to fix. Nothing is sent from a bad form. */
export function buildCreateRequest(form: NewCardForm): CreateCheck {
  const title = form.title.trim();
  if (!title) return { ok: false, error: ru.titleRequired };
  if (title.length > MAX_TITLE_CHARS) return { ok: false, error: ru.titleTooLong };
  const body = form.body.trim();
  if (body.length > MAX_BODY_CHARS) return { ok: false, error: ru.bodyTooLong };
  const request: KanbanCreateRequest = { title };
  if (body) request.body = body;
  if (form.assignee && ID_RE.test(form.assignee)) request.assignee = form.assignee;
  const rawPriority = form.priority.trim();
  if (rawPriority) {
    if (!/^[+-]?\d+$/.test(rawPriority)) return { ok: false, error: ru.priorityInvalid };
    const priority = Number.parseInt(rawPriority, 10);
    if (Math.abs(priority) > MAX_PRIORITY) return { ok: false, error: ru.priorityRange };
    request.priority = priority;
  }
  if (form.parent && ID_RE.test(form.parent)) request.parent = form.parent;
  if (form.triage) request.triage = true;
  return { ok: true, request };
}

/** Cards a new card can wait on: anything still open (a finished or archived parent blocks nothing). */
export function parentCandidates(tasks: readonly KanbanTask[], limit = 40): KanbanTask[] {
  return tasks
    .filter((t) => t.status !== 'done' && t.status !== 'archived')
    .sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''))
    .slice(0, limit);
}

// ── answers ──────────────────────────────────────────────────────────────────

export type Outcome = { ok: true } | { ok: false; message: string };

/**
 * The bridge answers 200 even when the CLI refused (`ok:false`, the CLI's sentence in
 * `stdout_tail`) — that sentence is the useful part, so it is what the screen shows.
 */
export function outcome(res: Pick<KanbanActionResponse, 'ok' | 'stdout_tail' | 'timedOut' | 'code'>, fallback: string): Outcome {
  if (res.ok) return { ok: true };
  if (res.timedOut) return { ok: false, message: ru.timedOut };
  const said = (res.stdout_tail ?? '').trim().split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 300);
  return { ok: false, message: said ? `${fallback}: ${said}` : res.code != null ? `${fallback} (код ${res.code})` : fallback };
}

/** The bridge's own refusals (409/400) in the app's words; anything else is the usual connection text. */
export function actionErrorText(err: unknown, describe: (err: unknown) => string): string {
  if (isBridgeError(err)) {
    switch (err.code) {
      case 'KANBAN_STATUS_LOCKED':
        return ru.statusLockedHere;
      case 'KANBAN_STATUS_UNSUPPORTED':
        return ru.statusUnsupported;
      case 'KANBAN_NO_CHANGE':
        return ru.statusNoChange;
      case 'KANBAN_NOT_RUNNING':
        return 'Перезапустить можно только карточку «В работе» — она уже не работает.';
      case 'VALIDATION_ERROR':
        return `ПК не приняла запрос: ${err.message}`;
    }
  }
  return describe(err);
}
