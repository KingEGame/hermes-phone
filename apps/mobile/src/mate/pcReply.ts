/**
 * What the PC's answer sounds like when Mate reads it out: the PC agent writes markdown for a screen, the owner
 * hears two short sentences. Pure.
 */
import { shorten } from './router';

const MAX_CHARS = 260;
const MAX_SENTENCES = 2;

/** Markdown/code/links/emoji → plain spoken words; `''` when nothing speakable is left. */
export function plainForSpeech(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+(.+?)\s*$/gm, (_m, t: string) => (/[.!?…:]$/.test(t) ? `${t} ` : `${t}. `))
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/[*_~>|]/g, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A message of a PC session, as far as the read-back needs it. */
export interface SessionLine {
  id: number;
  role: string;
  content: string;
  toolCalls?: string[] | null;
  toolDetails?: unknown[] | null;
}

/**
 * The PC agent's FINAL answers newer than `afterId`, oldest first: assistant rows with text and without tool calls
 * (the "I'll run X" turns in between are not results). Pure — the screen decides when to read them out.
 */
export function newPcReplies(lines: readonly SessionLine[], afterId: number): SessionLine[] {
  return lines
    .filter((l) => l.id > afterId && l.role === 'assistant' && l.content.trim() !== '' && !(l.toolCalls && l.toolCalls.length) && !(l.toolDetails && l.toolDetails.length))
    .sort((a, b) => a.id - b.id);
}

/** `ПК ответил: …` with the first sentences of the PC's reply; null when the reply has nothing to say aloud. */
export function pcReplyToSpeech(reply: string): string | null {
  const plain = plainForSpeech(reply);
  if (!plain) return null;
  const sentences = plain.match(/.+?(?:[.!?…]+(?=\s|$)|$)/g) ?? [plain];
  let out = '';
  for (const s of sentences.slice(0, MAX_SENTENCES)) {
    if ((out + s).length > MAX_CHARS) break;
    out += s;
  }
  if (!out.trim()) out = shorten(plain, MAX_CHARS);
  return `ПК ответил: ${out.trim()}`;
}
