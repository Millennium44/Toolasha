import { describe, expect, test, vi } from 'vitest';
import {
    SessionState,
    addMirrorCost,
    addProtectionCost,
    addCoinCost,
    addGapAttempts,
    createSession,
    finalizeSession,
    foldSessions,
    recordFailure,
    recordSuccess,
} from './enhancement-session.js';
import {
    buildRun,
    describeCounted,
    findSplitRuns,
    groupRunsByItem,
    percentileLuck,
    summarizeRuns,
} from './enhancing-history-data.js';

vi.mock('../../utils/ironcow-valuation.js', () => ({ isIronCowCharacter: () => false }));

const BELT = '/items/dragon_belt';
let clock = 1_000_000;

/** A stored forecast as calculateEnhancementPredictions saves it */
const forecast = (mean, { variance = mean * mean, min = 2, ...rest } = {}) => ({
    expectedAttempts: Math.round(mean),
    expectedAttemptsExact: mean,
    expectedProtections: 0,
    expectedProtectionsExact: 0,
    attemptsVariance: variance,
    minAttempts: min,
    ...rest,
});

/**
 * A run through the real recorders: `fails` failed attempts, then one success per level to `to`.
 * @returns {Object} A finished session, stopped short when `to` is under the target
 */
function run({ item = BELT, from = 0, target = 2, to = target, fails = 0, predictions = forecast(10), done = true }) {
    const session = createSession(item, 'Dragon Belt', from, target, 0);
    clock += 100_000;
    Object.assign(session, { id: `session_${clock}`, startTime: clock, lastUpdateTime: clock, predictions });
    for (let i = 0; i < fails; i++) recordFailure(session, from, from);
    for (let level = from; level < to; level++) recordSuccess(session, level, level + 1);
    session.lastUpdateTime = clock + 60_000;
    session.lastAttempt = { timestamp: clock + 60_000 };
    if (session.state === SessionState.COMPLETED) session.endTime = clock + 60_000;
    else if (done) finalizeSession(session, clock + 60_000);
    addCoinCost(session, 1000);
    return session;
}

describe('the luck of one finished run', () => {
    test('a short run is lucky by the share of runs that take longer', () => {
        const built = buildRun(run({ fails: 0 }));
        expect(built.luck.word).toBe('lucky');
        expect(built.luck.text).toMatch(/^Lucky: \d+% of runs take longer$/);
    });

    test('a long run is unlucky by the share that take this long', () => {
        const built = buildRun(run({ fails: 30 }));
        expect(built.luck.word).toBe('unlucky');
        expect(built.luck.text).toMatch(/^Unlucky: \d+% of runs take this many or more$/);
    });

    test('a run between the median and the mean is typical, not unlucky', () => {
        // Skewed spread: median is about 7 where the mean is 10
        expect(percentileLuck({ mean: 10, variance: 100, min: 0 }, 7).word).toBe('typical');
    });

    test('at the fewest attempts possible, the runs that take longer are those past it', () => {
        const reading = percentileLuck({ mean: 10, variance: 100, min: 2 }, 2);
        expect(reading.word).toBe('lucky');
        expect(reading.sentence).not.toContain('100%');
    });

    test('a stopped run gets a dash and is left out of the sums', () => {
        const built = buildRun(run({ target: 5, to: 2, fails: 3 }));
        expect(built.ended).toBe('stopped');
        expect(built.luck).toMatchObject({ text: '—', word: null });
        expect(built.luck.title).toBe('Stopped before the target, so its luck cannot be judged.');
        expect(built.counted).toBe(false);
    });

    test('a stopped run with mirrors or missed attempts says the same', () => {
        const mirrored = run({ target: 5, to: 2 });
        addMirrorCost(mirrored, 5);
        const gapped = run({ target: 5, to: 2 });
        addGapAttempts(gapped, 3);
        for (const session of [mirrored, gapped]) {
            expect(buildRun(session).luck).toMatchObject({
                text: '—',
                title: 'Stopped before the target, so its luck cannot be judged.',
            });
        }
    });

    test('a run from an older version has a ratio and no percentile', () => {
        const built = buildRun(run({ predictions: { expectedAttempts: 4 } }));
        expect(built.luck.text).toBe('0.50x');
        expect(built.luck.title).toContain('before the spread');
        expect(built.counted).toBe(true);
    });

    test('a run with no forecast at all shows a dash and says why', () => {
        const built = buildRun(run({ predictions: null }));
        expect(built.luck.text).toBe('—');
        expect(built.luck.title).toContain('No forecast');
        expect(built.leftOut).toBe('noForecast');
    });

    test('mirrors, a gap and typed-in stats give no reading, and protections of two kinds stay counted', () => {
        const mirrored = run({});
        addMirrorCost(mirrored, 5);
        expect(buildRun(mirrored)).toMatchObject({ leftOut: 'mirror', luck: { text: '—' } });

        const gapped = run({});
        addGapAttempts(gapped, 3);
        expect(buildRun(gapped)).toMatchObject({ leftOut: 'gap', luck: { text: '—' } });

        const typed = run({ predictions: forecast(10, { benchEdited: true }) });
        expect(buildRun(typed)).toMatchObject({ leftOut: 'typedStats', luck: { text: '—', word: null } });

        const mixed = run({});
        addProtectionCost(mixed, '/items/mirror_of_protection', 10);
        addProtectionCost(mixed, '/items/dragon_belt', 20);
        expect(buildRun(mixed)).toMatchObject({ protections: 2, counted: true });
    });

    test('a running run has no reading', () => {
        const built = buildRun(run({ target: 5, to: 1, done: false }));
        expect(built).toMatchObject({ ended: 'running', counted: false, luck: { text: 'running' } });
    });

    test('merged runs are read by ratio only', () => {
        const first = run({ target: 2, to: 1, predictions: forecast(10, { levelExpectations: { 1: [4, 0] } }) });
        const second = run({ from: 1, target: 2, predictions: forecast(6) });
        const merged = foldSessions([first, second]);
        const built = buildRun(merged);
        expect(built.spread).toBeNull();
        expect(built.luck.word).toBeNull();
        expect(built.luck.title).toContain('Merged from several runs');
    });

    test('nothing is written onto the stored session', () => {
        const session = run({});
        const before = JSON.stringify(session);
        buildRun(session);
        expect(JSON.stringify(session)).toBe(before);
    });

    test('thousands of attempts are read the same way', () => {
        const built = buildRun(run({ fails: 9000, predictions: forecast(8000) }));
        expect(built.totalAttempts).toBe(9002);
        expect(built.luck.text).toMatch(/^Unlucky|^Typical/);
    });
});

describe('an item line', () => {
    test('three runs at two targets sum each their own expectation, from counted runs only', () => {
        const runs = [
            run({ target: 2, fails: 3, predictions: forecast(10) }),
            run({ target: 5, predictions: forecast(40) }),
            run({ target: 5, to: 3, fails: 100, predictions: forecast(40) }),
        ].map(buildRun);
        const summary = summarizeRuns(runs);
        expect(summary).toMatchObject({ runs: 3, counted: 2, attempts: 10, expected: 50 });
        expect(summary.leftOut).toEqual({ stopped: 1 });
        expect(summary.luck.word).toBe('lucky');
        expect(describeCounted(summary)).toContain('2 of 3 runs count.\nLeft out: 1 stopped before the target.');
    });

    test('one run without a stored spread leaves only the ratio', () => {
        const summary = summarizeRuns([run({}), run({ predictions: { expectedAttempts: 6 } })].map(buildRun));
        expect(summary.luck).toMatchObject({ text: '0.25x', word: null });
    });

    test('nothing to count', () => {
        expect(summarizeRuns([]).luck.text).toBe('—');
    });

    test('lines hold the best level, the newest run first, and a single run is not a split', () => {
        const low = run({ target: 2 });
        const high = run({ target: 7 });
        const other = run({ item: '/items/gone_item', target: 1 });
        const groups = groupRunsByItem([low, high, other].map(buildRun));
        expect(groups.map((group) => group.inputItemHrid)).toEqual([BELT, '/items/gone_item']);
        expect(groups[0].best).toBe(7);
        expect(groups[0].runs.map((entry) => entry.id)).toEqual([high.id, low.id]);
        expect(groups[1].splits).toEqual([]);
    });
});

describe('runs that look like one', () => {
    test('a run picked up where an unfinished one stopped, on the same settings, is a chain', () => {
        const first = run({ target: 5, to: 2 });
        const second = run({ from: 2, target: 5, to: 3 });
        const third = run({ from: 3, target: 5 });
        expect(findSplitRuns([third, first, second])).toEqual([[first.id, second.id, third.id]]);
    });

    test('a different target, or a finished run followed by another, is not', () => {
        const first = run({ target: 5, to: 2 });
        const other = run({ from: 2, target: 6 });
        const done = run({ target: 2 });
        const next = run({ from: 2, target: 4 });
        expect(findSplitRuns([first, other])).toEqual([]);
        expect(findSplitRuns([done, next])).toEqual([]);
    });
});
