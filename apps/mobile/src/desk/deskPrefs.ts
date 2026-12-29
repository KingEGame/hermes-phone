/**
 * Desk mode switch (MP-N5): saved in the secure store like the node switch. When it is on, the app opens on the
 * desk face (`Desk` route) instead of Home. The switch never touches the node channel.
 */
import { useCallback, useEffect, useState } from 'react';
import * as SecureStore from 'expo-secure-store';

const KEY = 'desk_enabled';

export async function loadDeskEnabled(): Promise<boolean> {
  return (await SecureStore.getItemAsync(KEY)) === '1';
}

export async function saveDeskEnabled(on: boolean): Promise<void> {
  await SecureStore.setItemAsync(KEY, on ? '1' : '0');
}

/** `ready` is false until the saved value is read; the navigator waits for it to pick the first screen. */
export function useDeskEnabled(): { ready: boolean; enabled: boolean; setEnabled: (on: boolean) => Promise<void> } {
  const [ready, setReady] = useState(false);
  const [enabled, setEnabledState] = useState(false);
  useEffect(() => {
    let alive = true;
    void loadDeskEnabled()
      .catch(() => false)
      .then((on) => {
        if (!alive) return;
        setEnabledState(on);
        setReady(true);
      });
    return () => {
      alive = false;
    };
  }, []);
  const setEnabled = useCallback(async (on: boolean) => {
    await saveDeskEnabled(on);
    setEnabledState(on);
  }, []);
  return { ready, enabled, setEnabled };
}
