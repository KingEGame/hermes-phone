/**
 * The Mate panel's rows for the MATE-A4 sensors (pure): one indicator per sensor, always shown, an off one says so.
 * They are laid between the speaker and the link row of `sensorRows` (view.ts), so the panel's list stays one list.
 */
import type { SensorRow, SensorTone } from '../view';
import type { SensorViews, SensorView } from './controller';
import { SENSOR_LABEL, SENSOR_IDS, sensorGate, type SensorConsent, type SensorId } from './gate';
import { LIGHT_TEXT, type LightBucket } from './light';
import { MOTION_TEXT, type MotionState } from './motion';

export interface ExtraRowsInput {
  consent: SensorConsent | null;
  pausedUntilMs: number | null;
  nowMs: number;
  views: SensorViews;
  /** Which parts this APK has (an older one has none of the native pieces). */
  present: Record<SensorId, boolean>;
}

/** «1 уведомление», «3 уведомления», «5 уведомлений». */
export function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return `${n} ${one}`;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return `${n} ${few}`;
  return `${n} ${many}`;
}

function liveValue(id: SensorId, v: SensorView): string {
  const base = ((): string => {
    switch (id) {
      case 'motion':
        return v.detail ? (MOTION_TEXT[v.detail as MotionState] ?? 'считывает') : 'считывает';
      case 'light':
        return v.detail ? (LIGHT_TEXT[v.detail as LightBucket] ?? 'считывает') : 'считывает';
      case 'notifications':
        return v.detail !== null ? plural(Number(v.detail), 'уведомление', 'уведомления', 'уведомлений') : 'считает';
      case 'usage':
        return v.detail !== null ? plural(Number(v.detail), 'переключение', 'переключения', 'переключений') + ' за час' : 'считает';
      default:
        return 'работает';
    }
  })();
  return v.reporting ? `${base} · на ПК` : base;
}

const STATE_ROW: Record<string, { tone: SensorTone; value: string }> = {
  off: { tone: 'off', value: 'выключен' },
  paused: { tone: 'off', value: 'пауза' },
  quiet: { tone: 'off', value: 'тихие часы' },
  unread: { tone: 'off', value: 'ждёт настроек' },
  permission: { tone: 'warn', value: 'нужно разрешение Android' },
  blocked: { tone: 'warn', value: 'недоступен' },
  unavailable: { tone: 'absent', value: 'нет в этой сборке' },
};

export function extraSensorRows(i: ExtraRowsInput): SensorRow[] {
  return SENSOR_IDS.map((id): SensorRow => {
    const label = SENSOR_LABEL[id];
    if (!i.present[id]) return { id, label, ...STATE_ROW.unavailable! };
    const gate = sensorGate(id, { consent: i.consent, pausedUntilMs: i.pausedUntilMs, nowMs: i.nowMs, quiet: false });
    // The two that act only when the agent asks have no live reading: «по запросу» / «готов» while they may.
    if (id === 'geo' || id === 'calendar') {
      if (!gate.allowed) return { id, label, ...(STATE_ROW[gate.why === 'consent' ? 'off' : gate.why] ?? STATE_ROW.off!) };
      return { id, label, tone: 'idle', value: id === 'geo' ? 'по запросу, с вашим тапом' : 'готов' };
    }
    const v = i.views[id];
    // The controller's view knows quiet hours and the system's access; the gate here only covers the moments before it ticks.
    if (!gate.allowed && gate.why !== 'quiet') return { id, label, ...(STATE_ROW[gate.why === 'consent' ? 'off' : gate.why] ?? STATE_ROW.off!) };
    if (v.state === 'on') return { id, label, tone: 'on', value: liveValue(id, v) };
    if (v.state === 'idle') return { id, label, tone: 'idle', value: id === 'motion' || id === 'light' ? 'ждёт экран' : 'ждёт ПК' };
    return { id, label, ...(STATE_ROW[v.state] ?? STATE_ROW.off!) };
  });
}

/** `sensorRows`' list with the sensors laid before the link row (which stays last). */
export function withExtraRows(rows: SensorRow[], extra: SensorRow[]): SensorRow[] {
  const at = rows.findIndex((r) => r.id === 'link');
  return at < 0 ? [...rows, ...extra] : [...rows.slice(0, at), ...extra, ...rows.slice(at)];
}
