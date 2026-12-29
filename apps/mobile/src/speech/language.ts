/**
 * Which language dictation asks the phone's speech service to recognise.
 *
 * Pure on purpose (no AsyncStorage, no native calls): the mapping from the setting to the BCP-47
 * tag Android's `RecognizerIntent.EXTRA_LANGUAGE` expects is unit-tested here, while
 * `speech/store.ts` owns the persistence and `speech/useSttLanguage.ts` gives screens the live
 * value. `PICK_LANGUAGE` is the third state — «Авто» — and it is the default, because that is what
 * the app did before the setting existed (the phone's own language).
 */

/** AsyncStorage key the card names. Changing it orphans the saved choice, so it is asserted in the test. */
export const STT_LANGUAGE_KEY = 'stt.language';

/** A concrete BCP-47 tag, or `auto` for "whatever language the phone is set to". */
export type SttLanguage = 'auto' | 'ru-RU' | 'en-US';

export const DEFAULT_STT_LANGUAGE: SttLanguage = 'auto';

export interface SttLanguageOption {
  id: SttLanguage;
  /** What Settings shows. */
  label: string;
  /** The tag that actually travels to Android, or "system" for `auto`. */
  hint: string;
}

/** Order is the order of the buttons in Settings: the two languages first, «Авто» last. */
export const STT_LANGUAGES: readonly SttLanguageOption[] = [
  { id: 'ru-RU', label: 'Русский', hint: 'ru-RU' },
  { id: 'en-US', label: 'English', hint: 'en-US' },
  { id: 'auto', label: 'Авто', hint: 'system' },
];

/**
 * Read back what was stored. Anything the app did not write — a null from a fresh install, an old
 * value, a hand-edited blob — falls back to `auto` instead of failing or guessing a language.
 */
export function parseSttLanguage(raw: string | null | undefined): SttLanguage {
  const value = (raw ?? '').trim();
  const match = STT_LANGUAGES.find((option) => option.id.toLowerCase() === value.toLowerCase());
  return match ? match.id : DEFAULT_STT_LANGUAGE;
}

/** The argument for `HermesSpeech.start()`: `null` means "let the engine use the phone's locale". */
export function sttLanguageTag(language: SttLanguage): string | null {
  return language === 'auto' ? null : language;
}

// ── the value the mic uses ───────────────────────────────────────────────────────────────────────
// A recognizer is opened from callbacks (an utterance ended, the dialogue went back to listening),
// where a React state read is a render behind. `store.ts` writes the choice here on load and on
// save; callers that start the mic read it — synchronously — through `currentSttLanguageTag()`.

let current: SttLanguage = DEFAULT_STT_LANGUAGE;

/** Remember the user's choice for the next `HermesSpeech.start()`. */
export function rememberSttLanguage(language: SttLanguage | string | null | undefined): SttLanguage {
  current = parseSttLanguage(typeof language === 'string' ? language : null);
  return current;
}

/** The tag to start the mic with right now (null = the phone's own language). */
export function currentSttLanguageTag(): string | null {
  return sttLanguageTag(current);
}

/** The choice currently in effect, for a UI that renders before AsyncStorage answers. */
export function currentSttLanguage(): SttLanguage {
  return current;
}
