/**
 * What the account adds up to, and what it refuses to claim.
 *
 * The arithmetic here is all about characters that were recorded at different
 * times, so most of these tests are about a series with a hole in it rather
 * than about addition.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ id: 'char-1', name: 'Main', mode: null }));
const db = vi.hoisted(() => ({ stores: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.id,
        getCurrentCharacterName: () => game.name,
        getCurrentCharacterGameMode: () => game.mode,
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, storeName, fallback = null) => {
            if (db.broken) throw new Error(db.broken);
            // What another tab had not written yet when this one read
            if (db.staleNames && key === 'accountCharacterNames') return db.staleNames;
            if (db.hiddenBroken && key === 'hiddenCharacters') throw new Error('hidden read failed');
            return db.stores[storeName]?.[key] ?? fallback;
        },
        set: async (key, value, storeName) => {
            if (db.broken) throw new Error(db.broken);
            db.stores[storeName] = db.stores[storeName] || {};
            db.stores[storeName][key] = value;
            return true;
        },
        getJSON: async (key, storeName, fallback = null) => db.stores[storeName]?.[key] ?? fallback,
        // One read-change-write against what is stored right now, as the real one is
        update: async (key, mutate, storeName) => {
            if (db.broken) throw new Error(db.broken);
            const current = db.stores[storeName]?.[key];
            const next = mutate(current, current !== undefined);
            if (next === undefined) return { written: false, value: current };
            db.stores[storeName] = db.stores[storeName] || {};
            db.stores[storeName][key] = next;
            return { written: true, value: next };
        },
        getAllKeys: async (storeName) => {
            if (db.broken) throw new Error(db.broken);
            const keys = Object.keys(db.stores[storeName] || {});
            // A listing taken now and answered later, as a slow database does
            if (db.gate && storeName === 'networthHistory') await db.gate;
            return keys;
        },
        getAll: async (storeName) => {
            if (db.broken) throw new Error(db.broken);
            return { ...(db.stores[storeName] || {}) };
        },
    },
}));

const toasts = vi.hoisted(() => []);
vi.mock('../../utils/toast.js', () => ({
    showToast: (message, options) => {
        toasts.push({ message, ...options });
        return null;
    },
}));

const {
    idsFromKeys,
    combineSeries,
    windowChange,
    comparableSegment,
    queueState,
    summarizeCharacters,
    readAccount,
    refreshAccount,
    NAMES_KEY,
    clearAccountCache,
    accountReadFailure,
    resetAccountReadFailure,
    rememberCurrentCharacter,
    STALE_SNAPSHOT_MS,
} = await import('./account-data.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { addsToRemote } = await import('../sync/sync-payload.js');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * The one mode group of an account whose characters all share a mode (here: none recorded).
 * @param {Object} account - From `readAccount`
 * @returns {Object} The group
 */
function only(account) {
    expect(account.modeGroups).toHaveLength(1);
    return account.modeGroups[0];
}

beforeEach(() => {
    db.stores = {};
    db.broken = null;
    db.hiddenBroken = false;
    db.staleNames = null;
    db.gate = null;
    game.id = 'char-1';
    game.name = 'Main';
    game.mode = null;
    toasts.length = 0;
    clearAccountCache();
    resetAccountReadFailure();
});

describe('finding the characters', () => {
    test('a prefix scan names them', () => {
        const keys = ['networth_a', 'networth_b', 'networthDetail_a_5', 'somethingElse'];
        expect(idsFromKeys(keys, 'networth_')).toEqual(['a', 'b']);
    });

    test('the detail prefix is not the compact one', () => {
        // `networthDetail_a_5` starts with `networth` but must not read as a
        // character called `Detail_a_5`
        expect(idsFromKeys(['networthDetail_a_5'], 'networth_')).toEqual([]);
    });
});

describe('adding series that were never recorded together', () => {
    test('each character holds its last value forward', () => {
        const combined = combineSeries({
            a: [
                { t: 1, total: 100 },
                { t: 3, total: 150 },
            ],
            b: [{ t: 2, total: 40 }],
        });

        expect(combined).toEqual([
            { t: 1, total: 100, contributors: 1 },
            { t: 2, total: 140, contributors: 2 },
            { t: 3, total: 190, contributors: 2 },
        ]);
    });

    test('a character contributes nothing before its first reading', () => {
        const combined = combineSeries({
            a: [{ t: 1, total: 100 }],
            b: [{ t: 9, total: 500 }],
        });

        // Not 600 at t=1: b's networth at t=1 is not zero, it is unknown
        expect(combined[0]).toEqual({ t: 1, total: 100, contributors: 1 });
        expect(combined[1].contributors).toBe(2);
    });

    test('a long history is thinned but keeps its latest point', () => {
        const series = Array.from({ length: 5000 }, (_, i) => ({ t: i, total: i }));
        const combined = combineSeries({ a: series });

        expect(combined.length).toBeLessThanOrEqual(400);
        expect(combined[combined.length - 1].total).toBe(4999);
    });
});

describe('what changed over a window', () => {
    const now = 10 * DAY;

    test('the baseline is the last reading before the window opened', () => {
        const points = [
            { t: now - 5 * DAY, total: 100 },
            { t: now - 2 * HOUR, total: 150 },
        ];

        const change = windowChange(points, DAY, now);
        expect(change.delta).toBe(50);
        expect(change.percent).toBeCloseTo(50);
    });

    test('a series with only one reading claims no trend', () => {
        expect(windowChange([{ t: now, total: 100 }], DAY, now)).toBeNull();
    });

    test('a zero baseline reports the delta without a percentage', () => {
        const points = [
            { t: now - 5 * DAY, total: 0 },
            { t: now, total: 90 },
        ];

        expect(windowChange(points, DAY, now)).toMatchObject({ delta: 90, percent: null });
    });
});

describe('a window change across characters recorded from different times', () => {
    const now = 10 * DAY;

    test('a newly recorded wealthy character is not counted as growth', () => {
        const combined = combineSeries({
            a: [
                { t: now - 2 * DAY, total: 100 },
                { t: now, total: 100 },
            ],
            b: [{ t: now - 12 * HOUR, total: 500 }],
        });

        // Total 600 now, but b had no earlier reading: nothing observed has grown
        expect(combined[combined.length - 1].total).toBe(600);
        expect(windowChange(combined, DAY, now)).toMatchObject({ delta: 0, to: 600, spanMs: 12 * HOUR });
        expect(windowChange(combined, 7 * DAY, now)).toMatchObject({ delta: 0, from: 600 });
    });

    test('the same characters at both ends still report an ordinary gain', () => {
        const combined = combineSeries({
            a: [
                { t: now - 3 * DAY, total: 100 },
                { t: now - HOUR, total: 150 },
            ],
            b: [
                { t: now - 4 * DAY, total: 500 },
                { t: now - 2 * HOUR, total: 480 },
            ],
        });

        expect(windowChange(combined, DAY, now)).toMatchObject({ delta: 30, from: 600, to: 630 });
        expect(windowChange(combined, 7 * DAY, now)).toMatchObject({ delta: 30, from: 600, to: 630 });
    });

    test('a character that joined before the baseline is part of the comparison', () => {
        const combined = combineSeries({
            a: [{ t: now - 5 * DAY, total: 100 }],
            b: [
                { t: now - 3 * DAY, total: 500 },
                { t: now, total: 560 },
            ],
        });

        expect(windowChange(combined, DAY, now)).toMatchObject({ delta: 60, from: 600, to: 660 });
    });

    test('only one fully covered point claims no trend', () => {
        const combined = combineSeries({
            a: [{ t: now - 2 * DAY, total: 100 }],
            b: [{ t: now, total: 500 }],
        });

        expect(windowChange(combined, DAY, now)).toBeNull();
        expect(comparableSegment(combined)).toHaveLength(1);
    });

    test('a character with no history does not stop the recorded cohort being compared', () => {
        const combined = combineSeries({
            a: [
                { t: now - 2 * DAY, total: 100 },
                { t: now, total: 130 },
            ],
            ghost: [],
        });

        expect(windowChange(combined, DAY, now)).toMatchObject({ delta: 30 });
    });

    test('three staggered first readings compare from the last one to join', () => {
        const combined = combineSeries({
            a: [
                { t: now - 9 * DAY, total: 100 },
                { t: now, total: 110 },
            ],
            b: [
                { t: now - 6 * DAY, total: 200 },
                { t: now, total: 210 },
            ],
            c: [
                { t: now - 3 * DAY, total: 300 },
                { t: now, total: 330 },
            ],
        });

        expect(windowChange(combined, 7 * DAY, now)).toMatchObject({ delta: 50, from: 600, spanMs: 3 * DAY });
        expect(comparableSegment(combined).every((p) => p.contributors === 3)).toBe(true);
    });

    test('an empty history claims nothing', () => {
        expect(windowChange(combineSeries({}), DAY, now)).toBeNull();
        expect(comparableSegment([])).toEqual([]);
    });
});

describe('what a queue snapshot still implies', () => {
    const now = 1_000_000_000;

    test('a queue with time left is busy', () => {
        const state = queueState({ timestamp: now - HOUR, totalQueueSeconds: 7200 }, now);
        expect(state.state).toBe('busy');
        expect(state.remainingSeconds).toBeCloseTo(3600);
    });

    test('a queue that has run out is idle', () => {
        expect(queueState({ timestamp: now - 3 * HOUR, totalQueueSeconds: 3600 }, now).state).toBe('idle');
    });

    describe('the offline hour cap', () => {
        const long = (agoHours, extra = {}) => ({
            timestamp: now - agoHours * HOUR,
            totalQueueSeconds: (30 * HOUR) / 1000,
            actions: [{ estimatedSeconds: (30 * HOUR) / 1000, isInfinite: false }],
            offlineHourCap: 20,
            ...extra,
        });

        test('a queue past the cap is idle and marked as stopped by it', () => {
            expect(queueState(long(25), now, 0, true)).toMatchObject({
                state: 'idle',
                offlineCap: true,
                remainingSeconds: 0,
            });
        });

        test('before the cap it is busy until the cap, not the end of the work', () => {
            const state = queueState(long(18), now, 0, true);
            expect(state).toMatchObject({ state: 'busy', offlineCap: true });
            expect(state.remainingSeconds).toBeCloseTo((2 * HOUR) / 1000);
        });

        test("this device's later look moves the cap", () => {
            expect(queueState(long(25), now, now - 10 * HOUR, true).state).toBe('busy');
            const [row] = summarizeCharacters({
                ids: ['a'],
                snapshotsById: { a: long(25) },
                seenById: { a: now - 10 * HOUR },
                currentId: null,
                capTrusted: true,
                now,
            });
            expect(row.queue.state).toBe('busy');
        });

        test('without the field the queue keeps counting the work, unmarked', () => {
            const state = queueState(long(25, { offlineHourCap: undefined }), now);
            expect(state.state).toBe('busy');
            expect(state).not.toHaveProperty('offlineCap');
        });

        test('without queue snapshot sync the cap is not applied', () => {
            expect(queueState(long(25), now)).toMatchObject({ state: 'busy' });
            expect(queueState(long(25), now)).not.toHaveProperty('offlineCap');
        });
    });

    test('an endless action is not idle just because the finite work ended', () => {
        const snapshot = { timestamp: now - 3 * HOUR, totalQueueSeconds: 0, hasInfiniteAction: true };
        expect(queueState(snapshot, now).state).toBe('endless');
    });

    test('untimed work ahead of an endless action reads untimed, not endless', () => {
        const snapshot = {
            timestamp: now - 3 * HOUR,
            totalQueueSeconds: 600,
            hasUnknownAction: true,
            hasInfiniteAction: true,
        };
        expect(queueState(snapshot, now)).toMatchObject({ state: 'untimed', remainingSeconds: null });
    });

    test('known time remaining ahead of untimed and endless work is a busy lower bound', () => {
        const snapshot = {
            timestamp: now - HOUR,
            totalQueueSeconds: 4200,
            hasUnknownAction: true,
            hasInfiniteAction: true,
        };
        expect(queueState(snapshot, now)).toMatchObject({ state: 'busy', atLeast: true });
    });

    test('untimed counted work is not idle once the timed part has ended', () => {
        const snapshot = { timestamp: now - 3 * HOUR, totalQueueSeconds: 3600, hasUnknownAction: true };
        expect(queueState(snapshot, now)).toMatchObject({ state: 'untimed', remainingSeconds: null });
    });

    test('timed work ahead of an untimed fight is a lower bound, not an exact time', () => {
        const snapshot = {
            timestamp: now - HOUR,
            totalQueueSeconds: 4200,
            hasUnknownAction: true,
            actions: [
                { estimatedSeconds: 4200, isInfinite: false },
                { estimatedSeconds: null, isInfinite: false },
            ],
        };
        expect(queueState(snapshot, now)).toMatchObject({ state: 'busy', atLeast: true });
        expect(queueState(snapshot, now).remainingSeconds).toBeCloseTo(600);
    });

    test('timed work behind an untimed fight that has started is a lower bound, and is never idle', () => {
        const snapshot = {
            timestamp: now - HOUR,
            totalQueueSeconds: 3600,
            hasUnknownAction: true,
            actions: [
                { estimatedSeconds: null, isInfinite: false },
                { estimatedSeconds: 3600, isInfinite: false },
            ],
        };
        expect(queueState(snapshot, now)).toMatchObject({ state: 'untimed', remainingSeconds: null });
        // Half an hour in, the 1 h of known work behind the fight still shrinks as a lower bound
        const earlier = { ...snapshot, timestamp: now - HOUR / 2 };
        expect(queueState(earlier, now)).toMatchObject({ state: 'busy', atLeast: true });
        expect(queueState(earlier, now).remainingSeconds).toBeCloseTo(1800);
    });

    test('an untimed row without hasUnknownAction set still never reads idle at zero', () => {
        const snapshot = {
            timestamp: now - 3 * HOUR,
            totalQueueSeconds: 600,
            actions: [{ estimatedSeconds: null, isInfinite: false }],
        };
        expect(queueState(snapshot, now).state).toBe('untimed');
    });

    test('timed work behind an untimed fight keeps its whole length while the prefix before it runs', () => {
        const snapshot = {
            timestamp: now - HOUR / 2,
            totalQueueSeconds: 5400,
            hasUnknownAction: true,
            actions: [
                { estimatedSeconds: 3600, isInfinite: false },
                { estimatedSeconds: null, isInfinite: false },
                { estimatedSeconds: 1800, isInfinite: false },
            ],
        };
        expect(queueState(snapshot, now)).toMatchObject({ state: 'busy', atLeast: true });
        expect(queueState(snapshot, now).remainingSeconds).toBeCloseTo(3600);
    });

    test('a fully timed busy queue is not marked at-least', () => {
        expect(queueState({ timestamp: now - HOUR, totalQueueSeconds: 7200 }, now).atLeast).toBe(false);
    });

    test('an ancient snapshot is marked as such rather than trusted', () => {
        const snapshot = { timestamp: now - STALE_SNAPSHOT_MS - DAY, totalQueueSeconds: 60 };
        expect(queueState(snapshot, now).stale).toBe(true);
    });

    test('no snapshot is unknown, not idle', () => {
        expect(queueState(null, now).state).toBe('unknown');
    });
});

describe('the character rows', () => {
    const now = 1_000_000_000;

    test('the current character leads and the rest follow by value', () => {
        const rows = summarizeCharacters({
            ids: ['a', 'b', 'c'],
            seriesById: {
                a: [{ t: now - HOUR, total: 10 }],
                b: [{ t: now - HOUR, total: 900 }],
                c: [{ t: now - HOUR, total: 400 }],
            },
            snapshotsById: {},
            namesById: { a: 'Main' },
            currentId: 'a',
            now,
        });

        expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c']);
        expect(rows[0].isCurrent).toBe(true);
    });

    test('a queue snapshot names a character no name map has heard of', () => {
        const rows = summarizeCharacters({
            ids: ['b'],
            seriesById: {},
            snapshotsById: { b: { characterId: 'b', characterName: 'Alt', timestamp: now } },
            namesById: {},
            currentId: 'a',
            now,
        });

        expect(rows[0].name).toBe('Alt');
        expect(rows[0].networth).toBeNull();
    });

    test('last seen is the most recent of any recorder', () => {
        const rows = summarizeCharacters({
            ids: ['b'],
            seriesById: { b: [{ t: now - 5 * DAY, total: 10 }] },
            snapshotsById: { b: { characterId: 'b', timestamp: now - HOUR } },
            namesById: {},
            currentId: 'a',
            now,
        });

        expect(rows[0].lastSeen).toBe(now - HOUR);
    });
});

describe('reading it all back out of storage', () => {
    const now = 1_000_000_000;

    test('every recorder contributes a character', async () => {
        db.stores.networthHistory = { networth_a: [{ t: now - HOUR, total: 100 }] };
        db.stores.queueSnapshots = { queueSnapshot_b: { characterId: 'b', characterName: 'Alt', timestamp: now } };
        db.stores.lootLogHistory = { lootLog_c: [] };
        db.stores.settings = { tradeHistory_d: {} };

        const account = await readAccount(now);

        expect(account.characters.map((row) => row.id).sort()).toEqual(['a', 'b', 'c', 'char-1', 'd']);
    });

    test('a numeric character id from the game is the same member as its stored rows', async () => {
        game.id = 30404;
        db.stores.networthHistory = { networth_30404: [{ t: now - HOUR, total: 100 }] };
        db.stores.queueSnapshots = { queueSnapshot_b: { characterId: 'b', characterName: 'Alt', timestamp: now } };

        const account = await readAccount(now);

        expect(account.characters.map((row) => row.id).sort()).toEqual(['30404', 'b']);
        expect(account.characters.find((row) => row.id === '30404').isCurrent).toBe(true);
        expect(account.currentId).toBe('30404');
    });

    test('the 24h and 7d changes come from the full history, not the chart series', async () => {
        // Hourly +1000 for a year: more points than the chart budget, so thinning drops the 24h baseline
        const end = 8760 * HOUR;
        const history = Array.from({ length: 8761 }, (_, i) => ({ t: i * HOUR, total: 1_000_000 + i * 1000 }));
        db.stores.networthHistory = { networth_a: history };

        const account = await readAccount(end);

        expect(only(account).changes.day).toMatchObject({ delta: 24_000, spanMs: 24 * HOUR });
        expect(only(account).changes.week).toMatchObject({ delta: 168_000, spanMs: 7 * DAY });
        expect(only(account).combined.length).toBeLessThanOrEqual(400);
        expect(only(account).trend.length).toBeLessThanOrEqual(400);
    });

    test('a jump just outside the window is excluded however the chart is thinned', async () => {
        const end = 8760 * HOUR;
        const history = Array.from({ length: 8761 }, (_, i) => ({ t: i * HOUR, total: i < 8730 ? 1000 : 9_000_000 }));
        history[8736] = { t: 8736 * HOUR, total: 9_000_000 };
        db.stores.networthHistory = { networth_a: history };

        const account = await readAccount(end);

        // The jump (at hour 8730) is before the 24h cutoff (hour 8736): no gain inside the window
        expect(only(account).changes.day).toMatchObject({ delta: 0, from: 9_000_000 });
    });

    test.each([399, 400, 401])('crossing the chart budget (%i points) does not change the recent change', async (n) => {
        const history = Array.from({ length: n }, (_, i) => ({ t: i * HOUR, total: i * 1000 }));
        db.stores.networthHistory = { networth_a: history };

        const account = await readAccount((n - 1) * HOUR);

        expect(only(account).changes.day).toMatchObject({ delta: 24_000, spanMs: 24 * HOUR });
    });

    test('staggered characters use the full combined cutoff total, and a newly added one is not growth', async () => {
        const end = 8760 * HOUR;
        db.stores.networthHistory = {
            networth_a: Array.from({ length: 8761 }, (_, i) => ({ t: i * HOUR, total: 1000 + i })),
            networth_b: [{ t: end - 12 * HOUR + 17, total: 500_000 }],
        };

        const account = await readAccount(end);

        expect(only(account).changes.day.delta).toBeLessThan(100);
        expect(only(account).changes.day.spanMs).toBeLessThan(13 * HOUR);
    });

    test('an empty history has no changes and no trend', async () => {
        db.stores.networthHistory = {};

        const account = await readAccount(5 * DAY);

        expect(only(account).changes).toEqual({ day: null, week: null });
        expect(only(account).trend).toEqual([]);
    });

    test('a snapshot saved before the unknown-action flag is not read as busy then idle', async () => {
        // A counted fight timed as 3 h of battles, saved without hasUnknownAction; 4 h on, it must not read idle
        db.stores.queueSnapshots = {
            queueSnapshot_g: {
                characterId: 'g',
                characterName: 'Old',
                timestamp: now - 4 * HOUR,
                totalQueueSeconds: 3 * 3600,
                hasInfiniteAction: false,
                actions: [
                    {
                        actionHrid: '/actions/combat/fly',
                        actionName: 'Fly',
                        hasMaxCount: true,
                        maxCount: 100,
                        currentCount: 0,
                        estimatedSeconds: 3 * 3600,
                        isInfinite: false,
                    },
                ],
            },
        };

        const account = await readAccount(now);

        expect(account.characters.find((row) => row.id === 'g').queue.state).toBe('untimed');
    });

    test('a character whose recorders have been split into records is still an account member', async () => {
        // No `networth_e`/`lootLog_f` key at all: those characters have been
        // migrated to one record per month and per hour respectively
        db.stores.networthHistory = {
            'networthSeries_e_2026-07': [{ t: now - 2 * HOUR, total: 40 }],
            'networthSeries_e_2026-08': [{ t: now - HOUR, total: 60 }],
            networthDetail_e_123: { t: 123, items: {} },
        };
        db.stores.lootLogHistory = { 'lootLogRec_f_2026-08-01T10': [] };

        const account = await readAccount(now);

        expect(account.characters.map((row) => row.id).sort()).toEqual(['char-1', 'e', 'f']);
        // And the chunks are assembled back into the series the panel reads
        expect(account.characters.find((row) => row.id === 'e').networth).toBe(60);
        expect(account.characters.find((row) => row.id === 'e').points).toBe(2);
    });

    test('a detail snapshot key is not mistaken for a character', async () => {
        db.stores.networthHistory = { networthDetail_g_123: { t: 123, items: {} } };

        const account = await readAccount(now);

        expect(account.characters.map((row) => row.id)).toEqual(['char-1']);
    });

    test('the un-split single key still wins where it is the one that exists', async () => {
        db.stores.networthHistory = {
            networth_h: [{ t: now - HOUR, total: 99 }],
            // A half-finished split beside it is not the record
            'networthSeries_h_1999-01': [{ t: 1, total: 1 }],
        };

        const account = await readAccount(now);

        expect(account.characters.find((row) => row.id === 'h').networth).toBe(99);
    });

    test('the logged-in name is recorded for the next time it is an alt', async () => {
        await rememberCurrentCharacter();
        expect(db.stores.settings.accountCharacterNames).toEqual({ 'char-1': 'Main' });

        game.id = 'char-2';
        game.name = 'Alt';
        await rememberCurrentCharacter();

        expect(db.stores.settings.accountCharacterNames).toEqual({ 'char-1': 'Main', 'char-2': 'Alt' });
    });

    test('a name another tab stored meanwhile is kept, not overwritten by this tab\u2019s older read', async () => {
        // Two characters logging in at once, one per tab: this tab read the map before the other wrote its name
        db.stores.settings = { accountCharacterNames: { 'char-2': 'Alt' } };
        db.staleNames = {};

        await rememberCurrentCharacter();

        expect(db.stores.settings.accountCharacterNames).toEqual({ 'char-2': 'Alt', 'char-1': 'Main' });
    });
});

describe('a forced read after a change to what is stored', () => {
    test('is not answered by a read that started before the change', async () => {
        db.stores.networthHistory = { networth_a: [{ t: 1, total: 5 }] };
        let release;
        db.gate = new Promise((resolve) => {
            release = resolve;
        });

        // A read is under way and has already listed the keys when something is written (a character shown again)
        const early = refreshAccount(0);
        await Promise.resolve();
        db.stores.networthHistory.networth_b = [{ t: 2, total: 9 }];
        const forced = refreshAccount(0);
        db.gate = null;
        release();
        await early;
        const account = await forced;

        expect(account.characters.map((row) => row.id)).toContain('b');
    });

    test('an ordinary refresh still shares the read in flight', async () => {
        db.stores.networthHistory = { networth_a: [{ t: 1, total: 5 }] };
        let release;
        db.gate = new Promise((resolve) => {
            release = resolve;
        });

        const first = refreshAccount();
        const second = refreshAccount();
        release();

        expect(await first).toBe(await second);
    });
});

/**
 * What happens when the database will not answer.
 *
 * This used to be a `console.error` and nothing else, which for a panel that
 * refreshes on a timer means the same line every minute in a place nobody is
 * looking, and a panel that says "Reading the account…" forever. The two things
 * worth asserting are that it is said at all, and that it is said once.
 */
describe('a storage read that fails', () => {
    test('a clear during the read stops that read from reinstalling itself', async () => {
        // A character switch clears the cache while a refresh is in flight;
        // the departed character's result must not come back as current —
        // the Needs-attention card cross-joins it with live facts
        const inFlight = refreshAccount(0);
        clearAccountCache();
        await inFlight;

        // The stale run resolved without caching; the next refresh reads fresh
        db.broken = 'IndexedDB is closed';
        expect(await refreshAccount(0)).toBeNull();
    });

    test('is reported to the player, and the reason is kept for the panel', async () => {
        db.broken = 'IndexedDB is closed';

        expect(await refreshAccount(0)).toBeNull();

        expect(accountReadFailure()).toBe('IndexedDB is closed');
        expect(toasts).toHaveLength(1);
        expect(toasts[0].kind).toBe('error');
        expect(toasts[0].message).toContain('Account panel');
    });

    test('is said once a session, not once a refresh', async () => {
        db.broken = 'IndexedDB is closed';

        await refreshAccount(0);
        await refreshAccount(0);
        await refreshAccount(0);

        expect(toasts).toHaveLength(1);
    });

    test('a failed name write counts as the same trouble, not a second toast', async () => {
        db.broken = 'IndexedDB is closed';

        await rememberCurrentCharacter();
        await refreshAccount(0);

        expect(toasts).toHaveLength(1);
        expect(accountReadFailure()).toBe('IndexedDB is closed');
    });

    test('a read that works again clears the reason, so the panel stops apologising', async () => {
        db.broken = 'IndexedDB is closed';
        await refreshAccount(0);
        expect(accountReadFailure()).toBeTruthy();

        db.broken = null;
        db.stores.networthHistory = { networth_a: [{ t: 1, total: 5 }] };
        await refreshAccount(0);

        expect(accountReadFailure()).toBeNull();
    });

    test('keeps the last good read rather than blanking the panel', async () => {
        db.stores.networthHistory = { networth_a: [{ t: 1, total: 5 }] };
        const good = await refreshAccount(0);
        expect(good.characters.length).toBeGreaterThan(0);

        db.broken = 'IndexedDB is closed';
        expect(await refreshAccount(0)).toBe(good);
    });
});

describe('characters hidden by hand', () => {
    const now = 1_000_000_000;
    const seed = () => {
        db.stores.networthHistory = {
            networth_a: [{ t: now - 10 * HOUR, total: 100 }],
            networth_b: [{ t: now - 10 * HOUR, total: 40 }],
        };
        db.stores.queueSnapshots = {
            queueSnapshot_b: { characterId: 'b', characterName: 'Alt', timestamp: now - 10 * HOUR },
        };
        db.stores.settings = {
            briefingSnapshot_b: { characterId: 'b', characterName: 'Alt', at: now - 10 * HOUR, facts: {} },
            briefingSnapshot_a: { characterId: 'a', characterName: 'Other', at: now - 10 * HOUR, facts: {} },
        };
    };

    test('a hidden character leaves the list, the totals, the trend and the briefings', async () => {
        seed();
        db.stores.settings.hiddenCharacters = { b: now - HOUR };

        const account = await readAccount(now);

        expect(account.characters.map((row) => row.id).sort()).toEqual(['a', 'char-1']);
        expect(account.hiddenCount).toBe(1);
        expect(only(account).combined.every((point) => point.total === 100)).toBe(true);
        expect(Object.keys(account.briefings)).toEqual(['a']);
        // Nothing was deleted
        expect(db.stores.networthHistory.networth_b).toBeDefined();
        expect(db.stores.queueSnapshots.queueSnapshot_b).toBeDefined();
    });

    test('with nobody hidden the figures are the whole account', async () => {
        seed();
        const account = await readAccount(now);
        expect(account.hiddenCount).toBe(0);
        expect(only(account).combined[only(account).combined.length - 1].total).toBe(140);
    });

    test('a character played since is listed again by itself (its newest reading is later)', async () => {
        seed();
        db.stores.settings.hiddenCharacters = { b: now - 5 * HOUR };
        db.stores.networthHistory.networth_b.push({ t: now - HOUR, total: 45 });

        const account = await readAccount(now);

        expect(account.characters.map((row) => row.id)).toContain('b');
        expect(account.hiddenCount).toBe(0);
    });

    test('a character played here since with an unchanged queue is listed again (only the look is newer)', async () => {
        seed();
        db.stores.settings.hiddenCharacters = { b: now - HOUR };
        db.stores.queueSnapshots.queueSeen_b = { seenAt: now - HOUR / 2 };

        const account = await readAccount(now);

        expect(account.characters.map((row) => row.id)).toContain('b');
        expect(account.hiddenCount).toBe(0);
    });

    test('a look from before it was hidden does not bring it back', async () => {
        seed();
        db.stores.settings.hiddenCharacters = { b: now - HOUR };
        db.stores.queueSnapshots.queueSeen_b = { seenAt: now - 2 * HOUR };

        expect((await readAccount(now)).hiddenCount).toBe(1);
    });

    test('a row a sync pull wrote, whose readings are old, stays hidden', async () => {
        seed();
        // The pull wrote these just now, but every reading in them is from before it was hidden
        db.stores.settings.hiddenCharacters = { b: now - HOUR };

        const account = await readAccount(now);

        expect(account.characters.map((row) => row.id)).not.toContain('b');
    });

    test('the logged-in character is never hidden', async () => {
        seed();
        db.stores.settings.hiddenCharacters = { 'char-1': now };
        const account = await readAccount(now);
        expect(account.characters.map((row) => row.id)).toContain('char-1');
    });

    test('a failed read of the record shows everyone', async () => {
        seed();
        db.stores.settings.hiddenCharacters = { b: now - HOUR };
        db.hiddenBroken = true;
        vi.spyOn(console, 'error').mockImplementation(() => {});

        const account = await readAccount(now);

        expect(account.characters.map((row) => row.id)).toContain('b');
        expect(account.hiddenCount).toBe(0);
    });
});

describe('the character names map across devices', () => {
    const fold = () => mergeForKey('settings', 'accountCharacterNames');

    test('is claimed by a sync merge that the pull can adopt live', () => {
        expect(fold()).not.toBeNull();
        expect(fold().liveSafe).toBe(true);
    });

    test('two devices that each learned a different character keep both names', () => {
        const local = { 'char-1': 'Ada' };
        const incoming = { 'char-2': 'Bob', 'char-3': 'Cy' };
        const expected = { 'char-1': 'Ada', 'char-2': 'Bob', 'char-3': 'Cy' };

        expect(fold().foldPull(local, incoming)).toEqual(expected);
        expect(fold().merge(local, incoming)).toEqual(expected);
        // The upload folds with either side as the incoming one
        expect(fold().merge(incoming, local)).toEqual(expected);
    });

    test('the same character: a pull and an upload both take the incoming name', () => {
        const local = { 'char-1': 'Ada' };
        const incoming = { 'char-1': 'Ada the Renamed' };

        expect(fold().foldPull(local, incoming)).toEqual({ 'char-1': 'Ada the Renamed' });
        expect(fold().merge(local, incoming)).toEqual({ 'char-1': 'Ada the Renamed' });
    });

    test('two devices naming one character differently settle after one exchange, not push for ever', () => {
        const text = (names) => JSON.stringify({ formatVersion: 1, stores: { settings: { [NAMES_KEY]: names } } });
        let gist = { 'char-1': 'New', 'char-2': 'Bob' };
        const devices = { a: { 'char-1': 'Old', 'char-3': 'Cy' }, b: { 'char-1': 'New', 'char-2': 'Bob' } };

        // One automatic cycle: pull, then push only when the loop guard says this device adds something; the
        // push folds this device (the side that moved) onto the gist
        const cycle = (device) => {
            devices[device] = fold().foldPull(devices[device], gist);
            if (!addsToRemote(text(devices[device]), text(gist))) return false;
            gist = fold().merge(gist, devices[device]);
            return true;
        };

        const pushes = ['a', 'b', 'a', 'b', 'a', 'b'].map(cycle);

        expect(pushes).toEqual([true, false, false, false, false, false]);
        expect(devices.a).toEqual({ 'char-1': 'New', 'char-2': 'Bob', 'char-3': 'Cy' });
        expect(devices.b).toEqual(devices.a);
        expect(gist).toEqual(devices.a);
    });

    test('a name that cannot be shown never replaces one that can, on either side', () => {
        const named = { 'char-1': 'Ada', 'char-2': 'Bob' };
        const blank = { 'char-1': '', 'char-2': null, 'char-3': 'Cy' };
        const expected = { 'char-1': 'Ada', 'char-2': 'Bob', 'char-3': 'Cy' };

        expect(fold().foldPull(named, blank)).toEqual(expected);
        expect(fold().foldPull(blank, named)).toEqual(expected);
        expect(fold().merge(named, blank)).toEqual(expected);
        expect(fold().merge(blank, named)).toEqual(expected);
    });

    test('a missing or broken copy on one side keeps the other whole, and the shape stays id → name', () => {
        const names = { 'char-1': 'Ada' };
        for (const broken of [null, undefined, [], 'text', 7]) {
            expect(fold().foldPull(names, broken)).toEqual(names);
            expect(fold().foldPull(broken, names)).toEqual(names);
        }
        expect(fold().foldPull(null, null)).toEqual({});
    });
});

describe('a queue whose enhancing run is past its estimate', () => {
    const snapshot = (longestSeconds) => ({
        timestamp: 0,
        totalQueueSeconds: 600,
        actions: [{ estimatedSeconds: 600, isInfinite: false, longestSeconds }],
    });

    test('is overdue until its likely end, then probably done, then surely idle', () => {
        expect(queueState(snapshot(null), 700_000)).toMatchObject({ state: 'overdue', remainingSeconds: null });
        expect(queueState(snapshot(1200), 700_000)).toMatchObject({ state: 'overdue', longestLeft: 500 });
        expect(queueState(snapshot(1200), 1_200_000)).toMatchObject({ state: 'idle' });
        expect(queueState(snapshot(1200), 1_200_000).probably).toBeUndefined();
        expect(queueState(snapshot(null), 1_800_000)).toMatchObject({ state: 'idle', probably: true });
    });
});
