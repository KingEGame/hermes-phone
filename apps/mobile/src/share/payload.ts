/**
 * Android share-sheet payload → what the Share screen sends.
 *
 * The native module (`modules/hermes-share`) hands over the raw intent as plain data:
 * `{ id, text, subject, files: [{uri, name, mime, size}], receivedAt }`. Files are already
 * copied into the app cache there (content:// grants die with the activity), so this layer only
 * validates, de-duplicates and applies the bridge's own per-message caps. Pure and unit-tested:
 * every rejection is a sentence the screen can show instead of a silent drop.
 */
import type { Attachment } from '../bridge/types';

/** Same caps the bridge enforces on one message (10 parts, 25 MB total). */
export const MAX_SHARE_FILES = 10;
export const MAX_SHARE_BYTES = 25 * 1024 * 1024;

export interface ShareFile {
  uri: string;
  name: string;
  mime: string;
  size: number | null;
}

export interface SharePayload {
  /** Stable per intent — the Share screen and the intake store de-duplicate on it. */
  id: string;
  text: string;
  subject: string;
  files: ShareFile[];
  receivedAt: number;
  /** Files dropped before sending, one human sentence per reason. */
  dropped: string[];
}

const asString = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
};

/** Mime from the file name, so a shared photo without a type still uploads as an image. */
export function guessMime(name: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/** One native file entry → a file we can upload, or null when it has no usable address. */
export function shareFile(raw: unknown): ShareFile | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const uri = asString(o.uri);
  // Only local copies the module made: a bare path or an http URL is not something we upload.
  if (!/^(file|content):\/\//i.test(uri)) return null;
  const name = asString(o.name) || decodeURIComponent(uri.split('/').pop() ?? '') || 'shared';
  const mime = asString(o.mime) || guessMime(name);
  const size =
    typeof o.size === 'number' && Number.isFinite(o.size) && o.size >= 0 ? Math.round(o.size) : null;
  return { uri, name, mime, size };
}

/**
 * Raw intent → payload. Null when the intent carried nothing (an empty share).
 * Over-limit files are dropped here, with the reason kept in `dropped` for the screen.
 */
export function parseSharePayload(raw: unknown): SharePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const text = asString(o.text);
  const subject = asString(o.subject);
  const receivedAt =
    typeof o.receivedAt === 'number' && Number.isFinite(o.receivedAt) ? Math.round(o.receivedAt) : Date.now();
  const id = asString(o.id) || `share_${receivedAt.toString(36)}`;

  const files: ShareFile[] = [];
  const dropped: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  const input = Array.isArray(o.files) ? o.files : [];

  for (const item of input) {
    const f = shareFile(item);
    if (!f) {
      dropped.push('файл без адреса пропущен');
      continue;
    }
    if (seen.has(f.uri)) continue;
    if (files.length >= MAX_SHARE_FILES) {
      dropped.push(`не больше ${MAX_SHARE_FILES} файлов за сообщение — лишние отброшены`);
      break;
    }
    if (f.size != null) {
      if (f.size > MAX_SHARE_BYTES) {
        dropped.push(`«${f.name}» больше 25 МБ — не отправлен`);
        continue;
      }
      if (total + f.size > MAX_SHARE_BYTES) {
        dropped.push(`файлы вместе больше 25 МБ — «${f.name}» не отправлен`);
        continue;
      }
    }
    seen.add(f.uri);
    files.push(f);
    total += f.size ?? 0;
  }

  if (!text && !subject && files.length === 0) return null;
  return { id, text, subject, files, receivedAt, dropped: [...new Set(dropped)] };
}

/** What actually goes in the message: the shared text, or the subject as its caption. */
export function shareText(p: SharePayload): string {
  return (p.text || p.subject).trim();
}

/** Share files as bridge attachments (same shape the pickers produce). */
export function shareAttachments(p: SharePayload): Attachment[] {
  return p.files.map((f) => ({ uri: f.uri, name: f.name, mime: f.mime, size: f.size }));
}

/** Human size for the file rows; empty for an unknown size. */
export function fileSize(n: number | null): string {
  if (n == null || n <= 0) return '';
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} КБ`;
  return `${(n / 1024 / 1024).toFixed(1)} МБ`;
}

/** First useful line — the screen's title for the shared item. */
export function shareTitle(p: SharePayload): string {
  const first = (shareText(p) || p.files[0]?.name || '').split('\n')[0].trim();
  return first.length > 80 ? `${first.slice(0, 79)}…` : first;
}

/** «текст · 2 файла» — one line for the preview header. */
export function shareLine(p: SharePayload): string {
  const parts: string[] = [];
  if (shareText(p)) parts.push('текст');
  if (p.files.length === 1) parts.push('1 файл');
  else if (p.files.length > 1) parts.push(`${p.files.length} файла`);
  return parts.join(' · ');
}
