/**
 * Board view preferences that outlive the screen: «lanes by profile» and which columns the user
 * folded or opened by hand. Pure parsing only — a corrupt blob is the defaults; storage is
 * `prefsStore.ts` (kept apart so this file runs under plain node in tests).
 */
import type { CollapseOverrides } from './board';

export const BOARD_PREFS_KEY = 'kanban.board.view';

export interface BoardPrefs {
  lanesByProfile: boolean;
  collapsed: CollapseOverrides;
}

/** Phone default: Running grouped by profile — that is the point of looking at the board. */
export function defaultBoardPrefs(): BoardPrefs {
  return { lanesByProfile: true, collapsed: {} };
}

export function parseBoardPrefs(raw: string | null | undefined): BoardPrefs {
  if (!raw) return defaultBoardPrefs();
  try {
    const data = JSON.parse(raw) as { lanesByProfile?: unknown; collapsed?: unknown } | null;
    if (!data || typeof data !== 'object') return defaultBoardPrefs();
    const collapsed: CollapseOverrides = {};
    if (data.collapsed && typeof data.collapsed === 'object' && !Array.isArray(data.collapsed)) {
      for (const [name, value] of Object.entries(data.collapsed as Record<string, unknown>)) {
        if (typeof value === 'boolean') collapsed[name] = value;
      }
    }
    return {
      lanesByProfile: typeof data.lanesByProfile === 'boolean' ? data.lanesByProfile : defaultBoardPrefs().lanesByProfile,
      collapsed,
    };
  } catch {
    return defaultBoardPrefs();
  }
}

export function serializeBoardPrefs(prefs: BoardPrefs): string {
  return JSON.stringify({ lanesByProfile: prefs.lanesByProfile, collapsed: prefs.collapsed });
}
