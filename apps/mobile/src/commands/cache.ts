/** Last registry the PC answered with, kept for this app session — pure state, no I/O. */

import type { SlashCommand } from '../bridge/types';

export interface CachedCommands {
  items: SlashCommand[];
  /** When the PC answered — the offline banner says how old the list is. */
  at: number;
}

let last: CachedCommands | null = null;

export function rememberCommands(items: SlashCommand[], at = Date.now()): CachedCommands {
  last = { items, at };
  return last;
}

/** The previous answer, or null when this session has not seen the registry yet. */
export function cachedCommands(): CachedCommands | null {
  return last;
}

/** Tests only: forget the session cache. */
export function forgetCommands(): void {
  last = null;
}
