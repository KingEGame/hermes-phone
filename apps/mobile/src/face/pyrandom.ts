/**
 * Python-compatible numerics for the face port (MP-N4).
 *
 * The PC face is Python; the motion golden vectors come from it. To compare them value for value the port
 * needs Python's `round()` (half to even), float `%` (sign of the divisor), and `random.Random`
 * (Mersenne Twister, `init_by_array` seeding, `random()`, `uniform()`, `randint()`, `getstate()`), plus
 * CPython 3.12's `hash()` of the state tuple that `Motion` uses to seed its second stream (render.py:683).
 * In the app, the live face passes a Math.random-backed generator instead (`mathRandomRng`).
 */

/** Python `round(x)` to an integer: halves go to the even neighbour. */
export function pyRound(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

/** Python float `%`: the result has the sign of the divisor. */
export function pmod(x: number, y: number): number {
  let r = x % y;
  if (r !== 0 && r < 0 !== y < 0) r += y;
  return r;
}

export const clamp = (value: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, value));
export const mix = (a: number, b: number, p: number): number => a + (b - a) * p;

/** The slice of `random.Random` the face uses. */
export interface Rng {
  random(): number;
  uniform(a: number, b: number): number;
  randint(a: number, b: number): number;
  /** `random.Random.getstate()` flattened: the 624 words and the index. Only the golden tests read it. */
  state?(): number[];
}

const N = 624;
const M = 397;

/** CPython `random.Random`, bit for bit (seed from a non-negative integer below 2^64). */
export class PyRandom implements Rng {
  private mt = new Uint32Array(N);
  private index = N;

  constructor(seed: number | bigint) {
    this.seedInt(BigInt(seed));
  }

  private initGenrand(s: number): void {
    const mt = this.mt;
    mt[0] = s >>> 0;
    for (let i = 1; i < N; i++) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = (Math.imul(1812433253, prev) + i) >>> 0;
    }
    this.index = N;
  }

  private seedInt(n: bigint): void {
    if (n < 0n) n = -n;
    const key: number[] = [];
    if (n === 0n) key.push(0);
    while (n > 0n) {
      key.push(Number(n & 0xffffffffn));
      n >>= 32n;
    }
    this.initGenrand(19650218);
    const mt = this.mt;
    let i = 1;
    let j = 0;
    for (let k = Math.max(N, key.length); k > 0; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(prev, 1664525)) + key[j] + j) >>> 0;
      i++;
      j++;
      if (i >= N) {
        mt[0] = mt[N - 1];
        i = 1;
      }
      if (j >= key.length) j = 0;
    }
    for (let k = N - 1; k > 0; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(prev, 1566083941)) - i) >>> 0;
      i++;
      if (i >= N) {
        mt[0] = mt[N - 1];
        i = 1;
      }
    }
    mt[0] = 0x80000000;
    this.index = N;
  }

  private genrandUint32(): number {
    const mt = this.mt;
    if (this.index >= N) {
      let kk = 0;
      let y: number;
      for (; kk < N - M; kk++) {
        y = (mt[kk] & 0x80000000) | (mt[kk + 1] & 0x7fffffff);
        mt[kk] = mt[kk + M] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      for (; kk < N - 1; kk++) {
        y = (mt[kk] & 0x80000000) | (mt[kk + 1] & 0x7fffffff);
        mt[kk] = mt[kk + (M - N)] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      y = (mt[N - 1] & 0x80000000) | (mt[0] & 0x7fffffff);
      mt[N - 1] = mt[M - 1] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      this.index = 0;
    }
    let y = mt[this.index++];
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  random(): number {
    const a = this.genrandUint32() >>> 5;
    const b = this.genrandUint32() >>> 6;
    return (a * 67108864 + b) / 9007199254740992;
  }

  uniform(a: number, b: number): number {
    return a + (b - a) * this.random();
  }

  /** `getrandbits(k)` for k in 1..32. */
  private getrandbits(k: number): number {
    return this.genrandUint32() >>> (32 - k);
  }

  randint(a: number, b: number): number {
    const n = b - a + 1; // randrange(a, b + 1)
    const k = 32 - Math.clz32(n);
    let r = this.getrandbits(k);
    while (r >= n) r = this.getrandbits(k);
    return a + r;
  }

  /** The 624 state words followed by the index, as `random.getstate()[1]`. */
  state(): number[] {
    return [...this.mt, this.index];
  }
}

// ── hash(random.getstate()), CPython 3.12 ────────────────────────────────
const U64 = (1n << 64n) - 1n;
const XXPRIME_1 = 11400714785074694791n;
const XXPRIME_2 = 14029467366897019727n;
const XXPRIME_5 = 2870177450012600261n;
const HASH_NONE = 0xfca86420n; // CPython 3.12: hash(None) is a constant
const HASH_MODULUS = (1n << 61n) - 1n;

function hashInt(n: bigint): bigint {
  const neg = n < 0n;
  let h = (neg ? -n : n) % HASH_MODULUS;
  if (neg) h = -h;
  return h === -1n ? -2n : h;
}

function tupleHash(lanes: bigint[]): bigint {
  let acc = XXPRIME_5;
  for (const lane of lanes) {
    acc = (acc + (lane & U64) * XXPRIME_2) & U64;
    acc = ((acc << 31n) | (acc >> 33n)) & U64;
    acc = (acc * XXPRIME_1) & U64;
  }
  acc = (acc + (BigInt(lanes.length) ^ (XXPRIME_5 ^ 3527539n))) & U64;
  if (acc === U64) return 1546275796n;
  return acc >= 1n << 63n ? acc - (1n << 64n) : acc;
}

/** `hash(rng.getstate())` for a `PyRandom`: the (3, (mt..., index), None) tuple. */
export function hashOfState(rng: PyRandom): bigint {
  const inner = tupleHash(rng.state().map((w) => hashInt(BigInt(w))));
  return tupleHash([hashInt(3n), inner, HASH_NONE]);
}

/** A second PyRandom seeded the way `Motion` seeds its fx stream. */
export function fxRngFrom(rng: PyRandom): PyRandom {
  return new PyRandom(hashOfState(rng));
}

/** The live face: not reproducible, not meant to be. */
export const mathRandomRng: Rng = {
  random: () => Math.random(),
  uniform: (a, b) => a + (b - a) * Math.random(),
  randint: (a, b) => a + Math.floor(Math.random() * (b - a + 1)),
};
