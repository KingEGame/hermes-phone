/**
 * A spoken reply and its text belong together: state.db holds the text (the transcript is TEXT),
 * the `voice.reply` frame only says "the PC also spoke this". So the text is the bubble and the
 * audio is a small ▶ on it; a stand-alone audio bubble remains only for a voice note with no text
 * to hang it on. Pure and unit-tested — the screen only renders what this decides.
 */
import type { VoiceReply } from '../bridge/mirror';
import type { ChatItem } from '../bridge/format';

/** TTS runs after the text reply is persisted; a voice note this much later answers something else. */
export const VOICE_PAIR_WINDOW_MS = 3 * 60_000;
/** Both stamps come from the PC's clock; this only absorbs the gap between the DB write and the frame. */
export const VOICE_PAIR_SLACK_MS = 5_000;

type MessageItem = Extract<ChatItem, { kind: 'message' }>;

export interface VoicePairing {
  /** `ChatItem.key` of the assistant message → the voice notes that speak it, oldest first. */
  byKey: Record<string, VoiceReply[]>;
  /** Voice notes with no text of their own yet — they keep their own bubble. */
  orphans: VoiceReply[];
}

function stamp(iso: string | null | undefined): number {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : NaN;
}

/**
 * Pair each voice note with the assistant text it speaks: the latest assistant text written no
 * later than the note (+ slack), not older than the window, with no user message in between
 * (a user message in between means the note belongs to a turn whose text is not here).
 */
export function pairVoiceReplies(items: ChatItem[], voice: VoiceReply[]): VoicePairing {
  const byKey: Record<string, VoiceReply[]> = {};
  const orphans: VoiceReply[] = [];
  const timed: { item: MessageItem; at: number }[] = [];
  for (const it of items) {
    if (it.kind !== 'message') continue;
    const at = stamp(it.message.createdAt);
    if (Number.isNaN(at)) continue;
    if (it.message.role === 'user' || (it.message.role === 'assistant' && it.message.content.trim())) {
      timed.push({ item: it, at });
    }
  }
  for (const v of [...voice].sort((a, b) => a.at - b.at)) {
    let hit: MessageItem | null = null;
    for (let i = timed.length - 1; i >= 0; i--) {
      const { item, at } = timed[i]!;
      if (at > v.at + VOICE_PAIR_SLACK_MS) continue; // written after the note: a later turn
      if (item.message.role === 'user') break; // the note's turn has no text here
      if (v.at - at <= VOICE_PAIR_WINDOW_MS) hit = item;
      break;
    }
    if (hit) (byKey[hit.key] ??= []).push(v);
    else orphans.push(v);
  }
  return { byKey, orphans };
}
