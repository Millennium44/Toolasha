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
    [5, 1, 0, 0],
    [1699, 2, 0, 1],
    [3382, 3, 0, 2],
    [4983, 4, 0, 3],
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
        ['a new battle id', [6000, 5, 0, 3]],
        ['the waves starting over', [6000, 4, 0, 3]],
    ])('a wipe that shows as %s begins a new run and is not timed as a clear', (_name, wiped) => {
        const clock = fight(...THREE, [5500, 4, 30, 3], wiped);

        expect(clock).toMatchObject({ runStartSeconds: 6000, runSeconds: 4983, timedRuns: 3 });
    });

    test('a combat joined mid-run has no run start until the next run begins', () => {
        expect(fight([900, 1, 20, 0]).runStartSeconds).toBeNull();
        expect(fight([900, 1, 20, 0], [1000, 1, 23, 0]).runStartSeconds).toBeNull();
        expect(fight([900, 1, 20, 0], [1699, 2, 0, 1])).toMatchObject({ runStartSeconds: 1699, timedRuns: 0 });
    });

    test('a run that began in a gap nobody watched has no known start; the same run keeps its own', () => {
        for (const gap of [{ silenceMs: 600000 }, { unwatched: true }]) {
            expect(fight(...THREE, [6000, 6, 0, 3, gap])).toMatchObject({ runStartSeconds: null, timedRuns: 3 });
            expect(fight(...THREE, [6000, 6, 0, 5, gap])).toMatchObject({ runStartSeconds: null, timedRuns: 3 });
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

    test('failed runs count in full once the next begins, and never stretch the average', () => {
        const wiped = fight(...THREE, [5500, 5, 0, 3], [9000, 6, 0, 3]);

        expect(rated(wiped, 9600)).toBe(9000);
        expect(rated(wiped, 11000)).toBe(11000 - 1661);
    });

    test('a party that wipes before its first clear is rated over everything before the run that cleared', () => {
        // Four wipes, then a 1,800 s clear at 10,800
        const cleared = fight(
            [5, 1, 0, 0],
            [2250, 2, 0, 0],
            [4500, 3, 0, 0],
            [6750, 4, 0, 0],
            [9000, 5, 0, 0],
            [10800, 6, 0, 1]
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
