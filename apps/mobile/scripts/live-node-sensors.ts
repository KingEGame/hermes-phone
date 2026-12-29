// Client half of `live-node-sensors.py`: the app's own NodeChannel over a real WebSocket against a real Mate node gateway.
// The sensors themselves are a script (a laptop has no accelerometer): every 2.5 s the script offers a snapshot to
// `channel.sendSensors`, which is the one gate the phone uses (link live + gw.hello.features.sensors + config.consent.sensors).
// Prints one JSON line per interesting moment; no token, no content.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { NodeChannel, systemClock, type ChannelSocket } from '../src/node/channel';
import { metaConfigStore } from '../src/node/configCache';
import { createNodeEvents } from '../src/node/events';
import { NodeOutbox, TOPIC_EVENT, type NodeDb, type SqlValue } from '../src/node/outbox';
import type { SensorsPayload } from '../src/node/protocol';

const url = process.env.LIVE_NODE_URL!;
const token = readFileSync(process.env.LIVE_NODE_TOKEN_FILE!, 'utf8').trim();
const seconds = Number(process.env.LIVE_NODE_SECONDS ?? '20');
const say = (o: Record<string, unknown>) => console.log(JSON.stringify(o));

class SqliteDb implements NodeDb {
  private db = new DatabaseSync(':memory:');
  async exec(sql: string) {
    this.db.exec(sql);
  }
  async run(sql: string, p: SqlValue[] = []) {
    const r = this.db.prepare(sql).run(...p);
    return { lastId: Number(r.lastInsertRowid), changes: Number(r.changes) };
  }
  async all<T>(sql: string, p: SqlValue[] = []) {
    return this.db.prepare(sql).all(...p) as T[];
  }
  async first<T>(sql: string, p: SqlValue[] = []) {
    return (this.db.prepare(sql).get(...p) as T | undefined) ?? null;
  }
  async transaction<T>(fn: () => Promise<T>) {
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

function openSocket(u: string): ChannelSocket {
  const ws = new WebSocket(u);
  const s: ChannelSocket = { onopen: null, onmessage: null, onclose: null, send: (t) => ws.send(t), close: () => ws.close() };
  ws.onopen = () => s.onopen?.();
  ws.onmessage = (ev) => s.onmessage?.(String(ev.data));
  ws.onclose = (ev) => s.onclose?.(ev.code, ev.reason);
  ws.onerror = () => undefined;
  return s;
}

const SNAPSHOT: SensorsPayload = {
  motion: { state: 'still' },
  light: { bucket: 'normal', lux: 180 },
  notif: { total: 7, apps: [{ app: 'Telegram', n: 4 }, { app: 'Gmail', n: 3 }] },
  usage: { window_min: 60, screen_on_min: 12, switches: 31, longest_focus_min: 9 },
};

async function main(): Promise<void> {
  const outbox = new NodeOutbox(new SqliteDb(), { newInstallId: () => crypto.randomUUID() });
  await outbox.open();
  const events = createNodeEvents();
  events.link.on((l) => say({ k: 'link', state: l.kind, features: l.features ?? null }));
  events.config.on((c) => say({ k: 'config', version: c.version, sensors: c.config.consent.sensors, rejected: c.rejected }));

  const channel = new NodeChannel({
    nodeId: 'pixel7',
    clock: systemClock,
    events,
    openSocket,
    url: () => url,
    getToken: async () => token,
    outbox,
    config: metaConfigStore(outbox),
    device: { appVersion: '0.0.0-live', build: 1, display: { w: 2400, h: 1080, density: 420, fps_max: 60 } },
    extraCapabilities: ['sensors'],
  });
  await channel.start();

  let pickedUp = false;
  const tick = setInterval(() => {
    const ok = channel.sendSensors(SNAPSHOT);
    say({ k: 'send', ok });
    if (ok && !pickedUp) {
      pickedUp = true;
      void channel.emit(TOPIC_EVENT, { kind: 'picked_up' });
      say({ k: 'picked_up_queued' });
    }
  }, 2500);

  await new Promise((r) => setTimeout(r, seconds * 1000));
  clearInterval(tick);
  channel.stop('live_check_done');
  await new Promise((r) => setTimeout(r, 300));
  say({ k: 'done', pending: (await outbox.stats()).pending });
  process.exit(0);
}

main().catch((e) => {
  console.error('live-node-sensors client failed:', (e as Error).message);
  process.exit(1);
});
