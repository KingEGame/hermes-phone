import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PyRandom, hashOfState, pmod, pyRound } from './pyrandom';

describe('Python numerics', () => {
  it('round() is half to even', () => {
    assert.deepEqual([0.5, 1.5, 2.5, -0.5, -1.5, 0.4, 0.6, 3.5, -2.5].map(pyRound), [0, 2, 2, 0, -2, 0, 1, 4, -2]);
  });

  it('float % takes the sign of the divisor', () => {
    assert.equal(pmod(-1, 360), 359);
    assert.equal(pmod(361.5, 360), 1.5);
    assert.equal(pmod(-0.25, 1), 0.75);
    assert.equal(pmod(7, -3), -2);
  });
});

/** Every number below was printed by CPython 3.12.3 (`random.Random`, `hash`). */
describe('PyRandom is random.Random, bit for bit', () => {
  it('uniform and randint after seed(20261121)', () => {
    const r = new PyRandom(20261121);
    assert.deepEqual([r.uniform(0.4, 1.2), r.uniform(0.4, 1.2), r.uniform(0.4, 1.2)], [1.1508796663689425, 0.5397286133821242, 0.6788239824135898]);
    assert.deepEqual([0, 1, 2, 3, 4].map(() => r.randint(5, 7)), [7, 5, 6, 5, 5]);
    assert.deepEqual([0, 1, 2, 3, 4].map(() => r.randint(6, 8)), [6, 6, 7, 7, 6]);
  });

  it('seeds from negative and wider-than-32-bit integers like Python', () => {
    assert.equal(new PyRandom(-5).random(), 0.6229016948897019);
    assert.equal(new PyRandom(2 ** 40 + 7).random(), 0.6137037779936511);
  });

  it('hash(rng.getstate()) is the value CPython 3.12 gives, so the fx stream matches', () => {
    const r = new PyRandom(20261121);
    r.uniform(3, 6);
    r.uniform(0.4, 1.2);
    assert.equal(hashOfState(r), 8905784308321624023n);
    const f = new PyRandom(hashOfState(r));
    assert.deepEqual([f.random(), f.random(), f.random()], [0.22778091856663685, 0.4419463785831139, 0.9536947346584552]);
  });
});
