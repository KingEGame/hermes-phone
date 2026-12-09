/**
 * The recording upload outbox (`outbox.ts`): an uploaded file stays on the phone for 24 h after the ack,
 * then `pruneAcked` removes the file and its row (decision #85).
 *
 * `outbox.ts` binds to expo-sqlite / expo-file-system / expo-crypto, which do not load under node. The
 * test therefore redirects those three imports to small stubs (node:sqlite for the database, an in-memory
 * file map, node:crypto for the digest), so the real SQL and the real upload path run.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { before, describe, it } from 'node:test';
import type { BridgeClient } from './client';

type Outbox = typeof import('./outbox');

const files = new Map<string, Buffer>();
(globalThis as Record<string, unknown>).__outboxTestFiles = files;

const STUBS: Record<string, string> = {
  'expo-file-system': `
    const files = globalThis.__outboxTestFiles;
    export const EncodingType = { Base64: 'base64', UTF8: 'utf8' };
    export async function getInfoAsync(p) { return { exists: files.has(p) }; }
    export async function readAsStringAsync(p, o = {}) {
      const b = files.get(p);
      if (!b) throw new Error('ENOENT ' + p);
      const start = o.position ?? 0;
      const end = o.length !== undefined ? start + o.length : b.length;
      return Buffer.from(b.subarray(start, end)).toString('base64');
    }
    export async function deleteAsync(p, o = {}) {
      if (!files.has(p)) { if (o.idempotent) return; throw new Error('ENOENT ' + p); }
      files.delete(p);
    }`,
  'expo-crypto': `
    import { createHash } from 'node:crypto';
    export const CryptoDigestAlgorithm = { SHA256: 'SHA256' };
    export async function digest(_alg, data) {
      const h = createHash('sha256').update(Buffer.from(data)).digest();
      return h.buffer.slice(h.byteOffset, h.byteOffset + h.byteLength);
    }`,
  'expo-sqlite': `
    import { DatabaseSync } from 'node:sqlite';
    export async function openDatabaseAsync() {
      const db = new DatabaseSync(':memory:');
      return {
        execAsync: async (sql) => { db.exec(sql); },
        runAsync: async (sql, ...params) => {
          const r = db.prepare(sql).run(...params);
          return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
        },
        getFirstAsync: async (sql, ...params) => db.prepare(sql).get(...params) ?? null,
        getAllAsync: async (sql, ...params) => db.prepare(sql).all(...params),
      };
    }`,
};

// Stubs are written once to a temp dir: tsx's loader cannot read data: URLs.
const stubDir = mkdtempSync(join(tmpdir(), 'outbox-test-stubs-'));
const stubUrls = new Map<string, string>();
for (const [name, src] of Object.entries(STUBS)) {
  const file = join(stubDir, `${name}.mjs`);
  writeFileSync(file, src);
  stubUrls.set(name, pathToFileURL(file).href);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = stubUrls.get(specifier);
    if (url !== undefined) return { url, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE = 1_800_000_000_000;

let ob: Outbox;
let now = BASE;

before(async () => {
  ob = await import('./outbox');
});

/** A client whose tus create answers "already complete" (the server has the file). */
function completedClient(): BridgeClient {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ uploadId: 'u-test', offset: 0, complete: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  return { baseUrl: 'http://pc.test', token: 'test-token', fetchImpl } as unknown as BridgeClient;
}

async function enqueueFile(recordingId: string, content: string): Promise<string> {
  const path = `/recordings/${recordingId}.m4a`;
  const bytes = Buffer.from(content);
  files.set(path, bytes);
  await ob.enqueueUpload(recordingId, path, `sha-${recordingId}`, bytes.length, BASE);
  return path;
}

describe('recording outbox: file lifetime after the ack', () => {
  it('keeps the file on the phone right after the ack (it is not deleted at once)', async (t) => {
    now = BASE;
    t.mock.method(Date, 'now', () => now);
    const path = await enqueueFile('rec-keep', 'audio-a');

    const result = await ob.processQueue(completedClient());

    assert.deepEqual(result, { ok: 1, fail: 0 });
    assert.equal(files.has(path), true, 'the acked file must stay until ack + 24 h');
  });

  it('removes the acked file and its row only after 24 h since the ack', async (t) => {
    now = BASE;
    t.mock.method(Date, 'now', () => now);
    const path = await enqueueFile('rec-ttl', 'audio-b');
    await ob.processQueue(completedClient()); // acked at BASE
    assert.equal(files.has(path), true);

    now = BASE + DAY_MS - 1_000;
    assert.equal(await ob.pruneAcked(), 0, 'nothing is due inside the 24 h window');
    assert.equal(files.has(path), true, 'still inside the 24 h window');

    now = BASE + DAY_MS + 1_000;
    const removed = await ob.pruneAcked();
    assert.ok(removed >= 1, 'the acked row is due after 24 h');
    assert.equal(files.has(path), false, 'the file is deleted after 24 h');
    assert.equal(await ob.pruneAcked(), 0, 'the row is gone too, so nothing is due again');
  });
});
