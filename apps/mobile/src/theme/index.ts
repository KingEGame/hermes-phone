/** Theme system — single entry point.
 *
 * Colours only ever come from a hook: `usePalette()` for one-off values and
 * `useThemedStyles(makeStyles)` for a `StyleSheet` that follows the theme. The old static
 * `colors` export is gone — it froze the default palette into every sheet that imported it,
 * so a theme switch could not repaint those screens.
 */
export { spacing, radii, type, weight, lineHeight } from './tokens';

export type { Palette } from './palettes/default';

export { THEMES, THEME_IDS, type ThemeId, type ThemeMeta, getTheme, isDarkTheme } from './registry';
export { ThemeProvider, useTheme, useThemeFromPC, usePalette, useThemedStyles } from './ThemeContext';
export { PC_THEME_MAP, phoneThemeForPcTheme, isKnownPcTheme, PHONE_TO_PC_THEME, pcThemeForPhoneTheme } from './pc';
