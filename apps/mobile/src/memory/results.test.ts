import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  memoryDateLabel,
  memoryMeta,
  parseMemoryResponse,
  toMemoryCards,
  type MemoryCard,
} from './results';

const hit = (over: Record<string, unknown> = {}) => ({
  id: 'user-abc',
  scope: 'user',
  project: null,
  date: '2026-11-18',
  title: 'The owner keeps the notes on the PC.',
  snippet: 'the <mark>lighthouse</mark> note',
  pinned: true,
  ...over,
});

describe('date labels', () => {
  it('formats a calendar day without a timezone hop', () => {
    assert.equal(memoryDateLabel('2026-11-18'), '18 Nov 2026');
    assert.equal(memoryDateLabel('2026-01-01'), '1 Jan 2026');
    assert.equal(memoryDateLabel('2026-12-31'), '31 Dec 2026');
  });

  it('returns nothing for a missing or malformed day', () => {
    assert.equal(memoryDateLabel(null), '');
    assert.equal(memoryDateLabel(undefined), '');
    assert.equal(memoryDateLabel(''), '');
    assert.equal(memoryDateLabel('2026-11-18T10:00:00Z'), '');
    assert.equal(memoryDateLabel('18.11.2026'), '');
    assert.equal(memoryDateLabel('2026-13-40'), '');
  });
});

describe('parsing the PC answer', () => {
  it('keeps the fields a card renders', () => {
    const page = parseMemoryResponse({ q: 'lighthouse', available: true, items: [hit()] });
    assert.equal(page.q, 'lighthouse');
    assert.equal(page.available, true);
    assert.deepEqual(page.items[0], {
      id: 'user-abc',
      scope: 'user',
      project: null,
      date: '2026-11-18',
      title: 'The owner keeps the notes on the PC.',
      snippet: 'the <mark>lighthouse</mark> note',
      pinned: true,
    });
  });

  it('treats a half-arrived answer as no results rather than crashing', () => {
    assert.deepEqual(parseMemoryResponse(null), { items: [], q: '', available: true });
    assert.deepEqual(parseMemoryResponse('nope'), { items: [], q: '', available: true });
    assert.deepEqual(parseMemoryResponse({ items: 'many' }).items, []);
  });

  it('drops notes that carry no id or no text', () => {
    const page = parseMemoryResponse({ items: [hit({ id: '' }), hit({ id: 'ok', snippet: '' }), hit({ id: 'good' })] });
    assert.deepEqual(page.items.map((i) => i.id), ['good']);
  });

  it('falls back when a title is blank and rejects a malformed date', () => {
    const page = parseMemoryResponse({ items: [hit({ title: '  ', date: 'yesterday' })] });
    assert.equal(page.items[0].title, 'user-abc');
    assert.equal(page.items[0].date, null);
  });

  it('only an explicit available:false means "no memory on this PC"', () => {
    assert.equal(parseMemoryResponse({ available: false }).available, false);
    assert.equal(parseMemoryResponse({ available: 'nope' }).available, true);
    assert.equal(parseMemoryResponse({ items: [hit()] }).available, true);
  });

  it('keeps a project ref only when it is an object', () => {
    const page = parseMemoryResponse({
      items: [hit({ project: { slug: 'demo', name: 'Demo' } }), hit({ id: 'b', project: 'demo' })],
    });
    assert.deepEqual(page.items[0].project, { slug: 'demo', name: 'Demo' });
    assert.equal(page.items[1].project, null);
  });
});

describe('cards', () => {
  it('splits the marked snippet into spans and labels the project', () => {
    const page = parseMemoryResponse({
      items: [hit({ scope: 'project', project: { slug: 'demo', name: 'Demo Project' } })],
    });
    const [card] = toMemoryCards(page);
    assert.equal(card.project, 'Demo Project');
    assert.deepEqual(card.spans, [
      { text: 'the ', match: false },
      { text: 'lighthouse', match: true },
      { text: ' note', match: false },
    ]);
    assert.equal(card.dateLabel, '18 Nov 2026');
    assert.equal(memoryMeta(card), 'Pinned · Demo Project · 18 Nov 2026');
  });

  it('names a fact that belongs to no project as being about the owner', () => {
    const [userCard] = toMemoryCards(parseMemoryResponse({ items: [hit({ pinned: false })] }));
    assert.equal(memoryMeta(userCard), 'About you · 18 Nov 2026');
  });

  it('keeps the PC order and drops a repeated note', () => {
    const page = parseMemoryResponse({ items: [hit({ id: 'a' }), hit({ id: 'b' }), hit({ id: 'a', snippet: 'x' })] });
    assert.deepEqual(toMemoryCards(page).map((c) => c.id), ['a', 'b']);
  });

  it('uses the slug when the PC sent no project name', () => {
    const [card] = toMemoryCards(parseMemoryResponse({ items: [hit({ project: { slug: 'hermes_phone' } })] }));
    assert.equal(card.project, 'hermes_phone');
  });

  it('has a meta line even when the note has no project and no date', () => {
    const [card] = toMemoryCards(parseMemoryResponse({ items: [hit({ scope: 'project', date: null })] }));
    assert.equal(memoryMeta(card), 'Pinned · Memory');
  });
});
