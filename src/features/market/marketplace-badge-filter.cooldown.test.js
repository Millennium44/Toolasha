/** @vitest-environment happy-dom
 *
 * The "a listing finished" notice through the real notification service, whose ten-minute quiet spell per event
 * key swallowed every listing that finished after the first.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ listings: [], handlers: {}, toasts: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key === 'notifications_marketListingFilled' ? true : (fallback ?? false)),
        onSettingChange: () => () => {},
        onAnySettingChange: () => () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { register: () => () => {}, onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: () => ({ name: 'Egg' }),
        get characterData() {
            return { myMarketListings: game.listings };
        },
        on: (event, handler) => (game.handlers[event] ||= []).push(handler),
        off: (event, handler) => {
            game.handlers[event] = (game.handlers[event] || []).filter((held) => held !== handler);
        },
    },
}));
vi.mock('../../utils/toast.js', () => ({
    showToast: (message) => {
        game.toasts.push(message);
        return { element: {}, dismiss: () => {} };
    },
}));
vi.mock('../notifications/notice-log.js', () => ({ appendNotice: () => {} }));

const { default: badgeFilter } = await import('./marketplace-badge-filter.js');
const { default: notificationService } = await import('../notifications/notification-service.js');

const bought = (id, quantity) => ({
    id,
    status: '/market_listing_status/filled',
    orderQuantity: quantity,
    filledQuantity: quantity,
    unclaimedItemCount: quantity,
    unclaimedCoinCount: 0,
    itemHrid: '/items/egg',
    enhancementLevel: 0,
    isSell: false,
    price: 70,
});

/** The book as the game now has it, through the filter's own subscription */
const update = (...listings) => {
    game.listings = listings;
    for (const handler of game.handlers.market_listings_updated || []) handler({ myMarketListings: listings });
};

beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    game.toasts.length = 0;
    game.listings = [];
    notificationService.reset();
    badgeFilter.initialize();
});

afterEach(() => {
    badgeFilter.disable();
    vi.useRealTimers();
});

describe('listings finishing minutes apart', () => {
    test('each is announced, equal ones included, and none twice while it waits', () => {
        update(bought(1, 10));
        vi.advanceTimersByTime(60_000);
        update(bought(1, 10), bought(2, 10));
        update(bought(1, 10), bought(2, 10));
        vi.advanceTimersByTime(60_000);
        update(bought(2, 10), bought(3, 5));

        expect(game.toasts).toEqual([
            'Bought 10 Egg for up to 70 — ready to collect',
            'Bought 10 Egg for up to 70 — ready to collect',
            'Bought 5 Egg for up to 70 — ready to collect',
        ]);
    });

    test('several at once are not swallowed by the one before them', () => {
        update(bought(1, 10));
        update(bought(1, 10), bought(2, 1), bought(3, 1), bought(4, 1));

        expect(game.toasts).toHaveLength(2);
        expect(game.toasts[1]).toContain('3 market listings have finished.');
    });
});
