/**
 * What the node channel tells the rest of the app. Plain emitters, no React: the face (MP-N4) subscribes to
 * `nodeEvents.face`, the notification layer to `nodeEvents.notify`, the Settings screen to `nodeEvents.link`.
 */
import type { AskCloseReason, ExpressPayload, NodeConfig, PetSpeakPayload } from './protocol';

export type Listener<T> = (value: T) => void;

export class Emitter<T> {
  private listeners = new Set<Listener<T>>();

  on(fn: Listener<T>): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(value: T): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(value);
      } catch {
        /* one bad subscriber must not break the channel */
      }
    }
  }

  get size(): number {
    return this.listeners.size;
  }
}

/** What the face should do. `calm` = drop to the local calm idle (§4.1 rules 2 and 4). */
export type FaceEvent =
  | { type: 'express'; payload: ExpressPayload; busId: number; frameTs: number; appliedLocalMs: number }
  | {
      type: 'speak';
      payload: PetSpeakPayload;
      busId: number;
      /** When the mouth starts, on THIS phone's clock (payload ts corrected by the skew). */
      startLocalMs: number;
    }
  | { type: 'calm'; reason: 'stale' | 'offline' | 'repair' | 'stopped' };

export type NotifyEvent =
  | { type: 'tell'; id: string; text: string; urgent: boolean; expiresMs: number; localExpiresMs: number }
  | {
      type: 'ask';
      id: string;
      questionId: string;
      text: string;
      options: string[];
      urgent: boolean;
      expiresMs: number;
      /** Expiry on this phone's clock, for timers. */
      localExpiresMs: number;
    }
  | { type: 'ask_close'; questionId: string; reason: AskCloseReason; choice?: string };

/** The state the Settings screen shows: connected / PC offline / re-pair, plus the rest. */
export type LinkKind = 'stopped' | 'connecting' | 'live' | 'offline' | 'repair' | 'disabled' | 'incompatible';

export interface LinkInfo {
  kind: LinkKind;
  sinceMs: number;
  /** Short machine reason (`revoked`, `unauthorized`, `no_token`, …) — never a token, never message text. */
  reason?: string;
  sessionId?: string;
  skewMs: number;
  rttMs: number | null;
  configVersion: number;
  /** `gw.hello.features` of the live session (voice spec §2.8). Absent on an older gateway: no `audio.*` is sent then. */
  features?: { audio?: number; tts?: number; presence?: number; sensors?: number };
}

export interface ConfigEvent {
  version: number;
  config: NodeConfig;
  previous: NodeConfig;
  rejected: string[];
}

/** `audio.ctl` from the gateway (voice spec §2.6): the PC is, or is no longer, listening to this microphone. */
export interface AudioCtlEvent {
  type: 'ctl';
  mic: 'pause' | 'resume';
  reason?: string;
}

/**
 * What the native speaker reports (MP-N16, voice spec §4.2–§4.4, §4.7). The audio never reaches JS; these are the times and
 * the envelope the face and the indicators need.
 *
 *  - `started`: a sentence became audible. `startedLocalMs` is the first AUDIBLE sample on THIS phone's clock (the
 *    speaker's own timestamp), which is what the mouth is anchored to — not the time this event was handled.
 *  - `ended`: it finished (`done`), was cut (`stopped`: barge-in, a newer reply) or could not play (`failed`).
 *  - `duck`: the owner's voice opened the mic gate while we play (on), or the 1.5 s hold ran out (off).
 */
export type TtsEvent =
  | { type: 'started'; utt: string; corr: string; seq: number; startedLocalMs: number; envelope: number[] }
  | { type: 'ended'; utt: string; corr: string; state: 'done' | 'stopped' | 'failed'; playedMs: number; reason: string }
  | { type: 'duck'; on: boolean };

export interface NodeEvents {
  face: Emitter<FaceEvent>;
  notify: Emitter<NotifyEvent>;
  link: Emitter<LinkInfo>;
  config: Emitter<ConfigEvent>;
  audio: Emitter<AudioCtlEvent>;
  tts: Emitter<TtsEvent>;
}

export function createNodeEvents(): NodeEvents {
  return {
    face: new Emitter(),
    notify: new Emitter(),
    link: new Emitter(),
    config: new Emitter(),
    audio: new Emitter(),
    tts: new Emitter(),
  };
}

/** The app-wide instance. The channel takes its own through its deps, so tests never share state. */
export const nodeEvents: NodeEvents = createNodeEvents();
