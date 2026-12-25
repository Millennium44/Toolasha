/** @vitest-environment happy-dom */

/**
 * Tiles in hidden skill tabs are not drawn until their tab is shown, and the best marks still count them.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ profit: {}, exp: {} }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        onSettingChange: () => {},
        offSettingChange: () => {},
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getActionDetails: (hrid) => ({ name: hrid, type: '/action_types/foraging' }), on() {}, off() {} },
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
    calculateGatheringProfit: async (hrid) => ({ profitPerHour: state.profit[hrid], hasMissingPrices: false }),
}));
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateExpPerHour: (hrid) => ({ expPerHour: state.exp[hrid] }),
}));
vi.mock('./tile-scrolls.js', () => ({
    onTileScrollsChanged: () => () => {},
    paintTileScrollMark: () => {},
    runWithTileScrolls: (_type, fn) => ({ result: fn(), simulated: [] }),
    runWithoutScrolls: (_type, fn) => fn(),
    tileScrollMarker: () => '',
}));

const stats = (await import('./gathering-stats.js')).default;

const HIDDEN = 'TabPanel_hidden__26UM3';

/**
 * Tabs of tiles as the skill page mounts them: every tab's tiles exist, all but one tab hidden.
 * @param {Array<number>} sizes - Tiles per tab; the first tab is the visible one
 * @param {{hide?: boolean}} [options] - `hide: false` leaves every tab shown, for the control
 */
function mount(sizes, { hide = true } = {}) {
    document.body.innerHTML = '';
    stats.actionElements.clear();
    let n = 0;
    return sizes.map((size, tabIndex) => {
        const tab = document.createElement('div');
        tab.className = `TabPanel_tabPanel__tXMJF${hide && tabIndex ? ` ${HIDDEN}` : ''}`;
        document.body.append(tab);
        for (let i = 0; i < size; i++, n++) {
            const panel = document.createElement('div');
            const displayElement = document.createElement('div');
            panel.append(displayElement);
            tab.append(panel);
            stats.actionElements.set(panel, { actionHrid: `/actions/foraging/a${n}`, displayElement });
        }
        return tab;
    });
}

const tileHtml = () => [...stats.actionElements.values()].map((d) => d.displayElement.innerHTML);
const settle = async () => {
    await stats.updateAllStats();
    stats.addBestActionIndicators();
};
/** Show one tab and hide the rest, then let the class observer run */
const show = async (tabs, index) => {
    tabs.forEach((tab, i) => tab.classList.toggle(HIDDEN, i !== index));
    await Promise.resolve();
};

describe('gathering stats in hidden tabs', () => {
    let fits;

    beforeEach(() => {
        state.profit = {};
        state.exp = {};
        for (let i = 0; i < 34; i++) {
            state.profit[`/actions/foraging/a${i}`] = 1000 + i;
            state.exp[`/actions/foraging/a${i}`] = 500 - i;
        }
        fits = vi.spyOn(stats, 'fitLineFontSizes').mockImplementation(() => {});
    });

    afterEach(() => {
        stats.disable();
        vi.restoreAllMocks();
    });

    test('draws only the visible tiles, and marks none of them for a best that sits in a hidden tab', async () => {
        mount([5, 29]);
        await settle();

        const drawn = tileHtml().filter(Boolean);
        expect(drawn).toHaveLength(5);
        // The best profit (a33) is hidden and the best exp (a0) is visible
        expect(document.body.textContent).not.toContain('💰');
        expect(tileHtml()[0]).toContain('🧠');
        // 5 renders + 5 refits after the marks. Every one of the 34 tiles was drawn and refitted before (68)
        expect(fits.mock.calls.length).toBe(10);
    });

    test('a tab shown is drawn before the next task, exactly as if it had never been hidden', async () => {
        mount([5, 29], { hide: false });
        await settle();
        const control = tileHtml();

        const tabs = mount([5, 29]);
        await settle();
        await show(tabs, 1);

        expect(tileHtml().slice(5)).toEqual(control.slice(5));
        expect(tileHtml()[33]).toContain('💰');
    });

    test('a best that moves while a tab is hidden is right when the tab comes back', async () => {
        const tabs = mount([5, 29]);
        await settle();
        await show(tabs, 1);
        await settle();

        // Away from tab 0, whose tiles were drawn once, while the best profit moves onto one of them
        state.profit['/actions/foraging/a2'] = 90000;
        await settle();
        expect(tileHtml()[2]).not.toContain('💰');
        expect(document.body.textContent).not.toContain('90K');

        await show(tabs, 0);
        expect(tileHtml()[2]).toContain('💰');
        expect(tileHtml()[2]).toContain('90');
    });

    test('a tile whose first figures are not in yet is left for that update to draw', async () => {
        const tabs = mount([1, 1]);
        const [, pending] = [...stats.actionElements.keys()];
        stats.deferWhileHidden(pending, stats.actionElements.get(pending));
        await show(tabs, 1);
        expect(tileHtml()[1]).toBe('');
    });

    test('stopping drops the watch on the hidden tabs', async () => {
        const tabs = mount([1, 1]);
        await settle();
        const draw = vi.spyOn(stats, 'drawRevealedTiles');
        stats.disable();
        await show(tabs, 1);
        expect(draw).not.toHaveBeenCalled();
    });
});
