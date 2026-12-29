/**
 * The real `OrientationPort` (MP-N8): `expo-screen-orientation`. Kept apart from `orientation.ts` because the native
 * module cannot be imported in the node test runner.
 */
import * as ScreenOrientation from 'expo-screen-orientation';
import { holdLandscape, lockPortrait, type Lock, type OrientationPort } from './orientation';

const { OrientationLock } = ScreenOrientation;

export const nativeOrientation: OrientationPort = {
  async current() {
    const lock = await ScreenOrientation.getOrientationLockAsync();
    if (
      lock === OrientationLock.PORTRAIT_UP ||
      lock === OrientationLock.PORTRAIT_DOWN ||
      lock === OrientationLock.PORTRAIT
    ) {
      return 'portrait';
    }
    if (
      lock === OrientationLock.LANDSCAPE ||
      lock === OrientationLock.LANDSCAPE_LEFT ||
      lock === OrientationLock.LANDSCAPE_RIGHT
    ) {
      return 'landscape';
    }
    return 'other';
  },
  async lock(lock: Lock) {
    // LANDSCAPE = either landscape side, so the stand can hold the phone with the USB port left or right.
    await ScreenOrientation.lockAsync(lock === 'landscape' ? OrientationLock.LANDSCAPE : OrientationLock.PORTRAIT_UP);
  },
};

/** Desk mode on screen: landscape. Call the returned function on exit. */
export const holdDeskLandscape = (): (() => Promise<void>) => holdLandscape(nativeOrientation);

/** The rest of the app: portrait. */
export const lockAppPortrait = (): Promise<void> => lockPortrait(nativeOrientation);
