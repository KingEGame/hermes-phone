import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyApprovalRequest, emptyMirror, enqueue, markOutbox, type MirrorState } from '../bridge/mirror';
import type { ApprovalRequest, CronJob, KanbanTask, Session } from '../bridge/types';
import {
  HOME_ACTIVE_STATUSES,
  HOME_IDLE_LINE,
  HOME_WIDGET_TTL_MS,
  activeCards,
  cardTarget,
  countsLine,
  dueSections,
  homeCounts,
  projectLine,
  projectRibbon,
  recentChats,
  upcomingJobs,
  waitingCards,
  whenLabel,
} from './home';

const NOW = 1_800_000_000_000; // ms; card expiries below are seconds on the PC clock
// Full ISO with Z: a naive local stamp would shift every fixture by the machine's UTC offset, and
// the widget TTL boundaries are compared against absolute `now`.
const iso = (min: number) => new Date(NOW + min * 60_000).toISOString();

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

// ── PC widgets ──────────────────────────────────────────────────────────────────────────────────

const job = (id: string, over: Partial<CronJob> = {}): CronJob => ({
  id,
  name: `job ${id}`,
  schedule_display: 'every day at 3:00am',
  schedule: { kind: 'cron', expr: '0 3 * * *' },
  next_run_at: iso(60),
  enabled: true,
  paused_at: null,
  last_run_at: null,
  last_status: 'ok',
  repeat: null,
  script: null,
  no_agent: false,
  ...over,
});

const task = (id: string, over: Partial<KanbanTask> = {}): KanbanTask => ({
  id,
  title: `task ${id}`,
  status: 'running',
  assignee: 'mate-dev',
  priority: 0,
  created_at: iso(-60),
  updated_at: iso(-5),
  parent_count: 0,
  child_count: 0,
  comment_count: 0,
  ...over,
});

describe('upcoming jobs', () => {
  it('keeps enabled jobs with a next run, soonest first, capped', () => {
    const items = [
      job('later', { next_run_at: iso(60) }),
      job('soon', { next_run_at: iso(10) }),
      job('next', { next_run_at: iso(30) }),
      job('off', { next_run_at: iso(5), enabled: false }),
      job('done', { next_run_at: null }),
    ];
    assert.deepEqual(
      upcomingJobs(items, NOW).map((j) => j.id),
      ['soon', 'next', 'later'],
    );
    assert.deepEqual(
      upcomingJobs(items, NOW, 2).map((j) => j.id),
      ['soon', 'next'],
    );
  });

  it('never shows a paused job, even when enabled is still true', () => {
    const items = [job('paused', { paused_at: iso(-10) }), job('live', { next_run_at: iso(20) })];
    assert.deepEqual(
      upcomingJobs(items, NOW).map((j) => j.id),
      ['live'],
    );
  });

  it('keeps a stamp that just passed (the scheduler fires it on the next tick)', () => {
    const items = [job('due', { next_run_at: iso(-2) }), job('later', { next_run_at: iso(30) })];
    assert.deepEqual(
      upcomingJobs(items, NOW).map((j) => j.id),
      ['due', 'later'],
    );
  });

  it('drops long-stale and unparseable stamps instead of leading with them', () => {
    const items = [
      job('stale', { next_run_at: iso(-7 * 60) }), // 7 h behind: the scheduler is not ticking
      job('broken', { next_run_at: 'not a date' }),
      job('real', { next_run_at: iso(15) }),
    ];
    assert.deepEqual(
      upcomingJobs(items, NOW).map((j) => j.id),
      ['real'],
    );
  });

  it('is empty for an empty scheduler', () => {
    assert.deepEqual(upcomingJobs([], NOW), []);
  });
});

describe('active cards', () => {
  it('keeps running and review cards, highest priority first', () => {
    assert.deepEqual([...HOME_ACTIVE_STATUSES], ['running', 'review']);
    const items = [
      task('low', { priority: 1 }),
      task('review-high', { status: 'review', priority: 9 }),
      task('todo', { status: 'todo', priority: 50 }),
      task('blocked', { status: 'blocked', priority: 40 }),
      task('running-mid', { priority: 5 }),
    ];
    assert.deepEqual(
      activeCards(items).map((t) => t.id),
      ['review-high', 'running-mid', 'low'],
    );
  });

  it('breaks a priority tie by the newest audit stamp, then by id', () => {
    const items = [
      task('old', { updated_at: iso(-30) }),
      task('newer', { updated_at: iso(-1) }),
      task('b-tie', { updated_at: iso(-10) }),
      task('a-tie', { updated_at: iso(-10) }),
    ];
    assert.deepEqual(
      activeCards(items, 4).map((t) => t.id),
      ['newer', 'a-tie', 'b-tie', 'old'],
    );
    assert.equal(activeCards(items, 2).length, 2);
  });

  it('tolerates a card with no stamps', () => {
    const items = [task('bare', { updated_at: null, priority: 0 }), task('dated', { updated_at: iso(-3) })];
    assert.deepEqual(
      activeCards(items).map((t) => t.id),
      ['dated', 'bare'],
    );
  });
});

describe('widget refresh budget', () => {
  it('reads both sections on a cold start — two requests, never more', () => {
    const due = dueSections({ cron: null, kanban: null }, NOW);
    assert.deepEqual(due, { cron: true, kanban: true });
  });

  it('costs nothing while both answers are inside the TTL', () => {
    const fresh = { cron: NOW - HOME_WIDGET_TTL_MS + 1, kanban: NOW - 1 };
    assert.deepEqual(dueSections(fresh, NOW), { cron: false, kanban: false });
  });

  it('re-reads only the section that expired', () => {
    const mixed = { cron: NOW - HOME_WIDGET_TTL_MS, kanban: NOW - HOME_WIDGET_TTL_MS + 1 };
    assert.deepEqual(dueSections(mixed, NOW), { cron: true, kanban: false });
  });

  it('re-reads a stamp from the future (the clock jumped backwards)', () => {
    assert.deepEqual(dueSections({ cron: NOW + 5_000, kanban: NOW }, NOW), { cron: true, kanban: false });
  });

  it('has a 30 s TTL, as the spec says', () => {
    assert.equal(HOME_WIDGET_TTL_MS, 30_000);
  });
});

describe('«ближайшие задания» countdown', () => {
  const at = (min: number) => new Date(NOW + min * 60_000).toISOString();

  it('reads as a distance in the dashboard tongue', () => {
    assert.equal(whenLabel(at(0.5), NOW), 'через 30 с');
    assert.equal(whenLabel(at(12), NOW), 'через 12 мин');
    assert.equal(whenLabel(at(4 * 60), NOW), 'через 4 ч');
    assert.equal(whenLabel(at(3 * 24 * 60), NOW), 'через 3 дн');
  });

  it('a stamp in the past is «сейчас», never a negative count', () => {
    assert.equal(whenLabel(at(-5), NOW), 'сейчас');
    assert.equal(whenLabel(at(0), NOW), 'сейчас');
  });

  it('a missing or broken stamp has no label — the row shows the schedule alone', () => {
    assert.equal(whenLabel(null, NOW), null);
    assert.equal(whenLabel(undefined, NOW), null);
    assert.equal(whenLabel('not-a-date', NOW), null);
  });
});
