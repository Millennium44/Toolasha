/**
 * Tests for the labyrinth floor model. Every floor here is made up; none is a recorded one.
 */

import { describe, expect, test } from 'vitest';

import { floorModelFacts, floorTallyDrift, generateFloor } from './labyrinth-floor-model.js';

const MONSTERS = [
    'cyclops',
    'dryad',
    'frost_sniper',
    'giant_mantis',
    'giant_scorpion',
    'mimic',
    'pyre_hunter',
    'salamander',
    'shadow_archer',
    'siren',
].map((name) => `/monsters/${name}`);

const SKILLS = [
    'alchemy',
    'brewing',
    'cheesesmithing',
    'cooking',
    'crafting',
    'enhancing',
    'foraging',
    'milking',
    'tailoring',
    'woodcutting',
].map((name) => `/skills/${name}`);

const SUBJECTS = { monsters: MONSTERS, skills: SKILLS };

/** mulberry32, so a failure reproduces */
function seeded(seed) {
    let a = seed;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** `x` entrance, `d` exit, `t` chest, `c:mimic@20` fight, `s:milking@40` skilling; one string a row */
function grid(...rows) {
    const cells = rows.flatMap((row) =>
        row
            .trim()
            .split(/\s+/)
            .map((word) => {
                if (word === 'x') return { kind: 'entrance', subject: null, level: null };
                if (word === 'd') return { kind: 'exit', subject: null, level: null };
                if (word === 't') return { kind: 'treasure', subject: null, level: null };
                const [, type, name, level] = /^([cs]):(\w+)@(\d+)$/.exec(word);
                return {
                    kind: type === 'c' ? 'combat' : 'skilling',
                    subject: type === 'c' ? `/monsters/${name}` : `/skills/${name}`,
                    level: Number(level),
                };
            })
    );
    return { cols: rows.length, cells };
}

/** Every exact rule a floor breaks, by name */
function brokenRules(floor, { cols, cells }) {
    const broken = [];
    const side = Math.min(3 + floor, 8);
    if (cols !== side || cells.length !== side * side) broken.push('side');
    if (cells[0]?.kind !== 'entrance' || cells.filter((c) => c.kind === 'entrance').length !== 1) {
        broken.push('entrance');
    }
    if (cells.at(-1)?.kind !== 'exit' || cells.filter((c) => c.kind === 'exit').length !== 1) broken.push('exit');
    if (cells.filter((c) => c.kind === 'treasure').length !== Math.min(floor, 6)) broken.push('chests');
    for (const cell of cells) {
        if (cell.kind === 'combat' || cell.kind === 'skilling') {
            const list = cell.kind === 'combat' ? MONSTERS : SKILLS;
            if (!list.includes(cell.subject)) broken.push('subject');
            if (!Number.isInteger(cell.level) || cell.level < 20 * floor || cell.level > 20 * floor + 20) {
                broken.push('level');
            }
        } else if (!['entrance', 'exit', 'treasure'].includes(cell.kind)) {
            broken.push('kind');
        } else if (cell.subject !== null || cell.level !== null) {
            broken.push('subject on a room without one');
        }
    }
    return broken;
}

/** Counts of the rooms of several floors, in the tally's shape */
function tallyOf(floors) {
    const tally = { floors: {} };
    for (const [floor, { cols, cells }] of floors) {
        const entry = (tally.floors[floor] ??= { cols: [], chests: [], combat: 0, skilling: 0, levels: {} });
        if (!entry.cols.includes(cols)) entry.cols.push(cols);
        const chests = cells.filter((c) => c.kind === 'treasure').length;
        if (!entry.chests.includes(chests)) entry.chests.push(chests);
        for (const cell of cells) {
            if (cell.kind !== 'combat' && cell.kind !== 'skilling') continue;
            entry[cell.kind]++;
            const offset = cell.level - 20 * floor;
            entry.levels[offset] = (entry.levels[offset] || 0) + 1;
        }
    }
    return tally;
}

const FLOOR_1 = grid(
    'x           c:mimic@20   s:milking@40  c:mimic@25',
    's:milking@31  c:mimic@40  t             s:cooking@20',
    'c:siren@33  s:milking@22 c:dryad@28    s:brewing@37',
    's:alchemy@39  c:cyclops@21 s:crafting@30 d'
);

// Six chests, three of one monster at one level, and both ends of the band
const FLOOR_6 = grid(
    'x c:mimic@120 c:mimic@120 c:mimic@120 s:milking@140 t c:siren@121 s:milking@139',
    't s:cooking@133 c:dryad@127 t s:foraging@124 c:salamander@131 s:enhancing@120 c:cyclops@140',
    'c:giant_mantis@122 s:brewing@123 t c:pyre_hunter@136 s:alchemy@128 c:frost_sniper@129 s:crafting@134 c:dryad@125',
    's:woodcutting@126 c:shadow_archer@137 s:tailoring@138 c:giant_scorpion@130 t c:mimic@132 s:milking@135 c:siren@120',
    'c:cyclops@121 s:milking@140 c:mimic@123 s:cooking@125 c:dryad@127 s:foraging@129 c:siren@131 s:brewing@133',
    's:alchemy@135 c:salamander@137 t c:mimic@139 s:crafting@122 c:pyre_hunter@124 s:tailoring@126 c:dryad@128',
    'c:frost_sniper@130 s:enhancing@132 c:cyclops@134 s:milking@136 c:siren@138 s:crafting@131 c:mimic@120 s:cooking@140',
    's:foraging@121 c:giant_mantis@124 s:brewing@127 c:shadow_archer@130 s:alchemy@133 c:mimic@136 s:milking@139 d'
);

const FLOOR_13 = grid(
    'x c:dryad@260 s:milking@280 t c:mimic@261 s:cooking@279 c:siren@262 s:brewing@278',
    's:alchemy@263 t c:cyclops@277 s:crafting@264 c:dryad@276 s:foraging@265 t c:mimic@275',
    'c:salamander@266 s:enhancing@274 c:pyre_hunter@267 s:milking@273 c:mimic@268 s:tailoring@272 c:siren@269 s:milking@271',
    's:woodcutting@270 c:frost_sniper@260 t c:giant_mantis@280 s:cooking@261 c:shadow_archer@279 s:brewing@262 c:dryad@278',
    'c:giant_scorpion@263 s:alchemy@277 c:mimic@264 s:crafting@276 t c:cyclops@265 s:foraging@275 c:siren@266',
    's:enhancing@274 c:dryad@267 s:milking@273 c:salamander@268 s:tailoring@272 c:mimic@269 s:woodcutting@271 c:siren@270',
    'c:pyre_hunter@260 s:cooking@280 c:frost_sniper@265 t c:giant_mantis@270 s:brewing@275 c:dryad@277 s:milking@263',
    's:alchemy@268 c:shadow_archer@272 s:crafting@266 c:mimic@274 s:foraging@262 c:cyclops@276 s:enhancing@264 d'
);

describe('made-up floors', () => {
    test.each([
        [1, FLOOR_1],
        [6, FLOOR_6],
        [13, FLOOR_13],
    ])('floor %i obeys the measured rules and shows no drift', (floor, board) => {
        expect(brokenRules(floor, board)).toEqual([]);
        const result = floorTallyDrift(tallyOf([[floor, board]]));
        expect(result.ok).toBe(true);
        expect(result.checked.layout).toBe(true);
    });

    test('the checker catches each way a floor can be wrong', () => {
        const wrong = { cols: 4, cells: FLOOR_1.cells.map((c) => ({ ...c })) };
        wrong.cells[1].level = 41;
        wrong.cells[6] = { kind: 'combat', subject: '/monsters/nobody', level: 30 };
        wrong.cells[15] = { kind: 'entrance', subject: null, level: null };
        expect(brokenRules(1, wrong)).toEqual(
            expect.arrayContaining(['level', 'subject', 'chests', 'exit', 'entrance'])
        );
    });
});

describe('generateFloor', () => {
    test('420 floors obey every fixed rule', () => {
        const rng = seeded(20261228);
        const floors = [];
        for (let floor = 1; floor <= 14; floor++) {
            for (let k = 0; k < 30; k++) {
                const board = generateFloor(floor, rng, SUBJECTS);
                expect(brokenRules(floor, board)).toEqual([]);
                floors.push([floor, board]);
            }
        }

        const rooms = floors.flatMap(([floor, b]) =>
            b.cells.filter((c) => c.subject).map((c) => ({ ...c, offset: c.level - 20 * floor }))
        );
        const combat = rooms.filter((r) => r.kind === 'combat').length;
        expect(combat / rooms.length).toBeGreaterThan(0.47);
        expect(combat / rooms.length).toBeLessThan(0.53);
        expect(new Set(rooms.map((r) => r.offset)).size).toBe(21);
        expect(new Set(rooms.map((r) => r.subject)).size).toBe(20);

        expect(floorTallyDrift(tallyOf(floors))).toEqual({
            ok: true,
            reason: 'agrees with the model',
            checked: { layout: true, kind: true, level: true },
        });
    });

    test('chests reach the neighbors of the entrance and both ends of the open cells', () => {
        const rng = seeded(7);
        const spots = new Set();
        for (let k = 0; k < 400; k++) {
            generateFloor(1, rng, SUBJECTS).cells.forEach((c, i) => c.kind === 'treasure' && spots.add(i));
        }
        expect([...spots].sort((a, b) => a - b)).toEqual(Array.from({ length: 14 }, (_, i) => i + 1));
    });

    test('the same seed builds the same floor', () => {
        expect(generateFloor(5, seeded(3), SUBJECTS)).toEqual(generateFloor(5, seeded(3), SUBJECTS));
    });

    test('the extremes of the rng stay inside the lists and the band', () => {
        for (const value of [0, 0.9999999999]) {
            const board = generateFloor(2, () => value, SUBJECTS);
            expect(brokenRules(2, board)).toEqual([]);
        }
    });

    test('no floor below 1, and no floor without subjects', () => {
        expect(generateFloor(0, seeded(1), SUBJECTS)).toBeNull();
        expect(generateFloor(1.5, seeded(1), SUBJECTS)).toBeNull();
        expect(() => generateFloor(1, seeded(1), { monsters: [], skills: SKILLS })).toThrow();
        expect(() => generateFloor(1, seeded(1), { monsters: MONSTERS, skills: [] })).toThrow();
        expect(() => generateFloor(1, seeded(1))).toThrow();
    });
});

describe('floorTallyDrift', () => {
    const evenLevels = (each) => Object.fromEntries(Array.from({ length: 21 }, (_, i) => [i, each]));

    test('says when there is nothing to judge', () => {
        const nothing = { ok: true, reason: 'too few rooms to judge' };
        for (const tally of [null, undefined, {}, { floors: {} }, { floors: { 3: {} } }]) {
            expect(floorTallyDrift(tally)).toMatchObject(nothing);
        }
        expect(floorTallyDrift({ floors: { 3: { combat: 0, skilling: 0, levels: {} } } })).toEqual({
            ...nothing,
            checked: { layout: false, kind: false, level: false },
        });
    });

    test('leaves floors deeper than the trusted one out', () => {
        const result = floorTallyDrift({ floors: { 20: { cols: [9], chests: [9], combat: 90, skilling: 0 } } });
        expect(result).toMatchObject({ ok: true, reason: 'only floors deeper than the trusted one' });
    });

    test.each([
        ['grid side', { 2: { cols: [6] } }, /floor 2 is 6 wide, not 5/],
        ['one odd grid among good ones', { 6: { cols: [8, 7] } }, /7 wide/],
        ['chest count', { 8: { chests: [7] } }, /7 chests, not 6/],
        ['no chests', { 1: { chests: [0] } }, /0 chests, not 1/],
        ['an unknown room kind', { 4: { other: 1 } }, /kind never seen/],
        ['a level above the band', { 4: { levels: { 21: 1 } } }, /outside its band/],
        ['a level below the band', { 4: { levels: { '-1': 1 } } }, /outside its band/],
        ['lopsided kinds', { 5: { combat: 60, skilling: 20 } }, /half each/],
        ['piled levels', { 5: { levels: { ...evenLevels(5), 20: 60 } } }, /no longer even/],
    ])('flags %s', (_name, floors, reason) => {
        const result = floorTallyDrift({ floors });
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(reason);
    });

    test('does not run a chi-square on a handful of rooms', () => {
        const result = floorTallyDrift({ floors: { 1: { combat: 29, skilling: 0, levels: { 0: 104 } } } });
        expect(result).toMatchObject({ ok: true, checked: { kind: false, level: false } });
    });

    test('pools floors and lets ordinary luck pass', () => {
        const floors = {
            1: { combat: 40, skilling: 25, levels: evenLevels(3) },
            2: { combat: 30, skilling: 35, levels: { ...evenLevels(3), 7: 9 } },
        };
        expect(floorTallyDrift({ floors })).toMatchObject({ ok: true, checked: { kind: true, level: true } });
    });

    test('reports every disagreement at once', () => {
        const result = floorTallyDrift({ floors: { 2: { cols: [9], chests: [3] } } });
        expect(result.reason).toBe('floor 2 is 9 wide, not 5; floor 2 has 3 chests, not 2');
    });
});

describe('floorModelFacts', () => {
    test('carries the rules and cannot be changed', () => {
        expect(floorModelFacts.gridSide.rule).toBe('min(3 + floor, 8)');
        expect(Object.isFrozen(floorModelFacts)).toBe(true);
        expect(Object.isFrozen(floorModelFacts.chests)).toBe(true);
    });
});
