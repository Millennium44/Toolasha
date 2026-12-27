/**
 * The early-stop rule. The unacceptable outcome is stopping a candidate that could be a gain, so every "keep" case
 * starts from a row that stops and changes one thing.
 */
import { describe, test, expect, vi } from 'vitest';

vi.mock('./trigger-tuning.js', () => ({
    profitScale: (b) => Math.max(Math.abs(b.profit || 0), b.revenue || 0, b.cost || 0, 1),
}));

const {
    canStopEarly,
    earlyStopShortHours,
    isClearLoser,
    isOutOfPlaces,
    onBaseline,
    poolStretches,
    rankReading,
    stageHours,
    stoppedEarlySummaryText,
} = await import('./early-stop.js');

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
        ['an unpriced drop in the baseline', ({ base }) => (base.metrics.unpriced = ['/items/rare_drop'])],
        ['an unpriced drop in the candidate', ({ row }) => (row.metrics.unpriced = ['/items/rare_drop'])],
        ['fewer deaths than the short baseline', ({ row }) => (row.deltas.deaths = -100)],
        ['no purchase price', ({ row }) => (row.cost = null)],
        ['an unread metric', ({ row }) => (row.metrics.dps = NaN)],
        ['an unread baseline metric', ({ base }) => delete base.metrics.xpPerHour],
        ['a combat level', ({ row }) => (row.candidate = { type: 'combat_level', cost: 5 })],
    ])('kept with %s', (_name, change) => {
        expect(judged(change)).toBe(false);
    });

    test('never judged when the full baseline has deaths, however much more the candidate dies', () => {
        expect(
            judged((input) => {
                input.fullBaseline.deaths[ME] = 1;
                input.base.result.deaths[ME] = 1;
                input.row.deltas.deaths = 200;
                input.row.noise.deaths = 1;
            })
        ).toBe(false);
    });

    test('kept with no full baseline', () => {
        expect(judged((input) => delete input.fullBaseline)).toBe(false);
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
        expect(stoppedEarlySummaryText([stopped, {}])).toBe(
            "1 option was ruled out after a 6.25 h quick run; its figures are that run's."
        );
        expect(stoppedEarlySummaryText([stopped, stopped])).toMatch(
            /^2 options were ruled out after a 6\.25 h quick run; their figures/
        );
    });

    test('says each reason apart, with the hours it covers', () => {
        const row = (hours, reason) => ({ stoppedEarly: { hours, ...(reason ? { reason } : {}) } });
        expect(stoppedEarlySummaryText([row(6), row(24, 'places'), row(6, 'places'), row(12, 'stop'), {}])).toBe(
            '1 option was ruled out after a 6 h quick run; 2 options were stopped at 6 to 24 h, settled out of the top 5; ' +
                "1 option was cut short by Stop at 12 h; their figures are that run's."
        );
    });
});

describe('stages', () => {
    test('add up to the run, the first being the short run', () => {
        expect(stageHours(100, 6.25)).toEqual([6.25, 18.75, 25, 50]);
        expect(stageHours(48, 6)).toEqual([6, 6, 12, 24]);
    });

    const stretch = (hours, dps, noise, extra = {}) => ({
        hours,
        metrics: metrics(100, { dps, unpricedCost: [`/items/${dps}`], unpricedCostRates: { tea: dps } }),
        base: metrics(100),
        noise: {
            dps: noise,
            xp: 1,
            profit: 1,
            encounters: 1,
            deaths: 141,
            pairedBy: { dps: true, xp: true, profit: true, encounters: true, deaths: false },
        },
        deaths: { baseline: 0, upgraded: 0 },
        ...extra,
    });

    test('stretches pool by their hours: figures averaged, errors in quadrature, name lists joined', () => {
        const pooled = poolStretches([stretch(6, 110, 4), stretch(18, 102, 2)]);
        expect(pooled.hours).toBe(24);
        expect(pooled.metrics.dps).toBeCloseTo((6 * 110 + 18 * 102) / 24);
        expect(pooled.noise.dps).toBeCloseTo(Math.hypot(6 * 4, 18 * 2) / 24);
        expect(pooled.metrics.unpricedCost).toEqual(['/items/110', '/items/102']);
        expect(pooled.metrics.unpricedCostRates.tea).toBeCloseTo((6 * 110 + 18 * 102) / 24);
    });

    test('profit’s error is added up as gold, whatever each stretch’s baseline earned', () => {
        const part = (hours, base) => ({ ...stretch(hours, 100, 1), base: metrics(base), metrics: metrics(base) });
        const [a, b] = [part(6, 1_000_000), part(6, 3_000_000)];
        const scale = ({ base: m }) => Math.max(Math.abs(m.profitPerHour), m.revenuePerHour, m.costPerHour);
        const pooled = poolStretches([a, b]);
        expect(pooled.noise.profit * scale(pooled)).toBeCloseTo(Math.hypot(scale(a), scale(b)) / 2);
    });

    test('one stretch with an assumed error leaves the metric unmeasured; deaths are judged on all their counts', () => {
        const assumed = stretch(18, 102, 2, { deaths: { baseline: 1, upgraded: 4 } });
        assumed.noise.pairedBy = { ...assumed.noise.pairedBy, dps: false };
        const pooled = poolStretches([stretch(6, 110, 4, { deaths: { baseline: 3, upgraded: 0 } }), assumed]);
        expect(pooled.noise.pairedBy).toMatchObject({ dps: false, xp: true, deaths: false });
        expect(pooled.deaths).toEqual({ baseline: 4, upgraded: 4 });
        expect(pooled.noise.deaths).toBeCloseTo((Math.sqrt(8) / 4) * 100);
    });
});

describe('onBaseline', () => {
    const measured = (extra = {}) => ({
        hours: 6,
        metrics: metrics(540_000, { dps: 110, deathsPerHour: 0 }),
        base: metrics(500_000, { deathsPerHour: 2 }),
        noise: { dps: 2, xp: 1, profit: 1, encounters: 1, deaths: 50 },
        deaths: { baseline: 12, upgraded: 0 },
        ...extra,
    });

    test('rates keep their share, profit its gold and the gold of its error, deaths their difference', () => {
        const table = metrics(1_000_000, { dps: 200, deathsPerHour: 1 });
        const moved = onBaseline(measured(), table);
        expect(moved.metrics.dps).toBeCloseTo(220);
        expect(moved.noise.dps).toBe(2);
        expect(moved.metrics.profitPerHour).toBe(1_040_000);
        const scale = (m) => Math.max(Math.abs(m.profitPerHour), m.revenuePerHour, m.costPerHour);
        expect(moved.noise.profit * scale(table)).toBeCloseTo(scale(measured().base));
        // A count never goes below nothing
        expect(moved.metrics.deathsPerHour).toBe(0);
        expect(moved.noise.deaths).toBe(100);
        expect(moved).toMatchObject({ base: table, paired: measured().base, deaths: { baseline: 12, upgraded: 0 } });
    });

    test('a rate the paired baseline had none of keeps its difference, and nothing is NaN', () => {
        const none = measured({ base: metrics(0, { dps: 0 }), metrics: metrics(-5, { dps: 10 }) });
        const moved = onBaseline(none, metrics(0, { dps: 100 }));
        expect(moved.metrics).toMatchObject({ dps: 110, profitPerHour: -5 });
        expect(Object.values(moved.noise).every(Number.isFinite)).toBe(true);
    });

    test('its own baseline changes nothing', () => {
        const same = measured();
        expect(onBaseline(same, same.base)).toBe(same);
    });
});

describe('isOutOfPlaces', () => {
    const reading = (fight, gain, { cost = 100, error = 0.1 } = {}) => ({
        fight,
        cost,
        gains: Object.fromEntries(['dps', 'xp', 'encounters', 'profit'].map((key) => [key, { gain, error }])),
    });
    const five = (extra) => [1, 2, 3, 4, 5].map((fight) => reading(fight, 10, extra));

    test('five fights clearly ahead on every figure', () => {
        expect(isOutOfPlaces(reading('me', 5), five())).toBe(true);
        expect(isOutOfPlaces(reading('me', 5), five().slice(1))).toBe(false);
    });

    test('a loss is out without anything ahead; a figure that could be either is not settled', () => {
        expect(isOutOfPlaces(reading('me', -5), [])).toBe(true);
        expect(isOutOfPlaces(reading('me', -0.1), five())).toBe(false);
        expect(isOutOfPlaces(reading('me', 0.1), five())).toBe(false);
    });

    test.each([
        ['ahead by less than their error', reading('me', 5), five({ error: 3 })],
        ['copies of one fight', reading('me', 5), Array.from({ length: 8 }, () => reading('same', 10))],
        ['its own fight', reading('me', 5), Array.from({ length: 8 }, () => reading('me', 10))],
        ['ahead only on the raw gain', reading('me', 5, { cost: 10 }), five()],
        ['ahead only for their cost', reading('me', 5), [1, 2, 3, 4, 5].map((f) => reading(f, 4, { cost: 1 }))],
        ['a free gain', reading('me', 5, { cost: 0 }), five()],
        ['an error it cannot read', reading('me', 5, { error: NaN }), five()],
        ['nothing to read', null, five()],
        ['others whose error cannot be read', reading('me', 5), five({ error: NaN })],
    ])('not out: %s', (_name, mine, readings) => {
        expect(isOutOfPlaces(mine, readings)).toBe(false);
    });

    test('a settled free gain is ahead of a purchase for its cost', () => {
        expect(isOutOfPlaces(reading('me', 5), five({ cost: 0 }))).toBe(true);
    });

    test('the rankings leave out a combat level, an ability order and a row without a price', () => {
        const { row, base } = loser();
        expect(rankReading(row, base.metrics, 1).gains.profit).toEqual({ gain: -50, error: 10 });
        for (const change of [
            { candidate: { type: 'combat_level' } },
            { candidate: { abilityOrder: true } },
            { cost: null },
        ]) {
            expect(rankReading({ ...row, ...change }, base.metrics, 1)).toBeNull();
        }
        // A profit gain with an unpriced cost in it puts nothing behind it
        expect(rankReading({ ...row, costUnpriced: ['tea'] }, base.metrics, 1).gains.profit).toBeUndefined();
    });
});
