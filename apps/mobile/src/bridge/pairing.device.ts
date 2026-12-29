/** SecureStore binding for the hub store (pairing.ts stays pure and unit-tested). */
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { normalizeBaseUrl } from './client';
import type { KV } from './pairing';

/** One key/value pair per hub field: SecureStore values are small, tokens never share an item. */
export const deviceKV: KV = {
  get: (key) => SecureStore.getItemAsync(key),
  set: (key, value) => SecureStore.setItemAsync(key, value),
  del: (key) => SecureStore.deleteItemAsync(key),
};

/** Build-time default from EXPO_PUBLIC_HUB_URL / app.json extra.hubUrl (prefills the Pair screen). */
export function defaultBaseUrl(): string {
  const extra = Constants.expoConfig?.extra as { hubUrl?: string } | undefined;
  const v = extra?.hubUrl?.trim();
  return v && !v.includes('${') ? normalizeBaseUrl(v) : '';
}
