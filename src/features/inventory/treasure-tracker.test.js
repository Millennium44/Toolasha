/** @vitest-environment happy-dom */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

/** Whether the panel is being drawn for a finger or a cursor */
const pointer = vi.hoisted(() => ({ touch: false }));

vi.mock('../../core/config.js', () => ({
    default: {
        // A vi.fn so the initialize() gate can be flipped on for the one test
        // that needs it, then handed back to the default every other test relies on
        getSetting: vi.fn(() => false),
        getSettingValue: (id, fallback) => fallback,
        Z_FLOATING_PANEL: 1100,
    },
}));
/** A small in-memory store, with a switch for "the database cannot be read" */
const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        storeFor,
        unavailable: false,
        /** key → promise a `tryGet` of it waits on, for the mid-load switch tests */
        delays: new Map(),
        reset() {
            stores.clear();
            storageMock.unavailable = false;
            storageMock.delays.clear();
        },
        get: async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        },
        getJSON: async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        },
        tryGet: async (key, store = 'settings') => {
            if (storageMock.delays.has(key)) await storageMock.delays.get(key);
            if (storageMock.unavailable) return null;
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null
                ? { found: true, value: structuredClone(map.get(key)) }
                : { found: false, value: null };
        },
        set: async (key, value, store = 'settings') => {
            if (storageMock.unavailable) return false;
            storeFor(store).set(key, structuredClone(value));
            return true;
        },
        setJSON: async () => {},
        delete: async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        },
        getAllKeys: async (store = 'settings') => Array.from(storeFor(store).keys()),
        update: async (key, mutate, store = 'settings') => {
            if (storageMock.unavailable) return null;
            const next = mutate(structuredClone(storeFor(store).get(key)));
            if (next !== undefined) storeFor(store).set(key, structuredClone(next));
            return { written: next !== undefined, value: structuredClone(storeFor(store).get(key)) };
        },
    };
});
vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char-1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
/** The live `loot_opened` handlers, so a leaked one can be counted */
const socketMock = vi.hoisted(() => {
    const handlers = new Map();
    return {
        handlers,
        for: (event) => handlers.get(event) || [],
        on: (event, fn) => handlers.set(event, [...(handlers.get(event) || []), fn]),
        off: (event, fn) =>
            handlers.set(
                event,
                (handlers.get(event) || []).filter((entry) => entry !== fn)
            ),
    };
});
vi.mock('../../core/websocket.js', () => ({ default: socketMock }));
const dm = vi.hoisted(() => ({
    /** Handlers the module registered with `dataManager.on`, by event */
    handlers: {},
    dropTables: {},
    shop: {},
    labyrinthShop: {},
    characterId: 'char-1',
    /** The current character's game mode; 'ironcow' for the bag-tax exemption test */
    gameMode: 'standard',
    // Categories as the live client has them (measured 2026-09-17): every
    // openable with a drop table is loot, and the scrolls are their own category
    items: {
        '/items/known': { name: 'Known Thing' },
        '/items/chimerical_chest': { name: 'Chimerical Chest', categoryHrid: '/item_categories/loot' },
        '/items/seal_of_critical_rate': { name: 'Scroll Of Critical Rate', categoryHrid: '/item_categories/scroll' },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => dm.items?.[hrid] ?? null,
        getInitClientData: () => ({
            // The map `getItemDetails` reads through: absent until the game's
            // static client data has loaded, which is what the scroll purge
            // checks before deciding it has seen every scroll there is
            itemDetailMap: dm.items ?? undefined,
            personalBuffTypeDetailMap: {
                '/personal_buff_types/rare_find': {
                    hrid: '/personal_buff_types/rare_find',
                    buff: { typeHrid: '/buff_types/rare_find', flatBoost: 0.6 },
                },
            },
            openableLootDropMap: dm.dropTables,
            shopItemDetailMap: dm.shop,
            labyrinthShopItemDetailMap: dm.labyrinthShop,
        }),
        getCurrentCharacterId: () => dm.characterId,
        isFromActiveSocket: () => true,
        getCurrentCharacterGameMode: () => dm.gameMode ?? 'standard',
        on: (event, handler) => {
            (dm.handlers[event] ??= []).push(handler);
        },
        off: () => {},
    },
}));
vi.mock('../../utils/mobile.js', () => ({
    isMobileMode: () => pointer.touch,
    hasCoarsePointer: () => pointer.touch,
    detectedModeLabel: () => (pointer.touch ? 'mobile' : 'desktop'),
}));
/** Whether the geometry restore is made to fail, for the popup-visibility test */
const geometry = vi.hoisted(() => ({ restoreFails: false }));
// Geometry lives in IndexedDB and is never what these tests are about
vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: async () => {
        if (geometry.restoreFails) throw new Error('storage is gone');
    },
    saveGeometry: () => {},
    clearPosition: () => {},
    saveOpenState: () => {},
    reopenIfLeftOpen: () => {},
}));
/** The confirmation dialog, held open for as long as a test wants */
const choice = vi.hoisted(() => ({ answer: null }));
vi.mock('../../utils/choice-dialog.js', () => ({
    askChoice: () =>
        new Promise((resolve) => {
            choice.answer = resolve;
        }),
}));
/** Prices by hrid; anything unlisted answers 1, as before */
const prices = vi.hoisted(() => ({}));
/** The Bag of 10 Cowbells quote with its source, for the alchemy lines' book-only cowbell worth */
const bagQuote = vi.hoisted(() => ({ price: 1000, source: 'book' }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => (hrid in prices ? prices[hrid] : 1),
    getItemPriceInfo: (hrid) =>
        hrid === '/items/bag_of_10_cowbells'
            ? { ...bagQuote }
            : { price: hrid in prices ? prices[hrid] : 1, source: 'book' },
    getPricingMode: () => 'bid',
}));
// The overlay tile's `version()` counts price feeds, so the module imports the
// market API directly now — and the real one opens a socket on import
vi.mock('../../api/marketplace.js', () => ({ default: { on: () => {} } }));
// Pricing untradables at their token cost reaches the market API, which opens a
// socket on import; the unit under test here is the formatting, not the pricing.
// The shop-line summing is the real implementation, because that is what the
// two-cost test below is about.
const tokenValue = vi.hoisted(() => ({ of: () => 0 }));
// shopPurchasePriceByMode calls the module's own calculateDungeonTokenValue, which a module mock cannot
// reach, so it is rebuilt here over the real line-summing with the test's token valuation (market fallback 1,
// as the market-data mock above answers).
vi.mock('../../utils/token-valuation.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        calculateDungeonTokenValue: (hrid) => tokenValue.of(hrid),
        shopPurchasePriceByMode: (itemHrid, shopMaps) =>
            actual.shopPurchasePrice(itemHrid, shopMaps, (hrid) => (hrid ? (tokenValue.of(hrid) ?? 1) : null)),
    };
});
// The expected-value calculator (nested chests) and the task shop are reached through the bridge
const bridge = vi.hoisted(() => ({ ev: null, taskBest: null }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    expectedValueCalculator: () => bridge.ev,
}));
vi.mock('../../utils/task-shop-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    findBestTaskShopValue: () => bridge.taskBest,
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
    PANEL_Z_CAP: 1199,
}));

const {
    formatReturn,
    itemName,
    worthShowing,
    capHeightToWindow,
    placeBesideDialog,
    pricingBasis,
    buildTreasureSummaryRows,
    buildTreasureDetailRows,
    TREASURE_SUMMARY_COLUMNS,
    TREASURE_DETAIL_COLUMNS,
    isScrollItem,
    withoutScrolls,
    describeGrantedBuffs,
    formatGrantedBuff,
    default: treasureTracker,
} = await import('./treasure-tracker.js');
const { default: config } = await import('../../core/config.js');
const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');

describe('formatReturn', () => {
    test('reads as a gain or a shortfall against expectation', () => {
        expect(formatReturn(1.2).text).toBe('+20.0%');
        expect(formatReturn(0.8).text).toBe('-20.0%');
    });

    test('a big beat reads as a multiple, the exact percent in title', () => {
        expect(formatReturn(100).text).toBe('100×');
        expect(formatReturn(100).title).toBe('+9900.0%');
        expect(formatReturn(13.33).text).toBe('13×');
        expect(formatReturn(11).text).toBe('+1000.0%');
        expect(formatReturn(1.5).text).toBe('+50.0%');
        expect(formatReturn(0).text).toBe('-100.0%');
        expect(formatReturn(100).color).toBe(formatReturn(1.2).color);
    });

    test('a run near expectation is not colored as news', () => {
        // Every chest sits a percent or two off; coloring that would make the
        // panel a wall of red and green saying nothing
        expect(formatReturn(1.02).color).toBe(formatReturn(0.98).color);
        expect(formatReturn(1.2).color).not.toBe(formatReturn(0.8).color);
    });

    test('nothing opened is not a verdict of zero', () => {
        // A ratio of null must not render as -100%
        expect(formatReturn(null).text).toBe('—');
        expect(formatReturn(undefined).text).toBe('—');
    });
});

describe('scrolls are not treasure', () => {
    // A scroll arrives as the same loot_opened message a chest does, but it pays
    // a buff and has no drop table — so it sat in the ledger as a row reading
    // "0 · —" that nothing could ever score
    test('the game category is what tells them apart, not the English name', () => {
        expect(isScrollItem('/items/seal_of_critical_rate')).toBe(true);
        expect(isScrollItem('/items/chimerical_chest')).toBe(false);
    });

    test('an item the game data cannot name is not assumed to be one', () => {
        // Unknown is not the same as a scroll; treating it as one would lose a
        // real chest the item map has not caught up with
        expect(isScrollItem('/items/mystery_box')).toBe(false);
    });

    test('opening one records nothing', () => {
        treasureTracker.tally = {};
        treasureTracker._onLootOpened({ openedItem: { itemHrid: '/items/seal_of_critical_rate', count: 1 } }, null);

        expect(treasureTracker.tally['/items/seal_of_critical_rate']).toBeUndefined();
    });

    // Fixtures below are built from the game's loot_opened handler (grantedBuffs: [{typeHrid, duration}],
    // duration in nanoseconds); no live capture of a scroll opening exists yet
    const SCROLL_OPEN = {
        openedItem: { itemHrid: '/items/seal_of_critical_rate', count: 1 },
        grantedBuffs: [{ typeHrid: '/personal_buff_types/rare_find', duration: 3600 * 1e9 }],
    };

    test('the granted buff is described from the client data, not the message', () => {
        const [buff] = describeGrantedBuffs(SCROLL_OPEN.grantedBuffs);
        expect(buff).toEqual({ name: 'Rare Find', amount: 0.6, durationSecs: 3600 });
        expect(formatGrantedBuff(buff)).toBe('+60% Rare Find for 1h');
    });

    test('absent, empty, unknown and malformed grants never throw', () => {
        expect(describeGrantedBuffs(undefined)).toEqual([]);
        expect(describeGrantedBuffs([])).toEqual([]);
        expect(describeGrantedBuffs([null, {}, { typeHrid: 5 }])).toEqual([]);
        const [unknown] = describeGrantedBuffs([{ typeHrid: '/personal_buff_types/new_thing', flatBoost: 0.1 }]);
        expect(unknown).toEqual({ name: 'New Thing', amount: 0.1, durationSecs: null });
        expect(formatGrantedBuff({ name: 'New Thing', amount: null, durationSecs: null })).toBe('New Thing');
    });

    test('opening a scroll keeps the granted buffs for the panel and still records nothing in the ledger', () => {
        treasureTracker.tally = {};
        treasureTracker.scrollGrants = {};
        treasureTracker._onLootOpened(SCROLL_OPEN, null);
        treasureTracker._onLootOpened(SCROLL_OPEN, null);

        expect(treasureTracker.tally['/items/seal_of_critical_rate']).toBeUndefined();
        expect(treasureTracker.scrollGrants['/items/seal_of_critical_rate'].opened).toBe(2);
        const text = treasureTracker._scrollSection().textContent;
        expect(text).toContain('Scroll Of Critical Rate ×2');
        expect(text).toContain('+60% Rare Find for 1h');
        treasureTracker.scrollGrants = {};
    });

    test('the scroll buffs draw even while the panel has no chest rows to list', () => {
        treasureTracker.scrollGrants = {};
        treasureTracker.contentEl = document.createElement('div');
        treasureTracker._summary = () => ({ rows: [], totals: {} });
        treasureTracker._waitForChestData = () => {};
        treasureTracker._refreshToggles = () => {};
        treasureTracker._recordScrollGrant('/items/seal_of_critical_rate', SCROLL_OPEN);
        treasureTracker.panel = null;
        treasureTracker._render();
        expect(treasureTracker.contentEl.textContent).toContain('+60% Rare Find');
        delete treasureTracker._summary;
        delete treasureTracker._waitForChestData;
        delete treasureTracker._refreshToggles;
        treasureTracker.contentEl = null;
        treasureTracker.scrollGrants = {};
    });

    test('a scroll opening with no grantedBuffs adds nothing and the section stays absent', () => {
        treasureTracker.scrollGrants = {};
        treasureTracker._onLootOpened({ openedItem: SCROLL_OPEN.openedItem }, null);
        treasureTracker._onLootOpened({ openedItem: SCROLL_OPEN.openedItem, grantedBuffs: [] }, null);
        expect(treasureTracker._scrollSection()).toBeNull();
    });

    test('opening a chest still records', () => {
        treasureTracker.tally = {};
        treasureTracker._onLootOpened({ openedItem: { itemHrid: '/items/chimerical_chest', count: 1 } }, null);

        expect(treasureTracker.tally['/items/chimerical_chest']?.opened).toBe(1);
    });

    test('scroll rows an older build recorded are left out of the drawn ledger', () => {
        const tally = {
            '/items/chimerical_chest': { opened: 3, loot: {} },
            '/items/seal_of_critical_rate': { opened: 1, loot: {} },
            '/items/mystery_box': { opened: 2, loot: {} },
        };

        expect(Object.keys(withoutScrolls(tally))).toEqual(['/items/chimerical_chest', '/items/mystery_box']);
    });
});

/**
 * The one-time purge of the scroll rows an older build left sitting in
 * storage. `withoutScrolls` above only keeps them off the panel — this is
 * about what `initialize()` does to the stored ledger itself, guarded by the
 * per-character `toolasha_local_treasureScrollPurge_<char>` flag (see `SCROLL_PURGE_FLAG_KEY`
 * in `treasure-tracker.js`, and `purgeScrollRows` in `chest-tally.js` for why
 * a reset rather than a plain delete is what makes it stick).
 */
describe('the scroll-row purge, once per character', () => {
    const CHEST = '/items/chimerical_chest';
    const SCROLL = '/items/seal_of_critical_rate';
    const TALLY_KEY = 'treasureTally_char-1';
    // Device-local: the flag says this stored ledger was purged, not this
    // account, so it never travels to another browser (see SCROLL_PURGE_FLAG_KEY)
    const FLAG_KEY = 'toolasha_local_treasureScrollPurge_char-1';

    beforeEach(() => {
        // Earlier describe blocks in this file leave `tally` holding whatever
        // their last test wrote directly (no storage involved) — start each
        // test here from a clean slate so `initialize()`'s load only ever
        // merges against what this test itself seeded in storage
        treasureTracker.tally = {};
    });

    afterEach(() => {
        treasureTracker.disable();
        storageMock.reset();
        config.getSetting.mockImplementation(() => false);
        dm.dropTables = {};
        treasureTracker.tally = {};
        treasureTracker.isInitialized = false;
    });

    test('purges a stored scroll row, stamped, and sets the flag', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        storageMock.storeFor('settings').set(TALLY_KEY, {
            [CHEST]: { opened: 3, loot: { '/items/coin': 30 } },
            [SCROLL]: { opened: 5, loot: {} },
        });

        await treasureTracker.initialize();
        await treasureTracker.ledger.flushed();

        expect(treasureTracker.tally[SCROLL]).toMatchObject({ opened: 0, loot: {} });
        expect(treasureTracker.tally[SCROLL].since).toBeTypeOf('number');
        // The chest beside it is untouched
        expect(treasureTracker.tally[CHEST]).toEqual({ opened: 3, loot: { '/items/coin': 30 } });

        expect(await storageMock.get(FLAG_KEY, 'settings', false)).toBe(true);
        // The purge landed in storage, not just in memory — a save that only
        // lived in memory would be undone the next time the stored copy (with
        // its old scroll counts) was folded back in
        const stored = await storageMock.get(TALLY_KEY, 'settings', null);
        expect(stored[SCROLL]).toMatchObject({ opened: 0, loot: {} });
    });

    test('settings that could not be read are not replaced by the defaults on the next change', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        const saved = { valueCowbells: false, expandedChests: [CHEST] };
        const settings = storageMock.storeFor('settings');
        settings.set('treasureSettings_char-1', saved);
        const { get, tryGet } = storageMock;
        // As storage answers a failed read: the default, or null where the caller asks
        storageMock.get = async (key, store, fallback = null) =>
            key === 'treasureSettings_char-1' ? fallback : get(key, store, fallback);
        storageMock.tryGet = async (key, store) => (key === 'treasureSettings_char-1' ? null : tryGet(key, store));
        try {
            await treasureTracker.initialize();
        } finally {
            Object.assign(storageMock, { get, tryGet });
        }
        treasureTracker._saveSettings();
        await Promise.resolve();
        expect(settings.get('treasureSettings_char-1')).toEqual(saved);

        // A later start reads them, and saving works again
        treasureTracker.disable();
        await treasureTracker.initialize();
        expect(treasureTracker.settings.valueCowbells).toBe(false);
        treasureTracker.settings.valueCowbells = true;
        treasureTracker._saveSettings();
        await vi.waitFor(() => expect(settings.get('treasureSettings_char-1').valueCowbells).toBe(true));
    });

    test('an edit made before the saved settings are read does not save the defaults over them', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        const saved = { valueCowbells: false, expandedChests: [CHEST] };
        const settings = storageMock.storeFor('settings');
        settings.set('treasureSettings_char-1', saved);

        const starting = treasureTracker.initialize();
        treasureTracker._saveSettings();
        await starting;

        expect(settings.get('treasureSettings_char-1')).toEqual(saved);
        expect(treasureTracker.settings.valueCowbells).toBe(false);
    });

    test('an hrid the game data cannot name is left alone', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        storageMock
            .storeFor('settings')
            .set(TALLY_KEY, { '/items/mystery_box': { opened: 2, loot: { '/items/coin': 20 } } });

        await treasureTracker.initialize();

        expect(treasureTracker.tally['/items/mystery_box']).toEqual({ opened: 2, loot: { '/items/coin': 20 } });
    });

    test('a character with no scroll rows sets the flag and writes nothing to the ledger', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        storageMock.storeFor('settings').set(TALLY_KEY, { [CHEST]: { opened: 1, loot: {} } });
        const setSpy = vi.spyOn(storageMock, 'set');

        await treasureTracker.initialize();
        await treasureTracker.ledger.flushed();

        // The ledger's own key is never written — there was nothing to purge
        expect(setSpy.mock.calls.some(([key]) => key === TALLY_KEY)).toBe(false);
        expect(await storageMock.get(FLAG_KEY, 'settings', false)).toBe(true);
        setSpy.mockRestore();
    });

    test('a second run does nothing — the flag already being set stops it', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        storageMock.storeFor('settings').set(TALLY_KEY, { [SCROLL]: { opened: 5, loot: {} } });
        storageMock.storeFor('settings').set(FLAG_KEY, true);
        const setSpy = vi.spyOn(storageMock, 'set');

        await treasureTracker.initialize();

        expect(treasureTracker.tally[SCROLL]).toEqual({ opened: 5, loot: {} });
        expect(setSpy.mock.calls.some(([key]) => key === TALLY_KEY || key === FLAG_KEY)).toBe(false);
        setSpy.mockRestore();
    });

    test('a chest’s own numbers are unaffected, and the drawn ledger still has no scroll row', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        dm.dropTables = { [CHEST]: [{ itemHrid: '/items/coin', dropRate: 1, minCount: 10, maxCount: 10 }] };
        storageMock.storeFor('settings').set(TALLY_KEY, {
            [CHEST]: { opened: 3, loot: { '/items/coin': 30 } },
            [SCROLL]: { opened: 5, loot: {} },
        });

        await treasureTracker.initialize();

        const rows = treasureTracker._summary().rows;
        expect(rows.find((row) => row.chestHrid === CHEST)).toMatchObject({ opened: 3, actualValue: 30 });
        expect(rows.some((row) => row.chestHrid === SCROLL)).toBe(false);
    });

    test('a load before the game data arrives neither purges nor records the purge as done', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        storageMock.storeFor('settings').set(TALLY_KEY, { [SCROLL]: { opened: 5, loot: {} } });

        // The static client data is polled for up to thirty seconds after
        // load, so a feature can initialize before it lands. Without it every
        // hrid looks like an item the game data cannot name, which is exactly
        // what "not a scroll" looks like.
        const items = dm.items;
        dm.items = null;
        try {
            await treasureTracker.initialize();
            await treasureTracker.ledger.flushed();
        } finally {
            dm.items = items;
        }

        // Nothing purged, and — the part that matters — the flag is not set,
        // so the next load, with the data in hand, still does the purge
        expect(treasureTracker.tally[SCROLL]).toEqual({ opened: 5, loot: {} });
        expect(await storageMock.get(FLAG_KEY, 'settings', false)).toBe(false);
    });
    test('the flag never leaves the device that did the purge', async () => {
        // A synced flag would let a second browser be told the purge was done
        // while its own ledger still held the rows: a pull of a dozen
        // stamped-empty buckets can be refused by mergeStoredTally's mass-reset
        // guard, and that device would then keep them for good. Device-local,
        // every device purges its own copy and the fold never matters.
        const { OWNED_KEY_PREFIXES } = await import('../sync/sync-ownership.js');
        const { DEVICE_LOCAL_PREFIX_SAMPLE } = { DEVICE_LOCAL_PREFIX_SAMPLE: 'toolasha_local_' };

        expect(FLAG_KEY.startsWith(DEVICE_LOCAL_PREFIX_SAMPLE)).toBe(true);
        expect(OWNED_KEY_PREFIXES.some((prefix) => 'treasureScrollPurge'.startsWith(prefix))).toBe(false);
    });
});

describe('itemName', () => {
    test('uses the game name when there is one', () => {
        expect(itemName('/items/known')).toBe('Known Thing');
    });

    test('falls back to the hrid so an unknown item still reads as something', () => {
        // Drop tables outrun the item map after a game update
        expect(itemName('/items/mystery_box')).toBe('mystery box');
    });
});

describe('which drop-table rows are worth a line', () => {
    const row = (actualCount, expectedCount) => ({ actualCount, expectedCount });

    test('a rare that came is kept however unlikely it was', () => {
        // Precisely the row worth seeing — one in eight thousand, and it landed
        expect(worthShowing([row(1, 0.0001)])).toHaveLength(1);
    });

    test('an expectation that rounds to nothing and did not drop is dropped', () => {
        // It would read "0, 0.00 expected, -100%" — three figures agreeing that
        // nothing happened, pushing the rows that did happen off the bottom
        expect(worthShowing([row(0, 0.004)])).toHaveLength(0);
        expect(worthShowing([row(0, 0)])).toHaveLength(0);
    });

    test('an expectation big enough to print is kept even at zero', () => {
        // "0 of 0.12 expected" is a real statement about a rare not turning up
        expect(worthShowing([row(0, 0.12)])).toHaveLength(1);
        expect(worthShowing([row(0, 0.005)])).toHaveLength(1);
    });

    test('nothing at all is nothing, not a crash', () => {
        expect(worthShowing([])).toEqual([]);
        expect(worthShowing(null)).toEqual([]);
    });
});

describe('the popup gets a height of its own', () => {
    const popup = (natural) => ({
        offsetHeight: natural,
        getBoundingClientRect: () => ({ height: natural }),
        style: {},
    });

    test('a short popup keeps the height it wants', () => {
        const element = popup(220);
        capHeightToWindow(element, 1000);

        expect(element.style.height).toBe('220px');
    });

    test('a chest with thirty drop-table rows is cut to fit the window', () => {
        const element = popup(2000);
        capHeightToWindow(element, 600);

        expect(element.style.height).toBe('584px');
    });

    test('a list that fits the window is never cut short, so it does not scroll', () => {
        // It used to stop at 560px or 70% of the window, so a 16-row chest scrolled on a screen it fit on
        const element = popup(820);
        capHeightToWindow(element, 1000);

        expect(element.style.height).toBe('820px');
    });

    test('a fractional height is rounded up, so the last pixel does not make it scroll', () => {
        const element = { offsetHeight: 499, getBoundingClientRect: () => ({ height: 499.6 }), style: {} };
        capHeightToWindow(element, 1000);

        expect(element.style.height).toBe('500px');
    });

    test('it writes height rather than max-height', () => {
        // The bug: the resize grip writes `height`, so a `max-height` above it
        // meant dragging the corner downwards changed a number nothing rendered
        const element = popup(2000);
        capHeightToWindow(element, 1000);

        expect(element.style.maxHeight).toBeUndefined();
        expect(element.style.height).toBeTruthy();
    });
});

describe('the header when the settings arrive late', () => {
    // The panel is reopened at start-up and builds its header before the
    // settings come back from storage, so the header sat there claiming the
    // defaults until it was closed and opened again
    const build = () => {
        treasureTracker.settings = {
            capeValue: 'token',
            valueCowbells: true,
            hiddenChests: [],
            popupPinned: false,
            sortMode: 'luck',
        };
        return treasureTracker._createHeader();
    };

    test('the toggles catch up', () => {
        const header = build();
        expect(header.textContent).toContain('Token value');
        expect(header.textContent).toContain('Cowbells counted');

        treasureTracker.settings.capeValue = 'zero';
        treasureTracker.settings.valueCowbells = false;
        treasureTracker._refreshToggles();

        expect(header.textContent).toContain('No value');
        expect(header.textContent).toContain('Cowbells at zero');
    });

    test('and so does the sort picker', () => {
        build();
        treasureTracker.settings.sortMode = 'name';
        treasureTracker._refreshToggles();

        expect(treasureTracker.sortPicker.value).toBe('name');
    });

    test('a stored order the list no longer offers falls back rather than blanking', () => {
        build();
        treasureTracker.settings.sortMode = 'by-vibes';
        treasureTracker._refreshToggles();

        expect(treasureTracker.sortPicker.value).toBe('luck');
    });
});

describe('the header on a screen too narrow for it', () => {
    // A phone is about 400px wide. The header carries a title, two value
    // chips, a gear, a sort picker and a close button, which is more than fits
    // — and the one that fell off the end was the way out of the panel.
    const build = () => {
        treasureTracker.settings = {
            capeValue: 'token',
            valueCowbells: true,
            hiddenChests: [],
            popupPinned: false,
            sortMode: 'luck',
        };
        return treasureTracker._createHeader();
    };

    /**
     * @param {HTMLElement} header - A built header
     * @returns {HTMLElement|undefined} The close button
     */
    const closeButton = (header) => [...header.querySelectorAll('button')].find((b) => b.textContent === '✕');

    afterEach(() => {
        pointer.touch = false;
    });

    test('the controls wrap instead of pushing each other off the side', () => {
        expect(build().style.flexWrap).toBe('wrap');
    });

    test('the close button is out of the flow, pinned to the corner', () => {
        const close = closeButton(build());

        expect(close.style.position).toBe('absolute');
        expect(close.style.right).toBeTruthy();
        expect(close.style.top).toBeTruthy();
    });

    test('and nothing flows underneath it', () => {
        const header = build();

        expect(parseFloat(header.style.paddingRight)).toBeGreaterThanOrEqual(28);
    });

    test('a finger gets something it can hit', () => {
        pointer.touch = true;
        const header = build();

        expect(parseFloat(closeButton(header).style.minWidth)).toBeGreaterThanOrEqual(32);
        expect(parseFloat(closeButton(header).style.minHeight)).toBeGreaterThanOrEqual(32);
        // The gutter has to grow with the button, or the picker runs under it
        expect(parseFloat(header.style.paddingRight)).toBeGreaterThanOrEqual(32);
    });

    test('pressing it closes the panel', () => {
        const hide = vi.spyOn(treasureTracker, 'hide').mockImplementation(() => {});
        closeButton(build()).click();

        expect(hide).toHaveBeenCalled();
        hide.mockRestore();
    });

    test('the gear stays lit under the pointer while its section is open, and goes bare again when closed', () => {
        const render = vi.spyOn(treasureTracker, '_render').mockImplementation(() => {});
        const gear = [...build().querySelectorAll('button')].find((b) => b.textContent === '⚙');
        const under = () => {
            gear.dispatchEvent(new Event('mouseover'));
            const hover = gear.style.background;
            gear.dispatchEvent(new Event('mouseout'));
            return { hover, rest: gear.style.background };
        };
        treasureTracker.configMode = false;

        gear.click();
        const lit = under();
        expect(lit.hover).toBe(lit.rest);

        gear.click();
        const bare = under();
        expect(bare.hover).toBe('var(--color-space-800, #273366)');
        expect(bare.hover).not.toBe(lit.hover);
        expect(gear._restBg).toBe('transparent');

        treasureTracker.configMode = false;
        render.mockRestore();
    });
});

describe('the popup’s header is the panel’s header', () => {
    // The popup is a second header built by a second method, and it got none of
    // the treatment the panel's did — its ✕ sat in the flow beside a title that
    // is a chest name, so the fix that pinned one of them left the other one
    // able to regress in exactly the same way
    const opening = { opened: 1, ratio: 1.1, actualValue: 45440, items: [] };
    const lifetime = { opened: 12, ratio: 0.98, actualValue: 500000 };
    const build = () => treasureTracker._buildPopup('/items/known', opening, lifetime);
    const header = (popup) => popup.firstChild;
    const closeButton = (popup) => [...popup.querySelectorAll('button')].find((b) => b.textContent === '✕');

    afterEach(() => {
        treasureTracker._removePopup();
        pointer.touch = false;
    });

    test('the title wraps instead of pushing the close button off the side', () => {
        expect(header(build()).style.flexWrap).toBe('wrap');
    });

    test('the close button is out of the flow, pinned to the corner', () => {
        const popup = build();
        const close = closeButton(popup);

        expect(close.style.position).toBe('absolute');
        expect(close.style.right).toBeTruthy();
        expect(close.style.top).toBeTruthy();
    });

    test('and nothing flows underneath it', () => {
        expect(parseFloat(header(build()).style.paddingRight)).toBeGreaterThanOrEqual(28);
    });

    test('a finger gets something it can hit', () => {
        pointer.touch = true;
        const popup = build();

        expect(parseFloat(closeButton(popup).style.minWidth)).toBeGreaterThanOrEqual(32);
        expect(parseFloat(closeButton(popup).style.minHeight)).toBeGreaterThanOrEqual(32);
        expect(parseFloat(header(popup).style.paddingRight)).toBeGreaterThanOrEqual(32);
    });

    test('pressing it takes the popup away', () => {
        const popup = build();
        document.body.appendChild(popup);
        treasureTracker.popup = popup;

        closeButton(popup).click();

        expect(document.getElementById(popup.id)).toBe(null);
    });
});

describe('the popup’s expected totals', () => {
    afterEach(() => {
        treasureTracker._removePopup();
    });

    test('both the last opening and the lifetime line show what was expected', () => {
        const popup = treasureTracker._buildPopup(
            '/items/known',
            { opened: 27, ratio: 0.875, actualValue: 114_930_000, expectedValue: 131_290_000, items: [] },
            { opened: 619, ratio: 0.846, actualValue: 2_550_000_000, expectedValue: 3_014_000_000, items: [] }
        );
        const notes = [...popup.querySelectorAll('[data-role="expected-total"]')].map((n) => n.textContent);
        expect(notes).toEqual([' · exp 131.29M', ' · exp 3.01B']);
    });

    test('nothing expected shows no note, and an unpriced item is named in the hover', () => {
        const popup = treasureTracker._buildPopup(
            '/items/known',
            {
                opened: 1,
                ratio: 1,
                actualValue: 300,
                expectedValue: 300,
                items: [{ itemHrid: '/items/cape', unpriced: true }],
            },
            { opened: 0, ratio: null, actualValue: 0, expectedValue: 0, items: [] }
        );
        const notes = [...popup.querySelectorAll('[data-role="expected-total"]')];
        expect(notes[0].title).toMatch(/no price/);
        expect(notes[1].textContent).toBe('');
    });
});

describe('the popup’s item rows', () => {
    const item = (extra) => ({
        itemHrid: '/items/coin',
        actualCount: 3,
        actualValue: 300,
        expectedCount: 2.5,
        expectedValue: 250,
        unpriced: false,
        ...extra,
    });
    const build = (items) =>
        treasureTracker._buildPopup(
            '/items/known',
            { opened: 1, ratio: 1.1, actualValue: 300, items },
            { opened: 3, ratio: 1, actualValue: 900 }
        );

    afterEach(() => {
        treasureTracker._removePopup();
    });

    test('each item is one row, and the column headings appear once above them', () => {
        const popup = build([
            item(),
            item({ itemHrid: '/items/cowbell' }),
            item({ itemHrid: '/items/mirror_of_protection' }),
        ]);

        expect(popup.querySelectorAll('[data-role="opening-labels"]').length).toBe(1);
        expect(popup.textContent.match(/expected/gi) || []).toEqual([]);
        const labels = popup.querySelector('[data-role="opening-labels"]');
        const rows = [...labels.parentElement.children].filter((el) => el.style.gridTemplateColumns && el !== labels);
        expect(rows.length).toBe(3);
        for (const row of rows) expect(row.children.length).toBe(labels.children.length);
    });

    test('an unpriced item keeps its dash and its “no price”, on the same row', () => {
        const popup = build([item({ unpriced: true })]);
        const labels = popup.querySelector('[data-role="opening-labels"]');
        const row = labels.nextElementSibling;

        expect(row.textContent).toContain('—');
        expect(row.textContent).toContain('no price');
        expect(row.children.length).toBe(labels.children.length);
    });

    test('the icon is not flush against the quantity: its column is wider than the icon, plus the row gap', () => {
        const popup = build([item(), item({ itemHrid: '/items/cowbell' })]);
        const labels = popup.querySelector('[data-role="opening-labels"]');
        const row = labels.nextElementSibling;
        const icon = row.children[0];
        const iconWidth = parseFloat(icon.getAttribute('width') ?? icon.style.width);
        const iconColumn = parseFloat(row.style.gridTemplateColumns);
        const rowGap = parseFloat(row.style.gap);

        expect(iconWidth).toBeGreaterThan(0);
        expect(iconColumn - iconWidth + rowGap).toBeGreaterThanOrEqual(4);
        // The Qty heading sits over the same grid, so it stays over the figures
        expect(labels.style.gridTemplateColumns).toBe(row.style.gridTemplateColumns);
        expect(labels.style.gap).toBe(row.style.gap);
        expect(labels.children[1].textContent).toBe('Qty');
    });

    test('every figure column has a floor, and the grid fits inside the narrowest popup', () => {
        const popup = build([item()]);
        const row = popup.querySelector('[data-role="opening-labels"]').nextElementSibling;
        const template = row.style.gridTemplateColumns;
        // The template may keep `repeat(2, ...)` as written, so count each repeat
        const floors = [...template.matchAll(/(?:repeat\(\s*(\d+)\s*,\s*)?minmax\(\s*([\d.]+)px/g)].flatMap((m) =>
            Array(Number(m[1] ?? 1)).fill(parseFloat(m[2]))
        );
        // Qty, Value, Exp. qty, Exp. val: a "123.45K" at 11px is about 41px
        expect(floors).toHaveLength(4);
        expect(Math.min(...floors)).toBeGreaterThanOrEqual(46);

        const fixed = [...template.replace(/minmax\([^)]*\)/g, '').matchAll(/([\d.]+)px/g)].reduce(
            (sum, m) => sum + parseFloat(m[1]),
            0
        );
        const tracks = fixed + floors.reduce((a, b) => a + b, 0);
        const gaps = 5 * parseFloat(row.style.gap);
        // The body's 9px side padding and the frame's 1px border
        const needed = tracks + gaps + 2 * 9 + 2;
        // The popup's resize handle is made with this minimum
        expect(needed).toBeLessThanOrEqual(284);
    });

    test('with nothing to list there are still no stray rows and the stats button is there', () => {
        const popup = build([]);

        expect(popup.querySelector('[data-role="opening-labels"]').nextElementSibling.tagName).toBe('DIV');
        expect([...popup.querySelectorAll('button')].some((b) => b.textContent === 'View full stats')).toBe(true);
    });
});

describe('the button in settings', () => {
    afterEach(() => {
        treasureTracker.panel = null;
        document.body.replaceChildren();
    });

    test('opens the panel, and the second press closes it again', () => {
        treasureTracker.settings = {
            capeValue: 'token',
            valueCowbells: true,
            hiddenChests: [],
            popupPinned: false,
            sortMode: 'luck',
        };

        treasureTracker.toggle();
        expect(document.getElementById('toolasha-treasure-panel')).not.toBe(null);

        treasureTracker.toggle();
        expect(document.getElementById('toolasha-treasure-panel')).toBe(null);
    });
});

describe('which side of the book the figures are', () => {
    test('is said, because it is a setting rather than a constant', () => {
        // TReasure always prices at bid and says "bid"; Toolasha follows the
        // profit pricing mode, so the same chest can be worth two different
        // numbers and neither of them is wrong
        expect(pricingBasis()).toBe('bid');
    });
});

describe('the CSV export', () => {
    // The shape summariseTally hands the panel: a summary per chest, with the
    // per-item performance the breakdown draws from
    const summaryRow = {
        chestHrid: '/items/known',
        perChestValue: 1500,
        opened: 10,
        actualValue: 16000,
        expectedValue: 15000,
        difference: 1000,
        ratio: 16000 / 15000,
        items: [
            {
                itemHrid: '/items/coin',
                actualCount: 16000,
                expectedCount: 15000,
                actualValue: 16000,
                expectedValue: 15000,
                unpriced: false,
            },
            // A rare that landed — kept however unlikely it was
            {
                itemHrid: '/items/mystery_box',
                actualCount: 1,
                expectedCount: 0.002,
                actualValue: 0,
                expectedValue: 0,
                unpriced: true,
            },
            // Equipment at odds so long nothing happened — not worth a line
            {
                itemHrid: '/items/never_dropped',
                actualCount: 0,
                expectedCount: 0.001,
                actualValue: 0,
                expectedValue: 0.4,
                unpriced: false,
            },
        ],
    };
    const untouchedRow = {
        chestHrid: '/items/never_opened',
        perChestValue: 900,
        opened: 0,
        actualValue: 0,
        expectedValue: 0,
        difference: 0,
        ratio: null,
        items: [],
    };
    const nameOf = (hrid) => hrid.split('/').pop().replace(/_/g, ' ');

    test('an empty ledger is no rows, in both files', () => {
        expect(buildTreasureSummaryRows([])).toEqual([]);
        expect(buildTreasureSummaryRows(null)).toEqual([]);
        expect(buildTreasureDetailRows([])).toEqual([]);
        expect(buildTreasureDetailRows(null)).toEqual([]);
    });

    test('one summary row per opened chest, raw values, and no row for a chest never opened', () => {
        expect(buildTreasureSummaryRows([summaryRow, untouchedRow], nameOf)).toEqual([
            {
                chest: 'known',
                chestHrid: '/items/known',
                opened: 10,
                actualValue: 16000,
                expectedValue: 15000,
                difference: 1000,
                ratio: 16000 / 15000,
                perChestValue: 1500,
            },
        ]);
    });

    test('the detail file is one row per item worth a line, unpriced said out loud', () => {
        expect(buildTreasureDetailRows([summaryRow, untouchedRow], nameOf)).toEqual([
            {
                chest: 'known',
                chestHrid: '/items/known',
                item: 'coin',
                itemHrid: '/items/coin',
                actualCount: 16000,
                expectedCount: 15000,
                actualValue: 16000,
                expectedValue: 15000,
                unpriced: false,
            },
            {
                chest: 'known',
                chestHrid: '/items/known',
                item: 'mystery box',
                itemHrid: '/items/mystery_box',
                actualCount: 1,
                expectedCount: 0.002,
                actualValue: 0,
                expectedValue: 0,
                unpriced: true,
            },
        ]);
    });

    test('every column names a field its rows carry', () => {
        const [summary] = buildTreasureSummaryRows([summaryRow], nameOf);
        for (const column of TREASURE_SUMMARY_COLUMNS) expect(summary).toHaveProperty(column.key);

        const [detail] = buildTreasureDetailRows([summaryRow], nameOf);
        for (const column of TREASURE_DETAIL_COLUMNS) expect(detail).toHaveProperty(column.key);
    });

    describe('the buttons in the gear section', () => {
        const CHEST = '/items/chimerical_chest';

        afterEach(() => {
            treasureTracker.tally = {};
            dm.dropTables = {};
        });

        test('appear once something has been opened', () => {
            dm.dropTables[CHEST] = [{ itemHrid: '/items/coin', dropRate: 1, minCount: 1, maxCount: 1 }];
            treasureTracker.tally = { [CHEST]: { opened: 4, loot: { '/items/coin': 5 } } };

            const section = treasureTracker._configSection();
            const labels = [...section.querySelectorAll('button')].map((button) => button.textContent);

            expect(labels).toContain('Chests CSV');
            expect(labels).toContain('Items CSV');
        });

        test('and not before — an empty ledger has no rows to write', () => {
            const section = treasureTracker._configSection();
            const labels = [...section.querySelectorAll('button')].map((button) => button.textContent);

            expect(labels).not.toContain('Chests CSV');
            expect(labels).not.toContain('Items CSV');
        });
    });
});

describe('measuredReturn, the treasure rate a profit estimate may use', async () => {
    const { default: treasureTracker } = await import('./treasure-tracker.js');
    const CHEST = '/items/chimerical_chest';

    afterEach(() => {
        treasureTracker.tally = {};
        dm.dropTables = {};
    });

    test('actual over expected, at one price source, with the sample it rests on', () => {
        // One coin owed per open at price 1; 400 opens returned 500 coins
        dm.dropTables[CHEST] = [{ itemHrid: '/items/coin', dropRate: 1, minCount: 1, maxCount: 1 }];
        treasureTracker.tally = { [CHEST]: { opened: 400, loot: { '/items/coin': 500 } } };

        expect(treasureTracker.measuredReturn(CHEST)).toEqual({ ratio: 1.25, opened: 400 });
    });

    test('nothing opened is nothing measured', () => {
        dm.dropTables[CHEST] = [{ itemHrid: '/items/coin', dropRate: 1, minCount: 1, maxCount: 1 }];
        expect(treasureTracker.measuredReturn(CHEST)).toBeNull();
    });

    test('a chest without a drop table cannot be compared to one', () => {
        treasureTracker.tally = { [CHEST]: { opened: 400, loot: { '/items/coin': 500 } } };
        expect(treasureTracker.measuredReturn(CHEST)).toBeNull();
    });
});

describe('the ledger survives a read that cannot be made', async () => {
    const { default: treasureTracker } = await import('./treasure-tracker.js');
    const CHEST = '/items/chimerical_chest';
    const KEY = 'treasureTally_char-1';
    const stored = () => storageMock.storeFor('settings').get(KEY);
    const open = (count = 1) =>
        treasureTracker._onLootOpened({
            openedItem: { itemHrid: CHEST, count },
            gainedItems: [{ itemHrid: '/items/coin', count: 10 * count }],
        });

    afterEach(() => {
        treasureTracker.tally = {};
        treasureTracker.ledger.reset();
        storageMock.reset();
    });

    test('a load while storage is unreadable keeps the ledger in hand instead of blanking it', async () => {
        storageMock.storeFor('settings').set(KEY, { [CHEST]: { opened: 4, loot: { '/items/coin': 40 } } });
        treasureTracker.tally = { [CHEST]: { opened: 1, loot: { '/items/coin': 10 } } };
        storageMock.unavailable = true;

        treasureTracker.ledger.set(treasureTracker.tally);
        await treasureTracker.ledger.load();
        treasureTracker.tally = treasureTracker.ledger.get();

        expect(treasureTracker.tally[CHEST].opened).toBe(1);
        expect(stored()[CHEST].opened).toBe(4);
    });

    test('a save while storage is unreadable is skipped, and lands once it is back', async () => {
        storageMock.storeFor('settings').set(KEY, { [CHEST]: { opened: 4, loot: { '/items/coin': 40 } } });
        storageMock.unavailable = true;

        open();
        await treasureTracker.ledger.flushed();
        expect(stored()[CHEST].opened).toBe(4);

        storageMock.unavailable = false;
        open();
        await treasureTracker.ledger.flushed();
        // The larger lifetime count wins: storage's 4 over this tab's 2
        expect(stored()[CHEST].opened).toBe(4);
        expect(stored()[CHEST].loot['/items/coin']).toBe(40);
    });

    test('a save folds in what another tab counted meanwhile, the larger count winning', async () => {
        treasureTracker.ledger.set(treasureTracker.tally);
        await treasureTracker.ledger.load();
        treasureTracker.tally = treasureTracker.ledger.get();
        open(5);
        await treasureTracker.ledger.flushed();
        expect(stored()[CHEST].opened).toBe(5);

        storageMock.storeFor('settings').set(KEY, {
            [CHEST]: { opened: 7, loot: { '/items/coin': 70 } },
            '/items/other_chest': { opened: 1, loot: {} },
        });
        open(1);
        await treasureTracker.ledger.flushed();

        expect(stored()[CHEST].opened).toBe(7);
        expect(stored()['/items/other_chest'].opened).toBe(1);
        expect(stored()[CHEST].last.opened).toBe(1);
    });

    test('the single-chest Reset button keeps other chests a sync pull added behind memory', async () => {
        const OTHER = '/items/other_chest';
        treasureTracker.settings = {
            capeValue: 'token',
            valueCowbells: true,
            hiddenChests: [],
            popupPinned: false,
            sortMode: 'luck',
            expandedChests: [],
        };
        treasureTracker.tally = { [CHEST]: { opened: 4, loot: { '/items/coin': 40 } } };
        treasureTracker.ledger.set(treasureTracker.tally);
        // A pull landed in storage without a reload: another chest, and a higher count for this one
        storageMock.storeFor('settings').set(KEY, {
            [CHEST]: { opened: 6, loot: { '/items/coin': 60 } },
            [OTHER]: { opened: 9, loot: { '/items/coin': 90 } },
        });
        window.confirm = vi.fn(() => true);

        const wrapper = treasureTracker._chestRow({ chestHrid: CHEST, opened: 4, perChestValue: 10, ratio: 1 });
        [...wrapper.querySelectorAll('button')].find((button) => button.textContent === 'Reset').click();
        await treasureTracker.ledger.flushed();

        expect(stored()[OTHER].opened).toBe(9);
        expect(stored()[CHEST].opened).toBe(0);
        expect(stored()[CHEST].since).toBeGreaterThan(0);
    });

    test('a per-chest figure with an unpriced drop is shown as a minimum', () => {
        const row = { chestHrid: CHEST, opened: 0, perChestValue: 10, ratio: null };
        expect(treasureTracker._chestRow({ ...row, perChestMinimum: true }).textContent).toContain('(≥ 10)');
        expect(treasureTracker._chestRow(row).textContent).toContain('(10)');
    });

    test('cowbells set to count as nothing do not make a chest a minimum, an unpriced bag does', () => {
        const { tally, settings } = treasureTracker;
        dm.dropTables = {
            [CHEST]: [
                { itemHrid: '/items/coin', dropRate: 1, minCount: 10, maxCount: 10 },
                { itemHrid: '/items/cowbell', dropRate: 0.2, minCount: 1, maxCount: 1 },
            ],
        };
        treasureTracker.tally = { [CHEST]: { opened: 4, loot: { '/items/coin': 40 } } };
        const minimum = (valueCowbells) => {
            treasureTracker.settings = { ...settings, valueCowbells };
            return treasureTracker._summary().rows[0].perChestMinimum;
        };
        try {
            expect(minimum(false)).toBe(false);
            expect(minimum(true)).toBe(true);
        } finally {
            Object.assign(treasureTracker, { tally, settings });
            dm.dropTables = {};
        }
    });

    describe('an import that adds', () => {
        const OTHER = '/items/other_chest';
        const hold = (opened) => {
            treasureTracker.tally = { [CHEST]: { opened, loot: { '/items/coin': opened * 10 } } };
            treasureTracker.ledger.set(treasureTracker.tally);
        };
        const store = (tally) => storageMock.storeFor('settings').set(KEY, tally);
        const settle = async () => {
            await new Promise((resolve) => setTimeout(resolve, 0));
            await treasureTracker.ledger.flushed();
        };

        /** Pick a file in the panel's own importer, up to its question */
        const fromFile = async (chests) => {
            const picker = document.createElement('input');
            const text = async () => JSON.stringify({ format: 'toolasha-treasure', chests });
            Object.defineProperty(picker, 'files', { value: [{ text }] });
            picker.click = () => {};
            const create = vi.spyOn(document, 'createElement').mockReturnValueOnce(picker);
            choice.answer = null;
            treasureTracker._importHistory();
            create.mockRestore();
            picker.dispatchEvent(new Event('change'));
            await vi.waitFor(() => expect(choice.answer).toBeTypeOf('function'));
        };
        /** The same through Edible Tools' storage, one chest */
        const fromEdible = async (chests) => {
            const { opened, loot } = chests[CHEST];
            const data = {
                'Chimerical Chest': {
                    总计开箱数量: opened,
                    获得物品: { 'Known Thing': { 数量: loot['/items/known'] } },
                },
            };
            window.localStorage.setItem(
                'Edible_Tools',
                JSON.stringify({ Chest_Open_Data: { 'char-1': { 开箱数据: data } } })
            );
            choice.answer = null;
            treasureTracker._importEdibleTools();
            await vi.waitFor(() => expect(choice.answer).toBeTypeOf('function'));
        };
        const ten = { [CHEST]: { opened: 10, loot: { '/items/known': 3 } } };

        beforeEach(() => {
            window.alert = vi.fn();
        });
        afterEach(() => {
            window.localStorage.removeItem('Edible_Tools');
            dm.characterId = 'char-1';
            choice.answer = null;
        });

        test.each([
            ['a file', fromFile],
            ['Edible Tools', fromEdible],
        ])('%s: counts onto what another tab stored, other chests kept', async (_name, ask) => {
            hold(4);
            store({ [CHEST]: { opened: 9, loot: { '/items/coin': 90 } }, [OTHER]: { opened: 2, loot: {} } });
            await ask(ten);
            choice.answer('append');
            await settle();

            expect(stored()[CHEST]).toMatchObject({ opened: 19, loot: { '/items/coin': 90, '/items/known': 3 } });
            expect(stored()[OTHER].opened).toBe(2);
            expect(treasureTracker.tally[CHEST].opened).toBe(19);
        });

        test.each([
            ['a file', fromFile],
            ['Edible Tools', fromEdible],
        ])('%s: counts from zero after another tab reset the chest', async (_name, ask) => {
            hold(4);
            store({ [CHEST]: { opened: 0, loot: {}, since: 5000 } });
            await ask(ten);
            choice.answer('append');
            await settle();
            expect(stored()[CHEST]).toMatchObject({ opened: 10, since: 5000 });
        });

        test('a file’s own reset stamp does not beat a larger stored count', async () => {
            treasureTracker.tally = {};
            store({ [CHEST]: { opened: 9, loot: {} } });
            await fromFile({ [CHEST]: { opened: 3, loot: {}, since: 9000 } });
            choice.answer('append');
            await settle();
            expect(stored()[CHEST].opened).toBe(12);
        });

        test('a second add, and a chest opened, while the first is reading each count once', async () => {
            hold(4);
            store({ [CHEST]: { opened: 9, loot: { '/items/coin': 90 } } });
            let release;
            storageMock.delays.set(KEY, new Promise((resolve) => (release = resolve)));
            await fromFile(ten);
            choice.answer('append');
            await fromFile(ten);
            choice.answer('append');
            await new Promise((resolve) => setTimeout(resolve, 0));
            open(1);
            storageMock.delays.clear();
            release();
            await settle();
            await settle();

            // 9 stored takes in this tab's 4 and its one opening by the larger count, then ten twice
            expect(stored()[CHEST].opened).toBe(29);
            expect(treasureTracker.tally[CHEST].opened).toBe(29);
        });

        test('a replacing import confirmed while the add is reading is what the add counts onto', async () => {
            hold(4);
            store({ [CHEST]: { opened: 9, loot: {} } });
            let release;
            storageMock.delays.set(KEY, new Promise((resolve) => (release = resolve)));
            await fromFile(ten);
            choice.answer('append');
            await fromFile({ [CHEST]: { opened: 2, loot: {} } });
            choice.answer('replace');
            await new Promise((resolve) => setTimeout(resolve, 0));
            storageMock.delays.clear();
            release();
            await settle();
            await settle();
            expect(treasureTracker.tally[CHEST].opened).toBe(12);
            expect(stored()[CHEST].opened).toBe(12);
        });

        test('a ledger that cannot be read refuses the import and says so', async () => {
            hold(4);
            store({ [CHEST]: { opened: 9, loot: {} } });
            storageMock.unavailable = true;
            await fromFile(ten);
            choice.answer('append');
            await settle();
            expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('could not be read'));
            expect(treasureTracker.tally[CHEST].opened).toBe(4);
            expect(stored()[CHEST].opened).toBe(9);
        });

        test('a character switch during the read leaves both ledgers alone', async () => {
            hold(4);
            store({ [CHEST]: { opened: 9, loot: {} } });
            let release;
            storageMock.delays.set(KEY, new Promise((resolve) => (release = resolve)));
            await fromFile(ten);
            choice.answer('append');
            await new Promise((resolve) => setTimeout(resolve, 0));
            dm.characterId = 'char-2';
            release();
            await settle();
            expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('switched characters'));
            expect(stored()[CHEST].opened).toBe(9);
            expect(storageMock.storeFor('settings').has('treasureTally_char-2')).toBe(false);
        });
    });

    test('a reset is the write that means to lose counts, and does', async () => {
        storageMock.storeFor('settings').set(KEY, { [CHEST]: { opened: 4, loot: { '/items/coin': 40 } } });
        treasureTracker.tally = {};

        treasureTracker._save({ replace: true });
        await treasureTracker.ledger.flushed();

        expect(stored()).toEqual({});
    });
});

describe('the popup is shown only once it has somewhere to be', () => {
    const fakePopup = () => ({
        style: { visibility: 'hidden' },
        getBoundingClientRect: () => ({ width: 260, height: 120 }),
    });

    afterEach(() => {
        vi.useRealTimers();
        treasureTracker.popup = null;
        document.body.innerHTML = '';
    });

    test('beside the dialog, and visible, as soon as the dialog is there', () => {
        const dialog = document.createElement('div');
        dialog.className = 'Modal_modal__1';
        dialog.getBoundingClientRect = () => ({ left: 300, right: 700, top: 100, width: 400, height: 300 });
        document.body.appendChild(dialog);
        treasureTracker.popup = fakePopup();

        treasureTracker._placeBesideDialog(0);

        expect(treasureTracker.popup.style.left).toBe('712px');
        expect(treasureTracker.popup.style.top).toBe('100px');
        expect(treasureTracker.popup.style.visibility).toBe('');
    });

    test('a quiet re-placement while the dialog is still rendering neither retries nor reveals', () => {
        vi.useFakeTimers();
        treasureTracker.popup = fakePopup();

        treasureTracker._placeBesideDialog(12, { quiet: true });
        vi.advanceTimersByTime(60 * 20);

        expect(treasureTracker.popup.style.visibility).toBe('hidden');
        expect(treasureTracker.popup.style.left).toBeUndefined();
    });

    test('a geometry restore that fails still reveals the popup rather than leaving it hidden', async () => {
        geometry.restoreFails = true;
        dm.dropTables['/items/chimerical_chest'] = [{ itemHrid: '/items/coin', dropRate: 1, minCount: 1, maxCount: 1 }];
        treasureTracker.settings = { ...treasureTracker.settings, popupPinned: true };
        treasureTracker.tally = {
            '/items/chimerical_chest': { opened: 1, loot: { '/items/coin': 1 }, last: { opened: 1, loot: {} } },
        };

        treasureTracker._showOpening('/items/chimerical_chest');
        expect(treasureTracker.popup.style.visibility).toBe('hidden');

        // The rejection is handled on a later microtask
        await Promise.resolve();
        await Promise.resolve();

        expect(treasureTracker.popup.style.visibility).toBe('');
        geometry.restoreFails = false;
        treasureTracker.tally = {};
        dm.dropTables = {};
    });

    test('a restore that lands after the popup was replaced does not touch the new one', async () => {
        geometry.restoreFails = true;
        dm.dropTables['/items/chimerical_chest'] = [{ itemHrid: '/items/coin', dropRate: 1, minCount: 1, maxCount: 1 }];
        treasureTracker.settings = { ...treasureTracker.settings, popupPinned: true };
        treasureTracker.tally = {
            '/items/chimerical_chest': { opened: 1, loot: { '/items/coin': 1 }, last: { opened: 1, loot: {} } },
        };

        treasureTracker._showOpening('/items/chimerical_chest');

        // One chest closed and the next opened while the read was in flight
        const replacement = fakePopup();
        treasureTracker.popup = replacement;

        await Promise.resolve();
        await Promise.resolve();

        // The continuation belonged to a popup that is gone; the new one is
        // still waiting on its own restore and must stay hidden
        expect(replacement.style.visibility).toBe('hidden');

        geometry.restoreFails = false;
        treasureTracker.tally = {};
        dm.dropTables = {};
    });

    describe('without waiting for the retry timer', () => {
        const flush = async () => {
            for (let i = 0; i < 5; i++) await Promise.resolve();
        };
        const addDialog = (width = 400) => {
            const dialog = document.createElement('div');
            dialog.className = 'Modal_modal__1';
            dialog.getBoundingClientRect = () => ({ left: 300, right: 700, top: 100, width, height: 300 });
            document.body.appendChild(dialog);
            return dialog;
        };

        beforeEach(() => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            treasureTracker.popup = fakePopup();
        });

        afterEach(() => treasureTracker._stopDialogWait());

        test('the popup shows beside the dialog as soon as the dialog arrives, with no timer run', async () => {
            treasureTracker._placeBesideDialog(0);
            expect(treasureTracker.popup.style.visibility).toBe('hidden');

            addDialog();
            await flush();

            expect(treasureTracker.popup.style.visibility).toBe('');
            expect(treasureTracker.popup.style.left).toBe('712px');
            expect(vi.getTimerCount()).toBe(0);
        });

        test('something else entering the page leaves it hidden and the timer running', async () => {
            treasureTracker._placeBesideDialog(0);

            document.body.appendChild(document.createElement('div'));
            await flush();

            expect(treasureTracker.popup.style.visibility).toBe('hidden');
            expect(vi.getTimerCount()).toBe(1);
        });

        test('a dialog with no size yet does not place it, and the timer still finds it once it has one', async () => {
            treasureTracker._placeBesideDialog(0);

            const dialog = addDialog(0);
            await flush();
            expect(treasureTracker.popup.style.visibility).toBe('hidden');

            dialog.getBoundingClientRect = () => ({ left: 300, right: 700, top: 100, width: 400, height: 300 });
            vi.advanceTimersByTime(60);

            expect(treasureTracker.popup.style.visibility).toBe('');
            expect(treasureTracker.popup.style.left).toBe('712px');
        });

        test('a dialog arriving after the popup was removed touches nothing', async () => {
            treasureTracker._placeBesideDialog(0);
            const gone = treasureTracker.popup;
            gone.remove = () => {};
            treasureTracker._removePopup();

            addDialog();
            await flush();

            expect(gone.style.visibility).toBe('hidden');
            expect(treasureTracker._dialogWatch).toBeNull();
            expect(vi.getTimerCount()).toBe(0);
        });

        test('a popup replaced by a direct swap is not placed by the old watch, which stops', async () => {
            treasureTracker._placeBesideDialog(0);
            const replacement = fakePopup();
            treasureTracker.popup = replacement;

            addDialog();
            await flush();

            expect(replacement.style.visibility).toBe('hidden');
            expect(treasureTracker._dialogWatch).toBeNull();
        });

        test('the corner fallback ends the watch', () => {
            treasureTracker._placeBesideDialog(0);

            vi.advanceTimersByTime(60 * 20);

            expect(treasureTracker.popup.style.visibility).toBe('');
            expect(treasureTracker._dialogWatch).toBeNull();
        });
    });

    test('stays hidden while the dialog is still rendering, then shows in the corner when it never comes', () => {
        vi.useFakeTimers();
        treasureTracker.popup = fakePopup();

        treasureTracker._placeBesideDialog(0);
        expect(treasureTracker.popup.style.visibility).toBe('hidden');
        vi.advanceTimersByTime(60 * 5);
        expect(treasureTracker.popup.style.visibility).toBe('hidden');

        vi.advanceTimersByTime(60 * 20);
        expect(treasureTracker.popup.style.visibility).toBe('');
        expect(treasureTracker.popup.style.left).toBeUndefined();
    });
});

describe('_untradableValue at token value', () => {
    afterEach(() => {
        dm.shop = {};
        dm.labyrinthShop = {};
        tokenValue.of = () => 0;
        treasureTracker.settings.capeValue = 'token';
    });

    test('a line paid for in two currencies is charged for both', () => {
        treasureTracker.settings.capeValue = 'token';
        dm.shop = {
            cape: {
                itemHrid: '/items/cape',
                costs: [
                    { itemHrid: '/items/chimerical_token', count: 10 },
                    { itemHrid: '/items/sinister_token', count: 4 },
                ],
            },
        };
        tokenValue.of = (hrid) => ({ '/items/chimerical_token': 1000, '/items/sinister_token': 2500 })[hrid] ?? null;

        // 10 x 1000 + 4 x 2500 = 20000. Reading only costs[0] gave 10000.
        expect(treasureTracker._untradableValue('/items/cape')).toBe(20_000);
    });

    test('a line whose first cost is coins prices the coins at 1, not at a token rate', () => {
        treasureTracker.settings.capeValue = 'token';
        dm.shop = {
            cape: {
                itemHrid: '/items/cape',
                costs: [
                    { itemHrid: '/items/coin', count: 5000 },
                    { itemHrid: '/items/chimerical_token', count: 3 },
                ],
            },
        };
        // If /items/coin ever reaches the token valuer it answers 1_000_000 a coin,
        // which is the plausible-looking wrong number this guards against.
        tokenValue.of = (hrid) => ({ '/items/coin': 1_000_000, '/items/chimerical_token': 1000 })[hrid] ?? null;

        expect(treasureTracker._untradableValue('/items/cape')).toBe(8000); // 5000 + 3 x 1000
    });

    test('a line that hands over several splits the cost between them', () => {
        treasureTracker.settings.capeValue = 'token';
        dm.shop = {
            bundle: {
                itemHrid: '/items/cape',
                outputCount: 2,
                costs: [{ itemHrid: '/items/chimerical_token', count: 10 }],
            },
        };
        tokenValue.of = (hrid) => (hrid === '/items/chimerical_token' ? 1000 : null);

        expect(treasureTracker._untradableValue('/items/cape')).toBe(5000);
    });

    test('an unpriceable currency leaves the reward unvalued rather than cheap', () => {
        treasureTracker.settings.capeValue = 'token';
        dm.shop = {
            cape: {
                itemHrid: '/items/cape',
                costs: [
                    { itemHrid: '/items/chimerical_token', count: 10 },
                    { itemHrid: '/items/mystery_currency', count: 1 },
                ],
            },
        };
        tokenValue.of = (hrid) => (hrid === '/items/chimerical_token' ? 1000 : null);

        // market-data is mocked to price everything at 1, so the fallback answers 1
        expect(treasureTracker._untradableValue('/items/cape')).toBe(10_001);
    });
});

describe('what an untradable item is worth, by kind and by mode', () => {
    const MIRROR = 9_440_000;
    const items = {
        cape: { name: 'Cape', equipmentDetail: { type: '/equipment_types/back' } },
        scroll: { name: 'Scroll Of X', categoryHrid: '/item_categories/scroll' },
        token: { name: 'Chimerical Token', categoryHrid: '/item_categories/currency' },
        nested: { name: 'Small Treasure Chest', categoryHrid: '/item_categories/loot' },
        tradable: { name: 'Tradable' },
    };
    let saved;

    beforeEach(() => {
        saved = { items: dm.items, shop: dm.shop, labyrinthShop: dm.labyrinthShop };
        dm.items = Object.fromEntries(Object.entries(items).map(([k, v]) => [`/items/${k}`, v]));
        // The shop sells the cape, the nested chest and the scroll
        dm.shop = {
            cape: { itemHrid: '/items/cape', costs: [{ itemHrid: '/items/chimerical_token', count: 10 }] },
            scroll: { itemHrid: '/items/scroll', costs: [{ itemHrid: '/items/chimerical_token', count: 3 }] },
            nested: { itemHrid: '/items/nested', costs: [{ itemHrid: '/items/chimerical_token', count: 2 }] },
        };
        tokenValue.of = (hrid) => (hrid === '/items/chimerical_token' ? 1000 : null);
        for (const hrid of ['cape', 'scroll', 'token', 'nested']) prices[`/items/${hrid}`] = 0;
        prices['/items/mirror_of_protection'] = MIRROR;
        prices['/items/tradable'] = 777;
    });

    afterEach(() => {
        Object.assign(dm, saved);
        tokenValue.of = () => 0;
        for (const key of Object.keys(prices)) delete prices[key];
        treasureTracker.settings.capeValue = 'token';
        treasureTracker.settings.scrollValue = 'token';
    });

    const priceOf = (name, capeValue, scrollValue) => {
        treasureTracker.settings.capeValue = capeValue;
        treasureTracker.settings.scrollValue = scrollValue;
        return treasureTracker._priceOf()(`/items/${name}`);
    };

    test.each(['token', 'zero'])('a tradable item keeps its market price (cape %s)', (cape) => {
        expect(priceOf('tradable', cape, 'zero')).toBe(777);
    });

    test.each(['token', 'zero'])('equipment follows the cape button; scrolls setting %s changes nothing', (scroll) => {
        expect(priceOf('cape', 'token', scroll)).toBe(10_000);
        expect(priceOf('cape', 'mirror', scroll)).toBe(MIRROR);
        expect(priceOf('cape', 'zero', scroll)).toBeNull();
    });

    test('a scroll follows its own button and never the mirror', () => {
        for (const cape of ['token', 'mirror', 'zero']) {
            const value = priceOf('scroll', cape, 'token');
            expect(value).not.toBe(MIRROR);
            expect(value).toBe(3000);
            expect(priceOf('scroll', cape, 'zero')).toBeNull();
        }
    });

    test('a scroll with no saved scrollValue reads as token value', () => {
        treasureTracker.settings.capeValue = 'mirror';
        delete treasureTracker.settings.scrollValue;
        expect(treasureTracker._untradableValue('/items/scroll')).toBe(3000);
    });

    test('a seal is what decomposing it returns, not the tokens the shop charges', () => {
        const SEAL = '/items/seal_of_damage';
        dm.items = {
            ...dm.items,
            '/items/lodestone': { isTradable: true },
            [SEAL]: { alchemyDetail: { decomposeItems: [{ itemHrid: '/items/labyrinth_token', count: 5 }] } },
        };
        dm.labyrinthShop = {
            lodestone: { itemHrid: '/items/lodestone', cost: { count: 10 } },
            seal: { itemHrid: SEAL, cost: { count: 30 } },
        };
        prices['/items/lodestone'] = 1000;

        // 100 a token, 96 after tax; 5 of them at 60%, less the 50-coin fee
        expect(treasureTracker._untradableValue(SEAL)).toBeCloseTo(5 * 96 * 0.6 - 50);
    });

    test('a token is never the mirror, in any cape mode', () => {
        for (const cape of ['token', 'mirror', 'zero']) {
            expect(priceOf('token', cape, 'token')).toBeNull();
        }
    });

    test('a nested chest takes the shop value in every cape mode, never the mirror', () => {
        for (const cape of ['token', 'mirror', 'zero']) {
            expect(priceOf('nested', cape, 'zero')).toBe(2000);
        }
    });
});

describe('the expanded chest names its columns', () => {
    const CHEST = '/items/chimerical_chest';

    beforeEach(() => {
        treasureTracker.tally = { [CHEST]: { opened: 2, loot: { '/items/coin': 20 }, last: { '/items/coin': 10 } } };
        dm.dropTables = { [CHEST]: [{ itemHrid: '/items/coin', dropRate: 1, minCount: 10, maxCount: 10 }] };
    });

    afterEach(() => {
        treasureTracker.tally = {};
        dm.dropTables = {};
    });

    test('a label row sits on the same grids as the item rows, with hovers on the headings', () => {
        const el = treasureTracker._itemBreakdown({ chestHrid: CHEST });
        const labels = el.querySelector('[data-role="column-labels"]');
        expect(labels).not.toBeNull();
        expect(labels.textContent).toContain('Qty');
        expect(labels.textContent).toContain('vs exp.');
        expect(labels.textContent).toContain('Value');

        const itemRow = el.lastElementChild;
        expect(labels.children.length).toBe(itemRow.children.length);
        for (let i = 0; i < 3; i++) {
            expect(labels.children[i].style.gridTemplateColumns).toBe(itemRow.children[i].style.gridTemplateColumns);
        }

        const headings = [...el.firstElementChild.children];
        expect(headings.every((h) => h.title.length > 20)).toBe(true);
    });
});

describe('which chests are expanded is remembered', () => {
    const CHEST = '/items/chimerical_chest';
    const row = { chestHrid: CHEST, opened: 3, perChestValue: 10, ratio: 1 };

    afterEach(() => {
        storageMock.reset();
        config.getSetting.mockImplementation(() => false);
    });

    test('expanding a row saves it, so a reopened panel remembers what you were looking at', () => {
        treasureTracker.settings = {
            capeValue: 'token',
            valueCowbells: true,
            hiddenChests: [],
            popupPinned: false,
            sortMode: 'luck',
            expandedChests: [],
        };
        treasureTracker.expanded = new Set();

        const header = treasureTracker._chestRow(row).firstElementChild;
        header.click();

        expect(treasureTracker.expanded.has(CHEST)).toBe(true);
        expect(treasureTracker.settings.expandedChests).toEqual([CHEST]);

        // Collapsing again drops it from both
        header.click();
        expect(treasureTracker.expanded.has(CHEST)).toBe(false);
        expect(treasureTracker.settings.expandedChests).toEqual([]);
    });

    test('initialize() seeds `expanded` from the stored settings', async () => {
        config.getSetting.mockImplementation(() => true);
        storageMock.storeFor('settings').set('treasureSettings_char-1', { expandedChests: [CHEST] });
        treasureTracker.isInitialized = false;

        await treasureTracker.initialize();

        expect(treasureTracker.expanded.has(CHEST)).toBe(true);
        treasureTracker.disable();
    });
});

describe('a sync pull landing under the running tracker', () => {
    const CHEST = '/items/chimerical_chest';
    const KEY = 'treasureTally_char-1';

    afterEach(() => {
        treasureTracker.disable();
        storageMock.reset();
        config.getSetting.mockImplementation(() => false);
        dm.characterId = 'char-1';
        socketMock.handlers.clear();
        treasureTracker.tally = {};
        treasureTracker.isInitialized = false;
    });

    test('the tally takes in the pulled counts, keeps its own, and an open panel redraws', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        storageMock.storeFor('settings').set(KEY, { [CHEST]: { opened: 3, loot: {} } });
        await treasureTracker.initialize();
        treasureTracker._onLootOpened({ openedItem: { itemHrid: '/items/other_chest', count: 2 } }, null);
        treasureTracker.toggle();

        storageMock.storeFor('settings').set(KEY, { [CHEST]: { opened: 9, loot: {} } });
        announceSyncPullApplied({ settings: [KEY] });
        await vi.waitFor(() => expect(treasureTracker.tally[CHEST].opened).toBe(9));

        expect(treasureTracker.tally['/items/other_chest'].opened).toBe(2);
        expect(treasureTracker.ledger.get()[CHEST].opened).toBe(9);
        treasureTracker.toggle();
    });

    test('a chest opened while the pull is being read is not lost', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        await treasureTracker.initialize();
        storageMock.storeFor('settings').set(KEY, { [CHEST]: { opened: 9, loot: {} } });
        let release;
        storageMock.delays.set(
            KEY,
            new Promise((resolve) => {
                release = resolve;
            })
        );
        announceSyncPullApplied({ settings: [KEY] });
        await Promise.resolve();
        treasureTracker._onLootOpened({ openedItem: { itemHrid: '/items/other_chest', count: 1 } }, null);
        storageMock.delays.clear();
        release();
        await vi.waitFor(() => expect(treasureTracker.tally[CHEST]?.opened).toBe(9));
        expect(treasureTracker.tally['/items/other_chest'].opened).toBe(1);
    });

    test('a replace import landing while the pull is being read is not raised back to the old counts', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        storageMock.storeFor('settings').set(KEY, { [CHEST]: { opened: 9, loot: {} } });
        await treasureTracker.initialize();
        let release;
        storageMock.delays.set(
            KEY,
            new Promise((resolve) => {
                release = resolve;
            })
        );
        announceSyncPullApplied({ settings: [KEY] });
        await Promise.resolve();
        // What a "replace" import does: the ledger becomes exactly the file's
        treasureTracker.tally = { [CHEST]: { opened: 2, loot: {} } };
        treasureTracker._save({ replace: true });
        await treasureTracker.ledger.flushed();
        // The read was started before the replace landed, so it still finds the old counts
        storageMock.storeFor('settings').set(KEY, { [CHEST]: { opened: 9, loot: {} } });
        storageMock.delays.clear();
        release();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(treasureTracker.tally[CHEST].opened).toBe(2);
        expect(treasureTracker.ledger.get()[CHEST].opened).toBe(2);
    });

    test('a pull of another character, or with the tracker off, changes nothing', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        await treasureTracker.initialize();
        storageMock.storeFor('settings').set(KEY, { [CHEST]: { opened: 9, loot: {} } });
        announceSyncPullApplied({ settings: ['treasureTally_char-2'] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(treasureTracker.tally).toEqual({});

        treasureTracker.disable();
        announceSyncPullApplied({ settings: [KEY] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(treasureTracker.tally).toEqual({});
    });
});

describe('a character switch landing in the middle of something', () => {
    const CHEST = '/items/chimerical_chest';
    const tallyOf = (id) => storageMock.storeFor('settings').get(`treasureTally_${id}`);

    afterEach(() => {
        treasureTracker.disable();
        storageMock.reset();
        config.getSetting.mockImplementation(() => false);
        dm.characterId = 'char-1';
        choice.answer = null;
        socketMock.handlers.clear();
        treasureTracker.tally = {};
        treasureTracker.isInitialized = false;
    });

    test('“Delete everything” answered afterwards does not wipe the character who arrived', async () => {
        window.alert = vi.fn();
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        storageMock.storeFor('settings').set('treasureTally_char-1', { [CHEST]: { opened: 3, loot: {} } });
        storageMock.storeFor('settings').set('treasureTally_char-2', { [CHEST]: { opened: 12, loot: {} } });
        await treasureTracker.initialize();

        const wipe = [...treasureTracker._configSection().querySelectorAll('button')].find(
            (button) => button.textContent === 'Delete all history'
        );
        wipe.click();
        // The dialog is now open, and waiting on a human — an unbounded wait,
        // long enough for a character switch to happen behind it
        expect(choice.answer).toBeTypeOf('function');

        treasureTracker.disable();
        dm.characterId = 'char-2';
        await treasureTracker.initialize();

        choice.answer('delete');
        await treasureTracker.ledger.flushed();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await treasureTracker.ledger.flushed();

        // `replace: true` is a full overwrite, so the arriving character's whole
        // chest history went, with nothing left to recover it from
        expect(tallyOf('char-2')[CHEST].opened).toBe(12);
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('switched characters'));
    });

    // `disable()` bumps the generation for the tracker's own setting too, and
    // sending somebody who turned it off looking for a character switch that
    // never happened is its own bug.
    test('turning the tracker off behind the dialog is not reported as a character switch', async () => {
        window.alert = vi.fn();
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        storageMock.storeFor('settings').set('treasureTally_char-1', { [CHEST]: { opened: 3, loot: {} } });
        await treasureTracker.initialize();

        const wipe = [...treasureTracker._configSection().querySelectorAll('button')].find(
            (button) => button.textContent === 'Delete all history'
        );
        wipe.click();
        expect(choice.answer).toBeTypeOf('function');

        // Same character throughout; only the feature went down and came back
        treasureTracker.disable();
        await treasureTracker.initialize();

        choice.answer('delete');
        await treasureTracker.ledger.flushed();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(tallyOf('char-1')[CHEST].opened).toBe(3);
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('turned off and on again'));
    });

    test('an initialize parked in its loads neither leaks a handler nor adopts the departing settings', async () => {
        config.getSetting.mockImplementation((id) => id === 'treasureTracker');
        storageMock.storeFor('settings').set('treasureSettings_char-1', { hiddenChests: [CHEST] });
        storageMock.storeFor('settings').set('treasureSettings_char-2', { hiddenChests: [] });

        let release;
        storageMock.delays.set(
            'treasureTally_char-1',
            new Promise((resolve) => {
                release = resolve;
            })
        );

        const parked = treasureTracker.initialize();
        await Promise.resolve();

        // `disable()` unregisters nothing, because the parked initialize has not
        // reached its `webSocketHook.on` yet
        treasureTracker.disable();
        dm.characterId = 'char-2';
        await treasureTracker.initialize();

        release();
        await parked;

        // Two live handlers means every chest opening recorded twice, and only
        // the newer one can ever be removed
        expect(socketMock.for('loot_opened')).toHaveLength(1);
        // And the departing character's per-character settings, which the next
        // toggle would write under the arriving character's key
        expect(treasureTracker.settings.hiddenChests).toEqual([]);
    });
});

// The real overlay registry, so the Treasure tile can be asked for its version
const { registeredRows } = await import('../../utils/overlay-rows.js');

/**
 * The Treasure tile's `version()`.
 *
 * `_summary()` prices every item of every chest's drop table against what
 * actually dropped, and the overlay asked it to do that once a second — for a
 * verdict that only moves when a chest is opened, a price lands, or the settings
 * that value an unpriceable reward change.
 */
describe('tokens and nested containers found inside a chest', () => {
    const TOKEN = '/items/chimerical_token';
    const LAB = '/items/labyrinth_token';
    const TASK = '/items/task_token';
    const CHEST = '/items/small_treasure_chest';
    const GIFT = '/items/purples_gift';
    let saved;
    /** A calculator answer in the real shape: untaxed subtotal plus how many drops had no price */
    const gross =
        (value, missingCount = 0) =>
        (hrid) => ({ expectedValue: value(hrid), missingCount });

    beforeEach(() => {
        saved = { items: dm.items, shop: dm.shop, labyrinthShop: dm.labyrinthShop, dropTables: dm.dropTables };
        dm.items = {
            [TOKEN]: { name: 'Chimerical Token', categoryHrid: '/item_categories/currency' },
            [LAB]: { name: 'Labyrinth Token', categoryHrid: '/item_categories/currency' },
            [TASK]: { name: 'Task Token', categoryHrid: '/item_categories/currency' },
            [CHEST]: { name: 'Small Treasure Chest', categoryHrid: '/item_categories/loot', isOpenable: true },
            [GIFT]: { name: "Purple's Gift", categoryHrid: '/item_categories/loot', isOpenable: true },
            '/items/tradable': { name: 'Tradable' },
            '/items/cape': { name: 'Cape', equipmentDetail: { type: '/equipment_types/back' } },
        };
        dm.dropTables = {
            [CHEST]: [{ itemHrid: '/items/coin', dropRate: 1, minCount: 1, maxCount: 1 }],
            [GIFT]: [{ itemHrid: '/items/coin', dropRate: 1, minCount: 1, maxCount: 1 }],
        };
        dm.shop = { cape: { itemHrid: '/items/cape', costs: [{ itemHrid: TOKEN, count: 10 }] } };
        dm.labyrinthShop = { a: { itemHrid: '/items/lab_reward', cost: { count: 5 }, outputCount: 1 } };
        tokenValue.of = (hrid) => (hrid === TOKEN ? 1000 : null);
        prices['/items/lab_reward'] = 5000;
        prices['/items/tradable'] = 777;
        for (const hrid of [TOKEN, LAB, TASK, CHEST, GIFT, '/items/cape']) prices[hrid] = 0;
        bridge.ev = { isInitialized: true, calculateContainerValue: gross((hrid) => (hrid === CHEST ? 4200 : 0)) };
        bridge.taskBest = { perToken: 650 };
        treasureTracker.settings.capeValue = 'token';
        treasureTracker.settings.scrollValue = 'token';
    });

    afterEach(() => {
        Object.assign(dm, saved);
        tokenValue.of = () => 0;
        for (const key of Object.keys(prices)) delete prices[key];
        bridge.ev = null;
        bridge.taskBest = null;
    });

    const priceOf = (hrid, cape = 'token') => {
        treasureTracker.settings.capeValue = cape;
        return treasureTracker._priceOf()(hrid);
    };

    test.each(['token', 'mirror', 'zero'])('a dungeon token is valued by its shop in cape mode %s', (cape) => {
        expect(priceOf(TOKEN, cape)).toBe(1000);
    });

    test('a dungeon token whose valuer has no prices stays unpriced, never 0', () => {
        tokenValue.of = () => null;
        expect(priceOf(TOKEN)).toBeNull();
        tokenValue.of = () => 0;
        expect(priceOf(TOKEN)).toBeNull();
    });

    test('a labyrinth token is the best labyrinth shop line per token', () => {
        expect(priceOf(LAB)).toBe(1000); // 5000 / 5
    });

    test('a labyrinth token with no shop data or no priced line stays unpriced', () => {
        dm.labyrinthShop = undefined;
        expect(priceOf(LAB)).toBeNull();
        dm.labyrinthShop = { a: { itemHrid: '/items/lab_reward', cost: { count: 5 } } };
        prices['/items/lab_reward'] = 0;
        expect(priceOf(LAB)).toBeNull();
    });

    test('a task token is the task shop best per-token value, and unpriced until the calculator is ready', () => {
        expect(priceOf(TASK)).toBe(650);
        bridge.ev = { ...bridge.ev, isInitialized: false };
        expect(priceOf(TASK)).toBeNull();
        bridge.ev = null;
        expect(priceOf(TASK)).toBeNull();
        bridge.ev = { isInitialized: true };
        bridge.taskBest = null;
        expect(priceOf(TASK)).toBeNull();
    });

    test.each(['token', 'mirror', 'zero'])('a nested chest is its expected contents in cape mode %s', (cape) => {
        expect(priceOf(CHEST, cape)).toBe(4200);
    });

    test('a nested chest is unpriced, never 0, when the calculator is not ready or has nothing', () => {
        bridge.ev = { isInitialized: false, calculateContainerValue: gross(() => 4200) };
        expect(priceOf(CHEST)).toBeNull();
        bridge.ev = null;
        expect(priceOf(CHEST)).toBeNull();
        bridge.ev = { isInitialized: true, calculateContainerValue: gross(() => null) };
        expect(priceOf(CHEST)).toBeNull();
        bridge.ev = { isInitialized: true, calculateContainerValue: gross(() => 0) };
        expect(priceOf(GIFT)).toBeNull();
    });

    test('a container with an unpriced drop is unpriced, not a lower bound shown as a price', () => {
        bridge.ev = { isInitialized: true, calculateContainerValue: gross(() => 4200, 1) };
        expect(priceOf(CHEST)).toBeNull();
    });

    test('a task token whose best line has unpriced drops is unpriced', () => {
        bridge.taskBest = { perToken: 650, partialDrops: 2 };
        expect(priceOf(TASK)).toBeNull();
    });

    test('with the calculator not started, Treasure asks the shared copy to start once and redraws', async () => {
        let ready;
        const initialize = vi.fn(
            () =>
                new Promise((resolve) => {
                    ready = () => {
                        bridge.ev.isInitialized = true;
                        resolve(true);
                    };
                })
        );
        bridge.ev = { isInitialized: false, initialize, calculateContainerValue: gross(() => 4200) };
        treasureTracker.isInitialized = true;
        expect(priceOf(CHEST)).toBeNull();
        expect(priceOf(GIFT)).toBeNull();
        expect(initialize).toHaveBeenCalledTimes(1);
        ready();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(priceOf(CHEST)).toBe(4200);
        treasureTracker.isInitialized = false;
    });

    test("Purple's Gift is valued like any other container", () => {
        bridge.ev = { isInitialized: true, calculateContainerValue: gross((hrid) => (hrid === GIFT ? 123 : 0)) };
        expect(priceOf(GIFT)).toBe(123);
    });

    test('a tradable item, equipment and the Mirror mode are unchanged', () => {
        expect(priceOf('/items/tradable')).toBe(777);
        expect(priceOf('/items/cape', 'token')).toBe(10_000);
        prices['/items/mirror_of_protection'] = 9_000_000;
        expect(priceOf('/items/cape', 'mirror')).toBe(9_000_000);
        expect(priceOf('/items/cape', 'zero')).toBeNull();
    });
});

describe('the Treasure tile summarises its own inputs', () => {
    const version = () =>
        registeredRows()
            .find((row) => row.key === 'treasure')
            .version();

    beforeEach(() => {
        treasureTracker.isInitialized = true;
        treasureTracker.tally = {};
        treasureTracker.settings = { ...treasureTracker.settings, capeValue: 'zero', valueCowbells: false };
    });

    afterEach(() => {
        treasureTracker.isInitialized = false;
        treasureTracker.tally = {};
    });

    test('a tracker that has not started is one settled version', () => {
        treasureTracker.isInitialized = false;
        expect(version()).toBe('blank');
        expect(version()).toBe(version());
    });

    test('it holds still while the ledger and the settings do', () => {
        treasureTracker.tally = { '/items/chimerical_chest': { opened: 3, loot: { '/items/coin': 90 } } };
        expect(version()).toBe(version());
    });

    test('a chest opened moves it', () => {
        treasureTracker.tally = { '/items/chimerical_chest': { opened: 3, loot: { '/items/coin': 90 } } };
        const before = version();

        treasureTracker.tally = { '/items/chimerical_chest': { opened: 4, loot: { '/items/coin': 120 } } };
        expect(version()).not.toBe(before);
    });

    test('a different haul under the same count moves it too', () => {
        // An import in replace mode can land exactly that, and the verdict is a
        // comparison of the haul against the drop table
        treasureTracker.tally = { '/items/chimerical_chest': { opened: 3, loot: { '/items/coin': 90 } } };
        const before = version();

        treasureTracker.tally = { '/items/chimerical_chest': { opened: 3, loot: { '/items/coin': 900 } } };
        expect(version()).not.toBe(before);
    });

    test('the expected-value calculator coming ready moves it', () => {
        treasureTracker.tally = { '/items/chimerical_chest': { opened: 3, loot: { '/items/coin': 90 } } };
        const before = version();

        bridge.ev = { isInitialized: true };
        expect(version()).not.toBe(before);
        bridge.ev = null;
    });

    test('so does the calculator publishing a recompute while it stays ready', () => {
        treasureTracker.tally = { '/items/chimerical_chest': { opened: 3, loot: { '/items/coin': 90 } } };
        bridge.ev = { isInitialized: true };
        const before = version();

        // One of its own settings changed and it recomputed between overlay ticks
        for (const handler of dm.handlers.expected_value_initialized || []) handler({ timestamp: 1 });
        expect(version()).not.toBe(before);
        bridge.ev = null;
    });

    test('and so does changing what an unpriceable reward is worth', () => {
        treasureTracker.tally = { '/items/chimerical_chest': { opened: 3, loot: { '/items/coin': 90 } } };
        const before = version();

        treasureTracker.settings = { ...treasureTracker.settings, capeValue: 'mirror' };
        expect(version()).not.toBe(before);
    });
});

describe('a cowbell is worth a bag less the bag tax', () => {
    // The market-data mock prices every item, the bag included, at 1
    beforeEach(() => {
        treasureTracker.settings = { ...treasureTracker.settings, valueCowbells: true };
    });

    afterEach(() => {
        dm.gameMode = 'standard';
    });

    test('a market character pays the 18% bag tax', () => {
        prices['/items/bag_of_10_cowbells'] = 1000;
        try {
            expect(treasureTracker._cowbellValue()).toBeCloseTo(82, 10);
        } finally {
            delete prices['/items/bag_of_10_cowbells'];
        }
    });

    test('the bag tax is floored per bag, as the game pays it (a 1-coin bag nets nothing)', () => {
        expect(treasureTracker._cowbellValue()).toBe(0);
        prices['/items/bag_of_10_cowbells'] = 1001;
        try {
            // 1001 * 0.82 = 820.82, paid as 820
            expect(treasureTracker._cowbellValue()).toBeCloseTo(82, 10);
        } finally {
            delete prices['/items/bag_of_10_cowbells'];
        }
    });

    test('an Iron Cow character, with no market to pay it on, does not', () => {
        // The expected-value calculator's cowbell value already drops the tax here;
        // the two views must not price the same cowbell differently
        dm.gameMode = 'ironcow';
        expect(treasureTracker._cowbellValue()).toBeCloseTo(0.1, 10);
    });
});

describe('placeBesideDialog never covers the game loot dialog', () => {
    const popup = { width: 300, height: 240 };

    test('desktop: to the right of the dialog, top-aligned', () => {
        const place = placeBesideDialog({ left: 600, right: 900, top: 200, bottom: 500 }, popup, {
            width: 1600,
            height: 900,
        });
        expect(place).toEqual({ left: 912, top: 200 });
    });

    test('desktop with no room on the right: to the left', () => {
        const place = placeBesideDialog({ left: 1000, right: 1500, top: 200, bottom: 500 }, popup, {
            width: 1600,
            height: 900,
        });
        expect(place).toEqual({ left: 688, top: 200 });
    });

    test('a phone (no room either side) with room above: above the dialog, clear of it', () => {
        // The reported case: a 412px screen, the dialog in the middle with its Close at the bottom
        const dialog = { left: 20, right: 392, top: 350, bottom: 575 };
        const place = placeBesideDialog(dialog, popup, { width: 412, height: 850 });
        expect(place.top + popup.height).toBeLessThanOrEqual(dialog.top);
        expect(place.left).toBeGreaterThanOrEqual(8);
        expect(place.left + popup.width).toBeLessThanOrEqual(412 - 8);
        expect(place.height).toBeUndefined();
    });

    test('a phone with the dialog high up: below it', () => {
        const dialog = { left: 20, right: 392, top: 60, bottom: 300 };
        const place = placeBesideDialog(dialog, popup, { width: 412, height: 850 });
        expect(place.top).toBeGreaterThanOrEqual(dialog.bottom);
        expect(place.height).toBeUndefined();
    });

    test('a phone where neither gap fits it whole: the larger gap, with a height that keeps it clear', () => {
        const dialog = { left: 20, right: 392, top: 200, bottom: 600 };
        const place = placeBesideDialog(dialog, popup, { width: 412, height: 750 });
        // above: 200 - 12 - 8 = 180; below: 750 - 600 - 12 - 8 = 130
        expect(place).toEqual({ left: 20, top: 8, height: 180 });
        expect(place.top + place.height).toBeLessThanOrEqual(dialog.top);
    });

    describe('a dialog that fills the phone screen', () => {
        const viewport = { width: 412, height: 850 };

        test('a very short screen: the written height never exceeds what the screen can show', () => {
            const short = { width: 412, height: 100 };
            const place = placeBesideDialog({ left: 4, right: 408, top: 10, bottom: 95 }, popup, short);
            expect(place).toEqual({ left: 8, top: 8, height: 84 });
            expect(place.top + place.height).toBeLessThanOrEqual(short.height - 8);
        });

        test('no gap at all: pinned to the top at the minimum height, never a height of 0', () => {
            // above: 20 - 12 - 8 = 0; below: 850 - 830 - 12 - 8 = 0
            const place = placeBesideDialog({ left: 4, right: 408, top: 20, bottom: 830 }, popup, viewport);
            expect(place).toEqual({ left: 8, top: 8, height: 120 });
        });

        test('a dialog taller than the window (negative gaps) is treated the same way', () => {
            const place = placeBesideDialog({ left: 0, right: 412, top: -40, bottom: 900 }, popup, viewport);
            expect(place).toEqual({ left: 8, top: 8, height: 120 });
        });

        test('a gap of a few pixels is under the floor, so it overlaps rather than becoming a sliver', () => {
            // above: 40 - 12 - 8 = 20; below: 850 - 800 - 12 - 8 = 30
            const place = placeBesideDialog({ left: 20, right: 392, top: 40, bottom: 800 }, popup, viewport);
            expect(place.height).toBe(120);
            expect(place.top).toBe(8);
        });

        test('a gap exactly at the floor is still a gap: the popup sits in it and scrolls', () => {
            // above: 140 - 12 - 8 = 120
            const place = placeBesideDialog({ left: 20, right: 392, top: 140, bottom: 840 }, popup, viewport);
            expect(place).toEqual({ left: 20, top: 8, height: 120 });
        });

        test('a gap that reaches the floor on the lower side is used even when the upper one is tiny', () => {
            // above: 20; below: 850 - 560 - 20 = 270 but the popup (400 tall) does not fit whole
            const place = placeBesideDialog(
                { left: 20, right: 392, top: 40, bottom: 560 },
                { width: 300, height: 400 },
                viewport
            );
            expect(place).toEqual({ left: 20, top: 572, height: 270 });
        });

        test('a popup already shorter than the floor keeps its own height when it has to overlap', () => {
            const place = placeBesideDialog(
                { left: 4, right: 408, top: 20, bottom: 830 },
                { width: 300, height: 90 },
                viewport
            );
            expect(place.height).toBe(90);
        });

        test('the popup is given a real height on the page, not left at its natural size over the dialog', () => {
            const dialog = document.createElement('div');
            dialog.className = 'Modal_modal__1';
            dialog.getBoundingClientRect = () => ({
                left: 4,
                right: 408,
                top: 20,
                bottom: 830,
                width: 404,
                height: 810,
            });
            document.body.appendChild(dialog);
            const popup = {
                style: { visibility: 'hidden' },
                getBoundingClientRect: () => ({ width: 260, height: 300 }),
            };
            treasureTracker.popup = popup;
            const { innerWidth, innerHeight } = window;
            window.innerWidth = 412;
            window.innerHeight = 850;
            try {
                treasureTracker._placeBesideDialog(0);
            } finally {
                window.innerWidth = innerWidth;
                window.innerHeight = innerHeight;
                treasureTracker.popup = null;
                document.body.innerHTML = '';
            }
            expect(popup.style.height).toBe('120px');
            expect(popup.style.top).toBe('8px');
            expect(popup.style.visibility).toBe('');
        });
    });
});

describe('the popup’s headings sort its rows', () => {
    const item = (itemHrid, extra) => ({
        itemHrid,
        actualCount: 3,
        actualValue: 300,
        expectedCount: 2.5,
        expectedValue: 250,
        unpriced: false,
        ...extra,
    });
    // Drop-table order: a, b, c (unpriced), d
    const items = [
        item('/items/a', { actualCount: 5, actualValue: 100, expectedCount: 9, expectedValue: 900 }),
        item('/items/b', { actualCount: 2, actualValue: 900, expectedCount: 1, expectedValue: 90 }),
        item('/items/c', { actualCount: 7, actualValue: 0, expectedCount: 3, expectedValue: 0, unpriced: true }),
        item('/items/d', { actualCount: 1, actualValue: 500, expectedCount: 4, expectedValue: 500 }),
    ];
    const build = () =>
        treasureTracker._buildPopup(
            '/items/known',
            { opened: 1, ratio: 1.1, actualValue: 1500, items },
            { opened: 3, ratio: 1, actualValue: 900 }
        );
    const rowsText = (popup) =>
        [...popup.querySelectorAll('[data-role="opening-row"]')].map((row) => row.children[1].textContent);
    const heading = (popup, key) => popup.querySelector(`[data-sort-key="${key}"]`);

    beforeEach(() => {
        treasureTracker.settings = { ...treasureTracker.settings, popupSort: null, sortMode: 'luck' };
    });
    afterEach(() => {
        treasureTracker._removePopup();
        treasureTracker.settings = { ...treasureTracker.settings, popupSort: null };
    });

    test('Value sorts largest first, then smallest first, then back to the drop-table order', () => {
        const popup = build();
        expect(rowsText(popup)).toEqual(['5', '2', '7', '1']);

        heading(popup, 'value').click();
        expect(rowsText(popup)).toEqual(['2', '1', '5', '7']);
        expect(heading(popup, 'value').textContent).toBe('▾ Value');

        heading(popup, 'value').click();
        expect(rowsText(popup)).toEqual(['5', '1', '2', '7']);
        expect(heading(popup, 'value').textContent).toBe('▴ Value');

        heading(popup, 'value').click();
        expect(rowsText(popup)).toEqual(['5', '2', '7', '1']);
        expect(heading(popup, 'value').textContent).toBe('Value');
        expect(treasureTracker.settings.popupSort).toBeNull();
    });

    test('an unpriced item is last in both directions, not a zero', () => {
        const popup = build();
        heading(popup, 'value').click();
        expect(rowsText(popup).at(-1)).toBe('7');
        heading(popup, 'value').click();
        expect(rowsText(popup).at(-1)).toBe('7');
        heading(popup, 'expVal').click();
        expect(rowsText(popup).at(-1)).toBe('7');
    });

    test('Qty sorts by what dropped, and a new heading starts largest first', () => {
        const popup = build();
        heading(popup, 'value').click();
        heading(popup, 'qty').click();
        expect(rowsText(popup)).toEqual(['7', '5', '2', '1']);
        expect(heading(popup, 'value').textContent).toBe('Value');
        expect(heading(popup, 'qty').getAttribute('aria-sort')).toBe('descending');
    });

    test('vs exp. sorts by actual over expected', () => {
        const popup = build();
        heading(popup, 'vs').click();
        // b 10x, d 1x, a 0.11x, c (unpriced: 7 / 3) 2.33x -> b, c, d, a
        expect(rowsText(popup)).toEqual(['2', '7', '1', '5']);
    });

    test('only the rows are redrawn: the popup and its heading band stay the same nodes', () => {
        const popup = build();
        const band = popup.querySelector('[data-role="opening-labels"]');
        const total = band.parentElement.lastElementChild;
        heading(popup, 'value').click();
        expect(popup.querySelector('[data-role="opening-labels"]')).toBe(band);
        expect(band.parentElement.lastElementChild).toBe(total);
        expect(popup.querySelectorAll('[data-role="opening-row"]').length).toBe(4);
    });

    test('the choice is remembered by the next popup, and kept apart from the full panel’s sort', () => {
        let popup = build();
        heading(popup, 'value').click();
        treasureTracker._removePopup();

        popup = build();
        expect(rowsText(popup)).toEqual(['2', '1', '5', '7']);
        expect(heading(popup, 'value').textContent).toBe('▾ Value');
        expect(treasureTracker.settings.sortMode).toBe('luck');
    });

    test('a stored sort naming a column that is gone reads as the drop-table order', () => {
        treasureTracker.settings = { ...treasureTracker.settings, popupSort: { key: 'toString', dir: 'asc' } };
        const popup = build();
        expect(rowsText(popup)).toEqual(['5', '2', '7', '1']);
    });

    test('headings are buttons you can reach by keyboard, and the band’s tooltip mentions sorting', () => {
        const popup = build();
        const value = heading(popup, 'value');
        expect(value.getAttribute('role')).toBe('button');
        expect(value.style.cursor).toBe('pointer');
        value.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(rowsText(popup)).toEqual(['2', '1', '5', '7']);
        expect(popup.querySelector('[data-role="opening-labels"]').title).toMatch(/sort/i);
    });
});

describe('cowbellWorth, for the alchemy "Instead of" lines', () => {
    const reset = () => {
        treasureTracker.settingsLoadedFor = undefined;
        treasureTracker.cowbellPreference = null;
        treasureTracker.cowbellPreferenceLoading = undefined;
        bagQuote.price = 1000;
        bagQuote.source = 'book';
    };
    beforeEach(reset);
    afterEach(reset);

    test('with the tracker off, a saved "Cowbells at zero" is read on its own: null until it lands, then 0', async () => {
        const { writeScoped } = await import('../../utils/character-key.js');
        await writeScoped('treasureSettings', { valueCowbells: false }, 'settings');
        treasureTracker.settings.valueCowbells = true; // the defaults a tracker that never started holds
        expect(treasureTracker.cowbellWorth()).toBeNull();
        await vi.waitFor(() => expect(treasureTracker.cowbellWorth()).toBe(0));
    });

    test('with the tracker off and cowbells counted, a cowbell is the bag bid less bag tax, split ten ways', async () => {
        const { writeScoped } = await import('../../utils/character-key.js');
        const { COWBELL_BAG_TAX } = await import('../../utils/profit-constants.js');
        await writeScoped('treasureSettings', { valueCowbells: true }, 'settings');
        treasureTracker.cowbellWorth();
        await vi.waitFor(() =>
            expect(treasureTracker.cowbellWorth()).toBeCloseTo((1000 * (1 - COWBELL_BAG_TAX)) / 10, 6)
        );
    });

    test('a custom or estimated bag price is no sale: the worth is unknown', async () => {
        const { writeScoped } = await import('../../utils/character-key.js');
        await writeScoped('treasureSettings', { valueCowbells: true }, 'settings');
        treasureTracker.cowbellWorth();
        await vi.waitFor(() => expect(treasureTracker.cowbellWorth()).not.toBeNull());
        for (const source of ['custom', 'estimate']) {
            bagQuote.source = source;
            expect(treasureTracker.cowbellWorth()).toBeNull();
        }
    });

    test('turning the tracker off after "Cowbells at zero" keeps the saved zero, not the reset defaults', async () => {
        const { writeScoped } = await import('../../utils/character-key.js');
        await writeScoped('treasureSettings', { valueCowbells: false }, 'settings');
        treasureTracker.settingsLoadedFor = dm.characterId ?? null;
        treasureTracker.settings.valueCowbells = false;
        expect(treasureTracker.cowbellWorth()).toBe(0);
        treasureTracker.disable();
        // disable() puts the defaults (cowbells counted) back; the saved zero is read again on its own
        expect(treasureTracker.settings.valueCowbells).toBe(true);
        expect(treasureTracker.cowbellWorth()).toBeNull();
        await vi.waitFor(() => expect(treasureTracker.cowbellWorth()).toBe(0));
    });

    test('with no character known yet, nothing is read or cached; the saved choice is read once the id arrives', async () => {
        const { writeScoped } = await import('../../utils/character-key.js');
        await writeScoped('treasureSettings', { valueCowbells: false }, 'settings');
        const known = dm.characterId;
        dm.characterId = null;
        try {
            expect(treasureTracker.cowbellWorth()).toBeNull();
            await Promise.resolve();
            expect(treasureTracker.cowbellPreference).toBeNull();
            expect(treasureTracker.cowbellPreferenceLoading).toBeUndefined();
            // Still unknown, not the default of counted, however long it stays null
            expect(treasureTracker.cowbellWorth()).toBeNull();
        } finally {
            dm.characterId = known;
        }
        expect(treasureTracker.cowbellWorth()).toBeNull();
        await vi.waitFor(() => expect(treasureTracker.cowbellWorth()).toBe(0));
    });

    test("once the tracker has loaded this character's settings, its own toggle is followed", () => {
        treasureTracker.settingsLoadedFor = dm.characterId ?? null;
        treasureTracker.settings.valueCowbells = false;
        expect(treasureTracker.cowbellWorth()).toBe(0);
        treasureTracker.settings.valueCowbells = true;
        expect(treasureTracker.cowbellWorth()).toBeGreaterThan(0);
    });
});

describe('the folded header status line', () => {
    afterEach(() => {
        treasureTracker._lastTotals = null;
    });

    test('says nothing before a draw, then the opened count and the actual against expected value', () => {
        treasureTracker._lastTotals = null;
        expect(treasureTracker._minimizedSummary()).toBeNull();
        treasureTracker._lastTotals = { opened: 12, actualValue: 2_500_000, expectedValue: 2_000_000, ratio: 1.25 };
        const line = treasureTracker._minimizedSummary();
        expect(line).toContain('12 opened \u00b7 2.50M of 2.00M');
        expect(line).toContain(formatReturn(1.25).text);
        treasureTracker._lastTotals = { opened: 0, actualValue: 0, expectedValue: 0, ratio: null };
        expect(treasureTracker._minimizedSummary()).toContain('Nothing opened yet');
    });

    test('a draw with chest rows keeps its totals, an empty draw clears them', () => {
        treasureTracker.contentEl = document.createElement('div');
        treasureTracker._refreshToggles = () => {};
        treasureTracker._waitForChestData = () => {};
        treasureTracker._summary = () => ({ rows: [], totals: { opened: 3 } });
        treasureTracker._lastTotals = { opened: 9 };
        treasureTracker._render();
        expect(treasureTracker._lastTotals).toBeNull();
        delete treasureTracker._summary;
        delete treasureTracker._waitForChestData;
        delete treasureTracker._refreshToggles;
        treasureTracker.contentEl = null;
    });
});

describe('a drop added after most of the boxes were opened', () => {
    const BOX = '/items/purdoras_box_skilling';
    const COMPASS = '/items/explorers_compass';
    const SPLITS = 'toolasha_local_chestDropSplits_char-1';
    const settingsStore = () => storageMock.storeFor('settings');
    const rows = () => [
        { d: '2026-12-01', openings: {} },
        { d: '2026-12-24', openings: { [BOX]: { count: 675, gained: { [COMPASS]: 7 } } } },
    ];
    /** Stands in for the recorder */
    const recorder = (held) => ({
        load: async () => held,
        dayId: (t) => new Date(t).toISOString().slice(0, 10),
    });
    const compassOf = () => treasureTracker._summary().rows.find((r) => r.chestHrid === BOX);
    const item = (hrid = COMPASS) => compassOf().items.find((i) => i.itemHrid === hrid);

    beforeEach(() => {
        storageMock.reset();
        dm.characterId = 'char-1';
        dm.dropTables = {
            [BOX]: [
                { itemHrid: '/items/coin', dropRate: 1, minCount: 1, maxCount: 1 },
                { itemHrid: COMPASS, dropRate: 0.02, minCount: 1, maxCount: 1 },
            ],
        };
        treasureTracker.tally = { [BOX]: { opened: 6245, loot: { '/items/coin': 6245, [COMPASS]: 7 } } };
        treasureTracker.dropRecord = { chests: {}, changes: {} };
        treasureTracker._ledgerLoaded = true;
        treasureTracker.openingSource = recorder(rows());
    });

    afterEach(() => {
        treasureTracker.disable();
        treasureTracker.openingSource = null;
        treasureTracker.dropRecord = null;
        config.getSetting.mockImplementation(() => false);
        dm.dropTables = {};
        document.body.innerHTML = '';
    });

    test('the panel and the profit estimate judge it over the boxes opened since', async () => {
        await treasureTracker._makeSplits();

        const row = compassOf();
        expect(item().expectedCount).toBeCloseTo(13.5, 9);
        expect(treasureTracker.measuredReturn(BOX).ratio).toBe(row.ratio);
        expect(row.ratio).toBeCloseTo((6245 + 7) / (6245 + 13.5), 9);
    });

    test('before the split is read it is left out of both sides', () => {
        expect(compassOf().ratio).toBe(1);
    });

    test('the popup counts the box it is showing', async () => {
        await treasureTracker._makeSplits();
        config.getSetting.mockImplementation((id) => id === 'treasureTracker_popup');

        treasureTracker._onLootOpened({ openedItem: { itemHrid: BOX, count: 1 }, gainedItems: [] });

        const hover = treasureTracker.popup.querySelectorAll('[data-role="expected-total"]')[1].title;
        expect(hover).toContain('expected over the 676 opened since that day, not all 6,246');
    });

    test('day rows a sync pull brought let the split be made', async () => {
        const held = [];
        treasureTracker.openingSource = recorder(held);
        await treasureTracker._makeSplits();
        expect(item().changed.expected).toBeNull();

        held.push(...rows());
        treasureTracker.openingRecordPulled();

        await vi.waitFor(() => expect(item().changed.since).toBe(675));
    });

    test('a split record that cannot be read or written is left alone', async () => {
        settingsStore().set(SPLITS, { kept: true });
        storageMock.unavailable = true;
        await treasureTracker._makeSplits();
        expect(settingsStore().get(SPLITS)).toEqual({ kept: true });
    });

    test('a character switch during the read writes nothing', async () => {
        let resolve;
        treasureTracker.openingSource = { ...recorder([]), load: () => new Promise((done) => (resolve = done)) };
        const making = treasureTracker._makeSplits();
        dm.characterId = 'char-2';
        resolve(rows());
        await making;

        expect([...settingsStore().keys()]).toEqual([]);
        dm.characterId = 'char-1';
    });

    test('an import that adds counts its boxes as before the change', async () => {
        await treasureTracker._makeSplits();

        const owner = treasureTracker._owner();
        await treasureTracker._applyImport({ [BOX]: { opened: 100, loot: {} } }, 'append', owner);

        expect(item().expectedCount).toBeCloseTo(13.5, 9);
    });

    test('a changed table is noted and marked; a record that cannot be read is left alone', async () => {
        const stored = () => settingsStore().get('toolasha_local_chestDropRecord');
        const rerate = (rate) =>
            (dm.dropTables = { [BOX]: [{ itemHrid: '/items/coin', dropRate: rate, minCount: 1, maxCount: 1 }] });
        rerate(1);
        await treasureTracker._checkDropTables();
        expect(stored().changes).toEqual({});

        storageMock.unavailable = true;
        rerate(2);
        await treasureTracker._checkDropTables();
        expect(stored().chests[BOX]['/items/coin']).toBe(1);

        storageMock.unavailable = false;
        await treasureTracker._checkDropTables();
        expect(item('/items/coin').changed).toMatchObject({ since: 0, changes: [{ before: 1 }] });
    });
});
