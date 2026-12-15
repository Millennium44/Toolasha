/**
 * Item finder routes: every one-step way of getting an item, priced the way the rest of the script
 * prices it. The game is mocked; the collection optimizer's route helpers are real.
 *
 * Fixture: Cheese is bought on the market, sold in the coin shop and in the Tester tab, made at a
 * bench (open recipe, locked recipe), gathered as a milking drop, transmuted from Gem, decomposed
 * from Old Sword, found in a dungeon chest that takes a key and in a crate nobody sells, and dropped
 * in one combat zone at tiers 1-2.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    ironCow: false,
    /** An Iron Cow's own valuation, and what each item is worth under it (the vendor value it chose) */
    valuation: 'market',
    ironValues: {},
    /** The player's typed-in prices, keyed `<hrid>:<side>` */
    custom: {},
    /** The bag, as the game lists it */
    inventory: [],
    /** Items some recipe makes, besides the cheese the finder is looking for */
    craftable: new Set(),
    /** Setups the calculator weighs for an alchemy source: (type, hrid) => results; none: only its pick */
    candidates: null,
    estimated: new Set(),
    noPrice: new Set(),
    pricingBuy: 'ask',
    skills: [{ skillHrid: '/skills/milking', level: 10 }],
    craftLocked: false,
    craftUnpriced: false,
    craftMultiOutput: false,
    keyPrice: 500,
    profitCalls: 0,
    drinks: [],
    /** Processing chance the milking drinks give (0: no Processing Tea) */
    processing: 0,
    /** What one dungeon token is worth through its own shop, as the token tooltip reads it */
    tokenValues: {},
}));

const ITEMS = vi.hoisted(() => ({
    '/items/coin': { name: 'Coin' },
    '/items/cheese': { name: 'Cheese', isTradable: true },
    '/items/milk': { name: 'Milk' },
    '/items/gem': {
        name: 'Gem',
        alchemyDetail: {
            transmuteSuccessRate: 0.5,
            transmuteDropTable: [
                { itemHrid: '/items/cheese', dropRate: 0.5, minCount: 2, maxCount: 2 },
                { itemHrid: '/items/milk', dropRate: 0.5, minCount: 4, maxCount: 4 },
            ],
        },
    },
    '/items/old_sword': {
        name: 'Old Sword',
        alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: '/items/cheese', count: 4 }] },
    },
    '/items/pirate_chest': { name: 'Pirate Chest' },
    '/items/pirate_chest_key': { name: 'Pirate Chest Key' },
    '/items/mystery_crate': { name: 'Mystery Crate' },
    '/items/bound_cheese': { name: 'Bound Cheese', isTradable: false },
    '/items/nothing': { name: 'Nothing' },
    '/items/tea': { name: 'Tea' },
}));

/** The calculators price the source themselves: no market price and no override is no result */
const unpricedSource = vi.hoisted(() => (hrid, override) => game.noPrice.has(hrid) && !(override?.(hrid) > 0));

/** The live Buy side (ask) and Sell side (bid) */
const BUY = vi.hoisted(() => ({
    '/items/cheese': 100,
    '/items/milk': 10,
    '/items/gem': 300,
    '/items/old_sword': 200,
    '/items/pirate_chest': 1000,
    '/items/tea': 50,
}));
const SELL = vi.hoisted(() => ({ '/items/milk': 10, '/items/cheese': 90 }));

const GAME_DATA = vi.hoisted(() => ({
    itemDetailMap: ITEMS,
    actionDetailMap: {
        '/actions/milking/cow': {
            name: 'Cow',
            type: '/action_types/milking',
            levelRequirement: { skillHrid: '/skills/milking', level: 1 },
            dropTable: [
                { itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 1 },
                { itemHrid: '/items/cheese', dropRate: 0.1, minCount: 1, maxCount: 1 },
            ],
        },
        // Milk only: Cheese comes from it through Processing alone
        '/actions/milking/goat': {
            name: 'Goat',
            type: '/action_types/milking',
            levelRequirement: { skillHrid: '/skills/milking', level: 1 },
            dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 2, maxCount: 2 }],
        },
        '/actions/milking/dragon': {
            name: 'Dragon',
            type: '/action_types/milking',
            levelRequirement: { skillHrid: '/skills/milking', level: 90 },
            dropTable: [{ itemHrid: '/items/cheese', dropRate: 1, minCount: 1, maxCount: 1 }],
        },
        '/actions/combat/farm': {
            name: 'Farm',
            type: '/action_types/combat',
            maxDifficulty: 2,
            sortIndex: 1,
            combatZoneInfo: {
                isDungeon: false,
                fightInfo: { randomSpawnInfo: { spawns: [{ combatMonsterHrid: '/monsters/cow' }] }, bossSpawns: [] },
            },
        },
        '/actions/cheesesmithing/cheese': {
            name: 'Cheese',
            type: '/action_types/cheesesmithing',
            inputItems: [{ itemHrid: '/items/milk', count: 2 }],
            outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
        },
    },
    combatMonsterDetailMap: {
        '/monsters/cow': {
            dropTable: [{ itemHrid: '/items/cheese', dropRate: 0.1, minCount: 1, maxCount: 1, minDifficultyTier: 1 }],
        },
    },
    openableLootDropMap: {
        '/items/pirate_chest': [
            { itemHrid: '/items/cheese', dropRate: 0.5, minCount: 2, maxCount: 4 },
            { itemHrid: '/items/milk', dropRate: 1, minCount: 10, maxCount: 10 },
            { itemHrid: '/items/coin', dropRate: 1, minCount: 100, maxCount: 100 },
        ],
        '/items/mystery_crate': [{ itemHrid: '/items/cheese', dropRate: 1, minCount: 1, maxCount: 1 }],
    },
    shopItemDetailMap: {
        '/shop_items/cheese': { itemHrid: '/items/cheese', costs: [{ itemHrid: '/items/coin', count: 150 }] },
        '/shop_items/tester_cheese': {
            itemHrid: '/items/cheese',
            category: '/shop_categories/tester',
            costs: [{ itemHrid: '/items/coin', count: 1 }],
        },
        '/shop_items/token_cheese': {
            itemHrid: '/items/cheese',
            costs: [{ itemHrid: '/items/pirate_token', count: 30 }],
        },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => GAME_DATA,
        getItemDetails: (hrid) => ITEMS[hrid] || null,
        getActionDetails: (hrid) => GAME_DATA.actionDetailMap[hrid] || null,
        getSkills: () => game.skills,
        getCurrentCharacterId: () => 'c1',
        getInventory: () => game.inventory,
    },
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: game.drinks }),
    resolveLoadoutContext: () => ({ equipment: new Map(), drinks: [] }),
}));
vi.mock('../../utils/yield-to-browser.js', () => ({ yieldToBrowser: async () => {} }));
vi.mock('../../utils/ironcow-valuation.js', () => ({
    isIronCowCharacter: () => game.ironCow,
    getIronCowValuationMode: () => (game.ironCow ? game.valuation : 'market'),
    getIronCowValue: (hrid) => {
        if (!game.ironCow || game.valuation === 'market') return null;
        return game.ironValues[hrid] > 0 ? { price: game.ironValues[hrid], source: 'vendor' } : null;
    },
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: (hrid, _level, side) => game.custom[`${hrid}:${side}`] ?? null,
    getCustomPriceVersion: () => 0,
}));
vi.mock('../../utils/token-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateDungeonTokenValueDetail: (hrid) => game.tokenValues[hrid] ?? null,
}));
vi.mock('../../utils/key-cost.js', () => ({ getKeyUnitCost: () => game.keyPrice }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: () => game.pricingBuy,
    isPriceEstimated: (hrid) => game.estimated.has(hrid),
    getItemPrice: (hrid) => BUY[hrid] ?? null,
    getItemPriceInfo: (hrid, options = {}) => {
        if (game.noPrice.has(hrid)) return { price: null, source: null, estimated: false };
        const price = options.side === 'sell' ? (SELL[hrid] ?? null) : (BUY[hrid] ?? null);
        if (price === null) return { price: null, source: null, estimated: false };
        return game.estimated.has(hrid)
            ? { price, source: 'value', estimated: true }
            : { price, source: 'book', estimated: false };
    },
}));
vi.mock('../../utils/liquidity-cap.js', () => ({
    capProfitRateCached: ({ goldPerHour }) => ({ goldPerHour, capped: false, limit: null }),
    prefetchLiquidity: async () => {},
    hasMeasuredVolume: () => false,
}));
vi.mock('./profit-calculator.js', () => ({
    default: {
        findProductionAction: (hrid) =>
            hrid === '/items/cheese' || game.craftable.has(hrid)
                ? { actionHrid: '/actions/cheesesmithing/cheese' }
                : null,
        calculateProfit: async (hrid, options = {}) => {
            game.profitCalls++;
            game.profitOptions = options;
            return {
                itemHrid: hrid,
                actionHrid: '/actions/cheesesmithing/cheese',
                productionCandidates: ['/actions/cheesesmithing/cheese'],
                totalItemsPerHour: 100,
                efficiencyMultiplier: 1,
                materialCostPerHour: 5000,
                totalTeaCostPerHour: 1000,
                prosperityCoinsPerHour: 0,
                materialCosts: [
                    {
                        itemHrid: '/items/milk',
                        baseAmount: 5,
                        amount: 5,
                        askPrice: 10,
                        totalCost: 50,
                        missingPrice: game.craftUnpriced,
                    },
                ],
                teaCosts: [],
                baseRequirement: game.craftLocked ? 50 : 1,
                effectiveRequirement: game.craftLocked ? 50 : 1,
                skillLevel: 10,
                teaSkillLevelBonus: 0,
                actionLevelBonus: 0,
                bonusRevenue: { bonusDrops: [] },
            };
        },
    },
}));
/** What the gathering calculator reports for Processing: per hour, `processing` of the raw units converted */
const conversions = vi.hoisted(
    () => (rawPerHour) =>
        game.processing > 0
            ? [
                  {
                      rawItemHrid: '/items/milk',
                      processedItemHrid: '/items/cheese',
                      conversionsPerHour: (rawPerHour * game.processing) / 2,
                      rawConsumedPerHour: rawPerHour * game.processing,
                  },
              ]
            : []
);

vi.mock('../actions/gathering-profit.js', () => ({
    calculateGatheringProfit: async (hrid) =>
        hrid === '/actions/milking/goat'
            ? {
                  actionsPerHour: 100,
                  efficiencyMultiplier: 1,
                  baseOutputs: [{ itemHrid: '/items/milk', itemsPerHour: 200 }],
                  processingConversions: conversions(200),
                  bonusRevenue: { bonusDrops: [] },
                  drinkCosts: [],
                  drinkCostPerHour: 300,
              }
            : hrid === '/actions/milking/cow'
              ? {
                    actionsPerHour: 100,
                    efficiencyMultiplier: 1,
                    baseOutputs: [
                        { itemHrid: '/items/milk', itemsPerHour: 100 },
                        { itemHrid: '/items/cheese', itemsPerHour: 10 },
                    ],
                    processingConversions: conversions(100),
                    bonusRevenue: { bonusDrops: [] },
                    drinkCosts: [],
                    drinkCostPerHour: 200,
                }
              : null,
}));
vi.mock('./alchemy-profit-calculator.js', () => ({
    default: {
        calculateCandidateResults: (type, hrid) => game.candidates?.(type, hrid) ?? [],
        calculateTransmuteProfit: (hrid, _live, _tea, _catalyst, _context, _level, override = null) =>
            unpricedSource(hrid, override)
                ? null
                : {
                      actionsPerHour: 100,
                      successRate: 0.5,
                      requirementCosts: [
                          { itemHrid: '/items/gem', count: 1 },
                          { itemHrid: '/items/coin', costPerAction: 20 },
                      ],
                      catalystCostPerHour: 0,
                      totalTeaCostPerHour: 0,
                      dropRevenues: [],
                  },
        calculateDecomposeProfit: (hrid, _level, _live, _tea, _context, _catalyst, override = null) =>
            unpricedSource(hrid, override)
                ? null
                : {
                      actionsPerHour: 100,
                      successRate: 0.5,
                      requirementCosts: [
                          { itemHrid: '/items/old_sword', count: 1 },
                          { itemHrid: '/items/coin', costPerAction: 50 },
                      ],
                      catalystCostPerHour: 0,
                      totalTeaCostPerHour: 0,
                      dropRevenues: [],
                  },
    },
}));

import {
    containerRow,
    craftRow,
    decomposeRoute,
    evaluateRow,
    findItemRoutes,
    ownedCount,
    perTarget,
    sortRows,
    shopOffers,
    tokenShopRow,
    processingSources,
    combatZonesFor,
    creditIsPartial,
    expectedUnits,
} from './item-finder-routes.js';
import { DUNGEON_CRAFT_GAME_DATA } from '../../__fixtures__/wire/dungeon-craft-inputs.js';
import { getZonesThatDropItem } from '../combat-sim/combat-sim-adapter.js';
import { MARKET_TAX } from '../../utils/profit-constants.js';

/** What a sale keeps after the market tax */
const TAX = 1 - MARKET_TAX;

beforeEach(() => {
    game.ironCow = false;
    game.valuation = 'market';
    game.ironValues = {};
    game.custom = {};
    game.inventory = [];
    game.craftable = new Set();
    game.candidates = null;
    game.estimated = new Set();
    game.noPrice = new Set();
    game.pricingBuy = 'ask';
    game.craftLocked = false;
    game.craftUnpriced = false;
    game.keyPrice = 500;
    game.profitCalls = 0;
    game.drinks = [];
    game.processing = 0;
    game.tokenValues = {};
});

const byLabel = (rows, kind, label) => rows.find((row) => row.kind === kind && (!label || row.label === label));

describe('perTarget', () => {
    test('spend and credit per copy of the target; the target is never sold', () => {
        const route = {
            cost: 30,
            seconds: 10,
            yields: new Map([
                ['/items/cheese', 2],
                ['/items/milk', 4],
            ]),
            kept: new Map([
                ['/items/cheese', { perSource: 2, unit: 50 }],
                ['/items/milk', { perSource: 4, unit: 5 }],
            ]),
        };
        expect(perTarget(route, '/items/cheese')).toEqual({
            yieldPerSource: 2,
            gross: 15,
            credit: 10,
            net: 5,
            seconds: 5,
        });
        expect(perTarget(route, '/items/nothing')).toBeNull();
    });
});

describe('creditIsPartial', () => {
    const route = {
        yields: new Map([
            ['/items/cheese', 1],
            ['/items/milk', 2],
            ['/items/coin', 5],
        ]),
    };

    test('only an output other than the target with no sale price makes the credit partial', () => {
        const noCheese = (hrid) => (hrid === '/items/cheese' ? null : [{ itemHrid: hrid, units: 1, unit: 1 }]);
        expect(creditIsPartial(route, '/items/cheese', noCheese)).toBe(false);
        const noMilk = (hrid) => (hrid === '/items/milk' ? null : [{ itemHrid: hrid, units: 1, unit: 1 }]);
        expect(creditIsPartial(route, '/items/cheese', noMilk)).toBe(true);
    });
});

describe('decomposeRoute', () => {
    test('yields count × success per source, charges the source and the coin', () => {
        const result = {
            actionsPerHour: 100,
            successRate: 0.5,
            requirementCosts: [{ count: 1 }, { itemHrid: '/items/coin', costPerAction: 50 }],
            dropRevenues: [],
        };
        const route = decomposeRoute('/items/old_sword', result, [{ itemHrid: '/items/cheese', count: 4 }], {
            buy: 200,
            sell: (hrid) => [{ itemHrid: hrid, units: 1, unit: 90 * TAX }],
        });
        expect(route.yields.get('/items/cheese')).toBe(2);
        expect(route.cost).toBe(250);
        expect(route.seconds).toBe(36);
        expect(perTarget(route, '/items/cheese').net).toBe(125);
    });
});

describe('evaluateRow', () => {
    const row = { kind: 'buy', perItem: { gross: 100, credit: 0, net: 100 }, secondsPerItem: 0 };

    test('net per item times what is still needed', () => {
        expect(evaluateRow(row, 3)).toEqual({ total: 300, seconds: 0, note: null, held: [] });
    });

    test('an incomplete or locked row has no total, whatever the quantity', () => {
        expect(evaluateRow({ ...row, incomplete: 'no live sell order' }, 3).total).toBeNull();
        expect(evaluateRow({ ...row, locked: 'needs level 50' }, 3).total).toBeNull();
    });

    test('a buy past the visible book is not priced', () => {
        const quote = () => ({ gold: NaN, feasible: false, unpriced: true });
        const result = evaluateRow({ ...row, purchase: { hrid: '/items/cheese', ask: 100, perItem: 1 } }, 5, quote);
        expect(result.total).toBeNull();
        expect(result.note).toMatch(/order book/);
    });

    test('a buy order on the bid is the bid for every unit, never walked up the asks', () => {
        const quote = vi.fn(() => ({ gold: 999999, feasible: true }));
        const bid = { ...row, purchase: { hrid: '/items/cheese', ask: 482, perItem: 1, waits: true } };
        const result = evaluateRow({ ...bid, perItem: { gross: 482, credit: 0, net: 482 } }, 6068, quote);
        expect(result.total).toBe(482 * 6068);
        expect(result.note).toMatch(/buy order/);
        expect(quote).not.toHaveBeenCalled();
    });

    test('a buy priced up the book adds what the deeper listings cost', () => {
        const quote = (purchase, units) => ({ gold: units * purchase.ask + 40, feasible: true });
        const result = evaluateRow({ ...row, purchase: { hrid: '/items/cheese', ask: 100, perItem: 1 } }, 5, quote);
        expect(result.total).toBe(540);
        expect(result.note).toMatch(/order book/);
    });

    test('unknown time stays unknown', () => {
        expect(evaluateRow({ ...row, secondsPerItem: null }, 5).seconds).toBeNull();
    });
});

describe('sortRows', () => {
    const priced = (net, seconds) => ({ perItem: { net }, evaluation: { total: net * 2, seconds } });
    const rows = [
        { id: 'incomplete', incomplete: 'x', perItem: null, evaluation: { total: null, seconds: 0 } },
        { id: 'locked', locked: 'x', perItem: null, evaluation: { total: null, seconds: 1 } },
        { id: 'dear', ...priced(50, 10) },
        { id: 'cheap', ...priced(5, null) },
    ];

    test('by cost: priced first, cheapest first; incomplete never sorts as cheapest; locked last', () => {
        expect(sortRows(rows, 'cost').map((r) => r.id)).toEqual(['cheap', 'dear', 'incomplete', 'locked']);
    });

    test('by time: fastest first, unknown time last; a route that cannot be taken is never the fastest', () => {
        expect(sortRows(rows, 'time').map((r) => r.id)).toEqual(['dear', 'cheap', 'incomplete', 'locked']);
    });

    test('nothing left to buy: equal totals fall back to the cheaper per item', () => {
        const zero = (id, net) => ({ id, perItem: { net }, evaluation: { total: 0, seconds: 0 } });
        expect(sortRows([zero('dear', 9), zero('cheap', 3)], 'cost').map((r) => r.id)).toEqual(['cheap', 'dear']);
    });
});

describe('held ingredients', () => {
    // A recipe that takes 2 Milk and 1 Rennet a cheese, both bought at 10; Milk is listed twice (two lines)
    const row = {
        kind: 'craft',
        perItem: { gross: 30, credit: 0, net: 30 },
        secondsPerItem: 10,
        inputs: [
            { itemHrid: '/items/milk', unitsPerItem: 1, unitPrice: 10 },
            { itemHrid: '/items/rennet', unitsPerItem: 1, unitPrice: 10 },
            { itemHrid: '/items/milk', unitsPerItem: 1, unitPrice: 10 },
        ],
    };
    const bag = { '/items/milk': 3, '/items/rennet': 100 };
    const heldOf = (hrid) => bag[hrid] || 0;

    test('held ingredients are used first: the total is the cash still to spend', () => {
        const result = evaluateRow(row, 4, null, heldOf);
        // 4 cheese need 8 milk (3 held) and 4 rennet (all held): 5 milk bought
        expect(result.total).toBe(50);
        expect(result.held).toEqual([
            { itemHrid: '/items/milk', units: 3, value: 30 },
            { itemHrid: '/items/rennet', units: 4, value: 40 },
        ]);
    });

    test('one stack is never spent by two lines of the same ingredient', () => {
        const result = evaluateRow(row, 1, null, heldOf);
        // 1 cheese: 2 milk, both held, 1 rennet held
        expect(result.total).toBe(0);
        expect(result.held.find((entry) => entry.itemHrid === '/items/milk').units).toBe(2);
    });

    test('nothing held, or no inventory reader: full price', () => {
        expect(evaluateRow(row, 4, null, () => 0).total).toBe(120);
        expect(evaluateRow(row, 4).total).toBe(120);
    });

    test('an incomplete row stays incomplete even when its ingredients are held', () => {
        expect(evaluateRow({ ...row, incomplete: 'no price for Rennet' }, 4, null, heldOf).total).toBeNull();
    });

    test('a recipe row carries its ingredients per item made, at the price it charged them', async () => {
        game.inventory = [];
        const { rows } = await findItemRoutes('/items/cheese');
        const craft = byLabel(rows, 'craft');
        // 5 milk an action, 100 actions and 100 cheese an hour
        expect(craft.inputs).toEqual([{ itemHrid: '/items/milk', unitsPerItem: 5, unitPrice: 10 }]);
        expect(evaluateRow(craft, 2, null, (hrid) => (hrid === '/items/milk' ? 4 : 0)).total).toBeCloseTo(
            60 * 2 - 4 * 10
        );
    });
});

describe('ownedCount', () => {
    test('counts +0 copies in the inventory only', () => {
        const items = [
            { itemHrid: '/items/cheese', count: 5, enhancementLevel: 0, itemLocationHrid: '/item_locations/inventory' },
            { itemHrid: '/items/cheese', count: 2, enhancementLevel: 3, itemLocationHrid: '/item_locations/inventory' },
            { itemHrid: '/items/cheese', count: 1, enhancementLevel: 0, itemLocationHrid: '/item_locations/main_hand' },
            { itemHrid: '/items/milk', count: 9, enhancementLevel: 0, itemLocationHrid: '/item_locations/inventory' },
        ];
        expect(ownedCount(items, '/items/cheese')).toBe(5);
        expect(ownedCount(null, '/items/cheese')).toBe(0);
    });
});

describe('shopOffers', () => {
    test('the Tester tab is never a price', () => {
        const offers = shopOffers(GAME_DATA.shopItemDetailMap, '/items/cheese');
        expect(offers.map((offer) => offer.coins)).toEqual([150, null]);
    });
});

describe('combat discovery', () => {
    test('Seek and the finder read the same zones and tiers', () => {
        expect(getZonesThatDropItem('/items/cheese', GAME_DATA)).toEqual([
            { zoneHrid: '/actions/combat/farm', difficultyTier: 1, name: 'Farm' },
            { zoneHrid: '/actions/combat/farm', difficultyTier: 2, name: 'Farm' },
        ]);
        expect(combatZonesFor('/items/cheese', GAME_DATA)).toEqual([
            { zoneHrid: '/actions/combat/farm', name: 'Farm', tiers: [1, 2], isDungeon: false },
        ]);
    });
});

describe('craftRow', () => {
    const deps = { sell: () => null, nameOf: (hrid) => ITEMS[hrid]?.name || hrid };
    const data = {
        actionHrid: '/actions/cheesesmithing/cheese',
        totalItemsPerHour: 100,
        materialCostPerHour: 5000,
        totalTeaCostPerHour: 1000,
        materialCosts: [{ itemHrid: '/items/milk', baseAmount: 5, missingPrice: false }],
        teaCosts: [],
        baseRequirement: 1,
        effectiveRequirement: 1,
        skillLevel: 10,
    };

    test('materials and drinks per item made', () => {
        const row = craftRow(data, '/items/cheese', deps);
        expect(row.perItem).toEqual({ gross: 60, credit: 0, net: 60 });
        expect(row.secondsPerItem).toBe(36);
    });

    test('a locked recipe is listed, unpriced', () => {
        const row = craftRow({ ...data, baseRequirement: 50, effectiveRequirement: 50 }, '/items/cheese', deps);
        expect(row.locked).toMatch(/needs level 50/);
        expect(row.perItem).toBeNull();
    });

    test('an input priced only by a value-map estimate is incomplete; the estimate is shown as one', () => {
        const row = craftRow(
            { ...data, materialCosts: [{ itemHrid: '/items/milk', baseAmount: 5, estimatedPrice: true }] },
            '/items/cheese',
            deps
        );
        expect(row.incomplete).toMatch(/no live sell order for Milk/);
        expect(row.perItem).toBeNull();
        expect(row.estimate).toBe(60);
    });

    test('a tea priced only by a value-map estimate is incomplete too (tea rows carry no estimate flag)', () => {
        const teaCosts = [{ itemHrid: '/items/tea', missingPrice: false }];
        game.estimated.add('/items/tea');
        const row = craftRow({ ...data, teaCosts }, '/items/cheese', deps);
        expect(row.incomplete).toMatch(/no live sell order for Tea/);
        expect(row.perItem).toBeNull();
        expect(row.estimate).toBe(60);
        game.estimated.delete('/items/tea');
        expect(craftRow({ ...data, teaCosts }, '/items/cheese', deps).perItem.net).toBe(60);
    });

    test('an upgrade input priced as crafted is bought here at its live price, not left as an estimate', () => {
        // 1 Gem (crafted at 200, live 300) + 5 Milk per action; 100 actions an hour
        const upgrade = {
            ...data,
            materialCostPerHour: 25000,
            materialCosts: [
                {
                    itemHrid: '/items/gem',
                    amount: 1,
                    askPrice: 200,
                    totalCost: 200,
                    estimatedPrice: true,
                    isUpgradeItem: true,
                    isCrafted: true,
                },
                { itemHrid: '/items/milk', baseAmount: 5, amount: 5, askPrice: 10, totalCost: 50 },
            ],
        };
        const row = craftRow(upgrade, '/items/cheese', deps);
        expect(row.incomplete).toBeUndefined();
        // (300 + 50) × 100 + 1000 tea, over 100 items an hour
        expect(row.perItem.gross).toBeCloseTo(360);
        game.noPrice.add('/items/gem');
        expect(craftRow(upgrade, '/items/cheese', deps).incomplete).toMatch(/no live sell order for Gem/);
    });

    test('an upgrade input whose craft bill is partial is still bought at its live price', () => {
        // The calculator flags a crafted upgrade input missing when its own craft bill left an input unpriced
        // (getProductionCostDetailed partial): a lower bound, which is why it came out cheaper than the market
        const upgrade = {
            ...data,
            materialCostPerHour: 25000,
            materialCosts: [
                {
                    itemHrid: '/items/gem',
                    amount: 1,
                    askPrice: 200,
                    totalCost: 200,
                    estimatedPrice: true,
                    missingPrice: true,
                    isUpgradeItem: true,
                    isCrafted: true,
                },
                { itemHrid: '/items/milk', baseAmount: 5, amount: 5, askPrice: 10, totalCost: 50 },
            ],
        };
        const row = craftRow(upgrade, '/items/cheese', deps);
        expect(row.incomplete).toBeUndefined();
        expect(row.perItem.gross).toBeCloseTo(360);
        // With no live order the partial craft bill is all there is: still no price
        game.noPrice.add('/items/gem');
        expect(craftRow(upgrade, '/items/cheese', deps).incomplete).toMatch(/no price for Gem/);
    });

    test('an Iron Cow craft shows its time but no market cost', () => {
        const row = craftRow(data, '/items/cheese', { ...deps, ironCow: true });
        expect(row.incomplete).toMatch(/Iron Cow/);
        expect(row.perItem).toBeNull();
        expect(row.secondsPerItem).toBe(36);
    });

    test('an unpriced material makes the row incomplete, not cheap', () => {
        const row = craftRow(
            { ...data, materialCosts: [{ itemHrid: '/items/milk', baseAmount: 5, missingPrice: true }] },
            '/items/cheese',
            deps
        );
        expect(row.incomplete).toMatch(/Milk/);
        expect(row.perItem).toBeNull();
    });
});

describe('containerRow', () => {
    const deps = {
        sourcePrice: (hrid) => (BUY[hrid] ? { price: BUY[hrid], from: 'market' } : null),
        sell: (hrid) =>
            hrid === '/items/coin'
                ? [{ itemHrid: hrid, units: 1, unit: 1 }]
                : SELL[hrid]
                  ? [{ itemHrid: hrid, units: 1, unit: SELL[hrid] * TAX }]
                  : null,
        nameOf: (hrid) => ITEMS[hrid]?.name || hrid,
        ironCow: false,
    };

    test('a dungeon chest is charged its chest key; other contents are credited after tax, coins at face', () => {
        const drops = GAME_DATA.openableLootDropMap['/items/pirate_chest'];
        const row = containerRow('/items/pirate_chest', drops, '/items/cheese', 1.5, deps);
        // (1000 chest + 500 key) / 1.5 cheese; credit (10 milk × 9.8 + 100 coins) / 1.5
        expect(row.perItem.gross).toBeCloseTo(1000);
        expect(row.perItem.credit).toBeCloseTo((10 * 10 * TAX + 100) / 1.5);
        expect(row.purchase).toEqual({ waits: false, hrid: '/items/pirate_chest', ask: 1000, perItem: 1 / 1.5 });
        expect(row.detail).toMatch(/Pirate Chest Key/);
    });

    test('a chest whose key has no price is incomplete', () => {
        game.keyPrice = null;
        const drops = GAME_DATA.openableLootDropMap['/items/pirate_chest'];
        expect(containerRow('/items/pirate_chest', drops, '/items/cheese', 1.5, deps).incomplete).toMatch(/Key/);
    });

    test('the chest names its own key (openKeyItemHrid) even when nobody sells the chest', () => {
        const row = containerRow('/items/odd_chest', [], '/items/cheese', 1, {
            ...deps,
            keyOf: () => '/items/pirate_chest_key',
        });
        expect(row.incomplete).toMatch(/not for sale/);
        expect(row.detail).toBe('1 per open + Pirate Chest Key');
    });

    test('per open on the real Chimerical Chest: both essence lines together, ~750', () => {
        const drops = DUNGEON_CRAFT_GAME_DATA.openableLootDropMap['/items/chimerical_chest'];
        const perOpen = (hrid) =>
            drops.filter((drop) => drop.itemHrid === hrid).reduce((sum, drop) => sum + expectedUnits(drop), 0);
        // 1 × avg(400, 800) + 0.05 × avg(2000, 4000)
        expect(perOpen('/items/chimerical_essence')).toBe(750);
        // Sunstone: 0.5 × 1
        expect(perOpen('/items/sunstone')).toBe(0.5);
    });

    test('a container nobody sells is incomplete', () => {
        const drops = GAME_DATA.openableLootDropMap['/items/mystery_crate'];
        const row = containerRow('/items/mystery_crate', drops, '/items/cheese', 1, deps);
        expect(row.incomplete).toMatch(/not for sale/);
        expect(row.perItem).toBeNull();
    });
});

describe('token shop lines', () => {
    const nameOf = (hrid) => hrid.split('/').pop().replace(/_/g, ' ');
    // The real line: Griffin Leather for 600 Chimerical Tokens (dungeon-craft-inputs.js)
    const griffin = { units: 1, costs: [{ itemHrid: '/items/chimerical_token', count: 600 }] };

    test('priced through the token value the tooltip uses, and the row says it is a value', () => {
        game.tokenValues['/items/chimerical_token'] = { value: 40, itemHrid: '/items/chimerical_essence' };
        const row = tokenShopRow(griffin, { nameOf });
        expect(row.incomplete).toBeUndefined();
        expect(row.perItem).toEqual({ gross: 24000, credit: 0, net: 24000 });
        expect(row.detail).toMatch(/tokens valued, not coins: chimerical token at 40 \(chimerical essence\)/);
    });

    test('a token nothing prices is incomplete, never 0', () => {
        const row = tokenShopRow(griffin, { nameOf });
        expect(row.perItem).toBeNull();
        expect(row.incomplete).toBe('no value for chimerical token');
        expect(evaluateRow(row, 5).total).toBeNull();
    });

    test('a currency that is not a dungeon token is not priced, even beside a priced one', () => {
        game.tokenValues['/items/chimerical_token'] = { value: 40, itemHrid: '/items/chimerical_essence' };
        const row = tokenShopRow(
            { units: 1, costs: [...griffin.costs, { itemHrid: '/items/task_token', count: 1 }] },
            { nameOf }
        );
        expect(row.perItem).toBeNull();
        expect(row.incomplete).toBe('no value for task token');
    });

    test('a token valued only by an estimate is incomplete, the figure shown as an estimate', () => {
        game.tokenValues['/items/chimerical_token'] = { value: 40, itemHrid: '/items/x', estimated: true };
        const row = tokenShopRow({ units: 2, costs: griffin.costs }, { nameOf });
        expect(row.perItem).toBeNull();
        expect(row.incomplete).toMatch(/estimate/);
        expect(row.estimate).toBe(12000);
    });

    test('coins and tokens on one line add up; an Iron Cow gets no market-based token value', () => {
        game.tokenValues['/items/chimerical_token'] = { value: 40, itemHrid: '/items/chimerical_essence' };
        const mixed = { units: 1, costs: [...griffin.costs, { itemHrid: '/items/coin', count: 1000 }] };
        expect(tokenShopRow(mixed, { nameOf }).perItem.net).toBe(25000);
        expect(tokenShopRow(mixed, { nameOf, ironCow: true }).perItem).toBeNull();
    });

    test('in the finder, a priced token line is a costed Shop row', async () => {
        game.tokenValues['/items/pirate_token'] = { value: 10, itemHrid: '/items/pirate_essence' };
        const { rows } = await findItemRoutes('/items/cheese');
        expect(rows.filter((row) => row.kind === 'shop').map((row) => row.perItem?.net)).toEqual([150, 300]);
    });
});

describe('Processing routes', () => {
    test('the raw items Processing turns into an item, read the way the gathering calculator reads them', () => {
        expect([...processingSources('/items/cheese', GAME_DATA.actionDetailMap)]).toEqual(['/items/milk']);
        expect(processingSources('/items/milk', GAME_DATA.actionDetailMap).size).toBe(0);
    });

    test('with Processing Tea, a gathering action that drops only Milk is a Cheese route, costed', async () => {
        game.processing = 0.1;
        const { rows } = await findItemRoutes('/items/cheese');
        const goat = byLabel(rows, 'gather', 'Goat · Processing Milk');
        // 200 milk an hour, 10% processed: 20 milk into 10 cheese; 180 milk sold
        expect(goat.locked).toBeUndefined();
        expect(goat.incomplete).toBeNull();
        expect(goat.perItem.gross).toBeCloseTo(300 / 10);
        expect(goat.perItem.credit).toBeCloseTo((180 * Math.floor(10 * TAX)) / 10);
        expect(goat.secondsPerItem).toBeCloseTo(3600 / 10);
    });

    test('an action that drops Cheese and Milk stays one row, its Processing cheese counted in', async () => {
        game.processing = 0.1;
        const { rows } = await findItemRoutes('/items/cheese');
        const cows = rows.filter((row) => row.kind === 'gather' && row.label.startsWith('Cow'));
        expect(cows.map((row) => row.label)).toEqual(['Cow']);
        // 10 dropped + 5 processed an hour
        expect(cows[0].secondsPerItem).toBeCloseTo(3600 / 15);
    });

    test('without a Processing chance the route is listed, locked, never costed', async () => {
        const { rows } = await findItemRoutes('/items/cheese');
        const goat = byLabel(rows, 'gather', 'Goat · Processing Milk');
        expect(goat.locked).toMatch(/Processing Tea/);
        expect(goat.perItem).toBeNull();
        expect(
            sortRows(
                rows.map((row) => ({ ...row, evaluation: evaluateRow(row, 1) })),
                'cost'
            ).at(-1).locked
        ).toBeTruthy();
    });
});

describe('findItemRoutes', () => {
    test('every source kind for an item that has them all', async () => {
        const { rows, combat, ironCow, tradable } = await findItemRoutes('/items/cheese');
        expect(ironCow).toBe(false);
        expect(tradable).toBe(true);
        expect(byLabel(rows, 'buy').perItem.net).toBe(100);
        expect(rows.filter((row) => row.kind === 'shop').map((row) => row.perItem?.net ?? row.incomplete)).toEqual([
            150,
            'no value for pirate token',
        ]);
        expect(byLabel(rows, 'craft').perItem.net).toBe(60);
        const cow = byLabel(rows, 'gather', 'Cow');
        // 200 drinks / 100 actions / 0.1 cheese = 20; credit 1 milk × 10 after tax per action / 0.1
        expect(cow.perItem.gross).toBeCloseTo(20);
        // A milk sells at 10, and the game pays floor(10 * 0.96) = 9 a unit, not 9.6
        expect(cow.perItem.credit).toBeCloseTo(10 * Math.floor(10 * TAX));
        expect(cow.secondsPerItem).toBeCloseTo(360);
        expect(byLabel(rows, 'gather', 'Dragon').locked).toMatch(/needs level 90/);
        expect(byLabel(rows, 'alchemy', 'Transmute Gem').perItem.net).toBeGreaterThan(0);
        expect(byLabel(rows, 'alchemy', 'Decompose Old Sword').perItem.net).toBeCloseTo(125);
        expect(byLabel(rows, 'container', 'Open Pirate Chest').perItem).not.toBeNull();
        expect(byLabel(rows, 'container', 'Open Mystery Crate').incomplete).toMatch(/not for sale/);
        expect(combat).toHaveLength(1);
    });

    test('a market Buy side that is only a value-map estimate is incomplete', async () => {
        game.estimated.add('/items/cheese');
        const { rows } = await findItemRoutes('/items/cheese');
        expect(byLabel(rows, 'buy').incomplete).toBe('no live sell order');
        expect(byLabel(rows, 'buy').perItem).toBeNull();
    });

    test('a bid Buy side with no bid says no live buy order, not no live sell order', async () => {
        game.pricingBuy = 'bid';
        game.estimated.add('/items/cheese');
        try {
            const { rows } = await findItemRoutes('/items/cheese');
            expect(byLabel(rows, 'buy').incomplete).toBe('no live buy order (bid)');
        } finally {
            game.pricingBuy = 'ask';
        }
    });

    test('a Buy side on the bid waits for a seller: time unknown', async () => {
        game.pricingBuy = 'bid';
        const { rows } = await findItemRoutes('/items/cheese');
        expect(byLabel(rows, 'buy').secondsPerItem).toBeNull();
        expect(byLabel(rows, 'buy').purchase.waits).toBe(true);
    });

    test('recipes are costed one step: the upgrade input bought, no crafting chain time', async () => {
        await findItemRoutes('/items/cheese');
        expect(game.profitOptions).toMatchObject({ keepSellTax: true, upgradeItemOwned: true });
    });

    test('a source bought on the bid waits too: alchemy and container rows are not timed or walked', async () => {
        game.pricingBuy = 'bid';
        const { rows } = await findItemRoutes('/items/cheese');
        for (const row of [
            byLabel(rows, 'alchemy', 'Transmute Gem'),
            byLabel(rows, 'container', 'Open Pirate Chest'),
        ]) {
            expect(row.secondsPerItem).toBeNull();
            expect(row.purchase.waits).toBe(true);
            const quote = vi.fn(() => ({ feasible: false, unpriced: true }));
            const result = evaluateRow(row, 1000, quote);
            expect(quote).not.toHaveBeenCalled();
            expect(result.total).toBeCloseTo(row.perItem.net * 1000);
            expect(result.note).toMatch(/fills as sellers come/);
        }
    });

    test('a source only the coin shop sells is priced into the alchemy calculators', async () => {
        // A new map, as a game patch would bring: the shop index is kept per map
        const shops = GAME_DATA.shopItemDetailMap;
        GAME_DATA.shopItemDetailMap = {
            ...shops,
            '/shop_items/gem': { itemHrid: '/items/gem', costs: [{ itemHrid: '/items/coin', count: 250 }] },
        };
        game.noPrice.add('/items/gem');
        try {
            const { rows } = await findItemRoutes('/items/cheese');
            const row = byLabel(rows, 'alchemy', 'Transmute Gem');
            expect(row.perItem).not.toBeNull();
            expect(row.detail).toMatch(/\(shop\)/);
            expect(row.purchase).toBeNull();
        } finally {
            GAME_DATA.shopItemDetailMap = shops;
        }
    });

    test('a drink priced only by a value-map estimate makes a gather route incomplete', async () => {
        game.drinks = [{ itemHrid: '/items/tea' }];
        let cow = byLabel((await findItemRoutes('/items/cheese')).rows, 'gather', 'Cow');
        expect(cow.perItem).not.toBeNull();
        game.estimated.add('/items/tea');
        cow = byLabel((await findItemRoutes('/items/cheese')).rows, 'gather', 'Cow');
        expect(cow.incomplete).toMatch(/no live sell order for Tea/);
        expect(cow.perItem).toBeNull();
        expect(cow.estimate).toBeCloseTo(20 - 10 * Math.floor(10 * TAX));
    });

    test('an output priced only by an estimate is credited 0 and the row says so (gather, alchemy, chest)', async () => {
        let { rows } = await findItemRoutes('/items/cheese');
        for (const row of [
            byLabel(rows, 'gather', 'Cow'),
            byLabel(rows, 'alchemy', 'Transmute Gem'),
            byLabel(rows, 'container', 'Open Pirate Chest'),
        ]) {
            expect(row.unquotedCredit).toBe(false);
        }
        const quoted = byLabel(rows, 'gather', 'Cow').perItem.credit;
        game.estimated.add('/items/milk');
        ({ rows } = await findItemRoutes('/items/cheese'));
        for (const row of [
            byLabel(rows, 'gather', 'Cow'),
            byLabel(rows, 'alchemy', 'Transmute Gem'),
            byLabel(rows, 'container', 'Open Pirate Chest'),
        ]) {
            expect(row.unquotedCredit).toBe(true);
            expect(row.perItem).not.toBeNull();
        }
        // The credit stays 0 for it: the shared rule is unchanged
        expect(byLabel(rows, 'gather', 'Cow').perItem.credit).toBeLessThan(quoted);
        expect(byLabel(rows, 'gather', 'Cow').perItem.credit).toBe(0);
    });

    test('an estimated target is not an unquoted credit: it is kept, never sold', async () => {
        game.estimated.add('/items/cheese');
        const { rows } = await findItemRoutes('/items/cheese');
        expect(byLabel(rows, 'gather', 'Cow').unquotedCredit).toBe(false);
        expect(byLabel(rows, 'container', 'Open Pirate Chest').unquotedCredit).toBe(false);
    });

    test('an Iron Cow gets no market row, and bought sources are unpriced', async () => {
        game.ironCow = true;
        const { rows, ironCow } = await findItemRoutes('/items/cheese');
        expect(ironCow).toBe(true);
        expect(byLabel(rows, 'buy')).toBeUndefined();
        expect(byLabel(rows, 'alchemy', 'Transmute Gem').incomplete).toMatch(/Iron Cow/);
        expect(byLabel(rows, 'craft').incomplete).toMatch(/Iron Cow/);
        expect(byLabel(rows, 'gather', 'Cow').incomplete).toMatch(/Iron Cow/);
        expect(byLabel(rows, 'gather', 'Cow').secondsPerItem).toBeCloseTo(360);
        // The coin shop still sells to an Iron Cow
        expect(byLabel(rows, 'shop').perItem.net).toBe(150);
    });

    test('an untradable item has no market row', async () => {
        const { rows, tradable } = await findItemRoutes('/items/bound_cheese');
        expect(tradable).toBe(false);
        expect(rows).toEqual([]);
    });

    test('an item no source covers comes back empty, and nothing is priced for it', async () => {
        game.noPrice.add('/items/nothing');
        const { rows, combat } = await findItemRoutes('/items/nothing');
        expect(rows.filter((row) => row.perItem)).toEqual([]);
        expect(combat).toEqual([]);
        expect(game.profitCalls).toBe(0);
    });

    test('a cancelled build returns null', async () => {
        expect(await findItemRoutes('/items/cheese', { cancelled: () => true })).toBeNull();
    });
});

describe('an Iron Cow never takes a market price into a coin-shop route', () => {
    const SHOP_GEM = {
        '/shop_items/gem': { itemHrid: '/items/gem', costs: [{ itemHrid: '/items/coin', count: 250 }] },
    };
    const SHOP_SWORD = {
        '/shop_items/old_sword': { itemHrid: '/items/old_sword', costs: [{ itemHrid: '/items/coin', count: 80 }] },
    };
    const SHOP_CHEST = {
        '/shop_items/pirate_chest': {
            itemHrid: '/items/pirate_chest',
            costs: [{ itemHrid: '/items/coin', count: 900 }],
        },
    };

    /** Run with extra coin-shop offers (a new map, as a patch brings: the shop index is kept per map) */
    async function withShop(offers, run) {
        const shops = GAME_DATA.shopItemDetailMap;
        GAME_DATA.shopItemDetailMap = { ...shops, ...offers };
        try {
            return await run();
        } finally {
            GAME_DATA.shopItemDetailMap = shops;
        }
    }

    /** One transmute result as the calculator weighs it, with a catalyst and tea if given */
    const setup = ({ success = 0.5, catalyst = null, tea = null, catalystPerHour = 0 } = {}) => ({
        actionsPerHour: 100,
        successRate: success,
        requirementCosts: [
            { itemHrid: '/items/gem', count: 1 },
            { itemHrid: '/items/coin', costPerAction: 20 },
        ],
        catalystCostPerHour: catalystPerHour,
        totalTeaCostPerHour: tea ? 500 : 0,
        winningCatalystHrid: catalyst,
        winningTeaUsed: Boolean(tea),
        consumableCosts: tea ? [{ itemHrid: tea }] : [],
        dropRevenues: [],
    });

    test('a coin-shop source with unsold outputs: no credit, and the row says so', async () => {
        await withShop(SHOP_GEM, async () => {
            // Standard: milk (bid 10) is credited after tax; the same inputs, so the same figures as ever
            let row = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Transmute Gem');
            // (250 + 20 × 100 / 100) / 0.5 cheese; credit 1 milk × 10 × TAX / 0.5
            expect(row.perItem.gross).toBeCloseTo(540);
            expect(row.perItem.credit).toBeCloseTo(2 * Math.floor(10 * TAX));
            expect(row.noMarketCredit).toBeUndefined();

            game.ironCow = true;
            const result = await findItemRoutes('/items/cheese');
            row = byLabel(result.rows, 'alchemy', 'Transmute Gem');
            expect(row.detail).toMatch(/\(shop\)/);
            // The coin shop price and the action's own coins stay; the milk it cannot sell is not credited
            expect(row.perItem.gross).toBeCloseTo(540);
            expect(row.perItem.credit).toBe(0);
            expect(row.perItem.net).toBeCloseTo(540);
            expect(row.partialCredit).toBe(true);
            expect(row.noMarketCredit).toBe(true);
            expect(row.unquotedCredit).toBe(false);
            expect(result.ironCowValuation).toBe('market');
        });
    });

    test('a valuation the player chose is real coins: the vendor value credits the output, untaxed', async () => {
        await withShop(SHOP_GEM, async () => {
            game.ironCow = true;
            game.valuation = 'vendor';
            game.ironValues = { '/items/milk': 8 };
            const result = await findItemRoutes('/items/cheese');
            const row = byLabel(result.rows, 'alchemy', 'Transmute Gem');
            // 1 milk × 8 per attempt / 0.5 cheese; no tax: there is no market
            expect(row.perItem.credit).toBeCloseTo(16);
            expect(row.perItem.net).toBeCloseTo(540 - 16);
            expect(row.partialCredit).toBe(false);
            expect(row.noMarketCredit).toBeUndefined();
            expect(result.ironCowValuation).toBe('vendor');
        });
    });

    test('a decompose source: the shop price stands, no output but the target to credit', async () => {
        await withShop(SHOP_SWORD, async () => {
            game.ironCow = true;
            const row = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Decompose Old Sword');
            // (80 + 50 × 100 / 100) / 2 cheese
            expect(row.perItem.net).toBeCloseTo(65);
            expect(row.perItem.credit).toBe(0);
            expect(row.partialCredit).toBe(false);
        });
    });

    test('a decompose source: a bonus drop it cannot sell is not credited, and the row says so', async () => {
        await withShop(SHOP_SWORD, async () => {
            const original = game.candidates;
            game.candidates = (type) =>
                type === 'decompose'
                    ? [
                          {
                              actionsPerHour: 100,
                              successRate: 0.5,
                              requirementCosts: [
                                  { itemHrid: '/items/old_sword', count: 1 },
                                  { itemHrid: '/items/coin', costPerAction: 50 },
                              ],
                              catalystCostPerHour: 0,
                              totalTeaCostPerHour: 0,
                              dropRevenues: [{ itemHrid: '/items/milk', isEssence: true, dropsPerHour: 100 }],
                          },
                      ]
                    : [];
            try {
                let row = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Decompose Old Sword');
                // Standard: 1 milk per sword at 10 after tax comes off the 130 spend, over 2 cheese
                expect(row.perItem.credit).toBeCloseTo(Math.floor(10 * TAX) / 2);
                game.ironCow = true;
                row = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Decompose Old Sword');
                expect(row.perItem.credit).toBe(0);
                expect(row.perItem.net).toBeCloseTo(65);
                expect(row.noMarketCredit).toBe(true);
            } finally {
                game.candidates = original;
            }
        });
    });

    test('a catalyst or tea only the market prices is not offered; a plain setup is, and a valued one is', async () => {
        await withShop(SHOP_GEM, async () => {
            game.candidates = (type) =>
                type === 'transmute'
                    ? [
                          setup(),
                          setup({ success: 0.8, catalyst: '/items/prime', catalystPerHour: 100 }),
                          setup({ success: 0.9, tea: '/items/tea' }),
                      ]
                    : [];
            // Standard: the catalyst setup wins on net (more cheese per gem), as before
            let row = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Transmute Gem');
            const standardNet = row.perItem.net;
            expect(standardNet).toBeLessThan(540);

            // Iron Cow, no off-market value for either: only the plain setup, the market catalyst never enters
            game.ironCow = true;
            row = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Transmute Gem');
            expect(row.perItem.gross).toBeCloseTo(540);
            expect(row.perItem.net).toBeCloseTo(540);

            // A vendor value alone does not make the catalyst one an Iron Cow can get: still the plain setup
            game.valuation = 'vendor';
            game.ironValues = { '/items/prime': 5, '/items/milk': 8 };
            row = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Transmute Gem');
            expect(row.perItem.gross).toBeCloseTo(540);

            // Held in the bag, with a value: that setup is a real choice again
            game.inventory = [
                {
                    itemHrid: '/items/prime',
                    count: 3,
                    enhancementLevel: 0,
                    itemLocationHrid: '/item_locations/inventory',
                },
            ];
            row = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Transmute Gem');
            expect(row.perItem.gross).toBeLessThan(540);

            // Not held, but an Iron Cow can craft it: counts too
            game.inventory = [];
            game.craftable = new Set(['/items/prime']);
            row = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Transmute Gem');
            expect(row.perItem.gross).toBeLessThan(540);
        });
    });

    test('every setup needs a market-only input: incomplete, with the time it would take', async () => {
        await withShop(SHOP_GEM, async () => {
            game.candidates = (type) =>
                type === 'transmute' ? [setup({ success: 0.8, catalyst: '/items/prime', catalystPerHour: 100 })] : [];
            const standard = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Transmute Gem');
            expect(standard.perItem).not.toBeNull();
            game.ironCow = true;
            const row = byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Transmute Gem');
            expect(row.incomplete).toBe('Iron Cow: every setup needs a catalyst or tea it cannot buy');
            expect(row.perItem).toBeNull();
            expect(row.secondsPerItem).toBeCloseTo(standard.secondsPerItem);
            expect(row.secondsPerItem).toBeGreaterThan(0);
            // Valued at vendor, but neither held nor craftable: still left out
            game.valuation = 'vendor';
            game.ironValues = { '/items/prime': 5, '/items/milk': 8 };
            expect(
                (await findItemRoutes('/items/cheese')).rows.find((r) => r.label === 'Transmute Gem').perItem
            ).toBeNull();
        });
    });

    test('a source with no coin-shop offer is incomplete for an Iron Cow, with no time', async () => {
        game.ironCow = true;
        const { rows } = await findItemRoutes('/items/cheese');
        for (const label of ['Transmute Gem', 'Decompose Old Sword']) {
            const row = byLabel(rows, 'alchemy', label);
            expect(row.incomplete).toBe('Iron Cow: no market prices');
            expect(row.perItem).toBeNull();
        }
        expect(byLabel(rows, 'container', 'Open Pirate Chest').incomplete).toBe('Iron Cow: no market prices');
    });

    test('a coin-shop chest with no key: coins credited, other contents not', async () => {
        ITEMS['/items/plain_chest'] = { name: 'Plain Chest' };
        GAME_DATA.openableLootDropMap['/items/plain_chest'] = GAME_DATA.openableLootDropMap['/items/pirate_chest'];
        try {
            await withShop(
                {
                    '/shop_items/plain_chest': {
                        itemHrid: '/items/plain_chest',
                        costs: [{ itemHrid: '/items/coin', count: 900 }],
                    },
                },
                async () => {
                    game.ironCow = true;
                    const row = byLabel((await findItemRoutes('/items/cheese')).rows, 'container', 'Open Plain Chest');
                    // 900 / 1.5 cheese; 100 coins / 1.5 credited, the milk not
                    expect(row.perItem.gross).toBeCloseTo(600);
                    expect(row.perItem.credit).toBeCloseTo(100 / 1.5);
                    expect(row.partialCredit).toBe(true);
                    expect(row.noMarketCredit).toBe(true);
                }
            );
        } finally {
            delete ITEMS['/items/plain_chest'];
            delete GAME_DATA.openableLootDropMap['/items/plain_chest'];
        }
    });

    test('a coin-shop chest with a key: the key counts only at a value the player chose', async () => {
        const chest = ITEMS['/items/pirate_chest'];
        chest.openKeyItemHrid = '/items/pirate_chest_key';
        try {
            await withShop(SHOP_CHEST, async () => {
                // Standard: the market's key price (500) goes in, as ever
                let row = byLabel((await findItemRoutes('/items/cheese')).rows, 'container', 'Open Pirate Chest');
                expect(row.perItem.gross).toBeCloseTo((900 + 500) / 1.5);

                game.ironCow = true;
                row = byLabel((await findItemRoutes('/items/cheese')).rows, 'container', 'Open Pirate Chest');
                expect(row.incomplete).toBe('Iron Cow: cannot buy Pirate Chest Key');
                expect(row.perItem).toBeNull();

                game.valuation = 'vendor';
                game.ironValues = { '/items/pirate_chest_key': 40, '/items/milk': 2 };
                // A vendor value for a key it neither holds nor can make does not buy the key
                row = byLabel((await findItemRoutes('/items/cheese')).rows, 'container', 'Open Pirate Chest');
                expect(row.incomplete).toBe('Iron Cow: cannot buy Pirate Chest Key');
                game.inventory = [
                    {
                        itemHrid: '/items/pirate_chest_key',
                        count: 1,
                        enhancementLevel: 0,
                        itemLocationHrid: '/item_locations/inventory',
                    },
                ];
                row = byLabel((await findItemRoutes('/items/cheese')).rows, 'container', 'Open Pirate Chest');
                expect(row.perItem.gross).toBeCloseTo((900 + 40) / 1.5);
                // 10 milk × 2 + 100 coins, over 1.5 cheese
                expect(row.perItem.credit).toBeCloseTo(120 / 1.5);
                expect(row.partialCredit).toBe(false);
                expect(row.noMarketCredit).toBeUndefined();
            });
        } finally {
            delete chest.openKeyItemHrid;
        }
    });

    test('a chest that is not the coin shop stays unpriced for an Iron Cow', async () => {
        game.ironCow = true;
        expect(
            byLabel((await findItemRoutes('/items/cheese')).rows, 'container', 'Open Mystery Crate').incomplete
        ).toBe('Iron Cow: no market prices');
    });

    describe('a price the player typed in is not a market price', () => {
        /** A transmute of Gem whose bonus drop (tea) is a second output beside milk */
        const twoOutputs = () => {
            game.candidates = (type) =>
                type === 'transmute'
                    ? [
                          {
                              ...setup(),
                              dropRevenues: [{ itemHrid: '/items/tea', isEssence: true, dropsPerHour: 100 }],
                          },
                      ]
                    : [];
        };
        const gemRow = async () => byLabel((await findItemRoutes('/items/cheese')).rows, 'alchemy', 'Transmute Gem');

        test('market valuation: an output with a custom sell price is credited, another without is not', async () => {
            await withShop(SHOP_GEM, async () => {
                twoOutputs();
                game.ironCow = true;
                let row = await gemRow();
                expect(row.perItem.credit).toBe(0);
                expect(row.noMarketCredit).toBe(true);

                game.custom = { '/items/milk:sell': 8 };
                row = await gemRow();
                // 1 milk × 8 per attempt / 0.5 cheese, untaxed; the tea still carries nothing
                expect(row.perItem.credit).toBeCloseTo(16);
                expect(row.partialCredit).toBe(true);
                // Not "no credit": one output is credited, so the row only says some are unpriced
                expect(row.noMarketCredit).toBeUndefined();
            });
        });

        test('only the side the route uses counts: a custom buy price does not credit a sale', async () => {
            await withShop(SHOP_GEM, async () => {
                game.ironCow = true;
                game.custom = { '/items/milk:buy': 8 };
                const row = await gemRow();
                expect(row.perItem.credit).toBe(0);
            });
        });

        test('a catalyst or a tea with a custom buy price is a setup the Iron Cow can take', async () => {
            await withShop(SHOP_GEM, async () => {
                game.candidates = (type) =>
                    type === 'transmute'
                        ? [
                              setup(),
                              setup({ success: 0.8, catalyst: '/items/prime', catalystPerHour: 100 }),
                              setup({ success: 0.9, tea: '/items/tea' }),
                          ]
                        : [];
                game.ironCow = true;
                expect((await gemRow()).perItem.gross).toBeCloseTo(540);
                game.custom = { '/items/prime:buy': 5 };
                const withCatalyst = (await gemRow()).perItem.gross;
                expect(withCatalyst).toBeLessThan(540);
                game.custom = { '/items/tea:buy': 5 };
                expect((await gemRow()).perItem.gross).toBeLessThan(withCatalyst);
                // A sell-side price says nothing about buying one
                game.custom = { '/items/tea:sell': 5, '/items/prime:sell': 5 };
                expect((await gemRow()).perItem.gross).toBeCloseTo(540);
            });
        });

        test('a chest key with a custom buy price is costed, with none the chest is incomplete', async () => {
            await withShop(SHOP_CHEST, async () => {
                game.ironCow = true;
                const open = async () =>
                    byLabel((await findItemRoutes('/items/cheese')).rows, 'container', 'Open Pirate Chest');
                expect((await open()).incomplete).toBe('Iron Cow: cannot buy Pirate Chest Key');
                game.custom = { '/items/pirate_chest_key:buy': 40 };
                const row = await open();
                expect(row.perItem.gross).toBeCloseTo((900 + 40) / 1.5);
                expect(row.incomplete).toBeUndefined();
            });
        });

        test('vendor valuation: the custom price wins over the vendor value', async () => {
            await withShop(SHOP_GEM, async () => {
                game.ironCow = true;
                game.valuation = 'vendor';
                game.ironValues = { '/items/milk': 8 };
                game.custom = { '/items/milk:sell': 3 };
                // 1 milk × 3 per attempt / 0.5 cheese
                expect((await gemRow()).perItem.credit).toBeCloseTo(6);
                game.custom = {};
                expect((await gemRow()).perItem.credit).toBeCloseTo(16);
            });
        });

        test('a Standard character ignores the Iron Cow path: custom prices change nothing here', async () => {
            await withShop(SHOP_GEM, async () => {
                game.custom = { '/items/milk:sell': 3 };
                const row = await gemRow();
                expect(row.perItem.credit).toBeCloseTo(2 * Math.floor(10 * TAX));
                expect(row.noMarketCredit).toBeUndefined();
            });
        });
    });
});
