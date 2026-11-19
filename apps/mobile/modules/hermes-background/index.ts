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
  addListener(
    event: 'onSocketOpen' | 'onSocketMessage' | 'onSocketClose',
    handler: (body: Record<string, unknown>) => void,
  ): { remove: () => void };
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
};
