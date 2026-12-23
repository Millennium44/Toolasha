/**
 * The early-stop rule. The unacceptable outcome is stopping a candidate that could be a gain, so every "keep" case
 * starts from a row that stops and changes one thing.
 */
import { describe, test, expect, vi } from 'vitest';

vi.mock('./trigger-tuning.js', () => ({
    profitScale: (b) => Math.max(Math.abs(b.profit || 0), b.revenue || 0, b.cost || 0, 1),
}));

const { canStopEarly, earlyStopShortHours, isClearLoser, stoppedEarlySummaryText } = await import('./early-stop.js');

const ME = 'player1';
const metrics = (profitPerHour, extra = {}) => ({
    dps: 100,
    xpPerHour: 100,
    profitPerHour,
    revenuePerHour: 1000,
    costPerHour: 0,
    encountersPerHour: 10,
    deathsPerHour: 0,
    unpricedCost: [],
    ...extra,
});

/** A clear loser on every axis, against a full baseline with no deaths */
function loser() {
    return {
        row: {
            candidate: { type: 'tier', cost: 5 },
            cost: 5,
            metrics: metrics(50),
            deltas: { dps: -10, xp: -10, profit: -50, encounters: -10, deaths: 0 },
            noise: {
                dps: 1,
                xp: 1,
                profit: 1,
                encounters: 1,
                deaths: 141,
                pairedBy: { dps: true, xp: true, profit: true, encounters: true, deaths: false },
            },
        },
        base: { metrics: metrics(100), result: { deaths: {} } },
        fullBaseline: { deaths: {} },
        playerHrid: ME,
    };
}
const judged = (change) => {
    const input = loser();
    change(input);
    return isClearLoser(input);
};

describe('isClearLoser', () => {
    test('a loser on every axis stops', () => {
        expect(isClearLoser(loser())).toBe(true);
    });

    test.each([
        ['dps', -2],
        ['xp', -2],
        ['encounters', -2],
    ])('kept when %s could still be a gain at three errors', (key, delta) => {
        expect(judged(({ row }) => (row.deltas[key] = delta))).toBe(false);
    });

    test('kept when profit could still be a gain, its error read on the gold moving, not on the net', () => {
        // 50/h short of the baseline; 2% of the 1,000/h moving is 20, so three errors reach +10
        expect(judged(({ row }) => (row.noise.profit = 2))).toBe(false);
    });

    test('encounters that did not move at all are no gain', () => {
        expect(
            judged(({ row }) => {
                row.deltas.encounters = 0;
                row.noise.encounters = 0;
            })
        ).toBe(true);
    });

    test.each(['dps', 'xp', 'profit'])('kept when %s did not move at all, with no noise', (key) => {
        expect(
            judged(({ row }) => {
                row.noise[key] = 0;
                if (key === 'profit') row.metrics.profitPerHour = 100;
                else row.deltas[key] = 0;
            })
        ).toBe(false);
    });

    test.each(['dps', 'xp', 'profit', 'encounters'])('kept when the %s error was not measured', (key) => {
        expect(judged(({ row }) => (row.noise.pairedBy[key] = false))).toBe(false);
    });

    test.each(['dps', 'xp', 'profit', 'encounters'])('kept when the %s error is missing or infinite', (key) => {
        expect(judged(({ row }) => delete row.noise[key])).toBe(false);
        expect(judged(({ row }) => (row.noise[key] = null))).toBe(false);
        expect(judged(({ row }) => (row.noise[key] = Infinity))).toBe(false);
    });

    test.each([
        ['an unpriced added cost', ({ row }) => (row.costUnpriced = ['/items/cake'])],
        ['an estimated added cost', ({ row }) => (row.costEstimated = ['/items/cake'])],
        ['an unpriced cost in the baseline', ({ base }) => (base.metrics.unpricedCost = ['/items/cake'])],
        ['an unpriced cost in the candidate', ({ row }) => (row.metrics.unpricedCost = ['/items/cake'])],
        ['an estimated cost in the baseline', ({ base }) => (base.metrics.estimatedCost = ['/items/cake'])],
        ['an estimated cost in the candidate', ({ row }) => (row.metrics.estimatedCost = ['/items/cake'])],
        ['fewer deaths than the short baseline', ({ row }) => (row.deltas.deaths = -100)],
        ['no purchase price', ({ row }) => (row.cost = null)],
        ['an unread metric', ({ row }) => (row.metrics.dps = NaN)],
        ['an unread baseline metric', ({ base }) => delete base.metrics.xpPerHour],
        ['a combat level', ({ row }) => (row.candidate = { type: 'combat_level', cost: 5 })],
    ])('kept with %s', (_name, change) => {
        expect(judged(change)).toBe(false);
    });

    describe('deaths, when the full baseline has some to reduce', () => {
        const deadly = (change = () => {}) =>
            judged((input) => {
                input.fullBaseline.deaths[ME] = 40;
                input.base.result.deaths[ME] = 4;
                input.row.deltas.deaths = 200;
                input.row.noise.deaths = 50;
                change(input);
            });

        test('clearly more deaths stops', () => {
            expect(deadly()).toBe(true);
        });
        test('kept when fewer deaths is within three errors', () => {
            expect(deadly(({ row }) => (row.deltas.deaths = 100))).toBe(false);
        });
        test('kept when the short baseline saw none', () => {
            expect(deadly(({ base }) => (base.result.deaths[ME] = 0))).toBe(false);
        });
        test('kept when the error is missing', () => {
            expect(deadly(({ row }) => delete row.noise.deaths)).toBe(false);
        });
        test('kept when the delta is unread', () => {
            expect(deadly(({ row }) => delete row.deltas.deaths)).toBe(false);
        });
    });
});

describe('earlyStopShortHours', () => {
    const run = { enabled: true, hours: 96, precision: null, paired: true };
    test('hours/16, at least 6, from 48 hours', () => {
        expect(earlyStopShortHours(run)).toBe(6);
        expect(earlyStopShortHours({ ...run, hours: 48 })).toBe(6);
        expect(earlyStopShortHours({ ...run, hours: 480 })).toBe(30);
    });
    test.each([
        ['off', { enabled: false }],
        ['under 48 hours', { hours: 47 }],
        ['a precision target', { precision: {} }],
        ['unpaired', { paired: false }],
    ])('null when %s', (_name, change) => {
        expect(earlyStopShortHours({ ...run, ...change })).toBeNull();
    });
});

describe('canStopEarly', () => {
    test('never a combat level or a candidate with no price; a free one can', () => {
        expect(canStopEarly({ type: 'combat_level', cost: 0 })).toBe(false);
        expect(canStopEarly({ type: 'scroll', cost: null })).toBe(false);
        expect(canStopEarly({ type: 'ability_order', cost: 0 })).toBe(true);
    });
});

describe('stoppedEarlySummaryText', () => {
    test('counts the stopped rows, empty when none', () => {
        const stopped = { stoppedEarly: { hours: 6.25 } };
        expect(stoppedEarlySummaryText([{}, {}])).toBe('');
        expect(stoppedEarlySummaryText([stopped, {}])).toMatch(/^1 option stopped after a 6\.25 h short run/);
        expect(stoppedEarlySummaryText([stopped, stopped])).toMatch(/^2 options stopped/);
    });
});
