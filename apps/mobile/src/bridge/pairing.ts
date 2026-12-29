/**
 * Pairing store: every PC this phone is paired with, and which one is active.
 *
 * Pure apart from the injected `KV` (SecureStore in the app, a Map in tests): migration of the old
 * single-PC keys and the "which hub is active" rules are unit-tested in Node. The SecureStore binding
 * lives in pairing.device.ts.
 *
 * Layout (SecureStore has no key listing, so an explicit index is the source of truth):
 *   hubs_index        {v:2, active:<key>, hubs:[{key,hubId,pcName,baseUrl}]}
 *   hub.<key>.token   device token of that PC
 *   hub.<key>.device  device id on that PC
 *   hub.<key>.addrs   JSON array of that PC's known addresses
 * The index stays small (a name and one address per PC); the bulky per-PC data lives beside it.
 */
import { normalizeBaseUrl } from './client';
import { mergeAddresses } from './network';

export const INDEX_KEY = 'hubs_index';

/** Pre-multi-PC keys (one phone ↔ one PC), read once and rewritten under the index. */
export const LEGACY_KEYS = {
  baseUrl: 'hub_base_url',
  token: 'device_token',
  deviceId: 'device_id',
  pcName: 'hub_display_name',
  hubId: 'hub_id',
  addresses: 'hub_addresses',
} as const;

export interface Pairing {
  /** Address the phone paired through (always part of `addresses`). */
  baseUrl: string;
  /** Every known address of this PC, best first (LAN → Tailscale IP → MagicDNS). */
  addresses: string[];
  token: string | null;
  deviceId: string | null;
  pcName: string | null;
  hubId: string | null;
}

/** What the hub switcher needs, without loading every token. */
export interface HubRecord {
  /** Stable storage key, derived from the PC's hubId (or its paired address). */
  key: string;
  hubId: string | null;
  pcName: string | null;
  baseUrl: string;
}

export interface HubState {
  /** Newest first. */
  hubs: HubRecord[];
  /** Key of the hub in use; falls back to the first hub. */
  active: string | null;
}

/** The few key/value operations the store needs (expo-secure-store satisfies this as is). */
export interface KV {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  del(key: string): Promise<void>;
}

const INDEX_VERSION = 2;

export const EMPTY_PAIRING: Pairing = {
  baseUrl: '',
  addresses: [],
  token: null,
  deviceId: null,
  pcName: null,
  hubId: null,
};

export function emptyState(): HubState {
  return { hubs: [], active: null };
}

/** Cursor Hub (≤ 0.1.x) paired against :8787 — that token means nothing to the Hermes bridge. */
export function isLegacyHubUrl(url: string | null | undefined): boolean {
  return /:8787\/?$/.test((url ?? '').trim());
}

/** Storage key for one PC: its hubId when known, else the address it paired through. */
export function hubKeyFor(p: Pick<Pairing, 'hubId' | 'baseUrl'>): string {
  const raw = (p.hubId?.trim() || normalizeBaseUrl(p.baseUrl) || 'pc').toLowerCase();
  const clean = raw.replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 100);
  return `h_${clean || 'pc'}`;
}

export function recordFor(p: Pairing): HubRecord {
  return {
    key: hubKeyFor(p),
    hubId: p.hubId?.trim() || null,
    pcName: p.pcName?.trim() || null,
    baseUrl: normalizeBaseUrl(p.baseUrl),
  };
}

/** null when there is no usable index (corrupt / first launch) — callers then try the legacy keys. */
export function parseIndex(raw: string | null): HubState | null {
  if (!raw) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  const obj = v as { v?: unknown; active?: unknown; hubs?: unknown };
  if (!obj || typeof obj !== 'object' || obj.v !== INDEX_VERSION || !Array.isArray(obj.hubs)) return null;
  const hubs: HubRecord[] = [];
  for (const item of obj.hubs) {
    const h = item as Record<string, unknown>;
    if (!h || typeof h.key !== 'string' || !h.key || typeof h.baseUrl !== 'string') continue;
    const baseUrl = normalizeBaseUrl(h.baseUrl);
    if (!baseUrl || hubs.some((x) => x.key === h.key)) continue;
    hubs.push({
      key: h.key,
      hubId: typeof h.hubId === 'string' && h.hubId ? h.hubId : null,
      pcName: typeof h.pcName === 'string' && h.pcName.trim() ? h.pcName.trim() : null,
      baseUrl,
    });
  }
  const active = typeof obj.active === 'string' && hubs.some((h) => h.key === obj.active) ? obj.active : null;
  return { hubs, active: active ?? hubs[0]?.key ?? null };
}

export function serializeIndex(state: HubState): string {
  return JSON.stringify({ v: INDEX_VERSION, active: state.active, hubs: state.hubs });
}

/** Add a PC, or refresh the one already stored under the same key (its slot is kept). */
export function upsertRecord(state: HubState, p: Pairing): HubState {
  const rec = recordFor(p);
  const seen = state.hubs.some((h) => h.key === rec.key);
  const hubs = seen ? state.hubs.map((h) => (h.key === rec.key ? rec : h)) : [rec, ...state.hubs];
  return { hubs, active: state.active && hubs.some((h) => h.key === state.active) ? state.active : rec.key };
}

/** Unknown keys are ignored: the active hub always exists. */
export function activateRecord(state: HubState, key: string): HubState {
  return state.hubs.some((h) => h.key === key) ? { ...state, active: key } : state;
}

export function renameRecord(state: HubState, key: string, name: string | null): HubState {
  const clean = name?.trim() || null;
  return { ...state, hubs: state.hubs.map((h) => (h.key === key ? { ...h, pcName: clean } : h)) };
}

/** Dropping the active hub moves the phone to the next one (or leaves it unpaired). */
export function forgetRecord(state: HubState, key: string): HubState {
  const hubs = state.hubs.filter((h) => h.key !== key);
  const preferred = state.active === key ? null : state.active;
  const active = preferred && hubs.some((h) => h.key === preferred) ? preferred : hubs[0]?.key ?? null;
  return { hubs, active };
}

function hubKeys(key: string): { token: string; device: string; addrs: string } {
  return { token: `hub.${key}.token`, device: `hub.${key}.device`, addrs: `hub.${key}.addrs` };
}

function parseAddresses(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

async function writeHub(kv: KV, p: Pairing): Promise<void> {
  const k = hubKeys(hubKeyFor(p));
  await Promise.all([
    p.token ? kv.set(k.token, p.token) : kv.del(k.token),
    p.deviceId ? kv.set(k.device, p.deviceId) : kv.del(k.device),
    p.addresses.length ? kv.set(k.addrs, JSON.stringify(p.addresses)) : kv.del(k.addrs),
  ]);
}

async function readLegacy(kv: KV): Promise<{ pairing: Pairing | null; legacyServer: boolean }> {
  const [baseUrl, token, deviceId, pcName, hubId, addrs] = await Promise.all([
    kv.get(LEGACY_KEYS.baseUrl),
    kv.get(LEGACY_KEYS.token),
    kv.get(LEGACY_KEYS.deviceId),
    kv.get(LEGACY_KEYS.pcName),
    kv.get(LEGACY_KEYS.hubId),
    kv.get(LEGACY_KEYS.addresses),
  ]);
  if (isLegacyHubUrl(baseUrl)) return { pairing: null, legacyServer: true };
  if (!token) return { pairing: null, legacyServer: false };
  const base = normalizeBaseUrl(baseUrl || '');
  return {
    pairing: {
      baseUrl: base,
      addresses: mergeAddresses(parseAddresses(addrs), [base]),
      token,
      deviceId: deviceId || null,
      pcName: pcName || null,
      hubId: hubId || null,
    },
    legacyServer: false,
  };
}

async function dropLegacy(kv: KV): Promise<void> {
  await Promise.all(Object.values(LEGACY_KEYS).map((k) => kv.del(k)));
}

/**
 * Read the hub list, migrating the old single-PC pairing on first launch after the upgrade:
 * the phone stays paired (same token, same device id), it just gains a one-entry hub list.
 */
export async function loadHubState(kv: KV): Promise<HubState> {
  const parsed = parseIndex(await kv.get(INDEX_KEY));
  if (parsed) return parsed;
  const legacy = await readLegacy(kv);
  if (legacy.pairing) {
    const p = legacy.pairing;
    const state = upsertRecord(emptyState(), p);
    await writeHub(kv, p);
    await saveHubState(kv, state);
    await dropLegacy(kv);
    return state;
  }
  if (legacy.legacyServer) await dropLegacy(kv);
  const state = emptyState();
  await saveHubState(kv, state);
  return state;
}

export async function saveHubState(kv: KV, state: HubState): Promise<void> {
  await kv.set(INDEX_KEY, serializeIndex(state));
}

/** The full pairing of one stored hub; null when its token is gone (half-written entry). */
export async function loadHub(kv: KV, record: HubRecord): Promise<Pairing | null> {
  const k = hubKeys(record.key);
  const [token, deviceId, rawAddrs] = await Promise.all([kv.get(k.token), kv.get(k.device), kv.get(k.addrs)]);
  if (!token) return null;
  const baseUrl = normalizeBaseUrl(record.baseUrl);
  return {
    baseUrl,
    addresses: mergeAddresses(parseAddresses(rawAddrs), [baseUrl]),
    token,
    deviceId: deviceId || null,
    pcName: record.pcName,
    hubId: record.hubId,
  };
}

/** Store a freshly paired (or re-paired) PC; `makeActive` brings the phone onto it. */
export async function saveHub(kv: KV, p: Pairing, makeActive = true): Promise<HubState> {
  const state = upsertRecord(await loadHubState(kv), p);
  const next = makeActive ? activateRecord(state, hubKeyFor(p)) : state;
  await writeHub(kv, p);
  await saveHubState(kv, next);
  return next;
}

/** The PC reported new addresses (new Wi-Fi / Tailscale IP): keep them for roaming. */
export async function persistAddresses(kv: KV, key: string, addresses: string[]): Promise<void> {
  await kv.set(hubKeys(key).addrs, JSON.stringify(addresses));
}

export async function setActiveHub(kv: KV, state: HubState, key: string): Promise<HubState> {
  const next = activateRecord(state, key);
  await saveHubState(kv, next);
  return next;
}

export async function renameHub(kv: KV, state: HubState, key: string, name: string | null): Promise<HubState> {
  const next = renameRecord(state, key, name);
  await saveHubState(kv, next);
  return next;
}

/** Forget one PC: its token, device id and addresses are deleted with the index entry. */
export async function forgetHub(kv: KV, state: HubState, key: string): Promise<HubState> {
  const next = forgetRecord(state, key);
  const k = hubKeys(key);
  await Promise.all([kv.del(k.token), kv.del(k.device), kv.del(k.addrs)]);
  await saveHubState(kv, next);
  return next;
}
