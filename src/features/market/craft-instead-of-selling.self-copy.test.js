/**
 * An item protected by a copy of itself, craftable and enhanceable: the craft routes buy that copy on the book,
 * with the base-item crafting setting on or off. The enhancement quote and the input pricing rule are the real ones.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ settings: {}, craftBase: false, prices: {} }));

const ORE = '/items/ore';
const SWORD = '/items/sword';
const BAR = '/items/bar';
const ACTION = '/actions/crafting/sword';

vi.mock('../../core/config.js', () => ({
    default: {
        getSettingValue: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSetting: (key) => game.settings[key],
        isFeatureEnabled: (key) => key === 'enhanceSim_baseItemCraftingCost' && game.craftBase,
    },
}));
vi.mock('../../core/data-manager.js', () => {
    const items = {
        [ORE]: { name: 'Ore', isTradable: true },
        [BAR]: { name: 'Bar', isTradable: true },
        [SWORD]: { name: 'Sword', isTradable: true, itemLevel: 10, enhancementCosts: [{ itemHrid: BAR, count: 1 }] },
    };
    return {
        default: {
            getInitClientData: () => ({ itemDetailMap: items }),
            getItemDetails: (hrid) => items[hrid] ?? null,
            getCurrentCharacterId: () => 7,
            getSkills: () => [{ skillHrid: '/skills/crafting', level: 60 }],
            getInventory: () =>
                [ORE, SWORD].map((itemHrid) => ({
                    itemHrid,
                    count: 3,
                    enhancementLevel: 0,
                    itemLocationHrid: '/item_locations/inventory',
                })),
        },
    };
});
vi.mock('../../utils/market-data.js', () => ({
    getPricingMode: () => 'ask',
    getItemPriceInfo: (hrid, { enhancementLevel = 0 } = {}) => {
        const price = game.prices[`${hrid}:${enhancementLevel}`];
        return price > 0 ? { price, source: 'book' } : { price: null, source: null };
    },
    getItemPrices: (hrid, level = 0) => {
        const price = game.prices[`${hrid}:${level}`];
        return price > 0 ? { ask: price, bid: price } : null;
    },
    getItemPrice: (hrid) => game.prices[`${hrid}:0`] ?? null,
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    resolveItemPrice: (hrid) => {
        const price = game.prices[`${hrid}:0`] ?? null;
        return { price, custom: false, missing: !price, estimated: false };
    },
    calculatePriceAfterTax: (price) => Math.floor(price * 0.98),
    outputTaxRate: () => 0.02,
}));
// Crafting a copy is far cheaper than buying one
vi.mock('../../utils/enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionCost: (hrid) => (hrid === SWORD ? 10 : 0),
    getProductionCostDetailed: (hrid) => ({ cost: hrid === SWORD ? 10 : 0, partial: false }),
}));
vi.mock('../enhancement/enhancement-params-source.js', () => ({ enhancementParamsFor: () => ({}) }));
vi.mock('../../utils/tester-shop.js', () => ({ testerShopEnabled: () => false, testerGearPrice: () => null }));
vi.mock('../../utils/ironcow-valuation.js', () => ({
    isIronCowCharacter: () => false,
    getIronCowValuationMode: () => 'market',
}));
vi.mock('./profit-calculator.js', () => ({
    default: {
        calculateProfit: async () => ({
            actionHrid: ACTION,
            totalItemsPerHour: 3600,
            outputAmount: 1,
            materialCostPerHour: 100 * 3600,
            revenuePerHour: 1000 * 3600,
            outputPrice: 1000,
            priceAfterTax: 980,
            profitPerHour: 880 * 3600,
            teaCosts: [],
            materialCosts: [{ itemHrid: ORE, amount: 1, askPrice: 100, totalCost: 100 }],
        }),
    },
}));
vi.mock('./alchemy-instead-of-buying.js', () => ({
    GOLD_RATE_SETTING: 'actionPanel_craftingPlanGoldPerHour',
    pricingSignature: () => 'pricing',
}));
vi.mock('../actions/production-arbitrage.js', () => ({
    productionRecipes: () => [
        {
            actionHrid: ACTION,
            itemHrid: SWORD,
            skill: { skillHrid: '/skills/crafting' },
            action: { inputItems: [{ itemHrid: ORE, count: 1 }] },
        },
    ],
}));
vi.mock('../actions/craft-enhance.js', () => ({
    craftEnhanceFingerprint: () => `fp:${game.craftBase}`,
    craftEnhancePriceStamp: () => '1',
    enhanceWithDrinks: (quote) => quote,
    enhancingDrinkCost: () => ({ costPerHour: 0, unpriced: [], drinks: [] }),
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getAutoDetectedParams: () => ({ enhancingLevel: 100, toolBonus: 0, speedBonus: 0, teas: {}, guzzlingBonus: 1 }),
}));

const { clearCraftSellCache, settleCraftDotRoutes, settleCraftRoutes, CRAFT_SELLING_SETTING } =
    await import('./craft-instead-of-selling.js');
const { quoteDirectEnhancement } = await import('../combat-sim/direct-enhancement-cost.js');
const dataManager = (await import('../../core/data-manager.js')).default;

beforeEach(() => {
    game.settings = { [CRAFT_SELLING_SETTING]: true, profitCalc_pricingMode: 'hybrid' };
    game.craftBase = false;
    game.prices = { [`${ORE}:0`]: 100, [`${SWORD}:0`]: 100_000, [`${SWORD}:7`]: 5_000_000, [`${BAR}:0`]: 2000 };
    clearCraftSellCache();
});

/** The enhancing cost of the held-copy route and of the craft-then-enhance route */
async function enhanceCosts(craftBase) {
    game.craftBase = craftBase;
    clearCraftSellCache();
    const held = (await settleCraftDotRoutes(SWORD)).routes.find((r) => r.kind === 'enhance' && r.level === 7);
    const crafted = (await settleCraftRoutes(ORE)).find((r) => r.level === 7);
    return { held: held.margin, crafted: crafted.enhanceCostPerProduct };
}

describe('an item protected by its own copy', () => {
    test('the fixture bites: the shared rule quotes the run cheaper on a crafted copy', () => {
        const quote = () => {
            const params = { enhancingLevel: 100, toolBonus: 0, speedBonus: 0, teas: {}, guzzlingBonus: 1 };
            return quoteDirectEnhancement(SWORD, 0, 7, dataManager.getInitClientData(), { params }).cost;
        };
        game.craftBase = false;
        const bought = quote();
        game.craftBase = true;
        expect(quote()).toBeLessThan(bought);
    });

    test('costs the same with the base-item crafting setting on or off: the book price', async () => {
        const off = await enhanceCosts(false);
        const on = await enhanceCosts(true);
        expect(on.held).toBeCloseTo(off.held, 6);
        expect(on.crafted).toBeCloseTo(off.crafted, 6);
    });

    test('its own copy with no book price is no protection, with the setting on as with it off', async () => {
        // Held on the book at no level but +7: nothing to buy a copy at
        delete game.prices[`${SWORD}:0`];
        const crafted = async (craftBase) => {
            game.craftBase = craftBase;
            clearCraftSellCache();
            return (await settleCraftRoutes(ORE)).find((r) => r.level === 7)?.enhanceCostPerProduct;
        };
        const off = await crafted(false);
        expect(off).toBeGreaterThan(0);
        expect(await crafted(true)).toBeCloseTo(off, 6);
    });
});
