/**
 * A checkpoint series whose first read failed, over the real chunked history.
 *
 * `daily-checkpoints.test.js` mocks the history store, so it cannot show what a
 * list built on a failed read does to the records on disk.
 */
import { describe, test, expect, vi } from 'vitest';

const mock = vi.hoisted(() => ({ store: new Map(), readable: true }));

vi.mock('../core/storage.js', () => ({
    default: {
        FOLD_DELETE: Symbol('fold-delete'),
        isQuotaExceeded: () => false,
        get: async (key, storeName, fallback) => (mock.store.has(key) ? mock.store.get(key) : fallback),
        getMany: async (keys) => new Map(keys.map((key) => [key, mock.store.get(key) ?? null])),
        tryGetAllKeys: async () => (mock.readable ? [...mock.store.keys()] : null),
        set: async (key, value, storeName, immediate, options) => {
            mock.store.set(key, options?.fold ? (options.fold(mock.store.get(key), value) ?? value) : value);
            return true;
        },
        delete: async (key) => mock.store.delete(key) || true,
    },
}));

const { createDailyCheckpoints } = await import('./daily-checkpoints.js');

const noon = (year, month, day) => new Date(year, month - 1, day, 12).getTime();

describe('a first read that failed', () => {
    test('keeps every stored month when the next checkpoint is written', async () => {
        const older = { d: '2026-02-10', k: '/skills/milking', xp: 10, level: 1 };
        const newer = { d: '2026-03-13', k: '/skills/milking', xp: 50, level: 2 };
        mock.store.set('testCheckpointRec_c1_2026-02', [older]);
        mock.store.set('testCheckpointRec_c1_2026-03', [newer]);
        const checkpoints = createDailyCheckpoints({
            storeName: 'xpHistory',
            prefix: 'testCheckpointRec',
            legacyKey: (charId) => `testCheckpoints_${charId}`,
            label: 'TestCheckpoints',
        });

        mock.readable = false;
        expect(await checkpoints.load('c1')).toEqual([]);
        mock.readable = true;
        await checkpoints.recordToday('c1', [{ k: '/skills/milking', xp: 90, level: 3 }], noon(2026, 3, 14));
        await vi.waitFor(() => expect(mock.store.get('testCheckpointRec_c1_2026-03')).toHaveLength(2));

        const today = { d: '2026-03-14', k: '/skills/milking', xp: 90, level: 3 };
        expect(mock.store.get('testCheckpointRec_c1_2026-02')).toEqual([older]);
        expect(mock.store.get('testCheckpointRec_c1_2026-03')).toEqual([newer, today]);
        // And the page shows them, not only today's
        expect(checkpoints.peek()).toEqual([older, newer, today]);
    });
});
