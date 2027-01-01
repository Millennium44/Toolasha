/**
 * @vitest-environment happy-dom
 *
 * Trade Ledger View: its tab watcher also wakes for a change inside the marketplace, not only for a
 * change to a tab strip, because the strip can be mounted hidden and shown later without its own
 * children changing.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';

const tabs = vi.hoisted(() => ({ shown: null, insert: vi.fn() }));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    visibleTabsContainer: () => tabs.shown,
    insertTabInOrder: tabs.insert,
    navigateToMarketplace: () => {},
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
        Z_MODAL: 10000,
    },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getItemDetails: () => ({ name: 'Holy Cheese' }) },
}));
vi.mock('./trade-ledger-store.js', () => ({
    default: {
        getRecords: () => [],
        isReady: () => true,
        unreadText: () => null,
        onceLoaded: () => () => {},
        onPulled: () => () => {},
    },
}));
vi.mock('./estimated-listing-age.js', () => ({
    default: { personalListings: async () => [], cachedTopOfBook: () => null },
}));
vi.mock('./mooket/market-price-store.js', () => ({ default: { get: () => null } }));

const { default: view } = await import('./trade-ledger-view.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The marketplace with its tab strip mounted. */
function drawMarketplace() {
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketplacePanel__a">
            <div class="MuiTabs-flexContainer" role="tablist">
                <button role="tab">Market Listings</button>
                <button role="tab">My Listings</button>
            </div>
            <div class="content"></div>
        </div>`;
    return document.querySelector('[role="tablist"]');
}

describe('the trade ledger tab watcher', () => {
    afterEach(() => {
        view.disable();
        document.body.innerHTML = '';
        tabs.shown = null;
        tabs.insert.mockClear();
    });

    test('adds its tab once a strip that was mounted hidden is shown, the marketplace changing around it', async () => {
        const strip = drawMarketplace();
        view.addMarketplaceTab();
        await flush();
        expect(tabs.insert).not.toHaveBeenCalled();

        // The game shows the retained strip; nothing about the strip's own children changes
        tabs.shown = strip;
        document.querySelector('.content').appendChild(document.createElement('span'));
        await flush();

        expect(tabs.insert).toHaveBeenCalledTimes(1);
    });

    test('an unrelated change elsewhere in the page does not look for the strip', async () => {
        const strip = drawMarketplace();
        view.addMarketplaceTab();
        await flush();
        tabs.shown = strip;

        document.body.appendChild(document.createElement('div')).innerHTML = '<span class="Chat_message__a">x</span>';
        await flush();

        expect(tabs.insert).not.toHaveBeenCalled();
    });
});
