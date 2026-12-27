/** @vitest-environment happy-dom
 *
 * Your orders against the board while the game has its price ranges off, with the real market API and band module:
 * a rival's order counts at its own price however far out, and your own is still recognized as yours.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildOrderBooksNoRanges, buildPlacedListing } from '../../__fixtures__/wire/market.js';

const CHEESE = '/items/cheese';
const game = vi.hoisted(() => ({ handlers: new Map(), listings: [], notified: [] }));
const ageMock = vi.hoisted(() => ({ orderBooksCache: {}, estimateTimestamp: () => 0 }));

vi.mock('../../core/connection-state.js', () => ({
    default: { isConnected: () => true, on: () => {}, off: () => {} },
}));
vi.mock('./network-alert.js', () => ({ default: { hide: () => {}, show: () => {} } }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_k, _s, fallback = null) => fallback,
        getJSON: async (_k, _s, fallback) => fallback,
        set: async () => {},
        setJSON: async () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, handler) => game.handlers.set(event, handler),
        off: () => {},
        getMarketListings: () => game.listings,
        getMarketItemValues: () => ({ marketValuesVersion: 1, marketItemValues: { [CHEESE]: { 0: 1000 } } }),
        getItemDetails: () => ({ name: 'Cheese' }),
    },
}));
vi.mock('../notifications/notification-service.js', () => ({
    default: {
        notify: (_key, message) => {
            game.notified.push(message);
            return { fired: true, channels: ['toast'] };
        },
    },
}));
vi.mock('./mooket/market-history-api.js', () => ({
    default: { fetchHistory: async () => null, currentSource: () => ({ key: 'mooket2', hasVolume: true }) },
}));
vi.mock('./estimated-listing-age.js', () => ({ default: ageMock }));
vi.mock('./listing-markers.js', () => ({ default: { all: () => [] }, markerStateFor: () => ({}) }));

const bands = await import('../../utils/market-values.js');
const { default: marketAPI } = await import('../../api/marketplace.js');
const { default: undercut } = await import('../notifications/market-undercut-alerts.js');
const { classifyListings } = await import('./overbid-panel.js');
const { default: listingPrice } = await import('./listing-price-display.js');

/** Put one item on the market, with trades around 1000 that a value would be held to */
function market(ask, bid) {
    marketAPI.marketData = { [CHEESE]: { 0: { a: ask, b: bid, p: 1000, v: 500 } } };
    marketAPI.lastFetchTimestamp = Date.now() - 1000;
}
const goOff = () => game.handlers.get('market_item_order_books_updated')(buildOrderBooksNoRanges());
const observe = (hrid, level, isSell) => undercut.sideObservation(hrid, level, isSell);
const classify = () => classifyListings(game.listings, observe, Date.now(), 15 * 60 * 1000, bands.clampToBand);
const topOrder = (listing) =>
    listingPrice._getTopOrder(
        CHEESE,
        0,
        listing.isSell,
        marketAPI.getPricesBatch([{ itemHrid: CHEESE, enhancementLevel: 0 }], { quote: true }),
        new Set([listing.id]),
        listing.price
    );

beforeEach(() => {
    window.Toolasha = { Utils: { marketValues: bands } };
    game.listings = [];
    game.notified = [];
    ageMock.orderBooksCache = {};
    undercut.listingStates?.clear?.();
    listingPrice.allListings = {};
});
afterEach(() => {
    bands._resetMarketValues();
    marketAPI._joinedBands = null;
    delete window.Toolasha;
});

describe('a rival outside the old guess', () => {
    test('a sell order undercut from far below is seen as undercut, at the price on the board', () => {
        const mine = buildPlacedListing({ price: 540 });
        game.listings = [mine];
        listingPrice.allListings = { [mine.id]: mine };
        // Both the guessed range (from 904) and the hold around the trades (from about 555) would read 300 as a
        // price you beat
        market(300, null);
        goOff();
        expect(classify().beaten).toMatchObject([{ bestPrice: 300 }]);
        undercut.check();
        expect(game.notified).toHaveLength(1);
        expect(game.notified[0]).toContain('300');
        expect(topOrder(mine)).toEqual({ price: 300, beaten: true });
    });

    test('a buy order outbid from far above is seen as outbid', () => {
        const mine = buildPlacedListing({ isSell: false, price: 3000 });
        game.listings = [mine];
        listingPrice.allListings = { [mine.id]: mine };
        market(null, 5000);
        goOff();
        expect(classify().beaten).toMatchObject([{ bestPrice: 5000 }]);
        expect(topOrder(mine)).toEqual({ price: 5000, beaten: true });
    });

    test('your own order far out is recognized as yours, not a rival', () => {
        const front = buildPlacedListing({ id: 1, price: 300 });
        const back = buildPlacedListing({ id: 2, price: 540 });
        game.listings = [front, back];
        listingPrice.allListings = { 1: front, 2: back };
        market(300, null);
        goOff();
        const seen = classify();
        expect(seen.beaten).toEqual([]);
        expect([...seen.settled]).toEqual([1, 2]);
        undercut.check();
        expect(game.notified).toEqual([]);
        expect(listingPrice._isOwnRestingPrice(CHEESE, 0, true, 300)).toBe(true);
        expect(topOrder(back)).toBeNull();
    });

    test('an opened book shows a rival far out at its own price', () => {
        const mine = buildPlacedListing({ price: 5000 });
        listingPrice.allListings = { [mine.id]: mine };
        ageMock.orderBooksCache = {
            [CHEESE]: { lastUpdated: Date.now(), data: { orderBooks: [{ asks: [{ listingId: 7, price: 4000 }] }] } },
        };
        market(null, null);
        goOff();
        expect(topOrder(mine)).toEqual({ price: 4000, beaten: true });
    });
});
