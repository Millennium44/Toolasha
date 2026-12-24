import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';

const createMocks = (isConnected) => {
    vi.doMock('../core/connection-state.js', () => ({
        default: {
            isConnected: vi.fn(() => isConnected),
        },
    }));

    const getJSON = vi.fn();
    const get = vi.fn(async () => null);
    vi.doMock('../core/storage.js', () => ({
        default: {
            getJSON,
            setJSON: vi.fn(),
            get,
            set: vi.fn(async () => {}),
        },
    }));

    const show = vi.fn();
    vi.doMock('../features/market/network-alert.js', () => ({
        default: {
            hide: vi.fn(),
            show,
        },
    }));

    // The band module is late-bound off window.Toolasha.Utils (Core loads
    // before Utils, so the API cannot import it) — tests install it the same
    // way the page does. Pass-through by default; swap `band.current` in.
    const band = { current: null };
    globalThis.window = globalThis.window || globalThis;
    globalThis.window.Toolasha = {
        Utils: {
            marketValues: {
                refreshMarketValues: vi.fn(),
                clampToBand: (price) => {
                    if (typeof price !== 'number' || !band.current) return price ?? null;
                    return Math.min(Math.max(price, band.current.min), band.current.max);
                },
            },
        },
    };

    return { getJSON, get, show, band };
};

describe('MarketAPI fetch', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubGlobal('fetch', vi.fn());
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('returns cached data when disconnected', async () => {
        // Arrange
        const cachedPayload = {
            marketData: { items: [] },
            timestamp: 123,
        };
        const { getJSON } = createMocks(false);
        getJSON.mockResolvedValue(cachedPayload);

        const { default: marketAPI } = await import('./marketplace.js');

        // Act
        const result = await marketAPI.fetch(true);

        // Assert
        expect(result).toEqual(cachedPayload.marketData);
        expect(getJSON).toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    test('returns null when disconnected without cache', async () => {
        // Arrange
        const { getJSON } = createMocks(false);
        getJSON.mockResolvedValue(null);

        const { default: marketAPI } = await import('./marketplace.js');

        // Act
        const result = await marketAPI.fetch(true);

        // Assert
        expect(result).toBeNull();
        expect(fetch).not.toHaveBeenCalled();
    });

    test('surfaces a 403 rate-limit plainly and falls back instead of throwing', async () => {
        // Arrange: connected, the API returns a CloudFront rate-limit block, and
        // there is no cache to fall back to.
        const { getJSON, show } = createMocks(true);
        getJSON.mockResolvedValue(null);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        fetch.mockResolvedValue({ ok: false, status: 403, statusText: 'Forbidden' });

        const { default: marketAPI } = await import('./marketplace.js');

        // Act
        const result = await marketAPI.fetch(true);

        // Assert: it does not throw, it names the rate-limit in the console, and
        // it shows a rate-limit-specific network alert rather than a generic one.
        expect(result).toBeNull();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('403'));
        expect(show).toHaveBeenCalledWith(expect.stringMatching(/rate-limited/i));

        warn.mockRestore();
        error.mockRestore();
    });
});

describe('MarketAPI automatic snapshot refresh', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.useFakeTimers();
        vi.stubGlobal('fetch', vi.fn());
        // An uncontended Web Lock, granted at once; the cross-tab tests install their own
        vi.stubGlobal('navigator', { locks: { request: async (name, _options, callback) => callback({ name }) } });
        // No spread unless a test asks for one, so the cadence tests read exact expiries
        vi.spyOn(Math, 'random').mockReturnValue(0);
        createMocks(true);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    test('each check lands a random 0-60 s after the cache expiry', async () => {
        Math.random.mockReturnValue(0.5);
        const { default: marketAPI } = await import('./marketplace.js');
        const refresh = vi.spyOn(marketAPI, 'fetch').mockResolvedValue(null);

        marketAPI.startAutoRefresh();
        await vi.advanceTimersByTimeAsync(marketAPI.CACHE_DURATION + 29_999);
        expect(refresh).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(refresh).toHaveBeenCalledTimes(1);
        marketAPI.stopAutoRefresh();
    });

    test('a tab whose spread-out check finds the shared cache already refreshed does not fetch', async () => {
        Math.random.mockReturnValue(0.5);
        vi.setSystemTime(1_000_000);
        const { get, getJSON } = createMocks(true);
        let cachedAt = Date.now() - 14 * 60_000;
        get.mockImplementation(async (key) => (key === 'Toolasha_marketAPI_timestamp' ? cachedAt : null));
        getJSON.mockImplementation(async (key) =>
            key === 'Toolasha_marketAPI_json'
                ? { marketData: { '/items/cheese': { 0: { a: 20, b: 19 } } }, timestamp: 1 }
                : {}
        );
        fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ marketData: { '/items/cheese': { 0: { a: 21, b: 20 } } }, timestamp: 2 }),
        });
        const { default: marketAPI } = await import('./marketplace.js');

        marketAPI.startAutoRefresh();
        await marketAPI.fetch();

        // The shared cache expires a minute from now; another tab refreshes it ten seconds after
        await vi.advanceTimersByTimeAsync(70_000);
        cachedAt = Date.now();
        await vi.advanceTimersByTimeAsync(20_000);

        expect(fetch).not.toHaveBeenCalled();
        marketAPI.stopAutoRefresh();
    });

    test('two tabs whose checks land together make one request between them', async () => {
        // A hidden tab's timers are batched to whole minutes, so two background tabs'
        // spread-out checks can still fire at the same instant
        vi.setSystemTime(1_000_000);
        const shared = new Map([
            ['Toolasha_marketAPI_timestamp', Date.now() - 20 * 60_000],
            ['Toolasha_marketAPI_json', { marketData: { '/items/cheese': { 0: { a: 20, b: 19 } } }, timestamp: 1 }],
        ]);
        const write = (key, value, _store, immediate) => {
            // A debounced write reaches the shared store only after the tab's 3 s debounce
            if (immediate) shared.set(key, value);
            else setTimeout(() => shared.set(key, value), 3000);
            return Promise.resolve(true);
        };
        vi.doMock('../core/storage.js', () => ({
            default: {
                get: vi.fn(async (key) => shared.get(key) ?? null),
                getJSON: vi.fn(async (key, _store, fallback) => shared.get(key) ?? fallback),
                set: vi.fn(write),
                setJSON: vi.fn(write),
            },
        }));
        const held = new Map();
        vi.stubGlobal('navigator', {
            locks: {
                request: async (name, options, callback) => {
                    const previous = held.get(name) ?? Promise.resolve();
                    let release;
                    const mine = new Promise((resolve) => {
                        release = resolve;
                    });
                    held.set(
                        name,
                        previous.then(() => mine)
                    );
                    await previous;
                    try {
                        return await callback({ name });
                    } finally {
                        release();
                    }
                },
            },
        });
        fetch.mockImplementation(async () => {
            await new Promise((resolve) => setTimeout(resolve, 500));
            return {
                ok: true,
                json: async () => ({ marketData: { '/items/cheese': { 0: { a: 21, b: 20 } } }, timestamp: 2 }),
            };
        });
        const { default: firstTab } = await import('./marketplace.js');
        const secondTab = new firstTab.constructor();

        firstTab.startAutoRefresh();
        secondTab.startAutoRefresh();
        await vi.advanceTimersByTimeAsync(firstTab.CACHE_DURATION + 5_000);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(secondTab.getPrice('/items/cheese', 0)).toEqual(firstTab.getPrice('/items/cheese', 0));
        firstTab.stopAutoRefresh();
        secondTab.stopAutoRefresh();
    });

    test('a refresh another tab never finishes stops holding up this tab after the wait', async () => {
        vi.stubGlobal('navigator', {
            locks: {
                // Another tab holds the lock and its request never settles
                request: (_name, options) =>
                    new Promise((_resolve, reject) => {
                        options.signal?.addEventListener('abort', () => reject(new Error('AbortError')));
                    }),
            },
        });
        const { default: marketAPI } = await import('./marketplace.js');
        const refresh = vi.spyOn(marketAPI, 'fetch').mockResolvedValue(null);

        marketAPI.startAutoRefresh();
        await vi.advanceTimersByTimeAsync(marketAPI.CACHE_DURATION);
        expect(refresh).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(marketAPI.REFRESH_LOCK_WAIT_MS);
        expect(refresh).toHaveBeenCalledTimes(1);
        marketAPI.stopAutoRefresh();
    });

    test('rechecks long-lived sessions on the cache cadence without forcing a request', async () => {
        const { default: marketAPI } = await import('./marketplace.js');
        const refresh = vi.spyOn(marketAPI, 'fetch').mockResolvedValue(null);

        marketAPI.startAutoRefresh();
        await vi.advanceTimersByTimeAsync(marketAPI.CACHE_DURATION * 2);

        expect(refresh).toHaveBeenCalledTimes(2);
        expect(refresh.mock.calls).toEqual([[], []]);
        marketAPI.stopAutoRefresh();
    });

    test('starting twice still owns only one interval', async () => {
        const { default: marketAPI } = await import('./marketplace.js');
        const refresh = vi.spyOn(marketAPI, 'fetch').mockResolvedValue(null);

        marketAPI.startAutoRefresh();
        marketAPI.startAutoRefresh();
        await vi.advanceTimersByTimeAsync(marketAPI.CACHE_DURATION);

        expect(refresh).toHaveBeenCalledTimes(1);
        marketAPI.stopAutoRefresh();
    });

    test('stop clears the interval and allows a later restart', async () => {
        const { default: marketAPI } = await import('./marketplace.js');
        const refresh = vi.spyOn(marketAPI, 'fetch').mockResolvedValue(null);

        marketAPI.startAutoRefresh();
        marketAPI.stopAutoRefresh();
        await vi.advanceTimersByTimeAsync(marketAPI.CACHE_DURATION * 2);
        expect(refresh).not.toHaveBeenCalled();

        marketAPI.startAutoRefresh();
        await vi.advanceTimersByTimeAsync(marketAPI.CACHE_DURATION);
        expect(refresh).toHaveBeenCalledTimes(1);
        marketAPI.stopAutoRefresh();
    });

    test('a timer started before the startup fetch retries when that later cache actually expires', async () => {
        vi.setSystemTime(1_000_000);
        const { get, getJSON } = createMocks(true);
        const cachedAt = Date.now() + 5_000;
        get.mockImplementation(async (key) => (key === 'Toolasha_marketAPI_timestamp' ? cachedAt : 1));
        getJSON.mockImplementation(async (key) =>
            key === 'Toolasha_marketAPI_json'
                ? { marketData: { '/items/cheese': { 0: { a: 20, b: 19 } } }, timestamp: 1 }
                : {}
        );
        fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ marketData: { '/items/cheese': { 0: { a: 21, b: 20 } } }, timestamp: 2 }),
        });
        const { default: marketAPI } = await import('./marketplace.js');

        marketAPI.startAutoRefresh();
        await vi.advanceTimersByTimeAsync(marketAPI.CACHE_DURATION);
        expect(fetch).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(5_000);
        expect(fetch).toHaveBeenCalledTimes(1);
        marketAPI.stopAutoRefresh();
    });

    test('a restored nearly expired snapshot refreshes when its remaining minute expires', async () => {
        vi.setSystemTime(1_000_000);
        const { get, getJSON } = createMocks(true);
        const cachedAt = Date.now() - 14 * 60_000;
        get.mockImplementation(async (key) => (key === 'Toolasha_marketAPI_timestamp' ? cachedAt : null));
        getJSON.mockImplementation(async (key) =>
            key === 'Toolasha_marketAPI_json'
                ? { marketData: { '/items/cheese': { 0: { a: 20, b: 19 } } }, timestamp: 1 }
                : {}
        );
        fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ marketData: { '/items/cheese': { 0: { a: 21, b: 20 } } }, timestamp: 2 }),
        });
        const { default: marketAPI } = await import('./marketplace.js');

        marketAPI.startAutoRefresh();
        await marketAPI.fetch();
        expect(fetch).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetch).toHaveBeenCalledTimes(1);
        marketAPI.stopAutoRefresh();
    });

    test('a forced snapshot refresh moves the next automatic check to its new expiry', async () => {
        vi.setSystemTime(1_000_000);
        const { default: marketAPI } = await import('./marketplace.js');
        const refresh = vi.spyOn(marketAPI, 'fetch').mockResolvedValue(null);

        marketAPI.startAutoRefresh();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        marketAPI.cacheData({ marketData: {}, timestamp: 1 });

        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(refresh).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(refresh).toHaveBeenCalledTimes(1);
        marketAPI.stopAutoRefresh();
    });

    test('a stopped in-flight check cannot schedule over a restarted refresh', async () => {
        const { default: marketAPI } = await import('./marketplace.js');
        let release;
        const first = new Promise((resolve) => {
            release = resolve;
        });
        const refresh = vi
            .spyOn(marketAPI, 'fetch')
            .mockImplementationOnce(() => first)
            .mockResolvedValue(null);

        marketAPI.startAutoRefresh();
        vi.advanceTimersByTime(marketAPI.CACHE_DURATION);
        expect(refresh).toHaveBeenCalledTimes(1);

        marketAPI.stopAutoRefresh();
        marketAPI.startAutoRefresh();
        release(null);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(marketAPI.CACHE_DURATION);
        expect(refresh).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(1);
        marketAPI.stopAutoRefresh();
    });
});

describe('MarketAPI fetch in-flight dedup', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubGlobal('fetch', vi.fn());
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    /** A fetch response the API accepts, resolvable when the test says so */
    function deferredResponse() {
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        fetch.mockImplementation(async () => {
            await gate;
            return { ok: true, json: async () => ({ marketData: { items: [] }, timestamp: 123 }) };
        });
        return () => release();
    }

    test('two concurrent callers share one network request', async () => {
        // The startup case: several features fetch behind nothing but an
        // isLoaded() check, and the endpoint rate-limits bursts
        const { getJSON } = createMocks(true);
        getJSON.mockResolvedValue(null);
        const release = deferredResponse();

        const { default: marketAPI } = await import('./marketplace.js');

        const first = marketAPI.fetch();
        const second = marketAPI.fetch();
        release();
        const [a, b] = await Promise.all([first, second]);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(a).toEqual({ items: [] });
        expect(b).toEqual({ items: [] });
    });

    test('a later fetch after the first settles is its own request', async () => {
        const { getJSON } = createMocks(true);
        getJSON.mockResolvedValue(null);
        const release = deferredResponse();

        const { default: marketAPI } = await import('./marketplace.js');

        const first = marketAPI.fetch();
        release();
        await first;
        // No cache mock change: getCachedData still returns null, so this goes out again
        await marketAPI.fetch(true);

        expect(fetch).toHaveBeenCalledTimes(2);
    });

    test('a force request behind a plain one waits it out, then refreshes — never in parallel', async () => {
        const { getJSON } = createMocks(true);
        getJSON.mockResolvedValue(null);

        const { default: marketAPI } = await import('./marketplace.js');

        // Track how many requests are ever airborne at once
        let active = 0;
        let peak = 0;
        fetch.mockImplementation(async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 0));
            active -= 1;
            return { ok: true, json: async () => ({ marketData: { items: [] }, timestamp: 123 }) };
        });

        const plain = marketAPI.fetch();
        const forced = marketAPI.fetch(true);
        await Promise.all([plain, forced]);

        expect(fetch).toHaveBeenCalledTimes(2); // the force still refreshes...
        expect(peak).toBe(1); // ...but sequentially — never a burst
    });

    test('two forced requests behind a plain one still never run in parallel', async () => {
        // Two UI paths (e.g. a manual refresh button plus a patch-driven
        // invalidation) can each call fetch(true) while a startup fetch() is
        // still in flight. Both wait out the plain fetch, and neither should
        // then fire its own refresh in parallel with the other — that is
        // exactly the burst marketplace.json's rate limit trips on.
        const { getJSON } = createMocks(true);
        getJSON.mockResolvedValue(null);

        const { default: marketAPI } = await import('./marketplace.js');

        let active = 0;
        let peak = 0;
        fetch.mockImplementation(async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 0));
            active -= 1;
            return { ok: true, json: async () => ({ marketData: { items: [] }, timestamp: 123 }) };
        });

        const plain = marketAPI.fetch();
        const forcedA = marketAPI.fetch(true);
        const forcedB = marketAPI.fetch(true);
        await Promise.all([plain, forcedA, forcedB]);

        expect(peak).toBe(1); // never a burst, no matter how many forced callers stack up
    });

    test('a failed shared fetch clears the slot so the next call retries', async () => {
        const { getJSON } = createMocks(true);
        getJSON.mockResolvedValue(null);
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        fetch.mockResolvedValue({ ok: false, status: 500, statusText: 'boom' });

        const { default: marketAPI } = await import('./marketplace.js');

        const [a, b] = await Promise.all([marketAPI.fetch(), marketAPI.fetch()]);
        expect(a).toBeNull();
        expect(b).toBeNull();
        expect(fetch).toHaveBeenCalledTimes(1);

        await marketAPI.fetch();
        expect(fetch).toHaveBeenCalledTimes(2);

        error.mockRestore();
        warn.mockRestore();
    });
});

describe('MarketAPI getPrice bands', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubGlobal('fetch', vi.fn());
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('snapshot prices outside the tradable range are clamped to its edges', async () => {
        const { band } = createMocks(true);
        band.current = { min: 900, max: 1100 };
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.marketData = { '/items/x': { 0: { a: 5000, b: 100 } } };
        marketAPI.lastFetchTimestamp = 1000;
        marketAPI.pricePatchs = {};
        expect(marketAPI.getPrice('/items/x', 0)).toEqual({ ask: 1100, bid: 900 });
    });

    test('the band module is handed what the file says was really paid', async () => {
        createMocks(true);
        let paidFor = null;
        window.Toolasha.Utils.marketValues.setTradedAverageSource = (source) => {
            paidFor = source;
        };
        const { default: marketAPI } = await import('./marketplace.js');
        // One live row as the file sends it (p = average paid, v = how many)
        marketAPI.lastFetchTimestamp = Date.now();
        marketAPI.marketData = {
            '/items/ancient_lumber': { 0: { a: 216000, b: 215200, p: 216206, v: 10365 }, 3: { a: 5, b: 4 } },
            '/items/untraded': { 0: { a: 216000, b: 215200, p: 216206, v: 0 } },
            '/items/one_odd_sale': { 0: { a: 216000, b: 215200, p: 9000000, v: 1 } },
        };
        marketAPI.getPrice('/items/ancient_lumber', 0);

        expect(paidFor('/items/ancient_lumber', 0)).toBe(216206);
        expect(paidFor('/items/ancient_lumber', 3)).toBeNull();
        expect(paidFor('/items/untraded', 0)).toBeNull();
        expect(paidFor('/items/unknown', 0)).toBeNull();
        expect(paidFor('/items/one_odd_sale', 0)).toBeNull();

        marketAPI.liveSourced = true; // the live server's trades say nothing about this server's range
        expect(paidFor('/items/ancient_lumber', 0)).toBeNull();
        marketAPI.liveSourced = false;
        marketAPI.lastFetchTimestamp = Date.now() - 7 * 3_600_000;
        expect(paidFor('/items/ancient_lumber', 0)).toBeNull();
    });

    test('patched (write-through) prices are banded the same way', async () => {
        const { band } = createMocks(true);
        band.current = { min: 900, max: 1100 };
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.lastFetchTimestamp = 1000;
        marketAPI.pricePatchs = { '/items/x:0': { a: 5000, b: 100, timestamp: 2000 } };
        expect(marketAPI.getPrice('/items/x', 0)).toEqual({ ask: 1100, bid: 900 });
    });

    test('a missing side stays null — the band never invents a price', async () => {
        const { band } = createMocks(true);
        band.current = { min: 900, max: 1100 };
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.marketData = { '/items/x': { 0: { a: 1000, b: -1 } } };
        marketAPI.lastFetchTimestamp = 1000;
        marketAPI.pricePatchs = {};
        expect(marketAPI.getPrice('/items/x', 0)).toEqual({ ask: 1000, bid: null });
    });

    test('a zero-valued side reads as absent, not the band floor', async () => {
        // Nothing in the game trades at 0 — a bare `0` on a side means "no
        // price", the same as a missing side, and must never come back as
        // band.min, a price no order ever offered.
        const { band } = createMocks(true);
        band.current = { min: 900, max: 1100 };
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.marketData = { '/items/x': { 0: { a: 1000, b: 0 } } };
        marketAPI.lastFetchTimestamp = 1000;
        marketAPI.pricePatchs = {};
        expect(marketAPI.getPrice('/items/x', 0)).toEqual({ ask: 1000, bid: null });
    });

    test('a zero-valued side reads as absent through the patch path too', async () => {
        const { band } = createMocks(true);
        band.current = { min: 900, max: 1100 };
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.lastFetchTimestamp = 1000;
        marketAPI.pricePatchs = { '/items/x:0': { a: 0, b: 950, timestamp: 2000 } };
        expect(marketAPI.getPrice('/items/x', 0)).toEqual({ ask: null, bid: 950 });
    });

    test('a zero-valued side reads as absent even before the Utils bundle lands', async () => {
        createMocks(true);
        delete globalThis.window.Toolasha;
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.marketData = { '/items/x': { 0: { a: 5000, b: 0 } } };
        marketAPI.lastFetchTimestamp = 1000;
        marketAPI.pricePatchs = {};
        expect(marketAPI.getPrice('/items/x', 0)).toEqual({ ask: 5000, bid: null });
    });

    test('without a band everything passes through untouched', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.marketData = { '/items/x': { 0: { a: 5000, b: 100 } } };
        marketAPI.lastFetchTimestamp = 1000;
        marketAPI.pricePatchs = {};
        expect(marketAPI.getPrice('/items/x', 0)).toEqual({ ask: 5000, bid: 100 });
    });

    test('before the Utils bundle lands, prices pass through as they always did', async () => {
        createMocks(true);
        delete globalThis.window.Toolasha;
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.marketData = { '/items/x': { 0: { a: 5000, b: 100 } } };
        marketAPI.lastFetchTimestamp = 1000;
        marketAPI.pricePatchs = {};
        expect(marketAPI.getPrice('/items/x', 0)).toEqual({ ask: 5000, bid: 100 });
    });
});

describe('MarketAPI getPriceTimestamp', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubGlobal('fetch', vi.fn());
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('reports the snapshot time when no fresher patch exists', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.lastFetchTimestamp = 1000;
        marketAPI.pricePatchs = {};
        expect(marketAPI.getPriceTimestamp('/items/x', 0)).toBe(1000);
    });

    test('a patch newer than the snapshot wins', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.lastFetchTimestamp = 1000;
        marketAPI.pricePatchs = { '/items/x:0': { a: 1, b: 2, timestamp: 2000 } };
        expect(marketAPI.getPriceTimestamp('/items/x', 0)).toBe(2000);
    });

    test('a patch older than the snapshot is ignored', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.lastFetchTimestamp = 5000;
        marketAPI.pricePatchs = { '/items/x:0': { a: 1, b: 2, timestamp: 2000 } };
        expect(marketAPI.getPriceTimestamp('/items/x', 0)).toBe(5000);
    });

    test('null when nothing has been fetched', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.lastFetchTimestamp = 0;
        marketAPI.pricePatchs = {};
        expect(marketAPI.getPriceTimestamp('/items/x', 0)).toBeNull();
    });

    test('with no snapshot at all, a patch getPrice would serve carries its own time', async () => {
        // getPrice() serves the patch whenever it is fresher than the (absent)
        // snapshot; reporting that price's age as unknown while quoting it was
        // the one disagreement between the two.
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.lastFetchTimestamp = null;
        marketAPI.pricePatchs = { '/items/x:0': { a: 1, b: 2, timestamp: 2000 } };
        expect(marketAPI.getPrice('/items/x', 0)).toEqual({ ask: 1, bid: 2 });
        expect(marketAPI.getPriceTimestamp('/items/x', 0)).toBe(2000);
    });
});

describe('MarketAPI patch observation times', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubGlobal('fetch', vi.fn());
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('a patch with no observation time is stamped now, as order books are', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const before = Date.now();

        marketAPI.updatePrices([{ itemHrid: '/items/plank', enhancementLevel: 0, ask: 50, bid: 40 }]);

        const stamped = marketAPI.pricePatchs['/items/plank:0'].timestamp;
        expect(stamped).toBeGreaterThanOrEqual(before);
        expect(stamped).toBeLessThanOrEqual(Date.now());
    });

    test('a sighting carries its own time, so a stale one stays stale', async () => {
        // The whole point: a fifty-minute-old third-party sighting stamped
        // `Date.now()` read as "just now" and beat a genuinely fresh figure
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const fiftyMinutesAgo = Date.now() - 50 * 60 * 1000;
        marketAPI.lastFetchTimestamp = Date.now() - 10 * 60 * 1000;

        marketAPI.updatePrice('/items/plank', 0, 50, 40, fiftyMinutesAgo);

        expect(marketAPI.pricePatchs['/items/plank:0'].timestamp).toBe(fiftyMinutesAgo);
        // Older than the snapshot, so the snapshot's own time is what is reported
        expect(marketAPI.getPriceTimestamp('/items/plank', 0)).toBe(marketAPI.lastFetchTimestamp);
    });

    test('a sighting newer than the snapshot still wins, at its own time', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
        marketAPI.lastFetchTimestamp = Date.now() - 40 * 60 * 1000;

        marketAPI.updatePrice('/items/plank', 0, 50, 40, fiveMinutesAgo);

        expect(marketAPI.getPriceTimestamp('/items/plank', 0)).toBe(fiveMinutesAgo);
        expect(marketAPI.getPrice('/items/plank', 0)).toMatchObject({ ask: 50, bid: 40 });
    });

    test('an observation from the future is a clock disagreement, not fresher data', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');

        marketAPI.updatePrice('/items/plank', 0, 50, 40, Date.now() + 60 * 60 * 1000);

        expect(marketAPI.pricePatchs['/items/plank:0'].timestamp).toBeLessThanOrEqual(Date.now());
    });
});

describe('MarketAPI price patch notifications', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('a single updatePrice still notifies, once the coalescing window closes', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const listener = vi.fn();
        marketAPI.on(listener);

        marketAPI.updatePrice('/items/plank', 0, 50, 40);

        expect(listener).not.toHaveBeenCalled();
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(marketAPI.getPrice('/items/plank', 0)).toMatchObject({ ask: 50, bid: 40 });
    });

    test('a burst of updatePrice calls notifies once', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const listener = vi.fn();
        marketAPI.on(listener);

        for (let level = 0; level <= 20; level++) {
            marketAPI.updatePrice('/items/sword', level, 100 + level, 90 + level);
        }
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

        expect(listener).toHaveBeenCalledTimes(1);
        expect(marketAPI.getPrice('/items/sword', 20)).toMatchObject({ ask: 120, bid: 110 });
    });

    test('updatePrices writes every patch, saves once and notifies once', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const { default: storage } = await import('../core/storage.js');
        const listener = vi.fn();
        marketAPI.on(listener);

        marketAPI.updatePrices([
            { itemHrid: '/items/sword', enhancementLevel: 0, ask: 100, bid: 90 },
            { itemHrid: '/items/sword', enhancementLevel: 1, ask: 110, bid: null },
            null,
        ]);
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

        expect(storage.setJSON).toHaveBeenCalledTimes(1);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(marketAPI.getPrice('/items/sword', 0)).toMatchObject({ ask: 100, bid: 90 });
        expect(marketAPI.getPrice('/items/sword', 1)).toMatchObject({ ask: 110 });
    });

    test('an empty updatePrices neither saves nor notifies', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const { default: storage } = await import('../core/storage.js');
        const listener = vi.fn();
        marketAPI.on(listener);

        marketAPI.updatePrices([]);
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

        expect(storage.setJSON).not.toHaveBeenCalled();
        expect(listener).not.toHaveBeenCalled();
    });

    test('a direct notification absorbs a pending coalesced one', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const listener = vi.fn();
        marketAPI.on(listener);

        marketAPI.updatePrice('/items/plank', 0, 50, 40);
        marketAPI.notifyListeners();
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

        expect(listener).toHaveBeenCalledTimes(1);
    });
});

describe('MarketAPI change descriptor', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000_000);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /** A real-shaped snapshot: hrid -> level -> {a, b} */
    const book = () => ({
        '/items/holy_cheese': { 0: { a: 900, b: 850 } },
        '/items/holy_sword': { 0: { a: 2_000_000, b: 1_900_000 }, 13: { a: 90_000_000, b: 80_000_000 } },
    });

    test('a patch burst hands listeners the keys whose price moved', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI._installSnapshot(book(), 999_000);
        // A fetch sends its notification right after installing; only patches follow
        marketAPI.notifyListeners();
        const listener = vi.fn();
        marketAPI.on(listener);

        marketAPI.updatePrices([
            { itemHrid: '/items/holy_sword', enhancementLevel: 13, ask: 95_000_000, bid: 80_000_000 },
            // Same top of book as the snapshot: its age refreshes, its price does not move
            { itemHrid: '/items/holy_cheese', enhancementLevel: 0, ask: 900, bid: 850 },
        ]);
        marketAPI.updatePrice('/items/holy_sword', 14, 120_000_000, null);
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

        expect(listener).toHaveBeenCalledTimes(1);
        const change = listener.mock.calls[0][0];
        expect(change.full).toBe(false);
        expect([...change.keys].sort()).toEqual(['/items/holy_sword:13', '/items/holy_sword:14']);
        expect([...change.hrids]).toEqual(['/items/holy_sword']);
        expect(change.touched.has('/items/holy_cheese:0')).toBe(true);
    });

    test('re-confirming prices already held notifies with nothing moved', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI._installSnapshot(book(), 999_000);
        // A fetch sends its notification right after installing; only patches follow
        marketAPI.notifyListeners();
        const listener = vi.fn();
        marketAPI.on(listener);
        const before = marketAPI.priceVersion;

        marketAPI.updatePrice('/items/holy_cheese', 0, 900, 850);
        // A zero side reads as absent, so it equals a missing one
        marketAPI.updatePrice('/items/holy_sword', 0, 2_000_000, 1_900_000);
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

        const change = listener.mock.calls[0][0];
        expect(change.full).toBe(false);
        expect(change.keys.size).toBe(0);
        expect(marketAPI.priceVersion).toBe(before);
    });

    test('a book with no price where the snapshot had none still counts when it now has one', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI._installSnapshot(book(), 999_000);
        // A fetch sends its notification right after installing; only patches follow
        marketAPI.notifyListeners();
        const listener = vi.fn();
        marketAPI.on(listener);

        // An empty book where the snapshot had no level at all: {ask: null, bid: null} is not "none"
        marketAPI.updatePrice('/items/holy_cheese', 5, null, null);
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

        expect([...listener.mock.calls[0][0].keys]).toEqual(['/items/holy_cheese:5']);
    });

    test('a keyless scheduleNotify (a custom price edit) is a full change', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const listener = vi.fn();
        marketAPI.on(listener);

        marketAPI.updatePrice('/items/holy_cheese', 0, 950, 850);
        const seen = marketAPI.priceVersion;
        marketAPI.scheduleNotify();
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener.mock.calls[0][0].full).toBe(true);
        // A reader keyed on the version sees the edit too
        expect(marketAPI.changesSince(seen).full).toBe(true);
    });

    test('a direct notification is a full change and absorbs the pending keys', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const listener = vi.fn();
        marketAPI.on(listener);

        marketAPI.updatePrice('/items/holy_cheese', 0, 950, 850);
        marketAPI.notifyListeners();
        marketAPI.updatePrice('/items/holy_cheese', 0, 960, 850);
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

        expect(listener.mock.calls[0][0].full).toBe(true);
        expect([...listener.mock.calls[1][0].keys]).toEqual(['/items/holy_cheese:0']);
    });

    test('changesSince reports moved keys, and a new snapshot as full', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI._installSnapshot(book(), 999_000);
        const seen = marketAPI.priceVersion;

        marketAPI.updatePrice('/items/holy_cheese', 0, 950, 850);
        expect(marketAPI.changesSince(seen)).toMatchObject({ full: false });
        expect([...marketAPI.changesSince(seen).hrids]).toEqual(['/items/holy_cheese']);
        expect(marketAPI.changesSince(marketAPI.priceVersion).keys.size).toBe(0);

        // Same API timestamp: the snapshot already held, nothing replaced
        expect(marketAPI._installSnapshot(book(), 999_000)).toBe(false);
        expect(marketAPI.changesSince(seen).full).toBe(false);
        expect(marketAPI._installSnapshot(book(), 999_600)).toBe(true);
        expect(marketAPI.changesSince(seen).full).toBe(true);
    });

    test('an older copy does not replace the newer snapshot held', async () => {
        const { getJSON } = createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const now = 999_600;
        const serve = (ask, timestamp) =>
            vi.stubGlobal(
                'fetch',
                vi.fn(async () => ({
                    ok: true,
                    json: async () => ({ marketData: { '/items/holy_cheese': { 0: { a: ask, b: -1 } } }, timestamp }),
                }))
            );
        getJSON.mockResolvedValue(null);
        serve(900, now);
        await marketAPI.fetch(true);

        // A lagging CDN edge answers the next refresh with the hour before
        serve(700, now - 3600);
        await marketAPI.fetch(true);
        expect(marketAPI.getPrice('/items/holy_cheese', 0)).toEqual({ ask: 900, bid: null });
        expect(marketAPI.getPriceTimestamp('/items/holy_cheese', 0)).toBe(now * 1000);

        // So does the stored cache, when the newer copy never reached storage and the next fetch fails
        getJSON.mockImplementation(async (key) =>
            key === 'Toolasha_marketAPI_json'
                ? { marketData: { '/items/holy_cheese': { 0: { a: 700, b: -1 } } }, timestamp: now - 3600 }
                : null
        );
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => {
                throw new Error('offline');
            })
        );
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await marketAPI.fetch(true);
        expect(marketAPI.getPrice('/items/holy_cheese', 0).ask).toBe(900);

        // A newer one still lands
        serve(950, now + 600);
        await marketAPI.fetch(true, { ignoreFailureDeferral: true });
        expect(marketAPI.getPrice('/items/holy_cheese', 0).ask).toBe(950);
    });

    test('a re-read of the cached snapshot notifies without a full change', async () => {
        const { get, getJSON } = createMocks(true);
        const cachedAt = Date.now();
        get.mockImplementation(async (key) => (key === 'Toolasha_marketAPI_timestamp' ? cachedAt : 1));
        getJSON.mockImplementation(async (key) =>
            key === 'Toolasha_marketAPI_json' ? { marketData: book(), timestamp: 999_000 } : {}
        );
        const { default: marketAPI } = await import('./marketplace.js');
        const listener = vi.fn();
        marketAPI.on(listener);

        await marketAPI.fetch();
        await marketAPI.fetch();

        expect(listener).toHaveBeenCalledTimes(2);
        expect(listener.mock.calls[0][0].full).toBe(true);
        expect(listener.mock.calls[1][0]).toMatchObject({ full: false });
        expect(listener.mock.calls[1][0].keys.size).toBe(0);
    });

    test('a snapshot installed by the silent cache fallbacks still reads as a full change', async () => {
        for (const connected of [false, true]) {
            vi.resetModules();
            const { getJSON } = createMocks(connected);
            getJSON.mockImplementation(async (key) =>
                key === 'Toolasha_marketAPI_json' ? { marketData: book(), timestamp: 999_000 } : {}
            );
            // Connected: a failed fetch falls back to the expired cache (a refusal ends in the catch)
            vi.stubGlobal(
                'fetch',
                vi.fn(async () => {
                    throw new Error('offline');
                })
            );
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            vi.spyOn(console, 'error').mockImplementation(() => {});
            const { default: marketAPI } = await import('./marketplace.js');
            const listener = vi.fn();
            marketAPI.on(listener);

            await marketAPI.fetch(true);
            // A patch burst follows before anything else notifies
            marketAPI.updatePrice('/items/holy_cheese', 0, 950, 850);
            vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

            expect(listener, `connected=${connected}`).toHaveBeenCalled();
            expect(
                listener.mock.calls.some(([change]) => change.full),
                `connected=${connected}`
            ).toBe(true);
            vi.unstubAllGlobals();
        }
    });

    test('recordPriceReads sees every getPrice key until stopped', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI._installSnapshot(book(), 999_000);

        const recorder = marketAPI.recordPriceReads();
        marketAPI.getPrice('/items/holy_cheese');
        marketAPI.getPrice('/items/holy_sword', 13);
        marketAPI.getPrice('/items/holy_sword', 13);
        marketAPI.notePriceReads(['/items/lumber:0']);
        recorder.stop();
        marketAPI.getPrice('/items/holy_sword', 0);

        expect([...recorder.keys].sort()).toEqual(['/items/holy_cheese:0', '/items/holy_sword:13', '/items/lumber:0']);
        expect(recorder.wide).toBe(false);
    });
});

describe('MarketAPI patch freshness ordering', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.useFakeTimers();
        vi.setSystemTime(100_000);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test('an older pooled sighting cannot replace a newer live order book', async () => {
        createMocks(true);
        const { default: marketAPI } = await import('./marketplace.js');
        const { default: storage } = await import('../core/storage.js');
        const listener = vi.fn();
        marketAPI.on(listener);
        marketAPI.lastFetchTimestamp = 50_000;
        marketAPI.updatePrice('/items/plank', 0, 100, 90, 90_000);
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);
        storage.setJSON.mockClear();
        listener.mockClear();

        marketAPI.updatePrice('/items/plank', 0, 60, 50, 60_000);
        vi.advanceTimersByTime(marketAPI.NOTIFY_COALESCE_MS);

        expect(marketAPI.getPrice('/items/plank')).toEqual({ ask: 100, bid: 90 });
        expect(marketAPI.getPriceTimestamp('/items/plank')).toBe(90_000);
        expect(storage.setJSON).not.toHaveBeenCalled();
        expect(listener).not.toHaveBeenCalled();
    });

    test('a pending storage read retains live patches and still imports newer stored patches', async () => {
        const { get, getJSON } = createMocks(true);
        get.mockResolvedValue(1);
        const { promise, resolve } = Promise.withResolvers();
        getJSON.mockReturnValue(promise);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.lastFetchTimestamp = 50_000;

        const loading = marketAPI.loadPatches();
        await Promise.resolve();
        expect(getJSON).toHaveBeenCalled();
        marketAPI.updatePrice('/items/plank', 0, 100, 90, 90_000);
        marketAPI.updatePrice('/items/milk', 0, 30, 20, 90_000);
        marketAPI.updatePrice('/items/cheese', 0, 50, 40, 60_000);
        resolve({
            '/items/plank:0': { a: 60, b: 50, timestamp: 60_000 },
            '/items/cheese:0': { a: 70, b: 60, timestamp: 95_000 },
        });
        await loading;

        expect(marketAPI.getPrice('/items/plank')).toEqual({ ask: 100, bid: 90 });
        expect(marketAPI.getPrice('/items/milk')).toEqual({ ask: 30, bid: 20 });
        expect(marketAPI.getPrice('/items/cheese')).toEqual({ ask: 70, bid: 60 });
    });

    test('an unreadable patch cache does not erase prices already observed in this session', async () => {
        const { get, getJSON } = createMocks(true);
        get.mockResolvedValue(1);
        getJSON.mockRejectedValue(new Error('storage unavailable'));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.updatePrice('/items/plank', 0, 100, 90, 90_000);

        await marketAPI.loadPatches();

        expect(marketAPI.getPrice('/items/plank')).toEqual({ ask: 100, bid: 90 });
    });

    test('patch migration drops the old stored format while preserving current-session observations', async () => {
        const { get, getJSON } = createMocks(true);
        get.mockResolvedValue(0);
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI.updatePrice('/items/plank', 0, 100, 90, 90_000);

        await marketAPI.loadPatches();

        expect(getJSON).not.toHaveBeenCalled();
        expect(marketAPI.getPrice('/items/plank')).toEqual({ ask: 100, bid: 90 });
    });
});

/**
 * The snapshot cache is kept valid by an age, and an age is a subtraction
 * against a clock that can step backwards.
 */
describe('MarketAPI snapshot cache age', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubGlobal('fetch', vi.fn());
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('a cache stamped in the future is expired, not eternally fresh', async () => {
        // The clock stepped back an hour after the cache was written (an NTP
        // correction). `now - stamped` is negative, which is not "younger than
        // fifteen minutes" — read that way the snapshot is pinned as current
        // until the clock catches up, and every price quoted off it is an hour
        // old while claiming to be minutes old.
        const { getJSON, get } = createMocks(true);
        get.mockResolvedValue(Date.now() + 60 * 60 * 1000);
        getJSON.mockResolvedValue({ marketData: { '/items/cheese': { 0: { a: 10, b: 9 } } }, timestamp: 1 });
        fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ marketData: { '/items/cheese': { 0: { a: 20, b: 19 } } }, timestamp: 2 }),
        });

        const { default: marketAPI } = await import('./marketplace.js');
        await marketAPI.fetch();

        // It went to the network rather than serving the future-stamped cache
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(marketAPI.getPrice('/items/cheese')).toEqual({ ask: 20, bid: 19 });
    });
});

describe('MarketAPI endpoint origin', () => {
    const hadLocation = 'location' in globalThis;
    const originalLocation = globalThis.location;

    beforeEach(() => {
        vi.resetModules();
        createMocks(true);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        if (hadLocation) globalThis.location = originalLocation;
        else delete globalThis.location;
    });

    test.each([
        'https://www.milkywayidle.com',
        'https://test.milkywayidle.com',
        'https://www.milkywayidlecn.com',
        'https://milkywayidlecn.com',
        'https://test.milkywayidlecn.com',
    ])('%s reads its own copy', async (origin) => {
        globalThis.location = { origin, hostname: new URL(origin).hostname };
        const { default: marketAPI } = await import('./marketplace.js');
        expect(marketAPI.API_URL).toBe(`${origin}/game_data/marketplace.json`);
    });

    test('a sim site falls back to the international copy', async () => {
        globalThis.location = { origin: 'https://example.com', hostname: 'example.com' };
        const { default: marketAPI } = await import('./marketplace.js');
        expect(marketAPI.API_URL).toBe('https://www.milkywayidle.com/game_data/marketplace.json');
    });
});

describe('MarketAPI persisted retry deferral', () => {
    const RETRY_KEY = 'Toolasha_marketAPI_retry';
    const NOW = 10_000_000;
    let store;

    /** An in-memory storage shared by every module instance, so a "reload" sees the same data. */
    const installMocks = (isConnected = true) => {
        vi.doMock('../core/connection-state.js', () => ({ default: { isConnected: () => isConnected } }));
        vi.doMock('../core/storage.js', () => ({
            default: {
                get: vi.fn(async (key) => store.get(key) ?? null),
                getJSON: vi.fn(async (key, _s, fallback) => (store.has(key) ? store.get(key) : fallback)),
                set: vi.fn(async (key, value) => void store.set(key, value)),
                setJSON: vi.fn(async (key, value) => void store.set(key, value)),
                delete: vi.fn(async (key) => void store.delete(key)),
                update: vi.fn(async (key, mutate) => {
                    const next = mutate(store.get(key), store.has(key));
                    if (next === undefined) return { written: false, value: store.get(key) };
                    store.set(key, next);
                    return { written: true, value: next };
                }),
            },
        }));
        vi.doMock('../features/market/network-alert.js', () => ({ default: { hide: vi.fn(), show: vi.fn() } }));
    };

    const staleCache = () => {
        store.set('Toolasha_marketAPI_json', {
            marketData: { '/items/cheese': { 0: { a: 20, b: 19 } } },
            timestamp: 1,
        });
        // Older than the 15-minute cache duration
        store.set('Toolasha_marketAPI_timestamp', NOW - 60 * 60_000);
    };

    const refusal = (status, retryAfter) => ({
        ok: false,
        status,
        statusText: 'refused',
        headers: { get: (name) => (name === 'Retry-After' ? retryAfter : null) },
    });

    beforeEach(() => {
        vi.resetModules();
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        store = new Map();
        vi.stubGlobal('fetch', vi.fn());
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        installMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.doUnmock('../core/storage.js');
    });

    test('a plain failure in one tab does not downgrade an active rate-limit deferral from another tab', async () => {
        staleCache();
        store.set(RETRY_KEY, { until: NOW + 5 * 60_000, rateLimited: true });
        const { default: marketAPI } = await import('./marketplace.js');

        await marketAPI.recordDeferral(false);

        expect(store.get(RETRY_KEY)).toMatchObject({ until: NOW + 5 * 60_000, rateLimited: true });
    });

    test('a recorded deferral moves the pending auto-refresh check to the retry time', async () => {
        const { default: marketAPI } = await import('./marketplace.js');
        const check = vi.spyOn(marketAPI, '_fetchUnderRefreshLock').mockResolvedValue(null);
        marketAPI._cacheExpiresAt = NOW + 15 * 60_000;
        marketAPI.startAutoRefresh();

        await marketAPI.recordDeferral(false);
        // 60 s deferral plus at most 60 s of jitter, well before the old 15-minute check
        await vi.advanceTimersByTimeAsync(121_000);

        expect(check).toHaveBeenCalled();
        marketAPI.stopAutoRefresh?.();
    });

    test('Fetch Latest Prices keeps the old snapshot when the forced request is refused', async () => {
        staleCache();
        fetch.mockResolvedValue(refusal(429));
        const { default: marketAPI } = await import('./marketplace.js');

        const data = await marketAPI.clearCacheAndRefetch();

        expect(store.has('Toolasha_marketAPI_json')).toBe(true);
        // The press reports the failure; the snapshot still serves every other reader
        expect(data).toBeNull();
        expect(marketAPI.marketData).toEqual({ '/items/cheese': { 0: { a: 20, b: 19 } } });
    });

    test('a success does not erase a deferral another tab recorded while the request was in flight', async () => {
        staleCache();
        const { default: marketAPI } = await import('./marketplace.js');
        // The other tab's refusal lands after this request was sent
        store.set(RETRY_KEY, { until: NOW + 5 * 60_000, rateLimited: true, at: NOW + 5 });

        await marketAPI.clearDeferral(NOW);

        expect(store.get(RETRY_KEY)).toMatchObject({ rateLimited: true });
        await marketAPI.clearDeferral(NOW + 10);
        expect(store.get(RETRY_KEY) ?? null).toBeNull();
    });

    test('a 429 with Retry-After: 600 defers 600 s', async () => {
        staleCache();
        fetch.mockResolvedValue(refusal(429, '600'));
        const { default: marketAPI } = await import('./marketplace.js');

        await marketAPI.fetch();

        expect(store.get(RETRY_KEY)).toMatchObject({ until: NOW + 600_000, rateLimited: true });
    });

    test('an HTTP-date Retry-After is honored when larger than the base', async () => {
        staleCache();
        fetch.mockResolvedValue(refusal(429, new Date(NOW + 900_000).toUTCString()));
        const { default: marketAPI } = await import('./marketplace.js');

        await marketAPI.fetch();

        expect(store.get(RETRY_KEY).until).toBe(NOW + 900_000);
    });

    test('a 403 without the header defers 5 minutes', async () => {
        staleCache();
        fetch.mockResolvedValue(refusal(403));
        const { default: marketAPI } = await import('./marketplace.js');

        await marketAPI.fetch();

        expect(store.get(RETRY_KEY)).toMatchObject({ until: NOW + 300_000, rateLimited: true });
    });

    test('a Retry-After shorter than the base does not shorten it', async () => {
        staleCache();
        fetch.mockResolvedValue(refusal(429, '5'));
        const { default: marketAPI } = await import('./marketplace.js');

        await marketAPI.fetch();

        expect(store.get(RETRY_KEY).until).toBe(NOW + 300_000);
    });

    test('a plain failure defers 60 s', async () => {
        staleCache();
        fetch.mockRejectedValue(new Error('network down'));
        const { default: marketAPI } = await import('./marketplace.js');

        await marketAPI.fetch();

        expect(store.get(RETRY_KEY)).toMatchObject({ until: NOW + 60_000, rateLimited: false });
    });

    test('within the deferral no request is made and the cache is served', async () => {
        staleCache();
        store.set(RETRY_KEY, { until: NOW + 30_000, rateLimited: false });
        const { default: marketAPI } = await import('./marketplace.js');

        const result = await marketAPI.fetch();
        const forced = await marketAPI.fetch(true);

        expect(fetch).not.toHaveBeenCalled();
        expect(result).toEqual({ '/items/cheese': { 0: { a: 20, b: 19 } } });
        expect(forced).toEqual(result);
    });

    test('within the deferral and without a cache the data is unavailable', async () => {
        store.set(RETRY_KEY, { until: NOW + 30_000, rateLimited: true });
        const { default: marketAPI } = await import('./marketplace.js');

        expect(await marketAPI.fetch()).toBeNull();
        expect(fetch).not.toHaveBeenCalled();
    });

    test('a deferral persisted by one instance is honored by a reloaded one', async () => {
        staleCache();
        fetch.mockResolvedValue(refusal(403));
        const first = (await import('./marketplace.js')).default;
        await first.fetch();
        expect(fetch).toHaveBeenCalledTimes(1);

        vi.resetModules();
        installMocks();
        vi.advanceTimersByTime(60_000);
        const reloaded = (await import('./marketplace.js')).default;
        expect(reloaded).not.toBe(first);

        const result = await reloaded.fetch();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ '/items/cheese': { 0: { a: 20, b: 19 } } });
    });

    test('the request resumes once the deferral has passed', async () => {
        staleCache();
        store.set(RETRY_KEY, { until: NOW + 60_000, rateLimited: false });
        fetch.mockResolvedValue({ ok: true, json: async () => ({ marketData: { x: {} }, timestamp: 5 }) });
        const { default: marketAPI } = await import('./marketplace.js');
        vi.advanceTimersByTime(60_001);

        await marketAPI.fetch();

        expect(fetch).toHaveBeenCalledTimes(1);
    });

    test('a successful fetch clears the deferral', async () => {
        staleCache();
        store.set(RETRY_KEY, { until: NOW + 1, rateLimited: true });
        fetch.mockResolvedValue({ ok: true, json: async () => ({ marketData: { x: {} }, timestamp: 5 }) });
        const { default: marketAPI } = await import('./marketplace.js');
        vi.advanceTimersByTime(2);

        await marketAPI.fetch();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(store.get(RETRY_KEY) ?? null).toBeNull();
    });

    test('a deferral further out than any we write (clock stepped back) is ignored', async () => {
        staleCache();
        store.set(RETRY_KEY, { until: NOW + 24 * 3_600_000, rateLimited: true });
        fetch.mockResolvedValue({ ok: true, json: async () => ({ marketData: { x: {} }, timestamp: 5 }) });
        const { default: marketAPI } = await import('./marketplace.js');

        await marketAPI.fetch();

        expect(fetch).toHaveBeenCalledTimes(1);
    });

    test('Fetch Latest Prices may skip a 60 s failure deferral but not a 403/429 one', async () => {
        staleCache();
        store.set(RETRY_KEY, { until: NOW + 30_000, rateLimited: false });
        fetch.mockResolvedValue({ ok: true, json: async () => ({ marketData: { x: {} }, timestamp: 5 }) });
        const { default: marketAPI } = await import('./marketplace.js');

        expect(await marketAPI.clearCacheAndRefetch()).toEqual({ x: {} });
        expect(fetch).toHaveBeenCalledTimes(1);

        store.set(RETRY_KEY, { until: NOW + 120_000, rateLimited: true });
        store.set('Toolasha_marketAPI_json', { marketData: { y: {} }, timestamp: 1 });
        fetch.mockClear();

        expect(await marketAPI.clearCacheAndRefetch()).toBeNull();
        expect(fetch).not.toHaveBeenCalled();
        expect(await marketAPI.getRateLimitRetryAt()).toBe(NOW + 120_000);
        // The cache was left alone, so it still serves
        expect(store.has('Toolasha_marketAPI_json')).toBe(true);
    });

    describe('when the API serves a copy older than the one held', () => {
        const DATA_KEY = 'Toolasha_marketAPI_json';
        const STAMP_KEY = 'Toolasha_marketAPI_timestamp';
        const book = (ask) => ({ '/items/cheese': { 0: { a: ask, b: 1 } } });
        const serve = (ask, timestamp) =>
            fetch.mockResolvedValue({ ok: true, json: async () => ({ marketData: book(ask), timestamp }) });
        /** A page holding the 900-ask copy of API time 900, its stored cache just expired */
        const heldAndExpired = async () => {
            serve(900, 900);
            const { default: marketAPI } = await import('./marketplace.js');
            await marketAPI.fetch();
            expect(store.get(DATA_KEY)).toMatchObject({ timestamp: 900 });
            vi.advanceTimersByTime(marketAPI.CACHE_DURATION + 1);
            fetch.mockClear();
            serve(700, 700);
            return marketAPI;
        };

        test('the stored copy is kept, not stamped, and the API is asked once per cycle', async () => {
            const marketAPI = await heldAndExpired();
            const stamp = store.get(STAMP_KEY);

            for (let i = 0; i < 3; i++) await marketAPI.fetch();
            expect(fetch).toHaveBeenCalledTimes(1);
            expect(marketAPI.getPrice('/items/cheese').ask).toBe(900);
            expect(store.get(DATA_KEY)).toMatchObject({ timestamp: 900 });
            expect(store.get(STAMP_KEY)).toBe(stamp);

            // A refused older copy again, then a newer one: neither cycle is skipped
            vi.advanceTimersByTime(marketAPI.CACHE_DURATION + 1);
            await marketAPI.fetch();
            expect(fetch).toHaveBeenCalledTimes(2);
            serve(950, 1800);
            vi.advanceTimersByTime(marketAPI.CACHE_DURATION + 1);
            await marketAPI.fetch();
            await marketAPI.fetch();
            expect(fetch).toHaveBeenCalledTimes(3);
            expect(marketAPI.getPrice('/items/cheese').ask).toBe(950);
            expect(store.get(DATA_KEY)).toMatchObject({ timestamp: 1800 });
        });

        test('the automatic refresh goes on, once per cycle', async () => {
            const marketAPI = await heldAndExpired();
            marketAPI.AUTO_REFRESH_JITTER_MS = 0;
            await marketAPI.fetch();
            marketAPI.startAutoRefresh();
            try {
                fetch.mockClear();
                await vi.advanceTimersByTimeAsync(3 * marketAPI.CACHE_DURATION + 10);
                expect(fetch).toHaveBeenCalledTimes(3);
            } finally {
                marketAPI.stopAutoRefresh();
            }
        });

        test('Fetch Latest Prices does not report it as an update, but an unchanged copy still is', async () => {
            const marketAPI = await heldAndExpired();
            expect(await marketAPI.clearCacheAndRefetch()).toBeNull();
            expect(await marketAPI.getRateLimitRetryAt()).toBe(0);
            expect(marketAPI.getPrice('/items/cheese').ask).toBe(900);

            serve(900, 900);
            expect(await marketAPI.clearCacheAndRefetch()).toEqual(book(900));
            serve(950, 1800);
            expect(await marketAPI.clearCacheAndRefetch()).toEqual(book(950));
        });

        test('a newer copy another tab stored is picked up during the wait', async () => {
            const marketAPI = await heldAndExpired();
            await marketAPI.fetch();
            store.set(DATA_KEY, { marketData: book(990), timestamp: 2000 });
            store.set(STAMP_KEY, Date.now());

            await marketAPI.fetch();
            expect(fetch).toHaveBeenCalledTimes(1);
            expect(marketAPI.getPrice('/items/cheese').ask).toBe(990);
        });

        test('a reload takes and stores what is served, so a rolled-back server is followed', async () => {
            const marketAPI = await heldAndExpired();
            await marketAPI.fetch();

            vi.resetModules();
            installMocks();
            const reloaded = (await import('./marketplace.js')).default;
            await reloaded.fetch();
            expect(reloaded.getPrice('/items/cheese').ask).toBe(700);
            expect(store.get(DATA_KEY)).toMatchObject({ timestamp: 700 });
        });
    });
});
