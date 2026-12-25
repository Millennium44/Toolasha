import { describe, test, expect } from 'vitest';
import { dropCF, multiplyCFs, powCF, constantCF, invertToCDF, waveCF, sessionLuck } from './drop-luck.js';
import { unitPowers } from './complex-fft.js';

/** A zone that always spawns exactly one of one monster */
const soloZone = {
    spawns: [{ combatMonsterHrid: '/monsters/m', rate: 1, strength: 1 }],
    maxSpawnCount: 1,
    maxTotalStrength: 1,
};

/** The exact CDF of a binomial, to check the transform against */
function binomialCDF(k, n, p) {
    let sum = 0;
    let term = Math.pow(1 - p, n);
    for (let i = 0; i <= k; i++) {
        sum += term;
        term *= ((n - i) / (i + 1)) * (p / (1 - p));
    }
    return sum;
}

/** Read a count distribution back out of a CDF over income, at price 1 */
function countDistribution(drop, waves = 1) {
    const { cdf } = sessionLuck(
        { spawnInfo: soloZone, monsterDrops: { '/monsters/m': [drop] }, normalCount: waves },
        0
    );
    const pmf = [];
    for (let k = 0; k <= Math.ceil(drop.maxCount * waves); k++) {
        pmf.push(cdf(k + 0.5) - (k ? cdf(k - 0.5) : 0));
    }
    return pmf;
}

/** A vector's zero-frequency element as a pair */
const first = (vector) => [vector.re[0], vector.im[0]];

describe('characteristic function algebra', () => {
    test('a constant is constant at every frequency', () => {
        const values = constantCF(3)(8, 1);
        expect([...values.re]).toEqual(new Array(8).fill(3));
        expect([...values.im]).toEqual(new Array(8).fill(0));
    });

    test('multiplying nothing gives one, which is the sum of nothing', () => {
        expect(first(multiplyCFs([])(4, 1))).toEqual([1, 0]);
    });

    test('a product of two constants is their product', () => {
        expect(first(multiplyCFs([constantCF(2), constantCF(5)])(4, 1))).toEqual([10, 0]);
    });

    test('a power is repeated multiplication', () => {
        const cf = dropCF({ minCount: 1, maxCount: 1, dropRate: 0.5, price: 100 });
        const cubed = powCF(cf, 3)(16, 1e-4);
        const byHand = multiplyCFs([cf, cf, cf])(16, 1e-4);

        for (let i = 0; i < 16; i++) {
            expect(cubed.re[i]).toBeCloseTo(byHand.re[i], 10);
            expect(cubed.im[i]).toBeCloseTo(byHand.im[i], 10);
        }
    });

    test('a power of a unit number turns it, and a fractional one lands part way', () => {
        // The number of waves is not always whole
        const minusOne = () => ({ re: Float64Array.of(-1), im: Float64Array.of(0) });
        const [re, im] = first(powCF(minusOne, 0.5)(1, 1));
        expect(re).toBeCloseTo(0, 12);
        expect(im).toBeCloseTo(1, 12);
    });

    test('every characteristic function is one at zero frequency', () => {
        // Total probability. If this drifts, everything downstream is scaled wrong
        const cf = dropCF({ minCount: 2, maxCount: 7, dropRate: 0.3, price: 55 });
        const [re, im] = first(cf(8, 1e-5));
        expect(re).toBeCloseTo(1, 10);
        expect(im).toBeCloseTo(0, 10);
    });
});

describe('the count a drop pays', () => {
    test('a fixed count is that count', () => {
        const pmf = countDistribution({ minCount: 3, maxCount: 3, dropRate: 1, price: 1 });
        expect(pmf[3]).toBeCloseTo(1, 3);
    });

    test('a range spreads evenly, with half weight at each end', () => {
        // Uniform on [1, 5] rounded to the nearest whole item: the end bins are
        // half outside the range, so they get half the weight of the interior
        const pmf = countDistribution({ minCount: 1, maxCount: 5, dropRate: 1, price: 1 });
        expect(pmf[0]).toBeCloseTo(0, 3);
        expect(pmf[1]).toBeCloseTo(0.125, 3);
        expect(pmf[2]).toBeCloseTo(0.25, 3);
        expect(pmf[3]).toBeCloseTo(0.25, 3);
        expect(pmf[4]).toBeCloseTo(0.25, 3);
        expect(pmf[5]).toBeCloseTo(0.125, 3);
    });

    test('a fractional fixed count splits between its neighbours', () => {
        // Only whole items drop, so 1.5 has to be half ones and half twos —
        // rounding it to a flat 2 would overpay by a third
        const pmf = countDistribution({ minCount: 1.5, maxCount: 1.5, dropRate: 1, price: 1 });
        expect(pmf[1]).toBeCloseTo(0.5, 3);
        expect(pmf[2]).toBeCloseTo(0.5, 3);
    });

    test('a drop rate below one leaves mass at nothing', () => {
        const pmf = countDistribution({ minCount: 1, maxCount: 3, dropRate: 0.5, price: 1 });
        expect(pmf[0]).toBeCloseTo(0.5, 3);
        expect(pmf.slice(1).reduce((sum, p) => sum + p, 0)).toBeCloseTo(0.5, 3);
    });
});

describe('inversion against a distribution that can be written down', () => {
    test('matches an exact binomial across its whole range', () => {
        // One monster, one drop, fixed count: income is 1000 × Binomial(20, ½)
        const session = {
            spawnInfo: soloZone,
            monsterDrops: { '/monsters/m': [{ minCount: 1, maxCount: 1, dropRate: 0.5, price: 1000 }] },
            normalCount: 20,
        };
        const { cdf, limit } = sessionLuck(session, 0);

        // The window search has to find 20000 starting from 100000000
        expect(limit).toBeGreaterThan(20000);
        expect(limit).toBeLessThan(30000);

        for (let k = 0; k <= 20; k++) {
            expect(cdf(1000 * (k + 0.5))).toBeCloseTo(binomialCDF(k, 20, 0.5), 3);
        }
    });

    test('reports a percentile, not a value', () => {
        const session = {
            spawnInfo: soloZone,
            monsterDrops: { '/monsters/m': [{ minCount: 1, maxCount: 1, dropRate: 0.5, price: 1000 }] },
            normalCount: 20,
        };
        // 10 kills' worth is the typical session — and the percentile there is
        // 0.588 rather than 0.5, because a fifth of all sessions land on exactly
        // 10 and the percentile counts them as not having done worse
        expect(sessionLuck(session, 10500).percentile).toBeCloseTo(binomialCDF(10, 20, 0.5), 2);
        expect(sessionLuck(session, 0).percentile).toBeLessThan(0.01);
        expect(sessionLuck(session, 20000).percentile).toBeGreaterThan(0.99);
    });

    test('stays a CDF: bounded, and never goes backwards', () => {
        const session = {
            spawnInfo: soloZone,
            monsterDrops: {
                '/monsters/m': [
                    { minCount: 1, maxCount: 4, dropRate: 0.8, price: 300 },
                    { minCount: 1, maxCount: 1, dropRate: 0.005, price: 500000 },
                ],
            },
            normalCount: 40,
        };
        const { cdf, limit } = sessionLuck(session, 0);

        let previous = -1;
        for (let i = 0; i <= 200; i++) {
            const value = cdf((i / 200) * limit);
            expect(value).toBeGreaterThanOrEqual(0);
            expect(value).toBeLessThanOrEqual(1);
            expect(value).toBeGreaterThanOrEqual(previous - 1e-9);
            previous = value;
        }
        expect(cdf(-1)).toBe(0);
        expect(cdf(limit * 10)).toBe(1);
    });
});

describe('waveCF', () => {
    test('the strength budget keeps a heavy monster out of the income', () => {
        // B costs the whole budget, so a wave is either one B or up to two As.
        // A wave can therefore never pay for both.
        const zone = {
            spawns: [
                { combatMonsterHrid: '/monsters/a', rate: 1, strength: 1 },
                { combatMonsterHrid: '/monsters/b', rate: 1, strength: 2 },
            ],
            maxSpawnCount: 2,
            maxTotalStrength: 2,
        };
        const drops = {
            '/monsters/a': [{ minCount: 1, maxCount: 1, dropRate: 1, price: 1 }],
            '/monsters/b': [{ minCount: 1, maxCount: 1, dropRate: 1, price: 10 }],
        };
        const { cdf } = invertToCDF(waveCF(zone, drops), 1e8);

        // Income is 10 (B, probability ½), 2 (A then A, ¼) or 1 (A then overflow, ¼)
        expect(cdf(0.5)).toBeCloseTo(0, 2);
        expect(cdf(1.5)).toBeCloseTo(0.25, 2);
        expect(cdf(2.5)).toBeCloseTo(0.5, 2);
        expect(cdf(9.5)).toBeCloseTo(0.5, 2);
        expect(cdf(10.5)).toBeCloseTo(1, 2);
    });

    test('an empty or weightless table pays nothing', () => {
        expect(first(waveCF({ spawns: [] }, {})(4, 1))).toEqual([1, 0]);
        expect(first(waveCF({ spawns: [{ combatMonsterHrid: '/m', rate: 0, strength: 1 }] }, {})(4, 1))).toEqual([
            1, 0,
        ]);
    });

    test('rates are weights and get normalised', () => {
        // Read as bare probabilities, a table summing to 4 would give a wave four
        // times the income it should
        const zone = {
            spawns: [
                { combatMonsterHrid: '/monsters/a', rate: 3, strength: 1 },
                { combatMonsterHrid: '/monsters/b', rate: 1, strength: 1 },
            ],
            maxSpawnCount: 1,
            maxTotalStrength: 1,
        };
        const drops = {
            '/monsters/a': [{ minCount: 1, maxCount: 1, dropRate: 1, price: 100 }],
            '/monsters/b': [{ minCount: 1, maxCount: 1, dropRate: 1, price: 100 }],
        };
        const { cdf } = invertToCDF(waveCF(zone, drops), 1e8);

        // Exactly one monster spawns either way, so income is always 100
        expect(cdf(50)).toBeCloseTo(0, 2);
        expect(cdf(150)).toBeCloseTo(1, 2);
    });
});

describe('sessionLuck', () => {
    test('boss waves add to the income', () => {
        const session = {
            spawnInfo: soloZone,
            monsterDrops: { '/monsters/m': [{ minCount: 1, maxCount: 1, dropRate: 1, price: 100 }] },
            bossDrops: { boss: [{ minCount: 1, maxCount: 1, dropRate: 1, price: 5000 }] },
            normalCount: 10,
            bossCount: 2,
        };
        // Everything is certain here: 10 × 100 + 2 × 5000
        const { cdf } = sessionLuck(session, 0);
        expect(cdf(10900)).toBeCloseTo(0, 2);
        expect(cdf(11100)).toBeCloseTo(1, 2);
    });

    test('a session with no drops at all is not a crash', () => {
        const { percentile } = sessionLuck({ spawnInfo: soloZone, monsterDrops: {}, normalCount: 5 }, 0);
        expect(Number.isFinite(percentile)).toBe(true);
    });

    test('a single high-value drop does not undersize the window', () => {
        // One kill, one guaranteed item worth 500 million: well past the 1e8 /
        // 2e5-per-wave heuristic that used to seed the search alone. Before the
        // window was widened to account for the session's own maximum possible
        // income, the search would converge on a window many times too small —
        // the transform is periodic, so the true payout wrapped back into the
        // window at essentially a random position, and the reported percentile
        // and CDF were wrong without any error or warning.
        const session = {
            spawnInfo: soloZone,
            monsterDrops: { '/monsters/m': [{ minCount: 1, maxCount: 1, dropRate: 1, price: 5e8 }] },
            normalCount: 1,
        };
        const { limit, cdf } = sessionLuck(session, 5e8);

        // The window has to actually contain the deterministic payout
        expect(limit).toBeGreaterThan(5e8);
        // Below the guaranteed payout there should be essentially no mass, and
        // above it the CDF should be saturated — a distribution smeared across
        // an undersized, wrapped-around window fails both of these
        expect(cdf(4.9e8)).toBeLessThan(0.01);
        expect(cdf(5.1e8)).toBeGreaterThan(0.99);
    });

    test('a rare high-value drop sizes the window even when it is unlikely to have landed', () => {
        // Same guarantee as above at a one-percent drop rate: the window is
        // sized from what the session *could* have paid, not from what it
        // probably did, so an unlikely jackpot is still inside it.
        //
        // Deliberately not a test of `sessionLuck`'s `abs(income) * 1.5` seed
        // floor — `maxPossibleIncome` alone already reaches 5e8 here, and that
        // floor cannot be tested through this API at all: it only widens the
        // *starting* limit, and `invertToCDF` shrinks the window back onto the
        // distribution's own support afterwards. An income above what the drop
        // table can produce ends up outside the window regardless.
        const session = {
            spawnInfo: soloZone,
            monsterDrops: { '/monsters/m': [{ minCount: 1, maxCount: 1, dropRate: 0.01, price: 5e8 }] },
            normalCount: 1,
        };
        const { limit } = sessionLuck(session, 5e8);
        expect(limit).toBeGreaterThan(5e8);
    });

    test.each(['ordinary', 'boss'])('a fractional %s share keeps its whole-item outcome inside the window', (kind) => {
        // A fixed one-item stack split among five players becomes 0.2 in the
        // combat model: 80% no item, 20% one whole item. Its maximum payout is
        // the whole item's value, even if this player received nothing.
        const drops = [{ minCount: 0.2, maxCount: 0.2, dropRate: 1, price: 1e9 }];
        const session = {
            spawnInfo: soloZone,
            monsterDrops: kind === 'ordinary' ? { '/monsters/m': drops } : {},
            bossDrops: kind === 'boss' ? { boss: drops } : {},
            normalCount: kind === 'ordinary' ? 1 : 0,
            bossCount: kind === 'boss' ? 1 : 0,
        };
        const { limit, cdf } = sessionLuck(session, 0);

        expect(limit).toBeGreaterThan(1e9);
        expect(cdf(5e8)).toBeCloseTo(0.8, 3);
        expect(cdf(1.01e9)).toBeCloseTo(1, 3);
    });
});

describe('a rare worth far more than the takings', () => {
    const waves = 100;
    const common = { minCount: 1, maxCount: 1, dropRate: 0.5, price: 1000 };

    /** The percentile of a run of `k` common drops and no rare, exactly: half of its own tie counts as worse */
    const exact = (k, rarePaid) =>
        Math.pow(1 - rarePaid, waves) * ((binomialCDF(k, waves, 0.5) + (k ? binomialCDF(k - 1, waves, 0.5) : 0)) / 2);

    test.each([
        ['whole', { minCount: 1, maxCount: 1, dropRate: 0.001, price: 1e9 }, 0.001],
        // A party share: 0.2 of a piece pays one piece a fifth of the time
        ['fixed share', { minCount: 0.2, maxCount: 0.2, dropRate: 0.01, price: 1e9 }, 0.002],
        // Uniform on 0.5 to 1.5: an eighth of it rounds to nothing
        ['ranged share', { minCount: 0.5, maxCount: 1.5, dropRate: 0.002, price: 1e9 }, 0.002 * 0.875],
        ['range below one', { minCount: 0.2, maxCount: 0.6, dropRate: 0.01, price: 1e9 }, 0.004],
    ])('does not blur the ordinary runs together (%s)', (_name, rare, rarePaid) => {
        for (const byBoss of [false, true]) {
            const drops = [common, rare];
            const session = byBoss
                ? { spawnInfo: soloZone, monsterDrops: {}, bossDrops: { b: drops }, normalCount: 0, bossCount: waves }
                : { spawnInfo: soloZone, monsterDrops: { '/monsters/m': drops }, normalCount: waves };
            for (const k of [38, 45, 50, 55, 62]) {
                expect(Math.abs(sessionLuck(session, k * 1000).percentile - exact(k, rarePaid))).toBeLessThan(0.01);
            }
            // A run that did land the rare is ahead of every run that did not
            expect(sessionLuck(session, 1e9 + 50000).percentile).toBeGreaterThan(Math.pow(1 - rarePaid, waves) - 0.01);
        }
    });

    test('a run that earned nothing ties with the others that did', () => {
        const session = {
            spawnInfo: soloZone,
            monsterDrops: { '/monsters/m': [{ minCount: 1, maxCount: 1, dropRate: 0.01, price: 1e9 }] },
            normalCount: 10,
        };
        expect(sessionLuck(session, 0).percentile).toBeCloseTo(Math.pow(0.99, 10) / 2, 6);
    });
});

describe('typed vectors against the pair arithmetic they replaced', () => {
    // The transform used to hold one [re, im] array per element. This is that arithmetic, term for term, so the
    // comparison below is exact equality: a percentile must not move by even a rounding error.
    const mul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
    const div = (a, b) => {
        const magnitude = b[0] * b[0] + b[1] * b[1];
        return [(a[0] * b[0] + a[1] * b[1]) / magnitude, (a[1] * b[0] - a[0] * b[1]) / magnitude];
    };
    const pow = (c, x) => {
        const argument = Math.atan2(c[1], c[0]) * x;
        const magnitude = Math.pow(c[0] * c[0] + c[1] * c[1], x / 2);
        return [magnitude * Math.cos(argument), magnitude * Math.sin(argument)];
    };
    const pairs = ({ re, im }) => Array.from(re, (value, i) => [value, im[i]]);

    function pairDropCF({ minCount, maxCount, dropRate, price }, samples, scale) {
        const low = Math.ceil(minCount);
        const high = Math.floor(maxCount);
        const miss = 1 - dropRate;
        const base = 2 * Math.PI * scale * price;
        const at = (count) => pairs(unitPowers(base * count, samples));
        const range = maxCount - minCount;
        if (low > high || range < 1e-8) {
            const fraction = (minCount + maxCount) / 2 - high;
            const [up, down] = [at(high + 1), at(high)];
            return up.map((u, i) => [
                u[0] * (fraction * dropRate) + down[i][0] * ((1 - fraction) * dropRate) + miss,
                u[1] * (fraction * dropRate) + down[i][1] * ((1 - fraction) * dropRate),
            ]);
        }
        const one = pairs(unitPowers(base, samples));
        const atHigh = at(high);
        if (low === high) {
            const spillLow = (dropRate * (low - minCount) * (low - minCount)) / (range * 2);
            const spillHigh = (dropRate * (maxCount - high) * (maxCount - high)) / (range * 2);
            return one.map(([cos, sin], i) => {
                const shape = [dropRate + (spillLow + spillHigh) * (cos - 1), (spillHigh - spillLow) * sin];
                const value = mul(atHigh[i], shape);
                return [value[0] + miss, value[1]];
            });
        }
        const lowPart = low - minCount;
        const highPart = maxCount - high;
        const [low2, high2] = [lowPart * lowPart, highPart * highPart];
        const density = dropRate / range;
        const atLow = at(low);
        return one.map(([cos, sin], i) => {
            const c = (cos - 1) / 2;
            const s = sin / 2;
            const endLow = mul([lowPart + low2 * c, -low2 * s], atLow[i]);
            const endHigh = mul([highPart + high2 * c, high2 * s], atHigh[i]);
            const interior =
                c > -1e-8 && Math.abs(s) < 1e-8
                    ? [(high - low) * atLow[i][0], (high - low) * (atLow[i][1] + s * (high - low - 1))]
                    : div([atHigh[i][0] - atLow[i][0], atHigh[i][1] - atLow[i][1]], [c * 2, s * 2]);
            const middle = mul(interior, [1 + c, s]);
            return [
                miss + density * (endLow[0] + endHigh[0] + middle[0]),
                density * (endLow[1] + endHigh[1] + middle[1]),
            ];
        });
    }

    const DROPS = [
        { minCount: 1, maxCount: 1, dropRate: 0.5, price: 100 },
        { minCount: 0.2, maxCount: 0.7, dropRate: 0.0003, price: 9e8 },
        { minCount: 0.6, maxCount: 1.4, dropRate: 1, price: 41000 },
        { minCount: 1.5, maxCount: 7.25, dropRate: 0.3, price: 55.5 },
        { minCount: 120, maxCount: 480, dropRate: 0.9, price: 1 },
        { minCount: 2, maxCount: 7, dropRate: 0.3, price: 0 },
    ];

    test.each([...DROPS])('a drop is the same to the last bit: %o', (drop) => {
        for (const scale of [0, 1e-9, 3.7e-6]) {
            const typed = dropCF(drop)(64, scale);
            expect(pairs(typed)).toEqual(pairDropCF(drop, 64, scale));
        }
    });

    test('products and powers of drops are the same to the last bit', () => {
        const product = DROPS.map((drop) => pairDropCF(drop, 64, 2e-7)).reduce((a, b) => a.map((v, i) => mul(v, b[i])));
        const typed = powCF(multiplyCFs(DROPS.map(dropCF)), 1234.5)(64, 2e-7);
        expect(pairs(typed)).toEqual(product.map((value) => pow(value, 1234.5)));
    });

    test('an analysis is not changed by the vectors an earlier one used', () => {
        const session = (seed) => ({
            spawnInfo: {
                spawns: [
                    { combatMonsterHrid: '/monsters/a', rate: 3, strength: 1 },
                    { combatMonsterHrid: '/monsters/b', rate: 1, strength: 2 },
                ],
                maxSpawnCount: 3,
                maxTotalStrength: 4,
            },
            monsterDrops: { '/monsters/a': DROPS.slice(seed), '/monsters/b': DROPS.slice(0, seed) },
            normalCount: 250,
            bossDrops: { '/monsters/c': DROPS.slice(1, 3) },
            bossCount: 25,
        });
        const alone = [1, 2, 3].map((seed) => sessionLuck(session(seed), 4e6).percentile);
        expect([3, 1, 2, 1, 3].map((seed) => sessionLuck(session(seed), 4e6).percentile)).toEqual(
            [3, 1, 2, 1, 3].map((seed) => alone[seed - 1])
        );
    });

    test('a function that throws part way leaves the next analysis untouched', () => {
        const cf = dropCF(DROPS[0]);
        const before = invertToCDF(cf, 1e3).cdf(50);
        const broken = (samples) => ({ re: new Float64Array(samples).fill(NaN), im: new Float64Array(samples) });
        expect(() => invertToCDF(multiplyCFs([cf, broken]), 1e3)).toThrow('non-finite');
        expect(invertToCDF(cf, 1e3).cdf(50)).toBe(before);
    });
});
