/**
 * Routes an incoming launcher shortcut to Home, which runs it.
 *
 * Same two native paths as the share intake: the launch intent of a cold start
 * (`Linking.getInitialURL`) and a shortcut fired while the app is already running (`onNewIntent` →
 * RN's `url` event). React Navigation parses `hermes-phone://quick/…` as an unknown route and
 * ignores it, so the two never fight over the same URL.
 *
 * Home is a *tab* holding its own stack, so the action cannot ride on the tab's params: the tab
 * route would swallow them and `HomeScreen` (the screen inside the stack) would never see it. The
 * navigation below names the tab and then the screen in its stack — the documented nested form —
 * which is also what makes «press the shortcut while sitting in another tab» end on Home.
 *
 * A `quickAt` timestamp travels with the action: pressing the same shortcut twice in a row must
 * create a second chat, and identical route params would otherwise look like "nothing changed".
 */
import { useEffect } from 'react';
import { Linking } from 'react-native';
import type { NavigationContainerRef } from '@react-navigation/native';
import type { RootTabParamList } from './types';
import { parseQuickUrl } from './quick';

export function useQuickIntake(nav: NavigationContainerRef<RootTabParamList>, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    let alive = true;

    const open = (raw: string | null | undefined) => {
      const quick = parseQuickUrl(raw);
      if (!quick) return;
      let tries = 0;
      const show = () => {
        if (!alive) return;
        if (nav.isReady()) {
          nav.navigate('Home', { screen: 'Home', params: { quick, quickAt: Date.now() } });
          return;
        }
        // The navigator can still be mounting right after a cold start.
        if (tries++ < 50) setTimeout(show, 100);
      };
      show();
    };

    void Linking.getInitialURL().then((raw) => {
      if (alive) open(raw);
    });
    const sub = Linking.addEventListener('url', (ev) => open(ev.url));

    return () => {
      alive = false;
      sub.remove();
    };
  }, [enabled, nav]);
}
