/**
 * Dictation language: the stored value, the tag that reaches Android, and the native side that has
 * to accept it. The Kotlin block is read as text because a dropped `EXTRA_LANGUAGE` or an
 * unvalidated tag is invisible in the app until somebody speaks the wrong language on a device.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_STT_LANGUAGE,
  STT_LANGUAGES,
  STT_LANGUAGE_KEY,
  currentSttLanguage,
  currentSttLanguageTag,
  parseSttLanguage,
  rememberSttLanguage,
  sttLanguageTag,
} from './language';

const reset = () => rememberSttLanguage('auto');

describe('STT_LANGUAGES', () => {
  it('offers the three choices the card names: ru-RU, en-US, auto', () => {
    assert.deepEqual(
      STT_LANGUAGES.map((o) => o.id),
      ['ru-RU', 'en-US', 'auto'],
    );
  });

  it('carries the exact BCP-47 tags Android receives', () => {
    const hints = Object.fromEntries(STT_LANGUAGES.map((o) => [o.id, o.hint]));
    assert.deepEqual(hints, { 'ru-RU': 'ru-RU', 'en-US': 'en-US', auto: 'system' });
  });

  it('has one button per language and includes the default', () => {
    assert.equal(new Set(STT_LANGUAGES.map((o) => o.id)).size, STT_LANGUAGES.length);
    assert.ok(STT_LANGUAGES.some((o) => o.id === DEFAULT_STT_LANGUAGE));
    assert.equal(DEFAULT_STT_LANGUAGE, 'auto');
  });

  it('names the AsyncStorage key the card specified', () => {
    assert.equal(STT_LANGUAGE_KEY, 'stt.language');
  });
});

describe('parseSttLanguage', () => {
  it('keeps a stored choice', () => {
    assert.equal(parseSttLanguage('ru-RU'), 'ru-RU');
    assert.equal(parseSttLanguage('en-US'), 'en-US');
    assert.equal(parseSttLanguage('auto'), 'auto');
  });

  it('tolerates case and padding from storage', () => {
    assert.equal(parseSttLanguage(' RU-ru \n'), 'ru-RU');
    assert.equal(parseSttLanguage('EN-us'), 'en-US');
    assert.equal(parseSttLanguage(' Auto '), 'auto');
  });

  it('falls back to auto for a fresh install or junk', () => {
    for (const raw of [null, undefined, '', '   ', 'de-DE', 'json{}', 'ru']) {
      assert.equal(parseSttLanguage(raw), 'auto', String(raw));
    }
  });
});

describe('sttLanguageTag', () => {
  it('sends null for auto and the tag otherwise', () => {
    assert.equal(sttLanguageTag('auto'), null);
    assert.equal(sttLanguageTag('ru-RU'), 'ru-RU');
    assert.equal(sttLanguageTag('en-US'), 'en-US');
  });
});

describe('the value the mic reads', () => {
  it('defaults to auto before anything is loaded', () => {
    reset();
    assert.equal(currentSttLanguage(), 'auto');
    assert.equal(currentSttLanguageTag(), null);
  });

  it('applies a choice synchronously — a mic opened from a callback sees it', () => {
    reset();
    rememberSttLanguage('ru-RU');
    assert.equal(currentSttLanguage(), 'ru-RU');
    assert.equal(currentSttLanguageTag(), 'ru-RU');
    rememberSttLanguage('en-US');
    assert.equal(currentSttLanguageTag(), 'en-US');
  });

  it('normalises junk to auto instead of keeping the previous language', () => {
    rememberSttLanguage('ru-RU');
    rememberSttLanguage('klingon');
    assert.equal(currentSttLanguage(), 'auto');
    assert.equal(currentSttLanguageTag(), null);
    reset();
  });
});

// ── the native side must accept what this module sends ────────────────────────────────────────────
const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(HERE, rel), 'utf8');
const NATIVE =
  '../../modules/hermes-speech/android/src/main/java/expo/modules/hermesspeech/HermesSpeechModule.kt';

describe('native recognizer language', () => {
  const kotlin = read(NATIVE);

  it('passes the tag into RecognizerIntent', () => {
    assert.ok(kotlin.includes('EXTRA_LANGUAGE, tag'), 'EXTRA_LANGUAGE');
    assert.ok(kotlin.includes('EXTRA_LANGUAGE_PREFERENCE, tag'), 'EXTRA_LANGUAGE_PREFERENCE');
  });

  it('validates the tag instead of handing the engine an unknown locale', () => {
    assert.ok(kotlin.includes('Locale.forLanguageTag'), 'the tag is parsed');
    assert.ok(kotlin.includes('"und"'), 'a tag that parses to und falls back to the system locale');
    assert.ok(kotlin.includes('Locale.getDefault().toLanguageTag()'), 'the fallback is the phone locale');
  });

  it('takes the language as an optional argument on both start paths', () => {
    assert.ok(kotlin.includes('Function("start") { language: String? ->'), 'start(language)');
    assert.ok(kotlin.includes('Function("startLocal") { language: String? ->'), 'startLocal(language)');
  });
});

// ── the JS side must actually use the setting ─────────────────────────────────────────────────────
describe('screen wiring', () => {
  it('opens the mic with the chosen language in every place ChatScreen starts it', () => {
    const chat = read('../screens/ChatScreen.tsx');
    const calls = chat.match(/HermesSpeech\.start\(/g) ?? [];
    const withLanguage = chat.match(/HermesSpeech\.start\(sttLanguageTag\(sttRef\.current\)\)/g) ?? [];
    assert.equal(calls.length, 3, 'dictation, the dialogue and its listen-again restart');
    assert.equal(withLanguage.length, calls.length, 'no bare start() left behind');
    assert.equal(/HermesSpeech\.start\(\)/.test(chat), false, 'a start() without a language would ignore the setting');
    assert.ok(chat.includes("useSttLanguage"), 'ChatScreen reads the stored choice');
  });

  it('renders the picker in Settings → Dictation', () => {
    const settings = read('../screens/SettingsScreen.tsx');
    assert.ok(settings.includes('SttLanguagePicker'), 'the section is mounted');
    assert.ok(/section[^\n]*Dictation/.test(settings), 'inside the Dictation section');
    const picker = read('../components/SttLanguagePicker.tsx');
    assert.ok(picker.includes("testID={`stt-language-${option.id}`}"), 'each option is addressable in a UI check');
    assert.ok(picker.includes('useSttLanguage'), 'the picker reads and saves through the hook');
  });
});
