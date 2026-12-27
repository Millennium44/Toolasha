import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => null } }));

const { beaconPayoff, payoffSentence, bandName, MIN_PAYOFF_RUNS } = await import('./labyrinth-beacon-payoff.js');

const TOKEN = '/items/labyrinth_token';
const BOX = '/items/purdoras_box_combat';
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-27T12:00:00.000Z');
const HRIDS = { torch: '/items/expert_torch', shroud: '/items/expert_shroud', beacon: '/items/expert_beacon' };

/** One whole floor as the ledger stores it */
const whole = (beacons, tokens, over = {}) => ({
    shrouds: 0,
    beacons,
    spent: { shroud: 0, beacon: beacons },
    partial: false,
    gain: { loot: tokens ? { [TOKEN]: tokens } : {}, torch: 10, chests: 6 },
    ...over,
});
/** One run on day `day`, stamped as the server stamps it */
const run = (day, floors, over = {}) => ({
    key: new Date(T0 + day * DAY).toISOString(),
    endedAt: T0 + day * DAY + 3_600_000,
    startTrusted: true,
    floor: 14,
    itemHrids: HRIDS,
    floors,
    ...over,
});
const prices = {
    lootPrice: (hrid) => ({ [TOKEN]: { value: 1000 }, [BOX]: { value: 5000 } })[hrid] || null,
    supplyPrice: (hrid) => ({ [HRIDS.beacon]: 2000, [HRIDS.torch]: 100, [HRIDS.shroud]: 500 })[hrid] ?? null,
};
const payoff = (runs, over = {}) => beaconPayoff(runs, { ...prices, ...over });
const only = (runs, over) => payoff(runs, over).bands[0];
const say = (band) => payoffSentence(band, (n) => String(Math.round(n))).text;
/** `n` runs of each count on floor 11, on alternating days */
const alternating = (n, low, high, floor = 11) =>
    Array.from({ length: n * 2 }, (_, i) => run(i, { [floor]: i % 2 ? high(i) : low(i) }));
const wobble = (i) => (i % 3) - 1;

describe('beacon payoff verdicts', () => {
    test('a clear difference larger than its spread, net of the supplies, is worth it', () => {
        const runs = alternating(
            6,
            (i) => whole(2, 20 + wobble(i)),
            (i) => whole(3, 35 + wobble(i), { gain: { loot: { [TOKEN]: 35 + wobble(i) }, torch: 12, chests: 6 } })
        );
        const band = only(runs);
        expect(band).toMatchObject({ status: 'worth', lo: 2, hi: 3, runs: { lo: 6, hi: 6 } });
        // one beacon at 2000 and two torches at 100
        expect(band.cost).toBe(2200);
        expect(say(band)).toMatch(
            /^Floor 11: 3 beacons instead of 2 gained about \+1\d{4} a floor for 2200 more in supplies, over 6 and 6 runs: worth it\.$/
        );
    });

    test('the same loot for one more beacon is not worth it', () => {
        const band = only(
            alternating(
                5,
                (i) => whole(2, 20 + (i % 4 ? 1 : 0)),
                () => whole(3, 20)
            )
        );
        expect(band.status).toBe('not-worth');
        expect(say(band)).toContain('brought about 400 less a floor');
        expect(say(band)).toContain('not worth it.');
    });

    test('a difference inside the spread is not clear yet, with the range said', () => {
        const swing = [0, 60, 5, 40, 55, 2, 30, 58, 1, 44, 20, 25];
        const band = only(
            alternating(
                6,
                (i) => whole(2, swing[i]),
                (i) => whole(3, swing[i])
            )
        );
        expect(band.status).toBe('spread');
        expect(say(band)).toMatch(/not clear yet \(the difference is within luck, ±\d+\)/);
    });

    test('deeper floors pay more, and that is never read as beacons paying', () => {
        // Always 2 on floor 10, 3 on floor 11 and 4 on floor 12: the raw averages rise with the beacons
        const runs = Array.from({ length: 9 }, (_, i) =>
            run(i, { 10: whole(2, 20), 11: whole(3, 60), 12: whole(4, 90) })
        );
        const band = only(runs);
        expect(band.status).toBe('same');
        // Two counts on one floor, equal loot there: the deeper floor's figure stays out of the difference
        const mixed = runs.map((r, i) => ({ ...r, floors: { ...r.floors, 10: whole(2 + (i % 2), 20) } }));
        mixed.push(run(9, { 10: whole(3, 20) }));
        expect(only(mixed)).toMatchObject({ lo: 2, hi: 3, gain: 0 });
    });

    test('a switch of habit is a before and after, not a comparison', () => {
        const runs = Array.from({ length: 12 }, (_, i) =>
            run(i, { 11: i < 6 ? whole(2, 20 + (i % 2)) : whole(3, 60) })
        );
        const band = only(runs);
        expect(band).toMatchObject({ status: 'one-sided', newer: true });
        expect(say(band)).toContain('nearly all the 3-beacon runs are newer');
        expect(say(band)).toContain('a few more with 2 would tell');
    });

    test('floors more than two weeks apart, or with another number of treasure rooms, are not paired', () => {
        const apart = alternating(
            6,
            () => whole(2, 20),
            () => whole(3, 60)
        ).map((r, i) => ({
            ...r,
            endedAt: r.endedAt + (i % 2 ? 60 * DAY : 0),
        }));
        expect(only(apart)).toMatchObject({ status: 'few', need: { lo: MIN_PAYOFF_RUNS, hi: MIN_PAYOFF_RUNS } });
        const richer = alternating(
            6,
            () => whole(2, 20),
            () => whole(3, 60, { gain: { loot: { [TOKEN]: 60 }, torch: 10, chests: 9 } })
        );
        expect(only(richer)).toMatchObject({ status: 'few', need: { lo: MIN_PAYOFF_RUNS, hi: MIN_PAYOFF_RUNS } });
    });
});

describe('beacon payoff evidence is counted in runs', () => {
    test('three floors of a run that go well together are one piece of evidence, not three', () => {
        // Each run's luck lifts or sinks all three of its floors by the same amount
        const luck = [0, 22, 0, 2, 0, 30, 0, 1, 0, 24];
        const floors = (beacons, tokens) => ({
            10: whole(beacons, tokens),
            11: whole(beacons, tokens),
            12: whole(beacons, tokens),
        });
        const runs = luck.map((n, i) => run(i, floors(2 + (i % 2), 20 + n)));
        const band = only(runs);
        expect(band).toMatchObject({ pairs: 15, runs: { lo: 5, hi: 5 }, status: 'spread' });
        // The same evidence as one floor a run gives, so nearly the same range
        const single = only(luck.map((n, i) => run(i, { 11: whole(2 + (i % 2), 20 + n) })));
        expect(band.net).toBeCloseTo(single.net, 6);
        expect(band.margin).toBeGreaterThan(0.9 * single.margin);
    });

    test('only the side that is short is asked for', () => {
        const three = (beacons, tokens) => ({ 10: whole(beacons, tokens), 11: whole(beacons, tokens) });
        const runs = [
            ...[0, 2, 4].map((day) => run(day, three(3, 60))),
            ...[1, 3, 5].map((day) => run(day, { 10: whole(2, 20) })),
            ...[7, 9, 11].map((day) => run(day, { 11: whole(2, 20) })),
        ];
        const band = only(runs);
        expect(band).toMatchObject({ runs: { lo: 6, hi: 3 }, need: { lo: 0, hi: 2 } });
        expect(say(band)).toBe(
            'Floors 10–11: 3 beacons instead of 2: 3 and 6 comparable runs so far, 2 more with 3 needed.'
        );
    });
});

describe('beacon payoff refusals', () => {
    test('one run, equal counts, and nothing recorded give no verdict', () => {
        expect(payoff([])).toMatchObject({ bands: [], recorded: 0 });
        expect(payoff(null).recorded).toBe(0);
        expect(only([run(0, { 11: whole(3, 20) })]).status).toBe('same');
        expect(only(Array.from({ length: 9 }, (_, i) => run(i, { 11: whole(3, 20) }))).status).toBe('same');
    });

    test('below the minimum it says how many runs are missing, and several floors of one run are one run', () => {
        const band = only(
            alternating(
                4,
                () => whole(2, 20),
                () => whole(3, 60)
            )
        );
        expect(band).toMatchObject({ status: 'few', need: { lo: 1, hi: 1 } });
        expect(say(band)).toBe(
            'Floor 11: 3 beacons instead of 2: 4 and 4 comparable runs so far, 1 more with 3 and 1 more with 2 needed.'
        );
        const three = (beacons, tokens) => ({
            10: whole(beacons, tokens),
            11: whole(beacons, tokens),
            12: whole(beacons, tokens),
        });
        const wide = Array.from({ length: 8 }, (_, i) => run(i, i % 2 ? three(3, 60) : three(2, 20)));
        expect(only(wide)).toMatchObject({ status: 'few', pairs: 12, runs: { lo: 4, hi: 4 }, need: { lo: 1, hi: 1 } });
        expect(bandName(only(wide))).toBe('Floors 10–12');
    });

    test('older records without gain, and partial floors, are counted out and never read as zero loot', () => {
        const old = whole(2, 0);
        delete old.gain;
        const runs = [
            ...alternating(
                5,
                () => old,
                () => whole(3, 60)
            ),
            run(11, { 11: whole(2, 1, { partial: true }) }),
            run(12, null),
            run(13, { 11: whole(2, 20) }, { endedAt: undefined }),
        ];
        const result = payoff(runs);
        expect(result.leftOut).toMatchObject({ noGain: 5, partial: 1 });
        expect(result.recorded).toBe(5);
        expect(result.bands[0].status).toBe('same');
    });

    test('zero beacons is a count like any other, but not while floors where walking failed are left out', () => {
        const runs = alternating(
            6,
            (i) => whole(0, 20 + wobble(i)),
            (i) => whole(1, 40 + wobble(i))
        );
        expect(only(runs)).toMatchObject({ status: 'worth', lo: 0, hi: 1 });
        const gaveUp = [...runs, run(20, { 11: whole(1, 5, { gaveUp: true }) })];
        expect(only(gaveUp).status).toBe('gave-up');
        expect(say(only(gaveUp))).toContain('not clear yet (floors where walking without beacons failed are left out');
        expect(payoff(gaveUp).leftOut.gaveUp).toBe(1);
    });

    test('an unpriced item is not worth 0: no verdict, the counts are still given', () => {
        const loot = (n) => ({ gain: { loot: { [TOKEN]: 20, [BOX]: n }, torch: 10, chests: 6 } });
        const runs = alternating(
            5,
            () => whole(2, 0, loot(1)),
            () => whole(3, 0, loot(3))
        );
        const noBox = { lootPrice: (hrid) => (hrid === TOKEN ? { value: 1000 } : null) };
        expect(only(runs, noBox)).toMatchObject({ status: 'unpriced', loot: { [BOX]: 2 }, supplies: { beacon: 1 } });
        expect(only(runs, noBox).gain).toBeUndefined();
        expect(say(only(runs, noBox))).toContain('not clear yet (something gained or used has no price)');
        expect(only(runs, { supplyPrice: () => null }).status).toBe('unpriced');
    });

    test('a box priced on part of its contents cannot decide against the side with more boxes', () => {
        const loot = (n) => ({ gain: { loot: { [BOX]: n }, torch: 10, chests: 6 } });
        const runs = alternating(
            5,
            () => whole(2, 0, loot(1)),
            () => whole(3, 0, loot(3))
        );
        const part = (value) => ({ lootPrice: () => ({ value, atLeast: true }) });
        expect(only(runs, part(100)).status).toBe('part-priced');
        expect(say(only(runs, part(100)))).toMatch(/not clear yet \(some of the loot is only partly priced\)\.$/);
        expect(only(runs, part(5000)).status).toBe('worth');
        expect(say(only(runs, part(5000)))).toContain('partly priced');
    });

    test('another beacon tier is not compared, and a run stored twice is read once', () => {
        const basic = { itemHrids: { ...HRIDS, beacon: '/items/basic_beacon' } };
        const runs = alternating(
            5,
            () => whole(2, 20),
            () => whole(3, 60)
        ).map((r, i) => (i % 2 ? r : { ...r, ...basic }));
        expect(payoff(runs).leftOut.otherTier).toBe(5);
        expect(only(runs).status).toBe('same');
        const four = alternating(
            4,
            () => whole(2, 20),
            () => whole(3, 60)
        );
        // The server spells one start at two precisions
        const twins = four.map((r) => ({ ...r, key: r.key.replace('Z', '000001Z'), endedAt: r.endedAt + 1000 }));
        expect(only([...twins, ...four])).toMatchObject({ status: 'few', need: { lo: 1, hi: 1 } });
    });
});
