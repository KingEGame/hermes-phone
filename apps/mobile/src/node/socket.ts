/**
 * The node channel's WebSocket on a phone: the same OkHttp client as the bridge socket (`nativeSocket.ts`), so
 * the bundled bridge root CA verifies `wss://<pc>:8098` — the PC's leaf certificate is re-issued when its
 * addresses change, the root is the stable pin. Unlike the bridge wrapper this one hands the close CODE to the
 * channel: 4001/4003/4010/1012 decide what the channel does next (§3.8).
 *
 * Without the native module (dev, Expo Go, iOS) it falls back to the platform WebSocket, which on Android would
 * not trust the private root — fine for a dev build against a public CA, useless against the PC; the channel just
 * retries with backoff.
 */
import { Platform } from 'react-native';
import { HermesBackground } from '../../modules/hermes-background';
import type { ChannelSocket } from './channel';

class NativeNodeSocket implements ChannelSocket {
  onopen: (() => void) | null = null;
  onmessage: ((text: string) => void) | null = null;
  onclose: ((code: number, reason: string) => void) | null = null;

  private readonly id: number;
  private state: 0 | 1 | 2 | 3 = 0;
  private unsubs: Array<() => void> = [];

  /** The native socket id: the microphone sends its `audio.*` frames on this socket from native code (MP-N15). */
  get nativeId(): number {
    return this.id;
  }

  constructor(url: string) {
    const id = HermesBackground.openSocket(url);
    if (id == null) throw new Error('native socket unavailable');
    this.id = id;
    const mine = (b: Record<string, unknown> | undefined) => b?.id === this.id;
    this.unsubs = [
      HermesBackground.onSocketEvent('onSocketOpen', (b) => {
        if (!mine(b)) return;
        this.state = 1;
        this.onopen?.();
      }) ?? (() => {}),
      HermesBackground.onSocketEvent('onSocketMessage', (b) => {
        if (mine(b) && this.state === 1) this.onmessage?.(String(b?.text ?? ''));
      }) ?? (() => {}),
      HermesBackground.onSocketEvent('onSocketClose', (b) => {
        if (!mine(b)) return;
        this.teardown();
        this.state = 3;
        this.onclose?.(typeof b?.code === 'number' ? b.code : 1006, String(b?.reason ?? ''));
      }) ?? (() => {}),
    ];
  }

  send(text: string): void {
    if (this.state === 1) HermesBackground.sendSocket(this.id, text);
  }

  close(): void {
    if (this.state === 3 || this.state === 2) return;
    this.state = 2;
    this.teardown();
    HermesBackground.closeSocket(this.id);
    this.state = 3;
  }

  private teardown(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
  }
}

/** Platform WebSocket with the same surface (dev fallback). */
class PlatformNodeSocket implements ChannelSocket {
  onopen: (() => void) | null = null;
  onmessage: ((text: string) => void) | null = null;
  onclose: ((code: number, reason: string) => void) | null = null;
  private readonly ws: WebSocket;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.onopen = () => this.onopen?.();
    this.ws.onmessage = (ev) => this.onmessage?.(String(ev.data));
    this.ws.onerror = () => {
      /* onclose follows */
    };
    this.ws.onclose = (ev) => this.onclose?.(ev.code ?? 1006, ev.reason ?? '');
  }

  send(text: string): void {
    if (this.ws.readyState === 1) this.ws.send(text);
  }

  close(): void {
    this.ws.onopen = this.ws.onmessage = this.ws.onclose = null;
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

export function openNodeSocket(url: string): ChannelSocket {
  if (Platform.OS === 'android' && HermesBackground.available) return new NativeNodeSocket(url);
  return new PlatformNodeSocket(url);
}
