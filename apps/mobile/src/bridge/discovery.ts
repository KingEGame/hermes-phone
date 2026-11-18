/**
 * Find Hermes PCs on the phone's Wi-Fi: probe every host of the /24 for /v1/health on :8097.
 * HTTPS only (T16+: the bridge is TLS-only; the release app trusts the bridge root CA via its
 * network-security-config, so platform fetch verifies these probes natively).
 * Likely hosts are probed first and the scan stops early once `preferHubId` answers, so a
 * single PC is found in one short wave even on slow links.
 */
import * as Network from 'expo-network';
import { BridgeClient } from './client';
import { pool, prioritizeHosts, subnetHosts } from './network';
import { DEFAULT_BRIDGE_PORT } from './types';

export interface FoundPc {
  url: string;
  name: string;
  hubId: string;
  devicesPaired: number;
}

/** Per-probe budget: TCP + TLS handshake + health on a local Wi-Fi fits well under this. */
export const SCAN_PROBE_TIMEOUT_MS = 800;
export const SCAN_CONCURRENCY = 48;

export async function phoneLanIp(): Promise<string | null> {
  try {
    const state = await Network.getNetworkStateAsync();
    if (state.type !== Network.NetworkStateType.WIFI && state.type !== Network.NetworkStateType.ETHERNET) {
      return null;
    }
    const ip = await Network.getIpAddressAsync();
    return ip && ip !== '0.0.0.0' ? ip : null;
  } catch {
    return null;
  }
}

/** Resolves with every PC that answered; `onFound` fires as soon as each one does. */
export async function scanLan(opts: {
  port?: number;
  timeoutMs?: number;
  /** When set, the scan stops probing as soon as that PC is found. */
  preferHubId?: string;
  onFound?: (pc: FoundPc) => void;
} = {}): Promise<{ phoneIp: string | null; found: FoundPc[]; stoppedEarly: boolean }> {
  const phoneIp = await phoneLanIp();
  const hosts = prioritizeHosts(subnetHosts(phoneIp));
  const port = opts.port ?? DEFAULT_BRIDGE_PORT;
  const timeoutMs = opts.timeoutMs ?? SCAN_PROBE_TIMEOUT_MS;
  const seen = new Set<string>();
  const found: FoundPc[] = [];
  let stoppedEarly = false;
  await pool(
    hosts,
    SCAN_CONCURRENCY,
    async (host) => {
      if (stoppedEarly) return null;
      const url = `https://${host}:${port}`;
      const h = await new BridgeClient({ baseUrl: url, timeoutMs }).health();
      if (seen.has(h.hub.hubId)) return null; // same PC on two NICs
      seen.add(h.hub.hubId);
      const pc: FoundPc = { url, name: h.hub.displayName, hubId: h.hub.hubId, devicesPaired: h.pairing.devicesPaired };
      found.push(pc);
      opts.onFound?.(pc);
      if (opts.preferHubId && pc.hubId === opts.preferHubId) stoppedEarly = true;
      return pc;
    },
    () => stoppedEarly,
  );
  return { phoneIp, found, stoppedEarly };
}
