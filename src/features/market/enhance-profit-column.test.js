/* @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const world = vi.hoisted(() => ({
    settings: { market_enhanceProfitPerHour: true, ironCow_enabled: false },
    settingCallbacks: {},
    itemDetails: { '/items/iron_sword': { enhancementCosts: [{ itemHrid: '/items/iron_bar', count: 1 }] } },
    routes: null,
    ironCowCharacter: false,
    stamp: 'ask|ask|||buy||0',
    experienceBonus: 0,
    stored: undefined,
    /** What the data manager kept of the latest order-book push; null before any */
    lastBooks: null,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => world.settings[key],
        onSettingChange: (key, callback) => {
            world.settingCallbacks[key] = callback;
            return () => {};
        },
        COLOR_PROFIT: '#047857',
        COLOR_LOSS: '#f87171',
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        getItemDetails: (hrid) => world.itemDetails[hrid] || null,
        getCurrentCharacterId: () => 'char-1',
        getLastOrderBooks: () => world.lastBooks,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: vi.fn(() => () => {}) } }));
vi.mock('../../api/marketplace.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    enhancementRouteCandidates: vi.fn(() => world.routes),
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, store, fallback) => (world.stored === undefined ? fallback : world.stored)),
        set: vi.fn(async () => true),
    },
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    describeParamsSource: () => null,
    getProRatesParams: vi.fn(() => ({
        paramsSource: 'pro',
        enhancingLevel: 140,
        houseLevel: 8,
        toolBonus: 20,
        speedBonus: 30,
        teas: {},
        experienceBonus: 0,
    })),
    getEnhancingParams: () => ({
        enhancingLevel: 100,
        houseLevel: 4,
        toolBonus: 10,
        speedBonus: 20,
        teas: {},
        experienceBonus: world.experienceBonus,
    }),
}));
vi.mock('../../utils/enhancement-input-pricing.js', () => ({ pricingStamp: () => world.stamp }));
vi.mock('../../utils/ironcow-valuation.js', () => ({ isIronCowCharacter: () => world.ironCowCharacter }));

const {
    default: column,
    computeProfitPerHour,
    buildLevelCandidates,
    describeRow,
    cellFigure,
    pickRoute,
    ENHANCE_PROFIT_SETTING,
    BENCH_STORAGE_KEY,
} = await import('./enhance-profit-column.js');
const { enhancementRouteCandidates } = await import('../enhancement/tooltip-enhancement.js');
const { default: storage } = await import('../../core/storage.js');
const { getProRatesParams } = await import('../../utils/enhancement-config.js');
const { default: dataManager } = await import('../../core/data-manager.js');
const { MARKET_TAX } = await import('../../utils/profit-constants.js');
const { formatKMB } = await import('../../utils/formatters.js');

const SVG_NS = 'http://www.w3.org/2000/svg';

/** One priced route, as enhancementRouteCandidates returns it */
function route(overrides = {}) {
    const hours = overrides.hours ?? 3;
    return {
        kind: 'protection',
        totalCost: 10_000_000,
        totalTime: hours * 3600,
        hours,
        attempts: 120,
        protections: 15,
        protectionItemHrid: '/items/mirror_of_protection',
        protectFrom: 5,
        mirrors: 0,
        mirrorFromLevel: null,
        expectedXp: 30_000,
        ...overrides,
    };
}

/** A finished 3-hour, 10M route with 120 attempts and 15 protections */
function routesFixture(candidates = [route()]) {
    return { pricesPartial: false, candidates };
}

/** The Profit/h figure a cell shows for a price on a route, formatted the way the cell does */
function figure(price, candidate) {
    const profit = price * (1 - MARKET_TAX) - candidate.totalCost;
    return formatKMB(profit / candidate.hours, 2);
}

/**
 * The marketplace order book as the game draws it: the current item (sprite + level badge) and
 * a container holding the sell table first, then the buy table.
 */
function buildMarket({
    item = 'iron_sword',
    level = 5,
    askRows = 3,
    buyRows = askRows,
    separatorAt = -1,
    ageHeader = false,
} = {}) {
    const current = document.createElement('div');
    current.className = 'MarketplacePanel_currentItem__x1';
    const svg = document.createElementNS(SVG_NS, 'svg');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `/static/media/items_sprite.svg#${item}`);
    svg.appendChild(use);
    current.appendChild(svg);
    if (level > 0) {
        const badge = document.createElement('div');
        badge.className = 'Item_enhancementLevel__y2';
        badge.textContent = `+${level}`;
        current.appendChild(badge);
    }
    document.body.appendChild(current);

    const container = document.createElement('div');
    container.className = 'MarketplacePanel_orderBooksContainer__z3';
    for (let t = 0; t < 2; t++) {
        const tableContainer = document.createElement('div');
        tableContainer.className = 'MarketplacePanel_orderBookTableContainer__q4';
        const table = document.createElement('table');
        table.innerHTML = '<thead><tr><th>Quantity</th><th>Price</th><th></th></tr></thead><tbody></tbody>';
        if (ageHeader) {
            const age = document.createElement('th');
            age.className = 'mwi-estimated-age-header';
            age.textContent = '~Age';
            table.querySelector('thead tr').appendChild(age);
        }
        const tbody = table.querySelector('tbody');
        const rowCount = t === 0 ? askRows : buyRows;
        for (let r = 0; r < rowCount; r++) {
            if (r === separatorAt) {
                const sep = document.createElement('tr');
                sep.className = 'MarketplacePanel_outsideRangeSeparator__s';
                sep.innerHTML = '<td colspan="3">Outside range</td>';
                tbody.appendChild(sep);
            }
            const row = document.createElement('tr');
            row.innerHTML = `<td>1</td><td><span class="MarketplacePanel_price__p">${r}</span></td><td><button>Buy</button></td>`;
            tbody.appendChild(row);
        }
        tableContainer.appendChild(table);
        container.appendChild(tableContainer);
    }
    document.body.appendChild(container);
    const [sellTable, buyTable] = container.querySelectorAll('table');
    return { container, sellTable, buyTable };
}

function feedBook(itemHrid, level, askPrices, bidPrices = []) {
    const orderBooks = [];
    orderBooks[level] = {
        asks: askPrices.map((price, i) => ({ price, quantity: 1, listingId: i })),
        bids: bidPrices.map((price, i) => ({ price, quantity: 1, listingId: 100 + i })),
    };
    const handler = dataManager.on.mock.calls.find(([event]) => event === 'market_item_order_books_updated')[1];
    handler({ marketItemOrderBooks: { itemHrid, orderBooks } });
}

beforeEach(() => {
    world.settings.market_enhanceProfitPerHour = true;
    world.settings.ironCow_enabled = false;
    world.ironCowCharacter = false;
    world.stamp = 'ask|ask|||buy||0';
    world.experienceBonus = 0;
    world.stored = undefined;
    world.lastBooks = null;
    column.bench = 'yours';
    world.routes = routesFixture();
    storage.set.mockClear();
    getProRatesParams.mockClear();
    dataManager.on.mockClear();
    enhancementRouteCandidates.mockClear();
    vi.useFakeTimers();
    column.initialize();
});

afterEach(() => {
    column.disable();
    vi.useRealTimers();
    document.body.innerHTML = '';
});

describe('computeProfitPerHour', () => {
    test('revenue after tax minus cost, over hours', () => {
        const result = computeProfitPerHour({ price: 25_000_000, cost: 10_000_000, hours: 3 });
        const revenue = 25_000_000 * (1 - MARKET_TAX);
        expect(result.revenue).toBeCloseTo(revenue);
        expect(result.profit).toBeCloseTo(revenue - 10_000_000);
        expect(result.profitPerHour).toBeCloseTo((revenue - 10_000_000) / 3);
    });

    test('a loss is negative', () => {
        const result = computeProfitPerHour({ price: 5_000_000, cost: 10_000_000, hours: 2, afterTax: (p) => p });
        expect(result.profitPerHour).toBe(-2_500_000);
    });

    test('no rate without a price, a cost or time', () => {
        expect(computeProfitPerHour({ price: 0, cost: 1, hours: 1 })).toBeNull();
        expect(computeProfitPerHour({ price: 1, cost: Infinity, hours: 1 })).toBeNull();
        expect(computeProfitPerHour({ price: 1, cost: 1, hours: 0 })).toBeNull();
    });
});

describe('buildLevelCandidates', () => {
    test('keeps every priced route', () => {
        const routes = [route(), route({ totalCost: 12_000_000, hours: 2 })];
        const quote = buildLevelCandidates('/items/iron_sword', 5, {}, () => routesFixture(routes));
        expect(quote).toEqual({ ok: true, candidates: routes });
    });

    test('an unpriced input is not a quote', () => {
        const quote = buildLevelCandidates('/items/iron_sword', 5, {}, () => ({ candidates: [], pricesPartial: true }));
        expect(quote.ok).toBe(false);
        expect(quote.reason).toMatch(/no market price/);
    });

    test('no path, or no route left after leaving the unpriced ones out, is not a quote', () => {
        expect(buildLevelCandidates('/items/iron_sword', 5, {}, () => null).ok).toBe(false);
        const none = buildLevelCandidates('/items/iron_sword', 5, {}, () => routesFixture([]));
        expect(none.ok).toBe(false);
        expect(none.reason).toMatch(/fully priced/);
    });

    test('a route with no time or an unusable cost is dropped, not shown as free', () => {
        const quote = buildLevelCandidates('/items/iron_sword', 5, {}, () =>
            routesFixture([route({ totalCost: 0 }), route({ hours: 0 }), route({ totalCost: NaN }), route()])
        );
        expect(quote.ok && quote.candidates).toHaveLength(1);
    });

    test('a thrown calculation or unknown stats is not a quote', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(
            buildLevelCandidates('/items/iron_sword', 5, {}, () => {
                throw new Error('boom');
            }).ok
        ).toBe(false);
        expect(buildLevelCandidates('/items/iron_sword', 5, null).ok).toBe(false);
        error.mockRestore();
    });
});

describe('pickRoute', () => {
    const cheapSlow = route({ totalCost: 10_000_000, hours: 10, protectFrom: 0 });
    const dearFast = route({ totalCost: 14_000_000, hours: 2, protectFrom: 8 });

    test('a dearer but faster route wins at a high price, the cheapest at a low one', () => {
        // At 30M both make money: cheap-slow 18.4M/10h = 1.84M/h, dear-fast 15M/2h = 7.5M/h
        expect(pickRoute([cheapSlow, dearFast], 30_000_000).route).toBe(dearFast);
        // At 15M the dear route loses money; the cheap one earns 0.44M over 10h
        const low = pickRoute([cheapSlow, dearFast], 15_000_000);
        expect(low.route).toBe(cheapSlow);
        expect(low.result.profit).toBeGreaterThan(0);
    });

    test('when no route makes money the cheapest is shown, never the slowest', () => {
        const slowest = route({ totalCost: 20_000_000, hours: 40 });
        // 5M after tax is below every cost: the least loss is the cheapest, not the one with the
        // smallest loss per hour (the slow one would look best by that measure)
        const picked = pickRoute([slowest, dearFast, cheapSlow], 5_000_000);
        expect(picked.route).toBe(cheapSlow);
        expect(picked.result.profit).toBeLessThan(0);
        expect(pickRoute([slowest, dearFast], 5_000_000).route).toBe(dearFast);
    });

    test('equal cost prefers the faster route', () => {
        const a = route({ totalCost: 10_000_000, hours: 5 });
        const b = route({ totalCost: 10_000_000, hours: 4 });
        expect(pickRoute([a, b], 1_000_000).route).toBe(b);
    });

    test('tax is applied once to the price', () => {
        const picked = pickRoute([route()], 25_000_000);
        expect(picked.result.revenue).toBeCloseTo(25_000_000 * (1 - MARKET_TAX));
    });

    test('no usable price or no routes gives nothing', () => {
        expect(pickRoute([route()], 0)).toBeNull();
        expect(pickRoute([], 1_000_000)).toBeNull();
    });
});

describe('the order-book column', () => {
    test('adds Profit/h after the price column of the sell table, one value per ask', () => {
        const { container, sellTable } = buildMarket({ askRows: 3 });
        feedBook('/items/iron_sword', 5, [25_000_000, 26_000_000, 27_000_000]);
        column.processContainer(container);

        const headers = [...sellTable.querySelectorAll('thead th')].map((th) => th.childNodes[0]?.textContent ?? '');
        expect(headers).toEqual(['Quantity', 'Price', 'Profit/h', '']);
        const cells = [...sellTable.querySelectorAll('.mwi-enh-profit-cell')];
        expect(cells).toHaveLength(3);
        const expected = (25_000_000 * (1 - MARKET_TAX) - 10_000_000) / 3;
        expect(cells[0].textContent).toBe(`${(expected / 1e6).toFixed(2)}M`);
        expect(cells[0].style.color).toBeTruthy();
        expect(cells[0].title).toMatch(/Revenue after tax/);
        expect(cells[0].title).toMatch(/Expected protections: 15/);
        expect(cells[0].title).toMatch(/Expected time: 3h 00m 00s/);
    });

    test('a changed pricing mode or custom price recomputes the held quote', () => {
        feedBook('/items/iron_sword', 5, [25_000_000]);
        column.getQuote('/items/iron_sword', 5);
        column.getQuote('/items/iron_sword', 5);
        expect(enhancementRouteCandidates).toHaveBeenCalledTimes(1);
        // Nothing the market feed announces: the player switched the profit pricing mode
        world.stamp = 'bid|ask|||buy||0';
        column.getQuote('/items/iron_sword', 5);
        expect(enhancementRouteCandidates).toHaveBeenCalledTimes(2);
    });

    test('a wisdom change alone recomputes the held quote, so Exp/h follows it', () => {
        feedBook('/items/iron_sword', 5, [25_000_000]);
        column.getQuote('/items/iron_sword', 5);
        expect(enhancementRouteCandidates).toHaveBeenCalledTimes(1);
        world.experienceBonus = 50;
        column.getQuote('/items/iron_sword', 5);
        expect(enhancementRouteCandidates).toHaveBeenCalledTimes(2);
    });

    test('drawing twice does not duplicate the column', () => {
        const { container, sellTable } = buildMarket();
        feedBook('/items/iron_sword', 5, [25_000_000, 26_000_000, 27_000_000]);
        column.processContainer(container);
        column.processContainer(container);
        column.repaint();
        expect(sellTable.querySelectorAll('.mwi-enh-profit-header')).toHaveLength(1);
        expect(sellTable.querySelectorAll('.mwi-enh-profit-cell')).toHaveLength(3);
    });

    test('the separator row does not steal the next ask', () => {
        const { container, sellTable } = buildMarket({ askRows: 2, separatorAt: 1 });
        feedBook('/items/iron_sword', 5, [25_000_000, 40_000_000]);
        column.processContainer(container);
        const cells = [...sellTable.querySelectorAll('.mwi-enh-profit-cell')];
        expect(cells).toHaveLength(3);
        expect(cells[1].textContent).toBe('');
        const expected = (40_000_000 * (1 - MARKET_TAX) - 10_000_000) / 3;
        expect(cells[2].textContent).toBe(`${(expected / 1e6).toFixed(2)}M`);
    });

    test('a +0 listing gets no column', () => {
        const { container, sellTable } = buildMarket({ level: 0 });
        feedBook('/items/iron_sword', 0, [1_000_000, 1_100_000, 1_200_000]);
        column.processContainer(container);
        expect(sellTable.querySelector('.mwi-enh-profit-header')).toBeNull();
        expect(enhancementRouteCandidates).not.toHaveBeenCalled();
    });

    test('a non-enhanceable item gets no column', () => {
        const { container, sellTable } = buildMarket({ item: 'cheese', level: 2 });
        feedBook('/items/cheese', 2, [10, 11, 12]);
        column.processContainer(container);
        expect(sellTable.querySelector('.mwi-enh-profit-header')).toBeNull();
    });

    test('unpriced inputs show a dash with the reason', () => {
        world.routes = { candidates: [], pricesPartial: true };
        const { container, sellTable } = buildMarket();
        feedBook('/items/iron_sword', 5, [25_000_000, 26_000_000, 27_000_000]);
        column.processContainer(container);
        const cells = [...sellTable.querySelectorAll('.mwi-enh-profit-cell')];
        expect(cells.map((c) => c.textContent)).toEqual(['—', '—', '—']);
        expect(cells[0].title).toMatch(/no market price/);
    });

    test('the path is computed once per (item, level) however many rows there are', () => {
        const { container } = buildMarket({ askRows: 20 });
        feedBook(
            '/items/iron_sword',
            5,
            Array.from({ length: 20 }, (_, i) => 20_000_000 + i * 100_000)
        );
        column.processContainer(container);
        column.processContainer(container);
        column.repaint();
        expect(enhancementRouteCandidates).toHaveBeenCalledTimes(1);
    });

    test('setting off: no column', () => {
        world.settings.market_enhanceProfitPerHour = false;
        const { container, sellTable } = buildMarket();
        feedBook('/items/iron_sword', 5, [25_000_000, 26_000_000, 27_000_000]);
        column.processContainer(container);
        expect(sellTable.querySelector('.mwi-enh-profit-header, .mwi-enh-profit-cell')).toBeNull();
    });

    test('turning the setting off removes an existing column at once', () => {
        const { container, sellTable } = buildMarket();
        feedBook('/items/iron_sword', 5, [25_000_000, 26_000_000, 27_000_000]);
        column.processContainer(container);
        expect(sellTable.querySelector('.mwi-enh-profit-header')).not.toBeNull();

        world.settings.market_enhanceProfitPerHour = false;
        world.settingCallbacks[ENHANCE_PROFIT_SETTING](false);
        expect(sellTable.querySelector('.mwi-enh-profit-header, .mwi-enh-profit-cell')).toBeNull();
        expect(column.isInitialized).toBe(false);
    });

    test('an Iron Cow character gets no column', () => {
        world.ironCowCharacter = true;
        const { container, sellTable } = buildMarket();
        feedBook('/items/iron_sword', 5, [25_000_000, 26_000_000, 27_000_000]);
        column.processContainer(container);
        expect(sellTable.querySelector('.mwi-enh-profit-header')).toBeNull();
    });

    test('a fast enhance reads its time in seconds, not 0.00 h', () => {
        world.routes = routesFixture([route({ totalCost: 50_000, hours: 42 / 3600, attempts: 3, protections: 0 })]);
        const { container, sellTable } = buildMarket({ level: 1, askRows: 1 });
        feedBook('/items/iron_sword', 1, [100_000]);
        column.processContainer(container);
        const cell = sellTable.querySelector('.mwi-enh-profit-cell');
        expect(cell.title).toMatch(/Expected time: 42s/);
        expect(cell.title).not.toMatch(/0\.00 h/);
    });

    test('an empty sell table still puts the header after the price, not after ~Age', () => {
        const { container, sellTable } = buildMarket({ askRows: 0, buyRows: 2, ageHeader: true });
        feedBook('/items/iron_sword', 5, []);
        column.processContainer(container);
        const headers = [...sellTable.querySelectorAll('thead th')].map((th) => th.childNodes[0]?.textContent ?? '');
        expect(headers).toEqual(['Quantity', 'Price', 'Profit/h', '', '~Age']);
    });

    test('with both tables empty the header still lands before the columns other features appended', () => {
        const { container, sellTable } = buildMarket({ askRows: 0, buyRows: 0, ageHeader: true });
        column.lastPriceIndex = -1;
        feedBook('/items/iron_sword', 5, []);
        column.processContainer(container);
        const headers = [...sellTable.querySelectorAll('thead th')].map((th) => th.childNodes[0]?.textContent ?? '');
        expect(headers.indexOf('Profit/h')).toBeLessThan(headers.indexOf('~Age'));
        expect(headers.at(-1)).toBe('~Age');
    });
});

describe('switched on with an order book already open', () => {
    const lastPush = (itemHrid = '/items/iron_sword') => {
        const orderBooks = [];
        orderBooks[5] = { asks: [{ price: 25_000_000, quantity: 1, listingId: 1 }], bids: [] };
        return { marketItemOrderBooks: { itemHrid, orderBooks } };
    };

    test('the open book gets its column from the data manager, with no new push', () => {
        column.disable();
        const { sellTable } = buildMarket({ askRows: 1 });
        world.lastBooks = lastPush();
        column.initialize();
        vi.advanceTimersByTime(100);
        expect(sellTable.querySelectorAll('.mwi-enh-profit-cell')).toHaveLength(1);
    });

    test('with no push ever seen, nothing is drawn', () => {
        column.disable();
        const { sellTable } = buildMarket({ askRows: 1 });
        column.initialize();
        vi.advanceTimersByTime(100);
        expect(sellTable.querySelectorAll('.mwi-enh-profit-cell')).toHaveLength(0);
    });

    test('a book kept for another item draws nothing on this one', () => {
        column.disable();
        const { sellTable } = buildMarket({ askRows: 1 });
        world.lastBooks = lastPush('/items/other');
        column.initialize();
        vi.advanceTimersByTime(100);
        expect(sellTable.querySelectorAll('.mwi-enh-profit-cell')).toHaveLength(0);
    });
});

describe('both sides of the book and the route per price', () => {
    const cheapSlow = () =>
        route({ totalCost: 10_000_000, hours: 10, protectFrom: 0, protections: 0, expectedXp: 50_000 });
    const dearFast = () => route({ totalCost: 14_000_000, hours: 2, protectFrom: 8, expectedXp: 20_000 });
    const cellsOf = (table) => [...table.querySelectorAll('.mwi-enh-profit-cell')];

    test('the buy table gets the column too, one value per bid after tax, matched by position', () => {
        const { container, buyTable } = buildMarket({ askRows: 1, buyRows: 3 });
        feedBook('/items/iron_sword', 5, [30_000_000], [24_000_000, 22_000_000, 20_000_000]);
        column.processContainer(container);

        const headers = [...buyTable.querySelectorAll('thead th')].map((th) => th.childNodes[0]?.textContent ?? '');
        expect(headers).toEqual(['Quantity', 'Price', 'Profit/h', '']);
        const cells = cellsOf(buyTable);
        expect(cells.map((c) => c.textContent)).toEqual(
            [24_000_000, 22_000_000, 20_000_000].map((price) => figure(price, route()))
        );
        expect(cells[0].title).toMatch(/Revenue after tax: 23,040,000/);
    });

    test('a row is priced from its own side: bids on the buy table, asks on the sell table', () => {
        const { container, sellTable, buyTable } = buildMarket({ askRows: 1, buyRows: 1 });
        feedBook('/items/iron_sword', 5, [30_000_000], [20_000_000]);
        column.processContainer(container);
        expect(cellsOf(sellTable)[0].textContent).toBe(figure(30_000_000, route()));
        expect(cellsOf(buyTable)[0].textContent).toBe(figure(20_000_000, route()));
    });

    test('several rows at one price each show the same figure', () => {
        const { container, sellTable, buyTable } = buildMarket({ askRows: 3, buyRows: 3 });
        feedBook('/items/iron_sword', 5, [25_000_000, 25_000_000, 25_000_000], [18_000_000, 18_000_000, 17_000_000]);
        column.processContainer(container);
        const asks = cellsOf(sellTable).map((c) => c.textContent);
        expect(new Set(asks).size).toBe(1);
        const bids = cellsOf(buyTable).map((c) => c.textContent);
        expect(bids[0]).toBe(bids[1]);
        expect(bids[2]).not.toBe(bids[1]);
    });

    test('the separator row on the buy table does not steal the next bid', () => {
        const { container, buyTable } = buildMarket({ askRows: 1, buyRows: 2, separatorAt: 1 });
        feedBook('/items/iron_sword', 5, [30_000_000], [24_000_000, 12_000_000]);
        column.processContainer(container);
        const cells = cellsOf(buyTable);
        expect(cells).toHaveLength(3);
        expect(cells[1].textContent).toBe('');
        expect(cells[2].textContent).toBe(figure(12_000_000, route()));
    });

    test('an empty bid table still gets its header, and an empty ask table does too', () => {
        const { container, sellTable, buyTable } = buildMarket({ askRows: 0, buyRows: 0 });
        feedBook('/items/iron_sword', 5, [], []);
        column.processContainer(container);
        for (const table of [sellTable, buyTable]) {
            expect([...table.querySelectorAll('thead th')].map((th) => th.childNodes[0]?.textContent ?? '')).toEqual([
                'Quantity',
                'Price',
                'Profit/h',
                '',
            ]);
            expect(cellsOf(table)).toHaveLength(0);
        }
    });

    test('an empty bid table with asks drawn leaves the asks alone', () => {
        const { container, sellTable, buyTable } = buildMarket({ askRows: 2, buyRows: 0 });
        feedBook('/items/iron_sword', 5, [25_000_000, 26_000_000], []);
        column.processContainer(container);
        expect(cellsOf(sellTable)).toHaveLength(2);
        expect(cellsOf(buyTable)).toHaveLength(0);
    });

    test('each row takes the route with the best rate at its own price', () => {
        world.routes = routesFixture([cheapSlow(), dearFast()]);
        const { container, sellTable, buyTable } = buildMarket({ askRows: 2, buyRows: 1 });
        feedBook('/items/iron_sword', 5, [30_000_000, 15_000_000], [30_000_000]);
        column.processContainer(container);
        const [high, low] = cellsOf(sellTable);
        // Dear-fast at the high price, cheap-slow at the low one
        expect(high.textContent).toBe(figure(30_000_000, dearFast()));
        expect(high.title).toMatch(/Protect from: \+8/);
        expect(low.textContent).toBe(figure(15_000_000, cheapSlow()));
        expect(low.title).toMatch(/Protect from: never/);
        // The same price on the other side takes the same route
        expect(cellsOf(buyTable)[0].textContent).toBe(high.textContent);
    });

    test('a row nothing makes money at shows the cheapest route, a loss', () => {
        world.routes = routesFixture([route({ totalCost: 20_000_000, hours: 40 }), dearFast(), cheapSlow()]);
        const { container, buyTable } = buildMarket({ askRows: 1, buyRows: 1 });
        feedBook('/items/iron_sword', 5, [30_000_000], [5_000_000]);
        column.processContainer(container);
        const cell = cellsOf(buyTable)[0];
        expect(cell.textContent).toBe(figure(5_000_000, cheapSlow()));
        expect(cell.textContent.startsWith('-')).toBe(true);
        expect(cell.title).toMatch(/Protect from: never/);
        expect(cell.style.color).toBeTruthy();
    });

    test('the mirror route and a protection route trade places as the price rises', () => {
        const mirror = route({
            kind: 'mirror',
            totalCost: 8_000_000,
            hours: 12,
            protectFrom: null,
            mirrors: 2.5,
            mirrorFromLevel: 3,
            protections: 4,
        });
        world.routes = routesFixture([dearFast(), mirror]);
        const { container, sellTable } = buildMarket({ askRows: 2, buyRows: 0 });
        feedBook('/items/iron_sword', 5, [40_000_000, 10_000_000]);
        column.processContainer(container);
        const [high, low] = cellsOf(sellTable);
        expect(high.title).toMatch(/Protect from: \+8/);
        expect(high.title).not.toMatch(/Mirror/);
        expect(low.textContent).toBe(figure(10_000_000, mirror));
        expect(low.title).toMatch(/Philosopher's Mirrors: 2.5/);
        expect(low.title).toMatch(/Mirror from: \+3/);
        expect(low.title).toMatch(/switching at \+3/);
    });

    test('a mirror plan with its copies built quicker names the protect-from level of each', () => {
        const mirror = route({ kind: 'mirror', protectFrom: null, mirrors: 4, mirrorFromLevel: 8, protections: 4 });
        const plain = describeRow(mirror, { revenue: 10, profit: 5, profitPerHour: 1 });
        expect(plain).toContain('Protect from: set per built level');
        const quick = { ...mirror, copyProtectFroms: { 6: 0, 7: 5 } };
        expect(describeRow(quick, { revenue: 10, profit: 5, profitPerHour: 1 })).toContain(
            'Protect from: +6 copies never, +7 copies from +5'
        );
    });

    test('the tooltip adds exp/h of the chosen route, from that route', () => {
        world.routes = routesFixture([cheapSlow(), dearFast()]);
        const { container, sellTable } = buildMarket({ askRows: 2, buyRows: 0 });
        feedBook('/items/iron_sword', 5, [30_000_000, 15_000_000]);
        column.processContainer(container);
        const [high, low] = cellsOf(sellTable);
        // dear-fast 20,000 exp over 2 h, cheap-slow 50,000 over 10 h
        expect(high.title).toMatch(/Exp\/h: 10\.00K/);
        expect(low.title).toMatch(/Exp\/h: 5\.00K/);
    });

    test('a recompute that only moves exp redraws the Exp/h tooltip', () => {
        world.routes = routesFixture([route({ expectedXp: 30_000 })]);
        const { container, sellTable } = buildMarket({ askRows: 1, buyRows: 0 });
        feedBook('/items/iron_sword', 5, [30_000_000]);
        column.processContainer(container);
        expect(cellsOf(sellTable)[0].title).toMatch(/Exp\/h: 10\.00K/);
        world.routes = routesFixture([route({ expectedXp: 60_000 })]);
        column.quoteCache.clear();
        column.processContainer(container);
        expect(cellsOf(sellTable)[0].title).toMatch(/Exp\/h: 20\.00K/);
    });

    test('a route with no exp figure leaves the exp line out', () => {
        world.routes = routesFixture([route({ expectedXp: null })]);
        const { container, sellTable } = buildMarket({ askRows: 1, buyRows: 0 });
        feedBook('/items/iron_sword', 5, [30_000_000]);
        column.processContainer(container);
        expect(cellsOf(sellTable)[0].title).not.toMatch(/Exp\/h/);
    });

    test('unpriced inputs dash both sides with the reason', () => {
        world.routes = { candidates: [], pricesPartial: true };
        const { container, sellTable, buyTable } = buildMarket({ askRows: 1, buyRows: 2 });
        feedBook('/items/iron_sword', 5, [30_000_000], [20_000_000, 19_000_000]);
        column.processContainer(container);
        expect(cellsOf(sellTable).map((c) => c.textContent)).toEqual(['—']);
        expect(cellsOf(buyTable).map((c) => c.textContent)).toEqual(['—', '—']);
        expect(cellsOf(buyTable)[0].title).toMatch(/no market price/);
    });

    test('every route unpriced (candidates all left out) dashes with its own reason', () => {
        world.routes = routesFixture([]);
        const { container, buyTable } = buildMarket({ askRows: 0, buyRows: 1 });
        feedBook('/items/iron_sword', 5, [], [20_000_000]);
        column.processContainer(container);
        expect(cellsOf(buyTable)[0].textContent).toBe('—');
        expect(cellsOf(buyTable)[0].title).toMatch(/fully priced/);
    });

    test('a price change recomputes the routes once and redraws both sides', () => {
        const { container, sellTable, buyTable } = buildMarket({ askRows: 1, buyRows: 1 });
        feedBook('/items/iron_sword', 5, [30_000_000], [20_000_000]);
        column.processContainer(container);
        column.processContainer(container);
        expect(enhancementRouteCandidates).toHaveBeenCalledTimes(1);
        const before = cellsOf(buyTable)[0].textContent;

        // The market moved the inputs (the price handler clears the held routes)
        world.routes = routesFixture([route({ totalCost: 12_000_000 })]);
        world.stamp = 'bid|ask|||buy||0';
        column.processContainer(container);
        expect(enhancementRouteCandidates).toHaveBeenCalledTimes(2);
        expect(cellsOf(buyTable)[0].textContent).not.toBe(before);
        expect(cellsOf(buyTable)[0].textContent).toBe(figure(20_000_000, route({ totalCost: 12_000_000 })));
        expect(cellsOf(sellTable)[0].textContent).toBe(figure(30_000_000, route({ totalCost: 12_000_000 })));
    });

    test('routes are computed once per (item, level) for both tables and every row', () => {
        const { container } = buildMarket({ askRows: 10, buyRows: 10 });
        feedBook(
            '/items/iron_sword',
            5,
            Array.from({ length: 10 }, (_, i) => 30_000_000 + i),
            Array.from({ length: 10 }, (_, i) => 20_000_000 - i)
        );
        column.processContainer(container);
        column.repaint();
        expect(enhancementRouteCandidates).toHaveBeenCalledTimes(1);
    });

    test('different levels and a refined item are asked for their own routes', () => {
        world.itemDetails['/items/iron_sword_refined'] = {
            enhancementCosts: [{ itemHrid: '/items/iron_bar', count: 1 }],
        };
        const { container, buyTable } = buildMarket({ item: 'iron_sword_refined', level: 10, askRows: 1, buyRows: 1 });
        feedBook('/items/iron_sword_refined', 10, [90_000_000], [60_000_000]);
        column.processContainer(container);
        expect(enhancementRouteCandidates).toHaveBeenCalledWith('/items/iron_sword_refined', 10, expect.anything());
        expect(cellsOf(buyTable)).toHaveLength(1);
        delete world.itemDetails['/items/iron_sword_refined'];
    });

    test('an Iron Cow character gets no column on either side', () => {
        world.ironCowCharacter = true;
        const { container, sellTable, buyTable } = buildMarket({ askRows: 1, buyRows: 1 });
        feedBook('/items/iron_sword', 5, [30_000_000], [20_000_000]);
        column.processContainer(container);
        for (const table of [sellTable, buyTable]) {
            expect(table.querySelector('.mwi-enh-profit-header, .mwi-enh-profit-cell')).toBeNull();
        }
        expect(enhancementRouteCandidates).not.toHaveBeenCalled();
    });

    test('a +0 listing or a missing book takes the column off the buy table too', () => {
        const { container, buyTable } = buildMarket({ askRows: 1, buyRows: 1 });
        feedBook('/items/iron_sword', 5, [30_000_000], [20_000_000]);
        column.processContainer(container);
        expect(cellsOf(buyTable)).toHaveLength(1);
        // The player switches to a level the book has nothing for
        container.ownerDocument.querySelector('[class*="Item_enhancementLevel"]').textContent = '+6';
        column.processContainer(container);
        expect(buyTable.querySelector('.mwi-enh-profit-header, .mwi-enh-profit-cell')).toBeNull();
    });

    test('turning the setting off takes the column off both tables', () => {
        const { container, sellTable, buyTable } = buildMarket({ askRows: 1, buyRows: 1 });
        feedBook('/items/iron_sword', 5, [30_000_000], [20_000_000]);
        column.processContainer(container);
        world.settings.market_enhanceProfitPerHour = false;
        world.settingCallbacks[ENHANCE_PROFIT_SETTING](false);
        for (const table of [sellTable, buyTable]) {
            expect(table.querySelector('.mwi-enh-profit-header, .mwi-enh-profit-cell')).toBeNull();
        }
    });
});

test('the order-book observer settles after the scroll marker is set, and unchanged repaints emit no mutations', async () => {
    const { container } = buildMarket({ askRows: 1 });
    feedBook('/items/iron_sword', 5, [14_000_000]);
    const repaint = vi.spyOn(column, 'repaint');
    column.repaint();
    await vi.advanceTimersByTimeAsync(500);
    const settledCount = repaint.mock.calls.length;
    expect(column._containerObserver).not.toBeNull();
    expect(container.querySelector('[data-mwi-listing-scroll]')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(repaint).toHaveBeenCalledTimes(settledCount);
    const observed = new MutationObserver(() => {});
    observed.observe(container, { childList: true, subtree: true, attributes: true });
    column.repaint();
    expect(observed.takeRecords()).toHaveLength(0);
    observed.disconnect();
    repaint.mockRestore();
});

test('disabling the column takes the scroll marker and shared styles with it', async () => {
    const { container, sellTable } = buildMarket({ askRows: 1 });
    feedBook('/items/iron_sword', 5, [14_000_000]);
    column.repaint();
    await vi.advanceTimersByTimeAsync(500);
    expect(sellTable.parentElement.hasAttribute('data-mwi-listing-scroll')).toBe(true);
    expect(sellTable.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(sellTable.querySelectorAll('.mwi-enh-profit-cell')).toHaveLength(1);
    expect(container.querySelector('.mwi-market-mobile-note')).toBeNull();
    column.disable();
    expect(document.querySelector('[data-mwi-listing-scroll]')).toBeNull();
    expect(document.getElementById('mwi-market-mobile-layout')).toBeNull();
});

describe('the per-item figures on hover', () => {
    const LOSS_LINE = 'Each one loses coins, so a faster enhancer loses more per hour.';
    const quoteOf = (candidate, bench) => ({
        ok: true,
        candidates: [candidate],
        bench,
        benchNote: bench === 'pro' ? 'pro rates' : null,
    });

    test.each([
        ['a loss', 'yours', 5_000_000, 3, '-5.20M', '0.33'],
        ['a gain', 'yours', 30_000_000, 3, '+18.80M', '0.33'],
        ['a Pro loss on a fast route', 'pro', 5_000_000, 42 / 3600, '-5.20M', '85.71'],
        ['a Pro gain on a route of hundreds of hours', 'pro', 30_000_000, 500, '+18.80M', '0.0020'],
    ])('%s', (_name, bench, price, hours, perItem, perHour) => {
        const figure = cellFigure(quoteOf(route({ hours }), bench), price);
        const { profit, profitPerHour } = figure.picked.result;

        expect(profit * (1 / figure.picked.route.hours)).toBeCloseTo(profitPerHour, 4);
        expect(figure.text).toBe(formatKMB(profitPerHour, 2));
        const lines = figure.title.split('\n');
        expect(lines.slice(0, 5)).toEqual([
            `Profit per item: ${perItem}`,
            `Items per hour: ${perHour}`,
            'Cost to make one: 10.00M',
            `Tax taken: ${formatKMB(price * MARKET_TAX, 2)}`,
            `Price: ${formatKMB(price, 2)} (${bench === 'pro' ? 'Pro' : 'Yours'})`,
        ]);
        expect(lines[5] === LOSS_LINE).toBe(profit < 0);
        expect(figure.title.includes(LOSS_LINE)).toBe(profit < 0);
    });

    test('a dash cell keeps its reason and gets no figures', () => {
        const figure = cellFigure({ ok: false, reason: 'No enhancing route could be fully priced' }, 5_000_000);
        expect(figure.title).toBe('No enhancing route could be fully priced');
    });

    test('a reused table follows a new price, the bench chip and new gear', () => {
        const { container, sellTable, buyTable } = buildMarket({ level: 7, askRows: 1 });
        const hover = () => sellTable.querySelector('.mwi-enh-profit-cell').title;
        const bidHover = () => buyTable.querySelector('.mwi-enh-profit-cell').title;
        feedBook('/items/iron_sword', 7, [30_000_000], [20_000_000]);
        column.processContainer(container);
        expect(hover()).toContain('Price: 30.00M (Yours)');
        expect(bidHover()).toContain('Price: 20.00M (Yours)');

        feedBook('/items/iron_sword', 7, [5_000_000]);
        column.processContainer(container);
        expect(hover()).toContain('Price: 5.00M (Yours)');
        expect(hover()).toContain(LOSS_LINE);

        column.flipBench();
        expect(hover()).toContain('(Pro)');
        column.flipBench();

        world.routes = routesFixture([route({ hours: 2 })]);
        world.experienceBonus = 0.5;
        dataManager.on.mock.calls.find(([event]) => event === 'items_updated')[1]();
        vi.advanceTimersByTime(100);
        expect(hover()).toContain('Items per hour: 0.50');
    });
});

describe('a tap on a phone', () => {
    const popover = () => document.querySelector('.mwi-tap-title');
    const touch = (on) => vi.stubGlobal('matchMedia', () => ({ matches: on }));
    const draw = () => {
        const market = buildMarket({ level: 5, askRows: 2 });
        feedBook('/items/iron_sword', 5, [30_000_000, 5_000_000]);
        column.processContainer(market.container);
        return [...market.sellTable.querySelectorAll('.mwi-enh-profit-cell')];
    };

    afterEach(() => vi.unstubAllGlobals());

    test('shows the cell title, one at a time, and a second tap closes it', () => {
        touch(true);
        const [first, second] = draw();
        first.click();
        expect(popover().textContent).toBe(first.title);
        second.click();
        expect(document.querySelectorAll('.mwi-tap-title')).toHaveLength(1);
        expect(popover().textContent).toBe(second.title);
        second.click();
        expect(popover()).toBeNull();
    });

    test.each([
        ['a press elsewhere', () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))],
        ['a tap on the popover', () => popover().click()],
        ['Escape', () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))],
        ['a page scroll', () => document.dispatchEvent(new Event('scroll'))],
        ['disable', () => column.disable()],
    ])('closes on %s', (_name, act) => {
        touch(true);
        draw()[0].click();
        expect(popover()).not.toBeNull();
        act();
        expect(popover()).toBeNull();
    });

    test('closes when a new book redraws the cell', async () => {
        touch(true);
        draw()[0].click();
        expect(popover()).not.toBeNull();
        feedBook('/items/iron_sword', 5, [31_000_000, 5_000_000]);
        column.repaint();
        await Promise.resolve();
        expect(popover()).toBeNull();
    });

    test('a mouse click opens nothing', () => {
        touch(false);
        const [cell] = draw();
        cell.click();
        expect(popover()).toBeNull();
        expect(cell.style.textDecoration).toBe('');
    });
});

describe('the Y/P bench switch', () => {
    const chipOf = (table) => table.querySelector('thead .mwi-enh-bench-chip');
    const cellText = (table) => table.querySelector('.mwi-enh-profit-cell').textContent;

    /** Routes that depend on who is enhancing: the pro bench is twice as fast */
    function routesByBench() {
        enhancementRouteCandidates.mockImplementation((hrid, level, params) =>
            routesFixture([route({ hours: params.paramsSource === 'pro' ? 1.5 : 3 })])
        );
    }

    afterEach(() => {
        enhancementRouteCandidates.mockReset();
        enhancementRouteCandidates.mockImplementation(() => world.routes);
    });

    test('defaults to Y: your own params, a Y chip on both headers, no pro bench in the hover', () => {
        routesByBench();
        const { container, sellTable, buyTable } = buildMarket({ askRows: 1 });
        feedBook('/items/iron_sword', 5, [25_000_000], [24_000_000]);
        column.processContainer(container);
        for (const table of [sellTable, buyTable]) {
            expect(chipOf(table).textContent).toBe('Y');
            expect(chipOf(table).title).toMatch(/^Yours: .*Click for Pro/);
        }
        expect(enhancementRouteCandidates.mock.calls.at(-1)[2].enhancingLevel).toBe(100);
        expect(getProRatesParams).not.toHaveBeenCalledWith();
        expect(sellTable.querySelector('.mwi-enh-profit-cell').title).not.toMatch(/Bench:/);
        expect(sellTable.querySelector('.mwi-enh-profit-cell').title).toMatch(/Your enhancing stats/);
    });

    test('pressing the chip flips to P: pro params, recomputed figures, a filled chip, the bench named', () => {
        routesByBench();
        const { container, sellTable, buyTable } = buildMarket({ askRows: 1 });
        feedBook('/items/iron_sword', 5, [25_000_000], [24_000_000]);
        column.processContainer(container);
        const yoursText = cellText(sellTable);
        expect(yoursText).toBe(figure(25_000_000, route({ hours: 3 })));

        chipOf(sellTable).click();

        expect(column.bench).toBe('pro');
        expect(storage.set).toHaveBeenCalledWith(BENCH_STORAGE_KEY, 'pro', 'settings');
        expect(enhancementRouteCandidates.mock.calls.at(-1)[2].paramsSource).toBe('pro');
        for (const table of [sellTable, buyTable]) {
            expect(chipOf(table).textContent).toBe('P');
            expect(chipOf(table).style.background).toBeTruthy();
            expect(chipOf(table).title).toMatch(/^Pro: enhancing 145.*not yours\. Click for yours/);
        }
        expect(cellText(sellTable)).toBe(figure(25_000_000, route({ hours: 1.5 })));
        expect(cellText(sellTable)).not.toBe(yoursText);
        const hover = sellTable.querySelector('.mwi-enh-profit-cell').title;
        expect(hover).toMatch(/Bench: pro rates/);
        expect(hover).toMatch(/not yours/);
        expect(hover).not.toMatch(/Your enhancing stats/);
        // The figure keeps its profit color
        expect(sellTable.querySelector('.mwi-enh-profit-cell').style.color).toBeTruthy();
    });

    test('flipping back shows the Yours figure again, not a held pro one', () => {
        routesByBench();
        const { container, sellTable } = buildMarket({ askRows: 1 });
        feedBook('/items/iron_sword', 5, [25_000_000]);
        column.processContainer(container);
        const yoursText = cellText(sellTable);
        chipOf(sellTable).click();
        chipOf(sellTable).click();
        expect(column.bench).toBe('yours');
        expect(storage.set).toHaveBeenLastCalledWith(BENCH_STORAGE_KEY, 'yours', 'settings');
        expect(cellText(sellTable)).toBe(yoursText);
        expect(chipOf(sellTable).textContent).toBe('Y');
    });

    test('the quote cache tells the benches apart even when their numbers are identical', () => {
        // The pro bench reports exactly the player's numbers: only the label and the choice differ
        const same = {
            enhancingLevel: 100,
            houseLevel: 4,
            toolBonus: 10,
            speedBonus: 20,
            teas: {},
            experienceBonus: 0,
        };
        getProRatesParams.mockReturnValue({ ...same, paramsSource: 'pro' });
        const yoursSig = column.paramsSignature({ ...same });
        column.bench = 'pro';
        expect(column.paramsSignature({ ...same, paramsSource: 'pro' })).not.toBe(yoursSig);
        const proQuote = column.getQuote('/items/iron_sword', 5);
        column.bench = 'yours';
        const yoursQuote = column.getQuote('/items/iron_sword', 5);
        expect(proQuote.bench).toBe('pro');
        expect(yoursQuote.bench).toBe('yours');
        expect(proQuote.benchNote).toMatch(/not yours/);
        expect(yoursQuote.benchNote).toBeNull();
    });

    test('the saved choice is read when the column starts', async () => {
        column.disable();
        world.stored = 'pro';
        column.initialize();
        await vi.advanceTimersByTimeAsync(0);
        expect(column.bench).toBe('pro');
    });

    test('a press made before the saved choice loads wins over it', async () => {
        column.disable();
        world.stored = 'pro';
        column.initialize();
        column.setBench('pro');
        column.setBench('yours');
        await vi.advanceTimersByTimeAsync(0);
        expect(column.bench).toBe('yours');
    });

    test('the keyboard flips it too', () => {
        const { container, sellTable } = buildMarket({ askRows: 1 });
        feedBook('/items/iron_sword', 5, [25_000_000]);
        column.processContainer(container);
        chipOf(sellTable).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(column.bench).toBe('pro');
    });

    test('disabling the setting removes the switch and its listeners', () => {
        const { container, sellTable, buyTable } = buildMarket({ askRows: 1 });
        feedBook('/items/iron_sword', 5, [25_000_000], [24_000_000]);
        column.processContainer(container);
        const chip = chipOf(sellTable);
        const listener = vi.fn();
        column.onBenchChange(listener);
        world.settings.market_enhanceProfitPerHour = false;
        world.settingCallbacks[ENHANCE_PROFIT_SETTING](false);
        expect(document.querySelectorAll('.mwi-enh-bench-chip')).toHaveLength(0);
        expect(chipOf(sellTable)).toBeNull();
        expect(chipOf(buyTable)).toBeNull();
        // The detached chip no longer reaches the column
        chip.click();
        expect(document.querySelectorAll('.mwi-enh-bench-chip')).toHaveLength(0);
    });
});
