/**
 * The device side of the wizard's permission step: ask Android, read the answer, open the system's pages.
 * What the answers MEAN is decided in `onboarding.ts`; nothing here is unit-tested because it is only Android.
 *
 * The three runtime permissions are declared by config plugins already (RECORD_AUDIO by `with-node-sensors` / expo-audio,
 * CAMERA by expo-camera, POST_NOTIFICATIONS by the background service). The battery exemption has no runtime
 * permission: the system's list is opened and the owner flips the app there (`openBatterySettings`).
 */
import { Linking, PermissionsAndroid, Platform } from 'react-native';
import type { Permission } from 'react-native';
import { openBatterySettings } from '../desk/DeskSettingsCard';
import type { PermissionId, PermissionState, PermissionStates } from './onboarding';

type Runtime = Exclude<PermissionId, 'battery'>;

const ANDROID_PERMISSION: Record<Runtime, Permission> = {
  mic: 'android.permission.RECORD_AUDIO',
  camera: 'android.permission.CAMERA',
  notifications: 'android.permission.POST_NOTIFICATIONS',
};

/** POST_NOTIFICATIONS exists from Android 13; before that the notification permission is granted at install. */
const needsNoAsk = (id: Runtime): boolean => Platform.OS !== 'android' || (id === 'notifications' && (Platform.Version as number) < 33);

export async function checkPermission(id: Runtime): Promise<PermissionState> {
  if (needsNoAsk(id)) return 'granted';
  try {
    return (await PermissionsAndroid.check(ANDROID_PERMISSION[id])) ? 'granted' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Ask once. «Never ask again» comes back as `blocked`: from then on only the settings page helps. */
export async function requestPermission(id: Runtime): Promise<PermissionState> {
  if (needsNoAsk(id)) return 'granted';
  try {
    const r = await PermissionsAndroid.request(ANDROID_PERMISSION[id]);
    if (r === PermissionsAndroid.RESULTS.GRANTED) return 'granted';
    if (r === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) return 'blocked';
    return 'denied';
  } catch {
    return 'denied';
  }
}

/** What Android says now about the three runtime permissions; a refusal remembered from an earlier run stays `denied`/`blocked` via `previous`. */
export async function checkAll(previous: PermissionStates): Promise<PermissionStates> {
  const [mic, camera, notifications] = await Promise.all([checkPermission('mic'), checkPermission('camera'), checkPermission('notifications')]);
  // `check` only knows granted / not granted: keep a known refusal rather than falling back to «not asked».
  const keep = (now: PermissionState, before: PermissionState): PermissionState => (now === 'granted' ? 'granted' : before === 'denied' || before === 'blocked' ? before : now);
  return { mic: keep(mic, previous.mic), camera: keep(camera, previous.camera), notifications: keep(notifications, previous.notifications), battery: previous.battery };
}

/** The app's own page in the system settings (where a «blocked» permission is switched on). */
export async function openAppSettings(): Promise<void> {
  try {
    await Linking.openSettings();
  } catch {
    /* nothing to open on this platform */
  }
}

export { openBatterySettings };
