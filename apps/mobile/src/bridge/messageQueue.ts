/**
 * Offline message queue — what the phone holds while the PC is away.
 *
 * Everything here is pure (no React, no SQLite, no network): the durable adapter lives in
 * `messageQueueStore.ts` and React only renders the resulting `mirror.outbox` list. That keeps
 * ordering, dedup, TTL and the flush protocol unit-testable without a device.
 *
 * Rules the queue keeps:
 *  - one entry per `clientMessageId` (a retry replaces, never duplicates);
 *  - delivery strictly in creation order, one at a time, so the PC sees the same order the user typed;
 *  - the id rides every attempt, so a message that did land is dropped by the PC instead of being doubled;
 *  - nothing lives longer than QUEUE_TTL_MS, and the queue never grows past QUEUE_MAX.
 */
import type { OutboxItem, OutboxState } from './mirror';

/** Same shape the chat renders; `state` gains `queued` for "waiting for the PC". */
export type QueuedMessage = OutboxItem;

/** What a delivery attempt needs — a full queue entry satisfies it. */
export type QueueItem = Pick<
  QueuedMessage,
  'clientMessageId' | 'chatId' | 'sessionId' | 'text' | 'attachments'
>;

export const QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
export const QUEUE_MAX = 50;

/** Deliverable entries, oldest first. `Array#sort` is stable, so equal stamps keep insertion order. */
export function pendingInOrder(list: QueuedMessage[]): QueuedMessage[] {
  return list.filter((o) => o.state === 'queued').sort((a, b) => a.createdAt - b.createdAt);
}

export function nextQueued(list: QueuedMessage[]): QueuedMessage | null {
  return pendingInOrder(list)[0] ?? null;
}

export function findQueued(list: QueuedMessage[], clientMessageId: string): QueuedMessage | undefined {
  return list.find((o) => o.clientMessageId === clientMessageId);
}

/**
 * Insert or replace by `clientMessageId`. The first write owns `createdAt`/`afterId`/`attempts`:
 * re-queuing a retry must not push the message to the back of the line.
 */
export function upsertQueued(
  list: QueuedMessage[],
  item: QueuedMessage,
  now = Date.now(),
): QueuedMessage[] {
  const prev = findQueued(list, item.clientMessageId);
  const entry: QueuedMessage = {
    ...item,
    createdAt: prev?.createdAt ?? item.createdAt ?? now,
    afterId: prev?.afterId ?? item.afterId ?? 0,
    attempts: prev?.attempts ?? item.attempts ?? 0,
  };
  const rest = list.filter((o) => o.clientMessageId !== item.clientMessageId);
  return [...rest, entry];
}

export function removeQueued(list: QueuedMessage[], clientMessageId: string): QueuedMessage[] {
  return list.filter((o) => o.clientMessageId !== clientMessageId);
}

export interface PruneResult {
  list: QueuedMessage[];
  /** Entries the caller should forget (expired by TTL, or pushed out by the size cap). */
  dropped: QueuedMessage[];
}

/** TTL first, then the size cap (oldest go first). */
export function pruneQueue(
  list: QueuedMessage[],
  now = Date.now(),
  ttlMs = QUEUE_TTL_MS,
  max = QUEUE_MAX,
): PruneResult {
  const dropped: QueuedMessage[] = [];
  let kept = list.filter((o) => {
    if (now - o.createdAt <= ttlMs) return true;
    dropped.push(o);
    return false;
  });
  if (kept.length > max) {
    const oldest = [...kept].sort((a, b) => a.createdAt - b.createdAt).slice(0, kept.length - max);
    const excess = new Set(oldest.map((o) => o.clientMessageId));
    dropped.push(...kept.filter((o) => excess.has(o.clientMessageId)));
    kept = kept.filter((o) => !excess.has(o.clientMessageId));
  }
  return { list: kept, dropped };
}

/**
 * What the app shows after a cold start: an entry persisted mid-flight was never acknowledged, so it
 * goes back to `queued` and will be delivered (idempotently) on the next hello.
 */
export function restoreQueue(rows: QueuedMessage[], now = Date.now()): QueuedMessage[] {
  const revived = rows.map((r) => (r.state === 'sending' ? { ...r, state: 'queued' as OutboxState } : r));
  return pruneQueue(revived, now).list;
}

export type DeliveryResult = { ok: true } | { ok: false; offline: boolean; error?: string };

export interface FlushOutcome {
  /** The queue after the run (mirrors what the React state was told through `onPatch`). */
  list: QueuedMessage[];
  sent: number;
  failed: number;
  /** A transport failure stopped the run — everything left stays queued, order intact. */
  halted: boolean;
}

/**
 * Deliver queued messages oldest-first, one at a time.
 *
 * A transport failure (`offline`) halts the run instead of skipping ahead: the next message must not
 * overtake the one the PC never got. A permanent rejection (`failed`) is marked for the user and the
 * run continues — order only matters for messages the PC can still accept.
 */
export async function flushQueue(
  list: QueuedMessage[],
  deliver: (item: QueuedMessage) => Promise<DeliveryResult>,
  onPatch?: (clientMessageId: string, state: OutboxState, error?: string) => void,
): Promise<FlushOutcome> {
  let rest = [...list];
  const patch = (clientMessageId: string, state: OutboxState, error?: string) => {
    rest = rest.map((o) => {
      if (o.clientMessageId !== clientMessageId) return o;
      const attempts = state === 'sending' && o.state !== 'sending' ? o.attempts + 1 : o.attempts;
      return { ...o, state, attempts, error: state === 'failed' ? error : undefined };
    });
    onPatch?.(clientMessageId, state, error);
  };

  let sent = 0;
  let failed = 0;
  let halted = false;
  const seen = new Set<string>();

  for (const item of pendingInOrder(rest)) {
    if (seen.has(item.clientMessageId)) continue;
    seen.add(item.clientMessageId);
    const current = findQueued(rest, item.clientMessageId);
    if (!current || current.state !== 'queued') continue;

    patch(current.clientMessageId, 'sending');
    const res = await deliver({
      ...current,
      state: 'sending',
      attempts: current.attempts + 1,
    });
    if (res.ok) {
      patch(current.clientMessageId, 'sent');
      sent++;
      continue;
    }
    if (res.offline) {
      patch(current.clientMessageId, 'queued');
      halted = true;
      break;
    }
    patch(current.clientMessageId, 'failed', res.error ?? 'Not sent');
    failed++;
  }

  return { list: rest, sent, failed, halted };
}

/** In-memory queue store — the shape the SQLite adapter implements, for tests and live checks. */
export interface QueueStore {
  load(hubKey: string): Promise<QueuedMessage[]>;
  save(hubKey: string, rows: QueuedMessage[]): Promise<void>;
}

const copy = (o: QueuedMessage): QueuedMessage => ({
  ...o,
  attachments: o.attachments ? o.attachments.map((a) => ({ ...a })) : undefined,
});

export function memoryQueueStore(seed: Record<string, QueuedMessage[]> = {}): QueueStore {
  const rows = new Map<string, QueuedMessage[]>();
  for (const [key, list] of Object.entries(seed)) rows.set(key, list.map(copy));
  return {
    async load(hubKey) {
      return (rows.get(hubKey) ?? []).map(copy);
    },
    async save(hubKey, list) {
      rows.set(hubKey, list.map(copy));
    },
  };
}
