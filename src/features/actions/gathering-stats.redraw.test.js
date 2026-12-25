/** @vitest-environment happy-dom */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ settings: {}, profit: 500 }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => Boolean(state.settings[key]),
        onSettingChange: () => {},
        offSettingChange: () => {},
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
        triggerSort: () => {},
        unregisterPanel: () => {},
    },
}));
vi.mock('./action-filter.js', () => ({ default: { isFilterHidden: () => false } }));
vi.mock('./gathering-profit.js', () => ({
    calculateGatheringProfit: async () => ({ profitPerHour: state.profit, hasMissingPrices: false }),
}));
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateExpPerHour: () => ({ expPerHour: 100 }),
}));
vi.mock('../../utils/action-panel-helper.js', () => ({ onActionTile: () => () => {}, resolveActionTile: () => null }));

const stats = (await import('./gathering-stats.js')).default;

let display;

describe('redrawing a gathering tile that already shows its lines', () => {
    const profit = () => display.querySelector('[data-stat="profit"]');

    beforeEach(async () => {
        state.settings = {
            actionPanel_showProfitPerHour_gathering: true,
            actionPanel_showExpPerHour_gathering: true,
        };
        state.profit = 500;
        // No frame runs, so anything a redraw hides or strips stays that way for the test to see
        vi.stubGlobal('requestAnimationFrame', () => 1);
        const panel = document.createElement('div');
        display = document.createElement('div');
        panel.append(display);
        document.body.append(panel);
        stats.actionElements.set(panel, { actionHrid: '/actions/foraging/egg', displayElement: display });
        await stats.updateAllStats();
        stats.addBestActionIndicators();
        display.style.visibility = '';
    });
    afterEach(async () => {
        await stats.disable();
        stats.actionElements.clear();
        document.body.innerHTML = '';
        vi.unstubAllGlobals();
    });

    test('unchanged figures keep the same elements, shown and marked', async () => {
        const line = profit();

        await stats.updateAllStats();

        expect(profit()).toBe(line);
        expect(display.style.visibility).toBe('');
        expect(line.textContent).toContain('\u{1F4B0}');
    });

    test('changed figures are written with their marks in the same step, without hiding the tile', async () => {
        state.profit = 900;

        await stats.updateAllStats();

        expect(profit().textContent).toContain('900');
        expect(profit().textContent).toContain('\u{1F4B0}');
        expect(display.style.visibility).toBe('');
    });

    test('a tile still waiting for its figures does not take the best mark from the others', () => {
        const panel = document.createElement('div');
        const waiting = document.createElement('div');
        panel.append(waiting);
        document.body.prepend(panel);
        const rest = [...stats.actionElements.entries()];
        const first = [panel, { actionHrid: '/actions/foraging/apple', displayElement: waiting }];
        stats.actionElements = new Map([first, ...rest]);

        stats.addBestActionIndicators();

        expect(profit().textContent).toContain('\u{1F4B0}');
    });

    test('a tile with no width yet is shown while its fit is retried', () => {
        display.style.visibility = 'hidden';

        stats.fitLineFontSizesNow(display.parentElement, display, 4);

        expect(display.style.visibility).toBe('');
    });
});
