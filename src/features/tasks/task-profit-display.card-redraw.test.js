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
import webSocketHook from '../../core/websocket.js';
import { buildActionCompleted } from '../../__fixtures__/wire/action-completed.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { calculateTaskProfit } from './task-profit-calculator.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settings = new Set();
let evReady;
let bag;

/** A production task's profit: 10 gold per action left, one action every 3 s (the game's floor), 2 cheese per action */
const production = async ({ description, quantity, currentProgress }) => ({
    type: 'production',
    totalProfit: (quantity - currentProgress) * 10,
    rewards: { coins: 0, taskTokens: 0, purpleGift: 0, error: null, breakdown: { tokensReceived: 0 } },
    action: {
        totalProfit: (quantity - currentProgress) * 10,
        breakdown: { quantity: quantity - currentProgress, perAction: 10, materialCost: 0 },
        details: {
            actionsPerHour: 1200,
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

describe('a skilling task progressing in place', () => {
    beforeEach(() => {
        settings.add('taskProfitCalculator');
        settings.add('taskMaterialsIndicator');
    });

    test('the profit and time left follow the progress', async () => {
        const card = mountCard();
        taskProfitDisplay.updateTaskProfits();
        await flush();
        expect(card.querySelector('.mwi-task-profit').dataset.completionSeconds).toBe('300');

        setProgress(card, 60);
        taskProfitDisplay.updateTaskProfits();
        await flush();

        expect(card.querySelectorAll('.mwi-task-profit')).toHaveLength(1);
        expect(card.querySelector('.mwi-task-profit').dataset.completionSeconds).toBe('120');
        expect(card.textContent).toContain('💰 400');
    });

    test('what the player had expanded stays expanded', async () => {
        const card = mountCard();
        taskProfitDisplay.updateTaskProfits();
        await flush();
        card.querySelector('.mwi-task-profit > div').click();
        card.querySelector('.mwi-expandable-header[data-section="production"]').click();
        materials(card).click();

        setProgress(card, 60);
        taskProfitDisplay.updateTaskProfits();
        await flush();

        expect(card.querySelector('.mwi-task-profit-breakdown').style.display).toBe('block');
        expect(card.querySelector('.mwi-expandable-section[data-section="production"]').style.display).toBe('block');
        expect(card.querySelector('[data-materials-detail]').style.display).toBe('block');
        expect(card.querySelector('.mwi-task-profit > div').textContent).toContain('▾');
    });

    test('a finished action that moved the task redraws the card, at a pace faster than the wait too', async () => {
        const card = mountCard();
        taskProfitDisplay.updateTaskProfits();
        await flush();
        taskProfitDisplay.registerWebSocketListeners();
        const finished = (endCharacterQuests) =>
            webSocketHook.processMessage(JSON.stringify(buildActionCompleted({ endCharacterQuests })));

        vi.useFakeTimers();
        try {
            for (let done = 1; done <= 4; done++) {
                setProgress(card, done);
                finished([{ id: 1, currentCount: done }]);
                await vi.advanceTimersByTimeAsync(100);
            }
            expect(card.querySelector('.mwi-task-profit').dataset.completionSeconds).toBe('291');
            await vi.advanceTimersByTimeAsync(300);
            expect(card.querySelector('.mwi-task-profit').dataset.completionSeconds).toBe('288');

            calculateTaskProfit.mockClear();
            setProgress(card, 5);
            finished([]);
            await vi.advanceTimersByTimeAsync(300);
            expect(calculateTaskProfit).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    test('nothing is recalculated when the progress has not moved', async () => {
        mountCard();
        taskProfitDisplay.updateTaskProfits();
        await flush();
        taskProfitDisplay.updateTaskProfits();
        await flush();

        expect(calculateTaskProfit).toHaveBeenCalledTimes(1);
    });
});

describe('the materials list', () => {
    test('opening it shows the bag as it is now', async () => {
        settings.add('taskMaterialsIndicator');
        const card = mountCard();
        taskProfitDisplay.updateTaskProfits();
        await flush();

        // Bought while the list was closed
        bag = 180;
        materials(card).click();

        expect(card.querySelector('[data-materials-detail]').textContent).toBe('Cheese: 180 / 200');
    });
});
