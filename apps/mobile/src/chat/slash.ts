/** Slash-command matching for the composer palette — pure, unit-tested. */
import type { SlashCommand } from '../bridge/types';

export interface ParsedDraft {
  /** Text after the leading `/` (command name plus anything typed). */
  token: string;
  /** The command name typed (without slash), '' for a bare `/`. */
  name: string;
  /** True once a space was typed — the next token is an argument. */
  inArgs: boolean;
  argToken: string;
}

/** Parse a draft into "which command am I typing": null when this is not a slash draft. */
export function parseDraft(draft: string): ParsedDraft | null {
  if (!draft.startsWith('/') || draft.includes('\n')) return null;
  const body = draft.slice(1);
  const space = body.indexOf(' ');
  if (space === -1) return { token: body, name: body, inArgs: false, argToken: '' };
  const name = body.slice(0, space);
  const rest = body.slice(space + 1);
  const argToken = rest.trim().split(/\s+/)[0] ?? '';
  return { token: body, name, inArgs: true, argToken };
}

export interface SlashRow {
  command: SlashCommand;
  /** Subcommand this row inserts, when the palette is completing arguments. */
  sub?: string;
  /** The draft this row produces when tapped. */
  insert: string;
}

/** Rows for the palette: matching commands, or one command's matching subcommands. */
export function matchCommands(
  commands: SlashCommand[],
  parsed: ParsedDraft | null,
  limit = 7,
): SlashRow[] {
  if (!parsed) return [];
  const q = parsed.token.toLowerCase();
  if (!parsed.inArgs) {
    const rows: SlashRow[] = [];
    for (const c of commands) {
      const names = [c.name, ...(c.aliases ?? [])];
      const hit =
        names.some((n) => n.toLowerCase().startsWith(q)) ||
        (q.length > 1 && c.description.toLowerCase().includes(q));
      if (hit) rows.push({ command: c, insert: `/${c.name} ` });
    }
    // Prefix matches first, then alphabetical — deterministic, so tests can assert order.
    rows.sort(
      (a, b) =>
        Number(b.command.name.toLowerCase().startsWith(q)) - Number(a.command.name.toLowerCase().startsWith(q)) ||
        a.command.name.localeCompare(b.command.name),
    );
    return rows.slice(0, limit);
  }
  const command = commands.find(
    (c) => c.name === parsed.name || (c.aliases ?? []).includes(parsed.name),
  );
  if (!command?.subcommands?.length) return [];
  const arg = parsed.argToken.toLowerCase();
  return command.subcommands
    .filter((s) => s.toLowerCase().startsWith(arg))
    .slice(0, limit)
    .map((sub) => ({ command, sub, insert: `/${command.name} ${sub} ` }));
}
