/**
 * Runs the agent's phone commands (MATE-A3): policy, the owner's confirmations, and the shape of every answer.
 * Pure — every device effect is a dependency, so the tests drive it with a fake phone.
 *
 * Rules (spec M2): the owner's switch can turn all of it off (`denied`, so the agent stops asking); a location or a
 * link needs a tap on THIS phone every single time; what needs the screen (a prompt, the system clock) is not
 * attempted while the app is in the background — the owner gets a notice and the agent `needs_foreground`.
 * Message text, URLs and positions are passed through, never logged.
 */
import { TOOL_SENSOR, ackFrame, done, fail, parsePhoneCmd, resultFrame, type PhoneCmd, type PhoneResult, type PhoneToolName } from './protocol';
import type { PromptAnswer, PromptSpec } from './prompts';

export type SpeakOutcome = { state: 'done' } | { state: 'failed' | 'unavailable' | 'timeout'; error?: string };
export type LocateOutcome =
  | { state: 'done'; latitude: number; longitude: number; accuracyM: number | null; atMs: number }
  | { state: 'denied' | 'failed' | 'unavailable' | 'timeout'; error?: string };

export interface PhoneToolDeps {
  /** The owner's master switch («Агент может пользоваться телефоном»). */
  enabled(): boolean;
  /** Is the app on screen (prompts, the system clock and a browser need it)? */
  appActive(): boolean;
  now(): number;
  /** What this build can do at all (native bits are missing in an older APK). */
  available(): ReadonlySet<PhoneToolName>;
  /** A system notification; false when none can be shown. */
  notify(key: string, title: string, text: string, urgent: boolean): boolean;
  prompt(spec: PromptSpec): Promise<PromptAnswer>;
  speak(text: string, language: string, ttlMs: number): Promise<SpeakOutcome>;
  setTimer(seconds: number, label: string): 'ok' | 'unavailable' | 'failed';
  setAlarm(hour: number, minute: number, label: string): 'ok' | 'unavailable' | 'failed';
  openCalendarEvent(title: string, startMs: number, endMs: number, location: string, description: string): 'ok' | 'unavailable' | 'failed';
  openUrl(url: string): Promise<boolean>;
  locate(ttlMs: number): Promise<LocateOutcome>;
  /**
   * The owner's sensor switch for a tool that has one (MATE-A4): `geo` and `calendar` are off until the owner turns them on
   * in the Mate panel, and off again on «Пауза». Fail closed: the saved flags not read yet is a refusal too.
   */
  sensorGate(id: 'geo' | 'calendar'): { allowed: boolean; reason: string };
}

export type Send = (frame: Record<string, unknown>) => boolean;

const SEEN_MAX = 200;

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

export class PhoneToolRunner {
  private seen: string[] = [];

  constructor(private readonly deps: PhoneToolDeps) {}

  /** Handle one command: ack at once, answer when done. Never throws; a command seen before is ignored. */
  async handle(cmd: PhoneCmd, send: Send): Promise<void> {
    if (this.seen.includes(cmd.id)) return;
    this.seen.push(cmd.id);
    if (this.seen.length > SEEN_MAX) this.seen.shift();
    send(ackFrame(cmd.id));
    let result: PhoneResult;
    try {
      result = await this.run(cmd);
    } catch {
      result = fail('failed', 'сбой на телефоне');
    }
    send(resultFrame(cmd.id, result));
  }

  private async run(cmd: PhoneCmd): Promise<PhoneResult> {
    const d = this.deps;
    if (!d.enabled()) return fail('denied', 'Владелец выключил команды агента для телефона.');
    if (!d.available().has(cmd.tool)) return fail('unavailable', 'Эта сборка приложения не умеет такую команду.');
    const sensor = TOOL_SENSOR[cmd.tool];
    if (sensor) {
      const g = d.sensorGate(sensor);
      if (!g.allowed) return fail('denied', g.reason);
    }
    const deadline = d.now() + cmd.ttlMs;
    const left = () => Math.max(1000, deadline - d.now());
    switch (cmd.tool) {
      case 'notify':
        return this.notify(cmd);
      case 'ask':
        return this.ask(cmd, left);
      case 'speak':
        return this.speak(cmd, left);
      case 'timer':
        return this.timer(cmd);
      case 'alarm':
        return this.alarm(cmd);
      case 'event':
        return this.event(cmd);
      case 'open_url':
        return this.openUrl(cmd, left);
      case 'location':
        return this.location(cmd, left);
    }
  }

  private notify(cmd: PhoneCmd): PhoneResult {
    const a = cmd.args;
    const shown = this.deps.notify(`phone-${cmd.id}`, str(a.title, 'Hermes'), str(a.text), a.urgent === true);
    return shown ? done({ shown: true }) : fail('unavailable', 'Уведомления на телефоне недоступны.');
  }

  /** The agent wanted a screen and the app is in the background: tell the owner, tell the agent. */
  private needsScreen(cmd: PhoneCmd, notice: string): PhoneResult {
    this.deps.notify(`phone-${cmd.id}`, 'Hermes', notice, false);
    return fail('needs_foreground', 'Приложение свёрнуто: владелец получил уведомление и может открыть его сам.');
  }

  private async ask(cmd: PhoneCmd, left: () => number): Promise<PhoneResult> {
    const d = this.deps;
    const a = cmd.args;
    const question = str(a.question);
    const options = Array.isArray(a.options) ? a.options.filter((o): o is string => typeof o === 'string') : [];
    if (!d.appActive()) return this.needsScreen(cmd, `Агент спрашивает: ${question}`);
    const timeoutS = typeof a.timeoutS === 'number' ? a.timeoutS : 120;
    const answer = await d.prompt({
      kind: 'ask', title: 'Hermes спрашивает', text: question, options, freeText: options.length === 0,
      ttlMs: Math.min(timeoutS * 1000, left()),
    });
    switch (answer.type) {
      case 'choice':
        return done({ choice: answer.value });
      case 'text':
        return done({ text: answer.value });
      case 'timeout':
        return fail('dismissed', 'Владелец не ответил вовремя.');
      default:
        return fail('dismissed', 'Владелец закрыл вопрос.');
    }
  }

  private async speak(cmd: PhoneCmd, left: () => number): Promise<PhoneResult> {
    const out = await this.deps.speak(str(cmd.args.text), str(cmd.args.language), left());
    if (out.state === 'done') return done({ spoken: true });
    return fail(out.state === 'timeout' ? 'failed' : out.state, out.error ? `озвучка: ${out.error}` : 'озвучка не удалась');
  }

  private timer(cmd: PhoneCmd): PhoneResult {
    const seconds = typeof cmd.args.seconds === 'number' ? Math.round(cmd.args.seconds) : 0;
    const label = str(cmd.args.label);
    if (seconds < 1 || seconds > 24 * 3600) return fail('failed', 'длина таймера вне 1 с…24 ч');
    if (!this.deps.appActive()) {
      return this.needsScreen(cmd, `Агент просит таймер на ${formatSeconds(seconds)}${label ? ` («${label}»)` : ''}. Откройте приложение — часы запускаются только с экрана.`);
    }
    switch (this.deps.setTimer(seconds, label)) {
      case 'ok':
        return done({ seconds, label });
      case 'unavailable':
        return fail('unavailable', 'На телефоне нет приложения «Часы», которое умеет таймеры.');
      default:
        return fail('failed', 'Не удалось запустить таймер.');
    }
  }

  private alarm(cmd: PhoneCmd): PhoneResult {
    const hour = typeof cmd.args.hour === 'number' ? Math.round(cmd.args.hour) : -1;
    const minute = typeof cmd.args.minute === 'number' ? Math.round(cmd.args.minute) : -1;
    const label = str(cmd.args.label);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return fail('failed', 'время будильника вне 00:00…23:59');
    const at = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    if (!this.deps.appActive()) {
      return this.needsScreen(cmd, `Агент просит будильник на ${at}${label ? ` («${label}»)` : ''}. Откройте приложение — часы запускаются только с экрана.`);
    }
    switch (this.deps.setAlarm(hour, minute, label)) {
      case 'ok':
        return done({ time: at, label });
      case 'unavailable':
        return fail('unavailable', 'На телефоне нет приложения «Часы», которое умеет будильники.');
      default:
        return fail('failed', 'Не удалось поставить будильник.');
    }
  }

  /** A calendar draft: the editor opens for the owner, who saves it (or not). No calendar permission is used. */
  private event(cmd: PhoneCmd): PhoneResult {
    const a = cmd.args;
    const title = str(a.title).trim();
    const startMs = typeof a.startMs === 'number' && Number.isFinite(a.startMs) ? Math.round(a.startMs) : 0;
    const endMs = typeof a.endMs === 'number' && Number.isFinite(a.endMs) ? Math.round(a.endMs) : 0;
    if (!title) return fail('failed', 'у события нет названия');
    if (startMs <= 0 || endMs <= startMs) return fail('failed', 'время события задано неверно');
    if (!this.deps.appActive()) return this.needsScreen(cmd, `Агент хочет добавить событие «${title}». Откройте приложение, чтобы проверить и сохранить его.`);
    switch (this.deps.openCalendarEvent(title, startMs, endMs, str(a.location), str(a.description))) {
      case 'ok':
        return done({ opened: true, note: 'the owner reviews and saves the event themselves' });
      case 'unavailable':
        return fail('unavailable', 'На телефоне нет календаря, который принимает события.');
      default:
        return fail('failed', 'Не удалось открыть календарь.');
    }
  }

  private async openUrl(cmd: PhoneCmd, left: () => number): Promise<PhoneResult> {
    const url = str(cmd.args.url);
    let host = '';
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
      host = u.host;
    } catch {
      return fail('failed', 'Открываются только http(s)-ссылки.');
    }
    if (!this.deps.appActive()) return this.needsScreen(cmd, `Агент хочет открыть ссылку (${host}). Откройте приложение, чтобы подтвердить.`);
    const answer = await this.deps.prompt({
      kind: 'confirm', title: 'Открыть ссылку?', text: `Агент хочет открыть на телефоне:\n${url}`,
      yes: 'Открыть', no: 'Не открывать', ttlMs: left(),
    });
    if (answer.type !== 'yes') return fail('denied', answer.type === 'timeout' ? 'Владелец не подтвердил вовремя.' : 'Владелец отказался открывать ссылку.');
    return (await this.deps.openUrl(url)) ? done({ opened: true }) : fail('failed', 'Телефон не смог открыть ссылку.');
  }

  private async location(cmd: PhoneCmd, left: () => number): Promise<PhoneResult> {
    const reason = str(cmd.args.reason);
    if (!this.deps.appActive()) return this.needsScreen(cmd, 'Агент просит ваше местоположение. Откройте приложение, чтобы подтвердить.');
    const answer = await this.deps.prompt({
      kind: 'confirm', title: 'Показать, где вы?',
      text: `Агент просит примерное местоположение телефона${reason ? `:\n«${reason}»` : '.'}\nОно уйдёт только на ваш ПК, один раз.`,
      yes: 'Разрешить', no: 'Отказать', ttlMs: Math.min(60_000, left()),
    });
    if (answer.type !== 'yes') return fail('denied', answer.type === 'timeout' ? 'Владелец не подтвердил вовремя.' : 'Владелец отказал в местоположении.');
    const fix = await this.deps.locate(Math.min(30_000, left()));
    if (fix.state === 'done') {
      return done({
        latitude: fix.latitude, longitude: fix.longitude, accuracy_m: fix.accuracyM,
        at: new Date(fix.atMs).toISOString(),
      });
    }
    if (fix.state === 'denied') return fail('denied', 'Android не дал доступ к местоположению.');
    if (fix.state === 'timeout') return fail('failed', 'Не удалось определить местоположение вовремя.');
    return fail(fix.state, fix.error === 'location_off' ? 'Геолокация на телефоне выключена.' : 'Местоположение недоступно.');
  }
}

export function formatSeconds(s: number): string {
  if (s % 3600 === 0) return `${s / 3600} ч`;
  if (s >= 3600) return `${Math.floor(s / 3600)} ч ${Math.round((s % 3600) / 60)} мин`;
  if (s % 60 === 0) return `${s / 60} мин`;
  if (s > 60) return `${Math.floor(s / 60)} мин ${s % 60} с`;
  return `${s} с`;
}

/**
 * A server frame → the runner. True when the frame was a `phone.cmd` (handled, or dropped as unreadable — an unknown
 * tool is not answered: the PC's own timeout says «unreachable», and a newer server never gets a wrong result).
 */
export function routePhoneEvent(runner: PhoneToolRunner, ev: unknown, send: Send): boolean {
  if (typeof ev !== 'object' || ev === null || (ev as { type?: unknown }).type !== 'phone.cmd') return false;
  const cmd = parsePhoneCmd(ev);
  if (cmd) void runner.handle(cmd, send);
  return true;
}
