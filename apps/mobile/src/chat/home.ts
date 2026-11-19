/**
 * Home dashboard selectors — pure, unit-tested; HomeScreen only renders their output.
 *
 * Everything is derived from state the socket already fills (`mirror.sessions`, `mirror.approvals`,
 * `mirror.outbox`) plus `bridge.health`: the dashboard never asks the PC for anything of its own,
 * so opening the app costs no extra round-trips and also works from the last copy while offline.
 */
import { approvalsFor, type MirrorState } from '../bridge/mirror';
import type { ApprovalRequest, Session } from '../bridge/types';
import { isExpired } from './actions';
import { sessionBadge } from './status';

export interface HomeCounts {
  /** Sessions the agent holds the turn for, with nothing being asked. */
  working: number;
  /** Sessions with a card that can still be answered — the number Home leads with. */
  waiting: number;
  /** Messages still on their way to the PC (not failed ones — those need a tap in the chat). */
  queued: number;
}

/**
 * Counts for the status line. Session states come from `sessionBadge`, the same selector the row
 * badge uses, so "ждёт ответа" cannot mean one thing on Home and another in the list.
 */
export function homeCounts(st: MirrorState, now = Date.now()): HomeCounts {
  let working = 0;
  let waiting = 0;
  for (const s of st.sessions) {
    const badge = sessionBadge(st, s, now);
    if (badge === 'waiting') waiting += 1;
    else if (badge === 'working') working += 1;
  }
  return { working, waiting, queued: st.outbox.filter((o) => o.state !== 'failed').length };
}

export const HOME_IDLE_LINE = 'всё спокойно';

/** "работает 2 · ждёт ответа 1 · в очереди 3" — zero segments are dropped, all-zero says so. */
export function countsLine(counts: HomeCounts): string {
  const parts: string[] = [];
  if (counts.working > 0) parts.push(`работает ${counts.working}`);
  if (counts.waiting > 0) parts.push(`ждёт ответа ${counts.waiting}`);
  if (counts.queued > 0) parts.push(`в очереди ${counts.queued}`);
  return parts.length ? parts.join(' · ') : HOME_IDLE_LINE;
}

/** Cards the user can answer right now, oldest first (the PC's own order for a stack of asks). */
export function waitingCards(st: MirrorState, now = Date.now()): ApprovalRequest[] {
  return st.approvals
    .filter((c) => !isExpired(c.expiresAt, now))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** Where a card lives: its phone chat, a foreign session through `r_<sid>`, or a bare chat id. */
export interface ChatTarget {
  sessionId?: string;
  chatId?: string;
}

export function cardTarget(st: MirrorState, card: ApprovalRequest): ChatTarget {
  const own = st.sessions.find((s) => s.chatId === card.chatId);
  if (own) return { sessionId: own.id };
  if (card.chatId.startsWith('r_')) return { sessionId: card.chatId.slice(2) };
  return { chatId: card.chatId };
}

const stamp = (s: Session): number => {
  const t = s.updatedAt ? Date.parse(s.updatedAt) : NaN;
  return Number.isFinite(t) ? t : 0;
};

/**
 * «Продолжить»: the newest conversation per chat (a phone chat can collect several sessions over
 * its life — the latest one is what "continue" means), newest first.
 *
 * A session with no stored messages yet is still a conversation when it is working or asking a
 * question — the state.db message_count lags behind the turn, and the blocked chat is exactly the
 * one the user must see. Only a silent, empty row is dropped.
 */
export function recentChats(st: MirrorState, limit = 3, now = Date.now()): Session[] {
  const byChat = new Map<string, Session>();
  for (const s of st.sessions) {
    if (s.messageCount === 0 && sessionBadge(st, s, now) == null) continue;
    const key = s.chatId ?? s.id;
    const prev = byChat.get(key);
    if (!prev || stamp(s) > stamp(prev)) byChat.set(key, s);
  }
  return [...byChat.values()].sort((a, b) => stamp(b) - stamp(a)).slice(0, limit);
}

export interface ProjectTile {
  slug: string;
  name: string;
  /** Sessions of this project the agent is running right now. */
  active: number;
  /** Every session of this project the first page holds. */
  total: number;
  updatedAt: string | null;
}

/**
 * «Проекты» ribbon, derived from the sessions we already list (no `/v1/projects` round-trip):
 * projects with something running come first, then the most recently touched.
 */
export function projectRibbon(st: MirrorState, now = Date.now()): ProjectTile[] {
  const byProject = new Map<string, ProjectTile>();
  for (const s of st.sessions) {
    const p = s.project;
    if (!p) continue;
    const tile = byProject.get(p.slug) ?? { slug: p.slug, name: p.name, active: 0, total: 0, updatedAt: null };
    tile.total += 1;
    if (sessionBadge(st, s, now) === 'working') tile.active += 1;
    if (s.updatedAt && (!tile.updatedAt || stamp(s) > Date.parse(tile.updatedAt))) tile.updatedAt = s.updatedAt;
    byProject.set(p.slug, tile);
  }
  return [...byProject.values()].sort((a, b) => {
    if (a.active !== b.active) return b.active - a.active;
    return (b.updatedAt ? Date.parse(b.updatedAt) : 0) - (a.updatedAt ? Date.parse(a.updatedAt) : 0);
  });
}

/** "3 чата · 1 работает" for a project tile. */
export function projectLine(tile: ProjectTile): string {
  const chats = tile.total === 1 ? '1 чат' : `${tile.total} ${tile.total < 5 ? 'чата' : 'чатов'}`;
  return tile.active > 0 ? `${chats} · ${tile.active} работает` : chats;
}
