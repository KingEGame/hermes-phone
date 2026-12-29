import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { diffManifests, findMateManifest, parseManifest, verifyDir } from './fixtures/check-fixtures';
import { FIXTURE_DIR, fixture } from './testkit';
import {
  CLOSE,
  FrameError,
  KNOWN_TYPES,
  LIVE_PAYLOAD_MAX,
  livePayloadMax,
  MIC_CAPABILITY,
  PHASE1_CAPABILITIES,
  eventFrame,
  negotiate,
  nodeEventId,
  nodeLiveId,
  nodeHello,
  nodeUrl,
  parseGatewayFrame,
  presenceLiveFrame,
  utf8Size,
  validateFrame,
  validateNotifyPayload,
  type Direction,
} from './protocol';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Which way each fixture travels. `cmd.node.notify` is a bus payload, handled separately. */
const DIRECTION: Record<string, Direction> = {
  'node.hello': 'node->gw',
  'node.hello.av': 'node->gw',
  'node.config.ack': 'node->gw',
  ping: 'node->gw',
  bye: 'node->gw',
  'fact.node.status': 'node->gw',
  'fact.node.event': 'node->gw',
  'fact.owner.answer': 'node->gw',
  'fact.presence.node': 'node->gw',
  'fact.sensor.node': 'node->gw',
  'fact.node.event.picked_up': 'node->gw',
  'gw.hello.features.sensors': 'gw->node',
  'audio.start': 'node->gw',
  'audio.chunk': 'node->gw',
  'audio.end': 'node->gw',
  'audio.hb': 'node->gw',
  'gw.hello': 'gw->node',
  'gw.hello.features': 'gw->node',
  'node.config': 'gw->node',
  'node.config.av': 'gw->node',
  pong: 'gw->node',
  ack: 'gw->node',
  'ask.close': 'gw->node',
  error: 'gw->node',
  'audio.ctl': 'gw->node',
  'cmd.body.express': 'gw->node',
  'cmd.pet.speak': 'gw->node',
  'cmd.owner.ask': 'gw->node',
  'cmd.owner.tell': 'gw->node',
};

/**
 * Fixtures of the speaker (MP-N16) card and the gateway's state files: copied here so the manifest equals the Mate repo's, and
 * checked to be JSON objects. (The `fact.presence.node` frame has its validator since MP-N17 and is in DIRECTION above.)
 */
const LATER_CARDS = [
  'cmd.node.speak',
  'fact.node.tts',
  'node_audio',
  'node_presence',
  'node_sensors',
  'tts.begin',
  'tts.chunk',
  'tts.end',
  'tts.state',
  'tts.stop',
];

/** Frames the Mate gateway accepts although they are not a plain fixture: `FRAME_FIXTURES` of Mate's tests/test_node_protocol.py. */
const FRAME_FIXTURES: Record<string, Direction> = { 'fact.sensor.node.max': 'node->gw' };
/** `fact.sensor.node.bad_*`: frames the gateway must refuse (FIX-50), with a piece of the reason the validator gives. */
const BAD_SENSOR_FIXTURES: Record<string, string> = {
  'fact.sensor.node.bad_app_long': 'too long',
  'fact.sensor.node.bad_app_newline': 'not a name',
  'fact.sensor.node.bad_app_trailing_newline': 'not a name',
  'fact.sensor.node.bad_empty': 'at least one reading',
  'fact.sensor.node.bad_total': 'below the sum',
};

const names = readdirSync(FIXTURE_DIR)
  .filter((n) => n.endsWith('.json'))
  .map((n) => n.replace(/\.json$/, ''));

function bad(frame: unknown, dir?: Direction): FrameError {
  try {
    validateFrame(frame, dir);
  } catch (e) {
    assert.ok(e instanceof FrameError, 'throws FrameError');
    return e;
  }
  assert.fail('frame was accepted');
}

describe('fixtures', () => {
  it('there are the 46 conformance fixtures (18 of protocol 1.0, 18 added by 1.1, 4 by MATE-A4-GW, 6 by its FIX-50: one maximal frame, five refused)', () => {
    assert.equal(names.length, 46);
  });

  it('every fixture file is covered by a direction, the bus-payload check or a later card', () => {
    for (const n of names) assert.ok(n in DIRECTION || n in FRAME_FIXTURES || n in BAD_SENSOR_FIXTURES || n === 'cmd.node.notify' || LATER_CARDS.includes(n), `no direction for ${n}`);
  });

  it('the bad_* sensors fixtures on disk are exactly the ones asserted below', () => {
    assert.deepEqual(names.filter((n) => n.startsWith('fact.sensor.node.bad_')).sort(), Object.keys(BAD_SENSOR_FIXTURES).sort());
  });

  for (const n of Object.keys(FRAME_FIXTURES)) {
    it(`${n}.json validates ${FRAME_FIXTURES[n]} (the largest frame the schema allows: 529 B, over the 512 B of the other live topics)`, () => {
      const f = fixture(n);
      assert.equal(validateFrame(f, FRAME_FIXTURES[n]), f);
      assert.equal(utf8Size(JSON.stringify((f as { payload: unknown }).payload)), 529);
    });
  }

  for (const [n, why] of Object.entries(BAD_SENSOR_FIXTURES)) {
    it(`${n}.json is refused node->gw (${why})`, () => {
      const e = bad(fixture(n), 'node->gw');
      assert.equal(e.code, 'VALIDATION_ERROR');
      assert.ok(e.message.includes(why), e.message);
    });
  }

  it('the fixtures of the speaker card (MP-N16) and the node-presence state file are JSON objects and are not claimed by a validator yet', () => {
    for (const n of LATER_CARDS) {
      const f = fixture(n);
      assert.equal(typeof f, 'object', n);
      assert.ok(f !== null && !Array.isArray(f), n);
      assert.ok(!(n in DIRECTION), n);
    }
  });

  for (const n of Object.keys(DIRECTION)) {
    it(`${n}.json validates ${DIRECTION[n]}`, () => {
      const f = fixture(n);
      assert.equal(validateFrame(f, DIRECTION[n]), f);
      validateFrame(f); // and structurally, with no direction
    });
  }

  it('cmd.node.notify.json is a valid bus payload', () => {
    assert.equal(validateNotifyPayload(fixture('cmd.node.notify')).kind, 'ask');
  });

  it('gateway frames also parse from text', () => {
    for (const n of Object.keys(DIRECTION).filter((k) => DIRECTION[k] === 'gw->node')) {
      const r = parseGatewayFrame(JSON.stringify(fixture(n)));
      assert.ok(r.ok, `${n}`);
    }
  });

  it('a node-bound direction rejects node-only types and vice versa', () => {
    assert.equal(bad(fixture('node.hello'), 'gw->node').code, 'UNKNOWN_TYPE');
    assert.equal(bad(fixture('gw.hello'), 'node->gw').code, 'UNKNOWN_TYPE');
  });

  it('MANIFEST.sha256 matches the files and lists all of them', () => {
    assert.deepEqual(verifyDir(FIXTURE_DIR), []);
    assert.equal(parseManifest(readFileSync(join(FIXTURE_DIR, 'MANIFEST.sha256'), 'utf8')).size, 46);
  });

  it('the manifest is equal to the Mate repo manifest when that repo is reachable', (t) => {
    const mate = findMateManifest();
    if (!mate) {
      t.skip('Mate repo manifest not reachable');
      return;
    }
    const diff = diffManifests(parseManifest(readFileSync(join(FIXTURE_DIR, 'MANIFEST.sha256'), 'utf8')), parseManifest(readFileSync(mate, 'utf8')));
    assert.deepEqual(diff, []);
  });
});

describe('manifest helpers', () => {
  it('diffManifests names every kind of drift', () => {
    const a = new Map([['x.json', '1'], ['y.json', '2']]);
    const b = new Map([['x.json', '1'], ['y.json', '3'], ['z.json', '4']]);
    assert.deepEqual(diffManifests(a, b).sort(), ['y.json: differs from the Mate repo', 'z.json: only in the Mate repo']);
    assert.deepEqual(diffManifests(a, new Map([['x.json', '1']])), ['y.json: only in the phone repo']);
  });

  it('parseManifest ignores junk lines', () => {
    const h = 'a'.repeat(64);
    assert.deepEqual([...parseManifest(`${h}  ok.json\nnot a hash line\n`)], [['ok.json', h]]);
  });
});

describe('validation rules (one per rule)', () => {
  it('rejects non-objects, a missing type, an unknown type', () => {
    assert.equal(bad([]).code, 'VALIDATION_ERROR');
    assert.equal(bad({}).code, 'VALIDATION_ERROR');
    assert.equal(bad({ type: 'nope' }).code, 'UNKNOWN_TYPE');
  });

  it('events: topic, id, ts, payload, seq and ref rules', () => {
    const e = fixture('fact.owner.answer');
    assert.equal(bad({ ...e, topic: 'Bad Topic' }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...e, id: '' }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...e, ts: 'x' }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...e, payload: 1 }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...e, seq: undefined }, 'node->gw').code, 'VALIDATION_ERROR');
    const g = fixture('cmd.body.express');
    assert.equal(bad({ ...g, ref: undefined }, 'gw->node').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...g, id: 'bus:1' }, 'gw->node').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...g, replay: true }, 'gw->node').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...g, topic: 'cmd.owner.other' }, 'gw->node').code, 'VALIDATION_ERROR');
  });

  it('fact.presence.node (live): no seq, ≤ 512 B, labels and numbers only, the PC\'s ranges', () => {
    const f = fixture('fact.presence.node');
    assert.equal(f.live, true);
    assert.equal(validateFrame(f, 'node->gw'), f);
    // a live frame has no seq (and may not have one); a non-live node frame still needs it
    assert.equal(bad({ ...f, seq: 3 }, 'node->gw').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...f, live: false }, 'node->gw').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...f, topic: 'fact.node.status', payload: fixture('fact.node.status').payload }, 'node->gw').code, 'VALIDATION_ERROR', 'only live topics may be live');
    // unknown (null) is allowed for present and posture; the labels are a closed set
    validateFrame({ ...f, payload: { ...f.payload, present: null, posture: null, reason: 'camera_in_use', stage: 'none', frames: 0 } }, 'node->gw');
    assert.equal(bad({ ...f, payload: { ...f.payload, posture: 'slouching' } }, 'node->gw').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...f, payload: { ...f.payload, confidence: 1.2 } }, 'node->gw').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...f, payload: { ...f.payload, period_s: 0 } }, 'node->gw').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...f, payload: { ...f.payload, frames: 65 } }, 'node->gw').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...f, payload: { ...f.payload, upright_deg: 181 } }, 'node->gw').code, 'VALIDATION_ERROR');
    // no field that could hold pixels: no nesting, no long strings, and the whole payload under 512 bytes
    assert.equal(bad({ ...f, payload: { ...f.payload, blob: { a: 1 } } }, 'node->gw').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...f, payload: { ...f.payload, blob: [1, 2] } }, 'node->gw').code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...f, payload: { ...f.payload, note: 'x'.repeat(65) } }, 'node->gw').code, 'VALIDATION_ERROR');
    const wide: Record<string, string> = {};
    for (let i = 0; i < 12; i++) wide[`k${i}`] = 'x'.repeat(60);
    assert.equal(bad({ ...f, payload: { ...f.payload, ...wide } }, 'node->gw').code, 'VALIDATION_ERROR', 'over 512 bytes');
  });

  it('presenceLiveFrame and nodeLiveId build what the fixture shows', () => {
    const f = fixture('fact.presence.node');
    assert.equal(nodeLiveId('3f9c1c2e-6a52-4a87-9d0e-0a8e5b0f7a11', 41), f.id);
    assert.deepEqual(presenceLiveFrame(f.id, f.ts, f.payload), f);
    assert.ok(utf8Size(JSON.stringify(f.payload)) <= LIVE_PAYLOAD_MAX);
    assert.equal(utf8Size('aé€😀'), 1 + 2 + 3 + 4);
  });

  it('cmd.body.express: 13 names, ranges', () => {
    const g = fixture('cmd.body.express');
    assert.equal(bad({ ...g, payload: { ...g.payload, expression: 'angry' } }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...g, payload: { ...g.payload, intensity: 1.5 } }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...g, payload: { ...g.payload, speaking: 'yes' } }).code, 'VALIDATION_ERROR');
  });

  it('cmd.pet.speak: envelope values 0..1, and no PC-only fields', () => {
    const g = fixture('cmd.pet.speak');
    assert.equal(bad({ ...g, payload: { ...g.payload, envelope: [0, 2] } }).code, 'VALIDATION_ERROR');
    for (const k of ['audio', 'badge', 'expr', 'gesture']) {
      assert.equal(bad({ ...g, payload: { ...g.payload, [k]: 'x' } }, 'gw->node').code, 'VALIDATION_ERROR', k);
    }
  });

  it('asks: 1 to 5 unique options of at most 40 characters', () => {
    const a = fixture('cmd.owner.ask');
    const withOptions = (options: unknown) => ({ ...a, payload: { ...a.payload, options } });
    assert.equal(bad(withOptions([])).code, 'VALIDATION_ERROR');
    assert.equal(bad(withOptions(['a', 'b', 'c', 'd', 'e', 'f'])).code, 'VALIDATION_ERROR');
    assert.equal(bad(withOptions(['a', 'a'])).code, 'VALIDATION_ERROR');
    assert.equal(bad(withOptions(['x'.repeat(41)])).code, 'VALIDATION_ERROR');
    assert.equal(bad(withOptions([''])).code, 'VALIDATION_ERROR');
  });

  it('status: battery and sensors_on are required, sensors are booleans', () => {
    const s = fixture('fact.node.status');
    const { battery: _b, ...noBattery } = s.payload;
    assert.equal(bad({ ...s, payload: noBattery }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...s, payload: { ...s.payload, sensors_on: { mic: 1, camera: false, sensors: false } } }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...s, payload: { ...s.payload, app: { ...s.payload.app, last_start_reason: 'whim' } } }).code, 'VALIDATION_ERROR');
  });

  it('fact.node.event kinds carry their fields', () => {
    const e = fixture('fact.node.event');
    assert.equal(bad({ ...e, payload: { kind: 'app_started', reason: 'whim' } }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...e, payload: { kind: 'battery_low' } }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...e, payload: { kind: 'config_rejected', keys: 'x' } }).code, 'VALIDATION_ERROR');
    validateFrame({ ...e, payload: { kind: 'unlocked' } }, 'node->gw');
  });

  it('hello: node_id characters, protocol range, short install_id', () => {
    const h = fixture('node.hello');
    assert.equal(bad({ ...h, node_id: 'Pixel 7' }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...h, protocol: { min: 2, max: 1 } }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...h, install_id: 'abc' }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...h, token: undefined }).code, 'VALIDATION_ERROR');
  });

  it('ask.close and error: closed vocabularies', () => {
    assert.equal(bad({ ...fixture('ask.close'), reason: 'because' }).code, 'VALIDATION_ERROR');
    assert.equal(bad({ ...fixture('error'), code: 'WHATEVER' }).code, 'VALIDATION_ERROR');
  });

  it('unknown fields are ignored', () => {
    validateFrame({ ...fixture('gw.hello'), future_field: [1, 2, 3] }, 'gw->node');
  });

  it('parseGatewayFrame never throws: bad JSON, oversize, invalid', () => {
    assert.deepEqual(parseGatewayFrame('{nope'), { ok: false, code: 'BAD_JSON', message: 'not JSON' });
    assert.equal(parseGatewayFrame('x'.repeat(70_000)).ok, false);
    assert.equal(parseGatewayFrame(JSON.stringify({ type: 'ping', ts: 1 })).ok, false); // a node-only type
  });

  it('KNOWN_TYPES covers both families', () => {
    for (const t of ['node.hello', 'gw.hello', 'node.config', 'node.config.ack', 'node.config.get', 'ping', 'pong', 'ack', 'ask.close', 'error', 'bye', 'event', 'audio.start', 'audio.chunk', 'audio.end', 'audio.hb', 'audio.ctl']) {
      assert.ok(KNOWN_TYPES.includes(t), t);
    }
  });
});

describe('builders', () => {
  it('node.hello declares the Phase 1 capabilities; `mic` only when the build has the native microphone; never camera or sensors', () => {
    const base = {
      nodeId: 'pixel7',
      installId: '3f9c1c2e-6a52-4a87-9d0e-0a8e5b0f7a11',
      token: 't',
      configVersion: 0,
      outbox: { pending: 0, last_seq: 0 },
      clockMs: 1,
    };
    const h = nodeHello(base);
    validateFrame(h, 'node->gw');
    assert.deepEqual(h.capabilities, [...PHASE1_CAPABILITIES]);
    for (const banned of ['mic', 'camera', 'sensors']) assert.ok(!(h.capabilities as string[]).includes(banned));
    const withMic = nodeHello({ ...base, extraCapabilities: [MIC_CAPABILITY] });
    validateFrame(withMic, 'node->gw');
    assert.deepEqual(withMic.capabilities, ['face', 'notify', 'status', 'mic']);
    for (const banned of ['camera', 'sensors', 'speaker']) assert.ok(!(withMic.capabilities as string[]).includes(banned));
  });

  it('eventFrame validates node->gw, with replay only when asked', () => {
    const row = { seq: 132, id: nodeEventId('3f9c1c2e-6a52-4a87-9d0e-0a8e5b0f7a11', 132), topic: 'fact.owner.answer', ts: 5, payload: fixture('fact.owner.answer').payload };
    assert.equal(row.id, 'n-3f9c1c2e-000132');
    const f = eventFrame(row, false);
    validateFrame(f, 'node->gw');
    assert.equal('replay' in f, false);
    assert.equal(eventFrame(row, true).replay, true);
  });

  it('nodeUrl: wss, port 8098, /v1/node; IPv6 and names', () => {
    assert.equal(nodeUrl('https://192.168.12.5:8097'), 'wss://192.168.12.5:8098/v1/node');
    assert.equal(nodeUrl('https://kingwarpc.tail1234.ts.net:8097/'), 'wss://kingwarpc.tail1234.ts.net:8098/v1/node');
    assert.equal(nodeUrl('https://[fd7a::1]:8097'), 'wss://[fd7a::1]:8098/v1/node');
    assert.equal(nodeUrl('nonsense'), null);
  });

  it('negotiate picks the highest shared version', () => {
    assert.equal(negotiate(1, 1), 1);
    assert.equal(negotiate(1, 3), 1);
    assert.equal(negotiate(2, 3), null);
    assert.equal(negotiate(3, 2), null);
  });

  it('close codes match §3.8', () => {
    assert.deepEqual(
      { r: CLOSE.RESTARTING, u: CLOSE.UNAUTHORIZED, v: CLOSE.REVOKED, s: CLOSE.SUPERSEDED, d: CLOSE.NODE_DISABLED, p: CLOSE.PROTOCOL_UNSUPPORTED, t: CLOSE.HELLO_TIMEOUT, b: CLOSE.BINARY_FRAME, l: CLOSE.RATE_LIMITED },
      { r: 1012, u: 4001, v: 4003, s: 4009, d: 4010, p: 4400, t: 4408, b: 4415, l: 4429 },
    );
  });
});

describe('fact.sensor.node: parity with the Mate gateway (FIX-50)', () => {
  const sensors = (fn: (p: Record<string, any>) => void): unknown => {
    const f = structuredClone(fixture('fact.sensor.node')) as { payload: Record<string, any> };
    fn(f.payload);
    return f;
  };

  it('the live cap is 768 B for sensors and stays 512 B for the other live topics', () => {
    assert.equal(livePayloadMax('fact.sensor.node'), 768);
    assert.equal(livePayloadMax('fact.presence.node'), LIVE_PAYLOAD_MAX);
    assert.equal(livePayloadMax('fact.voice.level'), 512);
    const over = structuredClone(fixture('fact.sensor.node')) as { payload: Record<string, any> };
    over.payload.notif = { total: 9999, apps: [] };
    over.payload.pad = 'x'.repeat(800);
    assert.ok(bad(over, 'node->gw').message.includes('768'), 'the sensors cap is the one reported');
    const wide = structuredClone(fixture('fact.presence.node')) as { payload: Record<string, any> };
    for (let i = 0; i < 10; i++) wide.payload[`k${i}`] = 'x'.repeat(60);
    assert.ok(bad(wide, 'node->gw').message.includes('512'));
  });

  it('an empty snapshot is not a reading', () => {
    for (const fn of [(p: Record<string, any>) => { for (const k of Object.keys(p)) delete p[k]; }, (p: Record<string, any>) => { for (const k of Object.keys(p)) delete p[k]; p.motion = null; }, (p: Record<string, any>) => { for (const k of Object.keys(p)) p[k] = null; }]) {
      assert.equal(bad(sensors(fn), 'node->gw').code, 'VALIDATION_ERROR');
    }
  });

  it('an app label is a whole-string name: letters, digits, . - _ and spaces, 1..24 code points', () => {
    const set = (app: string) => sensors((p) => { p.notif.apps[0].app = app; });
    for (const label of ['Hi\nbob: секрет 1234', 'Gmail\n', 'a:b', '<b>x</b>', 'a/b', '\tx', '', 'a'.repeat(25), '\nGmail', 'Gmail\r\n']) {
      assert.equal(bad(set(label), 'node->gw').code, 'VALIDATION_ERROR', JSON.stringify(label));
    }
    for (const label of ['Telegram', 'com.x', 'Mail-2', 'Gmail App', 'Ёж', 'я'.repeat(24), 'a'.repeat(24), '_', '𝒜'.repeat(24)]) {
      validateFrame(set(label), 'node->gw');
    }
    assert.equal(bad(set('𝒜'.repeat(25)), 'node->gw').code, 'VALIDATION_ERROR', '25 code points');
  });

  it('the total is not below the sum of the apps', () => {
    const set = (total: number) => sensors((p) => { p.notif = { total, apps: [{ app: 'Telegram', n: 4 }, { app: 'Gmail', n: 3 }] }; });
    validateFrame(set(7), 'node->gw');
    validateFrame(set(9999), 'node->gw');
    assert.ok(bad(set(6), 'node->gw').message.includes('below the sum'));
  });

  it('an error does not echo a long key', () => {
    const key = 'k'.repeat(300);
    for (const fn of [(p: Record<string, any>) => { p[key] = {}; }, (p: Record<string, any>) => { p.notif[key] = 1; }, (p: Record<string, any>) => { p.usage[key] = 1; }]) {
      const e = bad(sensors(fn), 'node->gw');
      assert.ok(e.message.length <= 120 && !e.message.includes('k'.repeat(33)), e.message);
    }
  });
});
