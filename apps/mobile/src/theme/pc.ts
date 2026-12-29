/**
 * PC → phone theme ids.
 *
 * The PC's dashboard ships its own themes (`hermes_cli/web_server_dashboard._BUILTIN_DASHBOARD_THEMES`:
 * Hermes Teal, Nous Blue, Midnight, Ember, Mono, Cyberpunk, Rosé, …). This app ships four palettes.
 * The bridge sends the PC's id — never a palette — so the phone decides what to paint: the table
 * below maps every known PC theme onto the nearest palette (light stays light, dark stays dark),
 * and `phoneThemeForPcTheme` returns `null` for a name it has never seen so the app keeps the theme
 * the owner already chose instead of silently jumping to the default palette.
 *
 * Keep in sync with the PC side if a dashboard theme is added or renamed.
 */
import { THEME_IDS, type ThemeId } from './registry';

/** PC dashboard theme id → the local palette that stands in for it. */
export const PC_THEME_MAP: Readonly<Record<string, ThemeId>> = {
  // Dark teal on near-black — the canonical Hermes look. Nord is the cool dark palette here.
  default: 'nord',
  // The same theme with bigger type and roomier spacing: same colours, same palette.
  'default-large': 'nord',
  // Light, vivid blue accents on cream.
  'nous-blue': 'solarized',
  // Deep blue-violet, cool accents.
  midnight: 'dracula',
  // Warm crimson and bronze.
  ember: 'dracula',
  // Clean grayscale.
  mono: 'nord',
  // Neon green on black — matrix terminal.
  cyberpunk: 'dracula',
  // Soft pink and warm ivory.
  rose: 'solarized',
};

/**
 * The palette to apply for a theme id coming from the PC.
 *
 * A local id travelling the same wire (a phone theme picked on this device) passes through
 * unchanged, so the resolver is safe to call for any frame. Unknown ids resolve to `null`:
 * the caller must keep the current palette rather than fall back to the first one.
 */
export function phoneThemeForPcTheme(pcTheme: string | null | undefined): ThemeId | null {
  const id = (pcTheme ?? '').trim();
  if (!id) return null;
  if (THEME_IDS.includes(id)) return id;
  return PC_THEME_MAP[id] ?? null;
}

/** True when the PC theme is one this build can render (used by tests and diagnostics). */
export function isKnownPcTheme(pcTheme: string | null | undefined): boolean {
  return phoneThemeForPcTheme(pcTheme) !== null;
}

/**
 * The PC theme to store when this phone's palette is picked with «Sync with PC» on.
 *
 * `POST /v1/theme` only accepts an id the PC actually offers, so a local palette name (`nord`,
 * `dracula`, …) would be rejected by a stock PC. Each entry is a PC theme that maps back to the
 * same palette above — the pick round-trips: the PC answers `theme.changed` with this id, the phone
 * maps it to the palette the owner just chose, and nothing jumps.
 *
 * `default` (the light Hermes look) has no dark/light twin on the PC, so it is absent: a pick of it
 * stays on the phone and the settings screen says so instead of writing a look the PC cannot offer.
 * For the same reason no entry targets the PC id `default`: that id is also this build's light
 * palette, and `phoneThemeForPcTheme` passes local ids through first, so a PC answering `default`
 * would repaint the phone light instead of the palette that was written.
 */
export const PHONE_TO_PC_THEME: Readonly<Partial<Record<ThemeId, string>>> = {
  nord: 'mono',           // clean dark grayscale — the nearest unshadowed dark theme
  dracula: 'midnight',    // deep blue-violet, cool accents
  solarized: 'nous-blue', // light, blue accents on cream
};

/**
 * The PC id for a local palette, or `null` when the PC has no theme this palette stands in for.
 * Unknown local ids also resolve to `null` — never a guess.
 */
export function pcThemeForPhoneTheme(phoneTheme: string | null | undefined): string | null {
  const id = (phoneTheme ?? '').trim();
  if (!id) return null;
  return PHONE_TO_PC_THEME[id] ?? null;
}
