/**
 * One wake-word listening turn, started with the language from Settings → Dictation.
 *
 * Kept apart from `useWakeWord` so it can be tested without React or a device: the hook owns the
 * foreground/tick/mic-standdown logic, this owns the single call into the recognizer. The tag comes
 * from the same `currentSttLanguageTag()` the composer's dictation uses, read synchronously because
 * the tick is a timer callback, not a render.
 */
import { currentSttLanguageTag } from './language';

/** The only part of `HermesSpeech` a wake-word turn needs; a fake of this shape is the test's mock. */
export interface WakeRecognizer {
  startLocal(language: string | null): boolean;
}

/**
 * Ask the recognizer for one on-device utterance in the chosen language (`null` = phone locale).
 * False when the mic could not be opened — the listener retries later; the language is unchanged.
 */
export function startWakeListening(speech: WakeRecognizer): boolean {
  return speech.startLocal(currentSttLanguageTag());
}
