import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { NavigationContainerRef } from '@react-navigation/native';
import { HermesSpeech } from '../../modules/hermes-speech';
import type { MirrorState } from '../bridge/mirror';
import { matchesWakeWord, wakeTarget } from '../chat/conversation';
import { micBusy, nodeMicOn, subscribeMic } from '../audio/micLock';
import { startWakeListening } from '../speech/wake';
import type { RootTabParamList } from './types';

/**
 * «Привет, Гермес» — an optional, off-by-default listener that starts a dialogue without a tap.
 *
 * It runs only while the app is open and in the foreground: recognition is the phone's own speech
 * service asked for `EXTRA_PREFER_OFFLINE` (`HermesSpeech.startLocal`) in the language chosen in
 * Settings → Dictation, and the phrase is matched here on the phone. While it listens, Android shows
 * the microphone indicator in the status bar and the recognizer keeps the audio path awake — that is
 * the battery cost Settings warns about. The listener stands down whenever another part of the app
 * holds the mic (dictation, a dialogue).
 */
export function useWakeWord(
  nav: NavigationContainerRef<RootTabParamList>,
  opts: { enabled: boolean; mirror: MirrorState; ready: boolean },
): void {
  const { enabled, mirror, ready } = opts;
  const [active, setActive] = useState(AppState.currentState === 'active');
  const mirrorRef = useRef(mirror);
  mirrorRef.current = mirror;

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setActive(s === 'active'));
    return () => sub.remove();
  }, []);

  const armed = enabled && active && ready && HermesSpeech.available;

  useEffect(() => {
    if (!armed) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const open = () => {
      const target = wakeTarget(mirrorRef.current);
      if (!target) return false;
      if (!nav.isReady()) return false;
      // The chat lives in the Чаты tab's stack: name the tab, then the screen inside it.
      nav.navigate('Sessions', { screen: 'Chat', params: { ...target, conversation: Date.now() } });
      return true;
    };

    const tick = () => {
      if (!alive) return;
      // Someone else is speaking or listening right now — try again without touching the mic. The Mate node's desk
      // microphone counts too: while it listens, this listener is off (MP-N15).
      if (micBusy() || nodeMicOn()) {
        timer = setTimeout(tick, 2000);
        return;
      }
      // The recognizer is opened in the language chosen in Settings → Dictation (wake word included:
      // a hidden switch to the phone's locale is exactly the surprise the setting removes).
      if (!startWakeListening(HermesSpeech)) timer = setTimeout(tick, 3000);
    };

    const schedule = (ms: number) => {
      if (!alive) return;
      timer = setTimeout(tick, ms);
    };

    const offs = [
      HermesSpeech.on('onResult', (b) => {
        const text = String(b.text ?? '');
        if (matchesWakeWord(text) && open()) return; // the chat takes the mic over
        schedule(400);
      }),
      // Silence, a miss and a refused start all end a listening turn: the listener simply resumes.
      HermesSpeech.on('onEnd', () => schedule(400)),
      HermesSpeech.on('onError', (b) => {
        const msg = String(b.message ?? '');
        // No permission or no engine: stop asking every few seconds, the switch stays on but idle.
        if (msg === 'permission' || msg === 'unavailable') return;
        if (msg !== 'no-speech' && msg !== 'no-match') schedule(1500);
      }),
    ];

    schedule(600);
    // The desk microphone opened while a turn was listening: the recognizer must let go of the mic now.
    const offMic = subscribeMic(() => {
      if (nodeMicOn()) HermesSpeech.cancel();
    });
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      offMic();
      offs.forEach((off) => off?.());
      HermesSpeech.cancel();
    };
  }, [armed, nav]);
}
