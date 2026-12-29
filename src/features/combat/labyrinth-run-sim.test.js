/**
 * Tests for the labyrinth run forecast. Every setup and curve here is made up.
 */

import { afterEach, describe, expect, test, vi } from 'vitest';

const seam = vi.hoisted(() => ({ step: null, seen: null, plans: 0, beaconPlans: 0 }));

// The real walkers and planners, with a look at what the engine hands them and a way to put a step in their mouth
vi.mock('./labyrinth-run-walkers.js', async (importOriginal) => {
    const real = await importOriginal();
    return {
        ...real,
        walkStep: (state, settings) => {
            seam.seen?.(state, settings);
            return seam.step ? seam.step(state, settings) : real.walkStep(state, settings);
        },
    };
});
vi.mock('./labyrinth-pathing.js', async (importOriginal) => {
    const real = await importOriginal();
    return {
        ...real,
        computeLabyrinthPathWithin: (...args) => {
            seam.plans++;
            return real.computeLabyrinthPathWithin(...args);
        },
        computeBeaconPlan: (...args) => {
            seam.beaconPlans++;
            return real.computeBeaconPlan(...args);
        },
    };
});

const { RUN_ENDS, STEADY_RUNS, compareRuns, simulateRuns } = await import('./labyrinth-run-sim.js');
const { WALK_STOPS } = await import('./labyrinth-run-walkers.js');

afterEach(() => Object.assign(seam, { step: null, seen: null, plans: 0, beaconPlans: 0 }));

const ORC = '/monsters/orc';
const IMP = '/monsters/imp';
const OGRE = '/monsters/ogre';
const COOKING = '/skills/cooking';
const BREWING = '/skills/brewing';
const SUBJECTS = [ORC, IMP, OGRE, COOKING, BREWING];

const levelsFor = (level) => Object.fromEntries(SUBJECTS.map((subject) => [subject, level]));

const SETUP = {
    monsters: [ORC, IMP, OGRE],
    skills: [COOKING, BREWING],
    supplies: { torch: 150, shroud: 6, beacon: 8 },
    torchPreserve: 0.2,
    shroudTier: 'expert',
    beaconReach: 13,
    rewardRules: { explorerPatch: true, purityRunes: true },
    prices: { torch: 10, shroud: 100, beacon: 50, crates: 1000 },
};
const SETTINGS = {
    rushFloor: 0,
    skipLevels: levelsFor(1000),
    pathPct: 20,
    unknownMode: 'shroud',
    beaconCount: 0,
    pathCap: 3,
};

/** A chance by level for everyone, one try taking `seconds` */
const tableOf = (chanceAt, seconds = 60) => ({
    at: (kind, subject, level) => {
        const chance = chanceAt(level, subject, kind);
        return chance === null ? null : { chance, seconds };
    },
});
const SURE = tableOf(() => 1);
/** Every subject falls off around its own level, so runs end at a wall */
const WALL = tableOf((level, subject) => {
    const p = 1 / (1 + Math.exp((level - 70 - 8 * SUBJECTS.indexOf(subject)) * 0.12));
    return p < 0.0005 ? 0 : p;
});
const WALL_SKIP = Object.fromEntries(SUBJECTS.map((subject, i) => [subject, 70 + 8 * i]));

const play = ({ setup, settings, ...rest } = {}) =>
    simulateRuns({
        table: SURE,
        runs: 12,
        seed: 3,
        ...rest,
        setup: { ...SETUP, ...setup },
        settings: { ...SETTINGS, ...settings },
    });
const supplies = (over) => ({ supplies: { ...SETUP.supplies, ...over } });

describe('every way a run ends', () => {
    /** All runs end this way; the runs, for more */
    const endsWith = async (end, options) => {
        const result = await play(options);
        expect(result.endedBy).toEqual({ [end]: 1 });
        expect(result.cutShare).toBe(RUN_ENDS[end].cut ? 1 : 0);
        return result;
    };

    test('no shroud left for the way down', async () => {
        const result = await endsWith('noShroud', {
            table: tableOf(() => 0.05),
            settings: { skipLevels: levelsFor(0) },
        });
        expect(result.shrouds).toEqual({ low: 6, mid: 6, high: 6 });
        for (const { lastShroud, depth } of result.outcomes) expect(lastShroud.floor).toBeLessThanOrEqual(depth);
    });

    test('no shroud carried at all', async () => {
        const result = await endsWith('noShroud', {
            table: tableOf(() => 0.05),
            setup: supplies({ shroud: 0 }),
            settings: { skipLevels: levelsFor(0) },
        });
        expect(result.depth).toEqual({ low: 1, mid: 1, high: 1 });
        expect(result.outcomes[0].lastShroud).toBeNull();
    });

    test('no torch left', async () => {
        const result = await endsWith('noTorch', { setup: supplies({ torch: 30 }) });
        expect(result.torches).toEqual({ low: 30, mid: 30, high: 30 });
    });

    test('no torch carried at all: floor 1 and nothing earned', async () => {
        const result = await endsWith('noTorch', { setup: supplies({ torch: 0 }) });
        expect(result.depth.high).toBe(1);
        expect(result.tokens.high).toBe(0);
        expect(result.hours.high).toBe(0);
    });

    test('too few torches left to reach the exit', async () => {
        const { endedBy } = await play({
            setup: { ...supplies({ torch: 3 }), torchPreserve: 0 },
            settings: { skipLevels: levelsFor(0) },
            runs: 30,
        });
        // A chest within the three torches may use the last one up first
        expect(Object.keys(endedBy).sort()).toEqual(['exitOutOfReach', 'noTorch']);
        expect(endedBy.exitOutOfReach).toBeGreaterThan(0.5);
    });

    test('no way out when unseen rooms are avoided', async () => {
        await endsWith('noRoute', { settings: { skipLevels: levelsFor(0), unknownMode: 'avoid' } });
    });

    test('the automation alone stands still, where Next would go on', async () => {
        const settings = { skipLevels: levelsFor(60), rushFloor: 9 };
        const alone = await endsWith('nothingAllowed', { settings: { ...settings, walk: 'automation' } });
        expect(alone.handover).toEqual({ share: 0, floor: { low: null, mid: null, high: null } });
        expect(alone.shrouds.high + alone.beacons.high).toBe(0);
        const both = await play({ settings });
        expect(both.depth.low).toBeGreaterThan(alone.depth.high);
        expect(both.handover.share).toBe(1);
    });

    test('a room no simulated try cleared cuts the run, with an hours limit or without', async () => {
        for (const chance of [0, 0.009]) {
            const table = tableOf(() => chance);
            for (const settings of [{}, { hoursLimit: 5 }]) {
                const result = await endsWith('neverClears', { table, settings });
                // Nothing says how long the run stands there, so no time in there is counted
                expect(result.hours.high).toBeLessThan(0.1);
            }
        }
    });

    test('with Max Attempts, a room that takes more tries cuts the run', async () => {
        const table = tableOf(() => 0);
        const result = await endsWith('attemptsUsed', { table, settings: { maxAttempts: 3 } });
        for (const out of result.outcomes) expect(out.hours * 3600).toBeCloseTo(3 * 60 + 3, -1);
        await endsWith('timeUp', { table, settings: { maxAttempts: 3, hoursLimit: 100 / 3600 } });
        const sure = await play({ settings: { maxAttempts: 1 } });
        expect(sure.endedBy.attemptsUsed).toBeUndefined();
    });

    test('the hours used up in the middle of a room: it is not cleared and pays nothing', async () => {
        const result = await endsWith('timeUp', {
            setup: { torchPreserve: 0 },
            settings: { hoursLimit: 100 / 3600 },
            runs: 40,
        });
        for (const out of result.outcomes) {
            expect(out.hours * 3600).toBeCloseTo(100);
            expect(out.torches).toBe(out.floors[0].cleared + 1);
        }
    });

    test('no hours limit when it is left out, empty or 0', async () => {
        const free = await play();
        for (const hoursLimit of [null, 0, '', NaN]) {
            expect((await play({ settings: { hoursLimit } })).outcomes).toEqual(free.outcomes);
        }
    });

    test('something the automation was never seen to meet', async () => {
        const { [ORC]: _, ...skipLevels } = SETTINGS.skipLevels;
        const result = await endsWith('notMeasured', { settings: { skipLevels } });
        expect(result.depth.high).toBeLessThan(4);
    });

    test('a room whose chance is not known has to be entered: never taken as won or lost', async () => {
        const table = tableOf((level, subject) => (subject === IMP ? null : 1));
        const result = await endsWith('chanceUnknown', { table });
        expect(result.unjudged.subjects).toEqual([IMP]);
    });

    test('Next, counting unjudged rooms as clearable, ends in one the same way', async () => {
        const table = tableOf((level, subject) => (subject === IMP ? null : 1));
        const { endedBy, handover } = await play({
            table,
            settings: { skipLevels: { ...levelsFor(1000), [IMP]: 0 }, unknownMode: 'clearable' },
            setup: { monsters: [IMP], skills: [COOKING] },
        });
        expect(handover.share).toBe(1);
        expect(endedBy).toEqual({ chanceUnknown: 1 });
    });

    test('a shroud below expert that can fail', async () => {
        // Rooms from level 100 on have to be shrouded, where a basic shroud always fails
        const table = tableOf((level) => (level < 100 ? 1 : 0.01));
        const settings = { skipLevels: levelsFor(99), rushFloor: 9 };
        const basic = await endsWith('shroudFailed', { table, settings, setup: { shroudTier: 'basic' } });
        expect(basic.shrouds.high).toBe(0);
        const advanced = await play({ table, settings, setup: { shroudTier: 'advanced' }, runs: 40 });
        expect(advanced.endedBy.shroudFailed).toBeGreaterThan(0.2);
        expect((await play({ table, settings })).endedBy).toEqual({ noShroud: 1 });
    });

    test('the edge of a table that ends at floor 9', async () => {
        const table = tableOf((level) => (level <= 200 ? 1 : null));
        const result = await endsWith('tableEdge', { table, settings: { rushFloor: 20 } });
        expect(result.depth).toEqual({ low: 10, mid: 10, high: 10 });
        expect(result.perFloor).toHaveLength(9);
        // A table cut in the middle of floor 10 does not cover it
        const partly = tableOf((level) => (level <= 215 ? 1 : null));
        expect((await play({ table: partly, settings: { rushFloor: 20 } })).endedBy).toEqual({ tableEdge: 1 });
    });

    test('an empty table ends at the door', async () => {
        const result = await endsWith('tableEdge', { table: tableOf(() => null) });
        expect(result.depth.high).toBe(1);
        expect(result.perFloor).toEqual([]);
    });

    test('deeper than any floor that was measured', async () => {
        const result = await endsWith('unmeasuredFloor', {
            settings: { rushFloor: 99 },
            setup: supplies({ torch: 400 }),
        });
        expect(result.depth).toEqual({ low: 15, mid: 15, high: 15 });
    });

    test("every stop of the walkers' is passed on under its own name", async () => {
        for (const [name, why] of Object.entries(WALK_STOPS)) {
            seam.step = () => ({ action: 'stop', why, by: 'next', notes: null });
            expect((await play({ runs: 1 })).endedBy).toEqual({ [name]: 1 });
        }
    });

    test('the walkers are told the tier of the shrouds', async () => {
        const seen = new Set();
        seam.seen = (state) => seen.add(state.shroudTier);
        await play({ runs: 1, setup: { shroudTier: 'advanced' } });
        expect([...seen]).toEqual(['advanced']);
    });

    test('a walk that goes in circles, or gives an answer nobody knows, ends instead of hanging', async () => {
        seam.step = () => ({ action: 'beacon', idx: 5, by: 'next', notes: null });
        const { endedBy } = await play({ runs: 1, setup: supplies({ beacon: 20 }) });
        expect(endedBy).toEqual({ circles: 1 });
        seam.step = () => ({ action: 'dance', by: 'next' });
        expect((await play({ runs: 1 })).endedBy).toEqual({ circles: 1 });
    });

    test('stopped by the player: finished runs only, and it says so', async () => {
        let done = 0;
        const result = await play({ onProgress: (p) => (done = p.done), shouldStop: () => done >= 3 });
        expect(result).toMatchObject({ stopped: true, runs: 3, steady: false });
        expect(result.outcomes).toEqual((await play({ runs: 3 })).outcomes);
        const none = await play({ shouldStop: () => true });
        expect(none).toMatchObject({ stopped: true, runs: 0, endedBy: {}, cutShare: null });
        expect(none.depth).toEqual({ low: null, mid: null, high: null });
    });

    test('no runs asked for', async () => {
        expect(await play({ runs: 0 })).toMatchObject({ stopped: false, runs: 0, tokens: { mid: null }, perFloor: [] });
    });
});

describe('what a run spends and earns', () => {
    /** The floors a run went down from; the automation clears every room it may enter first */
    const floorsWhole = (result) => result.outcomes.flatMap((out) => out.floors.filter((row) => row.wayDown));
    const sum = (rows, of) => rows.reduce((total, row) => total + of(row), 0);

    test('a torch on every first entry, whatever the tries; none kept, some kept, all kept', async () => {
        const hard = { table: tableOf(() => 0.3), runs: 40 };
        const none = await play({ ...hard, setup: { torchPreserve: 0 } });
        for (const row of floorsWhole(none)) expect(row.torches).toBe(row.cleared);
        const some = floorsWhole(await play(hard));
        const share = sum(some, (row) => row.torches) / sum(some, (row) => row.cleared);
        expect(share).toBeGreaterThan(0.77);
        expect(share).toBeLessThan(0.83);
        const all = await play({ setup: { torchPreserve: 1 }, settings: { rushFloor: 99 } });
        expect(all.torches.high).toBe(0);
    });

    test('time is the tries plus one walk a room, and a chest or an exit is the walk alone', async () => {
        const fights = (row) => row.cleared - Math.min(row.floor, 6) - 1;
        for (const row of floorsWhole(await play({ table: tableOf(() => 1, 100) }))) {
            expect(row.seconds).toBeCloseTo(fights(row) * 100 + row.cleared);
        }
        // Three tries to a clear on average at a third
        const third = floorsWhole(await play({ table: tableOf(() => 1 / 3, 100), runs: 60 }));
        const tries = sum(third, (row) => row.seconds - row.cleared) / 100 / sum(third, fights);
        expect(tries).toBeGreaterThan(2.85);
        expect(tries).toBeLessThan(3.15);
    });

    test('a shrouded room pays nothing and takes no torch', async () => {
        // No fight or skilling room may be entered: whatever was cleared was a chest, an exit or shrouded
        const result = await play({
            table: tableOf(() => 0.05),
            settings: { skipLevels: levelsFor(0) },
            setup: { ...supplies({ shroud: 40, beacon: 20 }), torchPreserve: 0 },
        });
        for (const out of result.outcomes) {
            expect(out.torches + out.shrouds).toBe(sum(out.floors, (row) => row.cleared));
            // An exit pays 5 a floor and more below floor 5, a chest its floor's number; every torch went on one of them
            const exit = (floor) => 5 * floor + (floor > 5 ? (5 * (floor - 5) * (floor - 4)) / 2 : 0);
            const low = sum(out.floors, (row) => (row.wayDown ? exit(row.floor) : 0));
            const chests = sum(out.floors, (row) => (row.torches - Number(row.wayDown)) * Math.min(row.floor, 10));
            const last = out.floors.at(-1);
            // The exit of the last floor may be cleared with chests left behind a shroud
            expect([low + chests, low + chests - Math.min(last.floor, 10) + exit(last.floor)]).toContain(out.tokens);
        }
    });

    test('rewards average what the reward rules say, in whole pieces', async () => {
        // Floors 1 and 2 cleared whole, then the table ends
        const { outcomes } = await play({ runs: 300, table: tableOf((level) => (level <= 60 ? 1 : null)) });
        expect(outcomes.every((out) => out.end === 'tableEdge' && out.depth === 3)).toBe(true);
        const mean = (key) => sum(outcomes, (out) => out[key]) / outcomes.length;
        const rooms = (floor, side) => side * side - 2 - floor;
        const tokens = 5 + 10 + 1 + 2 * 2 + rooms(1, 4) * 0.05 + rooms(2, 5) * 0.1;
        const boxes = 2 * 0.05 + 2 * 2 * 0.1 + rooms(1, 4) * 0.01 + rooms(2, 5) * 0.02;
        expect(Math.abs(mean('tokens') - tokens)).toBeLessThan(0.35);
        expect(Math.abs(mean('boxes') - boxes)).toBeLessThan(0.2);
        expect(mean('chests')).toBe(0);
        expect(outcomes.every((out) => Number.isInteger(out.boxes) && Number.isInteger(out.tokens))).toBe(true);
    });

    test('refinement chests and purity runes come from the deep exits, by the rules in force', async () => {
        const deep = { settings: { rushFloor: 99 }, runs: 30 };
        const setup = supplies({ torch: 400 });
        const now = await play({ ...deep, setup });
        expect(now.chests.low).toBeGreaterThan(5);
        expect(sum(now.outcomes, (out) => out.purityRunes)).toBeGreaterThan(0);
        const before = await play({ ...deep, setup: { ...setup, rewardRules: undefined } });
        expect(before.purityRunes.high).toBe(0);
        expect(before.tokens.high).toBeLessThan(now.tokens.low);
    });

    test('the bill counts what was used; anything used without a price leaves it unknown', async () => {
        const wall = { table: WALL, settings: { skipLevels: WALL_SKIP } };
        const priced = await play(wall);
        for (const out of priced.outcomes) {
            expect(out.cost).toBe(1000 + 10 * out.torches + 100 * out.shrouds + 50 * out.beacons);
        }
        expect(priced.unpriced).toEqual([]);
        const noShroud = await play({ ...wall, setup: { prices: { ...SETUP.prices, shroud: null } } });
        expect(noShroud.cost).toEqual({ low: null, mid: null, high: null });
        expect(noShroud.unpriced).toEqual(['shroud']);
        expect((await play({ setup: { prices: undefined } })).unpriced).toEqual([
            'torch',
            'shroud',
            'beacon',
            'crates',
        ]);
        // A price of 0 is a price, and one missing for something not used does no harm
        const unused = { ...SETUP.prices, crates: 0, shroud: null, beacon: undefined };
        const rush = await play({ setup: { prices: unused }, settings: { rushFloor: 99 } });
        expect(rush.shrouds.high + rush.beacons.high).toBe(0);
        expect(rush.cost.mid).toBe(10 * rush.torches.mid);
    });

    test('small beacons and none at all', async () => {
        const wall = { table: WALL, settings: { skipLevels: WALL_SKIP, beaconCount: 2 } };
        const none = await play({ ...wall, setup: supplies({ beacon: 0 }) });
        expect(none.beacons.high).toBe(0);
        const small = await play({ ...wall, setup: { beaconReach: 5 } });
        const large = await play(wall);
        expect(small.beacons.high).toBeLessThanOrEqual(8);
        expect(small.outcomes).not.toEqual(large.outcomes);
    });

    test('rooms without a chance are gone round or shrouded, counted, and named', async () => {
        const table = tableOf((level, subject) => (subject === OGRE ? null : 1));
        const result = await play({ table, settings: { skipLevels: { ...levelsFor(1000), [OGRE]: 0 } } });
        expect(result.endedBy.chanceUnknown).toBeUndefined();
        expect(result.unjudged.subjects).toEqual([OGRE]);
        expect(result.unjudged.rooms).toBeGreaterThan(5);
        expect((await play()).unjudged).toEqual({ rooms: 0, subjects: [] });
        // A table that answers with something that is no chance is one that does not know
        const odd = tableOf((level, subject) => (subject === OGRE ? NaN : 1));
        expect((await play({ table: odd })).endedBy).toEqual({ chanceUnknown: 1 });
    });
});

describe('what the walkers are given', () => {
    test('queue, shrouds used and notes carry on through a floor and start afresh on the next', async () => {
        const floors = [];
        let last = null;
        seam.seen = (state) => {
            if (state.cells !== last) floors.push([]);
            last = state.cells;
            const cells = state.cells.map(({ cleared, revealed }) => ({ cleared, revealed }));
            floors.at(-1).push({ ...state, cells });
        };
        await play({ table: WALL, settings: { skipLevels: WALL_SKIP } });
        expect(floors.length).toBeGreaterThan(24);
        for (const [first] of floors) {
            expect(first).toMatchObject({ queue: [], shroudsUsed: 0, notes: null });
            expect(first.cells.filter((cell) => cell.cleared)).toHaveLength(1);
            expect(first.cells.filter((cell) => cell.revealed)).toHaveLength(3);
        }
        const all = floors.flat();
        expect(all.some((state) => state.notes?.route)).toBe(true);
        expect(all.some((state) => state.queue.length === 3)).toBe(true);
        expect(all.every((state) => state.queue.length <= 3)).toBe(true);
        expect(all.some((state) => state.shroudsUsed > 0)).toBe(true);
    });

    test('settings as they came, the time to a clear, and nothing for a chance that is not known', async () => {
        const settings = { usualBeacons: { 1: 2 }, pathCap: 4, byFloor: { 2: { beaconCount: 5, pathPct: 9 } } };
        const table = tableOf((level, subject) => (subject === OGRE ? null : 0.25), 60);
        const given = new Set();
        const cells = new Set();
        seam.seen = (state, { usualBeacons, pathCap, beaconCount, pathPct }) => {
            given.add(JSON.stringify([state.floor === 2, usualBeacons, pathCap, beaconCount, pathPct]));
            for (const { subject, chance, seconds } of state.cells) {
                if (subject) cells.add(JSON.stringify([subject === OGRE, chance, seconds]));
            }
        };
        await play({ table, settings: { ...settings, skipLevels: { ...levelsFor(1000), [OGRE]: 0 } } });
        expect([...given].sort()).toEqual(['[false,{"1":2},4,0,20]', '[true,{"1":2},4,5,9]']);
        expect([...cells].sort()).toEqual(['[false,0.25,240]', '[true,null,null]']);
    });

    test('the planners are asked a bounded number of times a run', async () => {
        await play({ table: WALL, settings: { skipLevels: WALL_SKIP, beaconCount: 2 } });
        // The walker draws a route after every reveal, not only after one beside the route
        expect(seam.plans / 12).toBeGreaterThan(1);
        expect(seam.plans / 12).toBeLessThan(40);
        expect(seam.beaconPlans / 12).toBeLessThan(6);
    });
});

describe('seeds', () => {
    const wall = { table: WALL, settings: { skipLevels: WALL_SKIP }, runs: 20 };

    test('the same seed gives the same result, however many runs are asked for', async () => {
        const one = await play(wall);
        expect(await play(wall)).toEqual(one);
        expect((await play({ ...wall, runs: 10 })).outcomes).toEqual(one.outcomes.slice(0, 10));
        expect((await play({ ...wall, seed: 4 })).outcomes).not.toEqual(one.outcomes);
        expect(new Set(one.outcomes.map((out) => `${out.tokens} ${out.hours}`)).size).toBeGreaterThan(15);
    });

    test('a floor holds the same rooms and the same luck however the ones above were walked', async () => {
        const floorsOf = async (settings) => {
            const seen = new Map();
            let run = 0;
            let last = 0;
            seam.seen = (state) => {
                if (state.floor < last) run++;
                last = state.floor;
                const rooms = state.cells.map(({ kind, subject, level, luck }) => ({ kind, subject, level, luck }));
                seen.set(`${run}/${state.floor}`, rooms);
            };
            await play({ settings, runs: 5 });
            return seen;
        };
        const rushed = await floorsOf({ rushFloor: 99 });
        const whole = await floorsOf({ rushFloor: 0 });
        expect(whole.size).toBeGreaterThan(10);
        for (const [key, rooms] of whole) expect(rushed.get(key)).toEqual(rooms);
        // and no two of them are alike
        expect(new Set([...rushed.values()].map((rooms) => JSON.stringify(rooms))).size).toBe(rushed.size);
    });

    test('the middle and the range', async () => {
        const result = await play(wall);
        const tokens = result.outcomes.map((out) => out.tokens).sort((a, b) => a - b);
        expect(result.tokens).toEqual({ low: tokens[1], mid: tokens[9], high: tokens[17] });
        expect(result.depthShares.reduce((total, { share }) => total + share, 0)).toBeCloseTo(1);
        expect(result.steady).toBe(false);
        expect(STEADY_RUNS).toBeGreaterThanOrEqual(100);
    });
});

describe('a setup that would need a guess is refused', () => {
    test.each([
        ['monsters', { monsters: [] }],
        ['skills', { skills: undefined }],
        ['supplies', { supplies: undefined }],
        ['a supply not read', { supplies: { torch: 5, shroud: null, beacon: 1 } }],
        ['a negative supply', { supplies: { torch: 5, shroud: 1, beacon: -1 } }],
        ['torch preserve', { torchPreserve: undefined }],
        ['a torch preserve in percent', { torchPreserve: 20 }],
        ['shroud tier', { shroudTier: 'golden' }],
        ['beacon reach', { beaconReach: 7 }],
    ])('%s', async (_, setup) => {
        await expect(play({ setup })).rejects.toThrow('[LabyrinthRunSim]');
    });

    test('no table, or nothing at all', async () => {
        await expect(play({ table: null })).rejects.toThrow('[LabyrinthRunSim]');
        await expect(simulateRuns()).rejects.toThrow('[LabyrinthRunSim]');
    });
});

describe('compareRuns', () => {
    const wall = { setup: SETUP, table: WALL, settings: { ...SETTINGS, skipLevels: WALL_SKIP }, runs: 40, seed: 11 };
    // As few runs as are judged, and no beacons to plan, which half the time went on
    const quick = { runs: 30, setup: { ...SETUP, supplies: { torch: 150, shroud: 6, beacon: 0 } } };

    test('a change that changes nothing has no difference, and none is clear', async () => {
        const { base, rows, stopped } = await compareRuns({ ...wall, ...quick }, [
            { label: 'same', settings: { ...wall.settings } },
        ]);
        expect(stopped).toBe(false);
        expect(rows[0].result.outcomes).toEqual(base.outcomes);
        for (const gap of Object.values(rows[0].differences)) {
            expect(gap).toEqual({ mean: 0, low: 0, high: 0, clear: false });
        }
        expect(rows[0]).toMatchObject({ label: 'same', pairs: 30, cutShare: 0, judged: true });
    });

    test('a real change is clear, on the same floors, and each figure is judged by itself', async () => {
        const { runs, setup } = quick;
        const { base, rows } = await compareRuns({ ...wall, setup, runs }, [
            { label: 'more shrouds', setup: { ...setup, supplies: { ...setup.supplies, shroud: 20 } } },
            { label: 'dearer', setup: { ...setup, prices: { ...setup.prices, crates: 5000 } } },
        ]);
        const [more, dearer] = rows;
        expect(more.differences.depth.clear).toBe(true);
        expect(more.differences.depth.mean).toBeGreaterThan(0.5);
        const byHand = more.result.outcomes.map((out, i) => out.depth - base.outcomes[i].depth);
        expect(more.differences.depth.mean).toBeCloseTo(byHand.reduce((a, b) => a + b, 0) / runs);
        expect(more.differences.depth.low).toBeLessThan(more.differences.depth.mean);
        expect(dearer.differences.cost).toEqual({ mean: 4000, low: 4000, high: 4000, clear: true });
        expect(dearer.differences.depth.clear).toBe(false);
    });

    test('under a quarter floor is no clear difference, however sure', async () => {
        // The base goes down a floor more in one run of ten
        let played = -1;
        seam.step = (state) => {
            if (state.floor === 1) played++;
            const deeper = played < 100 && played % 10 === 0;
            return state.floor === 1 || (state.floor === 2 && deeper)
                ? { action: 'descend', by: 'automation' }
                : { action: 'stop', why: WALK_STOPS.noShroud, by: 'next' };
        };
        const { rows } = await compareRuns({ ...wall, runs: 100 }, [{ label: 'less' }]);
        const { depth } = rows[0].differences;
        expect(depth.mean).toBeCloseTo(-0.1);
        expect(depth.high).toBeLessThan(0);
        expect(depth.clear).toBe(false);
    });

    test('a change less is known about is not called worse', async () => {
        const table = tableOf((level, subject) => (subject === IMP ? null : 1));
        const free = { ...wall, ...quick, table: SURE, settings: SETTINGS };
        const { rows } = await compareRuns(free, [{ label: 'no loadout', table }]);
        expect(rows[0]).toMatchObject({ pairs: 0, cutShare: 1, judged: false });
        expect(rows[0].differences.depth).toEqual({ mean: null, low: null, high: null, clear: false });
    });

    test('too few pairs, unknown bills and no variants', async () => {
        const few = await compareRuns({ ...wall, runs: 5 }, [
            { label: 'more', setup: { ...SETUP, supplies: { torch: 150, shroud: 30, beacon: 8 } } },
        ]);
        expect(few.rows[0].judged).toBe(false);
        expect(Object.values(few.rows[0].differences).some((gap) => gap.clear)).toBe(false);
        const short = { ...wall, runs: 3 };
        const unpriced = await compareRuns(short, [{ label: 'unpriced', setup: { ...SETUP, prices: null } }]);
        expect(unpriced.rows[0].differences.cost.mean).toBeNull();
        expect(unpriced.rows[0].differences.torches.mean).toBe(0);
        expect((await compareRuns(short)).rows).toEqual([]);
        const none = await compareRuns({ ...wall, runs: 0 }, [{ label: 'none' }]);
        expect(none.rows[0]).toMatchObject({ pairs: 0, cutShare: null, judged: false });
    });

    test('progress over all rows, and a stop keeps what was finished', async () => {
        const seen = [];
        await compareRuns({ ...wall, runs: 3, onProgress: (p) => seen.push(p) }, [{ label: 'a' }, { label: 'b' }]);
        expect(seen.map((p) => p.done)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(seen.every((p) => p.total === 9)).toBe(true);
        let done = 0;
        const options = { ...wall, runs: 3, onProgress: () => done++, shouldStop: () => done >= 5 };
        const stopped = await compareRuns(options, [{ label: 'a' }, { label: 'b' }]);
        expect(stopped.stopped).toBe(true);
        expect(stopped.rows.map((row) => [row.label, row.pairs])).toEqual([['a', 2]]);
    });
});
