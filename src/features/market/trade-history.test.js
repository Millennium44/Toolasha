/**
 * Personal Trade History — persistence of the per-item last buy/sell prices.
 *
 * A failed read must not blank the map, a save must not overwrite prices
 * another tab recorded, and a save that cannot read first must not write.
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
        getJSON: vi.fn(async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        }),
        /** Runs once, just before the next write lands: a sync pull storing a value in the meantime */
        beforeSet: null,
        setJSON: vi.fn(async (key, value, store = 'settings', _immediate, options) => {
            const intervening = storageMock.beforeSet;
            storageMock.beforeSet = null;
            intervening?.();
            const map = storeFor(store);
            // A folding write is handed what is stored when it lands, as the real one is
            const folded = options?.fold ? (options.fold(map.get(key), value) ?? value) : value;
            map.set(key, structuredClone(folded));
            return true;
        }),
    };
});

const dataManagerMock = vi.hoisted(() => {
    const handlers = {};
    return {
        characterId: 'market123',
        on: (event, handler) => {
            (handlers[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            handlers[event] = (handlers[event] || []).filter((h) => h !== handler);
        },
        // Fires the module-level 'character_switched' subscription registered
        // when trade-history.js first loaded. Returns a promise so a test can
        // await the (fire-and-forget in production) async handler settling.
        _emit: (event, data) => Promise.all((handlers[event] || []).map((handler) => handler(data))),
        getCurrentCharacterId: () => dataManagerMock.characterId,
    };
});

const configMock = vi.hoisted(() => ({
    tradeHistoryEnabled: true,
    /** Subscribers registered through config.onSettingsLoaded() */
    loadedCallbacks: [],
    /** Stand in for loadSettings() finishing: the map is populated and the channel fires. */
    fireSettingsLoaded() {
        for (const cb of configMock.loadedCallbacks) cb();
    },
}));

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({ default: dataManagerMock }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => configMock.tradeHistoryEnabled,
        onSettingChange: () => {},
        onSettingsLoaded: (cb) => {
            configMock.loadedCallbacks.push(cb);
            return () => {};
        },
    },
}));

const { default: tradeHistory, mergeHistory, pruneHistory } = await import('./trade-history.js');
const {
    buildListingsUpdated,
    buildPartlyFilledBuy,
    buildCancelledPartlyFilledBuy,
    buildFilledBuyUncollected,
    buildCollectedBuy,
} = await import('../../__fixtures__/wire/market.js');
const { mergeForKey, announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');

const KEY = 'tradeHistory_market123';
const NOW = 1_800_000_000_000;
const stored = () => storageMock.storeFor('settings').get(KEY);

/**
 * A filled order, as `market_listings_updated` reports it.
 * @param {string} itemHrid - Item
 * @param {boolean} isSell - Side
 * @param {number} price - Price
 * @returns {Object} Order
 */
const order = (itemHrid, isSell, price) => ({ itemHrid, enhancementLevel: 0, isSell, price, filledQuantity: 1 });

beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    storageMock.reset();
    storageMock.unavailable = false;
    dataManagerMock.characterId = 'market123';
    configMock.tradeHistoryEnabled = true;
    tradeHistory.characterId = 'market123';
    tradeHistory.history = {};
    tradeHistory._seenFills = new Map();
    tradeHistory._seenDirty = false;
    tradeHistory.isLoaded = false;
    tradeHistory.isInitialized = false;
    tradeHistory._saveChain = null;
    tradeHistory._cancelScheduledSave();
    for (const fn of [storageMock.getJSON, storageMock.setJSON, storageMock.tryGet]) fn.mockClear();
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('mergeHistory', () => {
    test('folds per item and per side, the fresh side winning', () => {
        expect(
            mergeHistory(
                { '/items/a:0': { buy: 1, sell: 2 }, '/items/b:0': { sell: 5 } },
                { '/items/a:0': { buy: 3 }, '/items/c:0': { buy: 7 } }
            )
        ).toEqual({ '/items/a:0': { buy: 3, sell: 2 }, '/items/b:0': { sell: 5 }, '/items/c:0': { buy: 7 } });
        expect(mergeHistory(null, [])).toEqual({});
    });

    test('keeps the newest observation per side across devices', () => {
        expect(
            mergeHistory(
                { '/items/a:0': { buy: 100, buyAt: 300, sell: 200, sellAt: 100 } },
                { '/items/a:0': { buy: 90, buyAt: 200, sell: 220, sellAt: 400 } }
            )
        ).toEqual({ '/items/a:0': { buy: 100, buyAt: 300, sell: 220, sellAt: 400 } });
    });

    test('timestamped observations beat legacy values whose age is unknowable', () => {
        expect(
            mergeHistory(
                { '/items/a:0': { buy: 100, buyAt: 300, sell: 200 } },
                { '/items/a:0': { buy: 90, sell: 220, sellAt: 400 } }
            )
        ).toEqual({ '/items/a:0': { buy: 100, buyAt: 300, sell: 220, sellAt: 400 } });
    });
});

describe('pruneHistory', () => {
    test('leaves a map that fits alone', () => {
        const small = { a: { buy: 1 }, b: { sell: 2 } };
        expect(pruneHistory(small)).toBe(small);
        expect(pruneHistory(undefined)).toBeUndefined();
    });

    test('drops the longest-ago entries once the map is over the cap', () => {
        const big = {};
        for (let i = 0; i < 4100; i++) big[`/items/i${i}:0`] = { buy: i, buyAt: i + 1 };

        const pruned = pruneHistory(big);

        expect(Object.keys(pruned)).toHaveLength(4000);
        expect(pruned['/items/i0:0']).toBeUndefined();
        expect(pruned['/items/i99:0']).toBeUndefined();
        expect(pruned['/items/i100:0']).toEqual({ buy: 100, buyAt: 101 });
        expect(pruned['/items/i4099:0']).toEqual({ buy: 4099, buyAt: 4100 });
    });

    test('entries of one age (legacy ones, with no stamp) are cut by key, whatever order they were folded in', () => {
        // Insertion order made the cut depend on which copy a merge folded into which: two devices at the cap
        // kept different sets and traded the difference back and forth on every sync
        const keys = Array.from({ length: 4100 }, (_, i) => `/items/i${String(i).padStart(4, '0')}:0`);
        const forwards = Object.fromEntries(keys.map((key) => [key, { buy: 1 }]));
        const backwards = Object.fromEntries([...keys].reverse().map((key) => [key, { buy: 1 }]));

        const a = pruneHistory(forwards);
        const b = pruneHistory(backwards);

        expect(Object.keys(a)).toHaveLength(4000);
        expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
        expect(a['/items/i0099:0']).toBeUndefined();
        expect(a['/items/i0100:0']).toBeDefined();
    });

    test('keeps recently updated old keys instead of relying on insertion order', () => {
        const big = {};
        for (let i = 0; i < 4001; i++) big[`item-${i}`] = { buy: i, buyAt: i + 1 };
        big['item-0'].buyAt = 10_000;

        const pruned = pruneHistory(big);

        expect(pruned['item-0']).toBeDefined();
        expect(pruned['item-1']).toBeUndefined();
    });
});

describe('a sync fold of a capped history with an earlier copy of it', () => {
    // With one device, every automatic push folds this device's map with the gist's, which is this device's
    // own earlier upload. That copy holds what the save has since pruned, and the uncapped union put it all
    // back: the gist grew without bound and every exchange at the cap brought "news" the next save pruned
    const fold = () => mergeForKey('settings', KEY);

    /** A history at the cap, then one more fill saved: the copies before and after that save */
    async function atTheCap({ legacy = 0 } = {}) {
        const full = {};
        for (let i = 0; i < legacy; i++) full[`/items/old${String(i).padStart(4, '0')}:0`] = { buy: 1 };
        for (let i = legacy; i < 4000; i++) full[`/items/i${i}:0`] = { buy: i, buyAt: NOW - 100_000 + i };
        storageMock.storeFor('settings').set(KEY, full);
        await tradeHistory.loadHistory();
        const before = structuredClone(stored());

        tradeHistory.handleMarketUpdate({ endMarketListings: [order('/items/fresh', true, 9)] });
        await tradeHistory.flushSave();
        return { before, after: structuredClone(stored()) };
    }

    test('the fold hands back this device’s map, in either order the sync asks it', async () => {
        for (const legacy of [0, 50]) {
            storageMock.reset();
            tradeHistory.history = {};
            const { before, after } = await atTheCap({ legacy });
            const { merge, foldPull } = fold();

            expect(Object.keys(after)).toHaveLength(4000);
            expect(merge(after, before)).toEqual(after);
            expect(foldPull(after, merge(after, before))).toEqual(after);
            expect(Object.keys(merge(before, after)).sort()).toEqual(Object.keys(after).sort());
        }
    });

    test('two devices’ different histories still fold to one map, held to the cap', () => {
        const mine = {};
        const theirs = {};
        for (let i = 0; i < 3000; i++) mine[`/items/m${i}:0`] = { buy: i, buyAt: 1000 + i };
        for (let i = 0; i < 3000; i++) theirs[`/items/t${i}:0`] = { sell: i, sellAt: 1500 + i };

        const forwards = fold().merge(mine, theirs);
        const backwards = fold().merge(theirs, mine);

        expect(Object.keys(forwards)).toHaveLength(4000);
        expect(forwards).toEqual(backwards);
    });
});

describe('only a new fill is a trade', () => {
    const send = (row) => tradeHistory.handleMarketUpdate(buildListingsUpdated([row]));

    beforeEach(() => tradeHistory._seenFills?.clear());

    test('collecting an older filled order does not replace the price of a later trade', () => {
        send(buildFilledBuyUncollected());
        send(buildFilledBuyUncollected({ id: 900299, price: 40000 }));
        send(buildCollectedBuy());

        expect(tradeHistory.getHistory('/items/sugar')).toMatchObject({ buy: 40000 });
    });

    test('canceling a partly filled order does not either, and a further fill of it does', () => {
        send(buildPartlyFilledBuy());
        send(buildPartlyFilledBuy({ id: 900299, price: 500 }));
        send(buildCancelledPartlyFilledBuy());
        expect(tradeHistory.getHistory('/items/cheese')).toMatchObject({ buy: 500 });

        send(buildPartlyFilledBuy({ id: 900299, price: 500, filledQuantity: 5 }));
        send(buildPartlyFilledBuy({ filledQuantity: 6 }));
        expect(tradeHistory.getHistory('/items/cheese')).toMatchObject({ buy: 584 });
    });

    test('an order filled while away is recorded when it is collected', () => {
        send(buildCollectedBuy());
        expect(tradeHistory.getHistory('/items/sugar')).toMatchObject({ buy: 45280 });
    });
});

describe('a fill already recorded stays recorded across a reload', () => {
    const send = (row) => tradeHistory.handleMarketUpdate(buildListingsUpdated([row]));
    const reload = async () => {
        await tradeHistory.flushSave();
        tradeHistory.history = {};
        tradeHistory._seenFills = new Map();
        tradeHistory._seenDirty = false;
        tradeHistory.isLoaded = false;
        await tradeHistory.loadHistory();
    };

    beforeEach(() => {
        tradeHistory._seenFills = new Map();
        tradeHistory._seenDirty = false;
    });

    test('collecting or canceling an older order after a reload keeps the later price', async () => {
        send(buildFilledBuyUncollected());
        send(buildPartlyFilledBuy());
        send(buildFilledBuyUncollected({ id: 900299, price: 40000 }));
        send(buildPartlyFilledBuy({ id: 900298, price: 500 }));
        await reload();

        send(buildCollectedBuy());
        send(buildCancelledPartlyFilledBuy());

        expect(tradeHistory.getHistory('/items/sugar')).toMatchObject({ buy: 40000 });
        expect(tradeHistory.getHistory('/items/cheese')).toMatchObject({ buy: 500 });
    });

    test('a listing that filled further while away is still recorded', async () => {
        send(buildPartlyFilledBuy());
        send(buildPartlyFilledBuy({ id: 900299, price: 500 }));
        await reload();

        send(buildPartlyFilledBuy({ filledQuantity: 6 }));

        expect(tradeHistory.getHistory('/items/cheese')).toMatchObject({ buy: 584 });
    });

    test('a fill is not marked recorded when its price could not be saved', async () => {
        storageMock.setJSON.mockResolvedValueOnce(false);
        send(buildFilledBuyUncollected());
        await reload();

        send(buildCollectedBuy());

        expect(tradeHistory.getHistory('/items/sugar')).toMatchObject({ buy: 45280 });
    });

    test('one character’s recorded fills are not filed under another', async () => {
        send(buildFilledBuyUncollected());
        dataManagerMock.characterId = 'other';
        await tradeHistory.handleCharacterSwitch();
        send(buildFilledBuyUncollected({ id: 900299 }));
        await tradeHistory.flushSave();

        const seen = (id) => storageMock.storeFor('settings').get(`toolasha_local_tradeSeenFills_${id}`);
        expect(seen('market123').map(([id]) => id)).toEqual([buildFilledBuyUncollected().id]);
        expect(seen('other').map(([id]) => id)).toEqual([900299]);
        tradeHistory.disable();
    });
});

describe('a switch and a reload around a save still in flight', () => {
    const send = (row) => tradeHistory.handleMarketUpdate(buildListingsUpdated([row]));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const SEEN = 'toolasha_local_tradeSeenFills_market123';
    let release;
    let plain;

    /** Every write waits on `release`, as the real debounced one waits on its timer */
    beforeEach(() => {
        plain = storageMock.setJSON.getMockImplementation();
        const gate = new Promise((resolve) => (release = resolve));
        storageMock.setJSON.mockImplementation(async (...args) => {
            await gate;
            return plain(...args);
        });
    });

    afterEach(async () => {
        release();
        await tradeHistory.flushSave();
        storageMock.setJSON.mockImplementation(plain);
        tradeHistory.disable();
    });

    test('the arriving character is loaded clean, and the departing save lands under its own key', async () => {
        storageMock.storeFor('settings').set('tradeHistory_alt', { '/items/log:0': { buy: 120, buyAt: 1 } });
        await tradeHistory.initialize();
        send(buildFilledBuyUncollected());

        // data-manager's order: the registry tears down, the id moves, then this module's own listener and
        // the registry's re-initialize answer `character_switched`
        tradeHistory.disable();
        dataManagerMock.characterId = 'alt';
        const switched = dataManagerMock._emit('character_switched', { newId: 'alt' });
        await tradeHistory.initialize();

        expect(tradeHistory.history).toEqual({ '/items/log:0': { buy: 120, buyAt: 1 } });
        expect(tradeHistory.isLoaded).toBe(true);
        release();
        await switched;
        await tradeHistory.flushSave();
        expect(tradeHistory.history).toEqual({ '/items/log:0': { buy: 120, buyAt: 1 } });
        expect(Object.keys(stored())).toEqual(['/items/sugar:0']);
        expect(storageMock.storeFor('settings').get('tradeHistory_alt')).toEqual({
            '/items/log:0': { buy: 120, buyAt: 1 },
        });
    });

    test('the mark is queued with the price, not after it has landed', async () => {
        send(buildFilledBuyUncollected());
        tradeHistory.flushSave();
        await settle();

        expect(storageMock.setJSON.mock.calls.map(([key]) => key)).toEqual([KEY, SEEN]);
    });

    test('a mark that landed without its price does not hide the fill', async () => {
        storageMock.setJSON.mockImplementation(async (key, ...rest) => key !== KEY && plain(key, ...rest));
        send(buildFilledBuyUncollected());
        await tradeHistory.flushSave();
        expect(storageMock.storeFor('settings').get(SEEN)).toHaveLength(1);

        tradeHistory.history = {};
        tradeHistory._seenFills = new Map();
        await tradeHistory.loadHistory();
        send(buildCollectedBuy());

        expect(tradeHistory.getHistory('/items/sugar')).toMatchObject({ buy: 45280 });
    });
});

describe('saves are gathered rather than made per fill', () => {
    test('a burst of fills produces one read-merge-write', async () => {
        tradeHistory.handleMarketUpdate({ endMarketListings: [order('/items/a', true, 1)] });
        tradeHistory.handleMarketUpdate({ endMarketListings: [order('/items/b', true, 2)] });
        tradeHistory.handleMarketUpdate({ endMarketListings: [order('/items/c', false, 3)] });
        expect(storageMock.setJSON).not.toHaveBeenCalled();

        await tradeHistory.flushSave();

        expect(storageMock.setJSON).toHaveBeenCalledTimes(1);
        expect(storageMock.tryGet).toHaveBeenCalledTimes(1);
        expect(stored()).toEqual({
            '/items/a:0': { sell: 1, sellAt: NOW },
            '/items/b:0': { sell: 2, sellAt: NOW },
            '/items/c:0': { buy: 3, buyAt: NOW },
        });
    });

    test('a fill with no enhancementLevel on the wire is keyed the same as a lookup for level 0', async () => {
        // Most non-equipment orders come back with enhancementLevel omitted rather
        // than explicitly 0; the write key must normalize like every reader does.
        tradeHistory.handleMarketUpdate({
            endMarketListings: [{ itemHrid: '/items/a', isSell: true, price: 5, filledQuantity: 1 }],
        });

        expect(tradeHistory.getHistory('/items/a', 0)).toEqual({ sell: 5, sellAt: NOW });
        expect(tradeHistory.getHistory('/items/a')).toEqual({ sell: 5, sellAt: NOW });
    });
});

describe('belt rename', () => {
    test('a last price recorded under a belt old hrid is found under the new one, the newer side winning', () => {
        tradeHistory.history = {
            '/items/large_talisman_belt:0': { buy: 100, buyAt: 5, sell: 900, sellAt: 50 },
            '/items/orions_belt:0': { buy: 120, buyAt: 20 },
        };
        expect(tradeHistory.getHistory('/items/orions_belt')).toEqual({ buy: 120, buyAt: 20, sell: 900, sellAt: 50 });
        expect(tradeHistory.getHistory('/items/large_talisman_belt')).toEqual({
            buy: 120,
            buyAt: 20,
            sell: 900,
            sellAt: 50,
        });
        expect(tradeHistory.getHistory('/items/dragon_belt')).toBeNull();
    });
});

describe('a write queued before a sync pull lands keeps both', () => {
    test('a price a pull stores between the probe and the write is folded in, not written over', async () => {
        tradeHistory.history = { '/items/mine:0': { sell: 1, sellAt: NOW } };
        // The pull lands after the save has probed storage and before its debounced write does
        storageMock.beforeSet = () => {
            storageMock.storeFor('settings').set(KEY, { '/items/pulled:0': { buy: 7, buyAt: NOW } });
        };

        expect(await tradeHistory.saveHistory()).toBe(true);

        expect(Object.keys(stored()).sort()).toEqual(['/items/mine:0', '/items/pulled:0']);
    });

    test('a pulled price is in memory when a display is told of it, and another record tells nobody', async () => {
        tradeHistory.isLoaded = true;
        storageMock.storeFor('settings').set(KEY, { '/items/pulled:0': { buy: 7, buyAt: NOW } });
        const seen = [];
        const stop = tradeHistory.onAdopted(() => seen.push(tradeHistory.getHistory('/items/pulled')?.buy));

        announceSyncPullApplied({ settings: ['other'] });
        announceSyncPullApplied({ settings: [KEY] });
        await vi.waitFor(() => expect(seen).toEqual([7]));
        stop();
    });
});

describe('the history cannot be wiped by a failed read or a stale copy', () => {
    test('a load while storage is unavailable keeps the in-memory map rather than blanking it', async () => {
        tradeHistory.history = { '/items/a:0': { buy: 10 } };
        storageMock.unavailable = true;

        await tradeHistory.loadHistory();

        expect(tradeHistory.history).toEqual({ '/items/a:0': { buy: 10 } });
        expect(tradeHistory.isLoaded).toBe(true);
    });

    test('a load folds what is stored under what is in memory', async () => {
        storageMock.storeFor('settings').set(KEY, { '/items/a:0': { buy: 1, sell: 2 } });
        tradeHistory.history = { '/items/a:0': { buy: 3 } };

        await tradeHistory.loadHistory();

        expect(tradeHistory.history).toEqual({ '/items/a:0': { buy: 3, sell: 2 } });
        expect(tradeHistory.getHistory('/items/a')).toEqual({ buy: 3, sell: 2 });
    });

    test('a save while storage cannot be read is skipped, not written blind over the stored map', async () => {
        storageMock.storeFor('settings').set(KEY, { '/items/a:0': { buy: 1 }, '/items/b:0': { sell: 2 } });
        // The failure mode that used to wipe histories: memory emptied by a
        // failed load, then a fill saves that emptiness back
        tradeHistory.history = {};
        storageMock.unavailable = true;

        tradeHistory.handleMarketUpdate({ endMarketListings: [order('/items/c', true, 9)] });
        await tradeHistory.flushSave();

        expect(stored()).toEqual({ '/items/a:0': { buy: 1 }, '/items/b:0': { sell: 2 } });
        expect(storageMock.setJSON).not.toHaveBeenCalled();
        expect(tradeHistory.getHistory('/items/c')).toEqual({ sell: 9, sellAt: NOW });
    });

    test('a save merges what is stored under what is in memory, so rows from another writer survive', async () => {
        storageMock.storeFor('settings').set(KEY, { '/items/a:0': { buy: 1, sell: 2 }, '/items/b:0': { sell: 5 } });
        tradeHistory.history = { '/items/a:0': { buy: 3 } };

        tradeHistory.handleMarketUpdate({ endMarketListings: [order('/items/c', false, 7)] });
        await tradeHistory.flushSave();

        expect(stored()).toEqual({
            '/items/a:0': { buy: 3, sell: 2 },
            '/items/b:0': { sell: 5 },
            '/items/c:0': { buy: 7, buyAt: NOW },
        });
        expect(tradeHistory.history).toEqual(stored());
    });

    test('once storage is back, the next save lands everything recorded meanwhile', async () => {
        storageMock.storeFor('settings').set(KEY, { '/items/a:0': { buy: 1 } });
        storageMock.unavailable = true;
        tradeHistory.handleMarketUpdate({ endMarketListings: [order('/items/b', true, 2)] });
        await tradeHistory.flushSave();
        expect(stored()).toEqual({ '/items/a:0': { buy: 1 } });

        storageMock.unavailable = false;
        tradeHistory.handleMarketUpdate({ endMarketListings: [order('/items/c', false, 3)] });
        await tradeHistory.flushSave();

        expect(stored()).toEqual({
            '/items/a:0': { buy: 1 },
            '/items/b:0': { sell: 2, sellAt: NOW },
            '/items/c:0': { buy: 3, buyAt: NOW },
        });
    });
});

describe('a load that settles after a second switch', () => {
    test("the departing character's prices are not merged into the arriving one", async () => {
        storageMock.storeFor('settings').set(KEY, { '/items/a:0': { buy: 111 } });
        tradeHistory.history = {};
        tradeHistory.isLoaded = false;

        // The probe was issued for market123, and by the time it answers this
        // module's own (unserialised) switch handling has already re-pointed
        // the singleton at the iron cow
        storageMock.tryGet.mockImplementationOnce(async (key, storeName = 'settings') => {
            dataManagerMock.characterId = 'iron456';
            tradeHistory.characterId = 'iron456';
            const store = storageMock.storeFor(storeName);
            return store.has(key)
                ? { found: true, value: structuredClone(store.get(key)) }
                : { found: false, value: null };
        });

        await tradeHistory.loadHistory();

        // Merging them would put the market character's reference prices on
        // every iron-cow tooltip, and the next fill writes them into
        // tradeHistory_iron456 for good
        expect(tradeHistory.history).toEqual({});
        // And the flag stays down, so a fill cannot write before the iron cow's
        // own history has been read back
        expect(tradeHistory.isLoaded).toBe(false);
    });
});

describe('a load that settles in the gap before characterId catches up', () => {
    test('the guard checks the live character, not the lagging field', async () => {
        storageMock.storeFor('settings').set(KEY, { '/items/a:0': { buy: 111 } });
        tradeHistory.history = {};
        tradeHistory.isLoaded = false;

        // The probe was issued for market123. By the time it answers a switch has
        // settled, so getCurrentCharacterId() already names the iron cow — but
        // handleCharacterSwitch() is still parked on `await this._saveChain` and has
        // not reached initialize(), so tradeHistory.characterId still lags at
        // market123. The old guard compared that lagging field and would pass.
        storageMock.tryGet.mockImplementationOnce(async (key, storeName = 'settings') => {
            dataManagerMock.characterId = 'iron456';
            const store = storageMock.storeFor(storeName);
            return store.has(key)
                ? { found: true, value: structuredClone(store.get(key)) }
                : { found: false, value: null };
        });

        await tradeHistory.loadHistory();

        // Merging would put market123's reference prices onto the iron cow, and the
        // next fill would write them into tradeHistory_iron456 for good.
        expect(tradeHistory.history).toEqual({});
        // And the flag stays down, so a fill cannot write before the iron cow's own
        // history has been read back.
        expect(tradeHistory.isLoaded).toBe(false);
    });
});

describe('a character switch resets in-memory state even while the feature is off', () => {
    test('toggling off, switching character, then back on does not merge the old character under the new one', async () => {
        // Character A has a price in memory (as if the feature had been on for them).
        tradeHistory.history = { '/items/a:0': { buy: 1 } };
        tradeHistory.isLoaded = true;

        // The player disables the setting, still on character A.
        configMock.tradeHistoryEnabled = false;
        tradeHistory.disable();
        expect(tradeHistory.history).toEqual({ '/items/a:0': { buy: 1 } });

        // They switch to character B while the feature is off. Before the fix,
        // the module's character_switched listener skipped handleCharacterSwitch()
        // whenever the setting was off, so nothing here was cleared.
        dataManagerMock.characterId = 'iron456';
        await dataManagerMock._emit('character_switched');

        // Re-enabling now must not let character A's price survive into B's history.
        configMock.tradeHistoryEnabled = true;
        await tradeHistory.initialize();

        expect(tradeHistory.history['/items/a:0']).toBeUndefined();
    });
});

/** Let the fire-and-forget character-switch handler run to completion. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('a character who has trade history off stays off across a switch', () => {
    test('the schema default read inside the settings-reload window is corrected once settings load', async () => {
        // The switch sequence: feature-registry clears the settings cache on
        // `character_switching`, then `character_switched` fans out to this
        // module's import-time listener — all before feature-registry's own
        // step calls config.loadSettings(). Inside that window getSetting()
        // answers from SCHEMA_DEFAULTS, which is `true` here, so initialize()
        // runs for a character who has the feature switched off.
        dataManagerMock.characterId = 'iron456';
        configMock.tradeHistoryEnabled = true; // the schema default standing in for the empty map
        await dataManagerMock._emit('character_switched');
        // The production listener does not return the promise, so the switch
        // settles a few microtasks later.
        await settle();
        expect(tradeHistory.isInitialized).toBe(true);

        // Settings finish loading and this character's real value is `false`.
        // loadSettings() fires no per-key change callback on a switch (the
        // previous map was empty), and initialize()'s isInitialized
        // short-circuit means a later re-init corrects nothing either — the
        // settings-loaded channel is the only signal that arrives.
        configMock.tradeHistoryEnabled = false;
        configMock.fireSettingsLoaded();

        expect(tradeHistory.isInitialized).toBe(false);

        // …and with the handler gone, a market update records no price.
        await dataManagerMock._emit('market_listings_updated', { myMarketListings: [order('/items/a', true, 42)] });
        expect(tradeHistory.history).toEqual({});
    });

    test('a character who has it on is left initialized', async () => {
        dataManagerMock.characterId = 'iron456';
        await dataManagerMock._emit('character_switched');
        await settle();
        configMock.fireSettingsLoaded();
        expect(tradeHistory.isInitialized).toBe(true);
    });
});
