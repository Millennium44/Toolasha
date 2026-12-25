/**
 * The loot log's history, which used to rewrite every stored entry on every
 * `loot_log_updated` — a full-array write every few seconds while a fast action
 * runs, for a list that changes by one entry.
 *
 * What is worth testing is therefore not the merge arithmetic but the write
 * shape: one record per hour of play so that a merge writes the current hour and
 * nothing else, debounced rather than immediate, one merge landing on top of the
 * last even while the write is still pending, and nothing built at all once the
 * database has said it is full.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const character = vi.hoisted(() => ({ id: 'char-1' }));

const storageMock = vi.hoisted(() => {
    const store = new Map();
    return {
        store,
        get: vi.fn(async (key, storeName, fallback) => (store.has(key) ? store.get(key) : fallback)),
        set: vi.fn(async (key, value) => {
            store.set(key, value);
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
        // Delegates to the listing above, so a test that changes how keys are
        // listed changes both. `chunked-history.js` reads through this one
        // because an unlistable store must not read as an empty history.
        tryGetAllKeys: vi.fn(async () => [...store.keys()]),
        putAll: vi.fn(async (storeName, entries) => {
            for (const [key, value] of Object.entries(entries)) store.set(key, value);
            return Object.keys(entries).length;
        }),
        isQuotaExceeded: vi.fn(() => false),
    };
});

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => character.id } }));

const { default: lootLogHistory, MAX_ENTRIES } = await import('./loot-log-history.js');
const { lootEntryIdentity } = await import('./loot-log-analytics.js');
const { createChunkedHistory, timeChunkId } = await import('../../utils/chunked-history.js');
const { mergeForKey, announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');

/**
 * A loot log entry as the game sends it.
 * @param {number} id - characterActionId
 * @param {string} startTime - ISO start time
 * @param {Object} [fields] - What else this entry differs by
 * @returns {Object} Entry
 */
const entry = (id, startTime, fields = {}) => ({
    characterActionId: id,
    actionHrid: '/actions/milking/cow',
    startTime,
    endTime: startTime,
    actionCount: 1,
    drops: {},
    xpGains: {},
    ...fields,
});

/** Every key written that is a loot record rather than the legacy array */
const recordWrites = () => storageMock.set.mock.calls.filter(([key]) => String(key).startsWith('lootLogRec_'));

beforeEach(() => {
    character.id = 'char-1';
    storageMock.store.clear();
    // mockReset, not mockClear: `a split that cannot be written` swaps in a
    // putAll that lands nothing, and mockClear only forgets the calls — the
    // implementation stayed, so every later split in the file "stalled", kept
    // the legacy key and re-ran on the next read.
    for (const fn of Object.values(storageMock)) fn.mockReset?.();
    lootLogHistory._store.forget();
    lootLogHistory._floors?.clear();
});

describe('writes', () => {
    test('a merge writes one record, under the hour the entry belongs to', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T13:20:00Z')]);

        const writes = recordWrites();
        expect(writes).toHaveLength(1);
        const [key, value, storeName, immediate] = writes[0];
        expect(key).toBe('lootLogRec_char-1_2026-08-01T13');
        expect(value).toHaveLength(1);
        expect(storeName).toBe('lootLogHistory');
        // The whole point of the debounce: no `immediate` flag, so bursts coalesce
        expect(immediate).toBe(false);
    });

    test('appending writes only the tail record, not the hours already settled', async () => {
        await lootLogHistory.mergeAndSave([
            entry(1, '2026-08-01T10:00:00Z'),
            entry(2, '2026-08-01T11:00:00Z'),
            entry(3, '2026-08-01T12:00:00Z'),
        ]);
        storageMock.set.mockClear();

        await lootLogHistory.mergeAndSave([entry(4, '2026-08-01T13:00:00Z')]);

        // Three earlier hours are in storage and unchanged; only the new one is written
        expect(recordWrites().map(([key]) => key)).toEqual(['lootLogRec_char-1_2026-08-01T13']);
    });

    test('an entry that changes rewrites only its own hour', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T10:00:00Z'), entry(2, '2026-08-01T11:00:00Z')]);
        storageMock.set.mockClear();

        // The same action, further along — the shape of an ongoing session
        await lootLogHistory.mergeAndSave([{ ...entry(1, '2026-08-01T10:00:00Z'), actionCount: 9 }]);

        expect(recordWrites().map(([key]) => key)).toEqual(['lootLogRec_char-1_2026-08-01T10']);
    });

    test('a merge that changes nothing writes nothing', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T00:00:00Z')]);
        storageMock.set.mockClear();

        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T00:00:00Z')]);

        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('an empty loot log is not a write', async () => {
        await lootLogHistory.mergeAndSave([]);
        expect(storageMock.set).not.toHaveBeenCalled();
    });
});

describe('what a running action writes, as the sync write counter reads it (#909)', () => {
    test('a run started hours ago keeps rewriting its start hour, which the hourly push may hold', async () => {
        const { isHotWriteKey } = await import('../sync/sync-split.js');
        character.id = '603281';
        const started = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
        await lootLogHistory.mergeAndSave([entry(1, started, { actionCount: 10 })]);
        storageMock.set.mockClear();
        storageMock.delete.mockClear();

        for (const actionCount of [11, 12]) {
            await lootLogHistory.mergeAndSave([entry(1, started, { actionCount, endTime: new Date().toISOString() })]);
        }

        const written = [...storageMock.set.mock.calls, ...storageMock.delete.mock.calls].map(([key]) => key);
        expect(written).toContain(`lootLogRec_603281_${timeChunkId(Date.parse(started), 'hour')}`);
        // Every key the running action touched is one the write counter calls hot: none sends the push early
        for (const key of written) expect(isHotWriteKey('lootLogHistory', key), key).toBe(true);
    });
});

describe('merging while a write is still pending', () => {
    test('successive merges accumulate rather than each landing on stale storage', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T00:00:00Z')]);
        await lootLogHistory.mergeAndSave([entry(2, '2026-08-02T00:00:00Z')]);
        await lootLogHistory.mergeAndSave([entry(3, '2026-08-03T00:00:00Z')]);

        const historical = await lootLogHistory.getHistoricalEntries(new Set());
        expect(historical.map((e) => e.characterActionId)).toEqual([3, 2, 1]);
    });

    test('storage is scanned once, not once per loot message', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T00:00:00Z')]);
        storageMock.getAllKeys.mockClear();

        await lootLogHistory.mergeAndSave([entry(2, '2026-08-02T00:00:00Z')]);

        expect(storageMock.getAllKeys).not.toHaveBeenCalled();
    });

    test('the historical read sees entries that have not been flushed yet', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T00:00:00Z'), entry(2, '2026-08-02T00:00:00Z')]);

        const historical = await lootLogHistory.getHistoricalEntries(
            new Set([lootEntryIdentity(entry(2, '2026-08-02T00:00:00Z'))])
        );

        expect(historical.map((e) => e.characterActionId)).toEqual([1]);
    });

    test('clearing drops every record and the in-memory copy with them', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T00:00:00Z'), entry(2, '2026-08-02T05:00:00Z')]);

        await lootLogHistory.clearHistory();

        expect(storageMock.delete).toHaveBeenCalledWith('lootLogRec_char-1_2026-08-01T00', 'lootLogHistory');
        expect(storageMock.delete).toHaveBeenCalledWith('lootLogRec_char-1_2026-08-02T05', 'lootLogHistory');
        expect(storageMock.delete).toHaveBeenCalledWith('lootLog_char-1', 'lootLogHistory');
        expect(await lootLogHistory.getHistoricalEntries(new Set())).toEqual([]);
    });

    // A clear that could not list the store deletes nothing; the caller has to
    // be able to tell, or it announces a delete that did not happen.
    test('a clear that could not be made is reported as not made', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T00:00:00Z')]);
        storageMock.delete.mockClear();
        storageMock.tryGetAllKeys.mockResolvedValueOnce(null);

        expect(await lootLogHistory.clearHistory()).toBe(false);
        expect(storageMock.delete).not.toHaveBeenCalled();
        expect(await lootLogHistory.getHistoricalEntries(new Set())).toHaveLength(1);
    });
});

describe('the one-time split of the legacy array', () => {
    test('the single key becomes one record per hour and is removed', async () => {
        storageMock.store.set('lootLog_char-1', [entry(2, '2026-08-01T11:30:00Z'), entry(1, '2026-08-01T10:00:00Z')]);

        const loaded = await lootLogHistory.getHistoricalEntries(new Set());

        expect(loaded.map((e) => e.characterActionId)).toEqual([2, 1]);
        expect(storageMock.putAll).toHaveBeenCalledWith(
            'lootLogHistory',
            {
                'lootLogRec_char-1_2026-08-01T11': [expect.objectContaining({ characterActionId: 2 })],
                'lootLogRec_char-1_2026-08-01T10': [expect.objectContaining({ characterActionId: 1 })],
            },
            expect.anything()
        );
        expect(storageMock.store.has('lootLog_char-1')).toBe(false);
    });

    test('reading after the split returns exactly what reading before it did', async () => {
        const legacy = [
            entry(3, '2026-08-02T09:00:00Z'),
            entry(2, '2026-08-01T11:30:00Z'),
            entry(1, '2026-08-01T10:00:00Z'),
        ];
        storageMock.store.set('lootLog_char-1', legacy);

        const before = await lootLogHistory.getHistoricalEntries(new Set());
        lootLogHistory._store.forget();
        const after = await lootLogHistory.getHistoricalEntries(new Set());

        expect(after).toEqual(before);
        expect(after).toEqual(legacy);
    });

    test('splitting a second time is a no-op rather than a duplication', async () => {
        storageMock.store.set('lootLog_char-1', [entry(1, '2026-08-01T10:00:00Z')]);
        await lootLogHistory.getHistoricalEntries(new Set());

        lootLogHistory._store.forget();
        storageMock.putAll.mockClear();
        const again = await lootLogHistory.getHistoricalEntries(new Set());

        expect(storageMock.putAll).not.toHaveBeenCalled();
        expect(again.map((e) => e.characterActionId)).toEqual([1]);
    });

    test('a split that cannot be written leaves the legacy key readable', async () => {
        const legacy = [entry(2, '2026-08-01T11:00:00Z'), entry(1, '2026-08-01T10:00:00Z')];
        storageMock.store.set('lootLog_char-1', legacy);
        // What a full disk looks like: the bulk write lands nothing
        storageMock.putAll.mockImplementation(async () => 0);
        storageMock.isQuotaExceeded.mockImplementation(() => true);

        const loaded = await lootLogHistory.getHistoricalEntries(new Set());

        expect(loaded).toEqual(legacy);
        expect(storageMock.store.get('lootLog_char-1')).toEqual(legacy);
        expect(lootLogHistory._store.isLegacy()).toBe(true);
    });

    test('a recorder left on the legacy key keeps writing to it rather than losing the entry', async () => {
        storageMock.store.set('lootLog_char-1', [entry(1, '2026-08-01T10:00:00Z')]);
        storageMock.putAll.mockImplementation(async () => 0);

        await lootLogHistory.mergeAndSave([entry(2, '2026-08-01T11:00:00Z')]);

        expect(recordWrites()).toHaveLength(0);
        expect(storageMock.store.get('lootLog_char-1').map((e) => e.characterActionId)).toEqual([2, 1]);
    });
});

describe('pruning past the cap', () => {
    test('an hour that loses its last entry loses its record', async () => {
        // One entry per hour, one more than the log keeps
        const hours = Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => {
            const at = new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString();
            return entry(i + 1, at);
        });

        await lootLogHistory.mergeAndSave(hours);

        // The oldest hour is the one pushed out of the window
        expect(storageMock.delete).not.toHaveBeenCalled();
        expect(storageMock.store.has('lootLogRec_char-1_2026-01-01T00')).toBe(false);
        expect(storageMock.store.has('lootLogRec_char-1_2026-01-01T01')).toBe(true);

        // And once it has been stored, a later merge deletes its key
        await lootLogHistory.mergeAndSave([entry(9999, '2027-01-01T00:00:00Z')]);
        expect(storageMock.delete).toHaveBeenCalledWith('lootLogRec_char-1_2026-01-01T01', 'lootLogHistory');
    });

    test('a history of exactly the cap loses nothing', async () => {
        const hours = Array.from({ length: MAX_ENTRIES }, (_, i) => {
            const at = new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString();
            return entry(i + 1, at);
        });

        await lootLogHistory.mergeAndSave(hours);

        expect(storageMock.store.has('lootLogRec_char-1_2026-01-01T00')).toBe(true);
        expect(await lootLogHistory._load()).toHaveLength(MAX_ENTRIES);
    });
});

describe('the cap floor, for sync', () => {
    const hourly = (count, firstId = 1) =>
        Array.from({ length: count }, (_, i) =>
            entry(firstId + i, new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString())
        );
    const floors = () => [...storageMock.store.keys()].filter((key) => key.startsWith('lootLogRecFloor_'));

    test('evicting records the oldest hour kept, before anything is deleted', async () => {
        await lootLogHistory.mergeAndSave(hourly(MAX_ENTRIES + 1));

        // Hour 0 is cut; the entry at the cap (hour 1) is the floor
        expect(floors()).toEqual(['lootLogRecFloor_char-1_2026-01-01T01']);
        const setIndex = storageMock.set.mock.calls.findIndex(([key]) => key === floors()[0]);
        expect(setIndex).toBeGreaterThanOrEqual(0);
        expect(storageMock.set.mock.calls[setIndex][3]).toBe(true);
        expect(storageMock.store.has('lootLogRec_char-1_2026-01-01T00')).toBe(false);
    });

    test('the floor hour is kept whole, so a chunk is never partly evicted', async () => {
        // The cap lands in the middle of the 2026-01-01T00 hour: 5 entries there, 2 of them past the cap
        const before = entry(800, '2025-12-31T23:00:00Z');
        const old = Array.from({ length: 5 }, (_, i) => entry(900 + i, `2026-01-01T00:0${i}:00Z`));
        const newer = Array.from({ length: MAX_ENTRIES - 4 }, (_, i) =>
            entry(1 + i, new Date(Date.UTC(2026, 0, 2) + i * 3_600_000).toISOString())
        );
        await lootLogHistory.mergeAndSave([before, ...old, ...newer]);

        expect(floors()).toEqual(['lootLogRecFloor_char-1_2026-01-01T00']);
        expect(storageMock.store.get('lootLogRec_char-1_2026-01-01T00')).toHaveLength(5);
        expect(storageMock.store.has('lootLogRec_char-1_2025-12-31T23')).toBe(false);
        expect(await lootLogHistory._load()).toHaveLength(MAX_ENTRIES + 1);
    });

    test('a superseded floor is deleted once the next one is recorded', async () => {
        await lootLogHistory.mergeAndSave(hourly(MAX_ENTRIES + 1));
        await lootLogHistory.mergeAndSave([entry(9999, '2027-01-01T00:00:00Z')]);

        expect(floors()).toEqual(['lootLogRecFloor_char-1_2026-01-01T02']);
    });

    test('a pull that moves the floor and deletes the older hour drops its entries from memory', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-01-01T00:10:00Z'), entry(2, '2026-01-01T05:10:00Z')]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(await lootLogHistory.getHistoricalEntries(new Set())).toHaveLength(2);

        storageMock.store.set('lootLogRecFloor_char-1_2026-01-01T05', { floor: '2026-01-01T05' });
        storageMock.store.delete('lootLogRec_char-1_2026-01-01T00');
        announceSyncPullApplied(
            { lootLogHistory: ['lootLogRecFloor_char-1_2026-01-01T05'] },
            { lootLogHistory: ['lootLogRec_char-1_2026-01-01T00'] }
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        const left = await lootLogHistory.getHistoricalEntries(new Set());
        expect(left.map((e) => e.characterActionId)).toEqual([2]);
    });

    test('a history within the cap records no floor', async () => {
        await lootLogHistory.mergeAndSave(hourly(MAX_ENTRIES));
        expect(floors()).toEqual([]);
    });

    test('a floor that does not land evicts nothing', async () => {
        const plainSet = storageMock.set.getMockImplementation();
        storageMock.set.mockImplementation(async (key, ...rest) =>
            key.startsWith('lootLogRecFloor_') ? false : plainSet(key, ...rest)
        );
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await lootLogHistory.mergeAndSave(hourly(MAX_ENTRIES + 1));
            await lootLogHistory.mergeAndSave([entry(9999, '2027-01-01T00:00:00Z')]);
        } finally {
            storageMock.set.mockImplementation(plainSet);
        }

        expect(floors()).toEqual([]);
        expect(storageMock.store.has('lootLogRec_char-1_2026-01-01T00')).toBe(true);
        expect(storageMock.delete).not.toHaveBeenCalled();
        expect(await lootLogHistory._load()).toHaveLength(MAX_ENTRIES + 2);
    });
});

describe('the merge sort', () => {
    // The comparator used to build two Dates per comparison; it now parses each entry's
    // start time once, up front. Equivalent everywhere the old one was well defined, and
    // a total order where the old one was not: `new Date('nonsense') - x` is NaN, and a
    // comparator returning NaN is not a valid ordering.
    test('keeps the newest first, and every entry, when start times are equal', async () => {
        const same = '2026-08-01T10:00:00Z';
        // Three different actions that happened to start together; one action at one start is one run
        await lootLogHistory.mergeAndSave([
            entry(1, same),
            entry(2, same, { actionHrid: '/actions/foraging/egg' }),
            entry(3, same, { actionHrid: '/actions/woodcutting/tree' }),
        ]);

        const stored = storageMock.store.get('lootLogRec_char-1_2026-08-01T10');
        expect(stored.map((e) => e.characterActionId).sort()).toEqual([1, 2, 3]);
    });

    test('a malformed start time is sorted last rather than scrambling the window', async () => {
        await lootLogHistory.mergeAndSave([
            entry(1, '2026-08-01T10:00:00Z'),
            entry(2, 'not a date'),
            entry(3, '2026-08-01T12:00:00Z'),
        ]);

        // The two real entries keep their own hours and their newest-first order; the
        // unparseable one sorts to epoch rather than turning the comparison into NaN
        expect(storageMock.store.get('lootLogRec_char-1_2026-08-01T12').map((e) => e.characterActionId)).toEqual([3]);
        expect(storageMock.store.get('lootLogRec_char-1_2026-08-01T10').map((e) => e.characterActionId)).toEqual([1]);
        const all = await lootLogHistory._load();
        expect(all.map((e) => e.characterActionId)).toContain(2);
        expect(all).toHaveLength(3);
    });
});

describe('standing down when storage is full', () => {
    test('nothing is merged or written once the quota has been hit', async () => {
        storageMock.isQuotaExceeded.mockImplementation(() => true);

        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T00:00:00Z')]);

        expect(storageMock.set).not.toHaveBeenCalled();
        expect(storageMock.get).not.toHaveBeenCalled();
    });
});

describe('two loot messages in quick succession', () => {
    test('neither delta is lost to the other', async () => {
        // Both used to read the same `existing` array before either had saved,
        // merge their own entry onto it, and the second save win — so the first
        // message's entry was gone
        const first = lootLogHistory.mergeAndSave([entry(1, '2026-08-01T13:20:00Z')]);
        const second = lootLogHistory.mergeAndSave([entry(2, '2026-08-01T13:40:00Z')]);
        await Promise.all([first, second]);

        const stored = storageMock.store.get('lootLogRec_char-1_2026-08-01T13');
        expect(stored.map((e) => e.characterActionId).sort()).toEqual([1, 2]);
    });

    test('the merges run in the order they arrived', async () => {
        const order = [];
        const originalLoad = lootLogHistory._load.bind(lootLogHistory);
        vi.spyOn(lootLogHistory, '_load').mockImplementation(async () => {
            order.push('load');
            return originalLoad();
        });

        await Promise.all([
            lootLogHistory.mergeAndSave([entry(1, '2026-08-01T13:20:00Z')]),
            lootLogHistory.mergeAndSave([entry(2, '2026-08-01T13:40:00Z')]),
        ]);

        // Two reads, one after the other, not two interleaved
        expect(order).toEqual(['load', 'load']);
        lootLogHistory._load.mockRestore();
    });

    test('a merge that throws does not wedge the chain', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(lootLogHistory, '_load').mockRejectedValueOnce(new Error('read failed'));

        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T13:20:00Z')]);
        lootLogHistory._load.mockRestore();
        await lootLogHistory.mergeAndSave([entry(2, '2026-08-01T13:40:00Z')]);

        expect(errorSpy).toHaveBeenCalled();
        expect(storageMock.store.get('lootLogRec_char-1_2026-08-01T13')).toHaveLength(1);
        errorSpy.mockRestore();
    });
});

describe('a character switch landing mid-merge', () => {
    test('a merge started for the departing character never writes under the arriving one', async () => {
        // _load is an IndexedDB round trip — flip the current character while
        // it is "in flight", the way a real switch could land between the read
        // and the save that follows it.
        const originalLoad = lootLogHistory._load.bind(lootLogHistory);
        vi.spyOn(lootLogHistory, '_load').mockImplementation(async (charId) => {
            const result = await originalLoad(charId);
            character.id = 'char-2';
            return result;
        });

        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T13:20:00Z')]);
        lootLogHistory._load.mockRestore();

        // Nothing landed under char-2's keys — the merge belonged to char-1
        expect(storageMock.set).not.toHaveBeenCalledWith(
            expect.stringContaining('lootLogRec_char-2_'),
            expect.anything(),
            expect.anything(),
            expect.anything()
        );
        // And char-1, who the merge was actually for, does not have it either —
        // the whole point is that the save is abandoned, not silently redirected
        expect(storageMock.store.has('lootLogRec_char-1_2026-08-01T13')).toBe(false);
    });

    test('a merge queued behind another before a switch is filed under the character it arrived for', async () => {
        // The first merge's storage read is slow; the second loot message (still
        // char-1's) is queued behind it, and the switch lands while it waits
        let release;
        const gate = new Promise((resolve) => (release = resolve));
        const originalLoad = lootLogHistory._load.bind(lootLogHistory);
        vi.spyOn(lootLogHistory, '_load').mockImplementationOnce(async (charId) => {
            await gate;
            return originalLoad(charId);
        });

        const first = lootLogHistory.mergeAndSave([entry(1, '2026-08-01T13:20:00Z')]);
        const second = lootLogHistory.mergeAndSave([entry(2, '2026-08-01T14:20:00Z')]);
        character.id = 'char-2';
        lootLogHistory._store.forget();
        release();
        await first;
        await second;
        lootLogHistory._load.mockRestore();

        // Neither of char-1's messages was written under char-2
        expect(storageMock.set).not.toHaveBeenCalledWith(
            expect.stringContaining('lootLogRec_char-2_'),
            expect.anything(),
            expect.anything(),
            expect.anything()
        );
    });

    test('a merge that completes without a switch is unaffected', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T13:20:00Z')]);

        expect(storageMock.store.get('lootLogRec_char-1_2026-08-01T13')).toHaveLength(1);
    });
});

describe('a switch landing mid-read of the historical entries', () => {
    test('the departing character’s entries are not handed to the caller', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T13:20:00Z')]);
        lootLogHistory._store.forget();

        const originalLoad = lootLogHistory._load.bind(lootLogHistory);
        vi.spyOn(lootLogHistory, '_load').mockImplementation(async (charId) => {
            const result = await originalLoad(charId);
            character.id = 'char-2';
            return result;
        });

        const read = await lootLogHistory.getHistoricalEntries(new Set());
        lootLogHistory._load.mockRestore();

        expect(read).toEqual([]);
    });
});

describe('a delete racing a merge', () => {
    test('a delete queued while a merge is mid-flight is not undone by the merge finishing after it', async () => {
        // Two entries already on record.
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T10:00:00Z'), entry(2, '2026-08-01T11:00:00Z')]);

        // A merge begins for a third, unrelated entry: it reads `existing`
        // (entries 1 and 2) first...
        const originalLoad = lootLogHistory._load.bind(lootLogHistory);
        let deletion;
        vi.spyOn(lootLogHistory, '_load').mockImplementationOnce(async (charId) => {
            const existing = await originalLoad(charId);

            // ...and before the merge saves, the user deletes entry 1. If this
            // went straight to `_load`/`_save` (as it used to) it would race the
            // merge exactly like this; going through `deleteEntry` instead
            // queues it on the same chain, so it actually runs after the merge
            // finishes rather than interleaved with it.
            deletion = lootLogHistory.deleteEntry(entry(1, '2026-08-01T10:00:00Z'));

            return existing;
        });

        await lootLogHistory.mergeAndSave([entry(3, '2026-08-01T12:00:00Z')]);
        await deletion;
        lootLogHistory._load.mockRestore();

        const stored = await lootLogHistory.getHistoricalEntries(new Set());
        expect(stored.map((e) => e.characterActionId).sort()).toEqual([2, 3]);
    });

    test('deleteEntry does nothing before a character is known', async () => {
        character.id = null;

        await lootLogHistory.deleteEntry(entry(1, '2026-08-01T10:00:00Z'));

        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('deleteEntry does nothing when the id is not stored', async () => {
        await lootLogHistory.mergeAndSave([entry(1, '2026-08-01T10:00:00Z')]);
        storageMock.set.mockClear();
        storageMock.delete.mockClear();

        // Another run: an entry is its action and its start, whatever its characterActionId
        await lootLogHistory.deleteEntry(entry(999, '2026-08-01T10:30:00Z'));

        expect(storageMock.set).not.toHaveBeenCalled();
        expect(storageMock.delete).not.toHaveBeenCalled();
    });
});

describe('a deleted run stays deleted when another device still has it', () => {
    const runs = () => [
        entry(1, '2026-08-01T10:00:00Z'),
        entry(2, '2026-08-01T11:00:00Z'),
        entry(3, '2026-08-01T12:00:00Z'),
    ];
    const ids = async () => (await lootLogHistory.getHistoricalEntries(new Set())).map((e) => e.characterActionId);

    /** A pull of `gist`, through the merges sync itself uses */
    const pull = (gist) => {
        for (const [key, incoming] of gist) {
            const held = storageMock.store.get(key);
            const next =
                held === undefined ? incoming : mergeForKey('lootLogHistory', key).mergeForPull(held, incoming);
            storageMock.store.set(key, structuredClone(next));
        }
        lootLogHistory._store.forget();
    };

    test.each([
        ['the newest', 3],
        ['the oldest', 1],
        ['one in the middle', 2],
    ])('%s run', async (_which, id) => {
        await lootLogHistory.mergeAndSave(runs());
        const gist = structuredClone([...storageMock.store]);

        await lootLogHistory.deleteEntry(runs().find((run) => run.characterActionId === id));
        pull(gist);

        expect(await ids()).toEqual([3, 2, 1].filter((other) => other !== id));
    });

    test('the only run', async () => {
        await lootLogHistory.mergeAndSave([runs()[0]]);
        const gist = structuredClone([...storageMock.store]);

        await lootLogHistory.deleteEntry(runs()[0]);
        pull(gist);

        expect(await ids()).toEqual([]);
    });
});

describe('one run under a reissued characterActionId', () => {
    // Upstream's observation (f3608f0dd), not reproduced here: the game can reissue
    // `characterActionId` mid-session for one continuous action — a labyrinth run across an
    // interrupt/resume — while `startTime` stays put. Keyed on the id, one run was stored as
    // several partial rows.
    const START = '2026-10-07T07:50:12.000Z';
    const CHUNK = 'lootLogRec_char-1_2026-10-07T07';
    const TOMB = 'lootLogRecTomb_char-1';
    const run = (id, actionCount, fields = {}) =>
        entry(id, START, {
            actionHrid: '/actions/labyrinth/explore',
            endTime: `2026-10-07T${String(8 + Math.floor(actionCount / 100)).padStart(2, '0')}:00:00.000Z`,
            actionCount,
            drops: { '/items/labyrinth_token': actionCount * 2 },
            ...fields,
        });
    const before = entry(1, '2026-10-07T05:00:00.000Z');
    const after = entry(2, '2026-10-07T09:00:00.000Z');
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    beforeEach(() => {
        // Writes fold against what is on disk, as the real storage's do
        storageMock.set.mockImplementation(async (key, value, storeName, immediate, options) => {
            const next = options?.fold ? (options.fold(storageMock.store.get(key), value) ?? value) : value;
            storageMock.store.set(key, next);
            return true;
        });
    });

    test('two partial rows with different ids and the same start are stored as one, the one further along', async () => {
        await lootLogHistory.mergeAndSave([run(123, 123)]);
        await lootLogHistory.mergeAndSave([run(148, 148)]);

        const all = await lootLogHistory._load();
        expect(all).toHaveLength(1);
        expect(all[0]).toMatchObject({ characterActionId: 148, actionCount: 148 });
        expect(storageMock.store.get(CHUNK)).toHaveLength(1);
    });

    test('an older snapshot arriving after a newer one does not replace it', async () => {
        await lootLogHistory.mergeAndSave([run(148, 148)]);
        await lootLogHistory.mergeAndSave([run(123, 123)]);

        expect((await lootLogHistory._load()).map((e) => e.actionCount)).toEqual([148]);
    });

    test('the current session hides the stored row of the same run whatever its id', async () => {
        await lootLogHistory.mergeAndSave([before, run(123, 123)]);

        const historical = await lootLogHistory.getHistoricalEntries(new Set([lootEntryIdentity(run(148, 148))]));

        expect(historical.map((e) => e.characterActionId)).toEqual([1]);
    });

    test('rows already stored apart are folded on the next read and written back once', async () => {
        storageMock.store.set(CHUNK, [run(148, 148), run(123, 123)]);

        const all = await lootLogHistory._load();
        await flush();

        expect(all).toHaveLength(1);
        expect(all[0].actionCount).toBe(148);
        expect(storageMock.store.get(CHUNK).map((e) => e.characterActionId)).toEqual([148]);

        // Idempotent: a folded chunk has nothing left to fold, so a second read writes nothing
        lootLogHistory._store.forget();
        storageMock.set.mockClear();
        expect(await lootLogHistory._load()).toHaveLength(1);
        await flush();
        expect(storageMock.set).not.toHaveBeenCalled();
        expect(storageMock.delete).not.toHaveBeenCalled();
    });

    test('a deletion filed under the old characterActionId identity still hides that copy', async () => {
        // What the previous build left: a tombstone keyed by the id, for that exact copy.
        // Made by a store keyed the old way, so the fingerprint is the real one.
        const partial = run(123, 123);
        const oldBuild = createChunkedHistory({
            storeName: 'lootLogHistory',
            prefix: 'lootLogRec',
            legacyKey: (charId) => `lootLog_${charId}`,
            groupOf: (e) => timeChunkId(Date.parse(e?.startTime), 'hour'),
            compare: (a, b) => Date.parse(b?.startTime) - Date.parse(a?.startTime) || 0,
            identityOf: (e) => e?.characterActionId,
            label: 'OldLootLogHistory',
        });
        await oldBuild.save('char-1', [after, partial, before]);
        await oldBuild.save('char-1', [after, before]);
        await flush();
        expect(Object.keys(storageMock.store.get(TOMB))).toEqual(['123']);

        // A peer still holding the copy puts it back on disk
        storageMock.store.set(CHUNK, [partial]);
        lootLogHistory._store.forget();

        const all = await lootLogHistory._load();
        expect(all.map((e) => e.characterActionId).sort()).toEqual([1, 2]);
    });

    test("deleting the row also hides a peer's earlier partial copy of the run, under a different id", async () => {
        await lootLogHistory.mergeAndSave([before, run(148, 148), after]);
        await lootLogHistory.deleteEntry(run(148, 148));
        await flush();

        // Filed under the new identity and the old id, so a device on the old build honors it too
        const stones = storageMock.store.get(TOMB);
        expect(Object.keys(stones).sort()).toEqual(['148', lootEntryIdentity(run(148, 148))].sort());
        expect(stones['148'].rev).toBe(148);

        // An old-build peer still holds the run's first partial row and syncs it back
        storageMock.store.set(CHUNK, [run(123, 123)]);
        lootLogHistory._store.forget();

        expect((await lootLogHistory._load()).map((e) => e.characterActionId).sort()).toEqual([1, 2]);
    });

    test('a folded run keeps every id it was seen under, so a clear tombstones the earlier one too', async () => {
        await lootLogHistory.mergeAndSave([run(123, 123)]);
        await lootLogHistory.mergeAndSave([run(148, 148)]);
        // A third reissue that is not further along still teaches the row its id
        await lootLogHistory.mergeAndSave([run(160, 100)]);

        const [folded] = await lootLogHistory._load();
        expect(folded.characterActionId).toBe(148);
        expect([...folded.legacyIds].sort()).toEqual(['123', '148', '160']);

        expect(await lootLogHistory._store.clear('char-1')).toBe(true);
        const stones = storageMock.store.get(TOMB);
        for (const id of ['123', '148', '160']) expect(stones[id]).toMatchObject({ bulk: true, rev: 148 });

        // An old-build peer still holding the first partial row syncs it back
        storageMock.store.set(CHUNK, [run(123, 123)]);
        lootLogHistory._store.forget();
        expect(await lootLogHistory._load()).toEqual([]);
    });

    test('an old-client tombstone without a rev still holds when a stale peer supplies both copies of a reissued run', async () => {
        // The old build filed one tombstone per original row (fingerprint of that row, no rev)
        const first = run(123, 123);
        const second = run(148, 148);
        const oldBuild = createChunkedHistory({
            storeName: 'lootLogHistory',
            prefix: 'lootLogRec',
            legacyKey: (charId) => `lootLog_${charId}`,
            groupOf: (e) => timeChunkId(Date.parse(e?.startTime), 'hour'),
            compare: (a, b) => Date.parse(b?.startTime) - Date.parse(a?.startTime) || 0,
            identityOf: (e) => e?.characterActionId,
            label: 'OldLootLogHistory',
        });
        await oldBuild.save('char-1', [after, first, second, before]);
        await oldBuild.save('char-1', [after, before]);
        await flush();
        const stones = storageMock.store.get(TOMB);
        expect(Object.keys(stones).sort()).toEqual(['123', '148']);
        expect(stones['123'].rev).toBeUndefined();

        // A stale peer syncs both copies back; folding them adds legacyIds to the winner
        storageMock.store.set(CHUNK, [second, first]);
        lootLogHistory._store.forget();

        expect((await lootLogHistory._load()).map((e) => e.characterActionId)).toEqual([2, 1]);
    });

    test('rows folded on read also keep both ids', async () => {
        storageMock.store.set(CHUNK, [run(148, 148), run(123, 123)]);
        const [folded] = await lootLogHistory._load();
        expect([...folded.legacyIds].sort()).toEqual(['123', '148']);
    });

    test('a copy further along than the deleted one has outlived the deletion', async () => {
        await lootLogHistory.mergeAndSave([before, run(148, 148), after]);
        await lootLogHistory.deleteEntry(run(148, 148));
        await flush();

        storageMock.store.set(CHUNK, [run(150, 200)]);
        lootLogHistory._store.forget();

        expect((await lootLogHistory._load()).map((e) => e.actionCount)).toContain(200);
    });

    test('a sync fold of an old-build chunk and an updated one converges on one row, either way round', () => {
        const { merge } = mergeForKey('lootLogHistory', CHUNK);
        // What an old build uploads: the run's partial rows side by side
        const oldShape = [run(148, 140), run(123, 123)];
        const newShape = [run(148, 148)];

        for (const [local, incoming] of [
            [newShape, oldShape],
            [oldShape, newShape],
        ]) {
            const folded = merge(local, incoming, {});
            expect(folded).toHaveLength(1);
            expect(folded[0].actionCount).toBe(148);
            // And folding the result again changes nothing
            expect(merge(folded, oldShape, {})).toEqual(folded);
        }
    });
});
