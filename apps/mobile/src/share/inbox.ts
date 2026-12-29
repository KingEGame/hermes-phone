/**
 * One-slot intray for incoming shares.
 *
 * Android delivers a share to the running activity (`OnNewIntent` → `onShare`) or as the launch
 * intent of a cold start (`takeInitial`). Both paths land here; the app then routes to the Share
 * screen with the payload's id. Keeping it out of React state means the screen can be opened,
 * rotated or re-mounted without losing what the user shared.
 */
import { parseSharePayload, type SharePayload } from './payload';

let latest: SharePayload | null = null;
const listeners = new Set<(p: SharePayload) => void>();

/** Normalises a native payload and remembers it; repeats with the same id are ignored. */
export function offerShare(raw: unknown): SharePayload | null {
  const p = parseSharePayload(raw);
  if (!p) return null;
  if (latest?.id === p.id) return latest;
  latest = p;
  for (const fn of listeners) {
    try {
      fn(p);
    } catch {
      // a screen that already unmounted must not break delivery for the others
    }
  }
  return p;
}

/** The payload the Share screen should show (optionally pinned to a route's id). */
export function currentShare(id?: string): SharePayload | null {
  if (!latest) return null;
  return !id || latest.id === id ? latest : null;
}

/** Forget a payload once it was sent or dismissed. */
export function clearShare(id?: string): void {
  if (!id || latest?.id === id) latest = null;
}

/** Notify a mounted screen when another share arrives while it is open. */
export function subscribeShare(fn: (p: SharePayload) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
