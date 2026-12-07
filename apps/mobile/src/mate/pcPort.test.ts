import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BridgeError } from '../bridge/client';
import { bridgePcPort, type ChatSlot, type PcPortDeps } from './pcPort';

function rig() {
  let slot: string | null = null;
  const calls: string[] = [];
  const cards: string[] = [];
  const cardByKey = new Map<string, string>();
  let n = 0;
  const sendFail: unknown[] = [];
  const chat: ChatSlot = { get: async () => slot, set: async (v) => void (slot = v) };
  const client = {
    newChat: async () => {
      calls.push('newChat');
      return { chatId: `c${++n}`, project: null };
    },
    send: async (chatId: string, text: string, id: string) => {
      const fail = sendFail.shift();
      if (fail) throw fail;
      calls.push(`send ${chatId} ${id} ${text}`);
      return {} as never;
    },
    kanban: async (q: { status?: string }) => {
      calls.push(`kanban ${q.status}`);
      return { board: 'work', boards: [], status: null, items: [], counts: {}, columns: [] } as never;
    },
    // Like the PC's create route: the first card per idempotency key is kept, a repeat answers that card.
    kanbanCreate: async (board: string, req: { title: string; triage?: boolean; idempotency_key?: string }) => {
      calls.push(`create ${board} ${req.triage} ${req.title} ${req.idempotency_key ?? '-'}`);
      const key = req.idempotency_key;
      if (key && cardByKey.has(key)) return { taskId: cardByKey.get(key), duplicate: true } as never;
      const taskId = `t${cards.length + 1}`;
      cards.push(req.title);
      if (key) cardByKey.set(key, taskId);
      return { taskId } as never;
    },
  };
  const deps: PcPortDeps = { client: () => client as never, online: () => true, chat };
  return { port: bridgePcPort(deps), calls, cards, sendFail, getSlot: () => slot, client };
}

describe('pc port', () => {
  it('opens one Mate chat and reuses it for every message', async () => {
    const r = rig();
    await r.port.sendText('раз', 'id1');
    await r.port.sendText('два', 'id2');
    assert.deepEqual(r.calls, ['newChat', 'send c1 id1 раз', 'send c1 id2 два']);
    assert.equal(r.getSlot(), 'c1');
  });

  it('two messages at once do not open two chats', async () => {
    const r = rig();
    await Promise.all([r.port.sendText('раз', 'id1'), r.port.sendText('два', 'id2')]);
    assert.equal(r.calls.filter((c) => c === 'newChat').length, 1);
  });

  it('a chat the PC lost is replaced once and the message still goes out', async () => {
    const r = rig();
    await r.port.sendText('раз', 'id1');
    r.sendFail.push(new BridgeError(404, 'NOT_FOUND', 'gone'));
    await r.port.sendText('два', 'id2');
    assert.deepEqual(r.calls.slice(-2), ['newChat', 'send c2 id2 два']);
    assert.equal(r.getSlot(), 'c2');
  });

  it('other errors reach the caller (the outbox decides retry or drop)', async () => {
    const r = rig();
    r.sendFail.push(new BridgeError(0, 'UNREACHABLE', 'down'));
    await assert.rejects(r.port.sendText('раз', 'id1'), (e: unknown) => e instanceof BridgeError && e.unreachable);
  });

  it('a board task is a triage card on the board the PC calls active', async () => {
    const r = rig();
    await r.port.createCard('собрать', 'подробно', 'id9');
    assert.deepEqual(r.calls, ['kanban triage', 'create work true собрать id9']);
  });

  it('the same outbox id twice is one card (a repeat after the app was killed is not a second task)', async () => {
    const r = rig();
    await r.port.createCard('собрать', 'подробно', 'id9');
    await r.port.createCard('собрать', 'подробно', 'id9');
    assert.equal(r.cards.length, 1);
    assert.deepEqual(r.calls.filter((c) => c.startsWith('create')), ['create work true собрать id9', 'create work true собрать id9']);
  });

  it('two different outbox ids are two cards', async () => {
    const r = rig();
    await r.port.createCard('раз', 'подробно', 'id1');
    await r.port.createCard('два', 'подробно', 'id2');
    assert.deepEqual(r.cards, ['раз', 'два']);
  });

  it('no board on the PC is a refusal the outbox can drop', async () => {
    const r = rig();
    r.client.kanban = async () => ({ board: null }) as never;
    await assert.rejects(r.port.createCard('х', 'у', 'i'), (e: unknown) => (e as { status?: number }).status === 404);
  });
});
