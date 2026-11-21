/** expo-sqlite binding for the node outbox (the SQL itself lives in `outbox.ts`, unit-tested over node:sqlite). */
import { openDatabaseAsync } from 'expo-sqlite';
import type { NodeDb, SqlValue } from './outbox';

type Db = Awaited<ReturnType<typeof openDatabaseAsync>>;

class ExpoNodeDb implements NodeDb {
  constructor(private readonly db: Db) {}

  exec(sql: string): Promise<void> {
    return this.db.execAsync(sql);
  }

  async run(sql: string, params: SqlValue[] = []) {
    const r = await this.db.runAsync(sql, ...params);
    return { lastId: r.lastInsertRowId, changes: r.changes };
  }

  all<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    return this.db.getAllAsync<T>(sql, ...params);
  }

  async first<T>(sql: string, params: SqlValue[] = []): Promise<T | null> {
    return (await this.db.getFirstAsync<T>(sql, ...params)) ?? null;
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    let result!: T;
    await this.db.withTransactionAsync(async () => {
      result = await fn();
    });
    return result;
  }
}

const opened = new Map<string, Promise<NodeDb>>();

/**
 * One database file per paired PC: outbox, install id and the cached config. Rows meant for one PC are never
 * replayed to another one after «Switch computer». WAL, like the audio outbox. `hubKey` is already file-safe
 * (`hubKeyFor` keeps `[a-z0-9_-]`); anything else is replaced anyway.
 */
export function openNodeDb(hubKey: string): Promise<NodeDb> {
  const name = `node_${hubKey.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 100)}.db`;
  let p = opened.get(name);
  if (!p) {
    p = (async () => {
      const db = await openDatabaseAsync(name);
      await db.execAsync('PRAGMA journal_mode=WAL');
      return new ExpoNodeDb(db) as NodeDb;
    })();
    opened.set(name, p);
  }
  return p;
}
