/**
 * The session rows and layout of the three alchemy history windows, through the real window: the end and length
 * under the start time, the Successes color, the empty filter row, the Promised vs. got width and lines, and where
 * Clear History sits.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    sessions: { transmute: [], coinify: [], decompose: [] },
    active: { transmute: null, coinify: null, decompose: null },
    deleted: [],
}));

vi.mock('../../core/storage.js', () => ({
    default: { get: async (_key, _store, fallback) => fallback, set: async () => true },
}));
function tracker(type) {
    return {
        get activeSession() {
            return mocks.active[type];
        },
        loadSessions: async () => mocks.sessions[type],
        loadStoredSessions: async () => mocks.sessions[type],
        clearHistory: async () => mocks.deleted.push(type),
    };
}
vi.mock('./transmute-history-tracker.js', () => ({ transmuteHistoryTracker: tracker('transmute') }));
vi.mock('./coinify-history-tracker.js', () => ({ coinifyHistoryTracker: tracker('coinify') }));
vi.mock('./decompose-history-tracker.js', () => ({ decomposeHistoryTracker: tracker('decompose') }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 10,
    getItemPriceInfo: () => ({ price: 10, source: 'book', estimated: false }),
    getItemPrices: () => null,
    getPricingMode: () => 'ask',
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        getItemDetails: (hrid) => ({
            name: hrid.split('/').pop(),
            itemLevel: 1,
            sellPrice: 0,
            alchemyDetail: { bulkMultiplier: 1, transmuteDropTable: [], decomposeItems: [] },
        }),
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getSkills: () => [],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
    },
}));

const TYPES = ['transmute', 'coinify', 'decompose'];
const { alchemyHistoryViewer } = await import('./alchemy-history-viewer.js');
const viewers = {};
for (const type of TYPES) {
    viewers[type] = (await import(`./${type}-history-viewer.js`))[`${type}HistoryViewer`];
}

const START = new Date(2026, 11, 28, 18, 44, 49).getTime();
const MINUTE = 60_000;

/** A forecast of 50% on the item's only output */
const promise = (rate = 0.5) => ({
    at: START,
    rate,
    attemptsPerHour: 100,
    perAttempt: 5,
    inputUnits: 1,
    inputPrice: 10,
    inputBook: 10,
    catalystUnits: 0,
    catalystPrice: 0,
    coinFee: 0,
    outputs: { '/items/dust': { per: rate, chance: rate, net: 10, price: 10 } },
    panelPerHour: 500,
    bonusPerHour: 20,
    teaPerHour: 5,
});

function session(over = {}) {
    return {
        id: 's1',
        startTime: START,
        lastActivityTime: START + 22 * MINUTE,
        trackerVersion: 99,
        inputItemHrid: '/items/zinc',
        bulkMultiplier: 1,
        totalAttempts: 100,
        totalSuccesses: 50,
        totalCoinsEarned: 500,
        predictedRate: 0.5,
        catalystsUsed: {},
        catalystOfCoinificationUsed: 0,
        catalystOfDecompositionUsed: 0,
        primeCatalystUsed: 0,
        results: { '/items/dust': { count: 50, totalValue: 500, priceEach: 10 } },
        ...over,
    };
}

beforeEach(() => {
    mocks.deleted = [];
    for (const type of TYPES) {
        mocks.sessions[type] = [session()];
        mocks.active[type] = null;
        viewers[type].initialize();
    }
});

afterEach(() => {
    for (const type of TYPES) {
        viewers[type].filters.selectedInputItems = [];
        viewers[type].promiseView.open.clear();
        viewers[type].disable();
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

async function open(type) {
    alchemyHistoryViewer.lastType = type;
    await alchemyHistoryViewer.openModal();
}

const pane = (part, type) => alchemyHistoryViewer.modal.querySelector(`.mwi-${type}-history-${part}`);
const rows = (type) =>
    Array.from(pane('table-container', type).querySelectorAll('tbody tr:not(.mwi-alchemy-promise-row)'));
const cellOf = (label, type, row = 0) => {
    const headers = Array.from(pane('table-container', type).querySelectorAll('thead th'));
    return rows(type)[row].cells[headers.findIndex((th) => th.textContent.startsWith(label))];
};
const spanLine = (type) => rows(type)[0].cells[0].querySelector('.mwi-alchemy-session-span')?.textContent ?? null;

describe.each(TYPES)('%s history: session rows and layout', (type) => {
    test.each([
        ['same day', { lastActivityTime: START + 22 * MINUTE }, /^to 7:06\sPM · 22m$|^to 19:06 · 22m$/],
        ['under a minute', { lastActivityTime: START + 45_000 }, /^to .*45.* · 45s$|^to \d.* · 45s$/],
        ['hours', { lastActivityTime: START + 192 * MINUTE }, / · 3h 12m$/],
        ['another day', { lastActivityTime: START + 24 * 60 * MINUTE }, /^to 12-29 .* · 24h 0m$/],
        ['joined parts', { lastActivityTime: START + 22 * MINUTE, mergedFrom: ['s1', 's2'] }, / · 22m$/],
    ])('end and length under the start time: %s', async (_name, over, expected) => {
        mocks.sessions[type] = [session(over)];
        await open(type);
        expect(spanLine(type)).toMatch(expected);
        const line = rows(type)[0].cells[0].querySelector('.mwi-alchemy-session-span');
        expect(line.title).toBe('From the first to the last recorded activity');
    });

    test.each([
        ['no recorded end', undefined],
        ['nothing recorded after the start', START],
    ])('no second line with %s', async (_name, lastActivityTime) => {
        mocks.sessions[type] = [session({ lastActivityTime })];
        await open(type);
        expect(spanLine(type)).toBeNull();
    });

    test('a run in progress says running, also when a joined row holds it', async () => {
        mocks.active[type] = { id: 's1' };
        await open(type);
        expect(spanLine(type)).toBe('running · 22m');

        mocks.sessions[type] = [session({ id: 's0', mergedFrom: ['s0', 's1'] })];
        alchemyHistoryViewer.closeModal();
        await alchemyHistoryViewer.openModal();
        expect(spanLine(type)).toBe('running · 22m');
    });

    test('the Promised vs. got button stays under the span line', async () => {
        mocks.sessions[type] = [session({ promise: promise() })];
        await open(type);
        const cell = rows(type)[0].cells[0];
        expect(cell.lastElementChild.className).toBe('mwi-alchemy-promise-toggle');
        expect(cell.lastElementChild.previousElementSibling.className).toBe('mwi-alchemy-session-span');
    });

    test.each([
        ['within luck', { totalSuccesses: 52 }, ''],
        ['far better', { totalSuccesses: 80 }, '#4ade80'],
        ['far worse', { totalSuccesses: 20 }, '#fbbf24'],
        ['no forecast', { totalSuccesses: 20, promise: undefined }, ''],
    ])('Successes color: %s', async (_name, over, color) => {
        mocks.sessions[type] = [session({ promise: promise(), ...over })];
        await open(type);
        expect(cellOf('Successes', type).style.color).toBe(color);
    });

    test('the filter tag row takes no height until a filter is on', async () => {
        await open(type);
        expect(pane('badges', type).style.display).toBe('none');
        viewers[type].filters.selectedInputItems = ['/items/zinc'];
        viewers[type].renderTable();
        expect(pane('badges', type).style.display).toBe('flex');
        viewers[type].clearAllFilters();
        expect(pane('badges', type).style.display).toBe('none');
    });

    test('the block is as wide as the table box, on the first draw and after a redraw', async () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1300);
        mocks.sessions[type] = [session({ promise: promise() })];
        await open(type);
        const block = () => pane('table-container', type).querySelector('.mwi-alchemy-promise');
        rows(type)[0].cells[0].querySelector('button').click();
        expect(block().style.maxWidth).toBe('1300px');
        expect(block().querySelector('span:last-child').style.maxWidth).toBe('110ch');
        viewers[type].renderTable();
        await Promise.resolve();
        expect(block().style.maxWidth).toBe('1300px');
    });

    test('a touch screen keeps the 600px block', async () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)' }));
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
        mocks.sessions[type] = [session({ promise: promise() })];
        await open(type);
        rows(type)[0].cells[0].querySelector('button').click();
        expect(pane('table-container', type).querySelector('.mwi-alchemy-promise').style.maxWidth).toBe('600px');
    });

    test('Per hour gives promised and got, then the alchemy panel on a line of its own', async () => {
        mocks.sessions[type] = [session({ promise: promise() })];
        await open(type);
        rows(type)[0].cells[0].querySelector('button').click();
        const lines = Array.from(pane('table-container', type).querySelector('.mwi-alchemy-promise').children).map(
            (line) => line.textContent
        );
        const at = lines.findIndex((text) => text.startsWith('Per hour'));
        expect(lines[at]).toContain('promised');
        expect(lines[at]).not.toContain('alchemy panel');
        expect(lines[at + 1]).toMatch(/^The alchemy panel said .*which no history records\.$/);
    });

    test('Clear History is a plain button beyond the others at the far end and still asks first', async () => {
        const confirm = vi.fn(() => false);
        vi.stubGlobal('confirm', confirm);
        await open(type);
        const controls = pane('controls', type);
        const end = controls.lastElementChild;
        const clear = end.lastElementChild;
        expect(clear.tagName).toBe('BUTTON');
        expect(clear.textContent).toBe('Clear History');
        expect(clear.style.background).toContain('--color-space-800');
        expect(Array.from(clear.previousElementSibling.children, (b) => b.textContent)).toEqual([
            'Export',
            'Backup',
            'Import',
        ]);
        expect(end.style.marginLeft).toBe('auto');
        expect(parseInt(end.style.columnGap || end.style.gap.split(' ')[1], 10)).toBeGreaterThan(8);
        for (const box of [controls, end, clear.previousElementSibling]) expect(box.style.flexWrap).toBe('wrap');
        clear.click();
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(mocks.deleted).toEqual([]);
    });
});
