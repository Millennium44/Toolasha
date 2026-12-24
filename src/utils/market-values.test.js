import { describe, test, expect, vi, afterEach } from 'vitest';
import { buildOrderBooksUpdated } from '../__fixtures__/wire/market.js';

const mocks = vi.hoisted(() => ({
    payload: null,
    throws: false,
    calls: 0,
    handlers: new Map(),
    items: {},
}));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getMarketItemValues: () => {
            mocks.calls++;
            if (mocks.throws) throw new Error('localStorage exploded');
            return mocks.payload;
        },
        on: (event, handler) => mocks.handlers.set(event, handler),
        getItemDetails: (hrid) => mocks.items[hrid] ?? null,
    },
}));

import {
    refreshMarketValues,
    marketValueFor,
    bandFromValue,
    priceIncrement,
    reconcileBook,
    clampToBand,
    applyMarketValuesMessage,
    nextPriceUp,
    nextPriceDown,
    _resetMarketValues,
    getMarketValuesEpoch,
    setTradedAverageSource,
} from './market-values.js';

const payload = (version, values) => ({ marketValuesVersion: version, marketItemValues: values });

afterEach(() => {
    _resetMarketValues();
    mocks.items = {};
    vi.useRealTimers();
    mocks.payload = null;
    mocks.throws = false;
    mocks.calls = 0;
    vi.restoreAllMocks();
});

describe('priceIncrement on the September 2026 bins', () => {
    // Every expected gap below is the client's binGap(price, enhLevel) from the
    // test-server bundle, evaluated on the same price.
    test.each([
        [7, 1, 1],
        [99, 1, 1],
        [100, 1, 2],
        [399, 1, 5],
        [400, 2, 10],
        [799, 2, 10],
        [800, 4, 20],
        [999, 4, 20],
        [1000, 4, 20],
        [1199, 4, 20],
        [1200, 5, 25],
        [1499, 5, 25],
        [1500, 6, 30],
        [1800, 8, 40],
        [2400, 10, 50],
        [3000, 12, 60],
        [3600, 16, 80],
        [4800, 20, 100],
        [6000, 25, 125],
        [7500, 30, 150],
        [8999, 30, 150],
        [9000, 40, 200],
        [9999, 40, 200],
        [10000, 40, 200],
        [11999, 40, 200],
        [12000, 50, 250],
        [123456, 500, 2500],
        [1234567, 5000, 25000],
    ])('%i: gap %i unenhanced, %i enhanced', (price, plain, enhanced) => {
        expect(priceIncrement(price)).toBe(plain);
        expect(priceIncrement(price, 0)).toBe(plain);
        expect(priceIncrement(price, 1)).toBe(enhanced);
        expect(priceIncrement(price, 10)).toBe(enhanced);
    });

    test('three-digit enhanced prices use their own table, not 5x', () => {
        expect([150, 250, 350, 450, 750, 850].map((p) => priceIncrement(p, 3))).toEqual([2, 5, 5, 10, 10, 20]);
    });

    test('fractions floor first, and the floor of 1 holds', () => {
        expect(priceIncrement(1199.9)).toBe(4);
        expect(priceIncrement(0)).toBe(1);
        expect(priceIncrement(-3, 5)).toBe(1);
    });
});

describe('nextPriceUp / nextPriceDown on the September 2026 bins', () => {
    test('steps by the new gap, snapping to a multiple like getBinnedPrice', () => {
        // getBinnedPrice(1003, roundUp) = 1004; getBinnedPrice(1003) = 1000
        expect(nextPriceUp(1003)).toBe(1004);
        expect(nextPriceDown(1003)).toBe(1000);
        expect(nextPriceUp(1000)).toBe(1004);
        expect(nextPriceDown(1004)).toBe(1000);
        expect(nextPriceUp(123456)).toBe(123500);
        expect(nextPriceDown(123456)).toBe(123000);
    });

    test('an enhanced item steps five times as far', () => {
        expect(nextPriceUp(1000, 1)).toBe(1020);
        expect(nextPriceDown(1020, 1)).toBe(1000);
        expect(nextPriceUp(123456, 7)).toBe(125000);
        expect(nextPriceDown(123456, 7)).toBe(122500);
    });

    test('tier boundaries are reached exactly from either side', () => {
        expect(nextPriceUp(999)).toBe(1000);
        expect(nextPriceUp(1198)).toBe(1200);
        expect(nextPriceDown(1200)).toBe(1196);
        expect(nextPriceDown(1000)).toBe(996);
        expect(nextPriceUp(9960)).toBe(10000);
        expect(nextPriceDown(10000)).toBe(9960);
        expect(nextPriceUp(990, 2)).toBe(1000);
        expect(nextPriceDown(1000, 2)).toBe(980);
        expect(nextPriceUp(7480, 1)).toBe(7500);
        expect(nextPriceDown(7500, 1)).toBe(7375);
    });

    test('every price a step lands on is a valid bin (price % gap === 0)', () => {
        for (const level of [0, 1]) {
            let price = 2;
            while (price < 2_000_000) {
                price = nextPriceUp(price, level);
                expect(price % priceIncrement(price, level)).toBe(0);
                expect(nextPriceUp(nextPriceDown(price, level), level)).toBe(price);
            }
        }
    });
});

describe('nextPriceUp / nextPriceDown', () => {
    test('small prices step by one and never go below 2, as the game bins them', () => {
        expect(nextPriceUp(1)).toBe(2);
        expect(nextPriceUp(7)).toBe(8);
        expect(nextPriceDown(8)).toBe(7);
        expect(nextPriceDown(3)).toBe(2);
        // The game's getBinnedPrice turns anything at or below 1 into 2
        expect(nextPriceDown(2)).toBe(2);
        expect(nextPriceDown(1)).toBe(2);
        expect(nextPriceUp(0)).toBe(2);
    });

    test('fractions stay on the correct side of the price', () => {
        expect(nextPriceUp(999.5)).toBe(1000);
        expect(nextPriceDown(1000.5)).toBe(1000);
    });
});

describe('bandFromValue on the September 2026 bins', () => {
    test('snaps outward on the new ladder and widens by one of its steps', () => {
        // 1100: raw max 1210 (on a gap-5 bin) + 5; raw min 999.99... at gap 4 -> 996 - 4
        expect(bandFromValue(1100)).toEqual({ min: 992, max: 1215 });
        // enhanced: raw max 1210 at gap 25 -> 1225 + 25; raw min at gap 20 -> 980 - 20
        expect(bandFromValue(1100, 3)).toEqual({ min: 960, max: 1250 });
    });

    test('the level reaches the band through clampToBand', () => {
        mocks.payload = payload(1, { '/items/sword': { 0: 1100, 3: 1100 } });
        expect(clampToBand(2000, '/items/sword', 0)).toBe(1215);
        expect(clampToBand(2000, '/items/sword', 3)).toBe(1250);
    });
});

describe('bandFromValue', () => {
    test('null for a missing or non-positive value', () => {
        expect(bandFromValue(0)).toBeNull();
        expect(bandFromValue(null)).toBeNull();
        expect(bandFromValue(-5)).toBeNull();
    });
});

/**
 * The ladder's floating-point behaviour is the game's, not an error to correct.
 *
 * `value * 1.1` and `value / 1.1` are inexact for most values — 1821000 * 1.1 is
 * 2003100.0000000002, and 100000 * 1.1 is 110000.00000000001 — so `Math.ceil`
 * over the increment lands a whole tick wider than exact arithmetic would. That
 * looks like a bug worth fixing, and an audit did write the epsilon correction
 * before reverting it.
 *
 * Reverting was right, and this is the measurement that settles it. On
 * 2026-09-08 the live client showed **"Tradable range: 1650K – 2010K"** for
 * White Key Fragment at a published value of 1,821,000 — both ends exactly what
 * this module already returns. Exact arithmetic gives 1,655,455 and 2,003,100,
 * and the game shows neither. The ladder was read out of the game's own bundle,
 * which is JavaScript and hits the identical artefact, so reproducing it is what
 * being right means here.
 *
 * It is not rare: of 356 distinct unenhanced items in one real inventory, 87 —
 * about a quarter — have a value where this bites. An epsilon "fix" would put
 * this module at odds with the game on all of them, and in the unsafe direction
 * on the max side, where a too-narrow band would reject a price the game accepts.
 */
describe('the band reproduces the game, floating point and all', () => {
    test('and exact arithmetic would disagree with the game on both', () => {
        // Stated so a future reader can see what the "correction" would produce
        const band = bandFromValue(1821000);
        expect(band.max).not.toBe(2003100);
        expect(band.min).not.toBe(1655455);
    });
});

describe('reading the official value map', () => {
    test('marketValueFor reads the cached map by item and level', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 500, 3: 9000 } });
        refreshMarketValues(0);

        expect(marketValueFor('/items/cheese', 0)).toBe(500);
        expect(marketValueFor('/items/cheese', 3)).toBe(9000);
        expect(marketValueFor('/items/cheese', 5)).toBeNull(); // level not priced
        expect(marketValueFor('/items/unknown')).toBeNull();
    });

    test('throttles the game util between refreshes', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 500 } });
        refreshMarketValues(0);
        expect(mocks.calls).toBe(1);

        refreshMarketValues(1000); // within the interval — served from cache
        expect(mocks.calls).toBe(1);

        refreshMarketValues(40_000); // past the interval — re-reads
        expect(mocks.calls).toBe(2);
    });

    test('with no map yet, asks once per retry window and picks the first map up at the next one', () => {
        for (let i = 0; i < 35_000; i++) refreshMarketValues(1000);
        expect(mocks.calls).toBe(1);

        mocks.payload = payload(1, { '/items/cheese': { 0: 500 } });
        expect(refreshMarketValues(1249)).toBeNull();
        refreshMarketValues(1250);
        expect(mocks.calls).toBe(2);
        expect(marketValueFor('/items/cheese')).toBe(500);
    });

    test('a failed read is retried on the same window', () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.throws = true;
        refreshMarketValues(0);
        refreshMarketValues(100);
        expect(mocks.calls).toBe(1);

        mocks.throws = false;
        mocks.payload = payload(1, { '/items/cheese': { 0: 500 } });
        refreshMarketValues(250);
        expect(marketValueFor('/items/cheese')).toBe(500);
    });

    test('swaps the map only when the version changes', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 500 } });
        refreshMarketValues(0);
        expect(marketValueFor('/items/cheese')).toBe(500);

        // same version, different numbers — a re-read past the interval keeps the old map
        mocks.payload = payload(1, { '/items/cheese': { 0: 800 } });
        refreshMarketValues(40_000);
        expect(marketValueFor('/items/cheese')).toBe(500);

        // new version — the map swaps
        mocks.payload = payload(2, { '/items/cheese': { 0: 800 } });
        refreshMarketValues(80_000);
        expect(marketValueFor('/items/cheese')).toBe(800);
    });

    test('keeps the last good map if a later read throws', () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.payload = payload(1, { '/items/cheese': { 0: 500 } });
        refreshMarketValues(0);

        mocks.throws = true;
        refreshMarketValues(40_000);
        expect(marketValueFor('/items/cheese')).toBe(500);
    });
});

describe('clampToBand', () => {
    test('passes through when the item has no official value', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);
        expect(clampToBand(5000, '/items/unknown')).toBe(5000);
    });

    test('clamps an out-of-band price to the nearest edge', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);
        // Value 1000 under the increment ladder: [904, 1104]
        expect(clampToBand(5000, '/items/cheese')).toBe(1104);
        expect(clampToBand(100, '/items/cheese')).toBe(904);
    });

    test('leaves an in-band price alone and never invents one', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);
        expect(clampToBand(1050, '/items/cheese')).toBe(1050);
        // A missing price stays missing — null means "no market" to callers
        expect(clampToBand(null, '/items/cheese')).toBeNull();
        expect(clampToBand(undefined, '/items/cheese')).toBeNull();
    });

    test('a price of 0 reads as absent, not band.min — nothing trades at 0', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);
        // Value 1000 under the increment ladder: [904, 1104] — a naive clamp
        // would pull 0 up to 904, a price no order ever offered.
        expect(clampToBand(0, '/items/cheese')).toBeNull();
    });

    test('a negative price reads as absent too, not passed through raw', () => {
        // Nothing in the game ever quotes a negative price, but the function
        // used to hand one straight back unchanged — coherent with treating 0
        // as absent would be treating every non-positive price the same way.
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);
        expect(clampToBand(-5, '/items/cheese')).toBeNull();
    });
});

describe('reconcileBook', () => {
    test('passes through when the item has no official value', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);
        expect(reconcileBook(5000, 100, '/items/unknown')).toEqual({
            ask: 5000,
            bid: 100,
            askSource: 'book',
            bidSource: 'book',
        });
    });

    test('clamps stale prices into the tradable range', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);

        const { ask, bid } = reconcileBook(5000, 100, '/items/cheese');
        expect(ask).toBe(1104); // pulled down to band max
        expect(bid).toBe(904); // pulled up to band min
    });

    test('leaves an in-band price alone', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);
        expect(reconcileBook(1050, 950, '/items/cheese')).toEqual({
            ask: 1050,
            bid: 950,
            askSource: 'book',
            bidSource: 'book',
        });
    });

    test('fills a missing side with the value', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);

        expect(reconcileBook(null, 950, '/items/cheese')).toEqual({
            ask: 1000,
            bid: 950,
            askSource: 'value',
            bidSource: 'book',
        });
        expect(reconcileBook(1050, null, '/items/cheese')).toEqual({
            ask: 1050,
            bid: 1000,
            askSource: 'book',
            bidSource: 'value',
        });
        expect(reconcileBook(null, null, '/items/cheese')).toEqual({
            ask: 1000,
            bid: 1000,
            askSource: 'value',
            bidSource: 'value',
        });
    });

    test('a value-filled side is marked as such, so callers can tell an estimate from a quote', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);

        // A clamp is still the book speaking — the price moved, the source did not
        const clamped = reconcileBook(5000, null, '/items/cheese');
        expect(clamped.askSource).toBe('book');
        expect(clamped.bidSource).toBe('value');
    });

    test('a raw side of 0 is treated as missing and filled from the value, not clamped to band.min', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);

        expect(reconcileBook(0, 950, '/items/cheese')).toEqual({
            ask: 1000,
            bid: 950,
            askSource: 'value',
            bidSource: 'book',
        });
        expect(reconcileBook(1050, 0, '/items/cheese')).toEqual({
            ask: 1050,
            bid: 1000,
            askSource: 'book',
            bidSource: 'value',
        });
    });
});

describe('band memo', () => {
    test('reuses the band for an item and level while the value map stands, and recomputes when it swaps', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000, 2: 5000 } });
        refreshMarketValues(0);
        const band = bandFromValue(1000);
        // Two clamps hit the same memo; the arithmetic is not run again
        const spy = vi.spyOn(Math, 'ceil');
        expect(clampToBand(band.max + 500, '/items/cheese', 0)).toBe(band.max);
        const callsAfterFirst = spy.mock.calls.length;
        expect(clampToBand(band.min - 500, '/items/cheese', 0)).toBe(band.min);
        expect(reconcileBook(band.max + 500, null, '/items/cheese', 0)).toEqual({
            ask: band.max,
            bid: 1000,
            askSource: 'book',
            bidSource: 'value',
        });
        expect(spy.mock.calls.length).toBe(callsAfterFirst);
        // Another level is its own memo
        expect(clampToBand(1, '/items/cheese', 2)).toBe(bandFromValue(5000, 2).min);

        // A new value map retires the memo: the band follows the new value
        mocks.payload = payload(2, { '/items/cheese': { 0: 2000 } });
        // clampToBand refreshed with the real clock, so step past the interval from there
        refreshMarketValues(Date.now() + 40_000);
        const next = bandFromValue(2000);
        expect(clampToBand(next.max + 500, '/items/cheese', 0)).toBe(next.max);
        expect(clampToBand(1, '/items/cheese', 0)).toBe(next.min);
        // And a level the new map no longer prices is a pass-through again
        expect(clampToBand(1, '/items/cheese', 2)).toBe(1);
    });
});

describe('applyMarketValuesMessage', () => {
    test('a pushed payload swaps the map without a localStorage read', () => {
        expect(applyMarketValuesMessage(payload(7, { '/items/log': { 0: 200 } }))).toBe(true);
        expect(marketValueFor('/items/log')).toBe(200);
        expect(mocks.calls).toBe(0);
    });

    test('the pushed version wins over an identical stale one in localStorage', () => {
        // A localStorage map still on version 7 must not overwrite the pushed
        // one: the guard is by version, so re-reading has to be a no-op.
        applyMarketValuesMessage(payload(7, { '/items/log': { 0: 200 } }));
        mocks.payload = payload(7, { '/items/log': { 0: 1 } });
        refreshMarketValues(Date.now() + 60_000);
        expect(marketValueFor('/items/log')).toBe(200);
    });

    test.each([6, null])('a stored version %s cannot replace a newer pushed value map', (version) => {
        const now = Date.now();
        applyMarketValuesMessage(payload(7, { '/items/log': { 0: 1000 } }));
        const currentBand = bandFromValue(1000);
        expect(clampToBand(5000, '/items/log')).toBe(currentBand.max);

        mocks.payload = payload(version, { '/items/log': { 0: 100 } });
        refreshMarketValues(now + 60_000);
        expect(marketValueFor('/items/log')).toBe(1000);
        expect(clampToBand(5000, '/items/log')).toBe(currentBand.max);

        // Retaining the pushed map must not prevent a later stored update.
        mocks.payload = payload(8, { '/items/log': { 0: 2000 } });
        refreshMarketValues(now + 120_000);
        expect(marketValueFor('/items/log')).toBe(2000);
        expect(clampToBand(5000, '/items/log')).toBe(bandFromValue(2000).max);
    });

    test('a consumer memoised on the old version recomputes', () => {
        applyMarketValuesMessage(payload(1, { '/items/log': { 0: 1000 } }));
        const before = clampToBand(5000, '/items/log');
        expect(before).toBeLessThan(5000); // clamped into the ~1000 band
        applyMarketValuesMessage(payload(2, { '/items/log': { 0: 5000 } }));
        // The band cache is derived from the map, so it must have been dropped
        expect(clampToBand(5000, '/items/log')).toBe(5000);
    });

    test('a payload with no map is ignored rather than blanking the cache', () => {
        applyMarketValuesMessage(payload(1, { '/items/log': { 0: 1000 } }));
        expect(applyMarketValuesMessage({ marketValuesVersion: 2 })).toBe(false);
        expect(applyMarketValuesMessage(undefined)).toBe(false);
        expect(applyMarketValuesMessage({ marketValuesVersion: 2, marketItemValues: 'nope' })).toBe(false);
        expect(marketValueFor('/items/log')).toBe(1000);
    });

    test('an empty map is ignored rather than blanking every official value', () => {
        // {} is truthy and typeof 'object', so a naive `!values` guard lets it
        // through — exactly the payload that would blank the whole cache.
        applyMarketValuesMessage(payload(1, { '/items/log': { 0: 1000 } }));
        expect(applyMarketValuesMessage(payload(2, {}))).toBe(false);
        expect(marketValueFor('/items/log')).toBe(1000);
    });

    test('an array payload is ignored rather than accepted as a map', () => {
        // Arrays are typeof 'object' too, so this also slips past a naive guard.
        applyMarketValuesMessage(payload(1, { '/items/log': { 0: 1000 } }));
        expect(applyMarketValuesMessage(payload(2, []))).toBe(false);
        expect(marketValueFor('/items/log')).toBe(1000);
    });

    test('a payload older than the cached version does not downgrade it', () => {
        applyMarketValuesMessage(payload(5, { '/items/log': { 0: 1000 } }));
        expect(applyMarketValuesMessage(payload(3, { '/items/log': { 0: 1 } }))).toBe(false);
        expect(marketValueFor('/items/log')).toBe(1000);
    });

    test('the very first push applies even with no cached version to compare against', () => {
        expect(applyMarketValuesMessage(payload(1, { '/items/log': { 0: 42 } }))).toBe(true);
        expect(marketValueFor('/items/log')).toBe(42);
    });

    test('the module subscribes to the pushed message', () => {
        const handler = mocks.handlers.get('market_item_values_updated');
        expect(typeof handler).toBe('function');
        handler(payload(3, { '/items/log': { 0: 42 } }));
        expect(marketValueFor('/items/log')).toBe(42);
    });
});

describe('the band against the game (measured on the test server 2026-09-25)', () => {
    // [item, level, market value, vendor sell price, game priceBandMins, game priceBandMaxs],
    // read off market_item_order_books_updated payloads on test.milkywayidle.com
    test.each([
        ['holy_cheese', 0, 460, 0, 416, 510],
        ['cheese', 0, 67, 0, 59, 75],
        ['rainbow_sword', 0, 274766.92, 0, 248000, 303600],
        ['rainbow_sword', 1, 335409.52, 0, 295000, 384000],
        ['rainbow_sword', 2, 405547.12, 0, 360000, 456000],
        ['holy_sword', 0, 863090.12, 0, 780000, 956000],
        ['holy_sword', 1, 863365.59, 0, 765000, 980000],
        ['holy_sword', 2, 857166.8, 0, 750000, 980000],
        ['star_fragment', 0, 100.55, 100, 100, 112],
    ])('%s +%i (value %d)', (item, level, value, vendor, min, max) => {
        expect(bandFromValue(value, level, vendor)).toEqual({ min, max });
    });

    test('the min widens by the gap below the snapped edge, not the raw figure', () => {
        // raw min 304,917 snaps to 300,000 on its 6,000 gap; one bin below is 295,000
        expect(bandFromValue(335409.52, 1).min).toBe(295000);
    });

    test('the vendor floor reaches clampToBand through the item data', () => {
        mocks.items['/items/star_fragment'] = { sellPrice: 100 };
        mocks.payload = payload(1, { '/items/star_fragment': { 0: 100.55 } });
        expect(clampToBand(50, '/items/star_fragment')).toBe(100);
    });
});

describe('the band pushed with an order book', () => {
    const push = (itemHrid, mins, maxs) =>
        mocks.handlers.get('market_item_order_books_updated')({
            type: 'market_item_order_books_updated',
            marketItemOrderBooks: { itemHrid, orderBooks: [], priceBandMins: mins, priceBandMaxs: maxs },
        });

    test('is preferred over the computed band, per level', () => {
        mocks.payload = payload(1, { '/items/rainbow_sword': { 0: 274766.92, 1: 335409.52 } });
        push('/items/rainbow_sword', { 0: 250000, 1: 297000 }, { 0: 300000, 1: 380000 });
        expect(clampToBand(1, '/items/rainbow_sword', 0)).toBe(250000);
        expect(clampToBand(9e9, '/items/rainbow_sword', 1)).toBe(380000);
        expect(reconcileBook(9e9, 1, '/items/rainbow_sword', 1)).toMatchObject({ ask: 380000, bid: 297000 });
    });

    test('a captured book carries its band as arrays indexed by level', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 527.83 } });
        mocks.handlers.get('market_item_order_books_updated')(buildOrderBooksUpdated());
        expect(clampToBand(1, '/items/cheese', 0)).toBe(476);
        expect(clampToBand(9e9, '/items/cheese', 0)).toBe(584);
    });

    test('clamps an item with no official value, without inventing a missing side', () => {
        push('/items/new_thing', { 0: 100 }, { 0: 200 });
        expect(clampToBand(500, '/items/new_thing')).toBe(200);
        expect(reconcileBook(500, null, '/items/new_thing')).toEqual({
            ask: 200,
            bid: null,
            askSource: 'book',
            bidSource: null,
        });
    });

    test('goes stale after an hour and falls back to the computed band', () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000_000_000);
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        push('/items/cheese', { 0: 950 }, { 0: 1050 });
        expect(clampToBand(5000, '/items/cheese')).toBe(1050);
        vi.setSystemTime(1_000_000_000_000 + 61 * 60_000);
        expect(clampToBand(5000, '/items/cheese')).toBe(1104);
    });

    test('skips missing, non-positive or inverted bounds', () => {
        push('/items/cheese', { 0: 0, 1: 300, 2: 100 }, { 0: 200, 1: 200 });
        expect(clampToBand(5000, '/items/cheese', 0)).toBe(5000);
        expect(clampToBand(5000, '/items/cheese', 1)).toBe(5000);
        expect(clampToBand(5000, '/items/cheese', 2)).toBe(5000);
    });
});

describe('books that mix old-grid and new-grid prices', () => {
    // Listings placed before the patch keep their prices, so a book can hold
    // prices that are not bins under the new rules.
    test('undercutting or outbidding an off-grid price lands on the nearest new bin past it', () => {
        expect(nextPriceDown(1003)).toBe(1000);
        expect(nextPriceUp(1003)).toBe(1004);
        expect(nextPriceDown(1005)).toBe(1004);
        expect(nextPriceUp(1005)).toBe(1008);
        expect(nextPriceDown(2995)).toBe(2990);
        expect(nextPriceUp(2995)).toBe(3000);
        expect(nextPriceDown(44700)).toBe(44640);
        expect(nextPriceUp(44700)).toBe(44800);
        expect(nextPriceDown(1003, 1)).toBe(1000);
        expect(nextPriceUp(1003, 1)).toBe(1020);
    });

    test('from every old-ladder price, the step lands on the nearest valid new bin past it', () => {
        // The pre-patch ladder, which the game no longer uses but old listings still sit on
        const oldStep = (price) => {
            const digits = String(price).length;
            const first = String(price)[0];
            if (first === '1' || first === '2') return digits >= 4 ? 5 * 10 ** (digits - 4) : 1;
            if (first === '3' || first === '4') return digits >= 3 ? 10 ** (digits - 3) : 1;
            return digits >= 3 ? 2 * 10 ** (digits - 3) : 1;
        };
        const oldLadder = [];
        for (let price = 100; price < 200000;) {
            oldLadder.push(price);
            price = (Math.floor(price / oldStep(price)) + 1) * oldStep(price);
        }
        for (const level of [0, 3]) {
            for (const price of oldLadder) {
                const up = nextPriceUp(price, level);
                const down = nextPriceDown(price, level);
                expect(up).toBeGreaterThan(price);
                expect(down).toBeLessThan(price);
                expect(up % priceIncrement(up, level)).toBe(0);
                expect(down % priceIncrement(down, level)).toBe(0);
                // nothing valid is skipped: the bin before `up` and after `down` are not past `price`
                expect(nextPriceDown(up, level)).toBeLessThanOrEqual(price);
                expect(nextPriceUp(down, level)).toBeGreaterThanOrEqual(price);
            }
        }
    });

    test('clamping and reconciling leave an off-grid book price as it is', () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        expect(clampToBand(1003, '/items/cheese')).toBe(1003);
        expect(reconcileBook(1005, 995, '/items/cheese')).toMatchObject({ ask: 1005, bid: 995 });
    });
});

describe('a foreign price feed', () => {
    test("the page server's bands and values stand down for a call marked foreign", () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);
        const foreign = { foreign: true };
        // A live price far below this server's band is not pulled up into it
        expect(clampToBand(43, '/items/cheese', 0, foreign)).toBe(43);
        expect(marketValueFor('/items/cheese', 0, foreign)).toBeNull();
        // and an empty side is not filled with this server's value
        expect(reconcileBook(43, null, '/items/cheese', 0, foreign)).toMatchObject({ ask: 43, bid: null });
    });

    test("an unmarked (page order book) call keeps the page server's band", () => {
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);
        expect(clampToBand(43, '/items/cheese')).toBe(904);
        expect(clampToBand(43, '/items/cheese', 0, { foreign: false })).toBe(904);
        expect(marketValueFor('/items/cheese')).toBe(1000);
    });
});

describe('the value-map epoch', () => {
    test('moves on the first load, a pushed map and a newer stored map, and stays put on a re-read', () => {
        const start = getMarketValuesEpoch();
        mocks.payload = payload(1, { '/items/cheese': { 0: 1000 } });
        refreshMarketValues(0);
        const loaded = getMarketValuesEpoch();
        expect(loaded).toBeGreaterThan(start);

        // The same version re-read from storage replaces nothing
        refreshMarketValues(31_000);
        expect(getMarketValuesEpoch()).toBe(loaded);

        expect(applyMarketValuesMessage(payload(2, { '/items/cheese': { 0: 2000 } }))).toBe(true);
        const pushed = getMarketValuesEpoch();
        expect(pushed).toBeGreaterThan(loaded);

        // A rejected (older) push changes nothing
        expect(applyMarketValuesMessage(payload(1, { '/items/cheese': { 0: 1 } }))).toBe(false);
        expect(getMarketValuesEpoch()).toBe(pushed);

        mocks.payload = payload(3, { '/items/cheese': { 0: 3000 } });
        refreshMarketValues(Date.now() + 60_000);
        expect(getMarketValuesEpoch()).toBeGreaterThan(pushed);
    });
});

describe('a computed band that real trades contradict', () => {
    // Live on 2026-12-24: value 386,613; the game's band 216,000-692,500; the file 220,000 / 216,000, average 217,742
    const LUMBER = '/items/ancient_lumber';
    const load = (paid) => {
        mocks.payload = payload(1, { [LUMBER]: { 0: 386613.835 } });
        refreshMarketValues(0);
        setTradedAverageSource(paid === undefined ? null : () => paid);
    };

    test('a new item selling far below its value keeps its real prices', () => {
        load(217_742);
        expect(clampToBand(220_000, LUMBER)).toBe(220_000);
        expect(clampToBand(216_000, LUMBER)).toBe(216_000);
        expect(reconcileBook(220_000, 216_000, LUMBER)).toMatchObject({ ask: 220_000, bid: 216_000 });
    });

    test('a side below the average paid is not raised to it', () => {
        load(300_000);
        expect(clampToBand(230_000, LUMBER)).toBe(230_000);
    });

    test('an item selling far above its value keeps its real prices', () => {
        load(650_000);
        expect(clampToBand(640_000, LUMBER)).toBe(640_000);
    });

    test('an absurd listing is still clamped on such an item', () => {
        load(217_742);
        const clamped = clampToBand(50_000_000, LUMBER);
        expect(clamped).toBeGreaterThan(420_000);
        expect(clamped).toBeLessThan(435_000);
    });

    test('only the side the trades went past is widened', () => {
        load(650_000);
        expect(clampToBand(216_000, LUMBER)).toBeGreaterThan(345_000);
    });

    test('a wild average opens the range no further than the width measured', () => {
        load(19_000_000);
        const clamped = clampToBand(19_000_000, LUMBER);
        expect(clamped).toBeGreaterThan(680_000);
        expect(clamped).toBeLessThan(710_000);
    });

    test('a missing side is estimated from what is really paid, not from the value', () => {
        load(217_742);
        expect(reconcileBook(null, 216_000, LUMBER)).toEqual({
            ask: 217_742,
            bid: 216_000,
            askSource: 'value',
            bidSource: 'book',
        });
        load(390_000);
        expect(reconcileBook(null, 380_000, LUMBER).ask).toBeCloseTo(386613.835, 2);
    });

    test.each([[undefined], [null], [0], [390_000]])('trades of %s leave the usual band', (paid) => {
        load(paid);
        expect(clampToBand(220_000, LUMBER)).toBeGreaterThan(345_000);
    });

    test('the band the game itself sent still wins', () => {
        load(217_742);
        mocks.handlers.get('market_item_order_books_updated')({
            type: 'market_item_order_books_updated',
            marketItemOrderBooks: {
                itemHrid: LUMBER,
                orderBooks: [],
                priceBandMins: [300_000],
                priceBandMaxs: [400_000],
            },
        });
        expect(clampToBand(220_000, LUMBER)).toBe(300_000);
    });
});
