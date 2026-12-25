/**
 * A production task against the real profit calculator: whatever the recipe, the task's profit is the calculator's
 * profit per action times the actions still owed.
 */

import { describe, test, expect, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    initData: null,
    itemDetails: {},
    prices: {},
    outcome: () => ({}),
    equipment: new Map(),
    dropRate: 0,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => undefined, getSettingValue: (key, fallback) => fallback },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.initData,
        getItemDetails: (hrid) => mocks.itemDetails[hrid] ?? null,
        getSkills: () => [{ skillHrid: '/skills/cooking', level: 50 }],
        getActionDetails: (hrid) => mocks.initData?.actionDetailMap?.[hrid] ?? null,
        getCommunityBuffLevel: () => 0,
        getTaskSpeedBonus: () => 0,
        getCurrentActions: () => [],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getInventory: () => [],
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null } }));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: mocks.equipment, drinks: [] }),
}));
vi.mock('../../utils/efficiency.js', () => ({
    gourmetBonusFor: () => 0,
    calculateEfficiencyMultiplier: (percent) => 1 + percent / 100,
    getActionEfficiencyContext: (_action, options) => mocks.outcome(options.actionContext?.drinkOutcome),
}));
vi.mock('../../utils/bonus-revenue-calculator.js', () => ({
    calculateBonusRevenue: (_action, actionsPerHour) => {
        const revenuePerHour = actionsPerHour * mocks.dropRate * 500;
        return {
            totalBonusRevenue: revenuePerHour,
            taxExemptBonusRevenue: 0,
            hasMissingPrices: false,
            bonusDrops: [
                {
                    itemHrid: '/items/essence',
                    type: 'essence',
                    dropsPerHour: actionsPerHour * mocks.dropRate,
                    dropsPerAction: mocks.dropRate,
                    priceEach: 500,
                    revenuePerHour,
                    revenuePerAction: mocks.dropRate * 500,
                },
            ],
        };
    },
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ getProductionCost: () => 0 }));
vi.mock('../../utils/enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionCostDetailed: () => ({ cost: 0, partial: false }),
    getProductionCost: () => 0,
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => mocks.prices[hrid] ?? null,
    getItemPrices: () => null,
    getPricingMode: () => 'ask',
    getItemPriceInfo: (hrid) => ({ price: mocks.prices[hrid] ?? null }),
}));

const { calculateTaskProfit } = await import('./task-profit-calculator.js');
const { calculateProductionProfit } = await import('../actions/production-profit.js');
const { attachTalismanBonuses } = await import('../../utils/talisman-bonuses.js');

/** A small seeded generator, so a failing recipe is the same one next run */
function generator(seed) {
    let state = seed;
    return () => {
        state = (state * 48271) % 2147483647;
        return state / 2147483647;
    };
}

/** One random recipe and the gear it is cooked in */
function setUpRecipe(rand, invigoration) {
    const inputs = 1 + Math.floor(rand() * 3);
    mocks.itemDetails = {
        '/items/dish': { name: 'Dish' },
        '/items/tea': { name: 'Tea' },
        '/items/essence': { name: 'Essence' },
    };
    mocks.prices = { '/items/dish': 100 + Math.floor(rand() * 5000), '/items/tea': Math.floor(rand() * 900) };
    const inputItems = [];
    for (let i = 0; i < inputs; i++) {
        const itemHrid = `/items/input_${i}`;
        mocks.itemDetails[itemHrid] = { name: `Input ${i}` };
        mocks.prices[itemHrid] = 1 + Math.floor(rand() * 400);
        inputItems.push({ itemHrid, count: 1 + Math.floor(rand() * 12) });
    }
    mocks.initData = {
        actionDetailMap: {
            '/actions/cooking/dish': {
                name: 'Dish',
                type: '/action_types/cooking',
                baseTimeCost: 10e9,
                inputItems,
                outputItems: [{ itemHrid: '/items/dish', count: 1 + Math.floor(rand() * 3) }],
            },
        },
        itemDetailMap: mocks.itemDetails,
        communityBuffTypeDetailMap: {},
    };
    mocks.equipment = attachTalismanBonuses(new Map(), {
        noncombat: invigoration ? { invigoration } : {},
        buffs: {},
        combat: {},
    });
    mocks.dropRate = rand() * 0.2;

    const actionTime = 4 + rand() * 30;
    const efficiency = rand() * 0.9;
    const gourmet = rand() * 0.15;
    const artisan = rand() * 0.12;
    const tea = rand() * 0.2;
    mocks.outcome = (outcome) => {
        const times = outcome === 'doubled' ? 2 : 1;
        return {
            equipment: mocks.equipment,
            drinkSlots: [{ itemHrid: '/items/tea' }],
            drinkConcentration: 0,
            itemDetailMap: mocks.itemDetails,
            actionTime,
            artisanBonus: artisan * times,
            gourmetBonus: gourmet * times,
            efficiencyBreakdown: { totalEfficiency: (efficiency + tea * times) * 100 },
            efficiencyMultiplier: 1 + efficiency + tea * times,
        };
    };
}

describe('production task profit over random recipes', () => {
    test.each([
        ['without Invigoration', false],
        ['with Invigoration', true],
    ])('is the calculator figure per action %s, part-done tasks included', async (_label, worn) => {
        const rand = generator(worn ? 12345 : 54321);
        for (let i = 0; i < 100; i++) {
            setUpRecipe(rand, worn ? 0.05 + rand() * 0.5 : 0);
            const quantity = 1 + Math.floor(rand() * 3000);
            const currentProgress = Math.floor(rand() * quantity);
            const remaining = quantity - currentProgress;

            const profit = await calculateProductionProfit('/actions/cooking/dish', { keepSellTax: true });
            const task = await calculateTaskProfit({
                description: 'Cooking - Dish',
                coinReward: 0,
                taskTokenReward: 0,
                quantity,
                currentProgress,
            });

            expect(Boolean(profit.outcomeRuns)).toBe(worn);
            const perAction = task.action.totalProfit / remaining;
            expect(Math.abs(perAction - profit.profitPerAction)).toBeLessThan(1e-7 * (1 + Math.abs(perAction)));
        }
    });
});
