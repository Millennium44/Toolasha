/**
 * @vitest-environment happy-dom
 *
 * The body watcher that keeps the Bulk Sell tab in the marketplace tab strip.
 *
 * It used to scan every tab strip on the page for every DOM change the game made. It now wakes only
 * for a change to a tab strip (or when its own panel was pulled out of the page), so the tests hold
 * both halves: the tab still appears and goes when the strip does, and unrelated changes do no search.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'market_bulkSellAssistant',
        setSetting: () => {},
        getSettingValue: (_key, fallback) => fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getInitClientData: () => ({ itemDetailMap: {} }),
        characterItems: [],
        isItemLocked: () => false,
        isItemFavorite: () => false,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, register: () => () => {} },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: false, value: null }),
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        setJSON: async () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => ({ ask: 100, bid: 90 }) } }));
vi.mock('../inventory/custom-tabs/custom-tabs-data.js', () => ({
    loadConfig: async () => ({ tabs: [] }),
    findTab: () => null,
    collectTabItems: () => new Set(),
    collectItemsAboveTab: () => new Set(),
    marksOf: () => [],
    picksShown: () => true,
}));
vi.mock('./marketplace-shortcuts.js', () => ({
    default: {
        clickInstantActionButton: () => new Promise(() => {}),
        clickListingButton: () => new Promise(() => {}),
        findQuantityInput: () => null,
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getAllSnapshots: () => [], whenReady: async () => true },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: () => {},
    // Idempotent like the real one: re-appending would fire the watcher it is running inside
    insertTabInOrder: (container, tab) => {
        if (tab.parentElement !== container) container?.appendChild(tab);
    },
}));
vi.mock('../../utils/server-notices.js', () => ({
    SALE_REFUSAL_KEYS: [],
    onServerNotice: () => () => {},
}));
vi.mock('../inventory/watchlist.js', () => ({ watchlistEntries: () => [] }));

const bulkSell = (await import('./bulk-sell-assistant.js')).default;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const button = () => document.getElementById('mwi-bulk-sell-btn');

/** Draw the marketplace tab strip the way the game does. */
function drawTabStrip() {
    const holder = document.createElement('div');
    holder.innerHTML = `
        <div class="MuiTabs-flexContainer" role="tablist">
            <button role="tab">Market Listings</button>
            <button role="tab">My Listings</button>
        </div>`;
    document.body.appendChild(holder);
    return holder;
}

describe('Bulk Sell tab watcher', () => {
    beforeEach(async () => {
        document.body.innerHTML = '';
        await bulkSell.initialize();
    });

    afterEach(() => {
        bulkSell.cleanup();
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    test('adds the tab when the marketplace tab strip is drawn', async () => {
        expect(button()).toBeNull();

        drawTabStrip();
        await flush();

        expect(button()).not.toBeNull();
    });

    test('puts the tab back when the game re-renders the strip’s tabs', async () => {
        drawTabStrip();
        await flush();
        const strip = document.querySelector('[role="tablist"]');
        button().remove();
        bulkSell.toggleBtn = null;

        strip.appendChild(document.createElement('span'));
        await flush();

        expect(button()).not.toBeNull();
    });

    test('takes the tab away when the strip leaves the page', async () => {
        const holder = drawTabStrip();
        await flush();
        expect(button()).not.toBeNull();

        holder.remove();
        await flush();

        expect(button()).toBeNull();
    });

    test('does not scan the tab strips for an unrelated change', async () => {
        drawTabStrip();
        await flush();
        const scan = vi.spyOn(bulkSell, '_findMarketTabBar');
        const search = vi.spyOn(document, 'querySelectorAll');

        document.body.appendChild(document.createElement('div')).innerHTML = '<span class="Chat_message__a">x</span>';
        await flush();

        expect(scan).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
    });

    test('moves the tab to the strip that was shown when the marketplace changes around a hidden copy', async () => {
        document.body.innerHTML = `
            <div class="MarketplacePanel_marketplacePanel__a">
                <div class="MuiTabs-flexContainer first" role="tablist">
                    <button role="tab">Market Listings</button><button role="tab">My Listings</button>
                </div>
                <div class="MuiTabs-flexContainer second" role="tablist">
                    <button role="tab">Market Listings</button><button role="tab">My Listings</button>
                </div>
                <div class="content"></div>
            </div>`;
        const first = document.querySelector('.first');
        const second = document.querySelector('.second');
        // Neither copy is on screen yet, so the button lands in the first (hidden) one
        const shown = new Set();
        vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function () {
            return shown.has(this) ? [{}] : [];
        });
        document.querySelector('.content').appendChild(document.createElement('i'));
        await flush();
        expect(first.contains(button())).toBe(true);

        // The second copy is shown by a class change; only the marketplace's content then changes
        shown.add(second);
        document.querySelector('.content').appendChild(document.createElement('span'));
        await flush();

        expect(second.contains(button())).toBe(true);
    });

    test('a marketplace that closed leaves no panel-dropped scan on every unrelated change', async () => {
        const holder = drawTabStrip();
        await flush();
        bulkSell.panelVisible = true;
        holder.remove();
        await flush();
        expect(bulkSell.toggleBtn).toBeNull();
        const scan = vi.spyOn(bulkSell, '_findMarketTabBar');

        document.body.appendChild(document.createElement('div')).innerHTML = '<span class="Chat_message__a">x</span>';
        await flush();

        expect(scan).not.toHaveBeenCalled();
    });
});
