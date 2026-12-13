import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';

/**
 * A page order-book level that has emptied on both sides must stop reading as the last price seen
 * there, and a level that never had a price must not be stored at all.
 */

const installMocks = () => {
    vi.doMock('../core/connection-state.js', () => ({ default: { isConnected: () => true } }));
    vi.doMock('../core/storage.js', () => ({
        default: { getJSON: vi.fn(async () => null), setJSON: vi.fn(), get: vi.fn(async () => null), set: vi.fn() },
    }));
    vi.doMock('../features/market/network-alert.js', () => ({ default: { hide: vi.fn(), show: vi.fn() } }));
    globalThis.window = globalThis.window || globalThis;
    globalThis.window.Toolasha = undefined;
};

const snapshot = () => ({
    '/items/holy_sword': { 0: { a: 2_000_000, b: 1_900_000 }, 5: { a: 10_000_000, b: 9_000_000 } },
});

describe('page order-book levels with nothing on either side', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.useFakeTimers();
        installMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('an emptied level blanks the snapshot price it held', async () => {
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI._installSnapshot(snapshot(), Math.floor(Date.now() / 1000) - 60);

        marketAPI.updatePrices(
            [
                { itemHrid: '/items/holy_sword', enhancementLevel: 0, ask: 2_100_000, bid: 1_950_000 },
                { itemHrid: '/items/holy_sword', enhancementLevel: 5, ask: null, bid: null },
            ],
            { pageOrderBook: true }
        );

        expect(marketAPI.getPrice('/items/holy_sword', 5)).toEqual({ ask: null, bid: null });
        expect(marketAPI.getPrice('/items/holy_sword', 0)).toEqual({ ask: 2_100_000, bid: 1_950_000 });
        expect(marketAPI.changesSince(0).full).toBe(true);
    });

    test('an emptied level blanks an earlier patch from the same book', async () => {
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI._installSnapshot(snapshot(), Math.floor(Date.now() / 1000) - 60);
        const level = (ask, bid) => [{ itemHrid: '/items/holy_sword', enhancementLevel: 7, ask, bid }];

        marketAPI.updatePrices(level(30_000_000, 28_000_000), { pageOrderBook: true });
        vi.advanceTimersByTime(1000);
        const seen = marketAPI.priceVersion;
        marketAPI.updatePrices(level(null, null), { pageOrderBook: true });

        expect(marketAPI.getPrice('/items/holy_sword', 7)).toEqual({ ask: null, bid: null });
        expect([...marketAPI.changesSince(seen).keys]).toEqual(['/items/holy_sword:7']);
    });

    test('a level that never had a price is not stored', async () => {
        const { default: marketAPI } = await import('./marketplace.js');
        marketAPI._installSnapshot(snapshot(), Math.floor(Date.now() / 1000) - 60);

        marketAPI.updatePrices(
            [
                { itemHrid: '/items/holy_sword', enhancementLevel: 12, ask: null, bid: null },
                { itemHrid: '/items/unlisted', enhancementLevel: 0, ask: null, bid: null },
            ],
            { pageOrderBook: true }
        );

        expect(marketAPI.pricePatchs).toEqual({});
    });
});
