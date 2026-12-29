import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ARC_PERIOD_MS,
  ARC_STALE_PERIOD_MS,
  STALE_HEARTBEAT_SECONDS,
  arcLayers,
  arcOffset,
  arcState,
  clockSkew,
  coarseElapsed,
  elapsedLabel,
  pcNowSeconds,
  ringPerimeter,
  runClockLabel,
  runStart,
} from './arc';

const NOW = 1_800_000_000; // PC clock, epoch seconds

describe('arcState — which cards animate', () => {
  it('a running card with a fresh heartbeat is running', () => {
    assert.equal(arcState({ status: 'running', assignee: 'mate-dev', last_heartbeat_at: NOW - 30 }, '', NOW), 'running');
  });

  it('no heartbeat for more than 120 s is stale; exactly 120 s is not', () => {
    const task = (age: number) => ({ status: 'running', assignee: 'a', last_heartbeat_at: NOW - age });
    assert.equal(arcState(task(STALE_HEARTBEAT_SECONDS), '', NOW), 'running');
    assert.equal(arcState(task(STALE_HEARTBEAT_SECONDS + 1), '', NOW), 'stale');
  });

  it('a running card that never wrote a heartbeat is NOT stale (older workers)', () => {
    assert.equal(arcState({ status: 'running', assignee: 'a', last_heartbeat_at: null }, '', NOW), 'running');
    assert.equal(arcState({ status: 'running', assignee: 'a' }, '', NOW), 'running');
  });

  it('triage and review are queued; ready is queued only when someone can pick it up', () => {
    assert.equal(arcState({ status: 'triage', assignee: null }, '', NOW), 'queued');
    assert.equal(arcState({ status: 'review', assignee: null }, '', NOW), 'queued');
    assert.equal(arcState({ status: 'ready', assignee: 'mate-dev' }, '', NOW), 'queued');
    assert.equal(arcState({ status: 'ready', assignee: null }, 'default', NOW), 'queued');
    assert.equal(arcState({ status: 'ready', assignee: null }, '', NOW), null);
  });

  it('every other column is still', () => {
    for (const status of ['todo', 'blocked', 'scheduled', 'done', 'archived', 'weird']) {
      assert.equal(arcState({ status, assignee: 'a', last_heartbeat_at: NOW - 999 }, 'x', NOW), null, status);
    }
  });

  it('uses the clock it is given — a fast phone cannot make a healthy card stale', () => {
    const beat = NOW - 10;
    const phoneNowMs = (NOW + 600) * 1000; // phone is ten minutes ahead
    const skew = clockSkew(NOW, phoneNowMs);
    assert.equal(arcState({ status: 'running', assignee: 'a', last_heartbeat_at: beat }, '', pcNowSeconds(phoneNowMs, skew)), 'running');
  });
});

describe('clock skew', () => {
  it('is the PC clock minus the phone clock, and cancels out', () => {
    const phone = 1_800_000_500_000;
    const skew = clockSkew(NOW, phone);
    assert.equal(skew, NOW * 1000 - phone);
    assert.equal(pcNowSeconds(phone, skew), NOW);
    // five seconds later on the phone is five seconds later on the PC
    assert.equal(pcNowSeconds(phone + 5000, skew), NOW + 5);
  });

  it('is zero when the bridge sends no usable `now`', () => {
    for (const bad of [undefined, null, 0, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(clockSkew(bad as number | null | undefined, 1_800_000_000_000), 0, String(bad));
    }
  });
});

describe('run clock', () => {
  it('buckets like the desktop: s, m, h, d, floored', () => {
    assert.deepEqual(coarseElapsed(0), { unit: 's', value: 0 });
    assert.deepEqual(coarseElapsed(34_900), { unit: 's', value: 34 });
    assert.deepEqual(coarseElapsed(60_000), { unit: 'm', value: 1 });
    assert.deepEqual(coarseElapsed(3 * 60_000 + 59_000), { unit: 'm', value: 3 });
    assert.deepEqual(coarseElapsed(3_600_000), { unit: 'h', value: 1 });
    assert.deepEqual(coarseElapsed(49 * 3_600_000), { unit: 'd', value: 2 });
  });

  it('never goes negative or NaN', () => {
    assert.deepEqual(coarseElapsed(-5000), { unit: 's', value: 0 });
    assert.deepEqual(coarseElapsed(Number.NaN), { unit: 's', value: 0 });
  });

  it('elapsedLabel is «34s» and null without a start', () => {
    assert.equal(elapsedLabel(NOW - 34, NOW), '34s');
    assert.equal(elapsedLabel(NOW - 125, NOW), '2m');
    assert.equal(elapsedLabel(null, NOW), null);
    assert.equal(elapsedLabel(undefined, NOW), null);
    assert.equal(elapsedLabel(0, NOW), null);
  });

  it('ticks from the CURRENT run, falling back to started_at (older bridge)', () => {
    assert.equal(runStart({ current_run_started_at: NOW - 20, started_at: NOW - 9000 }), NOW - 20);
    assert.equal(runStart({ current_run_started_at: null, started_at: NOW - 9000 }), NOW - 9000);
    assert.equal(runStart({}), null);
  });

  it('reads «работает · 34s»', () => {
    assert.equal(runClockLabel({ current_run_started_at: NOW - 34 }, NOW, 'работает'), 'работает · 34s');
    assert.equal(runClockLabel({}, NOW, 'работает'), null);
  });

  it('ticks forward as the PC clock advances', () => {
    const task = { current_run_started_at: NOW - 34 };
    assert.equal(runClockLabel(task, NOW + 30, 'работает'), 'работает · 1m');
  });
});

describe('ring geometry', () => {
  it('perimeter of a rounded rectangle', () => {
    // 100×40, r 10: straight parts 2·80 + 2·20, corners one full circle
    assert.ok(Math.abs(ringPerimeter(100, 40, 10) - (160 + 40 + 2 * Math.PI * 10)) < 1e-9);
    // r = 0 is a plain rectangle
    assert.equal(ringPerimeter(100, 40, 0), 280);
  });

  it('clamps an oversized radius to a stadium / circle', () => {
    assert.ok(Math.abs(ringPerimeter(100, 40, 999) - (2 * (100 - 40) + 2 * Math.PI * 20)) < 1e-9);
    assert.ok(Math.abs(ringPerimeter(40, 40, 999) - 2 * Math.PI * 20) < 1e-9);
  });

  it('is zero-safe', () => {
    assert.equal(ringPerimeter(0, 0, 10), 0);
    assert.equal(ringPerimeter(-5, -5, 10), 0);
  });
});

describe('arc layers — the comet', () => {
  const P = 800;
  const layers = arcLayers(P);

  it('three dashes, faintest longest, and the pattern period is the whole perimeter', () => {
    assert.equal(layers.length, 3);
    for (const l of layers) assert.ok(Math.abs(l.dash[0] + l.dash[1] - P) < 1e-9, 'period = perimeter, or the lap would drift');
    assert.deepEqual(layers.map((l) => l.opacity), [0.16, 0.4, 1]);
    assert.ok(layers[0].dash[0] > layers[1].dash[0] && layers[1].dash[0] > layers[2].dash[0]);
  });

  it('the lit span is about 30 % of the border, like the desktop 110° highlight', () => {
    assert.ok(Math.abs(layers[0].dash[0] / P - 0.3) < 1e-9);
  });

  it('all layers END at the same head: start + length is shared', () => {
    for (const head of [0, 1, 123.4, 799, 800, 1700]) {
      const ends = layers.map((l) => {
        // dash starts where phase 0 lies: path position -offset (mod P); the end is that plus the length
        const start = (((-arcOffset(l, head, P)) % P) + P) % P;
        return (start + l.dash[0]) % P;
      });
      const wrapped = ((head % P) + P) % P;
      for (const end of ends) assert.ok(Math.abs(end - wrapped) < 1e-6, `head ${head}: ${end} vs ${wrapped}`);
    }
  });

  it('a full lap returns every layer to where it began', () => {
    for (const l of layers) assert.ok(Math.abs(arcOffset(l, 0, P) - arcOffset(l, P, P)) < 1e-9);
  });

  it('degenerate perimeters do not produce NaN or negative dashes', () => {
    for (const p of [0, 1, 2]) {
      for (const l of arcLayers(p)) {
        assert.ok(l.dash.every((n) => Number.isFinite(n) && n >= 0), String(p));
      }
    }
  });
});

describe('arc timing', () => {
  it('running laps in 2.2 s, a stale card crawls in 6 s (desktop kanban.css)', () => {
    assert.equal(ARC_PERIOD_MS, 2200);
    assert.equal(ARC_STALE_PERIOD_MS, 6000);
  });
});
