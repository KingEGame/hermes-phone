/**
 * «Разговор» — hands-free voice dialogue. This module is the whole decision layer: phases, what may
 * follow what, and the wake phrase — no audio, no timers, no React, so it is unit-tested directly.
 *
 * The chat screen feeds it what actually happened (recognizer finalised an utterance, a persisted
 * assistant reply landed, the PC's spoken note arrived, the player finished); the screen's effects
 * only carry out the phase it reports: mic open while `listening`, play while `speaking`, silent
 * otherwise. A turn's happy path is
 *
 *   idle ──enter──▶ listening ──heard──▶ thinking ──reply+voice──▶ speaking ──played──▶ listening
 *
 * and every other event either keeps the phase or takes the safe way back to `listening`.
 */
import type { MirrorState } from '../bridge/mirror';

/** Silence after the reply before the mic opens: the tail of the TTS must not be re-heard as speech. */
export const VAD_PAUSE_MS = 1500;

/**
 * How long a reply may stay unspoken before the conversation goes back to listening. The PC speaks
 * when the chat has «answer with voice» on and its TTS works; when either is missing a frozen
 * `thinking` would leave the user talking to a phone that never answers.
 */
export const VOICE_GRACE_MS = 5000;

export type ConversationPhase = 'idle' | 'listening' | 'thinking' | 'speaking';

export interface ConversationState {
  phase: ConversationPhase;
  /** Chat the conversation is bound to (`chatId` is what every frame carries, even before a session exists). */
  chatId: string | null;
  sessionId: string | null;
  /** Utterances sent to the PC since entering the mode. */
  turns: number;
  /** A persisted assistant reply has landed for the current turn (text is on screen). */
  reply: boolean;
  /** The PC's spoken note for the current turn has arrived. */
  spoken: boolean;
  /** Why this turn is not on the happy path (mic refused, no TTS, player error) — shown under the ring. */
  note: string | null;
  /** Last finalised utterance, so the user can see what was heard while Hermes thinks. */
  lastHeard: string;
  /** Timestamp of the last accepted event; the ring restarts its pulse on every change. */
  at: number;
  /** When the mic may open again (set by `played`): `at + VAD_PAUSE_MS`, 0 = open now. */
  resumeAt: number;
}

export const idleConversation = (): ConversationState => ({
  phase: 'idle',
  chatId: null,
  sessionId: null,
  turns: 0,
  reply: false,
  spoken: false,
  note: null,
  lastHeard: '',
  at: 0,
  resumeAt: 0,
});

export const PHASE_LABEL: Record<ConversationPhase, string> = {
  idle: 'Разговор',
  listening: 'Слушаю…',
  thinking: 'Думаю…',
  speaking: 'Говорю…',
};

export type ConversationEvent =
  | { type: 'enter'; chatId: string | null; sessionId: string | null; at?: number }
  | { type: 'exit'; at?: number }
  /** A finalised utterance — it is sent to the PC, so the turn is now in Hermes' hands. */
  | { type: 'heard'; text: string; at?: number }
  /** Heard nothing usable (silence, no match): stay listening, say so quietly. */
  | { type: 'ignored'; reason?: string; at?: number }
  /** The mic could not open (permission, no engine): stays listening with the reason shown. */
  | { type: 'micFailed'; reason: string; at?: number }
  | { type: 'reply'; chatId: string | null; sessionId: string | null; at?: number }
  | { type: 'voice'; chatId: string | null; sessionId: string | null; at?: number }
  /** The player refused the note — the reply is still on screen, so hand the floor back. */
  | { type: 'voiceFailed'; reason: string; at?: number }
  /** Playback ended: the next utterance may follow after the VAD pause. */
  | { type: 'played'; at?: number }
  /** The grace timer ran out on a reply that was never spoken. */
  | { type: 'silent'; at?: number };

/** Does this frame belong to the bound conversation? A chat id is enough — it exists before the session. */
function bound(
  state: ConversationState,
  ev: { chatId: string | null; sessionId: string | null },
): boolean {
  return (
    (ev.sessionId != null && state.sessionId === ev.sessionId) ||
    (ev.chatId != null && state.chatId === ev.chatId)
  );
}

export function reduceConversation(state: ConversationState, ev: ConversationEvent): ConversationState {
  const at = ev.at ?? Date.now();
  switch (ev.type) {
    case 'enter':
      return {
        ...idleConversation(),
        phase: 'listening',
        chatId: ev.chatId ?? null,
        sessionId: ev.sessionId ?? null,
        at,
      };
    case 'exit':
      return state.phase === 'idle' ? state : { ...idleConversation(), at };
    case 'heard': {
      const text = ev.text.trim();
      if (state.phase !== 'listening' || !text) return state;
      return {
        ...state,
        phase: 'thinking',
        turns: state.turns + 1,
        reply: false,
        spoken: false,
        note: null,
        lastHeard: text,
        at,
        resumeAt: 0,
      };
    }
    case 'ignored':
      if (state.phase !== 'listening') return state;
      return { ...state, note: ev.reason ?? 'Не расслышал — повторите', at };
    case 'micFailed':
      if (state.phase !== 'listening') return state;
      return { ...state, note: ev.reason, at };
    case 'reply':
    case 'voice': {
      if (state.phase !== 'thinking' || !bound(state, ev)) return state;
      const reply = state.reply || ev.type === 'reply';
      const spoken = state.spoken || ev.type === 'voice';
      // A repeated frame for the same turn must not restart anything.
      if (reply === state.reply && spoken === state.spoken) return state;
      // Speak only once the text is on screen: the reply frame can arrive after the spoken note.
      return { ...state, reply, spoken, phase: reply && spoken ? 'speaking' : 'thinking', at };
    }
    case 'voiceFailed':
      if (state.phase !== 'speaking') return state;
      return { ...state, phase: 'listening', note: ev.reason, at, resumeAt: at };
    case 'played':
      if (state.phase !== 'speaking') return state;
      return { ...state, phase: 'listening', note: null, at, resumeAt: at + VAD_PAUSE_MS };
    case 'silent':
      if (state.phase !== 'thinking' || !state.reply) return state;
      return { ...state, phase: 'listening', note: 'Озвучка не пришла — слушаю дальше', at, resumeAt: at };
    default:
      return state;
  }
}

/** How long until the mic may open (ms) — 0 while the conversation is already listening. */
export function micDelayMs(state: ConversationState, now = Date.now()): number {
  return state.phase === 'listening' ? Math.max(0, state.resumeAt - now) : 0;
}

// ── wake word ────────────────────────────────────────────────────────────────
//
// Recognition is the phone's own speech service (`HermesSpeech.startLocal` prefers the on-device
// engine); matching happens here, on the phone, and the audio never goes to the PC. A phrase is a
// whole-word sequence: «…привет, Гермес!» wakes, «Гермес» alone does not.

export const WAKE_PHRASES = ['привет гермес', 'хей гермес', 'hey hermes', 'hi hermes'];

/** Lowercase, ё→е, punctuation → space: recognisers punctuate and capitalise differently every run. */
export function normalizeSpeech(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchesWakeWord(text: string, phrases: readonly string[] = WAKE_PHRASES): boolean {
  const said = normalizeSpeech(text);
  if (!said) return false;
  const padded = ` ${said} `;
  return phrases.some((phrase) => {
    const needle = normalizeSpeech(phrase);
    return needle.length > 0 && padded.includes(` ${needle} `);
  });
}

/** Where a wake word opens the conversation: the newest chat the PC still accepts messages in. */
export function wakeTarget(st: MirrorState): { sessionId: string; chatId?: string } | null {
  const s = st.sessions.find((x) => x.canSend);
  if (!s) return null;
  return s.chatId ? { sessionId: s.id, chatId: s.chatId } : { sessionId: s.id };
}
