/** @vitest-environment happy-dom */

// Through the real dom-observer: its class match is a substring, so the table's container matches too

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true, onSettingChange: () => () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => '30404', getMarketListings: () => [] },
}));
vi.mock('../../core/storage.js', () => ({
    default: { tryGet: async () => ({ found: false, value: null }), set: async () => true },
}));
vi.mock('./listing-price-display.js', () => ({ default: { extractRowInfo: () => ({}) } }));

const { default: domObserver } = await import('../../core/dom-observer.js');
const { default: listingDragOrder } = await import('./listing-drag-order.js');
const { default: collectable } = await import('./collectable-listings-sort.js');

const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** The panel as the game inserts it: the container and its table arrive inside one new parent */
function mount() {
    const panel = document.createElement('div');
    panel.innerHTML =
        '<div class="MarketplacePanel_myListingsTableContainer__a">' +
        '<table class="MarketplacePanel_myListingsTable__b"><thead><tr><th>Status</th></tr></thead><tbody>' +
        [1, 2, 3, 4].map((id) => `<tr data-listing-id="${id}"><td>Active</td></tr>`).join('') +
        '</tbody></table></div>';
    document.body.appendChild(panel);
    return panel.querySelector('table');
}

const order = (table) => Array.from(table.querySelectorAll('tbody tr'), (row) => Number(row.dataset.listingId));

beforeEach(() => {
    document.body.innerHTML = '';
    domObserver.start();
});

afterEach(() => {
    listingDragOrder.cleanup();
    collectable.cleanup();
    domObserver.stop();
});

describe('the table inside its container', () => {
    test('ArrowUp moves a row one place', async () => {
        await listingDragOrder.initialize();
        const table = mount();
        await settle();
        const handle = table.querySelector('tr[data-listing-id="4"] .mwi-listing-drag-handle');
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
        await settle();
        expect(order(table)).toEqual([1, 2, 4, 3]);
    });

    test('collectable-first watches the table, which carries the dragged-order mark', async () => {
        collectable.initialize();
        const watched = vi.spyOn(collectable, '_reorder');
        const table = mount();
        await settle();
        expect(watched.mock.calls.length).toBeGreaterThan(0);
        for (const [node] of watched.mock.calls) expect(node).toBe(table);
        watched.mockRestore();
    });
});
