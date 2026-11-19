import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyMirror, applyApprovalRequest, type MirrorState } from '../bridge/mirror';
import type { ApprovalRequest, Session } from '../bridge/types';
import { nextExpiry, sessionBadge, SESSION_BADGE_LABEL } from './status';

const NOW = 1_800_000_000_000; // ms; card expiries below are seconds on the PC clock

const session = (over: Partial<Session> = {}): Session => ({
  id: 'sid1',
  source: 'phone',
  title: 'chat',
  chatId: 'p_1',
  model: null,
  messageCount: 2,
  startedAt: '2026-11-19T09:00:00',
  updatedAt: '2026-11-19T09:01:00',
  endedAt: null,
  endReason: null,
  status: 'idle',
  lastRole: 'assistant',
  preview: 'hi',
  canSend: true,
  project: null,
  ...over,
});

const card = (id: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id,
  kind: 'exec',
  sessionKey: 'sk',
  chatId: 'p_1',
  title: 'Approve this command?',
  text: 'rm -rf build',
  command: 'rm -rf build',
  actions: [{ label: 'Approve once', choice: 'once', style: 'primary' }],
  createdAt: NOW / 1000 - 10,
  expiresAt: NOW / 1000 + 300,
  ...over,
});

const withCards = (...cards: ApprovalRequest[]): MirrorState =>
  cards.reduce((st, c) => applyApprovalRequest(st, c), emptyMirror);

describe('session badge', () => {
  it('is idle when nothing runs and nobody asks', () => {
    assert.equal(sessionBadge(emptyMirror, session(), NOW), null);
    assert.equal(sessionBadge(withCards(card('other', { chatId: 'p_2' })), session(), NOW), null);
  });

  it('shows working for a running turn without a card', () => {
    assert.equal(sessionBadge(emptyMirror, session({ status: 'working' }), NOW), 'working');
  });

  it('shows "waiting" as soon as a card is answerable — even while the turn runs', () => {
    assert.equal(sessionBadge(withCards(card('a')), session(), NOW), 'waiting');
    assert.equal(sessionBadge(withCards(card('a')), session({ status: 'working' }), NOW), 'waiting');
  });

  it('matches a foreign session through its r_<sid> route', () => {
    const st = withCards(card('foreign', { chatId: 'r_sid1' }));
    assert.equal(sessionBadge(st, session({ chatId: null, status: 'working' }), NOW), 'waiting');
  });

  it('falls back to "expired" once every card of this session has timed out', () => {
    const st = withCards(card('old', { expiresAt: NOW / 1000 - 1 }), card('gone', { expiresAt: NOW / 1000 - 60 }));
    assert.equal(sessionBadge(st, session({ status: 'working' }), NOW), 'expired');
    assert.equal(sessionBadge(st, session(), NOW), 'expired', 'expired outranks idle too');
  });

  it('ignores an expired card when another one is still answerable', () => {
    const st = withCards(card('old', { expiresAt: NOW / 1000 - 1 }), card('fresh'));
    assert.equal(sessionBadge(st, session(), NOW), 'waiting');
  });

  it('never expires a card without a deadline', () => {
    const st = withCards(card('open', { expiresAt: null }));
    assert.equal(sessionBadge(st, session(), NOW + 86_400_000), 'waiting');
    assert.equal(nextExpiry(st, session(), NOW), null);
  });

  it('returns the soonest future deadline for the row ticker', () => {
    const st = withCards(
      card('far', { expiresAt: NOW / 1000 + 600 }),
      card('past', { expiresAt: NOW / 1000 - 5 }),
      card('near', { expiresAt: NOW / 1000 + 30 }),
    );
    assert.equal(nextExpiry(st, session(), NOW), NOW / 1000 + 30);
    assert.equal(nextExpiry(emptyMirror, session(), NOW), null);
  });

  it('labels the badges once, for every screen', () => {
    assert.equal(SESSION_BADGE_LABEL.waiting, 'ждёт ответа');
    assert.equal(SESSION_BADGE_LABEL.expired, 'просрочено');
    assert.equal(SESSION_BADGE_LABEL.working, 'Working');
  });
});
