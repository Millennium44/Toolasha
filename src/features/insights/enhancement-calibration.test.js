/**
 * The enhancement observation recorder, with storage faked around it.
 *
 * The load-bearing rules are what gets declined: a session stopped by hand is
 * censored rather than finished, a session predicted without its distribution
 * has nothing to be a percentile of, and an extended session must be measured
 * on its current leg — the earlier legs were draws against earlier predictions.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { attemptTailProbability } from '../enhancement/attempt-percentile.js';

const game = vi.hoisted(() => ({
    characterId: 'char-1',
    calibrationOn: true,
    stored: {},
    unavailable: false,
    beforeRead: null,
}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => game.calibrationOn } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => game.stored[`${store}:${key}`] ?? fallback,
        tryGet: async (key, store) => {
            if (game.unavailable) return null;
            const value = game.stored[`${store}:${key}`];
            if (game.beforeRead) await game.beforeRead(key);
            return value == null ? { found: false, value: null } : { found: true, value: structuredClone(value) };
        },
        set: async (key, value, store) => {
            if (game.unavailable) return false;
            game.stored[`${store}:${key}`] = structuredClone(value);
            return true;
        },
        delete: async (key, store) => {
            delete game.stored[`${store}:${key}`];
            return true;
        },
        getAllKeys: async (store) =>
            Object.keys(game.stored)
                .filter((k) => k.startsWith(`${store}:`))
                .map((k) => k.slice(store.length + 1)),
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char-1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => game.characterId },
}));

const { EnhancementCalibration, mergeEnhancementRecords } = await import('./enhancement-calibration.js');
const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');

/**
 * A completed session whose prediction carries its distribution.
 * @param {Object} [overrides] - Fields to change
 * @returns {Object}
 */
function completedSession(overrides = {}) {
    return {
        id: 'session_1',
        state: 'completed',
        itemHrid: '/items/cheese_sword',
        itemName: 'Cheese Sword',
        startLevel: 0,
        currentLevel: 5,
        targetLevel: 5,
        protectFrom: 0,
        totalAttempts: 12,
        protectionCount: 0,
        extensionBaseline: null,
        endTime: Date.parse('2026-08-04T12:00:00Z'),
        predictions: { expectedAttemptsExact: 10, expectedAttempts: 10, attemptsVariance: 30, minAttempts: 5 },
        ...overrides,
    };
}

let calibration;

/**
 * The stored ledger's entries, unwrapping the `{clearedAt, entries}` shape a
 * save now writes (cleared-record.js).
 */
function storedEntries(key) {
    const value = game.stored[key];
    return Array.isArray(value) ? value : value?.entries || [];
}

/** Simulate another tab's write: the entries change, the clear epoch carries. */
function writeStoredEntries(key, entries) {
    game.stored[key] = { clearedAt: game.stored[key]?.clearedAt || 0, entries };
}

// `game` is one fixture object shared by every test in the file, so each field a
// test moves — the storage outage, the active character — has to come back here
// rather than at the end of the test that moved it: an outage left switched on
// silently turns every later `storage.set` into a no-op.
beforeEach(() => {
    game.stored = {};
    game.calibrationOn = true;
    game.unavailable = false;
    game.characterId = 'char-1';
    game.beforeRead = null;
    calibration = new EnhancementCalibration();
});

describe('recording a completed session', () => {
    test('writes the observation as a tail probability, not a difference', async () => {
        expect(await calibration.recordCompletion(completedSession())).toBe(true);

        const [record] = await calibration.getRecords();
        expect(record).toMatchObject({
            id: 'session_1:5',
            itemHrid: '/items/cheese_sword',
            targetLevel: 5,
            expectedAttempts: 10,
            observedAttempts: 12,
        });
        expect(record.tailProbability).toBeGreaterThan(0);
        expect(record.tailProbability).toBeLessThan(1);
        // Persisted under this character's own key
        expect(storedEntries('lootLogHistory:calibrationEnhancing_char-1')).toHaveLength(1);
    });

    test('stores the mid-point beside the tail, between this count and the next', async () => {
        const predictions = { expectedAttemptsExact: 2, expectedAttempts: 2, attemptsVariance: 2, minAttempts: 1 };
        for (const [id, totalAttempts] of [
            ['two', 2],
            ['minimum', 1],
        ]) {
            await calibration.recordCompletion(completedSession({ id, totalAttempts, predictions }));
        }

        const records = await calibration.getRecords();
        for (const record of records) {
            const at = (count) => attemptTailProbability(predictions, count);
            const observed = record.observedAttempts;
            expect(record.tailProbability).toBeCloseTo(at(observed), 12);
            expect(record.midTailProbability).toBeCloseTo((at(observed) + at(observed + 1)) / 2, 12);
            expect(record.midTailProbability).toBeLessThan(record.tailProbability);
        }
        expect(records).toHaveLength(2);
    });

    test('declines a session still tracking, or stopped short of its target', async () => {
        expect(await calibration.recordCompletion(completedSession({ state: 'tracking' }))).toBe(false);
        // Finalized by hand at +3 of 5: censored, not a draw from the distribution
        expect(await calibration.recordCompletion(completedSession({ currentLevel: 3 }))).toBe(false);
        expect(await calibration.getRecords()).toHaveLength(0);
    });

    test('declines a prediction that carries no distribution', async () => {
        const old = completedSession({ predictions: { expectedAttempts: 10 } });
        expect(await calibration.recordCompletion(old)).toBe(false);

        expect(await calibration.recordCompletion(completedSession({ predictions: null }))).toBe(false);
    });

    test('declines a prediction made on stats typed into the simulator', async () => {
        const edited = completedSession({
            predictions: {
                expectedAttemptsExact: 10,
                expectedAttempts: 10,
                attemptsVariance: 30,
                minAttempts: 5,
                benchEdited: true,
            },
        });
        expect(await calibration.recordCompletion(edited)).toBe(false);
    });

    test('declines a run that missed attempts while no page was connected', async () => {
        // 12 counted, but a reload found 30 more it could not count: the run took at least 42
        const gapped = completedSession({ gapAttempts: 30 });
        expect(await calibration.recordCompletion(gapped)).toBe(false);
        expect(await calibration.getRecords()).toEqual([]);

        expect(await calibration.recordCompletion(completedSession({ gapAttempts: 0 }))).toBe(true);
    });

    test('declines a run that used a Philosopher’s Mirror, whose attempts cannot fail', async () => {
        expect(await calibration.recordCompletion(completedSession({ mirrorCount: 2 }))).toBe(false);
        expect(await calibration.getRecords()).toEqual([]);
    });

    test('measures an extended session on its current leg only', async () => {
        // 40 attempts over the whole session, 25 of them before the extension —
        // the prediction was recomputed at extend time, so the draw is the 15
        const extended = completedSession({
            totalAttempts: 40,
            extensionBaseline: { totalAttempts: 25, protectionCount: 0 },
            targetLevel: 7,
            currentLevel: 7,
        });
        await calibration.recordCompletion(extended);

        expect((await calibration.getRecords())[0].observedAttempts).toBe(15);
    });

    test('does not write the same completion twice', async () => {
        await calibration.recordCompletion(completedSession());
        expect(await calibration.recordCompletion(completedSession())).toBe(false);
        expect(await calibration.getRecords()).toHaveLength(1);
    });

    test('an extension of the same session is its own observation', async () => {
        await calibration.recordCompletion(completedSession());
        await calibration.recordCompletion(
            completedSession({
                targetLevel: 7,
                currentLevel: 7,
                totalAttempts: 30,
                extensionBaseline: { totalAttempts: 12, protectionCount: 0 },
            })
        );

        expect(await calibration.getRecords()).toHaveLength(2);
    });

    test('writes nothing when the feature is off', async () => {
        game.calibrationOn = false;
        expect(await calibration.recordCompletion(completedSession())).toBe(false);
    });

    test('drops the oldest observations rather than growing without end', async () => {
        calibration.records = Array.from({ length: 200 }, (_, i) => ({ id: `old-${i}`, t: i }));
        await calibration.recordCompletion(completedSession());

        const records = await calibration.getRecords();
        expect(records).toHaveLength(200);
        expect(records[0].id).toBe('old-1');
        expect(records[records.length - 1].id).toBe('session_1:5');
    });
});

describe('the observations survive a failed read and a second tab', () => {
    const KEY = 'lootLogHistory:calibrationEnhancing_char-1';
    const ids = (list) => list.map((r) => r.id);

    test('a load that cannot read storage keeps the observations in memory', async () => {
        await calibration.recordCompletion(completedSession());
        game.unavailable = true;
        calibration.store.reset();

        await calibration._load();

        expect(ids(await calibration.getRecords())).toEqual(['session_1:5']);
    });

    test('a save while storage is unreadable is skipped and what is stored stays', async () => {
        await calibration.recordCompletion(completedSession());
        game.unavailable = true;

        await calibration.recordCompletion(completedSession({ id: 'session_2' }));

        game.unavailable = false;
        expect(ids(storedEntries(KEY))).toEqual(['session_1:5']);
        expect(ids(await calibration.getRecords())).toEqual(['session_1:5', 'session_2:5']);
    });

    test('a save folds in observations another tab wrote meanwhile', async () => {
        await calibration.recordCompletion(completedSession({ endTime: 1 }));
        writeStoredEntries(KEY, [...storedEntries(KEY), { id: 'theirs', t: 3 }]);

        await calibration.recordCompletion(completedSession({ id: 'session_2', endTime: 2 }));

        expect(ids(storedEntries(KEY))).toEqual(['session_1:5', 'session_2:5', 'theirs']);
        expect(ids(await calibration.getRecords())).toEqual(['session_1:5', 'session_2:5', 'theirs']);
    });

    test('a sync pull brings the other device observations in, keeping the ones held', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        await calibration.recordCompletion(completedSession({ endTime: 1 }));
        writeStoredEntries(KEY, [...storedEntries(KEY), { id: 'theirs', t: 3 }]);

        announceSyncPullApplied({ lootLogHistory: ['calibrationEnhancing_char-1'] });
        await vi.waitFor(() => expect(ids(calibration.getCachedRecords())).toEqual(['session_1:5', 'theirs']));
    });

    test('a pull of another character, or before the first load, changes nothing', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        writeStoredEntries(KEY, [{ id: 'theirs', t: 3 }]);
        announceSyncPullApplied({ lootLogHistory: ['calibrationEnhancing_char-1'] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calibration.getCachedRecords()).toBeNull();

        await calibration.getRecords();
        writeStoredEntries(KEY, []);
        announceSyncPullApplied({ lootLogHistory: ['calibrationEnhancing_char-2'] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(ids(calibration.getCachedRecords())).toEqual(['theirs']);
    });

    test('a pull does not bring back what Clear removed, when the Clear write has not landed yet', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        await calibration.recordCompletion(completedSession({ endTime: 1 }));
        const before = structuredClone(game.stored[KEY]);
        await calibration.clear();
        await calibration.getRecords();
        game.stored[KEY] = before;

        announceSyncPullApplied({ lootLogHistory: ['calibrationEnhancing_char-1'] });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(calibration.getCachedRecords()).toEqual([]);
    });

    test('a pull after a character switch does not carry the departing records into the new one', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        await calibration.recordCompletion(completedSession({ endTime: 1 }));
        game.characterId = 'char-2';
        announceSyncPullApplied({ lootLogHistory: ['calibrationEnhancing_char-1'] });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calibration.store.get().entries).toEqual([]);
        expect(calibration.records).toBeNull();
    });

    test('once storage reads again the next save lands everything', async () => {
        game.unavailable = true;
        await calibration.recordCompletion(completedSession({ endTime: 1 }));
        await calibration.recordCompletion(completedSession({ id: 'session_2', endTime: 2 }));
        expect(game.stored[KEY]).toBeUndefined();

        game.unavailable = false;
        await calibration.recordCompletion(completedSession({ id: 'session_3', endTime: 3 }));

        expect(ids(storedEntries(KEY))).toEqual(['session_1:5', 'session_2:5', 'session_3:5']);
    });

    test('a character switch forgets the departing character’s observations', async () => {
        await calibration.recordCompletion(completedSession());
        game.characterId = 'char-2';

        await calibration.recordCompletion(completedSession({ id: 'session_9' }));

        expect(ids(storedEntries('lootLogHistory:calibrationEnhancing_char-2'))).toEqual(['session_9:5']);
        expect(ids(storedEntries(KEY))).toEqual(['session_1:5']);
    });

    test('clearing stamps the record so a peer cannot restore what was cleared', async () => {
        await calibration.recordCompletion(completedSession());

        await calibration.clear();

        expect(storedEntries(KEY)).toEqual([]);
        expect(game.stored[KEY].clearedAt).toBeGreaterThan(0);
        expect(calibration.getCachedRecords()).toEqual([]);
    });

    test('disable() clears getCachedRecords() immediately, before any new session completes', async () => {
        // getCachedRecords() (unlike getRecords()/recordCompletion()) reads
        // `this.records` straight from memory without going through the
        // owner check in _store(). insights/index.js calls disable() on
        // character_switching so a panel reading the cache right after a
        // switch — before the arriving character has completed any
        // enhancement session of their own — never shows the departing
        // character's observations under the new character's name.
        await calibration.recordCompletion(completedSession());
        expect(ids(calibration.getCachedRecords())).toEqual(['session_1:5']);

        game.characterId = 'char-2';
        calibration.disable();

        expect(calibration.getCachedRecords()).toBeNull();
    });
});

describe('queued work keeps its original lifecycle', () => {
    test('a completion queued before a character switch cannot enter the arriving ledger', async () => {
        let release;
        calibration.queue = new Promise((resolve) => {
            release = resolve;
        });
        const pending = calibration.recordCompletion(completedSession());

        game.characterId = 'char-2';
        calibration.disable();
        release();

        const written = await pending;
        expect(await calibration.getRecords()).toEqual([]);
        expect(storedEntries('lootLogHistory:calibrationEnhancing_char-2')).toEqual([]);
        expect(written).toBe(false);
    });

    test('a completion waiting on storage cannot enter a new character cache or ledger', async () => {
        game.stored['lootLogHistory:calibrationEnhancing_char-1'] = [{ id: 'old', t: 1 }];
        game.stored['lootLogHistory:calibrationEnhancing_char-2'] = [{ id: 'new', t: 2 }];
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        game.beforeRead = (key) => (key.endsWith('char-1') ? gate : undefined);
        const pending = calibration.recordCompletion(completedSession());
        // Let the feature queue enter its first storage read before switching.
        await Promise.resolve();

        calibration.disable();
        game.characterId = 'char-2';
        expect(await calibration.getRecords()).toEqual([{ id: 'new', t: 2 }]);
        release();
        const written = await pending;

        expect(calibration.getCachedRecords()).toEqual([{ id: 'new', t: 2 }]);
        expect(storedEntries('lootLogHistory:calibrationEnhancing_char-2')).toEqual([{ id: 'new', t: 2 }]);
        expect(storedEntries('lootLogHistory:calibrationEnhancing_char-1')).toEqual([{ id: 'old', t: 1 }]);
        expect(written).toBe(false);
    });

    test('clear cancels completions already queued, while later completions still record', async () => {
        let release;
        calibration.queue = new Promise((resolve) => {
            release = resolve;
        });
        const pending = calibration.recordCompletion(completedSession());
        await calibration.clear();
        release();

        expect(await pending).toBe(false);
        expect(await calibration.getRecords()).toEqual([]);
        expect(await calibration.recordCompletion(completedSession({ id: 'later', endTime: Date.now() + 1 }))).toBe(
            true
        );
        expect((await calibration.getRecords()).map((record) => record.id)).toEqual(['later:5']);
    });
});

describe('Clear survives a sync pull', () => {
    const dated = (id, t) => ({ id, t });
    const pool = (entries, clearedAt = 0) => ({ clearedAt, entries });

    test('a peer that still holds the cleared observations does not bring them back', () => {
        // This device cleared and pushed; a peer that had not cleared pulls.
        // The plain union has no way to say an observation was thrown away, so
        // without the epoch the peer's still-full copy restores it — and
        // restores it back to this device on the next pull
        const full = [dated('old-1', 500), dated('old-2', 600)];
        const cleared = pool([], 1_000);

        const peerPulled = mergeEnhancementRecords(full, cleared);
        expect(peerPulled).toEqual(pool([], 1_000));
        expect(mergeEnhancementRecords(cleared, peerPulled)).toEqual(pool([], 1_000));
    });

    test('an observation recorded elsewhere after the clear still arrives', () => {
        const cleared = pool([], 1_000);
        const peer = pool([dated('before', 500), dated('after', 2_000)], 1_000);

        expect(mergeEnhancementRecords(cleared, peer).entries.map((r) => r.id)).toEqual(['after']);
    });

    test('the fold is order-independent', () => {
        const cleared = pool([], 1_000);
        const peer = pool([dated('before', 500), dated('after', 2_000)], 1_000);

        expect(mergeEnhancementRecords(cleared, peer).entries.map((r) => r.id)).toEqual(['after']);
        expect(mergeEnhancementRecords(peer, cleared).entries.map((r) => r.id)).toEqual(['after']);
    });

    test('a ledger no clear has touched folds exactly as it did', () => {
        const merged = mergeEnhancementRecords([dated('mine', 5_000)], [dated('theirs', 6_000)]);
        expect(merged.clearedAt).toBe(0);
        expect(merged.entries.map((r) => r.id)).toEqual(['mine', 'theirs']);
    });
});

describe('a record stamped on the server clock', () => {
    const SERVER = Date.parse('2026-08-04T12:00:00Z');

    afterEach(() => {
        vi.useRealTimers();
        resetServerClock();
    });

    test.each([-300_000, 300_000])('moves the session end onto it, on a device %i ms out', async (skew) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        resetServerClock();
        vi.setSystemTime(SERVER + skew);
        learnServerClock(SERVER, SERVER + skew);
        // The session's own clock is this device's: the end it noted reads `skew` ahead of the server's
        await calibration.recordCompletion(completedSession({ endTime: SERVER + skew - 5_000 }));

        const [record] = await calibration.getRecords();
        expect(record.t).toBe(SERVER - 5_000);
    });

    test('a clock a few seconds out, or a session with no end yet, stamps as before', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        resetServerClock();
        vi.setSystemTime(SERVER + 8_000);
        learnServerClock(SERVER, SERVER + 8_000);
        await calibration.recordCompletion(completedSession({ endTime: SERVER + 3_000 }));
        await calibration.recordCompletion(completedSession({ id: 'session_2', endTime: 0 }));

        const records = await calibration.getRecords();
        expect(records.map((record) => record.t).sort()).toEqual([SERVER + 3_000, SERVER + 8_000].sort());
    });
});
