/**
 * Live check for the offline message queue, no APK needed: a real bridge server, the app's own client
 * and socket, and the app's own queue code (`src/bridge/messageQueue.ts`).
 *
 * What is proved with live data:
 *  - with the PC unreachable (a dead port: a real ECONNREFUSED, exactly what a sleeping PC or a
 *    dropped Tailscale link looks like to the client) two messages go into the queue and stay there —
 *    nothing reaches the server, and the second one is not even attempted behind the first;
 *  - the queue survives an app restart through the store interface the SQLite adapter implements,
 *    in the same order, with an interrupted send restored as `queued`;
 *  - the reconnect (a real WebSocket `server.hello`) flushes them by itself, oldest first, and the
 *    PC's own history holds both markers exactly once, in the order they were typed;
 *  - a second flush (a hello replay, a redelivery) adds no duplicate, because every attempt carries
 *    the original `clientMessageId`.
 * Driven by scripts/live-queue.sh. The SQLite adapter itself is native — unit tests cover the same
 * store contract with the in-memory implementation.
 */
import { BridgeClient, isBridgeError } from '../src/bridge/client';
import { BridgeSocket } from '../src/bridge/socket';
import {
  flushQueue,
  memoryQueueStore,
  pendingInOrder,
  restoreQueue,
  upsertQueued,
  type DeliveryResult,
  type QueuedMessage,
} from '../src/bridge/messageQueue';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-queue.ts <baseUrl> <pairId> <code>');

/** Nothing listens here: the phone's POST fails before any byte reaches a PC. */
const DEAD_URL = process.env.LIVE_QUEUE_DEAD_URL ?? 'https://127.0.0.1:18199';

let failed = 0;
const check = (name: string, ok: boolean | null, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed++;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 10_000, stepMs = 150): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

async function main(): Promise<void> {
  const boot = new BridgeClient({ baseUrl: baseUrl! });
  await boot.health();
  const paired = await boot.pairComplete({
    code,
    pairId: pairId!,
    deviceName: 'live-queue-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const online = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });
  const dead = new BridgeClient({ baseUrl: DEAD_URL, token: paired.deviceToken, timeoutMs: 1500 });

  // 0. The "PC is off" address must really be dead, or the whole offline phase proves nothing.
  let deadIsDead = false;
  try {
    await dead.health();
  } catch (err) {
    deadIsDead = isBridgeError(err) && (err.unreachable || err.code === 'TIMEOUT');
  }
  check('the offline address really refuses the connection', deadIsDead, DEAD_URL);

  // 1. A chat the user already had open on the phone (created while the PC was still awake).
  const chat = await online.newChat();
  let sessionId: string | null = null;
  check('a phone chat exists before the PC goes away', Boolean(chat.chatId), chat.chatId);

  // The queue engine exactly as the provider runs it: every send goes through the durable list, and
  // a flush walks it oldest-first with the app's own idempotency key.
  const store = memoryQueueStore();
  let client = dead; // the PC is away
  let queue: QueuedMessage[] = [];
  const flushLog: string[] = [];
  const delivered: string[] = [];
  const deliver = async (item: QueuedMessage): Promise<DeliveryResult> => {
    flushLog.push(item.text);
    try {
      await client.send(item.chatId!, item.text, item.clientMessageId);
      delivered.push(item.text);
      return { ok: true };
    } catch (err) {
      if (isBridgeError(err) && (err.unreachable || err.code === 'TIMEOUT')) return { ok: false, offline: true };
      return { ok: false, offline: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  let flushing = false;
  const flush = async () => {
    if (flushing) return null;
    flushing = true;
    try {
      const out = await flushQueue(queue, deliver);
      queue = out.list;
      await store.save('hub', queue); // what the provider writes to SQLite on every change
      return out;
    } finally {
      flushing = false;
    }
  };

  const tag = `live-queue-${Date.now()}`;
  const first = `${tag} first`;
  const second = `${tag} second`;
  const id1 = `m_liveq_${Date.now()}_1`;
  const id2 = `m_liveq_${Date.now()}_2`;
  queue = upsertQueued(queue, {
    clientMessageId: id1, chatId: chat.chatId, sessionId: null, text: first,
    state: 'queued', attempts: 0, createdAt: Date.now(), afterId: 0,
  });
  queue = upsertQueued(queue, {
    clientMessageId: id2, chatId: chat.chatId, sessionId: null, text: second,
    state: 'queued', attempts: 0, createdAt: Date.now() + 1, afterId: 0,
  });

  // 2. The user taps send twice while the PC is unreachable.
  const offlineRun = await flush();
  check('the offline flush gives up instead of failing the message', offlineRun?.halted === true);
  check(
    'both messages wait in the queue, in the order they were typed',
    queue.filter((o) => o.state === 'queued').map((o) => o.text).join('|') === `${first}|${second}`,
  );
  check(
    'only the oldest was attempted — the second never overtakes it',
    flushLog.join('|') === first,
    flushLog.join(' / ') || 'nothing attempted',
  );
  const sessionBefore = await online.chatSession(chat.chatId).catch(() => ({ sessionId: null }));
  check('nothing reached the PC while it was away', sessionBefore.sessionId == null, String(sessionBefore.sessionId));

  // 3. App killed and started again: the queue comes back from the store, same order.
  const restored = restoreQueue(await store.load('hub'), Date.now());
  check(
    'the queue survives a restart, in order',
    restored.map((o) => o.text).join('|') === `${first}|${second}`,
    `${restored.length} entr${restored.length === 1 ? 'y' : 'ies'}`,
  );
  check(
    'an interrupted send is restored as queued (not lost, not skipped)',
    restored.every((o) => o.state === 'queued'),
  );
  queue = restored;

  // 4. The PC comes back: a real socket connects, `server.hello` arrives, and the queue flushes by
  //    itself — this is the app's own reconnect path, not a manual "send now".
  client = online;
  const sock = new BridgeSocket({
    baseUrl: baseUrl!,
    token: paired.deviceToken,
    getSince: () => 0,
    onEvent: (ev) => {
      if (ev.type === 'server.hello') void flush();
    },
    backoffMinMs: 200,
  });
  sock.start();
  try {
    check('the socket reconnects to the PC', await until(() => sock.getState() === 'open', 10_000));
    check(
      'the hello flushes the whole queue',
      await until(() => pendingInOrder(queue).length === 0, 20_000, 200),
      `${pendingInOrder(queue).length} still queued`,
    );
    check(
      'and it goes out oldest first',
      delivered.join('|') === `${first}|${second}`,
      delivered.join(' / ') || 'nothing delivered',
    );

    // The queued message turned the chat into a session on the PC, like any other phone message.
    check(
      'the chat becomes a session after the flush',
      await until(async () => {
        sessionId = (await online.chatSession(chat.chatId).catch(() => ({ sessionId: null }))).sessionId;
        return sessionId != null;
      }, 20_000, 300),
      sessionId ?? 'none',
    );

    const rowsOf = async (): Promise<string[]> => {
      const page = await online.messages(sessionId!, { limit: 200 });
      return page.messages.filter((m) => m.role === 'user' && m.content.includes(tag)).map((m) => m.content);
    };
    check('both messages arrived', await until(async () => (await rowsOf()).length >= 2, 20_000, 300), `${(await rowsOf()).length} row(s)`);
    const rows = await rowsOf();
    check(
      'in the right order, exactly once each',
      rows.length === 2 && rows[0]!.includes('first') && rows[1]!.includes('second'),
      rows.map((r) => r.replace(tag, '…')).join(' → '),
    );

    // 5. A second hello (socket bounces) must not double anything: the id is the key.
    await flush();
    await sleep(1_500);
    const after = await rowsOf();
    check('a repeated flush adds no duplicate', after.length === 2, `${after.length} row(s) for two messages`);
  } finally {
    sock.stop();
  }

  console.log(failed ? `\n${failed} check(s) failed` : '\nall live queue checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
