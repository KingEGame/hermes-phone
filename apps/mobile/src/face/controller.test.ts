import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FaceEvent } from '../node/events';
import type { ExpressPayload } from '../node/protocol';
import { FaceController, FPS_THERMAL_MODERATE, FPS_THERMAL_SEVERE, expressCaption, frameFps, speakEnvelope, thermalFps } from './controller';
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
