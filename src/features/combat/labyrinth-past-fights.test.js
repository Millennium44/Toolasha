/**
 * Odds worked out after the fight: no attempt is lost or counted twice however two devices' copies meet, and the run
 * that works them out leaves the rest of the lab alone.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ character: 'char1', sim: null, stored: new Map() }));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => mocks.stored.get(key) ?? fallback,
        tryGet: async (key) =>
            mocks.stored.has(key)
                ? { found: true, value: structuredClone(mocks.stored.get(key)) }
                : { found: false, value: null },
        set: async (key, value) => {
            mocks.stored.set(key, structuredClone(value));
            return true;
        },
        update: async (key, change) => {
            mocks.stored.set(key, structuredClone(change(mocks.stored.get(key) ?? null)));
            return true;
        },
        delete: async (key) => mocks.stored.delete(key),
        getAllKeys: async () => [...mocks.stored.keys()],
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => mocks.character,
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => null,
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => mocks.character,
    requestAdoptionConsent: async () => null,
}));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({ buildGameDataPayload: () => ({}) }));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({ runLabyrinthSimulation: (params) => mocks.sim(params) }));
vi.mock('./labyrinth-sim-cache.js', () => ({ getSimHours: () => 24, getSimStopRule: () => ({ minTrials: 100 }) }));

const { default: recorder, mergeAttempts } = await import('./labyrinth-fight-recorder.js');
const { FINGERPRINT_VERSION } = await import('./labyrinth-fingerprint.js');
const { indexFights, withLaterOdds } = await import('./labyrinth-later-odds.js');
const { judgedThen } = await import('./labyrinth-outcome-log.js');
const { pastFightMethods } = await import('./labyrinth-past-fights.js');
const { countingRules } = await import('./labyrinth-rules.js');

const HRID = '/monsters/siren';
const KEY = `${HRID}@200`;
const START = Date.parse('2026-12-26T00:00:00Z');
const now = {
    server: 'live',
    era: 'constellation',
    gameVersion: 'v1',
    dataVersion: 'd1',
    clientData: { combatMonsterDetailMap: { [HRID]: { hrid: HRID } } },
};
const ruleKey = countingRules(now).keyFor(HRID);
const rules = {
    server: 'live',
    era: 'constellation',
    gameVersion: 'v1',
    dataVersion: 'd1',
    room: ruleKey.split('|')[2],
};
const build = (staminaLevel = 100) => ({
    version: 1,
    playerDTO: { hrid: 'player1', staminaLevel },
    crates: [],
    communityBuffs: {},
    labyrinthCombatBuffs: [],
    fullAbilities: true,
});

/** Fight number `n`, a minute after the one before */
const fight = (n, over = {}) => ({
    recordId: `f${n}`,
    monsterHrid: HRID,
    roomLevel: 200,
    outcome: 'clear',
    cleared: true,
    complete: true,
    playerMaxHp: 500,
    playerHpStart: 500,
    battleStartedAt: START + n * 60_000,
    resolvedAt: START + n * 60_000 + 30_000,
    predicted: null,
    replayInputs: build(),
    rules,
    ...over,
});
const later = (chance, at) => ({ predictedLater: { chance, trials: 100, by: 'b1', at } });

/** Four fights with odds of 50%, two won, then six without, all won; each says what the record made of it */
const pool = (over = () => ({})) =>
    Array.from({ length: 10 }, (_, n) =>
        fight(n, {
            recordJudged: n < 4,
            ...(n < 4 ? { predicted: 0.5, cleared: n < 2, outcome: n < 2 ? 'clear' : 'death' } : {}),
            ...over(n),
        })
    );
const filled = (chance, at) => pool((n) => (n >= 4 ? later(chance, at) : {}));
const bucket = (over = {}) => ({
    monsterHrid: HRID,
    roomLevel: 200,
    attempts: 10,
    clears: 8,
    cohortFingerprintVersion: FINGERPRINT_VERSION,
    fullKitJudged: 4,
    fullKitJudgedClears: 2,
    fullKitExpected: 2,
    fullKitVariance: 1,
    ...over,
});

describe('odds worked out later, after two copies meet', () => {
    const none = { later: 0, judged: 4, expected: 2 };
    test.each([
        [
            'both devices worked them out: the earlier odds, once',
            filled(0.9, 1),
            filled(0.8, 2),
            {},
            { later: 6, judged: 10, expected: 7.4 },
        ],
        ['one device did and the other did not', filled(0.9, 1), pool(), {}, { later: 6, judged: 10, expected: 7.4 }],
        ['an older build wrote its own copy back over them', pool(), pool(), {}, none],
        [
            'the odds of the time reached one copy, and the record, of a fight the other worked out',
            filled(0.9, 1),
            pool((n) => (n === 4 ? { predicted: 0.7, recordJudged: true } : {})),
            { record: { fullKitJudged: 5, fullKitJudgedClears: 3, fullKitExpected: 2.7 } },
            { later: 5, judged: 10, expected: 7.2 },
        ],
        [
            'the record holds no unjudged attempt for each of them',
            filled(0.9, 1),
            pool(),
            { record: { fullKitJudged: 5, fullKitExpected: 2.5 } },
            { later: 0, judged: 5, expected: 2.5 },
        ],
        [
            'the record kept is of the device that fought fewer, and only the other one worked its fight out',
            pool((n) => (n === 9 ? later(0.9, 1) : {})),
            pool(),
            { record: { attempts: 9, clears: 7 } },
            none,
        ],
        [
            'the pool has dropped its oldest fights, and those left say they were not judged',
            filled(0.9, 1),
            pool(),
            { record: { attempts: 12, clears: 10, fullKitJudged: 5, fullKitJudgedClears: 3, fullKitExpected: 2.5 } },
            { later: 6, judged: 11, expected: 7.9 },
        ],
        [
            'fights from before that was noted, where the record judged some',
            filled(0.9, 1).map((one) => ({ ...one, recordJudged: undefined })),
            [],
            {},
            none,
        ],
        ...[4, 5].map((judged) => [
            `one fight says nothing, and the record judged ${judged - 4 ? 'it' : 'others'}: it alone is left out`,
            filled(0.9, 1).map((one) => (one.recordId === 'f4' ? { ...one, recordJudged: undefined } : one)),
            [],
            {
                record: {
                    fullKitJudged: judged,
                    fullKitJudgedClears: judged - 2,
                    fullKitExpected: judged / 2,
                },
            },
            { later: 5, judged: judged + 5, expected: judged / 2 + 4.5 },
        ]),
        [
            'fights from before that was noted, where the record judged none',
            filled(0.9, 1)
                .slice(4)
                .map((one) => ({ ...one, recordJudged: undefined })),
            [],
            {
                record: {
                    fullKitJudged: 0,
                    fullKitJudgedClears: 0,
                    fullKitExpected: 0,
                    fullKitVariance: 0,
                },
            },
            { later: 6, judged: 6, expected: 5.4 },
        ],
        [
            'an older backup of the record came back',
            filled(0.9, 1),
            pool(),
            { record: { attempts: 6, clears: 4 } },
            none,
        ],
        [
            'a fight stamped only afterwards is in no share of the record',
            filled(0.9, 1).map((one) => ({ ...one, rules: { ...rules, inferred: true } })),
            [],
            {},
            none,
        ],
        [
            'a fight of another release with the same numbers is in another share',
            filled(0.9, 1).map((one) => ({ ...one, rules: { ...rules, gameVersion: 'v0' } })),
            [],
            {},
            none,
        ],
        [
            'since a mark: only the fights after it',
            filled(0.9, 1),
            pool(),
            {
                since: START + 7.5 * 60_000,
                part: {
                    attempts: 2,
                    clears: 2,
                    fullKitJudged: 0,
                    fullKitJudgedClears: 0,
                    fullKitExpected: 0,
                    fullKitVariance: 0,
                },
            },
            { later: 2, judged: 2, expected: 1.8 },
        ],
        [
            'since a mark, with fewer in the part than began after it',
            filled(0.9, 1),
            pool(),
            {
                since: START + 7.5 * 60_000,
                part: {
                    attempts: 1,
                    clears: 1,
                    fullKitJudged: 0,
                    fullKitJudgedClears: 0,
                    fullKitExpected: 0,
                    fullKitVariance: 0,
                },
            },
            { later: 0, judged: 0, expected: 0 },
        ],
    ])('%s', (_name, mine, theirs, { record = {}, since = 0, part = null }, want) => {
        const whole = { [KEY]: bucket(record) };
        const totals = part ? { [KEY]: bucket(part) } : whole;
        const before = structuredClone({ whole, totals });
        for (const [a, b] of [
            [mine, theirs],
            [theirs, mine],
        ]) {
            const { entries } = mergeAttempts(a, b);
            const out = withLaterOdds(totals, indexFights(entries, now), { whole, since })[KEY];
            const held = judgedThen(out);
            expect({ later: out.later ?? 0, judged: held.judged, expected: +held.expected.toFixed(6) }).toEqual(want);
            expect([out.attempts, out.clears]).toEqual([totals[KEY].attempts, totals[KEY].clears]);
            // For reading only: nothing is written into the record
            expect({ whole, totals }).toEqual(before);
        }
    });

    test('one sim that speaks for several fights shares its own error among them', () => {
        const out = withLaterOdds({ [KEY]: bucket() }, indexFights(filled(0.9, 1), now))[KEY];
        // The record's 1, six fights at 0.09, and 36 x 0.09 / 100 trials
        expect(out.fullKitVariance).toBeCloseTo(1 + 0.54 + 0.0324, 6);
    });

    test.each([
        ['wounded at the start', { playerHpStart: 200 }],
        ['joined midway', { complete: false }],
        ['without its build', { replayInputs: null }],
        ['whose build is not whole', { replayInputs: { version: 1 } }],
        ['from before fights had an id', { recordId: undefined }],
        ['with an unknown end', { outcome: 'unknown' }],
    ])('a fight %s is left out and counted as lacking', (_name, over) => {
        const room = indexFights([fight(1, over), fight(2)], now).get(KEY);
        expect([room.lacking, room.open.length]).toEqual([2, 1]);
    });
});

describe('simming past fights', () => {
    let host;
    const won = { labyAttemptCount: 200, encounters: 180 };
    const load = async (fights) => {
        mocks.stored.set('labyrinthFightRecorder_char1', fights);
        recorder.forget();
        await recorder.load();
    };
    const filledIds = () =>
        recorder
            .pooled()
            .filter((one) => one.predictedLater)
            .map((one) => one.recordId);

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.setSystemTime(START + 86_400_000);
        mocks.character = 'char1';
        mocks.stored.clear();
        mocks.sim = vi.fn(async () => won);
        host = {
            ...pastFightMethods,
            epoch: 0,
            _outcomesLoaded: true,
            _outcomes: { [KEY]: { ...bucket(), byRules: { [ruleKey]: bucket() } } },
            labyrinthRules: () => now,
            rulesSighting: () => 's',
            simEpoch: () => host.epoch,
            loadOutcomes: async () => {},
            _hiddenSimsWait: () => false,
        };
        // Fights 4 to 6 on one build, 7 to 9 on another
        await load(pool((n) => ({ replayInputs: build(n < 7 ? 100 : 101) })));
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });
    const run = async () => {
        const ended = host.simPastFights();
        await vi.advanceTimersByTimeAsync(30_000);
        return ended;
    };

    test('each build and room is simmed once, on what was saved, and nothing is left to offer', async () => {
        host._outcomesLoaded = false;
        expect(host.pastFights()).toEqual({ open: 0, sims: 0, leftOut: 0, run: null });
        host._outcomesLoaded = true;
        expect(host.pastFights()).toMatchObject({ open: 6, sims: 2, leftOut: 0 });
        expect(await run()).toBe('done');
        expect(mocks.sim.mock.calls.map(([params]) => params.playerDTOs[0].staminaLevel)).toEqual([101, 100]);
        expect(filledIds()).toEqual(['f4', 'f5', 'f6', 'f7', 'f8', 'f9']);
        expect(recorder.pooled()[9]).toMatchObject({ predicted: null, predictedLater: { chance: 0.9, trials: 200 } });
        expect(host.pastFights()).toMatchObject({ open: 0, run: null });
    });

    test.each([
        ['Stop: the sim under way counts and the rest waits', 1, () => host.stopPastFights(), 'stopped', 1, 3],
        ['another character: nothing is written', 2, () => (mocks.character = 'char2'), 'stopped', 2, 0],
        ['the feature is turned off: nothing is written', 2, () => (host.epoch += 1), 'stopped', 2, 0],
        ['a Reset: the fights stay gone and are not simmed', 1, () => recorder.clearRecording(), 'done', 1, 0],
        [
            'a Stop pressed for other sims: this one is run again',
            1,
            () => Promise.reject(new Error('Cancelled')),
            'done',
            3,
            6,
        ],
    ])('while it runs, %s', async (_name, nth, act, ended, sims, kept) => {
        mocks.sim.mockImplementation(async () => {
            if (mocks.sim.mock.calls.length === nth) await act();
            return won;
        });
        expect(await run()).toBe(ended);
        expect(mocks.sim).toHaveBeenCalledTimes(sims);
        expect(filledIds()).toHaveLength(kept);
        // The next press starts from what is left
        if (ended === 'stopped' && kept) {
            expect(await run()).toBe('done');
            expect(filledIds()).toHaveLength(6);
        }
    });

    test.each([
        ['a new fight judged as it was entered', { predicted: 0.3, recordJudged: true }, 1, 7],
        ['a new one that says nothing, beside a judged one', { predicted: null, recordJudged: undefined }, 1, 7],
    ])('older fights given odds keep them after %s', async (_name, over, judged, total) => {
        const older = pool((n) => ({ recordJudged: undefined, replayInputs: build(n < 7 ? 100 : 101) })).slice(4);
        const holds = (attempts, extra) => {
            const one = bucket({ attempts, clears: attempts, fullKitVariance: 0, ...extra });
            host._outcomes = { [KEY]: { ...one, byRules: { [ruleKey]: one } } };
        };
        holds(6, { fullKitJudged: 0, fullKitJudgedClears: 0, fullKitExpected: 0 });
        await load(older);
        expect(await run()).toBe('done');

        await load([...recorder.recordedAttempts(), fight(10, over)]);
        holds(8, { fullKitJudged: judged, fullKitJudgedClears: judged, fullKitExpected: 0.3 });
        const held = judgedThen(host.withLaterOdds({ [KEY]: host._outcomes[KEY] }, now)[KEY]);
        expect([held.judged, +held.expected.toFixed(6)]).toEqual([total, 5.7]);
    });

    test('it gives up after five Stops in a row, and waits while the lab sims for the player', async () => {
        mocks.sim = vi.fn(async () => Promise.reject(new Error('Cancelled')));
        expect(await run()).toBe('stopped');
        expect(mocks.sim).toHaveBeenCalledTimes(5);

        mocks.sim = vi.fn(async () => won);
        let busy = true;
        host._hiddenSimsWait = () => busy;
        const ended = host.simPastFights();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mocks.sim).not.toHaveBeenCalled();
        busy = false;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await ended).toBe('done');
    });

    test('a second tab leaves it to the first', async () => {
        vi.stubGlobal('navigator', { locks: { request: async (_name, _options, callback) => callback(null) } });
        expect(await run()).toBe('elsewhere');
        expect(mocks.sim).not.toHaveBeenCalled();
        expect(host.pastFights().run).toBeNull();
    });
});
