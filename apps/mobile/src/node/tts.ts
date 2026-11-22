/**
 * The node speaker's brain in JS (MP-N16): almost nothing. The audio — `tts.begin|chunk|end|stop` frames, the playback
 * queue, `tts.state`, the duck — is native (`modules/hermes-background`: NodeSpeakerCore.kt / NodeSpeaker.kt) and is routed
 * from the socket BEFORE JS sees the text. What reaches JS is a light version of it, and this file turns it into app
 * events:
 *
 *  - `onNodeTts` (started / ended / duck) → `nodeEvents.tts`, which the face (mouth anchored to the first audible sample)
 *    and the indicators (replying, duck pulse) subscribe to;
 *  - `onNodeFrame` ("a tts.* frame arrived") → `channel.touch()`, so the 120 s "PC offline" rule and the 65 s sensor rule
 *    still see that the PC is talking even though no `tts.*` text ever passes through the channel (spec §4.2);
 *  - the `node.config.audio` group (volume, duck depth) → the native speaker.
 *
 * Split like `audio.ts` / `audio.device.ts`: this file has no `expo` import, so it is tested with a fake native module.
 */
import type { NodeTtsNativeEvent } from '../../modules/hermes-background';
import type { NodeEvents, TtsEvent } from './events';
import type { NodeConfig } from './protocol';

/** The slice of `HermesBackground` the bridge uses; a fake of this shape is the test's native module. */
export interface NativeSpeaker {
  readonly available: boolean;
  config(audio: Record<string, unknown>): void;
  stop(reason: string): void;
  onTts(handler: (e: NodeTtsNativeEvent) => void): (() => void) | undefined;
  onFrame(handler: (socketId: number | null) => void): (() => void) | undefined;
}

export interface SpeakerDeps {
  native: NativeSpeaker;
  events: NodeEvents;
  /** `NodeChannel.touch`: a native-only frame arrived on this socket. */
  touch: (socketId: number | null) => void;
  /** The config the channel holds now (volume, duck depth). */
  config: () => NodeConfig;
  log?: (line: string) => void;
}

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** A lip-sync envelope clamped to 0..1, non-numbers dropped (same rule as `speakEnvelope` of the face). */
function envelopeOf(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const v of raw) if (isNum(v)) out.push(Math.max(0, Math.min(1, v)));
  return out.slice(0, 4096);
}

/**
 * One native event as an app event, or null when it is not one (a build mismatch must never throw into the bridge).
 * `startedMs` becomes `startedLocalMs`: it is already on THIS phone's clock, so no skew is applied — the point of the
 * native timestamp is that the mouth needs no clock estimate at all.
 */
export function ttsEventFromNative(raw: unknown): TtsEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const e = raw as Record<string, unknown>;
  switch (e.type) {
    case 'started':
      if (!isStr(e.utt, 128) || !isStr(e.corr, 96) || !isNum(e.startedMs)) return null;
      return {
        type: 'started',
        utt: e.utt,
        corr: e.corr,
        seq: isNum(e.seq) ? Math.max(0, Math.floor(e.seq)) : 0,
        startedLocalMs: e.startedMs,
        envelope: envelopeOf(e.envelope),
      };
    case 'ended': {
      if (!isStr(e.utt, 128) || !isStr(e.corr, 96)) return null;
      if (e.state !== 'done' && e.state !== 'stopped' && e.state !== 'failed') return null;
      return {
        type: 'ended',
        utt: e.utt,
        corr: e.corr,
        state: e.state,
        playedMs: isNum(e.playedMs) ? Math.max(0, e.playedMs) : 0,
        reason: typeof e.reason === 'string' ? e.reason.slice(0, 64) : '',
      };
    }
    case 'duck':
      return typeof e.on === 'boolean' ? { type: 'duck', on: e.on } : null;
    default:
      return null;
  }
}

export class NodeSpeakerBridge {
  private offs: Array<() => void> = [];
  private started = false;
  private disposed = false;

  constructor(private readonly deps: SpeakerDeps) {}

  /** Subscribe to the native speaker and hand it the current config. No-op without the native module. */
  start(): void {
    if (this.started || this.disposed || !this.deps.native.available) return;
    this.started = true;
    const offTts = this.deps.native.onTts((raw) => {
      const e = ttsEventFromNative(raw);
      if (e) this.deps.events.tts.emit(e);
      else this.deps.log?.('tts: unknown native event');
    });
    const offFrame = this.deps.native.onFrame((id) => this.deps.touch(id));
    for (const off of [offTts, offFrame]) if (off) this.offs.push(off);
    this.applyConfig(this.deps.config());
  }

  /** The config changed (the channel stored it): the volume and the duck depth apply live. */
  onConfig(config: NodeConfig): void {
    if (this.started) this.applyConfig(config);
  }

  /** Switching the node off silences the speaker with it (fail closed, like the microphone). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs) off();
    this.offs = [];
    if (this.started && this.deps.native.available) this.deps.native.stop('switched_off');
  }

  private applyConfig(config: NodeConfig): void {
    this.deps.native.config({ ...config.audio });
  }
}
