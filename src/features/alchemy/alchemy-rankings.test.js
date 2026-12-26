/**
 * What alchemy pays, ranked.
 *
 * The profit calculator is *not* mocked here, which is the point of the file.
 * A ranking that made up its own arithmetic would be a second opinion about
 * what alchemy earns, and the planner ranking that second opinion against
 * gathering would be ranking two different things. So the fixtures are prices
 * and game data, the real `alchemy-profit-calculator.js` runs, and the expected
 * figures below are hand-computed from the formulas that calculator documents —
 * with the coin fee taken from `utils/alchemy-fees.js` rather than restated, so
 * a change to the fee shows up as a changed rate rather than as a test that
 * agrees with an old copy of it.
 *
 * Catalysts are priced absurdly high in every fixture, so the calculator's
 * six-way catalyst/tea search settles on "no catalyst, no tea" and the success
 * rate is the base rate. That keeps the expected profit a line of arithmetic
 * rather than a search result.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    /** dataManager.getBuffStateVersion(): moves when equipment, drinks or talismans do */
    buffVersion: 0,
    initClientData: null,
    skills: [],
    drinkSlots: [],
    /** Default price for every getItemPrice lookup */
    itemPrice: 0,
    /** Per-hrid overrides */
    itemPrices: {},
    actionStats: { actionTime: 20, totalEfficiency: 0, efficiencyBreakdown: {} },
    experienceMultiplier: 1,
    /** What is in the bag — the ceiling on every alchemy rate */
    inventory: [],
    /** Settings the fingerprint reads */
    settings: {},
    /** House rooms, whose levels feed efficiency and rare find */
    houseRooms: new Map(),
    /** Community buffs, which anyone donating can move */
    communityBuffs: [],
    /** How many times anything asked for the alchemy action context */
    contextCalls: 0,
    /** Who is logged in */
    character: 'char1',
    /** marketAPI.priceVersion: moves on an order-book patch or a custom price edit, with no new fetch */
    priceVersion: 0,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => mocks.settings[key] ?? fallback,
        onSettingChange: () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.initClientData,
        getItemDetails: (hrid) => mocks.initClientData?.itemDetailMap?.[hrid] ?? null,
        getSkills: () => mocks.skills,
        getEquipment: () => new Map(),
        getBuffStateVersion: () => mocks.buffVersion,
        getCurrentCharacterId: () => mocks.character,
        getInventory: () => mocks.inventory,
        getActionDrinkSlots: () => mocks.drinkSlots,
        get characterData() {
            return { communityBuffs: mocks.communityBuffs };
        },
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getHouseRooms: () => mocks.houseRooms,
    },
}));
// drinkSlots defaults to [], so the real parseTeaSkillLevelBonus (unmocked below) would also
// answer 0 — it is stubbed only so this file need not import the real tea-parser.js.
vi.mock('../../utils/tea-parser.js', () => ({
    getDrinkConcentration: () => 0,
    parseTeaSkillLevelBonus: () => 0,
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => (hrid in mocks.itemPrices ? mocks.itemPrices[hrid] : mocks.itemPrice),
    isPriceEstimated: () => false,
}));
vi.mock('../../utils/buff-parser.js', () => ({ getAlchemySuccessBonus: () => 0 }));
vi.mock('../../utils/equipment-parser.js', () => ({
    parseEquipmentTalismanBuff: () => 0,
    parseEquipmentSpeedBonuses: () => 0,
    debugEquipmentSpeedBonuses: () => [],
    parseEssenceFindBonus: () => 0,
    parseRareFindBonus: () => 0,
}));
vi.mock('../../utils/action-calculator.js', () => ({ calculateActionStats: () => mocks.actionStats }));
// alchemy-profit-calculator.js resolves this itself when no actionContext is passed; mirror the
// raw dataManager mocks above so it behaves exactly as the un-mocked resolver would here.
vi.mock('../../utils/action-context.js', () => {
    const mod = {
        resolveActionContext: () => {
            mocks.contextCalls += 1;
            return { equipment: new Map(), drinks: mocks.drinkSlots };
        },
    };
    return { ...mod, resolveLoadoutContext: (actionTypeHrid) => mod.resolveActionContext(actionTypeHrid) };
});
vi.mock('../../utils/house-efficiency.js', () => ({ calculateHouseRareFind: () => 0 }));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: () => null,
        on: () => () => {},
        get priceVersion() {
            return mocks.priceVersion;
        },
    },
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: { getCachedValue: () => null, calculateSingleContainer: () => 0, isInitialized: false },
}));
vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: () => ({ totalMultiplier: mocks.experienceMultiplier }),
}));

const { rankAlchemyType, alchemyGoldRates, alchemyGoldRatesSliced, clearAlchemyRateCache, isEligible, OWN_STOCK_NOTE } =
    await import('./alchemy-rankings.js');
const { getAlchemyCoinCost } = await import('../../utils/alchemy-fees.js');
const { calculatePriceAfterTax } = await import('../../utils/profit-helpers.js');
const { default: alchemyProfitCalculator } = await import('../market/alchemy-profit-calculator.js');

/** Absurd, so the six-way catalyst search always prefers no catalyst at all */
const CATALYST_PRICE = 1e12;

const ACTION_TIME = 20;
const ACTIONS_PER_HOUR = 3600 / ACTION_TIME;
const INVENTORY = '/item_locations/inventory';

/**
 * Game data with one item per alchemy action and one item with no alchemy at all.
 * @param {Object} [overrides] - Extra or replacement item details, by hrid
 * @returns {Object} An init_client_data stand-in
 */
function gameData(overrides = {}) {
    return {
        actionDetailMap: {
            '/actions/alchemy/coinify': {
                type: '/action_types/alchemy',
                baseTimeCost: ACTION_TIME * 1e9,
                levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
            },
            '/actions/alchemy/decompose': {
                type: '/action_types/alchemy',
                baseTimeCost: ACTION_TIME * 1e9,
                levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
            },
            '/actions/alchemy/transmute': {
                type: '/action_types/alchemy',
                baseTimeCost: ACTION_TIME * 1e9,
                levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
            },
        },
        itemDetailMap: {
            '/items/cheese': {
                name: 'Cheese',
                itemLevel: 10,
                sellPrice: 100,
                alchemyDetail: { isCoinifiable: true, bulkMultiplier: 1 },
            },
            '/items/milk': {
                name: 'Milk',
                itemLevel: 5,
                sellPrice: 20,
                alchemyDetail: { decomposeItems: [{ itemHrid: '/items/whey', count: 2 }], bulkMultiplier: 1 },
            },
            '/items/ore': {
                name: 'Ore',
                itemLevel: 30,
                sellPrice: 500,
                alchemyDetail: {
                    transmuteSuccessRate: 0.5,
                    transmuteDropTable: [{ itemHrid: '/items/gem', dropRate: 1, minCount: 1, maxCount: 1 }],
                    bulkMultiplier: 1,
                },
            },
            '/items/rock': { name: 'Rock', itemLevel: 1, sellPrice: 1 },
            ...overrides,
        },
    };
}

/**
 * Profit per hour from a per-attempt profit, at the fixture's action time.
 * @param {number} netPerAttempt - Coins per attempt after every cost
 * @returns {number} Coins per hour
 */
const perHour = (netPerAttempt) => (netPerAttempt / ACTION_TIME) * 3600;

beforeEach(() => {
    clearAlchemyRateCache();
    mocks.initClientData = gameData();
    mocks.skills = [{ skillHrid: '/skills/alchemy', level: 40 }];
    mocks.drinkSlots = [];
    mocks.itemPrice = 0;
    mocks.itemPrices = {
        '/items/catalyst_of_coinification': CATALYST_PRICE,
        '/items/catalyst_of_decomposition': CATALYST_PRICE,
        '/items/catalyst_of_transmutation': CATALYST_PRICE,
        '/items/prime_catalyst': CATALYST_PRICE,
        '/items/cheese': 200,
        '/items/milk': 50,
        '/items/whey': 200,
        '/items/ore': 10,
        '/items/gem': 900,
    };
    mocks.actionStats = { actionTime: ACTION_TIME, totalEfficiency: 0, efficiencyBreakdown: {} };
    mocks.experienceMultiplier = 1;
    mocks.settings = {};
    mocks.houseRooms = new Map();
    mocks.communityBuffs = [];
    mocks.contextCalls = 0;
    mocks.priceVersion = 0;
    mocks.inventory = [
        { itemHrid: '/items/cheese', itemLocationHrid: INVENTORY, count: 100, enhancementLevel: 0 },
        { itemHrid: '/items/milk', itemLocationHrid: INVENTORY, count: 100, enhancementLevel: 0 },
        { itemHrid: '/items/ore', itemLocationHrid: INVENTORY, count: 100, enhancementLevel: 0 },
    ];
});

describe('isEligible', () => {
    test('reads the three flags the calculator reads, and nothing else', () => {
        const items = gameData().itemDetailMap;
        expect(isEligible('coinify', items['/items/cheese'])).toBe(true);
        expect(isEligible('decompose', items['/items/cheese'])).toBe(false);
        expect(isEligible('decompose', items['/items/milk'])).toBe(true);
        expect(isEligible('transmute', items['/items/ore'])).toBe(true);
        expect(isEligible('coinify', items['/items/rock'])).toBe(false);
        expect(isEligible('coinify', null)).toBe(false);
    });
});

/** A shop map in the game's shape: a cost list per offer, keyed by shop item hrid */
function shopMap(offers) {
    return Object.fromEntries(
        offers.map(({ key, itemHrid, costs, outputCount }) => [
            `/shop_items/${key}`,
            { itemHrid, costs, ...(outputCount ? { outputCount } : {}) },
        ])
    );
}

const COIN = '/items/coin';

describe('rankAlchemyType with shop prices', () => {
    // Coinify cheese: 500 coins at 70% success, less what the cheese cost
    const profitAt = (cost) => perHour(500 * 0.7 - cost);

    beforeEach(() => {
        mocks.initClientData.shopItemDetailMap = shopMap([
            { key: 'cheese', itemHrid: '/items/cheese', costs: [{ itemHrid: COIN, count: 80 }] },
        ]);
    });

    test('the shop price beats a higher market price, in the profit and the row price', () => {
        const [row] = rankAlchemyType('coinify', { shopPrices: true });

        expect(row.profitPerHour).toBeCloseTo(profitAt(80), 6);
        expect(row.itemPrice).toBe(80);
        expect(row.shopPriced).toBe(true);
        expect(row.marketPrice).toBe(200);
    });

    test('the market price beats a higher shop price', () => {
        mocks.itemPrices['/items/cheese'] = 50;
        const [row] = rankAlchemyType('coinify', { shopPrices: true });

        expect(row.profitPerHour).toBeCloseTo(profitAt(50), 6);
        expect(row.itemPrice).toBe(50);
        expect(row.shopPriced).toBe(false);
    });

    test('an offer that also costs tokens is ignored, and so is one paid only in tokens', () => {
        mocks.initClientData.shopItemDetailMap = shopMap([
            {
                key: 'mixed',
                itemHrid: '/items/cheese',
                costs: [
                    { itemHrid: COIN, count: 80 },
                    { itemHrid: '/items/task_token', count: 3 },
                ],
            },
        ]);
        let [row] = rankAlchemyType('coinify', { shopPrices: true });
        expect(row.profitPerHour).toBeCloseTo(profitAt(200), 6);
        expect(row.shopPriced).toBe(false);

        mocks.initClientData.shopItemDetailMap = shopMap([
            { key: 'tokens', itemHrid: '/items/cheese', costs: [{ itemHrid: '/items/task_token', count: 3 }] },
        ]);
        [row] = rankAlchemyType('coinify', { shopPrices: true });
        expect(row.profitPerHour).toBeCloseTo(profitAt(200), 6);
        expect(row.shopPriced).toBe(false);
    });

    test('an item with no market price but a shop price is ranked instead of skipped', () => {
        mocks.itemPrices['/items/cheese'] = null;
        expect(rankAlchemyType('coinify')).toEqual([]);

        const [row] = rankAlchemyType('coinify', { shopPrices: true });
        expect(row.profitPerHour).toBeCloseTo(profitAt(80), 6);
        expect(row.itemPrice).toBe(80);
        expect(row.shopPriced).toBe(true);
    });

    test('an untradable cape with no market price shows its assumed value as the row price, not 0', () => {
        mocks.itemPrices['/items/cheese'] = null;
        const spy = vi.spyOn(alchemyProfitCalculator, 'calculateCoinifyProfit').mockReturnValue({
            successRate: 0.7,
            profitPerHour: 1000,
            actionsPerHour: 100,
            assumedCapes: [
                { itemHrid: '/items/cheese', enhancementLevel: 0, value: 4321, partial: false },
                { itemHrid: '/items/cheese', enhancementLevel: 3, value: 99999, partial: false },
            ],
        });
        try {
            const [row] = rankAlchemyType('coinify');
            expect(row.itemPrice).toBe(4321);
            expect(row.marketPrice).toBeNull();
            expect(row.shopPriced).toBe(false);

            // A market price is never replaced by an assumption
            mocks.itemPrices['/items/cheese'] = 200;
            expect(rankAlchemyType('coinify')[0].itemPrice).toBe(200);
        } finally {
            spy.mockRestore();
        }
    });

    test('a bundled offer is priced per unit', () => {
        mocks.initClientData.shopItemDetailMap = shopMap([
            { key: 'cheese', itemHrid: '/items/cheese', costs: [{ itemHrid: COIN, count: 500 }], outputCount: 5 },
        ]);
        const [row] = rankAlchemyType('coinify', { shopPrices: true });
        expect(row.itemPrice).toBe(100);
        expect(row.profitPerHour).toBeCloseTo(profitAt(100), 6);
    });

    test('with shop prices off the ranking is the old market-only one', () => {
        const [row] = rankAlchemyType('coinify');

        expect(row.profitPerHour).toBeCloseTo(profitAt(200), 6);
        expect(row.itemPrice).toBe(200);
        expect(row.shopPriced).toBe(false);
    });

    test('decompose and transmute inputs are shop-priced too, and the outputs never are', () => {
        mocks.initClientData.shopItemDetailMap = shopMap([
            { key: 'milk', itemHrid: '/items/milk', costs: [{ itemHrid: COIN, count: 10 }] },
            { key: 'ore', itemHrid: '/items/ore', costs: [{ itemHrid: COIN, count: 1 }] },
            // Selling whey and gems back would be the shop's sale price: it must not reach the outputs
            { key: 'whey', itemHrid: '/items/whey', costs: [{ itemHrid: COIN, count: 1 }] },
            { key: 'gem', itemHrid: '/items/gem', costs: [{ itemHrid: COIN, count: 1 }] },
        ]);
        const fee = (type, hrid) => getAlchemyCoinCost(mocks.initClientData.itemDetailMap[hrid], type);

        const [milk] = rankAlchemyType('decompose', { shopPrices: true });
        expect(milk.profitPerHour).toBeCloseTo(
            perHour(calculatePriceAfterTax(200) * 2 * 0.6 - (10 + fee('decompose', '/items/milk'))),
            6
        );

        const [ore] = rankAlchemyType('transmute', { shopPrices: true });
        expect(ore.profitPerHour).toBeCloseTo(
            perHour(calculatePriceAfterTax(900) * 0.5 - (1 + fee('transmute', '/items/ore'))),
            6
        );
    });

    test('the override does not outlive the sweep', async () => {
        rankAlchemyType('coinify', { shopPrices: true });
        const { default: calculator } = await import('../market/alchemy-profit-calculator.js');
        expect(calculator.calculateCoinifyProfit('/items/cheese', 0).materialCost).toBe(200);
    });

    test('the override is a parameter of the call, so two differently priced calls never see each other', async () => {
        const { default: calculator } = await import('../market/alchemy-profit-calculator.js');
        const cheap = (hrid) => (hrid === '/items/cheese' ? 80 : null);
        const dearer = (hrid) => (hrid === '/items/cheese' ? 150 : null);
        // Coinify (enhancement level is the second argument; the override is the seventh)
        const args = (override) => ['/items/cheese', 0, false, null, null, null, override];
        expect(calculator.calculateCoinifyProfit(...args(cheap)).materialCost).toBe(80);
        expect(calculator.calculateCoinifyProfit(...args(dearer)).materialCost).toBe(150);
        expect(calculator.calculateCoinifyProfit(...args(null)).materialCost).toBe(200);
        // An override dearer than the market does not raise the price, and an unknown item falls back to it
        expect(calculator.calculateCoinifyProfit(...args(() => 900)).materialCost).toBe(200);
        expect(calculator.calculateCoinifyProfit(...args(() => null)).materialCost).toBe(200);
    });
});

describe('rankAlchemyType unpricedInto', () => {
    test('names an eligible item left out for want of any price, and nothing else', () => {
        mocks.itemPrices['/items/cheese'] = null;
        const unpriced = new Set();
        expect(rankAlchemyType('coinify', { unpricedInto: unpriced })).toEqual([]);
        expect([...unpriced]).toEqual(['/items/cheese']);
    });

    test('an item that is ranked is not named', () => {
        const unpriced = new Set();
        expect(rankAlchemyType('coinify', { unpricedInto: unpriced })).toHaveLength(1);
        expect(unpriced.size).toBe(0);
    });
});

describe('rankAlchemyType', () => {
    test('coinify pays the vendor formula less the item, at the calculator’s own number', () => {
        const [row] = rankAlchemyType('coinify');

        // sellPrice 100 × bulk 1 × 5 = 500 coins, at the base 70% success rate,
        // less the 200 the cheese cost. Coinify has no coin fee.
        const expected = perHour(500 * 0.7 - 200);

        expect(row.itemHrid).toBe('/items/cheese');
        expect(row.action).toBe('coinify');
        expect(row.actionHrid).toBe('/actions/alchemy/coinify');
        expect(row.profitPerHour).toBeCloseTo(expected, 6);
        expect(row.profitData.successRate).toBeCloseTo(0.7, 10);
    });

    test('decompose charges the alchemy coin fee, and it is inside the rate', () => {
        const [row] = rankAlchemyType('decompose');

        const fee = getAlchemyCoinCost(mocks.initClientData.itemDetailMap['/items/milk'], 'decompose');
        const output = calculatePriceAfterTax(200) * 2;
        const expected = perHour(output * 0.6 - (50 + fee));

        expect(fee).toBeGreaterThan(0);
        expect(row.profitPerHour).toBeCloseTo(expected, 6);

        // And visibly: the fee is a coin line on the requirement list
        const coinLine = row.profitData.requirementCosts.find((cost) => cost.itemHrid === '/items/coin');
        expect(coinLine.count).toBe(fee);
    });

    test('a decompose rate falls by exactly the fee when the fee is the only thing that moves', () => {
        const withFee = rankAlchemyType('decompose')[0].profitPerHour;

        // The fee is (10 + itemLevel) × 5, so a level-25 milk pays 100 more per
        // action than a level-5 one. Still under the character's alchemy level,
        // so the under-level penalty is not what moved.
        mocks.initClientData.itemDetailMap['/items/milk'].itemLevel = 25;
        const dearer = rankAlchemyType('decompose')[0].profitPerHour;

        expect(withFee - dearer).toBeCloseTo(perHour(100), 6);
    });

    test('transmute nets the drop table against the input and the fee', () => {
        const [row] = rankAlchemyType('transmute');

        const fee = getAlchemyCoinCost(mocks.initClientData.itemDetailMap['/items/ore'], 'transmute');
        const output = calculatePriceAfterTax(900);
        const expected = perHour(output * 0.5 - (10 + fee));

        expect(row.profitPerHour).toBeCloseTo(expected, 6);
    });

    test('an under-levelled item is quoted with the penalty inside, not hidden', () => {
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 8 }];
        const [row] = rankAlchemyType('coinify');

        // perLevel = 0.9 / itemLevel = 0.09, two levels short → 0.7 × (1 - 0.18)
        const rate = 0.7 * (1 - 0.18);
        expect(row.underLevelled).toBe(true);
        expect(row.requiresLevel).toBe(10);
        expect(row.profitData.successRate).toBeCloseTo(rate, 10);
        expect(row.profitPerHour).toBeCloseTo(perHour(500 * rate - 200), 6);
    });

    test('at or above the item level there is no penalty and no flag', () => {
        const [row] = rankAlchemyType('coinify');
        expect(row.underLevelled).toBe(false);
        expect(row.profitData.successRate).toBeCloseTo(0.7, 10);
    });

    test('an action the alchemy level cannot start yields nothing at all', () => {
        mocks.initClientData.actionDetailMap['/actions/alchemy/transmute'].levelRequirement.level = 90;
        expect(rankAlchemyType('transmute')).toEqual([]);
        // The other two are unaffected — the gate is per action
        expect(rankAlchemyType('coinify')).toHaveLength(1);
    });

    test('experience per hour blends the full award with the 10% consolation', () => {
        const [row] = rankAlchemyType('coinify');
        // base XP for coinify is itemLevel + 10 = 20, at multiplier 1
        const perAction = 0.7 * 20 + 0.3 * 20 * 0.1;
        expect(row.xpPerHour).toBeCloseTo(ACTIONS_PER_HOUR * perAction, 6);
    });

    test('a level-less item earns level-0 experience, as on the action panel and queue rows', () => {
        mocks.initClientData = gameData({
            '/items/seal_of_gathering': {
                name: 'Scroll Of Gathering',
                sellPrice: 0,
                alchemyDetail: { decomposeItems: [{ itemHrid: '/items/whey', count: 1 }], bulkMultiplier: 1 },
            },
        });
        const row = rankAlchemyType('decompose').find((r) => r.itemHrid === '/items/seal_of_gathering');
        // decompose base XP at level 0 is 14; 60% success, 10% on failure
        expect(row.xpPerHour).toBeCloseTo(ACTIONS_PER_HOUR * (0.6 * 14 + 0.4 * 1.4), 6);
    });

    test('a transmute table at a 0% success rate is not ranked at all', () => {
        mocks.initClientData = gameData({
            '/items/ore': {
                name: 'Ore',
                itemLevel: 30,
                sellPrice: 500,
                alchemyDetail: {
                    transmuteSuccessRate: 0,
                    transmuteDropTable: [{ itemHrid: '/items/gem', dropRate: 1, minCount: 1, maxCount: 1 }],
                },
            },
        });
        expect(rankAlchemyType('transmute')).toEqual([]);
    });

    test('says nothing at all when there is no game data', () => {
        mocks.initClientData = null;
        expect(rankAlchemyType('coinify')).toEqual([]);
    });
});

describe('alchemyGoldRates', () => {
    test('ranks all three actions against each other, best first', () => {
        const rates = alchemyGoldRates();

        expect(rates.map((rate) => rate.action)).toEqual(['transmute', 'coinify', 'decompose']);
        for (let i = 1; i < rates.length; i++) {
            expect(rates[i - 1].goldPerHour).toBeGreaterThanOrEqual(rates[i].goldPerHour);
        }
    });

    test('hands the planner the shape it ranks on', () => {
        const [best] = alchemyGoldRates();
        expect(best).toMatchObject({
            kind: 'alchemy',
            action: 'transmute',
            actionHrid: '/actions/alchemy/transmute',
            itemHrid: '/items/ore',
            label: 'Transmute Ore',
            requiresLevel: 30,
            underLevelled: false,
        });
        expect(best.goldPerHour).toBeGreaterThan(0);
    });

    test('drops anything that loses money — a rate the planner cannot earn at is not a rate', () => {
        mocks.itemPrices['/items/gem'] = 0;
        mocks.itemPrices['/items/whey'] = 0;
        const rates = alchemyGoldRates();
        expect(rates.map((rate) => rate.action)).toEqual(['coinify']);
    });

    test('offers nothing when nothing pays', () => {
        mocks.itemPrices = { ...mocks.itemPrices, '/items/gem': 0, '/items/whey': 0, '/items/cheese': 1e6 };
        expect(alchemyGoldRates()).toEqual([]);
    });

    test('keeps only the top few, since the planner shows a winner and a handful', () => {
        const many = {};
        for (let i = 0; i < 30; i++) {
            many[`/items/thing_${i}`] = {
                name: `Thing ${i}`,
                itemLevel: 1,
                sellPrice: 100 + i,
                alchemyDetail: { isCoinifiable: true, bulkMultiplier: 1 },
            };
            mocks.inventory.push({
                itemHrid: `/items/thing_${i}`,
                itemLocationHrid: INVENTORY,
                count: 1,
                enhancementLevel: 0,
            });
        }
        mocks.initClientData = gameData(many);

        const rates = alchemyGoldRates({ limit: 5 });
        expect(rates).toHaveLength(5);
        expect(rates[0].goldPerHour).toBeGreaterThanOrEqual(rates[4].goldPerHour);
    });

    test('memoises against the state it was computed for, and lets go on demand', () => {
        const first = alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour;

        // A price moved but the stamp did not: the caller is saying the market
        // data is the same fetch, so the answer is the same answer
        mocks.itemPrices['/items/gem'] = 4000;
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBe(first);

        // A new fetch, or an explicit clear, and it looks again
        expect(alchemyGoldRates({ priceStamp: 2 })[0].goldPerHour).toBeGreaterThan(first);
        clearAlchemyRateCache();
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBeGreaterThan(first);
    });

    test('a price edit or opened order book (priceVersion) looks again under the same fetch stamp', () => {
        const first = alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour;
        mocks.itemPrices['/items/gem'] = 4000;
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBe(first);

        mocks.priceVersion += 1;
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBeGreaterThan(first);
    });

    test('a talisman change (the buff state version) looks again, though the worn items did not move', () => {
        const first = alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour;
        mocks.itemPrices['/items/gem'] = 4000;
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBe(first);

        mocks.buffVersion += 1;
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBeGreaterThan(first);
    });

    test('another character looks again, though everything else about them is the same', () => {
        const first = alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour;
        mocks.itemPrices['/items/gem'] = 4000;
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBe(first);

        mocks.character = 'char2';
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBeGreaterThan(first);
        mocks.character = 'char1';
    });

    describe('handing the page its frames', () => {
        test('gives the same rates as one go, pausing between items', async () => {
            const inOneGo = alchemyGoldRates({ priceStamp: 1 });
            clearAlchemyRateCache();
            const breathe = vi.fn(async () => {});

            expect(await alchemyGoldRatesSliced({ priceStamp: 1 }, breathe)).toEqual(inOneGo);
            expect(breathe.mock.calls.length).toBeGreaterThan(1);
            // Remembered like any other ranking: nothing left to pause between
            breathe.mockClear();
            expect(await alchemyGoldRatesSliced({ priceStamp: 1 }, breathe)).toEqual(inOneGo);
            expect(breathe).not.toHaveBeenCalled();
        });

        test('a price that moves during a pause is not remembered as the old state’s answer', async () => {
            let moved = false;
            await alchemyGoldRatesSliced({ priceStamp: 1 }, async () => {
                if (!moved) mocks.priceVersion += 1;
                moved = true;
            });
            mocks.priceVersion -= 1;
            const breathe = vi.fn(async () => {});
            await alchemyGoldRatesSliced({ priceStamp: 1 }, breathe);
            expect(breathe).toHaveBeenCalled();
        });

        test('a clear during a pause is not undone when the sweep ends', async () => {
            await alchemyGoldRatesSliced({ priceStamp: 1 }, async () => clearAlchemyRateCache());
            const breathe = vi.fn(async () => {});
            await alchemyGoldRatesSliced({ priceStamp: 1 }, breathe);
            expect(breathe).toHaveBeenCalled();
        });

        test('a pause that throws abandons the sweep', async () => {
            await expect(
                alchemyGoldRatesSliced({ priceStamp: 1 }, async () => {
                    throw new Error('gone');
                })
            ).rejects.toThrow('gone');
        });
    });

    test('the pricing mode is part of the state, so switching it looks again', () => {
        const first = alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour;

        // A price moved under a fixed stamp — only a fingerprint change sees it
        mocks.itemPrices['/items/gem'] = 4000;
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBe(first);

        // The mode decides what every output is worth, so it is part of the state
        mocks.settings.profitCalc_pricingMode = 'ask';
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBeGreaterThan(first);
    });

    test('the untradable-cape setting is part of the state, so flipping it looks again', () => {
        const first = alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour;

        mocks.itemPrices['/items/gem'] = 4000;
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBe(first);

        mocks.settings.untradableCapeBaseValue = 'mirror';
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBeGreaterThan(first);
    });

    test('the house is part of the state — its rooms feed efficiency and rare find', () => {
        const first = alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour;

        mocks.itemPrices['/items/gem'] = 4000;
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBe(first);

        mocks.houseRooms = new Map([['/house_rooms/laboratory', { level: 8 }]]);
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBeGreaterThan(first);
    });

    test('a community buff level anyone can donate to is part of it too', () => {
        const first = alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour;

        mocks.itemPrices['/items/gem'] = 4000;
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBe(first);

        mocks.communityBuffs = [{ hrid: '/community_buff_types/production_efficiency', level: 5 }];
        expect(alchemyGoldRates({ priceStamp: 1 })[0].goldPerHour).toBeGreaterThan(first);
    });

    test('a rate carries the ceiling its stock puts on it', () => {
        const ore = alchemyGoldRates().find((rate) => rate.itemHrid === '/items/ore');

        expect(ore.sustainable).toMatchObject({
            units: 100,
            unitLabel: 'Ore',
            verb: 'Transmute',
            source: 'inventory',
            note: OWN_STOCK_NOTE,
        });
        // A hundred goes in, a hundred margins come out — and the total is a
        // hundredth of an hour's worth of the quoted rate, which is the point
        expect(ore.sustainable.gold).toBeCloseTo(ore.sustainable.goldPerUnit * 100, 6);
        expect(ore.sustainable.gold).toBeCloseTo((ore.goldPerHour * 100) / ACTIONS_PER_HOUR, 6);
    });

    test('the ceiling scales with the stack, so one crossbow is worth one crossbow', () => {
        const hundred = alchemyGoldRates().find((rate) => rate.itemHrid === '/items/ore');

        mocks.inventory = mocks.inventory.map((item) =>
            item.itemHrid === '/items/ore' ? { ...item, count: 1 } : item
        );
        const one = alchemyGoldRates().find((rate) => rate.itemHrid === '/items/ore');

        // The per-hour figure is untouched: it was never wrong, it was just
        // never the whole story
        expect(one.goldPerHour).toBeCloseTo(hundred.goldPerHour, 6);
        expect(one.sustainable.gold).toBeCloseTo(hundred.sustainable.gold / 100, 6);
    });

    test('a transmute that can hand its input back does not list that copy as something to sell', () => {
        mocks.initClientData = gameData({
            '/items/ore': {
                name: 'Ore',
                itemLevel: 30,
                sellPrice: 500,
                alchemyDetail: {
                    transmuteSuccessRate: 0.5,
                    transmuteDropTable: [
                        { itemHrid: '/items/gem', dropRate: 0.6, minCount: 1, maxCount: 1 },
                        { itemHrid: '/items/ore', dropRate: 0.4, minCount: 1, maxCount: 1 },
                    ],
                    bulkMultiplier: 1,
                },
            },
        });
        const ore = alchemyGoldRates().find((rate) => rate.itemHrid === '/items/ore');

        // The returned copy goes back in the bag, so its market volume must not bound the rate
        const sold = ore.sells.map((entry) => entry.itemHrid);
        expect(sold).toContain('/items/gem');
        expect(sold).not.toContain('/items/ore');
    });

    test('an item a decompose lists twice, or also drops as a bonus, is one line to sell', () => {
        // The shape of a real charm (8 of the tier below, then 1 more), with the bonus essence as a main output too
        mocks.initClientData = gameData({
            '/items/charm': {
                name: 'Charm',
                itemLevel: 40,
                sellPrice: 500,
                alchemyDetail: {
                    decomposeItems: [
                        { itemHrid: '/items/whey', count: 8 },
                        { itemHrid: '/items/whey', count: 1 },
                        { itemHrid: '/items/alchemy_essence', count: 1 },
                    ],
                    bulkMultiplier: 1,
                },
            },
            '/items/alchemy_essence': { name: 'Alchemy Essence', itemLevel: 1, sellPrice: 1 },
        });
        mocks.itemPrices['/items/alchemy_essence'] = 300;
        mocks.inventory = [{ itemHrid: '/items/charm', itemLocationHrid: INVENTORY, count: 5, enhancementLevel: 0 }];
        const charm = alchemyGoldRates().find(
            (rate) => rate.itemHrid === '/items/charm' && rate.action === 'decompose'
        );

        const whey = charm.sells.filter((sold) => sold.itemHrid === '/items/whey');
        expect(whey).toHaveLength(1);
        expect(whey[0].unitsPerHour).toBeCloseTo(9 * 0.6 * ACTIONS_PER_HOUR, 6);
        expect(whey[0].revenuePerHour).toBeCloseTo(9 * 0.6 * ACTIONS_PER_HOUR * calculatePriceAfterTax(200), 6);

        const essence = charm.sells.filter((sold) => sold.itemHrid === '/items/alchemy_essence');
        expect(essence).toHaveLength(1);
        // The main output at 60%, plus the bonus roll at (100 + item level) / 1800
        expect(essence[0].unitsPerHour).toBeCloseTo((0.6 + 140 / 1800) * ACTIONS_PER_HOUR, 6);
    });

    test('a bulk item spends its bulk per action, so the ceiling is per copy, not per action', () => {
        // Three copies go into every coinify, and come out as three times the coins
        mocks.initClientData = gameData({
            '/items/cheese': {
                name: 'Cheese',
                itemLevel: 10,
                sellPrice: 100,
                alchemyDetail: { isCoinifiable: true, bulkMultiplier: 3 },
            },
        });
        mocks.inventory = [{ itemHrid: '/items/cheese', itemLocationHrid: INVENTORY, count: 30, enhancementLevel: 0 }];
        const cheese = alchemyGoldRates().find((rate) => rate.itemHrid === '/items/cheese');

        // Thirty copies are ten actions
        expect(cheese.sustainable.units).toBe(30);
        expect(cheese.sustainable.goldPerUnit).toBeCloseTo(cheese.goldPerHour / ACTIONS_PER_HOUR / 3, 6);
        expect(cheese.sustainable.gold).toBeCloseTo((cheese.goldPerHour * 10) / ACTIONS_PER_HOUR, 6);
    });

    test('a bulk item held below one bulk is not offered — it cannot start once', () => {
        mocks.initClientData = gameData({
            '/items/cheese': {
                name: 'Cheese',
                itemLevel: 10,
                sellPrice: 100,
                alchemyDetail: { isCoinifiable: true, bulkMultiplier: 3 },
            },
        });
        mocks.inventory = [{ itemHrid: '/items/cheese', itemLocationHrid: INVENTORY, count: 2, enhancementLevel: 0 }];
        expect(alchemyGoldRates().some((rate) => rate.itemHrid === '/items/cheese')).toBe(false);
    });

    test('an item you own none of is not offered — you cannot start it once', () => {
        mocks.inventory = mocks.inventory.filter((item) => item.itemHrid !== '/items/ore');
        expect(alchemyGoldRates().some((rate) => rate.itemHrid === '/items/ore')).toBe(false);

        // And the rest of the ranking is untouched by its absence
        expect(alchemyGoldRates().map((rate) => rate.action)).toEqual(['coinify', 'decompose']);
    });

    test('an enhanced or equipped copy is not stock these rates can spend', () => {
        mocks.inventory = [
            { itemHrid: '/items/ore', itemLocationHrid: INVENTORY, count: 5, enhancementLevel: 3 },
            { itemHrid: '/items/ore', itemLocationHrid: '/item_locations/main_hand', count: 1 },
        ];
        expect(alchemyGoldRates()).toEqual([]);
    });

    test('spending the stock invalidates the memo, or the last one is offered forever', () => {
        const before = alchemyGoldRates({ priceStamp: 1 }).find((rate) => rate.itemHrid === '/items/ore');
        expect(before.sustainable.units).toBe(100);

        mocks.inventory = mocks.inventory.map((item) =>
            item.itemHrid === '/items/ore' ? { ...item, count: 2 } : item
        );

        const after = alchemyGoldRates({ priceStamp: 1 }).find((rate) => rate.itemHrid === '/items/ore');
        expect(after.sustainable.units).toBe(2);
    });

    test('a change of alchemy level invalidates the memo on its own', () => {
        const atForty = alchemyGoldRates({ priceStamp: 1 }).find((rate) => rate.action === 'coinify').goldPerHour;

        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 8 }];
        const underLevelled = alchemyGoldRates({ priceStamp: 1 }).find((rate) => rate.action === 'coinify');

        expect(underLevelled.goldPerHour).toBeLessThan(atForty);
        expect(underLevelled.underLevelled).toBe(true);
    });
});

describe('one sweep resolves the alchemy context once', () => {
    test('a sweep over many items asks for the gear and drinks once, and ranks exactly as one call per item would', () => {
        const overrides = {};
        for (let i = 0; i < 40; i++) {
            overrides[`/items/bulk_${i}`] = {
                name: `Bulk ${i}`,
                itemLevel: 1 + (i % 7),
                sellPrice: 10 * (i + 1),
                alchemyDetail: {
                    isCoinifiable: true,
                    decomposeItems: [{ itemHrid: '/items/whey', count: 1 + (i % 3) }],
                    transmuteSuccessRate: 0.3,
                    transmuteDropTable: [{ itemHrid: '/items/gem', dropRate: 1, minCount: 1, maxCount: 1 }],
                    bulkMultiplier: 1,
                },
            };
            mocks.itemPrices[`/items/bulk_${i}`] = 5 * (i % 5); // some free, some dear: ties and zeros
        }
        mocks.initClientData = gameData(overrides);

        for (const type of ['coinify', 'decompose', 'transmute']) {
            mocks.contextCalls = 0;
            const ranked = rankAlchemyType(type);
            expect(ranked.length).toBeGreaterThan(40);
            expect(mocks.contextCalls).toBeLessThanOrEqual(1);

            // The same items through the calculator one at a time, each resolving its own context
            const method = {
                coinify: 'calculateCoinifyProfit',
                decompose: 'calculateDecomposeProfit',
                transmute: 'calculateTransmuteProfit',
            }[type];
            for (const row of ranked) {
                const alone =
                    type === 'transmute'
                        ? alchemyProfitCalculator[method](row.itemHrid)
                        : alchemyProfitCalculator[method](row.itemHrid, 0);
                expect(row.profitPerHour).toBe(alone.profitPerHour);
                expect(row.profitData.successRate).toBe(alone.successRate);
            }
        }
    });
});
