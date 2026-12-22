/** @vitest-environment happy-dom
 *
 * The store needs a DOM only for the page-lifecycle handlers that flush an
 * armed save; everything else here is arithmetic over a stored list.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    saved: {},
    actionDetails: {},
    characterId: 'market123',
    characterName: 'MarketCow',
    // Flipped to stand in for a dropped IndexedDB connection
    unreadable: false,
    // Flipped to stand in for a write that drops or times out — the read
    // half of the round trip still works, only the write fails
    writeFails: false,
    // Every write, as [key, immediate]
    writes: [],
    // event name → handlers the store registered on the data manager
    listeners: {},
    /** Fired once inside the next read — lets a test land a switch inside it */
    onRead: null,
    /** Key lists of every batched read, in order */
    batches: [],
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key, storeName) => {
            // A handler may return a promise to hold this read open, which is
            // how a test lands other work inside one. What the read answers is
            // snapshotted first, as IndexedDB does: a write that lands while
            // the read is outstanding is not visible to it.
            const hold = game.onRead?.();
            if (game.unreadable) return null;
            const raw = game.saved[storeName]?.[key];
            // A clone, not the live object: `setJSON` below already clones on
            // the way in ("what IndexedDB would hold: a copy, not the live
            // array") for exactly this reason, and a read has to keep the
            // same promise. Without it, a caller free to mutate its own
            // in-memory snapshot in place — which is precisely what a stale
            // pre-await reference does when it survives one — would be
            // mutating this mock's own backing store by accident, letting a
            // real bug in the app's array handling "fix itself" the moment
            // anything reads storage again, the one thing a real IndexedDB
            // could never do.
            const value = raw == null ? raw : structuredClone(raw);
            const result = value == null ? { found: false, value: null } : { found: true, value };
            if (hold) await hold;
            return result;
        },
        // One transaction: the hook fires once and every key is snapshotted before it is held, all or nothing
        tryGetMany: async (keys, storeName) => {
            game.batches.push([...keys]);
            const hold = game.onRead?.();
            if (game.unreadable) return null;
            const result = new Map(
                keys.map((key) => {
                    const raw = game.saved[storeName]?.[key];
                    const value = raw == null ? raw : structuredClone(raw);
                    return [key, value == null ? { found: false, value: null } : { found: true, value }];
                })
            );
            if (hold) await hold;
            return result;
        },
        updateMany: async (storeName, keys, mutate) => {
            if (game.unreadable || game.writeFails) return null;
            const stored = structuredClone(game.saved[storeName] || {});
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, stored[key]])));
            const written = Object.keys(entries || {});
            for (const key of written) game.writes.push([key, true]);
            game.saved[storeName] = { ...stored, ...structuredClone(entries) };
            return { values: game.saved[storeName], written };
        },
        get: async (key, storeName, defaultValue) => game.saved[storeName]?.[key] ?? defaultValue,
        set: async (key, value, storeName) => {
            (game.saved[storeName] ||= {})[key] = value;
            return true;
        },
        getJSON: async (key, storeName, defaultValue) => game.saved[storeName]?.[key] ?? defaultValue,
        setJSON: async (key, value, storeName, immediate = false) => {
            game.writes.push([key, immediate]);
            if (game.writeFails) return false;
            game.saved[storeName] = game.saved[storeName] || {};
            // What IndexedDB would hold: a copy, not the live array
            game.saved[storeName][key] = structuredClone(value);
            return true;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: (hrid) => game.actionDetails[hrid],
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterName: () => game.characterName,
        on: (event, handler) => {
            (game.listeners[event] = game.listeners[event] || []).push(handler);
        },
    },
}));

const {
    default: dungeonTrackerStorage,
    runMatchesCharacter,
    filterRunsForCharacter,
    mergeRuns,
    mergeRunHistories,
    mergeClearEpochs,
    resetEpochClamps,
    loadEpochClamps,
    EPOCH_CLAMP_KEY,
    mergeDeletedRuns,
    pruneTombstones,
    toTombstoneMap,
    tombstoneFor,
    mergeAverageBaselines,
    applyClearEpoch,
    PERSIST_COALESCE_MS,
    RUNS_STORE,
    RUNS_KEY,
    RUNS_CLEARED_KEY,
    RUNS_DATE_REPAIR_BACKUPS_KEY,
    RUNS_DELETED_KEY,
    RUNS_DATE_REPAIR_KEY,
    AVERAGE_BASELINE_KEY,
    swapMonthDay,
    rederiveSwappedRun,
    minMaxOf,
    canonicalRunIdentity,
    runIdentity,
    mergeDeletedRunsForSync,
} = await import('./dungeon-tracker-storage.js');

const { mergeForKey } = await import('../../utils/sync-merge-registry.js');

function seedRuns(runs) {
    game.saved.unifiedRuns = { allRuns: runs };
    dungeonTrackerStorage._resetCache();
}

beforeEach(() => {
    game.batches = [];
    game.onRead = null;
    game.unreadable = false;
    game.writeFails = false;
    game.writes = [];
    dungeonTrackerStorage._resetCache();
});

describe('getDungeonKey', () => {
    test('combines dungeon hrid and tier', () => {
        expect(dungeonTrackerStorage.getDungeonKey('/actions/combat/chimerical_den', 1)).toBe(
            '/actions/combat/chimerical_den::T1'
        );
    });
});

describe('getDungeonInfo', () => {
    beforeEach(() => {
        game.actionDetails = {};
    });

    test('returns null for an unknown dungeon', () => {
        expect(dungeonTrackerStorage.getDungeonInfo('/actions/combat/nope')).toBeNull();
    });

    test('reads name and maxWaves from game data when present', () => {
        game.actionDetails['/actions/combat/chimerical_den'] = {
            name: 'Chimerical Den',
            combatZoneInfo: { dungeonInfo: { maxWaves: 50 } },
        };

        expect(dungeonTrackerStorage.getDungeonInfo('/actions/combat/chimerical_den')).toEqual({
            name: 'Chimerical Den',
            maxWaves: 50,
        });
    });

    test('falls back to the hardcoded max-wave table when game data has none', () => {
        game.actionDetails['/actions/combat/pirate_cove'] = { name: 'Pirate Cove', combatZoneInfo: {} };

        expect(dungeonTrackerStorage.getDungeonInfo('/actions/combat/pirate_cove').maxWaves).toBe(65);
    });

    test('falls back to 50 waves for the Constellation Temple when game data has none', () => {
        game.actionDetails['/actions/combat/constellation_temple'] = {
            name: 'Constellation Temple',
            combatZoneInfo: {},
        };

        expect(dungeonTrackerStorage.getDungeonInfo('/actions/combat/constellation_temple').maxWaves).toBe(50);
    });

    test('every dungeon with an entry key has the same fallback here as in the schema canary', async () => {
        const { DUNGEON_WAVE_FALLBACKS } = await import('../../core/schema-canary.js');
        const { ENTRY_KEYS } = await import('../../utils/key-ledger.js');

        for (const hrid of Object.keys(ENTRY_KEYS)) {
            game.actionDetails[hrid] = { name: hrid, combatZoneInfo: {} };
            expect(DUNGEON_WAVE_FALLBACKS[hrid], hrid).toBeGreaterThan(0);
            expect(dungeonTrackerStorage.getDungeonInfo(hrid).maxWaves, hrid).toBe(DUNGEON_WAVE_FALLBACKS[hrid]);
        }
    });

    test('derives a title-cased name from the hrid when the game gives none', () => {
        game.actionDetails['/actions/combat/enchanted_fortress'] = { combatZoneInfo: {} };

        expect(dungeonTrackerStorage.getDungeonInfo('/actions/combat/enchanted_fortress').name).toBe(
            'Enchanted Fortress'
        );
    });
});

describe('getTeamKey', () => {
    test('sorts names into a stable, order-independent key', () => {
        expect(dungeonTrackerStorage.getTeamKey(['Zed', 'Anna', 'Mike'])).toBe('Anna,Mike,Zed');
        expect(dungeonTrackerStorage.getTeamKey(['Mike', 'Zed', 'Anna'])).toBe('Anna,Mike,Zed');
    });
});

describe('getStatsByName', () => {
    beforeEach(() => {
        game.saved = {};
    });

    test('an unknown dungeon reports all zeros rather than throwing', async () => {
        seedRuns([]);
        expect(await dungeonTrackerStorage.getStatsByName('Nowhere')).toEqual({
            totalRuns: 0,
            avgTime: 0,
            fastestTime: 0,
            slowestTime: 0,
            avgWaveTime: 0,
        });
    });

    test('averages, fastest and slowest come from that dungeon only', async () => {
        seedRuns([
            { dungeonName: 'Chimerical Den', duration: 100, avgWaveTime: 2 },
            { dungeonName: 'Chimerical Den', duration: 300, avgWaveTime: 6 },
            { dungeonName: 'Sinister Circus', duration: 9999, avgWaveTime: 99 },
        ]);

        const stats = await dungeonTrackerStorage.getStatsByName('Chimerical Den');

        expect(stats.totalRuns).toBe(2);
        expect(stats.avgTime).toBe(200);
        expect(stats.fastestTime).toBe(100);
        expect(stats.slowestTime).toBe(300);
        expect(stats.avgWaveTime).toBe(4);
    });

    test('websocket-based totalTime and chat-based duration are both understood', async () => {
        seedRuns([
            { dungeonName: 'Chimerical Den', totalTime: 120 },
            { dungeonName: 'Chimerical Den', duration: 180 },
        ]);

        const stats = await dungeonTrackerStorage.getStatsByName('Chimerical Den');

        expect(stats.avgTime).toBe(150);
    });
});

describe('saveTeamRun', () => {
    test('a run recorded with per-wave times keeps them', async () => {
        seedRuns([]);
        const waveTimes = [3000, 5000, 4000];
        await dungeonTrackerStorage.saveTeamRun('C,D', {
            timestamp: '2026-01-05T00:00:00Z',
            duration: 12000,
            dungeonName: 'Chimerical Den',
            waveTimes,
            avgWaveTime: 4000,
        });

        const [saved] = await dungeonTrackerStorage.getAllRuns();
        expect(saved.waveTimes).toEqual(waveTimes);
        expect(saved.avgWaveTime).toBe(4000);
    });

    test('a chat run, which carries no waves, is stored with none', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.saveTeamRun('C,D', {
            timestamp: '2026-01-05T00:00:00Z',
            duration: 12000,
            dungeonName: 'Chimerical Den',
        });

        const [saved] = await dungeonTrackerStorage.getAllRuns();
        expect(saved.waveTimes).toBeNull();
        expect(saved.avgWaveTime).toBeNull();
    });

    test('a tracker run arriving as a duplicate of a chat run fills in its wave times', async () => {
        seedRuns([]);
        const base = { timestamp: '2026-01-05T00:00:00Z', duration: 12000, dungeonName: 'Chimerical Den' };
        await dungeonTrackerStorage.saveTeamRun('C,D', base); // chat saw it first: no waves, no tier
        await dungeonTrackerStorage.saveTeamRun('C,D', {
            ...base,
            tier: 2,
            waveTimes: [3000, 5000, 4000],
            avgWaveTime: 4000,
        });

        const runs = await dungeonTrackerStorage.getAllRuns();
        expect(runs).toHaveLength(1);
        expect(runs[0].waveTimes).toEqual([3000, 5000, 4000]);
        expect(runs[0].avgWaveTime).toBe(4000);
        expect(runs[0].tier).toBe(2);
    });

    test('a chat copy of a run with no tier never changes a live copy’s tier, in either order', async () => {
        seedRuns([]);
        const base = { timestamp: '2026-01-05T00:00:00Z', duration: 12000, dungeonName: 'Chimerical Den' };
        await dungeonTrackerStorage.saveTeamRun('C,D', { ...base, tier: 2 }); // live first
        await dungeonTrackerStorage.saveTeamRun('C,D', base);
        const other = { ...base, timestamp: '2026-01-06T00:00:00Z' };
        await dungeonTrackerStorage.saveTeamRun('C,D', other); // chat first
        await dungeonTrackerStorage.saveTeamRun('C,D', { ...other, tier: 1 });

        const runs = await dungeonTrackerStorage.getAllRuns();
        expect(runs.map((run) => run.tier).sort()).toEqual([1, 2]);
    });

    test('a chat run arriving as a duplicate does not erase a tracker run’s wave times', async () => {
        seedRuns([]);
        const base = { timestamp: '2026-01-05T00:00:00Z', duration: 12000, dungeonName: 'Chimerical Den' };
        await dungeonTrackerStorage.saveTeamRun('C,D', { ...base, waveTimes: [3000, 5000, 4000], avgWaveTime: 4000 });
        await dungeonTrackerStorage.saveTeamRun('C,D', base);

        const runs = await dungeonTrackerStorage.getAllRuns();
        expect(runs).toHaveLength(1);
        expect(runs[0].waveTimes).toEqual([3000, 5000, 4000]);
    });

    beforeEach(() => {
        game.saved = {};
    });

    test('saves a new run to the front of the list', async () => {
        seedRuns([{ timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 }]);

        const saved = await dungeonTrackerStorage.saveTeamRun('C,D', {
            timestamp: '2026-01-02T00:00:00Z',
            duration: 700,
            dungeonName: 'Chimerical Den',
        });
        await dungeonTrackerStorage.flushPendingSave();

        expect(saved).toBe(true);
        const allRuns = game.saved.unifiedRuns.allRuns;
        expect(allRuns).toHaveLength(2);
        expect(allRuns[0].teamKey).toBe('C,D');
        expect(allRuns[0].team).toEqual(['C', 'D']);
        expect(allRuns[0].validated).toBe(true);
        expect(allRuns[0].source).toBe('chat');
    });

    test('a run within 10s, same team, and duration within 2s of an existing one is a duplicate', async () => {
        seedRuns([{ timestamp: '2026-01-01T00:00:00.000Z', teamKey: 'A,B', duration: 500 }]);

        const saved = await dungeonTrackerStorage.saveTeamRun('A,B', {
            timestamp: '2026-01-01T00:00:05.000Z',
            duration: 501,
            dungeonName: 'Chimerical Den',
        });

        expect(saved).toBe(false);
        expect(game.saved.unifiedRuns.allRuns).toHaveLength(1);
    });

    test('a backfilled run and the tracker’s own record of it are one run', async () => {
        // The tracker banks the server's millisecond stamp for the key count
        // that opened the run; the chat backfill can only read that same
        // message's rendered stamp, which the game prints truncated to the
        // second. Same run, same start second, and the durations each route
        // measured need not agree to within the two seconds the tolerance
        // check allows.
        seedRuns([{ timestamp: '2026-01-01T00:00:00.431Z', teamKey: 'A,B', duration: 600_000 }]);

        const saved = await dungeonTrackerStorage.saveTeamRun('A,B', {
            timestamp: '2026-01-01T00:00:00.000Z',
            duration: 594_000,
            dungeonName: 'Chimerical Den',
        });

        expect(saved).toBe(false);
        expect(game.saved.unifiedRuns.allRuns).toHaveLength(1);
    });

    test('a different team at the same moment is not a duplicate', async () => {
        seedRuns([{ timestamp: '2026-01-01T00:00:00.000Z', teamKey: 'A,B', duration: 500 }]);

        const saved = await dungeonTrackerStorage.saveTeamRun('C,D', {
            timestamp: '2026-01-01T00:00:01.000Z',
            duration: 500,
            dungeonName: 'Chimerical Den',
        });

        expect(saved).toBe(true);
    });

    test('a similar run outside the 10s window is not a duplicate', async () => {
        seedRuns([{ timestamp: '2026-01-01T00:00:00.000Z', teamKey: 'A,B', duration: 500 }]);

        const saved = await dungeonTrackerStorage.saveTeamRun('A,B', {
            timestamp: '2026-01-01T00:00:15.000Z',
            duration: 500,
            dungeonName: 'Chimerical Den',
        });

        expect(saved).toBe(true);
    });

    test('missing dungeonName defaults to Unknown', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: '2026-01-01T00:00:00Z', duration: 500 });
        await dungeonTrackerStorage.flushPendingSave();

        expect(game.saved.unifiedRuns.allRuns[0].dungeonName).toBe('Unknown');
    });

    test('reads work from memory; a save folds in whatever storage holds', async () => {
        seedRuns([{ timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 }]);
        await dungeonTrackerStorage.getAllRuns();

        // Storage emptied behind memory's back loses nothing: memory still has it
        game.saved.unifiedRuns.allRuns = [];
        await dungeonTrackerStorage.saveTeamRun('C,D', { timestamp: '2026-01-02T00:00:00Z', duration: 700 });
        await dungeonTrackerStorage.flushPendingSave();

        expect((await dungeonTrackerStorage.getAllRuns()).map((r) => r.teamKey)).toEqual(['C,D', 'A,B']);
        expect(game.saved.unifiedRuns.allRuns.map((r) => r.teamKey)).toEqual(['C,D', 'A,B']);
    });

    test('a burst of appends costs one read-merge-write, not one per run', async () => {
        seedRuns([]);
        // A chat backfill: several runs recovered in one sweep. Each used to
        // read the whole history back and re-sort it before writing
        for (let i = 0; i < 5; i += 1) {
            await dungeonTrackerStorage.saveTeamRun('A,B', {
                timestamp: `2026-01-0${i + 1}T00:00:00Z`,
                duration: 500,
            });
        }

        // Nothing on disk yet, and every reader already sees all five
        expect(game.writes).toEqual([]);
        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(5);

        await dungeonTrackerStorage.flushPendingSave();

        expect(game.writes).toHaveLength(1);
        expect(game.saved.unifiedRuns.allRuns).toHaveLength(5);
    });

    test('a deferred save commits atomically after the owner’s coalescing window', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: '2026-01-01T00:00:00Z', duration: 500 });
        await new Promise((resolve) => setTimeout(resolve, PERSIST_COALESCE_MS + 20));

        expect(game.writes.map(([, immediate]) => immediate)).toEqual([true]);
        expect(game.saved.unifiedRuns.allRuns).toHaveLength(1);
    });

    test('the page going away flushes a save still inside its coalescing window', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: '2026-01-01T00:00:00Z', duration: 500 });

        // Nothing has reached the store yet, so storage.flushAll() has nothing
        // of ours to drain — the run exists only in this object
        expect(game.writes).toEqual([]);

        // No manual flush: the handler is the whole point
        window.dispatchEvent(new Event('pagehide'));
        await dungeonTrackerStorage._persistChain;

        expect(game.writes).toEqual([['allRuns', true]]);
        expect(game.saved.unifiedRuns.allRuns).toHaveLength(1);
    });

    test('a tab hidden inside the window flushes too', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: '2026-01-01T00:00:00Z', duration: 500 });

        expect(game.writes).toEqual([]);

        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        await dungeonTrackerStorage._persistChain;

        expect(game.writes).toEqual([['allRuns', true]]);
        expect(game.saved.unifiedRuns.allRuns).toHaveLength(1);
    });

    test('a character switch writes the departing character’s run first', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: '2026-01-01T00:00:00Z', duration: 500 });

        expect(game.listeners.character_switching || []).not.toHaveLength(0);
        for (const handler of game.listeners.character_switching) handler({});
        await dungeonTrackerStorage._persistChain;

        expect(game.saved.unifiedRuns.allRuns).toHaveLength(1);
    });

    test('forgetting everything disarms a save that would have merged it back', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: '2026-01-01T00:00:00Z', duration: 500 });
        await dungeonTrackerStorage.clearAllRuns();

        await new Promise((resolve) => setTimeout(resolve, PERSIST_COALESCE_MS + 20));

        expect(game.saved.unifiedRuns.allRuns).toEqual([]);
    });

    test('the run history and its four related records are read in one transaction', async () => {
        const run = { timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 };
        // Cleared-at present, tombstones, the clear exception and repair backups absent: an absent key is not an unreadable one
        game.saved.unifiedRuns = { allRuns: [run], allRunsClearedAt: 0 };
        dungeonTrackerStorage._resetCache();
        game.batches = [];

        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([run]);

        expect(game.batches).toHaveLength(1);
        expect(game.batches[0]).toEqual(
            expect.arrayContaining([RUNS_KEY, RUNS_CLEARED_KEY, RUNS_DELETED_KEY, RUNS_DATE_REPAIR_BACKUPS_KEY])
        );
        expect(game.batches[0]).toHaveLength(5);
    });

    test('a batch that could not be read leaves the history unloaded, then a later read loads it', async () => {
        const run = { timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 };
        seedRuns([run]);
        game.unreadable = true;
        expect(await dungeonTrackerStorage.getAllRunsOrNull()).toBeNull();
        game.unreadable = false;
        expect(await dungeonTrackerStorage.getAllRunsOrNull()).toEqual([run]);
    });

    test('a run is not written over a history that could not be read first', async () => {
        seedRuns([{ timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 }]);
        game.unreadable = true;

        const saved = await dungeonTrackerStorage.saveTeamRun('C,D', {
            timestamp: '2026-01-02T00:00:00Z',
            duration: 700,
        });

        expect(saved).toBe(false);
        expect(game.writes).toEqual([]);
        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);

        // Once storage reads again the history is there and the save lands
        game.unreadable = false;
        expect(
            await dungeonTrackerStorage.saveTeamRun('C,D', { timestamp: '2026-01-02T00:00:00Z', duration: 700 })
        ).toBe(true);
        await dungeonTrackerStorage.flushPendingSave();
        expect(game.saved.unifiedRuns.allRuns).toHaveLength(2);
    });

    test('getAllRuns hands out a copy, so a caller sorting it cannot reorder the store', async () => {
        seedRuns([
            { timestamp: '2026-01-02T00:00:00Z', teamKey: 'A,B', duration: 500 },
            { timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 },
        ]);
        const runs = await dungeonTrackerStorage.getAllRuns();
        runs.reverse();
        expect((await dungeonTrackerStorage.getAllRuns())[0].timestamp).toBe('2026-01-02T00:00:00Z');
    });
});

describe('importRuns', () => {
    function importedRun(overrides = {}) {
        return {
            teamKey: 'A,B',
            team: ['A', 'B'],
            dungeonName: 'Chimerical Den',
            tier: 1,
            duration: 300_000,
            timestamp: '2026-01-01T00:00:00.000Z',
            recordedBy: 'someoneElse',
            ...overrides,
        };
    }

    test('an import into empty storage adds every run, unchanged', async () => {
        seedRuns([]);
        const result = await dungeonTrackerStorage.importRuns([importedRun()]);

        expect(result).toEqual({ added: 1, alreadyPresent: 0, ok: true });
        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([importedRun()]);
    });

    test('re-importing the same file a second time adds nothing', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.importRuns([importedRun()]);
        const second = await dungeonTrackerStorage.importRuns([importedRun()]);

        expect(second).toEqual({ added: 0, alreadyPresent: 1, ok: true });
        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(1);
    });

    test('a merge with one overlapping run and one new one adds only the new one', async () => {
        seedRuns([importedRun()]);
        const result = await dungeonTrackerStorage.importRuns([
            importedRun(), // already present
            importedRun({ timestamp: '2026-01-02T00:00:00.000Z' }), // new
        ]);

        expect(result).toEqual({ added: 1, alreadyPresent: 1, ok: true });
        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(2);
    });

    test('an identity match is exact — teamKey, timestamp and duration together, not any one alone', async () => {
        seedRuns([importedRun()]);
        // Same team and timestamp, different duration: a different run, not the one already stored
        const result = await dungeonTrackerStorage.importRuns([importedRun({ duration: 400_000 })]);

        expect(result).toEqual({ added: 1, alreadyPresent: 0, ok: true });
        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(2);
    });

    test('a run whose identity was deliberately deleted is not resurrected by an import', async () => {
        seedRuns([importedRun()]);
        await dungeonTrackerStorage.deleteRun('A,B|2026-01-01T00:00:00.000Z|300000');

        const result = await dungeonTrackerStorage.importRuns([importedRun()]);

        expect(result).toEqual({ added: 0, alreadyPresent: 1, ok: true });
        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);
    });

    test('deleting one of two runs that share a timestamp leaves the other, and re-import restores neither', async () => {
        const mine = importedRun({ duration: 300_000 });
        const partymates = importedRun({ duration: 301_000, recordedBy: 'partymate' });
        seedRuns([mine, partymates]);

        await dungeonTrackerStorage.deleteRun(runIdentity(mine));

        expect((await dungeonTrackerStorage.getAllRuns()).map((r) => r.duration)).toEqual([301_000]);
        // The tombstone deleteRun wrote is the one the import dedupe checks
        const result = await dungeonTrackerStorage.importRuns([mine]);
        expect(result).toEqual({ added: 0, alreadyPresent: 1, ok: true });
        expect((await dungeonTrackerStorage.getAllRuns()).map((r) => r.duration)).toEqual([301_000]);
    });

    test('an empty import list is a no-op that does not touch storage', async () => {
        seedRuns([importedRun()]);
        const writesBefore = game.writes.length;

        const result = await dungeonTrackerStorage.importRuns([]);

        expect(result).toEqual({ added: 0, alreadyPresent: 0, ok: true });
        expect(game.writes.length).toBe(writesBefore);
    });

    test('imported runs merge with whatever another tab has already written, like any other save', async () => {
        seedRuns([importedRun()]);
        // A second tab wrote a run of its own since this tab last read
        game.saved.unifiedRuns.allRuns.push(importedRun({ timestamp: '2026-01-03T00:00:00.000Z' }));

        await dungeonTrackerStorage.importRuns([importedRun({ timestamp: '2026-01-02T00:00:00.000Z' })]);

        const stored = game.saved.unifiedRuns.allRuns.map((r) => r.timestamp).sort();
        expect(stored).toEqual(['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z']);
    });

    test('a read that could not be made refuses the whole import rather than guessing', async () => {
        seedRuns([]);
        game.unreadable = true;

        const result = await dungeonTrackerStorage.importRuns([importedRun()]);

        expect(result).toEqual({ added: 0, alreadyPresent: 0, ok: false });
        game.unreadable = false;
        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);
    });

    test('a write that fails is reported as ok: false, not a silent success', async () => {
        seedRuns([]);
        game.writeFails = true;

        const result = await dungeonTrackerStorage.importRuns([importedRun()]);

        expect(result).toEqual({ added: 1, alreadyPresent: 0, ok: false });
    });

    test(
        'a failed write still keeps the merged run in memory — the next successful save retries it, ' +
            'exactly as saveTeamRun leaves an unshifted run in memory without checking its own persist',
        async () => {
            seedRuns([]);
            game.writeFails = true;
            await dungeonTrackerStorage.importRuns([importedRun()]);

            // Nothing reached the stored key while writes were failing —
            // still the empty list `seedRuns` put there, not the merged run
            expect(game.saved.unifiedRuns[RUNS_KEY]).toEqual([]);
            // But memory has it, so a caller reading right back gets the run
            expect(await dungeonTrackerStorage.getAllRuns()).toEqual([importedRun()]);

            // The next save that can actually land — from any source — retries it
            game.writeFails = false;
            await dungeonTrackerStorage.saveTeamRun('C,D', { timestamp: '2026-02-01T00:00:00.000Z', duration: 100 });
            await dungeonTrackerStorage.flushPendingSave();

            const stored = game.saved.unifiedRuns[RUNS_KEY].map((r) => r.timestamp).sort();
            expect(stored).toEqual(['2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z']);
        }
    );

    test('a run stamped at or before "delete all history" is left out, not resurrected', async () => {
        vi.setSystemTime(Date.parse('2026-01-05T00:00:00.000Z'));
        seedRuns([]);
        await dungeonTrackerStorage.clearAllRuns();
        expect(game.saved.unifiedRuns[RUNS_CLEARED_KEY]).toBe(Date.parse('2026-01-05T00:00:00.000Z'));

        // An old backup — or an older peer's export — naming a run from
        // before the clear
        const result = await dungeonTrackerStorage.importRuns([importedRun({ timestamp: '2026-01-04T00:00:00.000Z' })]);

        expect(result).toEqual({ added: 0, alreadyPresent: 1, ok: true });
        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);
        vi.useRealTimers();
    });

    test('a run stamped exactly at the clear epoch is covered by it; one millisecond after is not', async () => {
        const clearedAt = Date.parse('2026-01-05T00:00:00.000Z');
        vi.setSystemTime(clearedAt);
        seedRuns([]);
        await dungeonTrackerStorage.clearAllRuns();

        const atEpoch = await dungeonTrackerStorage.importRuns([
            importedRun({ timestamp: new Date(clearedAt).toISOString() }),
        ]);
        expect(atEpoch).toEqual({ added: 0, alreadyPresent: 1, ok: true });

        const afterEpoch = await dungeonTrackerStorage.importRuns([
            importedRun({ timestamp: new Date(clearedAt + 1).toISOString() }),
        ]);
        expect(afterEpoch).toEqual({ added: 1, alreadyPresent: 0, ok: true });
        vi.useRealTimers();
    });

    test('a run recorded after the clear imports normally — the epoch only covers what came before it', async () => {
        vi.setSystemTime(Date.parse('2026-01-05T00:00:00.000Z'));
        seedRuns([]);
        await dungeonTrackerStorage.clearAllRuns();

        const result = await dungeonTrackerStorage.importRuns([importedRun({ timestamp: '2026-01-06T00:00:00.000Z' })]);

        expect(result).toEqual({ added: 1, alreadyPresent: 0, ok: true });
        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(1);
        vi.useRealTimers();
    });

    test('a retry where everything is now a duplicate still attempts the persist, not a silent ok: true', async () => {
        seedRuns([]);
        game.writeFails = true;

        const first = await dungeonTrackerStorage.importRuns([importedRun()]);
        expect(first).toEqual({ added: 1, alreadyPresent: 0, ok: false });

        // The same file, imported again while the write is still failing: the
        // run is already `known` in memory, so there is nothing new to merge
        // — but memory itself has never reached storage, and reporting
        // success here is exactly what told the user their import was safe
        // right before a reload lost it
        const retryStillFailing = await dungeonTrackerStorage.importRuns([importedRun()]);
        expect(retryStillFailing).toEqual({ added: 0, alreadyPresent: 1, ok: false });
        // Still the empty list `seedRuns` put there — the write never landed
        expect(game.saved.unifiedRuns[RUNS_KEY]).toEqual([]);

        game.writeFails = false;
        const retryOnceFixed = await dungeonTrackerStorage.importRuns([importedRun()]);
        expect(retryOnceFixed).toEqual({ added: 0, alreadyPresent: 1, ok: true });
        expect(game.saved.unifiedRuns[RUNS_KEY]).toEqual([importedRun()]);
    });

    test('a retry that genuinely has nothing new and already landed reports ok: true without re-adding anything', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.importRuns([importedRun()]);

        const writesBefore = game.writes.length;
        const result = await dungeonTrackerStorage.importRuns([importedRun()]);

        expect(result).toEqual({ added: 0, alreadyPresent: 1, ok: true });
        // Still costs a read-merge-write — the whole point is that this path
        // no longer trusts "nothing new" to mean "already saved" — but that
        // write changes nothing on disk
        expect(game.writes.length).toBeGreaterThan(writesBefore);
        expect(game.saved.unifiedRuns[RUNS_KEY]).toEqual([importedRun()]);
    });

    describe('identity comparison is canonical on both sides', () => {
        test('a stored run spelled without milliseconds is recognized as the same run as a canonical import', async () => {
            // What an import written before timestamps were canonicalized on
            // the way in could already have left sitting in storage — a
            // technically-valid ISO string that is not the exact shape
            // `new Date(...).toISOString()` always produces
            const nonCanonical = importedRun({ timestamp: '2026-01-01T00:00:00Z' });
            seedRuns([nonCanonical]);

            // The same run, re-exported and re-imported today: canonical
            const canonical = importedRun({ timestamp: '2026-01-01T00:00:00.000Z' });
            const result = await dungeonTrackerStorage.importRuns([canonical]);

            expect(result).toEqual({ added: 0, alreadyPresent: 1, ok: true });
            expect(await dungeonTrackerStorage.getAllRuns()).toEqual([nonCanonical]);
        });

        test('a run deleted while stored non-canonically is not resurrected by a canonically-spelled re-import', async () => {
            const nonCanonical = importedRun({ timestamp: '2026-01-01T00:00:00Z' });
            seedRuns([nonCanonical]);
            await dungeonTrackerStorage.deleteRun('A,B|2026-01-01T00:00:00Z|300000');
            expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);

            const canonical = importedRun({ timestamp: '2026-01-01T00:00:00.000Z' });
            const result = await dungeonTrackerStorage.importRuns([canonical]);

            expect(result).toEqual({ added: 0, alreadyPresent: 1, ok: true });
            expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);
        });

        test('a genuinely different run at a nearby but distinct instant still imports', async () => {
            seedRuns([importedRun({ timestamp: '2026-01-01T00:00:00.000Z' })]);

            const result = await dungeonTrackerStorage.importRuns([
                importedRun({ timestamp: '2026-01-01T00:00:01.000Z' }),
            ]);

            expect(result).toEqual({ added: 1, alreadyPresent: 0, ok: true });
            expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(2);
        });
    });
});

describe('importRuns racing another mutator on the same cold load', () => {
    function importedRun(overrides = {}) {
        return {
            teamKey: 'A,B',
            team: ['A', 'B'],
            dungeonName: 'Chimerical Den',
            tier: 1,
            duration: 300_000,
            timestamp: '2026-01-01T00:00:00.000Z',
            recordedBy: 'someoneElse',
            ...overrides,
        };
    }

    test('an import and a live completion that both land on the same held cold load lose neither run', async () => {
        seedRuns([]);
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });

        // Both calls have to be registered on the SAME still-pending cold
        // load before either one's synchronous merge logic runs — holding
        // the very first read open (as `scrubOutlierRuns`'s own "a read
        // still in flight" test does) is what makes that deterministic
        // rather than a race against however fast the mock happens to
        // resolve. `importRuns` is started first, so once the hold releases
        // its continuation — which runs before an untouched `_loadRuns`
        // would ever call storage again — resumes first: its own
        // `_index()` swap of `_runs` is exactly what orphans `saveTeamRun`'s
        // captured snapshot if `saveTeamRun` unshifts onto that snapshot
        // instead of the live `_runs`.
        game.onRead = () => held;
        const imported = dungeonTrackerStorage.importRuns([importedRun()]);
        const saved = dungeonTrackerStorage.saveTeamRun('C,D', {
            timestamp: '2026-01-02T00:00:00.000Z',
            duration: 700,
        });
        game.onRead = null;

        release();
        expect(await imported).toEqual({ added: 1, alreadyPresent: 0, ok: true });
        expect(await saved).toBe(true);

        // Read in memory, before any further persist round-trips it through
        // the mock's `tryGet` — which hands back the very array object it
        // was given, not a fresh copy the way real IndexedDB's structured
        // clone would. That aliasing is exactly what would paper over this
        // bug if the assertion went through storage instead: the orphaned
        // array `saveTeamRun` would have unshifted onto, pre-fix, happens to
        // be the mock's own backing object for the seeded empty list, so a
        // later disk read would show the live run whether or not `_runs`
        // itself ever held it. `_runs` — what every reader actually goes
        // through — is the one place the loss cannot hide.
        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(2);

        await dungeonTrackerStorage.flushPendingSave();
        const stored = game.saved.unifiedRuns[RUNS_KEY].map((r) => r.timestamp).sort();
        expect(stored).toEqual(['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z']);
    });

    test('the reverse order — a live completion started first — loses neither run either', async () => {
        seedRuns([]);
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });

        game.onRead = () => held;
        const saved = dungeonTrackerStorage.saveTeamRun('C,D', {
            timestamp: '2026-01-02T00:00:00.000Z',
            duration: 700,
        });
        const imported = dungeonTrackerStorage.importRuns([importedRun()]);
        game.onRead = null;

        release();
        expect(await saved).toBe(true);
        expect(await imported).toEqual({ added: 1, alreadyPresent: 0, ok: true });

        // In memory first — see the comment in the previous test for why a
        // disk round-trip alone cannot be trusted to catch this
        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(2);

        await dungeonTrackerStorage.flushPendingSave();
        const stored = game.saved.unifiedRuns[RUNS_KEY].map((r) => r.timestamp).sort();
        expect(stored).toEqual(['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z']);
    });

    test('two imports racing the same cold load both land, not just whichever resumes last', async () => {
        seedRuns([]);

        const first = dungeonTrackerStorage.importRuns([importedRun()]);
        const second = dungeonTrackerStorage.importRuns([importedRun({ timestamp: '2026-01-02T00:00:00.000Z' })]);

        expect(await first).toEqual({ added: 1, alreadyPresent: 0, ok: true });
        expect(await second).toEqual({ added: 1, alreadyPresent: 0, ok: true });

        const stored = game.saved.unifiedRuns[RUNS_KEY].map((r) => r.timestamp).sort();
        expect(stored).toEqual(['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z']);
    });
});

describe('deleting runs', () => {
    test('deleteRun drops the run by identity and writes at once', async () => {
        seedRuns([
            { timestamp: '2026-01-02T00:00:00Z', teamKey: 'A,B', duration: 500 },
            { timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 },
        ]);

        await dungeonTrackerStorage.deleteRun('A,B|2026-01-01T00:00:00Z|500');

        // The tombstone and remaining list commit in the same transaction
        expect(game.writes).toEqual([
            ['allRuns', true],
            ['allRunsDeleted', true],
        ]);
        expect(game.saved.unifiedRuns.allRuns.map((r) => r.timestamp)).toEqual(['2026-01-02T00:00:00Z']);
        // The duplicate check no longer sees the deleted run either
        expect(
            await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: '2026-01-01T00:00:00Z', duration: 500 })
        ).toBe(true);
    });

    test('a run in progress when history is cleared is still recorded and kept when it ends', async () => {
        const started = Date.now() - 5 * 60 * 1000;
        seedRuns([{ timestamp: new Date(started - 3600000).toISOString(), teamKey: 'A,B', duration: 500 }]);

        await dungeonTrackerStorage.clearAllRuns({ inProgressStart: started });
        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);

        // The run ends after the clear and is stamped with its start, which predates the clear
        const startedAt = new Date(started).toISOString();
        expect(await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: startedAt, duration: 300000 })).toBe(true);
        await dungeonTrackerStorage.flushPendingSave();

        // A fresh load folds the clear epoch over the stored list: the run must survive it
        dungeonTrackerStorage._resetCache();
        const runs = await dungeonTrackerStorage.getAllRuns();
        expect(runs.map((r) => r.timestamp)).toEqual([startedAt]);
        // The epoch itself is the clear's own moment (not moved back), with the spared run recorded beside it
        expect(game.saved.unifiedRuns.allRunsClearedAt).toBeGreaterThan(started + 60000);
        expect(game.saved.unifiedRuns.allRunsClearKeep).toMatchObject({ characterId: 'market123', start: started });
    });

    test('deleting the run a clear spared removes it for good, through a reload', async () => {
        const started = Date.now() - 5 * 60 * 1000;
        seedRuns([]);
        await dungeonTrackerStorage.clearAllRuns({ inProgressStart: started });
        const startedAt = new Date(started).toISOString();
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: startedAt, duration: 300000 });
        await dungeonTrackerStorage.flushPendingSave();
        await dungeonTrackerStorage.deleteRun(runIdentity({ teamKey: 'A,B', timestamp: startedAt, duration: 300000 }));
        await dungeonTrackerStorage.flushPendingSave();

        dungeonTrackerStorage._resetCache();
        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);
        // The sync fold keeps that tombstone too, or a peer's copy would bring the run back
        const tombstones = mergeDeletedRunsForSync(
            game.saved.unifiedRuns.allRunsDeleted,
            null,
            game.saved.unifiedRuns.allRunsClearedAt,
            game.saved.unifiedRuns.allRunsClearKeep
        );
        expect(tombstones).toHaveLength(1);
    });

    test('a resume that moves the in-progress start moves the exception with it', async () => {
        const started = Date.now() - 20 * 60 * 1000;
        seedRuns([]);
        await dungeonTrackerStorage.clearAllRuns({ inProgressStart: started });
        await dungeonTrackerStorage.flushPendingSave();

        // Paused for 12 minutes: the run is now stamped 12 minutes later, past the 5 minute window
        const shifted = started + 12 * 60 * 1000;
        expect(await dungeonTrackerStorage.moveClearKeepStart(shifted, started)).toBe(true);
        expect(game.saved.unifiedRuns.allRunsClearKeep.start).toBe(shifted);

        const startedAt = new Date(shifted).toISOString();
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: startedAt, duration: 300000 });
        await dungeonTrackerStorage.flushPendingSave();
        dungeonTrackerStorage._resetCache();
        expect((await dungeonTrackerStorage.getAllRuns()).map((r) => r.timestamp)).toEqual([startedAt]);
        // Never backwards, and a different character's record is not moved
        expect(await dungeonTrackerStorage.moveClearKeepStart(started, started)).toBe(false);
    });

    test("a later dungeon's resume leaves the spared run's exception where it is", async () => {
        const started = Date.now() - 60 * 60 * 1000;
        seedRuns([]);
        await dungeonTrackerStorage.clearAllRuns({ inProgressStart: started });
        // Run A finished; dungeon B began 40 minutes later, paused, and resumed 12 minutes after
        const bStart = started + 40 * 60 * 1000;
        expect(await dungeonTrackerStorage.moveClearKeepStart(bStart + 12 * 60 * 1000, bStart)).toBe(false);
        expect(dungeonTrackerStorage.clearKeep().start).toBe(started);
    });

    test("a clear spares only the clearing character's run near the recorded start", async () => {
        const started = Date.now() - 5 * 60 * 1000;
        seedRuns([]);
        await dungeonTrackerStorage.clearAllRuns({ inProgressStart: started });

        // An alt's run finished meanwhile, a run of this character far from the start, and the kept run itself
        const stamp = (ms) => new Date(ms).toISOString();
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: stamp(started + 60000), duration: 100000 });
        game.characterId = 'alt456';
        game.characterName = 'AltCow';
        await dungeonTrackerStorage.saveTeamRun('C,D', { timestamp: stamp(started + 1000), duration: 200000 });
        game.characterId = 'market123';
        game.characterName = 'MarketCow';
        await dungeonTrackerStorage.saveTeamRun('E,F', { timestamp: stamp(started - 20 * 60000), duration: 300000 });
        await dungeonTrackerStorage.saveTeamRun('G,H', { timestamp: stamp(started + 2000), duration: 400000 });
        await dungeonTrackerStorage.flushPendingSave();

        dungeonTrackerStorage._resetCache();
        const runs = await dungeonTrackerStorage.getAllRuns();
        expect(runs.map((r) => r.duration)).toEqual([100000, 400000]);
    });

    test('clearAllRuns empties the list and writes at once', async () => {
        seedRuns([{ timestamp: '2026-01-02T00:00:00Z', teamKey: 'A,B', duration: 500 }]);

        await dungeonTrackerStorage.clearAllRuns();

        // The clear epoch beside the emptied list, so a pull cannot undo it,
        // and the tombstone set pruned against it in the same transaction
        expect(game.writes).toEqual([
            ['allRuns', true],
            ['allRunsDeleted', true],
            ['allRunsClearedAt', true],
        ]);
        expect(game.saved.unifiedRuns.allRuns).toEqual([]);
        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);
    });
});

describe('a second tab writing the same account-wide key', () => {
    beforeEach(() => {
        game.saved = {};
    });

    // A real read hands back a fresh deserialized array, so the other tab's
    // append must not be visible through the array this tab already holds
    function otherTabAppends(run) {
        game.saved.unifiedRuns.allRuns = [...structuredClone(game.saved.unifiedRuns.allRuns), run];
    }

    test("a save keeps the other tab's runs instead of overwriting them", async () => {
        seedRuns([{ timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 }]);
        await dungeonTrackerStorage.getAllRuns();

        // The other tab records a run after this one read the list
        otherTabAppends({ timestamp: '2026-01-01T12:00:00Z', teamKey: 'X,Y', duration: 400 });

        await dungeonTrackerStorage.saveTeamRun('C,D', { timestamp: '2026-01-02T00:00:00Z', duration: 700 });
        await dungeonTrackerStorage.flushPendingSave();

        expect(game.saved.unifiedRuns.allRuns.map((r) => r.teamKey)).toEqual(['C,D', 'X,Y', 'A,B']);
        expect((await dungeonTrackerStorage.getAllRuns()).map((r) => r.teamKey)).toEqual(['C,D', 'X,Y', 'A,B']);
    });

    test('the same run seen by both tabs is kept once', async () => {
        seedRuns([{ timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 }]);
        await dungeonTrackerStorage.getAllRuns();

        // Byte-identical copy of what memory already holds
        otherTabAppends({ timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 });

        await dungeonTrackerStorage.saveTeamRun('C,D', { timestamp: '2026-01-02T00:00:00Z', duration: 700 });
        await dungeonTrackerStorage.flushPendingSave();

        expect(game.saved.unifiedRuns.allRuns).toHaveLength(2);
    });

    test('deleteRun with a bare timestamp removes nothing', async () => {
        seedRuns([
            { timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 },
            { timestamp: '2026-01-01T00:00:00Z', teamKey: 'C,D', duration: 700 },
        ]);

        await dungeonTrackerStorage.deleteRun('2026-01-01T00:00:00Z');

        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(2);
    });

    test('a deleted run is not resurrected by a later merge', async () => {
        seedRuns([
            { timestamp: '2026-01-02T00:00:00Z', teamKey: 'A,B', duration: 500 },
            { timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 },
        ]);

        await dungeonTrackerStorage.deleteRun('A,B|2026-01-01T00:00:00Z|500');
        // A copy written before the delete landed comes back — a slow tab, a sync pull
        otherTabAppends({ timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 });

        await dungeonTrackerStorage.saveTeamRun('C,D', { timestamp: '2026-01-03T00:00:00Z', duration: 700 });
        await dungeonTrackerStorage.flushPendingSave();

        expect(game.saved.unifiedRuns.allRuns.map((r) => r.timestamp)).toEqual([
            '2026-01-03T00:00:00Z',
            '2026-01-02T00:00:00Z',
        ]);
    });

    test('a scrubbed outlier stays scrubbed across a later merge', async () => {
        const group = Array.from({ length: 5 }, (_, i) => ({
            dungeonName: 'Chimerical Den',
            teamKey: 'A,B',
            tier: 0,
            timestamp: `2026-01-0${i + 1}T00:00:00Z`,
            duration: 100,
        }));
        const outlier = {
            dungeonName: 'Chimerical Den',
            teamKey: 'A,B',
            tier: 0,
            timestamp: '2026-01-06T00:00:00Z',
            duration: 5000,
        };
        seedRuns([...group, outlier]);

        expect(await dungeonTrackerStorage.scrubOutlierRuns()).toBe(1);
        otherTabAppends({ ...outlier });

        await dungeonTrackerStorage.saveTeamRun('C,D', { timestamp: '2026-01-07T00:00:00Z', duration: 700 });
        await dungeonTrackerStorage.flushPendingSave();

        expect(game.saved.unifiedRuns.allRuns.some((r) => r.duration === 5000)).toBe(false);
    });

    test('clearAllRuns empties the key outright rather than merging it back', async () => {
        seedRuns([{ timestamp: '2026-01-02T00:00:00Z', teamKey: 'A,B', duration: 500 }]);
        await dungeonTrackerStorage.getAllRuns();
        otherTabAppends({ timestamp: '2026-01-01T00:00:00Z', teamKey: 'X,Y', duration: 500 });

        await dungeonTrackerStorage.clearAllRuns();

        expect(game.saved.unifiedRuns.allRuns).toEqual([]);
    });

    test('a save is skipped, not blindly written, when the pre-write read fails', async () => {
        seedRuns([{ timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 }]);
        await dungeonTrackerStorage.getAllRuns();
        game.writes = [];

        game.unreadable = true;
        expect(await dungeonTrackerStorage.deleteRun('A,B|2026-01-01T00:00:00Z|500')).toBe(false);
        expect(game.writes).toEqual([]);
    });
});

describe('mergeRuns', () => {
    test('memory wins on a tie, so an amended run is not replaced by its stored copy', () => {
        const memory = [{ timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500, tier: 2 }];
        const stored = [{ timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500, tier: null }];

        const merged = mergeRuns(memory, stored);

        expect(merged).toHaveLength(1);
        expect(merged[0].tier).toBe(2);
    });

    test('a tier only the other copy holds is taken, and nothing the kept copy holds is replaced', () => {
        const base = { timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 };
        const memory = [{ ...base, tier: null, keyCountsMap: { A: 1 } }];
        const stored = [{ ...base, tier: 2, dungeonHrid: '/actions/combat/den', waveTimes: [1, 2], avgWaveTime: 1.5 }];

        const [run] = mergeRuns(memory, stored);

        expect(run).toMatchObject({ tier: 2, dungeonHrid: '/actions/combat/den', waveTimes: [1, 2], avgWaveTime: 1.5 });
        expect(run.keyCountsMap).toEqual({ A: 1 });
        // Tier 0 is a tier: a stored T2 never overwrites it
        expect(mergeRuns([{ ...base, tier: 0 }], [{ ...base, tier: 2 }])[0].tier).toBe(0);
        // Neither copy knowing leaves it unknown, on the same object
        const unknown = { ...base, tier: null };
        expect(mergeRuns([unknown], [{ ...base, tier: null }])[0]).toBe(unknown);
    });

    test('a deleted run stays out, and a run in memory is never lost to a tombstone in the fold', () => {
        const base = { timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', duration: 500 };
        const id = 'A,B|2026-01-01T00:00:00Z|500';
        expect(mergeRuns([], [base], new Set([id]))).toEqual([]);
        expect(mergeRuns([base], [{ ...base, tier: 1 }], new Set([id]))).toHaveLength(1);
    });

    test('runs without a usable timestamp keep the order they came in', () => {
        const merged = mergeRuns([{ teamKey: 'A' }, { teamKey: 'B' }], [{ teamKey: 'C' }]);
        expect(merged.map((r) => r.teamKey)).toEqual(['A', 'B', 'C']);
    });
});

describe('minMaxOf', () => {
    test('finds the min and max without spreading — no RangeError on a huge list', () => {
        const numbers = Array.from({ length: 150_000 }, (_, i) => i);
        expect(minMaxOf(numbers)).toEqual({ min: 0, max: 149_999 });
    });

    test('a single-element list is both its own min and max', () => {
        expect(minMaxOf([42])).toEqual({ min: 42, max: 42 });
    });

    test('matches Math.min/Math.max on an ordinary small list', () => {
        const numbers = [5, 1, 9, 3, 7];
        expect(minMaxOf(numbers)).toEqual({ min: Math.min(...numbers), max: Math.max(...numbers) });
    });
});

describe('canonicalRunIdentity', () => {
    test('two spellings of the same instant produce the same identity', () => {
        const a = { teamKey: 'A,B', timestamp: '2026-01-01T00:00:00Z', duration: 500 };
        const b = { teamKey: 'A,B', timestamp: '2026-01-01T00:00:00.000Z', duration: 500 };
        expect(canonicalRunIdentity(a)).toBe(canonicalRunIdentity(b));
    });

    test('differs from runIdentity exactly when the spelling is non-canonical', () => {
        const nonCanonical = { teamKey: 'A,B', timestamp: '2026-01-01T00:00:00Z', duration: 500 };
        expect(canonicalRunIdentity(nonCanonical)).not.toBe(runIdentity(nonCanonical));

        const canonical = { teamKey: 'A,B', timestamp: '2026-01-01T00:00:00.000Z', duration: 500 };
        expect(canonicalRunIdentity(canonical)).toBe(runIdentity(canonical));
    });

    test('an unparsable timestamp falls back to the raw value, same as runIdentity', () => {
        const run = { teamKey: 'A,B', timestamp: 'not a date', duration: 500 };
        expect(canonicalRunIdentity(run)).toBe(runIdentity(run));
    });
});

describe('getFilteredRuns', () => {
    beforeEach(() => {
        game.saved = {};
        seedRuns([
            { dungeonName: 'Chimerical Den', teamKey: 'A,B' },
            { dungeonName: 'Chimerical Den', teamKey: 'C,D' },
            { dungeonName: 'Sinister Circus', teamKey: 'A,B' },
        ]);
    });

    test('with no filters, returns everything', async () => {
        expect(await dungeonTrackerStorage.getFilteredRuns()).toHaveLength(3);
    });

    test('filters by dungeon name', async () => {
        const runs = await dungeonTrackerStorage.getFilteredRuns({ dungeonName: 'Chimerical Den' });
        expect(runs).toHaveLength(2);
    });

    test('"all" as a dungeon name is treated as no filter', async () => {
        const runs = await dungeonTrackerStorage.getFilteredRuns({ dungeonName: 'all' });
        expect(runs).toHaveLength(3);
    });

    test('filters by both dungeon and team together', async () => {
        const runs = await dungeonTrackerStorage.getFilteredRuns({
            dungeonName: 'Chimerical Den',
            teamKey: 'C,D',
        });
        expect(runs).toHaveLength(1);
        expect(runs[0].teamKey).toBe('C,D');
    });
});

describe('getAllTeamStats', () => {
    beforeEach(() => {
        game.saved = {};
    });

    test('solo runs with no teamKey are excluded', async () => {
        seedRuns([
            { teamKey: null, duration: 100 },
            { teamKey: 'A,B', duration: 200 },
        ]);

        const stats = await dungeonTrackerStorage.getAllTeamStats();

        expect(stats).toHaveLength(1);
        expect(stats[0].teamKey).toBe('A,B');
    });

    test('computes average, best (min) and worst (max) time per team', async () => {
        seedRuns([
            { teamKey: 'A,B', duration: 300 },
            { teamKey: 'A,B', duration: 100 },
            { teamKey: 'A,B', duration: 200 },
        ]);

        const [stats] = await dungeonTrackerStorage.getAllTeamStats();

        expect(stats.runCount).toBe(3);
        expect(stats.avgTime).toBe(200);
        expect(stats.bestTime).toBe(100);
        expect(stats.worstTime).toBe(300);
    });

    test('a "__proto__" teamKey is its own group, not a crash or a leak onto Object.prototype', async () => {
        seedRuns([
            { teamKey: '__proto__', duration: 100 },
            { teamKey: '__proto__', duration: 300 },
            { teamKey: 'A,B', duration: 200 },
        ]);

        const stats = await dungeonTrackerStorage.getAllTeamStats();

        expect(stats).toHaveLength(2);
        const proto = stats.find((s) => s.teamKey === '__proto__');
        expect(proto).toMatchObject({ runCount: 2, bestTime: 100, worstTime: 300 });
        expect(Object.prototype.push).toBeUndefined();
    });

    test('a single team with a very large number of runs does not throw (min/max spread crash)', async () => {
        const runs = Array.from({ length: 150_000 }, (_, i) => ({
            teamKey: 'A,B',
            duration: 1000 + (i % 500),
        }));
        seedRuns(runs);

        const stats = await dungeonTrackerStorage.getAllTeamStats();

        expect(stats).toHaveLength(1);
        expect(stats[0].runCount).toBe(150_000);
        expect(stats[0].bestTime).toBe(1000);
        expect(stats[0].worstTime).toBe(1499);
    });
});

describe('scrubOutlierRuns', () => {
    beforeEach(() => {
        game.saved = {};
    });

    test('an empty store removes nothing', async () => {
        seedRuns([]);
        expect(await dungeonTrackerStorage.scrubOutlierRuns()).toBe(0);
    });

    test('groups smaller than 5 are left alone regardless of spread', async () => {
        seedRuns([
            { dungeonName: 'Chimerical Den', teamKey: 'A,B', duration: 100 },
            { dungeonName: 'Chimerical Den', teamKey: 'A,B', duration: 100 },
            { dungeonName: 'Chimerical Den', teamKey: 'A,B', duration: 100 },
            { dungeonName: 'Chimerical Den', teamKey: 'A,B', duration: 100000 },
        ]);

        expect(await dungeonTrackerStorage.scrubOutlierRuns()).toBe(0);
    });

    test('a run over 3x the group median is scrubbed; the rest survive', async () => {
        seedRuns([
            { dungeonName: 'Chimerical Den', teamKey: 'A,B', tier: 0, duration: 100 },
            { dungeonName: 'Chimerical Den', teamKey: 'A,B', tier: 0, duration: 110 },
            { dungeonName: 'Chimerical Den', teamKey: 'A,B', tier: 0, duration: 90 },
            { dungeonName: 'Chimerical Den', teamKey: 'A,B', tier: 0, duration: 105 },
            { dungeonName: 'Chimerical Den', teamKey: 'A,B', tier: 0, duration: 95 },
            // median of the above five is 100, threshold is 300
            { dungeonName: 'Chimerical Den', teamKey: 'A,B', tier: 0, duration: 5000 },
        ]);

        const removed = await dungeonTrackerStorage.scrubOutlierRuns();

        expect(removed).toBe(1);
        const remaining = game.saved.unifiedRuns.allRuns;
        expect(remaining).toHaveLength(5);
        expect(remaining.every((r) => r.duration < 1000)).toBe(true);
    });

    test('a higher tier’s slower runs are not scrubbed against the same team’s quick low-tier ones', async () => {
        const run = (tier, duration) => ({ dungeonName: 'Chimerical Den', teamKey: 'A,B', tier, duration });
        const quick = Array.from({ length: 12 }, (_, i) => run(0, 100 + i));
        // Too few of the tier to judge at first, then enough
        for (const slow of [1, 6]) {
            seedRuns([...quick, ...Array.from({ length: slow }, (_, i) => run(2, 400 + i))]);
            expect(await dungeonTrackerStorage.scrubOutlierRuns()).toBe(0);
            expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(12 + slow);
        }
    });

    test('a run far outside its own tier is still scrubbed; one with no tier is kept', async () => {
        const run = (tier, duration) => ({ dungeonName: 'Chimerical Den', teamKey: 'A,B', tier, duration });
        seedRuns([
            ...Array.from({ length: 12 }, (_, i) => run(0, 100 + i)),
            ...Array.from({ length: 5 }, (_, i) => run(2, 400 + i)),
            run(0, 5000),
            run(2, 6000),
            run(null, 5500),
        ]);

        expect(await dungeonTrackerStorage.scrubOutlierRuns()).toBe(2);
        const kept = game.saved.unifiedRuns.allRuns.map((r) => r.duration);
        expect(kept).toContain(5500);
        expect(kept).not.toContain(5000);
        expect(kept).not.toContain(6000);
    });

    test('a tiered run is judged only against its own tier; an untiered run, chat or tracker, is never scrubbed', async () => {
        const run = (tier, duration, source = 'tracker') => ({
            dungeonName: 'Chimerical Den',
            teamKey: 'A,B',
            tier,
            duration,
            source,
        });
        seedRuns([
            // Five quick runs with no tier: not evidence about a tiered run
            ...Array.from({ length: 5 }, (_, i) => run(null, 100 + i)),
            // The only T3 clear is slow beside them, with nothing of its tier to judge it by
            run(3, 5000),
            // A slow untiered clear rebuilt from party chat, far over the group median
            run(null, 9000, 'chat'),
            // The same slow untiered clear timed by the tracker is exempt too
            run(null, 9500, 'tracker'),
        ]);

        expect(await dungeonTrackerStorage.scrubOutlierRuns()).toBe(0);
        const kept = game.saved.unifiedRuns.allRuns.map((r) => r.duration);
        expect(kept).toEqual(expect.arrayContaining([5000, 9000, 9500]));
    });

    test('different dungeon+team groups are scrubbed independently', async () => {
        const groupA = Array.from({ length: 5 }, () => ({
            dungeonName: 'Chimerical Den',
            teamKey: 'A,B',
            tier: 0,
            duration: 100,
        }));
        const groupB = Array.from({ length: 5 }, () => ({
            dungeonName: 'Sinister Circus',
            teamKey: 'C,D',
            tier: 0,
            duration: 200,
        }));
        seedRuns([...groupA, ...groupB, { dungeonName: 'Sinister Circus', teamKey: 'C,D', tier: 0, duration: 5000 }]);

        const removed = await dungeonTrackerStorage.scrubOutlierRuns();

        expect(removed).toBe(1);
        expect(game.saved.unifiedRuns.allRuns).toHaveLength(10);
    });

    test('a read still in flight does not put the scrubbed runs back', async () => {
        seedRuns([
            {
                timestamp: '2024-01-01T00:00:00Z',
                dungeonName: 'Chimerical Den',
                teamKey: 'A,B',
                tier: 0,
                duration: 100,
            },
            {
                timestamp: '2024-01-01T00:01:00Z',
                dungeonName: 'Chimerical Den',
                teamKey: 'A,B',
                tier: 0,
                duration: 110,
            },
            { timestamp: '2024-01-01T00:02:00Z', dungeonName: 'Chimerical Den', teamKey: 'A,B', tier: 0, duration: 90 },
            {
                timestamp: '2024-01-01T00:03:00Z',
                dungeonName: 'Chimerical Den',
                teamKey: 'A,B',
                tier: 0,
                duration: 105,
            },
            { timestamp: '2024-01-01T00:04:00Z', dungeonName: 'Chimerical Den', teamKey: 'A,B', tier: 0, duration: 95 },
            {
                timestamp: '2024-01-01T00:05:00Z',
                dungeonName: 'Chimerical Den',
                teamKey: 'A,B',
                tier: 0,
                duration: 5000,
            },
        ]);

        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        // The scrub's own first read runs unheld; the panel read started right
        // behind it is the one left outstanding
        const scrub = dungeonTrackerStorage.scrubOutlierRuns();
        game.onRead = () => held;
        const panelRead = dungeonTrackerStorage.getAllRuns();
        game.onRead = null;

        expect(await scrub).toBe(1);

        release();
        await panelRead;

        // The store must not still be serving — and so merging back into the
        // next write — the run it just dropped
        const after = await dungeonTrackerStorage.getAllRuns();
        expect(after).toHaveLength(5);
        expect(after.every((run) => run.duration < 1000)).toBe(true);
    });
});

describe('who recorded a run', () => {
    beforeEach(() => {
        game.saved = {};
        game.characterId = 'market123';
        game.characterName = 'MarketCow';
    });

    test('a new run is stamped with the character that recorded it', async () => {
        await dungeonTrackerStorage.saveTeamRun('MarketCow,Friend', {
            timestamp: '2026-01-02T00:00:00Z',
            duration: 700,
            dungeonName: 'Chimerical Den',
        });
        await dungeonTrackerStorage.flushPendingSave();

        expect(game.saved.unifiedRuns.allRuns[0]).toMatchObject({
            recordedBy: 'market123',
            recordedByName: 'MarketCow',
        });
    });

    test('the stamp is read at save time, so a switch without a reload is followed', async () => {
        await dungeonTrackerStorage.saveTeamRun('MarketCow', {
            timestamp: '2026-01-02T00:00:00Z',
            duration: 700,
            dungeonName: 'Chimerical Den',
        });

        game.characterId = 'iron456';
        game.characterName = 'IronCow';
        await dungeonTrackerStorage.saveTeamRun('IronCow', {
            timestamp: '2026-01-03T00:00:00Z',
            duration: 800,
            dungeonName: 'Chimerical Den',
        });
        await dungeonTrackerStorage.flushPendingSave();

        expect(game.saved.unifiedRuns.allRuns.map((run) => run.recordedBy)).toEqual(['iron456', 'market123']);
    });
});

describe('a character switch landing inside the run history read', () => {
    test('the run is stamped with the character that recorded it, not the one who arrived', async () => {
        game.saved = {};
        game.characterId = 'market123';
        game.characterName = 'MarketCow';
        // The first save of a session reads the whole history first, and the
        // caller reaches here after awaits of its own
        game.onRead = () => {
            game.onRead = null;
            game.characterId = 'iron456';
            game.characterName = 'IronCow';
        };

        await dungeonTrackerStorage.saveTeamRun('MarketCow,Friend', {
            timestamp: '2026-01-02T00:00:00Z',
            duration: 700,
            dungeonName: 'Chimerical Den',
        });
        await dungeonTrackerStorage.flushPendingSave();

        expect(game.saved.unifiedRuns.allRuns[0]).toMatchObject({
            recordedBy: 'market123',
            recordedByName: 'MarketCow',
        });
    });
});

describe('runMatchesCharacter', () => {
    test('the stamp decides when it is there', () => {
        const run = { recordedBy: 'market123', team: ['SomebodyElse'], teamKey: 'SomebodyElse' };
        expect(runMatchesCharacter(run, 'market123', 'MarketCow')).toBe(true);
        expect(runMatchesCharacter(run, 'iron456', 'IronCow')).toBe(false);
    });

    test('a stamped run belonging to nobody present does not match on name', () => {
        // The whole point of the stamp is that it beats the roster: two of your
        // characters in the same party recorded one run, and only one of them
        // recorded it
        const run = { recordedBy: 'market123', team: ['MarketCow', 'IronCow'] };
        expect(runMatchesCharacter(run, 'iron456', 'IronCow')).toBe(false);
    });

    test('a legacy run falls back to the roster', () => {
        expect(runMatchesCharacter({ team: ['MarketCow', 'Friend'] }, 'market123', 'MarketCow')).toBe(true);
        expect(runMatchesCharacter({ teamKey: 'MarketCow,Friend' }, 'market123', 'MarketCow')).toBe(true);
        expect(runMatchesCharacter({ team: ['Friend'] }, 'market123', 'MarketCow')).toBe(false);
    });

    test('a substring of a team-mate name is not a match', () => {
        expect(runMatchesCharacter({ teamKey: 'MarketCowboy,Friend' }, 'market123', 'MarketCow')).toBe(false);
    });

    test('with no character to compare against, nothing matches', () => {
        expect(runMatchesCharacter({ recordedBy: 'market123' }, null, null)).toBe(false);
        expect(runMatchesCharacter({ team: ['MarketCow'] }, 'market123', null)).toBe(false);
        expect(runMatchesCharacter(null, 'market123', 'MarketCow')).toBe(false);
    });
});

describe('filterRunsForCharacter', () => {
    beforeEach(() => {
        game.saved = {};
        game.characterId = 'market123';
        game.characterName = 'MarketCow';
    });

    const runs = [
        { id: 'mine', recordedBy: 'market123' },
        { id: 'theirs', recordedBy: 'iron456' },
        { id: 'legacy-mine', team: ['MarketCow', 'Friend'] },
        { id: 'legacy-theirs', team: ['Friend'] },
    ];

    test("'mine' keeps this character's runs and the legacy runs they were in", () => {
        const kept = filterRunsForCharacter(runs, 'mine', { id: 'market123', name: 'MarketCow' });
        expect(kept.map((run) => run.id)).toEqual(['mine', 'legacy-mine']);
    });

    test("'all' keeps everything", () => {
        expect(filterRunsForCharacter(runs, 'all', { id: 'market123', name: 'MarketCow' })).toHaveLength(4);
    });

    test('an empty or missing list is not an error', () => {
        expect(filterRunsForCharacter(null, 'mine', { id: 'market123', name: 'MarketCow' })).toEqual([]);
    });

    test('the storage accessor applies the same rule', async () => {
        seedRuns(runs);
        const kept = await dungeonTrackerStorage.getRunsForCharacter('mine');
        expect(kept.map((run) => run.id)).toEqual(['mine', 'legacy-mine']);
        expect(await dungeonTrackerStorage.getRunsForCharacter('all')).toHaveLength(4);
    });

    /**
     * The store is one key for the whole account, so who asked is the only
     * thing that makes "mine" mean anything — and it used to be asked *after*
     * the read. A switch landing inside a cold read handed the caller the
     * arriving character's runs in answer to the departing character's
     * question, with nothing in the result to say so.
     */
    test('a switch inside the read does not re-aim the narrowing', async () => {
        seedRuns(runs);

        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        game.onRead = () => {
            game.onRead = null;
            return held;
        };

        const pending = dungeonTrackerStorage.getRunsForCharacter('mine');
        // …and the switch settles while the read is still out
        game.characterId = 'iron456';
        game.characterName = 'IronCow';
        release();

        // MarketCow asked, so MarketCow's runs are the answer
        expect((await pending).map((run) => run.id)).toEqual(['mine', 'legacy-mine']);
    });
});

/**
 * The run history is one key for the whole account in a store the `everything`
 * sync scope carries. Before it claimed a fold, every pull wrote the downloaded
 * list straight over the local one — data loss with nobody deleting anything.
 */
describe('sync fold for the run history', () => {
    const run = (id, timestamp) => ({ id, teamKey: 'A,B', timestamp, duration: 100 + id });

    test('the run history key resolves to a registered fold', () => {
        expect(mergeForKey(RUNS_STORE, RUNS_KEY)?.label).toBe('Dungeon run history');
        expect(mergeForKey(RUNS_STORE, RUNS_CLEARED_KEY)?.label).toBe('Dungeon run history clear');
    });

    test('two devices with disjoint histories end with both sets', () => {
        const mine = [run(1, '2026-01-02T00:00:00.000Z')];
        const theirs = [run(2, '2026-01-03T00:00:00.000Z')];
        const fold = mergeForKey(RUNS_STORE, RUNS_KEY).merge;

        expect(fold(mine, theirs).map((entry) => entry.id)).toEqual([2, 1]);
        // The same union whichever device pulls
        expect(fold(theirs, mine).map((entry) => entry.id)).toEqual([2, 1]);
    });

    test('a run both devices hold is kept once, the local copy standing', () => {
        const local = { ...run(1, '2026-01-02T00:00:00.000Z'), tier: 3 };
        const incoming = { ...run(1, '2026-01-02T00:00:00.000Z'), tier: null };

        const folded = mergeRunHistories([local], [incoming]);
        expect(folded).toHaveLength(1);
        expect(folded[0].tier).toBe(3);
    });

    test('a history with no deletions is unchanged by the fold', () => {
        const runs = [run(2, '2026-01-03T00:00:00.000Z'), run(1, '2026-01-02T00:00:00.000Z')];
        expect(mergeRunHistories(runs, runs)).toEqual(runs);
    });

    test('a missing or unusable side is not an error', () => {
        expect(mergeRunHistories(null, undefined)).toEqual([]);
        expect(mergeClearEpochs(undefined, null)).toBe(0);
    });

    test('the later clear epoch stands, whichever side it came from', () => {
        expect(mergeClearEpochs(10, 20)).toBe(20);
        expect(mergeClearEpochs(20, 10)).toBe(20);
    });

    test('the epoch drops the runs it forgot and keeps ones recorded since', () => {
        const cleared = Date.parse('2026-01-05T00:00:00.000Z');
        const runs = [run(1, '2026-01-04T00:00:00.000Z'), run(2, '2026-01-06T00:00:00.000Z')];
        expect(applyClearEpoch(runs, cleared).map((entry) => entry.id)).toEqual([2]);
    });

    test('an unstamped run is never guessed away by an epoch', () => {
        const runs = [{ id: 9, teamKey: 'A', timestamp: null, duration: 1 }];
        expect(applyClearEpoch(runs, Date.now())).toEqual(runs);
    });

    test('no epoch means no pruning, and the same array back', () => {
        const runs = [run(1, '2026-01-04T00:00:00.000Z')];
        expect(applyClearEpoch(runs, 0)).toBe(runs);
    });
});

describe('clearing all run history survives a pull', () => {
    const run = (id, timestamp) => ({ id, teamKey: 'A,B', timestamp, duration: 100 + id });

    test('the clear writes an epoch, and a peer pushing its copy back cannot undo it', async () => {
        vi.setSystemTime(Date.parse('2026-01-05T00:00:00.000Z'));
        seedRuns([run(1, '2026-01-04T00:00:00.000Z')]);
        await dungeonTrackerStorage.getAllRuns();

        await dungeonTrackerStorage.clearAllRuns();
        expect(game.saved.unifiedRuns[RUNS_KEY]).toEqual([]);
        expect(game.saved.unifiedRuns[RUNS_CLEARED_KEY]).toBe(Date.parse('2026-01-05T00:00:00.000Z'));

        // What a pull from a peer that never saw the clear leaves behind: the
        // union of both copies at the key, and the epoch untouched
        const fold = mergeForKey(RUNS_STORE, RUNS_KEY).merge;
        game.saved.unifiedRuns[RUNS_KEY] = fold([], [run(1, '2026-01-04T00:00:00.000Z')]);
        game.saved.unifiedRuns[RUNS_CLEARED_KEY] = mergeForKey(RUNS_STORE, RUNS_CLEARED_KEY).merge(
            game.saved.unifiedRuns[RUNS_CLEARED_KEY],
            0
        );
        dungeonTrackerStorage._resetCache();

        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);
        // and the prune is written back, so it is not re-read or re-pushed
        expect(game.saved.unifiedRuns[RUNS_KEY]).toEqual([]);
        vi.useRealTimers();
    });

    test('runs the peer recorded after the clear survive it', async () => {
        vi.setSystemTime(Date.parse('2026-01-05T00:00:00.000Z'));
        seedRuns([run(1, '2026-01-04T00:00:00.000Z')]);
        await dungeonTrackerStorage.getAllRuns();
        await dungeonTrackerStorage.clearAllRuns();

        const fold = mergeForKey(RUNS_STORE, RUNS_KEY).merge;
        game.saved.unifiedRuns[RUNS_KEY] = fold([], [run(2, '2026-01-06T00:00:00.000Z')]);
        dungeonTrackerStorage._resetCache();

        expect((await dungeonTrackerStorage.getAllRuns()).map((entry) => entry.id)).toEqual([2]);
        vi.useRealTimers();
    });
});

/**
 * The per-dungeon "average starts here" markers.
 *
 * A marker is not a clear — every run stays in the history and keeps its
 * number — so it needs its own forward-only fold for exactly the reason the
 * clear watermark needed one: a device that never saw the marker would
 * otherwise push the stale average straight back.
 */
describe('average baselines', () => {
    beforeEach(() => {
        game.saved = {};
        dungeonTrackerStorage._resetCache();
    });

    test('nothing marked reads as an empty map', async () => {
        expect(await dungeonTrackerStorage.getAverageBaselines()).toEqual({});
    });

    test('a marker is written at once and read back', async () => {
        expect(await dungeonTrackerStorage.setAverageBaseline('A,B::Chimerical Den', 1000)).toBe(true);

        expect(game.writes).toEqual([['dungeonAverageBaselines', true]]);
        expect(await dungeonTrackerStorage.getAverageBaselines()).toEqual({ 'A,B::Chimerical Den': 1000 });
    });

    test('marking one dungeon leaves the others alone', async () => {
        await dungeonTrackerStorage.setAverageBaseline('A,B::Chimerical Den', 1000);
        await dungeonTrackerStorage.setAverageBaseline('A,B::Sinister Circus', 2000);

        expect(await dungeonTrackerStorage.getAverageBaselines()).toEqual({
            'A,B::Chimerical Den': 1000,
            'A,B::Sinister Circus': 2000,
        });
    });

    test('a marker only ever moves forward', async () => {
        await dungeonTrackerStorage.setAverageBaseline('A,B::Chimerical Den', 5000);
        await dungeonTrackerStorage.setAverageBaseline('A,B::Chimerical Den', 1000);

        expect((await dungeonTrackerStorage.getAverageBaselines())['A,B::Chimerical Den']).toBe(5000);
    });

    test('a write folds in what another tab stored meanwhile', async () => {
        await dungeonTrackerStorage.setAverageBaseline('A,B::Chimerical Den', 1000);
        game.saved.unifiedRuns.dungeonAverageBaselines = {
            'A,B::Chimerical Den': 1000,
            'A,B::Pirate Cove': 7000,
        };

        await dungeonTrackerStorage.setAverageBaseline('A,B::Sinister Circus', 2000);

        expect(await dungeonTrackerStorage.getAverageBaselines()).toEqual({
            'A,B::Chimerical Den': 1000,
            'A,B::Pirate Cove': 7000,
            'A,B::Sinister Circus': 2000,
        });
    });

    test('a read that could not be made is not cached as "nothing marked"', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        game.unreadable = true;

        expect(await dungeonTrackerStorage.getAverageBaselines()).toEqual({});
        expect(warn).toHaveBeenCalled();

        game.unreadable = false;
        game.saved.unifiedRuns = { dungeonAverageBaselines: { 'A,B::Chimerical Den': 9 } };
        expect(await dungeonTrackerStorage.getAverageBaselines()).toEqual({ 'A,B::Chimerical Den': 9 });
        warn.mockRestore();
    });

    test('a marker is not written when the stored map could not be read first', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        game.unreadable = true;

        expect(await dungeonTrackerStorage.setAverageBaseline('A,B::Chimerical Den', 1000)).toBe(false);
        expect(game.writes).toEqual([]);
        warn.mockRestore();
    });

    test('the newest stored run names the dungeon the button marks', async () => {
        seedRuns([
            { timestamp: '2026-01-03T00:00:00Z', teamKey: 'A,B', dungeonName: 'Sinister Circus', duration: 500 },
            { timestamp: '2026-01-01T00:00:00Z', teamKey: 'A,B', dungeonName: 'Chimerical Den', duration: 500 },
        ]);

        expect(await dungeonTrackerStorage.latestStatsKey()).toBe('A,B::Sinister Circus');
    });

    test('no run carrying both a team and a dungeon is nothing to mark', async () => {
        seedRuns([{ timestamp: '2026-01-03T00:00:00Z', teamKey: 'A,B', duration: 500 }]);
        expect(await dungeonTrackerStorage.latestStatsKey()).toBeNull();
    });

    test('the baseline map resolves to a registered fold, and folds per dungeon by max', () => {
        expect(mergeForKey(RUNS_STORE, AVERAGE_BASELINE_KEY)?.label).toBe('Dungeon average baselines');

        // Device A marked Chimerical Den; device B never saw it and marked its
        // own. Neither marker may be lost, and A's may not be walked back.
        const deviceA = { 'A,B::Chimerical Den': 5000 };
        const deviceB = { 'A,B::Chimerical Den': 1000, 'A,B::Pirate Cove': 3000 };
        expect(mergeAverageBaselines(deviceA, deviceB)).toEqual({
            'A,B::Chimerical Den': 5000,
            'A,B::Pirate Cove': 3000,
        });
        // The same answer whichever device pulls
        expect(mergeAverageBaselines(deviceB, deviceA)).toEqual({
            'A,B::Chimerical Den': 5000,
            'A,B::Pirate Cove': 3000,
        });
    });

    test('a missing or unusable side is not an error', () => {
        expect(mergeAverageBaselines(null, undefined)).toEqual({});
        expect(mergeAverageBaselines({ x: 'nope' }, [1, 2])).toEqual({});
    });

    test('a marker from a badly skewed clock is not believed, and does not stick', () => {
        const now = 1_800_000_000_000;
        const skewed = { 'A,B::Chimerical Den': now + 365 * 24 * 60 * 60 * 1000 };
        const sane = { 'A,B::Chimerical Den': now - 1000 };

        // Taking the later of the two would leave this dungeon's average
        // blanked for a year, and no correct-clock press could lower it
        expect(mergeAverageBaselines(sane, skewed, now)).toEqual(sane);
        expect(mergeAverageBaselines(skewed, sane, now)).toEqual(sane);
        // A dungeon whose only marker is the impossible one is simply unmarked
        expect(mergeAverageBaselines(skewed, null, now)).toEqual({});
    });

    test('ordinary skew between two devices is still believed', () => {
        const now = 1_800_000_000_000;
        const ahead = { 'A,B::Chimerical Den': now + 30_000 };
        expect(mergeAverageBaselines(ahead, null, now)).toEqual(ahead);
    });

    test('a skewed marker already in storage is ignored, and a fresh press replaces it', async () => {
        game.saved.unifiedRuns = {
            dungeonAverageBaselines: { 'A,B::Chimerical Den': Date.now() + 365 * 24 * 60 * 60 * 1000 },
        };

        expect(await dungeonTrackerStorage.getAverageBaselines()).toEqual({});

        const at = Date.now();
        expect(await dungeonTrackerStorage.setAverageBaseline('A,B::Chimerical Den', at)).toBe(true);
        expect(await dungeonTrackerStorage.getAverageBaselines()).toEqual({ 'A,B::Chimerical Den': at });
    });
});

describe('repairSwappedDateRuns', () => {
    // The stamps the four broken parsers produced were built with
    // `new Date(year, month - 1, day, …)`, so every date here is local time and
    // is constructed the same way rather than written as an ISO literal.
    const MINUTE = 60 * 1000;
    /** The maintainer's own case: a 14m 13s clear stored as a month and a bit. */
    const CLEAR_MS = 14 * MINUTE + 13 * 1000;

    /**
     * A run as a day-first client's misread wrote it down.
     *
     * `[01/03 23:56:00]` and `[02/03 00:10:13]` — 1 and 2 March, fourteen
     * minutes apart — read as mm/dd become 3 January and 3 February.
     * @param {Object} [extra] - Fields to override
     * @returns {Object} The run as it was stored
     */
    function misreadRun(extra = {}) {
        const wrongStart = new Date(2026, 0, 3, 23, 56, 0);
        const wrongEnd = new Date(2026, 1, 3, 0, 10, 13);
        return {
            timestamp: wrongStart.toISOString(),
            duration: wrongEnd.getTime() - wrongStart.getTime(),
            dungeonName: 'Chimerical Den',
            teamKey: 'A,B',
            ...extra,
        };
    }

    beforeEach(() => {
        game.saved = {};
        game.writes = [];
    });

    test('swapMonthDay is only defined when neither field could have been a day', () => {
        expect(swapMonthDay(new Date(2026, 0, 3, 23, 56, 0))?.getTime()).toBe(
            new Date(2026, 2, 1, 23, 56, 0).getTime()
        );
        // 20 can only ever have been a day, so the digits already overruled the
        // locale and that endpoint has nothing to put back
        expect(swapMonthDay(new Date(2026, 0, 20, 12, 0, 0))).toBeNull();
        expect(swapMonthDay(new Date('nonsense'))).toBeNull();
        expect(swapMonthDay(null)).toBeNull();
    });

    test('a plausible run is never re-derived, however swappable it is', () => {
        const run = { timestamp: new Date(2026, 4, 3, 12, 0, 0).toISOString(), duration: CLEAR_MS };
        expect(rederiveSwappedRun(run)).toBeNull();
    });

    test('the 14m 13s clear stored as a month is put back', async () => {
        seedRuns([misreadRun()]);

        expect(await dungeonTrackerStorage.repairSwappedDateRuns()).toBe(1);

        const [stored] = game.saved.unifiedRuns.allRuns;
        expect(stored.duration).toBe(CLEAR_MS);
        expect(new Date(stored.timestamp).getTime()).toBe(new Date(2026, 2, 1, 23, 56, 0).getTime());
        // and the record itself survives — this is a repair, not a scrub
        expect(stored.dungeonName).toBe('Chimerical Den');
        expect(stored.teamKey).toBe('A,B');
    });

    test('the pre-repair identity is tombstoned, so the broken copy cannot merge back', async () => {
        seedRuns([misreadRun()]);
        await dungeonTrackerStorage.repairSwappedDateRuns();

        // A second tab's copy of the store still holds the broken record
        game.saved.unifiedRuns.allRuns = [misreadRun(), ...game.saved.unifiedRuns.allRuns];
        await dungeonTrackerStorage.saveTeamRun('C,D', {
            timestamp: new Date(2026, 4, 3, 12, 0, 0).toISOString(),
            duration: CLEAR_MS,
            dungeonName: 'Pirate Cove',
        });
        await dungeonTrackerStorage.flushPendingSave();

        expect(game.saved.unifiedRuns.allRuns.map((r) => r.duration)).toEqual([CLEAR_MS, CLEAR_MS]);
    });

    test('a run whose swap is undefined is left exactly as it was', async () => {
        // 20 January: the day field is over 12, so that endpoint was parsed
        // correctly whatever the locale said and no swap is defined
        const before = {
            timestamp: new Date(2026, 0, 20, 10, 0, 0).toISOString(),
            duration: 9 * 24 * 60 * MINUTE,
            dungeonName: 'Chimerical Den',
            teamKey: 'A,B',
        };
        seedRuns([{ ...before }]);

        expect(await dungeonTrackerStorage.repairSwappedDateRuns()).toBe(0);
        expect(game.saved.unifiedRuns.allRuns).toEqual([before]);
    });

    test('a swap that is still implausible leaves the record alone rather than guessing', async () => {
        // Both endpoints swap, but 5 January → 6 January becomes 1 May → 1 June:
        // a month, which is no more a dungeon run than the day it replaced
        const wrongStart = new Date(2026, 0, 5, 10, 0, 0);
        const wrongEnd = new Date(2026, 0, 6, 10, 0, 0);
        const before = {
            timestamp: wrongStart.toISOString(),
            duration: wrongEnd.getTime() - wrongStart.getTime(),
            dungeonName: 'Chimerical Den',
            teamKey: 'A,B',
        };
        seedRuns([{ ...before }]);

        expect(await dungeonTrackerStorage.repairSwappedDateRuns()).toBe(0);
        expect(game.saved.unifiedRuns.allRuns).toEqual([before]);
    });

    test('a store of correct records comes through untouched', async () => {
        const correct = [
            {
                timestamp: new Date(2026, 4, 3, 12, 0, 0).toISOString(),
                duration: CLEAR_MS,
                dungeonName: 'Chimerical Den',
                teamKey: 'A,B',
            },
            {
                timestamp: new Date(2026, 4, 3, 11, 0, 0).toISOString(),
                duration: 11 * MINUTE,
                dungeonName: 'Chimerical Den',
                teamKey: 'A,B',
            },
            {
                timestamp: new Date(2026, 10, 25, 9, 0, 0).toISOString(),
                duration: 22 * MINUTE,
                dungeonName: 'Pirate Cove',
                teamKey: 'C,D',
            },
        ];
        seedRuns(correct.map((run) => ({ ...run })));

        expect(await dungeonTrackerStorage.repairSwappedDateRuns()).toBe(0);
        expect(game.saved.unifiedRuns.allRuns).toEqual(correct);
        // and the history itself was never rewritten
        expect(game.writes.map(([key]) => key)).toEqual([RUNS_DATE_REPAIR_KEY]);
    });

    test('the marker stops a second pass from touching records the first one mended', async () => {
        seedRuns([misreadRun()]);
        expect(await dungeonTrackerStorage.repairSwappedDateRuns()).toBe(1);
        expect(Number(game.saved.unifiedRuns[RUNS_DATE_REPAIR_KEY])).toBeGreaterThan(0);

        const afterFirst = structuredClone(game.saved.unifiedRuns.allRuns);
        dungeonTrackerStorage._resetCache();

        expect(await dungeonTrackerStorage.repairSwappedDateRuns()).toBe(0);
        expect(game.saved.unifiedRuns.allRuns).toEqual(afterFirst);
    });

    test('a marker that could not be read means the pass does not run at all', async () => {
        seedRuns([misreadRun()]);
        game.unreadable = true;

        expect(await dungeonTrackerStorage.repairSwappedDateRuns()).toBeNull();

        game.unreadable = false;
        expect(game.saved.unifiedRuns.allRuns[0].duration).not.toBe(CLEAR_MS);
    });

    test('the repair marker folds forward, so a pull cannot set the pass going again', () => {
        const registered = mergeForKey(RUNS_STORE, RUNS_DATE_REPAIR_KEY);
        expect(registered?.label).toBe('Dungeon run date-order repair');
        expect(registered.merge(500, 0)).toBe(500);
        expect(registered.merge(0, 500)).toBe(500);
    });
});

/**
 * A clear watermark answers "forget all of it". Every *single* removal — a run
 * deleted by hand, an outlier the scrub dropped, the broken copy a date repair
 * replaced — was remembered only in memory, so the union that folds a
 * downloaded history in had nothing to tell it from a run this device has
 * simply never seen, and the next pull put it straight back.
 */
describe('removing one run survives a pull', () => {
    const run = (id, timestamp, duration) => ({ id, teamKey: 'A,B', tier: 0, timestamp, duration });

    /** What a pull leaves behind: both keys folded, and the caches cold */
    const pullFrom = (peerRuns, peerDeleted = []) => {
        const saved = game.saved.unifiedRuns;
        saved[RUNS_DELETED_KEY] = mergeForKey(RUNS_STORE, RUNS_DELETED_KEY).merge(saved[RUNS_DELETED_KEY], peerDeleted);
        saved[RUNS_KEY] = mergeForKey(RUNS_STORE, RUNS_KEY).merge(saved[RUNS_KEY], peerRuns);
        dungeonTrackerStorage._resetCache();
    };

    test('the tombstone key resolves to a registered fold', () => {
        expect(mergeForKey(RUNS_STORE, RUNS_DELETED_KEY)?.label).toBe('Dungeon runs removed');
    });

    test('a tombstone carries the removed run’s own moment, not the moment of the delete', () => {
        expect(tombstoneFor(run(1, '2026-01-04T00:00:00.000Z', 101))).toEqual({
            id: 'A,B|2026-01-04T00:00:00.000Z|101',
            at: Date.parse('2026-01-04T00:00:00.000Z'),
        });
        // A run that cannot be placed in time gives a tombstone that cannot be
        // pruned, which is the conservative reading and the right one
        expect(tombstoneFor(run(2, null, 5)).at).toBeNull();
    });

    test('a hand-deleted run is not brought back by a peer that never saw the delete', async () => {
        const peer = [run(1, '2026-01-04T00:00:00.000Z', 101), run(2, '2026-01-06T00:00:00.000Z', 102)];
        seedRuns(structuredClone(peer));
        await dungeonTrackerStorage.getAllRuns();
        await dungeonTrackerStorage.deleteRun('A,B|2026-01-04T00:00:00.000Z|101');
        expect(game.saved.unifiedRuns[RUNS_DELETED_KEY]).toEqual([
            { id: 'A,B|2026-01-04T00:00:00.000Z|101', at: Date.parse('2026-01-04T00:00:00.000Z') },
        ]);

        pullFrom(structuredClone(peer));

        expect((await dungeonTrackerStorage.getAllRuns()).map((entry) => entry.id)).toEqual([2]);
        // and the prune is written back, so it is not re-read or re-pushed
        expect(game.saved.unifiedRuns[RUNS_KEY].map((entry) => entry.id)).toEqual([2]);
    });

    test('a scrubbed outlier is not brought back by a peer', async () => {
        const peer = [
            run(1, '2026-01-01T00:00:00.000Z', 100),
            run(2, '2026-01-02T00:00:00.000Z', 100),
            run(3, '2026-01-03T00:00:00.000Z', 100),
            run(4, '2026-01-04T00:00:00.000Z', 100),
            run(5, '2026-01-05T00:00:00.000Z', 100),
            run(6, '2026-01-06T00:00:00.000Z', 100_000),
        ];
        seedRuns(structuredClone(peer));
        expect(await dungeonTrackerStorage.scrubOutlierRuns()).toBe(1);

        pullFrom(structuredClone(peer));

        expect((await dungeonTrackerStorage.getAllRuns()).map((entry) => entry.id)).not.toContain(6);
    });

    test('a repaired run does not come back beside its mended self', async () => {
        // The repair changes the run's identity, so without a tombstone the
        // broken month-long copy returns *beside* the 14-minute one and
        // poisons the pace median rather than merely reappearing
        const wrongStart = new Date(2026, 0, 3, 23, 56, 0);
        const wrongEnd = new Date(2026, 1, 3, 0, 10, 13);
        const broken = {
            timestamp: wrongStart.toISOString(),
            duration: wrongEnd.getTime() - wrongStart.getTime(),
            dungeonName: 'Chimerical Den',
            teamKey: 'A,B',
        };
        game.saved = {};
        seedRuns([structuredClone(broken)]);
        expect(await dungeonTrackerStorage.repairSwappedDateRuns()).toBe(1);

        pullFrom([structuredClone(broken)]);

        const kept = await dungeonTrackerStorage.getAllRuns();
        expect(kept).toHaveLength(1);
        expect(kept[0].duration).toBe(14 * 60 * 1000 + 13 * 1000);
    });

    test('a pull the fold could not see is still put right by the next load', async () => {
        // The fold reads this device's tombstones, but a pull can land before
        // anything has read the history — and the payload's keys are applied in
        // whatever order they came down. The load is the backstop that makes
        // the outcome the same either way.
        const peer = [run(1, '2026-01-04T00:00:00.000Z', 101), run(2, '2026-01-06T00:00:00.000Z', 102)];
        seedRuns(structuredClone(peer));
        await dungeonTrackerStorage.getAllRuns();
        await dungeonTrackerStorage.deleteRun('A,B|2026-01-04T00:00:00.000Z|101');
        const tombstones = game.saved.unifiedRuns[RUNS_DELETED_KEY];

        dungeonTrackerStorage._resetCache();
        game.saved.unifiedRuns[RUNS_KEY] = structuredClone(peer);
        game.saved.unifiedRuns[RUNS_DELETED_KEY] = tombstones;

        expect((await dungeonTrackerStorage.getAllRuns()).map((entry) => entry.id)).toEqual([2]);
    });

    test('a run recorded again after being deleted is kept, and stays kept', async () => {
        seedRuns([run(1, '2026-01-04T00:00:00.000Z', 101)]);
        await dungeonTrackerStorage.getAllRuns();
        await dungeonTrackerStorage.deleteRun('A,B|2026-01-04T00:00:00.000Z|101');

        expect(
            await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: '2026-01-04T00:00:00.000Z', duration: 101 })
        ).toBe(true);
        await dungeonTrackerStorage.flushPendingSave();
        // The tombstone is gone from disk, so a reload keeps the run
        expect(game.saved.unifiedRuns[RUNS_DELETED_KEY]).toEqual([]);
        dungeonTrackerStorage._resetCache();
        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(1);
    });

    test('a peer still holding the tombstone re-asserts it over a re-observation', async () => {
        // The boundary of a union fold, and deliberate: an identical identity
        // is the *same* run seen again — a chat backfill re-reading it — not a
        // new one, since a genuine re-run is stamped at a different moment and
        // so has an identity of its own. A deletion the user made and a peer
        // has seen therefore outlives another device re-observing the run,
        // which is what stops every backfill undoing every delete.
        seedRuns([run(1, '2026-01-04T00:00:00.000Z', 101)]);
        await dungeonTrackerStorage.getAllRuns();
        await dungeonTrackerStorage.deleteRun('A,B|2026-01-04T00:00:00.000Z|101');
        await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: '2026-01-04T00:00:00.000Z', duration: 101 });
        await dungeonTrackerStorage.flushPendingSave();

        pullFrom([], [{ id: 'A,B|2026-01-04T00:00:00.000Z|101', at: Date.parse('2026-01-04T00:00:00.000Z') }]);

        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);
        // A genuine re-run, at its own moment, is untouched by that tombstone
        expect(
            await dungeonTrackerStorage.saveTeamRun('A,B', { timestamp: '2026-02-01T00:00:00.000Z', duration: 101 })
        ).toBe(true);
        await dungeonTrackerStorage.flushPendingSave();
        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(1);
    });

    test('the fold is a union, and reads the same in both directions', () => {
        const fold = mergeForKey(RUNS_STORE, RUNS_DELETED_KEY).merge;
        const mine = [{ id: 'A|1|1', at: 10 }];
        const theirs = [{ id: 'B|2|2', at: 20 }];

        expect(fold(mine, theirs)).toEqual([
            { id: 'A|1|1', at: 10 },
            { id: 'B|2|2', at: 20 },
        ]);
        expect(fold(theirs, mine)).toEqual(fold(mine, theirs));
        expect(fold(mine, mine)).toEqual(mine);
        expect(fold(null, undefined)).toEqual([]);
    });

    test('a bare identity is read as a tombstone that cannot be placed in time', () => {
        expect(mergeDeletedRuns(['A|1|1'], null)).toEqual([{ id: 'A|1|1', at: null }]);
        // and anything of the wrong shape is dropped rather than guessed at
        expect(mergeDeletedRuns([null, 42, {}, { id: '' }], null)).toEqual([]);
        expect(toTombstoneMap({ nonsense: true }).size).toBe(0);
    });

    test('a clear supersedes the tombstones it already covers, and no others', () => {
        const cleared = Date.parse('2026-01-05T00:00:00.000Z');
        const entries = [
            { id: 'before', at: Date.parse('2026-01-04T00:00:00.000Z') },
            { id: 'after', at: Date.parse('2026-01-06T00:00:00.000Z') },
            { id: 'unplaceable', at: null },
        ];

        // The one before the clear can never decide anything again — the epoch
        // drops that run wherever it comes from — and the unplaceable one is
        // kept for exactly as long as the run it names could come back
        expect(pruneTombstones(entries, cleared).map((entry) => entry.id)).toEqual(['after', 'unplaceable']);
        expect(pruneTombstones(entries, 0)).toEqual(entries);
    });

    test('clearing all history prunes the tombstones rather than dropping them', async () => {
        vi.setSystemTime(Date.parse('2026-01-05T00:00:00.000Z'));
        seedRuns([run(1, '2026-01-04T00:00:00.000Z', 101), { id: 2, teamKey: 'A,B', timestamp: null, duration: 7 }]);
        await dungeonTrackerStorage.getAllRuns();
        await dungeonTrackerStorage.deleteRun('A,B|2026-01-04T00:00:00.000Z|101');
        await dungeonTrackerStorage.deleteRun('A,B||7');

        await dungeonTrackerStorage.clearAllRuns();

        // The stamped run's tombstone is superseded by the epoch; the unstamped
        // one's is not, because the epoch cannot place that run either
        expect(game.saved.unifiedRuns[RUNS_DELETED_KEY]).toEqual([{ id: 'A,B||7', at: null }]);

        // and a peer pushing both back cannot resurrect either
        pullFrom([run(1, '2026-01-04T00:00:00.000Z', 101), { id: 2, teamKey: 'A,B', timestamp: null, duration: 7 }]);
        expect(await dungeonTrackerStorage.getAllRuns()).toEqual([]);
        vi.useRealTimers();
    });

    test('a second tab’s removal is not undone by this one’s write', async () => {
        seedRuns([run(1, '2026-01-04T00:00:00.000Z', 101), run(2, '2026-01-06T00:00:00.000Z', 102)]);
        await dungeonTrackerStorage.getAllRuns();
        await dungeonTrackerStorage.deleteRun('A,B|2026-01-04T00:00:00.000Z|101');

        // What the other tab wrote while this one held its own copy
        game.saved.unifiedRuns[RUNS_DELETED_KEY] = [
            ...game.saved.unifiedRuns[RUNS_DELETED_KEY],
            { id: 'A,B|2026-01-06T00:00:00.000Z|102', at: Date.parse('2026-01-06T00:00:00.000Z') },
        ];
        await dungeonTrackerStorage.deleteRun('nothing-matches-this');

        expect(game.saved.unifiedRuns[RUNS_DELETED_KEY].map((entry) => entry.id)).toEqual([
            'A,B|2026-01-04T00:00:00.000Z|101',
            'A,B|2026-01-06T00:00:00.000Z|102',
        ]);
    });
});

describe('failed and canceled attempts', () => {
    const clear = (duration, at) => ({
        dungeonName: 'Chimerical Den',
        teamKey: 'A,B',
        timestamp: `2026-01-0${at}T00:00:00.000Z`,
        duration,
    });

    beforeEach(() => {
        game.saved = {};
    });

    test('a clear is stored without a result, in the shape every older record has', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.saveTeamRun('A,B', {
            timestamp: '2026-01-05T00:00:00Z',
            duration: 12000,
            dungeonName: 'Chimerical Den',
        });

        const [saved] = await dungeonTrackerStorage.getAllRuns();
        expect(saved).not.toHaveProperty('result');
        expect(saved).not.toHaveProperty('wavesCompleted');
    });

    test('an attempt keeps its result and wave count', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.saveTeamRun('A,B', {
            timestamp: '2026-01-05T00:00:00Z',
            duration: 120_000,
            dungeonName: 'Chimerical Den',
            result: 'fail',
            wavesCompleted: 7,
        });

        const [saved] = await dungeonTrackerStorage.getAllRuns({ includeAttempts: true });
        expect(saved).toMatchObject({ result: 'fail', wavesCompleted: 7 });
    });

    test('a result no version writes is not stored', async () => {
        seedRuns([]);
        await dungeonTrackerStorage.saveTeamRun('A,B', {
            timestamp: '2026-01-05T00:00:00Z',
            duration: 120_000,
            dungeonName: 'Chimerical Den',
            result: 'exploded',
        });

        const [saved] = await dungeonTrackerStorage.getAllRuns();
        expect(saved).not.toHaveProperty('result');
    });

    test('every reader gets clears only unless it asks for attempts', async () => {
        seedRuns([
            clear(100_000, 1),
            { ...clear(30_000, 2), result: 'fail' },
            { ...clear(20_000, 3), result: 'cancel' },
            // A record from before results existed, and one saying so outright
            clear(110_000, 4),
            { ...clear(90_000, 5), result: 'clear' },
        ]);

        expect(await dungeonTrackerStorage.getAllRuns()).toHaveLength(3);
        expect(await dungeonTrackerStorage.getAllRuns({ includeAttempts: true })).toHaveLength(5);
        expect(await dungeonTrackerStorage.getFilteredRuns({ dungeonName: 'Chimerical Den' })).toHaveLength(3);

        const stats = await dungeonTrackerStorage.getStatsByName('Chimerical Den');
        expect(stats.totalRuns).toBe(3);
        expect(stats.avgTime).toBe(100_000);
        expect(stats.fastestTime).toBe(90_000);

        const [team] = await dungeonTrackerStorage.getAllTeamStats();
        expect(team).toMatchObject({ runCount: 3, avgTime: 100_000, bestTime: 90_000, worstTime: 110_000 });
    });

    test('the outlier scrub neither counts attempts toward the median nor removes them', async () => {
        seedRuns([
            ...[100, 110, 90, 105, 95].map((d, i) => clear(d, i + 1)),
            // Far past three times a clear, but an attempt is not judged as one
            { ...clear(5000, 6), result: 'fail' },
            { ...clear(6000, 7), result: 'cancel' },
            { ...clear(7000, 8), result: 'cancel' },
        ]);

        expect(await dungeonTrackerStorage.scrubOutlierRuns()).toBe(0);
        expect(await dungeonTrackerStorage.getAllRuns({ includeAttempts: true })).toHaveLength(8);
    });
});

describe('a Clear History stamped by a device whose clock runs ahead (#1210)', () => {
    const T = Date.parse('2026-12-03T12:00:00.000Z');
    const HOUR = 60 * 60 * 1000;

    afterEach(async () => {
        const { resetServerClock } = await import('../../core/server-clock.js');
        resetServerClock();
        vi.useRealTimers();
    });

    test('a pulled epoch far ahead of the server is clamped to the server clock', async () => {
        const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
        vi.useFakeTimers();
        vi.setSystemTime(T);
        resetServerClock();
        learnServerClock(T, Date.now());

        expect(mergeClearEpochs(0, T + 2 * HOUR)).toBe(T);
        expect(mergeClearEpochs(T + 2 * HOUR, 0)).toBe(T);
        // Within the tolerance it is skew between devices and is believed as stamped
        expect(mergeClearEpochs(0, T + 60 * 1000)).toBe(T + 60 * 1000);
    });

    test('clearAllRuns stamps the server clock, not the fast local one', async () => {
        const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(T + 2 * HOUR);
        resetServerClock();
        learnServerClock(T, Date.now());

        await dungeonTrackerStorage.clearAllRuns();

        expect(Math.abs(dungeonTrackerStorage.clearedAt() - T)).toBeLessThan(1000);
    });
});

describe('a far-future clear epoch from an older build keeps one clamped value (#1210)', () => {
    const T = Date.parse('2026-12-03T12:00:00.000Z');
    const HOUR = 60 * 60 * 1000;

    afterEach(async () => {
        const { resetServerClock } = await import('../../core/server-clock.js');
        resetServerClock();
        resetEpochClamps();
        vi.useRealTimers();
    });

    test('folding it again an hour later does not walk the epoch over a run recorded between', async () => {
        const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(T);
        resetServerClock();
        resetEpochClamps();
        learnServerClock(T, Date.now());
        const far = T + 2 * HOUR;

        const first = mergeClearEpochs(0, far);
        const run = { id: 'r', timestamp: new Date(T + 30 * 60 * 1000).toISOString() };
        vi.setSystemTime(T + HOUR);
        const second = mergeClearEpochs(first, far);

        expect(second).toBe(first);
        expect(applyClearEpoch([run], second)).toHaveLength(1);
        // And once the raw epoch's own time has come it is still the instant it was first clamped to
        vi.setSystemTime(far + 1000);
        expect(mergeClearEpochs(first, far)).toBe(first);
    });

    test('a fold before the stored clamps are read neither makes nor overwrites one', async () => {
        const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(T);
        resetServerClock();
        learnServerClock(T, Date.now());
        const far = T + 2 * HOUR;
        // A reload: E was clamped to T on an earlier page and that is on disk; this page has read nothing yet
        game.saved.settings = { [EPOCH_CLAMP_KEY]: { [far]: T } };
        resetEpochClamps({ loaded: false });
        const run = { id: 'r', timestamp: new Date(T + 30 * 60 * 1000).toISOString() };

        vi.setSystemTime(T + HOUR);
        const early = mergeClearEpochs(0, far);
        expect(early).toBe(0);
        expect(applyClearEpoch([run], early)).toHaveLength(1);
        await Promise.resolve();
        expect(game.saved.settings[EPOCH_CLAMP_KEY]).toEqual({ [far]: T });

        await loadEpochClamps();
        expect(mergeClearEpochs(0, far)).toBe(T);
        expect(game.saved.settings[EPOCH_CLAMP_KEY]).toEqual({ [far]: T });
    });

    test('a read made before storage can answer does not count as "nothing remembered"', async () => {
        const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(T);
        resetServerClock();
        learnServerClock(T, Date.now());
        const far = T + 2 * HOUR;
        game.saved.settings = { [EPOCH_CLAMP_KEY]: { [far]: T } };
        resetEpochClamps({ loaded: false });

        // Storage not answering yet (before initialize): the load must stay open, not settle on an empty map
        game.unreadable = true;
        try {
            await loadEpochClamps();
            vi.setSystemTime(T + HOUR);
            expect(mergeClearEpochs(0, far)).toBe(0);
            // The fold asked for the read again; it answers the same while storage is still dark
            await loadEpochClamps();
            expect(game.saved.settings[EPOCH_CLAMP_KEY]).toEqual({ [far]: T });
        } finally {
            game.unreadable = false;
        }

        // Once it answers, the next load reads the kept clamp and the same epoch maps to it
        await loadEpochClamps();
        expect(mergeClearEpochs(0, far)).toBe(T);
        expect(game.saved.settings[EPOCH_CLAMP_KEY]).toEqual({ [far]: T });
    });

    test('before the server clock is known nothing is lowered, even for a slow local clock', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(T - 2 * HOUR);
        // A peer's real, recent clear reads 2 h ahead of this slow clock
        expect(mergeClearEpochs(0, T)).toBe(T);
    });
});
