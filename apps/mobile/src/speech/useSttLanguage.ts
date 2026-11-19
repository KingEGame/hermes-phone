import { useCallback, useEffect, useState } from 'react';
import { currentSttLanguage, type SttLanguage } from './language';
import { loadSttLanguage, saveSttLanguage } from './store';

/**
 * Live view of the dictation language for a screen. It renders `auto` first (the default, and what
 * was in effect before this setting existed) and replaces it once AsyncStorage answers, so no
 * screen waits on storage to draw. `choose` applies immediately and persists in the background.
 */
export function useSttLanguage(): { language: SttLanguage; choose: (language: SttLanguage) => void } {
  const [language, setLanguage] = useState<SttLanguage>(currentSttLanguage);

  useEffect(() => {
    let alive = true;
    void loadSttLanguage().then((stored) => {
      if (alive) setLanguage(stored);
    });
    return () => {
      alive = false;
    };
  }, []);

  const choose = useCallback((next: SttLanguage) => {
    setLanguage(next);
    void saveSttLanguage(next);
  }, []);

  return { language, choose };
}
