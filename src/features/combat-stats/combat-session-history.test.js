/**
 * Session history.
 *
 * A run is archived when a *different* one starts, because that is the first
 * moment it is knowable to be over — nothing on the wire announces an ending.
 * The consequences of that choice are what these test: a session seen twice must
 * not appear twice, and a combined view must merge on the item rather than on
 * the game's per-session slot key.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        stores,
        storeFor,
        unavailable: false,
        reset() {
            stores.clear();
            storageMock.unavailable = false;
        },
        get: async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        },
        tryGet: async (key, store = 'settings') => {
            if (storageMock.unavailable) return null;
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null
                ? { found: true, value: structuredClone(map.get(key)) }
                : { found: false, value: null };
        },
        set: async (key, value, store = 'settings') => {
            if (storageMock.unavailable) return false;
            storeFor(store).set(key, structuredClone(value));
            return true;
        },
        delete: async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        },
        getAllKeys: async (store = 'settings') => Array.from(storeFor(store).keys()),
        // The write feed `sessionsRevision` listens to; the module subscribes once, so it outlives reset()
        listeners: new Set(),
        crossTabVisible: true,
        onWrite(listener) {
            storageMock.listeners.add(listener);
            return () => storageMock.listeners.delete(listener);
        },
        crossTabWritesVisible: () => storageMock.crossTabVisible,
        emit(write) {
            for (const listener of storageMock.listeners) listener(write);
        },
    };
});
const game = vi.hoisted(() => ({ characterId: 'char1' }));

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => game.characterId, getCurrentCharacterGameMode: () => 'standard' },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const {
    sessionKey,
    withSession,
    mergeSessionRecords,
    mergeSessions,
    combineSessions,
    describeSession,
    MAX_SESSIONS,
    loadSessions,
    archiveSession,
    clearSessions,
    mergeSessionHistory,
    sessionsRevision,
    loadSessionsWithStatus,
} = await import('./combat-session-history.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { entriesOf } = await import('../../utils/cleared-record.js');
const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
const { resetOwnClear } = await import('../../utils/cleared-record.js');

const session = (start, names = ['Millennium44'], loot = {}, experience = {}) => ({
    combatStartTime: start,
    durationSeconds: 600,
    players: names.map((name) => ({ name, loot, experience })),
});

describe('naming a session', () => {
    test('the roster and the start time together', () => {
        expect(sessionKey(session('2026-08-03T01:00:00Z'))).toBe(sessionKey(session('2026-08-03T01:00:00Z')));
        expect(sessionKey(session('2026-08-03T01:00:00Z'))).not.toBe(sessionKey(session('2026-08-03T02:00:00Z')));
    });

    test('the same zone with somebody gone is a different session', () => {
        const party = sessionKey(session('2026-08-03T01:00:00Z', ['A', 'B']));
        const alone = sessionKey(session('2026-08-03T01:00:00Z', ['A']));

        expect(alone).not.toBe(party);
    });

    test('a snapshot that cannot say is not named', () => {
        expect(sessionKey({ players: [] })).toBeNull();
        expect(sessionKey({ players: [{ name: 'A' }] })).toBeNull();
        expect(sessionKey(null)).toBeNull();
    });
});

describe('adding a run to the list', () => {
    test('newest first', () => {
        let history = withSession([], session('2026-08-03T01:00:00Z'));
        history = withSession(history, session('2026-08-03T02:00:00Z'));

        expect(history[0].combatStartTime).toBe('2026-08-03T02:00:00Z');
        expect(history).toHaveLength(2);
    });

    test('the same session twice replaces rather than repeats', () => {
        // The later snapshot is the more complete one — loot totals only grow —
        // so it wins, and the run appears once
        const first = session('2026-08-03T01:00:00Z');
        const later = { ...first, durationSeconds: 1200 };

        const history = withSession(withSession([], first), later);

        expect(history).toHaveLength(1);
        expect(history[0].durationSeconds).toBe(1200);
    });

    test('the list does not grow forever', () => {
        let history = [];
        for (let i = 0; i < MAX_SESSIONS + 5; i++) {
            history = withSession(history, session(`2026-08-03T${String(i).padStart(2, '0')}:00:00Z`));
        }

        expect(history).toHaveLength(MAX_SESSIONS);
    });

    test('a snapshot with no key is ignored rather than stored under one', () => {
        expect(withSession([], { players: [] })).toEqual([]);
    });

    test('keeps fifty runs, the oldest going only on the fifty-first', () => {
        const start = (i) => new Date(Date.UTC(2026, 7, 1, 0, i)).toISOString();
        let history = [];
        for (let i = 0; i < 50; i++) history = withSession(history, session(start(i)));
        expect(MAX_SESSIONS).toBe(50);
        expect(history).toHaveLength(50);
        expect(history[49].combatStartTime).toBe(start(0));

        history = withSession(history, session(start(50)));
        expect(history).toHaveLength(50);
        expect(history[49].combatStartTime).toBe(start(1));
    });
});

describe('the list at its bound', () => {
    const start = (i) => new Date(Date.UTC(2026, 7, 1, 0, i)).toISOString();
    const stored = (i) => ({ ...session(start(i)), key: sessionKey(session(start(i))) });

    test('two devices each holding thirty runs keep the fifty newest of the union, and agree whichever way round', () => {
        const a = Array.from({ length: 30 }, (_, i) => stored(i * 2));
        const b = Array.from({ length: 30 }, (_, i) => stored(i * 2 + 1));
        const forwards = mergeSessions(a, b);
        const backwards = mergeSessions(b, a);
        expect(forwards).toHaveLength(50);
        expect(forwards.map((entry) => entry.key)).toEqual(backwards.map((entry) => entry.key));
        expect(forwards[0].combatStartTime).toBe(start(59));
        expect(forwards[49].combatStartTime).toBe(start(10));
    });

    test('a run held by both devices counts once toward the bound', () => {
        const a = Array.from({ length: 50 }, (_, i) => stored(i));
        expect(mergeSessions(a, a)).toHaveLength(50);
        expect(mergeSessions(a, [stored(0)])).toHaveLength(50);
    });

    test('empty and missing lists fold to nothing', () => {
        expect(mergeSessions([], [])).toEqual([]);
        expect(mergeSessions(null, undefined)).toEqual([]);
    });

    test('a full list of heavy five-player runs stays within a few megabytes, uncompressed', () => {
        const heavy = (i) => {
            const player = (n) => ({
                name: `Player${n}`,
                characterId: 30000 + n,
                isCurrentPlayer: n === 0,
                loot: Object.fromEntries(
                    Array.from({ length: 60 }, (_, slot) => [
                        `/item_locations/inventory::/items/some_long_item_name_${slot}`,
                        {
                            itemLocationHrid: '/item_locations/inventory',
                            itemHrid: `/items/some_long_item_name_${slot}`,
                            count: 123456 + slot,
                        },
                    ])
                ),
                experience: Object.fromEntries(
                    ['stamina', 'intelligence', 'attack', 'power', 'defense', 'ranged', 'magic'].map((skill) => [
                        `/skills/${skill}`,
                        1234567.891,
                    ])
                ),
                deathCount: 3,
                consumables: Array.from({ length: 8 }, (_, c) => ({
                    itemHrid: `/items/consumable_${c}`,
                    currentCount: 12345,
                    actualConsumed: 123,
                    defaultConsumed: 12.123456789,
                    consumed: 456.7891234,
                    consumedPerDay: 321,
                    consumptionRate: 0.0045678912,
                    elapsedSeconds: 54321.123456,
                    inventoryAmount: 12345,
                    timeToZeroSeconds: 1234567.891234,
                })),
                combatStats: {
                    combatDropQuantity: 0.1,
                    combatDropRate: 0.2,
                    combatRareFind: 0.3,
                    drinkConcentration: 0.15,
                },
            });
            return { ...stored(i), players: [0, 1, 2, 3, 4].map(player) };
        };
        const full = Array.from({ length: MAX_SESSIONS }, (_, i) => heavy(i));
        expect(JSON.stringify(full).length).toBeLessThan(4_000_000);
    });
});

describe('several runs as one', () => {
    const withLoot = (start, count) => session(start, ['Millennium44'], { 7: { itemHrid: '/items/coin', count } });

    test('loot is merged on the item, not on the game’s slot key', () => {
        // Two sessions number their slots independently, so merging on the raw
        // key would put the same item in two rows
        const combined = combineSessions([
            { ...withLoot('2026-08-03T01:00:00Z', 100) },
            { ...session('2026-08-03T02:00:00Z', ['Millennium44'], { 3: { itemHrid: '/items/coin', count: 50 } }) },
        ]);

        const loot = Object.values(combined.players[0].loot);
        expect(loot).toHaveLength(1);
        expect(loot[0].count).toBe(150);
    });

    test('a character is followed by name across sessions', () => {
        // Position means nothing between runs — the same person is slot 0 in one
        // and slot 3 in the next
        const combined = combineSessions([
            session('2026-08-03T01:00:00Z', ['A', 'B']),
            session('2026-08-03T02:00:00Z', ['B', 'A']),
        ]);

        expect(combined.players.map((player) => player.name).sort()).toEqual(['A', 'B']);
    });

    test('durations add, which is what makes a rate over the lot mean anything', () => {
        const combined = combineSessions([session('2026-08-03T01:00:00Z'), session('2026-08-03T02:00:00Z')]);

        expect(combined.durationSeconds).toBe(1200);
        expect(combined.sessionCount).toBe(2);
    });

    test('experience sums across sessions instead of resetting to the first one seen', () => {
        // The accumulator starts each player at `experience: {}` (so a stale
        // first-session reading is never carried forward silently) but the
        // merge loop only ever folded loot into it, never experience — a
        // combined view of several sessions read as "no experience this week"
        // even though every session it was built from had plenty
        const combined = combineSessions([
            session('2026-08-03T01:00:00Z', ['Millennium44'], {}, { '/skills/attack': 1000 }),
            session('2026-08-03T02:00:00Z', ['Millennium44'], {}, { '/skills/attack': 500, '/skills/defense': 200 }),
        ]);

        expect(combined.players[0].experience).toEqual({ '/skills/attack': 1500, '/skills/defense': 200 });
    });

    test('consumables add up across sessions like the loot they were spent on', () => {
        // The first session's consumable lines used to ride along unchanged
        // while loot summed over every session, so a combined view charged one
        // session's food against all the income
        const withFood = (start, consumed) => ({
            ...session(start),
            players: [
                {
                    name: 'Millennium44',
                    loot: {},
                    experience: {},
                    consumables: [
                        {
                            itemHrid: '/items/super_attack_coffee',
                            consumed,
                            actualConsumed: consumed,
                            elapsedSeconds: 600,
                            consumedPerDay: 1,
                        },
                    ],
                },
            ],
        });
        const combined = combineSessions([withFood('2026-08-03T02:00:00Z', 30), withFood('2026-08-03T01:00:00Z', 20)]);

        const [line] = combined.players[0].consumables;
        expect(combined.players[0].consumables).toHaveLength(1);
        expect(line.consumed).toBe(50);
        expect(line.actualConsumed).toBe(50);
        expect(line.elapsedSeconds).toBe(1200);
        expect(line.consumedPerDay).toBe(Math.ceil((50 / 1200) * 86400));
    });

    test('nothing to combine is null rather than an empty run', () => {
        expect(combineSessions([])).toBeNull();
        expect(combineSessions([{ players: [] }])).toBeNull();
        expect(combineSessions(null)).toBeNull();
    });

    test('a player in only some of the combined sessions is timed by those sessions, not the whole span', () => {
        // A blended rate divides loot by a clock, and the clock has to be the
        // one that was actually running while that player's loot came in. B
        // sat out the second session entirely — charging B's daily rate against
        // both sessions' combined 1200s (instead of the 600s B was actually
        // there for) understates it by half, and the effect only gets worse as
        // more sessions pile up around a player who missed most of them.
        const combined = combineSessions([
            session('2026-08-03T01:00:00Z', ['A', 'B']),
            session('2026-08-03T02:00:00Z', ['A']),
        ]);

        const a = combined.players.find((player) => player.name === 'A');
        const b = combined.players.find((player) => player.name === 'B');
        expect(a.durationSeconds).toBe(1200);
        expect(b.durationSeconds).toBe(600);
        // The group total is still the sum of every session, for whatever
        // still reads it that way
        expect(combined.durationSeconds).toBe(1200);
    });
});

describe('describing one in a picker', () => {
    test('the time it started and how long it ran', () => {
        const line = describeSession(session('2026-08-03T01:00:00Z'), (s) => `${s}s`);

        expect(line).toContain('600s');
    });

    describe('the date', () => {
        afterEach(() => vi.useRealTimers());

        test('a run from today shows the time only', () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date(2026, 10, 6, 18, 0));
            const line = describeSession(session(new Date(2026, 10, 6, 14, 32).toISOString()), (s) => `${s}s`);

            expect(line).not.toContain('Nov');
            expect(line).toContain('(600s)');
        });

        test('a run from another day carries its date, and two such runs are told apart', () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date(2026, 10, 6, 18, 0));
            const fourth = describeSession(session(new Date(2026, 10, 4, 14, 32).toISOString()), (s) => `${s}s`);
            const fifth = describeSession(session(new Date(2026, 10, 5, 14, 32).toISOString()), (s) => `${s}s`);

            expect(fourth).toContain('Nov');
            expect(fourth).toContain('4');
            expect(fourth).not.toBe(fifth);
            expect(fourth).not.toContain('2026');
        });

        test('a run from another year carries the year', () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date(2026, 0, 2, 9, 0));
            const line = describeSession(session(new Date(2025, 11, 30, 14, 32).toISOString()), (s) => `${s}s`);

            expect(line).toContain('2025');
        });
    });

    test('a session with no start time still gets a line', () => {
        expect(describeSession({ durationSeconds: 0 })).toContain('Unknown time');
    });

    test('a negative stored duration (clock skew, before it was clamped) reads as zero, not nothing', () => {
        const line = describeSession(session('2026-08-03T01:00:00Z'), (s) => `${s}s`);
        const skewed = describeSession({ ...session('2026-08-03T01:00:00Z'), durationSeconds: -2 }, (s) => `${s}s`);

        expect(line).toContain('600s');
        expect(skewed).toContain('(0s)');
    });
});

describe('the list survives a failed read and a second tab', () => {
    const KEY = 'combatSessionHistory_char1';
    const stored = () => entriesOf(storageMock.storeFor('combatStats').get(KEY));
    const storedRaw = () => storageMock.storeFor('combatStats').get(KEY);
    const starts = (list) => list.map((s) => s.combatStartTime);

    beforeEach(async () => {
        storageMock.reset();
        game.characterId = 'char1';
        // Cleared "before" the fixtures' dates, which stand for runs that happen after it
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-08-01T00:00:00Z'));
        await clearSessions();
        vi.useRealTimers();
        storageMock.reset();
    });

    test('archiving appends newest first under the character key', async () => {
        await archiveSession(session('2026-08-03T01:00:00Z'));
        await archiveSession(session('2026-08-03T02:00:00Z'));

        expect(starts(stored())).toEqual(['2026-08-03T02:00:00Z', '2026-08-03T01:00:00Z']);
        expect(starts(await loadSessions())).toEqual(['2026-08-03T02:00:00Z', '2026-08-03T01:00:00Z']);
    });

    test('a read that cannot be made keeps the list in memory instead of one run over all', async () => {
        await archiveSession(session('2026-08-03T01:00:00Z'));
        storageMock.unavailable = true;

        const history = await archiveSession(session('2026-08-03T02:00:00Z'));

        expect(history).toHaveLength(2);
        expect(await loadSessions()).toHaveLength(2);
    });

    test('a save while storage is unreadable is skipped and what is stored stays', async () => {
        await archiveSession(session('2026-08-03T01:00:00Z'));
        storageMock.unavailable = true;

        await archiveSession(session('2026-08-03T02:00:00Z'));

        storageMock.unavailable = false;
        expect(starts(stored())).toEqual(['2026-08-03T01:00:00Z']);
    });

    test('a save folds in runs another tab archived meanwhile', async () => {
        await archiveSession(session('2026-08-03T01:00:00Z'));
        storageMock
            .storeFor('combatStats')
            .set(KEY, [withSession([], session('2026-08-03T03:00:00Z'))[0], ...stored()]);

        await archiveSession(session('2026-08-03T02:00:00Z'));

        expect(starts(stored())).toEqual(['2026-08-03T03:00:00Z', '2026-08-03T02:00:00Z', '2026-08-03T01:00:00Z']);
    });

    test('once storage reads again the next save lands everything', async () => {
        storageMock.unavailable = true;
        await archiveSession(session('2026-08-03T01:00:00Z'));
        await archiveSession(session('2026-08-03T02:00:00Z'));
        expect(storedRaw()).toBeUndefined();

        storageMock.unavailable = false;
        await archiveSession(session('2026-08-03T03:00:00Z'));

        expect(starts(stored())).toEqual(['2026-08-03T03:00:00Z', '2026-08-03T02:00:00Z', '2026-08-03T01:00:00Z']);
    });

    test('a character switch forgets the departing character’s runs', async () => {
        await archiveSession(session('2026-08-03T01:00:00Z'));
        game.characterId = 'char2';

        await archiveSession(session('2026-08-03T09:00:00Z'));

        expect(starts(entriesOf(storageMock.storeFor('combatStats').get('combatSessionHistory_char2')))).toEqual([
            '2026-08-03T09:00:00Z',
        ]);
        expect(starts(stored())).toEqual(['2026-08-03T01:00:00Z']);
    });
});

describe('two observers of one run', () => {
    // The same run seen from two devices: one watched its first hour, the other
    // only its last five minutes. Both archive it under the same key.
    const START = '2026-08-03T01:00:00Z';
    const startMs = new Date(START).getTime();

    const observation = ({ seenAt, coins, xp, deaths, consumed, rate, stack }) => ({
        combatStartTime: START,
        timestamp: startMs + seenAt * 1000,
        durationSeconds: seenAt,
        battleId: `battle-${seenAt}`,
        players: [
            {
                name: 'Millennium44',
                loot: { 7: { itemHrid: '/items/coin', count: coins } },
                experience: { '/skills/attack': xp },
                deathCount: deaths,
                consumables: [
                    {
                        itemHrid: '/items/coffee',
                        actualConsumed: consumed,
                        elapsedSeconds: seenAt,
                        consumptionRate: rate,
                        currentCount: stack,
                        inventoryAmount: stack,
                        consumed: rate * seenAt,
                    },
                ],
                combatStats: { combatDropQuantity: stack },
            },
        ],
    });

    const early = observation({ seenAt: 3600, coins: 900, xp: 400, deaths: 2, consumed: 6, rate: 0.002, stack: 90 });
    const late = observation({ seenAt: 7200, coins: 120, xp: 30, deaths: 1, consumed: 3, rate: 0.001, stack: 40 });

    const expectUnion = (merged) => {
        expect(merged.combatStartTime).toBe(START);
        expect(merged.timestamp).toBe(startMs + 7200 * 1000);
        expect(merged.durationSeconds).toBe(7200);

        const player = merged.players[0];
        expect(player.loot[7].count).toBe(900);
        expect(player.experience['/skills/attack']).toBe(400);
        expect(player.deathCount).toBe(2);

        const coffee = player.consumables[0];
        expect(coffee.actualConsumed).toBe(6);
        expect(coffee.elapsedSeconds).toBe(7200);
        // A rate is not a counter: the later observer's, and `consumed` follows
        // from it and the merged duration rather than being max'd
        expect(coffee.consumptionRate).toBe(0.001);
        expect(coffee.consumed).toBeCloseTo(7.2, 6);
        // A stack falls as it is drunk, so the later reading is the true one
        expect(coffee.currentCount).toBe(40);
        expect(player.combatStats.combatDropQuantity).toBe(40);
        expect(merged.battleId).toBe('battle-7200');
    };

    test('the counters are the max and the span is start to last seen', () => {
        expectUnion(mergeSessionRecords(early, late));
    });

    test('the argument order does not change the result', () => {
        expectUnion(mergeSessionRecords(late, early));
    });

    test('merging the lists combines the shared run instead of replacing it', () => {
        const merged = mergeSessions([{ ...early, key: sessionKey(early) }], [{ ...late, key: sessionKey(late) }]);

        expect(merged).toHaveLength(1);
        expectUnion(merged[0]);
    });

    test('a run only one side has passes through unchanged', () => {
        const other = { ...observation({ seenAt: 60, coins: 5, xp: 1, deaths: 0, consumed: 0, rate: 0, stack: 9 }) };
        other.combatStartTime = '2026-08-03T05:00:00Z';

        const merged = mergeSessions([{ ...early, key: sessionKey(early) }], [{ ...other, key: sessionKey(other) }]);

        expect(merged).toHaveLength(2);
        expect(merged.find((entry) => entry.combatStartTime === '2026-08-03T05:00:00Z')).toEqual({
            ...other,
            key: sessionKey(other),
        });
    });

    test('a player who only one device saw is kept', () => {
        const pair = {
            ...late,
            players: [...late.players, { name: 'Guest', loot: {}, experience: {}, deathCount: 0 }],
        };

        const merged = mergeSessionRecords(early, pair);

        expect(merged.players.map((player) => player.name).sort()).toEqual(['Guest', 'Millennium44']);
    });
});

describe('a pulled merge is adopted live', () => {
    const KEY = 'combatSessionHistory_char1';
    const stored = () => storageMock.storeFor('combatStats').get(KEY);

    beforeEach(() => {
        storageMock.reset();
        game.characterId = 'char1';
    });

    test('is registered live-safe, so a pull neither latches it nor asks for a reload', () => {
        expect(mergeForKey('combatStats', KEY)?.liveSafe).toBe(true);
    });

    test('a session a pull wrote under a running page is read, and the next archive keeps it', async () => {
        const mine = { ...session('2026-08-03T01:00:00Z'), archivedAt: 1 };
        const theirs = { ...session('2026-08-02T01:00:00Z'), archivedAt: 1 };
        await archiveSession(mine);
        // The pull: storage now holds the combined list, this page's memory still the pre-pull one
        storageMock
            .storeFor('combatStats')
            .set(KEY, mergeSessionHistory(stored(), [{ ...theirs, key: sessionKey(theirs) }]));

        expect((await loadSessions()).map((s) => s.combatStartTime)).toContain('2026-08-02T01:00:00Z');

        await archiveSession({ ...session('2026-08-04T01:00:00Z') });
        expect(entriesOf(stored()).map((s) => s.combatStartTime)).toEqual([
            '2026-08-04T01:00:00Z',
            '2026-08-03T01:00:00Z',
            '2026-08-02T01:00:00Z',
        ]);
    });
});

describe('Clear survives a sync pull', () => {
    const KEY = 'combatSessionHistory_char1';
    const stamped = (start, seen) => ({ ...session(start), timestamp: seen, key: sessionKey(session(start)) });
    const pull = (local, incoming) => mergeForKey('combatStats', KEY).merge(local, incoming);
    const OLD = Date.parse('2026-08-03T01:30:00Z');
    const NEW = Date.parse('2026-08-03T05:30:00Z');
    const CLEAR = Date.parse('2026-08-03T03:00:00Z');

    beforeEach(() => {
        storageMock.reset();
        game.characterId = 'char1';
    });

    test('a pull of the pre-clear gist copy does not bring the runs back', async () => {
        await archiveSession(stamped('2026-08-03T01:00:00Z', OLD));
        const gist = structuredClone(storageMock.storeFor('combatStats').get(KEY));

        await clearSessions();
        const local = storageMock.storeFor('combatStats').get(KEY);
        expect(entriesOf(local)).toEqual([]);

        const merged = pull(local, gist);
        expect(entriesOf(merged)).toEqual([]);
        expect(merged.clearedAt).toBe(local.clearedAt);
    });

    test('a run archived after the clear syncs both ways', () => {
        const cleared = { clearedAt: CLEAR, entries: [] };
        const peer = {
            clearedAt: 0,
            entries: [stamped('2026-08-03T01:00:00Z', OLD), stamped('2026-08-03T05:00:00Z', NEW)],
        };

        // This device cleared; the peer's old run is dropped, its later one arrives
        expect(starts(pull(cleared, peer))).toEqual(['2026-08-03T05:00:00Z']);

        // The peer pulling this device's clear drops the old run and keeps its own later one
        expect(starts(pull(peer, cleared))).toEqual(['2026-08-03T05:00:00Z']);

        // A run archived here after the clear is sent to the peer
        const after = { clearedAt: CLEAR, entries: [stamped('2026-08-03T05:00:00Z', NEW)] };
        expect(starts(pull({ clearedAt: 0, entries: [stamped('2026-08-03T01:00:00Z', OLD)] }, after))).toEqual([
            '2026-08-03T05:00:00Z',
        ]);
    });

    test('a run live at Clear and archived after it is kept', async () => {
        // Last snapshotted before the Clear, archived (its run ended) after it
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-08-03T03:00:00Z'));
        await clearSessions();
        vi.setSystemTime(new Date('2026-08-03T04:00:00Z'));
        const live = stamped('2026-08-03T01:00:00Z', OLD);
        await archiveSession(live);
        vi.useRealTimers();
        const stored = storageMock.storeFor('combatStats').get(KEY);
        expect(starts(stored)).toEqual(['2026-08-03T01:00:00Z']);
        expect(stored.entries[0].archivedAt).toBeGreaterThan(stored.clearedAt);
        // And it survives a pull of the pre-clear gist copy
        const gist = { clearedAt: 0, entries: [stamped('2026-08-03T00:00:00Z', OLD)] };
        expect(starts(pull(stored, gist))).toEqual(['2026-08-03T01:00:00Z']);
    });

    test('a pre-clear run from the gist is still dropped, archived stamp or not', async () => {
        await clearSessions();
        const local = storageMock.storeFor('combatStats').get(KEY);
        const before = local.clearedAt - 1000;
        const gist = {
            clearedAt: 0,
            entries: [
                stamped('2026-08-03T00:00:00Z', OLD),
                { ...stamped('2026-08-03T00:10:00Z', OLD), archivedAt: before },
            ],
        };
        expect(entriesOf(pull(local, gist))).toEqual([]);
    });

    test('a record without the cleared marker merges as before', () => {
        const a = stamped('2026-08-03T01:00:00Z', OLD);
        const b = stamped('2026-08-03T02:00:00Z', OLD);

        // An older build stored and uploaded a bare array
        const merged = pull([a], [b]);
        expect(starts(merged)).toEqual(['2026-08-03T02:00:00Z', '2026-08-03T01:00:00Z']);
        // Still the bare array a 3.66.0 build reads: it folds anything else as an empty list
        expect(Array.isArray(merged)).toBe(true);
        expect(mergeSessionHistory([a], [b])).toEqual(mergeSessions([a], [b]));
    });

    test('an archive on a list never cleared stores the bare array older builds read', async () => {
        // A character whose record no earlier test has cleared in memory
        game.characterId = 'char7';
        await archiveSession(stamped('2026-08-03T01:00:00Z', OLD));
        expect(Array.isArray(storageMock.storeFor('combatStats').get('combatSessionHistory_char7'))).toBe(true);
    });

    test('a cleared list keeps its epoch through the next archive', async () => {
        await archiveSession(stamped('2026-08-03T01:00:00Z', OLD));
        await clearSessions();
        await archiveSession(stamped('2026-08-03T05:00:00Z', Date.now() + 60_000));
        const stored = storageMock.storeFor('combatStats').get(KEY);
        expect(stored.clearedAt).toBeGreaterThan(0);
        expect(entriesOf(stored)).toHaveLength(1);
    });

    function starts(record) {
        return entriesOf(record).map((s) => s.combatStartTime);
    }
});

describe('reading the archive with its status', () => {
    beforeEach(() => {
        game.characterId = 'char1';
    });

    test('says ok on a read it could make, and not when storage cannot be read', async () => {
        expect((await loadSessionsWithStatus()).ok).toBe(true);

        storageMock.unavailable = true;
        const failed = await loadSessionsWithStatus();
        expect(failed.ok).toBe(false);
        // The same list loadSessions has always answered with
        expect(failed.sessions).toEqual(await loadSessions());
        storageMock.unavailable = false;
    });
});

describe('knowing when the archive may have changed', () => {
    beforeEach(() => {
        game.characterId = 'char1';
        storageMock.crossTabVisible = true;
    });

    test('is the same token until something writes the archive', () => {
        const before = sessionsRevision();
        storageMock.emit({ storeName: 'combatStats', keys: ['consumableTracker_char1'], origin: 'local' });
        storageMock.emit({ storeName: 'settings', keys: ['combatSessionHistory_char1'], origin: 'local' });
        expect(sessionsRevision()).toBe(before);
    });

    test('moves when the archive is written, here or by another tab', () => {
        const before = sessionsRevision();
        storageMock.emit({ storeName: 'combatStats', keys: ['combatSessionHistory_char1'], origin: 'local' });
        const afterLocal = sessionsRevision();
        expect(afterLocal).not.toBe(before);

        storageMock.emit({ storeName: 'combatStats', keys: ['combatSessionHistory_char1'], origin: 'remote' });
        expect(sessionsRevision()).not.toBe(afterLocal);
    });

    test('moves for a write that does not list its keys, and for one that may have touched anything', () => {
        const before = sessionsRevision();
        storageMock.emit({ storeName: 'combatStats', keys: null, origin: 'commit' });
        const afterBulk = sessionsRevision();
        expect(afterBulk).not.toBe(before);

        storageMock.emit({ storeName: null, keys: null, origin: 'remote' });
        expect(sessionsRevision()).not.toBe(afterBulk);
    });

    test('moves with the character', () => {
        const before = sessionsRevision();
        game.characterId = 'char2';
        expect(sessionsRevision()).not.toBe(before);
    });

    test('where other tabs cannot be heard it moves once a minute instead', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
            storageMock.crossTabVisible = false;
            const before = sessionsRevision();
            vi.setSystemTime(new Date('2026-08-03T01:00:30Z'));
            expect(sessionsRevision()).toBe(before);
            vi.setSystemTime(new Date('2026-08-03T01:01:10Z'));
            expect(sessionsRevision()).not.toBe(before);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('the bound the gold-sources panel reports', () => {
    test('its fallback cap is the real one, so a caller that forgets to pass it still reports an honest limit', async () => {
        const { DEFAULT_SESSION_CAP } = await import('../networth/gold-sources.js');
        expect(DEFAULT_SESSION_CAP).toBe(MAX_SESSIONS);
    });
});

describe('a run archived against a Clear made on a device with another clock', () => {
    const T = Date.parse('2026-08-05T00:00:00Z');
    const KEY = 'combatSessionHistory_char1';
    const stored = () => entriesOf(storageMock.storeFor('combatStats').get(KEY));
    const starts = (list) => list.map((s) => s.combatStartTime);
    const stampedOnce = () => stored()[0]?.archivedAt;

    beforeEach(async () => {
        storageMock.reset();
        game.characterId = 'char1';
        resetServerClock();
        // Cleared well before the fixtures' dates, so nothing earlier is carried into the test
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-08-01T00:00:00Z'));
        await clearSessions();
        vi.useRealTimers();
        storageMock.reset();
    });

    afterEach(() => {
        vi.useRealTimers();
        resetServerClock();
    });

    /** This device's clock reads `skew` ahead of the server's, and has heard the server say so */
    const clockAheadBy = (skew, serverMs) => {
        resetServerClock();
        vi.setSystemTime(serverMs + skew);
        learnServerClock(serverMs, serverMs + skew);
    };

    test.each([
        ['behind by five minutes', -300_000],
        ['ahead by five minutes', 300_000],
    ])('a run archived after the Clear survives it, on a device %s', async (_label, skew) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        // A fast device presses Clear at server time T
        clockAheadBy(300_000, T);
        await clearSessions();
        // The other device archives a run two seconds later, by the server's clock
        clockAheadBy(skew, T + 2_000);
        await archiveSession(session('2026-08-04T23:59:00Z'));

        expect(stampedOnce()).toBe(T + 2_000);
        expect(starts(await loadSessions())).toEqual(['2026-08-04T23:59:00Z']);
    });

    test.each([-8_000, 8_000])(
        'a clock a few seconds out (%i ms) is left as it is, as the server clock leaves it',
        async (skew) => {
            vi.useFakeTimers({ toFake: ['Date'] });
            clockAheadBy(skew, T + 2_000);
            await archiveSession(session('2026-08-04T23:59:00Z'));

            expect(stampedOnce()).toBe(T + 2_000 + skew);
        }
    );

    test("a run archived after this device's own Clear survives it, though the offset was learned after the Clear", async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        resetServerClock();
        resetOwnClear();
        // Pressed on a clock three minutes fast, before the server's time was known
        vi.setSystemTime(T + 180_000);
        await clearSessions();
        // The server's time is learned, and a run is archived two seconds later
        vi.setSystemTime(T + 182_000);
        learnServerClock(T + 2_000, T + 182_000);
        await archiveSession(session('2026-08-04T23:59:00Z'));

        expect(starts(await loadSessions())).toEqual(['2026-08-04T23:59:00Z']);
        resetOwnClear();
    });

    test('an empty list takes the first run and stamps it', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        clockAheadBy(-300_000, T);
        expect(await loadSessions()).toEqual([]);
        await archiveSession(session('2026-08-04T23:00:00Z'));
        expect(stampedOnce()).toBe(T);
    });
});

describe('the difficulty tier of a merged run', () => {
    const copy = (seenAt, extra) => ({
        combatStartTime: '2026-08-03T01:00:00Z',
        timestamp: seenAt,
        players: [{ name: 'Millennium44' }],
        ...extra,
    });

    test('survives a later copy that recorded none', () => {
        expect(mergeSessionRecords(copy(1, { difficultyTier: 2 }), copy(2)).difficultyTier).toBe(2);
    });

    test.each([
        [2, 3],
        [null, 2],
        [2, null],
    ])('is mixed when the copies say %s and %s', (first, second) => {
        const merged = mergeSessionRecords(copy(1, { difficultyTier: first }), copy(2, { difficultyTier: second }));

        expect(merged.difficultyTier).toBeNull();
    });
});

describe('the dungeon loot clock across stored runs', () => {
    const run = (timestamp, chests, dungeonClock, combatStartTime = '2026-08-03T01:00:00Z') => ({
        combatStartTime,
        timestamp,
        durationSeconds: 100,
        players: [{ name: 'A', loot: { x: { itemHrid: '/items/constellation_chest', count: chests } }, dungeonClock }],
    });
    const timed = { chests: 2, runStartSeconds: 3382, runSeconds: 3382, timedRuns: 2 };

    test('combined runs carry no single clock', () => {
        const later = '2026-08-03T02:00:00Z';
        const combined = combineSessions([run(1000, 2, timed), run(2000, 0, undefined, later)]);

        expect(combined.players[0].dungeonClock).toBeUndefined();
    });

    test('one run combined reads as that run alone', () => {
        const combined = combineSessions([run(1000, 2, timed)]);

        expect(combined.players[0].dungeonClock).toEqual(timed);
        expect(combined.players[0].runCount).toBeUndefined();
    });
});
