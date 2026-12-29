// Client half of `live-node.py`: the app's own NodeChannel + outbox + status code, over a real WebSocket
// (Node's global WebSocket; NODE_EXTRA_CA_CERTS carries the test CA — on the phone the bundled root CA does that).
// Prints one JSON line per interesting moment; no token, no message text.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { NodeChannel, systemClock, type ChannelSocket } from '../src/node/channel';
import { defaultNodeConfig, metaConfigStore } from '../src/node/configCache';
import { createNodeEvents } from '../src/node/events';
import { NodeOutbox, TOPIC_STATUS, type NodeDb, type SqlValue } from '../src/node/outbox';
import { StatusReporter, type StatusInput } from '../src/node/status';

const url = process.env.LIVE_NODE_URL!;
const token = readFileSync(process.env.LIVE_NODE_TOKEN_FILE!, 'utf8').trim();
const seconds = Number(process.env.LIVE_NODE_SECONDS ?? '14');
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
  const s: ChannelSocket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    send: (t) => ws.send(t),
    close: () => ws.close(),
  };
  ws.onopen = () => s.onopen?.();
  ws.onmessage = (ev) => s.onmessage?.(String(ev.data));
  ws.onclose = (ev) => s.onclose?.(ev.code, ev.reason);
  ws.onerror = () => undefined;
  return s;
}

async function main(): Promise<void> {
const outbox = new NodeOutbox(new SqliteDb(), { newInstallId: () => crypto.randomUUID() });
await outbox.open();
const events = createNodeEvents();
events.link.on((l) => say({ k: 'link', state: l.kind, rttMs: l.rttMs, skewMs: l.skewMs, configVersion: l.configVersion }));
events.face.on((f) => f.type === 'express' && say({ k: 'face', expression: f.payload.expression, bus_id: f.busId }));
events.config.on((c) => say({ k: 'config', version: c.version, quiet_hours: c.config.quiet_hours, rejected: c.rejected }));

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
});

// A fixed fake battery: the point is the wire, not this laptop.
const reporter = new StatusReporter({
  clock: systemClock,
  intervalS: () => 10,
  emit: async (topic, payload) => {
    if (topic === TOPIC_STATUS) say({ k: 'status_sent', pct: (payload as { battery: { pct: number } }).battery.pct });
    await channel.emit(topic, payload);
  },
  read: async (): Promise<StatusInput> => ({
    nowMs: Date.now(),
    snapshot: {
      battery: { pct: 77, charging: true, plugged: 'ac', tempC: 33.4, health: 'good' },
      thermalStatus: 'none',
      screenOn: true,
      locked: false,
      net: { type: 'wifi', rssiDbm: -58 },
      device: { model: 'live-test', os: 'Android 17', patch: '2026-11-05' },
      sinceBootS: 41,
    },
    app: { version: '0.0.0-live', build: 1, startedAtMs: Date.now() - 1000 },
    startReason: 'user',
    configVersion: channel.info().configVersion,
    config: channel.getConfig() ?? defaultNodeConfig(),
    netPath: 'lan',
    screenMode: 'app',
    face: channel.faceInfo(),
    outbox: { pending: (await outbox.stats()).pending, oldestAgeS: 0 },
    sensorsOn: { mic: false, camera: false, sensors: false },
  }),
});

events.link.on((l) => l.kind === 'live' && reporter.poke());
await channel.start();
reporter.start();

// The config ack is a frame the channel sends itself; report it from the config event.
events.config.on(() => say({ k: 'config_ack', applied: true }));

await new Promise((r) => setTimeout(r, seconds * 1000));
reporter.stop();
channel.stop('live_check_done');
await new Promise((r) => setTimeout(r, 300));
say({ k: 'done', pending: (await outbox.stats()).pending });
process.exit(0);
}

main().catch((e) => {
  console.error("live-node client failed:", (e as Error).message);
  process.exit(1);
});
