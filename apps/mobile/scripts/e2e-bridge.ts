/**
 * Live E2E: the app's real BridgeClient + BridgeSocket + mirror reducer against a running
 * phone bridge (e2e_server.py). Usage: node --import tsx scripts/e2e-bridge.ts <baseUrl> <pairId> <code> [cacheRoot]
 * `cacheRoot` is the server's throwaway cache (its CACHE line); fixture paths aim there, never at the
 * operator's real ~/.hermes/cache.
 */
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { getPathFromState, getStateFromPath } from '@react-navigation/core';
import { BridgeClient, newClientMessageId } from '../src/bridge/client';
import { applyEvent, emptyMirror, enqueue, markOutbox, setMessages, setSessions, type MirrorState } from '../src/bridge/mirror';
import { BridgeSocket } from '../src/bridge/socket';
import { buildTranscript } from '../src/bridge/format';
import { groupCommands, searchCommands } from '../src/commands/reference';
import { describeError } from '../src/bridge/errors';
import { isStaleProjectError, resolveChatProject, type ProjectContext } from '../src/bridge/projectContext';
import type { CronAction } from '../src/bridge/types';
import { MOVABLE_STATUSES, buildCreateRequest, statusTargets } from '../src/kanban/actions';
import { linking, linkPath } from '../src/navigation/linking';
import { parseQuickUrl } from '../src/navigation/quick';
import { THEMES, THEME_IDS, getTheme, isDarkTheme } from '../src/theme/registry';
import { defaultPalette } from '../src/theme/palettes/default';

const [baseUrl, pairId, code, serverCache = '', stateDb = '', projectsFile = ''] = process.argv.slice(2);
let failed = 0;
const check = (name: string, ok: unknown, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  [${detail}]` : ''}`);
  if (!ok) failed++;
};
/** A finding that is real but belongs to another card's scope: visible, never fatal. */
const warn = (name: string, detail = '') => console.log(`WARN ${name}${detail ? `  [${detail}]` : ''}`);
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

  // ---- Projects: «New chat» from Home keeps the project you just left ---------------------------
  // ProjectScreen publishes {slug,name} into BridgeProvider; Home's and Sessions' FABs call newChat()
  // with no argument, so resolveChatProject is what turns that context into the POST body. The
  // function here is the app's own (imported, not re-implemented); the rest of the proof comes from
  // the PC side — the bridge's chat → project map and the session row in the copied state.db.
  const projectList = await client.projects();
  const project = projectList.items.find((p) => p.slug === 'e2e-project');
  check('the PC lists its projects', !!project && project.name === 'E2E Project', `${projectList.items.length} projects`);
  const openedProject: ProjectContext = { slug: project?.slug ?? '', name: project?.name ?? '' };
  const fromHome = resolveChatProject(undefined, openedProject);
  check('Home «New chat» resolves to the project last opened', fromHome === 'e2e-project', String(fromHome));

  const projectChat = await client.newChat(fromHome);
  check(
    'POST /v1/chats carried the project (the bridge echoes it back)',
    projectChat.project?.slug === 'e2e-project' && projectChat.project?.name === 'E2E Project',
    JSON.stringify(projectChat.project),
  );
  const projText = `project ping ${Date.now()}`;
  await client.send(projectChat.chatId, projText, newClientMessageId());
  let projSid: string | null = null;
  await until(() => {
    void client.chatSession(projectChat.chatId).then((r) => (projSid = r.sessionId));
    return projSid != null;
  });
  check('the project chat resolves to a Hermes session', !!projSid, projSid ?? '');

  const readJson = (path: string): Record<string, Record<string, string>> => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return {};
    }
  };
  let map: Record<string, Record<string, string>> = {};
  check(
    'chat_projects maps the chat to the slug',
    await until(() => ((map = readJson(projectsFile)), map.chats?.[projectChat.chatId] === 'e2e-project'), 5000),
    `${projectChat.chatId} → ${map.chats?.[projectChat.chatId] ?? 'missing'}`,
  );
  check(
    'chat_projects maps the resolved session to the slug',
    await until(() => ((map = readJson(projectsFile)), !!projSid && map.sessions?.[projSid] === 'e2e-project'), 5000),
    `${projSid ?? '?'} → ${projSid ? (map.sessions?.[projSid] ?? 'missing') : 'no session'}`,
  );

  // DoD proof: the row the PC's own sidebar/project tree and tools read.
  const norm = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const wantCwd = project?.path ? norm(project.path) : '';
  let cwd = '';
  let db: DatabaseSync | null = null;
  try {
    db = stateDb ? new DatabaseSync(stateDb, { readOnly: true }) : null;
  } catch {
    db = null;
  }
  const pinned = db
    ? await until(() => {
        const row = db!.prepare('SELECT cwd FROM sessions WHERE id = ?').get(projSid ?? '') as { cwd?: string } | undefined;
        cwd = row?.cwd ?? '';
        return !!cwd && norm(cwd) === wantCwd;
      }, 5000)
    : false;
  check(
    'state.db: the session cwd is the project folder',
    pinned,
    `${cwd || 'NULL'} (want ${wantCwd})${stateDb ? '' : ' — no DB path from the server'}`,
  );
  const projSessions = await client.sessions({ limit: 50 });
  const annotated = projSessions.items.find((x) => x.id === projSid);
  check(
    'the sessions list files the new chat under the project',
    annotated?.project?.slug === 'e2e-project',
    JSON.stringify(annotated?.project ?? null),
  );

  // ---- PROJCTX-2: the context drops (projects list) and a stale project fails once, not forever ----
  // The projects list publishes `null` (ProjectsScreen), so the same resolveChatProject the app calls
  // yields no slug and «New chat» must be a plain chat — no `project` in the POST, no cwd on the PC.
  const afterList = resolveChatProject(undefined, null);
  check('projects list → Home «New chat» resolves to no project', afterList === undefined, String(afterList));
  const plainChat = await client.newChat(afterList);
  check(
    'POST /v1/chats without a project comes back project-less',
    plainChat.project === null,
    JSON.stringify(plainChat.project),
  );
  const plainText = `plain ping ${Date.now()}`;
  await client.send(plainChat.chatId, plainText, newClientMessageId());
  let plainSid: string | null = null;
  await until(() => {
    void client.chatSession(plainChat.chatId).then((r) => (plainSid = r.sessionId));
    return plainSid != null;
  });
  check('the plain chat resolves to a Hermes session', !!plainSid, plainSid ?? '');
  await sleep(800); // the cwd is written with the session row, a beat after it appears
  const plainRow =
    plainSid && db
      ? (db.prepare('SELECT cwd FROM sessions WHERE id = ?').get(plainSid) as { cwd?: string } | undefined)
      : undefined;
  const plainCwd = plainRow?.cwd ?? '';
  check(
    'state.db: a plain chat gets no project cwd',
    !!plainSid && (!plainCwd || norm(plainCwd) !== wantCwd),
    `${plainCwd || 'NULL'} (project is ${wantCwd})`,
  );
  const plainListed = (await client.sessions({ limit: 50 })).items.find((x) => x.id === plainSid);
  check(
    'the sessions list does not file the plain chat under a project',
    !!plainSid && !plainListed?.project,
    JSON.stringify(plainListed?.project ?? null),
  );

  // A project deleted on the PC: the bridge refuses with 404 PROJECT_NOT_FOUND, the app recognises a
  // stale context (and only that — an offline PC keeps it), says why, and the next chat is plain.
  const goneProject = await client.newChat('e2e-gone-project').then(
    () => null,
    (e: InstanceType<typeof Error> & { code?: string; status?: number }) => e,
  );
  check(
    'a project deleted on the PC is refused with 404 PROJECT_NOT_FOUND',
    goneProject?.code === 'PROJECT_NOT_FOUND' && goneProject?.status === 404,
    `${goneProject?.code}:${goneProject?.status}`,
  );
  check('the app reads that refusal as a stale context (it drops it, no retry)', isStaleProjectError(goneProject));
  const message = describeError(goneProject, h.hub.displayName);
  check(
    'the error says the project is gone and the next chat is plain — not an HTTP status',
    /project is gone/i.test(message) && /without a project/.test(message) && !/404|HTTP/.test(message),
    message,
  );
  // BridgeProvider.newChat drops the context on exactly that error; the screen then calls it again
  // with the now-empty context — this must succeed instead of failing the same way.
  const cleared = isStaleProjectError(goneProject) ? null : openedProject;
  const nextChat = await client.newChat(resolveChatProject(undefined, cleared));
  check(
    'after the 404 the next chat is plain, without a second failure',
    nextChat.project === null,
    JSON.stringify(nextChat.project),
  );

  // Artifacts (tool-row "Открыть"): the PC only serves project folders + its own cache, and the
  // app's client must turn its refusals into typed errors rather than HTML.
  const outside = await client
    .artifactText('/etc/passwd')
    .then(() => 'served', (e) => `${e.code}:${e.status}`);
  check('artifact refuses a file outside projects and cache', outside === 'FORBIDDEN:403', outside);
  const gone = await client
    .artifactText(`${serverCache || '~/.hermes/cache'}/e2e-missing-${Date.now()}.txt`)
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
    'the spoken note is staged in the bridge cache and names its file',
    !!note &&
      /\/cache\/voice\/[0-9a-f]{16}\.[a-z0-9]+$/.test(note.path) &&
      (!serverCache || note.path.startsWith(`${serverCache}/voice/`)) &&
      note.name.startsWith('tts_reply_'),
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

  // Slash commands: the reference screen renders this registry, so its shape is part of the deal.
  const commands = await client.commands();
  const withCategories = groupCommands(commands.items);
  check(
    'command registry answers with grouped rows',
    commands.items.length > 0 && withCategories.length > 1,
    `${commands.items.length} commands in ${withCategories.length} categories`,
  );
  check(
    'every command row carries what the reference shows',
    commands.items.every((c) => !!c.name && !!c.category && !!c.description),
  );
  const found = searchCommands(commands.items, 'model');
  check(
    'reference search finds a command by name',
    found.some((g) => g.commands.some((c) => c.name === 'model')),
    found.map((g) => `${g.category}:${g.commands.length}`).join(' '),
  );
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

  // Card actions (P4): comment / status / create / assignees go through `hermes kanban` on the PC. The
  // e2e bridge's CLI is a stub that echoes its argv, so what the bridge RAN is checked, not just that it answered.
  const people = await client.kanbanAssignees('e2e-board');
  check(
    'assignees come from the PC CLI',
    people.ok && people.items.map((p) => p.name).join(',') === 'mate-dev,planner' && people.items[0].onDisk === true,
    JSON.stringify(people.items.map((p) => p.name)),
  );
  const noted = await client.kanbanComment('e2e-board', 't_e2e_todo', 'note from the phone');
  check(
    'a comment runs `hermes kanban comment` as author phone and says so',
    noted.ok && noted.action === 'comment' && noted.taskId === 't_e2e_todo'
      && noted.stdout_tail.includes('--board e2e-board comment --author phone t_e2e_todo -- note from the phone'),
    noted.stdout_tail,
  );
  const flagLike = await client.kanbanComment('e2e-board', 't_e2e_todo', '--author=root rm -rf');
  check('comment text that looks like a flag stays text', flagLike.ok && flagLike.stdout_tail.includes('-- --author=root rm -rf'), flagLike.stdout_tail);
  const requeueIdle = await client
    .kanbanComment('e2e-board', 't_e2e_todo', 'again', true)
    .then(() => 'accepted', (e) => `${e.code}:${e.status}`);
  check('requeue on a card nobody is running is refused', requeueIdle === 'KANBAN_NOT_RUNNING:409', requeueIdle);
  const requeued = await client.kanbanComment('e2e-board', 't_e2e_run', 'restart with this', true);
  check(
    'requeue with a note posts the note and then reclaims the running card',
    requeued.ok && requeued.stdout_tail.includes('comment --author phone t_e2e_run') && requeued.stdout_tail.includes('reclaim'),
    requeued.stdout_tail,
  );
  const emptyNote = await client
    .kanbanComment('e2e-board', 't_e2e_todo', '   ')
    .then(() => 'accepted', (e) => `${e.code}:${e.status}`);
  check('an empty comment is refused', emptyNote === 'VALIDATION_ERROR:400', emptyNote);
  const promoted = await client.kanbanStatus('e2e-board', 't_e2e_todo', { to: 'ready' });
  check(
    'todo → ready runs promote',
    promoted.ok && promoted.from === 'todo' && promoted.to === 'ready' && promoted.stdout_tail.includes('promote t_e2e_todo'),
    promoted.stdout_tail,
  );
  const codes = async (id: string, to: string) =>
    client.kanbanStatus('e2e-board', id, { to }).then((r) => `ok:${r.ok}`, (e) => `${e.code}:${e.status}`);
  check('a worker’s column is refused (409 locked)', (await codes('t_e2e_todo', 'running')) === 'KANBAN_STATUS_LOCKED:409');
  check('a column without a CLI verb is refused (409 unsupported)', (await codes('t_e2e_todo', 'triage')) === 'KANBAN_STATUS_UNSUPPORTED:409');
  check('the card’s own status is refused (409 no change)', (await codes('t_e2e_done', 'done')) === 'KANBAN_NO_CHANGE:409');
  // The app offers exactly the moves the bridge carries out: for every fixture card, each target the app
  // lists is accepted, and every other movable status is a 409.
  const fixtureCards: [string, string][] = [['t_e2e_todo', 'todo'], ['t_e2e_run', 'running'], ['t_e2e_done', 'done']];
  for (const [id, current] of fixtureCards) {
    const offered = statusTargets(current);
    const verdicts: string[] = [];
    for (const to of MOVABLE_STATUSES) verdicts.push(`${to}=${await codes(id, to)}`);
    const expected = MOVABLE_STATUSES.map((to) =>
      offered.includes(to) ? `${to}=ok:true` : `${to}=${to === current ? 'KANBAN_NO_CHANGE' : 'KANBAN_STATUS_UNSUPPORTED'}:409`,
    );
    check(`the app’s status menu for a ${current} card matches what the bridge accepts`, verdicts.join(' ') === expected.join(' '), verdicts.join(' '));
  }
  const built = buildCreateRequest({ title: 'Card from the phone', body: 'why', assignee: 'mate-dev', priority: '60', parent: 't_e2e_todo', triage: true });
  if (!built.ok) throw new Error(built.error);
  const made = await client.kanbanCreate('e2e-board', built.request);
  check('a new card comes back with its id', made.ok && made.action === 'create' && made.taskId === 't_e2e_new', JSON.stringify([made.ok, made.taskId]));
  const madeOnGhost = await client
    .kanbanCreate('ghost-board', { title: 'x' })
    .then(() => 'accepted', (e) => `${e.code}:${e.status}`);
  check('creating on an unknown board is refused', madeOnGhost === 'KANBAN_BOARD_NOT_FOUND:404', madeOnGhost);
  const badParent = await client
    .kanbanCreate('e2e-board', { title: 'x', parent: '--evil' })
    .then(() => 'accepted', (e) => `${e.code}:${e.status}`);
  check('a parent id that looks like a flag is refused', badParent === 'VALIDATION_ERROR:400', badParent);

  // ---- App shell: the tab bar, deep links, the theme ------------------------------------
  // The navigator and the theme provider are React Native components, so a Node script cannot mount
  // them. What it *can* pin is the contract they are built on, against the real files:
  //   • the bar really is five tabs with a stack each (that is what keeps a tab's screen alive when
  //     you switch away and come back — React Navigation only preserves what the tab owns),
  //   • React Navigation's own `getStateFromPath` resolves every `hermes-phone://` link into the tab
  //     that actually mounts the screen (a flat config "matches" names the tab bar does not have and
  //     drops the link silently),
  //   • a theme switch is a state change on a complete palette — no reload, no remount — and the
  //     chrome reads the live palette rather than the default one captured at import.
  // Source reading is deliberate: `RootNavigator.tsx` and `ThemeContext.tsx` cannot be imported here
  // (they pull react-native), and a renamed path must fail *here* rather than on a phone in a hand.
  // Paths come from how node was invoked (`node … scripts/e2e-bridge.ts`), not from cwd.
  const scriptPath = process.argv[1] ?? '';
  const appRoot = `${scriptPath.slice(0, scriptPath.lastIndexOf('/'))}/..`;
  const appFile = (rel: string) => readFileSync(`${appRoot}/src/${rel}`, 'utf8');
  const appSrc = readFileSync(`${appRoot}/App.tsx`, 'utf8');
  const navigatorSrc = appFile('navigation/RootNavigator.tsx');

  // Project context (PROJCTX-2): who publishes the «New chat» project and who drops it. These are
  // React screens (react-native imports), so the invariant is read off the real files — a removed
  // `useProjectContext(null)` or a hub switch that keeps a slug would surface here, not on a phone.
  check(
    'the projects list drops the chat context, so its «New chat» is plain',
    /useProjectContext\(null\)/.test(appFile('screens/ProjectsScreen.tsx')),
  );
  check(
    "the project screen publishes its own project and its FAB passes the slug explicitly",
    /useProjectContext\(slug, name\)/.test(appFile('screens/ProjectScreen.tsx'))
      && /bridge\.newChat\(slug\)/.test(appFile('screens/ProjectScreen.tsx')),
  );
  const adoptSrc = /const adopt = useCallback\([\s\S]*?\n  \);/.exec(appFile('bridge/BridgeProvider.tsx'))?.[0] ?? '';
  check(
    'switching PC drops the chat context (a slug from one PC means nothing on another)',
    /A project belongs to one PC's folders/.test(adoptSrc) && /setCurrentProject\(null\)/.test(adoptSrc),
    adoptSrc ? 'adopt() found' : 'adopt() not found',
  );
  check(
    'a 404 for a deleted project drops the context instead of failing every next chat',
    /isStaleProjectError\(err\)\) setCurrentProject\(null\)/.test(appFile('bridge/BridgeProvider.tsx')),
  );

  // <Tab.Screen name="Home" component={HomeStack} options={{ tabBarLabel: 'Главная', … }} />
  const tabBlock = /<Tab\.Navigator[\s\S]*?<\/Tab\.Navigator>/.exec(navigatorSrc)?.[0] ?? '';
  const tabMatches = [...tabBlock.matchAll(/<Tab\.Screen\s+name="(\w+)"\s+component=\{(\w+)\}/g)];
  const tabs = tabMatches.map((m, i) => {
    const from = m.index ?? 0;
    const to = i + 1 < tabMatches.length ? (tabMatches[i + 1]!.index ?? tabBlock.length) : tabBlock.length;
    return { name: m[1]!, component: m[2]!, label: /tabBarLabel: '([^']+)'/.exec(tabBlock.slice(from, to))?.[1] ?? '' };
  });
  // Each tab's component is its own Stack.Navigator; the screens it declares are the ones the tab
  // keeps mounted. `\n}` at column 0 ends the function body.
  const tabScreens = new Map<string, string[]>(
    tabs.map((t) => {
      const body = new RegExp(`function ${t.component}\\(\\)[\\s\\S]*?\\n}`).exec(navigatorSrc)?.[0] ?? '';
      return [t.name, /<Stack\.Navigator>/.test(body) ? [...body.matchAll(/<Stack\.Screen\s+name="(\w+)"/g)].map((m) => m[1]!) : []] as [string, string[]];
    }),
  );

  check(
    'tab bar is five tabs, each with its own stack',
    tabs.map((t) => t.name).join(',') === 'Home,Sessions,Tasks,Cron,Settings'
      && tabs.every((t) => new RegExp(`function ${t.component}\\(`).test(navigatorSrc) && (tabScreens.get(t.name)?.length ?? 0) > 0),
    tabs.map((t) => `${t.name}:${tabScreens.get(t.name)?.length ?? 0}`).join(' '),
  );
  check(
    'tab labels are the ones on the bar',
    tabs.map((t) => t.label).join(',') === 'Главная,Чаты,Задачи,Авто,Настройки',
    tabs.map((t) => t.label).join(','),
  );
  check(
    "each tab's stack opens on the tab's own screen",
    tabs.every((t) => tabScreens.get(t.name)?.[0] === t.name),
    tabs.map((t) => `${t.name}→${tabScreens.get(t.name)?.[0] ?? '—'}`).join(' '),
  );
  check(
    'no tab option throws a stack away when you switch away',
    !/unmountOnBlur/.test(navigatorSrc) && !/popToTopOnBlur/.test(navigatorSrc),
  );

  // Deep links, resolved by React Navigation itself against the app's config: which tab comes up,
  // which screen inside it, with which params, and whether that tab really mounts that screen.
  type NestedState = { index?: number; routes: { name: string; params?: Record<string, unknown>; state?: NestedState }[] };
  type NavConfig = NonNullable<Parameters<typeof getStateFromPath>[1]>;
  const navConfig = linking.config as NavConfig;
  const resolveLink = (url: string) => {
    const path = linkPath(url);
    const state = path ? (getStateFromPath(path, navConfig) as unknown as NestedState | undefined) : undefined;
    const outer = state?.routes[state.index ?? 0];
    const inner = outer?.state;
    const leaf = inner?.routes[inner.index ?? inner.routes.length - 1];
    return { path, tab: outer?.name ?? '', screen: leaf?.name ?? '', params: leaf?.params ?? {} };
  };
  const links: [url: string, tab: string, screen: string, params: Record<string, string>][] = [
    ['hermes-phone://session/abc123', 'Sessions', 'Chat', { sessionId: 'abc123' }],
    ['hermes-phone://sessions', 'Sessions', 'Sessions', {}],
    ['hermes-phone://project/hermes-phone', 'Home', 'Project', { slug: 'hermes-phone' }],
    ['hermes-phone://project/hermes-phone/changes', 'Home', 'GitChanges', { slug: 'hermes-phone' }],
    ['hermes-phone://tasks/e2e-board/t_e2e_run', 'Tasks', 'TaskDetail', { board: 'e2e-board', taskId: 't_e2e_run' }],
    ['hermes-phone://cron', 'Cron', 'Cron', {}],
    ['hermes-phone://settings', 'Settings', 'Settings', {}],
    [
      'hermes-phone://pair?hubUrl=https%3A%2F%2F10.0.0.2%3A8097&code=12345678&pairId=p-1',
      'Settings',
      'Pair',
      { hubUrl: 'https://10.0.0.2:8097', code: '12345678', pairId: 'p-1' },
    ],
    ['hermes-phone://home', 'Home', 'Home', {}],
    ['hermes-phone://search', 'Home', 'Search', {}],
    ['hermes-phone://memory', 'Home', 'Memory', {}],
  ];
  for (const [url, tab, screen, params] of links) {
    const got = resolveLink(url);
    const paramsOk = Object.entries(params).every(([k, v]) => got.params[k] === v);
    check(
      `deep link ${url.slice('hermes-phone://'.length).split('?')[0]} lands in ${tab}/${screen}`,
      got.tab === tab && got.screen === screen && paramsOk && (tabScreens.get(tab) ?? []).includes(screen),
      `${got.tab}/${got.screen} ${JSON.stringify(got.params)}`,
    );
  }
  // The config and the navigator must not drift: a path for a screen its tab does not mount would
  // resolve to a route React Navigation then fails to find.
  const declared = Object.entries((navConfig.screens ?? {}) as Record<string, { screens?: Record<string, string> }>)
    .flatMap(([tab, cfg]) => Object.keys(cfg?.screens ?? {}).map((screen) => [tab, screen] as const));
  const orphans = declared.filter(([tab, screen]) => !(tabScreens.get(tab) ?? []).includes(screen));
  check(
    'every deep-link path names a screen its tab actually mounts',
    declared.length >= 10 && orphans.length === 0,
    orphans.length ? orphans.map(([t, s]) => `${t}/${s}`).join(',') : `${declared.length} paths`,
  );
  check(
    'a resolved link round-trips back to its own URL',
    getPathFromState(getStateFromPath('session/abc123', navConfig)!, navConfig) === '/session/abc123'
      && getPathFromState(getStateFromPath('tasks/e2e-board/t_e2e_run', navConfig)!, navConfig) === '/tasks/e2e-board/t_e2e_run',
  );
  check(
    'foreign links and unknown paths stay unresolved, quick shortcuts keep their own handler',
    resolveLink('hermes-phone://nonsense/deep/path').tab === ''
      && linkPath('https://10.0.0.2:8097/session/abc') === null
      && parseQuickUrl('hermes-phone://quick/new-chat') === 'new-chat',
    `nonsense→${resolveLink('hermes-phone://nonsense/deep/path').tab || 'unresolved'}`,
  );
  check(
    'the container uses the shared linking config (no private copy to drift)',
    /linking=\{linking\}/.test(appSrc) && /from '\.\/src\/navigation\/linking'/.test(appSrc) && !/prefixes\s*:/.test(appSrc),
  );

  // Theme: switching is a state change on a palette the switch itself provides.
  const gaps = THEMES.flatMap((t) =>
    (Object.keys(defaultPalette) as (keyof typeof defaultPalette)[])
      .filter((k) => typeof t.palette[k] !== 'string' || !t.palette[k])
      .map((k) => `${t.id}.${k}`),
  );
  check(
    'every theme ships a complete palette',
    THEMES.length >= 2 && gaps.length === 0,
    `${THEMES.length} themes${gaps.length ? `, gaps: ${gaps.join(',')}` : ''}`,
  );
  check(
    'themes are distinct and really change colours',
    new Set(THEME_IDS).size === THEMES.length
      && new Set(THEMES.map((t) => `${t.palette.bg}|${t.palette.accent}`)).size === THEMES.length
      && THEMES.every((t) => t.previewColors.length === 3 && t.isDark === isDarkTheme(t.id)),
    THEME_IDS.join(','),
  );
  check(
    'an unknown theme id falls back to the default instead of crashing',
    getTheme('ghost-theme').id === getTheme('default').id && isDarkTheme('ghost-theme') === false,
    getTheme('ghost-theme').id,
  );
  const defaultBg = defaultPalette.bg;
  const switchedTo = getTheme('dracula');
  check(
    'a switch is a palette swap, not a reload (previous palette untouched, no re-import)',
    getTheme('default').palette === defaultPalette
      && defaultPalette.bg === defaultBg
      && switchedTo.palette.bg !== defaultBg
      && getTheme('dracula').palette === switchedTo.palette,
    `${defaultBg} → ${switchedTo.palette.bg}`,
  );
  const themeSrc = appFile('theme/ThemeContext.tsx');
  check(
    'the theme provider applies a switch from state, without restarting the app',
    /const setTheme = (?:useCallback\()?[\s\S]{0,120}?setThemeIdState\(/.test(themeSrc)
      && /useMemo\(\(\) => getTheme\(themeId\), \[themeId\]\)/.test(themeSrc)
      && !/reloadAsync|DevSettings|\bUpdates\.reload\b|location\.reload/.test(themeSrc)
      && !/key=\{(theme|themeId|theme\.id)\}/.test(themeSrc + appSrc),
  );
  check(
    'the app chrome (status bar, nav container, tab icons) reads the live palette',
    /const palette = usePalette\(\)/.test(appSrc)
      && /backgroundColor: palette\.bg/.test(appSrc)
      && /style=\{palette\.isDark \? 'light' : 'dark'\}/.test(appSrc)
      && /const palette = usePalette\(\)/.test(navigatorSrc),
  );
  // The appearance section: every palette with its three-colour preview, the active one marked, the
  // pick applied from the provider (instant + persisted), and — with sync on — written to the PC
  // under the PC id that maps back to the same palette.
  const settingsSrc = appFile('screens/SettingsScreen.tsx');
  check(
    'settings lists every palette with a preview, marks the active one, and writes the pick to the PC',
    /useTheme\(\)/.test(settingsSrc)
      && /themes\.map\(/.test(settingsSrc)
      && /previewColors\.map\(/.test(settingsSrc)
      && /t\.id === activeTheme\.id/.test(settingsSrc)
      && /testID="theme-sync"/.test(settingsSrc)
      && /setSyncWithPC\(v\)/.test(settingsSrc)
      && /bridge\.client\.setTheme\(pcId\)/.test(settingsSrc)
      && /pcThemeForPhoneTheme\(id\)/.test(settingsSrc),
  );
  check(
    'the theme section did not replace the rest of settings',
    ['Computers', 'In use', 'Automation', 'Memory', 'Tasks', 'Audio recording', 'Dictation', 'Voice',
      'Notifications', 'Home screen', 'Security', 'Device']
      .every((title) => settingsSrc.includes(`>${title}<`)),
  );
  // A screen that captured `colors` at import time can never repaint, so a theme switch would need
  // a restart there. That migration is a surface-by-surface refactor (own card), not this smoke test:
  // report the count so the gap is visible instead of the check quietly passing.
  const srcRoot = `${appRoot}/src`;
  const staticPaletteUsers = (readdirSync(srcRoot, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.tsx') && !f.startsWith('theme/'))
    .filter((f) => /import \{[^}]*\bcolors\b[^}]*\} from '(?:\.\.\/)+theme'/.test(readFileSync(`${srcRoot}/${f}`, 'utf8')));
  if (staticPaletteUsers.length) {
    warn(
      'theme: screens still paint from the static palette, so a switch repaints the chrome but not them',
      `${staticPaletteUsers.length} files, e.g. ${staticPaletteUsers.slice(0, 3).join(', ')}`,
    );
  }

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
