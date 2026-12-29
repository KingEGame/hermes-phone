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
  /** Failed tries because the PC answered with an error (5xx, busy, rate limit). */
  attempts: number;
  /** Why the last try failed: `needs_pairing` (401/403) or `pc_error` (the PC answered with an error). */
  lastError?: string;
  /** The PC asked to wait: no try before this time. */
  nextAttemptAt?: number;
}

export const OUTBOX_LIMITS = {
  /** Oldest items are dropped beyond this (and reported). */
  maxItems: 40,
  /** A task older than this is stale: the owner no longer remembers asking. */
  maxAgeMs: 3 * 24 * 3600_000,
  /** The same text again within this window is the same request. */
  dedupeMs: 5 * 60_000,
  /** Wait after the first PC error; doubles per failed attempt. */
  backoffBaseMs: 30_000,
  backoffMaxMs: 30 * 60_000,
} as const;

/** How long the head of the queue waits after its `attempts`-th failed try (30 s, 60 s, 120 s … capped). */
export function backoffMs(attempts: number): number {
  return Math.min(OUTBOX_LIMITS.backoffBaseMs * 2 ** Math.max(0, attempts - 1), OUTBOX_LIMITS.backoffMaxMs);
}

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
        nextAttemptAt: typeof o.nextAttemptAt === 'number' ? o.nextAttemptAt : undefined,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Result of delivering one item:
 * - `retry`    — the PC was not reached (no link, no answer): try on the next link;
 * - `pairing`  — the PC refuses this phone (401/403): the phone must be paired again;
 * - `backoff`  — the PC answered with an error (5xx, busy, rate limit): try later, counted;
 * - `rejected` — the PC will never take this item (a 4xx about the item itself);
 * - `sent`     — delivered.
 */
export type Delivery = 'sent' | 'retry' | 'rejected' | 'pairing' | 'backoff';

/** Why a flush stopped early: no link, the PC refuses the phone, or the PC asked to wait. */
export type StopReason = 'link' | 'pairing' | 'backoff';

export interface FlushReport {
  sent: OutboxItem[];
  rejected: OutboxItem[];
  /** Dropped as stale (older than three days) since the last report — never silently. */
  dropped: OutboxItem[];
  /** Still waiting. */
  left: number;
  /** The run stopped before the end (the rest was not tried). */
  stopped: boolean;
  /** Why it stopped, and the item it stopped on. */
  stop: { reason: StopReason; item: OutboxItem } | null;
}

export class MateOutbox {
  private items: OutboxItem[] = [];
  private loaded = false;
  private flushing: Promise<FlushReport> | null = null;
  /** Dropped by `expire()` and not yet reported by an `add()` or a flush. */
  private dropped: OutboxItem[] = [];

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

  /** Drop what is too old; it stays in `dropped` until a report takes it. */
  private expire(): void {
    const cutoff = this.now() - OUTBOX_LIMITS.maxAgeMs;
    const stale = this.items.filter((i) => i.createdAt < cutoff);
    if (stale.length) {
      this.items = this.items.filter((i) => i.createdAt >= cutoff);
      this.dropped.push(...stale);
    }
  }

  private takeDropped(): OutboxItem[] {
    const out = this.dropped;
    this.dropped = [];
    return out;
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
    this.expire();
    const dup = this.items.find(
      (i) => i.kind === item.kind && i.tool === item.tool && i.text === item.text && item.createdAt - i.createdAt < OUTBOX_LIMITS.dedupeMs,
    );
    if (dup) {
      await this.persist();
      return { queued: false, duplicate: true, dropped: this.takeDropped() };
    }
    this.items.push(item);
    const dropped = this.takeDropped();
    while (this.items.length > OUTBOX_LIMITS.maxItems) dropped.push(this.items.shift() as OutboxItem);
    await this.persist();
    return { queued: true, duplicate: false, dropped };
  }

  /**
   * Deliver everything in order. A `retry`, `pairing` or `backoff` stops the run (order matters: "do X" then "cancel
   * X"); a `rejected` item is dropped and the run goes on. A head item inside its backoff window stops the run
   * without a request. Concurrent calls share one run.
   */
  flush(deliver: (item: OutboxItem) => Promise<Delivery>): Promise<FlushReport> {
    if (this.flushing) return this.flushing;
    const run = (async (): Promise<FlushReport> => {
      await this.ensure();
      this.expire();
      const report: FlushReport = { sent: [], rejected: [], dropped: this.takeDropped(), left: 0, stopped: false, stop: null };
      const stopOn = (reason: StopReason, item: OutboxItem): void => {
        report.stopped = true;
        report.stop = { reason, item };
      };
      while (this.items.length) {
        const item = this.items[0];
        if (item.nextAttemptAt !== undefined && item.nextAttemptAt > this.now()) {
          stopOn('backoff', item);
          break;
        }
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
          // Nothing is lost and nothing is counted for a missing link. The PC's own answers are recorded on the item:
          // a refused phone (pairing) waits for a new pairing; an error answer (backoff) waits and is counted.
          if (outcome === 'pairing') {
            item.lastError = 'needs_pairing';
            stopOn('pairing', item);
          } else if (outcome === 'backoff') {
            item.attempts += 1;
            item.lastError = 'pc_error';
            item.nextAttemptAt = this.now() + backoffMs(item.attempts);
            stopOn('backoff', item);
          } else {
            stopOn('link', item);
          }
          await this.persist();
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
