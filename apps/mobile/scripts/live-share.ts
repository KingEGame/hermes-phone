/**
 * Live check for «Поделиться в Hermes», no APK needed: one real bridge server, the app's own client,
 * socket and mirror, and the exact parsing/selector/send path the Share screen runs.
 *
 * What is proved with live data (unit tests cover the native payload fixtures):
 *  - a raw ACTION_SEND payload (text/plain, then image/*) becomes a usable message;
 *  - the target list offers the chat that was just used, a fresh chat, and no phantom project;
 *  - the shared text sent through `sendToSession` lands in the PC's own history exactly once, even
 *    when the same clientMessageId is retried;
 *  - the same endpoint accepts the shared photo bytes as multipart (the phone sends them through
 *    RN's XHR; Node builds the body itself), so a photo share is not a dead end.
 * Driven by scripts/live-share.sh.
 */
import fs from 'node:fs';
import path from 'node:path';
import { BridgeClient, newClientMessageId } from '../src/bridge/client';
import { BridgeSocket } from '../src/bridge/socket';
import { applyEvent, emptyMirror, setSessions, type MirrorState } from '../src/bridge/mirror';
import type { WsServerEvent } from '../src/bridge/types';
import {
  parseSharePayload,
  shareAttachments,
  shareLine,
  shareText,
  shareTitle,
  type SharePayload,
} from '../src/share/payload';
import { shareTargets } from '../src/share/targets';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-share.ts <baseUrl> <pairId> <code>');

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

/** Exactly what modules/hermes-share emits for an ACTION_SEND intent (files already in app cache). */
const rawShare = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: `live-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
  text: '',
  subject: '',
  files: [],
  receivedAt: Date.now(),
  ...over,
});

async function main(): Promise<void> {
  const boot = new BridgeClient({ baseUrl: baseUrl! });
  await boot.health();
  const paired = await boot.pairComplete({
    code,
    pairId: pairId!,
    deviceName: 'live-share-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const client = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });

  let mirror: MirrorState = emptyMirror;
  const sock = new BridgeSocket({
    baseUrl: baseUrl!,
    token: paired.deviceToken,
    getSince: () => mirror.cursor,
    onEvent: (ev: WsServerEvent) => {
      mirror = applyEvent(mirror, ev);
    },
    backoffMinMs: 200,
  });
  sock.start();

  try {
    check('socket opens on the real bridge', await until(() => sock.getState() === 'open', 8000));

    // 1. A conversation to share into (the Share screen's «Последние чаты» tab).
    const chat = await client.newChat();
    await client.send(chat.chatId, `live share bootstrap ${Date.now()}`, newClientMessageId());
    let sessionId: string | null = null;
    check(
      'the chat becomes a session',
      await until(async () => {
        sessionId = (await client.chatSession(chat.chatId).catch(() => ({ sessionId: null }))).sessionId;
        return sessionId != null;
      }, 12_000, 300),
      sessionId ?? 'none',
    );
    await until(async () => {
      mirror = setSessions(mirror, (await client.sessions({ limit: 50 })).items);
      const s = mirror.sessions.find((x) => x.id === sessionId);
      return s != null && s.messageCount > 0 && s.status !== 'working';
    }, 20_000, 400);

    // 2. Text share — the browser/notes case.
    const textShare = parseSharePayload(
      rawShare({ text: '  Поделиться из браузера: https://example.com/post  ', subject: 'Example' }),
    ) as SharePayload | null;
    check('text share parses into a message', textShare != null, textShare ? shareLine(textShare) : 'null');
    check(
      'the shared url is what will be sent',
      shareText(textShare!) === 'Поделиться из браузера: https://example.com/post',
      shareText(textShare!),
    );
    check('the first line titles the preview', shareTitle(textShare!) === 'Поделиться из браузера: https://example.com/post');

    // 3. Target picker on the live mirror.
    const targets = shareTargets(mirror);
    const offered = targets.chats.find((t) => t.sessionId === sessionId);
    check(
      'the chat that was just used is offered',
      offered != null,
      offered ? offered.title : `missing ${sessionId}; got ${targets.chats.map((t) => t.sessionId).join(' | ')}`,
    );
    check('a brand-new chat is always offered', targets.fresh.kind === 'new', targets.fresh.title);
    check(
      'no project rows on a PC without projects',
      targets.projects.length === 0,
      `${targets.projects.length} project(s)`,
    );

    // 4. Send the shared text exactly like ShareScreen does for an existing chat, and retry with the
    //    same clientMessageId — the PC must keep one copy.
    const marker = `live-share-${Date.now()}`;
    const body = `${shareText(textShare!)}\n${marker}`;
    const cmid = newClientMessageId();
    await client.sendToSession(sessionId!, body, cmid);
    await client.sendToSession(sessionId!, body, cmid);
    let userRows = 0;
    check(
      'the shared text lands in the chosen chat',
      await until(async () => {
        const page = await client.messages(sessionId!, { limit: 200 });
        userRows = page.messages.filter((m) => m.role === 'user' && m.content.includes(marker)).length;
        return userRows >= 1;
      }, 15_000, 400),
      `${userRows} row(s)`,
    );
    await sleep(1200);
    const after = await client.messages(sessionId!, { limit: 200 });
    userRows = after.messages.filter((m) => m.role === 'user' && m.content.includes(marker)).length;
    check('the retry did not duplicate it', userRows === 1, `${userRows} row(s) for one clientMessageId`);

    // 5. Image share — the photo case. The native module has already copied the file into the app
    //    cache, so the payload carries a file:// uri and a real size.
    const png = path.resolve(process.cwd(), 'assets/icon.png');
    const imageShare = parseSharePayload(
      rawShare({
        text: 'подпись к фото',
        files: [{ uri: `file://${png}`, name: 'photo.png', mime: 'image/png', size: fs.statSync(png).size }],
      }),
    );
    check(
      'an image share becomes one attachment',
      imageShare != null && shareAttachments(imageShare).length === 1,
      imageShare ? shareLine(imageShare) : 'null',
    );
    check(
      'the attachment keeps uri/name/mime/size for bridge.send',
      JSON.stringify(shareAttachments(imageShare!)[0]) ===
        JSON.stringify({ uri: `file://${png}`, name: 'photo.png', mime: 'image/png', size: fs.statSync(png).size }),
      JSON.stringify(shareAttachments(imageShare!)[0]),
    );

    // multipart to the very endpoint the app posts to (Node builds the body; the phone uses RN XHR)
    const form = new FormData();
    form.append('text', shareText(imageShare!));
    form.append('clientMessageId', newClientMessageId());
    form.append('file', new Blob([fs.readFileSync(png)], { type: 'image/png' }), 'photo.png');
    const res = await fetch(`${baseUrl}/v1/sessions/${encodeURIComponent(sessionId!)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${paired.deviceToken}` },
      body: form,
    });
    check('the bridge accepts the shared photo', res.ok, `HTTP ${res.status}`);
    check(
      'the photo caption is in the chat history',
      await until(async () => {
        const page = await client.messages(sessionId!, { limit: 200 });
        return page.messages.some((m) => m.role === 'user' && m.content.includes('подпись к фото'));
      }, 15_000, 400),
      'подпись к фото',
    );

    // 6. An over-limit file never reaches the wire: the parser says why.
    const tooBig = parseSharePayload(
      rawShare({
        text: 'big',
        files: [{ uri: 'file:///cache/huge.jpg', name: 'huge.jpg', mime: 'image/jpeg', size: 30 * 1024 * 1024 }],
      }),
    );
    check(
      'an over-limit file is dropped with a reason, the text still goes',
      tooBig != null && tooBig.files.length === 0 && tooBig.dropped.length === 1,
      tooBig?.dropped.join('; ') ?? 'null',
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
