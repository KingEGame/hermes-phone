/**
 * The live state of Mate for the screens that show it (the tile on Home, the control panel `MateScreen`): the status
 * line and the sensor rows, recomputed once a second while the screen is in front. Everything it reads is already
 * there — `NodeProvider` (switch, link, pause, local quiet window), `liveIndicators` (mic, camera, speaker) and the
 * node config the channel holds (`liveDesk`); the decisions are the pure functions in `view.ts`.
 */
import { useEffect, useState } from 'react';
import { useIsFocused } from '@react-navigation/native';
import { liveDesk } from '../desk/liveDesk';
import { liveFace } from '../face/liveFace';
import { liveIndicators } from './liveIndicators';
import { useNode } from './NodeProvider';
import { sensorsPresent } from './sensors/device';
import { extraSensorRows, withExtraRows } from './sensors/rows';
import { useSensors } from './sensors/useSensors';
import { mateStatus, quietNow, sensorRows, type MateStatus, type SensorRow } from './view';

export const MATE_LIVE_TICK_MS = 1000;

export interface MateLive {
  status: MateStatus;
  sensors: SensorRow[];
  /** Quiet hours are on now (the PC's window or the local one). */
  quiet: boolean;
  /** The PC's quiet window as it sent it (`HH:MM-HH:MM`), '' when none. */
  pcQuietWindow: string;
  nowMs: number;
}

export function useMateLive(): MateLive {
  const node = useNode();
  const sensorState = useSensors();
  const focused = useIsFocused();
  const [nowMs, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!focused) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), MATE_LIVE_TICK_MS);
    return () => clearInterval(t);
  }, [focused]);

  const pcQuietWindow = liveDesk.getConfig().quiet_hours;
  const quiet = quietNow(pcQuietWindow, node.quietUntil, nowMs);
  const base = { state: node.state, pausedUntilMs: node.pausedUntil, nowMs, quiet, input: liveIndicators.snapshot() };
  return {
    status: mateStatus({ ...base, expression: liveFace().expression }),
    sensors: withExtraRows(
      sensorRows({ ...base, speakerPresent: node.hasSpeaker, rttMs: node.link?.rttMs ?? null }),
      // The MATE-A4 sensors, one row each: the owner's flag, the pause (the node's own pause time) and what the controller sees.
      extraSensorRows({ consent: sensorState.consent, pausedUntilMs: node.pausedUntil, nowMs, views: sensorState.views, present: sensorsPresent }),
    ),
    quiet,
    pcQuietWindow,
    nowMs,
  };
}
