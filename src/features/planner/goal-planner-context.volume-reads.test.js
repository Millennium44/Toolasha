/**
 * Which market volumes a set of goals asks for, and that asking for fewer changes nothing.
 *
 * Bounding every rate by what the market absorbs took one paced request per item, over two minutes of them. The
 * plans now ask about the rates they read. The reference throughout is a context whose whole ranking was bounded,
 * which is what every pricing used to do.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ character: 'char1', actionDetailMap: {}, onProfit: null }));
const history = vi.hoisted(() => ({ asked: [], perDay: {}, onAsk: null }));

vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const { default: api } = await import('../market/mooket/market-history-api.js');
    return { ...original, marketHistoryAPI: () => api };
});
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ actionDetailMap: game.actionDetailMap, itemDetailMap: {} }),
        getSkills: () => [
            { skillHrid: '/skills/milking', level: 50, experience: 0 },
            { skillHrid: '/skills/foraging', level: 50, experience: 0 },
        ],
        getInventory: () => [],
        getHouseRoomLevel: () => 0,
        getItemDetails: () => null,
        getCurrentCharacterId: () => game.character,
        getCurrentCharacterGameMode: () => 'standard',
        getActionDrinkSlots: () => [],
        getEquipment: () => new Map(),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: { ready: Promise.resolve(true), get: async (_key, _store, fallback = null) => fallback },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, fetch: async () => {}, lastFetchTimestamp: 12345 },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getSnapshotDrinksForSkill: () => null, getSnapshotForSkill: () => null },
}));
vi.mock('./combat-rates.js', () => ({ loadCombatRates: async () => ({ rates: [], best: null, status: {} }) }));
vi.mock('../actions/gathering-profit.js', () => ({
    calculateGatheringProfit: async (hrid) => {
        game.onProfit?.(hrid);
        const { price, item } = game.actionDetailMap[hrid].fixture;
        return {
            profitPerHour: price * 100,
            revenuePerHour: price * 100,
            excludeSellTax: true,
            marketTax: 0,
            baseOutputs: [{ itemHrid: item, name: item, itemsPerHour: 100, priceEach: price }],
        };
    },
}));
vi.mock('../actions/production-profit.js', () => ({ calculateProductionProfit: async () => null }));
vi.mock('../alchemy/alchemy-rankings.js', () => ({ alchemyGoldRatesSliced: async () => [] }));
vi.mock('../market/mooket/market-history-api.js', () => ({
    default: {
        fetchHistory: async (itemHrid) => {
            history.asked.push(itemHrid);
            await history.onAsk?.(itemHrid);
            const perDay = itemHrid in history.perDay ? history.perDay[itemHrid] : history.perDay.default;
            if (perDay === null) return [];
            const now = Math.floor(Date.now() / 1000);
            return Array.from({ length: 30 }, (_, day) => ({
                time: now - (29 - day) * 86_400,
                a: 1,
                b: 1,
                p: 1,
                v: perDay,
            }));
        },
        currentSource: () => ({ key: 'mooket2', hasVolume: true }),
        cooldownRemainingMs: () => 0,
        enabled: true,
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPriceAgeString: () => 'a moment ago',
}));
vi.mock('../crafting-plan/crafting-plan-calculator.js', () => ({ computeBestCraftingPlan: () => null }));
vi.mock('../../utils/experience-calculator.js', () => ({
    calculateExpPerHour: (hrid) => ({
        expPerHour: 1000 + game.actionDetailMap[hrid].fixture.price,
        modifiedXP: 10,
        actionTime: 1,
        totalEfficiency: 0,
        actionsPerHour: 100,
    }),
    calculateMultiLevelProgress: () => ({ actionsNeeded: 1000, timeNeeded: 36_000 }),
}));

const { buildPlannerContext, planWithVolumes } = await import('./goal-planner-context.js');
const { resetLiquidityCache } = await import('./market-liquidity.js');

const PER_SKILL = 40;
const GOLD = { id: 'gold', type: 'gold', amount: 5_000_000, createdAt: 1 };
const MILKING = { id: 'milk', type: 'skill', skillHrid: '/skills/milking', targetLevel: 60, createdAt: 1 };
const FORAGING = { id: 'forage', type: 'skill', skillHrid: '/skills/foraging', targetLevel: 60, createdAt: 1 };

/** Every rate and every training margin bounded before any plan is made, as each pricing used to do */
async function planWithEverythingBounded(goals) {
    resetLiquidityCache();
    const context = await buildPlannerContext();
    const volumes = context._volumes;
    volumes.noteRatesRead(0);
    volumes.noteTrainingRead(Object.keys(game.actionDetailMap));
    for (;;) {
        const step = await volumes.next(() => {});
        if (step.done) break;
        volumes.noteRatesRead(0);
    }
    const { plans } = await planWithVolumes(() => goals, context);
    return { plans: withoutClock(plans), context };
}

const withoutClock = (plans) => plans.map(({ computedAt: _computedAt, ...plan }) => plan);

beforeEach(() => {
    game.character = 'char1';
    game.onProfit = null;
    game.actionDetailMap = {};
    for (const skill of ['milking', 'foraging']) {
        for (let n = 1; n <= PER_SKILL; n += 1) {
            const hrid = `/actions/${skill}/${n}`;
            game.actionDetailMap[hrid] = {
                hrid,
                name: `${skill} ${n}`,
                type: `/action_types/${skill}`,
                levelRequirement: { skillHrid: `/skills/${skill}`, level: 1 },
                experienceGain: { skillHrid: `/skills/${skill}`, value: 10 },
                // Two of each price: ties keep the order the providers gave them
                fixture: { price: Math.ceil(n / 2) * 10, item: `/items/${skill}_${n}` },
            };
        }
    }
    history.asked = [];
    history.onAsk = null;
    history.perDay = { default: 1_000_000 };
    resetLiquidityCache();
});

describe('the volumes a plan asks for', () => {
    test('a coin goal asks about the top of the ranking and says what bounding all of it says', async () => {
        // The four best-paying outputs barely trade, so what the plan uses is lower down
        for (const item of ['milking_39', 'milking_40', 'foraging_39', 'foraging_40']) {
            history.perDay[`/items/${item}`] = 24;
        }
        const context = await buildPlannerContext();
        const { plans } = await planWithVolumes(() => [GOLD], context);
        const asked = history.asked.length;

        const reference = await planWithEverythingBounded([GOLD]);
        expect(withoutClock(plans)).toEqual(reference.plans);
        expect(plans[0].steps[0].details.rate.goldPerHour).toBe(19_000);
        expect(asked).toBeLessThanOrEqual(18);
        expect(history.asked.length - asked).toBe(2 * PER_SKILL);
    });

    test('a coin goal nothing can fill reads, and asks about, the whole ranking', async () => {
        history.perDay = { default: 24 };
        for (const action of Object.values(game.actionDetailMap)) action.fixture.price /= 10;
        const context = await buildPlannerContext();
        const goals = [{ ...GOLD, amount: 1e12 }];
        const { plans } = await planWithVolumes(() => goals, context);

        expect(new Set(history.asked).size).toBe(2 * PER_SKILL);
        expect(withoutClock(plans)).toEqual((await planWithEverythingBounded(goals)).plans);
    });

    test('a skill goal asks about the training it lists, not about another skill', async () => {
        history.perDay = { default: 240 };
        const context = await buildPlannerContext();
        const goals = [GOLD, MILKING, FORAGING];
        const { plans } = await planWithVolumes(() => goals, context);

        expect(withoutClock(plans)).toEqual((await planWithEverythingBounded(goals)).plans);
        const [best] = context.xpRates('/skills/milking');
        expect(best.saleCapPerHour).toBeGreaterThan(0);
        expect(best.saleCapPerHour).toBeLessThan(best.saleProceedsPerHour);
    });

    test('a rate whose own volume is unknown is marked, as it was when everything was asked', async () => {
        history.perDay['/items/milking_39'] = null;
        const context = await buildPlannerContext();
        const { plans } = await planWithVolumes(() => [GOLD], context);

        expect(plans[0].steps[0].details.rate.limits.map((limit) => limit.kind)).toContain('unmeasured');
        expect(withoutClock(plans)).toEqual((await planWithEverythingBounded([GOLD])).plans);
    });

    test('a market that answers nothing is asked about everything before the panel says so', async () => {
        history.perDay = { default: null };
        const context = await buildPlannerContext();
        await planWithVolumes(() => [GOLD], context);

        expect(new Set(history.asked).size).toBe(2 * PER_SKILL);
        expect(context.rateNotes.join(' ')).toContain('Market volume is not being checked');
    });

    test('planning again on the same prices asks only about what a new goal reads', async () => {
        const context = await buildPlannerContext();
        await planWithVolumes(() => [GOLD], context);
        history.asked = [];

        const again = await planWithVolumes(() => [GOLD], { ...context, gold: 5 });
        expect(history.asked).toEqual([]);
        expect(again.asked).toBe(false);

        const goals = [GOLD, { ...GOLD, id: 'big', amount: 1e9 }, FORAGING];
        const { plans } = await planWithVolumes(() => goals, context);
        expect(withoutClock(plans)).toEqual((await planWithEverythingBounded(goals)).plans);
    });

    test('a character change while the market is asked stops the asking and gives no plans', async () => {
        const context = await buildPlannerContext();
        history.onAsk = () => {
            game.character = 'char2';
        };
        const planned = await planWithVolumes(() => [GOLD], context, { gone: () => game.character !== 'char1' });

        expect(planned).toBeNull();
        // One batch was already on its way; nothing followed it
        expect(history.asked.length).toBeLessThanOrEqual(6);
    });
});

describe('pricing gives the page its frames', () => {
    const busy = (ms) => {
        const until = performance.now() + ms;
        while (performance.now() < until);
    };

    test('a long run of calculations is broken up', async () => {
        game.onProfit = () => busy(2);
        let frames = 0;
        let counting = true;
        const frame = () => {
            frames += 1;
            if (counting) setTimeout(frame, 0);
        };
        setTimeout(frame, 0);
        await buildPlannerContext();
        counting = false;

        // 80 calculations of 2 ms each: about a dozen 12 ms slices, and none at all when it runs in one go
        expect(frames).toBeGreaterThan(3);
    });

    test('a character change during a pause abandons the pricing instead of mixing two characters', async () => {
        const seen = [];
        game.onProfit = () => {
            seen.push(game.character);
            busy(2);
        };
        setTimeout(() => (game.character = 'char2'), 0);

        await expect(buildPlannerContext()).rejects.toThrow('character changed');
        expect(seen).not.toContain('char2');
    });
});
