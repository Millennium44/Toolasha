import { describe, test, expect } from 'vitest';
import { costVsExpected, valueVsCost, MARKET_SELL_TAX } from './enhancement-profit.js';
import { addMaterialCost, addProtectionCost, createSession } from './enhancement-session.js';

/** A session with 20 attempts costing 100 each in materials, no protection. */
function session(overrides = {}) {
    return {
        itemHrid: '/items/advanced_intelligence_charm',
        currentLevel: 3,
        targetLevel: 3,
        totalAttempts: 20,
        totalCost: 2000,
        coinCost: 0,
        protectionCost: 0,
        protectionCount: 0,
        materialCosts: { '/items/prime_catalyst': { count: 20, totalCost: 2000 } },
        predictions: { expectedAttempts: 14, expectedProtections: 0 },
        ...overrides,
    };
}

describe('costVsExpected', () => {
    test('returns null without a prediction or attempts', () => {
        expect(costVsExpected(session({ predictions: null }))).toBeNull();
        expect(costVsExpected(session({ totalAttempts: 0 }))).toBeNull();
    });

    test('returns null for a multi-leg (extended) session', () => {
        // The prediction covers only the last leg; cost covers all legs.
        expect(costVsExpected(session(), { attempts: 6, protections: 0 })).toBeNull();
    });

    test('scales expected cost by expected attempts at this run’s unit price', () => {
        const c = costVsExpected(session(), { attempts: 20, protections: 0 });
        // 20 attempts cost 2000 → 100/attempt; expected 14 attempts → 1400.
        expect(c.expectedCost).toBe(1400);
        expect(c.actualCost).toBe(2000);
        expect(c.diff).toBe(-600); // 600 above expected (unlucky)
        expect(c.factor).toBeCloseTo(2000 / 1400, 5);
    });

    test('adds protection cost at the actual unit price × expected protects', () => {
        const c = costVsExpected(
            session({
                protectionCost: 500,
                protectionCount: 5, // 100 per protect
                totalCost: 2500,
                predictions: { expectedAttempts: 14, expectedProtections: 4 },
            }),
            { attempts: 20, protections: 5 }
        );
        // material expected 1400 + protection 100×4 = 400 → 1800.
        expect(c.expectedCost).toBe(1800);
        expect(c.actualCost).toBe(2500);
        expect(c.hasProt).toBe(true);
    });

    test('scales by the unrounded forecast when the prediction carries it', () => {
        // +0 to +1 at 60%: 1.67 attempts, shown as 2, with 0.4 protections, shown as 0
        const c = costVsExpected(
            session({
                protectionCost: 100,
                protectionCount: 1,
                predictions: {
                    expectedAttempts: 2,
                    expectedProtections: 0,
                    expectedAttemptsExact: 5 / 3,
                    expectedProtectionsExact: 0.4,
                },
            }),
            { attempts: 20, protections: 1 }
        );
        expect(c.materialExpected).toBeCloseTo(500 / 3, 6);
        expect(c.protExpected).toBeCloseTo(40, 6);
    });

    test('positive diff means below expected (lucky)', () => {
        const c = costVsExpected(
            session({ totalAttempts: 10, totalCost: 1000, materialCosts: { x: { count: 10, totalCost: 1000 } } }),
            { attempts: 10, protections: 0 }
        );
        // 100/attempt × 14 expected = 1400 vs actual 1000 → +400 below.
        expect(c.diff).toBe(400);
    });

    test('does not quote a partial cost when a consumed material has no price', () => {
        const run = session({
            materialCosts: {
                '/items/prime_catalyst': { count: 20, totalCost: 2000 },
                '/items/unpriced': { count: 20, totalCost: 0 },
            },
        });
        expect(costVsExpected(run)).toBeNull();
    });

    test('does not quote a partial cost when consumed protection has no price', () => {
        const run = session({
            protectionCount: 2,
            protectionCost: 0,
            predictions: { expectedAttempts: 14, expectedProtections: 2 },
        });
        expect(costVsExpected(run)).toBeNull();
    });

    test('remembers unpriced material units after later attempts have a price', () => {
        const run = createSession('/items/test_sword', 'Test Sword', 0, 2, 0);
        addMaterialCost(run, '/items/prime_catalyst', 1, 0);
        addMaterialCost(run, '/items/prime_catalyst', 1, 100);
        run.totalAttempts = 2;
        run.predictions = { expectedAttempts: 2, expectedProtections: 0 };
        expect(costVsExpected(run)).toBeNull();
    });

    test('remembers an unpriced protection after later protections have a price', () => {
        const run = createSession('/items/test_sword', 'Test Sword', 0, 2, 2);
        addMaterialCost(run, '/items/prime_catalyst', 2, 100);
        addProtectionCost(run, '/items/mirror_of_protection', 0);
        addProtectionCost(run, '/items/mirror_of_protection', 100);
        run.totalAttempts = 2;
        run.predictions = { expectedAttempts: 2, expectedProtections: 2 };
        expect(costVsExpected(run)).toBeNull();
    });
});

describe('valueVsCost', () => {
    const prices = (n) => (hrid, level) => (level === 0 ? { price: 0 } : { price: n });

    test('carries the attempts a reload gap missed, so a caller can flag the net', () => {
        expect(valueVsCost(session({ currentLevel: 3, gapAttempts: 3 }), prices(10000)).gapAttempts).toBe(3);
        expect(valueVsCost(session({ currentLevel: 3 }), prices(10000)).gapAttempts).toBe(0);
    });

    test('a protection entry with units and no cost nulls both readings despite a positive total', () => {
        const run = session({
            protectionCount: 5,
            protectionCost: 600,
            protectionBreakdown: {
                '/items/mirror_of_protection': { count: 3, totalCost: 600 },
                '/items/crushed_pearl': { count: 2, totalCost: 0 },
            },
            predictions: { expectedAttempts: 14, expectedProtections: 2 },
        });
        expect(valueVsCost(run, prices(10000))).toBeNull();
        expect(costVsExpected(run)).toBeNull();
        const priced = {
            ...run,
            protectionBreakdown: {
                '/items/mirror_of_protection': { count: 3, totalCost: 600 },
                '/items/crushed_pearl': { count: 2, totalCost: 100 },
            },
            protectionCost: 700,
        };
        expect(valueVsCost(priced, prices(10000))).not.toBeNull();
    });

    test('returns null before the item is enhanced', () => {
        expect(valueVsCost(session({ currentLevel: 0 }), prices(100))).toBeNull();
        expect(valueVsCost({ currentLevel: 3 }, prices(100))).toBeNull();
    });

    test('net = +N value after fee − base value after fee − spent', () => {
        const v = valueVsCost(session({ totalCost: 2000 }), prices(10000));
        // valueN 10000 × 0.98 − value0 0 − 2000 = 7800.
        expect(v.valueN).toBe(10000);
        expect(v.net).toBeCloseTo(10000 * (1 - MARKET_SELL_TAX) - 2000, 5);
        expect(v.sellTax).toBe(MARKET_SELL_TAX);
    });

    test('each piece is one listing: the game pays floor(price * 0.96), not price * 0.96', () => {
        // 6 nets 5 (5.76 floored); 1005 nets 964 (964.8 floored)
        const getPrices = (hrid, level) => (level === 0 ? { price: 6 } : { price: 1005 });
        const v = valueVsCost(session({ totalCost: 100 }), getPrices);
        expect(v.netN).toBe(964);
        expect(v.net0).toBe(5);
        expect(v.net).toBe(964 - 5 - 100);
        // Iron Cow pays no tax: nothing floors
        const iron = valueVsCost(session({ totalCost: 100 }), getPrices, 0);
        expect(iron.net).toBe(1005 - 6 - 100);
    });

    test('subtracts the base value given up', () => {
        const getPrices = (hrid, level) => (level === 0 ? { price: 1000 } : { price: 10000 });
        const v = valueVsCost(session({ totalCost: 2000 }), getPrices);
        // (10000 − 1000) after fee − 2000.
        expect(v.net).toBeCloseTo(9000 * (1 - MARKET_SELL_TAX) - 2000, 5);
    });

    test('net is null when the +N level has no market price', () => {
        const getPrices = (hrid, level) => (level === 0 ? { price: 1000 } : null);
        const v = valueVsCost(session(), getPrices);
        expect(v.valueN).toBeNull();
        expect(v.net).toBeNull();
    });

    test('a price filled in from the value map is no price: the net is unknown, not a sale', () => {
        const estimatedN = (hrid, level) => (level === 0 ? { price: 1000 } : { price: 20000, estimated: true });
        const vN = valueVsCost(session({ totalCost: 2000 }), estimatedN);
        expect(vN.valueN).toBeNull();
        expect(vN.net).toBeNull();

        const estimated0 = (hrid, level) => (level === 0 ? { price: 1000, estimated: true } : { price: 20000 });
        const v0 = valueVsCost(session({ totalCost: 2000 }), estimated0);
        expect(v0.value0).toBeNull();
        expect(v0.net).toBeNull();
    });

    test('a lookup that follows the Sell side values the piece at the side the player sells on', () => {
        const book = { bid: 8000, ask: 12000 };
        const sellAt = (side) => (hrid, level) => (level === 0 ? { price: 0 } : { price: book[side] });

        const instant = valueVsCost(session({ totalCost: 2000 }), sellAt('bid'));
        const patient = valueVsCost(session({ totalCost: 2000 }), sellAt('ask'));

        expect(instant.valueN).toBe(8000);
        expect(patient.valueN).toBe(12000);
        expect(patient.net - instant.net).toBeCloseTo(4000 * (1 - MARKET_SELL_TAX), 5);
    });

    test('a session picked up at +5 nets against the +5 it started from, not a +0', () => {
        // The session only spent +5 → +8; the +0 → +5 path is inside the +5
        // piece, so subtracting a +0 would count that path as profit.
        const getPrices = (hrid, level) =>
            ({ 0: { price: 1000 }, 5: { price: 6000 }, 8: { price: 20000 } })[level] || null;
        const v = valueVsCost(session({ startLevel: 5, currentLevel: 8, totalCost: 2000 }), getPrices);
        expect(v.baseLevel).toBe(5);
        expect(v.value0).toBe(6000);
        expect(v.net).toBeCloseTo((20000 - 6000) * (1 - MARKET_SELL_TAX) - 2000, 5);
    });

    test('net is unknown when the starting level is unpriced even though +0 is listed', () => {
        const getPrices = (hrid, level) => ({ 0: { price: 1000 }, 8: { price: 20000 } })[level] || null;
        const v = valueVsCost(session({ startLevel: 5, currentLevel: 8 }), getPrices);
        expect(v.value0).toBeNull();
        expect(v.net).toBeNull();
    });

    test('shows no net figure when an input was recorded unpriced, even after later priced units', () => {
        const run = createSession('/items/test_sword', 'Test Sword', 0, 2, 0);
        run.currentLevel = 3;
        addMaterialCost(run, '/items/prime_catalyst', 1, 0);
        addMaterialCost(run, '/items/prime_catalyst', 1, 100);
        expect(valueVsCost(run, prices(10000))).toBeNull();
    });

    test('shows no net figure when consumed protection has no price', () => {
        expect(valueVsCost(session({ protectionCount: 2, protectionCost: 0 }), prices(10000))).toBeNull();
    });

    test('a fully priced session still shows its net figure', () => {
        const run = createSession('/items/test_sword', 'Test Sword', 0, 2, 2);
        run.currentLevel = 3;
        addMaterialCost(run, '/items/prime_catalyst', 2, 100);
        addProtectionCost(run, '/items/mirror_of_protection', 100);
        expect(valueVsCost(run, prices(10000)).net).toBeCloseTo(10000 * (1 - MARKET_SELL_TAX) - run.totalCost, 5);
    });

    test('net is unknown when the +0 opportunity value is unpriced', () => {
        const getPrices = (hrid, level) => (level === 3 ? { price: 10000 } : null);
        const v = valueVsCost(session(), getPrices);
        expect(v.valueN).toBe(10000);
        expect(v.value0).toBeNull();
        expect(v.net).toBeNull();
    });
});
