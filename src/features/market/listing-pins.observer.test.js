/** @vitest-environment happy-dom */

// Through the real dom-observer: its class match is a substring, so the table's container matches too

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const stored = vi.hoisted(() => new Map());

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => key === 'market_listingPins', onSettingChange: () => () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => '30404',
        getMarketListings: () => [1, 2].map((id) => ({ id, itemHrid: `/items/i${id}`, isSell: true })),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: false, value: null }),
        update: async (key, mutate) => {
            const next = mutate(stored.get(key));
            if (next !== undefined) stored.set(key, next);
            return { written: next !== undefined, value: stored.get(key) };
        },
        onWrite: () => () => {},
    },
}));
vi.mock('./listing-price-display.js', () => ({ default: { reapplySort: () => false, extractRowInfo: () => ({}) } }));

const { default: domObserver } = await import('../../core/dom-observer.js');
const { default: listingPins } = await import('./listing-pins.js');

const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
    document.body.innerHTML = '';
    stored.clear();
    domObserver.start();
});

afterEach(() => {
    listingPins.disable();
    domObserver.stop();
});

describe('the table inside its container', () => {
    test.each(['inserted after start', 'there at start'])('one press pins, %s', async (when) => {
        const panel = document.createElement('div');
        panel.innerHTML =
            '<div class="MarketplacePanel_myListingsTableContainer__a">' +
            '<table class="MarketplacePanel_myListingsTable__b"><tbody>' +
            [1, 2].map((id) => `<tr data-listing-id="${id}"><td>Active</td></tr>`).join('') +
            '</tbody></table></div>';
        if (when === 'there at start') document.body.appendChild(panel);
        await listingPins.initialize();
        if (when !== 'there at start') document.body.appendChild(panel);
        await settle();

        panel.querySelector('tr[data-listing-id="2"] .mwi-listing-pin').click();
        await settle();
        const rows = panel.querySelectorAll('tbody tr');
        expect(rows[0].dataset.listingId).toBe('2');
        expect(rows[0].querySelector('.mwi-listing-pin').getAttribute('aria-pressed')).toBe('true');
    });
});
