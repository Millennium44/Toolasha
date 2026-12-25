import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ setting: true, saved: {}, handlers: {} }));

vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => {
            game.handlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.handlers[event] === handler) delete game.handlers[event];
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, storeName, defaultValue) => game.saved[key] ?? defaultValue,
        tryGet: async (key) => {
            if (game.unavailable) return null;
            return key in game.saved
                ? { found: true, value: structuredClone(game.saved[key]) }
                : { found: false, value: null };
        },
        set: async (key, value) => {
            if (game.hangKey && game.hangKey === key) await game.release;
            if (game.unavailable || (game.failKey && game.failKey === key)) return false;
            game.saved[key] = structuredClone(value);
            return true;
        },
    },
}));
// Reached only through the persisted-record helper's per-character key
// support, which this unscoped record never uses
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 'char1' } }));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => null,
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => game.setting },
}));

const { leaderboardXPTracker } = await import('./leaderboard-xp-tracker.js');
const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');

describe('leaderboard XP tracker', () => {
    beforeEach(async () => {
        game.setting = true;
        game.saved = {};
        game.unavailable = false;
        game.failKey = null;
        game.hangKey = null;
        game.handlers = {};
        leaderboardXPTracker.disable();
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        await leaderboardXPTracker.initialize();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('the guild Level board is recorded like any other, and the rank goes to its own per-view series', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'guild',
            guildTypeFilter: 'all',
            leaderboard: { rows: [{ name: 'Someone', value2: 1000, rank: 4 }] },
        });

        expect(leaderboardXPTracker.playerXPHistory['guild_Someone']).toEqual([{ t: expect.any(Number), xp: 1000 }]);
        expect(leaderboardXPTracker.playerXPHistory['rank|guild|all_Someone']).toEqual([
            { t: expect.any(Number), r: 4 },
        ]);
    });

    test('a board that reset (weekly) starts its series over instead of freezing at the old high', () => {
        leaderboardXPTracker.playerXPHistory['guild_weekly_points_G'] = [
            { t: 1000, xp: 500 },
            { t: 2000, xp: 900 },
        ];
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'guild_weekly_points',
            leaderboard: { rows: [{ name: 'G', value2: 30, rank: 1 }] },
        });

        const series = leaderboardXPTracker.playerXPHistory['guild_weekly_points_G'];
        expect(series).toHaveLength(1);
        expect(series[0].xp).toBe(30);
    });

    test('an unchanged value inside one board refresh is not a reading; after a refresh it is a real zero', () => {
        const read = () =>
            game.handlers.leaderboard_updated({
                leaderboardCategory: 'foraging',
                leaderboard: { rows: [{ name: 'Idle', value2: 500, rank: 7 }] },
            });

        read();
        vi.setSystemTime(new Date('2026-01-01T00:05:00Z'));
        read();
        // Five minutes on, same value: the board has not moved yet
        expect(leaderboardXPTracker.playerXPHistory['foraging_Idle']).toHaveLength(1);

        vi.setSystemTime(new Date('2026-01-01T00:25:00Z'));
        read();
        // A refresh later, still the same: a genuine zero, and a rate of 0
        expect(leaderboardXPTracker.playerXPHistory['foraging_Idle']).toHaveLength(2);
        const stats = leaderboardXPTracker.getPlayerStats('Idle', 'foraging');
        expect(stats.samples).toBe(2);
        expect(stats.lastXPH).toBe(0);
        expect(stats.dayReadings).toBe(2);
    });

    test('an idle run keeps its first and last reading, so the span of the zero is known', () => {
        const read = () =>
            game.handlers.leaderboard_updated({
                leaderboardCategory: 'foraging',
                leaderboard: { rows: [{ name: 'Idle', value2: 500, rank: 7 }] },
            });
        for (let i = 0; i < 5; i++) {
            vi.setSystemTime(new Date(Date.parse('2026-01-01T00:00:00Z') + i * 21 * 60 * 1000));
            read();
        }
        const series = leaderboardXPTracker.playerXPHistory['foraging_Idle'];
        expect(series).toHaveLength(2);
        expect(series[1].t - series[0].t).toBe(4 * 21 * 60 * 1000);
    });

    test('a player idle across the whole day window still reads a known zero for the day', () => {
        const day = 24 * 60 * 60 * 1000;
        const now = Date.now();
        leaderboardXPTracker.playerXPHistory['foraging_Idle'] = [
            { t: now - 3 * day, xp: 500 },
            { t: now - 60 * 1000, xp: 500 },
        ];
        const stats = leaderboardXPTracker.getPlayerStats('Idle', 'foraging');
        expect(stats.dayReadings).toBe(2);
        expect(stats.lastDayXPH).toBe(0);
        expect(stats.weekReadings).toBe(2);
    });

    test('ranks are kept per view: the Ironcow view of a guild board does not overwrite the All view', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'guild_points',
            guildTypeFilter: 'all',
            leaderboard: { rows: [{ name: 'JU', value1: 333771, rank: 11 }] },
        });
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'guild_points',
            guildTypeFilter: 'ironcow',
            leaderboard: { rows: [{ name: 'JU', value1: 333771, rank: 1 }] },
        });

        expect(leaderboardXPTracker.playerXPHistory['rank|guild_points|all_JU']).toEqual([
            { t: expect.any(Number), r: 11 },
        ]);
        expect(leaderboardXPTracker.playerXPHistory['rank|guild_points|ironcow_JU']).toEqual([
            { t: expect.any(Number), r: 1 },
        ]);
        // No "moved up ten" from comparing the two views
        expect(leaderboardXPTracker.getPreviousRank('JU', 'guild_points')).toBeNull();
        expect(leaderboardXPTracker.getPreviousRank('JU', 'guild_points', 'all')).toBeNull();
        // The value series is one, whichever view read it
        expect(leaderboardXPTracker.playerXPHistory['guild_points_JU']).toHaveLength(1);
    });

    test('getPreviousRank reads the view’s reading before the latest, and is null without two', () => {
        leaderboardXPTracker.playerXPHistory['rank|foraging|all_Q'] = [
            { t: 1000, r: 9 },
            { t: 5000, r: 6 },
        ];
        leaderboardXPTracker.playerXPHistory['foraging_Q'] = [
            { t: 1000, xp: 1 },
            { t: 5000, xp: 2 },
        ];
        expect(leaderboardXPTracker.getPreviousRank('Q', 'foraging', 'all')).toEqual({ rank: 9, at: 1000 });
        leaderboardXPTracker.playerXPHistory['rank|foraging|all_R'] = [{ t: 1000, r: 9 }];
        expect(leaderboardXPTracker.getPreviousRank('R', 'foraging', 'all')).toBeNull();
        expect(leaderboardXPTracker.getLatestValue('Q', 'foraging')).toBe(2);
    });

    test('a weekly board gives no previous rank from before its series restarted', () => {
        leaderboardXPTracker.playerXPHistory['rank|guild_weekly_xp|all_W'] = [
            { t: 1000, r: 9 },
            { t: 9000, r: 4 },
        ];
        // The weekly count dropped at t=5000 and the series started over there
        leaderboardXPTracker.playerXPHistory['guild_weekly_xp_W'] = [
            { t: 5000, xp: 10 },
            { t: 9000, xp: 20 },
        ];
        expect(leaderboardXPTracker.getPreviousRank('W', 'guild_weekly_xp', 'all')).toBeNull();

        // A previous reading inside this week's series still counts
        leaderboardXPTracker.playerXPHistory['rank|guild_weekly_xp|all_V'] = [
            { t: 6000, r: 9 },
            { t: 9000, r: 4 },
        ];
        leaderboardXPTracker.playerXPHistory['guild_weekly_xp_V'] = [
            { t: 5000, xp: 10 },
            { t: 9000, xp: 20 },
        ];
        expect(leaderboardXPTracker.getPreviousRank('V', 'guild_weekly_xp', 'all')).toEqual({ rank: 9, at: 6000 });
    });

    test('a single reading is not enough for a rate', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'Millennium44', value2: 5000 }] },
        });

        expect(leaderboardXPTracker.getPlayerStats('Millennium44', 'foraging').lastXPH).toBe(0);
    });

    test('opened either side of a refresh, the XP is spread over the refresh and not the minute between', () => {
        const read = (time, xp) => {
            vi.setSystemTime(new Date(`2026-01-01T${time}:00Z`));
            game.handlers.leaderboard_updated({
                leaderboardCategory: 'foraging',
                leaderboard: { rows: [{ name: 'Millennium44', value2: xp }] },
            });
            return leaderboardXPTracker.getPlayerStats('Millennium44', 'foraging');
        };
        // 60,000 an hour; the board moves at :20 and :40
        read('00:19', 100_000);
        expect(read('00:21', 120_000)).toMatchObject({ lastXPH: 60_000, lastHourXPH: 60_000, lastDayXPH: 60_000 });
        // The note beside the rate names the span it was taken over
        expect(leaderboardXPTracker.getPlayerStats('Millennium44', 'foraging')).toMatchObject({
            lastSpanMs: 20 * 60_000,
            daySpanMs: 20 * 60_000,
        });
        expect(read('00:41', 140_000).lastXPH).toBe(60_000);
    });

    test('two readings an hour apart give an exact XP/hr', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'Millennium44', value2: 1000 }] },
        });

        vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'Millennium44', value2: 3000 }] },
        });

        const stats = leaderboardXPTracker.getPlayerStats('Millennium44', 'foraging');
        expect(stats.lastXPH).toBe(2000);
        expect(stats.lastHourXPH).toBe(2000);
    });

    test('a repeated identical XP reading does not extend the window or reset the rate', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'Millennium44', value2: 1000 }] },
        });
        vi.setSystemTime(new Date('2026-01-01T00:30:00Z'));
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'Millennium44', value2: 3000 }] },
        });
        // A navigation that reports the same XP again, moments later
        vi.setSystemTime(new Date('2026-01-01T00:31:00Z'));
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'Millennium44', value2: 3000 }] },
        });

        // Rate is still computed from the two genuine readings (30 minutes, +2000xp = 4000/hr)
        expect(leaderboardXPTracker.getPlayerStats('Millennium44', 'foraging').lastXPH).toBe(4000);
    });

    test('players and categories are tracked independently', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: {
                rows: [
                    { name: 'A', value2: 1000 },
                    { name: 'B', value2: 500 },
                ],
            },
        });
        vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: {
                rows: [
                    { name: 'A', value2: 2000 },
                    { name: 'B', value2: 4500 },
                ],
            },
        });

        expect(leaderboardXPTracker.getPlayerStats('A', 'foraging').lastXPH).toBe(1000);
        expect(leaderboardXPTracker.getPlayerStats('B', 'foraging').lastXPH).toBe(4000);
    });

    test('a row missing a name or value is skipped, not recorded as zero', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: null, value2: 1000 }, { name: 'A' }] },
        });

        expect(leaderboardXPTracker.getPlayerStats('A', 'foraging')).toMatchObject({
            lastXPH: 0,
            lastHourXPH: 0,
            lastDayXPH: 0,
            samples: 0,
        });
    });

    test('an empty rows array does not throw and records nothing', () => {
        expect(() =>
            game.handlers.leaderboard_updated({ leaderboardCategory: 'foraging', leaderboard: { rows: [] } })
        ).not.toThrow();
    });

    test('remembers the most recently seen category', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'enhancing',
            leaderboard: { rows: [{ name: 'A', value2: 1 }] },
        });

        expect(leaderboardXPTracker.getLastLeaderboardCategory()).toBe('enhancing');
    });

    test('the last-hour rate only spans readings within the last hour', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'A', value2: 0 }] },
        });
        // Old reading, outside the 1h window by the time of the last one
        vi.setSystemTime(new Date('2026-01-01T00:30:00Z'));
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'A', value2: 3000 }] },
        });
        vi.setSystemTime(new Date('2026-01-01T02:00:00Z'));
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'A', value2: 4000 }] },
        });

        const stats = leaderboardXPTracker.getPlayerStats('A', 'foraging');
        // lastXPH is just the final two readings: +1000 xp over 1.5h = 666.67/hr
        expect(stats.lastXPH).toBeCloseTo(666.67, 1);
        // lastHourXPH excludes the reading from 2 hours before the last one
        expect(stats.lastHourXPH).toBe(0);
    });

    test('changed history is persisted; an unchanged batch is not', async () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'A', value2: 1000 }] },
        });
        await leaderboardXPTracker.history.flushed();
        expect(game.saved.playerXP).toBeDefined();

        game.saved.playerXP = undefined;
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'A', value2: 1000 }] },
        });
        await leaderboardXPTracker.history.flushed();
        expect(game.saved.playerXP).toBeUndefined();
    });

    describe('the stored history survives', () => {
        const reading = (name, xp) =>
            game.handlers.leaderboard_updated({
                leaderboardCategory: 'foraging',
                leaderboard: { rows: [{ name, value2: xp }] },
            });
        const storedXP = (name) => (game.saved.playerXP?.[`foraging_${name}`] || []).map((s) => s.xp);

        test('a load that cannot read storage keeps memory instead of blanking it', async () => {
            reading('A', 1000);
            await leaderboardXPTracker.history.flushed();
            expect(storedXP('A')).toEqual([1000]);

            // A re-initialise with the database gone: the handler is re-registered
            // but the samples already held stay
            leaderboardXPTracker.initialized = false;
            game.unavailable = true;
            await leaderboardXPTracker.initialize();
            expect(leaderboardXPTracker.playerXPHistory.foraging_A.map((s) => s.xp)).toEqual([1000]);
        });

        test('a sync pull brings the other device readings in, keeping the ones held', async () => {
            reading('A', 1000);
            await leaderboardXPTracker.history.flushed();
            vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
            reading('A', 2000);
            game.saved.playerXP = {
                foraging_A: [{ t: Date.parse('2025-12-31T23:00:00Z'), xp: 500 }, ...game.saved.playerXP.foraging_A],
                foraging_B: [{ t: 5, xp: 70 }],
            };

            announceSyncPullApplied({ leaderboardHistory: ['playerXP'] });
            await vi.waitFor(() => expect(leaderboardXPTracker.playerXPHistory.foraging_B).toBeDefined());

            expect(leaderboardXPTracker.playerXPHistory.foraging_A.map((s) => s.xp)).toEqual([500, 1000, 2000]);
        });

        test('the display is told when a pull changed the history, and not when it did not', async () => {
            reading('A', 1000);
            await leaderboardXPTracker.history.flushed();
            const heard = vi.fn();
            const off = leaderboardXPTracker.onPulledHistory(heard);

            announceSyncPullApplied({ leaderboardHistory: ['playerXP'] });
            await vi.advanceTimersByTimeAsync(0);
            expect(heard).not.toHaveBeenCalled();

            game.saved.playerXP = { ...game.saved.playerXP, foraging_B: [{ t: 5, xp: 70 }] };
            announceSyncPullApplied({ leaderboardHistory: ['playerXP'] });
            await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
            off();
        });

        test('the display is told when a pull swaps a sample without changing the counts or the newest time', async () => {
            leaderboardXPTracker.playerXPHistory.foraging_A = [
                { t: 1, xp: 100 },
                { t: 3, xp: 200 },
            ];
            const heard = vi.fn();
            const off = leaderboardXPTracker.onPulledHistory(heard);
            game.saved.playerXP = { foraging_A: [{ t: 2, xp: 50 }] };

            announceSyncPullApplied({ leaderboardHistory: ['playerXP'] });
            await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
            off();
        });

        test('a pull of some other key changes nothing', async () => {
            game.saved.playerXP = { foraging_B: [{ t: 5, xp: 70 }] };
            announceSyncPullApplied({ leaderboardHistory: ['rankBoards'] });
            await vi.advanceTimersByTimeAsync(0);
            expect(leaderboardXPTracker.playerXPHistory.foraging_B).toBeUndefined();
        });

        test('a save while storage is unreadable is skipped, and lands once it is back', async () => {
            reading('A', 1000);
            await leaderboardXPTracker.history.flushed();

            game.unavailable = true;
            vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
            reading('A', 2000);
            await leaderboardXPTracker.history.flushed();
            expect(storedXP('A')).toEqual([1000]);

            game.unavailable = false;
            vi.setSystemTime(new Date('2026-01-01T02:00:00Z'));
            reading('A', 3000);
            await leaderboardXPTracker.history.flushed();
            expect(storedXP('A')).toEqual([1000, 2000, 3000]);
        });

        test('a save folds in what another tab stored meanwhile', async () => {
            reading('A', 1000);
            await leaderboardXPTracker.history.flushed();

            game.saved.playerXP = {
                foraging_A: [{ t: Date.now(), xp: 1000 }],
                foraging_B: [{ t: Date.now(), xp: 50 }],
            };
            vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
            reading('A', 2000);
            await leaderboardXPTracker.history.flushed();

            expect(storedXP('A')).toEqual([1000, 2000]);
            expect(storedXP('B')).toEqual([50]);
        });
    });

    test('disabled by setting, initialize does not subscribe', async () => {
        leaderboardXPTracker.disable();
        game.setting = false;

        await leaderboardXPTracker.initialize();

        expect(game.handlers.leaderboard_updated).toBeUndefined();
    });

    test('disable clears history and the last category', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: { rows: [{ name: 'A', value2: 1000 }] },
        });

        leaderboardXPTracker.disable();

        expect(leaderboardXPTracker.getLastLeaderboardCategory()).toBeNull();
        expect(leaderboardXPTracker.getPlayerStats('A', 'foraging').lastXPH).toBe(0);
    });

    test('disable forgets the view of the last board, so a re-enable reads ranks under the default view', async () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            gameModeFilter: 'ironcow',
            leaderboard: { rows: [{ name: 'A', value2: 1000, rank: 3 }] },
        });
        leaderboardXPTracker.disable();
        await leaderboardXPTracker.initialize();
        const now = Date.now();
        leaderboardXPTracker.playerXPHistory['rank|foraging|all_A'] = [
            { t: now - 60000, r: 5 },
            { t: now, r: 4 },
        ];

        expect(leaderboardXPTracker.getPreviousRank('A', 'foraging')).toEqual({ rank: 5, at: now - 60000 });
    });

    test('stats carry the span of the readings they were taken over, and the reading count', () => {
        const now = Date.now();
        leaderboardXPTracker.playerXPHistory['foraging_B'] = [
            { t: now - 3 * 60 * 60 * 1000, xp: 1000 },
            { t: now - 60 * 60 * 1000, xp: 3000 },
        ];
        const stats = leaderboardXPTracker.getPlayerStats('B', 'foraging');

        expect(stats.samples).toBe(2);
        expect(stats.lastSpanMs).toBe(2 * 60 * 60 * 1000);
        expect(stats.lastSeenAt).toBe(now - 60 * 60 * 1000);
        expect(stats.dayReadings).toBe(2);
        expect(stats.daySpanMs).toBe(2 * 60 * 60 * 1000);
        // 2000 XP over two hours
        expect(stats.lastXPH).toBe(1000);
    });

    test('a board older than the revision already seen for the same view is not recorded', () => {
        const read = (xp, leaderboardRevision) =>
            game.handlers.leaderboard_updated({
                leaderboardCategory: 'foraging',
                leaderboardRevision,
                leaderboard: { rows: [{ name: 'Late', value2: xp, rank: 3 }] },
            });

        read(900, 10);
        read(100, 9);
        expect(leaderboardXPTracker.playerXPHistory['foraging_Late'].map((r) => r.xp)).toEqual([900]);

        // An equal revision is the same board again, and is read
        read(950, 10);
        expect(leaderboardXPTracker.playerXPHistory['foraging_Late'].map((r) => r.xp)).toEqual([900, 950]);
    });

    test('a single reading reports itself as one, with when it was taken', () => {
        const now = Date.now();
        leaderboardXPTracker.playerXPHistory['foraging_C'] = [{ t: now - 5 * 60 * 1000, xp: 10 }];
        const stats = leaderboardXPTracker.getPlayerStats('C', 'foraging');

        expect(stats.samples).toBe(1);
        expect(stats.lastSeenAt).toBe(now - 5 * 60 * 1000);
        expect(stats.lastXPH).toBe(0);
    });

    test('the personal row is recorded too, though it is not among the page rows', () => {
        leaderboardXPTracker._onLeaderboardUpdated({
            leaderboardCategory: 'milking',
            leaderboard: { rows: [{ name: 'Top', value2: 100 }] },
            personalRow: { name: 'Me', value2: 42, rank: 577 },
        });

        expect(leaderboardXPTracker.playerXPHistory['milking_Me']).toHaveLength(1);
        expect(leaderboardXPTracker.playerXPHistory['milking_Me'][0].xp).toBe(42);
        expect(leaderboardXPTracker.playerXPHistory['milking_Top']).toHaveLength(1);
    });

    test('a one-column board (Guild Points) is read from value1, not the absent value2', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'guild_points',
            leaderboard: {
                columnNames: ['leaderboardPanel.guildPoints'],
                rows: [{ name: 'G', value1: 286216, rank: 12 }],
            },
        });

        expect(leaderboardXPTracker.playerXPHistory['guild_points_G'][0].xp).toBe(286216);
    });

    test('a two-column board still reads the experience in value2', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'foraging',
            leaderboard: {
                columnNames: ['leaderboardPanel.level', 'leaderboardPanel.experience'],
                rows: [{ name: 'P', value1: 150, value2: 1415884350, rank: 1 }],
            },
        });

        expect(leaderboardXPTracker.playerXPHistory['foraging_P'][0].xp).toBe(1415884350);
    });

    test('Total Level records the level; the guild Level board stays on experience', () => {
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'total_level',
            leaderboard: {
                columnNames: ['leaderboardPanel.level', 'leaderboardPanel.experience'],
                rows: [{ name: 'P', value1: 2762, value2: 369997765766, rank: 1 }],
            },
        });
        game.handlers.leaderboard_updated({
            leaderboardCategory: 'guild',
            leaderboard: {
                columnNames: ['leaderboardPanel.level', 'leaderboardPanel.experience'],
                rows: [{ name: 'G', value1: 195, value2: 66911513074, rank: 1 }],
            },
        });

        expect(leaderboardXPTracker.playerXPHistory['total_level_P'][0].xp).toBe(2762);
        expect(leaderboardXPTracker.playerXPHistory['guild_G'][0].xp).toBe(66911513074);
    });

    test('stats carry the week window too', () => {
        const now = Date.now();
        const day = 24 * 60 * 60 * 1000;
        leaderboardXPTracker.playerXPHistory['total_level_W'] = [
            { t: now - 3 * day, xp: 2700 },
            { t: now - 2 * day, xp: 2701 },
            { t: now - 60 * 60 * 1000, xp: 2703 },
        ];
        const stats = leaderboardXPTracker.getPlayerStats('W', 'total_level');

        expect(stats.weekReadings).toBe(3);
        expect(stats.weekSpanMs).toBe(3 * day - 60 * 60 * 1000);
        // 3 levels over (72 − 1) hours
        expect(stats.lastWeekXPH).toBeCloseTo(3 / 71, 6);
    });

    test('a Steam board (its own leaderboardType) keeps its rank series apart from the global one', () => {
        game.handlers.leaderboard_updated({
            leaderboardType: 'standard',
            leaderboardCategory: 'total_level',
            guildTypeFilter: 'all',
            gameModeFilter: 'all',
            trialFilter: 'all',
            leaderboard: { rows: [{ name: 'M', value1: 1842, value2: 1, rank: 2833 }] },
        });
        game.handlers.leaderboard_updated({
            leaderboardType: 'steam_standard',
            leaderboardCategory: 'total_level',
            guildTypeFilter: 'all',
            gameModeFilter: 'all',
            trialFilter: 'all',
            leaderboard: { rows: [{ name: 'M', value1: 1842, value2: 1, rank: 1255 }] },
        });

        expect(leaderboardXPTracker.playerXPHistory['rank|total_level|standard_M']).toEqual([
            { t: expect.any(Number), r: 2833 },
        ]);
        expect(leaderboardXPTracker.playerXPHistory['rank|total_level|steam_standard_M']).toEqual([
            { t: expect.any(Number), r: 1255 },
        ]);
        // No "▲1578" from reading the Steam board after the all-players one
        expect(leaderboardXPTracker.getPreviousRank('M', 'total_level')).toBeNull();
    });

    test('a Steam board keeps its value series apart from the global board of the same category', () => {
        const read = (leaderboardType, xp) =>
            game.handlers.leaderboard_updated({
                leaderboardType,
                leaderboardCategory: 'foraging',
                guildTypeFilter: 'all',
                gameModeFilter: 'all',
                trialFilter: 'all',
                leaderboard: { columnNames: ['Level', 'XP'], rows: [{ name: 'M', value1: 90, value2: xp, rank: 1 }] },
            });
        read('standard', 5000);
        read('steam_standard', 100);
        vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
        read('standard', 6000);

        // The global board keeps the bare key it always had, with only its own readings
        expect(leaderboardXPTracker.playerXPHistory['foraging_M'].map((r) => r.xp)).toEqual([5000, 6000]);
        expect(leaderboardXPTracker.playerXPHistory['foraging|steam_standard_M'].map((r) => r.xp)).toEqual([100]);

        // Readers follow the board the last message showed
        expect(leaderboardXPTracker.getLatestValue('M', 'foraging')).toBe(6000);
        read('steam_standard', 100);
        expect(leaderboardXPTracker.getLatestValue('M', 'foraging')).toBe(100);
    });

    test('getBoardRecordTimes reads the latest rank reading per category for one board type only', () => {
        const steam = (category, rank) =>
            game.handlers.leaderboard_updated({
                leaderboardType: 'steam_standard',
                leaderboardCategory: category,
                guildTypeFilter: 'all',
                gameModeFilter: 'all',
                trialFilter: 'all',
                leaderboard: { rows: [{ name: 'M', value1: 10, value2: 1, rank }] },
            });
        steam('milking', 5);
        vi.setSystemTime(new Date('2026-01-01T03:00:00Z'));
        steam('milking', 6);
        steam('foraging', 7);
        game.handlers.leaderboard_updated({
            leaderboardType: 'standard',
            leaderboardCategory: 'cooking',
            guildTypeFilter: 'all',
            gameModeFilter: 'all',
            trialFilter: 'all',
            leaderboard: { rows: [{ name: 'M', value1: 10, value2: 1, rank: 9 }] },
        });

        const later = Date.parse('2026-01-01T03:00:00Z');
        expect(leaderboardXPTracker.getBoardRecordTimes('steam_standard')).toEqual({
            milking: later,
            foraging: later,
        });
        expect(leaderboardXPTracker.getBoardRecordTimes('steam_ironcow')).toEqual({});
        expect(leaderboardXPTracker.getBoardRecordTimes('standard')).toEqual({ cooking: later });
    });

    test('getBoardRecordTimes is not fooled by a player name carrying "|", "_" or a board type', () => {
        // The key is rank|<category>|<filters>_<name>: the category ends at the FIRST '|' and the filter part is
        // matched only at its start or after a '/', so nothing in the trailing name can move a reading
        leaderboardXPTracker.playerXPHistory['rank|milking|standard_a|b_steam_standard_c'] = [{ t: 11, r: 1 }];
        leaderboardXPTracker.playerXPHistory['rank|foraging|all_steam_standard_x'] = [{ t: 22, r: 1 }];
        leaderboardXPTracker.playerXPHistory['rank|cooking|steam_standard_p|q_r'] = [{ t: 33, r: 1 }];
        expect(leaderboardXPTracker.getBoardRecordTimes('steam_standard')).toEqual({ cooking: 33 });
        expect(leaderboardXPTracker.getBoardRecordTimes('standard')).toEqual({ milking: 11 });
    });

    test('getBoardRecordTimes is empty while the tracker is off', () => {
        leaderboardXPTracker.playerXPHistory['rank|milking|steam_standard_M'] = [{ t: 5, r: 1 }];
        leaderboardXPTracker.disable();
        expect(leaderboardXPTracker.getBoardRecordTimes('steam_standard')).toEqual({});
    });

    test('a board opened again after more than a week keeps its previous reading and has a rate', () => {
        const day = 24 * 60 * 60 * 1000;
        const read = (value) =>
            game.handlers.leaderboard_updated({
                leaderboardCategory: 'foraging',
                leaderboard: { rows: [{ name: 'Rare', value2: value, rank: 3 }] },
            });
        read(1000);
        vi.setSystemTime(new Date(Date.parse('2026-01-01T00:00:00Z') + day));
        read(2000);
        vi.setSystemTime(new Date(Date.parse('2026-01-01T00:00:00Z') + 11 * day));
        read(26_000);

        // Every earlier reading is past the week; the latest of them stays
        const stats = leaderboardXPTracker.getPlayerStats('Rare', 'foraging');
        expect(stats.samples).toBe(2);
        expect(stats.lastXPH).toBeCloseTo(24_000 / (10 * 24), 6);
        expect(stats.lastSpanMs).toBe(10 * day);
    });

    test('each trial of the weekly trial board keeps its own series', () => {
        const read = (trialFilter, value) =>
            game.handlers.leaderboard_updated({
                leaderboardCategory: 'guild_weekly_trial',
                trialFilter,
                leaderboard: { rows: [{ name: 'G', value1: value, rank: 1 }] },
            });
        read('/guild_trials/a', 500);
        read('/guild_trials/b', 30);
        vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
        read('/guild_trials/a', 900);

        // Trial b's smaller count used to read as a board reset and wipe trial a's series
        const a = leaderboardXPTracker.getPlayerStats('G', 'guild_weekly_trial');
        expect(a.samples).toBe(2);
        expect(a.lastXPH).toBeCloseTo(400, 6);
        expect(leaderboardXPTracker.getLatestValue('G', 'guild_weekly_trial')).toBe(900);

        read('/guild_trials/b', 60);
        const b = leaderboardXPTracker.getPlayerStats('G', 'guild_weekly_trial');
        expect(b.samples).toBe(2);
        expect(b.lastXPH).toBeCloseTo(30, 6);
    });
});

describe('the legacy-shape purge at load', () => {
    const zeroSeries = [
        { t: 1000, xp: 0 },
        { t: 2000, xp: 0 },
    ];

    // The outer beforeEach has already loaded once and spent the flag
    beforeEach(() => {
        game.saved = {};
    });

    const settle = async () => {
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };

    const reload = async () => {
        leaderboardXPTracker.disable();
        game.handlers = {};
        await leaderboardXPTracker.initialize();
        // The purge's writes are detached from initialize
        await settle();
    };

    test('initialize does not wait on the purge writes, and the flag stays unspent while they are pending', async () => {
        game.saved.playerXP = { guild_weekly_points_Old: zeroSeries };
        game.hangKey = 'playerXP';
        // Held, then released below: a write that never settled would block the
        // record's save chain for every later test
        let release;
        game.release = new Promise((resolve) => {
            release = resolve;
        });
        leaderboardXPTracker.disable();
        game.handlers = {};
        await leaderboardXPTracker.initialize();
        await settle();

        expect(leaderboardXPTracker.initialized).toBe(true);
        expect(game.handlers.leaderboard_updated).toBeDefined();
        expect(game.saved.playerXPLegacyPurged).toBeUndefined();
        game.hangKey = null;
        release();
        await settle();
    });

    test('cleans the legacy junk the first time and never again', async () => {
        game.saved.playerXP = { guild_weekly_points_Old: zeroSeries, guild_weekly_points_Real: [{ t: 1, xp: 50 }] };
        await reload();

        expect(leaderboardXPTracker.playerXPHistory['guild_weekly_points_Old']).toBeUndefined();
        expect(leaderboardXPTracker.playerXPHistory['guild_weekly_points_Real']).toBeDefined();
        expect(game.saved.playerXPLegacyPurged).toBe(true);
    });

    test('an all-zero series recorded since survives the next load', async () => {
        await reload();
        expect(game.saved.playerXPLegacyPurged).toBe(true);

        // A guild's row at the start of a weekly board is legitimately all zeros
        game.saved.playerXP = { guild_weekly_points_Fresh: zeroSeries };
        await reload();

        expect(leaderboardXPTracker.playerXPHistory['guild_weekly_points_Fresh']).toEqual(zeroSeries);
    });

    test('a failed overwrite of the cleaned record leaves the flag unspent, so the next load purges again', async () => {
        game.saved.playerXP = { guild_weekly_points_Old: zeroSeries };
        game.failKey = 'playerXP';
        await reload();
        expect(game.saved.playerXPLegacyPurged).toBeUndefined();

        game.failKey = null;
        await reload();
        expect(game.saved.playerXP.guild_weekly_points_Old).toBeUndefined();
        expect(game.saved.playerXPLegacyPurged).toBe(true);
    });

    test('an unreadable record neither purges nor spends the flag', async () => {
        game.saved.playerXP = { guild_weekly_points_Old: zeroSeries };
        game.unavailable = true;
        await reload();
        expect(game.saved.playerXPLegacyPurged).toBeUndefined();

        game.unavailable = false;
        await reload();
        expect(leaderboardXPTracker.playerXPHistory['guild_weekly_points_Old']).toBeUndefined();
        expect(game.saved.playerXPLegacyPurged).toBe(true);
    });
});
