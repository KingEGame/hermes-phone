import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { EXPRESSIONS as WIRE_EXPRESSIONS } from '../node/protocol';
import { defaultSpec } from './defaultSpec';
import { EXPRESSIONS, SpecError, isExpressionName, parseSpec, validateSpec } from './spec';

const DIR = dirname(fileURLToPath(import.meta.url));
const raw = (): any => JSON.parse(readFileSync(join(DIR, 'assets', 'expressions.json'), 'utf8'));

describe('face spec (expressions.json)', () => {
  it('has the same 13 names, in the same order, as the node protocol', () => {
    assert.deepEqual([...EXPRESSIONS], [...WIRE_EXPRESSIONS]);
    assert.deepEqual(Object.keys(defaultSpec), [...EXPRESSIONS]);
  });

  it('validates and keeps the Russian captions byte for byte', () => {
    assert.deepEqual(validateSpec(raw()), []);
    assert.equal(defaultSpec.away.caption, 'Меня нет');
    for (const name of EXPRESSIONS) assert.equal(defaultSpec[name].caption, raw().expressions[name].caption ?? '');
  });

  it('fills the optional fields with their defaults', () => {
    const r = raw();
    delete r.expressions.calm.eyes.lower_lid;
    delete r.expressions.calm.behaviour.float;
    delete r.expressions.calm.mouth.offset_x;
    const spec = parseSpec(r);
    assert.equal(spec.calm.eyes.lower_lid, 0);
    assert.equal(spec.calm.behaviour.float, 0);
    assert.equal(spec.calm.mouth.offset_x, 0);
  });

  it('reports every problem at once, as spec.py does', () => {
    const r = raw();
    r.expressions.calm.eyes.openness = 1.5;
    r.expressions.joy.colour.mode = 'disco';
    delete r.expressions.sleep;
    r.expressions.extra = r.expressions.calm;
    r.expressions.focus.behaviour.blink_s = [10, 2];
    r.expressions.waiting.mouth.curve = 'wide';
    r.expressions.problem.brows.bogus = 1;
    const errors = validateSpec(r);
    for (const part of ['calm.eyes.openness', 'joy.colour.mode', 'missing expression: sleep', 'unknown expression: extra', 'focus.behaviour.blink_s', 'waiting.mouth.curve', "problem.brows: unknown key 'bogus'"]) {
      assert.ok(errors.some((e) => e.includes(part)), `no error mentioning ${part}: ${errors.join(' | ')}`);
    }
    assert.throws(() => parseSpec(r), (e: unknown) => e instanceof SpecError && e.errors.length === errors.length);
    assert.deepEqual(validateSpec(null), ['spec must be a table']);
    assert.deepEqual(validateSpec({}), ['missing [expressions] table']);
  });

  it('knows its names', () => {
    assert.ok(isExpressionName('joy', defaultSpec));
    assert.ok(!isExpressionName('toString', defaultSpec));
    assert.ok(!isExpressionName(7, defaultSpec));
  });
});
