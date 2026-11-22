import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FaceEvent } from '../node/events';
import type { ExpressPayload } from '../node/protocol';
import { FaceController, FPS_THERMAL_MODERATE, FPS_THERMAL_SEVERE, TTS_HOLD_MS, expressCaption, frameFps, speakEnvelope, thermalFps } from './controller';
import { defaultSpec } from './defaultSpec';
import { PyRandom } from './pyrandom';
import { rasterise, compare } from './raster';
import { EXPRESSIONS } from './spec';

const express = (expression: string, busId: number, extra: Partial<ExpressPayload> = {}): FaceEvent => ({
  type: 'express',
  payload: { expression: expression as ExpressPayload['expression'], speaking: false, intensity: 0.8, gaze: 'center', mouth: 'normal', ...extra },
  busId,
  frameTs: 0,
  appliedLocalMs: 0,
});

function setup() {
  let nowMs = 5_000_000;
  const face = new FaceController(defaultSpec, { clock: () => nowMs, rng: new PyRandom(11) });
  return { face, advance: (ms: number) => void (nowMs += ms), now: () => nowMs };
}

describe('frame rate', () => {
  it('a heat cap from the desk lowers the frame rate and lifts again with null', () => {
    const { face } = setup();
    face.apply(express('joy', 1));
    assert.equal(face.frame().intervalMs, 1000 / 30);
    face.setFpsCap(12);
    assert.equal(face.frame().intervalMs, 1000 / 12);
    face.setFpsCap(null);
    assert.equal(face.frame().intervalMs, 1000 / 30);
  });

  it('12 fps for calm, away, sleep; 20 pensive; 30 otherwise (app.py frame_fps)', () => {
    for (const name of EXPRESSIONS) {
      const want = ['calm', 'away', 'sleep'].includes(name) ? 12 : name === 'pensive' ? 20 : 30;
      assert.equal(frameFps(name), want, name);
    }
  });

  it('is lowered when the phone is hot, never raised', () => {
    assert.equal(thermalFps('joy', 'none'), 30);
    assert.equal(thermalFps('joy', 'light'), 30);
    assert.equal(thermalFps('joy', 'moderate'), FPS_THERMAL_MODERATE);
    assert.equal(thermalFps('joy', 'severe'), FPS_THERMAL_SEVERE);
    assert.equal(thermalFps('joy', 'shutdown'), FPS_THERMAL_SEVERE);
    assert.equal(thermalFps('calm', 'moderate'), 12, 'already below the cap');
    assert.equal(thermalFps('calm', null), 12);
  });

  it('the controller asks for the interval of the expression on screen', () => {
    const { face } = setup();
    assert.equal(Math.round(face.frame().intervalMs), Math.round(1000 / 12));
    face.apply(express('thinking', 1));
    assert.equal(Math.round(face.frame().intervalMs), Math.round(1000 / 30));
    face.setThermal('severe');
    assert.equal(Math.round(face.frame().intervalMs), Math.round(1000 / 6));
    face.setThermal('none');
    face.apply(express('pensive', 2));
    assert.equal(face.frame().intervalMs, 50);
  });
});

describe('FaceController: events from the node channel', () => {
  it('starts calm with the spec caption, and no offline mark', () => {
    const { face } = setup();
    const f = face.frame();
    assert.equal(f.expression, 'calm');
    assert.equal(f.offline, false);
    assert.equal(f.caption, defaultSpec.calm.caption);
  });

  it('applies an express: tween, caption from the spec, Russian text unchanged', () => {
    const { face, advance } = setup();
    face.apply(express('away', 10));
    assert.equal(face.frame().caption, 'Меня нет');
    advance(1000);
    assert.equal(face.frame().expression, 'away');
    face.apply(express('joy', 11, { caption: '  Получилось! ' }));
    assert.equal(face.frame().caption, 'Получилось!', 'payload caption wins, trimmed');
    face.apply(express('thinking', 12, { caption: '   ' }));
    assert.equal(face.frame().caption, defaultSpec.thinking.caption, 'blank caption falls back to the default');
  });

  it('draws different pictures for different expressions (it is not stuck)', () => {
    const { face, advance } = setup();
    advance(2000);
    const calm = rasterise(face.frame().list);
    face.apply(express('problem', 20));
    advance(2000);
    const problem = rasterise(face.frame().list);
    assert.ok(compare(calm, problem).mad > 0.3);
  });

  it('ignores an unknown expression name', () => {
    const { face } = setup();
    face.apply(express('dancing', 5));
    assert.equal(face.frame().expression, 'calm');
  });

  it('never goes back: an older bus_id is dropped, an equal or newer one applies (§4.1 rule 3)', () => {
    const { face } = setup();
    face.apply(express('joy', 100));
    face.apply(express('problem', 99));
    assert.equal(face.expression, 'joy');
    face.apply(express('focus', 100));
    assert.equal(face.expression, 'focus');
    face.apply(express('sleep', 101));
    assert.equal(face.expression, 'sleep');
  });

  it('calm event drops to the calm idle; reason offline also shows the "PC offline" mark', () => {
    const { face, advance } = setup();
    face.apply(express('thinking', 1));
    face.apply({ type: 'calm', reason: 'stale' });
    advance(1000);
    let f = face.frame();
    assert.equal(f.expression, 'calm');
    assert.equal(f.offline, false);
    face.apply(express('joy', 2));
    face.apply({ type: 'calm', reason: 'offline' });
    f = face.frame();
    assert.equal(f.expression, 'calm');
    assert.equal(f.offline, true);
    face.apply(express('focus', 3));
    assert.equal(face.frame().offline, false, 'a frame from the PC clears the mark');
  });

  it('the link state alone sets and clears the mark', () => {
    const { face } = setup();
    face.setLink('connecting');
    assert.equal(face.frame().offline, false);
    face.setLink('offline');
    assert.equal(face.frame().offline, true);
    face.setLink('connecting');
    assert.equal(face.frame().offline, true, 'still offline until it is live again');
    face.setLink('live');
    assert.equal(face.frame().offline, false);
  });

  it('speak: the mouth follows the envelope from the start time; never starts in the future', () => {
    const { face, advance, now } = setup();
    face.apply(express('speaking', 1));
    advance(1000);
    const env = [0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9];
    face.apply({ type: 'speak', payload: { id: 'a', ts: 0, text: 'Привет', envelope: env }, busId: 2, startLocalMs: now() + 400 });
    const open = (): number => {
      const poly = face.frame().list.ops.filter((o) => o.k === 'poly');
      const pts = (poly[poly.length - 1] as unknown as { pts: [number, number][] }).pts;
      return Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1]));
    };
    const during = open();
    advance(600);
    assert.ok(open() > 0);
    advance(2000);
    const after = open();
    assert.notEqual(during, after, 'the mouth went back to the resting shape when the envelope ended');
  });

  it('listening shows the meter, which moves while it idles', () => {
    const { face, advance } = setup();
    face.apply(express('listening', 1));
    advance(1000);
    const a = JSON.stringify(face.frame().list.ops.filter((o) => o.k === 'rect'));
    advance(700);
    const b = JSON.stringify(face.frame().list.ops.filter((o) => o.k === 'rect'));
    assert.ok(a.length > 10 && a !== b);
  });
});

describe('payload helpers', () => {
  it('expressCaption', () => {
    assert.equal(expressCaption({ caption: ' Думаю ' }, 'x'), 'Думаю');
    assert.equal(expressCaption({}, 'x'), 'x');
    assert.equal(expressCaption({ caption: 5 }, 'x'), 'x');
  });
  it('speakEnvelope clamps to 0..1 and drops non-numbers', () => {
    assert.deepEqual(speakEnvelope([0.5, 2, -1, 'a', null, NaN]), [0.5, 1, 0]);
    assert.deepEqual(speakEnvelope(undefined), []);
  });
});

// ── MP-N16: the mouth of the node's own speaker ─────────────────────────────
import type { TtsEvent } from '../node/events';
import { IndicatorStore } from '../node/liveIndicators';

const started = (utt: string, startedLocalMs: number, envelope: number[], corr = 'c'): TtsEvent => ({ type: 'started', utt, corr, seq: 0, startedLocalMs, envelope });
const ended = (utt: string, state: 'done' | 'stopped' | 'failed', corr = 'c'): TtsEvent => ({ type: 'ended', utt, corr, state, playedMs: 0, reason: '' });
const speakEvent = (id: string, startLocalMs: number, envelope: number[]): FaceEvent => ({ type: 'speak', payload: { id, ts: 0, text: 'x', envelope }, busId: 9, startLocalMs });

/** Height of the mouth polygon (the last `poly` of the draw list), as the existing speak test measures it. */
function mouthOpen(face: FaceController): number {
  const poly = face.frame().list.ops.filter((o) => o.k === 'poly');
  const pts = (poly[poly.length - 1] as unknown as { pts: [number, number][] }).pts;
  return Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1]));
}

const ENV = [0, 0.2, 0.9, 0.9, 0.3, 0.8, 0.1, 0.7, 0.7, 0.2, 0, 0.5, 0.9, 0.4, 0, 0];

/**
 * The mouth sampled every 50 ms for `n` samples, starting now, for a sentence whose first audible sample is
 * `startOffsetMs` from now (negative = already started). `how` = the node's speaker, or a cmd.pet.speak for comparison.
 */
function mouthTrack(startOffsetMs: number, n: number, how: 'tts' | 'pet' = 'tts', envelope: number[] = ENV): number[] {
  const { face, advance, now } = setup();
  face.apply(express('speaking', 1));
  advance(5000); // the tween to `speaking` is over
  if (how === 'tts') face.applyTts(started('c.0', now() + startOffsetMs, envelope));
  else face.apply(speakEvent('x', now() + startOffsetMs, envelope));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    out.push(mouthOpen(face));
    advance(50);
  }
  return out;
}

describe('tts: the mouth is anchored to the first audible sample (§4.4)', () => {
  it('the same envelope from the same start moves the mouth exactly like cmd.pet.speak does (the MP-N4 path)', () => {
    const viaTts = mouthTrack(-100, 18, 'tts');
    const viaPet = mouthTrack(-100, 18, 'pet');
    assert.deepEqual(viaTts, viaPet);
    assert.ok(new Set(viaTts.map((v) => v.toFixed(3))).size > 3, 'the mouth really moves');
  });

  it('the anchor places the mouth in time: anchored 200 ms later, every sample is the earlier mouth 4 steps on', () => {
    // Sampled every 50 ms; the offsets are 25 ms off the 50 ms grid so no sample sits exactly on a step edge (float noise).
    const early = mouthTrack(-25, 14); // x = i + 0.5
    const late = mouthTrack(+175, 18); // x = i − 3.5, i.e. the same phase 4 samples later
    for (let i = 0; i < early.length; i++) assert.equal(late[i + 4], early[i], `sample ${i}`);
    assert.ok(late[0] === late[1] && late[1] === late[2] && late[2] === late[3], 'at rest until the first audible sample');
    assert.notEqual(late[4], late[3], 'and moving from it');
  });

  it('a start in the future (the speaker\'s timestamp runs ahead of the head) keeps the mouth at rest until then', () => {
    const { face, advance, now } = setup();
    face.apply(express('speaking', 1));
    advance(1000);
    const rest = mouthOpen(face);
    face.applyTts(started('c.0', now() + 300, ENV));
    assert.equal(mouthOpen(face), rest, 'not before the audio');
    advance(200);
    assert.equal(mouthOpen(face), rest, '100 ms before it');
    advance(100 + 150); // 150 ms into the sentence: ENV[3] = 0.9
    assert.notEqual(mouthOpen(face), rest);
  });

  it('a barge-in stop closes the mouth at once, while the envelope would have gone on', () => {
    const { face, advance, now } = setup();
    face.apply(express('speaking', 1));
    advance(1000);
    const rest = mouthOpen(face);
    face.applyTts(started('c.0', now(), new Array(40).fill(0.9)));
    advance(500);
    assert.notEqual(mouthOpen(face), rest, 'talking');
    face.applyTts(ended('c.0', 'stopped'));
    assert.equal(mouthOpen(face), rest, 'silent in the same instant');
    advance(500);
    assert.equal(mouthOpen(face), rest);
  });

  it('gapless sentences: done of one and started of the next never close the mouth in between', () => {
    const { face, advance, now } = setup();
    face.apply(express('speaking', 1));
    advance(1000);
    const rest = mouthOpen(face);
    face.applyTts(started('c.0', now() - 400, new Array(10).fill(0.9))); // 500 ms long, 100 ms left
    advance(100);
    face.applyTts(ended('c.0', 'done'));
    face.applyTts(started('c.1', now(), new Array(10).fill(0.9)));
    advance(50);
    assert.notEqual(mouthOpen(face), rest, 'the next sentence is already moving');
  });
});

describe('tts: no double drive (§4.6 rule 1)', () => {
  const sampled = (drive: (face: FaceController, now: () => number) => void): number[] => {
    const { face, advance, now } = setup();
    face.apply(express('speaking', 1));
    advance(1000);
    face.applyTts(started('c.0', now(), ENV, 'corr-a'));
    drive(face, now);
    const out: number[] = [];
    for (let i = 0; i < 12; i++) {
      advance(50);
      out.push(mouthOpen(face));
    }
    return out;
  };

  it('a cmd.pet.speak that arrives while the node speaks does not touch the mouth', () => {
    const alone = sampled(() => {});
    const withPet = sampled((face, now) => face.apply(speakEvent('other-reply', now(), new Array(30).fill(1))));
    assert.deepEqual(withPet, alone);
  });

  it('a cmd.pet.speak for the SAME reply is ignored even long after its sentence ended; another reply later is followed as before', () => {
    const { face, advance, now } = setup();
    face.apply(express('speaking', 1));
    advance(1000);
    face.applyTts(started('corr-a.0', now(), [0.9, 0.9], 'corr-a'));
    advance(100);
    face.applyTts(ended('corr-a.0', 'done', 'corr-a'));
    advance(10_000); // far past the hold: only the correlation id still says "this reply is the node's"
    const rest = mouthOpen(face);
    face.apply(speakEvent('corr-a', now(), new Array(30).fill(0.9)));
    advance(100);
    assert.equal(mouthOpen(face), rest, 'same reply: no second drive');
    // a different reply, long after: the PC speaks it (fallback to the PC speaker) and the face follows as before
    face.apply(speakEvent('corr-b', now(), new Array(30).fill(0.9)));
    advance(100);
    assert.notEqual(mouthOpen(face), rest);
  });

  it('inside the hold after a sentence ended, even an unrelated pet.speak is held back', () => {
    const { face, advance, now } = setup();
    face.apply(express('speaking', 1));
    advance(1000);
    const rest = mouthOpen(face);
    face.applyTts(started('c.0', now(), [0.9], 'corr-a'));
    face.applyTts(ended('c.0', 'done', 'corr-a'));
    advance(TTS_HOLD_MS - 100); // the one-sentence envelope (50 ms) has run out: the mouth is at rest again
    assert.equal(mouthOpen(face), rest);
    face.apply(speakEvent('late', now(), new Array(30).fill(0.9)));
    advance(100);
    assert.equal(mouthOpen(face), rest);
  });

  it('without the node speaker the PC-speaker path is untouched (cmd.pet.speak still drives the mouth)', () => {
    const { face, advance, now } = setup();
    face.apply(express('speaking', 1));
    advance(1000);
    const rest = mouthOpen(face);
    face.apply(speakEvent('x', now(), new Array(30).fill(0.9)));
    advance(100);
    assert.notEqual(mouthOpen(face), rest);
  });
});

describe('tts: the indicator strip and the local meter on the face', () => {
  it('frame().indicators is null until a source is set, then whatever the source says for the current expression', () => {
    const { face } = setup();
    assert.equal(face.frame().indicators, null);
    const store = new IndicatorStore(() => 1);
    store.setMic({ present: true, state: 'listening', why: null, gate: true });
    face.setIndicatorSource((expression) => store.view(expression));
    face.apply(express('listening', 1));
    const v = face.frame().indicators!;
    assert.equal(v.mic, 'bright');
    assert.equal(v.meterFromLocalMic, true);
    face.setIndicatorSource(null);
    assert.equal(face.frame().indicators, null);
  });

  it('the listening meter follows the LOCAL level (dBFS), and only while the expression is `listening`', () => {
    const { face, advance } = setup();
    face.apply(express('listening', 1));
    advance(1000);
    face.feedMicDb(-70);
    const quiet = JSON.stringify(face.frame().list.ops.filter((o) => o.k === 'rect'));
    face.feedMicDb(-22);
    const loud = JSON.stringify(face.frame().list.ops.filter((o) => o.k === 'rect'));
    assert.notEqual(quiet, loud, 'the bars move with the level');
    // another expression: the call is a no-op (a timer may call it unconditionally)
    face.apply(express('thinking', 2));
    advance(1000);
    const before = JSON.stringify(face.frame().list.ops);
    face.feedMicDb(-22);
    assert.equal(JSON.stringify(face.frame().list.ops), before);
  });

  it('offline: the face is calm and local, the meter is not fed', () => {
    const { face, advance } = setup();
    face.apply(express('listening', 1));
    advance(1000);
    face.setLink('offline');
    face.apply({ type: 'calm', reason: 'offline' });
    const before = JSON.stringify(face.frame().list.ops);
    face.feedMicDb(-22);
    assert.equal(JSON.stringify(face.frame().list.ops), before);
  });
});
