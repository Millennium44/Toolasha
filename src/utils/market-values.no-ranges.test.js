/**
 * The game's price ranges switched off for a whole server (live, 2026-12-27), on that server's own order books.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    buildEnhancedOrderBooksNoRanges,
    buildOrderBooksNoRanges,
    buildOrderBooksNoValueYet,
    buildOrderBooksUpdated,
} from '../__fixtures__/wire/market.js';

const mocks = vi.hoisted(() => ({ payload: null, handlers: new Map(), items: {} }));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getMarketItemValues: () => mocks.payload,
        on: (event, handler) => mocks.handlers.set(event, handler),
        getItemDetails: (hrid) => mocks.items[hrid] ?? null,
    },
}));

import * as marketValues from './market-values.js';

const {
    clampToBand,
    reconcileBook,
    refreshMarketValues,
    marketValuesMissing,
    getMarketValuesEpoch,
    setTradedAverageSource,
    _resetMarketValues,
} = marketValues;

const CHEESE = '/items/cheese';
const MILK = '/items/milk';
const SPEAR = '/items/furious_spear_refined';

/** An order book arriving the way the game sends it */
const applyOrderBookBands = (message) => mocks.handlers.get('market_item_order_books_updated')(message);
const goOff = () => applyOrderBookBands(buildOrderBooksNoRanges());
/** @param {Object} byKey - `hrid:level` -> average paid */
const trades = (byKey) => setTradedAverageSource((hrid, level) => byKey[`${hrid}:${level}`] ?? null);

beforeEach(() => {
    mocks.payload = { marketValuesVersion: 1, marketItemValues: { [CHEESE]: { 0: 1000 }, [MILK]: { 0: 50 } } };
    mocks.items = {};
    refreshMarketValues(0);
});
afterEach(() => {
    _resetMarketValues();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('knowing whether the ranges are on', () => {
    test('a book with neither band key switches them off for every item; one with both switches them back on', () => {
        expect(clampToBand(5000, CHEESE)).toBe(1104);
        goOff();
        expect(marketValues.areTradableRangesOff()).toBe(true);
        expect(clampToBand(5000, CHEESE)).toBe(5000);
        expect(clampToBand(1, CHEESE)).toBe(1);

        const back = buildOrderBooksUpdated();
        back.marketItemOrderBooks.itemHrid = MILK;
        applyOrderBookBands(back);
        expect(marketValues.areTradableRangesOff()).toBe(false);
        expect(clampToBand(5000, CHEESE)).toBe(1104);

        goOff();
        expect(clampToBand(5000, CHEESE)).toBe(5000);
    });

    test('the thin enhanced book (null levels, empty sides) says so too', () => {
        applyOrderBookBands(buildEnhancedOrderBooksNoRanges());
        expect(clampToBand(5000, CHEESE)).toBe(5000);
    });

    test('each flip moves the epoch, and a book repeating what is known does not', () => {
        const start = getMarketValuesEpoch();
        goOff();
        const off = getMarketValuesEpoch();
        expect(off).toBeGreaterThan(start);
        goOff();
        expect(getMarketValuesEpoch()).toBe(off);
        applyOrderBookBands(buildOrderBooksNoValueYet());
        expect(getMarketValuesEpoch()).toBeGreaterThan(off);
    });

    test('an item with no value yet carries its keys at 0, which is on', () => {
        applyOrderBookBands(buildOrderBooksNoValueYet());
        expect(marketValues.areTradableRangesOff()).toBe(false);
        // Its own 0 bounds say nothing, so the computed range stands
        expect(clampToBand(5000, CHEESE)).toBe(1104);
    });

    test('a malformed message changes nothing, in either state', () => {
        const books = buildOrderBooksNoRanges().marketItemOrderBooks;
        const malformed = [
            undefined,
            {},
            { marketItemOrderBooks: null },
            { marketItemOrderBooks: { itemHrid: MILK } },
            { marketItemOrderBooks: { itemHrid: MILK, orderBooks: null } },
            { marketItemOrderBooks: { itemHrid: MILK, orderBooks: [] } },
            { marketItemOrderBooks: { orderBooks: books.orderBooks } },
            { marketItemOrderBooks: { ...books, priceBandMins: [1] } },
            { marketItemOrderBooks: { ...books, priceBandMins: null, priceBandMaxs: null } },
        ];
        for (const message of malformed) applyOrderBookBands(message);
        expect(marketValues.areTradableRangesOff()).toBe(false);
        goOff();
        for (const message of malformed) applyOrderBookBands(message);
        expect(marketValues.areTradableRangesOff()).toBe(true);
    });

    test('a band pushed minutes earlier stops bounding when the ranges go off, and does not return with them', () => {
        applyOrderBookBands(buildOrderBooksUpdated());
        expect(clampToBand(5000, CHEESE)).toBe(584);
        goOff();
        expect(clampToBand(5000, CHEESE)).toBe(5000);
        const back = buildOrderBooksUpdated();
        back.marketItemOrderBooks.itemHrid = MILK;
        applyOrderBookBands(back);
        expect(clampToBand(5000, CHEESE)).toBe(1104);
    });

    test('a price of 0 or below is still no price', () => {
        goOff();
        expect(clampToBand(0, CHEESE)).toBeNull();
        expect(clampToBand(-1, CHEESE)).toBeNull();
        expect(clampToBand(null, CHEESE)).toBeNull();
    });
});

describe('the state a session starts with', () => {
    test('a stored "off" prices the first figures as off, and moves the epoch', () => {
        const start = getMarketValuesEpoch();
        expect(marketValues.adoptStoredRangeState(true, Date.now() - 1000)).toBe(true);
        expect(clampToBand(5000, CHEESE)).toBe(5000);
        expect(getMarketValuesEpoch()).toBeGreaterThan(start);
    });

    test('a book this page read beats an older record, and a newer record beats the book', () => {
        const seenAt = new Date('2026-12-27T23:20:00Z').getTime();
        vi.useFakeTimers();
        vi.setSystemTime(seenAt);
        goOff();
        vi.setSystemTime(seenAt + 1000);
        expect(marketValues.adoptStoredRangeState(false, seenAt - 1)).toBe(false);
        expect(marketValues.areTradableRangesOff()).toBe(true);
        expect(marketValues.adoptStoredRangeState(false, seenAt + 1)).toBe(true);
        expect(marketValues.areTradableRangesOff()).toBe(false);
        // Stamped by a clock that was ahead: not news
        expect(marketValues.adoptStoredRangeState(true, Date.now() + 60_000)).toBe(false);
    });

    test('a record that is not one is ignored', () => {
        expect(marketValues.adoptStoredRangeState('yes', 5)).toBe(false);
        expect(marketValues.adoptStoredRangeState(true, undefined)).toBe(false);
        expect(marketValues.areTradableRangesOff()).toBe(false);
    });
});

describe('valuing a book while the ranges are off', () => {
    test('two close sides are taken as they are, wherever the old value map stood', () => {
        goOff();
        trades({ [`${MILK}:0`]: 20 });
        expect(reconcileBook(84, 72, MILK)).toEqual({ ask: 84, bid: 72, askSource: 'book', bidSource: 'book' });
    });

    test('a lone silly ask is held near what was really paid, and stays a book price', () => {
        goOff();
        trades({ [`${CHEESE}:0`]: 1000 });
        const { ask, askSource } = reconcileBook(1_000_000_000, null, CHEESE);
        expect(ask).toBeGreaterThan(1700);
        expect(ask).toBeLessThan(1900);
        expect(askSource).toBe('book');
        // The same beside a real bid far below it, which is left alone
        const both = reconcileBook(1_000_000_000, 990, CHEESE);
        expect(both.ask).toBe(ask);
        expect(both.bid).toBe(990);
    });

    test('with no recent trades the quote stands: a price is never invented', () => {
        goOff();
        expect(reconcileBook(1_000_000_000, 990, CHEESE)).toMatchObject({ ask: 1_000_000_000, bid: 990 });
    });

    test('holding twice changes nothing', () => {
        goOff();
        trades({ [`${CHEESE}:0`]: 1000 });
        const once = marketValues.holdToTrades(1e9, 1, CHEESE);
        expect(marketValues.holdToTrades(once.ask, once.bid, CHEESE)).toEqual(once);
    });

    test('an empty side is still filled: from the trades first, then the value', () => {
        goOff();
        expect(reconcileBook(1050, null, CHEESE)).toEqual({
            ask: 1050,
            bid: 1000,
            askSource: 'book',
            bidSource: 'value',
        });
        trades({ [`${CHEESE}:0`]: 900 });
        expect(reconcileBook(1050, null, CHEESE)).toMatchObject({ bid: 900, bidSource: 'value' });
        expect(reconcileBook(null, null, CHEESE)).toEqual({
            ask: 900,
            bid: 900,
            askSource: 'value',
            bidSource: 'value',
        });
    });

    test('an estimate never crosses the quote beside it', () => {
        goOff();
        expect(reconcileBook(700, null, CHEESE)).toMatchObject({ ask: 700, bid: 700, bidSource: 'value' });
        expect(reconcileBook(null, 1300, CHEESE)).toMatchObject({ ask: 1300, bid: 1300, askSource: 'value' });
    });

    test('nothing to estimate from leaves the side missing', () => {
        goOff();
        expect(reconcileBook(null, 852000000, SPEAR)).toEqual({
            ask: null,
            bid: 852000000,
            askSource: null,
            bidSource: 'book',
        });
        expect(reconcileBook(null, null, SPEAR, 14)).toEqual({
            ask: null,
            bid: null,
            askSource: null,
            bidSource: null,
        });
    });

    test('an enhanced lone ask is judged by its own level', () => {
        goOff();
        trades({ [`${SPEAR}:15`]: 4000000000 });
        expect(reconcileBook(9200000000, null, SPEAR, 15).ask).toBeLessThan(7_400_000_000);
        expect(reconcileBook(3480000000, null, SPEAR, 13).ask).toBe(3480000000);
    });

    test("another server's prices are left as they were before", () => {
        const before = reconcileBook(5000, null, CHEESE, 0, { foreign: true });
        goOff();
        trades({ [`${CHEESE}:0`]: 1000 });
        expect(reconcileBook(5000, null, CHEESE, 0, { foreign: true })).toEqual(before);
        expect(clampToBand(5000, CHEESE, 0, { foreign: true })).toBe(5000);
    });

    test('net worth is not held up by a value map that no longer comes', () => {
        _resetMarketValues();
        mocks.payload = null;
        vi.stubGlobal('localStorageUtil', { getMarketItemValues: () => null });
        expect(marketValuesMissing()).toBe(true);
        goOff();
        expect(marketValuesMissing()).toBe(false);
    });
});

describe('usualPriceBounds', () => {
    test('says nothing while the ranges are on or unknown', () => {
        expect(marketValues.usualPriceBounds(84, 72, MILK)).toBeNull();
        applyOrderBookBands(buildOrderBooksUpdated());
        expect(marketValues.usualPriceBounds(84, 72, MILK)).toBeNull();
    });

    test('takes the book, then the trades, then the value, then the two sides against each other', () => {
        goOff();
        expect(marketValues.usualPriceBounds(84, 72, MILK)).toEqual({ floor: 40, ceiling: 84 * 1.8 });
        expect(marketValues.usualPriceBounds(1e9, 1, CHEESE).ceiling).toBe(1800);
        trades({ [`${CHEESE}:0`]: 900 });
        expect(marketValues.usualPriceBounds(1e9, 1, CHEESE).ceiling).toBe(1620);
        expect(marketValues.usualPriceBounds(1800, 10, SPEAR)).toEqual({ floor: 1000, ceiling: 18 });
        expect(marketValues.usualPriceBounds(null, 10, SPEAR)).toBeNull();
        expect(marketValues.usualPriceBounds(null, null, SPEAR)).toBeNull();
    });
});
