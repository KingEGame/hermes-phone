import { requireOptionalNativeModule } from 'expo';

interface NativeHermesBackground {
  configure(urls: string[], token: string, pcName: string, certFingerprint: string): void;
  stop(): void;
  setForeground(foreground: boolean): void;
  setPrivacy(notifyPreview: boolean, lockOpen: boolean, lockSend: boolean): void;
  isRunning(): boolean;
  openSocket(url: string): number;
  sendSocket(id: number, text: string): void;
  closeSocket(id: number): void;
  /** Mate node (optional: an older native build lacks these). */
  nodeStatus?(): NativeNodeStatus;
  nodeStartReason?(): string;
  nodeNotify?(key: string, title: string, text: string, options: string[], urgent: boolean, expiresInMs: number): void;
  nodeNotifyCancel?(key: string): void;
  takeNodeAnswers?(): Array<{ questionId: string; choice: string }>;
  /** Desk mode (optional): window brightness 0..1 (negative = the system's), immersive system bars. */
  setDesk?(immersive: boolean, brightness: number): void;
  addListener(
    event: 'onSocketOpen' | 'onSocketMessage' | 'onSocketClose' | 'onNodeAnswer',
    handler: (body: Record<string, unknown>) => void,
  ): { remove: () => void };
}

/** Read-only device state for the node status (§3.7). Every part is optional. */
export interface NativeNodeStatus {
  battery?: { pct: number; charging: boolean; plugged?: string | null; tempC?: number | null; health?: string | null };
  screenOn?: boolean;
  thermalStatus?: string;
  locked?: boolean;
  net?: { type: string; rssiDbm?: number | null };
  device?: { model?: string | null; os?: string | null; patch?: string | null };
  sinceBootS?: number;
}

const native = requireOptionalNativeModule<NativeHermesBackground>('HermesBackground');

/**
 * Background notifications (Android): a foreground service holds its own WebSocket to the phone bridge and
 * posts "Hermes replied" when a phone session goes idle while the app is not on screen.
 * No-op where the native module is missing (tests, iOS, Expo Go).
 *
 * T16+: `openSocket`/`sendSocket`/`closeSocket` expose the service-side OkHttp client (which verifies the
 * bridge TLS chain against the bundled root CA) for the foreground WebSocket, because RN's platform
 * WebSocket ignores the app's network-security-config on Android.
 */
export const HermesBackground = {
  available: native != null,
  /** Start (or reconfigure) the service. `urls` best first; the token stays in app-private storage. */
  configure(urls: string[], token: string, pcName: string, certFingerprint = ''): void {
    native?.configure(urls, token, pcName, certFingerprint);
  },
  stop(): void {
    native?.stop();
  },
  /** While the app is on screen the service stays quiet (the UI already shows the reply). */
  setForeground(foreground: boolean): void {
    native?.setForeground(foreground);
  },
  /**
   * What the reply card may show while the app is closed: `notifyPreview` is the user's switch,
   * the two locks let the service hide the text when the app is locked and the phone is locked.
   * Stored natively (the service runs without React) and survives a reboot with the pairing.
   */
  setPrivacy(notifyPreview: boolean, lockOpen: boolean, lockSend: boolean): void {
    native?.setPrivacy(notifyPreview, lockOpen, lockSend);
  },
  isRunning(): boolean {
    return native?.isRunning() ?? false;
  },
  /** Open a TLS-verified WebSocket; returns the native socket id (null when unavailable). */
  openSocket(url: string): number | null {
    return native?.openSocket(url) ?? null;
  },
  sendSocket(id: number, text: string): void {
    native?.sendSocket(id, text);
  },
  closeSocket(id: number): void {
    native?.closeSocket(id);
  },
  /** Subscribe to a socket event; returns an unsubscribe fn (or undefined when native is missing). */
  onSocketEvent(
    event: 'onSocketOpen' | 'onSocketMessage' | 'onSocketClose',
    handler: (body: Record<string, unknown>) => void,
  ): (() => void) | undefined {
    return native?.addListener(event, handler)?.remove;
  },

  // Mate node (Phase 1). All optional-chained: an APK built before this API simply reports nothing.
  /** Battery, thermal, screen, lock, network, device. Null when the native side cannot say. */
  nodeStatus(): NativeNodeStatus | null {
    try {
      return native?.nodeStatus?.() ?? null;
    } catch {
      return null;
    }
  },
  /** `boot` / `update` once after such a start, else `unknown`. */
  nodeStartReason(): string {
    try {
      return native?.nodeStartReason?.() ?? 'unknown';
    } catch {
      return 'unknown';
    }
  },
  /** A heads-up card for a Mate message; `options` become buttons when previews are allowed. */
  nodeNotify(key: string, title: string, text: string, options: string[], urgent: boolean, expiresInMs: number): void {
    native?.nodeNotify?.(key, title, text, options, urgent, expiresInMs);
  },
  nodeNotifyCancel(key: string): void {
    native?.nodeNotifyCancel?.(key);
  },
  /** Answers tapped on cards since the last call (the store is emptied). */
  takeNodeAnswers(): Array<{ questionId: string; choice: string }> {
    try {
      return native?.takeNodeAnswers?.() ?? [];
    } catch {
      return [];
    }
  },
  /** Fires when a card button was tapped; call `takeNodeAnswers()` in the handler. */
  onNodeAnswer(handler: () => void): (() => void) | undefined {
    return native?.addListener('onNodeAnswer', () => handler())?.remove;
  },

  // Desk mode (MP-N5). False when the APK predates it: the desk then keeps the software dim only.
  /** Immersive system bars and the window brightness (`brightness` < 0 hands it back to the system). */
  setDesk(immersive: boolean, brightness: number): boolean {
    if (!native?.setDesk) return false;
    try {
      native.setDesk(immersive, brightness);
      return true;
    } catch {
      return false;
    }
  },
};
