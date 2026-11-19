/**
 * Home-screen widget model — pure; the widget renders while no React runs, so the same wording
 * lives natively (`modules/hermes-widget/.../WidgetText.kt` + `res/values/strings.xml`).
 * `status.test.ts` pins this file, that XML and the Kotlin that reads it to each other, so a
 * renamed line fails a unit test instead of only looking wrong on a launcher.
 *
 * The widget answers one question at a glance — is the PC busy with me — and offers the two things
 * that are worth a tap from the home screen (new chat, dictation); the app itself is one tap away.
 */
import type { MirrorState } from '../bridge/mirror';

export interface WidgetState {
  /** Sessions the PC holds a turn for right now (its own status snapshot). */
  working: number;
  /** Epoch ms of the last activity seen on the PC; 0 when nothing was seen yet. */
  lastAt: number;
  /** Is the bridge socket up right now. */
  connected: boolean;
  /** Has a status snapshot arrived for this connection — without it the count is unknown. */
  known: boolean;
  /** The PC in use, shown as the widget's small header. */
  pcName: string;
}

export const WIDGET_IDLE = 'Все сессии свободны';
export const WIDGET_OFFLINE = 'Нет связи с ПК';
export const WIDGET_SYNCING = 'Подключаемся к ПК…';
export const WIDGET_NO_ACTIVITY = 'активности ещё не было';
export const WIDGET_JUST_NOW = 'только что';

/** Russian plural category — the same rule Android's plurals use for this locale. */
export function pluralForm(n: number): 'one' | 'few' | 'many' {
  const abs = Math.abs(n);
  const mod10 = abs % 10;
  const mod100 = abs % 100;
  if (mod10 === 1 && mod100 !== 11) return 'one';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'few';
  return 'many';
}

/** «3 сессии работают» / «1 сессия работает»; zero is not a count, it is the idle line. */
export function workingLine(n: number): string {
  if (n <= 0) return WIDGET_IDLE;
  const form = pluralForm(n);
  if (form === 'one') return `${n} сессия работает`;
  if (form === 'few') return `${n} сессии работают`;
  return `${n} сессий работают`;
}

/** «только что» / «5 мин назад» / «2 ч назад» / «3 дн назад». */
export function agoLine(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return WIDGET_JUST_NOW;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} мин назад`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} ч назад`;
  return `${Math.floor(h / 24)} дн назад`;
}

export function activityLine(lastAt: number, now = Date.now()): string {
  if (!(lastAt > 0)) return WIDGET_NO_ACTIVITY;
  return `последняя активность · ${agoLine(now - lastAt)}`;
}

/**
 * Offline outranks everything: a count from a socket that is down would be a guess. Right after a
 * reconnect the snapshot has not arrived yet, so the widget says it is connecting rather than
 * claiming «все сессии свободны».
 */
export function widgetLines(st: WidgetState, now = Date.now()): { title: string; subtitle: string } {
  const title = !st.connected ? WIDGET_OFFLINE : !st.known ? WIDGET_SYNCING : workingLine(st.working);
  return { title, subtitle: activityLine(st.lastAt, now) };
}

/**
 * The app's own view of the same picture, while it is open: the mirror holds the snapshot the
 * background service sees (both read the PC's `status.snapshot`), so the widget follows whichever
 * one is alive. `lastAt` is the newest `updatedAt` the session list carries.
 */
export function stateFromMirror(st: MirrorState, connected: boolean, pcName: string): WidgetState {
  let lastAt = 0;
  for (const s of st.sessions) {
    const t = s.updatedAt ? Date.parse(s.updatedAt) : NaN;
    if (Number.isFinite(t) && t > lastAt) lastAt = t;
  }
  return { working: Object.keys(st.working).length, lastAt, connected, known: connected, pcName };
}
