/**
 * The panel's stored settings, and the seam through the middle of them.
 *
 * `mooketPanelPrefs` used to hold two unrelated things: where the panel sits,
 * which is one answer for the whole account, and what is pinned to it, which is
 * one answer per character. Saving on either character wrote both, so the iron
 * cow's short list was replaced by the market character's long one every time
 * either of them moved the panel. These tests are about the split holding.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const character = vi.hoisted(() => ({ id: 'market123', mode: 'standard' }));
const history = vi.hoisted(() => ({ rows: [], cooldownMs: 0, source: 'mooket2', fetchGate: null, fetchCalls: [] }));

const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    const read = (key, store, fallback) => {
        const map = storeFor(store);
        return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
    };
    return {
        storeFor,
        unavailable: false,
        reset: () => {
            stores.clear();
            storageMock.unavailable = false;
        },
        ready: Promise.resolve(true),
        get: async (key, store = 'settings', fallback = null) => read(key, store, fallback),
        getJSON: async (key, store = 'settings', fallback = null) => read(key, store, fallback),
        tryGet: async (key, store = 'settings') => {
            if (storageMock.unavailable) return null;
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null
                ? { found: true, value: structuredClone(map.get(key)) }
                : { found: false, value: null };
        },
        set: async (key, value, store = 'settings', _immediate = false, options = {}) => {
            if (storageMock.unavailable) return false;
            // What a folding write puts down comes from what is stored when it lands, as in storage.js
            const folded = options?.fold ? options.fold(storeFor(store).get(key), value) : undefined;
            storeFor(store).set(key, structuredClone(folded === undefined ? value : folded));
            return true;
        },
        setJSON: async (key, value, store = 'settings') => {
            storeFor(store).set(key, structuredClone(value));
            return true;
        },
        updateMany: async (store, keys, mutate) => {
            const map = storeFor(store);
            const values = {};
            for (const key of keys) values[key] = map.get(key);
            const entries = mutate({ ...values });
            const written = Object.keys(entries || {});
            for (const key of written) {
                map.set(key, entries[key]);
                values[key] = entries[key];
            }
            return { values, written };
        },
        delete: async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        },
        getAllKeys: async (store = 'settings') => Array.from(storeFor(store).keys()),
    };
});

// Adoption is consent-gated now; these suites test the data plumbing,
// so the decision is treated as already made for the main character.
vi.mock('../../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'market123',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

vi.mock('../../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => character.id,
        getCurrentCharacterGameMode: () => character.mode,
        getItemDetails: () => null,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../../core/config.js', () => ({ default: { getSetting: () => false, onSettingChange: () => {} } }));
vi.mock('../../../api/marketplace.js', () => ({ default: { on: () => {}, off: () => {}, marketData: {} } }));
// The real registry's API — the mock used to offer `cleanup()`, which the
// real one does not have, and that is how a `cleanupRegistry.cleanup()` call
// in disable() passed every test and threw in the game
vi.mock('../../../utils/cleanup-registry.js', () => ({
    createCleanupRegistry: () => ({
        registerCleanup: () => {},
        registerInterval: () => {},
        registerTimeout: () => {},
        registerListener: () => {},
        cleanupAll: () => {},
    }),
}));
vi.mock('../../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: () => {},
    insertTabInOrder: (container, tab) => container.appendChild(tab),
}));
vi.mock('../../../utils/mobile.js', () => ({ hasCoarsePointer: () => false }));
vi.mock('./market-price-store.js', () => ({
    default: { initialize: async () => {}, cleanup: () => {}, ingestSnapshot: () => {}, priceFor: () => null },
}));
vi.mock('./market-history-api.js', () => ({
    default: {
        connect: () => {},
        disconnect: () => {},
        fetchHistory: async (itemHrid) => {
            history.fetchCalls.push({ itemHrid, source: history.source });
            if (history.fetchGate) await history.fetchGate;
            return history.rows;
        },
        cooldownRemainingMs: () => history.cooldownMs,
        currentSource: () => ({ key: history.source, hasVolume: history.source === 'mooket2', avgLabel: 'Avg' }),
    },
}));

const {
    default: panel,
    gameModalIsOpen,
    splitLegacyWatchlist,
    ingestMarketSnapshot,
    observeMove,
} = await import('./index.js');
const { _resetAdoptionCache } = await import('../../../utils/character-key.js');

const settings = () => storageMock.storeFor('settings');
/** Some suites below stand a mock in for the save and leave it there */
const realSavePrefs = panel.savePrefs;
const PREFS_KEY = 'mooketPanelPrefs';
const watched = [
    { key: '/items/cheese:0', ask: 120, bid: 100, at: 500 },
    { key: '/items/milk:0', ask: 20, bid: 10, at: 500 },
];

beforeEach(() => {
    storageMock.reset();
    _resetAdoptionCache();
    character.id = 'market123';
    character.mode = 'standard';
    panel.prefs = { x: 20, y: 120, w: 520, h: 300, days: 7, open: false, locked: false, mode: 'iconPrice' };
    panel.watchlist = [];
    panel.watchlistOwner = null;
});

describe('the stored watchlist survives a read that cannot be made', () => {
    const KEY = 'mooketWatchlist_market123';
    const storedKeys = () => (settings().get(KEY) || []).map((entry) => entry.key);

    test('a load while storage is unreadable keeps the list in hand instead of blanking it', async () => {
        settings().set(KEY, watched);
        await panel.loadPrefs();
        expect(panel.watchlist).toHaveLength(2);

        storageMock.unavailable = true;
        await panel.loadPrefs();

        expect(panel.watchlist).toHaveLength(2);
        expect(storedKeys()).toHaveLength(2);
    });

    test('but another character’s list never stands in for this one’s', async () => {
        settings().set(KEY, watched);
        await panel.loadPrefs();

        character.id = 'iron456';
        storageMock.unavailable = true;
        await panel.loadPrefs();

        expect(panel.watchlist).toEqual([]);
    });

    test('a save while storage is unreadable is skipped, and lands once it is back', async () => {
        settings().set(KEY, watched);
        storageMock.unavailable = true;
        await panel.loadPrefs();
        panel.watchlist = [{ key: '/items/log:0' }];

        await panel.savePrefs();
        expect(storedKeys()).toEqual(['/items/cheese:0', '/items/milk:0']);

        storageMock.unavailable = false;
        await panel.savePrefs();
        // Never read back, so the stored items are kept alongside the new one
        expect(storedKeys()).toEqual(['/items/cheese:0', '/items/milk:0', '/items/log:0']);
    });

    test('once read back, a removal sticks', async () => {
        settings().set(KEY, watched);
        await panel.loadPrefs();
        panel.watchlist = panel.watchlist.filter((entry) => entry.key !== '/items/cheese:0');

        await panel.savePrefs();
        expect(storedKeys()).toEqual(['/items/milk:0']);
    });
});

describe('splitting the watchlist out of the panel prefs', () => {
    test('the watched items move to the character key and leave the prefs alone', async () => {
        settings().set(PREFS_KEY, { x: 40, days: 30, watchlist: watched });

        await panel.loadPrefs();

        expect(panel.watchlist.map((entry) => entry.key)).toEqual(['/items/cheese:0', '/items/milk:0']);
        expect(
            settings()
                .get('mooketWatchlist_market123')
                .map((entry) => entry.key)
        ).toEqual(['/items/cheese:0', '/items/milk:0']);
        // The panel's own geometry stays where it was, and stays global
        expect(settings().get(PREFS_KEY)).toEqual({ x: 40, days: 30 });
        expect(panel.prefs.x).toBe(40);
        expect(panel.prefs.days).toBe(30);
        expect(panel.prefs.watchlist).toBeUndefined();
    });

    test('an iron cow inherits the panel geometry but not the list', async () => {
        character.id = 'iron456';
        character.mode = 'ironcow';
        settings().set(PREFS_KEY, { x: 40, days: 30, watchlist: watched });

        await panel.loadPrefs();

        expect(panel.prefs.x).toBe(40);
        expect(panel.watchlist).toEqual([]);
        expect(settings().get('mooketWatchlist_iron456')).toBeUndefined();
        // Left for the character it belongs to to claim
        expect(
            settings()
                .get('mooketWatchlist')
                .map((entry) => entry.key)
        ).toEqual(['/items/cheese:0', '/items/milk:0']);
    });

    test('saving writes the two halves to their two keys', async () => {
        // As this character's page load does: a save goes to the list it was read from
        await panel.loadPrefs();
        panel.prefs.x = 99;
        panel.watchlist = watched;

        await panel.savePrefs();

        expect(settings().get(PREFS_KEY).x).toBe(99);
        expect(settings().get(PREFS_KEY).watchlist).toBeUndefined();
        expect(settings().get('mooketWatchlist_market123')).toHaveLength(2);
    });

    test('one character saving no longer overwrites the other list', async () => {
        settings().set('mooketWatchlist_market123', watched);
        settings().set('mooketWatchlist_iron456', [{ key: '/items/log:0' }]);

        character.id = 'iron456';
        character.mode = 'ironcow';
        await panel.loadPrefs();
        panel.prefs.x = 7;
        await panel.savePrefs();

        expect(
            settings()
                .get('mooketWatchlist_iron456')
                .map((entry) => entry.key)
        ).toEqual(['/items/log:0']);
        expect(settings().get('mooketWatchlist_market123')).toHaveLength(2);
        // The one thing they do share
        expect(settings().get(PREFS_KEY).x).toBe(7);
    });

    test('loading as a second character does not carry the first list over', async () => {
        settings().set('mooketWatchlist_market123', watched);
        await panel.loadPrefs();
        expect(panel.watchlist).toHaveLength(2);

        character.id = 'iron456';
        character.mode = 'ironcow';
        await panel.loadPrefs();

        expect(panel.watchlist).toEqual([]);
    });

    test('a list that could not be written to its own key stays in the prefs', async () => {
        const saved = { x: 1, watchlist: watched };
        settings().set(PREFS_KEY, saved);
        const write = vi.spyOn(storageMock, 'setJSON').mockResolvedValueOnce(false);

        expect(await splitLegacyWatchlist(saved)).toBe(false);

        expect(settings().get(PREFS_KEY)).toEqual(saved);
        write.mockRestore();
    });

    test('splitting twice does not clobber a list already moved', async () => {
        settings().set('mooketWatchlist', [{ key: '/items/already:0' }]);

        await splitLegacyWatchlist({ x: 1, watchlist: watched });

        expect(
            settings()
                .get('mooketWatchlist')
                .map((entry) => entry.key)
        ).toEqual(['/items/already:0']);
        expect(settings().get(PREFS_KEY)).toEqual({ x: 1 });
    });

    test('prefs saved after the split are left exactly as they are', async () => {
        settings().set(PREFS_KEY, { x: 40, days: 30 });

        await panel.loadPrefs();

        expect(settings().get(PREFS_KEY)).toEqual({ x: 40, days: 30 });
        expect(settings().has('mooketWatchlist')).toBe(false);
        expect(panel.watchlist).toEqual([]);
    });
});

describe('disable() always leaves the feature re-initialisable', () => {
    test('a disable that throws part-way still clears isInitialized, and a stray click cannot throw', () => {
        panel.isInitialized = true;
        // Node environment: the panel only needs `remove()` and `style` here
        panel.panel = { remove() {}, style: {} };
        // Force a failure inside disable, the way the misnamed registry call did
        const saved = panel.cleanupRegistry;
        panel.cleanupRegistry = {
            cleanupAll: () => {
                throw new Error('boom');
            },
        };
        try {
            expect(() => panel.disable()).not.toThrow();
        } finally {
            panel.cleanupRegistry = saved;
        }
        expect(panel.isInitialized).toBe(false);
        expect(panel.panel).toBeNull();
        // The History tab's click path with no panel up
        panel.prefs.open = true;
        expect(() => panel.applyOpenState()).not.toThrow();
    });

    test('disable clears `shown` so a re-initialize is not blocked by the stale-key guard', async () => {
        panel.chart = { destroy() {} };
        panel.shown = '/items/cheese:0:7';
        panel.panel = { remove() {}, style: {} };
        panel.title = { textContent: '' };

        panel.disable();

        expect(panel.chart).toBeNull();
        expect(panel.shown).toBeNull();

        // Without the fix this would short-circuit at `this.shown === key` and
        // leave the newly re-created chart blank until the item or day range changed.
        panel.prefs.open = true;
        await panel.showItem('/items/cheese', 0);
        expect(panel.shown).toBe('/items/cheese:0:7:mooket2');
    });
});

describe('the history source is part of what the chart shows', () => {
    beforeEach(() => {
        history.source = 'mooket2';
        history.fetchGate = null;
        history.fetchCalls = [];
        panel.shown = null;
        panel.title = { textContent: '' };
        panel.prefs.open = true;
        panel.drawChart = vi.fn();
    });

    test('asking again for the same item after switching pools fetches again', async () => {
        await panel.showItem('/items/cheese', 0);
        history.source = 'mooket1';
        await panel.showItem('/items/cheese', 0);

        expect(history.fetchCalls.map((call) => call.source)).toEqual(['mooket2', 'mooket1']);
        expect(panel.drawChart.mock.calls.map((call) => call[1].key)).toEqual(['mooket2', 'mooket1']);
    });

    test('a response that lands after a switch is not drawn under the new pool', async () => {
        let release;
        history.fetchGate = new Promise((resolve) => {
            release = resolve;
        });
        const pending = panel.showItem('/items/cheese', 0);
        history.source = 'mooket1';
        release();
        await pending;

        expect(panel.drawChart).not.toHaveBeenCalled();
        // and the next ask is not suppressed by the abandoned one
        history.fetchGate = null;
        await panel.showItem('/items/cheese', 0);
        expect(panel.drawChart).toHaveBeenCalledTimes(1);
        expect(panel.drawChart.mock.calls[0][1].key).toBe('mooket1');
    });

    test('an unchanged source is not refetched', async () => {
        await panel.showItem('/items/cheese', 0);
        await panel.showItem('/items/cheese', 0);
        expect(history.fetchCalls).toHaveLength(1);
    });
});

/**
 * The pushpin is anchored to the marketplace's item icon, and the game draws a
 * modal *under* it: the pin's overlay is at z-index 820 while the game's own
 * `Modal_modalContainer` is a full-screen fixed layer at 200. Opening a house
 * panel over the marketplace therefore left a pushpin floating in the middle of
 * the Armory's build list.
 *
 * Measured against the live client: with the marketplace open and nothing on
 * top of it, the document holds no `Modal_modalContainer` at all — so its
 * presence is the whole test, and the marketplace's own shell
 * (`MainPanel_marketplaceModalContainer`) must not be mistaken for one.
 */
describe('a game modal hides the pin', () => {
    const docWith = (...classNames) => ({
        querySelector: (selector) =>
            classNames.some((name) => name.includes(selector.replace('[class*="', '').replace('"]', '')))
                ? { className: classNames[0] }
                : null,
    });

    test('the game’s modal container counts', () => {
        expect(gameModalIsOpen(docWith('Modal_modalContainer__3B80m'))).toBe(true);
    });

    test('the marketplace’s own shell does not', () => {
        expect(gameModalIsOpen(docWith('MainPanel_marketplaceModalContainer__2d3wY'))).toBe(false);
    });

    test('a page with no modal at all does not', () => {
        expect(gameModalIsOpen(docWith('MarketplacePanel_marketplacePanel__x'))).toBe(false);
    });

    test('no document is not an open modal', () => {
        expect(gameModalIsOpen(null)).toBe(false);
    });
});

/**
 * The same behaviour, asked once per modal instead of once per second.
 *
 * `followMarketplace` runs every second for the life of the page. Asking it
 * with `document.querySelector('[class*="Modal_modalContainer"]')` is an
 * unanchored attribute-substring match, which no browser can index: measured in
 * Chrome it walks the whole document for 0.29ms over a 10,800-element tree and
 * 0.92ms over 30,800 — the entire non-layout cost of the poll, for an answer
 * that is "no modal" nearly always. The class watcher already knows when one
 * appears, so the poll only has to look at what it collected.
 */
describe('the per-tick modal check reads the watched set, not the document', () => {
    let queries;

    /** A marketplace panel that is on screen and showing +0 cheese */
    const liveMarketplace = () => {
        const icon = { getBoundingClientRect: () => ({ right: 100, top: 50, width: 40, height: 40 }) };
        const currentItem = {
            querySelector: (sel) => {
                if (sel === 'svg use') return { href: { baseVal: 'sprite#cheese' } };
                if (sel === 'svg') return icon;
                return null; // no enhancement badge
            },
        };
        return {
            isConnected: true,
            getClientRects: () => [{}],
            querySelector: (sel) => (sel.includes('MarketplacePanel_currentItem') ? currentItem : null),
        };
    };

    beforeEach(() => {
        queries = [];
        globalThis.document = {
            hidden: false,
            querySelector: (sel) => {
                queries.push(sel);
                return null;
            },
        };
        globalThis.window = { scrollX: 0, scrollY: 0 };
        panel.panel = { style: { display: 'none' } };
        panel.pinButton = { style: { display: 'none' } };
        panel.prefs.open = true;
        panel.current = { itemHrid: '/items/cheese', enhancementLevel: 0 };
        panel.marketplace = liveMarketplace();
        panel.gameModals = new Set();
    });

    test('an open modal hides the pin without the poll querying the document', () => {
        panel.gameModals.add({ isConnected: true });

        panel.followMarketplace();

        expect(panel.pinButton.style.display).toBe('none');
        expect(panel.panel.style.display).toBe('flex');
        // Pre-fix this held `[class*="Modal_modalContainer"]`, once every second
        expect(queries).toEqual([]);
    });

    test('an open modal still lets the chart follow the item', () => {
        panel.gameModals.add({ isConnected: true });
        panel.current = { itemHrid: '/items/milk', enhancementLevel: 0 };
        const shown = [];
        const original = panel.showItem;
        panel.showItem = (itemHrid, level) => shown.push([itemHrid, level]);
        try {
            panel.followMarketplace();
        } finally {
            panel.showItem = original;
        }

        expect(shown).toEqual([['/items/cheese', 0]]);
        expect(panel.pinButton.style.display).toBe('none');
    });

    test('with no modal the pin is placed, and still nothing is asked of the document', () => {
        panel.followMarketplace();

        expect(panel.pinButton.style.display).toBe('block');
        expect(panel.pinButton.style.left).toBe('106px');
        expect(queries).toEqual([]);
    });

    test('a closed modal stops counting and is dropped from the set', () => {
        const closed = { isConnected: false };
        panel.gameModals.add(closed);

        panel.followMarketplace();

        expect(panel.pinButton.style.display).toBe('block');
        expect(panel.gameModals.has(closed)).toBe(false);
    });

    test('a placed pin watches its icon, and a resize re-places it on the next frame', () => {
        const observed = [];
        let fire = null;
        const frames = [];
        const savedRO = globalThis.ResizeObserver;
        const savedRAF = globalThis.requestAnimationFrame;
        globalThis.ResizeObserver = class {
            constructor(cb) {
                fire = cb;
            }
            observe(el) {
                observed.push(el);
            }
            disconnect() {
                observed.length = 0;
            }
        };
        globalThis.requestAnimationFrame = (cb) => frames.push(cb);
        try {
            const icon = panel.marketplace.querySelector('MarketplacePanel_currentItem').querySelector('svg');
            panel.pinAnchor = null;
            panel.pinResizeObserver = null;

            panel.followMarketplace();
            expect(observed).toEqual([icon]);

            // The same icon on the next tick is not re-observed
            panel.followMarketplace();
            expect(observed).toHaveLength(1);

            // A burst of resizes asks for one frame, and that frame re-places the pin
            fire();
            fire();
            expect(frames).toHaveLength(1);
            panel.pinButton.style.left = '0px';
            frames[0]();
            expect(panel.pinButton.style.left).toBe('106px');
            expect(panel.pinFrame).toBeNull();

            // Leaving the marketplace drops the watch
            panel._watchPinAnchor(null);
            expect(observed).toEqual([]);
            expect(panel.pinAnchor).toBeNull();
        } finally {
            globalThis.ResizeObserver = savedRO;
            globalThis.requestAnimationFrame = savedRAF;
            panel.pinResizeObserver = null;
            panel.pinAnchor = null;
            panel.pinFrame = null;
        }
    });

    test('one modal still open outweighs one already closed', () => {
        panel.gameModals.add({ isConnected: false });
        panel.gameModals.add({ isConnected: true });

        panel.followMarketplace();

        expect(panel.pinButton.style.display).toBe('none');
    });
});

describe('ingestMarketSnapshot', () => {
    test('stamps the snapshot with when it was taken, not when it was read', () => {
        const store = { ingestSnapshot: vi.fn() };
        const data = { '/items/plank': { 0: { a: 50, b: 40 } } };
        const takenAt = Date.now() - 14 * 60 * 1000;

        ingestMarketSnapshot(store, { marketData: data, lastFetchTimestamp: takenAt });

        expect(store.ingestSnapshot).toHaveBeenCalledWith(data, takenAt);
    });

    test('falls back to now only when the snapshot carries no time', () => {
        const store = { ingestSnapshot: vi.fn() };
        const before = Date.now();

        ingestMarketSnapshot(store, { marketData: {}, lastFetchTimestamp: null });

        expect(store.ingestSnapshot.mock.calls[0][1]).toBeGreaterThanOrEqual(before);
    });
});

describe('an item picked while the chart is minimized', () => {
    const realShowItem = Object.getPrototypeOf(panel).showItem;
    let saved;

    beforeEach(() => {
        saved = {
            minimizeCtl: panel.minimizeCtl,
            title: panel.title,
            shown: panel.shown,
            open: panel.prefs.open,
            status: panel.showHistoryStatus,
            savePrefs: panel.savePrefs,
        };
        panel.minimizeCtl = { collapsed: true };
        panel.title = { textContent: '' };
        panel.shown = null;
        panel.prefs.open = true;
        panel.showHistoryStatus = vi.fn();
        panel.savePrefs = vi.fn();
    });

    afterEach(() => {
        panel.minimizeCtl = saved.minimizeCtl;
        panel.title = saved.title;
        panel.shown = saved.shown;
        panel.prefs.open = saved.open;
        panel.showHistoryStatus = saved.status;
        panel.savePrefs = saved.savePrefs;
    });

    test('does not draw, so the canvas cannot grow in a panel with no height, and stays drawable later', async () => {
        await realShowItem.call(panel, '/items/holy_milk', 0);
        expect(panel.showHistoryStatus).not.toHaveBeenCalled();
        expect(panel.shown).toBeNull();
        expect(panel.current).toEqual({ itemHrid: '/items/holy_milk', enhancementLevel: 0 });
        expect(panel.title.textContent).not.toBe('');
    });
});

describe('autoRefresh of an open chart', () => {
    const TEN_MINUTES = 10 * 60 * 1000;

    afterEach(() => {
        history.rows = [];
        history.cooldownMs = 0;
    });

    beforeEach(() => {
        panel.panel = {};
        panel.current = { itemHrid: '/items/cheese', enhancementLevel: 0 };
        panel.prefs.open = true;
        panel.showItem = vi.fn();
        panel.drawnAt = Date.now() - TEN_MINUTES - 1000;
    });

    test('redraws once the data is ten minutes old', () => {
        expect(panel.autoRefresh()).toBe(true);
        expect(panel.showItem).toHaveBeenCalledWith('/items/cheese', 0);
        expect(panel.shown).toBeNull();
    });

    test('leaves fresh data, a closed panel and a hidden tab alone', () => {
        panel.drawnAt = Date.now() - 60 * 1000;
        expect(panel.autoRefresh()).toBe(false);

        panel.drawnAt = Date.now() - TEN_MINUTES - 1000;
        panel.prefs.open = false;
        expect(panel.autoRefresh()).toBe(false);

        panel.prefs.open = true;
        vi.stubGlobal('document', { hidden: true });
        try {
            expect(panel.autoRefresh()).toBe(false);
        } finally {
            vi.unstubAllGlobals();
        }
        expect(panel.showItem).not.toHaveBeenCalled();
    });

    test('a first request turned away by a cooldown is retried on the next tick, and not before it was turned away', async () => {
        const realShowItem = Object.getPrototypeOf(panel).showItem;
        panel.showItem = realShowItem.bind(panel);
        panel.drawnAt = undefined;
        panel.shown = null;
        panel.title = { textContent: '' };
        panel.showHistoryStatus = vi.fn();
        panel.drawChart = vi.fn();
        panel.drawAftermath = vi.fn();
        panel.savePrefs = vi.fn();

        // Nothing has been requested yet: nothing to retry
        expect(panel.autoRefresh()).toBe(false);

        history.rows = null;
        history.cooldownMs = 30000;
        await panel.showItem('/items/cheese', 0);
        expect(panel.drawChart).not.toHaveBeenCalled();

        history.rows = [];
        history.cooldownMs = 0;
        const retry = vi.spyOn(panel, 'showItem');
        expect(panel.autoRefresh()).toBe(true);
        expect(retry).toHaveBeenCalledWith('/items/cheese', 0);
        await Promise.resolve();
        await Promise.resolve();
        expect(panel.drawChart).toHaveBeenCalled();
    });
});

describe('the History window on a phone', () => {
    test('a desktop-wide saved width opens pulled on screen, not hanging past the edge', () => {
        vi.stubGlobal('window', { ...globalThis.window, innerWidth: 412 });
        const style = { left: '20px' };
        panel.panel = {
            style,
            offsetWidth: 396, // 520 saved, capped by max-width: calc(100vw - 16px)
            getBoundingClientRect: () => ({ right: 20 + 396 }),
            remove() {},
        };
        const savedSync = panel.syncTabButton;
        panel.syncTabButton = () => {};
        panel.current = null;
        panel.prefs.open = true;
        try {
            panel.applyOpenState();
            expect(style.display).toBe('flex');
            expect(style.left).toBe('8px');
        } finally {
            panel.syncTabButton = savedSync;
            panel.panel = null;
            vi.unstubAllGlobals();
        }
    });

    test('a window that already fits keeps its saved position', () => {
        vi.stubGlobal('window', { ...globalThis.window, innerWidth: 1600 });
        const style = { left: '20px' };
        panel.panel = { style, offsetWidth: 520, getBoundingClientRect: () => ({ right: 540 }), remove() {} };
        const savedSync = panel.syncTabButton;
        panel.syncTabButton = () => {};
        panel.current = null;
        panel.prefs.open = true;
        try {
            panel.applyOpenState();
            expect(style.left).toBe('20px');
        } finally {
            panel.syncTabButton = savedSync;
            panel.panel = null;
            vi.unstubAllGlobals();
        }
    });
});

describe('the History window opens inside the window it is opened in', () => {
    /**
     * A stand-in panel that measures as its inline styles say.
     * @param {Object} box - Saved left, top, width and height in pixels
     * @returns {{style: Object}}
     */
    function panelAt({ left, top, width, height }) {
        const style = { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` };
        const px = (value) => parseFloat(value) || 0;
        return {
            style,
            isConnected: true,
            get offsetWidth() {
                return px(style.width);
            },
            getBoundingClientRect: () => ({
                left: px(style.left),
                top: px(style.top),
                width: px(style.width),
                height: px(style.height),
                right: px(style.left) + px(style.width),
                bottom: px(style.top) + px(style.height),
            }),
            remove() {},
        };
    }

    /**
     * Open the panel from saved prefs in a window of the given size.
     * @param {Object} prefs - Saved x, y, w and h
     * @param {{width: number, height: number}} view - The window
     * @returns {Object} The panel's inline style afterwards
     */
    function openIn(prefs, view) {
        vi.stubGlobal('window', { ...globalThis.window, innerWidth: view.width, innerHeight: view.height });
        Object.assign(panel.prefs, prefs, { open: true });
        panel.panel = panelAt({ left: prefs.x, top: prefs.y, width: prefs.w, height: prefs.h });
        const savedSync = panel.syncTabButton;
        panel.syncTabButton = () => {};
        panel.current = null;
        try {
            panel.applyOpenState();
            return panel.panel.style;
        } finally {
            panel.syncTabButton = savedSync;
            panel.panel = null;
            vi.unstubAllGlobals();
        }
    }

    test('saved low on a tall monitor, opened on a shorter window: drawn on screen, not below it', () => {
        const style = openIn({ x: 300, y: 1100, w: 520, h: 300 }, { width: 1366, height: 700 });

        expect(parseFloat(style.top) + parseFloat(style.height)).toBeLessThanOrEqual(700);
        expect(parseFloat(style.top)).toBeGreaterThanOrEqual(0);
        expect(style.left).toBe('300px');
        expect(style.height).toBe('300px');
    });

    test('saved taller than the window: shortened to it, so the resize grip can be reached', () => {
        const style = openIn({ x: 40, y: 20, w: 520, h: 900 }, { width: 1366, height: 700 });

        expect(parseFloat(style.height)).toBe(700);
        expect(parseFloat(style.top)).toBe(0);
    });

    test('nothing is rewritten in the prefs: the tall monitor gets its place back', () => {
        openIn({ x: 300, y: 1100, w: 520, h: 900 }, { width: 1366, height: 700 });

        expect(panel.prefs).toMatchObject({ x: 300, y: 1100, w: 520, h: 900 });
    });

    test('a panel that fits is left exactly where it was saved', () => {
        const style = openIn({ x: 300, y: 200, w: 520, h: 300 }, { width: 1366, height: 700 });

        expect(style).toMatchObject({ left: '300px', top: '200px', width: '520px', height: '300px' });
    });

    test('a closed panel is not measured or moved', () => {
        vi.stubGlobal('window', { ...globalThis.window, innerWidth: 1366, innerHeight: 700 });
        Object.assign(panel.prefs, { x: 300, y: 1100, w: 520, h: 300, open: false });
        panel.panel = panelAt({ left: 300, top: 1100, width: 520, height: 300 });
        const savedSync = panel.syncTabButton;
        panel.syncTabButton = () => {};
        try {
            panel.applyOpenState();
            expect(panel.panel.style.display).toBe('none');
            expect(panel.panel.style.top).toBe('1100px');
        } finally {
            panel.syncTabButton = savedSync;
            panel.panel = null;
            vi.unstubAllGlobals();
        }
    });
});

describe('the History window never saves where a small window put it', () => {
    /** Press the panel's background, optionally move, release; returns the number of saves */
    function press({ moveTo } = {}) {
        const listeners = {};
        const doc = {
            addEventListener: (type, fn) => (listeners[type] = fn),
            removeEventListener: (type) => delete listeners[type],
        };
        let down;
        const el = {
            style: {},
            offsetWidth: 396,
            offsetHeight: 300,
            addEventListener: (type, fn) => (down = fn),
            getBoundingClientRect: () => ({ left: 8, top: 100 }),
        };
        vi.stubGlobal('document', doc);
        vi.stubGlobal('window', { ...globalThis.window, innerWidth: 412, innerHeight: 800 });
        const save = vi.spyOn(panel, 'savePrefs').mockResolvedValue();
        try {
            panel.makeDraggable(el);
            down({ button: 0, clientX: 50, clientY: 120, target: { closest: () => null }, preventDefault() {} });
            if (moveTo) listeners.pointermove({ clientX: moveTo[0], clientY: moveTo[1] });
            listeners.pointerup({});
            return save.mock.calls.length;
        } finally {
            save.mockRestore();
            vi.unstubAllGlobals();
        }
    }

    test('a click on its background that drags nothing keeps the saved place and size', () => {
        Object.assign(panel.prefs, { x: 900, y: 100, w: 520, h: 300, open: true, locked: false });

        expect(press()).toBe(0);
        expect(panel.prefs).toMatchObject({ x: 900, w: 520 });
    });

    test('a drag saves where it was dropped', () => {
        Object.assign(panel.prefs, { x: 900, y: 100, w: 520, h: 300, open: true, locked: false });

        expect(press({ moveTo: [60, 130] })).toBe(1);
        expect(panel.prefs.x).toBe(8);
    });

    test('turning the phone while it is open brings it back inside, a closed one is left alone', () => {
        vi.stubGlobal('window', { ...globalThis.window, innerWidth: 412, innerHeight: 800 });
        const style = { left: '500px', top: '100px' };
        panel.panel = {
            style,
            isConnected: true,
            getBoundingClientRect: () => ({ left: 500, top: 100, width: 396, height: 300 }),
            remove() {},
        };
        try {
            panel.prefs.open = false;
            panel.keepInsideWindow();
            expect(style.left).toBe('500px');

            panel.prefs.open = true;
            panel.keepInsideWindow();
            expect(style.left).toBe('16px');
        } finally {
            panel.panel = null;
            vi.unstubAllGlobals();
        }
    });
});

/**
 * The pin's move watch. A shift inside the marketplace (the toolbar wrapping, the tradable-range
 * line appearing) moves the icon without resizing it or any box around it; measured live, the pin
 * then trailed by 0-1000 ms, which was the poll.
 */
describe('observeMove', () => {
    let saved;
    let ios;
    beforeEach(() => {
        saved = globalThis.IntersectionObserver;
        ios = [];
        globalThis.IntersectionObserver = class {
            constructor(cb, options) {
                this.cb = cb;
                this.options = options;
                this.disconnected = false;
                ios.push(this);
            }
            observe() {}
            disconnect() {
                this.disconnected = true;
            }
        };
    });
    afterEach(() => {
        globalThis.IntersectionObserver = saved;
    });

    const element = (rect) => ({
        ownerDocument: { documentElement: { clientWidth: 1000, clientHeight: 800, ownerDocument: {} } },
        getBoundingClientRect: () => rect,
    });

    test('arms on the element box and reports a move, then re-arms at the new place', () => {
        const rect = { x: 100, y: 50, left: 100, top: 50, width: 40, height: 40 };
        const onMove = vi.fn();
        const stop = observeMove(element(rect), onMove);

        expect(onMove).not.toHaveBeenCalled();
        expect(ios[0].options.rootMargin).toBe('-50px -860px -710px -100px');
        expect(ios[0].options.threshold).toBe(1);

        ios[0].cb([{ intersectionRatio: 1 }]); // first report: in place
        expect(onMove).not.toHaveBeenCalled();

        Object.assign(rect, { y: 110, top: 110 });
        ios[0].cb([{ intersectionRatio: 0.4 }]); // it moved
        expect(onMove).toHaveBeenCalledTimes(1);
        expect(ios[0].disconnected).toBe(true);
        expect(ios[1].options.rootMargin).toBe('-110px -860px -650px -100px');

        stop();
        expect(ios[1].disconnected).toBe(true);
    });

    test('does nothing where IntersectionObserver is missing', () => {
        globalThis.IntersectionObserver = undefined;
        const onMove = vi.fn();
        expect(() => observeMove(element({ width: 1, height: 1 }), onMove)()).not.toThrow();
        expect(onMove).not.toHaveBeenCalled();
    });
});

describe('the folded header status line', () => {
    afterEach(() => {
        panel.current = null;
    });

    test('names the charted item with its level, or says none is chosen', () => {
        panel.current = null;
        expect(panel.minimizedSummary()).toBe('No item chosen');
        panel.current = { itemHrid: '/items/holy_milk', enhancementLevel: 0 };
        expect(panel.minimizedSummary()).toBe('/items/holy_milk');
        panel.current = { itemHrid: '/items/holy_milk', enhancementLevel: 3 };
        expect(panel.minimizedSummary()).toBe('/items/holy_milk +3');
    });
});

describe('panel prefs that could not be read', () => {
    const PREFS = 'mooketPanelPrefs';
    const stored = { x: 400, y: 30, w: 700, h: 500, days: 30, open: false, locked: true, mode: 'iconPrice' };

    test('are not written over by the next item click, and come back under it', async () => {
        panel.savePrefs = realSavePrefs;
        const realGetJSON = storageMock.getJSON;
        settings().set(PREFS, structuredClone(stored));
        storageMock.unavailable = true;
        storageMock.getJSON = async (key, store, fallback = null) => fallback;
        try {
            await panel.loadPrefs();
        } finally {
            storageMock.getJSON = realGetJSON;
        }
        panel.prefs.lastItem = { itemHrid: '/items/log', enhancementLevel: 0 };

        await panel.savePrefs();
        expect(settings().get(PREFS)).toEqual(stored);

        storageMock.unavailable = false;
        await panel.savePrefs();
        expect(settings().get(PREFS)).toEqual({
            ...stored,
            lastItem: { itemHrid: '/items/log', enhancementLevel: 0 },
        });
    });
});
