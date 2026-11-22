import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TtsEvent } from './events';
import {
  IDLE_INPUT,
  LABEL_CAMERA_BLOCKED,
  LABEL_CAMERA_NEAR,
  LABEL_CAMERA_NONE,
  LABEL_CAMERA_OFF,
  LABEL_CAMERA_PAUSED,
  LABEL_HEARING,
  LABEL_MIC_BLOCKED,
  LABEL_MIC_LISTENING,
  LABEL_MIC_OFF,
  LABEL_MIC_QUIET,
  indicatorView,
  meterLevel,
  type IndicatorInput,
} from './indicators';
import { IndicatorStore, PULSE_MS, REPLY_GRACE_MS } from './liveIndicators';

/** An input with the mic present and listening, gate closed, nothing else going on. */
const base = (over: Partial<IndicatorInput> = {}): IndicatorInput => ({
  ...IDLE_INPUT,
  mic: { present: true, state: 'listening', why: null, gate: false },
  ...over,
});
const withMic = (mic: Partial<IndicatorInput['mic']>, over: Partial<IndicatorInput> = {}): IndicatorInput =>
  base({ mic: { present: true, state: 'listening', why: null, gate: false, ...mic }, ...over });
const withCamera = (camera: Partial<IndicatorInput['camera']>, over: Partial<IndicatorInput> = {}): IndicatorInput =>
  base({ camera: { present: true, burst: false, result: null, pause: null, ...camera }, ...over });

// One test per row of the table in voice spec §6.3.
describe('indicators: the §6.3 table', () => {
  it('row 1 — mic listening, gate closed: dim mic glyph, «микрофон: слушает», the expression is the PC\'s', () => {
    const v = indicatorView(base({ expression: 'thinking' }));
    assert.equal(v.mic, 'dim');
    assert.equal(v.caption, LABEL_MIC_LISTENING);
    assert.equal(v.caption, 'микрофон: слушает');
    assert.equal(v.offlineMark, false);
    assert.equal(v.meterFromLocalMic, false, 'only `listening` draws the meter');
    assert.deepEqual(v.pulse, { mic: false, camera: false });
  });

  it('row 2 — gate open (someone talks): the glyph brightens, «слышу»', () => {
    const v = indicatorView(withMic({ gate: true }));
    assert.equal(v.mic, 'bright');
    assert.equal(v.caption, LABEL_HEARING);
    assert.equal(v.caption, 'слышу');
  });

  it('row 3 — `listening` expression: the 5-bar meter is fed from the LOCAL mic level', () => {
    assert.equal(indicatorView(base({ expression: 'listening' })).meterFromLocalMic, true);
    assert.equal(indicatorView(withMic({ gate: true }, { expression: 'listening' })).meterFromLocalMic, true);
    // not without a listening microphone, not for another expression, not while our own voice is playing
    assert.equal(indicatorView(withMic({ state: 'paused', why: 'pc_not_listening' }, { expression: 'listening' })).meterFromLocalMic, false);
    assert.equal(indicatorView(base({ expression: 'thinking' })).meterFromLocalMic, false);
    assert.equal(indicatorView(base({ expression: 'listening', replying: true })).meterFromLocalMic, false);
    assert.equal(indicatorView(IDLE_INPUT).meterFromLocalMic, false, 'no microphone in this build');
  });

  it('row 4 — replying: the glyph is unchanged and the envelope drives the mouth', () => {
    const quiet = indicatorView(base({ replying: true, expression: 'speaking' }));
    assert.equal(quiet.mouthFromEnvelope, true);
    assert.equal(quiet.mic, indicatorView(base({ expression: 'speaking' })).mic);
    assert.equal(quiet.caption, LABEL_MIC_LISTENING);
    // the owner talks over it: the glyph still follows the gate, nothing else changes
    const talking = indicatorView(withMic({ gate: true }, { replying: true, expression: 'speaking' }));
    assert.equal(talking.mic, 'bright');
    assert.equal(talking.mouthFromEnvelope, true);
    assert.equal(indicatorView(base()).mouthFromEnvelope, false);
  });

  it('row 5 — barge-in duck: the mic glyph pulses once', () => {
    assert.deepEqual(indicatorView(base({ duckPulse: true })).pulse, { mic: true, camera: false });
    assert.deepEqual(indicatorView(base({ duckPulse: false })).pulse, { mic: false, camera: false });
    assert.equal(indicatorView(IDLE_INPUT).pulse.mic, false, 'a build without a mic has nothing to pulse');
  });

  it('row 6a — mic paused by the PC / yielded to the owner\'s dictation / consent off: struck glyph, «микрофон: выключен»', () => {
    for (const [state, why] of [
      ['paused', 'pc_not_listening'],
      ['yielded', 'yield'],
      ['stopped', 'consent'],
      ['stopped', 'silent'],
    ] as const) {
      const v = indicatorView(withMic({ state, why }));
      assert.equal(v.mic, 'struck', `${state}/${why}`);
      assert.equal(v.caption, LABEL_MIC_OFF, `${state}/${why}`);
    }
    assert.equal(LABEL_MIC_OFF, 'микрофон: выключен');
  });

  it('row 6b — quiet hours: struck glyph, «микрофон: тихие часы»', () => {
    const v = indicatorView(withMic({ state: 'stopped', why: 'quiet_hours' }));
    assert.equal(v.mic, 'struck');
    assert.equal(v.caption, LABEL_MIC_QUIET);
    assert.equal(LABEL_MIC_QUIET, 'микрофон: тихие часы');
  });

  it('row 6c — a mic the OS refused is struck and says so (an addition to the table, not "off")', () => {
    const v = indicatorView(withMic({ state: 'blocked', why: null }));
    assert.equal(v.mic, 'struck');
    assert.equal(v.caption, LABEL_MIC_BLOCKED);
  });

  it('row 7a — camera burst: the camera glyph pulses, «камера: рядом» / «камера: никого»', () => {
    const near = indicatorView(withCamera({ burst: true, result: 'near' }));
    assert.equal(near.camera, 'bright');
    assert.deepEqual(near.pulse, { mic: false, camera: true });
    assert.equal(near.caption, LABEL_CAMERA_NEAR);
    assert.equal(LABEL_CAMERA_NEAR, 'камера: рядом');
    const none = indicatorView(withCamera({ burst: true, result: 'none' }));
    assert.equal(none.caption, LABEL_CAMERA_NONE);
    assert.equal(LABEL_CAMERA_NONE, 'камера: никого');
    // between bursts: the glyph is dim, it does not pulse
    const idle = indicatorView(withCamera({ burst: false, result: 'near' }));
    assert.equal(idle.camera, 'dim');
    assert.equal(idle.pulse.camera, false);
  });

  it('row 7b — camera paused (thermal or quiet hours): struck glyph, «камера: пауза»', () => {
    for (const pause of ['thermal', 'quiet_hours'] as const) {
      const v = indicatorView(withMic({ state: 'paused', why: 'pc_not_listening' }, { camera: { present: true, burst: false, result: null, pause } }));
      assert.equal(v.camera, 'struck', pause);
      assert.equal(v.pulse.camera, false, pause);
    }
    // alone, the paused camera's caption shows; with a listening mic the mic's own state wins the single line
    const alone = indicatorView(withCamera({ pause: 'thermal' }, { mic: { present: false, state: 'stopped', why: null, gate: false } }));
    assert.equal(alone.caption, LABEL_CAMERA_PAUSED);
    assert.equal(LABEL_CAMERA_PAUSED, 'камера: пауза');
    assert.equal(indicatorView(withCamera({ pause: 'quiet_hours' })).caption, LABEL_MIC_LISTENING);
  });

  it('a camera that is switched off or refused by the OS is struck, with its own caption (not «пауза»)', () => {
    const noMic = { mic: { present: false, state: 'stopped' as const, why: null, gate: false } };
    const off = indicatorView(withCamera({ pause: 'off' }, noMic));
    assert.equal(off.camera, 'struck');
    assert.equal(off.caption, LABEL_CAMERA_OFF);
    const blocked = indicatorView(withCamera({ pause: 'blocked' }, noMic));
    assert.equal(blocked.camera, 'struck');
    assert.equal(blocked.caption, LABEL_CAMERA_BLOCKED);
    assert.equal(LABEL_CAMERA_OFF, 'камера: выключена');
    assert.equal(LABEL_CAMERA_BLOCKED, 'камера: недоступна');
  });

  it('row 8 — PC offline (120 s): both glyphs struck, the "PC offline" mark, a calm local face (no meter, no envelope)', () => {
    const v = indicatorView(withCamera({ burst: true, result: 'near' }, { pcOffline: true, expression: 'listening', replying: true, duckPulse: true }));
    assert.equal(v.mic, 'struck');
    assert.equal(v.camera, 'struck');
    assert.equal(v.offlineMark, true);
    assert.equal(v.caption, null);
    assert.equal(v.meterFromLocalMic, false);
    assert.equal(v.mouthFromEnvelope, false);
    assert.deepEqual(v.pulse, { mic: false, camera: false });
  });
});

describe('indicators: what the table leaves open', () => {
  it('a glyph for a sensor this build does not have is never drawn, offline or not', () => {
    const v = indicatorView(IDLE_INPUT);
    assert.equal(v.mic, 'hidden');
    assert.equal(v.camera, 'hidden');
    assert.equal(v.caption, null);
    const off = indicatorView({ ...IDLE_INPUT, pcOffline: true });
    assert.equal(off.mic, 'hidden');
    assert.equal(off.camera, 'hidden');
    assert.equal(off.offlineMark, true);
    // the one glyph that exists is struck, the other stays hidden
    const micOnly = indicatorView(base({ pcOffline: true }));
    assert.equal(micOnly.mic, 'struck');
    assert.equal(micOnly.camera, 'hidden');
  });

  it('one caption line: «слышу» beats a camera result, which beats the mic\'s own state', () => {
    assert.equal(indicatorView(withCamera({ burst: true, result: 'near' }, { mic: { present: true, state: 'listening', why: null, gate: true } })).caption, LABEL_HEARING);
    assert.equal(indicatorView(withCamera({ burst: true, result: 'none' })).caption, LABEL_CAMERA_NONE);
    assert.equal(indicatorView(withCamera({ burst: false, result: null })).caption, LABEL_MIC_LISTENING);
  });

  it('a mic that is starting is dim with no caption; an open gate on a mic that is not listening is not drawn', () => {
    const s = indicatorView(withMic({ state: 'starting' }));
    assert.equal(s.mic, 'dim');
    assert.equal(s.caption, null);
    const g = indicatorView(withMic({ state: 'yielded', why: 'yield', gate: true }));
    assert.equal(g.mic, 'struck');
    assert.notEqual(g.caption, LABEL_HEARING);
  });

  it('meterLevel: −60 dB is silence, −20 dB is full scale, in between is linear, garbage is 0', () => {
    assert.equal(meterLevel(-120), 0);
    assert.equal(meterLevel(-60), 0);
    assert.equal(meterLevel(-40), 0.5);
    assert.equal(meterLevel(-20), 1);
    assert.equal(meterLevel(0), 1);
    assert.equal(meterLevel(Number.NaN), 0);
  });
});

describe('IndicatorStore (the state the face reads once per frame)', () => {
  const started = (utt: string, startedLocalMs: number, n = 10): TtsEvent => ({ type: 'started', utt, corr: 'c', seq: 0, startedLocalMs, envelope: new Array(n).fill(0.5) });
  const ended = (utt: string, state: 'done' | 'stopped' | 'failed' = 'done'): TtsEvent => ({ type: 'ended', utt, corr: 'c', state, playedMs: 0, reason: '' });
  const mk = () => {
    let now = 1_000_000;
    const s = new IndicatorStore(() => now);
    s.setMic({ present: true, state: 'listening', why: null, gate: false });
    return { s, advance: (ms: number) => void (now += ms), now: () => now };
  };

  it('the glyph follows the gate at once and replying follows started/ended, across gapless sentences', () => {
    const { s, now } = mk();
    assert.equal(s.view('calm').mic, 'dim');
    s.setGate(true);
    assert.equal(s.view('calm').mic, 'bright');
    s.setGate(false);
    s.onTts(started('a', now()));
    assert.equal(s.view('speaking').mouthFromEnvelope, true);
    s.onTts(ended('a')); // `done` of a ...
    s.onTts(started('b', now())); // ... and `started` of b in the same instant: no gap in "replying"
    assert.equal(s.view('speaking').mouthFromEnvelope, true);
    s.onTts(ended('b', 'stopped'));
    assert.equal(s.view('speaking').mouthFromEnvelope, false, 'a barge-in stop ends it at once');
  });

  it('a duck pulses the mic glyph for PULSE_MS, then stops; the end of the hold does not pulse again', () => {
    const { s, advance } = mk();
    s.onTts({ type: 'duck', on: true });
    assert.equal(s.view('calm').pulse.mic, true);
    advance(PULSE_MS - 1);
    assert.equal(s.view('calm').pulse.mic, true);
    advance(2);
    assert.equal(s.view('calm').pulse.mic, false);
    s.onTts({ type: 'duck', on: false });
    assert.equal(s.view('calm').pulse.mic, false);
  });

  it('a reply whose `ended` was lost stops counting once its envelope ran out (plus a grace)', () => {
    const { s, advance, now } = mk();
    s.onTts(started('a', now(), 20)); // 20 × 50 ms = 1 s
    advance(1_000 + REPLY_GRACE_MS - 1);
    assert.equal(s.view('speaking').mouthFromEnvelope, true);
    advance(2);
    assert.equal(s.view('speaking').mouthFromEnvelope, false);
  });

  it('the link kind sets the offline mark; reset() forgets everything (the node was switched off)', () => {
    const { s } = mk();
    s.setLink('offline');
    assert.equal(s.view('calm').offlineMark, true);
    s.setLink('live');
    assert.equal(s.view('calm').offlineMark, false);
    s.reset();
    const v = s.view('calm');
    assert.equal(v.mic, 'hidden');
    assert.equal(v.caption, null);
  });
});
