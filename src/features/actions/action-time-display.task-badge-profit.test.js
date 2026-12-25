/**
 * The profit on a task: the worn task badge shortens every action, so the hourly figure earns more an hour, and the
 * drinks, which are bought by the hour, are charged over the shorter time.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));

const COW = '/actions/milking/cow';
const game = vi.hoisted(() => ({ action: null, badge: 0, isTask: true, actionTime: 10, profit: null, cap: vi.fn() }));
const cow = {
    hrid: COW,
    name: 'Cow',
    type: '/action_types/milking',
    inputItems: [],
    dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 1 }],
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => [game.action],
        getActionDetails: () => cow,
        getItemDetails: (hrid) => ({ hrid, name: hrid }),
        getInventory: () => [],
        getInitClientData: () => ({ itemDetailMap: {} }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getIsCharacterSwitching: () => false,
        getSkills: () => [],
        getEquipment: () => new Map(),
        getPersonalBuffFlatBoost: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getCommunityBuffLevel: () => 0,
        isTaskAction: () => game.isTask,
        getTaskSpeedBonus: () => game.badge,
        on: () => () => {},
    },
}));
// The displayed time counts the badge, as the real calculator does
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => ({ actionTime: game.actionTime, totalEfficiency: 0 }),
}));
vi.mock('../../core/config.js', () => ({
    default: {
        characterSettingsLoaded: true,
        getSetting: (key) => key === 'actionBar_showProfit',
        getSettingValue: (_key, fallback) => fallback,
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));
vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => game.profit }));
vi.mock('../market/profit-calculator.js', () => ({ default: { calculateProfit: async () => null } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: { calculate: async () => null } }));
vi.mock('../../utils/liquidity-cap.js', async (importOriginal) => ({
    ...(await importOriginal()),
    capProfitData: async (profitData, sells) => {
        game.cap(sells);
        return profitData;
    },
}));

const { default: actionTimeDisplay } = await import('./action-time-display.js');

const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

async function bar() {
    document.body.innerHTML = '<div class="Header_actionName_abc">Cow</div>';
    Object.assign(actionTimeDisplay, { displayElement: null, profitElement: null, runElement: null });
    actionTimeDisplay.updateDisplay();
    await flush();
    return actionTimeDisplay.profitElement.textContent;
}

beforeEach(() => {
    game.cap.mockClear();
    game.isTask = true;
    game.badge = 25;
    game.actionTime = 8;
    game.action = { id: 1, ordinal: 1, actionHrid: COW, hasMaxCount: true, maxCount: 900, currentCount: 0 };
    // 360 actions an hour at 10 s without the badge, 1,000 coins each after tax, and 60,000 an hour on drinks
    game.profit = {
        actionsPerHour: 360,
        efficiencyMultiplier: 1,
        profitPerHour: 300_000,
        drinkCostPerHour: 60_000,
        excludeSellTax: true,
        baseOutputs: [{ itemHrid: '/items/milk', itemsPerHour: 360, itemsPerAction: 1, revenuePerAction: 1000 }],
        bonusRevenue: { bonusDrops: [] },
    };
});

describe('profit on a task with the badge worn', () => {
    test('the bar: the badge speeds up what is earned and not what is drunk', async () => {
        // 450 actions an hour: 450,000 - 60,000. Left: 900,000 less two hours of drinks
        const text = await bar();
        expect(text).toContain('+390.00K/hr');
        expect(text).toContain('remaining +780.00K');
        // The volume cap weighs the units sold at that pace
        expect(game.cap.mock.calls.at(-1)[0]).toEqual([expect.objectContaining({ unitsPerHour: 450 })]);
    });

    test('the queue row says the same total', async () => {
        const row = { ...game.action, count: 900, timeSeconds: 900 * 8 };
        expect(await actionTimeDisplay.calculateProfitForAction(row)).toBeCloseTo(780_000, 6);
    });

    test('a badge that would beat the 3 second floor stops there', async () => {
        game.profit.actionsPerHour = 1000;
        game.profit.profitPerHour = 940_000;
        game.badge = 60;
        expect(await bar()).toContain('+1.14M/hr'); // 1,200 an hour, not 1,600
    });

    test.each([
        ['not a task', { isTask: false }],
        ['no badge', { badge: 0 }],
    ])('%s: the figure is the calculator’s own', async (_name, state) => {
        Object.assign(game, state, { actionTime: 10 });
        const text = await bar();
        expect(text).toContain('+300.00K/hr');
        expect(text).toContain('remaining +750.00K');
        expect(game.cap.mock.calls.at(-1)[0]).toBeNull();
    });
});
