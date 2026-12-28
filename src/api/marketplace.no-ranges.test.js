/**
 * The market API joined to the real band module while the game has its price ranges off: what a price reads as for
 * valuing and as a quote, who is told of a flip, and what a reload starts with.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildOrderBooksNoRanges, buildOrderBooksUpdated } from '../__fixtures__/wire/market.js';

const CHEESE = '/items/cheese';
const MILK = '/items/milk';
const HAT = '/items/hat';
const LIVE = 'https://www.milkywayidle.com';
const TEST = 'https://test.milkywayidle.com';
const KEY = 'Toolasha_marketAPI_priceRanges';
const originalLocation = globalThis.location;
const originalWindow = globalThis.window;

let store;
let handlers;
let bands;
let failStorage;

/** One page load: fresh modules over the same storage */
async function loadPage(origin = LIVE) {
    globalThis.location = { origin, hostname: new URL(origin).hostname };
    vi.resetModules();
    handlers = new Map();
    vi.doMock('../core/connection-state.js', () => ({ default: { isConnected: () => true } }));
    vi.doMock('../features/market/network-alert.js', () => ({ default: { hide: vi.fn(), show: vi.fn() } }));
    vi.doMock('../core/data-manager.js', () => ({
        default: {
            getMarketItemValues: () => ({
                marketValuesVersion: 1,
                marketItemValues: { [CHEESE]: { 0: 1000 }, [MILK]: { 0: 50 }, [HAT]: { 0: 1000 } },
            }),
            on: (event, handler) => handlers.set(event, handler),
            getItemDetails: () => null,
        },
    }));
    vi.doMock('../core/storage.js', () => ({
        default: {
            get: vi.fn(async (key, _s, fallback = null) => store.get(key) ?? fallback),
            getJSON: vi.fn(async (key, _s, fallback) => store.get(key) ?? fallback),
            tryGet: vi.fn(async (key) => {
                if (failStorage) throw new Error('storage is gone');
                return { found: store.has(key), value: store.get(key) };
            }),
            set: vi.fn(async (key, value) => void store.set(key, value)),
            setJSON: vi.fn(async (key, value) => void store.set(key, value)),
            update: vi.fn(async (key, mutate) => {
                if (failStorage) throw new Error('storage is gone');
                const next = mutate(store.get(key));
                if (next !== undefined) store.set(key, next);
            }),
        },
    }));
    bands = await import('../utils/market-values.js');
    globalThis.window = { Toolasha: { Utils: { marketValues: bands } } };
    const { default: marketAPI } = await import('./marketplace.js');
    return marketAPI;
}

const book = (message) => handlers.get('market_item_order_books_updated')(message);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    store = new Map();
    failStorage = false;
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
            ok: true,
            json: async () => ({
                marketData: {
                    // A lone ask at a million times the price, beside real trades
                    [CHEESE]: { 0: { a: 1_000_000_000, b: -1, p: 1000, v: 500 } },
                    [MILK]: { 0: { a: 84, b: 72, p: 80, v: 100000 } },
                    // The same, with nobody having bought one
                    [HAT]: { 0: { a: 1_000_000_000, b: 5, p: 0, v: 0 } },
                },
                timestamp: Math.floor(Date.now() / 1000) - 1,
            }),
        }))
    );
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (originalLocation === undefined) delete globalThis.location;
    else globalThis.location = originalLocation;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
});

describe('getPrice while the ranges are off', () => {
    test('a value is held to the trades, a quote is the order on the board', async () => {
        const marketAPI = await loadPage();
        await marketAPI.fetch(true);
        expect(marketAPI.getPrice(CHEESE).ask).toBe(1104);

        book(buildOrderBooksNoRanges());
        const valued = marketAPI.getPrice(CHEESE).ask;
        expect(marketAPI.getPrice(CHEESE)).toEqual({ ask: 1808, bid: null, askEstimated: true });
        expect(marketAPI.getPrice(CHEESE, 0, { quote: true }).ask).toBe(1_000_000_000);
        const batch = marketAPI.getPricesBatch([{ itemHrid: CHEESE }], { quote: true });
        expect(batch.get(`${CHEESE}:0`).ask).toBe(1_000_000_000);
        expect(marketAPI.getPricesBatch([{ itemHrid: CHEESE }]).get(`${CHEESE}:0`).ask).toBe(valued);

        // Milk really trades at 84/72, which the guessed range around 50 used to cut to 55
        expect(marketAPI.getPrice(MILK)).toEqual({ ask: 84, bid: 72 });
        // No trades: the last known value of 1,000 holds both, and says so
        expect(marketAPI.getPrice(HAT)).toEqual({ ask: 1808, bid: 552, askEstimated: true, bidEstimated: true });
        expect(marketAPI.getPrice(HAT, 0, { quote: true })).toEqual({ ask: 1_000_000_000, bid: 5 });
    });

    test('an order-book patch goes through the same rule', async () => {
        const marketAPI = await loadPage();
        await marketAPI.fetch(true);
        book(buildOrderBooksNoRanges());
        marketAPI.updatePrice(CHEESE, 0, 2_000_000_000, null);
        expect(marketAPI.getPrice(CHEESE).ask).toBeLessThan(1900);
        expect(marketAPI.getPrice(CHEESE, 0, { quote: true }).ask).toBe(2_000_000_000);
    });

    test('while they are on both ask the same question', async () => {
        const marketAPI = await loadPage();
        await marketAPI.fetch(true);
        expect(marketAPI.getPrice(CHEESE, 0, { quote: true })).toEqual(marketAPI.getPrice(CHEESE));
    });

    test('the live prices shown on the test server are not touched by either server', async () => {
        store.set('Toolasha_marketAPI_livePrices', true);
        const marketAPI = await loadPage(TEST);
        await marketAPI.fetch(true);
        const before = marketAPI.getPrice(CHEESE);
        book(buildOrderBooksNoRanges());
        expect(marketAPI.getPrice(CHEESE)).toEqual(before);
        expect(before.ask).toBe(1_000_000_000);
    });
});

describe('a flip', () => {
    test('moves the price version and tells every listener, as a change that names no item', async () => {
        const marketAPI = await loadPage();
        await marketAPI.fetch(true);
        marketAPI.getPrice(CHEESE);
        vi.useFakeTimers();
        const listener = vi.fn();
        marketAPI.on(listener);
        const before = marketAPI.priceVersion;
        book(buildOrderBooksNoRanges());
        vi.advanceTimersByTime(200);
        expect(marketAPI.priceVersion).toBeGreaterThan(before);
        expect(listener).toHaveBeenCalledTimes(1);

        // The next book says the same and changes nothing
        book(buildOrderBooksNoRanges());
        vi.advanceTimersByTime(200);
        expect(listener).toHaveBeenCalledTimes(1);

        book(buildOrderBooksUpdated());
        vi.advanceTimersByTime(200);
        expect(listener).toHaveBeenCalledTimes(2);
    });
});

describe('across a reload', () => {
    test('the first price of the next session already knows', async () => {
        let marketAPI = await loadPage();
        await marketAPI.fetch(true);
        book(buildOrderBooksNoRanges());
        await settle();
        expect(store.get(`${KEY}_live`)).toEqual({ off: true, at: expect.any(Number) });

        marketAPI = await loadPage();
        await marketAPI.fetch(true);
        expect(marketAPI.getPrice(MILK)).toEqual({ ask: 84, bid: 72 });
    });

    test('prices read before the record was are recomputed', async () => {
        store.set(`${KEY}_live`, { off: true, at: Date.now() - 1000 });
        const marketAPI = await loadPage();
        marketAPI.getPrice(MILK);
        const epoch = bands.getMarketValuesEpoch();
        const version = marketAPI.priceVersion;
        await marketAPI.fetch(true);
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(bands.getMarketValuesEpoch()).toBeGreaterThan(epoch);
        expect(marketAPI.priceVersion).toBeGreaterThan(version);
        expect(marketAPI.getPrice(MILK)).toEqual({ ask: 84, bid: 72 });
    });

    test('each server keeps its own', async () => {
        store.set(`${KEY}_live`, { off: true, at: Date.now() - 1000 });
        const marketAPI = await loadPage(TEST);
        await marketAPI.fetch(true);
        expect(bands.areTradableRangesOff()).toBe(false);
        book(buildOrderBooksUpdated());
        await settle();
        expect(store.get(`${KEY}_test`)).toMatchObject({ off: false });
        expect(store.get(`${KEY}_live`)).toMatchObject({ off: true });
    });

    test('what another tab saw arrives with the next fetch, and an older book never overwrites it', async () => {
        const marketAPI = await loadPage();
        await marketAPI.fetch(true);
        book(buildOrderBooksNoRanges());
        await settle();
        const own = store.get(`${KEY}_live`).at;
        await new Promise((resolve) => setTimeout(resolve, 10));
        store.set(`${KEY}_live`, { off: false, at: own + 5 });
        await marketAPI._saveRangeState(true, own);
        expect(store.get(`${KEY}_live`)).toEqual({ off: false, at: own + 5 });
        await marketAPI.fetch(true);
        expect(bands.areTradableRangesOff()).toBe(false);
    });

    test('a repeated book is written again only once the record has aged', async () => {
        const marketAPI = await loadPage();
        const at = Date.now() - 60 * 60 * 1000;
        await marketAPI._saveRangeState(true, at);
        await marketAPI._saveRangeState(true, at + 1000);
        expect(store.get(`${KEY}_live`).at).toBe(at);
        await marketAPI._saveRangeState(true, at + 11 * 60 * 1000);
        expect(store.get(`${KEY}_live`).at).toBe(at + 11 * 60 * 1000);
        await marketAPI._saveRangeState(false, at + 11 * 60 * 1000 + 1);
        expect(store.get(`${KEY}_live`).off).toBe(false);
    });

    test("nothing stored, a broken record or no storage: today's range", async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        store.set(`${KEY}_live`, { off: 'maybe' });
        let marketAPI = await loadPage();
        await marketAPI.fetch(true);
        expect(marketAPI.getPrice(CHEESE).ask).toBe(1104);
        failStorage = true;
        marketAPI = await loadPage();
        await marketAPI._loadRangeState();
        await marketAPI._saveRangeState(true, Date.now());
        expect(bands.areTradableRangesOff()).toBe(false);
        error.mockRestore();
    });
});
