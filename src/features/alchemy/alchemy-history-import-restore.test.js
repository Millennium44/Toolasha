/** @vitest-environment happy-dom
 *
 * A backup file imported after the sessions it holds were deleted or cleared. The import writes them, and the
 * deletion record dropped them again on the next read while the dialog had said "Import complete".
 *
 * Worst failure pinned: a stored session lost for good by an import. Mild: a deleted one coming back.
 * Everything goes through the viewer's real import, over the real tracker and store.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const store = new Map();
    /** Faults a test switches on */
    const fault = { listing: false, tombWrite: false, gate: null };
    return {
        store,
        fault,
        isQuotaExceeded: () => false,
        get: async (key, storeName, fallback) => (store.has(key) ? structuredClone(store.get(key)) : fallback),
        set: async (key, value, storeName, immediate, options) => {
            if (key.includes('Tomb_')) {
                if (fault.gate) await fault.gate;
                if (fault.tombWrite) return false;
            }
            const fold = options?.fold;
            const next = fold ? (fold(store.get(key), value) ?? value) : value;
            store.set(key, structuredClone(next));
            return true;
        },
        getMany: async (keys) => new Map(keys.map((key) => [key, store.has(key) ? store.get(key) : null])),
        delete: async (key) => {
            store.delete(key);
            return true;
        },
        getAllKeys: async () => [...store.keys()],
        tryGetAllKeys: async () => (fault.listing ? null : [...store.keys()]),
        putAll: async (storeName, entries) => {
            for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
            return Object.keys(entries).length;
        },
        // One transaction over several keys, as the real one: nothing lands between its read and its write
        updateMany: async (_storeName, keys, mutate) => {
            const read = (key) => (store.has(key) ? structuredClone(store.get(key)) : undefined);
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, read(key)])));
            for (const [key, value] of Object.entries(entries || {})) store.set(key, structuredClone(value));
            return { written: Object.keys(entries || {}) };
        },
        flushAll: async () => {},
    };
});

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_id, fallback) => fallback },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: () => null,
        getCurrentCharacterId: () => 'char-1',
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getSkills: () => [],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 0,
    getItemPrices: () => null,
    getItemPriceInfo: () => ({ price: null, source: 'book', estimated: false }),
    getPricingMode: () => 'ask',
}));

const { default: coinifyRecord, coinifyHistoryTracker } = await import('./coinify-history-tracker.js');
const { default: transmuteRecord, transmuteHistoryTracker } = await import('./transmute-history-tracker.js');
const { default: decomposeRecord, decomposeHistoryTracker } = await import('./decompose-history-tracker.js');
const { createAlchemySessionStore } = await import('./alchemy-session-store.js');
const { coinifyHistoryViewer } = await import('./coinify-history-viewer.js');
const { transmuteHistoryViewer } = await import('./transmute-history-viewer.js');
const { decomposeHistoryViewer } = await import('./decompose-history-viewer.js');
const { buildAlchemyBackupEnvelope } = await import('./alchemy-session-import.js');
const { mergeTombstones } = await import('../../utils/chunked-history.js');

const AUG_4 = Date.UTC(2026, 7, 4, 9);
const session = (n) => ({
    id: `s_${n}`,
    startTime: AUG_4 + n * 60_000,
    totalAttempts: 3,
    totalSuccesses: 1,
    inputItemHrid: '/items/cheese',
    results: {},
    lastActivityTime: AUG_4 + n * 60_000,
    trackerVersion: 99,
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

describe.each([
    ['coinify', coinifyHistoryTracker, coinifyHistoryViewer, 'coinifySessions'],
    ['transmute', transmuteHistoryTracker, transmuteHistoryViewer, 'transmuteSessions'],
    ['decompose', decomposeHistoryTracker, decomposeHistoryViewer, 'decomposeSessions'],
])('%s: importing a backup file', (kind, tracker, viewer, baseKey) => {
    const tombKey = `${baseKey}RecTomb_char-1`;
    const all = (...ns) => ns.map(session);
    /** Another tab's store over the same disk */
    const otherTab = () => createAlchemySessionStore(baseKey, 'other');
    const reloaded = async () => (await otherTab().load('char-1')).map((s) => s.id).sort();
    const stones = () => storageMock.store.get(tombKey) || {};
    const alerts = () => globalThis.alert.mock.calls.map((c) => c[0]).join('\n');
    const importFile = (sessions) =>
        viewer.importBackupText(JSON.stringify(buildAlchemyBackupEnvelope({ kind, characterId: 'char-1', sessions })));

    beforeEach(async () => {
        Object.assign(storageMock.fault, { listing: false, tombWrite: false, gate: null });
        // Forgets the store's memory, so each test starts unread
        await tracker.clearHistory();
        storageMock.store.clear();
        tracker.characterId = 'char-1';
        globalThis.confirm = vi.fn(() => true);
        globalThis.alert = vi.fn();
    });

    test('after Clear, the restored sessions survive a reload and an older deletion record', async () => {
        await otherTab().save('char-1', all(1, 2, 3));
        await tracker.clearHistory();
        const cleared = structuredClone(storageMock.store.get(tombKey));

        await importFile(all(1, 2, 3));

        expect(await reloaded()).toEqual(['s_1', 's_2', 's_3']);
        // The gist still lists the clear: folding it back must not win over the restore
        storageMock.store.set(tombKey, mergeTombstones(storageMock.store.get(tombKey), cleared));
        expect(await reloaded()).toEqual(['s_1', 's_2', 's_3']);
    });

    test('after one delete, that session comes back and stays', async () => {
        await otherTab().save('char-1', all(1, 2, 3));
        await tracker.deleteSessions(['s_2']);
        expect(await reloaded()).toEqual(['s_1', 's_3']);

        await importFile(all(1, 2, 3));

        expect(await reloaded()).toEqual(['s_1', 's_2', 's_3']);
    });

    test('an unreadable history refuses the import and keeps every stored session', async () => {
        await otherTab().save('char-1', all(1, 2, 3, 4, 5));
        storageMock.fault.listing = true;
        globalThis.confirm = vi.fn(() => true);
        const load = vi.spyOn(tracker, 'loadStoredSessions');
        load.mockImplementationOnce(async (...args) => {
            load.mockRestore();
            const out = await tracker.loadStoredSessions(...args);
            // The fault is over by the time anything is written
            storageMock.fault.listing = false;
            return out;
        });

        await importFile(all(1, 9));

        expect(alerts()).toContain('could not be read');
        expect(globalThis.confirm).not.toHaveBeenCalled();
        expect(await reloaded()).toEqual(['s_1', 's_2', 's_3', 's_4', 's_5']);
        expect(stones()).toEqual({});
    });

    test('a session recorded while the import is writing is kept', async () => {
        await otherTab().save('char-1', all(1, 2, 3));
        await tracker.deleteSessions(['s_2']);
        let open;
        storageMock.fault.gate = new Promise((resolve) => (open = resolve));

        const importing = importFile(all(1, 2, 3));
        await flush();
        const recording = tracker.importSessions([...(await tracker.loadStoredSessions()), session(20)]);
        await flush();
        open();
        storageMock.fault.gate = null;
        await Promise.all([importing, recording]);

        expect(await reloaded()).toEqual(['s_1', 's_2', 's_20', 's_3']);
    });

    test('a deletion record that does not write is reported as a partial import', async () => {
        await otherTab().save('char-1', all(1, 2, 3));
        await tracker.deleteSessions(['s_2']);
        storageMock.fault.tombWrite = true;

        await importFile(all(1, 2, 3));

        expect(alerts()).toContain('only partly saved');
        expect(alerts()).not.toContain('Import complete');
    });

    test('a session another tab deleted is restored from the file', async () => {
        await otherTab().save('char-1', all(1, 2, 3));
        await tracker.loadStoredSessions();
        const other = otherTab();
        await other.load('char-1');
        await other.save('char-1', all(1, 3), { deleted: all(2) });

        await importFile(all(1, 2, 3));

        expect(await reloaded()).toEqual(['s_1', 's_2', 's_3']);
    });

    test('a session another tab restored survives an import that does not hold it, and the saves after it', async () => {
        await otherTab().save('char-1', all(1, 2, 3));
        await tracker.deleteSessions(['s_2']);
        const other = otherTab();
        await other.load('char-1');
        await other.save('char-1', all(1, 2, 3), { restore: ['s_2'] });
        expect(await reloaded()).toEqual(['s_1', 's_2', 's_3']);

        await importFile(all(1));
        expect(await reloaded()).toEqual(['s_1', 's_2', 's_3']);

        // This tab carries on recording into the same day
        await tracker.importSessions([...(await tracker.loadStoredSessions()), session(20)]);
        await flush();
        expect(await reloaded()).toEqual(['s_1', 's_2', 's_20', 's_3']);
    });

    describe('after another tab restored a session deleted here', () => {
        const record = async (n) => {
            await tracker.importSessions([...(await tracker.loadStoredSessions()), session(n)]);
            await flush();
        };
        beforeEach(async () => {
            await otherTab().save('char-1', all(1, 2, 3));
            await tracker.deleteSessions(['s_2']);
            const other = otherTab();
            await other.load('char-1');
            await other.save('char-1', all(1, 2, 3), { restore: ['s_2'] });
            expect(await reloaded()).toEqual(['s_1', 's_2', 's_3']);
        });

        test('recording into the same day here keeps it, on disk and in the list here', async () => {
            await record(20);
            expect(await reloaded()).toEqual(['s_1', 's_2', 's_20', 's_3']);
            expect((await tracker.loadStoredSessions()).map((s) => s.id).sort()).toEqual(['s_1', 's_2', 's_20', 's_3']);
            await record(21);
            expect(await reloaded()).toEqual(['s_1', 's_2', 's_20', 's_21', 's_3']);
        });

        test('an import here whose deletion record is refused does not cost it on the next save', async () => {
            storageMock.fault.tombWrite = true;
            await importFile(all(1));
            storageMock.fault.tombWrite = false;
            await record(20);
            expect(await reloaded()).toEqual(['s_1', 's_2', 's_20', 's_3']);
        });

        test('nor does a save made while that record is still being written', async () => {
            let release;
            storageMock.fault.gate = new Promise((resolve) => (release = resolve));
            const importing = importFile(all(1));
            await flush();
            await record(20);
            release();
            await importing;
            storageMock.fault.gate = null;
            expect(await reloaded()).toEqual(['s_1', 's_2', 's_20', 's_3']);
        });

        test('deleting it here again sticks', async () => {
            await record(20);
            await tracker.deleteSessions(['s_2']);
            await record(21);
            expect(await reloaded()).toEqual(['s_1', 's_20', 's_21', 's_3']);
        });
    });

    test('a session deleted here and in no file stays deleted after an import', async () => {
        await otherTab().save('char-1', all(1, 2, 3));
        await tracker.deleteSessions(['s_2']);

        await importFile(all(1, 9));

        expect(await reloaded()).toEqual(['s_1', 's_3', 's_9']);
        expect((await tracker.loadStoredSessions()).map((s) => s.id).sort()).toEqual(['s_1', 's_3', 's_9']);
    });

    test('most of the history deleted here, and back on disk from a stale tab, stays deleted after an import', async () => {
        const ids = [1, 2, 3, 4, 5, 6, 7, 8];
        await otherTab().save('char-1', all(...ids));
        await tracker.deleteSessions(ids.slice(1, -1).map((n) => `s_${n}`));
        for (const key of storageMock.store.keys()) {
            if (!key.includes('Tomb_')) storageMock.store.set(key, all(...ids));
        }

        await importFile(all(1));

        // Left on disk, a read refuses that many deletions at once and shows them all again
        expect(await reloaded()).toEqual(['s_1', 's_8']);
    });

    test("a held deletion of a file's row is marked; one of a row not in the file is left", async () => {
        const store = otherTab();
        await store.save('char-1', all(1, 2, 3, 4, 5));
        await store.save('char-1', all(1, 5), { deleted: all(2, 3, 4) });
        // The deletions arrived beside rows still held: too many to apply, so they are refused
        for (const key of storageMock.store.keys()) {
            if (!key.includes('Tomb_')) storageMock.store.set(key, all(1, 2, 3, 4, 5));
        }

        await importFile(all(2, 9));

        expect(stones().s_2.restored).toBe(true);
        expect(stones().s_3.restored).toBeUndefined();
        expect(stones().s_4.restored).toBeUndefined();
        expect(await reloaded()).toContain('s_2');
    });
});

// Other bundles and scripts on the page get the registration record, never the tracker itself
describe.each([
    ['coinify', coinifyRecord, coinifyHistoryTracker],
    ['transmute', transmuteRecord, transmuteHistoryTracker],
    ['decompose', decomposeRecord, decomposeHistoryTracker],
])('%s: the shared record', (_kind, record, tracker) => {
    test('tells a history that could not be read from an empty one', async () => {
        storageMock.fault.listing = false;
        await tracker.clearHistory();
        storageMock.store.clear();
        tracker.characterId = 'char-1';
        expect(await record.loadSessions()).toEqual([]);
        expect(record.storedHistoryUnreadable()).toBe(false);

        // Another character, whose keys cannot be listed
        tracker.characterId = 'char-2';
        storageMock.fault.listing = true;
        expect(await record.loadSessions()).toEqual([]);
        expect(record.storedHistoryUnreadable()).toBe(true);
        storageMock.fault.listing = false;
    });
});
