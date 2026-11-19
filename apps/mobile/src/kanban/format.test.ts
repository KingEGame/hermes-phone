import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  STATUS_ORDER,
  commentsLabel,
  groupByStatus,
  linksLabel,
  priorityLabel,
  priorityTone,
  statusLabel,
  statusTone,
  totalCards,
  updatedLabel,
} from './format';
import type { KanbanTask } from '../bridge/types';

const NOW = Date.parse('2026-11-19T12:00:00-05:00');

const task = (over: Partial<KanbanTask> = {}): KanbanTask => ({
  id: 't_485dee13',
  title: 'Kanban read-only',
  status: 'running',
  assignee: 'mate-dev',
  priority: 50,
  created_at: '2026-11-19T08:00:00-05:00',
  updated_at: '2026-11-19T09:00:00-05:00',
  parent_count: 1,
  child_count: 2,
  comment_count: 3,
  ...over,
});

describe('status labels and tones', () => {
  it('uses the dispatcher’s vocabulary in readable form', () => {
    assert.equal(statusLabel('todo'), 'To do');
    assert.equal(statusLabel('running'), 'Running');
    assert.equal(statusLabel('done'), 'Done');
    assert.equal(statusLabel('TRIAGE'), 'Triage');
  });

  it('an unknown status is titled but never renamed into a known one', () => {
    assert.equal(statusLabel('inprogress'), 'Inprogress');
    assert.equal(statusTone('inprogress'), 'neutral');
    assert.equal(statusLabel(''), 'Unknown');
  });

  it('one tone per status family', () => {
    assert.equal(statusTone('running'), 'running');
    assert.equal(statusTone('blocked'), 'blocked');
    assert.equal(statusTone('review'), 'attention');
    assert.equal(statusTone('scheduled'), 'attention');
    assert.equal(statusTone('done'), 'done');
    assert.equal(statusTone('todo'), 'neutral');
  });
});

describe('columns', () => {
  it('keeps the PC order and includes empty columns', () => {
    const columns = groupByStatus([task({ status: 'todo' }), task({ id: 't_x', status: 'done' })]);
    assert.deepEqual(columns.map((c) => c.status), [...STATUS_ORDER]);
    assert.equal(columns.find((c) => c.status === 'todo')?.tasks.length, 1);
    assert.equal(columns.find((c) => c.status === 'running')?.tasks.length, 0);
  });

  it('a card with an unknown status gets its own column instead of being dropped', () => {
    const columns = groupByStatus([task({ status: 'inprogress' })], STATUS_ORDER, { inprogress: 1 });
    const last = columns[columns.length - 1];
    assert.equal(last.status, 'inprogress');
    assert.equal(last.label, 'Inprogress');
    assert.equal(last.tasks.length, 1);
    assert.equal(last.total, 1);
  });

  it('column totals come from the PC counts, not the filtered page', () => {
    const columns = groupByStatus([task({ status: 'running' })], STATUS_ORDER, { running: 7, todo: 3 });
    assert.equal(columns.find((c) => c.status === 'running')?.total, 7);
  });
});

describe('card details', () => {
  it('priority is only shown when the card actually has one', () => {
    assert.equal(priorityLabel(50), 'P50');
    assert.equal(priorityLabel(0), null);
    assert.equal(priorityLabel(null), null);
  });

  it('a high-ranked card reads loud, a regular one calm, an unranked one not at all', () => {
    assert.equal(priorityTone(95), 'high');
    assert.equal(priorityTone(90), 'high');
    assert.equal(priorityTone(89), 'medium');
    assert.equal(priorityTone(50), 'medium');
    assert.equal(priorityTone(49), 'low');
    assert.equal(priorityTone(0), null);
    assert.equal(priorityTone(null), null);
    assert.equal(priorityTone(Number.NaN), null);
  });

  it('the comment counter reads in the card’s own words and hides an empty thread', () => {
    assert.equal(commentsLabel(3), '3 comments');
    assert.equal(commentsLabel(1), '1 comment');
    assert.equal(commentsLabel(0), null);
    assert.equal(commentsLabel(null), null);
    assert.equal(commentsLabel(Number.NaN), null);
  });

  it('the update distance comes from the PC stamp', () => {
    assert.equal(updatedLabel('2026-11-19T09:00:00-05:00', NOW), '3h ago');
    assert.equal(updatedLabel('2026-11-19T11:59:50-05:00', NOW), 'just now');
    assert.equal(updatedLabel(null, NOW), '');
    assert.equal(updatedLabel('nonsense', NOW), '');
  });

  it('links read as parents and subtasks', () => {
    assert.equal(linksLabel(task()), '1 parent · 2 subtasks');
    assert.equal(linksLabel(task({ parent_count: 2, child_count: 0 })), '2 parents');
    assert.equal(linksLabel(task({ parent_count: 0, child_count: 1 })), '1 subtask');
    assert.equal(linksLabel(task({ parent_count: 0, child_count: 0 })), null);
  });

  it('the board total leaves archived cards out', () => {
    assert.equal(totalCards({ todo: 2, running: 1, done: 5, archived: 4 }), 8);
    assert.equal(totalCards({}), 0);
  });
});
