/**
 * Complex arithmetic and a radix-2 FFT.
 *
 * Exists for `drop-luck.js`, which works in the frequency domain: the value of a
 * session's drops is a sum of many independent random variables, and sums are
 * ugly in the value domain and a plain product in the frequency one. Getting a
 * distribution back out at the end is one inverse transform.
 *
 * A vector of complex numbers is two parallel typed arrays. One `[re, im]` pair per
 * element meant some 4096 small arrays for every drop of every monster, every 30
 * seconds, for every party member.
 *
 * Ported from MWI Combat Suite by Frotty (MIT) — see
 * `third-party/mwi-combat-suite/` and `docs/THIRD-PARTY-LICENSES.md`.
 */

/** @typedef {{re: Float64Array, im: Float64Array}} ComplexVector - Complex numbers as parallel arrays */

/** Vectors to hand out again by length, while {@link withVectorPool} runs; null outside it */
let pool = null;

/**
 * Run something that makes and drops many vectors of one length, handing dropped ones out again.
 * A new 4096-entry vector is 64 KB of fresh memory, and touching it for the first time costs more than the
 * arithmetic done on it. The pool lasts for the call only, so nothing is held between analyses.
 * @template T
 * @param {() => T} work - Synchronous work
 * @returns {T} What `work` returned
 */
export function withVectorPool(work) {
    if (pool) return work();
    pool = new Map();
    try {
        return work();
    } finally {
        pool = null;
    }
}

/**
 * Hand back a vector nothing will read again. Does nothing outside {@link withVectorPool}.
 * @param {ComplexVector} vector
 */
export function vecRelease(vector) {
    if (!pool) return;
    const spares = pool.get(vector.re.length);
    if (spares) spares.push(vector);
    else pool.set(vector.re.length, [vector]);
}

/**
 * A vector with anything in it, for a caller that writes every element.
 * @param {number} n - Length
 * @returns {ComplexVector} The vector
 */
export function vecBlank(n) {
    return pool?.get(n)?.pop() ?? { re: new Float64Array(n), im: new Float64Array(n) };
}

/**
 * A vector of complex numbers, all zero.
 * @param {number} n - Length
 * @returns {ComplexVector} The vector
 */
export function vecZero(n) {
    const vector = vecBlank(n);
    vector.re.fill(0);
    vector.im.fill(0);
    return vector;
}

/**
 * A vector of `n` copies of a real number.
 * @param {number} n - Length
 * @param {number} value - The real part; imaginary is zero
 * @returns {ComplexVector} The vector
 */
export function vecConstant(n, value) {
    const vector = vecBlank(n);
    vector.re.fill(value);
    vector.im.fill(0);
    return vector;
}

/**
 * Multiply a vector by another, in place.
 * @param {ComplexVector} target - Mutated and returned
 * @param {ComplexVector} other - Multiplier
 * @returns {ComplexVector} target
 */
export function vecMulEq(target, other) {
    const { re, im } = target;
    const { re: otherRe, im: otherIm } = other;
    for (let i = 0; i < re.length; i++) {
        const nextRe = re[i] * otherRe[i] - im[i] * otherIm[i];
        im[i] = re[i] * otherIm[i] + im[i] * otherRe[i];
        re[i] = nextRe;
    }
    return target;
}

/**
 * Scale a vector by a real number, in place.
 * @param {ComplexVector} target - Mutated and returned
 * @param {number} scale - Multiplier
 * @returns {ComplexVector} target
 */
export function vecScaleEq(target, scale) {
    const { re, im } = target;
    for (let i = 0; i < re.length; i++) {
        re[i] *= scale;
        im[i] *= scale;
    }
    return target;
}

/**
 * Add the elementwise product of two vectors into a third, in place.
 * The inner step of the wave transition graph, where each state accumulates its
 * successors weighted by the monster that leads to them.
 * @param {ComplexVector} target - Mutated and returned
 * @param {ComplexVector} a - One factor
 * @param {ComplexVector} b - The other
 * @returns {ComplexVector} target
 */
export function vecAddMulEq(target, a, b) {
    const { re, im } = target;
    const { re: aRe, im: aIm } = a;
    const { re: bRe, im: bIm } = b;
    for (let i = 0; i < re.length; i++) {
        re[i] += aRe[i] * bRe[i] - aIm[i] * bIm[i];
        im[i] += aRe[i] * bIm[i] + aIm[i] * bRe[i];
    }
    return target;
}

/**
 * Powers of a unit complex number: cos(k·angle) and sin(k·angle) for k = 0…n−1.
 *
 * Built by angle addition from earlier entries rather than by calling `Math.cos`
 * and `Math.sin` n times, which is the hot loop of the whole analysis — every
 * drop in a session builds one of these. The recurrence costs accuracy: error
 * compounds along the table, reaching a few parts in 1e13 by the far end of a
 * 4096-entry one rather than staying at machine epsilon. That is orders below the
 * sampling error of the transform it feeds, and `complex-fft.test.js` pins it so
 * a regression shows up as a failure rather than as a slightly wrong percentile.
 *
 * @param {number} angle - The base angle in radians
 * @param {number} n - How many powers; must be a positive multiple of 4
 * @returns {ComplexVector} Cosines in `re`, sines in `im`
 */
export function unitPowers(angle, n) {
    if (!Number.isInteger(n) || n < 4 || n % 4 !== 0) {
        throw new Error(`unitPowers needs a positive multiple of 4, got ${n}`);
    }

    const powers = vecBlank(n);
    const { re: cos, im: sin } = powers;
    cos[0] = 1;
    sin[0] = 0;
    cos[1] = Math.cos(angle);
    sin[1] = Math.sin(angle);
    cos[2] = cos[1] * cos[1] - sin[1] * sin[1];
    sin[2] = 2 * sin[1] * cos[1];
    cos[3] = cos[1] * cos[2] - sin[1] * sin[2];
    sin[3] = sin[1] * cos[2] + cos[1] * sin[2];

    // Each block of four is built from two roughly-halfway entries, so the number
    // of additions any entry is removed from the seed grows like log(n) rather
    // than n — which is what keeps the compounding error down
    for (let i = 4; i < n; i += 4) {
        const j = i >> 1;
        const k = i - j;
        cos[i] = cos[j] * cos[k] - sin[j] * sin[k];
        sin[i] = sin[j] * cos[k] + cos[j] * sin[k];
        cos[i + 1] = cos[j] * cos[k + 1] - sin[j] * sin[k + 1];
        sin[i + 1] = sin[j] * cos[k + 1] + cos[j] * sin[k + 1];
        cos[i + 2] = cos[j + 1] * cos[k + 1] - sin[j + 1] * sin[k + 1];
        sin[i + 2] = sin[j + 1] * cos[k + 1] + cos[j + 1] * sin[k + 1];
        cos[i + 3] = cos[j + 1] * cos[k + 2] - sin[j + 1] * sin[k + 2];
        sin[i + 3] = sin[j + 1] * cos[k + 2] + cos[j + 1] * sin[k + 2];
    }

    return powers;
}

/**
 * In-place iterative radix-2 FFT.
 *
 * Decimation in time: the bit-reversal permutation first, then log₂(n) passes of
 * butterflies over doubling block sizes.
 *
 * @param {Float64Array|number[]} re - Real parts, mutated in place
 * @param {Float64Array|number[]} im - Imaginary parts, mutated in place; same length as `re`
 */
export function fftInPlace(re, im) {
    const n = re.length;
    if (n <= 1) return;
    if ((n & (n - 1)) !== 0) throw new Error(`fftInPlace needs a power-of-two length, got ${n}`);
    if (im.length !== n) throw new Error('fftInPlace needs matching real and imaginary lengths');

    for (let i = 0, j = 0; i < n; i++) {
        if (i < j) {
            const swapRe = re[i];
            re[i] = re[j];
            re[j] = swapRe;
            const swapIm = im[i];
            im[i] = im[j];
            im[j] = swapIm;
        }
        let k = n >> 1;
        while (k > 0 && k <= j) {
            j -= k;
            k >>= 1;
        }
        j += k;
    }

    const twiddleRe = new Float64Array(n >> 1);
    const twiddleIm = new Float64Array(n >> 1);
    for (let len = 2; len <= n; len <<= 1) {
        const half = len >> 1;
        const step = (-2 * Math.PI) / len;
        const stepRe = Math.cos(step);
        const stepIm = Math.sin(step);

        // The twiddle factors are the same for every block of this length, so they are worked out once
        twiddleRe[0] = 1;
        twiddleIm[0] = 0;
        for (let offset = 1; offset < half; offset++) {
            const wRe = twiddleRe[offset - 1];
            const wIm = twiddleIm[offset - 1];
            twiddleRe[offset] = wRe * stepRe - wIm * stepIm;
            twiddleIm[offset] = wRe * stepIm + wIm * stepRe;
        }

        for (let start = 0; start < n; start += len) {
            for (let offset = 0; offset < half; offset++) {
                const wRe = twiddleRe[offset];
                const wIm = twiddleIm[offset];
                const lo = start + offset;
                const hi = lo + half;
                const tRe = wRe * re[hi] - wIm * im[hi];
                const tIm = wRe * im[hi] + wIm * re[hi];

                re[hi] = re[lo] - tRe;
                im[hi] = im[lo] - tIm;
                re[lo] += tRe;
                im[lo] += tIm;
            }
        }
    }
}

/**
 * Binary search for the point where a monotonic function reaches a target.
 * @param {Function} f - Monotonically non-decreasing
 * @param {number} low - Lower bound
 * @param {number} high - Upper bound
 * @param {number} target - Value to reach
 * @param {number} [iterations] - Halvings; 60 takes a unit interval below 1e-18
 * @returns {number} The crossing point
 */
export function binarySearch(f, low, high, target, iterations = 60) {
    let lo = low;
    let hi = high;
    for (let i = 0; i < iterations; i++) {
        const mid = (lo + hi) / 2;
        if (f(mid) < target) lo = mid;
        else hi = mid;
    }
    return (lo + hi) / 2;
}
