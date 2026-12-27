/**
 * That a rate is bounded by what the market will actually take.
 *
 * The case this exists for is the one a user reported with a screenshot: a
 * method quoted at 134.3B/hr whose output trades once a week. The price is real,
 * the rate is fiction, and every number between them was already correct — the
 * missing step was that somebody has to buy the thing.
 *
 * The two constants are judgement calls and are tested as such: the share of a
 * market one player can take, and how far ahead a total is allowed to count.
 * Both are asserted through behaviour rather than by reading the constant back,
 * so a change to either shows up here as a changed verdict.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import config from '../../core/config.js';

const history = vi.hoisted(() => ({
    rows: {},
    calls: [],
    hasVolume: true,
    // Whether pooled history is switched on at all, independent of which pool
    // (mooket I/II) is selected.
    enabled: true,
    // A request that must not settle until the test releases it, so a test can
    // observe several in-flight at once instead of only ever seeing them one at
    // a time (the mock has no real network delay to make that visible otherwise).
    hang: false,
    pending: [],
    // An item whose fetch throws, to check that one failure does not take the
    // rest of a concurrent sweep down with it.
    failFor: null,
    // How long the pool has left of a cool-down; a function lets a test make the read itself fail
    cooldownMs: 0,
    // Mooket I with mooket II's volume merged in is key 'mooket1' with a variant
    variant: undefined,
}));

// The code under test reads the live singleton through the bridge (split build); hand it the mocked module.
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const mockedmarketHistoryAPI = await import('../market/mooket/market-history-api.js');
    return {
        ...original,
        marketHistoryAPI: () => original.marketHistoryAPI() || mockedmarketHistoryAPI.default,
    };
});

vi.mock('../market/mooket/market-history-api.js', () => ({
    default: {
        fetchHistory: async (itemHrid, level, days) => {
            history.calls.push({ itemHrid, level, days });
            if (!history.enabled) return null;
            if (history.failFor === itemHrid) throw new Error('the pool did not answer in time');
            if (history.hang) {
                return new Promise((resolve) => {
                    history.pending.push({ itemHrid, resolve: () => resolve(history.rows[itemHrid] ?? null) });
                });
            }
            return history.rows[itemHrid] ?? null;
        },
        currentSource: () => ({
            key: history.hasVolume ? 'mooket2' : 'mooket1',
            hasVolume: history.hasVolume,
            variant: history.variant,
        }),
        cooldownRemainingMs: () =>
            typeof history.cooldownMs === 'function' ? history.cooldownMs() : history.cooldownMs,
        get enabled() {
            return history.enabled;
        },
    },
}));

const {
    dailyVolume,
    absorbablePerHour,
    describeVelocity,
    boundPace,
    describeBound,
    sellThrottle,
    applySellLimit,
    applyInputNote,
    applyLiquidityLimits,
    resetLiquidityCache,
    liquidityShare,
    LIQUIDITY_HORIZON_DAYS,
    volumeCooldownMs,
} = await import('./market-liquidity.js');

/**
 * History rows for an item that trades `perDay` units a day for 30 days.
 * @param {number} perDay - Units traded each day
 * @returns {Array<Object>} Rows in the shape the pooled server sends
 */
function tradedAt(perDay) {
    const day = 86_400;
    const start = Math.floor(Date.now() / 1000) - 30 * day;
    return Array.from({ length: 30 }, (_, index) => ({
        time: start + index * day,
        a: 1000,
        b: 900,
        p: 950,
        v: perDay,
    }));
}

beforeEach(() => {
    resetLiquidityCache();
    history.rows = {};
    history.calls = [];
    history.hasVolume = true;
    history.enabled = true;
    history.hang = false;
    history.pending = [];
    history.failFor = null;
    history.variant = undefined;
});

describe('measuring how fast an item sells', () => {
    test('averages the traded volume over the window', async () => {
        history.rows['/items/log'] = tradedAt(240);
        const volume = await dailyVolume('/items/log');

        expect(volume.known).toBe(true);
        expect(volume.unitsPerDay).toBeCloseTo(240, 6);
    });

    test('a source with no volume is unknown, not a measured zero, and is not even fetched', async () => {
        // mooket I carries no volume; its silence must not read as "sells nothing"
        history.hasVolume = false;
        history.rows['/items/log'] = tradedAt(240);

        const volume = await dailyVolume('/items/log');

        expect(volume.known).toBe(false);
        expect(volume.unitsPerDay).toBe(0);
        expect(history.calls).toHaveLength(0);
    });

    test('switching history sources does not reuse a volume measurement from the previous pool', async () => {
        history.rows['/items/log'] = tradedAt(1);
        expect((await dailyVolume('/items/log')).known).toBe(true);

        history.hasVolume = false;
        expect((await dailyVolume('/items/log')).known).toBe(false);
        expect(history.calls).toHaveLength(1);
        const { measured } = await applyLiquidityLimits([
            { label: 'Make logs', goldPerHour: 100, sells: [{ itemHrid: '/items/log', unitsPerHour: 1 }] },
        ]);
        expect(measured).toBe(false);

        history.hasVolume = true;
        expect((await dailyVolume('/items/log')).known).toBe(true);
        expect(history.calls).toHaveLength(1);
    });

    test('asks the server once per item, however often it is asked', async () => {
        history.rows['/items/log'] = tradedAt(240);
        await dailyVolume('/items/log');
        await dailyVolume('/items/log');
        await dailyVolume('/items/log');

        expect(history.calls).toHaveLength(1);
    });

    test('no history at all is not a measured zero, and does not bound anything', async () => {
        // The pooled-history setting is off, or the server did not answer.
        // Crushing every rate because a third-party server is down would be
        // conservative in the way that unplugging the computer is.
        const volume = await dailyVolume('/items/unknown');

        expect(volume.known).toBe(false);
        expect(absorbablePerHour(volume)).toBe(Infinity);
    });

    test('a measurement from while pooled history was on is not served back once it is turned off', async () => {
        history.rows['/items/log'] = tradedAt(240);
        expect((await dailyVolume('/items/log')).known).toBe(true);

        // Turning pooled history off must not let the stale "known" answer from
        // while it was on keep bounding rates — the module's own contract is
        // that disabled history means nothing is known about anything.
        history.enabled = false;
        const disabled = await dailyVolume('/items/log');
        expect(disabled.known).toBe(false);

        const { measured } = await applyLiquidityLimits([
            { label: 'Cut logs', goldPerHour: 100, sells: [{ itemHrid: '/items/log', unitsPerHour: 1 }] },
        ]);
        expect(measured).toBe(false);

        // Turning it back on must not still be blocked by anything filed under
        // the disabled state either.
        history.enabled = true;
        expect((await dailyVolume('/items/log')).known).toBe(true);
    });

    test('an in-flight lookup started while history was on settles under the on state, not the off one', async () => {
        history.rows['/items/log'] = tradedAt(240);
        history.hang = true;

        const inFlight = dailyVolume('/items/log');
        await Promise.resolve();
        await Promise.resolve();

        // The setting flips while the request from before the flip is still out
        history.enabled = false;

        history.pending.forEach((entry) => entry.resolve());
        history.pending = [];
        history.hang = false;
        const resolved = await inFlight;
        expect(resolved.known).toBe(true);

        // The answer that just landed must not be handed back to a caller
        // asking under the now-current (disabled) state.
        const askedNow = await dailyVolume('/items/log');
        expect(askedNow.known).toBe(false);
    });

    test('an unknown answer is asked again later, so turning history on is picked up', async () => {
        const first = await dailyVolume('/items/later');
        expect(first.known).toBe(false);

        // Pooled history switched on: the next ask measures instead of repeating "unknown"
        history.rows['/items/later'] = tradedAt(5);
        const second = await dailyVolume('/items/later');
        expect(second.known).toBe(true);
    });

    test('history showing no trades is an answer, and bounds all the way down', async () => {
        history.rows['/items/dust'] = tradedAt(0);
        const volume = await dailyVolume('/items/dust');

        expect(volume.known).toBe(true);
        expect(absorbablePerHour(volume)).toBe(0);
    });

    test('you are assumed to be one seller among several, not the market', async () => {
        history.rows['/items/log'] = tradedAt(240);
        const volume = await dailyVolume('/items/log');

        expect(absorbablePerHour(volume)).toBeCloseTo((0.25 * 240) / 24, 9);
        expect(liquidityShare()).toBe(0.25);
    });
});

describe('saying a velocity the way somebody reading a chart would', () => {
    test('counts per day when there is more than one a day', () => {
        expect(describeVelocity({ unitsPerDay: 340, known: true })).toBe('~340/day');
    });

    test('counts per week when there is not', () => {
        expect(describeVelocity({ unitsPerDay: 1 / 7, known: true })).toBe('~1/week');
    });

    test('counts per month when there is barely that', () => {
        expect(describeVelocity({ unitsPerDay: 2 / 30, known: true })).toBe('~2/month');
    });

    test('says so outright when nothing traded', () => {
        expect(describeVelocity({ unitsPerDay: 0, known: true })).toBe('has not traded');
    });
});

describe('bounding a rate by its slowest-selling output', () => {
    /** The reported case: one charm a week, quoted in the billions per hour */
    const charm = () => ({
        label: 'Decompose Master Tailoring Charm',
        kind: 'alchemy',
        itemHrid: '/items/master_tailoring_charm',
        goldPerHour: 134_300_000_000,
        sells: [{ itemHrid: '/items/tailoring_essence', name: 'Tailoring Essence', unitsPerHour: 500 }],
        sustainable: {
            gold: 277_000_000,
            goldPerUnit: 40_000_000,
            units: 6.925,
            unitLabel: 'Master Tailoring Charm',
            verb: 'Decompose',
        },
    });

    test('an output that sells once a week crushes the rate to honest levels', async () => {
        history.rows['/items/tailoring_essence'] = tradedAt(1 / 7);
        const bounded = await applySellLimit(charm());

        // 0.25 of 1/7 a day, spread over 24 hours, against 500 an hour wanted
        const allowedPerHour = (0.25 * (1 / 7)) / 24;
        expect(bounded.goldPerHour).toBeCloseTo(134_300_000_000 * (allowedPerHour / 500), 3);
        expect(bounded.goldPerHour).toBeLessThan(1_000_000);
    });

    test('and says why, in the words of the chart it came from', async () => {
        history.rows['/items/tailoring_essence'] = tradedAt(1 / 7);
        const bounded = await applySellLimit(charm());

        expect(bounded.limits[0].kind).toBe('volume');
        expect(bounded.limits[0].note).toBe('limited by market volume (~1/week)');
        expect(bounded.limits[0].detail).toContain('Tailoring Essence');
    });

    test('the total it is worth is cut to what a week of selling can realize', async () => {
        history.rows['/items/tailoring_essence'] = tradedAt(1 / 7);
        const bounded = await applySellLimit(charm());

        // A windfall you can only unwind over years is not money the next step
        // of a plan can spend
        expect(bounded.sustainable.gold).toBeCloseTo(bounded.goldPerHour * LIQUIDITY_HORIZON_DAYS * 24, 6);
        expect(bounded.sustainable.gold).toBeLessThan(277_000_000);
        expect(bounded.sustainable.units).toBeCloseTo(bounded.sustainable.gold / 40_000_000, 9);
    });

    test('a liquid output leaves the rate exactly as it was', async () => {
        history.rows['/items/tailoring_essence'] = tradedAt(1_000_000);
        const rate = charm();
        const bounded = await applySellLimit(rate);

        expect(bounded).toBe(rate);
        expect(bounded.limits).toBeUndefined();
    });

    test('the slowest output is the one that binds, not the first', async () => {
        history.rows['/items/fast'] = tradedAt(100_000);
        history.rows['/items/slow'] = tradedAt(24);
        const bounded = await applySellLimit({
            label: 'Cook Stew',
            goldPerHour: 1_000_000,
            sells: [
                { itemHrid: '/items/fast', unitsPerHour: 10 },
                { itemHrid: '/items/slow', unitsPerHour: 10 },
            ],
        });

        // 0.25 * 24/day = 6/day = 0.25/hr against 10/hr wanted
        expect(bounded.goldPerHour).toBeCloseTo(1_000_000 * (0.25 / 10), 6);
        expect(bounded.limits[0].itemHrid).toBe('/items/slow');
    });

    test('a ceiling of null is absent, not zero — the throttle must not invent one', async () => {
        history.rows['/items/tailoring_essence'] = tradedAt(1 / 7);
        const rate = { ...charm(), sustainable: { ...charm().sustainable, gold: null } };

        const bounded = await applySellLimit(rate);

        // The pace is still throttled, but Number(null) is 0 and min(0, …)
        // used to stamp a hard ceiling of nothing onto a cap that had none
        expect(bounded.goldPerHour).toBeLessThan(1_000_000);
        expect(bounded.sustainable.gold).toBeNull();
    });

    test('an uncapped method stays uncapped — a throttle is not a ceiling', async () => {
        history.rows['/items/milk'] = tradedAt(24);
        const bounded = await applySellLimit({
            label: 'Milk a Cow',
            goldPerHour: 1_000_000,
            sustainable: { unbounded: true },
            sells: [{ itemHrid: '/items/milk', unitsPerHour: 1000 }],
        });

        expect(bounded.goldPerHour).toBeLessThan(1_000_000);
        expect(bounded.sustainable).toEqual({ unbounded: true });
    });

    test('coins are not sold, so a method paid in coins is not throttled', async () => {
        const rate = {
            label: 'Coinify',
            goldPerHour: 5_000_000,
            sells: [{ itemHrid: '/items/coin', unitsPerHour: 1 }],
        };
        expect(await applySellLimit(rate)).toBe(rate);
        expect(history.calls).toHaveLength(0);
    });

    test('a rate that names nothing it sells is left alone rather than guessed at', async () => {
        const rate = { label: 'Fly Zone T2', goldPerHour: 2_100_000 };
        expect(await applySellLimit(rate)).toBe(rate);
    });
});

describe('bounding each output on its own where its earnings are known', () => {
    /** @returns {{sold: Object, volume: Object, share: number}} */
    const output = (name, revenuePerHour, share) => ({
        sold: { itemHrid: `/items/${name}`, name, unitsPerHour: 10, revenuePerHour },
        volume: { unitsPerDay: 24, known: true },
        share,
    });

    test('a slow seller loses only its own unsold copies; the rest keep their full rate', () => {
        // 900 in revenue less 100 of costs; nine tenths of the slow book's 100 goes unsold
        const bound = boundPace(800, [output('slow', 100, 0.1), output('fast', 800, 1)]);
        expect(bound.throttle).toBeCloseTo((800 - 90) / 800, 10);
        expect(bound.binding.name).toBe('slow');
        expect(bound.pace).toBe(1);
        expect(describeBound(bound)).toContain('slow trades ~24/day (room for 10% of yours)');
        expect(describeBound(bound)).toContain('every other output keeps its full rate');
    });

    test('several slow sellers each lose their own, worst loss named first', () => {
        const bound = boundPace(800, [output('a', 200, 0.5), output('b', 400, 0.25), output('c', 300, 1)]);
        expect(bound.throttle).toBeCloseTo((800 - 100 - 300) / 800, 10);
        expect(bound.short.map((entry) => entry.name)).toEqual(['b', 'a']);
    });

    test('where the pile costs more than the rest earns, the pace slows to the slow seller instead', () => {
        // Full pace: 100 - 900 x 0.5 < 0. At half pace: 50
        const bound = boundPace(100, [output('main', 900, 0.5), output('side', 50, 1)]);
        expect(bound.throttle).toBeCloseTo(0.5, 10);
        expect(bound.pace).toBe(0.5);
        expect(describeBound(bound)).toContain('at a slower pace');
    });

    test('is never below what the slowest output alone would leave', () => {
        for (const gold of [10, 300, 900]) {
            for (const shares of [
                [0.1, 0.6, 1],
                [0.4, 0.4, 0.4],
                [0, 1, 1],
                [0.01, 0.9, 0.2],
            ]) {
                const outputs = [output('a', 300, shares[0]), output('b', 300, shares[1]), output('c', 300, shares[2])];
                expect(boundPace(gold, outputs).throttle).toBeGreaterThanOrEqual(Math.min(...shares) - 1e-9);
            }
        }
    });

    test('an output with no known earnings puts the whole method back on its slowest seller', () => {
        const bound = boundPace(800, [output('slow', undefined, 0.1), output('fast', 800, 1)]);
        expect(bound.throttle).toBe(0.1);
        expect(describeBound(bound)).toBe('slow trades ~24/day, and you are not the only seller.');
        const idle = { ...bound.binding, volume: { unitsPerDay: 0, known: true } };
        expect(describeBound({ ...bound, binding: idle })).toBe(
            'slow has not traded, and you are not the only seller.'
        );
    });

    test('a slow output that earns nothing costs nothing', () => {
        expect(boundPace(800, [output('junk', 0, 0.01), output('fast', 900, 1)]).throttle).toBe(1);
    });

    test('an output with no name is named from its hrid', () => {
        const nameless = output('umbral_leather', 100, 0.1);
        delete nameless.sold.name;
        expect(describeBound(boundPace(800, [nameless]))).toContain('Umbral Leather trades');
    });

    test('a long list of slow sellers is cut short', () => {
        const bound = boundPace(
            6000,
            [1, 2, 3, 4, 5, 6].map((n) => output(`book${n}`, n * 100, 0.5))
        );
        expect(describeBound(bound)).toContain('book3 trades');
        expect(describeBound(bound)).toContain('and 2 more');
        expect(describeBound(bound)).not.toContain('book2 ');
    });

    test('a planner rate that carries earnings per output is bounded the same way', async () => {
        history.rows['/items/slow'] = tradedAt(24);
        history.rows['/items/fast'] = tradedAt(1_000_000);
        const rate = await applySellLimit({
            goldPerHour: 800,
            sells: [
                // 0.25 x 24 a day is 0.25 an hour, a quarter of the one wanted
                { itemHrid: '/items/slow', unitsPerHour: 1, revenuePerHour: 100 },
                { itemHrid: '/items/fast', unitsPerHour: 1, revenuePerHour: 800 },
            ],
        });
        expect(rate.goldPerHour).toBeCloseTo(725, 6);
    });

    test('stock in hand is worth less where copies go unsold, and the same where the pace slows', async () => {
        history.rows['/items/slow'] = tradedAt(24);
        history.rows['/items/fast'] = tradedAt(1_000_000);
        const stock = { gold: 8_000, goldPerUnit: 800, units: 10, unitLabel: 'Book', verb: 'Transmute' };
        const full = await applySellLimit({
            goldPerHour: 800,
            sells: [
                { itemHrid: '/items/slow', unitsPerHour: 1, revenuePerHour: 100 },
                { itemHrid: '/items/fast', unitsPerHour: 1, revenuePerHour: 800 },
            ],
            sustainable: stock,
        });
        // Every action loses 75 of the slow output: ten units make 7,250, not 8,000
        expect(full.sustainable.gold).toBeCloseTo(7_250, 6);
        expect(full.sustainable.goldPerUnit).toBeCloseTo(725, 6);
        expect(full.sustainable.units).toBeCloseTo(10, 6);

        const slowed = await applySellLimit({
            goldPerHour: 800,
            sells: [{ itemHrid: '/items/slow', unitsPerHour: 1, revenuePerHour: 4_000 }],
            sustainable: stock,
        });
        expect(slowed.goldPerHour).toBeCloseTo(200, 6);
        expect(slowed.sustainable.goldPerUnit).toBeCloseTo(800, 6);
        expect(slowed.sustainable.gold).toBeCloseTo(8_000, 6);
    });
});

describe('measuring several outputs without serializing the network', () => {
    test('fetches outputs concurrently, bounded rather than all at once', async () => {
        // Sized past the concurrency bound so the fan-out has to prove it is
        // bounded, not just that it overlaps at all.
        const items = ['/items/a', '/items/b', '/items/c', '/items/d', '/items/e', '/items/f'];
        for (const item of items) history.rows[item] = tradedAt(10);
        history.hang = true;

        const throttlePromise = sellThrottle(items.map((itemHrid) => ({ itemHrid, unitsPerHour: 1 })));

        // Let the synchronous fan-out finish starting its first wave before we look.
        await Promise.resolve();
        await Promise.resolve();

        // Overlapping in-flight calls, not a wall-clock measurement: more than one
        // request is outstanding at once, and it stops well short of firing all six.
        expect(history.pending.length).toBeGreaterThan(1);
        expect(history.pending.length).toBeLessThan(items.length);
        expect(history.calls.length).toBe(history.pending.length);

        // Release what is waiting, and let anything the pool still has queued
        // resolve immediately from here rather than tick-counting a refill chain.
        history.pending.forEach((entry) => entry.resolve());
        history.pending = [];
        history.hang = false;
        await throttlePromise;
    });

    test('two concurrent asks for the same item fold onto one fetch', async () => {
        history.rows['/items/log'] = tradedAt(240);

        const [a, b] = await Promise.all([dailyVolume('/items/log'), dailyVolume('/items/log')]);

        expect(history.calls).toHaveLength(1);
        expect(a).toEqual(b);
        expect(a.known).toBe(true);
        expect(a.unitsPerDay).toBeCloseTo(240, 6);
    });

    test('a failing item is settled as unknown volume and does not affect the others', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        history.failFor = '/items/broken';
        history.rows['/items/log'] = tradedAt(1 / 7);

        const { throttle, binding } = await sellThrottle([
            { itemHrid: '/items/broken', unitsPerHour: 10 },
            { itemHrid: '/items/log', unitsPerHour: 500 },
        ]);

        // The healthy, slow-selling output still binds and throttles normally —
        // the broken one reads as "no volume known" (Infinity allowed), so it
        // never competes to bind and never rejects the pool it shares with others.
        expect(binding.itemHrid).toBe('/items/log');
        expect(throttle).toBeCloseTo((0.25 * (1 / 7)) / 24 / 500, 9);

        const broken = await dailyVolume('/items/broken');
        expect(broken.known).toBe(false);

        vi.restoreAllMocks();
    });

    test('the figures come out identical to a serial measurement — this is about when, not what', async () => {
        history.rows['/items/fast'] = tradedAt(100_000);
        history.rows['/items/slow'] = tradedAt(24);

        const { throttle, binding } = await sellThrottle([
            { itemHrid: '/items/fast', unitsPerHour: 10 },
            { itemHrid: '/items/slow', unitsPerHour: 10 },
        ]);

        // Same figures the pre-existing "slowest output binds" case pins.
        expect(throttle).toBeCloseTo(0.25 / 10, 6);
        expect(binding.itemHrid).toBe('/items/slow');
    });
});

describe('flagging an input nobody is selling either', () => {
    const decompose = {
        label: 'Decompose Master Tailoring Charm',
        itemHrid: '/items/master_tailoring_charm',
        goldPerHour: 1_000_000,
        sustainable: { gold: 1, unitLabel: 'Master Tailoring Charm' },
    };

    test('a once-a-week input is a note, not a cap', async () => {
        history.rows['/items/master_tailoring_charm'] = tradedAt(1 / 7);
        const noted = await applyInputNote(decompose);

        // The margin already pays for the input, and own stock is already capped
        // — what the book decides is whether you could ever do this again
        expect(noted.goldPerHour).toBe(1_000_000);
        expect(noted.limits[0].kind).toBe('input');
        expect(noted.limits[0].note).toBe('restocking Master Tailoring Charm means buying into a ~1/week book');
    });

    test('an input that has not traded says so in words', async () => {
        history.rows['/items/master_tailoring_charm'] = tradedAt(0);
        const noted = await applyInputNote(decompose);

        expect(noted.limits[0].note).toBe('restocking Master Tailoring Charm means buying an item that has not traded');
    });

    test('an input that trades freely is not worth a line', async () => {
        history.rows['/items/master_tailoring_charm'] = tradedAt(400);
        expect(await applyInputNote(decompose)).toBe(decompose);
    });

    test('an unmeasured input is not accused of anything', async () => {
        expect(await applyInputNote(decompose)).toBe(decompose);
    });
});

describe('bounding a whole ranking', () => {
    test('the fantasy rate falls below the honest one, which is the whole point', async () => {
        history.rows['/items/tailoring_essence'] = tradedAt(1 / 7);
        history.rows['/items/milk'] = tradedAt(50_000);

        const { rates, measured } = await applyLiquidityLimits([
            {
                label: 'Decompose Master Tailoring Charm',
                goldPerHour: 134_300_000_000,
                sells: [{ itemHrid: '/items/tailoring_essence', unitsPerHour: 500 }],
                sustainable: { gold: 277_000_000, goldPerUnit: 40_000_000, units: 6.9 },
            },
            {
                label: 'Milk a Cow',
                goldPerHour: 12_400_000,
                sustainable: { unbounded: true },
                sells: [{ itemHrid: '/items/milk', unitsPerHour: 400 }],
            },
        ]);

        expect(measured).toBe(true);
        expect(rates.map((rate) => rate.label)).toEqual(['Milk a Cow', 'Decompose Master Tailoring Charm']);
    });

    test('a rate whose output has no volume is marked when others were measured, not left looking checked', async () => {
        history.rows['/items/milk'] = tradedAt(50_000);

        const { rates, measured } = await applyLiquidityLimits([
            { label: 'Milk a Cow', goldPerHour: 12_400_000, sells: [{ itemHrid: '/items/milk', unitsPerHour: 400 }] },
            {
                label: 'Brew Mystery',
                goldPerHour: 9_000_000,
                sells: [{ itemHrid: '/items/mystery', unitsPerHour: 10 }],
            },
        ]);

        expect(measured).toBe(true);
        const milk = rates.find((rate) => rate.label === 'Milk a Cow');
        const mystery = rates.find((rate) => rate.label === 'Brew Mystery');
        expect(milk.limits).toBeUndefined();
        expect(mystery.limits).toEqual([expect.objectContaining({ kind: 'unmeasured', itemHrid: '/items/mystery' })]);
        expect(mystery.goldPerHour).toBe(9_000_000);
    });

    test('an unmeasured co-product is marked even when a measured output already limits the rate', async () => {
        history.rows['/items/milk'] = tradedAt(10);

        const { rates } = await applyLiquidityLimits([
            {
                label: 'Milk and Mystery',
                goldPerHour: 12_400_000,
                sells: [
                    { itemHrid: '/items/milk', unitsPerHour: 400 },
                    { itemHrid: '/items/mystery', unitsPerHour: 10 },
                ],
            },
        ]);

        const kinds = rates[0].limits.map((limit) => limit.kind);
        expect(kinds).toContain('volume');
        expect(rates[0].limits).toContainEqual(
            expect.objectContaining({ kind: 'unmeasured', itemHrid: '/items/mystery' })
        );
    });

    test('a run where nothing could be measured says so, and changes nothing', async () => {
        const original = [
            { label: 'Milk a Cow', goldPerHour: 12_400_000, sells: [{ itemHrid: '/items/milk', unitsPerHour: 400 }] },
        ];
        const { rates, measured } = await applyLiquidityLimits(original);

        expect(measured).toBe(false);
        expect(rates[0]).toBe(original[0]);
    });

    test('one bad item does not cost the ranking the rest of its rates', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        history.rows['/items/milk'] = tradedAt(50_000);

        const { rates } = await applyLiquidityLimits([
            {
                label: 'Broken',
                goldPerHour: 1,
                get sells() {
                    throw new Error('nope');
                },
            },
            { label: 'Milk a Cow', goldPerHour: 12_400_000, sells: [{ itemHrid: '/items/milk', unitsPerHour: 400 }] },
        ]);

        expect(rates.map((rate) => rate.label)).toEqual(['Milk a Cow', 'Broken']);
        vi.restoreAllMocks();
    });

    test('every rate’s items compete for the same bound, instead of one rate finishing before the next starts', async () => {
        // One output apiece: the old code let only one of these occupy a slot at
        // a time (the next rate did not get a turn until this one's await
        // returned), even with room in the pool for four.
        const rates = ['/items/a', '/items/b', '/items/c', '/items/d', '/items/e', '/items/f'].map(
            (itemHrid, index) => ({
                label: `Rate ${index}`,
                goldPerHour: 1_000,
                sells: [{ itemHrid, unitsPerHour: 1 }],
            })
        );
        for (const rate of rates) history.rows[rate.sells[0].itemHrid] = tradedAt(10);
        history.hang = true;

        const boundedPromise = applyLiquidityLimits(rates);

        await Promise.resolve();
        await Promise.resolve();

        expect(history.pending.length).toBeGreaterThan(1);
        expect(history.pending.length).toBeLessThan(rates.length);
        expect(history.calls.length).toBe(history.pending.length);

        history.pending.forEach((entry) => entry.resolve());
        history.pending = [];
        history.hang = false;
        await boundedPromise;
    });

    test('a rate whose fields throw when read does not stop the others from being prefetched', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        history.rows['/items/milk'] = tradedAt(50_000);

        const { rates } = await applyLiquidityLimits([
            {
                label: 'Broken',
                goldPerHour: 1,
                get sells() {
                    throw new Error('nope');
                },
            },
            { label: 'Milk a Cow', goldPerHour: 12_400_000, sells: [{ itemHrid: '/items/milk', unitsPerHour: 400 }] },
        ]);

        // The milk item still gets measured — one bad rate did not abort the
        // whole prefetch pass before it reached the healthy ones
        expect(history.calls.map((call) => call.itemHrid)).toContain('/items/milk');
        expect(rates.map((rate) => rate.label)).toEqual(['Milk a Cow', 'Broken']);
        vi.restoreAllMocks();
    });
});

describe('reporting how far a sweep has got', () => {
    const rateFor = (...items) => ({
        label: items.join('+'),
        goldPerHour: 1_000,
        sells: items.map((itemHrid) => ({ itemHrid, unitsPerHour: 1 })),
    });

    test('counts each uncached lookup as it settles, once per distinct item, and says when it is over', async () => {
        // Duplicates across rates and within one rate; one item already measured
        for (const item of ['cached', 'a', 'b', 'c']) history.rows[`/items/${item}`] = tradedAt(10);
        await dailyVolume('/items/cached');
        history.calls = [];
        const reports = [];

        await applyLiquidityLimits(
            [
                rateFor('/items/a', '/items/b', '/items/a'),
                rateFor('/items/b', '/items/cached'),
                rateFor('/items/c', '/items/coin'),
            ],
            { onProgress: (progress) => reports.push(progress && { ...progress }) }
        );

        expect(reports).toEqual([{ done: 1, total: 3 }, { done: 2, total: 3 }, { done: 3, total: 3 }, null]);
        expect(history.calls.map((call) => call.itemHrid).sort()).toEqual(['/items/a', '/items/b', '/items/c']);
    });

    test('a sweep with everything cached, or nothing to look up, reports nothing', async () => {
        history.rows['/items/a'] = tradedAt(10);
        await applyLiquidityLimits([rateFor('/items/a')]);
        const onProgress = vi.fn();

        await applyLiquidityLimits([rateFor('/items/a')], { onProgress });
        await applyLiquidityLimits([], { onProgress });
        await applyLiquidityLimits([{ label: 'Coins only', goldPerHour: 1, sells: [{ itemHrid: '/items/coin' }] }], {
            onProgress,
        });

        expect(onProgress).not.toHaveBeenCalled();
    });

    test('a pool that answers nothing still runs the count to its end instead of freezing it', async () => {
        history.enabled = false; // every lookup settles at once as unknown, as a cool-down does
        const reports = [];

        await applyLiquidityLimits([rateFor('/items/a', '/items/b', '/items/c')], {
            onProgress: (progress) => reports.push(progress && { ...progress }),
        });

        expect(reports.at(-2)).toEqual({ done: 3, total: 3 });
        expect(reports.at(-1)).toBeNull();
    });

    test('a callback that throws does not stop the pricing', async () => {
        const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
        history.rows['/items/milk'] = tradedAt(50_000);

        const { rates, measured } = await applyLiquidityLimits(
            [{ label: 'Milk a Cow', goldPerHour: 12_400_000, sells: [{ itemHrid: '/items/milk', unitsPerHour: 400 }] }],
            {
                onProgress: () => {
                    throw new Error('the panel is gone');
                },
            }
        );

        expect(measured).toBe(true);
        expect(rates).toHaveLength(1);
        expect(errorLog).toHaveBeenCalled();
        errorLog.mockRestore();
    });

    test('two overlapping sweeps each report to their own caller', async () => {
        history.hang = true;
        const first = [];
        const second = [];

        const one = applyLiquidityLimits([rateFor('/items/a', '/items/b')], { onProgress: (p) => first.push(p) });
        const two = applyLiquidityLimits([rateFor('/items/x')], { onProgress: (p) => second.push(p) });
        await Promise.resolve();
        await Promise.resolve();
        while (history.pending.length) history.pending.shift().resolve();
        await Promise.resolve();
        await Promise.resolve();
        history.hang = false;
        while (history.pending.length) history.pending.shift().resolve();
        await Promise.all([one, two]);

        expect(first.filter(Boolean).every((p) => p.total === 2)).toBe(true);
        expect(second.filter(Boolean).every((p) => p.total === 1)).toBe(true);
        expect(first.at(-1)).toBeNull();
        expect(second.at(-1)).toBeNull();
    });
});

describe('in the split production build', () => {
    test('reads the history API the market bundle published, not the inlined module', async () => {
        const hadWindow = 'window' in globalThis;
        const previousWindow = globalThis.window;
        const fetched = [];
        globalThis.window = {
            ...(previousWindow || {}),
            Toolasha: {
                Market: {
                    marketHistoryAPI: {
                        enabled: true,
                        currentSource: () => ({ key: 'live-pool', hasVolume: true }),
                        fetchHistory: async (itemHrid) => {
                            fetched.push(itemHrid);
                            return tradedAt(500);
                        },
                    },
                },
            },
        };
        try {
            const answer = await dailyVolume('/items/live_only');
            expect(fetched).toEqual(['/items/live_only']);
            expect(answer.known).toBe(true);
            expect(history.calls).toEqual([]); // the mocked module copy was never asked
        } finally {
            if (hadWindow) globalThis.window = previousWindow;
            else delete globalThis.window;
        }
    });
});

describe('volumeCooldownMs', () => {
    beforeEach(() => {
        history.cooldownMs = 0;
    });

    test('is how long the history pool has left of its cool-down', () => {
        history.cooldownMs = 12_345;
        expect(volumeCooldownMs()).toBe(12_345);
    });

    test('is zero when the pool is not cooling down', () => {
        expect(volumeCooldownMs()).toBe(0);
    });

    test('is zero, not a throw, when the cool-down cannot be read', () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        history.cooldownMs = () => {
            throw new Error('no history API');
        };
        expect(volumeCooldownMs()).toBe(0);
        vi.restoreAllMocks();
    });

    test('is zero for a value that is not a number', () => {
        history.cooldownMs = () => undefined;
        expect(volumeCooldownMs()).toBe(0);
    });
});

describe('a source change while a measurement is in flight', () => {
    test('rows that arrive after a switch of pool are neither cached nor read as a zero', async () => {
        history.hang = true;
        history.rows['/items/log'] = tradedAt(0);
        const started = dailyVolume('/items/log'); // under mooket2 (has volume)
        await Promise.resolve();

        history.hasVolume = false; // the player switches to mooket I; its rows carry no volume
        history.pending.forEach((request) => request.resolve());
        const answer = await started;
        expect(answer.known).toBe(false);

        // Back on mooket II: nothing false was kept, so it measures for itself
        history.hasVolume = true;
        history.hang = false;
        history.rows['/items/log'] = tradedAt(240);
        const again = await dailyVolume('/items/log');
        expect(again.known).toBe(true);
        expect(again.unitsPerDay).toBeCloseTo(240, 6);
    });

    test('an unchanged source still caches its measurement', async () => {
        history.hang = true;
        history.rows['/items/log'] = tradedAt(240);
        const started = dailyVolume('/items/log');
        await Promise.resolve();
        history.pending.forEach((request) => request.resolve());
        expect((await started).known).toBe(true);
        history.hang = false;
        history.calls = [];
        expect((await dailyVolume('/items/log')).known).toBe(true);
        expect(history.calls).toHaveLength(0);
    });
});

describe("mooket I with mooket II's volume merged in", () => {
    /** Merged rows: volume on some days only (the volume source had nothing for the rest) */
    function mergedRows(perDay, withVolumeDays) {
        const day = 86_400;
        const start = Math.floor(Date.now() / 1000) - 30 * day;
        return Array.from({ length: 30 }, (_, index) => ({
            time: start + index * day,
            a: 1000,
            b: 900,
            p: 950,
            v: index < withVolumeDays ? perDay : null,
        }));
    }

    test('rows with no volume reading are unknown, never a measured zero, and are not cached', async () => {
        history.variant = '+vol';
        history.rows['/items/log'] = mergedRows(0, 0);

        const answer = await dailyVolume('/items/log');
        expect(answer.known).toBe(false);

        history.rows['/items/log'] = mergedRows(100, 30);
        expect((await dailyVolume('/items/log')).known).toBe(true);
    });

    test('the rate divides by the stretch that has volume readings, not the whole 30 days', async () => {
        history.variant = '+vol';
        history.rows['/items/log'] = mergedRows(100, 10);

        const answer = await dailyVolume('/items/log');

        expect(answer.known).toBe(true);
        expect(answer.unitsPerDay).toBeCloseTo(100, 6);
    });

    test('a measurement is filed per variant: toggling the merge does not reuse the other one', async () => {
        history.rows['/items/log'] = tradedAt(240);
        history.variant = '+vol';
        await dailyVolume('/items/log');
        history.variant = undefined;
        await dailyVolume('/items/log');

        expect(history.calls).toHaveLength(2);
    });

    test('the merge turned off while a lookup is in flight leaves no measurement behind', async () => {
        history.hang = true;
        history.variant = '+vol';
        history.rows['/items/log'] = tradedAt(240);
        const started = dailyVolume('/items/log');
        await Promise.resolve();

        history.variant = undefined;
        history.pending.forEach((request) => request.resolve());
        expect((await started).known).toBe(false);
    });
});

describe('liquidityShare', () => {
    const withSetting = (value) => {
        config.settingsMap.profitCalc_liquidityShare = { id: 'profitCalc_liquidityShare', type: 'number', value };
    };
    afterEach(() => {
        delete config.settingsMap.profitCalc_liquidityShare;
    });

    test('is a quarter when the setting is missing or unusable', () => {
        expect(liquidityShare()).toBe(0.25);
        for (const value of [undefined, null, NaN, 0, -5, 0.5, 101, '', 'half', Infinity]) {
            withSetting(value);
            expect(liquidityShare()).toBe(0.25);
        }
    });

    test('takes a percent from 1 to 100, as a number or as typed text', () => {
        for (const [value, share] of [
            [1, 0.01],
            [50, 0.5],
            ['40', 0.4],
            [100, 1],
        ]) {
            withSetting(value);
            expect(liquidityShare()).toBe(share);
            expect(absorbablePerHour({ known: true, unitsPerDay: 2400 })).toBeCloseTo(100 * share, 9);
        }
        expect(absorbablePerHour({ known: true, unitsPerDay: 0 })).toBe(0);
        expect(absorbablePerHour({ known: false, unitsPerDay: 0 })).toBe(Infinity);
    });
});
