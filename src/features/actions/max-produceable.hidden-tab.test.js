/** @vitest-environment happy-dom */

/**
 * The best marks on production tiles when some of the tiles are hidden, and tiles in hidden skill tabs, which
 * are not drawn until their tab is shown.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ profit: {}, exp: {}, count: {}, filtered: new Set(), hideNegative: false }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'actionPanel_hideNegativeProfit' ? state.hideNegative : true),
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
        COLOR_WARNING: '#ff0',
        SCRIPT_COLOR_ALERT: '#fa0',
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: (hrid) => ({ name: hrid, type: '/action_types/crafting' }),
        getInitClientData: () => ({ itemDetailMap: {} }),
        getInventory: () => [],
        on() {},
        off() {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { isLoaded: () => true, on() {}, off() {} } }));
vi.mock('./action-panel-sort.js', () => ({
    default: {
        initialize: async () => {},
        updateProfit: () => {},
        updateExpPerHour: () => {},
        updateMaxProduceable: () => {},
        isPinned: () => false,
        triggerSort: () => {},
        unregisterPanel: () => {},
        clearAllPanels: () => {},
    },
}));
vi.mock('./action-filter.js', () => ({
    default: { isFilterHidden: (panel) => state.filtered.has(panel.dataset.hrid) },
}));
vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('./production-profit.js', () => ({
    calculateProductionProfit: async (hrid) => ({ profitPerHour: state.profit[hrid], hasMissingPrices: false }),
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

const maxProduceable = (await import('./max-produceable.js')).default;

const HIDDEN = 'TabPanel_hidden__26UM3';
const hrid = (n) => `/actions/crafting/a${n}`;

/**
 * Tabs of tiles as the skill page mounts them: every tab's tiles exist, all but one tab hidden.
 * @param {Array<number>} sizes - Tiles per tab; the first tab is the visible one
 * @param {{hide?: boolean}} [options] - `hide: false` leaves every tab shown, for the control
 */
function mount(sizes, { hide = true } = {}) {
    document.body.innerHTML = '';
    maxProduceable.actionElements.clear();
    let n = 0;
    return sizes.map((size, tabIndex) => {
        const tab = document.createElement('div');
        tab.className = `TabPanel_tabPanel__tXMJF${hide && tabIndex ? ` ${HIDDEN}` : ''}`;
        document.body.append(tab);
        for (let i = 0; i < size; i++, n++) {
            const panel = document.createElement('div');
            const displayElement = document.createElement('div');
            panel.dataset.hrid = hrid(n);
            panel.append(displayElement);
            tab.append(panel);
            maxProduceable.actionElements.set(panel, { actionHrid: hrid(n), displayElement });
        }
        return tab;
    });
}

/** Show one tab and hide the rest, then let the class observer run */
const show = async (tabs, index) => {
    tabs.forEach((tab, i) => tab.classList.toggle(HIDDEN, i !== index));
    await Promise.resolve();
};
const tiles = () => [...maxProduceable.actionElements.values()];
const tileHtml = () => tiles().map((d) => d.displayElement.innerHTML);

let fits;

beforeEach(() => {
    state.profit = {};
    state.exp = {};
    state.count = {};
    state.filtered = new Set();
    state.hideNegative = false;
    for (let i = 0; i < 34; i++) {
        state.profit[hrid(i)] = 1000 + i;
        state.exp[hrid(i)] = 500 - i;
        state.count[hrid(i)] = i;
    }
    fits = vi.spyOn(maxProduceable, 'fitLineFontSizes').mockImplementation(() => {});
    vi.spyOn(maxProduceable, 'calculateMaxProduceable').mockImplementation((action) => state.count[action]);
});

afterEach(() => {
    maxProduceable.disable();
    vi.restoreAllMocks();
});

describe('best marks with hidden tiles', () => {
    test('a losing tile hidden before it was ever drawn does not take the best-overall mark away', async () => {
        state.hideNegative = true;
        state.profit[hrid(0)] = -500;
        mount([3]);
        await maxProduceable.updateAllCounts();

        expect(tiles()[1].displayElement.textContent).toContain('🏆');
        expect(tiles()[1].displayElement.textContent).toContain('🧠');
        expect(tiles()[2].displayElement.textContent).toContain('💰');
        expect(document.body.textContent).not.toContain('NaN');
    });

    test('nor does one the text filter hid, and it counts like a tile filtered after it was drawn', async () => {
        state.filtered.add(hrid(0));
        state.exp[hrid(0)] = 1;
        mount([3]);
        await maxProduceable.updateAllCounts();

        expect(tiles()[1].displayElement.textContent).toContain('🏆');
    });
});

describe('tiles in hidden skill tabs', () => {
    test('draws only the visible tiles, and marks none of them for a best that sits in a hidden tab', async () => {
        mount([5, 29]);
        await maxProduceable.updateAllCounts();

        expect(tileHtml().filter(Boolean)).toHaveLength(5);
        // The best profit (a33) is hidden and the best exp (a0) is visible
        expect(document.body.textContent).not.toContain('💰');
        expect(tileHtml()[0]).toContain('🧠');
        // 5 renders + 5 refits after the marks; with every tile drawn it was 68
        expect(fits.mock.calls.length).toBe(10);
        expect(tiles()[33].profitPerHour).toBe(1033);
    });

    test('a tab shown is drawn before the next task, exactly as if it had never been hidden', async () => {
        mount([5, 29], { hide: false });
        await maxProduceable.updateAllCounts();
        const control = tileHtml();

        const tabs = mount([5, 29]);
        await maxProduceable.updateAllCounts();
        await show(tabs, 1);

        expect(tileHtml().slice(5)).toEqual(control.slice(5));
        expect(tileHtml()[33]).toContain('💰');
    });

    test('counts and a best that move while a tab is hidden are right when the tab comes back', async () => {
        const tabs = mount([5, 29]);
        await maxProduceable.updateAllCounts();
        await show(tabs, 1);

        state.profit[hrid(2)] = 90000;
        state.count[hrid(2)] = 777;
        await maxProduceable.updateAllCounts();
        expect(tileHtml()[2]).not.toContain('777');

        await show(tabs, 0);
        expect(tileHtml()[2]).toContain('Can produce: 777');
        expect(tileHtml()[2]).toContain('💰');
    });

    test('a tile whose first figures are not in yet is left for that update to draw', async () => {
        const tabs = mount([1, 1]);
        const [, pending] = [...maxProduceable.actionElements.keys()];
        maxProduceable.deferWhileHidden(pending, maxProduceable.actionElements.get(pending));
        await show(tabs, 1);
        expect(tileHtml()[1]).toBe('');
    });

    test('a hidden tile whose count became unavailable stays blank when the tab is shown', async () => {
        const tabs = mount([1, 1]);
        await maxProduceable.updateAllCounts();
        state.count[hrid(1)] = null;
        await maxProduceable.updateAllCounts();
        await show(tabs, 1);
        expect(tiles()[1].displayElement.style.display).toBe('none');
    });

    test('a hidden tile that lost its profit stays hidden when the tab is shown', async () => {
        state.hideNegative = true;
        const tabs = mount([1, 1]);
        await maxProduceable.updateAllCounts();
        state.profit[hrid(1)] = -5;
        await maxProduceable.updateAllCounts();
        await show(tabs, 1);
        const panel = [...maxProduceable.actionElements.keys()][1];
        expect(panel.style.display).toBe('none');
    });

    test('no layout sync is queued for a hidden tile', async () => {
        const sync = vi.spyOn(maxProduceable, 'scheduleStatsLayoutSync').mockImplementation(() => {});
        mount([2, 3]);
        await maxProduceable.updateAllCounts();
        expect(sync).toHaveBeenCalledTimes(2);
    });

    test('stopping drops the watch on the hidden tabs', async () => {
        const tabs = mount([1, 1]);
        await maxProduceable.updateAllCounts();
        const draw = vi.spyOn(maxProduceable, 'drawRevealedTiles');
        maxProduceable.disable();
        await show(tabs, 1);
        expect(draw).not.toHaveBeenCalled();
    });
});

describe('redrawing a tile that already shows its lines', () => {
    test('changed figures are written without hiding the tile until the next frame', async () => {
        mount([2]);
        await maxProduceable.updateAllCounts();
        const { displayElement } = tiles()[0];
        expect(displayElement.style.visibility).toBe('hidden');
        displayElement.style.visibility = '';

        state.profit[hrid(0)] = 5000;
        await maxProduceable.updateAllCounts();

        expect(displayElement.textContent).toContain('5.0K');
        expect(displayElement.style.visibility).toBe('');
    });
});

describe('a bulk update of tiles already showing lines', () => {
    test('a losing tile never shows its own XP on the Eff. line while the pass is still running', async () => {
        state.profit[hrid(0)] = -500;
        mount([3]);
        await maxProduceable.updateAllCounts();
        const loser = tiles()[0].displayElement;
        const line = () => loser.querySelector('[data-stat="overall"]').textContent;
        const before = line();

        state.profit[hrid(0)] = -50_000;
        const seen = [];
        const original = maxProduceable.updateCount.bind(maxProduceable);
        vi.spyOn(maxProduceable, 'updateCount').mockImplementation(async (...args) => {
            await original(...args);
            seen.push(line());
        });
        await maxProduceable.updateAllCounts();

        expect(seen).toEqual([before, before, before]);
        expect(line()).not.toBe(before);
        expect(line()).not.toContain('Eff. XP/hr: 500');
    });
});
