import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EMPTY_PAIRING,
  INDEX_KEY,
  LEGACY_KEYS,
  activateRecord,
  emptyState,
  forgetHub,
  forgetRecord,
  hubKeyFor,
  loadHub,
  loadHubState,
  parseIndex,
  persistAddresses,
  renameHub,
  saveHub,
  serializeIndex,
  setActiveHub,
  upsertRecord,
  type HubState,
  type KV,
  type Pairing,
} from './pairing';

class MemKV implements KV {
  readonly map = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async del(key: string): Promise<void> {
    this.map.delete(key);
  }
}

const pairing = (over: Partial<Pairing> = {}): Pairing => ({
  ...EMPTY_PAIRING,
  baseUrl: 'https://192.168.1.20:8788',
  addresses: ['https://192.168.1.20:8788'],
  token: 'tok-a',
  deviceId: 'dev-a',
  pcName: 'Desk PC',
  hubId: 'hub-a',
  ...over,
});

/** Seeds the pre-multi-PC SecureStore keys of a phone paired to one PC. */
async function seedLegacy(kv: KV, p: Pairing): Promise<void> {
  await kv.set(LEGACY_KEYS.baseUrl, p.baseUrl);
  await kv.set(LEGACY_KEYS.token, p.token ?? '');
  await kv.set(LEGACY_KEYS.deviceId, p.deviceId ?? '');
  await kv.set(LEGACY_KEYS.pcName, p.pcName ?? '');
  await kv.set(LEGACY_KEYS.hubId, p.hubId ?? '');
  await kv.set(LEGACY_KEYS.addresses, JSON.stringify(p.addresses));
}

describe('pairing store — migration', () => {
  it('turns the old single pairing into one hub without re-pairing', async () => {
    const kv = new MemKV();
    const old = pairing();
    await seedLegacy(kv, old);

    const state = await loadHubState(kv);
    assert.equal(state.hubs.length, 1);
    const rec = state.hubs[0]!;
    assert.equal(rec.key, hubKeyFor(old));
    assert.equal(rec.pcName, 'Desk PC');
    assert.equal(rec.hubId, 'hub-a');
    assert.equal(state.active, rec.key);

    const loaded = await loadHub(kv, rec);
    assert.equal(loaded?.token, 'tok-a', 'the device token survives the upgrade');
    assert.equal(loaded?.deviceId, 'dev-a');
    assert.deepEqual(loaded?.addresses, ['https://192.168.1.20:8788']);
    assert.equal(loaded?.pcName, 'Desk PC');

    assert.ok(kv.map.has(INDEX_KEY), 'index written');
    for (const k of Object.values(LEGACY_KEYS)) assert.equal(kv.map.has(k), false, `${k} dropped`);
  });

  it('is idempotent — the second launch reads the index, not the legacy keys', async () => {
    const kv = new MemKV();
    await seedLegacy(kv, pairing());
    const first = await loadHubState(kv);
    await kv.set(LEGACY_KEYS.token, 'stale');
    const second = await loadHubState(kv);
    assert.deepEqual(second, first);
  });

  it('drops a Cursor Hub pairing (port 8787) instead of migrating it', async () => {
    const kv = new MemKV();
    await seedLegacy(kv, pairing({ baseUrl: 'https://10.0.0.5:8787', addresses: ['https://10.0.0.5:8787'] }));
    const state = await loadHubState(kv);
    assert.deepEqual(state, { hubs: [], active: null });
    for (const k of Object.values(LEGACY_KEYS)) assert.equal(kv.map.has(k), false);
  });

  it('starts empty on a fresh install and persists that fact', async () => {
    const kv = new MemKV();
    assert.deepEqual(await loadHubState(kv), { hubs: [], active: null });
    assert.ok(kv.map.has(INDEX_KEY));
  });

  it('recovers the legacy pairing when the index is corrupt', async () => {
    const kv = new MemKV();
    await seedLegacy(kv, pairing());
    await kv.set(INDEX_KEY, '{not json');
    const state = await loadHubState(kv);
    assert.equal(state.hubs.length, 1);
    assert.equal((await loadHub(kv, state.hubs[0]!))?.token, 'tok-a');
  });
});

describe('pairing store — two PCs and the active one', () => {
  const second = pairing({
    baseUrl: 'https://100.101.102.103:8788',
    addresses: ['https://100.101.102.103:8788'],
    token: 'tok-b',
    deviceId: 'dev-b',
    pcName: 'Laptop',
    hubId: 'hub-b',
  });

  it('keeps both and makes the newly paired PC active, newest first', async () => {
    const kv = new MemKV();
    await saveHub(kv, pairing());
    const state = await saveHub(kv, second);
    assert.deepEqual(state.hubs.map((h) => h.hubId), ['hub-b', 'hub-a']);
    assert.equal(state.active, hubKeyFor(second));
    assert.equal((await loadHub(kv, state.hubs[0]!))?.token, 'tok-b');
    assert.equal((await loadHub(kv, state.hubs[1]!))?.token, 'tok-a');
  });

  it('switches the active hub and remembers it across launches', async () => {
    const kv = new MemKV();
    await saveHub(kv, pairing());
    const two = await saveHub(kv, second);
    const back = await setActiveHub(kv, two, hubKeyFor(pairing()));
    assert.equal(back.active, hubKeyFor(pairing()));
    assert.equal((await loadHubState(kv)).active, hubKeyFor(pairing()));
  });

  it('ignores a switch to a hub that is not stored', async () => {
    const kv = new MemKV();
    const state = await saveHub(kv, pairing());
    const same = await setActiveHub(kv, state, 'h_ghost');
    assert.equal(same.active, state.active);
  });

  it('re-pairing the same hubId updates its slot instead of duplicating it', async () => {
    const kv = new MemKV();
    await saveHub(kv, pairing());
    await saveHub(kv, second);
    const again = await saveHub(kv, pairing({ baseUrl: 'https://192.168.1.77:8788', token: 'tok-a2' }));
    assert.equal(again.hubs.length, 2);
    const rec = again.hubs.find((h) => h.hubId === 'hub-a')!;
    assert.equal(rec.baseUrl, 'https://192.168.1.77:8788');
    assert.equal((await loadHub(kv, rec))?.token, 'tok-a2');
    assert.equal(again.active, rec.key);
  });

  it('follows a PC that roams to a new address (same hub key, new base)', async () => {
    const kv = new MemKV();
    const state = await saveHub(kv, pairing());
    await persistAddresses(kv, state.active!, ['https://192.168.1.20:8788', 'https://100.64.1.2:8788']);
    assert.equal(hubKeyFor(pairing({ baseUrl: 'https://192.168.1.99:8788' })), hubKeyFor(pairing()));
    const loaded = await loadHub(kv, state.hubs[0]!);
    assert.deepEqual(loaded?.addresses, ['https://192.168.1.20:8788', 'https://100.64.1.2:8788']);
  });
});

describe('pairing store — rename and forget', () => {
  it('renames one hub without touching the other, and clears it with an empty name', async () => {
    const kv = new MemKV();
    await saveHub(kv, pairing());
    const state = await saveHub(kv, pairing({ hubId: 'hub-b', baseUrl: 'https://100.1.2.3:8788', pcName: 'Laptop' }));
    const renamed = await renameHub(kv, state, hubKeyFor(pairing({ hubId: 'hub-b' })), '  Studio  ');
    assert.equal(renamed.hubs.find((h) => h.hubId === 'hub-b')?.pcName, 'Studio');
    assert.equal(renamed.hubs.find((h) => h.hubId === 'hub-a')?.pcName, 'Desk PC');
    const cleared = await renameHub(kv, renamed, hubKeyFor(pairing({ hubId: 'hub-b' })), '   ');
    assert.equal(cleared.hubs.find((h) => h.hubId === 'hub-b')?.pcName, null);
  });

  it('drops the active hub and hands the phone to the next one', async () => {
    const kv = new MemKV();
    const a = await saveHub(kv, pairing());
    const b = await saveHub(kv, pairing({ hubId: 'hub-b', baseUrl: 'https://100.1.2.3:8788', token: 'tok-b' }));
    assert.equal(b.active, hubKeyFor(pairing({ hubId: 'hub-b' })));
    const left = await forgetHub(kv, b, b.active!);
    assert.deepEqual(left.hubs.map((h) => h.hubId), ['hub-a']);
    assert.equal(left.active, hubKeyFor(pairing()));
    assert.equal((await loadHub(kv, a.hubs[0]!))?.token, 'tok-a', 'the other PC keeps its token');
    assert.equal(kv.map.has('hub.h_hub_b.token'), false, 'the dropped token is deleted');
  });

  it('leaves the phone unpaired when the last hub goes', async () => {
    const kv = new MemKV();
    const state = await saveHub(kv, pairing());
    const left = await forgetHub(kv, state, state.active!);
    assert.deepEqual(left, { hubs: [], active: null });
    assert.deepEqual(await loadHubState(kv), { hubs: [], active: null });
  });

  it('falls back to the first hub when the stored active key is unknown', () => {
    const state: HubState = {
      hubs: [
        { key: 'h_a', hubId: 'a', pcName: null, baseUrl: 'https://192.168.1.2:8788' },
        { key: 'h_b', hubId: 'b', pcName: null, baseUrl: 'https://192.168.1.3:8788' },
      ],
      active: 'h_gone',
    };
    const parsed = parseIndex(serializeIndex(state));
    assert.equal(parsed?.active, 'h_a');
    assert.equal(activateRecord(state, 'h_gone').active, 'h_gone', 'pure op is a no-op, the loader normalizes');
    assert.equal(forgetRecord(state, 'h_gone').hubs.length, 2);
  });

  it('skips junk records in the index and duplicate keys', () => {
    const raw = JSON.stringify({
      v: 2,
      active: 'h_a',
      hubs: [
        { key: 'h_a', hubId: 'a', pcName: 'A', baseUrl: '192.168.1.2:8788' },
        { key: 'h_a', hubId: 'a2', pcName: 'dup', baseUrl: '192.168.1.3:8788' },
        { key: '', hubId: 'x', baseUrl: 'https://192.168.1.4:8788' },
        { key: 'h_c' },
        null,
      ],
    });
    const parsed = parseIndex(raw);
    assert.deepEqual(parsed?.hubs.map((h) => h.key), ['h_a']);
    assert.equal(parsed?.hubs[0]?.baseUrl, 'https://192.168.1.2:8788');
  });

  it('treats a leading-whitespace name as no name', () => {
    assert.equal(upsertRecord(emptyState(), pairing({ pcName: '  ' })).hubs[0]?.pcName, null);
  });
});
