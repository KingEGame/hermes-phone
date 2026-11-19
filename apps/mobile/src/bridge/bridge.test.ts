import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BridgeClient, BridgeError, normalizeBaseUrl, wsUrl } from './client';
import { describeError, parsePairPayload } from './errors';
import { buildTranscript, relativeTime, sessionTitle, toolsLabel } from './format';
import {
  applyApprovalRequest,
  applyEvent,
  approvalsFor,
  dropApproval,
  setApprovals,
  emptyMirror,
  enqueue,
  markOutbox,
  mergeMessages,
  outboxFor,
  setMessages,
  setSessions,
  type MirrorState,
} from './mirror';
import { helloFrame } from './socket';
import { addressKind, mergeAddresses, pickBest, pool, prioritizeHosts, rankAddresses, subnetHosts } from './network';
import { liveFor, stripCursor, voiceFor } from './mirror';
import type { Message, Session } from './types';

const msg = (id: number, over: Partial<Message> = {}): Message => ({
  id,
  sessionId: 's1',
  role: 'assistant',
  content: `m${id}`,
  toolName: null,
  toolCalls: null,
  createdAt: new Date(1_800_000_000_000 + id * 1000).toISOString(),
  finishReason: null,
  ...over,
});

const sess = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  source: 'phone',
  title: id,
  chatId: `c_${id}`,
  model: null,
  messageCount: 1,
  startedAt: '2027-01-01T00:00:00Z',
  updatedAt: '2027-01-01T00:00:00Z',
  endedAt: null,
  endReason: null,
  status: 'idle',
  lastRole: null,
  preview: null,
  canSend: true,
  ...over,
});

describe('mirror', () => {
  it('merges messages by id, sorted, without duplicates', () => {
    const out = mergeMessages([msg(1), msg(3)], [msg(2), msg(3, { content: 'new' })]);
    assert.deepEqual(out.map((m) => m.id), [1, 2, 3]);
    assert.equal(out[2]!.content, 'new');
  });

  it('adopts the server head on first hello, keeps own cursor afterwards', () => {
    let st = applyEvent(emptyMirror, { type: 'server.hello', apiVersion: 1, cursor: 500, serverTime: '' });
    assert.equal(st.cursor, 500);
    st = applyEvent({ ...st, cursor: 400 }, { type: 'server.hello', apiVersion: 1, cursor: 900, serverTime: '' });
    assert.equal(st.cursor, 400, 'replay must advance it, not the hello');
  });

  it('never asks for replay from 0 (would stream the oldest history)', () => {
    assert.deepEqual(helloFrame(0), { type: 'client.hello', sessions: [] });
    assert.deepEqual(helloFrame(42), { type: 'client.hello', sessions: [], since: 42 });
    assert.deepEqual(helloFrame(0, 'tok'), { type: 'client.hello', sessions: [], token: 'tok' });
  });

  it('applies live messages to open sessions and bumps the list', () => {
    let st: MirrorState = setSessions(emptyMirror, [sess('s0', { updatedAt: '2027-01-02T00:00:00Z' }), sess('s1')]);
    st = setMessages(st, 's1', [msg(1)]);
    st = applyEvent(st, { type: 'message.created', sessionId: 's1', message: msg(2, { content: 'hello' }) });
    assert.deepEqual(st.messages.s1!.map((m) => m.id), [1, 2]);
    assert.equal(st.cursor, 2);
    assert.equal(st.sessions[0]!.id, 's1', 'session with newest message moves to top');
    assert.equal(st.sessions[0]!.preview, 'hello');
    // replayed duplicate is a no-op
    const again = applyEvent(st, { type: 'message.created', sessionId: 's1', message: msg(2), replay: true });
    assert.equal(again, st);
  });

  it('flags a refresh when a message arrives for an unknown session', () => {
    const st = applyEvent(emptyMirror, { type: 'message.created', sessionId: 'zz', message: msg(7, { sessionId: 'zz' }) });
    assert.equal(st.needsSessionRefresh, true);
    assert.equal(st.messages.zz, undefined, 'unopened sessions do not accumulate messages');
  });

  it('tracks working/idle from snapshot and session.updated', () => {
    let st = setSessions(emptyMirror, [sess('s1'), sess('s2', { endedAt: '2027-01-01T01:00:00Z', status: 'ended' })]);
    st = applyEvent(st, { type: 'status.snapshot', working: ['s1'] });
    assert.equal(st.sessions.find((s) => s.id === 's1')!.status, 'working');
    st = applyEvent(st, { type: 'session.updated', sessionId: 's1', status: 'idle', lastMessage: msg(9), at: '' });
    assert.equal(st.sessions.find((s) => s.id === 's1')!.status, 'idle');
    assert.equal(st.sessions.find((s) => s.id === 's2')!.status, 'ended');
    assert.equal(st.cursor, 9);
  });

  it('outbox: confirmed by a newer identical user message, not by an old one', () => {
    let st = setSessions(emptyMirror, [sess('s1', { chatId: 'c1' })]);
    st = setMessages(st, 's1', [msg(1, { role: 'user', content: 'ok' })]);
    st = enqueue(st, { clientMessageId: 'a', chatId: 'c1', sessionId: null, text: 'ok' });
    st = markOutbox(st, 'a', 'sent');
    st = setMessages(st, 's1', []); // reconcile pass: old "ok" (id 1) must not count
    assert.equal(st.outbox.length, 1);
    st = applyEvent(st, { type: 'message.created', sessionId: 's1', message: msg(2, { role: 'user', content: 'ok' }) });
    assert.equal(st.outbox.length, 0);
  });

  it('outbox: a message into a foreign (desktop) session reconciles by sessionId', () => {
    let st = setSessions(emptyMirror, [sess('d1', { source: 'desktop', chatId: null })]);
    st = setMessages(st, 'd1', [msg(1, { sessionId: 'd1', role: 'user', content: 'old' })]);
    st = enqueue(st, { clientMessageId: 'a', chatId: null, sessionId: 'd1', text: 'from phone' });
    assert.equal(outboxFor(st, null, 'd1').length, 1);
    st = applyEvent(st, { type: 'message.created', sessionId: 'd1', message: msg(2, { sessionId: 'd1', role: 'user', content: 'from phone' }) });
    assert.equal(st.outbox.length, 0);
  });

  it('outbox: failed items stay until retried or discarded', () => {
    let st = setSessions(emptyMirror, [sess('s1', { chatId: 'c1' })]);
    st = setMessages(st, 's1', []);
    st = enqueue(st, { clientMessageId: 'a', chatId: 'c1', sessionId: null, text: 'hi' });
    st = markOutbox(st, 'a', 'failed', 'offline');
    st = applyEvent(st, { type: 'message.created', sessionId: 's1', message: msg(5, { role: 'user', content: 'hi' }) });
    assert.equal(st.outbox[0]!.state, 'failed');
  });
});

describe('client', () => {
  const fakeFetch =
    (status: number, body: unknown, seen?: { url?: string; init?: RequestInit }) =>
    async (url: unknown, init?: RequestInit) => {
      if (seen) Object.assign(seen, { url: String(url), init });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    };

  it('normalizes addresses (HTTPS-only) and builds the ws url', () => {
    assert.equal(normalizeBaseUrl(' 100.1.2.3:8097/ '), 'https://100.1.2.3:8097');
    assert.equal(normalizeBaseUrl('http://pc:8097'), 'https://pc:8097', 'stale http:// entries are upgraded');
    assert.equal(wsUrl('https://pc.ts.net:8097', 'a b'), 'wss://pc.ts.net:8097/v1/ws?access_token=a%20b');
    assert.equal(wsUrl('https://pc.ts.net:8097'), 'wss://pc.ts.net:8097/v1/ws');
  });

  it('sends bearer token and idempotency id', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 'tok',
      fetchImpl: fakeFetch(202, { accepted: true, chatId: 'c1', messageId: 'x' }, seen) as typeof fetch,
    });
    await c.send('c1', 'hi', 'x');
    assert.equal(seen.url, 'https://pc:8097/v1/chats/c1/messages');
    assert.equal((seen.init!.headers as Record<string, string>).Authorization, 'Bearer tok');
    assert.deepEqual(JSON.parse(String(seen.init!.body)), { text: 'hi', clientMessageId: 'x' });
  });

  it('continues any session through /v1/sessions/:id/messages', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 'tok',
      fetchImpl: fakeFetch(202, { accepted: true, sessionId: 'd 1', messageId: 'x' }, seen) as typeof fetch,
    });
    const r = await c.sendToSession('d 1', 'go on', 'x');
    assert.equal(seen.url, 'https://pc:8097/v1/sessions/d%201/messages');
    assert.equal(r.sessionId, 'd 1');
  });

  it('writes the picked theme with themeId and returns the PC state', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 'tok',
      fetchImpl: fakeFetch(200, { ok: true, current: 'mono', themeId: 'mono', updatedAt: '2026-11-19T22:00:00Z' }, seen) as typeof fetch,
    });
    const r = await c.setTheme('mono');
    assert.equal(seen.url, 'https://pc:8097/v1/theme');
    assert.equal(seen.init!.method, 'POST');
    assert.deepEqual(JSON.parse(String(seen.init!.body)), { themeId: 'mono' });
    assert.equal(r.current, 'mono');
  });

  it('surfaces a refused theme write with the PC code (409 keeps its text)', async () => {
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 'tok',
      fetchImpl: fakeFetch(409, { error: { code: 'THEME_WRITE_FAILED', message: 'config.yaml is read-only' } }) as typeof fetch,
    });
    const err = await c.setTheme('mono').then(() => null, (e) => e);
    assert.equal(err?.status, 409);
    assert.equal(err?.code, 'THEME_WRITE_FAILED');
    assert.match(String(err?.message), /read-only/);
  });

  it('searches every session through /v1/search with the query in the URL', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 'tok',
      fetchImpl: fakeFetch(200, { items: [], q: 'пере запустил' }, seen) as typeof fetch,
    });
    const r = await c.search(' пере  запустил ', { limit: 20, session: 's 1', project: 'hermes phone' });
    assert.equal(r.q, 'пере запустил');
    const url = new URL(seen.url!);
    assert.equal(url.pathname, '/v1/search');
    assert.equal(url.searchParams.get('q'), ' пере  запустил ');
    assert.equal(url.searchParams.get('limit'), '20');
    assert.equal(url.searchParams.get('session'), 's 1');
    assert.equal(url.searchParams.get('project'), 'hermes phone');
    assert.equal((seen.init!.headers as Record<string, string>).Authorization, 'Bearer tok');
  });

  it('maps gateway errors to BridgeError', async () => {
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 't',
      fetchImpl: fakeFetch(401, { error: { code: 'UNAUTHORIZED', message: 'pair this device first' } }) as typeof fetch,
    });
    await assert.rejects(c.sessions(), (e: unknown) => e instanceof BridgeError && e.unauthorized && e.code === 'UNAUTHORIZED');
  });

  it('rejects a server that is not a phone bridge', async () => {
    const c = new BridgeClient({ baseUrl: 'http://pc:8787', fetchImpl: fakeFetch(200, { ok: true }) as typeof fetch });
    await assert.rejects(c.health(), (e: unknown) => e instanceof BridgeError && e.code === 'NOT_A_BRIDGE');
  });

  it('reports network failures as unreachable', async () => {
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      fetchImpl: (async () => {
        throw new TypeError('Network request failed');
      }) as typeof fetch,
    });
    await assert.rejects(c.health(), (e: unknown) => e instanceof BridgeError && e.unreachable);
  });

  it('refuses authed calls without a token', async () => {
    const c = new BridgeClient({ baseUrl: 'http://pc:8097', fetchImpl: fakeFetch(200, {}) as typeof fetch });
    await assert.rejects(c.sessions(), (e: unknown) => e instanceof BridgeError && e.code === 'NOT_PAIRED');
  });

  it('builds the artifact URL that lets the PC serve a tool-call file', () => {
    const c = new BridgeClient({ baseUrl: 'http://pc:8097', token: 'tok' });
    const src = c.artifactSource('/home/u/shot 1.png');
    const url = new URL(src.uri);
    assert.equal(url.pathname, '/v1/artifact');
    assert.equal(url.searchParams.get('path'), '/home/u/shot 1.png');
    assert.equal(url.searchParams.get('mode'), 'raw');
    assert.equal(url.searchParams.get('source'), 'tool');
    assert.equal(src.headers.Authorization, 'Bearer tok');
  });

  it('reads an artifact as text and surfaces the PC refusal', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 'tok',
      fetchImpl: fakeFetch(200, 'file body', seen) as typeof fetch,
    });
    assert.equal(await c.artifactText('/home/u/a.md'), 'file body');
    const url = new URL(seen.url!);
    assert.equal(url.pathname, '/v1/artifact');
    assert.equal(url.searchParams.get('mode'), 'text');
    assert.equal(url.searchParams.get('source'), 'tool');
    assert.equal((seen.init!.headers as Record<string, string>).Authorization, 'Bearer tok');

    const big = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 'tok',
      fetchImpl: fakeFetch(413, { error: { code: 'TOO_LARGE', message: 'file is too large to preview' } }) as typeof fetch,
    });
    await assert.rejects(
      big.artifactText('/home/u/big.txt'),
      (e: unknown) => e instanceof BridgeError && e.status === 413 && e.code === 'TOO_LARGE',
    );
  });
});

describe('board requests', () => {
  const fakeFetch =
    (status: number, body: unknown, seen?: { url?: string; init?: RequestInit }) =>
    async (url: unknown, init?: RequestInit) => {
      if (seen) Object.assign(seen, { url: String(url), init });
      return new Response(JSON.stringify(body), { status });
    };
  /** A fetch that only ever answers by being aborted — the shape of a request the screen drops. */
  const hangingFetch = () =>
    ((_u: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      })) as unknown as typeof fetch;

  it('carries the board in the query and needs no signal', async () => {
    const seen: { url?: string } = {};
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 't',
      fetchImpl: fakeFetch(
        200,
        { boards: [], board: 'hermes-phone', items: [], counts: {}, columns: [] },
        seen,
      ) as typeof fetch,
    });
    const page = await c.kanban({ board: 'hermes-phone' });
    assert.equal(page.board, 'hermes-phone');
    assert.equal(new URL(seen.url!).pathname, '/v1/kanban');
    assert.equal(new URL(seen.url!).searchParams.get('board'), 'hermes-phone');
  });

  it('a cancelled board request is ABORTED, not a timeout', async () => {
    const c = new BridgeClient({ baseUrl: 'http://pc:8097', token: 't', fetchImpl: hangingFetch() });
    const ctrl = new AbortController();
    const pending = c.kanban({ signal: ctrl.signal });
    ctrl.abort();
    await assert.rejects(pending, (e: unknown) => e instanceof BridgeError && e.code === 'ABORTED');
  });

  it('an already-aborted signal sends nothing at all', async () => {
    let calls = 0;
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 't',
      fetchImpl: (async () => {
        calls++;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(c.kanban({ signal: ctrl.signal }), (e: unknown) => e instanceof BridgeError && e.code === 'ABORTED');
    assert.equal(calls, 0);
  });

  it('the client’s own deadline still reads as a timeout', async () => {
    const c = new BridgeClient({ baseUrl: 'http://pc:8097', token: 't', timeoutMs: 5, fetchImpl: hangingFetch() });
    await assert.rejects(c.kanban(), (e: unknown) => e instanceof BridgeError && e.code === 'TIMEOUT');
  });
});

describe('errors & pairing payload', () => {
  it('explains failures in plain words', () => {
    assert.match(describeError(new BridgeError(0, 'UNREACHABLE', 'x'), 'my-pc'), /Tailscale.*my-pc/);
    assert.match(describeError(new BridgeError(400, 'PAIR_CODE_INVALID', 'x')), /127\.0\.0\.1:8097\/pair/);
    assert.match(describeError(new BridgeError(409, 'SESSION_BUSY', 'x'), 'pc'), /still working.*pc/);
  });
  it('a board that vanished or broke on the PC says so, not "not a bridge"', () => {
    assert.match(describeError(new BridgeError(404, 'KANBAN_BOARD_NOT_FOUND', 'x'), 'pc'), /gone from pc/);
    assert.match(describeError(new BridgeError(404, 'KANBAN_TASK_NOT_FOUND', 'x')), /no longer exists/);
    assert.match(describeError(new BridgeError(503, 'KANBAN_BOARD_UNREADABLE', 'x'), 'pc'), /could not read/);
  });
  it('parses QR deep links and bare codes', () => {
    assert.deepEqual(
      parsePairPayload('hermes-phone://pair?hubUrl=http%3A%2F%2F100.1.2.3%3A8097&code=12345678&pairId=ab&name=pc'),
      { hubUrl: 'http://100.1.2.3:8097', code: '12345678', pairId: 'ab', name: 'pc' },
    );
    assert.deepEqual(parsePairPayload('1234 5678'), { code: '12345678' });
    assert.equal(parsePairPayload('https://example.com'), null);
    assert.equal(parsePairPayload('cursor-companion://pair?code=12345678&host=x'), null, 'old Cursor Hub QR is not ours');
  });
});

describe('format', () => {
  it('collapses tool plumbing into one row and hides system prompts', () => {
    const items = buildTranscript([
      msg(1, { role: 'system', content: 'sys' }),
      msg(2, { role: 'user', content: 'list files' }),
      msg(3, { role: 'assistant', content: '', toolCalls: ['terminal'] }),
      msg(4, { role: 'tool', content: 'a b c', toolName: 'terminal' }),
      msg(5, { role: 'assistant', content: '', toolCalls: ['read_file', 'read_file'] }),
      msg(6, { role: 'tool', content: '...' }),
      msg(7, { role: 'assistant', content: 'Here they are' }),
    ]);
    assert.deepEqual(
      items.map((i) => (i.kind === 'tools' ? `tools:${i.names.join('+')}:${i.count}` : i.kind === 'notice' ? `notice:${i.text}` : i.message.id)),
      [2, 'tools:terminal+read_file:3', 7],
    );
    assert.equal(toolsLabel(['terminal', 'read_file'], 3), 'Used terminal, read_file · 3 calls');
  });
  it('titles and times', () => {
    assert.equal(sessionTitle({ id: 'x', title: 'x', preview: '**Fix** the bug' }), 'Fix the bug');
    assert.equal(relativeTime(new Date(Date.now() - 5 * 60_000).toISOString()), '5m');
    assert.equal(relativeTime(null), '');
  });

  it('renders machine-authored user rows as notices, not bubbles', () => {
    const items = buildTranscript([
      msg(1, { role: 'user', content: 'привет' }),
      msg(2, { role: 'user', content: 'Модель переключена на gpt-6 (saygm)', notice: true, displayKind: 'model_switch' }),
      msg(3, { content: 'готово' }),
    ]);
    assert.deepEqual(items.map((i) => i.kind), ['message', 'notice', 'message']);
    const notice = items[1];
    assert.ok(notice.kind === 'notice' && notice.text.includes('Модель'));
  });

  it('keeps a user turn that is only an attachment', () => {
    const items = buildTranscript([
      msg(1, { role: 'user', content: '', media: [{ kind: 'image', name: 'a.png', path: '/p/a.png' }] }),
    ]);
    assert.equal(items.length, 1);
    assert.ok(items[0]!.kind === 'message' && items[0].message.media?.[0]?.path === '/p/a.png');
  });

  it('carries tool arguments and results into the tools row', () => {
    const items = buildTranscript([
      msg(1, { role: 'assistant', content: '', toolDetails: [{ name: 'terminal', args: '{"cmd":"ls"}' }] }),
      msg(2, { role: 'tool', content: 'file.txt', toolName: 'terminal' }),
    ]);
    const row = items[0];
    assert.ok(row.kind === 'tools');
    assert.equal(row.calls[0]!.name, 'terminal');
    assert.equal(row.results[0], 'file.txt');
    assert.equal(row.count, 1);
  });
});

describe('approval cards', () => {
  const card = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    kind: 'exec' as const,
    sessionKey: 'sk',
    chatId: 'p_1',
    title: 'Approve this command?',
    text: 'run rm -rf build',
    command: 'rm -rf build',
    actions: [{ label: 'Approve once', choice: 'once', style: 'primary' }],
    createdAt: 1_800_000_000,
    expiresAt: 1_800_000_900,
    ...over,
  });

  it('adds cards once and replaces a repeat of the same id', () => {
    let st = emptyMirror;
    st = applyApprovalRequest(st, card('a'));
    st = applyApprovalRequest(st, card('a', { title: 'updated' }));
    assert.equal(st.approvals.length, 1);
    assert.equal(st.approvals[0]!.title, 'updated');
  });

  it('keeps the list oldest-first and drops answered cards', () => {
    let st = emptyMirror;
    st = applyApprovalRequest(st, card('b', { createdAt: 20 }));
    st = applyApprovalRequest(st, card('a', { createdAt: 10 }));
    assert.deepEqual(st.approvals.map((x) => x.id), ['a', 'b']);
    st = dropApproval(st, 'a');
    assert.deepEqual(st.approvals.map((x) => x.id), ['b']);
    assert.equal(dropApproval(st, 'nope'), st, 'unknown id keeps the same object');
  });

  it('matches a chat by id and a foreign session by its route', () => {
    let st = emptyMirror;
    st = applyApprovalRequest(st, card('phone', { chatId: 'p_1' }));
    st = applyApprovalRequest(st, card('foreign', { chatId: 'r_sid9' }));
    assert.deepEqual(approvalsFor(st, 'p_1').map((x) => x.id), ['phone']);
    assert.deepEqual(approvalsFor(st, null, 'sid9').map((x) => x.id), ['foreign']);
    assert.deepEqual(approvalsFor(st, 'p_other'), []);
  });

  it('replaces the whole list from /v1/pending without duplicates', () => {
    const st = setApprovals(emptyMirror, [card('a'), card('a'), card('b', { createdAt: 5 })]);
    assert.deepEqual(st.approvals.map((x) => x.id), ['b', 'a']);
  });

  it('WS events add and remove cards', () => {
    let st = applyEvent(emptyMirror, { type: 'approval.request', ...card('x') });
    assert.equal(st.approvals.length, 1);
    st = applyEvent(st, { type: 'approval.resolved', id: 'x', choice: 'once', sessionKey: 'sk', chatId: 'p_1' });
    assert.equal(st.approvals.length, 0);
  });
});

describe('network', () => {
  it('classifies addresses', () => {
    assert.equal(addressKind('http://192.168.1.66:8097'), 'lan');
    assert.equal(addressKind('http://10.42.0.1:8097'), 'lan');
    assert.equal(addressKind('http://172.20.0.5:8097'), 'lan');
    assert.equal(addressKind('http://100.64.0.1:8097'), 'tailscale');
    assert.equal(addressKind('http://my-pc.example.ts.net:8097'), 'name');
    assert.equal(addressKind('http://8.8.8.8:8097'), 'name');
  });
  it('ranks LAN → Tailscale IP → MagicDNS and dedupes', () => {
    assert.deepEqual(
      rankAddresses(['https://pc.ts.net:8097', 'https://100.101.2.3:8097/', 'https://192.168.1.5:8097', 'http://100.101.2.3:8097']),
      ['https://192.168.1.5:8097', 'https://100.101.2.3:8097', 'https://pc.ts.net:8097'],
    );
    assert.deepEqual(mergeAddresses(['https://100.101.2.3:8097'], null, ['https://192.168.1.5:8097']), [
      'https://192.168.1.5:8097',
      'https://100.101.2.3:8097',
    ]);
  });
  it('picks the best REACHABLE address (home: Wi-Fi; away: Tailscale)', () => {
    const ranked = ['http://192.168.1.5:8097', 'http://100.101.2.3:8097'];
    assert.equal(pickBest(ranked, new Set(ranked)), 'http://192.168.1.5:8097');
    assert.equal(pickBest(ranked, new Set(['http://100.101.2.3:8097'])), 'http://100.101.2.3:8097');
    assert.equal(pickBest(ranked, new Set()), null);
  });
  it('scans only the private /24, skipping the phone itself', () => {
    const h = subnetHosts('192.168.1.40');
    assert.equal(h.length, 253);
    assert.ok(!h.includes('192.168.1.40') && h.includes('192.168.1.66'));
    assert.deepEqual(subnetHosts('100.99.189.101'), [], 'never sweep the tailnet / carrier range');
    assert.deepEqual(subnetHosts(null), []);
  });
  it('pool keeps concurrency bounded and drops failures', async () => {
    let active = 0;
    let peak = 0;
    const out = await pool([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      if (n % 2) throw new Error('down');
      return n;
    });
    assert.ok(peak <= 3);
    assert.deepEqual(out.sort(), [2, 4, 6, 8]);
  });
});

describe('live channel', () => {
  const live = (liveId: string, text: string, over: Record<string, unknown> = {}) =>
    ({ type: 'live.update', chatId: 'c1', sessionId: 's1', liveId, text, final: false, at: new Date().toISOString(), ...over }) as const;

  it('streams a preview into one bubble and drops it when the persisted reply lands', () => {
    let st = setSessions(emptyMirror, [sess('s1', { chatId: 'c1' })]);
    st = setMessages(st, 's1', [msg(1, { role: 'user', content: 'hi' })], 'working');
    st = applyEvent(st, live('L1', 'Hel ▉'));
    st = applyEvent(st, live('L1', 'Hello wor ▉'));
    assert.equal(liveFor(st, 'c1', 's1').length, 1);
    assert.equal(liveFor(st, 'c1', 's1')[0]!.text, 'Hello wor');
    assert.equal(liveFor(st, 'c1', 's1')[0]!.duringTurn, true);
    st = applyEvent(st, { type: 'message.created', sessionId: 's1', message: msg(2, { content: 'Hello world!' }) });
    assert.equal(liveFor(st, 'c1', 's1').length, 0);
  });

  it('turn end clears tool progress; standalone replies stay until the next message', () => {
    let st = setSessions(emptyMirror, [sess('s1', { chatId: 'c1' })]);
    st = setMessages(st, 's1', [], 'working');
    st = applyEvent(st, live('T1', '💻 terminal: ls'));
    st = applyEvent(st, { type: 'session.updated', sessionId: 's1', status: 'idle', lastMessage: null, at: '' });
    assert.equal(liveFor(st, 'c1', 's1').length, 0, 'tool progress is gone after the turn');
    st = applyEvent(st, live('M1', 'Current model: gpt-x'));
    assert.equal(liveFor(st, 'c1', 's1')[0]!.duringTurn, false);
    st = applyEvent(st, { type: 'session.updated', sessionId: 's1', status: 'idle', lastMessage: null, at: '' });
    assert.equal(liveFor(st, 'c1', 's1').length, 1, '/model output survives idle');
    st = enqueue(st, { clientMessageId: 'x', chatId: null, sessionId: 's1', text: 'next' });
    assert.equal(liveFor(st, 'c1', 's1').length, 0, 'retired by the next message');
  });

  it('live.remove deletes; a final edit already persisted is not shown', () => {
    let st = setSessions(emptyMirror, [sess('s1', { chatId: 'c1' })]);
    st = setMessages(st, 's1', [msg(3, { content: 'Done.' })]);
    st = applyEvent(st, live('L2', 'Done. ▉', { final: true }));
    assert.equal(liveFor(st, 'c1', 's1').length, 0);
    st = applyEvent(st, live('L3', 'x'));
    st = applyEvent(st, { type: 'live.remove', chatId: 'c1', sessionId: 's1', liveId: 'L3', at: '' });
    assert.equal(st.live.length, 0);
    assert.equal(stripCursor('abc ▉'), 'abc');
  });

  it('a new chat with no session yet still gets its preview by chatId', () => {
    const st = applyEvent(emptyMirror, live('N1', 'Hi ▉', { chatId: 'p_new', sessionId: null }));
    assert.equal(liveFor(st, 'p_new', null).length, 1);
  });
});

describe('voice replies', () => {
  const voice = (liveId: string, over: Record<string, unknown> = {}) => ({
    type: 'voice.reply' as const,
    chatId: 'c1',
    sessionId: 's1',
    liveId,
    path: '/home/pc/.hermes/cache/voice/abc.mp3',
    name: 'tts_reply_8f2a.mp3',
    mime: 'audio/mpeg',
    caption: '',
    at: new Date().toISOString(),
    ...over,
  });

  it('keeps the spoken note when the persisted text reply lands', () => {
    let st = setSessions(emptyMirror, [sess('s1', { chatId: 'c1' })]);
    st = setMessages(st, 's1', [msg(1, { role: 'user', content: 'hi' })], 'working');
    st = applyEvent(st, voice('V1'));
    st = applyEvent(st, { type: 'message.created', sessionId: 's1', message: msg(2, { content: 'Hello!' }) });
    st = applyEvent(st, { type: 'session.updated', sessionId: 's1', status: 'idle', lastMessage: null, at: '' });
    const got = voiceFor(st, 'c1', 's1');
    assert.equal(got.length, 1, 'audio is not a text preview: the turn ending must not erase it');
    assert.equal(got[0]!.path, '/home/pc/.hermes/cache/voice/abc.mp3');
    assert.equal(got[0]!.mime, 'audio/mpeg');
  });

  it('a repeated frame replaces the old copy instead of duplicating it', () => {
    let st = applyEvent(emptyMirror, voice('V1', { at: '2027-01-01T00:00:01Z' }));
    st = applyEvent(st, voice('V1', { at: '2027-01-01T00:00:01Z', caption: 'spoken' }));
    assert.equal(st.voice.length, 1);
    assert.equal(voiceFor(st, 'c1', 's1')[0]!.caption, 'spoken');
  });

  it('belongs to one chat, newest last, and stays bounded', () => {
    let st = emptyMirror;
    for (let i = 0; i < 25; i++) {
      st = applyEvent(st, voice(`V${i}`, { at: new Date(1_800_000_000_000 + i * 1000).toISOString() }));
    }
    st = applyEvent(st, voice('OTHER', { chatId: 'c2', sessionId: 's2' }));
    const mine = voiceFor(st, 'c1', 's1');
    assert.equal(mine.length, 20, 'only the newest notes per chat are kept');
    assert.equal(mine[mine.length - 1]!.liveId, 'V24');
    assert.equal(voiceFor(st, 'c2', 's2').length, 1, 'other chats keep their own notes');
    assert.equal(voiceFor(st, null, 's2').length, 1, 'a session id alone finds them (foreign routes)');
    assert.equal(voiceFor(st, 'c1', null).length, 20, 'a chat id alone finds them (new phone chat)');
  });

  it('sends the voice switch with the message, only when the client has an opinion', async () => {
    const seen: Array<Record<string, unknown> | FormData> = [];
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 't',
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        const body = init?.body;
        seen.push(typeof body === 'string' ? (JSON.parse(body) as Record<string, unknown>) : (body as FormData));
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }) as typeof fetch,
    });
    await c.send('p_1', 'hi', 'm1', [], true);
    await c.send('p_1', 'hi', 'm2', [], false);
    await c.send('p_1', 'hi', 'm3');
    await c.sendToSession('s1', 'look', 'm4', [{ uri: 'file:///x.png', name: 'x.png', mime: 'image/png' }], true);
    const [on, off, silent, form] = seen as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, FormData];
    assert.equal(on.voice, true);
    assert.equal(off.voice, false);
    assert.equal('voice' in silent, false, 'no opinion must stay absent');
    assert.equal(form.get('voice'), '1');
  });
});

describe('one-tap pairing client', () => {
  it('posts the request and polls status without a token', async () => {
    const urls: string[] = [];
    const c = new BridgeClient({
      baseUrl: 'http://192.168.1.5:8097',
      fetchImpl: (async (u: unknown, init?: RequestInit) => {
        urls.push(`${init?.method} ${String(u)} ${(init?.headers as Record<string, string>).Authorization ?? '-'}`);
        return new Response(JSON.stringify(String(u).includes('/request/') ? { status: 'pending' } : { requestId: 'r', confirm: '1234', expiresAt: '', hub: { displayName: 'pc', hubId: 'h' } }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal((await c.pairRequest({ deviceName: 'Pixel', platform: 'android', appVersion: '1' })).confirm, '1234');
    assert.equal((await c.pairRequestStatus('r')).status, 'pending');
    assert.deepEqual(urls, [
      'POST https://192.168.1.5:8097/v1/pair/request -',
      'GET https://192.168.1.5:8097/v1/pair/request/r -',
    ]);
  });
});

describe('projects', () => {
  it('hides session_meta and other bookkeeping rows from the transcript', () => {
    const items = buildTranscript([
      msg(1, { role: 'user', content: 'hi' }),
      msg(2, { content: 'hello' }),
      msg(3, { role: 'session_meta' as Message['role'], content: '' }),
      msg(4, { role: 'system', content: 'sys' }),
    ]);
    assert.deepEqual(items.map((i) => i.key), ['m1', 'm2']);
  });

  it('lists projects, filters sessions and opens a chat inside a project', async () => {
    const calls: string[] = [];
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 't',
      fetchImpl: (async (u: unknown, init?: RequestInit) => {
        calls.push(`${init?.method} ${String(u)} ${init?.body ?? ''}`);
        const url = String(u);
        const body = url.endsWith('/v1/projects')
          ? { items: [{ slug: 'hub-app', name: 'Hub APP' }] }
          : url.includes('/v1/chats')
            ? { chatId: 'p_1', project: { slug: 'hub-app', name: 'Hub APP' } }
            : { items: [], nextBefore: null, cursor: 0 };
        return new Response(JSON.stringify(body), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal((await c.projects()).items[0]!.slug, 'hub-app');
    await c.sessions({ project: 'hub-app', limit: 100 });
    assert.equal((await c.newChat('hub-app')).project?.name, 'Hub APP');
    await c.newChat();
    assert.deepEqual(calls, [
      'GET https://pc:8097/v1/projects ',
      'GET https://pc:8097/v1/sessions?project=hub-app&limit=100 ',
      'POST https://pc:8097/v1/chats {"project":"hub-app"}',
      'POST https://pc:8097/v1/chats {}',
    ]);
  });
});

describe('attachments', () => {
  it('sends text as JSON and files as multipart with a long timeout', async () => {
    const seen: { url: string; body: unknown; ct?: string }[] = [];
    const c = new BridgeClient({
      baseUrl: 'http://pc:8097',
      token: 't',
      fetchImpl: (async (u: unknown, init?: RequestInit) => {
        seen.push({ url: String(u), body: init?.body, ct: (init?.headers as Record<string, string>)['Content-Type'] });
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }) as typeof fetch,
    });
    await c.send('p_1', 'hi', 'm1');
    await c.sendToSession('s1', 'look', 'm2', [{ uri: 'file:///x.png', name: 'x.png', mime: 'image/png' }]);
    assert.equal(seen[0]!.ct, 'application/json');
    assert.ok(seen[1]!.body instanceof FormData, 'multipart for files');
    assert.equal(seen[1]!.ct, undefined, 'fetch sets the multipart boundary itself');
    assert.equal((seen[1]!.body as FormData).get('text'), 'look');
    assert.equal((seen[1]!.body as FormData).get('clientMessageId'), 'm2');
    assert.equal(seen[1]!.url, 'https://pc:8097/v1/sessions/s1/messages');
  });
});

describe('slow-link economy', () => {
  it('prioritizes likely hosts: gateway, DHCP pool, then low addresses', () => {
    const base = '192.168.1';
    const hosts = prioritizeHosts(subnetHosts('192.168.1.44'));
    assert.equal(hosts[0], `${base}.1`);
    // DHCP pool (likely this PC) next, in stable original order
    assert.deepEqual(hosts.slice(1, 4), [`${base}.100`, `${base}.101`, `${base}.102`]);
    // DHCP-pool hosts beat low addresses
    assert.ok(hosts.indexOf(`${base}.150`) < hosts.indexOf(`${base}.2`));
  });

  it('pool stops early when shouldStop turns true (bounded scan)', async () => {
    const seen: number[] = [];
    // Concurrency 2: items 1 and 2 start; once both have answered, 3..5 are skipped.
    const out = await pool([1, 2, 3, 4, 5], 2, async (n) => {
      seen.push(n);
      return n * 10;
    }, () => seen.length >= 2);
    assert.deepEqual(seen, [1, 2], 'items 3..5 skipped once the preferred host answered');
    assert.deepEqual(out, [10, 20]);
  });
});
