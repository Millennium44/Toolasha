import { describe, expect, test } from 'vitest';

import { advanceDungeonClock, countDungeonChests, dungeonLootDuration } from './dungeon-loot-clock.js';

const loot = (chests) => ({
    a: { itemHrid: '/items/constellation_chest', count: chests },
    b: { itemHrid: '/items/constellation_refinement_chest', count: 5 },
    c: { itemHrid: '/items/coin', count: 100 },
});
const next = (previous, partyChests, durationSeconds, extra = {}) =>
    advanceDungeonClock(previous, { partyChests, durationSeconds, silenceMs: 0, ...extra });

describe('advanceDungeonClock', () => {
    test('only regular chests count, one per entry key', () => {
        expect(countDungeonChests(loot(3))).toBe(3);
        expect(countDungeonChests(undefined)).toBe(0);
    });

    test('stamps the time and counts a clear when the party chest total grows', () => {
        let clock = next(null, 0, 5);
        expect(clock).toEqual({ partyChests: 0, lootSeconds: 0, clears: 0, watchSeconds: 5, silenceMs: 0 });
        clock = next(clock, 5, 1699);
        clock = next(clock, 5, 2500);
        expect(clock).toMatchObject({ lootSeconds: 1699, clears: 1, watchSeconds: 5 });
    });

    test('chests already there when watching began are not timed', () => {
        expect(next(null, 3, 9000)).toMatchObject({ lootSeconds: 0, clears: 0, watchSeconds: 9000 });
    });

    test('a drop that landed in a gap nobody watched is not timed, and the count starts over', () => {
        const held = next(next(null, 0, 0), 1, 1699);
        for (const extra of [{ silenceMs: 600000 }, { unwatched: true }]) {
            expect(next(held, 3, 6000, extra)).toMatchObject({ lootSeconds: 0, clears: 0, watchSeconds: 6000 });
        }
        // A gap with no drop in it leaves the last stamp true
        expect(next(held, 1, 3000, { silenceMs: 600000 })).toMatchObject({ lootSeconds: 1699, clears: 1 });
    });
});

describe('dungeonLootDuration', () => {
    // Three clears of 1,699, 1,683 and 1,601 s, watched from the start
    const player = (chests = 3, clock = {}) => ({
        loot: loot(chests),
        dungeonClock: { chests: 3, lootSeconds: 4983, clears: 3, watchSeconds: 0, ...clock },
    });

    test('leaves out a normal run in progress, up to one average run', () => {
        expect(dungeonLootDuration(player(), 4983)).toBe(4983);
        expect(dungeonLootDuration(player(), 5583)).toBe(4983);
        expect(dungeonLootDuration(player(), 6644)).toBe(4983);
    });

    test('counts time past one average run, so failing runs pull the rate down', () => {
        expect(dungeonLootDuration(player(), 10000)).toBe(10000 - 1661);
    });

    test('averages over the time the clears were seen in', () => {
        const late = player(3, { lootSeconds: 5400, clears: 2, watchSeconds: 3600 });
        expect(dungeonLootDuration(late, 7300)).toBe(6400);
    });

    test('keeps all elapsed time when no drop is timed, the record is old, or the loot moved on', () => {
        expect(dungeonLootDuration({ loot: loot(3) }, 5583)).toBe(5583);
        expect(dungeonLootDuration(player(3, { lootSeconds: 0, clears: 0 }), 5583)).toBe(5583);
        expect(dungeonLootDuration(player(4), 9000)).toBe(9000);
        expect(dungeonLootDuration(player(), 0)).toBe(0);
    });
});
