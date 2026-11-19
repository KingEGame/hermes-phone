/**
 * Which file a tool call points at, and how it should be shown. Pure — unit-tested.
 *
 * A tool row carries the model's JSON arguments as a string (clipped by the PC to ~1.5 KB, so it
 * may be cut mid-value). We only offer "Open" for absolute paths (`/…`, `~/…`): a relative path
 * means different things on the PC and cannot be resolved from the phone.
 */

/** Keys whose string value is a file path, most specific first. */
const PATH_KEYS = [
  'path',
  'file_path',
  'filepath',
  'filePath',
  'file',
  'filename',
  'image_path',
  'imagePath',
  'image',
  'target',
  'dest',
  'destination',
  'output',
  'source_path',
  'src',
];

const IMAGE_SUFFIXES = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic', '.heif', '.avif'];

/** Absolute or `~`-anchored path, nothing else. */
export function normalizePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim().replace(/^file:\/\//, '').replace(/\\/g, '/');
  if (!t || t.startsWith('http://') || t.startsWith('https://')) return null;
  if (!(t.startsWith('/') || t.startsWith('~/'))) return null;
  const parts = t.split('/').filter((p) => p.length > 0);
  if (parts.length < 2) return null; // "/" or "~" alone is not a file
  return t;
}

/** The path a tool call's arguments name, or null when they name none. */
export function toolPath(args: string | null | undefined): string | null {
  if (!args || !args.trim()) return null;
  const parsed = parseArgs(args);
  if (parsed) {
    for (const key of PATH_KEYS) {
      const hit = normalizePath(lookup(parsed, key));
      if (hit) return hit;
    }
    // Any absolute string under a path-ish key (tools invent their own names).
    for (const [key, value] of Object.entries(parsed)) {
      if (!/path|file|image/i.test(key)) continue;
      const hit = normalizePath(value);
      if (hit) return hit;
    }
    return null; // valid JSON, no file: do not guess from the raw text
  }
  // Clipped arguments are not JSON — still look for `"<key>": "<value>"` in the raw text.
  const re = new RegExp(`"(?:${PATH_KEYS.join('|')})"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'gi');
  for (const m of args.matchAll(re)) {
    const hit = normalizePath(unescapeJson(m[1] ?? ''));
    if (hit) return hit;
  }
  return null;
}

export function isImagePath(path: string | null | undefined): boolean {
  if (!path) return false;
  const lower = path.toLowerCase();
  return IMAGE_SUFFIXES.some((s) => lower.endsWith(s));
}

/** Last path segment, for the sheet's title. */
export function fileName(path: string): string {
  const clean = path.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const i = clean.lastIndexOf('/');
  return (i >= 0 ? clean.slice(i + 1) : clean) || path;
}

function parseArgs(args: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(args);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Top-level value, then one nested object (`{"input": {…}}`) — deep enough for real tool args. */
function lookup(obj: Record<string, unknown>, key: string): unknown {
  const wanted = key.toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === wanted) return v;
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k, inner] of Object.entries(v as Record<string, unknown>)) {
        if (k.toLowerCase() === wanted) return inner;
      }
    }
  }
  return undefined;
}

function unescapeJson(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    // Truncated `\uXXXX` or another partial escape: unescape what we can, keep the rest as-is.
    return raw.replace(/\\(["\\/])/g, '$1');
  }
}
