import { describe, expect, test, vi } from 'vitest';
import { buildOrderBooksUpdated } from '../../__fixtures__/wire/market.js';

const handlers = vi.hoisted(() => ({}));
const marketMock = vi.hoisted(() => ({ updatePrice: vi.fn(), updatePrices: vi.fn() }));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async () => null),
        getJSON: vi.fn(async () => null),
        set: vi.fn(async () => {}),
        setJSON: vi.fn(async () => {}),
        onBeforeTeardown: vi.fn(),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        currentCharacterId: 'char1',
        on: (type, handler) => {
            handlers[type] = handler;
        },
        off: vi.fn(),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: () => true, onSettingChange: vi.fn() },
}));
vi.mock('../../api/marketplace.js', () => ({ default: marketMock }));

const { default: estimatedListingAge } = await import('./estimated-listing-age.js');

describe('order-book handler and an emptied level', () => {
    test('a level sent with nothing on either side is patched as empty, a hole is skipped', () => {
        vi.useFakeTimers();
        try {
            estimatedListingAge.setupWebSocketListeners();
            const message = buildOrderBooksUpdated();
            const level0 = message.marketItemOrderBooks.orderBooks[0];
            const orderBooks = [level0];
            orderBooks[3] = { asks: [], bids: [] };
            message.marketItemOrderBooks.orderBooks = orderBooks;

            handlers.market_item_order_books_updated(message);

            const [entries, options] = marketMock.updatePrices.mock.calls.at(-1);
            expect(options).toEqual({ pageOrderBook: true });
            expect(entries.map((entry) => entry.enhancementLevel)).toEqual([0, 3]);
            expect(entries[1]).toMatchObject({ enhancementLevel: 3, ask: null, bid: null });
            estimatedListingAge.unregisterWebSocket();
        } finally {
            vi.useRealTimers();
        }
    });
});
