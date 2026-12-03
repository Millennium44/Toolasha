/**
 * A saved meter session's index summary and its body come from the same save after a merged upload or a pull.
 *
 * The index folds by the `savedAt` each save stamps; the body key used to follow the ordinary whole-key policy
 * (the gist's copy of a conflicting unregistered key), so an upload could pair this device's newer summary with
 * the gist's older body. The body now carries the same stamp and folds by it.
 */

import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(),
        listStores: async () => [],
        getAllChecked: async () => ({ ok: true, rows: {} }),
        getAll: async () => ({}),
        tryGet: async () => ({ found: false, value: null }),
        beginRestore: async () => {},
        endRestore: async () => {},
        putAll: async () => 0,
        get: async () => null,
        set: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
        tryGetAllKeys: async () => [],
        getMany: async () => new Map(),
    },
}));
vi.mock('../../core/settings-storage.js', () => ({ default: { reconcileKeyMigrationState: async () => {} } }));
vi.mock('../../utils/full-backup.js', () => ({
    reconcileRepairedTombstones: async (_store, entries) => ({ entries, read: {} }),
    tombstoneCompanionKey: () => null,
    importEverything: async () => ({ restored: {}, expected: {}, failed: [], complete: true }),
    stripExcludedKeys: (storeName, entries) => entries,
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { on: () => {}, off: () => {}, getCurrentCharacterId: () => 'A' },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (key, fallback) => fallback },
}));

const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { mergeForUpload, wholeKeyHashes } = await import('./sync-payload.js');
const { historyIndexKey, historyEntryKey } = await import('../combat/meter-history.js');

const STORE = 'combatExport';
const INDEX = historyIndexKey('A', 'combat');
const BODY = historyEntryKey('A', 'combat', 'x');

const summary = (savedAt, total) => ({
    id: 'x',
    type: 'combat',
    endedAt: 100 + (savedAt || 0),
    basis: 'stream',
    favourite: false,
    name: null,
    total,
    ...(savedAt ? { savedAt } : {}),
});
const body = (savedAt, total) => ({ id: 'x', type: 'combat', summary: { total }, ...(savedAt ? { savedAt } : {}) });

const payloadOf = (index, entry) =>
    JSON.stringify({
        formatVersion: 1,
        exportedAt: '2026-12-02T00:00:00.000Z',
        syncScope: 'everything',
        stores: { [STORE]: { [INDEX]: index, [BODY]: entry } },
    });

/** A baseline in which both this device and the gist changed every key since the last exchange */
function bothChangedBaseline(index, entry) {
    const hashes = wholeKeyHashes(payloadOf(index, entry));
    return Object.fromEntries(Object.keys(hashes).map((id) => [id, { gist: 'older-gist', local: 'older-local' }]));
}

describe('the index summary and the body of one session come from the same save', () => {
    for (const [name, gistStamp] of [
        ['a gist copy from an older save', 1000],
        ['a gist copy from a build before the stamp', 0],
    ]) {
        test(`an upload of this device's re-save over ${name}`, () => {
            const local = payloadOf([summary(2000, 99)], body(2000, 99));
            const gist = payloadOf([summary(gistStamp, 10)], body(gistStamp, 10));
            const baseline = bothChangedBaseline([summary(gistStamp, 10)], body(gistStamp, 10));

            for (const base of [null, baseline]) {
                const stores = JSON.parse(mergeForUpload(local, gist, base).text).stores[STORE];
                expect(stores[INDEX][0]).toMatchObject({ savedAt: 2000, total: 99 });
                expect(stores[BODY]).toMatchObject({ savedAt: 2000, summary: { total: 99 } });
            }
        });
    }

    test('a pull keeps this device’s newer pair, and takes the gist’s newer pair, either way', () => {
        const index = mergeForKey(STORE, INDEX);
        const entry = mergeForKey(STORE, BODY);
        const newer = [[summary(2000, 99)], body(2000, 99)];
        const older = [[summary(1000, 10)], body(1000, 10)];
        for (const [mine, theirs] of [
            [newer, older],
            [older, newer],
        ]) {
            const foldedIndex = index.foldPull(structuredClone(mine[0]), structuredClone(theirs[0]), {});
            const foldedBody = entry.foldPull(structuredClone(mine[1]), structuredClone(theirs[1]), {});
            expect(foldedIndex[0].savedAt).toBe(2000);
            expect(foldedBody.savedAt).toBe(2000);
        }
    });

    test('a game-totals save beats a later stream save in the index and the body alike, either way', () => {
        const index = mergeForKey(STORE, INDEX);
        const entry = mergeForKey(STORE, BODY);
        const game = [[{ ...summary(1000, 50), basis: 'game' }], { ...body(1000, 50), basis: 'game' }];
        const stream = [[summary(2000, 40)], { ...body(2000, 40), basis: 'stream' }];
        for (const [mine, theirs] of [
            [game, stream],
            [stream, game],
        ]) {
            const foldedIndex = index.foldPull(structuredClone(mine[0]), structuredClone(theirs[0]), {});
            const foldedBody = entry.foldPull(structuredClone(mine[1]), structuredClone(theirs[1]), {});
            expect(foldedIndex[0]).toMatchObject({ basis: 'game', total: 50 });
            expect(foldedBody).toMatchObject({ basis: 'game', summary: { total: 50 } });

            const stores = JSON.parse(
                mergeForUpload(payloadOf(...mine), payloadOf(...theirs), bothChangedBaseline(...theirs)).text
            ).stores[STORE];
            expect(stores[INDEX][0]).toMatchObject({ basis: 'game', total: 50 });
            expect(stores[BODY]).toMatchObject({ basis: 'game', summary: { total: 50 } });
        }
    });

    test('bodies without a stamp on either side fold as the whole key did: the incoming one', () => {
        const entry = mergeForKey(STORE, BODY);
        expect(entry.foldPull(body(0, 1), body(0, 2), {}).summary.total).toBe(2);
    });

    test('the body registration is its own and claims no index key', () => {
        expect(mergeForKey(STORE, BODY).label).toBe('Saved meter session bodies');
        expect(mergeForKey(STORE, INDEX).label).toBe('Saved meter sessions');
        expect(mergeForKey(STORE, BODY).mergeForPull).not.toBe(mergeForKey(STORE, BODY).merge);
    });
});
