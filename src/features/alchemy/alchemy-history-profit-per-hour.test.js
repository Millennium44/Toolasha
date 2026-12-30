/**
 * Profit/h in the three alchemy history windows: a session row's profit over its hours (first to last
 * action plus one action; attempts × today's action time when no end time was recorded, marked ≈), and
 * the totals rows' net over the summed hours of the sessions they include.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const GEM = '/items/gem';
const OTHER = '/items/ruby';
const DUST = '/items/dust';
const START = Date.UTC(2026, 11, 1);
const HOUR_MS = 3600 * 1000;
const ACTION_SECONDS = 3;

const mocks = vi.hoisted(() => ({ prices: {}, timing: null, timingFor: null, stored: [], unreadable: false }));
/** The part of a tracker the viewers read; hoisted so the mock factories below can use it */
const tracker = vi.hoisted(() => ({
    loadSessions: async () => mocks.stored,
    storedHistoryUnreadable: () => mocks.unreadable,
}));

vi.mock('../../core/storage.js', () => ({
    default: { get: async (_key, _store, fallback) => fallback, set: async () => true },
}));
vi.mock('./transmute-history-tracker.js', () => ({ transmuteHistoryTracker: tracker }));
vi.mock('./decompose-history-tracker.js', () => ({ decomposeHistoryTracker: tracker }));
vi.mock('./coinify-history-tracker.js', () => ({ coinifyHistoryTracker: tracker }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        getAlchemyActionTiming: (actionHrid, itemHrid) =>
            mocks.timingFor ? mocks.timingFor(actionHrid, itemHrid) : mocks.timing,
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
    },
}));
vi.mock('../../utils/market-data.js', () => {
    const priceOf = (hrid) => (hrid in mocks.prices ? mocks.prices[hrid] : null);
    return {
        onProfitPriceInputsChange: () => {},
        getItemPrice: (hrid) => priceOf(hrid),
        getItemPriceInfo: (hrid) => {
            const price = priceOf(hrid);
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

const { formatDateTime } = await import('../../utils/formatters.js');
const { transmuteHistoryViewer } = await import('./transmute-history-viewer.js');
const { decomposeHistoryViewer } = await import('./decompose-history-viewer.js');
const { coinifyHistoryViewer } = await import('./coinify-history-viewer.js');
const { formatKMB } = await import('../../utils/formatters.js');
const { sessionProfitPerHour } = await import('./alchemy-session-hours.js');

const VIEWERS = [
    ['transmute', transmuteHistoryViewer],
    ['decompose', decomposeHistoryViewer],
    ['coinify', coinifyHistoryViewer],
];

/** A session lasting `hours` of wall time including its last action (so measured hours are exactly `hours`). */
function session(overrides = {}) {
    const hours = overrides.hours ?? 1;
    const { hours: _drop, ...rest } = overrides;
    return {
        id: 's1',
        startTime: START,
        lastActivityTime: START + hours * HOUR_MS - ACTION_SECONDS * 1000,
        trackerVersion: 2,
        inputItemHrid: GEM,
        enhancementLevel: 0,
        bulkMultiplier: 1,
        totalAttempts: 10,
        totalSuccesses: 8,
        totalCoinsEarned: 8000,
        results: { [DUST]: { count: 8, totalValue: 8000, priceEach: 1000 } },
        catalystsUsed: {},
        // Priced when it ran, as a session recorded now is
        costs: { input: { cost: 5000, units: 10, unpricedUnits: 0, bases: { 'current buy': 10 } }, catalysts: {} },
        catalystOfDecompositionUsed: 0,
        catalystOfCoinificationUsed: 0,
        primeCatalystUsed: 0,
        ...rest,
    };
}

function draw(viewer, sessions) {
    viewer.sessions = sessions;
    viewer.profitCache.clear();
    viewer.timing = undefined;
    if (!viewer.modal) viewer.createModal();
    viewer.applyFilters();
    viewer.renderTable();
}

function perHourCells(kind) {
    const rows = document.querySelectorAll(`.mwi-${kind}-history-table-container tbody tr`);
    return Array.from(rows).map((row) => row.cells[row.cells.length - 3]);
}

function perDayCells(kind) {
    const rows = document.querySelectorAll(`.mwi-${kind}-history-table-container tbody tr`);
    return Array.from(rows).map((row) => row.cells[row.cells.length - 2]);
}

function totalsLastCells(kind) {
    const rows = document.querySelectorAll(`.mwi-${kind}-history-totals-container tbody tr`);
    return Array.from(rows).map((row) => ({
        label: row.cells[0].textContent,
        cell: row.cells[row.cells.length - 2],
    }));
}

beforeEach(() => {
    mocks.prices = { [GEM]: 500, [DUST]: 1000 };
    mocks.timing = { actionTime: ACTION_SECONDS, efficiency: 0.5 };
});

afterEach(() => {
    for (const [, viewer] of VIEWERS) {
        viewer.modal?.remove();
        viewer.modal = null;
        viewer.includePreFix = true;
    }
});

describe.each(VIEWERS)('%s history: Profit/h on a session row', (kind, viewer) => {
    test('a column right after Profit, headed Profit/h', () => {
        draw(viewer, [session()]);
        const headers = Array.from(document.querySelectorAll(`.mwi-${kind}-history-table-container thead th`)).map(
            (th) => th.textContent.replace(/ [▲▼]$/, '')
        );
        const at = headers.indexOf('Profit');
        expect(headers[at + 1]).toBe('Profit/h');
    });

    test('measured: first-to-last span plus one action, so a 1 h session shows its whole profit', () => {
        const s = session({ hours: 1 });
        draw(viewer, [s]);
        const detail = viewer.computeSessionProfit(s);
        const [cell] = perHourCells(kind);
        expect(cell.textContent).toBe(formatKMB(detail.profit, 1));
        expect(cell.textContent).not.toContain('≈');
    });

    test('measured hours scale: a 2 h session halves the figure', () => {
        const s = session({ hours: 2 });
        draw(viewer, [s]);
        const detail = viewer.computeSessionProfit(s);
        expect(perHourCells(kind)[0].textContent).toBe(formatKMB(detail.profit / 2, 1));
    });

    test("without lastActivityTime: attempts × today's action time ÷ efficiency, marked ≈", () => {
        // 3600 attempts × 3 s ÷ 1.5 = 7200 s = 2 h
        const s = session({ lastActivityTime: undefined, totalAttempts: 3600 });
        draw(viewer, [s]);
        const detail = viewer.computeSessionProfit(s);
        const [cell] = perHourCells(kind);
        expect(cell.textContent).toBe(formatKMB(detail.profit / 2, 1) + '≈');
        expect(cell.title).toContain('estimated');
    });

    test('under 5 minutes shows the figure, faded and marked ? with the reason', () => {
        const s = session({ lastActivityTime: START + 60 * 1000 });
        draw(viewer, [s]);
        const [cell] = perHourCells(kind);
        const hours = (60 + ACTION_SECONDS) / 3600;
        expect(cell.textContent).toBe(formatKMB(viewer.computeSessionProfit(s).profit / hours, 1) + '?');
        expect(cell.title).toContain('only 1m of activity');
        expect(cell.style.opacity).toBe('0.6');
    });

    test.each([
        ['a measured hour', {}],
        ['a short run', { lastActivityTime: START + 60 * 1000 }],
        ['no hours', { lastActivityTime: START }],
    ])('Profit/d is Profit/h × 24 with the same marks and dash: %s', (_name, overrides) => {
        if (overrides.lastActivityTime === START) mocks.timing = null;
        draw(viewer, [session(overrides)]);
        const [hour] = perHourCells(kind);
        const [day] = perDayCells(kind);
        const hourly = sessionProfitPerHour(viewer.sessions[0], viewer.profitCache.get('s1'), mocks.timing);
        expect(day.textContent).toBe(
            hourly.perHour === null ? '—' : formatKMB(hourly.perHour * 24, 1) + hour.textContent.match(/[^\dKMB.]*$/)[0]
        );
        expect([day.title, day.style.opacity]).toEqual([hour.title, hour.style.opacity]);
    });

    test('one action with no readable action time has no hours, so a dash', () => {
        mocks.timing = null;
        draw(viewer, [session({ lastActivityTime: START })]);
        expect(perHourCells(kind)[0].textContent).toBe('—');
    });

    test('from 5 minutes on there is no mark', () => {
        draw(viewer, [session({ lastActivityTime: START + 5 * 60 * 1000 })]);
        const [cell] = perHourCells(kind);
        expect(cell.textContent).not.toMatch(/[?—]/);
        expect(cell.style.opacity).toBe('');
    });

    test('no end time and no readable action time is a dash, not zero', () => {
        mocks.timing = null;
        draw(viewer, [session({ lastActivityTime: undefined })]);
        expect(perHourCells(kind)[0].textContent).toBe('—');
    });

    test("profit priced at today's market keeps its ≈ on Profit/h", () => {
        draw(viewer, [session({ costs: undefined })]);
        const [cell] = perHourCells(kind);
        expect(cell.textContent.endsWith('≈')).toBe(true);
        expect(cell.title).toContain('today');
    });

    test("an unpriced input shows the figure with the Profit cell's * mark, not a dash", () => {
        mocks.prices = { [DUST]: 1000 };
        const s = session({ costs: undefined });
        draw(viewer, [s]);
        const detail = viewer.computeSessionProfit(s);
        const cell = perHourCells(kind)[0];
        expect(detail.inputUnpriced).toBe(true);
        expect(cell.textContent).toBe(formatKMB(detail.profit, 1) + '*');
        expect(cell.title).toContain('unpriced');
    });
});

describe('transmute history: an unpriced output keeps the ¶ mark', () => {
    test('revenue unpriced', () => {
        draw(transmuteHistoryViewer, [
            session({ results: { [DUST]: { count: 8, totalValue: 0, priceEach: 0, unpriced: true } } }),
        ]);
        expect(perHourCells('transmute')[0].textContent).toMatch(/¶$/);
    });
});

describe('transmute history: sorting by Profit/h', () => {
    test('orders by the per-hour figure, with dashes last in both directions', () => {
        const slow = session({ id: 'slow', hours: 4 });
        const fast = session({ id: 'fast', hours: 1 });
        // Nothing to tell its hours from: no end time and no attempts
        const none = session({ id: 'none', lastActivityTime: undefined, totalAttempts: 0 });
        transmuteHistoryViewer.sortColumn = '_profitPerHour';
        transmuteHistoryViewer.sortDirection = 'desc';
        draw(transmuteHistoryViewer, [slow, none, fast]);
        expect(transmuteHistoryViewer.filteredSessions.map((s) => s.id)).toEqual(['fast', 'slow', 'none']);
        transmuteHistoryViewer.sortDirection = 'asc';
        transmuteHistoryViewer.applyFilters();
        expect(transmuteHistoryViewer.filteredSessions.map((s) => s.id)).toEqual(['slow', 'fast', 'none']);
        transmuteHistoryViewer.sortColumn = 'startTime';
    });
});

describe.each(VIEWERS)('%s history: Profit/h in the totals', (kind, viewer) => {
    test('per input item and All items: net over the summed hours of the included sessions', () => {
        const a1 = session({ id: 'a1', hours: 1 });
        const a2 = session({ id: 'a2', hours: 3 });
        const b1 = session({ id: 'b1', inputItemHrid: OTHER, hours: 2 });
        mocks.prices[OTHER] = 500;
        draw(viewer, [a1, a2, b1]);
        const netA = viewer.computeSessionProfit(a1).profit + viewer.computeSessionProfit(a2).profit;
        const netB = viewer.computeSessionProfit(b1).profit;
        const rows = totalsLastCells(kind);
        const byLabel = Object.fromEntries(rows.map((r) => [r.label, r.cell.textContent]));
        const names = rows.map((r) => r.label);
        expect(byLabel[names.find((n) => n.includes('gem'))]).toBe(formatKMB(netA / 4, 1));
        expect(byLabel[names.find((n) => n.includes('ruby'))]).toBe(formatKMB(netB / 2, 1));
        expect(byLabel['All items']).toBe(formatKMB((netA + netB) / 6, 1));
    });

    test('an estimated session marks its row and All items with ≈', () => {
        const measured = session({ id: 'm', hours: 1 });
        const estimated = session({ id: 'e', inputItemHrid: OTHER, lastActivityTime: undefined, totalAttempts: 1200 });
        mocks.prices[OTHER] = 500;
        draw(viewer, [measured, estimated]);
        const rows = totalsLastCells(kind);
        const gem = rows.find((r) => r.label.includes('gem'));
        const ruby = rows.find((r) => r.label.includes('ruby'));
        const all = rows.find((r) => r.label === 'All items');
        expect(gem.cell.textContent).not.toContain('≈');
        expect(ruby.cell.textContent).toContain('≈');
        expect(all.cell.textContent).toContain('≈');
    });

    test('one partly unpriced session marks the totals figure; the figure still shows', () => {
        mocks.prices = { [DUST]: 1000 };
        const ok = session({ id: 'ok', hours: 1 });
        const bad = session({
            id: 'bad',
            hours: 1,
            results: { [DUST]: { count: 8, totalValue: 0, priceEach: 0, unpriced: true } },
        });
        draw(viewer, [ok, bad]);
        const all = totalsLastCells(kind).find((r) => r.label === 'All items').cell;
        const group = totalsLastCells(kind)[0].cell;
        expect(all.textContent).not.toBe('—');
        expect(group.textContent).not.toBe('—');
        if (kind !== 'coinify') {
            expect(group.textContent).toMatch(/¶/);
            expect(all.textContent).toMatch(/¶/);
            expect(group.title).toContain('unpriced');
        }
    });

    test('a filter on the input item narrows the hours with the net', () => {
        const a = session({ id: 'a', hours: 1 });
        const b = session({ id: 'b', inputItemHrid: OTHER, hours: 9 });
        mocks.prices[OTHER] = 500;
        viewer.filters.selectedInputItems = [GEM];
        draw(viewer, [a, b]);
        const all = totalsLastCells(kind).find((r) => r.label === 'All items');
        expect(all.cell.textContent).toBe(formatKMB(viewer.computeSessionProfit(a).profit / 1, 1));
        viewer.filters.selectedInputItems = [];
    });

    test('sessions recorded before the fix leave the hours out when the box is unticked', () => {
        const fixed = session({ id: 'f', hours: 1 });
        const old = session({ id: 'o', trackerVersion: undefined, hours: 3 });
        viewer.includePreFix = false;
        draw(viewer, [fixed, old]);
        const all = totalsLastCells(kind).find((r) => r.label === 'All items');
        expect(all.cell.textContent).toBe(formatKMB(viewer.computeSessionProfit(fixed).profit / 1, 1));
        viewer.includePreFix = true;
        viewer.renderTotals();
        const both = totalsLastCells(kind).find((r) => r.label === 'All items');
        const net = viewer.computeSessionProfit(fixed).profit + viewer.computeSessionProfit(old).profit;
        expect(both.cell.textContent).toBe(formatKMB(net / 4, 1));
    });
});

describe.each(VIEWERS)('%s history: CSV', (kind, viewer) => {
    function captureCsv() {
        const OriginalBlob = globalThis.Blob;
        let captured = null;
        const spy = vi.spyOn(globalThis, 'Blob').mockImplementation(
            class {
                constructor(parts, opts) {
                    captured = parts[0];
                    return new OriginalBlob(parts, opts);
                }
            }
        );
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        viewer.exportHistory();
        spy.mockRestore();
        return captured;
    }

    /** Press the window's own Export button and hand back the file */
    async function pressExport() {
        let file = null;
        viewer.isInitialized = true;
        vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
            file = blob;
            return 'blob:mock';
        });
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        [...viewer.modal.querySelectorAll('button')].find((b) => b.textContent === 'Export').click();
        await vi.waitFor(() => expect(file).not.toBeNull());
        return file.text();
    }

    test('Export writes attempts made after the window was opened', async () => {
        draw(viewer, [session({ totalAttempts: 10 })]);
        mocks.stored = [session({ totalAttempts: 25 }), session({ id: 's2', totalAttempts: 4 })];
        mocks.unreadable = false;

        const rows = (await pressExport()).split('\n').slice(1);

        expect(rows).toHaveLength(2);
        expect(rows.join('\n')).toContain('"25"');
    });

    test('Export keeps what is on screen when the stored history cannot be read', async () => {
        draw(viewer, [session({ totalAttempts: 10 })]);
        mocks.stored = [];
        mocks.unreadable = true;

        const rows = (await pressExport()).split('\n').slice(1);

        expect(rows).toHaveLength(1);
        expect(rows[0]).toContain('"10"');
    });

    test('Profit/d sits after Profit/h, then end time and duration', () => {
        const s = session({ hours: 2 });
        draw(viewer, [s]);
        const [header, row] = captureCsv().split('\n');
        const headers = header.split('","').map((h) => h.replace(/"/g, ''));
        expect(headers.slice(-6)).toEqual([
            'Profit',
            'Data Note',
            'Profit/h',
            'Profit/d',
            'Session End',
            'Duration (min)',
        ]);
        const cells = row.slice(1, -1).split('","');
        expect(cells.at(-4)).toBe(String(Math.round(viewer.computeSessionProfit(s).profit / 2)));
        expect(cells.at(-3)).toBe(String(Math.round(viewer.computeSessionProfit(s).profit * 12)));
        expect(cells.at(-2)).toBe(formatDateTime(new Date(s.lastActivityTime)));
        expect(cells.at(-1)).toBe(((s.lastActivityTime - s.startTime) / 60000).toFixed(1));
    });

    test('a session with no recorded end leaves both cells empty and says why', () => {
        draw(viewer, [session({ lastActivityTime: undefined })]);
        const row = captureCsv().split('\n')[1];
        expect(row.endsWith(',"",""')).toBe(true);
        expect(row).toContain('no end time was recorded');
    });

    test('a dash is an empty cell; a short run and an estimate say so in the Data Note', () => {
        draw(viewer, [session({ id: 'none', lastActivityTime: undefined, totalAttempts: 0 })]);
        expect(captureCsv().split('\n')[1].split('","').at(-4)).toBe('');
        draw(viewer, [session({ id: 'short', lastActivityTime: START + 1000 })]);
        const short = captureCsv().split('\n')[1];
        expect(Number(short.split('","').at(-4))).not.toBe(0);
        expect(short).toContain('under 5 minutes');
        draw(viewer, [session({ lastActivityTime: undefined, totalAttempts: 3600 })]);
        expect(captureCsv().split('\n')[1]).toContain('hours estimated');
    });
});

describe.each(VIEWERS)('%s history: action timing is asked per input item and cached', (kind, viewer) => {
    test('each distinct input item gets its own timing, once per draw', () => {
        const calls = [];
        const original = mocks.timing;
        mocks.timingFor = (actionHrid, itemHrid) => {
            calls.push(itemHrid);
            return itemHrid === OTHER ? { actionTime: 6, efficiency: 0 } : { actionTime: 3, efficiency: 0 };
        };
        mocks.prices[OTHER] = 500;
        // no end time: hours come from attempts x the timing of THAT item's level
        const a = session({ id: 'a', lastActivityTime: undefined, totalAttempts: 1200 });
        const a2 = session({ id: 'a2', lastActivityTime: undefined, totalAttempts: 1200 });
        const b = session({ id: 'b', inputItemHrid: OTHER, lastActivityTime: undefined, totalAttempts: 1200 });
        draw(viewer, [a, a2, b]);
        mocks.timingFor = null;
        mocks.timing = original;
        expect([...new Set(calls)].sort()).toEqual([GEM, OTHER]);
        expect(calls.filter((c) => c === GEM).length).toBe(1);
        const cells = perHourCells(kind).map((c) => c.title);
        // 1200 x 3 s = 1 h for a gem session, 1200 x 6 s = 2 h for the ruby one
        expect(cells.some((t) => t.startsWith('60 min'))).toBe(true);
        expect(cells.some((t) => t.startsWith('120 min'))).toBe(true);
    });
});

describe('totals Profit/h carries the input and catalyst marks Net is built on', () => {
    const base = { net: 1000, revenueUnpriced: false, inputUnpriced: false, todaysPriceSessions: 0 };
    const hours = { hours: 1, estimated: false, unknown: false };
    test.each([
        [{ inputUnpriced: true }, '*'],
        [{ catalystUnpricedSessions: 1 }, '†'],
        [{ catalystUnrecordedSessions: 1 }, '‡'],
        [{ catalystEstimatedSessions: 1 }, '◇'],
    ])('%j marks the figure with %s and says so in the tooltip', async (flags, mark) => {
        const { totalsProfitPerHour } = await import('./alchemy-session-hours.js');
        const result = totalsProfitPerHour({ ...base, ...flags }, hours);
        expect(result.text).toBe('1.0K' + mark);
        expect(result.title).toContain(mark);
    });

    test.each(VIEWERS)('%s: an unpriced-input session marks its row and All items', (kind, viewer) => {
        mocks.prices = { [DUST]: 1000 };
        draw(viewer, [session({ costs: undefined })]);
        for (const { cell } of totalsLastCells(kind)) expect(cell.textContent).toContain('*');
    });
});

describe.each(VIEWERS)('%s history: the 5-minute mark applies to a totals row', (kind, viewer) => {
    const MIN = 60 * 1000;
    const short = (id, minutes) =>
        session({ id, lastActivityTime: START + minutes * MIN - ACTION_SECONDS * 1000, startTime: START });

    test('one 1-minute session is marked on its item row and on All items', () => {
        draw(viewer, [short('a', 1)]);
        for (const { cell } of totalsLastCells(kind)) {
            expect(cell.textContent).toMatch(/\d.*\?$/);
            expect(cell.title).toContain('only 1m of activity');
        }
    });

    test('three 2-minute sessions add up past five minutes and lose the mark', () => {
        draw(viewer, [short('a', 2), short('b', 2), short('c', 2)]);
        for (const { cell } of totalsLastCells(kind)) expect(cell.textContent).not.toMatch(/[?—]/);
    });
});
