/* @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const world = vi.hoisted(() => ({
    settings: { market_enhanceProfitPerHour: true, market_enhanceProfitAllLevels: true, ironCow_enabled: false },
    itemDetails: { '/items/iron_sword': { enhancementCosts: [{ itemHrid: '/items/iron_bar', count: 1 }] } },
    routes: null,
    ironCowCharacter: false,
    prices: {},
    producers: {},
    craftCost: {},
    artisan: 0,
    stored: undefined,
    /** What the data manager kept of the latest order-book push; null before any */
    lastBooks: null,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => world.settings[key],
        onSettingChange: vi.fn(() => () => {}),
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
    getProRatesParams: () => ({
        paramsSource: 'pro',
        enhancingLevel: 140,
        houseLevel: 8,
        toolBonus: 20,
        speedBonus: 30,
        teas: {},
    }),
    getEnhancingParams: () => ({ enhancingLevel: 100, houseLevel: 4, toolBonus: 10, speedBonus: 20, teas: {} }),
}));
vi.mock('../../utils/enhancement-input-pricing.js', () => ({ pricingStamp: () => 'stamp' }));
vi.mock('../../utils/ironcow-valuation.js', () => ({ isIronCowCharacter: () => world.ironCowCharacter }));
// The real one reads the loadout store; its own wording is tested in action-context.running.test.js
vi.mock('../../utils/action-context.js', () => ({
    describeActionContextSource: (type) => ({ teas: `with your ${type} teas` }),
}));
vi.mock('../../utils/artisan-bonus.js', () => ({ getArtisanBonus: () => world.artisan }));
vi.mock('../../utils/production-index.js', () => ({
    findProducingAction: (hrid) => world.producers[hrid] || null,
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => world.prices[hrid] ?? null,
    getPricingMode: () => 'ask',
}));
vi.mock('../../utils/enhancement-pricing.js', () => ({
    getProductionCostDetailed: (hrid) => world.craftCost[hrid] || { cost: 0, partial: false },
}));

const { default: allLevels, parseDisplayedPrice, priceMatchesDisplay } = await import('./enhance-profit-all-levels.js');
const { default: column } = await import('./enhance-profit-column.js');
const { enhancementRouteCandidates } = await import('../enhancement/tooltip-enhancement.js');
const { default: dataManager } = await import('../../core/data-manager.js');
const { MARKET_TAX } = await import('../../utils/profit-constants.js');
const { formatKMB } = await import('../../utils/formatters.js');

function route(overrides = {}) {
    const hours = overrides.hours ?? 3;
    return {
        kind: 'protection',
        totalCost: 10_000_000,
        totalTime: hours * 3600,
        hours,
        attempts: 120,
        protections: 15,
        protectFrom: 5,
        mirrors: 0,
        expectedXp: 30_000,
        ...overrides,
    };
}

function priceCell(kind, price, button) {
    if (price === null) return `<td class="MarketplacePanel_${kind}__2g3gr"></td>`;
    return (
        `<td class="MarketplacePanel_${kind}__2g3gr"><div><div class="MarketplacePanel_price__q1"><span>${price}</span></div>` +
        `<div class="MarketplacePanel_actionButtonContainer__z"><button>${button}</button></div></div></td>`
    );
}

/** The "View All Enhancement Levels" summary table as the game draws it */
function buildSummary(rows, item = 'iron_sword') {
    const table = document.createElement('table');
    table.className = 'MarketplacePanel_itemSummaryTable__ab12';
    table.innerHTML =
        '<thead><tr><th class="MarketplacePanel_item__x">Item</th><th class="MarketplacePanel_bestAskPrice__y">Best Ask Price</th>' +
        '<th class="MarketplacePanel_bestBidPrice__z">Best Bid Price</th><th class="MarketplacePanel_viewAll__w">View All</th></tr></thead><tbody></tbody>';
    const tbody = table.querySelector('tbody');
    for (const { level, ask, bid } of rows) {
        const tr = document.createElement('tr');
        tr.innerHTML =
            `<td class="MarketplacePanel_item__x"><div class="Item_itemContainer__a"><div class="Item_item__b">` +
            `<div class="Item_iconContainer__c"><svg><use xlink:href="/static/media/items_sprite.svg#${item}"></use></svg></div>` +
            (level > 0 ? `<div class="Item_enhancementLevel__d">+${level}</div>` : '') +
            `</div></div></td>` +
            priceCell('bestAskPrice', ask, 'Buy') +
            priceCell('bestBidPrice', bid, 'Sell') +
            '<td class="MarketplacePanel_viewAll__w"><button>View All</button></td>';
        tbody.appendChild(tr);
    }
    document.body.appendChild(table);
    return table;
}

function feedBooks(itemHrid, byLevel) {
    const orderBooks = [];
    for (const [level, { ask, bid }] of Object.entries(byLevel)) {
        orderBooks[level] = {
            asks: ask === undefined ? [] : [{ price: ask, quantity: 1, listingId: 1 }],
            bids: bid === undefined ? [] : [{ price: bid, quantity: 1, listingId: 2 }],
        };
    }
    for (const [event, handler] of dataManager.on.mock.calls) {
        if (event === 'market_item_order_books_updated') handler({ marketItemOrderBooks: { itemHrid, orderBooks } });
    }
}

function lines(table, rowIndex, which) {
    const row = table.querySelectorAll('tbody tr')[rowIndex];
    return Array.from(row.querySelectorAll(`td[class*="best${which}Price"] .mwi-enh-all-lines > div`));
}

/** Figure the order-book cell shows for a price: the column's own fillCell */
function orderBookText(level, price) {
    const quote = column.getQuote('/items/iron_sword', level);
    const cell = document.createElement('td');
    column.fillCell(cell, quote, price);
    return { text: cell.textContent, title: cell.title, color: cell.style.color };
}

beforeEach(() => {
    world.settings.market_enhanceProfitPerHour = true;
    world.settings.market_enhanceProfitAllLevels = true;
    world.settings.ironCow_enabled = false;
    world.ironCowCharacter = false;
    world.routes = { pricesPartial: false, candidates: [route()] };
    world.prices = {};
    world.producers = {};
    world.craftCost = {};
    world.artisan = 0;
    world.stored = undefined;
    world.lastBooks = null;
    column.bench = 'yours';
    dataManager.on.mockClear();
    column.quoteCache.clear();
    vi.useFakeTimers();
    allLevels.initialize();
});

afterEach(() => {
    allLevels.disable();
    vi.useRealTimers();
    document.body.innerHTML = '';
});

describe('price helpers', () => {
    test('reads abbreviated prices with their precision', () => {
        expect(parseDisplayedPrice('440K')).toEqual({ value: 440_000, half: 500 });
        expect(parseDisplayedPrice('1.2M')).toEqual({ value: 1_200_000, half: 50_000 });
        expect(parseDisplayedPrice('5,000')).toEqual({ value: 5000, half: 0.5 });
        expect(parseDisplayedPrice('')).toBeNull();
        expect(parseDisplayedPrice('abc')).toBeNull();
    });

    test('an exact price must lie within the rounding interval of the text', () => {
        const m = (exact, text) => priceMatchesDisplay(exact, parseDisplayedPrice(text));
        expect(m(24_000_000, '25M')).toBe(false);
        expect(m(24_960_000, '25M')).toBe(true);
        expect(m(1_249_000, '1.2M')).toBe(true);
        expect(m(1_260_000, '1.2M')).toBe(false);
        expect(m(24_500_000, '24.5M')).toBe(true);
        expect(m(24_560_000, '24.5M')).toBe(false);
        expect(m(392_400_000_000, '392B')).toBe(true);
        expect(m(5000, '5,000')).toBe(true);
        expect(m(5001, '5,000')).toBe(false);
        expect(m(undefined, '440K')).toBe(false);
    });

    test('a cached price a rounding step away from the shown one draws a dash', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: '24.5M' }]);
        feedBooks('/items/iron_sword', { 5: { ask: 24_000_000, bid: 24_560_000 } });
        allLevels.repaint();
        expect(lines(table, 0, 'Ask')[0].textContent).toBe('—');
        expect(lines(table, 0, 'Bid')[0].textContent).toBe('—');
    });

    test('a changed Exp/h redraws the second line title', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        expect(lines(table, 0, 'Ask')[0].title).toMatch(/Exp\/h: 10\.00K/);
        world.routes = { pricesPartial: false, candidates: [route({ expectedXp: 60_000 })] };
        column.quoteCache.clear();
        allLevels.repaint();
        expect(lines(table, 0, 'Ask')[0].title).toMatch(/Exp\/h: 20\.00K/);
    });
});

describe('enhanced levels', () => {
    test('both prices present: each cell gets its own figure, equal to the order-book cell', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: '24.1M' }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000, bid: 24_100_000 } });
        allLevels.repaint();

        const [ask] = lines(table, 0, 'Ask');
        const [bid] = lines(table, 0, 'Bid');
        const askBook = orderBookText(5, 25_000_000);
        const bidBook = orderBookText(5, 24_100_000);
        const askProfit = 25_000_000 * (1 - MARKET_TAX) - 10_000_000;
        expect(ask.textContent).toBe(`${askBook.text}/h · +${formatKMB(askProfit, 2)}`);
        expect(bid.textContent.startsWith(`${bidBook.text}/h · `)).toBe(true);
        expect(ask.title).toBe(askBook.title);
        expect(bid.title).toBe(bidBook.title);
        expect(ask.style.color).toBeTruthy();
        expect(ask.textContent).not.toBe(bid.textContent);
    });

    test('a losing price is colored as a loss and shows a signed net', () => {
        const table = buildSummary([{ level: 5, ask: '5M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 5_000_000 } });
        allLevels.repaint();
        const [ask] = lines(table, 0, 'Ask');
        expect(ask.textContent).toContain('-');
        expect(ask.style.color).toBe(orderBookText(5, 5_000_000).color);
        expect(ask.textContent).not.toContain('+');
    });

    test('ask only: the empty bid cell is untouched', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        expect(lines(table, 0, 'Ask')).toHaveLength(1);
        expect(lines(table, 0, 'Bid')).toHaveLength(0);
    });

    test('bid only: the empty ask cell is untouched', () => {
        const table = buildSummary([{ level: 5, ask: null, bid: '24M' }]);
        feedBooks('/items/iron_sword', { 5: { bid: 24_000_000 } });
        allLevels.repaint();
        expect(lines(table, 0, 'Ask')).toHaveLength(0);
        expect(lines(table, 0, 'Bid')).toHaveLength(1);
    });

    test('no rows: nothing happens', () => {
        const table = buildSummary([]);
        feedBooks('/items/iron_sword', {});
        allLevels.repaint();
        expect(table.querySelectorAll('.mwi-enh-all-lines')).toHaveLength(0);
    });

    test('a book that does not match the shown price draws a dash, not a figure', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 31_000_000 } });
        allLevels.repaint();
        expect(lines(table, 0, 'Ask')[0].textContent).toBe('—');
    });

    test('no book loaded yet draws nothing', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        allLevels.repaint();
        expect(table.querySelectorAll('.mwi-enh-all-lines')).toHaveLength(0);
    });

    test('an unpriced route is a dash with the reason in the title', () => {
        world.routes = { pricesPartial: true, candidates: [] };
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        const [ask] = lines(table, 0, 'Ask');
        expect(ask.textContent).toBe('—');
        expect(ask.title).toMatch(/no market price/);
    });

    test('a non-enhanceable item gets nothing', () => {
        world.itemDetails['/items/rock'] = { enhancementCosts: [] };
        const table = buildSummary([{ level: 3, ask: '25M', bid: null }], 'rock');
        feedBooks('/items/rock', { 3: { ask: 25_000_000 } });
        allLevels.repaint();
        expect(table.querySelectorAll('.mwi-enh-all-lines')).toHaveLength(0);
    });
});

describe('a tap on a phone', () => {
    afterEach(() => vi.unstubAllGlobals());

    test('shows a line title and closes on disable', () => {
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        const [line] = lines(table, 0, 'Ask');
        line.click();
        expect(document.querySelector('.mwi-tap-title').textContent).toBe(line.title);
        allLevels.disable();
        expect(document.querySelector('.mwi-tap-title')).toBeNull();
    });
});

describe('the +0 row', () => {
    const SWORD = '/items/iron_sword';

    function craftable({ one = 590_000, bestSteps = 1 } = {}) {
        world.producers[SWORD] = {
            action: { type: '/action_types/crafting', inputItems: [{ itemHrid: '/items/iron_bar', count: 1 }] },
            output: { count: 1 },
        };
        world.prices['/items/iron_bar'] = one;
        world.craftCost[SWORD] = { cost: one, partial: false };
        if (bestSteps > 1) {
            // a second input that nothing prices, crafted from its own recipe
            world.producers[SWORD].action.inputItems.push({ itemHrid: '/items/rare_gem', count: 1 });
            world.producers['/items/rare_gem'] = {
                action: { type: '/action_types/crafting', inputItems: [] },
                output: {},
            };
            world.craftCost[SWORD] = { cost: 560_000, partial: false };
        }
    }

    test('craftable and cheaper than the ask: green, one line when the chain is one step', () => {
        craftable();
        const table = buildSummary([{ level: 0, ask: '640K', bid: '600K' }]);
        feedBooks(SWORD, { 0: { ask: 640_000, bid: 600_000 } });
        allLevels.repaint();
        const ask = lines(table, 0, 'Ask');
        expect(ask).toHaveLength(1);
        expect(ask[0].textContent).toBe(`craft ${formatKMB(590_000, 2)} (1 step)`);
        expect(ask[0].style.color).toBe('#047857');
        expect(lines(table, 0, 'Bid')).toHaveLength(0);
    });

    test('craftable but dearer than the ask: red', () => {
        craftable({ one: 700_000 });
        const table = buildSummary([{ level: 0, ask: '640K', bid: null }]);
        feedBooks(SWORD, { 0: { ask: 640_000 } });
        allLevels.repaint();
        expect(lines(table, 0, 'Ask')[0].style.color).toBe('#f87171');
    });

    test('a multi-step chain adds the best line with its step count', () => {
        craftable({ bestSteps: 2 });
        world.prices['/items/iron_bar'] = 590_000;
        world.prices['/items/rare_gem'] = null;
        // the one-step line cannot price the gem; the best line can
        const table = buildSummary([{ level: 0, ask: '640K', bid: null }]);
        feedBooks(SWORD, { 0: { ask: 640_000 } });
        allLevels.repaint();
        const ask = lines(table, 0, 'Ask');
        expect(ask).toHaveLength(2);
        expect(ask[0].textContent).toBe('craft —');
        expect(ask[1].textContent).toBe(`best ${formatKMB(560_000, 2)} (2 steps)`);
        expect(ask[1].style.color).toBe('#047857');
        expect(ask[1].title).toContain('craft-or-buy chain, with your /action_types/crafting teas\n');
    });

    test('uncraftable base: no lines', () => {
        const table = buildSummary([{ level: 0, ask: '640K', bid: '600K' }]);
        feedBooks(SWORD, { 0: { ask: 640_000, bid: 600_000 } });
        allLevels.repaint();
        expect(table.querySelectorAll('.mwi-enh-all-lines')).toHaveLength(0);
    });

    test('an unpriced input is a dash with the reason', () => {
        craftable();
        world.prices['/items/iron_bar'] = null;
        const table = buildSummary([{ level: 0, ask: '640K', bid: null }]);
        feedBooks(SWORD, { 0: { ask: 640_000 } });
        allLevels.repaint();
        const [line] = lines(table, 0, 'Ask');
        expect(line.textContent).toBe('craft —');
        expect(line.title).toMatch(/no market price/);
    });

    test('the Artisan bonus trims the input counts', () => {
        craftable({ one: 1_000_000 });
        world.artisan = 0.1;
        const table = buildSummary([{ level: 0, ask: '1.2M', bid: null }]);
        feedBooks(SWORD, { 0: { ask: 1_200_000 } });
        allLevels.repaint();
        const [line] = lines(table, 0, 'Ask');
        expect(line.textContent).toBe(`craft ${formatKMB(900_000, 2)} (1 step)`);
        expect(line.title).toContain('direct inputs, bought, with your /action_types/crafting teas\n');
    });
});

describe('redraw and teardown', () => {
    test('a price change redraws the line', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        const before = lines(table, 0, 'Ask')[0].textContent;
        table.querySelector('[class*="MarketplacePanel_price"] span').textContent = '30M';
        feedBooks('/items/iron_sword', { 5: { ask: 30_000_000 } });
        vi.advanceTimersByTime(100);
        expect(lines(table, 0, 'Ask')).toHaveLength(1);
        expect(lines(table, 0, 'Ask')[0].textContent).not.toBe(before);
    });

    test('changed enhancing parameters (new routes) redraw on the next pass', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        const before = lines(table, 0, 'Ask')[0].textContent;
        world.routes = { pricesPartial: false, candidates: [route({ totalCost: 20_000_000, hours: 2 })] };
        column.quoteCache.clear();
        allLevels.repaint();
        expect(lines(table, 0, 'Ask')[0].textContent).not.toBe(before);
    });

    test('React replacing the cell contents is redrawn, not doubled', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        table.querySelector('td[class*="bestAskPrice"] .mwi-enh-all-lines').remove();
        allLevels.repaint();
        allLevels.repaint();
        expect(lines(table, 0, 'Ask')).toHaveLength(1);
    });

    test('setting off draws nothing and removes every node', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: '24M' }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000, bid: 24_000_000 } });
        allLevels.repaint();
        expect(table.querySelectorAll('.mwi-enh-all-lines')).toHaveLength(2);
        world.settings.market_enhanceProfitAllLevels = false;
        allLevels.disable();
        expect(table.querySelectorAll('.mwi-enh-all-lines')).toHaveLength(0);
        expect(table.hasAttribute('data-mwi-enh-all')).toBe(false);
        allLevels.initialize();
        expect(table.querySelectorAll('.mwi-enh-all-lines')).toHaveLength(0);
    });

    test('the parent setting off removes the lines too', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        world.settings.market_enhanceProfitPerHour = false;
        allLevels.repaint();
        expect(table.querySelectorAll('.mwi-enh-all-lines')).toHaveLength(0);
    });

    test('Iron Cow draws nothing', () => {
        world.ironCowCharacter = true;
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        expect(table.querySelectorAll('.mwi-enh-all-lines')).toHaveLength(0);
    });
});

describe('switched on with an order book already open', () => {
    const lastPush = () => {
        const orderBooks = [];
        orderBooks[5] = { asks: [{ price: 25_000_000, quantity: 1, listingId: 1 }], bids: [] };
        return { marketItemOrderBooks: { itemHrid: '/items/iron_sword', orderBooks } };
    };

    test('the open summary is drawn from the data manager, with no new push', () => {
        allLevels.disable();
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        world.lastBooks = lastPush();
        allLevels.initialize();
        vi.advanceTimersByTime(100);
        expect(lines(table, 0, 'Ask')).toHaveLength(1);
    });

    test('with no push ever seen, nothing is drawn', () => {
        allLevels.disable();
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        allLevels.initialize();
        vi.advanceTimersByTime(100);
        expect(lines(table, 0, 'Ask')).toHaveLength(0);
    });

    test('a book kept for another item draws nothing on this table', () => {
        allLevels.disable();
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        const push = lastPush();
        push.marketItemOrderBooks.itemHrid = '/items/other';
        world.lastBooks = push;
        allLevels.initialize();
        vi.advanceTimersByTime(100);
        expect(lines(table, 0, 'Ask')).toHaveLength(0);
    });
});

describe('the shared Y/P switch', () => {
    const chip = (table) => table.querySelector('thead .mwi-enh-bench-chip');

    function proFaster() {
        enhancementRouteCandidates.mockImplementation((hrid, level, params) => ({
            pricesPartial: false,
            candidates: [route({ hours: params.paramsSource === 'pro' ? 1.5 : 3 })],
        }));
    }

    afterEach(() => {
        enhancementRouteCandidates.mockReset();
        enhancementRouteCandidates.mockImplementation(() => world.routes);
    });

    test('a Y chip sits in the Best Ask Price header and the lines use your bench', () => {
        proFaster();
        const table = buildSummary([{ level: 5, ask: '25M', bid: '24M' }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000, bid: 24_000_000 } });
        allLevels.repaint();
        expect(chip(table).textContent).toBe('Y');
        expect(chip(table).closest('th').className).toMatch(/bestAskPrice/);
        expect(table.querySelectorAll('.mwi-enh-bench-chip')).toHaveLength(1);
        expect(lines(table, 0, 'Ask')[0].textContent).not.toMatch(/· P$/);
    });

    test('pressing the chip switches the lines to the pro bench, and says so on hover', () => {
        proFaster();
        const table = buildSummary([{ level: 5, ask: '25M', bid: '24M' }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000, bid: 24_000_000 } });
        allLevels.repaint();
        const before = lines(table, 0, 'Ask')[0].textContent;

        chip(table).click();
        vi.advanceTimersByTime(100);

        expect(chip(table).textContent).toBe('P');
        expect(table.querySelectorAll('.mwi-enh-bench-chip')).toHaveLength(1);
        const ask = lines(table, 0, 'Ask')[0];
        const bid = lines(table, 0, 'Bid')[0];
        expect(ask.textContent).not.toBe(before);
        expect(ask.textContent).toMatch(/· P$/);
        expect(bid.textContent).toMatch(/· P$/);
        expect(ask.title).toMatch(/Bench: pro rates/);
        // Same switch state as the order book: its cell for the same price shows the same figure
        expect(orderBookText(5, 25_000_000).text).toBe(ask.textContent.split('/h')[0]);

        chip(table).click();
        vi.advanceTimersByTime(100);
        expect(lines(table, 0, 'Ask')[0].textContent).toBe(before);
        expect(chip(table).textContent).toBe('Y');
    });

    test('flipping the order-book switch redraws the levels list too', () => {
        proFaster();
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        column.flipBench();
        vi.advanceTimersByTime(100);
        expect(lines(table, 0, 'Ask')[0].textContent).toMatch(/· P$/);
        expect(chip(table).textContent).toBe('P');
    });

    test('a table with only the +0 row gets no chip', () => {
        const table = buildSummary([{ level: 0, ask: '1.2M', bid: null }]);
        feedBooks('/items/iron_sword', { 0: { ask: 1_200_000 } });
        allLevels.repaint();
        expect(table.querySelectorAll('.mwi-enh-bench-chip')).toHaveLength(0);
    });

    test('turning the setting off removes the chip, and the old chip does nothing', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        const old = chip(table);
        allLevels.disable();
        expect(table.querySelectorAll('.mwi-enh-bench-chip')).toHaveLength(0);
        old.click();
        vi.advanceTimersByTime(100);
        expect(table.querySelectorAll('.mwi-enh-all-lines')).toHaveLength(0);
        allLevels.initialize();
    });

    test('turning the setting off leaves the order-book Profit/h chips alone', () => {
        const table = buildSummary([{ level: 5, ask: '25M', bid: null }]);
        feedBooks('/items/iron_sword', { 5: { ask: 25_000_000 } });
        allLevels.repaint();
        // An order-book header outside the summary table carries the same chip class
        const orderBookHeader = document.createElement('th');
        orderBookHeader.className = 'mwi-enh-profit-header';
        const orderBookChip = document.createElement('span');
        orderBookChip.className = 'mwi-enh-bench-chip';
        orderBookHeader.appendChild(orderBookChip);
        document.body.appendChild(orderBookHeader);

        allLevels.disable();

        expect(table.querySelectorAll('.mwi-enh-bench-chip')).toHaveLength(0);
        expect(orderBookHeader.contains(orderBookChip)).toBe(true);
        orderBookHeader.remove();
        allLevels.initialize();
    });
});
