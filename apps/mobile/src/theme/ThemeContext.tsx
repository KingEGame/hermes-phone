/**
 * Theme Context — the app's current theme, with instant switching.
 *
 * Two ways in, one state:
 *  - `setTheme` — the owner picks a palette on the phone (Settings). Persisted locally.
 *  - `setThemeFromPC` — the PC changed its dashboard theme and pushed it over the live socket
 *    (`theme.changed`, or the `theme` field of `status.snapshot` on connect). Preferred while
 *    `syncWithPC` is on; unknown PC theme ids are ignored so the app never jumps to an unrelated
 *    palette (see `./pc` for the mapping).
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState, ReactNode } from 'react';
import { StyleSheet, useColorScheme } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { THEMES, type ThemeMeta, type ThemeId, getTheme, isDarkTheme } from './registry';
import { phoneThemeForPcTheme } from './pc';
import type { Palette } from './palettes/default';

const STORAGE_KEY = 'hermes.phone.theme';
const SYNC_KEY = 'hermes.phone.theme.sync';

interface ThemeContextValue {
  theme: ThemeMeta;
  palette: Palette;
  themes: readonly ThemeMeta[];
  /** A palette picked on this phone. Always persisted — the phone still remembers its look offline. */
  setTheme: (id: ThemeId) => void;
  /** A theme pushed by the PC (`theme.changed` / `status.snapshot`). No-op when PC sync is off. */
  setThemeFromPC: (pcTheme: string | null | undefined) => void;
  isDark: boolean;
  /** Follow the PC's dashboard theme. On by default. */
  syncWithPC: boolean;
  setSyncWithPC: (enabled: boolean) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const systemScheme = useColorScheme();
  const [themeId, setThemeIdState] = useState<ThemeId>(THEMES[0].id);
  const [syncWithPC, setSyncWithPCState] = useState(true);
  const [hydrated, setHydrated] = useState(false);

  // Load the saved look before the first paint (a flash of the wrong palette is visible on every launch).
  useEffect(() => {
    let alive = true;
    void Promise.all([AsyncStorage.getItem(STORAGE_KEY), AsyncStorage.getItem(SYNC_KEY)])
      .then(([stored, syncFlag]) => {
        if (!alive) return;
        if (stored && THEMES.some((t) => t.id === stored)) {
          setThemeIdState(stored);
        } else if (systemScheme === 'dark') {
          // No stored choice on a dark phone → the dark palette rather than the light default.
          setThemeIdState('dracula');
        }
        if (syncFlag === '0') setSyncWithPCState(false);
        setHydrated(true);
      })
      .catch(() => {
        if (alive) setHydrated(true);
      });
    return () => {
      alive = false;
    };
  }, [systemScheme]);

  const theme = useMemo(() => getTheme(themeId), [themeId]);
  const isDark = useMemo(() => isDarkTheme(themeId), [themeId]);

  const setTheme = useCallback((id: ThemeId) => {
    setThemeIdState(id);
    void AsyncStorage.setItem(STORAGE_KEY, id);
  }, []);

  const setThemeFromPC = useCallback(
    (pcTheme: string | null | undefined) => {
      if (!syncWithPC) return;
      const next = phoneThemeForPcTheme(pcTheme);
      if (!next || next === themeId) return; // unknown PC theme → keep the current palette
      setThemeIdState(next);
      // Remember it: the next launch starts on the PC's theme even before the socket connects.
      void AsyncStorage.setItem(STORAGE_KEY, next);
    },
    [syncWithPC, themeId],
  );

  const setSyncWithPC = useCallback(
    (enabled: boolean) => {
      setSyncWithPCState(enabled);
      void AsyncStorage.setItem(SYNC_KEY, enabled ? '1' : '0');
      if (enabled) void AsyncStorage.setItem(STORAGE_KEY, themeId);
    },
    [themeId],
  );

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      palette: theme.palette,
      themes: THEMES,
      setTheme,
      setThemeFromPC,
      isDark,
      syncWithPC,
      setSyncWithPC,
    }),
    [theme, setTheme, setThemeFromPC, isDark, syncWithPC, setSyncWithPC],
  );

  // Nothing before hydration: the tree would paint once in the wrong palette and rebuild.
  if (!hydrated) return null;

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within ThemeProvider');
  }
  return ctx;
}

const IGNORE_PC_THEME = (_pcTheme: string | null | undefined) => undefined;

/**
 * `setThemeFromPC` without requiring a provider.
 *
 * The socket lives inside `BridgeProvider`, which tests and the e2e harness mount on its own; there
 * is no ThemeProvider then, and a theme frame must not crash the bridge — it is simply ignored.
 */
export function useThemeFromPC(): (pcTheme: string | null | undefined) => void {
  const ctx = useContext(ThemeContext);
  return ctx ? ctx.setThemeFromPC : IGNORE_PC_THEME;
}

// Hook for the common case: just the palette (replaces `import { colors } from '../theme'`).
export function usePalette(): Palette & { isDark: boolean } {
  const { palette, isDark } = useTheme();
  return useMemo(() => ({ ...palette, isDark }), [palette, isDark]);
}

/**
 * `useThemedStyles(makeStyles)` — a `StyleSheet` that follows the palette.
 *
 * Screens used to build one module-level sheet from the static `colors`, so a theme switch could not
 * repaint them. Pass a module-level factory instead:
 *
 *   const makeStyles = (colors: Palette) => StyleSheet.create({ … });
 *   const styles = useThemedStyles(makeStyles);
 *
 * The factory runs once per palette object, never per render: the palette object only changes when
 * the theme does (it is memoised in the provider).
 */
export function useThemedStyles<T>(makeStyles: (colors: Palette) => T): T {
  const { palette } = useTheme();
  return useMemo(() => makeStyles(palette), [makeStyles, palette]);
}
