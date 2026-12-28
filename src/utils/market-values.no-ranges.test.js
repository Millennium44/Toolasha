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

const mocks = vi.hoisted(() => ({
    payload: null,
    handlers: new Map(),
    items: {},
    checks: true,
    skip: true,
    listings: [],
    changed: new Map(),
}));

vi.mock('../core/config.js', () => ({
    default: {
        getSetting: (key) =>
            (key === 'market_priceChecks' && mocks.checks) || (key === 'market_skipLowSellOffers' && mocks.skip),
        onSettingChange: (key, callback) => mocks.changed.set(key, callback),
    },
}));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getMarketItemValues: () => mocks.payload,
        on: (event, handler) => mocks.handlers.set(event, handler),
        getItemDetails: (hrid) => mocks.items[hrid] ?? null,
        getMarketListings: () => mocks.listings,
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
    mocks.checks = true;
    mocks.skip = true;
    mocks.listings = [];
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
    test('two close sides inside the usual price are taken as they are; outside it they are held and marked', () => {
        goOff();
        // Against the value of 50, then against an average of 80
        expect(reconcileBook(84, 72, MILK)).toEqual({ ask: 84, bid: 72, askSource: 'book', bidSource: 'book' });
        trades({ [`${MILK}:0`]: 80 });
        expect(reconcileBook(84, 72, MILK)).toEqual({ ask: 84, bid: 72, askSource: 'book', bidSource: 'book' });

        // Average 1000, ask 3, bid 2: two orders agreeing prove nothing
        trades({ [`${CHEESE}:0`]: 1000 });
        const pushed = reconcileBook(3, 2, CHEESE);
        expect(pushed).toEqual({ ask: 552, bid: 552, askSource: 'value', bidSource: 'value' });
        // The same against the value alone, and nothing at all to hold a book without either
        trades({});
        expect(reconcileBook(3, 2, CHEESE)).toEqual(pushed);
        expect(reconcileBook(3, 2, SPEAR)).toEqual({ ask: 3, bid: 2, askSource: 'book', bidSource: 'book' });
    });

    test('a lone silly ask is held near what was really paid, as an estimate', () => {
        goOff();
        trades({ [`${CHEESE}:0`]: 1000 });
        expect(reconcileBook(1_000_000_000, null, CHEESE)).toEqual({
            ask: 1808,
            bid: 1000,
            askSource: 'value',
            bidSource: 'value',
        });
        // The same beside a real bid, which is left alone
        expect(reconcileBook(1_000_000_000, 990, CHEESE)).toEqual({
            ask: 1808,
            bid: 990,
            askSource: 'value',
            bidSource: 'book',
        });
        // And the other way round
        expect(reconcileBook(1050, 2, CHEESE)).toEqual({
            ask: 1050,
            bid: 552,
            askSource: 'book',
            bidSource: 'value',
        });
    });

    test('with no recent trades the last known value holds the quote, however old', () => {
        goOff();
        expect(reconcileBook(1e12, null, CHEESE)).toMatchObject({ ask: 1808, askSource: 'value' });
        expect(reconcileBook(1_000_000_000, 990, CHEESE)).toMatchObject({ ask: 1808, bid: 990, bidSource: 'book' });
    });

    test('a side already held keeps its mark when it is read again', () => {
        goOff();
        const { ask, bid, ...marks } = marketValues.holdToTrades(1050, 2, CHEESE);
        expect(marks).toEqual({ bidEstimated: true });
        expect(reconcileBook(ask, bid, CHEESE, 0, marks)).toMatchObject({ askSource: 'book', bidSource: 'value' });
    });

    test('holding twice changes nothing', () => {
        goOff();
        trades({ [`${CHEESE}:0`]: 1000 });
        const once = marketValues.holdToTrades(1e9, 1, CHEESE);
        expect(marketValues.holdToTrades(once.ask, once.bid, CHEESE)).toEqual({ ask: once.ask, bid: once.bid });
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

    test('no value map at all still counts as missing: it is what holds an untraded item', () => {
        _resetMarketValues();
        mocks.payload = null;
        vi.stubGlobal('localStorageUtil', { getMarketItemValues: () => null });
        goOff();
        expect(marketValues.reconcileBook(1e12, null, CHEESE).ask).toBe(1e12);
        expect(marketValuesMissing()).toBe(true);
    });
});

describe('an average far from the game’s value', () => {
    const ROBE = '/items/radiant_robe_bottoms';
    const held = (ask, bid) => marketValues.holdToTrades(ask, bid, ROBE);

    beforeEach(() => {
        // Live, 2026-12-28 08:06Z: ten sold into a 44,640 buy offer while the item sold at 771,000
        mocks.payload = { marketValuesVersion: 2, marketItemValues: { [ROBE]: { 0: 673_100 } } };
        mocks.items = { [ROBE]: { sellPrice: 38_528 } };
        refreshMarketValues(60_000);
        trades({ [`${ROBE}:0`]: 44_640 });
        goOff();
    });

    test('a few cheap sales do not make the real sell offers false', () => {
        expect(held(768_000, 44_640)).toEqual({ ask: 768_000, bid: 44_640 });
        expect(reconcileBook(768_000, null, ROBE)).toMatchObject({ ask: 768_000, askSource: 'book' });
    });

    test('an offer between the two is believed, one far outside both is not', () => {
        expect(held(200_000, null)).toEqual({ ask: 200_000, bid: null });
        const { ask, askEstimated } = held(90_000_000, null);
        expect(askEstimated).toBe(true);
        expect(ask / 673_100).toBeCloseTo(1.8, 1);
        // Down there the vendor's pay is the least it is worth
        expect(held(null, 100)).toEqual({ ask: null, bid: 38_528, bidEstimated: true });
    });

    test('a value that lags a real move does not make the new price false either', () => {
        trades({ [`${ROBE}:0`]: 3_000_000 });
        expect(held(3_100_000, 2_900_000)).toEqual({ ask: 3_100_000, bid: 2_900_000 });
    });
});

describe('with price checks off, as they are by default', () => {
    beforeEach(() => {
        mocks.checks = false;
        trades({ [`${CHEESE}:0`]: 1000 });
        goOff();
    });

    test('the best offers are the prices, however far out, and none is marked an estimate', () => {
        expect(marketValues.holdToTrades(1e9, 2, CHEESE)).toEqual({ ask: 1e9, bid: 2 });
        expect(reconcileBook(1e9, 2, CHEESE)).toEqual({ ask: 1e9, bid: 2, askSource: 'book', bidSource: 'book' });
    });

    test('an empty side is still filled with an estimate', () => {
        expect(reconcileBook(1e9, null, CHEESE)).toMatchObject({ bid: 1000, bidSource: 'value' });
    });

    test('a sale is neither bounded nor warned about, and no offer is skipped even with that setting on', () => {
        expect(marketValues.usualPriceBounds(3, 2, CHEESE)).toBeNull();
        const asks = [3, 990].map((price) => ({ price, quantity: 1 }));
        expect(marketValues.listingPastLowAsk({ asks, bids: [] }, CHEESE)).toBeNull();
        mocks.checks = true;
        expect(marketValues.listingPastLowAsk({ asks, bids: [] }, CHEESE)).not.toBeNull();
    });

    test('flipping the switch reprices everything while the ranges are off, and nothing while they are on', () => {
        const heard = vi.fn();
        marketValues.setRangeStateListener(heard);
        const flip = () => {
            mocks.checks = !mocks.checks;
            mocks.changed.get('market_priceChecks')();
        };
        let epoch = getMarketValuesEpoch();
        flip();
        expect(getMarketValuesEpoch()).toBe(epoch + 1);
        // Told as a repricing, never as something an order book said: nothing is to be stored
        expect(heard.mock.calls.at(-1)[0]).toMatchObject({ off: true, changed: true, observed: false });
        applyOrderBookBands(buildOrderBooksUpdated());
        heard.mockClear();
        epoch = getMarketValuesEpoch();
        flip();
        expect(getMarketValuesEpoch()).toBe(epoch);
        expect(heard).not.toHaveBeenCalled();
        marketValues.setRangeStateListener(null);
    });
});

describe('usualPriceBounds', () => {
    test('says nothing while the ranges are on or unknown', () => {
        expect(marketValues.usualPriceBounds(84, 72, MILK)).toBeNull();
        applyOrderBookBands(buildOrderBooksUpdated());
        expect(marketValues.usualPriceBounds(84, 72, MILK)).toBeNull();
    });

    const bounds = (ask, bid, hrid = CHEESE) => {
        const { floor, ceiling, warning } = marketValues.usualPriceBounds(ask, bid, hrid);
        return [Math.round(floor), Math.round(ceiling), warning?.split(':')[0] ?? null];
    };

    test('the floor is the higher of the average and the value, whatever the book says', () => {
        goOff();
        expect(bounds(1050, 990)).toEqual([556, 1800, null]);
        trades({ [`${CHEESE}:0`]: 1000 });
        expect(bounds(3, 2)).toEqual([556, 1800, 'the lowest sell offer is far below the usual price']);
        trades({ [`${CHEESE}:0`]: 2 });
        expect(bounds(1000, 2)).toEqual([556, 1800, 'recent trades and the game’s own value are far apart']);
        trades({ [`${CHEESE}:0`]: 1700 });
        expect(bounds(1500, 1400)).toEqual([944, 3060, null]);
    });

    test('each thing that does not fit is named, on either side of the book', () => {
        goOff();
        expect(bounds(1e9, 990)[2]).toBe('the lowest sell offer is far above the usual price');
        expect(bounds(1050, 2)[2]).toBe('the best buy offer is far below the usual price');
        expect(bounds(null, 5000)[2]).toBe('the best buy offer is far above the usual price');
        // A wide spread around the usual price is not a disagreement
        expect(bounds(1500, 700)[2]).toBeNull();
        expect(bounds(null, null)[2]).toBeNull();
    });

    test('with neither, the book judges itself from the lowest ask, and a lone side is followed with a warning', () => {
        goOff();
        expect(bounds(180, 150, SPEAR)).toEqual([100, 270, null]);
        expect(bounds(1800, 10, SPEAR)).toEqual([
            1000,
            18,
            'the buy and sell offers are far apart, and nothing else says what is usual',
        ]);
        const unknown = 'nothing says what this usually sells for';
        expect(bounds(null, 2, SPEAR)).toEqual([0, 4, unknown]);
        expect(bounds(2, null, SPEAR)).toEqual([1, Infinity, unknown]);
    });
});

describe('listingPastLowAsk', () => {
    const past = (asks, level = 0, undercut = false, hrid = CHEESE) =>
        marketValues.listingPastLowAsk(
            { asks: asks.map((price) => ({ price, quantity: 1 })), bids: [] },
            hrid,
            level,
            undercut
        );

    test('nothing to pass over: ranges on, no offers, a believable one, or no usual price', () => {
        expect(past([3, 990])).toBeNull();
        goOff();
        expect(past([])).toBeNull();
        expect(marketValues.listingPastLowAsk(null, CHEESE)).toBeNull();
        expect(past([556, 990])).toBeNull();
        expect(past([3, 990], 0, true, '/items/unknown_thing')).toBeNull();
    });

    test('the first offer near the usual price decides, else the usual price', () => {
        goOff();
        expect(past([3, 555, 556, 990])).toMatchObject({ price: 556 });
        expect(past([3, 990], 0, true).price).toBe(marketValues.nextPriceDown(990));
        // One step under it would be under the floor
        expect(past([3, 556], 0, true).price).toBe(556);
        expect(past([3, 4])).toMatchObject({ price: 1000, beside: null });
        // The next offer is as far out the other way: nobody pays that either
        expect(past([3, 1_000_000], 0, true)).toMatchObject({ price: 1000, beside: null });
        expect(past([3, 1_000_000, 2_000_000])).toMatchObject({ price: 1000, beside: null });
    });
});

describe('the skip setting and a tight group of offers', () => {
    const PAID = 9_760_000;
    /** The maintainer's rune book, 2026-12-27: the item halved in a day, every real offer under the usual range */
    const RUNE = [
        [4_032_000, 1],
        [4_048_000, 1],
        [4_048_000, 14],
        [4_064_000, 2],
        [4_080_000, 5],
        [4_096_000, 1],
        [4_112_000, 1],
        [4_112_000, 11],
        [4_112_000, 5],
        [4_128_000, 15],
        [4_144_000, 2],
        [5_440_000, 1],
    ];
    const toBook = (rows) => ({
        asks: rows.map(([price, quantity = 1], i) => ({ listingId: 100 + i, price, quantity })),
        bids: [{ listingId: 1, price: 2_860_000, quantity: 5 }],
    });
    const past = (rows, { level = 0, undercut = false } = {}) =>
        marketValues.listingPastLowAsk(toBook(rows), CHEESE, level, undercut);
    const mine = (listingId) => ({
        id: listingId,
        status: '/market_listing_status/active',
        isSell: true,
        orderQuantity: 1,
        filledQuantity: 0,
    });
    const rows = (...prices) => prices.map((price) => [price]);

    beforeEach(() => {
        goOff();
        trades({ [`${CHEESE}:0`]: PAID, [`${CHEESE}:5`]: PAID });
    });

    test.each([
        ['the real book', RUNE, 0],
        ['a full window of 20 low offers', Array.from({ length: 20 }, (_, i) => [4_032_000 + i * 16_000]), 0],
        ['the real book at +5', RUNE, 5],
    ])('%s is followed with the setting on, and off', (_label, book, level) => {
        for (const skip of [true, false]) {
            mocks.skip = skip;
            expect(past(book, { level, undercut: true })).toBeNull();
        }
    });

    test('a lone 1-coin offer over the group: the listing goes in beside the group, not at the usual price', () => {
        const book = [[1], ...RUNE];
        expect(past(book)).toMatchObject({
            price: 4_032_000,
            floor: 2,
            warning: expect.stringMatching(/still far below the usual price/),
        });
        expect(past(book, { undercut: true })).toMatchObject({
            price: marketValues.nextPriceDown(4_032_000),
            floor: 2,
        });
        mocks.skip = false;
        expect(past(book)).toBeNull();
    });

    test('four bait offers are not a group', () => {
        const bait = rows(1000, 1001, 1002, 1003);
        expect(past([...bait, ...RUNE])).toMatchObject({ price: 4_032_000, floor: 1004 });
        expect(past([...bait, [PAID]])).toMatchObject({ price: PAID, warning: expect.not.stringMatching(/still/) });
        mocks.skip = false;
        expect(past([...bait, ...RUNE])).toBeNull();
    });

    test('five where one is the player’s own are not a group either, and five of others are', () => {
        const low = rows(1000, 1001, 1002, 1003, 1004);
        mocks.listings = [mine(102)];
        expect(past([...low, [PAID]])).toMatchObject({ price: PAID });
        mocks.listings = [];
        expect(past([...low, [PAID]])).toBeNull();
    });

    test('offers more than 10% apart are not one group', () => {
        expect(past([...rows(1000, 1001, 1002, 1003, 1101), [PAID]])).toMatchObject({ price: PAID });
        expect(past([...rows(1000, 1001, 1002, 1003, 1100), [PAID]])).toBeNull();
    });
});
