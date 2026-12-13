/** @vitest-environment happy-dom */
/**
 * Labyrinth shop prices: the figure under each tradeable shop item.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const state = vi.hoisted(() => ({ book: {}, ironCow: {}, listeners: {} }));

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        COLOR_INVBADGE_ASK: '#0f0',
        COLOR_INVBADGE_BID: '#00f',
        // Same contract as the real config: returns an unregister function
        onSettingChange: (key, cb) => {
            state.listeners[key] = [...(state.listeners[key] || []), cb];
            return () => {
                state.listeners[key] = (state.listeners[key] || []).filter((c) => c !== cb);
            };
        },
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: (hrid) => state.book[hrid] ?? null },
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({
    ironCowBook: (hrid) => state.ironCow[hrid] ?? null,
}));

const { default: labyrinthShopPrices } = await import('./labyrinth-shop-prices.js');

/** One shop tile as the game draws it: an item icon inside the buyable grid */
function shopItem(slug) {
    const grid = document.querySelector('.LabyrinthPanel_buyableGrid__x') || document.createElement('div');
    grid.className = 'LabyrinthPanel_buyableGrid__x';
    const item = document.createElement('div');
    item.className = 'LabyrinthPanel_item__y';
    item.innerHTML = `<svg><use href="/static/items.svg#${slug}"></use></svg>`;
    grid.appendChild(item);
    document.body.appendChild(grid);
    return item;
}

beforeEach(() => {
    document.body.innerHTML = '';
    state.book = {};
    state.ironCow = {};
    state.listeners = {};
});

/** An Iron Cow changes its valuation: the figures change, then the setting's listeners fire */
function switchValuation(ironCow) {
    state.ironCow = ironCow;
    (state.listeners.profitCalc_ironCowValuation || []).forEach((cb) => cb('vendor'));
}

describe('refreshAll', () => {
    test('a market character sees the order book', () => {
        state.book['/items/star_fragment'] = { ask: 9_000, bid: 8_000 };
        const item = shopItem('star_fragment');

        labyrinthShopPrices.refreshAll();

        expect(item.querySelector('.mwi-lsp-ask').textContent).toBe('9.0K');
        expect(item.querySelector('.mwi-lsp-bid').textContent).toBe('8.0K');
    });

    test('an Iron Cow valued at Vendor sees its vendor value, not the book it cannot trade on', () => {
        state.book['/items/star_fragment'] = { ask: 9_000, bid: 8_000 };
        state.ironCow['/items/star_fragment'] = { ask: 500, bid: 500, source: 'vendor' };
        const item = shopItem('star_fragment');

        labyrinthShopPrices.refreshAll();

        expect(item.querySelector('.mwi-lsp-ask').textContent).toBe('500');
        expect(item.querySelector('.mwi-lsp-bid').textContent).toBe('500');
    });

    test('an item with neither a valuation nor a book gets no figure, never a 0', () => {
        const item = shopItem('unlisted_thing');

        labyrinthShopPrices.refreshAll();

        expect(item.querySelector('.mwi-labyrinth-shop-price')).toBeNull();
    });
});

describe('an Iron Cow switching valuation while the shop is open', () => {
    test('reprices the tiles already drawn', () => {
        state.ironCow['/items/star_fragment'] = { ask: 500, bid: 500, source: 'vendor' };
        const item = shopItem('star_fragment');
        labyrinthShopPrices.initialize();
        labyrinthShopPrices.refreshAll();
        expect(item.querySelector('.mwi-lsp-ask').textContent).toBe('500');

        switchValuation({ '/items/star_fragment': { ask: 700, bid: 600, source: 'book' } });

        expect(item.querySelector('.mwi-lsp-ask').textContent).toBe('700');
        expect(item.querySelector('.mwi-lsp-bid').textContent).toBe('600');
        labyrinthShopPrices.disable();
    });

    test('stops once the feature is disabled', () => {
        state.ironCow['/items/star_fragment'] = { ask: 500, bid: 500, source: 'vendor' };
        const item = shopItem('star_fragment');
        labyrinthShopPrices.initialize();
        labyrinthShopPrices.refreshAll();
        labyrinthShopPrices.disable();
        expect(state.listeners.profitCalc_ironCowValuation).toHaveLength(0);

        switchValuation({ '/items/star_fragment': { ask: 700, bid: 600, source: 'book' } });

        expect(item.querySelector('.mwi-labyrinth-shop-price')).toBeNull();
    });
});
