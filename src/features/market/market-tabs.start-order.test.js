/**
 * @vitest-environment happy-dom
 *
 * Market History and Bulk Sell start side by side, each adding its marketplace tab when its own settings have been
 * read. The strip must read the same whichever read finishes first, and a start overtaken by a teardown must
 * leave nothing behind.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({ characterId: 'char1', on: true, gates: new Map(), markers: new Set() }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => world.on,
        setSetting: () => {},
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
        Z_MODAL: 1000,
    },
}));
vi.mock('../../core/storage.js', () => {
    const read = async (key, fallback) => {
        await world.gates.get(key);
        return fallback;
    };
    return {
        default: {
            get: (key, _store, fallback = null) => read(key, fallback),
            getJSON: (key, _store, fallback = null) => read(key, fallback),
            tryGet: async () => ({ found: false, value: null }),
            getAllKeys: async () => [],
            set: async () => true,
            setJSON: async () => true,
        },
    };
});
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        getMarketListings: () => [],
        getItemDetails: () => null,
        getInitClientData: () => ({ itemDetailMap: {} }),
        characterItems: [],
        isItemLocked: () => false,
        isItemFavorite: () => false,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, register: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: () => null, on: () => {}, off: () => {}, isLoaded: () => true },
}));
vi.mock('./listing-markers.js', () => ({
    default: {
        onChange: (handler) => {
            world.markers.add(handler);
            return () => world.markers.delete(handler);
        },
    },
    markerStateFor: () => null,
}));
vi.mock('./estimated-listing-age.js', () => ({ default: {} }));
vi.mock('./trade-ledger-store.js', () => ({
    default: { getLastFillTimes: () => new Map(), isReady: () => true, hasUnreadRecords: () => false },
}));
vi.mock('./marketplace-shortcuts.js', () => ({ default: {} }));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getAllSnapshots: () => [], whenReady: async () => true },
}));
vi.mock('../inventory/watchlist.js', () => ({ watchlistEntries: () => [] }));
vi.mock('../inventory/custom-tabs/custom-tabs-data.js', () => ({
    loadConfig: async () => ({ tabs: [] }),
    findTab: () => null,
    collectTabItems: () => new Set(),
    collectItemsAboveTab: () => new Set(),
    marksOf: () => [],
    picksShown: () => true,
}));

const { default: viewer } = await import('./market-history-viewer.js');
const { default: bulkSell } = await import('./bulk-sell-assistant.js');

const HISTORY_READ = 'marketHistoryKMBFormat';
const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** Hold the read of `key` open; the returned function lets it answer */
function hold(key) {
    const { promise, resolve } = Promise.withResolvers();
    world.gates.set(key, promise);
    return () => {
        world.gates.delete(key);
        resolve();
    };
}

/** The keys of our tabs, left to right */
const strip = () =>
    [...document.querySelectorAll('[role="tablist"] > *')].map((tab) => tab.getAttribute('data-mwi-tab-key'));

beforeEach(() => {
    Object.assign(world, { characterId: 'char1', on: true });
    world.gates.clear();
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketplacePanel__a">
            <div class="MuiTabs-flexContainer" role="tablist">
                <button role="tab">Market Listings</button>
                <button role="tab">My Listings</button>
            </div>
        </div>`;
    const tablist = document.querySelector('[role="tablist"]');
    Object.defineProperty(tablist, 'offsetParent', { get: () => document.body });
    tablist.getBoundingClientRect = () => ({ width: 500, height: 40, top: 0, left: 0, right: 500, bottom: 40 });
});

afterEach(() => {
    viewer.disable();
    bulkSell.disable();
    document.body.innerHTML = '';
});

describe('the marketplace tabs of features starting side by side', () => {
    test.each([
        ['Market History finishes first', true],
        ['Bulk Sell finishes first', false],
    ])('%s: the strip is the same', async (_name, historyFirst) => {
        const historyReads = hold(HISTORY_READ);
        const bulkReads = hold('bulkSellPanelPosition');
        const starting = [viewer.initialize(), bulkSell.initialize()];
        expect(strip()).toEqual([null, null]);

        for (const release of historyFirst ? [historyReads, bulkReads] : [bulkReads, historyReads]) {
            release();
            await settle();
        }
        await Promise.all(starting);
        expect(strip()).toEqual([null, null, 'market-history', 'bulk-sell']);
    });
});

describe('Market History torn down while its settings are read', () => {
    test('turned off mid-start, it adds no tab and no listener', async () => {
        const release = hold(HISTORY_READ);
        const starting = viewer.initialize();
        world.on = false;
        viewer.disable();
        release();
        await starting;

        expect(strip()).toEqual([null, null]);
        expect(world.markers.size).toBe(0);
    });

    test('a character switch mid-start leaves the arriving character one tab and one listener', async () => {
        const release = hold(HISTORY_READ);
        const departing = viewer.initialize();
        viewer.disable();
        world.characterId = 'char2';
        const arriving = viewer.initialize();
        release();
        await Promise.all([departing, arriving]);

        expect(strip()).toEqual([null, null, 'market-history']);
        expect(world.markers.size).toBe(1);
        viewer.disable();
        expect(strip()).toEqual([null, null]);
        expect(world.markers.size).toBe(0);
    });
});
