/**
 * Tests for the labyrinth chance table, against made-up curves.
 */

import { afterEach, describe, expect, test, vi } from 'vitest';

import { CHANCE_CLAMP, buildChanceTable } from './labyrinth-chance-table.js';

const MIMIC = '/monsters/mimic';
const DRYAD = '/monsters/dryad';
const MILKING = '/skills/milking';

const normal = (z) => {
    // Numeric integral, so the curve is not the module's own approximation
    let sum = 0;
    const step = 0.001;
    for (let x = -10 + step / 2; x < z; x += step) sum += Math.exp((-x * x) / 2) * step;
    return Math.min(1, sum / Math.sqrt(2 * Math.PI));
};

/** A smooth wall: 50% at `half`, straight on the probit scale */
const wall =
    (half, slope = 0.07) =>
    (level) =>
        normal((half - level) * slope);

const step = (edge) => (level) => (level <= edge ? 1 : 0);

/** A probe over a curve that records every level it was asked */
function probeOf(curves, seconds = (level) => level / 10) {
    const asked = [];
    const probe = vi.fn((subject, level) => {
        asked.push([subject, level]);
        return { chance: curves[subject](level), seconds: seconds(level) };
    });
    probe.levels = (subject) => asked.filter((a) => a[0] === subject).map((a) => a[1]);
    return probe;
}

const build = (curve, options = {}) => {
    const probeFight = probeOf({ [MIMIC]: curve });
    return buildChanceTable({
        probeFight,
        probeSkill: () => null,
        monsters: [MIMIC],
        maxLevel: 320,
        ...options,
    }).then((table) => ({ table, probeFight, levels: probeFight.levels(MIMIC) }));
};

/** Largest miss against the curve over every whole level */
const worstMiss = (table, curve, from = 20, to = 320) => {
    let worst = 0;
    for (let level = from; level <= to; level++) {
        worst = Math.max(worst, Math.abs(table.at('combat', MIMIC, level).chance - curve(level)));
    }
    return worst;
};

afterEach(() => vi.restoreAllMocks());

describe('buildChanceTable fights', () => {
    test('a slow ramp is matched at every level from a few dozen probes', async () => {
        const curve = wall(150, 0.05);
        const { table, levels } = await build(curve);
        for (let level = 20; level <= 320; level++) {
            const truth = curve(level);
            const miss = Math.abs(table.at('combat', MIMIC, level).chance - truth);
            expect(miss).toBeLessThan(truth > 0.05 && truth < 0.95 ? 0.01 : 0.05);
        }
        expect(levels.length).toBeLessThan(30);
        expect(new Set(levels).size).toBe(levels.length);
        expect(table.probes).toEqual({ total: levels.length, fight: levels.length, skill: 0, failed: 0 });
        expect(table.info('combat', MIMIC)).toMatchObject({ estimated: false, givenUp: false, probes: levels.length });
        expect(table.at('combat', MIMIC, 150).estimated).toBe(false);
    });

    test('joins samples on the probit scale, not by straight lines between percentages', async () => {
        const curve = wall(150, 0.02);
        const { table, levels } = await build(curve, { maxLevel: 320 });
        const sampled = [...levels].sort((a, b) => a - b);
        const gap = sampled.findIndex((l, i) => i > 0 && l - sampled[i - 1] >= 4 && curve(l) < 0.3 && curve(l) > 0.08);
        const [a, b] = [sampled[gap - 1], sampled[gap]];
        const mid = Math.floor((a + b) / 2);
        const found = table.at('combat', MIMIC, mid).chance;
        const straight = curve(a) + ((curve(b) - curve(a)) * (mid - a)) / (b - a);
        expect(Math.abs(found - curve(mid))).toBeLessThan(Math.abs(straight - curve(mid)));
    });

    test('seconds are joined by straight lines', async () => {
        const { table } = await build(wall(150));
        expect(table.at('combat', MIMIC, 57).seconds).toBeCloseTo(5.7, 6);
    });

    test('samples most densely where the chance crosses the focus', async () => {
        const curve = wall(150, 0.05);
        const { table, levels } = await build(curve, { focusChance: 0.2 });
        const crossing = table.info('combat', MIMIC).crossing;
        expect(crossing.side).toBe('inside');
        expect(crossing.to - crossing.from).toBeLessThanOrEqual(2);
        expect(curve(crossing.from)).toBeGreaterThanOrEqual(0.2);
        expect(curve(crossing.to)).toBeLessThan(0.2);
        const near = levels.filter((l) => Math.abs(l - crossing.from) <= 5).length;
        const half = levels.filter((l) => Math.abs(l - 150) <= 5).length;
        expect(near).toBeGreaterThanOrEqual(4);
        expect(near).toBeGreaterThan(half);
    });

    test.each([
        [0.97, 'high focus'],
        [0.01, 'low focus'],
    ])('narrows a crossing outside the coarse band (%s)', async (focusChance) => {
        const { table } = await build(wall(150), { focusChance });
        const { from, to } = table.info('combat', MIMIC).crossing;
        expect(to - from).toBeLessThanOrEqual(2);
    });

    test.each([0, 1, -1, 2, Number.NaN, undefined])('ignores a focus of %s', async (focusChance) => {
        const { table } = await build(wall(150), { focusChance });
        expect(table.info('combat', MIMIC).crossing).toBeNull();
    });

    test.each([
        ['all 100%', () => 1, 1, 'above-range'],
        ['all 0%', () => 0, 0, 'below-range'],
    ])('a table that is %s is exact inside its range and marked estimated', async (_name, curve, chance, side) => {
        const { table, levels } = await build(curve, { focusChance: 0.5 });
        expect(levels).toEqual([20, 320]);
        for (const level of [20, 171, 320]) {
            expect(table.at('combat', MIMIC, level)).toMatchObject({ chance, estimated: true });
        }
        expect(table.info('combat', MIMIC).crossing).toEqual({ side });
        expect(table.at('combat', MIMIC, 19)).toBeNull();
        expect(table.at('combat', MIMIC, 321)).toBeNull();
        expect(table.at('combat', MIMIC, Number.NaN)).toBeNull();
    });

    test('a step is narrowed to adjacent levels and marked estimated', async () => {
        const { table } = await build(step(130));
        expect(table.at('combat', MIMIC, 130)).toMatchObject({ chance: 1, estimated: true });
        expect(table.at('combat', MIMIC, 131)).toMatchObject({ chance: 0, estimated: true });
    });

    test('a steep wall between coarse samples is found, not estimated', async () => {
        const curve = wall(128.5, 0.2);
        const { table } = await build(curve);
        expect(table.info('combat', MIMIC).estimated).toBe(false);
        expect(worstMiss(table, curve)).toBeLessThan(0.05);
    });

    test('a chance inside the clamp counts as 0% or 100%', async () => {
        const { table } = await build((l) => (l < 100 ? 1 - CHANCE_CLAMP / 2 : CHANCE_CLAMP / 2));
        expect(table.at('combat', MIMIC, 30).chance).toBe(1);
        expect(table.at('combat', MIMIC, 300).chance).toBe(0);
        expect(table.info('combat', MIMIC).estimated).toBe(true);
    });

    test('noise that rises with level is pooled, so the table never rises', async () => {
        const curve = wall(150, 0.03);
        const noisy = (level) => Math.min(1, Math.max(0, curve(level) + (level % 3 === 0 ? 0.04 : -0.04)));
        const { table } = await build(noisy, { focusChance: 0.5 });
        let last = 1;
        for (let level = 20; level <= 320; level++) {
            const { chance } = table.at('combat', MIMIC, level);
            expect(chance).toBeLessThanOrEqual(last + 1e-12);
            last = chance;
        }
        expect(worstMiss(table, curve)).toBeLessThan(0.08);
    });

    test('two subjects with the same curve are sampled alike and kept apart', async () => {
        const probeFight = probeOf({ [MIMIC]: wall(150), [DRYAD]: wall(150) });
        const table = await buildChanceTable({
            probeFight,
            probeSkill: () => null,
            monsters: [MIMIC, DRYAD, MIMIC],
            maxLevel: 320,
            focusChance: 0.3,
        });
        expect(probeFight.levels(DRYAD)).toEqual(probeFight.levels(MIMIC));
        expect(table.probes.total).toBe(2 * probeFight.levels(MIMIC).length);
        for (const level of [20, 130, 150, 175]) {
            expect(table.at('combat', DRYAD, level)).toEqual(table.at('combat', MIMIC, level));
        }
        expect(table.at('skilling', MIMIC, 100)).toBeNull();
        expect(table.at('combat', '/monsters/siren', 100)).toBeNull();
        expect(table.info('combat', '/monsters/siren')).toBeNull();
    });
});

describe('buildChanceTable failures', () => {
    /** What a simulation that could not run answers */
    const FAILED = { chance: 0, seconds: Infinity, failed: true };

    const failingAt = (curve, bad, answer = () => FAILED) => {
        const asked = [];
        const probeFight = (subject, level) => {
            asked.push(level);
            return bad(level, asked) ? answer() : { chance: curve(level), seconds: 5 };
        };
        return { asked, probeFight };
    };

    const buildWith = (probeFight, options = {}) =>
        buildChanceTable({
            probeFight,
            probeSkill: () => null,
            monsters: [MIMIC],
            maxLevel: 320,
            ...options,
        });

    test.each([
        ['a failed run', () => FAILED],
        ['null', () => null],
        [
            'a throw',
            () => {
                throw new Error('worker died');
            },
        ],
        ['a rejection', () => Promise.reject(new Error('worker died'))],
        ['no chance', () => ({ seconds: 5 })],
        ['a chance over 1', () => ({ chance: 1.2, seconds: 5 })],
        ['endless seconds', () => ({ chance: 0, seconds: Infinity })],
    ])('a probe that fails once (%s) leaves only that level unknown', async (_name, answer) => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const curve = wall(150);
        const { asked, probeFight } = failingAt(curve, (l) => l === 170, answer);
        const table = await buildWith(probeFight);
        expect(asked.filter((l) => l === 170)).toHaveLength(1);
        expect(table.probes.failed).toBe(1);
        expect(table.probes.total).toBe(asked.length);
        expect(table.info('combat', MIMIC).failed).toEqual([170]);
        expect(table.at('combat', MIMIC, 170)).toBeNull();
        expect(table.at('combat', MIMIC, 169).chance).toBeCloseTo(curve(169), 2);
        expect(table.at('combat', MIMIC, 171).chance).toBeCloseTo(curve(171), 2);
    });

    test('a failed end shortens the range', async () => {
        const { probeFight } = failingAt(wall(150), (l) => l === 20 || l === 320);
        const table = await buildWith(probeFight);
        expect(table.at('combat', MIMIC, 20)).toBeNull();
        expect(table.at('combat', MIMIC, 320)).toBeNull();
        expect(table.at('combat', MIMIC, 21).chance).toBe(1);
        expect(table.at('combat', MIMIC, 319).chance).toBe(0);
    });

    test('a probe that always fails gives the subject up after three levels, never 0%', async () => {
        const { asked, probeFight } = failingAt(wall(150), () => true);
        const table = await buildWith(probeFight);
        expect(asked).toHaveLength(3);
        expect(table.probes).toEqual({ total: 3, fight: 3, skill: 0, failed: 3 });
        expect(table.info('combat', MIMIC)).toMatchObject({ givenUp: true, crossing: null });
        for (const level of [20, 21, 170, 320]) expect(table.at('combat', MIMIC, level)).toBeNull();
    });

    test('a subject given up leaves the others whole', async () => {
        const probeFight = (subject, level) =>
            subject === MIMIC && level > 100 ? FAILED : { chance: wall(150)(level), seconds: 5 };
        const table = await buildChanceTable({
            probeFight,
            probeSkill: () => null,
            monsters: [MIMIC, DRYAD],
            maxLevel: 320,
        });
        expect(table.at('combat', MIMIC, 30)).toBeNull();
        expect(table.at('combat', DRYAD, 30).chance).toBeGreaterThan(0.999);
    });

    test('a stop in the middle keeps the finished subjects and nothing half sampled', async () => {
        let calls = 0;
        let stopAt = Infinity;
        const probeFight = async (subject, level) => {
            calls++;
            return { chance: wall(150)(level), seconds: 5 };
        };
        const run = () =>
            buildChanceTable({
                probeFight,
                probeSkill: () => null,
                monsters: [MIMIC, DRYAD, '/monsters/siren'],
                maxLevel: 320,
                shouldStop: () => calls >= stopAt,
            });
        const whole = await run();
        const each = whole.probes.total / 3;
        expect(whole.stopped).toBe(false);

        calls = 0;
        stopAt = each + 4;
        const table = await run();
        expect(table.stopped).toBe(true);
        expect(table.probes.total).toBe(each + 4);
        expect(calls).toBe(each + 4);
        expect(table.at('combat', MIMIC, 150)).not.toBeNull();
        expect(table.at('combat', DRYAD, 20)).toBeNull();
        expect(table.info('combat', DRYAD)).toBeNull();
        expect(table.at('combat', '/monsters/siren', 20)).toBeNull();
    });

    test('a stop before the first probe asks nothing', async () => {
        const probeFight = vi.fn();
        const table = await buildWith(probeFight, { shouldStop: () => true });
        expect(probeFight).not.toHaveBeenCalled();
        expect(table).toMatchObject({ stopped: true, probes: { total: 0 } });
    });
});

describe('buildChanceTable skills and input', () => {
    test('a skill is asked at every level and counted apart', async () => {
        const curve = wall(140, 0.08);
        const probeSkill = probeOf({ [MILKING]: curve }, () => 90);
        const progress = [];
        const table = await buildChanceTable({
            probeFight: () => ({ chance: 1, seconds: 1 }),
            probeSkill,
            monsters: [MIMIC],
            skills: [MILKING, MILKING],
            maxLevel: 300,
            onProgress: (p) => progress.push(p),
        });
        expect(table.probes).toEqual({ total: 283, fight: 2, skill: 281, failed: 0 });
        expect(table.at('skilling', MILKING, 147)).toEqual({
            chance: expect.closeTo(curve(147), 5),
            seconds: 90,
            estimated: false,
        });
        expect(progress).toEqual([
            { done: 1, total: 2, probes: 2 },
            { done: 2, total: 2, probes: 283 },
        ]);
    });

    test('a skill probe that fails once leaves that level unknown', async () => {
        const table = await buildChanceTable({
            probeSkill: (skill, level) => (level === 50 ? null : { chance: 0.5, seconds: 9 }),
            skills: [MILKING],
            maxLevel: 60,
        });
        expect(table.at('skilling', MILKING, 50)).toBeNull();
        expect(table.at('skilling', MILKING, 49).chance).toBeCloseTo(0.5, 5);
        expect(table.at('skilling', MILKING, 51).chance).toBeCloseTo(0.5, 5);
        expect(table.probes).toEqual({ total: 41, fight: 0, skill: 41, failed: 1 });
    });

    test.each([
        ['no subjects', { maxLevel: 320 }],
        ['no top level', { monsters: [MIMIC] }],
        ['a top under the bottom', { monsters: [MIMIC], maxLevel: 10 }],
    ])('%s gives an empty table', async (_name, options) => {
        const probeFight = vi.fn();
        const table = await buildChanceTable({ probeFight, probeSkill: vi.fn(), ...options });
        expect(probeFight).not.toHaveBeenCalled();
        expect(table.at('combat', MIMIC, 20)).toBeNull();
        expect(table).toMatchObject({ stopped: false, probes: { total: 0 } });
    });

    test('a range of one level asks once', async () => {
        const probeFight = vi.fn(() => ({ chance: 0.4, seconds: 7 }));
        const table = await buildChanceTable({ probeFight, monsters: [MIMIC], minLevel: 40, maxLevel: 40 });
        expect(probeFight).toHaveBeenCalledTimes(1);
        expect(table.at('combat', MIMIC, 40).chance).toBeCloseTo(0.4, 5);
        expect(table.at('combat', MIMIC, 41)).toBeNull();
    });
});
