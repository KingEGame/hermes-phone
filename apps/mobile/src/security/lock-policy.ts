/**
 * App-lock decisions (pure — no native calls, so it is unit-testable).
 *
 * lockSend asks for fingerprint / PIN before a message leaves the phone, lockOpen when the app is
 * opened, lockApprove before the phone approves a tool that runs on the PC (on by default and only
 * prompts when the phone can authenticate). notifyPreview is not a lock: it is the privacy switch
 * for the notification body (off by default — the card says only "Hermes replied").
 */

export interface LockSettings {
  /** Fingerprint / PIN before a message is sent to the PC (off by default). */
  lockSend: boolean;
  /** Fingerprint / PIN when the app is opened or comes back from background (default off). */
  lockOpen: boolean;
  /** Fingerprint / PIN before the phone approves a tool on the PC (default on; UI-SPEC F6). */
  lockApprove: boolean;
  /** Show the first line of the reply in the notification (default off: privacy over convenience). */
  notifyPreview: boolean;
}

export const DEFAULT_LOCK_SETTINGS: LockSettings = {
  lockSend: false,
  lockOpen: false,
  lockApprove: true,
  notifyPreview: false,
};

export interface DeviceAuth {
  hasHardware: boolean;
  enrolled: boolean;
}

export type LockDecision = 'skip' | 'prompt' | 'unavailable';

/**
 * `unavailable`: the setting is on but the phone has no biometrics / screen lock set up.
 * We do not block the operator then (they could not unlock either) — Account says why.
 */
export function decideLock(enabled: boolean, device: DeviceAuth): LockDecision {
  if (!enabled) return 'skip';
  if (!device.hasHardware && !device.enrolled) return 'unavailable';
  if (!device.enrolled) return 'unavailable';
  return 'prompt';
}

/** Re-lock on open only after the app was in the background this long. */
export const RELOCK_AFTER_MS = 5 * 60_000;

export function shouldRelock(backgroundedAt: number | null, now: number): boolean {
  return backgroundedAt !== null && now - backgroundedAt >= RELOCK_AFTER_MS;
}

export function parseLockSettings(raw: string | null): LockSettings {
  if (!raw) return { ...DEFAULT_LOCK_SETTINGS };
  try {
    const v = JSON.parse(raw) as Partial<LockSettings>;
    return {
      lockSend: typeof v.lockSend === 'boolean' ? v.lockSend : DEFAULT_LOCK_SETTINGS.lockSend,
      lockOpen: typeof v.lockOpen === 'boolean' ? v.lockOpen : DEFAULT_LOCK_SETTINGS.lockOpen,
      lockApprove: typeof v.lockApprove === 'boolean' ? v.lockApprove : DEFAULT_LOCK_SETTINGS.lockApprove,
      notifyPreview: typeof v.notifyPreview === 'boolean' ? v.notifyPreview : DEFAULT_LOCK_SETTINGS.notifyPreview,
    };
  } catch {
    return { ...DEFAULT_LOCK_SETTINGS };
  }
}
