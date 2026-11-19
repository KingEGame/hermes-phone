/**
 * Live check for the Home dashboard, no APK needed: one real bridge server, the app's own client,
 * socket and mirror — and then exactly the selectors HomeScreen renders (`src/chat/home.ts`).
 *
 * Proves with live data what the unit tests prove on fixtures: an idle PC reads "всё спокойно",
 * a turn that stops on a real clarify card becomes "ждёт ответа 1" (and is not double-counted as
 * working), the card's tap target is the right chat, «Продолжить» lists the chat that was just
 * used, and when the socket drops the dashboard still has its cached conversations.
 * Driven by scripts/live-home.sh.
 */
import { BridgeClient, newClientMessageId } from '../src/bridge/client';
import { BridgeSocket } from '../src/bridge/socket';
import { applyEvent, emptyMirror, setSessions, type MirrorState } from '../src/bridge/mirror';
import type { ApprovalRequest, WsServerEvent } from '../src/bridge/types';
import {
  HOME_IDLE_LINE,
  cardTarget,
  countsLine,
  homeCounts,
  projectRibbon,
  recentChats,
  waitingCards,
} from '../src/chat/home';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-home.ts <baseUrl> <pairId> <code>');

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
    deviceName: 'live-home-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const client = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });

  let mirror: MirrorState = emptyMirror;
  const events: WsServerEvent[] = [];
  const sock = new BridgeSocket({
    baseUrl: baseUrl!,
    token: paired.deviceToken,
    getSince: () => mirror.cursor,
    onEvent: (ev) => {
      events.push(ev);
      mirror = applyEvent(mirror, ev);
    },
    backoffMinMs: 200,
  });
  sock.start();

  try {
    check('socket opens on the real bridge', await until(() => sock.getState() === 'open', 8000));
    const page = await client.sessions({ limit: 50 });
    mirror = setSessions(mirror, page.items);

    // 2. A plain turn, so «Продолжить» has something real to show.
    const plain = await client.newChat();
    await client.send(plain.chatId, `live home ${Date.now()}`, newClientMessageId());
    let plainSession: string | null = null;
    check(
      'the chat becomes a session',
      await until(async () => {
        plainSession = (await client.chatSession(plain.chatId).catch(() => ({ sessionId: null }))).sessionId;
        return plainSession != null;
      }, 12_000, 300),
      plainSession ?? 'none',
    );
    await until(async () => {
      mirror = setSessions(mirror, (await client.sessions({ limit: 50 })).items);
      const s = mirror.sessions.find((x) => x.id === plainSession);
      return s != null && s.messageCount > 0 && s.status !== 'working';
    }, 20_000, 400);

    // 3. Idle dashboard: no work, nothing asked, nothing in the outbox.
    check(
      'an idle PC reads "всё спокойно"',
      countsLine(homeCounts(mirror)) === HOME_IDLE_LINE,
      countsLine(homeCounts(mirror)),
    );
    check(
      '«Продолжить» leads with the chat that was just used',
      recentChats(mirror, 3)[0]?.id === plainSession,
      recentChats(mirror, 3)
        .map((s) => s.title)
        .join(' | '),
    );
    check(
      'the ribbon only lists real projects (none on this fixture)',
      projectRibbon(mirror).every((p) => mirror.sessions.some((s) => s.project?.slug === p.slug)),
      `${projectRibbon(mirror).length} tile(s)`,
    );

    // 4. A turn that blocks on a genuine card: the dashboard must lead with it.
    const ask = await client.newChat();
    await client.send(ask.chatId, `[e2e-card] live home ${Date.now()}`, newClientMessageId());
    let askSession: string | null = null;
    check(
      'the asking chat becomes a session',
      await until(async () => {
        askSession = (await client.chatSession(ask.chatId).catch(() => ({ sessionId: null }))).sessionId;
        return askSession != null;
      }, 12_000, 300),
      askSession ?? 'none',
    );
    await until(async () => {
      mirror = setSessions(mirror, (await client.sessions({ limit: 50 })).items);
      return waitingCards(mirror).length > 0;
    }, 12_000, 300);

    const cards = waitingCards(mirror);
    const counts = homeCounts(mirror);
    const card: ApprovalRequest | null = cards[0] ?? null;
    check('the real clarify card is in the mirror (no /v1/pending needed)', card != null, card ? `${card.kind}: ${card.title}` : 'none');
    check('the status line leads with "ждёт ответа 1"', counts.waiting === 1, countsLine(counts));
    check('the blocked session is not also counted as working', counts.working === 0, countsLine(counts));
    check('"в очереди" stays 0 without an outbox', counts.queued === 0, countsLine(counts));
    check(
      'a tap on the card opens that chat',
      card != null && cardTarget(mirror, card).sessionId === askSession,
      card ? JSON.stringify(cardTarget(mirror, card)) : 'none',
    );
    check(
      'the blocked chat is what «Продолжить» offers first',
      recentChats(mirror, 3)[0]?.id === askSession,
      recentChats(mirror, 3)
        .map((s) => s.id)
        .join(' | '),
    );

    // 5. Answer it: the card leaves the mirror and Home goes back to the calm line.
    const choice = card?.actions[0]?.choice ?? 'Yes';
    await client.resolveApproval(card!.id, choice);
    check(
      'answering the card clears «Вас ждут»',
      await until(() => waitingCards(mirror).length === 0, 8000),
      `choice=${choice}`,
    );
    check(
      'and the status line drops the "ждёт ответа" segment',
      await until(() => countsLine(homeCounts(mirror)) === HOME_IDLE_LINE, 20_000, 400),
      countsLine(homeCounts(mirror)),
    );

    // 6. Offline (the provider reports `connection: 'offline'` once the socket is closed): Home swaps
    //    in the connection card, and the cached conversations must still be there.
    sock.stop();
    check('the socket closes like a PC going away', await until(() => sock.getState() === 'closed', 6000), sock.getState());
    check(
      'cached chats survive the drop (the offline screen is not empty)',
      recentChats(mirror, 3).length > 0,
      `${recentChats(mirror, 3).length} chat(s) from the mirror`,
    );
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
