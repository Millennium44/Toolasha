/** @vitest-environment happy-dom
 *
 * Collection state, under a key the rest of the script can read.
 *
 * These keys were always per character — `flags:abc123` — so nothing leaked.
 * What went wrong is quieter: everything else in the script scopes a key as
 * `flags_abc123`, and the account view and the settings importer find a
 * character's data by that underscore suffix. A colon meant this feature's data
 * was invisible to both. The rename is per character and needs no adoption
 * question answered, so the only thing worth testing is that nobody loses their
 * favourites to it.
 *
 * Beyond the rename: the filtering itself. Every checkbox is a predicate over
 * (itemId, count) and every tile is classed by whichever predicates it passes,
 * so the panel is driven the way the game drives it — build the tiles, run the
 * render, read the classes and the injected controls back out.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({ collections: {}, settings: {}, unavailable: false, transactions: [] }));

const mockDataManager = vi.hoisted(() => ({
    characterId: 'market123',
    gameMode: 'standard',
    clientData: null,
    getCurrentCharacterId: () => mockDataManager.characterId,
    getCurrentCharacterGameMode: () => mockDataManager.gameMode,
    getInitClientData: () => mockDataManager.clientData,
    on: () => {},
    off: () => {},
}));

const mockConfig = vi.hoisted(() => ({
    settings: {},
    COLOR_ACCENT: '#ffd700',
    /** Live setting-change listeners, as `[key, callback]` pairs */
    listeners: [],
}));

const mockMarket = vi.hoisted(() => ({ prices: {} }));
const mockObserver = vi.hoisted(() => ({ handlers: new Map() }));
const mockEfficiency = vi.hoisted(() => ({
    context: { actionTime: 10, efficiencyMultiplier: 1, totalGathering: 0 },
    calls: [],
    community: {},
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mockConfig.settings[key] ?? true,
        getSettingValue: (key, d) => mockConfig.settings[key] ?? d,
        onSettingChange: (key, callback) => {
            const entry = [key, callback];
            mockConfig.listeners.push(entry);
            return () => {
                mockConfig.listeners = mockConfig.listeners.filter((e) => e !== entry);
            };
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: mockDataManager }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (name, _className, callback) => {
            mockObserver.handlers.set(name, callback);
            return () => mockObserver.handlers.delete(name);
        },
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid) => mockMarket.prices[hrid] ?? null,
    },
}));
vi.mock('../../utils/efficiency.js', () => ({
    gourmetBonusFor: () => 0,
    getActionEfficiencyContext: (_details, options) => {
        mockEfficiency.calls.push(options);
        return mockEfficiency.context;
    },
}));
vi.mock('../../utils/community-buffs.js', () => ({
    getCommunityProductionEfficiency: (type) => mockEfficiency.community[type] || 0,
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'market123',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
/**
 * Every transaction this feature opens, so a test can count them.
 *
 * Each entry is one IndexedDB transaction's worth of work: `getMany` counts
 * once however many keys it carries, which is the whole point of it.
 */
function record(mode, storeName, keys) {
    store.transactions.push({ mode, store: storeName, keys });
}

vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (key, name = 'settings', fallback = null) => {
            record('readonly', name, [key]);
            return store[name]?.[key] ?? fallback;
        },
        getMany: async (keys, name = 'settings') => {
            record('readonly', name, [...keys]);
            // Lets a test land a character switch inside a load's reads
            store.onRead?.();
            const read = new Map();
            // Read through the same property access a single `get` uses, so a
            // test can still land a character switch inside the batch
            for (const key of keys) read.set(key, store.failRead ? null : (store[name]?.[key] ?? null));
            return read;
        },
        tryGetMany: async (keys, name = 'settings') => {
            record('readonly', name, [...keys]);
            store.onRead?.();
            if (store.unavailable || store.failRead || keys.some((key) => key === store.failBatchKey)) return null;
            return new Map(
                keys.map((key) => {
                    const value = store[name]?.[key] ?? null;
                    return [key, { found: value != null, value }];
                })
            );
        },
        parseJSON: (raw, _key, fallback = null) => {
            if (raw === null) return fallback;
            if (typeof raw === 'object') return raw;
            try {
                return JSON.parse(raw);
            } catch {
                return fallback;
            }
        },
        tryGet: async (key, name = 'settings') => {
            record('readonly', name, [key]);
            await store.onProbe?.(key);
            if (store.unavailable) return null;
            const held = store[name]?.[key];
            return held === undefined || held === null
                ? { found: false, value: null }
                : { found: true, value: structuredClone(held) };
        },
        set: async (key, value, name = 'settings', _immediate = false, { fold } = {}) => {
            record('readwrite', name, [key]);
            if (store.unavailable || store.failWrite === key) return false;
            store.onWrite?.(key);
            store[name][key] = structuredClone(fold ? fold(store[name][key], value) : value);
            return true;
        },
        delete: async (key, name = 'settings') => {
            record('readwrite', name, [key]);
            if (store.failDelete === key) return false;
            delete store[name][key];
            return true;
        },
        getJSON: async (key, name = 'settings', fallback = null) => {
            record('readonly', name, [key]);
            // Lets a test land a character switch inside a load's reads
            store.onRead?.();
            return store[name]?.[key] ?? fallback;
        },
        setJSON: async (key, value, name = 'settings') => {
            record('readwrite', name, [key]);
            store[name][key] = value;
            return true;
        },
        getAllKeys: async (name = 'settings') => Object.keys(store[name] || {}),
    },
}));

const { default: collectionFilters } = await import('./collection-filters.js');
const { default: mockStorage } = await import('../../core/storage.js');

beforeEach(async () => {
    store.collections = {};
    store.failWrite = null;
    store.failRead = false;
    store.failDelete = null;
    store.failBatchKey = null;
    store.onWrite = null;
    store.onProbe = null;
    store.settings = {};
    store.unavailable = false;
    store.onRead = null;
    store.transactions = [];
    mockDataManager.characterId = 'market123';
    mockDataManager.clientData = null;
    mockConfig.settings = {};
    mockConfig.listeners = [];
    mockMarket.prices = {};
    mockEfficiency.context = { actionTime: 10, efficiencyMultiplier: 1, totalGathering: 0 };
    collectionFilters._filtersEnabled = true;
    collectionFilters._favoritesEnabled = true;
    collectionFilters.sortMode = 'default';
    collectionFilters.itemActionCache = null;
    document.body.innerHTML = '';
    document.head.innerHTML = '';

    // The feature is a singleton and remembers its checkbox states between
    // openings, which is right for a panel and wrong for a test.
    collectionFilters._renamedFor = null;
    collectionFilters._loadedFor = null;
    await collectionFilters._load();
    collectionFilters._renamedFor = null;
    // The priming load leaves the rename's persisted marker behind; a test that
    // stages colon keys expects a character the migration has never run for
    store.collections = {};
    store.failWrite = null;
    store.failRead = false;
    store.failDelete = null;
    store.failBatchKey = null;
    store.onWrite = null;
    store.onProbe = null;
    store.transactions = [];
    collectionFilters.collections = {};
    collectionFilters.favorites = {};
    collectionFilters.collectionsLastUpdated = null;
    collectionFilters.showUncollected = false;
    collectionFilters.sortMode = 'default';
});

afterEach(() => {
    collectionFilters.catsObserver?.disconnect();
    collectionFilters.catsObserver = null;
    vi.useRealTimers();
});

describe('the colon keys becoming underscore keys', () => {
    test('a character keeps everything it had', async () => {
        store.collections['favorites:market123'] = { '/items/milk': true };
        store.collections['collections:market123'] = { '/items/milk': 12 };
        store.collections['showUncollected:market123'] = true;
        store.collections['collectionsUpdatedAt:market123'] = 1700;

        await collectionFilters._load();

        expect(collectionFilters.favorites).toEqual({ '/items/milk': true });
        expect(collectionFilters.collections).toEqual({ '/items/milk': 12 });
        expect(collectionFilters.showUncollected).toBe(true);
        expect(collectionFilters.collectionsLastUpdated).toBe(1700);
    });

    test('under the suffix the rest of the script recognises', async () => {
        store.collections['favorites:market123'] = { '/items/milk': true };

        await collectionFilters._load();

        expect(store.collections.favorites_market123).toEqual({ '/items/milk': true });
        expect(store.collections['favorites:market123']).toBeUndefined();
    });

    test('and nobody inherits anybody else’s', async () => {
        // Colon keys were already per character, so this is a rename and not an
        // adoption — the iron cow takes its own and only its own
        store.collections['favorites:market123'] = { '/items/milk': true };
        store.collections['favorites:iron456'] = { '/items/log': true };
        mockDataManager.characterId = 'iron456';

        await collectionFilters._load();

        expect(collectionFilters.favorites).toEqual({ '/items/log': true });
        expect(store.collections.favorites_iron456).toEqual({ '/items/log': true });
        expect(store.collections.favorites_market123).toBeUndefined();
        expect(store.collections['favorites:market123']).toEqual({ '/items/milk': true });
    });

    test('an already-renamed key is not overwritten by a stale colon key', async () => {
        store.collections['favorites:market123'] = { stale: true };
        store.collections.favorites_market123 = { fresh: true };

        await collectionFilters._load();

        expect(collectionFilters.favorites).toEqual({ fresh: true });
        expect(store.collections['favorites:market123']).toBeUndefined();
    });

    test('a character with nothing stored is not a problem', async () => {
        await expect(collectionFilters._load()).resolves.toBeUndefined();

        expect(collectionFilters.favorites).toEqual({});
    });

    test('a switch mid-rename does not move one character’s favourites onto another', async () => {
        store.collections['favorites:iron456'] = { '/items/log': true };

        // The switch lands while the legacy read is in flight. Every key in the
        // rename used to be rebuilt from `getCurrentCharacterId()` afterwards,
        // so the read and the write named different characters.
        Object.defineProperty(store.collections, 'favorites:market123', {
            configurable: true,
            enumerable: true,
            get() {
                mockDataManager.characterId = 'iron456';
                return { '/items/milk': true };
            },
        });

        await collectionFilters._renameLegacyKeys();

        expect(store.collections['favorites:iron456']).toEqual({ '/items/log': true });
        expect(store.collections.favorites_iron456).toBeUndefined();
    });

    test('saving after the rename writes the underscore key', async () => {
        store.collections['favorites:market123'] = { '/items/milk': true };
        await collectionFilters._load();

        collectionFilters.favorites['/items/log'] = true;
        await collectionFilters._saveFavorites();

        expect(store.collections.favorites_market123).toEqual({ '/items/milk': true, '/items/log': true });
    });
});

// ---------------------------------------------------------------------------
// What a load costs
// ---------------------------------------------------------------------------

/**
 * The migration used to be guarded only in memory, so every load re-ran it:
 * five reads against the `collections` store, and a readwrite `delete` on the
 * load that found anything — while startup's fan-out is at its widest and
 * every readonly transaction on that store queues behind it.
 */
describe('what a load costs the collections store', () => {
    /** @returns {Array<Object>} Transactions opened against the collections store */
    const opened = () => store.transactions.filter((t) => t.store === 'collections');

    /** A character whose migration has already run, as a reload would find it. */
    function settled() {
        store.collections.legacyKeysRenamed_market123 = true;
        // Present, so the curated records' probes answer without falling
        // through to `readScoped`'s own legacy lookup — a different question
        // from the one being counted here
        store.collections.flags_market123 = { 'cf-c1-9': true };
        store.collections.favorites_market123 = { '/items/milk': true };
        store.collections.collections_market123 = { '/items/milk': 12 };
        store.collections.showUncollected_market123 = true;
        store.collections.collectionsUpdatedAt_market123 = 1700;
        collectionFilters._renamedFor = null;
        store.transactions = [];
    }

    test('a settled character reads its plain records in one transaction', async () => {
        settled();

        await collectionFilters._load();

        const reads = opened().filter((t) => t.mode === 'readonly');
        // One `getMany` for the two plain records, plus the three curated
        // records' own probes — not five rename reads on top of them
        expect(reads).toHaveLength(4);
        expect(reads.filter((t) => t.keys.length > 1)).toHaveLength(1);
    });

    test('and opens no readwrite transaction at all', async () => {
        settled();

        await collectionFilters._load();

        expect(opened().filter((t) => t.mode === 'readwrite')).toEqual([]);
    });

    test('with the marker set, no colon key is read', async () => {
        settled();

        await collectionFilters._load();

        const read = opened().flatMap((t) => t.keys);
        expect(read.filter((key) => key.includes(':'))).toEqual([]);
    });

    test('a character that has never migrated still does, and marks it', async () => {
        store.collections['favorites:market123'] = { '/items/milk': true };
        store.transactions = [];

        await collectionFilters._load();

        expect(store.collections.favorites_market123).toEqual({ '/items/milk': true });
        expect(store.collections['favorites:market123']).toBeUndefined();
        expect(store.collections.legacyKeysRenamed_market123).toBe(true);
        // Every read the rename needed came out of the load's own batch
        expect(opened().filter((t) => t.mode === 'readonly' && t.keys.length === 1 && t.keys[0].includes(':'))).toEqual(
            []
        );
    });

    test('and the next load after it does no storage work for the migration', async () => {
        store.collections['favorites:market123'] = { '/items/milk': true };
        await collectionFilters._load();

        // A reload: the in-memory guard is gone, only the persisted one is left
        collectionFilters._renamedFor = null;
        store.transactions = [];
        await collectionFilters._load();

        expect(opened().filter((t) => t.mode === 'readwrite')).toEqual([]);
        expect(
            opened()
                .flatMap((t) => t.keys)
                .filter((key) => key.includes(':'))
        ).toEqual([]);
    });

    test('a switch inside the batched read leaves the marker unset, so the migration is not lost', async () => {
        store.collections['favorites:market123'] = { '/items/milk': true };
        store.onRead = () => {
            mockDataManager.characterId = 'iron456';
            store.onRead = null;
        };

        await collectionFilters._renameLegacyKeys();

        // Nothing was moved and nothing was marked: the market character's
        // colon key is still there for the load that speaks for it
        expect(store.collections['favorites:market123']).toEqual({ '/items/milk': true });
        expect(store.collections.legacyKeysRenamed_market123).toBeUndefined();
        expect(store.collections.legacyKeysRenamed_iron456).toBeUndefined();
        expect(store.collections.favorites_iron456).toBeUndefined();
    });
});

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

/** The predicate behind a checkbox, by the class name the CSS hangs off. */
function flag(className) {
    return collectionFilters.flags.find((f) => f.className === className);
}

describe('what each checkbox matches', () => {
    beforeEach(async () => {
        await collectionFilters._load();
    });

    test('the count ranges are inclusive at both ends and do not overlap', () => {
        const ranges = [
            ['cf-c1-9', 1, 9],
            ['cf-c10-79', 10, 79],
            ['cf-c80-99', 80, 99],
            ['cf-c100-799', 100, 799],
            ['cf-c800-999', 800, 999],
            ['cf-c1000-7999', 1000, 7999],
            ['cf-c8000-9999', 8000, 9999],
            ['cf-c10000-99999', 10_000, 99_999],
        ];

        for (const [className, from, to] of ranges) {
            const fn = flag(className).fn;
            expect(fn('milk', from)).toBe(true);
            expect(fn('milk', to)).toBe(true);
            expect(fn('milk', from - 1)).toBe(false);
            expect(fn('milk', to + 1)).toBe(false);
        }
    });

    test('the top range has no upper end', () => {
        const fn = flag('cf-c100000-Infinity').fn;
        expect(fn('milk', 100_000)).toBe(true);
        expect(fn('milk', 99_999)).toBe(false);
        expect(fn('milk', 5_000_000_000)).toBe(true);
    });

    test('an uncollected item is in no count range at all', () => {
        const ranges = collectionFilters.flags.filter((f) => 'from' in f);
        expect(ranges.map((f) => f.fn('milk', 0))).not.toContain(true);
    });

    test('the ranges are labelled the way they read', () => {
        expect(flag('cf-c1-9').label).toBe('1-9');
        expect(flag('cf-c10000-99999').label).toBe('10k-100k');
        expect(flag('cf-c100000-Infinity').label).toBe('100k+');
    });

    test('each dungeon matches its own drops', () => {
        expect(flag('cf-d1').fn('griffin_talon')).toBe(true);
        expect(flag('cf-d2').fn('griffin_talon')).toBe(false);
        expect(flag('cf-d2').fn('chaotic_flail')).toBe(true);
        expect(flag('cf-d3').fn('bishops_codex')).toBe(true);
        expect(flag('cf-d4').fn('kraken_fang')).toBe(true);
    });

    test('the Constellation Temple has its own group, refined finisher gear included', () => {
        expect(flag('cf-d5').label).toBe('D5');
        expect(flag('cf-d5').fn('taurus_horn')).toBe(true);
        expect(flag('cf-d5').fn('taurus_slasher_refined')).toBe(true);
        expect(flag('cf-d5').fn('constellation_token')).toBe(true);
        expect(flag('cf-d4').fn('taurus_horn')).toBe(false);
        expect(flag('nod').fn('gemini_sigil')).toBe(false);
        expect(flag('nod').fn('milk')).toBe(true);
    });

    test('a refined version counts as the same dungeon drop', () => {
        expect(flag('cf-d1').fn('chimerical_quiver_refined')).toBe(true);
        expect(flag('cf-d3').fn('enchanted_cloak_refined')).toBe(true);
    });

    test('an ability drops from more than one dungeon', () => {
        expect(flag('cf-d1').fn('pestilent_shot')).toBe(true);
        expect(flag('cf-d2').fn('pestilent_shot')).toBe(true);
    });

    test('Not dungeon is everything no dungeon claims', () => {
        expect(flag('nod').fn('milk')).toBe(true);
        expect(flag('nod').fn('griffin_talon')).toBe(false);
        expect(flag('nod').fn('kraken_fang')).toBe(false);
        expect(flag('nod').fn('chimerical_quiver_refined')).toBe(false);
    });

    test('skilling outfits are tops and bottoms only', () => {
        expect(flag('skilling-outfit').fn('cheesemakers_top')).toBe(true);
        expect(flag('skilling-outfit').fn('enhancers_bottoms')).toBe(true);
        expect(flag('skilling-outfit').fn('milk')).toBe(false);
    });

    test('the uncollected filters only match what you have none of', () => {
        expect(flag('charm').fn('sighted_charm', 0)).toBe(true);
        expect(flag('charm').fn('sighted_charm', 1)).toBe(false);
        expect(flag('charm').fn('milk', 0)).toBe(false);
        expect(flag('celestial').fn('celestial_brush', 0)).toBe(true);
        expect(flag('celestial').fn('celestial_brush', 3)).toBe(false);
    });

    test('the uncollected filters start switched off, the rest switched on', () => {
        expect(flag('charm').checked).toBe(false);
        expect(flag('celestial').checked).toBe(false);
        expect(flag('cf-c1-9').checked).toBe(true);
        expect(flag('favorite').checked).toBe(true);
    });

    test('favourites is a display rule, not a predicate', () => {
        expect(flag('favorite').fn).toBeNull();
        expect(flag('favorite').generateCSS).toBe(false);
    });

    test('with favourites switched off there is no star checkbox', async () => {
        collectionFilters._favoritesEnabled = false;
        await collectionFilters._load();
        expect(flag('favorite')).toBeUndefined();
        expect(flag('cf-c1-9')).toBeDefined();
    });

    test('with filters switched off only the star checkbox is left', async () => {
        collectionFilters._filtersEnabled = false;
        await collectionFilters._load();
        expect(collectionFilters.flags.map((f) => f.className)).toEqual(['favorite']);
    });
});

// ---------------------------------------------------------------------------
// Panel rendering
// ---------------------------------------------------------------------------

/**
 * Build the Collections panel shape the game renders, with one tile per entry.
 * @param {Array<{itemId: string, count: string}>} tiles
 * @returns {{panelEl: HTMLElement, catsEl: HTMLElement}}
 */
function buildPanel(tiles) {
    document.body.innerHTML = '';
    const wrapper = document.createElement('div');
    wrapper.className = 'AchievementsPanel_collections__qA6CY';

    const panelEl = document.createElement('div');
    panelEl.className = 'AchievementsPanel_controls__3bGFT';

    const catsEl = document.createElement('div');
    catsEl.className = 'AchievementsPanel_categories__34hno';

    for (const { itemId, count } of tiles) {
        const tile = document.createElement('div');
        tile.className = 'Collection_collectionContainer__3ZlUO';
        tile.innerHTML =
            `<svg><use href="/static/media/items_sprite.svg#${itemId}"></use></svg>` +
            `<div class="Collection_count__3oj-t">${count}</div>`;
        catsEl.appendChild(tile);
    }

    wrapper.appendChild(panelEl);
    wrapper.appendChild(catsEl);
    document.body.appendChild(wrapper);
    return { panelEl, catsEl };
}

const tileFor = (catsEl, itemId) =>
    [...catsEl.querySelectorAll('.Collection_collectionContainer__3ZlUO')].find((el) =>
        el
            .querySelector('use')
            .getAttribute('href')
            .endsWith('#' + itemId)
    );

describe('rendering the panel', () => {
    test('counts are read off the tiles, formatted suffixes and all', async () => {
        const { panelEl } = buildPanel([
            { itemId: 'milk', count: '1.5K' },
            { itemId: 'log', count: '2.3M' },
            { itemId: 'cheese', count: '12' },
            { itemId: 'egg', count: '0' },
        ]);

        collectionFilters._rerenderPanel(panelEl);

        expect(collectionFilters.collections).toEqual({ milk: 1500, log: 2_300_000, cheese: 12, egg: 0 });
    });

    test('the scan is persisted with the moment it happened', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-04T10:00:00Z'));
        const { panelEl } = buildPanel([{ itemId: 'milk', count: '12' }]);

        collectionFilters._rerenderPanel(panelEl);
        await vi.advanceTimersByTimeAsync(0);

        expect(store.collections.collections_market123).toEqual({ milk: 12 });
        expect(store.collections.collectionsUpdatedAt_market123).toBe(Date.parse('2026-08-04T10:00:00Z'));
        expect(collectionFilters.collectionsLastUpdated).toBe(Date.parse('2026-08-04T10:00:00Z'));
    });

    test('every tile is classed by whichever filters it passes', () => {
        const { panelEl, catsEl } = buildPanel([
            { itemId: 'milk', count: '5' },
            { itemId: 'griffin_talon', count: '150' },
        ]);

        collectionFilters._rerenderPanel(panelEl);

        const milk = tileFor(catsEl, 'milk');
        expect(milk.classList.contains('cf-c1-9')).toBe(true);
        expect(milk.classList.contains('cf-c10-79')).toBe(false);
        expect(milk.classList.contains('nod')).toBe(true);
        expect(milk.classList.contains('cf-d1')).toBe(false);

        const talon = tileFor(catsEl, 'griffin_talon');
        expect(talon.classList.contains('cf-c100-799')).toBe(true);
        expect(talon.classList.contains('cf-d1')).toBe(true);
        expect(talon.classList.contains('nod')).toBe(false);
    });

    test('a tile that no longer matches loses the class on the next pass', () => {
        const { panelEl, catsEl } = buildPanel([{ itemId: 'milk', count: '5' }]);
        collectionFilters._rerenderPanel(panelEl);
        expect(tileFor(catsEl, 'milk').classList.contains('cf-c1-9')).toBe(true);

        catsEl.querySelector('.Collection_count__3oj-t').textContent = '500';
        collectionFilters._rerenderPanel(panelEl);

        const milk = tileFor(catsEl, 'milk');
        expect(milk.classList.contains('cf-c1-9')).toBe(false);
        expect(milk.classList.contains('cf-c100-799')).toBe(true);
    });

    test('a checkbox goes in for every filter, checked as it was left', () => {
        const { panelEl } = buildPanel([{ itemId: 'milk', count: '5' }]);

        collectionFilters._rerenderPanel(panelEl);

        const boxes = panelEl.querySelectorAll('.AchievementsPanel_checkboxControl__3e6CJ.toolasha-cf');
        expect(boxes).toHaveLength(collectionFilters.flags.length);
        expect(panelEl.querySelector('.cf-c1-9 [data-testid="CheckBoxIcon"]')).toBeTruthy();
        expect(panelEl.querySelector('.charm [data-testid="CheckBoxOutlineBlankIcon"]')).toBeTruthy();
    });

    test('the categories element carries a show- class for every checked filter', () => {
        const { panelEl, catsEl } = buildPanel([{ itemId: 'milk', count: '5' }]);

        collectionFilters._rerenderPanel(panelEl);

        expect(catsEl.classList.contains('toolasha-cf')).toBe(true);
        expect(catsEl.classList.contains('show-cf-c1-9')).toBe(true);
        expect(catsEl.classList.contains('show-charm')).toBe(false); // starts unchecked
    });

    test('clicking a checkbox flips it, saves it and redraws', async () => {
        const { panelEl, catsEl } = buildPanel([{ itemId: 'milk', count: '5' }]);
        collectionFilters._rerenderPanel(panelEl);

        panelEl.querySelector('.cf-c1-9.toolasha-cf').dispatchEvent(new Event('click', { bubbles: true }));
        await vi.waitFor(() => expect(store.collections.flags_market123).toBeDefined());

        expect(flag('cf-c1-9').checked).toBe(false);
        expect(catsEl.classList.contains('show-cf-c1-9')).toBe(false);
        expect(store.collections.flags_market123['cf-c1-9']).toBe(false);
    });

    test('the D5 box hides where the game data has no Constellation Temple, shows where it has', () => {
        const { panelEl } = buildPanel([{ itemId: 'milk', count: '5' }]);

        mockDataManager.clientData = { itemDetailMap: { '/items/milk': {} } };
        collectionFilters._rerenderPanel(panelEl);
        expect(panelEl.querySelector('.cf-d5.toolasha-cf').getAttribute('style')).toContain('display: none');
        expect(panelEl.querySelector('.cf-d4.toolasha-cf').getAttribute('style')).not.toContain('display: none');

        mockDataManager.clientData = { itemDetailMap: { '/items/milk': {}, '/items/constellation_chest': {} } };
        collectionFilters._rerenderPanel(panelEl);
        expect(panelEl.querySelector('.cf-d5.toolasha-cf').getAttribute('style')).not.toContain('display: none');
    });

    test('the D5 box stays shown while the item table is not loaded', () => {
        const { panelEl } = buildPanel([{ itemId: 'milk', count: '5' }]);

        mockDataManager.clientData = null;
        collectionFilters._rerenderPanel(panelEl);
        expect(panelEl.querySelector('.cf-d5.toolasha-cf').getAttribute('style')).not.toContain('display: none');
    });

    test('the charm and celestial boxes hide themselves until uncollected items are shown', () => {
        const { panelEl } = buildPanel([{ itemId: 'milk', count: '5' }]);

        collectionFilters.showUncollected = false;
        collectionFilters._rerenderPanel(panelEl);
        expect(panelEl.querySelector('.charm.toolasha-cf').getAttribute('style')).toContain('display: none');

        collectionFilters.showUncollected = true;
        collectionFilters._rerenderPanel(panelEl);
        expect(panelEl.querySelector('.charm.toolasha-cf').getAttribute('style')).not.toContain('display: none');
    });

    test('a tile with no item to identify it is skipped rather than crashing', () => {
        const { panelEl, catsEl } = buildPanel([{ itemId: 'milk', count: '5' }]);
        const broken = document.createElement('div');
        broken.className = 'Collection_collectionContainer__3ZlUO';
        catsEl.appendChild(broken);
        const alsoBroken = document.createElement('div');
        alsoBroken.className = 'Collection_collectionContainer__3ZlUO';
        alsoBroken.innerHTML = '<svg><use href="no-hash"></use></svg>';
        catsEl.appendChild(alsoBroken);

        expect(() => collectionFilters._rerenderPanel(panelEl)).not.toThrow();
        expect(collectionFilters.collections).toEqual({ milk: 5 });
    });

    test('a tile with no count element reads as none collected', () => {
        const { panelEl, catsEl } = buildPanel([]);
        const tile = document.createElement('div');
        tile.className = 'Collection_collectionContainer__3ZlUO';
        tile.innerHTML = '<svg><use href="#milk"></use></svg>';
        catsEl.appendChild(tile);

        collectionFilters._rerenderPanel(panelEl);

        expect(collectionFilters.collections).toEqual({ milk: 0 });
    });

    test('an empty collection renders controls and waits for tiles', () => {
        const { panelEl } = buildPanel([]);

        expect(() => collectionFilters._rerenderPanel(panelEl)).not.toThrow();

        expect(panelEl.querySelectorAll('.toolasha-cf').length).toBeGreaterThan(0);
        expect(collectionFilters.collections).toEqual({});
        expect(collectionFilters.catsObserver).not.toBeNull(); // watching for tiles to arrive
    });

    test('a panel with no categories element beside it does nothing', () => {
        const panelEl = document.createElement('div');
        panelEl.className = 'AchievementsPanel_controls__3bGFT';
        document.body.appendChild(panelEl);

        expect(() => collectionFilters._rerenderPanel(panelEl)).not.toThrow();
        expect(panelEl.querySelector('.toolasha-cf')).toBeNull();
    });

    test('redrawing does not leave two of every checkbox behind', () => {
        const { panelEl } = buildPanel([{ itemId: 'milk', count: '5' }]);

        collectionFilters._rerenderPanel(panelEl);
        collectionFilters._rerenderPanel(panelEl);

        expect(panelEl.querySelectorAll('.cf-c1-9.toolasha-cf')).toHaveLength(1);
        expect(panelEl.querySelectorAll('.cf-sort-select')).toHaveLength(1);
    });

    test('with filters off, tiles are starred but not classed', () => {
        collectionFilters._filtersEnabled = false;
        collectionFilters.flags = collectionFilters.flags.filter((f) => f.className === 'favorite');
        const { panelEl, catsEl } = buildPanel([{ itemId: 'milk', count: '5' }]);

        collectionFilters._rerenderPanel(panelEl);

        const milk = tileFor(catsEl, 'milk');
        expect(milk.classList.contains('cf-c1-9')).toBe(false);
        expect(milk.querySelector('.toolasha-cf.star')).toBeTruthy();
    });
});

describe('starring an item', () => {
    test('a star goes on every tile and remembers what was starred', () => {
        collectionFilters.favorites = { milk: true };
        const { panelEl, catsEl } = buildPanel([
            { itemId: 'milk', count: '5' },
            { itemId: 'log', count: '5' },
        ]);

        collectionFilters._rerenderPanel(panelEl);

        // The starred tile has been lifted into the favourites section by now,
        // so both stars are counted from the document rather than the grid
        expect(document.querySelectorAll('.toolasha-cf.star')).toHaveLength(2);
        expect(tileFor(document, 'milk').classList.contains('cf-favorite')).toBe(true);
        expect(tileFor(catsEl, 'log').classList.contains('cf-favorite')).toBe(false);
    });

    test('clicking the star adds the item, clicking again takes it away', async () => {
        const { panelEl, catsEl } = buildPanel([{ itemId: 'milk', count: '5' }]);
        collectionFilters._rerenderPanel(panelEl);
        const star = tileFor(catsEl, 'milk').querySelector('.toolasha-cf.star');

        star.dispatchEvent(new Event('click', { bubbles: true }));
        expect(collectionFilters.favorites).toEqual({ milk: true });
        // starring lifts the tile into the favourites section, so look for it
        // in the document rather than in the grid it came from
        expect(tileFor(document, 'milk').classList.contains('cf-favorite')).toBe(true);
        await vi.waitFor(() => expect(store.collections.favorites_market123).toEqual({ milk: true }));

        star.dispatchEvent(new Event('click', { bubbles: true }));
        expect(collectionFilters.favorites).toEqual({});
        expect(tileFor(document, 'milk').classList.contains('cf-favorite')).toBe(false);
    });

    test('a redraw does not stack up stars', () => {
        const { panelEl, catsEl } = buildPanel([{ itemId: 'milk', count: '5' }]);

        collectionFilters._rerenderPanel(panelEl);
        collectionFilters._rerenderPanel(panelEl);

        expect(tileFor(catsEl, 'milk').querySelectorAll('.toolasha-cf.star')).toHaveLength(1);
    });

    test('favourites are lifted into their own section at the top', () => {
        collectionFilters.favorites = { log: true };
        const { panelEl, catsEl } = buildPanel([
            { itemId: 'milk', count: '5' },
            { itemId: 'log', count: '5' },
        ]);

        collectionFilters._rerenderPanel(panelEl);

        const section = document.querySelector('.toolasha-cf-favorites-section');
        expect(section).toBeTruthy();
        expect(section.querySelector('.toolasha-cf-favorites-header').textContent).toBe('Favorites');
        expect(section.querySelectorAll('.Collection_collectionContainer__3ZlUO')).toHaveLength(1);
        expect(section.nextElementSibling).toBe(catsEl); // sits above the grid
    });

    test('un-starring the last favourite puts the tile back where it came from', () => {
        collectionFilters.favorites = { log: true };
        const { panelEl, catsEl } = buildPanel([
            { itemId: 'milk', count: '5' },
            { itemId: 'log', count: '5' },
            { itemId: 'egg', count: '5' },
        ]);
        collectionFilters._rerenderPanel(panelEl);
        expect(catsEl.children).toHaveLength(2);

        collectionFilters.favorites = {};
        collectionFilters._renderFavoritesSection(catsEl);

        expect(document.querySelector('.toolasha-cf-favorites-section')).toBeNull();
        const order = [...catsEl.children].map((el) => el.querySelector('use').getAttribute('href').split('#')[1]);
        expect(order).toEqual(['milk', 'log', 'egg']);
    });

    test('with the section switched off the tiles stay in the grid', () => {
        mockConfig.settings.collectionFavoritesSection = false;
        collectionFilters.favorites = { log: true };
        const { panelEl, catsEl } = buildPanel([
            { itemId: 'milk', count: '5' },
            { itemId: 'log', count: '5' },
        ]);

        collectionFilters._rerenderPanel(panelEl);

        expect(document.querySelector('.toolasha-cf-favorites-section')).toBeNull();
        expect(catsEl.children).toHaveLength(2);
    });

    test('no favourites means no section', () => {
        const { panelEl } = buildPanel([{ itemId: 'milk', count: '5' }]);
        collectionFilters._rerenderPanel(panelEl);
        expect(document.querySelector('.toolasha-cf-favorites-section')).toBeNull();
    });
});

describe('sorting the tiles', () => {
    test('the default order is the game’s own', () => {
        const { panelEl, catsEl } = buildPanel([
            { itemId: 'milk', count: '5' },
            { itemId: 'log', count: '950' },
        ]);
        collectionFilters._rerenderPanel(panelEl);

        expect(tileFor(catsEl, 'milk').style.order).toBe('');
        expect(tileFor(catsEl, 'log').style.order).toBe('');
    });

    test('by items needed, the nearest tier first', () => {
        const { catsEl } = buildPanel([
            { itemId: 'milk', count: '5' }, // 10 - 5 = 5 to go
            { itemId: 'log', count: '950' }, // 1000 - 950 = 50 to go
            { itemId: 'egg', count: '0' }, // 10 - 0 = 10 to go
        ]);
        collectionFilters.collections = { milk: 5, log: 950, egg: 0 };
        collectionFilters.sortMode = 'items-needed';

        collectionFilters._applySorting(catsEl);

        expect(tileFor(catsEl, 'milk').style.order).toBe('0');
        expect(tileFor(catsEl, 'egg').style.order).toBe('1');
        expect(tileFor(catsEl, 'log').style.order).toBe('2');
    });

    test('an item already at the top tier sorts last', () => {
        const { catsEl } = buildPanel([
            { itemId: 'milk', count: '5' },
            { itemId: 'coin', count: '2M' },
        ]);
        collectionFilters.collections = { milk: 5, coin: 2_000_000_000_000_000 };
        collectionFilters.sortMode = 'items-needed';

        collectionFilters._applySorting(catsEl);

        expect(tileFor(catsEl, 'milk').style.order).toBe('0');
        expect(tileFor(catsEl, 'coin').style.order).toBe('1');
    });

    test('by gold cost, what the missing items would cost to buy', () => {
        mockMarket.prices['/items/milk'] = { ask: 100 }; // 5 short × 100 = 500
        mockMarket.prices['/items/log'] = { ask: 5 }; // 50 short × 5 = 250
        const { catsEl } = buildPanel([
            { itemId: 'milk', count: '5' },
            { itemId: 'log', count: '950' },
            { itemId: 'egg', count: '0' }, // unpriced — sorts last
        ]);
        collectionFilters.collections = { milk: 5, log: 950, egg: 0 };
        collectionFilters.sortMode = 'gold-cost';

        collectionFilters._applySorting(catsEl);

        expect(tileFor(catsEl, 'log').style.order).toBe('0');
        expect(tileFor(catsEl, 'milk').style.order).toBe('1');
        expect(tileFor(catsEl, 'egg').style.order).toBe('2');
    });

    describe('on the player Buy side', () => {
        afterEach(() => {
            collectionFilters.disable();
        });

        /** Change a setting the way the settings UI does: store it, then tell its listeners */
        const changeSetting = (key, value) => {
            mockConfig.settings[key] = value;
            for (const [k, callback] of mockConfig.listeners) if (k === key) callback(value);
        };

        test('a patient buyer is sorted at the bid, and moving the Buy dropdown re-sorts', async () => {
            mockConfig.settings = { profitCalc_pricingMode: 'hybrid', profitCalc_patientTickBuy: false };
            collectionFilters.isInitialized = false;
            await collectionFilters.initialize();
            // milk: 5 short; 100 ask, 10 bid. log: 50 short; 5 ask, 4 bid. egg: only a bid, no ask
            mockMarket.prices['/items/milk'] = { ask: 100, bid: 10 };
            mockMarket.prices['/items/log'] = { ask: 5, bid: 4 };
            mockMarket.prices['/items/egg'] = { ask: null, bid: 1 };
            const { catsEl } = buildPanel([
                { itemId: 'egg', count: '0' },
                { itemId: 'milk', count: '5' },
                { itemId: 'log', count: '950' },
            ]);
            collectionFilters.collections = { milk: 5, log: 950, egg: 0 };
            collectionFilters.sortMode = 'gold-cost';

            // Buy at the ask: log 250, milk 500, egg has no ask to buy at
            collectionFilters._applySorting(catsEl);
            expect(['log', 'milk', 'egg'].map((id) => tileFor(catsEl, id).style.order)).toEqual(['0', '1', '2']);

            // Buy at the bid: milk 50, egg 10, log 200
            changeSetting('profitCalc_pricingMode', 'optimistic');
            expect(['egg', 'milk', 'log'].map((id) => tileFor(catsEl, id).style.order)).toEqual(['0', '1', '2']);
        });

        test('a re-sort waits for the gold-cost sort, and a disabled feature hears nothing', async () => {
            mockConfig.settings = { profitCalc_pricingMode: 'hybrid', profitCalc_patientTickBuy: false };
            collectionFilters.isInitialized = false;
            await collectionFilters.initialize();
            mockMarket.prices['/items/milk'] = { ask: 100, bid: 10 };
            mockMarket.prices['/items/log'] = { ask: 5, bid: 4 };
            const { catsEl } = buildPanel([
                { itemId: 'milk', count: '5' },
                { itemId: 'log', count: '950' },
            ]);
            collectionFilters.collections = { milk: 5, log: 950 };
            collectionFilters.sortMode = 'items-needed';
            collectionFilters._applySorting(catsEl);

            changeSetting('profitCalc_pricingMode', 'optimistic');
            expect(tileFor(catsEl, 'milk').style.order).toBe('0');

            collectionFilters.disable();
            expect(mockConfig.listeners.filter(([k]) => k.startsWith('profitCalc_'))).toEqual([]);
        });
    });

    test('a character the game says cannot trade has no gold-cost sort, saved or offered', () => {
        mockDataManager.gameMode = 'ironcow';
        try {
            mockMarket.prices['/items/milk'] = { ask: 100 };
            mockMarket.prices['/items/log'] = { ask: 5 };
            const { panelEl, catsEl } = buildPanel([
                { itemId: 'milk', count: '5' },
                { itemId: 'log', count: '950' },
            ]);
            collectionFilters.collections = { milk: 5, log: 950 };
            collectionFilters.sortMode = 'gold-cost'; // saved before the character was known
            collectionFilters._rerenderPanel(panelEl);
            collectionFilters._applySorting(catsEl);

            expect(panelEl.querySelector('.cf-sort-select option[value="gold-cost"]')).toBeNull();
            expect(panelEl.querySelector('.cf-sort-select option[value="items-needed"]')).not.toBeNull();
            expect(tileFor(catsEl, 'milk').style.order).toBe('');
            expect(tileFor(catsEl, 'log').style.order).toBe('');
        } finally {
            mockDataManager.gameMode = 'standard';
        }
    });

    test('a market character is offered the gold-cost sort', () => {
        const { panelEl } = buildPanel([{ itemId: 'milk', count: '5' }]);
        collectionFilters._rerenderPanel(panelEl);
        expect(panelEl.querySelector('.cf-sort-select option[value="gold-cost"]')).not.toBeNull();
    });

    test('by time, with the wait written under each tile', () => {
        // One action a 10-second cycle, no efficiency or gathering bonus, so 360/hour
        mockDataManager.clientData = {
            actionDetailMap: {
                '/actions/milking/cow': { dropTable: [{ itemHrid: '/items/milk', count: 1, dropRate: 1 }] },
                '/actions/woodcutting/tree': { dropTable: [{ itemHrid: '/items/log', count: 1, dropRate: 1 }] },
            },
        };
        const { catsEl } = buildPanel([
            { itemId: 'milk', count: '9280' }, // 720 short at 360/h = 2h
            { itemId: 'log', count: '82720' }, // 17280 short at 360/h = 48h
            { itemId: 'egg', count: '5' }, // nothing produces it
        ]);
        collectionFilters.collections = { milk: 9280, log: 82_720, egg: 5 };
        collectionFilters.sortMode = 'time-to-next-tier';

        collectionFilters._applySorting(catsEl);

        expect(tileFor(catsEl, 'milk').style.order).toBe('0');
        expect(tileFor(catsEl, 'log').style.order).toBe('1');
        expect(tileFor(catsEl, 'egg').style.order).toBe('2');
        expect(tileFor(catsEl, 'milk').querySelector('.time-to-tier').textContent).toBe('2h 0m');
        expect(tileFor(catsEl, 'log').querySelector('.time-to-tier').textContent).toBe('2d 0h');
        expect(tileFor(catsEl, 'egg').querySelector('.time-to-tier')).toBeNull();
    });

    test('a wait under an hour is written in minutes', () => {
        mockDataManager.clientData = {
            actionDetailMap: {
                '/actions/milking/cow': { dropTable: [{ itemHrid: '/items/milk', count: 1, dropRate: 1 }] },
            },
        };
        const { catsEl } = buildPanel([{ itemId: 'milk', count: '9910' }]); // 90 short at 360/h = 15m
        collectionFilters.collections = { milk: 9910 };
        collectionFilters.sortMode = 'time-to-next-tier';

        collectionFilters._applySorting(catsEl);

        expect(tileFor(catsEl, 'milk').querySelector('.time-to-tier').textContent).toBe('15m');
    });

    test('a gathering drop pays its min/max range, not one item an action', () => {
        // The game's dropTable carries minCount/maxCount and no `count` at all.
        // Read as one item an action, a 2-6 drop overstated the wait fourfold.
        mockDataManager.clientData = {
            actionDetailMap: {
                '/actions/milking/cow': {
                    dropTable: [{ itemHrid: '/items/milk', minCount: 2, maxCount: 6, dropRate: 1 }],
                },
            },
        };
        // 720 short, at 360 actions/hour × 4 milk each = 1440/h, so half an hour
        const { catsEl } = buildPanel([{ itemId: 'milk', count: '9280' }]);
        collectionFilters.collections = { milk: 9280 };
        collectionFilters.sortMode = 'time-to-next-tier';

        collectionFilters._applySorting(catsEl);

        expect(tileFor(catsEl, 'milk').querySelector('.time-to-tier').textContent).toBe('30m');
    });

    test('switching back to the default clears the time badges', () => {
        mockDataManager.clientData = {
            actionDetailMap: {
                '/actions/milking/cow': { dropTable: [{ itemHrid: '/items/milk', count: 1, dropRate: 1 }] },
            },
        };
        const { catsEl } = buildPanel([{ itemId: 'milk', count: '9280' }]);
        collectionFilters.collections = { milk: 9280 };
        collectionFilters.sortMode = 'time-to-next-tier';
        collectionFilters._applySorting(catsEl);
        expect(catsEl.querySelector('.time-to-tier')).toBeTruthy();

        collectionFilters.sortMode = 'default';
        collectionFilters._applySorting(catsEl);

        expect(catsEl.querySelector('.time-to-tier')).toBeNull();
        expect(tileFor(catsEl, 'milk').style.order).toBe('');
        expect(tileFor(catsEl, 'milk').style.marginBottom).toBe('');
    });

    test('switching filters and favorites off clears a prior sort even though the sort row is gone', () => {
        // Badges-only mode takes the early-return path in _rerenderPanel, which never calls
        // _applySorting. A leftover inline `order` (and the time-sort margin/overflow) used to
        // survive with no controls left to reset them.
        mockDataManager.clientData = {
            actionDetailMap: {
                '/actions/milking/cow': { dropTable: [{ itemHrid: '/items/milk', count: 1, dropRate: 1 }] },
            },
        };
        const { panelEl, catsEl } = buildPanel([
            { itemId: 'milk', count: '9280' },
            { itemId: 'log', count: '5' },
        ]);
        collectionFilters.collections = { milk: 9280, log: 5 };
        collectionFilters.sortMode = 'time-to-next-tier';
        collectionFilters._applySorting(catsEl);
        expect(tileFor(catsEl, 'milk').style.order).toBe('0');
        expect(tileFor(catsEl, 'milk').querySelector('.time-to-tier')).toBeTruthy();

        collectionFilters._filtersEnabled = false;
        collectionFilters._favoritesEnabled = false;
        collectionFilters._rerenderPanel(panelEl);

        expect(tileFor(catsEl, 'milk').style.order).toBe('');
        expect(tileFor(catsEl, 'log').style.order).toBe('');
        expect(tileFor(catsEl, 'milk').style.marginBottom).toBe('');
        expect(tileFor(catsEl, 'milk').style.overflow).toBe('');
        expect(catsEl.querySelector('.time-to-tier')).toBeNull();
    });

    test('a produced item counts a whole crafting cycle, not a drop rate', () => {
        mockDataManager.clientData = {
            actionDetailMap: {
                '/actions/cheesesmithing/cheese_gauntlets': {
                    inputItems: [{ itemHrid: '/items/cheese', count: 6 }],
                    outputItems: [{ itemHrid: '/items/cheese_gauntlets', count: 2 }],
                },
            },
        };
        const { catsEl } = buildPanel([{ itemId: 'cheese_gauntlets', count: '9280' }]);
        collectionFilters.collections = { cheese_gauntlets: 9280 };
        collectionFilters.sortMode = 'time-to-next-tier';

        collectionFilters._applySorting(catsEl);

        // 2 per 10-second action = 720/hour, so 720 short is one hour
        expect(tileFor(catsEl, 'cheese_gauntlets').querySelector('.time-to-tier').textContent).toBe('1h 0m');
    });

    test('the chosen sort is remembered with the checkbox states', async () => {
        collectionFilters.sortMode = 'gold-cost';

        await collectionFilters._saveFlags();

        expect(store.collections.flags_market123.__sortMode).toBe('gold-cost');
        expect(store.collections.flags_market123['cf-c1-9']).toBe(true);
    });

    test('and comes back on the next load', async () => {
        store.collections.flags_market123 = { __sortMode: 'items-needed', 'cf-c1-9': false, 'no-such-flag': true };

        await collectionFilters._load();

        expect(collectionFilters.sortMode).toBe('items-needed');
        expect(flag('cf-c1-9').checked).toBe(false);
        expect(flag('cf-c10-79').checked).toBe(true); // untouched flags keep their default
    });

    test('the dropdown offers the four modes with the current one selected', () => {
        collectionFilters.sortMode = 'gold-cost';
        const { panelEl } = buildPanel([{ itemId: 'milk', count: '5' }]);

        collectionFilters._rerenderPanel(panelEl);

        const select = panelEl.querySelector('.cf-sort-select');
        expect([...select.options].map((o) => o.value)).toEqual([
            'default',
            'items-needed',
            'gold-cost',
            'time-to-next-tier',
        ]);
        expect(select.querySelectorAll('option[selected]')).toHaveLength(1);
        expect(select.querySelector('option[selected]').value).toBe('gold-cost');
    });
});

describe('the badge on a skilling tile', () => {
    /** The skilling grid shape, one tile per action. */
    function buildGrid(actionIds) {
        document.body.innerHTML = '';
        const grid = document.createElement('div');
        grid.className = 'SkillActionGrid_skillActionGrid__1tJFk';
        for (const actionId of actionIds) {
            const tile = document.createElement('div');
            tile.className = 'SkillAction_skillAction__1esCp';
            tile.innerHTML =
                `<svg><use href="/static/media/items_sprite.svg#${actionId}"></use></svg>` +
                `<div class="SkillAction_name__2VPXa">${actionId}</div>`;
            grid.appendChild(tile);
        }
        document.body.appendChild(grid);
        return grid;
    }

    const badgeIn = (grid, actionId) =>
        [...grid.querySelectorAll('.SkillAction_skillAction__1esCp')]
            .find((el) =>
                el
                    .querySelector('use')
                    .getAttribute('href')
                    .endsWith('#' + actionId)
            )
            ?.querySelector('.toolasha-cf.collection-badge');

    test('an action is badged with the count of what it produces', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-04T10:00:00Z'));
        collectionFilters.collections = { milk: 12_500, log: 5 };
        collectionFilters.collectionsLastUpdated = Date.parse('2026-08-04T08:00:00Z');
        const grid = buildGrid(['cow', 'tree']);

        collectionFilters._addSkillingBadges(grid);

        expect(badgeIn(grid, 'cow').textContent).toBe('12.5K');
        expect(badgeIn(grid, 'tree').textContent).toBe('5');
    });

    test('every cow and tree knows which item it makes', () => {
        collectionFilters.collections = { rainbow_milk: 3, arcane_log: 7 };
        const grid = buildGrid(['unicow', 'arcane_tree']);

        collectionFilters._addSkillingBadges(grid);

        expect(badgeIn(grid, 'unicow').textContent).toBe('3');
        expect(badgeIn(grid, 'arcane_tree').textContent).toBe('7');
    });

    test('the eternal cow and ancient tree are badged with the item they make', () => {
        // Both cards drop the tier below's item too, whose count belongs to that tier's own card
        collectionFilters.collections = { holy_milk: 190, eternal_milk: 4, arcane_log: 60, ancient_log: 9 };
        const grid = buildGrid(['eternal_holy_cow', 'ancient_arcane_tree']);

        collectionFilters._addSkillingBadges(grid);

        expect(badgeIn(grid, 'eternal_holy_cow').textContent).toBe('4');
        expect(badgeIn(grid, 'ancient_arcane_tree').textContent).toBe('9');
    });

    test('a tile reused for an action with no count loses the badge it had', () => {
        collectionFilters.collections = { holy_milk: 190 };
        const grid = buildGrid(['holy_cow']);
        collectionFilters._addSkillingBadges(grid);
        expect(badgeIn(grid, 'holy_cow').textContent).toBe('190');

        grid.querySelector('use').setAttribute('href', '/static/media/items_sprite.svg#eternal_holy_cow');
        collectionFilters._addSkillingBadges(grid);

        expect(badgeIn(grid, 'eternal_holy_cow')).toBeFalsy();
    });

    test('an action producing nothing you have collected gets no badge', () => {
        collectionFilters.collections = { milk: 10 };
        const grid = buildGrid(['cow', 'tree']);

        collectionFilters._addSkillingBadges(grid);

        expect(badgeIn(grid, 'cow')).toBeTruthy();
        expect(badgeIn(grid, 'tree')).toBeFalsy();
    });

    test('with nothing scanned yet, nothing is badged', () => {
        collectionFilters.collections = {};
        const grid = buildGrid(['cow']);

        collectionFilters._addSkillingBadges(grid);

        expect(badgeIn(grid, 'cow')).toBeFalsy();
    });

    test('the count decides the tier color', () => {
        collectionFilters.collections = { milk: 0, log: 500, birch_log: 12_500 };
        const grid = buildGrid(['cow', 'tree', 'birch_tree']);

        collectionFilters._addSkillingBadges(grid);

        expect(badgeIn(grid, 'cow').className).toContain('Collection_tierGray__279Mp');
        expect(badgeIn(grid, 'tree').className).toContain('Collection_tierBlue__3uYl-');
        expect(badgeIn(grid, 'birch_tree').className).toContain('Collection_tierRed__3dV_1');
    });

    test('a badge is replaced, not doubled, when the grid is redrawn', () => {
        collectionFilters.collections = { milk: 10 };
        const grid = buildGrid(['cow']);

        collectionFilters._addSkillingBadges(grid);
        collectionFilters.collections.milk = 20;
        collectionFilters._addSkillingBadges(grid);

        const tile = grid.querySelector('.SkillAction_skillAction__1esCp');
        expect(tile.querySelectorAll('.collection-badge')).toHaveLength(1);
        expect(badgeIn(grid, 'cow').textContent).toBe('20');
    });

    test('fresh data keeps the tier color, stale data overrides it', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-04T12:00:00Z'));

        collectionFilters.collectionsLastUpdated = Date.parse('2026-08-04T09:00:00Z'); // 3h
        expect(collectionFilters._getBadgeStalenessColor()).toBeNull();

        collectionFilters.collectionsLastUpdated = Date.parse('2026-08-04T04:00:00Z'); // 8h
        expect(collectionFilters._getBadgeStalenessColor()).toBe('#FFAA00');

        collectionFilters.collectionsLastUpdated = Date.parse('2026-08-03T12:00:00Z'); // 24h
        expect(collectionFilters._getBadgeStalenessColor()).toBe('#FF6600');

        collectionFilters.collectionsLastUpdated = null;
        expect(collectionFilters._getBadgeStalenessColor()).toBe('#999999');
    });

    test('the stale color is written onto the count, not the tier class', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-04T12:00:00Z'));
        collectionFilters.collections = { milk: 12_500 };
        collectionFilters.collectionsLastUpdated = Date.parse('2026-08-03T12:00:00Z');
        const grid = buildGrid(['cow']);

        collectionFilters._addSkillingBadges(grid);

        expect(badgeIn(grid, 'cow').className).toContain('Collection_tierRed__3dV_1');
        expect(badgeIn(grid, 'cow').querySelector('.Collection_count__3oj-t').style.color).toBeTruthy();
    });

    test('the tooltip says how much and how long ago', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-04T12:00:00Z'));
        collectionFilters.collectionsLastUpdated = Date.parse('2026-08-04T10:00:00Z');

        expect(collectionFilters._getBadgeStalenessTooltip(12_500)).toBe('12.5K collected — updated 2h 0m ago');
    });

    test('and says so plainly when there is nothing to report', () => {
        collectionFilters.collectionsLastUpdated = null;
        expect(collectionFilters._getBadgeStalenessTooltip(12_500)).toBe(
            'Collection data not yet loaded — visit Collections page to refresh'
        );
    });

    test('the count is abbreviated the way the game abbreviates it', () => {
        collectionFilters.collections = { milk: 9999, log: 10_000, birch_log: 1_500_000 };
        const grid = buildGrid(['cow', 'tree', 'birch_tree']);

        collectionFilters._addSkillingBadges(grid);

        expect(badgeIn(grid, 'cow').textContent).toBe('9999');
        expect(badgeIn(grid, 'tree').textContent).toBe('10K');
        expect(badgeIn(grid, 'birch_tree').textContent).toBe('1.50M');
    });
});

describe('the injected stylesheet', () => {
    test('every filter gets a hide rule, and the star styles come with favourites', async () => {
        await collectionFilters._load();

        collectionFilters._buildCSS();

        const css = document.getElementById('toolasha-cf-styles').textContent;
        expect(css).toContain('.AchievementsPanel_categories__34hno.toolasha-cf:not(.show-cf-c1-9)');
        expect(css).toContain('.show-favorite');
        expect(css).not.toContain(':not(.show-favorite)'); // favourites reveal, they do not hide
    });

    test('with favourites off, no star styles are injected', async () => {
        collectionFilters._favoritesEnabled = false;
        await collectionFilters._load();

        collectionFilters._buildCSS();

        expect(document.getElementById('toolasha-cf-styles').textContent).not.toContain('.toolasha-cf.star');
    });

    test('rebuilding replaces the sheet rather than adding another', () => {
        collectionFilters._buildCSS();
        collectionFilters._buildCSS();

        expect(document.querySelectorAll('#toolasha-cf-styles')).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------------
// The stored state surviving a read that cannot be made
// ---------------------------------------------------------------------------

describe('the favourites survive a read that cannot be made', () => {
    test('a load while storage is unreadable keeps what is in hand instead of blanking it', async () => {
        store.collections.favorites_market123 = { '/items/milk': true };
        await collectionFilters._load();
        collectionFilters.favorites['/items/log'] = true;

        store.unavailable = true;
        await collectionFilters._load();

        expect(collectionFilters.favorites).toEqual({ '/items/milk': true, '/items/log': true });
        expect(store.collections.favorites_market123).toEqual({ '/items/milk': true });
    });

    test('a save while storage is unreadable is skipped, and lands once it is back', async () => {
        store.collections.favorites_market123 = { '/items/milk': true };
        store.unavailable = true;
        await collectionFilters._load();
        collectionFilters.favorites['/items/log'] = true;

        await collectionFilters._saveFavorites();
        expect(store.collections.favorites_market123).toEqual({ '/items/milk': true });

        store.unavailable = false;
        await collectionFilters._saveFavorites();
        // Never read back, so the stored star is kept alongside the new one
        expect(store.collections.favorites_market123).toEqual({ '/items/milk': true, '/items/log': true });
    });

    test('once read back, an un-starring sticks', async () => {
        store.collections.favorites_market123 = { '/items/milk': true, '/items/log': true };
        await collectionFilters._load();
        delete collectionFilters.favorites['/items/milk'];

        await collectionFilters._saveFavorites();
        expect(store.collections.favorites_market123).toEqual({ '/items/log': true });
    });

    test('another character’s favourites never stand in for this one’s, readable or not', async () => {
        store.collections.favorites_market123 = { '/items/milk': true };
        await collectionFilters._load();

        mockDataManager.characterId = 'iron456';
        store.unavailable = true;
        await collectionFilters._load();
        expect(collectionFilters.favorites).toEqual({});

        store.unavailable = false;
        collectionFilters.favorites['/items/log'] = true;
        await collectionFilters._saveFavorites();
        expect(store.collections.favorites_iron456).toEqual({ '/items/log': true });
        expect(store.collections.favorites_market123).toEqual({ '/items/milk': true });
    });

    test('a load settling after a switch does not apply the departing character’s filters', async () => {
        store.collections.flags_market123 = { 'cf-c1-9': true, __sortMode: 'gold-cost' };
        store.collections.showUncollected_market123 = true;
        collectionFilters.sortMode = 'default';
        collectionFilters.showUncollected = false;

        // Every read was issued under market123; the player is on the iron cow
        // by the time they land
        store.onRead = () => {
            mockDataManager.characterId = 'iron456';
            store.onRead = null;
        };

        await collectionFilters._load();

        // Applying them would show the iron cow the market character's
        // checkboxes and sort mode — and the first toggle files that mix under
        // the iron cow's own keys
        expect(collectionFilters.sortMode).toBe('default');
        expect(collectionFilters.showUncollected).toBe(false);
    });

    test('the flag states and scanned counts are kept the same way', async () => {
        store.collections.flags_market123 = { 'cf-c1-9': true, __sortMode: 'gold-cost' };
        store.collections.collections_market123 = { '/items/milk': 12 };
        await collectionFilters._load();
        expect(collectionFilters.sortMode).toBe('gold-cost');
        expect(collectionFilters.collections).toEqual({ '/items/milk': 12 });

        store.unavailable = true;
        await collectionFilters._load();
        expect(collectionFilters.flags.find((f) => f.className === 'cf-c1-9').checked).toBe(true);
        expect(collectionFilters.collections).toEqual({ '/items/milk': 12 });

        collectionFilters.collections['/items/log'] = 3;
        await collectionFilters._saveCollections();
        expect(store.collections.collections_market123).toEqual({ '/items/milk': 12 });
        store.unavailable = false;
        await collectionFilters._saveCollections();
        expect(store.collections.collections_market123).toEqual({ '/items/milk': 12, '/items/log': 3 });
    });
});

describe('skilling badges alone, with filters and favourites both off', () => {
    afterEach(() => {
        collectionFilters.disable();
    });

    test('initialize() does not early-return', async () => {
        mockConfig.settings = {
            collectionFilters: false,
            collectionFavorites: false,
            collectionFilters_skillingBadges: true,
        };
        collectionFilters.isInitialized = false;

        await collectionFilters.initialize();

        expect(collectionFilters.isInitialized).toBe(true);
        expect(collectionFilters._filtersEnabled).toBe(false);
        expect(collectionFilters._favoritesEnabled).toBe(false);
    });

    test('a skilling tile is still badged with its collected count', async () => {
        mockConfig.settings = {
            collectionFilters: false,
            collectionFavorites: false,
            collectionFilters_skillingBadges: true,
        };
        collectionFilters.isInitialized = false;
        await collectionFilters.initialize();
        collectionFilters.collections = { milk: 12 };

        document.body.innerHTML = '';
        const grid = document.createElement('div');
        grid.className = 'SkillActionGrid_skillActionGrid__1tJFk';
        grid.innerHTML =
            '<div class="SkillAction_skillAction__1esCp">' +
            '<svg><use href="/static/media/items_sprite.svg#cow"></use></svg>' +
            '<div class="SkillAction_name__2VPXa">cow</div></div>';
        document.body.appendChild(grid);

        collectionFilters._addSkillingBadges(grid);

        const badge = grid.querySelector('.toolasha-cf.collection-badge');
        expect(badge?.textContent).toBe('12');
    });
});

describe('each setting keeps to its own part', () => {
    afterEach(() => {
        collectionFilters.disable();
        collectionFilters.sortMode = 'default';
    });

    /** A skilling grid with one tile the badge pass recognizes */
    const buildGrid = () => {
        document.body.innerHTML = '';
        const grid = document.createElement('div');
        grid.className = 'SkillActionGrid_skillActionGrid__1tJFk';
        grid.innerHTML =
            '<div class="SkillAction_skillAction__1esCp">' +
            '<svg><use href="/static/media/items_sprite.svg#cow"></use></svg>' +
            '<div class="SkillAction_name__2VPXa">cow</div></div>';
        document.body.appendChild(grid);
        return grid;
    };

    test('badges switched off with filters still on are not drawn on the next skilling grid', async () => {
        mockConfig.settings = {
            collectionFilters: true,
            collectionFavorites: false,
            collectionFilters_skillingBadges: true,
        };
        collectionFilters.isInitialized = false;
        await collectionFilters.initialize();
        collectionFilters.collections = { milk: 12 };
        const onGrid = mockObserver.handlers.get('CollectionFilters-skilling');
        expect(onGrid).toBeTypeOf('function');

        mockConfig.settings.collectionFilters_skillingBadges = false;
        const grid = buildGrid();
        onGrid(grid);

        expect(grid.querySelector('.toolasha-cf.collection-badge')).toBeNull();
    });

    test('badges alone scan the counts but draw no controls and keep the game order', async () => {
        mockConfig.settings = {
            collectionFilters: false,
            collectionFavorites: false,
            collectionFilters_skillingBadges: true,
        };
        collectionFilters.isInitialized = false;
        await collectionFilters.initialize();
        // A sort order saved while filters were on
        collectionFilters.sortMode = 'items-needed';

        const { panelEl, catsEl } = buildPanel([
            { itemId: 'milk', count: '500' },
            { itemId: 'log', count: '5' },
        ]);
        collectionFilters._rerenderPanel(panelEl);

        expect(collectionFilters.collections).toEqual({ milk: 500, log: 5 });
        expect(panelEl.querySelector('.toolasha-cf')).toBeNull();
        const order = [...catsEl.children].map((el) => el.querySelector('use').getAttribute('href').split('#')[1]);
        expect(order).toEqual(['milk', 'log']);
    });
});

describe('failed legacy collection migration', () => {
    test('a rejected copy must not delete the only saved favorites', async () => {
        const favorites = { '/items/milk': true, '/items/log': true };
        store.collections['favorites:market123'] = favorites;
        store.failWrite = 'favorites_market123';
        await collectionFilters._renameLegacyKeys();
        expect(store.collections['favorites:market123']).toEqual(favorites);
        expect(store.collections.legacyKeysRenamed_market123).toBeUndefined();
    });

    test('an unreadable batch must not retire the migration as empty', async () => {
        store.collections['favorites:market123'] = { '/items/milk': true };
        store.failRead = true;
        await collectionFilters._renameLegacyKeys();
        expect(store.collections.legacyKeysRenamed_market123).toBeUndefined();
        expect(store.collections['favorites:market123']).toEqual({ '/items/milk': true });
    });

    test('a rejected source deletion must not stamp completion', async () => {
        store.collections['favorites:market123'] = { '/items/milk': true };
        store.failDelete = 'favorites:market123';
        await collectionFilters._renameLegacyKeys();
        expect(store.collections.legacyKeysRenamed_market123).toBeUndefined();
        expect(store.collections.favorites_market123).toEqual({ '/items/milk': true });
    });
});

describe('legacy migration recovery and edit safety', () => {
    test.each([
        ['flags', { 'cf-c1-9': false, __sortMode: 'gold-cost' }],
        ['favorites', { milk: true, log: true, cheese: true }],
        ['collections', { milk: 12, log: 30, cheese: 0 }],
        ['showUncollected', false],
        ['collectionsUpdatedAt', 1700],
    ])('retries a failed %s copy in the same session', async (base, value) => {
        const legacy = `${base}:market123`;
        const current = `${base}_market123`;
        store.collections[legacy] = value;
        store.failWrite = current;

        await collectionFilters._load();

        expect(store.collections[legacy]).toEqual(value);
        expect(collectionFilters._renamedFor).not.toBe('market123');
        expect(collectionFilters._migrationBlocked()).toBe(true);
        store.failWrite = null;
        await collectionFilters._load();

        expect(store.collections[current]).toEqual(value);
        expect(store.collections[legacy]).toBeUndefined();
        expect(store.collections.legacyKeysRenamed_market123).toBe(true);
        expect(collectionFilters._migrationBlocked()).toBe(false);
    });

    test('a failed migration batch stays pending even when the marker batch is readable', async () => {
        store.collections['favorites:market123'] = { milk: true };
        store.failBatchKey = 'favorites:market123';

        await collectionFilters._load();

        expect(store.collections.legacyKeysRenamed_market123).toBeUndefined();
        expect(collectionFilters._renamedFor).not.toBe('market123');
        store.failBatchKey = null;
        await collectionFilters._load();
        expect(collectionFilters.favorites).toEqual({ milk: true });
    });

    test('a rejected completion marker is retried without resurrecting old favorites', async () => {
        store.collections['favorites:market123'] = { milk: true };
        store.failWrite = 'legacyKeysRenamed_market123';

        await collectionFilters._load();

        expect(collectionFilters._renamedFor).not.toBe('market123');
        expect(store.collections.favorites_market123).toEqual({ milk: true });
        // A different tab edits the successfully copied destination before retry.
        store.collections.favorites_market123 = { log: true };
        store.failWrite = null;
        await collectionFilters._load();
        expect(collectionFilters.favorites).toEqual({ log: true });
        expect(store.collections.legacyKeysRenamed_market123).toBe(true);
    });

    test('failed source cleanup retries without overwriting a destination edited in between', async () => {
        store.collections['favorites:market123'] = { milk: true };
        store.failDelete = 'favorites:market123';
        await collectionFilters._load();
        store.collections.favorites_market123 = { log: true };
        store.failDelete = null;

        await collectionFilters._load();

        expect(collectionFilters.favorites).toEqual({ log: true });
        expect(store.collections['favorites:market123']).toBeUndefined();
        expect(store.collections.legacyKeysRenamed_market123).toBe(true);
    });

    test('a failed migration does not create editable defaults or scan over legacy counts', async () => {
        const favorites = { milk: true, log: true, cheese: true };
        const counts = { milk: 12, log: 30, cheese: 90 };
        store.collections['favorites:market123'] = favorites;
        store.collections['collections:market123'] = counts;
        store.failWrite = 'favorites_market123';
        const { panelEl, catsEl } = buildPanel([{ itemId: 'milk', count: '12' }]);
        await collectionFilters._load();

        collectionFilters._rerenderPanel(panelEl);
        await collectionFilters.records.collections.flushed();

        expect(panelEl.querySelector('.cf-sort-select')).toBeNull();
        expect(catsEl.querySelector('.star')).toBeNull();
        expect(store.collections.collections_market123).toEqual(counts);
        expect(store.collections['favorites:market123']).toEqual(favorites);
        store.failWrite = null;
        // Let the refused panel retry finish before visiting it again.
        await vi.waitFor(() => expect(collectionFilters._panelLoadRetry).toBeNull());
        collectionFilters._rerenderPanel(panelEl);
        await vi.waitFor(() => expect(panelEl.parentElement.querySelector('.star')).not.toBeNull());
        expect(collectionFilters.favorites).toEqual(favorites);
        expect(collectionFilters.collections).toEqual(counts);
    });

    test('a save after recovery merges with the migrated favorites instead of an empty load', async () => {
        store.collections['favorites:market123'] = { milk: true, log: true };
        store.failWrite = 'favorites_market123';
        await collectionFilters._load();
        collectionFilters.favorites.cheese = true;
        // This is an already-issued save, not a new UI edit; controls remain gated.
        await collectionFilters._saveFavorites();
        store.failWrite = null;
        await collectionFilters._saveFavorites();

        expect(store.collections.favorites_market123).toEqual({ milk: true, log: true, cheese: true });
        expect(store.collections['favorites:market123']).toBeUndefined();
    });

    test('a destination created after the batch read wins over the legacy snapshot', async () => {
        store.collections['favorites:market123'] = { milk: true };
        store.collections['showUncollected:market123'] = true;
        store.onWrite = (key) => {
            if (key === 'favorites_market123') store.collections[key] = { log: true };
            if (key === 'showUncollected_market123') store.collections[key] = false;
        };

        await collectionFilters._load();

        expect(collectionFilters.favorites).toEqual({ log: true });
        expect(collectionFilters.showUncollected).toBe(false);
        expect(store.collections.favorites_market123).toEqual({ log: true });
        expect(store.collections.showUncollected_market123).toBe(false);
    });

    test('a switch while the copy is settling leaves cleanup and completion for the owner', async () => {
        store.collections['favorites:market123'] = { milk: true };
        store.collections['favorites:iron456'] = { log: true };
        store.onWrite = (key) => {
            if (key === 'favorites_market123') mockDataManager.characterId = 'iron456';
        };

        await collectionFilters._load();

        expect(store.collections['favorites:market123']).toEqual({ milk: true });
        expect(store.collections['favorites:iron456']).toEqual({ log: true });
        expect(store.collections.legacyKeysRenamed_market123).toBeUndefined();
        expect(store.collections.favorites_iron456).toBeUndefined();
        store.onWrite = null;
        store.onProbe = null;
        mockDataManager.characterId = 'market123';
        await collectionFilters._load();
        expect(collectionFilters.favorites).toEqual({ milk: true });
        expect(store.collections['favorites:market123']).toBeUndefined();
    });

    test('existing controls cannot mutate favorites while the migration is unresolved', async () => {
        const { panelEl, catsEl } = buildPanel([{ itemId: 'milk', count: '12' }]);
        collectionFilters._rerenderPanel(panelEl);
        await collectionFilters.records.collections.flushed();
        store.collections['favorites:market123'] = { milk: true };
        store.failWrite = 'favorites_market123';
        await collectionFilters._load();

        catsEl.querySelector('.star').click();

        expect(collectionFilters.favorites).toEqual({});
        expect(store.collections.favorites_market123).toBeUndefined();
        expect(store.collections['favorites:market123']).toEqual({ milk: true });
    });
});

describe('overlapping collection reloads', () => {
    test('a superseded load cannot put its held flags back over a newer retry', async () => {
        store.collections.flags_market123 = { 'cf-c1-9': true, __sortMode: 'gold-cost' };
        await collectionFilters._load();
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        let started;
        const reading = new Promise((resolve) => {
            started = resolve;
        });
        store.onProbe = (key) => {
            if (key !== 'flags_market123') return;
            store.onProbe = null;
            started();
            return gate;
        };
        const older = collectionFilters._load();
        await reading;
        store.collections.flags_market123 = { 'cf-c1-9': false, __sortMode: 'items-needed' };
        await collectionFilters._load();
        release();
        await older;

        expect(collectionFilters.flags.find((flag) => flag.className === 'cf-c1-9').checked).toBe(false);
        expect(collectionFilters.sortMode).toBe('items-needed');
        await collectionFilters._saveFlags();
        expect(store.collections.flags_market123.__sortMode).toBe('items-needed');
    });
});

describe('isolated collection record loads', () => {
    test.each([0, 1, 2, 3, 4, 5, 6, 7, 8])(
        'an old load cannot trust an empty replacement at microtask offset %i',
        async (hops) => {
            store.collections.favorites_market123 = { milk: true };
            store.collections.legacyKeysRenamed_market123 = true;
            collectionFilters._renamedFor = 'market123';
            collectionFilters._migrationBlockedFor = null;
            let later;
            let started;
            const reading = new Promise((resolve) => {
                started = resolve;
            });
            const original = mockStorage.tryGet;
            const spy = vi.spyOn(mockStorage, 'tryGet').mockImplementation(async (key, name) => {
                const result = await original(key, name);
                if (key === 'favorites_market123') {
                    spy.mockRestore();
                    const reload = (remaining) => {
                        if (remaining) {
                            queueMicrotask(() => reload(remaining - 1));
                            return;
                        }
                        store.failRead = true;
                        later = collectionFilters._load();
                        started();
                    };
                    queueMicrotask(() => reload(hops));
                }
                return result;
            });
            await collectionFilters._load();
            await reading;
            await later;
            store.failRead = false;
            collectionFilters.favorites.log = true;
            await collectionFilters._saveFavorites();

            expect(store.collections.favorites_market123).toEqual({ milk: true, log: true });
        }
    );
});

test('an issued save keeps its untrusted record if a full reload wins migration recovery', async () => {
    store.collections['favorites:market123'] = { milk: true, log: true };
    store.failWrite = 'favorites_market123';
    await collectionFilters._load();
    collectionFilters.favorites.cheese = true;
    store.failWrite = null;
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const original = mockStorage.tryGetMany;
    let first = true;
    const spy = vi.spyOn(mockStorage, 'tryGetMany').mockImplementation(async (...args) => {
        if (first) {
            first = false;
            await gate;
        }
        return original(...args);
    });
    const save = collectionFilters._saveFavorites();
    await collectionFilters._load();
    release();
    try {
        await save;
    } finally {
        spy.mockRestore();
    }

    expect(store.collections.favorites_market123).toEqual({ milk: true, log: true, cheese: true });
});

test('a failed migration after switching characters does not retain prior display settings', async () => {
    store.collections.flags_market123 = { __sortMode: 'gold-cost' };
    store.collections.collectionsUpdatedAt_market123 = Date.now();
    store.collections.showUncollected_market123 = true;
    await collectionFilters._load();
    mockDataManager.characterId = 'iron456';
    store.collections['favorites:iron456'] = { milk: true };
    store.failWrite = 'favorites_iron456';

    await collectionFilters._load();

    expect(collectionFilters.sortMode).toBe('default');
    expect(collectionFilters.showUncollected).toBe(false);
    expect(collectionFilters.collectionsLastUpdated).toBeNull();
    expect(collectionFilters._getBadgeStalenessTooltip(0)).toContain('not yet loaded');
});

test('a queued save stays with its departing character after load handles are replaced', async () => {
    store.collections.favorites_market123 = { milk: true };
    await collectionFilters._load();
    collectionFilters.favorites.log = true;
    const saving = collectionFilters._saveFavorites();
    mockDataManager.characterId = 'iron456';
    const loading = collectionFilters._load();
    await Promise.all([saving, loading]);

    expect(store.collections.favorites_iron456).toBeUndefined();
    expect(store.collections.favorites_market123).toEqual({ milk: true, log: true });
});

test('an item two gathering actions drop is credited to the action that yields the most of it', () => {
    // The level-100 action lists first (the survey's key order) and drops Holy Milk once per roll
    mockDataManager.clientData = {
        actionDetailMap: {
            '/actions/milking/eternal_holy_cow': {
                baseTimeCost: 45e9,
                levelRequirement: { level: 100 },
                dropTable: [
                    { itemHrid: '/items/holy_milk', dropRate: 1, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/eternal_milk', dropRate: 0.1, minCount: 1, maxCount: 1 },
                ],
            },
            '/actions/milking/holy_cow': {
                baseTimeCost: 30e9,
                levelRequirement: { level: 80 },
                dropTable: [{ itemHrid: '/items/holy_milk', dropRate: 1, minCount: 1, maxCount: 3 }],
            },
        },
    };

    collectionFilters._buildItemActionCache();

    expect(collectionFilters.itemActionCache.holy_milk.actionDetails.levelRequirement.level).toBe(80);
    // An item only one action drops is unaffected
    expect(collectionFilters.itemActionCache.eternal_milk.actionDetails.levelRequirement.level).toBe(100);
});

test('the item -> action cache is rebuilt for a new copy of the game data (a game patch)', () => {
    mockDataManager.clientData = {
        actionDetailMap: {
            '/actions/milking/cow': {
                baseTimeCost: 10e9,
                dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 1 }],
            },
        },
    };
    collectionFilters._buildItemActionCache();
    expect(collectionFilters.itemActionCache.dragon_milk).toBeUndefined();

    mockDataManager.clientData = {
        actionDetailMap: {
            ...mockDataManager.clientData.actionDetailMap,
            '/actions/milking/dragon': {
                baseTimeCost: 10e9,
                dropTable: [{ itemHrid: '/items/dragon_milk', dropRate: 1, minCount: 1, maxCount: 1 }],
            },
        },
    };
    collectionFilters._buildItemActionCache();

    expect(collectionFilters.itemActionCache.dragon_milk.source).toBe('dropTable');
    expect(collectionFilters.itemActionCache.milk.source).toBe('dropTable');
});

describe('items per hour with the talisman Abundance line', () => {
    const gather = (context) => {
        mockEfficiency.context = { actionTime: 10, efficiencyMultiplier: 1.5, totalGathering: 0.2, ...context };
        collectionFilters.itemActionCache = {
            '/items/log': {
                actionDetails: { dropTable: [{ itemHrid: '/items/log', dropRate: 0.5, minCount: 2, maxCount: 4 }] },
                outputIndex: 0,
                source: 'dropTable',
            },
        };
        return collectionFilters._getEffectiveItemsPerHour('/items/log');
    };

    test('absent (or missing) leaves the rate as it was', () => {
        const bare = (3600 / 10) * 1.5 * 1.2 * (3 * 0.5);
        expect(gather({})).toBeCloseTo(bare, 9);
        expect(gather({ abundance: 0 })).toBeCloseTo(bare, 9);
    });

    test('multiplies the gathered amount by (1 + 2 x chance), beside the gathering quantity', () => {
        expect(gather({ abundance: 0.04 })).toBeCloseTo((3600 / 10) * 1.5 * 1.2 * 1.08 * 1.5, 9);
    });
});

describe('items per hour for a produced item', () => {
    const COOK = {
        type: '/action_types/cooking',
        inputItems: [{ itemHrid: '/items/egg', count: 2 }],
        outputItems: [{ itemHrid: '/items/donut', count: 1 }],
    };
    const produce = (context, actionDetails = COOK) => {
        mockEfficiency.calls = [];
        mockEfficiency.context = { actionTime: 10, efficiencyMultiplier: 1.5, totalGathering: 0, ...context };
        collectionFilters.itemActionCache = {
            donut: { actionDetails, outputIndex: 0, source: 'outputItems' },
        };
        return collectionFilters._getEffectiveItemsPerHour('donut');
    };

    afterEach(() => {
        mockEfficiency.community = {};
    });

    test('the community Production Efficiency buff reaches the efficiency it is computed with', () => {
        mockEfficiency.community = { '/action_types/cooking': 14.5 };
        produce({});
        expect(mockEfficiency.calls.at(-1)).toMatchObject({ isProduction: true, communityEfficiency: 14.5 });
    });

    test('a gathered item asks for no community production efficiency', () => {
        mockEfficiency.community = { '/action_types/milking': 14.5 };
        mockEfficiency.calls = [];
        collectionFilters.itemActionCache = {
            milk: {
                actionDetails: {
                    type: '/action_types/milking',
                    dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 1 }],
                },
                outputIndex: 0,
                source: 'dropTable',
            },
        };
        collectionFilters._getEffectiveItemsPerHour('milk');
        expect(mockEfficiency.calls.at(-1)).toMatchObject({ isProduction: false, communityEfficiency: 0 });
    });

    test("Gourmet's extra copies count as items made", () => {
        expect(produce({ gourmetBonus: 0.12 })).toBeCloseTo(360 * 1.5 * 1.12, 9);
        expect(produce({})).toBeCloseTo(360 * 1.5, 9);
    });

    test('an action is never faster than the game minimum of 3 seconds', () => {
        // 2 s from the speed bonuses still completes 1,200 times an hour, not 1,800
        expect(produce({ actionTime: 2, efficiencyMultiplier: 1 })).toBeCloseTo(1200, 9);
    });
});

describe('a page drawn before the game has sent its counts', () => {
    const handlers = new Map();
    const ZEROS = [
        { itemId: 'milk', count: '0' },
        { itemId: 'log', count: '0' },
    ];
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

    /** The game's message, as the data manager passes it on */
    const send = (rows) => {
        mockDataManager.getCharacterCollections = () => rows;
        for (const handler of handlers.get('collections_updated') ?? []) handler({ collections: rows });
    };

    beforeEach(async () => {
        handlers.clear();
        mockDataManager.on = (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        mockDataManager.off = (event, handler) =>
            handlers.set(
                event,
                (handlers.get(event) ?? []).filter((h) => h !== handler)
            );
        store.collections = { collections_market123: { milk: 100 }, collectionsUpdatedAt_market123: 1000 };
        collectionFilters.isInitialized = false;
        await collectionFilters.initialize();
        store.transactions = [];
    });

    afterEach(() => {
        collectionFilters.disable();
        mockDataManager.on = () => {};
        mockDataManager.off = () => {};
        delete mockDataManager.getCharacterCollections;
        delete mockDataManager.characterCollectionsAt;
    });

    test('its zeros replace no known count and are not called fresh', async () => {
        const { panelEl, catsEl } = buildPanel(ZEROS);

        collectionFilters._rerenderPanel(panelEl);
        await settle();

        expect(collectionFilters.collections.milk).toBe(100);
        expect(tileFor(catsEl, 'milk').classList.contains('cf-c100-799')).toBe(true);
        expect(store.collections.collections_market123).toEqual({ milk: 100 });
        expect(store.collections.collectionsUpdatedAt_market123).toBe(1000);
    });

    test('the exact counts are taken from the message, saved, and drawn on a skilling grid already open', async () => {
        const { panelEl } = buildPanel(ZEROS);
        collectionFilters._rerenderPanel(panelEl);
        const grid = document.createElement('div');
        grid.className = 'SkillActionGrid_skillActionGrid__1tJFk';
        grid.innerHTML =
            '<div class="SkillAction_skillAction__1esCp"><svg><use href="/s.svg#cow"></use></svg>' +
            '<div class="SkillAction_name__2VPXa">Cow</div></div>';
        document.body.appendChild(grid);

        send([
            { itemHrid: '/items/milk', count: 565_924, enhancementData: '{}' },
            { itemHrid: '/items/log', count: 0, enhancementData: '{"1":3}' },
        ]);
        await settle();

        expect(grid.querySelector('.collection-badge').textContent).toBe('565.9K');
        expect(store.collections.collections_market123.milk).toBe(565_924);
        expect(store.collections.collectionsUpdatedAt_market123).toBeGreaterThan(1000);
    });

    test('the open page is filtered again by the counts that arrived', async () => {
        const { panelEl, catsEl } = buildPanel(ZEROS);
        const tab = document.createElement('div');
        tab.className = 'TabPanel_tabPanel__tXMJF';
        const page = panelEl.closest('.AchievementsPanel_collections__qA6CY') ?? panelEl.parentElement;
        page.classList.add('AchievementsPanel_collections__qA6CY');
        page.replaceWith(tab);
        tab.appendChild(page);
        collectionFilters._rerenderPanel(panelEl);

        send([{ itemHrid: '/items/log', count: 5, enhancementData: '{}' }]);
        await settle();

        expect(tileFor(catsEl, 'log').classList.contains('cf-c1-9')).toBe(true);
    });

    test('counts sent before another device synced later ones do not roll them back on the next load', async () => {
        const { panelEl } = buildPanel([
            { itemId: 'milk', count: '0' },
            { itemId: 'log', count: '7' },
        ]);
        send([{ itemHrid: '/items/milk', count: 400, enhancementData: '{}' }]);
        await settle();
        store.collections = { collections_market123: { milk: 500 }, collectionsUpdatedAt_market123: 9000 };
        mockDataManager.characterCollectionsAt = 5000;

        await collectionFilters._load();
        expect(collectionFilters.collections.milk).toBe(500);
        expect(collectionFilters.collectionsLastUpdated).toBe(9000);

        collectionFilters._rerenderPanel(panelEl);
        await settle();
        expect(store.collections.collections_market123).toMatchObject({ milk: 500, log: 7 });
    });

    test('a load after a reconnect dates the counts by their message, not by the load', async () => {
        mockDataManager.getCharacterCollections = () => [
            { itemHrid: '/items/milk', count: 400, enhancementData: '{}' },
        ];
        mockDataManager.characterCollectionsAt = 5000;

        await collectionFilters._load();

        expect(collectionFilters.collections.milk).toBe(400);
        expect(collectionFilters.collectionsLastUpdated).toBe(5000);
    });

    test('counts that could not be saved are not stamped as fresh', async () => {
        const save = vi.spyOn(collectionFilters, '_saveCollections').mockResolvedValue(false);
        send([{ itemHrid: '/items/milk', count: 400, enhancementData: '{}' }]);
        await settle();
        save.mockRestore();

        expect(store.collections.collectionsUpdatedAt_market123).toBe(1000);
    });

    test('switched off, a later message changes nothing', async () => {
        collectionFilters.disable();
        send([{ itemHrid: '/items/milk', count: 900, enhancementData: '{}' }]);
        await settle();

        expect(store.collections.collections_market123).toEqual({ milk: 100 });
    });
});
