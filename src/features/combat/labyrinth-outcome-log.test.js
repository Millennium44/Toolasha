import { describe, test, expect } from 'vitest';
import {
    outcomeKey,
    readFloorRooms,
    foldFloorOutcomes,
    compareToPrediction,
    binomialTailLikelihood,
    accuracyRows,
    accuracySummary,
    foldRoomResult,
    roomMeasurements,
    accuracyBySubject,
    accuracyReport,
    totalsSince,
    rotateCohortForFingerprint,
    judgeLateEntries,
} from './labyrinth-outcome-log.js';
import { mergeOutcomeDocuments, stampOutcomeUpdates } from './labyrinth-outcomes.js';
import { FINGERPRINT_VERSION } from './labyrinth-fingerprint.js';
import { wilsonInterval } from '../combat-sim/engine/wilson.js';

const grid = (rooms) => [rooms];
const combat = (over = {}) => ({
    monsterHrid: '/monsters/mimic',
    recommendedLevel: 252,
    entryCount: 0,
    isCleared: false,
    ...over,
});

/** A cleared room as the server actually sends it: stripped of its contents */
const clearedRoom = (over = {}) => ({ isCleared: true, entryCount: 0, ...over });

const MIMIC = outcomeKey('/monsters/mimic', 252);

/** Fold one floor state after another, threading the state through */
function foldAll(states, options = {}) {
    let state = { totals: {}, seen: {} };
    for (const rooms of states) {
        state = foldFloorOutcomes(state.totals, state.seen, readFloorRooms(rooms), { scope: 'run|1', ...options });
    }
    return state;
}

describe('readFloorRooms', () => {
    test('returns every room, not just the ones naming a monster', () => {
        // A cleared room names nothing at all, so a reader that filters on
        // monsterHrid cannot see the moment a fight was won
        const rooms = readFloorRooms([[combat(), null, clearedRoom(), { roomType: '/labyrinth_room_types/treasure' }]]);
        expect(rooms).toHaveLength(3);
        expect(rooms[0]).toMatchObject({ coord: '0,0', monsterHrid: '/monsters/mimic', roomLevel: 252 });
        expect(rooms[1]).toMatchObject({ coord: '2,0', monsterHrid: '', isCleared: true });
    });

    test('survives a grid that is not one', () => {
        expect(readFloorRooms(null)).toEqual([]);
        expect(readFloorRooms([null, undefined])).toEqual([]);
    });
});

describe('foldFloorOutcomes', () => {
    test('counts the clear of a room that was stripped when it cleared', () => {
        // The reported bug. Attempts accrued while the monster was there and
        // the win was invisible, so every room read 0 clears in N attempts and
        // the sim could only ever look too optimistic.
        const state = foldAll([
            grid([combat({ entryCount: 1 })]),
            grid([combat({ entryCount: 2 })]),
            grid([clearedRoom()]),
        ]);
        expect(state.totals[MIMIC]).toMatchObject({ attempts: 2, clears: 1, subjectHrid: '/monsters/mimic' });
    });

    test('a stripped room reporting no entries does not restart the count', () => {
        const state = foldAll([grid([combat({ entryCount: 5 })]), grid([clearedRoom()]), grid([clearedRoom()])]);
        expect(state.totals[MIMIC]).toMatchObject({ attempts: 5, clears: 1 });
    });

    test('a win never outruns its own attempt', () => {
        // A genuine first-try win has its entry counted before (or with) the
        // clear, so 1 clear never reads as a rate above 100%
        const state = foldAll([grid([combat({ entryCount: 1 })]), grid([clearedRoom()])]);
        expect(state.totals[MIMIC]).toMatchObject({ attempts: 1, clears: 1 });
    });

    test('a revealed room cleared without ever being entered is not counted', () => {
        // A tile can be cleared without a fight — a shroud, a beacon, a floor
        // skip — and the server marks it isCleared with entryCount still zero.
        // Counting that booked phantom 1/1 clears at levels far above anything
        // the character could actually clear, which dragged the whole record
        // toward "sim too low". The same guard the best-level tracker applies.
        const state = foldAll([grid([combat({ entryCount: 0 })]), grid([clearedRoom()])]);
        expect(state.totals[MIMIC]).toBeUndefined();
    });

    test('a room fought and lost, then shrouded, keeps its losses and gains no clear', () => {
        const lost = [combat({ entryCount: 2 }), combat({ monsterHrid: '/monsters/wark' })];
        const first = foldFloorOutcomes({}, {}, readFloorRooms([lost]), { scope: 'run|1' });
        const shrouded = readFloorRooms([[clearedRoom(), lost[1]]]);
        const second = foldFloorOutcomes(first.totals, first.seen, shrouded, { scope: 'run|1', shroudOnly: true });
        expect(second.totals[MIMIC]).toMatchObject({ attempts: 2, clears: 0 });
        // ...and the next sighting of the same cleared room does not count it late
        const third = foldFloorOutcomes(second.totals, second.seen, shrouded, { scope: 'run|1' });
        expect(third.totals[MIMIC]).toMatchObject({ attempts: 2, clears: 0 });
    });

    test('two rooms clearing in one update with a shroud gone cannot be told apart, so the win stands', () => {
        const before = [combat({ entryCount: 1 }), combat({ monsterHrid: '/monsters/wark' })];
        const first = foldFloorOutcomes({}, {}, readFloorRooms([before]), { scope: 'run|1' });
        const both = readFloorRooms([[clearedRoom(), clearedRoom()]]);
        const second = foldFloorOutcomes(first.totals, first.seen, both, { scope: 'run|1', shroudOnly: true });
        expect(second.totals[MIMIC]).toMatchObject({ attempts: 1, clears: 1 });
    });

    test('the same floor folded twice counts once', () => {
        const rooms = readFloorRooms(grid([combat({ entryCount: 3, isCleared: true })]));
        const first = foldFloorOutcomes({}, {}, rooms, { scope: 'run|1' });
        const second = foldFloorOutcomes(first.totals, first.seen, rooms, { scope: 'run|1' });

        expect(first.totals[MIMIC]).toMatchObject({ attempts: 3, clears: 1 });
        expect(second.totals[MIMIC]).toMatchObject({ attempts: 3, clears: 1 });
        expect(second.changed).toBe(false);
    });

    test('counts attempts as they accrue and the clear once', () => {
        const state = foldAll([
            grid([combat({ entryCount: 1 })]),
            grid([combat({ entryCount: 2 })]),
            grid([combat({ entryCount: 3, isCleared: true })]),
            grid([combat({ entryCount: 3, isCleared: true })]),
        ]);
        expect(state.totals[MIMIC]).toMatchObject({ attempts: 3, clears: 1 });
    });

    test('a room given up on still contributes its attempts', () => {
        // Only counting rooms you finished would quietly drop every fight you
        // walked away from, which is exactly the losing half of the sample
        const state = foldAll([grid([combat({ entryCount: 6, isCleared: false })])]);
        expect(state.totals[MIMIC]).toMatchObject({ attempts: 6, clears: 0 });
    });

    test('a new monster on the same square starts over', () => {
        const state = foldAll([
            grid([combat({ entryCount: 4, isCleared: true })]),
            grid([combat({ monsterHrid: '/monsters/wark', entryCount: 2, isCleared: false })]),
        ]);
        expect(state.totals[outcomeKey('/monsters/wark', 252)]).toMatchObject({ attempts: 2, clears: 0 });
        expect(state.totals[MIMIC]).toMatchObject({ attempts: 4, clears: 1 });
    });

    test('a cleared square on the next floor is not credited to the last one', () => {
        // Coordinates repeat every floor. Without the scope, descending onto a
        // floor whose 0,0 is already cleared would hand a free win to whatever
        // was standing on the previous floor's 0,0.
        const fought = foldFloorOutcomes({}, {}, readFloorRooms(grid([combat({ entryCount: 3 })])), {
            scope: 'run|1',
        });
        const descended = foldFloorOutcomes(fought.totals, fought.seen, readFloorRooms(grid([clearedRoom()])), {
            scope: 'run|2',
        });
        expect(descended.totals[MIMIC]).toMatchObject({ attempts: 3, clears: 0 });
        expect(descended.changed).toBe(false);
    });

    test('reports room state moving even when no fight was counted', () => {
        // Entering a room changes nothing about the record but everything about
        // what the next session must not re-count
        const first = foldFloorOutcomes({}, {}, readFloorRooms(grid([combat({ entryCount: 2 })])), { scope: 'run|1' });
        const same = foldFloorOutcomes(first.totals, first.seen, readFloorRooms(grid([combat({ entryCount: 2 })])), {
            scope: 'run|1',
        });
        expect(same.changed).toBe(false);
        expect(same.seenChanged).toBe(false);

        const revealed = foldFloorOutcomes(
            first.totals,
            first.seen,
            readFloorRooms([[combat({ entryCount: 2 }), { roomType: '/labyrinth_room_types/treasure' }]]),
            { scope: 'run|1' }
        );
        expect(revealed.changed).toBe(false);
        expect(revealed.seenChanged).toBe(true);
    });

    test('drops the previous floor rather than piling every floor up', () => {
        const first = foldFloorOutcomes({}, {}, readFloorRooms(grid([combat({ entryCount: 1 })])), { scope: 'run|1' });
        const second = foldFloorOutcomes(first.totals, first.seen, readFloorRooms(grid([combat()])), {
            scope: 'run|2',
        });
        expect(Object.keys(second.seen)).toEqual(['0,0']);
    });

    test('the same monster at another level is another fight', () => {
        const state = foldAll([[[combat({ entryCount: 1 }), combat({ recommendedLevel: 199, entryCount: 2 })]]]);
        expect(Object.keys(state.totals)).toHaveLength(2);
    });

    test('a skilling room is counted the same way a fight is', () => {
        // Failed by running out of the two minutes rather than by dying, but
        // still a room the calculator gave a chance of clearing
        const state = foldAll([
            grid([{ skillHrid: '/skills/milking', recommendedLevel: 240, entryCount: 2 }]),
            grid([clearedRoom()]),
        ]);
        expect(state.totals[outcomeKey('/skills/milking', 240)]).toMatchObject({
            attempts: 2,
            clears: 1,
            kind: 'skilling',
            subjectHrid: '/skills/milking',
        });
    });

    test('a square that held a skill and now holds a monster starts over', () => {
        const state = foldAll([
            grid([{ skillHrid: '/skills/milking', recommendedLevel: 240, entryCount: 3, isCleared: true }]),
            grid([combat({ entryCount: 1 })]),
        ]);
        expect(state.totals[outcomeKey('/skills/milking', 240)]).toMatchObject({ attempts: 3, clears: 1 });
        expect(state.totals[MIMIC]).toMatchObject({ attempts: 1, clears: 0, kind: 'combat' });
    });
});

describe('foldRoomResult', () => {
    const result = (over = {}) => ({
        subjectHrid: '/skills/milking',
        roomLevel: 240,
        kind: 'skilling',
        cleared: true,
        seconds: 60,
        xp: 12000,
        actions: 20,
        successes: 14,
        doubles: 3,
        predictedSeconds: 55,
        predictedSuccess: 0.72,
        serverSuccess: 0.7,
        ...over,
    });
    const KEY = outcomeKey('/skills/milking', 240);

    test('accumulates rooms, time, experience and actions', () => {
        const totals = foldRoomResult(foldRoomResult({}, result()), result({ seconds: 80, xp: 13000 }));
        expect(totals[KEY]).toMatchObject({ rooms: 2, seconds: 140, xp: 25000, actions: 40, successes: 28 });
    });

    test('a room with nothing in it is not a room', () => {
        expect(foldRoomResult({}, { roomLevel: 240 })).toEqual({});
        expect(foldRoomResult(null, null)).toEqual({});
    });

    test('keeps the entry counting a floor fold already did', () => {
        const folded = foldAll([grid([{ skillHrid: '/skills/milking', recommendedLevel: 240, entryCount: 4 }])]);
        const totals = foldRoomResult(folded.totals, result());
        expect(totals[KEY]).toMatchObject({ attempts: 4, rooms: 1, seconds: 60 });
    });

    test('a room given up on contributes its time but no finished room', () => {
        // A labyrinth room pays only on completion, so an abandoned one is time
        // spent for nothing — dropping it would raise the measured rate every
        // time you walked away from a room
        const totals = foldRoomResult(
            foldRoomResult({}, result({ cleared: true })),
            result({ cleared: false, seconds: 120, xp: 0, actions: 0, successes: 0, doubles: 0 })
        );
        expect(totals[KEY]).toMatchObject({ rooms: 2, seconds: 180, clearedRooms: 1, clearedSeconds: 60 });

        const measured = roomMeasurements(totals[KEY]);
        // 60s to finish a room, but 180s of real time behind the experience
        expect(measured.secondsPerRoom).toBe(60);
        expect(measured.xpPerHour).toBeCloseTo(240_000, 6);
    });

    test('the newest prediction replaces the last, rather than averaging with it', () => {
        // Averaging today's prediction with one made for gear since replaced
        // produces a number nothing ever claimed
        const totals = foldRoomResult(foldRoomResult({}, result()), result({ predictedSuccess: 0.9 }));
        expect(totals[KEY].predictedSuccess).toBe(0.9);
    });
});

describe('roomMeasurements', () => {
    test('turns the running totals into rates', () => {
        const measured = roomMeasurements({
            rooms: 2,
            seconds: 120,
            xp: 24000,
            actions: 40,
            successes: 28,
            doubles: 6,
        });
        // Doubles against successes, not against every action: a double rolls on
        // a success. Counted per action it read about a quarter of the stated
        // rate — a denominator, not a fault, and the loudest thing in the record
        expect(measured).toMatchObject({ rooms: 2, secondsPerRoom: 60, success: 0.7, double: 6 / 28 });
        expect(measured.xpPerHour).toBe(720000);
    });

    test('no successes means no double rate to report, rather than a zero', () => {
        const measured = roomMeasurements({ rooms: 1, seconds: 120, actions: 40, successes: 0, doubles: 0 });
        expect(measured.double).toBeNull();
        expect(measured.success).toBe(0);
    });

    test('says nothing about a room never entered', () => {
        expect(roomMeasurements({ attempts: 9, clears: 0 })).toBeNull();
        expect(roomMeasurements(null)).toBeNull();
    });

    test('a record written before the split reads its old totals as cleared', () => {
        const measured = roomMeasurements({ rooms: 2, seconds: 120, xp: 24000 });
        expect(measured.secondsPerRoom).toBe(60);
        expect(measured.clearedRooms).toBe(2);
    });

    test('no actions means no rate, rather than a rate of zero', () => {
        const measured = roomMeasurements({ rooms: 1, seconds: 90, xp: 0 });
        expect(measured.success).toBeNull();
        expect(measured.xpPerHour).toBeNull();
    });
});

describe('foldFloorOutcomes prediction capture', () => {
    test('stamps the rate the sim was claiming when the fights landed', () => {
        const state = foldAll([grid([combat({ entryCount: 2 })])], { predictedFor: () => 0.244 });
        expect(state.totals[MIMIC].predicted).toBeCloseTo(0.244);
    });

    test('a room with no sim yet keeps whatever was stamped before', () => {
        const first = foldFloorOutcomes({}, {}, readFloorRooms(grid([combat({ entryCount: 1 })])), {
            scope: 'run|1',
            predictedFor: () => 0.3,
        });
        const next = foldFloorOutcomes(first.totals, first.seen, readFloorRooms(grid([combat({ entryCount: 2 })])), {
            scope: 'run|1',
            predictedFor: () => null,
        });
        expect(next.totals[MIMIC]).toMatchObject({ attempts: 2, predicted: 0.3 });
    });

    test('a stripped cleared room is judged against the monster that was there', () => {
        const state = foldAll([grid([combat({ entryCount: 1 })]), grid([clearedRoom()])], {
            predictedFor: (hrid, level) => (hrid === '/monsters/mimic' && level === 252 ? 0.66 : null),
        });
        expect(state.totals[MIMIC]).toMatchObject({ clears: 1, predicted: 0.66 });
    });
});

describe('the fingerprint cohort', () => {
    const cohortBucket = (over = {}) => ({
        monsterHrid: '/monsters/mimic',
        roomLevel: 252,
        attempts: 40,
        clears: 20,
        predicted: 0.5,
        fullKitJudged: 40,
        fullKitJudgedClears: 20,
        fullKitExpected: 20,
        fullKitVariance: 10,
        ...over,
    });

    test('a cohort accumulated under an older fingerprint is retired, not added to', () => {
        // Nothing in these sums can be attributed to one side of the level-up
        // or the other, so the whole cohort goes and a fresh one starts
        const rotated = rotateCohortForFingerprint(cohortBucket());
        expect(rotated.fullKitJudged).toBe(0);
        expect(rotated.fullKitExpected).toBe(0);
        expect(rotated.fullKitVariance).toBe(0);
        expect(rotated.cohortFingerprintVersion).toBe(FINGERPRINT_VERSION);
    });

    test('what was retired is counted, not lost', () => {
        expect(rotateCohortForFingerprint(cohortBucket()).legacyCohortJudged).toBe(40);
    });

    test('the room’s own record survives the migration untouched', () => {
        // attempts/clears are the server's count of what happened in the room
        // and belong to no cohort — the raw win rate is never disturbed
        const rotated = rotateCohortForFingerprint(cohortBucket());
        expect(rotated.attempts).toBe(40);
        expect(rotated.clears).toBe(20);
    });

    test('a bucket already on the current version passes straight through', () => {
        const bucket = cohortBucket({ cohortFingerprintVersion: FINGERPRINT_VERSION });
        expect(rotateCohortForFingerprint(bucket)).toBe(bucket);
    });

    test('rotation is idempotent, so the fold and the read cannot double-retire', () => {
        const once = rotateCohortForFingerprint(cohortBucket());
        const twice = rotateCohortForFingerprint(once);
        expect(twice.legacyCohortJudged).toBe(40);
        expect(twice).toBe(once);
    });

    test('a bucket with nothing accumulated only takes the stamp', () => {
        // Writing four zeros onto every never-simmed room would make it
        // indistinguishable from one whose cohort was retired
        const rotated = rotateCohortForFingerprint({ monsterHrid: '/monsters/mimic', attempts: 3, clears: 1 });
        expect(rotated.fullKitJudged).toBeUndefined();
        expect(rotated.legacyCohortJudged).toBeUndefined();
        expect(rotated.cohortFingerprintVersion).toBe(FINGERPRINT_VERSION);
    });

    test('a room not fought since the migration is still rotated when it is read', () => {
        // It has never been through the fold, so its stored cohort is the old
        // definition's and a headline would otherwise pool it
        const [row] = accuracyRows({ [MIMIC]: cohortBucket() }, { interval: wilsonInterval });
        expect(row.cohort.judged).toBe(0);
        expect(row.legacyCohortJudged).toBe(40);
        // And the record it reports is untouched
        expect(row.attempts).toBe(40);
        expect(row.clears).toBe(20);
    });

    test('the headline reports nothing rather than the pre-migration expectation', () => {
        const rows = accuracyRows({ [MIMIC]: cohortBucket() }, { interval: wilsonInterval });
        const summary = accuracySummary(rows, wilsonInterval);
        expect(summary.cohort.judged).toBe(0);
        // Null, not zero: with nothing judged there is no expectation to quote,
        // which is the same "no cohort yet" the pre-full-kit buckets read as
        expect(summary.cohort.expected).toBeNull();
    });
});

/** What a bucket stores for `judged` attempts that all had the odds `p` when they were fought */
const judgedAt = (judged, clears, p) => ({
    fullKitJudged: judged,
    fullKitJudgedClears: clears,
    fullKitExpected: judged * p,
    fullKitVariance: judged * p * (1 - p),
    cohortFingerprintVersion: FINGERPRINT_VERSION,
});
/** The same as a row carries it */
const cohortAt = (judged, clears, p) => ({ judged, clears, expected: judged * p, variance: judged * p * (1 - p) });

describe('the full-kit cohort', () => {
    test('folds accumulate the cohort only while a prediction was in effect', () => {
        const state = foldAll([grid([combat({ entryCount: 2 })])], { predictedFor: () => 0.25 });
        expect(state.totals[MIMIC]).toMatchObject({ fullKitJudged: 2, fullKitJudgedClears: 0 });
        expect(state.totals[MIMIC].fullKitExpected).toBeCloseTo(0.5, 10);
        expect(state.totals[MIMIC].fullKitVariance).toBeCloseTo(2 * 0.25 * 0.75, 10);
    });

    test('attempts folded with no sim yet stay out of the cohort', () => {
        const state = foldAll([grid([combat({ entryCount: 2 })])]);
        expect(state.totals[MIMIC].fullKitJudged).toBeUndefined();
    });

    test('the sim that made the last prediction is kept with it, in the rules count too, and not guessed', () => {
        const rules = { sighting: 'data', keyFor: () => 'now' };
        const step = (state, entryCount, rate, simVersion) =>
            foldFloorOutcomes(state.totals, state.seen, readFloorRooms(grid([combat({ entryCount })])), {
                scope: 'run|1',
                rules,
                predictedFor: () => rate,
                simVersion,
            });
        const entered = step({ totals: {}, seen: {} }, 0, null, '1.0.0');
        const first = step(entered, 1, 0.2, '1.0.0');
        expect(first.totals[MIMIC]).toMatchObject({ predictedBy: '1.0.0', byRules: { now: { predictedBy: '1.0.0' } } });
        // No prediction, no new claim: the last one keeps its name
        const bare = step(first, 2, null, '1.1.0');
        expect(bare.totals[MIMIC]).toMatchObject({ predicted: 0.2, predictedBy: '1.0.0', fullKitJudged: 1 });
        expect(step(bare, 3, 0.4, '1.1.0').totals[MIMIC]).toMatchObject({ predicted: 0.4, predictedBy: '1.1.0' });
        expect(step(bare, 3, 0.4, null).totals[MIMIC]).not.toHaveProperty('predictedBy');
    });

    test('expected clears are summed at the rate in effect when each fight landed', () => {
        // The stamp is last-write-wins, but the cohort's expectation is not: two
        // fights at 20% and two at 60% owe 1.6 clears, not four at the newest rate
        const first = foldFloorOutcomes({}, {}, readFloorRooms(grid([combat({ entryCount: 2 })])), {
            scope: 'run|1',
            predictedFor: () => 0.2,
        });
        const next = foldFloorOutcomes(first.totals, first.seen, readFloorRooms(grid([combat({ entryCount: 4 })])), {
            scope: 'run|1',
            predictedFor: () => 0.6,
        });
        expect(next.totals[MIMIC].fullKitExpected).toBeCloseTo(2 * 0.2 + 2 * 0.6, 10);
        expect(next.totals[MIMIC].predicted).toBe(0.6);
    });

    test('a bucket without the counters is not judged, whatever rate was last stored with it', () => {
        const rows = accuracyRows(
            {
                [MIMIC]: { monsterHrid: '/monsters/mimic', roomLevel: 252, attempts: 21, clears: 0, predicted: 0.244 },
            },
            { interval: wilsonInterval }
        );
        const summary = accuracySummary(rows, wilsonInterval);
        expect(summary).toMatchObject({ attempts: 21, judged: 0, unjudged: 21, expected: null, contested: 0 });
        expect(summary.cohort).toMatchObject({ judged: 0, expected: null });
    });

    test('a current-model record headlines with its fold-time expectation', () => {
        const state = foldAll([grid([combat({ entryCount: 4, isCleared: true })])], { predictedFor: () => 0.25 });
        const rows = accuracyRows(state.totals, { interval: wilsonInterval });
        const summary = accuracySummary(rows, wilsonInterval);
        expect(summary.cohort.judged).toBe(4);
        expect(summary.cohort.judgedClears).toBe(1);
        expect(summary.cohort.expected).toBeCloseTo(1, 10);
        expect(summary.cohort.legacyExcluded).toBe(0);
        expect(summary.cohort.sd).toBeCloseTo(Math.sqrt(4 * 0.25 * 0.75), 10);
    });

    test('a clear arriving in a later update than its entry is judged once, not twice', () => {
        // The entry raises the count in one floor update; the clear flips in the
        // next with the count unchanged. That is the normal shape of a win, and
        // the cohort used to judge it at both folds — a real record read
        // "expected 3296 over 3927" against 2601 actual fights and called
        // itself 109 sd below the sim.
        const state = foldAll([grid([combat({ entryCount: 3 })]), grid([combat({ entryCount: 3, isCleared: true })])], {
            predictedFor: () => 0.25,
        });
        expect(state.totals[MIMIC]).toMatchObject({ attempts: 3, clears: 1, fullKitJudged: 3, fullKitJudgedClears: 1 });
        expect(state.totals[MIMIC].fullKitExpected).toBeCloseTo(3 * 0.25, 10);
        expect(state.totals[MIMIC].fullKitVariance).toBeCloseTo(3 * 0.25 * 0.75, 10);
    });

    describe('a clear is judged only when its own attempt was', () => {
        // One judged loss on an earlier floor, so the bucket has room for a clear that is not its own
        const RULES = { sighting: 'now', keyFor: () => 'now' };
        const fold = (state, scope, room, rate, rules = null) =>
            foldFloorOutcomes(state.totals, state.seen, readFloorRooms(grid([combat(room)])), {
                scope,
                rules,
                predictedFor: () => rate,
            });
        const oneJudgedLoss = (rules = null) => {
            const seen = fold({ totals: {}, seen: {} }, 'run|1', { entryCount: 0 }, 0.25, rules);
            return fold(seen, 'run|1', { entryCount: 1 }, 0.25, rules);
        };

        test('a sim that finishes during the fight does not add a win no judged attempt made', () => {
            let state = fold(oneJudgedLoss(), 'run|2', { entryCount: 1 }, null);
            state = fold(state, 'run|2', { entryCount: 1 }, 0.6);
            state = fold(state, 'run|2', { entryCount: 1, isCleared: true }, 0.6);
            expect(state.totals[MIMIC]).toMatchObject({
                attempts: 2,
                clears: 1,
                fullKitJudged: 1,
                fullKitJudgedClears: 0,
                fullKitExpected: 0.25,
            });
        });

        test('a prediction lost before the clear keeps the win of the attempt it was made for', () => {
            let state = fold(oneJudgedLoss(), 'run|2', { entryCount: 1 }, 0.6);
            state = fold(state, 'run|2', { entryCount: 1, isCleared: true }, null);
            expect(state.totals[MIMIC]).toMatchObject({ clears: 1, fullKitJudged: 2, fullKitJudgedClears: 1 });
            expect(state.totals[MIMIC].fullKitExpected).toBeCloseTo(0.85, 10);
            expect(state.totals[MIMIC].predicted).toBe(0.6);
        });

        test('a room retried goes by its latest attempt', () => {
            let state = fold(oneJudgedLoss(), 'run|2', { entryCount: 1 }, null);
            state = fold(state, 'run|2', { entryCount: 2 }, 0.6);
            state = fold(state, 'run|2', { entryCount: 2, isCleared: true }, 0.6);
            expect(state.totals[MIMIC]).toMatchObject({ attempts: 3, fullKitJudged: 2, fullKitJudgedClears: 1 });
        });

        test('the count under the current rules follows the same rule', () => {
            let state = fold(oneJudgedLoss(RULES), 'run|2', { entryCount: 1 }, null, RULES);
            state = fold(state, 'run|2', { entryCount: 1, isCleared: true }, 0.6, RULES);
            expect(state.totals[MIMIC].byRules.now).toMatchObject({
                attempts: 2,
                clears: 1,
                fullKitJudged: 1,
                fullKitJudgedClears: 0,
            });
        });

        test('a room last seen by an older build goes by the prediction at the clear, as it did', () => {
            const state = fold(oneJudgedLoss(), 'run|2', { entryCount: 1 }, 0.6);
            for (const room of Object.values(state.seen)) delete room.judged;
            const cleared = fold(state, 'run|2', { entryCount: 1, isCleared: true }, 0.6);
            expect(cleared.totals[MIMIC]).toMatchObject({ fullKitJudged: 2, fullKitJudgedClears: 1 });
        });

        test('over many random rooms the judged clears are those of the judged attempts', () => {
            let seed = 7;
            const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
            let state = { totals: {}, seen: {} };
            let judged = 0;
            let judgedClears = 0;
            for (let room = 0; room < 400; room++) {
                let entryCount = 0;
                for (let won = false; !won && entryCount < 6;) {
                    const known = rand() < 0.5;
                    won = rand() < 0.4;
                    state = fold(state, `run|${room}`, { entryCount: ++entryCount }, known ? 0.4 : null);
                    if (known) judged++;
                    if (!won) continue;
                    state = fold(state, `run|${room}`, { entryCount, isCleared: true }, rand() < 0.5 ? 0.4 : null);
                    if (known) judgedClears++;
                }
            }
            expect(state.totals[MIMIC]).toMatchObject({ fullKitJudged: judged, fullKitJudgedClears: judgedClears });
        });
    });

    test('a stored bucket inflated by the old double-count is repaired on read', () => {
        // Judged can never truly exceed the bucket's attempts; the overrun is
        // the double-count, and expected/variance scale down with it
        const rows = accuracyRows(
            {
                [MIMIC]: {
                    monsterHrid: '/monsters/mimic',
                    roomLevel: 252,
                    attempts: 10,
                    clears: 5,
                    predicted: 0.5,
                    fullKitJudged: 15,
                    fullKitJudgedClears: 5,
                    fullKitExpected: 7.5,
                    fullKitVariance: 3.75,
                    // Stamped current, so the repair is what is under test —
                    // an unstamped bucket is a pre-migration cohort and gets
                    // retired instead, which the cohort tests cover
                    cohortFingerprintVersion: FINGERPRINT_VERSION,
                },
            },
            { interval: wilsonInterval }
        );
        const summary = accuracySummary(rows, wilsonInterval);
        expect(summary.cohort.judged).toBe(10);
        expect(summary.cohort.judgedClears).toBe(5);
        expect(summary.cohort.expected).toBeCloseTo(5, 10);
        expect(summary.cohort.sd).toBeCloseTo(Math.sqrt(2.5), 10);
    });

    test('the cohort counters subtract under a baseline like every other counter', () => {
        const before = foldAll([grid([combat({ entryCount: 2 })])], { predictedFor: () => 0.5 });
        const after = foldFloorOutcomes(before.totals, before.seen, readFloorRooms(grid([combat({ entryCount: 5 })])), {
            scope: 'run|1',
            predictedFor: () => 0.5,
        });
        const since = totalsSince(after.totals, before.totals);
        expect(since[MIMIC].fullKitJudged).toBe(3);
        expect(since[MIMIC].fullKitExpected).toBeCloseTo(1.5, 10);
    });
});

describe('accuracyRows', () => {
    const totals = {
        [outcomeKey('/monsters/mimic', 252)]: {
            monsterHrid: '/monsters/mimic',
            roomLevel: 252,
            attempts: 21,
            clears: 0,
            predicted: 0.244,
            ...judgedAt(21, 0, 0.244),
        },
        [outcomeKey('/monsters/wark', 100)]: {
            monsterHrid: '/monsters/wark',
            roomLevel: 100,
            attempts: 4,
            clears: 4,
        },
    };
    const rows = (over = {}) => accuracyRows(totals, { interval: wilsonInterval, ...over });

    test('most-fought first, and names the monster', () => {
        expect(rows().map((row) => row.monster)).toEqual(['mimic', 'wark']);
    });

    test("old attempts are judged by the odds at the time, and today's are only shown", () => {
        for (const now of [0.02, 0.244, 0.99]) {
            const mimic = rows({ predictedFor: () => now })[0];
            expect(mimic).toMatchObject({ verdict: 'sim too high', now });
            expect(mimic.predicted).toBeCloseTo(0.244, 10);
            expect(mimic.likelihood).toBeLessThan(0.01);
        }
        expect(rows()[0].now).toBeNull();
    });

    test('a room never predicted is reported, not judged, even with odds today', () => {
        const wark = rows({ predictedFor: () => 0.1 })[1];
        expect(wark).toMatchObject({ verdict: 'not judged', predicted: null, likelihood: null, observed: 1, now: 0.1 });
    });

    test.each([
        // [what, attempts, clears, folds of [judged, clears, odds], predicted, observed, verdict]
        [
            'gear bought between two spells',
            40,
            20,
            [
                [20, 2, 0.1],
                [20, 18, 0.9],
            ],
            0.5,
            0.5,
            'consistent',
        ],
        ['wins that were not judged stay out', 60, 50, [[20, 10, 0.5]], 0.5, 0.5, 'consistent'],
        ['losses that were not judged stay out', 60, 10, [[20, 10, 0.5]], 0.5, 0.5, 'consistent'],
        ['a miss among the judged ones still shows', 60, 42, [[20, 2, 0.5]], 0.5, 0.1, 'sim too high'],
        ['a sure win never lost', 20, 20, [[20, 20, 1]], 1, 1, 'consistent'],
    ])('%s', (_what, attempts, clears, folds, predicted, observed, verdict) => {
        const sums = folds.map((fold) => judgedAt(...fold));
        const bucket = { subjectHrid: '/monsters/imp', kind: 'combat', roomLevel: 90, attempts, clears, ...sums[0] };
        for (const field of ['fullKitJudged', 'fullKitJudgedClears', 'fullKitExpected', 'fullKitVariance']) {
            bucket[field] = sums.reduce((sum, one) => sum + one[field], 0);
        }
        // Today's odds are a certainty, which would contradict every one of them
        const [row] = accuracyRows({ a: bucket }, { predictedFor: () => 1, interval: wilsonInterval });
        expect(row).toMatchObject({ attempts, clears, verdict });
        expect(row.predicted).toBeCloseTo(predicted, 10);
        expect(row.observed).toBeCloseTo(observed, 10);
        expect(accuracySummary([row])).toMatchObject({
            judged: bucket.fullKitJudged,
            unjudged: attempts - bucket.fullKitJudged,
        });
    });

    test('survives an empty record', () => {
        expect(accuracyRows(null, { interval: wilsonInterval })).toEqual([]);
    });
});

describe('accuracySummary', () => {
    const summary = () =>
        accuracySummary([
            { attempts: 21, clears: 0, predicted: 0.244, cohort: cohortAt(21, 0, 0.244), verdict: 'sim too high' },
            { attempts: 10, clears: 6, predicted: 0.6, cohort: cohortAt(10, 6, 0.6), verdict: 'consistent' },
            { attempts: 4, clears: 4, predicted: null, cohort: cohortAt(0, 0, 0), verdict: 'not judged' },
        ]);

    test('totals every fight but only owes clears for the judged ones', () => {
        // 4 unsimmed fights count toward attempts and clears, but the sim never
        // made a claim about them, so they must not drag the expectation down
        expect(summary()).toMatchObject({ buckets: 3, attempts: 35, clears: 10, judged: 31, judgedClears: 6 });
        expect(summary().expected).toBeCloseTo(21 * 0.244 + 10 * 0.6);
    });

    test('counts the rows the record actually contradicts', () => {
        expect(summary().contested).toBe(1);
    });

    test('says nothing about an empty record', () => {
        expect(accuracySummary([])).toMatchObject({ buckets: 0, attempts: 0, expected: null });
    });
});

describe('compareToPrediction', () => {
    const cmp = (clears, attempts, predicted) => compareToPrediction(clears, attempts, predicted, wilsonInterval);

    test('names the direction the model is wrong in', () => {
        // The reported case: 0 clears in 21, against a simulated 24.4%
        const verdict = cmp(0, 21, 0.244);
        expect(verdict.verdict).toBe('sim too high');
        expect(verdict.observed).toBe(0);
        expect(verdict.likelihood).toBeLessThan(0.01);
    });

    test('the same record does not condemn a modest claim', () => {
        // 0 in 21 is unremarkable if the room really is a 5% one
        expect(cmp(0, 21, 0.05).verdict).toBe('consistent');
        expect(cmp(0, 21, 0.05).likelihood).toBeGreaterThan(0.3);
    });

    test('catches a model that is too pessimistic too', () => {
        expect(cmp(19, 20, 0.3).verdict).toBe('sim too low');
    });

    test('says nothing without fights to say it from', () => {
        expect(cmp(0, 0, 0.5).verdict).toBe('no data');
    });
});

describe('binomialTailLikelihood', () => {
    test('matches the hand calculation', () => {
        // P(0 wins in 21 at p=0.244) = 0.756^21
        expect(binomialTailLikelihood(0, 21, 0.244)).toBeCloseTo(Math.pow(0.756, 21), 10);
        // Both tails of a fair coin over one toss
        expect(binomialTailLikelihood(0, 1, 0.5)).toBeCloseTo(0.5, 10);
        expect(binomialTailLikelihood(1, 1, 0.5)).toBeCloseTo(0.5, 10);
    });

    test('a result right at the expectation is unsurprising', () => {
        expect(binomialTailLikelihood(50, 100, 0.5)).toBeGreaterThan(0.5);
    });

    test('a certain prediction the fights bear out surprises nobody, and one they contradict is impossible', () => {
        expect(binomialTailLikelihood(10, 10, 1)).toBe(1);
        expect(binomialTailLikelihood(0, 10, 0)).toBe(1);
        expect(binomialTailLikelihood(5, 10, 1)).toBe(0);
        expect(binomialTailLikelihood(5, 10, 0)).toBe(0);
        expect(binomialTailLikelihood(0, 0, 0.5)).toBe(1);
        expect(binomialTailLikelihood(5, 10, NaN)).toBe(1);
    });

    test('a room called certain and lost six times in twenty is contradicted by both the verdict and the odds', () => {
        const imp = { subjectHrid: '/monsters/imp', kind: 'combat', roomLevel: 90, attempts: 20, clears: 14 };
        const [row] = accuracyRows({ a: { ...imp, ...judgedAt(20, 14, 1) } }, { interval: wilsonInterval });
        expect(row.verdict).toBe('sim too high');
        expect(row.likelihood).toBeLessThan(0.05);
        // No prediction is no claim to be surprised by
        expect(compareToPrediction(7, 10, null, wilsonInterval).likelihood).toBe(1);
        expect(compareToPrediction(7, 10, undefined, wilsonInterval).likelihood).toBe(1);
    });
});

describe('a sim that won or lost every fight it ran is still a sample', () => {
    const room = (attempts, clears, predicted, extra = {}) => ({
        a: {
            subjectHrid: '/monsters/imp',
            kind: 'combat',
            roomLevel: 90,
            attempts,
            clears,
            ...judgedAt(attempts, clears, predicted),
            ...extra,
        },
    });
    const only = (totals, options) => accuracyRows(totals, { interval: wilsonInterval, ...options })[0];

    test('one loss in 40 does not contradict it, one win in 40 does not contradict a 0%', () => {
        for (const row of [only(room(40, 39, 1)), only(room(40, 1, 0))]) {
            expect(row.verdict).toBe('consistent');
            expect(row.likelihood).toBeGreaterThan(0.05);
        }
    });

    test('a record that bears it out never reads as surprising, however long', () => {
        for (const row of [only(room(200, 200, 1)), only(room(200, 0, 0))]) {
            expect(row.verdict).toBe('consistent');
            expect(row.likelihood).toBe(1);
        }
    });

    test('a record far from it still does', () => {
        const row = only(room(40, 25, 1));
        expect(row.verdict).toBe('sim too high');
        expect(row.likelihood).toBeLessThan(0.001);
    });

    test('a pool of them allows for a few losses, and easing them never turns a shortfall into a lead', () => {
        const row = (level, attempts, clears, rate) => ({
            subjectHrid: '/monsters/imp',
            kind: 'combat',
            level,
            attempts,
            clears,
            predicted: rate,
            cohort: cohortAt(attempts, clears, rate),
        });
        const pool = (...rows) => accuracyBySubject(rows, wilsonInterval)[0];
        expect(pool(row(90, 20, 19, 1), row(91, 20, 20, 1))).toMatchObject({ verdict: 'consistent' });
        expect(pool(row(90, 20, 10, 1), row(91, 20, 20, 1))).toMatchObject({ verdict: 'sim too high' });
        expect(pool(row(90, 400, 400, 1), row(91, 100, 45, 0.5))).toMatchObject({ verdict: 'consistent' });
    });

    test('a skilling room worked out at 100% is no sample, so a loss does contradict it', () => {
        const row = only(room(40, 39, 1, { subjectHrid: '/skills/crafting', kind: 'skilling' }));
        expect(row.verdict).toBe('sim too high');
        expect(row.likelihood).toBe(0);
    });
});

describe('what a reading of the record may call a miss', () => {
    /** One room per [judged, won, expected clears] */
    const record = (...parts) =>
        Object.fromEntries(
            parts.map(([judged, clears, expected, extra], i) => [
                i,
                {
                    subjectHrid: '/monsters/imp',
                    kind: 'combat',
                    roomLevel: 90 + i,
                    attempts: judged,
                    clears,
                    ...judgedAt(judged, clears, expected / judged),
                    fullKitExpected: expected,
                    ...extra,
                },
            ])
        );
    const rows = (totals) => accuracyRows(totals, { interval: wilsonInterval });
    const roomOf = (totals) => rows(totals)[0].verdict;
    const typeOf = (totals) => accuracyBySubject(rows(totals), wilsonInterval)[0].verdict;
    const copyOf = (totals) => {
        const list = rows(totals);
        return accuracyReport({
            rows: list,
            summary: accuracySummary(list, wilsonInterval),
            bySubject: accuracyBySubject(list, wilsonInterval),
        });
    };
    const since = (now, mark) => totalsSince(record(now), record(mark));
    const untold = 'None is judged: no prediction from the current sim model was on record when they were fought.';

    test.each([
        ['39 at 100% and one at 97.5%, three lost', () => roomOf(record([40, 37, 39.975])), 'consistent'],
        ['the same for its room type', () => typeOf(record([40, 37, 39.975])), 'consistent'],
        ['the same near 0%', () => typeOf(record([40, 3, 0.025])), 'consistent'],
        [
            '100% left a hair off by a mark',
            () => roomOf(since([70, 67, 70], [30, 30, 30.00000000000001])),
            'consistent',
        ],
        [
            'sure rooms that lost nothing hide no miss',
            () => typeOf(record([400, 400, 400], [100, 30, 50])),
            'sim too high',
        ],
        [
            'eight losses over fifty sure levels',
            () => typeOf(record(...Array.from({ length: 50 }, (_, i) => [10, i < 8 ? 9 : 10, 10]))),
            'consistent',
        ],
        [
            '45 losses over fifty sure levels',
            () => typeOf(record(...Array.from({ length: 50 }, (_, i) => [10, i < 45 ? 9 : 10, 10]))),
            'sim too high',
        ],
        ['45 of 500 lost at 100%', () => roomOf(record([500, 455, 500])), 'sim too high'],
        ['5 of 500 lost at 100%', () => roomOf(record([500, 495, 500])), 'consistent'],
        ['19 judged fights call nothing', () => roomOf(record([19, 0, 19])), 'too few to call'],
        ['20 do', () => roomOf(record([20, 0, 20])), 'sim too high'],
        [
            'a retired prediction was one',
            () => copyOf(record([30, 20, 25, { cohortFingerprintVersion: 0 }])).includes(untold),
            true,
        ],
        [
            'so was one kept only as a last rate',
            () => copyOf(record([30, 20, 25, { predicted: 0.8, fullKitJudged: 0 }])).includes(untold),
            true,
        ],
        [
            'two copies that judged different attempts',
            () => roomOf(since([34, 20, 20, { attempts: 30 }], [26, 18, 18])),
            'not judged',
        ],
        ['or expect less than the mark did', () => roomOf(since([60, 40, 10], [30, 20, 20])), 'not judged'],
    ])('%s', (_what, read, expected) => {
        expect(read()).toBe(expected);
    });
});

describe('accuracyBySubject', () => {
    // Crafting at three levels. Every level is a small sample the interval
    // cannot condemn; pooled, the sim is plainly high.
    const crafting = (level, attempts, clears, predicted) => ({
        subjectHrid: '/skills/crafting',
        kind: 'skilling',
        monster: 'crafting',
        level,
        attempts,
        clears,
        predicted,
        cohort: cohortAt(predicted === null ? 0 : attempts, predicted === null ? 0 : clears, predicted ?? 0),
    });

    const pooled = (rows) => accuracyBySubject(rows, wilsonInterval);

    test('pools every level of one room type into one reading', () => {
        const [group] = pooled([crafting(190, 5, 1, 0.64), crafting(196, 5, 1, 0.6), crafting(202, 10, 2, 0.62)]);

        expect(group.attempts).toBe(20);
        expect(group.clears).toBe(4);
        expect(group.levels).toBe(3);
        expect(group.lowestLevel).toBe(190);
        expect(group.highestLevel).toBe(202);
    });

    test('and catches what no single level could', () => {
        // Five fights at 64% cannot be condemned; twenty at 62% can
        const [group] = pooled([crafting(190, 5, 1, 0.64), crafting(196, 5, 1, 0.6), crafting(202, 10, 2, 0.62)]);
        expect(group.verdict).toBe('sim too high');
        expect(group.offBy).toBeLessThan(0);
    });

    test('the pooled prediction is weighted by how often each level was fought', () => {
        // Not the mean of the rates: one level fought a hundred times says more
        // about the total than one fought twice
        const [group] = pooled([crafting(190, 1, 0, 0.9), crafting(202, 99, 0, 0.1)]);

        expect(group.predicted).toBeCloseTo((1 * 0.9 + 99 * 0.1) / 100, 6);
    });

    test('unsimmed levels count towards the record but not towards what was owed', () => {
        const [group] = pooled([crafting(190, 10, 5, 0.5), crafting(202, 6, 6, null)]);

        expect(group.attempts).toBe(16);
        expect(group.clears).toBe(11);
        expect(group.judged).toBe(10);
        expect(group.expected).toBeCloseTo(5, 6);
    });

    test('a subject with no prediction anywhere says so rather than reading as a disaster', () => {
        const [group] = pooled([crafting(190, 4, 4, null)]);

        expect(group).toMatchObject({ verdict: 'not judged', offBy: null, observed: 1, bands: [] });
    });

    test('bands go by the odds at the time, and add up to the room type', () => {
        const [group] = pooled([
            crafting(190, 30, 28, 0.95),
            crafting(196, 40, 20, 0.5),
            crafting(198, 25, 13, 0.55),
            crafting(202, 5, 1, 0.2),
            crafting(210, 9, 0, null),
        ]);
        expect(group.bands.map((band) => [band.label, band.judged, band.judgedClears, band.verdict])).toEqual([
            ['10–30%', 5, 1, 'too few to call'],
            ['30–70%', 65, 33, 'consistent'],
            ['90–100%', 30, 28, 'consistent'],
        ]);
        expect(group.bands[1].variance).toBeCloseTo(40 * 0.25 + 25 * 0.55 * 0.45, 10);
        for (const sum of ['judged', 'judgedClears', 'expected', 'variance']) {
            expect(group.bands.reduce((total, band) => total + band[sum], 0)).toBeCloseTo(group[sum], 10);
        }
    });

    test('a miss that one room type alone would prove is a fluke in a list of dozens', () => {
        // 60 of 100 at even odds: about 1 in 35 for one subject, and something like it is due among 24
        const lone = crafting(190, 100, 60, 0.5);
        const others = Array.from({ length: 23 }, (_, i) => ({
            ...crafting(190, 100, 50, 0.5),
            subjectHrid: `/skills/other_${i}`,
        }));
        expect(pooled([lone])[0].likelihood).toBeCloseTo(binomialTailLikelihood(60, 100, 0.5), 10);
        expect(pooled([crafting(190, 100, 62, 0.5)])[0].verdict).toBe('sim too low');
        expect(pooled([crafting(190, 100, 62, 0.5), ...others])[0].verdict).toBe('consistent');
        expect(pooled([crafting(190, 100, 75, 0.5), ...others])[0].verdict).toBe('sim too low');

        // Every room type has one band here, so counting both lists together would double what each allows for
        const near = [crafting(190, 100, 66, 0.5), ...others];
        expect(pooled(near)[0].likelihood).toBeGreaterThan(0.05 / 2 / 48);
        expect(pooled(near)[0]).toMatchObject({ verdict: 'sim too low', bands: [{ verdict: 'sim too low' }] });
    });

    test('room types are kept apart, most-fought first', () => {
        const groups = pooled([
            crafting(190, 5, 1, 0.6),
            {
                subjectHrid: '/monsters/mimic',
                kind: 'combat',
                monster: 'mimic',
                level: 250,
                attempts: 40,
                clears: 20,
                predicted: 0.5,
                cohort: cohortAt(40, 20, 0.5),
            },
        ]);

        expect(groups.map((group) => group.subjectHrid)).toEqual(['/monsters/mimic', '/skills/crafting']);
    });

    test('survives an empty record', () => {
        expect(pooled([])).toEqual([]);
        expect(pooled(null)).toEqual([]);
    });
});

describe('accuracyReport', () => {
    const snapshot = {
        summary: { buckets: 1, attempts: 20, clears: 4, judged: 20, judgedClears: 4, expected: 12.4, contested: 1 },
        bySubject: [
            {
                subjectHrid: '/skills/crafting',
                kind: 'skilling',
                levels: 2,
                lowestLevel: 190,
                highestLevel: 202,
                attempts: 20,
                clears: 4,
                judged: 20,
                judgedClears: 4,
                expected: 12.4,
                predicted: 0.62,
                observed: 0.2,
                low: 0.08,
                high: 0.42,
                offBy: -8.4,
                verdict: 'sim too high',
            },
        ],
        rows: [
            {
                subjectHrid: '/skills/crafting',
                level: 190,
                attempts: 20,
                clears: 4,
                predicted: 0.62,
                observed: 0.2,
                low: 0.08,
                high: 0.42,
                verdict: 'sim too high',
                likelihood: 0.0002,
                timing: { predicted: 162, actual: 362, ratio: 2.23, rooms: 4 },
                measured: { actions: 117 },
                rates: {
                    success: { predicted: 0.34, server: 0.34, observed: 0.26, formulaOff: false },
                    double: { predicted: 0.1, server: 0.12, observed: 0.11, formulaOff: true },
                },
            },
        ],
    };

    const report = () => accuracyReport(snapshot);

    test('carries the counts, not just the rates', () => {
        // The rates can be recomputed from the counts and not the other way
        // round, and somebody checking the arithmetic needs the counts
        expect(report()).toContain('20');
        expect(report()).toContain('12.4');
        expect(report()).toContain('-8.4');
    });

    test('has a section per question being asked', () => {
        expect(report()).toContain('BY ROOM TYPE');
        expect(report()).toContain('BY ROOM AND LEVEL');
        expect(report()).toContain('PER-ACTION RATES');
    });

    test('flags a formula that disagrees with the server outright', () => {
        // No amount of play makes a wrong formula right, so this is the loudest
        // thing the record can say
        expect(report()).toContain('YES');
    });

    test('names things the way the panel does when told how', () => {
        const named = accuracyReport(snapshot, { name: () => 'Crafting' });
        expect(named).toContain('Crafting');
    });

    test('a record with nothing in it is still a readable report', () => {
        const empty = accuracyReport({ rows: [], summary: {}, bySubject: [] });
        expect(empty).toContain('labyrinth sim accuracy');
        expect(empty).not.toContain('PER-ACTION RATES');
    });

    test('one fight over one room reads in the singular', () => {
        const one = accuracyReport({ summary: { attempts: 1, buckets: 1 } });
        expect(one).toContain('1 fight over 1 room/level bucket\n');
    });

    test('carries the unrounded probabilities beside the rounded ones', () => {
        // 0.62 renders as "62.0%" in the pct columns; the raw columns keep the
        // figure the arithmetic actually used
        expect(report()).toContain('0.62');
        expect(report()).toContain('0.2');
    });

    test('says which script, server and sim model produced it when told', () => {
        const withMeta = accuracyReport(snapshot, {
            meta: { toolashaVersion: '4.1.0', host: 'www.milkywayidle.com', isTestServer: false, fullKit: true },
        });
        expect(withMeta).toContain('4.1.0');
        expect(withMeta).toContain('www.milkywayidle.com');
        expect(withMeta).toContain('full-kit sim model');
        expect(withMeta).not.toContain('(test server)');
    });

    test('says how many were not judged, and carries the bands and the sim that last predicted each room', () => {
        const band = { label: '30–70%', judged: 20, judgedClears: 4, expected: 12.4, variance: 4.7 };
        const text = accuracyReport({
            ...snapshot,
            summary: { ...snapshot.summary, attempts: 32, unjudged: 12 },
            bySubject: [
                {
                    ...snapshot.bySubject[0],
                    bands: [{ ...band, predicted: 0.62, observed: 0.2, verdict: 'sim too high', likelihood: 0.0001 }],
                },
            ],
            rows: [{ ...snapshot.rows[0], predictedBy: '9.9.9+patch', now: 0.84 }],
        });
        expect(text).toContain('12 not judged');
        expect(text).toContain('crafting\t30–70%\t20\t4\t12.4\t2.2\t62.0%\t20.0%\tsim too high');
        expect(text).toContain('84.0%\t9.9.9+patch');
    });
});

describe('per-room rates', () => {
    const room = (actions, successes, doubles) => ({
        subjectHrid: '/skills/milking',
        roomLevel: 200,
        kind: 'skilling',
        cleared: true,
        seconds: 60,
        actions,
        successes,
        doubles,
        serverSuccess: 0.5,
        serverDouble: 0.18,
    });
    const KEY = outcomeKey('/skills/milking', 200);
    const fold = (rooms) => rooms.reduce((totals, next) => foldRoomResult(totals, next), {});

    test('a room contributes its own rate once, however many actions it took', () => {
        // The whole point: a room that ended after four actions and one that
        // ran the full budget are one sample each
        const totals = fold([room(4, 2, 0), room(40, 10, 0)]);
        const measured = roomMeasurements(totals[KEY]);

        // Pooled: 12/44 = 27%. Per room: mean of 50% and 25%.
        expect(measured.success).toBeCloseTo(12 / 44, 6);
        expect(measured.perRoom.success.rate).toBeCloseTo(0.375, 6);
    });

    test('which is what stops the stopping rule dragging the figure down', () => {
        // Nine rooms cleared quickly at a high rate and one that ran long at a
        // low one. Pooled, the long room is most of the actions and wins.
        const rooms = [...Array(9)].map(() => room(4, 3, 0));
        rooms.push(room(120, 24, 0));
        const measured = roomMeasurements(fold(rooms)[KEY]);

        expect(measured.success).toBeLessThan(0.4);
        expect(measured.perRoom.success.rate).toBeGreaterThan(0.65);
    });

    test('the spread comes from how much the rooms differed', () => {
        const agreed = roomMeasurements(fold([room(10, 5, 0), room(10, 5, 0), room(10, 5, 0)])[KEY]);
        const varied = roomMeasurements(fold([room(10, 1, 0), room(10, 5, 0), room(10, 9, 0)])[KEY]);
        const width = (m) => m.perRoom.success.high - m.perRoom.success.low;

        expect(width(varied)).toBeGreaterThan(width(agreed));
    });

    test('rooms that agree exactly still do not pin the rate to a point', () => {
        // Zero variance between rooms would give a zero-width interval, and any
        // difference at all would then read as a contradiction. Three rooms of
        // 5-for-10 do not settle the question.
        const agreed = roomMeasurements(fold([room(10, 5, 0), room(10, 5, 0), room(10, 5, 0)])[KEY]);

        expect(agreed.perRoom.success.high - agreed.perRoom.success.low).toBeGreaterThan(0.1);
    });

    test('one room gives a rate but no spread, because one room has none', () => {
        const measured = roomMeasurements(fold([room(10, 5, 0)])[KEY]);

        expect(measured.perRoom.success.rate).toBe(0.5);
        expect(measured.perRoom.success.low).toBeNull();
    });

    test('doubles are per room over successes, and a room with none is not a room', () => {
        const measured = roomMeasurements(fold([room(10, 5, 1), room(10, 0, 0)])[KEY]);

        expect(measured.perRoom.double.rooms).toBe(1);
        expect(measured.perRoom.double.rate).toBeCloseTo(0.2, 6);
    });

    test('a record written before rooms were measured separately still reads', () => {
        // There is nothing to recover the per-room sums from, so the pooled
        // figure is what it has and the caller falls back to it
        const measured = roomMeasurements({ rooms: 2, seconds: 60, actions: 40, successes: 20, doubles: 4 });

        expect(measured.perRoom.success).toBeNull();
        expect(measured.success).toBe(0.5);
    });
});

describe('judging the per-action rates', () => {
    const bucketOf = (rooms, stamp = {}) => {
        const totals = rooms.reduce(
            (acc, next) => foldRoomResult(acc, { subjectHrid: '/skills/milking', roomLevel: 200, ...stamp, ...next }),
            {}
        );
        return totals[outcomeKey('/skills/milking', 200)];
    };

    const rates = (bucket) => {
        const [row] = accuracyRows({ k: bucket }, { interval: wilsonInterval });
        return row.rates;
    };

    test('the reading is the per-room mean, with the pooled one kept beside it', () => {
        const bucket = bucketOf(
            [
                { actions: 4, successes: 3, doubles: 0, seconds: 10 },
                { actions: 120, successes: 24, doubles: 0, seconds: 120 },
            ],
            { serverSuccess: 0.5, predictedSuccess: 0.5, serverDouble: 0.18, predictedDouble: 0.18 }
        );

        expect(rates(bucket).success.observed).toBeCloseTo((0.75 + 0.2) / 2, 6);
        expect(rates(bucket).success.pooled).toBeCloseTo(27 / 124, 6);
    });

    test('a server rate outside the spread of the rooms is called out', () => {
        const bucket = bucketOf(
            [...Array(6)].map(() => ({ actions: 10, successes: 2, doubles: 0, seconds: 30 })),
            { serverSuccess: 0.6, predictedSuccess: 0.6, serverDouble: 0.18, predictedDouble: 0.18 }
        );

        expect(rates(bucket).success.verdict).toBe('sim too high');
    });

    test('and one inside it is not', () => {
        const bucket = bucketOf(
            [...Array(6)].map(() => ({ actions: 10, successes: 6, doubles: 0, seconds: 30 })),
            { serverSuccess: 0.6, predictedSuccess: 0.6, serverDouble: 0.18, predictedDouble: 0.18 }
        );

        expect(rates(bucket).success.verdict).toBe('consistent');
    });

    test('one room is not enough to contradict anything', () => {
        const bucket = bucketOf([{ actions: 10, successes: 1, doubles: 0, seconds: 30 }], {
            serverSuccess: 0.9,
            predictedSuccess: 0.9,
            serverDouble: 0.18,
            predictedDouble: 0.18,
        });

        expect(rates(bucket).success.verdict).toBe('too few rooms');
    });

    test('the double rate is judged against successes, so a right rate reads right', () => {
        // The reported case: 18% doubles on ~22% successes read as 4% against
        // every action, and the panel called it a fourfold shortfall
        const bucket = bucketOf(
            [...Array(6)].map(() => ({ actions: 100, successes: 22, doubles: 4, seconds: 60 })),
            { serverSuccess: 0.22, predictedSuccess: 0.22, serverDouble: 0.18, predictedDouble: 0.18 }
        );

        expect(rates(bucket).double.observed).toBeCloseTo(4 / 22, 6);
        expect(rates(bucket).double.verdict).toBe('consistent');
    });

    test('the calculator disagreeing with the server is still the loudest thing it can say', () => {
        const bucket = bucketOf([{ actions: 10, successes: 5, doubles: 1, seconds: 30 }], {
            serverSuccess: 0.5,
            predictedSuccess: 0.62,
            serverDouble: 0.18,
            predictedDouble: 0.18,
        });

        expect(rates(bucket).success.formulaOff).toBe(true);
        expect(rates(bucket).double.formulaOff).toBe(false);
    });

    test('a double rate with no successes to draw on has measured nothing', () => {
        // Doubles are judged against successes, so no success is no trial and
        // no interval. The bounds come back undefined rather than null on that
        // path, and `server < undefined` is false — so a row that measured
        // nothing at all used to print as agreeing with the server.
        const bucket = bucketOf(
            [...Array(6)].map(() => ({ actions: 50, successes: 0, doubles: 0, seconds: 60 })),
            { serverSuccess: 0.22, predictedSuccess: 0.22, serverDouble: 0.18, predictedDouble: 0.18 }
        );

        expect(rates(bucket).double.observed).toBeNull();
        expect(rates(bucket).double.verdict).toBe('too few rooms');
    });
});

describe('how long a clear costs', () => {
    const visit = (over = {}) => ({
        subjectHrid: '/skills/brewing',
        roomLevel: 181,
        kind: 'skilling',
        cleared: false,
        seconds: 120,
        actions: 40,
        successes: 10,
        doubles: 2,
        predictedSeconds: 137,
        ...over,
    });
    const fold = (visits) => visits.reduce((totals, next) => foldRoomResult(totals, next), {});
    const timing = (visits) => accuracyRows(fold(visits), { interval: wilsonInterval })[0].timing;

    test('every second in the room counts, not only the winning visit', () => {
        // Three failed attempts at the two-minute cap and a fourth that landed
        // in 40s: a clear cost 400s, not 40
        const t = timing([visit(), visit(), visit(), visit({ cleared: true, seconds: 40 })]);

        expect(t.actual).toBeCloseTo(400, 6);
        expect(t.perFinishedVisit).toBeCloseTo(40, 6);
    });

    test('which is the same thing the calculator predicts', () => {
        // `expectedSeconds` is time per clear across attempts — a room cleared
        // one visit in four is predicted to cost about four visits of seconds.
        // Compared against the winning visit alone it read 3.4x too fast.
        const t = timing([visit(), visit(), visit(), visit({ cleared: true, seconds: 40 })]);

        expect(t.ratio).toBeCloseTo(400 / 137, 6);
        expect(t.perFinishedVisit / t.predicted).toBeLessThan(0.5);
    });

    test('a room cleared first time is not credited with being four times fast', () => {
        // The other half of the same error: conditioning on the visits that went
        // well made lucky rooms look like the calculator was wildly pessimistic
        const t = timing([visit({ cleared: true, seconds: 100 })]);

        expect(t.actual).toBeCloseTo(100, 6);
        expect(t.ratio).toBeCloseTo(100 / 137, 6);
    });

    test('the sample is carried, because a ratio off two clears is not a claim', () => {
        const t = timing([visit(), visit({ cleared: true, seconds: 60 })]);

        expect(t).toMatchObject({ clears: 1, visits: 2, seconds: 180 });
    });

    test('a room never cleared has no cost per clear rather than a zero', () => {
        // What a clear costs when you have not had one is unknown, and the
        // calculator's own figure for such a room is infinite
        expect(timing([visit(), visit()])).toBeNull();
    });

    test('and a room with no prediction is not judged on timing at all', () => {
        expect(timing([visit({ cleared: true, predictedSeconds: undefined })])).toBeNull();
    });
});

describe('the order the record is listed in', () => {
    const bucket = (subjectHrid, roomLevel, attempts) => ({
        subjectHrid,
        roomLevel,
        kind: subjectHrid.startsWith('/skills/') ? 'skilling' : 'combat',
        attempts,
        clears: 1,
        predicted: 0.5,
    });

    const totals = {
        a: bucket('/skills/brewing', 181, 4),
        b: bucket('/monsters/mimic', 200, 40),
        c: bucket('/skills/brewing', 120, 1),
        d: bucket('/skills/milking', 203, 5),
    };

    // What the client data says, which is what the panel passes in
    const ORDER = { '/skills/milking': 1, '/skills/brewing': 8, '/monsters/mimic': 30 };
    const listed = (orderOf) =>
        accuracyRows(totals, { interval: wilsonInterval, orderOf }).map((row) => `${row.monster}@${row.level}`);

    test('the game’s order, and by level inside a room type', () => {
        expect(listed((hrid) => ORDER[hrid])).toEqual(['milking@203', 'brewing@120', 'brewing@181', 'mimic@200']);
    });

    test('a room type the game data has never heard of goes last, not first', () => {
        // An undefined sort key would otherwise win every comparison
        expect(listed((hrid) => (hrid === '/monsters/mimic' ? undefined : ORDER[hrid]))).toEqual([
            'milking@203',
            'brewing@120',
            'brewing@181',
            'mimic@200',
        ]);
    });

    test('a name is still an order when there is no index', () => {
        const byName = { '/skills/brewing': 'Brewing', '/skills/milking': 'Milking', '/monsters/mimic': 'Mimic' };
        expect(listed((hrid) => byName[hrid])).toEqual(['brewing@120', 'brewing@181', 'milking@203', 'mimic@200']);
    });

    test('with no order given it falls back to most-fought first', () => {
        expect(listed(undefined)[0]).toBe('mimic@200');
    });

    test('and the pooled rows follow the same order as the rows under them', () => {
        const rows = accuracyRows(totals, { interval: wilsonInterval, orderOf: (hrid) => ORDER[hrid] });
        const pooled = accuracyBySubject(rows, wilsonInterval, (hrid) => ORDER[hrid]);

        expect(pooled.map((group) => group.monster)).toEqual(['milking', 'brewing', 'mimic']);
    });
});

describe('putting the headline figures on a scale', () => {
    const row = (attempts, clears, predicted, verdict = 'consistent') => ({
        attempts,
        clears,
        predicted,
        cohort: cohortAt(attempts, clears, predicted),
        verdict,
    });

    test('the spread of expected clears comes from the uncertain rooms', () => {
        // A hundred near-certain rooms barely move; ten coin flips do all the
        // wandering, which is why a raw "ten below" cannot be read on its own
        const certain = accuracySummary([row(100, 100, 0.999)], wilsonInterval);
        const uncertain = accuracySummary([row(100, 50, 0.5)], wilsonInterval);

        expect(certain.sd).toBeLessThan(1);
        expect(uncertain.sd).toBeCloseTo(5, 0);
    });

    test('and the shortfall is reported in units of it', () => {
        const summary = accuracySummary([row(100, 40, 0.5)], wilsonInterval);

        expect(summary.expected).toBeCloseTo(50, 6);
        expect(summary.sigma).toBeCloseTo(-2, 1);
    });

    test('a record with nothing uncertain in it has no scale to give', () => {
        expect(accuracySummary([row(2, 2, 1)], wilsonInterval).sd).toBeNull();
        const text = accuracyReport({ summary: accuracySummary([row(2, 2, 1)], wilsonInterval) });
        expect(text).toContain('got 2 (as expected; the sim was near certain of every one)');
        expect(accuracySummary([], wilsonInterval).sigma).toBeNull();
    });

    test('rooms too small to contradict anything are not counted as tests', () => {
        // Two attempts give an interval so wide nothing falls outside it, so
        // calling it a test at one-in-twenty would overstate the chance level
        const tiny = accuracySummary([row(2, 1, 0.5)], wilsonInterval);

        expect(tiny.contestedByChance).toBeLessThan(0.01);
    });

    test('a room big enough to be wrong contributes about the interval’s own error rate', () => {
        const big = accuracySummary([row(200, 100, 0.5)], wilsonInterval);

        expect(big.contestedByChance).toBeGreaterThan(0.01);
        expect(big.contestedByChance).toBeLessThan(0.1);
    });

    test('which is what the count of contradicted rooms has to be read against', () => {
        // Twenty coin-flip rooms: some will be flagged whatever the model does
        const rows = [...Array(20)].map(() => row(200, 100, 0.5));
        const summary = accuracySummary(rows, wilsonInterval);

        expect(summary.contestedByChance).toBeGreaterThan(0.5);
    });

    test('a near-certain room fought hundreds of times mirrors its near-impossible twin', () => {
        // Swapping wins for losses swaps the flags one for one, so the two chances are the same number
        for (const [attempts, rate] of [
            [400, 0.99],
            [400, 0.9],
            [2000, 0.5],
        ]) {
            const high = accuracySummary([row(attempts, 0, rate)], wilsonInterval).contestedByChance;
            const low = accuracySummary([row(attempts, 0, 1 - rate)], wilsonInterval).contestedByChance;
            expect(high).toBeGreaterThan(0.01);
            expect(high).toBeCloseTo(low, 9);
        }
    });

    test('and is simply absent when nothing was passed to compute it with', () => {
        expect(accuracySummary([row(200, 100, 0.5)]).contestedByChance).toBeNull();
    });
});

describe('reading the record since a mark', () => {
    const bucket = (over = {}) => ({
        subjectHrid: '/skills/milking',
        roomLevel: 200,
        kind: 'skilling',
        attempts: 10,
        clears: 5,
        rooms: 10,
        seconds: 600,
        actions: 100,
        successes: 40,
        predictedSuccess: 0.5,
        ...over,
    });

    test('a cohort retired after the mark is not subtracted from the one that replaced it', () => {
        const cohort = (version, judged, clears) => ({
            cohortFingerprintVersion: version,
            fullKitJudged: judged,
            fullKitJudgedClears: clears,
            fullKitExpected: judged * 0.5,
            fullKitVariance: judged * 0.25,
        });
        // 30 fights judged under the old definition when the mark was set, 12 under the current one since
        const before = { a: bucket({ attempts: 30, clears: 15, ...cohort(FINGERPRINT_VERSION - 1, 30, 15) }) };
        const now = { a: bucket({ attempts: 42, clears: 23, ...cohort(FINGERPRINT_VERSION, 12, 8) }) };

        expect(totalsSince(now, before).a).toMatchObject({
            attempts: 12,
            clears: 8,
            fullKitJudged: 12,
            fullKitJudgedClears: 8,
            fullKitExpected: 6,
            fullKitVariance: 3,
        });
        // Both on one definition: a plain difference, as before
        const same = { a: bucket({ attempts: 30, clears: 15, ...cohort(FINGERPRINT_VERSION, 5, 3) }) };
        expect(totalsSince(now, same).a).toMatchObject({ fullKitJudged: 7, fullKitJudgedClears: 5 });
    });

    test('the difference between then and now, field by field', () => {
        const before = { a: bucket() };
        const now = { a: bucket({ attempts: 14, clears: 8, rooms: 14, seconds: 900, actions: 150, successes: 62 }) };

        expect(totalsSince(now, before).a).toMatchObject({
            attempts: 4,
            clears: 3,
            rooms: 4,
            seconds: 300,
            actions: 50,
            successes: 22,
        });
    });

    test('the prediction is carried through rather than subtracted', () => {
        // It is the claim being tested, not a quantity
        const since = totalsSince({ a: bucket({ attempts: 12 }) }, { a: bucket() });
        expect(since.a.predictedSuccess).toBe(0.5);
    });

    test('a room untouched since the mark is not in the period at all', () => {
        // Listing it would fill the panel with rooms showing nothing
        expect(totalsSince({ a: bucket() }, { a: bucket() })).toEqual({});
    });

    test('a room first entered after the mark belongs to the period whole', () => {
        const since = totalsSince({ b: bucket() }, { a: bucket() });
        expect(since.b.attempts).toBe(10);
    });

    test('a record that has gone backwards means the mark is stale, not that nothing happened', () => {
        // Wiped and rebuilt, or imported over. Subtracting a history this
        // bucket never had would leave it reading empty.
        const since = totalsSince({ a: bucket({ attempts: 3, clears: 1 }) }, { a: bucket() });

        expect(since.a.attempts).toBe(3);
        expect(since.a.clears).toBe(1);
    });

    test('no mark means the whole record', () => {
        const now = { a: bucket() };
        expect(totalsSince(now, null)).toBe(now);
    });

    test('the sum of squares is subtracted like every other counter', () => {
        // Left out of the list it was carried through whole, and the fight
        // length band came out of a full-record numerator over a since-period
        // denominator — a band wide enough that nothing could ever fall outside
        // it, which quietly disables the verdict in exactly this view
        const since = totalsSince(
            { a: bucket({ rooms: 12, fights: 102, fightSeconds: 3060, fightSquares: 91_800 }) },
            { a: bucket({ rooms: 10, fights: 100, fightSeconds: 3000, fightSquares: 90_000 }) }
        );

        expect(since.a.fights).toBe(2);
        expect(since.a.fightSquares).toBe(1800);
    });

    test('a clear whose attempt fell before the mark is not in the period either', () => {
        // The entry and the clear that answers it arrive in separate floor
        // updates, so a mark taken between them straddles the pair. Diffing the
        // two counters apart leaves a bucket with a clear and no attempt, which
        // the pooled headline reports as "0 fights … got 1".
        const since = totalsSince(
            { a: bucket({ attempts: 10, clears: 6, rooms: 11, fullKitJudged: 10, fullKitJudgedClears: 6 }) },
            { a: bucket({ attempts: 10, clears: 5, rooms: 10, fullKitJudged: 10, fullKitJudgedClears: 5 }) }
        );

        expect(since.a.attempts).toBe(0);
        expect(since.a.clears).toBe(0);
        expect(since.a.fullKitJudgedClears).toBe(0);
    });
});

describe('how long a fight ran', () => {
    const fight = (over = {}) => ({
        subjectHrid: '/monsters/mimic',
        roomLevel: 200,
        kind: 'combat',
        cleared: false,
        seconds: 40,
        fights: 1,
        fightSeconds: 40,
        fightSquares: 1600,
        predictedFightSeconds: 30,
        ...over,
    });
    const fold = (visits) => visits.reduce((totals, next) => foldRoomResult(totals, next), {});
    const length = (visits) => accuracyRows(fold(visits), { interval: wilsonInterval })[0].fightLength;

    test('every attempt counts, won or lost', () => {
        // Which is what makes this usable where a clear rate is not: the sim's
        // own figure averages its losses in too
        const fl = length([fight(), fight({ cleared: true, fightSeconds: 20, fightSquares: 400 })]);

        expect(fl.fights).toBe(2);
        expect(fl.actual).toBeCloseTo(30, 6);
    });

    test('fights that consistently run long are called out', () => {
        const fl = length([...Array(20)].map(() => fight({ fights: 1, fightSeconds: 45, fightSquares: 2025 })));

        expect(fl.verdict).toBe('sim too fast');
        expect(fl.ratio).toBeCloseTo(1.5, 6);
    });

    test('and ones that run short the other way', () => {
        const fl = length([...Array(20)].map(() => fight({ fights: 1, fightSeconds: 18, fightSquares: 324 })));

        expect(fl.verdict).toBe('sim too slow');
    });

    test.each([1, 2, 19])('%i fights are a reading, not a verdict', (count) => {
        const fl = length([...Array(count)].map(() => fight({ fightSeconds: 45, fightSquares: 2025 })));
        expect(fl).toMatchObject({ fights: count, verdict: 'too few to call' });
    });

    test('a room with no simulated fight length has nothing to compare', () => {
        expect(length([fight({ predictedFightSeconds: undefined })])).toBeNull();
    });

    test('and a skilling room has no fights at all', () => {
        expect(length([fight({ fights: 0, fightSeconds: 0, fightSquares: 0 })])).toBeNull();
    });
});

describe('merging a copy that had not judged an entry yet', () => {
    const rules = { sighting: 'r1', keyFor: () => 'r1' };
    const options = { scope: 'run|1', predictedFor: () => 0.5, rules, hold: true };
    const fold = (state, room, now) => {
        // A cleared room arrives stripped of its monster and its entry count
        const shape = room.isCleared ? clearedRoom() : combat(room);
        const next = foldFloorOutcomes(state.totals, state.seen, readFloorRooms(grid([shape])), options);
        return { version: 2, totals: stampOutcomeUpdates(state.totals, next.totals, now), seen: next.seen };
    };
    const unjudged = fold(fold({ totals: {}, seen: {} }, {}, 500), { entryCount: 1 }, 1000);
    const entry = {
        key: MIMIC,
        scope: 'run|1',
        coord: '0,0',
        subjectHrid: '/monsters/mimic',
        entryCount: 1,
        entries: 1,
        won: 0,
        rulesKey: 'r1',
    };
    const late = judgeLateEntries(unjudged.totals, unjudged.seen, entry, 0.5, null);
    const judged = { version: 2, totals: stampOutcomeUpdates(unjudged.totals, late.totals, 4000), seen: late.seen };

    const square = (doc, over) => ({ ...doc, seen: { '0,0': { ...doc.seen['0,0'], ...over } } });
    const bucket = (doc, over) => ({ ...doc, totals: { [MIMIC]: { ...doc.totals[MIMIC], ...over } } });
    /** Another fight of this room, judged and lost, that only the unjudged side counted */
    const heavier = bucket(unjudged, { attempts: 2, fullKitJudged: 1, fullKitJudgedClears: 0, fullKitExpected: 0.5 });
    const absent = (doc) => {
        const { judged: _judged, ...rest } = doc.seen['0,0'];
        return { ...doc, seen: { '0,0': rest } };
    };

    const cleared = (doc, now) => fold(doc, { isCleared: true }, now);
    const clearedHere = cleared(judged, 8000);
    const heavierCleared = bucket(clearedHere, { attempts: 2 });
    /** [attempts, clears, judged, judged clears] */
    const figures = (count) => [count.attempts, count.clears, count.fullKitJudged ?? 0, count.fullKitJudgedClears ?? 0];
    const won = [1, 1, 1, 1];

    // [what, this device's copy, the incoming copy, the note kept, the bucket and its rules share after the clear]
    const cases = [
        ['judged here, the unjudged copy pulled', judged, unjudged, true, won, won],
        ['unjudged here, the judged copy pulled', unjudged, judged, true, won, won],
        // The phone's clear, its copy stamped before this device's judgement of the same entry
        ['cleared there, judged here afterwards', judged, cleared(unjudged, 3000), false, [1, 1, 0, 0], [1, 1, 0, 0]],
        [
            'cleared here, the other copy stamped later by a fast clock',
            bucket(unjudged, { updatedAt: 90000 }),
            cleared(unjudged, 3000),
            false,
            [1, 1, 0, 0],
            [1, 1, 0, 0],
        ],
        ['cleared here, the unjudged copy pulled', clearedHere, unjudged, true, won, won],
        ['cleared here with a heavier bucket', heavierCleared, unjudged, true, [2, 1, 1, 1], won],
        ['unjudged here, the cleared copy pulled', unjudged, clearedHere, true, won, won],
        ['a heavier unjudged bucket beside the judged note', heavier, judged, true, [2, 1, 1, 1], won],
        ['a heavier unjudged bucket under the unjudged note', judged, heavier, true, [2, 1, 1, 0], won],
        [
            'a reset the judged bucket did not outlive',
            bucket(unjudged, { updatedAt: 9000 }),
            { ...judged, clearedAt: 5000 },
            true,
        ],
        ['a reset the judged bucket outlived', judged, { ...unjudged, clearedAt: 2000 }, true, won, won],
        ['the other copy knows only an earlier try', judged, square(unjudged, { entryCount: 2 }), true],
        ['the other copy knows only another run', judged, square(unjudged, { scope: 'run2|1' }), true],
        ['another subject on the square', judged, square(unjudged, { subjectHrid: '/monsters/imp' }), false],
        ['the square missing from this copy', { ...judged, seen: {} }, unjudged, true, won, won],
        ['the square missing from the incoming copy', judged, { ...unjudged, seen: { '1,0': {} } }, undefined],
        ['no note on the incoming copy, its bucket judged', unjudged, absent(judged), undefined],
        ['no note on this copy, the judged one kept', absent(unjudged), judged, true, won, won],
    ];

    test.each(cases)('%s', (_what, stored, incoming, note, main, share) => {
        const merged = mergeOutcomeDocuments(stored, incoming);

        expect(merged.seen['0,0']?.judged).toBe(note);
        if (!main) return;
        // The floor as a reloaded page reads it, the room cleared
        const after = cleared(merged, 10000).totals[MIMIC];
        expect(figures(after)).toEqual(main);
        expect(figures(after.byRules.r1)).toEqual(share);
    });

    test('a share-only judgement keeps its qualifier when merged again', () => {
        const again = mergeOutcomeDocuments(mergeOutcomeDocuments(judged, heavier), heavier);

        expect(figures(cleared(again, 10000).totals[MIMIC])).toEqual([2, 1, 1, 0]);
    });

    test('a late judgement leaves a fight unjudged when the clear it never saw was brought in', () => {
        const floor = (state, rooms, now, extra = {}) => {
            const shown = rooms.map((room) => (room.isCleared ? clearedRoom() : combat(room)));
            const next = foldFloorOutcomes(state.totals, state.seen, readFloorRooms(grid(shown)), {
                ...options,
                ...extra,
            });
            const totals = stampOutcomeUpdates(state.totals, next.totals, now);
            return { version: 2, totals, seen: next.seen, fights: next.fights };
        };
        const won2 = { isCleared: true };
        // Room 0 is lost, its judgement waiting for a sim; room 1, in the same bucket, is won unjudged
        let here = floor({ totals: {}, seen: {} }, [{}, {}], 1);
        here = floor(here, [{}, { entryCount: 1 }], 2);
        here = floor(here, [{}, won2], 3);
        here = floor(here, [{ entryCount: 1 }, won2], 4);
        const lost = { ...here.fights[0], entries: 1, won: 0 };
        // The other device shrouds room 0, and this one pulls
        const there = floor(here, [won2, won2], 5, { shroudOnly: true });
        const merged = mergeOutcomeDocuments(there, here);

        expect(merged.seen['0,0'].isCleared).toBe(true);
        expect(judgeLateEntries(merged.totals, merged.seen, lost, 0.5, null)).toBeNull();
    });

    // The phone takes over mid-fight: it counts the entry itself, under no rules, and wins
    const phone = cleared(fold({ totals: {}, seen: {} }, { entryCount: 1 }, 5000), 6000);
    const pulled = () => mergeOutcomeDocuments(judged, phone);

    // A copy merged back into the result changes nothing: neither the counts, nor a note on an entry both know
    test.each([...cases, ['the phone took over mid-fight', judged, phone]])(
        'merging again is stable: %s',
        (_what, stored, incoming) => {
            const merged = mergeOutcomeDocuments(stored, incoming);
            const entry = (doc) => doc.seen['0,0'];
            const notes = (square) => [
                square?.judged === true,
                !!square?.bucketUnjudged,
                !!square?.isCleared,
                !!square?.bucketCleared,
            ];

            for (const side of [stored, incoming]) {
                const same = ['scope', 'subjectHrid', 'entryCount'].every(
                    (field) => entry(side)?.[field] === entry(merged)?.[field]
                );
                for (const [a, b] of [
                    [merged, side],
                    [side, merged],
                ]) {
                    const again = mergeOutcomeDocuments(a, b);
                    expect(again.totals).toEqual(merged.totals);
                    // The seen-set of the second argument is taken whole: another try or run replaces the square
                    if (!same && a === merged) continue;
                    const expected = notes(entry(merged));
                    // Judged is never withdrawn, so a copy that says so restores it on a square already cleared
                    if (b === side && entry(merged)?.isCleared && entry(side)?.judged) expected[0] = true;
                    expect(notes(entry(again))).toEqual(expected);
                }
            }
        }
    );

    test.each([
        ['reads the next floor with the page open', () => mergeOutcomeDocuments(pulled(), judged)],
        ['reads the next floor after a reload', pulled],
    ])('a win on the other device reaches the rules share when this one %s', (_what, merged) => {
        const after = cleared(merged(), 10000).totals[MIMIC];

        expect(figures(after)).toEqual([1, 1, 0, 0]);
        expect(figures(after.byRules.r1)).toEqual(won);
    });
});
