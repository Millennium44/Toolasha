import { describe, expect, test } from 'vitest';

import { advanceDungeonClock, countDungeonChests, dungeonLootDuration } from './dungeon-loot-clock.js';

const loot = (chests) => ({
    a: { itemHrid: '/items/constellation_chest', count: chests },
    b: { itemHrid: '/items/constellation_refinement_chest', count: 5 },
    c: { itemHrid: '/items/coin', count: 100 },
});

/** Battles in turn, each `[seconds, battleId, wave, partyChests, extra]` */
const fight = (...battles) =>
    battles.reduce(
        (clock, [durationSeconds, battleId, wave, partyChests, extra = {}]) =>
            advanceDungeonClock(clock, { durationSeconds, battleId, wave, partyChests, silenceMs: 0, ...extra }),
        null
    );
/** Three clears of 1,699, 1,683 and 1,601 s, watched from the start */
const THREE = [
    [0, 1, 1, 0],
    [1699, 2, 1, 1],
    [3382, 3, 1, 2],
    [4983, 4, 1, 3],
];
const rated = (clock, seconds, chests = clock.partyChests) =>
    dungeonLootDuration({ loot: loot(chests), dungeonClock: { ...clock, chests } }, seconds);

describe('advanceDungeonClock', () => {
    test('only regular chests count, one per entry key', () => {
        expect(countDungeonChests(loot(3))).toBe(3);
        expect(countDungeonChests(undefined)).toBe(0);
    });

    test('times each cleared run from its start', () => {
        expect(fight(...THREE)).toMatchObject({ runStartSeconds: 4983, runSeconds: 4983, timedRuns: 3 });
    });

    test.each([
        ['a new battle id', [6000, 5, 1, 3]],
        ['the waves starting over', [6000, 4, 1, 3]],
    ])('a wipe that shows as %s begins a new run and is not timed as a clear', (_name, wiped) => {
        const clock = fight(...THREE, [5500, 4, 30, 3], wiped);

        expect(clock).toMatchObject({ runStartSeconds: 6000, runSeconds: 4983, timedRuns: 3 });
    });

    test('a combat joined mid-run has no run start until the next run begins', () => {
        expect(fight([900, 1, 20, 0]).runStartSeconds).toBeNull();
        expect(fight([900, 1, 20, 0], [1000, 1, 23, 0]).runStartSeconds).toBeNull();
        expect(fight([900, 1, 20, 0], [1699, 2, 1, 1])).toMatchObject({ runStartSeconds: 1699, timedRuns: 0 });
    });

    test('a run that began in a gap nobody watched has no known start; the same run keeps its own', () => {
        for (const gap of [{ silenceMs: 600000 }, { unwatched: true }]) {
            expect(fight(...THREE, [6000, 6, 1, 3, gap])).toMatchObject({ runStartSeconds: null, timedRuns: 3 });
            expect(fight(...THREE, [6000, 6, 1, 5, gap])).toMatchObject({ runStartSeconds: null, timedRuns: 3 });
            expect(fight(...THREE, [6000, 4, 40, 3, gap]).runStartSeconds).toBe(4983);
        }
    });
});

describe('dungeonLootDuration', () => {
    const clock = fight(...THREE);

    test('leaves out the run in progress, up to one average cleared run', () => {
        expect(rated(clock, 4983)).toBe(4983);
        expect(rated(clock, 5583)).toBe(4983);
        expect(rated(clock, 6644)).toBe(4983);
        expect(rated(clock, 10000)).toBe(10000 - 1661);
    });

    test('a failed run does not drop the figure in one step, and counts in full soon after', () => {
        const before = fight(...THREE, [5500, 4, 30, 3]);
        const after = fight(...THREE, [5500, 4, 30, 3], [6000, 5, 1, 3]);

        expect(rated(before, 6000)).toBe(4983);
        expect(rated(after, 6000)).toBe(4983);
        // 1,017 s were being left out; half as long into the new run it has all come in
        expect(rated(after, 6200)).toBeGreaterThan(4983);
        expect(rated(after, 6200)).toBeLessThan(6000);
        expect(rated(after, 6509)).toBe(6000);
        expect(rated(after, 7000)).toBe(6000);
        for (let t = 6000; t < 9000; t += 50) expect(rated(after, t)).toBeLessThanOrEqual(t);
    });

    test('a second failure before the first has come in does not step either, and the average holds', () => {
        const once = fight(...THREE, [6000, 5, 1, 3]);
        const twice = fight(...THREE, [6000, 5, 1, 3], [6100, 6, 1, 3]);

        expect(rated(twice, 6100)).toBe(rated(once, 6100));
        expect(twice).toMatchObject({ runSeconds: 4983, timedRuns: 3 });
        expect(rated(twice, 11000)).toBe(11000 - 1661);
    });

    test('a clear leaves nothing carried over', () => {
        expect(fight(...THREE, [6000, 5, 1, 3], [7700, 6, 1, 4]).carriedSeconds).toBe(0);
    });

    test('a battle with no wave number is not read as the waves starting over', () => {
        expect(fight(...THREE, [5500, 4, null, 3]).runStartSeconds).toBe(4983);
    });

    test('a page opened on a first wave knows the run start at once', () => {
        expect(fight([900, 7, 1, 3]).runStartSeconds).toBe(900);
        expect(fight([30, 1, 4, 0]).runStartSeconds).toBeNull();
    });

    test('a party that wipes before its first clear is rated over everything before the run that cleared', () => {
        // Four wipes, then a 1,800 s clear at 10,800
        const cleared = fight(
            [0, 1, 1, 0],
            [2250, 2, 1, 0],
            [4500, 3, 1, 0],
            [6750, 4, 1, 0],
            [9000, 5, 1, 0],
            [10800, 6, 1, 1]
        );

        expect(rated(cleared, 11000)).toBe(10800);
        expect(rated(cleared, 12600)).toBe(10800);
        // And the next run past a clear's length counts, where it used to be held until 21,600
        expect(rated(cleared, 16000)).toBe(14200);
    });

    test('keeps all elapsed time when the run start is not known or the record does not fit', () => {
        expect(dungeonLootDuration({ loot: loot(3) }, 5583)).toBe(5583);
        expect(rated(fight([900, 1, 20, 3]), 5583)).toBe(5583);
        expect(dungeonLootDuration({ loot: loot(4), dungeonClock: { ...clock, chests: 3 } }, 9000)).toBe(9000);
        expect(rated(clock, 0)).toBe(0);
    });

    test('a duration shorter than the run start, from a clock offset learned since, is used as it is', () => {
        expect(rated(clock, 4000)).toBe(4000);
    });
});

describe('timings recorded from a five-player Constellation Temple group', () => {
    // Each chest arrived on wave 1 of the next run: runs of 1,700, 1,686 and 1,599 s
    const recorded = fight(
        [0, 1, 1, 0],
        [1643, 1, 50, 0],
        [1700, 2, 1, 6],
        [3383, 2, 50, 6],
        [3386, 3, 1, 12],
        [4943, 3, 50, 12],
        [4985, 4, 1, 18]
    );

    test('rates each chest over whole runs and holds that through the next one', () => {
        expect(rated(recorded, 4985)).toBe(4985);
        expect(rated(recorded, 6503)).toBe(4985);
    });

    test('a run past the average eases the figure down', () => {
        expect(rated(recorded, 6803)).toBeCloseTo(6803 - 4985 / 3, 0);
    });
});
