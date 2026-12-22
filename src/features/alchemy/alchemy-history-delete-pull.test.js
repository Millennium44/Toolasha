/**
 * A viewer's delete names the sessions to delete. It used to hand back "what to keep", so a session another
 * device's pull brought in after the viewer last looked was missing from that list and was read as deleted
 * (and tombstoned, so a peer would delete it too).
 *
 * Worst failure pinned: a pulled session lost to an unrelated delete.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const store = new Map();
    const mock = {
        store,
        FOLD_DELETE: Symbol('fold-delete'),
        isQuotaExceeded: () => false,
        get: async (key, storeName, fallback) => (store.has(key) ? store.get(key) : fallback),
        set: async (key, value, storeName, immediate, options) => {
            const fold = options?.fold;
            const next = fold ? (fold(store.get(key), value) ?? value) : value;
            if (next === mock.FOLD_DELETE) store.delete(key);
            else store.set(key, structuredClone(next));
            return true;
        },
        // One transaction over several keys, as the real one: nothing lands between its read and its write
        updateMany: async (_storeName, keys, mutate) => {
            const read = (key) => (store.has(key) ? structuredClone(store.get(key)) : undefined);
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, read(key)])));
            for (const [key, value] of Object.entries(entries || {})) store.set(key, structuredClone(value));
            return { written: Object.keys(entries || {}) };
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
    return mock;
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
const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');

const AUG_4 = Date.UTC(2026, 7, 4, 9);
const AUG_5 = Date.UTC(2026, 7, 5, 9);
const session = (startTime) => ({
    id: `s_${startTime}`,
    startTime,
    totalAttempts: 3,
    totalSuccesses: 1,
    results: {},
    // Stamped as repaired and current, so loading runs no repair of its own
    trackerVersion: 99,
});
const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe.each([
    ['coinify', coinifyHistoryTracker, 'coinifySessions'],
    ['transmute', transmuteHistoryTracker, 'transmuteSessions'],
    ['decompose', decomposeHistoryTracker, 'decomposeSessions'],
])('%s delete after a pull', (_name, tracker, base) => {
    beforeEach(() => {
        storageMock.store.clear();
        tracker.characterId = 'char-1';
        tracker.activeSession = null;
    });

    test('a session pulled after the viewer looked survives, and only the named one is tombstoned', async () => {
        const mine = session(AUG_4);
        const pulled = session(AUG_5);
        await tracker.loadStoredSessions();
        await tracker.importSessions([mine]);

        // The viewer looks (this load clears what the store was holding for its owner)
        expect((await tracker.loadSessions()).map((s) => s.id)).toEqual([mine.id]);

        // Another device's pull lands, and the viewer reloads once more before the delete
        const other = createAlchemySessionStore(base, 'Other');
        await other.load('char-1');
        await other.save('char-1', [mine, pulled]);
        announceSyncPullApplied({ alchemyHistory: [`${base}Rec_char-1_2026-08-05`] });
        await settle();
        await tracker.loadSessions();

        await tracker.deleteSessions([mine.id]);

        const stored = await createAlchemySessionStore(base, 'Reader').load('char-1');
        expect(stored.map((s) => s.id)).toEqual([pulled.id]);
        const tombs = storageMock.store.get(`${base}RecTomb_char-1`) || {};
        expect(Object.keys(tombs).filter((id) => id.includes(String(AUG_5)))).toEqual([]);
        expect(Object.keys(tombs).some((id) => id.includes(String(AUG_4)))).toBe(true);
    });

    test('deleting an id that is not stored, or nothing, changes nothing', async () => {
        await tracker.loadStoredSessions();
        await tracker.importSessions([session(AUG_4)]);
        await tracker.deleteSessions(['nope']);
        await tracker.deleteSessions([]);
        expect((await tracker.loadStoredSessions()).map((s) => s.id)).toEqual([`s_${AUG_4}`]);
    });
});
