/**
 * Pure helpers behind the Settings "Mate node" card and the in-app message cards (no React, no native).
 */
import { inQuietHours } from './configCache';
import type { LinkInfo, NotifyEvent } from './events';
import { LABEL_CAMERA_NEAR, indicatorView, type IndicatorInput } from './indicators';
import { isQuietHours, type StatusPayload } from './protocol';

export type NodeUiState = 'off' | 'connecting' | 'connected' | 'offline' | 'repair' | 'disabled' | 'incompatible';

/** connected / PC offline / re-pair — plus the in-between states. */
export function uiState(enabled: boolean, link: LinkInfo | null): NodeUiState {
  if (!enabled || !link || link.kind === 'stopped') return 'off';
  switch (link.kind) {
    case 'live':
      return 'connected';
    case 'offline':
      return 'offline';
    case 'repair':
      return 'repair';
    case 'disabled':
      return 'disabled';
    case 'incompatible':
      return 'incompatible';
    default:
      return 'connecting';
  }
}

export const STATE_LABEL: Record<NodeUiState, string> = {
  off: 'Off',
  connecting: 'Connecting…',
  connected: 'Connected',
  offline: 'PC offline',
  repair: 'Re-pair needed',
  disabled: 'Switched off on the PC',
  incompatible: 'Update the app',
};

export function stateHint(state: NodeUiState, link: LinkInfo | null): string | null {
  switch (state) {
    case 'repair':
      if (link?.reason === 'revoked') return 'This phone was disconnected on the PC. Pair it again.';
      if (link?.reason === 'no_token') return 'This phone is not paired with a PC.';
      return 'The PC no longer accepts this phone’s token. Pair it again.';
    case 'offline':
      return 'Nothing heard from the PC for two minutes. The face shows a calm idle until it answers.';
    case 'disabled':
      return 'nodes.<name>.enabled is false in the PC’s config.yaml.';
    case 'incompatible':
      return 'The PC speaks a newer node protocol than this app.';
    default:
      return null;
  }
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return 'just now';
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

/** One line: "78 % · charging · 33.4 °C · Wi-Fi · 12 s ago". */
export function statusSummary(p: StatusPayload, ageMs: number): string {
  const parts = [`${Math.round(p.battery.pct)} %`, p.battery.charging ? 'charging' : 'on battery'];
  if (p.battery.temp_c != null) parts.push(`${p.battery.temp_c} °C`);
  if (p.net?.type) parts.push(p.net.type === 'wifi' ? 'Wi-Fi' : p.net.type);
  if (p.device?.thermal_status && p.device.thermal_status !== 'none') parts.push(`thermal: ${p.device.thermal_status}`);
  parts.push(ago(ageMs));
  return parts.join(' · ');
}

// ── in-app cards ────────────────────────────────────────────────────────
export interface Toast {
  id: string;
  text: string;
  urgent: boolean;
  /** Local ms. */
  until: number;
}

export interface AskCard {
  questionId: string;
  text: string;
  options: string[];
  urgent: boolean;
  until: number;
}

export interface CardState {
  toasts: Toast[];
  asks: AskCard[];
}

export const EMPTY_CARDS: CardState = { toasts: [], asks: [] };
export const TOAST_MS = 8_000;
export const MAX_TOASTS = 3;
export const MAX_ASKS = 10;

export type CardAction = NotifyEvent | { type: 'dismiss_toast'; id: string } | { type: 'prune'; now: number } | { type: 'reset' };

export function reduceCards(state: CardState, a: CardAction, now: number): CardState {
  switch (a.type) {
    case 'tell': {
      // A toast fades by itself (TOAST_MS) or at the message's own expiry, whichever is first.
      const until = Math.min(now + TOAST_MS, a.localExpiresMs);
      if (until <= now) return state;
      const toasts = [...state.toasts.filter((t) => t.id !== a.id), { id: a.id, text: a.text, urgent: a.urgent, until }];
      return { ...state, toasts: toasts.slice(-MAX_TOASTS) };
    }
    case 'ask': {
      if (a.localExpiresMs <= now) return state;
      const card: AskCard = { questionId: a.questionId, text: a.text, options: a.options, urgent: a.urgent, until: a.localExpiresMs };
      // The same question again (re-sent on reconnect) updates its card in place.
      const i = state.asks.findIndex((c) => c.questionId === a.questionId);
      const asks = i >= 0 ? state.asks.map((c, j) => (j === i ? card : c)) : [...state.asks, card];
      return { ...state, asks: asks.slice(-MAX_ASKS) };
    }
    case 'ask_close':
      return state.asks.some((c) => c.questionId === a.questionId) ? { ...state, asks: state.asks.filter((c) => c.questionId !== a.questionId) } : state;
    case 'dismiss_toast':
      return { ...state, toasts: state.toasts.filter((t) => t.id !== a.id) };
    case 'prune': {
      const toasts = state.toasts.filter((t) => t.until > a.now);
      const asks = state.asks.filter((c) => c.until > a.now);
      return toasts.length === state.toasts.length && asks.length === state.asks.length ? state : { toasts, asks };
    }
    case 'reset':
      return EMPTY_CARDS;
    default:
      return state;
  }
}

/** The notification key for a message: asks are keyed by question (a re-send replaces the card), tells by frame id. */
export const notifyKey = (e: { type: 'tell'; id: string } | { type: 'ask'; questionId: string }): string => (e.type === 'ask' ? e.questionId : e.id);

/** Title of a card/notification: urgency is the only styling Mate asks for. */
export const cardTitle = (urgent: boolean): string => (urgent ? 'Mate — urgent' : 'Mate');

// ── Mate control panel («пульт»): the tile on Home and MateScreen ──────────────────────────────────────────────────
//
// One truth: `NodeProvider` (switch, link) + `liveIndicators` (what the microphone, camera and speaker are doing).
// Everything below is a pure function of those facts, so the tile and the panel can never disagree.

/** «Пауза на 1 ч»: the node channel (and with it the microphone, the camera and the speaker) is released for this long. */
export const PAUSE_MS = 60 * 60_000;
/** «Тихо на 8 ч»: a local quiet window on top of the PC's `quiet_hours`. */
export const LOCAL_QUIET_MS = 8 * 60 * 60_000;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Local wall-clock time, `HH:MM`. */
export const clockLabel = (ms: number): string => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

/** A saved "until" that has not passed yet, else null (a stale or garbled value is no pause). */
export function activeUntil(untilMs: number | null | undefined, nowMs: number): number | null {
  return typeof untilMs === 'number' && Number.isFinite(untilMs) && untilMs > nowMs ? untilMs : null;
}

export type MateKind = 'speaking' | 'seeing' | 'listening' | 'quiet' | 'idle' | 'connecting' | 'offline' | 'off' | 'paused' | 'attention';

export interface MateStatus {
  kind: MateKind;
  /** One line, Russian: «Слушаю» · «Вижу тебя» · «Говорю» · «Офлайн» · «Выключен» · «Пауза до 14:05». */
  line: string;
}

export interface MateStatusInput {
  /** `uiState(enabled, link)`. */
  state: NodeUiState;
  /** Pause end (this phone's clock), or null. */
  pausedUntilMs: number | null;
  nowMs: number;
  /** Quiet hours are on now (the PC's window or the local one). */
  quiet: boolean;
  /** The facts of the indicator strip (`liveIndicators.snapshot()`), `replying` included. */
  input: IndicatorInput;
  /** The expression the PC has on the face. */
  expression: string;
}

/** What Mate is doing, in one word and one line. Paused and off win over everything; then the link; then the senses. */
export function mateStatus(i: MateStatusInput): MateStatus {
  const paused = activeUntil(i.pausedUntilMs, i.nowMs);
  if (paused !== null) return { kind: 'paused', line: `Пауза до ${clockLabel(paused)}` };
  switch (i.state) {
    case 'off':
      return { kind: 'off', line: 'Выключен' };
    case 'connecting':
      return { kind: 'connecting', line: 'Подключаюсь…' };
    case 'offline':
      return { kind: 'offline', line: 'Офлайн' };
    case 'repair':
      return { kind: 'attention', line: 'Нужна повторная привязка' };
    case 'disabled':
      return { kind: 'attention', line: 'Выключен на ПК' };
    case 'incompatible':
      return { kind: 'attention', line: 'Обновите приложение' };
    default:
      break;
  }
  const v = indicatorView({ ...i.input, expression: i.expression });
  if (i.expression === 'speaking' || i.input.replying) return { kind: 'speaking', line: 'Говорю' };
  if (v.caption === LABEL_CAMERA_NEAR) return { kind: 'seeing', line: 'Вижу тебя' };
  if (v.mic === 'dim' || v.mic === 'bright') return { kind: 'listening', line: 'Слушаю' };
  if (i.quiet) return { kind: 'quiet', line: 'Тихие часы' };
  return { kind: 'idle', line: 'На связи' };
}

export type SensorTone = 'on' | 'idle' | 'off' | 'warn' | 'absent';
export interface SensorRow {
  /** Stable id: `mic` | `camera` | `speaker` | `link` (MATE-A4 adds its own: `motion`, `light`, …). */
  id: string;
  label: string;
  tone: SensorTone;
  /** What it is doing, short, Russian. */
  value: string;
}

export interface SensorRowsInput {
  state: NodeUiState;
  pausedUntilMs: number | null;
  nowMs: number;
  quiet: boolean;
  input: IndicatorInput;
  /** This build has the native speaker. */
  speakerPresent: boolean;
  /** Round trip of the link, ms. */
  rttMs: number | null;
}

/** The sensors list of the panel: a live indicator per sensor. A sensor that is off says so; nothing is hidden. */
export function sensorRows(i: SensorRowsInput): SensorRow[] {
  const paused = activeUntil(i.pausedUntilMs, i.nowMs) !== null;
  const running = !paused && i.state !== 'off';
  const stopped = (id: string, label: string): SensorRow => ({ id, label, tone: 'off', value: paused ? 'пауза' : 'выключен' });
  const absent = (id: string, label: string): SensorRow => ({ id, label, tone: 'absent', value: 'нет в этой сборке' });
  const rows: SensorRow[] = [];

  // microphone
  if (!running) rows.push(stopped('mic', 'Микрофон'));
  else if (!i.input.mic.present) rows.push(absent('mic', 'Микрофон'));
  else {
    const m = i.input.mic;
    let tone: SensorTone = 'off';
    let value = 'выключен';
    if (m.state === 'listening') [tone, value] = m.gate ? ['on', 'слышу'] : ['idle', 'слушает'];
    else if (m.state === 'starting') [tone, value] = ['idle', 'запускается'];
    else if (m.state === 'blocked') [tone, value] = ['warn', 'недоступен'];
    else if (m.state === 'yielded') value = 'уступил диктовке';
    else if (m.why === 'quiet_hours' || i.quiet) value = 'тихие часы';
    else if (m.why === 'consent') value = 'нет согласия';
    else if (m.why === 'silent') value = 'ПК не слушает';
    rows.push({ id: 'mic', label: 'Микрофон', tone, value });
  }

  // camera (presence: labels only, frames never leave the phone)
  if (!running) rows.push(stopped('camera', 'Камера'));
  else if (!i.input.camera.present) rows.push(absent('camera', 'Камера'));
  else {
    const c = i.input.camera;
    let r: Pick<SensorRow, 'tone' | 'value'>;
    if (c.pause === 'blocked') r = { tone: 'warn', value: 'недоступна' };
    else if (c.pause === 'thermal') r = { tone: 'warn', value: 'пауза: телефон горячий' };
    else if (c.pause === 'quiet_hours') r = { tone: 'off', value: 'тихие часы' };
    else if (c.pause === 'off') r = { tone: 'off', value: 'выключена' };
    else if (c.burst) r = { tone: 'on', value: 'смотрит' };
    else if (c.result === 'near') r = { tone: 'idle', value: 'ты рядом' };
    else if (c.result === 'none') r = { tone: 'idle', value: 'никого рядом' };
    else r = { tone: 'idle', value: 'ждёт' };
    rows.push({ id: 'camera', label: 'Камера', ...r });
  }

  // speaker
  if (!running) rows.push(stopped('speaker', 'Динамик'));
  else if (!i.speakerPresent) rows.push(absent('speaker', 'Динамик'));
  else rows.push({ id: 'speaker', label: 'Динамик', tone: i.input.replying ? 'on' : 'idle', value: i.input.replying ? 'говорит' : 'готов' });

  // link to the PC
  if (paused) rows.push({ id: 'link', label: 'Связь с ПК', tone: 'off', value: 'пауза' });
  else {
    const rtt = i.rttMs != null ? ` · ${Math.round(i.rttMs)} мс` : '';
    const link: Record<NodeUiState, Pick<SensorRow, 'tone' | 'value'>> = {
      off: { tone: 'off', value: 'выключена' },
      connecting: { tone: 'idle', value: 'подключается…' },
      connected: { tone: 'on', value: `на связи${rtt}` },
      offline: { tone: 'warn', value: 'ПК не отвечает' },
      repair: { tone: 'warn', value: 'нужна привязка' },
      disabled: { tone: 'warn', value: 'выключена на ПК' },
      incompatible: { tone: 'warn', value: 'обновите приложение' },
    };
    rows.push({ id: 'link', label: 'Связь с ПК', ...link[i.state] });
  }
  return rows;
}

const minuteOfDay = (ms: number): number => {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
};

/** Minutes left of the quiet window `HH:MM-HH:MM` at `minutes` past midnight (0 when it is not quiet then). */
function quietLeftMin(quiet: string, minutes: number): number {
  if (!inQuietHours(quiet, minutes)) return 0;
  const end = Number(quiet.slice(6, 8)) * 60 + Number(quiet.slice(9, 11));
  return (end - minutes + 1440) % 1440;
}

/**
 * The node config with the owner's local quiet window laid over the PC's `quiet_hours`: from this minute to `untilMs`
 * (rounded up to a minute, always under 24 h). The PC's own window is kept when it already lasts longer. Pure; the
 * microphone and the camera read their schedule from this on every tick, so the window ends by itself.
 */
export function withLocalQuiet<T extends { quiet_hours: string }>(cfg: T, untilMs: number | null | undefined, nowMs: number): T {
  const until = activeUntil(untilMs, nowMs);
  if (until === null) return cfg;
  const wantMin = Math.min(1439, Math.ceil((until - nowMs) / 60_000));
  const start = minuteOfDay(nowMs);
  if (quietLeftMin(cfg.quiet_hours, start) >= wantMin) return cfg;
  const hhmm = (m: number): string => `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
  return { ...cfg, quiet_hours: `${hhmm(start)}-${hhmm((start + wantMin) % 1440)}` };
}

/** Quiet hours are on at `nowMs`: the PC's window or the local one. */
export function quietNow(pcWindow: string, localUntilMs: number | null | undefined, nowMs: number): boolean {
  return inQuietHours(withLocalQuiet({ quiet_hours: pcWindow }, localUntilMs, nowMs).quiet_hours, minuteOfDay(nowMs));
}

/** The «Тихие часы» row's text: the local window if on, else the PC's schedule and whether it is on now. */
export function quietLine(pcWindow: string, localUntilMs: number | null | undefined, nowMs: number): string {
  const local = activeUntil(localUntilMs, nowMs);
  if (local !== null) return `Тихо до ${clockLabel(local)}`;
  if (!isQuietHours(pcWindow) || pcWindow.slice(0, 5) === pcWindow.slice(6)) return 'Расписание ПК не задано';
  const win = `${pcWindow.slice(0, 5)}–${pcWindow.slice(6)}`;
  return inQuietHours(pcWindow, minuteOfDay(nowMs)) ? `Сейчас тихие часы (${win})` : `По расписанию ПК: ${win}`;
}
