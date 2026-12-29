/**
 * Tests for the labyrinth walkers. The boards drawn here are made up; the recorded ones are test-server floors
 * (`src/__fixtures__/labyrinth-walks.js`).
 */

import { describe, expect, test, vi } from 'vitest';

import { WALKS, replayWalk } from '../../__fixtures__/labyrinth-walks.js';
import { generateFloor } from './labyrinth-floor-model.js';
import {
    WALK_QUEUED,
    WALK_STOPS,
    autoStep,
    beaconRooms,
    nextStep,
    tilesFor,
    walkStep,
} from './labyrinth-run-walkers.js';

// The clear-rate module is loaded only to hold `tilesFor` against its tile builder; what it reaches is left out
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_, fallback) => fallback, onSettingChange: () => () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { on: vi.fn(), off: vi.fn(), getInitClientData: () => null, getCurrentCharacterId: () => null },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, register: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../../core/storage.js', () => ({ default: { get: async () => null, tryGet: async () => null } }));
vi.mock('../../api/marketplace.js', () => ({ default: { isLoaded: () => false, getPrice: () => null } }));

// A large module: loaded here so that its load does not count against one test's time limit
const { default: clearRate } = await import('./labyrinth-clear-rate.js');

const ORC = '/monsters/orc';
const COOKING = '/skills/cooking';
const LEVEL = 100;

/**
 * A floor drawn as text, a word a room: `x` cleared, `t` chest, `d` exit, `f` fight, `s` skilling, `F` a fight that is all but
 * lost, `H` a fight above the skip level, `u` a fight without a chance, `.` hidden. `*` marks a room entered before.
 */
function draw(text, over = {}) {
    const lines = text.trim().split(/\n\s*/);
    const cells = lines.flatMap((line) =>
        line
            .trim()
            .split(/\s+/)
            .map((word) => {
                const letter = word[0];
                const kind = { t: 'treasure', d: 'exit', s: 'skilling', '.': null, x: null }[letter];
                const fight = kind === undefined;
                return {
                    kind: fight ? 'combat' : kind,
                    subject: fight ? ORC : kind === 'skilling' ? COOKING : null,
                    level: fight || kind === 'skilling' ? (letter === 'H' ? LEVEL + 1 : LEVEL) : null,
                    revealed: letter !== '.',
                    cleared: letter === 'x',
                    entered: word.endsWith('*'),
                    chance: letter === 'F' ? 0.02 : letter === 'u' ? null : fight || kind === 'skilling' ? 0.95 : null,
                    seconds: fight && letter !== 'u' ? 30 : null,
                };
            })
    );
    const { held, ...rest } = over;
    return {
        floor: 3,
        cols: lines.length,
        cells,
        held: { torch: 90, shroud: 5, beacon: 5, ...held },
        shroudTier: 'expert',
        ...rest,
    };
}

const AUTO = { rushFloor: 0, skipLevels: { [ORC]: LEVEL, [COOKING]: LEVEL } };
const NEXT = { pathPct: 30, unknownMode: 'shroud', beaconCount: 0, beaconPlanFor: 0 };

/** A step without its notes */
const bare = ({ notes: _notes, ...step }) => step;

describe('autoStep', () => {
    test('a chest in reach comes first, the lowest-numbered of several', () => {
        const state = draw(`x f f
                            t x t
                            t f d`);
        // 3, 5 and 6 are chests; the middle room is cleared but apart from the ground until 1 or 3 is
        expect(autoStep(state, AUTO)).toEqual({ action: 'enter', idx: 3 });
        state.cells[3].cleared = true;
        expect(autoStep(state, AUTO)).toEqual({ action: 'enter', idx: 5 });
    });

    test('a chest it cannot reach yet does not pull it off the way out', () => {
        const state = draw(`x f f t
                            f . . .
                            . . . .
                            . . . .`);
        expect(autoStep(state, AUTO).idx).toBe(4);
    });

    test('the shortest way to the exit goes round the rooms above the skip level', () => {
        const state = draw(`x f H .
                            H f f .
                            . H f .
                            . . . .`);
        expect(autoStep(state, AUTO)).toEqual({ action: 'enter', idx: 1 });
        state.cells[1].cleared = true;
        expect(autoStep(state, AUTO)).toEqual({ action: 'enter', idx: 5 });
    });

    test('equally far: most hidden neighbors, then straightest to the exit, then the lowest number', () => {
        // 1 and 4 mirror each other
        expect(
            autoStep(
                draw(`x f . .
                      f . . .
                      . . . .
                      . . . .`),
                AUTO
            ).idx
        ).toBe(1);
        // 2 sits beside two hidden rooms and so does 5, which is nearer the diagonal
        expect(
            autoStep(
                draw(`x x f .
                      f f . .
                      . . . .
                      . . . .`),
                AUTO
            ).idx
        ).toBe(5);
        // 6 has fewer hidden neighbors than 9, though both are as near the diagonal
        expect(
            autoStep(
                draw(`x x f f
                      f x f f
                      . f . .
                      . . . .`),
                AUTO
            ).idx
        ).toBe(9);
    });

    test('takes the exit when it is next, then the lowest allowed room, then goes down', () => {
        const state = draw(`x x x
                            f H x
                            f f d`);
        expect(autoStep(state, AUTO)).toEqual({ action: 'enter', idx: 8 });
        state.cells[8].cleared = true;
        expect(autoStep(state, AUTO)).toEqual({ action: 'enter', idx: 3 });
        state.cells[3].cleared = true;
        expect(autoStep(state, AUTO)).toEqual({ action: 'enter', idx: 6 });
        state.cells[6].cleared = true;
        state.cells[7].cleared = true;
        // Only the room above the skip level is left
        expect(autoStep(state, AUTO)).toEqual({ action: 'descend' });
    });

    test('a rush floor is left as soon as its exit is cleared, chest or not', () => {
        const state = draw(`x x x
                            t f x
                            f f x`);
        expect(autoStep(state, { ...AUTO, rushFloor: 3 })).toEqual({ action: 'descend' });
        expect(autoStep(state, { ...AUTO, rushFloor: 2 })).toEqual({ action: 'enter', idx: 3 });
    });

    test('stands still when nothing it may enter is in reach', () => {
        const state = draw(`x H .
                            H f .
                            . . .`);
        expect(autoStep(state, AUTO)).toEqual({ action: 'stop', why: WALK_STOPS.nothingAllowed });
    });

    test('with the way out shut off it still takes the lowest allowed room', () => {
        const state = draw(`x f H
                            f H f
                            f H d`);
        expect(autoStep(state, AUTO)).toEqual({ action: 'enter', idx: 1 });
    });

    test('stops without a torch, but goes on in a room it already entered', () => {
        const drawn = (word) =>
            draw(
                `x ${word} H
                 H .  .
                 . .  .`,
                { held: { torch: 0 } }
            );
        expect(autoStep(drawn('f'), AUTO)).toEqual({ action: 'stop', idx: 1, why: WALK_STOPS.noTorch });
        expect(autoStep(drawn('f*'), AUTO)).toEqual({ action: 'enter', idx: 1 });
        // A count that could not be read is not a count of none
        const unread = drawn('f');
        unread.held.torch = null;
        expect(autoStep(unread, AUTO).action).toBe('enter');
    });

    test('answers "not measured" where a cleared room cut off from the ground would change the way', () => {
        // Through the cleared rooms 4 is nearest; were they shut, 1 and 4 would be as far and 1 the lower number
        const state = draw(`x f f f
                            f f f f
                            x f f f
                            x x x f`);
        expect(autoStep(state, AUTO)).toEqual({ action: 'stop', idx: 4, why: WALK_STOPS.notMeasured });
        // One that changes nothing is no reason to stop
        const beside = draw(`x f f f
                             f f f f
                             x f f f
                             f f f f`);
        beside.cells[1].level = LEVEL + 1;
        expect(autoStep(beside, AUTO)).toEqual({ action: 'enter', idx: 4 });
    });

    test('answers "not measured" for a subject without a skip level or a room of no known kind', () => {
        const state = draw(`x f .
                            s . .
                            . . .`);
        const unmeasured = { action: 'stop', idx: 3, why: WALK_STOPS.notMeasured };
        expect(autoStep(state, { skipLevels: { [ORC]: LEVEL } })).toEqual(unmeasured);
        expect(autoStep(state, {}).why).toBe(WALK_STOPS.notMeasured);
        state.cells[3].kind = 'puzzle';
        expect(autoStep(state, AUTO)).toEqual(unmeasured);
        // A skip level of 0 was set by the player: it enters nothing
        expect(autoStep(draw('x f\nf d'), { skipLevels: { [ORC]: 0 } }).why).toBe(WALK_STOPS.nothingAllowed);
    });

    test('says nothing to do for a floor that is not there', () => {
        for (const state of [undefined, {}, { cols: 0, cells: [] }]) {
            expect(autoStep(state, AUTO)).toEqual({ action: 'stop', why: WALK_STOPS.nothingToDo });
            expect(bare(nextStep(state, NEXT))).toEqual({ action: 'stop', why: WALK_STOPS.nothingToDo });
        }
    });
});

describe('nextStep endings', () => {
    test('exit reached: the way down once the route is walked, but not while a room is queued', () => {
        const state = draw(`x x x
                            f f x
                            f f x`);
        expect(bare(nextStep(state, NEXT))).toEqual({ action: 'descend' });
        const queued = { ...state, queue: [3] };
        expect(bare(nextStep(queued, NEXT))).toEqual({ action: 'enter', idx: 3, why: WALK_QUEUED });
    });

    test('exit reached with a chest left: the chest first', () => {
        const state = draw(`x x x
                            t f x
                            f f x`);
        const first = nextStep(state, NEXT);
        expect(bare(first)).toEqual({ action: 'enter', idx: 3 });
        state.cells[3].cleared = true;
        expect(nextStep({ ...state, notes: first.notes }, NEXT).action).toBe('descend');
    });

    test('blocked with no shroud', () => {
        const state = draw(
            `x F f
             F f f
             f f d`,
            { held: { shroud: 0 } }
        );
        expect(bare(nextStep(state, NEXT))).toMatchObject({ action: 'stop', why: WALK_STOPS.noShroud });
        state.held.shroud = 1;
        expect(nextStep(state, NEXT).action).toBe('shroud');
    });

    test('no torch', () => {
        const state = draw(
            `x f f
             f f f
             f f d`,
            { held: { torch: 0 } }
        );
        expect(nextStep(state, NEXT)).toMatchObject({ action: 'stop', why: WALK_STOPS.noTorch });
    });

    test('torches short of the exit: the chests they still reach, then a stop', () => {
        const state = draw(
            `x t f f
             f f f f
             f f f f
             f f f d`,
            { held: { torch: 1, shroud: 0 } }
        );
        const first = nextStep(state, NEXT);
        expect(bare(first)).toEqual({ action: 'enter', idx: 1 });
        state.cells[1].cleared = true;
        state.held.torch = 0;
        expect(nextStep({ ...state, notes: first.notes }, NEXT)).toMatchObject({
            action: 'stop',
            why: WALK_STOPS.noTorch,
        });
    });

    test('one torch and a shroud for every other room: the exit', () => {
        const state = draw(
            `x t f f
             f f f f
             f f f f
             f f f d`,
            { held: { torch: 1, shroud: 5 } }
        );
        let notes = null;
        const actions = [];
        for (let i = 0; i < 6; i++) {
            const step = nextStep({ ...state, notes }, NEXT);
            actions.push(step.action);
            state.cells[step.idx].cleared = true;
            notes = step.notes;
        }
        expect(actions).toEqual([...Array(5).fill('shroud'), 'enter']);
        expect(state.cells[15].cleared).toBe(true);
    });

    test('chest unreachable: one that only a shroud would open is left, and the way down is taken', () => {
        for (const shroud of [0, 5]) {
            const state = draw(
                `x x x
                 F f x
                 t F x`,
                { held: { shroud } }
            );
            state.cells[4].chance = 0.02;
            expect(nextStep(state, NEXT).action).toBe('descend');
            // The automation enters no such chest either: it takes what its skip levels allow
            state.cells[3].level = state.cells[4].level = state.cells[7].level = LEVEL + 1;
            expect(autoStep(state, AUTO)).toEqual({ action: 'descend' });
        }
    });

    test('hidden room needing a shroud: a beacon that reveals it, and a stop without one', () => {
        const text = `x F .
                      F F .
                      . . .`;
        const state = draw(text, { held: { beacon: 0 } });
        const first = nextStep(state, NEXT);
        expect(first.action).toBe('shroud');
        state.cells[first.idx].cleared = true;
        const second = nextStep({ ...state, notes: first.notes }, NEXT);
        const hidden = draw(
            `x x .
             F . .
             . . .`,
            { held: { beacon: 0 } }
        );
        expect(second.action).toBe('shroud');
        expect(nextStep(hidden, NEXT)).toMatchObject({ action: 'stop', why: WALK_STOPS.hidden });
        hidden.held.beacon = 1;
        expect(nextStep(hidden, NEXT).action).toBe('beacon');
    });

    test('nothing to do: the route is all queued, so the first queued room runs', () => {
        const state = draw(
            `x f
             F d`,
            { queue: [1, 3] }
        );
        expect(bare(nextStep(state, NEXT))).toEqual({ action: 'enter', idx: 1, why: WALK_QUEUED });
        state.held.torch = 0;
        expect(nextStep(state, NEXT)).toMatchObject({ action: 'stop', why: WALK_STOPS.noTorch });
    });

    test('exit cleared but no route to be had: down only when no chest is left', () => {
        // The exit was shrouded from afar; every room on the way is one the player will not enter
        const state = draw(`x u u
                            u u t
                            u u x`);
        const settings = { ...NEXT, unknownMode: 'avoid' };
        expect(nextStep(state, settings)).toMatchObject({ action: 'stop', why: WALK_STOPS.noRoute });
        state.cells[5].cleared = true;
        expect(nextStep(state, settings).action).toBe('descend');
        // The game counts a chest nobody has seen yet among those left
        Object.assign(state.cells[7], { kind: 'treasure', revealed: false });
        expect(nextStep(state, settings)).toMatchObject({ action: 'stop', why: WALK_STOPS.noRoute });
    });

    test('nothing but the number of chests is read off a hidden room', () => {
        const plain = draw(`x f . .
                            f . . .
                            . . . .
                            . . . .`);
        const known = structuredClone(plain);
        known.cells.forEach((cell, idx) => {
            if (cell.revealed) return;
            Object.assign(cell, {
                kind: idx % 2 ? 'treasure' : 'combat',
                subject: ORC,
                level: 999,
                chance: 0,
                seconds: 9,
            });
        });
        for (const held of [{}, { beacon: 0 }]) {
            Object.assign(plain.held, held);
            Object.assign(known.held, held);
            expect(nextStep(known, NEXT)).toEqual(nextStep(plain, NEXT));
            expect(autoStep(known, AUTO)).toEqual(autoStep(plain, AUTO));
        }
    });

    test('no route: every way out goes through rooms the player will not walk unseen', () => {
        const state = draw(
            `x f .
             f . .
             . . .`,
            { held: { beacon: 0 } }
        );
        expect(nextStep(state, { ...NEXT, unknownMode: 'avoid' })).toMatchObject({
            action: 'stop',
            why: WALK_STOPS.noRoute,
        });
    });
});

describe('nextStep rules', () => {
    test('queues the route in order from the room being run, up to the path cap', () => {
        const state = draw(`x f f
                            F F f
                            F F d`);
        const walked = [];
        let notes = null;
        for (let i = 0; i < 4; i++) {
            const step = nextStep({ ...state, queue: [...walked], notes }, NEXT);
            expect(step.action).toBe('enter');
            walked.push(step.idx);
            notes = step.notes;
        }
        expect(walked).toEqual([1, 2, 5, 8]);
        expect(nextStep({ ...state, queue: [1, 2, 5] }, { ...NEXT, pathCap: 3 })).toMatchObject({
            idx: 1,
            why: WALK_QUEUED,
        });
        expect(nextStep({ ...state, queue: [1, 2] }, { ...NEXT, pathCap: 3 }).idx).toBe(5);
    });

    test('a cleared room apart from the ground does not make its neighbors walkable', () => {
        const state = draw(`x F f
                            F x f
                            F f d`);
        const step = nextStep(state, NEXT);
        expect(step.action).toBe('shroud');
        expect([1, 3]).toContain(step.idx);
    });

    test('a route room beside cleared ground that is not joined to the entrance is not queued', () => {
        const state = draw(`x f f
                            f x f
                            f f d`);
        const { notes } = nextStep(state, NEXT);
        // A route drawn while the player stood elsewhere can open with a room only the island touches
        const adrift = { ...notes, route: { ...notes.route, order: [5, 8] } };
        expect(nextStep({ ...state, notes: adrift }, NEXT)).toMatchObject({
            action: 'stop',
            idx: 5,
            why: WALK_STOPS.notPathable,
        });
        // Queued rooms join it to the entrance
        expect(nextStep({ ...state, queue: [1], notes: adrift }, NEXT)).toMatchObject({ action: 'enter', idx: 5 });
    });

    test('a room at Path % is walked, one under it is shrouded', () => {
        const state = draw('x f\nF d');
        state.cells[1].chance = 0.3;
        expect(nextStep(state, NEXT)).toMatchObject({ action: 'enter', idx: 1 });
        state.cells[1].chance = 0.29;
        state.cells[2].chance = 0.29;
        expect(nextStep(state, NEXT).action).toBe('shroud');
    });

    test('a revealed room without a chance is never walked as if it were 0% or 100%', () => {
        const state = draw('x u\nF d');
        expect(nextStep(state, { ...NEXT, unknownMode: 'clearable' })).toMatchObject({ action: 'enter', idx: 1 });
        expect(nextStep(state, NEXT).action).toBe('shroud');
        expect(nextStep(state, { ...NEXT, unknownMode: 'avoid' })).toMatchObject({ action: 'shroud', idx: 2 });
    });

    test('the route is kept until a reveal, even where a fresh one would differ', () => {
        const state = draw(`x f f
                            f F f
                            f f d`);
        const first = nextStep(state, NEXT);
        const [from, other] = first.idx === 1 ? [1, 3] : [3, 1];
        expect(first.idx).toBe(from);
        // The other side becomes a sure thing; with the same rooms in sight the drawn route stands
        state.cells[from].chance = 0.4;
        state.cells[other].cleared = true;
        expect(nextStep({ ...state, notes: first.notes }, NEXT).idx).toBe(from);
    });

    test('a supply count that no longer covers the route has it drawn again', () => {
        // One shroud short-cuts to the exit; without it the long way is walked
        const state = draw(
            `x F d
             f f f
             f f f`,
            { held: { torch: 90, shroud: 1 } }
        );
        // The exit is the last room, so the board is turned to have it there
        state.cells = draw(`x f f
                            F f f
                            F F d`).cells;
        const first = nextStep(state, NEXT);
        expect(first.notes.route.mark).toMatchObject({ torch: 90, shroud: 1 });
        const same = nextStep({ ...state, notes: first.notes }, NEXT);
        expect(same.notes.route).toBe(first.notes.route);
        const short = nextStep({ ...state, held: { ...state.held, torch: 1 }, notes: first.notes }, NEXT);
        expect(short.notes.route).not.toBe(first.notes.route);
    });

    test('does not change the notes, the state or the settings it was given', () => {
        const state = draw(`x f .
                            f . .
                            . . .`);
        const { notes } = nextStep(state, NEXT);
        const copy = structuredClone({ state, notes, NEXT });
        nextStep({ ...state, notes, held: { torch: 1, shroud: 0, beacon: 1 } }, NEXT);
        expect({ state, notes, NEXT }).toEqual(copy);
    });

    test("notes of another floor are dropped, and a state's own floor starts afresh", () => {
        const state = draw(`x f .
                            f . .
                            . . .`);
        const { notes } = nextStep(state, NEXT);
        expect(nextStep({ ...state, floor: 4, notes }, NEXT)).toEqual(nextStep({ ...state, floor: 4 }, NEXT));
    });
});

describe('nextStep short on torches', () => {
    const board = `x f f
                   F F f
                   F F d`;

    test('a room that could be cleared is shrouded to save a torch, and stays so while shrouds are used up', () => {
        const state = draw(board, { held: { torch: 4, shroud: 6 } });
        const steps = [];
        let notes = null;
        for (let i = 0; i < 4; i++) {
            const step = nextStep({ ...state, notes }, NEXT);
            steps.push([step.action, step.idx]);
            state.cells[step.idx].cleared = true;
            state.held[step.action === 'shroud' ? 'shroud' : 'torch']--;
            notes = step.notes;
        }
        expect(steps).toEqual([
            ['shroud', 1],
            ['shroud', 2],
            ['enter', 5],
            ['enter', 8],
        ]);
        expect(notes.short).toBe(true);
    });

    test('with torches enough it is entered, and automation enters it either way', () => {
        expect(nextStep(draw(board, { held: { torch: 90, shroud: 6 } }), NEXT)).toMatchObject({
            action: 'enter',
            idx: 1,
        });
        const [few, many] = [4, 90].map((torch) => bare(autoStep(draw(board, { held: { torch, shroud: 6 } }), AUTO)));
        expect(few).toEqual(many);
        expect(few.action).toBe('enter');
    });

    test('none is shrouded for a torch with shrouds that can fail there, or of a tier not known', () => {
        for (const shroudTier of ['advanced', null, undefined]) {
            const state = { ...draw(board, { floor: 12, held: { torch: 4, shroud: 6 } }), shroudTier };
            const step = nextStep(state, NEXT);
            expect(step).toMatchObject({ action: 'enter', idx: 1 });
            expect(step.notes.short).toBe(false);
        }
    });
});

describe('nextStep beacons', () => {
    const DARK = `x f . . . .
                  f . . . . .
                  . . . . . .
                  . . . . . .
                  . . . . . .
                  . . . . . .`;

    /** Place beacons until Next does something else, lighting `reach` rooms with each */
    function light(state, settings, reach = 13) {
        const placed = [];
        let notes = null;
        for (let i = 0; i < 25; i++) {
            const step = nextStep({ ...state, notes }, settings);
            notes = step.notes;
            if (step.action !== 'beacon') return { placed, step };
            placed.push(step.idx);
            if (state.held.beacon !== null) state.held.beacon--;
            for (const idx of beaconRooms(step.idx, state.cols, state.cells.length, reach)) {
                const cell = state.cells[idx];
                if (!cell.revealed) Object.assign(cell, { revealed: true, kind: 'combat', subject: ORC, level: LEVEL });
                cell.chance = 0.95;
            }
        }
        throw new Error('never stopped placing beacons');
    }

    test('lights the way before the first room, as many as asked for and never one twice', () => {
        for (const beaconCount of [0, 1, 3, 4]) {
            const { placed, step } = light(draw(DARK, { held: { beacon: 9 } }), { ...NEXT, beaconCount });
            expect(new Set(placed).size).toBe(placed.length);
            if (beaconCount > 2) expect(placed.length).toBeLessThanOrEqual(beaconCount);
            expect(placed.length).toBeGreaterThan(0);
            expect(step.action).not.toBe('beacon');
        }
    });

    test('a beacon that lights less than planned is not placed on the same room again', () => {
        for (const reach of [5, 9]) {
            const { placed } = light(draw(DARK, { held: { beacon: 9 } }), { ...NEXT, beaconCount: 3 }, reach);
            expect(new Set(placed).size).toBe(placed.length);
        }
    });

    test('never places more than are held, and an unread count is no limit', () => {
        for (const beacon of [0, 1, 2]) {
            const { placed } = light(draw(DARK, { held: { beacon } }), { ...NEXT, beaconCount: 5 });
            expect(placed.length).toBeLessThanOrEqual(beacon);
        }
        expect(light(draw(DARK, { held: { beacon: null } }), NEXT).placed.length).toBeGreaterThan(0);
    });

    test('with the count at 0 the usual count for the floor is used, and only for that floor', () => {
        const planned = (usualBeacons, over) => {
            const state = draw(DARK, { held: { beacon: 9 }, ...over });
            return nextStep(state, { ...NEXT, usualBeacons }).notes.beacons.centers.length;
        };
        const fewest = planned(undefined);
        expect(planned({ 3: fewest + 2 })).toBe(fewest + 2);
        expect(planned({ 4: fewest + 2 })).toBe(fewest);
        expect(planned({ 3: 0 })).toBe(fewest);
        // Never more than are held, and never fewer than open the way
        expect(planned({ 3: 15 }, { held: { torch: 90, shroud: 5, beacon: fewest + 1 } })).toBe(fewest + 1);
        expect(planned({ 3: 1 })).toBe(fewest);
    });

    test('beacons planned for later are not placed before the route', () => {
        const now = light(draw(DARK, { held: { beacon: 9 } }), { ...NEXT, beaconCount: 2 }).placed;
        const staged = light(draw(DARK, { held: { beacon: 9 } }), { ...NEXT, beaconCount: 2, beaconPlanFor: 6 });
        expect(staged.placed.length).toBeLessThanOrEqual(now.length + 1);
        expect(staged.placed.length).toBeLessThan(6);
    });

    test('a beacon put off for later is brought forward for a hidden room that needs a shroud', () => {
        const state = draw(DARK, { held: { beacon: 9 } });
        const settings = { ...NEXT, beaconCount: 1, beaconPlanFor: 5 };
        const { notes } = nextStep(state, settings);
        const [now, ...later] = notes.beacons.centers;
        expect(now.later).toBe(false);
        const target = later.find((c) => c.later);
        expect(target).toBeDefined();
        // The route waits on a room only that later beacon reveals, and the ones for now are used up
        const need = target.watch.find((idx) => !now.watch.includes(idx) && idx !== 35);
        const from = beaconRooms(need, 6, 36, 5).find((idx) => idx !== need);
        state.cells[from].cleared = true;
        const waiting = {
            ...notes,
            route: { ...notes.route, order: [need, 35], shrouds: [need], sights: 0 },
            beacons: { ...notes.beacons, centers: [target], placed: [now.idx] },
        };
        waiting.route.sights = state.cells.filter((c) => c.revealed || c.cleared).length;
        const step = nextStep({ ...state, notes: waiting }, settings);
        expect(bare(step)).toEqual({ action: 'beacon', idx: target.idx });
        expect(step.notes.beacons.placed).toEqual([now.idx, target.idx]);
    });

    test('a beacon made up for a hidden shroud room gets nothing for the exit', () => {
        // Hidden: 9, which the route waits on, and the exit. A beacon on 10 would light both
        const state = draw(`x x x x
                            x x x x
                            f . f f
                            f f f .`);
        const route = { order: [9, 10, 11, 15], shrouds: [9], sights: 14, forSkip: false, mark: null };
        const waiting = { floor: 3, route, beaconsTried: true };
        expect(bare(nextStep({ ...state, notes: waiting }, NEXT))).toEqual({ action: 'beacon', idx: 9 });
    });

    test('skipping beacons, the exit is entered unseen instead of falling back to a beacon for it', () => {
        const state = draw(`x x x
                            f f x
                            f f .`);
        const runs = [1, 2, 3].map((n) => ({
            key: String(n),
            endedAt: n,
            floors: { 3: { shrouds: 0, beacons: 0, spent: { shroud: 0, beacon: 0 }, partial: false } },
        }));
        const step = nextStep(state, { ...NEXT, skipBeacons: { max: 2, runs } });
        expect(bare(step)).toEqual({ action: 'enter', idx: 8 });
        expect(step.notes.skip).toBeNull();
    });

    test('works the plan out again when fewer beacons are held than it still has to place', () => {
        const state = draw(DARK, { held: { beacon: 9 } });
        const settings = { ...NEXT, beaconCount: 4 };
        const { notes } = nextStep(state, settings);
        const planned = notes.beacons.centers.length;
        expect(planned).toBeGreaterThan(2);
        state.held.beacon = 2;
        const short = nextStep({ ...state, notes: { ...notes, beacons: { ...notes.beacons, placed: [] } } }, settings);
        expect(short.notes.beacons.centers.length).toBeLessThanOrEqual(2);
        // More in hand than before fills a plan that was cut short, and changes nothing for one that was not
        const poor = nextStep({ ...state, notes: null }, settings).notes;
        state.held.beacon = 9;
        const rich = nextStep({ ...state, notes: { ...poor, beacons: { ...poor.beacons, placed: [] } } }, settings);
        expect(rich.notes.beacons.centers.length).toBeGreaterThan(poor.beacons.centers.length);
        const { beacons } = nextStep({ ...state, held: { ...state.held, beacon: 12 }, notes }, settings).notes;
        expect(beacons.centers).toEqual(notes.beacons.centers);
    });

    test('a floor whose way out is in sight needs none', () => {
        const state = draw(`x f f
                            F F f
                            . F d`);
        expect(nextStep(state, { ...NEXT, beaconCount: 5 }).action).toBe('enter');
    });
});

describe('nextStep between routes that cost the same', () => {
    test('takes the faster one, or the one past the hidden room when told to', () => {
        // Down the right, or past the hidden room along the bottom, five rooms each
        const state = draw(`x x s s
                            x s s s
                            s s s s
                            s . s d`);
        const slow = [5, 6, 9, 10];
        state.cells.forEach((cell, i) => (cell.seconds = slow.includes(i) ? 500 : [2, 3, 7, 11].includes(i) ? 10 : 20));
        const settings = { ...NEXT, unknownMode: 'clearable', beaconCount: 0 };
        const route = (over) => nextStep(state, { ...settings, ...over }).notes.route.order;
        expect(route()).toEqual([2, 3, 7, 11, 15]);
        expect(route({ pathTieBreak: 'time' })).toEqual([2, 3, 7, 11, 15]);
        expect(route({ pathTieBreak: 'reveals' })).toEqual([8, 12, 13, 14, 15]);
    });
});

describe('nextStep and the chests', () => {
    test('short of shrouds, takes them first only while the torches last for every room', () => {
        const floor = (torch) =>
            draw(
                `x s s s
                 s F F F
                 s F F s
                 t F F d`,
                { held: { torch, shroud: 0 } }
            );
        const order = (torch) => nextStep(floor(torch), { ...NEXT, pathOrder: 'chests' }).notes.route.order;
        const [out, chest] = [
            [1, 2, 3, 7, 11, 15],
            [4, 8, 12],
        ];
        expect(order(8)).toEqual([...chest, ...out]);
        expect(order(7)).toEqual([...out, ...chest]);
    });

    test('goes for those the player chose, and down once the route has none left', () => {
        const floor = draw(`x u u u t
                            s u u u s
                            s t u u s
                            s u u u s
                            s s s s d`);
        const settings = { ...NEXT, unknownMode: 'shroud' };
        const chests = (pathChests) =>
            nextStep(floor, { ...settings, pathChests }).notes.route.order.filter((i) => [4, 11].includes(i));
        expect(chests(undefined).sort()).toEqual([11, 4]);
        expect(chests('near')).toEqual([11]);
        expect(chests('none')).toEqual([]);

        const out = draw(`x t
                          x x`);
        expect(nextStep(out, settings)).toMatchObject({ action: 'enter', idx: 1 });
        expect(nextStep(out, { ...settings, pathChests: 'none' }).action).toBe('descend');
    });
});

describe('nextStep and the order', () => {
    test('queues the way out first, or the chests, over the same rooms', () => {
        const floor = draw(`x s s
                            s u s
                            t u d`);
        const settings = { ...NEXT, unknownMode: 'shroud' };
        const orderOf = (pathOrder) => nextStep(floor, { ...settings, pathOrder }).notes.route.order;
        expect(orderOf(undefined)).toEqual([1, 2, 5, 8, 3, 6]);
        expect(orderOf('chests')).toEqual([3, 6, 1, 2, 5, 8]);
        expect(nextStep(floor, settings)).toMatchObject({ action: 'enter', idx: 1 });
        expect(nextStep(floor, { ...settings, pathOrder: 'chests' })).toMatchObject({ action: 'enter', idx: 3 });
    });
});

describe('nextStep against recorded presses', () => {
    /** Presses the walker answers differently, each with its reason */
    const MISSES = [
        // One step, armed and picked. The page was loaded again between this press and the one before it, which cleared the
        // button's memory: beacons it had put off for later were planned afresh. The replay keeps the memory; see below
        'run a F11: beacon 7,2',
        'run a F11: pick 7,2 beacon',
    ];
    const LINE = 0.95;
    // Floor 11 was run with 6 torches and 12 shrouds, when the route was cut to the torches but never spent a shroud to save
    // one. It is still planned so with the shrouds not known, and then the steps are still the recorded ones
    const asRecorded = (state, settings) =>
        nextStep(state.floor === 11 ? { ...state, held: { ...state.held, shroud: null } } : state, settings);
    const name = ({ walk, floor, label }) => `${walk} F${floor}: ${label}`;

    test('the same action in the same room on at least 95% of the test-server presses', () => {
        const presses = WALKS.flatMap((walk) => replayWalk(walk, asRecorded));
        // "wait for" carries nothing out, so it is held to that apart from the line
        const waits = presses.filter(({ label }) => label.startsWith('wait for'));
        const steps = presses.filter(({ label }) => !label.startsWith('wait for'));
        expect(waits.map(({ same }) => same)).toEqual([true, true]);
        expect(steps.length).toBeGreaterThan(0);
        expect(steps.filter(({ same }) => !same).map(name)).toEqual(MISSES);
        expect(steps.filter(({ same }) => same).length / steps.length).toBeGreaterThanOrEqual(LINE);
    });

    test('the missed step is the recorded one once the memory is dropped, as a page load does', () => {
        let last = null;
        replayWalk(WALKS[0], (state, settings) => {
            last = asRecorded({ ...state, notes: null }, settings);
            return asRecorded(state, settings);
        });
        // Column 7, row 2 of 8 columns
        expect(bare(last)).toEqual({ action: 'beacon', idx: 14 });
    });

    test('with the 6 torches and 12 shrouds it was run with, floor 11 is short, and stays within them', () => {
        const chestsOn = ({ route }, { cells }) => route.order.filter((i) => cells[i].kind === 'treasure').length;
        let drawn = 0;
        const presses = replayWalk(WALKS[0], (state, settings) => {
            const step = nextStep(state, settings);
            const { route, short } = step.notes;
            if (!route) return step;
            drawn++;
            expect(short).toBe(true);
            const open = route.order.filter((i) => !state.cells[i].cleared && !state.queue.includes(i));
            const shrouds = open.filter((i) => route.shrouds.includes(i)).length;
            expect(shrouds).toBeLessThanOrEqual(state.held.shroud);
            expect(open.length - shrouds).toBeLessThanOrEqual(state.held.torch);
            expect(route.order).toContain(state.cells.length - 1);
            const recorded = asRecorded({ ...state, notes: null }, settings).notes;
            expect(chestsOn(step.notes, state)).toBeGreaterThanOrEqual(chestsOn(recorded, state));
            return step;
        });
        expect(drawn).toBeGreaterThan(0);
        // Column 2, row 1: a room that could be cleared, shrouded at every one of its presses
        expect(presses.map(({ said }) => [said.action, said.idx])).toEqual(presses.map(() => ['shroud', 10]));
        expect(presses.length).toBe(5);
    });
});

describe('nextStep on the recorded floors with the route choice left at its default', () => {
    // The presses were recorded when Path took the route that uncovers more, so the default is not held to them
    // press by press. It is held to what it promises beside that route

    test('at every press its route opens no fewer chests, for no more shrouds and no more torches', () => {
        /** What the route drawn afresh on this state collects and still has to spend */
        const costOf = (state, settings) => {
            const { order, shrouds } = nextStep({ ...state, notes: null }, settings).notes.route ?? {};
            if (!order) return null;
            const open = order.filter((idx) => idx !== 0 && !state.cells[idx].cleared);
            return {
                chests: open.filter((idx) => state.cells[idx].kind === 'treasure').length,
                shrouds: shrouds.length,
                torches: open.filter((idx) => !shrouds.includes(idx) && idx !== state.queue[0]).length,
            };
        };
        const seen = { plans: 0, fewerTorches: 0 };
        for (const walk of WALKS) {
            replayWalk(walk, (state, settings) => {
                const { pathTieBreak, ...rest } = settings;
                expect(pathTieBreak).toBe('reveals');
                const [usual, own] = [costOf(state, settings), costOf(state, rest)];
                expect(own === null).toBe(usual === null);
                if (own) {
                    expect(own.chests).toBeGreaterThanOrEqual(usual.chests);
                    expect(own.shrouds).toBeLessThanOrEqual(usual.shrouds);
                    seen.plans++;
                    // Torches compare between equal chests
                    if (own.chests === usual.chests) {
                        expect(own.torches).toBeLessThanOrEqual(usual.torches);
                        if (own.torches < usual.torches) seen.fewerTorches++;
                    }
                }
                return nextStep(state, settings);
            });
        }
        expect(seen.plans).toBeGreaterThan(100);
        expect(seen.fewerTorches).toBeGreaterThan(0);
    });

    test('it presses something else only on the three floors where its route is another one', () => {
        const byDefault = (state, { pathTieBreak: _recorded, ...settings }) => nextStep(state, settings);
        const other = WALKS.flatMap((walk) => replayWalk(walk, byDefault)).filter(({ same }) => !same);
        expect([...new Set(other.map(({ walk, floor }) => `${walk} F${floor}`))]).toEqual([
            'run a F11',
            'run c F1',
            'run c F2',
        ]);
        // It has a room to go to there, and never stands still. On floor 11, short on torches, it shrouds them
        const actions = (short) =>
            new Set(other.filter(({ floor }) => (floor === 11) === short).map(({ said }) => said.action));
        expect(actions(false)).toEqual(new Set(['enter']));
        expect(actions(true)).toEqual(new Set(['shroud']));
    });
});

describe('nextStep skipping beacons', () => {
    const runs = [0, 1, 1].map((shrouds, i) => ({
        key: String(9 - i),
        endedAt: 9 - i,
        floors: { 3: { shrouds, beacons: 0, spent: { shroud: 0, beacon: 0 }, partial: false } },
    }));
    const SKIP = { ...NEXT, skipBeacons: { max: 2, runs } };
    const DARK = `x f . .
                  f . . .
                  . . . .
                  . . . .`;

    test('walks into the dark where the floor usually needs few shrouds, and lights it otherwise', () => {
        expect(nextStep(draw(DARK), SKIP).action).toBe('enter');
        expect(nextStep(draw(DARK), NEXT).action).toBe('beacon');
        for (const skipBeacons of [
            { max: 0, runs },
            { max: 2, runs: [] },
            { max: 2, runs: null },
        ]) {
            expect(nextStep(draw(DARK), { ...NEXT, skipBeacons }).action).toBe('beacon');
        }
    });

    test('waits for a hidden next room to come into sight instead of queueing it', () => {
        const state = draw(DARK);
        const first = nextStep(state, SKIP);
        const second = nextStep({ ...state, queue: [first.idx], notes: first.notes }, SKIP);
        expect(bare(second)).toEqual({ action: 'enter', idx: first.idx, why: WALK_QUEUED });
    });

    test('goes back to beacons when the next room is hidden and needs a shroud, or can never come into sight', () => {
        const route = (order, shrouds) => {
            const state = draw(DARK);
            const { notes } = nextStep(state, SKIP);
            return { ...state, notes: { ...notes, route: { ...notes.route, order, shrouds } } };
        };
        expect(nextStep(route([5, 15], [5]), SKIP).notes.skip).toBe('hidden');
        // Hidden with nothing queued: no room about to clear will show it
        const stuck = nextStep(route([5, 15], []), SKIP);
        expect(stuck.notes.skip).toBe('stuck');
        expect(stuck.action).toBe('beacon');
        expect(nextStep({ ...route([5, 15], []), queue: [1] }, SKIP).notes.skip).toBeNull();
    });

    test('goes back to beacons for the rest of the floor once the shrouds are used up', () => {
        const blocked = draw(`x F . .
                              F . . .
                              . . . .
                              . . . .`);
        expect(nextStep(blocked, SKIP).action).toBe('shroud');
        const used = nextStep({ ...blocked, shroudsUsed: 2 }, SKIP);
        expect(used.action).toBe('beacon');
        expect(used.notes.skip).toBe('count');
        // The verdict stays even if the count were read lower again
        expect(nextStep({ ...blocked, shroudsUsed: 0, notes: used.notes }, SKIP).notes.skip).toBe('count');
        const poor = nextStep({ ...blocked, held: { torch: 90, shroud: 1, beacon: 5 } }, SKIP);
        expect(poor.notes.skip).toBe('stock');
    });
});

describe('walkStep', () => {
    test('the automation acts while the queue is empty, Next where it stands still', () => {
        const free = draw(`x f f
                           H f f
                           H H d`);
        expect(bare(walkStep(free, { ...AUTO, ...NEXT }))).toEqual({ action: 'enter', idx: 1, by: 'automation' });
        const shut = draw(`x H H
                           H H H
                           H H d`);
        const next = walkStep(shut, { ...AUTO, ...NEXT });
        expect(next).toMatchObject({ action: 'enter', by: 'next' });
        // With a room queued the automation waits, whatever it could enter
        expect(walkStep({ ...free, queue: [1] }, { ...AUTO, ...NEXT })).toMatchObject({ by: 'next', idx: 2 });
    });

    test('starts again by itself when the queue Next filled runs empty, and goes down by itself', () => {
        const state = draw(`x H f
                            H H f
                            H H d`);
        const settings = { ...AUTO, ...NEXT };
        const first = walkStep(state, settings);
        expect(first).toMatchObject({ action: 'enter', idx: 1, by: 'next' });
        state.cells[1].cleared = true;
        expect(walkStep({ ...state, notes: first.notes }, settings)).toMatchObject({ idx: 2, by: 'automation' });
        for (const idx of [2, 5, 8]) state.cells[idx].cleared = true;
        expect(walkStep({ ...state, notes: first.notes }, settings)).toEqual({
            action: 'descend',
            by: 'automation',
            notes: first.notes,
        });
    });

    test('an automation case nobody recorded stops the walk instead of handing it to Next', () => {
        const state = draw('x f\nf d');
        expect(walkStep(state, NEXT)).toMatchObject({ action: 'stop', why: WALK_STOPS.notMeasured, by: 'automation' });
    });

    test('every made-up floor ends: down, or a stop with nothing left to press', () => {
        const subjects = { monsters: [ORC, '/monsters/imp'], skills: [COOKING] };
        const skipLevels = { [ORC]: 110, '/monsters/imp': 90, [COOKING]: 105 };
        const ends = {};
        let seed = 7;
        const rng = () => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return seed / 2147483648;
        };
        for (let run = 0; run < 150; run++) {
            const floor = 1 + (run % 9);
            const { cols, cells } = generateFloor(floor, rng, subjects);
            const board = cells.map((cell, idx) => ({
                ...cell,
                revealed: idx === 0 || idx === 1 || idx === cols,
                cleared: idx === 0,
                chance: ['combat', 'skilling'].includes(cell.kind) ? rng() : null,
                seconds: 20,
            }));
            const reach = [5, 9, 13][run % 3];
            const state = {
                floor,
                cols,
                cells: board,
                held: { torch: run % 7 ? 60 : 3, shroud: run % 5, beacon: run % 4 },
                queue: [],
                shroudsUsed: 0,
                notes: null,
            };
            const settings = { ...NEXT, rushFloor: run % 3, beaconCount: run % 6, skipLevels, pathCap: 3 };
            const band = floor * 20;
            for (const key of Object.keys(skipLevels))
                settings.skipLevels = { ...settings.skipLevels, [key]: band + 8 };
            const show = (idx) => (board[idx].revealed = true);
            const clear = (idx) => {
                board[idx].cleared = true;
                for (const nb of beaconRooms(idx, cols, board.length, 5)) show(nb);
            };
            let step = null;
            for (let i = 0; i < 400; i++) {
                step = walkStep(state, settings);
                state.notes = step.notes;
                if (step.action === 'stop' || step.action === 'descend') break;
                const { idx } = step;
                expect(board[idx].cleared && step.action !== 'beacon').toBe(false);
                if (step.action === 'beacon') {
                    expect(--state.held.beacon).toBeGreaterThanOrEqual(0);
                    beaconRooms(idx, cols, board.length, reach).forEach(show);
                } else if (step.action === 'shroud') {
                    expect(--state.held.shroud).toBeGreaterThanOrEqual(0);
                    expect(board[idx].revealed).toBe(true);
                    state.shroudsUsed++;
                    clear(idx);
                } else if (step.by === 'next' && !state.queue.includes(idx)) {
                    state.queue.push(idx);
                    expect(state.queue.length).toBeLessThanOrEqual(3);
                } else {
                    if (step.by === 'next') expect(idx).toBe(state.queue.shift());
                    expect(--state.held.torch).toBeGreaterThanOrEqual(0);
                    clear(idx);
                }
            }
            const how = step.action === 'stop' ? step.why : step.action;
            expect(['stop', 'descend']).toContain(step.action);
            ends[how] = (ends[how] ?? 0) + 1;
        }
        // The runs reach more than one ending, or this proves little
        expect(ends.descend).toBeGreaterThan(20);
        expect(Object.keys(ends).length).toBeGreaterThan(2);
        expect(ends[WALK_STOPS.notMeasured]).toBeUndefined();
    });
});

describe('tilesFor', () => {
    test('judges every room as buildPathTiles does', () => {
        // Two rooms alike, one of them cleared; an unjudged room; a chest, a cleared chest, hidden rooms, the exit unseen
        const state = draw(`x f f F
                            u u t x
                            s . . x
                            . . F .`);
        Object.assign(state.cells[7], { kind: 'treasure' });
        state.cells[2].chance = 0.3;
        state.cells[8].seconds = 0;
        const types = { combat: 'combat', skilling: 'skilling', treasure: 'treasure', exit: 'descend' };
        const flat = state.cells.map((cell) => ({
            roomType: cell.revealed && cell.kind ? `/labyrinth_room_types/${types[cell.kind]}` : '',
            isCleared: cell.cleared,
            recommendedLevel: cell.level ?? 0,
            monsterHrid: cell.revealed && cell.kind === 'combat' ? cell.subject : '',
            skillHrid: cell.revealed && cell.kind === 'skilling' ? cell.subject : '',
            cell,
        }));
        const fields = ['cleared', 'isEntrance', 'isTreasure', 'isExit', 'isUnknown', 'unjudged', 'needsShroud'];
        const brief = (tile) =>
            tile && [tile.index, ...fields.map((key) => tile[key]), tile.clearChance, tile.seconds ?? null];
        for (const pathPct of [1, 30, 31, 100]) {
            for (const unknownMode of ['shroud', 'clearable', 'avoid']) {
                for (const unjudgedMode of ['shroud', 'clearable', 'avoid']) {
                    const { tiles } = clearRate.constructor.prototype.buildPathTiles.call({}, flat, {
                        threshold: pathPct / 100,
                        unknownMode,
                        unjudgedMode,
                        chanceOf: (room) => room.cell.chance,
                        secondsOf: (room) => room.cell.seconds,
                    });
                    const ours = tilesFor(state, { pathPct, unknownMode }, unjudgedMode);
                    expect(ours.map(brief)).toEqual(tiles.map(brief));
                }
            }
        }
    });
});

describe('supplies by tier', () => {
    test('the rooms a beacon lights, cut at the edge of the floor', () => {
        expect(beaconRooms(12, 5, 25, 5)).toEqual([7, 11, 12, 13, 17]);
        expect(beaconRooms(12, 5, 25, 9)).toHaveLength(9);
        expect(beaconRooms(12, 5, 25, 13)).toHaveLength(13);
        expect(beaconRooms(0, 5, 25, 13)).toEqual([0, 1, 2, 5, 6, 10]);
        expect(beaconRooms(4, 5, 25, 5)).toEqual([3, 4, 9]);
        expect(beaconRooms(12, 5, 25, 7)).toBeNull();
    });
});
