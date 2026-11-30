import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import type { LocalModelFile } from '../bridge/types';
import { BridgeClient } from '../bridge/client';
import {
  CHUNK_BYTES,
  DownloadError,
  SPACE_MARGIN_BYTES,
  chooseModel,
  downloadModel,
  enoughSpace,
  isCurrent,
  partName,
  rangeHeader,
  remainingChunks,
  sizeLabel,
  statusLine,
  type Chunk,
  type ModelIO,
} from './models';
import { pcReplyToSpeech, plainForSpeech } from './pcReply';

const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
const remote = (name: string, data: Buffer, extra: Partial<LocalModelFile> = {}): LocalModelFile => ({
  name,
  size: data.length,
  sha256: createHash('sha256').update(data).digest('hex'),
  md5: md5(data),
  modified: 1,
  recommended: false,
  ...extra,
});

/** A phone's storage and a PC's file, in memory. */
class MemIO implements ModelIO {
  part = Buffer.alloc(0);
  promoted: Buffer | null = null;
  free = 10 * 1024 ** 3;
  requests: Chunk[] = [];
  /** Per request number: throw, or corrupt the bytes. */
  failAt = new Map<number, 'throw' | 'torn'>();
  corruptFirstPass = false;
  discards = 0;
  constructor(readonly pc: Buffer) {}
  partSize() {
    return this.part.length;
  }
  freeBytes() {
    return this.free;
  }
  async appendChunk(chunk: Chunk) {
    this.requests.push(chunk);
    const n = this.requests.length;
    const mode = this.failAt.get(n);
    if (mode === 'throw') throw new Error('connection reset');
    let bytes = this.pc.subarray(chunk.start, chunk.end + 1);
    if (mode === 'torn') {
      this.part = Buffer.concat([this.part, bytes.subarray(0, 3)]);
      throw new Error('torn');
    }
    if (this.corruptFirstPass && this.discards === 0) bytes = Buffer.from(bytes).fill(0x41, 0, 1);
    assert.equal(this.part.length, chunk.start, 'append must start where the part file ends');
    this.part = Buffer.concat([this.part, bytes]);
  }
  discardPart() {
    this.discards += 1;
    this.part = Buffer.alloc(0);
  }
  inspectPart() {
    return { size: this.part.length, md5: md5(this.part) };
  }
  promote() {
    this.promoted = this.part;
    this.part = Buffer.alloc(0);
  }
}

const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

describe('models: choosing and recognising', () => {
  it('prefers the measured model, else the smallest', () => {
    const a = remote('big.gguf', Buffer.alloc(900));
    const b = remote('small.gguf', Buffer.alloc(100));
    const c = remote('Qwen3-1.7B-Q4_K_M.gguf', Buffer.alloc(500), { recommended: true });
    assert.equal(chooseModel([a, b, c])?.name, c.name);
    assert.equal(chooseModel([a, b])?.name, 'small.gguf');
    assert.equal(chooseModel([]), null);
  });

  it('a local copy is current only with the same name, size and md5', () => {
    const r = remote('m.gguf', data);
    assert.equal(isCurrent({ name: 'm.gguf', size: data.length, md5: md5(data).toUpperCase() }, r), true);
    assert.equal(isCurrent({ name: 'm.gguf', size: data.length - 1, md5: md5(data) }, r), false);
    assert.equal(isCurrent({ name: 'm.gguf', size: data.length, md5: 'x' }, r), false);
    assert.equal(isCurrent({ name: 'other.gguf', size: data.length, md5: md5(data) }, r), false);
    assert.equal(isCurrent({ name: 'm.gguf', size: data.length, md5: null }, r), false);
    assert.equal(isCurrent(null, r), false);
  });

  it('the model source carries the token and an encoded name; the lists go to the right routes', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(url);
      return new Response(JSON.stringify({ items: [], available: true, rev: 'r' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const c = new BridgeClient({ baseUrl: 'https://pc.example:8097', token: 'tok', fetchImpl });
    const src = c.localModelSource('Qwen3 1.7B/Q4.gguf');
    assert.equal(src.uri, 'https://pc.example:8097/v1/models/local/Qwen3%201.7B%2FQ4.gguf');
    assert.deepEqual(src.headers, { Authorization: 'Bearer tok' });
    assert.deepEqual(new BridgeClient({ baseUrl: 'https://pc.example:8097', fetchImpl }).localModelSource('a.gguf').headers, {});
    await c.localModels();
    await c.memoryUser();
    await c.memoryUser(15);
    assert.deepEqual(seen, ['https://pc.example:8097/v1/models/local', 'https://pc.example:8097/v1/memory/user', 'https://pc.example:8097/v1/memory/user?limit=15']);
  });

  it('names: the part file sits next to the model', () => assert.equal(partName('m.gguf'), 'm.gguf.part'));
});

describe('models: ranges and space', () => {
  it('chunks cover exactly the missing bytes, ends inclusive', () => {
    assert.deepEqual(remainingChunks(10, 0, 4), [{ start: 0, end: 3 }, { start: 4, end: 7 }, { start: 8, end: 9 }]);
    assert.deepEqual(remainingChunks(10, 4, 4), [{ start: 4, end: 7 }, { start: 8, end: 9 }]);
    assert.deepEqual(remainingChunks(10, 10, 4), []);
    assert.deepEqual(remainingChunks(10, 99, 4), []);
    assert.deepEqual(remainingChunks(10, -5, 4)[0], { start: 0, end: 3 });
    assert.equal(rangeHeader({ start: 10, end: 19 }), 'bytes=10-19');
    const gig = 1_100_000_000;
    const all = remainingChunks(gig, 0);
    assert.equal(all.length, Math.ceil(gig / CHUNK_BYTES));
    assert.equal(all[all.length - 1].end, gig - 1);
  });

  it('needs the rest of the file plus a margin free', () => {
    assert.equal(enoughSpace(1000 + SPACE_MARGIN_BYTES, 1000, 0), true);
    assert.equal(enoughSpace(999 + SPACE_MARGIN_BYTES, 1000, 0), false);
    assert.equal(enoughSpace(SPACE_MARGIN_BYTES + 100, 1000, 900), true);
  });

  it('human sizes and status lines', () => {
    assert.equal(sizeLabel(1_100_000_000), '1.0 ГБ');
    assert.equal(sizeLabel(50 * 1024 ** 2), '50 МБ');
    const f = remote('m.gguf', Buffer.alloc(2048));
    assert.match(statusLine({ kind: 'downloading', file: f, got: 1024 }), /50 %/);
    assert.match(statusLine({ kind: 'none' }), /local_models/);
    assert.match(statusLine({ kind: 'ready', name: 'm.gguf', size: 3 }), /Готово: m\.gguf/);
  });
});

describe('models: the download', () => {
  it('fetches in chunks, reports progress, verifies and promotes the file', async () => {
    const io = new MemIO(data);
    const progress: number[] = [];
    await downloadModel(remote('m.gguf', data), io, { chunkBytes: 400, onProgress: (n) => progress.push(n) });
    assert.deepEqual(io.requests, [{ start: 0, end: 399 }, { start: 400, end: 799 }, { start: 800, end: 999 }]);
    assert.deepEqual(progress, [0, 400, 800, 1000]);
    assert.deepEqual(io.promoted, data);
    assert.equal(io.part.length, 0);
  });

  it('resumes from the part file: only the missing bytes are requested', async () => {
    const io = new MemIO(data);
    io.part = Buffer.from(data.subarray(0, 400));
    await downloadModel(remote('m.gguf', data), io, { chunkBytes: 400 });
    assert.deepEqual(io.requests, [{ start: 400, end: 799 }, { start: 800, end: 999 }]);
    assert.deepEqual(io.promoted, data);
  });

  it('a dropped connection is retried on the same chunk', async () => {
    const io = new MemIO(data);
    io.failAt.set(2, 'throw');
    await downloadModel(remote('m.gguf', data), io, { chunkBytes: 400 });
    assert.deepEqual(io.requests.map((r) => r.start), [0, 400, 400, 800]);
    assert.deepEqual(io.promoted, data);
  });

  it('a torn append (some bytes written, then the error) is cleaned up before the retry', async () => {
    const io = new MemIO(data);
    io.failAt.set(1, 'torn');
    // the first chunk starts at 0: after the torn write the part has 3 bytes ≠ 0, so it is discarded and refetched
    await downloadModel(remote('m.gguf', data), io, { chunkBytes: 400 });
    assert.equal(io.discards, 1);
    assert.deepEqual(io.promoted, data);
  });

  it('gives up after the retries, keeping the part file for the next try', async () => {
    const io = new MemIO(data);
    for (const n of [2, 3, 4, 5]) io.failAt.set(n, 'throw');
    await assert.rejects(downloadModel(remote('m.gguf', data), io, { chunkBytes: 400, retries: 3 }), (e: unknown) => e instanceof DownloadError && e.code === 'chunk');
    assert.equal(io.part.length, 400);
    assert.equal(io.promoted, null);
    // and the next attempt continues from there
    io.failAt.clear();
    io.requests = [];
    await downloadModel(remote('m.gguf', data), io, { chunkBytes: 400 });
    assert.equal(io.requests[0].start, 400);
    assert.deepEqual(io.promoted, data);
  });

  it('a corrupted download is thrown away and fetched ONCE more', async () => {
    const io = new MemIO(data);
    io.corruptFirstPass = true;
    await downloadModel(remote('m.gguf', data), io, { chunkBytes: 500 });
    assert.equal(io.discards, 1);
    assert.deepEqual(io.promoted, data);
  });

  it('wrong md5 twice is an error, never a silently promoted bad model', async () => {
    const io = new MemIO(data);
    const lying = { ...remote('m.gguf', data), md5: '0'.repeat(32) };
    await assert.rejects(downloadModel(lying, io, { chunkBytes: 500 }), (e: unknown) => e instanceof DownloadError && e.code === 'md5');
    assert.equal(io.promoted, null);
    assert.equal(io.part.length, 0);
  });

  it('a part larger than the file (the PC file changed) starts over', async () => {
    const io = new MemIO(data);
    io.part = Buffer.alloc(5000, 1);
    await downloadModel(remote('m.gguf', data), io, { chunkBytes: 600 });
    assert.deepEqual(io.promoted, data);
  });

  it('refuses before downloading when the phone has no room', async () => {
    const io = new MemIO(data);
    io.free = 100;
    await assert.rejects(downloadModel(remote('m.gguf', data), io), (e: unknown) => e instanceof DownloadError && e.code === 'space');
    assert.equal(io.requests.length, 0);
  });

  it('stops when told to (the owner tapped cancel), keeping what is there', async () => {
    const io = new MemIO(data);
    const ctrl = new AbortController();
    const orig = io.appendChunk.bind(io);
    io.appendChunk = async (c) => {
      await orig(c);
      ctrl.abort();
    };
    await assert.rejects(downloadModel(remote('m.gguf', data), io, { chunkBytes: 400, signal: ctrl.signal }), (e: unknown) => e instanceof DownloadError && e.code === 'aborted');
    assert.equal(io.part.length, 400);
    assert.equal(io.promoted, null);
  });
});

describe('pcReply: what the PC says is read out short', () => {
  it('the first two sentences, no markdown, no links, no code', () => {
    const md = '## Готово\n\nСобрал **APK** и поставил на телефон. Версия `0.9.3`.\n\n```bash\nnpm run build\n```\n\nСмотри [отчёт](https://example.com/x). Ещё одно.';
    assert.equal(pcReplyToSpeech(md), 'ПК ответил: Готово. Собрал APK и поставил на телефон.');
    assert.equal(pcReplyToSpeech('Версия 0.9.3 собрана. Ставлю. Потом проверю.'), 'ПК ответил: Версия 0.9.3 собрана. Ставлю.');
  });

  it('nothing speakable → null (a reply that is only code stays silent)', () => {
    assert.equal(pcReplyToSpeech('```\ncode only\n```'), null);
    assert.equal(pcReplyToSpeech('   '), null);
    assert.equal(pcReplyToSpeech('https://example.com'), null);
  });

  it('is capped, even for one endless sentence', () => {
    const out = pcReplyToSpeech('слово '.repeat(200)) as string;
    assert.ok(out.length < 300, String(out.length));
  });

  it('lists lose their bullets, emoji disappear', () => {
    assert.equal(plainForSpeech('- один\n- два\n1. три ✅'), 'один два три');
  });
});
