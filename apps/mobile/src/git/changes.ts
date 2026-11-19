/**
 * The «Изменения» view: what a `git status` row and a unified diff look like on a phone. Pure —
 * unit-tested in Node. Everything here formats what the PC already computed; the app never runs
 * git itself and never writes to a repository.
 */
import type { GitDiff, GitFileChange, GitFileStatus, GitStatus } from '../bridge/types';

/** How a file's letter is coloured: new, gone, edited, moved, or a conflict that needs a human. */
export type ChangeTone = 'added' | 'deleted' | 'modified' | 'renamed' | 'conflict';

export function statusTone(status: GitFileStatus): ChangeTone {
  switch (status) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
    case 'C':
      return 'renamed';
    case 'U':
      return 'conflict';
    default:
      return 'modified';
  }
}

/** One row's second line: where it came from, or that git does not track it yet. */
export function changeHint(file: GitFileChange): string {
  if (file.old) return `from ${file.old}`;
  if (file.untracked) return 'new file, not added';
  if (file.staged) return 'staged';
  return '';
}

/** "3 modified · 1 deleted · 2 new" — the line under the branch header. */
export function changesSummary(st: GitStatus): string {
  const c = st.counts;
  const parts: string[] = [];
  if (c.modified) parts.push(`${c.modified} modified`);
  if (c.added) parts.push(`${c.added} added`);
  if (c.deleted) parts.push(`${c.deleted} deleted`);
  if (c.renamed) parts.push(`${c.renamed} renamed`);
  if (c.untracked) parts.push(`${c.untracked} new`);
  return parts.length ? parts.join(' · ') : 'No changes';
}

/** "hermes-phone-bridge · 8c2e77d · ↑1 ↓0" — what the phone knows about the checkout's place. */
export function branchLine(st: GitStatus): string {
  if (!st.repo) return 'Not a git repository';
  const parts = [st.branch ?? 'detached', st.head ?? 'no commits'];
  const base = parts.join(' · ');
  const distance: string[] = [];
  if (st.ahead) distance.push(`↑${st.ahead}`);
  if (st.behind) distance.push(`↓${st.behind}`);
  return distance.length ? `${base} · ${distance.join(' ')}` : base;
}

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'context';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

const META_PREFIXES = [
  'diff --git',
  'index ',
  'new file mode',
  'deleted file mode',
  'old mode',
  'new mode',
  'similarity index',
  'rename from',
  'rename to',
  'copy from',
  'copy to',
  'Binary files',
  '\\ No newline',
];

function lineKind(line: string): DiffLineKind {
  if (META_PREFIXES.some((p) => line.startsWith(p))) return 'meta';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+++') || line.startsWith('---')) return 'meta';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'context';
}

/** A unified diff body → coloured rows. A trailing newline never yields an empty last row. */
export function diffLines(body: string | null | undefined): DiffLine[] {
  const text = (body ?? '').replace(/\r\n/g, '\n');
  if (!text) return [];
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  return trimmed.split('\n').map((line) => ({ kind: lineKind(line), text: line }));
}

/** `+`/`-` characters in a `diff --stat` bar (git draws at most ~80 columns, so this is a shape). */
export function barCounts(bar: string): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const ch of bar) {
    if (ch === '+') added++;
    else if (ch === '-') deleted++;
  }
  return { added, deleted };
}

/** "2 files · +14 −3" for a diff's header, or "" when there is nothing to show. */
export function statSummary(diff: GitDiff | null): string {
  if (!diff || diff.stat.length === 0) return '';
  let added = 0;
  let deleted = 0;
  for (const row of diff.stat) {
    const c = barCounts(row.bar);
    added += c.added;
    deleted += c.deleted;
  }
  const files = `${diff.stat.length} ${diff.stat.length === 1 ? 'file' : 'files'}`;
  return `${files} · +${added} −${deleted}`;
}

/** Tool arguments that are a plain command string, most specific key first. */
const COMMAND_KEYS = ['command', 'cmd', 'script', 'shell', 'bash', 'argv', 'args'];

/** One shell segment that *starts* with `git …` (global flags allowed: `git -C /p --no-pager diff`). */
const GIT_SEGMENT = /^(?:sudo\s+)?git\s+(?:(?:-[A-Za-z]\s+\S+|--[\w-]+)\s+)*diff\b/;

export interface GitDiffTarget {
  /** The call ran `git diff` somewhere — worth offering its diff. */
  isDiff: boolean;
  /** The path the command named (`git diff -- src/a.py`), or null for the whole folder. */
  path: string | null;
}

const NOT_DIFF: GitDiffTarget = { isDiff: false, path: null };

/**
 * Read a tool call's arguments: did it run `git diff`, and did it name a file?
 *
 * Arguments arrive as the model's JSON string, clipped at ~1.5 KB, so both a parsed object and a
 * raw text fallback are handled. Only a command that *starts* with the git invocation counts — a
 * transcript that merely mentions "git diff" in prose must not grow a button.
 */
export function gitDiffTarget(args: string | null | undefined): GitDiffTarget {
  if (!args || !args.trim()) return NOT_DIFF;
  for (const command of commandStrings(args)) {
    const target = readCommand(command);
    if (target.isDiff) return target;
  }
  return NOT_DIFF;
}

function commandStrings(args: string): string[] {
  const out: string[] = [];
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(args);
  } catch {
    parsed = null;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const walk = (obj: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(obj)) {
        if (typeof value === 'string') {
          if (COMMAND_KEYS.includes(key.toLowerCase())) out.push(value);
        } else if (Array.isArray(value)) {
          const parts = value.filter((v): v is string => typeof v === 'string');
          if (parts.length) out.push(parts.join(' '));
        } else if (value && typeof value === 'object') {
          walk(value as Record<string, unknown>);
        }
      }
    };
    walk(parsed as Record<string, unknown>);
    if (out.length) return out;
  }
  // Clipped arguments are not JSON (the value may have no closing quote): read up to the quote
  // that is there, or to the end of the clipped string.
  const re = /"(?:command|cmd|script|shell|bash)"\s*:\s*"((?:[^"\\]|\\.)*?)(?:"|$)/gi;
  for (const m of args.matchAll(re)) {
    if (m[1]) out.push(m[1].replace(/\\(["\\/])/g, '$1'));
  }
  return out;
}

function readCommand(command: string): GitDiffTarget {
  for (const raw of command.split(/\s*(?:&&|\|\||[;|])\s*/)) {
    const segment = raw.replace(/\s+/g, ' ').trim();
    if (!GIT_SEGMENT.test(segment)) continue;
    const words = segment.split(' ').map(unquote);
    const diffAt = words.indexOf('diff');
    if (diffAt < 0) continue;
    let rest = words.slice(diffAt + 1);
    const dash = rest.indexOf('--');
    if (dash >= 0) rest = rest.slice(dash + 1);
    for (const word of rest) {
      if (!word || word.startsWith('-')) continue;
      if (!/[./]/.test(word)) continue;        // "HEAD", "main": not a path we can scope to
      return { isDiff: true, path: word };
    }
    return { isDiff: true, path: null };
  }
  return NOT_DIFF;
}

function unquote(word: string): string {
  return word.replace(/^['"]|['"]$/g, '');
}
