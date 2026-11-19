/**
 * Routes an incoming Android share to the Share screen.
 *
 * Mounted once, inside NavigationContainer (App.tsx). Both native paths are covered: the launch
 * intent of a cold start (`takeInitial`) and a share that lands on the running activity (`onShare`).
 * The navigator can still be mounting right after `bridge.ready`, so navigation retries briefly
 * instead of dropping the first share of a cold start.
 */
import { useEffect } from 'react';
import type { NavigationContainerRef } from '@react-navigation/native';
import { HermesShare } from '../../modules/hermes-share';
import type { RootStackParamList } from '../navigation/types';
import { offerShare } from './inbox';

export function useShareIntake(nav: NavigationContainerRef<RootStackParamList>, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    let alive = true;

    const open = (raw: unknown) => {
      const payload = offerShare(raw);
      if (!payload) return;
      let tries = 0;
      const show = () => {
        if (!alive) return;
        if (nav.isReady()) {
          nav.navigate('Share', { shareId: payload.id });
          return;
        }
        if (tries++ < 50) setTimeout(show, 100);
      };
      show();
    };

    void HermesShare.takeInitial().then((raw) => {
      if (alive && raw) open(raw);
    });
    const off = HermesShare.onShare(open);

    return () => {
      alive = false;
      off();
    };
  }, [enabled, nav]);
}
