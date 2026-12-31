/**
 * Tests for full-backup.js (whole-database export/import)
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

let db = new Map(); // storeName -> Map(key -> value)

/**
 * The behaviour every storage method has unless a test deliberately changes it.
 *
 * Several tests below replace `putAll` (a shortfall, a rejection) or spy on
 * `console`, and `mockImplementation` outlives the test that installed it. The
 * defaults therefore live in one place and are reinstalled before every test,
 * so a shortfall stubbed in one test cannot decide what the next test's restore
 * writes. Declared as a hoisted function so the `vi.mock` factory can use it.
 *
 * @returns {object} A fresh set of default `storage` method implementations.
 */
function storageDefaults() {
    return {
        listStores: () => Promise.resolve(Array.from(db.keys())),
        getAll: (storeName) => Promise.resolve(Object.fromEntries(db.get(storeName) || new Map())),
        getAllChecked: (storeName) =>
            Promise.resolve({ ok: true, rows: Object.fromEntries(db.get(storeName) || new Map()) }),
        flushAll: () => Promise.resolve(),
        beginRestore: () => Promise.resolve(),
        finishRestore: () => {},
        endRestore: () => Promise.resolve(),
        putAll: (storeName, entries) => {
            const store = db.get(storeName) || new Map();
            for (const [key, value] of Object.entries(entries || {})) {
                store.set(key, value);
            }
            db.set(storeName, store);
            return Promise.resolve(Object.keys(entries || {}).length);
        },
    };
}

vi.mock('../core/storage.js', () => ({
    default: Object.fromEntries(Object.entries(storageDefaults()).map(([name, impl]) => [name, vi.fn(impl)])),
}));

const {
    listBackupStores,
    exportEverything,
    exportEverythingJSON,
    importEverything,
    stripExcludedKeys,
    tombstoneCompanionKey,
    latchKeysFor,
    leftOutText,
} = await import('./full-backup.js');
const storageMock = (await import('../core/storage.js')).default;

/**
 * Reset the fake database to a fixed set of stores/keys.
 */
function seedDb() {
    db = new Map([
        ['settings', new Map([['theme', 'dark']])],
        [
            'xpHistory',
            new Map([
                ['2026-01-01', { mining: 100 }],
                ['2026-01-02', { mining: 200 }],
            ]),
        ],
        ['dungeonRuns', new Map([['run1', { boss: 'X' }]])],
    ]);
}

// Every test starts from the same database and the same storage behaviour, so
// no test can inherit a stubbed `putAll`, a leftover call count or a database
// another test reassigned.
beforeEach(() => {
    vi.restoreAllMocks();
    seedDb();
    for (const [name, impl] of Object.entries(storageDefaults())) {
        storageMock[name].mockReset();
        storageMock[name].mockImplementation(impl);
    }
});

describe('listBackupStores', () => {
    beforeEach(seedDb);

    test('returns every store name in the database', async () => {
        expect(await listBackupStores()).toEqual(['settings', 'xpHistory', 'dungeonRuns']);
    });
});

describe('exportEverything / importEverything round-trip', () => {
    beforeEach(seedDb);

    test('exports every store and restores all of them into an empty database', async () => {
        const payload = await exportEverything();

        expect(payload.formatVersion).toBe(1);
        expect(typeof payload.exportedAt).toBe('string');
        expect(payload.stores).toEqual({
            settings: { theme: 'dark' },
            xpHistory: { '2026-01-01': { mining: 100 }, '2026-01-02': { mining: 200 } },
            dungeonRuns: { run1: { boss: 'X' } },
        });

        // Simulate a fresh database that still defines the same stores, just empty
        db = new Map([
            ['settings', new Map()],
            ['xpHistory', new Map()],
            ['dungeonRuns', new Map()],
        ]);

        const result = await importEverything(payload);

        expect(result.restored).toEqual({ settings: 1, xpHistory: 2, dungeonRuns: 1 });
        expect(Object.fromEntries(db.get('settings'))).toEqual({ theme: 'dark' });
        expect(Object.fromEntries(db.get('xpHistory'))).toEqual({
            '2026-01-01': { mining: 100 },
            '2026-01-02': { mining: 200 },
        });
        expect(Object.fromEntries(db.get('dungeonRuns'))).toEqual({ run1: { boss: 'X' } });
    });
});

describe('chunked history records', () => {
    /**
     * The recorders that used to keep a history in one key now keep it in one
     * record per month or per hour (`utils/chunked-history.js`). Backup and gist
     * sync both enumerate with `getAll()` and write with `putAll()`, so neither
     * knows or cares about key shapes — this is the test that says so, and that
     * would fail if either grew a per-key assumption.
     */
    test('round-trip through export and import unchanged, whatever their keys look like', async () => {
        db = new Map([
            [
                'networthHistory',
                new Map([
                    ['networthSeries_char-1_2026-07', [{ t: 1, total: 10 }]],
                    ['networthSeries_char-1_2026-08', [{ t: 2, total: 20 }]],
                    ['networthDetail_char-1_2', { t: 2, items: {} }],
                ]),
            ],
            ['lootLogHistory', new Map([['lootLogRec_char-1_2026-08-01T10', [{ characterActionId: 7 }]]])],
            ['alchemyHistory', new Map([['transmuteSessionsRec_char-1_2026-08-04', [{ id: 'transmute_1' }]]])],
        ]);

        const payload = await exportEverything();
        const before = structuredClone(payload.stores);

        db = new Map([
            ['networthHistory', new Map()],
            ['lootLogHistory', new Map()],
            ['alchemyHistory', new Map()],
        ]);
        const result = await importEverything(payload);

        expect(result.restored).toEqual({ networthHistory: 3, lootLogHistory: 1, alchemyHistory: 1 });
        expect((await exportEverything()).stores).toEqual(before);
    });
});

describe('a backup never passes off a partial store read as complete', () => {
    beforeEach(seedDb);

    const failXp = () =>
        storageMock.getAllChecked.mockImplementation((name) =>
            name === 'xpHistory'
                ? Promise.resolve({ ok: false, error: 'AbortError' })
                : Promise.resolve({ ok: true, rows: Object.fromEntries(db.get(name) || new Map()) })
        );

    test('JSON export fails, naming the store, when one store read fails among healthy ones', async () => {
        failXp();
        await expect(exportEverythingJSON()).rejects.toThrow(/xpHistory/);
    });

    test('object export fails the same way', async () => {
        failXp();
        await expect(exportEverything()).rejects.toThrow(/xpHistory/);
    });

    test('a genuinely empty store that read completely is exported as empty', async () => {
        db.set('emptyStore', new Map());
        const parsed = JSON.parse(await exportEverythingJSON());
        expect(parsed.stores.emptyStore).toEqual({});
        expect((await exportEverything()).stores.emptyStore).toEqual({});
    });

    test('a malformed answer (no ok flag) is treated as failed', async () => {
        storageMock.getAllChecked.mockImplementation(() => Promise.resolve(undefined));
        await expect(exportEverythingJSON()).rejects.toThrow(/settings/);
    });
});

describe('exportEverythingJSON', () => {
    beforeEach(seedDb);

    test('produces the same payload as the object export, as text', async () => {
        const text = await exportEverythingJSON();
        const parsed = JSON.parse(text);

        expect(parsed.formatVersion).toBe(1);
        expect(typeof parsed.exportedAt).toBe('string');
        expect(parsed.stores).toEqual({
            settings: { theme: 'dark' },
            xpHistory: { '2026-01-01': { mining: 100 }, '2026-01-02': { mining: 200 } },
            dungeonRuns: { run1: { boss: 'X' } },
        });
    });

    test('reads one store at a time, which is the whole point of it', async () => {
        const storage = (await import('../core/storage.js')).default;
        storage.getAllChecked.mockClear();

        await exportEverythingJSON();

        // One read per store, never a read of everything at once
        expect(storage.getAllChecked).toHaveBeenCalledTimes(3);
        expect(storage.getAllChecked.mock.calls.map(([name]) => name)).toEqual([
            'settings',
            'xpHistory',
            'dungeonRuns',
        ]);
    });

    test('both exports land the debounced writes before they read', async () => {
        // A plain storage.set inside its debounce is in no record's handoff, so only flushAll lands it
        let pending = { theme: 'light' };
        storageMock.flushAll.mockImplementation(async () => {
            db.get('settings').set('pendingKey', pending);
            pending = null;
        });

        const parsed = JSON.parse(await exportEverythingJSON());
        expect(parsed.stores.settings.pendingKey).toEqual({ theme: 'light' });
        expect(storageMock.flushAll).toHaveBeenCalledTimes(1);

        storageMock.flushAll.mockClear();
        const payload = await exportEverything();
        expect(storageMock.flushAll).toHaveBeenCalledTimes(1);
        expect(payload.stores.settings.theme).toBe('dark');
    });

    test('a flush that fails still produces the backup of what is stored', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        storageMock.flushAll.mockRejectedValue(new Error('wedged'));

        const parsed = JSON.parse(await exportEverythingJSON());
        const payload = await exportEverything();

        expect(parsed.stores.settings).toEqual({ theme: 'dark' });
        expect(payload.stores.settings).toEqual({ theme: 'dark' });
        error.mockRestore();
    });

    test('an empty database is still a valid, restorable payload', async () => {
        db = new Map();

        const parsed = JSON.parse(await exportEverythingJSON());

        expect(parsed.stores).toEqual({});
        await expect(importEverything(parsed)).resolves.toEqual({
            restored: {},
            expected: {},
            failed: [],
            complete: true,
            skipped: [],
            writtenKeys: {},
            latched: 0,
            latchedKeys: [],
        });
    });

    test('round-trips through the text form back into the database', async () => {
        const parsed = JSON.parse(await exportEverythingJSON());
        db = new Map([
            ['settings', new Map()],
            ['xpHistory', new Map()],
            ['dungeonRuns', new Map()],
        ]);

        const result = await importEverything(parsed);

        expect(result.restored).toEqual({ settings: 1, xpHistory: 2, dungeonRuns: 1 });
        expect(Object.fromEntries(db.get('xpHistory'))).toEqual({
            '2026-01-01': { mining: 100 },
            '2026-01-02': { mining: 200 },
        });
    });
});

describe('stripExcludedKeys', () => {
    test('drops the trial trace manifest and chunks from guildHistory', () => {
        const kept = stripExcludedKeys('guildHistory', {
            trialTraceManifest_603281: { chunks: [1, 2] },
            trialTraceChunk_0_603281: { data: 'x'.repeat(1000) },
            trialTraceChunk_1_603281: { data: 'y' },
            guildTrials_MilkMaxxing: { real: 'data' },
        });
        expect(kept).toEqual({ guildTrials_MilkMaxxing: { real: 'data' } });
    });

    test('leaves an unlisted store untouched, same reference back', () => {
        const entries = { run1: { boss: 'X' } };
        expect(stripExcludedKeys('dungeonRuns', entries)).toBe(entries);
    });

    test('does not mutate the input it filtered', () => {
        const entries = { trialTraceManifest_1: {}, keep: 1 };
        stripExcludedKeys('guildHistory', entries);
        expect(entries).toEqual({ trialTraceManifest_1: {}, keep: 1 });
    });

    test('keeps saved trial input captures on this browser but syncs the rest of combatExport', () => {
        const kept = stripExcludedKeys('combatExport', {
            guild_trial_inputs_603281: [{ format: 'toolasha-guild-trial-inputs', blob: 'x'.repeat(1000) }],
            profile_list: [{ characterID: 1 }],
        });
        expect(kept).toEqual({ profile_list: [{ characterID: 1 }] });
    });

    test("never carries another machine's sync bookkeeping, out or in", () => {
        // Which gist, how far this device got, its merge baseline and whether
        // the gist holds changes not applied here: true only where written
        const kept = stripExcludedKeys('settings', {
            toolasha_sync_lastSyncedSeq: 9,
            toolasha_sync_baseline: { x: 'h' },
            toolasha_sync_unapplied: { since: 'x' },
            script_settingsMap_abc: { a: 1 },
        });
        expect(kept).toEqual({ script_settingsMap_abc: { a: 1 } });
    });

    test('drops the labyrinth tick capture autosave but keeps the rest of the labyrinth store', () => {
        const kept = stripExcludedKeys('labyrinth', {
            labyrinthTickCaptureAutosave_char1: { ticks: new Array(8000).fill({}) },
            labyrinthFightRecorder_char1: { entries: [] },
        });
        expect(kept).toEqual({ labyrinthFightRecorder_char1: { entries: [] } });
    });

    test('drops the copy of the game tables but keeps the rest of its store', () => {
        const kept = stripExcludedKeys('actionProgress', {
            patchChanges: { tables: 'x'.repeat(1000) },
            603281: { actionId: 1, currentCount: 5 },
        });
        expect(kept).toEqual({ 603281: { actionId: 1, currentCount: 5 } });
    });
});

describe('trial trace exclusion end to end', () => {
    beforeEach(() => {
        seedDb();
        db.set(
            'guildHistory',
            new Map([
                ['trialTraceManifest_603281', { chunks: [0] }],
                ['trialTraceChunk_0_603281', { data: 'a'.repeat(500) }],
                ['guildTrials_MilkMaxxing', { real: 'data' }],
            ])
        );
    });

    test('exportEverythingJSON never carries the trace', async () => {
        const parsed = JSON.parse(await exportEverythingJSON());
        expect(Object.keys(parsed.stores.guildHistory)).toEqual(['guildTrials_MilkMaxxing']);
    });

    test('exportEverything (object form) never carries the trace either', async () => {
        const payload = await exportEverything();
        expect(Object.keys(payload.stores.guildHistory)).toEqual(['guildTrials_MilkMaxxing']);
    });

    test('an old backup that does carry a trace never plants it locally — import excludes it too', async () => {
        const payload = {
            formatVersion: 1,
            stores: {
                guildHistory: {
                    trialTraceManifest_603281: { chunks: [0] },
                    guildTrials_MilkMaxxing: { real: 'data' },
                },
            },
        };
        db.set('guildHistory', new Map());
        const result = await importEverything(payload);
        // Only the real record landed — the diagnostic trace, however it got
        // into the payload, is excluded on the way in exactly as it is on the
        // way out
        expect(result.restored.guildHistory).toBe(1);
        expect(db.get('guildHistory').get('trialTraceManifest_603281')).toBeUndefined();
        expect(db.get('guildHistory').get('guildTrials_MilkMaxxing')).toEqual({ real: 'data' });
    });

    test('expected count is the post-exclusion count, not the raw payload size', async () => {
        // A shortfall is judged against what should land, and an excluded key
        // was never going to — counting it against `want` would make a clean
        // restore look like a failure
        const payload = {
            formatVersion: 1,
            stores: {
                guildHistory: {
                    trialTraceManifest_603281: { chunks: [0] },
                    trialTraceChunk_0_603281: { data: 'x' },
                    guildTrials_MilkMaxxing: { real: 'data' },
                },
            },
        };
        db.set('guildHistory', new Map());
        const result = await importEverything(payload);
        expect(result.restored.guildHistory).toBe(1);
        expect(result.expected.guildHistory).toBe(1);
        expect(result.failed).toEqual([]);
    });
});

describe('importEverything store selection', () => {
    beforeEach(seedDb);

    test('restores only the stores named in options.storeNames', async () => {
        const payload = await exportEverything();
        db = new Map([
            ['settings', new Map()],
            ['xpHistory', new Map()],
            ['dungeonRuns', new Map()],
        ]);

        const result = await importEverything(payload, { storeNames: ['settings'] });

        expect(result.restored).toEqual({ settings: 1 });
        expect(Object.fromEntries(db.get('settings'))).toEqual({ theme: 'dark' });
        expect(db.get('xpHistory').size).toBe(0);
        expect(db.get('dungeonRuns').size).toBe(0);
    });

    test('ignores a requested store name absent from the payload', async () => {
        const payload = await exportEverything();
        db = new Map([
            ['settings', new Map()],
            ['xpHistory', new Map()],
            ['dungeonRuns', new Map()],
        ]);

        const result = await importEverything(payload, { storeNames: ['settings', 'doesNotExistInPayload'] });

        expect(result.restored).toEqual({ settings: 1 });
    });
});

describe('importEverything unknown-store skip', () => {
    beforeEach(seedDb);

    test('skips a store present in the payload but absent from the current database, with a warning', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const payload = await exportEverything();
        payload.stores.retiredStore = { someKey: 'someValue' };

        // Current database no longer defines "retiredStore"
        db = new Map([
            ['settings', new Map()],
            ['xpHistory', new Map()],
            ['dungeonRuns', new Map()],
        ]);

        const result = await importEverything(payload);

        expect(result.restored).toEqual({ settings: 1, xpHistory: 2, dungeonRuns: 1 });
        expect(result.restored.retiredStore).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('retiredStore'));

        warnSpy.mockRestore();
    });
});

describe('importEverything formatVersion rejection', () => {
    beforeEach(seedDb);

    test('throws when formatVersion is missing', async () => {
        await expect(importEverything({ stores: {} })).rejects.toThrow(/formatVersion/);
    });

    test('throws when formatVersion does not match the supported version', async () => {
        await expect(importEverything({ formatVersion: 3, stores: {} })).rejects.toThrow(/formatVersion/);
    });

    test('throws when payload is missing entirely', async () => {
        await expect(importEverything(undefined)).rejects.toThrow(/formatVersion/);
    });
});

describe('importEverything payload validation', () => {
    test.each([undefined, null, [], 'settings', 7, true].map((value) => [value]))(
        'rejects invalid stores: %j',
        async (stores) => {
            await expect(importEverything({ formatVersion: 1, stores })).rejects.toThrow(/stores/);

            expect(storageMock.beginRestore).not.toHaveBeenCalled();
            expect(storageMock.putAll).not.toHaveBeenCalled();
        }
    );

    test.each([null, [], 'damaged history', 7, true].map((value) => [value]))(
        'rejects malformed selected store %j before overwriting an earlier healthy store',
        async (entries) => {
            const payload = {
                formatVersion: 1,
                stores: { settings: { theme: 'light' }, xpHistory: entries },
            };

            await expect(importEverything(payload)).rejects.toThrow(/xpHistory/);

            expect(db.get('settings').get('theme')).toBe('dark');
            expect(storageMock.beginRestore).not.toHaveBeenCalled();
            expect(storageMock.putAll).not.toHaveBeenCalled();
        }
    );

    test('validates the requested stores while leaving unselected data untouched', async () => {
        const result = await importEverything(
            { formatVersion: 1, stores: { settings: { theme: 'light' }, xpHistory: null } },
            { storeNames: ['settings'] }
        );

        expect(result.complete).toBe(true);
        expect(db.get('settings').get('theme')).toBe('light');
        expect(db.get('xpHistory').size).toBe(2);
    });
});

describe('importEverything reports what did not land', () => {
    // The file-wide beforeEach already reinstalls every storage default and
    // clears the call records, which is exactly what these tests need.

    test('a store whose transaction wrote nothing is reported, not counted as restored', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const storage = (await import('../core/storage.js')).default;
        const payload = await exportEverything();

        // What an aborted transaction looks like from here: nothing written,
        // and no error thrown
        storage.putAll.mockImplementationOnce(() => Promise.resolve(0));

        const result = await importEverything(payload);

        expect(result.complete).toBe(false);
        expect(result.failed).toEqual([{ store: 'settings', expected: 1, written: 0 }]);
        expect(result.restored.settings).toBe(0);
        expect(result.expected.settings).toBe(1);
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('settings'));

        errorSpy.mockRestore();
    });

    test('a partial write is a shortfall too, however many keys landed', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const storage = (await import('../core/storage.js')).default;
        const payload = await exportEverything();

        storage.putAll.mockImplementation((storeName, entries) =>
            Promise.resolve(storeName === 'xpHistory' ? 1 : Object.keys(entries).length)
        );

        const result = await importEverything(payload);

        expect(result.complete).toBe(false);
        expect(result.failed).toEqual([{ store: 'xpHistory', expected: 2, written: 1 }]);

        vi.restoreAllMocks();
    });

    test('flushes pending writes before the restore and latches the stores it wrote', async () => {
        seedDb();
        const storage = (await import('../core/storage.js')).default;
        const payload = await exportEverything();

        const result = await importEverything(payload);

        expect(result.complete).toBe(true);
        expect(storage.beginRestore).toHaveBeenCalled();
        // Every store took its keys, so every store is latched against
        // pre-restore writes landing on top of it
        const latched = storage.finishRestore.mock.calls[0][0];
        expect(latched).toBeInstanceOf(Map);
        expect(Array.from(latched.keys())).toEqual(['settings', 'xpHistory', 'dungeonRuns']);
        // The latch names the keys the restore wrote, not the whole store
        for (const [storeName, keys] of latched) {
            expect(Array.from(keys).sort()).toEqual(Object.keys(payload.stores[storeName]).sort());
        }
    });

    test('latches a restored record together with its tombstones companion key', async () => {
        const storage = (await import('../core/storage.js')).default;
        const payload = await exportEverything();
        payload.stores.settings = { enhancementTracker_sessions_abc: { sessions: [] } };

        await importEverything(payload);

        const keys = storage.finishRestore.mock.calls[0][0].get('settings');
        expect(keys.has('enhancementTracker_sessions_abc')).toBe(true);
        expect(keys.has('enhancementTracker_sessionTombstones_abc')).toBe(true);
    });

    describe('the market listing archive and its deletions', () => {
        const CHUNK = 'marketListingArchiveRec_abc_2026-03';
        const TOMBS = 'marketListingArchiveRecTomb_abc';
        const stone = { at: 1000, fp: 'f', bulk: false };
        const row = (id) => ({ id, timestamp: Date.UTC(2026, 2, 5), itemHrid: '/items/a', status: 'filled' });

        /** A storage with a read, which the default stand-in lacks */
        const withTryGet = () => {
            storageMock.tryGet = vi.fn(async (key, storeName) => {
                const map = db.get(storeName);
                return map?.has(key) ? { found: true, value: map.get(key) } : { found: false, value: null };
            });
        };

        test("a restored chunk takes this device tombstones for its rows out of the character's map", async () => {
            withTryGet();
            db.set('marketListings', new Map([[TOMBS, { 11: stone, 12: stone }]]));
            const payload = await exportEverything();
            payload.stores.marketListings = { [CHUNK]: [row(11), row(13)] };

            const result = await importEverything(payload);

            // 11 is back in the restored chunk and so is not hidden; 12 is not in it and stays deleted
            expect(db.get('marketListings').get(TOMBS)).toEqual({ 12: stone });
            expect(result.writtenKeys.marketListings).toContain(TOMBS);
            delete storageMock.tryGet;
        });

        test('a backup that carries its own map keeps the deletions of rows it does not restore', async () => {
            withTryGet();
            db.set('marketListings', new Map());
            const payload = await exportEverything();
            payload.stores.marketListings = { [CHUNK]: [row(11)], [TOMBS]: { 11: stone, 99: stone } };

            await importEverything(payload);

            expect(db.get('marketListings').get(TOMBS)).toEqual({ 99: stone });
            delete storageMock.tryGet;
        });

        test('a chunk with no map anywhere writes no map', async () => {
            withTryGet();
            db.set('marketListings', new Map());
            const payload = await exportEverything();
            payload.stores.marketListings = { [CHUNK]: [row(11)] };

            await importEverything(payload);

            expect(db.get('marketListings').has(TOMBS)).toBe(false);
            delete storageMock.tryGet;
        });

        test("latches the character's deletions map with a restored chunk", async () => {
            withTryGet();
            const storage = (await import('../core/storage.js')).default;
            db.set('marketListings', new Map([[TOMBS, { 12: stone }]]));
            const payload = await exportEverything();
            payload.stores.marketListings = { [CHUNK]: [row(11)] };

            await importEverything(payload);

            const keys = storage.finishRestore.mock.calls[0][0].get('marketListings');
            expect(keys.has(CHUNK)).toBe(true);
            expect(keys.has(TOMBS)).toBe(true);
            delete storageMock.tryGet;
        });

        test('a tombstone map that cannot be read is left as it is, not overwritten with an empty one', async () => {
            storageMock.tryGet = vi.fn(async () => null);
            db.set('marketListings', new Map([[TOMBS, { 12: stone }]]));
            const payload = await exportEverything();
            payload.stores.marketListings = { [CHUNK]: [row(11)] };

            await importEverything(payload);

            // The restore wrote the chunk and nothing under the tombstone key
            expect(db.get('marketListings').get(TOMBS)).toEqual({ 12: stone });
            expect(db.get('marketListings').has(CHUNK)).toBe(true);
            delete storageMock.tryGet;
        });

        test('restoring archived months leaves this device permanent deletion record standing', async () => {
            withTryGet();
            const GONE = 'marketListingArchiveGone_abc';
            const record = { clearedAt: 5000, removed: { 77: 6000 } };
            db.set('marketListings', new Map([[GONE, record]]));
            const payload = await exportEverything();
            // A backup older than the clear: it carries the months and no record
            payload.stores.marketListings = { [CHUNK]: [row(11)] };

            await importEverything(payload);

            // The restore is a rollback of what the backup carries; the record is not part of it, so the rows
            // the clear hid stay hidden until they are imported again
            expect(db.get('marketListings').get(GONE)).toEqual(record);
            expect(db.get('marketListings').has(CHUNK)).toBe(true);
            delete storageMock.tryGet;
        });

        test('a backup that carries the record restores it with the months', async () => {
            withTryGet();
            const GONE = 'marketListingArchiveGone_abc';
            db.set('marketListings', new Map([[GONE, { clearedAt: 9000, removed: {} }]]));
            const payload = await exportEverything();
            payload.stores.marketListings = { [CHUNK]: [row(11)], [GONE]: { clearedAt: 100, removed: {} } };

            await importEverything(payload);

            expect(db.get('marketListings').get(GONE)).toEqual({ clearedAt: 100, removed: {} });
            delete storageMock.tryGet;
        });

        test('chunks and their map go out and come back unchanged', async () => {
            db.set(
                'marketListings',
                new Map([
                    [CHUNK, [row(11), row(12)]],
                    [TOMBS, { 99: stone }],
                ])
            );
            const payload = await exportEverything();
            db.set('marketListings', new Map());

            await importEverything(payload);

            expect(Object.fromEntries(db.get('marketListings'))).toEqual({
                [CHUNK]: [row(11), row(12)],
                [TOMBS]: { 99: stone },
            });
        });
    });

    test('a live-safe record is written but not latched, and a restore of only those latches nothing', async () => {
        const { registerSyncMerge } = await import('./sync-merge-registry.js');
        const unregister = registerSyncMerge({
            store: 'liveStore',
            base: 'liveRec',
            merge: (a) => a,
            label: 'Live rec',
            liveSafe: true,
        });
        try {
            const storage = (await import('../core/storage.js')).default;
            const payload = await exportEverything();
            payload.stores = { liveStore: { liveRec_1: [1] } };
            db.set('liveStore', new Map());

            const result = await importEverything(payload, { liveSafeMerge: true });

            expect(db.get('liveStore').get('liveRec_1')).toEqual([1]);
            expect(result.latched).toBe(0);
            expect(storage.finishRestore).not.toHaveBeenCalled();

            payload.stores = { liveStore: { liveRec_1: [1], other: 2 } };
            const mixed = await importEverything(payload, { liveSafeMerge: true });
            expect(mixed.latched).toBe(1);
            expect(mixed.latchedKeys).toEqual([{ store: 'liveStore', key: 'other' }]);
            const keys = storage.finishRestore.mock.calls[0][0].get('liveStore');
            expect(Array.from(keys)).toEqual(['other']);
        } finally {
            unregister();
        }
    });

    test('a key this page holds nothing of is unlatched on a pull only, and latched if a switch loads it mid-write', async () => {
        const { registerSyncMerge } = await import('./sync-merge-registry.js');
        const storage = (await import('../core/storage.js')).default;
        let onScreen = 'c1';
        const unregister = registerSyncMerge({
            store: 'perChar',
            prefix: 'dayRec_',
            merge: (a) => a,
            label: 'Per character',
            livePullSafe: (key) => !key.startsWith(`dayRec_${onScreen}_`),
        });
        const keysOf = (result) => (result.latchedKeys || []).map((entry) => entry.key).sort();
        const putAll = storage.putAll.getMockImplementation();
        try {
            const payload = await exportEverything();
            payload.stores = { perChar: { dayRec_c1_1: [1], dayRec_c2_1: [2] } };
            db.set('perChar', new Map());

            expect(keysOf(await importEverything(payload, { liveSafeMerge: true }))).toEqual(['dayRec_c1_1']);
            expect(keysOf(await importEverything(payload))).toEqual(['dayRec_c1_1', 'dayRec_c2_1']);

            storage.putAll.mockImplementationOnce(async (...args) => {
                onScreen = 'c2';
                return putAll(...args);
            });
            expect(keysOf(await importEverything(payload, { liveSafeMerge: true }))).toEqual([
                'dayRec_c1_1',
                'dayRec_c2_1',
            ]);
        } finally {
            unregister();
        }
    });

    test('a pull leaves the settings maps and their stamps unlatched; a restore and other keys still latch', async () => {
        const storage = (await import('../core/storage.js')).default;
        const payload = await exportEverything();
        const maps = {
            script_settingsMap_1: { a: { isTrue: true } },
            script_settingsMap_shared: { b: { value: 2 } },
            settings_changedAt_script_settingsMap_1: { a: { at: 5 } },
        };
        payload.stores = { settings: { ...maps, noticeLog_1: [1] } };
        db.set('settings', new Map());

        const pulled = await importEverything(payload, { liveSafeMerge: true });

        expect(pulled.latchedKeys).toEqual([{ store: 'settings', key: 'noticeLog_1' }]);
        expect(db.get('settings').get('script_settingsMap_1')).toEqual(maps.script_settingsMap_1);

        storage.finishRestore.mockClear();
        const restored = await importEverything(payload);
        expect(restored.latchedKeys.map((entry) => entry.key).sort()).toEqual(
            ['noticeLog_1', ...Object.keys(maps)].sort()
        );
    });

    test("a pull's folds reach the store's write, so they are redone against what is stored then", async () => {
        const storage = (await import('../core/storage.js')).default;
        const payload = await exportEverything();
        payload.stores = { dungeonRuns: { run1: { boss: 'Y' }, run2: { boss: 'Z' } }, settings: { theme: 'light' } };
        const fold = (stored, value) => value;

        await importEverything(payload, { liveSafeMerge: true, folds: { dungeonRuns: { run1: fold } } });

        const calls = storage.putAll.mock.calls;
        const runs = calls.find(([storeName]) => storeName === 'dungeonRuns');
        expect(runs[2]).toEqual({ bypassRestoreLatch: true, folds: { run1: fold } });
        // A store with no folds is written as before
        const settings = calls.find(([storeName]) => storeName === 'settings');
        expect(settings[2]).toEqual({ bypassRestoreLatch: true });
    });

    test('a backup restore latches a live-safe record too, so the rollback is not folded back', async () => {
        const { registerSyncMerge } = await import('./sync-merge-registry.js');
        const unregister = registerSyncMerge({
            store: 'liveStore',
            base: 'liveRec',
            merge: (a) => a,
            label: 'Live rec',
            liveSafe: true,
        });
        try {
            const storage = (await import('../core/storage.js')).default;
            const payload = await exportEverything();
            payload.stores = { liveStore: { liveRec_1: [1] } };
            db.set('liveStore', new Map());

            const result = await importEverything(payload);

            expect(result.latched).toBe(1);
            expect(Array.from(storage.finishRestore.mock.calls[0][0].get('liveStore'))).toEqual(['liveRec_1']);
        } finally {
            unregister();
        }
    });

    test('the tab config and the trial ability session: a pull leaves them open, a backup restore latches them', async () => {
        // The real registrations, not a stand-in: both owners fold every write over what is stored
        await import('../features/inventory/custom-tabs/custom-tabs-data.js');
        await import('../features/guild/guild-trial-abilities.js');
        const storage = (await import('../core/storage.js')).default;
        const payload = await exportEverything();
        payload.stores = {
            settings: { '42_inventoryTabs_config': { version: 1, tabs: [], selectedTabId: null } },
            guildHistory: { guildTrialAbilities_Cats: { startedAt: 1, players: {} } },
        };
        db.set('settings', new Map());
        db.set('guildHistory', new Map());

        const pulled = await importEverything(payload, { liveSafeMerge: true });
        expect(pulled.latched).toBe(0);
        expect(storage.finishRestore).not.toHaveBeenCalled();

        const restored = await importEverything(payload);
        expect(restored.latched).toBe(2);
        const latched = storage.finishRestore.mock.calls[0][0];
        expect(Array.from(latched.get('settings'))).toEqual(['42_inventoryTabs_config']);
        expect(Array.from(latched.get('guildHistory'))).toEqual(['guildTrialAbilities_Cats']);
    });

    test('reports every key it wrote, including a tombstone companion the reconciliation added', async () => {
        const payload = await exportEverything();
        payload.stores.settings = { enhancementTracker_sessions_abc: { sessions: [] } };

        const result = await importEverything(payload);

        expect(result.writtenKeys.settings).toContain('enhancementTracker_sessions_abc');
        expect(result.writtenKeys.settings).toContain('enhancementTracker_sessionTombstones_abc');
    });

    test('latches a listing log and its graves together, whichever one the restore wrote', async () => {
        const storage = (await import('../core/storage.js')).default;
        db.set('marketListings', new Map());
        const payload = await exportEverything();
        payload.stores.marketListings = {
            marketListingGraves_abc: { removed: { 1: 1 }, clearedThrough: 1 },
            marketListingTimestamps_def: [],
        };

        await importEverything(payload);

        const keys = storage.finishRestore.mock.calls[0][0].get('marketListings');
        expect(keys.has('marketListingTimestamps_abc')).toBe(true);
        expect(keys.has('marketListingGraves_def')).toBe(true);
        // A pair is one character's: nothing else in the store is latched
        expect(keys.size).toBe(4);
    });

    test('a store that wrote nothing is not latched — nothing was restored to protect', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const storage = (await import('../core/storage.js')).default;
        const payload = await exportEverything();

        storage.putAll.mockImplementation((storeName, entries) =>
            Promise.resolve(storeName === 'settings' ? 0 : Object.keys(entries).length)
        );

        await importEverything(payload);

        expect(Array.from(storage.finishRestore.mock.calls[0][0].keys())).toEqual(['xpHistory', 'dungeonRuns']);

        vi.restoreAllMocks();
    });

    test('the debounce hold is released after the latch goes up, in order', async () => {
        seedDb();
        const storage = (await import('../core/storage.js')).default;
        const order = [];
        storage.finishRestore.mockImplementation(() => order.push('finishRestore'));
        storage.endRestore.mockImplementation(() => {
            order.push('endRestore');
            return Promise.resolve();
        });
        const payload = await exportEverything();

        await importEverything(payload);

        // endRestore flushes what the hold kept queued, so the latch must
        // already be up when it runs — the other order writes pre-restore
        // values into restored stores
        expect(order).toEqual(['finishRestore', 'endRestore']);
    });

    test('the debounce hold is released even when a store write throws', async () => {
        seedDb();
        const storage = (await import('../core/storage.js')).default;
        const payload = await exportEverything();

        storage.putAll.mockImplementation(() => Promise.reject(new Error('disk full')));

        await expect(importEverything(payload)).rejects.toThrow('disk full');
        // Leaving the hold up would queue every debounced write in the script
        // until the unload flush
        expect(storage.endRestore).toHaveBeenCalled();
    });

    test('protects stores already restored when a later store throws before releasing held writes', async () => {
        const payload = await exportEverything();
        payload.stores.settings.theme = 'restored';
        const writeStore = storageDefaults().putAll;
        let protectedStores = new Set();
        storageMock.putAll.mockImplementation((storeName, entries) => {
            if (storeName === 'xpHistory') throw new Error('restore interrupted');
            return writeStore(storeName, entries);
        });
        storageMock.finishRestore.mockImplementation((stores) => {
            protectedStores = new Set(stores instanceof Map ? stores.keys() : stores);
        });
        storageMock.endRestore.mockImplementation(async () => {
            // A recorder queued its pre-restore state while another store was
            // writing. Releasing the hold flushes it unless the completed store
            // was latched, even though the whole restore did not finish.
            if (!protectedStores.has('settings')) await writeStore('settings', { theme: 'stale' });
        });

        await expect(importEverything(payload)).rejects.toThrow('restore interrupted');

        expect(db.get('settings').get('theme')).toBe('restored');
        expect(Array.from(storageMock.finishRestore.mock.calls[0][0].keys())).toEqual(['settings']);
        expect(storageMock.endRestore).toHaveBeenCalledOnce();
    });

    test('releases the hold when the initial pending-write flush throws', async () => {
        storageMock.beginRestore.mockRejectedValueOnce(new Error('flush interrupted'));

        await expect(importEverything(await exportEverything())).rejects.toThrow('flush interrupted');

        expect(storageMock.putAll).not.toHaveBeenCalled();
        expect(storageMock.finishRestore).not.toHaveBeenCalled();
        expect(storageMock.endRestore).toHaveBeenCalledOnce();
    });
});

describe('a restore re-reads the tombstones it writes (#1248)', () => {
    const RECORD = 'enhancementTracker_sessions_abc';
    const GRAVES = 'enhancementTracker_sessionTombstones_abc';

    /**
     * A `putAll` that redoes each fold in its write, as the real one does, after `between` has run: another tab's
     * commit landing between the restore's read and its write.
     * @param {(settings: Map<string, *>) => void} between - Writes into the settings store before the folds run
     */
    function writeWithFolds(between) {
        storageMock.putAll.mockImplementation((storeName, entries, options = {}) => {
            const store = db.get(storeName) || new Map();
            db.set(storeName, store);
            if (storeName === 'settings') between(store);
            for (const [key, value] of Object.entries(entries)) {
                const fold = options.folds?.[key];
                const next = fold ? fold(store.get(key), value) : value;
                store.set(key, next);
                if (options.writeReport) options.writeReport.values[key] = next;
            }
            return Promise.resolve(Object.keys(entries).length);
        });
    }

    /** A pull's import: a record and its tombstones from the gist, this device's read handed in */
    function pull(settings, base) {
        return importEverything(
            { formatVersion: 1, stores: { settings } },
            { liveSafeMerge: true, strictFolds: true, tombstoneBase: { settings: { [GRAVES]: base } } }
        );
    }

    test('a tombstone another tab commits mid-pull survives the write', async () => {
        db.set('settings', new Map([[GRAVES, { old: 100 }]]));
        writeWithFolds((store) => store.set(GRAVES, { ...store.get(GRAVES), b: 200 }));

        await pull({ [RECORD]: { s1: { id: 's1' } }, [GRAVES]: { old: 100 } }, { old: 100 });

        expect(db.get('settings').get(GRAVES)).toEqual({ old: 100, b: 200 });
    });

    test('tombstones written without their record: one another tab adds mid-pull survives', async () => {
        db.set('settings', new Map([[GRAVES, { old: 100 }]]));
        writeWithFolds((store) => store.set(GRAVES, { ...store.get(GRAVES), b: 200 }));

        // No sessions record in the write, so nothing is cleared
        await pull({ [GRAVES]: { old: 100, g: 50 } }, { old: 100 });

        expect(db.get('settings').get(GRAVES)).toEqual({ old: 100, g: 50, b: 200 });
    });

    test('the pull reports its own copy as written, so the kept tombstone reads as this device moving', async () => {
        db.set('settings', new Map([[GRAVES, { old: 100 }]]));
        writeWithFolds((store) => store.set(GRAVES, { ...store.get(GRAVES), b: 200 }));

        const result = await pull({ [RECORD]: { s1: { id: 's1' } }, [GRAVES]: { old: 100 } }, { old: 100 });

        expect(result.writtenValues.settings[GRAVES]).toEqual({ old: 100 });
        // A key no fold changed reports what it wrote
        expect(result.writtenValues.settings[RECORD]).toEqual({ s1: { id: 's1' } });
    });

    test("the restore's clearing is not undone by the write-time fold", async () => {
        // This device hides s1; the gist's sessions hold it and carry no tombstones
        db.set('settings', new Map([[GRAVES, { s1: 50, old: 100 }]]));
        storageMock.tryGet = vi.fn(async (key) => ({ found: true, value: db.get('settings').get(key) }));
        try {
            writeWithFolds((store) => store.set(GRAVES, { ...store.get(GRAVES), b: 200 }));

            await pull({ [RECORD]: { s1: { id: 's1' } } }, { s1: 50, old: 100 });

            expect(db.get('settings').get(GRAVES)).toEqual({ old: 100, b: 200 });
        } finally {
            delete storageMock.tryGet;
        }
    });

    test('a removal of a restored id made during the pull is cleared too (the mild side)', async () => {
        db.set('settings', new Map([[GRAVES, { old: 100 }]]));
        writeWithFolds((store) => store.set(GRAVES, { ...store.get(GRAVES), s1: 300 }));

        await pull({ [RECORD]: { s1: { id: 's1' } }, [GRAVES]: { old: 100 } }, { old: 100 });

        expect(db.get('settings').get(GRAVES)).toEqual({ old: 100 });
    });

    test('a tombstone another tab cleared mid-pull stays cleared, unless the download removes it later', async () => {
        db.set('settings', new Map([[GRAVES, { x: 10, y: 10, old: 100 }]]));
        writeWithFolds((store) => store.set(GRAVES, { old: 100 }));

        await pull(
            { [RECORD]: { s1: { id: 's1' } }, [GRAVES]: { x: 10, y: 20, old: 100 } },
            { x: 10, y: 10, old: 100 }
        );

        // x: the same removal another tab took off. y: the gist's is a later removal than the one taken off
        expect(db.get('settings').get(GRAVES)).toEqual({ y: 20, old: 100 });
    });

    test('a tombstone re-stamped since the read is kept at its later stamp', async () => {
        db.set('settings', new Map([[GRAVES, { x: 10 }]]));
        writeWithFolds((store) => store.set(GRAVES, { x: 40 }));

        await pull({ [RECORD]: {}, [GRAVES]: { x: 10 } }, { x: 10 });

        expect(db.get('settings').get(GRAVES)).toEqual({ x: 40 });
    });

    test('tombstones the pull read as absent: everything stored by the write is new', async () => {
        db.set('settings', new Map());
        writeWithFolds((store) => store.set(GRAVES, { b: 200 }));

        await pull({ [RECORD]: { s1: { id: 's1' } }, [GRAVES]: { g: 1 } }, null);

        expect(db.get('settings').get(GRAVES)).toEqual({ g: 1, b: 200 });
    });

    test('no readable base: nothing is kept from the write-time read, and the clearing still applies', async () => {
        db.set('settings', new Map([[GRAVES, { s1: 50 }]]));
        storageMock.tryGet = vi.fn(async () => null);
        try {
            writeWithFolds((store) => store.set(GRAVES, { s1: 50, b: 200 }));

            await importEverything(
                { formatVersion: 1, stores: { settings: { [RECORD]: { s1: { id: 's1' } }, [GRAVES]: { s1: 50 } } } },
                { liveSafeMerge: true, strictFolds: true }
            );

            expect(db.get('settings').get(GRAVES)).toEqual({});
        } finally {
            delete storageMock.tryGet;
        }
    });

    test('a backup restore with no base given reads one when it starts', async () => {
        db.set('settings', new Map([[GRAVES, { old: 100 }]]));
        storageMock.tryGet = vi.fn(async (key, storeName) => {
            const store = db.get(storeName);
            return store?.has(key) ? { found: true, value: store.get(key) } : { found: false, value: null };
        });
        try {
            writeWithFolds((store) => store.set(GRAVES, { ...store.get(GRAVES), b: 200 }));

            await importEverything({ formatVersion: 1, stores: { settings: { [RECORD]: { s1: { id: 's1' } } } } });

            const { 'restored:s1': restoredAt, ...graves } = db.get('settings').get(GRAVES);
            expect(graves).toEqual({ old: 100, b: 200 });
            // Says to every other device that s1 was put back, whatever deletion of it they hold
            expect(Math.abs(restoredAt - Date.now())).toBeLessThan(60_000);
        } finally {
            delete storageMock.tryGet;
        }
    });

    test('shapes it cannot read never throw: the restore writes its own copy', async () => {
        db.set('settings', new Map([[GRAVES, 'damaged']]));
        writeWithFolds((store) => store.set(GRAVES, 7));

        // A record that is not a map holds no ids to clear; a stored value that is not a map adds nothing
        const result = await pull({ [RECORD]: [1, 2], [GRAVES]: { g: 1 } }, 'damaged');

        expect(db.get('settings').get(GRAVES)).toEqual({ g: 1 });
        expect(result.foldFailed).toEqual([]);
    });

    test("a caller's fold for the key runs first, and the clearing after it", async () => {
        db.set('settings', new Map([[GRAVES, {}]]));
        writeWithFolds(() => {});
        const callerFold = vi.fn(() => ({ s1: 5, c: 6 }));

        await importEverything(
            { formatVersion: 1, stores: { settings: { [RECORD]: { s1: {} }, [GRAVES]: {} } } },
            {
                liveSafeMerge: true,
                folds: { settings: { [GRAVES]: callerFold } },
                tombstoneBase: { settings: { [GRAVES]: {} } },
            }
        );

        expect(callerFold).toHaveBeenCalledOnce();
        expect(db.get('settings').get(GRAVES)).toEqual({ c: 6 });
    });

    test('a store with no tombstone pair gets no fold', async () => {
        writeWithFolds(() => {});

        await importEverything({ formatVersion: 1, stores: { settings: { theme: 'light' } } });

        expect(storageMock.putAll.mock.calls[0][2]).toEqual({ bypassRestoreLatch: true });
    });
});

describe('latchKeysFor', () => {
    test('a replaced record latches with its tombstone companion, and a live-safe record latches nothing', async () => {
        expect(Array.from(latchKeysFor('settings', 'enhancementTracker_sessions'))).toEqual([
            'enhancementTracker_sessions',
            'enhancementTracker_sessionTombstones',
        ]);
        expect(Array.from(latchKeysFor('settings', 'script_settingsMap_1'))).toEqual(['script_settingsMap_1']);

        const { registerSyncMerge } = await import('./sync-merge-registry.js');
        const unregister = registerSyncMerge({
            store: 'liveStore',
            base: 'liveRec',
            merge: (a) => a,
            label: 'Live rec',
            liveSafe: true,
        });
        try {
            expect(latchKeysFor('liveStore', 'liveRec_1').size).toBe(0);
        } finally {
            unregister();
        }
    });
});

describe('tombstoneCompanionKey', () => {
    test('pairs a record with its tombstones and back, per character', () => {
        expect(tombstoneCompanionKey('settings', 'enhancementTracker_sessions')).toBe(
            'enhancementTracker_sessionTombstones'
        );
        expect(tombstoneCompanionKey('settings', 'enhancementTracker_sessions_abc')).toBe(
            'enhancementTracker_sessionTombstones_abc'
        );
        expect(tombstoneCompanionKey('settings', 'enhancementTracker_sessionTombstones_abc')).toBe(
            'enhancementTracker_sessions_abc'
        );
    });

    test('anything else has no companion', () => {
        expect(
            tombstoneCompanionKey('settings', 'enhancementTracker_sessionTombstones_abc', { recordOnly: true })
        ).toBeNull();
        expect(tombstoneCompanionKey('settings', 'enhancementTracker_sessions_abc', { recordOnly: true })).toBe(
            'enhancementTracker_sessionTombstones_abc'
        );
        expect(tombstoneCompanionKey('settings', 'panelSizeMemory')).toBeNull();
        expect(tombstoneCompanionKey('dungeonRuns', 'enhancementTracker_sessions')).toBeNull();
    });
});

describe('importEverything - what it could not place', () => {
    beforeEach(() => {
        seedDb();
        Object.entries(storageDefaults()).forEach(([name, impl]) => storageMock[name].mockImplementation(impl));
    });

    test('a store this database lacks is named with its entry count, and the rest still lands', async () => {
        const result = await importEverything({
            formatVersion: 1,
            stores: { settings: { theme: 'light' }, newerStore: { a: 1, b: 2 }, newerEmpty: {} },
        });

        expect(result.skipped).toEqual([{ store: 'newerStore', entries: 2 }]);
        expect(result.restored).toEqual({ settings: 1 });
        expect(db.has('newerStore')).toBe(false);
    });

    test('a restore with no database connection fails instead of reading as finished', async () => {
        storageMock.listStores.mockImplementation(() => Promise.resolve([]));
        storageMock.db = null;
        try {
            await expect(importEverything({ formatVersion: 1, stores: { settings: { a: 1 } } })).rejects.toThrow(
                'not connected'
            );
        } finally {
            delete storageMock.db;
        }
    });
});

describe('a record damaged on disk is left out of a backup and named', () => {
    /** store -> damaged keys of the device the test is on */
    let damaged;
    const DAMAGE = 'NotReadableError: The requested file could not be read';

    beforeEach(() => {
        damaged = { xpHistory: ['2026-01-01'] };
        storageMock.getAllChecked.mockImplementation((name) =>
            Promise.resolve(
                damaged[name]?.length
                    ? { ok: false, error: DAMAGE }
                    : { ok: true, rows: Object.fromEntries(db.get(name) || new Map()) }
            )
        );
        storageMock.readStoreKeyByKey = vi.fn((name) =>
            Promise.resolve({
                ok: true,
                rows: Object.fromEntries([...db.get(name)].filter(([key]) => !damaged[name].includes(key))),
                damaged: damaged[name],
            })
        );
        storageMock.tryGet = vi.fn((key, name) =>
            Promise.resolve(
                damaged[name]?.includes(key)
                    ? null
                    : { found: db.get(name)?.has(key) === true, value: db.get(name)?.get(key) }
            )
        );
    });

    afterEach(() => {
        delete storageMock.readStoreKeyByKey;
        delete storageMock.tryGet;
    });

    test('the file finishes with everything else, and says which store and how many', async () => {
        const leftOut = [];
        const parsed = JSON.parse(await exportEverythingJSON({ leftOut }));
        const want = [{ store: 'xpHistory', records: 1, keys: ['2026-01-01'] }];

        expect(parsed.stores).toEqual({
            settings: { theme: 'dark' },
            xpHistory: { '2026-01-02': { mining: 200 } },
            dungeonRuns: { run1: { boss: 'X' } },
        });
        expect(parsed.leftOut).toEqual(want);
        expect(leftOut).toEqual(want);
        expect((await exportEverything()).leftOut).toEqual(want);
        // Builds that do not know `leftOut` accept only 1, so they refuse it
        expect(parsed.formatVersion).toBe(2);
        expect((await exportEverything()).formatVersion).toBe(2);
        damaged = {};
        expect((await importEverything(parsed)).complete).toBe(true);
        expect(leftOutText(leftOut)).toBe('xpHistory (1 record)');
    });

    test('a whole backup says nothing of the sort', async () => {
        damaged = {};
        expect(JSON.parse(await exportEverythingJSON())).not.toHaveProperty('leftOut');
        expect(await exportEverything()).not.toHaveProperty('leftOut');
        expect(JSON.parse(await exportEverythingJSON()).formatVersion).toBe(1);
        expect((await exportEverything()).formatVersion).toBe(1);
        expect(leftOutText(undefined)).toBe('');
    });

    test('a damaged record no backup carries is not reported missing', async () => {
        damaged = { settings: ['toolasha_local_chatHistory'] };
        expect(JSON.parse(await exportEverythingJSON())).not.toHaveProperty('leftOut');
    });

    test('any failure but a damaged record still fails the backup', async () => {
        storageMock.readStoreKeyByKey.mockImplementation(() => Promise.resolve({ ok: false, error: 'read timed out' }));
        await expect(exportEverythingJSON()).rejects.toThrow(/xpHistory.*read timed out/);

        storageMock.getAllChecked.mockImplementation(() => Promise.resolve({ ok: false, error: 'AbortError' }));
        storageMock.readStoreKeyByKey.mockClear();
        await expect(exportEverythingJSON()).rejects.toThrow(/AbortError/);
        expect(storageMock.readStoreKeyByKey).not.toHaveBeenCalled();
    });

    test('restoring it leaves the record as this device holds it', async () => {
        const payload = JSON.parse(await exportEverythingJSON());
        damaged = {};
        db.get('xpHistory').set('2026-01-01', { mining: 999 });
        db.get('xpHistory').delete('2026-01-02');

        const result = await importEverything(payload);

        expect(result.complete).toBe(true);
        expect(Object.fromEntries(db.get('xpHistory'))).toEqual({
            '2026-01-01': { mining: 999 },
            '2026-01-02': { mining: 200 },
        });
    });

    test('a deletions record that was left out is not written anew beside the record it belongs to', async () => {
        const stones = 'enhancementTracker_sessionTombstones';
        db.set('settings', new Map([['enhancementTracker_sessions', { s1: { id: 's1' } }], [stones, { s2: 5 }]])); // prettier-ignore
        damaged = { settings: [stones] };
        const payload = JSON.parse(await exportEverythingJSON());

        // The same device, the record still unreadable; then one where it reads
        await importEverything(payload);
        expect(db.get('settings').get(stones)).toEqual({ s2: 5 });
        damaged = {};
        // Its own deletion of a restored session is marked undone, or the session stays hidden; the rest stands
        db.get('settings').set(stones, { s1: 7, s2: 5 });
        await importEverything(payload);
        expect(db.get('settings').get(stones)).toEqual({ 'restored:s1': expect.any(Number), s2: 5 });
    });

    test('a chunked history whose deletions were left out gets marks over the ones made here since', async () => {
        const { createChunkedHistory } = await import('./chunked-history.js');
        const history = createChunkedHistory({
            storeName: 'networthHistory',
            prefix: 'leftOutRec',
            legacyKey: (charId) => `leftOut_${charId}`,
            groupOf: (row) => row.day,
            compare: (one, two) => one.t - two.t,
            identityOf: (row) => row.id,
        });
        const chunk = 'leftOutRec_c1_2026-08';
        const tombs = history.tombKey('c1');
        const rows = [{ id: 'a', day: '2026-08', t: 1 }];
        const gone = history._stoneFor(rows[0], Date.now() - 1000, false);
        damaged = {};
        db = new Map([['networthHistory', new Map([[tombs, { a: gone, z: { ...gone, fp: 'y' } }]])]]);

        await importEverything({
            formatVersion: 1,
            stores: { networthHistory: { [chunk]: rows } },
            leftOut: [{ store: 'networthHistory', records: 1, keys: [tombs] }],
        });

        const after = db.get('networthHistory').get(tombs);
        expect(after.a).toMatchObject({ restored: true });
        expect(after.z).toEqual({ ...gone, fp: 'y' });
    });

    test.each([
        ['settings', 'enhancementTracker_sessions', ['enhancementTracker_sessionTombstones']],
        ['settings', 'script_settingsMap_c1', ['settings_changedAt_script_settingsMap_c1']],
        [
            'settings',
            'script_settingsMap_c1',
            [
                'settings_key_migrations_applied_script_settingsMap_c1',
                'settings_key_migrations_v2_script_settingsMap_c1',
                'settings_default_rewrites_v1_script_settingsMap_c1',
            ],
        ],
        ['marketListings', 'marketListingTimestamps_c1', ['marketListingGraves_c1']],
        [
            'marketListings',
            'marketListingArchiveRec_c1_2026-08',
            ['marketListingArchiveRecTomb_c1', 'marketListingArchiveGone_c1'],
        ],
        ['unifiedRuns', 'allRuns', ['allRunsDeleted', 'allRunsClearedAt', 'allRunsClearKeep']],
    ])('%s: with %s left out, the carried keys that would act on it stay out too', async (store, record, acting) => {
        const carried = Object.fromEntries(acting.map((key) => [key, { old: 1 }]));
        const mine = Object.fromEntries(acting.map((key) => [key, { mine: 1 }]));
        damaged = {};
        db = new Map([[store, new Map([[record, { healthy: 1 }], ...Object.entries(mine)])]]);

        await importEverything({
            formatVersion: 1,
            stores: { [store]: { ...carried, other: 1, [`settings_key_migrations_applied_${record}1`]: 1 } },
            leftOut: [{ store, records: 1, keys: [record] }],
        });

        expect(Object.fromEntries(db.get(store))).toEqual({
            [record]: { healthy: 1 },
            ...mine,
            other: 1,
            // Another map's own
            [`settings_key_migrations_applied_${record}1`]: 1,
        });
    });

    test('a left-out list it cannot read is ignored, not thrown on', async () => {
        for (const leftOut of ['x', [null], [{ store: 'settings' }], { store: 'settings' }]) {
            const result = await importEverything({ formatVersion: 1, stores: { settings: { a: 1 } }, leftOut });
            expect(result.complete).toBe(true);
            expect(leftOutText(leftOut)).toBe('');
        }
    });
});
