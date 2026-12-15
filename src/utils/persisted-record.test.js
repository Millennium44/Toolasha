/**
 * persisted-record: the load/save discipline that keeps a stored history from
 * being wiped by a read that could not be made, or by a stale second tab.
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
        unavailable: false,
        reset() {
            stores.clear();
            storageMock.unavailable = false;
        },
        get: vi.fn(async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        }),
        tryGet: vi.fn(async (key, store = 'settings') => {
            if (storageMock.unavailable) return null;
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null
                ? { found: true, value: structuredClone(map.get(key)) }
                : { found: false, value: null };
        }),
        set: vi.fn(async (key, value, store = 'settings', _immediate = false, options = {}) => {
            if (storageMock.unavailable) return false;
            const map = storeFor(store);
            // A fold runs against what is stored at the moment the write lands, as real storage does
            const folded = options?.fold ? options.fold(map.get(key), value) : undefined;
            storeFor(store).set(key, structuredClone(folded === undefined ? value : folded));
            return true;
        }),
        updateMany: vi.fn(async (store, keys, mutate) => {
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
        }),
        delete: vi.fn(async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async (store = 'settings') => Array.from(storeFor(store).keys())),
        flushAll: vi.fn(async () => {}),
        // One readwrite transaction: the read and the write with nothing between them
        update: vi.fn(async (key, mutate, store = 'settings') => {
            if (storageMock.unavailable) return null;
            await Promise.resolve();
            const map = storeFor(store);
            const found = map.has(key) && map.get(key) != null;
            const next = mutate(found ? structuredClone(map.get(key)) : undefined, found);
            if (next === undefined) return { written: false, value: map.get(key) };
            map.set(key, structuredClone(next));
            return { written: true, value: next };
        }),
        teardownListeners: [],
        onBeforeTeardown: vi.fn((listener) => {
            storageMock.teardownListeners.push(listener);
            return () => {};
        }),
    };
});

const dataManagerMock = vi.hoisted(() => ({
    characterId: 'char1',
    getCurrentCharacterId: () => dataManagerMock.characterId,
    getCurrentCharacterGameMode: () => 'standard',
    getCurrentCharacterName: () => 'Main',
}));

vi.mock('../core/storage.js', () => ({ default: storageMock }));
vi.mock('../core/data-manager.js', () => ({ default: dataManagerMock }));
vi.mock('./adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const {
    createPersistedRecord,
    createCuratedRecord,
    flushPersistedRecords,
    _pendingRecordCountForTests,
    mergeById,
    mergeMaps,
    mergeSeriesMaps,
    mergeThreeWay,
} = await import('./persisted-record.js');

const { announceSyncPullApplied } = await import('./sync-merge-registry.js');

const LOG = 'log_char1';
const stored = () => storageMock.storeFor('settings').get(LOG);
const byId = () =>
    createPersistedRecord({
        base: 'log',
        empty: () => [],
        merge: mergeById(
            (e) => e.id,
            (a, b) => a.id - b.id
        ),
        label: 'Test',
    });

beforeEach(() => {
    storageMock.reset();
    dataManagerMock.characterId = 'char1';
    for (const fn of [
        storageMock.get,
        storageMock.tryGet,
        storageMock.set,
        storageMock.delete,
        storageMock.flushAll,
        storageMock.update,
    ]) {
        fn.mockReset();
    }
});

afterEach(() => {
    vi.useRealTimers();
});

describe('merges', () => {
    test('mergeById unions by id, memory winning on a clash, sorted when asked', () => {
        const merge = mergeById(
            (e) => e.id,
            (a, b) => a.id - b.id
        );
        expect(
            merge(
                [
                    { id: 3, v: 's' },
                    { id: 1, v: 's' },
                ],
                [
                    { id: 2, v: 'm' },
                    { id: 3, v: 'm' },
                ]
            )
        ).toEqual([
            { id: 1, v: 's' },
            { id: 2, v: 'm' },
            { id: 3, v: 'm' },
        ]);
    });

    test('mergeById tolerates non-arrays and entries without an id', () => {
        const merge = mergeById((e) => e.id);
        expect(merge(null, [{ id: 1 }, { nope: true }])).toEqual([{ id: 1 }]);
        expect(merge({ junk: 1 }, undefined)).toEqual([]);
    });

    test('mergeMaps keeps stored keys memory lacks and lets memory win', () => {
        expect(mergeMaps()({ a: 1, b: 1 }, { b: 2, c: 2 })).toEqual({ a: 1, b: 2, c: 2 });
        expect(mergeMaps()(null, { x: 1 })).toEqual({ x: 1 });
    });

    test('mergeSeriesMaps unions each series by sample key', () => {
        const merge = mergeSeriesMaps(
            (s) => s.t,
            (a, b) => a.t - b.t
        );
        expect(
            merge(
                { alice: [{ t: 1, xp: 10 }], bob: [{ t: 1, xp: 5 }] },
                { alice: [{ t: 2, xp: 20 }], carol: [{ t: 1, xp: 1 }] }
            )
        ).toEqual({
            alice: [
                { t: 1, xp: 10 },
                { t: 2, xp: 20 },
            ],
            bob: [{ t: 1, xp: 5 }],
            carol: [{ t: 1, xp: 1 }],
        });
    });
});

describe('load', () => {
    test('reads the stored record and folds it under anything already in memory', async () => {
        storageMock.storeFor('settings').set(LOG, [{ id: 1 }, { id: 2 }]);
        const record = byId();
        record.set([{ id: 3 }]);

        expect(await record.load()).toBe(true);
        expect(record.get().map((e) => e.id)).toEqual([1, 2, 3]);
        expect(record.isLoaded()).toBe(true);
    });

    test('an unreadable probe keeps memory rather than blanking it', async () => {
        const record = byId();
        record.set([{ id: 1 }, { id: 2 }]);
        storageMock.unavailable = true;

        expect(await record.load()).toBe(false);
        expect(record.get().map((e) => e.id)).toEqual([1, 2]);
        expect(record.isLoaded()).toBe(false);
    });

    test('a trustworthy absent key goes through legacy adoption', async () => {
        // The bare key from before per-character scoping; readScoped moves it
        storageMock.storeFor('settings').set('log', [{ id: 7 }]);
        const record = byId();

        expect(await record.load()).toBe(true);
        expect(record.get().map((e) => e.id)).toEqual([7]);
        expect(stored().map((e) => e.id)).toEqual([7]);
        expect(storageMock.storeFor('settings').has('log')).toBe(false);
    });

    test('an unscoped record uses the bare key and no adoption', async () => {
        storageMock.storeFor('settings').set('global', { a: 1 });
        const record = createPersistedRecord({
            base: 'global',
            empty: () => ({}),
            merge: mergeMaps(),
            scoped: false,
        });

        await record.load();
        expect(record.get()).toEqual({ a: 1 });
    });
});

describe('save', () => {
    test('a write held across a restore folds against what the restore wrote, not the probe from before it', async () => {
        // storage holds a debounced write that fires mid-restore and flushes it at endRestore. The probe
        // behind it predates the import, so the write has to fold again where it lands.
        const record = byId();
        record.set([{ id: 2 }]);
        storageMock.set.mockImplementationOnce(async (key, value, store, _immediate, options) => {
            // The restore lands between the probe and the write
            const map = storageMock.storeFor(store);
            map.set(key, [{ id: 1 }]);
            map.set(key, options?.fold ? options.fold(map.get(key), value) : value);
            return true;
        });

        await record.save();

        expect(stored()).toEqual([{ id: 1 }, { id: 2 }]);
    });

    test('a clear states its value outright and carries no fold', async () => {
        const record = byId();
        record.set([{ id: 1 }]);
        await record.save();
        storageMock.set.mockClear();

        await record.clear();

        expect(storageMock.set.mock.calls[0][4]?.fold).toBeUndefined();
        expect(stored()).toEqual([]);
    });

    test('the global flush waits for a fire-and-forget save still preparing its storage write', async () => {
        const record = byId();
        let releaseProbe;
        storageMock.tryGet.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    releaseProbe = () => resolve({ found: false, value: null });
                })
        );

        record.set([{ id: 1 }]);
        record.save();
        await Promise.resolve();
        let flushed = false;
        const flush = flushPersistedRecords().then(() => {
            flushed = true;
        });

        await Promise.resolve();
        expect(flushed).toBe(false);
        expect(storageMock.set).not.toHaveBeenCalled();

        releaseProbe();
        await flush;
        expect(stored()).toEqual([{ id: 1 }]);
    });

    test('the global flush does not wait for a debounced write to fire', async () => {
        // A debounced `set` settles only when its timer fires (or a flush lands
        // it). The push must not sit that out — the value is already queued.
        storageMock.set.mockImplementationOnce(() => new Promise(() => {}));
        const record = byId();
        record.set([{ id: 1 }]);
        record.save();

        let flushed = false;
        const flush = flushPersistedRecords().then(() => {
            flushed = true;
        });
        for (let i = 0; i < 20 && !flushed; i += 1) await Promise.resolve();

        expect(storageMock.set).toHaveBeenCalledTimes(1);
        expect(flushed).toBe(true);
        await flush;
    });

    test('a save queued behind a debounced write is landed and waited for too', async () => {
        // The first write only settles when storage is flushed, as a debounced one does.
        let landFirst;
        storageMock.set.mockImplementationOnce(async (key, value, store = 'settings') => {
            await new Promise((resolve) => {
                landFirst = resolve;
            });
            storageMock.storeFor(store).set(key, structuredClone(value));
            return true;
        });
        storageMock.flushAll.mockImplementation(async () => landFirst?.());
        const record = byId();
        record.set([{ id: 1 }]);
        record.save();
        for (let i = 0; i < 20 && !landFirst; i += 1) await Promise.resolve();
        record.set([{ id: 1 }, { id: 2 }]);
        record.save();

        await flushPersistedRecords();

        expect(storageMock.flushAll).toHaveBeenCalled();
        expect(storageMock.set).toHaveBeenCalledTimes(2);
        expect(storageMock.set.mock.calls[1][1]).toEqual([{ id: 1 }, { id: 2 }]);
    });

    test('settled records leave the global flush registry', async () => {
        const record = byId();
        record.set([{ id: 1 }]);

        await record.save();

        expect(_pendingRecordCountForTests()).toBe(0);
        storageMock.tryGet.mockClear();
        storageMock.set.mockClear();
        await flushPersistedRecords();
        expect(storageMock.tryGet).not.toHaveBeenCalled();
        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('folds what is stored under memory, so rows from another writer survive', async () => {
        storageMock.storeFor('settings').set(LOG, [{ id: 1 }, { id: 2, v: 'old' }]);
        const record = byId();
        record.set([{ id: 2, v: 'new' }, { id: 3 }]);

        expect(await record.save()).toBe(true);
        expect(stored()).toEqual([{ id: 1 }, { id: 2, v: 'new' }, { id: 3 }]);
        expect(record.get().map((e) => e.id)).toEqual([1, 2, 3]);
    });

    test('is skipped when storage cannot be read first, leaving the stored record untouched', async () => {
        storageMock.storeFor('settings').set(LOG, [{ id: 1 }, { id: 2 }, { id: 3 }]);
        const record = byId();
        // The failure that used to wipe histories: memory empty after a failed
        // load, then one event saved back
        record.set([{ id: 4 }]);
        storageMock.unavailable = true;

        expect(await record.save()).toBe(false);
        expect(stored().map((e) => e.id)).toEqual([1, 2, 3]);
        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('once storage is back, the next save lands everything recorded meanwhile', async () => {
        storageMock.storeFor('settings').set(LOG, [{ id: 1 }]);
        const record = byId();
        storageMock.unavailable = true;
        await record.update((log) => log.push({ id: 2 }));
        expect(stored().map((e) => e.id)).toEqual([1]);

        storageMock.unavailable = false;
        await record.update((log) => log.push({ id: 3 }));
        expect(stored().map((e) => e.id)).toEqual([1, 2, 3]);
    });

    test('saves are serialized in order', async () => {
        const record = byId();
        const order = [];
        storageMock.tryGet.mockImplementation(async (key, store) => {
            order.push('probe');
            await new Promise((r) => setTimeout(r, 5));
            const map = storageMock.storeFor(store);
            return map.has(key) ? { found: true, value: structuredClone(map.get(key)) } : { found: false };
        });
        storageMock.set.mockImplementation(async (key, value, store) => {
            order.push('write');
            storageMock.storeFor(store).set(key, structuredClone(value));
            return true;
        });

        record.set([{ id: 1 }]);
        const first = record.save();
        record.get().push({ id: 2 });
        const second = record.save();
        await Promise.all([first, second]);

        expect(order).toEqual(['probe', 'write', 'probe', 'write']);
        expect(stored().map((e) => e.id)).toEqual([1, 2]);
    });

    test('saves asked for while one runs and one waits join the waiting one', async () => {
        const record = byId();
        let release;
        storageMock.tryGet.mockImplementation(async () => {
            await new Promise((r) => {
                release = r;
            });
            return { found: false, value: null };
        });

        record.set([{ id: 1 }]);
        const first = record.save();
        await Promise.resolve(); // the first save is now running, held at its probe
        record.get().push({ id: 2 });
        const second = record.save();
        record.get().push({ id: 3 });
        const third = record.save();
        expect(third).toBe(second);

        release();
        await first;
        release();
        await Promise.all([second, third]);

        expect(storageMock.set).toHaveBeenCalledTimes(2);
        expect(stored().map((e) => e.id)).toEqual([1, 2, 3]);
    });

    test('clear is the one write allowed to lose entries, and stays cleared', async () => {
        storageMock.storeFor('settings').set(LOG, [{ id: 1 }, { id: 2 }]);
        const record = byId();
        await record.load();

        await record.clear();
        expect(stored()).toEqual([]);

        await record.update((log) => log.push({ id: 3 }));
        expect(stored().map((e) => e.id)).toEqual([3]);
    });

    test('overwrite writes memory as-is, for intentional removals after a fresh load', async () => {
        storageMock.storeFor('settings').set(LOG, [{ id: 1 }, { id: 2 }]);
        const record = byId();
        await record.load();
        record.set(record.get().filter((e) => e.id !== 1));

        await record.save({ overwrite: true });
        expect(stored().map((e) => e.id)).toEqual([2]);
    });

    test('a queued overwrite cannot move to another character before reset runs', async () => {
        const record = byId();
        const arriving = [{ id: 99 }];
        storageMock.storeFor('settings').set('log_char2', arriving);
        const started = Promise.withResolvers();
        const finish = Promise.withResolvers();
        const write = storageMock.set.getMockImplementation();
        storageMock.set.mockImplementationOnce(async (...args) => {
            const written = await write(...args);
            started.resolve();
            await finish.promise;
            return written;
        });
        record.set([{ id: 1 }]);
        const first = record.save({ overwrite: true });
        await started.promise;
        record.set([{ id: 2 }]);
        const queued = record.save({ overwrite: true });
        // The live id moves before the deferred lifecycle listener resets this record.
        dataManagerMock.characterId = 'char2';
        finish.resolve();
        const results = await Promise.all([first, queued]);

        expect(storageMock.storeFor('settings').get('log_char2')).toEqual(arriving);
        expect(stored()).toEqual([{ id: 1 }]);
        expect(results).toEqual([true, false]);
        expect(storageMock.set).toHaveBeenCalledTimes(1);
    });

    test('reset forgets memory without writing, for a character switch', async () => {
        storageMock.storeFor('settings').set(LOG, [{ id: 1 }]);
        const record = byId();
        await record.load();
        record.reset();

        expect(record.get()).toEqual([]);
        expect(record.isLoaded()).toBe(false);
        expect(stored().map((e) => e.id)).toEqual([1]);
    });

    test('a save in flight across a reset writes the departing record under its own key, never the new one', async () => {
        storageMock.storeFor('settings').set(LOG, [{ id: 1 }]);
        const record = byId();
        let release;
        storageMock.tryGet.mockImplementationOnce(async (key, store) => {
            await new Promise((r) => {
                release = r;
            });
            const map = storageMock.storeFor(store);
            return { found: true, value: structuredClone(map.get(key)) };
        });
        record.set([{ id: 2 }]);
        const saving = record.save();
        await Promise.resolve();

        // The character switches while the probe is out
        record.reset();
        dataManagerMock.characterId = 'char2';
        release();

        expect(await saving).toBe(true);
        expect(storageMock.storeFor('settings').has('log_char2')).toBe(false);
        expect(stored().map((e) => e.id)).toEqual([1, 2]);
        expect(record.get()).toEqual([]);
    });

    test('a map record merges stored keys under memory', async () => {
        storageMock.storeFor('settings').set('tally_char1', { gold: 1, silver: 1 });
        const record = createPersistedRecord({ base: 'tally', empty: () => ({}), merge: mergeMaps() });
        record.set({ silver: 5, bronze: 2 });

        await record.save();
        expect(storageMock.storeFor('settings').get('tally_char1')).toEqual({ gold: 1, silver: 5, bronze: 2 });
    });
});

describe('curated record', () => {
    const FAV = 'fav_char1';
    const curated = () => createCuratedRecord({ base: 'fav', empty: () => ({}), label: 'Test' });

    test('before a load, a save merges so nothing stored is lost', async () => {
        storageMock.storeFor('settings').set(FAV, { milk: true });
        const record = curated();
        record.get().cheese = true;

        await record.save();
        expect(storageMock.storeFor('settings').get(FAV)).toEqual({ milk: true, cheese: true });
    });

    test('after a load, a removal sticks — memory is the list', async () => {
        storageMock.storeFor('settings').set(FAV, { milk: true, cheese: true });
        const record = curated();
        await record.load();
        delete record.get().milk;

        await record.save();
        expect(storageMock.storeFor('settings').get(FAV)).toEqual({ cheese: true });
    });

    test('keepMerging folds every save through the merge, after prepare has run', async () => {
        storageMock.storeFor('settings').set(FAV, { milk: true });
        const order = [];
        const record = createCuratedRecord({
            base: 'fav',
            empty: () => ({}),
            keepMerging: true,
            prepare: async () => order.push('prepare'),
            merge: (stored, memory) => {
                order.push('merge');
                return { ...stored, ...memory };
            },
            label: 'Test',
        });
        await record.load();
        storageMock.storeFor('settings').set(FAV, { milk: true, butter: true });
        record.get().cheese = true;

        await record.save();
        expect(storageMock.storeFor('settings').get(FAV)).toEqual({ milk: true, butter: true, cheese: true });
        expect(order).toEqual(['prepare', 'merge', 'prepare', 'merge']);
    });

    test('an unreadable store still refuses the save, and memory is kept', async () => {
        storageMock.storeFor('settings').set(FAV, { milk: true });
        const record = curated();
        await record.load();
        delete record.get().milk;
        storageMock.unavailable = true;

        expect(await record.save()).toBe(false);
        expect(storageMock.storeFor('settings').get(FAV)).toEqual({ milk: true });
        expect(record.get()).toEqual({});

        storageMock.unavailable = false;
        expect(await record.save()).toBe(true);
        expect(storageMock.storeFor('settings').get(FAV)).toEqual({});
    });

    test('an unreadable load keeps memory and keeps merging until a readable one', async () => {
        storageMock.storeFor('settings').set(FAV, { milk: true });
        const record = curated();
        record.get().cheese = true;
        storageMock.unavailable = true;
        expect(await record.load()).toBe(false);
        expect(record.get()).toEqual({ cheese: true });

        storageMock.unavailable = false;
        await record.save();
        expect(storageMock.storeFor('settings').get(FAV)).toEqual({ milk: true, cheese: true });
    });

    test('reset goes back to merging, for a character switch', async () => {
        storageMock.storeFor('settings').set(FAV, { milk: true });
        const record = curated();
        await record.load();
        record.reset();
        dataManagerMock.characterId = 'char2';
        storageMock.storeFor('settings').set('fav_char2', { log: true });
        record.get().cheese = true;

        await record.save();
        expect(storageMock.storeFor('settings').get('fav_char2')).toEqual({ log: true, cheese: true });
        expect(storageMock.storeFor('settings').get(FAV)).toEqual({ milk: true });
    });
});

describe('mergeThreeWay', () => {
    test('what this tab left alone follows the stored value, a removal included', () => {
        expect(mergeThreeWay({ a: 1, b: 2 }, { a: 1 }, { a: 1, b: 2 })).toEqual({ a: 1 });
        expect(mergeThreeWay({ a: 1 }, { a: 1, c: 3 }, { a: 1 })).toEqual({ a: 1, c: 3 });
    });

    test('what this tab changed is written, and its own removal stays removed', () => {
        expect(mergeThreeWay({ a: 1, b: 2 }, { a: 1, b: 2 }, { a: 5 })).toEqual({ a: 5 });
        expect(mergeThreeWay({ a: 1, b: 2 }, { a: 9, b: 2, c: 3 }, { a: 1 })).toEqual({ a: 9, c: 3 });
    });

    test('where both changed the same value, this tab wins; elsewhere both edits stand', () => {
        expect(mergeThreeWay({ a: 1, b: 1 }, { a: 2, b: 2 }, { a: 3, b: 1 })).toEqual({ a: 3, b: 2 });
    });

    test('nested objects merge key by key', () => {
        const base = { zones: { x: true }, sortBy: 'value' };
        const stored = { zones: { x: true, y: true }, sortBy: 'value' };
        const held = { zones: { x: true, z: true }, sortBy: 'name' };
        expect(mergeThreeWay(base, stored, held)).toEqual({ zones: { x: true, y: true, z: true }, sortBy: 'name' });
    });

    test('an array without an identity is taken whole from this tab when both changed it', () => {
        expect(mergeThreeWay({ r: [1, 2] }, { r: [1, 3] }, { r: [1, 4] })).toEqual({ r: [1, 4] });
    });

    test('keyed arrays: additions from both, removals from either, held order first', () => {
        const idOf = (v) => v;
        expect(mergeThreeWay(['a', 'b', 'c'], ['a', 'b', 'c', 'd'], ['a', 'b', 'x'], { idOf })).toEqual([
            'a',
            'b',
            'x',
            'd',
        ]);
        // The other tab removed b; this tab removed a
        expect(mergeThreeWay(['a', 'b', 'c'], ['a', 'c'], ['b', 'c'], { idOf })).toEqual(['c']);
    });

    test('a stored element with no identity is kept unless told otherwise', () => {
        const idOf = (g) => g.id;
        const base = [{ id: 1 }, { name: 'loose' }];
        const stored = [{ id: 1 }, { name: 'loose' }, { id: 2 }];
        const held = [{ id: 1 }, { id: 3 }];
        expect(mergeThreeWay(base, stored, held, { idOf })).toEqual([
            { id: 1 },
            { id: 3 },
            { name: 'loose' },
            { id: 2 },
        ]);
        expect(mergeThreeWay(base, stored, held, { idOf, keepUnidentified: false })).toEqual([
            { id: 1 },
            { id: 3 },
            { id: 2 },
        ]);
    });

    test('keyed arrays of objects: one element edited in each tab keeps one row, not two', () => {
        const idOf = (g) => g.id;
        const base = [{ id: 1, qty: 5 }];
        expect(mergeThreeWay(base, [{ id: 1, qty: 6 }], [{ id: 1, qty: 7 }], { idOf })).toEqual([{ id: 1, qty: 7 }]);
        // Edited here while the other tab removed it: the edit is kept
        expect(mergeThreeWay(base, [], [{ id: 1, qty: 7 }], { idOf })).toEqual([{ id: 1, qty: 7 }]);
        // Left alone here while the other tab removed it: the removal stands
        expect(mergeThreeWay(base, [], [{ id: 1, qty: 5 }], { idOf })).toEqual([]);
    });

    test('a watchlist row re-homed in the other tab outlives its removal here, as in the other direction', () => {
        const idOf = (row) => row.hrid;
        const row = (hrid, source) => ({ hrid, name: hrid, source });
        const base = [row('/items/milk', 'zones:a'), row('/items/egg', 'zones:a'), row('/items/tea', null)];
        const stored = [row('/items/milk', 'zones:b'), row('/items/egg', 'zones:a'), row('/items/tea', null)];
        // Milk and egg taken off here. Milk moved to another set there, so it stays; nothing changed egg
        expect(mergeThreeWay(base, stored, [row('/items/tea', null)], { idOf })).toEqual([
            row('/items/tea', null),
            row('/items/milk', 'zones:b'),
        ]);
        // The mirror: re-homed here, removed there
        expect(mergeThreeWay(base, [row('/items/tea', null)], stored, { idOf })).toEqual([
            row('/items/milk', 'zones:b'),
            row('/items/tea', null),
        ]);
    });
});

describe('mergeThreeWay with a unit', () => {
    const unit = (path) => path.length === 2 && path[0] === 'goals';
    const goal = (targetLevel, cost) => ({ targetLevel, cost });

    test("a unit this tab changed is written whole and never mixed with the other tab's fields", () => {
        const base = { goals: { a: goal(40, 100) } };
        const stored = { goals: { a: goal(50, 400), b: goal(10, 5) } };
        // Re-costed here at the same level: only the cost differs from base
        const held = { goals: { a: goal(40, 120) } };
        expect(mergeThreeWay(base, stored, held, { unit })).toEqual({ goals: { a: goal(40, 120), b: goal(10, 5) } });
        // Without the unit the two tabs' fields would mix into a level nobody costed
        expect(mergeThreeWay(base, stored, held).goals.a).toEqual(goal(50, 120));
    });

    test('a unit this tab left alone follows what is stored', () => {
        const base = { goals: { a: goal(40, 100) } };
        expect(mergeThreeWay(base, { goals: { a: goal(50, 400) } }, { goals: { a: goal(40, 100) } }, { unit })).toEqual(
            {
                goals: { a: goal(50, 400) },
            }
        );
    });
});

describe('curated record with threeWay groups, as two tabs', () => {
    const KEY = 'fav_char1';
    const tab = () =>
        createCuratedRecord({
            base: 'fav',
            empty: () => ({}),
            threeWay: { groups: [['mode', 'switch']] },
            label: 'Test',
        });

    test('a mode and the switch derived from it come from one tab, never one from each', async () => {
        const store = storageMock.storeFor('settings');
        store.set(KEY, { mode: 'auto', switch: true, note: 'x' });
        const a = tab();
        const b = tab();
        await a.load();
        await b.load();

        // The other tab picks none (switch off); this tab picks prime (switch on): the same switch as the base
        Object.assign(a.get(), { mode: 'none', switch: false });
        await a.save();
        Object.assign(b.get(), { mode: 'prime', switch: true });
        await b.save();
        expect(store.get(KEY)).toEqual({ mode: 'prime', switch: true, note: 'x' });
    });

    test("a tab that left the mode alone takes the other tab's pair, and its own other edits stand", async () => {
        const store = storageMock.storeFor('settings');
        store.set(KEY, { mode: 'auto', switch: true, note: 'x' });
        const a = tab();
        const b = tab();
        await a.load();
        await b.load();

        Object.assign(a.get(), { mode: 'none', switch: false });
        await a.save();
        b.get().note = 'y';
        await b.save();
        expect(store.get(KEY)).toEqual({ mode: 'none', switch: false, note: 'y' });
    });
});

describe('curated record with threeWay, as two tabs', () => {
    const FAV = 'fav_char1';
    const tab = (extra = {}) =>
        createCuratedRecord({ base: 'fav', empty: () => ({}), threeWay: true, label: 'Test', ...extra });
    const pinsTab = () =>
        createCuratedRecord({ base: 'fav', empty: () => ({}), threeWay: { idOf: (v) => v }, label: 'Test' });
    const settingsStore = () => storageMock.storeFor('settings');

    test('a stale tab keeps what the other tab added and brings back nothing the other tab removed', async () => {
        settingsStore().set(FAV, { milk: true, cheese: true });
        const a = tab();
        const b = tab();
        await a.load();
        await b.load();

        delete b.get().cheese;
        b.get().butter = true;
        await b.save();

        // a still holds cheese and has not seen butter; it adds an unrelated item
        a.get().eggs = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true, eggs: true });
    });

    test('a removal made in this tab stays removed even though the other tab still stores the item', async () => {
        settingsStore().set(FAV, { milk: true, cheese: true });
        const a = tab();
        const b = tab();
        await a.load();
        await b.load();

        delete a.get().milk;
        await a.save();
        // b is stale and has milk; it edits something else
        b.get().cheese = 'aged';
        await b.save();
        expect(settingsStore().get(FAV)).toEqual({ cheese: 'aged' });
    });

    test('the baseline moves with a landed write: a tab that saved does not undo the other tab afterwards', async () => {
        settingsStore().set(FAV, { milk: true });
        const a = tab();
        const b = tab();
        await a.load();
        await b.load();

        a.get().cheese = true;
        await a.save();
        // b reads, removes the item a added, and saves
        await b.load({ authoritative: true });
        delete b.get().cheese;
        await b.save();
        // a's next, unrelated edit must not put cheese back
        a.get().eggs = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, eggs: true });
    });

    test('a write that fails leaves the edit unwritten, and the retry keeps the edits of both tabs', async () => {
        settingsStore().set(FAV, { milk: true, cheese: true });
        const a = tab();
        const b = tab();
        await a.load();
        await b.load();

        delete a.get().milk;
        storageMock.unavailable = true;
        expect(await a.save()).toBe(false);
        storageMock.unavailable = false;

        // While a could not write, b added an item and removed another
        b.get().butter = true;
        delete b.get().cheese;
        await b.save();

        expect(await a.save()).toBe(true);
        expect(settingsStore().get(FAV)).toEqual({ butter: true });
    });

    test('a write that is refused after the probe does not advance the baseline', async () => {
        settingsStore().set(FAV, { milk: true, cheese: true });
        const a = tab();
        await a.load();
        delete a.get().milk;
        storageMock.set.mockImplementationOnce(async () => false);
        expect(await a.save()).toBe(false);

        // Another tab removes cheese; a, whose milk removal never landed, saves again
        settingsStore().set(FAV, { milk: true });
        expect(await a.save()).toBe(true);
        expect(settingsStore().get(FAV)).toEqual({});
    });

    /**
     * An owner as the watchlist and the item pins are: it keeps its own state and hands the record a copy
     * on every save, without ever reading the record back.
     * @param {Object} record - An unloaded record
     * @returns {Promise<{state: Object, save: () => Promise<boolean>}>} The owner
     */
    const owner = async (record) => {
        await record.load();
        const state = structuredClone(record.get());
        return {
            state,
            save: () => {
                record.set(structuredClone(state));
                return record.save();
            },
        };
    };
    /** What another tab does to the stored value, as a tab that read it fresh and saved */
    const otherTabWrites = (value) => settingsStore().set(FAV, structuredClone(value));

    test('an owner holding its own state never deletes what another tab added, on any later save', async () => {
        settingsStore().set(FAV, { milk: true });
        const a = await owner(tab());
        otherTabWrites({ milk: true, butter: true });

        a.state.eggs = true;
        expect(await a.save()).toBe(true);
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true, eggs: true });

        a.state.jam = true;
        expect(await a.save()).toBe(true);
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true, eggs: true, jam: true });

        a.state.tea = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true, eggs: true, jam: true, tea: true });
    });

    test('a direct record whose caller kept the reference it got from get() loses no edit', async () => {
        settingsStore().set(FAV, { milk: true });
        const a = tab();
        await a.load();
        otherTabWrites({ milk: true, butter: true });

        const list = a.get();
        list.eggs = true;
        await a.save();
        expect(a.get()).toBe(list);
        list.jam = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true, eggs: true, jam: true });
    });

    test('what the other tab removed and then added back is kept: the view still held it all along', async () => {
        settingsStore().set(FAV, { milk: true, cheese: true });
        const a = tab();
        await a.load();

        otherTabWrites({ milk: true });
        a.get().eggs = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, eggs: true });

        otherTabWrites({ milk: true, eggs: true, cheese: true });
        a.get().jam = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, eggs: true, cheese: true, jam: true });
    });

    test('an owner: a removal made here stays removed beside what the other tab added', async () => {
        settingsStore().set(FAV, { milk: true, cheese: true });
        const a = await owner(tab());
        otherTabWrites({ milk: true, cheese: true, butter: true });

        delete a.state.milk;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ cheese: true, butter: true });

        delete a.state.cheese;
        a.state.jam = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ butter: true, jam: true });
    });

    test('two tabs removing the same item, and a third item the other tab added, all stand', async () => {
        settingsStore().set(FAV, { milk: true, cheese: true });
        const a = await owner(tab());
        const b = await owner(tab());

        delete b.state.milk;
        b.state.butter = true;
        await b.save();
        delete a.state.milk;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ cheese: true, butter: true });

        a.state.jam = true;
        await a.save();
        b.state.eggs = true;
        await b.save();
        expect(settingsStore().get(FAV)).toEqual({ cheese: true, butter: true, jam: true, eggs: true });
    });

    test('a keyed list with keepUnidentified off keeps every id the other tab added and prunes the rest', async () => {
        const idOf = (goal) => goal?.id;
        const goals = () =>
            tab({ empty: () => [], merge: mergeById(idOf), threeWay: { idOf, keepUnidentified: false } });
        const list = (...ids) => ids.map((id) => ({ id, amount: id * 100 }));
        settingsStore().set(FAV, list(1, 2));
        const a = await owner(goals());

        // Three additions from the other tab and a stored goal with no id
        otherTabWrites([...list(1, 2, 3, 4, 5), { amount: 7 }]);
        a.state.push(...list(6));
        await a.save();
        const ids = () => settingsStore().get(FAV).map(idOf);
        expect(ids()).toEqual([1, 2, 6, 3, 4, 5]);

        a.state.push(...list(7));
        await a.save();
        expect(ids()).toEqual([1, 2, 6, 7, 3, 4, 5]);

        a.state.splice(0, 1);
        await a.save();
        expect(ids()).toEqual([2, 6, 7, 3, 4, 5]);
    });

    test('an owner whose saves coalesce onto one write keeps what the other tab added', async () => {
        settingsStore().set(FAV, { milk: true });
        const a = await owner(tab());
        otherTabWrites({ milk: true, butter: true });

        a.state.eggs = true;
        const running = a.save();
        a.state.jam = true;
        const waiting = a.save();
        a.state.tea = true;
        const joined = a.save();
        await Promise.all([running, waiting, joined]);
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true, eggs: true, jam: true, tea: true });

        delete a.state.jam;
        a.state.fig = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true, eggs: true, tea: true, fig: true });
    });

    test('an owner whose write fails keeps its edit and what the other tab added, on the retry and after', async () => {
        settingsStore().set(FAV, { milk: true });
        const a = await owner(tab());
        otherTabWrites({ milk: true, butter: true });

        a.state.eggs = true;
        storageMock.set.mockImplementationOnce(async () => false);
        expect(await a.save()).toBe(false);
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true });

        expect(await a.save()).toBe(true);
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true, eggs: true });

        a.state.jam = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true, eggs: true, jam: true });
    });

    test('a record that cannot fold inside the write is refused when it is made', () => {
        expect(() => tab({ atomic: true })).toThrow(/threeWay/);
        expect(() => tab({ prepare: async () => true })).toThrow(/threeWay/);
    });

    test('a fold that cannot run refuses the write rather than landing the held value whole', async () => {
        settingsStore().set(FAV, ['a']);
        const idOf = (element) => {
            if (element === 'bad') throw new Error('no identity');
            return element;
        };
        const a = tab({ empty: () => [], merge: mergeById(idOf), threeWay: { idOf } });
        await a.load();
        otherTabWrites(['a', 'b', 'bad']);
        a.get().push('c');
        expect(await a.save()).toBe(false);
        expect(settingsStore().get(FAV)).toEqual(['a', 'b', 'bad']);
    });

    test("the other tab's item stays out of this tab's view, so that tab's later removal of it stands", async () => {
        settingsStore().set(FAV, { milk: true });
        const a = tab();
        const b = tab();
        await a.load();
        await b.load();

        // The other tab adds butter; a's save writes it back but does not take it into a's view
        b.get().butter = true;
        await b.save();
        a.get().eggs = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, butter: true, eggs: true });
        expect(a.get()).toEqual({ milk: true, eggs: true });

        // The other tab removes butter again; a's next edit has no butter to bring back
        await b.load({ authoritative: true });
        delete b.get().butter;
        await b.save();
        a.get().jam = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, eggs: true, jam: true });
    });

    test('the same holds when saves are coalesced onto one write', async () => {
        settingsStore().set(FAV, { milk: true });
        const a = tab();
        const b = tab();
        await a.load();
        await b.load();

        b.get().butter = true;
        await b.save();
        a.get().eggs = true;
        const first = a.save();
        a.get().jam = true;
        const second = a.save();
        await Promise.all([first, second]);

        await b.load({ authoritative: true });
        delete b.get().butter;
        await b.save();
        a.get().tea = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, eggs: true, jam: true, tea: true });
    });

    test('a clear states its value outright and the baseline follows it', async () => {
        settingsStore().set(FAV, { milk: true });
        const a = tab();
        await a.load();
        a.get().eggs = true;
        await a.save();
        await a.clear();
        a.get().jam = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ jam: true });
    });

    test('keyed lists: two stale tabs pin different items and unpin one another', async () => {
        settingsStore().set(FAV, { coinify: ['a', 'b'] });
        const a = pinsTab();
        const b = pinsTab();
        await a.load();
        await b.load();

        b.get().coinify = ['a', 'b', 'c'];
        await b.save();
        a.get().coinify = ['b', 'a', 'd'].filter((h) => h !== 'b');
        await a.save();
        // a unpinned b and added d; b added c
        expect(settingsStore().get(FAV)).toEqual({ coinify: ['a', 'd', 'c'] });

        // b, still holding b's pin as it last saw it, unpins a
        b.get().coinify = ['b', 'c'];
        await b.save();
        expect(settingsStore().get(FAV).coinify.sort()).toEqual(['c', 'd']);
    });

    test('a reset and a reload start from the stored value, not from the last baseline', async () => {
        settingsStore().set(FAV, { milk: true });
        const a = tab();
        await a.load();
        a.reset();
        settingsStore().set(FAV, { milk: true, cheese: true });
        await a.load();
        delete a.get().cheese;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true });
    });

    test('a single tab behaves as before: edits and removals both land', async () => {
        settingsStore().set(FAV, { milk: true, cheese: true });
        const a = tab();
        await a.load();
        delete a.get().milk;
        a.get().eggs = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ cheese: true, eggs: true });
        delete a.get().eggs;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ cheese: true });
    });

    test('before a load, a save still merges so nothing stored is lost', async () => {
        settingsStore().set(FAV, { milk: true });
        const a = tab();
        a.get().cheese = true;
        await a.save();
        expect(settingsStore().get(FAV)).toEqual({ milk: true, cheese: true });
    });
});

describe('a character switch landing between a clear and its turn to run', () => {
    // `clear()` writes with `overwrite`, so it takes no probe — and the probe
    // is where every other write path notices the generation has moved. A
    // clear queued behind a save in flight starts running only once that save
    // settles, which is wide enough for a switch to land.
    test('a queued clear does not empty the arriving character’s record', async () => {
        const record = byId();
        const settings = storageMock.storeFor('settings');
        settings.set('log_char1', [{ id: 1 }]);
        settings.set('log_char2', [{ id: 9 }]);
        record.set([{ id: 1 }]);

        // The switch lands while the running save is suspended on its probe,
        // so the clear queued behind it starts under the arriving character.
        const tryGet = storageMock.tryGet.getMockImplementation();
        storageMock.tryGet.mockImplementationOnce(async (key, store) => {
            const probed = await tryGet(key, store);
            dataManagerMock.characterId = 'char2';
            record.reset();
            return probed;
        });

        const saving = record.save();
        const clearing = record.clear();
        await saving;
        await clearing;

        expect(settings.get('log_char2')).toEqual([{ id: 9 }]);
    });
});

describe('prepare', () => {
    const prepared = (prepare) =>
        createCuratedRecord({ base: 'fav', empty: () => ({}), keepMerging: true, prepare, label: 'Test' });

    test('a prepare that could not read stands the save down, and nothing is written', async () => {
        const settings = storageMock.storeFor('settings');
        settings.set('fav_char1', { milk: true });
        const record = prepared(async () => false);
        record.set({ cheese: true });

        expect(await record.save()).toBe(false);
        expect(settings.get('fav_char1')).toEqual({ milk: true });
        expect(storageMock.set).not.toHaveBeenCalled();
        expect(record.get()).toEqual({ cheese: true });
    });

    test('a prepare that could not read stands the load down, keeping memory', async () => {
        storageMock.storeFor('settings').set('fav_char1', { milk: true });
        const record = prepared(async () => false);
        record.set({ cheese: true });

        expect(await record.load()).toBe(false);
        expect(record.isLoaded()).toBe(false);
        expect(record.get()).toEqual({ cheese: true });
    });

    test('an atomic save whose prepare could not read opens no transaction', async () => {
        storageMock.storeFor('settings').set('fav_char1', { milk: true });
        const record = createCuratedRecord({
            base: 'fav',
            empty: () => ({}),
            keepMerging: true,
            atomic: true,
            immediate: true,
            prepare: async () => false,
            label: 'Test',
        });
        record.set({ cheese: true });

        expect(await record.save()).toBe(false);
        expect(storageMock.update).not.toHaveBeenCalled();
        expect(storageMock.storeFor('settings').get('fav_char1')).toEqual({ milk: true });
    });
});

describe('atomic record', () => {
    const atomicLog = (options = {}) =>
        createPersistedRecord({
            base: 'log',
            empty: () => [],
            merge: mergeById((e) => e.id),
            atomic: true,
            label: 'Test',
            ...options,
        });

    test('folds against what is stored when the write runs, inside one update', async () => {
        vi.useFakeTimers();
        const settings = storageMock.storeFor('settings');
        settings.set(LOG, [{ id: 1 }]);
        const record = atomicLog();
        record.get().push({ id: 2 });
        const saving = record.save();

        // Another tab commits while this save is still waiting
        settings.set(LOG, [{ id: 1 }, { id: 3 }]);
        await vi.advanceTimersByTimeAsync(3000);

        expect(await saving).toBe(true);
        expect(storageMock.tryGet).not.toHaveBeenCalled();
        expect(storageMock.set).not.toHaveBeenCalled();
        expect(stored().map((e) => e.id)).toEqual([1, 3, 2]);
        expect(record.get().map((e) => e.id)).toEqual([1, 3, 2]);
    });

    test('saves asked for during the delay join one write', async () => {
        vi.useFakeTimers();
        const record = atomicLog();
        record.get().push({ id: 1 });
        const first = record.save();
        record.get().push({ id: 2 });
        const second = record.save();

        expect(second).toBe(first);
        await vi.advanceTimersByTimeAsync(3000);
        expect(await first).toBe(true);
        expect(storageMock.update).toHaveBeenCalledTimes(1);
        expect(stored().map((e) => e.id)).toEqual([1, 2]);
    });

    test('the global flush starts a waiting save without its delay', async () => {
        vi.useFakeTimers();
        const record = atomicLog();
        record.get().push({ id: 1 });
        record.save();

        await flushPersistedRecords();
        expect(stored().map((e) => e.id)).toEqual([1]);
    });

    test('the page-close hook opens the transaction synchronously', async () => {
        vi.useFakeTimers();
        const record = atomicLog();
        record.get().push({ id: 1 });
        const saving = record.save();
        storageMock.update.mockClear();

        // Earlier tests' records are registered too; only this one's key is counted
        const writesToLog = () => storageMock.update.mock.calls.filter(([key]) => key === LOG).length;
        for (const listener of storageMock.teardownListeners) listener('pagehide');
        expect(writesToLog()).toBe(1);
        expect(await saving).toBe(true);
        expect(stored().map((e) => e.id)).toEqual([1]);

        // Nothing is left waiting to write again
        await vi.advanceTimersByTimeAsync(10_000);
        expect(writesToLog()).toBe(1);
    });

    test('a reset lands a waiting save under the departing key, folded with mergeAfterReset', async () => {
        vi.useFakeTimers();
        const settings = storageMock.storeFor('settings');
        settings.set(LOG, [{ id: 1 }]);
        settings.set('log_char2', [{ id: 9 }]);
        const folds = [];
        const record = atomicLog({
            merge: (stored, memory) => {
                folds.push('merge');
                return mergeById((e) => e.id)(stored, memory);
            },
            mergeAfterReset: (stored, memory) => {
                folds.push('after reset');
                return mergeById((e) => e.id)(stored, memory);
            },
        });
        record.get().push({ id: 2 });
        const saving = record.save();

        record.reset();
        dataManagerMock.characterId = 'char2';
        await vi.advanceTimersByTimeAsync(10_000);

        expect(await saving).toBe(true);
        expect(stored().map((e) => e.id)).toEqual([1, 2]);
        expect(settings.get('log_char2')).toEqual([{ id: 9 }]);
        expect(folds).toEqual(['after reset']);
        expect(record.get()).toEqual([]);
    });

    test('a write that does not commit keeps the record dirty and lands on a retry', async () => {
        vi.useFakeTimers();
        const record = atomicLog();
        // The first transaction aborts: storage answers null, nothing is written
        storageMock.update.mockImplementationOnce(async () => null);
        record.get().push({ id: 1 });
        const saving = record.save();
        await vi.advanceTimersByTimeAsync(3000);
        expect(await saving).toBe(false);
        expect(stored()).toBeUndefined();

        // Nothing else asks for a save: the record retries on its own
        await vi.advanceTimersByTimeAsync(3000);
        expect(stored().map((e) => e.id)).toEqual([1]);
        expect(storageMock.update.mock.calls.filter(([key]) => key === LOG)).toHaveLength(2);

        // And stops once it has landed
        await vi.advanceTimersByTimeAsync(120_000);
        expect(storageMock.update.mock.calls.filter(([key]) => key === LOG)).toHaveLength(2);
    });

    test('a departing write a character switch forced out is retried when it does not commit', async () => {
        vi.useFakeTimers();
        const record = atomicLog();
        record.get().push({ id: 1 });
        record.save();
        // The switch lands the waiting save at once, and that transaction aborts
        storageMock.update.mockImplementationOnce(async () => null);
        record.reset();
        await vi.advanceTimersByTimeAsync(0);
        expect(stored()).toBeUndefined();

        // Nothing in memory carries it any more: the record writes it again on its own
        await vi.advanceTimersByTimeAsync(3000);
        expect(stored().map((e) => e.id)).toEqual([1]);
    });

    test('the page-close hook lands a departing retry still waiting out its back-off', async () => {
        vi.useFakeTimers();
        const record = atomicLog();
        record.get().push({ id: 1 });
        record.save();
        storageMock.update.mockImplementationOnce(async () => null);
        record.reset();
        await vi.advanceTimersByTimeAsync(0);
        expect(stored()).toBeUndefined();

        // The page closes inside the back-off: nothing is "unwritten", the retry is all there is
        for (const listener of storageMock.teardownListeners) listener('pagehide');
        await vi.advanceTimersByTimeAsync(0);
        expect(stored().map((e) => e.id)).toEqual([1]);
    });

    test('a flush lands a departing retry at once', async () => {
        vi.useFakeTimers();
        const record = atomicLog();
        record.get().push({ id: 1 });
        record.save();
        storageMock.update.mockImplementationOnce(async () => null);
        record.reset();
        await vi.advanceTimersByTimeAsync(0);
        await record.flushed();
        expect(stored().map((e) => e.id)).toEqual([1]);
    });

    test('flushPersistedRecords lands a departing retry still in its back-off, with nothing else pending', async () => {
        vi.useFakeTimers();
        const record = atomicLog();
        record.get().push({ id: 1 });
        record.save();
        storageMock.update.mockImplementationOnce(async () => null);
        record.reset();
        await vi.advanceTimersByTimeAsync(0);
        expect(stored()).toBeUndefined();

        // A backup or sync pass flushes before it reads
        await flushPersistedRecords();
        expect(stored().map((e) => e.id)).toEqual([1]);
    });

    test('a save whose prepare cannot read is asked for again', async () => {
        vi.useFakeTimers();
        let readable = false;
        const record = atomicLog({ prepare: async () => readable });
        record.get().push({ id: 1 });
        const saving = record.save();
        await vi.advanceTimersByTimeAsync(3000);
        expect(await saving).toBe(false);
        expect(stored()).toBeUndefined();

        readable = true;
        await vi.advanceTimersByTimeAsync(3000);
        expect(stored().map((e) => e.id)).toEqual([1]);
    });

    test('a failed write is retried by the next flush, and backs off while storage keeps refusing', async () => {
        vi.useFakeTimers();
        const record = atomicLog({ immediate: true });
        const update = storageMock.update.getMockImplementation();
        const writesToLog = () => storageMock.update.mock.calls.filter(([key]) => key === LOG).length;
        storageMock.update.mockImplementation(async () => null);
        try {
            record.get().push({ id: 1 });
            expect(await record.save()).toBe(false);
            // Retries at 3 s, then 6 s after that, then 12 s: never a spin
            await vi.advanceTimersByTimeAsync(3000);
            expect(writesToLog()).toBe(2);
            await vi.advanceTimersByTimeAsync(3000);
            expect(writesToLog()).toBe(2);
            await vi.advanceTimersByTimeAsync(3000);
            expect(writesToLog()).toBe(3);
        } finally {
            storageMock.update.mockImplementation(update);
        }
        // A flush does not wait out the back-off
        expect(await record.flushed()).toBe(true);
        expect(stored().map((e) => e.id)).toEqual([1]);
    });

    test('the page-close hook writes a record whose last write failed', async () => {
        vi.useFakeTimers();
        const record = atomicLog();
        storageMock.update.mockImplementationOnce(async () => null);
        record.get().push({ id: 1 });
        record.save();
        expect(await record.flushed()).toBe(false);
        expect(stored()).toBeUndefined();

        for (const listener of storageMock.teardownListeners) listener('pagehide');
        await vi.advanceTimersByTimeAsync(0);
        expect(stored().map((e) => e.id)).toEqual([1]);
    });

    test('a storage without update falls back to the probe-and-write path', async () => {
        const update = storageMock.update;
        delete storageMock.update;
        try {
            const record = atomicLog({ immediate: true });
            record.get().push({ id: 1 });
            expect(await record.save()).toBe(true);
            expect(stored().map((e) => e.id)).toEqual([1]);
        } finally {
            storageMock.update = update;
        }
    });
});

describe('onPulled', () => {
    const withHook = (onPulled) =>
        createPersistedRecord({
            base: 'log',
            empty: () => [],
            merge: mergeById((e) => e.id),
            label: 'Test',
            onPulled,
        });

    test('a pull of this record key calls the owner once the record has loaded', async () => {
        const onPulled = vi.fn();
        const record = withHook(onPulled);
        await record.load();
        announceSyncPullApplied({ settings: ['log_char1'] });
        await Promise.resolve();
        expect(onPulled).toHaveBeenCalledTimes(1);
        expect(onPulled).toHaveBeenCalledWith(record);
    });

    test('a pull of another character, another store, or an unloaded record is a no-op', async () => {
        const onPulled = vi.fn();
        const record = withHook(onPulled);
        announceSyncPullApplied({ settings: ['log_char1'] });
        await record.load();
        announceSyncPullApplied({ settings: ['log_char2'] });
        announceSyncPullApplied({ other: ['log_char1'] });
        announceSyncPullApplied({});
        await Promise.resolve();
        expect(onPulled).not.toHaveBeenCalled();
    });

    test('an owner that sets, loads and adopts keeps its unsaved entries and takes the pulled ones', async () => {
        let adopted = [];
        const record = withHook(async (rec) => {
            rec.set([...rec.get()]);
            await rec.load();
            adopted = rec.get().map((e) => e.id);
        });
        await record.load();
        record.get().push({ id: 1 });
        storageMock.storeFor('settings').set(LOG, [{ id: 2 }]);
        announceSyncPullApplied({ settings: [LOG] });
        await vi.waitFor(() => expect(adopted.sort()).toEqual([1, 2]));
    });

    test('a released record is no longer told of pulls', async () => {
        const onPulled = vi.fn();
        const record = withHook(onPulled);
        await record.load();
        record.release();
        announceSyncPullApplied({ settings: [LOG] });
        await Promise.resolve();
        expect(onPulled).not.toHaveBeenCalled();
    });

    test('an owner that throws is logged and does not stop the other records', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const second = vi.fn();
        const first = withHook(() => {
            throw new Error('boom');
        });
        const other = withHook(second);
        await first.load();
        await other.load();
        announceSyncPullApplied({ settings: [LOG] });
        await vi.waitFor(() => expect(second).toHaveBeenCalled());
        expect(error).toHaveBeenCalled();
        error.mockRestore();
    });
});

describe('a save queued behind a held one, across a character switch', () => {
    /** Hold the next storage.set (a debounced write resolves only when its timer fires) until released */
    const holdNextSet = () => {
        let release;
        const held = new Promise((r) => (release = r));
        const realSet = storageMock.set.getMockImplementation();
        storageMock.set.mockImplementationOnce(async (...args) => {
            await held;
            return realSet(...args);
        });
        return () => release();
    };
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const settings = () => storageMock.storeFor('settings');

    test('an owner that resets on the switch: the queued save writes the departing edit under the departing key', async () => {
        settings().set('log_char1', [{ id: 1 }]);
        settings().set('log_char2', [{ id: 9 }]);
        const record = byId();
        await record.load();
        const release = holdNextSet();
        const first = record.update((log) => [...log, { id: 2 }]);
        await tick();
        const second = record.update((log) => [...log, { id: 3 }]);
        dataManagerMock.characterId = 'char2';
        record.reset();
        release();
        expect(await Promise.all([first, second])).toEqual([true, true]);
        expect(
            settings()
                .get('log_char1')
                .map((e) => e.id)
        ).toEqual([1, 2, 3]);
        expect(settings().get('log_char2')).toEqual([{ id: 9 }]);
    });

    test('an owner that resets only on its next access: nothing lands under the arriving key', async () => {
        settings().set('log_char1', [{ id: 1 }]);
        settings().set('log_char2', [{ id: 9 }]);
        const record = byId();
        await record.load();
        const release = holdNextSet();
        const first = record.update((log) => [...log, { id: 2 }]);
        await tick();
        const second = record.update((log) => [...log, { id: 3 }]);
        dataManagerMock.characterId = 'char2';
        release();
        await Promise.all([first, second]);
        expect(
            settings()
                .get('log_char1')
                .map((e) => e.id)
        ).toEqual([1, 2, 3]);
        expect(settings().get('log_char2')).toEqual([{ id: 9 }]);
    });

    test('two saves asked for one character meanwhile coalesce into one write of the newest record', async () => {
        settings().set('log_char1', [{ id: 1 }]);
        const record = byId();
        await record.load();
        const release = holdNextSet();
        const first = record.update((log) => [...log, { id: 2 }]);
        await tick();
        const second = record.update((log) => [...log, { id: 3 }]);
        const third = record.update((log) => [...log, { id: 4 }]);
        release();
        await Promise.all([first, second, third]);
        // The held write and one more: the second and third requests are one save
        expect(storageMock.set).toHaveBeenCalledTimes(2);
        expect(stored().map((e) => e.id)).toEqual([1, 2, 3, 4]);
    });

    test('a switch A to B and back to A within the hold: each character keeps its own edits, under its own key', async () => {
        settings().set('log_char1', [{ id: 1 }]);
        settings().set('log_char2', [{ id: 9 }]);
        const record = byId();
        await record.load();
        const release = holdNextSet();
        const first = record.update((log) => [...log, { id: 2 }]);
        await tick();
        const queuedA = record.update((log) => [...log, { id: 3 }]);
        // To B: B's record is loaded and edited while A's save still waits
        dataManagerMock.characterId = 'char2';
        record.reset();
        await record.load();
        const queuedB = record.update((log) => [...log, { id: 10 }]);
        // Back to A before anything ran
        dataManagerMock.characterId = 'char1';
        record.reset();
        await record.load();
        const againA = record.update((log) => [...log, { id: 4 }]);
        release();
        await Promise.all([first, queuedA, queuedB, againA]);
        expect(
            settings()
                .get('log_char1')
                .map((e) => e.id)
        ).toEqual([1, 2, 3, 4]);
        expect(
            settings()
                .get('log_char2')
                .map((e) => e.id)
        ).toEqual([9, 10]);
    });
});

describe('a curated record’s departing save', () => {
    test('is folded into what another tab stored, even once the arriving load trusts memory', async () => {
        const settings = storageMock.storeFor('settings');
        settings.set('sort', { a: 1 });
        const record = createCuratedRecord({ base: 'sort', scoped: false, empty: () => ({}), label: 'T' });
        await record.load();
        let release;
        const held = new Promise((r) => (release = r));
        const realSet = storageMock.set.getMockImplementation();
        storageMock.set.mockImplementationOnce(async (...args) => {
            await held;
            return realSet(...args);
        });
        record.set({ ...record.get(), b: 2 });
        const first = record.save();
        await new Promise((r) => setTimeout(r, 0));
        record.set({ ...record.get(), c: 3 });
        const second = record.save();
        // The switch: reset, and the arriving load of the same key finishes, so memory is trusted again
        record.reset();
        await record.load();
        // Another tab commits just before the departing write lands
        storageMock.set.mockImplementationOnce(async (...args) => {
            settings.set('sort', { ...settings.get('sort'), d: 4 });
            return realSet(...args);
        });
        release();
        await Promise.all([first, second]);
        expect(settings.get('sort')).toEqual({ a: 1, b: 2, c: 3, d: 4 });
    });
});

describe('a curated record that needs prepare', () => {
    test('still stands its departing save down when it names no mergeAfterReset', async () => {
        const settings = storageMock.storeFor('settings');
        settings.set('prep', { a: 1 });
        const record = createCuratedRecord({
            base: 'prep',
            scoped: false,
            empty: () => ({}),
            prepare: async () => true,
            label: 'T',
        });
        await record.load();
        let release;
        const held = new Promise((r) => (release = r));
        const realSet = storageMock.set.getMockImplementation();
        storageMock.set.mockImplementationOnce(async (...args) => {
            await held;
            return realSet(...args);
        });
        record.set({ ...record.get(), b: 2 });
        const first = record.save();
        await new Promise((r) => setTimeout(r, 0));
        record.set({ ...record.get(), c: 3 });
        const second = record.save();
        record.reset();
        release();
        await first;
        expect(await second).toBe(false);
        expect(settings.get('prep')).toEqual({ a: 1, b: 2 });
    });
});

describe('a scoped curated record switched A to B and back to A within the hold', () => {
    test('A’s departing save folds into what another tab stored for A meanwhile', async () => {
        const settings = storageMock.storeFor('settings');
        dataManagerMock.characterId = 'char1';
        settings.set('sorts_char1', { a: 1 });
        settings.set('sorts_char2', { z: 1 });
        const record = createCuratedRecord({ base: 'sorts', empty: () => ({}), label: 'T' });
        await record.load();
        let release;
        const held = new Promise((r) => (release = r));
        const realSet = storageMock.set.getMockImplementation();
        storageMock.set.mockImplementationOnce(async (...args) => {
            await held;
            return realSet(...args);
        });
        record.set({ ...record.get(), b: 2 });
        const first = record.save();
        await new Promise((r) => setTimeout(r, 0));
        record.set({ ...record.get(), c: 3 });
        const second = record.save();
        dataManagerMock.characterId = 'char2';
        record.reset();
        await record.load();
        dataManagerMock.characterId = 'char1';
        record.reset();
        await record.load();
        // Another tab adds to A before the departing write lands
        storageMock.set.mockImplementationOnce(async (...args) => {
            settings.set('sorts_char1', { ...settings.get('sorts_char1'), d: 4 });
            return realSet(...args);
        });
        release();
        await Promise.all([first, second]);
        expect(settings.get('sorts_char1')).toEqual({ a: 1, b: 2, c: 3, d: 4 });
        expect(settings.get('sorts_char2')).toEqual({ z: 1 });
    });
});

describe('a curated record that trusts memory, switched A to B and back to A within the write delay', () => {
    const settings = () => storageMock.storeFor('settings');
    const tick = () => new Promise((r) => setTimeout(r, 0));
    afterEach(() => storageMock.flushAll.mockImplementation(async () => {}));
    /** Hold the next storage.set until released, as a debounced write is held for its delay; a flush releases it */
    const holdNextSet = (outcome) => {
        let release;
        const held = new Promise((r) => (release = r));
        storageMock.flushAll.mockImplementation(async () => release());
        const realSet = storageMock.set.getMockImplementation();
        storageMock.set.mockImplementationOnce(async (...args) => {
            await held;
            return outcome === false ? false : realSet(...args);
        });
        return () => release();
    };
    /** Two edits, the switch away and back, a third edit, then the writes land */
    const run = async ({ firstSetFails = false, third = { z: true } } = {}) => {
        const onDisk = { ...settings().get('sort') };
        const record = createCuratedRecord({ base: 'sort', scoped: false, empty: () => ({}), label: 'T' });
        await record.load();
        holdNextSet(firstSetFails ? false : undefined);
        record.set({ ...record.get(), x: true });
        const first = record.save();
        await tick();
        record.set({ ...record.get(), y: true });
        const second = record.save();
        // To B and back to A: the load reads the disk before either write has landed
        record.reset();
        await record.load();
        // The load landed the departing copy first, so the owner adopts all of it before its next edit
        expect(record.get()).toEqual({ ...onDisk, x: true, y: true });
        record.set({ ...record.get(), ...third });
        const last = record.save();
        await Promise.all([first, second, last]);
        await tick();
        await record.flushed();
        return record;
    };

    test('the edits the departing copy lands are not dropped by the next save', async () => {
        settings().set('sort', { a: 1 });
        await run();
        expect(settings().get('sort')).toEqual({ a: 1, x: true, y: true, z: true });
    });

    test('an item toggled twice keeps its last state', async () => {
        settings().set('sort', { a: 1 });
        await run({ third: { x: false } });
        expect(settings().get('sort')).toEqual({ a: 1, x: false, y: true });
    });

    test('an empty stored record', async () => {
        await run();
        expect(settings().get('sort')).toEqual({ x: true, y: true, z: true });
    });

    test('memory is trusted again once the departing copy has settled: a removal then sticks', async () => {
        settings().set('sort', { a: 1 });
        const record = await run();
        expect(record.get()).toEqual({ a: 1, x: true, y: true, z: true });
        record.set({ z: true });
        await record.save();
        expect(settings().get('sort')).toEqual({ z: true });
    });

    test('a departing write that fails: the next save still lands, and memory is trusted again', async () => {
        settings().set('sort', { a: 1 });
        const record = await run({ firstSetFails: true });
        // The first write failed; the departing copy of both edits still landed behind it
        expect(settings().get('sort')).toEqual({ a: 1, x: true, y: true, z: true });
        record.set({ z: true });
        await record.save();
        expect(settings().get('sort')).toEqual({ z: true });
    });

    test('a fresh handle on the same key (an owner that rebuilds its record) reads after the old one landed', async () => {
        settings().set('sort', { a: 1 });
        const make = () => createCuratedRecord({ base: 'sort', scoped: false, empty: () => ({}), label: 'T' });
        const old = make();
        await old.load();
        holdNextSet();
        old.set({ ...old.get(), x: true });
        const pending = old.save();
        const fresh = make();
        await fresh.load();
        expect(fresh.get()).toEqual({ a: 1, x: true });
        await pending;
    });

    test('a wait nothing can finish is cut short: the load still returns, and keeps merging', async () => {
        settings().set('sort', { a: 1 });
        const record = createCuratedRecord({ base: 'sort', scoped: false, empty: () => ({}), label: 'T' });
        await record.load();
        let release;
        const held = new Promise((r) => (release = r));
        const realSet = storageMock.set.getMockImplementation();
        // A flush that cannot land it, as while a restore holds the queue
        storageMock.set.mockImplementationOnce(async (...args) => {
            await held;
            return realSet(...args);
        });
        record.set({ ...record.get(), x: true });
        const first = record.save();
        record.reset();
        expect(await record.load()).toBe(true);
        record.set({ ...record.get(), z: true });
        const last = record.save();
        release();
        await Promise.all([first, last]);
        await tick();
        // Memory was not trusted, so the departing edit was folded, not overwritten
        expect(settings().get('sort')).toEqual({ a: 1, x: true, z: true });
    });

    test('the wait flushes without spending the give-up budget, and a switch during it ends the load', async () => {
        settings().set('sort', { a: 1 });
        const record = createCuratedRecord({ base: 'sort', scoped: false, empty: () => ({}), label: 'T' });
        await record.load();
        // Held, and a flush does not land it: the load is still waiting when the next switch comes
        let release;
        const held = new Promise((r) => (release = r));
        const realSet = storageMock.set.getMockImplementation();
        storageMock.set.mockImplementationOnce(async (...args) => {
            await held;
            return realSet(...args);
        });
        record.set({ ...record.get(), x: true });
        const first = record.save();
        record.reset();
        const loading = record.load();
        await tick();
        record.reset();
        release();
        expect(await loading).toBe(false);
        expect(storageMock.flushAll).toHaveBeenCalledWith({ countFailures: false });
        await first;
    });

    test('an edit made while an authoritative load waits for the departing copy is kept', async () => {
        settings().set('sort', { a: 1 });
        const record = createCuratedRecord({ base: 'sort', scoped: false, empty: () => ({}), label: 'T' });
        await record.load();
        holdNextSet();
        record.set({ ...record.get(), x: true });
        const first = record.save();
        record.reset();
        const loading = record.load({ authoritative: true });
        record.set({ z: true });
        await loading;
        await first;
        expect(record.get()).toEqual({ a: 1, x: true, z: true });
    });

    test('a scoped record: the same switch, with another character between', async () => {
        dataManagerMock.characterId = 'char1';
        settings().set('sorts_char1', { a: 1 });
        settings().set('sorts_char2', { q: 1 });
        const record = createCuratedRecord({ base: 'sorts', empty: () => ({}), label: 'T' });
        await record.load();
        holdNextSet();
        record.set({ ...record.get(), x: true });
        const first = record.save();
        await tick();
        record.set({ ...record.get(), y: true });
        const second = record.save();
        dataManagerMock.characterId = 'char2';
        record.reset();
        await record.load();
        dataManagerMock.characterId = 'char1';
        record.reset();
        await record.load();
        record.set({ ...record.get(), z: true });
        const last = record.save();
        await Promise.all([first, second, last]);
        await tick();
        expect(settings().get('sorts_char1')).toEqual({ a: 1, x: true, y: true, z: true });
        expect(settings().get('sorts_char2')).toEqual({ q: 1 });
    });
});
