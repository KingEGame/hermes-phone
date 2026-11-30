/**
 * The app-wide state behind the face's indicator strip (MP-N16, voice spec §6.3): the facts `indicatorView` needs, kept
 * current by the node layer (`NodeProvider` for the microphone, `nodeEvents` for the link and the speaker), and read by the
 * face once per frame. Pure and clock-injected like `LiveFace`/`FaceController`, so it is unit-tested without React.
 *
 * Pulses are a time window, not an event the strip has to catch: a duck makes the mic glyph pulse for `PULSE_MS`, and the
 * face asks `view(...)` on every frame, so a slow frame cannot miss it.
 */
import type { MicState } from './audio';
import { nodeEvents, type LinkKind, type TtsEvent } from './events';
import { IDLE_INPUT, indicatorView, type IndicatorInput, type IndicatorView } from './indicators';
import { SPEECH_STEP_MS } from './protocol';

/** How long a glyph pulses after the duck. */
export const PULSE_MS = 800;
/**
 * A reply that never says `ended` (a lost event) stops counting as audible this long after its envelope ran out, so the
 * mouth-from-envelope flag and the meter cannot stay wrong for ever.
 */
export const REPLY_GRACE_MS = 2_000;

export class IndicatorStore {
  private input: IndicatorInput = structuredCopy(IDLE_INPUT);
  /** utt → the time (this phone's clock) after which it no longer counts as audible even without `ended`. */
  private replies = new Map<string, number>();
  private duckAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly clock: () => number = Date.now) {}

  /** The microphone: `present` is false in an APK without the native microphone (no glyph at all). */
  setMic(m: { present: boolean; state: MicState; why: string | null; gate: boolean }): void {
    this.input.mic = { ...m };
  }

  /** The phone's own gate opened or closed (≤ 100 ms after the voice): the glyph follows at the next frame. */
  setGate(open: boolean): void {
    this.input.mic = { ...this.input.mic, gate: open };
  }

  /** The presence camera (`NodeProvider` feeds it from `NodePresenceController.view()`; `present` is false in an APK without it). */
  setCamera(c: Partial<IndicatorInput['camera']>): void {
    this.input.camera = { ...this.input.camera, ...c };
  }

  setLink(kind: LinkKind): void {
    this.input.pcOffline = kind === 'offline';
  }

  onTts(e: TtsEvent): void {
    switch (e.type) {
      case 'started':
        this.replies.set(e.utt, e.startedLocalMs + e.envelope.length * SPEECH_STEP_MS + REPLY_GRACE_MS);
        return;
      case 'ended':
        this.replies.delete(e.utt);
        return;
      case 'duck':
        if (e.on) this.duckAt = this.clock();
    }
  }

  /** Forget everything (the node was switched off): no glyph, nothing replying. */
  reset(): void {
    this.input = structuredCopy(IDLE_INPUT);
    this.replies.clear();
    this.duckAt = Number.NEGATIVE_INFINITY;
  }

  /** The facts the strip is drawn from, as a copy, `replying` current: what the Mate control panel lists. */
  snapshot(): IndicatorInput {
    return { ...structuredCopy(this.input), replying: this.replying() };
  }

  replying(): boolean {
    const now = this.clock();
    for (const [utt, until] of this.replies) if (until <= now) this.replies.delete(utt);
    return this.replies.size > 0;
  }

  /** What to draw now, for the expression the PC has on the face. */
  view(expression: string): IndicatorView {
    const now = this.clock();
    return indicatorView({
      ...this.input,
      expression,
      replying: this.replying(),
      duckPulse: now - this.duckAt < PULSE_MS && now >= this.duckAt,
    });
  }
}

function structuredCopy<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** The one the face and the node layer share. Subscribed to the speaker's and the link's events for the life of the app. */
export const liveIndicators = new IndicatorStore();
nodeEvents.tts.on((e) => liveIndicators.onTts(e));
nodeEvents.link.on((l) => liveIndicators.setLink(l.kind));
