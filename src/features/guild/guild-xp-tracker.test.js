import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

// `unavailable` stands in for a dropped IndexedDB connection: `tryGet` then
// says the read could not be made, which is not the same as "nothing there"
const storageMock = vi.hoisted(() => {
    const store = new Map();
    return {
        store,
        unavailable: false,
        /** Runs once, just before the next write lands: a sync pull storing a value in the meantime */
        beforeSet: null,
        tryGet: vi.fn(async (key) => {
            if (storageMock.unavailable) return null;
            return store.has(key)
                ? { found: true, value: structuredClone(store.get(key)) }
                : { found: false, value: null };
        }),
        get: vi.fn(async (key, _store, fallback = null) => (store.has(key) ? store.get(key) : fallback)),
        set: vi.fn(async (key, value, _store, _immediate, options) => {
            const intervening = storageMock.beforeSet;
            storageMock.beforeSet = null;
            intervening?.();
            // A folding write is handed what is stored when it lands, as the real one is
            const stored = store.has(key) ? structuredClone(store.get(key)) : undefined;
            store.set(key, structuredClone(options?.fold ? (options.fold(stored, value) ?? value) : value));
            return true;
        }),
    };
});
vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
const dataManagerMock = vi.hoisted(() => ({
    on: () => {},
    off: () => {},
    characterData: null,
    initClientData: null,
    getInitClientData: () => dataManagerMock.initClientData,
}));
vi.mock('../../core/data-manager.js', () => ({ default: dataManagerMock }));
const settings = vi.hoisted(() => ({ guildXPTracker: true, listeners: [] }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key in settings ? settings[key] : true),
        onSettingChange: (key, callback) => {
            settings.listeners.push({ key, callback });
            return () => {
                settings.listeners = settings.listeners.filter((entry) => entry.callback !== callback);
            };
        },
    },
}));
vi.mock('../../utils/performance-monitor.js', () => ({ default: { startSpan: () => () => {} } }));

import {
    pushXP,
    dropFlatRepeats,
    calcStats,
    guildLevelFromXP,
    pruneDepartedMembers,
    mergeXPHistories,
    guildXPTracker,
    calcTimeToLevel,
    calcNextMemberSlotLevel,
    calcXPRemainingForLevel,
    calcStableRate,
    resolveStableRate,
    calcNextMemberSlotETA,
} from './guild-xp-tracker.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';
import { buildGuildLeftUpdated, buildGuildLeftCharacters } from '../../__fixtures__/wire/guild.js';

const MIN = 60 * 1000;

describe('pushXP', () => {
    test('a reading that repeats the last one carries nothing and is dropped', () => {
        // The guild leaderboard refreshes every 20 minutes, so opening the panel
        // three times in a row hands back the same snapshot three times
        const history = [];
        pushXP(history, { t: 0, xp: 1000 });
        pushXP(history, { t: 2 * MIN, xp: 1000 });
        pushXP(history, { t: 4 * MIN, xp: 1000 });
        expect(history).toHaveLength(1);
    });

    test('a flat reading is kept once the refresh window has passed', () => {
        // Then it means the guild really did earn nothing, which is a fact
        const history = [];
        pushXP(history, { t: 0, xp: 1000 });
        pushXP(history, { t: 25 * MIN, xp: 1000 });
        expect(history).toHaveLength(2);
    });

    test('real progress is always recorded', () => {
        const history = [];
        pushXP(history, { t: 0, xp: 1000 });
        pushXP(history, { t: 1 * MIN, xp: 1200 });
        expect(history).toHaveLength(2);
    });

    test('experience never goes backwards', () => {
        const history = [{ t: 0, xp: 1000 }];
        pushXP(history, { t: MIN, xp: 900 });
        expect(history).toHaveLength(1);
    });

    test('a reading more than a week after the last keeps that last one, so a rate still exists', () => {
        // Another guild is only read when the leaderboard is opened; opened ten
        // days apart, the week prune used to leave the new reading alone
        const day = 24 * 60 * MIN;
        const history = [
            { t: 0, xp: 1000 },
            { t: day, xp: 2000 },
        ];
        pushXP(history, { t: 11 * day, xp: 12_000 });
        expect(history).toEqual([
            { t: day, xp: 2000 },
            { t: 11 * day, xp: 12_000 },
        ]);
        expect(calcStats(history).lastXPH).toBeCloseTo(10_000 / (10 * 24), 6);
    });
});

describe('the blank-column bug', () => {
    test('repeat readings used to bury the rate, and no longer do', () => {
        // A day of real progress, then the panel opened twice in quick
        // succession — which is what every guild's history looked like
        const poisoned = [
            { t: 0, xp: 1_000_000 },
            { t: 12 * 60 * MIN, xp: 2_000_000 },
            { t: 12 * 60 * MIN + MIN, xp: 2_000_000 },
            { t: 12 * 60 * MIN + 2 * MIN, xp: 2_000_000 },
        ];
        // The last two readings are identical, so the rate between them is zero
        expect(calcStats(poisoned).lastXPH).toBe(0);

        // Healed, the newest pair spans real progress again
        const healed = dropFlatRepeats(poisoned);
        expect(healed).toHaveLength(2);
        expect(calcStats(healed).lastXPH).toBeCloseTo(1_000_000 / 12, 6);
    });

    test('healing leaves a genuinely idle stretch alone', () => {
        const idle = [
            { t: 0, xp: 1_000_000 },
            { t: 60 * MIN, xp: 1_000_000 },
        ];
        expect(dropFlatRepeats(idle)).toHaveLength(2);
        expect(calcStats(idle).lastXPH).toBe(0);
    });

    test('a history too short to rate says zero rather than guessing', () => {
        expect(calcStats([{ t: 0, xp: 5 }]).lastXPH).toBe(0);
        expect(calcStats([]).lastXPH).toBe(0);
        expect(calcStats(null).lastXPH).toBe(0);
    });
});

describe('guildLevelFromXP', () => {
    // The table is indexed from level 1 at zero XP, so an off-by-one here shows
    // up as a guild being told it is a level above or below the one the game
    // shows it — the kind of wrong that is noticed immediately and trusted never
    // again.
    test('a guild with no experience is level 1', () => {
        expect(guildLevelFromXP(0)).toMatchObject({ level: 1, nextLevelXP: 33, xpToNext: 33 });
    });

    test('crossing a threshold is the level', () => {
        expect(guildLevelFromXP(33).level).toBe(2);
        expect(guildLevelFromXP(75).level).toBe(2);
        expect(guildLevelFromXP(76).level).toBe(3);
    });

    test('past the end of the table there is nothing left to work towards', () => {
        const maxed = guildLevelFromXP(200_000_000_000);
        expect(maxed.nextLevelXP).toBeNull();
        expect(maxed.xpToNext).toBeNull();
    });

    test('a missing total is level 1 rather than a crash', () => {
        expect(guildLevelFromXP(undefined).level).toBe(1);
    });
});

describe('pruneDepartedMembers', () => {
    // The member history map never forgets, so somebody who left the guild kept
    // their weekly rate and sat in the roster's "Gone quiet" list permanently
    test('drops whoever the roster no longer lists, and says who', () => {
        const history = { 101: [{ t: 1, xp: 5 }], 9349: [{ t: 1, xp: 9000 }] };

        expect(pruneDepartedMembers(history, ['101'])).toEqual(['9349']);
        expect(Object.keys(history)).toEqual(['101']);
    });

    test('ids compare as strings, whichever way they arrived', () => {
        const history = { 101: [{ t: 1, xp: 5 }] };
        expect(pruneDepartedMembers(history, [101])).toEqual([]);
        expect(Object.keys(history)).toEqual(['101']);
    });

    test('an empty roster is not knowledge, and empties nothing', () => {
        // A message that arrived early, or one this script could not read, must
        // not be allowed to delete the guild
        const history = { 101: [{ t: 1, xp: 5 }] };
        expect(pruneDepartedMembers(history, [])).toEqual([]);
        expect(pruneDepartedMembers(history, null)).toEqual([]);
        expect(Object.keys(history)).toEqual(['101']);
    });

    test('nothing stored is nothing to drop', () => {
        expect(pruneDepartedMembers(null, ['1'])).toEqual([]);
        expect(pruneDepartedMembers({}, ['1'])).toEqual([]);
    });
});

describe('mergeXPHistories', () => {
    test('series are unioned by sample time, memory winning the same instant', () => {
        const stored = {
            Milky: [
                { t: 1, xp: 10 },
                { t: 2, xp: 20 },
            ],
            Other: [{ t: 5, xp: 1 }],
        };
        const memory = {
            Milky: [
                { t: 2, xp: 21 },
                { t: 3, xp: 30 },
            ],
            Third: [{ t: 9, xp: 9 }],
        };

        const merged = mergeXPHistories(stored, memory);
        expect(merged.Milky).toEqual([
            { t: 1, xp: 10 },
            { t: 2, xp: 21 },
            { t: 3, xp: 30 },
        ]);
        // Series only one side knows are kept, not overwritten
        expect(merged.Other).toEqual([{ t: 5, xp: 1 }]);
        expect(merged.Third).toEqual([{ t: 9, xp: 9 }]);
    });

    test('garbage on either side is not a crash', () => {
        expect(mergeXPHistories(null, { a: [{ t: 1, xp: 1 }] })).toEqual({ a: [{ t: 1, xp: 1 }] });
        expect(mergeXPHistories({ a: 'nope' }, { a: [{ t: 1, xp: 1 }] })).toEqual({ a: [{ t: 1, xp: 1 }] });
    });
});

describe('the XP history cannot be wiped by a failed read or a stale copy', () => {
    const GUILD_KEY = 'guildXP_Milky';
    const MEMBER_KEY = 'memberXP_g1';
    const BOARD_KEY = 'guildLeaderboardXP';
    const stored = (key) => storageMock.store.get(key);
    /** A login snapshot, as the tracker sees it */
    const initData = (xp = 1000) => ({
        guild: { name: 'Milky', experience: xp, createdAt: 0 },
        guildCharacterMap: { 101: { guildID: 'g1', guildExperience: 5 } },
        guildSharableCharacterMap: { 101: { name: 'Ada' } },
    });

    beforeEach(() => {
        storageMock.store.clear();
        storageMock.unavailable = false;
        storageMock.set.mockClear();
        guildXPTracker.disable();
        guildXPTracker.ownGuildName = null;
        guildXPTracker.ownGuildID = null;
    });

    test('a load while storage is unavailable keeps the in-memory history rather than blanking it', async () => {
        guildXPTracker.ownGuildName = 'Milky';
        guildXPTracker.ownGuildID = 'g1';
        guildXPTracker.guildXPHistory = { Milky: [{ t: 1, xp: 1 }] };
        guildXPTracker.memberXPHistory = { 101: [{ t: 1, xp: 1 }] };
        storageMock.unavailable = true;

        await guildXPTracker._onCharacterInit(initData());

        expect(guildXPTracker.guildXPHistory.Milky.map((s) => s.t)).toEqual([1, expect.any(Number)]);
        expect(guildXPTracker.memberXPHistory[101].map((s) => s.t)).toEqual([1, expect.any(Number)]);
    });

    test('dropping a departed member after a failed read does not write a partial history over the stored one', async () => {
        const MEMBERS = 'memberXP_g1';
        const at = (t) => ({ t, xp: t });
        storageMock.store.set(MEMBERS, { 101: [at(1), at(2)], 102: [at(1), at(2)], 999: [at(1)] });
        // A reconnect: this tab holds less than storage does, and 999 has left the guild
        guildXPTracker.ownGuildName = 'Milky';
        guildXPTracker.ownGuildID = 'g1';
        guildXPTracker.memberXPHistory = { 101: [at(2)], 999: [at(1)] };
        const real = storageMock.tryGet.getMockImplementation();
        let failed = false;
        storageMock.tryGet.mockImplementation(async (key) => {
            if (key === MEMBERS && !failed) {
                failed = true;
                return null;
            }
            return real(key);
        });

        await guildXPTracker._onCharacterInit(initData());
        await guildXPTracker._saveChains.get(MEMBERS);
        storageMock.tryGet.mockImplementation(real);

        expect(failed).toBe(true);
        expect(
            stored(MEMBERS)[101]
                .map((s) => s.t)
                .slice(0, 2)
        ).toEqual([1, 2]);
        expect(stored(MEMBERS)[102].map((s) => s.t)).toEqual([1, 2]);
    });

    test('a save while storage cannot be read is skipped, not written blind over the stored history', async () => {
        storageMock.store.set(GUILD_KEY, {
            Milky: [
                { t: 1, xp: 1 },
                { t: 2, xp: 2 },
            ],
        });
        // The failure mode that used to wipe histories: memory emptied by a
        // failed load, then an update saves that emptiness back
        guildXPTracker.guildXPHistory = {};
        storageMock.unavailable = true;

        await guildXPTracker._onGuildUpdated({ guild: { name: 'Milky', experience: 3 } });
        await guildXPTracker._saveChains.get(GUILD_KEY);

        expect(stored(GUILD_KEY).Milky.map((s) => s.t)).toEqual([1, 2]);
        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('a guild leaderboard reading is recorded before the same message reaches the display', () => {
        // The display redraws synchronously in the same dispatch; a reading
        // recorded a microtask later drew every open one reading behind
        guildXPTracker.ownGuildName = 'Milky';
        guildXPTracker.leaderboardXPHistory = { Rival: [{ t: 1, xp: 100 }] };

        guildXPTracker._onLeaderboardUpdated({
            leaderboardCategory: 'guild',
            leaderboard: { rows: [{ name: 'Rival', value2: 500 }] },
        });

        expect(guildXPTracker.leaderboardXPHistory.Rival.map((s) => s.xp)).toEqual([100, 500]);
    });

    test('while the history is still loading, a leaderboard reading waits for it and is kept', async () => {
        storageMock.store.set(BOARD_KEY, { Rival: [{ t: 1, xp: 100 }] });
        guildXPTracker.ownGuildName = 'Milky';
        let finishLoad;
        const load = guildXPTracker._trackLoad(
            new Promise((resolve) => {
                finishLoad = resolve;
            })
        );

        const recorded = guildXPTracker._onLeaderboardUpdated({
            leaderboardCategory: 'guild',
            leaderboard: { rows: [{ name: 'Rival', value2: 500 }] },
        });
        expect(guildXPTracker.leaderboardXPHistory.Rival).toBeUndefined();

        guildXPTracker.leaderboardXPHistory = structuredClone(storageMock.store.get(BOARD_KEY));
        finishLoad();
        await load;
        await recorded;

        expect(guildXPTracker.leaderboardXPHistory.Rival.map((s) => s.xp)).toEqual([100, 500]);
    });

    test.each([
        ['guild XP', GUILD_KEY],
        ['member XP', MEMBER_KEY],
        ['leaderboard XP', BOARD_KEY],
    ])('%s: a value a sync pull stores between the probe and the write is folded in', async (_name, key) => {
        storageMock.store.set(key, { a: [{ t: 1, xp: 1 }] });
        // The pull lands after the save has probed storage and before its debounced write does
        storageMock.beforeSet = () => {
            storageMock.store.set(key, { a: [{ t: 1, xp: 1 }], pulled: [{ t: 5, xp: 5 }] });
        };

        expect(await guildXPTracker._persist(key, { a: [{ t: 1, xp: 1 }], mine: [{ t: 9, xp: 9 }] })).toBe(true);

        expect(Object.keys(stored(key)).sort()).toEqual(['a', 'mine', 'pulled']);
    });

    test('a save merges what is stored under what is in memory, so another tab\u2019s samples survive', async () => {
        storageMock.store.set(GUILD_KEY, { Milky: [{ t: 1, xp: 1 }], Other: [{ t: 1, xp: 1 }] });
        guildXPTracker.guildXPHistory = { Milky: [{ t: 2, xp: 2 }] };

        await guildXPTracker._onGuildUpdated({ guild: { name: 'Milky', experience: 3 } });
        await guildXPTracker._saveChains.get(GUILD_KEY);

        expect(stored(GUILD_KEY).Milky.map((s) => s.t)).toEqual([1, 2, expect.any(Number)]);
        expect(stored(GUILD_KEY).Other).toEqual([{ t: 1, xp: 1 }]);
        // And memory has learned it, in place
        expect(guildXPTracker.guildXPHistory.Other).toEqual([{ t: 1, xp: 1 }]);
    });

    test('once storage is back, the next save lands everything recorded meanwhile', async () => {
        storageMock.store.set(MEMBER_KEY, { 101: [{ t: 1, xp: 1 }] });
        guildXPTracker.ownGuildID = 'g1';
        guildXPTracker.memberXPHistory = {};
        storageMock.unavailable = true;
        // Two readings at two distinct instants, whatever the machine's clock does
        const base = Date.now();
        vi.useFakeTimers();
        try {
            vi.setSystemTime(base);
            await guildXPTracker._onMembersUpdated({
                guildCharacterMap: { 101: { guildID: 'g1', guildExperience: 2 } },
            });
            await guildXPTracker._saveChains.get(MEMBER_KEY);
            expect(stored(MEMBER_KEY)[101].map((s) => s.t)).toEqual([1]);

            storageMock.unavailable = false;
            vi.setSystemTime(base + 60_000);
            await guildXPTracker._onMembersUpdated({
                guildCharacterMap: { 101: { guildID: 'g1', guildExperience: 3 } },
            });
            await guildXPTracker._saveChains.get(MEMBER_KEY);

            expect(stored(MEMBER_KEY)[101].map((s) => s.xp)).toEqual([1, 2, 3]);
        } finally {
            vi.useRealTimers();
        }
    });

    test('switching guild loads that guild\u2019s record; a failed read starts it empty, not with the old guild', async () => {
        guildXPTracker.ownGuildID = 'g1';
        guildXPTracker.memberXPHistory = { 101: [{ t: 1, xp: 1 }] };
        storageMock.store.set('memberXP_g2', { 202: [{ t: 1, xp: 7 }] });

        await guildXPTracker._onMembersUpdated({ guildCharacterMap: { 202: { guildID: 'g2', guildExperience: 8 } } });
        await guildXPTracker._saveChains.get('memberXP_g2');
        expect(Object.keys(guildXPTracker.memberXPHistory)).toEqual(['202']);
        expect(stored('memberXP_g2')[202].map((s) => s.xp)).toEqual([7, 8]);

        storageMock.unavailable = true;
        await guildXPTracker._onMembersUpdated({ guildCharacterMap: { 303: { guildID: 'g3', guildExperience: 9 } } });
        await guildXPTracker._saveChains.get('memberXP_g3');
        expect(Object.keys(guildXPTracker.memberXPHistory)).toEqual(['303']);
        expect(stored('memberXP_g3')).toBeUndefined(); // refused, not written blind
    });

    test('changing guild reads the new guild’s record instead of copying the old one across', async () => {
        // `_persist` writes the whole `guildName → series` map under the key
        // of whichever guild is current, so the map in hand has to be the
        // arriving guild's before the write
        guildXPTracker.ownGuildName = 'Testmaxxing';
        guildXPTracker.guildXPHistory = { Testmaxxing: [{ t: 1, xp: 100 }] };
        storageMock.store.set('guildXP_SuperMoo', { SuperMoo: [{ t: 1, xp: 5 }] });

        await guildXPTracker._onGuildUpdated({ guild: { name: 'SuperMoo', experience: 6 } });
        await guildXPTracker._saveChains.get('guildXP_SuperMoo');

        expect(Object.keys(guildXPTracker.guildXPHistory)).toEqual(['SuperMoo']);
        expect(stored('guildXP_SuperMoo').Testmaxxing).toBeUndefined();
        expect(stored('guildXP_SuperMoo').SuperMoo.map((s) => s.xp)).toEqual([5, 6]);
        // The guild they left keeps its own, for if they go back
        expect(stored('guildXP_Testmaxxing')).toBeUndefined();
    });

    test('leaving the guild drops the guild and its roster, and joining another reads that one\u2019s record', async () => {
        // The game sends `guild: null` and empty maps on a leave (wire/guild.js); a null guild used to be
        // ignored, so the panel kept naming the guild left and listing its members
        const names = [];
        guildXPTracker.onOwnGuildChange((name) => names.push(name));
        guildXPTracker.ownGuildName = 'Testmaxxing';
        guildXPTracker.ownGuildID = 'g1';
        guildXPTracker.guildSnapshotID = 'g1';
        guildXPTracker.guildXPHistory = { Testmaxxing: [{ t: 1, xp: 100 }] };
        guildXPTracker.memberMeta = { 101: { name: 'Alice' } };
        guildXPTracker.rawSharableMap = { 101: { name: 'Alice' } };

        await guildXPTracker._onGuildUpdated(buildGuildLeftUpdated());
        await guildXPTracker._onMembersUpdated(buildGuildLeftCharacters());

        expect(guildXPTracker.getOwnGuildName()).toBeNull();
        expect(guildXPTracker.getOwnGuildSnapshotID()).toBeNull();
        expect(guildXPTracker.getOwnGuildID()).toBeNull();
        expect(guildXPTracker.memberMeta).toEqual({});
        expect(guildXPTracker.rawSharableMap).toEqual({});
        expect(names).toEqual([null]);

        storageMock.store.set('guildXP_SuperMoo', { SuperMoo: [{ t: 1, xp: 5 }] });
        await guildXPTracker._onGuildUpdated({ guild: { name: 'SuperMoo', experience: 6 } });
        await guildXPTracker._saveChains.get('guildXP_SuperMoo');
        expect(guildXPTracker.getOwnGuildName()).toBe('SuperMoo');
        expect(Object.keys(guildXPTracker.guildXPHistory)).toEqual(['SuperMoo']);
        expect(stored('guildXP_SuperMoo').SuperMoo.map((s) => s.xp)).toEqual([5, 6]);

        storageMock.store.set('memberXP_g2', { 202: [{ t: 1, xp: 7 }] });
        await guildXPTracker._onMembersUpdated({ guildCharacterMap: { 202: { guildID: 'g2', guildExperience: 8 } } });
        await guildXPTracker._saveChains.get('memberXP_g2');
        expect(guildXPTracker.getOwnGuildID()).toBe('g2');
        expect(Object.keys(guildXPTracker.memberXPHistory)).toEqual(['202']);
    });

    test('resetMemberData is an intentional clear and writes as-is', async () => {
        storageMock.store.set(MEMBER_KEY, { 101: [{ t: 1, xp: 1 }] });
        guildXPTracker.ownGuildID = 'g1';
        guildXPTracker.memberXPHistory = { 101: [{ t: 1, xp: 1 }] };

        await guildXPTracker.resetMemberData();
        expect(stored(MEMBER_KEY)).toEqual({});
    });

    test('two guild switches racing land the later one, not whichever read resolved last', async () => {
        // A fast double guild-hop (or two updates arriving close together): the
        // first switch's read is still in flight when the second switch's own
        // read starts, and storage can answer either one first.
        guildXPTracker.ownGuildID = 'g1';
        guildXPTracker.memberXPHistory = { 101: [{ t: 1, xp: 1 }] };
        storageMock.store.set('memberXP_g2', { 202: [{ t: 1, xp: 7 }] });
        storageMock.store.set('memberXP_g3', { 303: [{ t: 1, xp: 9 }] });

        // Gate the first switch's read (g2) so the second switch's (g3) can be
        // made to resolve first, the way a slower or contended read genuinely
        // could
        let releaseG2;
        const g2Gate = new Promise((resolve) => {
            releaseG2 = resolve;
        });
        storageMock.tryGet.mockImplementation(async (key) => {
            if (key === 'memberXP_g2') await g2Gate;
            return storageMock.store.has(key)
                ? { found: true, value: structuredClone(storageMock.store.get(key)) }
                : { found: false, value: null };
        });

        try {
            const first = guildXPTracker._onMembersUpdated({
                guildCharacterMap: { 202: { guildID: 'g2', guildExperience: 8 } },
            });
            const second = guildXPTracker._onMembersUpdated({
                guildCharacterMap: { 303: { guildID: 'g3', guildExperience: 9 } },
            });
            await second;
            releaseG2();
            await first;

            // The second, later switch wins — not the first one's read landing last
            expect(guildXPTracker.ownGuildID).toBe('g3');
            expect(Object.keys(guildXPTracker.memberXPHistory)).toEqual(['303']);
        } finally {
            storageMock.tryGet.mockImplementation(async (key) => {
                if (storageMock.unavailable) return null;
                return storageMock.store.has(key)
                    ? { found: true, value: structuredClone(storageMock.store.get(key)) }
                    : { found: false, value: null };
            });
        }
    });
});

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('the guild leaderboard series is one account-wide record', () => {
    const BOARD_KEY = 'guildLeaderboardXP';
    const stored = (key) => storageMock.store.get(key);
    const board = (rows) => ({ leaderboardCategory: 'guild', leaderboard: { rows } });
    const guildInit = (name, id, xp = 1000) => ({
        guild: { name, experience: xp, createdAt: 0 },
        guildCharacterMap: { 101: { guildID: id, guildExperience: 5 } },
        guildSharableCharacterMap: { 101: { name: 'Ada' } },
    });
    const flush = async () => {
        for (const chain of guildXPTracker._saveChains.values()) await chain;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        storageMock.store.clear();
        storageMock.unavailable = false;
        storageMock.set.mockClear();
        guildXPTracker.disable();
        dataManagerMock.characterData = null;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('a player with no guild saves the readings and sees a rate after a reload', async () => {
        await guildXPTracker._onCharacterInit({ guild: null });
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 1000 }]));
        vi.setSystemTime(new Date('2026-01-01T02:00:00Z'));
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 3000 }]));
        await flush();
        expect(stored(BOARD_KEY).Rival.map((s) => s.xp)).toEqual([1000, 3000]);

        guildXPTracker.disable();
        await guildXPTracker._onCharacterInit({ guild: null });

        expect(guildXPTracker.getGuildStats('Rival').lastXPH).toBeCloseTo(1000, 6);
        expect(guildXPTracker.getCurrentGuildXP('Rival')).toBe(3000);
    });

    test('a login load still reading when the character switches leaves nothing of the old character behind', async () => {
        const gate = { release: null };
        const held = new Promise((resolve) => {
            gate.release = resolve;
        });
        const real = storageMock.tryGet.getMockImplementation();
        storageMock.tryGet.mockImplementationOnce(async (key) => {
            await held;
            return real(key);
        });
        const pending = guildXPTracker._onCharacterInit(guildInit('Milky', 'g1'));

        guildXPTracker.disable();
        gate.release();
        await pending;
        await flush();

        expect(guildXPTracker.getOwnGuildName()).toBeNull();
        expect(guildXPTracker.getOwnGuildID()).toBeNull();
        expect(stored('guildXP_Milky')).toBeUndefined();
    });

    test('characters in different guilds share one series and leave their own records alone', async () => {
        await guildXPTracker._onCharacterInit(guildInit('Milky', 'g1'));
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 1000 }]));
        await flush();

        // The other character, in another guild, on the same account
        guildXPTracker.disable();
        vi.setSystemTime(new Date('2026-01-01T03:00:00Z'));
        await guildXPTracker._onCharacterInit(guildInit('Cheesy', 'g2'));
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 4000 }]));
        await flush();

        expect(stored(BOARD_KEY).Rival.map((s) => s.xp)).toEqual([1000, 4000]);
        expect(guildXPTracker.getGuildStats('Rival').lastXPH).toBeCloseTo(1000, 6);
        expect(stored('guildXP_Milky')).toBeDefined();
        expect(stored('guildXP_Cheesy')).toBeDefined();
        expect(stored('guildXP_Milky').Rival).toBeUndefined();
        expect(stored('guildXP_Cheesy').Rival).toBeUndefined();
    });

    test('another guild read either side of a board refresh is rated over the refresh, the own guild as it moved', () => {
        const now = Date.now();
        const series = [
            { t: now - 120_000, xp: 100_000 },
            { t: now, xp: 120_000 },
        ];
        guildXPTracker.guildXPHistory = { Milky: structuredClone(series) };
        guildXPTracker.leaderboardXPHistory = { Rival: structuredClone(series) };

        expect(guildXPTracker.getGuildStats('Rival')).toMatchObject({
            lastXPH: 60_000,
            lastHourXPH: 60_000,
            lastSpanMs: 20 * 60_000,
        });
        expect(guildXPTracker.getGuildStats('Milky').lastXPH).toBeCloseTo(600_000, 6);
    });

    test('a cached leaderboard snapshot older than the newest own sample does not lower the current XP', () => {
        guildXPTracker.guildXPHistory = { Milky: [{ t: 10, xp: 1000 }] };
        guildXPTracker.leaderboardXPHistory = { Milky: [{ t: 11, xp: 900 }] };

        expect(guildXPTracker.getCurrentGuildXP('Milky')).toBe(1000);
        expect(guildXPTracker._seriesOf('Milky')).toEqual([{ t: 10, xp: 1000 }]);
        expect(guildXPTracker.getGuildStats('Milky').lastXPH).toBeGreaterThanOrEqual(0);
    });

    test('another guild unioned across tabs stays ascending, so its current XP is not stale and its rate not negative', () => {
        guildXPTracker.leaderboardXPHistory = {
            Rival: [
                { t: 10, xp: 1000 },
                { t: 11, xp: 950 },
            ],
        };

        expect(guildXPTracker._seriesOf('Rival')).toEqual([{ t: 10, xp: 1000 }]);
        expect(guildXPTracker.getCurrentGuildXP('Rival')).toBe(1000);
        expect(guildXPTracker.getGuildStats('Rival').lastXPH).toBeGreaterThanOrEqual(0);
    });

    test('the own guild reads from both its own messages and the leaderboard', async () => {
        await guildXPTracker._onCharacterInit(guildInit('Milky', 'g1', 1000));
        vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Milky', value2: 2000 }]));
        vi.setSystemTime(new Date('2026-01-01T02:00:00Z'));
        await guildXPTracker._onGuildUpdated({ guild: { name: 'Milky', experience: 3000 } });

        expect(guildXPTracker.getGuildSeries('Milky').map((s) => s.xp)).toEqual([1000, 2000, 3000]);
        expect(guildXPTracker.getAllGuildHistories().Milky).toHaveLength(3);
    });

    test('other guilds saved inside the own-guild record move to the account-wide one, history intact', async () => {
        storageMock.store.set('guildXP_Milky', {
            Milky: [{ t: 10, xp: 100 }],
            Rival: [
                { t: 1, xp: 10 },
                { t: 2, xp: 20 },
            ],
        });
        storageMock.store.set(BOARD_KEY, { Rival: [{ t: 3, xp: 30 }], Other: [{ t: 3, xp: 5 }] });

        await guildXPTracker._onCharacterInit(guildInit('Milky', 'g1'));
        await vi.runAllTimersAsync();
        await flush();

        expect(stored(BOARD_KEY).Rival.map((s) => s.xp)).toEqual([10, 20, 30]);
        expect(stored(BOARD_KEY).Other).toBeDefined();
        expect(Object.keys(stored('guildXP_Milky'))).toEqual(['Milky']);
        expect(guildXPTracker.getGuildSeries('Rival').map((s) => s.xp)).toEqual([10, 20, 30]);
    });

    test('the own-guild record is not stripped when the account-wide write fails', async () => {
        storageMock.store.set('guildXP_Milky', { Milky: [{ t: 10, xp: 100 }], Rival: [{ t: 1, xp: 10 }] });
        storageMock.set.mockImplementation(async (key, value) => {
            if (key === BOARD_KEY) return false;
            storageMock.store.set(key, structuredClone(value));
            return true;
        });

        await guildXPTracker._onCharacterInit(guildInit('Milky', 'g1'));
        await flush();

        expect(stored('guildXP_Milky').Rival).toBeDefined();
        storageMock.set.mockImplementation(async (key, value) => {
            storageMock.store.set(key, structuredClone(value));
            return true;
        });
    });

    test('a guild named like the record key cannot collide with it', async () => {
        await guildXPTracker._onCharacterInit(guildInit('leaderboard', 'g1'));
        await flush();

        expect(stored('guildXP_leaderboard')).toBeDefined();
        expect(stored(BOARD_KEY)).toBeUndefined();
    });
});

describe('calcTimeToLevel - exact-threshold boundary', () => {
    test('does not return null when currentXP lands exactly on a level threshold', () => {
        // 76 is a real threshold in LEVEL_EXPERIENCE_TABLE (level 3). Landing exactly on it
        // means "just reached this level" - there must still be a well-defined ETA to the
        // level after it, not a bogus null.
        const result = calcTimeToLevel(76, 100);
        expect(result).not.toBeNull();
        // Next threshold after 76 is 132: (132-76)/100 * 3600000
        expect(result).toBeCloseTo(((132 - 76) / 100) * 3600000, 0);
    });

    test('still returns the correct ETA for an ordinary in-between XP value', () => {
        const result = calcTimeToLevel(100, 100);
        expect(result).toBeCloseTo(((132 - 100) / 100) * 3600000, 0);
    });

    test('returns null when the rate is zero or negative', () => {
        expect(calcTimeToLevel(100, 0)).toBeNull();
        expect(calcTimeToLevel(100, -5)).toBeNull();
    });
});

describe('calcNextMemberSlotLevel', () => {
    test.each([
        [1, 3],
        [2, 3],
        [3, 6],
        [4, 6],
        [44, 45],
        [45, 48],
        [46, 48],
        [47, 48],
        [48, 51],
    ])('guild level %i targets level %i', (level, expected) => {
        expect(calcNextMemberSlotLevel(level)).toBe(expected);
    });
});

describe('calcXPRemainingForLevel', () => {
    // Native shape: indexed by level, index 0 unused
    const table = [0, 0, 33, 76, 132, 202];

    test('returns native-table XP remaining for a target level', () => {
        expect(calcXPRemainingForLevel(10, 3, table)).toBe(76 - 10);
    });

    test('exact current-XP-at-threshold does not return a negative or incorrect value', () => {
        expect(calcXPRemainingForLevel(76, 3, table)).toBe(0);
    });

    test('clamps to 0 rather than negative when currentXP already exceeds targetXP', () => {
        expect(calcXPRemainingForLevel(500, 3, table)).toBe(0);
    });

    test('returns null when the table has no entry for targetLevel (index out of range)', () => {
        expect(calcXPRemainingForLevel(10, 999, table)).toBeNull();
    });

    test('returns null when no table is supplied', () => {
        expect(calcXPRemainingForLevel(10, 3, undefined)).toBeNull();
    });
});

describe('calcStableRate', () => {
    test('is null with fewer than 2 points in the window', () => {
        expect(calcStableRate([{ t: Date.now(), xp: 100 }], DAY)).toBeNull();
    });

    test('is null when the two points span too little of the window (noisy sample)', () => {
        const now = Date.now();
        const arr = [
            { t: now - 2 * MIN, xp: 100 },
            { t: now, xp: 200 },
        ];
        // 2 minutes span inside a 24h window is far short of the 25% (6h) requirement.
        expect(calcStableRate(arr, DAY)).toBeNull();
    });

    test('computes a real rate when the span covers a meaningful fraction of the window', () => {
        const now = Date.now();
        const arr = [
            { t: now - 20 * HOUR, xp: 0 },
            { t: now, xp: 1000 },
        ];
        expect(calcStableRate(arr, DAY)).toBeCloseTo(50, 0); // 1000 xp / 20h = 50 xp/h
    });
});

describe('resolveStableRate', () => {
    test('prefers a stable 24h rate over a stable 1h rate', () => {
        const now = Date.now();
        const arr = [
            { t: now - 20 * HOUR, xp: 0 },
            { t: now - 40 * MIN, xp: 1000 },
            { t: now, xp: 1100 },
        ];
        const result = resolveStableRate(arr);
        expect(result.basis).toBe('24h');
    });

    test('falls back to a stable 1h rate when the 24h window is not stable', () => {
        const now = Date.now();
        const arr = [
            { t: now - 40 * MIN, xp: 0 },
            { t: now, xp: 100 },
        ];
        const result = resolveStableRate(arr);
        expect(result.basis).toBe('1h');
    });

    test('is null when neither window has a stable sample (collecting data)', () => {
        const now = Date.now();
        const arr = [
            { t: now - 2 * MIN, xp: 0 },
            { t: now, xp: 10 },
        ];
        expect(resolveStableRate(arr)).toBeNull();
    });

    test('a stable rate of exactly zero is still resolved (not treated as unstable)', () => {
        const now = Date.now();
        const arr = [
            { t: now - 20 * HOUR, xp: 500 },
            { t: now, xp: 500 },
        ];
        const result = resolveStableRate(arr);
        expect(result).not.toBeNull();
        expect(result.rate).toBe(0);
        expect(result.basis).toBe('24h');
    });
});

describe('calcNextMemberSlotETA', () => {
    const table = [0, 0, 33, 76, 132, 202, 286, 386, 503, 637, 791, 964, 1159, 1377, 1620, 1891];

    test('returns an ok ETA when a stable rate exists', () => {
        const now = Date.now();
        const history = [
            { t: now - 20 * HOUR, xp: 10 },
            { t: now, xp: 50 },
        ];
        const result = calcNextMemberSlotETA(2, 50, history, table);
        expect(result.status).toBe('ok');
        expect(result.targetLevel).toBe(3);
        expect(result.xpRemaining).toBe(table[3] - 50);
        expect(result.rateBasis).toBe('24h');
        expect(result.etaMs).toBeGreaterThan(0);
    });

    test('returns collecting-data status when no stable sample exists yet', () => {
        const now = Date.now();
        const history = [{ t: now - MIN, xp: 10 }];
        const result = calcNextMemberSlotETA(2, 10, history, table);
        expect(result.status).toBe('collecting-data');
        expect(result.targetLevel).toBe(3);
        expect(result).not.toHaveProperty('etaMs');
    });

    test('returns zero-rate status instead of a fake infinite ETA when the stable rate is 0', () => {
        const now = Date.now();
        const history = [
            { t: now - 20 * HOUR, xp: 10 },
            { t: now, xp: 10 },
        ];
        const result = calcNextMemberSlotETA(2, 10, history, table);
        expect(result.status).toBe('zero-rate');
        expect(result).not.toHaveProperty('etaMs');
    });

    test('a guild level already on a slot boundary targets the next boundary, not itself', () => {
        const result = calcNextMemberSlotETA(3, 0, [], table);
        expect(result.targetLevel).toBe(6);
    });

    test('Guild Hall / building levels play no role - only guild level feeds the target', () => {
        // No building-level parameter exists on this function at all; this is a documentation
        // test that the signature never grows one accidentally.
        expect(calcNextMemberSlotETA.length).toBe(4);
    });

    test('returns null when the level table has no entry for the target level', () => {
        const result = calcNextMemberSlotETA(2, 10, [], [0, 0, 33]);
        expect(result).toBeNull();
    });

    test('returns null when guildLevel is not a number', () => {
        expect(calcNextMemberSlotETA(null, 10, [], table)).toBeNull();
    });
});

describe('getNextMemberSlotETA', () => {
    beforeEach(() => {
        guildXPTracker.ownGuildName = 'Milky Way';
        guildXPTracker.ownGuildLevel = null;
        guildXPTracker.guildXPHistory = {};
        dataManagerMock.initClientData = null;
    });

    test('only answers for the player’s own guild', () => {
        guildXPTracker.guildXPHistory = { Other: [{ t: Date.now(), xp: 50 }] };
        expect(guildXPTracker.getNextMemberSlotETA('Other')).toBeNull();
    });

    test('without a native table or a reported level it reads both off the local XP curve', () => {
        // 50 XP is level 2 (crossed 33, not yet 76); the next slot level is 3 at 76 XP
        guildXPTracker.guildXPHistory = { 'Milky Way': [{ t: Date.now(), xp: 50 }] };
        const result = guildXPTracker.getNextMemberSlotETA('Milky Way');
        expect(result.targetLevel).toBe(3);
        expect(result.xpRemaining).toBe(76 - 50);
        expect(result.status).toBe('collecting-data');
    });

    test('a level reported by the game wins over the one derived from XP', () => {
        guildXPTracker.ownGuildLevel = 3;
        guildXPTracker.guildXPHistory = { 'Milky Way': [{ t: Date.now(), xp: 50 }] };
        expect(guildXPTracker.getNextMemberSlotETA('Milky Way').targetLevel).toBe(6);
    });

    test('the native level table is preferred when initClientData has one', () => {
        dataManagerMock.initClientData = { levelExperienceTable: [0, 0, 40, 90, 150] };
        guildXPTracker.guildXPHistory = { 'Milky Way': [{ t: Date.now(), xp: 50 }] };
        expect(guildXPTracker.getNextMemberSlotETA('Milky Way').xpRemaining).toBe(90 - 50);
    });
});

describe('with XP history tracking switched off', () => {
    beforeEach(() => {
        storageMock.store.clear();
        storageMock.set.mockClear();
        guildXPTracker.disable();
        guildXPTracker.ownGuildName = null;
        guildXPTracker.ownGuildID = null;
        guildXPTracker.guildXPHistory = {};
        guildXPTracker.memberXPHistory = {};
        guildXPTracker.memberMeta = {};
        settings.guildXPTracker = false;
    });

    afterEach(() => {
        settings.guildXPTracker = true;
        guildXPTracker.disable();
    });

    test('still collects the member sign-ups the trials features read, and writes no history', async () => {
        const signedUp = {
            name: 'Ada',
            signedUpCombatTrialHrid: '/guild_combat/badger',
            signupWeekStartAt: 'w1',
        };
        await guildXPTracker.initialize();
        expect(guildXPTracker.initialized).toBe(true);

        await guildXPTracker._onCharacterInit({
            guild: { name: 'Milky', experience: 1000, createdAt: 0, currentWeekStartAt: 'w1' },
            guildCharacterMap: {
                101: {
                    guildID: 'g1',
                    guildExperience: 5,
                    signedUpCombatTrialHrid: signedUp.signedUpCombatTrialHrid,
                    signupWeekStartAt: 'w1',
                },
            },
            guildSharableCharacterMap: { 101: { name: 'Ada' } },
        });

        expect(guildXPTracker.getCurrentWeekStartAt()).toBe('w1');
        expect(guildXPTracker.getMemberMeta(101)).toMatchObject(signedUp);
        expect(guildXPTracker.guildXPHistory).toEqual({});
        expect(guildXPTracker.memberXPHistory).toEqual({});
        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('turning it back on loads the saved history for the current guild without waiting for an update', async () => {
        storageMock.store.set('guildXP_Milky', { Milky: [{ t: 1, xp: 10 }] });
        storageMock.store.set('memberXP_g1', { 101: [{ t: 1, xp: 5 }] });
        await guildXPTracker.initialize();
        await guildXPTracker._onCharacterInit({
            guild: { name: 'Milky', experience: 1000, createdAt: 0 },
            guildCharacterMap: { 101: { guildID: 'g1', guildExperience: 5 } },
            guildSharableCharacterMap: { 101: { name: 'Ada' } },
        });
        expect(guildXPTracker.guildXPHistory).toEqual({});

        settings.guildXPTracker = true;
        for (const entry of settings.listeners.filter((e) => e.key === 'guildXPTracker')) await entry.callback(true);
        await vi.waitFor(() => expect(guildXPTracker.guildXPHistory.Milky).toEqual([{ t: 1, xp: 10 }]));
        expect(guildXPTracker.memberXPHistory[101]).toEqual([{ t: 1, xp: 5 }]);

        // Cleanup stops listening
        guildXPTracker.disable();
        expect(settings.listeners.filter((e) => e.key === 'guildXPTracker')).toHaveLength(0);
    });

    test('a guild change while tracking is off does not carry the old guild history into the new one', async () => {
        await guildXPTracker.initialize();
        guildXPTracker.ownGuildName = 'Milky';
        guildXPTracker.ownGuildID = 'g1';
        guildXPTracker.guildXPHistory = { Milky: [{ t: 1, xp: 10 }] };
        guildXPTracker.memberXPHistory = { 101: [{ t: 1, xp: 5 }] };

        await guildXPTracker._onGuildUpdated({ guild: { name: 'Other', experience: 1 } });
        await guildXPTracker._onMembersUpdated({
            guildCharacterMap: { 202: { guildID: 'g2', guildExperience: 3 } },
            guildSharableCharacterMap: { 202: { name: 'Bo' } },
        });

        expect(guildXPTracker.guildXPHistory).toEqual({});
        expect(guildXPTracker.memberXPHistory).toEqual({});
        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('turning it on seeds the current guild and member XP even with nothing saved', async () => {
        const login = {
            guild: { name: 'Milky', experience: 1000, createdAt: 0 },
            guildCharacterMap: { 101: { guildID: 'g1', guildExperience: 5 } },
            guildSharableCharacterMap: { 101: { name: 'Ada' } },
        };
        dataManagerMock.characterData = login;
        try {
            await guildXPTracker.initialize();
            await guildXPTracker._onCharacterInit(login);
            expect(guildXPTracker.guildXPHistory).toEqual({});

            settings.guildXPTracker = true;
            for (const entry of settings.listeners.filter((e) => e.key === 'guildXPTracker'))
                await entry.callback(true);

            await vi.waitFor(() => expect(guildXPTracker.guildXPHistory.Milky).toHaveLength(1));
            expect(guildXPTracker.guildXPHistory.Milky[0].xp).toBe(1000);
            expect(guildXPTracker.memberXPHistory[101].map((sample) => sample.xp)).toEqual([5]);
            // The metadata was not rebuilt
            expect(guildXPTracker.getMemberMeta(101)?.name).toBe('Ada');
        } finally {
            dataManagerMock.characterData = null;
        }
    });
});

describe('onMetaChanged — roster and sign-up subscribers', () => {
    beforeEach(() => {
        storageMock.store.clear();
        storageMock.unavailable = false;
        settings.guildXPTracker = true;
        guildXPTracker.disable();
        guildXPTracker.ownGuildName = 'Milky';
        guildXPTracker.ownGuildID = null;
        guildXPTracker.memberXPHistory = {};
        guildXPTracker.memberMeta = {};
        // An earlier suite can leave a load counted as pending; these tests start from none
        guildXPTracker._loadsPending = 0;
        guildXPTracker.ready = null;
    });

    afterEach(() => {
        storageMock.tryGet.mockReset().mockImplementation(async (key) => {
            if (storageMock.unavailable) return null;
            return storageMock.store.has(key)
                ? { found: true, value: structuredClone(storageMock.store.get(key)) }
                : { found: false, value: null };
        });
    });

    test('fires after a member update that waited on storage, with the new roster in place', async () => {
        guildXPTracker.ownGuildID = 'g1';
        guildXPTracker.memberMeta = { 101: { name: 'Old' } };
        let release;
        storageMock.tryGet.mockImplementation(
            () =>
                new Promise((resolve) => {
                    release = () => resolve({ found: false, value: null });
                })
        );
        const seen = [];
        const off = guildXPTracker.onMetaChanged(() => seen.push(guildXPTracker.getMemberMeta('202')?.name ?? null));
        try {
            const pending = guildXPTracker._onMembersUpdated({
                guildCharacterMap: { 202: { guildID: 'g2', guildExperience: 8 } },
                guildSharableCharacterMap: { 202: { name: 'New' } },
            });
            // A tick later the read is still in flight
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(seen.at(-1) ?? null).toBeNull();
            release();
            await pending;
            expect(seen.at(-1)).toBe('New');
        } finally {
            off();
        }
    });

    test('fires on a sign-up change and on a guild update', async () => {
        guildXPTracker.memberMeta = { 101: { name: 'A', signedUpSkillingTrialHrid: '' } };
        const calls = vi.fn();
        const off = guildXPTracker.onMetaChanged(calls);
        try {
            guildXPTracker._onTrialSignupUpdated({
                characterId: 101,
                signedUpSkillingTrialHrid: '/guild_skilling/crafting',
                signupWeekStartAt: 'W',
            });
            expect(calls).toHaveBeenCalledTimes(1);
            await guildXPTracker._onGuildUpdated({
                guild: { name: guildXPTracker.ownGuildName, currentWeekStartAt: 'W2' },
            });
            expect(calls).toHaveBeenCalledTimes(2);
        } finally {
            off();
        }
        guildXPTracker._onTrialSignupUpdated({ characterId: 101, signupWeekStartAt: 'W' });
        expect(calls).toHaveBeenCalledTimes(2);
    });
});

describe('when the roster was sent (E63)', () => {
    const LOGIN_AT = '2026-12-13T09:07:00.000Z';
    const roster = (ids) => ({
        guildCharacterMap: Object.fromEntries(ids.map((id) => [id, { guildID: 'g1', guildExperience: 5 }])),
        guildSharableCharacterMap: Object.fromEntries(ids.map((id) => [id, { name: `M${id}`, actionType: '' }])),
    });

    beforeEach(() => {
        storageMock.store.clear();
        storageMock.unavailable = false;
        guildXPTracker.disable();
        guildXPTracker.ownGuildName = null;
        guildXPTracker.ownGuildID = null;
        guildXPTracker._loadsPending = 0;
        guildXPTracker.ready = null;
    });

    test('is the login snapshot’s own server time, not when it was handled', async () => {
        await guildXPTracker._onCharacterInit({
            guild: { name: 'Milky', experience: 1, createdAt: 0 },
            currentTimestamp: LOGIN_AT,
            ...roster([101, 102, 103]),
        });
        expect(guildXPTracker.getMemberListAt()).toBe(Date.parse(LOGIN_AT));
    });

    test('a one-member delta does not freshen it; a roster refresh does', async () => {
        await guildXPTracker._onCharacterInit({
            guild: { name: 'Milky', experience: 1, createdAt: 0 },
            currentTimestamp: LOGIN_AT,
            ...roster([101, 102, 103]),
        });
        await guildXPTracker._onMembersUpdated({ currentTimestamp: '2026-12-13T10:00:00.000Z', ...roster([102]) });
        expect(guildXPTracker.getMemberListAt()).toBe(Date.parse(LOGIN_AT));

        const refreshAt = '2026-12-13T11:00:00.000Z';
        await guildXPTracker._onMembersUpdated({ currentTimestamp: refreshAt, ...roster([101, 102, 103]) });
        expect(guildXPTracker.getMemberListAt()).toBe(Date.parse(refreshAt));
    });

    test('is gone with the roster when the character leaves its guild', async () => {
        await guildXPTracker._onCharacterInit({
            guild: { name: 'Milky', experience: 1, createdAt: 0 },
            currentTimestamp: LOGIN_AT,
            ...roster([101, 102]),
        });
        await guildXPTracker._onGuildUpdated({ guild: null });
        expect(guildXPTracker.getMemberListAt()).toBeNull();
        expect(guildXPTracker.memberMetaAt).toBeNull();
    });
});

describe('the sync folds of the guild XP records', () => {
    const WEEK_MIN = 7 * 24 * 60;
    const at = (minutes, xp) => ({ t: 1_790_000_000_000 + minutes * MIN, xp });
    const guild = () => mergeForKey('guildHistory', 'guildXP_Chat');
    const members = () => mergeForKey('guildHistory', 'memberXP_1493');
    const board = () => mergeForKey('guildHistory', 'guildLeaderboardXP');

    test('a pull of samples this device aged out of its week changes nothing', () => {
        const local = { Chat: [at(WEEK_MIN + 30, 90), at(WEEK_MIN + 60, 95)] };
        const gist = { Chat: [at(0, 10), at(5, 20), at(WEEK_MIN + 30, 90)] };

        expect(guild().mergeForPull(structuredClone(local), gist)).toEqual(local);
        expect(board().mergeForPull(structuredClone(local), gist)).toEqual(local);
    });

    test('a pull of samples this device thinned changes nothing', () => {
        // 18 was thinned here when 22 arrived, and 22 when 26 did
        const local = { Chat: [at(3, 1), at(12, 3), at(26, 5), at(35, 8)] };
        const gist = { Chat: [at(3, 1), at(12, 3), at(18, 4), at(22, 5)] };

        expect(guild().mergeForPull(structuredClone(local), gist)).toEqual(local);
    });

    test('a member this device dropped as departed is not brought back; one who joined since is', () => {
        const local = { 111: [at(100, 9), at(160, 12)] };
        const departed = { 222: [at(0, 5), at(30, 6)] };
        const joined = { 333: [at(150, 1), at(200, 4)] };

        expect(members().mergeForPull(structuredClone(local), { ...local, ...departed })).toEqual(local);
        expect(members().mergeForPull(structuredClone(local), { ...local, ...joined })).toEqual({
            ...local,
            ...joined,
        });
    });

    test('the upload keeps the union, held to the week', () => {
        const local = { Chat: [at(WEEK_MIN + 30, 90), at(WEEK_MIN + 60, 95)] };
        const gist = { Chat: [at(0, 10), at(70, 20), at(WEEK_MIN + 30, 90)] };

        expect(guild().merge(local, gist, { forUpload: true })).toEqual({
            Chat: [at(70, 20), at(WEEK_MIN + 30, 90), at(WEEK_MIN + 60, 95)],
        });
    });
});

describe('a message waiting on the history load when the tracker is torn down', () => {
    /** A history load that stays pending until the test lets it settle */
    const pendingLoad = () => {
        let release;
        guildXPTracker.ready = new Promise((resolve) => {
            release = resolve;
        });
        guildXPTracker._loadsPending = 1;
        return () => {
            guildXPTracker._loadsPending = 0;
            release();
        };
    };

    beforeEach(() => {
        storageMock.store.clear();
        storageMock.unavailable = false;
        storageMock.set.mockClear();
        settings.guildXPTracker = true;
        guildXPTracker.disable();
        guildXPTracker.ready = null;
    });

    afterEach(() => {
        guildXPTracker._loadsPending = 0;
        guildXPTracker.ready = null;
        guildXPTracker.disable();
    });

    test('a guild_updated does not put the departed character guild into the next one', async () => {
        const settle = pendingLoad();
        const update = guildXPTracker._onGuildUpdated({ guild: { id: 1, name: 'Old Guild', experience: 500 } });
        guildXPTracker.disable();
        settle();
        await update;

        expect(guildXPTracker.ownGuildName).toBeNull();
        expect(guildXPTracker.guildXPHistory).toEqual({});
        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('a guild_characters_updated does not revive the departed guild id or its member history', async () => {
        const settle = pendingLoad();
        const update = guildXPTracker._onMembersUpdated({
            guildCharacterMap: { 101: { guildID: 'g1', guildExperience: 5 } },
            guildSharableCharacterMap: { 101: { name: 'Ada' } },
        });
        guildXPTracker.disable();
        settle();
        await update;

        expect(guildXPTracker.ownGuildID).toBeNull();
        expect(guildXPTracker.memberMeta).toEqual({});
        expect(guildXPTracker.memberXPHistory).toEqual({});
        expect(storageMock.set).not.toHaveBeenCalled();
    });

    test('a message that was not torn down still lands', async () => {
        const settle = pendingLoad();
        const update = guildXPTracker._onGuildUpdated({ guild: { id: 1, name: 'Milky', experience: 500 } });
        settle();
        await update;

        expect(guildXPTracker.ownGuildName).toBe('Milky');
        expect(guildXPTracker.guildXPHistory.Milky).toHaveLength(1);
    });
});

describe('frames from a replaced socket and out-of-order leaderboard frames', () => {
    const oldSocket = { name: 'old' };
    const newSocket = { name: 'new' };
    const board = (rows, leaderboardRevision) => ({
        leaderboardType: 'standard',
        leaderboardCategory: 'guild',
        leaderboardRevision,
        leaderboard: { rows },
    });

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        storageMock.store.clear();
        storageMock.unavailable = false;
        storageMock.set.mockClear();
        guildXPTracker.disable();
        dataManagerMock.characterData = null;
        // The data manager's own rule: permissive until a socket is bound, then only that socket
        dataManagerMock.activeSocket = newSocket;
        dataManagerMock.isFromActiveSocket = (context) =>
            !dataManagerMock.activeSocket || context?.socket === dataManagerMock.activeSocket;
    });

    afterEach(() => {
        vi.useRealTimers();
        delete dataManagerMock.isFromActiveSocket;
        delete dataManagerMock.activeSocket;
    });

    test('a late guild_updated from the old socket records nothing; the active socket does', async () => {
        await guildXPTracker._onGuildUpdated({ guild: { name: 'Old', experience: 5 } }, { socket: oldSocket });
        expect(guildXPTracker.getOwnGuildName()).toBeNull();
        expect(guildXPTracker.guildXPHistory).toEqual({});

        await guildXPTracker._onGuildUpdated({ guild: { name: 'New', experience: 9 } }, { socket: newSocket });
        expect(guildXPTracker.getOwnGuildName()).toBe('New');
        expect(guildXPTracker.guildXPHistory.New.map((s) => s.xp)).toEqual([9]);
    });

    test('a late guild_characters_updated from the old socket changes no roster and no member series', async () => {
        const message = { guildCharacterMap: { 7: { guildID: 'g1', guildExperience: 4 } } };
        await guildXPTracker._onMembersUpdated(message, { socket: oldSocket });
        expect(guildXPTracker.getOwnGuildID()).toBeNull();
        expect(guildXPTracker.memberXPHistory).toEqual({});

        await guildXPTracker._onMembersUpdated(message, { socket: newSocket });
        expect(guildXPTracker.getOwnGuildID()).toBe('g1');
        expect(guildXPTracker.memberXPHistory[7].map((s) => s.xp)).toEqual([4]);
    });

    test('a late sign-up update from the old socket leaves the member as the new one has them', () => {
        guildXPTracker.memberMeta = { 7: { name: 'Ada', signedUpCombatTrialHrid: '' } };
        const update = { characterId: 7, signedUpCombatTrialHrid: '/guild_trials/x' };

        guildXPTracker._onTrialSignupUpdated(update, { socket: oldSocket });
        expect(guildXPTracker.memberMeta[7].signedUpCombatTrialHrid).toBe('');

        guildXPTracker._onTrialSignupUpdated(update, { socket: newSocket });
        expect(guildXPTracker.memberMeta[7].signedUpCombatTrialHrid).toBe('/guild_trials/x');
    });

    test('a late leaderboard frame from the old socket records no reading', async () => {
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 500 }], 4), { socket: oldSocket });
        expect(guildXPTracker.leaderboardXPHistory).toEqual({});
    });

    test('with no socket bound yet, frames are still taken', async () => {
        dataManagerMock.activeSocket = null;
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 500 }], 1), { socket: oldSocket });
        expect(guildXPTracker.leaderboardXPHistory.Rival).toHaveLength(1);
    });

    test('once a socket is bound, a frame with no socket context is dropped like any other stranger', async () => {
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 500 }], 1));
        expect(guildXPTracker.leaderboardXPHistory).toEqual({});
    });

    test('an older leaderboard revision arriving late does not replace the newer figures', async () => {
        const live = { socket: newSocket };
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 1000 }], 5), live);
        vi.setSystemTime(new Date('2026-01-01T02:00:00Z'));
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 3000 }], 7), live);
        // Revision 6 was computed before 7 and is slower to arrive
        vi.setSystemTime(new Date('2026-01-01T02:01:00Z'));
        // (a guild only the older board lists would be sampled as news, whatever its XP)
        await guildXPTracker._onLeaderboardUpdated(
            board(
                [
                    { name: 'Rival', value2: 2000 },
                    { name: 'Ghost', value2: 50 },
                ],
                6
            ),
            live
        );

        expect(guildXPTracker.leaderboardXPHistory.Rival.map((s) => s.xp)).toEqual([1000, 3000]);
        expect(guildXPTracker.leaderboardXPHistory.Ghost).toBeUndefined();
    });

    test('the same revision again, and a different board at a lower revision, are both taken', async () => {
        const live = { socket: newSocket };
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 1000 }], 5), live);
        vi.setSystemTime(new Date('2026-01-01T00:30:00Z'));
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 1100 }], 5), live);
        expect(guildXPTracker.leaderboardXPHistory.Rival.map((s) => s.xp)).toEqual([1000, 1100]);

        // An ironcow board has its own revision counter
        const ironcow = { ...board([{ name: 'Cow', value2: 10 }], 1), guildTypeFilter: 'ironcow' };
        await guildXPTracker._onLeaderboardUpdated(ironcow, live);
        expect(guildXPTracker.leaderboardXPHistory.Cow).toHaveLength(1);
    });

    test('a character switch starts the revisions afresh', async () => {
        const live = { socket: newSocket };
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 1000 }], 9), live);
        guildXPTracker.disable();
        vi.setSystemTime(new Date('2026-01-01T03:00:00Z'));
        await guildXPTracker._onLeaderboardUpdated(board([{ name: 'Rival', value2: 2000 }], 1), live);
        expect(guildXPTracker.leaderboardXPHistory.Rival.map((s) => s.xp)).toEqual([2000]);
    });
});

describe('a rate that has too little behind it', () => {
    const member = { guildID: 'g1', guildExperience: 0 };
    const guildAt = (experience) => ({ id: 'g1', name: 'Milky', level: 5, experience, createdAt: '2026-01-01' });
    const login = (experience) => ({
        currentTimestamp: new Date().toISOString(),
        guild: guildAt(experience),
        guildCharacterMap: { 1: member },
        guildSharableCharacterMap: { 1: { name: 'Ada' } },
    });

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        storageMock.store.clear();
        storageMock.unavailable = false;
        guildXPTracker.disable();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('two readings seconds apart give no time to level', async () => {
        await guildXPTracker._onCharacterInit(login(100));
        vi.setSystemTime(new Date('2026-01-01T00:00:03Z'));
        await guildXPTracker._onGuildUpdated({ guild: guildAt(110) });

        expect(guildXPTracker.getTimeToLevel('Milky')).toBeNull();
        // The tile still has a figure (10 XP in 3 s), and the span it needs to be labeled with
        expect(guildXPTracker.getGuildStats('Milky')).toMatchObject({
            lastHourXPH: 12000,
            hourSpanMs: 3000,
            daySpanMs: 3000,
        });
    });

    test('a quarter hour of readings does, and a burst inside it does not take the rate over', async () => {
        await guildXPTracker._onCharacterInit(login(100));
        vi.setSystemTime(new Date('2026-01-01T00:20:00Z'));
        await guildXPTracker._onGuildUpdated({ guild: guildAt(104) });
        vi.setSystemTime(new Date('2026-01-01T00:20:03Z'));
        await guildXPTracker._onGuildUpdated({ guild: guildAt(106) });

        // 6 XP in 1203 s, and 132 is the next threshold above 106
        expect(guildXPTracker.getTimeToLevel('Milky')).toBeCloseTo((26 / 6) * 1203 * 1000, 0);
    });

    test('a single reading states that no rate was measured', () => {
        expect(calcStats([{ t: Date.now(), xp: 5 }])).toMatchObject({ lastSpanMs: 0, daySpanMs: 0 });
    });
});
