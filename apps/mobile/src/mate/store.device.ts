/**
 * Durable bindings of the phone's own Mate (AsyncStorage). Not unit-tested (native); the logic behind each value is
 * `outbox.ts` / `facts.ts`. AsyncStorage rather than SecureStore: the outbox and the facts exceed SecureStore's 2 KB
 * per item, and neither holds a secret — tasks and the owner's own notes, on a phone with app backup switched off.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { HermesBackground } from '../../modules/hermes-background';

export const KEYS = {
  enabled: 'mate_brain_enabled',
  model: 'mate_brain_model',
  outbox: 'mate_brain_outbox',
  facts: 'mate_brain_facts',
  /** + `:<hub key>`: which PC chat is «Mate (телефон)» on that PC. */
  chat: 'mate_brain_pc_chat',
} as const;

export const asyncStore = (key: string) => ({
  load: () => AsyncStorage.getItem(key),
  save: (raw: string) => AsyncStorage.setItem(key, raw),
});

let seq = 0;

/** Say `text` with Android's own TTS (offline). False when this build has no speaker. */
export function speakLocal(text: string, language = 'ru-RU'): boolean {
  if (!HermesBackground.phoneSpeakAvailable) return false;
  return HermesBackground.phoneSpeak(`mate${++seq}`, text, language);
}
