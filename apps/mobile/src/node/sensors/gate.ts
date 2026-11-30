/**
 * The owner's consent per phone sensor (MATE-A4) and the one function that decides whether a sensor may run. Pure: no
 * React, no native, no storage. Spec: docs/superpowers/specs/2026-11-29-phone-mate-in-app-design.md, «M2 / MATE-A4».
 *
 * Fail closed, everywhere:
 *  - a flag is ON only when the stored value is exactly '1'; absent, '0', garbled = off;
 *  - until the saved flags are READ (`consent === null`) nothing runs and nothing is allowed;
 *  - «Пауза» turns every sensor off at once; quiet hours stop the four that listen on their own.
 * What leaves the phone for the PC is a separate, stricter question: `mayReportToPc`.
 */

export const SENSOR_IDS = ['motion', 'light', 'geo', 'notifications', 'calendar', 'usage'] as const;
export type SensorId = (typeof SENSOR_IDS)[number];

/** The phone's own consent per sensor. `null` = never asked (= off). */
export type SensorConsent = Record<SensorId, boolean | null>;
export const NO_SENSOR_CONSENT: SensorConsent = { motion: null, light: null, geo: null, notifications: null, calendar: null, usage: null };

export const SENSOR_CONSENT_KEY: Record<SensorId, string> = {
  motion: 'node_consent_motion',
  light: 'node_consent_light',
  geo: 'node_consent_geo',
  notifications: 'node_consent_notifications',
  calendar: 'node_consent_calendar',
  usage: 'node_consent_usage',
};

/** The sensors that listen on their own and feed the PC; geo and calendar act only when the agent asks. */
export type PassiveSensorId = 'motion' | 'light' | 'notifications' | 'usage';
export const PASSIVE_SENSORS: readonly PassiveSensorId[] = ['motion', 'light', 'notifications', 'usage'];
export const isPassive = (id: SensorId): id is PassiveSensorId => (PASSIVE_SENSORS as readonly SensorId[]).includes(id);
/** The ones whose data goes to the PC as `fact.sensor.node`. (motion and light also work for the phone alone.) */
export const PC_SENSORS: readonly SensorId[] = ['motion', 'light', 'notifications', 'usage'];

export const SENSOR_LABEL: Record<SensorId, string> = {
  motion: 'Движение',
  light: 'Свет',
  geo: 'Геолокация',
  notifications: 'Уведомления',
  calendar: 'Календарь и будильники',
  usage: 'Использование телефона',
};

/** What each switch says in the panel: what it does, and what goes to the PC. Russian, the owner's words. */
export const SENSOR_WHY: Record<SensorId, string> = {
  motion: 'Акселерометр: понять, что телефон взяли в руки — экран просыпается. На ПК уходит только метка «лежит / в руках / движется».',
  light: 'Датчик света: лицо темнее в тёмной комнате. На ПК уходит только «темно / сумерки / светло» и число люкс.',
  geo: 'Грубое местоположение — только когда агент просит, и только после вашего тапа на каждый запрос. Само ничего не следит.',
  notifications: 'Считает уведомления других приложений. На ПК уходят только название приложения и число; тексты и заголовки не читаются.',
  calendar: 'Агент может поставить таймер, будильник или открыть вам черновик события. Календарь телефона не читается.',
  usage: 'Сколько экран был включён, сколько раз вы переключались между приложениями. Названий приложений нет.',
};

/** A stored string → the flag: '1' yes, '0' no, anything else (absent, garbled) never asked. */
export const parseSensorConsent = (raw: string | null | undefined): boolean | null => (raw === '1' ? true : raw === '0' ? false : null);
export const serializeSensorConsent = (v: boolean): string => (v ? '1' : '0');

export type GateWhy = 'ok' | 'unread' | 'paused' | 'consent' | 'quiet';

export interface GateInput {
  /** The saved flags, or null while they have not been read yet. */
  consent: SensorConsent | null;
  /** End of «Пауза», this phone's clock, or null. */
  pausedUntilMs: number | null;
  nowMs: number;
  /** Quiet hours are on now (the PC's window or the local one). */
  quiet: boolean;
}

export interface GateResult {
  allowed: boolean;
  why: GateWhy;
}

const paused = (until: number | null, now: number): boolean => typeof until === 'number' && Number.isFinite(until) && until > now;

/** May this sensor run (or answer the agent) right now? Unread first, then the pause, then the owner's flag, then quiet hours. */
export function sensorGate(id: SensorId, i: GateInput): GateResult {
  if (i.consent === null) return { allowed: false, why: 'unread' };
  if (paused(i.pausedUntilMs, i.nowMs)) return { allowed: false, why: 'paused' };
  if (i.consent[id] !== true) return { allowed: false, why: 'consent' };
  if (i.quiet && isPassive(id)) return { allowed: false, why: 'quiet' };
  return { allowed: true, why: 'ok' };
}

export interface ReportInput {
  /** `config.consent.sensors` the PC pushed (Mate §5): the owner's consent on the PC. */
  pcConsent: boolean;
  /** The node link is live and the handshake is done. */
  linkLive: boolean;
  /** `gw.hello.features.sensors` (0 when the gateway does not list it). */
  featureLevel: number;
}

/** May what this sensor sees leave the phone for the PC? Needs the phone's own gate AND the PC's consent AND a gateway that listens. */
export function mayReportToPc(id: SensorId, gate: GateResult, r: ReportInput): boolean {
  return gate.allowed && PC_SENSORS.includes(id) && r.pcConsent === true && r.linkLive && r.featureLevel >= 1;
}

/** Why a refusal, in words (the agent hears it in a tool result, the owner in the panel). */
export function gateWhyText(id: SensorId, why: GateWhy): string {
  switch (why) {
    case 'ok':
      return '';
    case 'unread':
      return 'Приложение ещё не прочитало настройки датчиков.';
    case 'paused':
      return 'Mate на паузе: датчики и команды телефона выключены.';
    case 'quiet':
      return 'Тихие часы.';
    default:
      return `Владелец не разрешил «${SENSOR_LABEL[id]}» (Mate → Датчики).`;
  }
}
