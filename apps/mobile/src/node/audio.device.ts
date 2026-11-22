/**
 * `NativeAudio` over the real native module — the only file of the microphone's JS side that imports it, so
 * `audio.ts` and its tests stay free of `expo` (same split as `outbox.ts` / `outbox.device.ts`).
 */
import { HermesBackground } from '../../modules/hermes-background';
import type { NativeAudio } from './audio';

export const nativeAudio: NativeAudio = {
  available: HermesBackground.nodeAudioAvailable,
  start: (socketId, config) => HermesBackground.nodeAudioStart(socketId, config),
  stop: (state, reason) => HermesBackground.nodeAudioStop(state, reason),
  config: (config) => HermesBackground.nodeAudioConfig(config),
  onEvent: (handler) => HermesBackground.onNodeAudio(handler),
};
