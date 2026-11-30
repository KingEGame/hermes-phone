/**
 * Where the Mate node channel dials, and when the phone tells the owner that Mate is silent.
 *
 * By default the channel follows the active bridge hub (the PC). When the owner sets a Mate host in Settings
 * (Mate runs on another machine, e.g. node2), only that host is dialled; the bridge/chat hub stays where it is.
 * Pure functions: no React, no storage; the provider reads and writes the setting.
 */
export const NODE_HOST_KEY = 'node_host_override';
/** The link is down this long before the phone shows "Mate is not responding". */
export const SILENT_ALERT_MS = 5 * 60_000;
export const SILENT_ALERT_KEY = 'node-silent';
export const SILENT_ALERT_TITLE = 'Mate не отвечает';
export const SILENT_ALERT_TEXT = 'Нет связи с Mate больше 5 минут.';

/** "node2.tail246b3f.ts.net", "100.65.92.78:8097" or "https://node2…" → "https://host"; '' → null (follow the hub); junk → undefined. */
export function normalizeNodeHost(raw: string): string | null | undefined {
  const s = raw.trim();
  if (!s) return null;
  const m = /^(?:https?:\/\/)?(\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?(?:\/.*)?$/i.exec(s);
  return m ? `https://${m[1].toLowerCase()}` : undefined;
}

/** The base URL for dial number `attempt` (two tries per address, like the bridge socket). */
export function pickNodeBase(a: { override: string | null; activeUrl: string | null; addresses: string[]; attempt: number }): string | null {
  const list = a.override ? [a.override] : [a.activeUrl, ...a.addresses.filter((u) => u !== a.activeUrl)].filter((u): u is string => !!u);
  return list.length ? list[Math.floor(a.attempt / 2) % list.length] : null;
}

/** True once a link that is not live has been down for SILENT_ALERT_MS. `downSinceMs` is null while live or off. */
export function silentAlertDue(downSinceMs: number | null, nowMs: number): boolean {
  return downSinceMs !== null && nowMs - downSinceMs >= SILENT_ALERT_MS;
}
