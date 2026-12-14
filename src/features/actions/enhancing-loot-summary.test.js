import { describe, test, expect } from 'vitest';
import {
    reconstructEnhancingRun,
    countProtections,
    computeEnhancingSummary,
    mergeEnhancingSummaries,
    computeProfitRate,
} from './enhancing-loot-summary.js';

describe('reconstructEnhancingRun', () => {
    test('reads item, target, success and attempts from level-keyed drops', () => {
        // The Advanced Intelligence Charm run: 13 at +0, 5 at +1, 1 at +3.
        const drops = {
            '/items/advanced_intelligence_charm::0': 13,
            '/items/advanced_intelligence_charm::1': 5,
            '/items/advanced_intelligence_charm::3': 1,
            '/items/enhancing_essence': 4,
            '/items/coin': 100,
        };
        const run = reconstructEnhancingRun(drops, 19);
        expect(run.baseHrid).toBe('/items/advanced_intelligence_charm');
        expect(run.maxLevel).toBe(3);
        expect(run.targetLevel).toBe(3);
        expect(run.success).toBe(true);
        expect(run.attempts).toBe(19);
    });

    test('a highest level with count > 1 means it failed one short', () => {
        const run = reconstructEnhancingRun({ '/items/foo::0': 10, '/items/foo::2': 3 }, 13);
        expect(run.maxLevel).toBe(2);
        expect(run.targetLevel).toBe(3);
        expect(run.success).toBe(false);
    });

    test('ignores enhancing essence and unleveled items', () => {
        const run = reconstructEnhancingRun(
            { '/items/foo::0': 5, '/items/foo::1': 1, '/items/enhancing_essence': 99 },
            6
        );
        expect(run.baseHrid).toBe('/items/foo');
    });

    test('falls back to summed counts when actionCount is missing', () => {
        const run = reconstructEnhancingRun({ '/items/foo::0': 4, '/items/foo::1': 1 }, 0);
        expect(run.attempts).toBe(5);
    });

    test('returns null without level-keyed drops', () => {
        expect(reconstructEnhancingRun({ '/items/coin': 100 }, 5)).toBeNull();
        expect(reconstructEnhancingRun(null, 5)).toBeNull();
    });
});

describe('countProtections', () => {
    test('zero when never protecting', () => {
        expect(countProtections({ 5: 3 }, 0, 7, true)).toBe(0);
    });

    test('sums protect-parity levels, less the successful passes', () => {
        // protectFrom 5, target 7 (parity odd): count +5 and +7 drops, minus 2 passes on success.
        expect(countProtections({ 5: 3, 6: 1, 7: 1 }, 5, 7, true)).toBe(3 + 1 - 2);
    });

    test('no pass subtraction on a failed run', () => {
        expect(countProtections({ 5: 3, 7: 0 }, 5, 7, false)).toBe(3);
    });

    test('never negative', () => {
        expect(countProtections({ 5: 0 }, 5, 5, true)).toBe(0);
    });
});

describe('computeEnhancingSummary', () => {
    const itemDetails = {
        itemLevel: 10,
        enhancementCosts: [{ itemHrid: '/items/prime_catalyst', count: 1 }],
        protectionItemHrids: ['/items/mirror_of_protection'],
    };
    // Prime catalyst 1000/unit; cheapest protection 5000; +0 charm sells 500,
    // +3 sells 100000.
    const materialPrice = (hrid) => (hrid === '/items/prime_catalyst' ? 1000 : hrid === '/items/coin' ? 1 : 0);
    const protectionPrice = () => 5000;
    const itemValue = (hrid, level) =>
        hrid === '/items/advanced_intelligence_charm' ? (level >= 3 ? 100000 : 500) : 0;
    const deps = { materialPrice, protectionPrice, itemValue };
    // Fake Markov: 10 expected attempts, 0 protects, regardless of protectFrom.
    const calculateEnhancement = () => ({ attempts: 10, protectionCount: 0 });

    const run = {
        baseHrid: '/items/advanced_intelligence_charm',
        levelCounts: { 0: 13, 1: 5, 3: 1 },
        maxLevel: 3,
        targetLevel: 3,
        success: true,
        attempts: 19,
    };

    test('computes expected vs actual material cost and the luck diff', () => {
        const s = computeEnhancingSummary(run, { calculateEnhancement, params: {}, ...deps, itemDetails });
        expect(s.materialExpected).toBe(10 * 1000); // 10 expected attempts × 1000
        expect(s.materialActual).toBe(19 * 1000); // 19 actual attempts × 1000
        expect(s.totalExpected).toBe(10000);
        expect(s.totalActual).toBe(19000);
        expect(s.diff).toBe(9000); // above expected (unlucky)
    });

    test('protections spent are thinned by Conservation, as the expected side is', () => {
        const protectedRun = {
            ...run,
            success: false,
            targetLevel: 5,
            maxLevel: 4,
            levelCounts: { 0: 6, 1: 4, 2: 7, 3: 5, 4: 3 },
            attempts: 25,
        };
        const withProtects = () => ({ attempts: 10, protectionCount: 4 });
        const plain = computeEnhancingSummary(protectedRun, {
            calculateEnhancement: withProtects,
            params: {},
            ...deps,
            itemDetails,
        });
        expect(plain.actualProtects).toBeGreaterThan(0);
        expect(plain.protectActual).toBe(5000 * plain.actualProtects);

        const kept = computeEnhancingSummary(protectedRun, {
            calculateEnhancement: withProtects,
            params: { conservation: 0.1 },
            ...deps,
            itemDetails,
        });
        // The count is what the drops show; its cost is what Conservation leaves spent
        expect(kept.actualProtects).toBe(plain.actualProtects);
        expect(kept.protectActual).toBeCloseTo(5000 * plain.actualProtects * 0.9, 6);
        expect(kept.totalActual).toBeCloseTo(kept.materialActual + kept.protectActual, 6);
    });

    test('worth-it profit = +N value after fee − base after fee − spent', () => {
        const s = computeEnhancingSummary(run, {
            calculateEnhancement,
            params: {},
            ...deps,
            itemDetails,
            marketTax: 0.02,
        });
        // 100000×0.98 − 500×0.98 − 19000 = 98000 − 490 − 19000.
        expect(s.finalValue).toBe(100000);
        expect(s.profit).toBeCloseTo(100000 * 0.98 - 500 * 0.98 - 19000, 3);
    });

    test('each sale nets floor(price * 0.96) a unit, as the game pays it', () => {
        const s = computeEnhancingSummary(run, {
            calculateEnhancement,
            params: {},
            ...deps,
            itemValue: (_hrid, level) => (level > 0 ? 107 : 6),
            itemDetails,
            marketTax: 0.04,
        });
        // 107 nets 102 and 6 nets 5 (not 102.72 and 5.76), less the 19,000 spent
        expect(s.profit).toBe(102 - 5 - 19000);
    });

    test('a failed run values the item at the base price', () => {
        const failed = { ...run, success: false, targetLevel: 4, maxLevel: 3, levelCounts: { 0: 15, 3: 4 } };
        const s = computeEnhancingSummary(failed, { calculateEnhancement, params: {}, ...deps, itemDetails });
        expect(s.finalValue).toBe(500); // base bid
        expect(s.success).toBe(false);
    });

    test('returns null when a dependency is missing', () => {
        expect(computeEnhancingSummary(run, { params: {}, ...deps, itemDetails })).toBeNull();
        expect(computeEnhancingSummary(null, { calculateEnhancement, params: {}, ...deps, itemDetails })).toBeNull();
    });

    test('says so when a material has no price, instead of costing it at zero', () => {
        // materialPrice falls back through market, production cost and NPC; a
        // zero after all that is unknown, not free, and every cost below is
        // then an understatement the reader has to be told about.
        const withUnpriced = {
            ...itemDetails,
            enhancementCosts: [
                { itemHrid: '/items/prime_catalyst', count: 1 },
                { itemHrid: '/items/unlisted_thing', count: 2 },
            ],
        };
        const s = computeEnhancingSummary(run, {
            calculateEnhancement,
            params: {},
            ...deps,
            itemDetails: withUnpriced,
        });
        expect(s.materialsUnpriced).toBe(true);
        // Still the priced part only — the marker is the honest half, not a guess
        expect(s.materialActual).toBe(19 * 1000);
    });

    test('a fully priced run carries no understatement marker', () => {
        const s = computeEnhancingSummary(run, { calculateEnhancement, params: {}, ...deps, itemDetails });
        expect(s.materialsUnpriced).toBe(false);
    });

    test('a zero-count material is not an unpriced one', () => {
        const withZeroCount = {
            ...itemDetails,
            enhancementCosts: [
                { itemHrid: '/items/prime_catalyst', count: 1 },
                { itemHrid: '/items/unlisted_thing', count: 0 },
            ],
        };
        const s = computeEnhancingSummary(run, {
            calculateEnhancement,
            params: {},
            ...deps,
            itemDetails: withZeroCount,
        });
        expect(s.materialsUnpriced).toBe(false);
    });
});

describe('computeEnhancingSummary: inputs nothing prices', () => {
    const itemDetails = {
        itemLevel: 10,
        enhancementCosts: [{ itemHrid: '/items/prime_catalyst', count: 1 }],
    };
    const materialPrice = (hrid) => (hrid === '/items/prime_catalyst' ? 1000 : 0);
    const base = '/items/advanced_intelligence_charm';
    const itemValue = (hrid, level) => (hrid === base ? (level >= 3 ? 100000 : 500) : null);
    // Two expected protections whichever protect-from is tried
    const calculateEnhancement = () => ({ attempts: 10, protectionCount: 2 });
    const run = {
        baseHrid: base,
        levelCounts: { 0: 13, 1: 5, 3: 1 },
        maxLevel: 3,
        targetLevel: 3,
        success: true,
        attempts: 19,
    };
    const summarize = (over = {}, runOver = {}) =>
        computeEnhancingSummary(
            { ...run, ...runOver },
            {
                calculateEnhancement,
                params: {},
                materialPrice,
                protectionPrice: () => 5000,
                itemValue,
                itemDetails,
                ...over,
            }
        );

    test('a protection item nobody prices is flagged, not booked as free', () => {
        const s = summarize({ protectionPrice: () => 0 });
        expect(s.protectionUnpriced).toBe(true);
        expect(s.protectExpected).toBe(0);
    });

    test('a priced protection item carries no marker', () => {
        expect(summarize().protectionUnpriced).toBe(false);
    });

    test('an unpriced protection item that the run never needs is not a gap', () => {
        const s = summarize({
            protectionPrice: () => 0,
            calculateEnhancement: () => ({ attempts: 10, protectionCount: 0 }),
        });
        expect(s.protectionUnpriced).toBe(false);
    });

    test('a successful run whose base item has no bid has no profit, not the whole +N value', () => {
        const unlistedBase = (hrid, level) => (hrid === base && level >= 3 ? 100000 : null);
        const s = summarize({ itemValue: unlistedBase });
        expect(s.profit).toBeNull();
    });

    test('a failed run whose base item has no bid still lost what it spent', () => {
        const s = summarize(
            { itemValue: () => null },
            { success: false, targetLevel: 4, maxLevel: 3, levelCounts: { 0: 15, 3: 4 } }
        );
        expect(s.profit).toBe(-s.totalActual);
    });
});

describe('mergeEnhancingSummaries', () => {
    const s = (over = {}) => ({
        materialActual: 1000,
        materialExpected: 800,
        protectActual: 100,
        protectExpected: 50,
        totalActual: 1100,
        totalExpected: 850,
        actualAttempts: 19,
        expectedAttempts: 14,
        actualProtects: 2,
        expectedProtects: 1,
        profit: 500,
        success: true,
        ...over,
    });

    test('sums costs, counts and profit across runs', () => {
        const m = mergeEnhancingSummaries([s(), s({ profit: 300, success: false })]);
        expect(m.runs).toBe(2);
        expect(m.successes).toBe(1);
        expect(m.totalActual).toBe(2200);
        expect(m.totalExpected).toBe(1700);
        expect(m.diff).toBe(500);
        expect(m.actualAttempts).toBe(38);
        expect(m.profit).toBe(800);
    });

    test('one un-priced run makes the merged profit unknown', () => {
        const m = mergeEnhancingSummaries([s(), s({ profit: null })]);
        expect(m.profit).toBeNull();
    });

    test('one understated run understates the merged total, and says so', () => {
        expect(mergeEnhancingSummaries([s(), s()]).materialsUnpriced).toBe(false);
        expect(mergeEnhancingSummaries([s(), s({ materialsUnpriced: true })]).materialsUnpriced).toBe(true);
    });

    test('one run with an unpriced protection item marks the merged total', () => {
        expect(mergeEnhancingSummaries([s(), s()]).protectionUnpriced).toBe(false);
        expect(mergeEnhancingSummaries([s(), s({ protectionUnpriced: true })]).protectionUnpriced).toBe(true);
    });

    test('returns null for an empty list', () => {
        expect(mergeEnhancingSummaries([])).toBeNull();
        expect(mergeEnhancingSummaries(null)).toBeNull();
    });
});

describe('computeProfitRate', () => {
    const START = '2026-12-01T10:00:00.000Z';
    const at = (seconds) => new Date(Date.parse(START) + seconds * 1000).toISOString();

    test('divides the given profit by the duration in hours', () => {
        expect(computeProfitRate(900_000, START, at(7200))).toEqual({ perHour: 450_000, seconds: 7200 });
        expect(computeProfitRate(-300, START, at(1800)).perHour).toBe(-600);
    });

    test('has no rate without a profit or a positive duration', () => {
        expect(computeProfitRate(null, START, at(60))).toBeNull();
        expect(computeProfitRate(undefined, START, at(60))).toBeNull();
        expect(computeProfitRate(100, START, START)).toBeNull();
        expect(computeProfitRate(100, START, at(-5))).toBeNull();
        expect(computeProfitRate(100, undefined, at(60))).toBeNull();
        expect(computeProfitRate(100, START, 'not a date')).toBeNull();
    });

    test('a zero profit still gets a (zero) rate', () => {
        expect(computeProfitRate(0, START, at(3600))).toEqual({ perHour: 0, seconds: 3600 });
    });
});
