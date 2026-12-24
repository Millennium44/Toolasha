/**
 * @vitest-environment happy-dom
 *
 * Market History Viewer: its tab watcher also wakes for a change inside the marketplace, not only for a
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
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        getJSON: async (_key, _store, fallback = null) => fallback,
        setJSON: async () => true,
        tryGet: async () => ({ found: false, value: null }),
        getAllKeys: async () => [],
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'market123',
        getCurrentCharacterGameMode: () => 'standard',
        getMarketListings: () => [],
        getItemDetails: () => ({ name: 'Item A' }),
        getInitClientData: () => ({ itemDetailMap: {} }),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        getSettingValue: (_key, fallback) => fallback,
        Z_MODAL: 1000,
    },
}));
vi.mock('./estimated-listing-age.js', () => ({ default: {} }));
vi.mock('./trade-ledger-store.js', () => ({
    default: { getLastFillTimes: () => new Map(), isReady: () => true, hasUnreadRecords: () => false },
}));

const { default: view } = await import('./market-history-viewer.js');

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

describe('the market history tab watcher', () => {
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
