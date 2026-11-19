import { requireOptionalNativeModule } from 'expo';

export type SpeechEvent = 'onReady' | 'onPartial' | 'onResult' | 'onError' | 'onEnd';

interface NativeHermesSpeech {
  isAvailable(): boolean;
  hasPermission(): boolean;
  start(language: string | null): boolean;
  stop(): void;
  cancel(): void;
  addListener(event: SpeechEvent, handler: (body: Record<string, unknown>) => void): { remove: () => void };
}

const native = requireOptionalNativeModule<NativeHermesSpeech>('HermesSpeech');

/**
 * On-device dictation for the composer (Android system SpeechRecognizer).
 * No-op where the native module is missing (tests, iOS, Expo Go) so the UI degrades to typing.
 */
export const HermesSpeech = {
  available: native != null,
  /** A recognition service is installed and enabled on this phone. */
  isAvailable(): boolean {
    return native?.isAvailable() ?? false;
  },
  hasPermission(): boolean {
    return native?.hasPermission() ?? false;
  },
  /** Begin one utterance; partials stream in via `onPartial`. False when it could not start. */
  start(language?: string | null): boolean {
    try {
      return native?.start(language ?? null) ?? false;
    } catch {
      return false;
    }
  },
  /** Finish speaking — the engine finalises what it heard. */
  stop(): void {
    native?.stop();
  },
  /** Abandon the utterance. */
  cancel(): void {
    native?.cancel();
  },
  on(event: SpeechEvent, handler: (body: Record<string, unknown>) => void): (() => void) | undefined {
    return native?.addListener(event, handler)?.remove;
  },
};
