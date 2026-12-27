/**
 * Alchemy Profit Calculator — success-rate math and the catalyst/tea combo
 * search. calculateCoinifyProfit/Decompose/Transmute pull in a large web of
 * game-data lookups (action stats, equipment speed, drop tables); the
 * dense, self-contained logic worth pinning here is the success-rate formula
 * and the six-combination search that picks the best catalyst+tea setup.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    /** Cached container EVs and how many contained drops each could not price */
    evCache: {},
    evMissing: {},
    alchemyTeaBonus: 0,
    /** Game data returned by dataManager.getInitClientData() */
    initClientData: null,
    /** Active drink slots for /action_types/alchemy */
    drinkSlots: [],
    drinkConcentration: 0,
    /** Equipment speed bonus (decimal) reported by the equipment parser */
    equipmentSpeed: 0,
    /** What calculateActionStats() hands back — tea speed is NOT part of it */
    actionStats: {},
    /** Character skills, so a test can under-level the alchemist */
    skills: [],
    /** Boosted alchemy level from tea (parseTeaSkillLevelBonus), so a test can plan an Alchemy Tea */
    teaSkillLevelBonus: 0,
    /** Default price for getItemPrice() lookups */
    itemPrice: 0,
    /** Per-hrid price overrides, so a test can make catalysts cheap and drops valuable */
    itemPrices: {},
    /** Per-`hrid|side` overrides, for a test that needs the buy and sell sides to differ */
    sidePrices: {},
    estimatedItems: new Set(),
    /** Shop-derived values by hrid, standing in for the Labyrinth Shop conversion */
    shopValues: {},
    /** What resolveActionContext() resolves to when a test wants it to diverge from the raw
     *  dataManager.getActionDrinkSlots()/getEquipment() mocks above — null falls back to
     *  mirroring those, so existing tests that never touch this are unaffected. */
    resolvedDrinks: null,
    resolvedEquipment: null,
    /** hrid:level -> {value, partial} the cape valuation answers for an unlisted untradable cape */
    capeValues: {},
    /** every getUntradableCapeValue call: [hrid, level, options] */
    capeCalls: [],
    /** side -> pricing mode the market-data mock answers */
    pricingModes: {},
    /** Setting values getSettingValue answers (anything else gets its fallback) */
    settings: {},
    /** The character's game mode, for the Iron Cow check */
    gameMode: 'standard',
    /** Untaxed (gross) container EVs, for the personal-use sell-tax switch */
    evGross: {},
    /** Containers whose gross pass left a contained drop unpriced */
    evGrossPartial: new Set(),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (k, f) => (Object.hasOwn(mocks.settings, k) ? mocks.settings[k] : f),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.initClientData,
        getItemDetails: (hrid) => mocks.initClientData?.itemDetailMap?.[hrid] ?? null,
        getSkills: () => mocks.skills,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => mocks.drinkSlots,
        characterData: {},
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getCurrentCharacterGameMode: () => mocks.gameMode,
    },
}));
vi.mock('../../utils/tea-parser.js', () => ({
    getDrinkConcentration: () => mocks.drinkConcentration,
    parseTeaSkillLevelBonus: (...args) =>
        typeof mocks.teaSkillLevelBonus === 'function' ? mocks.teaSkillLevelBonus(...args) : mocks.teaSkillLevelBonus,
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid, options) => {
        const sideKey = `${hrid}|${options?.side}`;
        if (Object.hasOwn(mocks.sidePrices, sideKey)) return mocks.sidePrices[sideKey];
        return Object.hasOwn(mocks.itemPrices, hrid) ? mocks.itemPrices[hrid] : mocks.itemPrice;
    },
    isPriceEstimated: (hrid) => mocks.estimatedItems.has(hrid),
    // Hybrid: buy at the ask, sell at the ask; the stand-in tests flip a side to tell them apart
    getPricingMode: (_context, side) => mocks.pricingModes[side] ?? 'ask',
}));
vi.mock('../../utils/alchemy-shop-value.js', () => ({
    getAlchemyOutputShopValue: (hrid) => mocks.shopValues[hrid] ?? null,
}));
vi.mock('../enhancement/untradable-cape-value.js', () => ({
    getUntradableCapeValue: (hrid, level = 0, options) => {
        mocks.capeCalls.push([hrid, level, options]);
        return mocks.capeValues[hrid + ':' + level] ?? null;
    },
}));
vi.mock('../../utils/buff-parser.js', () => ({ getAlchemySuccessBonus: () => mocks.alchemyTeaBonus }));
vi.mock('../../utils/equipment-parser.js', () => ({
    parseEquipmentTalismanBuff: () => 0,
    parseEquipmentSpeedBonuses: () => mocks.equipmentSpeed,
    debugEquipmentSpeedBonuses: () => [],
    parseEssenceFindBonus: () => 0,
    parseRareFindBonus: () => 0,
}));
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: (...args) =>
        typeof mocks.actionStats === 'function' ? mocks.actionStats(...args) : mocks.actionStats,
}));
// Mirrors the dataManager.getEquipment()/getActionDrinkSlots() mocks above by default, so a
// test only needs to set mocks.resolvedDrinks/resolvedEquipment when it wants the resolved
// (loadout-snapshot-aware) context to diverge from what's raw-slotted.
vi.mock('../../utils/action-context.js', () => {
    const mod = {
        resolveActionContext: () => ({
            equipment: mocks.resolvedEquipment ?? new Map(),
            drinks: mocks.resolvedDrinks ?? mocks.drinkSlots,
        }),
    };
    return { ...mod, resolveLoadoutContext: (actionTypeHrid) => mod.resolveActionContext(actionTypeHrid) };
});
vi.mock('../../utils/house-efficiency.js', () => ({ calculateHouseRareFind: () => 0 }));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null, on: () => () => {} } }));
vi.mock('./expected-value-calculator.js', () => ({
    default: {
        getCachedValue: (hrid) => mocks.evCache[hrid] ?? null,
        // Only the gross (personal-use) pass reaches here; it records no missing count of its own
        calculateContainerValue: (hrid, _initData, ctx) => {
            if (!ctx?.gross) throw new Error('only the gross pass is mocked');
            const partial = mocks.evGrossPartial.has(hrid);
            return { expectedValue: mocks.evGross[hrid] ?? null, isPartial: partial, missingCount: partial ? 1 : 0 };
        },
        containerMissingCounts: { get: (hrid) => mocks.evMissing[hrid] },
        isInitialized: false,
    },
}));

const { default: alchemyProfitCalculator, parseTeaSpeedDetails } = await import('./alchemy-profit-calculator.js');

beforeEach(() => {
    mocks.alchemyTeaBonus = 0;
    mocks.initClientData = null;
    mocks.drinkSlots = [];
    mocks.drinkConcentration = 0;
    mocks.equipmentSpeed = 0;
    mocks.actionStats = {};
    mocks.skills = [];
    mocks.teaSkillLevelBonus = 0;
    mocks.itemPrice = 0;
    mocks.itemPrices = {};
    mocks.sidePrices = {};
    mocks.estimatedItems = new Set();
    mocks.shopValues = {};
    mocks.resolvedDrinks = null;
    mocks.resolvedEquipment = null;
    mocks.capeValues = {};
    mocks.capeCalls = [];
    mocks.pricingModes = {};
    mocks.settings = {};
    mocks.gameMode = 'standard';
    mocks.evGross = {};
    mocks.evGrossPartial = new Set();
});

describe('calculateSuccessRateBreakdown', () => {
    test('with no modifiers, the total is just the base rate', () => {
        const breakdown = alchemyProfitCalculator.calculateSuccessRateBreakdown(0.7);
        expect(breakdown).toEqual({ total: 0.7, base: 0.7, tea: 0, catalyst: 0, levelPenalty: 0 });
    });

    test('catalyst, tea and level penalty combine additively inside the multiplier', () => {
        // base × (1 + catalyst + levelPenalty + tea)
        const breakdown = alchemyProfitCalculator.calculateSuccessRateBreakdown(0.6, 0.15, 0.05, -0.1);
        expect(breakdown.total).toBeCloseTo(0.6 * (1 + 0.15 - 0.1 + 0.05), 10);
    });

    test('is capped at 100%, never overshoots', () => {
        const breakdown = alchemyProfitCalculator.calculateSuccessRateBreakdown(0.7, 0.25, 0.5);
        expect(breakdown.total).toBe(1);
    });

    test('is floored at 0%, never goes negative', () => {
        const breakdown = alchemyProfitCalculator.calculateSuccessRateBreakdown(0.5, 0, 0, -5);
        expect(breakdown.total).toBe(0);
    });

    test('reads live tea bonus when no override is given', () => {
        mocks.alchemyTeaBonus = 0.1;
        const breakdown = alchemyProfitCalculator.calculateSuccessRateBreakdown(0.5);
        expect(breakdown.tea).toBe(0.1);
        expect(breakdown.total).toBeCloseTo(0.55, 10);
    });
});

describe('getUnderLevelPenalty', () => {
    test('uses an explicitly planned Alchemy level instead of the live character level', () => {
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 90 }];
        const plannedSkills = [{ skillHrid: '/skills/alchemy', level: 10 }];

        expect(alchemyProfitCalculator.getUnderLevelPenalty(100, plannedSkills)).toBeCloseTo(-0.81, 10);
        expect(alchemyProfitCalculator.getUnderLevelPenalty(100)).toBeCloseTo(-0.09, 10);
    });

    test('a boosted level from Alchemy Tea can lift the character above the item level', () => {
        // Base 128 + Alchemy Tea's +8 boosted level = 136, above item level 130: no penalty.
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 128 }];
        mocks.teaSkillLevelBonus = 8;
        expect(alchemyProfitCalculator.getUnderLevelPenalty(130)).toBe(0);
    });

    test('without the boost, the same base level is still under the item level', () => {
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 128 }];
        mocks.teaSkillLevelBonus = 0;
        expect(alchemyProfitCalculator.getUnderLevelPenalty(130)).toBeCloseTo((0.9 / 130) * (128 - 130), 10);
    });
});

describe('_bestCatalystCombo', () => {
    // netProfit is highest with a catalyst that costs nothing extra in this
    // fixture (catalystPrice comes from getItemPrice, mocked to 0), so the
    // combo with the highest success rate should always win.
    function baseParams(overrides = {}) {
        return {
            actionType: 'coinify',
            baseSuccessRate: 0.5,
            actionsPerHour: 100,
            efficiencyDecimal: 0,
            actionTime: 10,
            alchemyBonusRevenue: 0,
            computeNetProfit: (successRate) => successRate * 1000, // pure success-rate-driven profit
            computeTeaCost: () => 0,
            ...overrides,
        };
    }

    test('with catalysts free and tea free, the prime catalyst (highest bonus) wins', () => {
        const best = alchemyProfitCalculator._bestCatalystCombo(baseParams());
        expect(best.catalystBonus).toBeCloseTo(0.25, 10); // prime catalyst bonus
        expect(best.successRate).toBeCloseTo(0.5 * 1.25, 10);
    });

    test('a nonzero tea cost can make the no-tea combo win despite a lower success rate', () => {
        const best = alchemyProfitCalculator._bestCatalystCombo(
            baseParams({
                teaBonusOverride: 0.1,
                computeTeaCost: (teaBonus) => (teaBonus > 0 ? 1_000_000 : 0),
            })
        );
        expect(best.teaBonus).toBe(0);
        expect(best.usesTea).toBe(false);
    });

    test('a fixed tea candidate is charged even when it has no Alchemy Success bonus', () => {
        const best = alchemyProfitCalculator._bestCatalystCombo(
            baseParams({
                teaBonusOverride: 0,
                fixedTeaSelection: true,
                computeTeaCost: () => 12_345,
            })
        );

        expect(best.usesTea).toBe(true);
        expect(best.teaBonus).toBe(0);
        expect(best.teaCostPerHour).toBe(12_345);
        expect(best.profitPerHour).toBeLessThan(
            alchemyProfitCalculator._bestCatalystCombo(baseParams({ teaBonusOverride: 0 })).profitPerHour
        );
    });

    test('a catalyst with no price cannot win as a free catalyst', () => {
        mocks.itemPrice = null;

        const best = alchemyProfitCalculator._bestCatalystCombo(baseParams({ fixedTeaSelection: true }));

        expect(best.catalystHrid).toBeNull();
        expect(best.catalystBonus).toBe(0);
    });

    test('the result lists the catalysts it could not price', () => {
        expect(alchemyProfitCalculator._bestCatalystCombo(baseParams()).unpricedCatalysts).toEqual([]);

        mocks.itemPrice = null;
        expect(alchemyProfitCalculator._bestCatalystCombo(baseParams()).unpricedCatalysts).toEqual([
            '/items/catalyst_of_coinification',
            '/items/prime_catalyst',
        ]);
    });

    test('picks among exactly six combinations and returns the best profitPerHour', () => {
        const best = alchemyProfitCalculator._bestCatalystCombo(baseParams());
        // Recompute the best of all 6 manually and confirm they agree
        const combos = [
            { catalyst: 0, tea: 0 },
            { catalyst: 0.15, tea: 0 },
            { catalyst: 0.25, tea: 0 },
        ];
        const maxRate = Math.max(...combos.map((c) => 0.5 * (1 + c.catalyst)));
        expect(best.successRate).toBeCloseTo(maxRate, 10);
    });

    test('respects a level penalty passed through to every combination', () => {
        const withPenalty = alchemyProfitCalculator._bestCatalystCombo(baseParams({ levelPenalty: -0.2 }));
        const withoutPenalty = alchemyProfitCalculator._bestCatalystCombo(baseParams());
        expect(withPenalty.successRate).toBeLessThan(withoutPenalty.successRate);
    });
});

describe('parseTeaSpeedDetails', () => {
    const itemDetailMap = {
        '/items/alchemy_tea': {
            name: 'Alchemy Tea',
            consumableDetail: {
                buffs: [
                    { typeHrid: '/buff_types/action_speed', flatBoost: 0.06 },
                    { typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05 },
                ],
            },
        },
        '/items/catalytic_tea': {
            name: 'Catalytic Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05 }] },
        },
        '/items/coin': { name: 'Coin' },
    };

    test('reads the action_speed flatBoost off each equipped tea', () => {
        const details = parseTeaSpeedDetails([{ itemHrid: '/items/alchemy_tea' }], itemDetailMap);
        expect(details).toEqual([{ name: 'Alchemy Tea', speedBonus: 0.06 }]);
    });

    test('scales with drink concentration like every other tea bonus', () => {
        // 6% base × (1 + 50% concentration) = 9%
        const details = parseTeaSpeedDetails([{ itemHrid: '/items/alchemy_tea' }], itemDetailMap, 0.5);
        expect(details[0].speedBonus).toBeCloseTo(0.09, 10);
    });

    test('teas without a speed buff, empty slots and non-consumables are skipped', () => {
        const details = parseTeaSpeedDetails(
            [{ itemHrid: '/items/catalytic_tea' }, null, {}, { itemHrid: '/items/coin' }, { itemHrid: '/items/nope' }],
            itemDetailMap
        );
        expect(details).toEqual([]);
    });

    test('returns nothing when there are no drinks or no game data', () => {
        expect(parseTeaSpeedDetails([], itemDetailMap)).toEqual([]);
        expect(parseTeaSpeedDetails(null, itemDetailMap)).toEqual([]);
        expect(parseTeaSpeedDetails([{ itemHrid: '/items/alchemy_tea' }], null)).toEqual([]);
    });
});

describe('tea speed is applied on every alchemy path', () => {
    // 20 s base action, 25% equipment speed → calculateActionStats hands back 16 s.
    // Alchemy Tea adds 6% × 1.5 concentration = 9%, and speed sources stack
    // additively → 20 / (1.25 + 0.09) = 14.925... s.
    const BASE_TIME_SECONDS = 20;
    const EQUIPMENT_ONLY_TIME = 16;
    const TEA_SPEED = 0.09;
    const WITH_TEA_TIME = BASE_TIME_SECONDS / (1.25 + TEA_SPEED);

    const ITEM_DETAIL_MAP = {
        '/items/alchemy_tea': {
            name: 'Alchemy Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/action_speed', flatBoost: 0.06 }] },
        },
        '/items/efficiency_tea': {
            name: 'Efficiency Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] },
        },
        '/items/cheese': {
            name: 'Cheese',
            itemLevel: 10,
            sellPrice: 100,
            alchemyDetail: { isCoinifiable: true, bulkMultiplier: 1 },
        },
        '/items/cheese_hat': {
            name: 'Cheese Hat',
            itemLevel: 10,
            sellPrice: 500,
            alchemyDetail: { decomposeItems: [{ itemHrid: '/items/cheese', count: 2 }] },
        },
        '/items/milk': {
            name: 'Milk',
            itemLevel: 10,
            sellPrice: 20,
            alchemyDetail: {
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [{ itemHrid: '/items/cheese', dropRate: 1, minCount: 1, maxCount: 1 }],
            },
        },
        '/items/cheese_hat_refined': {
            name: 'Cheese Hat (Refined)',
            itemLevel: 10,
            alchemyDetail: {
                unrefineDetail: {
                    baseItemHrid: '/items/cheese_hat',
                    shardReturn: { itemHrid: '/items/refinement_shard', count: 2 },
                },
            },
        },
        '/items/refinement_shard': { name: 'Refinement Shard' },
    };

    const alchemyAction = { type: '/action_types/alchemy', baseTimeCost: BASE_TIME_SECONDS * 1e9 };

    /** Each path: the public method, and the item it can actually run on. */
    const paths = [
        ['coinify', (calc) => calc.calculateCoinifyProfit('/items/cheese')],
        ['decompose', (calc) => calc.calculateDecomposeProfit('/items/cheese_hat')],
        ['transmute', (calc) => calc.calculateTransmuteProfit('/items/milk')],
        ['unrefine', (calc) => calc.calculateUnrefineProfit('/items/cheese_hat_refined', 7)],
    ];
    const fixedDrinkPaths = [
        ['coinify', (calc, context) => calc.calculateCoinifyProfit('/items/cheese', 0, false, 0, context)],
        ['decompose', (calc, context) => calc.calculateDecomposeProfit('/items/cheese_hat', 0, false, 0, context)],
        ['transmute', (calc, context) => calc.calculateTransmuteProfit('/items/milk', false, 0, null, context)],
        [
            'unrefine',
            (calc, context) => calc.calculateUnrefineProfit('/items/cheese_hat_refined', 7, false, 0, context),
        ],
    ];

    beforeEach(() => {
        mocks.initClientData = {
            itemDetailMap: ITEM_DETAIL_MAP,
            actionDetailMap: {
                '/actions/alchemy/coinify': alchemyAction,
                '/actions/alchemy/decompose': alchemyAction,
                '/actions/alchemy/transmute': alchemyAction,
                '/actions/alchemy/unrefine': alchemyAction,
            },
        };
        mocks.equipmentSpeed = 0.25;
        mocks.drinkConcentration = 0.5;
        mocks.actionStats = {
            actionTime: EQUIPMENT_ONLY_TIME,
            totalEfficiency: 0,
            efficiencyBreakdown: {},
        };
    });

    test.each(paths)('%s: a speed tea shortens the action and shows up in the breakdown', (_name, run) => {
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.itemPrices =
            _name === 'coinify'
                ? { '/items/cheese': 0 }
                : _name === 'unrefine'
                  ? {
                        '/items/cheese_hat_refined': 100,
                        '/items/cheese_hat': 1_000,
                        '/items/refinement_shard': 100,
                    }
                  : { '/items/cheese': 1_000, '/items/cheese_hat': 100, '/items/milk': 10 };

        const result = run(alchemyProfitCalculator);

        expect(result).not.toBeNull();
        expect(result.actionSpeedBreakdown.tea).toBeCloseTo(TEA_SPEED, 10);
        expect(result.actionSpeedBreakdown.equipment).toBeCloseTo(0.25, 10);
        expect(result.actionSpeedBreakdown.total).toBeCloseTo(0.34, 10);
        expect(result.actionSpeedBreakdown.teaDetails).toEqual([{ name: 'Alchemy Tea', speedBonus: TEA_SPEED }]);
        expect(result.actionTime).toBeCloseTo(WITH_TEA_TIME, 10);
        // actions/hr is derived from the shortened time
        expect(result.actionsPerHour).toBeCloseTo(3600 / WITH_TEA_TIME, 8);
    });

    test.each(paths)('%s: with no speed tea the action time is left exactly as calculated', (_name, run) => {
        mocks.drinkSlots = [];

        const result = run(alchemyProfitCalculator);

        expect(result).not.toBeNull();
        expect(result.actionSpeedBreakdown.tea).toBe(0);
        expect(result.actionSpeedBreakdown.teaDetails).toEqual([]);
        expect(result.actionTime).toBe(EQUIPMENT_ONLY_TIME);
    });

    test.each(fixedDrinkPaths)('%s: a fixed speed-tea candidate pays its tea cost exactly once', (_name, run) => {
        mocks.itemPrices['/items/alchemy_tea'] = 100;
        mocks.alchemyTeaBonus = 0.1;
        const context = {
            equipment: new Map(),
            drinks: [{ itemHrid: '/items/alchemy_tea' }],
            skills: [],
            fixedTeaSelection: true,
        };

        const result = run(alchemyProfitCalculator, context);

        expect(result).not.toBeNull();
        expect(result.successRateBreakdown.tea).toBe(0);
        expect(result.totalTeaCostPerHour).toBeGreaterThan(0);
        expect(result.profitPerHour).toBeCloseTo(
            result.revenuePerHour -
                result.materialCostPerHour -
                result.catalystCostPerHour -
                result.totalTeaCostPerHour,
            6
        );
    });

    test.each(fixedDrinkPaths)('%s: an empty fixed candidate does not inherit live tea', (_name, run) => {
        mocks.alchemyTeaBonus = 0.1;
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        const context = { equipment: new Map(), drinks: [], skills: [], fixedTeaSelection: true };

        const result = run(alchemyProfitCalculator, context);

        expect(result).not.toBeNull();
        expect(result.actionSpeedBreakdown.tea).toBe(0);
        expect(result.successRateBreakdown.tea).toBe(0);
        expect(result.totalTeaCostPerHour).toBe(0);
    });

    test('the action time never drops below the game minimum', () => {
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.actionStats = { actionTime: 3, totalEfficiency: 0, efficiencyBreakdown: {} };

        const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese');

        expect(result.actionTime).toBe(3);
    });

    test.each(paths.slice(0, 3))('%s: a no-tea tooltip winner does not retain live tea speed', (_name, run) => {
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.itemPrices['/items/alchemy_tea'] = 1_000_000;

        const result = run(alchemyProfitCalculator);

        expect(result.winningTeaUsed).toBe(false);
        expect(result.actionTime).toBe(EQUIPMENT_ONLY_TIME);
        expect(result.actionSpeedBreakdown.tea).toBe(0);
        expect(result.totalTeaCostPerHour).toBe(0);
        expect(result.consumableCosts).toEqual([]);
        expect(result.profitPerHour).toBeCloseTo(
            result.revenuePerHour -
                result.materialCostPerHour -
                result.catalystCostPerHour -
                result.totalTeaCostPerHour,
            6
        );
    });

    test.each(paths)('%s: an unpriced tea cannot win the optional tooltip search', (_name, run) => {
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.itemPrices['/items/alchemy_tea'] = null;
        mocks.itemPrices['/items/cheese'] = 100;
        mocks.itemPrices['/items/cheese_hat'] = 100;
        mocks.itemPrices['/items/milk'] = 100;
        mocks.itemPrices['/items/cheese_hat_refined'] = 100;
        mocks.itemPrices['/items/refinement_shard'] = 100;

        const result = run(alchemyProfitCalculator);

        expect(result).not.toBeNull();
        expect(result.winningTeaUsed).toBe(false);
        expect(result.actionSpeedBreakdown.tea).toBe(0);
        expect(result.consumableCosts).toEqual([]);
        expect(result.hasMissingPrices).toBe(false);
    });

    test.each(fixedDrinkPaths)('%s: a fixed unpriced tea marks the result incomplete', (_name, run) => {
        mocks.itemPrices['/items/alchemy_tea'] = null;
        mocks.itemPrices['/items/cheese'] = 100;
        mocks.itemPrices['/items/cheese_hat'] = 100;
        mocks.itemPrices['/items/milk'] = 100;
        mocks.itemPrices['/items/cheese_hat_refined'] = 100;
        mocks.itemPrices['/items/refinement_shard'] = 100;
        const context = {
            equipment: new Map(),
            drinks: [{ itemHrid: '/items/alchemy_tea' }],
            skills: [],
            fixedTeaSelection: true,
        };

        const result = run(alchemyProfitCalculator, context);

        expect(result).not.toBeNull();
        expect(result.winningTeaUsed).toBe(true);
        expect(result.hasMissingPrices).toBe(true);
    });

    test.each(paths.slice(0, 3))('%s: a no-tea tooltip winner does not retain tea efficiency', (_name, run) => {
        mocks.drinkSlots = [{ itemHrid: '/items/efficiency_tea' }];
        mocks.itemPrices['/items/efficiency_tea'] = 1_000_000;
        mocks.actionStats = (_details, options) => {
            const teaEfficiency = options.actionContext?.drinks?.length === 0 ? 0 : 10;
            return {
                actionTime: EQUIPMENT_ONLY_TIME,
                totalEfficiency: teaEfficiency,
                efficiencyBreakdown: { teaEfficiency },
            };
        };

        const result = run(alchemyProfitCalculator);

        expect(result.winningTeaUsed).toBe(false);
        expect(result.efficiency).toBe(0);
        expect(result.efficiencyBreakdown.teaEfficiency).toBe(0);
        expect(result.consumableCosts).toEqual([]);
        expect(result.profitPerHour).toBeCloseTo(
            result.revenuePerHour -
                result.materialCostPerHour -
                result.catalystCostPerHour -
                result.totalTeaCostPerHour,
            6
        );
    });

    test('the live setup charges a speed-only tea despite zero Alchemy Success', () => {
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.itemPrices['/items/alchemy_tea'] = 100;
        vi.stubGlobal('document', { querySelector: () => null });
        try {
            const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese', 0, true);

            expect(result.actionSpeedBreakdown.tea).toBeCloseTo(TEA_SPEED, 10);
            expect(result.totalTeaCostPerHour).toBeGreaterThan(0);
            expect(result.consumableCosts).toHaveLength(1);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('unrefine exposes the same detailed cost and revenue shape as the other alchemy paths', () => {
        mocks.itemPrices['/items/cheese_hat_refined'] = 1_000;
        mocks.itemPrices['/items/cheese_hat'] = 700;
        mocks.itemPrices['/items/refinement_shard'] = 50;

        const result = alchemyProfitCalculator.calculateUnrefineProfit('/items/cheese_hat_refined', 7);

        expect(result.requirementCosts).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    itemHrid: '/items/cheese_hat_refined',
                    enhancementLevel: 7,
                    costPerAction: 1_000,
                }),
            ])
        );
        expect(result.dropRevenues).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ itemHrid: '/items/cheese_hat', enhancementLevel: 7 }),
                expect.objectContaining({ itemHrid: '/items/refinement_shard', count: 2 }),
            ])
        );
        expect(result.catalystCost).toEqual(expect.objectContaining({ itemHrid: null, costPerHour: 0 }));
    });

    test('unrefine names a shard return omitted from profit for lack of a market price', () => {
        mocks.itemPrice = null;
        mocks.itemPrices['/items/cheese_hat_refined'] = 1_000;
        mocks.itemPrices['/items/cheese_hat'] = 700;
        mocks.itemPrices['/items/alchemy_essence'] = 10;
        mocks.itemPrices['/items/small_artisans_crate'] = 10;

        const result = alchemyProfitCalculator.calculateUnrefineProfit('/items/cheese_hat_refined', 7);

        expect(result).not.toBeNull();
        expect(result.unpricedOutputs).toEqual(['/items/refinement_shard']);
        expect(result.dropRevenues.find((drop) => drop.itemHrid === '/items/refinement_shard')).toBeUndefined();
    });

    test('unrefine retains an estimated shard value while marking it uncertain', () => {
        mocks.itemPrices['/items/cheese_hat_refined'] = 1_000;
        mocks.itemPrices['/items/cheese_hat'] = 700;
        mocks.itemPrices['/items/refinement_shard'] = 50;
        mocks.estimatedItems.add('/items/refinement_shard');

        const result = alchemyProfitCalculator.calculateUnrefineProfit('/items/cheese_hat_refined', 7);

        expect(
            result.dropRevenues.find((drop) => drop.itemHrid === '/items/refinement_shard').revenuePerHour
        ).toBeGreaterThan(0);
        expect(result.estimatedOutputs).toEqual(['/items/refinement_shard']);
    });

    test('unrefine tooltip does not keep speed from tea it declines to pay for', () => {
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.itemPrices['/items/alchemy_tea'] = 1_000_000;
        mocks.itemPrices['/items/cheese_hat_refined'] = 1_000;
        mocks.itemPrices['/items/cheese_hat'] = 700;
        mocks.itemPrices['/items/refinement_shard'] = 50;

        const result = alchemyProfitCalculator.calculateUnrefineProfit('/items/cheese_hat_refined', 7);

        expect(result.actionTime).toBe(EQUIPMENT_ONLY_TIME);
        expect(result.actionSpeedBreakdown.tea).toBe(0);
        expect(result.totalTeaCostPerHour).toBe(0);
        expect(result.consumableCosts).toEqual([]);
    });
});

describe('with no actionContext, drinks resolve through one path for every term', () => {
    // Raw dataManager.getActionDrinkSlots() and the resolveActionContext() mock (which stands
    // in for the loadout-snapshot-aware, stock/buff-filtered resolver) are set independently
    // here so a test can prove the calculator reads only the resolved one, never a mix.
    const ITEM_DETAIL_MAP = {
        '/items/alchemy_tea': { name: 'Alchemy Tea' },
        '/items/loadout_tea': { name: 'Loadout Tea' },
        '/items/relic': {
            name: 'Relic',
            itemLevel: 130,
            sellPrice: 1000,
            alchemyDetail: { isCoinifiable: true, bulkMultiplier: 1 },
        },
    };
    const alchemyAction = { type: '/action_types/alchemy', baseTimeCost: 20 * 1e9 };

    beforeEach(() => {
        mocks.initClientData = {
            itemDetailMap: ITEM_DETAIL_MAP,
            actionDetailMap: { '/actions/alchemy/coinify': alchemyAction },
        };
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 122 }];
        mocks.equipmentSpeed = 0;
        mocks.drinkConcentration = 0;
        mocks.actionStats = { actionTime: 20, totalEfficiency: 0, efficiencyBreakdown: {} };
        // +8 boosted alchemy level, but only when a boosting tea (either fixture) is among the
        // drinks actually fed to the penalty/efficiency calc — so the test can tell which set won.
        mocks.teaSkillLevelBonus = (_actionType, drinks) =>
            (drinks || []).some((d) => d?.itemHrid === '/items/alchemy_tea' || d?.itemHrid === '/items/loadout_tea')
                ? 8
                : 0;
    });

    test('a slotted tea with zero stock and no running buff is neither charged nor relieves the under-level penalty', () => {
        // Physically slotted (raw), but resolveActionContext drops it — out of stock, buff expired.
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.itemPrices = { '/items/relic': 0, '/items/alchemy_tea': 500 };
        mocks.resolvedDrinks = [];

        const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/relic');

        expect(result).not.toBeNull();
        expect(result.totalTeaCostPerHour).toBe(0);
        // Level 122 alchemist vs item level 130, no tea-boosted level: full, unrelieved penalty.
        expect(result.successRateBreakdown.levelPenalty).toBeCloseTo((0.9 / 130) * (122 - 130), 10);
    });

    test('a saved loadout snapshot whose drinks differ from the slotted ones prices the snapshot drinks', () => {
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }]; // what is physically slotted
        mocks.resolvedDrinks = [{ itemHrid: '/items/loadout_tea' }]; // what the saved loadout drinks
        mocks.alchemyTeaBonus = 0.2; // makes drinking clearly worth the (cheap) tea cost
        mocks.itemPrices = { '/items/relic': 0, '/items/alchemy_tea': 1, '/items/loadout_tea': 1 };

        const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/relic');

        expect(result).not.toBeNull();
        expect(result.winningTeaUsed).toBe(true);
        expect(result.consumableCosts.map((c) => c.itemHrid)).toEqual(['/items/loadout_tea']);
        // The under-level penalty is relieved too — the same resolved drinks feed both terms.
        expect(result.successRateBreakdown.levelPenalty).toBe(0);
    });

    describe('Alchemy Success follows the same drinks as their cost', () => {
        const CATALYTIC = '/items/catalytic_tea';
        beforeEach(() => {
            mocks.initClientData = {
                ...mocks.initClientData,
                itemDetailMap: {
                    ...ITEM_DETAIL_MAP,
                    [CATALYTIC]: {
                        name: 'Catalytic Tea',
                        consumableDetail: {
                            buffs: [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05, flatBoost: 0 }],
                        },
                    },
                },
            };
            mocks.drinkConcentration = 0.2;
            mocks.itemPrices = { '/items/relic': 0, [CATALYTIC]: 1 };
        });

        test('a loadout tea the live buff map lacks still lifts the success rate', () => {
            mocks.drinkSlots = [];
            mocks.resolvedDrinks = [{ itemHrid: CATALYTIC }];
            mocks.alchemyTeaBonus = 0;

            const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/relic');

            expect(result.winningTeaUsed).toBe(true);
            expect(result.consumableCosts.map((c) => c.itemHrid)).toEqual([CATALYTIC]);
            // 5% × (1 + 20% Drink Concentration)
            expect(result.successRateBreakdown.tea).toBeCloseTo(0.06, 10);
        });

        test('a live tea buff the priced drinks do not include is not a free success bonus', () => {
            mocks.drinkSlots = [{ itemHrid: CATALYTIC }];
            mocks.resolvedDrinks = [];
            mocks.alchemyTeaBonus = 0.06;

            const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/relic');

            expect(result.totalTeaCostPerHour).toBe(0);
            expect(result.successRateBreakdown.tea).toBe(0);
        });

        test('an explicit teaBonusOverride still wins over the drinks', () => {
            mocks.resolvedDrinks = [{ itemHrid: CATALYTIC }];

            const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/relic', 0, false, 0.5);

            expect(result.successRateBreakdown.tea).toBe(0.5);
        });
    });

    test('an explicit actionContext is used as-is, ignoring both the raw slots and the resolved snapshot', () => {
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.resolvedDrinks = [{ itemHrid: '/items/loadout_tea' }];
        mocks.alchemyTeaBonus = 0.2;
        mocks.itemPrices = { '/items/relic': 0, '/items/alchemy_tea': 1, '/items/loadout_tea': 1 };
        const explicitContext = {
            equipment: new Map(),
            drinks: [{ itemHrid: '/items/alchemy_tea' }],
            skills: mocks.skills,
            fixedTeaSelection: true,
        };

        const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/relic', 0, false, null, explicitContext);

        expect(result).not.toBeNull();
        expect(result.consumableCosts.map((c) => c.itemHrid)).toEqual(['/items/alchemy_tea']);
    });
});

describe('official alchemy rules', () => {
    // A level-50 item, so a level-1 alchemist is 49 levels under it.
    const ITEM_DETAIL_MAP = {
        '/items/cheese': {
            name: 'Cheese',
            itemLevel: 50,
            sellPrice: 100,
            alchemyDetail: { isCoinifiable: true, bulkMultiplier: 3 },
        },
        '/items/cheese_hat': {
            name: 'Cheese Hat',
            itemLevel: 50,
            sellPrice: 500,
            alchemyDetail: { decomposeItems: [{ itemHrid: '/items/cheese', count: 2 }] },
        },
        '/items/milk': {
            name: 'Milk',
            itemLevel: 50,
            sellPrice: 20,
            alchemyDetail: {
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [{ itemHrid: '/items/cheese', dropRate: 1, minCount: 1, maxCount: 1 }],
            },
        },
        '/items/enhancing_essence': { name: 'Enhancing Essence' },
    };

    const alchemyAction = { type: '/action_types/alchemy', baseTimeCost: 20e9 };

    const paths = [
        ['coinify', (calc, enh = 0) => calc.calculateCoinifyProfit('/items/cheese', enh)],
        ['decompose', (calc, enh = 0) => calc.calculateDecomposeProfit('/items/cheese_hat', enh)],
        ['transmute', (calc) => calc.calculateTransmuteProfit('/items/milk')],
    ];

    beforeEach(() => {
        mocks.initClientData = {
            itemDetailMap: ITEM_DETAIL_MAP,
            actionDetailMap: {
                '/actions/alchemy/coinify': alchemyAction,
                '/actions/alchemy/decompose': alchemyAction,
                '/actions/alchemy/transmute': alchemyAction,
            },
        };
        mocks.actionStats = { actionTime: 20, totalEfficiency: 0, efficiencyBreakdown: {} };
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 50 }];
    });

    test('base success rates are 70% coinify, 60% decompose, per-item transmute', () => {
        expect(alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese').successRateBreakdown.base).toBe(0.7);
        expect(alchemyProfitCalculator.calculateDecomposeProfit('/items/cheese_hat').successRateBreakdown.base).toBe(
            0.6
        );
        // Transmute reads the rate off the item, not a constant
        expect(alchemyProfitCalculator.calculateTransmuteProfit('/items/milk').successRateBreakdown.base).toBe(0.5);
    });

    test('transmute attempt terms need no price for the item and match the full result under the same setup', () => {
        mocks.itemPrices = { '/items/cheese': 500, '/items/milk': null, '/items/alchemy_tea': 10 };
        mocks.actionStats = { actionTime: 20, totalEfficiency: 25, efficiencyBreakdown: {} };

        // The plain calculator refuses an unpriced input; the terms do not read its price
        expect(alchemyProfitCalculator.calculateTransmuteProfit('/items/milk')).toBeNull();
        const terms = alchemyProfitCalculator.calculateTransmuteAttemptTerms('/items/milk', {
            catalystHrid: null,
            usesTea: false,
        });
        expect(terms).toEqual({
            successRate: 0.5,
            actionsPerHour: (3600 / 20) * 1.25,
            catalystCostPerAttempt: 0,
            catalystUnitsPerAttempt: 0,
            coinCost: 50,
            teaCostPerAttempt: 0,
            catalystHrid: null,
            spendIncomplete: false,
            bulkMultiplier: 1,
        });
        // A search leaves nothing behind that narrows the next full search
        expect(alchemyProfitCalculator._comboFilter).toBeNull();

        // Priced, the full result under the same single candidate agrees
        mocks.itemPrices['/items/milk'] = 100;
        const full = alchemyProfitCalculator
            .calculateCandidateResults('transmute', '/items/milk')
            .find((result) => result.winningCatalystHrid === null && !result.winningTeaUsed);
        expect(full.successRate).toBe(terms.successRate);
        expect(full.actionsPerHour).toBe(terms.actionsPerHour);
    });

    test.each([
        ['coinify', '/items/cheese', (calc, ...a) => calc.calculateCoinifyProfit('/items/cheese', 0, true, ...a)],
        [
            'decompose',
            '/items/cheese_hat',
            (calc, ...a) => calc.calculateDecomposeProfit('/items/cheese_hat', 0, true, ...a),
        ],
    ])('%s metrics match the priced result, and stay when the input has no price', (actionType, itemHrid, profitOf) => {
        // Under-levelled with a tea and a catalyst, so every success term is exercised
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 30 }];
        mocks.actionStats = { actionTime: 20, totalEfficiency: 25, efficiencyBreakdown: {} };
        mocks.itemPrices = { '/items/prime_catalyst': 1000, [itemHrid]: 400 };
        const context = { equipment: new Map(), drinks: [] };
        const metricsOf = () =>
            alchemyProfitCalculator.calculateAlchemyMetrics(actionType, itemHrid, true, 0.1, 'prime', context);

        const priced = profitOf(alchemyProfitCalculator, 0.1, context, 'prime');
        const metrics = metricsOf();
        expect(metrics.successRate).toBeCloseTo(priced.successRate, 12);
        expect(metrics.actionsPerHour).toBeCloseTo(priced.actionsPerHour, 12);
        if (actionType === 'coinify') {
            // 100 sell price × bulk 3 × 5 coins on each success
            expect(metrics.incomePerAttempt).toBeCloseTo(priced.incomePerAttempt, 9);
            expect(metrics.incomePerAttempt).toBeCloseTo(1500 * metrics.successRate, 9);
        } else {
            expect(metrics).not.toHaveProperty('incomePerAttempt');
        }
        // Never a profit figure
        expect(metrics).not.toHaveProperty('profitPerHour');

        // No price for the input: the profit is unknown, the metrics are not
        mocks.itemPrices[itemHrid] = null;
        expect(profitOf(alchemyProfitCalculator, 0.1, context, 'prime')).toBeNull();
        expect(metricsOf()).toEqual(metrics);
    });

    test('alchemy metrics refuse an item that cannot take the action', () => {
        expect(
            alchemyProfitCalculator.calculateAlchemyMetrics('coinify', '/items/cheese_hat', true, 0, 'none')
        ).toBeNull();
        expect(
            alchemyProfitCalculator.calculateAlchemyMetrics('decompose', '/items/cheese', true, 0, 'none')
        ).toBeNull();
        expect(
            alchemyProfitCalculator.calculateAlchemyMetrics('transmute', '/items/cheese', true, 0, 'none')
        ).toBeNull();
    });

    test('transmute attempt terms flag a live drink with no price as an incomplete spend', () => {
        mocks.itemPrices = { '/items/cheese': 500, '/items/milk': null, '/items/alchemy_tea': null };
        mocks.actionStats = { actionTime: 20, totalEfficiency: 25, efficiencyBreakdown: {} };
        mocks.initClientData.itemDetailMap['/items/alchemy_tea'] = {
            name: 'Alchemy Tea',
            consumableDetail: { usableSlots: ['/action_types/alchemy'], buffs: [], defaultCombatTriggers: [] },
        };
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        const terms = alchemyProfitCalculator.calculateTransmuteAttemptTerms('/items/milk', {
            useLiveSetup: true,
            catalystChoice: 'none',
        });
        expect(terms.spendIncomplete).toBe(true);
    });

    test('transmute attempt terms match a real result with a self-return, a winning catalyst and a tea', () => {
        mocks.itemPrices = {
            '/items/cheese': 500,
            '/items/selfy': 100,
            '/items/prime_catalyst': 1000,
            '/items/alchemy_tea': 10,
        };
        mocks.initClientData.itemDetailMap['/items/selfy'] = {
            name: 'Selfy',
            itemLevel: 50,
            sellPrice: 20,
            alchemyDetail: {
                bulkMultiplier: 2,
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [
                    { itemHrid: '/items/selfy', dropRate: 0.3, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/cheese', dropRate: 0.7, minCount: 1, maxCount: 1 },
                ],
            },
        };
        mocks.initClientData.itemDetailMap['/items/alchemy_tea'] = {
            name: 'Alchemy Tea',
            consumableDetail: { usableSlots: ['/action_types/alchemy'], buffs: [], defaultCombatTriggers: [] },
        };
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.alchemyTeaBonus = 0.1;

        const full = alchemyProfitCalculator
            .calculateCandidateResults('transmute', '/items/selfy')
            .find((result) => result.winningCatalystHrid === '/items/prime_catalyst' && result.winningTeaUsed);
        expect(full).toBeDefined();
        const terms = alchemyProfitCalculator.calculateTransmuteAttemptTerms('/items/selfy', {
            catalystHrid: '/items/prime_catalyst',
            usesTea: true,
        });

        expect(full.requirementCosts[0].selfReturnRate).toBe(0.3);
        expect(terms).toEqual({
            successRate: full.successRate,
            actionsPerHour: full.actionsPerHour,
            catalystCostPerAttempt: full.catalystCost.costPerAttempt,
            catalystUnitsPerAttempt: full.catalystCost.costPerAttempt / 1000,
            coinCost: full.requirementCosts.find((cost) => cost.itemHrid === '/items/coin')?.costPerAction || 0,
            teaCostPerAttempt: full.totalTeaCostPerHour / full.actionsPerHour,
            bulkMultiplier: 2,
            catalystHrid: full.winningCatalystHrid ?? null,
            spendIncomplete: false,
        });
        expect(terms.catalystCostPerAttempt).toBeGreaterThan(0);
        expect(terms.teaCostPerAttempt).toBeGreaterThan(0);
    });

    test('transmute attempt terms are null when the action cannot run on the item', () => {
        expect(
            alchemyProfitCalculator.calculateTransmuteAttemptTerms('/items/cheese', { useLiveSetup: true })
        ).toBeNull();
    });

    test.each(paths)('%s: a no-tea candidate does not keep the success rate an Alchemy Tea lifted', (_name, run) => {
        // Level 48 against a level 50 item: the tea's +2 levels cancel the penalty, a no-tea run does not
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 48 }];
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.teaSkillLevelBonus = (_type, slots) => (slots?.length ? 2 : 0);
        mocks.itemPrices = {
            '/items/cheese_hat': 100,
            '/items/cheese': 500,
            '/items/milk': 100,
            '/items/alchemy_tea': 10,
        };
        const pick = (usesTea) => {
            alchemyProfitCalculator._comboFilter = (combo) => combo.catalystHrid === null && combo.usesTea === usesTea;
            try {
                return run(alchemyProfitCalculator);
            } finally {
                alchemyProfitCalculator._comboFilter = null;
            }
        };

        expect(pick(true).successRateBreakdown.levelPenalty).toBe(0);
        expect(pick(false).successRateBreakdown.levelPenalty).toBeCloseTo((0.9 / 50) * (48 - 50), 10);
    });

    test.each(paths)('%s: an at-level character has no penalty in either candidate', (_name, run) => {
        mocks.drinkSlots = [{ itemHrid: '/items/alchemy_tea' }];
        mocks.teaSkillLevelBonus = (_type, slots) => (slots?.length ? 2 : 0);
        mocks.itemPrices = {
            '/items/cheese_hat': 100,
            '/items/cheese': 500,
            '/items/milk': 100,
            '/items/alchemy_tea': 10,
        };
        for (const usesTea of [true, false]) {
            alchemyProfitCalculator._comboFilter = (combo) => combo.catalystHrid === null && combo.usesTea === usesTea;
            try {
                expect(run(alchemyProfitCalculator).successRateBreakdown.levelPenalty).toBe(0);
            } finally {
                alchemyProfitCalculator._comboFilter = null;
            }
        }
    });

    test('keeps a captured self-return recipe priced at its base level', () => {
        mocks.initClientData.itemDetailMap['/items/celestial_alembic'] = {
            hrid: '/items/celestial_alembic',
            name: 'Celestial Alembic',
            sellPrice: 5_000_000,
            itemLevel: 90,
            enhancementCosts: [
                { itemHrid: '/items/alchemy_essence', count: 100 },
                { itemHrid: '/items/holy_cheese', count: 15 },
                { itemHrid: '/items/coin', count: 3115 },
            ],
            alchemyDetail: {
                bulkMultiplier: 1,
                isCoinifiable: true,
                decomposeItems: [
                    { itemHrid: '/items/butter_of_proficiency', count: 10 },
                    { itemHrid: '/items/branch_of_insight', count: 10 },
                    { itemHrid: '/items/sunstone', count: 5 },
                    { itemHrid: '/items/moonstone', count: 25 },
                    { itemHrid: '/items/star_fragment', count: 100 },
                    { itemHrid: '/items/alchemy_essence', count: 180_000 },
                    { itemHrid: '/items/holy_alembic', count: 1 },
                ],
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [
                    { itemHrid: '/items/celestial_alembic', dropRate: 0.88, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/philosophers_stone', dropRate: 0.12, minCount: 1, maxCount: 1 },
                ],
            },
        };
        mocks.sidePrices['/items/celestial_alembic|buy'] = 5_000_000;

        const result = alchemyProfitCalculator.calculateTransmuteProfit('/items/celestial_alembic');

        expect(result.requirementCosts[0]).toMatchObject({
            itemHrid: '/items/celestial_alembic',
            enhancementLevel: 0,
            price: 5_000_000,
        });
        expect(result.enhancementLevel).toBe(0);
    });

    test('calculateAllProfits gives a +N item its transmute row, valued at its own level', () => {
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 90 }];
        mocks.initClientData.itemDetailMap['/items/celestial_alembic'] = {
            hrid: '/items/celestial_alembic',
            name: 'Celestial Alembic',
            sellPrice: 5_000_000,
            itemLevel: 90,
            alchemyDetail: {
                bulkMultiplier: 1,
                isCoinifiable: true,
                decomposeItems: [{ itemHrid: '/items/alchemy_essence', count: 180_000 }],
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [{ itemHrid: '/items/philosophers_stone', dropRate: 1, minCount: 1, maxCount: 1 }],
            },
        };

        const all = alchemyProfitCalculator.calculateAllProfits('/items/celestial_alembic', 5);

        expect(all.transmute).toBeTruthy();
        expect(all.transmute.enhancementLevel).toBe(5);
    });

    test('does not quote enhanced transmute inputs with a same-HRID return before return level is known', () => {
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 90 }];
        mocks.initClientData.itemDetailMap['/items/celestial_alembic'] = {
            hrid: '/items/celestial_alembic',
            name: 'Celestial Alembic',
            sellPrice: 5_000_000,
            itemLevel: 90,
            enhancementCosts: [
                { itemHrid: '/items/alchemy_essence', count: 100 },
                { itemHrid: '/items/holy_cheese', count: 15 },
                { itemHrid: '/items/coin', count: 3115 },
            ],
            alchemyDetail: {
                bulkMultiplier: 1,
                isCoinifiable: true,
                decomposeItems: [
                    { itemHrid: '/items/butter_of_proficiency', count: 10 },
                    { itemHrid: '/items/branch_of_insight', count: 10 },
                    { itemHrid: '/items/sunstone', count: 5 },
                    { itemHrid: '/items/moonstone', count: 25 },
                    { itemHrid: '/items/star_fragment', count: 100 },
                    { itemHrid: '/items/alchemy_essence', count: 180_000 },
                    { itemHrid: '/items/holy_alembic', count: 1 },
                ],
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [
                    { itemHrid: '/items/celestial_alembic', dropRate: 0.88, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/philosophers_stone', dropRate: 0.12, minCount: 1, maxCount: 1 },
                ],
            },
        };

        expect(
            alchemyProfitCalculator.calculateTransmuteProfit('/items/celestial_alembic', false, 0, 'none', null, 10)
        ).toBeNull();
        expect(alchemyProfitCalculator.calculateTransmuteMetrics('/items/celestial_alembic', false, 0, 'none')).toEqual(
            {
                successRate: 0.5,
                actionsPerHour: 180,
            }
        );
    });

    test('XP metrics read Alchemy Success from the selected drinks, not the active character buff map', () => {
        const catalyticTeaHrid = '/items/catalytic_tea';
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 90 }];
        mocks.drinkConcentration = 0.2;
        mocks.alchemyTeaBonus = 0.25;
        mocks.initClientData.itemDetailMap[catalyticTeaHrid] = {
            hrid: catalyticTeaHrid,
            name: 'Catalytic Tea',
            consumableDetail: {
                buffs: [
                    {
                        uniqueHrid: '/buff_uniques/catalytic_tea',
                        typeHrid: '/buff_types/alchemy_success',
                        ratioBoost: 0.05,
                        ratioBoostLevelBonus: 0,
                        flatBoost: 0,
                        flatBoostLevelBonus: 0,
                        startTime: '0001-01-01T00:00:00Z',
                        duration: 300000000000,
                    },
                ],
            },
        };
        const context = { equipment: new Map(), drinks: [{ itemHrid: catalyticTeaHrid }] };

        expect(alchemyProfitCalculator.calculateTransmuteMetrics('/items/milk', false, null, 'none', context)).toEqual({
            successRate: 0.53,
            actionsPerHour: 180,
        });
        expect(
            alchemyProfitCalculator.calculateTransmuteMetrics('/items/milk', false, 0, 'none', context).successRate
        ).toBe(0.5);
    });

    test('coinify pays 5× the item sell price, at bulk scale, and is charged no coin fee', () => {
        const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese');
        const coins = result.dropRevenues.find((d) => d.itemHrid === '/items/coin');
        // sellPrice 100 × bulkMultiplier 3 × 5
        expect(coins.count).toBe(1500);
        // Coinify is free: the only per-attempt cost is the item itself (priced 0 here)
        expect(result.requirementCosts.some((c) => c.itemHrid === '/items/coin')).toBe(false);
        expect(result.costPerAttempt).toBe(0);
    });

    test.each(paths)('%s: being under the item level cuts the success rate', (_name, run) => {
        const atLevel = run(alchemyProfitCalculator);
        mocks.skills = [{ skillHrid: '/skills/alchemy', level: 1 }];
        const underLevelled = run(alchemyProfitCalculator);

        expect(atLevel.successRateBreakdown.levelPenalty).toBe(0);
        // perLevel = 0.9 / 50, 49 levels short
        expect(underLevelled.successRateBreakdown.levelPenalty).toBeCloseTo((0.9 / 50) * -49, 10);
        expect(underLevelled.successRate).toBeLessThan(atLevel.successRate);
    });

    test.each(paths)('%s: a catalyst is paid for only on success, not per attempt', (_name, run) => {
        // Drops worth having, catalysts cheap enough that the combo search takes one
        mocks.itemPrice = 10_000;
        mocks.itemPrices = {
            '/items/catalyst_of_coinification': 100,
            '/items/catalyst_of_decomposition': 100,
            '/items/catalyst_of_transmutation': 100,
            '/items/prime_catalyst': 100,
            // Inputs free, outputs valuable, so a catalyst is always worth buying
            '/items/cheese_hat': 0,
            '/items/milk': 0,
        };

        const result = run(alchemyProfitCalculator);

        expect(result.catalystCost.itemHrid).toBeTruthy();
        expect(result.successRate).toBeLessThan(1);
        // Charging per attempt would be the full 100; consumed on success it is price × rate
        expect(result.catalystCost.costPerAttempt).toBeCloseTo(100 * result.successRate, 8);
        expect(result.catalystCost.costPerSuccess).toBe(100);
    });

    test.each(paths)(
        '%s: Conservation keeps its share of the catalyst, so the catalyst costs (1 - chance) as much',
        async (_name, run) => {
            const { attachTalismanBonuses } = await import('../../utils/talisman-bonuses.js');
            mocks.itemPrice = 10_000;
            mocks.itemPrices = {
                '/items/catalyst_of_coinification': 100,
                '/items/catalyst_of_decomposition': 100,
                '/items/catalyst_of_transmutation': 100,
                '/items/prime_catalyst': 100,
                '/items/cheese_hat': 0,
                '/items/milk': 0,
            };
            const bare = run(alchemyProfitCalculator);
            mocks.resolvedEquipment = attachTalismanBonuses(new Map(), {
                noncombat: { conservation: 0.25 },
                buffs: {},
                combat: {},
            });
            const kept = run(alchemyProfitCalculator);

            // Same catalyst and success rate; a 25% chance to keep it leaves 75% of the 100 x rate bill
            expect(kept.catalystCost.itemHrid).toBe(bare.catalystCost.itemHrid);
            expect(kept.successRate).toBeCloseTo(bare.successRate, 12);
            expect(kept.catalystCost.costPerAttempt).toBeCloseTo(100 * bare.successRate * 0.75, 8);
            expect(kept.catalystCost.costPerAttempt).toBeCloseTo(bare.catalystCost.costPerAttempt * 0.75, 8);
            expect(kept.catalystCost.costPerSuccess).toBe(100);
            // The keep chance rides on the result for readers that model the catalyst themselves
            expect(bare.conservation).toBe(0);
            expect(kept.conservation).toBe(0.25);
        }
    );

    test('a forced prime catalyst with no price leaves transmute risk economics unavailable', () => {
        mocks.itemPrices['/items/prime_catalyst'] = null;

        expect(alchemyProfitCalculator.calculateTransmuteProfit('/items/milk', false, 0, 'prime')).toBeNull();
    });

    test.each([
        [
            'coinify',
            '/items/catalyst_of_coinification',
            (calc) => calc.calculateCoinifyProfit('/items/cheese', 0, true),
        ],
        [
            'decompose',
            '/items/catalyst_of_decomposition',
            (calc) => calc.calculateDecomposeProfit('/items/cheese_hat', 0, true),
        ],
        ['transmute', '/items/catalyst_of_transmutation', (calc) => calc.calculateTransmuteProfit('/items/milk', true)],
    ])('%s: an equipped catalyst with no price does not appear free in live profit', (_name, catalyst, run) => {
        mocks.itemPrices[catalyst] = null;
        const icon = { getAttribute: (name) => (name === 'href' ? `#${catalyst.split('/').at(-1)}` : null) };
        vi.stubGlobal('document', { querySelector: () => icon });

        try {
            expect(run(alchemyProfitCalculator)).toBeNull();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    describe('a forced catalyst choice, as a queued action carries its own catalyst', () => {
        const forced = [
            [
                'coinify',
                0.7,
                '/items/catalyst_of_coinification',
                (calc, choice) => calc.calculateCoinifyProfit('/items/cheese', 0, true, null, null, choice),
            ],
            [
                'decompose',
                0.6,
                '/items/catalyst_of_decomposition',
                (calc, choice) => calc.calculateDecomposeProfit('/items/cheese_hat', 0, true, null, null, choice),
            ],
            [
                'transmute',
                0.5,
                '/items/catalyst_of_transmutation',
                (calc, choice) => calc.calculateTransmuteProfit('/items/milk', true, null, choice),
            ],
        ];

        beforeEach(() => {
            mocks.itemPrices = {
                '/items/catalyst_of_coinification': 100,
                '/items/catalyst_of_decomposition': 100,
                '/items/catalyst_of_transmutation': 100,
                '/items/prime_catalyst': 300,
            };
            // The open panel shows a Prime Catalyst; a forced choice must not read it
            const icon = { getAttribute: (name) => (name === 'href' ? '#prime_catalyst' : null) };
            vi.stubGlobal('document', { querySelector: () => icon });
        });

        afterEach(() => {
            vi.unstubAllGlobals();
        });

        test.each(forced)('%s: "prime" charges the prime catalyst at its rate', (_n, base, _type, run) => {
            const result = run(alchemyProfitCalculator, 'prime');
            expect(result.catalystCost.itemHrid).toBe('/items/prime_catalyst');
            expect(result.successRate).toBeCloseTo(base * 1.25, 10);
            expect(result.catalystCost.costPerAttempt).toBeCloseTo(300 * base * 1.25, 8);
        });

        test.each(forced)('%s: "typeSpecific" picks the catalyst for that kind', (_n, base, type, run) => {
            const result = run(alchemyProfitCalculator, 'typeSpecific');
            expect(result.catalystCost.itemHrid).toBe(type);
            expect(result.successRate).toBeCloseTo(base * 1.15, 10);
        });

        test.each(forced)('%s: "none" ignores the catalyst in the open panel', (_n, base, _type, run) => {
            const result = run(alchemyProfitCalculator, 'none');
            expect(result.catalystCost.itemHrid).toBeNull();
            expect(result.successRate).toBeCloseTo(base, 10);
        });

        test.each(forced)('%s: a forced catalyst with no price gives no result', (_n, _base, _type, run) => {
            mocks.itemPrices['/items/prime_catalyst'] = null;
            expect(run(alchemyProfitCalculator, 'prime')).toBeNull();
        });
    });

    test('decompose enhancing-essence yield doubles with each enhancement level', () => {
        const essence = (level) =>
            alchemyProfitCalculator
                .calculateDecomposeProfit('/items/cheese_hat', level)
                .dropRevenues.find((d) => d.itemHrid === '/items/enhancing_essence').count;

        // round(2 × (0.5 + 0.1 × 1.05^itemLevel) × 2^enhancementLevel)
        const perLevel = 2 * (0.5 + 0.1 * Math.pow(1.05, 50));
        for (const level of [1, 2, 3, 10]) {
            expect(essence(level)).toBe(Math.round(perLevel * Math.pow(2, level)));
        }
        // The doubling itself, read off two levels large enough that rounding no longer bites
        expect(essence(11) / essence(10)).toBeCloseTo(2, 3);
    });

    test('decompose consumes and yields at bulk scale (e.g. Holy Milk, 2 per action)', () => {
        const bulkItem = (bulkMultiplier) => ({
            name: 'Holy Milk',
            itemLevel: 50,
            sellPrice: 40,
            alchemyDetail: { decomposeItems: [{ itemHrid: '/items/cheese', count: 2 }], bulkMultiplier },
        });
        const run = (bulkMultiplier) => {
            mocks.initClientData = {
                ...mocks.initClientData,
                itemDetailMap: { ...ITEM_DETAIL_MAP, '/items/holy_milk': bulkItem(bulkMultiplier) },
            };
            return alchemyProfitCalculator.calculateDecomposeProfit('/items/holy_milk');
        };
        mocks.itemPrices = { '/items/holy_milk': 100, '/items/cheese': 50 };

        const single = run(1);
        const bulk = run(2);

        // Input: two copies consumed per action, each at the per-item price
        const singleInput = single.requirementCosts.find((c) => c.itemHrid === '/items/holy_milk');
        const bulkInput = bulk.requirementCosts.find((c) => c.itemHrid === '/items/holy_milk');
        expect(singleInput).toMatchObject({ count: 1, price: 100, costPerAction: 100 });
        expect(bulkInput).toMatchObject({ count: 2, price: 100, costPerAction: 200 });
        // Per-attempt cost grows by the extra copy (100) plus the coin fee's own
        // bulk scaling ((10 + itemLevel 50) × 5 = 300, already bulk-aware in alchemy-fees)
        expect(bulk.costPerAttempt - single.costPerAttempt).toBeCloseTo(400, 8);
        const singleFee = single.requirementCosts.find((c) => c.itemHrid === '/items/coin');
        const bulkFee = bulk.requirementCosts.find((c) => c.itemHrid === '/items/coin');
        expect(bulkFee.costPerAction).toBe(2 * singleFee.costPerAction);

        // Output: base decompose items double with it
        const singleDrop = single.dropRevenues.find((d) => d.itemHrid === '/items/cheese');
        const bulkDrop = bulk.dropRevenues.find((d) => d.itemHrid === '/items/cheese');
        expect(singleDrop.count).toBe(2);
        expect(bulkDrop.count).toBe(4);
        expect(bulkDrop.revenuePerAttempt).toBeCloseTo(2 * singleDrop.revenuePerAttempt, 8);
    });

    test('an unenhanced decompose yields no enhancing essence at all', () => {
        const result = alchemyProfitCalculator.calculateDecomposeProfit('/items/cheese_hat', 0);
        expect(result.dropRevenues.find((d) => d.itemHrid === '/items/enhancing_essence')).toBeUndefined();
    });

    describe('an output the market cannot price', () => {
        // Left out of the revenue entirely, which understates the profit rather
        // than overstating it — but the reader has to be told, or a partial total
        // reads as a complete one.
        // The bonus drops are priced so each test isolates the output it is about
        const BONUS_PRICES = { '/items/alchemy_essence': 10, '/items/medium_artisans_crate': 10 };

        beforeEach(() => {
            mocks.itemPrice = null;
        });

        test('decompose names it instead of quoting the shortfall in silence', () => {
            mocks.itemPrices = { ...BONUS_PRICES, '/items/cheese_hat': 100 };
            const result = alchemyProfitCalculator.calculateDecomposeProfit('/items/cheese_hat', 0);

            expect(result.unpricedOutputs).toEqual(['/items/cheese']);
            expect(result.dropRevenues.find((d) => d.itemHrid === '/items/cheese')).toBeUndefined();
        });

        test('coins an item decomposes into count at their face, untaxed, never as unpriced', () => {
            mocks.itemPrices = { ...BONUS_PRICES, '/items/cheese_hat': 100, '/items/cheese': 50 };
            const before = alchemyProfitCalculator.calculateDecomposeProfit('/items/cheese_hat', 0);
            const detail = mocks.initClientData.itemDetailMap['/items/cheese_hat'].alchemyDetail;
            const own = detail.decomposeItems;
            // The shape of a Giant Pouch: coins among the items
            detail.decomposeItems = [...own, { itemHrid: '/items/coin', count: 5_000 }];
            try {
                const result = alchemyProfitCalculator.calculateDecomposeProfit('/items/cheese_hat', 0);
                expect(result.unpricedOutputs).toEqual([]);
                const coins = result.dropRevenues.find((drop) => drop.itemHrid === '/items/coin');
                expect(coins.price).toBe(1);
                expect(coins.revenuePerAttempt).toBeCloseTo(5_000 * result.successRate, 6);
                expect(result.profitPerAction - before.profitPerAction).toBeCloseTo(5_000 * result.successRate, 4);
            } finally {
                detail.decomposeItems = own;
            }
        });

        test('decompose counts the enhancing essence it could not price', () => {
            mocks.itemPrices = { ...BONUS_PRICES, '/items/cheese_hat': 100, '/items/cheese': 50 };
            const result = alchemyProfitCalculator.calculateDecomposeProfit('/items/cheese_hat', 2);

            expect(result.unpricedOutputs).toEqual(['/items/enhancing_essence']);
        });

        test('transmute names its unpriced drop', () => {
            mocks.itemPrices = { ...BONUS_PRICES, '/items/milk': 10 };
            const result = alchemyProfitCalculator.calculateTransmuteProfit('/items/milk');

            expect(result.unpricedOutputs).toEqual(['/items/cheese']);
        });

        test('transmute does not call its own self-return unpriced — it is credited at the buy price', () => {
            mocks.initClientData.itemDetailMap = {
                ...mocks.initClientData.itemDetailMap,
                '/items/cape': {
                    name: 'Cape',
                    itemLevel: 50,
                    sellPrice: 100_000,
                    alchemyDetail: {
                        transmuteSuccessRate: 0.5,
                        bulkMultiplier: 1,
                        transmuteDropTable: [
                            { itemHrid: '/items/cape', dropRate: 0.9, minCount: 1, maxCount: 1 },
                            { itemHrid: '/items/cheese', dropRate: 0.1, minCount: 1, maxCount: 1 },
                        ],
                    },
                },
            };
            // The cape has an ask to buy at but no sell-side price
            mocks.itemPrices = { ...BONUS_PRICES, '/items/cheese': 50 };
            mocks.sidePrices = { '/items/cape|buy': 1_000, '/items/cape|sell': null };

            const result = alchemyProfitCalculator.calculateTransmuteProfit('/items/cape');

            expect(result.unpricedOutputs).toEqual([]);
            // 90% of successes return the cape, credited at its 1,000 buy price
            expect(result.selfReturnValue).toBeCloseTo(1_000 * 0.9 * result.successRate, 8);
            // ...and the drop list carries that branch at the same valuation, not as a zero payout
            const selfReturn = result.dropRevenues.find((d) => d.itemHrid === '/items/cape');
            expect(selfReturn).toMatchObject({ isSelfReturn: true, price: 1_000, dropRate: 0.9, revenuePerHour: 0 });
        });

        test('decompose values a Labyrinth Token through the shop, after the market cut, instead of calling it unpriced', async () => {
            const { calculatePriceAfterTax } = await import('../../utils/profit-helpers.js');
            mocks.initClientData.itemDetailMap = {
                ...mocks.initClientData.itemDetailMap,
                '/items/seal_of_gathering': {
                    name: 'Scroll Of Gathering',
                    alchemyDetail: { decomposeItems: [{ itemHrid: '/items/labyrinth_token', count: 5 }] },
                },
            };
            mocks.itemPrices = {
                ...BONUS_PRICES,
                '/items/small_artisans_crate': 10,
                '/items/seal_of_gathering': 1_000,
            };
            const shop = { valuePerUnit: 400, sourceItemHrid: '/items/shard', sourceItemName: 'Shard' };
            mocks.shopValues = { '/items/labyrinth_token': shop };

            const result = alchemyProfitCalculator.calculateDecomposeProfit('/items/seal_of_gathering', 0);

            expect(result.unpricedOutputs).toEqual([]);
            expect(result.shopValuedOutputs).toEqual([{ itemHrid: '/items/labyrinth_token', ...shop }]);
            const token = result.dropRevenues.find((d) => d.itemHrid === '/items/labyrinth_token');
            // 5 tokens at 400 less the market cut (realizing the shop item is a market sale), on each success
            expect(token).toMatchObject({ count: 5, price: 400, isShopValued: true });
            expect(token.revenuePerAttempt).toBeCloseTo(5 * calculatePriceAfterTax(400) * result.successRate, 8);
        });

        test('a Labyrinth Token the shop cannot value either stays unpriced', () => {
            mocks.initClientData.itemDetailMap = {
                ...mocks.initClientData.itemDetailMap,
                '/items/seal_of_gathering': {
                    name: 'Scroll Of Gathering',
                    alchemyDetail: { decomposeItems: [{ itemHrid: '/items/labyrinth_token', count: 5 }] },
                },
            };
            mocks.itemPrices = {
                ...BONUS_PRICES,
                '/items/small_artisans_crate': 10,
                '/items/seal_of_gathering': 1_000,
            };

            const result = alchemyProfitCalculator.calculateDecomposeProfit('/items/seal_of_gathering', 0);

            expect(result.unpricedOutputs).toEqual(['/items/labyrinth_token']);
            expect(result.shopValuedOutputs).toEqual([]);
        });

        test('a fully priced run reports nothing missing', () => {
            mocks.itemPrices = { ...BONUS_PRICES, '/items/cheese_hat': 100, '/items/cheese': 50 };
            expect(alchemyProfitCalculator.calculateDecomposeProfit('/items/cheese_hat', 0).unpricedOutputs).toEqual(
                []
            );
        });

        test.each(paths)('%s names an unpriced alchemy essence and crate instead of counting them at 0', (_n, run) => {
            // Inputs and base outputs priced; only the bonus drops have no market
            mocks.itemPrices = { '/items/cheese': 50, '/items/cheese_hat': 100, '/items/milk': 10 };

            const result = run(alchemyProfitCalculator);

            expect(result.unpricedOutputs).toEqual(
                expect.arrayContaining(['/items/alchemy_essence', '/items/medium_artisans_crate'])
            );
            const essence = result.dropRevenues.find((d) => d.itemHrid === '/items/alchemy_essence');
            expect(essence.revenuePerHour).toBe(0);
        });
    });

    test.each([
        ['decompose', '/items/cheese_hat', (calc) => calc.calculateDecomposeProfit('/items/cheese_hat')],
        ['transmute', '/items/milk', (calc) => calc.calculateTransmuteProfit('/items/milk')],
    ])('%s preserves an estimated output value but marks its price uncertain', (_name, inputHrid, run) => {
        mocks.itemPrices[inputHrid] = 100;
        mocks.itemPrices['/items/cheese'] = 500;
        mocks.estimatedItems.add('/items/cheese');

        const result = run(alchemyProfitCalculator);

        expect(result.unpricedOutputs).toEqual([]);
        expect(result.dropRevenues.find((drop) => drop.itemHrid === '/items/cheese').revenuePerHour).toBeGreaterThan(0);
        expect(result.estimatedOutputs).toEqual(['/items/cheese']);
    });

    describe('the candidate list a different objective picks from', () => {
        test.each([
            [
                'decompose',
                '/items/cheese_hat',
                '/items/catalyst_of_decomposition',
                (calc) => calc.calculateDecomposeProfit('/items/cheese_hat'),
            ],
            [
                'transmute',
                '/items/milk',
                '/items/catalyst_of_transmutation',
                (calc) => calc.calculateTransmuteProfit('/items/milk'),
            ],
            [
                'coinify',
                '/items/cheese',
                '/items/catalyst_of_coinification',
                (calc) => calc.calculateCoinifyProfit('/items/cheese'),
            ],
        ])(
            '%s: one full result per catalyst/tea candidate; the default search is unchanged',
            (type, hrid, typeCatalyst, run) => {
                mocks.itemPrices = {
                    [hrid]: 100,
                    '/items/cheese': 500,
                    [typeCatalyst]: 50,
                    '/items/prime_catalyst': 80,
                };
                const before = run(alchemyProfitCalculator);

                const candidates = alchemyProfitCalculator.calculateCandidateResults(type, hrid);

                // The search's own candidates: no / type-specific / prime catalyst, each with and without drinks
                expect(candidates.map((r) => r.winningCatalystHrid)).toEqual([
                    null,
                    null,
                    typeCatalyst,
                    typeCatalyst,
                    '/items/prime_catalyst',
                    '/items/prime_catalyst',
                ]);
                // The seller's pick is the best of them on the seller's terms
                expect(before.profitPerHour).toBeCloseTo(Math.max(...candidates.map((r) => r.profitPerHour)), 8);
                // And listing them leaves the default search exactly as it was
                expect(run(alchemyProfitCalculator)).toEqual(before);
                expect(alchemyProfitCalculator._comboFilter).toBeNull();
            }
        );

        test('an unpriced catalyst is no candidate, as it is no option in the search', () => {
            mocks.itemPrices = {
                '/items/cheese_hat': 100,
                '/items/cheese': 500,
                '/items/catalyst_of_decomposition': null,
                '/items/prime_catalyst': null,
            };
            const candidates = alchemyProfitCalculator.calculateCandidateResults('decompose', '/items/cheese_hat');
            expect(candidates.map((r) => r.winningCatalystHrid)).toEqual([null, null]);
            expect(candidates[0].unpricedCatalysts).toEqual([
                '/items/catalyst_of_decomposition',
                '/items/prime_catalyst',
            ]);
        });

        test('decompose candidates take a level and what the piece cost the caller, with no quote for it', () => {
            const at = (inputCost) =>
                alchemyProfitCalculator.calculateCandidateResults('decompose', '/items/cheese_hat', null, {
                    enhancementLevel: 7,
                    inputCost,
                });
            const free = at(0);
            const paid = at(500);
            expect(free.length).toBeGreaterThan(0);
            free.forEach((result, index) => {
                expect(result.enhancementLevel).toBe(7);
                expect(result.revenuePerHour).toBe(paid[index].revenuePerHour);
                // The piece is the only thing that changed, whichever catalyst and drinks the candidate has
                expect((result.profitPerHour - paid[index].profitPerHour) / result.actionsPerHour).toBeCloseTo(500, 6);
            });
        });

        test('an action that does not apply has no candidates', () => {
            mocks.itemPrices = { '/items/milk': 100 };
            expect(alchemyProfitCalculator.calculateCandidateResults('decompose', '/items/milk')).toEqual([]);
            // Cheese Hat is not coinifiable, and unrefine has no candidate list
            expect(alchemyProfitCalculator.calculateCandidateResults('coinify', '/items/cheese_hat')).toEqual([]);
            expect(alchemyProfitCalculator.calculateCandidateResults('unrefine', '/items/cheese')).toEqual([]);
        });
    });
});

describe('success rates the game panel showed (2026-09-23, level 130 alchemist)', () => {
    // Catalytic Tea 5% at 20% Drink Concentration = +6%, additive with the catalyst
    const TEA = 0.05 * 1.2;
    const rate = (base, catalyst) =>
        alchemyProfitCalculator.calculateSuccessRateBreakdown(base, catalyst, TEA, 0).total;

    test.each([
        ['refined cape transmute (base 50%)', 0.5, 0.53, 0.655],
        ['scroll decompose', 0.6, 0.636, 0.786],
        ['donut coinify', 0.7, 0.742, 0.917],
    ])('%s: tea alone and tea with Prime Catalyst', (_label, base, withTea, withPrime) => {
        expect(rate(base, 0)).toBeCloseTo(withTea, 10);
        expect(rate(base, 0.25)).toBeCloseTo(withPrime, 10);
    });
});

describe('_forcedCatalystCombo', () => {
    function baseParams(overrides = {}) {
        return {
            actionType: 'transmute',
            baseSuccessRate: 0.5,
            actionsPerHour: 100,
            efficiencyDecimal: 0,
            actionTime: 20,
            alchemyBonusRevenue: 0,
            computeNetProfit: (successRate) => 1000 * successRate,
            computeTeaCost: () => 0,
            teaBonusOverride: 0,
            ...overrides,
        };
    }

    test('"none" applies no catalyst bonus or cost regardless of price data', () => {
        mocks.itemPrices['/items/catalyst_of_transmutation'] = 5000;
        mocks.itemPrices['/items/prime_catalyst'] = 50000;

        const combo = alchemyProfitCalculator._forcedCatalystCombo(baseParams({ catalystChoice: 'none' }));

        expect(combo.catalystHrid).toBeNull();
        expect(combo.catalystBonus).toBe(0);
        expect(combo.catalystPrice).toBe(0);
        expect(combo.successRateBreakdown.total).toBe(0.5); // unmodified base rate
    });

    test('"typeSpecific" forces the type-specific catalyst for the given actionType', () => {
        mocks.itemPrices['/items/catalyst_of_transmutation'] = 5000;

        const combo = alchemyProfitCalculator._forcedCatalystCombo(baseParams({ catalystChoice: 'typeSpecific' }));

        expect(combo.catalystHrid).toBe('/items/catalyst_of_transmutation');
        expect(combo.catalystBonus).toBe(0.15);
        expect(combo.catalystPrice).toBe(5000);
        expect(combo.successRateBreakdown.total).toBeCloseTo(0.5 * 1.15, 10);
    });

    test('"prime" forces the prime catalyst regardless of actionType', () => {
        mocks.itemPrices['/items/prime_catalyst'] = 50000;

        const combo = alchemyProfitCalculator._forcedCatalystCombo(baseParams({ catalystChoice: 'prime' }));

        expect(combo.catalystHrid).toBe('/items/prime_catalyst');
        expect(combo.catalystBonus).toBe(0.25);
        expect(combo.catalystPrice).toBe(50000);
        expect(combo.successRateBreakdown.total).toBeCloseTo(0.5 * 1.25, 10);
    });

    test('catalyst cost is charged per attempt scaled by the resulting success rate', () => {
        mocks.itemPrices['/items/prime_catalyst'] = 1000;

        const combo = alchemyProfitCalculator._forcedCatalystCombo(baseParams({ catalystChoice: 'prime' }));

        // successRate = 0.5 × 1.25 = 0.625; catalystCostPerAttempt = price × successRate
        expect(combo.catalystCostPerAttempt).toBeCloseTo(1000 * 0.625, 10);
    });

    test('does not choose a catalyst just because it is not the most profitable one', () => {
        // A forced "none" choice must be honored even when a catalyst would clearly be more
        // profitable — this method never searches for the best option, unlike _bestCatalystCombo.
        mocks.itemPrices['/items/prime_catalyst'] = 1; // trivially cheap, would win any search

        const combo = alchemyProfitCalculator._forcedCatalystCombo(
            baseParams({ catalystChoice: 'none', computeNetProfit: () => 1_000_000 })
        );

        expect(combo.catalystHrid).toBeNull();
    });

    test('a forced catalyst with no market price cannot become a free catalyst', () => {
        mocks.itemPrices['/items/prime_catalyst'] = null;

        expect(alchemyProfitCalculator._forcedCatalystCombo(baseParams({ catalystChoice: 'prime' }))).toBeNull();
    });
});

describe('essence and crate bonus drops follow the pricing mode', () => {
    // A low item level keeps the bonus crate small_artisans_crate, and neither bonus
    // item is openable, so both must be priced through getItemPrice like every other
    // price in this file rather than a raw marketAPI.getPrice(...).bid lookup.
    const ITEM_DETAIL_MAP = {
        '/items/cheese': {
            name: 'Cheese',
            itemLevel: 10,
            sellPrice: 100,
            alchemyDetail: { isCoinifiable: true, bulkMultiplier: 1 },
        },
        '/items/alchemy_essence': { name: 'Alchemy Essence', isOpenable: false },
        '/items/small_artisans_crate': { name: "Small Artisan's Crate", isOpenable: false },
    };

    const alchemyAction = { type: '/action_types/alchemy', baseTimeCost: 20e9 };

    beforeEach(() => {
        mocks.initClientData = {
            itemDetailMap: ITEM_DETAIL_MAP,
            actionDetailMap: { '/actions/alchemy/coinify': alchemyAction },
        };
        mocks.actionStats = { actionTime: 20, totalEfficiency: 0, efficiencyBreakdown: {} };
    });

    test('a non-openable essence is priced through getItemPrice, not a raw bid lookup', () => {
        // getPrice() on the marketplace mock always returns null (→ .bid would be 0);
        // getItemPrice() is mocked per-hrid, so a nonzero result here only comes from
        // routing through the pricing-mode-aware helper.
        mocks.itemPrices['/items/alchemy_essence'] = 777;

        const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese');

        const essenceDrop = result.dropRevenues.find((d) => d.itemHrid === '/items/alchemy_essence');
        expect(essenceDrop.price).toBe(777);
    });

    test('a non-openable rare crate is priced through getItemPrice, not a raw bid lookup', () => {
        mocks.itemPrices['/items/small_artisans_crate'] = 4321;

        const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese');

        const crateDrop = result.dropRevenues.find((d) => d.itemHrid === '/items/small_artisans_crate');
        expect(crateDrop.price).toBe(4321);
    });

    test.each(['essence', 'crate'])(
        'a market-sold %s bonus drop pays the sale tax, its listed price stays raw',
        async (kind) => {
            const { calculatePriceAfterTax } = await import('../../utils/profit-helpers.js');
            const hrid = kind === 'essence' ? '/items/alchemy_essence' : '/items/small_artisans_crate';
            mocks.itemPrices[hrid] = 1000;

            const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese');

            const drop = result.dropRevenues.find((d) => d.itemHrid === hrid);
            expect(drop.price).toBe(1000);
            expect(drop.revenuePerAttempt).toBeCloseTo(drop.dropRate * calculatePriceAfterTax(1000), 10);
            expect(drop.revenuePerHour).toBeCloseTo(drop.dropsPerHour * calculatePriceAfterTax(1000), 10);
            expect(drop.revenuePerHour).toBeLessThan(drop.dropsPerHour * 1000);
        }
    );

    test('an openable bonus crate keeps its expected value, which has already paid the tax', () => {
        mocks.initClientData = {
            ...mocks.initClientData,
            itemDetailMap: {
                ...ITEM_DETAIL_MAP,
                '/items/small_artisans_crate': { name: "Small Artisan's Crate", isOpenable: true },
            },
        };
        mocks.evCache = { '/items/small_artisans_crate': 5000 };
        mocks.evMissing = {};

        const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese');

        const crate = result.dropRevenues.find((d) => d.itemHrid === '/items/small_artisans_crate');
        expect(crate.revenuePerAttempt).toBeCloseTo(crate.dropRate * 5000, 10);
    });

    test('hybrid vs conservative: essence/crate prices move with whatever getItemPrice returns', () => {
        // getItemPrice already encodes the pricing-mode choice; this file only has to
        // hand the hrid through, so a mode-dependent mock price should show up unmodified.
        mocks.itemPrices['/items/alchemy_essence'] = 100; // stand-in for "conservative" (bid)
        const conservative = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese');
        expect(conservative.dropRevenues.find((d) => d.itemHrid === '/items/alchemy_essence').price).toBe(100);

        mocks.itemPrices['/items/alchemy_essence'] = 150; // stand-in for "hybrid" (mid ask/bid)
        const hybrid = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese');
        expect(hybrid.dropRevenues.find((d) => d.itemHrid === '/items/alchemy_essence').price).toBe(150);
    });
});

describe('a partially priced bonus crate is not reported as a firm figure', () => {
    const detail = (isOpenable) => ({
        '/items/cheese': {
            name: 'Cheese',
            itemLevel: 10,
            sellPrice: 100,
            alchemyDetail: { isCoinifiable: true, bulkMultiplier: 1 },
        },
        '/items/alchemy_essence': { name: 'Alchemy Essence', isOpenable: false },
        '/items/small_artisans_crate': { name: "Small Artisan's Crate", isOpenable },
    });

    beforeEach(() => {
        mocks.initClientData = {
            itemDetailMap: detail(true),
            actionDetailMap: { '/actions/alchemy/coinify': { type: '/action_types/alchemy', baseTimeCost: 20e9 } },
        };
        mocks.actionStats = { actionTime: 20, totalEfficiency: 0, efficiencyBreakdown: {} };
        mocks.itemPrices = { '/items/alchemy_essence': 10 };
        mocks.evCache = { '/items/small_artisans_crate': 5000 };
        mocks.evMissing = {};
    });

    test('a positive EV with an unpriced contained drop lists the crate as unpriced', () => {
        mocks.evMissing = { '/items/small_artisans_crate': 1 };
        const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese');
        expect(result.unpricedOutputs).toContain('/items/small_artisans_crate');
    });

    test('a fully priced crate EV is not flagged', () => {
        mocks.evMissing = { '/items/small_artisans_crate': 0 };
        const result = alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese');
        expect(result.unpricedOutputs).not.toContain('/items/small_artisans_crate');
    });
});

describe('untradable capes in alchemy', () => {
    const CAPE = '/items/gatherer_cape';
    const REFINED = '/items/gatherer_cape_refined';
    const back = { equipmentDetail: { type: '/equipment_types/back' } };
    const alchemyAction = { type: '/action_types/alchemy', baseTimeCost: 20 * 1e9 };

    beforeEach(() => {
        mocks.initClientData = {
            itemDetailMap: {
                [CAPE]: {
                    name: 'Gatherer Cape',
                    itemLevel: 10,
                    sellPrice: 100000,
                    ...back,
                    alchemyDetail: { isCoinifiable: true, bulkMultiplier: 1 },
                },
                [REFINED]: {
                    name: 'Gatherer Cape (Refined)',
                    itemLevel: 10,
                    ...back,
                    alchemyDetail: {
                        unrefineDetail: {
                            baseItemHrid: CAPE,
                            shardReturn: { itemHrid: '/items/refinement_shard', count: 2 },
                        },
                    },
                },
                '/items/old_rag': {
                    name: 'Old Rag',
                    itemLevel: 10,
                    sellPrice: 5,
                    alchemyDetail: { decomposeItems: [{ itemHrid: CAPE, count: 1 }], bulkMultiplier: 1 },
                },
                '/items/milk': {
                    name: 'Milk',
                    itemLevel: 10,
                    sellPrice: 20,
                    alchemyDetail: {
                        transmuteSuccessRate: 0.5,
                        transmuteDropTable: [{ itemHrid: CAPE, dropRate: 0.5, minCount: 1, maxCount: 3 }],
                    },
                },
                '/items/refinement_shard': { name: 'Refinement Shard' },
            },
            actionDetailMap: {
                '/actions/alchemy/coinify': alchemyAction,
                '/actions/alchemy/decompose': alchemyAction,
                '/actions/alchemy/transmute': alchemyAction,
                '/actions/alchemy/unrefine': alchemyAction,
            },
        };
        mocks.actionStats = { actionTime: 16, totalEfficiency: 0, efficiencyBreakdown: {} };
        // The market has nothing on any cape; the shard and the rag are ordinary
        mocks.itemPrice = null;
        mocks.itemPrices = { '/items/refinement_shard': 50, '/items/old_rag': 10, '/items/milk': 10 };
    });

    test('unrefine: a refined +5 cape in and an enhanced base cape out are both valued, the output untaxed', () => {
        mocks.capeValues = {
            [`${REFINED}:5`]: { value: 5000, partial: false },
            [`${CAPE}:5`]: { value: 3000, partial: false },
        };

        const result = alchemyProfitCalculator.calculateUnrefineProfit(REFINED, 5);

        expect(result).not.toBeNull();
        expect(result.requirementCosts[0]).toMatchObject({
            itemHrid: REFINED,
            enhancementLevel: 5,
            costPerAction: 5000,
        });
        const capeDrop = result.dropRevenues.find((drop) => drop.itemHrid === CAPE);
        expect(capeDrop).toMatchObject({ price: 3000, revenuePerAttempt: 3000, enhancementLevel: 5 });
        // Revenue is the cape untaxed plus the (taxed) shards the market does quote
        const shardDrop = result.dropRevenues.find((drop) => drop.itemHrid === '/items/refinement_shard');
        expect(result.incomePerAttempt).toBeCloseTo(3000 + shardDrop.revenuePerAttempt, 8);
        expect(result.estimatedOutputs).toContain(CAPE);
        expect(result.assumedCapes).toEqual([
            { itemHrid: REFINED, enhancementLevel: 5, value: 5000, partial: false },
            { itemHrid: CAPE, enhancementLevel: 5, value: 3000, partial: false },
        ]);
    });

    test('unrefine: a cape nothing can value stays unpriced (no row), never free', () => {
        expect(alchemyProfitCalculator.calculateUnrefineProfit(REFINED, 5)).toBeNull();
        // The input alone valued is not enough: the output has no price either
        mocks.capeValues = { [`${REFINED}:5`]: { value: 5000, partial: false } };
        expect(alchemyProfitCalculator.calculateUnrefineProfit(REFINED, 5)).toBeNull();
    });

    test('unrefine: a cape the book does quote (an Iron Cow vendor value) is that quote, never the assumption', () => {
        mocks.itemPrices[REFINED] = 100000;
        mocks.itemPrices[CAPE] = 100000;
        mocks.capeValues = {
            [`${REFINED}:5`]: { value: 999, partial: false },
            [`${CAPE}:5`]: { value: 999, partial: false },
        };

        const result = alchemyProfitCalculator.calculateUnrefineProfit(REFINED, 5);

        expect(result.requirementCosts[0].costPerAction).toBe(100000);
        expect(result.assumedCapes).toEqual([]);
        expect(result.estimatedOutputs).not.toContain(CAPE);
    });

    test('decompose: a cape output is valued untaxed and marked, and an unvalued one is named as unpriced', () => {
        mocks.capeValues = { [`${CAPE}:0`]: { value: 4000, partial: false } };

        const result = alchemyProfitCalculator.calculateDecomposeProfit('/items/old_rag');

        // Untaxed: the drop is the cape value times the chance the decompose succeeds, nothing more
        expect(result.dropRevenues.find((drop) => drop.itemHrid === CAPE)).toMatchObject({ price: 4000 });
        expect(result.dropRevenues.find((drop) => drop.itemHrid === CAPE).revenuePerAttempt).toBeCloseTo(
            4000 * result.successRateBreakdown.total,
            8
        );
        expect(result.estimatedOutputs).toContain(CAPE);
        expect(result.unpricedOutputs).not.toContain(CAPE);
        expect(result.assumedCapes).toEqual([{ itemHrid: CAPE, enhancementLevel: 0, value: 4000, partial: false }]);

        mocks.capeValues = {};
        const unvalued = alchemyProfitCalculator.calculateDecomposeProfit('/items/old_rag');
        expect(unvalued.unpricedOutputs).toContain(CAPE);
        expect(unvalued.assumedCapes).toEqual([]);
    });

    test('transmute: a cape drop is worth its expected count untaxed', () => {
        mocks.capeValues = { [`${CAPE}:0`]: { value: 4000, partial: false } };

        const result = alchemyProfitCalculator.calculateTransmuteProfit('/items/milk');

        const drop = result.dropRevenues.find((entry) => entry.itemHrid === CAPE);
        // dropRate 0.5 x average count 2 x 4000 x the success chance, no market tax
        expect(drop.revenuePerAttempt).toBeCloseTo(4000 * result.successRateBreakdown.total, 8);
        expect(result.estimatedOutputs).toContain(CAPE);
        expect(result.assumedCapes[0]).toMatchObject({ itemHrid: CAPE, partial: false });
    });

    test('a cape value that is only a floor never passes for a price: every path leaves the row unpriced', () => {
        const floor = { value: 6000, partial: true };
        mocks.capeValues = {
            [`${CAPE}:0`]: floor,
            [`${REFINED}:0`]: floor,
            [`${CAPE}:5`]: floor,
            [`${REFINED}:5`]: floor,
        };

        expect(alchemyProfitCalculator.calculateCoinifyProfit(CAPE)).toBeNull();
        expect(alchemyProfitCalculator.calculateUnrefineProfit(REFINED, 5)).toBeNull();
        // A floor output is named as unpriced, not valued
        const decompose = alchemyProfitCalculator.calculateDecomposeProfit('/items/old_rag');
        expect(decompose.unpricedOutputs).toContain(CAPE);
        expect(decompose.assumedCapes).toEqual([]);
        const transmute = alchemyProfitCalculator.calculateTransmuteProfit('/items/milk');
        expect(transmute.unpricedOutputs).toContain(CAPE);
    });

    test('the mirror stand-in is read on the buy side for inputs and the sell side for outputs', () => {
        mocks.pricingModes = { buy: 'bid', sell: 'ask' };
        mocks.capeValues = {
            [`${CAPE}:0`]: { value: 4000, partial: false },
            [`${REFINED}:0`]: { value: 5000, partial: false },
        };

        alchemyProfitCalculator.calculateCoinifyProfit(CAPE);
        expect(mocks.capeCalls.at(-1)).toEqual([CAPE, 0, { mode: 'bid' }]);

        mocks.capeCalls = [];
        alchemyProfitCalculator.calculateDecomposeProfit('/items/old_rag');
        expect(mocks.capeCalls).toContainEqual([CAPE, 0, { mode: 'ask' }]);

        mocks.capeCalls = [];
        alchemyProfitCalculator.calculateUnrefineProfit(REFINED, 0);
        expect(mocks.capeCalls).toEqual(
            expect.arrayContaining([
                [REFINED, 0, { mode: 'bid' }],
                [CAPE, 0, { mode: 'ask' }],
            ])
        );
    });

    test('coinify: a cape input is costed at its assumed value, and the result says so', () => {
        mocks.capeValues = { [`${CAPE}:0`]: { value: 6000, partial: false } };

        const result = alchemyProfitCalculator.calculateCoinifyProfit(CAPE);

        expect(result).not.toBeNull();
        expect(result.materialCost).toBe(6000);
        expect(result.assumedCapes).toEqual([{ itemHrid: CAPE, enhancementLevel: 0, value: 6000, partial: false }]);
        mocks.capeValues = {};
        expect(alchemyProfitCalculator.calculateCoinifyProfit(CAPE)).toBeNull();
    });
});

describe('cached item map after a game patch', () => {
    test('a new client data copy is read, not the item map cached from the old one', () => {
        mocks.initClientData = { itemDetailMap: { '/items/cheese': { name: 'Cheese' } } };
        expect(alchemyProfitCalculator.getItemDetailMap()['/items/dragon_scale_coffee']).toBeUndefined();

        mocks.initClientData = {
            itemDetailMap: {
                '/items/cheese': { name: 'Cheese' },
                '/items/dragon_scale_coffee': { name: 'Dragon Scale Coffee' },
            },
        };

        expect(alchemyProfitCalculator.getItemDetailMap()['/items/dragon_scale_coffee'].name).toBe(
            'Dragon Scale Coffee'
        );
    });
});

describe('the personal-use sell-tax switch (profitCalc_excludeSellTax)', () => {
    const TAX = 0.04;
    const A = '/items/output_a';
    const B = '/items/output_b';
    const UNPRICED = '/items/unpriced_output';
    const TOKEN = '/items/labyrinth_token';
    const SHARD = '/items/refinement_shard';
    const ESSENCE = '/items/alchemy_essence';
    const CRATE = '/items/small_artisans_crate';
    const ENH_ESSENCE = '/items/enhancing_essence';
    const alchemyAction = { type: '/action_types/alchemy', baseTimeCost: 20e9 };
    const HONOR = { honorExcludeSellTax: true };

    beforeEach(() => {
        mocks.initClientData = {
            itemDetailMap: {
                '/items/scrap': {
                    name: 'Scrap',
                    itemLevel: 10,
                    sellPrice: 5,
                    alchemyDetail: {
                        bulkMultiplier: 1,
                        decomposeItems: [
                            { itemHrid: A, count: 2 },
                            { itemHrid: B, count: 1 },
                            { itemHrid: UNPRICED, count: 1 },
                            { itemHrid: TOKEN, count: 1 },
                        ],
                    },
                },
                '/items/milk': {
                    name: 'Milk',
                    itemLevel: 10,
                    sellPrice: 20,
                    alchemyDetail: {
                        transmuteSuccessRate: 0.5,
                        transmuteDropTable: [
                            { itemHrid: A, dropRate: 0.5, minCount: 1, maxCount: 1 },
                            { itemHrid: B, dropRate: 0.25, minCount: 2, maxCount: 2 },
                            { itemHrid: UNPRICED, dropRate: 0.25, minCount: 1, maxCount: 1 },
                        ],
                    },
                },
                '/items/cheese': {
                    name: 'Cheese',
                    itemLevel: 10,
                    sellPrice: 100,
                    alchemyDetail: { isCoinifiable: true, bulkMultiplier: 1 },
                },
                '/items/refined_thing': {
                    name: 'Refined Thing',
                    itemLevel: 10,
                    alchemyDetail: { unrefineDetail: { baseItemHrid: A, shardReturn: { itemHrid: SHARD, count: 3 } } },
                },
                [A]: { name: 'A' },
                [B]: { name: 'B' },
                [UNPRICED]: { name: 'Unpriced' },
                [TOKEN]: { name: 'Labyrinth Token' },
                [SHARD]: { name: 'Shard' },
                [ENH_ESSENCE]: { name: 'Enhancing Essence' },
                [ESSENCE]: { name: 'Alchemy Essence', isOpenable: false },
                [CRATE]: { name: "Small Artisan's Crate", isOpenable: true },
            },
            actionDetailMap: {
                '/actions/alchemy/coinify': alchemyAction,
                '/actions/alchemy/decompose': alchemyAction,
                '/actions/alchemy/transmute': alchemyAction,
                '/actions/alchemy/unrefine': alchemyAction,
            },
        };
        mocks.actionStats = { actionTime: 20, totalEfficiency: 0, efficiencyBreakdown: {} };
        mocks.itemPrice = 0;
        mocks.itemPrices = {
            '/items/scrap': 10,
            '/items/milk': 10,
            '/items/cheese': 10,
            '/items/refined_thing': 10,
            [A]: 100,
            [B]: 50,
            [UNPRICED]: null,
            [TOKEN]: null,
            [SHARD]: 20,
            [ENH_ESSENCE]: 40,
            [ESSENCE]: 1000,
        };
        mocks.shopValues = { [TOKEN]: { valuePerUnit: 30, sourceItemName: 'Seal' } };
        mocks.evCache = { [CRATE]: 5000 };
        mocks.evGross = { [CRATE]: 6000 };
        mocks.evMissing = {};
    });

    const switchOn = () => {
        mocks.settings = { profitCalc_excludeSellTax: true };
    };
    const decompose = (level = 0, options = HONOR) =>
        alchemyProfitCalculator.calculateDecomposeProfit('/items/scrap', level, false, null, null, null, null, options);
    /** Each decompose output's value per success, keyed by hrid (bonus drops left out) */
    const perSuccess = (result) =>
        Object.fromEntries(
            result.dropRevenues
                .filter((d) => !d.isRare && d.itemHrid !== ESSENCE)
                .map((d) => [d.itemHrid, d.revenuePerAttempt / result.successRate])
        );
    const bonus = (result, hrid) => result.dropRevenues.find((d) => d.itemHrid === hrid);

    describe('decompose: several outputs, one unpriced, one valued through the shop', () => {
        test('switch off: every sold output pays the tax, the flag is off', () => {
            const result = decompose();
            expect(result.excludeSellTax).toBe(false);
            const v = perSuccess(result);
            expect(v[A]).toBeCloseTo(2 * 100 * (1 - TAX), 8);
            expect(v[B]).toBeCloseTo(50 * (1 - TAX), 8);
            expect(v[TOKEN]).toBeCloseTo(30 * (1 - TAX), 8);
            expect(result.unpricedOutputs).toContain(UNPRICED);
            expect(bonus(result, CRATE).revenuePerAttempt).toBeCloseTo(bonus(result, CRATE).dropRate * 5000, 10);
        });

        test('switch on and followed: every output keeps its whole price, the unpriced one stays unpriced', () => {
            switchOn();
            const result = decompose();
            expect(result.excludeSellTax).toBe(true);
            const v = perSuccess(result);
            expect(v[A]).toBeCloseTo(200, 8);
            expect(v[B]).toBeCloseTo(50, 8);
            expect(v[TOKEN]).toBeCloseTo(30, 8);
            expect(v[UNPRICED]).toBeUndefined();
            expect(result.unpricedOutputs).toContain(UNPRICED);
            // Bonus drops too: the market essence untaxed, the crate at its gross expected value
            expect(bonus(result, ESSENCE).revenuePerAttempt).toBeCloseTo(bonus(result, ESSENCE).dropRate * 1000, 10);
            expect(bonus(result, CRATE).revenuePerAttempt).toBeCloseTo(bonus(result, CRATE).dropRate * 6000, 10);
        });

        test('an enhanced input returns its enhancing essence untaxed under the switch', () => {
            const essenceOf = (result) => result.dropRevenues.find((d) => d.itemHrid === ENH_ESSENCE);
            const off = decompose(2);
            switchOn();
            const on = decompose(2);
            const count = essenceOf(on).count;
            expect(count).toBeGreaterThan(0);
            expect(essenceOf(on).revenuePerAttempt / on.successRate).toBeCloseTo(40 * count, 8);
            expect(essenceOf(off).revenuePerAttempt / off.successRate).toBeCloseTo(
                count * Math.floor(40 * (1 - TAX)),
                8
            );
        });

        test('switch on, default call (market sort, Best Items, the planner): still the sale value', () => {
            switchOn();
            const result = alchemyProfitCalculator.calculateDecomposeProfit('/items/scrap', 0);
            expect(result.excludeSellTax).toBe(false);
            const v = perSuccess(result);
            expect(v[A]).toBeCloseTo(2 * 100 * (1 - TAX), 8);
            expect(v[TOKEN]).toBeCloseTo(30 * (1 - TAX), 8);
            expect(bonus(result, CRATE).revenuePerAttempt).toBeCloseTo(bonus(result, CRATE).dropRate * 5000, 10);
        });

        test('Iron Cow with the switch on: no tax either way, and no marker', () => {
            switchOn();
            mocks.gameMode = 'ironcow';
            const honored = decompose();
            const plain = alchemyProfitCalculator.calculateDecomposeProfit('/items/scrap', 0);
            expect(honored.excludeSellTax).toBe(false);
            expect(honored.profitPerHour).toBeCloseTo(plain.profitPerHour, 8);
            expect(perSuccess(honored)[A]).toBeCloseTo(200, 8);
        });
    });

    test('transmute: priced outputs untaxed under the switch, the unpriced one still listed', () => {
        const run = () =>
            alchemyProfitCalculator.calculateTransmuteProfit('/items/milk', false, null, null, null, 0, null, HONOR);
        const off = run();
        switchOn();
        const on = run();
        const valueOf = (result, hrid) => result.dropRevenues.find((d) => d.itemHrid === hrid).revenuePerAttempt;
        expect(on.excludeSellTax).toBe(true);
        expect(off.excludeSellTax).toBe(false);
        expect(valueOf(on, A) / on.successRate).toBeCloseTo(0.5 * 100, 8);
        expect(valueOf(on, B) / on.successRate).toBeCloseTo(0.25 * 2 * 50, 8);
        expect(valueOf(off, A) / off.successRate).toBeCloseTo(0.5 * 100 * (1 - TAX), 8);
        expect(on.unpricedOutputs).toContain(UNPRICED);
        expect(off.unpricedOutputs).toContain(UNPRICED);
    });

    test('unrefine: the base item and the shards keep their whole price under the switch', () => {
        const run = () =>
            alchemyProfitCalculator.calculateUnrefineProfit('/items/refined_thing', 0, false, null, null, HONOR);
        const off = run();
        switchOn();
        const on = run();
        expect(on.excludeSellTax).toBe(true);
        expect(on.incomePerAttempt).toBeCloseTo(100 + 3 * 20, 8);
        expect(off.incomePerAttempt).toBeCloseTo(Math.floor(100 * (1 - TAX)) + 3 * Math.floor(20 * (1 - TAX)), 8);
    });

    test('coinify: coins are never taxed; only the bonus drops change under the switch', () => {
        const run = () =>
            alchemyProfitCalculator.calculateCoinifyProfit('/items/cheese', 0, false, null, null, null, null, HONOR);
        const off = run();
        switchOn();
        const on = run();
        expect(on.excludeSellTax).toBe(true);
        expect(on.incomePerAttempt).toBeCloseTo(off.incomePerAttempt, 8);
        expect(bonus(on, ESSENCE).revenuePerAttempt).toBeCloseTo(bonus(on, ESSENCE).dropRate * 1000, 10);
        expect(bonus(off, ESSENCE).revenuePerAttempt).toBeCloseTo(bonus(off, ESSENCE).dropRate * 1000 * (1 - TAX), 10);
        expect(bonus(on, CRATE).revenuePerAttempt).toBeCloseTo(bonus(on, CRATE).dropRate * 6000, 10);
        expect(bonus(off, CRATE).revenuePerAttempt).toBeCloseTo(bonus(off, CRATE).dropRate * 5000, 10);
    });

    test('a gross crate with an unpriced content is listed as unpriced, though the taxed cache has no count', () => {
        switchOn();
        mocks.evMissing = {};
        mocks.evGrossPartial = new Set([CRATE]);
        const result = decompose();
        expect(result.unpricedOutputs).toContain(CRATE);
        mocks.evGrossPartial = new Set();
        expect(decompose().unpricedOutputs).not.toContain(CRATE);
    });

    test('calculateAllProfits passes the request to every action, and keeps the sale value without it', () => {
        switchOn();
        const honored = alchemyProfitCalculator.calculateAllProfits('/items/scrap', 0, HONOR);
        const plain = alchemyProfitCalculator.calculateAllProfits('/items/scrap', 0);
        expect(honored.decompose.excludeSellTax).toBe(true);
        expect(plain.decompose.excludeSellTax).toBe(false);
        expect(honored.decompose.profitPerHour).toBeGreaterThan(plain.decompose.profitPerHour);
    });
});

describe('getAlchemyActionTiming: the input item sets the level requirement', () => {
    const TRANSMUTE = '/actions/alchemy/transmute';

    test('passes the input item level as levelRequirementOverride, like the other alchemy calculations', () => {
        const calls = [];
        mocks.initClientData = {
            actionDetailMap: { [TRANSMUTE]: { type: '/action_types/alchemy', baseTimeCost: 20e9 } },
            itemDetailMap: {},
        };
        mocks.actionStats = (_details, options) => {
            calls.push(options.levelRequirementOverride);
            return { actionTime: 20, totalEfficiency: 10 };
        };
        mocks.itemPrices = {};
        const itemDetails = { '/items/low': { itemLevel: 5 }, '/items/high': { itemLevel: 120 } };
        mocks.initClientData.itemDetailMap = itemDetails;

        const timing = alchemyProfitCalculator.getAlchemyActionTiming(TRANSMUTE, '/items/high');
        alchemyProfitCalculator.getAlchemyActionTiming(TRANSMUTE, '/items/low');

        expect(calls).toEqual([120, 5]);
        expect(timing).toEqual({ actionTime: 20, efficiency: 0.1 });
    });
});
