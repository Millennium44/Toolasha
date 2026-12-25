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
            listStores: async () => ['alchemyHistory', 'marketListings'],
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
const { mergeForKey } = await import('./sync-merge-registry.js');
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
const backup = () => ({
    formatVersion: 1,
    stores: { [STORE]: structuredClone(Object.fromEntries(mock.db.get(STORE))) },
});

beforeEach(() => {
    mock.db = new Map([[STORE, new Map()]]);
    vi.restoreAllMocks();
    // Back to the reading stand-in: a test that makes reads fail must not reach the next one
    storage.tryGet.mockReset();
});

describe('a backup saved without one chunk, whose others still hold rows deleted before it', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const incomplete = (store, stores, missing, savedAt = Date.now()) => ({
        formatVersion: 2,
        exportedAt: new Date(savedAt).toISOString(),
        stores: { [store]: stores },
        leftOut: [{ store, records: 1, keys: [missing] }],
    });

    test('archived listings: a deleted or cleared one stays gone, and nothing else is hidden', async () => {
        const { ListingArchive } = await import('../features/market/listing-archive.js');
        const now = Date.now();
        const listing = (id, archivedAt, extra = {}) => ({
            id,
            timestamp: Date.UTC(2026, 7, 2) + id,
            itemHrid: '/items/holy_sword',
            enhancementLevel: 0,
            status: 'filled',
            ...(archivedAt === null ? {} : { archivedAt }),
            ...extra,
        });
        const REC = 'marketListingArchiveRec_c1_';
        const GONE = 'marketListingArchiveGone_c1';
        const carried = {
            [`${REC}2026-08`]: [
                listing(1, now - 5 * DAY), // cleared
                listing(2, null), // from before the stamps existed: cleared
                listing(3, now - 3 * DAY), // deleted on its own
                listing(4, now - 3 * DAY), // never deleted
                listing(5, now - 3 * DAY, { importedAt: now - DAY }), // imported again after its deletion
            ],
            [`${REC}2026-06`]: [listing(6, now - 5 * DAY)],
            [GONE]: { clearedAt: now - 4 * DAY, removed: { 3: now - 2 * DAY, 5: now - 2 * DAY } },
            [`marketListingArchiveRec_c2_2026-08`]: [listing(1, now - 5 * DAY)],
        };
        const file = incomplete('marketListings', carried, `${REC}2026-07`);

        await importEverything(structuredClone(file));
        expect((await new ListingArchive().read('c1')).map((row) => row.id)).toEqual([4, 5]);
        // Nobody deleted this character's
        expect((await new ListingArchive().read('c2')).map((row) => row.id)).toEqual([1]);

        // On the device it was made on: its months the file lacks, and its deletions, are as they were
        const own = { clearedAt: 0, removed: { 9: 5 } };
        const july = [{ ...listing(7, now - 5 * DAY), timestamp: Date.UTC(2026, 6, 2) }];
        const june = [{ ...listing(8, now - 5 * DAY), timestamp: Date.UTC(2026, 5, 2) }];
        mock.db.set('marketListings', new Map([[`${REC}2026-07`, july], [`${REC}2026-06`, june], [GONE, own]])); // prettier-ignore
        await importEverything(structuredClone(file));
        expect(mock.db.get('marketListings').get(GONE)).toEqual(own);
        expect((await new ListingArchive().read('c1')).map((row) => row.id)).toEqual([4, 5, 7, 8]);
    });

    test('another chunked history: judged by the deletions as they stood when it was saved', async () => {
        const store = build();
        const savedAt = Date.now() - 20 * DAY;
        const stone = (row, daysBefore) => store._stoneFor(row, savedAt - daysBefore * DAY, false);
        const key = (day) => `transmuteSessionsRec_c1_2026-08-0${day}`;
        const file = incomplete(
            STORE,
            {
                [key(1)]: [session('a', 1), session('kept', 1)],
                [key(2)]: [session('b', 2, 9)],
                [key(3)]: [session('c', 3)],
                [TOMBS]: {
                    a: stone(session('a', 1), 15), // aged out since, not then
                    b: stone(session('b', 2, 5), 1), // played on after its deletion
                    c: stone(session('c', 3), 31), // aged out by then: the row was showing
                },
            },
            key(4),
            savedAt
        );
        await importEverything(file);
        expect((await build().load('c1')).map((row) => row.id)).toEqual(['kept', 'b', 'c']);
        // No restore mark for a row the backup had deleted
        expect(mock.db.get(STORE).get(TOMBS)).toBeUndefined();
    });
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

        // The session the backup never held stays deleted; the ones it put back carry restore marks
        const tombs = mock.db.get(STORE).get(TOMBS);
        expect(Object.keys(tombs).filter((id) => tombs[id].restored !== true)).toEqual(['later']);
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

describe('a restore newer than a deletion the gist still lists', () => {
    const disk = () => mock.db.get(STORE);
    const tombsFold = () => mergeForKey(STORE, TOMBS);
    /** A sync pull of the deletions key: the registered fold, written as a pull writes it */
    const pullTombs = async (gistMap) => {
        const merged = tombsFold().foldPull(structuredClone(disk().get(TOMBS)), structuredClone(gistMap), {});
        await importEverything({ formatVersion: 1, stores: { [STORE]: { [TOMBS]: merged } } }, { liveSafeMerge: true });
    };
    /** The deletions key as the gist holds it after this device's deletion went up */
    const deletedOnGist = async (history) => {
        await history.save('c1', sessions);
        const payload = backup();
        await history.save('c1', [sessions[0], sessions[2]]);
        const gist = structuredClone(disk().get(TOMBS));
        expect(gist.b).toMatchObject({ fp: expect.any(String) });
        return { payload, gist };
    };

    test('keeps the restored row through the next pull of the older deletion', async () => {
        const history = build();
        await history.load('c1');
        const { payload, gist } = await deletedOnGist(history);

        await importEverything(payload);
        expect(await build().load('c1')).toEqual(sessions);
        expect(disk().get(TOMBS).b).toMatchObject({ restored: true, fp: '' });

        await pullTombs(gist);
        expect(disk().get(TOMBS).b).toMatchObject({ restored: true });
        expect(await build().load('c1')).toEqual(sessions);
    });

    test('a deletion made after the restore still wins, here and from another device', async () => {
        const history = build();
        await history.load('c1');
        const { payload, gist } = await deletedOnGist(history);
        await importEverything(payload);
        const restoredAt = disk().get(TOMBS).b.at;

        // Another device deletes it again, later than the restore
        const later = { b: { ...gist.b, at: restoredAt + 1000 } };
        await pullTombs(later);
        expect(disk().get(TOMBS).b).toEqual(later.b);
        expect(await build().load('c1')).toEqual([sessions[0], sessions[2]]);
    });

    test('a deletion made here after the restore wins over the mark', async () => {
        const history = build();
        await history.load('c1');
        const { payload } = await deletedOnGist(history);
        await importEverything(payload);

        const after = build();
        expect(await after.load('c1')).toEqual(sessions);
        await after.save('c1', [sessions[0], sessions[2]]);
        expect(disk().get(TOMBS).b.restored).toBeUndefined();
        expect(await build().load('c1')).toEqual([sessions[0], sessions[2]]);
    });

    test('marks the rows when the backup carries a deletions key of its own', async () => {
        const history = build();
        await history.load('c1');
        await history.save('c1', [...sessions, session('d', 4)]);
        // An unrelated deletion before the backup, so the backup carries the key
        const e = { id: 'e', startTime: Date.UTC(2026, 7, 3, 12), totalAttempts: 5 };
        await history.save('c1', [...sessions, e, session('d', 4)]);
        await history.save('c1', [...sessions, session('d', 4)]);
        const payload = backup();
        expect(payload.stores[STORE]).toHaveProperty(TOMBS);
        await history.save('c1', [sessions[0], sessions[2], session('d', 4)]);
        const gist = structuredClone(disk().get(TOMBS));

        await importEverything(payload);
        await pullTombs(gist);

        expect(disk().get(TOMBS).b).toMatchObject({ restored: true });
        expect(disk().get(TOMBS).e).toMatchObject({ fp: expect.any(String) });
        expect(disk().get(TOMBS).e.restored).toBeUndefined();
        expect(await build().load('c1')).toEqual([...sessions, session('d', 4)]);
    });

    test('a mark an older build wrote back without its flag still overrules the deletion', async () => {
        const history = build();
        await history.load('c1');
        const { payload, gist } = await deletedOnGist(history);
        await importEverything(payload);
        // An older build reads a stone back as {at, fp, bulk, rev?}, dropping `restored`
        const { restored: _flag, ...stripped } = disk().get(TOMBS).b;
        disk().set(TOMBS, { ...disk().get(TOMBS), b: stripped });

        expect(await build().load('c1')).toEqual(sessions);
        // Not taken off as outlived on the read, so the older deletion cannot come back under it
        expect(disk().get(TOMBS).b).toEqual(stripped);
        await pullTombs(gist);
        expect(await build().load('c1')).toEqual(sessions);
    });

    test('a deletion stamped by a clock ahead of this one still loses to the restore, and a later one here wins', async () => {
        const history = build();
        await history.load('c1');
        const { payload, gist } = await deletedOnGist(history);
        const ahead = { ...gist, b: { ...gist.b, at: Date.now() + 3_600_000 } };
        disk().set(TOMBS, structuredClone(ahead));

        await importEverything(payload);
        expect(disk().get(TOMBS).b.at).toBe(ahead.b.at + 1);
        await pullTombs(ahead);
        const after = build();
        expect(await after.load('c1')).toEqual(sessions);

        await after.save('c1', [sessions[0], sessions[2]]);
        expect(disk().get(TOMBS).b).toMatchObject({ at: ahead.b.at + 2, fp: gist.b.fp });
        expect(await build().load('c1')).toEqual([sessions[0], sessions[2]]);
    });

    test('a deletions key from an older version, with no marks, deletes as it did', async () => {
        const history = build();
        await history.load('c1');
        const { gist } = await deletedOnGist(history);
        disk().set('transmuteSessionsRec_c1_2026-08-02', [sessions[1]]);
        disk().set(TOMBS, gist);
        expect(await build().load('c1')).toEqual([sessions[0], sessions[2]]);
    });

    test('a store loaded before the restore cannot write its older deletion over the mark', async () => {
        const stale = build();
        await stale.load('c1');
        const { payload } = await deletedOnGist(stale);
        await importEverything(payload);

        // The pre-restore page records another deletion, writing its whole map (deletion of b included)
        await stale.save('c1', [sessions[0]], { deleted: [sessions[2]] });

        expect(disk().get(TOMBS).b).toMatchObject({ restored: true });
        expect(disk().get(TOMBS).c.restored).toBeUndefined();
        expect((await build().load('c1')).map((row) => row.id)).toEqual(['a', 'b']);
    });

    test('a deletions key that cannot be read is written as the backup carries it, or left alone', async () => {
        const history = build();
        await history.load('c1');
        const { payload } = await deletedOnGist(history);
        const mine = structuredClone(disk().get(TOMBS));
        storage.tryGet.mockImplementation(async () => null);

        await importEverything(payload);
        expect(disk().get(TOMBS)).toEqual(mine);
    });

    test('a restore whose write fails leaves the deletion and the rows as they were', async () => {
        const history = build();
        await history.load('c1');
        const { payload } = await deletedOnGist(history);
        // Values only (this stand-in keeps a fold's delete marker as a value)
        const snapshot = () => JSON.stringify([...disk()].filter(([, value]) => typeof value !== 'symbol'));
        const before = snapshot();
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const put = vi.spyOn(storage, 'putAll').mockRejectedValue(new Error('QuotaExceededError'));

        await importEverything(payload).catch(() => {});
        put.mockRestore();
        error.mockRestore();

        expect(snapshot()).toBe(before);
        expect(await build().load('c1')).toEqual([sessions[0], sessions[2]]);
        // A second try, once the disk takes it, restores and marks as the first would have
        await importEverything(payload);
        expect(disk().get(TOMBS).b).toMatchObject({ restored: true });
        expect(await build().load('c1')).toEqual(sessions);
    });

    test('another device holding the deletion in memory takes the restored row from the same pull', async () => {
        const prefix = 'pullSessionsRec';
        const device = createChunkedHistory({
            storeName: STORE,
            prefix,
            legacyKey: (charId) => `pullSessions_${charId}`,
            groupOf: (row) => new Date(row.startTime).toISOString().slice(0, 10),
            compare: (a, b) => a.startTime - b.startTime,
            identityOf: (row) => row.id,
            revisionOf: (row) => row.totalAttempts,
            immediate: true,
            label: 'Pull',
        });
        await device.load('c1');
        await device.save('c1', sessions);
        await device.save('c1', [sessions[0], sessions[2]]);
        const deletedAt = disk().get(`${prefix}Tomb_c1`).b.at;
        const chunk = `${prefix}_c1_2026-08-02`;
        const records = mergeForKey(STORE, chunk);

        // The download: the restoring device's chunk with the row, and its mark over the deletion
        const download = {
            [chunk]: [sessions[1]],
            [`${prefix}Tomb_c1`]: { b: { at: deletedAt + 5000, fp: '', bulk: false, restored: true } },
        };
        expect(records.foldPull([], download[chunk], { download })).toEqual([sessions[1]]);
        // Without the mark the deletion still holds
        expect(records.foldPull([], download[chunk], { download: { [chunk]: [sessions[1]] } })).toEqual([]);
        // A deletion here newer than the mark is not overruled
        const newer = { [`${prefix}Tomb_c1`]: { b: { at: deletedAt - 5000, fp: '', restored: true } } };
        expect(records.foldPull([], download[chunk], { download: newer })).toEqual([]);
    });
});
