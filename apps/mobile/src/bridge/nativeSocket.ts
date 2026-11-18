/**
 * Android WebSocket transport (T16+).
 *
 * RN's platform WebSocket on Android runs on OkHttp and ignores the app's
 * network-security-config, so the bridge socket is opened through the
 * hermes-background module's OkHttp client, which verifies the server chain
 * against the bundled bridge root CA (`res/raw/bridge_root_ca.pem`). The PC
 * re-issues its leaf certificate when its addresses change, so the trust
 * anchor is the stable root — never the leaf.
 *
 * Returns null when the native module is unavailable (dev, tests, iOS), and
 * the caller falls back to the platform WebSocket.
 */
import { Platform } from 'react-native';
import { HermesBackground } from '../../modules/hermes-background';

type Handler = (ev?: { data?: unknown }) => void;

/** Minimal WebSocket stand-in: exactly the surface BridgeSocket uses. */
class NativeBridgeSocket {
  onopen: Handler | null = null;
  onmessage: Handler | null = null;
  onerror: Handler | null = null;
  onclose: Handler | null = null;

  private id: number;
  private state: 0 | 1 | 2 | 3 = 0;
  private unsubs: Array<() => void> = [];

  constructor(url: string) {
    const id = HermesBackground.openSocket(url);
    if (id == null) throw new Error('native bridge socket unavailable');
    this.id = id;
    const byId = (b: Record<string, unknown> | undefined, fn: () => void) => {
      if (b && b.id === this.id) fn();
    };
    this.unsubs = [
      HermesBackground.onSocketEvent('onSocketOpen', (b) =>
        byId(b, () => {
          this.state = 1;
          this.onopen?.();
        }),
      ) ?? (() => {}),
      HermesBackground.onSocketEvent('onSocketMessage', (b) =>
        byId(b, () => {
          if (this.state === 1) this.onmessage?.({ data: b?.text });
        }),
      ) ?? (() => {}),
      HermesBackground.onSocketEvent('onSocketClose', (b) => {
        byId(b, () => {
          this.teardown();
          this.state = 3;
          this.onclose?.();
        });
      }) ?? (() => {}),
    ];
  }

  get readyState(): number {
    return this.state;
  }

  send(data: string): void {
    if (this.state === 1) HermesBackground.sendSocket(this.id, data);
  }

  close(): void {
    if (this.state === 3 || this.state === 2) return;
    this.state = 2;
    HermesBackground.closeSocket(this.id);
    // The native close event may never arrive (already gone); settle locally.
    setTimeout(() => {
      if (this.state === 2) {
        this.teardown();
        this.state = 3;
      }
    }, 500);
  }

  private teardown(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
  }
}

let cached: typeof WebSocket | null | undefined;

/** The WebSocket constructor to use for the bridge on this platform, or null for the default. */
export function pickBridgeWebSocket(): typeof WebSocket | null {
  if (cached !== undefined) return cached;
  if (Platform.OS !== 'android' || !HermesBackground.available) {
    cached = null;
    return cached;
  }
  cached = NativeBridgeSocket as unknown as typeof WebSocket;
  return cached;
}
