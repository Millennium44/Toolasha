/**
 * @vitest-environment happy-dom
 *
 * Trade History and the Trade Ledger start beside the features that show them, so the player can see those
 * features before the two records have been read. Started here by the real registry with the reads held open:
 * what is not read yet must say so (or draw later), never pass for a record with nothing in it.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({
    characterId: 'char1',
    on: true,
    gates: new Map(),
    failing: new Set(),
    stored: new Map(),
    handlers: new Map(),
    lastBook: null,
    csv: null,
    log: [],
}));
const bus = vi.hoisted(() => ({
    on: (event, handler) => world.handlers.set(event, [...(world.handlers.get(event) || []), handler]),
    off: (event, handler) =>
        world.handlers.set(
            event,
            (world.handlers.get(event) || []).filter((entry) => entry !== handler)
        ),
    emit: (event, data) => Promise.all((world.handlers.get(event) || []).map((handler) => handler(data))),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => world.on,
        isFeatureEnabled: () => world.on,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
        onSettingsLoaded: () => () => {},
        clearSettingsCache: () => {},
        loadSettings: async () => {},
        applyColorSettings: () => {},
        Z_MODAL: 1000,
        COLOR_PROFIT: 'green',
        COLOR_LOSS: 'red',
    },
}));
vi.mock('../../core/storage.js', () => {
    const tryGet = async (key) => {
        await world.gates.get(key);
        if (world.failing.has(key)) return null;
        return world.stored.has(key)
            ? { found: true, value: structuredClone(world.stored.get(key)) }
            : { found: false, value: null };
    };
    const get = async (key, _store, fallback = null) => (await tryGet(key))?.value ?? fallback;
    const tryGetAllKeys = async () => (world.failing.has('*keys') ? null : [...world.stored.keys()]);
    const write = async (key, value) => {
        world.stored.set(key, structuredClone(value));
        return true;
    };
    return {
        default: {
            get,
            getJSON: get,
            tryGet,
            tryGetAllKeys,
            getAllKeys: async () => (await tryGetAllKeys()) || [],
            set: write,
            setJSON: write,
            delete: async (key) => world.stored.delete(key),
            putAll: async (_store, entries) => {
                for (const [key, value] of Object.entries(entries)) world.stored.set(key, value);
                return Object.keys(entries).length;
            },
            update: async (key, change) => {
                const value = change(world.stored.get(key) ?? null);
                world.stored.set(key, value);
                return { value };
            },
            isQuotaExceeded: () => false,
            onBeforeTeardown: () => {},
        },
    };
});
vi.mock('../../core/data-manager.js', () => ({
    default: {
        ...bus,
        characterData: null,
        getCurrentCharacterId: () => world.characterId,
        getCurrentCharacterName: () => world.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        getIsCharacterSwitching: () => false,
        getMarketListings: () => [],
        getLastOrderBooks: () => world.lastBook,
        getItemDetails: (hrid) => ({ name: hrid.split('/').pop() }),
        getInitClientData: () => ({ itemDetailMap: {} }),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, register: () => () => {}, onReady: () => () => {} },
}));
vi.mock('./listing-markers.js', () => ({
    default: { onChange: () => () => {}, all: () => [] },
    markerStateFor: () => null,
}));
vi.mock('./estimated-listing-age.js', () => ({
    default: {
        personalListings: async () => world.log,
        allPersonalListingsDetailed: async () => ({ listings: world.log, archiveReadable: true }),
        markActiveListings: async () => {},
        cachedTopOfBook: () => null,
    },
}));
vi.mock('./mooket/market-price-store.js', () => ({ default: { get: () => null } }));
vi.mock('./marketplace-shortcuts.js', () => ({ default: {} }));
vi.mock('../../utils/csv-export.js', async (importOriginal) => ({
    ...(await importOriginal()),
    downloadCsv: (name, text) => {
        Object.assign(world, { csv: text, csvName: name });
    },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    clampPanelToViewport: () => null,
    saveCollapsed: () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
}));

const { default: featureRegistry } = await import('../../core/feature-registry.js');
const { registeredCommands } = await import('../../utils/command-registry.js');
const { default: tradeHistory } = await import('./trade-history.js');
const { default: ledgerStore } = await import('./trade-ledger-store.js');
const { default: ledgerView } = await import('./trade-ledger-view.js');
const { default: historyDisplay } = await import('./trade-history-display.js');
const { default: historyViewer } = await import('./market-history-viewer.js');

const NOTHING_TRADED = 'No fills recorded yet';
const HISTORY_READ = 'tradeHistory_char1';
/** The last read of a ledger load, and the first */
const LEDGER_READ = 'tradeLedgerState_char1';
const LEDGER_FIRST_READ = 'tradeLedgerRecordsSplit_char1';
const T = Date.UTC(2026, 0, 2, 12);
const BUCKET = '2026-01-02';
const DAY_BEFORE = '2026-01-01';

const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const releases = [];
/** Hold the read of `key` open; the returned function lets it answer */
function hold(key) {
    const { promise, resolve } = Promise.withResolvers();
    world.gates.set(key, promise);
    releases.push(resolve);
    return async () => {
        world.gates.delete(key);
        resolve();
        await settle();
    };
}

const fill = (item, listingId) => ({
    t: T + listingId,
    itemHrid: `/items/${item}`,
    enhancementLevel: 0,
    side: 'sell',
    quantity: 5,
    price: 100,
    coins: 475,
    listingId,
});
const book = (item) => ({
    marketItemOrderBooks: {
        itemHrid: `/items/${item}`,
        orderBooks: [{ asks: [{ price: 590 }], bids: [{ price: 580 }] }],
    },
});
const push = (item) => {
    world.lastBook = book(item);
    return bus.emit('market_item_order_books_updated', world.lastBook);
};
const chip = () => document.querySelector('.mwi-trade-history')?.textContent ?? null;
const ledger = () => document.querySelector('.mwi-trade-ledger-modal')?.textContent ?? '';
const openLedger = () =>
    registeredCommands()
        .find((command) => command.name === 'Trade Ledger')
        .run();
const filterBox = () => document.querySelector('.mwi-trade-ledger-filter');
const exportLedger = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Export CSV').click();

let started;
beforeEach(async () => {
    Object.assign(world, { characterId: 'char1', on: true, lastBook: null, csv: null, csvName: null });
    world.gates.clear();
    world.failing.clear();
    world.log = [
        { id: 1, itemHrid: '/items/cheese', timestamp: T, filledQuantity: 5, price: 100, isSell: true },
        { id: 2, itemHrid: '/items/milk', timestamp: T, filledQuantity: 5, price: 100, isSell: true },
    ];
    world.stored = new Map([
        [HISTORY_READ, { '/items/cheese:0': { buy: 584, sell: 600 }, '/items/milk:0': { buy: 77 } }],
        [LEDGER_FIRST_READ, { at: 1, records: 0 }],
        [`tradeLedgerRec_char1_${BUCKET}`, [fill('cheese', 1), fill('milk', 2)]],
    ]);
    document.body.innerHTML = '<div class="MarketplacePanel_marketNavButtonContainer__d"></div>';
    window.alert = vi.fn();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // As the entrypoint lists them
    featureRegistry.replaceFeatures([
        { key: 'marketHistoryViewer', name: 'Market History', concurrent: true, ...bound(historyViewer) },
        { key: 'tradeHistory', name: 'Trade History', concurrent: true, ...bound(tradeHistory) },
        { key: 'tradeLedgerStore', name: 'Trade Ledger', concurrent: true, ...bound(ledgerStore) },
        { key: 'tradeLedgerView', name: 'Trade Ledger View', ...bound(ledgerView) },
        { key: 'tradeHistoryDisplay', name: 'Trade History Display', ...bound(historyDisplay) },
    ]);
    // Both keep what they read past a disable; each test reads for itself
    await Promise.all([tradeHistory.handleCharacterSwitch(), ledgerStore.handleCharacterSwitch()]);
    tradeHistory.disable();
    ledgerStore.disable();
    Object.assign(tradeHistory, { isLoaded: false, history: {} });
    Object.assign(ledgerStore, { isLoaded: false, records: [], states: {} });
});

/** A module as a registry entry, both halves */
function bound(module) {
    return { initialize: () => module.initialize(), disable: () => module.disable() };
}

/** Start every feature; the reads that are held stay out */
async function start() {
    started = featureRegistry.initializeFeatures();
    await settle();
}

afterEach(async () => {
    // A read left held would keep its feature from ever starting again
    world.gates.clear();
    for (const release of releases.splice(0)) release();
    await featureRegistry.disableAllFeatures();
    vi.restoreAllMocks();
});

describe('the Trade Ledger opened while it is read', () => {
    test.each([
        ['before any fill is read', LEDGER_FIRST_READ],
        ['with the fills read and the baselines not', LEDGER_READ],
    ])('%s, says it is reading, then draws the fills once without being reopened', async (_name, key) => {
        const release = hold(key);
        await start();
        openLedger();
        await settle();
        expect(ledger()).toContain('Reading your trade ledger');
        expect(ledger()).not.toContain(NOTHING_TRADED);
        expect(ledger()).not.toContain('No completed listings');
        expect(ledgerView.minimizedSummary()).toContain('Reading your trade ledger');

        const draws = vi.spyOn(ledgerView, 'renderContent');
        await release();
        await started;
        expect(ledger()).toContain('cheese');
        expect(ledger()).toContain('milk');
        expect(ledger()).not.toContain('Reading');
        expect(draws).toHaveBeenCalledTimes(1);
    });

    test('keeps the filter typed and the scroll meanwhile', async () => {
        const release = hold(LEDGER_READ);
        await start();
        openLedger();
        const box = filterBox();
        box.value = 'milk';
        box.dispatchEvent(new Event('input'));
        const scroller = document.querySelector('.mwi-trade-ledger-content');
        scroller.scrollTop = 40;

        await release();
        expect(filterBox()).toBe(box);
        expect(box.value).toBe('milk');
        const table = document.querySelector('.mwi-trade-ledger-table-container');
        expect(table.textContent).toContain('milk');
        expect(table.textContent).not.toContain('cheese');
        expect(scroller.scrollTop).toBe(40);
    });

    test('an export meanwhile writes nothing and says why', async () => {
        const release = hold(LEDGER_READ);
        await start();
        openLedger();
        exportLedger();
        expect(world.csv).toBeNull();
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Reading your trade ledger'));

        await release();
        exportLedger();
        expect(world.csv).toContain('cheese');
    });

    test('a read that ends with nothing stored says nothing is recorded', async () => {
        world.stored.delete(`tradeLedgerRec_char1_${BUCKET}`);
        const release = hold(LEDGER_READ);
        await start();
        openLedger();
        await release();
        expect(ledger()).toContain(NOTHING_TRADED);
    });

    test.each([
        ['the first read fails', LEDGER_FIRST_READ, 'Some recorded fills'],
        ['the days cannot be listed', '*keys', 'Some recorded fills'],
        ['the only day cannot be read', `tradeLedgerRec_char1_${BUCKET}`, BUCKET],
    ])('%s: says so, not empty, and the export says it too', async (_name, key, missing) => {
        world.failing.add(key);
        const release = hold(LEDGER_READ);
        await start();
        openLedger();
        await release();
        expect(ledger()).toContain('could not be read');
        expect(ledger()).not.toContain(NOTHING_TRADED);
        expect(ledger()).not.toContain('No completed listings');
        exportLedger();
        expect(world.csvName).toContain('incomplete');
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining(missing));
    });

    test('one day of several unreadable: the rest is drawn, measured and exported, and the day is named', async () => {
        world.stored.set(`tradeLedgerRec_char1_${DAY_BEFORE}`, [{ ...fill('egg', 3), t: T - 86_400_000 }]);
        world.failing.add(`tradeLedgerRec_char1_${DAY_BEFORE}`);
        world.log = world.log.map((row) => ({ ...row, status: 'filled', orderQuantity: 5 }));
        await start();
        openLedger();
        await settle();
        expect(ledger()).toContain('cheese');
        expect(ledger()).toContain('incomplete');
        expect(ledger()).toContain(DAY_BEFORE);
        expect(document.querySelectorAll('.mwi-trade-ledger-fill-times table')).not.toHaveLength(0);

        exportLedger();
        expect(world.csv).toContain('cheese');
        expect(world.csv).toContain('milk');
        expect(world.csvName).toContain('incomplete');
        expect(window.alert).toHaveBeenCalledWith(expect.stringContaining(DAY_BEFORE));
    });

    test.each([
        ['closed', () => ledgerView.closeModal()],
        ['turned off', () => featureRegistry.disableAllFeatures()],
    ])('%s meanwhile, nothing waits and nothing is drawn', async (_name, leave) => {
        const release = hold(LEDGER_READ);
        await start();
        openLedger();
        expect(ledgerStore._loadWaiters.size).toBe(1);
        const draws = vi.spyOn(ledgerView, 'renderContent');
        const leaving = leave();
        await settle();
        expect(ledgerStore._loadWaiters.size).toBe(0);
        await release();
        await leaving;
        expect(draws).not.toHaveBeenCalled();
    });

    test('opened twice, it waits once', async () => {
        const release = hold(LEDGER_READ);
        await start();
        openLedger();
        openLedger();
        expect(ledgerStore._loadWaiters.size).toBe(1);
        await release();
        expect(ledger()).toContain('cheese');
    });

    test('a character switch meanwhile leaves no wait and no window behind', async () => {
        const release = hold(LEDGER_READ);
        await start();
        openLedger();
        await featureRegistry.disableAllFeatures();
        world.characterId = 'char2';
        await bus.emit('character_switched', { newId: 'char2' });
        await release();
        await start();
        expect(document.querySelector('.mwi-trade-ledger-modal')).toBeNull();
        expect(ledgerStore._loadWaiters.size).toBe(0);
        openLedger();
        await settle();
        expect(ledger()).toContain(NOTHING_TRADED);
    });
});

describe('Market History by fill date while the ledger is read', () => {
    const NOTE = '.mwi-market-history-ledger-note';
    const dates = () => [...document.querySelectorAll('.mwi-market-history-modal tbody tr')].map((r) => r.cells[0]);

    test('fills the dates in when the ledger is there', async () => {
        world.stored.set('marketHistoryDateBasis', 'fill');
        const release = hold(LEDGER_READ);
        await start();
        await historyViewer.openModal();
        expect(document.querySelector(NOTE).textContent).toContain('still loading');
        expect(dates().map((cell) => cell.textContent)).toEqual(['—', '—']);

        await release();
        expect(document.querySelector(NOTE)).toBeNull();
        expect(dates().map((cell) => cell.textContent)).not.toContain('—');
    });

    test('says when the ledger could not be read', async () => {
        world.stored.set('marketHistoryDateBasis', 'fill');
        world.failing.add(LEDGER_FIRST_READ);
        const release = hold(LEDGER_READ);
        await start();
        await historyViewer.openModal();
        await release();
        expect(document.querySelector(NOTE).textContent).toContain('could not be read');
    });

    test('closed meanwhile, nothing waits', async () => {
        world.stored.set('marketHistoryDateBasis', 'fill');
        const release = hold(LEDGER_READ);
        await start();
        await historyViewer.openModal();
        expect(ledgerStore._loadWaiters.size).toBe(1);
        historyViewer.closeModal();
        expect(ledgerStore._loadWaiters.size).toBe(0);
        await release();
    });
});

describe('an order book that comes before the trade history is read', () => {
    test('gets its box when the history lands, with no new push', async () => {
        const release = hold(HISTORY_READ);
        await start();
        await push('cheese');
        expect(chip()).toBeNull();
        await release();
        await started;
        expect(chip()).toContain('584');
    });

    test('of two opened meanwhile, the open one is drawn, once', async () => {
        const release = hold(HISTORY_READ);
        await start();
        await push('cheese');
        await push('milk');
        const draws = vi.spyOn(historyDisplay, 'updateDisplay');
        await release();
        expect(chip()).toContain('77');
        expect(document.querySelectorAll('.mwi-trade-history')).toHaveLength(1);
        expect(draws).toHaveBeenCalledTimes(1);
    });

    test('turned off meanwhile, nothing is drawn', async () => {
        const release = hold(HISTORY_READ);
        await start();
        await push('cheese');
        const off = featureRegistry.disableAllFeatures();
        await release();
        await off;
        expect(chip()).toBeNull();
        expect(historyDisplay.historyWait).toBeNull();
    });

    test('a switch meanwhile draws nothing of the departing character', async () => {
        const release = hold(HISTORY_READ);
        await start();
        await push('cheese');
        await featureRegistry.disableAllFeatures();
        world.characterId = 'char2';
        world.stored.set('tradeHistory_char2', { '/items/cheese:0': { buy: 12 } });
        await bus.emit('character_switched', { newId: 'char2' });
        await start();
        await release();
        expect(chip()).toContain('12');
        expect(chip()).not.toContain('584');
    });
});
