/**
 * A backup file imported after the sessions it holds were deleted or cleared. The import writes them, and the
 * deletion record dropped them again on the next read while the dialog had said "Import complete".
 *
 * Worst failure pinned: history the player restored from their own file, gone on reload.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const store = new Map();
    return {
        store,
        isQuotaExceeded: () => false,
        get: async (key, storeName, fallback) => (store.has(key) ? structuredClone(store.get(key)) : fallback),
        set: async (key, value, storeName, immediate, options) => {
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
        tryGetAllKeys: async () => [...store.keys()],
        putAll: async (storeName, entries) => {
            for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
            return Object.keys(entries).length;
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
    default: { getItemDetails: () => null, getCurrentCharacterId: () => 'char-1', on: () => {}, off: () => {} },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 0,
    getItemPrices: () => null,
}));

const { coinifyHistoryTracker } = await import('./coinify-history-tracker.js');
const { transmuteHistoryTracker } = await import('./transmute-history-tracker.js');
const { decomposeHistoryTracker } = await import('./decompose-history-tracker.js');
const { createAlchemySessionStore } = await import('./alchemy-session-store.js');
const { planAlchemyImportMerge } = await import('./alchemy-session-import.js');
const { mergeTombstones } = await import('../../utils/chunked-history.js');

const AUG_4 = Date.UTC(2026, 7, 4, 9);
const session = (n) => ({
    id: `s_${n}`,
    startTime: AUG_4 + n * 60_000,
    totalAttempts: 3,
    totalSuccesses: 1,
    inputItemHrid: '/items/cheese',
    results: {},
    trackerVersion: 99,
});

describe.each([
    ['coinify', coinifyHistoryTracker, 'coinifySessions'],
    ['transmute', transmuteHistoryTracker, 'transmuteSessions'],
    ['decompose', decomposeHistoryTracker, 'decomposeSessions'],
])('%s: importing a backup of removed sessions', (kind, tracker, baseKey) => {
    const file = [session(1), session(2), session(3)];
    /** What a fresh page reads */
    const reloaded = async () =>
        (await createAlchemySessionStore(baseKey, 'reload').load('char-1')).map((s) => s.id).sort();
    const importFile = async () => {
        const plan = planAlchemyImportMerge(await tracker.loadStoredSessions(), structuredClone(file));
        expect(await tracker.importSessions(plan.merged)).toBe(true);
    };

    beforeEach(async () => {
        await tracker.clearHistory();
        storageMock.store.clear();
        tracker.characterId = 'char-1';
        await tracker.importSessions(structuredClone(file));
    });

    test('after Clear, the restored sessions survive a reload and an older deletion record', async () => {
        await tracker.clearHistory();
        const tombKey = `${baseKey}RecTomb_char-1`;
        const cleared = structuredClone(storageMock.store.get(tombKey));

        await importFile();

        expect(await reloaded()).toEqual(['s_1', 's_2', 's_3']);
        // The gist still lists the clear: folding it back must not win over the restore
        storageMock.store.set(tombKey, mergeTombstones(storageMock.store.get(tombKey), cleared));
        expect(await reloaded()).toEqual(['s_1', 's_2', 's_3']);
    });

    test('after one delete, that session comes back and stays', async () => {
        await tracker.deleteSessions(['s_2']);
        expect(await reloaded()).toEqual(['s_1', 's_3']);

        await importFile();

        expect(await reloaded()).toEqual(['s_1', 's_2', 's_3']);
    });
});
