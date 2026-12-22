/** @vitest-environment happy-dom */

/**
 * A drop priced on one side of the book only: each side of each figure is marked on its own, through the real
 * loot log class and the real pivot panel.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const game = vi.hoisted(() => ({ prices: {}, items: {}, actions: {}, history: [], ironCow: false }));
const currency = vi.hoisted(() => ({ ask: null, bid: null }));

vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_GOLD: '#gold',
        COLOR_PROFIT: '#profit',
        COLOR_LOSS: '#loss',
        COLOR_INFO: '#info',
        getSetting: vi.fn(() => false),
        getSettingValue: vi.fn((key, fallback) => fallback),
        onSettingChange: vi.fn(() => () => {}),
        offSettingChange: vi.fn(),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        getItemDetails: vi.fn((hrid) => game.items[hrid] || null),
        getActionDetails: vi.fn((hrid) => game.actions[hrid] || null),
        getInitClientData: vi.fn(() => ({ actionDetailMap: {} })),
        getCurrentCharacterId: vi.fn(() => 'c1'),
        getCurrentCharacterGameMode: vi.fn(() => (game.ironCow ? 'ironcow' : 'standard')),
    },
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPrices: vi.fn((hrid, level = 0) => game.prices[`${hrid}::${level}`] ?? null),
}));
vi.mock('./loot-log-currency.js', () => ({
    resolveCurrencyValue: (hrid, side) => (hrid === '/items/token' ? currency[side] : null),
    isCurrencyValueGuessed: () => false,
}));
vi.mock('./loot-log-history.js', () => ({ default: { _load: async () => game.history } }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: { isInitialized: false } }));

const { LootLogStats, buildLootLogRows, buildLootLogChatLine } = await import('./loot-log-stats.js');
const { buildRowView, buildPivotCsvRows, lootLogPivotPanel } = await import('./loot-log-pivot-panel.js');
const { aggregatePivotRows } = await import('./loot-log-analytics.js');
const { markedPair } = await import('../../utils/chest-value-minimum.js');

const SPEAR = '/items/spear';
const ASKY = '/items/asky';
const LOG = '/items/log';
const DROPS = { [SPEAR]: 2496, [LOG]: 5 };
const entry = {
    startTime: '2026-12-01T00:00:00Z',
    endTime: '2026-12-01T01:00:00Z',
    actionHrid: '/actions/combat/fly',
    actionCount: 10,
    drops: DROPS,
};

let stats;
beforeEach(() => {
    game.ironCow = false;
    game.actions = {};
    game.history = [entry];
    currency.ask = null;
    currency.bid = null;
    game.items = {
        [SPEAR]: { name: 'Spear', isTradable: true },
        [ASKY]: { name: 'Asky', isTradable: true },
        [LOG]: { name: 'Log', isTradable: true },
    };
    game.prices = {
        [`${SPEAR}::0`]: { ask: null, bid: 852_000_000 },
        [`${ASKY}::0`]: { ask: 10, bid: null },
        [`${LOG}::0`]: { ask: 100, bid: 90 },
    };
    stats = new LootLogStats();
});
afterEach(() => {
    stats.timerRegistry.clearAll();
});

describe('markedPair', () => {
    test('one mark leads when the sides agree, and each side has its own when they do not', () => {
        expect(markedPair('1', '2', { minimum: true }).text).toBe('≥ 1/2');
        expect(markedPair('1', '2', { minimumAsk: true, minimumBid: false }).text).toBe('≥ 1/2');
        expect(markedPair('1', '2', { minimumAsk: false, minimumBid: true }).text).toBe('1/≥ 2');
        expect(markedPair('1', '2', {}).text).toBe('1/2');
    });
});

describe('a drop with no ask', () => {
    test('marks the ask total alone, and never borrows the bid for it', () => {
        expect(stats.calculateTotalValue(DROPS)).toMatchObject({
            askTotal: 500,
            minimumAsk: true,
            minimumBid: false,
        });
    });

    test('mixed drops missing opposite sides mark both', () => {
        expect(stats.calculateTotalValue({ ...DROPS, [ASKY]: 3 })).toMatchObject({
            minimumAsk: true,
            minimumBid: true,
        });
    });

    test('an enhanced drop is marked at its own level', () => {
        game.prices[`${SPEAR}::7`] = { ask: 5, bid: null };
        expect(stats.calculateTotalValue({ [`${SPEAR}::7`]: 3 })).toMatchObject({
            askTotal: 15,
            minimumAsk: false,
            minimumBid: true,
        });
    });

    test('the loot row header, breakdown and daily output mark that side alone', () => {
        const second = document.createElement('div');
        const third = document.createElement('div');
        stats.injectTotalValue(second, entry);
        stats.injectTimeAndDailyOutput(third, entry);

        const header = second.querySelector('.mwi-loot-log-value > span').textContent;
        expect(header).toMatch(/Total Value: ≥ 500\/[^≥]+$/);
        const rows = [...second.querySelectorAll('.mwi-loot-log-value > div:last-child > div')];
        // The bid-only drop is ranked by its bid, not last as if it were worth nothing
        expect(rows[0].textContent).toContain('Spear');
        expect(rows[0].textContent).toMatch(/≥ 0\/2\.1T/);
        expect(rows[1].textContent).not.toContain('≥');
        expect(third.querySelector('.mwi-loot-log-day-value').textContent).toMatch(/Daily Output: ≥ [\d.K]+\/[\d.]+T$/);
    });

    test('the profit line marks the side whose revenue is a floor', () => {
        const profit = stats.calculateProfit({ ...entry, actionHrid: '/actions/x' });
        // No such action, so there is no cost side to work a profit from
        expect(profit).toBeNull();
        stats.calculateInputCost = () => ({ askCost: 1, bidCost: 1, inputs: [] });
        expect(stats.calculateProfit(entry)).toMatchObject({ minimumAsk: true, minimumBid: false, minimum: true });
        const second = document.createElement('div');
        stats.injectTotalValue(second, entry);
        expect(second.textContent).toMatch(/Profit: ≥ [\d.-]+\/[^≥]/);
    });

    test('the copied summary marks the drop and the total on that side alone', async () => {
        let copied = '';
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: vi.fn(async (text) => (copied = text)) },
        });
        const second = document.createElement('div');
        stats.injectTotalValue(second, entry);
        await stats.copyLootLogSummary(entry, null, second.querySelector('.mwi-loot-log-copy'));
        expect(copied).toMatch(/Spear ×[\d,. K]+ — ≥ 0\/2\.1T/);
        expect(copied).toMatch(/Total: ≥ 500\/2\.1T \(ask\/bid\)/);
        expect(copied).toMatch(/Log ×5 — 500\/450/);
    });

    test('a mark is redrawn only when the side that was missing gains a price', () => {
        stats.calculateTotalValue(DROPS);
        expect(stats.missingPricesMoved()).toBe(false);
        game.prices[`${SPEAR}::0`] = { ask: null, bid: 900_000_000 };
        expect(stats.missingPricesMoved()).toBe(false);
        game.prices[`${SPEAR}::0`] = { ask: 1, bid: 900_000_000 };
        expect(stats.missingPricesMoved()).toBe(true);
    });

    test('the pivot row and its CSV carry the floor, and an Iron Cow value on both sides carries none', () => {
        const view = buildRowView(aggregatePivotRows([entry])[0]);
        expect(view).toMatchObject({ minimumAsk: true, minimumBid: false, goldMinimumAsk: true });
        expect(view.goldMinimumBid).toBe(false);
        expect(buildPivotCsvRows([view])[0]).toMatchObject({ minimum: 'yes', goldMinimum: 'yes' });

        game.ironCow = true;
        game.prices[`${SPEAR}::0`] = { ask: 7, bid: 7 };
        expect(stats.calculateTotalValue(DROPS)).toMatchObject({ minimum: false });
    });

    test('a run with no duration shows no daily output, not a floor of zero', () => {
        const third = document.createElement('div');
        stats.injectTimeAndDailyOutput(third, { ...entry, endTime: entry.startTime });
        expect(third.querySelector('.mwi-loot-log-day-value').textContent).toBe('Daily Output: —');
    });

    test('the hover names the side that is short', () => {
        expect(markedPair('1', '2', { minimumAsk: true, minimumBid: false }).title).toContain('Only the ask (first)');
        expect(markedPair('1', '2', { minimum: true }).title).not.toContain('Only the');
    });
});

describe('the other readers of a one-sided drop', () => {
    const resolvers = () => ({
        itemInfo: (hrid) => stats.resolveItemPricing(hrid),
        actionName: () => 'Fly',
    });

    test('the chat line names the bid-only drop first and marks the total', () => {
        const line = buildLootLogChatLine(entry, { ...resolvers(), topDrops: 1 });
        expect(line).toMatch(/2[.,]?[\d.]*K? Spear \+1 more/);
        expect(line).toMatch(/total ≥ 500\/2\.1T/);
    });

    test('a CSV row for the bid-only drop says its value is a minimum', () => {
        const rows = buildLootLogRows([entry], resolvers());
        expect(rows.find((row) => row.itemHrid === SPEAR)).toMatchObject({ askValue: 0, minimum: 'yes' });
        expect(rows.find((row) => row.itemHrid === LOG).minimum).toBe('');
    });

    test('the Expected line marks the side that is short', () => {
        game.actions = { '/actions/x': { dropTable: [{ itemHrid: SPEAR, dropRate: 1, minCount: 1, maxCount: 1 }] } };
        const second = document.createElement('div');
        stats.injectTotalValue(second, { ...entry, actionHrid: '/actions/x' });
        expect(second.textContent).toMatch(/Expected main drops: ≥ 0\/8\.5B \(/);
    });

    test('a stored entry drawn below the log is marked the same way', () => {
        const el = stats.renderHistoricalEntry(entry);
        expect(el.textContent).toMatch(/Total Value: ≥ 500\/2\.1T/);
        expect(el.textContent).toMatch(/Daily Output: ≥ [\d.K]+\/[\d.]+T/);
    });

    test('the pivot panel draws the mark on the value and gold cells and the footer', async () => {
        lootLogPivotPanel.show({ remember: false });
        await new Promise((resolve) => setTimeout(resolve, 0));
        lootLogPivotPanel.render();
        const panel = lootLogPivotPanel.panel;
        const cells = [...panel.querySelectorAll('tbody tr td')].map((td) => td.textContent);
        expect(cells[4]).toMatch(/^≥ 500 \/ 2\.1T$/);
        expect(cells[5]).toMatch(/^≥ 500 \/ 2\.1T$/);
        expect(panel.textContent).toContain('Total value (ask/bid): ≥ 500 / 2.1T');
        lootLogPivotPanel.hide({ remember: false });
    });

    test('a currency with one side unpriced counts 0 there, marked, and borrows nothing', () => {
        currency.ask = null;
        currency.bid = 4800;
        const drops = { '/items/token': 3 };
        expect(stats.calculateTotalValue(drops)).toMatchObject({
            askTotal: 0,
            bidTotal: 14_400,
            minimumAsk: true,
            minimumBid: false,
        });
        expect(stats.resolveItemPricing('/items/token')).toMatchObject({ askPerItem: 0, minimumAsk: true });
        expect(stats.priceExpectedDrop('/items/token', 3)).toMatchObject({ ask: 0, bid: 14_400, minimumAsk: true });
        stats.calculateInputCost = () => ({ askCost: 0, bidCost: 0, inputs: [] });
        expect(stats.calculateProfit({ ...entry, drops })).toMatchObject({ askProfit: 0, minimumAsk: true });
    });
});

describe('the percentage of expected', () => {
    test('leaves essence drops out, since the expectation has none', () => {
        game.items['/items/essence'] = { name: 'Essence', isTradable: true };
        game.prices['/items/essence::0'] = { ask: 1000, bid: 900 };
        game.actions = {
            '/actions/x': {
                dropTable: [{ itemHrid: LOG, dropRate: 1, minCount: 1, maxCount: 1 }],
                essenceDropTable: [{ itemHrid: '/items/essence', dropRate: 0.1, minCount: 1, maxCount: 1 }],
            },
        };
        stats.gatheringQuantityFor = () => 0;
        const second = document.createElement('div');
        stats.injectTotalValue(second, {
            ...entry,
            actionHrid: '/actions/x',
            drops: { [LOG]: 10, '/items/essence': 3 },
        });
        expect(second.textContent).toContain('(+0.0% of expected)');
    });
});
