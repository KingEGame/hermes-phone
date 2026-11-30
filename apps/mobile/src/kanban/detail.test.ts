import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KanbanDiagnostic, KanbanEvent, KanbanTaskDetail } from '../bridge/types';
import {
  activeTab,
  agoRu,
  diagnosticSteps,
  diagnosticTitle,
  durationLabel,
  eventLine,
  feedTabs,
  isAdminSummary,
  linkChips,
  metaRows,
  newestFirst,
  readyUnassigned,
  runFailed,
  severityTone,
  sizeLabel,
  summaryToShow,
} from './detail';
import { shortId } from './board';

const NOW = 1_800_000_000;

const ev = (kind: string, payload: unknown = null, id = 1): KanbanEvent => ({
  id,
  task_id: 't_1',
  kind,
  payload,
  created_at: NOW - 60,
  run_id: null,
});

const baseTask = (over: Record<string, unknown> = {}) =>
  ({
    id: 't_abc123def',
    title: 'Card',
    status: 'ready',
    assignee: null,
    priority: 0,
    created_at: null,
    updated_at: null,
    parent_count: 0,
    child_count: 0,
    comment_count: 0,
    body: null,
    body_truncated: false,
    created_by: null,
    result: null,
    last_failure_error: null,
    block_kind: null,
    completion_contract: null,
    ...over,
  }) as KanbanTaskDetail['task'];

const detailOf = (over: Partial<KanbanTaskDetail> = {}): KanbanTaskDetail => ({
  board: 'b',
  task: baseTask(),
  last_run: null,
  comments: [],
  parents: [],
  children: [],
  columns: [],
  ...over,
});

describe('time', () => {
  it('says «только что» under a minute, then minutes, hours, days', () => {
    assert.equal(agoRu(NOW - 5, NOW), 'только что');
    assert.equal(agoRu(NOW - 50, NOW), '1 мин назад');
    assert.equal(agoRu(NOW - 5 * 60, NOW), '5 мин назад');
    assert.equal(agoRu(NOW - 3 * 3600, NOW), '3 ч назад');
    assert.equal(agoRu(NOW - 2 * 86400, NOW), '2 дн назад');
  });

  it('has nothing to say without a stamp', () => {
    assert.equal(agoRu(null, NOW), null);
    assert.equal(agoRu(0, NOW), null);
    assert.equal(agoRu(undefined, NOW), null);
  });

  it('a run lasted «42s» / «3m», and nothing while it is still going', () => {
    assert.equal(durationLabel(NOW - 42, NOW), '42s');
    assert.equal(durationLabel(NOW - 200, NOW), '3m');
    assert.equal(durationLabel(NOW - 42, null), null);
    assert.equal(durationLabel(NOW, NOW - 5), null);
  });
});

describe('activity prose', () => {
  it('a status move names the Russian column', () => {
    assert.deepEqual(eventLine(ev('status', { status: 'ready' })), { label: 'перенесена в «К запуску»', detail: undefined });
  });

  it('payloads may arrive as a JSON string', () => {
    assert.equal(eventLine(ev('status', '{"status":"blocked","reason":"waiting"}')).label, 'перенесена в «Заблокировано»');
    assert.equal(eventLine(ev('status', '{"status":"blocked","reason":"waiting"}')).detail, 'waiting');
  });

  it('a reopened parent is explained instead of printing the machine reason', () => {
    const line = eventLine(ev('status', { status: 'todo', reason: 'parent_reopened', parent: 't_p' }));
    assert.equal(line.detail, 'родитель t_p открыт заново');
  });

  it('creation, assignment, claim, spawn, block, unblock, reclaim', () => {
    assert.equal(eventLine(ev('created', { status: 'triage', assignee: 'planner' })).label, 'создана в «Триаж» · исполнитель planner');
    assert.equal(eventLine(ev('created', {})).label, 'создана');
    assert.equal(eventLine(ev('assigned', { assignee: 'mate-dev' })).label, 'назначен mate-dev');
    assert.equal(eventLine(ev('assigned', { assignee: null })).label, 'исполнитель снят');
    assert.equal(eventLine(ev('claimed', { source_status: 'review' })).label, 'взята агентом-ревьюером');
    assert.equal(eventLine(ev('claimed', {})).label, 'взята воркером');
    assert.deepEqual(eventLine(ev('spawned', { pid: 4242 })), { label: 'воркер запущен', detail: 'pid 4242' });
    assert.deepEqual(eventLine(ev('blocked', { reason: 'need a token' })), {
      label: 'заблокирована — нужен ввод человека',
      detail: 'need a token',
    });
    assert.equal(eventLine(ev('unblocked', { status: 'ready' })).label, 'разблокирована → К запуску');
    assert.equal(eventLine(ev('unblocked', {})).label, 'разблокирована → К запуску');
    assert.equal(eventLine(ev('reclaimed', { reason: 'stale' })).detail, 'stale');
  });

  it('comments name their author, with a fallback', () => {
    assert.equal(eventLine(ev('commented', { author: 'phone' })).label, 'комментарий: phone');
    assert.equal(eventLine(ev('commented', {})).label, 'комментарий: кто-то');
  });

  it('single-word kinds', () => {
    assert.equal(eventLine(ev('completed')).label, 'выполнена');
    assert.equal(eventLine(ev('specified')).label, 'спеку написал агент триажа');
    assert.equal(eventLine(ev('promoted')).label, 'зависимости выполнены — стала готовой');
    assert.equal(eventLine(ev('archived')).label, 'в архиве');
    assert.equal(eventLine(ev('reprioritized', { priority: 70 })).label, 'приоритет 70');
    assert.equal(eventLine(ev('reprioritized', {})).label, 'приоритет ?');
  });

  it('an unknown kind keeps its name and a flat key=value detail', () => {
    assert.deepEqual(eventLine(ev('heart_beat', { n: 3, who: 'w', nested: { a: 1 }, nothing: null })), {
      label: 'heart beat',
      detail: 'n=3 who=w',
    });
    assert.deepEqual(eventLine(ev('heartbeat')), { label: 'heartbeat', detail: undefined });
  });

  it('a payload that is not JSON is shown as text', () => {
    assert.deepEqual(eventLine(ev('weird', 'not json {')), { label: 'weird', detail: 'not json {' });
  });
});

describe('feed tabs', () => {
  const run = { id: 1 } as never;

  it('comments alone when there is nothing else — the control hides itself', () => {
    const tabs = feedTabs(detailOf(), false);
    assert.deepEqual(tabs.map((t) => t.id), ['comments']);
    assert.equal(tabs[0].label, 'Комментарии · 0');
  });

  it('adds Activity / Runs / Log only when each has content', () => {
    const tabs = feedTabs(detailOf({ events: [ev('created')], runs: [run, run] }), true);
    assert.deepEqual(tabs.map((t) => [t.id, t.label]), [
      ['comments', 'Комментарии · 0'],
      ['activity', 'Активность · 1'],
      ['runs', 'Прогоны · 2'],
      ['log', 'Лог воркера'],
    ]);
    assert.deepEqual(feedTabs(detailOf({ events: [] }), false).map((t) => t.id), ['comments']);
  });

  it('counts the comments', () => {
    const c = { id: 1, author: 'a', body: 'b', created_at: null };
    assert.equal(feedTabs(detailOf({ comments: [c, c, c] }), false)[0].label, 'Комментарии · 3');
  });

  it('falls back to comments when the chosen tab has gone', () => {
    const tabs = feedTabs(detailOf(), false);
    assert.equal(activeTab('log', tabs), 'comments');
    assert.equal(activeTab('comments', tabs), 'comments');
    assert.equal(activeTab('runs', feedTabs(detailOf({ runs: [run] }), false)), 'runs');
  });

  it('newest first without touching the original', () => {
    const src = [1, 2, 3];
    assert.deepEqual(newestFirst(src), [3, 2, 1]);
    assert.deepEqual(src, [1, 2, 3]);
    assert.deepEqual(newestFirst(undefined), []);
  });

  it('a run failed by its outcome, else by its status', () => {
    assert.equal(runFailed({ outcome: 'crashed', status: 'done' }), true);
    assert.equal(runFailed({ outcome: null, status: 'timed_out' }), true);
    assert.equal(runFailed({ outcome: 'completed', status: 'done' }), false);
    assert.equal(runFailed({ outcome: null, status: 'running' }), false);
  });
});

describe('summaries', () => {
  it('hides the reclaim’s administrative note', () => {
    assert.equal(isAdminSummary('status changed to ready (dashboard/direct)'), true);
    assert.equal(isAdminSummary('Shipped the thing'), false);
    assert.equal(summaryToShow({ latest_summary: 'status changed to ready (dashboard/direct)' }), null);
    assert.equal(summaryToShow({ latest_summary: '  Shipped  ' }), 'Shipped');
    assert.equal(summaryToShow({ latest_summary: null }), null);
    assert.equal(summaryToShow({}), null);
  });
});

describe('diagnostics', () => {
  it('critical and error are red, warning amber, anything else reads as a warning', () => {
    assert.equal(severityTone('critical'), '#f87171');
    assert.equal(severityTone('error'), '#f87171');
    assert.equal(severityTone('warning'), '#fbbf24');
    assert.equal(severityTone('???'), '#fbbf24');
    assert.equal(severityTone(null), '#fbbf24');
  });

  it('titles carry the repeat count only above one', () => {
    assert.equal(diagnosticTitle({ title: 'Stuck', count: 1 }), 'Stuck');
    assert.equal(diagnosticTitle({ title: 'Stuck', count: 3 }), 'Stuck ×3');
    assert.equal(diagnosticTitle({ title: 'Stuck' }), 'Stuck');
  });

  it('offers unblock and copy-a-command, not reclaim or reassign (no phone route)', () => {
    const diag = {
      actions: [
        { kind: 'reclaim', label: 'Reclaim' },
        { kind: 'reassign', label: 'Reassign' },
        { kind: 'unblock', label: 'Unblock', suggested: true },
        { kind: 'cli_hint', label: 'Show log', payload: { command: 'hermes kanban log t_1' } },
        { kind: 'cli_hint', label: 'hermes kanban show t_1' },
        { kind: 'cli_hint', label: '' },
      ],
    } as Pick<KanbanDiagnostic, 'actions'>;
    assert.deepEqual(diagnosticSteps(diag), [
      { kind: 'unblock', label: 'Unblock', suggested: true },
      { kind: 'copy', label: 'Show log', suggested: false, command: 'hermes kanban log t_1' },
      { kind: 'copy', label: 'hermes kanban show t_1', suggested: false, command: 'hermes kanban show t_1' },
    ]);
    assert.deepEqual(diagnosticSteps({}), []);
  });

  it('a ready card nobody will run', () => {
    assert.equal(readyUnassigned({ status: 'ready', assignee: null }), true);
    assert.equal(readyUnassigned({ status: 'ready', assignee: 'mate-dev' }), false);
    assert.equal(readyUnassigned({ status: 'ready', assignee: null }, 'default-worker'), false);
    assert.equal(readyUnassigned({ status: 'blocked', assignee: null }), false);
  });
});

describe('meta rows', () => {
  const keys = (rows: { key: string }[]) => rows.map((r) => r.key);

  it('a bare card shows who owns it (nobody) and its priority', () => {
    const rows = metaRows(detailOf(), NOW);
    assert.deepEqual(keys(rows), ['assignee', 'priority']);
    assert.deepEqual(rows[0], { key: 'assignee', label: 'Исполнитель', value: 'без исполнителя', muted: true });
  });

  it('a full card, in the desktop sidebar’s order', () => {
    const task = baseTask({
      status: 'running',
      assignee: 'mate-dev',
      priority: 50,
      tenant: 'acme',
      block_recurrences: 2,
      consecutive_failures: 1,
      last_failure_error: 'boom',
      workspace_path: '/work/repo',
      workspace_kind: 'worktree',
      model_override: 'claude-sonnet-5-5',
      reasoning_effort: 'high',
      created_by: 'planner',
      created_at_ts: NOW - 2 * 3600,
      worker_pid: 777,
    });
    const rows = metaRows(detailOf({ task }), NOW);
    assert.deepEqual(keys(rows), [
      'assignee',
      'priority',
      'tenant',
      'recurrences',
      'failures',
      'failure',
      'workspace',
      'model',
      'created_by',
      'created',
      'pid',
    ]);
    const by = Object.fromEntries(rows.map((r) => [r.key, r]));
    assert.equal(by.assignee.value, 'mate-dev');
    assert.equal(by.recurrences.value, '×2');
    assert.equal(by.workspace.badge, 'worktree');
    assert.equal(by.workspace.copy, true);
    assert.equal(by.model.value, 'claude-sonnet-5-5 · high');
    assert.equal(by.created.value, '2 ч назад');
    assert.equal(by.pid.value, '777');
  });

  it('the block kind is current only while the card sits in «blocked», in red, with its tip', () => {
    const blocked = metaRows(detailOf({ task: baseTask({ status: 'blocked', block_kind: 'needs_input' }) }), NOW);
    const row = blocked.find((r) => r.key === 'block');
    assert.equal(row?.value, 'needs_input');
    assert.equal(row?.danger, true);
    assert.equal(row?.hint, 'Воркер попросил ввод от человека.');
    const unblocked = metaRows(detailOf({ task: baseTask({ status: 'ready', block_kind: 'needs_input' }) }), NOW);
    assert.ok(!keys(unblocked).includes('block'));
  });

  it('a plain directory workspace carries no badge; the worker pid shows only while running', () => {
    const rows = metaRows(detailOf({ task: baseTask({ status: 'done', workspace_path: '/w', workspace_kind: 'dir', worker_pid: 9 }) }), NOW);
    assert.equal(rows.find((r) => r.key === 'workspace')?.badge, undefined);
    assert.ok(!keys(rows).includes('pid'));
  });

  it('zero counters stay out', () => {
    const rows = metaRows(detailOf({ task: baseTask({ block_recurrences: 0, consecutive_failures: 0 }) }), NOW);
    assert.ok(!keys(rows).includes('recurrences') && !keys(rows).includes('failures'));
  });
});

describe('link chips', () => {
  it('label a chip with the linked card’s title, falling back to the short id', () => {
    const chips = linkChips(
      {
        links: { parents: ['t_aaaaaaaa1', 't_bbbbbbbb2'], children: ['t_cccccccc3'] },
        link_tasks: [{ id: 't_aaaaaaaa1', title: 'Spec', status: 'done' }],
        parents: [],
        children: [],
      },
      shortId,
    );
    assert.deepEqual(chips.parents, [
      { id: 't_aaaaaaaa1', label: 'Spec' },
      { id: 't_bbbbbbbb2', label: 'bbbbbb' },
    ]);
    assert.deepEqual(chips.children, [{ id: 't_cccccccc3', label: 'cccccc' }]);
  });

  it('an older bridge without `links` still gets chips from parents/children', () => {
    const chips = linkChips(
      {
        parents: [{ id: 't_p1', title: 'Parent card', status: 'done' }],
        children: [{ id: 't_c1', title: 'Child card', status: 'todo' }],
      },
      shortId,
    );
    assert.deepEqual(chips.parents, [{ id: 't_p1', label: 'Parent card' }]);
    assert.deepEqual(chips.children, [{ id: 't_c1', label: 'Child card' }]);
  });

  it('a card with no links has no chips', () => {
    assert.deepEqual(linkChips({ parents: [], children: [] }, shortId), { parents: [], children: [] });
  });
});

describe('attachment sizes', () => {
  it('reads like a file manager', () => {
    assert.equal(sizeLabel(0), '');
    assert.equal(sizeLabel(null), '');
    assert.equal(sizeLabel(512), '512 Б');
    assert.equal(sizeLabel(1536), '1.5 КБ');
    assert.equal(sizeLabel(20 * 1024), '20 КБ');
    assert.equal(sizeLabel(3 * 1024 * 1024), '3.0 МБ');
  });
});
