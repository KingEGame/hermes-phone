import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAutoGroups, groupLabel, isAuto } from './autoGroups';
import type { Session } from './types';

const s = (id: string, source: string, title: string, updatedAt = '2026-12-01T00:00:00Z'): Session =>
  ({ id, source, title, updatedAt, startedAt: updatedAt, status: 'idle' }) as unknown as Session;

test('groupLabel takes the stable head of a title', () => {
  assert.equal(groupLabel('LocalModel research: check and report · 12:00'), 'LocalModel research');
  assert.equal(groupLabel('[LocalModel] skeptic Published X'), '[LocalModel] skeptic Published');
  assert.equal(groupLabel(''), 'Untitled');
});

test('buildAutoGroups groups only auto sources and counts', () => {
  const g = buildAutoGroups([
    s('1', 'cron', 'LocalModel research: a'),
    s('2', 'cron', 'LocalModel research: b', '2026-12-02T00:00:00Z'),
    s('3', 'phone', 'Hello'),
  ]);
  assert.equal(g.length, 1);
  assert.equal(g[0].count, 2);
  assert.equal(g[0].latest, '2026-12-02T00:00:00Z');
  assert.equal(isAuto(s('3', 'phone', 'x')), false);
});
