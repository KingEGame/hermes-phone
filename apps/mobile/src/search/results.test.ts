import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { groupSearchHits, plainSnippet, snippetSpans } from './results';
import type { SearchHit } from '../bridge/types';

const hit = (over: Partial<SearchHit> = {}): SearchHit => ({
  sessionId: 's1',
  messageId: 1,
  role: 'assistant',
  snippet: '<mark>поиск</mark> по сессиям',
  title: 'Session one',
  source: 'desktop',
  createdAt: '2026-11-19T10:00:00Z',
  ...over,
});

describe('snippet markup', () => {
  it('keeps a snippet without markers as one plain span', () => {
    assert.deepEqual(snippetSpans('no match here'), [{ text: 'no match here', match: false }]);
  });

  it('marks the matched part and keeps the surrounding text', () => {
    assert.deepEqual(snippetSpans('…пере<mark>запустил</mark> сервер…'), [
      { text: '…пере', match: false },
      { text: 'запустил', match: true },
      { text: ' сервер…', match: false },
    ]);
  });

  it('handles several matches in one snippet', () => {
    assert.deepEqual(snippetSpans('<mark>a</mark> + <mark>b</mark>'), [
      { text: 'a', match: true },
      { text: ' + ', match: false },
      { text: 'b', match: true },
    ]);
  });

  it('never drops characters on an unbalanced marker', () => {
    assert.deepEqual(snippetSpans('tail<mark>open'), [{ text: 'tail', match: false }, { text: 'open', match: true }]);
    assert.deepEqual(snippetSpans('stray </mark> close'), [{ text: 'stray </mark> close', match: false }]);
  });

  it('treats empty snippets as no spans', () => {
    assert.deepEqual(snippetSpans(''), []);
    assert.deepEqual(snippetSpans(null), []);
    assert.deepEqual(snippetSpans(undefined), []);
  });

  it('strips markers for labels', () => {
    assert.equal(plainSnippet('a <mark>b</mark> c'), 'a b c');
    assert.equal(plainSnippet(null), '');
  });
});

describe('grouping hits by session', () => {
  it('keeps the PC relevance order of sessions and hits', () => {
    const groups = groupSearchHits([
      hit({ sessionId: 's2', messageId: 20, title: 'Second' }),
      hit({ sessionId: 's1', messageId: 11, title: 'First' }),
      hit({ sessionId: 's2', messageId: 21, title: 'Second' }),
    ]);
    assert.deepEqual(groups.map((g) => g.sessionId), ['s2', 's1']);
    assert.deepEqual(groups[0]!.hits.map((h) => h.messageId), [20, 21]);
    assert.equal(groups[0]!.title, 'Second');
  });

  it('carries the project of the session and the newest hit time', () => {
    const groups = groupSearchHits([
      hit({
        sessionId: 'p1',
        messageId: 1,
        createdAt: '2026-11-18T10:00:00Z',
        project: { slug: 'hermes_phone', name: 'Hermes Phone' },
      }),
      hit({ sessionId: 'p1', messageId: 2, createdAt: '2026-11-19T10:00:00Z' }),
    ]);
    assert.deepEqual(groups[0]!.project, { slug: 'hermes_phone', name: 'Hermes Phone' });
    assert.equal(groups[0]!.updatedAt, '2026-11-19T10:00:00Z');
  });

  it('falls back to the session id and tolerates unparseable times', () => {
    const groups = groupSearchHits([hit({ title: '', sessionId: 's9', createdAt: 'nope' })]);
    assert.equal(groups[0]!.title, 's9');
    assert.equal(groups[0]!.updatedAt, 'nope');
    assert.equal(groups[0]!.project, null);
  });

  it('returns no groups for no hits', () => {
    assert.deepEqual(groupSearchHits([]), []);
  });
});
