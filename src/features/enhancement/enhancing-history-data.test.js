import { describe, expect, test, vi } from 'vitest';
import {
    SessionState,
    addMirrorCost,
    addProtectionCost,
    addCoinCost,
    addMaterialCost,
    addGapAttempts,
    createSession,
    extendSession,
    finalizeSession,
    foldSessions,
    resumeSession,
    recordFailure,
    recordSuccess,
} from './enhancement-session.js';
import {
    buildRun,
    describeCounted,
    findSplitRuns,
    groupRunsByItem,
    percentileLuck,
    readProfit,
    sumProfit,
    summarizeRuns,
} from './enhancing-history-data.js';

const game = vi.hoisted(() => ({ ironCow: false }));
vi.mock('../../utils/ironcow-valuation.js', () => ({
    isIronCowCharacter: () => game.ironCow,
    getIronCowValue: () => null,
}));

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
        // Fewer than expected is never called unlucky within the middle half
        expect(percentileLuck({ mean: 64, variance: 64 * 64, min: 0 }, 61).word).toBe('typical');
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

    test.each([
        ['a long run at twice', 315, 636, 'unlucky'],
        ['a short one at one and a half', 2, 3, null],
        // One level at a time spreads wider: simulated, 42% and 56% of these runs take longer
        ['+9 to +10 from +5, done early', 362, 11, null],
        ['+6 to +7, done early', 267, 40, null],
        ['a long one at a third over', 300, 400, null],
    ])('without a stored spread, %s is colored by how far that is for its size', (_name, expected, attempts, word) => {
        const old = run({ predictions: { expectedAttempts: expected } });
        const { luck } = buildRun({ ...old, totalAttempts: attempts });
        expect(luck.word).toBe(word);
        expect(luck.title.includes('no forecast of how far results spread')).toBe(word !== null);
        expect(luck.title).not.toContain('%');
    });

    test.each([
        // The first is a live record; in the second 36% of simulated runs take as many
        ['twice its expectation', [300, 148_740], [255, 155_329], 60, 636, 'unlucky'],
        ['just over it, a spread of four times its size', [900, 4 * 900 ** 2], [648, 648 ** 2], 300, 968, null],
        ['well under it, on that spread too', [900, 2 * 900 ** 2], [648, 648 ** 2], 300, 60, 'lucky'],
        ['under it, but not on that spread', [900, 2 * 900 ** 2], [648, 648 ** 2], 300, 150, null],
    ])('a run of two forecasts, %s', (_name, first, second, toLevel1, attempts, word) => {
        const session = run({ to: 1, target: 2, fails: 19, predictions: forecast(first[0], { variance: first[1] }) });
        session.predictions.levelExpectations = { 1: [toLevel1, 0] };
        resumeSession(session, clock + 90_000);
        session.predictions = forecast(second[0], { variance: second[1] });
        for (let i = 0; i < attempts - 21; i++) recordFailure(session, 1, 1);
        recordSuccess(session, 1, 2);
        const { luck, totalAttempts, expected } = buildRun(session);
        expect(totalAttempts).toBe(attempts);
        expect(expected).toBeCloseTo(toLevel1 + second[0], 0);
        expect(luck).toMatchObject({ text: `${(attempts / expected).toFixed(2)}x`, word });
        expect(luck.title).toContain('several forecasts');
    });

    test('merged runs are read by ratio only', () => {
        const first = run({ target: 2, to: 1, predictions: forecast(10, { levelExpectations: { 1: [4, 0] } }) });
        const second = run({ from: 1, target: 2, predictions: forecast(6) });
        const merged = foldSessions([first, second]);
        const built = buildRun(merged);
        expect(built.spread).toBeNull();
        expect(built.luck.text).toMatch(/^[\d.]+x$/);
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

    test.each([
        ['is held to the stricter limit', 380, null],
        ['is colored past it', 520, 'unlucky'],
    ])('a sum with a run that stored no spread %s', (_name, attempts, word) => {
        // 380 where 250 were expected: 21% of such pairs take as many, between the two limits
        const runs = [run({ predictions: forecast(50) }), run({ predictions: { expectedAttempts: 200 } })];
        runs[1].totalAttempts = attempts - runs[0].totalAttempts;
        expect(summarizeRuns(runs.map(buildRun)).luck.word).toBe(word);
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

describe('the time of a run', () => {
    test.each([
        // Live records: attempts days apart in one stretch, and closed 16 days after the last of them
        ['left open for weeks', { startTime: 1783354796640, endTime: 1786396527833 }, 8, 6.59, null],
        ['with a stop of some minutes', { startTime: 0, endTime: 700_000 }, 8, 6.59, 700],
        ['of thousands, overnight', { startTime: 0, endTime: 60_000_000 }, 9000, 6.59, 60_000],
        ['with the missed attempts it counted', { startTime: 0, endTime: 6_000_000, gapAttempts: 800 }, 8, 6.59, 6000],
        ['stored without its time per attempt', { startTime: 0, endTime: 100_000_000 }, 8, undefined, null],
    ])('%s', (_name, fields, totalAttempts, perActionTime, duration) => {
        const session = run({ predictions: { expectedAttempts: 13, perActionTime } });
        const built = buildRun({ ...session, ...fields, totalAttempts });
        expect(built.duration).toBe(duration);
        expect(Boolean(built.durationNote)).toBe(duration === null);
    });
});

describe('profit', () => {
    /** 1,000 a level and 500 at +0, a +9 has none and a +8 only an estimate */
    const market = (hrid, level) =>
        level === 9 ? null : level === 8 ? { price: 8000, estimated: true } : { price: 500 + 1000 * level };
    const profitOf = (session) => readProfit(buildRun(session), market);
    const spent = (session, coins) => {
        addCoinCost(session, coins);
        return session;
    };
    const net = (level) => Math.floor((500 + 1000 * level) * 0.96);

    test.each([
        ['from +0', () => run({ target: 3 }), net(3) - net(0) - 1000, null],
        ['from +2', () => run({ from: 2, target: 5 }), net(5) - net(2) - 1000, null],
        [
            'merged',
            () => foldSessions([run({ target: 3, to: 2 }), run({ from: 2, target: 3 })]),
            net(3) - net(0) - 2000,
            null,
        ],
        [
            'extended',
            () => {
                const session = run({ target: 2 });
                extendSession(session, 3, session.endTime);
                recordSuccess(session, 2, 3);
                return spent(session, 500);
            },
            net(3) - net(0) - 1500,
            null,
        ],
        ['still at +0: what was spent is lost', () => run({ to: 0, fails: 4, target: 5 }), -1000, null],
        ['back at +9 with no price for it', () => run({ from: 9, to: 9, fails: 1, target: 10 }), -1000, null],
        ['no price for the piece', () => run({ target: 9 }), null, 'noPrice'],
        ['only an estimate for it', () => run({ target: 8 }), null, 'noPrice'],
        ['no price for the starting piece', () => run({ from: 9, target: 10 }), null, 'noPrice'],
        [
            'an unpriced input, no flag on the record',
            () =>
                Object.assign(run({ target: 3 }), {
                    materialCosts: { x: { count: 24, totalCost: 0 } },
                    hasUnpricedInput: undefined,
                }),
            null,
            'unpriced',
        ],
        [
            'missed attempts: at most the figure',
            () => {
                const session = run({ target: 3 });
                addGapAttempts(session, 3);
                return session;
            },
            net(3) - net(0) - 1000,
            'gap',
        ],
    ])('%s', (_name, make, expected, leftOut) => {
        expect(profitOf(make())).toMatchObject({ net: expected, leftOut });
    });

    test('an item broken back to +0 counts the piece it started from', () => {
        const session = run({ from: 1, target: 3, to: 1 });
        recordFailure(session, 1, 0);
        expect(profitOf(session).net).toBe(net(0) - net(1) - 1000);
    });

    test('an Iron Cow character pays no market tax', () => {
        game.ironCow = true;
        const { net: iron } = profitOf(run({ target: 3 }));
        game.ironCow = false;
        expect(iron).toBe(3500 - 500 - 1000);
    });

    test('runs that follow one another add up to the climb, and a sum says what it leaves out', () => {
        const runs = [run({ target: 5, to: 2 }), run({ from: 2, target: 5, to: 4 }), run({ from: 4, target: 5 })];
        const gapped = run({ target: 3 });
        addGapAttempts(gapped, 1);
        const unpriced = run({ target: 3 });
        addMaterialCost(unpriced, 'x', 1, 0);
        const read = (entry) => readProfit(entry, market);
        expect(sumProfit(runs.map(buildRun), read)).toMatchObject({ net: net(5) - net(0) - 3000, counted: 3 });
        expect(sumProfit([...runs, gapped, unpriced, run({ target: 9 })].map(buildRun), read)).toMatchObject({
            net: net(5) - net(0) - 3000,
            runs: 6,
            counted: 3,
            leftOut: { gap: 1, unpriced: 1, noPrice: 1 },
        });
        expect(sumProfit([buildRun(gapped)], read).net).toBeNull();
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
