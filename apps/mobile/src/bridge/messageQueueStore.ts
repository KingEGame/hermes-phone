/**
 * Durable storage for the offline message queue (expo-sqlite, same idea as `outbox.ts` for uploads).
 *
 * Written on every change of `mirror.outbox`, read back once per hub after a cold start. One table
 * per database, one row per (hub, clientMessageId): two paired PCs never share a queue.
 */
import { openDatabaseAsync } from 'expo-sqlite';
import type { Attachment } from './types';
import type { QueuedMessage } from './messageQueue';

type Db = Awaited<ReturnType<typeof openDatabaseAsync>>;
let dbPromise: Promise<Db> | null = null;

async function getDb(): Promise<Db> {
  if (dbPromise) return dbPromise;
  dbPromise = (async () => {
    const db = await openDatabaseAsync('message_queue.db');
    await db.execAsync('PRAGMA journal_mode=WAL');
    await db.execAsync(`CREATE TABLE IF NOT EXISTS message_queue (
      hub_key TEXT NOT NULL,
      client_message_id TEXT NOT NULL,
      chat_id TEXT,
      session_id TEXT,
      text TEXT NOT NULL,
      attachments TEXT,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      after_id INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      PRIMARY KEY (hub_key, client_message_id)
    )`);
    return db;
  })();
  return dbPromise;
}

interface Row {
  client_message_id: string;
  chat_id: string | null;
  session_id: string | null;
  text: string;
  attachments: string | null;
  state: string;
  attempts: number;
  created_at: number;
  after_id: number;
  error: string | null;
}

function parseAttachments(raw: string | null): Attachment[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Attachment[]) : undefined;
  } catch {
    return undefined;
  }
}

export async function loadMessageQueue(hubKey: string): Promise<QueuedMessage[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Row>(
    'SELECT * FROM message_queue WHERE hub_key = ? ORDER BY created_at ASC',
    hubKey,
  );
  return rows.map((r) => ({
    clientMessageId: r.client_message_id,
    chatId: r.chat_id,
    sessionId: r.session_id,
    text: r.text,
    attachments: parseAttachments(r.attachments),
    state: r.state as QueuedMessage['state'],
    attempts: r.attempts,
    createdAt: r.created_at,
    afterId: r.after_id,
    error: r.error ?? undefined,
  }));
}

// Writes are chained: two state changes in the same tick must land in the order they happened,
// and a full replace must not interleave with another.
let writes: Promise<unknown> = Promise.resolve();

export function saveMessageQueue(hubKey: string, rows: QueuedMessage[]): Promise<void> {
  const run = async () => {
    const db = await getDb();
    const snapshot = rows;
    await db.withTransactionAsync(async () => {
      await db.runAsync('DELETE FROM message_queue WHERE hub_key = ?', hubKey);
      for (const o of snapshot) {
        await db.runAsync(
          `INSERT INTO message_queue
             (hub_key, client_message_id, chat_id, session_id, text, attachments, state, attempts, created_at, after_id, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          hubKey,
          o.clientMessageId,
          o.chatId,
          o.sessionId,
          o.text,
          o.attachments?.length ? JSON.stringify(o.attachments) : null,
          o.state,
          o.attempts,
          o.createdAt,
          o.afterId,
          o.error ?? null,
        );
      }
    });
  };
  writes = writes.then(run, run);
  return writes.then(() => undefined);
}

export async function clearMessageQueue(hubKey: string): Promise<void> {
  await saveMessageQueue(hubKey, []);
}
