/**
 * `ModelIO` over expo-file-system, plus the folder the model lives in. Not unit-tested (native): the resume/verify
 * decisions are `downloadModel` in `models.ts`.
 *
 * Layout: `<document dir>/mate/<name>` is the model, `<name>.part` the download in progress. Each ranged chunk is
 * fetched into `<name>.chunk` by the native downloader (TLS pinned to the PC's root CA like every other call of the
 * app), then appended to the part file through a file handle; the md5 of the finished file is computed natively.
 */
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import type { BridgeClient } from '../bridge/client';
import type { LocalModelFile } from '../bridge/types';
import { rangeHeader, partName, type Chunk, type LocalFileInfo, type ModelIO } from './models';

const COPY_BYTES = 4 * 1024 * 1024;

export function modelDir(): Directory {
  const dir = new Directory(Paths.document, 'mate');
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
}

export const modelFile = (name: string): File => new File(modelDir(), name);

/** The installed model (any `.gguf` in the folder), or null. md5 only when asked: it reads the whole file. */
export function installedModel(name: string | null, withMd5 = false): LocalFileInfo | null {
  if (!name) return null;
  const f = modelFile(name);
  if (!f.exists) return null;
  return { name, size: f.size, md5: withMd5 ? f.md5 : null };
}

export function removeModel(name: string): void {
  for (const n of [name, partName(name), `${name}.chunk`]) {
    const f = modelFile(n);
    if (f.exists) f.delete();
  }
}

export function deviceModelIO(client: BridgeClient, file: LocalModelFile): ModelIO {
  const dir = modelDir();
  const part = new File(dir, partName(file.name));
  const chunkFile = new File(dir, `${file.name}.chunk`);
  const final = new File(dir, file.name);
  const src = client.localModelSource(file.name);
  return {
    partSize: () => (part.exists ? part.size : 0),
    freeBytes: () => Paths.availableDiskSpace,
    async appendChunk(chunk: Chunk, signal?: AbortSignal) {
      if (chunkFile.exists) chunkFile.delete();
      await File.downloadFileAsync(src.uri, chunkFile, {
        headers: { ...src.headers, Range: rangeHeader(chunk) },
        idempotent: true,
        signal,
      });
      if (chunkFile.size !== chunk.end - chunk.start + 1) throw new Error(`chunk ${chunk.start}: got ${chunkFile.size} bytes`);
      if (!part.exists) part.create();
      const out = part.open(FileMode.Append);
      const inp = chunkFile.open(FileMode.ReadOnly);
      try {
        for (let left = chunkFile.size; left > 0; ) {
          const bytes = inp.readBytes(Math.min(COPY_BYTES, left));
          out.writeBytes(bytes);
          left -= bytes.length;
        }
      } finally {
        inp.close();
        out.close();
        if (chunkFile.exists) chunkFile.delete();
      }
    },
    discardPart() {
      if (part.exists) part.delete();
      if (chunkFile.exists) chunkFile.delete();
    },
    inspectPart: () => ({ size: part.exists ? part.size : 0, md5: part.exists ? part.md5 : null }),
    promote() {
      if (final.exists) final.delete();
      part.move(final);
    },
  };
}
