/**
 * The torch warning's arithmetic. The failure to keep out is a false warning, which costs the player rooms they could
 * have cleared: so rooms the automation skips, ordinary luck and small shortfalls each have a test that nothing is said.
 *
 * Ledger records are in the shape the run ledger writes; the figures are made up.
 */

import { describe, expect, test } from 'vitest';
import { automationFloors, entriesLeft, judgeTorches, torchWords, usualReserve } from './labyrinth-torch-watch.js';
import { labyrinthRunStamp } from '../../utils/labyrinth-session.js';
import { roomsFullClear } from './labyrinth-run-ledger-math.js';

const EXPERT = '/items/expert_torch';
const BASIC = '/items/basic_torch';
const keepOf = (hrid) => ({ [EXPERT]: 0.2, [BASIC]: 0 })[hrid] ?? null;

const CLEARED = { roomType: '', recommendedLevel: 0, isCleared: true };
const room = (level = 200, more = {}) => ({
    roomType: '/labyrinth_room_types/combat',
    monsterHrid: '/monsters/dryad',
    recommendedLevel: level,
    ...more,
});
const CHEST = { roomType: '/labyrinth_room_types/treasure', recommendedLevel: 200 };
const EXIT = { roomType: '/labyrinth_room_types/descend', recommendedLevel: 0 };

/** An 8x8 floor, every cell what `at(x, y)` gives */
const grid = (at, size = 8) =>
    Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_unused, x) => at(x, y)));
const skipOver = (level) => (cell) => cell.recommendedLevel > level;
const never = () => false;

/**
 * A run played to the same plan: floors 1 to 3 crossed, 4 to `whole` cleared, `tail` torches spent below.
 * @param {number} startedMs
 */
function ledgerRun(
    startedMs,
    { whole = 10, tail = 40, keep = 0.2, torch = EXPERT, deepest = 13, floors = {}, ...more }
) {
    const cost = 1 - keep;
    const own = {};
    let spent = tail;
    for (let floor = 1; floor <= deepest; floor++) {
        const used = floor <= 3 ? 8 : floor <= whole ? Math.round(roomsFullClear(floor) * cost) : 7;
        if (floor <= whole) spent += used;
        own[floor] = {
            shrouds: 0,
            beacons: 0,
            spent: { shroud: 0, beacon: 0 },
            partial: floor === deepest,
            gain: { loot: {}, torch: used, chests: 6, planned: 0 },
        };
    }
    return {
        key: new Date(startedMs).toISOString(),
        endedAt: startedMs + 1e8,
        startTrusted: true,
        floor: deepest,
        start: { torch: 400 },
        left: { torch: 400 - spent },
        spent: { torch: spent, shroud: 5, beacon: 6 },
        itemHrids: { torch },
        ...more,
        floors: { ...own, ...floors },
    };
}
const T0 = Date.parse('2026-06-01T00:00:00Z');
const day = (n) => T0 + n * 864e5;
const plan = { full: 10, keep: 0.2, keepOf };

describe('the floors the automation clears', () => {
    test('0 and a missing setting are both off, and the upgrade level caps the setting', () => {
        expect(automationFloors({ labyrinthFullAutoFloor: 0, labyrinthRushForExitFloor: 0 }, {})).toEqual({
            rush: 0,
            full: 0,
        });
        expect(automationFloors(undefined, undefined)).toEqual({ rush: 0, full: 0 });
        const setting = { labyrinthFullAutoFloor: 10, labyrinthRushForExitFloor: 3 };
        expect(automationFloors(setting, { labyrinthFullAutoLevel: 15 })).toEqual({ rush: 3, full: 10 });
        expect(automationFloors(setting, { labyrinthFullAutoLevel: 7 })).toEqual({ rush: 3, full: 7 });
        expect(automationFloors(setting, {})).toEqual({ rush: 3, full: 10 });
    });
});

describe('entries left on the floor', () => {
    test('a fresh floor is every room but the entrance, and the exit is the shortest way across', () => {
        const fresh = grid((x, y) => (x + y === 0 ? CLEARED : null));
        expect(entriesLeft(fresh, never, 0)).toEqual({ all: 63, exit: 14 });
    });

    test('a room lost once costs nothing more, a skipped one is never entered, a chest always is', () => {
        const cells = grid(() => CLEARED);
        cells[0][1] = room(200, { entryCount: 3 });
        cells[1][1] = room(215);
        cells[2][1] = room(205);
        cells[3][1] = { ...CHEST, recommendedLevel: 219 };
        expect(entriesLeft(cells, skipOver(210), 0)).toEqual({ all: 2, exit: 0 });
    });

    test('hidden rooms count less by the share usually skipped, the hidden exit in full', () => {
        const cells = grid((x, y) => (x + y >= 13 ? null : CLEARED));
        expect(entriesLeft(cells, never, 0.5)).toEqual({ all: 2, exit: 2 });
    });

    test('rooms only reached through skipped ones are not counted, chests among them; a lost room is no wall', () => {
        // The last two columns lie behind a column of rooms over the skip level
        const cells = grid((x, y) => (x < 5 ? CLEARED : x === 5 ? room(219) : x === 6 && y === 2 ? CHEST : room(205)));
        expect(entriesLeft(cells, skipOver(210), 0).all).toBe(0);
        // One gap in the wall opens all of it: the gap itself and the sixteen rooms behind
        cells[4][5] = room(205);
        expect(entriesLeft(cells, skipOver(210), 0).all).toBe(17);
        cells[4][5] = room(219, { entryCount: 1 });
        expect(entriesLeft(cells, skipOver(210), 0).all).toBe(16);
        // By hand the exit is the wall and two rooms away
        expect(entriesLeft(cells, skipOver(210), 0).exit).toBe(3);
    });

    test('the way to the exit starts at the nearest cleared room', () => {
        const cells = grid((x, y) => (y === 0 ? CLEARED : x === 7 && y === 7 ? EXIT : room()));
        expect(entriesLeft(cells, never, 0).exit).toBe(7);
    });

    test('no grid, or half of one, is not read', () => {
        expect(entriesLeft([], never, 0)).toBeNull();
        expect(entriesLeft(undefined, never, 0)).toBeNull();
        expect(entriesLeft([[CLEARED, null], [null]], never, 0)).toBeNull();
    });
});

describe('what past runs used after their whole floors', () => {
    test('is the middle of the latest runs, and needs two of them', () => {
        const runs = [
            ledgerRun(day(3), { tail: 36 }),
            ledgerRun(day(2), { tail: 60 }),
            ledgerRun(day(1), { tail: 42 }),
        ];
        expect(usualReserve(runs, plan)).toMatchObject({ runs: 3 });
        expect(usualReserve(runs, plan).torches).toBeCloseTo(42);
        expect(usualReserve(runs.slice(0, 2), plan).torches).toBeCloseTo(48);
        expect(usualReserve(runs.slice(0, 1), plan)).toBeNull();
        expect(usualReserve([], plan)).toBeNull();
    });

    test('only the latest five are read', () => {
        const runs = [1, 2, 3, 4, 5, 6, 7].map((n) => ledgerRun(day(9 - n), { tail: n <= 5 ? 40 : 200 }));
        expect(usualReserve(runs, plan)).toMatchObject({ runs: 5 });
        expect(usualReserve(runs, plan).torches).toBeCloseTo(40);
    });

    test('the run being walked is not its own yardstick, under either spelling of its start', () => {
        const runs = [
            ledgerRun(day(3), { tail: 90 }),
            ledgerRun(day(2), { tail: 60 }),
            ledgerRun(day(1), { tail: 40 }),
        ];
        expect(usualReserve(runs, plan).torches).toBeCloseTo(60);
        expect(usualReserve(runs, { ...plan, current: labyrinthRunStamp(day(3)) }).torches).toBeCloseTo(50);
    });

    test('a run joined midway, one nobody saw end, and one that never got past its whole floors say nothing', () => {
        const good = ledgerRun(day(1), {});
        for (const bad of [
            ledgerRun(day(2), { startTrusted: false }),
            ledgerRun(day(2), { endedByInference: true }),
            ledgerRun(day(2), { deepest: 10 }),
            ledgerRun(day(2), { floors: undefined, spent: {} }),
        ]) {
            expect(usualReserve([bad, good], plan)).toBeNull();
        }
    });

    test('a run played to another plan says nothing; one floor off is the same plan', () => {
        const good = ledgerRun(day(1), { tail: 40 });
        // Whole floors up to 6 left plenty of torches, and the floors below ate them
        expect(usualReserve([ledgerRun(day(2), { whole: 6, tail: 200 }), good], plan)).toBeNull();
        // Floor 10 cut short last time: what floors 11 and down used is still the figure
        const cut = ledgerRun(day(2), { whole: 9, tail: 7 + 40 });
        expect(usualReserve([cut, good], plan).torches).toBeCloseTo(40);
    });

    test('runs with another torch compare by rooms, not torches', () => {
        const basic = [2, 1].map((n) => ledgerRun(day(n), { torch: BASIC, keep: 0, tail: 50 }));
        expect(usualReserve(basic, plan).torches).toBeCloseTo(40);
        const unknown = [2, 1].map((n) => ledgerRun(day(n), { torch: '/items/some_new_torch' }));
        expect(usualReserve(unknown, plan)).toBeNull();
    });

    test('one floor cut in two by a reload is filled in, two are not', () => {
        const cutFloor = { shrouds: 0, beacons: 0, spent: { shroud: 0, beacon: 0 }, partial: true };
        const good = ledgerRun(day(1), {});
        const one = ledgerRun(day(2), { floors: { 7: cutFloor } });
        expect(usualReserve([one, good], plan).torches).toBeCloseTo(40, 0);
        expect(usualReserve([ledgerRun(day(2), { floors: { 6: cutFloor, 7: cutFloor } }), good], plan)).toBeNull();
    });
});

describe('how many rooms past runs went into', () => {
    const withRooms = (n, entered) => {
        const run = ledgerRun(day(n), {});
        run.floors[10].rooms = { entered, cleared: entered, seenCombat: 30, seenSkilling: 25 };
        return run;
    };

    test('is the middle share by floor, for floors two runs counted', () => {
        const runs = [withRooms(3, 57), withRooms(2, 55), ledgerRun(day(1), {})];
        const { entered } = usualReserve(runs, plan);
        expect(entered[10]).toBeCloseTo(56 / 63);
        // Older records count no rooms: nothing is said of their floors
        expect(Object.keys(entered)).toEqual(['10']);
        expect(usualReserve([withRooms(2, 57), ledgerRun(day(1), {})], plan).entered).toEqual({});
    });
});

describe('the verdict', () => {
    const entered = { 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1 };
    const base = { keep: 0.2, floor: 10, rush: 3, full: 10, skipShareOf: () => 0, reserve: 40, entered };
    const at = (more) => judgeTorches({ ...base, left: { all: 63, exit: 14 }, ...more });

    test('enough for the floor and the reserve: silent', () => {
        expect(at({ held: 95 })).toBeNull();
    });

    test('short on the last whole floor: clear on until the reserve is reached, then stop', () => {
        expect(at({ held: 70 })).toEqual({
            phase: 'later',
            floor: 10,
            full: 10,
            stopFloor: 10,
            stopAt: 40,
            held: 70,
            after: 20,
            reserve: 40,
        });
        expect(at({ held: 40, left: { all: 35, exit: 0 } })).toMatchObject({ phase: 'now', after: 12, stopAt: 40 });
        // The way to the exit is still to be paid for, so the time to stop comes that much sooner
        expect(at({ held: 48, left: { all: 45, exit: 10 } })).toMatchObject({ phase: 'now' });
    });

    test('a few torches short is not worth a floor', () => {
        // Expected to end 7 short of 40
        expect(at({ held: 41, left: { all: 10, exit: 0 } })).toBeNull();
        // Already far short, but only four rooms are left to save
        expect(at({ held: 30, left: { all: 4, exit: 0 } })).toBeNull();
        // And with nothing left there is nothing to save
        expect(at({ held: 0 })).toBeNull();
    });

    test('a shortfall early in the run that luck can still close is not said yet', () => {
        const early = { floor: 4, left: { all: 48, exit: 12 } };
        // 340 expected spent: 10 short, with 8 torches of luck still to come either way
        expect(at({ ...early, held: 371 })).toBeNull();
        expect(at({ ...early, held: 350 })).toMatchObject({ phase: 'later' });
        // Without a chance to be kept there is no luck in it
        expect(at({ ...early, keep: 0, held: 456 })).toMatchObject({ phase: 'later' });
    });

    test('rooms the automation skips are no torches to be spent', () => {
        const tight = { floor: 9, held: 135, left: { all: 63, exit: 14 } };
        expect(at({ ...tight, held: 125 })).toMatchObject({ phase: 'later' });
        expect(at({ ...tight, held: 125, skipShareOf: (f) => (f === 10 ? 0.3 : 0) })).toBeNull();
    });

    test('a floor ahead counts no more rooms than past runs went into', () => {
        const tight = { floor: 9, held: 125, left: { all: 63, exit: 14 } };
        expect(at(tight)).not.toBeNull();
        expect(at({ ...tight, entered: { 10: 45 / 63 } })).toBeNull();
    });

    test('with no past figure for a floor ahead the shortfall must be half as large again', () => {
        // Expected to end 10 short of 40: enough with the figure, not without
        const tight = { keep: 0, floor: 9, held: 156, left: { all: 63, exit: 14 } };
        expect(at(tight)).toMatchObject({ after: 30 });
        expect(at({ ...tight, entered: {} })).toBeNull();
        expect(at({ ...tight, entered: {}, held: 152 })).toMatchObject({ after: 26 });
        // The floor being walked is counted room by room and needs none
        expect(at({ keep: 0, held: 93, entered: {} })).toMatchObject({ after: 30 });
    });

    test('shrouds the game may use by itself each save an entry', () => {
        expect(at({ held: 70 })).toMatchObject({ after: 20 });
        expect(at({ held: 70, shrouds: 10 })).toMatchObject({ after: 28, stopAt: 40 });
        expect(at({ held: 70, shrouds: 20 })).toBeNull();
        // More shrouds than rooms is no gain of torches
        expect(at({ held: 30, left: { all: 12, exit: 0 }, shrouds: 50 })).toBeNull();
    });

    test('names the floor to stop on: the deepest one first, an earlier one only when that is not enough', () => {
        const on8 = { floor: 8, left: { all: 63, exit: 14 } };
        expect(at({ ...on8, held: 175 })).toMatchObject({ stopFloor: 10, stopAt: 40, phase: 'later' });
        // Not enough to clear floor 9 and still cross floor 10 with the reserve in hand
        const nine = at({ ...on8, held: 145 });
        expect(nine).toMatchObject({ stopFloor: 9, stopAt: Math.round(40 + 14 * 0.8) });
        expect(at({ ...on8, held: 60 })).toMatchObject({ stopFloor: 8, phase: 'now' });
    });

    test('once up it stays until half the shortfall is gone', () => {
        const luckier = { held: 45, left: { all: 14, exit: 0 } };
        expect(at(luckier)).toBeNull();
        expect(at({ ...luckier, shown: true })).not.toBeNull();
        expect(at({ held: 45, left: { all: 10, exit: 0 }, shown: true })).toBeNull();
    });

    test('silent on a crossed floor, below the automation, with automation off, and with a figure missing', () => {
        const short = { held: 60 };
        expect(at(short)).not.toBeNull();
        expect(at({ ...short, floor: 3 })).toBeNull();
        expect(at({ ...short, floor: 11 })).toBeNull();
        expect(at({ ...short, full: 0 })).toBeNull();
        expect(at({ ...short, rush: 10 })).toBeNull();
        expect(at({ held: NaN })).toBeNull();
        expect(at({ ...short, keep: null })).toBeNull();
        expect(at({ ...short, keep: 1 })).toBeNull();
        expect(at({ ...short, left: null })).toBeNull();
        expect(at({ ...short, reserve: 0 })).toBeNull();
    });
});

describe('the words', () => {
    const verdict = { phase: 'now', floor: 10, full: 10, stopFloor: 10, stopAt: 40, held: 40, after: 12, reserve: 40 };

    test('stop now: what to set and what to put it back to', () => {
        const words = torchWords(verdict, { rush: 3 });
        expect(words.text).toBe(
            '⚠ Torches: 40 left. Clearing Floor 10 leaves about 12; your last floors usually need 40. Stop clearing ' +
                'and head for the exit: set "Rush for exit up to floor" to 10, and back to 3 before the next run.'
        );
        expect(words.short).toBe('⚠ Rush to 10 now, back to 3 next run');
        expect(torchWords(verdict, { rush: 0 }).text).toContain('and back to Disabled before the next run.');
        expect(torchWords(verdict, { rush: 0 }).short).toContain('back to Disabled');
    });

    test('ahead of time, with the floors and where to stop', () => {
        const later = { ...verdict, phase: 'later', floor: 8, held: 146, after: 0 };
        const words = torchWords(later, { rush: 3 });
        expect(words.text).toBe(
            '⚠ Torches: 146 left. Clearing Floors 8 to 10 leaves none; your last floors usually need 40. On Floor 10, ' +
                'at about 40 torches, head for the exit: set "Rush for exit up to floor" to 10, and back to 3 before ' +
                'the next run.'
        );
        expect(words.short).toBe('⚠ Torches short: stop at 40 on Floor 10');
        expect(torchWords({ ...later, floor: 9 }, { rush: 0 }).text).toContain('Floors 9 and 10');
    });

    test('never tell the player to buy: a run keeps the supplies it was entered with', () => {
        for (const phase of ['now', 'later']) {
            expect(Object.values(torchWords({ ...verdict, phase }, { rush: 3 })).join(' ')).not.toMatch(/buy|shop/i);
        }
    });
});
