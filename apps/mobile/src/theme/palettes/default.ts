/** Palette type — string values so different themes can have different literals */
export interface Palette {
  bg: string;
  surface: string;
  surfaceMuted: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  accentSoft: string;
  accentText: string;
  danger: string;
  warn: string;
  healthy: string;
  degraded: string;
  down: string;
  bubbleUser: string;
  identity: string;
  onDark: string;
  surfaceRaised: string;
  borderStrong: string;
  dangerSoft: string;
  dangerText: string;
  warnSoft: string;
  warnText: string;
  successSoft: string;
  successText: string;
  accentBorder: string;
  scrim: string;
  bubbleAssistant: string;
}

/** Default (current) — calm light theme */
export const defaultPalette: Palette = {
  bg: '#f4f5f7',
  surface: '#ffffff',
  surfaceMuted: '#eef0f3',
  border: '#e2e5ea',
  text: '#1a1c1e',
  muted: '#5f6368',
  accent: '#1e6b4a',
  accentSoft: '#e6f2ec',
  accentText: '#ffffff',
  danger: '#b3261e',
  warn: '#8f6000',
  healthy: '#1e6b4a',
  degraded: '#8f6000',
  down: '#b3261e',
  bubbleUser: '#f0f1f3',
  identity: '#2563eb',
  onDark: '#ffffff',
  surfaceRaised: '#f7f8fa',
  borderStrong: '#c5c9d0',
  dangerSoft: '#fdecea',
  dangerText: '#8c1d18',
  warnSoft: '#fff4e0',
  warnText: '#5c3e00',
  successSoft: '#e6f4ea',
  successText: '#0d5d2c',
  accentBorder: '#cfe6da',
  scrim: '#000000',
  bubbleAssistant: '#ffffff',
};