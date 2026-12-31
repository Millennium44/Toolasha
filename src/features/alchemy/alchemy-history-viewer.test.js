/**
 * The Alchemy History window: one tab in the alchemy panel and one modal with a
 * switcher between transmute, coinify and decompose, each pane drawn by its own
 * viewer. A type whose history setting is off is absent; the type last picked
 * is remembered.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { formatKMB } from '../../utils/formatters.js';
import { mergeSessionCopies } from './alchemy-session-store.js';

const INPUT_HRID = '/items/gem';
const OUTPUT_HRID = '/items/dust';
const PRIME_HRID = '/items/prime_catalyst';

const mocks = vi.hoisted(() => ({
    store: new Map(),
    settings: {},
    sessions: { transmute: [], coinify: [], decompose: [] },
    loaders: {},
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => {
            const k = `${store}:${key}`;
            return mocks.store.has(k) ? mocks.store.get(k) : fallback;
        },
        tryGet: async (key, store) => {
            const k = `${store}:${key}`;
            return mocks.store.has(k) ? { found: true, value: mocks.store.get(k) } : { found: false, value: null };
        },
        set: async (key, value, store) => {
            mocks.store.set(`${store}:${key}`, value);
            return true;
        },
    },
}));

/**
 * @param {string} type
 * @returns {Promise<Array<Object>>}
 */
function loadSessions(type) {
    if (mocks.loaders[type]) return mocks.loaders[type]();
    return Promise.resolve(mocks.sessions[type]);
}

vi.mock('./transmute-history-tracker.js', () => ({
    transmuteHistoryTracker: { loadSessions: () => loadSessions('transmute') },
}));
vi.mock('./coinify-history-tracker.js', () => ({
    coinifyHistoryTracker: { loadSessions: () => loadSessions('coinify') },
}));
vi.mock('./decompose-history-tracker.js', () => ({
    decomposeHistoryTracker: { loadSessions: () => loadSessions('decompose') },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key] !== false,
        getSettingValue: (_key, fallback) => fallback,
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
    },
}));

vi.mock('../../utils/market-data.js', () => {
    const prices = { [INPUT_HRID]: 500, [OUTPUT_HRID]: 1000, [PRIME_HRID]: 300 };
    return {
        onProfitPriceInputsChange: () => {},
        getItemPrice: (hrid) => prices[hrid] ?? null,
        getItemPriceInfo: (hrid) => {
            const price = prices[hrid] ?? null;
            return { price, source: price === null ? null : 'book', estimated: false };
        },
        getItemPrices: () => null,
        getPricingMode: () => 'ask',
    };
});

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        getItemDetails: (hrid) => ({
            name: hrid.split('/').pop(),
            itemLevel: 10,
            sellPrice: 1000,
            alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: '/items/dust', count: 1 }] },
        }),
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getSkills: () => [],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
    },
}));

const { transmuteHistoryViewer } = await import('./transmute-history-viewer.js');
const { coinifyHistoryViewer } = await import('./coinify-history-viewer.js');
const { decomposeHistoryViewer } = await import('./decompose-history-viewer.js');
const { alchemyHistoryViewer, LAST_TYPE_STORAGE_KEY } = await import('./alchemy-history-viewer.js');

const VIEWERS = {
    transmute: transmuteHistoryViewer,
    coinify: coinifyHistoryViewer,
    decompose: decomposeHistoryViewer,
};

const SETTING_KEYS = {
    transmute: 'alchemy_transmuteHistory',
    coinify: 'alchemy_coinifyHistory',
    decompose: 'alchemy_decomposeHistory',
};

/**
 * @param {Object} overrides
 * @returns {Object} A session every type's viewer can read
 */
function session(overrides = {}) {
    return {
        id: 's1',
        startTime: Date.UTC(2026, 8, 20),
        trackerVersion: 2,
        inputItemHrid: INPUT_HRID,
        enhancementLevel: 0,
        bulkMultiplier: 1,
        totalAttempts: 10,
        totalSuccesses: 8,
        totalCoinsEarned: 8000,
        results: { [OUTPUT_HRID]: { count: 8, totalValue: 8000, priceEach: 1000 } },
        catalystsUsed: { [PRIME_HRID]: 8 },
        catalystOfDecompositionUsed: 0,
        catalystOfCoinificationUsed: 0,
        primeCatalystUsed: 8,
        ...overrides,
    };
}

/** Build the game's alchemy tab bar. @returns {HTMLElement} */
function buildAlchemyTablist() {
    const tablist = document.createElement('div');
    tablist.setAttribute('role', 'tablist');
    for (const label of ['Coinify', 'Decompose', 'Transmute', 'Unrefine', 'Current Action']) {
        const tab = document.createElement('button');
        tab.setAttribute('role', 'tab');
        tab.textContent = label;
        tablist.appendChild(tab);
    }
    // The real client keeps the strip inside the panel's tab container
    const container = document.createElement('div');
    container.className = 'AlchemyPanel_tabsComponentContainer__x1';
    container.appendChild(tablist);
    document.body.appendChild(container);
    return tablist;
}

function initializeAll() {
    for (const viewer of Object.values(VIEWERS)) viewer.initialize();
}

function disableAll() {
    for (const viewer of Object.values(VIEWERS)) viewer.disable();
}

/** @returns {HTMLElement|null} */
function historyTab() {
    return document.querySelector('[data-mwi-alchemy-history-tab="true"]');
}

/** @returns {Array<string>} The switcher's button labels */
function switcherLabels() {
    const switcher = alchemyHistoryViewer.modal.querySelector('.mwi-alchemy-history-switcher');
    if (switcher.style.display === 'none') return [];
    return Array.from(switcher.querySelectorAll('button')).map((btn) => btn.textContent);
}

/** @returns {Array<string>} Types whose pane is on screen */
function visiblePanes() {
    const host = alchemyHistoryViewer.modal.querySelector('.mwi-alchemy-history-panes');
    return Array.from(host.children)
        .filter((pane) => pane.style.display !== 'none')
        .map((pane) => pane.dataset.mwiAlchemyHistoryType);
}

/** @returns {string} */
function title() {
    return alchemyHistoryViewer.modal.querySelector('.mwi-alchemy-history-title').textContent;
}

/**
 * Click a switcher button and wait for its type to draw.
 * @param {string} type
 */
async function pick(type) {
    const btn = alchemyHistoryViewer.modal.querySelector(`[data-mwi-alchemy-history-switch="${type}"]`);
    btn.click();
    await vi.waitFor(() => expect(alchemyHistoryViewer.activeType).toBe(type));
}

let tablist;
let errorSpy;

beforeEach(() => {
    mocks.store.clear();
    mocks.settings = {};
    mocks.loaders = {};
    mocks.sessions = {
        transmute: [session({ id: 't1' })],
        coinify: [session({ id: 'c1' })],
        decompose: [session({ id: 'd1' })],
    };
    tablist = buildAlchemyTablist();
    errorSpy = vi.spyOn(console, 'error');
});

afterEach(() => {
    disableAll();
    tablist.remove();
    document.body.innerHTML = '';
    errorSpy.mockRestore();
});

describe('Alchemy History tab', () => {
    test('one tab replaces the three per-type tabs', () => {
        initializeAll();

        expect(document.querySelectorAll('[data-mwi-alchemy-history-tab="true"]')).toHaveLength(1);
        expect(historyTab().textContent).toBe('Alchemy History');
        for (const old of ['transmute', 'coinify', 'decompose']) {
            expect(document.querySelector(`[data-mwi-${old}-history-tab]`)).toBeNull();
        }
        const labels = Array.from(tablist.children).map((tab) => tab.textContent);
        expect(labels.filter((label) => label.includes('History'))).toEqual(['Alchemy History']);
    });

    test('the tab stays while any type is on and goes with the last one', () => {
        initializeAll();
        transmuteHistoryViewer.disable();
        coinifyHistoryViewer.disable();
        expect(historyTab()).not.toBeNull();

        decomposeHistoryViewer.disable();
        expect(historyTab()).toBeNull();
        expect(alchemyHistoryViewer.modal).toBeNull();
        expect(alchemyHistoryViewer.tabWatcher).toBeNull();
    });

    test("the game's tablist gets its own styles back when the last type goes", () => {
        tablist.style.overflowX = 'hidden';
        initializeAll();
        expect(tablist.style.overflowX).toBe('auto');
        expect(tablist.style.flexWrap).toBe('nowrap');

        disableAll();
        expect(tablist.style.overflowX).toBe('hidden');
        expect(tablist.style.flexWrap).toBe('');
    });

    test('a translated client still gets the tab, found through the panel strip', () => {
        tablist.remove();
        document.body.innerHTML = '';
        // Another tablist comes first on the page, and the alchemy labels are Chinese
        const other = document.createElement('div');
        other.setAttribute('role', 'tablist');
        other.innerHTML = '<button role="tab">Other</button>';
        const container = document.createElement('div');
        container.className = 'AlchemyPanel_tabsComponentContainer__x1';
        const strip = document.createElement('div');
        strip.setAttribute('role', 'tablist');
        for (const label of ['点金', '分解', '转化', '精炼还原', '当前行动']) {
            const tab = document.createElement('button');
            tab.setAttribute('role', 'tab');
            tab.textContent = label;
            strip.appendChild(tab);
        }
        container.appendChild(strip);
        document.body.append(other, container);
        tablist = container;

        initializeAll();

        expect(strip.querySelector('[data-mwi-alchemy-history-tab="true"]')).not.toBeNull();
        expect(other.querySelector('[data-mwi-alchemy-history-tab="true"]')).toBeNull();
    });

    test('no tab when every type is off', () => {
        mocks.settings = {
            alchemy_transmuteHistory: false,
            alchemy_coinifyHistory: false,
            alchemy_decomposeHistory: false,
        };
        initializeAll();

        expect(historyTab()).toBeNull();
    });

    test('clicking the tab opens the window', async () => {
        initializeAll();
        historyTab().click();

        await vi.waitFor(() => expect(alchemyHistoryViewer.activeType).toBe('all'));
        expect(alchemyHistoryViewer.isOpen()).toBe(true);
        expect(title()).toBe('Alchemy History');
    });
});

describe('Alchemy History switcher', () => {
    test.each(['transmute', 'coinify', 'decompose'])('the %s pane draws its sessions', async (type) => {
        initializeAll();
        await alchemyHistoryViewer.openModal();
        if (alchemyHistoryViewer.activeType !== type) await pick(type);

        expect(visiblePanes()).toEqual([type]);
        expect(title()).toBe(`${type[0].toUpperCase()}${type.slice(1)} History`);
        const pane = VIEWERS[type].modal;
        expect(pane.querySelectorAll(`.mwi-${type}-history-table-container tbody tr`)).toHaveLength(1);
        expect(pane.querySelector(`.mwi-${type}-history-totals-container`).textContent).not.toBe('');
        expect(pane.querySelector(`.mwi-${type}-history-controls`).children.length).toBeGreaterThan(0);
        expect(alchemyHistoryViewer.modal.textContent).not.toContain('could not be drawn');
        expect(errorSpy).not.toHaveBeenCalled();
    });

    test('lists every enabled type in order, and marks the one showing', async () => {
        initializeAll();
        await alchemyHistoryViewer.openModal();

        expect(switcherLabels()).toEqual(['All', 'Transmute', 'Coinify', 'Decompose']);
        const pressed = alchemyHistoryViewer.modal.querySelector('[aria-pressed="true"]');
        expect(pressed.dataset.mwiAlchemyHistorySwitch).toBe('all');
    });

    test.each(['transmute', 'coinify', 'decompose'])('a type whose setting is off is absent: %s', async (off) => {
        mocks.settings = { [SETTING_KEYS[off]]: false };
        initializeAll();
        await alchemyHistoryViewer.openModal();

        const expected = ['Transmute', 'Coinify', 'Decompose'].filter((label) => label.toLowerCase() !== off);
        expect(switcherLabels()).toEqual(['All', ...expected]);
        expect(VIEWERS[off].modal).toBeNull();
        expect(alchemyHistoryViewer.modal.querySelector(`.mwi-${off}-history-pane`)).toBeNull();
    });

    test('with only one type on, the switcher is hidden and that type shows', async () => {
        mocks.settings = { alchemy_transmuteHistory: false, alchemy_decomposeHistory: false };
        initializeAll();
        await alchemyHistoryViewer.openModal();

        expect(switcherLabels()).toEqual([]);
        expect(visiblePanes()).toEqual(['coinify']);
        expect(title()).toBe('Coinify History');
    });

    test('remembers the type last picked across a teardown and back', async () => {
        initializeAll();
        await alchemyHistoryViewer.openModal();
        await pick('decompose');
        await vi.waitFor(() => expect(mocks.store.get(`settings:${LAST_TYPE_STORAGE_KEY}`)).toBe('decompose'));

        // Character switch / reload: every viewer goes, then comes back
        disableAll();
        initializeAll();
        await alchemyHistoryViewer.openModal();

        expect(alchemyHistoryViewer.activeType).toBe('decompose');
        expect(visiblePanes()).toEqual(['decompose']);
    });

    test('a remembered type that is now off falls back to the first enabled type', async () => {
        mocks.store.set(`settings:${LAST_TYPE_STORAGE_KEY}`, 'coinify');
        mocks.settings = { alchemy_coinifyHistory: false };
        initializeAll();
        await alchemyHistoryViewer.openModal();

        expect(alchemyHistoryViewer.activeType).toBe('all');
    });

    test('reopening keeps the type that was showing', async () => {
        initializeAll();
        await alchemyHistoryViewer.openModal();
        await pick('coinify');
        alchemyHistoryViewer.closeModal();
        expect(alchemyHistoryViewer.isOpen()).toBe(false);

        await alchemyHistoryViewer.openModal();
        expect(alchemyHistoryViewer.activeType).toBe('coinify');
        expect(visiblePanes()).toEqual(['coinify']);
    });

    test('a slower earlier switch does not take the window back', async () => {
        initializeAll();
        await alchemyHistoryViewer.openModal();

        let releaseCoinify;
        mocks.loaders.coinify = () =>
            new Promise((resolve) => {
                releaseCoinify = () => resolve(mocks.sessions.coinify);
            });
        const slow = alchemyHistoryViewer.showType('coinify');
        await alchemyHistoryViewer.showType('decompose');
        releaseCoinify();
        await slow;

        expect(alchemyHistoryViewer.activeType).toBe('decompose');
        expect(visiblePanes()).toEqual(['decompose']);
    });

    test('clicking back to the shown type while another loads goes back, and only that is remembered', async () => {
        initializeAll();
        await alchemyHistoryViewer.openModal();
        await pick('transmute');
        expect(alchemyHistoryViewer.activeType).toBe('transmute');

        let releaseCoinify;
        mocks.loaders.coinify = () =>
            new Promise((resolve) => {
                releaseCoinify = () => resolve(mocks.sessions.coinify);
            });
        const switchButton = (type) =>
            alchemyHistoryViewer.modal.querySelector(`[data-mwi-alchemy-history-switch="${type}"]`);
        switchButton('coinify').click();
        await Promise.resolve();
        switchButton('transmute').click();
        await vi.waitFor(() => expect(alchemyHistoryViewer.pendingType).toBeNull());
        releaseCoinify();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(alchemyHistoryViewer.activeType).toBe('transmute');
        expect(visiblePanes()).toEqual(['transmute']);
        await vi.waitFor(() => expect(mocks.store.get(`settings:${LAST_TYPE_STORAGE_KEY}`)).toBe('transmute'));
    });

    test('turning off the type showing moves an open window to another type', async () => {
        initializeAll();
        await alchemyHistoryViewer.openModal();
        await pick('transmute');
        expect(alchemyHistoryViewer.activeType).toBe('transmute');

        transmuteHistoryViewer.disable();
        await vi.waitFor(() => expect(alchemyHistoryViewer.activeType).toBe('coinify'));
        expect(switcherLabels()).toEqual(['All', 'Coinify', 'Decompose']);
        expect(visiblePanes()).toEqual(['coinify']);
    });

    test('closing the window closes an open column filter popup', async () => {
        vi.useFakeTimers();
        try {
            initializeAll();
            await alchemyHistoryViewer.openModal();
            const button = document.createElement('button');
            document.body.appendChild(button);
            transmuteHistoryViewer.showFilterPopup('startTime', button);
            vi.advanceTimersByTime(20);
            const popup = transmuteHistoryViewer.activeFilterPopup;
            expect(document.body.contains(popup)).toBe(true);

            alchemyHistoryViewer.closeModal();
            expect(document.body.contains(popup)).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    test('switching type closes the previous type’s filter popup', async () => {
        vi.useFakeTimers();
        try {
            initializeAll();
            await alchemyHistoryViewer.openModal();
            const button = document.createElement('button');
            document.body.appendChild(button);
            transmuteHistoryViewer.showFilterPopup('startTime', button);
            vi.advanceTimersByTime(20);
            const popup = transmuteHistoryViewer.activeFilterPopup;

            await alchemyHistoryViewer.showType('coinify');
            expect(document.body.contains(popup)).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('Alchemy History All tab', () => {
    const pane = () => alchemyHistoryViewer.modal.querySelector('.mwi-all-history-pane');
    const bodyRows = (root, part) => Array.from(root.querySelectorAll(`.mwi-${part} tbody tr`));
    const headers = (table) =>
        Array.from(table.querySelectorAll('thead th')).map((th) => th.textContent.replace(/[⋮▲▼]/g, '').trim());

    /** @returns {Object<string, [string, string]>} A row's cells as text and tooltip, by column header */
    function byHeader(table, row) {
        const names = headers(table);
        return Object.fromEntries(Array.from(row.cells).map((cell, i) => [names[i], [cell.textContent, cell.title]]));
    }

    const HOUR = 3_600_000;
    const start = Date.UTC(2026, 8, 20);

    test.each([
        ['a measured hour', { lastActivityTime: start + HOUR }, ['Profit/h', /\d/]],
        ['a short run', { lastActivityTime: start + 1000 }, ['Profit/h', /\?/]],
        [
            'a saved cost',
            {
                lastActivityTime: start + HOUR,
                costs: { input: { cost: 7777, units: 10, bases: { ask: 10 } }, catalysts: {} },
            },
            ['Profit', /price saved at the time/],
        ],
        [
            'an unpriced output',
            { results: { [OUTPUT_HRID]: { count: 8, totalValue: 0, unpriced: true } } },
            ['Profit', /¶ unpriced/],
        ],
    ])(
        'each cell is the figure of the run own tab, one input item under three types: %s',
        async (_name, run, [biteColumn, bite]) => {
            for (const type of ['transmute', 'coinify', 'decompose']) {
                mocks.sessions[type] = [session({ id: 's1', ...run })];
            }
            initializeAll();
            await alchemyHistoryViewer.openModal();

            const allTable = pane().querySelector('.mwi-all-history-table-container table');
            const allRows = bodyRows(pane(), 'all-history-table-container').map((row) => byHeader(allTable, row));
            const allTotals = pane().querySelector('.mwi-all-history-totals-container table');
            const allTotalRows = bodyRows(pane(), 'all-history-totals-container')
                .filter((row) => !row.classList.contains('mwi-all-total-row'))
                .map((row) => byHeader(allTotals, row));
            expect(allRows).toHaveLength(3);
            expect(allTotalRows).toHaveLength(3);
            // The case is the one its name says, not a plain run that happens to agree
            expect(allRows.find((r) => r.Type[0] === 'Transmute')[biteColumn].join(' ')).toMatch(bite);

            for (const [type, label] of [
                ['transmute', 'Transmute'],
                ['coinify', 'Coinify'],
                ['decompose', 'Decompose'],
            ]) {
                await pick(type);
                const own = VIEWERS[type].modal;
                const table = own.querySelector(`.mwi-${type}-history-table-container table`);
                const ownRow = byHeader(table, table.querySelector('tbody tr'));
                const row = allRows.find((r) => r.Type[0] === label);
                for (const column of ['Session Start', 'Attempts', 'Successes', 'Profit', 'Profit/h', 'Profit/d']) {
                    expect([column, row[column]]).toEqual([column, ownRow[column]]);
                }
                expect(row.Results[0]).toBe(
                    type === 'coinify' ? `${ownRow['Coins Earned'][0]} coins` : ownRow.Results[0]
                );
                const totals = own.querySelector(`.mwi-${type}-history-totals-container table`);
                const ownTotal = byHeader(totals, totals.querySelector('tbody tr'));
                const total = allTotalRows.find((r) => r.Type[0] === label);
                for (const column of ['Sessions', 'Successes', 'Input Cost', 'Net', 'Profit/h', 'Profit/d']) {
                    expect([column, total[column]]).toEqual([column, ownTotal[column]]);
                }
            }
        }
    );

    test('nothing in All can delete, clear, import or back up', async () => {
        initializeAll();
        await alchemyHistoryViewer.openModal();

        const buttons = Array.from(pane().querySelectorAll('button'));
        const labels = buttons.map((b) => b.textContent + b.title);
        expect(labels.filter((label) => /delete|clear|import|backup|✕/i.test(label))).toEqual([]);
        expect(pane().querySelector('input[type="file"]')).toBeNull();
    });

    test('saved costs adopted from a pull reprice a run whose counts and times did not move', async () => {
        const listeners = {};
        VIEWERS.transmute.tracker.onSessionsChanged = (listener) => {
            listeners.transmute = listener;
            return () => delete listeners.transmute;
        };
        const local = session({ id: 't1' });
        mocks.sessions.transmute = [local];
        vi.useFakeTimers();
        initializeAll();
        const opened = alchemyHistoryViewer.openModal();
        await vi.advanceTimersByTimeAsync(300);
        await opened;
        const figures = () =>
            ['.mwi-all-history-table-container', '.mwi-all-history-totals-container'].map(
                (part) => pane().querySelector(part).textContent
            );
        const before = figures();

        const costs = { input: { cost: 7777, units: 10, bases: { ask: 10 } }, catalysts: {} };
        mocks.sessions.transmute = [mergeSessionCopies(local, { ...structuredClone(local), costs })];
        listeners.transmute();
        await vi.advanceTimersByTimeAsync(1100);
        vi.useRealTimers();

        const after = figures();
        expect(after[0]).not.toBe(before[0]);
        expect(after[1]).not.toBe(before[1]);
        delete VIEWERS.transmute.tracker.onSessionsChanged;
    });

    test('the All items line is the three tabs added up, over total hours, under a filter', async () => {
        const run = (id, extra) => session({ id, lastActivityTime: start + HOUR, startTime: start, ...extra });
        mocks.sessions.transmute = [run('t1'), run('other', { inputItemHrid: OUTPUT_HRID })];
        mocks.sessions.coinify = [run('c1', { lastActivityTime: start + 1000, totalCoinsEarned: 5000 })];
        mocks.sessions.decompose = [
            run('d1', { results: { [OUTPUT_HRID]: { count: 8, totalValue: 0, unpriced: true } } }),
        ];
        initializeAll();
        await alchemyHistoryViewer.openModal();
        // The filter leaves out the run of another input item, in All and in the tab alike
        const only = (viewer) => {
            viewer.filters.selectedInputItems = [INPUT_HRID];
            viewer.applyFilters();
            viewer.renderTable();
        };
        only(alchemyHistoryViewer.allViewer);

        const added = { attempts: 0, successes: 0, hours: 0 };
        const tabs = [];
        for (const type of ['transmute', 'coinify', 'decompose']) {
            await pick(type);
            const viewer = VIEWERS[type];
            only(viewer);
            const groups = viewer.computeInputItemTotals();
            const overall = viewer.computeOverallTotals(groups);
            tabs.push(overall);
            added.hours += groups.reduce((total, g) => total + viewer.hoursMap.get(g.inputItemHrid).hours, 0);
        }
        const total = (key) => tabs.reduce((n, overall) => n + overall[key], 0);
        await pick('all');
        const cells = Array.from(pane().querySelector('.mwi-all-total-row').cells).map((c) => c.textContent);

        expect(cells[0]).toBe(`All items${added.hours.toFixed(1)} h recorded`);
        expect(cells.slice(2, 5)).toEqual(['3', String(total('attempts')), String(total('successes'))]);
        expect(cells[5]).toBe(`${formatKMB(total('inputCost'), 1)}≈`);
        expect(cells[6]).toBe(`${formatKMB(total('net'), 1)}¶`);
        expect(cells[7].startsWith(formatKMB(total('net') / added.hours, 1))).toBe(true);
        expect(cells[7]).toContain('¶');
        const line = pane().querySelector('.mwi-all-total-line');
        expect(line.textContent).toContain(`Net ${cells[6]}`);
        // Above the list: the table's own row is a page of sessions further down
        const list = pane().querySelector('.mwi-all-history-table-container');
        expect(line.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    test('the Type and Profit headers sort the whole list', async () => {
        mocks.sessions.coinify = [session({ id: 'c1', totalCoinsEarned: 1_000_000 })];
        initializeAll();
        await alchemyHistoryViewer.openModal();
        const click = (label) =>
            Array.from(pane().querySelectorAll('.mwi-all-history-table-container thead th span'))
                .find((span) => span.textContent.startsWith(label))
                .click();
        const column = (i) => bodyRows(pane(), 'all-history-table-container').map((row) => row.cells[i].textContent);

        click('Type');
        expect(column(1)).toEqual(['Coinify', 'Decompose', 'Transmute']);
        click('Profit');
        expect(column(1)[0]).toBe('Coinify');
        click('Profit');
        expect(column(1)[2]).toBe('Coinify');
    });

    test('a history still being read is named, and Export waits, then it joins the list', async () => {
        let release;
        mocks.loaders.coinify = () => new Promise((resolve) => (release = () => resolve(mocks.sessions.coinify)));
        vi.useFakeTimers();
        initializeAll();
        const opened = alchemyHistoryViewer.openModal();
        await vi.advanceTimersByTimeAsync(300);
        await opened;
        const missing = () => pane().querySelector('.mwi-all-history-missing').textContent;
        const exportButton = () =>
            Array.from(pane().querySelectorAll('button')).find((b) => b.textContent === 'Export');

        expect(missing()).toBe('Still loading: Coinify history.');
        expect(pane().textContent).toContain('(without Coinify)');
        expect(exportButton().disabled).toBe(true);
        expect(bodyRows(pane(), 'all-history-table-container')).toHaveLength(2);

        release();
        await vi.advanceTimersByTimeAsync(10);
        vi.useRealTimers();
        expect(bodyRows(pane(), 'all-history-table-container')).toHaveLength(3);
        expect(missing()).toBe('');
        expect(exportButton().disabled).toBe(false);
    });

    test('a change to one history redraws the list while it is open', async () => {
        const listeners = {};
        for (const type of Object.keys(VIEWERS)) {
            VIEWERS[type].tracker.onSessionsChanged = (listener) => {
                listeners[type] = listener;
                return () => delete listeners[type];
            };
        }
        vi.useFakeTimers();
        initializeAll();
        const opened = alchemyHistoryViewer.openModal();
        await vi.advanceTimersByTimeAsync(300);
        await opened;

        mocks.sessions.coinify = [session({ id: 'c1' }), session({ id: 'c2' })];
        listeners.coinify();
        await vi.advanceTimersByTimeAsync(1100);
        vi.useRealTimers();
        expect(bodyRows(pane(), 'all-history-table-container')).toHaveLength(4);

        alchemyHistoryViewer.closeModal();
        expect(Object.keys(listeners)).toEqual([]);
        for (const viewer of Object.values(VIEWERS)) delete viewer.tracker.onSessionsChanged;
    });
});
