/** @vitest-environment happy-dom */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ settings: {}, registered: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => Boolean(state.settings[key]),
        onSettingChange: (key) => state.registered.push(key),
        offSettingChange: (key) => state.registered.splice(state.registered.indexOf(key), 1),
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: () => ({ name: 'x', type: '/action_types/foraging' }),
        setScrollSimulation: () => {},
        clearScrollSimulation: () => {},
        isBuffBeingSimulated: () => false,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('./action-panel-sort.js', () => ({
    default: {
        initialize: async () => {},
        updateProfit: () => {},
        updateExpPerHour: () => {},
        isPinned: () => false,
    },
}));
vi.mock('./action-filter.js', () => ({ default: { isFilterHidden: () => false } }));
const market = vi.hoisted(() => ({ listeners: [] }));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        on: (cb) => market.listeners.push(cb),
        off: (cb) => market.listeners.splice(market.listeners.indexOf(cb), 1),
    },
}));
vi.mock('./gathering-profit.js', () => ({
    calculateGatheringProfit: async () => ({ profitPerHour: -500, hasMissingPrices: false }),
}));
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateExpPerHour: () => ({ expPerHour: 100 }),
}));
vi.mock('../../utils/action-panel-helper.js', () => ({ onActionTile: () => () => {}, resolveActionTile: () => null }));

const stats = (await import('./gathering-stats.js')).default;

describe('gathering stats with only hide negative profit on', () => {
    beforeEach(() => {
        state.settings = { actionPanel_hideNegativeProfit: true };
        state.registered = [];
    });
    afterEach(async () => {
        await stats.disable();
    });

    test('starts with both per-hour lines off, hides the negative tile without drawing a line, restores it on stop', async () => {
        await stats.initialize();
        expect(stats.isInitialized).toBe(true);

        const panel = document.createElement('div');
        const display = document.createElement('div');
        document.body.append(panel);
        stats.actionElements.set(panel, { actionHrid: '/actions/foraging/apple', displayElement: display });
        vi.spyOn(stats, 'fitLineFontSizes').mockImplementation(() => {});

        await stats.updateStats(panel);
        expect(panel.style.display).toBe('none');
        expect(panel.dataset.mwiProfitHidden).toBe('true');
        expect(display.textContent).toBe('');

        await stats.disable();
        expect(panel.style.display).toBe('');
        expect(state.registered).not.toContain('actionPanel_hideNegativeProfit');
    });

    test('redraws when market prices move, and not after it stops', async () => {
        await stats.initialize();
        const redraw = vi.spyOn(stats, 'updateAllStats').mockImplementation(async () => {});
        vi.useFakeTimers();
        try {
            expect(market.listeners).toHaveLength(1);
            market.listeners[0]({ full: false, keys: new Set() });
            vi.advanceTimersByTime(300);
            expect(redraw).not.toHaveBeenCalled();
            market.listeners[0]({ full: false, keys: new Set(['/items/apple:0']) });
            market.listeners[0]({ full: true, keys: new Set() });
            vi.advanceTimersByTime(300);
            expect(redraw).toHaveBeenCalledTimes(1);
            stats.disable();
            expect(market.listeners).toHaveLength(0);
        } finally {
            vi.useRealTimers();
            redraw.mockRestore();
        }
    });

    test('stays off when none of the three settings is on', async () => {
        state.settings = {};
        await stats.initialize();
        expect(stats.isInitialized).toBe(false);
    });
});
