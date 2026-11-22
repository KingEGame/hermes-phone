import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LIMITS, TOPIC_ANSWER, TOPIC_EVENT, TOPIC_STATUS } from './outbox';
import { FakeClock, INSTALL_ID, SqliteTestDb, makeOutbox } from './testkit';
import { eventFrame, validateFrame } from './protocol';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const statusPayload = (n = 0) => ({ battery: { pct: 50 + n, charging: false }, sensors_on: { mic: false, camera: false, sensors: false }, config_version: 1 });
const MIN = 60_000;

describe('node outbox: write-before-send and ids', () => {
  it('writes the row first; seq is strictly increasing and the id is n-<install8>-<seq>', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    const a = await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    const b = await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    assert.ok(a && b);
    assert.equal(a.seq, 1);
    assert.equal(b.seq, 2);
    assert.equal(a.id, 'n-3f9c1c2e-000001');
    assert.equal(b.id, 'n-3f9c1c2e-000002');
    const rows = await o.after(0);
    assert.deepEqual(rows.map((r) => r.id), [a.id, b.id]);
    // the stored row is a valid wire frame
    validateFrame(eventFrame(rows[0]!, false), 'node->gw');
  });

  it('install_id is created once and survives reopening the same database file', async () => {
    const path = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'node-outbox-')), 'o.db');
    const clock = new FakeClock();
    const first = await makeOutbox(clock, new SqliteTestDb(path));
    assert.equal(first.installId(), INSTALL_ID);
    await first.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());

    // A second open with a different generator must keep the stored id and the rows, and continue the seq.
    const { NodeOutbox } = await import('./outbox');
    const again = new NodeOutbox(new SqliteTestDb(path), { newInstallId: () => 'ffffffff-0000-0000-0000-000000000000', now: () => clock.now() });
    await again.open();
    assert.equal(again.installId(), INSTALL_ID);
    const next = await again.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    assert.equal(next?.seq, 2);
    assert.equal((await again.after(0)).length, 2);
  });

  it('seq never goes back after every row was acked', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    assert.equal(await o.ack(2), 2);
    const c = await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    assert.equal(c?.seq, 3);
    assert.equal((await o.stats()).lastSeq, 3);
  });

  it('a crash between INSERT and the id UPDATE is repaired on open', async () => {
    const db = new SqliteTestDb();
    const clock = new FakeClock();
    const o = await makeOutbox(clock, db);
    await db.run(`INSERT INTO node_outbox (id, install_id, topic, ts, payload, created) VALUES ('tmp-1-0', ?, ?, 1, '{}', 1)`, [INSTALL_ID, TOPIC_EVENT]);
    await o.open();
    const rows = await o.after(0);
    assert.equal(rows[0]!.id, `n-3f9c1c2e-${String(rows[0]!.seq).padStart(6, '0')}`);
  });
});

describe('node outbox: ack and replay', () => {
  it('cumulative ack deletes rows up to seq and no further', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    for (let i = 0; i < 5; i++) await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    await o.ack(3);
    assert.deepEqual((await o.after(0)).map((r) => r.seq), [4, 5]);
    await o.ack(99);
    assert.deepEqual(await o.after(0), []);
  });

  it('replay order is ascending seq, and `after` resumes where a send stopped', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    await o.append(TOPIC_ANSWER, { question_id: 'q', choice: 'a', option_index: 0, answered_ms: clock.now() }, clock.now());
    await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    assert.deepEqual((await o.after(0)).map((r) => r.seq), [1, 2, 3]);
    assert.deepEqual((await o.after(1)).map((r) => r.seq), [2, 3]);
  });

  it('collapse: only the newest status survives a replay start', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    for (let i = 0; i < 4; i++) {
      await o.append(TOPIC_STATUS, statusPayload(i), clock.now());
      await clock.advance(1000);
    }
    await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    const dropped = await o.prepareReplay(clock.now());
    assert.equal(dropped, 3);
    const rows = await o.after(0);
    assert.deepEqual(rows.map((r) => [r.topic, r.seq]), [[TOPIC_STATUS, 4], [TOPIC_EVENT, 5]]);
    assert.equal((rows[0]!.payload as { battery: { pct: number } }).battery.pct, 53);
  });

  it('a status older than 10 minutes is dropped, even the newest', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    await o.append(TOPIC_STATUS, statusPayload(), clock.now());
    await clock.advance(10 * MIN + 1);
    await o.prepareReplay(clock.now());
    assert.deepEqual(await o.after(0), []);
  });

  it('events: 24 h expiry and a 100-row cap (newest kept)', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now()); // seq 1, will be 25 h old
    await clock.advance(25 * 60 * MIN);
    for (let i = 0; i < 3; i++) await o.append(TOPIC_EVENT, { kind: 'thermal', status: `s${i}` }, clock.now());
    await o.prepareReplay(clock.now());
    assert.deepEqual((await o.after(0)).map((r) => r.seq), [2, 3, 4]);

    const o2 = await makeOutbox(clock);
    for (let i = 0; i < 130; i++) await o2.append(TOPIC_EVENT, { kind: 'thermal', status: `s${i}` }, clock.now());
    const rows = await o2.after(0, 1000);
    assert.equal(rows.length, LIMITS.maxEvents); // trimmed on append already
    assert.equal(rows[rows.length - 1]!.seq, 130);
    assert.equal(rows[0]!.seq, 31);
  });

  it('answers: dropped at replay once 20 minutes old, kept while younger', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    await o.append(TOPIC_ANSWER, { question_id: 'old', choice: 'a', option_index: 0, answered_ms: clock.now() }, clock.now());
    await clock.advance(15 * MIN);
    await o.append(TOPIC_ANSWER, { question_id: 'young', choice: 'a', option_index: 0, answered_ms: clock.now() }, clock.now());
    await clock.advance(6 * MIN); // old is 21 min, young is 6
    await o.prepareReplay(clock.now());
    assert.deepEqual((await o.after(0)).map((r) => (r.payload as { question_id: string }).question_id), ['young']);
  });
});

describe('node outbox: capacity', () => {
  it('holds 500 rows; a new status evicts the oldest status, not an event', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    for (let i = 0; i < LIMITS.maxRows - 1; i++) await o.append(TOPIC_STATUS, statusPayload(i % 40), clock.now());
    assert.equal((await o.stats()).pending, LIMITS.maxRows);
    const added = await o.append(TOPIC_STATUS, statusPayload(), clock.now());
    assert.ok(added);
    const st = await o.stats();
    assert.equal(st.pending, LIMITS.maxRows);
    const rows = await o.after(0, 1000);
    assert.equal(rows[0]!.topic, TOPIC_EVENT, 'the event is still there');
    assert.equal(rows[1]!.seq, 3, 'status seq 2 was the one evicted');
  });

  it('answers are never dropped for capacity, and a status is refused when only answers fill the box', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    for (let i = 0; i < LIMITS.maxRows; i++) {
      const r = await o.append(TOPIC_ANSWER, { question_id: `q${i}`, choice: 'a', option_index: 0, answered_ms: clock.now() }, clock.now());
      assert.ok(r, `answer ${i}`);
    }
    // 500 answers, no room: a further answer is still stored …
    const extra = await o.append(TOPIC_ANSWER, { question_id: 'qx', choice: 'a', option_index: 0, answered_ms: clock.now() }, clock.now());
    assert.ok(extra);
    assert.equal((await o.stats()).pending, LIMITS.maxRows + 1);
    // … and a status or an event cannot displace an answer: refused.
    assert.equal(await o.append(TOPIC_STATUS, statusPayload(), clock.now()), null);
    assert.equal(await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now()), null);
    assert.equal((await o.stats()).pending, LIMITS.maxRows + 1);
  });

  it('a full box evicts statuses before events for an incoming answer', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    for (let i = 0; i < 100; i++) await o.append(TOPIC_EVENT, { kind: 'thermal', status: `s${i}` }, clock.now());
    for (let i = 0; i < LIMITS.maxRows - 100; i++) await o.append(TOPIC_STATUS, statusPayload(i % 40), clock.now());
    const a = await o.append(TOPIC_ANSWER, { question_id: 'q', choice: 'a', option_index: 0, answered_ms: clock.now() }, clock.now());
    assert.ok(a);
    const rows = await o.after(0, 1000);
    assert.equal(rows.filter((r) => r.topic === TOPIC_EVENT).length, 100);
    assert.equal(rows.length, LIMITS.maxRows);
  });

  it('stats: pending, lastSeq and the age of the oldest row', async () => {
    const clock = new FakeClock();
    const o = await makeOutbox(clock);
    assert.deepEqual(await o.stats(clock.now()), { pending: 0, lastSeq: 0, oldestAgeS: 0 });
    await o.append(TOPIC_EVENT, { kind: 'unlocked' }, clock.now());
    await clock.advance(90_000);
    assert.deepEqual(await o.stats(clock.now()), { pending: 1, lastSeq: 1, oldestAgeS: 90 });
  });
});
