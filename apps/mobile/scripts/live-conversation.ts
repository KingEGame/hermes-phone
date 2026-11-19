/**
 * Live check for «Разговор» — the hands-free dialogue, no APK and no audio device needed.
 *
 * What runs here for real: one bridge server, the app's own `BridgeClient` + `BridgeSocket` + mirror
 * reducer, and the app's own dialogue state machine (`src/chat/conversation.ts`). The recogniser and
 * the speaker are the only parts that cannot exist in Node — the script stands in for them by
 * finalising an utterance and by reporting the end of playback, exactly the two calls the screen's
 * effects make. Everything in between is the real wire:
 *
 *   idle → enter(chat) → listening
 *   utterance → heard → thinking        (the message goes out with `voice: true`, as Settings does)
 *   persisted assistant reply           → `reply`  (text on screen before audio)
 *   `voice.reply` frame + the audio     → `voice`  → speaking (and the file really streams)
 *   end of playback                     → played  → listening after the 1.5 s VAD pause
 *
 * Three turns run back to back, then the wake phrase is matched against recogniser-style transcripts.
 * Driven by scripts/live-conversation.sh.
 */
import { BridgeClient, newClientMessageId } from '../src/bridge/client';
import { BridgeSocket } from '../src/bridge/socket';
import { applyEvent, emptyMirror, mergeMessages, setMessages, setSessions, type MirrorState } from '../src/bridge/mirror';
import {
  VAD_PAUSE_MS,
  idleConversation,
  matchesWakeWord,
  micDelayMs,
  reduceConversation,
  wakeTarget,
  type ConversationState,
} from '../src/chat/conversation';
import type { Message } from '../src/bridge/types';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-conversation.ts <baseUrl> <pairId> <code>');

let failed = 0;
const check = (name: string, ok: boolean | null, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed++;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 20_000, stepMs = 200): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

const maxId = (msgs: Message[] | undefined): number => (msgs?.length ? msgs[msgs.length - 1]!.id : 0);
const newestAssistant = (msgs: Message[] | undefined, after: number): Message | undefined =>
  (msgs ?? []).filter((m) => m.role === 'assistant' && m.id > after).pop();

async function main(): Promise<void> {
  const boot = new BridgeClient({ baseUrl: baseUrl! });
  await boot.health();
  const paired = await boot.pairComplete({
    code: code!,
    pairId: pairId!,
    deviceName: 'live-conversation-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const client = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });

  let st: MirrorState = emptyMirror;
  const sock = new BridgeSocket({
    baseUrl: baseUrl!,
    token: paired.deviceToken,
    getSince: () => st.cursor,
    onEvent: (ev) => {
      st = applyEvent(st, ev);
    },
    backoffMinMs: 200,
  });
  sock.start();

  try {
    check('socket opens and the PC greets', await until(() => sock.getState() === 'open', 10_000));

    const { chatId } = await client.newChat();
    let conv: ConversationState = reduceConversation(idleConversation(), { type: 'enter', chatId, sessionId: null });
    check('enter puts the dialogue in «слушаю»', conv.phase === 'listening' && conv.chatId === chatId);
    check('the mic opens right away on entering (no VAD pause to wait out)', micDelayMs(conv) === 0);

    let sessionId: string | null = null;
    const utterances = ['Привет, что нового?', 'А что по задачам?', 'Спасибо, коротко подведи итог.'];
    const phases: string[] = [conv.phase];

    for (const [i, said] of utterances.entries()) {
      // ── the user speaks: the recogniser finalises an utterance ──────────────────────────────
      const before = maxId(sessionId ? st.messages[sessionId] : undefined);
      conv = reduceConversation(conv, { type: 'heard', text: said });
      phases.push(conv.phase);
      check(`turn ${i + 1}: a finalised utterance sends the turn («думаю»)`, conv.phase === 'thinking' && conv.lastHeard === said);

      // The message goes out exactly as the chat does it — with the «answer with voice» switch on.
      if (sessionId) {
        await client.sendToSession(sessionId, said, newClientMessageId(), [], true);
      } else {
        await client.send(chatId, said, newClientMessageId(), [], true);
      }
      const knownNotes = new Set(st.voice.filter((v) => v.chatId === chatId).map((v) => v.liveId));

      if (!sessionId) {
        check(
          `turn ${i + 1}: the chat becomes a session`,
          await until(async () => {
            sessionId = (await client.chatSession(chatId).catch(() => ({ sessionId: null }))).sessionId;
            if (!sessionId) return false;
            const page = await client.messages(sessionId, { limit: 50 });
            st = setMessages(st, sessionId, page.messages, page.status);
            return true;
          }, 20_000),
          sessionId ?? 'none',
        );
        if (!sessionId) throw new Error('no session to talk to');
        // The app lists sessions on connect; the wake word needs that list to know where to open.
        st = setSessions(st, (await client.sessions({ limit: 50 })).items);
        // The frames carry the chat, so the machine never needed the session id to be bound.
        conv = reduceConversation(conv, { type: 'enter', chatId, sessionId });
        conv = reduceConversation(conv, { type: 'heard', text: said });
      }
      const sid = sessionId as string;
      const base = Math.max(before, 0);

      // ── the reply lands in state.db and reaches the mirror ──────────────────────────────────
      const replied = await until(() => Boolean(newestAssistant(st.messages[sid], base)), 25_000);
      if (!replied) {
        // The socket can miss a frame while the PC is busy; the screen would refetch the session.
        const page = await client.messages(sid, { after: base, limit: 50 });
        st = { ...st, messages: { ...st.messages, [sid]: mergeMessages(st.messages[sid], page.messages) } };
      }
      const reply = newestAssistant(st.messages[sid], base);
      check(`turn ${i + 1}: the persisted reply arrives (text before audio)`, Boolean(reply), reply?.content.slice(0, 48) ?? 'none');
      conv = reduceConversation(conv, { type: 'reply', chatId, sessionId: sid });
      check(`turn ${i + 1}: a reply alone stays in «думаю» until the PC speaks`, conv.phase === 'thinking');

      // ── the PC's spoken note arrives and really streams ─────────────────────────────────────
      const spoke = await until(
        () => st.voice.some((v) => v.chatId === chatId && !knownNotes.has(v.liveId)),
        20_000,
      );
      const note = [...st.voice].filter((v) => v.chatId === chatId && !knownNotes.has(v.liveId)).pop();
      check(`turn ${i + 1}: voice.reply arrives for this chat`, spoke && Boolean(note), note?.name ?? 'none');
      if (note) {
        const src = client.mediaSource(note.path);
        const res = await fetch(src.uri, { headers: src.headers });
        const bytes = await res.arrayBuffer();
        check(
          `turn ${i + 1}: the player URL streams the note with the device token`,
          res.ok && (res.headers.get('content-type') ?? '').includes('audio/') && bytes.byteLength > 100,
          `${res.status} ${bytes.byteLength}b`,
        );
      }
      conv = reduceConversation(conv, { type: 'voice', chatId, sessionId: sid });
      check(`turn ${i + 1}: reply + spoken note make it «говорю»`, conv.phase === 'speaking');
      phases.push(conv.phase);

      // ── playback ends: the mic reopens after the VAD pause ──────────────────────────────────
      const playedAt = Date.now();
      conv = reduceConversation(conv, { type: 'played', at: playedAt });
      phases.push(conv.phase);
      check(
        `turn ${i + 1}: after speaking the phone listens again`,
        conv.phase === 'listening' && micDelayMs(conv, playedAt) === VAD_PAUSE_MS,
        `${micDelayMs(conv, playedAt)} ms pause`,
      );
    }

    check(
      'the whole dialogue ran listening → thinking → speaking → listening, three times',
      phases.join('>') ===
        'listening>thinking>speaking>listening>thinking>speaking>listening>thinking>speaking>listening',
      phases.join('>'),
    );
    check('three turns, one session', conv.turns === 3 && conv.sessionId === sessionId, `${conv.turns} turns`);

    // ── wake word ────────────────────────────────────────────────────────────────────────────
    check(
      'the wake phrase wakes, however the recogniser punctuates it',
      ['Привет, Гермес!', 'привет гермес', 'Hey, Hermes.'].every((t) => matchesWakeWord(t)),
    );
    check('the bare name does not', !matchesWakeWord('Гермес, ты тут?') && !matchesWakeWord('привет'));
    const target = wakeTarget(st);
    check(
      'a wake opens the newest chat — the one the dialogue is in',
      Boolean(target) && (target!.sessionId === sessionId || target!.chatId === chatId),
      JSON.stringify(target),
    );

    // ── guards the screen relies on ─────────────────────────────────────────────────────────
    const speaking = reduceConversation(
      reduceConversation(conv, { type: 'heard', text: 'ещё вопрос' }),
      { type: 'voice', chatId, sessionId: sessionId! },
    );
    check(
      'a spoken note for another chat cannot make this one speak',
      reduceConversation(speaking, { type: 'reply', chatId: 'p_someone_else', sessionId: 'session-someone-else' }).phase ===
        'thinking',
    );
    check('exit returns the mode to idle', reduceConversation(conv, { type: 'exit' }).phase === 'idle');
  } finally {
    sock.stop();
    if (failed) console.log(`\n${failed} check(s) failed`);
    process.exit(failed ? 1 : 0);
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
