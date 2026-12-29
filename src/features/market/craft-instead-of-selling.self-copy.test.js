/**
 * What the craft routes pay for protection: a copy of the item itself (craftable and enhanceable), the Mirror of
 * Protection or a listed protection item is bought on the book, whatever the shared rule would make of it. The enhancement quote and the input pricing rule are the real ones.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ settings: {}, craftBase: false, prices: {}, bids: {}, craftCosts: {}, sources: {} }));

const ORE = '/items/ore';
const SWORD = '/items/sword';
const BAR = '/items/bar';
const MIRROR = '/items/mirror_of_protection';
const CORE = '/items/core';
const CHARM = '/items/basic_attack_charm';
const TRAINEE = '/items/trainee_attack_charm';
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
        [MIRROR]: { name: 'Mirror of Protection', isTradable: true },
        [CORE]: { name: 'Core', isTradable: true },
        // As the game ships them: the trainee charm has no isTradable field and no listing
        [TRAINEE]: { name: 'Trainee Attack Charm' },
        [CHARM]: {
            name: 'Basic Attack Charm',
            isTradable: true,
            itemLevel: 1,
            enhancementCosts: [
                { itemHrid: TRAINEE, count: 2 },
                { itemHrid: '/items/coin', count: 54 },
            ],
        },
        [SWORD]: {
            name: 'Sword',
            isTradable: true,
            itemLevel: 10,
            enhancementCosts: [{ itemHrid: BAR, count: 1 }],
            protectionItemHrids: [CORE],
        },
    };
    return {
        default: {
            getInitClientData: () => ({ itemDetailMap: items }),
            getItemDetails: (hrid) => items[hrid] ?? null,
            getCurrentCharacterId: () => 7,
            getSkills: () => [{ skillHrid: '/skills/crafting', level: 60 }],
            getInventory: () =>
                [ORE, SWORD, CHARM].map((itemHrid) => ({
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
        return price > 0 ? { price, source: game.sources[hrid] ?? 'book' } : { price: null, source: null };
    },
    getItemPrices: (hrid, level = 0) => {
        const price = game.prices[`${hrid}:${level}`];
        // A key in `bids` splits the book; null is a book with no buyers
        const bid = `${hrid}:${level}` in game.bids ? game.bids[`${hrid}:${level}`] : price;
        return price > 0 ? { ask: price, bid } : null;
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
    // The real guard, on this fixture's craft costs
    getRealisticBaseItemPrice: (hrid, { quoteOf }) => {
        const quotes = quoteOf(hrid);
        return applyInflationGuard({ ...quotes, productionCost: game.craftCosts[hrid] ?? 0 });
    },
}));
vi.mock('../enhancement/enhancement-params-source.js', () => ({ enhancementParamsFor: () => ({}) }));
vi.mock('../../utils/tester-shop.js', () => ({ testerShopEnabled: () => false, testerGearPrice: () => null }));
vi.mock('../../utils/ironcow-valuation.js', () => ({
    isIronCowCharacter: () => false,
    getIronCowValuationMode: () => 'market',
}));
// The board: buy offers a little under the sale price, so every route here has real buyers
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid, level = 0) => {
            const price = game.prices[`${hrid}:${level}`];
            return price > 0 ? { ask: price, bid: Math.ceil(price * 0.9) } : null;
        },
        on: () => {},
        off: () => {},
    },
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
    sourceSupply: () => null,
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
const { applyInflationGuard } = await import('../../utils/enhancement-pricing.js');
const dataManager = (await import('../../core/data-manager.js')).default;

beforeEach(() => {
    game.settings = { [CRAFT_SELLING_SETTING]: true, profitCalc_pricingMode: 'hybrid' };
    game.craftBase = false;
    game.prices = { [`${ORE}:0`]: 100, [`${SWORD}:0`]: 100_000, [`${SWORD}:7`]: 5_000_000, [`${BAR}:0`]: 2000 };
    game.bids = {};
    game.craftCosts = {};
    game.sources = {};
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

describe('protection whose ask reads as inflated', () => {
    const sharedQuote = () => {
        const params = { enhancingLevel: 100, toolBonus: 0, speedBonus: 0, teas: {}, guzzlingBonus: 1 };
        return quoteDirectEnhancement(SWORD, 0, 7, dataManager.getInitClientData(), { params });
    };

    test.each([
        ['the mirror, at an ask over 1.3 times its bid', MIRROR, () => (game.bids[`${MIRROR}:0`] = 5_000)],
        ['a listed protection item, at an ask over 1.3 times its bid', CORE, () => (game.bids[`${CORE}:0`] = 5_000)],
        [
            'a listed protection item with no bid, at an ask over 1.3 times its craft cost',
            CORE,
            () => {
                game.bids[`${CORE}:0`] = null;
                game.craftCosts[CORE] = 5_000;
            },
        ],
    ])('is still bought at the ask: %s', async (_name, hrid, inflate) => {
        game.prices[`${hrid}:0`] = 50_000;
        const { held, crafted } = await enhanceCosts(false);
        const plain = sharedQuote();
        expect(plain.protectionItemHrid).toBe(hrid);
        expect(crafted).toBe(plain.cost);

        inflate();
        // The fixture bites: the shared rule prices the same run on the lower figure
        expect(sharedQuote().cost).toBeLessThan(plain.cost);
        const after = await enhanceCosts(false);
        expect(after.crafted).toBe(plain.cost);
        expect(after.held).toBe(held);
    });

    test.each(['custom', 'value'])(
        'one priced only by a %s price is passed over for the next real one',
        async (source) => {
            game.prices[`${MIRROR}:0`] = 50_000;
            const { crafted } = await enhanceCosts(false);
            game.prices[`${CORE}:0`] = 5_000;
            expect((await enhanceCosts(false)).crafted).toBeLessThan(crafted);
            game.sources[CORE] = source;
            expect((await enhanceCosts(false)).crafted).toBe(crafted);
        }
    );

    test('the cheapest ask is spent, not the one the guard makes look cheapest', async () => {
        game.prices[`${MIRROR}:0`] = 50_000;
        const { crafted } = await enhanceCosts(false);
        // Dearer to buy than the mirror, but its low bid makes the guard answer 5000
        game.prices[`${CORE}:0`] = 60_000;
        game.bids[`${CORE}:0`] = 5_000;
        expect(sharedQuote().protectionItemHrid).toBe(CORE);
        expect((await enhanceCosts(false)).crafted).toBe(crafted);
    });
});

describe('a charm, enhanced with trainee charms', () => {
    beforeEach(() => {
        game.prices[`${CHARM}:0`] = 1_000_000;
        game.prices[`${CHARM}:5`] = 100_000_000;
    });

    test('has a route: the shop sells trainee charms at a fixed price', async () => {
        const { routes } = await settleCraftDotRoutes(CHARM);
        const params = { enhancingLevel: 100, toolBonus: 0, speedBonus: 0, teas: {}, guzzlingBonus: 1 };
        const quote = quoteDirectEnhancement(CHARM, 0, 5, dataManager.getInitClientData(), { params });
        // Two trainee charms and 54 coins an attempt, at the least
        expect(quote.cost).toBeGreaterThanOrEqual(quote.attempts * 500_054 - 1);
        expect(routes.map((r) => [r.kind, r.level])).toEqual([['enhance', 5]]);
        expect(routes[0].margin).toBeCloseTo(98_000_000 - 980_000 - quote.cost, 6);
    });

    test('any other unlisted material still leaves the route out', async () => {
        delete game.prices[`${BAR}:0`];
        expect((await settleCraftDotRoutes(SWORD)).routes).toEqual([]);
    });
});
