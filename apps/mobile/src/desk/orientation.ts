/**
 * Desk orientation (MP-N8), pure: lock the screen to landscape while the desk face is shown, put it back after.
 *
 * The rest of the app is portrait. `OrientationPort` is the thin seam over `expo-screen-orientation` (see
 * `orientationNative.ts`), so the lifecycle is testable with a fake port and no native module.
 *
 * On Android a runtime lock overrides the manifest's `screenOrientation`, so the order is: read the lock, lock
 * landscape, and on release restore. A release that comes before the lock was applied (the face leaves at once)
 * never locks at all. Every port failure is swallowed: an old binary without the module just keeps its orientation.
 */
export type Lock = 'landscape' | 'portrait';

export interface OrientationPort {
  /** The lock the activity has now; `other` when it is unlocked or unknown. */
  current(): Promise<Lock | 'other'>;
  lock(lock: Lock): Promise<void>;
}

/** What to restore: a portrait or landscape lock comes back as it was; anything else becomes the app's portrait. */
export function restoreTarget(previous: Lock | 'other'): Lock {
  return previous === 'landscape' ? 'landscape' : 'portrait';
}

/** Locks landscape now; returns the release that restores the previous lock. Calling the release twice is harmless. */
export function holdLandscape(port: OrientationPort): () => Promise<void> {
  let released = false;
  let applied = false;
  let target: Lock = 'portrait';

  const entered = (async () => {
    try {
      target = restoreTarget(await port.current());
    } catch {
      target = 'portrait';
    }
    if (released) return;
    try {
      await port.lock('landscape');
      applied = true;
    } catch {
      /* no native module / lock refused: the face is drawn in the current orientation */
    }
  })();

  return async () => {
    if (released) return;
    released = true;
    await entered;
    if (!applied) return;
    try {
      await port.lock(target);
    } catch {
      /* nothing to restore against */
    }
  };
}

/** The app's baseline: portrait. Used once at start (unless the app opens on the desk face) and by `holdLandscape`. */
export async function lockPortrait(port: OrientationPort): Promise<void> {
  try {
    await port.lock('portrait');
  } catch {
    /* see above */
  }
}
