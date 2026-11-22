// Client half of `live-node-presence.py`: the app's own NodeChannel + NodePresenceController over a real WebSocket against a
// real Mate node gateway. The camera is a script (a fake native module answering with fixed LABELS) — there is no camera in a
// laptop — everything else is the code the phone runs: the burst loop, the live frame, the consent / 65 s / ack-order rules.
// Prints one JSON line per interesting moment; no token, no image (there is none).
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { NodeChannel, systemClock, type ChannelSocket } from '../src/node/channel';
import { metaConfigStore } from '../src/node/configCache';
import { createNodeEvents } from '../src/node/events';
import { NodeOutbox, TOPIC_EVENT, type NodeDb, type SqlValue } from '../src/node/outbox';
import { NodePresenceController, type NativePresence } from '../src/node/presence';
import type { NodePresenceNativeEvent } from '../modules/hermes-background';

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
  const s: ChannelSocket = { onopen: null, onmessage: null, onclose: null, send: (t) => ws.send(t), close: () => ws.close() };
  ws.onopen = () => s.onopen?.();
  ws.onmessage = (ev) => s.onmessage?.(String(ev.data));
  ws.onclose = (ev) => s.onclose?.(ev.code, ev.reason);
  ws.onerror = () => undefined;
  return s;
}

// The scripted camera: what each burst finds. Labels only, like the real native side.
type Burst = Extract<NodePresenceNativeEvent, { type: 'burst' }>;
const SCRIPT: Array<Partial<Burst>> = [
  { present: true, posture: 'upright', confidence: 0.82, upright_deg: 14.5, frames: 5, burst_ms: 1380, stage: 'pose', reason: '' },
  { present: true, posture: 'leaning', confidence: 0.77, upright_deg: 27.2, frames: 5, burst_ms: 1210, stage: 'pose', reason: '' },
  { present: false, posture: null, confidence: 1, upright_deg: null, frames: 5, burst_ms: 900, stage: 'pose', reason: '' },
  { present: null, posture: null, confidence: 0, upright_deg: null, frames: 0, burst_ms: 80, stage: 'none', reason: 'camera_in_use' },
];
const handlers = new Set<(e: NodePresenceNativeEvent) => void>();
const emit = (e: NodePresenceNativeEvent) => handlers.forEach((h) => h(e));
let asked = 0;
const native: NativePresence = {
  available: true,
  start: () => {
    setTimeout(() => emit({ type: 'state', state: 'ready' }), 20);
    return 'ok';
  },
  stop: (reason) => say({ k: 'native_stop', reason }),
  burst: (id, req) => {
    const answer = SCRIPT[asked++ % SCRIPT.length]!;
    say({ k: 'burst_asked', id, frames: req.frames, posture: req.posture });
    setTimeout(() => {
      emit({ type: 'camera', open: true });
      setTimeout(() => {
        emit({ type: 'camera', open: false });
        emit({ type: 'burst', id, present: null, posture: null, confidence: 0, upright_deg: null, frames: 0, burst_ms: 0, stage: 'none', reason: '', ...answer } as Burst);
      }, 60);
    }, 20);
    return 'ok';
  },
  onEvent: (h) => {
    handlers.add(h);
    return () => handlers.delete(h);
  },
};

async function main(): Promise<void> {
  const outbox = new NodeOutbox(new SqliteDb(), { newInstallId: () => crypto.randomUUID() });
  await outbox.open();
  const events = createNodeEvents();
  events.link.on((l) => say({ k: 'link', state: l.kind, features: l.features ?? null }));
  events.config.on((c) => say({ k: 'config', version: c.version, camera: c.config.consent.camera, presence: c.config.presence, rejected: c.rejected }));

  let ctl!: NodePresenceController;
  const channel: NodeChannel = new NodeChannel({
    nodeId: 'pixel7',
    clock: systemClock,
    events,
    openSocket,
    url: () => url,
    getToken: async () => token,
    outbox,
    config: metaConfigStore(outbox),
    device: { appVersion: '0.0.0-live', build: 1, display: { w: 2400, h: 1080, density: 420, fps_max: 60 } },
    extraCapabilities: ['camera'],
    sensors: { on: () => ctl.sensors.on(), stop: (n, w) => ctl.sensors.stop(n, w), resume: () => ctl.sensors.resume?.() },
  });
  ctl = new NodePresenceController({
    native,
    clock: systemClock,
    config: () => channel.getConfig(),
    appActive: () => true,
    minutesNow: () => 12 * 60,
    heat: () => ({ tempC: 31, status: 0 }),
    sendPresence: (p) => {
      const sent = channel.sendPresence(p);
      say({ k: 'frame', sent, payload: p });
      return sent;
    },
    emitEvent: (e) => void channel.emit(TOPIC_EVENT, e),
    onChange: (state, view) => say({ k: 'state', state, view }),
  });
  events.link.on((l) => ctl.onLink(l));
  events.config.on((c) => ctl.onConfig(c.previous, c.config));
  ctl.start();
  const tick = setInterval(() => ctl.tick(), 250);
  await channel.start();

  await new Promise((r) => setTimeout(r, seconds * 1000));
  clearInterval(tick);
  ctl.dispose();
  channel.stop('live_check_done');
  await new Promise((r) => setTimeout(r, 300));
  say({ k: 'done', pending: (await outbox.stats()).pending });
  process.exit(0);
}

main().catch((e) => {
  console.error('live-node-presence client failed:', (e as Error).message);
  process.exit(1);
});
