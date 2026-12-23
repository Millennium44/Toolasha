/**
 * That a pricing leaves the page responsive, and never spans two characters.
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

const { buildPlannerContext } = await import('./goal-planner-context.js');
const { resetLiquidityCache } = await import('./market-liquidity.js');

const PER_SKILL = 40;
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
