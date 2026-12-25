/**
 * Combat drops must reach the planner's real market-volume limiter.
 *
 * The saved rows below use the shape written by buildAllZonesSnapshot():
 * net profit, gross revenue, and the per-item drop composition. Keeping the
 * adapter and limiter real catches a missing field at their join.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const sim = vi.hoisted(() => ({ snapshot: null }));
const history = vi.hoisted(() => ({ hasVolume: true, rows: [], calls: [] }));
const game = vi.hoisted(() => ({ inventory: [], gameMode: 'standard', actionDetailMap: {}, gathering: null }));

// The code under test reads the live singleton through the bridge (split build); hand it the mocked module.
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const mockedmarketHistoryAPI = await import('../market/mooket/market-history-api.js');
    return {
        ...original,
        marketHistoryAPI: () => original.marketHistoryAPI() || mockedmarketHistoryAPI.default,
    };
});

vi.mock('../combat-sim/combat-sim-ui.js', () => ({
    default: { loadAllZonesSnapshot: async () => sim.snapshot },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        getAllSnapshots: () => [],
        resolveEquipment: () => [],
        getSnapshotDrinksForSkill: () => null,
        getSnapshotForSkill: () => null,
    },
}));
vi.mock('./goal-planner-store.js', () => ({
    MAX_GOALS: 100,
    tryAddGoal: async () => ({ goals: [], outcome: 'added' }),
    loadCombatGear: async () => ({ preferred: null, baseline: null }),
    saveCombatGear: async () => ({}),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            actionDetailMap: game.actionDetailMap,
            itemDetailMap: {},
            levelExperienceTable: [0, 1],
        }),
        getCurrentCharacterGameMode: () => game.gameMode,
        getItemDetails: () => null,
        getActionDetails: () => null,
        getSkills: () => [],
        getEquipment: () => new Map(),
        getInventory: () => game.inventory,
        getHouseRoomLevel: () => 0,
        getActionDrinkSlots: () => [],
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, fetch: async () => {}, lastFetchTimestamp: 12345 },
}));
vi.mock('../actions/gathering-profit.js', () => ({ calculateGatheringProfit: async () => game.gathering }));
vi.mock('../actions/production-profit.js', () => ({ calculateProductionProfit: async () => null }));
vi.mock('../alchemy/alchemy-rankings.js', () => ({ alchemyGoldRatesSliced: async () => [] }));
vi.mock('../market/mooket/market-history-api.js', () => ({
    default: {
        fetchHistory: async (...args) => {
            history.calls.push(args);
            return history.rows;
        },
        currentSource: () => ({ key: 'mooket2', hasVolume: history.hasVolume }),
        get enabled() {
            return true;
        },
    },
}));
vi.mock('../crafting-plan/crafting-plan-calculator.js', () => ({
    getGourmetBonus: () => 0,
    computeBestCraftingPlan: () => null,
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    calculateEnhancementPath: () => null,
    getCheapestProtectionPrice: () => null,
    getEnhancementMaterialPrice: () => 0,
}));
vi.mock('../enhancement/enhancement-xp.js', () => ({ calculateSuccessXP: () => 0, calculateFailureXP: () => 0 }));
vi.mock('../enhancement/enhancement-params-source.js', () => ({
    getTooltipEnhancementParams: () => ({ enhancingLevel: 1, houseLevel: 0 }),
    describeEnhancementSource: () => ({ kind: 'own', detail: '' }),
}));
vi.mock('../../utils/house-cost-calculator.js', () => ({
    initialize: async () => {},
    calculateCumulativeCost: async () => null,
    getItemName: () => '',
}));
vi.mock('../../utils/enhancement-calculator.js', () => ({
    calculateEnhancement: () => null,
    blessedMirrorChance: () => 0,
    mirrorLandingOdds: (usedMirror) => usedMirror.map(() => 1),
}));
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateExpPerHour: () => ({
        expPerHour: game.gathering ? 1000 : 0,
        modifiedXP: 10,
        actionTime: 1,
        totalEfficiency: 0,
        actionsPerHour: 100,
    }),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPriceAgeString: () => 'a moment ago',
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    reservationsEnabled: () => false,
    effectiveInventory: (_itemHrid, _level, { held } = {}) => held || 0,
    shortfallNote: () => '',
}));

const { buildPlannerContext, planWithVolumes } = await import('./goal-planner-context.js');
const { resetLiquidityCache } = await import('./market-liquidity.js');
const { planGoal } = await import('./goal-planner.js');

/** A priced context whose rates have met the market's volume, as the panel's have by the time it draws */
async function boundedContext() {
    const context = await buildPlannerContext();
    const goals = [
        { type: 'gold', amount: 10_000_000 },
        { type: 'skill', skillHrid: '/skills/milking', targetLevel: 100 },
    ];
    await planWithVolumes(() => goals, context);
    return context;
}

const CHARM = '/items/rare_charm';
const NET_PER_HOUR = 10_000;

/** One day of the real history API row shape, over a complete 30-day window. */
function tradedRows(perDay) {
    const now = Math.floor(Date.now() / 1000);
    return Array.from({ length: 30 }, (_, day) => ({
        time: now - (29 - day) * 86_400,
        a: 1100,
        b: 900,
        p: 1000,
        v: perDay,
    }));
}

/** The stored output of buildAllZonesSnapshot for an actual dungeon zone. */
function producerSnapshot() {
    return {
        savedAt: Date.now(),
        zones: [
            {
                zoneHrid: '/actions/combat/fantasy',
                zoneName: 'Fantasy',
                difficultyTier: 0,
                // The simulator has already included its 2,000/hr expenses.
                profitPerHour: NET_PER_HOUR,
                revenuePerHour: 12_000,
                xpPerHour: 0,
                encountersPerHour: 100,
                dungeon: {
                    completions: 100,
                    failed: 0,
                    simHours: 1,
                    partySize: 1,
                    consumableCostPerHour: 2_000,
                    deathsPerHour: 0,
                },
                sells: [{ itemHrid: CHARM, name: 'Rare Charm', unitsPerHour: 20 }],
            },
        ],
    };
}

beforeEach(() => {
    sim.snapshot = producerSnapshot();
    history.hasVolume = true;
    history.rows = tradedRows(19.2); // 19.2/day => 0.2/hr absorbable => 0.01 throttle
    history.calls = [];
    game.inventory = [];
    game.gameMode = 'standard';
    game.actionDetailMap = {};
    game.gathering = null;
    resetLiquidityCache();
});

describe('planner combat snapshot liquidity', () => {
    test('bounds net combat income and the resulting gold-goal ETA by measured drop volume', async () => {
        const context = await boundedContext();
        const [rate] = context.goldRates();

        expect(history.calls).toHaveLength(1);
        expect(history.calls[0]).toEqual([CHARM, 0, 30]);
        expect(rate).toMatchObject({
            kind: 'combat',
            sells: [{ itemHrid: CHARM, name: 'Rare Charm', unitsPerHour: 20 }],
        });
        expect(rate.goldPerHour).toBeCloseTo(NET_PER_HOUR * 0.01, 10);
        // The simulator's net value already includes the 2,000/hr consumables;
        // the planner uses that net field, never the separate gross figure.
        expect(rate.goldPerHour).not.toBe(12_000 * 0.01);

        const plan = planGoal({ type: 'gold', amount: 10_000_000 }, context);
        expect(plan.steps[0].timeHours).toBeCloseTo(10_000_000 / 100, 5);
        expect(plan.steps[0].details.rate).toBe(rate);
    });

    test('leaves the net rate usable and reports unchecked volume when sales history is unavailable', async () => {
        history.hasVolume = false;

        const context = await boundedContext();
        const [rate] = context.goldRates();

        expect(history.calls).toHaveLength(0);
        expect(rate).toMatchObject({
            kind: 'combat',
            goldPerHour: NET_PER_HOUR,
            sells: [{ itemHrid: CHARM, name: 'Rare Charm', unitsPerHour: 20 }],
        });
        expect(context.rateNotes).toContain(
            'Market volume is not being checked, so a rate here is what its output is *worth*, not what you could sell. Turn on pooled market history to bound methods by how fast they actually trade.'
        );
        expect(planGoal({ type: 'gold', amount: 10_000_000 }, context).steps[0].timeHours).toBe(1000);
    });
});

describe('an Iron Cow never sells on the market, so no market volume bounds its rates', () => {
    const MILKING = '/actions/milking/cow';
    /** One milking action whose Milk trades as thinly as the charm above (0.2/hr absorbable) */
    function milkingOnly() {
        sim.snapshot = null;
        game.actionDetailMap = {
            [MILKING]: {
                hrid: MILKING,
                name: 'Cow',
                type: '/action_types/milking',
                experienceGain: { skillHrid: '/skills/milking', value: 10 },
            },
        };
        game.gathering = {
            profitPerHour: 5_000,
            excludeSellTax: true,
            baseOutputs: [{ itemHrid: '/items/milk', name: 'Milk', itemsPerHour: 100, priceEach: 50 }],
        };
    }

    test('earning: the combat rate is the full net, and nothing is looked up or noted', async () => {
        game.gameMode = 'ironcow';
        const context = await boundedContext();
        const [rate] = context.goldRates();

        expect(history.calls).toHaveLength(0);
        expect(rate.goldPerHour).toBe(NET_PER_HOUR);
        expect(rate.limits || []).toEqual([]);
        expect(context.rateNotes.join(' ')).not.toContain('Market volume');
        expect(context.volumeRetryAt).toBeNull();
    });

    test('training: the margin keeps every unit, where a market character is capped', async () => {
        milkingOnly();
        const market = await boundedContext();
        const [capped] = market.xpRates('/skills/milking');
        expect(capped.saleCapPerHour).toBeLessThan(5_000);

        resetLiquidityCache();
        history.calls = [];
        game.gameMode = 'legacy_ironcow';
        const ironCow = await boundedContext();
        const [rate] = ironCow.xpRates('/skills/milking');
        expect(history.calls).toHaveLength(0);
        expect(rate.goldPerHour).toBe(5_000);
        expect(rate.saleCapPerHour).toBeUndefined();
        expect(ironCow.goldRates()[0].goldPerHour).toBe(5_000);
    });

    test('route rates: a locked action is not bounded either', async () => {
        milkingOnly();
        game.gameMode = 'ironcow';
        const context = await buildPlannerContext({ measureRates: false });
        const rates = await context.routeRates('/skills/milking');
        expect(history.calls).toHaveLength(0);
        expect(rates[0]).toMatchObject({ actionHrid: MILKING, goldPerHour: 5_000 });
        expect(rates[0].saleCapPerHour).toBeUndefined();
    });
});
