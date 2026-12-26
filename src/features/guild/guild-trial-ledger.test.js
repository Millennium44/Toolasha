/**
 * The attendance ledger's accrual and its table.
 *
 * Three claims here are load-bearing. A session's snapshots are cumulative, so a
 * contribution is read off the last one and never summed — summing them would
 * multiply the first minute by the number of snapshots. A trial folded twice
 * would put a member's attendance above the number of trials that happened, so
 * the fold is idempotent on the session's own start. And a share is never
 * stored: 30% of one trial and 10% of another is not 20% of the two unless the
 * two were the same size, so every share is recomputed over whichever window is
 * being looked at.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildGuildMember } from '../../__fixtures__/wire/guild-members.js';

const disk = vi.hoisted(() => ({
    store: {},
    failNextRead: false,
    failKeys: new Set(),
    writes: [],
    reads: 0,
    beforeSet: null,
}));
const server = vi.hoisted(() => ({ test: false }));

vi.mock('../../utils/game-server.js', () => ({ isTestServer: () => server.test, liveGameOrigin: (o) => o }));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => {
            disk.reads += 1;
            if (disk.failNextRead) {
                disk.failNextRead = false;
                disk.failKeys.clear();
                disk.writes.length = 0;
                throw new Error('IndexedDB is having a day');
            }
            return key in disk.store ? structuredClone(disk.store[key]) : fallback;
        },
        tryGet: async (key) => {
            disk.reads += 1;
            if (disk.failNextRead || disk.failKeys.has(key)) {
                disk.failNextRead = false;
                // The real tryGet answers null for a read it could not make
                return null;
            }
            return key in disk.store
                ? { found: true, value: structuredClone(disk.store[key]) }
                : { found: false, value: null };
        },
        set: async (key, value, _store, _immediate, options = {}) => {
            disk.writes.push(key);
            // Another tab's write landing between this caller's read and its write
            const between = disk.beforeSet;
            disk.beforeSet = null;
            between?.();
            // As the real one: a fold is run on what is stored when the write lands
            const stored = key in disk.store ? structuredClone(disk.store[key]) : undefined;
            const next = typeof options?.fold === 'function' ? options.fold(stored, value) : value;
            disk.store[key] = structuredClone(next);
            return true;
        },
        delete: async (key) => {
            delete disk.store[key];
            return true;
        },
        getAllKeys: async () => Object.keys(disk.store),
        // The real one answers null for a listing it could not make
        tryGetAllKeys: async () => (disk.failListing ? null : Object.keys(disk.store)),
    },
}));

const {
    LEDGER_CSV_COLUMNS,
    LEDGER_READ_RETRY_MS,
    MAX_LEDGER_CYCLES,
    accrueTrial,
    clearLedger,
    emptyLedgerCycle,
    foldLedgerCycles,
    ledgerCsvRows,
    ledgerCycleKey,
    ledgerCyclesByAnchor,
    ledgerCyclesInKeys,
    ledgerScope,
    ledgerTotalsRow,
    loadLedgerCycles,
    loadLedgerCyclesDetailed,
    loadLedgerFirstRecordDetailed,
    observedCoverage,
    recordFinishedTrial,
    sessionContribution,
    signupParticipation,
    sortLedgerRows,
} = await import('./guild-trial-ledger.js');
const { trialWeekStart } = await import('./guild-trials-math.js');

const WEEK = Date.parse('2026-08-03T00:00:00Z');

/**
 * One recorder snapshot row, with only the fields a test cares about set.
 * @param {string} name - Who
 * @param {Object} fields - Their figures
 * @returns {Object} A snapshot player row
 */
function player(name, fields = {}) {
    return {
        index: name,
        name,
        damage: 0,
        deaths: 0,
        healingDone: 0,
        damageTaken: 0,
        manaSpent: 0,
        starvedMs: 0,
        lowManaMs: 0,
        ...fields,
    };
}

/**
 * A finished session as the recorder writes one.
 * @param {Array<Array<Object>>} snapshots - Player rows per snapshot, oldest first
 * @param {Object} overrides - Session fields
 * @returns {Object} The session
 */
function session(snapshots, overrides = {}) {
    return {
        startedAt: WEEK + 1000,
        endedAt: WEEK + 3_600_000,
        weekStart: WEEK,
        snapshots: snapshots.map((players, index) => ({
            t: WEEK + 1000 + index * 15_000,
            seconds: (index + 1) * 15,
            players,
        })),
        ...overrides,
    };
}

/** A second fight of the same week: a member is in one fight at a time, so it cannot overlap the first */
const LATER = { startedAt: WEEK + 5_000_000, endedAt: WEEK + 8_600_000 };

beforeEach(() => {
    disk.store = {};
    disk.failNextRead = false;
    server.test = false;
});

describe('a test-server week runs an encounter more than once', () => {
    const HOUR = 3_600_000;

    /**
     * A Trial Badger contribution from one cycle.
     * @param {number} damage - Alice's damage
     * @param {number|null} cycleAt - The fight's cycle anchor
     * @param {Object} [overrides] - Session fields
     * @param {string|null} [basis] - `game` to mark the snapshot reconciled
     * @returns {Object} The contribution
     */
    function badgerCycle(damage, cycleAt, overrides = {}, basis = null) {
        const finished = session([[player('Alice', { damage })]], { startedBy: 'trial-fight', ...overrides });
        if (basis) finished.snapshots[0].basis = basis;
        return sessionContribution(finished, { encounter: 'badger', cycleAt });
    }
    const monday = badgerCycle(900, WEEK + 17 * HOUR);
    const wednesday = badgerCycle(400, WEEK + 2 * 24 * HOUR + 17 * HOUR, { startedAt: WEEK + 2 * 24 * HOUR });

    test('on live, the week holds the encounter once, as it always has', () => {
        const cycle = accrueTrial(accrueTrial(emptyLedgerCycle(WEEK, 'g'), monday), wednesday);
        expect(cycle.trials).toHaveLength(1);
        expect(cycle.members.alice).toMatchObject({ trials: 1, damage: 900 });
    });

    test('on the test server, a later cycle of the encounter is a trial of its own', () => {
        server.test = true;
        const cycle = accrueTrial(accrueTrial(emptyLedgerCycle(WEEK, 'g'), monday), wednesday);
        expect(cycle.trials).toHaveLength(2);
        expect(cycle.trials.map((trial) => trial.cycleAt)).toEqual([monday.cycleAt, wednesday.cycleAt]);
        expect(cycle.members.alice).toMatchObject({ trials: 2, damage: 1300 });
    });

    test('on the test server, readings of one cycle are still one trial', () => {
        server.test = true;
        // The game's totals for Monday, anchored on its first sight half an hour in
        const mondayGame = badgerCycle(1000, WEEK + 17.5 * HOUR, { startedAt: WEEK + 9 }, 'game');
        const cycle = accrueTrial(accrueTrial(emptyLedgerCycle(WEEK, 'g'), monday), mondayGame);
        expect(cycle.trials).toHaveLength(1);
        expect(cycle.members.alice).toMatchObject({ trials: 1, damage: 1000 });
    });

    test('a reading with no cycle anchor cannot tell cycles apart, so it folds as one', () => {
        server.test = true;
        const cycle = accrueTrial(accrueTrial(emptyLedgerCycle(WEEK, 'g'), monday), badgerCycle(400, null));
        expect(cycle.trials).toHaveLength(1);
    });

    test('a sign-up roster covering the encounter counts each cycle as a trial', () => {
        server.test = true;
        const participation = { badger: { names: ['Alice', 'Bob'], source: 'signup', at: WEEK } };
        const cycle = accrueTrial(accrueTrial(emptyLedgerCycle(WEEK, 'g'), monday, { participation }), wednesday, {
            participation,
        });
        const { rows, trialsKnown } = foldLedgerCycles([cycle]);
        expect(trialsKnown).toBe(2);
        expect(rows.find((row) => row.name === 'Alice')).toMatchObject({ participated: 2, observable: 2 });
        expect(rows.find((row) => row.name === 'Bob')).toMatchObject({ participated: 2, observable: 2 });
    });

    /**
     * A week record holding Monday's and Wednesday's cycles, as the test server writes it.
     * @param {number} weekStart - The week
     * @returns {Object} The record
     */
    function twoCycleWeek(weekStart) {
        const shift = (contribution, at) => ({
            ...contribution,
            trialId: `${weekStart}:${at}`,
            weekStart,
            at,
            cycleAt: at,
        });
        server.test = true;
        const first = shift(monday, weekStart + 17 * HOUR);
        const second = shift(wednesday, weekStart + 2 * 24 * HOUR + 17 * HOUR);
        return accrueTrial(accrueTrial(emptyLedgerCycle(weekStart, 'g'), first), second);
    }

    test('on the test server, a week record reads as one record per cycle', () => {
        const week = twoCycleWeek(WEEK);
        const split = ledgerCyclesByAnchor([week], { perCycle: true });
        expect(split).toHaveLength(2);
        expect(split.map((cycle) => cycle.members.alice)).toMatchObject([
            { trials: 1, damage: 900 },
            { trials: 1, damage: 400 },
        ]);
        expect(split.map((cycle) => cycle.cycleAt)).toEqual(week.trials.map((trial) => trial.cycleAt));
        expect(foldLedgerCycles(split).cycles).toBe(2);
        // The same table either way, but for how many cycles it spans
        expect(foldLedgerCycles(split).rows).toEqual(foldLedgerCycles([week]).rows);
    });

    test('on live, records are cycles already and are returned as they are', () => {
        const records = [twoCycleWeek(WEEK)];
        expect(ledgerCyclesByAnchor(records, { perCycle: false })).toBe(records);
    });

    test('the window is scheduled days, not stored cycles', async () => {
        const WEEK_MS = 7 * 24 * HOUR;
        disk.store[ledgerCycleKey('g', WEEK)] = twoCycleWeek(WEEK);
        disk.store[ledgerCycleKey('g', WEEK + WEEK_MS)] = twoCycleWeek(WEEK + WEEK_MS);
        server.test = true;
        // Just after the second week's Wednesday cycle has run
        const now = WEEK + WEEK_MS + 3 * 24 * HOUR;

        // Monday to Wednesday: Tuesday ran with nothing recorded, so the window holds two
        const window = await loadLedgerCycles('g', null, { cycles: 3, now });
        expect(window.map((cycle) => cycle.cycleAt)).toEqual([
            WEEK + WEEK_MS + 17 * HOUR,
            WEEK + WEEK_MS + 2 * 24 * HOUR + 17 * HOUR,
        ]);
        expect(observedCoverage(window, { window: 3, now })).toMatchObject({ watched: 2, expected: 3, missed: 1 });
        expect(await loadLedgerCycles('g', null, { cycles: 8, now })).toHaveLength(3);
        expect(await loadLedgerCycles('g', null, { now })).toHaveLength(4);
    });

    test('the test server exposes at most the documented cap of cycles, and a window stops reading early', async () => {
        const WEEK_MS = 7 * 24 * HOUR;
        for (let i = 0; i < 15; i++) {
            disk.store[ledgerCycleKey('g', WEEK + i * WEEK_MS)] = twoCycleWeek(WEEK + i * WEEK_MS);
        }
        server.test = true;

        const now = WEEK + 14 * WEEK_MS + 3 * 24 * HOUR;

        // 15 weeks of 2 cycles is 30 cycles held; only 26 are exposed, newest kept
        const all = await loadLedgerCycles('g', null, { now });
        expect(all).toHaveLength(MAX_LEDGER_CYCLES);
        expect(all.at(-1).weekStart).toBe(WEEK + 14 * WEEK_MS);

        // Ten days back from the newest Wednesday reach the previous week's Monday
        disk.reads = 0;
        const recent = await loadLedgerCycles('g', null, { cycles: 10, now });
        expect(recent).toHaveLength(4);
        expect(recent.map((cycle) => cycle.weekStart)).toEqual([
            WEEK + 13 * WEEK_MS,
            WEEK + 13 * WEEK_MS,
            WEEK + 14 * WEEK_MS,
            WEEK + 14 * WEEK_MS,
        ]);
        expect(disk.reads).toBe(2);

        // A window past the cap is still the cap
        expect(await loadLedgerCycles('g', null, { cycles: 100, now })).toHaveLength(MAX_LEDGER_CYCLES);
    });

    test('live still reads one cycle per week, and a window is the weeks that ran plus this one', async () => {
        const WEEK_MS = 7 * 24 * HOUR;
        const first = trialWeekStart(WEEK);
        for (let i = 0; i < 5; i++) {
            disk.store[ledgerCycleKey('g', first + i * WEEK_MS)] = emptyLedgerCycle(first + i * WEEK_MS, 'g');
        }
        server.test = false;
        const now = first + 4 * WEEK_MS + 3 * 24 * HOUR;
        expect(await loadLedgerCycles('g', null, { now })).toHaveLength(5);
        expect(await loadLedgerCycles('g', null, { cycles: 2, now })).toHaveLength(3);
    });

    test('an earlier cycle of the current week counts toward coverage', () => {
        // Half an hour into Sunday's fight, which is still running
        const weekStart = trialWeekStart(WEEK + 3 * 24 * HOUR);
        const now = weekStart + 2 * 24 * HOUR + 22.5 * HOUR;
        const week = twoCycleWeek(weekStart);
        const coverage = observedCoverage(ledgerCyclesByAnchor([week], { perCycle: true }), { window: 2, now });
        // Friday watched, Saturday ran unwatched, Sunday is left out
        expect(coverage).toMatchObject({ watched: 1, expected: 2, missed: 1, inProgress: true });
    });
});

describe('ledgerScope and its keys', () => {
    test('the guild names the scope, and the character is the fallback', () => {
        expect(ledgerScope('Nine Lives', 42)).toBe('Nine Lives');
        expect(ledgerScope(null, 42)).toBe('char_42');
        expect(ledgerScope(null, null)).toBe('default');
    });

    test('a cycle stamp is parsed back out of a key even from a guild with an underscore', () => {
        const keys = [
            ledgerCycleKey('Nine_Lives', WEEK),
            ledgerCycleKey('Nine_Lives', WEEK - 604_800_000),
            ledgerCycleKey('Other Guild', WEEK),
            'guildTrials_Nine_Lives',
            'somethingElse',
        ];
        expect(ledgerCyclesInKeys(keys, 'Nine_Lives')).toEqual([WEEK - 604_800_000, WEEK]);
    });
});

describe('sessionContribution', () => {
    test('reads the last snapshot, not the sum of them', () => {
        const contribution = sessionContribution(
            session([
                [player('Alice', { damage: 100 })],
                [player('Alice', { damage: 400 })],
                [player('Alice', { damage: 900, deaths: 1, healingDone: 20, damageTaken: 55, starvedMs: 4000 })],
            ])
        );

        expect(contribution.members).toHaveLength(1);
        expect(contribution.members[0]).toMatchObject({ name: 'Alice', damage: 900, deaths: 1, starvedMs: 4000 });
        expect(contribution.totals.damage).toBe(900);
        expect(contribution.seconds).toBe(45);
    });

    test('a member the game rostered but nothing attributed is present at zero', () => {
        const contribution = sessionContribution(session([[player('Alice', { damage: 900 })]]), {
            roster: ['Alice', 'Bob'],
        });

        const names = contribution.members.map((member) => member.name).sort();
        expect(names).toEqual(['Alice', 'Bob']);
        expect(contribution.members.find((member) => member.name === 'Bob').damage).toBe(0);
    });

    test('the unnamed row is not a member', () => {
        const contribution = sessionContribution(
            session([
                [
                    player('Alice', { damage: 900 }),
                    player('Unnamed — before names were known (45 players)', { damage: 300 }),
                ],
            ])
        );
        expect(contribution.members.map((member) => member.name)).toEqual(['Alice']);
    });

    test('a session that recorded nobody folds nothing', () => {
        expect(sessionContribution(session([]))).toBeNull();
        expect(sessionContribution(null)).toBeNull();
    });

    test('the trial id is the session, so two sessions in a week are two trials', () => {
        const first = sessionContribution(session([[player('Alice')]]));
        const second = sessionContribution(session([[player('Alice')]], { startedAt: WEEK + 5_000_000 }));
        expect(first.trialId).not.toBe(second.trialId);
    });
});

describe('accrueTrial', () => {
    test('adds a member row and counts the trial', () => {
        const contribution = sessionContribution(
            session([[player('Alice', { damage: 900, deaths: 1 }), player('Bob', { damage: 100 })]])
        );
        const cycle = accrueTrial(emptyLedgerCycle(WEEK, 'Nine Lives'), contribution);

        expect(cycle.trials).toHaveLength(1);
        expect(cycle.members.alice).toMatchObject({ name: 'Alice', trials: 1, damage: 900, deaths: 1 });
        expect(cycle.members.bob).toMatchObject({ trials: 1, damage: 100 });
    });

    test('two trials accumulate rather than replace', () => {
        const one = sessionContribution(session([[player('Alice', { damage: 900 })]]));
        const two = sessionContribution(session([[player('Alice', { damage: 300 })]], LATER));

        let cycle = accrueTrial(emptyLedgerCycle(WEEK, 'g'), one);
        cycle = accrueTrial(cycle, two);

        expect(cycle.trials).toHaveLength(2);
        expect(cycle.members.alice).toMatchObject({ trials: 2, damage: 1200 });
    });

    test('folding the same session twice is a no-op, and says so by identity', () => {
        const contribution = sessionContribution(session([[player('Alice', { damage: 900 })]]));
        const once = accrueTrial(emptyLedgerCycle(WEEK, 'g'), contribution);
        const twice = accrueTrial(once, contribution);

        expect(twice).toBe(once);
        expect(twice.members.alice.trials).toBe(1);
    });

    test('a trial entry records who it named, so a cycle can tell its trials apart', () => {
        const contribution = sessionContribution(
            session([[player('Alice', { damage: 900 }), player('Bob', { damage: 100 })]])
        );
        const cycle = accrueTrial(emptyLedgerCycle(WEEK, 'g'), contribution);
        expect(cycle.trials[0].memberKeys.sort()).toEqual(['alice', 'bob']);
    });

    test('a participation roster is merged in without disturbing the tallies', () => {
        const contribution = sessionContribution(session([[player('Alice', { damage: 900 })]]));
        const cycle = accrueTrial(emptyLedgerCycle(WEEK, 'g'), contribution, {
            participation: { hedgehog: { names: ['Carol'], source: 'signup', at: WEEK } },
        });

        expect(cycle.participation.hedgehog.names).toEqual(['Carol']);
        expect(cycle.members.alice.trials).toBe(1);
        expect(cycle.members.carol).toBeUndefined();
    });

    test('a later roster replaces an earlier one for the same trial', () => {
        const one = sessionContribution(session([[player('Alice')]]));
        const two = sessionContribution(session([[player('Alice')]], LATER));
        let cycle = accrueTrial(emptyLedgerCycle(WEEK, 'g'), one, {
            participation: { badger: { names: ['Alice'], source: 'signup', at: WEEK } },
        });
        cycle = accrueTrial(cycle, two, {
            participation: { badger: { names: ['Alice', 'Bob'], source: 'signup', at: WEEK + 1 } },
        });

        expect(cycle.participation.badger.names).toEqual(['Alice', 'Bob']);
    });

    test('the freshest spelling of a name wins', () => {
        const one = sessionContribution(session([[player('alice', { damage: 1 })]]));
        const two = sessionContribution(session([[player('Alice', { damage: 1 })]], LATER));
        const cycle = accrueTrial(accrueTrial(emptyLedgerCycle(WEEK, 'g'), one), two);
        expect(cycle.members.alice.name).toBe('Alice');
    });
});

describe('one trial is folded once, whatever restarts around it', () => {
    /**
     * A contribution for Trial Badger off one snapshot.
     * @param {Array<Object>} players - Snapshot rows
     * @param {Object} [overrides] - Session fields
     * @param {string} [basis] - `game` to mark the snapshot reconciled
     * @returns {Object} The contribution
     */
    function badger(players, overrides = {}, basis = null) {
        const finished = session([players], { startedBy: 'trial-fight', ...overrides });
        if (basis) finished.snapshots[finished.snapshots.length - 1].basis = basis;
        return sessionContribution(finished, { encounter: 'badger' });
    }

    test('a contribution says whose figures it carries and whether it armed itself', () => {
        expect(badger([player('Alice')])).toMatchObject({ basis: 'stream', automatic: true });
        expect(badger([player('Alice')], { startedBy: 'button' }, 'game')).toMatchObject({
            basis: 'game',
            automatic: false,
        });
    });

    test('a second session over the same finished encounter is not a second trial', () => {
        // B1: a session re-opened over the ended trial snapshots the same
        // cumulative breakdown under a new start time
        const first = badger([player('Alice', { damage: 900 }), player('Bob', { damage: 100 })]);
        const again = badger([player('Alice', { damage: 900 }), player('Bob', { damage: 100 })], {
            startedAt: WEEK + 4_000_000,
        });

        const once = accrueTrial(emptyLedgerCycle(WEEK, 'g'), first);
        expect(accrueTrial(once, again)).toBe(once);
        expect(once.members.alice).toMatchObject({ trials: 1, damage: 900 });
    });

    test('different encounters in one cycle are different trials', () => {
        const cycle = accrueTrial(
            accrueTrial(emptyLedgerCycle(WEEK, 'g'), badger([player('Alice', { damage: 900 })])),
            sessionContribution(session([[player('Alice', { damage: 300 })]], { startedAt: WEEK + 9 }), {
                encounter: 'swarm',
            })
        );
        expect(cycle.trials).toHaveLength(2);
        expect(cycle.members.alice).toMatchObject({ trials: 2, damage: 1200 });
    });

    test('the game’s totals replace the stream’s estimate for the same trial rather than adding to it', () => {
        const stream = badger([player('Alice', { damage: 900, deaths: 1 }), player('Bob', { damage: 100 })]);
        const game = badger(
            [
                player('Alice', { damage: 1000, deaths: 1 }),
                player('Bob', { damage: 50 }),
                player('Carol', { damage: 20 }),
            ],
            {},
            'game'
        );

        const cycle = accrueTrial(accrueTrial(emptyLedgerCycle(WEEK, 'g'), stream), game);

        expect(cycle.trials).toHaveLength(1);
        expect(cycle.trials[0]).toMatchObject({ basis: 'game', totals: { damage: 1070, members: 3 } });
        expect(cycle.members.alice).toMatchObject({ trials: 1, damage: 1000, deaths: 1, seconds: 15 });
        expect(cycle.members.bob).toMatchObject({ trials: 1, damage: 50 });
        expect(cycle.members.carol).toMatchObject({ trials: 1, damage: 20 });
    });

    test('the stream never replaces the game’s totals, and the game’s totals fold once', () => {
        const game = badger([player('Alice', { damage: 1000 })], {}, 'game');
        const once = accrueTrial(emptyLedgerCycle(WEEK, 'g'), game);

        // The stats message is re-sent whenever the game's Stats panel opens
        expect(accrueTrial(once, game)).toBe(once);
        expect(accrueTrial(once, badger([player('Alice', { damage: 5000 })], { startedAt: WEEK + 9 }))).toBe(once);
    });

    test('a fuller stream reading of the same encounter replaces a partial one', () => {
        const partial = badger([player('Alice', { damage: 400 }), player('Ghost', { damage: 10 })]);
        const fuller = badger([player('Alice', { damage: 1500 })], { startedAt: WEEK + 9 });

        const cycle = accrueTrial(accrueTrial(emptyLedgerCycle(WEEK, 'g'), partial), fuller);

        expect(cycle.trials).toHaveLength(1);
        expect(cycle.members.alice).toMatchObject({ trials: 1, damage: 1500 });
        // Named only by the reading that was replaced
        expect(cycle.members.ghost).toBeUndefined();
    });

    test('an archived entry with no per-member figures is never taken back out', () => {
        const archived = {
            ...emptyLedgerCycle(WEEK, 'g'),
            trials: [{ trialId: 'old', encounter: 'badger', totals: { damage: 900 } }],
            members: { alice: { name: 'Alice', trials: 1, damage: 900 } },
        };
        expect(accrueTrial(archived, badger([player('Alice', { damage: 1000 })], {}, 'game'))).toBe(archived);
    });
});

describe('foldLedgerCycles', () => {
    /**
     * @param {number} weekStart - Which cycle
     * @param {Array<Array<Object>>} trials - Player rows per trial
     * @returns {Object} A cycle with those trials folded in
     */
    function cycleOf(weekStart, trials) {
        let cycle = emptyLedgerCycle(weekStart, 'g');
        trials.forEach((players, index) => {
            cycle = accrueTrial(
                cycle,
                sessionContribution(
                    session([players], {
                        weekStart,
                        startedAt: weekStart + index,
                        endedAt: weekStart + (index + 1) * 7_200_000,
                    })
                )
            );
        });
        return cycle;
    }

    test('shares are of the window, not an average of stored shares', () => {
        // One trial where Alice did 30% of 1,000, one where she did 10% of
        // 9,000. Averaging the stored shares would say 20%; the truth is 12%.
        const cycles = [
            cycleOf(WEEK, [[player('Alice', { damage: 300 }), player('Bob', { damage: 700 })]]),
            cycleOf(WEEK + 604_800_000, [[player('Alice', { damage: 900 }), player('Bob', { damage: 8100 })]]),
        ];

        const folded = foldLedgerCycles(cycles);
        const alice = folded.rows.find((row) => row.name === 'Alice');
        expect(alice.damage).toBe(1200);
        expect(alice.damageShare).toBeCloseTo(1200 / 10_000, 6);
        expect(folded.trialsRun).toBe(2);
        expect(alice.attendance).toBe(1);
    });

    test('a rostered member the watched trial never named is unknown, not absent', () => {
        // The guild runs several trials at once and this client watched one of
        // them. Carol was very likely in another boss fight; nothing here saw
        // it either way, and "not in the fight I watched" is not absence.
        const folded = foldLedgerCycles([cycleOf(WEEK, [[player('Alice', { damage: 300 })]])], {
            rosterNames: ['Alice', 'Carol'],
        });

        const carol = folded.rows.find((row) => row.name === 'Carol');
        expect(carol).toMatchObject({
            trials: 0,
            participated: 0,
            observable: 0,
            unknownTrials: 1,
            absent: false,
            noShow: false,
            attendance: null,
            missed: 0,
        });
        expect(carol.damageShare).toBe(0);
        expect(folded.rows.find((row) => row.name === 'Alice')).toMatchObject({
            participated: 1,
            observable: 1,
            unknownTrials: 0,
            absent: false,
            attendance: 1,
        });
    });

    test('with no trials at all nobody is accused of anything', () => {
        const folded = foldLedgerCycles([], { rosterNames: ['Alice'] });
        expect(folded.trialsRun).toBe(0);
        expect(folded.rows[0]).toMatchObject({ noShow: false, absent: false, attendance: null });
    });

    test('a member the signed-up roster puts in an unwatched trial is not absent', () => {
        // Two trials ran; this client watched the Badger only. Carol signed up
        // for the Hedgehog, which the game auto-places her into, so she took
        // part in a trial nothing here could watch.
        let cycle = cycleOf(WEEK, [[player('Alice', { damage: 300 })]]);
        cycle = {
            ...cycle,
            trials: cycle.trials.map((trial) => ({ ...trial, encounter: 'badger' })),
            participation: {
                badger: { names: ['Alice'], source: 'signup', at: WEEK },
                hedgehog: { names: ['Carol'], source: 'signup', at: WEEK },
            },
        };

        const folded = foldLedgerCycles([cycle], { rosterNames: ['Alice', 'Carol', 'Dave'] });
        expect(folded.trialsKnown).toBe(2);

        expect(folded.rows.find((row) => row.name === 'Carol')).toMatchObject({
            participated: 1,
            observable: 2,
            unknownTrials: 0,
            absent: false,
            attendance: 0.5,
        });
        // Dave signed up for neither, and the rosters covered both trials, so
        // this one really is provable absence
        expect(folded.rows.find((row) => row.name === 'Dave')).toMatchObject({
            participated: 0,
            observable: 2,
            absent: true,
            noShow: true,
            attendance: 0,
        });
    });

    test('the server’s per-encounter stats count as participation for an unwatched trial', () => {
        let cycle = cycleOf(WEEK, [[player('Alice', { damage: 300 })]]);
        cycle = {
            ...cycle,
            trials: cycle.trials.map((trial) => ({ ...trial, encounter: 'badger' })),
            participation: { hedgehog: { names: ['Carol'], source: 'stats', at: WEEK } },
        };

        const folded = foldLedgerCycles([cycle], { rosterNames: ['Alice', 'Carol'] });
        const carol = folded.rows.find((row) => row.name === 'Carol');
        expect(carol.participated).toBe(1);
        expect(carol.absent).toBe(false);
        // The Badger was watched but no roster for it arrived, so whether Carol
        // was in that one as well is still not knowable
        expect(carol.observable).toBe(1);
        expect(carol.unknownTrials).toBe(1);
    });

    test('a member seen in a watched fight counts even when the sign-up list missed them', () => {
        let cycle = cycleOf(WEEK, [[player('Alice', { damage: 300 }), player('Bob', { damage: 100 })]]);
        cycle = {
            ...cycle,
            trials: cycle.trials.map((trial) => ({ ...trial, encounter: 'badger' })),
            participation: { badger: { names: ['Alice'], source: 'signup', at: WEEK } },
        };

        const bob = foldLedgerCycles([cycle], { rosterNames: ['Alice', 'Bob'] }).rows.find((row) => row.name === 'Bob');
        expect(bob).toMatchObject({ participated: 1, observable: 1, absent: false, attendance: 1 });
    });

    test('an archived cycle from before participation was recorded is not retro-judged', () => {
        // Two watched trials, Bob in one of them. Nothing in this record says
        // which trials the guild ran or who signed up for them, so the trial
        // Bob was not in cannot be charged against him.
        const cycle = cycleOf(WEEK, [
            [player('Alice', { damage: 300 }), player('Bob', { damage: 100 })],
            [player('Alice', { damage: 300 })],
        ]);

        const folded = foldLedgerCycles([cycle]);
        expect(folded.trialsRun).toBe(2);
        expect(folded.rows.find((row) => row.name === 'Bob')).toMatchObject({
            trials: 1,
            participated: 1,
            observable: 1,
            unknownTrials: 1,
            absent: false,
            attendance: 1,
        });
    });

    test('on the test server, where anybody in the guild may take part, only the fights before a member joined are left out', () => {
        const fight = (at) => ({
            ...cycleOf(WEEK, [[player('Alice', { damage: 300 })]]),
            participation: { badger: { names: ['Alice'], source: 'signup', at } },
            cycleAt: at,
            trials: [{ trialId: `t${at}`, encounter: 'badger', cycleAt: at, memberKeys: ['alice'] }],
        });
        const DAY = 86_400_000;
        const joinedAt = new Map([['new', WEEK + 1.5 * DAY]]);
        const rows = foldLedgerCycles([fight(WEEK + DAY), fight(WEEK + 2 * DAY)], {
            rosterNames: ['New'],
            joinedAt,
            perCycle: true,
        }).rows;
        expect(rows.find((row) => row.name === 'New')).toMatchObject({ observable: 1, missed: 1, absent: true });
    });

    test('a member measured by nothing gets a null share rather than a zero', () => {
        const folded = foldLedgerCycles([cycleOf(WEEK, [[player('Alice', { damage: 0 })]])]);
        expect(folded.rows[0].damageShare).toBeNull();
    });
});

describe('ledgerTotalsRow', () => {
    test('sums the raw figures and reads every share as 100%', () => {
        const rows = [
            { name: 'Alice', trials: 2, damage: 300, healing: 0, damageTaken: 50, deaths: 1 },
            { name: 'Bob', trials: 1, damage: 700, healing: 200, damageTaken: 150, deaths: 0 },
        ];

        const totals = ledgerTotalsRow(rows, 3);
        expect(totals).toMatchObject({
            name: 'Total',
            trials: 3,
            damage: 1000,
            damageShare: 1,
            healing: 200,
            healingShare: 1,
            damageTaken: 200,
            tankShare: 1,
            deaths: 1,
            attendance: null,
            isTotal: true,
        });
    });

    test('a figure nothing measured stays a null share rather than a fake 100%', () => {
        const totals = ledgerTotalsRow([{ name: 'Alice', trials: 1, damage: 0, healing: 0, damageTaken: 0 }], 1);
        expect(totals.damageShare).toBeNull();
        expect(totals.healingShare).toBeNull();
        expect(totals.tankShare).toBeNull();
    });

    test('nothing to sum is nothing to show', () => {
        expect(ledgerTotalsRow([], 0)).toBeNull();
        expect(ledgerTotalsRow(null, 0)).toBeNull();
    });
});

describe('sortLedgerRows', () => {
    const rows = [
        { name: 'Alice', damageShare: 0.5, trials: 2 },
        { name: 'Bob', damageShare: null, trials: 1 },
        { name: 'Carol', damageShare: 0.9, trials: 3 },
    ];

    test('descending puts the biggest first and the unmeasured last', () => {
        expect(sortLedgerRows(rows, 'damageShare', 'desc').map((row) => row.name)).toEqual(['Carol', 'Alice', 'Bob']);
    });

    test('ascending keeps the unmeasured last too — a blank is not a small number', () => {
        expect(sortLedgerRows(rows, 'damageShare', 'asc').map((row) => row.name)).toEqual(['Alice', 'Carol', 'Bob']);
    });

    test('names sort as text', () => {
        expect(sortLedgerRows(rows, 'name', 'asc').map((row) => row.name)).toEqual(['Alice', 'Bob', 'Carol']);
    });
});

describe('observedCoverage', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const WEEK_MS = 7 * DAY;
    const HOUR = 3_600_000;

    describe('live: one cycle a week', () => {
        const now = Date.parse('2026-08-23T12:00:00Z');
        const thisWeek = trialWeekStart(now);
        const week = (back, trials = [{ trialId: `w${back}` }]) => ({ weekStart: thisWeek - back * WEEK_MS, trials });

        test('a ledger checked and found empty charges no cycle as missed', () => {
            const coverage = observedCoverage([], { window: 4, now, daily: false, first: null });
            expect(coverage.expected).toBe(0);
            expect(coverage.missed).toBe(0);
        });

        test('four weeks ran in the window and three were recorded: 3 of 4', () => {
            const cycles = [week(4), week(3), week(1)];
            expect(observedCoverage(cycles, { window: 4, now, daily: false })).toEqual({
                watched: 3,
                expected: 4,
                unknown: 0,
                missed: 1,
                inProgress: true,
                daily: false,
                fraction: 0.75,
            });
        });

        test('weeks before the first record are neither expected nor missed', () => {
            const first = thisWeek - 2 * WEEK_MS;
            const cycles = [week(2), week(1)];
            expect(observedCoverage(cycles, { window: 12, now, daily: false, first })).toMatchObject({
                watched: 2,
                expected: 2,
                missed: 0,
            });
            // The first week counts whole: a mid-week first record still opens its week
            expect(
                observedCoverage([week(1)], { window: 12, now, daily: false, first: first + 3 * DAY })
            ).toMatchObject({ watched: 1, expected: 2, missed: 1 });
        });

        test('the week in progress is left out even when its fight was seen', () => {
            const coverage = observedCoverage([week(1), week(0)], { window: 1, now, daily: false });
            expect(coverage).toMatchObject({ watched: 1, expected: 1, inProgress: true, fraction: 1 });
        });

        test('a week holding two trials is still one cycle', () => {
            const cycles = [week(1, [{ trialId: 'a' }, { trialId: 'b' }])];
            expect(observedCoverage(cycles, { window: 2, now, daily: false })).toMatchObject({
                watched: 1,
                expected: 2,
            });
        });

        test('a record with no trials in it is not a watched cycle', () => {
            const coverage = observedCoverage([week(1, [])], { window: 1, now, daily: false });
            expect(coverage).toMatchObject({ watched: 0, expected: 1, missed: 1 });
        });

        test('with no count, the window runs from the oldest record', () => {
            const coverage = observedCoverage([week(5), week(2)], { window: null, now, daily: false });
            expect(coverage).toMatchObject({ watched: 2, expected: 5, missed: 3, inProgress: true });
        });

        test('a window that is only the week in progress has nothing to measure', () => {
            expect(observedCoverage([week(0)], { window: null, now, daily: false })).toEqual({
                watched: 0,
                expected: 0,
                unknown: 0,
                missed: 0,
                inProgress: true,
                daily: false,
                fraction: null,
            });
        });
    });

    describe('test server: one cycle a day, combat at 22:00 UTC', () => {
        const today = Date.parse('2026-08-23T00:00:00Z');
        const fight = (daysBack, at = 22 * HOUR + 17_000) => ({
            trialId: `d${daysBack}`,
            cycleAt: today - daysBack * DAY + at,
        });

        test('a day with no record in the window counts as missed', () => {
            const now = today + 12 * HOUR;
            const cycles = [{ weekStart: 0, trials: [fight(4), fight(3), fight(1)] }];
            expect(observedCoverage(cycles, { window: 4, now, daily: true })).toMatchObject({
                watched: 3,
                expected: 4,
                missed: 1,
                inProgress: false,
            });
        });

        test('the cycle is running from its skilling hour to the end of its combat hour', () => {
            const cycles = [{ weekStart: 0, trials: [fight(1), fight(0)] }];
            for (const hour of [21.5, 22.5]) {
                expect(observedCoverage(cycles, { window: 2, now: today + hour * HOUR, daily: true })).toMatchObject({
                    watched: 1,
                    expected: 2,
                    inProgress: true,
                });
            }
            expect(observedCoverage(cycles, { window: 2, now: today + 23.5 * HOUR, daily: true })).toMatchObject({
                watched: 2,
                expected: 2,
                inProgress: false,
            });
        });

        test('a trial placed only by when it was recorded lands on its own day', () => {
            const late = { trialId: 'late', at: today - DAY + 22 * HOUR + 55 * 60_000 };
            const coverage = observedCoverage([{ weekStart: 0, trials: [late] }], {
                window: 1,
                now: today + 12 * HOUR,
                daily: true,
            });
            expect(coverage).toMatchObject({ watched: 1, expected: 1 });
        });

        test('an unsplit record holding several days counts each of them', () => {
            const cycles = [{ weekStart: 0, trials: [fight(3), fight(2), fight(2, 22 * HOUR + 60_000)] }];
            expect(observedCoverage(cycles, { window: 3, now: today + 12 * HOUR, daily: true })).toMatchObject({
                watched: 2,
                expected: 3,
            });
        });

        test('the server is the default for which schedule applies', () => {
            server.test = true;
            expect(observedCoverage([], { window: 3, now: today + 12 * HOUR }).daily).toBe(true);
            server.test = false;
            expect(observedCoverage([], { window: 3, now: today + 12 * HOUR }).daily).toBe(false);
        });
    });

    test('no cycles and no window is no fraction rather than zero', () => {
        expect(observedCoverage([]).fraction).toBeNull();
    });
});

describe('signupParticipation', () => {
    test('every member’s two sign-ups become a per-trial roster', () => {
        const members = [
            buildGuildMember({
                characterID: 1,
                name: 'Alice',
                signupWeekStartAt: 'W',
                signedUpSkillingTrialHrid: '/guild_trials/milking',
                signedUpCombatTrialHrid: '/guild_trials/badger',
            }),
            buildGuildMember({
                characterID: 2,
                name: 'Carol',
                signupWeekStartAt: 'W',
                signedUpSkillingTrialHrid: '/guild_trials/milking',
                signedUpCombatTrialHrid: '/guild_trials/hedgehog',
            }),
            // Last week's sign-up, which says nothing about this week
            buildGuildMember({
                characterID: 3,
                name: 'Stale',
                signupWeekStartAt: 'V',
                signedUpCombatTrialHrid: '/guild_trials/badger',
            }),
        ];

        const participation = signupParticipation(members, { currentWeek: 'W', at: 5 });
        expect(Object.keys(participation).sort()).toEqual(['badger', 'hedgehog', 'milking']);
        expect(participation.milking).toEqual({ names: ['Alice', 'Carol'], source: 'signup', at: 5 });
        expect(participation.badger.names).toEqual(['Alice']);
    });

    test('no sign-ups at all is no participation rather than an empty roster', () => {
        expect(signupParticipation([], { currentWeek: 'W' })).toEqual({});
    });
});

describe('ledgerCsvRows', () => {
    test('says how many cycles could not be read, zero when none', () => {
        const row = { name: 'A', damage: 0, healing: 0, damageTaken: 0, manaSpent: 0, starvedMs: 0, lowManaMs: 0 };
        expect(ledgerCsvRows([row], 1, 2)[0].unreadCycles).toBe(2);
        expect(ledgerCsvRows([row], 1)[0].unreadCycles).toBe(0);
        expect(LEDGER_CSV_COLUMNS.map((c) => c.key)).toContain('unreadCycles');
    });

    test('carries raw numbers and turns milliseconds into seconds', () => {
        const [row] = ledgerCsvRows(
            [
                {
                    name: 'Alice',
                    trials: 2,
                    missed: 1,
                    attendance: 2 / 3,
                    damage: 1234.6,
                    damageShare: 0.4,
                    healing: 10,
                    healingShare: null,
                    damageTaken: 5,
                    tankShare: 0.1,
                    deaths: 1,
                    manaSpent: 90,
                    starvedMs: 90_000,
                    lowManaMs: 30_000,
                    noShow: false,
                    absent: false,
                    participated: 2,
                    observable: 3,
                    unknownTrials: 1,
                },
            ],
            3
        );

        expect(row).toMatchObject({ trialsRun: 3, damage: 1235, starvedSeconds: 90, lowManaSeconds: 30 });
        expect(row.healingShare).toBeNull();
        expect(LEDGER_CSV_COLUMNS.every((column) => column.key in row)).toBe(true);
    });
});

describe('the ledger on disk', () => {
    test('a fold filed under a later week writes that week’s record, and leaves the session’s week alone', async () => {
        const NEXT = WEEK + 7 * 86_400_000;
        await recordFinishedTrial({
            session: session([[player('Alice', { damage: 900 })]]),
            guildName: 'g',
            encounter: 'badger',
        });
        const lastWeek = structuredClone(disk.store[ledgerCycleKey('g', WEEK)]);

        const written = await recordFinishedTrial({
            session: session([[player('Alice', { damage: 400 })]], { startedAt: NEXT - 300_000, endedAt: NEXT + 1 }),
            guildName: 'g',
            encounter: 'badger',
            weekStart: NEXT,
        });

        expect(written).toMatchObject({ weekStart: NEXT, trialId: `${NEXT}:${NEXT - 300_000}` });
        expect(disk.store[ledgerCycleKey('g', WEEK)]).toEqual(lastWeek);
        expect(disk.store[ledgerCycleKey('g', NEXT)]).toMatchObject({
            weekStart: NEXT,
            trials: [{ encounter: 'badger' }],
        });
    });

    test('a finished session writes exactly one cycle record, and reads back', async () => {
        const written = await recordFinishedTrial({
            session: session([[player('Alice', { damage: 900 }), player('Bob', { damage: 100 })]]),
            guildName: 'Nine Lives',
            characterId: 7,
            encounter: 'Chameleon',
            tier: 5,
        });

        expect(written).not.toBeNull();
        expect(Object.keys(disk.store)).toEqual([ledgerCycleKey('Nine Lives', WEEK)]);

        const cycles = await loadLedgerCycles('Nine Lives', 7);
        expect(cycles).toHaveLength(1);
        expect(cycles[0].members.alice.damage).toBe(900);
        expect(cycles[0].trials[0]).toMatchObject({ encounter: 'Chameleon', tier: 5 });
    });

    test('the same session recorded twice is folded once', async () => {
        const finished = session([[player('Alice', { damage: 900 })]]);
        await recordFinishedTrial({ session: finished, guildName: 'g' });
        const second = await recordFinishedTrial({ session: finished, guildName: 'g' });

        expect(second).toBeNull();
        const [cycle] = await loadLedgerCycles('g');
        expect(cycle.members.alice.trials).toBe(1);
    });

    test('repeated stop and start over one ended trial folds it once, and the game’s totals then correct it', async () => {
        // B1 end to end: every restart over the finished trial is a new
        // session start re-reading the same cumulative breakdown
        for (let pass = 0; pass < 5; pass += 1) {
            await recordFinishedTrial({
                session: session([[player('Alice', { damage: 900 }), player('Bob', { damage: 100 })]], {
                    startedAt: WEEK + 1000 + pass * 15_000,
                    startedBy: 'trial-fight',
                }),
                guildName: 'g',
                encounter: 'badger',
            });
        }
        let [cycle] = await loadLedgerCycles('g');
        expect(cycle.trials).toHaveLength(1);
        expect(cycle.members.alice).toMatchObject({ trials: 1, damage: 900 });

        const reconciled = session([[player('Alice', { damage: 1200 }), player('Bob', { damage: 80 })]], {
            startedBy: 'trial-fight',
        });
        reconciled.snapshots[0].basis = 'game';
        expect(await recordFinishedTrial({ session: reconciled, guildName: 'g', encounter: 'badger' })).not.toBeNull();
        expect(await recordFinishedTrial({ session: reconciled, guildName: 'g', encounter: 'badger' })).toBeNull();

        [cycle] = await loadLedgerCycles('g');
        expect(cycle.trials).toHaveLength(1);
        expect(cycle.trials[0].basis).toBe('game');
        expect(cycle.members.alice).toMatchObject({ trials: 1, damage: 1200 });
        expect(cycle.members.bob).toMatchObject({ trials: 1, damage: 80 });
    });

    test('a trial another tab folds into the cycle while this one is writing is kept', async () => {
        // Two alts of one guild in two tabs, each in one of the two combat trials, both ending on the hour
        const key = ledgerCycleKey('g', WEEK);
        disk.beforeSet = () => {
            const other = sessionContribution(session([[player('Bob', { damage: 400 })]], { startedAt: WEEK + 2000 }), {
                encounter: 'swarm',
            });
            disk.store[key] = accrueTrial(emptyLedgerCycle(WEEK, 'g'), other);
        };
        await recordFinishedTrial({
            session: session([[player('Alice', { damage: 900 })]]),
            guildName: 'g',
            encounter: 'badger',
        });

        const [cycle] = await loadLedgerCycles('g');
        expect(cycle.trials.map((trial) => trial.encounter).sort()).toEqual(['badger', 'swarm']);
        expect(cycle.members.alice).toMatchObject({ trials: 1, damage: 900 });
        expect(cycle.members.bob).toMatchObject({ trials: 1, damage: 400 });
    });

    test('two guilds in one tab never read each other back', async () => {
        await recordFinishedTrial({ session: session([[player('Alice', { damage: 5 })]]), guildName: 'First' });
        await recordFinishedTrial({ session: session([[player('Bob', { damage: 5 })]]), guildName: 'Second' });

        expect((await loadLedgerCycles('First'))[0].members).toHaveProperty('alice');
        expect((await loadLedgerCycles('First'))[0].members).not.toHaveProperty('bob');
    });

    test('the window reads only the most recent cycles', async () => {
        const first = trialWeekStart(WEEK);
        for (let index = 0; index < 5; index += 1) {
            const weekStart = first + index * 604_800_000;
            await recordFinishedTrial({
                session: session([[player('Alice', { damage: 1 })]], { weekStart, startedAt: weekStart }),
                guildName: 'g',
            });
        }

        // Two weeks that ran, and the one running
        const now = first + 4 * 604_800_000 + 86_400_000;
        expect(await loadLedgerCycles('g', null, { cycles: 2, now })).toHaveLength(3);
        expect(await loadLedgerCycles('g', null, { now })).toHaveLength(5);
    });

    test('cycles past the cap are pruned, oldest first', async () => {
        for (let index = 0; index < MAX_LEDGER_CYCLES + 3; index += 1) {
            const weekStart = WEEK + index * 604_800_000;
            await recordFinishedTrial({
                session: session([[player('Alice', { damage: 1 })]], { weekStart, startedAt: weekStart }),
                guildName: 'g',
            });
        }

        const cycles = await loadLedgerCycles('g');
        expect(cycles).toHaveLength(MAX_LEDGER_CYCLES);
        expect(cycles[0].weekStart).toBe(WEEK + 3 * 604_800_000);
    });

    test('a read that throws costs the table, never the recording', async () => {
        disk.failNextRead = true;
        await expect(
            recordFinishedTrial({ session: session([[player('Alice', { damage: 1 })]]), guildName: 'g' })
        ).resolves.toBeNull();
    });

    test('a failed read of the cycle leaves the stored record alone: nothing is written over it', async () => {
        const first = await recordFinishedTrial({
            session: session([[player('Alice', { damage: 7 })]]),
            guildName: 'g',
        });
        expect(first).not.toBeNull();
        const [key] = Object.keys(disk.store).filter((k) => k.includes('guildTrialLedger'));
        const before = structuredClone(disk.store[key]);
        disk.writes.length = 0;

        disk.failKeys.add(key);
        const second = await recordFinishedTrial({
            session: session([[player('Bob', { damage: 9 })]], { startedAt: WEEK + 5000 }),
            guildName: 'g',
        });
        expect(second).toBeNull();
        expect(disk.writes).toEqual([]);
        expect(disk.store[key]).toEqual(before);

        // The read recovers: the same trial now lands on top of what was there
        disk.failKeys.clear();
        await recordFinishedTrial({
            session: session([[player('Bob', { damage: 9 })]], { startedAt: WEEK + 5000 }),
            guildName: 'g',
        });
        expect(Object.keys(disk.store[key].members)).toEqual(expect.arrayContaining(['alice', 'bob']));
    });

    describe('a finished trial whose cycle cannot be read', () => {
        beforeEach(() => vi.useFakeTimers());
        afterEach(() => {
            vi.useRealTimers();
            disk.failKeys.clear();
        });

        const bob = () => session([[player('Bob', { damage: 9 })]], { startedAt: WEEK + 5000 });
        const cycleKey = async () => {
            await recordFinishedTrial({ session: session([[player('Alice', { damage: 7 })]]), guildName: 'g' });
            return Object.keys(disk.store).find((k) => k.includes('guildTrialLedger'));
        };

        test('lands when a later read recovers, on top of what was stored', async () => {
            const key = await cycleKey();
            disk.failKeys.add(key);
            const result = recordFinishedTrial({ session: bob(), guildName: 'g', retry: true });
            await vi.advanceTimersByTimeAsync(LEDGER_READ_RETRY_MS[0]);
            expect(disk.store[key].members.bob).toBeUndefined();
            disk.failKeys.clear();
            await vi.advanceTimersByTimeAsync(LEDGER_READ_RETRY_MS[1]);
            await expect(result).resolves.not.toBeNull();
            expect(Object.keys(disk.store[key].members)).toEqual(expect.arrayContaining(['alice', 'bob']));
        });

        test('is given up with nothing written once every read has failed', async () => {
            const key = await cycleKey();
            const before = structuredClone(disk.store[key]);
            disk.writes.length = 0;
            disk.failKeys.add(key);
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const result = recordFinishedTrial({ session: bob(), guildName: 'g', retry: true });
            await vi.advanceTimersByTimeAsync(LEDGER_READ_RETRY_MS.reduce((sum, ms) => sum + ms, 0));
            await expect(result).resolves.toBeNull();
            expect(disk.writes).toEqual([]);
            expect(disk.store[key]).toEqual(before);
            expect(error).toHaveBeenCalled();
            error.mockRestore();
            warn.mockRestore();
        });

        test('the ledger turned off during the wait gives it up, though the read would now work', async () => {
            const key = await cycleKey();
            disk.failKeys.add(key);
            let wanted = true;
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const result = recordFinishedTrial({
                session: bob(),
                guildName: 'g',
                retry: true,
                stillWanted: () => wanted,
            });
            await vi.advanceTimersByTimeAsync(0);
            wanted = false;
            disk.failKeys.clear();
            await vi.advanceTimersByTimeAsync(LEDGER_READ_RETRY_MS[0]);
            await expect(result).resolves.toBeNull();
            expect(disk.store[key].members.bob).toBeUndefined();
            warn.mockRestore();
        });

        test('a fold queued behind the wait gives up too, when the ledger was turned off meanwhile', async () => {
            const key = await cycleKey();
            disk.failKeys.add(key);
            let wanted = true;
            const stillWanted = () => wanted;
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            const waiting = recordFinishedTrial({ session: bob(), guildName: 'g', retry: true, stillWanted });
            const queued = recordFinishedTrial({
                session: session([[player('Carol', { damage: 3 })]], { startedAt: WEEK + 6000 }),
                guildName: 'g',
                stillWanted,
            });
            await vi.advanceTimersByTimeAsync(0);
            wanted = false;
            disk.failKeys.clear();
            await vi.advanceTimersByTimeAsync(LEDGER_READ_RETRY_MS[0]);
            await expect(waiting).resolves.toBeNull();
            await expect(queued).resolves.toBeNull();
            expect(disk.store[key].members.carol).toBeUndefined();
            warn.mockRestore();
            error.mockRestore();
        });

        test('turned off while the read is out, nothing is written', async () => {
            const key = await cycleKey();
            disk.writes.length = 0;
            let asks = 0;
            // True for the turn's own check, false from the check before the write
            const stillWanted = () => asks++ < 1;
            await expect(recordFinishedTrial({ session: bob(), guildName: 'g', stillWanted })).resolves.toBeNull();
            expect(asks).toBe(2);
            expect(disk.writes).toEqual([]);
            expect(disk.store[key].members.bob).toBeUndefined();
        });

        test('without retry it still answers at once', async () => {
            const key = await cycleKey();
            disk.failKeys.add(key);
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            await expect(recordFinishedTrial({ session: bob(), guildName: 'g' })).resolves.toBeNull();
            error.mockRestore();
        });
    });

    describe('a ledger whose keys cannot be listed', () => {
        afterEach(() => {
            disk.failListing = false;
        });

        test('says so, rather than reading as an empty ledger', async () => {
            await recordFinishedTrial({ session: session([[player('Alice', { damage: 7 })]]), guildName: 'g' });
            disk.failListing = true;
            await expect(loadLedgerCyclesDetailed('g')).resolves.toEqual({
                cycles: [],
                unreadWeeks: [],
                listingFailed: true,
            });
            await expect(loadLedgerFirstRecordDetailed('g')).resolves.toEqual({
                first: null,
                unreadWeeks: [],
                listingFailed: true,
            });
        });

        test('an empty ledger that lists fine is not a failure', async () => {
            await expect(loadLedgerCyclesDetailed('nobody')).resolves.toMatchObject({
                cycles: [],
                listingFailed: false,
            });
            await expect(loadLedgerFirstRecordDetailed('nobody')).resolves.toMatchObject({
                first: null,
                listingFailed: false,
            });
        });
    });

    test('two different trials finishing close together do not clobber each other', async () => {
        // `_accrue` in the recorder is fire-and-forget, so two calls for the
        // same cycle — a manual stop racing the idle watcher, or one trial
        // ending just as another one closes out — can genuinely overlap: both
        // read the cycle before either has written it back. Different
        // `startedAt` (the trialId) mimics two distinct trials in one week.
        const first = recordFinishedTrial({
            session: session([[player('Alice', { damage: 900 })]], { startedAt: WEEK + 1000 }),
            guildName: 'g',
        });
        const second = recordFinishedTrial({
            session: session([[player('Bob', { damage: 400 })]], { startedAt: WEEK + 2000 }),
            guildName: 'g',
        });

        const [firstResult, secondResult] = await Promise.all([first, second]);
        expect(firstResult).not.toBeNull();
        expect(secondResult).not.toBeNull();

        const [cycle] = await loadLedgerCycles('g');
        expect(cycle.trials).toHaveLength(2);
        expect(cycle.members.alice.damage).toBe(900);
        expect(cycle.members.bob.damage).toBe(400);
    });

    test('clearing takes one guild and leaves the other', async () => {
        await recordFinishedTrial({ session: session([[player('Alice')]]), guildName: 'First' });
        await recordFinishedTrial({ session: session([[player('Bob')]]), guildName: 'Second' });

        expect(await clearLedger('First')).toBe(1);
        expect(await loadLedgerCycles('First')).toHaveLength(0);
        expect(await loadLedgerCycles('Second')).toHaveLength(1);
    });
});

describe('a legacy week record on the test server is trimmed to the window', () => {
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    const WEEK_MS = 7 * DAY;
    const W0 = trialWeekStart(WEEK);

    /**
     * A week record as written before per-member figures: trials carry no `memberFigures`, and the
     * members hold the whole week's tally.
     * @param {number} weekStart - The week
     * @param {Array<number>} days - Day offsets of the cycles that ran
     * @returns {Object} The record
     */
    function legacyWeek(weekStart, days) {
        return {
            ...emptyLedgerCycle(weekStart, 'g'),
            trials: days.map((day) => ({
                trialId: `${weekStart}:${day}`,
                encounter: 'badger',
                at: weekStart + day * DAY + 18 * HOUR,
                cycleAt: weekStart + day * DAY + 17 * HOUR,
                seconds: 60,
                memberKeys: ['alice'],
            })),
            members: { alice: { name: 'Alice', trials: days.length, damage: 100 * days.length } },
        };
    }

    test('a record straddling the window keeps only the trials inside it, and no whole-week totals', async () => {
        server.test = true;
        disk.store[ledgerCycleKey('g', W0)] = legacyWeek(W0, [0, 1]); // fully outside
        disk.store[ledgerCycleKey('g', W0 + WEEK_MS)] = legacyWeek(W0 + WEEK_MS, [4, 5, 6]); // straddles
        disk.store[ledgerCycleKey('g', W0 + 2 * WEEK_MS)] = legacyWeek(W0 + 2 * WEEK_MS, [0, 1]); // fully inside
        const now = W0 + 2 * WEEK_MS + 2 * DAY + 20 * HOUR;

        // Four ran cycles back from Tuesday: Tuesday, Monday, Sunday, Saturday
        const cycles = await loadLedgerCycles('g', null, { cycles: 4, now });
        const anchors = cycles.flatMap((cycle) => cycle.trials.map((trial) => trial.cycleAt));
        expect(anchors).toEqual([
            W0 + WEEK_MS + 5 * DAY + 17 * HOUR,
            W0 + WEEK_MS + 6 * DAY + 17 * HOUR,
            W0 + 2 * WEEK_MS + 17 * HOUR,
            W0 + 2 * WEEK_MS + DAY + 17 * HOUR,
        ]);
        // Nothing of the older trials is counted: the unsplittable record yields no member tallies
        expect(cycles.every((cycle) => Object.keys(cycle.members).length === 0)).toBe(true);
        const { rows, trialsRun } = foldLedgerCycles(cycles);
        expect(trialsRun).toBe(4);
        expect(rows).toEqual([]);
    });

    test('a record fully outside the window is absent and one fully inside is whole', async () => {
        server.test = true;
        disk.store[ledgerCycleKey('g', W0)] = legacyWeek(W0, [0, 1]);
        disk.store[ledgerCycleKey('g', W0 + WEEK_MS)] = legacyWeek(W0 + WEEK_MS, [0, 1]);
        const now = W0 + WEEK_MS + 1 * DAY + 20 * HOUR;

        const cycles = await loadLedgerCycles('g', null, { cycles: 2, now });
        expect(cycles.flatMap((cycle) => cycle.trials.map((trial) => trial.cycleAt))).toEqual([
            W0 + WEEK_MS + 17 * HOUR,
            W0 + WEEK_MS + DAY + 17 * HOUR,
        ]);
    });

    test('a record whose trials carry per-member figures still splits into real tallies', () => {
        server.test = true;
        const week = legacyWeek(W0, [0, 3]);
        for (const trial of week.trials) trial.memberFigures = [{ name: 'Alice', damage: 100 }];
        const split = ledgerCyclesByAnchor([week], { perCycle: true });
        expect(split.map((cycle) => cycle.members.alice.damage)).toEqual([100, 100]);
    });
});
