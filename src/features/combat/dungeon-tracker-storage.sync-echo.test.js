/** @vitest-environment happy-dom
 *
 * The "merge echo": with one device, every automatic upload is merge(local,
 * gist), and the gist copy is this device's own earlier upload. The run
 * history's fold has to apply the clear epoch every write applies, or after
 * "delete all history" the device reads its own pre-clear copy as news every
 * cycle and the gist hands the cleared runs back for good.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ saved: {} }));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGetMany: async (keys, storeName) =>
            new Map(
                keys.map((key) => {
                    const raw = game.saved[storeName]?.[key];
                    const value = raw == null ? raw : structuredClone(raw);
                    return [key, value == null ? { found: false, value: null } : { found: true, value }];
                })
            ),
        updateMany: async (storeName, keys, mutate) => {
            const stored = structuredClone(game.saved[storeName] || {});
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, stored[key]])));
            game.saved[storeName] = { ...stored, ...structuredClone(entries) };
            return { values: game.saved[storeName], written: Object.keys(entries || {}) };
        },
        getJSON: async (key, storeName, defaultValue) => game.saved[storeName]?.[key] ?? defaultValue,
        setJSON: async (key, value, storeName) => {
            game.saved[storeName] = game.saved[storeName] || {};
            game.saved[storeName][key] = structuredClone(value);
            return true;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: () => undefined,
        getCurrentCharacterId: () => 'c1',
        getCurrentCharacterName: () => 'MarketCow',
        on: () => {},
    },
}));

const {
    default: dungeonTrackerStorage,
    mergeRunHistories,
    mergeDeletedRunsForSync,
    RUNS_STORE,
    RUNS_KEY,
    RUNS_CLEARED_KEY,
    RUNS_DELETED_KEY,
    runIdentity,
} = await import('./dungeon-tracker-storage.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { addsToRemote } = await import('../sync/sync-payload.js');

const KEYS = [RUNS_KEY, RUNS_CLEARED_KEY, RUNS_DELETED_KEY];
const CLEARED_AT = Date.parse('2026-01-05T00:00:00.000Z');
const snapshot = () => structuredClone(game.saved[RUNS_STORE] || {});
const text = (entries) => JSON.stringify({ formatVersion: 1, stores: { [RUNS_STORE]: entries } });
const run = (timestamp, duration = 500, teamKey = 'A,B') => ({ teamKey, timestamp, duration });
const ids = (runs) => (runs || []).map(runIdentity).sort();

/**
 * The automatic upload's fold, as `sync-payload.js` builds it: this device as the base and the gist incoming,
 * or — when only this device moved — the other way round. Then whether the gist holds news, asked the way a
 * pull here would fold it.
 */
function exchange(local, gist, mineMoved) {
    const merged = { ...gist };
    for (const key of KEYS) {
        if (!Object.hasOwn(local, key)) continue;
        if (!Object.hasOwn(gist, key)) {
            merged[key] = local[key];
            continue;
        }
        const { merge } = mergeForKey(RUNS_STORE, key);
        merged[key] = mineMoved ? merge(gist[key], local[key]) : merge(local[key], gist[key]);
    }
    return { merged, news: addsToRemote(text(merged), text(local), { forUpload: false }) };
}

/** What a pull applies here: each key folded by its registration's pull, with the download as context. */
function pull(local, download) {
    const out = { ...local };
    for (const key of KEYS) {
        if (!Object.hasOwn(download, key)) continue;
        out[key] = Object.hasOwn(local, key)
            ? mergeForKey(RUNS_STORE, key).foldPull(local[key], download[key], { download })
            : download[key];
    }
    return out;
}

beforeEach(() => {
    game.saved = {};
    dungeonTrackerStorage._resetCache();
    vi.useRealTimers();
});

describe('after "delete all history", the device\'s own pre-clear upload', () => {
    const before = run('2026-01-04T00:00:00.000Z');
    const twin = run('2026-01-03T00:00:00.000Z', 700);
    const third = run('2026-01-02T00:00:00.000Z', 900, 'C,D');
    const atEpoch = run(new Date(CLEARED_AT).toISOString(), 300);
    const unstampedTombstone = 'A,B||42';

    async function clearedDevice() {
        game.saved[RUNS_STORE] = {
            // A duplicate copy and runs from more than one team, as long-lived histories hold them
            [RUNS_KEY]: [before, { ...before }, twin, third, atEpoch],
            [RUNS_DELETED_KEY]: [
                { id: runIdentity(run('2026-01-01T00:00:00.000Z')), at: Date.parse('2026-01-01T00:00:00.000Z') },
                { id: unstampedTombstone, at: null },
            ],
        };
        await dungeonTrackerStorage.getAllRuns();
        const gist = snapshot();
        vi.setSystemTime(CLEARED_AT);
        await dungeonTrackerStorage.clearAllRuns();
        vi.useRealTimers();
        const after = run('2026-01-06T00:00:00.000Z');
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: after.timestamp, duration: after.duration });
        await dungeonTrackerStorage.flushPendingSave();
        return { gist, local: snapshot(), after };
    }

    test.each([false, true])('is not news, and the upload drops what the clear forgot (mineMoved %s)', async (mm) => {
        const { gist, local, after } = await clearedDevice();
        expect(ids(local[RUNS_KEY])).toEqual([runIdentity(after)]);

        const { merged, news } = exchange(local, gist, mm);

        expect(news).toBe(false);
        // Pre-clear runs, duplicates and the run stamped exactly at the epoch all stay gone
        expect(ids(merged[RUNS_KEY])).toEqual([runIdentity(after)]);
        // The pre-clear tombstone is superseded; the one no epoch can place is kept
        expect(merged[RUNS_DELETED_KEY]).toEqual([{ id: unstampedTombstone, at: null }]);
        expect(merged[RUNS_CLEARED_KEY]).toBe(CLEARED_AT);
        // The next cycle against what was just uploaded changes nothing
        expect(exchange(local, merged, mm).merged).toEqual(merged);
    });

    test('a page whose history was never loaded still reads the old copy as no news', async () => {
        const { gist, local } = await clearedDevice();
        dungeonTrackerStorage._resetCache();

        // The upload cannot prune without the epoch, but the pull and the news check see it in the download
        const { merged, news } = exchange(local, gist, false);
        expect(news).toBe(false);
        expect(pull(local, merged)).toEqual(local);
    });

    test('a run recorded after the clear that only the gist holds is still news', async () => {
        const { gist, local } = await clearedDevice();
        const peer = run('2026-01-07T00:00:00.000Z', 800);
        gist[RUNS_KEY] = [...gist[RUNS_KEY], peer];

        const { merged, news } = exchange(local, gist, false);
        expect(news).toBe(true);
        expect(ids(merged[RUNS_KEY])).toContain(runIdentity(peer));
        expect(ids(pull(local, merged)[RUNS_KEY])).toContain(runIdentity(peer));
    });
});

describe('the fold applies the epoch without guessing', () => {
    test('an unstamped run survives any epoch, in both argument orders', () => {
        const unstamped = { teamKey: 'A,B', timestamp: null, duration: 1 };
        const old = run('2026-01-04T00:00:00.000Z');
        expect(mergeRunHistories([unstamped], [old], null, CLEARED_AT)).toEqual([unstamped]);
        expect(mergeRunHistories([old], [unstamped], null, CLEARED_AT)).toEqual([unstamped]);
    });

    test('an older build\'s record with no epoch key folds as "never cleared"', () => {
        const runs = [run('2026-01-04T00:00:00.000Z'), run('2026-01-03T00:00:00.000Z')];
        const { foldPull } = mergeForKey(RUNS_STORE, RUNS_KEY);
        expect(foldPull(runs.slice(0, 1), runs.slice(1), { download: { [RUNS_KEY]: runs } })).toEqual(runs);
        expect(mergeDeletedRunsForSync([{ id: 'x', at: 5 }], [{ id: 'y', at: null }])).toEqual([
            { id: 'x', at: 5 },
            { id: 'y', at: null },
        ]);
    });
});

describe("hand-deleted runs against the device's own pre-delete upload", () => {
    test.each([false, true])('stay deleted and are not news (mineMoved %s)', async (mm) => {
        const keep = run('2026-01-04T00:00:00.000Z');
        const gone = [run('2026-01-03T00:00:00.000Z'), run('2026-01-02T00:00:00.000Z', 700, 'C,D')];
        const oldest = run('2026-01-01T00:00:00.000Z', 1);
        game.saved[RUNS_STORE] = { [RUNS_KEY]: [keep, ...gone, { ...gone[0] }, oldest] };
        await dungeonTrackerStorage.getAllRuns();
        const gist = snapshot();
        for (const each of [...gone, oldest]) await dungeonTrackerStorage.deleteRun(runIdentity(each));
        const local = snapshot();

        const { merged, news } = exchange(local, gist, mm);
        expect(news).toBe(false);
        expect(ids(merged[RUNS_KEY])).toEqual([runIdentity(keep)]);
        expect(merged[RUNS_DELETED_KEY]).toHaveLength(3);
    });
});
