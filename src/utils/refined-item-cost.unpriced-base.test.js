/**
 * A refined weapon's base is tradable, so a base with no listing is a missing price, not a free item. The
 * refinement materials alone must not beat a real quote, nor be reported as the whole cost.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const REFINED = '/items/chaotic_flail_refined';
const BASE = '/items/chaotic_flail';
const SHARD = '/items/sinister_refinement_shard';

const world = vi.hoisted(() => ({ prices: {} }));

vi.mock('../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (key, fallback) => fallback },
}));

vi.mock('./market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => world.prices[hrid] ?? null,
    getItemPriceInfo: (hrid, { enhancementLevel = 0 } = {}) => ({
        price: enhancementLevel === 0 ? (world.prices[hrid] ?? null) : null,
        source: 'book',
        estimated: false,
    }),
    getPricingMode: () => 'ask',
}));

vi.mock('./profit-helpers.js', () => ({
    resolveItemPrice: (hrid) => ({ price: world.prices[hrid] ?? 0, missing: !(world.prices[hrid] > 0) }),
}));

vi.mock('./material-calculator.js', () => ({ calculateArtisanBonus: () => 0 }));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getItemDetails: () => null,
        getInitClientData: () => ({
            itemDetailMap: {
                [REFINED]: { name: 'Chaotic Flail ★', isTradable: true },
                [BASE]: { name: 'Chaotic Flail', isTradable: true },
                [SHARD]: { name: 'Sinister Refinement Shard', isTradable: true },
            },
            actionDetailMap: {
                '/actions/cheesesmithing/chaotic_flail_refined': {
                    type: '/action_types/cheesesmithing',
                    outputItems: [{ itemHrid: REFINED, count: 1 }],
                    upgradeItemHrid: BASE,
                    inputItems: [{ itemHrid: SHARD, count: 300 }],
                },
            },
        }),
    },
}));

const { priceInputWithRefinementFallback, resolveRefinedItemCost } = await import('./refined-item-cost.js');

beforeEach(() => {
    world.prices = { [SHARD]: 100_000 };
});

describe('a refined item whose tradable base has no price', () => {
    const quoteAt = (level) => (level === 0 ? 900e6 : null);

    test('a real quote stands against the materials alone', () => {
        expect(resolveRefinedItemCost(REFINED, { quoteAt })).toMatchObject({ itemCost: 900e6, source: 'market' });
    });

    test('with the base priced, the cheaper whole craft still wins', () => {
        world.prices[BASE] = 500e6;
        expect(resolveRefinedItemCost(REFINED, { quoteAt })).toMatchObject({ itemCost: 530e6, source: 'craft' });
    });

    test('a consumed input is unpriced, never the materials with the base counted as free', () => {
        expect(priceInputWithRefinementFallback(REFINED, 0)).toEqual({ price: 0, basis: null, unpriced: true });
    });

    test('an Iron Cow vendor figure does not stand in for it either', () => {
        const priced = priceInputWithRefinementFallback(REFINED, 5_000, { marketSource: 'vendor' });
        expect(priced).toEqual({ price: 0, basis: null, unpriced: true });
    });

    test('a consumed input with the base priced costs the whole craft', () => {
        world.prices[BASE] = 500e6;
        expect(priceInputWithRefinementFallback(REFINED, 0)).toEqual({
            price: 530e6,
            basis: 'refinement craft cost',
            unpriced: false,
        });
    });
});
