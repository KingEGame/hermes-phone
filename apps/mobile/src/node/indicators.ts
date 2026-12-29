/**
 * The indicators of voice spec §6.3, as one pure function: what the face's indicator strip shows, state by state.
 *
 * The strip lives in the drifting layer of the desk (MP-N5), so it burns in nowhere. It cannot be turned off by config
 * (`face.caption: false` hides captions, never the dots): the owner must always see whether the microphone and the
 * camera are open, in addition to the OS dots and the foreground notifications.
 *
 * Inputs are plain facts (the mic's state and why, the local gate, the link, whether a reply is audible, the camera's burst
 * and result); the output is what to draw. One test per row of the spec's table lives in `indicators.test.ts`.
 *
 * Strings are Russian and reuse the PC's (`vad.py` LABEL_LISTENING / LABEL_QUIET / LABEL_OFF).
 */
import type { MicState } from './audio';

export type GlyphState = 'hidden' | 'dim' | 'bright' | 'struck';

export const LABEL_MIC_LISTENING = 'микрофон: слушает';
export const LABEL_MIC_QUIET = 'микрофон: тихие часы';
export const LABEL_MIC_OFF = 'микрофон: выключен';
/** Not in the spec's table: a mic the OS refused (permission, another app) is not "off", the owner should know. */
export const LABEL_MIC_BLOCKED = 'микрофон: недоступен';
export const LABEL_HEARING = 'слышу';
export const LABEL_CAMERA_NEAR = 'камера: рядом';
export const LABEL_CAMERA_NONE = 'камера: никого';
export const LABEL_CAMERA_PAUSED = 'камера: пауза';
/** Not in the spec's table (like the mic's «недоступен»): the camera is switched off (consent, the PC went quiet) or the OS refused it. */
export const LABEL_CAMERA_OFF = 'камера: выключена';
export const LABEL_CAMERA_BLOCKED = 'камера: недоступна';

export interface IndicatorInput {
  /** The link is in the "PC offline" state (120 s without a frame, §4.1). */
  pcOffline: boolean;
  mic: {
    /** This build has the native microphone (an APK without it shows no mic glyph at all). */
    present: boolean;
    state: MicState;
    /** Why the mic is not wanted: `consent`, `quiet_hours`, `silent`, a pause reason, `yield`, … */
    why: string | null;
    /** The phone's own gate is open: someone is talking. */
    gate: boolean;
  };
  camera: {
    /** This build has the presence camera (MP-N17). */
    present: boolean;
    /** A burst is open right now. */
    burst: boolean;
    /** The newest burst's label: someone is there / nobody. */
    result: 'near' | 'none' | null;
    /** The camera is not taking bursts: heat or quiet hours (`пауза`), switched off, or refused by the OS. */
    pause: 'thermal' | 'quiet_hours' | 'off' | 'blocked' | null;
  };
  /** The expression on the face, as the PC set it. */
  expression: string;
  /** A sentence of the node's own reply is audible (between `started` and `ended`). */
  replying: boolean;
  /** The speaker ducked a moment ago (barge-in): the mic glyph pulses once. */
  duckPulse: boolean;
}

export interface IndicatorView {
  mic: GlyphState;
  camera: GlyphState;
  /** Caption of the strip, Russian; null = none. */
  caption: string | null;
  /** The face's 5-bar meter takes the LOCAL mic level (expression `listening`, mic listening): no round trip to the PC. */
  meterFromLocalMic: boolean;
  /** The mouth follows the envelope of the node's own reply, anchored to the first audible sample (§4.4). */
  mouthFromEnvelope: boolean;
  /** Which glyph pulses once now. */
  pulse: { mic: boolean; camera: boolean };
  /** The small "PC offline" mark. */
  offlineMark: boolean;
}

export const IDLE_INPUT: IndicatorInput = {
  pcOffline: false,
  mic: { present: false, state: 'stopped', why: null, gate: false },
  camera: { present: false, burst: false, result: null, pause: null },
  expression: 'calm',
  replying: false,
  duckPulse: false,
};

function micGlyph(m: IndicatorInput['mic']): GlyphState {
  if (!m.present) return 'hidden';
  switch (m.state) {
    case 'listening':
      return m.gate ? 'bright' : 'dim';
    case 'starting':
      return 'dim';
    default:
      // stopped (consent off, quiet hours, 65 s silence), paused by the PC, yielded to the owner's dictation, blocked
      return 'struck';
  }
}

function micCaption(m: IndicatorInput['mic']): string | null {
  if (!m.present) return null;
  switch (m.state) {
    case 'listening':
      return m.gate ? LABEL_HEARING : LABEL_MIC_LISTENING;
    case 'starting':
      return null;
    case 'blocked':
      return LABEL_MIC_BLOCKED;
    default:
      return m.why === 'quiet_hours' ? LABEL_MIC_QUIET : LABEL_MIC_OFF;
  }
}

function cameraGlyph(c: IndicatorInput['camera']): GlyphState {
  if (!c.present) return 'hidden';
  if (c.pause) return 'struck';
  return c.burst ? 'bright' : 'dim';
}

function cameraCaption(c: IndicatorInput['camera']): string | null {
  if (!c.present) return null;
  if (c.pause === 'off') return LABEL_CAMERA_OFF;
  if (c.pause === 'blocked') return LABEL_CAMERA_BLOCKED;
  if (c.pause) return LABEL_CAMERA_PAUSED;
  if (c.burst || c.result) return c.result === 'near' ? LABEL_CAMERA_NEAR : c.result === 'none' ? LABEL_CAMERA_NONE : null;
  return null;
}

/**
 * The §6.3 table. Precedence of the single caption: «слышу» (the owner is talking, the most time-critical) over a camera
 * result during a burst over the mic's own state over a paused camera; nothing at all while the PC is offline.
 */
export function indicatorView(i: IndicatorInput): IndicatorView {
  if (i.pcOffline) {
    // Both glyphs struck (the ones that exist), the "PC offline" mark, a calm local face: no meter, no envelope.
    return {
      mic: i.mic.present ? 'struck' : 'hidden',
      camera: i.camera.present ? 'struck' : 'hidden',
      caption: null,
      meterFromLocalMic: false,
      mouthFromEnvelope: false,
      pulse: { mic: false, camera: false },
      offlineMark: true,
    };
  }
  const mic = micGlyph(i.mic);
  const camera = cameraGlyph(i.camera);
  const gateOpen = i.mic.present && i.mic.state === 'listening' && i.mic.gate;
  const cameraLive = i.camera.present && !i.camera.pause && (i.camera.burst || i.camera.result !== null);
  const caption = gateOpen ? LABEL_HEARING : cameraLive ? cameraCaption(i.camera) : (micCaption(i.mic) ?? cameraCaption(i.camera));
  return {
    mic,
    camera,
    caption,
    meterFromLocalMic: i.expression === 'listening' && i.mic.present && i.mic.state === 'listening' && !i.replying,
    mouthFromEnvelope: i.replying,
    pulse: { mic: i.duckPulse && i.mic.present, camera: i.camera.present && i.camera.burst },
    offlineMark: false,
  };
}

/** The face's meter: the local mic level (dBFS power of the last ~30 ms) as 0..1. −60 dB is silence, −20 dB full scale. */
export function meterLevel(db: number): number {
  if (!Number.isFinite(db)) return 0;
  return Math.max(0, Math.min(1, (db + 60) / 40));
}
