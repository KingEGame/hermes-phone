import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

/**
 * The golden landmark vectors of the PC's posture geometry (`src/node/presence-golden/presence_geometry.json`, written by
 * the Mate script `scripts/presence_export_for_node.py` from `sensors/camera.py`). The parity itself — labels equal on every
 * vector, `upright_deg` within 0.1° — is checked by the Kotlin test `NodePresenceCoreTest` against the real native code
 * (`npm run test:kotlin`, part of `npm run gate`). This file keeps the golden honest from the JS side, where `npm test`
 * runs: it is there, it has the documented shape and enough variety, and (when the Mate checkout is reachable) it is
 * byte-identical to what the Mate script writes today, so a change of the PC's geometry cannot leave the phone's copy stale.
 *
 *   MATE_REPO=/path/to/Mate npm test       # otherwise /mnt/data/projects/Mate and ~/Mate are tried
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(HERE, 'presence-golden', 'presence_geometry.json');
const doc = JSON.parse(readFileSync(GOLDEN, 'utf8')) as {
  format: string;
  version: number;
  constants: { min_confidence: number; upright_max_deg: number; leaning_max_deg: number; person_vote_ratio: number; landmark_count: number; indices: Record<string, number> };
  tolerance: { upright_deg: number };
  frames: Array<{ name: string; landmarks: number[][]; metrics: { upright_deg: number; confidence: number } | null; label: string | null }>;
  bursts: Array<{ name: string; frames: Array<number[][] | null>; votes: boolean[]; present: boolean | null; metrics: { label?: string } }>;
};

function mateScript(): string | null {
  const roots = [process.env.MATE_REPO, '/mnt/data/projects/Mate', join(process.env.HOME ?? '', 'Mate')].filter((p): p is string => !!p);
  for (const r of roots) {
    const s = join(r, 'scripts', 'presence_export_for_node.py');
    if (existsSync(s)) return s;
  }
  return null;
}

describe('presence geometry golden vectors', () => {
  it('has the documented shape: format, the PC\'s constants, the 0.1° tolerance, frames and bursts', () => {
    assert.equal(doc.format, 'mate-presence-geometry-golden');
    assert.equal(doc.version, 1);
    assert.deepEqual(doc.constants, {
      min_confidence: 0.5,
      upright_max_deg: 20,
      leaning_max_deg: 35,
      person_vote_ratio: 0.5,
      landmark_count: 33,
      indices: { nose: 0, l_ear: 7, r_ear: 8, l_shoulder: 11, r_shoulder: 12 },
    });
    assert.equal(doc.tolerance.upright_deg, 0.1);
    assert.ok(doc.frames.length >= 40);
    assert.ok(doc.bursts.length >= 15);
  });

  it('covers every label, both thresholds, and the burst branches', () => {
    assert.deepEqual([...new Set(doc.frames.map((f) => String(f.label)))].sort(), ['hunched', 'leaning', 'low_confidence', 'null', 'upright']);
    const angles = doc.frames.flatMap((f) => (f.metrics && f.metrics.confidence >= 0.5 ? [f.metrics.upright_deg] : []));
    for (const edge of [20, 35]) assert.ok(angles.some((a) => Math.abs(a - edge) <= 0.2), `a vector near ${edge}°`);
    assert.ok(doc.bursts.some((b) => b.present === null));
    assert.ok(doc.bursts.some((b) => b.present === false));
    assert.ok(doc.bursts.some((b) => b.present === true && b.metrics.label === 'low_confidence'));
    assert.ok(doc.bursts.some((b) => b.votes.some((v, i) => v && b.frames[i] === null)), 'a face vote with no landmarks');
  });

  it('holds numbers only: 33 [x, y, visibility] triples per frame, never pixels', () => {
    for (const f of doc.frames) {
      assert.ok(f.landmarks.length <= doc.constants.landmark_count, f.name);
      for (const t of f.landmarks) assert.ok(t.length === 3 && t.every((v) => typeof v === 'number' && Number.isFinite(v)), f.name);
    }
    assert.ok(statLessThan(GOLDEN, 200_000), 'the golden stays small');
  });

  it('the Kotlin parity test reads exactly this file', () => {
    const kt = readFileSync(join(HERE, '..', '..', 'modules', 'hermes-background', 'android', 'src', 'test', 'java', 'expo', 'modules', 'hermesbackground', 'NodePresenceCoreTest.kt'), 'utf8');
    assert.ok(kt.includes('src/node/presence-golden/presence_geometry.json'));
    assert.ok(/everyFrameVectorGivesTheSameLabelAndTheAngleWithinTolerance/.test(kt));
    assert.ok(/everyBurstVectorGivesTheSamePresentLabelAndAngle/.test(kt));
    const script = readFileSync(join(HERE, '..', '..', 'scripts', 'kotlin-jvm-test.sh'), 'utf8');
    assert.ok(/NodePresenceCore\.kt/.test(script), 'the JVM test script compiles the presence core');
  });

  it('equals what the Mate script writes today (when the Mate checkout is reachable)', (t) => {
    const script = mateScript();
    if (!script) {
      t.skip('the Mate repo (scripts/presence_export_for_node.py) is not reachable here; set MATE_REPO to compare');
      return;
    }
    const out = mkdtempSync(join(tmpdir(), 'presence-golden-'));
    try {
      execFileSync('python3', [script, '--out', out], { stdio: 'pipe', timeout: 120_000 });
      const fresh = readFileSync(join(out, 'presence_geometry.json'), 'utf8');
      assert.equal(fresh, readFileSync(GOLDEN, 'utf8'), 'presence_geometry.json differs from the Mate export: re-run `python3 scripts/presence_export_for_node.py --out apps/mobile/src/node/presence-golden` in the Mate repo');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

function statLessThan(path: string, bytes: number): boolean {
  return readFileSync(path).length < bytes;
}
