/**
 * The phone's cache of the owner's `user/*.md` facts. The PC stays the truth (state.db / brain vault); the phone
 * holds a trimmed read-only copy so the talk works with no link. Pure: the storage is injected.
 *
 * Rule: a failed refresh never empties the cache. Only a successful answer replaces it — and an answer that says
 * "this PC has no vault" replaces nothing either (a PC without a vault is not the owner deleting their memory).
 */
import type { MemoryUserResponse } from '../bridge/types';
import type { MemoryFact } from './types';

export interface FactsStore {
  load(): Promise<string | null>;
  save(raw: string): Promise<void>;
}

interface Cached {
  rev: string;
  at: number;
  facts: MemoryFact[];
}

function parse(raw: string | null): Cached | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Cached>;
    if (!v || typeof v.rev !== 'string' || !Array.isArray(v.facts)) return null;
    const facts: MemoryFact[] = [];
    for (const f of v.facts) {
      if (!f || typeof f.id !== 'string' || typeof f.text !== 'string') continue;
      facts.push({ id: f.id, title: typeof f.title === 'string' ? f.title : '', text: f.text, pinned: f.pinned === true, date: typeof f.date === 'string' ? f.date : null });
    }
    return { rev: v.rev, at: typeof v.at === 'number' ? v.at : 0, facts };
  } catch {
    return null;
  }
}

export function factsFromResponse(r: MemoryUserResponse): MemoryFact[] {
  return r.items.map((i) => ({ id: i.id, title: i.title, text: i.text, pinned: i.pinned, date: i.date }));
}

export class FactsCache {
  private cached: Cached | null = null;
  private loaded = false;

  constructor(
    private readonly store: FactsStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** What is cached (empty before the first successful refresh). Never throws. */
  async get(): Promise<MemoryFact[]> {
    if (!this.loaded) {
      try {
        this.cached = parse(await this.store.load());
      } catch {
        this.cached = null;
      }
      this.loaded = true;
    }
    return this.cached?.facts ?? [];
  }

  /**
   * Pull the PC's list. Returns the facts to use (fresh, or the cached ones when the PC cannot answer) and whether
   * they changed. Never throws.
   */
  async refresh(fetchFacts: () => Promise<MemoryUserResponse>): Promise<{ facts: MemoryFact[]; changed: boolean; fresh: boolean }> {
    const before = await this.get();
    let res: MemoryUserResponse;
    try {
      res = await fetchFacts();
    } catch {
      return { facts: before, changed: false, fresh: false };
    }
    if (!res.available) return { facts: before, changed: false, fresh: true };
    if (this.cached && this.cached.rev === res.rev) return { facts: before, changed: false, fresh: true };
    const facts = factsFromResponse(res);
    this.cached = { rev: res.rev, at: this.now(), facts };
    try {
      await this.store.save(JSON.stringify(this.cached));
    } catch {
      /* the in-memory copy still serves this run */
    }
    return { facts, changed: true, fresh: true };
  }
}
