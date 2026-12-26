/**
 * The production arbitrage ranking.
 *
 * The profit calculator is mocked: what it says about a recipe is its own
 * file's business, and the point here is the shaping around it — which
 * recipes are walked, what a row carries, how the volume cap cuts the day view,
 * how the data-quality flag is chosen, and that the result is memoised on the
 * character's state and recomputed when that state moves.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    buffVersion: 0,
    initClientData: null,
    skills: [],
    drinks: {},
    equipment: new Map(),
    houseRooms: new Map(),
    communityBuffs: [],
    personalBuffs: {},
    achievementBuffs: {},
    guildBuffs: {},
    gameMode: 'standard',
    /** actionType → {equipment, drinks}: the loadout the calculator costs that skill with */
    contexts: {},
}));

const calculator = vi.hoisted(() => ({
    /** actionHrid → profit-calculator result */
    answers: {},
    calls: [],
}));

const market = vi.hoisted(() => ({
    lastFetchTimestamp: Date.now(),
    priceVersion: 0,
    /** itemHrid → price timestamp (ms) */
    stamps: {},
    /** Items whose sell side has no order, so the game's own value stands in */
    estimated: new Set(),
}));

const settings = vi.hoisted(() => ({
    pricingMode: 'hybrid',
    craftUpgradeItems: false,
    directRecipeOnly: false,
}));

const liquidity = vi.hoisted(() => ({
    /** itemHrid → throttle in (0, 1) */
    throttleByItem: {},
    capEnabled: true,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => {
            if (key === 'profitCalc_craftUpgradeItems') return settings.craftUpgradeItems;
            if (key === 'itemTooltip_detailedProfitFlat') return settings.directRecipeOnly;
            return true;
        },
        getSettingValue: (key, fallback) => {
            if (key === 'profitCalc_pricingMode') return settings.pricingMode;
            return key in settings ? settings[key] : fallback;
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initClientData,
        getItemDetails: (hrid) => game.initClientData?.itemDetailMap?.[hrid] ?? null,
        getSkills: () => game.skills,
        getActionDrinkSlots: (type) => game.drinks[type] || [],
        getEquipment: () => game.equipment,
        getBuffStateVersion: () => game.buffVersion,
        getHouseRooms: () => game.houseRooms,
        getCurrentCharacterGameMode: () => game.gameMode,
        get personalActionTypeBuffsMap() {
            return game.personalBuffs;
        },
        get characterData() {
            return {
                communityBuffs: game.communityBuffs,
                achievementActionTypeBuffsMap: game.achievementBuffs,
                guildActionTypeBuffsMap: game.guildBuffs,
            };
        },
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: {
        get lastFetchTimestamp() {
            return market.lastFetchTimestamp;
        },
        get priceVersion() {
            return market.priceVersion;
        },
        getPriceTimestamp: (hrid) => market.stamps[hrid] ?? market.lastFetchTimestamp,
    },
}));

vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isPriceEstimated: (hrid, { context, side } = {}) =>
        context === 'profit' && side === 'sell' && market.estimated.has(hrid),
}));

vi.mock('../market/profit-calculator.js', () => ({
    default: {
        calculateProfit: async (itemHrid, { actionHrid } = {}) => {
            calculator.calls.push(actionHrid);
            return calculator.answers[actionHrid] ?? null;
        },
    },
}));

vi.mock('../../utils/liquidity-cap.js', () => ({
    hasMeasuredVolume: () => false,
    itemDailyVolume: async (itemHrid) => ({ itemHrid, unitsPerDay: 0, days: 0, known: false }),
    liquidityCapEnabled: () => liquidity.capEnabled,
    sellsFromProfitData: (profitData) =>
        profitData?.itemHrid
            ? [{ itemHrid: profitData.itemHrid, unitsPerHour: profitData.totalItemsPerHour || 0 }]
            : [],
    capProfitRate: async ({ goldPerHour, sells }) => {
        for (const sold of sells || []) {
            const throttle = liquidity.throttleByItem[sold.itemHrid];
            if (throttle !== undefined && throttle < 1) {
                return {
                    goldPerHour: goldPerHour * throttle,
                    capped: true,
                    limit: {
                        kind: 'volume',
                        note: 'limited by market volume (~1/week)',
                        detail: `${sold.itemHrid} trades ~1/week, and you are not the only seller.`,
                        itemHrid: sold.itemHrid,
                        throttle,
                    },
                };
            }
        }
        return { goldPerHour, capped: false, limit: null };
    },
}));

vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: (type) =>
        game.contexts[type] ?? { equipment: game.equipment, drinks: game.drinks[type] || [] },
}));

vi.mock('../../utils/background-work.js', () => ({
    yieldToEventLoop: async () => {},
}));

vi.mock('../../utils/tester-shop.js', () => ({
    testerShopEnabled: () => false,
}));

const {
    rankProductionArbitrage,
    arrangeRows,
    productionRecipes,
    dataQuality,
    rowFromProfit,
    stateFingerprint,
    clearProductionArbitrageCache,
    STALE_PRICE_MS,
} = await import('./production-arbitrage.js');

/**
 * A profit-calculator answer with the fields the ranking reads, at sane defaults.
 * @param {Object} overrides - Fields to set
 * @returns {Object}
 */
function answer(overrides = {}) {
    return {
        itemName: 'Thing',
        itemHrid: '/items/thing',
        actionHrid: '/actions/cheesesmithing/thing',
        actionsPerHour: 100,
        totalItemsPerHour: 100,
        costPerItem: 50,
        priceAfterTax: 95,
        profitPerItem: 40,
        profitPerAction: 40,
        profitPerHour: 4000,
        outputPriceMissing: false,
        outputPriceEstimated: false,
        hasMissingPrices: false,
        teaSkillLevelBonus: 0,
        ...overrides,
    };
}

beforeEach(() => {
    clearProductionArbitrageCache();
    calculator.calls = [];
    calculator.answers = {};
    liquidity.throttleByItem = {};
    liquidity.capEnabled = true;
    market.stamps = {};
    market.estimated = new Set();
    market.lastFetchTimestamp = Date.now();
    settings.pricingMode = 'hybrid';
    settings.craftUpgradeItems = false;
    game.skills = [
        { skillHrid: '/skills/cheesesmithing', level: 50 },
        { skillHrid: '/skills/cooking', level: 10 },
    ];
    game.drinks = {};
    game.equipment = new Map();
    game.initClientData = {
        itemDetailMap: {
            '/items/cheese': { name: 'Cheese' },
            '/items/egg': { name: 'Egg' },
            '/items/log': { name: 'Log' },
            '/items/milk': { name: 'Milk' },
            '/items/verdant_cheese': { name: 'Verdant Cheese' },
        },
        actionDetailMap: {
            '/actions/cheesesmithing/cheese': {
                name: 'Cheese',
                type: '/action_types/cheesesmithing',
                levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 1 },
                inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            },
            '/actions/cheesesmithing/verdant_cheese': {
                name: 'Verdant Cheese',
                type: '/action_types/cheesesmithing',
                levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 65 },
                outputItems: [{ itemHrid: '/items/verdant_cheese', count: 1 }],
            },
            '/actions/cooking/egg': {
                name: 'Egg',
                type: '/action_types/cooking',
                levelRequirement: { skillHrid: '/skills/cooking', level: 5 },
                outputItems: [{ itemHrid: '/items/egg', count: 1 }],
            },
            // Gathering, not production — never walked
            '/actions/woodcutting/log': {
                name: 'Log',
                type: '/action_types/woodcutting',
                levelRequirement: { skillHrid: '/skills/woodcutting', level: 1 },
                outputItems: [{ itemHrid: '/items/log', count: 1 }],
            },
        },
    };
    calculator.answers = {
        '/actions/cheesesmithing/cheese': answer({
            itemName: 'Cheese',
            itemHrid: '/items/cheese',
            actionHrid: '/actions/cheesesmithing/cheese',
        }),
        '/actions/cheesesmithing/verdant_cheese': answer({
            itemName: 'Verdant Cheese',
            itemHrid: '/items/verdant_cheese',
            actionHrid: '/actions/cheesesmithing/verdant_cheese',
            profitPerItem: 200,
            profitPerAction: 200,
            profitPerHour: 20_000,
        }),
        '/actions/cooking/egg': answer({
            itemName: 'Egg',
            itemHrid: '/items/egg',
            actionHrid: '/actions/cooking/egg',
            profitPerItem: -5,
            profitPerAction: -5,
            profitPerHour: -500,
        }),
    };
});

describe('productionRecipes', () => {
    test('walks only the five production skills', () => {
        const recipes = productionRecipes();
        expect(recipes.map((recipe) => recipe.actionHrid).sort()).toEqual([
            '/actions/cheesesmithing/cheese',
            '/actions/cheesesmithing/verdant_cheese',
            '/actions/cooking/egg',
        ]);
        expect(recipes.find((recipe) => recipe.actionHrid === '/actions/cooking/egg').skill.label).toBe('Cooking');
    });

    test('is empty without game data', () => {
        game.initClientData = null;
        expect(productionRecipes()).toEqual([]);
    });
});

describe('rankProductionArbitrage', () => {
    test('asks the calculator about each recipe by name and carries its figures', async () => {
        const rows = await rankProductionArbitrage();

        expect(calculator.calls.sort()).toEqual([
            '/actions/cheesesmithing/cheese',
            '/actions/cheesesmithing/verdant_cheese',
            '/actions/cooking/egg',
        ]);
        expect(rows).toHaveLength(3);

        const cheese = rows.find((row) => row.itemHrid === '/items/cheese');
        expect(cheese).toMatchObject({
            itemName: 'Cheese',
            actionHrid: '/actions/cheesesmithing/cheese',
            skillHrid: '/skills/cheesesmithing',
            skillLabel: 'Cheesesmithing',
            requiredLevel: 1,
            level: 50,
            levelMet: true,
            materialCostPerUnit: 50,
            saleAfterTax: 95,
            marginPerUnit: 40,
            marginPerAction: 40,
            marginPerHour: 4000,
            // 100 units/hr × 24, 4000/hr × 24
            unitsPerDay: 2400,
            marginPerDay: 96_000,
            quality: null,
        });
    });

    test('flags a recipe above the character level, counting tea levels', async () => {
        calculator.answers['/actions/cheesesmithing/verdant_cheese'].teaSkillLevelBonus = 8;
        const rows = await rankProductionArbitrage();
        const verdant = rows.find((row) => row.itemHrid === '/items/verdant_cheese');
        // 50 + 8 < 65
        expect(verdant.levelMet).toBe(false);

        clearProductionArbitrageCache();
        game.skills = [{ skillHrid: '/skills/cheesesmithing', level: 57 }];
        const again = await rankProductionArbitrage();
        // 57 + 8 = 65
        expect(again.find((row) => row.itemHrid === '/items/verdant_cheese').levelMet).toBe(true);
    });

    test('flags a recipe Artisan Tea blocks even though the base level meets it', async () => {
        // Level exactly meets the requirement, but Artisan Tea's Action Level buff
        // raises the requirement, not the level — the game refuses to start this.
        game.skills = [{ skillHrid: '/skills/cheesesmithing', level: 65 }];
        calculator.answers['/actions/cheesesmithing/verdant_cheese'].actionLevelBonus = 6;
        const rows = await rankProductionArbitrage();
        const verdant = rows.find((row) => row.itemHrid === '/items/verdant_cheese');
        // 65 < 65 + 6
        expect(verdant.levelMet).toBe(false);
    });

    test('skips a recipe the calculator cannot cost', async () => {
        calculator.answers['/actions/cooking/egg'] = null;
        const rows = await rankProductionArbitrage();
        expect(rows.map((row) => row.itemHrid).sort()).toEqual(['/items/cheese', '/items/verdant_cheese']);
    });

    test('skips an answer about a different recipe for the same item', async () => {
        calculator.answers['/actions/cooking/egg'].actionHrid = '/actions/cooking/egg_other';
        const rows = await rankProductionArbitrage();
        expect(rows.map((row) => row.itemHrid)).not.toContain('/items/egg');
    });

    test('bounds the day view by market volume and leaves the hour view alone', async () => {
        liquidity.throttleByItem['/items/verdant_cheese'] = 0.1;
        const rows = await rankProductionArbitrage();
        const verdant = rows.find((row) => row.itemHrid === '/items/verdant_cheese');

        expect(verdant.marginPerHour).toBe(20_000);
        expect(verdant.uncappedMarginPerDay).toBe(480_000);
        // 20,000 × 24 × 0.1
        expect(verdant.marginPerDay).toBeCloseTo(48_000, 6);
        // 100 × 24 × 0.1 — "make 240/day"
        expect(verdant.unitsPerDay).toBeCloseTo(240, 6);
        expect(verdant.makeablePerDay).toBe(2400);
        expect(verdant.liquidityLimit).toMatchObject({ kind: 'volume', throttle: 0.1 });
        expect(verdant.volumeChecked).toBe(true);

        // A loss is not bounded — there is nothing to bound — but it is checked
        const egg = rows.find((row) => row.itemHrid === '/items/egg');
        expect(egg.liquidityLimit).toBeNull();
        expect(egg.marginPerDay).toBe(-12_000);
    });

    test('reports progress as slices land', async () => {
        const seen = [];
        await rankProductionArbitrage({ onProgress: (done, total) => seen.push([done, total]) });
        expect(seen.length).toBeGreaterThan(0);
        expect(seen[seen.length - 1]).toEqual([3, 3]);
    });

    test('memoises on the character state and recomputes when it moves', async () => {
        const first = await rankProductionArbitrage();
        const second = await rankProductionArbitrage();
        expect(second).toBe(first);
        expect(calculator.calls).toHaveLength(3);

        // A new price snapshot is a new answer
        market.lastFetchTimestamp += 1;
        const third = await rankProductionArbitrage();
        expect(third).not.toBe(first);
        expect(calculator.calls).toHaveLength(6);

        // So is a level, a drink, a piece of gear, or the pricing mode
        game.skills = [{ skillHrid: '/skills/cheesesmithing', level: 51 }];
        await rankProductionArbitrage();
        expect(calculator.calls).toHaveLength(9);

        game.drinks['/action_types/cooking'] = [{ itemHrid: '/items/gourmet_tea' }];
        await rankProductionArbitrage();
        expect(calculator.calls).toHaveLength(12);

        game.equipment = new Map([['hands', { itemHrid: '/items/gloves', enhancementLevel: 5 }]]);
        await rankProductionArbitrage();
        expect(calculator.calls).toHaveLength(15);

        settings.pricingMode = 'conservative';
        await rankProductionArbitrage();
        expect(calculator.calls).toHaveLength(18);

        // And the share of traded volume the rows were capped at
        settings.profitCalc_liquidityShare = 50;
        await rankProductionArbitrage();
        expect(calculator.calls).toHaveLength(21);
        await rankProductionArbitrage();
        expect(calculator.calls).toHaveLength(21);
        delete settings.profitCalc_liquidityShare;
        await rankProductionArbitrage();

        // And nothing else
        await rankProductionArbitrage();
        expect(calculator.calls).toHaveLength(24);
    });

    test('a second call while the first runs joins it', async () => {
        const a = rankProductionArbitrage();
        const b = rankProductionArbitrage();
        expect(await a).toBe(await b);
        expect(calculator.calls).toHaveLength(3);
    });
});

describe('stateFingerprint', () => {
    test('the price stamp and version can be left out, and then a price move changes nothing', () => {
        market.priceVersion = 1;
        const bare = stateFingerprint('', '');
        const full = stateFingerprint(5);
        market.priceVersion = 2;
        expect(stateFingerprint('', '')).toBe(bare);
        expect(stateFingerprint(5)).not.toBe(full);
        market.priceVersion = 0;
    });

    test('moves with the buff state version, which is where a talisman change shows', () => {
        const before = stateFingerprint(5);
        game.buffVersion += 1;
        expect(stateFingerprint(5)).not.toBe(before);
    });

    test('moves with each patient-tick setting, which moves the prices a row is built from', () => {
        const off = stateFingerprint(5);
        settings.profitCalc_patientTickSell = true;
        const sell = stateFingerprint(5);
        expect(sell).not.toBe(off);
        settings.profitCalc_patientTickBuy = true;
        expect(stateFingerprint(5)).not.toBe(sell);
        delete settings.profitCalc_patientTickSell;
        delete settings.profitCalc_patientTickBuy;
        expect(stateFingerprint(5)).toBe(off);
    });

    test('moves with one house room upgraded, whichever room it was', () => {
        const brewery = { houseRoomHrid: '/house_rooms/brewery', level: 4 };
        const kitchen = { houseRoomHrid: '/house_rooms/kitchen', level: 4 };
        game.houseRooms = new Map([
            ['/house_rooms/brewery', brewery],
            ['/house_rooms/kitchen', kitchen],
        ]);
        const before = stateFingerprint(5);
        game.houseRooms = new Map([
            ['/house_rooms/brewery', { ...brewery, level: 5 }],
            ['/house_rooms/kitchen', kitchen],
        ]);
        expect(stateFingerprint(5)).not.toBe(before);
        game.houseRooms = new Map();
    });

    test('moves with a community buff level', () => {
        game.communityBuffs = [{ hrid: '/community_buff_types/production_efficiency', level: 12 }];
        const before = stateFingerprint(5);
        game.communityBuffs = [{ hrid: '/community_buff_types/production_efficiency', level: 13 }];
        expect(stateFingerprint(5)).not.toBe(before);
        game.communityBuffs = [];
    });

    test('moves with a seal, an achievement tier or a guild buff on a production skill', () => {
        const cooking = '/action_types/cooking';
        const before = stateFingerprint(5);
        game.personalBuffs = { [cooking]: [{ typeHrid: '/buff_types/gourmet', flatBoost: 0.05 }] };
        const sealed = stateFingerprint(5);
        expect(sealed).not.toBe(before);
        game.achievementBuffs = { [cooking]: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.02 }] };
        const tiered = stateFingerprint(5);
        expect(tiered).not.toBe(sealed);
        game.guildBuffs = { [cooking]: [{ typeHrid: '/buff_types/action_speed', ratioBoost: 0.03 }] };
        expect(stateFingerprint(5)).not.toBe(tiered);
        // A buff on a skill the board does not rank moves nothing
        game.personalBuffs = {};
        game.achievementBuffs = {};
        game.guildBuffs = { '/action_types/milking': [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] };
        expect(stateFingerprint(5)).toBe(before);
        game.guildBuffs = {};
    });

    test('moves when an order book or a custom price moves a price between snapshots', () => {
        const before = stateFingerprint(5);
        market.priceVersion += 1;
        expect(stateFingerprint(5)).not.toBe(before);
    });

    test('moves with "direct recipe only", which stops upgrade items being crafted', () => {
        const before = stateFingerprint(5);
        settings.directRecipeOnly = true;
        expect(stateFingerprint(5)).not.toBe(before);
        settings.directRecipeOnly = false;
    });

    test('moves with the Iron Cow valuation, which reprices every row without moving a price feed', () => {
        game.gameMode = 'ironcow';
        settings.profitCalc_ironCowValuation = 'market';
        const market = stateFingerprint(5);
        settings.profitCalc_ironCowValuation = 'vendor';
        const vendor = stateFingerprint(5);
        expect(vendor).not.toBe(market);
        settings.profitCalc_ironCowValuation = 'best';
        expect(stateFingerprint(5)).not.toBe(vendor);
        delete settings.profitCalc_ironCowValuation;
        game.gameMode = 'standard';
    });

    test('moves with the game mode, which decides whether the sale is taxed', () => {
        const standard = stateFingerprint(5);
        game.gameMode = 'ironcow';
        expect(stateFingerprint(5)).not.toBe(standard);
        game.gameMode = 'standard';
        expect(stateFingerprint(5)).toBe(standard);
    });

    test("moves when a skill's saved loadout changes, though the worn gear and live drinks do not", () => {
        const cooking = '/action_types/cooking';
        const withLevel = (level) =>
            new Map([['/item_locations/hands', { itemHrid: '/items/chef_gloves', enhancementLevel: level }]]);
        game.contexts = { [cooking]: { equipment: withLevel(5), drinks: [{ itemHrid: '/items/gourmet_tea' }] } };
        const before = stateFingerprint(5);
        // The loadout is re-saved with the gloves at +10: nothing worn moved
        game.contexts = { [cooking]: { equipment: withLevel(10), drinks: [{ itemHrid: '/items/gourmet_tea' }] } };
        const geared = stateFingerprint(5);
        expect(geared).not.toBe(before);
        // ...and with another tea in it
        game.contexts = { [cooking]: { equipment: withLevel(10), drinks: [{ itemHrid: '/items/efficiency_tea' }] } };
        expect(stateFingerprint(5)).not.toBe(geared);
        game.contexts = {};
    });

    test("moves when a skill's loadout carries other talismans, which ride on the Map rather than its entries", () => {
        const brewing = '/action_types/brewing';
        const bonusKey = Symbol.for('toolasha.talismanBonuses');
        const withTalisman = (efficiency) => {
            const equipment = new Map();
            equipment[bonusKey] = { noncombat: { brewingEfficiency: efficiency }, buffs: {}, combat: {} };
            return equipment;
        };
        game.contexts = { [brewing]: { equipment: withTalisman(0.04), drinks: [] } };
        const before = stateFingerprint(5);
        game.contexts = { [brewing]: { equipment: withTalisman(0.06), drinks: [] } };
        expect(stateFingerprint(5)).not.toBe(before);
        game.contexts = {};
    });

    test('moves with the volume-cap switch', () => {
        const on = stateFingerprint(5);
        liquidity.capEnabled = false;
        expect(stateFingerprint(5)).not.toBe(on);
    });
});

describe('dataQuality', () => {
    const now = 10_000_000;

    test('no output price', () => {
        expect(dataQuality(answer({ outputPriceMissing: true }), now).flag).toBe('no-price');
        expect(dataQuality(answer({ outputPriceMissing: true, outputPriceEstimated: true }), now).flag).toBe(
            'no-price'
        );
    });

    test('an output nobody has an order for is an estimate, and ranks below a real price', () => {
        market.estimated.add('/items/thing');
        const quality = dataQuality(answer(), now);
        expect(quality.flag).toBe('estimated');
        expect(quality.note).toMatch(/estimate/);

        // 9M a day on a sale nobody has offered, against 1M a day on a real order
        const row = (itemName, marginPerDay, flag) => ({
            itemName,
            actionName: itemName,
            marginPerDay,
            marginPerHour: marginPerDay / 24,
            levelMet: true,
            quality: flag,
        });
        const rows = [row('Guess', 9_000_000, quality.flag), row('Real', 1_000_000, null)];
        expect(arrangeRows(rows).map((r) => r.itemName)).toEqual(['Real', 'Guess']);
    });

    test('a material without a price', () => {
        expect(dataQuality(answer({ hasMissingPrices: true }), now).flag).toBe('missing-input');
    });

    test('an unpriced essence or rare drop says the revenue is understated, not the cost', () => {
        const quality = dataQuality(
            answer({
                hasMissingPrices: true,
                materialCosts: [{ itemHrid: '/items/egg', missingPrice: false }],
                teaCosts: [],
                bonusRevenue: { hasMissingPrices: true },
            }),
            now
        );
        expect(quality.flag).toBe('missing-input');
        expect(quality.note).toMatch(/revenue is understated/);
        expect(quality.note).not.toMatch(/cost is understated/);
        // A material without a price still says the cost is
        const both = dataQuality(
            answer({
                hasMissingPrices: true,
                materialCosts: [{ itemHrid: '/items/egg', missingPrice: true }],
                bonusRevenue: { hasMissingPrices: true },
            }),
            now
        );
        expect(both.note).toMatch(/cost is understated/);
    });

    test('a stale output price', () => {
        market.stamps['/items/thing'] = now - STALE_PRICE_MS - 1;
        expect(dataQuality(answer(), now)).toMatchObject({ flag: 'stale' });
        market.stamps['/items/thing'] = now - 1000;
        expect(dataQuality(answer(), now).flag).toBeNull();
    });

    test('the output flag outranks the input flag', () => {
        expect(dataQuality(answer({ outputPriceMissing: true, hasMissingPrices: true }), now).flag).toBe('no-price');
    });
});

describe('rowFromProfit', () => {
    test('falls back to the item map and the hrid for names', () => {
        const recipe = {
            actionHrid: '/actions/cooking/egg',
            action: { type: '/action_types/cooking', levelRequirement: { level: 5 } },
            skill: { skillHrid: '/skills/cooking', label: 'Cooking', type: '/action_types/cooking' },
            itemHrid: '/items/egg',
        };
        const row = rowFromProfit(recipe, answer({ itemName: undefined, itemHrid: '/items/egg' }));
        expect(row.itemName).toBe('Egg');
        expect(row.actionName).toBe('egg');
        expect(row.level).toBe(10);
        expect(row.levelMet).toBe(true);
    });
});

describe('arrangeRows', () => {
    let rows;
    beforeEach(async () => {
        liquidity.throttleByItem['/items/verdant_cheese'] = 0.01;
        rows = await rankProductionArbitrage();
    });

    test('sorts by margin per day by default — the capped figure', () => {
        // verdant: 480,000 × 0.01 = 4,800/day; cheese: 96,000/day; egg: −12,000/day
        expect(arrangeRows(rows).map((row) => row.itemHrid)).toEqual([
            '/items/cheese',
            '/items/verdant_cheese',
            '/items/egg',
        ]);
    });

    test('sorts by margin per hour and per unit', () => {
        expect(arrangeRows(rows, { sort: 'hour' })[0].itemHrid).toBe('/items/verdant_cheese');
        expect(arrangeRows(rows, { sort: 'unit' })[0].itemHrid).toBe('/items/verdant_cheese');
    });

    test('keeps rows with unpriced inputs below rows with complete quotes', () => {
        const recipes = productionRecipes();
        const cheeseRecipe = recipes.find((entry) => entry.actionHrid === '/actions/cheesesmithing/cheese');
        const verdantRecipe = recipes.find((entry) => entry.actionHrid === '/actions/cheesesmithing/verdant_cheese');
        const incomplete = rowFromProfit(
            cheeseRecipe,
            answer({
                itemName: 'Cheese',
                itemHrid: '/items/cheese',
                actionHrid: '/actions/cheesesmithing/cheese',
                costPerItem: 50,
                priceAfterTax: 550,
                profitPerItem: 500,
                profitPerAction: 500,
                profitPerHour: 50_000,
                hasMissingPrices: true,
            })
        );
        const complete = rowFromProfit(
            verdantRecipe,
            answer({
                itemName: 'Verdant Cheese',
                itemHrid: '/items/verdant_cheese',
                actionHrid: '/actions/cheesesmithing/verdant_cheese',
                costPerItem: 50,
                priceAfterTax: 51,
                profitPerItem: 1,
                profitPerAction: 1,
                profitPerHour: 100,
            })
        );

        expect(arrangeRows([incomplete, complete]).map((row) => row.itemHrid)).toEqual([
            complete.itemHrid,
            incomplete.itemHrid,
        ]);
    });

    test('filters by skill, by name and by craftability', () => {
        expect(arrangeRows(rows, { skillHrid: '/skills/cooking' }).map((row) => row.itemHrid)).toEqual(['/items/egg']);
        expect(arrangeRows(rows, { query: 'VERD' }).map((row) => row.itemHrid)).toEqual(['/items/verdant_cheese']);
        expect(arrangeRows(rows, { craftableOnly: true }).map((row) => row.itemHrid)).toEqual([
            '/items/cheese',
            '/items/egg',
        ]);
    });

    test('does not touch the input', () => {
        const before = rows.map((row) => row.itemHrid);
        arrangeRows(rows, { sort: 'unit' });
        expect(rows.map((row) => row.itemHrid)).toEqual(before);
    });
});
