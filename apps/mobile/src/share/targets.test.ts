import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyMirror, type MirrorState } from '../bridge/mirror';
import type { Session } from '../bridge/types';
import { NEW_CHAT_TARGET, shareTargetList, shareTargets } from './targets';

const NOW = 1_800_000_000_000;
const iso = (min: number) => new Date(NOW + min * 60_000).toISOString().slice(0, 19);

const session = (over: Partial<Session> = {}): Session => ({
  id: 'sid1',
  source: 'phone',
  title: 'chat',
  chatId: 'p_1',
  model: null,
  messageCount: 2,
  startedAt: iso(-60),
  updatedAt: iso(-1),
  endedAt: null,
  endReason: null,
  status: 'idle',
  lastRole: 'assistant',
  preview: 'hi',
  canSend: true,
  project: null,
  ...over,
});

const mirror = (sessions: Session[]): MirrorState => ({ ...emptyMirror, sessions });

describe('share targets', () => {
  it('offers a new chat even with nothing mirrored', () => {
    const t = shareTargets(emptyMirror, NOW);
    assert.deepEqual(t.fresh, NEW_CHAT_TARGET);
    assert.deepEqual(t.chats, []);
    assert.deepEqual(t.projects, []);
    assert.deepEqual(shareTargetList(emptyMirror, NOW), [NEW_CHAT_TARGET]);
  });

  it('lists recent conversations newest first, newest session per chat', () => {
    const st = mirror([
      session({ id: 'old', chatId: 'p_old', title: 'Old chat', updatedAt: iso(-30) }),
      session({ id: 'new', title: 'New chat', updatedAt: iso(-1) }),
      session({ id: 'newer-same-chat', chatId: 'p_1', title: 'New chat', updatedAt: iso(0) }),
    ]);
    const t = shareTargets(st, NOW);
    assert.deepEqual(
      t.chats.map((c) => c.sessionId),
      ['newer-same-chat', 'old'],
    );
    assert.equal(t.chats[0]!.kind, 'chat');
    assert.equal(t.chats[0]!.title, 'New chat');
    assert.equal(t.chats[0]!.chatId, 'p_1');
  });

  it('offers projects as «new chat in project» with the slug to create it', () => {
    const st = mirror([
      session({ id: 'a', chatId: 'p_a', project: { slug: 'hermes', name: 'Hermes' } }),
      session({ id: 'b', chatId: 'p_b', project: { slug: 'hermes', name: 'Hermes' } }),
    ]);
    const t = shareTargets(st, NOW);
    assert.equal(t.projects.length, 1);
    assert.equal(t.projects[0]!.key, 'project:hermes');
    assert.equal(t.projects[0]!.project, 'hermes');
    assert.match(t.projects[0]!.subtitle, /2 чата/);
  });

  it('puts the fresh chat, then projects, then chats into one list', () => {
    const st = mirror([session({ id: 'a', chatId: 'p_a', project: { slug: 'work', name: 'Work' } })]);
    const keys = shareTargetList(st, NOW).map((t) => t.key);
    assert.deepEqual(keys, ['new', 'project:work', 'chat:a']);
  });

  it('honours the list limit', () => {
    const st = mirror(Array.from({ length: 8 }, (_, i) => session({ id: `s${i}`, chatId: `p${i}`, updatedAt: iso(-i) })));
    assert.equal(shareTargets(st, NOW, 3).chats.length, 3);
  });
});
