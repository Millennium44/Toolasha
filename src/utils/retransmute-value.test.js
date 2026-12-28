/**
 * The retransmute figure: books valued as max(sell, retransmute), found by iteration over the drop tables, and the
 * first attempt's gain added to the plain figure.
 *
 * Fixtures use the game's field names (`alchemyDetail.transmuteDropTable` rows of `itemHrid`, `dropRate`, `minCount`,
 * `maxCount`; `transmuteSuccessRate`). The 8-book group is the real ability-book family: each book drops all eight at
 * 0.125, success 0.5. Per-attempt terms are the calculator's, supplied by a stub.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const engine = vi.hoisted(() => ({
    itemDetails: {},
    /** hrid -> sell price before tax; absent = no order */
    sells: {},
    estimated: new Set(),
    settings: {},
    signature: 'a',
    taxKeep: 1,
    /** hrid -> terms the calculator would give; absent = null */
    terms: {},
    termsCalls: [],
}));

vi.mock('../core/config.js', () => ({ default: { getSetting: (key) => engine.settings[key] ?? null } }));
vi.mock('../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => engine.itemDetails[hrid] ?? null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: engine.settings.alchemyLevel ?? 100 }],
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
        source: engine.sells[hrid] == null ? null : 'book',
        estimated: engine.estimated.has(hrid),
    }),
}));
vi.mock('./profit-helpers.js', () => ({ calculatePriceAfterTax: (price) => price * engine.taxKeep }));
vi.mock('./decompose-chain-value.js', () => ({ pricingSignature: () => engine.signature }));

const {
    retransmuteValue,
    retransmuteClockPlan,
    retransmutePlanSells,
    clearRetransmuteCaches,
    describeRetransmutePolicy,
    RETRANSMUTE_SETTING,
    MAX_NODES,
    MAX_RATE_ROUNDS,
} = await import('./retransmute-value.js');

const GOLD_RATE = 'actionPanel_craftingPlanGoldPerHour';
const BOOKS = [
    'revive',
    'insanity',
    'invincible',
    'speed_aura',
    'guardian_aura',
    'fierce_aura',
    'critical_aura',
].concat('mystic_aura');
const hridOf = (name) => `/items/${name}`;
const row = (name, dropRate = 0.125, count = 1) => ({
    itemHrid: hridOf(name),
    dropRate,
    minCount: count,
    maxCount: count,
});

/** The closed 8-book family: every book's table is the same eight rows */
function eightBooks() {
    for (const name of BOOKS) {
        engine.itemDetails[hridOf(name)] = {
            alchemyDetail: { transmuteSuccessRate: 0.5, transmuteDropTable: BOOKS.map((book) => row(book)) },
        };
        engine.terms[hridOf(name)] = terms();
    }
}
/** Per-attempt terms: 1000 attempts an hour, no catalyst or coin cost, success 0.5 */
function terms(over = {}) {
    return {
        successRate: 0.5,
        actionsPerHour: 1000,
        catalystCostPerAttempt: 0,
        coinCost: 0,
        bulkMultiplier: 1,
        ...over,
    };
}
/** A plain result for the root, as the calculator returns it */
function plainFor(name, over = {}) {
    return {
        actionType: 'transmute',
        itemHrid: hridOf(name),
        enhancementLevel: 0,
        requirementCosts: [{ itemHrid: hridOf(name), count: 1, price: 20 }],
        successRate: 0.5,
        actionsPerHour: 1000,
        netProfitPerAttempt: 5,
        profitPerHour: 5000,
        winningCatalystHrid: null,
        winningTeaUsed: false,
        ...over,
    };
}
/** Sell prices where only insanity is worth more than a retransmute */
function priceBooks() {
    engine.sells = Object.fromEntries(BOOKS.map((name) => [hridOf(name), 20]));
    engine.sells[hridOf('revive')] = 10;
    engine.sells[hridOf('insanity')] = 1000;
}
const named = (result, name) => result.policy.find((entry) => entry.itemHrid === hridOf(name));

beforeEach(() => {
    engine.itemDetails = {};
    engine.sells = {};
    engine.estimated = new Set();
    engine.settings = { [GOLD_RATE]: 10_000 };
    engine.signature = 'a';
    engine.taxKeep = 1;
    engine.terms = {};
    engine.termsCalls = [];
    clearRetransmuteCaches();
});

describe('the closed 8-book group', () => {
    test('keeps the cheap books for retransmuting and sells insanity, by hand', () => {
        eightBooks();
        priceBooks();
        // Time costs 10,000 gold/hr over 1000 attempts/hr = 10 per attempt. Seven books retransmute at x, with
        // insanity sold at 1000: x = (0.5 * (6x + 1000) / 8 - 10) / (1 - 0.5 / 8) -> 0.5625x = 52.5
        const x = 52.5 / 0.5625;

        const result = retransmuteValue(plainFor('invincible'));

        expect(result.status).toBe('ok');
        expect(result.converged).toBe(true);
        expect(named(result, 'insanity').action).toBe('sell');
        for (const name of BOOKS.filter((book) => book !== 'insanity')) {
            expect(named(result, name).action).toBe('retransmute');
            expect(named(result, name).retransmuteValue).toBeCloseTo(x, 6);
        }
        // Gain per attempt: success 0.5 x 0.125 x (revive lifts x - 10; the other five books and the root's own
        // self-return lift x - 20, the self-return against the buy price of 20)
        const lifts = x - 10 + 6 * (x - 20);
        const perHour = 5000 + 0.5 * 0.125 * lifts * 1000;
        expect(result.adjustedPerHour).toBeCloseTo(perHour, 4);
        expect(result.plainPerHour).toBe(5000);
        expect(result.differs).toBe(true);
        expect(result.partial).toBe(false);
    });

    test('the iteration matches a brute-force fixed point of V = max(sell, retransmute)', () => {
        eightBooks();
        priceBooks();
        const sells = BOOKS.map((name) => engine.sells[hridOf(name)]);
        const step = (current) =>
            current.map((_, i) => {
                const others = current.reduce((sum, v, k) => (k === i ? sum : sum + v), 0);
                return Math.max(sells[i], (0.5 * (others / 8) - 10) / (1 - 0.0625));
            });
        let values = [...sells];
        for (let round = 0; round < 500; round += 1) values = step(values);

        const result = retransmuteValue(plainFor('invincible'));

        BOOKS.forEach((name, i) => {
            const entry = named(result, name);
            const value = entry.action === 'retransmute' ? entry.retransmuteValue : entry.sellValue;
            expect(value).toBeCloseTo(values[i], 6);
        });
    });

    test('market tax is charged once, on the sell side only', () => {
        eightBooks();
        priceBooks();
        engine.taxKeep = 0.5;

        const result = retransmuteValue(plainFor('invincible'));

        expect(named(result, 'insanity').sellValue).toBe(500);
        expect(named(result, 'revive').sellValue).toBe(5);
    });

    test('a book whose sell price beats every transmute is sold', () => {
        eightBooks();
        priceBooks();
        engine.sells[hridOf('mystic_aura')] = 5000;

        const result = retransmuteValue(plainFor('invincible'));

        expect(named(result, 'mystic_aura').action).toBe('sell');
        expect(named(result, 'insanity').action).toBe('sell');
    });

    test('where retransmuting never pays the figure is the plain one and nothing differs', () => {
        eightBooks();
        for (const name of BOOKS) engine.sells[hridOf(name)] = 1000;

        const result = retransmuteValue(plainFor('invincible'));

        expect(result.status).toBe('ok');
        expect(result.adjustedPerHour).toBe(5000);
        expect(result.differs).toBe(false);
        expect(result.policy.every((entry) => entry.action === 'sell')).toBe(true);
    });

    test('a self-return worth less than the buy price it is credited at adds nothing', () => {
        eightBooks();
        priceBooks();
        // Everything retransmutes to x = 93.3; a buy price above that leaves the plain credit standing
        const result = retransmuteValue(plainFor('invincible', { requirementCosts: [{ count: 1, price: 500 }] }));

        const x = 52.5 / 0.5625;
        const withoutSelf = 0.5 * 0.125 * (x - 10 + 5 * (x - 20)) * 1000;
        expect(result.adjustedPerHour).toBeCloseTo(5000 + withoutSelf, 4);
    });

    test('a bulk multiplier shares an attempt cost between the copies it consumes', () => {
        engine.itemDetails[hridOf('root')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('keep', 1)] },
        };
        engine.itemDetails[hridOf('keep')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('gem', 1)] },
        };
        engine.sells = { [hridOf('keep')]: 10, [hridOf('gem')]: 100 };
        // 100 attempts/hr at 1000 gold/hr is 10 an attempt; catalyst 5 and coin 5 make it 20 for ten copies
        engine.settings[GOLD_RATE] = 1000;
        engine.terms[hridOf('keep')] = terms({
            successRate: 1,
            actionsPerHour: 100,
            catalystCostPerAttempt: 5,
            coinCost: 5,
            bulkMultiplier: 10,
        });

        const result = retransmuteValue(
            plainFor('root', { successRate: 1, requirementCosts: [{ count: 1, price: 1 }], actionsPerHour: 100 })
        );

        expect(named(result, 'keep').retransmuteValue).toBeCloseTo(98, 9);
        expect(named(result, 'keep').action).toBe('retransmute');
    });
});

describe('what the plan sells', () => {
    const sold = (result) => Object.fromEntries(result.sells.map((entry) => [entry.itemHrid, entry.unitsPerHour]));

    test('retransmuted books go round until they come out as a sold one, and the extra time is counted', () => {
        eightBooks();
        priceBooks();
        const result = retransmuteValue(plainFor('invincible'));
        // 500 successes an hour, 62.5 of each book. The seven retransmuted ones (437.5) are run again, 0.4375 of a
        // retransmuted copy coming back from each attempt: 437.5 / 0.5625 = 777.78 attempts, 0.0625 insanity from each
        expect(Object.keys(sold(result))).toEqual([hridOf('insanity')]);
        expect(sold(result)[hridOf('insanity')]).toBeCloseTo(62.5 + 777.777778 * 0.0625, 4);
        expect(result.extraHours).toBeCloseTo(0.777778, 5);
    });

    test('says which catalyst the extra attempts use up, and how much', () => {
        eightBooks();
        priceBooks();
        for (const name of BOOKS) {
            Object.assign(engine.terms[hridOf(name)], {
                catalystHrid: '/items/prime_catalyst',
                catalystUnitsPerAttempt: 0.5,
            });
        }
        const result = retransmuteValue(plainFor('invincible'));
        expect(result.extraCatalysts).toHaveLength(1);
        expect(result.extraCatalysts[0].itemHrid).toBe('/items/prime_catalyst');
        expect(result.extraCatalysts[0].units).toBeCloseTo(777.777778 * 0.5, 4);
    });

    test('a returned input that is credited as input is not sold, and an unretransmuted output is', () => {
        eightBooks();
        priceBooks();
        engine.terms = Object.fromEntries(BOOKS.map((name) => [hridOf(name), terms({ coinCost: 1e6 })]));
        const result = retransmuteValue(plainFor('revive'));
        expect(result.differs).toBe(false);
        expect(sold(result)[hridOf('revive')]).toBeUndefined();
        expect(sold(result)[hridOf('speed_aura')]).toBeCloseTo(62.5, 6);
        expect(result.extraHours).toBe(0);
    });

    test('bulk copies share an attempt, and counts above one multiply what comes out', () => {
        engine.itemDetails[hridOf('root')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('mid', 1, 10)] },
        };
        engine.itemDetails[hridOf('mid')] = {
            alchemyDetail: { transmuteSuccessRate: 0.5, transmuteDropTable: [row('end', 0.5, 4)] },
        };
        engine.itemDetails[hridOf('end')] = { alchemyDetail: null };
        engine.sells = { [hridOf('mid')]: 1, [hridOf('end')]: 1000 };
        engine.terms[hridOf('mid')] = terms({ bulkMultiplier: 5, actionsPerHour: 200 });
        const result = retransmuteValue(plainFor('root', { successRate: 1, actionsPerHour: 100 }));
        // 1000 mid an hour: 200 attempts of 5 (one hour), each copy giving 0.5 x 0.5 x 4 = 1 end
        expect(sold(result)).toEqual({ [hridOf('end')]: 1000 });
        expect(result.extraHours).toBeCloseTo(1, 9);
    });
});

describe('books and tables that are not in the closed group', () => {
    test('an unpriced book is dropped from the sums and the result is partial, never zero', () => {
        eightBooks();
        priceBooks();
        delete engine.sells[hridOf('mystic_aura')];

        const result = retransmuteValue(plainFor('invincible'));

        expect(result.partial).toBe(true);
        expect(result.partialItems).toEqual([hridOf('mystic_aura')]);
        expect(named(result, 'mystic_aura').action).toBe('unpriced');
        // Six books and the root's own copy retransmute; with one eighth of the table gone each is worth less
        const full = retransmuteValue(plainFor('invincible'));
        engine.sells[hridOf('mystic_aura')] = 20;
        clearRetransmuteCaches();
        const priced = retransmuteValue(plainFor('invincible'));
        expect(full.adjustedPerHour).toBeLessThan(priced.adjustedPerHour);
        expect(full.adjustedPerHour).toBeGreaterThan(5000);
    });

    test('a root output the plain figure counts at an estimate is flagged estimated, not a lower bound', () => {
        eightBooks();
        priceBooks();
        engine.estimated.add(hridOf('mystic_aura'));

        const result = retransmuteValue(plainFor('invincible', { estimatedOutputs: [hridOf('mystic_aura')] }));

        expect(result.status).toBe('ok');
        expect(result.estimated).toBe(true);
        expect(result.estimatedItems).toEqual([hridOf('mystic_aura')]);
        expect(result.partial).toBe(false);
        expect(describeRetransmutePolicy(result)).toContain('estimated price for mystic_aura');
        expect(describeRetransmutePolicy(result)).not.toContain('lower bound');

        // A book the plain figure does not count either is a real gap, and stays a lower bound
        clearRetransmuteCaches();
        const gap = retransmuteValue(plainFor('invincible'));
        expect(gap.estimated).toBe(false);
        expect(gap.partial).toBe(true);
    });

    test('an estimated price is not an order, so that book is left out', () => {
        eightBooks();
        priceBooks();
        engine.estimated.add(hridOf('speed_aura'));

        const result = retransmuteValue(plainFor('invincible'));

        expect(named(result, 'speed_aura').action).toBe('unpriced');
        expect(result.partial).toBe(true);
    });

    test('every output unpriced gives no figure', () => {
        eightBooks();

        const result = retransmuteValue(plainFor('invincible'));

        expect(result.status).toBe('noFigure');
    });

    test('an item with no transmute table, or success 0, has no figure', () => {
        engine.itemDetails[hridOf('plain')] = { alchemyDetail: {} };
        engine.itemDetails[hridOf('dead')] = {
            alchemyDetail: { transmuteSuccessRate: 0, transmuteDropTable: [row('plain', 1)] },
        };
        engine.sells[hridOf('plain')] = 50;

        expect(retransmuteValue(plainFor('plain')).status).toBe('noFigure');
        expect(retransmuteValue(plainFor('dead')).status).toBe('noFigure');
        expect(retransmuteValue(null).status).toBe('noFigure');
    });

    test('an enhanced input is refused', () => {
        eightBooks();
        priceBooks();

        expect(retransmuteValue(plainFor('invincible', { enhancementLevel: 3 })).status).toBe('noFigure');
    });

    test('a book with a table whose terms cannot be priced stays at its sell value and marks the result partial', () => {
        eightBooks();
        priceBooks();
        delete engine.terms[hridOf('revive')];

        const result = retransmuteValue(plainFor('invincible'));

        expect(named(result, 'revive').action).toBe('sell');
        expect(result.partialItems).toContain(hridOf('revive'));
    });

    test('an output with its own different table, and a nested one, are valued through it', () => {
        engine.itemDetails[hridOf('root')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('mid', 1)] },
        };
        engine.itemDetails[hridOf('mid')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('deep', 0.5), row('dust', 0.5, 2)] },
        };
        engine.itemDetails[hridOf('deep')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('gem', 1)] },
        };
        engine.sells = { [hridOf('mid')]: 1, [hridOf('deep')]: 5, [hridOf('dust')]: 3, [hridOf('gem')]: 100 };
        engine.settings[GOLD_RATE] = 100;
        engine.terms[hridOf('mid')] = terms({ successRate: 1, actionsPerHour: 100 });
        engine.terms[hridOf('deep')] = terms({ successRate: 1, actionsPerHour: 100 });

        const result = retransmuteValue(plainFor('root', { successRate: 1, actionsPerHour: 100 }));

        // deep: 100 - 1 = 99; mid: 0.5 * 99 + 0.5 * 2 * 3 - 1 = 51.5
        expect(named(result, 'deep').retransmuteValue).toBeCloseTo(99, 9);
        expect(named(result, 'mid').retransmuteValue).toBeCloseTo(51.5, 9);
        expect(named(result, 'gem').action).toBe('sell');
        expect(result.partial).toBe(false);
    });

    test('hitting the node cap marks the result partial and says so', () => {
        eightBooks();
        priceBooks();

        const result = retransmuteValue(plainFor('invincible'), {}, { maxNodes: 3 });

        expect(result.nodeCapHit).toBe(true);
        expect(result.partial).toBe(true);
        expect(result.policy).toHaveLength(3);
        expect(MAX_NODES).toBe(200);
    });
});

describe('divergence, tea and the gain arithmetic', () => {
    test('a two-book cycle that returns more than it costs has no figure, never a huge one', () => {
        engine.itemDetails[hridOf('root')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('a', 1)] },
        };
        // Each book yields two of the other: every round doubles the value
        engine.itemDetails[hridOf('a')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('b', 1, 2)] },
        };
        engine.itemDetails[hridOf('b')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('a', 1, 2)] },
        };
        engine.sells = { [hridOf('a')]: 10, [hridOf('b')]: 10 };
        // An attempt costs 1, and returns two books worth 10 each: positive margin, no fixed point
        engine.settings[GOLD_RATE] = 1000;
        engine.terms[hridOf('a')] = terms({ successRate: 1 });
        engine.terms[hridOf('b')] = terms({ successRate: 1 });

        const result = retransmuteValue(plainFor('root', { successRate: 1 }));

        expect(result.status).toBe('noFigure');
        expect(result.reason).toBe('did not settle');
    });

    test('drinks are paid on every extra attempt', () => {
        engine.itemDetails[hridOf('root')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('keep', 1)] },
        };
        engine.itemDetails[hridOf('keep')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('gem', 1)] },
        };
        engine.sells = { [hridOf('keep')]: 10, [hridOf('gem')]: 100 };
        engine.settings[GOLD_RATE] = 1000;
        // 10 for the time of an attempt at 100 an hour, and 5 of tea: 100 - 15
        engine.terms[hridOf('keep')] = terms({ successRate: 1, actionsPerHour: 100, teaCostPerAttempt: 5 });

        const result = retransmuteValue(plainFor('root', { successRate: 1, actionsPerHour: 100 }));

        expect(named(result, 'keep').retransmuteValue).toBeCloseTo(85, 9);
    });

    test('the gain counts the root bulk and an output count above one, by hand', () => {
        engine.itemDetails[hridOf('root')] = {
            alchemyDetail: {
                transmuteSuccessRate: 0.8,
                transmuteDropTable: [{ itemHrid: hridOf('keep'), dropRate: 0.5, minCount: 1, maxCount: 3 }],
            },
        };
        engine.itemDetails[hridOf('keep')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('gem', 1)] },
        };
        engine.sells = { [hridOf('keep')]: 10, [hridOf('gem')]: 100 };
        engine.settings[GOLD_RATE] = 1000;
        engine.terms[hridOf('keep')] = terms({ successRate: 1, actionsPerHour: 100 });
        // keep retransmutes at 100 - 10 = 90, a lift of 80 over its sale. Per attempt: 0.8 success x 3 copies in
        // x (0.5 x average count 2 x 80) = 192; at 100 attempts an hour that is 19,200 over the plain figure
        const plain = plainFor('root', {
            successRate: 0.8,
            actionsPerHour: 100,
            profitPerHour: 1000,
            requirementCosts: [{ itemHrid: hridOf('root'), count: 3, price: 5 }],
        });

        const result = retransmuteValue(plain);

        expect(result.adjustedPerHour).toBeCloseTo(1000 + 19_200, 6);
    });
});

describe('gold rate and cache', () => {
    test('a gold rate of 0 gives the note, not a figure', () => {
        eightBooks();
        priceBooks();
        engine.settings[GOLD_RATE] = 0;

        expect(retransmuteValue(plainFor('invincible'))).toEqual({ status: 'noGoldRate' });
    });

    test('a change of gold rate, pricing signature or custom price changes the result', () => {
        eightBooks();
        priceBooks();
        const base = retransmuteValue(plainFor('invincible')).adjustedPerHour;

        engine.settings[GOLD_RATE] = 20_000;
        const slower = retransmuteValue(plainFor('invincible')).adjustedPerHour;
        expect(slower).not.toBe(base);

        engine.settings[GOLD_RATE] = 10_000;
        expect(retransmuteValue(plainFor('invincible')).adjustedPerHour).toBe(base);

        // A pricing mode or custom price moves the signature; the prices behind it move with it
        engine.signature = 'b';
        engine.sells[hridOf('insanity')] = 10;
        const afterSignature = retransmuteValue(plainFor('invincible')).adjustedPerHour;
        expect(afterSignature).not.toBe(base);
    });

    test('the same inputs are worked out once, and a different setup or alchemy level is not served from it', () => {
        eightBooks();
        priceBooks();
        retransmuteValue(plainFor('invincible'));
        const calls = engine.termsCalls.length;
        retransmuteValue(plainFor('invincible'));
        expect(engine.termsCalls.length).toBe(calls);

        retransmuteValue(
            plainFor('invincible', { winningCatalystHrid: '/items/prime_catalyst', winningTeaUsed: true })
        );
        expect(engine.termsCalls.length).toBeGreaterThan(calls);
        const afterSetup = engine.termsCalls.length;

        engine.settings.alchemyLevel = 120;
        retransmuteValue(plainFor('invincible'));
        expect(engine.termsCalls.length).toBeGreaterThan(afterSetup);
    });

    test('the plain result is asked for under its own setup: live, what-if, or the winning combo', () => {
        eightBooks();
        priceBooks();

        retransmuteValue(plainFor('invincible'), { useLiveSetup: true });
        expect(engine.termsCalls.at(-1)[1]).toEqual({ useLiveSetup: true, catalystChoice: null });
        clearRetransmuteCaches();
        retransmuteValue(plainFor('invincible'), { useLiveSetup: true, catalystChoice: 'prime' });
        expect(engine.termsCalls.at(-1)[1]).toEqual({ useLiveSetup: true, catalystChoice: 'prime' });
        clearRetransmuteCaches();
        retransmuteValue(
            plainFor('invincible', { winningCatalystHrid: '/items/prime_catalyst', winningTeaUsed: true })
        );
        expect(engine.termsCalls.at(-1)[1]).toEqual({ catalystHrid: '/items/prime_catalyst', usesTea: true });
    });

    test('a plain result with another catalyst or drinks is not served the old setup terms', () => {
        eightBooks();
        priceBooks();
        const live = { useLiveSetup: true };
        retransmuteValue(plainFor('invincible', { catalystCost: { itemHrid: '/items/prime_catalyst' } }), live);
        const calls = engine.termsCalls.length;

        // Same live setup, same root figures: only the slotted catalyst changed
        retransmuteValue(plainFor('invincible', { catalystCost: { itemHrid: null } }), live);
        expect(engine.termsCalls.length).toBeGreaterThan(calls);
        const afterCatalyst = engine.termsCalls.length;

        retransmuteValue(
            plainFor('invincible', { catalystCost: { itemHrid: null }, consumableCosts: [{ itemHrid: '/items/tea' }] }),
            live
        );
        expect(engine.termsCalls.length).toBeGreaterThan(afterCatalyst);
    });

    test('the setting id is the one the schema declares', () => {
        expect(RETRANSMUTE_SETTING).toBe('alchemy_retransmute');
    });
});

describe("a caller's gold rate", () => {
    beforeEach(() => {
        eightBooks();
        priceBooks();
    });

    test('is charged instead of the setting, and said', () => {
        const bySetting = retransmuteValue(plainFor('invincible'));
        const named = retransmuteValue(plainFor('invincible'), {}, { goldRate: 5000 });
        expect(named.goldRate).toBe(5000);
        engine.settings[GOLD_RATE] = 5000;
        clearRetransmuteCaches();
        expect(named.adjustedPerHour).toBe(retransmuteValue(plainFor('invincible')).adjustedPerHour);
        expect(named.adjustedPerHour).not.toBe(bySetting.adjustedPerHour);
    });

    test('stands where the setting is 0', () => {
        engine.settings[GOLD_RATE] = 0;
        expect(retransmuteValue(plainFor('invincible'), {}, { goldRate: 5000 }).status).toBe('ok');
        expect(retransmuteValue(plainFor('invincible'), {}, { goldRate: null }).status).toBe('noGoldRate');
        expect(retransmuteValue(plainFor('invincible'), {}, {}).status).toBe('noGoldRate');
    });

    test.each([0, -1, NaN, Infinity])('%s named is no gold rate, never the setting', (goldRate) => {
        expect(retransmuteValue(plainFor('invincible'), {}, { goldRate })).toEqual({ status: 'noGoldRate' });
    });

    test('no context says nothing of one', () => {
        expect(retransmuteValue(plainFor('invincible'))).not.toHaveProperty('actionContextApplied');
    });
});

describe('the extra attempts of each book', () => {
    test('are actions, not copies, and add up to the extra time', () => {
        engine.itemDetails[hridOf('root')] = {
            alchemyDetail: { transmuteSuccessRate: 1, transmuteDropTable: [row('mid', 1, 10)] },
        };
        engine.itemDetails[hridOf('mid')] = {
            alchemyDetail: { transmuteSuccessRate: 0.5, transmuteDropTable: [row('end', 0.5, 4)] },
        };
        engine.itemDetails[hridOf('end')] = { alchemyDetail: null };
        engine.sells = { [hridOf('mid')]: 1, [hridOf('end')]: 1000 };
        engine.terms[hridOf('mid')] = terms({ bulkMultiplier: 5, actionsPerHour: 200 });
        const result = retransmuteValue(plainFor('root', { successRate: 1, actionsPerHour: 100 }));
        expect(result.extraAttempts).toEqual([{ itemHrid: hridOf('mid'), attemptsPerHour: 200, successRate: 0.5 }]);
        expect(result.extraHours).toBeCloseTo(200 / 200, 9);
    });

    test('are none when nothing is retransmuted', () => {
        eightBooks();
        priceBooks();
        engine.terms = Object.fromEntries(BOOKS.map((name) => [hridOf(name), terms({ coinCost: 1e6 })]));
        expect(retransmuteValue(plainFor('revive')).extraAttempts).toEqual([]);
    });
});

describe('what the whole plan sells per clock hour', () => {
    const plan = {
        status: 'ok',
        extraHours: 1,
        sells: [
            { itemHrid: hridOf('insanity'), unitsPerHour: 100, sellValue: 50 },
            { itemHrid: hridOf('revive'), unitsPerHour: 10, sellValue: null },
        ],
    };
    const plain = {
        dropRevenues: [
            { itemHrid: hridOf('revive'), dropsPerHour: 4, revenuePerHour: 28 },
            { itemHrid: hridOf('essence'), dropsPerHour: 6, revenuePerHour: 60, isEssence: true },
            { itemHrid: hridOf('insanity'), dropsPerHour: 20, revenuePerHour: 400, isRare: true },
        ],
    };

    test('adds the finds, prices an estimate and divides by the longer time', () => {
        const byItem = Object.fromEntries(retransmutePlanSells(plain, plan).map((sale) => [sale.itemHrid, sale]));
        expect(byItem[hridOf('insanity')]).toMatchObject({ unitsPerHour: 60, revenuePerHour: 5400 });
        expect(byItem[hridOf('revive')]).toMatchObject({ unitsPerHour: 5, revenuePerHour: 70 });
        expect(byItem[hridOf('essence')]).toMatchObject({ unitsPerHour: 3, revenuePerHour: 60 });
    });

    test('is null without a plan', () => {
        expect(retransmutePlanSells(plain, null)).toBeNull();
        expect(retransmutePlanSells(plain, { status: 'noGoldRate' })).toBeNull();
    });
});

describe('the plan and the figure for an hour of the clock', () => {
    const G = 3_300_000;
    /**
     * A root of 1000 attempts an hour that always succeeds, with outputs that each go through one more attempt into a
     * payout nothing transmutes. `gain` is what that attempt adds to selling the output, its time left out.
     * @param {Array<{name: string, rate: number, gain: number, sell?: number}>} outputs
     * @param {number} perHour - The plain figure
     */
    function rootOf(outputs, perHour) {
        engine.itemDetails[hridOf('root')] = {
            alchemyDetail: {
                transmuteSuccessRate: 1,
                transmuteDropTable: outputs.map(({ name, rate }) => row(name, rate)),
            },
        };
        for (const { name, gain, sell = 1000 } of outputs) {
            engine.sells[hridOf(name)] = sell;
            engine.sells[hridOf(`${name}_payout`)] = 2 * (sell + gain);
            engine.itemDetails[hridOf(name)] = {
                alchemyDetail: { transmuteSuccessRate: 0.5, transmuteDropTable: [row(`${name}_payout`, 1)] },
            };
            engine.itemDetails[hridOf(`${name}_payout`)] = { alchemyDetail: null };
            engine.terms[hridOf(name)] = terms();
        }
        engine.settings[GOLD_RATE] = G;
        return plainFor('root', { successRate: 1, profitPerHour: perHour });
    }
    /** An hour of the clock for a figure per hour of first attempts */
    const onTheClock = (result) =>
        (result.adjustedPerHour + result.goldRate * result.extraHours) / (1 + result.extraHours);
    const again = (result) =>
        result.policy.filter((entry) => entry.action === 'retransmute').map((entry) => entry.itemHrid);

    // Read off a market character on 2026-12-28 at a gold rate of 3.3M an hour. `gain` is what gives the figure shown
    // then; the extra hours are what its figure per hour of the clock implies
    test.each([
        { item: 'shield bash', plain: 13.0e6, shown: 15.7e6, clock: 12.7e6, hours: 0.319 },
        { item: 'catalyst of decomposition', plain: 8.8e6, shown: 13.7e6, clock: 8.4e6, hours: 1.04 },
    ])('$item: the gold-rate plan loses to a plain transmute by the clock, so none is shown', (real) => {
        const { plain, shown, clock, hours } = real;
        const gain = (shown - plain) / (1000 * hours) + G / 1000;
        // Above one copy an attempt for the second case: a stack of two, half the time
        const data = rootOf([{ name: 'mid', rate: hours > 1 ? hours / 2 : hours, gain }], plain);
        if (hours > 1) {
            const [drop] = engine.itemDetails[hridOf('root')].alchemyDetail.transmuteDropTable;
            Object.assign(drop, { minCount: 1, maxCount: 3 });
        }

        // What the exported figure means is as it was: an hour of first attempts, at the gold rate
        const first = retransmuteValue(data);
        expect(first.adjustedPerHour).toBeCloseTo(shown, 0);
        expect(first.extraHours).toBeCloseTo(hours, 6);
        expect(first.goldRate).toBe(G);
        expect(first.differs).toBe(true);
        expect(onTheClock(first) / 1e6).toBeCloseTo(clock / 1e6, 1);
        expect(onTheClock(first)).toBeLessThan(plain);

        const plan = retransmuteClockPlan(data);
        expect(plan.differs).toBe(false);
        expect(plan.clockPerHour).toBe(plain);
        expect(plan.clockPerAction).toBeCloseTo(plain / 1000, 6);
        expect(again(plan)).toEqual([]);
        // Asking for it leaves the other figure alone
        expect(retransmuteValue(data)).toBe(first);
        expect(first).not.toHaveProperty('clockPerHour');
    });

    test('only what beats the plan itself goes back in, in rounds that never lower the figure', () => {
        const data = rootOf(
            [
                { name: 'a', rate: 0.3, gain: 20_000 },
                { name: 'b', rate: 0.5, gain: 5_000 },
                { name: 'c', rate: 0.2, gain: 11_000 },
            ],
            10_000_000
        );
        // At the gold rate all three go: (10 + 6 + 2.5 + 2.2) / 2 = 10.35M by the clock
        expect(again(retransmuteValue(data))).toHaveLength(3);
        expect(onTheClock(retransmuteValue(data))).toBeCloseTo(10_350_000, 0);
        // At the plain 10M, c still goes: (10 + 6 + 2.2) / 1.5 = 12.13M. At 12.13M it does not: 16 / 1.3
        const plan = retransmuteClockPlan(data);
        expect(again(plan)).toEqual([hridOf('a')]);
        expect(plan.clockPerHour).toBeCloseTo(16_000_000 / 1.3, 0);
        expect(plan.differs).toBe(true);
        expect(plan.clockPerAction).toBeCloseTo(16_000_000 / 1300, 4);
        // The time is charged at what the plan earns, and every field is of that one plan
        expect(plan.goldRate).toBeCloseTo(plan.clockPerHour, 0);
        expect(plan.playerGoldRate).toBe(G);
        expect(onTheClock(plan)).toBeCloseTo(plan.clockPerHour, 3);
        expect(plan.extraHours).toBeCloseTo(0.3, 9);
        expect(plan.sells.map((sale) => sale.itemHrid).sort()).toEqual(['a_payout', 'b', 'c'].map(hridOf).sort());
    });

    test('a gold rate above what the transmute earns stays the charge', () => {
        // An hour elsewhere pays 3.3M: b's attempt adds 2,000 and is not worth 3,300 of time, though it beats the 1M here
        const data = rootOf(
            [
                { name: 'a', rate: 0.5, gain: 5_000 },
                { name: 'b', rate: 0.5, gain: 2_000 },
            ],
            1_000_000
        );
        const plan = retransmuteClockPlan(data);
        expect(again(plan)).toEqual([hridOf('a')]);
        expect(plan.goldRate).toBe(G);
        expect(plan.clockPerHour).toBeCloseTo(3_500_000 / 1.5, 0);
    });

    test('a losing transmute can be lifted, and nothing to retransmute leaves it at its plain loss', () => {
        const data = rootOf([{ name: 'a', rate: 0.5, gain: 5_000 }], -2_000_000);
        expect(retransmuteClockPlan(data).clockPerHour).toBeCloseTo(500_000 / 1.5, 0);
        clearRetransmuteCaches();
        const none = rootOf([{ name: 'a', rate: 0.5, gain: -500 }], -2_000_000);
        const plan = retransmuteClockPlan(none);
        expect(plan).toMatchObject({ status: 'ok', differs: false, clockPerHour: -2_000_000, extraHours: 0 });
    });

    test('no gold rate, no table and an all-unpriced table answer as retransmuteValue does', () => {
        const data = rootOf([{ name: 'a', rate: 0.5, gain: 5_000 }], 1_000_000);
        expect(retransmuteClockPlan(data, {}, { goldRate: 0 })).toEqual({ status: 'noGoldRate' });
        engine.settings[GOLD_RATE] = 0;
        expect(retransmuteClockPlan(data)).toEqual({ status: 'noGoldRate' });
        engine.settings[GOLD_RATE] = G;
        expect(retransmuteClockPlan({ ...data, enhancementLevel: 3 }).status).toBe('noFigure');
        expect(retransmuteClockPlan(null).status).toBe('noFigure');
        engine.sells = {};
        engine.signature = 'unpriced';
        expect(retransmuteClockPlan(data).status).toBe('noFigure');
    });

    test('an unpriced output is left out and flagged, never counted as 0', () => {
        const data = rootOf(
            [
                { name: 'a', rate: 0.3, gain: 20_000 },
                { name: 'b', rate: 0.5, gain: 50_000 },
            ],
            10_000_000
        );
        delete engine.sells[hridOf('b')];
        const plan = retransmuteClockPlan(data);
        expect(plan.partial).toBe(true);
        expect(plan.partialItems).toContain(hridOf('b'));
        expect(plan.clockPerHour).toBeCloseTo(16_000_000 / 1.3, 0);
    });

    test('is worked out once for the same inputs, and again after a change of rate or prices', () => {
        const data = rootOf([{ name: 'a', rate: 0.3, gain: 20_000 }], 10_000_000);
        const plan = retransmuteClockPlan(data);
        expect(retransmuteClockPlan(data)).toBe(plan);
        // A gold rate above what the plan earns moves the choice: 20,000 an attempt no longer covers its time
        expect(retransmuteClockPlan(data, {}, { goldRate: 25_000_000 }).differs).toBe(false);
        engine.signature = 'b';
        engine.sells[hridOf('a_payout')] *= 2;
        expect(retransmuteClockPlan(data).clockPerHour).toBeGreaterThan(plan.clockPerHour);
    });

    test('says on hover what the time was charged at', () => {
        const own = retransmuteClockPlan(rootOf([{ name: 'a', rate: 0.3, gain: 20_000 }], 10_000_000));
        expect(describeRetransmutePolicy(own)).toContain(
            'what this transmute itself earns, more than your gold rate (12,307,692/hr)'
        );
        expect(describeRetransmutePolicy(own)).toContain('Per hour of the clock');
        // The figure per hour of first attempts never claims to be one
        const first = retransmuteValue(rootOf([{ name: 'a', rate: 0.3, gain: 20_000 }], 10_000_000));
        expect(describeRetransmutePolicy(first)).not.toContain('Per hour of the clock');
        clearRetransmuteCaches();
        const gold = retransmuteClockPlan(rootOf([{ name: 'a', rate: 0.5, gain: 5_000 }], 1_000_000));
        expect(describeRetransmutePolicy(gold)).toContain('charged at your gold rate (3,300,000/hr)');
    });

    test('against every plan there is: the best by the clock, on tables that loop and return themselves', () => {
        // A small fixed generator, so a failure is the same failure every time
        let seed = 20261228;
        const random = () => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return seed / 2147483648;
        };
        const names = ['root', 'x', 'y', 'z'];
        let lifted = 0;
        for (let round = 0; round < 150; round += 1) {
            clearRetransmuteCaches();
            for (const name of names) {
                engine.itemDetails[hridOf(name)] = {
                    alchemyDetail: {
                        transmuteSuccessRate: 0.5,
                        transmuteDropTable: names.map((drop) => ({ ...row(drop, 0.05 + random() * 0.2), maxCount: 3 })),
                    },
                };
                engine.sells[hridOf(name)] = Math.round(random() ** 3 * 100_000);
                engine.terms[hridOf(name)] = terms({
                    actionsPerHour: 500 + Math.round(random() * 1000),
                    coinCost: Math.round(random() * 2000),
                    successRate: 0.3 + random() * 0.3,
                    bulkMultiplier: 1 + Math.floor(random() * 3),
                });
            }
            const goldRate = Math.round(random() * 4_000_000) + 1;
            const buyPrice = engine.sells[hridOf('root')] + 500;
            const table = engine.itemDetails[hridOf('root')].alchemyDetail.transmuteDropTable;
            // What the calculator says: every output sold, a returned copy credited at the buy price
            const made = table.reduce(
                (sum, drop) =>
                    sum +
                    drop.dropRate * 2 * (drop.itemHrid === hridOf('root') ? buyPrice : engine.sells[drop.itemHrid]),
                0
            );
            const perHour = 800 * (0.5 * made - buyPrice);
            const data = plainFor('root', {
                actionsPerHour: 800,
                requirementCosts: [{ itemHrid: hridOf('root'), count: 1, price: buyPrice }],
                profitPerHour: perHour,
            });

            // Every choice of books to retransmute, and whether the first attempts' returned copies go with them
            let best = -Infinity;
            for (let mask = 0; mask < 32; mask += 1) {
                const goes = (hrid) => Boolean(mask & (1 << names.indexOf(hrid.split('/').pop())));
                const returnsGo = Boolean(mask & 16);
                if (returnsGo && !goes(hridOf('root'))) continue;
                let earned = perHour;
                let hours = 1;
                let moving = new Map();
                for (const drop of table) {
                    if (drop.itemHrid === hridOf('root') && !returnsGo) continue;
                    if (!goes(drop.itemHrid)) continue;
                    const units = 800 * 0.5 * drop.dropRate * 2;
                    const credited = drop.itemHrid === hridOf('root') ? buyPrice : engine.sells[drop.itemHrid];
                    moving.set(drop.itemHrid, units);
                    earned -= units * credited;
                }
                for (let pass = 0; pass < 400 && moving.size > 0; pass += 1) {
                    const next = new Map();
                    for (const [hrid, units] of moving) {
                        const { bulkMultiplier, actionsPerHour, coinCost, successRate } = engine.terms[hrid];
                        const attempts = units / bulkMultiplier;
                        hours += attempts / actionsPerHour;
                        earned -= attempts * coinCost;
                        for (const drop of engine.itemDetails[hrid].alchemyDetail.transmuteDropTable) {
                            const out = units * successRate * drop.dropRate * 2;
                            if (goes(drop.itemHrid)) next.set(drop.itemHrid, (next.get(drop.itemHrid) || 0) + out);
                            else earned += out * engine.sells[drop.itemHrid];
                        }
                    }
                    moving = next;
                }
                best = Math.max(best, earned / hours);
            }

            const plan = retransmuteClockPlan(data, {}, { goldRate });
            expect(plan.status).toBe('ok');
            expect(plan.clockPerHour).toBeGreaterThanOrEqual(perHour - 1e-6 * Math.abs(perHour) - 1e-3);
            expect(plan.clockPerHour).toBeLessThanOrEqual(best + Math.abs(best) * 1e-5 + 1);
            if (best >= goldRate) {
                expect(plan.clockPerHour).toBeCloseTo(best, -2 - Math.floor(Math.log10(Math.max(best, 1e6) / 1e6)));
                if (plan.differs) lifted += 1;
            }
        }
        expect(lifted).toBeGreaterThan(20);
    });

    test('settles in a few rounds, well inside the bound', () => {
        const data = rootOf(
            Array.from({ length: 12 }, (_, i) => ({ name: `s${i}`, rate: 0.08, gain: 10_000 * 1.12 ** i })),
            10_000_000
        );
        engine.termsCalls = [];
        const plan = retransmuteClockPlan(data);
        // The terms are read once whatever the rounds
        expect(engine.termsCalls).toHaveLength(12);
        const settled = retransmuteClockPlan(data, {}, { goldRate: plan.clockPerHour });
        expect(settled.clockPerHour).toBeCloseTo(plan.clockPerHour, 0);
        expect(MAX_RATE_ROUNDS).toBeGreaterThanOrEqual(12);
    });
});

test('a plan worked out on a forced sell side is never served for the player\u2019s own', () => {
    clearRetransmuteCaches();
    engine.settings[GOLD_RATE] = 1;
    engine.itemDetails = {};
    engine.terms = {};
    eightBooks();
    for (const name of BOOKS) engine.sells[hridOf(name)] = 10;
    engine.sells[hridOf('revive')] = 10_000;
    const own = retransmuteClockPlan(plainFor('insanity'));
    // The same plain figure with the books at other prices, as a forced sell side leaves them
    engine.sells[hridOf('revive')] = 5_000;
    const forced = retransmuteClockPlan(plainFor('insanity'), {}, { sellSide: 'bid' });
    expect(forced.clockPerHour).toBeLessThan(own.clockPerHour);
    expect(retransmuteClockPlan(plainFor('insanity'))).toBe(own);
});
