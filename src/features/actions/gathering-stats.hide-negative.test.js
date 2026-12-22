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
vi.mock('./gathering-profit.js', () => ({
    calculateGatheringProfit: async () => ({ profitPerHour: -500, hasMissingPrices: false }),
}));
vi.mock('../../utils/experience-calculator.js', () => ({ calculateExpPerHour: () => ({ expPerHour: 100 }) }));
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

    test('stays off when none of the three settings is on', async () => {
        state.settings = {};
        await stats.initialize();
        expect(stats.isInitialized).toBe(false);
    });
});
