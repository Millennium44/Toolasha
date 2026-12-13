/**
 * Restoring a backup over histories whose rows this device has deleted since,
 * through the real chunked history that applies the deletions on its next read.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const mock = vi.hoisted(() => ({ db: new Map() }));

vi.mock('../core/storage.js', () => {
    const of = (name) => {
        if (!mock.db.has(name)) mock.db.set(name, new Map());
        return mock.db.get(name);
    };
    return {
        default: {
            FOLD_DELETE: Symbol('fold-delete'),
            isQuotaExceeded: () => false,
            listStores: async () => ['alchemyHistory'],
            flushAll: async () => {},
            beginRestore: async () => {},
            finishRestore: vi.fn(),
            endRestore: async () => {},
            get: async (key, name, fallback) => structuredClone(of(name).has(key) ? of(name).get(key) : fallback),
            tryGet: vi.fn(async (key, name) => ({ found: of(name).has(key), value: of(name).get(key) ?? null })),
            getMany: async (keys, name) => new Map(keys.map((key) => [key, of(name).get(key) ?? null])),
            tryGetAllKeys: async (name) => [...of(name).keys()],
            set: async (key, value, name, immediate, options) => {
                of(name).set(key, options?.fold ? (options.fold(of(name).get(key), value) ?? value) : value);
                return true;
            },
            delete: async (key, name) => of(name).delete(key) || true,
            putAll: async (name, entries) => {
                for (const [key, value] of Object.entries(entries)) of(name).set(key, structuredClone(value));
                return Object.keys(entries).length;
            },
        },
    };
});

const { createChunkedHistory } = await import('./chunked-history.js');
const { importEverything } = await import('./full-backup.js');
const storage = (await import('../core/storage.js')).default;

const STORE = 'alchemyHistory';
const build = () =>
    createChunkedHistory({
        storeName: STORE,
        prefix: 'transmuteSessionsRec',
        legacyKey: (charId) => `transmuteSessions_${charId}`,
        groupOf: (session) => new Date(session.startTime).toISOString().slice(0, 10),
        compare: (a, b) => a.startTime - b.startTime,
        identityOf: (session) => session.id,
        revisionOf: (session) => session.totalAttempts,
        immediate: true,
        label: 'Test',
    });

const session = (id, day, totalAttempts = 5) => ({ id, startTime: Date.UTC(2026, 7, day), totalAttempts });
const sessions = [session('a', 1), session('b', 2), session('c', 3)];
const TOMBS = 'transmuteSessionsRecTomb_c1';
const backup = () => ({ formatVersion: 1, stores: { [STORE]: Object.fromEntries(mock.db.get(STORE)) } });

beforeEach(() => {
    mock.db = new Map([[STORE, new Map()]]);
    vi.restoreAllMocks();
});

describe('a backup made before the first deletion', () => {
    test('brings a cleared history back', async () => {
        const history = build();
        await history.save('c1', sessions);
        await history.save('c1', sessions);
        const payload = backup();
        expect(payload.stores[STORE]).not.toHaveProperty(TOMBS);
        expect(await history.clear('c1')).toBe(true);

        const result = await importEverything(payload);

        expect(result.complete).toBe(true);
        expect(await build().load('c1')).toEqual(sessions);
    });

    test('brings back an old single-key history, and only what it holds', async () => {
        const history = build();
        await history.load('c1');
        await history.save('c1', [...sessions, session('later', 4)]);
        await history.clear('c1');

        await importEverything({ formatVersion: 1, stores: { [STORE]: { transmuteSessions_c1: sessions } } });

        // The session the backup never held stays deleted
        expect(Object.keys(mock.db.get(STORE).get(TOMBS))).toEqual(['later']);
        expect(await build().load('c1')).toEqual(sessions);
    });

    test('leaves another character and a deletions key it cannot read alone', async () => {
        const history = build();
        await history.save('c1', sessions);
        const payload = backup();
        await history.clear('c1');
        const mine = structuredClone(mock.db.get(STORE).get(TOMBS));
        mock.db.get(STORE).set('transmuteSessionsRecTomb_c2', mine);
        storage.tryGet.mockImplementation(async () => null);

        await importEverything(payload);

        expect(mock.db.get(STORE).get(TOMBS)).toEqual(mine);
        expect(mock.db.get(STORE).get('transmuteSessionsRecTomb_c2')).toEqual(mine);
    });

    test('a sync pull keeps the deletions', async () => {
        const history = build();
        await history.save('c1', sessions);
        const payload = backup();
        await history.clear('c1');

        await importEverything(payload, { liveSafeMerge: true });

        expect(await build().load('c1')).toEqual([]);
    });
});
