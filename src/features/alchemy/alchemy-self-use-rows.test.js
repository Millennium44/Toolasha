import { describe, test, expect } from 'vitest';
import { valueRowAsMaterials } from './alchemy-self-use-rows.js';

/** A price table as a buy-side reader: absent means no price */
const prices = (table) => (hrid) => table[hrid] ?? null;

describe('valueRowAsMaterials', () => {
    // The reconciliation: when every ask equals what selling realizes after tax, keeping the outputs is worth the
    // same as the seller's figure, so the two readings of one run cannot drift apart. The seller's figure is the
    // calculator's own arithmetic: outputs x success - (gross input - self-return credit + coin), less the
    // catalyst and tea, over the action rate.
    test('a transmute with a self-return reconciles with the seller figure when asks equal sale values', () => {
        const aph = 200;
        const success = 0.5;
        const askA = 384; // 400 less 4% tax
        const expectedOutputs = 0.4 * 2 * askA;
        const netMaterial = 100 - 100 * 0.1 * success * 1;
        const perAction = expectedOutputs * success - (netMaterial + 10);
        const market = perAction * aph - 400 - 200;
        const row = {
            itemHrid: '/items/orb',
            profitPerHour: market,
            profitData: {
                actionType: 'transmute',
                itemHrid: '/items/orb',
                requirementCosts: [
                    { itemHrid: '/items/orb', count: 1, price: 100 },
                    { itemHrid: '/items/coin', count: 10, price: 1, costPerAction: 10 },
                ],
                successRate: success,
                actionsPerHour: aph,
                catalystCostPerHour: 400,
                totalTeaCostPerHour: 200,
                dropRevenues: [],
            },
        };
        const details = {
            alchemyDetail: {
                transmuteDropTable: [
                    { itemHrid: '/items/orb', dropRate: 0.1, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/a', dropRate: 0.4, minCount: 1, maxCount: 3 },
                ],
            },
        };

        const kept = valueRowAsMaterials(row, {
            actionType: 'transmute',
            details,
            priceOf: prices({ '/items/a': askA }),
        });
        expect(kept.profitPerHour).toBeCloseTo(market, 6);
        expect(kept.marketProfitPerHour).toBe(market);
        expect(kept.selfUse).toBe(true);
        expect(kept.profitData.profitPerAction).toBeCloseTo(market / aph, 6);
        expect(kept.profitData.unpricedOutputs).toEqual([]);
        // The row it was made from is untouched
        expect(row.profitData.selfUseOutputs).toBeUndefined();
    });

    test('a decompose pays coins at face value and leaves an output with only a bid unpriced', () => {
        const row = {
            itemHrid: '/items/pouch',
            profitPerHour: 1,
            profitData: {
                actionType: 'decompose',
                requirementCosts: [{ itemHrid: '/items/pouch', count: 1, price: 50 }],
                successRate: 1,
                actionsPerHour: 100,
                catalystCostPerHour: 0,
                totalTeaCostPerHour: 0,
                dropRevenues: [],
            },
        };
        const details = {
            alchemyDetail: {
                decomposeItems: [
                    { itemHrid: '/items/coin', count: 70 },
                    { itemHrid: '/items/bid_only', count: 1 },
                ],
            },
        };
        const kept = valueRowAsMaterials(row, { actionType: 'decompose', details, priceOf: prices({}) });
        // 70 coins against the 50 paid: 20 an action, 2,000 an hour
        expect(kept.profitPerHour).toBeCloseTo(2000, 6);
        expect(kept.profitData.unpricedOutputs).toEqual(['/items/bid_only']);
        expect(kept.profitData.dropRevenues.map((drop) => drop.itemHrid)).toEqual(['/items/coin']);
    });

    test('no actions an hour, or no input price, cannot be valued', () => {
        const details = { alchemyDetail: { decomposeItems: [{ itemHrid: '/items/x', count: 1 }] } };
        const data = (actionsPerHour, price) => ({
            profitData: {
                requirementCosts: [{ itemHrid: '/items/h', count: 1, price }],
                successRate: 1,
                actionsPerHour,
                dropRevenues: [],
            },
        });
        const options = { actionType: 'decompose', details, priceOf: prices({ '/items/x': 5 }) };
        expect(valueRowAsMaterials(data(0, 10), options)).toBeNull();
        expect(valueRowAsMaterials({ profitData: { requirementCosts: [] } }, options)).toBeNull();
        expect(valueRowAsMaterials(data(100, 10), { ...options, details: null })).toBeNull();
        expect(valueRowAsMaterials(data(100, 10), options)).not.toBeNull();
    });
});
