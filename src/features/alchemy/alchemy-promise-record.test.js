/**
 * What happens to a session's saved forecast when copies, parts and files of the session meet.
 */

import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: { get: async (_k, _s, fallback) => fallback, set: async () => true },
}));

const { combinePromises, promisedPerAttempt, readPromise, splitSession } = await import('./alchemy-promise-record.js');
const { mergeReloadSplitSessions } = await import('./alchemy-session-merge.js');
const { mergeSessionCopies } = await import('./alchemy-session-store.js');
const { planAlchemyImportMerge, validateAlchemySession } = await import('./alchemy-session-import.js');

const PEARL = '/items/pearl';
const AMBER = '/items/amber';

const promise = (over = {}) => ({
    at: 1000,
    mode: 'hybrid',
    buyMode: 'ask',
    rate: 0.5,
    inputPrice: 100,
    inputUnits: 1,
    inputBook: 100,
    catalystHrid: null,
    catalystPrice: 0,
    catalystUnits: 0,
    coinFee: 10,
    outputs: { [PEARL]: { price: 300, net: 288, per: 0.5, chance: 0.5 } },
    attemptsPerHour: 200,
    held: { [PEARL]: 4 },
    ...over,
});
const session = (over = {}) => ({
    id: 'transmute_1000',
    startTime: 1000,
    lastActivityTime: 101_000,
    inputItemHrid: '/items/star_fragment',
    bulkMultiplier: 1,
    totalAttempts: 10,
    totalSuccesses: 5,
    predictedRate: 0.5,
    catalystsUsed: {},
    results: { [PEARL]: { count: 5, totalValue: 1500, priceEach: 300, isSelfReturn: false, unpriced: false } },
    promise: promise(),
    ...over,
});
/** The next part of the same run after a reload: it starts within one action of the last one ending */
const nextPart = (over = {}) =>
    session({ id: 'transmute_102000', startTime: 102_000, lastActivityTime: 302_000, ...over });

describe('two parts of one run, joined for reading', () => {
    test('promise exactly what the parts promised, at different prices, rates and outputs', () => {
        const first = session();
        const second = nextPart({
            totalAttempts: 30,
            totalSuccesses: 12,
            predictedRate: 0.4,
            promise: promise({
                rate: 0.4,
                inputPrice: 130,
                inputBook: 120,
                inputUnits: 0.8,
                outputs: {
                    [PEARL]: { price: 200, net: 192, per: 0.3, chance: 0.3 },
                    [AMBER]: { price: 900, net: 864, per: 0.1, chance: 0.1 },
                },
            }),
        });
        const [row, ...rest] = mergeReloadSplitSessions([first, second]);
        expect(rest).toEqual([]);
        expect(row.mergedFrom).toHaveLength(2);
        const promised = 10 * promisedPerAttempt(first.promise) + 30 * promisedPerAttempt(second.promise);
        expect(40 * promisedPerAttempt(readPromise(row))).toBeCloseTo(promised, 6);
        expect(row.promise.rate).toBeCloseTo((10 * 0.5 + 30 * 0.4) / 40, 9);
        expect(row.promise.held).toEqual({ [PEARL]: 4 });
        // The joined row's own rate is gone because the parts' differ, which is not a catalyst change
        expect(row.predictedRate).toBeNull();
        const detail = { profit: 1, netConsumed: 40, inputCost: 0, coinCost: 0, catalystCost: 0 };
        const rules = {
            unitAfterTax: (p) => Math.floor(p * 0.96),
            valueAfterTax: (v) => v * 0.96,
            totalAfterTax: (t) => t * 0.96,
            shopValue: () => null,
        };
        expect(splitSession(row, detail, rules).state).toBe('split');
    });

    test.each([
        ['the first part has none', { promise: undefined }, {}, 'part'],
        ['the second part has none', {}, { promise: undefined }, 'part'],
        ['one part could not be priced', {}, { promise: { at: 5, none: 'unpriced', items: [PEARL] } }, 'part'],
        [
            'another catalyst in the second part',
            {},
            { promise: promise({ catalystHrid: '/items/prime_catalyst' }) },
            'mixed',
        ],
        ['the catalyst was changed inside one part', { predictedRate: null }, {}, 'mixed'],
    ])('no figure for the whole when %s', (_name, a, b, reason) => {
        const [row] = mergeReloadSplitSessions([session(a), nextPart(b)]);
        expect(row.mergedFrom).toHaveLength(2);
        expect(row.promise.none).toBe(reason);
        expect(readPromise(row)).toBeNull();
    });

    test('stock counted at a start stays when the figures do not', () => {
        const part = (over) => mergeReloadSplitSessions([session(over?.a), nextPart(over?.b)])[0].promise;
        expect(part({ b: { promise: undefined } })).toMatchObject({ none: 'part', held: { [PEARL]: 4 } });
        const bare = promise();
        delete bare.held;
        expect(part({ a: { promise: bare } })).toMatchObject({ rate: 0.5, held: { [PEARL]: 4 } });
        expect(part({ a: { predictedRate: null } })).toMatchObject({ none: 'mixed', held: { [PEARL]: 4 } });
    });

    test('two old parts stay without the field', () => {
        const [row] = mergeReloadSplitSessions([session({ promise: undefined }), nextPart({ promise: undefined })]);
        expect(row.mergedFrom).toHaveLength(2);
        expect('promise' in row).toBe(false);
    });

    test('hourly figures are weighted by the hours the parts were to take, not by their attempts', () => {
        const part = (id, attemptsPerHour, panelPerHour) =>
            session({ id, totalAttempts: 100, promise: promise({ attemptsPerHour, panelPerHour, teaPerHour: 30 }) });
        const joined = combinePromises(part('a', 100, 1000), part('b', 200, 4000));
        // 1 h and 0.5 h
        expect(joined.attemptsPerHour).toBeCloseTo(200 / 1.5, 9);
        expect(joined.panelPerHour).toBeCloseTo((1000 * 1 + 4000 * 0.5) / 1.5, 9);
        expect(joined.teaPerHour).toBeCloseTo(30, 9);
        // A third part, 0.25 h, joins what the first two make
        const all = combinePromises({ ...part('a'), totalAttempts: 200, promise: joined }, part('c', 400, 8000));
        expect(all.attemptsPerHour).toBeCloseTo(300 / 1.75, 9);
        // Without a pace there are no hours to weigh by
        const paceless = combinePromises(part('a', undefined, 1000), part('b', 200, 4000));
        expect('attemptsPerHour' in paceless || 'panelPerHour' in paceless).toBe(false);
    });

    test('three parts join as two joins do', () => {
        const parts = [
            session(),
            nextPart({ totalAttempts: 20 }),
            session({ id: 'c', totalAttempts: 5, promise: promise({ coinFee: 50 }) }),
        ];
        const first = {
            ...parts[0],
            totalAttempts: 30,
            mergedFrom: ['a', 'b'],
            promise: combinePromises(parts[0], parts[1]),
        };
        const all = combinePromises(first, parts[2]);
        const expected = parts.reduce((sum, p) => sum + p.totalAttempts * promisedPerAttempt(p.promise), 0);
        expect(35 * promisedPerAttempt(all)).toBeCloseTo(expected, 6);
    });

    test('nothing stored is changed', () => {
        const parts = [session(), nextPart()];
        const before = structuredClone(parts);
        mergeReloadSplitSessions(parts);
        expect(parts).toEqual(before);
    });
});

describe('two copies of one session, in a sync', () => {
    test('a note only the copy left behind saw is kept, whichever comes first', () => {
        const seen = session({ totalAttempts: 12, promise: promise({ drift: { mode: true } }) });
        const further = session({ totalAttempts: 40, promise: promise({ drift: { rate: true } }) });
        for (const merged of [mergeSessionCopies(seen, further), mergeSessionCopies(further, seen)]) {
            expect(merged.totalAttempts).toBe(40);
            expect(merged.promise).toEqual(promise({ drift: { mode: true, rate: true } }));
        }
        expect(further.promise.drift).toEqual({ rate: true });
        // Nothing to add: the kept copy itself, so a fold writes nothing
        const both = session({ totalAttempts: 40, promise: promise({ drift: { mode: true, rate: true } }) });
        expect(mergeSessionCopies(seen, both)).toBe(both);
    });

    test('a note does not cross an edit, or go onto another forecast', () => {
        const seen = session({ totalAttempts: 12, promise: promise({ drift: { mode: true } }) });
        const edited = session({ totalAttempts: 40, editedAt: 500_000 });
        expect(mergeSessionCopies(seen, edited).promise.drift).toBeUndefined();
        const renewed = session({ totalAttempts: 40, promise: promise({ at: 2000 }) });
        expect(mergeSessionCopies(renewed, seen).promise).toEqual(promise({ at: 2000 }));
    });

    test('the copy that got further without the forecast does not erase it, whichever comes first', () => {
        const known = session();
        const further = session({ totalAttempts: 50, lastActivityTime: 400_000 });
        delete further.promise;
        for (const merged of [mergeSessionCopies(known, further), mergeSessionCopies(further, known)]) {
            expect(merged.totalAttempts).toBe(50);
            expect(merged.promise).toEqual(known.promise);
        }
    });

    test('also across an edit made on a build that did not know the field', () => {
        const edited = session({ totalAttempts: 8, editedAt: 900_000 });
        delete edited.promise;
        expect(mergeSessionCopies(session(), edited)).toMatchObject({ totalAttempts: 8, promise: promise() });
    });

    test('the further copy’s own notes on it are kept', () => {
        const further = session({ totalAttempts: 50, promise: promise({ drift: { rate: true } }) });
        expect(mergeSessionCopies(session(), further).promise.drift).toEqual({ rate: true });
    });

    test('two copies without one stay as they were', () => {
        const old = session();
        delete old.promise;
        const further = { ...old, totalAttempts: 50 };
        expect(mergeSessionCopies(old, further)).toBe(further);
    });
});

describe('a backup file', () => {
    test('from before forecasts were saved changes nothing about a session it matches', () => {
        const stored = session();
        const file = session();
        delete file.promise;
        const plan = planAlchemyImportMerge([stored], [file], 5);
        expect(plan.merged[0]).toBe(stored);
    });

    test('from before, with a corrected count, keeps the stored forecast', () => {
        const file = session({ totalAttempts: 9 });
        delete file.promise;
        const [merged] = planAlchemyImportMerge([session()], [file], 5).merged;
        expect(merged).toMatchObject({ totalAttempts: 9, editedAt: 5, promise: promise() });
    });

    test('with a forecast brings it back whole', () => {
        const file = JSON.parse(JSON.stringify(session()));
        expect(planAlchemyImportMerge([], [file]).merged[0].promise).toEqual(promise());
    });

    test('is not refused for a forecast this build cannot read, only for one that is no object', () => {
        expect(validateAlchemySession('transmute', session({ promise: { from: 'a newer build' } })).ok).toBe(true);
        expect(validateAlchemySession('transmute', session({ promise: 5 }))).toMatchObject({ ok: false });
        expect(validateAlchemySession('transmute', session({ promise: undefined })).ok).toBe(true);
    });
});
