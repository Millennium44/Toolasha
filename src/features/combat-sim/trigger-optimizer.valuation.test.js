/**
 * The trigger search valued by the real `calculateSimRevenue`, with a stub
 * simulator whose counters are set by the food threshold it is handed.
 *
 * These pin how profit enters the search: a break-even baseline must still see
 * a loss, prices that move during a run must not look like a trigger effect,
 * and an item nothing can price must not make a change look profitable.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { MARKET_TAX } from '../../utils/profit-constants.js';

const mocks = vi.hoisted(() => ({ prices: {}, respond: null, estimated: new Set() }));

vi.mock('../../core/data-manager.js', () => ({
    default: { getItemDetails: (hrid) => ({ name: hrid.split('/').pop() }) },
}));
vi.mock('../../core/storage.js', () => ({ default: {} }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => null, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => ({}),
    expectedValueCalculator: () => null,
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: (hrid) => mocks.prices[hrid] || null },
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: { getCachedValue: () => null, calculateSingleContainer: () => null },
}));
vi.mock('../../utils/dungeon-level-gap.js', () => ({ partyLevelGaps: () => ({}) }));
// Every price the sim reads comes off `mocks.prices`, at the ask
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => {
        const price = mocks.prices[hrid]?.ask;
        return price > 0 ? price : null;
    },
    getItemPriceInfo: (hrid) => {
        const price = mocks.prices[hrid]?.ask;
        // An item in `mocks.estimated` is priced from the game's value map (an empty order book)
        const estimated = mocks.estimated.has(hrid);
        return price > 0
            ? { price, source: estimated ? 'value' : 'book', estimated }
            : { price: null, source: null, estimated: false };
    },
    getItemPrices: () => ({}),
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ getProductionCost: () => 0 }));
vi.mock('../../utils/enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionCost: () => 0,
}));
vi.mock('./combat-sim-runner.js', () => ({
    getMaxWorkers: () => 1,
    runSimulation: async (params) => mocks.respond(params),
}));

const { runTriggerOptimization, sampleFromResult } = await import('./trigger-optimizer.js');

const MONSTER = '/monsters/fly';
const FIREBALL = '/abilities/fireball';
const ZONE = '/actions/combat/fly';
const ROW = {
    dependencyHrid: '/combat_trigger_dependencies/self',
    conditionHrid: '/combat_trigger_conditions/missing_hp',
    comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
    value: 100,
};

/**
 * One player with one food whose trigger is tuned. Each fly drops `dropCount`
 * of `dropHrid`; `counters(threshold)` sets the per-hour rates the stub sim
 * reports for a threshold.
 */
function scenario({
    food = '/items/donut',
    dropHrid = '/items/coin',
    dropCount = 10,
    counters,
    objective,
    onSim,
    withFireball = false,
}) {
    const gameData = {
        itemDetailMap: { [food]: { name: 'Donut', consumableDetail: { defaultCombatTriggers: [ROW] } } },
        abilityDetailMap: {
            [FIREBALL]: {
                name: 'Fireball',
                defaultCombatTriggers: [
                    {
                        dependencyHrid: '/combat_trigger_dependencies/targeted_enemy',
                        conditionHrid: '/combat_trigger_conditions/current_hp',
                        comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
                        value: 1,
                    },
                ],
            },
        },
        combatMonsterDetailMap: {
            [MONSTER]: {
                dropTable: [
                    { itemHrid: dropHrid, dropRate: 1, minCount: dropCount, maxCount: dropCount, minDifficultyTier: 0 },
                ],
            },
        },
        actionDetailMap: { [ZONE]: { combatZoneInfo: { fightInfo: { randomSpawnInfo: { maxSpawnCount: 1 } } } } },
    };
    const abilities = withFireball ? [null, { hrid: FIREBALL, level: 10, triggers: null }] : [];
    const playerDTOs = [{ hrid: 'player1', abilities, food: [{ hrid: food, triggers: null }], drinks: [] }];
    mocks.respond = (p) => {
        onSim?.();
        const threshold = p.playerDTOs[0].food[0].triggers?.[0]?.value ?? 100;
        const fireball = p.playerDTOs[0].abilities[1]?.triggers?.[0]?.value ?? 1;
        const c = counters(threshold, fireball);
        const h = p.hours;
        return {
            simulatedTime: h * 3600 * 1e9,
            numberOfPlayers: 1,
            difficultyTier: 0,
            zoneName: ZONE,
            isDungeon: false,
            deaths: { player1: 0, [MONSTER]: c.kills * h },
            experienceGained: { player1: { stamina: c.xp * h } },
            encounters: c.kills * h,
            totalDamageDealt: { player1: c.dps * h * 3600 },
            dropRateMultiplier: { player1: 1 },
            rareFindMultiplier: { player1: 1 },
            combatDropQuantity: { player1: 0 },
            debuffOnLevelGap: { player1: 0 },
            playerPools: { player1: { maxHitpoints: 1000, maxManapoints: 500 } },
            consumablesUsed: { player1: c.food ? { [food]: c.food * h } : {} },
        };
    };
    return {
        gameData,
        playerDTOs,
        playerIndex: 0,
        zoneHrid: ZONE,
        difficultyTier: 0,
        communityBuffs: {},
        precision: 'quick',
        minGain: 0.5,
        objective,
    };
}

/**
 * The review's break-even fight: 500 flies/h dropping 10 coin each, 10 donuts/h
 * at 500. Any lower threshold eats 100 donuts/h for 1% more of everything else.
 */
const eatMore = (threshold) => {
    const gain = threshold < 100 ? 1.01 : 1;
    return { kills: 500 * gain, xp: 1000 * gain, dps: 100 * gain, food: threshold < 100 ? 100 : 10 };
};

beforeEach(() => {
    mocks.estimated = new Set();
    mocks.prices = {};
});

describe('a zero-profit baseline', () => {
    test('a 44,950 gold/h loss is not offered for 1% more XP, DPS and encounters', async () => {
        mocks.prices['/items/donut'] = { ask: 500 };
        const params = scenario({ counters: eatMore });
        const result = await runTriggerOptimization(params);
        expect(result.baseline.profit).toBe(0);
        expect(result.changes).toHaveLength(0);
        expect(result.reliable).not.toBe(true);
    });

    test('the same change from +0.10 gold/h is rejected the same way', async () => {
        mocks.prices['/items/donut'] = { ask: 499.99 };
        const result = await runTriggerOptimization(scenario({ counters: eatMore }));
        expect(result.baseline.profit).toBeCloseTo(0.1, 6);
        expect(result.changes).toHaveLength(0);
    });

    test('a gain from break-even is found under Profit/h', async () => {
        mocks.prices['/items/donut'] = { ask: 500 };
        const eatLess = (threshold) => ({ kills: 500, xp: 1000, dps: 100, food: threshold < 100 ? 5 : 10 });
        const result = await runTriggerOptimization(scenario({ counters: eatLess, objective: 'profit' }));
        expect(result.baseline.profit).toBe(0);
        expect(result.changes.length).toBeGreaterThan(0);
        expect(result.reliable).toBe(true);
        expect(result.combined.deltaProfit).toBeCloseTo(2500, 6);
    });
});

describe('prices that move during a run', () => {
    test('identical combat with a rising price is no difference and no change', async () => {
        // After the review reproduction: every sim fights identically and drops one cheese a kill,
        // while the cheese price rises by 1 every second finished sim (before the fix: a reliable +384 gold/h)
        let sims = 0;
        const params = scenario({
            dropHrid: '/items/cheese',
            dropCount: 1,
            counters: () => ({ kills: 100, xp: 1000, dps: 100, food: 0 }),
            onSim: () => {
                sims++;
                mocks.prices['/items/cheese'] = { ask: 100 + Math.floor(sims / 2) };
            },
        });
        params.minGain = 0.25;
        const result = await runTriggerOptimization(params);
        expect(sims).toBeGreaterThan(7);
        // Every candidate scored exactly what the baseline did
        expect(result.screened.map((s) => s.range)).toEqual([0]);
        expect(result.changes).toHaveLength(0);
        expect(result.reliable).not.toBe(true);
    });

    test('samples valued under one run hold the first price they read', () => {
        mocks.prices['/items/cheese'] = { ask: 100 };
        const params = scenario({
            dropHrid: '/items/cheese',
            dropCount: 1,
            counters: () => ({ kills: 100, xp: 1000, dps: 100, food: 0 }),
        });
        const simResult = mocks.respond({ ...params, hours: 1 });
        const priceCache = new Map();
        const first = sampleFromResult(simResult, params.gameData, ['player1'], 1, { priceCache });
        mocks.prices['/items/cheese'] = { ask: 200 };
        const second = sampleFromResult(simResult, params.gameData, ['player1'], 1, { priceCache });
        expect(second.perPlayer.player1.profit - first.perPlayer.player1.profit).toBe(0);
        // Without the run's cache it is the live price, as everywhere else
        const live = sampleFromResult(simResult, params.gameData, ['player1'], 1);
        expect(live.perPlayer.player1.profit).toBeGreaterThan(first.perPlayer.player1.profit);
    });
});

describe('the sale tax of a player other than the live character', () => {
    // 100 cheese an hour at 100 each, 10,000 gold/h gross; taxed at MARKET_TAX
    const cheese = (gameMode) => {
        mocks.prices['/items/cheese'] = { ask: 100 };
        const params = scenario({
            dropHrid: '/items/cheese',
            dropCount: 1,
            counters: () => ({ kills: 100, xp: 1000, dps: 100, food: 0 }),
        });
        if (gameMode) params.playerDTOs[0].gameMode = gameMode;
        return params;
    };

    test('an imported Iron Cow profile is valued untaxed, whatever the live character pays', async () => {
        const result = await runTriggerOptimization({ ...cheese('/game_mode/ironcow'), selfHrid: null });
        expect(result.baseline.profit).toBeCloseTo(10000, 6);
        expect(result.verifyContext.saleTaxRates).toEqual({ player1: 0 });
    });

    test('the live character keeps the live tax, as does a run with no self marker', async () => {
        const self = await runTriggerOptimization({ ...cheese('/game_mode/ironcow'), selfHrid: 'player1' });
        expect(self.baseline.profit).toBeCloseTo(10000 * (1 - MARKET_TAX), 6);
        expect(self.verifyContext.saleTaxRates).toEqual({ player1: null });
        const unmarked = await runTriggerOptimization(cheese());
        expect(unmarked.baseline.profit).toBeCloseTo(10000 * (1 - MARKET_TAX), 6);
        expect(unmarked.verifyContext.saleTaxRates).toBeUndefined();
    });

    test('a market-mode imported profile is taxed at the market rate', async () => {
        const result = await runTriggerOptimization({ ...cheese(), selfHrid: null });
        expect(result.baseline.profit).toBeCloseTo(10000 * (1 - MARKET_TAX), 6);
    });

    test('each hrid is taxed on its own: an Iron Cow teammate untaxed beside a taxed self', () => {
        mocks.prices['/items/cheese'] = { ask: 100 };
        const params = scenario({
            dropHrid: '/items/cheese',
            dropCount: 1,
            counters: () => ({ kills: 100, xp: 1000, dps: 100, food: 0 }),
        });
        const simResult = mocks.respond({ ...params, hours: 1 });
        const sample = sampleFromResult(simResult, params.gameData, ['player1'], 1, {
            saleTaxRates: { player1: 0 },
        });
        expect(sample.perPlayer.player1.profit).toBeCloseTo(10000, 6);
    });
});

describe("a food priced only from the game's value map", () => {
    const counters = (threshold) => {
        const gain = Math.max(-500, 100 - threshold) * 0.1;
        return { kills: 500 + gain / 2, xp: 1000 + gain, dps: 100 + gain / 10, food: threshold < 100 ? 100 : 10 };
    };

    test('profit is still counted, and the result names the estimated food', async () => {
        mocks.prices['/items/donut'] = { ask: 100 };
        mocks.estimated.add('/items/donut');
        const result = await runTriggerOptimization(scenario({ counters }));
        expect(result.profitLeftOut).toBe(false);
        expect(result.unpriced).toEqual([]);
        expect(result.estimated).toEqual(['/items/donut']);
    });

    test('sampleFromResult carries the estimated hrids beside the priced profit', () => {
        mocks.prices['/items/donut'] = { ask: 100 };
        mocks.estimated.add('/items/donut');
        const params = scenario({ counters });
        const simResult = mocks.respond({ ...params, hours: 1 });
        const sample = sampleFromResult(simResult, params.gameData, ['player1'], 1, {});
        expect(sample.perPlayer.player1.estimated).toEqual(['/items/donut']);
        expect(sample.perPlayer.player1.unpriced).toEqual([]);
    });

    test('a food with a real quote leaves the result unmarked', async () => {
        mocks.prices['/items/donut'] = { ask: 100 };
        const result = await runTriggerOptimization(scenario({ counters }));
        expect(result.profitLeftOut).toBe(false);
        expect(result.estimated).toEqual([]);
    });
});

describe('an unpriced food', () => {
    // The review reproduction: a lower threshold eats 100 donuts/h instead of 10 for 1% more of
    // everything else. With donuts unpriced, eating them looked free: a reliable +50 gold/h.
    // Priced at 100, the baseline is 4,000 gold/h and the change -4,950 gold/h.
    const counters = (threshold) => {
        const gain = Math.max(-500, 100 - threshold) * 0.1;
        return { kills: 500 + gain / 2, xp: 1000 + gain, dps: 100 + gain / 10, food: threshold < 100 ? 100 : 10 };
    };

    test('Balanced does not tune the unpriced food, and names it', async () => {
        const result = await runTriggerOptimization(scenario({ counters }));
        expect(result.changes).toHaveLength(0);
        expect(result.reliable).not.toBe(true);
        expect(result.profitLeftOut).toBe(true);
        expect(result.unpriced).toEqual(['/items/donut']);
        expect(result.notPriced.map((t) => t.itemHrid)).toEqual(['/items/donut']);
    });

    test('a priced ability trigger in the same run is still tuned', async () => {
        // On top of the food, EXP peaks with Fireball held for enemies at 300 HP or more
        const withFireball = (threshold, fireball) => {
            const c = counters(threshold);
            return { ...c, xp: c.xp + 200 - Math.min(200, Math.abs(fireball - 300)) };
        };
        const result = await runTriggerOptimization(scenario({ counters: withFireball, withFireball: true }));
        expect(result.changes.map((c) => c.itemName)).toEqual(['Fireball']);
        expect(result.reliable).toBe(true);
        expect(result.notPriced.map((t) => t.itemHrid)).toEqual(['/items/donut']);
    });

    test('Profit/h refuses to recommend', async () => {
        const result = await runTriggerOptimization(scenario({ counters, objective: 'profit' }));
        expect(result.changes).toHaveLength(0);
        expect(result.reliable).not.toBe(true);
        expect(result.profitLeftOut).toBe(true);
        expect(result.unpriced).toEqual(['/items/donut']);
    });
});
