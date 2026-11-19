/**
 * Live E2E: the app's real BridgeClient + BridgeSocket + mirror reducer against a running
 * phone bridge (e2e_server.py). Usage: node --import tsx scripts/e2e-bridge.ts <baseUrl> <pairId> <code>
 */
import { BridgeClient, newClientMessageId } from '../src/bridge/client';
import { applyEvent, emptyMirror, enqueue, markOutbox, setMessages, setSessions, type MirrorState } from '../src/bridge/mirror';
import { BridgeSocket } from '../src/bridge/socket';
import { buildTranscript } from '../src/bridge/format';
import type { CronAction } from '../src/bridge/types';

const [baseUrl, pairId, code] = process.argv.slice(2);
let failed = 0;
const check = (name: string, ok: unknown, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  [${detail}]` : ''}`);
  if (!ok) failed++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(100);
  }
  return false;
}

async function main() {
  const anon = new BridgeClient({ baseUrl: baseUrl! });
  const h = await anon.health();
  check('health identifies a phone bridge', h.apiVersion === 1 && h.hub.hubId, h.hub.displayName);

  const pair = await anon.pairComplete({ code: code!, pairId, deviceName: 'e2e', platform: 'node', appVersion: 'e2e' });
  check('pairComplete returns a token', pair.deviceToken.length > 20);
  const reuse = await anon
    .pairComplete({ code: code!, pairId, deviceName: 'e2e', platform: 'node', appVersion: 'e2e' })
    .then(() => 'accepted', (e) => e.code);
  check('pair code is single-use', reuse === 'PAIR_CODE_INVALID', reuse);

  check('health lists phone addresses', Array.isArray(h.hub.addresses) && h.pairing.oneTap === true, (h.hub.addresses ?? []).join(' '));

  // One-tap pairing: phone asks, the PC owner allows on https://127.0.0.1:PORT/pair (local POST here).
  const ask = await anon.pairRequest({ deviceName: 'e2e-phone', platform: 'node', appVersion: 'e2e' });
  check('one-tap request gives a confirm code', /^\d{4}$/.test(ask.confirm), ask.confirm);
  const pend = await anon.pairRequestStatus(ask.requestId);
  check('waits for the PC owner', pend.status === 'pending');
  const listed = (await (await fetch(`${baseUrl}/pair/requests`)).json()) as { items: { id: string; confirm: string }[] };
  check('PC page shows the same code', listed.items.some((x) => x.id === ask.requestId && x.confirm === ask.confirm));
  const allow = await fetch(`${baseUrl}/pair/requests/${ask.requestId}/approve`, { method: 'POST' });
  check('owner allows', allow.status === 200, String(allow.status));
  const got = await anon.pairRequestStatus(ask.requestId);
  check('phone receives its token', got.status === 'approved' && 'deviceToken' in got && got.deviceToken.length > 20);
  const oneTapToken = got.status === 'approved' ? got.deviceToken : '';

  const client = new BridgeClient({ baseUrl: baseUrl!, token: oneTapToken });
  let st: MirrorState = emptyMirror;
  const page = await client.sessions({ limit: 50 });
  st = setSessions(st, page.items);
  check('sessions list from real state.db', page.items.length > 0, `${page.items.length} sessions, sources=${[...new Set(page.items.map((s) => s.source))].join(',')}`);
  const foreign = page.items.find((s) => s.source !== 'phone');
  check('PC sessions are writable from the phone', foreign && foreign.canSend === true, foreign?.source);
  if (foreign) {
    const mp = await client.messages(foreign.id, { limit: 20 });
    st = setMessages(st, foreign.id, mp.messages, mp.status);
    check('read history of a PC session', mp.messages.length > 0 && typeof mp.messages[0]!.id === 'number', `${mp.messages.length} msgs`);
  }

  // Artifacts (tool-row "Открыть"): the PC only serves project folders + its own cache, and the
  // app's client must turn its refusals into typed errors rather than HTML.
  const outside = await client
    .artifactText('/etc/passwd')
    .then(() => 'served', (e) => `${e.code}:${e.status}`);
  check('artifact refuses a file outside projects and cache', outside === 'FORBIDDEN:403', outside);
  const gone = await client
    .artifactText(`~/.hermes/cache/e2e-missing-${Date.now()}.txt`)
    .then(() => 'served', (e) => `${e.code}:${e.status}`);
  check('artifact 404s a missing cache file', gone === 'NOT_FOUND:404', gone);
  const src = client.artifactSource('/home/u/proj/shot 1.png');
  const srcUrl = new URL(src.uri);
  check('artifact image source points at /v1/artifact?mode=raw',
    srcUrl.pathname === '/v1/artifact' && srcUrl.searchParams.get('mode') === 'raw'
    && srcUrl.searchParams.get('source') === 'tool' && !!src.headers.Authorization);

  const states: string[] = [];
  const sock = new BridgeSocket({
    baseUrl: baseUrl!,
    token: oneTapToken,
    getSince: () => st.cursor,
    onEvent: (ev) => {
      st = applyEvent(st, ev);
    },
    onState: (s) => states.push(s),
    backoffMinMs: 200,
  });
  sock.start();
  check('websocket opens', await until(() => sock.getState() === 'open'), states.join('>'));

  // New phone chat → agent run → live reply over WS.
  const { chatId } = await client.newChat();
  const text = `e2e ping ${Date.now()}`;
  const id = newClientMessageId();
  st = enqueue(st, { clientMessageId: id, chatId, sessionId: null, text });
  const sent = await client.send(chatId, text, id);
  st = markOutbox(st, id, 'sent');
  check('send accepted', sent.accepted && sent.messageId === id);
  const dup = await client.send(chatId, text, id);
  check('retry with same id is deduplicated', dup.duplicate === true);

  let sid: string | null = null;
  await until(() => {
    void client.chatSession(chatId).then((r) => (sid = r.sessionId));
    return sid != null;
  });
  check('chat resolves to a Hermes session', sid, sid ?? '');
  // The mirror learns about the new session via needsSessionRefresh → list refetch.
  await until(() => st.needsSessionRefresh || st.sessions.some((s) => s.id === sid), 5000);
  st = setSessions(st, (await client.sessions({ limit: 50 })).items);
  const s = st.sessions.find((x) => x.id === sid);
  check('new session is phone + writable', s?.source === 'phone' && s.canSend === true);
  const mp = await client.messages(sid!, {});
  st = setMessages(st, sid!, mp.messages, mp.status);

  check('status goes working', await until(() => st.sessions.find((x) => x.id === sid)?.status === 'working', 5000));
  let peak = '';
  const streamed = await until(() => {
    const l = st.live.find((x) => x.chatId === chatId);
    if (l && l.text.length > peak.length) peak = l.text;
    return peak.length > '**echo:**'.length + 3;
  }, 6000);
  check('reply streams live before it is saved', streamed, peak);
  check('outbox cleared once the user message is in state.db', await until(() => st.outbox.length === 0, 5000), `${st.outbox.length} left`);
  check(
    'final reply streams in over WS',
    await until(() => (st.messages[sid!] ?? []).some((m) => m.role === 'assistant' && m.content.includes(text)), 8000),
  );
  check('status returns to idle', await until(() => st.sessions.find((x) => x.id === sid)?.status === 'idle', 5000));
  check('live preview replaced by the saved message', await until(() => !st.live.some((x) => x.chatId === chatId), 3000),
    `${st.live.length} left`);
  const tr = buildTranscript(st.messages[sid!] ?? []);
  check(
    'transcript = user, tools row, reply',
    tr.map((t) => (t.kind === 'tools' ? 'tools' : t.kind === 'notice' ? 'notice' : t.message.role)).join(',') === 'user,tools,assistant',
    tr.map((t) => (t.kind === 'tools' ? `tools(${t.names})` : t.kind === 'notice' ? 'notice' : t.message.role)).join(','),
  );

  // Reconnect replay: drop the socket, agent replies while we're away, reconnect with `since`.
  sock.stop();
  const cursorBefore = st.cursor;
  const text2 = `while offline ${Date.now()}`;
  await client.send(chatId, text2, newClientMessageId());
  await sleep(2800); // agent finishes while we're disconnected
  sock.start();
  check(
    'missed messages replayed after reconnect',
    await until(() => (st.messages[sid!] ?? []).some((m) => m.content.includes(text2) && m.role === 'assistant'), 6000),
    `cursor ${cursorBefore} → ${st.cursor}`,
  );
  sock.stop();

  // Voice replies: the app's "answer with voice" switch rides the message (voice:true), the PC
  // speaks, and the mirror hands the screen a cache path it can stream with its own token.
  sock.start();
  await until(() => sock.getState() === 'open');
  const vtext = `voice please ${Date.now()}`;
  await client.send(chatId, vtext, newClientMessageId(), [], true);
  const spoke = await until(() => st.voice.some((v) => v.chatId === chatId), 9000);
  const note = st.voice.find((v) => v.chatId === chatId);
  check('voice:true makes the PC speak and voice.reply reaches the mirror', spoke && note?.mime === 'audio/mpeg', note?.path ?? 'none');
  check(
    'the spoken note points into the PC cache and names its file',
    !!note && note.path.includes('/.hermes/cache/voice/') && note.name.startsWith('tts_reply_'),
    note?.path ?? '',
  );
  if (note) {
    const src = client.mediaSource(note.path);
    const res = await fetch(src.uri, { headers: src.headers });
    const bytes = await res.arrayBuffer();
    check(
      'the player URL streams the audio with the device token',
      res.ok && (res.headers.get('content-type') ?? '').includes('audio/') && bytes.byteLength > 100,
      `${res.status} ${bytes.byteLength}b ${res.headers.get('content-type')}`,
    );
  }
  const notesAfterText = st.voice.filter((v) => v.chatId === chatId).length;
  check('the spoken note survives its own text reply', notesAfterText === 1, `${notesAfterText} notes`);
  await client.send(chatId, `quiet ${Date.now()}`, newClientMessageId(), [], false);
  await sleep(3200);
  check(
    'a later turn without the switch speaks nothing new',
    st.voice.filter((v) => v.chatId === chatId).length === notesAfterText,
    `${st.voice.length} notes`,
  );
  sock.stop();

  // Continue a session that was started on the PC (desktop/cli/telegram…), not on the phone.
  if (foreign) {
    sock.start();
    await until(() => sock.getState() === 'open');
    const fid = foreign.id;
    const text3 = `continue from phone ${Date.now()}`;
    const cid = newClientMessageId();
    st = enqueue(st, { clientMessageId: cid, chatId: null, sessionId: fid, text: text3 });
    const r3 = await client.sendToSession(fid, text3, cid);
    st = markOutbox(st, cid, 'sent');
    check('send into a PC session accepted', r3.accepted && r3.sessionId === fid, `${foreign.source} ${fid}`);
    check(
      'reply lands in THAT session (not a new one)',
      await until(() => (st.messages[fid] ?? []).some((m) => m.role === 'assistant' && m.content.includes(text3)), 8000),
    );
    check('outbox for the PC session cleared', await until(() => st.outbox.length === 0, 3000));
    const s3 = await client.session(fid);
    // Same semantics as gateway /resume: the session now belongs to the route that resumed it.
    check('session moved to the phone route (like /resume), id unchanged', s3.id === fid && s3.source === 'phone' && s3.canSend, `${foreign.source} → ${s3.source}`);
    const busyText = `second ${Date.now()}`;
    await client.sendToSession(fid, busyText, newClientMessageId());
    await sleep(300);
    const again = await client.sendToSession(fid, 'while working', newClientMessageId()).then(
      (r) => `accepted ${r.accepted}`,
      (e) => e.code,
    );
    check('phone may queue behind its own running turn', again.startsWith('accepted'), again);
    await until(() => st.sessions.find((x) => x.id === fid)?.status === 'idle', 8000);
    sock.stop();
  }

  // Reasoning depth: the pick carries the level, the bridge forwards it to the gateway's own
  // `/model … --reasoning`, and a typo is refused before anything reaches the agent.
  const cat = await client.models(sid ?? undefined);
  check('model catalog answers with a picker inventory', cat.providers.length > 0, `${cat.providers.length} providers`);
  const sessionModel = sid ? await client.session(sid) : null;
  if (sid) {
    const model = sessionModel?.model || 'e2e-reasoning-model';
    const deep = await client.setModel({
      sessionId: sid, model, provider: '', reasoning: 'high',
    });
    check('model switch accepts a reasoning level', deep.accepted && deep.reasoning === 'high', String(deep.reasoning));
    const typo = await client
      .setModel({ sessionId: sid, model, reasoning: 'hgih' })
      .then(() => 'accepted', (e) => `${e.code}:${e.status}`);
    check('unknown reasoning level refused', typo === 'VALIDATION_ERROR:400', typo);
  }

  // Automation: the jobs list is the PC scheduler's own store, and the buttons run its CLI.
  const cron = await client.cron();
  const cronJob = cron.items.find((j) => j.id === 'e2e-backup');
  check('cron lists the PC scheduler jobs', cron.items.length === 2 && !!cronJob, `${cron.items.length} jobs`);
  check(
    'cron row carries schedule, next run and last verdict',
    cronJob?.schedule_display === 'every day at 3:00am'
      && cronJob.next_run_at === '2026-11-20T03:00:00-05:00'
      && cronJob.last_status === 'ok'
      && cronJob.repeat?.completed === 7,
    cronJob?.schedule_display,
  );
  check('a paused job reads as paused', cron.items.find((j) => j.id === 'e2e-paused')?.enabled === false);
  const paused = await client.cronAction('e2e-backup', 'pause');
  check('pause runs the PC CLI, not the file', paused.ok && paused.stdout_tail.includes('pause e2e-backup'), paused.stdout_tail);
  const resumed = await client.cronAction('e2e-paused', 'resume');
  check('resume runs the PC CLI', resumed.ok && resumed.stdout_tail.includes('resume e2e-paused'), resumed.stdout_tail);
  const badVerb = await client
    .cronAction('e2e-backup', 'delete' as CronAction)
    .then(() => 'accepted', (e) => `${e.code}:${e.status}`);
  check('unknown cron action refused', badVerb === 'VALIDATION_ERROR:400', badVerb);
  const ghost = await client
    .cronAction('ghost-job', 'resume')
    .then(() => 'accepted', (e) => `${e.code}:${e.status}`);
  check('unknown cron job refused', ghost === 'CRON_JOB_NOT_FOUND:404', ghost);

  // Tasks: the PC's kanban boards, read-only (the phone can only look).
  const kb = await client.kanban();
  check(
    'kanban opens the PC active board and lists every board',
    kb.board === 'e2e-board' && kb.boards.map((b) => b.slug).join(',') === 'e2e-board,e2e-broken,e2e-second',
    `${kb.board} / ${kb.boards.length} boards`,
  );
  const runCard = kb.items.find((t) => t.id === 't_e2e_run');
  check(
    'kanban card carries status, assignee, priority, updated and link/comment counts',
    !!runCard
      && runCard.status === 'running'
      && runCard.assignee === 'mate-dev'
      && runCard.priority === 50
      && !!runCard.updated_at
      && runCard.parent_count === 1
      && runCard.child_count === 1
      && runCard.comment_count === 0,
    JSON.stringify({ updated: runCard?.updated_at, p: runCard?.parent_count, c: runCard?.child_count }),
  );
  check('archived cards stay off the board', !kb.items.some((t) => t.id === 't_e2e_arch'));
  check('kanban counts cover the whole board', kb.counts.running === 1 && kb.counts.done === 1 && kb.counts.archived === 1, JSON.stringify(kb.counts));
  const filtered = await client.kanban({ status: 'todo' });
  check('status filter narrows the cards but not the counts', filtered.items.length === 1 && filtered.items[0].id === 't_e2e_todo' && filtered.counts.done === 1);
  const other = await client.kanban({ board: 'e2e-second' });
  check('the board switcher reads another board', other.board === 'e2e-second' && other.items.length === 0);
  const brokenBoard = await client.kanban({ board: 'e2e-broken' });
  check('a board with a foreign schema degrades to an empty list', brokenBoard.items.length === 0 && brokenBoard.board === 'e2e-broken');
  const noBoard = await client
    .kanban({ board: 'ghost-board' })
    .then(() => 'accepted', (e) => `${e.code}:${e.status}`);
  check('unknown board refused', noBoard === 'KANBAN_BOARD_NOT_FOUND:404', noBoard);
  const badBoardName = await client
    .kanban({ board: '../etc' })
    .then(() => 'accepted', (e) => `${e.code}:${e.status}`);
  check('board name cannot walk the PC filesystem', badBoardName === 'VALIDATION_ERROR:400', badBoardName);

  const detail = await client.kanbanTask('e2e-board', 't_e2e_done');
  check('task detail carries the description', detail.task.body === 'Done description.' && detail.task.title === 'Finished card');
  check('task detail carries the last run summary', detail.last_run?.summary === 'Shipped the thing', detail.last_run?.outcome ?? 'none');
  check(
    'task detail carries the comment timeline in order',
    detail.comments.map((c) => c.body).join('|') === 'first comment|second comment'
      && detail.task.comment_count === 2,
    `${detail.comments.length} comments / ${detail.task.comment_count} counted`,
  );
  check('task detail links the parent card', detail.parents[0]?.id === 't_e2e_run', detail.parents.map((p) => p.id).join(','));
  const ghostTask = await client
    .kanbanTask('e2e-board', 't_ghost')
    .then(() => 'accepted', (e) => `${e.code}:${e.status}`);
  check('unknown task refused', ghostTask === 'KANBAN_TASK_NOT_FOUND:404', ghostTask);

  const bad = new BridgeClient({ baseUrl: baseUrl!, token: 'nope' });
  void pair; // code pairing token stays valid alongside the one-tap one
  const err = await bad.sessions().then(() => null, (e) => e);
  check('bad token → unauthorized', err?.unauthorized === true);

  console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('E2E crashed:', e);
  process.exit(2);
});
