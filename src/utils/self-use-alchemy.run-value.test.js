/**
 * The shared output valuation behind alchemySourceUnitCost and alchemyRunValue: per-output
 * lines, the what-if "ignore" flag, and that a held item's run figure equals the "Instead of
 * selling" helpers' per-action net.
 */

import { describe, test, expect, vi } from 'vitest';

vi.mock('../core/data-manager.js', () => ({
    default: { getCurrentCharacterGameMode: () => 'standard' },
}));
vi.mock('../core/config.js', () => ({
    default: { getSettingValue: (key, fallback) => fallback },
}));
vi.mock('./market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
    getPricingMode: () => 'ask',
}));
vi.mock('../features/settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: () => null,
}));

const { alchemySourceUnitCost, alchemyRunValue, selfUseDecompose, selfUseTransmuteHeld, outputPricing } =
    await import('./self-use-alchemy.js');
const { calculatePriceAfterTax } = await import('./profit-helpers.js');

/** A transmute whose table lists the same output twice, the target, a self-return and an unpriced item */
const BOOK = {
    name: 'Book',
    alchemyDetail: {
        transmuteDropTable: [
            { itemHrid: '/items/target', minCount: 1, maxCount: 1, dropRate: 0.2 },
            { itemHrid: '/items/extra', minCount: 1, maxCount: 1, dropRate: 0.3 },
            { itemHrid: '/items/extra', minCount: 2, maxCount: 2, dropRate: 0.1 },
            { itemHrid: '/items/book', minCount: 1, maxCount: 1, dropRate: 0.2 },
            { itemHrid: '/items/nobook', minCount: 1, maxCount: 1, dropRate: 0.2 },
        ],
    },
};

const GEAR = {
    name: 'Gear',
    alchemyDetail: {
        decomposeItems: [
            { itemHrid: '/items/leather', count: 10 },
            { itemHrid: '/items/essence', count: 3 },
        ],
    },
};

function result({ itemHrid, actionsPerHour = 100, successRate = 0.5, bulk = 1, coin = 50, bonus = [] }) {
    return {
        itemHrid,
        actionsPerHour,
        successRate,
        requirementCosts: [
            { itemHrid, count: bulk },
            { itemHrid: '/items/coin', count: coin, costPerAction: coin },
        ],
        catalystCostPerHour: 1000,
        totalTeaCostPerHour: 500,
        dropRevenues: bonus,
    };
}

const ASK = { '/items/extra': 200, '/items/leather': 20, '/items/essence': 100, '/items/alchemy_essence': 300 };
const BID = { '/items/extra': 180, '/items/leather': 18, '/items/essence': 90, '/items/alchemy_essence': 280 };
const priceOf = (hrid) => ASK[hrid] ?? null;
const sellOf = (hrid) => (BID[hrid] === undefined ? null : calculatePriceAfterTax(BID[hrid]));

describe('per-output lines', () => {
    test('lists every output with its role, a duplicate row twice, and the unpriced one as null', () => {
        const cost = alchemySourceUnitCost(result({ itemHrid: '/items/book' }), BOOK, {
            actionType: 'transmute',
            targetHrid: '/items/target',
            inputPrice: 1000,
            priceOf,
            sellOf,
            isWanted: () => false,
        });
        const roles = cost.lines.map((line) => `${line.itemHrid}:${line.role}`);
        expect(roles).toEqual([
            '/items/target:target',
            '/items/extra:output',
            '/items/extra:output',
            '/items/book:self',
            '/items/nobook:output',
        ]);
        const extras = cost.lines.filter((line) => line.itemHrid === '/items/extra');
        expect(extras[0].units).toBeCloseTo(0.15, 9);
        expect(extras[1].units).toBeCloseTo(0.1, 9);
        expect(extras[0].unit).toBeCloseTo(calculatePriceAfterTax(180), 9);
        expect(cost.lines.find((line) => line.itemHrid === '/items/nobook').value).toBeNull();
        expect(cost.unpriced).toEqual(['/items/nobook']);
        // The credit is the sum of the priced lines that are not the target
        const credit = cost.lines
            .filter((line) => line.role !== 'target' && line.value !== null)
            .reduce((sum, line) => sum + line.value, 0);
        expect(credit).toBeCloseTo(cost.creditPerAction, 9);
    });

    test('an ignored output is a flagged zero, never unpriced', () => {
        const opts = {
            actionType: 'transmute',
            targetHrid: '/items/target',
            inputPrice: 1000,
            priceOf,
            sellOf,
            isWanted: () => false,
        };
        const sold = alchemySourceUnitCost(result({ itemHrid: '/items/book' }), BOOK, opts);
        const ignored = alchemySourceUnitCost(result({ itemHrid: '/items/book' }), BOOK, {
            ...opts,
            isIgnored: (hrid) => hrid === '/items/extra' || hrid === '/items/nobook',
        });
        expect(ignored.ignored.sort()).toEqual(['/items/extra', '/items/nobook']);
        expect(ignored.unpriced).toEqual([]);
        expect(ignored.partlyUnpriced).toBe(false);
        const extraCredit = 0.25 * calculatePriceAfterTax(180);
        expect(ignored.creditPerAction).toBeCloseTo(sold.creditPerAction - extraCredit, 6);
        expect(ignored.lines.filter((line) => line.ignored)).toHaveLength(3);
    });

    test('a kept output is valued at the untaxed buy side', () => {
        const kept = alchemySourceUnitCost(result({ itemHrid: '/items/book' }), BOOK, {
            actionType: 'transmute',
            targetHrid: '/items/target',
            inputPrice: 1000,
            priceOf,
            sellOf,
            isWanted: (hrid) => hrid === '/items/extra',
        });
        const line = kept.lines.find((l) => l.itemHrid === '/items/extra');
        expect(line.kept).toBe(true);
        expect(line.unit).toBe(200);
        expect(kept.kept).toEqual(['/items/extra']);
    });

    test('outputPricing leaves callers without isIgnored unchanged', () => {
        const pricing = outputPricing('/items/extra', { priceOf, sellOf, isWanted: () => false });
        expect(pricing.ignored).toBeUndefined();
        expect(pricing.priceOf('/items/extra')).toBeCloseTo(calculatePriceAfterTax(180), 9);
    });
});

describe('alchemyRunValue', () => {
    test('a held decompose matches selfUseDecompose per action', () => {
        const bonus = [{ itemHrid: '/items/alchemy_essence', isEssence: true, dropsPerHour: 2 }];
        const run = result({ itemHrid: '/items/gear', bulk: 1, bonus });
        const sellValue = calculatePriceAfterTax(500);
        const opts = { priceOf, sellOf, isWanted: (hrid) => hrid === '/items/leather' };
        const ours = alchemyRunValue(run, GEAR, { ...opts, actionType: 'decompose', inputPrice: sellValue });
        const theirs = selfUseDecompose(run, GEAR, { ...opts, ownUseCost: sellValue });
        expect(ours.netPerAction).toBeCloseTo(theirs.netPerAction, 6);
        expect(ours.netPerHour).toBeCloseTo(theirs.netPerHour, 6);
    });

    test('a held transmute matches selfUseTransmuteHeld per action, self-return at the input', () => {
        const run = result({ itemHrid: '/items/book', bulk: 2 });
        const opts = { priceOf, sellOf, isWanted: () => false };
        const ours = alchemyRunValue(run, BOOK, {
            ...opts,
            actionType: 'transmute',
            inputPrice: calculatePriceAfterTax(1000),
        });
        const theirs = selfUseTransmuteHeld(run, BOOK, { ...opts, sellPrice: 1000 });
        // The helper has no target, so the target itself is an output here: price it the same way
        expect(ours.lines.some((line) => line.role === 'target')).toBe(false);
        expect(ours.netPerAction).toBeCloseTo(theirs.netPerAction, 6);
        expect(ours.bulk).toBe(2);
    });

    test('nothing to run on: no rate or no price gives null', () => {
        expect(
            alchemyRunValue(result({ itemHrid: '/items/gear', actionsPerHour: 0 }), GEAR, {
                actionType: 'decompose',
                inputPrice: 1,
                priceOf,
            })
        ).toBeNull();
        expect(
            alchemyRunValue(result({ itemHrid: '/items/gear' }), GEAR, {
                actionType: 'decompose',
                inputPrice: null,
                priceOf,
            })
        ).toBeNull();
    });
});
