/**
 * Offline outbox of the phone's own Mate: everything that needs the PC (a task, a PC tool, something to remember)
 * waits here while there is no link, in order, and goes out when the link is back. Pure — the store is injected
 * (`outbox.device.ts` binds it to SecureStore-free AsyncStorage-like storage), the clock is a parameter.
 *
 * "state.db is the truth": the phone never writes the PC's history itself. What it queues is TEXT for the PC to
 * act on through its normal paths (a chat message / a triage card); once delivered the item is gone from here.
 */
import type { Route } from './types';

export type OutboxKind = 'pc_task' | 'pc_tool' | 'remember';

export interface OutboxItem {
  /** Stable id: a retry after a crash must not duplicate the item on the PC (used as `clientMessageId`). */
  id: string;
  kind: OutboxKind;
  text: string;
  tool?: string;
  board?: boolean;
  createdAt: number;
  attempts: number;
  lastError?: string;
}

export const OUTBOX_LIMITS = {
  /** Oldest items are dropped beyond this (and reported). */
  maxItems: 40,
  /** A task older than this is stale: the owner no longer remembers asking. */
  maxAgeMs: 3 * 24 * 3600_000,
  /** The same text again within this window is the same request. */
  dedupeMs: 5 * 60_000,
} as const;

export interface OutboxStore {
  load(): Promise<string | null>;
  save(raw: string): Promise<void>;
}

export const memoryStore = (initial: string | null = null): OutboxStore & { raw: string | null } => {
  const s = { raw: initial, load: async () => s.raw, save: async (raw: string) => void (s.raw = raw) };
  return s;
};

export function itemFromRoute(route: Route, id: string, now: number): OutboxItem | null {
  if (route.route === 'reply' || !route.task) return null;
  return {
    id,
    kind: route.route,
    text: route.task,
    tool: route.route === 'pc_tool' ? route.tool : undefined,
    board: route.route === 'pc_task' && route.board ? true : undefined,
    createdAt: now,
    attempts: 0,
  };
}

export function parseItems(raw: string | null): OutboxItem[] {
  if (!raw) return [];
  try {
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const out: OutboxItem[] = [];
    for (const v of arr) {
      if (!v || typeof v !== 'object') continue;
      const o = v as Record<string, unknown>;
      const kind = o.kind;
      if (kind !== 'pc_task' && kind !== 'pc_tool' && kind !== 'remember') continue;
      if (typeof o.id !== 'string' || typeof o.text !== 'string' || !o.text) continue;
      out.push({
        id: o.id,
        kind,
        text: o.text,
        tool: typeof o.tool === 'string' ? o.tool : undefined,
        board: o.board === true ? true : undefined,
        createdAt: typeof o.createdAt === 'number' ? o.createdAt : 0,
        attempts: typeof o.attempts === 'number' ? o.attempts : 0,
        lastError: typeof o.lastError === 'string' ? o.lastError : undefined,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Result of delivering one item. `retry` = the PC could not be reached (try later); `rejected` = it will never take it. */
export type Delivery = 'sent' | 'retry' | 'rejected';

export interface FlushReport {
  sent: OutboxItem[];
  rejected: OutboxItem[];
  /** Still waiting. */
  left: number;
  /** The link was lost during the flush (the rest was not tried). */
  stopped: boolean;
}

export class MateOutbox {
  private items: OutboxItem[] = [];
  private loaded = false;
  private flushing: Promise<FlushReport> | null = null;

  constructor(
    private readonly store: OutboxStore,
    private readonly now: () => number = Date.now,
  ) {}

  private async ensure(): Promise<void> {
    if (this.loaded) return;
    this.items = parseItems(await this.store.load());
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    await this.store.save(JSON.stringify(this.items));
  }

  /** Drop what is too old. Returns what was dropped. */
  private expire(): OutboxItem[] {
    const cutoff = this.now() - OUTBOX_LIMITS.maxAgeMs;
    const dropped = this.items.filter((i) => i.createdAt < cutoff);
    if (dropped.length) this.items = this.items.filter((i) => i.createdAt >= cutoff);
    return dropped;
  }

  async list(): Promise<OutboxItem[]> {
    await this.ensure();
    this.expire();
    return this.items.map((i) => ({ ...i }));
  }

  async size(): Promise<number> {
    return (await this.list()).length;
  }

  /**
   * Queue an item. The same kind+text within {@link OUTBOX_LIMITS.dedupeMs} is the same request (the owner repeated
   * themselves, or the model routed twice): the first stays, `duplicate: true`. Over the cap the OLDEST goes.
   */
  async add(item: OutboxItem): Promise<{ queued: boolean; duplicate: boolean; dropped: OutboxItem[] }> {
    await this.ensure();
    const dropped = this.expire();
    const dup = this.items.find(
      (i) => i.kind === item.kind && i.tool === item.tool && i.text === item.text && item.createdAt - i.createdAt < OUTBOX_LIMITS.dedupeMs,
    );
    if (dup) {
      await this.persist();
      return { queued: false, duplicate: true, dropped };
    }
    this.items.push(item);
    while (this.items.length > OUTBOX_LIMITS.maxItems) dropped.push(this.items.shift() as OutboxItem);
    await this.persist();
    return { queued: true, duplicate: false, dropped };
  }

  /**
   * Deliver everything in order. A `retry` stops the run (order matters: "do X" then "cancel X"), a `rejected` item
   * is dropped and the run goes on. Concurrent calls share one run.
   */
  flush(deliver: (item: OutboxItem) => Promise<Delivery>): Promise<FlushReport> {
    if (this.flushing) return this.flushing;
    const run = (async (): Promise<FlushReport> => {
      await this.ensure();
      this.expire();
      const report: FlushReport = { sent: [], rejected: [], left: 0, stopped: false };
      while (this.items.length) {
        const item = this.items[0];
        let outcome: Delivery;
        try {
          outcome = await deliver(item);
        } catch (err) {
          outcome = 'retry';
          item.lastError = err instanceof Error ? err.message.slice(0, 120) : 'error';
        }
        if (outcome === 'sent') {
          this.items.shift();
          report.sent.push(item);
        } else if (outcome === 'rejected') {
          // The PC answered "no, never" (a 4xx about the item itself): keeping it would block the queue forever.
          this.items.shift();
          item.attempts += 1;
          report.rejected.push(item);
        } else {
          // PC unreachable: not the item's fault, nothing is counted against it; try again on the next link.
          report.stopped = true;
          break;
        }
        await this.persist();
      }
      report.left = this.items.length;
      await this.persist();
      return report;
    })().finally(() => {
      this.flushing = null;
    });
    this.flushing = run;
    return run;
  }
}
