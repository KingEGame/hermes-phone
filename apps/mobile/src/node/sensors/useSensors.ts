/**
 * React side of the sensor store (MATE-A4): the owner's flags, the indicators and the pause, re-rendered when any of them
 * changes. A thin hook; every decision is in `gate.ts`, `rows.ts` and `controller.ts`.
 */
import { useEffect, useState } from 'react';
import type { SensorViews } from './controller';
import type { SensorConsent } from './gate';
import { liveSensors } from './live';

export interface SensorsState {
  /** null until the saved flags are read. */
  consent: SensorConsent | null;
  views: SensorViews;
  pausedUntil: number | null;
}

const read = (): SensorsState => ({ consent: liveSensors.getConsent(), views: liveSensors.getViews(), pausedUntil: liveSensors.getPausedUntil() });

export function useSensors(): SensorsState {
  const [state, setState] = useState<SensorsState>(read);
  useEffect(() => {
    setState(read());
    return liveSensors.subscribe(() => setState(read()));
  }, []);
  return state;
}
