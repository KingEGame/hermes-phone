/**
 * Launcher-shortcut deep links — the pure half (`hermes-phone://quick/<action>`).
 *
 * The three shortcuts Android shows on a long press of the app icon are written by
 * `plugins/shortcuts.js`; this module is the only place that turns their URL back into an action,
 * so a renamed path in the plugin fails a unit test instead of silently doing nothing on the phone.
 *
 * Resolution of the action (create a chat, open the newest one) needs the bridge, so it happens in
 * HomeScreen — a shortcut that only opened Home and stopped there would be a lie.
 */

/** What a shortcut asks for. Path segment in the URL is the same string. */
export type QuickAction = 'new-chat' | 'dictate' | 'last-chat';

export const QUICK_ACTIONS: readonly QuickAction[] = ['new-chat', 'dictate', 'last-chat'];

/** `hermes-phone://quick/new-chat`. Mirrors `shortcutUrl()` in plugins/shortcuts.js. */
export function quickUrl(action: QuickAction): string {
  return `hermes-phone://quick/${action}`;
}

export function isQuickAction(value: unknown): value is QuickAction {
  return typeof value === 'string' && (QUICK_ACTIONS as readonly string[]).includes(value);
}

/**
 * The action a URL asks for, or null when it is not a shortcut link (pair/session/share links and
 * everything React Navigation handles on its own must fall through untouched).
 *
 * Accepts a trailing slash and ignores `?query`/`#hash`; scheme and host are case-insensitive, the
 * action itself is matched exactly (Android lowercases the scheme, never the path).
 */
export function parseQuickUrl(url: string | null | undefined): QuickAction | null {
  if (!url) return null;
  const bare = url.trim().split(/[?#]/)[0];
  const m = /^hermes-phone:\/\/quick\/([^/]+)\/?$/i.exec(bare);
  if (!m) return null;
  const action = m[1];
  return isQuickAction(action) ? action : null;
}
