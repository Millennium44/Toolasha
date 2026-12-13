/**
 * @vitest-environment happy-dom
 *
 * When a task card's rows are redrawn after they were first drawn: market data arriving late, several
 * passes waiting on one market load, progress moving in place, and the materials list opened after the
 * bag changed.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./task-profit-calculator.js', () => ({
    calculateTaskProfit: vi.fn(),
    calculateTaskRewardValue: vi.fn(() => ({})),
    formatTokenFigure: (value) => String(value),
}));

import taskProfitDisplay from './task-profit-display.js';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { calculateTaskProfit } from './task-profit-calculator.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settings = new Set();
let evReady;
let bag;

/** A production task's profit: 10 gold per action left, one action a second, 2 cheese per action */
const production = async ({ description, quantity, currentProgress }) => ({
    type: 'production',
    totalProfit: (quantity - currentProgress) * 10,
    rewards: { coins: 0, taskTokens: 0, purpleGift: 0, error: null, breakdown: { tokensReceived: 0 } },
    action: {
        totalProfit: (quantity - currentProgress) * 10,
        breakdown: { quantity: quantity - currentProgress, perAction: 10, materialCost: 0 },
        details: {
            actionsPerHour: 3600,
            efficiencyMultiplier: 1,
            priceEach: 1,
            materialCosts: [{ itemHrid: '/items/cheese', itemName: 'Cheese', amount: 2, totalCost: 0, askPrice: 0 }],
        },
    },
    taskInfo: { description, quantity, currentProgress, actionHrid: '/actions/cheesesmithing/brush' },
});

function mountCard(description = 'Cheesesmithing - Brush') {
    document.body.innerHTML = `<div class="TasksPanel_taskList_x"><div class="RandomTask_taskInfo_x">
        <div class="RandomTask_name_x">${description}</div><div class="RandomTask_action_x"></div>
        <div class="RandomTask_rewards_x"></div><div class="progress">Progress: 0 / 100</div></div></div>`;
    return document.querySelector('.RandomTask_taskInfo_x');
}

const setProgress = (card, done) => {
    card.querySelector('.progress').textContent = `Progress: ${done} / 100`;
};
const materials = (card) => card.querySelector('[data-materials-summary]');

beforeEach(() => {
    settings.clear();
    evReady = true;
    bag = 60;
    vi.spyOn(config, 'getSetting').mockImplementation((key) => settings.has(key));
    vi.spyOn(dataManager, 'getInitClientData').mockReturnValue({ actionDetailMap: {} });
    vi.spyOn(dataManager, 'getTaskSpeedBonus').mockReturnValue(0);
    vi.spyOn(dataManager, 'getInventory').mockImplementation(() => [
        { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: bag },
    ]);
    vi.spyOn(expectedValueCalculator, 'isInitialized', 'get').mockImplementation(() => evReady);
    calculateTaskProfit.mockReset().mockImplementation(production);
    taskProfitDisplay.isInitialized = true;
});

afterEach(() => {
    taskProfitDisplay.disable();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

describe('market data arriving late', () => {
    test('a card left on "Loading market data" is drawn once the prices are ready', async () => {
        settings.add('taskProfitCalculator');
        evReady = false;
        vi.spyOn(taskProfitDisplay, 'ensureMarketDataInitialized').mockResolvedValue(false);
        const card = mountCard();
        taskProfitDisplay.updateTaskProfits();
        await flush();
        expect(card.textContent).toContain('Loading market data');

        evReady = true;
        taskProfitDisplay.retryPendingTasks();
        await flush();

        expect(card.textContent).not.toContain('Loading market data');
        expect(card.textContent).toContain('💰 1');
    });

    test('cards that arrived a moment before the prices still get their pass', () => {
        taskProfitDisplay._scheduleCardRefresh();
        const clear = vi.spyOn(taskProfitDisplay.timerRegistry, 'clearAll');

        taskProfitDisplay.retryPendingTasks();

        expect(clear).not.toHaveBeenCalled();
    });
});

describe('several passes waiting on one market load', () => {
    test('a combat card gets one estimate, not one per pass', async () => {
        settings.add('taskCombatEstimate');
        calculateTaskProfit.mockReset().mockResolvedValue(null);
        evReady = false;
        let ready;
        vi.spyOn(taskProfitDisplay, 'ensureMarketDataInitialized').mockReturnValue(
            new Promise((resolve) => (ready = resolve))
        );
        const card = mountCard('Defeat - Swampy');
        taskProfitDisplay.updateTaskProfits();
        taskProfitDisplay.updateTaskProfits();
        taskProfitDisplay.updateTaskProfits();

        evReady = true;
        ready(true);
        await flush();

        expect(card.querySelectorAll('.mwi-combat-est-btn')).toHaveLength(1);
    });

    test('a load that failed shows one loading row', async () => {
        evReady = false;
        vi.spyOn(taskProfitDisplay, 'ensureMarketDataInitialized').mockResolvedValue(false);
        const card = mountCard();
        taskProfitDisplay.updateTaskProfits();
        taskProfitDisplay.updateTaskProfits();
        await flush();

        expect(card.querySelectorAll('.mwi-task-profit-loading')).toHaveLength(1);
    });
});
