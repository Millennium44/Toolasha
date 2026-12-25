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

/** Animation frames queued and never run, as in a hidden tab */
let frames = [];

function addTile(hrid) {
    const panel = document.createElement('div');
    const display = document.createElement('div');
    panel.append(display);
    document.body.append(panel);
    stats.actionElements.set(panel, { actionHrid: hrid, displayElement: display });
    return { panel, display };
}

describe('gathering stats frame work while no frame runs', () => {
    beforeEach(() => {
        state.settings = {
            actionPanel_showProfitPerHour_gathering: true,
            actionPanel_showExpPerHour_gathering: true,
        };
        state.profit = 500;
        frames = [];
        vi.stubGlobal('requestAnimationFrame', (callback) => {
            frames.push(callback);
            return frames.length;
        });
    });
    afterEach(async () => {
        await stats.disable();
        stats.actionElements.clear();
        document.body.innerHTML = '';
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    test('repeated inventory updates queue at most one fit and one layout sync per tile', async () => {
        addTile('/actions/foraging/apple');
        addTile('/actions/foraging/egg');
        addTile('/actions/foraging/apple');

        // Five items_updated passes with no frame in between (a background tab)
        for (let i = 0; i < 5; i += 1) {
            await stats.updateAllStats();
            stats.addBestActionIndicators();
        }

        // One fit and one layout sync per tile, however many updates came in
        expect(frames.length).toBeLessThanOrEqual(6);

        // Once frames run again each tile is fitted, and a later update queues again
        const queued = frames;
        frames = [];
        for (const frame of queued) frame();
        frames = [];
        await stats.updateAllStats();
        expect(frames.length).toBeGreaterThan(0);
        expect(frames.length).toBeLessThanOrEqual(6);
    });

    test('a tile hidden for negative profit is revealed without zero-width retries', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { panel, display } = addTile('/actions/foraging/apple');
        panel.style.display = 'none';
        const data = stats.actionElements.get(panel);
        Object.assign(data, { profitPerHour: -5, expPerHour: 100, hasMissingPrices: false });

        stats.renderIndicators(panel, data);
        expect(display.style.visibility).toBe('hidden');

        // Run every frame and every retry the fit asks for
        let ran = 0;
        for (let round = 0; round < 6; round += 1) {
            const queued = frames;
            frames = [];
            for (const frame of queued) frame();
            ran += queued.length;
            vi.advanceTimersByTime(100);
        }

        // One frame: no retry waiting for a width a hidden tile never gets
        expect(ran).toBe(1);
        expect(display.style.visibility).toBe('');
        expect(vi.getTimerCount()).toBe(0);
    });
});
