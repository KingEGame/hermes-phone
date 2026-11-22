/**
 * Slash-command reference — grouping, search and "what a tap copies", pure and unit-tested.
 *
 * The rows come from the PC's own registry (`GET /v1/commands`), so the reference screen offers
 * exactly what the desktop's `/` popover offers — no second list to keep in sync.
 */
import type { SlashCommand } from '../bridge/types';

export interface CommandGroup {
  category: string;
  commands: SlashCommand[];
}

/** Commands the registry leaves uncategorised land here instead of vanishing. */
export const OTHER_CATEGORY = 'Other';

/**
 * What a tap puts on the clipboard: `/name ` with a trailing space.
 *
 * The argument template is shown next to the name and never pasted: the registry's `argsHint` is a
 * hint (`[model] [--provider name]`), and substituting it would send placeholders to the agent.
 * The trailing space leaves the caret where the argument goes.
 */
export function commandInsertText(command: SlashCommand): string {
  return `/${command.name} `;
}

/** Tapping a subcommand chip: `/worktree list ` — a real argument, so it is copied as typed. */
export function subcommandInsertText(command: SlashCommand, sub: string): string {
  return `/${command.name} ${sub} `;
}

/** Query as the user typed it: `  /Mod ` and `mod` mean the same thing. */
export function normalizeQuery(query: string): string {
  return query.trim().replace(/^\/+/, '').toLowerCase();
}

function namesOf(command: SlashCommand): string[] {
  return [command.name, ...(command.aliases ?? [])];
}

function matches(command: SlashCommand, q: string): boolean {
  if (!q) return true;
  return (
    namesOf(command).some((n) => n.toLowerCase().includes(q)) ||
    (command.description ?? '').toLowerCase().includes(q)
  );
}

/** Commands whose name, alias or description contains the query. Empty query keeps registry order. */
export function filterCommands(commands: readonly SlashCommand[], query: string): SlashCommand[] {
  const q = normalizeQuery(query);
  const rows = commands.filter((c) => matches(c, q));
  if (!q) return rows;
  // Name/alias hits before description-only hits, alphabetical inside each — deterministic.
  const rank = (c: SlashCommand) => (namesOf(c).some((n) => n.toLowerCase().startsWith(q)) ? 0 : 1);
  return rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Group in first-seen category order (the registry's own order), skipping nothing. */
export function groupCommands(commands: readonly SlashCommand[]): CommandGroup[] {
  const order: string[] = [];
  const byCategory = new Map<string, SlashCommand[]>();
  for (const command of commands) {
    const category = (command.category ?? '').trim() || OTHER_CATEGORY;
    let bucket = byCategory.get(category);
    if (!bucket) {
      bucket = [];
      byCategory.set(category, bucket);
      order.push(category);
    }
    bucket.push(command);
  }
  return order.map((category) => ({ category, commands: byCategory.get(category)! }));
}

/** What the screen renders: search first, then the surviving rows under their categories. */
export function searchCommands(commands: readonly SlashCommand[], query: string): CommandGroup[] {
  return groupCommands(filterCommands(commands, query));
}

/** «12 из 103» — the count line under the search field. */
export function countLabel(total: number, shown: number): string {
  return shown === total ? `${total}` : `${shown} of ${total}`;
}
