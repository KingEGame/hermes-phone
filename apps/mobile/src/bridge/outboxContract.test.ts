/**
 * The native resume (OutboxResumeCore.kt) and the JS queue (outbox.ts) must agree on the database file, the table,
 * the states to resume and the chunk size. The Kotlin side is read as text: this fails the moment either side drifts.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OUTBOX_CHUNK_BYTES,
  OUTBOX_DB_DIR,
  OUTBOX_DB_NAME,
  OUTBOX_RESUMABLE_STATES,
  OUTBOX_TABLE,
} from './outboxContract';

const KOTLIN = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../modules/hermes-background/android/src/main/java/expo/modules/hermesbackground/OutboxResumeCore.kt',
);

function must(m: RegExpExecArray | null, what: string): RegExpExecArray {
  if (!m) throw new Error(`OutboxResumeCore.kt has no ${what}`);
  return m;
}

function kotlinString(src: string, name: string): string {
  return must(new RegExp(`const val ${name} = "([^"]*)"`).exec(src), `string constant ${name}`)[1];
}

describe('outbox contract with the native resume', () => {
  const src = readFileSync(KOTLIN, 'utf8');

  it('database directory, file and table are the ones expo-sqlite uses', () => {
    assert.equal(kotlinString(src, 'DB_DIR'), OUTBOX_DB_DIR);
    assert.equal(kotlinString(src, 'DB_NAME'), OUTBOX_DB_NAME);
    assert.equal(kotlinString(src, 'TABLE'), OUTBOX_TABLE);
  });

  it('the resumable states are the same set, in the same order', () => {
    // Anchored to the declaration line: the file's doc comment mentions the same text.
    const m = must(/^\s*val RESUMABLE_STATES = listOf\(([^)]*)\)/m.exec(src), 'RESUMABLE_STATES');
    const states = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    assert.deepEqual(states, [...OUTBOX_RESUMABLE_STATES]);
  });

  it('the chunk size is the same (4 MiB)', () => {
    const m = must(/const val CHUNK = (\d+) \* (\d+) \* (\d+)/.exec(src), 'CHUNK');
    assert.equal(Number(m[1]) * Number(m[2]) * Number(m[3]), OUTBOX_CHUNK_BYTES);
  });
});
