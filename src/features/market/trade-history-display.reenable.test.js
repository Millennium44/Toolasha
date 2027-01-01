/**
 * @vitest-environment happy-dom
 *
 * Trade History Display — switching the setting off removes the "Last: Buy … | Sell …" box, and switching
 * it back on used to leave the open order book without one until the player pressed Refresh: the display's
 * only input is the order-book push, and none arrives on a re-enable. The data manager keeps the last push,
 * so a start draws from it.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const bus = vi.hoisted(() => ({ handlers: {}, last: null }));
const historyState = vi.hoisted(() => ({
    ready: true,
    initialize: null,
    prices: { buy: 584, sell: 600 },
    adopted: new Set(),
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, handler) => {
            (bus.handlers[event] ??= []).push(handler);
        },
        off: (event, handler) => {
            bus.handlers[event] = (bus.handlers[event] || []).filter((h) => h !== handler);
        },
        getLastOrderBooks: () => bus.last,
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: () => 'instant',
        onSettingChange: () => () => {},
        COLOR_PROFIT: 'green',
        COLOR_LOSS: 'red',
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {} },
}));

vi.mock('./trade-history.js', () => ({
    default: {
        getHistory: () => historyState.prices,
        isReady: () => historyState.ready,
        initialize: () => historyState.initialize(),
        onAdopted: (callback) => {
            historyState.adopted.add(callback);
            return () => historyState.adopted.delete(callback);
        },
    },
}));

const tradeHistoryDisplay = (await import('./trade-history-display.js')).default;

const CHEESE_BOOK = {
    marketItemOrderBooks: {
        itemHrid: '/items/cheese',
        orderBooks: [{ asks: [{ price: 590 }], bids: [{ price: 580 }] }],
    },
};

/** The game's own side of an open order book */
function drawOpenOrderBook() {
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketNavButtonContainer__d"><button>Refresh</button></div>
    `;
}

/** What the websocket hook does: the data manager remembers the push, then tells whoever listens */
function pushBook(book) {
    bus.last = book;
    [...(bus.handlers.market_item_order_books_updated || [])].forEach((handler) => handler(book));
}

/** A history load the test finishes by hand */
function slowHistoryLoad() {
    historyState.ready = false;
    const control = {};
    historyState.initialize = () =>
        new Promise((resolve) => {
            control.finish = () => {
                historyState.ready = true;
                resolve();
            };
        });
    return control;
}

const chip = () => document.querySelector('.mwi-trade-history');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the trade history box after the setting is switched off and on', () => {
    beforeEach(() => {
        bus.handlers = {};
        bus.last = null;
        historyState.ready = true;
        historyState.initialize = async () => {};
        drawOpenOrderBook();
    });

    afterEach(() => {
        tradeHistoryDisplay.disable();
        document.body.innerHTML = '';
    });

    test('switching it back on redraws the box on the open order book, with no new push', async () => {
        tradeHistoryDisplay.initialize();
        pushBook(CHEESE_BOOK);
        expect(chip().textContent).toContain('584');

        tradeHistoryDisplay.disable();
        expect(chip()).toBeNull();

        tradeHistoryDisplay.initialize();
        await flush();

        expect(chip()).not.toBeNull();
        expect(chip().textContent).toContain('584');
    });

    test('a book that arrived while it was off is the one drawn on the way back on', async () => {
        tradeHistoryDisplay.initialize();
        pushBook(CHEESE_BOOK);
        tradeHistoryDisplay.disable();

        pushBook({
            marketItemOrderBooks: { itemHrid: '/items/milk', orderBooks: [{ asks: [{ price: 50 }], bids: [] }] },
        });
        tradeHistoryDisplay.initialize();
        await flush();

        expect(tradeHistoryDisplay.currentItemHrid).toBe('/items/milk');
        expect(chip()).not.toBeNull();
    });

    test('started with no book ever pushed, or none open on screen, draws nothing', async () => {
        tradeHistoryDisplay.initialize();
        await flush();
        expect(chip()).toBeNull();

        tradeHistoryDisplay.disable();
        bus.last = CHEESE_BOOK;
        document.body.innerHTML = '';
        tradeHistoryDisplay.initialize();
        await flush();
        expect(chip()).toBeNull();
    });

    test('with the history not loaded yet (off at login), it waits for the load and then draws', async () => {
        const load = slowHistoryLoad();
        bus.last = CHEESE_BOOK;

        tradeHistoryDisplay.initialize();
        await flush();
        expect(chip()).toBeNull();

        load.finish();
        await flush();
        expect(chip()).not.toBeNull();
    });

    test('switched off again while the history loads, nothing is drawn afterwards', async () => {
        const load = slowHistoryLoad();
        bus.last = CHEESE_BOOK;

        tradeHistoryDisplay.initialize();
        tradeHistoryDisplay.disable();
        load.finish();
        await flush();

        expect(chip()).toBeNull();
        expect(tradeHistoryDisplay.currentItemHrid).toBeNull();
        expect(bus.handlers.market_item_order_books_updated).toHaveLength(0);
    });
});

describe('a new push for the item already on screen', () => {
    const bookAt = (ask, bid) => ({
        marketItemOrderBooks: {
            itemHrid: '/items/cheese',
            orderBooks: [{ asks: [{ price: ask }], bids: [{ price: bid }] }],
        },
    });
    const buySpan = () => [...chip().querySelectorAll('span')].find((el) => el.textContent.startsWith('Buy'));

    beforeEach(() => {
        bus.handlers = {};
        bus.last = null;
        drawOpenOrderBook();
        historyState.prices = { buy: 584, sell: 600 };
        tradeHistoryDisplay.initialize();
        pushBook(bookAt(590, 580));
    });

    afterEach(() => {
        tradeHistoryDisplay.disable();
        historyState.prices = { buy: 584, sell: 600 };
        document.body.innerHTML = '';
    });

    test('redraws the colors when the top prices moved', () => {
        expect(buySpan().style.color).toBe('red');
        pushBook(bookAt(570, 560));
        expect(buySpan().style.color).toBe('green');
    });

    test('shows the price of a trade made since the box was drawn', () => {
        historyState.prices.buy = 590;
        pushBook(bookAt(590, 580));
        expect(buySpan().textContent).toBe('Buy 590');
    });

    test('shows the price a sync pull brought, with no push, until it is switched off', () => {
        historyState.prices = { buy: 571, sell: 600 };
        historyState.adopted.forEach((callback) => callback());
        expect(buySpan().textContent).toBe('Buy 571');

        tradeHistoryDisplay.disable();
        expect(historyState.adopted.size).toBe(0);
    });

    test('leaves the box alone when nothing it shows moved', () => {
        const drawn = chip();
        pushBook(bookAt(590, 580));
        expect(chip()).toBe(drawn);
    });
});
