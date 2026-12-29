/**
 * The device binding of the MATE-A4 sensors: `SensorsNative` over the `HermesBackground` module. Kept thin and
 * not unit-tested (it is native); every decision is in `controller.ts`.
 */
import { HermesBackground } from '../../../modules/hermes-background';
import type { SensorsNative } from './controller';

export const nativeSensors: SensorsNative = {
  motionLightAvailable: HermesBackground.nodeSensorsAvailable,
  notifAvailable: HermesBackground.nodeNotifAvailable,
  usageAvailable: HermesBackground.nodeUsageAvailable,
  startMotionLight: (kinds) => HermesBackground.nodeSensorsStart(kinds),
  stopMotionLight: () => HermesBackground.nodeSensorsStop(),
  onSensor: (h) => HermesBackground.onNodeSensor(h),
  notifAccess: () => HermesBackground.nodeNotifAccess(),
  setNotifActive: (on) => HermesBackground.nodeNotifSetActive(on),
  onNotif: (h) => HermesBackground.onNodeNotif(h),
  usageAccess: () => HermesBackground.nodeUsageAccess(),
  usageQuery: (min) => HermesBackground.nodeUsageQuery(min),
};

/** What this APK has, for the panel's rows (an older APK has none of it). */
export const sensorsPresent = {
  motion: HermesBackground.nodeSensorsAvailable,
  light: HermesBackground.nodeSensorsAvailable,
  geo: HermesBackground.phoneLocationAvailable,
  notifications: HermesBackground.nodeNotifAvailable,
  calendar: HermesBackground.phoneTimerAvailable || HermesBackground.phoneAlarmAvailable || HermesBackground.phoneCalendarAvailable,
  usage: HermesBackground.nodeUsageAvailable,
};

/** Android's own pages the owner grants the two system accesses on. */
export const openSensorAccessPage = (id: 'notifications' | 'usage'): boolean =>
  id === 'notifications' ? HermesBackground.nodeNotifOpenSettings() : HermesBackground.nodeUsageOpenSettings();
