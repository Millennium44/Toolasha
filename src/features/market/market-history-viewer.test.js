/**
 * @vitest-environment happy-dom
 *
 * Market History Viewer — the "Clear History" and CSV/Edible-Tools import
 * write paths, specifically how they interact with the shared anchor pool.
 *
 * Importing or clearing your own listing log is a write path for exact
 * {id, timestamp} pairs, same as live WebSocket recording — so it should grow
 * or preserve the anonymous anchors the age estimator leans on for every other
 * character. `estimated-listing-age.js` is mocked here: its own growth/dedupe/
 * eviction behavior is covered in `estimated-listing-age.test.js`. This file
 * is only about whether `market-history-viewer.js` calls into it correctly.
 *
 * The full modal/table rendering is not exercised — `renderTable` and
 * `loadListings` are stubbed so these tests drive `clearHistory` / `importCSV`
 * / `importEdibleToolsData` directly without needing a real DOM table.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        stores,
        storeFor,
        reset() {
            stores.clear();
        },
        get: vi.fn(async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        }),
        // A read that says whether it worked; tests flip `unavailable` to
        // stand in for a dropped IndexedDB connection
        unavailable: false,
        tryGet: vi.fn(async (key, store = 'settings') => {
            if (storageMock.unavailable) return null;
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null
                ? { found: true, value: structuredClone(map.get(key)) }
                : { found: false, value: null };
        }),
        set: vi.fn(async (key, value, store = 'settings') => {
            storeFor(store).set(key, structuredClone(value));
            return true;
        }),
        delete: vi.fn(async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async (store = 'settings') => Array.from(storeFor(store).keys())),
        getJSON: vi.fn(async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        }),
        setJSON: vi.fn(async (key, value, store = 'settings') => {
            storeFor(store).set(key, structuredClone(value));
            return true;
        }),
    };
});

const dataManagerMock = vi.hoisted(() => ({
    characterId: 'market123',
    getCurrentCharacterId: () => dataManagerMock.characterId,
    switching: false,
    getIsCharacterSwitching: () => dataManagerMock.switching,
    getCurrentCharacterGameMode: () => 'standard',
    getMarketListings: () => [],
    getItemDetails: () => ({ name: 'Item A' }),
    getInitClientData: () => ({ itemDetailMap: {} }),
}));

/** Only the surface market-history-viewer.js actually calls */
const estimatedListingAgeMock = vi.hoisted(() => ({
    personalListings: vi.fn(async () => []),
    allPersonalListings: vi.fn(async () => []),
    // The viewer's own read; it follows `allPersonalListings` unless a test says the archive was unreadable
    allPersonalListingsDetailed: vi.fn(async () => ({
        listings: await estimatedListingAgeMock.allPersonalListings(),
        archiveReadable: true,
    })),
    addAnchors: vi.fn(async () => {}),
    loadHistoricalData: vi.fn(async () => {}),
    markActiveListings: vi.fn(async () => {}),
    deleteListing: vi.fn(async () => {}),
    clearPersonalListings: vi.fn(async () => true),
    importListingsDetailed: vi.fn(async () => ({ ok: true, toLog: 0, toArchive: 0 })),
}));

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({ default: dataManagerMock }));
const settingsMock = vi.hoisted(() => ({ market_tradeLedger: false }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settingsMock[key] ?? false,
        getSettingValue: (key, fallback) => fallback,
        Z_MODAL: 1000,
    },
}));
vi.mock('./estimated-listing-age.js', () => ({ default: estimatedListingAgeMock }));
const ledgerMock = vi.hoisted(() => ({
    getLastFillTimes: vi.fn(() => new Map()),
    isReady: vi.fn(() => true),
    hasUnreadRecords: vi.fn(() => false),
    onceLoaded: vi.fn(() => () => {}),
}));
vi.mock('./trade-ledger-store.js', () => ({ default: ledgerMock }));
// Tab-bar wiring and DOM-observer plumbing — not what these tests are about,
// and both pull in core/websocket.js if left real.
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: vi.fn(),
    visibleTabsContainer: vi.fn(() => null),
    insertTabInOrder: vi.fn(),
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));

const { default: marketHistoryViewer } = await import('./market-history-viewer.js');
const { _resetAdoptionCache } = await import('../../utils/character-key.js');

/** The scoped key this character's personal log lives under */
const LOG_KEY = 'marketListingTimestamps_market123';

/** The confirm() stub, re-created fresh each test by vi.stubGlobal below */
let confirmMock;

beforeEach(() => {
    storageMock.reset();
    _resetAdoptionCache();
    dataManagerMock.characterId = 'market123';
    dataManagerMock.getInitClientData = () => ({ itemDetailMap: {} });

    for (const fn of [storageMock.get, storageMock.set, storageMock.delete, storageMock.getJSON, storageMock.setJSON])
        fn.mockClear();
    for (const fn of Object.values(estimatedListingAgeMock)) fn.mockClear();
    estimatedListingAgeMock.allPersonalListings.mockResolvedValue([]);
    estimatedListingAgeMock.importListingsDetailed.mockResolvedValue({ ok: true, toLog: 0, toArchive: 0 });

    marketHistoryViewer.listings = [];
    marketHistoryViewer.filteredListings = [];
    settingsMock.market_tradeLedger = false;
    marketHistoryViewer.dateBasis = 'listed';
    marketHistoryViewer.fillDateRange = { dateFrom: null, dateTo: null };
    marketHistoryViewer.lastFillTimes = new Map();
    ledgerMock.getLastFillTimes.mockReset().mockReturnValue(new Map());
    // Table/control rendering is not what these tests are about, and needs a
    // real modal in the DOM to not throw.
    marketHistoryViewer.loadListings = vi.fn(async () => {});
    marketHistoryViewer.renderTable = vi.fn();

    confirmMock = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmMock);
    vi.stubGlobal('alert', vi.fn());
});

describe('a character switch inside the saved-filter read', () => {
    test("the departing character's selections are not adopted into the arriving one", async () => {
        marketHistoryViewer.filters = {
            dateFrom: null,
            dateTo: null,
            selectedItems: [],
            selectedEnhLevels: [],
            selectedTypes: [],
        };
        // The read was issued under market123 and answers with their filters,
        // but the player is on the alt by the time it lands
        storageMock.get.mockImplementationOnce(async () => {
            dataManagerMock.characterId = 'alt456';
            return {
                dateFrom: '2026-01-01T00:00:00.000Z',
                dateTo: null,
                selectedItems: ['/items/a'],
                selectedEnhLevels: [3],
                selectedTypes: ['sell'],
            };
        });

        await marketHistoryViewer.loadFilters();

        // Adopting them would show the alt an empty table filtered by items
        // they never listed — and write those selections under the alt's key
        // the moment they touched any filter
        expect(marketHistoryViewer.filters.selectedItems).toEqual([]);
        expect(marketHistoryViewer.filters.selectedEnhLevels).toEqual([]);
        expect(marketHistoryViewer.filters.selectedTypes).toEqual([]);
        expect(marketHistoryViewer.filters.dateFrom).toBeNull();
    });
});

describe('clearHistory', () => {
    test('mirrors listings into anchors before wiping the personal log', async () => {
        marketHistoryViewer.listings = [
            { id: 1, timestamp: 1000, itemHrid: '/items/a' },
            { id: 2, timestamp: 2000, itemHrid: '/items/b' },
        ];

        await marketHistoryViewer.clearHistory();

        expect(estimatedListingAgeMock.addAnchors).toHaveBeenCalledWith([
            { id: 1, timestamp: 1000 },
            { id: 2, timestamp: 2000 },
        ]);
    });

    test('backfills anchors before the personal log is actually cleared', async () => {
        marketHistoryViewer.listings = [{ id: 1, timestamp: 1000, itemHrid: '/items/a' }];

        await marketHistoryViewer.clearHistory();

        const addOrder = estimatedListingAgeMock.addAnchors.mock.invocationCallOrder[0];
        const clearOrder = estimatedListingAgeMock.clearPersonalListings.mock.invocationCallOrder[0];
        expect(addOrder).toBeLessThan(clearOrder);
    });

    test('clears through the log owner, and never writes the log or anchor keys itself', async () => {
        marketHistoryViewer.listings = [{ id: 1, timestamp: 1000, itemHrid: '/items/a' }];

        await marketHistoryViewer.clearHistory();

        // The owner's saves merge stored under memory; a bare empty write from
        // here would be refilled on the next listing event, so the clear has to
        // be the owner's own
        expect(estimatedListingAgeMock.clearPersonalListings).toHaveBeenCalled();
        expect(storageMock.storeFor('marketListings').has(LOG_KEY)).toBe(false);
        // The anchor pool itself is estimatedListingAge's to manage — this module
        // never writes marketListingAnchors directly.
        expect(storageMock.storeFor('marketListings').has('marketListingAnchors')).toBe(false);
    });

    test('confirmation dialog tells the user anonymous anchors are kept', async () => {
        marketHistoryViewer.listings = [];

        await marketHistoryViewer.clearHistory();

        expect(confirmMock).toHaveBeenCalledWith(expect.stringMatching(/anonymous age anchors are kept/i));
    });

    test('a cancelled confirmation touches neither anchors nor the stored log', async () => {
        confirmMock.mockReturnValueOnce(false);
        marketHistoryViewer.listings = [{ id: 1, timestamp: 1000, itemHrid: '/items/a' }];

        await marketHistoryViewer.clearHistory();

        expect(estimatedListingAgeMock.addAnchors).not.toHaveBeenCalled();
        expect(storageMock.set).not.toHaveBeenCalled();
    });
});

describe('importCSV grows the anchor pool', () => {
    test('newly imported rows are mirrored into anchors as bare id/timestamp pairs', async () => {
        dataManagerMock.getInitClientData = () => ({ itemDetailMap: { '/items/a': { name: 'Widget' } } });

        const csv = [
            'Date,Item,Enhancement,Type,Status,Price,Quantity,Filled,Total,ID',
            '2026-01-01T00:00:00.000Z,Widget,0,Sell,filled,100,1,1,100,555',
        ].join('\n');

        await marketHistoryViewer.importCSV(csv);

        expect(estimatedListingAgeMock.addAnchors).toHaveBeenCalledWith([
            { id: 555, timestamp: new Date('2026-01-01T00:00:00.000Z').getTime() },
        ]);
    });

    test('rows skipped as duplicates are not sent to addAnchors', async () => {
        estimatedListingAgeMock.allPersonalListings.mockResolvedValue([{ id: 555, itemHrid: '/items/a' }]);
        dataManagerMock.getInitClientData = () => ({ itemDetailMap: { '/items/a': { name: 'Widget' } } });

        const csv = [
            'Date,Item,Enhancement,Type,Status,Price,Quantity,Filled,Total,ID',
            '2026-01-01T00:00:00.000Z,Widget,0,Sell,filled,100,1,1,100,555',
        ].join('\n');

        await marketHistoryViewer.importCSV(csv);

        expect(estimatedListingAgeMock.addAnchors).toHaveBeenCalledWith([]);
    });
});

describe('importEdibleToolsData grows the anchor pool', () => {
    test('newly imported rows are mirrored into anchors as bare id/timestamp pairs', async () => {
        const payload = JSON.stringify([
            {
                id: 777,
                createdTimestamp: '2026-02-01T00:00:00.000Z',
                itemHrid: '/items/a',
                enhancementLevel: 0,
                price: 100,
                orderQuantity: 1,
                filledQuantity: 1,
                isSell: true,
            },
        ]);

        await marketHistoryViewer.importEdibleToolsData(payload);

        expect(estimatedListingAgeMock.addAnchors).toHaveBeenCalledWith([
            { id: 777, timestamp: new Date('2026-02-01T00:00:00.000Z').getTime() },
        ]);
    });
});

describe('rows an import cannot use', () => {
    test('an Edible Tools row with an unparseable date is skipped, not stored as NaN', async () => {
        const payload = JSON.stringify([
            { id: 1, createdTimestamp: 'not a date', itemHrid: '/items/a', price: 1 },
            { id: 2, createdTimestamp: '2026-02-01T00:00:00.000Z', itemHrid: '/items/a', price: 1 },
        ]);

        await marketHistoryViewer.importEdibleToolsData(payload);

        // A NaN timestamp is dropped by addAnchors and drawn as "Invalid Date"
        // for ever, so the row must not reach storage in the first place
        const stored = estimatedListingAgeMock.importListingsDetailed.mock.calls[0][0];
        expect(stored.map((listing) => listing.id)).toEqual([2]);
        expect(estimatedListingAgeMock.addAnchors).toHaveBeenCalledWith([
            { id: 2, timestamp: new Date('2026-02-01T00:00:00.000Z').getTime() },
        ]);
    });

    test('an Edible Tools row with no item is skipped — it could never be drawn', async () => {
        const payload = JSON.stringify([{ id: 3, createdTimestamp: '2026-02-01T00:00:00.000Z' }]);

        await marketHistoryViewer.importEdibleToolsData(payload);

        expect(estimatedListingAgeMock.importListingsDetailed.mock.calls[0][0]).toEqual([]);
        expect(estimatedListingAgeMock.addAnchors).toHaveBeenCalledWith([]);
    });

    test('a CSV row with an unparseable date is skipped, the way an invalid price already was', async () => {
        dataManagerMock.getInitClientData = () => ({ itemDetailMap: { '/items/a': { name: 'Widget' } } });

        const csv = [
            'Date,Item,Enhancement,Type,Status,Price,Quantity,Filled,Total,ID',
            ',Widget,0,Sell,filled,100,1,1,100,555',
            '2026-01-01T00:00:00.000Z,Widget,0,Sell,filled,100,1,1,100,556',
        ].join('\n');

        await marketHistoryViewer.importCSV(csv);

        const stored = estimatedListingAgeMock.importListingsDetailed.mock.calls[0][0];
        expect(stored.map((listing) => listing.id)).toEqual([556]);
    });
});

describe('what an import hands the listing log', () => {
    test('only the rows from the file, so its restore stamp cannot cover rows already in the log', async () => {
        dataManagerMock.getInitClientData = () => ({ itemDetailMap: { '/items/a': { name: 'Widget' } } });
        estimatedListingAgeMock.allPersonalListings.mockResolvedValue([{ id: 555, itemHrid: '/items/a' }]);
        const csv = [
            'Date,Item,Enhancement,Type,Status,Price,Quantity,Filled,Total,ID',
            '2026-01-01T00:00:00.000Z,Widget,0,Sell,filled,100,1,1,100,556',
        ].join('\n');

        await marketHistoryViewer.importCSV(csv);

        expect(estimatedListingAgeMock.importListingsDetailed.mock.calls[0][0].map((listing) => listing.id)).toEqual([
            556,
        ]);
    });

    test('the same for an Edible Tools import', async () => {
        estimatedListingAgeMock.allPersonalListings.mockResolvedValue([{ id: 555, itemHrid: '/items/a' }]);
        const payload = JSON.stringify([{ id: 2, createdTimestamp: '2026-02-01T00:00:00.000Z', itemHrid: '/items/a' }]);

        await marketHistoryViewer.importEdibleToolsData(payload);

        expect(estimatedListingAgeMock.importListingsDetailed.mock.calls[0][0].map((listing) => listing.id)).toEqual([
            2,
        ]);
    });
});

describe('an import the listing log refuses', () => {
    test('a CSV import says it failed rather than complete', async () => {
        dataManagerMock.getInitClientData = () => ({ itemDetailMap: { '/items/a': { name: 'Widget' } } });
        estimatedListingAgeMock.importListingsDetailed.mockResolvedValueOnce(false);
        const csv = [
            'Date,Item,Enhancement,Type,Status,Price,Quantity,Filled,Total,ID',
            '2026-01-01T00:00:00.000Z,Widget,0,Sell,filled,100,1,1,100,556',
        ].join('\n');

        await expect(marketHistoryViewer.importCSV(csv)).rejects.toThrow(/not imported/);
        expect(estimatedListingAgeMock.addAnchors).not.toHaveBeenCalled();
    });

    test('an Edible Tools import says it failed rather than complete', async () => {
        estimatedListingAgeMock.importListingsDetailed.mockResolvedValueOnce(false);
        const payload = JSON.stringify([{ id: 2, createdTimestamp: '2026-02-01T00:00:00.000Z', itemHrid: '/items/a' }]);

        await expect(marketHistoryViewer.importEdibleToolsData(payload)).rejects.toThrow(/not imported/);
        expect(estimatedListingAgeMock.addAnchors).not.toHaveBeenCalled();
    });
});

describe('the archive behind the 90-day log', () => {
    const csvOf = (...ids) =>
        [
            'Date,Item,Enhancement,Type,Status,Price,Quantity,Filled,Total,ID',
            ...ids.map((id) => `2026-01-01T00:00:00.000Z,Widget,0,Sell,filled,100,1,1,100,${id}`),
        ].join('\n');
    const alertText = () => globalThis.alert.mock.calls.at(-1)[0];
    const withWidget = () => {
        dataManagerMock.getInitClientData = () => ({ itemDetailMap: { '/items/a': { name: 'Widget' } } });
    };
    const resetFilters = () => {
        marketHistoryViewer.filters = {
            dateFrom: null,
            dateTo: null,
            selectedItems: [],
            selectedEnhLevels: [],
            selectedTypes: [],
        };
        marketHistoryViewer.searchTerm = '';
        marketHistoryViewer.typeFilter = 'all';
        marketHistoryViewer.statusFilter = 'all';
    };

    test('the table and its total count the log and the archive together', async () => {
        resetFilters();
        estimatedListingAgeMock.allPersonalListings.mockResolvedValue([
            { id: 1, itemHrid: '/items/a', timestamp: 1000, createdTimestamp: '2026-02-01T00:00:00.000Z' },
            { id: 2, itemHrid: '/items/a', timestamp: 2000, createdTimestamp: '2026-03-01T00:00:00.000Z' },
            { id: 3, itemHrid: '/items/a', timestamp: 3000, createdTimestamp: '2026-10-29T00:00:00.000Z' },
        ]);

        await Object.getPrototypeOf(marketHistoryViewer).loadListings.call(marketHistoryViewer);

        expect(marketHistoryViewer.listings).toHaveLength(3);
        expect(marketHistoryViewer.filteredListings).toHaveLength(3);
        expect(estimatedListingAgeMock.personalListings).not.toHaveBeenCalled();
    });

    test('Export CSV writes the archived rows too', async () => {
        resetFilters();
        const written = [];
        vi.stubGlobal(
            'Blob',
            class {
                constructor(parts) {
                    written.push(...parts);
                }
            }
        );
        vi.spyOn(marketHistoryViewer, 'getItemName').mockReturnValue('Widget');
        URL.createObjectURL = vi.fn(() => 'blob:test');
        URL.revokeObjectURL = vi.fn();
        marketHistoryViewer.listings = [
            { id: 1, itemHrid: '/items/a', createdTimestamp: '2026-02-01T00:00:00.000Z', price: 5, filledQuantity: 1 },
            { id: 3, itemHrid: '/items/a', createdTimestamp: '2026-10-29T00:00:00.000Z', price: 7, filledQuantity: 1 },
        ];
        // A filter hides row 1 on screen; the export still carries it
        marketHistoryViewer.filteredListings = [marketHistoryViewer.listings[1]];

        marketHistoryViewer.exportCSV();

        const ids = written[0]
            .split('\n')
            .slice(1)
            .map((line) => line.split(',').pop());
        expect(ids).toEqual(['"1"', '"3"']);
        marketHistoryViewer.getItemName.mockRestore();
        vi.unstubAllGlobals();
    });

    test('Export CSV labels the total before tax, as the table does, and the file imports back', async () => {
        const written = [];
        vi.stubGlobal(
            'Blob',
            class {
                constructor(parts) {
                    written.push(...parts);
                }
            }
        );
        const name = vi.spyOn(marketHistoryViewer, 'getItemName').mockReturnValue('Widget');
        URL.createObjectURL = vi.fn(() => 'blob:test');
        URL.revokeObjectURL = vi.fn();
        const row = {
            id: 91,
            itemHrid: '/items/a',
            createdTimestamp: '2026-10-29T00:00:00.000Z',
            enhancementLevel: 2,
            isSell: true,
            status: 'filled',
            price: 7,
            orderQuantity: 5,
            filledQuantity: 3,
        };
        marketHistoryViewer.listings = [row];
        marketHistoryViewer.exportCSV();
        name.mockRestore();

        expect(written[0].split('\n')[0]).toContain('"Filled","Total (before tax)","ID"');

        dataManagerMock.getInitClientData = () => ({ itemDetailMap: { '/items/a': { name: 'Widget' } } });
        estimatedListingAgeMock.allPersonalListings.mockResolvedValue([]);
        estimatedListingAgeMock.addAnchors.mockClear();
        await marketHistoryViewer.importCSV(written[0]);
        expect(estimatedListingAgeMock.addAnchors).toHaveBeenCalledWith([
            { id: 91, timestamp: new Date(row.createdTimestamp).getTime() },
        ]);
        vi.unstubAllGlobals();
    });

    test('Export CSV still writes the file when a stored row has no usable date', () => {
        const written = [];
        vi.stubGlobal(
            'Blob',
            class {
                constructor(parts) {
                    written.push(...parts);
                }
            }
        );
        vi.spyOn(marketHistoryViewer, 'getItemName').mockReturnValue('Widget');
        URL.createObjectURL = vi.fn(() => 'blob:test');
        URL.revokeObjectURL = vi.fn();
        const row = { itemHrid: '/items/a', price: 5, orderQuantity: 1, filledQuantity: 1 };
        marketHistoryViewer.listings = [
            { ...row, id: 1, createdTimestamp: 'Invalid Date', timestamp: NaN },
            { ...row, id: 2, createdTimestamp: 'Invalid Date', timestamp: Date.parse('2026-02-01T00:00:00.000Z') },
            { ...row, id: 3, createdTimestamp: '2026-03-01T00:00:00.000Z', timestamp: NaN },
        ];

        try {
            marketHistoryViewer.exportCSV();
        } finally {
            marketHistoryViewer.getItemName.mockRestore();
            vi.unstubAllGlobals();
        }

        const dates = written[0]
            .split('\n')
            .slice(1)
            .map((line) => line.split(',')[0]);
        expect(dates).toEqual(['""', '"2026-02-01T00:00:00.000Z"', '"2026-03-01T00:00:00.000Z"']);
    });

    test('an id the archive already holds is a duplicate: skipped, and reported as skipped', async () => {
        withWidget();
        estimatedListingAgeMock.allPersonalListings.mockResolvedValue([{ id: 555, itemHrid: '/items/a' }]);
        estimatedListingAgeMock.importListingsDetailed.mockResolvedValue({ ok: true, toLog: 0, toArchive: 1 });

        await marketHistoryViewer.importCSV(csvOf(555, 556));

        expect(estimatedListingAgeMock.importListingsDetailed.mock.calls[0][0].map((row) => row.id)).toEqual([556]);
        expect(alertText()).toContain('Skipped: 1 duplicates or invalid rows');
    });

    test('the import alert says how many rows went to the recent log, how many to the archive, and how many were skipped', async () => {
        withWidget();
        estimatedListingAgeMock.allPersonalListings.mockResolvedValue([{ id: 555, itemHrid: '/items/a' }]);
        estimatedListingAgeMock.importListingsDetailed.mockResolvedValue({ ok: true, toLog: 1, toArchive: 2 });

        await marketHistoryViewer.importCSV(csvOf(555, 556, 557, 558));

        expect(alertText()).toBe(
            'Import complete!\n\n' +
                'Added to recent history: 1\n' +
                'Added to archive (older listings): 2\n' +
                'Skipped: 1 duplicates or invalid rows\n' +
                'Total: 4 listings'
        );
    });

    test('an id repeated within one CSV file is imported once and counted once', async () => {
        withWidget();
        estimatedListingAgeMock.importListingsDetailed.mockResolvedValue({ ok: true, toLog: 2, toArchive: 0 });

        await marketHistoryViewer.importCSV(csvOf(556, 557, 556));

        expect(estimatedListingAgeMock.importListingsDetailed.mock.calls[0][0].map((row) => row.id)).toEqual([
            556, 557,
        ]);
        expect(estimatedListingAgeMock.addAnchors.mock.calls[0][0].map((anchor) => anchor.id)).toEqual([556, 557]);
        expect(alertText()).toContain('Total: 2 listings');
    });

    test('an id repeated within one Edible Tools file is imported once', async () => {
        const row = { createdTimestamp: '2026-02-01T00:00:00.000Z', itemHrid: '/items/a', status: 'filled' };
        const payload = JSON.stringify([
            { id: 1, ...row },
            { id: 2, ...row },
            { id: 1, ...row },
        ]);

        await marketHistoryViewer.importEdibleToolsData(payload);

        expect(estimatedListingAgeMock.importListingsDetailed.mock.calls[0][0].map((r) => r.id)).toEqual([1, 2]);
    });

    test('a character switch while the existing listings are read imports nothing into the arriving character', async () => {
        withWidget();
        // The real read answers [] when a switch lands inside it, rather than a mix of two characters
        estimatedListingAgeMock.allPersonalListings.mockImplementationOnce(async () => {
            dataManagerMock.characterId = 'other456';
            return [];
        });

        await expect(marketHistoryViewer.importCSV(csvOf(556))).rejects.toThrow(/character changed/);

        expect(estimatedListingAgeMock.importListingsDetailed).not.toHaveBeenCalled();
        expect(estimatedListingAgeMock.addAnchors).not.toHaveBeenCalled();
    });

    test('a read that returns inside the switch teardown, before the id moves, imports nothing either', async () => {
        withWidget();
        // The order data-manager runs a switch in: the flag goes up, the awaited teardown empties the log
        // (the read's [] answer), and only then does the current id change
        estimatedListingAgeMock.allPersonalListings.mockImplementationOnce(async () => {
            dataManagerMock.switching = true;
            return [];
        });

        try {
            await expect(marketHistoryViewer.importCSV(csvOf(556))).rejects.toThrow(/character changed/);
        } finally {
            dataManagerMock.switching = false;
        }

        expect(estimatedListingAgeMock.importListingsDetailed).not.toHaveBeenCalled();
    });

    test('the same switch stops an Edible Tools import too', async () => {
        estimatedListingAgeMock.allPersonalListings.mockImplementationOnce(async () => {
            dataManagerMock.characterId = 'other456';
            return [];
        });
        const payload = JSON.stringify([{ id: 1, createdTimestamp: '2026-02-01T00:00:00.000Z', itemHrid: '/items/a' }]);

        await expect(marketHistoryViewer.importEdibleToolsData(payload)).rejects.toThrow(/character changed/);

        expect(estimatedListingAgeMock.importListingsDetailed).not.toHaveBeenCalled();
    });

    test('an Edible Tools row keeps its status; one the log does not record reads as unknown', async () => {
        const payload = JSON.stringify([
            { id: 1, createdTimestamp: '2026-02-01T00:00:00.000Z', itemHrid: '/items/a', status: 'filled' },
            { id: 2, createdTimestamp: '2026-02-01T00:00:00.000Z', itemHrid: '/items/a', status: 'weird' },
            { id: 3, createdTimestamp: '2026-02-01T00:00:00.000Z', itemHrid: '/items/a' },
            { id: 4, createdTimestamp: '2026-02-01T00:00:00.000Z', itemHrid: '/items/a', status: 'canceled' },
        ]);

        await marketHistoryViewer.importEdibleToolsData(payload);

        const rows = estimatedListingAgeMock.importListingsDetailed.mock.calls[0][0];
        expect(rows.map((row) => row.status)).toEqual(['filled', 'unknown', 'unknown', 'canceled']);
    });

    test('a CSV status the log does not record reads as unknown', async () => {
        withWidget();
        const csv = csvOf(1).replace(',filled,', ',nonsense,');

        await marketHistoryViewer.importCSV(csv);

        expect(estimatedListingAgeMock.importListingsDetailed.mock.calls[0][0][0].status).toBe('unknown');
    });

    test('Clear History says so when the archive could not be emptied', async () => {
        marketHistoryViewer.listings = [{ id: 1, timestamp: 1000, itemHrid: '/items/a' }];
        estimatedListingAgeMock.clearPersonalListings.mockResolvedValueOnce(false);

        await marketHistoryViewer.clearHistory();

        expect(alertText()).toMatch(/Failed to clear history/);
    });
});

describe('the date column sorts by the date it shows', () => {
    beforeEach(() => {
        marketHistoryViewer.filters = {
            dateFrom: null,
            dateTo: null,
            selectedItems: [],
            selectedEnhLevels: [],
            selectedTypes: [],
        };
        marketHistoryViewer.searchTerm = '';
        marketHistoryViewer.typeFilter = 'all';
        marketHistoryViewer.statusFilter = 'all';
        marketHistoryViewer.sortColumn = 'createdTimestamp';
        marketHistoryViewer.sortDirection = 'desc';
    });

    test('a row whose stored timestamp is NaN lands by its shown date, not at random', () => {
        // What an import written before the date was validated left behind
        marketHistoryViewer.listings = [
            { id: 1, itemHrid: '/items/a', createdTimestamp: '2026-01-01T00:00:00.000Z', timestamp: NaN },
            { id: 2, itemHrid: '/items/a', createdTimestamp: '2026-03-01T00:00:00.000Z', timestamp: NaN },
            { id: 3, itemHrid: '/items/a', createdTimestamp: '2026-02-01T00:00:00.000Z', timestamp: NaN },
        ];

        marketHistoryViewer.applyFilters();

        expect(marketHistoryViewer.filteredListings.map((listing) => listing.id)).toEqual([2, 3, 1]);
    });

    test('sorts a previously listed sale by the last recorded fill and puts unrecorded fills last', () => {
        marketHistoryViewer.listings = [
            { id: 1, itemHrid: '/items/a', isSell: true, timestamp: 1000, filledQuantity: 1 },
            { id: 2, itemHrid: '/items/a', isSell: true, timestamp: 2000, filledQuantity: 2 },
            { id: 3, itemHrid: '/items/a', isSell: true, timestamp: 3000, filledQuantity: 1 },
        ];
        ledgerMock.getLastFillTimes.mockReturnValue(
            new Map([
                ['1', 5000],
                ['2', 4000],
            ])
        );
        marketHistoryViewer.dateBasis = 'fill';

        marketHistoryViewer.applyFilters();
        expect(marketHistoryViewer.filteredListings.map((listing) => listing.id)).toEqual([1, 2, 3]);
        marketHistoryViewer.sortDirection = 'asc';
        marketHistoryViewer.applyFilters();
        expect(marketHistoryViewer.filteredListings.map((listing) => listing.id)).toEqual([2, 1, 3]);
    });

    test('Today filters on the local day of the last fill and leaves the listed-date range alone', () => {
        vi.useFakeTimers();
        try {
            const now = new Date(2026, 10, 17, 12);
            vi.setSystemTime(now);
            const lastNight = new Date(2026, 10, 16, 23, 59, 59, 999).getTime();
            const tonight = new Date(2026, 10, 17, 23, 59, 59, 999).getTime();
            const tomorrow = new Date(2026, 10, 18).getTime();
            marketHistoryViewer.listings = [1, 2, 3, 4].map((id) => ({
                id,
                itemHrid: '/items/a',
                isSell: true,
                timestamp: lastNight,
                filledQuantity: 1,
            }));
            marketHistoryViewer.filters.dateTo = new Date(lastNight);
            marketHistoryViewer.dateBasis = 'fill';
            ledgerMock.getLastFillTimes.mockReturnValue(
                new Map([
                    ['1', tonight],
                    ['2', lastNight],
                    ['3', tomorrow],
                ])
            );
            marketHistoryViewer.applyFilters();

            const popup = marketHistoryViewer.createDateFilterPopup();
            [...popup.querySelectorAll('button')].find((button) => button.textContent === 'Today').click();

            expect(marketHistoryViewer.filteredListings.map((listing) => listing.id)).toEqual([1]);
            expect(marketHistoryViewer.getFilteredListingsExcluding('item').map((listing) => listing.id)).toEqual([1]);
            expect(marketHistoryViewer.filters.dateTo.getTime()).toBe(lastNight);
            expect(storageMock.set).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    test('a row with no createdTimestamp still sorts by the numeric timestamp the column falls back to', () => {
        marketHistoryViewer.listings = [
            { id: 1, itemHrid: '/items/a', timestamp: 1000 },
            { id: 2, itemHrid: '/items/a', timestamp: 3000 },
            { id: 3, itemHrid: '/items/a', timestamp: 2000 },
        ];

        marketHistoryViewer.applyFilters();

        expect(marketHistoryViewer.filteredListings.map((listing) => listing.id)).toEqual([2, 3, 1]);
    });
});

describe('an archive of older listings that could not be read', () => {
    const proto = Object.getPrototypeOf(marketHistoryViewer);
    const alertText = () => globalThis.alert.mock.calls.at(-1)[0];

    beforeEach(() => {
        marketHistoryViewer.archiveUnreadable = false;
        estimatedListingAgeMock.allPersonalListingsDetailed.mockImplementation(async () => ({
            listings: [{ id: 3, itemHrid: '/items/a', timestamp: 3000, createdTimestamp: '2026-10-29T00:00:00.000Z' }],
            archiveReadable: false,
        }));
    });

    afterEach(() => {
        estimatedListingAgeMock.allPersonalListingsDetailed.mockImplementation(async () => ({
            listings: await estimatedListingAgeMock.allPersonalListings(),
            archiveReadable: true,
        }));
        marketHistoryViewer.archiveUnreadable = false;
        marketHistoryViewer.modal = null;
    });

    test('the table shows the log and says the older listings could not be read', async () => {
        await proto.loadListings.call(marketHistoryViewer);
        expect(marketHistoryViewer.archiveUnreadable).toBe(true);
        expect(marketHistoryViewer.listings).toHaveLength(1);

        marketHistoryViewer.modal = document.createElement('div');
        const container = document.createElement('div');
        container.className = 'mwi-market-history-table-container';
        marketHistoryViewer.modal.appendChild(container);
        marketHistoryViewer.renderControls = vi.fn();
        marketHistoryViewer.renderPagination = vi.fn();
        // The note is what is under test, not the rows
        marketHistoryViewer.filteredListings = [];
        proto.renderTable.call(marketHistoryViewer);

        expect(container.querySelector('.mwi-market-history-archive-note')?.textContent).toBe(
            'Older (archived) listings could not be read'
        );
    });

    test('the Total column says it is before tax, and the figure stays price x filled', () => {
        marketHistoryViewer.modal = document.createElement('div');
        const container = document.createElement('div');
        container.className = 'mwi-market-history-table-container';
        marketHistoryViewer.modal.appendChild(container);
        marketHistoryViewer.renderControls = vi.fn();
        marketHistoryViewer.renderPagination = vi.fn();
        marketHistoryViewer.filteredListings = [
            {
                id: 1,
                isSell: true,
                itemHrid: '/items/cheese',
                enhancementLevel: 0,
                price: 6,
                orderQuantity: 10,
                filledQuantity: 3,
                status: 'Filled',
                createdTimestamp: '2026-12-01T00:00:00Z',
            },
        ];
        proto.renderTable.call(marketHistoryViewer);

        const headers = [...container.querySelectorAll('th')].map((th) => th.textContent);
        expect(headers).toContain('Total (before tax)');
        expect(headers).not.toContain('Total');
        // 6 x 3, not the 5 x 3 a sale pays after the floored 4% tax
        expect(container.textContent).toContain('18');
    });

    test('a readable archive shows no note', async () => {
        estimatedListingAgeMock.allPersonalListingsDetailed.mockImplementation(async () => ({
            listings: [],
            archiveReadable: true,
        }));
        await proto.loadListings.call(marketHistoryViewer);
        expect(marketHistoryViewer.archiveUnreadable).toBe(false);
    });

    test('Export CSV refuses rather than write a file that silently leaves the archive out', async () => {
        await proto.loadListings.call(marketHistoryViewer);
        const written = [];
        vi.stubGlobal(
            'Blob',
            class {
                constructor(parts) {
                    written.push(...parts);
                }
            }
        );

        marketHistoryViewer.exportCSV();

        expect(written).toEqual([]);
        expect(alertText()).toMatch(/could not be read, so the export would be incomplete/);
        vi.unstubAllGlobals();
    });

    test('the Clear History confirmation says the count leaves the archive out', async () => {
        await proto.loadListings.call(marketHistoryViewer);

        await marketHistoryViewer.clearHistory();

        expect(confirmMock).toHaveBeenCalledWith(expect.stringMatching(/archived\) listings could not be read/));
    });
});

describe('the filter row on a phone', () => {
    test('every group in the controls row can wrap instead of running off the side', () => {
        marketHistoryViewer.createModal();
        const stubs = [
            vi.spyOn(marketHistoryViewer, 'updateClearFiltersButton').mockImplementation(() => {}),
            vi.spyOn(marketHistoryViewer, 'renderActiveFilters').mockImplementation(() => {}),
        ];
        // An earlier test in this file stubs the instance's renderControls; call the real one
        Object.getPrototypeOf(marketHistoryViewer).renderControls.call(marketHistoryViewer);

        const controls = document.querySelector('.mwi-market-history-controls');
        const groups = [...controls.children];
        expect(groups).toHaveLength(4);
        for (const group of groups) {
            expect(group.style.flexWrap).toBe('wrap');
        }
        // The search box and both selects sit in the first group; none may be wider than the group
        for (const el of [...groups[0].children]) {
            expect(el.style.maxWidth).toBe('100%');
        }
        stubs.forEach((stub) => stub.mockRestore());
        marketHistoryViewer.closeModal();
    });
});

describe('deleting a row from the table', () => {
    const proto = Object.getPrototypeOf(marketHistoryViewer);
    const alertText = () => globalThis.alert.mock.calls.at(-1)[0];

    test('a deletion that could not be recorded leaves the row where it is and tells the player', async () => {
        marketHistoryViewer.listings = [{ id: 7, itemHrid: '/items/a' }];
        marketHistoryViewer.applyFilters = vi.fn();
        estimatedListingAgeMock.deleteListing.mockResolvedValueOnce(false);

        await proto.deleteListing.call(marketHistoryViewer, 7);

        expect(marketHistoryViewer.listings.map((l) => l.id)).toEqual([7]);
        expect(marketHistoryViewer.applyFilters).not.toHaveBeenCalled();
        expect(alertText()).toMatch(/could not be deleted/);
    });

    test('a recorded deletion takes the row out of the table', async () => {
        marketHistoryViewer.listings = [
            { id: 7, itemHrid: '/items/a' },
            { id: 8, itemHrid: '/items/a' },
        ];
        marketHistoryViewer.applyFilters = vi.fn();

        await proto.deleteListing.call(marketHistoryViewer, 7);

        expect(marketHistoryViewer.listings.map((l) => l.id)).toEqual([8]);
        expect(marketHistoryViewer.applyFilters).toHaveBeenCalled();
    });
});

describe('the status an imported row is stored with', () => {
    const withWidget = () => {
        dataManagerMock.getInitClientData = () => ({ itemDetailMap: { '/items/a': { name: 'Widget' } } });
    };
    const statusOf = async (statusText) => {
        withWidget();
        const csv = [
            'Date,Item,Enhancement,Type,Status,Price,Quantity,Filled,Total,ID',
            `2026-01-01T00:00:00.000Z,Widget,0,Sell,${statusText},100,1,1,100,901`,
        ].join('\n');
        await marketHistoryViewer.importCSV(csv);
        return estimatedListingAgeMock.importListingsDetailed.mock.calls.at(-1)[0][0].status;
    };

    test.each([
        ['/market_listing_status/filled', 'filled'],
        ['/market_listing_status/cancelled', 'canceled'],
        ['cancelled', 'canceled'],
        ['Canceled', 'canceled'],
        ['/market_listing_status/active', 'active'],
        ['mystery', 'unknown'],
    ])('%s is stored as %s', async (text, expected) => {
        expect(await statusOf(text)).toBe(expected);
    });
});

describe('an import whose log write fails after older rows were archived', () => {
    test('the message says the older rows were archived and the recent ones were not', async () => {
        dataManagerMock.getInitClientData = () => ({ itemDetailMap: { '/items/a': { name: 'Widget' } } });
        estimatedListingAgeMock.importListingsDetailed.mockResolvedValueOnce({ ok: false, toLog: 0, toArchive: 2 });
        marketHistoryViewer.loadListings = vi.fn(async () => {});
        const csv = [
            'Date,Item,Enhancement,Type,Status,Price,Quantity,Filled,Total,ID',
            '2026-01-01T00:00:00.000Z,Widget,0,Sell,filled,100,1,1,100,556',
        ].join('\n');

        await expect(marketHistoryViewer.importCSV(csv)).rejects.toThrow(
            /2 older listings were archived, but the recent ones were not imported/
        );
        // The table is refreshed: the archive did take rows
        expect(marketHistoryViewer.loadListings).toHaveBeenCalled();
    });
});

describe('the fill-date control and the Trade Ledger setting', () => {
    const proto = Object.getPrototypeOf(marketHistoryViewer);
    const NOTE = '.mwi-market-history-ledger-note';

    function draw(fillTimes) {
        ledgerMock.getLastFillTimes.mockReturnValue(fillTimes);
        marketHistoryViewer.listings = [
            { id: 7, itemHrid: '/items/a', isSell: true, timestamp: 1000, filledQuantity: 1 },
        ];
        marketHistoryViewer.dateBasis = 'fill';
        // Earlier suites stub the instance's applyFilters
        proto.applyFilters.call(marketHistoryViewer);
        marketHistoryViewer.modal = document.createElement('div');
        const container = document.createElement('div');
        container.className = 'mwi-market-history-table-container';
        marketHistoryViewer.modal.appendChild(container);
        marketHistoryViewer.renderControls = vi.fn();
        marketHistoryViewer.renderPagination = vi.fn();
        proto.renderTable.call(marketHistoryViewer);
        return container;
    }

    afterEach(() => {
        marketHistoryViewer.modal = null;
    });

    test('ledger off: the table says where fill dates come from', () => {
        settingsMock.market_tradeLedger = false;
        const container = draw(new Map());
        expect(container.querySelector(NOTE)?.textContent).toMatch(/Trade Ledger, which is off/);
    });

    test('ledger on but nothing recorded: no note, and the fill date is blank', () => {
        settingsMock.market_tradeLedger = true;
        const container = draw(new Map());
        expect(container.querySelector(NOTE)).toBeNull();
        expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
        expect(container.querySelector('tbody td').textContent).toBe('—');
    });

    test('ledger on with a recorded fill: no note and the date is shown', () => {
        settingsMock.market_tradeLedger = true;
        const container = draw(new Map([['7', new Date(2026, 10, 17, 12).getTime()]]));
        expect(container.querySelector(NOTE)).toBeNull();
        expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
        expect(container.querySelector('tbody td').textContent).toBe('11-17 12:00:00');
    });

    test('ledger on but not loaded yet: says so instead of blank dates as if nothing traded', () => {
        settingsMock.market_tradeLedger = true;
        ledgerMock.isReady.mockReturnValueOnce(false);
        const container = draw(new Map());
        expect(container.querySelector(NOTE)?.textContent).toMatch(/still loading/);
    });

    test('the note is for the fill basis only', () => {
        settingsMock.market_tradeLedger = false;
        const container = draw(new Map());
        marketHistoryViewer.dateBasis = 'listed';
        proto.renderTable.call(marketHistoryViewer);
        expect(container.querySelector(NOTE)).toBeNull();
    });
});

describe('the active check reads the game status', () => {
    test('a settled listing still waiting to be collected is not marked active', async () => {
        // The game's list also holds filled, cancelled and expired listings until they are collected (captured
        // live 2026-12-07); counting them as open marked them active, and later "Unknown" once collected
        const prior = dataManagerMock.getMarketListings;
        dataManagerMock.getMarketListings = () => [
            { id: 1, status: '/market_listing_status/active' },
            { id: 2, status: '/market_listing_status/filled' },
            { id: 3, status: '/market_listing_status/cancelled' },
            { id: 4 },
        ];
        const viewer = marketHistoryViewer;
        viewer.listings = [1, 2, 3, 4].map((id) => ({ id, status: 'unknown', itemHrid: '/items/a' }));
        try {
            await viewer.updateListingStatuses();
            expect(viewer.listings.map((l) => l.status)).toEqual(['active', 'unknown', 'unknown', 'active']);
            const ids = estimatedListingAgeMock.markActiveListings.mock.calls.at(-1)[0];
            expect([...ids].sort()).toEqual([1, 4]);
        } finally {
            dataManagerMock.getMarketListings = prior;
            viewer.listings = [];
        }
    });
});

describe('saved filters that match no rows', () => {
    const proto = Object.getPrototypeOf(marketHistoryViewer);
    const row = (id, itemHrid, isSell = true) => ({
        id,
        itemHrid,
        enhancementLevel: 0,
        isSell,
        status: 'filled',
        timestamp: 1000 + id,
        createdTimestamp: '2026-10-29T00:00:00.000Z',
    });

    beforeEach(() => {
        marketHistoryViewer.filters = {
            dateFrom: null,
            dateTo: null,
            selectedItems: [],
            selectedEnhLevels: [],
            selectedTypes: [],
        };
        marketHistoryViewer.searchTerm = '';
        marketHistoryViewer.typeFilter = 'all';
        marketHistoryViewer.statusFilter = 'all';
        marketHistoryViewer.sortColumn = 'createdTimestamp';
        marketHistoryViewer.sortDirection = 'desc';
        marketHistoryViewer.currentPage = 1;
        marketHistoryViewer.rowsPerPage = 50;
        marketHistoryViewer.showAll = false;
        marketHistoryViewer.applyFilters = proto.applyFilters;
        marketHistoryViewer.saveFilters = vi.fn(async () => {});
    });

    test('are kept, not dropped as invalid, and the empty table says No rows match with a Clear filters button', async () => {
        marketHistoryViewer.listings = [row(1, '/items/a'), row(2, '/items/b')];
        marketHistoryViewer.filters.selectedItems = ['/items/gone'];
        marketHistoryViewer.filters.selectedEnhLevels = [3];
        proto.applyFilters.call(marketHistoryViewer);

        expect(marketHistoryViewer.filteredListings).toHaveLength(0);
        expect(marketHistoryViewer.filters.selectedItems).toEqual(['/items/gone']);
        expect(marketHistoryViewer.filters.selectedEnhLevels).toEqual([3]);
        expect(marketHistoryViewer.saveFilters).not.toHaveBeenCalled();

        marketHistoryViewer.modal = document.createElement('div');
        const container = document.createElement('div');
        container.className = 'mwi-market-history-table-container';
        marketHistoryViewer.modal.appendChild(container);
        marketHistoryViewer.renderControls = vi.fn();
        marketHistoryViewer.renderPagination = vi.fn();
        proto.renderTable.call(marketHistoryViewer);
        expect(container.textContent).toContain('No rows match');
        container.querySelector('.mwi-no-match-clear-filters').click();
        await vi.waitFor(() => expect(marketHistoryViewer.filteredListings).toHaveLength(2));
        expect(marketHistoryViewer.filters.selectedItems).toEqual([]);
        expect(marketHistoryViewer.filteredListings).toHaveLength(2);
        marketHistoryViewer.modal = null;
    });

    test('Clear filters also resets the search box and the Type and Status dropdowns', async () => {
        marketHistoryViewer.listings = [row(1, '/items/a'), row(2, '/items/b')];
        marketHistoryViewer.searchTerm = 'zzzqqq';
        marketHistoryViewer.typeFilter = 'buy';
        marketHistoryViewer.statusFilter = 'active';
        const input = (value) => Object.assign(document.createElement('input'), { value });
        marketHistoryViewer.searchBoxEl = input('zzzqqq');
        marketHistoryViewer.typeFilterEl = input('buy');
        marketHistoryViewer.statusFilterEl = input('active');
        proto.applyFilters.call(marketHistoryViewer);
        expect(marketHistoryViewer.filteredListings).toHaveLength(0);

        marketHistoryViewer.modal = document.createElement('div');
        const container = document.createElement('div');
        container.className = 'mwi-market-history-table-container';
        marketHistoryViewer.modal.appendChild(container);
        marketHistoryViewer.renderControls = vi.fn();
        marketHistoryViewer.renderPagination = vi.fn();
        proto.renderTable.call(marketHistoryViewer);
        container.querySelector('.mwi-no-match-clear-filters').click();
        await vi.waitFor(() => expect(marketHistoryViewer.filteredListings).toHaveLength(2));
        expect(marketHistoryViewer.searchTerm).toBe('');
        expect(marketHistoryViewer.typeFilter).toBe('all');
        expect(marketHistoryViewer.statusFilter).toBe('all');
        // The controls are not rebuilt (renderControls returns early once built): the inputs themselves are reset
        expect(marketHistoryViewer.searchBoxEl.value).toBe('');
        expect(marketHistoryViewer.typeFilterEl.value).toBe('all');
        expect(marketHistoryViewer.statusFilterEl.value).toBe('all');
        marketHistoryViewer.modal = null;
        marketHistoryViewer.searchBoxEl = marketHistoryViewer.typeFilterEl = marketHistoryViewer.statusFilterEl = null;
    });

    test.each([
        ['the search box', { searchTerm: 'items/a' }],
        ['the Type dropdown', { typeFilter: 'sell' }],
        ['the Status dropdown', { statusFilter: 'filled' }],
    ])('a selection that %s only hides for now is not removed from the saved filters', (_name, transient) => {
        marketHistoryViewer.listings = [row(1, '/items/a'), { ...row(2, '/items/b', false), status: 'canceled' }];
        marketHistoryViewer.filters.selectedItems = ['/items/a', '/items/b'];
        Object.assign(marketHistoryViewer, transient);
        const names = vi.spyOn(marketHistoryViewer, 'getItemName').mockImplementation((hrid) => hrid);
        proto.applyFilters.call(marketHistoryViewer);
        names.mockRestore();

        expect(marketHistoryViewer.filteredListings).toHaveLength(1);
        expect(marketHistoryViewer.filters.selectedItems).toEqual(['/items/a', '/items/b']);
        expect(marketHistoryViewer.saveFilters).not.toHaveBeenCalled();
    });

    test('the same for the last-fill date range, which is not saved either', () => {
        marketHistoryViewer.listings = [row(1, '/items/a'), row(2, '/items/b')];
        marketHistoryViewer.filters.selectedItems = ['/items/a', '/items/b'];
        marketHistoryViewer.dateBasis = 'fill';
        marketHistoryViewer.fillDateRange = { dateFrom: new Date('2026-10-01'), dateTo: null };
        const predicate = vi.spyOn(marketHistoryViewer, 'datePredicate').mockReturnValue((listing) => listing.id === 1);
        proto.applyFilters.call(marketHistoryViewer);
        predicate.mockRestore();
        marketHistoryViewer.dateBasis = 'listed';
        marketHistoryViewer.fillDateRange = { dateFrom: null, dateTo: null };

        expect(marketHistoryViewer.filteredListings).toHaveLength(1);
        expect(marketHistoryViewer.filters.selectedItems).toEqual(['/items/a', '/items/b']);
    });

    test('a selection that still has company is still cleaned up as before', () => {
        marketHistoryViewer.listings = [row(1, '/items/a'), row(2, '/items/b')];
        marketHistoryViewer.filters.selectedItems = ['/items/a', '/items/gone'];
        proto.applyFilters.call(marketHistoryViewer);

        expect(marketHistoryViewer.filters.selectedItems).toEqual(['/items/a']);
        expect(marketHistoryViewer.filteredListings).toHaveLength(1);
    });
});

describe('deleting a row keeps the page', () => {
    const rows = (n) =>
        Array.from({ length: n }, (_, i) => ({
            id: i + 1,
            itemHrid: '/items/a',
            enhancementLevel: 0,
            isSell: true,
            status: 'filled',
            timestamp: 1000 + i,
            createdTimestamp: new Date(Date.UTC(2026, 9, 1) + i * 60000).toISOString(),
        }));

    beforeEach(() => {
        marketHistoryViewer.filters = {
            dateFrom: null,
            dateTo: null,
            selectedItems: [],
            selectedEnhLevels: [],
            selectedTypes: [],
        };
        marketHistoryViewer.searchTerm = '';
        marketHistoryViewer.typeFilter = 'all';
        marketHistoryViewer.statusFilter = 'all';
        marketHistoryViewer.sortColumn = 'createdTimestamp';
        marketHistoryViewer.sortDirection = 'desc';
        marketHistoryViewer.rowsPerPage = 10;
        marketHistoryViewer.showAll = false;
        // An earlier test in this file leaves applyFilters spied on; these tests need the real one
        marketHistoryViewer.applyFilters = Object.getPrototypeOf(marketHistoryViewer).applyFilters;
        marketHistoryViewer.listings = rows(25);
        marketHistoryViewer.applyFilters();
    });

    test('a row deleted on page 2 stays on page 2', async () => {
        marketHistoryViewer.currentPage = 2;
        await marketHistoryViewer.deleteListing(15);
        expect(marketHistoryViewer.currentPage).toBe(2);
        expect(marketHistoryViewer.listings).toHaveLength(24);
    });

    test('the only row left on the last page moves to the new last page', async () => {
        marketHistoryViewer.listings = rows(21);
        marketHistoryViewer.applyFilters();
        marketHistoryViewer.currentPage = 3;
        // 21 rows: page 3 holds one. Deleting it empties that page, so the view lands on the new last page
        await marketHistoryViewer.deleteListing(1);
        expect(marketHistoryViewer.currentPage).toBe(2);
    });

    test('deleting the last row of all leaves page 1', async () => {
        marketHistoryViewer.listings = rows(1);
        marketHistoryViewer.applyFilters();
        marketHistoryViewer.currentPage = 1;
        await marketHistoryViewer.deleteListing(1);
        expect(marketHistoryViewer.currentPage).toBe(1);
    });
});

describe('deleteListing right after a backup restore', () => {
    beforeEach(() => {
        vi.stubGlobal('alert', vi.fn());
        marketHistoryViewer.listings = [{ id: 7, timestamp: 1, status: 'filled' }];
        marketHistoryViewer.filteredListings = [...marketHistoryViewer.listings];
        marketHistoryViewer.renderTable = vi.fn();
    });
    afterEach(() => {
        delete storageMock.isRestorePending;
        vi.unstubAllGlobals();
    });

    test('a refused deletion record says to reload, and the row stays', async () => {
        estimatedListingAgeMock.deleteListing.mockResolvedValueOnce(false);
        storageMock.isRestorePending = vi.fn((store, key) => store === 'marketListings' && key.includes('market123'));

        await marketHistoryViewer.deleteListing(7);

        expect(alert).toHaveBeenCalledTimes(1);
        expect(alert.mock.calls[0][0]).toMatch(/Reload the page/);
        expect(marketHistoryViewer.listings.map((l) => l.id)).toEqual([7]);
    });

    test('a refused deletion with no restore pending keeps the try-again message', async () => {
        estimatedListingAgeMock.deleteListing.mockResolvedValueOnce(false);
        storageMock.isRestorePending = vi.fn(() => false);

        await marketHistoryViewer.deleteListing(7);

        expect(alert.mock.calls[0][0]).toMatch(/Try again/);
        expect(marketHistoryViewer.listings.map((l) => l.id)).toEqual([7]);
    });
});

describe('the date choice is remembered', () => {
    /** Draw the real controls and hand back the Listed date / Last recorded fill box */
    const dateBox = () => {
        const viewer = marketHistoryViewer;
        viewer.modal = document.createElement('div');
        viewer.modal.innerHTML = '<div class="mwi-market-history-controls"></div>';
        Object.getPrototypeOf(viewer).renderControls.call(viewer);
        return viewer.modal.querySelector('[aria-label="Market History date basis"]');
    };

    /** Off and on again, as a page load or a character switch does */
    const restart = async () => {
        marketHistoryViewer.disable();
        marketHistoryViewer.isInitialized = false;
        settingsMock.market_showHistoryViewer = true;
        await marketHistoryViewer.initialize();
    };

    afterEach(() => {
        marketHistoryViewer.disable();
        marketHistoryViewer.modal = null;
        delete settingsMock.market_showHistoryViewer;
    });

    test('picking Last recorded fill, then Listed date, each survives a restart', async () => {
        for (const choice of ['fill', 'listed']) {
            const box = dateBox();
            box.value = choice;
            box.dispatchEvent(new Event('change'));
            await restart();
            expect(marketHistoryViewer.dateBasis).toBe(choice);
            expect(dateBox().value).toBe(choice);
        }
    });

    test('nothing saved, or a value this build does not know, opens on the listed date', async () => {
        await restart();
        expect(marketHistoryViewer.dateBasis).toBe('listed');
        storageMock.storeFor('settings').set('marketHistoryDateBasis', 'something_newer');
        await restart();
        expect(marketHistoryViewer.dateBasis).toBe('listed');
    });
});

/** A button at a known place; `scrollPage` moves it up and announces the scroll, as scrolling would */
function placeFollowAnchor(element, top = 100) {
    element.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 10, right: 90, width: 80, height: 20 });
    return element;
}
function scrollFollowPage(element) {
    placeFollowAnchor(element, 60);
    document.dispatchEvent(new Event('scroll'));
}

describe('a column filter popup follows its button', () => {
    afterEach(() => {
        marketHistoryViewer.closeModal();
        document.body.innerHTML = '';
    });

    test('moves with a scroll, and closes with the window', () => {
        document.body.innerHTML = '';
        marketHistoryViewer.modal = null;
        marketHistoryViewer.createModal();
        marketHistoryViewer.filters = {
            dateFrom: null,
            dateTo: null,
            selectedItems: [],
            selectedEnhLevels: [],
            selectedTypes: [],
        };
        Object.getPrototypeOf(marketHistoryViewer).renderTable.call(marketHistoryViewer);
        const button = placeFollowAnchor(marketHistoryViewer.modal.querySelector('button[data-filter-column]'));
        button.click();
        const popup = marketHistoryViewer.activeFilterPopup;
        expect(popup.style.top).toBe('125px');
        scrollFollowPage(button);
        expect(popup.style.top).toBe('85px');
        marketHistoryViewer.closeModal();
        expect(popup.isConnected).toBe(false);
        expect(marketHistoryViewer.stopPopupFollow).toBeNull();
    });
});

describe('a column filter popup opened near the right edge', () => {
    const width = window.innerWidth;

    afterEach(() => {
        Object.assign(window, { innerWidth: width });
        marketHistoryViewer.closeFilterPopup();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    /** Open the item filter under a button at `left`, the popup being 326 px wide; returns where it lands */
    function openAt(left, innerWidth) {
        Object.assign(window, { innerWidth });
        const popup = document.createElement('div');
        popup.getBoundingClientRect = () => {
            const x = parseFloat(popup.style.left);
            return { left: x, right: x + 326, top: 0, bottom: 300, width: 326, height: 300 };
        };
        vi.spyOn(marketHistoryViewer, 'createItemFilterPopup').mockReturnValue(popup);
        const button = document.createElement('button');
        button.getBoundingClientRect = () => ({ left, right: left + 14, top: 100, bottom: 120 });
        document.body.appendChild(button);
        marketHistoryViewer.showFilterPopup('itemHrid', button);
        return popup.style.left;
    }

    test('is pulled back inside a phone screen', () => {
        expect(openAt(135, 375)).toBe('41px');
    });

    test('stays under its button where it fits', () => {
        expect(openAt(135, 1280)).toBe('135px');
    });

    test('is not pushed past the left edge on a screen narrower than itself', () => {
        expect(openAt(135, 320)).toBe('8px');
    });
});
