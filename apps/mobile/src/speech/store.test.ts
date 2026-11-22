/**
 * Settings → Dictation → language, end to end through storage.
 *
 * `language.test.ts` covers the pure mapping (setting → BCP-47 tag); this file covers the contract
 * the «Настройки» picker relies on: `saveSttLanguage()` puts the choice in effect *and* on disk,
 * so the very next mic open — including one started from a recognizer callback, before React
 * renders — asks Android for the new language, and a cold start still finds it.
 *
 * AsyncStorage's package resolves to its web implementation under Node, which reads
 * `window.localStorage` lazily at call time. A tiny in-memory shim installs that, so the tests
 * exercise the real `store.ts` (same key, same parsing, same failure handling) instead of a copy.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_STT_LANGUAGE,
  STT_LANGUAGE_KEY,
  currentSttLanguage,
  currentSttLanguageTag,
  rememberSttLanguage,
} from './language';
import { loadSttLanguage, saveSttLanguage, sttLanguageTagNow } from './store';

const memory = new Map<string, string>();

const localStorageShim = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => {
    memory.set(key, String(value));
  },
  removeItem: (key: string) => {
    memory.delete(key);
  },
};

// Installed before the first storage call, which is the only thing the web implementation needs.
(globalThis as { window?: unknown }).window = { localStorage: localStorageShim };

const reset = () => {
  memory.clear();
  rememberSttLanguage(DEFAULT_STT_LANGUAGE);
};

describe('saveSttLanguage puts the choice in effect immediately', () => {
  it('sends en-US to the next mic open and stores it under stt.language', async () => {
    reset();
    await saveSttLanguage('en-US');
    assert.equal(currentSttLanguageTag(), 'en-US', 'the next utterance asks for English');
    assert.equal(sttLanguageTagNow(), 'en-US', 'the helper ChatScreen calls agrees');
    assert.equal(currentSttLanguage(), 'en-US');
    assert.equal(memory.get(STT_LANGUAGE_KEY), 'en-US', 'persisted under the card\'s key');
  });

  it('sends ru-RU the same way', async () => {
    reset();
    await saveSttLanguage('ru-RU');
    assert.equal(currentSttLanguageTag(), 'ru-RU');
    assert.equal(memory.get(STT_LANGUAGE_KEY), 'ru-RU');
  });

  it('switches on the next utterance without a remount', async () => {
    reset();
    await saveSttLanguage('ru-RU');
    assert.equal(currentSttLanguageTag(), 'ru-RU');
    await saveSttLanguage('en-US');
    assert.equal(currentSttLanguageTag(), 'en-US', 'the second save wins for the mic opened afterwards');
    await saveSttLanguage('ru-RU');
    assert.equal(currentSttLanguageTag(), 'ru-RU');
  });

  it('sends null for «Авто» so the engine keeps the phone locale', async () => {
    reset();
    await saveSttLanguage('en-US');
    await saveSttLanguage('auto');
    assert.equal(currentSttLanguageTag(), null, 'no tag means no system-locale override');
    assert.equal(sttLanguageTagNow(), null);
    assert.equal(memory.get(STT_LANGUAGE_KEY), 'auto');
  });

  it('normalises a bit-flipped value to auto instead of keeping the old language', async () => {
    reset();
    await saveSttLanguage('ru-RU');
    await saveSttLanguage('klingon' as never);
    assert.equal(currentSttLanguage(), 'auto');
    assert.equal(currentSttLanguageTag(), null, 'a junk save must not leave the mic on ru-RU');
    assert.equal(memory.get(STT_LANGUAGE_KEY), 'klingon', 'the raw value is written, not invented');
  });
});

describe('loadSttLanguage', () => {
  it('finds the saved choice after a cold start', async () => {
    reset();
    await saveSttLanguage('en-US');
    rememberSttLanguage('auto'); // process restart: only storage survives
    assert.equal(await loadSttLanguage(), 'en-US');
    assert.equal(currentSttLanguageTag(), 'en-US', 'loading also arms the synchronous value');
  });

  it('keeps a stored choice in the stored case', async () => {
    reset();
    memory.set(STT_LANGUAGE_KEY, ' RU-ru \n');
    assert.equal(await loadSttLanguage(), 'ru-RU');
    assert.equal(currentSttLanguageTag(), 'ru-RU');
  });

  it('falls back to auto for junk, a missing key and a fresh install', async () => {
    reset();
    for (const raw of ['klingon', 'de-DE', '', 'json{}']) {
      memory.set(STT_LANGUAGE_KEY, raw);
      rememberSttLanguage('ru-RU');
      assert.equal(await loadSttLanguage(), 'auto', raw);
      assert.equal(currentSttLanguageTag(), null, raw);
    }
    // No key at all is the first launch: the previous in-memory choice must not leak through.
    memory.clear();
    rememberSttLanguage('en-US');
    assert.equal(await loadSttLanguage(), 'auto');
    assert.equal(currentSttLanguageTag(), null);
  });
});

describe('storage failures do not break dictation', () => {
  it('applies the choice for this run when the write is refused', async () => {
    reset();
    const setItem = localStorageShim.setItem;
    localStorageShim.setItem = () => {
      throw new Error('disk full');
    };
    try {
      await saveSttLanguage('en-US');
    } finally {
      localStorageShim.setItem = setItem;
    }
    assert.equal(currentSttLanguageTag(), 'en-US', 'a failed write must not keep the mic on the old language');
  });

  it('returns auto when storage cannot be read at all', async () => {
    reset();
    rememberSttLanguage('ru-RU');
    const getItem = localStorageShim.getItem;
    localStorageShim.getItem = () => {
      throw new Error('no native module');
    };
    try {
      assert.equal(await loadSttLanguage(), 'auto');
    } finally {
      localStorageShim.getItem = getItem;
    }
    assert.equal(currentSttLanguageTag(), null, 'an unreadable setting must not leave the previous language armed');
  });
});
