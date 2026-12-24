/**
 * @vitest-environment happy-dom
 *
 * The body-wide tab watchers of Market History, Trade Ledger and Stale Capital wake only for batches that touch a
 * tab strip, so the rest of the page's churn (combat ticks, tooltips) never reaches the document-wide query.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const watchers = vi.hoisted(() => ({ callbacks: [] }));
const tabs = vi.hoisted(() => ({ visible: vi.fn(() => null), insert: vi.fn() }));
const dataManagerMock = vi.hoisted(() => ({
    getCurrentCharacterId: () => 'c1',
    getCurrentCharacterGameMode: () => 'standard',
    getMarketListings: () => [],
    getItemDetails: () => ({ name: 'Item A' }),
    getInitClientData: () => ({ itemDetailMap: {} }),
    getInventory: () => [],
    on: () => {},
    off: () => {},
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (k, s, f) => f ?? null),
        set: vi.fn(async () => true),
        getJSON: vi.fn(async (k, s, f) => f ?? null),
        setJSON: vi.fn(async () => true),
        tryGet: vi.fn(async () => ({ found: false, value: null })),
        getAllKeys: vi.fn(async () => []),
        delete: vi.fn(async () => true),
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: dataManagerMock }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (k, f) => f, onSettingChange: () => {}, Z_MODAL: 1000 },
}));
vi.mock('./estimated-listing-age.js', () => ({ default: {} }));
vi.mock('./trade-ledger-store.js', () => ({
    default: { isReady: () => true, hasUnreadRecords: () => false, getLastFillTimes: () => new Map() },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: vi.fn(),
    visibleTabsContainer: tabs.visible,
    insertTabInOrder: tabs.insert,
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({
    createMutationWatcher: (el, cb) => {
        watchers.callbacks.push(cb);
        return () => {};
    },
}));

const modules = [
    ['market-history-viewer', await import('./market-history-viewer.js')],
    ['trade-ledger-view', await import('./trade-ledger-view.js')],
    ['stale-capital-view', await import('./stale-capital-view.js')],
];

/** A childList batch the way MutationObserver delivers it */
function batch(target, { added = [], removed = [] } = {}) {
    return [{ type: 'childList', target, addedNodes: added, removedNodes: removed }];
}

function strip() {
    const list = document.createElement('div');
    list.setAttribute('role', 'tablist');
    document.body.appendChild(list);
    return list;
}

describe.each(modules)('%s tab watcher', (name, mod) => {
    let callback;
    let instance;

    beforeEach(() => {
        document.body.innerHTML = '';
        watchers.callbacks.length = 0;
        tabs.visible.mockReset();
        tabs.visible.mockReturnValue(null);
        tabs.insert.mockReset();
        instance = mod.default;
        instance.tabCleanupObserver = null;
        instance.marketplaceTab = null;
        instance.addMarketplaceTab();
        callback = watchers.callbacks[0];
        tabs.visible.mockClear();
    });

    test('unrelated mutations do no tab-strip query', () => {
        const spy = vi.spyOn(document, 'querySelectorAll');
        const noise = document.createElement('div');
        noise.innerHTML = '<span>tick</span>';
        document.body.appendChild(noise);
        callback(batch(document.body, { added: [noise] }));
        callback(batch(noise, { added: [document.createTextNode('x')] }));
        expect(tabs.visible).not.toHaveBeenCalled();
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
    });

    test('a tab strip mounting adds the tab', () => {
        const panel = document.createElement('div');
        document.body.appendChild(panel);
        const list = document.createElement('div');
        list.setAttribute('role', 'tablist');
        panel.appendChild(list);
        const listings = document.createElement('button');
        listings.textContent = 'Market Listings';
        const mine = document.createElement('button');
        mine.textContent = 'My Listings';
        list.append(listings, mine);
        tabs.visible.mockReturnValue(list);

        callback(batch(document.body, { added: [panel] }));
        expect(tabs.insert).toHaveBeenCalledTimes(1);
        expect(instance.marketplaceTab).toBeTruthy();
    });

    test('a change inside the strip still cleans our tab up when Market Listings is gone', () => {
        const list = strip();
        const other = document.createElement('button');
        other.textContent = 'Something Else';
        list.appendChild(other);
        const ours = document.createElement('button');
        document.body.appendChild(ours);
        instance.marketplaceTab = ours;
        tabs.visible.mockReturnValue(list);

        callback(batch(list, { added: [other] }));
        expect(instance.marketplaceTab).toBeNull();
        expect(ours.isConnected).toBe(false);
    });

    test('a batch in a tab strip does no layout read while our tab sits in the marketplace strip', () => {
        const list = strip();
        const listings = document.createElement('button');
        listings.textContent = 'Market Listings';
        const ours = document.createElement('button');
        ours.textContent = 'Ours';
        list.append(listings, ours);
        instance.marketplaceTab = ours;
        tabs.visible.mockReturnValue(list);

        // Something inside a tab strip changes, as some strip does on every combat tick
        for (let i = 0; i < 5; i++) callback(batch(list, { added: [document.createTextNode(String(i))] }));
        expect(tabs.visible).not.toHaveBeenCalled();
        expect(tabs.insert).not.toHaveBeenCalled();
        expect(instance.marketplaceTab).toBe(ours);
        expect(ours.isConnected).toBe(true);
    });

    test('removing the whole strip drops the stale reference', () => {
        const panel = document.createElement('div');
        const list = document.createElement('div');
        list.setAttribute('role', 'tablist');
        panel.appendChild(list);
        const ours = document.createElement('button'); // detached: no longer in the body
        instance.marketplaceTab = ours;

        callback(batch(document.body, { removed: [panel] }));
        expect(tabs.visible).toHaveBeenCalled();
        expect(instance.marketplaceTab).toBeNull();
    });
});
