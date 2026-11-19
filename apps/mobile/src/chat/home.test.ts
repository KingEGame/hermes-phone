import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyApprovalRequest, emptyMirror, enqueue, markOutbox, type MirrorState } from '../bridge/mirror';
import type { ApprovalRequest, Session } from '../bridge/types';
import {
  HOME_IDLE_LINE,
  cardTarget,
  countsLine,
  homeCounts,
  projectLine,
  projectRibbon,
  recentChats,
  waitingCards,
} from './home';

const NOW = 1_800_000_000_000; // ms; card expiries below are seconds on the PC clock
const iso = (min: number) => new Date(NOW + min * 60_000).toISOString().slice(0, 19);

const session = (over: Partial<Session> = {}): Session => ({
  id: 'sid1',
  source: 'phone',
  title: 'chat',
  chatId: 'p_1',
  model: null,
  messageCount: 2,
  startedAt: iso(-60),
  updatedAt: iso(-1),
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

const mirror = (over: Partial<MirrorState> = {}): MirrorState => ({ ...emptyMirror, ...over });
const withCards = (...cards: ApprovalRequest[]): MirrorState =>
  cards.reduce((st, c) => applyApprovalRequest(st, c), emptyMirror);

describe('home counts', () => {
  it('is all zeros on an empty mirror', () => {
    assert.deepEqual(homeCounts(emptyMirror, NOW), { working: 0, waiting: 0, queued: 0 });
    assert.equal(countsLine(homeCounts(emptyMirror, NOW)), HOME_IDLE_LINE);
  });

  it('separates "ждёт ответа" from "работает": a card outranks the running turn', () => {
    const st = mirror({
      sessions: [
        session({ id: 'a', chatId: 'p_a', status: 'working' }),
        session({ id: 'b', chatId: 'p_b', status: 'working' }),
      ],
    });
    const asked = applyApprovalRequest(st, card('c1', { chatId: 'p_b' }));
    assert.deepEqual(homeCounts(asked, NOW), { working: 1, waiting: 1, queued: 0 });
    assert.equal(countsLine(homeCounts(asked, NOW)), 'работает 1 · ждёт ответа 1');
  });

  it('does not count a bounded session twice', () => {
    const st = applyApprovalRequest(
      mirror({ sessions: [session({ id: 'a', chatId: 'p_a', status: 'working' })] }),
      card('c1', { chatId: 'p_a' }),
    );
    const c = homeCounts(st, NOW);
    assert.equal(c.working + c.waiting, 1);
    assert.equal(c.waiting, 1);
  });

  it('leaves a session with only an expired card out of both counters', () => {
    const st = applyApprovalRequest(
      mirror({ sessions: [session({ id: 'a', chatId: 'p_a', status: 'working' })] }),
      card('c1', { chatId: 'p_a', expiresAt: NOW / 1000 - 5 }),
    );
    assert.deepEqual(homeCounts(st, NOW), { working: 0, waiting: 0, queued: 0 });
  });

  it('counts the outbox unless it failed', () => {
    const send = (id: string) => ({ clientMessageId: id, chatId: 'p_1', sessionId: null, text: 'hi' });
    let st = enqueue(enqueue(emptyMirror, send('m1')), send('m2'));
    assert.equal(homeCounts(st, NOW).queued, 2);
    st = markOutbox(st, 'm1', 'failed', 'no route to host');
    assert.equal(homeCounts(st, NOW).queued, 1);
    st = markOutbox(st, 'm2', 'sent');
    assert.equal(homeCounts(st, NOW).queued, 1); // accepted by the PC, not yet in state.db
  });

  it('ties the waiting count to the same selector the row badge uses', () => {
    const st = applyApprovalRequest(emptyMirror, card('c1', { chatId: 'r_sid9' }));
    // No session row for that route yet: the card still counts as waiting (it blocks the PC),
    // the session counters stay at zero.
    assert.deepEqual(homeCounts(st, NOW), { working: 0, waiting: 0, queued: 0 });
    assert.equal(waitingCards(st, NOW).length, 1);
  });
});

describe('counts line', () => {
  it('prints one segment per non-zero counter', () => {
    assert.equal(countsLine({ working: 0, waiting: 1, queued: 0 }), 'ждёт ответа 1');
    assert.equal(countsLine({ working: 0, waiting: 0, queued: 3 }), 'в очереди 3');
    assert.equal(countsLine({ working: 2, waiting: 1, queued: 3 }), 'работает 2 · ждёт ответа 1 · в очереди 3');
  });

  it('says the same calm thing for every zero shape', () => {
    assert.equal(countsLine({ working: 0, waiting: 0, queued: 0 }), HOME_IDLE_LINE);
    assert.equal(HOME_IDLE_LINE, 'всё спокойно');
  });
});

describe('waiting cards', () => {
  it('keeps answerable cards only, oldest first', () => {
    const st = withCards(
      card('new', { createdAt: NOW / 1000 - 1 }),
      card('old', { createdAt: NOW / 1000 - 100 }),
      card('dead', { createdAt: NOW / 1000 - 200, expiresAt: NOW / 1000 - 1 }),
    );
    assert.deepEqual(
      waitingCards(st, NOW).map((c) => c.id),
      ['old', 'new'],
    );
  });

  it('is empty when nothing is pending', () => {
    assert.deepEqual(waitingCards(emptyMirror, NOW), []);
  });
});

describe('recent chats', () => {
  it('sorts by the last message and takes three', () => {
    const st = mirror({
      sessions: [
        session({ id: 's1', chatId: 'p_1', updatedAt: iso(-30) }),
        session({ id: 's2', chatId: 'p_2', updatedAt: iso(-1) }),
        session({ id: 's3', chatId: 'p_3', updatedAt: iso(-15) }),
        session({ id: 's4', chatId: 'p_4', updatedAt: iso(-60) }),
      ],
    });
    assert.deepEqual(
      recentChats(st).map((s) => s.id),
      ['s2', 's3', 's1'],
    );
    assert.equal(recentChats(st, 2).length, 2);
  });

  it('shows a chat once — its newest session', () => {
    const st = mirror({
      sessions: [
        session({ id: 'old-run', chatId: 'p_1', updatedAt: iso(-40) }),
        session({ id: 'new-run', chatId: 'p_1', updatedAt: iso(-2) }),
      ],
    });
    assert.deepEqual(
      recentChats(st).map((s) => s.id),
      ['new-run'],
    );
  });

  it('skips silent empty sessions but keeps one that is working or asking', () => {
    const st = mirror({
      sessions: [
        session({ id: 'empty', chatId: 'p_0', messageCount: 0, updatedAt: iso(0) }),
        session({ id: 'fresh-turn', chatId: 'p_1', messageCount: 0, status: 'working', updatedAt: iso(-5) }),
        session({ id: 'blocked', chatId: 'p_2', messageCount: 0, status: 'working', updatedAt: iso(-6) }),
        session({ id: 'broken', chatId: 'p_9', messageCount: 1, updatedAt: 'not a date' }),
        session({ id: 'real', chatId: 'p_3', updatedAt: iso(-5) }),
      ],
    });
    const listed = recentChats(st, 5, NOW).map((s) => s.id);
    const asked = applyApprovalRequest(st, card('c1', { chatId: 'p_2' }));
    const withQuestion = recentChats(asked, 5, NOW).map((s) => s.id);
    assert.deepEqual(listed, ['fresh-turn', 'real', 'blocked', 'broken']);
    assert.ok(!listed.includes('empty'), 'a silent, idle row with no messages is dropped');
    assert.ok(listed.includes('blocked'), 'a session whose turn just started is kept at messageCount 0');
    assert.ok(withQuestion.includes('blocked'), 'so is the one asking a question');
  });
});

describe('project ribbon', () => {
  it('counts running sessions per project and puts them first', () => {
    const st = mirror({
      sessions: [
        session({ id: 'a1', chatId: 'p_a', project: { slug: 'alpha', name: 'Alpha' }, updatedAt: iso(-5) }),
        session({ id: 'b1', chatId: 'p_b', project: { slug: 'beta', name: 'Beta' }, status: 'working', updatedAt: iso(-50) }),
        session({ id: 'b2', chatId: 'p_b2', project: { slug: 'beta', name: 'Beta' }, updatedAt: iso(-40) }),
        session({ id: 'x', chatId: 'p_x', project: null, updatedAt: iso(0) }),
      ],
    });
    const tiles = projectRibbon(st, NOW);
    assert.deepEqual(
      tiles.map((t) => [t.slug, t.active, t.total]),
      [
        ['beta', 1, 2],
        ['alpha', 0, 1],
      ],
    );
    assert.equal(projectLine(tiles[0]!), '2 чата · 1 работает');
    assert.equal(projectLine(tiles[1]!), '1 чат');
  });

  it('is empty when no session belongs to a project', () => {
    assert.deepEqual(projectRibbon(mirror({ sessions: [session()] }), NOW), []);
  });
});

describe('card target', () => {
  it('opens the session behind a phone chat', () => {
    const st = mirror({ sessions: [session({ id: 's1', chatId: 'p_1' })] });
    assert.deepEqual(cardTarget(st, card('c')), { sessionId: 's1' });
  });

  it('opens a foreign session through its r_ route', () => {
    assert.deepEqual(cardTarget(emptyMirror, card('c', { chatId: 'r_cli_42' })), { sessionId: 'cli_42' });
  });

  it('falls back to the chat id while the session does not exist yet', () => {
    assert.deepEqual(cardTarget(emptyMirror, card('c', { chatId: 'p_new' })), { chatId: 'p_new' });
  });
});
