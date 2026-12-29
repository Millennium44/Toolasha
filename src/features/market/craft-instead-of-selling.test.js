/**
 * "Instead of selling": craft the held item into a product.
 *
 * The first half is the arithmetic on hard fixtures (an input with no ask, a product with no +5 price, a recipe
 * that uses two held units, a recipe that also needs a second item, Artisan, a craft that loses to selling, an
 * empty result). The second is the wiring on a mocked game: which recipes are walked, what the cache is keyed
 * on, and that a superseded run says nothing.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    gameData: null,
    recipes: [],
    settings: {},
    inventory: [],
    characterId: 7,
    stamp: 1,
    /** `${hrid}:${level}` -> bid before tax, or null */
    bids: {},
    /** hrid -> the provenance a price reports ('value', 'custom'); absent is a real book price */
    sources: {},
    /** actionHrid -> the calculator's answer */
    profits: {},
    profitCalls: [],
    /** `${hrid}:${level}` -> an enhancement quote */
    enhance: {},
    skills: [{ skillHrid: '/skills/cheesesmithing', level: 60 }],
    /** Run before the calculator answers, to move state under a running job */
    onProfit: null,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSettingValue: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSetting: (key) => game.settings[key],
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.gameData,
        getCurrentCharacterId: () => game.characterId,
        getSkills: () => game.skills,
        getInventory: () => game.inventory,
    },
}));
// The board: buy offers a little under the sale price, so every route here has real buyers
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid, level = 0) => {
            const price = game.bids[`${hrid}:${level}`];
            return price > 0 ? { ask: price, bid: Math.ceil(price * 0.9) } : null;
        },
    },
}));
vi.mock('./profit-calculator.js', () => ({
    default: {
        calculateProfit: async (itemHrid, options) => {
            game.profitCalls.push({ itemHrid, options });
            await game.onProfit?.();
            return game.profits[options.actionHrid] ?? null;
        },
    },
}));
vi.mock('./alchemy-instead-of-buying.js', () => ({
    sourceSupply: () => null,
    GOLD_RATE_SETTING: 'actionPanel_craftingPlanGoldPerHour',
    pricingSignature: () => 'pricing',
}));
vi.mock('../combat-sim/direct-enhancement-cost.js', () => ({
    quoteDirectEnhancement: (hrid, from, to) => game.enhance[`${hrid}:${to}`] ?? null,
}));
vi.mock('../actions/production-arbitrage.js', () => ({ productionRecipes: () => game.recipes }));
vi.mock('../actions/craft-enhance.js', () => ({
    craftEnhanceFingerprint: ({ heldDigest }) => `fp:${game.stamp}:${heldDigest}`,
    craftEnhancePriceStamp: () => `${game.stamp}:0`,
    enhanceWithDrinks: (quote) => quote,
    enhancingDrinkCost: () => ({ costPerHour: 0, unpriced: [], drinks: [] }),
}));
vi.mock('../../utils/enhancement-config.js', () => ({ getAutoDetectedParams: () => ({ enhancingLevel: 100 }) }));
vi.mock('../../utils/market-data.js', () => ({
    getPricingMode: () => 'ask',
    getItemPriceInfo: (hrid, { enhancementLevel = 0 } = {}) => {
        const bid = game.bids[`${hrid}:${enhancementLevel}`];
        return bid > 0
            ? { price: bid, source: game.sources[hrid] ?? 'book', estimated: game.sources[hrid] === 'value' }
            : { price: null, source: null, estimated: false };
    },
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => Math.floor(price * 0.98),
    outputTaxRate: () => 0.02,
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({ isIronCowCharacter: () => false }));

import {
    CRAFT_SELLING_SETTING,
    bestCraftRoutes,
    buildConsumerIndex,
    clearCraftSellCache,
    liveCraftRoutes,
    priceCraftBill,
    rateCraftRecipe,
    recipesConsuming,
    settleCraftRoutes,
    settleCraftDotRoutes,
} from './craft-instead-of-selling.js';

const CORE = '/items/colossus_core';
const LEGS = '/items/colossus_plate_legs';
const BAR = '/items/bar';
const GEM = '/items/gem';
const PROTECT = '/items/protect';

/** A calculator line */
function line(itemHrid, amount, askPrice, extra = {}) {
    return {
        itemHrid,
        amount,
        baseAmount: Math.ceil(amount),
        askPrice,
        totalCost: askPrice * amount,
        missingPrice: false,
        estimatedPrice: false,
        ...extra,
    };
}

/**
 * The calculator's answer for a recipe that makes one item a second (3600 an hour), sold for 1000 before tax
 * (the fixture tax is 2%, so 980 after).
 */
function profitOf(materials, extra = {}) {
    const perHour = 3600;
    const matPerHour = materials.reduce((sum, m) => sum + m.totalCost, 0) * perHour;
    return {
        actionHrid: '/actions/crafting/legs',
        totalItemsPerHour: perHour,
        outputAmount: 1,
        gourmetBonus: 0,
        totalTeaCostPerHour: 0,
        materialCostPerHour: matPerHour,
        revenuePerHour: 1000 * perHour,
        outputPrice: 1000,
        priceAfterTax: 980,
        profitPerHour: 980 * perHour - matPerHour,
        teaCosts: [],
        materialCosts: materials,
        ...extra,
    };
}

const RECIPE = { actionHrid: '/actions/crafting/legs', itemHrid: LEGS, action: { inputItems: [] }, skill: {} };

/** Rate the fixture recipe */
function rate(over = {}) {
    return rateCraftRecipe({
        recipe: RECIPE,
        profit: profitOf([line(CORE, 2, 120), line(BAR, 1, 50)]),
        heldHrid: CORE,
        heldSale: 100,
        heldCount: 5,
        goldPerHour: 0,
        taxRate: 0.02,
        amountOf: (m) => m.amount,
        saleAt: (level) => ({ 0: 980, 5: 2000, 7: 2000 })[level] ?? null,
        enhanceAt: (level) => (level === 5 ? { cost: 200, seconds: 60, xp: 1, xpKnown: true } : null),
        ...over,
    });
}

describe('buildConsumerIndex', () => {
    test('maps an item to every recipe that consumes it, as an input or as the upgrade item', () => {
        const index = buildConsumerIndex([
            {
                actionHrid: 'a',
                itemHrid: LEGS,
                action: {
                    inputItems: [
                        { itemHrid: CORE, count: 2 },
                        { itemHrid: BAR, count: 1 },
                    ],
                },
            },
            {
                actionHrid: 'b',
                itemHrid: '/items/body',
                action: { inputItems: [{ itemHrid: BAR, count: 3 }], upgradeItemHrid: CORE },
            },
            { actionHrid: 'c', itemHrid: CORE, action: { inputItems: [{ itemHrid: CORE, count: 1 }] } },
        ]);
        expect(index.get(CORE).map((r) => [r.actionHrid, r.perCraft])).toEqual([
            ['a', 2],
            ['b', 1],
        ]);
        expect(index.get(BAR).map((r) => [r.actionHrid, r.perCraft])).toEqual([
            ['a', 1],
            ['b', 3],
        ]);
    });

    test('an item on two lines of one recipe counts both, and coins are nobody to sell', () => {
        const index = buildConsumerIndex([
            {
                actionHrid: 'a',
                itemHrid: LEGS,
                action: {
                    inputItems: [
                        { itemHrid: CORE, count: 2 },
                        { itemHrid: '/items/coin', count: 100 },
                    ],
                    upgradeItemHrid: CORE,
                },
            },
        ]);
        expect(index.get(CORE)[0].perCraft).toBe(3);
        expect(index.has('/items/coin')).toBe(false);
    });

    test('a recipe that makes the item it consumes is skipped', () => {
        const index = buildConsumerIndex([
            { actionHrid: 'a', itemHrid: CORE, action: { inputItems: [{ itemHrid: CORE, count: 1 }] } },
        ]);
        expect(index.size).toBe(0);
    });
});

describe('priceCraftBill', () => {
    const amountOf = (m) => m.amount;

    test('held units are charged at their sale, the others at the ask', () => {
        const bill = priceCraftBill({
            materials: [line(CORE, 2, 120), line(BAR, 1, 50)],
            heldHrid: CORE,
            heldSale: 100,
            heldCount: 5,
            amountOf,
        });
        expect(bill).toMatchObject({
            costPerCraft: 250,
            heldPerCraft: 2,
            coveredPerCraft: 2,
            boughtHeldPerCraft: 0,
            othersPerCraft: 50,
        });
    });

    test('units beyond the stack are bought at the ask, not held', () => {
        const bill = priceCraftBill({
            materials: [line(CORE, 3, 120)],
            heldHrid: CORE,
            heldSale: 100,
            heldCount: 1,
            amountOf,
        });
        expect(bill).toMatchObject({ costPerCraft: 100 + 2 * 120, coveredPerCraft: 1, boughtHeldPerCraft: 2 });
    });

    test('units beyond the stack with no ask make the bill unknown', () => {
        expect(
            priceCraftBill({
                materials: [line(CORE, 3, 0, { missingPrice: true })],
                heldHrid: CORE,
                heldSale: 100,
                heldCount: 1,
                amountOf,
            })
        ).toBeNull();
    });

    test('an input with no ask is unpriced, never 0', () => {
        expect(
            priceCraftBill({
                materials: [line(CORE, 2, 120), line(BAR, 1, 0, { missingPrice: true })],
                heldHrid: CORE,
                heldSale: 100,
                heldCount: 5,
                amountOf,
            })
        ).toBeNull();
    });

    test('an input priced only by the value map is unpriced', () => {
        expect(
            priceCraftBill({
                materials: [line(CORE, 2, 120), line(BAR, 1, 50, { estimatedPrice: true })],
                heldHrid: CORE,
                heldSale: 100,
                heldCount: 5,
                amountOf,
            })
        ).toBeNull();
    });

    test('a custom-priced input, or an upgrade item costed as crafted, is not a real price', () => {
        const base = { heldHrid: CORE, heldSale: 100, heldCount: 5, amountOf };
        expect(
            priceCraftBill({ ...base, materials: [line(CORE, 2, 120), line(BAR, 1, 1, { customPrice: true })] })
        ).toBeNull();
        expect(
            priceCraftBill({
                ...base,
                materials: [
                    line(CORE, 1, 120),
                    line(BAR, 1, 80, { estimatedPrice: true, isCrafted: true, isUpgradeItem: true }),
                ],
            })
        ).toBeNull();
        // The same two rules for held units bought beyond the stack
        expect(
            priceCraftBill({ ...base, heldCount: 1, materials: [line(CORE, 2, 1, { customPrice: true })] })
        ).toBeNull();
    });

    test('a recipe that needs a second held item draws one stack down across the lines', () => {
        const bill = priceCraftBill({
            materials: [line(CORE, 2, 120), line(CORE, 1, 120, { isUpgradeItem: true })],
            heldHrid: CORE,
            heldSale: 100,
            heldCount: 2,
            amountOf,
        });
        // The stack covers the first two units only; the third is bought
        expect(bill).toMatchObject({ coveredPerCraft: 2, boughtHeldPerCraft: 1, costPerCraft: 200 + 120 });
    });

    test('holding none, or a recipe line that is not the item, is no route', () => {
        expect(
            priceCraftBill({ materials: [line(BAR, 1, 50)], heldHrid: CORE, heldSale: 100, heldCount: 5, amountOf })
        ).toBeNull();
        expect(
            priceCraftBill({ materials: [line(CORE, 2, 120)], heldHrid: CORE, heldSale: 100, heldCount: 0, amountOf })
        ).toBeNull();
        expect(priceCraftBill({ materials: [], heldHrid: CORE, heldSale: 100, heldCount: 5, amountOf })).toBeNull();
    });
});

describe('rateCraftRecipe', () => {
    test('a +0 craft that beats selling: value per held unit is its sale plus the gain per unit', () => {
        const [route] = rate({ levels: [0] });
        // 980 sale - (2 x 100 held at their sale + 50 other) = 730 over two held units
        expect(route).toMatchObject({ level: 0, productHrid: LEGS, margin: 365, valuePerUnit: 465, sellValue: 100 });
        expect(route.heldUnitsPerProduct).toBe(2);
        expect(route.otherInputsPerProduct).toBe(50);
    });

    test('a craft that loses to selling is no route', () => {
        expect(rate({ saleAt: (level) => (level === 0 ? 240 : null) })).toEqual([]);
        // Exactly even is not a win either
        expect(rate({ saleAt: (level) => (level === 0 ? 250 : null), levels: [0] })).toEqual([]);
    });

    test('a product with no +5 price keeps +0 only, and one with no +0 price can still win at +5', () => {
        expect(rate({ saleAt: (level) => (level === 0 ? 980 : null) }).map((r) => r.level)).toEqual([0]);
        expect(rate({ saleAt: (level) => (level === 5 ? 2000 : null) }).map((r) => r.level)).toEqual([5]);
    });

    test('an enhancement run that cannot be priced leaves that level out, never free', () => {
        expect(rate({ enhanceAt: () => null }).map((r) => r.level)).toEqual([0]);
    });

    test('+5 shows when it beats +0, with the enhancing cost and time charged', () => {
        const routes = rate({ goldPerHour: 36000 });
        expect(routes.map((r) => r.level)).toEqual([0, 5]);
        const five = routes[1];
        // +0: (980 - 250 - 10 time) / 2 held units; +5: (2000 - 250 - 200 - 610 time) / 2
        expect(routes[0].margin).toBeCloseTo(360, 6);
        expect(five.enhanceCostPerProduct).toBe(200);
        expect(five.timeCostPerProduct).toBeCloseTo(610, 6);
        expect(five.margin).toBeCloseTo(470, 6);
    });

    test('a higher level that does not beat the lower one is not a second choice', () => {
        const routes = rate({
            saleAt: (level) => ({ 0: 980, 5: 1100, 7: 1000 })[level] ?? null,
            enhanceAt: (level) => ({ cost: level === 5 ? 200 : 400, seconds: 60, xp: 1, xpKnown: true }),
        });
        // +5 sells for 120 more than +0 but costs 200 to reach: it loses to +0, and +7 loses to both
        expect(routes.map((r) => r.level)).toEqual([0]);
    });

    test('the time at the gold rate can turn a winner into a loser', () => {
        expect(rate({ levels: [0], goldPerHour: 0 })).toHaveLength(1);
        // 1 s a unit at 3.6M/h is 1000 a product, more than the 730 it makes
        expect(rate({ levels: [0], goldPerHour: 3_600_000 })).toEqual([]);
    });

    test('Artisan worst case bills the rounded-up requirement', () => {
        const profit = profitOf([line(CORE, 0.9, 120, { baseAmount: 1 }), line(BAR, 1, 50)]);
        const averaged = rate({ profit, levels: [0], amountOf: (m) => m.amount });
        const worst = rate({ profit, levels: [0], amountOf: (m) => Math.ceil(m.amount) });
        expect(averaged[0].heldUnitsPerProduct).toBeCloseTo(0.9, 9);
        expect(worst[0].heldUnitsPerProduct).toBe(1);
        // Fewer units used: the same product, a bigger gain per unit not claimed against units never used
        expect(worst[0].margin).toBeCloseTo(980 - 100 - 50, 6);
    });

    test('a recipe that makes two a craft uses half the held units per product', () => {
        const profit = profitOf([line(CORE, 2, 120), line(BAR, 1, 50)], { outputAmount: 2, totalItemsPerHour: 3600 });
        const [route] = rate({ profit, levels: [0] });
        expect(route.heldUnitsPerProduct).toBe(1);
        expect(route.coveredPerProduct).toBe(1);
    });

    test('a tea with no price, a wrong recipe, or a recipe that makes nothing is no route', () => {
        const base = profitOf([line(CORE, 2, 120)]);
        expect(rate({ profit: { ...base, teaCosts: [{ itemHrid: '/items/tea', missingPrice: true }] } })).toEqual([]);
        expect(rate({ profit: { ...base, actionHrid: '/actions/other' } })).toEqual([]);
        expect(rate({ profit: { ...base, totalItemsPerHour: 0 } })).toEqual([]);
        expect(rate({ profit: null })).toEqual([]);
    });

    test('a crafting tea priced only by an estimate or a custom price is no route', () => {
        const profit = {
            ...profitOf([line(CORE, 2, 120)]),
            teaCosts: [{ itemHrid: '/items/tea', missingPrice: false }],
        };
        expect(rate({ profit, realPrice: (hrid) => hrid !== '/items/tea' })).toEqual([]);
        expect(rate({ profit, realPrice: () => true }).length).toBeGreaterThan(0);
    });

    test('bonus drops can only lower a route: a positive net is not counted, a negative one is', () => {
        const base = profitOf([line(CORE, 2, 120), line(BAR, 1, 50)]);
        const plain = rate({ levels: [0] })[0];
        const richer = rate({ levels: [0], profit: { ...base, profitPerHour: base.profitPerHour + 20 * 3600 } })[0];
        expect(richer.margin).toBeCloseTo(plain.margin, 6);
        const poorer = rate({ levels: [0], profit: { ...base, profitPerHour: base.profitPerHour - 20 * 3600 } })[0];
        expect(plain.margin - poorer.margin).toBeCloseTo(10, 6);
    });
});

describe('bestCraftRoutes', () => {
    test('best margin first, capped', () => {
        const routes = [1, 5, 3, 9, 7].map((margin) => ({ margin }));
        expect(bestCraftRoutes(routes).map((r) => r.margin)).toEqual([9, 7, 5]);
        expect(bestCraftRoutes([])).toEqual([]);
    });
});

// ---- Wiring ----

const LEGS_ACTION = '/actions/crafting/legs';
const GEM_ACTION = '/actions/crafting/gem_ring';

function setupGame() {
    game.settings = { [CRAFT_SELLING_SETTING]: true };
    game.characterId = 7;
    game.stamp = 1;
    game.profitCalls = [];
    game.onProfit = null;
    game.inventory = [{ itemHrid: CORE, count: 5, enhancementLevel: 0, itemLocationHrid: '/item_locations/inventory' }];
    game.skills = [{ skillHrid: '/skills/cheesesmithing', level: 60 }];
    game.gameData = {
        itemDetailMap: {
            [CORE]: { name: 'Colossus Core', isTradable: true },
            [LEGS]: { name: 'Colossus Plate Legs', isTradable: true, enhancementCosts: [{ itemHrid: BAR, count: 1 }] },
            [GEM]: { name: 'Gem Ring', isTradable: true },
        },
    };
    const skill = { skillHrid: '/skills/cheesesmithing' };
    game.recipes = [
        {
            actionHrid: LEGS_ACTION,
            itemHrid: LEGS,
            skill,
            action: { inputItems: [{ itemHrid: CORE, count: 2 }], levelRequirement: { level: 50 } },
        },
        {
            actionHrid: GEM_ACTION,
            itemHrid: GEM,
            skill,
            action: { inputItems: [{ itemHrid: CORE, count: 1 }], levelRequirement: { level: 10 } },
        },
    ];
    game.sources = {};
    game.bids = {
        [`${CORE}:0`]: 102,
        [`${LEGS}:0`]: 1000,
        [`${LEGS}:5`]: 2040,
        [`${GEM}:0`]: 100,
        [`${BAR}:0`]: 50,
        [`${PROTECT}:0`]: 30,
    };
    game.profits = {
        [LEGS_ACTION]: profitOf([line(CORE, 2, 120), line(BAR, 1, 50)]),
        [GEM_ACTION]: { ...profitOf([line(CORE, 1, 120)]), actionHrid: GEM_ACTION },
    };
    game.enhance = { [`${LEGS}:5`]: { cost: 200, seconds: 60, xp: 1, xpKnown: true } };
    clearCraftSellCache();
}

describe('the live routes', () => {
    beforeEach(setupGame);

    test('indexes the recipes that consume the held item', () => {
        expect(recipesConsuming(CORE, game.gameData).map((r) => r.actionHrid)).toEqual([LEGS_ACTION, GEM_ACTION]);
        expect(recipesConsuming('/items/nothing', game.gameData)).toEqual([]);
    });

    test('works in the background, then answers from the cache', async () => {
        const first = liveCraftRoutes(CORE);
        expect(first).toEqual({ pending: true, routes: [] });
        const routes = await settleCraftRoutes(CORE);
        // The core sells for 99 after tax: legs +0 and +5 win, the ring (sells for 98 after tax) does not
        expect(routes.map((r) => [r.productHrid, r.level])).toEqual([
            [LEGS, 5],
            [LEGS, 0],
        ]);
        const calls = game.profitCalls.length;
        expect(liveCraftRoutes(CORE)).toEqual({ pending: false, routes });
        expect(game.profitCalls.length).toBe(calls);
    });

    test('the held unit is charged at its sale after tax, not at the ask', async () => {
        const routes = await settleCraftRoutes(CORE);
        const plus0 = routes.find((r) => r.level === 0);
        expect(plus0.sellValue).toBe(99);
        // 980 - (2 x 99 + 50) over two units
        expect(plus0.margin).toBeCloseTo((980 - 198 - 50) / 2, 6);
    });

    test('an upgrade item you hold is costed as owned', async () => {
        game.recipes[1].action = { inputItems: [], upgradeItemHrid: CORE, levelRequirement: { level: 10 } };
        await settleCraftRoutes(CORE);
        const gem = game.profitCalls.find((c) => c.options.actionHrid === GEM_ACTION);
        expect(gem.options.upgradeItemOwned).toBe(true);
        expect(game.profitCalls.find((c) => c.options.actionHrid === LEGS_ACTION).options.upgradeItemOwned).toBe(false);
    });

    test('nothing for an item you do not hold, a setting that is off, or no real bid on it', async () => {
        game.inventory = [];
        expect(await settleCraftRoutes(CORE)).toEqual([]);
        expect(liveCraftRoutes(CORE)).toEqual({ pending: false, routes: [] });
        setupGame();
        game.settings[CRAFT_SELLING_SETTING] = false;
        expect(await settleCraftRoutes(CORE)).toEqual([]);
        setupGame();
        delete game.bids[`${CORE}:0`];
        expect(await settleCraftRoutes(CORE)).toEqual([]);
        expect(game.profitCalls).toEqual([]);
    });

    test('an enhanced stack is not the +0 unit the tooltip prices', async () => {
        game.inventory = [
            { itemHrid: CORE, count: 5, enhancementLevel: 3, itemLocationHrid: '/item_locations/inventory' },
        ];
        expect(await settleCraftRoutes(CORE)).toEqual([]);
    });

    test('a +5 route needs a real book price on every enhancement material', async () => {
        expect((await settleCraftRoutes(CORE)).map((r) => r.level)).toEqual([5, 0]);
        game.sources[BAR] = 'value';
        clearCraftSellCache();
        expect((await settleCraftRoutes(CORE)).map((r) => r.level)).toEqual([0]);
        game.sources[BAR] = 'custom';
        clearCraftSellCache();
        expect((await settleCraftRoutes(CORE)).map((r) => r.level)).toEqual([0]);
    });

    test('a +5 route needs a real book price on the protection item the plan spends', async () => {
        game.enhance[`${LEGS}:5`] = {
            cost: 200,
            seconds: 60,
            xp: 1,
            xpKnown: true,
            protectFrom: 3,
            protectionItemHrid: PROTECT,
        };
        clearCraftSellCache();
        expect((await settleCraftRoutes(CORE)).map((r) => r.level)).toEqual([5, 0]);
        game.sources[PROTECT] = 'custom';
        clearCraftSellCache();
        expect((await settleCraftRoutes(CORE)).map((r) => r.level)).toEqual([0]);
        delete game.bids[`${PROTECT}:0`];
        clearCraftSellCache();
        expect((await settleCraftRoutes(CORE)).map((r) => r.level)).toEqual([0]);
    });

    test('a recipe the character cannot start yet is left out', async () => {
        game.bids[`${GEM}:0`] = 2000;
        game.skills = [{ skillHrid: '/skills/cheesesmithing', level: 20 }];
        const routes = await settleCraftRoutes(CORE);
        expect(routes.map((r) => r.productHrid)).toEqual([GEM]);
    });

    test('a product with no real bid at any level is never costed', async () => {
        delete game.bids[`${LEGS}:0`];
        delete game.bids[`${LEGS}:5`];
        await settleCraftRoutes(CORE);
        expect(game.profitCalls.map((c) => c.options.actionHrid)).toEqual([GEM_ACTION]);
    });

    test('a changed price snapshot is a new key; the same one is a hit', async () => {
        await settleCraftRoutes(CORE);
        const calls = game.profitCalls.length;
        await settleCraftRoutes(CORE);
        expect(game.profitCalls.length).toBe(calls);
        game.stamp = 2;
        await settleCraftRoutes(CORE);
        expect(game.profitCalls.length).toBeGreaterThan(calls);
    });

    test('a stack past what any recipe takes does not move the key', async () => {
        await settleCraftRoutes(CORE);
        const calls = game.profitCalls.length;
        game.inventory[0].count = 400;
        await settleCraftRoutes(CORE);
        expect(game.profitCalls.length).toBe(calls);
        // But a stack short of a craft is a different answer (the recipe's costing is reused, the bill is not)
        game.inventory[0].count = 1;
        const short = await settleCraftRoutes(CORE);
        expect(short.find((route) => route.productHrid === LEGS && route.level === 0).boughtHeldPerProduct).toBe(1);
        expect(game.profitCalls.length).toBe(calls);
    });

    test('a run superseded by a character swap says nothing and caches nothing', async () => {
        game.onProfit = () => {
            game.characterId = 8;
        };
        expect(await settleCraftRoutes(CORE)).toEqual([]);
        game.onProfit = null;
        game.characterId = 7;
        const routes = await settleCraftRoutes(CORE);
        expect(routes.length).toBeGreaterThan(0);
    });

    test('clearing the cache voids a running job', async () => {
        game.onProfit = () => clearCraftSellCache();
        expect(await settleCraftRoutes(CORE)).toEqual([]);
        game.onProfit = null;
        expect((await settleCraftRoutes(CORE)).length).toBeGreaterThan(0);
    });

    test('a second item the recipe needs is bought at its buy price even when you hold it', async () => {
        const before = (await settleCraftRoutes(CORE)).find((r) => r.level === 0).margin;
        game.inventory.push({
            itemHrid: BAR,
            count: 50,
            enhancementLevel: 0,
            itemLocationHrid: '/item_locations/inventory',
        });
        game.bids[`${BAR}:0`] = 1;
        clearCraftSellCache();
        expect((await settleCraftRoutes(CORE)).find((r) => r.level === 0).margin).toBeCloseTo(before, 9);
    });

    test('the cache is dropped when the state it was built under moves, not kept for every stamp', async () => {
        await settleCraftRoutes(CORE);
        game.stamp = 2;
        await settleCraftRoutes(CORE);
        game.stamp = 1;
        const calls = game.profitCalls.length;
        await settleCraftRoutes(CORE);
        // Stamp 1 was evicted when stamp 2 arrived, so it is worked out again
        expect(game.profitCalls.length).toBeGreaterThan(calls);
    });

    test('an item two recipes consume lists the better product first', async () => {
        game.bids[`${GEM}:0`] = 2000;
        game.profits[GEM_ACTION] = {
            ...profitOf([line(CORE, 1, 120)]),
            actionHrid: GEM_ACTION,
            outputPrice: 2000,
            priceAfterTax: 1960,
        };
        const routes = await settleCraftRoutes(CORE);
        const margins = routes.map((r) => r.margin);
        expect([...margins].sort((a, b) => b - a)).toEqual(margins);
        expect(routes.map((r) => r.productHrid)).toContain(GEM);
    });
});

describe('the dot read leaves the tooltip lines as they were', () => {
    beforeEach(setupGame);

    test('the dot gets every route and the held enhancement; the tooltip still gets three crafts', async () => {
        const extra = ['/actions/crafting/a', '/actions/crafting/b'];
        for (const [i, actionHrid] of extra.entries()) {
            const itemHrid = `/items/extra_${i}`;
            game.gameData.itemDetailMap[itemHrid] = { name: itemHrid, isTradable: true };
            game.bids[`${itemHrid}:0`] = 1000;
            game.recipes.push({ ...game.recipes[1], actionHrid, itemHrid });
            game.profits[actionHrid] = { ...profitOf([line(CORE, 1, 120)]), actionHrid };
        }
        game.gameData.itemDetailMap[CORE].enhancementCosts = [{ itemHrid: BAR, count: 1 }];
        game.bids[`${CORE}:5`] = 5000;
        game.enhance[`${CORE}:5`] = { cost: 200, seconds: 60, xp: 1, xpKnown: true };

        const dot = (await settleCraftDotRoutes(CORE)).routes;
        expect(dot.filter((route) => route.kind === 'craft').length).toBeGreaterThan(3);
        expect(dot.filter((route) => route.kind === 'enhance')).toHaveLength(1);

        const tooltip = await settleCraftRoutes(CORE);
        expect(tooltip).toHaveLength(3);
        expect(tooltip.every((route) => route.kind === 'craft')).toBe(true);
        expect(liveCraftRoutes(CORE).routes).toEqual(tooltip);

        game.settings[CRAFT_SELLING_SETTING] = false;
        expect(await settleCraftRoutes(CORE)).toEqual([]);
        expect((await settleCraftDotRoutes(CORE)).routes.length).toBeGreaterThan(3);
    });

    test('a superseded run answers null, not an empty list', async () => {
        game.onProfit = () => clearCraftSellCache();
        expect(await settleCraftDotRoutes(CORE)).toBeNull();
    });
});
