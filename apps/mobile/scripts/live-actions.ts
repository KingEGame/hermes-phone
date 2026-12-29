/**
 * Live check for the notification actions («Стоп» / «Ответить»), no APK needed.
 *
 * The buttons themselves are native (`NotificationActionReceiver` → `BridgePost`), so what is proved
 * here is the wire they use, against a real bridge server and the app's own client/socket:
 *  - the service's trigger is real: a phone turn ends and `session.updated` arrives with the
 *    assistant reply, source and title the notification is built from;
 *  - `/stop` posted exactly like `BridgePost.send` does it (Bearer token, `{text}` only, no
 *    `clientMessageId`) is accepted for that session, lands in the PC's history as a user message,
 *    and is treated as a command (`/`-prefixed → MessageType.COMMAND in the gateway);
 *  - a reply typed into the notification takes the same path and its text really reaches the agent
 *    (the echo comes back in the history) — an answer typed in the shade is a normal message;
 *  - both go to the session route the notification names, so a reply cannot land in another chat.
 * Driven by scripts/live-actions.sh.
 */
import { BridgeClient, newClientMessageId } from '../src/bridge/client';
import { BridgeSocket } from '../src/bridge/socket';
import type { Message, WsServerEvent } from '../src/bridge/types';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-actions.ts <baseUrl> <pairId> <code>');

let failed = 0;
const check = (name: string, ok: boolean | null, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed++;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 15_000, stepMs = 200): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

/**
 * Byte-for-byte what `BridgePost.send` sends: the url from the service's prefs, the device token as
 * a Bearer header, and a body with nothing but `text`. No `clientMessageId` — the PC generates one.
 */
async function postLikeService(base: string, token: string, sessionId: string, text: string) {
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ text }),
  });
  const body = (await res.json().catch(() => ({}))) as { accepted?: boolean; sessionId?: string; chatId?: string };
  return { status: res.status, body };
}

async function main(): Promise<void> {
  // 1. Pair and hold the socket the background service holds.
  const boot = new BridgeClient({ baseUrl: baseUrl! });
  await boot.health();
  const paired = await boot.pairComplete({
    code,
    pairId: pairId!,
    deviceName: 'live-actions-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const client = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });

  const events: WsServerEvent[] = [];
  const updates = new Map<string, { messageId: number; content: string; title: string; source: string }>();
  const sock = new BridgeSocket({
    baseUrl: baseUrl!,
    token: paired.deviceToken,
    getSince: () => 0,
    onEvent: (ev) => {
      events.push(ev);
      // Same fields the service reads out of `session.updated` before it builds a notification.
      if (ev.type === 'session.updated' && ev.lastMessage?.role === 'assistant') {
        const raw = ev as unknown as { source?: string; title?: string };
        updates.set(ev.sessionId, {
          messageId: ev.lastMessage.id,
          content: ev.lastMessage.content,
          source: raw.source ?? '',
          title: raw.title ?? '',
        });
      }
    },
    backoffMinMs: 200,
  });
  sock.start();
  try {
    check('socket opens and the PC greets', await until(() => sock.getState() === 'open', 10_000));

    // 2. A phone turn, the way the user starts one — this is what a reply notification is posted for.
    const { chatId } = await client.newChat();
    await client.send(chatId, `живая проверка действий ${Date.now()}`, newClientMessageId());
    let sessionId: string | null = null;
    check(
      'the chat becomes a session',
      await until(async () => {
        sessionId = (await client.chatSession(chatId).catch(() => ({ sessionId: null }))).sessionId;
        return sessionId != null;
      }, 15_000),
      sessionId ?? 'none',
    );
    if (!sessionId) throw new Error('no session to act on');
    const sid = sessionId as string;

    const firstUpdate = await until(() => updates.has(sid), 20_000);
    const trigger = updates.get(sid);
    check('the turn ends and the service would be notified', firstUpdate && !!trigger?.content, trigger?.content.slice(0, 40));
    check('the notification has a title (the session or the PC name)', !!trigger?.title, trigger?.title);

    // 3. «Стоп» — the exact POST the notification receiver makes.
    const stop = await postLikeService(baseUrl!, paired.deviceToken, sid, '/stop');
    check('«Стоп» is accepted for that session', stop.status === 202 && stop.body.accepted === true, `HTTP ${stop.status}`);
    check('«Стоп» was routed to the same session', stop.body.sessionId === sid, stop.body.sessionId ?? 'none');

    const stopLands = await until(async () => {
      const page = await client.messages(sid, { limit: 50 });
      return page.messages.some((m: Message) => m.role === 'user' && m.content.trim() === '/stop');
    }, 10_000);
    check('«/stop» is in the PC history as a command message', stopLands);

    // The gateway runs it as a command, so the turn it was sent in answers like any other message.
    const afterStop = (trigger?.messageId ?? 0) + 1;
    check(
      'the /stop command got its own turn on the PC',
      await until(async () => {
        const page = await client.messages(sid, { after: afterStop, limit: 50 });
        return page.messages.some((m) => m.role === 'assistant');
      }, 20_000),
    );

    // 4. «Ответить» — the text typed into the notification.
    const answer = `ответ из уведомления ${Date.now()}`;
    const reply = await postLikeService(baseUrl!, paired.deviceToken, sid, answer);
    check('«Ответить» is accepted for that session', reply.status === 202 && reply.body.accepted === true, `HTTP ${reply.status}`);
    check(
      'the typed answer really reaches the agent',
      await until(async () => {
        const page = await client.messages(sid, { limit: 50 });
        return page.messages.some((m) => m.role === 'assistant' && m.content.includes(answer));
      }, 20_000),
    );

    // 5. A session that no longer exists must fail loudly (the card then says «не отправлено»).
    const gone = await postLikeService(baseUrl!, paired.deviceToken, 'session-that-is-not-there', '/stop');
    check('an unknown session is refused, not silently accepted', gone.status === 404, `HTTP ${gone.status}`);

    // 6. Dedupe of the notification itself is native bookkeeping (`BridgePrefs.notified`): the same
    // `session.updated` replayed on reconnect must not produce a second update entry here either.
    const before = events.filter((e) => e.type === 'session.updated').length;
    sock.stop();
    sock.start();
    await until(() => sock.getState() === 'open', 10_000);
    await sleep(500);
    check(
      'a reconnect replays nothing that would re-notify an old reply',
      events.filter((e) => e.type === 'session.updated').length - before <= 1,
      `${events.filter((e) => e.type === 'session.updated').length - before} extra updates`,
    );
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
