/**
 * The offline message queue: order, dedup, TTL/limit, restart and the flush protocol.
 * Pure reducers only — no network, no SQLite, no React (the same code the provider and the app run).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  emptyMirror,
  enqueue,
  markOutbox,
  OUTBOX_MAX,
  OUTBOX_TTL_MS,
  pruneOutbox,
  setMessages,
  setSessions,
  type OutboxItem,
} from './mirror';
import {
  flushQueue,
  memoryQueueStore,
  pendingInOrder,
  pruneQueue,
  QUEUE_MAX,
  QUEUE_TTL_MS,
  removeQueued,
  restoreQueue,
  upsertQueued,
  type DeliveryResult,
  type QueuedMessage,
} from './messageQueue';
import type { Message, Session } from './types';

const item = (over: Partial<QueuedMessage> = {}): QueuedMessage => ({
  clientMessageId: 'm1',
  chatId: 'c1',
  sessionId: null,
  text: 'hi',
  state: 'queued',
  attempts: 0,
  createdAt: 1_000,
  afterId: 0,
  ...over,
});

const msg = (id: number, over: Partial<Message> = {}): Message => ({
  id,
  sessionId: 's1',
  role: 'user',
  content: `m${id}`,
  toolName: null,
  toolCalls: null,
  createdAt: new Date(1_800_000_000_000 + id * 1000).toISOString(),
  finishReason: null,
  ...over,
});

const sess = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  source: 'phone',
  title: id,
  chatId: `c_${id}`,
  model: null,
  messageCount: 1,
  startedAt: '2027-01-01T00:00:00Z',
  updatedAt: '2027-01-01T00:00:00Z',
  endedAt: null,
  endReason: null,
  status: 'idle',
  lastRole: null,
  preview: null,
  canSend: true,
  ...over,
});

describe('message queue · ordering and dedup', () => {
  it('delivers oldest first, and equal timestamps keep the order they were typed in', () => {
    const list = [
      item({ clientMessageId: 'b', text: 'second', createdAt: 2_000 }),
      item({ clientMessageId: 'c', text: 'third', createdAt: 2_000 }),
      item({ clientMessageId: 'a', text: 'first', createdAt: 1_000 }),
    ];
    assert.deepEqual(pendingInOrder(list).map((o) => o.clientMessageId), ['a', 'b', 'c']);
  });

  it('never delivers an item twice: sent/failed leave the pending set', () => {
    const list = [item({ clientMessageId: 'a', state: 'sent' }), item({ clientMessageId: 'b', state: 'sending' })];
    assert.deepEqual(pendingInOrder(list), []);
  });

  it('a repeat of the same clientMessageId replaces the entry instead of adding a second', () => {
    const once = upsertQueued([], item({ clientMessageId: 'a', text: 'one' }), 1_000);
    const twice = upsertQueued(once, item({ clientMessageId: 'a', text: 'one (edited)', createdAt: 9_999 }), 5_000);
    assert.equal(twice.length, 1);
    assert.equal(twice[0]!.text, 'one (edited)');
    assert.equal(twice[0]!.createdAt, 1_000, 're-queuing must not jump the line');
  });

  it('keeps the attempt counter across re-queues', () => {
    let list = upsertQueued([], item({ clientMessageId: 'a', attempts: 3 }), 1_000);
    list = upsertQueued(list, item({ clientMessageId: 'a', attempts: 0 }), 2_000);
    assert.equal(list[0]!.attempts, 3);
  });

  it('removes by id and leaves the rest in place', () => {
    const list = [item({ clientMessageId: 'a' }), item({ clientMessageId: 'b' })];
    assert.deepEqual(removeQueued(list, 'a').map((o) => o.clientMessageId), ['b']);
  });
});

describe('message queue · TTL and size cap', () => {
  it('drops entries older than 24h', () => {
    const now = 10 * QUEUE_TTL_MS;
    const out = pruneQueue(
      [item({ clientMessageId: 'old', createdAt: now - QUEUE_TTL_MS - 1 }), item({ clientMessageId: 'fresh', createdAt: now })],
      now,
    );
    assert.deepEqual(out.list.map((o) => o.clientMessageId), ['fresh']);
    assert.deepEqual(out.dropped.map((o) => o.clientMessageId), ['old']);
  });

  it('drops the oldest entries past the cap, never the newest', () => {
    const list = Array.from({ length: QUEUE_MAX + 3 }, (_, i) =>
      item({ clientMessageId: `m${i}`, createdAt: 1_000 + i }),
    );
    const out = pruneQueue(list, 5_000);
    assert.equal(out.list.length, QUEUE_MAX);
    assert.deepEqual(out.dropped.map((o) => o.clientMessageId), ['m0', 'm1', 'm2']);
    assert.ok(out.list.some((o) => o.clientMessageId === `m${QUEUE_MAX + 2}`));
  });

  it('restores an interrupted send as queued and forgets a stale one', () => {
    const now = 10 * QUEUE_TTL_MS;
    const restored = restoreQueue(
      [
        item({ clientMessageId: 'in-flight', state: 'sending', createdAt: now - 1_000 }),
        item({ clientMessageId: 'ancient', state: 'queued', createdAt: now - QUEUE_TTL_MS - 1 }),
      ],
      now,
    );
    assert.deepEqual(restored.map((o) => [o.clientMessageId, o.state]), [['in-flight', 'queued']]);
  });

  it('a message sent while the app died is re-sent, never lost', async () => {
    const store = memoryQueueStore();
    await store.save('hub', [item({ clientMessageId: 'm1', state: 'sending', attempts: 1, text: 'hello' })]);
    const restored = restoreQueue(await store.load('hub'), 2_000);
    const sent: string[] = [];
    await flushQueue(restored, async (o) => {
      sent.push(o.text);
      return { ok: true };
    });
    assert.deepEqual(sent, ['hello']);
  });
});

describe('message queue · flush protocol', () => {
  const ok: DeliveryResult = { ok: true };
  const offline: DeliveryResult = { ok: false, offline: true };

  it('sends in creation order, one at a time', async () => {
    const seen: string[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    const out = await flushQueue(
      [
        item({ clientMessageId: 'c', text: 'third', createdAt: 3_000 }),
        item({ clientMessageId: 'a', text: 'first', createdAt: 1_000 }),
        item({ clientMessageId: 'b', text: 'second', createdAt: 2_000 }),
      ],
      async (o) => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        seen.push(o.text);
        await new Promise((r) => setTimeout(r, 1));
        concurrent--;
        return ok;
      },
    );
    assert.deepEqual(seen, ['first', 'second', 'third']);
    assert.equal(maxConcurrent, 1, 'one delivery at a time, or the PC sees them out of order');
    assert.equal(out.sent, 3);
    assert.equal(out.halted, false);
  });

  it('halts at the first transport failure: nothing after it overtakes', async () => {
    const seen: string[] = [];
    const out = await flushQueue(
      [
        item({ clientMessageId: 'a', text: 'first', createdAt: 1_000 }),
        item({ clientMessageId: 'b', text: 'second', createdAt: 2_000 }),
        item({ clientMessageId: 'c', text: 'third', createdAt: 3_000 }),
      ],
      async (o) => {
        seen.push(o.text);
        return o.text === 'second' ? offline : ok;
      },
    );
    assert.deepEqual(seen, ['first', 'second'], 'the third must wait behind the one the PC never got');
    assert.equal(out.halted, true);
    const states = Object.fromEntries(out.list.map((o) => [o.clientMessageId, o.state]));
    assert.deepEqual(states, { a: 'sent', b: 'queued', c: 'queued' });
  });

  it('marks a permanent rejection failed and keeps going', async () => {
    const out = await flushQueue(
      [
        item({ clientMessageId: 'a', text: 'bad', createdAt: 1_000 }),
        item({ clientMessageId: 'b', text: 'good', createdAt: 2_000 }),
      ],
      async (o) => (o.text === 'bad' ? { ok: false, offline: false, error: 'HTTP 400' } : ok),
    );
    assert.equal(out.failed, 1);
    assert.equal(out.sent, 1);
    assert.equal(out.list.find((o) => o.clientMessageId === 'a')!.state, 'failed');
    assert.equal(out.list.find((o) => o.clientMessageId === 'a')!.error, 'HTTP 400');
  });

  it('counting attempts and reporting every transition to the mirror', async () => {
    const patches: string[] = [];
    const out = await flushQueue(
      [item({ clientMessageId: 'a', attempts: 2 })],
      async () => ok,
      (id, state) => patches.push(`${id}:${state}`),
    );
    assert.deepEqual(patches, ['a:sending', 'a:sent']);
    assert.equal(out.list[0]!.attempts, 3);
  });

  it('a second flush of the same queue adds nothing (the id is the idempotency key)', async () => {
    let list = [item({ clientMessageId: 'a', text: 'hi', createdAt: 1_000 })];
    const ids: string[] = [];
    const deliver = async (o: QueuedMessage): Promise<DeliveryResult> => {
      ids.push(o.clientMessageId);
      return ok;
    };
    const first = await flushQueue(list, deliver);
    list = first.list;
    const second = await flushQueue(list, deliver);
    assert.deepEqual(ids, ['a'], 'a sent entry is not offered to the PC again');
    assert.equal(second.sent, 0);
  });
});

describe('message queue · durability contract', () => {
  it('survives a restart through the store, in order, with no duplicates', async () => {
    const store = memoryQueueStore();
    let queue = upsertQueued([], item({ clientMessageId: 'a', text: 'first', createdAt: 1_000, state: 'sending' }), 1_000);
    queue = upsertQueued(queue, item({ clientMessageId: 'b', text: 'second', createdAt: 2_000 }), 2_000);
    queue = upsertQueued(queue, item({ clientMessageId: 'b', text: 'second', createdAt: 2_000 }), 2_500); // double tap
    await store.save('hub-1', queue);

    // "app killed, app started": a fresh list read from the same store
    const afterRestart = restoreQueue(await store.load('hub-1'), 3_000);
    assert.deepEqual(afterRestart.map((o) => [o.clientMessageId, o.text, o.state]), [
      ['a', 'first', 'queued'],
      ['b', 'second', 'queued'],
    ]);
    assert.equal(await store.load('hub-2').then((r) => r.length), 0, 'queues never cross PCs');
  });
});

describe('mirror · queue invariants', () => {
  it('caps the queue and keeps the newest at the cap', () => {
    let st = emptyMirror;
    for (let i = 0; i < OUTBOX_MAX + 5; i++) {
      st = enqueue(
        st,
        { clientMessageId: `m${i}`, chatId: 'c1', sessionId: null, text: `t${i}` },
        1_000 + i,
      );
    }
    assert.equal(st.outbox.length, OUTBOX_MAX);
    assert.equal(st.outbox[0]!.clientMessageId, 'm5');
    assert.equal(st.outbox.at(-1)!.clientMessageId, `m${OUTBOX_MAX + 4}`);
  });

  it('drops an expired entry but never the one being queued right now', () => {
    let st = enqueue(emptyMirror, { clientMessageId: 'old', chatId: 'c1', sessionId: null, text: 'old' }, 0);
    st = enqueue(st, { clientMessageId: 'new', chatId: 'c1', sessionId: null, text: 'new' }, OUTBOX_TTL_MS + 1);
    assert.deepEqual(st.outbox.map((o) => o.clientMessageId), ['new']);
    // Retrying the expired message protects it for this hop.
    st = enqueue(st, { clientMessageId: 'old', chatId: 'c1', sessionId: null, text: 'old' }, OUTBOX_TTL_MS + 1);
    assert.deepEqual(st.outbox.map((o) => o.clientMessageId), ['new', 'old']);
    assert.equal(pruneOutbox(st, OUTBOX_TTL_MS + 2).outbox.length, 2);
  });

  it('counts attempts on every hop into "sending"', () => {
    let st = enqueue(emptyMirror, { clientMessageId: 'a', chatId: 'c1', sessionId: null, text: 'hi', state: 'queued' });
    assert.equal(st.outbox[0]!.attempts, 0);
    st = markOutbox(st, 'a', 'sending');
    st = markOutbox(st, 'a', 'queued');
    st = markOutbox(st, 'a', 'sending');
    assert.equal(st.outbox[0]!.attempts, 2);
  });

  it('a queued message that actually landed is retired by the persisted copy, not shown twice', () => {
    let st = setSessions(emptyMirror, [sess('s1', { chatId: 'c1' })]);
    st = setMessages(st, 's1', [msg(1, { content: 'old' })]);
    st = enqueue(st, { clientMessageId: 'a', chatId: 'c1', sessionId: null, text: 'queued while away', state: 'queued' });
    assert.equal(st.outbox.length, 1);
    st = setMessages(st, 's1', [msg(2, { content: 'queued while away' })]);
    assert.equal(st.outbox.length, 0, 'the PC already has it — the retry would have been a duplicate');
  });

  it('a queued message is not mistaken for an answer in flight', () => {
    const st = enqueue(emptyMirror, { clientMessageId: 'a', chatId: 'c1', sessionId: null, text: 'hi', state: 'queued' });
    assert.equal(st.outbox[0]!.state, 'queued');
    assert.notEqual(st.outbox[0]!.state as OutboxItem['state'], 'sent');
  });
});
