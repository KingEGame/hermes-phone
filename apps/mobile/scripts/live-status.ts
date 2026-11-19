/**
 * Live check for the session status badge, no APK needed: one real bridge server, the app's own client,
 * socket and mirror, plus the real decision cards. A turn is started that blocks on a genuine clarify
 * card; the app-side badge of that session must read "ждёт ответа" (not "Working"), the card must already
 * be in the mirror (opening the chat needs no refresh tap), and answering it must return the row to
 * "Working" → idle. Driven by scripts/live-status.sh.
 */
import { BridgeClient, newClientMessageId } from '../src/bridge/client';
import { BridgeSocket } from '../src/bridge/socket';
import { applyEvent, approvalsFor, emptyMirror, setSessions, type MirrorState } from '../src/bridge/mirror';
import type { ApprovalRequest, Session, WsServerEvent } from '../src/bridge/types';
import { nextExpiry, sessionBadge, SESSION_BADGE_LABEL } from '../src/chat/status';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-status.ts <baseUrl> <pairId> <code>');

let failed = 0;
const check = (name: string, ok: boolean | null, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed++;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 8000, stepMs = 150): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

async function main(): Promise<void> {
  // 1. Pair this "phone" exactly like the app does, then open the live socket on it.
  const boot = new BridgeClient({ baseUrl: baseUrl! });
  await boot.health();
  const paired = await boot.pairComplete({
    code,
    pairId: pairId!,
    deviceName: 'live-status-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const client = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });

  // Mirror and socket are wired like BridgeProvider: every frame goes through the pure reducer.
  let mirror: MirrorState = emptyMirror;
  const seen = new Set<string>();
  const events: WsServerEvent[] = [];
  const sock = new BridgeSocket({
    baseUrl: baseUrl!,
    token: paired.deviceToken,
    getSince: () => mirror.cursor,
    onEvent: (ev) => {
      events.push(ev);
      seen.add(ev.type);
      mirror = applyEvent(mirror, ev);
    },
    backoffMinMs: 200,
  });
  sock.start();
  try {
    check('socket opens and the PC greets', await until(() => sock.getState() === 'open' && seen.has('server.hello'), 8000));

    const listed = await client.sessions({ limit: 50 });
    mirror = setSessions(mirror, listed.items);
    check('the PC lists its sessions', Array.isArray(listed.items), `${listed.items.length} sessions`);

    // 2. Start a turn that stops on a real card (the e2e agent blocks on a gateway clarify).
    const { chatId } = await client.newChat();
    await client.send(chatId, `[e2e-card] live status ${Date.now()}`, newClientMessageId());
    let sessionId: string | null = null;
    check(
      'the chat becomes a session',
      await until(async () => {
        sessionId = (await client.chatSession(chatId).catch(() => ({ sessionId: null }))).sessionId;
        return sessionId != null;
      }, 12_000, 300),
      sessionId ?? 'none',
    );
    mirror = setSessions(mirror, (await client.sessions({ limit: 50 })).items);

    const row = (): Session | null => mirror.sessions.find((s) => s.id === sessionId) ?? null;
    const firstCard = (): ApprovalRequest | null => approvalsFor(mirror, chatId, sessionId ?? undefined)[0] ?? null;

    // 3. The badge follows the card, not the turn: "ждёт ответа" while the agent is also working.
    const arrived = await until(() => firstCard() != null, 10_000);
    const card = firstCard();
    check(
      'the card arrives over the socket, without asking /v1/pending',
      arrived && card != null,
      card ? `${card.kind}: ${card.text}` : 'no card',
    );
    check('the turn counts as working at the same time', await until(() => row()?.status === 'working', 5000), row()?.status ?? 'missing');
    const working = row();
    check('the row is flagged as waiting while it also runs', sessionBadge(mirror, working!, Date.now()) === 'waiting', String(sessionBadge(mirror, working!, Date.now())));
    check('the label the row renders', SESSION_BADGE_LABEL.waiting === 'ждёт ответа', SESSION_BADGE_LABEL.waiting);
    const expiry = nextExpiry(mirror, working!, Date.now());
    check('the card has a deadline, so the row can age into "просрочено"', expiry != null && expiry * 1000 > Date.now(), String(expiry));

    // Opening the chat renders deals from the mirror alone: this is exactly what ChatScreen maps over.
    const visibleInChat = approvalsFor(mirror, row()?.chatId ?? null, sessionId ?? undefined);
    check('opening the chat shows the card immediately (no refresh needed)', visibleInChat.length > 0, `${visibleInChat.length} card(s)`);

    // 4. Answer it the way a tap does; the PC resolves the gateway's own clarify and the card disappears.
    const answer = card!;
    const choice = answer.actions[0]?.choice ?? 'Yes';
    await client.resolveApproval(answer.id, choice);
    check(
      'approval.resolved reaches the phone and the card is gone',
      await until(() => approvalsFor(mirror, chatId, sessionId ?? undefined).length === 0, 6000),
      `choice=${choice}`,
    );
    const afterAnswer = row();
    check('the row goes back to the turn, not to "waiting"', sessionBadge(mirror, afterAnswer!, Date.now()) !== 'waiting', String(sessionBadge(mirror, afterAnswer!, Date.now())));
    check(
      'it reads Working while the agent finishes',
      await until(() => {
        const s = row();
        return s != null && sessionBadge(mirror, s, Date.now()) === 'working';
      }, 3000),
      String(sessionBadge(mirror, row()!, Date.now())),
    );

    // 5. Turn over → plain idle again (no badge, preview back).
    check(
      'the row returns to free when the turn ends',
      await until(() => {
        const s = row();
        return s != null && s.status !== 'working' && sessionBadge(mirror, s, Date.now()) === null;
      }, 20_000),
      row()?.status ?? 'missing',
    );
    check('no card is left behind on the PC', await client.pendingApprovals().then((r) => r.items.length === 0), `${(await client.pendingApprovals()).items.length} pending`);

    // The reply carries the answer the phone tapped — the resolver really unblocked the turn.
    const page = await client.messages(sessionId!, { limit: 20 });
    const reply = page.messages.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n');
    check('the PC continued with the answer it was given', reply.includes('ответ:'), reply.split('\n').find((l) => l.includes('ответ:')) ?? reply.slice(0, 120));
  } finally {
    sock.stop();
  }

  if (failed) {
    console.log(`\nFAILED ${failed} check(s)`);
    process.exit(1);
  }
  console.log('ALL LIVE CHECKS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
