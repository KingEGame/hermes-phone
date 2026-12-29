/**
 * Live check for the multi-PC pairing store, no APK needed: two real bridge servers (two PCs:
 * separate HERMES_HOME → different hubIds) are paired with the app's own client, both land in the real
 * pairing store (file-backed KV), the active hub switches, REST data follows the switch, and the live
 * socket opens only with the active hub's pair. Driven by scripts/live-multi-hub.sh.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { BridgeClient, newClientMessageId } from '../src/bridge/client';
import { BridgeSocket } from '../src/bridge/socket';
import { mergeAddresses } from '../src/bridge/network';
import {
  hubKeyFor,
  loadHub,
  loadHubState,
  saveHub,
  setActiveHub,
  type HubRecord,
  type KV,
  type Pairing,
} from '../src/bridge/pairing';
import type { WsServerEvent } from '../src/bridge/types';

const [aUrl, aPairId, aCode, bUrl, bPairId, bCode, kvPath] = process.argv.slice(2);
if (!kvPath) throw new Error('usage: live-multi-hub.ts <aUrl> <aPairId> <aCode> <bUrl> <bPairId> <bCode> <kvPath>');

let failed = 0;
const check = (name: string, ok: boolean | null, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed++;
};

/** Same shape as the app's SecureStore binding: one JSON file, one item per key. */
class FileKV implements KV {
  constructor(private readonly path: string) {}
  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, string>;
    } catch {
      return {};
    }
  }
  private write(map: Record<string, string>): void {
    writeFileSync(this.path, JSON.stringify(map, null, 2), { mode: 0o600 });
  }
  async get(key: string): Promise<string | null> {
    return this.read()[key] ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    const map = this.read();
    map[key] = value;
    this.write(map);
  }
  async del(key: string): Promise<void> {
    const map = this.read();
    delete map[key];
    this.write(map);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 8000, stepMs = 200): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

async function pairPc(url: string, pairId: string, code: string, label: string): Promise<{ pairing: Pairing; hubId: string }> {
  const c = new BridgeClient({ baseUrl: url });
  const health = await c.health();
  const res = await c.pairComplete({
    code,
    pairId,
    deviceName: `live-check-${label}`,
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  return {
    hubId: res.hub.hubId,
    pairing: {
      baseUrl: url,
      addresses: mergeAddresses(res.hub.addresses, [url]),
      token: res.deviceToken,
      deviceId: res.deviceId,
      pcName: `live ${label} (${health.hub.displayName})`,
      hubId: res.hub.hubId,
    },
  };
}

const activeRecord = (state: { hubs: HubRecord[]; active: string | null }): HubRecord | null =>
  state.hubs.find((h) => h.key === state.active) ?? null;

async function main(): Promise<void> {
  // 1. Pair two real PCs with the app's own pairing client.
  const a = await pairPc(aUrl!, aPairId!, aCode!, 'A');
  const b = await pairPc(bUrl!, bPairId!, bCode!, 'B');
  check('two distinct PCs answer and pair', a.hubId !== b.hubId, `${a.hubId} / ${b.hubId}`);

  // 2. Both go into the real store; the newest pairing becomes active.
  const kv = new FileKV(kvPath!);
  let state = await saveHub(kv, a.pairing, true);
  check('first PC stored as one hub', state.hubs.length === 1 && state.active === hubKeyFor(a.pairing), state.active ?? '');
  state = await saveHub(kv, b.pairing, true);
  check('second PC added, list has two', state.hubs.length === 2, state.hubs.map((h) => h.pcName).join(' | '));
  check('newest PC is active', state.active === hubKeyFor(b.pairing), `${state.hubs.find((h) => h.key === state.active)?.pcName}`);

  // 3. "App restart": a fresh store instance reads the same file.
  const reloaded = await loadHubState(new FileKV(kvPath!));
  check('both hubs survive a restart, active preserved', reloaded.hubs.length === 2 && reloaded.active === state.active);
  const recB = activeRecord(reloaded)!;
  const pairingB = await loadHub(new FileKV(kvPath!), recB);
  check('the active hub keeps its own token after restart', pairingB?.token === b.pairing.token && pairingB?.deviceId === b.pairing.deviceId);
  const pairingAStored = await loadHub(new FileKV(kvPath!), reloaded.hubs.find((h) => h.hubId === a.hubId)!);
  check('the other hub still has a different token', pairingAStored?.token === a.pairing.token && pairingAStored?.token !== pairingB?.token);

  // 4. Switch to A and make A's data differ from B's (a new phone chat → agent run → session).
  state = await setActiveHub(new FileKV(kvPath!), reloaded, hubKeyFor(a.pairing));
  check('switch to A is persisted', (await loadHubState(new FileKV(kvPath!))).active === hubKeyFor(a.pairing));
  const hubA = await loadHub(new FileKV(kvPath!), activeRecord(state)!);
  const clientA = new BridgeClient({ baseUrl: hubA!.baseUrl, token: hubA!.token });
  const hA = await clientA.health();
  check('REST follows the active hub (A)', hA.hub.hubId === a.hubId, hA.hub.hubId);

  const { chatId } = await clientA.newChat();
  const text = `multi-hub live ${Date.now()}`;
  const sent = await clientA.send(chatId, text, newClientMessageId());
  check('message accepted on the active hub', sent.accepted === true, chatId);
  let sid: string | null = null;
  const resolved = await until(async () => {
    const r = await clientA.chatSession(chatId).catch(() => ({ sessionId: null }));
    sid = r.sessionId ?? null;
    return sid != null;
  }, 12_000, 400);
  check('the chat became a session on A', resolved && !!sid, sid ?? 'none');
  const sessionsA = await clientA.sessions({ limit: 50 });
  check('A lists that session', !!sid && sessionsA.items.some((s) => s.id === sid), `${sessionsA.items.length} sessions`);

  // 5. Switch to B: the same app now talks to the other PC, which never saw that chat.
  state = await setActiveHub(new FileKV(kvPath!), state, hubKeyFor(b.pairing));
  const hubB = await loadHub(new FileKV(kvPath!), activeRecord(state)!);
  const clientB = new BridgeClient({ baseUrl: hubB!.baseUrl, token: hubB!.token });
  const hB = await clientB.health();
  check('REST follows the active hub (B)', hB.hub.hubId === b.hubId, hB.hub.hubId);
  const sessionsB = await clientB.sessions({ limit: 50 });
  check('B does not know A\'s new session (per-PC history)', !sessionsB.items.some((s) => s.id === sid));

  // 6. The live socket opens with the active hub's pair, and only with it.
  const openWith = async (baseUrl: string, token: string) => {
    const events: WsServerEvent[] = [];
    const sock = new BridgeSocket({
      baseUrl,
      token,
      getSince: () => 0,
      onEvent: (ev) => events.push(ev),
      backoffMinMs: 200,
    });
    sock.start();
    const open = await until(() => sock.getState() === 'open', 6000);
    const hello = await until(() => events.some((e) => e.type === 'server.hello'), 6000);
    const code = events.find((e) => e.type === 'error') as { code?: string } | undefined;
    return { sock, open, hello, events, code: code?.code ?? '' };
  };

  const onB = await openWith(hubB!.baseUrl, hubB!.token!);
  check('socket on the active hub B: open + server.hello', onB.open && onB.hello, `${onB.sock.getState()}`);
  onB.sock.stop();

  const onA = await openWith(hubA!.baseUrl, hubA!.token!);
  check('socket on the other hub A: open + server.hello', onA.open && onA.hello, `${onA.sock.getState()}`);
  onA.sock.stop();

  // A hub's token must not authenticate on (or stream from) the other PC: switching has to move the socket.
  const crossed = await openWith(hubA!.baseUrl, hubB!.token!);
  check('B\'s token is rejected by A (sockets are per hub)', !crossed.hello && (crossed.code === 'UNAUTHORIZED' || crossed.sock.getState() === 'closed'), crossed.code || crossed.sock.getState());
  crossed.sock.stop();

  // 7. Back to B → data and socket come back to B.
  state = await setActiveHub(new FileKV(kvPath!), state, hubKeyFor(b.pairing));
  const back = await loadHub(new FileKV(kvPath!), activeRecord(state)!);
  const clientBack = new BridgeClient({ baseUrl: back!.baseUrl, token: back!.token });
  check('switching back restores B\'s token', back?.token === b.pairing.token);
  check('switching back restores B\'s gateway', (await clientBack.health()).hub.hubId === b.hubId);

  if (failed) {
    console.log(`\nFAILED ${failed} check(s)`);
    process.exit(1);
  }
  console.log('\nALL LIVE CHECKS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
