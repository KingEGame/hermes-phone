import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { NodeTtsNativeEvent } from '../../modules/hermes-background';
import { defaultNodeConfig } from './configCache';
import { createNodeEvents, type TtsEvent } from './events';
import { MIC_CAPABILITY, SPEAKER_CAPABILITY, nodeHello } from './protocol';
import { NodeSpeakerBridge, ttsEventFromNative, type NativeSpeaker } from './tts';

function fakeSpeaker(available = true) {
  const calls: Array<[string, unknown]> = [];
  let onTts: ((e: NodeTtsNativeEvent) => void) | null = null;
  let onFrame: ((id: number | null) => void) | null = null;
  let subscribed = 0;
  let unsubscribed = 0;
  const native: NativeSpeaker = {
    available,
    config: (a) => void calls.push(['config', a]),
    stop: (r) => void calls.push(['stop', r]),
    onTts: (h) => {
      onTts = h;
      subscribed++;
      return () => {
        unsubscribed++;
        onTts = null;
      };
    },
    onFrame: (h) => {
      onFrame = h;
      subscribed++;
      return () => {
        unsubscribed++;
        onFrame = null;
      };
    },
  };
  return {
    native,
    calls,
    tts: (e: unknown) => onTts?.(e as NodeTtsNativeEvent),
    frame: (id: number | null) => onFrame?.(id),
    subscribed: () => subscribed,
    unsubscribed: () => unsubscribed,
    hasHandlers: () => onTts !== null || onFrame !== null,
  };
}

function bridge(over: { available?: boolean } = {}) {
  const fake = fakeSpeaker(over.available ?? true);
  const events = createNodeEvents();
  const got: TtsEvent[] = [];
  events.tts.on((e) => got.push(e));
  const touches: Array<number | null> = [];
  const logs: string[] = [];
  let config = defaultNodeConfig();
  const b = new NodeSpeakerBridge({ native: fake.native, events, touch: (id) => touches.push(id), config: () => config, log: (l) => logs.push(l) });
  return { b, fake, got, touches, logs, setConfig: (c: typeof config) => void (config = c) };
}

describe('ttsEventFromNative', () => {
  const started = { type: 'started', utt: 'c.0', corr: 'c', seq: 2, startedMs: 1_795_300_130_310, envelope: [0, 0.4, 1.7, -3, 'x', null] };

  it('started: the first audible sample is on THIS phone\'s clock already (no skew), the envelope is clamped to 0..1', () => {
    assert.deepEqual(ttsEventFromNative(started), {
      type: 'started',
      utt: 'c.0',
      corr: 'c',
      seq: 2,
      startedLocalMs: 1_795_300_130_310,
      envelope: [0, 0.4, 1, 0],
    });
  });

  it('ended: done / stopped / failed with the played milliseconds and a bounded reason', () => {
    for (const state of ['done', 'stopped', 'failed'] as const) {
      assert.deepEqual(ttsEventFromNative({ type: 'ended', utt: 'c.0', corr: 'c', state, playedMs: 1234, reason: 'barge_in' }), {
        type: 'ended',
        utt: 'c.0',
        corr: 'c',
        state,
        playedMs: 1234,
        reason: 'barge_in',
      });
    }
    const long = ttsEventFromNative({ type: 'ended', utt: 'u', corr: 'c', state: 'failed', playedMs: -5, reason: 'x'.repeat(500) });
    assert.equal(long?.type === 'ended' && long.reason.length, 64);
    assert.equal(long?.type === 'ended' && long.playedMs, 0);
  });

  it('duck: on and off', () => {
    assert.deepEqual(ttsEventFromNative({ type: 'duck', on: true }), { type: 'duck', on: true });
    assert.deepEqual(ttsEventFromNative({ type: 'duck', on: false }), { type: 'duck', on: false });
  });

  it('anything else is null and never throws', () => {
    for (const bad of [
      null,
      undefined,
      42,
      'started',
      {},
      { type: 'nope' },
      { ...started, utt: '' },
      { ...started, corr: undefined },
      { ...started, startedMs: 'now' },
      { ...started, startedMs: Number.NaN },
      { type: 'ended', utt: 'u', corr: 'c', state: 'paused' },
      { type: 'duck', on: 'yes' },
    ]) {
      assert.equal(ttsEventFromNative(bad), null, JSON.stringify(bad));
    }
  });
});

describe('NodeSpeakerBridge', () => {
  it('forwards native speaker events to nodeEvents.tts, in order', () => {
    const { b, fake, got } = bridge();
    b.start();
    fake.tts({ type: 'started', utt: 'a.0', corr: 'a', seq: 0, startedMs: 1000, envelope: [0.5] });
    fake.tts({ type: 'duck', on: true });
    fake.tts({ type: 'ended', utt: 'a.0', corr: 'a', state: 'stopped', playedMs: 300, reason: 'barge_in' });
    assert.deepEqual(
      got.map((e) => e.type + (e.type === 'ended' ? `:${e.state}` : '')),
      ['started', 'duck', 'ended:stopped'],
    );
  });

  it('a frame that never reaches JS touches the channel with its socket id', () => {
    const { b, fake, touches } = bridge();
    b.start();
    fake.frame(7);
    fake.frame(null);
    assert.deepEqual(touches, [7, null]);
  });

  it('hands the audio group of the config (volume, duck depth) to the native speaker at start and on every change', () => {
    const { b, fake, setConfig } = bridge();
    b.start();
    const first = fake.calls.filter(([k]) => k === 'config');
    assert.equal(first.length, 1);
    assert.equal((first[0]![1] as { volume: number }).volume, defaultNodeConfig().audio.volume);
    const next = JSON.parse(JSON.stringify(defaultNodeConfig())) as ReturnType<typeof defaultNodeConfig>;
    next.audio.volume = 0.4;
    next.audio.duck_db = -18;
    setConfig(next);
    b.onConfig(next);
    const last = fake.calls.filter(([k]) => k === 'config').pop()![1] as { volume: number; duck_db: number };
    assert.equal(last.volume, 0.4);
    assert.equal(last.duck_db, -18);
  });

  it('an unknown native event is dropped (and noted), not thrown', () => {
    const { b, fake, got, logs } = bridge();
    b.start();
    fake.tts({ type: 'weird' });
    assert.equal(got.length, 0);
    assert.equal(logs.length, 1);
  });

  it('dispose() unsubscribes and silences the speaker; nothing is forwarded after it', () => {
    const { b, fake, got, touches } = bridge();
    b.start();
    b.dispose();
    assert.equal(fake.unsubscribed(), 2);
    assert.deepEqual(fake.calls.filter(([k]) => k === 'stop'), [['stop', 'switched_off']]);
    fake.tts({ type: 'duck', on: true });
    fake.frame(1);
    assert.equal(got.length, 0);
    assert.equal(touches.length, 0);
    b.dispose(); // twice is fine
    assert.equal(fake.calls.filter(([k]) => k === 'stop').length, 1);
  });

  it('without the native module it subscribes to nothing and never stops anything', () => {
    const { b, fake } = bridge({ available: false });
    b.start();
    b.onConfig(defaultNodeConfig());
    b.dispose();
    assert.equal(fake.subscribed(), 0);
    assert.deepEqual(fake.calls, []);
  });

  it('start() twice subscribes once', () => {
    const { b, fake } = bridge();
    b.start();
    b.start();
    assert.equal(fake.subscribed(), 2);
  });
});

describe('the speaker capability', () => {
  const hello = (extra?: readonly string[]) =>
    nodeHello({ nodeId: 'pixel7', installId: 'i', token: 't', configVersion: 0, outbox: { pending: 0, last_seq: 0 }, clockMs: 1, extraCapabilities: extra });

  it('node.hello declares `speaker` only when the build has it, next to `mic`', () => {
    assert.equal(SPEAKER_CAPABILITY, 'speaker');
    assert.ok(!(hello().capabilities ?? []).includes('speaker'));
    assert.deepEqual(hello([MIC_CAPABILITY, SPEAKER_CAPABILITY]).capabilities, ['face', 'notify', 'status', 'mic', 'speaker']);
    assert.deepEqual(hello([SPEAKER_CAPABILITY]).capabilities, ['face', 'notify', 'status', 'speaker']);
  });
});

// ── boundaries: where the audio goes ─────────────────────────────────────
const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE_SRC = join(HERE, '..', '..', 'modules', 'hermes-background', 'android', 'src', 'main', 'java', 'expo', 'modules', 'hermesbackground');
const read = (name: string) => readFileSync(join(MODULE_SRC, name), 'utf8');

describe('the speaker boundaries (MP-N16)', () => {
  it('the module hands tts.* frames to the native speaker BEFORE it emits anything to JS, and never emits their text', () => {
    const src = read('HermesBackgroundModule.kt');
    const onMessage = src.slice(src.indexOf('override fun onMessage'), src.indexOf('override fun onClosed'));
    const route = onMessage.indexOf('SpeakerFrames.looksLikeTts(text)');
    const toJs = onMessage.indexOf('emit("onSocketMessage"');
    assert.ok(route > 0 && toJs > route, 'the routing comes first');
    assert.ok(/NodeSpeaker\.onFrame\(/.test(onMessage));
    assert.ok(/return\n/.test(onMessage.slice(route, toJs)), 'a routed frame returns before the JS emit');
    // the light event carries the socket id only: no text, no audio
    assert.ok(/emit\("onNodeFrame", mapOf\("id" to id\)\)/.test(onMessage));
  });

  it('the speaker never starts the microphone and only uses NodeAudio for the `speaking` flag and the uplink type', () => {
    const src = read('NodeSpeaker.kt');
    const uses = [...src.matchAll(/NodeAudio\.(\w+)/g)].map((m) => m[1]).sort();
    assert.deepEqual([...new Set(uses)], ['Uplink', 'setSpeaking']);
  });

  it('the audio path is native only: no sample, no base64 and no tts text exists in the JS speaker files', () => {
    for (const f of ['tts.ts', 'tts.device.ts']) {
      const text = readFileSync(join(HERE, f), 'utf8');
      assert.ok(!/atob|btoa|Buffer|base64|\.pcm\b|\bdata:/i.test(text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), `${f} touches audio data`);
    }
    // the native event type names no field that could carry a sample or a sentence
    const idx = readFileSync(join(HERE, '..', '..', 'modules', 'hermes-background', 'index.ts'), 'utf8');
    const decl = idx.slice(idx.indexOf('export type NodeTtsNativeEvent'), idx.indexOf('const native ='));
    assert.ok(!/\b(data|pcm|samples|text)\b/.test(decl.replace(/\/\*[\s\S]*?\*\//g, '')));
  });

  it('AudioTrack is on the voice-communication route (the echo canceller\'s reference) and nothing is written to disk', () => {
    const src = read('NodeSpeaker.kt');
    assert.ok(/USAGE_VOICE_COMMUNICATION/.test(src) && /MODE_IN_COMMUNICATION/.test(src));
    assert.ok(/WRITE_NON_BLOCKING/.test(src), 'the engine must never block on the speaker');
    for (const name of ['NodeSpeaker.kt', 'NodeSpeakerCore.kt']) {
      assert.ok(!/FileOutputStream|openFileOutput|File\(|MediaStore|MediaRecorder|Log\.\w\([^)]*(text|data)/.test(read(name)), `${name} writes a file or logs content`);
    }
  });

  it('every module Kotlin file the card added is listed in the JVM test script (the pure core is compiled with its test)', () => {
    const script = readFileSync(join(HERE, '..', '..', 'scripts', 'kotlin-jvm-test.sh'), 'utf8');
    assert.ok(/NodeSpeakerCore\.kt/.test(script));
    assert.ok(readdirSync(join(HERE, '..', '..', 'modules', 'hermes-background', 'android', 'src', 'test', 'java', 'expo', 'modules', 'hermesbackground')).includes('NodeSpeakerCoreTest.kt'));
  });
});
