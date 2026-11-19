import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DEFAULT_STT_LANGUAGE,
  STT_LANGUAGE_KEY,
  currentSttLanguageTag,
  parseSttLanguage,
  rememberSttLanguage,
  type SttLanguage,
} from './language';

/**
 * The one durable thing behind Settings → Dictation → language: `stt.language` in AsyncStorage.
 * A read failure (no storage on this platform, a corrupt value) is `auto`, never an error screen —
 * the same tolerance the rest of the settings have.
 */
export async function loadSttLanguage(): Promise<SttLanguage> {
  try {
    const language = parseSttLanguage(await AsyncStorage.getItem(STT_LANGUAGE_KEY));
    rememberSttLanguage(language);
    return language;
  } catch {
    rememberSttLanguage(DEFAULT_STT_LANGUAGE);
    return DEFAULT_STT_LANGUAGE;
  }
}

/**
 * Persist the choice and put it in effect immediately. The in-memory value is set before the write
 * so the next mic open already uses the new language even if storage is slow or refuses: the
 * setting is a preference, not a transaction, and a failed write must not silently keep the mic on
 * the previous language.
 */
export async function saveSttLanguage(language: SttLanguage): Promise<void> {
  rememberSttLanguage(language);
  try {
    await AsyncStorage.setItem(STT_LANGUAGE_KEY, language);
  } catch {
    // Storage refused: the choice still applies for this run.
  }
}

/** The tag `HermesSpeech.start()` should be given right now (null = the phone's own language). */
export function sttLanguageTagNow(): string | null {
  return currentSttLanguageTag();
}
