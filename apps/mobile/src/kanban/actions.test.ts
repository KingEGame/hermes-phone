import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BridgeError } from '../bridge/client';
import {
  MAX_BODY_CHARS,
  MAX_COMMENT_CHARS,
  MAX_PRIORITY,
  MAX_TITLE_CHARS,
  MOVABLE_STATUSES,
  actionErrorText,
  buildCreateRequest,
  canCreateIn,
  canRequeue,
  checkComment,
  emptyCardForm,
  needsConfirm,
  outcome,
  parentCandidates,
  refusedTarget,
  statusOptions,
  statusTargets,
} from './actions';
import { ru } from './i18n';
import type { KanbanTask } from '../bridge/types';

const card = (over: Partial<KanbanTask> = {}): KanbanTask => ({
  id: 't_1',
  title: 'Card',
  status: 'ready',
  assignee: null,
  priority: 0,
  created_at: null,
  updated_at: null,
  parent_count: 0,
  child_count: 0,
  comment_count: 0,
  ...over,
});

describe('statusTargets — the bridge’s own move table', () => {
  it('a blocked / scheduled / review / todo card can go to ready (unblock, reopen-review, promote)', () => {
    for (const from of ['blocked', 'scheduled', 'review', 'todo']) {
      assert.ok(statusTargets(from).includes('ready'), from);
    }
  });

  it('a ready, running or triage card cannot be moved to ready (the CLI has no verb)', () => {
    for (const from of ['ready', 'running', 'triage', 'done', 'archived']) {
      assert.ok(!statusTargets(from).includes('ready'), from);
    }
  });

  it('never offers the card’s own status, a locked column, or one with no CLI verb', () => {
    for (const from of ['triage', 'todo', 'ready', 'running', 'blocked', 'review', 'scheduled', 'done', 'archived']) {
      const targets = statusTargets(from);
      assert.ok(!targets.includes(from), `${from} → itself`);
      for (const t of targets) assert.ok((MOVABLE_STATUSES as readonly string[]).includes(t), `${from} → ${t}`);
      for (const locked of ['review', 'running', 'scheduled', 'todo', 'triage']) assert.ok(!targets.includes(locked));
    }
  });

  it('block and complete from any live card; a blocked card is not offered «blocked» again', () => {
    assert.deepEqual(statusTargets('ready'), ['blocked', 'done', 'archived']);
    assert.deepEqual(statusTargets('blocked'), ['ready', 'done', 'archived']);
    assert.deepEqual(statusTargets('running'), ['blocked', 'done', 'archived']);
  });

  it('a finished card can only go to the archive; the archive is a dead end', () => {
    assert.deepEqual(statusTargets('done'), ['archived']);
    assert.deepEqual(statusTargets('archived'), []);
  });

  it('is case- and whitespace-tolerant about the PC’s word', () => {
    assert.deepEqual(statusTargets(' Blocked '), ['ready', 'done', 'archived']);
  });
});

describe('statusOptions — the menu rows', () => {
  const columns = ['triage', 'todo', 'ready', 'running', 'blocked', 'review', 'scheduled', 'done', 'archived'];

  it('lists the current status (checked) and every legal target in column order', () => {
    const rows = statusOptions('blocked', columns);
    assert.deepEqual(
      rows.map((r) => [r.name, r.current]),
      [
        ['ready', false],
        ['blocked', true],
        ['done', false],
        ['archived', false],
      ],
    );
  });

  it('uses the Russian column labels', () => {
    const rows = statusOptions('blocked', columns);
    assert.equal(rows.find((r) => r.name === 'ready')?.label, 'К запуску');
    assert.equal(rows.find((r) => r.name === 'blocked')?.label, 'Заблокировано');
  });

  it('a running card shows «В работе» as where it is, never as a target', () => {
    const rows = statusOptions('running', columns);
    assert.deepEqual(rows.filter((r) => r.current).map((r) => r.name), ['running']);
    assert.deepEqual(rows.filter((r) => !r.current).map((r) => r.name), ['blocked', 'done', 'archived']);
  });

  it('keeps a status this build has never heard of, in the PC’s own word', () => {
    const rows = statusOptions('qa', columns);
    assert.equal(rows[0].name, 'qa');
    assert.equal(rows[0].current, true);
    assert.equal(rows[0].label, 'qa');
  });

  it('works without the PC’s column list (an older bridge)', () => {
    const rows = statusOptions('ready', []);
    assert.deepEqual(rows.map((r) => r.name), ['ready', 'blocked', 'done', 'archived']);
  });
});

describe('moves that need a second look, and refused targets', () => {
  it('archive and done ask first, everything else goes straight through', () => {
    assert.equal(needsConfirm('archived'), 'archived');
    assert.equal(needsConfirm('done'), 'done');
    assert.equal(needsConfirm('ready'), null);
    assert.equal(needsConfirm('blocked'), null);
  });

  it('a locked target explains itself with the desktop’s reason; a verb-less one says why not', () => {
    assert.equal(refusedTarget('running'), ru.locked.running);
    assert.equal(refusedTarget('review'), ru.locked.review);
    assert.equal(refusedTarget('scheduled'), ru.locked.scheduled);
    assert.equal(refusedTarget('todo'), ru.statusUnsupported);
    assert.equal(refusedTarget('triage'), ru.statusUnsupported);
    assert.equal(refusedTarget('ready'), null);
    assert.equal(refusedTarget('archived'), null);
  });
});

describe('comments', () => {
  it('trims, and refuses an empty note', () => {
    assert.deepEqual(checkComment('  look at this \n'), { ok: true, body: 'look at this' });
    assert.deepEqual(checkComment('   \n '), { ok: false, reason: 'empty' });
    assert.deepEqual(checkComment(''), { ok: false, reason: 'empty' });
  });

  it('refuses a note over the bridge’s limit, accepts exactly the limit', () => {
    assert.deepEqual(checkComment('x'.repeat(MAX_COMMENT_CHARS + 1)), { ok: false, reason: 'too_long' });
    assert.equal(checkComment('x'.repeat(MAX_COMMENT_CHARS)).ok, true);
  });

  it('only a running card can be requeued with a note', () => {
    assert.equal(canRequeue('running'), true);
    for (const status of ['ready', 'blocked', 'review', 'done', '', null, undefined]) assert.equal(canRequeue(status), false);
  });
});

describe('a new card', () => {
  const filled = { ...emptyCardForm(), title: '  Fix the thing  ' };

  it('builds the smallest request from just a title', () => {
    assert.deepEqual(buildCreateRequest(filled), { ok: true, request: { title: 'Fix the thing' } });
  });

  it('carries every field the bridge takes', () => {
    const res = buildCreateRequest({
      title: 'Spec it',
      body: ' details\nmore ',
      assignee: 'mate-dev',
      priority: '50',
      parent: 't_parent1',
      triage: true,
    });
    assert.deepEqual(res, {
      ok: true,
      request: { title: 'Spec it', body: 'details\nmore', assignee: 'mate-dev', priority: 50, parent: 't_parent1', triage: true },
    });
  });

  it('asks for a title', () => {
    assert.deepEqual(buildCreateRequest(emptyCardForm()), { ok: false, error: ru.titleRequired });
    assert.deepEqual(buildCreateRequest({ ...emptyCardForm(), title: '   ' }), { ok: false, error: ru.titleRequired });
  });

  it('checks the lengths against the bridge’s limits', () => {
    assert.deepEqual(buildCreateRequest({ ...emptyCardForm(), title: 'x'.repeat(MAX_TITLE_CHARS + 1) }), {
      ok: false,
      error: ru.titleTooLong,
    });
    assert.equal(buildCreateRequest({ ...emptyCardForm(), title: 'x'.repeat(MAX_TITLE_CHARS) }).ok, true);
    assert.deepEqual(buildCreateRequest({ ...filled, body: 'x'.repeat(MAX_BODY_CHARS + 1) }), { ok: false, error: ru.bodyTooLong });
  });

  it('priority is an integer in range, blank means the default', () => {
    assert.equal((buildCreateRequest({ ...filled, priority: '' }) as { request: { priority?: number } }).request.priority, undefined);
    assert.equal((buildCreateRequest({ ...filled, priority: ' 0 ' }) as { request: { priority?: number } }).request.priority, 0);
    assert.equal((buildCreateRequest({ ...filled, priority: '-5' }) as { request: { priority?: number } }).request.priority, -5);
    assert.deepEqual(buildCreateRequest({ ...filled, priority: '1.5' }), { ok: false, error: ru.priorityInvalid });
    assert.deepEqual(buildCreateRequest({ ...filled, priority: 'high' }), { ok: false, error: ru.priorityInvalid });
    assert.deepEqual(buildCreateRequest({ ...filled, priority: String(MAX_PRIORITY + 1) }), { ok: false, error: ru.priorityRange });
    assert.equal(buildCreateRequest({ ...filled, priority: String(MAX_PRIORITY) }).ok, true);
  });

  it('never sends an id the bridge would reject (a leading dash, a path)', () => {
    const res = buildCreateRequest({ ...filled, assignee: '--assignee=x', parent: '../etc' });
    assert.deepEqual(res, { ok: true, request: { title: 'Fix the thing' } });
  });

  it('only triage and ready have a way to create from the phone', () => {
    assert.equal(canCreateIn('triage'), true);
    assert.equal(canCreateIn('ready'), true);
    for (const col of ['todo', 'running', 'review', 'scheduled', 'blocked', 'done', 'archived']) assert.equal(canCreateIn(col), false, col);
  });

  it('the form opens with triage set when it was opened from the triage column', () => {
    assert.equal(emptyCardForm(true).triage, true);
    assert.equal(emptyCardForm().triage, false);
  });

  it('parents are open cards, most recently touched first, capped', () => {
    const tasks = [
      card({ id: 'a', status: 'done', updated_at: '2026-11-29T10:00:00Z' }),
      card({ id: 'b', status: 'todo', updated_at: '2026-11-29T09:00:00Z' }),
      card({ id: 'c', status: 'running', updated_at: '2026-11-29T11:00:00Z' }),
      card({ id: 'd', status: 'archived', updated_at: '2026-11-29T12:00:00Z' }),
      card({ id: 'e', status: 'ready', updated_at: null }),
    ];
    assert.deepEqual(parentCandidates(tasks).map((t) => t.id), ['c', 'b', 'e']);
    assert.equal(parentCandidates(tasks, 2).length, 2);
  });
});

describe('answers', () => {
  const base = { ok: false, stdout_tail: '', timedOut: false, code: 1 };

  it('ok is ok', () => {
    assert.deepEqual(outcome({ ...base, ok: true, code: 0 }, 'x'), { ok: true });
  });

  it('a refusal shows the CLI’s own sentence (last lines, trimmed)', () => {
    const res = outcome({ ...base, stdout_tail: 'noise\nerror: t_1 has open parents\n' }, ru.statusRefused);
    assert.deepEqual(res, { ok: false, message: `${ru.statusRefused}: noise error: t_1 has open parents` });
  });

  it('keeps only the last three lines and caps the length', () => {
    const tail = ['l1', 'l2', 'l3', 'l4'].join('\n');
    assert.deepEqual(outcome({ ...base, stdout_tail: tail }, 'f'), { ok: false, message: 'f: l2 l3 l4' });
    const long = outcome({ ...base, stdout_tail: 'y'.repeat(1000) }, 'f');
    assert.ok(!long.ok && long.message.length <= 'f: '.length + 300);
  });

  it('a timeout says so; silence falls back to the exit code', () => {
    assert.deepEqual(outcome({ ...base, timedOut: true }, 'f'), { ok: false, message: ru.timedOut });
    assert.deepEqual(outcome({ ...base, code: 2 }, 'f'), { ok: false, message: 'f (код 2)' });
    assert.deepEqual(outcome({ ...base, code: null }, 'f'), { ok: false, message: 'f' });
  });

  it('the bridge’s 409s become app sentences; other errors go to the usual describer', () => {
    const describe = (e: unknown) => `described:${(e as Error).message}`;
    assert.equal(actionErrorText(new BridgeError(409, 'KANBAN_STATUS_LOCKED', 'x'), describe), ru.statusLockedHere);
    assert.equal(actionErrorText(new BridgeError(409, 'KANBAN_STATUS_UNSUPPORTED', 'x'), describe), ru.statusUnsupported);
    assert.equal(actionErrorText(new BridgeError(409, 'KANBAN_NO_CHANGE', 'x'), describe), ru.statusNoChange);
    assert.match(actionErrorText(new BridgeError(409, 'KANBAN_NOT_RUNNING', 'x'), describe), /«В работе»/);
    assert.match(actionErrorText(new BridgeError(400, 'VALIDATION_ERROR', 'title is required'), describe), /title is required/);
    assert.equal(actionErrorText(new BridgeError(0, 'UNREACHABLE', 'boom'), describe), 'described:boom');
    assert.equal(actionErrorText(new Error('plain'), describe), 'described:plain');
  });
});
