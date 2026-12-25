/**
 * Drop Luck
 *
 * Where a session's takings sit in the distribution of takings it could have had.
 *
 * "Expected value" answers the wrong question after a bad run. Toolasha already
 * computes what a zone pays on average — but a session that came in 30% under
 * average is either routine or remarkable depending on the shape of the tail, and
 * an average cannot tell the two apart. A zone whose income is mostly a common
 * drop and a zone whose income is mostly one rare drop have the same mean and
 * nothing else in common. This gives the percentile: the fraction of runs that
 * would have done worse.
 *
 * ## How
 *
 * Total income is a sum of independent contributions — every drop of every
 * monster in every wave. Summing distributions directly means convolving them,
 * which is quadratic and gets worse with every drop added. In the frequency
 * domain a convolution is a plain product, so each drop contributes one
 * characteristic function, they all multiply together, and one inverse transform
 * at the end turns the product back into a distribution. Repetition becomes a
 * power rather than a repeated convolution, which is what makes a thousand waves
 * cost the same as one.
 *
 * The awkward part is that the transform needs a finite window and the true
 * support of the sum is not known in advance. Too narrow and the far tail wraps
 * around onto the near one; too wide and the resolution is spent on income
 * nobody will ever see. `invertToCDF` searches for a window instead of guessing,
 * shrinking it until the distribution nearly fills it.
 *
 * ## What this file does not do
 *
 * Pure computation only — it takes drop tables and prices and returns numbers.
 * Reading the current zone, pricing items, and counting what actually dropped are
 * not here. Nothing in Toolasha calls this yet.
 *
 * Ported from MWI Combat Suite by Frotty (MIT) — see
 * `third-party/mwi-combat-suite/` and `docs/THIRD-PARTY-LICENSES.md`.
 */

import {
    vecBlank,
    vecConstant,
    vecMulEq,
    vecScaleEq,
    vecAddMulEq,
    vecRelease,
    withVectorPool,
    unitPowers,
    fftInPlace,
    binarySearch,
} from './complex-fft.js';

/**
 * A characteristic function, as this file represents one: given a sample count
 * and a frequency scale, it returns the function evaluated at that many evenly
 * spaced frequencies. The vector is the caller's to change and to hand back, so a
 * function must make a new one each time rather than keep and return its own.
 * @typedef {(samples: number, scale: number) => import('./complex-fft.js').ComplexVector} CharacteristicFunction
 */

/** Knobs for the transform. Defaults chosen to be accurate rather than quick. */
export const LUCK_DEFAULTS = {
    /** Frequencies sampled for the final answer. Powers of two only. */
    samples: 4096,
    /** Frequencies sampled while searching for the window — cheap and rough. */
    searchSamples: 64,
    /** How much of the window the distribution should fill before the search stops */
    fillTarget: 0.9,
    /** Tail mass allowed outside the window */
    tailTolerance: 1e-4,
    /** Give up shrinking once a step buys less than this */
    shrinkTolerance: 1e-4,
    /** Cap on shrink steps */
    maxIterations: 30,
    /** Fraction of the transform reserved as a guard band against wrap-around */
    guardBand: 0.4,
};

/**
 * A characteristic function that is identically one — the sum of nothing.
 * @param {number} [value] - The constant
 * @returns {CharacteristicFunction}
 */
export function constantCF(value = 1) {
    return (samples) => vecConstant(samples, value);
}

/**
 * The characteristic function of a sum, which is the product of the parts.
 * @param {CharacteristicFunction[]} functions - The independent contributions
 * @returns {CharacteristicFunction}
 */
export function multiplyCFs(functions) {
    if (!functions.length) return constantCF(1);

    return (samples, scale) => {
        const product = functions[0](samples, scale);
        for (let i = 1; i < functions.length; i++) {
            const factor = functions[i](samples, scale);
            vecMulEq(product, factor);
            vecRelease(factor);
        }
        return product;
    };
}

/**
 * The characteristic function of `n` independent repeats of something.
 *
 * A power, not `n` multiplications — which is the whole reason a long session is
 * no more expensive to analyse than a short one. `n` need not be a whole number;
 * a fractional exponent interpolates between wave counts.
 *
 * @param {CharacteristicFunction} cf - One repeat
 * @param {number} n - How many
 * @returns {CharacteristicFunction}
 */
export function powCF(cf, n) {
    return (samples, scale) => {
        const values = cf(samples, scale);
        const { re, im } = values;
        for (let i = 0; i < samples; i++) {
            const argument = Math.atan2(im[i], re[i]) * n;
            const magnitude = Math.pow(re[i] * re[i] + im[i] * im[i], n / 2);
            re[i] = magnitude * Math.cos(argument);
            im[i] = magnitude * Math.sin(argument);
        }
        return values;
    };
}

/**
 * The characteristic function of one drop's contribution to income.
 *
 * A drop is "with probability `dropRate`, a count uniform on [minCount, maxCount],
 * each worth `price`". The count is continuous in the game's data but only whole
 * items can drop, so the uniform range is first pushed onto the integers — mass
 * between two integers splits between them in proportion to how close it is,
 * which is what makes a range like 1.5–2.5 pay 2 on average rather than rounding
 * to a fixed 2.
 *
 * Three cases, because the arithmetic collapses differently in each:
 *
 * - The range spans no integer, or is a single point: the count is one of two
 *   adjacent integers, and the whole thing is two terms.
 * - The range spans exactly one integer: that integer plus a symmetric spill to
 *   its neighbours.
 * - The range spans several: the interior is a run of equally likely integers,
 *   which sums in closed form as a geometric series, plus a partial integer at
 *   each end.
 *
 * @param {Object} drop - `{ minCount, maxCount, dropRate, price }`
 * @returns {CharacteristicFunction}
 */
export function dropCF(drop) {
    // A drop known to have paid nothing: only the chance of that is left
    if (drop.unpaid !== undefined) return constantCF(drop.unpaid);

    const { minCount, maxCount, dropRate, price } = drop;
    const epsilon = 1e-8;
    const low = Math.ceil(minCount);
    const high = Math.floor(maxCount);
    const miss = 1 - dropRate;

    // No whole count strictly inside the range, so it is one of two neighbours
    if (low > high || maxCount - minCount < epsilon) {
        const fraction = (minCount + maxCount) / 2 - high;
        const upper = fraction * dropRate;
        const lower = (1 - fraction) * dropRate;

        return (samples, scale) => {
            const base = 2 * Math.PI * scale * price;
            const atHigh1 = unitPowers(base * (high + 1), samples);
            const atHigh = unitPowers(base * high, samples);
            const { re: cosHigh1, im: sinHigh1 } = atHigh1;
            const { re: cosHigh, im: sinHigh } = atHigh;

            const values = vecBlank(samples);
            const { re, im } = values;
            for (let i = 0; i < samples; i++) {
                re[i] = cosHigh1[i] * upper + cosHigh[i] * lower + miss;
                im[i] = sinHigh1[i] * upper + sinHigh[i] * lower;
            }
            vecRelease(atHigh1);
            vecRelease(atHigh);
            return values;
        };
    }

    // Exactly one whole count inside, with a spill to each side
    if (low === high) {
        const spillLow = (dropRate * (low - minCount) * (low - minCount)) / ((maxCount - minCount) * 2);
        const spillHigh = (dropRate * (maxCount - high) * (maxCount - high)) / ((maxCount - minCount) * 2);

        return (samples, scale) => {
            const base = 2 * Math.PI * scale * price;
            const atOne = unitPowers(base, samples);
            const atHigh = unitPowers(base * high, samples);
            const { re: cos, im: sin } = atOne;
            const { re: cosHigh, im: sinHigh } = atHigh;

            const values = vecBlank(samples);
            const { re, im } = values;
            for (let i = 0; i < samples; i++) {
                const shapeRe = dropRate + (spillLow + spillHigh) * (cos[i] - 1);
                const shapeIm = (spillHigh - spillLow) * sin[i];
                re[i] = cosHigh[i] * shapeRe - sinHigh[i] * shapeIm + miss;
                im[i] = cosHigh[i] * shapeIm + sinHigh[i] * shapeRe;
            }
            vecRelease(atOne);
            vecRelease(atHigh);
            return values;
        };
    }

    // A run of whole counts, plus a partial one at each end
    const lowPart = low - minCount;
    const highPart = maxCount - high;
    const lowPart2 = lowPart * lowPart;
    const highPart2 = highPart * highPart;
    const density = dropRate / (maxCount - minCount);

    return (samples, scale) => {
        const base = 2 * Math.PI * scale * price;
        const atOne = unitPowers(base, samples);
        const atHigh = unitPowers(base * high, samples);
        const atLow = unitPowers(base * low, samples);
        const { re: cos, im: sin } = atOne;
        const { re: cosHigh, im: sinHigh } = atHigh;
        const { re: cosLow, im: sinLow } = atLow;

        const values = vecBlank(samples);
        const { re, im } = values;
        // Complex products and one quotient, written out so that no element allocates a pair
        for (let i = 0; i < samples; i++) {
            const halfCosStep = (cos[i] - 1) / 2;
            const halfSinStep = sin[i] / 2;
            const lowRe = cosLow[i];
            const lowIm = sinLow[i];
            const highRe = cosHigh[i];
            const highIm = sinHigh[i];

            const endLowA = lowPart + lowPart2 * halfCosStep;
            const endLowB = -lowPart2 * halfSinStep;
            const endLowRe = endLowA * lowRe - endLowB * lowIm;
            const endLowIm = endLowA * lowIm + endLowB * lowRe;

            const endHighA = highPart + highPart2 * halfCosStep;
            const endHighB = highPart2 * halfSinStep;
            const endHighRe = endHighA * highRe - endHighB * highIm;
            const endHighIm = endHighA * highIm + endHighB * highRe;

            // The interior sums as a geometric series, except at zero frequency
            // where the ratio is one and the closed form divides by nothing
            let interiorRe;
            let interiorIm;
            if (halfCosStep > -epsilon && Math.abs(halfSinStep) < epsilon) {
                interiorRe = (high - low) * lowRe;
                interiorIm = (high - low) * (lowIm + halfSinStep * (high - low - 1));
            } else {
                const stepRe = halfCosStep * 2;
                const stepIm = halfSinStep * 2;
                const spanRe = highRe - lowRe;
                const spanIm = highIm - lowIm;
                const magnitude = stepRe * stepRe + stepIm * stepIm;
                interiorRe = (spanRe * stepRe + spanIm * stepIm) / magnitude;
                interiorIm = (spanIm * stepRe - spanRe * stepIm) / magnitude;
            }
            const middleRe = interiorRe * (1 + halfCosStep) - interiorIm * halfSinStep;
            const middleIm = interiorRe * halfSinStep + interiorIm * (1 + halfCosStep);

            re[i] = miss + density * (endLowRe + endHighRe + middleRe);
            im[i] = density * (endLowIm + endHighIm + middleIm);
        }
        vecRelease(atOne);
        vecRelease(atHigh);
        vecRelease(atLow);
        return values;
    };
}

/**
 * Invert a characteristic function over a fixed window into a CDF on [0, 1].
 *
 * The transform is periodic, so probability past the end of the window reappears
 * at the start of it. A guard band leaves part of the window empty and the result
 * is re-based against it, which turns wrap-around into a known offset instead of
 * corruption at both ends.
 *
 * The three passes afterwards each fix something the transform does badly at its
 * own resolution: a short moving median removes the ringing that a hard window
 * edge puts into the tails, re-basing pins the guard band back to one, and a
 * running maximum restores monotonicity, since a CDF that dips is worse than a
 * CDF that is slightly wrong.
 *
 * @param {CharacteristicFunction} cf - What to invert
 * @param {number} samples - Frequencies to sample; a power of two
 * @param {number} scale - Reciprocal of the window width
 * @param {Object} [options] - Overrides for `LUCK_DEFAULTS`
 * @returns {(x: number) => number} CDF over the fraction of the window
 */
function invertOverWindow(cf, samples, scale, options = {}) {
    const { guardBand } = { ...LUCK_DEFAULTS, ...options };
    const padding = 2;
    const n = samples * padding;

    const values = cf(samples, scale * (1 - guardBand));
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < samples; i++) {
        if (!Number.isFinite(values.re[i]) || !Number.isFinite(values.im[i])) {
            throw new Error('Characteristic function produced a non-finite value');
        }
    }
    re.set(values.re);
    im.set(values.im);
    vecRelease(values);

    fftInPlace(re, im);

    // The zero frequency carries the whole mass and would swamp everything else;
    // removing a half from every bin is the discrete form of dropping it
    for (let i = 0; i < n; i++) re[i] -= 0.5;
    let total = 0;
    for (let i = 0; i < n; i++) total += re[i];
    if (Math.abs(total) < 1e-10) throw new Error('Transform came back empty');
    for (let i = 0; i < n; i++) re[i] /= total;

    const cdf = new Float64Array(n);
    cdf[0] = (re[0] + re[n - 1]) / 2;
    for (let i = 1; i < n; i++) cdf[i] = cdf[i - 1] + (re[i] + re[i - 1]) / 2;

    const smoothed = circularMovingMedian(cdf);
    const offset = smoothed[Math.floor(n * (1 - guardBand))] - 1;
    for (let i = 0; i < n; i++) smoothed[i] -= offset;
    for (let i = 1; i < n; i++) if (smoothed[i] < smoothed[i - 1]) smoothed[i] = smoothed[i - 1];

    return (x) => interpolateCDF(smoothed, x, guardBand);
}

/**
 * A moving median over four samples (two before the midpoint, two after) that
 * wraps, treating the sequence as one period of something that climbs by one each
 * time round — which is what a CDF read off a periodic transform is.
 * @param {Float64Array} values - The sequence, at least four long
 * @returns {Float64Array} Smoothed copy
 */
function circularMovingMedian(values) {
    const n = values.length;
    const out = new Float64Array(n);
    const at = (j) => (j < 0 ? values[j + n] - 1 : j >= n ? values[j - n] + 1 : values[j]);

    let a = at(-1);
    let b = at(0);
    let c = at(1);
    for (let i = 0; i < n; i++) {
        const d = at(i + 2);
        // Four values less the smallest and the largest: the median is the mean of the two left
        const lowPair = Math.max(Math.min(a, b), Math.min(c, d));
        const highPair = Math.min(Math.max(a, b), Math.max(c, d));
        out[i] = (lowPair + highPair) / 2;
        a = b;
        b = c;
        c = d;
    }
    return out;
}

/**
 * Read a CDF between its samples.
 *
 * Cubic rather than linear because the answer is a percentile, and linear
 * interpolation of a curve this smooth leaves visible steps in one.
 *
 * @param {Float64Array} cdf - Sampled CDF
 * @param {number} x - Position in [0, 1] across the usable part of the window
 * @param {number} guardBand - Fraction reserved against wrap-around
 * @returns {number} Probability in [0, 1]
 */
function interpolateCDF(cdf, x, guardBand) {
    if (x < 0) return 0;
    if (x >= 1) return 1;

    const n = cdf.length;
    const position = x * (1 - guardBand) * n - 0.5;
    const index = Math.round(position);
    const t = position - index;

    // Neighbours wrap, and a wrap crosses one whole step of the CDF
    const before = index - 1 < 0 ? cdf[index + n - 1] - 1 : cdf[index - 1];
    const after = index + 1 >= n ? cdf[index - n + 1] + 1 : cdf[index + 1];
    const midBefore = (cdf[index] + before) / 2;
    const midAfter = (cdf[index] + after) / 2;
    const slopeBefore = cdf[index] - before;
    const slopeAfter = after - cdf[index];

    const value =
        2 * (t + 1) * (t - 0.5) * (t - 0.5) * midBefore +
        2 * (1 - t) * (t + 0.5) * (t + 0.5) * midAfter +
        (t * t - 0.25) * ((t - 0.5) * slopeBefore + (t + 0.5) * slopeAfter);

    return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Invert a characteristic function into a CDF over actual income.
 *
 * The window has to hold the distribution but not dwarf it, and its width is not
 * known before the distribution is computed. So a cheap, coarse inversion runs
 * first and reports where the mass actually ends; the window shrinks to that and
 * the check repeats. Each round is a few dozen samples, and the accurate
 * inversion runs once at the end.
 *
 * @param {CharacteristicFunction} cf - What to invert
 * @param {number} startingLimit - First guess at the largest plausible income
 * @param {Object} [options] - Overrides for `LUCK_DEFAULTS`
 * @returns {{limit: number, cdf: (income: number) => number}} The window that was
 *   settled on, and the CDF over income
 */
export function invertToCDF(cf, startingLimit, options = {}) {
    return withVectorPool(() => searchAndInvert(cf, startingLimit, options));
}

/**
 * The work of {@link invertToCDF}, which lends it a pool of vectors.
 * @param {CharacteristicFunction} cf - As `invertToCDF`
 * @param {number} startingLimit - As `invertToCDF`
 * @param {Object} options - As `invertToCDF`
 * @returns {{limit: number, cdf: (income: number) => number}} As `invertToCDF`
 */
function searchAndInvert(cf, startingLimit, options) {
    const settings = { ...LUCK_DEFAULTS, ...options };
    let limit = startingLimit;

    for (let i = 0; i < settings.maxIterations; i++) {
        const rough = invertOverWindow(cf, settings.searchSamples, 1 / limit, settings);

        // Already loose enough that the tail is nowhere near the edge
        if (rough(settings.fillTarget) < 1 - settings.tailTolerance) break;

        const reaches = binarySearch(rough, 0, 1, 1 - settings.tailTolerance);
        const shrink = reaches / settings.fillTarget;
        if (shrink > 1 - settings.shrinkTolerance) break;
        limit *= shrink;
    }

    const accurate = invertOverWindow(cf, settings.samples, 1 / limit, settings);
    return { limit, cdf: (income) => accurate(income / limit) };
}

/**
 * Every path a wave can take through its spawn table, as a graph.
 *
 * The same states as `spawn-expectation.js` — strength spent, monsters drawn —
 * but keeping the edges rather than just the totals, because the income of a wave
 * depends on which monsters appeared together and not only on how many of each
 * appeared on average.
 *
 * Each node records the probability the wave ends there, which is the weight of
 * the draws that would not fit.
 *
 * @param {Object} spawnInfo - `{ spawns, maxSpawnCount, maxTotalStrength }`
 * @returns {Array<{stop: number, edges: Array<{to: number, hrid: string}>}>} Nodes,
 *   with the starting state first
 */
function spawnGraph(spawnInfo) {
    const { spawns, maxSpawnCount, maxTotalStrength } = spawnInfo;
    const ids = new Map();
    const nodes = [];

    const idFor = (strength, count) => {
        const key = strength * (maxSpawnCount + 1) + count;
        if (!ids.has(key)) {
            ids.set(key, nodes.length);
            nodes.push({ stop: 0, edges: [] });
        }
        return ids.get(key);
    };

    idFor(0, 0);
    for (let strength = 0; strength <= maxTotalStrength; strength++) {
        for (let count = 0; count <= maxSpawnCount; count++) {
            const key = strength * (maxSpawnCount + 1) + count;
            if (!ids.has(key)) continue;
            const id = ids.get(key);

            for (const monster of spawns) {
                const nextStrength = strength + (monster.strength || 0);
                const nextCount = count + 1;
                if (nextStrength > maxTotalStrength || nextCount > maxSpawnCount) {
                    nodes[id].stop += monster.rate || 0;
                    continue;
                }
                nodes[id].edges.push({
                    to: idFor(nextStrength, nextCount),
                    hrid: monster.combatMonsterHrid || monster.hrid,
                });
            }
        }
    }
    return nodes;
}

/**
 * The characteristic function of one wave's income.
 *
 * Walking the graph backwards means every node's successors are already solved
 * when it is reached, so the whole wave resolves in one pass: a node's value is
 * the chance it stops there, plus each outgoing draw weighted by that monster's
 * rate and its own drops.
 *
 * @param {Object} spawnInfo - `{ spawns, maxSpawnCount, maxTotalStrength }`
 * @param {Object<string, Object[]>} monsterDrops - Monster hrid → its drops
 * @returns {CharacteristicFunction}
 */
export function waveCF(spawnInfo, monsterDrops) {
    const spawns = spawnInfo?.spawns || [];
    if (!spawns.length) return constantCF(1);

    const totalWeight = spawns.reduce((sum, spawn) => sum + (spawn.rate || 0), 0);
    if (totalWeight <= 0) return constantCF(1);

    const perMonster = {};
    for (const monster of spawns) {
        const hrid = monster.combatMonsterHrid || monster.hrid;
        perMonster[hrid] = multiplyCFs((monsterDrops[hrid] || []).map(dropCF));
    }

    // Rates are weights, and the graph reads them as probabilities
    const normalised = {
        ...spawnInfo,
        spawns: spawns.map((spawn) => ({ ...spawn, rate: (spawn.rate || 0) / totalWeight })),
    };
    const graph = spawnGraph(normalised);
    const rateOf = new Map(normalised.spawns.map((spawn) => [spawn.combatMonsterHrid || spawn.hrid, spawn.rate]));

    return (samples, scale) => {
        const weighted = {};
        for (const hrid of Object.keys(perMonster)) {
            weighted[hrid] = vecScaleEq(perMonster[hrid](samples, scale), rateOf.get(hrid));
        }

        const values = new Array(graph.length);
        for (let id = graph.length - 1; id >= 0; id--) {
            values[id] = vecConstant(samples, graph[id].stop);
            for (const edge of graph[id].edges) {
                vecAddMulEq(values[id], values[edge.to], weighted[edge.hrid]);
            }
        }
        for (const vector of Object.values(weighted)) vecRelease(vector);
        for (let id = 1; id < values.length; id++) vecRelease(values[id]);
        return values[0];
    };
}

/**
 * The characteristic function of a whole session's income.
 * @param {Object} session - Session shape
 * @param {Object} session.spawnInfo - The zone's random spawn table
 * @param {Object<string, Object[]>} session.monsterDrops - Monster hrid → its drops
 * @param {Object<string, Object[]>} [session.bossDrops] - Boss key → its drops
 * @param {number} session.normalCount - Normal waves fought
 * @param {number} [session.bossCount] - Boss waves fought
 * @returns {CharacteristicFunction}
 */
export function sessionCF({ spawnInfo, monsterDrops, bossDrops = {}, normalCount, bossCount = 0 }) {
    const normal = powCF(waveCF(spawnInfo, monsterDrops), normalCount);
    const boss = powCF(multiplyCFs(Object.values(bossDrops).map((drops) => multiplyCFs(drops.map(dropCF)))), bossCount);
    return multiplyCFs([normal, boss]);
}

/**
 * An upper bound on what a session could possibly have paid: every wave rolling
 * a full house of its priciest drops, every boss wave doing the same.
 *
 * Only used to seed the window search — `invertToCDF` can shrink a starting
 * limit but never grow one, so undershooting here does not get corrected later,
 * it just aliases the transform and reports numbers that happen to look
 * plausible. A steep overestimate costs a few extra cheap search iterations;
 * an underestimate costs correctness.
 *
 * @param {Object} session - As `sessionCF` takes
 * @returns {number} The bound, in the same units as `price`
 */
function maxPossibleIncome({ spawnInfo, monsterDrops = {}, bossDrops = {}, normalCount = 0, bossCount = 0 }) {
    // Fractional counts can round up to the next whole item in dropCF, including
    // a one-item drop split five ways. The window must hold that whole payout.
    const maxDropsValue = (drops) => (drops || []).reduce((sum, d) => sum + Math.ceil(d.maxCount) * d.price, 0);

    const maxSpawnCount = spawnInfo?.maxSpawnCount || 0;
    const perWaveMax = (spawnInfo?.spawns || []).reduce((best, spawn) => {
        const hrid = spawn.combatMonsterHrid || spawn.hrid;
        return Math.max(best, maxDropsValue(monsterDrops[hrid]));
    }, 0);
    const normalMax = perWaveMax * maxSpawnCount * normalCount;

    const bossMax = Object.values(bossDrops).reduce((sum, drops) => sum + maxDropsValue(drops), 0) * bossCount;

    return normalMax + bossMax;
}

/**
 * The chance one roll of a drop pays no item: the miss, plus the share of a
 * fractional count that rounds down to nothing, split as `dropCF` splits it.
 * @param {Object} drop - `{ minCount, maxCount, dropRate }`
 * @returns {number} In [0, 1]
 */
function unpaidChance({ minCount, maxCount, dropRate }) {
    if (minCount >= 1) return 1 - dropRate;
    if (maxCount - minCount < 1e-8) return 1 - dropRate * minCount;
    const short = 1 - minCount;
    const over = Math.max(0, 1 - maxCount);
    return 1 - dropRate + (dropRate * (short * short - over * over)) / (2 * (maxCount - minCount));
}

/**
 * The percentile of `income`, reasoned from what it rules out.
 *
 * One piece of an item worth more than the whole takings cannot have dropped in
 * this session or in any session that did worse. Left in the transform, one such
 * rare stretches the window over its own price, and every ordinary session
 * lands in the same few samples: a worst-ever run then reads as an average one.
 * So those drops are held to "paid nothing", the distribution of the sessions
 * where that is true is inverted over a window its own size, and the chance of
 * being one of them scales the answer.
 *
 * @param {Object} session - As `sessionCF` takes
 * @param {number} income - What the session actually paid
 * @param {Object} options - Overrides for `LUCK_DEFAULTS`
 * @returns {number|null} The percentile, or null when no drop is worth more than `income`
 */
function percentileWithoutDearer(session, income, options) {
    let held = 0;
    let left = 0;
    const holdDearer = (byMonster) =>
        Object.fromEntries(
            Object.entries(byMonster || {}).map(([hrid, drops]) => [
                hrid,
                drops.map((drop) => {
                    if (!(drop.price > income)) {
                        left += 1;
                        return drop;
                    }
                    held += 1;
                    return { ...drop, price: 0, unpaid: unpaidChance(drop) };
                }),
            ])
        );
    const cheap = {
        ...session,
        monsterDrops: holdDearer(session.monsterDrops),
        bossDrops: holdDearer(session.bossDrops),
    };
    if (!held) return null;

    const cf = sessionCF(cheap);
    const chance = cf(LUCK_DEFAULTS.searchSamples, 0).re[0];
    if (!(chance > 1e-9)) return 0;
    // Nothing left that could pay: every such session paid zero, a tie
    if (!left) return income > 0 ? chance : chance / 2;

    const conditional = (samples, scale) => vecScaleEq(cf(samples, scale), 1 / chance);
    return chance * invertToCDF(conditional, startingLimitFor(cheap, income), options).cdf(income);
}

/**
 * A window for the search to start from: generous enough that it shrinks onto
 * the answer rather than having to widen, which it cannot do.
 *
 * Three floors: a flat minimum, a per-wave heuristic, and the session's own
 * theoretical max.
 *
 * The fourth, `abs(income)`, is a seed-only safety net and nothing more:
 * `invertToCDF` shrinks the window back onto the distribution's own support,
 * so an income above what the drop table can produce ends up outside the
 * returned window anyway. It costs a search iteration or two and covers the
 * case where a wide seed happens to matter; it is not a guarantee that the
 * window contains `income`, and no test can make it one.
 *
 * @param {Object} session - As `sessionCF` takes
 * @param {number} income - What the session actually paid
 * @returns {number} Coins
 */
function startingLimitFor(session, income) {
    const waves = (session.normalCount || 0) + (session.bossCount || 0);
    return Math.max(1e8, 2e5 * Math.max(waves, 1), maxPossibleIncome(session) * 1.5, Math.abs(income) * 1.5);
}

/**
 * How lucky a session's takings were.
 *
 * @param {Object} session - As `sessionCF` takes
 * @param {number} income - What the session actually paid
 * @param {Object} [options] - Overrides for `LUCK_DEFAULTS`
 * @returns {{percentile: number, limit: number, cdf: (income: number) => number}}
 *   `percentile` is the fraction of sessions that would have done worse — so 0.5
 *   is exactly typical, 0.99 is a session in a hundred, and 0.01 is a session in
 *   a hundred the other way. `cdf` answers the same question for any other
 *   income over one window holding every drop, so it is coarser than `percentile`
 *   where a rare is worth far more than the rest, and `limit` is that window.
 */
export function sessionLuck(session, income, options = {}) {
    let whole = null;
    const inverted = () => (whole ||= invertToCDF(sessionCF(session), startingLimitFor(session, income), options));

    return {
        percentile: percentileWithoutDearer(session, income, options) ?? inverted().cdf(income),
        // Only built when asked for: no caller on screen reads either
        get limit() {
            return inverted().limit;
        },
        get cdf() {
            return inverted().cdf;
        },
    };
}
