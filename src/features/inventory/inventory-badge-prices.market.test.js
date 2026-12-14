/** @vitest-environment happy-dom
 *
 * The per-item ask/bid badges follow a moved market price while Inventory Sort is off. The sort's
 * own price listener used to be the only one, so with it off the badges kept the prices they were
 * drawn with until the inventory itself changed.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({ listeners: [], renders: 0, sortOn: false }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'invSort' ? state.sortOn : false),
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        on: (cb) => state.listeners.push(cb),
        off: (cb) => {
            state.listeners = state.listeners.filter((fn) => fn !== cb);
        },
        isLoaded: () => true,
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('./inventory-badge-manager.js', () => ({
    default: {
        registerProvider: () => {},
        unregisterProvider: () => {},
        invalidateCache: () => {},
        invalidateInventoryLookup: () => {},
        renderAllBadges: async () => {
            state.renders += 1;
        },
    },
}));
vi.mock('./inventory-badge-mode.js', () => ({
    BADGE_MODE_SETTING: 'inv_valueBadges',
    showsItemPriceBadges: () => true,
}));
vi.mock('./inventory-sort.js', () => ({
    default: {
        get isInitialized() {
            return state.sortOn;
        },
    },
}));

const { default: inventoryBadgePrices } = await import('./inventory-badge-prices.js');

describe('InventoryBadgePrices and a moved market price', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        state.listeners = [];
        state.renders = 0;
        state.sortOn = false;
        inventoryBadgePrices.initialize();
        inventoryBadgePrices.currentInventoryElem = document.createElement('div');
    });

    afterEach(() => {
        inventoryBadgePrices.disable();
        vi.useRealTimers();
    });

    test('with Inventory Sort off, a price move re-renders the badges once', async () => {
        expect(state.listeners).toHaveLength(1);
        state.listeners[0]({ full: false, keys: new Set(['/items/cheese:0']) });
        state.listeners[0]({ full: false, keys: new Set(['/items/apple:0']) });
        await vi.advanceTimersByTimeAsync(600);
        expect(state.renders).toBe(1);
    });

    test('a burst that moved nothing renders nothing', async () => {
        state.listeners[0]({ full: false, keys: new Set() });
        await vi.advanceTimersByTimeAsync(600);
        expect(state.renders).toBe(0);
    });

    test('with Inventory Sort on, the sort drives the render', async () => {
        state.sortOn = true;
        state.listeners[0]({ full: true });
        await vi.advanceTimersByTimeAsync(600);
        expect(state.renders).toBe(0);
    });

    test('disable removes the listener and a pending render', async () => {
        state.listeners[0]({ full: true });
        inventoryBadgePrices.disable();
        expect(state.listeners).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(600);
        expect(state.renders).toBe(0);
    });
});
