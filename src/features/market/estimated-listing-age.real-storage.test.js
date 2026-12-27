/**
 * The listing log with two tabs of one character open: the real core/storage.js, its folds and the real listing
 * archive, over one shared fake database.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createFakeBrowser } from '../../__fixtures__/fake-idb.js';

vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'A',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: () => {},
        off: () => {},
        getMarketListings: () => [],
        getCurrentCharacterId: () => 'A',
        getCurrentCharacterGameMode: () => 'standard',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { updatePrice: () => {}, updatePrices: () => {} } }));

const STORE = 'marketListings';
const LOG = 'marketListingTimestamps_A';
const GRAVES = 'marketListingGraves_A';
const now = Date.now();
const row = (id) => ({
    id,
    timestamp: now,
    createdTimestamp: new Date(now).toISOString(),
    itemHrid: '/items/cheese',
    enhancementLevel: 0,
    price: 100,
    orderQuantity: 10,
    filledQuantity: 10,
    isSell: true,
    status: 'filled',
});

let browser;

/** A tab: its own copy of the modules, over the shared database */
async function openTab() {
    vi.resetModules();
    const { default: storage } = await import('../../core/storage.js');
    const { default: age } = await import('./estimated-listing-age.js');
    const { db, holds } = browser.connect();
    storage.db = db;
    await age.loadHistoricalData();
    return { age, storage, db, holds };
}

/** Stop a tab at its next write, before the transaction reads or writes anything */
function stopWrite(tab) {
    const open = tab.db.transaction;
    let release;
    let arrive;
    const gate = new Promise((resolve) => (release = resolve));
    const reached = new Promise((resolve) => (arrive = resolve));
    tab.db.transaction = (stores, mode) => {
        if (mode !== 'readwrite') return open(stores, mode);
        tab.db.transaction = open;
        tab.holds.start = gate;
        const transaction = open(stores, mode);
        tab.holds.start = null;
        arrive();
        return transaction;
    };
    return { reached, release };
}

const data = () => browser.stores.get(STORE);
const ids = (rows) => rows.map((listing) => listing.id);
/** What a page opened now shows, once it has loaded */
const shownAfterReload = async () => ids(await (await openTab()).age.allPersonalListings());
/** A listing recorded by a tab, as a market message does it */
const record = (tab, id) => {
    tab.age.knownListings.push(row(id));
    return tab.age.saveHistoricalData();
};

beforeEach(() => {
    browser = createFakeBrowser([STORE, 'settings']);
    data().set(LOG, [row(1), row(2), row(3), row(4), row(5)]);
});
afterEach(() => vi.restoreAllMocks());

describe('a listing deleted in one tab while the other stores a new one', () => {
    test('the new listing is kept and the deleted one is gone after a reload', async () => {
        const [a, b] = [await openTab(), await openTab()];
        const stop = stopWrite(b);
        const saving = record(b, 6);
        await stop.reached;
        await a.age.deleteListing(2);
        stop.release();
        expect(await saving).toBe(true);

        expect(Object.keys(data().get(GRAVES).removed)).toEqual(['2']);
        expect(await shownAfterReload()).toEqual([1, 3, 4, 5, 6]);
        expect(ids(data().get(LOG))).toEqual([1, 3, 4, 5, 6]);
        await record(b, 7);
        expect(ids(data().get(LOG))).toEqual([1, 3, 4, 5, 6, 7]);
    });

    test('the deletion keeps a listing the other tab stores just before it lands', async () => {
        const [a, b] = [await openTab(), await openTab()];
        await record(b, 6);
        await a.age.deleteListing(2);
        expect(ids(data().get(LOG))).toEqual([1, 3, 4, 5, 6]);
    });

    test('a later deletion here does not write back what the other tab deleted', async () => {
        const [a, b] = [await openTab(), await openTab()];
        await b.age.deleteListing(2);
        await a.age.deleteListing(3);
        expect(ids(data().get(LOG))).toEqual([1, 4, 5]);
        expect(ids(a.age.knownListings)).toEqual([1, 4, 5]);
        expect(Object.keys(data().get(GRAVES).removed)).toEqual(['2', '3']);
    });
});

describe('the history cleared in one tab while the other saves', () => {
    test('only the listing stored after it is left', async () => {
        const [a, b] = [await openTab(), await openTab()];
        const stop = stopWrite(b);
        const saving = record(b, 6);
        await stop.reached;
        await a.age.clearPersonalListings();
        stop.release();
        await saving;

        expect(await shownAfterReload()).toEqual([6]);
        expect(ids(data().get(LOG))).toEqual([6]);
    });

    test('a deletion in the other tab, still holding the old log, does not write the history back', async () => {
        const [a, b] = [await openTab(), await openTab()];
        await a.age.clearPersonalListings();
        await b.age.deleteListing(3);
        expect(data().get(LOG)).toEqual([]);
        expect(b.age.knownListings).toEqual([]);
    });
});

test('a save under way when the history is cleared does not write it back', async () => {
    const { age, storage } = await openTab();
    // The save has read the log and its deletions; the clear has emptied memory but not yet recorded its own
    const tryGet = storage.tryGet.bind(storage);
    let clearing;
    vi.spyOn(storage, 'tryGet').mockImplementation(async (key, store) => {
        const probe = await tryGet(key, store);
        if (key === GRAVES && !clearing) clearing = age.clearPersonalListings();
        return probe;
    });
    await record({ age }, 6);
    await clearing;
    expect(data().get(LOG)).toEqual([]);
    expect(age.knownListings).toEqual([]);
});

test('an import after a deletion brings the row back in every tab, while the other tab saves', async () => {
    const [a, b] = [await openTab(), await openTab()];
    await a.age.deleteListing(2);
    expect((await a.age.importListingsDetailed([row(2)])).ok).toBe(true);
    await record(b, 6);
    expect(await shownAfterReload()).toEqual([1, 2, 3, 4, 5, 6]);
});
