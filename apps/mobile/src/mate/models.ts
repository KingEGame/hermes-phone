/**
 * Getting the model file onto the phone — the decisions, none of the IO. The owner's PC offers `*.gguf` files
 * (`GET /v1/models/local`); the app downloads one over Wi-Fi in ranged chunks into `<name>.part`, so a dropped link or a
 * killed app resumes at the last full chunk instead of at zero, then checks the finished file's size and md5 against
 * what the PC listed. The IO (HTTP, file handle, md5) is a {@link ModelIO}; `models.device.ts` binds it to
 * expo-file-system and the tests bind it to memory.
 */
import type { LocalModelFile } from '../bridge/types';

/** One ranged request. Small enough to retry cheaply, big enough that 1 GB is ~30 requests. */
export const CHUNK_BYTES = 32 * 1024 * 1024;
/** Free space kept beyond the file itself (the app must keep working while the model sits next to its data). */
export const SPACE_MARGIN_BYTES = 300 * 1024 * 1024;
/** One chunk is retried this many times before the download reports a failure (the part file keeps what it has). */
export const CHUNK_RETRIES = 3;

/** The model the spike measured, else the smallest file (the phone is weak: smaller is safer than larger). */
export function chooseModel(items: readonly LocalModelFile[]): LocalModelFile | null {
  if (!items.length) return null;
  const rec = items.find((i) => i.recommended);
  if (rec) return rec;
  return [...items].sort((a, b) => a.size - b.size)[0];
}

export interface LocalFileInfo {
  name: string;
  size: number;
  md5: string | null;
}

/** Is the phone's copy the very file the PC offers? (Same name, size and md5.) */
export function isCurrent(local: LocalFileInfo | null, remote: LocalModelFile): boolean {
  return !!local && local.name === remote.name && local.size === remote.size && !!local.md5 && local.md5.toLowerCase() === remote.md5.toLowerCase();
}

export const partName = (name: string): string => `${name}.part`;

export interface Chunk {
  start: number;
  /** Inclusive, as in an HTTP `Range` header. */
  end: number;
}

/** The chunks still to fetch when `have` bytes are already on disk. `have` is rounded down to a whole byte count in range. */
export function remainingChunks(total: number, have: number, chunk: number = CHUNK_BYTES): Chunk[] {
  const out: Chunk[] = [];
  for (let start = Math.max(0, Math.min(have, total)); start < total; start += chunk) {
    out.push({ start, end: Math.min(start + chunk, total) - 1 });
  }
  return out;
}

export const rangeHeader = (c: Chunk): string => `bytes=${c.start}-${c.end}`;

export function enoughSpace(freeBytes: number, total: number, have: number): boolean {
  return freeBytes >= Math.max(0, total - have) + SPACE_MARGIN_BYTES;
}

export function sizeLabel(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} ГБ`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} МБ`;
}

export type ModelStatus =
  | { kind: 'none' }
  | { kind: 'offered'; file: LocalModelFile }
  | { kind: 'downloading'; file: LocalModelFile; got: number }
  | { kind: 'verifying'; file: LocalModelFile }
  | { kind: 'ready'; name: string; size: number }
  | { kind: 'error'; message: string; file?: LocalModelFile };

export function statusLine(s: ModelStatus): string {
  switch (s.kind) {
    case 'none':
      return 'Модели нет на телефоне. Положите .gguf в папку local_models на ПК и обновите список.';
    case 'offered':
      return `На ПК есть ${s.file.name} (${sizeLabel(s.file.size)}).`;
    case 'downloading':
      return `Скачивание: ${sizeLabel(s.got)} из ${sizeLabel(s.file.size)} (${Math.min(100, Math.floor((s.got / Math.max(1, s.file.size)) * 100))} %).`;
    case 'verifying':
      return 'Проверяю файл…';
    case 'ready':
      return `Готово: ${s.name} (${sizeLabel(s.size)}).`;
    default:
      return s.message;
  }
}

/** The IO a download needs. Everything async that can fail is here, so the driver below is deterministic. */
export interface ModelIO {
  /** Bytes already in `<name>.part` (0 when there is none). */
  partSize(): number;
  /** Free bytes in app storage. */
  freeBytes(): number;
  /** Fetch `chunk` and append it to the part file (which must be exactly `chunk.start` bytes long). */
  appendChunk(chunk: Chunk, signal?: AbortSignal): Promise<void>;
  /** Throw the part file away. */
  discardPart(): void;
  /** Size and md5 of the part file. */
  inspectPart(): { size: number; md5: string | null };
  /** Move the part file into place as the model (replaces an older one). */
  promote(): void;
}

export class DownloadError extends Error {
  constructor(
    readonly code: 'space' | 'aborted' | 'chunk' | 'size' | 'md5',
    message: string,
  ) {
    super(message);
    this.name = 'DownloadError';
  }
}

export interface DownloadOptions {
  signal?: AbortSignal;
  onProgress?: (got: number) => void;
  chunkBytes?: number;
  retries?: number;
}

/**
 * Download `file` through `io`: resume the part file, fetch the rest chunk by chunk (each retried), verify size and md5,
 * promote. A part that fails verification is thrown away ONCE and fetched again from zero; a second failure is an error
 * (the PC's file or the link is bad, and looping would burn the owner's battery and traffic).
 */
export async function downloadModel(file: LocalModelFile, io: ModelIO, opts: DownloadOptions = {}): Promise<void> {
  const chunkBytes = opts.chunkBytes ?? CHUNK_BYTES;
  const retries = opts.retries ?? CHUNK_RETRIES;
  for (let pass = 0; pass < 2; pass += 1) {
    let have = io.partSize();
    if (have > file.size) {
      io.discardPart();
      have = 0;
    }
    if (!enoughSpace(io.freeBytes(), file.size, have)) {
      throw new DownloadError('space', `Не хватает места: нужно ещё ${sizeLabel(file.size - have + SPACE_MARGIN_BYTES)}.`);
    }
    opts.onProgress?.(have);
    for (const chunk of remainingChunks(file.size, have, chunkBytes)) {
      let lastErr: unknown;
      let done = false;
      for (let attempt = 0; attempt <= retries && !done; attempt += 1) {
        if (opts.signal?.aborted) throw new DownloadError('aborted', 'Скачивание остановлено.');
        try {
          await io.appendChunk(chunk, opts.signal);
          done = true;
        } catch (err) {
          lastErr = err;
          if (opts.signal?.aborted) throw new DownloadError('aborted', 'Скачивание остановлено.');
          // A failed append may have left a torn tail: the next attempt must start where the last good chunk ended.
          if (io.partSize() !== chunk.start) io.discardPart();
          if (io.partSize() !== chunk.start) throw new DownloadError('chunk', 'Файл на телефоне повреждён, начну заново.');
        }
      }
      if (!done) throw new DownloadError('chunk', `Не удалось скачать часть файла: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
      opts.onProgress?.(chunk.end + 1);
    }
    const seen = io.inspectPart();
    if (seen.size === file.size && seen.md5 && seen.md5.toLowerCase() === file.md5.toLowerCase()) {
      io.promote();
      return;
    }
    io.discardPart();
    if (pass === 1) {
      throw new DownloadError(seen.size === file.size ? 'md5' : 'size', 'Файл скачался с ошибкой дважды. Проверьте файл на ПК и связь.');
    }
  }
}
