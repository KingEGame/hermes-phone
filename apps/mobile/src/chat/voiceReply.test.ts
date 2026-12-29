import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { VoiceReply } from '../bridge/mirror';
import type { Message } from '../bridge/types';
import { buildTranscript } from '../bridge/format';
import { pairVoiceReplies, VOICE_PAIR_WINDOW_MS } from './voiceReply';

const T0 = Date.parse('2026-11-29T10:00:00Z');
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

const msg = (id: number, role: Message['role'], content: string, offsetMs: number | null): Message => ({
  id,
  sessionId: 's1',
  role,
  content,
  toolName: null,
  toolCalls: null,
  createdAt: offsetMs === null ? null : iso(offsetMs),
  finishReason: null,
});

const voice = (liveId: string, offsetMs: number, over: Partial<VoiceReply> = {}): VoiceReply => ({
  liveId,
  chatId: 'c1',
  sessionId: 's1',
  path: `/cache/voice/${liveId}.mp3`,
  name: `${liveId}.mp3`,
  mime: 'audio/mpeg',
  caption: '',
  at: T0 + offsetMs,
  ...over,
});

describe('pairVoiceReplies', () => {
  it('puts the voice note on the assistant text of its turn', () => {
    const items = buildTranscript([msg(1, 'user', 'hi', 0), msg(2, 'assistant', 'hello', 1000)]);
    const p = pairVoiceReplies(items, [voice('V1', 4000)]);
    assert.deepEqual(p.byKey['m2']!.map((v) => v.liveId), ['V1']);
    assert.equal(p.orphans.length, 0);
  });

  it('keeps a stand-alone bubble only when there is no text to hang it on', () => {
    assert.equal(pairVoiceReplies([], [voice('V1', 0)]).orphans.length, 1);
    // text not synced yet: the note is the newest thing, after the user message
    const items = buildTranscript([msg(1, 'user', 'hi', 0)]);
    const p = pairVoiceReplies(items, [voice('V1', 3000)]);
    assert.equal(p.orphans.length, 1);
    assert.deepEqual(p.byKey, {});
  });

  it('picks the latest text written before the note, not a later turn', () => {
    const items = buildTranscript([
      msg(1, 'user', 'q1', 0),
      msg(2, 'assistant', 'a1', 1000),
      msg(3, 'user', 'q2', 20_000),
      msg(4, 'assistant', 'a2', 21_000),
    ]);
    const p = pairVoiceReplies(items, [voice('V1', 4000)]);
    assert.deepEqual(Object.keys(p.byKey), ['m2'], 'the note of turn 1 must not jump to turn 2');
  });

  it('absorbs a small gap between the DB write and the frame (text stamped just after the note)', () => {
    const items = buildTranscript([msg(1, 'user', 'q', 0), msg(2, 'assistant', 'a', 3000)]);
    const p = pairVoiceReplies(items, [voice('V1', 2000)]);
    assert.deepEqual(Object.keys(p.byKey), ['m2']);
  });

  it('does not attach across a user message or past the window', () => {
    const across = buildTranscript([msg(1, 'assistant', 'old', 0), msg(2, 'user', 'new q', 2000)]);
    assert.equal(pairVoiceReplies(across, [voice('V1', 5000)]).orphans.length, 1);
    const stale = buildTranscript([msg(1, 'assistant', 'old', 0)]);
    assert.equal(pairVoiceReplies(stale, [voice('V1', VOICE_PAIR_WINDOW_MS + 1000)]).orphans.length, 1);
  });

  it('several notes of one reply all ride on that text, oldest first', () => {
    const items = buildTranscript([msg(1, 'user', 'q', 0), msg(2, 'assistant', 'a', 1000)]);
    const p = pairVoiceReplies(items, [voice('V2', 6000), voice('V1', 3000)]);
    assert.deepEqual(p.byKey['m2']!.map((v) => v.liveId), ['V1', 'V2']);
  });

  it('skips messages without a timestamp and tool-only assistant rows', () => {
    const items = buildTranscript([
      msg(1, 'user', 'q', 0),
      msg(2, 'assistant', 'a', null),
      { ...msg(3, 'assistant', '  ', 1000), toolCalls: ['terminal'] },
    ]);
    assert.equal(pairVoiceReplies(items, [voice('V1', 3000)]).orphans.length, 1);
  });
});
