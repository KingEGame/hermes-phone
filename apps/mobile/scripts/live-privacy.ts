/**
 * Live check for notification privacy + «unlock to send», no APK needed.
 *
 * The card itself is built natively (`HermesBridgeService.notifyReply` → `NotificationText`), so
 * what is proved here is the rule and the wire it runs on, against a real bridge server:
 *  - a real phone turn ends and `session.updated` carries the reply the card would be built from;
 *  - with the default settings the card body is «Hermes replied» — none of the reply's words;
 *  - with previews on it is the first line of the reply, markdown removed, and nothing else;
 *  - with an app lock on and the phone locked the text disappears again (privacy over convenience);
 *  - «unlock to send» really stops a message: a cancelled prompt posts nothing to the PC, a granted
 *    one posts it, and a phone without biometrics is not locked out of its own app.
 * Driven by scripts/live-privacy.sh.
 */
import { BridgeClient, newClientMessageId } from '../src/bridge/client';
import { BridgeSocket } from '../src/bridge/socket';
import { DEFAULT_LOCK_SETTINGS, parseLockSettings, type LockSettings } from '../src/security/lock-policy';
import { PREVIEW_PLACEHOLDER, gateSend, notificationBody, previewLine } from '../src/settings/prefs';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-privacy.ts <baseUrl> <pairId> <code>');

let failed = 0;
const check = (name: string, ok: boolean | null, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed++;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 20_000, stepMs = 200): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

const settings = (patch: Partial<LockSettings> = {}): LockSettings => ({ ...DEFAULT_LOCK_SETTINGS, ...patch });
const locked = (s: LockSettings) => ({ locked: true });
const free = { locked: false };
const ENROLLED = { hasHardware: true, enrolled: true };
const NO_BIOMETRICS = { hasHardware: false, enrolled: false };

async function main(): Promise<void> {
  // 1. The service's own setup: pair, hold the same socket, watch for the reply it would notify on.
  const boot = new BridgeClient({ baseUrl: baseUrl! });
  await boot.health();
  const paired = await boot.pairComplete({
    code,
    pairId: pairId!,
    deviceName: 'live-privacy-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const client = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });

  let reply = '';
  let haveReply = false;
  const sock = new BridgeSocket({
    baseUrl: baseUrl!,
    token: paired.deviceToken,
    getSince: () => 0,
    onEvent: (ev) => {
      if (ev.type !== 'session.updated' || ev.lastMessage?.role !== 'assistant') return;
      const content = ev.lastMessage.content.trim();
      if (content) {
        reply = content;
        haveReply = true;
      }
    },
    backoffMinMs: 200,
  });
  sock.start();

  try {
    // 2. A real turn from the phone — the exact trigger of a reply card.
    const { chatId } = await client.newChat();
    const marker = `живая проверка приватности ${Date.now()}`;
    await client.send(chatId, marker, newClientMessageId());
    check(
      'the chat becomes a session',
      await until(async () => Boolean((await client.chatSession(chatId).catch(() => ({ sessionId: null }))).sessionId)),
    );
    check('a real reply arrives for the notification to be built from', await until(() => haveReply), reply.slice(0, 40));
    if (!reply) throw new Error('no assistant reply — cannot check the card');

    // 3. Defaults: the card says nothing about the reply.
    const byDefault = notificationBody(reply, settings(), free);
    check('defaults hide the reply text', byDefault.preview === false && byDefault.text === PREVIEW_PLACEHOLDER, byDefault.text);
    check('defaults hide the session title too', byDefault.showTitle === false);
    check(
      'the hidden card cannot leak the reply',
      !byDefault.text.includes(reply.split('\n')[0]!.slice(0, 12)),
      byDefault.text,
    );

    // 4. Previews on: first line, no markdown, nothing beyond it.
    const shown = notificationBody(reply, settings({ notifyPreview: true }), free);
    const expected = previewLine(reply);
    check('preview on shows the reply', shown.preview === true && shown.showTitle === true);
    check('the preview is the first readable line', shown.text === expected, shown.text);
    check('the preview carries no markdown syntax', !/[*_`#>~]|\]\(/.test(shown.text), shown.text);
    check('the preview never spans lines', !shown.text.includes('\n'));

    // 5. A lock on the app + a locked phone: hidden again, even with previews on.
    for (const lock of ['lockOpen', 'lockSend'] as const) {
      const on = settings({ notifyPreview: true, [lock]: true });
      const hidden = notificationBody(reply, on, locked(on));
      check(`${lock} + locked device hides the preview`, hidden.preview === false && hidden.text === PREVIEW_PLACEHOLDER, hidden.text);
      const again = notificationBody(reply, on, free);
      check(`${lock} + unlocked device shows it again`, again.preview === true, again.text);
    }

    // 6. The persisted blob round-trips (the switch survives a restart of the app).
    const stored = JSON.stringify(settings({ notifyPreview: true, lockSend: true }));
    const reloaded = parseLockSettings(stored);
    check('the switch survives a reload', reloaded.notifyPreview === true && reloaded.lockSend === true);

    // 7. «Unlock to send»: a cancelled prompt must not put anything on the PC, a granted one must.
    const blockedText = `отправка без разблокировки ${Date.now()}`;
    const allowedText = `отправка после разблокировки ${Date.now()}`;
    const allowed = await gateSend(settings({ lockSend: true }), ENROLLED, async () => false);
    check('lockSend asks for an unlock', allowed === false);
    if (allowed) await client.send(chatId, blockedText, newClientMessageId());

    const granted = await gateSend(settings({ lockSend: true }), ENROLLED, async () => true);
    check('lockSend lets the message through after the unlock', granted === true);
    if (granted) await client.send(chatId, allowedText, newClientMessageId());

    const withoutPrompt = await gateSend(settings({ lockSend: true }), NO_BIOMETRICS, async () => false);
    check('a phone without biometrics is not locked out of sending', withoutPrompt === true);
    const off = await gateSend(settings({ lockSend: false }), ENROLLED, async () => false);
    check('lockSend off sends without asking', off === true);

    const sessionId = (await client.chatSession(chatId)).sessionId!;
    check(
      'the message that was allowed reached the PC',
      await until(async () => {
        const page = await client.messages(sessionId, { limit: 50 });
        return page.messages.some((m) => m.content.includes(allowedText));
      }),
    );
    check(
      'nothing from the cancelled attempt reached the PC',
      await until(async () => {
        const page = await client.messages(sessionId, { limit: 50 });
        return !page.messages.some((m) => m.content.includes(blockedText));
      }, 3_000),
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
