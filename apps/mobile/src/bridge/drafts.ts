/**
 * Per-chat composer drafts, kept for the lifetime of the app (JS runtime).
 *
 * Keyed by chatId — stable per phone chat, so switching between chats and
 * back restores each chat's draft. Foreign sessions (no chatId) fall back
 * to a session-scoped key; the "new chat" composer uses the shared "new" key.
 */
const drafts = new Map<string, string>();

export function draftKey(chatId: string | null | undefined, sessionId?: string | null): string {
  if (chatId) return chatId;
  if (sessionId) return `s:${sessionId}`;
  return "new";
}

export function getDraft(key: string): string {
  return drafts.get(key) ?? "";
}

export function setDraft(key: string, text: string): void {
  if (text) drafts.set(key, text);
  else drafts.delete(key);
}

export function clearDraft(key: string): void {
  drafts.delete(key);
}
