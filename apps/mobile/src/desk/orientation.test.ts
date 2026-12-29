import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { holdLandscape, lockPortrait, restoreTarget, type Lock, type OrientationPort } from './orientation';

const settle = () => new Promise((r) => setImmediate(r));

/** A port that remembers the lock and every call; `gate` holds `current()` back to test the release race. */
function fakePort(initial: Lock | 'other', opts: { failLock?: boolean; failCurrent?: boolean } = {}) {
  const calls: string[] = [];
  let lock: Lock | 'other' = initial;
  let open: () => void = () => {};
  let gated = false;
  let gate: Promise<void> = Promise.resolve();
  const port: OrientationPort = {
    async current() {
      calls.push('current');
      await gate;
      if (opts.failCurrent) throw new Error('no module');
      return lock;
    },
    async lock(l) {
      calls.push(`lock:${l}`);
      if (opts.failLock) throw new Error('no module');
      lock = l;
    },
  };
  return {
    port,
    calls,
    get lock() {
      return lock;
    },
    hold() {
      gated = true;
      gate = new Promise<void>((r) => {
        open = () => r();
      });
    },
    release() {
      if (gated) open();
    },
  };
}

describe('restore target', () => {
  it('portrait and landscape come back as they were; unlocked/unknown becomes the app portrait', () => {
    assert.equal(restoreTarget('portrait'), 'portrait');
    assert.equal(restoreTarget('landscape'), 'landscape');
    assert.equal(restoreTarget('other'), 'portrait');
  });
});

describe('desk landscape lock (mount / unmount)', () => {
  it('mount: asks for the landscape lock; unmount: restores the previous (portrait) lock', async () => {
    const f = fakePort('portrait');
    const release = holdLandscape(f.port);
    await settle();
    assert.equal(f.lock, 'landscape');
    await release();
    assert.equal(f.lock, 'portrait');
    assert.deepEqual(f.calls, ['current', 'lock:landscape', 'lock:portrait']);
  });

  it('an unlocked start (app opened on the desk after a reboot) goes back to portrait, not to "free"', async () => {
    const f = fakePort('other');
    const release = holdLandscape(f.port);
    await settle();
    assert.equal(f.lock, 'landscape');
    await release();
    assert.equal(f.lock, 'portrait');
  });

  it('a release before the lock was applied never locks landscape and changes nothing', async () => {
    const f = fakePort('portrait');
    f.hold();
    const release = holdLandscape(f.port);
    const done = release(); // desk left at once, `current()` has not answered yet
    f.release();
    await done;
    assert.equal(f.lock, 'portrait');
    assert.deepEqual(f.calls, ['current']);
  });

  it('releasing twice restores once', async () => {
    const f = fakePort('portrait');
    const release = holdLandscape(f.port);
    await settle();
    await release();
    await release();
    assert.equal(f.calls.filter((c) => c === 'lock:portrait').length, 1);
  });

  it('a failing native module is swallowed: no throw, nothing to restore', async () => {
    const f = fakePort('portrait', { failLock: true });
    const release = holdLandscape(f.port);
    await settle();
    await release();
    assert.deepEqual(f.calls, ['current', 'lock:landscape']);
    const g = fakePort('portrait', { failCurrent: true });
    const releaseG = holdLandscape(g.port);
    await settle();
    await releaseG();
    assert.equal(g.lock, 'portrait'); // `current()` failed, the lock still applied; restore falls back to portrait
    assert.deepEqual(g.calls, ['current', 'lock:landscape', 'lock:portrait']);
  });

  it('lockPortrait locks portrait and swallows errors', async () => {
    const f = fakePort('other');
    await lockPortrait(f.port);
    assert.equal(f.lock, 'portrait');
    await lockPortrait(fakePort('other', { failLock: true }).port);
  });
});
