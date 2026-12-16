/**
 * A transmute whose input has bulk size 2 (the Egg, live: 15 successes -> 30 items, wheat x6, milk x6,
 * sugar x18) records more result items than successes. Results are counted in items, so that is the
 * normal shape and must not flag the group as internally impossible; counts above what the drop table
 * can give, and the self-return batching case, still are.
 *
 * @vitest-environment happy-dom
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const EGG = '/items/egg';
const mocks = vi.hoisted(() => ({ prices: {}, table: null }));

// alchemyDetail of /items/egg from the live game data
const EGG_DETAIL = {
    bulkMultiplier: 2,
    isCoinifiable: true,
    decomposeItems: [{ itemHrid: '/items/foraging_essence', count: 1 }],
    transmuteSuccessRate: 0.5,
    transmuteDropTable: [
        { itemHrid: '/items/wheat', dropRate: 0.25, minCount: 1, maxCount: 1 },
        { itemHrid: '/items/sugar', dropRate: 0.25, minCount: 1, maxCount: 1 },
        { itemHrid: '/items/milk', dropRate: 0.25, minCount: 1, maxCount: 1 },
        { itemHrid: '/items/log', dropRate: 0.25, minCount: 1, maxCount: 1 },
    ],
};

vi.mock('../../core/storage.js', () => ({
    default: { get: async (_k, _s, fallback) => fallback, set: async () => true },
}));
vi.mock('./transmute-history-tracker.js', () => ({ transmuteHistoryTracker: { loadSessions: async () => [] } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: { getAlchemyActionTiming: () => ({ actionTime: 3, efficiency: 0 }) },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_k, f) => f, COLOR_PROFIT: '#0f0', COLOR_LOSS: '#f00' },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => (hrid in mocks.prices ? mocks.prices[hrid] : null),
    getItemPriceInfo: (hrid) => ({ price: mocks.prices[hrid] ?? null, source: 'book', estimated: false }),
    getItemPrices: () => null,
    getPricingMode: () => 'ask',
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        getItemDetails: (hrid) => ({
            name: hrid.split('/').pop(),
            sellPrice: 10,
            alchemyDetail: hrid === '/items/egg' ? mocks.table : { bulkMultiplier: 1 },
        }),
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getSkills: () => [],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
    },
}));

const { transmuteHistoryViewer: viewer } = await import('./transmute-history-viewer.js');

const START = Date.UTC(2026, 11, 1);

function eggSession(overrides = {}) {
    return {
        id: 'egg1',
        startTime: START,
        lastActivityTime: START + 3600 * 1000 - 3000,
        trackerVersion: 2,
        inputItemHrid: EGG,
        bulkMultiplier: 2,
        totalAttempts: 30,
        totalSuccesses: 15,
        costs: { input: { cost: 6000, units: 60, unpricedUnits: 0, bases: { 'current buy': 60 } }, catalysts: {} },
        results: {
            '/items/wheat': { count: 6, isSelfReturn: false, totalValue: 600, priceEach: 100 },
            '/items/milk': { count: 6, isSelfReturn: false, totalValue: 600, priceEach: 100 },
            '/items/sugar': { count: 18, isSelfReturn: false, totalValue: 1800, priceEach: 100 },
        },
        ...overrides,
    };
}

function draw(sessions) {
    viewer.sessions = sessions;
    viewer.profitCache.clear();
    viewer.timing = undefined;
    if (!viewer.modal) viewer.createModal();
    viewer.applyFilters();
    viewer.renderTable();
}

beforeEach(() => {
    mocks.prices = { [EGG]: 100, '/items/wheat': 100, '/items/milk': 100, '/items/sugar': 100 };
    mocks.table = EGG_DETAIL;
});
afterEach(() => {
    viewer.modal?.remove();
    viewer.modal = null;
});

describe('transmute history: items per success', () => {
    test('15 successes holding 30 items is not flagged, and its totals show Net and Profit/h', () => {
        draw([eggSession()]);
        const [group] = viewer.computeInputItemTotals();
        expect(group.impossible).toBe(false);
        const row = document.querySelector('.mwi-transmute-history-totals-container tbody tr');
        const cells = Array.from(row.cells).map((c) => c.textContent);
        expect(cells[0]).not.toContain('⚠');
        expect(cells).not.toContain('—');
    });

    test('more items than successes x bulk x the largest drop count is still flagged', () => {
        const s = eggSession({
            results: { '/items/wheat': { count: 31, isSelfReturn: false, totalValue: 3100, priceEach: 100 } },
        });
        draw([s]);
        expect(viewer.computeInputItemTotals()[0].impossible).toBe(true);
    });

    test('a drop entry giving several items raises the bound', () => {
        mocks.table = {
            ...EGG_DETAIL,
            transmuteDropTable: [{ itemHrid: '/items/wheat', dropRate: 1, minCount: 1, maxCount: 3 }],
        };
        const s = eggSession({
            results: { '/items/wheat': { count: 90, isSelfReturn: false, totalValue: 9000, priceEach: 100 } },
        });
        draw([s]);
        expect(viewer.computeInputItemTotals()[0].impossible).toBe(false);
    });

    test('the self-return batching case (103 self-returns, 64 successes, bulk 1) is still flagged', () => {
        mocks.table = { ...EGG_DETAIL, bulkMultiplier: 1 };
        const s = eggSession({
            bulkMultiplier: 1,
            totalAttempts: 75,
            totalSuccesses: 64,
            results: { [EGG]: { count: 103, isSelfReturn: true, totalValue: 0, priceEach: 0 } },
        });
        draw([s]);
        expect(viewer.computeInputItemTotals()[0].impossible).toBe(true);
    });

    test('an unreliable repair is still flagged', () => {
        draw([eggSession({ repair: { outcome: 'unreliable' } })]);
        expect(viewer.computeInputItemTotals()[0].impossible).toBe(true);
    });

    test('with no drop table to read the old rule stands', () => {
        mocks.table = { bulkMultiplier: 2 };
        draw([eggSession()]);
        expect(viewer.computeInputItemTotals()[0].impossible).toBe(true);
    });
});
