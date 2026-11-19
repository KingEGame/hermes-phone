/**
 * The one badge a session row shows: is the agent running, or is the PC waiting for an answer?
 * Pure — screens pass the mirror in, nothing here touches the network or React.
 *
 * "Вас ждут" outranks "working" on purpose: an unanswered card blocks the turn, so the user has to
 * see it first (the row, the Home dashboard and the notification all read this same choice).
 */
import { approvalsFor } from '../bridge/mirror';
import type { MirrorState } from '../bridge/mirror';
import type { Session } from '../bridge/types';
import { isExpired } from './actions';

export type SessionBadge = 'waiting' | 'expired' | 'working';

export const SESSION_BADGE_LABEL: Record<SessionBadge, string> = {
  waiting: 'ждёт ответа',
  expired: 'просрочено',
  working: 'Working',
};

/**
 * waiting  — a card for this session is still answerable right now;
 * expired  — the only cards left have timed out (the PC has not dropped them yet);
 * working  — the agent holds the turn and nothing is being asked;
 * null     — idle.
 */
export function sessionBadge(st: MirrorState, s: Session, now = Date.now()): SessionBadge | null {
  const cards = approvalsFor(st, s.chatId, s.id);
  if (cards.some((c) => !isExpired(c.expiresAt, now))) return 'waiting';
  if (cards.length) return 'expired';
  return s.status === 'working' ? 'working' : null;
}

/**
 * When the soonest answerable card of this session dies (seconds, PC clock) — the row re-ticks then
 * so "ждёт ответа" turns into "просрочено" without waiting for the next socket frame. Null: no card.
 */
export function nextExpiry(st: MirrorState, s: Session, now = Date.now()): number | null {
  const future = approvalsFor(st, s.chatId, s.id)
    .map((c) => c.expiresAt)
    .filter((at): at is number => Boolean(at) && !isExpired(at, now));
  return future.length ? Math.min(...future) : null;
}
