/**
 * Tests for the cheapest-viable-food solver's pure parts: signature
 * classification, pool construction, slot templating, the price decision, and
 * reading survival out of a sim result.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('./combat-sim-runner.js', () => ({ runSimulation: vi.fn() }));
vi.mock('../../utils/profit-helpers.js', () => ({
    // The 4% market sell tax a resale pays
    calculatePriceAfterTax: (price, rate = 0.04) => price * (1 - rate),
    outputTaxRate: (rate = 0.04) => rate,
    resolveItemPrice: vi.fn(),
}));

const {
    restoreSignature,
    buildConsumablePools,
    buildBuffDrinkPools,
    buildSearchSlots,
    cheapestAtLeast,
    strongestInPool,
    maxTierFoodSlots,
    applyMaxTierFood,
    estimateFoodSimCount,
    readViability,
    runFoodOptimization,
} = await import('./food-optimizer.js');
const { resolveItemPrice } = await import('../../utils/profit-helpers.js');
const { runSimulation } = await import('./combat-sim-runner.js');

const HOUR_NS = 3600 * 1e9;

const PRICES = {
    '/items/cheese': 100,
    '/items/gourmet_cheese': 1_500,
    '/items/marsberry_cake': 400,
    '/items/donut': 300,
    '/items/star_fruit_yogurt': 900,
    '/items/sword': 5_000,
    '/items/unpriced_cake': 0,
};

function foodGameData() {
    return {
        itemDetailMap: {
            '/items/cheese': {
                name: 'Cheese',
                categoryHrid: '/item_categories/food',
                consumableDetail: { hitpointRestore: 50, manapointRestore: 0 },
            },
            '/items/marsberry_cake': {
                name: 'Marsberry Cake',
                categoryHrid: '/item_categories/food',
                consumableDetail: { hitpointRestore: 240, manapointRestore: 0 },
            },
            '/items/gourmet_cheese': {
                name: 'Gourmet Cheese',
                categoryHrid: '/item_categories/food',
                consumableDetail: { hitpointRestore: 500, manapointRestore: 0, recoveryDuration: 10 },
            },
            '/items/donut': {
                name: 'Donut',
                categoryHrid: '/item_categories/food',
                consumableDetail: { hitpointRestore: 0, manapointRestore: 60 },
            },
            '/items/star_fruit_yogurt': {
                name: 'Star Fruit Yogurt',
                categoryHrid: '/item_categories/food',
                consumableDetail: { hitpointRestore: 0, manapointRestore: 350 },
            },
            '/items/unpriced_cake': {
                name: 'Unpriced Cake',
                categoryHrid: '/item_categories/food',
                consumableDetail: { hitpointRestore: 400, manapointRestore: 0 },
            },
            '/items/sword': {
                name: 'Sword',
                categoryHrid: '/item_categories/equipment',
                equipmentDetail: {},
            },
            '/items/lucky_coffee_cake': {
                name: 'Lucky Cake',
                categoryHrid: '/item_categories/food',
                consumableDetail: { hitpointRestore: 0, manapointRestore: 0, buffs: [{ uniqueHrid: '/luck' }] },
            },
        },
    };
}

beforeEach(() => {
    resolveItemPrice.mockImplementation((hrid) => ({ price: PRICES[hrid] ?? 0 }));
});

describe('restoreSignature', () => {
    test('separates what is restored and how it is delivered', () => {
        expect(restoreSignature({ hitpointRestore: 100 })).toBe('hp_instant');
        expect(restoreSignature({ hitpointRestore: 100, recoveryDuration: 10 })).toBe('hp_overtime');
        expect(restoreSignature({ manapointRestore: 100 })).toBe('mp_instant');
        expect(restoreSignature({ hitpointRestore: 100, manapointRestore: 100 })).toBe('hpmp_instant');
    });

    test('returns null for buff-only consumables', () => {
        expect(restoreSignature({ buffs: [{}] })).toBe(null);
        expect(restoreSignature(null)).toBe(null);
    });
});

describe('buildConsumablePools', () => {
    test('groups by signature, sorted by restore amount', () => {
        const pools = buildConsumablePools(foodGameData());

        expect(pools.get('hp_instant').map((e) => e.hrid)).toEqual(['/items/cheese', '/items/marsberry_cake']);
        expect(pools.get('hp_overtime').map((e) => e.hrid)).toEqual(['/items/gourmet_cheese']);
        expect(pools.get('mp_instant').map((e) => e.hrid)).toEqual(['/items/donut', '/items/star_fruit_yogurt']);
    });

    test('skips non-food, buff-only, and unpriced items', () => {
        const pools = buildConsumablePools(foodGameData());
        const all = [...pools.values()].flat().map((e) => e.hrid);

        expect(all).not.toContain('/items/sword');
        expect(all).not.toContain('/items/lucky_coffee_cake');
        // No market price means no way to call it cheap
        expect(all).not.toContain('/items/unpriced_cake');
    });

    test('every price is read on the profit Buy side, the cost the sim shows, not a context-free ask', () => {
        resolveItemPrice.mockClear();
        buildConsumablePools(foodGameData());
        buildBuffDrinkPools(foodGameData());

        expect(resolveItemPrice.mock.calls.length).toBeGreaterThan(0);
        for (const [, options] of resolveItemPrice.mock.calls) {
            expect(options).toEqual({ side: 'buy', context: 'profit' });
        }
    });

    test('a zero price is known only when the player typed it (a custom price); a quote of 0 is still unpriced (M01)', () => {
        resolveItemPrice.mockImplementation((hrid) =>
            hrid === '/items/unpriced_cake' ? { price: 0, custom: true } : { price: PRICES[hrid] ?? 0 }
        );
        const pools = buildConsumablePools(foodGameData());
        const all = [...pools.values()].flat();
        const free = all.find((e) => e.hrid === '/items/unpriced_cake');

        // A farmed or gifted food really is free to them, and is offered
        expect(free).toMatchObject({ price: 0, pricePerPoint: 0 });

        // The same zero from the market is no price at all
        resolveItemPrice.mockImplementation((hrid) => ({ price: hrid === '/items/marsberry_cake' ? 0 : PRICES[hrid] }));
        const noQuote = [...buildConsumablePools(foodGameData()).values()].flat();
        expect(noQuote.find((e) => e.hrid === '/items/marsberry_cake')).toBeUndefined();
    });

    test('a partial craft cost is no price: the food is left out of the pools', () => {
        resolveItemPrice.mockImplementation((hrid) =>
            hrid === '/items/cheese' ? { price: 5, partial: true, production: true } : { price: PRICES[hrid] ?? 0 }
        );
        const all = [...buildConsumablePools(foodGameData()).values()].flat().map((e) => e.hrid);
        expect(all).not.toContain('/items/cheese');
        expect(all).toContain('/items/marsberry_cake');
    });

    test('records price per restored point', () => {
        const pools = buildConsumablePools(foodGameData());
        const cheese = pools.get('hp_instant').find((e) => e.hrid === '/items/cheese');
        expect(cheese.pricePerPoint).toBeCloseTo(2);
    });

    test('returns an empty map without game data', () => {
        expect(buildConsumablePools(null).size).toBe(0);
    });
});

describe('buildSearchSlots', () => {
    test('binds each restore slot to its own signature pool at its original index', () => {
        const gameData = foodGameData();
        const pools = buildConsumablePools(gameData);
        const slots = buildSearchSlots(
            [{ hrid: '/items/marsberry_cake' }, null, { hrid: '/items/donut' }],
            gameData.itemDetailMap,
            pools
        );

        expect(slots).toHaveLength(2);
        expect(slots[0]).toMatchObject({ index: 0, signature: 'hp_instant', currentHrid: '/items/marsberry_cake' });
        expect(slots[0].pool.map((e) => e.hrid)).toEqual(['/items/cheese', '/items/marsberry_cake']);
        expect(slots[1]).toMatchObject({ index: 2, signature: 'mp_instant', currentHrid: '/items/donut' });
    });

    test('never touches buff-only foods', () => {
        const gameData = foodGameData();
        const pools = buildConsumablePools(gameData);
        const slots = buildSearchSlots([{ hrid: '/items/lucky_coffee_cake' }], gameData.itemDetailMap, pools);
        expect(slots).toHaveLength(0);
    });

    test('an HP-over-time slot only sees HP-over-time candidates', () => {
        const gameData = foodGameData();
        const pools = buildConsumablePools(gameData);
        const slots = buildSearchSlots([{ hrid: '/items/gourmet_cheese' }], gameData.itemDetailMap, pools);

        expect(slots[0].pool.map((e) => e.hrid)).toEqual(['/items/gourmet_cheese']);
    });

    test('returns nothing when no restore food is equipped', () => {
        const gameData = foodGameData();
        const pools = buildConsumablePools(gameData);
        expect(buildSearchSlots([null, null, null], gameData.itemDetailMap, pools)).toHaveLength(0);
        expect(buildSearchSlots([], gameData.itemDetailMap, pools)).toHaveLength(0);
    });
});

describe('strongestInPool', () => {
    test('picks the most restored', () => {
        const pool = [
            { hrid: 'a', totalRestore: 50, pricePerPoint: 1 },
            { hrid: 'b', totalRestore: 500, pricePerPoint: 9 },
        ];
        expect(strongestInPool(pool).hrid).toBe('b');
    });

    test('breaks a tie on restore with price per point', () => {
        const pool = [
            { hrid: 'dear', totalRestore: 500, pricePerPoint: 9 },
            { hrid: 'cheap', totalRestore: 500, pricePerPoint: 2 },
        ];
        expect(strongestInPool(pool).hrid).toBe('cheap');
    });

    test('has nothing to say about an empty or missing pool', () => {
        expect(strongestInPool([])).toBe(null);
        expect(strongestInPool(undefined)).toBe(null);
    });
});

describe('maxTierFoodSlots', () => {
    test('takes each slot to the top of its own kind', () => {
        const { food, swaps } = maxTierFoodSlots(
            [{ hrid: '/items/cheese' }, null, { hrid: '/items/donut' }],
            foodGameData()
        );

        // Healing stays healing, mana stays mana
        expect(food[0].hrid).toBe('/items/marsberry_cake');
        expect(food[2].hrid).toBe('/items/star_fruit_yogurt');
        expect(food[1]).toBe(null);
        expect(swaps.map((s) => s.toName)).toEqual(['Marsberry Cake', 'Star Fruit Yogurt']);
        expect(swaps[0]).toMatchObject({ index: 0, fromHrid: '/items/cheese', fromName: 'Cheese' });
    });

    test('keeps the slot when it is already the best of its kind', () => {
        const { food, swaps } = maxTierFoodSlots([{ hrid: '/items/marsberry_cake' }], foodGameData());
        expect(food[0].hrid).toBe('/items/marsberry_cake');
        expect(swaps).toHaveLength(0);
    });

    test('never touches a buff-only food', () => {
        const { food, swaps } = maxTierFoodSlots([{ hrid: '/items/lucky_coffee_cake' }], foodGameData());
        expect(food[0].hrid).toBe('/items/lucky_coffee_cake');
        expect(swaps).toHaveLength(0);
    });

    test('will not substitute something nobody sells', () => {
        // The unpriced cake restores more than the marsberry cake and is still
        // not the answer: a food with no market cannot be bought and would cost
        // the run nothing, inflating profit/hr
        const { food } = maxTierFoodSlots([{ hrid: '/items/cheese' }], foodGameData());
        expect(food[0].hrid).toBe('/items/marsberry_cake');
    });

    test('keeps the player own eat-at thresholds, only changing the tier', () => {
        const triggers = [{ conditionHrid: '/combat_trigger_conditions/current_hitpoints', value: 40 }];
        const { food } = maxTierFoodSlots([{ hrid: '/items/cheese', triggers }], foodGameData());
        expect(food[0].triggers).toEqual(triggers);
    });

    test('leaves the input array alone', () => {
        const original = [{ hrid: '/items/cheese' }];
        maxTierFoodSlots(original, foodGameData());
        expect(original[0].hrid).toBe('/items/cheese');
    });

    test('survives an empty loadout and missing game data', () => {
        expect(maxTierFoodSlots([], foodGameData()).food).toEqual([]);
        expect(maxTierFoodSlots(null, foodGameData()).swaps).toEqual([]);
        expect(maxTierFoodSlots([{ hrid: '/items/cheese' }], null).food[0].hrid).toBe('/items/cheese');
    });
});

describe('applyMaxTierFood', () => {
    test('substitutes every party member and says whose food changed', () => {
        const dtos = [
            { hrid: 'player1', food: [{ hrid: '/items/cheese' }] },
            { hrid: 'player2', food: [{ hrid: '/items/donut' }] },
        ];
        const { playerDTOs, swaps } = applyMaxTierFood(dtos, foodGameData());

        expect(playerDTOs[0].food[0].hrid).toBe('/items/marsberry_cake');
        expect(playerDTOs[1].food[0].hrid).toBe('/items/star_fruit_yogurt');
        expect(swaps.map((s) => s.playerHrid)).toEqual(['player1', 'player2']);
    });

    test('does not touch the DTOs it was handed', () => {
        const dtos = [{ hrid: 'player1', food: [{ hrid: '/items/cheese' }] }];
        const { playerDTOs } = applyMaxTierFood(dtos, foodGameData());

        expect(dtos[0].food[0].hrid).toBe('/items/cheese');
        expect(playerDTOs[0]).not.toBe(dtos[0]);
    });

    test('passes a player through untouched when nothing improves', () => {
        const dtos = [{ hrid: 'player1', food: [{ hrid: '/items/marsberry_cake' }] }];
        const { playerDTOs, swaps } = applyMaxTierFood(dtos, foodGameData());

        expect(playerDTOs[0]).toBe(dtos[0]);
        expect(swaps).toEqual([]);
    });
});

describe('cheapestAtLeast', () => {
    const pool = [
        { hrid: 'a', hpRestore: 50, mpRestore: 0, pricePerPoint: 3 },
        { hrid: 'b', hpRestore: 200, mpRestore: 0, pricePerPoint: 1.5 },
        { hrid: 'c', hpRestore: 500, mpRestore: 0, pricePerPoint: 2 },
    ];

    test('prefers a higher tier that costs less per point', () => {
        expect(cheapestAtLeast(pool, pool[0]).hrid).toBe('b');
    });

    test('never drops below the proven restore amount', () => {
        expect(cheapestAtLeast(pool, pool[2]).hrid).toBe('c');
    });

    test('requires every restored stat to hold, not just the total', () => {
        const both = [
            { hrid: 'x', hpRestore: 100, mpRestore: 100, pricePerPoint: 2 },
            { hrid: 'y', hpRestore: 300, mpRestore: 50, pricePerPoint: 1 },
        ];
        // y is cheaper and restores more in total, but falls short on MP
        expect(cheapestAtLeast(both, both[0]).hrid).toBe('x');
    });

    test('keeps the reference when nothing beats it', () => {
        expect(cheapestAtLeast([pool[1]], pool[1]).hrid).toBe('b');
    });
});

describe('readViability', () => {
    test('converts deaths to a per-hour rate over the simulated time', () => {
        const result = readViability(
            { simulatedTime: 2 * HOUR_NS, deaths: { player1: 5 }, playerRanOutOfManaTime: {} },
            'player1'
        );
        expect(result.deathsPerHour).toBeCloseTo(2.5);
        expect(result.oomFraction).toBe(0);
    });

    test('reports the out-of-mana share of the run', () => {
        const result = readViability(
            {
                simulatedTime: 10 * HOUR_NS,
                deaths: {},
                playerRanOutOfManaTime: {
                    player1: { isOutOfMana: false, startTimeForOutOfMana: 0, totalTimeForOutOfMana: HOUR_NS },
                },
            },
            'player1'
        );
        expect(result.oomFraction).toBeCloseTo(0.1);
    });

    test('counts an out-of-mana window still open at the end of the run', () => {
        const result = readViability(
            {
                simulatedTime: 10 * HOUR_NS,
                deaths: {},
                playerRanOutOfManaTime: {
                    player1: {
                        isOutOfMana: true,
                        startTimeForOutOfMana: 8 * HOUR_NS,
                        totalTimeForOutOfMana: HOUR_NS,
                    },
                },
            },
            'player1'
        );
        // 1h closed + 2h still open = 3h of 10
        expect(result.oomFraction).toBeCloseTo(0.3);
    });

    test('survives an empty sim result', () => {
        expect(readViability({}, 'player1')).toEqual({ deathsPerHour: 0, oomFraction: 0 });
    });
});

describe('runFoodOptimization', () => {
    /**
     * Sim stand-in: dying is prevented only by an HP food restoring ≥ 240, and
     * mana only holds with an MP food restoring ≥ 350 — the screenshot scenario
     * where a cheap drink meant 49% of the run spent out of mana.
     */
    function mockSimFromFood() {
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            const food = playerDTOs[0].food.filter(Boolean);
            const maxHp = Math.max(0, ...food.map((s) => hpOf(s.hrid)));
            const maxMp = Math.max(0, ...food.map((s) => mpOf(s.hrid)));
            const simulatedTime = hours * HOUR_NS;
            return {
                simulatedTime,
                deaths: { player1: maxHp >= 240 ? 0 : 5 * hours },
                playerRanOutOfManaTime: {
                    player1: {
                        isOutOfMana: false,
                        startTimeForOutOfMana: 0,
                        totalTimeForOutOfMana: maxMp >= 350 ? 0 : simulatedTime * 0.49,
                    },
                },
                consumablesUsed: { player1: Object.fromEntries(food.map((s) => [s.hrid, 100 * hours])) },
            };
        });
    }

    const hpOf = (hrid) => foodGameData().itemDetailMap[hrid]?.consumableDetail?.hitpointRestore || 0;
    const mpOf = (hrid) => foodGameData().itemDetailMap[hrid]?.consumableDetail?.manapointRestore || 0;

    const params = () => ({
        gameData: foodGameData(),
        playerDTOs: [
            {
                hrid: 'player1',
                food: [{ hrid: '/items/marsberry_cake' }, { hrid: '/items/donut' }, null],
            },
        ],
        playerIndex: 0,
        zoneHrid: '/actions/combat/x',
        difficultyTier: 0,
        hours: 1,
        communityBuffs: {},
        seed: 1,
        baselineResult: null,
    });

    test('every price the search spends is read before its first simulation, so a refresh mid-run is not a saving (#651 T01)', async () => {
        const prices = { ...PRICES };
        resolveItemPrice.mockImplementation((hrid) => ({ price: prices[hrid] ?? 0 }));
        mockSimFromFood();
        const inner = runSimulation.getMockImplementation();
        let first = true;
        runSimulation.mockImplementation(async (args) => {
            if (first) {
                first = false;
                // The market moves the moment the first simulation starts
                for (const hrid of Object.keys(prices)) prices[hrid] = 1;
            }
            return inner(args);
        });

        const result = await runFoodOptimization(params(), null, {});

        // 100 uses an hour of the recommended yogurt, at the price when the search began (900), not after (1)
        expect(result.recommendation.slots.find((s) => s.index === 1).hrid).toBe('/items/star_fruit_yogurt');
        expect(result.recommendation.costPerHour).toBeGreaterThan(50_000);
    });

    test('never recommends a setup that runs out of mana when a viable tier exists', async () => {
        mockSimFromFood();

        const result = await runFoodOptimization(params(), null, {});

        expect(result.recommendation.oomFraction).toBeLessThanOrEqual(result.oomTarget);
        expect(result.oomTarget).toBeCloseTo(0.005);

        // The donut (60 MP) leaves you dry — the same-type upgrade is the answer
        const mpSlot = result.recommendation.slots.find((s) => s.index === 1);
        expect(mpSlot.hrid).toBe('/items/star_fruit_yogurt');
        expect(mpSlot.changed).toBe(true);
    });

    test('keeps the slot types the player runs', async () => {
        mockSimFromFood();

        const result = await runFoodOptimization(params(), null, {});

        const hpSlot = result.recommendation.slots.find((s) => s.index === 0);
        // Only hp_instant candidates were in play; the cake was already the
        // minimum viable tier so it stays
        expect(hpSlot.hrid).toBe('/items/marsberry_cake');
        expect(hpSlot.changed).toBe(false);
    });

    test('every trial eats on the triggers the player set on the slot, whichever tier it tries', async () => {
        mockSimFromFood();
        const inner = runSimulation.getMockImplementation();
        const seen = [];
        runSimulation.mockImplementation(async (args) => {
            seen.push(
                args.playerDTOs[0].food.map((slot) => (slot ? { hrid: slot.hrid, triggers: slot.triggers } : null))
            );
            return inner(args);
        });
        const eatEarly = [
            { conditionHrid: '/combat_trigger_conditions/current_hp', comparatorHrid: 'lte', value: 800 },
        ];
        const p = params();
        p.playerDTOs[0].food = [{ hrid: '/items/marsberry_cake', triggers: eatEarly }, { hrid: '/items/donut' }, null];

        await runFoodOptimization(p, null, {});

        // Slot 0 is searched (the cake walks down and up its tier), and every time it holds something it holds
        // the player's own rows; the slot with none of its own gets the item's default (none in this data)
        const slotZero = seen.map((food) => food[0]).filter(Boolean);
        expect(slotZero.length).toBeGreaterThan(1);
        for (const slot of slotZero) expect(slot.triggers).toEqual(eatEarly);
        for (const food of seen) if (food[1]) expect(food[1].triggers).toBeNull();
    });

    test('recommends keeping current food when it is viable and cheapest', async () => {
        mockSimFromFood();
        const p = params();
        // Current setup already viable: cake + yogurt
        p.playerDTOs[0].food = [{ hrid: '/items/marsberry_cake' }, { hrid: '/items/star_fruit_yogurt' }, null];
        p.baselineResult = {
            simulatedTime: HOUR_NS,
            deaths: { player1: 0 },
            playerRanOutOfManaTime: {
                player1: { isOutOfMana: false, startTimeForOutOfMana: 0, totalTimeForOutOfMana: 0 },
            },
            consumablesUsed: {
                player1: { '/items/marsberry_cake': 100, '/items/star_fruit_yogurt': 100 },
            },
        };

        const result = await runFoodOptimization(p, null, {});

        expect(result.keepCurrent).toBe(true);
    });

    /** The tiers of one food, 40 HP apart: every one is alike in the search, and `deathsIn` decides each run */
    function ladderParams(deathsIn, over = {}) {
        const gameData = {
            itemDetailMap: Object.fromEntries(
                [1, 2, 3, 4].map((n) => [
                    `/items/donut_${n}`,
                    {
                        name: `Donut ${n}`,
                        categoryHrid: '/item_categories/food',
                        consumableDetail: { hitpointRestore: 40 * n, manapointRestore: 0 },
                    },
                ])
            ),
        };
        resolveItemPrice.mockImplementation((hrid) => ({ price: 100 * Number(hrid.split('_')[1]) }));
        const runs = [];
        runSimulation.mockImplementation(async ({ playerDTOs, hours, seed }) => {
            const slot = playerDTOs[0].food[0];
            const run = { tier: slot ? Number(slot.hrid.split('_')[1]) : 0, hours, seed };
            runs.push(run);
            return {
                simulatedTime: hours * HOUR_NS,
                deaths: { player1: deathsIn(run) },
                consumablesUsed: { player1: slot ? { [slot.hrid]: 10 * hours } : {} },
            };
        });
        const p = {
            ...params(),
            gameData,
            hours: 100,
            playerDTOs: [{ hrid: 'player1', food: [{ hrid: '/items/donut_4' }, null, null] }],
            ...over,
        };
        return { p, runs };
    }

    test('a pick whose clean run was luck is given up for the tier that holds in a longer, fresh run', async () => {
        // Tiers 1 and 2 come out clean in the search and die in any longer run; bare slots always die
        const { p, runs } = ladderParams(({ tier, hours }) => (tier === 0 ? 50 : tier <= 2 && hours > 100 ? 6 : 0));

        const result = await runFoodOptimization(p, null, {});

        expect(result.recommendation.slots[0].hrid).toBe('/items/donut_3');
        expect(result.recommendation.deathsPerHour).toBe(0);
        expect(result.check).toEqual({ hours: 200, steppedBack: 2, failed: false, fewerDeaths: false });
        const searchSeeds = new Set(runs.filter((run) => run.hours === 100).map((run) => run.seed));
        const checks = runs.filter((run) => run.hours === 200);
        expect(checks.map((run) => run.tier)).toEqual([1, 2, 3]);
        for (const run of checks) expect(searchSeeds.has(run.seed)).toBe(false);
        expect(new Set(checks.map((run) => run.seed)).size).toBe(3);
    });

    test('no food trial cancels the other simulations running beside it', async () => {
        const { p } = ladderParams(({ tier }) => (tier === 0 ? 50 : 0));
        runSimulation.mockClear();

        await runFoodOptimization(p, null, {});

        expect(runSimulation.mock.calls.length).toBeGreaterThan(3);
        for (const call of runSimulation.mock.calls) expect(call[2]).toMatchObject({ preempt: false });
    });

    test('the deaths shown are the check run, and a short search is checked over at least 100 hours', async () => {
        const { p, runs } = ladderParams(({ tier }) => (tier === 0 ? 50 : 0), { hours: 10 });

        const result = await runFoodOptimization(p, null, {});

        expect(runs.at(-1)).toMatchObject({ tier: 1, hours: 100 });
        expect(result.check.hours).toBe(100);
    });

    test('nothing cheaper holding in the check leaves the current food, with nothing to check', async () => {
        const { p } = ladderParams(({ tier, hours }) => (tier === 0 ? 50 : tier < 4 && hours > 100 ? 6 : 0));

        const result = await runFoodOptimization(p, null, {});

        expect(result.keepCurrent).toBe(true);
        expect(result.recommendation.slots[0].changed).toBe(false);
        expect(result.check).toBeNull();
    });

    test('a climb that was one unlucky run of the current food is not said to save deaths', async () => {
        // One death in the current food's run, none in the raised one's: a count that proves nothing
        const { p } = ladderParams(({ tier }) => (tier === 0 ? 50 : tier <= 2 ? 1 : 0), {
            playerDTOs: [{ hrid: 'player1', food: [{ hrid: '/items/donut_2' }, null, null] }],
        });

        const result = await runFoodOptimization(p, null, {});

        expect(result.recommendation.slots[0].hrid).toBe('/items/donut_3');
        expect(result.check).toMatchObject({ failed: false, fewerDeaths: false });

        const worse = ladderParams(({ tier }) => (tier === 0 ? 90 : tier <= 2 ? 30 : 0), {
            playerDTOs: [{ hrid: 'player1', food: [{ hrid: '/items/donut_2' }, null, null] }],
        });
        expect((await runFoodOptimization(worse.p, null, {})).check.fewerDeaths).toBe(true);
    });

    test('a climbed-to pick that dies in the check is reported as failed, with the check deaths', async () => {
        const { p } = ladderParams(({ tier, hours }) => (tier === 0 ? 50 : tier <= 2 ? 30 : hours > 100 ? 8 : 0), {
            playerDTOs: [{ hrid: 'player1', food: [{ hrid: '/items/donut_2' }, null, null] }],
        });

        const result = await runFoodOptimization(p, null, {});

        expect(result.check.failed).toBe(true);
        expect(result.recommendation.deathsPerHour).toBeCloseTo(0.04);
    });

    test('Stop during the check hands out no unchecked pick', async () => {
        const state = { stop: false };
        const { p } = ladderParams(({ tier, hours }) => {
            if (hours > 100) state.stop = true;
            return tier === 0 ? 50 : 0;
        });

        expect(await runFoodOptimization(p, null, { abortSignal: () => state.stop })).toBeNull();
    });

    test('does not treat a missing quote on the equipped baseline as zero spend', async () => {
        const gameData = {
            itemDetailMap: {
                '/items/blackberry_cake': {
                    name: 'Blackberry Cake',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: {
                        cooldownDuration: 60_000_000_000,
                        hitpointRestore: 150,
                        manapointRestore: 0,
                        recoveryDuration: 30_000_000_000,
                        defaultCombatTriggers: [
                            {
                                dependencyHrid: '/combat_trigger_dependencies/self',
                                conditionHrid: '/combat_trigger_conditions/missing_hp',
                                comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
                                value: 150,
                            },
                        ],
                    },
                },
                '/items/spaceberry_cake': {
                    name: 'Spaceberry Cake',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: {
                        cooldownDuration: 60_000_000_000,
                        hitpointRestore: 350,
                        manapointRestore: 0,
                        recoveryDuration: 30_000_000_000,
                    },
                },
            },
        };
        resolveItemPrice.mockImplementation((hrid) =>
            hrid === '/items/blackberry_cake'
                ? { price: null, custom: false, missing: true, estimated: false }
                : { price: 10, custom: false, missing: false, estimated: false }
        );
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => ({
            simulatedTime: hours * HOUR_NS,
            deaths: { player1: playerDTOs[0].food.some(Boolean) ? 0 : 1 },
            playerRanOutOfManaTime: {
                player1: { isOutOfMana: false, startTimeForOutOfMana: 0, totalTimeForOutOfMana: 0 },
            },
            consumablesUsed: {
                player1: Object.fromEntries(playerDTOs[0].food.filter(Boolean).map((slot) => [slot.hrid, 10 * hours])),
            },
        }));

        const result = await runFoodOptimization(
            {
                gameData,
                playerDTOs: [{ hrid: 'player1', food: [{ hrid: '/items/blackberry_cake' }, null, null] }],
                playerIndex: 0,
                zoneHrid: '/actions/combat/gobo_planet',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                seed: 1,
                baselineResult: {
                    simulatedTime: HOUR_NS,
                    deaths: { player1: 0 },
                    playerRanOutOfManaTime: {
                        player1: { isOutOfMana: false, startTimeForOutOfMana: 0, totalTimeForOutOfMana: 0 },
                    },
                    consumablesUsed: { player1: { '/items/blackberry_cake': 10 } },
                },
            },
            null,
            {}
        );

        expect(result.current.costPerHour).toBe(null);
        expect(result.recommendation.costPerHour).toBe(100);
        expect(result.keepCurrent).toBe(false);
    });

    test('keeps an unpriced untouched food type in the spend total as unknown', async () => {
        const gameData = {
            itemDetailMap: {
                '/items/blackberry_cake': {
                    name: 'Blackberry Cake',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 150, manapointRestore: 0, recoveryDuration: 30_000_000_000 },
                },
                '/items/gummy': {
                    name: 'Gummy',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 0, manapointRestore: 40, recoveryDuration: 0 },
                },
                '/items/apple_gummy': {
                    name: 'Apple Gummy',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 0, manapointRestore: 80, recoveryDuration: 0 },
                },
            },
        };
        resolveItemPrice.mockImplementation((hrid) =>
            hrid === '/items/blackberry_cake'
                ? { price: null, custom: false, missing: true, estimated: false }
                : { price: 5, custom: false, missing: false, estimated: false }
        );
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => ({
            simulatedTime: hours * HOUR_NS,
            deaths: { player1: 0 },
            playerRanOutOfManaTime: {
                player1: { isOutOfMana: false, startTimeForOutOfMana: 0, totalTimeForOutOfMana: 0 },
            },
            consumablesUsed: {
                player1: Object.fromEntries(
                    playerDTOs[0].food
                        .filter(Boolean)
                        .map((slot) => [slot.hrid, slot.hrid === '/items/blackberry_cake' ? 4 : 2])
                ),
            },
        }));

        const result = await runFoodOptimization(
            {
                gameData,
                playerDTOs: [
                    {
                        hrid: 'player1',
                        food: [{ hrid: '/items/blackberry_cake' }, { hrid: '/items/gummy' }, null],
                    },
                ],
                playerIndex: 0,
                zoneHrid: '/actions/combat/gobo_planet',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                seed: 1,
                baselineResult: null,
            },
            null,
            {}
        );

        expect(result.recommendation.slots.map((slot) => slot.index)).toEqual([1]);
        expect(result.recommendation.costPerHour).toBe(null);
        expect(result.current.costPerHour).toBe(null);
    });

    test('does not mark zero-count unknown items as unknown spend', async () => {
        const gameData = {
            itemDetailMap: {
                '/items/blackberry_cake': {
                    name: 'Blackberry Cake',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 150, manapointRestore: 0, recoveryDuration: 30_000_000_000 },
                },
                '/items/spaceberry_cake': {
                    name: 'Spaceberry Cake',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 350, manapointRestore: 0, recoveryDuration: 30_000_000_000 },
                },
            },
        };
        resolveItemPrice.mockImplementation((hrid) =>
            hrid === '/items/blackberry_cake'
                ? { price: null, custom: false, missing: true, estimated: false }
                : { price: 10, custom: false, missing: false, estimated: false }
        );
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => ({
            simulatedTime: hours * HOUR_NS,
            deaths: { player1: 0 },
            playerRanOutOfManaTime: {
                player1: { isOutOfMana: false, startTimeForOutOfMana: 0, totalTimeForOutOfMana: 0 },
            },
            consumablesUsed: {
                player1: Object.fromEntries(playerDTOs[0].food.filter(Boolean).map((slot) => [slot.hrid, 1])),
            },
        }));

        const result = await runFoodOptimization(
            {
                gameData,
                playerDTOs: [{ hrid: 'player1', food: [{ hrid: '/items/blackberry_cake' }, null, null] }],
                playerIndex: 0,
                zoneHrid: '/actions/combat/gobo_planet',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                seed: 1,
                baselineResult: {
                    simulatedTime: HOUR_NS,
                    deaths: { player1: 0 },
                    playerRanOutOfManaTime: {
                        player1: { isOutOfMana: false, startTimeForOutOfMana: 0, totalTimeForOutOfMana: 0 },
                    },
                    consumablesUsed: { player1: { '/items/blackberry_cake': 0 } },
                },
            },
            null,
            {}
        );

        expect(result.current.costPerHour).toBe(0);
    });

    test('returns null when no restore food is equipped', async () => {
        mockSimFromFood();
        const p = params();
        p.playerDTOs[0].food = [null, null, null];

        expect(await runFoodOptimization(p, null, {})).toBe(null);
    });

    test('walks down from the equipped tier and settles on the last one that holds', async () => {
        // Equipped: Star Fruit Gummy (280 MP). Mana holds at 100+, so the descent
        // steps down to Plum Gummy, fails on the empty rung, and settles there.
        const manaData = {
            itemDetailMap: {
                '/items/plum_gummy': {
                    name: 'Plum Gummy',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 0, manapointRestore: 100, recoveryDuration: 10 },
                },
                '/items/star_fruit_gummy': {
                    name: 'Star Fruit Gummy',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 0, manapointRestore: 280, recoveryDuration: 10 },
                },
            },
        };
        resolveItemPrice.mockImplementation(
            (hrid) =>
                ({
                    '/items/plum_gummy': { price: 200 },
                    '/items/star_fruit_gummy': { price: 2_000 },
                })[hrid] || { price: 0 }
        );
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            const food = playerDTOs[0].food.filter(Boolean);
            const totalMp = food.reduce(
                (sum, slot) => sum + (manaData.itemDetailMap[slot.hrid]?.consumableDetail?.manapointRestore || 0),
                0
            );
            const simulatedTime = hours * HOUR_NS;
            return {
                simulatedTime,
                deaths: { player1: 0 },
                playerRanOutOfManaTime: {
                    player1: {
                        isOutOfMana: false,
                        startTimeForOutOfMana: 0,
                        totalTimeForOutOfMana: totalMp >= 100 ? 0 : simulatedTime * 0.49,
                    },
                },
                consumablesUsed: { player1: Object.fromEntries(food.map((slot) => [slot.hrid, 100 * hours])) },
            };
        });

        const result = await runFoodOptimization(
            {
                gameData: manaData,
                playerDTOs: [{ hrid: 'player1', food: [{ hrid: '/items/star_fruit_gummy' }, null, null] }],
                playerIndex: 0,
                zoneHrid: '/actions/combat/x',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                seed: 1,
                baselineResult: null,
            },
            null,
            {}
        );

        const gummy = result.recommendation.slots.find((s) => s.index === 0);
        expect(gummy.hrid).toBe('/items/plum_gummy');
        expect(gummy.changed).toBe(true);
        expect(result.keepCurrent).toBe(false);
        expect(result.recommendation.oomFraction).toBeLessThanOrEqual(result.oomTarget);
    });

    test('minimizes shared-mana slots against each other, not a top-tier partner', async () => {
        // Two slots both feed mana: a gummy (over-time) and a yogurt (instant).
        // Mana holds only when their combined restore reaches 450. Minimizing each
        // against a top-tier partner proves plum (100+350) and peach (280+200)
        // separately, but plum+peach (300) fails together — the old search then
        // fell back to top tiers of everything.
        const manaData = {
            itemDetailMap: {
                '/items/plum_gummy': {
                    name: 'Plum Gummy',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 0, manapointRestore: 100, recoveryDuration: 10 },
                },
                '/items/star_fruit_gummy': {
                    name: 'Star Fruit Gummy',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 0, manapointRestore: 280, recoveryDuration: 10 },
                },
                '/items/donut': {
                    name: 'Donut',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 0, manapointRestore: 60 },
                },
                '/items/peach_yogurt': {
                    name: 'Peach Yogurt',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 0, manapointRestore: 200 },
                },
                '/items/star_fruit_yogurt': {
                    name: 'Star Fruit Yogurt',
                    categoryHrid: '/item_categories/food',
                    consumableDetail: { hitpointRestore: 0, manapointRestore: 350 },
                },
            },
        };
        resolveItemPrice.mockImplementation(
            (hrid) =>
                ({
                    '/items/plum_gummy': { price: 200 },
                    '/items/star_fruit_gummy': { price: 2_000 },
                    '/items/donut': { price: 100 },
                    '/items/peach_yogurt': { price: 500 },
                    '/items/star_fruit_yogurt': { price: 1_200 },
                })[hrid] || { price: 0 }
        );
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            const food = playerDTOs[0].food.filter(Boolean);
            const totalMp = food.reduce(
                (sum, slot) => sum + (manaData.itemDetailMap[slot.hrid]?.consumableDetail?.manapointRestore || 0),
                0
            );
            const simulatedTime = hours * HOUR_NS;
            return {
                simulatedTime,
                deaths: { player1: 0 },
                playerRanOutOfManaTime: {
                    player1: {
                        isOutOfMana: false,
                        startTimeForOutOfMana: 0,
                        totalTimeForOutOfMana: totalMp >= 450 ? 0 : simulatedTime * 0.49,
                    },
                },
                consumablesUsed: { player1: Object.fromEntries(food.map((slot) => [slot.hrid, 100 * hours])) },
            };
        });

        const result = await runFoodOptimization(
            {
                gameData: manaData,
                playerDTOs: [
                    { hrid: 'player1', food: [{ hrid: '/items/plum_gummy' }, { hrid: '/items/peach_yogurt' }, null] },
                ],
                playerIndex: 0,
                zoneHrid: '/actions/combat/x',
                difficultyTier: 0,
                hours: 1,
                communityBuffs: {},
                seed: 1,
                baselineResult: null,
            },
            null,
            {}
        );

        expect(result.recommendation.oomFraction).toBeLessThanOrEqual(result.oomTarget);

        // Sequential search fixes the gummy at plum first, then the yogurt search
        // sees that fixed choice and lands on the tier that actually covers it —
        // not the everything-at-top fallback
        const gummy = result.recommendation.slots.find((s) => s.index === 0);
        const yogurt = result.recommendation.slots.find((s) => s.index === 1);
        expect(gummy.hrid).toBe('/items/plum_gummy');
        expect(gummy.changed).toBe(false);
        expect(yogurt.hrid).toBe('/items/star_fruit_yogurt');
    });
});

describe('estimateFoodSimCount', () => {
    test('scales with the descent below each equipped tier', () => {
        // Marsberry Cake (240 HP): one hp_instant tier below (cheese) + the empty
        // rung = 2 steps; Donut (60 MP): nothing below + empty = 1 step; plus the
        // fixed probes
        const count = estimateFoodSimCount(foodGameData(), [
            { hrid: '/items/marsberry_cake' },
            { hrid: '/items/donut' },
        ]);
        expect(count).toBe(3 + 2 + 1);
    });

    test('counts only the fixed probes with no searchable slots', () => {
        expect(estimateFoodSimCount(foodGameData(), [])).toBe(3);
    });
});

describe('buff drink pools', () => {
    function drinkGameData() {
        const coffee = (hrid, name, itemLevel, family) => [
            hrid,
            {
                name,
                itemLevel,
                categoryHrid: '/item_categories/drink',
                consumableDetail: {
                    cooldownDuration: 300,
                    buffs: [{ uniqueHrid: family, typeHrid: '/buff_types/damage' }],
                    defaultCombatTriggers: [{ value: 1 }],
                },
            },
        ];
        return {
            itemDetailMap: Object.fromEntries([
                coffee('/items/super_power_coffee', 'Super Power Coffee', 50, '/buff_uniques/power_coffee'),
                coffee('/items/power_coffee', 'Power Coffee', 20, '/buff_uniques/power_coffee'),
                coffee('/items/wisdom_coffee', 'Wisdom Coffee', 30, '/buff_uniques/wisdom_coffee'),
                // A restore drink: the food search owns it
                [
                    '/items/tea',
                    {
                        name: 'Tea',
                        categoryHrid: '/item_categories/drink',
                        consumableDetail: {
                            manapointRestore: 50,
                            cooldownDuration: 5,
                            buffs: [{ uniqueHrid: '/buff_uniques/tea' }],
                        },
                    },
                ],
                // A skilling tea with a combat-relevant buff: not drinkable in combat, so never a combat candidate
                [
                    '/items/wisdom_tea',
                    {
                        name: 'Wisdom Tea',
                        itemLevel: 1,
                        categoryHrid: '/item_categories/drink',
                        consumableDetail: {
                            usableInActionTypeMap: { '/action_types/milking': true },
                            buffs: [{ uniqueHrid: '/buff_uniques/wisdom_tea', typeHrid: '/buff_types/wisdom' }],
                            defaultCombatTriggers: null,
                        },
                    },
                ],
                // A buff drink with no buff at all is nothing to rank
                [
                    '/items/plain_water',
                    { name: 'Water', categoryHrid: '/item_categories/drink', consumableDetail: { buffs: [] } },
                ],
            ]),
        };
    }

    beforeEach(() => {
        resolveItemPrice.mockImplementation(() => ({ price: 250 }));
    });

    test('groups by the buff family the game uses for conflicts', () => {
        const pools = buildBuffDrinkPools(drinkGameData());

        expect([...pools.keys()].sort()).toEqual(['/buff_uniques/power_coffee', '/buff_uniques/wisdom_coffee']);
    });

    test('and orders each family weakest first, whatever order the data arrived in', () => {
        const pools = buildBuffDrinkPools(drinkGameData());

        expect(pools.get('/buff_uniques/power_coffee').map((e) => e.hrid)).toEqual([
            '/items/power_coffee',
            '/items/super_power_coffee',
        ]);
    });

    test('an unpriced drink is still a candidate — the price is not what ranks it', () => {
        resolveItemPrice.mockImplementation(() => ({ price: 0 }));
        const pools = buildBuffDrinkPools(drinkGameData());

        expect(pools.get('/buff_uniques/wisdom_coffee')[0].price).toBe(null);
    });

    test('a skilling tea is left out, even one whose buff a combat sim reads', () => {
        const pools = buildBuffDrinkPools(drinkGameData());

        expect(pools.has('/buff_uniques/wisdom_tea')).toBe(false);
    });

    test('the drink carries its own default triggers, so the sim drinks it as the game would', () => {
        const pools = buildBuffDrinkPools(drinkGameData());

        expect(pools.get('/buff_uniques/wisdom_coffee')[0].triggers).toEqual([{ value: 1 }]);
    });
});

describe('food search under test-server rules', () => {
    const overlay = (divergent) => {
        const gd = foodGameData();
        gd.testRulesPreview = {};
        if (divergent)
            Object.defineProperty(gd.testRulesPreview, 'costDivergent', { value: divergent, enumerable: false });
        return gd;
    };

    test('a food that costs something else on the test server is skipped, though the live market prices it', () => {
        const all = (gd) => [...buildConsumablePools(gd).values()].flat().map((e) => e.hrid);
        expect(all(foodGameData())).toContain('/items/marsberry_cake');
        const out = all(overlay(new Set(['/items/marsberry_cake'])));
        expect(out).not.toContain('/items/marsberry_cake');
        expect(out).toContain('/items/cheese');
    });

    test('an overlay without its divergence list prices no food at all', () => {
        expect(buildConsumablePools(overlay(null)).size).toBe(0);
    });
});

describe('the check of a pick when even the top tier runs out of mana', () => {
    /**
     * A mana slot whose every run is drawn at random: out-of-mana spells in fifty equal chunks, around a mean share
     * that depends on the tier drunk and the run's length.
     */
    function manaParams(shareOf, draw) {
        const gameData = foodGameData();
        const itemDetailMap = gameData.itemDetailMap;
        const tiers = [1, 2, 3].map((tier) => `/items/donut_${tier}`);
        tiers.forEach((hrid, i) => {
            itemDetailMap[hrid] = {
                name: `Donut ${i + 1}`,
                categoryHrid: '/item_categories/food',
                consumableDetail: { hitpointRestore: 0, manapointRestore: 100 * (i + 1) },
            };
        });
        resolveItemPrice.mockImplementation((hrid) => ({ price: tiers.indexOf(hrid) + 1 }));
        runSimulation.mockImplementation(async ({ playerDTOs, hours }) => {
            const tier = tiers.indexOf(playerDTOs[0].food[0]?.hrid) + 1;
            const chunk = (hours * HOUR_NS) / 50;
            const mean = shareOf({ tier, hours });
            const timeChunks = Array.from({ length: 50 }, () => {
                // Poisson spell count (mean 4) of exponential lengths: a chunk's out-of-mana time
                let out = 0;
                for (let at = -Math.log(draw()) / 4; at < 1; at += -Math.log(draw()) / 4) {
                    out += -Math.log(draw()) * ((mean * chunk) / 4);
                }
                return { t: chunk, ...(out > 0 ? { oom: { player1: out } } : {}) };
            });
            const total = timeChunks.reduce((sum, c) => sum + (c.oom?.player1 || 0), 0);
            return {
                simulatedTime: hours * HOUR_NS,
                playerRanOutOfManaTime: { player1: { totalTimeForOutOfMana: total } },
                timeChunks,
            };
        });
        return {
            gameData,
            // Too weak to start with: the search climbs to the top tier, which still runs dry
            playerDTOs: [{ hrid: 'player1', food: [{ hrid: tiers[0] }, null, null] }],
            playerIndex: 0,
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 100,
            communityBuffs: {},
            seed: 7,
        };
    }

    function generator(seed) {
        let state = seed;
        return () => {
            state = (state * 48271) % 2147483647;
            return state / 2147483647;
        };
    }

    async function failures(shareOf, runs = 300) {
        const draw = generator(20261224);
        let failed = 0;
        for (let i = 0; i < runs; i++) {
            const result = await runFoodOptimization(manaParams(shareOf, draw), null, {});
            if (result.check?.failed || result.check?.steppedBack > 0) failed++;
        }
        return failed / runs;
    }

    test('a pick as good as the run that set the bar passes about 95% of the time', async () => {
        // Every tier runs dry: the top one is the bar, and the lower ones are far worse
        const rate = await failures(({ tier }) => (tier === 3 ? 0.03 : 0.3));

        expect(rate).toBeLessThan(0.07);
    });

    test('a pick that is truly worse on fresh draws is still given up', async () => {
        // The middle tier looks as good in the search run and runs dry twice as much in the longer check
        const rate = await failures(({ tier, hours }) => {
            if (tier === 3) return 0.03;
            if (tier === 1) return 0.3;
            return hours <= 100 ? 0.02 : 0.06;
        }, 100);

        expect(rate).toBeGreaterThan(0.95);
    });
});
