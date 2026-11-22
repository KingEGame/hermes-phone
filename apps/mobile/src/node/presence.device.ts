/**
 * `NativePresence` over the real native module — the only file of the presence camera's JS side that imports it, so
 * `presence.ts` and its tests stay free of `expo` (same split as `audio.ts` / `audio.device.ts`).
 */
import { HermesBackground } from '../../modules/hermes-background';
import type { NativePresence } from './presence';

export const nativePresence: NativePresence = {
  available: HermesBackground.nodePresenceAvailable,
  start: () => HermesBackground.nodePresenceStart(),
  stop: (reason) => HermesBackground.nodePresenceStop(reason),
  burst: (id, request) => HermesBackground.nodePresenceBurst(id, request),
  onEvent: (handler) => HermesBackground.onNodePresence(handler),
};
