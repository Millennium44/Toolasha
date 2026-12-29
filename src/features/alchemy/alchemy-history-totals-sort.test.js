/**
 * Sorting the "Totals by Input Item" table of the three alchemy histories, through the real window: a header press
 * sorts by the figure behind the text, cells with no figure go last both ways, pooled rows stay between the items
 * and "All items", and the choice lasts while the window is open.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ sessions: { transmute: [], coinify: [], decompose: [] } }));

vi.mock('../../core/storage.js', () => ({
    default: { get: async (_key, _store, fallback) => fallback, set: async () => true },
}));
vi.mock('./transmute-history-tracker.js', () => ({
    transmuteHistoryTracker: {
        loadSessions: async () => mocks.sessions.transmute,
        loadStoredSessions: async () => mocks.sessions.transmute,
        deleteSessions: async (ids) => {
            mocks.sessions.transmute = mocks.sessions.transmute.filter((s) => !ids.includes(s.id));
        },
    },
}));
vi.mock('./coinify-history-tracker.js', () => ({
    coinifyHistoryTracker: { loadSessions: async () => mocks.sessions.coinify },
}));
vi.mock('./decompose-history-tracker.js', () => ({
    decomposeHistoryTracker: { loadSessions: async () => mocks.sessions.decompose },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
    },
}));
// Zinc, Apple, Mango and Kiwi are inputs; Kiwi has no market price
vi.mock('../../utils/market-data.js', () => {
    const prices = {
        '/items/pear': 1000,
        '/items/zinc': 10,
        '/items/apple': 1000,
        '/items/mango': 10,
        '/items/dust': 100,
    };
    return {
        onProfitPriceInputsChange: () => {},
        getItemPrice: (hrid) => prices[hrid] ?? null,
        getItemPriceInfo: (hrid) => ({
            price: prices[hrid] ?? null,
            source: prices[hrid] ? 'book' : null,
            estimated: false,
        }),
        getItemPrices: () => null,
        getPricingMode: () => 'ask',
    };
});
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        getItemDetails: (hrid) => ({
            name: hrid
                .split('/')
                .pop()
                .replace(/^./, (c) => c.toUpperCase()),
            itemLevel: 1,
            sellPrice: 0,
            alchemyDetail: {
                bulkMultiplier: 1,
                // Zinc and Mango are the same bet, so they pool
                transmuteSuccessRate: 0.5,
                transmuteDropTable: ['/items/apple', '/items/pear'].includes(hrid)
                    ? [{ itemHrid: '/items/dust', dropRate: 1, minCount: 1, maxCount: 1 }]
                    : [{ itemHrid: '/items/dust', dropRate: 0.5, minCount: 1, maxCount: 1 }],
                decomposeItems: [{ itemHrid: '/items/dust', count: 1 }],
            },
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

/**
 * @param {string} item - Input item name
 * @param {Object} [over]
 */
function session(item, over = {}) {
    const attempts = over.totalAttempts ?? 10;
    const made = over.made ?? 8;
    return {
        id: `${item}-${attempts}-${made}`,
        startTime: Date.UTC(2026, 9, 1),
        lastActivityTime: Date.UTC(2026, 9, 1, 1),
        trackerVersion: 99,
        inputItemHrid: `/items/${item}`,
        bulkMultiplier: 1,
        totalAttempts: attempts,
        totalSuccesses: made,
        totalCoinsEarned: made * 100,
        results: { '/items/dust': { count: made, totalValue: made * 100, priceEach: 100 } },
        ...over,
    };
}

/** Zinc 8/10, Apple 2/10 (dear input: a loss), Mango 8/20 (made 8 as well) */
const THREE = () => [session('zinc'), session('apple', { made: 2 }), session('mango', { totalAttempts: 20, made: 8 })];

beforeEach(() => {
    for (const type of TYPES) {
        mocks.sessions[type] = THREE();
        viewers[type].initialize();
    }
});

afterEach(() => {
    for (const type of TYPES) {
        viewers[type].filters.selectedInputItems = [];
        viewers[type].disable();
    }
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
});

async function open(type = 'transmute') {
    alchemyHistoryViewer.lastType = type;
    await alchemyHistoryViewer.openModal();
}

const totals = (type = 'transmute') =>
    alchemyHistoryViewer.modal.querySelector(`.mwi-${type}-history-totals-container table`);
const header = (label, type) =>
    Array.from(totals(type).querySelectorAll('thead th')).find((th) => th.textContent.replace(/ [▲▼]$/, '') === label);
const press = (label, type) => header(label, type).querySelector('button').click();
const names = (type) =>
    Array.from(totals(type).querySelectorAll('tbody tr')).map((row) =>
        row.cells[0].textContent.replace(/[⚠§]\s?/g, '')
    );
const column = (label, type) => {
    const i = Array.from(header(label, type).parentElement.children).indexOf(header(label, type));
    return Array.from(totals(type).querySelectorAll('tbody tr')).map((row) => row.cells[i].textContent);
};

describe.each(TYPES)('%s totals: sorting', (type) => {
    test('starts by name with the arrow on Input Item; a press reverses, "All items" stays last', async () => {
        await open(type);
        expect(header('Input Item', type).textContent).toBe('Input Item ▲');
        expect(header('Input Item', type).getAttribute('aria-sort')).toBe('ascending');
        expect(names(type).filter((n) => !n.startsWith('Pooled'))).toEqual(['Apple', 'Mango', 'Zinc', 'All items']);

        press('Input Item', type);
        expect(header('Input Item', type).textContent).toBe('Input Item ▼');
        expect(names(type).filter((n) => !n.startsWith('Pooled'))).toEqual(['Zinc', 'Mango', 'Apple', 'All items']);
        expect(names(type).at(-1)).toBe('All items');
    });

    test('a number column starts high to low and reverses; Net sorts by value, losses below zero', async () => {
        await open(type);
        const items = () => names(type).filter((n) => ['Apple', 'Mango', 'Zinc'].includes(n));

        press('Attempts', type);
        expect(header('Attempts', type).textContent).toBe('Attempts ▼');
        // Apple and Zinc tie at 10 and keep their order by name
        expect(items()).toEqual(['Mango', 'Apple', 'Zinc']);
        press('Attempts', type);
        expect(header('Attempts', type).getAttribute('aria-sort')).toBe('ascending');
        expect(items()).toEqual(['Apple', 'Zinc', 'Mango']);

        press('Net', type);
        expect(items()).toEqual(['Zinc', 'Mango', 'Apple']);
        expect(header('Attempts', type).hasAttribute('aria-sort')).toBe(false);
    });

    test('Successes sorts by rate, not by count', async () => {
        await open(type);
        press('Successes', type);
        // Mango made as many as Zinc out of twice the attempts
        expect(names(type).filter((n) => ['Apple', 'Mango', 'Zinc'].includes(n))).toEqual(['Zinc', 'Mango', 'Apple']);
    });

    test('headers are focusable buttons that keep focus, their hover text and a stripe order', async () => {
        await open(type);
        const button = header('Net', type).querySelector('button');
        button.focus();
        button.click();
        expect(document.activeElement).toBe(button);
        expect(button.type).toBe('button');
        expect(header('Net', type).title).toContain('Output value');
        const items = Array.from(totals(type).querySelectorAll('tbody tr')).filter((row) => !row.totalsKind);
        expect(items[0].style.background).not.toBe(items[1].style.background);
        expect(items[0].style.background).toBe(items[2].style.background);
    });

    test('the choice survives a type switch, a filter and a reopen, and each table sorts on its own', async () => {
        await open(type);
        press('Attempts', type);
        const other = TYPES.find((t) => t !== type);
        await alchemyHistoryViewer.showType(other);
        expect(header('Input Item', other).textContent).toBe('Input Item ▲');
        await alchemyHistoryViewer.showType(type);
        expect(header('Attempts', type).textContent).toBe('Attempts ▼');

        viewers[type].filters.selectedInputItems = ['/items/zinc', '/items/mango'];
        viewers[type].applyFilters();
        viewers[type].renderTable();
        expect(header('Attempts', type).textContent).toBe('Attempts ▼');
        expect(names(type)[0]).toBe('Mango');

        alchemyHistoryViewer.closeModal();
        await alchemyHistoryViewer.openModal();
        expect(header('Attempts', type).textContent).toBe('Attempts ▼');
    });

    test('a single item sorts without complaint', async () => {
        mocks.sessions[type] = [session('zinc')];
        await open(type);
        press('Net', type);
        press('Net', type);
        expect(names(type)).toEqual(['Zinc', 'All items']);
    });
});

describe('cells with no figure, pooled rows and excluded sessions', () => {
    test('an unpriced zero input cost goes last both ways, a priced one does not', async () => {
        mocks.sessions.transmute = [...THREE(), session('kiwi')];
        await open();
        const items = () => names().filter((n) => !n.startsWith('Pooled') && n !== 'All items');

        press('Input Cost');
        expect(items().at(-1)).toBe('Kiwi');
        press('Input Cost');
        expect(items().at(-1)).toBe('Kiwi');
        expect(column('Input Cost')).toContain('0*');
    });

    test('a column that is all "—" keeps the order by name both ways', async () => {
        // Nothing but self-returns: no Inputs/Jackpot for anyone
        mocks.sessions.transmute = ['zinc', 'apple'].map((item) =>
            session(item, {
                results: { [`/items/${item}`]: { count: 8, totalValue: 0, priceEach: 0, isSelfReturn: true } },
            })
        );
        await open();
        press('Inputs/Jackpot');
        expect(column('Inputs/Jackpot')).toEqual(['—', '—', '—']);
        expect(names()).toEqual(['Apple', 'Zinc', 'All items']);
        press('Inputs/Jackpot');
        expect(names()).toEqual(['Apple', 'Zinc', 'All items']);
    });

    test('pooled rows stay between the items and "All items" whatever the column', async () => {
        await open();
        for (const label of ['Net', 'Net', 'Attempts', 'Input Item']) {
            press(label);
            expect(names().slice(-2)).toEqual(['Pooled: 2 equivalent inputs', 'All items']);
        }
    });

    test('unticking pre-fix sessions and deleting a session keep the sort', async () => {
        const old = session('apple', { id: 'old', totalAttempts: 500, made: 100, trackerVersion: undefined });
        mocks.sessions.transmute = [...THREE(), old];
        await open();
        press('Attempts');
        expect(names()[0]).toBe('Apple');

        const box = alchemyHistoryViewer.modal.querySelector(
            '.mwi-transmute-history-totals-container input[type="checkbox"]'
        );
        box.checked = false;
        box.dispatchEvent(new Event('change'));
        expect(header('Attempts').textContent).toBe('Attempts ▼');
        expect(names()[0]).toBe('Mango');

        await viewers.transmute.deleteSession('mango-20-8');
        expect(header('Attempts').textContent).toBe('Attempts ▼');
        expect(names()).not.toContain('Mango');
    });
});

/** Every way a cell can have no figure: unpriced input and output, no catalyst record, no end time, a flagged count */
const HARD = () => [
    ...THREE(),
    session('kiwi', { lastActivityTime: undefined, totalAttempts: 1, made: 0, results: {} }),
    session('pear', {
        results: { '/items/unsold': { count: 3, totalValue: 0, priceEach: 0, unpriced: true } },
        made: 3,
        totalCoinsEarned: 0,
    }),
    session('plum', { catalystOfCoinificationUsed: 0, primeCatalystUsed: 0, catalystsUsed: {}, made: 0, results: {} }),
    // More made than tried: a count no run can produce
    session('fig', { totalAttempts: 2, made: 9 }),
];

describe.each(TYPES)('%s totals: every column', (type) => {
    test('a cell sorts by a figure exactly when it shows one', async () => {
        mocks.sessions[type] = HARD();
        await open(type);
        const labels = Array.from(totals(type).querySelectorAll('thead th'), (th) =>
            th.textContent.replace(/ [▲▼]$/, '')
        );
        const wrong = [];
        for (const row of totals(type).querySelectorAll('tbody tr')) {
            if (row.totalsKind === 'all') continue;
            labels.forEach((label, i) => {
                const { textContent: text, totalsSort: key } = row.cells[i];
                const none = key === undefined || key === null || (typeof key === 'number' && !Number.isFinite(key));
                // "0¶", "0*", "0†": nothing priced, which is not a figure; any other digits are one
                const shows = !/^(—|unrecorded)/.test(text) && !/^0(\.0)?[*¶†‡]/.test(text);
                if (i > 0 && shows === none) wrong.push(`${row.cells[0].textContent} / ${label}: ${text} -> ${key}`);
            });
        }
        expect(wrong).toEqual([]);
    });
});

describe('a real zero and pooled rows', () => {
    test('a revenue of 0 sorts as a number, one that is only unpriced goes last both ways', async () => {
        mocks.sessions.transmute = [
            session('zinc'),
            session('apple', { results: {}, made: 0 }),
            session('mango', { results: { '/items/unsold': { count: 8, totalValue: 0, unpriced: true } } }),
        ];
        await open();
        const items = () => names().filter((n) => !n.startsWith('Pooled') && n !== 'All items');
        press('Revenue');
        expect(items()).toEqual(['Zinc', 'Apple', 'Mango']);
        press('Revenue');
        expect(items()).toEqual(['Apple', 'Zinc', 'Mango']);
        expect(column('Revenue')).toContain('0¶');
    });

    test('two pooled rows are sorted among themselves, under the items', async () => {
        mocks.sessions.transmute = [
            session('zinc'),
            session('mango'),
            session('apple', { totalAttempts: 500 }),
            session('pear', { totalAttempts: 500 }),
        ];
        await open();
        press('Attempts');
        const counts = () => column('Attempts').slice(4, 6);
        expect(
            names()
                .slice(4, 6)
                .every((n) => n.startsWith('Pooled'))
        ).toBe(true);
        expect(counts()).toEqual(['1000', '20']);
        press('Attempts');
        expect(counts()).toEqual(['20', '1000']);
        expect(names().at(-1)).toBe('All items');
    });

    test('decompose keeps its pooled row under the items', async () => {
        await open('decompose');
        press('Net', 'decompose');
        expect(names('decompose').slice(-2)).toEqual([expect.stringMatching(/^Pooled/), 'All items']);
    });
});
