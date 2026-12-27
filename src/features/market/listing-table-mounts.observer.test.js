/** @vitest-environment happy-dom */

// Every way the game can put the My Listings table on screen, through the real dom-observer: its class match is a
// substring, so the container matches too, and an inserted node that matches is handed over without its children

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const settings = vi.hoisted(() => ({ collectFirst: true }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key !== 'market_collectableListingsToTop' || settings.collectFirst,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => '30404',
        getMarketListings: () => [1, 2, 3, 4].map((id) => ({ id, itemHrid: `/items/i${id}`, isSell: true })),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
        update: async (key, mutate) => ({ written: true, value: mutate(undefined) }),
        onWrite: () => () => {},
    },
}));
vi.mock('./listing-price-display.js', () => ({ default: { reapplySort: () => false, extractRowInfo: () => ({}) } }));

const { default: domObserver } = await import('../../core/dom-observer.js');
const { default: pins } = await import('./listing-pins.js');
const { default: drag } = await import('./listing-drag-order.js');
const { default: collectable } = await import('./collectable-listings-sort.js');

const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const element = (html) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    return holder.firstElementChild;
};
const table = () =>
    element(
        '<table class="MarketplacePanel_myListingsTable__b"><thead><tr><th>Status</th></tr></thead><tbody>' +
            [1, 2, 3, 4]
                .map((id) => `<tr data-listing-id="${id}"><td>Active</td><td>${id === 3 ? collect : ''}</td></tr>`)
                .join('') +
            '</tbody></table>'
    );
const collect = '<button>Collect</button>';
const container = () => element('<div class="MarketplacePanel_myListingsTableContainer__a"></div>');
const holding = (parent, child) => {
    parent.appendChild(child);
    return parent;
};

/** Each puts a table on screen, calling `start` before it, or after it for the last */
const MOUNTS = {
    'a bare table': async (start) => {
        await start();
        document.body.appendChild(table());
    },
    'the container inserted directly': async (start) => {
        await start();
        document.body.appendChild(holding(container(), table()));
    },
    'an outer parent holding both': async (start) => {
        await start();
        document.body.appendChild(holding(document.createElement('div'), holding(container(), table())));
    },
    'the container first and the table later': async (start) => {
        await start();
        const box = document.body.appendChild(container());
        await settle();
        box.appendChild(table());
    },
    'the table replaced inside a kept container': async (start) => {
        await start();
        const box = document.body.appendChild(holding(container(), table()));
        await settle();
        box.querySelector('table').remove();
        box.appendChild(table());
    },
    'already on screen at start': async (start) => {
        document.body.appendChild(holding(container(), table()));
        await start();
    },
};

const rows = () => Array.from(document.querySelectorAll('tbody tr'));
const order = () => rows().map((row) => Number(row.dataset.listingId));
const row = (id) => document.querySelector(`tr[data-listing-id="${id}"]`);

beforeEach(() => {
    document.body.innerHTML = '';
    settings.collectFirst = true;
    domObserver.start();
});

afterEach(() => {
    pins.disable();
    drag.cleanup();
    collectable.cleanup();
    domObserver.stop();
});

describe.each(Object.entries(MOUNTS))('%s', (name, mount) => {
    test('a pin press acts once', async () => {
        await mount(() => pins.initialize());
        await settle();
        expect(document.querySelectorAll('.mwi-listing-pin')).toHaveLength(4);
        row(4).querySelector('.mwi-listing-pin').click();
        await settle();
        expect(order()[0]).toBe(4);
        expect(row(4).querySelector('.mwi-listing-pin').getAttribute('aria-pressed')).toBe('true');
    });

    test('a drag handle key press moves one place', async () => {
        // With collectable-first on, the row with something to collect would be lifted over the dragged order
        settings.collectFirst = false;
        await mount(() => drag.initialize());
        await settle();
        const handle = row(4).querySelector('.mwi-listing-drag-handle');
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
        await settle();
        expect(order()).toEqual([1, 2, 4, 3]);
    });

    test('collectable rows go to the top, later ones too', async () => {
        await mount(async () => collectable.initialize());
        await settle();
        expect(order()).toEqual([3, 1, 2, 4]);
        row(2).lastElementChild.innerHTML = collect;
        await settle();
        expect(order()).toEqual([3, 2, 1, 4]);
    });
});
