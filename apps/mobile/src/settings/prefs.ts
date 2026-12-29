/**
 * Privacy settings — the decision layer behind "what a notification may show" and "a message needs
 * an unlock before it leaves the phone". Pure on purpose (no SecureStore, no native calls) so the
 * reducer, the preview text and the send gate are unit-tested directly; `security/app-lock.ts` owns
 * the storage and `modules/hermes-background` mirrors `notificationBody()` natively (the service
 * builds notifications while no React code is running).
 */
import { decideLock, parseLockSettings, DEFAULT_LOCK_SETTINGS } from '../security/lock-policy';
import type { DeviceAuth, LockSettings } from '../security/lock-policy';

/** Body of a notification whose text the user asked not to see. Mirrored in strings.xml (`hermes_replied`). */
export const PREVIEW_PLACEHOLDER = 'Hermes replied';

/** Longest preview in a notification body (one shade line, a little more in the expanded card). */
export const PREVIEW_MAX = 160;

/** A single durable settings blob: the locks plus the notification-preview switch. */
export type SettingsAction =
  | { type: 'load'; raw: string | null }
  | { type: 'set'; key: keyof LockSettings; value: boolean }
  | { type: 'reset' };

export const INITIAL_SETTINGS: LockSettings = DEFAULT_LOCK_SETTINGS;

/**
 * The whole settings state machine. `load` re-reads the persisted blob with the same tolerance as
 * `parseLockSettings` (a corrupt value falls back to defaults); `set` flips one switch and never
 * invents fields (an unknown key is ignored); `reset` returns the defaults.
 */
export function reduceSettings(state: LockSettings, action: SettingsAction): LockSettings {
  switch (action.type) {
    case 'load':
      return parseLockSettings(action.raw);
    case 'set':
      if (typeof state[action.key] !== 'boolean') return state;
      return { ...state, [action.key]: action.value };
    case 'reset':
      return { ...DEFAULT_LOCK_SETTINGS };
    default:
      return state;
  }
}

/** Any lock on the app itself (not "approve on the PC"): used to decide what a lock screen may show. */
export function locksApp(settings: LockSettings): boolean {
  return settings.lockSend || settings.lockOpen;
}

/**
 * Markdown out of one line of a reply. Only inline markers are removed (a preview is one line), and
 * `_`/`*` are unwrapped rather than deleted so `check_session` survives intact.
 */
export function stripMarkdown(line: string): string {
  return line
    .replace(/^\s*#{1,6}\s+/, '') // # heading
    .replace(/^\s*>\s?/, '') // > quote
    .replace(/^\s*[-*+]\s+/, '') // - bullet
    .replace(/^\s*\d+[.)]\s+/, '') // 1. ordered item
    .replace(/^\s*([-*_])\1{2,}\s*$/, '') // --- rule
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // [text](url) / ![alt](url) → its text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2')
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** First line of a reply with the markdown removed, cut to `max` characters. Empty when nothing readable. */
export function previewLine(content: string, max = PREVIEW_MAX): string {
  for (const raw of content.replace(/\r\n?/g, '\n').split('\n')) {
    const line = stripMarkdown(raw);
    if (!line) continue;
    return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
  }
  return '';
}

export interface NotificationBody {
  /** true when the body carries the reply's own words. */
  preview: boolean;
  /** What the card says (placeholder when the reply may not be shown). */
  text: string;
  /** The session title may quote the reply, so it only travels with a visible preview. */
  showTitle: boolean;
}

/**
 * What a reply notification may show. Privacy beats convenience: the text is only shown when the
 * user asked for previews *and* the app is not locked while the device is locked. Everything else
 * — the default — is the neutral "Hermes replied".
 */
export function notificationBody(
  content: string,
  settings: LockSettings,
  device: { locked: boolean },
): NotificationBody {
  const allowed = settings.notifyPreview && !(locksApp(settings) && device.locked);
  if (!allowed) return { preview: false, text: PREVIEW_PLACEHOLDER, showTitle: false };
  const line = previewLine(content);
  if (!line) return { preview: false, text: PREVIEW_PLACEHOLDER, showTitle: false };
  return { preview: true, text: line, showTitle: true };
}

/**
 * The exact sequence a send runs before it reaches the queue: with "unlock to send" on, the phone
 * asks for fingerprint / PIN and a cancelled prompt cancels the send (the draft stays). When the
 * phone has nothing to ask with, `decideLock` answers `unavailable` and the message goes out —
 * a lock that cannot be satisfied must not lock the operator out.
 */
export async function gateSend(
  settings: LockSettings,
  device: DeviceAuth,
  prompt: (message: string) => Promise<boolean>,
): Promise<boolean> {
  if (decideLock(settings.lockSend, device) !== 'prompt') return true;
  return prompt('Unlock to send this message');
}
