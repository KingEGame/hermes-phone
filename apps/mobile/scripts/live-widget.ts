/**
 * Live check for the home-screen widget's data path, no APK needed: one real bridge server, the
 * app's own client/socket/mirror, and the real `status.snapshot` / `session.updated` frames.
 *
 * The widget renders natively from `WidgetStore`, but what it renders is exactly `widgetLines()`
 * over the state the app and the service compute — this script drives both: two turns are blocked
 * on genuine clarify cards at the same time (two leases on the PC), so the tile must read
 * «2 сессии работают», then age back to «1 сессия работает» and «Все сессии свободны» as the cards
 * are answered. It also pins the two states the tile must never lie about: no socket → «Нет связи
 * с ПК» (with the last activity still visible), and no snapshot yet → «Подключаемся к ПК…».
 * Driven by scripts/live-widget.sh.
 */
import { BridgeClient, newClientMessageId } from '../src/bridge/client';
import { BridgeSocket } from '../src/bridge/socket';
import { applyEvent, approvalsFor, emptyMirror, setSessions, type MirrorState } from '../src/bridge/mirror';
import type { ApprovalRequest, WsServerEvent } from '../src/bridge/types';
import {
  WIDGET_IDLE,
  WIDGET_OFFLINE,
  WIDGET_SYNCING,
  stateFromMirror,
  widgetLines,
  workingLine,
} from '../src/widget/status';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-widget.ts <baseUrl> <pairId> <code>');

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
  const boot = new BridgeClient({ baseUrl: baseUrl! });
  await boot.health();
  const paired = await boot.pairComplete({
    code,
    pairId: pairId!,
    deviceName: 'live-widget-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const client = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });

  // Wired exactly like BridgeProvider: every frame goes through the pure reducer, and the widget
  // state is recomputed from the mirror the same way the app pushes it.
  let mirror: MirrorState = emptyMirror;
  const seen = new Set<string>();
  const sock = new BridgeSocket({
    baseUrl: baseUrl!,
    token: paired.deviceToken,
    getSince: () => mirror.cursor,
    onEvent: (ev: WsServerEvent) => {
      seen.add(ev.type);
      mirror = applyEvent(mirror, ev);
    },
    backoffMinMs: 200,
  });
  sock.start();
  try {
    check('socket opens and the PC greets', await until(() => sock.getState() === 'open' && seen.has('server.hello'), 8000));
    check('the PC sends its working snapshot on connect', await until(() => seen.has('status.snapshot'), 5000));
    mirror = setSessions(mirror, (await client.sessions({ limit: 50 })).items);

    // The widget header is the PC name the app has stored for this hub; the live check uses the
    // hub's own name so a drifted header would be visible, not hidden behind a constant.
    const pcName = paired.hub.displayName || 'PC';
    const now = (): number => Date.now();
    const state = () => stateFromMirror(mirror, true, pcName);
    const lines = () => widgetLines(state(), now());

    // A blocked turn (the e2e agent stops on a real clarify card, and the gateway holds a lease).
    const startBlockedTurn = async (tag: string): Promise<{ chatId: string; card: () => ApprovalRequest | null }> => {
      const { chatId } = await client.newChat();
      await client.send(chatId, `[e2e-card] live widget ${tag} ${Date.now()}`, newClientMessageId());
      return { chatId, card: () => approvalsFor(mirror, chatId)[0] ?? null };
    };

    const first = await startBlockedTurn('one');
    check('the first turn blocks on a real card', await until(() => first.card() != null, 12_000, 300));
    mirror = setSessions(mirror, (await client.sessions({ limit: 50 })).items);
    check(
      'one running turn reads «1 сессия работает»',
      await until(() => state().working === 1 && lines().title === '1 сессия работает', 8000),
      `${state().working} · ${lines().title}`,
    );
    check('the title is the plural line, not a hand-written string', lines().title === workingLine(state().working), lines().title);
    check(
      'the last activity is there, not «нет активности»',
      lines().subtitle.startsWith('последняя активность ·'),
      lines().subtitle,
    );

    const second = await startBlockedTurn('two');
    check('the second turn blocks too', await until(() => second.card() != null, 12_000, 300));
    check(
      'two parallel turns read «2 сессии работают»',
      await until(() => state().working === 2 && lines().title === '2 сессии работают', 8000),
      `${state().working} · ${lines().title}`,
    );

    // What the tile shows when there is no socket at all — the case the service hits on a dead
    // network, a reboot, or a revoked token.
    const offline = widgetLines({ ...state(), connected: false }, now());
    check('no socket → «Нет связи с ПК»', offline.title === WIDGET_OFFLINE, offline.title);
    check('the offline tile still carries the last activity', offline.subtitle === lines().subtitle, offline.subtitle);
    const syncing = widgetLines({ ...state(), known: false }, now());
    check('connected but no snapshot yet → «Подключаемся к ПК…»', syncing.title === WIDGET_SYNCING, syncing.title);

    // Answer both cards the way a tap does; each turn ends and the PC drops its lease.
    for (const [i, turn] of [first, second].entries()) {
      const card = turn.card();
      await client.resolveApproval(card!.id, card!.actions[0]?.choice ?? 'Yes');
      check(
        `card ${i + 1} answered → the tile counts one turn less`,
        await until(() => approvalsFor(mirror, turn.chatId).length === 0, 6000),
        `${state().working} working`,
      );
    }
    check(
      'when nothing runs the tile says «Все сессии свободны»',
      await until(() => state().working === 0 && lines().title === WIDGET_IDLE, 20_000, 300),
      `${state().working} · ${lines().title}`,
    );
    // The count came from the two sessions that really ran on the PC, not from a local guess.
    mirror = setSessions(mirror, (await client.sessions({ limit: 50 })).items);
    const ran = [first, second].map((t) => mirror.sessions.find((s) => s.chatId === t.chatId) ?? null);
    check(
      'both turns are real sessions on the PC',
      ran.every((s) => s != null && s.messageCount > 0),
      ran.map((s) => s?.id ?? 'missing').join(', '),
    );
    check(
      'the tile still knows when the PC last did something',
      lines().subtitle.startsWith('последняя активность ·'),
      lines().subtitle,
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
