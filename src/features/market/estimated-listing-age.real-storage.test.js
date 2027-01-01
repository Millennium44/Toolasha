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

describe('a sync pull under an open page', () => {
    const ANCHORS = 'marketListingAnchors';
    const open = (id, filledQuantity = 0) => ({ ...row(id), filledQuantity, status: 'unknown' });
    /** A tab with the real sync beside the log */
    async function syncingTab() {
        const tab = await openTab();
        tab.age.isInitialized = true;
        // No document here to redraw the age columns in
        tab.age._scheduleOrderBookRepaint = () => {};
        // The sync waits on the real database opening, which the fake one stands in for
        tab.storage.ready = Promise.resolve(true);
        tab.storage.available = true;
        const { applyPayload } = await import('../sync/sync-payload.js');
        tab.pull = (entries) =>
            applyPayload(
                JSON.stringify({
                    formatVersion: 1,
                    exportedAt: new Date(now).toISOString(),
                    stores: { [STORE]: entries },
                })
            );
        return tab;
    }
    /** What the page holds, once what a pull announced has been read */
    const held = (tab) => new Map(tab.age.knownListings.map((listing) => [listing.id, listing]));
    const dead = (id) => ({ removed: { [id]: Date.now() }, clearedThrough: 0 });

    test('nothing is latched, memory takes the pulled rows, and a later save puts no older copy back', async () => {
        data().set(LOG, [open(1), row(2), row(3)]);
        const tab = await syncingTab();
        const archived = { ...row(50), timestamp: now - 200 * 86_400_000 };
        const month = new Date(archived.timestamp).toISOString().slice(0, 7);
        const pulled = {
            [LOG]: [open(1, 7), row(2), row(9)],
            [GRAVES]: dead(3),
            [ANCHORS]: [{ id: 77, timestamp: now }],
            [`marketListingArchiveRec_A_${month}`]: [archived],
            marketListingTimestamps: [row(900)],
        };
        await tab.pull(pulled);

        for (const key of Object.keys(pulled)) expect(tab.storage.isRestorePending(STORE, key), key).toBe(false);
        // A save from the memory of before the pull, should one be queued, is the worst order there is
        tab.age.knownListings = tab.age.knownListings.map((listing) => (listing.id === 1 ? open(1, 2) : listing));
        await tab.age.saveHistoricalData();

        await vi.waitFor(() => expect([...held(tab).keys()]).toEqual([1, 2, 9]));
        expect(held(tab).get(1).filledQuantity).toBe(7);
        expect(
            data()
                .get(LOG)
                .find((listing) => listing.id === 1).filledQuantity
        ).toBe(7);
        expect(tab.age.anchors.some((anchor) => anchor.id === 77)).toBe(true);
    });

    test('random order of updates, deletions, pulls and reloads: no row lost, set back or brought back', async () => {
        // Run at 200 and more when this code changes
        const seeds = 4;
        for (let seed = 1; seed <= seeds; seed++) {
            let n = seed * 104_729;
            const random = (max) => {
                n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff;
                return (n >> 8) % max;
            };
            data().clear();
            const model = new Map([1, 2, 3, 4].map((id) => [id, 0]));
            data().set(
                LOG,
                [1, 2, 3, 4].map((id) => open(id))
            );
            let tab = await syncingTab();
            let next = 5;
            const trail = [];
            const some = () => [...model.keys()][random(model.size)];
            /** A market message: the fill count moves here, and the save is left to its debounce */
            const update = (id) => {
                model.set(id, (model.get(id) ?? 0) + 1);
                tab.age.recordListings([{ ...open(id, model.get(id)), status: '/market_listing_status/active' }]);
            };
            for (let step = 0; step < 10; step++) {
                const op = ['update', 'update', 'new', 'delete', 'pull', 'pull', 'reload'][random(7)];
                trail.push(op);
                if (op === 'update') update(some());
                else if (op === 'new') update(next++);
                else if (op === 'delete' && model.size > 2) {
                    const id = some();
                    await tab.age.deleteListing(id);
                    model.delete(id);
                } else if (op === 'pull') {
                    // The other device holds what this one last stored, moves a listing on, finds one, deletes one
                    const theirs = data()
                        .get(LOG)
                        .filter((listing) => model.has(listing.id));
                    const ahead = theirs[random(theirs.length)];
                    const gone = model.size > 3 && random(3) === 0 ? theirs.find((l) => l.id !== ahead.id)?.id : null;
                    model.set(ahead.id, model.get(ahead.id) + 2);
                    const fresh = next++;
                    model.set(fresh, 1);
                    const log = theirs
                        .filter((listing) => listing.id !== gone)
                        .map((listing) => (listing === ahead ? open(ahead.id, model.get(ahead.id)) : listing));
                    if (gone) model.delete(gone);
                    const pulling = tab.pull({
                        [LOG]: [...log, open(fresh, 1)],
                        ...(gone ? { [GRAVES]: dead(gone) } : {}),
                    });
                    const mine = some();
                    if (random(2) && mine !== ahead.id && mine !== fresh) update(mine);
                    await pulling;
                } else if (op === 'reload') {
                    await tab.age.flushPendingSave();
                    tab = await syncingTab();
                }
            }
            await tab.age.flushPendingSave();
            const context = `seed ${seed}: ${trail.join(' ')}`;
            const want = [...model].sort((a, b) => a[0] - b[0]);
            const counts = (rows) => rows.map((listing) => [listing.id, listing.filledQuantity]);
            await vi.waitFor(() => expect(counts(tab.age.knownListings), `${context}, memory`).toEqual(want));
            expect(counts((await syncingTab()).age.knownListings), `${context}, disk`).toEqual(want);
        }
    });
});
