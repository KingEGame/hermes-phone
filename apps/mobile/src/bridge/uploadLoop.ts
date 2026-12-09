/**
 * The upload loop of one recording, with its I/O injected (so it runs under `node --test`).
 *
 * The server's offset is the truth: the app can die after a PATCH the client did not record, and after a reboot the
 * resume always starts from a non-zero offset. So before every chunk after the first the loop asks the server where
 * it is, and the chunk is read from THAT offset — reading the local offset and sending it at the server's would
 * silently corrupt the file (the checksum covers the wrong bytes, and the server accepts them).
 */
import { OUTBOX_CHUNK_BYTES } from './outboxContract';

export interface UploadIo {
  /** The server's current offset (tus HEAD). */
  head(): Promise<number>;
  readChunk(offset: number, length: number): Promise<Uint8Array>;
  sha256(bytes: Uint8Array): Promise<string>;
  patch(bytes: Uint8Array, offset: number, chunkSha256: string): Promise<void>;
  /** Persist the confirmed offset so a crash resumes from here. */
  saveOffset(offset: number): Promise<void>;
}

/** Send `[startOffset, size)` in chunks; returns the final offset (`size` when complete). */
export async function uploadFrom(
  startOffset: number,
  size: number,
  io: UploadIo,
  chunkBytes: number = OUTBOX_CHUNK_BYTES,
): Promise<number> {
  let offset = startOffset;
  while (offset < size) {
    if (offset > 0) {
      const serverOffset = await io.head();
      if (serverOffset !== offset) {
        offset = serverOffset;
        await io.saveOffset(offset);
        if (offset >= size) break;
      }
    }
    const end = Math.min(offset + chunkBytes, size);
    const bytes = await io.readChunk(offset, end - offset);
    await io.patch(bytes, offset, await io.sha256(bytes));
    offset = end;
    await io.saveOffset(offset);
  }
  return offset;
}
