/**
 * Enhance & decompose on the real calculators: only the game, the order book and the settings are stand-ins, so a field
 * read wrongly off the profit, alchemy or enhancement calculator shows here. The item is the game's own Cheese Boots.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    data: null,
    drinks: {},
    levels: {},
    stock: true,
    buffs: {},
    settings: {},
    prices: {},
    priceVersion: 0,
    character: 'c1',
}));

vi.mock('../../core/data-manager.js', () => {
    const impl = {
        characterData: {},
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data.itemDetailMap[hrid] || null,
        getActionDetails: (hrid) => game.data.actionDetailMap[hrid] || null,
        getSkills: () => Object.entries(game.levels).map(([skillHrid, level]) => ({ skillHrid, level, experience: 0 })),
        getEquipment: () => new Map(),
        getActionDrinkSlots: (type) => game.drinks[type] || [],
        getInventory: () =>
            Object.values(game.drinks)
                .flat()
                .map((drink) => ({ ...drink, count: 99, itemLocationHrid: '/item_locations/inventory' })),
        getHouseRooms: () => new Map(),
        getHouseRoomLevel: () => 0,
        getCurrentActions: () => [],
        getCurrentCharacterId: () => game.character,
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        on: () => {},
        off: () => {},
        get personalActionTypeBuffsMap() {
            return game.buffs;
        },
    };
    return {
        default: new Proxy(impl, {
            get: (target, key) => (key in target ? target[key] : () => (/Buff/.test(String(key)) ? 0 : undefined)),
        }),
    };
});
vi.mock('../../api/marketplace.js', () => ({
    default: {
        lastFetchTimestamp: 1,
        get priceVersion() {
            return game.priceVersion;
        },
        getPrice: (hrid, level = 0) => {
            const price = level ? null : game.prices[hrid];
            return price ? { ask: price, bid: price } : null;
        },
        getPriceTimestamp: () => Date.now(),
        getTradedAverage: () => null,
        isLoaded: () => true,
        getDataAge: () => 0,
        on: () => {},
        off: () => {},
        recordPriceReads: () => ({ stop: () => [] }),
        notePriceReads: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => game.settings[key],
        getSettingValue: (_key, fallback) => fallback,
        isFeatureEnabled: () => true,
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {}, register: () => () => {} },
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: () => null,
    getCustomPriceVersion: () => 0,
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        isInitialized: true,
        initialize: async () => true,
        getCachedValue: () => 0,
        calculateSingleContainer: () => 0,
        containerMissingCounts: new Map(),
    },
}));

const { enhanceDecomposeStateKey, rankEnhanceDecompose } = await import('./enhance-decompose.js');
const { default: alchemy } = await import('../market/alchemy-profit-calculator.js');
const { _resetProductionIndex } = await import('../../utils/production-index.js');

const BOOTS = '/items/cheese_boots';
const ESSENCE = '/items/enhancing_essence';
const TEA = '/items/catalytic_tea';

const boots = (over = {}) => ({
    hrid: BOOTS,
    name: 'Cheese Boots',
    isTradable: true,
    itemLevel: 1,
    sellPrice: 64,
    enhancementCosts: [
        { itemHrid: '/items/cheese', count: 2 },
        { itemHrid: '/items/coin', count: 12 },
    ],
    alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: '/items/cheese', count: 8 }] },
    equipmentDetail: { type: '/equipment_types/feet' },
    ...over,
});

beforeEach(() => {
    _resetProductionIndex();
    game.data = {
        actionDetailMap: {
            '/actions/alchemy/decompose': {
                hrid: '/actions/alchemy/decompose',
                type: '/action_types/alchemy',
                baseTimeCost: 20e9,
                levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
            },
            '/actions/cheesesmithing/cheese_boots': {
                hrid: '/actions/cheesesmithing/cheese_boots',
                name: 'Cheese Boots',
                type: '/action_types/cheesesmithing',
                levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 1 },
                baseTimeCost: 6e9,
                experienceGain: { skillHrid: '/skills/cheesesmithing', value: 8 },
                inputItems: [{ itemHrid: '/items/cheese', count: 8 }],
                outputItems: [{ itemHrid: BOOTS, count: 1 }],
            },
        },
        itemDetailMap: {
            '/items/coin': { hrid: '/items/coin', name: 'Coin' },
            '/items/cheese': { hrid: '/items/cheese', name: 'Cheese', itemLevel: 1, isTradable: true },
            [ESSENCE]: { hrid: ESSENCE, name: 'Enhancing Essence', isTradable: true },
            '/items/alchemy_essence': { hrid: '/items/alchemy_essence', name: 'Alchemy Essence', isTradable: true },
            '/items/small_artisans_crate': { hrid: '/items/small_artisans_crate', name: 'Crate', isOpenable: true },
            '/items/prime_catalyst': { hrid: '/items/prime_catalyst', name: 'Prime Catalyst', isTradable: true },
            [TEA]: {
                hrid: TEA,
                name: 'Catalytic Tea',
                consumableDetail: {
                    cooldownDuration: 300e9,
                    buffs: [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05, flatBoost: 0 }],
                },
            },
            [BOOTS]: boots(),
            // Decomposes but cannot be enhanced, so it is no row
            '/items/cheese_ring': { ...boots({ hrid: '/items/cheese_ring' }), enhancementCosts: null },
        },
        enhancementLevelTotalBonusMultiplierTable: [0],
        levelExperienceTable: { 100: 0, 101: 100 },
    };
    game.settings = {};
    game.drinks = {};
    game.levels = {
        '/skills/alchemy': 100,
        '/skills/enhancing': 100,
        '/skills/cheesesmithing': 100,
    };
    game.buffs = {};
    game.character = 'c1';
    game.prices = {
        [BOOTS]: 5000,
        '/items/cheese': 600,
        [ESSENCE]: 700,
        '/items/alchemy_essence': 200,
        '/items/prime_catalyst': 9_000_000,
        [TEA]: 100,
    };
});

const rank = async (levels = [5]) => (await rankEnhanceDecompose({ levels })) ?? [];
const at = (row, level) => row.entries.find((entry) => entry.level === level);

describe('what a level is worth', () => {
    test('is the calculator’s own figure for that level, enhancing essence growing with it, taxed once', async () => {
        const [row, ...others] = await rank([5, 10]);
        expect(others).toEqual([]);
        // The game’s formula: 2 × (0.5 + 0.1 × 1.05^itemLevel) × 2^level
        const essence = (level) => Math.round(2 * (0.5 + 0.1 * 1.05) * 2 ** level);
        const soldFor = (level) =>
            alchemy.calculateDecomposeProfit(BOOTS, level, false, null, null, 'none', null, { inputCost: 0 });
        for (const level of [5, 10]) {
            const { decompose } = at(row, level).best;
            const direct = soldFor(level);
            expect(direct.dropRevenues.find((drop) => drop.itemHrid === ESSENCE).count).toBe(essence(level));
            expect(decompose.onSuccess * decompose.successRate).toBeCloseTo(direct.incomePerAttempt, 6);
            expect(decompose.seconds).toBeCloseTo(3600 / direct.actionsPerHour, 6);
        }
        const taxed = (price) => soldFor(5).dropRevenues.find((drop) => drop.price === price);
        expect(taxed(700).revenuePerAttempt).toBeLessThan(39 * 700 * soldFor(5).successRate);
    });

    test('adds up: worth less the decompose, less the cost, over both steps', async () => {
        const { best } = at((await rank())[0], 5);
        const { piece, run, decompose } = best;
        expect(best.cost).toBeCloseTo(piece.cost + run.cost, 6);
        expect(run.seconds).toBeGreaterThan(12);
        expect(run.xp).toBeGreaterThan(0);
        expect(best.secondsPerUnit).toBeCloseTo(
            (piece.seconds || 0) + run.seconds + (run.extraCraftSeconds || 0) + decompose.seconds,
            6
        );
        expect(run.costStdDev).toBeGreaterThan(0);
        expect(run.costMinimum).toBeLessThan(run.cost);
    });
});

describe('every part of the decompose', () => {
    test('coins, catalyst and bonus drops add up to the calculator’s own profit', async () => {
        const { decompose, piece } = at((await rank())[0], 5).best;
        const direct = alchemy.calculateDecomposeProfit(BOOTS, 5, false, null, null, 'none', null, { inputCost: 0 });
        const coins = direct.requirementCosts.find((cost) => cost.itemHrid === '/items/coin').costPerAction;
        expect(piece.cost).toBeGreaterThan(0);
        expect(decompose.catalystHrid).toBeNull();
        expect(coins).toBeGreaterThan(0);
        expect(decompose.overhead).toBeCloseTo(coins, 6);
        expect(decompose.bonus).toBeGreaterThan(0);
        expect(
            decompose.onSuccess * decompose.successRate + decompose.bonus - decompose.catalyst - decompose.overhead
        ).toBeCloseTo(direct.profitPerHour / direct.actionsPerHour, 4);
    });

    test('teaches what the drinks add only when they are drunk', async () => {
        const WISDOM = '/items/wisdom_tea';
        game.data.itemDetailMap[WISDOM] = {
            hrid: WISDOM,
            name: 'Wisdom Tea',
            consumableDetail: {
                cooldownDuration: 300e9,
                buffs: [{ typeHrid: '/buff_types/wisdom', ratioBoost: 0, flatBoost: 0.12 }],
            },
        };
        const xp = async () => at((await rank())[0], 5).variants.map(({ decompose }) => decompose);
        const plain = Math.max(...(await xp()).map((choice) => choice.xp));
        game.drinks['/action_types/alchemy'] = [{ itemHrid: WISDOM }];
        game.prices[WISDOM] = 1;
        const drunk = (await xp()).filter((choice) => choice.usesTea);
        expect(Math.max(...drunk.map((choice) => choice.xp))).toBeCloseTo(plain * 1.12, 6);
        // No price, so it is rated without them
        delete game.prices[WISDOM];
        const without = await xp();
        expect(without.some((choice) => choice.usesTea)).toBe(false);
        expect(Math.max(...without.map((choice) => choice.xp))).toBeCloseTo(plain, 6);
    });
});

describe('protection', () => {
    const runs = async (level = 8) => at((await rank([level]))[0], level).variants.map((variant) => variant.run);

    test('is rated on more plans than the cheapest', async () => {
        expect(new Set((await runs()).map((entry) => entry.protectFrom)).size).toBeGreaterThan(1);
    });

    test('is never copies you cannot make', async () => {
        // Far cheaper to make than to buy
        game.prices[BOOTS] = 900_000;
        expect((await runs()).some((entry) => entry.selfCopyCrafts > 0)).toBe(true);
        game.levels['/skills/cheesesmithing'] = 1;
        game.data.actionDetailMap['/actions/cheesesmithing/cheese_boots'].levelRequirement.level = 50;
        const bought = await runs();
        expect(bought.length).toBeGreaterThan(0);
        expect(bought.some((entry) => entry.selfCopyCrafts > 0)).toBe(false);
    });

    test('that the coin shop sells is not a market buy', async () => {
        game.levels['/skills/cheesesmithing'] = 1;
        game.data.actionDetailMap['/actions/cheesesmithing/cheese_boots'].levelRequirement.level = 50;
        const protects = ({ run }) => run.protectFrom > 0 && run.protectionItemHrid === BOOTS && run.protections > 0;
        const variants = async () => at((await rank([8]))[0], 8).variants.filter(protects);
        const market = await variants();
        expect(market.length).toBeGreaterThan(0);
        expect(market.every((variant) => variant.copies > 1)).toBe(true);
        game.data.shopItemDetailMap = {
            '/shop_items/cheese_boots': {
                hrid: '/shop_items/cheese_boots',
                itemHrid: BOOTS,
                costs: [{ itemHrid: '/items/coin', count: 4000 }],
            },
        };
        const shop = await variants();
        expect(shop.length).toBeGreaterThan(0);
        expect(shop.every((variant) => variant.run.shopCopies && variant.copies <= 1)).toBe(true);
    });
});

describe('where the piece comes from', () => {
    const vias = async () => new Set(at((await rank())[0], 0).variants.map((variant) => variant.piece.via));

    test('bought or made, whichever is better; only bought when the level is not met', async () => {
        game.prices[BOOTS] = 90_000;
        expect(at((await rank())[0], 0).best.piece.via).toBe('make');
        expect(await vias()).toContain('make');
        game.levels['/skills/cheesesmithing'] = 1;
        game.data.actionDetailMap['/actions/cheesesmithing/cheese_boots'].levelRequirement.level = 50;
        expect(await vias()).toEqual(new Set(['buy']));
        expect((await rank())[0].notMade).toBe('level');
    });

    test('what making it takes off the market is its inputs, but not what the shop sells', async () => {
        const STAR = '/items/cheese_star';
        game.data.itemDetailMap[STAR] = { hrid: STAR, name: 'Cheese Star', isTradable: true };
        game.prices[STAR] = 50;
        const { inputItems } = game.data.actionDetailMap['/actions/cheesesmithing/cheese_boots'];
        inputItems.push({ itemHrid: STAR, count: 3 }, { itemHrid: '/items/coin', count: 100 });
        const [row] = await rank();
        expect(row.craftBuys).toEqual([
            { itemHrid: '/items/cheese', count: 8 },
            { itemHrid: STAR, count: 3 },
        ]);
        // Not enhanced, so nothing protects it
        const made = at(row, 0).variants.find((variant) => variant.piece.via === 'make');
        expect(made).toMatchObject({ copies: 0, crafted: 1, craftBuys: row.craftBuys });
        game.data.shopItemDetailMap = {
            '/shop_items/cheese_star': { itemHrid: STAR, costs: [{ itemHrid: '/items/coin', count: 60 }] },
        };
        expect((await rank())[0].craftBuys).toEqual([{ itemHrid: '/items/cheese', count: 8 }]);
    });

    test('an upgrade item priced by making it is not bought: what it is made of is', async () => {
        const BASE = '/items/cheese_base';
        game.data.itemDetailMap[BASE] = { hrid: BASE, name: 'Cheese Base', itemLevel: 1, isTradable: true };
        const smith = '/actions/cheesesmithing/cheese_boots';
        game.data.actionDetailMap[smith].upgradeItemHrid = BASE;
        game.data.actionDetailMap['/actions/cheesesmithing/cheese_base'] = {
            ...game.data.actionDetailMap[smith],
            hrid: '/actions/cheesesmithing/cheese_base',
            upgradeItemHrid: '',
            inputItems: [{ itemHrid: '/items/cheese', count: 5 }],
            outputItems: [{ itemHrid: BASE, count: 1 }],
        };
        _resetProductionIndex();
        // Dear to buy, so the calculator makes it
        game.settings.profitCalc_craftUpgradeItems = true;
        game.prices[BASE] = 9_000_000;
        expect((await rank())[0].craftBuys).toEqual([{ itemHrid: '/items/cheese', count: 13 }]);
        game.prices[BASE] = 10;
        expect((await rank())[0].craftBuys).toEqual([
            { itemHrid: BASE, count: 1 },
            { itemHrid: '/items/cheese', count: 8 },
        ]);
    });

    test('with no price and no way to make it there is a reason, not a 0', async () => {
        delete game.prices[BOOTS];
        game.levels['/skills/cheesesmithing'] = 1;
        game.data.actionDetailMap['/actions/cheesesmithing/cheese_boots'].levelRequirement.level = 50;
        expect(at((await rank())[0], 5)).toMatchObject({ status: 'unpriced', best: null });
        expect(at((await rank())[0], 5).reasons).toContain('piece');
    });

    test('an untradable item nothing makes is no row', async () => {
        game.data.itemDetailMap[BOOTS].isTradable = false;
        delete game.data.actionDetailMap['/actions/cheesesmithing/cheese_boots'];
        _resetProductionIndex();
        expect(await rank()).toEqual([]);
    });
});

describe('a missing price', () => {
    test('of the essence leaves the enhanced levels without a figure and +0 with one', async () => {
        delete game.prices[ESSENCE];
        const [row] = await rank();
        expect(at(row, 5)).toMatchObject({ status: 'unpriced', reasons: ['output'], unpricedOutputs: [ESSENCE] });
        expect(at(row, 0).status).toBe('ok');
    });

    test('of an enhancing drink leaves no enhanced figure', async () => {
        game.drinks['/action_types/enhancing'] = [{ itemHrid: TEA }];
        delete game.prices[TEA];
        expect(at((await rank())[0], 5).reasons).toEqual(['enhance']);
    });

    test('of a bonus drop or a catalyst is said and costs no figure', async () => {
        delete game.prices['/items/alchemy_essence'];
        const entry = at((await rank())[0], 5);
        expect(entry.status).toBe('ok');
        expect(entry.unpricedBonus).toContain('/items/alchemy_essence');
        expect(entry.unpricedCatalysts).toContain('/items/catalyst_of_decomposition');
    });

    test('of an alchemy drink rates it without the drinks and says so', async () => {
        game.drinks['/action_types/alchemy'] = [{ itemHrid: TEA }];
        expect(at((await rank())[0], 5).drinksLeftOut).toBe(false);
        delete game.prices[TEA];
        const entry = at((await rank())[0], 5);
        expect(entry.status).toBe('ok');
        expect(entry.drinksLeftOut).toBe(true);
    });
});

describe('a run', () => {
    test('that has been superseded answers null', async () => {
        expect(await rankEnhanceDecompose({ levels: [5], isCurrent: () => false })).toBeNull();
    });

    test('that is superseded while the page has its turn after the last item answers null too', async () => {
        let current = true;
        let clock = 0;
        const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 100));
        try {
            const rows = await rankEnhanceDecompose({
                levels: [5],
                isCurrent: () => current,
                onProgress: () => (current = false),
            });
            expect(rows).toBeNull();
        } finally {
            now.mockRestore();
        }
    });

    test('has a key that moves with the levels, the prices, the character and the alchemy setup', () => {
        const key = enhanceDecomposeStateKey([5]);
        expect(key).not.toBe('');
        expect(enhanceDecomposeStateKey([5])).toBe(key);
        expect(enhanceDecomposeStateKey([5, 7])).not.toBe(key);
        const moves = [
            () => (game.priceVersion = 1),
            () => (game.character = 'c2'),
            () => (game.levels['/skills/alchemy'] = 101),
            () => (game.drinks['/action_types/alchemy'] = [{ itemHrid: TEA }]),
            () =>
                (game.buffs = { '/action_types/alchemy': [{ typeHrid: '/buff_types/action_speed', flatBoost: 0.1 }] }),
        ];
        let last = key;
        for (const move of moves) {
            move();
            const next = enhanceDecomposeStateKey([5]);
            expect(next).not.toBe(last);
            last = next;
        }
    });
});
