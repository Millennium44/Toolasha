/**
 * Whole runs, floor after floor, with the Path's rule for short torches beside the plan it replaces: the same made-up floors
 * walked by Next with each. A rule judged on one floor passed every test and still ended most runs a floor early.
 */

import { describe, expect, test, vi } from 'vitest';

import { generateFloor } from './labyrinth-floor-model.js';
import { beaconRooms, nextStep } from './labyrinth-run-walkers.js';

/** Plan as before torches could be short: the planner is told nothing of a run */
const planner = vi.hoisted(() => ({ before: false }));
vi.mock('./labyrinth-pathing.js', async (importOriginal) => {
    const real = await importOriginal();
    return {
        ...real,
        computeLabyrinthPathWithin: (tiles, cols, supplies, options) =>
            real.computeLabyrinthPathWithin(
                tiles,
                cols,
                planner.before ? { ...supplies, floor: undefined } : supplies,
                options
            ),
    };
});

function randomOf(...keys) {
    let seed = 0x9e3779b9;
    for (const key of keys) {
        seed = Math.imul(seed ^ key, 0x85ebca6b);
        seed = Math.imul(seed ^ (seed >>> 13), 0xc2b2ae35);
        seed ^= seed >>> 16;
    }
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** The room level cleared half the time, for each monster and each skill */
const MONSTERS = [300, 290, 285, 278, 270, 262, 255, 250, 245, 240, 235, 230, 225, 220, 215, 210];
const SKILLS = [215, 212, 210, 208, 205, 205, 202, 200, 198, 195];
const monsters = MONSTERS.map((_, i) => `m${i}`);
const skills = SKILLS.map((_, i) => `s${i}`);
const TORCH_KEPT = 0.2;

/** Walk made-up floors with Next until a supply runs out; the floors finished and the chests opened */
function play(run, { floor: first, bag, weaker = 0, pathPct }) {
    const luck = randomOf(run, 99);
    const strength = {};
    MONSTERS.forEach((level, i) => (strength[monsters[i]] = level - weaker + (luck() - 0.5) * 10));
    SKILLS.forEach((level, i) => (strength[skills[i]] = level - weaker + (luck() - 0.5) * 10));
    const held = { torch: bag[0], shroud: bag[1], beacon: bag[2] };
    const done = { floors: 0, chests: 0 };
    for (let floor = first; floor < 30; floor++) {
        const { cols, cells } = generateFloor(floor, randomOf(run, floor, 1), { monsters, skills });
        const keep = randomOf(run, floor, 2);
        const board = cells.map((cell) => {
            const odds = cell.subject ? 1 / (1 + Math.exp((cell.level - strength[cell.subject]) * 0.09)) : null;
            const seconds = odds === null ? null : 90 / Math.max(0.02, odds);
            const chance = odds !== null && odds < 0.004 ? 0 : odds;
            return { ...cell, revealed: false, cleared: false, entered: false, chance, seconds, keep: keep() };
        });
        const state = { floor, cols, cells: board, held, queue: [], shroudsUsed: 0, notes: null, shroudTier: 'expert' };
        const show = (at, reach) =>
            beaconRooms(at, cols, board.length, reach).forEach((i) => (board[i].revealed = true));
        const clear = (idx) => {
            board[idx].cleared = true;
            show(idx, 5);
            state.queue = state.queue.filter((i) => i !== idx);
        };
        clear(0);
        let down = false;
        for (let left = 500; left > 0 && !down; left--) {
            const step = nextStep(
                { ...state, held: { ...held } },
                { pathPct, unknownMode: 'shroud', pathCap: 3, beaconCount: 0 }
            );
            state.notes = step.notes;
            const { idx } = step;
            if (step.action === 'enter' && !state.queue.includes(idx)) state.queue = [...state.queue, idx];
            else if (step.action === 'enter') {
                if (board[idx].keep >= TORCH_KEPT) held.torch--;
                if (board[idx].kind === 'treasure') done.chests++;
                clear(idx);
            } else if (step.action === 'shroud') {
                held.shroud--;
                state.shroudsUsed++;
                clear(idx);
            } else if (step.action === 'beacon') {
                held.beacon--;
                show(idx, 13);
            } else if (step.action === 'descend') down = true;
            else return done;
            // Never more than is held, whichever way it is planned
            expect(Math.min(held.torch, held.shroud, held.beacon)).toBeGreaterThanOrEqual(0);
        }
        if (!down) return done;
        done.floors++;
    }
    return done;
}

/** The same runs planned either way, added up */
function compare(bag, runs) {
    const total = (before) => {
        planner.before = before;
        const all = runs.map((run) => play(run, bag));
        planner.before = false;
        return {
            floors: all.reduce((sum, { floors }) => sum + floors, 0),
            chests: all.reduce((sum, { chests }) => sum + chests, 0),
        };
    };
    return { before: total(true), now: total(false) };
}

describe('runs of several floors', () => {
    // Seeds on which spending shrouds whenever more of them than torches were left cost floors
    test.each([
        ['60 of each, most rooms shrouded', { floor: 10, bag: [60, 60, 15], pathPct: 70 }, [1007, 1022, 1052]],
        [
            '45 torches, 40 shrouds, a weaker player',
            { floor: 10, bag: [45, 40, 15], weaker: 20, pathPct: 9 },
            [1002, 1012, 1058],
        ],
        ['30 torches, 12 shrouds from floor 12', { floor: 12, bag: [30, 12, 15], pathPct: 9 }, [1009, 1035]],
        ['60 of each, few rooms shrouded', { floor: 10, bag: [60, 60, 15], pathPct: 9 }, [1002, 1040]],
    ])('%s: no floor and no chest is lost', (_name, bag, runs) => {
        const { before, now } = compare(bag, runs);
        expect(now.floors).toBeGreaterThanOrEqual(before.floors);
        expect(now.chests).toBeGreaterThanOrEqual(before.chests);
    });

    // Run by run, since a floor lost in one is hidden in a sum by a floor won in another. A few runs in a hundred do still
    // end a floor sooner (1046, 1070 and 1072 here): what later floors take is a forecast. Held to at most that many
    test.each([
        ['60 of each', { floor: 10, bag: [60, 60, 15] }, [1000, 1001, 1034, 1046, 1070], [1046, 1070]],
        ['45 torches, 75 shrouds', { floor: 10, bag: [45, 75, 15] }, [1000, 1001, 1021, 1072], [1072]],
        ['70 torches, 11 shrouds', { floor: 10, bag: [70, 11, 15] }, [1000, 1001, 1002], []],
    ])('%s: no other run ends on an earlier floor, and those by one', (_name, bag, runs, sooner) => {
        for (const run of runs) {
            const chance = randomOf(run, 5);
            const [, , behind] = [chance(), chance(), chance()];
            const player = { ...bag, weaker: behind * 25, pathPct: [70, 30, 9][run % 3] };
            const { before, now } = compare(player, [run]);
            const least = before.floors - (sooner.includes(run) ? 1 : 0);
            expect.soft(now.floors, `run ${run}`).toBeGreaterThanOrEqual(least);
        }
    });

    test.each([
        [
            '45 torches, 75 shrouds',
            { floor: 10, bag: [45, 75, 15], pathPct: 9 },
            [1000, 1014],
            { floors: 2, chests: 20 },
        ],
        ['40 torches, 8 shrouds', { floor: 10, bag: [40, 8, 15], pathPct: 9 }, [1000, 1001], { floors: 0, chests: 4 }],
        ['8 torches, 9 shrouds', { floor: 10, bag: [8, 9, 5], pathPct: 9 }, [1001, 1002], { floors: 2, chests: -2 }],
    ])('%s: the torches run out first, and the shrouds do for them', (_name, bag, runs, more) => {
        const { before, now } = compare(bag, runs);
        expect(now.floors - before.floors).toBeGreaterThanOrEqual(more.floors);
        expect(now.chests - before.chests).toBeGreaterThanOrEqual(more.chests);
    });
});
