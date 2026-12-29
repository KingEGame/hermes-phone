import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyMirror } from '../bridge/mirror';
import type { Session } from '../bridge/types';
import {
  VAD_PAUSE_MS,
  idleConversation,
  matchesWakeWord,
  micDelayMs,
  normalizeSpeech,
  reduceConversation,
  wakeTarget,
  type ConversationEvent,
  type ConversationState,
} from './conversation';

const NOW = 1_800_000_000_000;

const run = (start: ConversationState, events: ConversationEvent[]): ConversationState =>
  events.reduce(reduceConversation, start);

const listening = (): ConversationState =>
  reduceConversation(idleConversation(), { type: 'enter', chatId: 'p_1', sessionId: null, at: NOW });

const thinking = (): ConversationState =>
  run(listening(), [{ type: 'heard', text: 'что нового на работе?', at: NOW + 1_000 }]);

describe('conversation phases', () => {
  it('idle → listening → thinking → speaking → listening', () => {
    let st = idleConversation();
    assert.equal(st.phase, 'idle');

    st = reduceConversation(st, { type: 'enter', chatId: 'p_1', sessionId: null, at: NOW });
    assert.equal(st.phase, 'listening');
    assert.equal(st.chatId, 'p_1');
    assert.equal(st.turns, 0);

    st = reduceConversation(st, { type: 'heard', text: '  привет ', at: NOW + 1_000 });
    assert.equal(st.phase, 'thinking');
    assert.equal(st.turns, 1);
    assert.equal(st.lastHeard, 'привет');

    // The persisted reply alone is not enough to speak: the spoken note carries the audio.
    st = reduceConversation(st, { type: 'reply', chatId: 'p_1', sessionId: 's1', at: NOW + 2_000 });
    assert.equal(st.phase, 'thinking');
    assert.equal(st.reply, true);

    st = reduceConversation(st, { type: 'voice', chatId: 'p_1', sessionId: 's1', at: NOW + 2_500 });
    assert.equal(st.phase, 'speaking');
    assert.equal(st.spoken, true);

    st = reduceConversation(st, { type: 'played', at: NOW + 9_000 });
    assert.equal(st.phase, 'listening');
    assert.equal(st.resumeAt, NOW + 9_000 + VAD_PAUSE_MS);
    // The mic stays shut for the VAD pause, then opens by itself.
    assert.equal(micDelayMs(st, NOW + 9_000), VAD_PAUSE_MS);
    assert.equal(micDelayMs(st, NOW + 9_000 + VAD_PAUSE_MS), 0);
  });

  it('waits for the text when the spoken note arrives first', () => {
    const st = run(thinking(), [
      { type: 'voice', chatId: 'p_1', sessionId: 's1', at: NOW + 2_000 },
      { type: 'reply', chatId: 'p_1', sessionId: 's1', at: NOW + 2_200 },
    ]);
    assert.equal(st.phase, 'speaking');
  });

  it('hands the floor back when the reply is never spoken', () => {
    const st = run(thinking(), [
      { type: 'reply', chatId: 'p_1', sessionId: 's1', at: NOW + 2_000 },
      { type: 'silent', at: NOW + 7_000 },
    ]);
    assert.equal(st.phase, 'listening');
    assert.match(st.note ?? '', /озвучка/i);
    assert.equal(st.resumeAt, NOW + 7_000);
  });

  it('keeps thinking while the agent has said nothing yet', () => {
    const st = reduceConversation(thinking(), { type: 'silent', at: NOW + 7_000 });
    assert.equal(st.phase, 'thinking');
  });

  it('a player error does not leave the conversation mute', () => {
    const speaking = run(thinking(), [{ type: 'voice', chatId: 'p_1', sessionId: 's1' }, { type: 'reply', chatId: 'p_1', sessionId: 's1' }]);
    assert.equal(speaking.phase, 'speaking');
    const st = reduceConversation(speaking, { type: 'voiceFailed', reason: 'ошибка', at: NOW + 3_000 });
    assert.equal(st.phase, 'listening');
    assert.equal(st.note, 'ошибка');
  });

  it('a second turn starts from a clean slate', () => {
    let st = run(listening(), [
      { type: 'heard', text: 'первый', at: NOW + 1_000 },
      { type: 'reply', chatId: 'p_1', sessionId: 's1', at: NOW + 2_000 },
      { type: 'voice', chatId: 'p_1', sessionId: 's1', at: NOW + 2_500 },
      { type: 'played', at: NOW + 5_000 },
      { type: 'heard', text: 'второй', at: NOW + 8_000 },
    ]);
    assert.equal(st.phase, 'thinking');
    assert.equal(st.turns, 2);
    assert.equal(st.reply, false);
    assert.equal(st.spoken, false);
    assert.equal(st.lastHeard, 'второй');
    assert.equal(st.resumeAt, 0);
  });
});

describe('conversation guards', () => {
  it('ignores events while the mode is off', () => {
    const idle = idleConversation();
    for (const ev of [
      { type: 'heard', text: 'привет' },
      { type: 'reply', chatId: 'p_1', sessionId: 's1' },
      { type: 'voice', chatId: 'p_1', sessionId: 's1' },
      { type: 'played' },
      { type: 'silent' },
      { type: 'micFailed', reason: 'permission' },
    ] as ConversationEvent[]) {
      assert.equal(reduceConversation(idle, ev), idle, ev.type);
    }
  });

  it('does not take a reply or a note from another chat', () => {
    const st = thinking();
    assert.equal(reduceConversation(st, { type: 'reply', chatId: 'p_2', sessionId: 's2' }), st);
    assert.equal(reduceConversation(st, { type: 'voice', chatId: 'p_2', sessionId: 's2' }), st);
  });

  it('matches the turn by session id as well as by chat', () => {
    const bound = reduceConversation(idleConversation(), { type: 'enter', chatId: null, sessionId: 's1', at: NOW });
    const st = run(bound, [
      { type: 'heard', text: 'да' },
      { type: 'reply', chatId: null, sessionId: 's1' },
      { type: 'voice', chatId: null, sessionId: 's1' },
    ]);
    assert.equal(st.phase, 'speaking');
  });

  it('a repeated frame for the same turn changes nothing', () => {
    const st = run(thinking(), [
      { type: 'reply', chatId: 'p_1', sessionId: 's1' },
      { type: 'voice', chatId: 'p_1', sessionId: 's1' },
    ]);
    assert.equal(reduceConversation(st, { type: 'voice', chatId: 'p_1', sessionId: 's1' }), st);
    assert.equal(reduceConversation(st, { type: 'reply', chatId: 'p_1', sessionId: 's1' }), st);
  });

  it('an empty or unordered utterance is not a turn', () => {
    const st = listening();
    assert.equal(reduceConversation(st, { type: 'heard', text: '   ' }), st);
    const mid = thinking();
    assert.equal(reduceConversation(mid, { type: 'heard', text: 'поздно' }), mid);
  });

  it('silence and a refused mic keep the conversation listening with a reason', () => {
    const quiet = reduceConversation(listening(), { type: 'ignored' });
    assert.equal(quiet.phase, 'listening');
    assert.match(quiet.note ?? '', /повторите/i);

    const denied = reduceConversation(listening(), { type: 'micFailed', reason: 'Microphone permission is needed.' });
    assert.equal(denied.phase, 'listening');
    assert.equal(denied.note, 'Microphone permission is needed.');
  });

  it('exiting ends the mode from any phase', () => {
    for (const st of [listening(), thinking()]) {
      const out = reduceConversation(st, { type: 'exit', at: NOW + 1 });
      assert.equal(out.phase, 'idle');
      assert.equal(out.chatId, null);
      assert.equal(out.turns, 0);
    }
    const idle = idleConversation();
    assert.equal(reduceConversation(idle, { type: 'exit' }), idle);
  });
});

describe('wake word', () => {
  it('wakes on the phrase, whatever the punctuation and case', () => {
    for (const said of ['Привет, Гермес!', 'привет гермес', '  Hey, Hermes.  ', 'эй, хей гермес, ты тут?']) {
      assert.equal(matchesWakeWord(said), true, said);
    }
  });

  it('does not wake on a bare name or an unrelated phrase', () => {
    for (const said of ['Гермес', 'hermes', 'привет', 'привет как дела', 'привет гермесик']) {
      assert.equal(matchesWakeWord(said), false, said);
    }
  });

  it('normalises ё, punctuation and spacing the same way for the phrase and the transcript', () => {
    assert.equal(normalizeSpeech('  Привет,  Ёжик!  '), 'привет ежик');
    assert.equal(matchesWakeWord('ХЕЙ ГЕРМЕС', ['хей гермес']), true);
  });

  it('opens the conversation in the newest chat the PC still accepts', () => {
    const session = (over: Partial<Session>): Session => ({
      id: 'sid1',
      source: 'phone',
      title: 'chat',
      chatId: 'p_1',
      model: null,
      messageCount: 2,
      startedAt: '2026-11-19T09:00:00',
      updatedAt: '2026-11-19T09:01:00',
      endedAt: null,
      endReason: null,
      status: 'idle',
      lastRole: 'assistant',
      preview: 'hi',
      canSend: true,
      project: null,
      ...over,
    });
    assert.equal(wakeTarget(emptyMirror), null);
    assert.deepEqual(
      wakeTarget({ ...emptyMirror, sessions: [session({ id: 'a', chatId: 'p_1' }), session({ id: 'b', chatId: null })] }),
      { sessionId: 'a', chatId: 'p_1' },
    );
    assert.deepEqual(
      wakeTarget({ ...emptyMirror, sessions: [session({ id: 'c', chatId: null })] }),
      { sessionId: 'c' },
    );
    assert.equal(wakeTarget({ ...emptyMirror, sessions: [session({ id: 'd', canSend: false })] }), null);
  });
});
