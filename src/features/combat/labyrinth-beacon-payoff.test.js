import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => null } }));

const { beaconPayoff, payoffSentence, bandName, MIN_PAYOFF_RUNS } = await import('./labyrinth-beacon-payoff.js');

const TOKEN = '/items/labyrinth_token';
const BOX = '/items/purdoras_box_combat';
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-27T12:00:00.000Z');
const HRIDS = { torch: '/items/expert_torch', shroud: '/items/expert_shroud', beacon: '/items/expert_beacon' };

/** One whole floor as the ledger stores it, all its beacons placed first and one box on it; `gain` is folded in */
const whole = (beacons, tokens, { gain, ...over } = {}) => ({
    shrouds: 0,
    beacons,
    spent: { shroud: 0, beacon: beacons },
    partial: false,
    gain: {
        loot: { ...(tokens ? { [TOKEN]: tokens } : {}), [BOX]: 1 },
        torch: 10,
        chests: 6,
        planned: beacons,
        ...gain,
    },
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
            9,
            (i) => whole(2, 20 + wobble(i)),
            (i) => whole(3, 35 + wobble(i), { gain: { torch: 12 } })
        );
        const band = only(runs);
        expect(band).toMatchObject({ status: 'worth', lo: 2, hi: 3, runs: { lo: 9, hi: 9 } });
        // one beacon at 2000 and two torches at 100
        expect(band.cost).toBe(2200);
        expect(say(band)).toMatch(
            /^Floor 11: starting with 3 beacons instead of 2 gained about \+1\d{4} a floor for 2200 more in supplies, over 9 and 9 runs: worth it\.$/
        );
    });

    test('behind is said as behind, with the reason in the sentence, never as not worth it', () => {
        const band = only(
            alternating(
                8,
                (i) => whole(2, 20 + (i % 4 ? 1 : 0)),
                () => whole(3, 20)
            )
        );
        expect(band.status).toBe('behind');
        const { text, tone } = payoffSentence(band, (n) => String(Math.round(n)));
        expect(text).toBe(
            'Floor 11: floors started with 3 beacons came out about 2500 behind those with 2 after supplies, over 8 ' +
                'and 8 runs; harder floors often get more beacons, so this does not show the beacons were wasted.'
        );
        expect(text).not.toMatch(/not worth/);
        expect(tone).toBe('dim');
    });

    test('a beacon added to a floor going badly belongs to the count it was started with', () => {
        // Started with 2 every time; the third went down on the bad floors only, and they still paid less
        const rescued = (i) => (i % 2 ? whole(3, 12 + wobble(i), { gain: { planned: 2 } }) : whole(2, 20 + wobble(i)));
        const runs = Array.from({ length: 24 }, (_, i) => run(i, { 11: rescued(i) }));
        expect(only(runs)).toMatchObject({ status: 'same', used: [{ beacons: 2, runs: 24 }] });
        // Against floors started with 3, the later beacon is still paid for
        const mixed = alternating(
            8,
            () => whole(3, 20, { gain: { planned: 2 } }),
            () => whole(3, 20)
        );
        expect(only(mixed)).toMatchObject({ lo: 2, hi: 3, gain: 0, cost: 0 });
    });

    test('floors walked first and lit later count as started with none', () => {
        const runs = alternating(
            8,
            (i) => whole(2, 20 + wobble(i), { gaveUp: true, shrouds: 1, gain: { planned: 0 } }),
            (i) => whole(1, 40 + wobble(i))
        );
        expect(only(runs)).toMatchObject({ status: 'worth', lo: 0, hi: 1, cost: -2000 });
        expect(payoff(runs).recorded).toBe(16);
    });

    test('the range is the strict one for the shorter side: 4.03 on 8 runs, 3.69 on 10', () => {
        // Differences of -d and +d around a mean of 10000 - 2000: the variance is d² × n / (n - 1)
        for (const [n, t] of [
            [8, 4.03],
            [10, 3.69],
        ]) {
            const band = only(
                alternating(
                    n,
                    () => whole(2, 20),
                    (i) => whole(3, 30 + ((i - 1) % 4 ? 1 : -1))
                )
            );
            expect(band.runs).toEqual({ lo: n, hi: n });
            expect(band.margin).toBeCloseTo((t * 1000) / Math.sqrt(n - 1), 6);
        }
    });

    test('a difference inside the spread is not clear yet, with the range said', () => {
        const swing = [0, 60, 5, 40, 55, 2, 30, 58, 1, 44, 20, 25, 3, 50, 41, 9];
        const band = only(
            alternating(
                8,
                (i) => whole(2, swing[i]),
                (i) => whole(3, swing[i])
            )
        );
        expect(band.status).toBe('spread');
        expect(say(band)).toMatch(/not clear yet \(the difference is within luck, ±\d+\)/);
    });

    test('shrouds are paid for', () => {
        const runs = alternating(
            8,
            () => whole(2, 20, { spent: { shroud: 3, beacon: 2 } }),
            () => whole(3, 20)
        );
        // one more beacon at 2000, three shrouds fewer at 500
        expect(only(runs)).toMatchObject({ cost: 500, supplies: { beacon: 1, shroud: -3 } });
    });

    test('deeper floors pay more, and that is never read as beacons paying', () => {
        // Always 2 on floor 10, 3 on floor 11 and 4 on floor 12: the raw averages rise with the beacons
        const runs = Array.from({ length: 17 }, (_, i) =>
            run(i, { 10: whole(2, 20), 11: whole(3, 60), 12: whole(4, 90) })
        );
        expect(only(runs).status).toBe('same');
        // Two counts on one floor, equal loot there: the deeper floor's figure stays out of the difference
        const mixed = runs.map((r, i) => ({ ...r, floors: { ...r.floors, 10: whole(2 + (i % 2), 20) } }));
        expect(only(mixed)).toMatchObject({ lo: 2, hi: 3, gain: 0 });
    });

    test('a switch of habit is a before and after, not a comparison, whichever side is newer', () => {
        const switched = (first, then) =>
            Array.from({ length: 16 }, (_, i) => run(i / 2, { 11: i < 8 ? first(i) : then(i) }));
        const band = only(
            switched(
                (i) => whole(2, 20 + (i % 2)),
                () => whole(3, 60)
            )
        );
        expect(band).toMatchObject({ status: 'one-sided', newer: true });
        expect(say(band)).toContain('nearly all the 3-beacon runs are newer');
        expect(say(band)).toContain('a few more with 2 would tell');
        const older = only(
            switched(
                (i) => whole(3, 60 + (i % 2)),
                () => whole(2, 20)
            )
        );
        expect(older).toMatchObject({ status: 'one-sided', newer: false });
        expect(say(older)).toContain('nearly all the 2-beacon runs are newer');
    });

    test('four in five newer is already one-sided', () => {
        // One run of each habit swapped into the other period: 80% of the comparisons have 3 beacons newer
        const three = new Set([1, 8, 9, 10, 11, 13, 14, 15]);
        const runs = Array.from({ length: 16 }, (_, i) =>
            run(i, { 11: three.has(i) ? whole(3, 60 + (i % 2)) : whole(2, 20) })
        );
        let newer = 0;
        for (const a of three) for (let b = 0; b < 16; b++) if (!three.has(b) && a > b) newer++;
        expect(newer / 64).toBeGreaterThan(0.75);
        expect(newer / 64).toBeLessThan(0.95);
        expect(only(runs).status).toBe('one-sided');
    });

    test('floors more than two weeks apart, or with another number of treasure rooms, are not paired', () => {
        const apart = alternating(
            8,
            () => whole(2, 20),
            () => whole(3, 60)
        ).map((r, i) => ({
            ...r,
            endedAt: r.endedAt + (i % 2 ? 60 * DAY : 0),
        }));
        const none = { status: 'few', need: { lo: MIN_PAYOFF_RUNS, hi: MIN_PAYOFF_RUNS } };
        expect(only(apart)).toMatchObject(none);
        const richer = alternating(
            8,
            () => whole(2, 20),
            () => whole(3, 60, { gain: { chests: 9 } })
        );
        expect(only(richer)).toMatchObject(none);
    });
});

describe('beacon payoff evidence is counted in runs', () => {
    test('three floors of a run that go well together are one piece of evidence, not three', () => {
        // Each run's luck lifts or sinks all three of its floors by the same amount
        const luck = [0, 22, 0, 2, 0, 30, 0, 1, 0, 24, 0, 3, 0, 28, 0, 2];
        const floors = (beacons, tokens) => ({
            10: whole(beacons, tokens),
            11: whole(beacons, tokens),
            12: whole(beacons, tokens),
        });
        const band = only(luck.map((n, i) => run(i, floors(2 + (i % 2), 20 + n))));
        expect(band).toMatchObject({ pairs: 24, runs: { lo: 8, hi: 8 }, status: 'spread' });
        // The same evidence as one floor a run gives, so nearly the same range
        const single = only(luck.map((n, i) => run(i, { 11: whole(2 + (i % 2), 20 + n) })));
        expect(band.net).toBeCloseTo(single.net, 6);
        expect(band.margin).toBeGreaterThan(0.9 * single.margin);
    });

    test('only the side that is short is asked for', () => {
        const three = (beacons, tokens) => ({ 10: whole(beacons, tokens), 11: whole(beacons, tokens) });
        const runs = [
            ...[0, 2, 4, 6].map((day) => run(day, three(3, 60))),
            ...[1, 3, 5, 7].map((day) => run(day, { 10: whole(2, 20) })),
            ...[8, 9, 10, 11].map((day) => run(day, { 11: whole(2, 20) })),
        ];
        const band = only(runs);
        expect(band).toMatchObject({ runs: { lo: 8, hi: 4 }, need: { lo: 0, hi: 4 } });
        expect(say(band)).toBe(
            'Floors 10–11: starting with 3 beacons instead of 2: 4 and 8 comparable runs so far, 4 more with 3 needed.'
        );
    });
});

describe('beacon payoff refusals', () => {
    test('one run, equal counts, and nothing recorded give no verdict', () => {
        expect(payoff([])).toMatchObject({ bands: [], recorded: 0 });
        expect(payoff(null).recorded).toBe(0);
        expect(only([run(0, { 11: whole(3, 20) })]).status).toBe('same');
        expect(only(Array.from({ length: 17 }, (_, i) => run(i, { 11: whole(3, 20) }))).status).toBe('same');
    });

    test('below the minimum it says how many runs are missing, and several floors of one run are one run', () => {
        const band = only(
            alternating(
                7,
                () => whole(2, 20),
                () => whole(3, 60)
            )
        );
        expect(band).toMatchObject({ status: 'few', need: { lo: 1, hi: 1 } });
        expect(say(band)).toBe(
            'Floor 11: starting with 3 beacons instead of 2: 7 and 7 comparable runs so far, ' +
                '1 more with 3 and 1 more with 2 needed.'
        );
        const three = (beacons, tokens) => ({
            10: whole(beacons, tokens),
            11: whole(beacons, tokens),
            12: whole(beacons, tokens),
        });
        const wide = Array.from({ length: 14 }, (_, i) => run(i, i % 2 ? three(3, 60) : three(2, 20)));
        expect(only(wide)).toMatchObject({ status: 'few', pairs: 21, runs: { lo: 7, hi: 7 }, need: { lo: 1, hi: 1 } });
        expect(bandName(only(wide))).toBe('Floors 10–12');
    });

    test('older records, gains without the starting count or with an exit chest, and partial floors are counted out', () => {
        const old = whole(2, 0);
        delete old.gain;
        const uncounted = whole(2, 20);
        delete uncounted.gain.planned;
        const leaked = whole(2, 20, { gain: { loot: { [TOKEN]: 20, '/items/labyrinth_refinement_chest': 1 } } });
        const runs = [
            ...alternating(
                8,
                (i) => [old, uncounted, leaked, old][(i / 2) % 4],
                () => whole(3, 60)
            ),
            run(17, { 11: whole(2, 1, { partial: true }) }),
            run(18, null),
            run(19, { 11: whole(2, 20) }, { endedAt: undefined }),
        ];
        const result = payoff(runs);
        expect(result.leftOut).toEqual({ noGain: 8, partial: 1, otherTier: 0 });
        expect(result.recorded).toBe(8);
        expect(result.bands[0].status).toBe('same');
    });

    test('no box on either side is too early, one on one side is enough', () => {
        const bare = (beacons, tokens) => whole(beacons, tokens, { gain: { loot: { [TOKEN]: tokens } } });
        const runs = alternating(
            8,
            () => bare(2, 20),
            () => bare(3, 60)
        );
        expect(only(runs)).toMatchObject({ status: 'no-boxes', loot: { [TOKEN]: 40 } });
        expect(only(runs).net).toBeUndefined();
        expect(say(only(runs))).toContain("too early to say (none of these floors dropped a Purdora's Box yet");
        const one = runs.map((r, i) => (i === 5 ? run(i, { 11: whole(3, 60) }) : r));
        expect(only(one).status).toBe('worth');
        // A box on a floor that was compared with nothing says nothing about those that were
        const elsewhere = [...runs, run(17, { 12: whole(5, 60) })];
        expect(only(elsewhere).status).toBe('no-boxes');
    });

    test('an unpriced item is not worth 0: no verdict, the counts are still given', () => {
        const runs = alternating(
            8,
            () => whole(2, 0, { gain: { loot: { [TOKEN]: 20, [BOX]: 1 } } }),
            () => whole(3, 0, { gain: { loot: { [TOKEN]: 20, [BOX]: 3 } } })
        );
        const noBox = { lootPrice: (hrid) => (hrid === TOKEN ? { value: 1000 } : null) };
        expect(only(runs, noBox)).toMatchObject({ status: 'unpriced', loot: { [BOX]: 2 }, supplies: { beacon: 1 } });
        expect(only(runs, noBox).gain).toBeUndefined();
        expect(say(only(runs, noBox))).toContain('not clear yet (something gained or used has no price)');
        expect(only(runs, { supplyPrice: () => null }).status).toBe('unpriced');
    });

    test('supplies nobody can price, and prices still loading, are said as what they are', () => {
        const runs = alternating(
            8,
            () => whole(2, 20),
            () => whole(3, 60)
        );
        const lootPrice = vi.fn(() => null);
        expect(only(runs, { supplyPrice: null })).toMatchObject({ status: 'no-replacement', supplies: { beacon: 1 } });
        expect(say(only(runs, { supplyPrice: null }))).toContain('no verdict, as an Iron Cow cannot buy');
        const loading = only(runs, { lootPrice, isLoading: () => true });
        expect(loading.status).toBe('loading');
        expect(say(loading)).toContain('prices are still loading.');
        expect(lootPrice).not.toHaveBeenCalled();
        // Too few runs needs no price, so nothing is asked to load
        const isLoading = vi.fn(() => true);
        expect(only(runs.slice(0, 6), { isLoading }).status).toBe('few');
        expect(isLoading).not.toHaveBeenCalled();
    });

    test('a box priced on part of its contents cannot decide against the side with more boxes', () => {
        const runs = alternating(
            8,
            () => whole(2, 0),
            () => whole(3, 0, { gain: { loot: { [BOX]: 3 } } })
        );
        const part = (value) => ({ lootPrice: () => ({ value, atLeast: true }) });
        expect(only(runs, part(100)).status).toBe('part-priced');
        expect(say(only(runs, part(100)))).toMatch(/not clear yet \(some of the loot is only partly priced\)\.$/);
        expect(only(runs, part(5000)).status).toBe('worth');
        expect(say(only(runs, part(5000)))).toContain('partly priced');
    });

    test('the same runs seen on more floors are no more certain than on one', () => {
        // Eight pairs of runs, half 5 ahead and half 25 ahead, on one floor or repeated on three of the same runs
        const runs = (floors) =>
            Array.from({ length: 16 }, (_, i) => {
                const tokens = i % 2 ? 100 + (i % 4 === 1 ? 5 : 25) : 100;
                return run(i, Object.fromEntries(floors.map((floor) => [floor, whole(i % 2 ? 3 : 2, tokens)])));
            });
        const free = { lootPrice: () => ({ value: 1 }), supplyPrice: () => 0 };
        const one = only(runs([11]), free);
        const three = only(runs([10, 11, 12]), free);
        expect(one).toMatchObject({ status: 'spread', pairs: 8, net: 15 });
        expect(three).toMatchObject({ status: 'spread', pairs: 24, net: 15 });
        expect(three.margin).toBeCloseTo(one.margin, 9);
        // Floors of one run that cancel out are not taken as proof of a small range either
        const seesaw = Array.from({ length: 16 }, (_, i) =>
            run(i, { 10: whole(i % 2 ? 3 : 2, i % 2 ? 130 : 100), 11: whole(i % 2 ? 3 : 2, 100) })
        );
        expect(only(seesaw, free).margin).toBeGreaterThan(10);
    });

    test('a partly priced box is said even when both sides dropped as many', () => {
        const part = {
            lootPrice: (hrid) => (hrid === BOX ? { value: 5000, atLeast: true } : { value: 1000, atLeast: false }),
        };
        const same = alternating(
            8,
            () => whole(2, 20),
            () => whole(3, 60)
        );
        expect(only(same, part)).toMatchObject({ status: 'worth', atLeast: true });
        expect(say(only(same, part))).toContain('Some of the loot is only partly priced.');
        // As many in all, but not pair by pair: what is missing would widen the range by an unknown amount
        const boxes = (i) => ({ gain: { loot: { [TOKEN]: 60, [BOX]: i % 4 === 1 ? 2 : 1 } } });
        const uneven = alternating(
            8,
            (i) => whole(2, 20, { gain: { loot: { [TOKEN]: 20, [BOX]: i % 4 === 2 ? 2 : 1 } } }),
            (i) => whole(3, 60, boxes(i))
        );
        const band = only(uneven, part);
        expect(band.loot[BOX]).toBeUndefined();
        expect(band).toMatchObject({ status: 'part-priced', atLeast: true });
        expect(only(uneven).status).toBe('worth');
    });

    test('another beacon tier is not compared, even placed late, and a run stored twice is read once', () => {
        const basic = { itemHrids: { ...HRIDS, beacon: '/items/basic_beacon' } };
        const runs = alternating(
            8,
            (i) => (i % 4 ? whole(2, 20) : whole(2, 20, { gain: { planned: 0 } })),
            () => whole(3, 60)
        ).map((r, i) => (i % 2 ? r : { ...r, ...basic }));
        expect(payoff(runs).leftOut.otherTier).toBe(8);
        expect(only(runs).status).toBe('same');
        const seven = alternating(
            7,
            () => whole(2, 20),
            () => whole(3, 60)
        );
        // The server spells one start at two precisions
        const twins = seven.map((r) => ({ ...r, key: r.key.replace('Z', '000001Z'), endedAt: r.endedAt + 1000 }));
        expect(only([...twins, ...seven])).toMatchObject({ status: 'few', need: { lo: 1, hi: 1 } });
    });
});
