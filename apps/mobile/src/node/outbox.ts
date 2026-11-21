/**
 * Persistent node outbox (§4.4): everything the node wants delivered is written HERE first, then sent.
 *
 * The SQL lives in this file and runs over the small `NodeDb` interface: `outbox.device.ts` binds it to
 * expo-sqlite (same pattern as `src/bridge/outbox.ts` and `pairing.device.ts`), the tests bind it to
 * `node:sqlite`, so the real statements are what the tests exercise.
 *
 * Table (spec §4.4): node_outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, install_id TEXT,
 * topic TEXT, ts INTEGER, payload TEXT, created INTEGER). `seq` never goes back. A second table `node_meta`
 * holds `install_id` (created once, next to the outbox) and the cached config (`configCache.ts`).
 */
import { nodeEventId, type OutboxEventRow } from './protocol';

export type SqlValue = string | number | null;

export interface NodeDb {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: SqlValue[]): Promise<{ lastId: number; changes: number }>;
  all<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
  first<T>(sql: string, params?: SqlValue[]): Promise<T | null>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}

export const TOPIC_STATUS = 'fact.node.status';
export const TOPIC_EVENT = 'fact.node.event';
export const TOPIC_ANSWER = 'fact.owner.answer';

/** Limits of §4.4. */
export const LIMITS = {
  maxRows: 500,
  maxEvents: 100,
  eventAgeMs: 24 * 3_600_000,
  statusAgeMs: 10 * 60_000,
  answerAgeMs: 20 * 60_000,
} as const;

export interface OutboxRow extends OutboxEventRow {
  installId: string;
  created: number;
}

interface RawRow {
  seq: number;
  id: string;
  install_id: string;
  topic: string;
  ts: number;
  payload: string;
  created: number;
}

function toRow(r: RawRow): OutboxRow {
  let payload: unknown = {};
  try {
    payload = JSON.parse(r.payload);
  } catch {
    /* a corrupt row is sent as an empty payload and rejected by the gateway; it still has to drain */
  }
  return { seq: r.seq, id: r.id, installId: r.install_id, topic: r.topic, ts: r.ts, payload, created: r.created };
}

export interface OutboxStats {
  pending: number;
  /** Highest seq ever assigned (0 = none yet); the autoincrement never goes back. */
  lastSeq: number;
  oldestAgeS: number;
}

export interface OutboxOptions {
  newInstallId: () => string;
  now?: () => number;
}

export class NodeOutbox {
  private chain: Promise<unknown> = Promise.resolve();
  private install = '';
  private tmp = 0;
  private readonly now: () => number;

  constructor(
    private readonly db: NodeDb,
    private readonly opts: OutboxOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  /** Serialises every operation: the channel appends and flushes from several async paths. */
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  async open(): Promise<void> {
    await this.lock(async () => {
      await this.db.exec(`CREATE TABLE IF NOT EXISTS node_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE,
        install_id TEXT,
        topic TEXT,
        ts INTEGER,
        payload TEXT,
        created INTEGER
      )`);
      await this.db.exec(`CREATE TABLE IF NOT EXISTS node_meta (k TEXT PRIMARY KEY, v TEXT)`);
      let install = (await this.db.first<{ v: string }>('SELECT v FROM node_meta WHERE k = ?', ['install_id']))?.v;
      if (!install) {
        install = this.opts.newInstallId();
        await this.db.run('INSERT OR REPLACE INTO node_meta (k, v) VALUES (?, ?)', ['install_id', install]);
      }
      this.install = install;
      // A crash between the INSERT and the id UPDATE would leave a placeholder id: finish the job.
      await this.db.run(`UPDATE node_outbox SET id = 'n-' || substr(install_id, 1, 8) || '-' || substr('000000' || seq, -6, 6) WHERE id LIKE 'tmp-%'`);
    });
  }

  installId(): string {
    return this.install;
  }

  getMeta(key: string): Promise<string | null> {
    return this.lock(async () => (await this.db.first<{ v: string }>('SELECT v FROM node_meta WHERE k = ?', [key]))?.v ?? null);
  }

  setMeta(key: string, value: string): Promise<void> {
    return this.lock(async () => {
      await this.db.run('INSERT OR REPLACE INTO node_meta (k, v) VALUES (?, ?)', [key, value]);
    });
  }

  /**
   * Write one event BEFORE it is sent. Returns the stored row, or null when the capacity rules refuse it
   * (a status/event never evicts something more important than itself; an answer is never refused).
   */
  append(topic: string, payload: unknown, ts: number): Promise<OutboxRow | null> {
    return this.lock(() =>
      this.db.transaction(async () => {
        const isAnswer = topic === TOPIC_ANSWER;
        const isStatus = topic === TOPIC_STATUS;
        const isEvent = topic === TOPIC_EVENT;
        if (isEvent) await this.trimEvents(LIMITS.maxEvents - 1);
        let count = await this.count();
        while (count >= LIMITS.maxRows) {
          // Evict the least valuable oldest row the incoming one may displace.
          const victims = isStatus ? [TOPIC_STATUS] : isEvent ? [TOPIC_STATUS, TOPIC_EVENT] : [TOPIC_STATUS, TOPIC_EVENT];
          let evicted = false;
          for (const t of victims) {
            const r = await this.db.run('DELETE FROM node_outbox WHERE seq = (SELECT MIN(seq) FROM node_outbox WHERE topic = ?)', [t]);
            if (r.changes > 0) {
              evicted = true;
              break;
            }
          }
          if (!evicted) {
            if (isAnswer) break; // answers are never dropped for capacity (the cap may be exceeded by them)
            return null;
          }
          count -= 1;
        }
        const tmpId = `tmp-${this.now()}-${this.tmp++}`;
        const ins = await this.db.run(
          'INSERT INTO node_outbox (id, install_id, topic, ts, payload, created) VALUES (?, ?, ?, ?, ?, ?)',
          [tmpId, this.install, topic, ts, JSON.stringify(payload), this.now()],
        );
        const id = nodeEventId(this.install, ins.lastId);
        await this.db.run('UPDATE node_outbox SET id = ? WHERE seq = ?', [id, ins.lastId]);
        return { seq: ins.lastId, id, installId: this.install, topic, ts, payload, created: this.now() };
      }),
    );
  }

  private async count(): Promise<number> {
    return (await this.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM node_outbox'))?.n ?? 0;
  }

  private async trimEvents(keep: number): Promise<void> {
    await this.db.run(
      `DELETE FROM node_outbox WHERE topic = ? AND seq NOT IN (SELECT seq FROM node_outbox WHERE topic = ? ORDER BY seq DESC LIMIT ?)`,
      [TOPIC_EVENT, TOPIC_EVENT, Math.max(0, keep)],
    );
  }

  /** Rows with `seq > after`, ascending. */
  after(after: number, limit = 1000): Promise<OutboxRow[]> {
    return this.lock(async () =>
      (await this.db.all<RawRow>('SELECT * FROM node_outbox WHERE seq > ? ORDER BY seq ASC LIMIT ?', [after, limit])).map(toRow),
    );
  }

  /** Cumulative ack: delete rows `<= seq`. Returns how many went. */
  ack(seq: number): Promise<number> {
    return this.lock(async () => (await this.db.run('DELETE FROM node_outbox WHERE seq <= ?', [seq])).changes);
  }

  /**
   * Apply the replay-time rules of §4.4 before a (re)connect sends anything:
   * status — only the newest survives, and only when younger than 10 min; events — 100 rows, 24 h;
   * answers — dropped once their ask has expired (20 min). Returns the number of rows dropped.
   */
  prepareReplay(now: number): Promise<number> {
    return this.lock(() =>
      this.db.transaction(async () => {
        let dropped = 0;
        const del = async (sql: string, params: SqlValue[]) => {
          dropped += (await this.db.run(sql, params)).changes;
        };
        await del('DELETE FROM node_outbox WHERE topic = ? AND ts < ?', [TOPIC_STATUS, now - LIMITS.statusAgeMs]);
        await del('DELETE FROM node_outbox WHERE topic = ? AND seq < (SELECT MAX(seq) FROM node_outbox WHERE topic = ?)', [TOPIC_STATUS, TOPIC_STATUS]);
        await del('DELETE FROM node_outbox WHERE topic = ? AND ts < ?', [TOPIC_EVENT, now - LIMITS.eventAgeMs]);
        await del(
          'DELETE FROM node_outbox WHERE topic = ? AND seq NOT IN (SELECT seq FROM node_outbox WHERE topic = ? ORDER BY seq DESC LIMIT ?)',
          [TOPIC_EVENT, TOPIC_EVENT, LIMITS.maxEvents],
        );
        await del('DELETE FROM node_outbox WHERE topic = ? AND ts < ?', [TOPIC_ANSWER, now - LIMITS.answerAgeMs]);
        return dropped;
      }),
    );
  }

  stats(now: number = this.now()): Promise<OutboxStats> {
    return this.lock(async () => {
      const agg = await this.db.first<{ n: number; oldest: number | null }>('SELECT COUNT(*) AS n, MIN(created) AS oldest FROM node_outbox');
      const seq = await this.db.first<{ seq: number }>(`SELECT seq FROM sqlite_sequence WHERE name = 'node_outbox'`);
      const oldest = agg?.oldest ?? null;
      return {
        pending: agg?.n ?? 0,
        lastSeq: seq?.seq ?? 0,
        oldestAgeS: oldest === null ? 0 : Math.max(0, Math.round((now - oldest) / 1000)),
      };
    });
  }
}
