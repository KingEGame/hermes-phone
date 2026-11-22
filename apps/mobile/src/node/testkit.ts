/**
 * Shared helpers for the node tests (not a test file itself): fixtures, a fake clock, a fake socket,
 * and a `NodeDb` over node:sqlite so the outbox's real SQL runs.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { NodeChannel, type ChannelDeps, type ChannelSocket, type Clock, type SensorControl } from './channel';
import { metaConfigStore, type CachedConfig, type ConfigStore } from './configCache';
import { createNodeEvents, type FaceEvent, type LinkInfo, type NodeEvents, type NotifyEvent } from './events';
import { NodeOutbox, type NodeDb, type SqlValue } from './outbox';
import type { ConsentKey } from './protocol';

export const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function fixture(name: string): any {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8'));
}

/** Let every pending promise continuation (outbox calls, frame queue) run. */
export async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r));
}

export class FakeClock implements Clock {
  t = 1_795_300_000_000;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  private nextId = 1;
  randomValue = 0.5; // jitter factor 0.75 + 0.5 * 0.5 = 1.0 → delays are exact powers of two seconds

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.push({ id, at: this.t + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(h: unknown): void {
    this.timers = this.timers.filter((x) => x.id !== h);
  }

  random(): number {
    return this.randomValue;
  }

  pending(): number {
    return this.timers.length;
  }

  /** Run every timer due within `ms`, in order, letting promises settle between them. */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    await settle();
    for (;;) {
      const due = this.timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x.id !== due.id);
      this.t = Math.max(this.t, due.at);
      due.fn();
      await settle();
    }
    this.t = target;
    await settle();
  }
}

export class FakeSocket implements ChannelSocket {
  onopen: (() => void) | null = null;
  onmessage: ((text: string) => void) | null = null;
  onclose: ((code: number, reason: string) => void) | null = null;
  sent: any[] = [];
  closedByClient = false;
  /** Like the native socket's id: a stable small number per socket. */
  nativeId?: number;
  constructor(readonly url: string) {}

  send(text: string): void {
    this.sent.push(JSON.parse(text));
  }

  close(): void {
    this.closedByClient = true;
  }

  /** Server side. */
  open(): void {
    this.onopen?.();
  }

  recv(frame: unknown): void {
    this.onmessage?.(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  serverClose(code: number, reason = ''): void {
    this.onclose?.(code, reason);
  }

  types(): string[] {
    return this.sent.map((f) => (f.type === 'event' ? `event:${f.topic}` : f.type));
  }
}

export class SqliteTestDb implements NodeDb {
  readonly db: DatabaseSync;
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async run(sql: string, params: SqlValue[] = []) {
    const r = this.db.prepare(sql).run(...params);
    return { lastId: Number(r.lastInsertRowid), changes: Number(r.changes) };
  }

  async all<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[];
  }

  async first<T>(sql: string, params: SqlValue[] = []): Promise<T | null> {
    return (this.db.prepare(sql).get(...params) as T | undefined) ?? null;
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.db.exec('BEGIN');
    try {
      const r = await fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}

export const INSTALL_ID = '3f9c1c2e-6a52-4a87-9d0e-0a8e5b0f7a11';

export async function makeOutbox(clock: Clock = new FakeClock(), db: NodeDb = new SqliteTestDb()): Promise<NodeOutbox> {
  const o = new NodeOutbox(db, { newInstallId: () => INSTALL_ID, now: () => clock.now() });
  await o.open();
  return o;
}

export class MemConfigStore implements ConfigStore {
  saved: CachedConfig | null = null;
  order: string[];
  failSave = false;
  constructor(order: string[] = []) {
    this.order = order;
  }
  async load() {
    return this.saved;
  }
  async save(c: CachedConfig) {
    if (this.failSave) throw new Error('disk full');
    this.order.push('save');
    this.saved = c;
  }
}

export interface Rig {
  ch: NodeChannel;
  clock: FakeClock;
  outbox: NodeOutbox;
  db: SqliteTestDb;
  events: NodeEvents;
  sockets: FakeSocket[];
  token: { value: string | null; reads: number };
  face: FaceEvent[];
  notify: NotifyEvent[];
  link: LinkInfo[];
  logs: string[];
  order: string[];
  cfg: MemConfigStore;
  sensors: { running: Record<ConsentKey, boolean>; stopped: Array<{ names: ConsentKey[]; why: string }> };
  /** The newest socket. */
  sock(): FakeSocket;
  /** Complete the handshake on the newest socket. */
  goLive(over?: Record<string, unknown>): Promise<FakeSocket>;
  frames(type: string): any[];
}

export async function makeRig(opts: { db?: SqliteTestDb; clock?: FakeClock; token?: string | null; cfg?: MemConfigStore; url?: (n: number) => string | null; useMetaConfig?: boolean; sensors?: SensorControl; extraCapabilities?: readonly string[] } = {}): Promise<Rig> {
  const clock = opts.clock ?? new FakeClock();
  const db = opts.db ?? new SqliteTestDb();
  const outbox = await makeOutbox(clock, db);
  const order: string[] = [];
  const cfg = opts.cfg ?? new MemConfigStore(order);
  const events = createNodeEvents();
  const sockets: FakeSocket[] = [];
  const token = { value: opts.token === undefined ? 'tok-1' : opts.token, reads: 0 };
  const sensors = { running: { mic: false, camera: false, sensors: false } as Record<ConsentKey, boolean>, stopped: [] as Array<{ names: ConsentKey[]; why: string }> };
  const control: SensorControl = {
    on: () => ({ ...sensors.running }),
    stop: (names, why) => {
      order.push('stop');
      sensors.stopped.push({ names, why });
      for (const n of names) sensors.running[n] = false;
    },
  };
  const deps: ChannelDeps = {
    nodeId: 'pixel7',
    clock,
    openSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      s.nativeId = 100 + sockets.length;
      return s;
    },
    url: opts.url ?? (() => 'wss://pc.local:8098/v1/node'),
    getToken: async () => {
      token.reads++;
      return token.value;
    },
    outbox,
    config: opts.useMetaConfig ? metaConfigStore(outbox) : cfg,
    events,
    device: { appVersion: '0.15.0', build: 215, display: { w: 2400, h: 1080, density: 420, fps_max: 90 } },
    sensors: opts.sensors ?? control,
    extraCapabilities: opts.extraCapabilities,
    log: (l) => logs.push(l),
  };
  const logs: string[] = [];
  const rig: Rig = {
    ch: new NodeChannel(deps),
    clock,
    outbox,
    db,
    events,
    sockets,
    token,
    face: [],
    notify: [],
    link: [],
    logs,
    order,
    cfg,
    sensors,
    sock: () => sockets[sockets.length - 1]!,
    async goLive(over = {}) {
      const s = rig.sock();
      s.open();
      await settle();
      s.recv({ ...fixture('gw.hello'), server_time_ms: clock.now(), ack_seq: 0, config_version: 0, ...over });
      await settle();
      return s;
    },
    frames: (type) => rig.sock().sent.filter((f) => f.type === type),
  };
  events.face.on((e) => rig.face.push(e));
  events.notify.on((e) => rig.notify.push(e));
  events.link.on((e) => rig.link.push(e));
  return rig;
}
