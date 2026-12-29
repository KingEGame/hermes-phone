import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { Motion } from './motion';
import { PyRandom } from './pyrandom';
import { EXPRESSIONS, parseSpec, type FaceSpec } from './spec';

const DIR = dirname(fileURLToPath(import.meta.url));
const spec: FaceSpec = parseSpec(JSON.parse(readFileSync(join(DIR, 'assets', 'expressions.json'), 'utf8')));

interface Sample {
  t: number;
  target: string;
  tween: Record<string, Record<string, number>>;
  pose: Record<string, Record<string, number>>;
  weights: Record<string, number>;
  fx: { scale: number; dx: number; dy: number; angle: number; dim: number; mouth_width: number; stars: number[][]; rays: number[][][] };
  spin: number;
  blink_started: number | null;
  level: number | null;
}
interface Golden {
  format: string;
  version: number;
  seed: number;
  hash_seed: number;
  sample_hz: number;
  hold_s: number;
  order: string[];
  speech_envelope: number[];
  samples: Sample[];
}
const golden: Golden = JSON.parse(readFileSync(join(DIR, 'fixtures', 'motion.json'), 'utf8'));

/** The golden is rounded to 6 places; allow that plus a few ulps of libm difference. */
const TOL = 3e-6;
const near = (got: number | null, want: number | null, what: string): void => {
  if (want === null || got === null) return assert.equal(got, want, what);
  assert.ok(Math.abs(got - want) <= TOL, `${what}: got ${got}, want ${want}`);
};

function numbers(section: object): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(section)) if (typeof v === 'number') out[k] = v;
  return out;
}

function sections(e: { eyes: object; brows: object; mouth: object; colour: object }): Record<string, Record<string, number>> {
  return { eyes: numbers(e.eyes), brows: numbers(e.brows), mouth: numbers(e.mouth), colour: numbers(e.colour) };
}

/** The same timeline as `scripts/face_export_for_node.py`: 2 s on each of the 13, in order, from calm. */
function replay(visit: (k: number, motion: Motion, t: number) => void): void {
  const names = golden.order;
  const perHold = Math.round(golden.hold_s * golden.sample_hz);
  const motion = new Motion(spec[names[0]], 0.0, new PyRandom(golden.seed));
  let current = 0;
  for (let k = 0; k <= names.length * perHold; k++) {
    const t = k / golden.sample_hz;
    const segment = Math.min(Math.floor(k / perHold), names.length - 1);
    if (segment !== current) {
      current = segment;
      motion.setTarget(spec[names[current]], t);
      if (names[current] === 'speaking') motion.speak(golden.speech_envelope, t);
    }
    if (names[current] === 'listening') motion.setLevel(0.5 + 0.5 * Math.sin(k * 0.35), t);
    visit(k, motion, t);
  }
}

describe('motion golden vectors (written by the PC Motion, injected RNG)', () => {
  it('has the format the generator documents', () => {
    assert.equal(golden.format, 'mate-face-motion-golden');
    assert.equal(golden.version, 1);
    assert.deepEqual(golden.order, [...EXPRESSIONS]);
    assert.equal(golden.samples.length, 13 * 20 + 1);
  });

  it('every sample matches: tween, pose, weights, fx, spin, blink, level', () => {
    let compared = 0;
    replay((k, motion, t) => {
      const want = golden.samples[k];
      assert.equal(motion.target.name, want.target, `target @${t}`);
      const where = `@${t} (${want.target})`;
      const tween = sections(motion.base(t));
      const pose = sections(motion.pose(t));
      const fx = motion.fx(t);
      for (const [sec, fields] of Object.entries(want.tween)) for (const [f, v] of Object.entries(fields)) near(tween[sec][f], v, `tween.${sec}.${f} ${where}`);
      for (const [sec, fields] of Object.entries(want.pose)) for (const [f, v] of Object.entries(fields)) near(pose[sec][f], v, `pose.${sec}.${f} ${where}`);
      for (const name of EXPRESSIONS) near(motion.weight(name, t), want.weights[name], `weight.${name} ${where}`);
      near(fx.scale, want.fx.scale, `fx.scale ${where}`);
      near(fx.dx, want.fx.dx, `fx.dx ${where}`);
      near(fx.dy, want.fx.dy, `fx.dy ${where}`);
      near(fx.angle, want.fx.angle, `fx.angle ${where}`);
      near(fx.dim, want.fx.dim, `fx.dim ${where}`);
      near(fx.mouth_width, want.fx.mouth_width, `fx.mouth_width ${where}`);
      assert.deepEqual(
        fx.stars.map((s) => [...s]),
        want.fx.stars,
        `fx.stars ${where}`,
      );
      assert.deepEqual(
        fx.rays.map((r) => r.map((p) => [...p])),
        want.fx.rays,
        `fx.rays ${where}`,
      );
      near(motion.spin(t), want.spin, `spin ${where}`);
      near(motion.lastBlink, want.blink_started, `blink_started ${where}`);
      near(motion.level(t), want.level, `level ${where}`);
      compared++;
    });
    assert.equal(compared, golden.samples.length);
  });

  it('the timeline exercises what it claims to: blinks, sparkles, rays, tilt, spin, dimming, speech, level', () => {
    const s = golden.samples;
    assert.ok(s.some((x) => x.blink_started !== null), 'a blink happened');
    assert.ok(s.some((x) => x.fx.stars.length > 0), 'joy sparkles');
    assert.ok(s.some((x) => x.fx.rays.length > 0), 'surprise rays');
    assert.ok(s.some((x) => Math.abs(x.fx.angle) > 1), 'pensive tilt');
    assert.ok(s.some((x) => x.spin > 10 && x.spin < 350), 'search spin');
    assert.ok(s.some((x) => x.fx.dim < 0.9), 'focus dimming');
    assert.ok(s.some((x) => x.fx.mouth_width !== 1), 'speaking mouth width');
    assert.ok(s.some((x) => x.level !== null), 'a mic level');
  });
});

describe('random layouts (joy sparkles, surprise rays): structure, not pixels', () => {
  it('joy shows 5-7 stars inside the canvas with radius 1..17 over its first second', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const m = new Motion(spec.calm, 0, new PyRandom(seed));
      m.setTarget(spec.joy, 1);
      let most = 0;
      for (let t = 1; t < 2.2; t += 0.02) {
        const stars = m.fx(t).stars;
        most = Math.max(most, stars.length);
        for (const [x, y, r] of stars) {
          assert.ok(x >= 0 && x <= 480 && y >= 0 && y <= 480, `star at ${x},${y}`);
          assert.ok(r >= 1 && r <= 17, `radius ${r}`);
        }
      }
      assert.ok(most >= 3 && most <= 7, `seed ${seed}: at most ${most} stars alive together`);
      assert.deepEqual(m.fx(3.5).stars, [], 'all sparkles are gone after a second');
    }
  });

  it('surprise shows 6-8 burst lines for 0.4 s, none afterwards', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const m = new Motion(spec.calm, 0, new PyRandom(seed));
      m.setTarget(spec.surprise, 1);
      const rays = m.fx(1.2).rays;
      assert.ok(rays.length >= 6 && rays.length <= 8, `${rays.length} rays`);
      for (const [a, b] of rays) {
        assert.ok(Math.hypot(a[0] - 240, a[1] - 240) >= 148, 'starts outside the face');
        assert.ok(Math.hypot(b[0] - a[0], b[1] - a[1]) >= 5, 'has length');
      }
      assert.deepEqual(m.fx(1.6).rays, []);
    }
  });

  it('works with the live (Math.random) generator too', () => {
    const m = new Motion(spec.calm, 0);
    m.setTarget(spec.joy, 1);
    assert.ok(m.fx(1.3).stars.length >= 1);
  });
});

describe('Motion behaviour', () => {
  it('the same expression again changes nothing', () => {
    const m = new Motion(spec.calm, 0, new PyRandom(1));
    m.setTarget(spec.joy, 1);
    const before = m.base(1.1);
    m.setTarget(spec.joy, 1.1);
    assert.deepEqual(m.base(1.1), before);
  });

  it('tweens 150-400 ms, 80 ms into surprise, 1.5 s into sleep', () => {
    const m = new Motion(spec.calm, 0, new PyRandom(1));
    m.setTarget(spec.surprise, 10);
    assert.equal(m.base(10.081).eyes.openness, spec.surprise.eyes.openness);
    assert.notEqual(m.base(10.04).eyes.openness, spec.surprise.eyes.openness);
    m.setTarget(spec.sleep, 20);
    assert.notEqual(m.base(21.4).eyes.openness, spec.sleep.eyes.openness);
    assert.equal(m.base(21.51).eyes.openness, spec.sleep.eyes.openness);
  });

  it('ignores an empty envelope and an envelope that has ended', () => {
    const m = new Motion(spec.speaking, 0, new PyRandom(1));
    m.speak([], 0);
    assert.equal(m.pose(0.5).mouth.openness, spec.speaking.mouth.openness);
    m.speak([0.9, 0.9], 1);
    assert.equal(m.pose(1.01).mouth.openness, 0.9);
    assert.equal(m.pose(1.2).mouth.openness, spec.speaking.mouth.openness);
  });

  it('a mic level goes stale after a second', () => {
    const m = new Motion(spec.listening, 0, new PyRandom(1));
    m.setLevel(0.4, 5);
    assert.equal(m.level(5.5), 0.4);
    assert.equal(m.level(6.5), null);
  });
});
