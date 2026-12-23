/** @vitest-environment happy-dom */

/**
 * The best marks on production tiles when some of the tiles are hidden.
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
