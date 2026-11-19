import { requireOptionalNativeModule } from 'expo';

export type SpeechEvent = 'onReady' | 'onPartial' | 'onResult' | 'onError' | 'onEnd';

interface NativeHermesSpeech {
  isAvailable(): boolean;
  hasPermission(): boolean;
  start(language: string | null): boolean;
  /** Same as `start`, but asks for on-device recognition (wake word). */
  startLocal(language: string | null): boolean;
  /** Android 12+ ships an on-device engine; older phones may recognise through the network. */
  isOnDeviceAvailable(): boolean;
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
  /** True when the phone can recognise without the network (Android 12+ with its own engine). */
  onDeviceAvailable(): boolean {
    try {
      return native?.isOnDeviceAvailable() ?? false;
    } catch {
      return false;
    }
  },
  /**
   * Begin one utterance; partials stream in via `onPartial`. False when it could not start.
   * `language` is a BCP-47 tag from Settings → Dictation (`stt.language`); `null` means the phone's
   * own locale, which is also where the native side lands if the tag is not a real locale.
   */
  start(language?: string | null): boolean {
    try {
      return native?.start(language ?? null) ?? false;
    } catch {
      return false;
    }
  },
  /**
   * Begin one utterance with an on-device preference (wake word): the audio of the short phrase is
   * meant to stay on the phone. Falls back to the plain recognizer if the native side is older.
   */
  startLocal(language?: string | null): boolean {
    try {
      if (native?.startLocal) return native.startLocal(language ?? null);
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
