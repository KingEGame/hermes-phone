/** Theme registry — список доступных тем с метаданными для UI */
import { defaultPalette } from './palettes/default';
import { draculaPalette } from './palettes/dracula';
import { nordPalette } from './palettes/nord';
import { solarizedPalette } from './palettes/solarized';

import type { Palette } from './palettes/default';

export interface ThemeMeta {
  id: string;
  name: string;
  description: string;
  previewColors: [string, string, string]; // bg, accent, surface для превью
  isDark: boolean;
  palette: Palette;
}

export const THEMES: readonly ThemeMeta[] = [
  {
    id: 'default',
    name: 'Default',
    description: 'Спокойная светлая тема (текущая)',
    previewColors: ['#f4f5f7', '#1e6b4a', '#ffffff'],
    isDark: false,
    palette: defaultPalette,
  },
  {
    id: 'dracula',
    name: 'Dracula',
    description: 'Популярная тёмная тема',
    previewColors: ['#282a36', '#50fa7b', '#44475a'],
    isDark: true,
    palette: draculaPalette,
  },
  {
    id: 'nord',
    name: 'Nord',
    description: 'Чистая арктическая тёмная тема',
    previewColors: ['#2e3440', '#88c0d0', '#3b4252'],
    isDark: true,
    palette: nordPalette,
  },
  {
    id: 'solarized',
    name: 'Solarized Light',
    description: 'Классическая светлая тема',
    previewColors: ['#fdf6e3', '#268bd2', '#eee8d5'],
    isDark: false,
    palette: solarizedPalette,
  },
] as const;

export const THEME_IDS = THEMES.map(t => t.id) as readonly string[];
export type ThemeId = (typeof THEME_IDS)[number];

export function getTheme(id: string): ThemeMeta {
  return THEMES.find(t => t.id === id) ?? THEMES[0];
}

export function isDarkTheme(id: string): boolean {
  return getTheme(id).isDark;
}