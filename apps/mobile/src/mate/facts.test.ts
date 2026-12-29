import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MemoryUserResponse } from '../bridge/types';
import { FactsCache, factsFromResponse, type FactsStore } from './facts';
import { newPcReplies } from './pcReply';

const res = (rev: string, ...texts: string[]): MemoryUserResponse => ({
  rev,
  available: true,
  items: texts.map((t, i) => ({ id: `u${i}`, title: t.slice(0, 10), text: t, date: '2026-11-01', pinned: i === 0 })),
});

function mem(initial: string | null = null): FactsStore & { raw: string | null; saves: number; failSave: boolean } {
  const s = {
    raw: initial,
    saves: 0,
    failSave: false,
    load: async () => s.raw,
    save: async (raw: string) => {
      if (s.failSave) throw new Error('disk full');
      s.raw = raw;
      s.saves += 1;
    },
  };
  return s;
}

describe('facts cache: the PC is the truth, the phone keeps a read-only copy', () => {
  it('first refresh stores the facts; the next run starts from the stored copy with no link', async () => {
    const store = mem();
    const a = new FactsCache(store);
    const r = await a.refresh(async () => res('r1', 'Любит чай', 'Живёт в Лиссабоне'));
    assert.equal(r.changed, true);
    assert.deepEqual(r.facts.map((f) => f.text), ['Любит чай', 'Живёт в Лиссабоне']);
    assert.equal(r.facts[0].pinned, true);
    const b = new FactsCache(store); // app restart
    assert.deepEqual((await b.get()).map((f) => f.text), ['Любит чай', 'Живёт в Лиссабоне']);
  });

  it('the same rev is not rewritten', async () => {
    const store = mem();
    const c = new FactsCache(store);
    await c.refresh(async () => res('r1', 'а'));
    const again = await c.refresh(async () => res('r1', 'а'));
    assert.equal(again.changed, false);
    assert.equal(store.saves, 1);
  });

  it('a new rev replaces the copy', async () => {
    const c = new FactsCache(mem());
    await c.refresh(async () => res('r1', 'старое'));
    const r = await c.refresh(async () => res('r2', 'новое'));
    assert.equal(r.changed, true);
    assert.deepEqual((await c.get()).map((f) => f.text), ['новое']);
  });

  it('a failed refresh (PC off) keeps the cache and says it is not fresh', async () => {
    const c = new FactsCache(mem());
    await c.refresh(async () => res('r1', 'факт'));
    const r = await c.refresh(async () => {
      throw new Error('UNREACHABLE');
    });
    assert.deepEqual(r, { facts: (await c.get()), changed: false, fresh: false });
    assert.equal(r.facts.length, 1);
  });

  it('a PC with no vault does not wipe the phone’s copy', async () => {
    const c = new FactsCache(mem());
    await c.refresh(async () => res('r1', 'факт'));
    const r = await c.refresh(async () => ({ items: [], rev: '', available: false }));
    assert.equal(r.facts.length, 1);
    assert.equal(r.changed, false);
  });

  it('an empty list from a PC that HAS a vault is the truth (the owner deleted their notes)', async () => {
    const c = new FactsCache(mem());
    await c.refresh(async () => res('r1', 'факт'));
    const r = await c.refresh(async () => ({ items: [], rev: 'r2', available: true }));
    assert.equal(r.changed, true);
    assert.deepEqual(r.facts, []);
  });

  it('a corrupt stored copy is an empty cache; a store that cannot save still serves this run', async () => {
    for (const raw of ['{', 'null', '{"rev":1}', '{"rev":"x","facts":"no"}']) assert.deepEqual(await new FactsCache(mem(raw)).get(), [], raw);
    const store = mem();
    store.failSave = true;
    const c = new FactsCache(store);
    const r = await c.refresh(async () => res('r1', 'факт'));
    assert.equal(r.facts.length, 1);
  });

  it('maps the PC response one to one', () => {
    assert.deepEqual(factsFromResponse(res('r', 'а')), [{ id: 'u0', title: 'а', text: 'а', pinned: true, date: '2026-11-01' }]);
  });
});

describe('pc replies to read out', () => {
  const m = (id: number, role: string, content: string, toolCalls: string[] | null = null) => ({ id, role, content, toolCalls });

  it('only final assistant answers newer than the mark, oldest first', () => {
    const lines = [
      m(1, 'user', 'Задача от Mate с телефона: собери'),
      m(2, 'assistant', 'Запускаю сборку', ['terminal']),
      m(3, 'tool', 'ok'),
      m(4, 'assistant', 'Сборка готова.'),
      m(5, 'assistant', '   '),
      m(6, 'assistant', 'Поставил на телефон.'),
    ];
    assert.deepEqual(newPcReplies(lines, 0).map((l) => l.id), [4, 6]);
    assert.deepEqual(newPcReplies(lines, 4).map((l) => l.id), [6]);
    assert.deepEqual(newPcReplies(lines, 6), []);
  });

  it('tool-call details also mark an in-between turn', () => {
    assert.deepEqual(newPcReplies([{ id: 1, role: 'assistant', content: 'делаю', toolDetails: [{}] }], 0), []);
  });
});
