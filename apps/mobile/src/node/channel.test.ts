import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AUTH_RETRY_MS, DEDUPE_SIZE, DISABLED_RETRY_MS, HELLO_REPLY_TIMEOUT_MS, RATE_LIMIT_RETRY_MS } from './channel';
import { TOPIC_ANSWER, TOPIC_EVENT, TOPIC_STATUS } from './outbox';
import { CLOSE, validateFrame } from './protocol';
import { fixture, makeRig, settle, type Rig } from './testkit';

const S = 1000;

function express(r: Rig, busId: number, over: { ageMs?: number; expression?: string; id?: string } = {}) {
  const f = fixture('cmd.body.express');
  return {
    ...f,
    id: over.id ?? `bus:${busId}`,
    ref: { bus_id: busId },
    ts: r.clock.now() + r.ch.info().skewMs - (over.ageMs ?? 0),
    payload: { ...f.payload, expression: over.expression ?? 'thinking' },
  };
}

function ask(r: Rig, q: string, over: { id?: string; expiresInMs?: number; busId?: number; options?: string[] } = {}) {
  const f = fixture('cmd.owner.ask');
  const busId = over.busId ?? 9905;
  return {
    ...f,
    id: over.id ?? `bus:${busId}`,
    ref: { bus_id: busId },
    ts: r.ch.serverNow(),
    payload: { ...f.payload, question_id: q, options: over.options ?? ['Сейчас', 'Вечером'], expires_ms: r.ch.serverNow() + (over.expiresInMs ?? 20 * 60 * S) },
  };
}

async function started(opts: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const r = await makeRig(opts);
  await r.ch.start();
  await settle();
  return r;
}

async function live(opts: Parameters<typeof makeRig>[0] = {}, over: Record<string, unknown> = {}): Promise<Rig> {
  const r = await started(opts);
  await r.goLive(over);
  return r;
}

const calmReasons = (r: Rig) => r.face.filter((e) => e.type === 'calm').map((e) => (e as { reason: string }).reason);

describe('channel: hello → config → live', () => {
  it('sends node.hello first, with the token, install_id, Phase 1 capabilities and the cached config version', async () => {
    const r = await started();
    assert.equal(r.sockets.length, 1);
    assert.equal(r.sockets[0]!.url, 'wss://pc.local:8098/v1/node');
    r.sock().open();
    await settle();
    const hello = r.sock().sent[0];
    validateFrame(hello, 'node->gw');
    assert.equal(hello.type, 'node.hello');
    assert.equal(hello.token, 'tok-1');
    assert.equal(hello.node_id, 'pixel7');
    assert.equal(hello.install_id, '3f9c1c2e-6a52-4a87-9d0e-0a8e5b0f7a11');
    assert.deepEqual(hello.capabilities, ['face', 'notify', 'status']);
    assert.equal(hello.config_version, 0);
    assert.deepEqual(hello.outbox, { pending: 0, last_seq: 0 });
    assert.equal(hello.clock_ms, r.clock.now());
    assert.equal(r.sock().sent.length, 1, 'nothing else goes out before gw.hello');
    assert.equal(r.ch.info().kind, 'connecting');
  });

  it('config_version in the hello is the cached one', async () => {
    const r = await makeRig();
    r.cfg.saved = { version: 7, config: { ...(await import('./configCache')).defaultNodeConfig(), quiet_hours: '23:00-07:00' } };
    await r.ch.start();
    await settle();
    r.sock().open();
    await settle();
    assert.equal(r.sock().sent[0].config_version, 7);
    assert.equal(r.ch.getConfig().quiet_hours, '23:00-07:00');
  });

  it('gw.hello makes the link live; frames before it are ignored', async () => {
    const r = await started();
    r.sock().open();
    await settle();
    r.sock().recv(express(r, 5));
    await settle();
    assert.equal(r.face.length, 0);
    assert.equal(r.ch.info().kind, 'connecting');
    r.sock().recv({ ...fixture('gw.hello'), server_time_ms: r.clock.now(), ack_seq: 0 });
    await settle();
    assert.equal(r.ch.info().kind, 'live');
    assert.equal(r.ch.info().sessionId, 's-8f2a41');
  });

  it('after gw.hello the gateway sends config; the node applies it and acks (config → live traffic)', async () => {
    const r = await live();
    r.sock().recv(fixture('node.config'));
    await settle();
    const ack = r.frames('node.config.ack')[0];
    assert.deepEqual(ack, { type: 'node.config.ack', config_version: 8, applied: true, rejected: [] });
    assert.equal(r.ch.info().configVersion, 8);
    assert.equal(r.ch.getConfig().quiet_hours, '23:00-07:00');
    assert.equal(r.cfg.saved?.version, 8);
    r.sock().recv(express(r, 1));
    await settle();
    assert.equal(r.face.filter((e) => e.type === 'express').length, 1);
  });

  it('pings every heartbeat_s with the pending count', async () => {
    const r = await live();
    await r.clock.advance(29 * S);
    assert.equal(r.frames('ping').length, 0);
    await r.clock.advance(1 * S);
    assert.equal(r.frames('ping').length, 1);
    validateFrame(r.frames('ping')[0], 'node->gw');
    await r.clock.advance(30 * S);
    assert.equal(r.frames('ping').length, 2);
  });

  it('heartbeat_s from gw.hello is used, not a hard-coded 30', async () => {
    const r = await live({}, { heartbeat_s: 10 });
    await r.clock.advance(10 * S);
    assert.equal(r.frames('ping').length, 1);
  });

  it('never logs the token or message text', async () => {
    const r = await live();
    r.sock().recv(fixture('cmd.owner.tell'));
    await r.clock.advance(60 * S);
    const all = r.logs.join('\n');
    assert.ok(!all.includes('tok-1'));
    assert.ok(!all.includes('Карточка'));
  });

  it('a gateway on a protocol we do not speak ends in "incompatible"', async () => {
    const r = await started();
    await r.goLive({ protocol: 2 });
    assert.equal(r.ch.info().kind, 'incompatible');
    await r.clock.advance(10 * 60 * S);
    assert.equal(r.sockets.length, 1);
  });
});

describe('channel: silence, "PC offline" and staleness', () => {
  it('120 s without a frame → offline: calm face, sensors stopped, dead socket dropped, redial', async () => {
    const r = await started();
    r.sensors.running.mic = true;
    await r.goLive();
    await r.clock.advance(119 * S);
    assert.equal(r.ch.info().kind, 'live');
    assert.deepEqual(calmReasons(r), []);
    await r.clock.advance(2 * S);
    assert.equal(r.ch.info().kind, 'offline');
    assert.deepEqual(calmReasons(r), ['offline']);
    // The sensors were already released by the 65 s rule (§6.2 rule 1); the 120 s mark finds nothing left to stop.
    assert.deepEqual(r.sensors.stopped, [{ names: ['mic'], why: 'silent' }]);
    assert.equal(r.sockets[0]!.closedByClient, true);
    await r.clock.advance(2 * S);
    assert.equal(r.sockets.length, 2, 'it dials again');
    await r.goLive();
    assert.equal(r.ch.info().kind, 'live');
  });

  it('pongs keep the link alive indefinitely (a live gateway answers every ping)', async () => {
    const r = await live();
    for (let i = 0; i < 20; i++) {
      await r.clock.advance(30 * S);
      r.sock().recv({ ...fixture('pong'), ts: r.sock().sent.filter((f) => f.type === 'ping').pop()!.ts, server_time_ms: r.clock.now(), ack_seq: 0, config_version: 0 });
      await settle();
    }
    assert.equal(r.ch.info().kind, 'live');
    assert.equal(r.sockets.length, 1);
  });

  it('a connection that never gets a frame is "offline" 120 s after start, not before', async () => {
    const r = await started({ url: () => null });
    await r.clock.advance(119 * S);
    assert.notEqual(r.ch.info().kind, 'offline');
    await r.clock.advance(2 * S);
    assert.equal(r.ch.info().kind, 'offline');
    assert.deepEqual(calmReasons(r), ['offline']);
  });

  it('a socket that drops for less than 120 s never shows "offline"', async () => {
    const r = await live();
    r.sock().serverClose(1006);
    assert.equal(r.ch.info().kind, 'connecting');
    await r.clock.advance(1 * S);
    await r.goLive();
    assert.equal(r.ch.info().kind, 'live');
    assert.ok(!r.link.some((l) => l.kind === 'offline'));
  });

  it('an express older than 120 s (skew-corrected) is dropped; 119 s is applied', async () => {
    const r = await live();
    r.sock().recv(express(r, 10, { ageMs: 121 * S }));
    await settle();
    assert.equal(r.face.length, 0);
    r.sock().recv(express(r, 11, { ageMs: 119 * S }));
    await settle();
    assert.equal(r.face.length, 1);
  });

  it('express is applied in bus_id order: a lower id is dropped, a higher one applies', async () => {
    const r = await live();
    r.sock().recv(express(r, 100, { expression: 'thinking' }));
    r.sock().recv(express(r, 99, { expression: 'joy' }));
    r.sock().recv(express(r, 101, { expression: 'speaking' }));
    r.sock().recv(express(r, 100, { expression: 'calm' })); // a re-sent frame is a duplicate by id, too
    await settle();
    const got = r.face.filter((e) => e.type === 'express').map((e) => (e as { payload: { expression: string } }).payload.expression);
    assert.deepEqual(got, ['thinking', 'speaking']);
    assert.equal(r.ch.faceInfo()?.expression, 'speaking');
  });

  it('bus_id ordering survives a reconnect', async () => {
    const r = await live();
    r.sock().recv(express(r, 500));
    await settle();
    r.sock().serverClose(1006);
    await r.clock.advance(1 * S);
    await r.goLive();
    r.sock().recv(express(r, 499, { expression: 'joy' }));
    await settle();
    assert.equal(r.face.filter((e) => e.type === 'express').length, 1);
  });

  it('an expression nobody refreshes for 120 s falls back to calm (rule 4), a refresh resets it', async () => {
    const r = await live();
    const keepAlive = async (secs: number) => {
      for (let i = 0; i < secs / 30; i++) {
        await r.clock.advance(30 * S);
        r.sock().recv({ ...fixture('pong'), ts: r.sock().sent.filter((f) => f.type === 'ping').pop()!.ts, server_time_ms: r.clock.now(), ack_seq: 0, config_version: 0 });
        await settle();
      }
    };
    r.sock().recv(express(r, 1));
    await settle();
    await keepAlive(90);
    r.sock().recv(express(r, 2)); // heartbeat of the engine
    await settle();
    await keepAlive(90);
    assert.deepEqual(calmReasons(r), [], 'refreshed, still showing');
    await keepAlive(60);
    assert.deepEqual(calmReasons(r), ['stale']);
    assert.equal(r.ch.faceInfo(), null);
  });

  it('hold_ms is informational: no timer is armed from it', async () => {
    const r = await live();
    const f = express(r, 1);
    f.payload.hold_ms = 1000;
    r.sock().recv(f);
    for (let i = 0; i < 3; i++) {
      await r.clock.advance(30 * S);
      r.sock().recv({ ...fixture('pong'), ts: r.sock().sent.filter((x) => x.type === 'ping').pop()!.ts, server_time_ms: r.clock.now(), ack_seq: 0, config_version: 0 });
    }
    assert.deepEqual(calmReasons(r), []);
  });

  // MP-N16: the tts.* frames are played natively and never reach JS; the native side says "a frame came" instead.
  it('touch(): a native-only frame counts as a frame from the PC — no "offline" while the speaker is being fed', async () => {
    const r = await live();
    await r.clock.advance(100 * S);
    r.ch.touch(r.sock().nativeId);
    await r.clock.advance(100 * S); // 200 s since the last JS frame, 100 s since the touch
    assert.equal(r.ch.info().kind, 'live');
    assert.deepEqual(calmReasons(r), []);
    await r.clock.advance(21 * S); // 121 s since the touch
    assert.equal(r.ch.info().kind, 'offline');
  });

  it('touch(): the 65 s sensor rule sees it too, and a touch after the release brings the sensors back', async () => {
    let resumed = 0;
    const running = { mic: true, camera: false, sensors: false };
    const stops: string[] = [];
    const r = await live({
      sensors: {
        on: () => ({ ...running }),
        stop: (_names, why) => {
          stops.push(why);
          running.mic = false;
        },
        resume: () => {
          resumed++;
        },
      },
    });
    await r.clock.advance(60 * S);
    r.ch.touch(r.sock().nativeId);
    await r.clock.advance(60 * S); // 120 s since the last JS frame but only 60 s since the touch
    assert.deepEqual(stops, []);
    await r.clock.advance(6 * S);
    assert.deepEqual(stops, ['silent'], '65 s after the touch the sensors are released');
    r.ch.touch(r.sock().nativeId);
    assert.equal(resumed, 1, 'the next frame of any kind lets the sensors come back');
  });

  it('touch(): a frame from another socket, one before the handshake and one after stop() are ignored', async () => {
    const r = await started();
    r.ch.touch(r.sock().nativeId); // not handshaken yet
    r.sock().open();
    await settle();
    r.ch.touch(r.sock().nativeId);
    await r.goLive();
    await r.clock.advance(100 * S);
    r.ch.touch(9_999); // some older socket
    await r.clock.advance(21 * S);
    assert.equal(r.ch.info().kind, 'offline', 'the foreign touch changed nothing');
    const r2 = await live();
    r2.ch.stop();
    r2.ch.touch(r2.sock().nativeId);
    assert.equal(r2.ch.info().kind, 'stopped');
  });
});

describe('channel: tts frames', () => {
  it('a tts.* frame that reaches JS anyway (a build without the native speaker) is ignored and does not count as a frame', async () => {
    const r = await live();
    await r.clock.advance(100 * S);
    r.sock().recv(fixture('tts.stop'));
    await settle();
    await r.clock.advance(21 * S);
    assert.equal(r.ch.info().kind, 'offline');
  });
});

describe('channel: clock skew (§4.2)', () => {
  it('estimates skew from gw.hello, applies it to ages, and reports a skew over 5 s once', async () => {
    const r = await started();
    r.sock().open();
    await settle();
    r.sock().recv({ ...fixture('gw.hello'), server_time_ms: r.clock.now() + 7_000, ack_seq: 0 });
    await settle();
    assert.equal(r.ch.info().skewMs, 7_000);
    // the gateway's clock is 7 s ahead: an event stamped "server now − 119 s" is fresh, "− 121 s" is stale
    r.sock().recv(express(r, 1, { ageMs: 119 * S }));
    r.sock().recv(express(r, 2, { ageMs: 121 * S }));
    await settle();
    assert.equal(r.face.filter((e) => e.type === 'express').length, 1);
    const events = (await r.outbox.after(0)).filter((x) => x.topic === TOPIC_EVENT);
    assert.deepEqual(events.map((e) => e.payload), [{ kind: 'clock_skew', skew_ms: 7_000 }]);
    // more samples with the same skew do not repeat the report
    await r.clock.advance(30 * S);
    r.sock().recv({ ...fixture('pong'), ts: r.sock().sent.filter((f) => f.type === 'ping').pop()!.ts, server_time_ms: r.clock.now() + 7_000, ack_seq: 0, config_version: 0 });
    await settle();
    assert.equal((await r.outbox.after(0)).filter((x) => x.topic === TOPIC_EVENT).length, 1);
  });

  it('keeps the sample with the smallest RTT of the last 10', async () => {
    const r = await started();
    r.sock().open();
    await settle();
    await r.clock.advance(500); // a slow hello: rtt 500, skew 0
    r.sock().recv({ ...fixture('gw.hello'), server_time_ms: r.clock.now() - 250, ack_seq: 0 });
    await settle();
    assert.equal(r.ch.info().skewMs, 0);
    // feed pongs by hand: (rtt, true skew) = (400, +100 noisy), (40, +10 good), (300, −50 noisy)
    let pingAt = r.clock.now() + 30 * S; // the next ping is due 30 s after the hello
    const pong = async (rtt: number, skew: number) => {
      await r.clock.advance(pingAt - r.clock.now());
      pingAt += 30 * S;
      const ts = r.sock().sent.filter((f) => f.type === 'ping').pop()!.ts;
      await r.clock.advance(rtt);
      r.sock().recv({ ...fixture('pong'), ts, server_time_ms: ts + rtt / 2 + skew, ack_seq: 0, config_version: 0 });
      await settle();
    };
    await pong(400, 100);
    await pong(40, 10);
    await pong(300, -50);
    assert.equal(r.ch.info().skewMs, 10);
    assert.equal(r.ch.info().rttMs, 40);
  });

  it('pet.speak starts at the payload ts corrected by the skew', async () => {
    const r = await started();
    r.sock().open();
    await settle();
    r.sock().recv({ ...fixture('gw.hello'), server_time_ms: r.clock.now() + 2_000, ack_seq: 0 });
    await settle();
    const f = fixture('cmd.pet.speak');
    const startServerMs = r.ch.serverNow() + 500;
    f.payload.ts = startServerMs / 1000;
    r.sock().recv(f);
    await settle();
    const ev = r.face.find((e) => e.type === 'speak') as { startLocalMs: number };
    assert.ok(ev);
    assert.equal(ev.startLocalMs, startServerMs - 2_000);
  });

  it('pet.speak that ended more than 2 s ago is dropped; one ending 1 s ago still plays', async () => {
    const r = await live();
    const f = fixture('cmd.pet.speak'); // 7 envelope steps = 350 ms
    f.payload.ts = (r.ch.serverNow() - 2_351 - 1_000) / 1000;
    f.id = 'bus:70';
    f.ref.bus_id = 70;
    r.sock().recv(f);
    const g = fixture('cmd.pet.speak');
    g.payload.ts = (r.ch.serverNow() - 350 - 1_000) / 1000;
    g.id = 'bus:71';
    g.ref.bus_id = 71;
    r.sock().recv(g);
    await settle();
    assert.equal(r.face.filter((e) => e.type === 'speak').length, 1);
  });
});

describe('channel: reconnect', () => {
  it('backs off 1 s → 2 → 4 → 8 → 16 → 20 s (jitter factor 1.0) and resets after a live hello', async () => {
    const r = await live();
    r.sock().serverClose(1006);
    const gaps: number[] = [];
    for (const expected of [1, 2, 4, 8, 16, 20, 20]) {
      const before = r.sockets.length;
      await r.clock.advance(expected * S - 1);
      assert.equal(r.sockets.length, before, `not before ${expected} s`);
      await r.clock.advance(1);
      assert.equal(r.sockets.length, before + 1, `at ${expected} s`);
      gaps.push(expected);
      r.sock().serverClose(1006);
    }
    await r.clock.advance(20 * S);
    await r.goLive();
    r.sock().serverClose(1006);
    const n = r.sockets.length;
    await r.clock.advance(1 * S);
    assert.equal(r.sockets.length, n + 1, 'back to 1 s after a successful hello');
  });

  it('jitter keeps delays within ±25 %', async () => {
    for (const [rand, lo, hi] of [[0, 750, 750], [1, 1250, 1250]] as const) {
      const r = await live();
      r.clock.randomValue = rand;
      r.sock().serverClose(1006);
      await r.clock.advance(lo - 1);
      assert.equal(r.sockets.length, 1);
      await r.clock.advance(hi - lo + 1);
      assert.equal(r.sockets.length, 2);
    }
  });

  it('close 1012 (gateway restarting) reconnects at once', async () => {
    const r = await live();
    r.sock().serverClose(CLOSE.RESTARTING);
    await r.clock.advance(0);
    assert.equal(r.sockets.length, 2);
  });

  it('kick() (foreground / network change) skips the wait', async () => {
    const r = await live();
    r.sock().serverClose(1006);
    r.sockets[0]!.onclose = null;
    await r.clock.advance(100);
    assert.equal(r.sockets.length, 1);
    r.ch.kick();
    await settle();
    assert.equal(r.sockets.length, 2);
  });

  it('kick() while live probes the link with a ping instead of redialling', async () => {
    const r = await live();
    r.ch.kick();
    await settle();
    assert.equal(r.sockets.length, 1);
    assert.equal(r.frames('ping').length, 1);
  });

  it('a hello that never gets an answer is dropped after 10 s and retried', async () => {
    const r = await started();
    r.sock().open();
    await settle();
    await r.clock.advance(HELLO_REPLY_TIMEOUT_MS + 1);
    assert.equal(r.sockets[0]!.closedByClient, true);
    await r.clock.advance(1 * S);
    assert.equal(r.sockets.length, 2);
  });

  it('close 4429 waits a minute; 4009 uses the normal backoff', async () => {
    const r = await live();
    r.sock().serverClose(CLOSE.RATE_LIMITED);
    await r.clock.advance(RATE_LIMIT_RETRY_MS - 1);
    assert.equal(r.sockets.length, 1);
    await r.clock.advance(1);
    assert.equal(r.sockets.length, 2);
    r.sock().serverClose(CLOSE.SUPERSEDED);
    await r.clock.advance(1 * S);
    assert.equal(r.sockets.length, 3);
  });

  it('passes the attempt number to the address picker, so the provider can rotate addresses', async () => {
    const seen: number[] = [];
    const r = await started({ url: (n) => (seen.push(n), `wss://h${n % 2}.local:8098/v1/node`) });
    r.sock().serverClose(1006);
    await r.clock.advance(1 * S);
    r.sock().serverClose(1006);
    await r.clock.advance(2 * S);
    assert.deepEqual(seen, [0, 1, 2]);
    assert.deepEqual(r.sockets.map((s) => s.url), ['wss://h0.local:8098/v1/node', 'wss://h1.local:8098/v1/node', 'wss://h0.local:8098/v1/node']);
  });

  it('stop() sends bye, closes, and nothing redials afterwards', async () => {
    const r = await live();
    const s = r.sock();
    r.ch.stop('app_exit');
    assert.deepEqual(s.sent.pop(), { type: 'bye', reason: 'app_exit' });
    assert.equal(s.closedByClient, true);
    assert.equal(r.ch.info().kind, 'stopped');
    await r.clock.advance(10 * 60 * S);
    assert.equal(r.sockets.length, 1);
    assert.equal(r.clock.pending(), 0);
  });
});

describe('channel: close codes and the token (§2.3)', () => {
  it('4001: waits 2 s, re-reads the token, and connects with the new one', async () => {
    const r = await started();
    r.sock().open();
    await settle();
    assert.equal(r.sock().sent[0].token, 'tok-1');
    r.token.value = 'tok-2'; // the bridge socket rotated it meanwhile
    r.sock().serverClose(CLOSE.UNAUTHORIZED);
    await r.clock.advance(AUTH_RETRY_MS - 1);
    assert.equal(r.sockets.length, 1);
    await r.clock.advance(1);
    assert.equal(r.sockets.length, 2);
    r.sock().open();
    await settle();
    assert.equal(r.sock().sent[0].token, 'tok-2');
    await r.goLive();
    assert.equal(r.ch.info().kind, 'live');
  });

  it('three 4001 in a row with an unchanged token stop the reconnects: "re-pair"', async () => {
    const r = await started();
    for (let i = 0; i < 3; i++) {
      r.sock().open();
      await settle();
      r.sock().serverClose(CLOSE.UNAUTHORIZED);
      if (i < 2) await r.clock.advance(AUTH_RETRY_MS);
    }
    assert.equal(r.sockets.length, 3);
    assert.equal(r.ch.info().kind, 'repair');
    assert.equal(r.ch.info().reason, 'unauthorized');
    assert.deepEqual(calmReasons(r), ['repair']);
    await r.clock.advance(6 * 3600 * S);
    assert.equal(r.sockets.length, 3, 'never hammers');
  });

  it('a changed token resets the count; kick() in "re-pair" retries only when the store has a new token', async () => {
    const r = await started();
    for (let i = 0; i < 3; i++) {
      r.sock().open();
      await settle();
      r.sock().serverClose(CLOSE.UNAUTHORIZED);
      if (i < 2) await r.clock.advance(AUTH_RETRY_MS);
    }
    assert.equal(r.ch.info().kind, 'repair');
    r.ch.kick();
    await settle();
    assert.equal(r.sockets.length, 3, 'same token: still stopped');
    r.token.value = 'tok-new';
    r.ch.kick();
    await settle();
    assert.equal(r.sockets.length, 4);
    assert.equal(r.ch.info().kind, 'connecting');
    r.sock().open();
    await settle();
    assert.equal(r.sock().sent[0].token, 'tok-new');
  });

  it('a missing token goes straight to "re-pair"', async () => {
    const r = await started({ token: null });
    assert.equal(r.sockets.length, 0);
    assert.equal(r.ch.info().kind, 'repair');
    assert.equal(r.ch.info().reason, 'no_token');
    r.token.value = 'tok-late';
    r.ch.kick();
    await settle();
    assert.equal(r.sockets.length, 1);
  });

  it('4003 (revoked): sensors stop, the face goes calm, no reconnect', async () => {
    const r = await started();
    r.sensors.running.camera = true;
    await r.goLive();
    r.sock().recv(express(r, 1));
    await settle();
    r.sock().serverClose(CLOSE.REVOKED);
    await settle();
    assert.equal(r.ch.info().kind, 'repair');
    assert.equal(r.ch.info().reason, 'revoked');
    assert.deepEqual(r.sensors.stopped, [{ names: ['camera'], why: 'revoked' }]);
    assert.deepEqual(calmReasons(r), ['repair']);
    await r.clock.advance(3600 * S);
    assert.equal(r.sockets.length, 1);
  });

  it('4010 (node disabled): sensors stop, retry only after five minutes or on kick()', async () => {
    const r = await started();
    r.sensors.running.mic = true;
    await r.goLive();
    r.sock().serverClose(CLOSE.NODE_DISABLED);
    await settle();
    assert.equal(r.ch.info().kind, 'disabled');
    assert.deepEqual(r.sensors.stopped, [{ names: ['mic'], why: 'node_disabled' }]);
    await r.clock.advance(DISABLED_RETRY_MS - 1);
    assert.equal(r.sockets.length, 1);
    r.ch.kick();
    await settle();
    assert.equal(r.sockets.length, 2);
    assert.equal(r.ch.info().kind, 'connecting');
  });

  it('4400 (protocol unsupported) stops for good', async () => {
    const r = await live();
    r.sock().serverClose(CLOSE.PROTOCOL_UNSUPPORTED);
    await settle();
    assert.equal(r.ch.info().kind, 'incompatible');
    r.ch.kick();
    await r.clock.advance(3600 * S);
    assert.equal(r.sockets.length, 1);
  });
});

describe('channel: outbox, replay and acks (§4.4)', () => {
  it('write-before-send: while offline an event is stored and nothing is sent', async () => {
    const r = await started();
    await r.ch.emit(TOPIC_EVENT, { kind: 'unlocked' });
    assert.equal((await r.outbox.after(0)).length, 1);
    assert.equal(r.sock().sent.length, 0);
  });

  it('the row is in the outbox before its frame hits the socket', async () => {
    const r = await live();
    let storedWhenSent: number | null = null;
    const sock = r.sock();
    const realSend = sock.send.bind(sock);
    sock.send = (text: string) => {
      const f = JSON.parse(text);
      if (f.type === 'event') storedWhenSent = (r.db.db.prepare('SELECT COUNT(*) AS n FROM node_outbox WHERE seq = ?').get(f.seq) as { n: number }).n;
      realSend(text);
    };
    await r.ch.emit(TOPIC_EVENT, { kind: 'unlocked' });
    await settle();
    assert.equal(storedWhenSent, 1);
    const f = r.frames('event')[0];
    assert.equal(f.seq, 1);
    assert.equal(f.replay, undefined, 'a live event is not a replay');
    validateFrame(f, 'node->gw');
  });

  it('replays in ascending seq with replay:true after gw.hello, then goes live without the flag', async () => {
    const r = await started();
    await r.ch.emit(TOPIC_EVENT, { kind: 'thermal', status: 'light' });
    await r.ch.emit(TOPIC_ANSWER, { question_id: 'q1', choice: 'Сейчас', option_index: 0, answered_ms: r.clock.now() });
    await r.ch.emit(TOPIC_EVENT, { kind: 'unlocked' });
    await r.goLive({ ack_seq: 0 });
    const events = r.frames('event');
    assert.deepEqual(events.map((e) => [e.seq, e.replay]), [[1, true], [2, true], [3, true]]);
    for (const e of events) validateFrame(e, 'node->gw');
    await r.ch.emit(TOPIC_EVENT, { kind: 'unlocked' });
    await settle();
    const last = r.frames('event').pop();
    assert.equal(last.seq, 4);
    assert.equal(last.replay, undefined);
  });

  it('gw.hello ack_seq deletes what the gateway already has, and only the rest is replayed', async () => {
    const r = await started();
    for (let i = 0; i < 4; i++) await r.ch.emit(TOPIC_EVENT, { kind: 'thermal', status: `s${i}` });
    await r.goLive({ ack_seq: 2 });
    assert.deepEqual(r.frames('event').map((e) => e.seq), [3, 4]);
    assert.deepEqual((await r.outbox.after(0)).map((x) => x.seq), [3, 4]);
  });

  it('cumulative ack frames and pong.ack_seq delete rows', async () => {
    const r = await started();
    for (let i = 0; i < 5; i++) await r.ch.emit(TOPIC_EVENT, { kind: 'thermal', status: `s${i}` });
    await r.goLive();
    r.sock().recv({ type: 'ack', seq: 3 });
    await settle();
    assert.deepEqual((await r.outbox.after(0)).map((x) => x.seq), [4, 5]);
    await r.clock.advance(30 * S);
    r.sock().recv({ ...fixture('pong'), ts: r.frames('ping')[0].ts, server_time_ms: r.clock.now(), ack_seq: 5, config_version: 0 });
    await settle();
    assert.deepEqual(await r.outbox.after(0), []);
  });

  it('collapses queued statuses to the newest on replay; older ones are dropped, not sent', async () => {
    const r = await started();
    for (let i = 0; i < 3; i++) {
      await r.ch.emit(TOPIC_STATUS, { battery: { pct: 50 + i, charging: false }, sensors_on: { mic: false, camera: false, sensors: false }, config_version: 0 });
      await r.clock.advance(5 * S);
    }
    await r.goLive();
    const statuses = r.frames('event').filter((f) => f.topic === TOPIC_STATUS);
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].payload.battery.pct, 52);
    assert.equal(statuses[0].replay, true);
  });

  it('a stale answer is not replayed (its ask is long gone); a fresh one is', async () => {
    const r = await started();
    await r.ch.emit(TOPIC_ANSWER, { question_id: 'old', choice: 'a', option_index: 0, answered_ms: r.clock.now() });
    await r.clock.advance(21 * 60 * S);
    await r.ch.emit(TOPIC_ANSWER, { question_id: 'new', choice: 'a', option_index: 0, answered_ms: r.clock.now() });
    // the silent connection state machine would have gone "offline" by now; reconnect and hello
    await r.goLive();
    const sent = r.frames('event').map((f) => f.payload.question_id);
    assert.deepEqual(sent, ['new']);
  });

  it('killing the app mid-replay: unacked rows are sent again after restart with the same seq and id', async () => {
    const first = await started();
    await first.ch.emit(TOPIC_EVENT, { kind: 'thermal', status: 'a' });
    await first.ch.emit(TOPIC_EVENT, { kind: 'thermal', status: 'b' });
    await first.goLive();
    const firstIds = first.frames('event').map((f) => f.id);
    first.sock().recv({ type: 'ack', seq: 1 }); // only the first one was acked before the kill
    await settle();
    // new process, same database
    const second = await started({ db: first.db, clock: first.clock });
    await second.goLive({ ack_seq: 1 });
    assert.deepEqual(second.frames('event').map((f) => [f.seq, f.id, f.replay]), [[2, firstIds[1], true]]);
  });

  it('an answer sits in the outbox across a restart and an ask re-sent after it does not pop up again', async () => {
    const first = await live();
    first.sock().recv(ask(first, 'mq-0123456789ab'));
    await settle();
    assert.equal(first.notify.filter((n) => n.type === 'ask').length, 1);
    first.sock().serverClose(1006); // link lost before the answer can go out
    assert.deepEqual(await first.ch.answer('mq-0123456789ab', 'Сейчас'), { ok: true });
    assert.equal((await first.outbox.after(0)).length, 1);

    const second = await started({ db: first.db, clock: first.clock });
    await second.goLive();
    second.sock().recv(ask(second, 'mq-0123456789ab'));
    await settle();
    assert.equal(second.notify.filter((n) => n.type === 'ask').length, 0, 'not shown again');
    assert.equal(second.frames('event')[0].payload.question_id, 'mq-0123456789ab', 'but the answer is replayed');
  });
});

describe('channel: config (§3.4)', () => {
  const cfgFrame = (over: Record<string, unknown>, version = 9) => {
    const f = fixture('node.config');
    return { ...f, config_version: version, config: { ...f.config, ...over } };
  };

  it('a bad value is rejected per key, the previous value is kept, unknown keys are ignored, config_rejected is queued', async () => {
    const r = await live();
    r.sock().recv(cfgFrame({ desk: { drift_px: 'a lot', drift_period_s: 30 }, status: { interval_s: 2 }, mystery: { x: 1 } }));
    await settle();
    const ack = r.frames('node.config.ack')[0];
    assert.equal(ack.applied, true);
    assert.deepEqual(ack.rejected.sort(), ['desk.drift_px', 'status.interval_s']);
    validateFrame(ack, 'node->gw');
    const c = r.ch.getConfig();
    assert.equal(c.desk.drift_px, 4, 'default kept');
    assert.equal(c.desk.drift_period_s, 30, 'good key of the same group applied');
    assert.equal(c.status.interval_s, 60);
    assert.ok(!('mystery' in c));
    const ev = (await r.outbox.after(0)).find((x) => x.topic === TOPIC_EVENT && (x.payload as { kind: string }).kind === 'config_rejected');
    assert.deepEqual((ev?.payload as { keys: string[] }).keys.sort(), ['desk.drift_px', 'status.interval_s']);
  });

  it('is persisted, so the next start sends it in the hello', async () => {
    const r = await live({ useMetaConfig: true });
    r.sock().recv(cfgFrame({ quiet_hours: '22:00-06:30' }, 12));
    await settle();
    const again = await started({ db: r.db, clock: r.clock, useMetaConfig: true });
    again.sock().open();
    await settle();
    assert.equal(again.sock().sent[0].config_version, 12);
    assert.equal(again.ch.getConfig().quiet_hours, '22:00-06:30');
  });

  it('revoking consent stops the sensor BEFORE the config is saved or acked', async () => {
    const r = await started();
    await r.goLive();
    r.sensors.running.mic = true;
    r.sock().recv(cfgFrame({ consent: { mic: true, camera: false, sensors: false } }, 9));
    await settle();
    r.order.length = 0;
    const sock = r.sock();
    const realSend = sock.send.bind(sock);
    sock.send = (t: string) => {
      if (JSON.parse(t).type === 'node.config.ack') r.order.push('ack');
      realSend(t);
    };
    r.sock().recv(cfgFrame({ consent: { mic: false, camera: false, sensors: false } }, 10));
    await settle();
    assert.deepEqual(r.order, ['stop', 'save', 'ack']);
    assert.deepEqual(r.sensors.stopped, [{ names: ['mic'], why: 'consent_revoked' }]);
    assert.equal(r.sensors.running.mic, false);
  });

  it('consent that stays on does not stop anything', async () => {
    const r = await live();
    r.sock().recv(cfgFrame({ consent: { mic: true, camera: false, sensors: false } }, 9));
    r.sensors.running.mic = true;
    r.sock().recv(cfgFrame({ consent: { mic: true, camera: false, sensors: false } }, 10));
    await settle();
    assert.deepEqual(r.sensors.stopped, []);
  });

  it('a config that cannot be stored is acked applied:false and not used', async () => {
    const r = await live();
    r.cfg.failSave = true;
    r.sock().recv(cfgFrame({ quiet_hours: '22:00-06:30' }));
    await settle();
    assert.deepEqual(r.frames('node.config.ack')[0], { type: 'node.config.ack', config_version: 9, applied: false, rejected: [] });
    assert.equal(r.ch.getConfig().quiet_hours, '');
    assert.equal(r.ch.info().configVersion, 0);
  });

  it('a re-sent config (no ack in 10 s) is applied again and acked again', async () => {
    const r = await live();
    r.sock().recv(fixture('node.config'));
    r.sock().recv(fixture('node.config'));
    await settle();
    assert.equal(r.frames('node.config.ack').length, 2);
  });

  it('pong with another config_version asks for the config once per 10 s; the answer ends it', async () => {
    const r = await live();
    await r.clock.advance(30 * S);
    const pong = (ver: number) => ({ ...fixture('pong'), ts: r.frames('ping').pop()!.ts, server_time_ms: r.clock.now(), ack_seq: 0, config_version: ver });
    r.sock().recv(pong(8));
    await settle();
    assert.equal(r.frames('node.config.get').length, 1);
    validateFrame(r.frames('node.config.get')[0], 'node->gw');
    r.sock().recv(pong(8));
    await settle();
    assert.equal(r.frames('node.config.get').length, 1, 'rate limited');
    r.sock().recv(fixture('node.config'));
    await settle();
    await r.clock.advance(30 * S);
    r.sock().recv(pong(8));
    await settle();
    assert.equal(r.frames('node.config.get').length, 1, 'versions agree now');
  });

  it('diag.express_ack turns on express_applied events; off by default', async () => {
    const r = await live();
    r.sock().recv(express(r, 1));
    await settle();
    assert.deepEqual((await r.outbox.after(0)).filter((x) => x.topic === TOPIC_EVENT), []);
    r.sock().recv(cfgFrame({ diag: { express_ack: true } }));
    await settle();
    r.sock().recv(express(r, 2));
    await settle();
    const ev = (await r.outbox.after(0)).filter((x) => x.topic === TOPIC_EVENT && (x.payload as { kind: string }).kind === 'express_applied');
    assert.equal(ev.length, 1);
    assert.equal((ev[0]!.payload as { bus_id: number }).bus_id, 2);
    validateFrame({ ...fixture('fact.node.event'), payload: ev[0]!.payload }, 'node->gw');
  });
});

describe('channel: notifications (§3.6)', () => {
  it('a re-sent ask (same id, as the gateway does on reconnect) shows one card, not two', async () => {
    const r = await live();
    const a = ask(r, 'mq-0123456789ab');
    r.sock().recv(a);
    await settle();
    r.sock().serverClose(1006);
    await r.clock.advance(1 * S);
    await r.goLive();
    r.sock().recv(a);
    await settle();
    assert.equal(r.notify.filter((n) => n.type === 'ask').length, 1);
    assert.equal(r.ch.openAskCount(), 1);
  });

  it('dedupe remembers the last 256 ids and then forgets the oldest', async () => {
    const r = await live();
    const tell = (n: number) => ({ ...fixture('cmd.owner.tell'), id: `bus:${n}`, ref: { bus_id: n }, payload: { ...fixture('cmd.owner.tell').payload, expires_ms: r.ch.serverNow() + 600_000 } });
    for (let n = 1; n <= DEDUPE_SIZE; n++) r.sock().recv(tell(n));
    await settle(30);
    assert.equal(r.notify.length, DEDUPE_SIZE);
    r.sock().recv(tell(1));
    await settle();
    assert.equal(r.notify.length, DEDUPE_SIZE, 'id 1 is still remembered');
    r.sock().recv(tell(DEDUPE_SIZE + 1));
    r.sock().recv(tell(1));
    await settle();
    assert.equal(r.notify.length, DEDUPE_SIZE + 2, 'id 1 fell out of the ring after one more id');
  });

  it('a tell becomes a toast event with its urgency and expiry; an expired one is dropped', async () => {
    const r = await live();
    const t = fixture('cmd.owner.tell');
    t.payload.expires_ms = r.ch.serverNow() + 600_000;
    t.payload.urgent = true;
    r.sock().recv(t);
    const old = { ...fixture('cmd.owner.tell'), id: 'bus:2', ref: { bus_id: 2 } };
    old.payload.expires_ms = r.ch.serverNow() - 1;
    r.sock().recv(old);
    await settle();
    assert.equal(r.notify.length, 1);
    const n = r.notify[0] as { type: string; urgent: boolean; localExpiresMs: number };
    assert.equal(n.type, 'tell');
    assert.equal(n.urgent, true);
    assert.equal(n.localExpiresMs, t.payload.expires_ms);
  });

  it('an ask carries its options; buttons are removed at expiry', async () => {
    const r = await live();
    r.sock().recv(ask(r, 'mq-0123456789ab', { expiresInMs: 90 * S }));
    await settle();
    const a = r.notify[0] as { type: string; options: string[]; questionId: string };
    assert.equal(a.type, 'ask');
    assert.deepEqual(a.options, ['Сейчас', 'Вечером']);
    await r.clock.advance(89 * S);
    assert.equal(r.notify.filter((n) => n.type === 'ask_close').length, 0);
    await r.clock.advance(2 * S);
    assert.deepEqual(r.notify.filter((n) => n.type === 'ask_close'), [{ type: 'ask_close', questionId: 'mq-0123456789ab', reason: 'expired', choice: undefined }]);
    assert.equal(r.ch.openAskCount(), 0);
  });

  it('an ask that arrives already expired is dropped', async () => {
    const r = await live();
    r.sock().recv(ask(r, 'mq-0123456789ab', { expiresInMs: -1 }));
    await settle();
    assert.equal(r.notify.length, 0);
  });

  it('ask.close from the gateway removes the card (PC answered first) and the ask is not answerable any more', async () => {
    const r = await live();
    r.sock().recv(ask(r, 'mq-0123456789ab'));
    await settle();
    r.sock().recv(fixture('ask.close'));
    await settle();
    assert.deepEqual(r.notify[1], { type: 'ask_close', questionId: 'mq-0123456789ab', reason: 'answered', choice: 'Сейчас' });
    assert.deepEqual(await r.ch.answer('mq-0123456789ab', 'Сейчас'), { ok: false, reason: 'unknown' });
  });

  it('answer() writes an outbox event with the index, sends it, and closes the card', async () => {
    const r = await live();
    r.sock().recv(ask(r, 'mq-0123456789ab'));
    await settle();
    assert.deepEqual(await r.ch.answer('mq-0123456789ab', 'Вечером'), { ok: true });
    await settle();
    const f = r.frames('event').pop();
    validateFrame(f, 'node->gw');
    assert.equal(f.topic, TOPIC_ANSWER);
    assert.equal(f.payload.question_id, 'mq-0123456789ab');
    assert.equal(f.payload.choice, 'Вечером');
    assert.equal(f.payload.option_index, 1);
    assert.equal(f.payload.answered_ms, r.clock.now());
    assert.deepEqual(r.notify[r.notify.length - 1], { type: 'ask_close', questionId: 'mq-0123456789ab', reason: 'answered', choice: 'Вечером' });
    assert.deepEqual(await r.ch.answer('mq-0123456789ab', 'Вечером'), { ok: false, reason: 'unknown' }, 'only once');
  });

  it('answer() refuses a choice that is not an option and an ask that has expired', async () => {
    const r = await live();
    r.sock().recv(ask(r, 'mq-0123456789ab', { expiresInMs: 60 * S }));
    r.sock().recv(ask(r, 'mq-2', { id: 'bus:9906', busId: 9906 }));
    await settle();
    assert.deepEqual(await r.ch.answer('mq-2', 'Никогда'), { ok: false, reason: 'invalid' });
    assert.equal((await r.outbox.after(0)).filter((x) => x.topic === TOPIC_ANSWER).length, 0);
    r.clock.t += 61 * S; // the clock moves, the timer has not run yet
    assert.deepEqual(await r.ch.answer('mq-0123456789ab', 'Сейчас'), { ok: false, reason: 'expired' });
  });

  it('answering while offline keeps the answer for the replay (A4)', async () => {
    const r = await live();
    r.sock().recv(ask(r, 'mq-0123456789ab'));
    await settle();
    r.sock().serverClose(1006);
    assert.deepEqual(await r.ch.answer('mq-0123456789ab', 'Сейчас'), { ok: true });
    assert.equal(r.frames('event').length, 0);
    await r.clock.advance(1 * S);
    await r.goLive();
    assert.deepEqual(r.frames('event').map((f) => [f.topic, f.replay]), [[TOPIC_ANSWER, true]]);
  });
});
