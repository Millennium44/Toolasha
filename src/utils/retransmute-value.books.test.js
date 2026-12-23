/**
 * `retransmuteBookValue`: what one more transmute of a single book is worth, with the books it drops valued as
 * V = max(sell, T) around it. Same fixtures and stubs as `retransmute-value.test.js` (game field names, the
 * calculator's per-attempt terms supplied by a stub); every expected figure is worked out by hand in the test.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const engine = vi.hoisted(() => ({
    itemDetails: {},
    /** hrid -> sell price before tax; absent = no order */
    sells: {},
    /** hrid -> where the price came from, when not the order book */
    sources: {},
    settings: {},
    buffVersion: 0,
    signature: 'a',
    /** hrid -> terms the calculator would give; absent = null */
    terms: {},
    termsCalls: [],
}));

vi.mock('../core/config.js', () => ({ default: { getSetting: (key) => engine.settings[key] ?? null } }));
vi.mock('../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => engine.itemDetails[hrid] ?? null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: 100 }],
        getBuffStateVersion: () => engine.buffVersion,
    },
}));
vi.mock('./bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    alchemyProfitCalculator: () => ({
        calculateTransmuteAttemptTerms: (hrid, setup) => {
            engine.termsCalls.push([hrid, setup]);
            return engine.terms[hrid] ?? null;
        },
    }),
}));
vi.mock('./market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: (hrid) => ({
        price: engine.sells[hrid] ?? null,
        source: engine.sells[hrid] == null ? null : (engine.sources[hrid] ?? 'book'),
        estimated: false,
    }),
}));
vi.mock('./profit-helpers.js', () => ({ calculatePriceAfterTax: (price) => price }));
vi.mock('./decompose-chain-value.js', () => ({ pricingSignature: () => engine.signature }));

const { retransmuteBookValue, warmBookTerms, clearRetransmuteCaches } = await import('./retransmute-value.js');

const GOLD_RATE = 'actionPanel_craftingPlanGoldPerHour';
const A = '/items/book_a';
const B = '/items/book_b';
const C = '/items/book_c';
const D = '/items/plain_d';
const E = '/items/book_e';
const F = '/items/unpriced_f';

const row = (itemHrid, dropRate, count = 1) => ({ itemHrid, dropRate, minCount: count, maxCount: count });
const book = (table, success = 0.5) => ({
    alchemyDetail: { transmuteSuccessRate: success, transmuteDropTable: table },
});
/** 1000 attempts an hour, success 0.5, nothing else to pay: at 10,000 gold/hr an attempt's time costs 10 */
const terms = (over = {}) => ({
    successRate: 0.5,
    actionsPerHour: 1000,
    catalystCostPerAttempt: 0,
    coinCost: 0,
    bulkMultiplier: 1,
    ...over,
});
const RESULT = { winningCatalystHrid: null, winningTeaUsed: false };

beforeEach(() => {
    engine.itemDetails = {};
    engine.sells = {};
    engine.sources = {};
    engine.buffVersion = 0;
    engine.settings = { [GOLD_RATE]: 10_000 };
    engine.signature = 'a';
    engine.terms = {};
    engine.termsCalls = [];
    clearRetransmuteCaches();
});

describe('a book valued alone, by hand', () => {
    test('a two-book cycle: the cheap book is worth retransmuting, the dear one is not', () => {
        // A drops B (0.5 x1), B drops A (0.5 x1... rate 1). Time costs 10 an attempt, success 0.5
        engine.itemDetails[A] = book([row(B, 0.5)]);
        engine.itemDetails[B] = book([row(A, 1)]);
        engine.terms = { [A]: terms(), [B]: terms() };
        engine.sells = { [A]: 1000, [B]: 100 };

        // V_A = 1000 (T_A = 0.5 x 0.5 x V_B - 10 is far below). T_B = 0.5 x 1 x V_A - 10 = 490 > 100, so V_B = 490
        // and T_A = 0.25 x 490 - 10 = 112.5, which loses to selling A: a forced retransmute of A is below its sell
        const dear = retransmuteBookValue(A, RESULT, { goldRate: 10_000 });
        expect(dear.sell).toBe(1000);
        expect(dear.retransmute).toBeCloseTo(112.5, 6);
        expect(dear.retransmute).toBeLessThan(dear.sell);
        expect(dear.value).toBeCloseTo(1000, 6);
        expect(dear.partial).toBe(false);

        const cheap = retransmuteBookValue(B, RESULT, { goldRate: 10_000 });
        expect(cheap.sell).toBe(100);
        expect(cheap.retransmute).toBeCloseTo(490, 6);
        expect(cheap.retransmute).toBeGreaterThan(cheap.sell);
        expect(cheap.value).toBeCloseTo(490, 6);
    });

    test('a book that drops itself is solved as a continuation', () => {
        engine.itemDetails[C] = book([row(C, 0.5), row(D, 0.5)]);
        engine.itemDetails[D] = {};
        engine.terms = { [C]: terms() };
        engine.sells = { [C]: 30, [D]: 200 };

        // rest = 0.5 x 200 = 100, self = 0.5: T = (0.5 x 100 - 10) / (1 - 0.5 x 0.5) = 40 / 0.75
        const figure = retransmuteBookValue(C, RESULT, { goldRate: 10_000 });
        expect(figure.retransmute).toBeCloseTo(40 / 0.75, 6);
        expect(figure.value).toBeCloseTo(40 / 0.75, 6);
    });

    test('a forced retransmute is one attempt with a returned copy at its value, not a continuation', () => {
        engine.itemDetails[C] = book([row(C, 0.5), row(D, 0.5)]);
        engine.itemDetails[D] = {};
        engine.terms = { [C]: terms() };
        // Selling the copy (100) pays more than retransmuting it (53.33), so the copy comes back at 100:
        // 0.5 x (0.5 x 100 + 0.5 x 200) - 10 = 65. The continuation formula would say 53.33
        engine.sells = { [C]: 100, [D]: 200 };
        const loses = retransmuteBookValue(C, RESULT, { goldRate: 10_000 });
        expect(loses.retransmute).toBeCloseTo(65, 6);
        expect(loses.value).toBeCloseTo(100, 6);

        // Where retransmuting the copy does pay (sell 30), it is worth 53.33 and so is the single attempt
        clearRetransmuteCaches();
        engine.sells = { [C]: 30, [D]: 200 };
        const pays = retransmuteBookValue(C, RESULT, { goldRate: 10_000 });
        expect(pays.retransmute).toBeCloseTo(40 / 0.75, 6);
        expect(pays.value).toBeCloseTo(40 / 0.75, 6);
    });

    test('a chain with a book that has no real sell order is a lower bound, never counted as worth something', () => {
        engine.itemDetails[E] = book([row(F, 0.5), row(D, 0.5)]);
        engine.itemDetails[F] = book([row(D, 1)]);
        engine.itemDetails[D] = {};
        engine.terms = { [E]: terms(), [F]: terms() };
        engine.sells = { [E]: 10, [D]: 200 };

        // F has no order: it is left out of the sum (0), so T = 0.5 x (0.5 x 200) - 10 = 40, and flagged partial
        const figure = retransmuteBookValue(E, RESULT, { goldRate: 10_000 });
        expect(figure.retransmute).toBeCloseTo(40, 6);
        expect(figure.partial).toBe(true);
        expect(figure.partialItems).toEqual([F]);
    });

    test('a book at a negative figure keeps it: retransmuting it costs more than it returns', () => {
        engine.itemDetails[C] = book([row(D, 0.01)]);
        engine.itemDetails[D] = {};
        engine.terms = { [C]: terms() };
        engine.sells = { [C]: 30, [D]: 200 };

        // T = 0.5 x 0.01 x 200 - 10 = -9
        expect(retransmuteBookValue(C, RESULT, { goldRate: 10_000 }).retransmute).toBeCloseTo(-9, 6);
    });
});

describe('no figure, said as null', () => {
    test('no gold rate, no table, no real sell order, unpriceable terms', () => {
        engine.itemDetails[C] = book([row(D, 0.5)]);
        engine.itemDetails[D] = {};
        engine.terms = { [C]: terms() };
        engine.sells = { [C]: 30, [D]: 200 };

        expect(retransmuteBookValue(C, RESULT, { goldRate: 0 })).toBeNull();
        expect(retransmuteBookValue(C, RESULT, {})).toBeNull();
        expect(retransmuteBookValue(D, RESULT, { goldRate: 10_000 })).toBeNull();
        engine.sells[C] = undefined;
        clearRetransmuteCaches();
        expect(retransmuteBookValue(C, RESULT, { goldRate: 10_000 })).toBeNull();
        engine.sells[C] = 30;
        engine.terms = {};
        clearRetransmuteCaches();
        expect(retransmuteBookValue(C, RESULT, { goldRate: 10_000 })).toBeNull();
    });

    test('a cycle that returns more than it costs has no figure, never a huge one', () => {
        engine.itemDetails[A] = book([row(B, 1, 4)], 1);
        engine.itemDetails[B] = book([row(A, 1, 4)], 1);
        engine.terms = { [A]: terms({ successRate: 1 }), [B]: terms({ successRate: 1 }) };
        engine.sells = { [A]: 100, [B]: 100 };

        expect(retransmuteBookValue(A, RESULT, { goldRate: 10_000 })).toBeNull();
    });
});

describe("the gold rate is the caller's, and the cache is keyed on it", () => {
    test('the setting is never read: a different rate gives a different figure', () => {
        engine.itemDetails[C] = book([row(D, 1)]);
        engine.itemDetails[D] = {};
        engine.terms = { [C]: terms() };
        engine.sells = { [C]: 30, [D]: 200 };

        // The setting says 10,000, the callers say 10,000 and 30,000: an attempt costs 10 and 30
        const low = retransmuteBookValue(C, RESULT, { goldRate: 10_000 });
        const high = retransmuteBookValue(C, RESULT, { goldRate: 30_000 });
        expect(low.retransmute).toBeCloseTo(0.5 * 200 - 10, 6);
        expect(high.retransmute).toBeCloseTo(0.5 * 200 - 30, 6);
        // And the first is not served again under the second's rate, nor the second under the first's
        expect(retransmuteBookValue(C, RESULT, { goldRate: 10_000 }).retransmute).toBeCloseTo(90, 6);
    });

    test('the same inputs are worked out once; a new pricing signature works them out again', () => {
        engine.itemDetails[C] = book([row(D, 1)]);
        engine.itemDetails[D] = {};
        engine.terms = { [C]: terms() };
        engine.sells = { [C]: 30, [D]: 200 };

        retransmuteBookValue(C, RESULT, { goldRate: 10_000 });
        retransmuteBookValue(C, RESULT, { goldRate: 10_000 });
        expect(engine.termsCalls).toHaveLength(1);

        engine.signature = 'b';
        engine.sells[D] = 400;
        expect(retransmuteBookValue(C, RESULT, { goldRate: 10_000 }).retransmute).toBeCloseTo(0.5 * 400 - 10, 6);
    });

    test("the book is asked for under the run's own catalyst and tea", () => {
        engine.itemDetails[C] = book([row(D, 1)]);
        engine.itemDetails[D] = {};
        engine.terms = { [C]: terms() };
        engine.sells = { [C]: 30, [D]: 200 };

        retransmuteBookValue(
            C,
            { winningCatalystHrid: '/items/prime_catalyst', winningTeaUsed: true },
            { goldRate: 1 }
        );
        expect(engine.termsCalls[0]).toEqual([C, { catalystHrid: '/items/prime_catalyst', usesTea: true }]);
    });
});

describe('prices are read the way the Lookup reads them', () => {
    test('a custom or vendor price is no order: the book is left out, never counted as worth something', () => {
        engine.itemDetails[E] = book([row(F, 0.5), row(D, 0.5)]);
        engine.itemDetails[F] = {};
        engine.itemDetails[D] = {};
        engine.terms = { [E]: terms() };
        engine.sells = { [E]: 10, [F]: 5000, [D]: 200 };

        // F has a price, but a custom one: the Lookup calls it unpriced, so here it adds nothing and says so
        engine.sources[F] = 'custom';
        const figure = retransmuteBookValue(E, RESULT, { goldRate: 10_000 });
        expect(figure.retransmute).toBeCloseTo(0.5 * (0.5 * 200) - 10, 6);
        expect(figure.partial).toBe(true);
        expect(figure.partialItems).toEqual([F]);

        // The book itself on a vendor figure has no real sell order: no figure
        clearRetransmuteCaches();
        engine.sources = { [E]: 'vendor' };
        expect(retransmuteBookValue(E, RESULT, { goldRate: 10_000 })).toBeNull();
    });
});

describe('a book of another action run', () => {
    test('a decompose or coinify run catalyst is replaced by the transmutation one', () => {
        engine.itemDetails[C] = book([row(D, 1)]);
        engine.itemDetails[D] = {};
        engine.terms = { [C]: terms() };
        engine.sells = { [C]: 30, [D]: 200, '/items/catalyst_of_transmutation': 500 };

        const decomposeRun = { winningCatalystHrid: '/items/catalyst_of_decomposition', winningTeaUsed: false };
        expect(retransmuteBookValue(C, decomposeRun, { goldRate: 10_000 })).not.toBeNull();
        expect(engine.termsCalls.at(-1)).toEqual([
            C,
            { catalystHrid: '/items/catalyst_of_transmutation', usesTea: false },
        ]);
        // A stand-in catalyst with only a custom or vendor price is no real ask: no terms, no figure
        clearRetransmuteCaches();
        engine.sources['/items/catalyst_of_transmutation'] = 'custom';
        expect(retransmuteBookValue(C, decomposeRun, { goldRate: 10_000 })).toBeNull();
        delete engine.sources['/items/catalyst_of_transmutation'];
        delete engine.sells['/items/catalyst_of_transmutation'];
        clearRetransmuteCaches();
        expect(retransmuteBookValue(C, decomposeRun, { goldRate: 10_000 })).toBeNull();
        // A prime catalyst, which fits every action, is kept
        clearRetransmuteCaches();
        retransmuteBookValue(C, { winningCatalystHrid: '/items/prime_catalyst' }, { goldRate: 10_000 });
        expect(engine.termsCalls.at(-1)[1].catalystHrid).toBe('/items/prime_catalyst');
    });
});

describe('terms follow the character within the minute', () => {
    test('a gear or buff change is not served the old terms', () => {
        engine.itemDetails[C] = book([row(D, 1)]);
        engine.itemDetails[D] = {};
        engine.terms = { [C]: terms() };
        engine.sells = { [C]: 30, [D]: 200 };

        retransmuteBookValue(C, { ...RESULT, efficiency: 0.1, actionsPerHour: 1000 }, { goldRate: 10_000 });
        retransmuteBookValue(C, { ...RESULT, efficiency: 0.1, actionsPerHour: 1000 }, { goldRate: 10_000 });
        expect(engine.termsCalls).toHaveLength(1);
        // Gear that moves efficiency, then speed, then anything that bumps the buff state: each asks again
        retransmuteBookValue(C, { ...RESULT, efficiency: 0.2, actionsPerHour: 1000 }, { goldRate: 10_000 });
        expect(engine.termsCalls).toHaveLength(2);
        retransmuteBookValue(C, { ...RESULT, efficiency: 0.2, actionsPerHour: 1200 }, { goldRate: 10_000 });
        expect(engine.termsCalls).toHaveLength(3);
        engine.buffVersion = 1;
        retransmuteBookValue(C, { ...RESULT, efficiency: 0.2, actionsPerHour: 1200 }, { goldRate: 10_000 });
        expect(engine.termsCalls).toHaveLength(4);
    });
});

describe('one set of terms for every source of a setup', () => {
    /** A run with the calculator's efficiency parts, on an item of a level the character is `surplus` levels above */
    const runAt = (surplus, over = {}, actionTime = 10) => {
        const parts = {
            levelEfficiency: surplus,
            houseEfficiency: 12,
            equipmentEfficiency: 5,
            teaEfficiency: 0,
            communityEfficiency: 14,
            achievementEfficiency: 0,
            personalEfficiency: 0,
            guildEfficiency: 0,
            effectiveLevel: 100,
            actionLevelBonus: 0,
            ...over,
        };
        const efficiency = (surplus + 31) / 100;
        return {
            ...RESULT,
            efficiency,
            actionsPerHour: (3600 / actionTime) * (1 + efficiency),
            actionTime,
            efficiencyBreakdown: parts,
        };
    };
    const setUp = () => {
        engine.itemDetails[C] = book([row(D, 1)]);
        engine.itemDetails[D] = {};
        engine.terms = { [C]: terms() };
        engine.sells = { [C]: 30, [D]: 200 };
    };

    test('sources of different levels share a book, with the figure each gets on its own', () => {
        setUp();
        const alone = [5, 40, 90].map((surplus) => {
            clearRetransmuteCaches();
            return retransmuteBookValue(C, runAt(surplus), { goldRate: 10_000 });
        });
        clearRetransmuteCaches();
        engine.termsCalls = [];
        const shared = [5, 40, 90].map((surplus) => retransmuteBookValue(C, runAt(surplus), { goldRate: 10_000 }));
        expect(shared).toEqual(alone);
        expect(engine.termsCalls).toHaveLength(1);
    });

    test.each([
        ['gear', { equipmentEfficiency: 6 }],
        ['a tea', { teaEfficiency: 3 }],
        ['the house', { houseEfficiency: 13.5 }],
        ['the community buff', { communityEfficiency: 15 }],
        ['an achievement', { achievementEfficiency: 2 }],
        ['a scroll', { personalEfficiency: 14 }],
        ['a guild shrine', { guildEfficiency: 1 }],
        ['a level tea', { effectiveLevel: 108 }],
        ['an action level bonus', { actionLevelBonus: 5 }],
    ])('%s changing its part asks again', (_what, over) => {
        setUp();
        retransmuteBookValue(C, runAt(5), { goldRate: 10_000 });
        retransmuteBookValue(C, runAt(5, over), { goldRate: 10_000 });
        expect(engine.termsCalls).toHaveLength(2);
    });

    test('a faster action asks again', () => {
        setUp();
        retransmuteBookValue(C, runAt(5), { goldRate: 10_000 });
        retransmuteBookValue(C, runAt(5, {}, 9), { goldRate: 10_000 });
        expect(engine.termsCalls).toHaveLength(2);
    });
});

describe('the terms are warmed in slices', () => {
    /** A chain of three books, each dropping the next, ending on a plain item */
    const chain = () => {
        engine.itemDetails[A] = book([row(B, 1)]);
        engine.itemDetails[B] = book([row(C, 1)]);
        engine.itemDetails[C] = book([row(D, 1)]);
        engine.itemDetails[D] = {};
        engine.terms = { [A]: terms(), [B]: terms(), [C]: terms() };
        engine.sells = { [A]: 10, [B]: 10, [C]: 10, [D]: 200 };
    };

    test('it yields between books, and the figure that follows needs no further terms', async () => {
        chain();
        let yields = 0;
        const done = await warmBookTerms([A], RESULT, {
            goldRate: 10_000,
            sliceMs: 0,
            yieldFn: async () => {
                yields += 1;
            },
        });
        expect(done).toBe(true);
        expect(yields).toBeGreaterThanOrEqual(3);
        const asked = engine.termsCalls.length;
        expect(asked).toBe(3);
        expect(retransmuteBookValue(A, RESULT, { goldRate: 10_000 })).not.toBeNull();
        expect(engine.termsCalls).toHaveLength(asked);
    });

    test('a lookup that was superseded stops asking', async () => {
        chain();
        let current = true;
        const done = await warmBookTerms([A], RESULT, {
            goldRate: 10_000,
            sliceMs: 0,
            isCurrent: () => current,
            yieldFn: async () => {
                current = false;
            },
        });
        expect(done).toBe(false);
        expect(engine.termsCalls).toHaveLength(1);
    });

    test('after the warm-up a cachedOnly read finds the book, and still asks the calculator for nothing', async () => {
        chain();
        await warmBookTerms([A], RESULT, { goldRate: 10_000, yieldFn: async () => {} });
        const asked = engine.termsCalls.length;
        const figure = retransmuteBookValue(A, RESULT, { goldRate: 10_000, cachedOnly: true });
        expect(figure).not.toBeNull();
        expect(figure.retransmute).toBeCloseTo(retransmuteBookValue(A, RESULT, { goldRate: 10_000 }).retransmute, 9);
        expect(engine.termsCalls).toHaveLength(asked);
    });

    test('cachedOnly never solves: it answers only what was worked out', async () => {
        chain();
        expect(retransmuteBookValue(A, RESULT, { goldRate: 10_000, cachedOnly: true })).toBeNull();
        expect(engine.termsCalls).toHaveLength(0);
        const solved = retransmuteBookValue(A, RESULT, { goldRate: 10_000 });
        expect(retransmuteBookValue(A, RESULT, { goldRate: 10_000, cachedOnly: true })).toEqual(solved);
    });
});
