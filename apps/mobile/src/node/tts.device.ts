/**
 * `NativeSpeaker` over the real native module — the only file of the speaker's JS side that imports it, so `tts.ts` and
 * its tests stay free of `expo` (same split as `audio.ts` / `audio.device.ts`).
 */
import { HermesBackground } from '../../modules/hermes-background';
import type { NativeSpeaker } from './tts';

export const nativeSpeaker: NativeSpeaker = {
  available: HermesBackground.nodeSpeakerAvailable,
  config: (audio) => HermesBackground.nodeSpeakerConfig(audio),
  stop: (reason) => HermesBackground.nodeSpeakerStop(reason),
  onTts: (handler) => HermesBackground.onNodeTts(handler),
  onFrame: (handler) => HermesBackground.onNodeFrame(handler),
};
