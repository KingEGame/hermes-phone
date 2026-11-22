/**
 * Wake word («Привет, Гермес») must be opened in the language chosen in Settings → Dictation.
 *
 * The recognizer is mocked with the shape `HermesSpeech` has — a `startLocal(language)` recorder —
 * so the assertion is on the argument that would reach Android, not on the app's own bookkeeping.
 * The second half reads `useWakeWord.ts` as text: the mock can only prove the helper is right, and
 * the helper is worthless if the hook still calls `startLocal()` bare.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rememberSttLanguage } from './language';
import { startWakeListening, type WakeRecognizer } from './wake';

/** Mock of the native module as `HermesSpeech` presents it to the hook. */
function recognizer(result = true) {
  const calls: Array<string | null> = [];
  const speech: WakeRecognizer = {
    startLocal(language) {
      calls.push(language);
      return result;
    },
  };
  return { speech, calls };
}

describe('startWakeListening', () => {
  it('opens the wake-word recognizer with the chosen tag', () => {
    rememberSttLanguage('ru-RU');
    const { speech, calls } = recognizer();
    assert.equal(startWakeListening(speech), true);
    assert.deepEqual(calls, ['ru-RU']);

    rememberSttLanguage('en-US');
    const second = recognizer();
    startWakeListening(second.speech);
    assert.deepEqual(second.calls, ['en-US'], 'a switch applies to the next listening turn');

    rememberSttLanguage('auto');
  });

  it('sends null for «Авто» so the engine keeps the phone locale', () => {
    const auto = recognizer();
    rememberSttLanguage('auto');
    startWakeListening(auto.speech);
    assert.deepEqual(auto.calls, [null], 'no tag, no system-locale override');
  });

  it('reads the live value, not a snapshot taken when the listener armed', () => {
    const { speech, calls } = recognizer();
    rememberSttLanguage('ru-RU');
    startWakeListening(speech);
    rememberSttLanguage('en-US');
    startWakeListening(speech);
    assert.deepEqual(calls, ['ru-RU', 'en-US']);
    rememberSttLanguage('auto');
  });

  it('reports a refused start so the listener can retry later', () => {
    const { speech } = recognizer(false);
    assert.equal(startWakeListening(speech), false);
  });
});

const HERE = dirname(fileURLToPath(import.meta.url));

describe('useWakeWord wiring', () => {
  const hook = readFileSync(join(HERE, '../navigation/useWakeWord.ts'), 'utf8');

  it('starts every listening turn through the language-aware helper', () => {
    assert.ok(hook.includes('startWakeListening(HermesSpeech)'), 'the helper is what opens the mic');
    assert.equal(/HermesSpeech\.startLocal\(/.test(hook), false, 'a bare startLocal() would ignore the setting');
    assert.equal(/HermesSpeech\.startLocal\(\)/.test(hook), false, 'no language-less start left behind');
  });

  it('does not change the system locale', () => {
    assert.equal(/setDefault|Locale\.|setLanguage/.test(hook), false, 'the setting is per-utterance only');
  });
});
