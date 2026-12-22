/**
 * Record-per-chunk history storage.
 *
 * The point of this module is a claim about writes — that appending one entry
 * costs one record rather than the whole history — so most of what is tested
 * here is which keys IndexedDB was asked to touch, not what came back out of it.
 * The rest is the migration, whose only interesting cases are the ones where it
 * fails: a split that cannot be written must leave the legacy key exactly as it
 * found it, because the disk being full is precisely when a half-migrated
 * history would be unrecoverable.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const store = new Map();
    const mock = {
        store,
        FOLD_DELETE: Symbol('fold-delete'),
        get: vi.fn(async (key, storeName, fallback) => (store.has(key) ? store.get(key) : fallback)),
        // A folding write is handed what is stored when it lands, as the real one is
        set: vi.fn(async (key, value, storeName, immediate, options) => {
            const fold = options?.fold;
            const next = fold ? (fold(store.get(key), value) ?? value) : value;
            if (next === mock.FOLD_DELETE) store.delete(key);
            else store.set(key, next);
            return true;
        }),
        delete: vi.fn(async (key) => {
            store.delete(key);
            return true;
        }),
        getMany: vi.fn(async (keys) => {
            const result = new Map();
            for (const key of keys) result.set(key, store.has(key) ? store.get(key) : null);
            return result;
        }),
        getAllKeys: vi.fn(async () => [...store.keys()]),
        putAll: vi.fn(async (storeName, entries) => {
            for (const [key, value] of Object.entries(entries)) store.set(key, value);
            return Object.keys(entries).length;
        }),
        // One transaction over several keys, as the real one: nothing lands between its read and its write
        updateMany: vi.fn(async (_storeName, keys, mutate) => {
            const read = (key) => (store.has(key) ? structuredClone(store.get(key)) : undefined);
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, read(key)])));
            for (const [key, value] of Object.entries(entries || {})) store.set(key, structuredClone(value));
            return { written: Object.keys(entries || {}) };
        }),
        isQuotaExceeded: vi.fn(() => false),
    };
    // Delegates, so a test that makes `getAllKeys` hang or throw exercises the
    // listing the store actually calls. `null` is the real storage's "could not
    // be listed", which the tests below drive through this.
    mock.tryGetAllKeys = vi.fn(async (...args) => mock.getAllKeys(...args));
    return mock;
});

vi.mock('../core/storage.js', () => ({ default: storageMock }));

const { mergeForKey, isLiveSafeKey, announceSyncPullApplied } = await import('./sync-merge-registry.js');
const {
    createChunkedHistory,
    timeChunkId,
    idsFromRecordKeys,
    recordKeysFor,
    maxRecordsPerCharacter,
    registerCharacterScopedPrefix,
    mergeTombstones,
    TOMBSTONE_MAX_AGE_MS,
    MAX_TOMBSTONES,
} = await import('./chunked-history.js');

/** A history keyed by the month each point falls in */
const build = () =>
    createChunkedHistory({
        storeName: 'testStore',
        prefix: 'rec',
        legacyKey: (charId) => `legacy_${charId}`,
        groupOf: (point) => timeChunkId(point?.t, 'month'),
        compare: (a, b) => a.t - b.t,
        label: 'Test',
    });

/** A point in the given UTC month */
const at = (year, month, day = 1) => ({ t: Date.UTC(year, month - 1, day), v: `${year}-${month}-${day}` });

/** The keys `set()` was asked to write, in order */
const written = () => storageMock.set.mock.calls.map(([key]) => key);

beforeEach(() => {
    storageMock.store.clear();
    for (const fn of Object.values(storageMock)) fn.mockClear?.();
    // Implementations, not just calls: a test that makes a write fail must not
    // leave the next one failing too
    storageMock.isQuotaExceeded.mockImplementation(() => false);
    storageMock.get.mockImplementation(async (key, storeName, fallback) =>
        storageMock.store.has(key) ? storageMock.store.get(key) : fallback
    );
    storageMock.set.mockImplementation(async (key, value, storeName, immediate, options) => {
        const fold = options?.fold;
        const next = fold ? (fold(storageMock.store.get(key), value) ?? value) : value;
        if (next === storageMock.FOLD_DELETE) storageMock.store.delete(key);
        else storageMock.store.set(key, next);
        return true;
    });
    storageMock.delete.mockImplementation(async (key) => {
        storageMock.store.delete(key);
        return true;
    });
    storageMock.getAllKeys.mockImplementation(async () => [...storageMock.store.keys()]);
    storageMock.tryGetAllKeys.mockImplementation(async (...args) => storageMock.getAllKeys(...args));
    storageMock.getMany.mockImplementation(async (keys) => {
        const result = new Map();
        for (const key of keys) result.set(key, storageMock.store.has(key) ? storageMock.store.get(key) : null);
        return result;
    });
    storageMock.putAll.mockImplementation(async (storeName, entries, options) => {
        for (const [key, value] of Object.entries(entries)) {
            const fold = options?.folds?.[key];
            storageMock.store.set(key, fold ? (fold(storageMock.store.get(key), value) ?? value) : value);
        }
        return Object.keys(entries).length;
    });
});

describe('timeChunkId', () => {
    test('is sortable at every granularity, and in UTC', () => {
        const t = Date.UTC(2026, 7, 4, 9, 30);
        expect(timeChunkId(t, 'month')).toBe('2026-08');
        expect(timeChunkId(t, 'day')).toBe('2026-08-04');
        expect(timeChunkId(t, 'hour')).toBe('2026-08-04T09');
    });

    test('a missing timestamp is a bucket rather than a throw', () => {
        expect(timeChunkId(undefined, 'month')).toBe('1970-01');
        expect(timeChunkId(NaN, 'day')).toBe('1970-01-01');
    });
});

describe('idsFromRecordKeys', () => {
    test('names the character between the prefix and the chunk', () => {
        const keys = ['rec_alice_2026-08', 'rec_alice_2026-09', 'rec_bob_2026-08', 'other_alice_2026-08'];
        expect(idsFromRecordKeys(keys, 'rec_')).toEqual(['alice', 'bob']);
    });

    test('a key with no chunk suffix names nobody', () => {
        // `networth_alice` must not be read as a character called `alice` by a
        // scan for `networth_`-prefixed *records* — it is the legacy single key
        expect(idsFromRecordKeys(['rec_alice'], 'rec_')).toEqual([]);
    });

    test('non-strings and non-matches are skipped rather than throwing', () => {
        expect(idsFromRecordKeys([null, 7, 'nope', 'rec_a_1'], 'rec_')).toEqual(['a']);
    });
});

describe('recordKeysFor', () => {
    test('picks out one character and leaves the neighbours alone', () => {
        const keys = ['rec_a_2026-09', 'rec_a_2026-08', 'rec_ab_2026-08', 'rec_b_2026-08'];
        expect(recordKeysFor(keys, 'rec', 'a')).toEqual(['rec_a_2026-08', 'rec_a_2026-09']);
    });
});

describe('appending writes only the tail chunk', () => {
    test('a new entry in a new month writes that month and nothing else', async () => {
        const history = build();
        const points = [at(2026, 6), at(2026, 7)];
        await history.save('c1', points);
        storageMock.set.mockClear();

        await history.save('c1', [...points, at(2026, 8)]);

        expect(written()).toEqual(['rec_c1_2026-08']);
    });

    test('a new entry in the current month rewrites that month alone', async () => {
        const history = build();
        const points = [at(2026, 6), at(2026, 7, 1)];
        await history.save('c1', points);
        storageMock.set.mockClear();

        await history.save('c1', [...points, at(2026, 7, 20)]);

        expect(written()).toEqual(['rec_c1_2026-07']);
        expect(storageMock.store.get('rec_c1_2026-07')).toHaveLength(2);
    });

    test('saving an unchanged history writes nothing at all', async () => {
        const history = build();
        const points = [at(2026, 6), at(2026, 7)];
        await history.save('c1', points);
        storageMock.set.mockClear();

        await history.save('c1', points);

        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('one character cannot write into another character keys', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6)]);
        history.forget();

        await history.save('c2', [at(2026, 6)]);

        expect(storageMock.store.has('rec_c1_2026-06')).toBe(true);
        expect(storageMock.store.has('rec_c2_2026-06')).toBe(true);
    });
});

describe('pruning deletes old chunks', () => {
    test('a chunk whose last entry has gone loses its key', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6), at(2026, 7), at(2026, 8)]);
        storageMock.delete.mockClear();

        // A rolling window dropping its oldest point
        await history.save('c1', [at(2026, 7), at(2026, 8)]);

        // Removed through a folding write, which deletes the key when nothing else is in it
        expect(storageMock.store.has('rec_c1_2026-06')).toBe(false);
        expect(storageMock.store.has('rec_c1_2026-07')).toBe(true);
    });

    test('a chunk that merely shrinks is rewritten, not deleted', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6, 1), at(2026, 6, 20)]);
        storageMock.delete.mockClear();

        await history.save('c1', [at(2026, 6, 20)]);

        expect(storageMock.delete).not.toHaveBeenCalled();
        expect(storageMock.store.get('rec_c1_2026-06')).toHaveLength(1);
    });
});

describe('the one-time split of the legacy key', () => {
    test('the array becomes records and the legacy key is removed', async () => {
        storageMock.store.set('legacy_c1', [at(2026, 8), at(2026, 6), at(2026, 7)]);
        const history = build();

        const loaded = await history.load('c1');

        expect(loaded.map((p) => p.v)).toEqual(['2026-6-1', '2026-7-1', '2026-8-1']);
        expect([...storageMock.store.keys()].sort()).toEqual(['rec_c1_2026-06', 'rec_c1_2026-07', 'rec_c1_2026-08']);
        expect(history.isLegacy()).toBe(false);
    });

    test('the read API returns the same array before and after the split', async () => {
        const legacy = [at(2026, 6), at(2026, 7), at(2026, 8)];
        storageMock.store.set('legacy_c1', legacy);

        const first = build();
        const before = await first.load('c1');

        const second = build();
        const after = await second.load('c1');

        expect(after).toEqual(before);
        expect(after).toEqual(legacy);
    });

    test('splitting again is a no-op rather than a duplication', async () => {
        storageMock.store.set('legacy_c1', [at(2026, 6)]);
        await build().load('c1');
        storageMock.putAll.mockClear();

        const again = await build().load('c1');

        expect(storageMock.putAll).not.toHaveBeenCalled();
        expect(again).toHaveLength(1);
    });

    test('records already on disk are merged into, not deleted', async () => {
        // This is the pulled-legacy-key case as much as the interrupted-split
        // one: a device whose split stalled syncs its single key over, it lands
        // beside a full set of local records, and deleting them to make room
        // for its five hundred entries is how a year of history disappeared
        storageMock.store.set('rec_c1_1999-01', [{ t: Date.UTC(1999, 0, 1), v: 'kept' }]);
        storageMock.store.set('legacy_c1', [at(2026, 6)]);

        const loaded = await build().load('c1');

        expect(loaded.map((p) => p.v).sort()).toEqual(['2026-6-1', 'kept']);
        expect(storageMock.store.has('rec_c1_1999-01')).toBe(true);
        expect(storageMock.store.has('legacy_c1')).toBe(false);
    });

    test('a legacy entry the records already hold is folded in once, not twice', async () => {
        const shared = at(2026, 6);
        storageMock.store.set('rec_c1_2026-06', [shared]);
        storageMock.store.set('legacy_c1', [shared, at(2026, 7)]);

        const loaded = await build().load('c1');

        expect(loaded.map((p) => p.v)).toEqual(['2026-6-1', '2026-7-1']);
        expect(storageMock.store.get('rec_c1_2026-06')).toHaveLength(1);
    });

    test('a chunk the legacy key never touches is left exactly where it was', async () => {
        storageMock.store.set('rec_c1_2020-01', [{ t: Date.UTC(2020, 0, 1), v: 'old' }]);
        storageMock.store.set('legacy_c1', [at(2026, 6)]);

        await build().load('c1');

        // Untouched chunks are not rewritten; only the ones the legacy entries
        // land in are, which is what keeps a split off a year of records
        const written = storageMock.putAll.mock.calls.at(-1)[1];
        expect(Object.keys(written)).toEqual(['rec_c1_2026-06']);
        expect(storageMock.store.get('rec_c1_2020-01')).toHaveLength(1);
    });

    test('an empty legacy array is removed rather than left as a permanent no-op', async () => {
        storageMock.store.set('legacy_c1', []);

        const loaded = await build().load('c1');

        expect(loaded).toEqual([]);
        expect(storageMock.store.has('legacy_c1')).toBe(false);
    });
});

describe('a split that cannot be written', () => {
    test('leaves the legacy key in place and keeps serving reads from it', async () => {
        const legacy = [at(2026, 6), at(2026, 7)];
        storageMock.store.set('legacy_c1', legacy);
        storageMock.putAll.mockImplementation(async () => 0);
        storageMock.isQuotaExceeded.mockImplementation(() => true);

        const history = build();
        const loaded = await history.load('c1');

        expect(loaded).toEqual(legacy);
        expect(storageMock.store.get('legacy_c1')).toEqual(legacy);
        expect(history.isLegacy()).toBe(true);
    });

    test('a partly written split is refused rather than half-adopted', async () => {
        storageMock.store.set('legacy_c1', [at(2026, 6), at(2026, 7)]);
        // One of the two chunks lands — which is the state that would lose the other
        storageMock.putAll.mockImplementation(async (storeName, entries) => {
            const [key] = Object.keys(entries);
            storageMock.store.set(key, entries[key]);
            return 1;
        });

        const history = build();
        await history.load('c1');

        expect(history.isLegacy()).toBe(true);
        expect(storageMock.store.has('legacy_c1')).toBe(true);
    });

    test('a legacy key that cannot be deleted keeps the history on it', async () => {
        // The one state that loses data: records written, legacy still there, and
        // the next load reading the legacy over the top of everything since
        storageMock.store.set('legacy_c1', [at(2026, 6)]);
        storageMock.delete.mockImplementation(async () => false);

        const history = build();
        await history.load('c1');

        expect(history.isLegacy()).toBe(true);
    });

    test('writes go to the legacy key while the split is refused', async () => {
        storageMock.store.set('legacy_c1', [at(2026, 6)]);
        storageMock.putAll.mockImplementation(async () => 0);

        const history = build();
        const loaded = await history.load('c1');
        await history.save('c1', [...loaded, at(2026, 7)]);

        expect(written()).toEqual(['legacy_c1']);
        expect(storageMock.store.get('legacy_c1')).toHaveLength(2);
    });
});

describe('reading records back', () => {
    test('chunks are assembled in the comparator order, whatever order the keys came in', async () => {
        storageMock.store.set('rec_c1_2026-08', [at(2026, 8)]);
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);
        storageMock.store.set('rec_c1_2026-07', [at(2026, 7)]);
        storageMock.store.set('rec_c2_2026-07', [at(2026, 7)]);
        storageMock.store.set('somethingElse', { not: 'a chunk' });

        const loaded = await build().load('c1');

        expect(loaded.map((p) => p.v)).toEqual(['2026-6-1', '2026-7-1', '2026-8-1']);
    });

    test('the array handed out is a copy, so a caller sorting it cannot corrupt the diff', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6), at(2026, 7)]);
        history.forget();

        const loaded = await history.load('c1');
        loaded.reverse();
        storageMock.set.mockClear();

        await history.save('c1', await history.load('c1'));

        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('a save before any read still diffs against what is stored', async () => {
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);

        const history = build();
        await history.save('c1', [at(2026, 6), at(2026, 7)]);

        expect(written()).toEqual(['rec_c1_2026-07']);
        expect(storageMock.store.has('rec_c1_2026-06')).toBe(true);
    });
});

describe('clearing', () => {
    test('removes every record and the legacy key with them', async () => {
        storageMock.store.set('legacy_c1', [at(2026, 5)]);
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);
        storageMock.store.set('rec_c2_2026-06', [at(2026, 6)]);

        const history = build();
        await history.clear('c1');

        expect(storageMock.store.has('legacy_c1')).toBe(false);
        expect(storageMock.store.has('rec_c1_2026-06')).toBe(false);
        expect(storageMock.store.has('rec_c2_2026-06')).toBe(true);
        expect(await history.load('c1')).toEqual([]);
    });

    test('tombstones the entries a pull wrote after the load, not only the ones that were loaded', async () => {
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);
        const history = build();
        await history.load('c1');

        // A pull writes a chunk this store has not read, and an entry into a chunk it has
        storageMock.store.set('rec_c1_2026-07', [at(2026, 7)]);
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6), at(2026, 6, 9)]);

        expect(await history.clear('c1')).toBe(true);

        const stones = storageMock.store.get('recTomb_c1');
        expect(Object.keys(stones)).toHaveLength(3);
    });

    test('tombstones the newest copy it deletes when a pull advanced a cached entry on disk', async () => {
        const session = (attempts) => ({ id: 's1', t: Date.UTC(2026, 5, 3), v: 'x', attempts });
        const build2 = () =>
            createChunkedHistory({
                storeName: 'testStore',
                prefix: 'rec',
                legacyKey: (charId) => `legacy_${charId}`,
                groupOf: (point) => timeChunkId(point?.t, 'month'),
                compare: (a, b) => a.t - b.t,
                identityOf: (entry) => entry.id,
                mergeCopies: (a, b) => (b.attempts > a.attempts ? b : a),
                revisionOf: (entry) => entry.attempts,
                label: 'ClearRev',
            });
        storageMock.store.set('rec_c1_2026-06', [session(2)]);
        const history = build2();
        await history.load('c1');

        // A pull advances the same session on disk; memory still holds the 2-attempt copy
        storageMock.store.set('rec_c1_2026-06', [session(9)]);

        expect(await history.clear('c1')).toBe(true);
        expect(storageMock.store.get('recTomb_c1').s1.rev).toBe(9);

        // A peer still holding the 9-attempt copy does not bring it back
        storageMock.store.set('rec_c1_2026-06', [session(9)]);
        expect(await build2().load('c1')).toEqual([]);
    });

    test('a clear that worked says so', async () => {
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);
        expect(await build().clear('c1')).toBe(true);
    });

    /*
     * `clear()` found the record keys through `getAllKeys`, which answers a
     * listing it could not make with an empty array. Nothing was deleted, the
     * in-memory copy was dropped anyway, and the next `load()` read the records
     * still on disk straight back — the history the user had just been told was
     * deleted. Fails before the switch to `tryGetAllKeys`: `clear` returned
     * undefined and the records came back.
     */
    test('a store that could not be listed refuses the clear rather than half-doing it', async () => {
        storageMock.store.set('legacy_c1', [at(2026, 5)]);
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);
        const history = build();
        await history.load('c1');
        // The load folds the legacy key into the records, deletes included
        storageMock.delete.mockClear();

        // The clear's own listing is the one that cannot be made
        storageMock.tryGetAllKeys.mockResolvedValueOnce(null);
        const cleared = await history.clear('c1');

        expect(cleared).toBe(false);
        // Nothing deleted, so nothing resurrects on the next read
        expect(storageMock.delete).not.toHaveBeenCalled();
        expect(storageMock.store.has('rec_c1_2026-06')).toBe(true);
        expect(await history.load('c1')).toEqual([at(2026, 5), at(2026, 6)]);
    });

    /*
     * `storage.delete` resolves `false` for a delete that did not happen and
     * never rejects, so a listing that succeeded followed by deletes that all
     * failed — an aborted transaction, a restore in progress refusing writes —
     * looked exactly like a clear that worked. Fails before the outcome check:
     * `clear` returned true and the records were still there for the next
     * `load()`.
     */
    test('deletes that resolve false are a refused clear, not a done one', async () => {
        storageMock.store.set('legacy_c1', [at(2026, 5)]);
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);
        storageMock.delete.mockImplementation(async () => false);

        const history = build();
        const cleared = await history.clear('c1');

        expect(cleared).toBe(false);
        expect(storageMock.store.has('rec_c1_2026-06')).toBe(true);
        expect(await history.load('c1')).toEqual([at(2026, 5), at(2026, 6)]);
    });

    test('a failed delete is reported as a failure, not as a clear', async () => {
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);
        storageMock.delete.mockRejectedValueOnce(new Error('nope'));

        expect(await build().clear('c1')).toBe(false);
    });

    test('no character is nothing cleared', async () => {
        expect(await build().clear('')).toBe(false);
    });
});

describe('the changed-chunk hint', () => {
    test('only the hinted chunk is written, even when another one also changed', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6), at(2026, 7)]);
        storageMock.set.mockClear();

        // Both months differ from what is stored, but the caller vouches for
        // July only — an append knows exactly which chunk it touched.
        await history.save('c1', [at(2026, 6, 2), at(2026, 7, 2)], { changedChunks: '2026-07' });

        expect(written()).toEqual(['rec_c1_2026-07']);
    });

    test('an unhinted save still compares every chunk', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6), at(2026, 7)]);
        storageMock.set.mockClear();

        await history.save('c1', [at(2026, 6, 2), at(2026, 7, 2)]);

        expect(written().sort()).toEqual(['rec_c1_2026-06', 'rec_c1_2026-07']);
    });

    test('a chunk that has never been written is written whatever the hint says', async () => {
        const history = build();
        await history.save('c1', [at(2026, 7)]);
        storageMock.set.mockClear();

        // The hint names July, but August has no stored serialisation to
        // carry forward, so skipping it would lose the entry entirely
        await history.save('c1', [at(2026, 7), at(2026, 8)], { changedChunks: '2026-07' });

        expect(written()).toContain('rec_c1_2026-08');
    });

    test('a hinted save still prunes a chunk that lost all its entries', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6), at(2026, 7)]);
        expect(storageMock.store.has('rec_c1_2026-06')).toBe(true);

        await history.save('c1', [at(2026, 7)], { changedChunks: '2026-07' });

        expect(storageMock.store.has('rec_c1_2026-06')).toBe(false);
    });

    test('a hinted save still writes an older chunk that lost only some of its entries', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6), at(2026, 6, 2), at(2026, 7)]);
        storageMock.set.mockClear();

        // The trap the entry count is there for: a partial shrink of a chunk the hint
        // does not name. Skipping it writes nothing and carries the stale serialisation
        // forward, so the shrink would never reach disk at all.
        await history.save('c1', [at(2026, 6), at(2026, 7), at(2026, 7, 2)], { changedChunks: '2026-07' });

        // The removed entry has a survivor on either side of it in the stored
        // order, which is what `_recordDeletions` reads as a deletion rather
        // than as a window sliding, so the deletion record is written too
        expect(written().sort()).toEqual(['recTomb_c1', 'rec_c1_2026-06', 'rec_c1_2026-07']);
        expect(storageMock.store.get('rec_c1_2026-06')).toHaveLength(1);
    });

    test('the hint accepts an array or a Set as well as one id', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6), at(2026, 7), at(2026, 8)]);
        storageMock.set.mockClear();

        await history.save('c1', [at(2026, 6, 2), at(2026, 7, 2), at(2026, 8, 2)], {
            changedChunks: ['2026-06', '2026-08'],
        });

        expect(written().sort()).toEqual(['rec_c1_2026-06', 'rec_c1_2026-08']);
    });
});

describe('two loads at once', () => {
    test('a second load in flight waits for the read rather than being told the history is empty', async () => {
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);

        // The read is slow, as a real IndexedDB round trip is
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        storageMock.getAllKeys.mockImplementation(async () => {
            await held;
            return [...storageMock.store.keys()];
        });

        const store = build();
        const first = store.load('c1');
        const second = store.load('c1');
        release();

        // Before: the second caller saw `_loaded` already true and got [],
        // which a recorder would then merge onto and write back as the truth
        expect((await second).map((p) => p.v)).toEqual(['2026-6-1']);
        expect((await first).map((p) => p.v)).toEqual(['2026-6-1']);
    });

    test('a character switch mid-read does not commit the departing character’s entries', async () => {
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);

        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        storageMock.getAllKeys.mockImplementation(async () => {
            await held;
            return [...storageMock.store.keys()];
        });

        const store = build();
        const reading = store.load('c1');
        store.forget();
        release();
        await reading;

        expect(store._loaded).toBe(false);
        expect(store._charId).toBeNull();
    });
});

describe('a save whose own load is superseded by another character', () => {
    test('the arriving character is not handed the departing one’s history', async () => {
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);
        storageMock.store.set('rec_c2_2026-07', [at(2026, 7)]);

        // Only the first read hangs, so the switch's own load lands first and
        // takes the load token
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        let holds = 1;
        storageMock.getAllKeys.mockImplementation(async () => {
            if (holds-- > 0) await held;
            return [...storageMock.store.keys()];
        });

        const store = build();
        // Nothing is loaded, so this save has to read first — and that read hangs
        const saving = store.save('c1', [at(2026, 6), at(2026, 6, 2)]);
        const arriving = store.load('c2');
        release();
        await arriving;
        await saving;

        // `load()` short-circuits on `_charId`, so a departing save that wrote
        // its list into `_entries` under the arriving character's name served
        // that list back as the arriving character's history — and the next
        // save wrote it under their chunk keys.
        expect((await store.load('c2')).map((p) => p.v)).toEqual(['2026-7-1']);
    });
});

describe('the snapshot only claims what was written', () => {
    test('a refused write is retried by the next save instead of being skipped for ever', async () => {
        const store = build();
        await store.load('c1');

        storageMock.set.mockImplementation(async () => false);
        await store.save('c1', [at(2026, 6)]);
        // The refusal is reported when the write settles, a few ticks after the save returns
        for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();

        // Before: the snapshot said the chunk was on disk, so an identical
        // future save compared equal and never wrote it again
        storageMock.set.mockImplementation(async (key, value) => {
            storageMock.store.set(key, value);
            return true;
        });
        storageMock.set.mockClear();
        await store.save('c1', [at(2026, 6)]);

        expect(written()).toEqual(['rec_c1_2026-06']);
        expect(storageMock.store.get('rec_c1_2026-06')).toHaveLength(1);
    });

    test('a confirmed write is still skipped the second time, which is the whole point', async () => {
        const store = build();
        await store.load('c1');
        await store.save('c1', [at(2026, 6)]);
        storageMock.set.mockClear();

        await store.save('c1', [at(2026, 6)]);

        expect(written()).toEqual([]);
    });
});

describe('the sync merge every chunked history registers', () => {
    test('a pulled chunk is combined with this device’s copy rather than replacing it', async () => {
        const { mergeForKey, clearSyncMerges } = await import('./sync-merge-registry.js');

        // Registration happens when the store is constructed, and the module
        // deduplicates by prefix — so a fresh registry needs a fresh prefix
        clearSyncMerges();
        const store = createChunkedHistory({
            storeName: 'testStore',
            prefix: 'mergeRec',
            legacyKey: (charId) => `legacy_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            label: 'MergeTest',
        });
        expect(store).toBeTruthy();

        const registration = mergeForKey('testStore', 'mergeRec_c1_2026-06');
        expect(registration).toBeTruthy();

        const local = [at(2026, 6, 1)];
        const incoming = [at(2026, 6, 2)];
        const merged = registration.merge(local, incoming);

        expect(merged.map((p) => p.v)).toEqual(['2026-6-1', '2026-6-2']);
        // Pure: neither side is mutated
        expect(local).toHaveLength(1);
        expect(incoming).toHaveLength(1);
    });

    test('an entry both devices have survives once', async () => {
        const { mergeForKey, clearSyncMerges } = await import('./sync-merge-registry.js');
        clearSyncMerges();
        createChunkedHistory({
            storeName: 'testStore',
            prefix: 'dupeRec',
            legacyKey: (charId) => `legacy_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            label: 'DupeTest',
        });

        const { merge } = mergeForKey('testStore', 'dupeRec_c1_2026-06');
        expect(merge([at(2026, 6)], [at(2026, 6), at(2026, 7)]).map((p) => p.v)).toEqual(['2026-6-1', '2026-7-1']);
    });

    test('the legacy key says which records its entries split into, as the migration files them', async () => {
        const { mergeForKey, clearSyncMerges } = await import('./sync-merge-registry.js');
        clearSyncMerges();
        createChunkedHistory({
            storeName: 'testStore',
            prefix: 'splitRec',
            legacyKey: (charId) => `splitLegacy_${charId}`,
            groupOf: (point) => (Number.isFinite(point?.t) ? timeChunkId(point.t, 'month') : null),
            compare: (a, b) => a.t - b.t,
            label: 'SplitTest',
        });

        const { split } = mergeForKey('testStore', 'splitLegacy_c1');
        const pieces = split('splitLegacy_c1', [at(2026, 6, 1), at(2026, 7, 1), at(2026, 6, 2)]);
        expect(Object.keys(pieces).sort()).toEqual(['splitRec_c1_2026-06', 'splitRec_c1_2026-07']);
        expect(pieces['splitRec_c1_2026-06'].map((p) => p.v)).toEqual(['2026-6-1', '2026-6-2']);
        expect(mergeForKey('testStore', 'splitRec_c1_2026-06')).toBeTruthy();
        expect(split('splitLegacy_c1', [])).toEqual({});
        expect(split('splitLegacy_c1', { not: 'a list' })).toBeNull();
        // An entry no chunk can file keeps the key whole, as the migration keeps it
        expect(split('splitLegacy_c1', [at(2026, 6, 1), { v: 'no time' }])).toBeNull();
    });

    test('the legacy single key is claimed too, so a stalled split is not a hole in the cover', async () => {
        const { mergeForKey, clearSyncMerges } = await import('./sync-merge-registry.js');
        clearSyncMerges();
        createChunkedHistory({
            storeName: 'testStore',
            prefix: 'legacyCoverRec',
            legacyKey: (charId) => `legacyCover_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            label: 'LegacyCoverTest',
        });

        // A device whose split could not be written keeps writing the whole
        // array to the legacy key — `_legacy` mode. Unclaimed, that key came
        // down whole and took every entry only this device had with it, which
        // is the one moment (a full disk) it can least afford to happen
        const registration = mergeForKey('testStore', 'legacyCover_c1');
        expect(registration).toBeTruthy();
        expect(registration.merge([at(2026, 6)], [at(2026, 7)]).map((p) => p.v)).toEqual(['2026-6-1', '2026-7-1']);

        // ...and the record keys still belong to the record registration, not
        // to this one — the two must not both claim a key
        expect(mergeForKey('testStore', 'legacyCoverRec_c1_2026-06')).toBeTruthy();
    });

    test('a caller-named identity beats deep equality, for entries that are rewritten in place', async () => {
        const { mergeForKey, clearSyncMerges } = await import('./sync-merge-registry.js');
        clearSyncMerges();
        createChunkedHistory({
            storeName: 'testStore',
            prefix: 'idRec',
            legacyKey: (charId) => `legacy_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            identityOf: (point) => point?.id,
            label: 'IdTest',
        });

        const { merge } = mergeForKey('testStore', 'idRec_c1_2026-06');
        const local = [{ id: 7, t: 1, count: 12 }];
        const incoming = [{ id: 7, t: 1, count: 9 }];

        // The same action, recorded twice with different running totals: one
        // entry out, and it is this device's — the live one
        expect(merge(local, incoming)).toEqual([{ id: 7, t: 1, count: 12 }]);
    });
});

describe('a listing that could not be made is not an empty history', () => {
    test('an unreadable store does not become an empty history that is written back', async () => {
        // A month of loot, already on disk
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6), at(2026, 6, 2), at(2026, 6, 3)]);

        // The database says it cannot list the store. Before, `getAllKeys`
        // answered that with `[]`, the history read as empty, and the append
        // below wrote its single entry over the month.
        storageMock.tryGetAllKeys.mockImplementation(async () => null);

        const store = build();
        expect(await store.load('c1')).toEqual([]);
        expect(store._loaded).toBe(false);

        expect(await store.save('c1', [at(2026, 6, 4)])).toBe(false);
        expect(storageMock.store.get('rec_c1_2026-06')).toHaveLength(3);
    });

    test('the next save reads again once the store answers', async () => {
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6), at(2026, 6, 2)]);
        storageMock.tryGetAllKeys.mockImplementation(async () => null);

        const store = build();
        expect(await store.save('c1', [at(2026, 6, 4)])).toBe(false);

        storageMock.tryGetAllKeys.mockImplementation(async (...args) => storageMock.getAllKeys(...args));
        const entries = await store.load('c1');
        expect(entries).toHaveLength(2);

        expect(await store.save('c1', [...entries, at(2026, 6, 4)])).toBe(true);
        expect(storageMock.store.get('rec_c1_2026-06')).toHaveLength(3);
    });

    // A recorder keeps what `load()` answered as its whole history and appends to it, so the first save after
    // storage recovers hands over one entry, which used to be taken for the history
    test('a list built on a failed read deletes nothing once the store answers', async () => {
        const stored = [at(2025, 7), at(2026, 5), at(2026, 6), at(2026, 6, 2)];
        storageMock.store.set('rec_c1_2025-07', [stored[0]]);
        storageMock.store.set('rec_c1_2026-05', [stored[1]]);
        storageMock.store.set('rec_c1_2026-06', [stored[2], stored[3]]);
        storageMock.tryGetAllKeys.mockImplementation(async () => null);

        const store = build();
        let mine = await store.load('c1');
        store.onRefreshed((charId, fresh) => {
            // Merged by identity, as every owner does: two saves in one tick each report what their list lacked
            const have = new Set(mine.map((point) => point.t));
            mine = [...mine, ...fresh.filter((point) => !have.has(point.t))].sort((a, b) => a.t - b.t);
        });
        const first = at(2026, 6, 4);
        mine.push(first);
        expect(await store.save('c1', mine)).toBe(false);

        storageMock.tryGetAllKeys.mockImplementation(async (...args) => storageMock.getAllKeys(...args));
        const second = at(2026, 6, 5);
        mine.push(second);
        // Two at once, as two messages in one tick make them
        const both = [store.save('c1', mine, { changedChunks: '2026-06' }), store.save('c1', [...mine])];
        expect(await Promise.all(both)).toEqual([true, true]);

        expect(storageMock.store.get('rec_c1_2025-07')).toEqual([stored[0]]);
        expect(storageMock.store.get('rec_c1_2026-05')).toEqual([stored[1]]);
        expect(storageMock.store.get('rec_c1_2026-06')).toEqual([stored[2], stored[3], first, second]);
        expect(storageMock.store.has('recTomb_c1')).toBe(false);
        expect(mine).toEqual([...stored, first, second]);

        // Handed over, they are the owner's: a later removal is a removal
        mine = mine.filter((point) => point.t !== stored[1].t);
        await store.save('c1', mine);
        expect(storageMock.store.has('rec_c1_2026-05')).toBe(false);
        expect(storageMock.store.get('rec_c1_2025-07')).toEqual([stored[0]]);
    });

    test('an abandoned read that fails late does not undo what a loaded owner drops', async () => {
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6), at(2026, 6, 2), at(2026, 6, 3)]);
        let failLate;
        storageMock.tryGetAllKeys.mockImplementationOnce(() => new Promise((resolve) => (failLate = resolve)));

        const store = build();
        const abandoned = store.load('c1');
        await vi.waitFor(() => expect(failLate).toBeTypeOf('function'));
        store.forget();
        expect(await store.load('c1')).toHaveLength(3);
        failLate(null);
        await abandoned;

        await store.save('c1', [at(2026, 6), at(2026, 6, 3)]);
        expect(storageMock.store.get('rec_c1_2026-06')).toEqual([at(2026, 6), at(2026, 6, 3)]);
    });

    test('a deletion named by a list built on a failed read is still made', async () => {
        storageMock.store.set('rec_c1_2026-05', [at(2026, 5), at(2026, 5, 2)]);
        storageMock.tryGetAllKeys.mockImplementationOnce(async () => null);

        const store = build();
        expect(await store.load('c1')).toEqual([]);
        await store.save('c1', [at(2026, 6, 4)], { deleted: [at(2026, 5)] });

        expect(storageMock.store.get('rec_c1_2026-05')).toEqual([at(2026, 5, 2)]);
        // No listener: the next load hands the kept entry over
        expect(await store.load('c1')).toEqual([at(2026, 5, 2), at(2026, 6, 4)]);
    });

    test('a chunk the listing named and the read did not deliver is not silently dropped', async () => {
        storageMock.store.set('rec_c1_2026-05', [at(2026, 5)]);
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6)]);

        // `getMany` seeds every key with null and only overwrites what it read,
        // so an aborted transaction comes back as nulls rather than an error
        storageMock.getMany.mockImplementation(async (keys) => {
            const result = new Map();
            for (const key of keys) result.set(key, null);
            return result;
        });

        const store = build();
        expect(await store.load('c1')).toEqual([]);
        expect(store._loaded).toBe(false);
        expect(await store.save('c1', [at(2026, 6, 2)])).toBe(false);
        expect(storageMock.store.get('rec_c1_2026-05')).toHaveLength(1);
        expect(storageMock.store.get('rec_c1_2026-06')).toHaveLength(1);
    });

    // `_read` used to clear `_unreadableFor` before checking whether its own
    // read was still the current one, so a read abandoned by a character switch
    // could answer late and erase the failure flag a *current* read had just
    // set — and the save waiting on that current read then wrote its single
    // entry over the month it had never managed to read.
    test('a read abandoned by a character switch does not clear a current failure', async () => {
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6), at(2026, 6, 2), at(2026, 6, 3)]);

        /** Each listing's resolver, in call order, so the two reads can be landed out of order */
        const gates = [];
        storageMock.tryGetAllKeys.mockImplementation(() => new Promise((resolve) => gates.push(resolve)));

        const store = build();
        const abandoned = store.load('c1');
        await Promise.resolve();
        await Promise.resolve();
        store.forget();

        // The read that replaces it, and the save that waits on that same read
        const reloaded = store.load('c1');
        const saved = store.save('c1', [at(2026, 6, 4)]);
        await Promise.resolve();
        await Promise.resolve();
        expect(gates).toHaveLength(2);

        // The current read cannot list the store; the abandoned one answers
        // afterwards, and its answer is about nobody
        gates[1](null);
        gates[0]([]);

        await abandoned;
        await reloaded;
        expect(await saved).toBe(false);
        expect(storageMock.store.get('rec_c1_2026-06')).toHaveLength(3);
    });

    test('a genuinely empty store still loads as empty and saves', async () => {
        const store = build();
        expect(await store.load('c1')).toEqual([]);
        expect(store._loaded).toBe(true);
        expect(await store.save('c1', [at(2026, 6)])).toBe(true);
        expect(storageMock.store.get('rec_c1_2026-06')).toHaveLength(1);
    });
});

describe('maxRecordsPerCharacter', () => {
    // `STORE_KEY_BUDGETS` (core/storage.js) budgets some stores per character.
    // A flat count of every key in the store adds every character's chunked
    // records together — this is what a per-character-aware budget check
    // compares against the budget instead.
    test('the busiest character, not the store total', () => {
        createChunkedHistory({
            storeName: 'budgetStore',
            prefix: 'budgetRec',
            legacyKey: (id) => `legacy_${id}`,
            groupOf: () => '2026-01',
            compare: () => 0,
            label: 'BudgetTest',
        });

        const keys = [
            'budgetRec_alice_2026-01',
            'budgetRec_alice_2026-02',
            'budgetRec_bob_2026-01',
            'somethingUnrelated',
        ];

        // Alice has two chunks, bob has one — a flat count of the store (3)
        // would already be treating a second, lighter character as part of
        // one leak, and a budget sized for one character would compare it
        // against the wrong number too.
        expect(maxRecordsPerCharacter('budgetStore', keys)).toBe(2);
    });

    // xpHistory chunks two independent series (skills, abilities) under
    // different prefixes; a character's real footprint is both together.
    test('sums every prefix registered for the store, per character', () => {
        createChunkedHistory({
            storeName: 'multiPrefixStore',
            prefix: 'seriesA',
            legacyKey: (id) => `legacyA_${id}`,
            groupOf: () => '2026-01',
            compare: () => 0,
            label: 'SeriesA',
        });
        createChunkedHistory({
            storeName: 'multiPrefixStore',
            prefix: 'seriesB',
            legacyKey: (id) => `legacyB_${id}`,
            groupOf: () => '2026-01',
            compare: () => 0,
            label: 'SeriesB',
        });

        const keys = ['seriesA_alice_2026-01', 'seriesA_alice_2026-02', 'seriesB_alice_2026-01'];

        expect(maxRecordsPerCharacter('multiPrefixStore', keys)).toBe(3);
    });

    // A per-character budget covers every key family the character keeps in the
    // store, and `networthHistory` budgets twenty-five item-level detail
    // snapshots per character that are written key by key rather than through a
    // `ChunkedHistory`. Unregistered they would drop out of the count entirely,
    // and a leak in them could never trip the budget.
    test('a key family registered without a ChunkedHistory counts toward its character', () => {
        registerCharacterScopedPrefix('detailStore', 'detailRec');

        const keys = ['detailRec_alice_1', 'detailRec_alice_2', 'detailRec_bob_1'];
        expect(maxRecordsPerCharacter('detailStore', keys)).toBe(2);
    });

    test('registering the same pair twice does not double-count it', () => {
        registerCharacterScopedPrefix('twiceStore', 'twiceRec');
        registerCharacterScopedPrefix('twiceStore', 'twiceRec');

        expect(maxRecordsPerCharacter('twiceStore', ['twiceRec_alice_1', 'twiceRec_alice_2'])).toBe(2);
    });

    // The legacy single-array key is `<base>_<charId>` and shares the stem, so
    // a count that read it as a record would credit a character with a key
    // that is not one of theirs — the id is read up to the next underscore, and
    // a two-segment key has none
    test('a two-segment legacy key sharing the stem is not counted as a record', () => {
        registerCharacterScopedPrefix('legacyStemStore', 'stemRec');

        expect(maxRecordsPerCharacter('legacyStemStore', ['stemRec_alice', 'stemRec_alice_1'])).toBe(1);
    });

    test('a store nothing here chunks defers to the flat count', () => {
        expect(maxRecordsPerCharacter('neverChunkedStore', ['a', 'b'])).toBeNull();
    });
});

describe('a split that cannot see what is already stored', () => {
    test('a listing that could not be made leaves the legacy key and the records alone', async () => {
        // A pull from a device whose split stalled dropped a legacy key beside
        // this device's records; a listing that fails here used to read as
        // "no records yet", and the split wrote the legacy chunks over them
        storageMock.store.set('legacy_c1', [at(2026, 6, 9)]);
        storageMock.store.set('rec_c1_2026-06', [at(2026, 6), at(2026, 6, 2)]);
        storageMock.tryGetAllKeys.mockImplementation(async () => null);

        const store = build();
        const entries = await store.load('c1');

        expect(store.isLegacy()).toBe(true);
        expect(entries.map((p) => p.v)).toEqual(['2026-6-9']);
        expect(storageMock.store.get('legacy_c1')).toHaveLength(1);
        expect(storageMock.store.get('rec_c1_2026-06')).toHaveLength(2);
    });
});

/**
 * A history whose entries carry a mutable field, keyed by a stable id — the
 * loot log's shape, whose live session's `endTime` is rewritten for as long as
 * the session runs.
 */
const buildLive = () =>
    createChunkedHistory({
        storeName: 'testStore',
        prefix: 'rec',
        legacyKey: (charId) => `legacy_${charId}`,
        groupOf: (point) => timeChunkId(point?.t, 'month'),
        compare: (a, b) => a.t - b.t,
        identityOf: (point) => String(point?.t),
        label: 'Test',
    });

/** Everything one device's disk holds, as a sync payload would carry it */
const snapshotOfDisk = () => JSON.parse(JSON.stringify([...storageMock.store.entries()]));

/** Replace the disk with a payload, for standing the other device up */
const restoreDisk = (entries) => {
    storageMock.store.clear();
    for (const [key, value] of entries) storageMock.store.set(key, value);
};

/**
 * Apply a peer's payload the way `sync-payload.js` does: a key with a
 * registered merge is folded onto this device's copy, and anything else is
 * written whole. The registry holds the FIRST built store's closures, so the
 * fold is asked of the device doing the pulling instead — same functions, the
 * right device's tombstones.
 * @param {Object} device - The store doing the pulling
 * @param {Array<Array>} payload - The peer's `[key, value]` pairs
 * @returns {void}
 */
const pull = (device, payload) => {
    for (const [key, incoming] of payload) {
        const local = storageMock.store.has(key) ? storageMock.store.get(key) : undefined;
        if (key.startsWith('recTomb_')) storageMock.store.set(key, mergeTombstones(local, incoming));
        else if (Array.isArray(local) && Array.isArray(incoming)) {
            storageMock.store.set(key, device._union(local, incoming));
        } else storageMock.store.set(key, incoming);
    }
};

/**
 * The `v` of every entry a device reads back from disk.
 * @param {Object} device - The store to read
 * @param {string} [charId] - Whose history
 * @returns {Promise<Array<string>>} The labels, in the comparator's order
 */
const readBack = async (device, charId = 'c1') => {
    device.forget();
    return (await device.load(charId)).map((point) => point.v);
};

describe('a deleted entry is not handed back by the next pull', () => {
    test('the deleting device does not take it back from a peer that still holds it', async () => {
        const peer = build();
        await peer.save('c1', [at(2026, 6, 1), at(2026, 6, 2), at(2026, 6, 3)]);
        const theirs = snapshotOfDisk();

        // The user deletes the middle entry here and the peer never learns of
        // it before pushing: the fold used to union its copy straight back in
        const device = build();
        await device.load('c1');
        await device.save('c1', [at(2026, 6, 1), at(2026, 6, 3)]);
        pull(device, theirs);

        expect(await readBack(device)).toEqual(['2026-6-1', '2026-6-3']);
    });

    test('the peer stops holding it too, so it cannot come back on the round trip', async () => {
        const device = build();
        await device.save('c1', [at(2026, 6, 1), at(2026, 6, 2), at(2026, 6, 3)]);
        await device.save('c1', [at(2026, 6, 1), at(2026, 6, 3)]);
        const ours = snapshotOfDisk();

        // The peer still has all three, and only the pulling device merges
        restoreDisk([['rec_c1_2026-06', [at(2026, 6, 1), at(2026, 6, 2), at(2026, 6, 3)]]]);
        const peer = build();
        await peer.load('c1');
        pull(peer, ours);

        expect(await readBack(peer)).toEqual(['2026-6-1', '2026-6-3']);

        // …and what it would push back no longer carries the deleted entry
        const back = snapshotOfDisk();
        restoreDisk(ours);
        await device.load('c1');
        pull(device, back);
        expect(await readBack(device)).toEqual(['2026-6-1', '2026-6-3']);
    });

    test('an entry the peer added after the deletion is not caught by the tombstone', async () => {
        const device = build();
        await device.save('c1', [at(2026, 6, 1), at(2026, 6, 2), at(2026, 6, 3)]);
        await device.save('c1', [at(2026, 6, 1), at(2026, 6, 3)]);

        const theirs = [['rec_c1_2026-06', [at(2026, 6, 1), at(2026, 6, 2), at(2026, 6, 3), at(2026, 6, 4)]]];
        pull(device, theirs);

        expect(await readBack(device)).toEqual(['2026-6-1', '2026-6-3', '2026-6-4']);
    });

    test('a cleared history stays cleared when the peer pushes its copy back', async () => {
        const device = build();
        await device.save('c1', [at(2026, 6, 1), at(2026, 6, 2), at(2026, 6, 3)]);
        const theirs = snapshotOfDisk();

        expect(await device.clear('c1')).toBe(true);
        pull(device, theirs);

        expect(await readBack(device)).toEqual([]);
    });

    test('the deletion is registered as its own sync merge, not swept into the record union', async () => {
        const { clearSyncMerges } = await import('./sync-merge-registry.js');

        // Registration is per constructed store and deduplicated by prefix, so
        // a fresh registry needs a fresh prefix — as the merge tests above do
        clearSyncMerges();
        createChunkedHistory({
            storeName: 'testStore',
            prefix: 'tombRec',
            legacyKey: (charId) => `tombLegacy_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            label: 'TombTest',
        });

        // The deletion key must be owned by exactly one registration: an
        // overlap resolves to bundle import order, and the record union would
        // read a tombstone map as "not an array" and take the remote copy whole
        expect(mergeForKey('testStore', 'tombRecTomb_c1')?.label).toBe('TombTest deletions');
        expect(mergeForKey('testStore', 'tombRec_c1_2026-06')?.label).toBe('TombTest records');
    });
});

describe('clearing under a changed identity', () => {
    test('tombstones the earlier identity too, so an old-identity store honors the clear', async () => {
        const build2 = (identityOf, extra = {}) =>
            createChunkedHistory({
                storeName: 'testStore',
                prefix: 'rec',
                legacyKey: (charId) => `legacy_${charId}`,
                groupOf: (point) => timeChunkId(point?.t, 'month'),
                compare: (a, b) => a.t - b.t,
                identityOf,
                label: 'Test',
                ...extra,
            });
        const points = [at(2026, 6, 1), at(2026, 6, 2)];

        const next = build2((point) => `new:${point.t}`, {
            legacyIdentitiesOf: (point) => [String(point.t)],
            revisionOf: (point) => point.t,
        });
        await next.save('c1', points);
        expect(await next.clear('c1')).toBe(true);
        const stones = storageMock.store.get('recTomb_c1');
        for (const point of points) {
            expect(stones[`new:${point.t}`]).toBeDefined();
            expect(stones[String(point.t)]).toMatchObject({ bulk: true, rev: point.t });
        }

        // An old-build store keyed by the earlier identity drops its copies
        const tombs = JSON.parse(JSON.stringify(storageMock.store.get('recTomb_c1')));
        restoreDisk([
            ['rec_c1_2026-06', points],
            ['recTomb_c1', tombs],
        ]);
        const old = build2((point) => String(point.t), { revisionOf: (point) => point.t });
        expect(await readBack(old)).toEqual([]);
    });
});

describe('a copy touched since the deletion keeps the entry', () => {
    /*
     * The loot log's live session: `endTime` and `actionCount` are rewritten
     * while it runs, which is why `_union` prefers the base copy at all. A
     * device still writing to a session has seen the deletion and kept it, so
     * the deletion is stale news and the tombstone is dropped rather than
     * applied to a copy it was never about.
     */
    const live = (t, endTime) => ({ t, endTime, v: `s${t}` });

    test('a peer copy rewritten after the tombstone survives the fold', async () => {
        const device = buildLive();
        await device.save('c1', [live(1, 10), live(2, 20), live(3, 30)]);
        await device.save('c1', [live(1, 10), live(3, 30)]);

        // The peer's copy of the deleted session has run on since
        pull(device, [['rec_c1_1970-01', [live(1, 10), live(2, 99), live(3, 30)]]]);

        expect(await readBack(device)).toEqual(['s1', 's2', 's3']);
        // And the tombstone is cleared, so it cannot fire again later. Cleared to `{}`, not deleted: see
        // the 'cleared record' test below
        expect(storageMock.store.get('recTomb_c1')).toEqual({});
    });

    test('an unchanged peer copy is still deleted', async () => {
        const device = buildLive();
        await device.save('c1', [live(1, 10), live(2, 20), live(3, 30)]);
        await device.save('c1', [live(1, 10), live(3, 30)]);
        pull(device, [['rec_c1_1970-01', [live(1, 10), live(2, 20), live(3, 30)]]]);

        expect(await readBack(device)).toEqual(['s1', 's3']);
    });
});

describe('the deletion record is bounded', () => {
    test('a deletion older than the max age stops being remembered', async () => {
        const device = build();
        await device.save('c1', [at(2026, 6, 1), at(2026, 6, 2), at(2026, 6, 3)]);
        await device.save('c1', [at(2026, 6, 1), at(2026, 6, 3)]);

        const stones = storageMock.store.get('recTomb_c1');
        for (const stone of Object.values(stones)) stone.at = Date.now() - TOMBSTONE_MAX_AGE_MS - 1;

        pull(device, [['rec_c1_2026-06', [at(2026, 6, 1), at(2026, 6, 2), at(2026, 6, 3)]]]);

        // Degrades to the old behaviour for that entry — never to losing one
        expect(await readBack(device)).toEqual(['2026-6-1', '2026-6-2', '2026-6-3']);
        expect(storageMock.store.get('recTomb_c1')).toEqual({});
    });

    test('a cleared record stays cleared when the gist still holds the expired map', async () => {
        const device = build();
        await device.save('c1', [at(2026, 6, 1), at(2026, 6, 2), at(2026, 6, 3)]);
        await device.save('c1', [at(2026, 6, 1), at(2026, 6, 3)]);
        const gistCopy = JSON.parse(JSON.stringify(storageMock.store.get('recTomb_c1')));
        for (const stone of Object.values(gistCopy)) stone.at = Date.now() - TOMBSTONE_MAX_AGE_MS - 1;
        storageMock.store.set('recTomb_c1', JSON.parse(JSON.stringify(gistCopy)));

        // The stones expire on a load: the record is emptied, and the empty record is written (not deleted)
        await readBack(build());
        expect(storageMock.store.get('recTomb_c1')).toEqual({});

        // The gist never learned of the clear and sends the expired map back down. Sync carries whole
        // keys, so a deleted key would take it as is, to be emptied and deleted again on the next load
        pull(device, [['recTomb_c1', gistCopy]]);
        expect(storageMock.store.get('recTomb_c1')).toEqual({});
        await readBack(build());
        expect(storageMock.store.get('recTomb_c1')).toEqual({});
    });

    test('the map is held to MAX_TOMBSTONES, newest kept', () => {
        const many = {};
        for (let index = 0; index <= MAX_TOMBSTONES; index += 1) many[`id-${index}`] = { at: index, fp: 'f' };

        const capped = mergeTombstones({}, many, 0);

        expect(Object.keys(capped)).toHaveLength(MAX_TOMBSTONES);
        expect(capped['id-0']).toBeUndefined();
        expect(capped[`id-${MAX_TOMBSTONES}`]).toBeDefined();
    });

    test('a fold of this device’s own earlier upload changes nothing, expired stones included', () => {
        const now = Date.now();
        const stone = (age, extra = {}) => ({ at: now - age, fp: 'f', bulk: false, ...extra });
        const stored = {
            a: stone(TOMBSTONE_MAX_AGE_MS + 5000),
            b: stone(TOMBSTONE_MAX_AGE_MS + 9000, { bulk: true }),
            c: stone(1000),
            d: stone(2000, { rev: 3 }),
        };
        // A pull keeps this device's own as stored, whichever way the registered fold is handed them
        expect(mergeTombstones(stored, structuredClone(stored))).toEqual(stored);
        // Only the other side's expired stone is not news
        expect(Object.keys(mergeTombstones({ c: stored.c }, stored)).sort()).toEqual(['c', 'd']);
        // An upload ages both sides, so the gist's map sheds them
        expect(Object.keys(mergeTombstones(stored, {}, now, { forUpload: true })).sort()).toEqual(['c', 'd']);
    });

    test('the registered deletions fold takes the upload context', async () => {
        const { clearSyncMerges } = await import('./sync-merge-registry.js');
        const now = Date.now();
        const old = { at: now - TOMBSTONE_MAX_AGE_MS - 1, fp: 'f', bulk: false };
        clearSyncMerges();
        createChunkedHistory({
            storeName: 'testStore',
            prefix: 'ageRec',
            legacyKey: (charId) => `legacy_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            label: 'AgeTest',
        });
        const registration = mergeForKey('testStore', 'ageRecTomb_c1');
        expect(registration.merge({ a: old }, {})).toEqual({ a: old });
        expect(registration.merge({ a: old }, {}, { forUpload: true })).toEqual({});
    });

    test('the later deletion wins when both devices tombstoned the same entry', () => {
        const merged = mergeTombstones({ a: { at: 5, fp: 'x' } }, { a: { at: 9, fp: 'y' } }, 9);
        expect(merged.a).toEqual({ at: 9, fp: 'y', bulk: false });
    });
});

describe('a tombstone set that would empty the history', () => {
    test('is refused rather than half-applied', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const points = [1, 2, 3, 4, 5, 6].map((day) => at(2026, 6, day));

        const device = build();
        await device.save('c1', points);
        // Four of the six deleted at once, all interior
        await device.save('c1', [points[0], points[5]]);
        const ours = snapshotOfDisk();

        // The peer holds all six and pulls only the deletions — its own copies
        // are the base of the union, so nothing drops until the read
        restoreDisk([['rec_c1_2026-06', points]]);
        const peer = build();
        await peer.load('c1');
        pull(
            peer,
            ours.filter(([key]) => key === 'recTomb_c1')
        );

        expect(await readBack(peer)).toHaveLength(6);
        expect(warn.mock.calls.some(([line]) => String(line).includes('Refusing a fold'))).toBe(true);
        warn.mockRestore();
    });

    test('does not hold back a whole-history clear, which is what the user asked for', async () => {
        const points = [1, 2, 3, 4, 5, 6].map((day) => at(2026, 6, day));

        const device = build();
        await device.save('c1', points);
        await device.clear('c1');
        const ours = snapshotOfDisk();

        restoreDisk([['rec_c1_2026-06', points]]);
        const peer = build();
        await peer.load('c1');
        pull(peer, ours);

        expect(await readBack(peer)).toEqual([]);
    });
});

describe('a history nobody has deleted from', () => {
    test('writes exactly the keys it always did, and no deletion record', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6), at(2026, 7)]);
        await history.save('c1', [at(2026, 6), at(2026, 7), at(2026, 8)], { changedChunks: '2026-08' });
        // A rolling window sliding off the old end is housekeeping, not a deletion
        await history.save('c1', [at(2026, 7), at(2026, 8)]);

        expect(written().filter((key) => key.includes('Tomb'))).toEqual([]);
        expect([...storageMock.store.keys()].filter((key) => key.includes('Tomb'))).toEqual([]);
        expect(await readBack(history)).toEqual(['2026-7-1', '2026-8-1']);
    });
});

describe('one row per day, rewritten in place', () => {
    /** A store of running day totals: one row per day, `v` only ever grows */
    const buildDays = (prefix, options = {}) =>
        createChunkedHistory({
            storeName: 'testStore',
            prefix,
            legacyKey: (charId) => `${prefix}Legacy_${charId}`,
            groupOf: (row) => row.d.slice(0, 7),
            compare: (a, b) => a.d.localeCompare(b.d),
            identityOf: (row) => row?.d,
            mergeCopies: (a, b) => (b.v > a.v ? b : a),
            label: 'DayTest',
            ...options,
        });

    test('a stale gist copy of today merges with this device’s into one row with the fresher values', async () => {
        const { mergeForKey } = await import('./sync-merge-registry.js');
        buildDays('dayRec');
        const registration = mergeForKey('testStore', 'dayRec_c1_2026-10');
        const yesterday = { d: '2026-10-06', v: 3 };
        const gist = [yesterday, { d: '2026-10-07', v: 5 }];
        const mine = [yesterday, { d: '2026-10-07', v: 9 }];

        // An upload folds this device's copy into the gist's; a pull, the gist's into this device's
        expect(registration.merge(gist, mine, { forUpload: true })).toEqual(mine);
        expect(registration.mergeForPull(mine, gist)).toEqual(mine);
        // The sum a reader takes is the day's, not the day's twice
        const sum = registration.merge(gist, mine).reduce((total, row) => total + row.v, 0);
        expect(sum).toBe(3 + 9);
    });

    test('a duplicate already on disk collapses on the next read, and is written back as one row', async () => {
        const store = buildDays('dupeDayRec');
        storageMock.store.set('dupeDayRec_c1_2026-10', [
            { d: '2026-10-06', v: 3 },
            { d: '2026-10-07', v: 9 },
            { d: '2026-10-07', v: 5 },
        ]);

        const rows = await store.load('c1');
        expect(rows).toEqual([
            { d: '2026-10-06', v: 3 },
            { d: '2026-10-07', v: 9 },
        ]);
        await Promise.resolve();
        expect(storageMock.store.get('dupeDayRec_c1_2026-10')).toEqual(rows);
        // Nothing was deleted, so nothing is told to a peer as a deletion
        expect([...storageMock.store.keys()].filter((key) => key.includes('Tomb'))).toEqual([]);
    });

    test('a deleted copy met first does not take an updated copy of the same day down with it', () => {
        const store = buildDays('tombDayRec');
        const stale = { d: '2026-10-07', v: 5 };
        const updated = { d: '2026-10-07', v: 9 };
        // A deletion of the stale copy, recorded the way a save records one
        store._recordDeletions(
            'c1',
            [{ d: '2026-10-06', v: 3 }, stale, { d: '2026-10-08', v: 1 }],
            [
                { d: '2026-10-06', v: 3 },
                { d: '2026-10-08', v: 1 },
            ]
        );

        // A legacy chunk with the stale copy ahead of the updated one
        const merged = store._union([], [stale, updated], store._tombs);
        expect(merged).toEqual([updated]);
    });

    test('an id-keyed tombstone for one version does not hide a legacy tombstone for another', () => {
        const store = buildDays('bothStonesRec', { mergeCopies: undefined });
        const a = { d: '2026-10-07', v: 5 };
        const b = { d: '2026-10-07', v: 9 };
        const c = { d: '2026-10-07', v: 12 };
        const keep = { d: '2026-10-06', v: 3 };
        const after = { d: '2026-10-08', v: 1 };
        // The current build deletes version B: a stable-id tombstone
        store._recordDeletions('c1', [keep, b, after], [keep, after]);
        const idStone = store._tombs['2026-10-07'];
        // An old build left a JSON-keyed tombstone for version A of the same day
        store._recordDeletions('c1', [keep, a, after], [keep, after]);
        const legacyStone = store._tombs['2026-10-07'];
        const stones = { '2026-10-07': idStone, [JSON.stringify(a)]: legacyStone };

        // A peer still holding A: the exact legacy tombstone drops it
        expect(store._union([], [a], stones)).toEqual([]);
        // A third version matches neither stone, so it is kept
        expect(store._union([], [c], stones)).toEqual([c]);
    });

    test('a chunk whose only copy folded into another chunk is deleted, not left to fold again', async () => {
        const store = buildDays('movedRec', { identityOf: (row) => row?.id });
        storageMock.store.set('movedRec_c1_2026-09', [{ id: 'x', d: '2026-09-30', v: 3 }]);
        storageMock.store.set('movedRec_c1_2026-10', [{ id: 'x', d: '2026-10-01', v: 9 }]);

        expect(await store.load('c1')).toEqual([{ id: 'x', d: '2026-10-01', v: 9 }]);
        await Promise.resolve();
        await Promise.resolve();
        expect(storageMock.store.has('movedRec_c1_2026-09')).toBe(false);
        expect(storageMock.store.get('movedRec_c1_2026-10')).toEqual([{ id: 'x', d: '2026-10-01', v: 9 }]);
    });

    test('a store with no rule for two copies reads exactly what is on disk', async () => {
        const store = buildDays('ruleless', { mergeCopies: undefined });
        const stored = [
            { d: '2026-10-07', v: 9 },
            { d: '2026-10-07', v: 5 },
        ];
        storageMock.store.set('ruleless_c1_2026-10', stored);
        expect(await store.load('c1')).toHaveLength(2);
        expect(written()).toEqual([]);
    });

    test('a rule that throws keeps the first copy whole', async () => {
        const { mergeForKey } = await import('./sync-merge-registry.js');
        buildDays('throwRec', {
            mergeCopies: () => {
                throw new Error('boom');
            },
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const merged = mergeForKey('testStore', 'throwRec_c1_2026-10').merge(
            [{ d: '2026-10-07', v: 9 }],
            [{ d: '2026-10-07', v: 5 }]
        );
        expect(merged).toEqual([{ d: '2026-10-07', v: 9 }]);
        spy.mockRestore();
    });
});

describe('a chunk write folds into what is on disk for that chunk', () => {
    /** The `v` labels a chunk holds on disk, in stored order */
    const onDisk = (key) => (storageMock.store.get(key) || []).map((point) => point.v);
    const JULY = 'rec_c1_2026-07';

    test('an entry another device added to the chunk survives this tab’s next write, on disk and in memory', async () => {
        const history = build();
        await history.save('c1', [at(2026, 7, 1)]);
        // A sync pull (or another tab) lands a peer's entry in the same month
        storageMock.store.set(JULY, [at(2026, 7, 1), at(2026, 7, 5)]);

        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 10)]);

        expect(onDisk(JULY)).toEqual(['2026-7-1', '2026-7-5', '2026-7-10']);
        expect((await history.load('c1')).map((point) => point.v)).toEqual(['2026-7-1', '2026-7-5', '2026-7-10']);
    });

    test('a caller that never saw the folded-in entry does not delete it by leaving it out', async () => {
        const history = build();
        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 2)]);
        storageMock.store.set(JULY, [at(2026, 7, 1), at(2026, 7, 2), at(2026, 7, 5)]);
        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 2), at(2026, 7, 10)]);

        // The recorder still holds only its own list, and appends again
        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 2), at(2026, 7, 10), at(2026, 7, 12)]);

        expect(onDisk(JULY)).toEqual(['2026-7-1', '2026-7-2', '2026-7-5', '2026-7-10', '2026-7-12']);
        // Not taken for an interior deletion, so no tombstone tells a peer to drop it
        expect(storageMock.store.has('recTomb_c1')).toBe(false);
    });

    test('an entry this tab deleted is not folded back from a stale copy on disk', async () => {
        const history = build();
        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 5), at(2026, 7, 10)]);
        // Another tab, still holding the 5th, commits its own addition on top
        storageMock.store.set(JULY, [at(2026, 7, 1), at(2026, 7, 5), at(2026, 7, 10), at(2026, 7, 12)]);

        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 10)]);

        expect(onDisk(JULY)).toEqual(['2026-7-1', '2026-7-10', '2026-7-12']);
    });

    test('an entry this tab pruned off the end of its window is not refilled from disk', async () => {
        const history = build();
        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 2), at(2026, 7, 3)]);
        storageMock.store.set(JULY, [at(2026, 7, 1), at(2026, 7, 2), at(2026, 7, 3), at(2026, 7, 20)]);

        // The oldest slides out of the window as a new one comes in
        await history.save('c1', [at(2026, 7, 2), at(2026, 7, 3), at(2026, 7, 25)]);

        expect(onDisk(JULY)).toEqual(['2026-7-2', '2026-7-3', '2026-7-20', '2026-7-25']);
    });

    test('a tombstoned entry another tab wrote back is not folded in', async () => {
        // Deleted here earlier: the record holds the tombstone, the chunk does not hold the entry
        const first = build();
        await first.save('c1', [at(2026, 7, 1), at(2026, 7, 5), at(2026, 7, 10)]);
        await first.save('c1', [at(2026, 7, 1), at(2026, 7, 10)]);
        expect(storageMock.store.has('recTomb_c1')).toBe(true);

        // A fresh page reads that state, then a tab that never saw the deletion writes the entry back
        const history = build();
        await history.load('c1');
        storageMock.store.set(JULY, [at(2026, 7, 1), at(2026, 7, 5), at(2026, 7, 10)]);

        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 10), at(2026, 7, 12)]);

        expect(onDisk(JULY)).toEqual(['2026-7-1', '2026-7-10', '2026-7-12']);
    });

    test('an unchanged chunk is still not written, and a disk copy equal to memory changes nothing', async () => {
        const history = build();
        const points = [at(2026, 6, 1), at(2026, 7, 1)];
        await history.save('c1', points);
        storageMock.set.mockClear();

        await history.save('c1', points);
        expect(written()).toEqual([]);

        await history.save('c1', [...points, at(2026, 7, 2)]);
        expect(written()).toEqual([JULY]);
        expect(onDisk(JULY)).toEqual(['2026-7-1', '2026-7-2']);
    });

    test('once an entry is folded in, saving the same list again writes nothing', async () => {
        const history = build();
        await history.save('c1', [at(2026, 7, 1)]);
        storageMock.store.set(JULY, [at(2026, 7, 1), at(2026, 7, 5)]);
        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 10)]);
        storageMock.set.mockClear();

        // The recorder's list, without the entry it never saw: nothing it holds moved
        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 10)]);

        expect(written()).toEqual([]);
    });

    test('a row rewritten in place keeps the other copy’s fresher values through the store’s own rule', async () => {
        const days = createChunkedHistory({
            storeName: 'testStore',
            prefix: 'foldDay',
            legacyKey: (charId) => `foldDayLegacy_${charId}`,
            groupOf: (row) => row.d.slice(0, 7),
            compare: (a, b) => a.d.localeCompare(b.d),
            identityOf: (row) => row?.d,
            mergeCopies: (a, b) => (b.v > a.v ? b : a),
            label: 'FoldDayTest',
        });
        await days.save('c1', [{ d: '2026-10-07', v: 2 }]);
        // Another device's copy of today, pulled in, is ahead of this tab's
        storageMock.store.set('foldDay_c1_2026-10', [{ d: '2026-10-07', v: 9 }]);

        await days.save('c1', [
            { d: '2026-10-07', v: 3 },
            { d: '2026-10-08', v: 1 },
        ]);

        expect(storageMock.store.get('foldDay_c1_2026-10')).toEqual([
            { d: '2026-10-07', v: 9 },
            { d: '2026-10-08', v: 1 },
        ]);
    });
});

describe('review round: folds that rerun, removals, and the owner’s prune', () => {
    const onDisk = (key) => (storageMock.store.get(key) || []).map((point) => point.v);
    const JUNE = 'rec_c1_2026-06';
    const JULY = 'rec_c1_2026-07';

    test('a fold rerun after a write that did not land keeps the entry it adopted', async () => {
        const history = build();
        await history.save('c1', [at(2026, 7, 1)]);
        storageMock.store.set(JULY, [at(2026, 7, 1), at(2026, 7, 5)]);

        // The first transaction runs the fold and then aborts: nothing lands, and
        // storage requeues the same value with the same fold
        let requeued = null;
        storageMock.set.mockImplementationOnce(async (key, value, storeName, immediate, options) => {
            options.fold(storageMock.store.get(key), value);
            requeued = { key, value, fold: options.fold };
            return false;
        });
        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 10)]);
        for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
        // Nothing reached memory from a write that did not land
        expect((await history.load('c1')).map((point) => point.v)).toEqual(['2026-7-1', '2026-7-10']);

        // The retry: the same fold against the same disk
        storageMock.store.set(requeued.key, requeued.fold(storageMock.store.get(requeued.key), requeued.value));

        expect(onDisk(JULY)).toEqual(['2026-7-1', '2026-7-5', '2026-7-10']);
    });

    test('a save built before another write adopted an entry does not drop it', async () => {
        const history = build();
        await history.save('c1', [at(2026, 7, 1)]);
        storageMock.store.set(JULY, [at(2026, 7, 1), at(2026, 7, 5)]);

        // Two saves queued before either write lands, as the debounce holds them
        const queued = [];
        storageMock.set.mockImplementation(async (key, value, storeName, immediate, options) => {
            queued.push({ key, value, fold: options?.fold });
            return true;
        });
        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 10)]);
        await history.save('c1', [at(2026, 7, 1), at(2026, 7, 10), at(2026, 7, 12)]);

        // They land in order; the second was built before the first adopted the 5th
        for (const write of queued) {
            storageMock.store.set(write.key, write.fold(storageMock.store.get(write.key), write.value));
        }

        expect(onDisk(JULY)).toEqual(['2026-7-1', '2026-7-5', '2026-7-10', '2026-7-12']);
    });

    test('a chunk emptied here keeps what another tab or a pull put in it', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6, 1), at(2026, 7, 1)]);
        storageMock.store.set(JUNE, [at(2026, 6, 1), at(2026, 6, 15)]);

        // The window slides past June
        await history.save('c1', [at(2026, 7, 1)]);

        expect(onDisk(JUNE)).toEqual(['2026-6-15']);
    });

    test('a chunk emptied here, with nothing foreign in it, still loses its key', async () => {
        const history = build();
        await history.save('c1', [at(2026, 6, 1), at(2026, 7, 1)]);

        await history.save('c1', [at(2026, 7, 1)]);

        expect(storageMock.store.has(JUNE)).toBe(false);
    });

    test('adopted entries are pruned beside the caller’s in chronological order', async () => {
        const seen = [];
        const history = createChunkedHistory({
            storeName: 'testStore',
            prefix: 'rec',
            legacyKey: (charId) => `legacy_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            pruneEntries: (points) => {
                seen.push(points.map((point) => point.t));
                return points;
            },
            label: 'SortedPruneTest',
        });
        await history.save('c1', [at(2026, 7, 10)]);
        storageMock.store.set(JULY, [at(2026, 7, 2), at(2026, 7, 10)]);
        await history.save('c1', [at(2026, 7, 10), at(2026, 7, 12)]);
        await history.save('c1', [at(2026, 7, 10), at(2026, 7, 12), at(2026, 7, 14)]);

        const last = seen.at(-1);
        expect(last).toEqual([...last].sort((a, b) => a - b));
        expect(last.length).toBe(4);
    });

    test('a store that prunes only incoming entries prunes adopted ones the same way', async () => {
        let cutoff = Date.UTC(2026, 6, 1);
        const history = createChunkedHistory({
            storeName: 'testStore',
            prefix: 'rec',
            legacyKey: (charId) => `legacy_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            pruneIncoming: (points) => points.filter((point) => point.t >= cutoff),
            label: 'PruneIncomingTest',
        });
        await history.save('c1', [at(2026, 7, 10)]);
        storageMock.store.set(JULY, [at(2026, 7, 2), at(2026, 7, 10)]);
        await history.save('c1', [at(2026, 7, 10), at(2026, 7, 12)]);

        cutoff = Date.UTC(2026, 6, 5);
        await history.save('c1', [at(2026, 7, 10), at(2026, 7, 12), at(2026, 7, 14)]);

        expect(onDisk(JULY)).toEqual(['2026-7-10', '2026-7-12', '2026-7-14']);
    });

    test('an adopted entry the owner’s retention drops is not carried, and leaves the disk copy too', async () => {
        let cutoff = Date.UTC(2026, 6, 1);
        const history = createChunkedHistory({
            storeName: 'testStore',
            prefix: 'rec',
            legacyKey: (charId) => `legacy_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            pruneEntries: (points) => points.filter((point) => point.t >= cutoff),
            label: 'PruneTest',
        });
        await history.save('c1', [at(2026, 7, 10)]);
        storageMock.store.set(JULY, [at(2026, 7, 2), at(2026, 7, 10)]);
        await history.save('c1', [at(2026, 7, 10), at(2026, 7, 12)]);
        expect(onDisk(JULY)).toEqual(['2026-7-2', '2026-7-10', '2026-7-12']);

        // Retention moves past the 2nd; the recorder prunes its own list, which never held it
        cutoff = Date.UTC(2026, 6, 5);
        await history.save('c1', [at(2026, 7, 10), at(2026, 7, 12), at(2026, 7, 14)]);

        expect(onDisk(JULY)).toEqual(['2026-7-10', '2026-7-12', '2026-7-14']);
        expect(storageMock.store.has('recTomb_c1')).toBe(false);
    });
});

describe('a history that opts in takes a sync pull without a reload', () => {
    const buildLive = (prefix, liveSafe = true) =>
        createChunkedHistory({
            storeName: 'testStore',
            prefix,
            legacyKey: (charId) => `legacy_${prefix}_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            liveSafe,
            label: 'Live',
        });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    test('registers its records and deletions live-safe, and leaves the legacy key latched', () => {
        buildLive('liveRegA');
        expect(isLiveSafeKey('testStore', 'liveRegA_a_2026-08')).toBe(true);
        expect(isLiveSafeKey('testStore', 'liveRegATomb_a')).toBe(true);
        expect(isLiveSafeKey('testStore', 'legacy_liveRegA_a')).toBe(false);
    });

    test('a history that does not opt in stays latched, as before', () => {
        buildLive('liveRegB', false);
        expect(isLiveSafeKey('testStore', 'liveRegB_a_2026-08')).toBe(false);
        expect(isLiveSafeKey('testStore', 'liveRegBTomb_a')).toBe(false);
    });

    test('a pull lands: the store adopts what it wrote, tells the owner, and the next save keeps it', async () => {
        const history = buildLive('liveRefresh');
        const heard = [];
        const owner = [at(2026, 8, 1)];
        history.onRefreshed((charId, entries) => {
            heard.push({ charId, entries });
            owner.push(...entries);
        });
        await history.load('a');
        await history.save('a', owner);
        await settle();

        // What the pull wrote: its merge of the chunk, and a chunk this device never had
        storageMock.store.set('liveRefresh_a_2026-08', [at(2026, 8, 1), at(2026, 8, 5)]);
        storageMock.store.set('liveRefresh_a_2026-07', [at(2026, 7, 9)]);
        announceSyncPullApplied({ testStore: ['liveRefresh_a_2026-08', 'liveRefresh_a_2026-07'] });
        await settle();

        expect(heard).toHaveLength(1);
        expect(heard[0].charId).toBe('a');
        expect(heard[0].entries.map((entry) => entry.v).sort()).toEqual(['2026-7-9', '2026-8-5']);

        // The owner took them in and saves its list with a new point; none is read as a deletion
        owner.push(at(2026, 8, 20));
        await history.save('a', owner);
        await settle();
        expect(storageMock.store.get('liveRefresh_a_2026-08').map((entry) => entry.v)).toEqual([
            '2026-8-1',
            '2026-8-5',
            '2026-8-20',
        ]);
        expect(storageMock.store.get('liveRefresh_a_2026-07')).toHaveLength(1);
        expect(storageMock.store.has('liveRefreshTomb_a')).toBe(false);
    });

    test('a pull that only moves the retention floor and deletes a chunk drops that chunk from memory', async () => {
        const history = createChunkedHistory({
            storeName: 'testStore',
            prefix: 'liveFloorRec',
            legacyKey: (charId) => `legacy_liveFloorRec_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            liveSafe: true,
            floorPrefix: 'liveFloorRecFloor',
            label: 'Live',
        });
        const heard = [];
        history.onRefreshed((charId, fresh, removed) => heard.push(removed.map((entry) => entry.v)));
        await history.load('a');
        await history.save('a', [at(2026, 7, 9), at(2026, 8, 1)]);
        await settle();
        expect(storageMock.store.has('liveFloorRec_a_2026-07')).toBe(true);

        // The pull wrote the floor marker and its retention rule deleted the older chunk
        storageMock.store.set('liveFloorRecFloor_a_2026-08', { floor: '2026-08' });
        storageMock.store.delete('liveFloorRec_a_2026-07');
        announceSyncPullApplied(
            { testStore: ['liveFloorRecFloor_a_2026-08'] },
            { testStore: ['liveFloorRec_a_2026-07'] }
        );
        await settle();

        expect(heard).toEqual([['2026-7-9']]);
        expect((await history.load('a')).map((entry) => entry.v)).toEqual(['2026-8-1']);
        // The next save does not write the dropped chunk back
        await history.save('a', await history.load('a'));
        await settle();
        expect(storageMock.store.has('liveFloorRec_a_2026-07')).toBe(false);
    });

    test('an entry this store let go of is not taken back in', async () => {
        const history = buildLive('liveLetGo');
        const heard = [];
        history.onRefreshed((charId, entries) => heard.push(entries));
        await history.load('a');
        await history.save('a', [at(2026, 8, 1), at(2026, 8, 2)]);
        await settle();
        await history.save('a', [at(2026, 8, 1)]);
        await settle();

        // The peer still holds the second one and the pull's union brought it back
        storageMock.store.set('liveLetGo_a_2026-08', [at(2026, 8, 1), at(2026, 8, 2)]);
        announceSyncPullApplied({ testStore: ['liveLetGo_a_2026-08'] });
        await settle();

        expect(heard).toEqual([]);
    });

    test('an entry this store deleted is taken back in when the pull carries a restore of it', async () => {
        const history = buildLive('liveRevive');
        const heard = [];
        history.onRefreshed((charId, entries) => heard.push(entries.map((entry) => entry.v)));
        await history.load('a');
        await history.save('a', [at(2026, 8, 1), at(2026, 8, 2), at(2026, 8, 3)]);
        await settle();
        await history.save('a', [at(2026, 8, 1), at(2026, 8, 3)]);
        await settle();
        const [id] = Object.keys(storageMock.store.get('liveReviveTomb_a'));
        const deletedAt = storageMock.store.get('liveReviveTomb_a')[id].at;

        // Another device restored it from a backup: the pull brings the row and the mark over the deletion
        storageMock.store.set('liveRevive_a_2026-08', [at(2026, 8, 1), at(2026, 8, 2), at(2026, 8, 3)]);
        storageMock.store.set('liveReviveTomb_a', { [id]: { at: deletedAt + 1, fp: '', bulk: false, restored: true } });
        announceSyncPullApplied({ testStore: ['liveRevive_a_2026-08', 'liveReviveTomb_a'] });
        await settle();

        expect(heard).toEqual([['2026-8-2']]);
        // The next save keeps it on disk
        await history.save('a', await history.load('a'));
        await settle();
        expect(storageMock.store.get('liveRevive_a_2026-08')).toHaveLength(3);

        // The mild side, accepted: while the mark lives, a removal that files no deletion (here every row but the
        // first, which reads as the window sliding) lets the marked row back in at the next pull. Not the others
        heard.length = 0;
        await history.save('a', [at(2026, 8, 1)]);
        await settle();
        storageMock.store.set('liveRevive_a_2026-08', [at(2026, 8, 1), at(2026, 8, 2), at(2026, 8, 3)]);
        announceSyncPullApplied({ testStore: ['liveRevive_a_2026-08'] });
        await settle();
        expect(heard).toEqual([['2026-8-2']]);
    });

    test('a pull of another character, or of nothing of its own, is not read', async () => {
        const history = buildLive('liveOther');
        await history.load('a');
        await history.save('a', [at(2026, 8, 1)]);
        await settle();
        storageMock.tryGetAllKeys.mockClear();

        announceSyncPullApplied({ testStore: ['liveOther_b_2026-08'], otherStore: ['liveOther_a_2026-08'] });
        await settle();

        expect(storageMock.tryGetAllKeys).not.toHaveBeenCalled();
    });

    test('the deletions key is written folded: a peer’s stone put there by a pull survives', async () => {
        const history = buildLive('liveTomb');
        await history.load('a');
        await history.save('a', [at(2026, 8, 1), at(2026, 8, 2), at(2026, 8, 3)]);
        await settle();

        const peers = { stoneOfAPeer: { at: Date.now(), fp: 'abc', bulk: false } };
        storageMock.store.set('liveTombTomb_a', peers);

        // An interior removal here files a stone of its own
        await history.save('a', [at(2026, 8, 1), at(2026, 8, 3)]);
        await settle();

        const stones = storageMock.store.get('liveTombTomb_a');
        expect(Object.keys(stones)).toContain('stoneOfAPeer');
        expect(Object.keys(stones)).toHaveLength(2);
    });

    test('a history that does not opt in still writes its own map whole', async () => {
        const history = buildLive('plainTomb', false);
        await history.load('a');
        await history.save('a', [at(2026, 8, 1), at(2026, 8, 2), at(2026, 8, 3)]);
        await settle();
        storageMock.store.set('plainTombTomb_a', { stoneOfAPeer: { at: Date.now(), fp: 'abc', bulk: false } });

        await history.save('a', [at(2026, 8, 1), at(2026, 8, 3)]);
        await settle();

        expect(Object.keys(storageMock.store.get('plainTombTomb_a'))).toHaveLength(1);
    });

    test('a stone removed because its entry outlived the deletion does not come back from disk', async () => {
        const entry = at(2026, 8, 1);
        const id = JSON.stringify(entry);
        // A deletion filed for a different version of the entry: this copy has been touched since
        storageMock.store.set('liveRevive_a_2026-08', [entry]);
        storageMock.store.set('liveReviveTomb_a', { [id]: { at: Date.now(), fp: 'not-this-copy', bulk: false } });

        const history = buildLive('liveRevive');
        await history.load('a');
        await settle();

        expect(storageMock.store.get('liveReviveTomb_a')).toEqual({});
    });
});

describe('the one-time split folds into what a pull put there meanwhile', () => {
    test('a chunk that lands between the split’s read and its write keeps its pulled entries', async () => {
        const history = createChunkedHistory({
            storeName: 'testStore',
            prefix: 'splitRec',
            legacyKey: (charId) => `splitLegacy_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            label: 'Split',
        });
        storageMock.store.set('splitLegacy_a', [at(2026, 8, 3)]);
        storageMock.store.set('splitRec_a_2026-08', [at(2026, 8, 1)]);
        const plain = storageMock.putAll.getMockImplementation();
        storageMock.putAll.mockImplementation(async (storeName, entries, options) => {
            // The pull lands after the split read the chunk and before it writes
            storageMock.store.set('splitRec_a_2026-08', [at(2026, 8, 1), at(2026, 8, 2)]);
            return plain(storeName, entries, options);
        });

        await history.load('a');

        expect(storageMock.store.get('splitRec_a_2026-08').map((point) => point.v)).toEqual([
            '2026-8-1',
            '2026-8-2',
            '2026-8-3',
        ]);
    });
});

describe('what a pull changes in a running live-safe history', () => {
    const buildLive = (prefix, extra = {}) =>
        createChunkedHistory({
            storeName: 'testStore',
            prefix,
            legacyKey: (charId) => `legacy_${prefix}_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            liveSafe: true,
            label: 'Live',
            ...extra,
        });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    /** The owner's own array, kept the way the recorders keep theirs */
    const own = (history, list) => {
        history.onRefreshed((_charId, fresh, removed) => {
            const gone = new Set(removed.map((entry) => entry.v));
            const kept = list.filter((entry) => !gone.has(entry.v));
            list.length = 0;
            list.push(...kept, ...fresh.filter((entry) => !kept.some((held) => held.v === entry.v)));
            list.sort((a, b) => a.t - b.t);
        });
    };
    const stoneFor = (history, entry) => ({ [JSON.stringify(entry)]: history._stoneFor(entry, Date.now(), false) });

    test('a peer’s deletion pulled under the page removes the entry here, and the next save does not write it back', async () => {
        const history = buildLive('livePeerDel');
        const list = [at(2026, 8, 1), at(2026, 8, 2), at(2026, 8, 3)];
        own(history, list);
        await history.load('a');
        await history.save('a', list);
        await settle();

        // Device B deleted the middle one; its stone arrives with the pull
        storageMock.store.set('livePeerDelTomb_a', stoneFor(history, at(2026, 8, 2)));
        announceSyncPullApplied({ testStore: ['livePeerDelTomb_a'] });
        await settle();

        expect(list.map((point) => point.v)).toEqual(['2026-8-1', '2026-8-3']);
        expect(storageMock.store.get('livePeerDel_a_2026-08').map((point) => point.v)).toEqual([
            '2026-8-1',
            '2026-8-3',
        ]);
        expect((await history.load('a')).map((point) => point.v)).toEqual(['2026-8-1', '2026-8-3']);

        list.push(at(2026, 8, 4));
        await history.save('a', list);
        await settle();
        expect(storageMock.store.get('livePeerDel_a_2026-08').map((point) => point.v)).toEqual([
            '2026-8-1',
            '2026-8-3',
            '2026-8-4',
        ]);
        // This device's own deletions are still written beside the peer's
        expect(Object.keys(storageMock.store.get('livePeerDelTomb_a'))).toHaveLength(1);
    });

    /** Let the first read of the chunks return what is on disk now, then hold it until `release()` */
    const gateFirstRead = () => {
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const plain = storageMock.getMany.getMockImplementation();
        storageMock.getMany.mockImplementationOnce(async (...args) => {
            const read = await plain(...args);
            await gate;
            return read;
        });
        return release;
    };

    test('a pull that lands while the first read is still going is applied once the read commits', async () => {
        const history = buildLive('liveMidLoad');
        const heard = [];
        history.onRefreshed((_charId, fresh) => heard.push(...fresh));
        storageMock.store.set('liveMidLoad_a_2026-08', [at(2026, 8, 1)]);
        const release = gateFirstRead();

        const loading = history.load('a');
        await settle();
        // The read has not committed, so the store is not loaded yet
        expect(history._loaded).toBe(false);
        storageMock.store.set('liveMidLoad_a_2026-08', [at(2026, 8, 1), at(2026, 8, 9)]);
        announceSyncPullApplied({ testStore: ['liveMidLoad_a_2026-08'] });
        await settle();
        release();
        await loading;
        await settle();

        expect((await history.load('a')).map((point) => point.v)).toEqual(['2026-8-1', '2026-8-9']);
        // Either the read already saw the pulled chunk, or the refresh after it brought it in
        expect(history._entries.map((point) => point.v)).toEqual(['2026-8-1', '2026-8-9']);
    });

    test('a pull that waited on a read superseded by a character switch refreshes nothing', async () => {
        const history = buildLive('liveMidSwitch');
        storageMock.store.set('liveMidSwitch_a_2026-08', [at(2026, 8, 1)]);
        const refresh = vi.spyOn(history, 'refresh');
        const release = gateFirstRead();

        const loadingA = history.load('a');
        await settle();
        announceSyncPullApplied({ testStore: ['liveMidSwitch_a_2026-08'] });
        history.forget();
        await history.load('b');
        release();
        await loadingA;
        await settle();

        expect(refresh).not.toHaveBeenCalledWith('a');
    });

    test('an entry pulled together with the stone that covers it is not adopted', async () => {
        const history = buildLive('liveWithStone');
        const heard = [];
        history.onRefreshed((_charId, fresh) => heard.push(...fresh));
        await history.load('a');
        await history.save('a', [at(2026, 8, 1)]);
        await settle();

        storageMock.store.set('liveWithStone_a_2026-08', [at(2026, 8, 1), at(2026, 8, 9)]);
        storageMock.store.set('liveWithStoneTomb_a', stoneFor(history, at(2026, 8, 9)));
        announceSyncPullApplied({ testStore: ['liveWithStone_a_2026-08', 'liveWithStoneTomb_a'] });
        await settle();

        expect(heard).toEqual([]);
        // A later write does not bring it back from disk either
        await history.save('a', [at(2026, 8, 1), at(2026, 8, 2)]);
        await settle();
        expect(storageMock.store.get('liveWithStone_a_2026-08').map((point) => point.v)).toEqual([
            '2026-8-1',
            '2026-8-2',
        ]);
    });

    test('a point the pull brought, taken in by the owner and then deleted, stays deleted and is tombstoned', async () => {
        const history = buildLive('liveDelPulled');
        const list = [at(2026, 8, 1), at(2026, 8, 3)];
        own(history, list);
        await history.load('a');
        await history.save('a', list);
        await settle();

        storageMock.store.set('liveDelPulled_a_2026-08', [at(2026, 8, 1), at(2026, 8, 2), at(2026, 8, 3)]);
        announceSyncPullApplied({ testStore: ['liveDelPulled_a_2026-08'] });
        await settle();
        expect(list.map((point) => point.v)).toEqual(['2026-8-1', '2026-8-2', '2026-8-3']);

        // The user deletes the pulled point before the owner ever reloads
        const kept = list.filter((point) => point.v !== '2026-8-2');
        await history.save('a', kept);
        await settle();

        expect(storageMock.store.get('liveDelPulled_a_2026-08').map((point) => point.v)).toEqual([
            '2026-8-1',
            '2026-8-3',
        ]);
        expect(Object.keys(storageMock.store.get('liveDelPulledTomb_a'))).toContain(JSON.stringify(at(2026, 8, 2)));
    });

    test('a copy that folds to the same content is not reported as news', async () => {
        const row = (d, n) => ({ t: Date.UTC(2026, 7, d), d: String(d), n });
        const history = buildLive('liveSameRow', {
            identityOf: (entry) => entry.d,
            // A new object every time, as the day rows' fold answers
            mergeCopies: (a, b) => ({ ...a, n: Math.max(a.n, b.n) }),
        });
        const heard = [];
        history.onRefreshed((_charId, fresh) => heard.push(fresh));
        await history.load('a');
        await history.save('a', [row(1, 5), row(2, 5)]);
        await settle();

        // The pull's copy of day 1 is the same; day 2 is further along
        storageMock.store.set('liveSameRow_a_2026-08', [row(1, 5), row(2, 9)]);
        announceSyncPullApplied({ testStore: ['liveSameRow_a_2026-08'] });
        await settle();
        expect(heard).toHaveLength(1);
        expect(heard[0]).toEqual([row(2, 9)]);

        // Nothing new: the owner is not told again
        announceSyncPullApplied({ testStore: ['liveSameRow_a_2026-08'] });
        await settle();
        expect(heard).toHaveLength(1);
    });
});

describe('save({ deleted }) — a removal the caller says was deliberate', () => {
    const stones = () => storageMock.store.get('recTomb_c1') || {};

    test('an oldest, newest or last-remaining entry is tombstoned when named, though the interior rule skips it', async () => {
        const first = at(2026, 7, 1);
        const middle = at(2026, 7, 5);
        const last = at(2026, 7, 10);

        // Without naming them: the oldest and the newest go, and no stone is filed
        const unnamed = build();
        await unnamed.save('c1', [first, middle, last]);
        await unnamed.save('c1', [middle]);
        expect(storageMock.store.has('recTomb_c1')).toBe(false);

        storageMock.store.clear();
        const named = build();
        await named.save('c1', [first, middle, last]);
        await named.save('c1', [middle], { deleted: [first, last] });
        expect(Object.keys(stones()).sort()).toEqual([JSON.stringify(first), JSON.stringify(last)].sort());

        // The last remaining entry too
        await named.save('c1', [], { deleted: [middle] });
        expect(Object.keys(stones())).toContain(JSON.stringify(middle));
    });

    test('an entry named but still in the list is not tombstoned', async () => {
        const history = build();
        const entry = at(2026, 7, 1);
        await history.save('c1', [entry, at(2026, 7, 5)]);

        await history.save('c1', [entry, at(2026, 7, 5)], { deleted: [entry] });

        expect(storageMock.store.has('recTomb_c1')).toBe(false);
    });

    test('a peer copy of a named deletion is dropped by the sync fold', async () => {
        // Its own prefix: the registry is cleared by other tests, and a prefix registers once per run
        const history = createChunkedHistory({
            storeName: 'testStore',
            prefix: 'delRec',
            legacyKey: (charId) => `delLegacy_${charId}`,
            groupOf: (point) => timeChunkId(point?.t, 'month'),
            compare: (a, b) => a.t - b.t,
            label: 'DeleteTest',
        });
        const first = at(2026, 7, 1);
        const second = at(2026, 7, 5);
        await history.save('c1', [first, second]);
        await history.save('c1', [second], { deleted: [first] });

        const merged = mergeForKey('testStore', 'delRec_c1_2026-07').mergeForPull([second], [first, second]);

        expect(merged.map((point) => point.v)).toEqual([second.v]);
    });
});
