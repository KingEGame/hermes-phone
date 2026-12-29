/**
 * The upload loop (`uploadLoop.ts`): what is sent, from which offset, and what is recorded. The resume-after-reboot
 * case (the server is ahead of, or behind, the client's recorded offset) is the one the old code got wrong.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { uploadFrom, type UploadIo } from './uploadLoop';

/** A fake server that keeps the bytes it was sent, plus a recorder of every call. */
function fakeIo(size: number, serverOffset: number) {
  const file = new Uint8Array(size).map((_, i) => i % 251);
  let server = serverOffset;
  const calls: string[] = [];
  const saved: number[] = [];
  const received = new Uint8Array(size);
  const io: UploadIo = {
    async head() {
      calls.push('head');
      return server;
    },
    async readChunk(offset, length) {
      calls.push(`read@${offset}+${length}`);
      return file.slice(offset, offset + length);
    },
    async sha256(bytes) {
      return `h${bytes.length}`;
    },
    async patch(bytes, offset, chunkSha256) {
      calls.push(`patch@${offset}+${bytes.length}`);
      assert.equal(chunkSha256, `h${bytes.length}`);
      // The server only takes a chunk at its own offset.
      assert.equal(offset, server, 'PATCH must go to the server offset');
      received.set(bytes, offset);
      server = offset + bytes.length;
    },
    async saveOffset(offset) {
      saved.push(offset);
    },
  };
  return { io, calls, saved, received, file, server: () => server };
}

describe('uploadFrom', () => {
  it('a fresh upload sends in chunks; the server is asked before every chunk after the first', async () => {
    const f = fakeIo(10, 0);
    const end = await uploadFrom(0, 10, f.io, 4);
    assert.equal(end, 10);
    assert.deepEqual(f.calls, [
      'read@0+4', 'patch@0+4',
      'head', 'read@4+4', 'patch@4+4',
      'head', 'read@8+2', 'patch@8+2',
    ]);
    assert.deepEqual(f.saved, [4, 8, 10]);
    assert.deepEqual(f.received, f.file);
  });

  it('after a reboot the chunk is read at the SERVER offset, not at the recorded one', async () => {
    // The client recorded 4, but the server already has 8: a PATCH was lost before the offset was saved.
    const f = fakeIo(10, 8);
    const end = await uploadFrom(4, 10, f.io, 4);
    assert.equal(end, 10);
    assert.equal(f.calls[0], 'head');
    assert.equal(f.calls[1], 'read@8+2', 'must not re-send from the stale offset 4');
    assert.ok(!f.calls.includes('read@4+4'));
    assert.deepEqual(f.saved[0], 8, 'the corrected offset is saved first');
    assert.deepEqual(f.received.slice(8), f.file.slice(8));
  });

  it('a server that is already complete gets no PATCH', async () => {
    const f = fakeIo(10, 10);
    const end = await uploadFrom(4, 10, f.io, 4);
    assert.equal(end, 10);
    assert.deepEqual(f.calls, ['head']);
    assert.deepEqual(f.saved, [10]);
  });

  it('a server that is behind the recorded offset makes the client resend from the server offset', async () => {
    const f = fakeIo(10, 2);
    await uploadFrom(4, 10, f.io, 4);
    assert.equal(f.calls[1], 'read@2+4');
    assert.deepEqual(f.received.slice(2), f.file.slice(2));
  });

  it('the default chunk size is the one the native resume uses (4 MiB)', async () => {
    const f = fakeIo(5, 0);
    await uploadFrom(0, 5, f.io);
    assert.deepEqual(f.calls, ['read@0+5', 'patch@0+5']);
  });
});
