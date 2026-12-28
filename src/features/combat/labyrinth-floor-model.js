/**
 * How the game builds a labyrinth floor.
 *
 * Pure and free of game state: a generator for made-up floors that obey its rules, the rules themselves, and a check that the rooms a player has seen still look like the model.
 */

import { labyrinthFloorLevelBand, labyrinthGridSize } from './labyrinth-formulas.js';

/** Level values a floor's band holds, both ends included */
const LEVEL_VALUES = 21;

/** Chest rooms never exceed this, however deep the floor */
const MAX_CHESTS = 6;

/** The deepest floor these rules are trusted to; a deeper one is not known to follow them */
const DEEPEST_TRUSTED_FLOOR = 14;

/** The rules floors are built by. Grid side and level band are computed by `labyrinth-formulas.js`. */
export const floorModelFacts = Object.freeze({
    deepestTrustedFloor: DEEPEST_TRUSTED_FLOOR,
    gridSide: Object.freeze({ rule: 'min(3 + floor, 8)' }),
    freshReveal: Object.freeze({ rule: 'the entrance, cleared, and its two neighbors' }),
    clearReveal: Object.freeze({ rule: 'the four neighbors of the cleared room, nothing further' }),
    exit: Object.freeze({ rule: 'exactly one, at the far corner; every cell is a room' }),
    chests: Object.freeze({ rule: 'min(floor, 6), exact', max: MAX_CHESTS }),
    kind: Object.freeze({ rule: 'the other rooms are fights or skilling, half each' }),
    subject: Object.freeze({ rule: 'even over the monsters and over the skills' }),
    level: Object.freeze({ rule: 'even over the 21 whole levels of 20F to 20F + 20' }),
    position: Object.freeze({ rule: 'level does not depend on position; chests are anywhere' }),
    notEstablished: Object.freeze([
        "whether chests avoid the entrance's neighbors",
        'floors below the trusted one',
        'whether there is a deepest floor',
    ]),
});

/** A whole number below `count` from the rng */
const pick = (rng, count) => Math.min(count - 1, Math.floor(rng() * count));

/**
 * Build one floor as the game does.
 *
 * Cells are row-major (`y * cols + x`): the entrance is cell 0 and the exit the last. Only fight and skilling rooms
 * carry a subject and a level, since those are the rooms a chance is looked up for (and the rooms the level rule was
 * measured on). Chests may lie anywhere but the entrance and the exit.
 *
 * @param {number} floor - Floor number, 1 or more
 * @param {() => number} rng - Returns [0, 1); the only source of randomness
 * @param {{monsters: string[], skills: string[]}} subjects - Monster and skill hrids
 * @returns {{cols: number, cells: Array<{kind: string, subject: string|null, level: number|null}>}|null} Null for a
 *   floor below 1 or not a whole number
 * @throws {Error} When either list of subjects is empty
 */
export function generateFloor(floor, rng, { monsters, skills } = {}) {
    if (!Number.isInteger(floor) || floor < 1) return null;
    if (!monsters?.length || !skills?.length) {
        throw new Error('[LabyrinthFloorModel] generateFloor needs monsters and skills');
    }
    const cols = labyrinthGridSize(floor);
    const count = cols * cols;
    const { minLevel } = labyrinthFloorLevelBand(floor);

    const open = [];
    for (let i = 1; i < count - 1; i++) open.push(i);
    const chests = new Set();
    for (let k = 0; k < Math.min(floor, MAX_CHESTS) && open.length; k++) {
        chests.add(open.splice(pick(rng, open.length), 1)[0]);
    }

    const cells = [];
    for (let i = 0; i < count; i++) {
        let kind = null;
        if (i === 0) kind = 'entrance';
        else if (i === count - 1) kind = 'exit';
        else if (chests.has(i)) kind = 'treasure';
        if (kind) {
            cells.push({ kind, subject: null, level: null });
            continue;
        }
        const combat = rng() < 0.5;
        const list = combat ? monsters : skills;
        cells.push({
            kind: combat ? 'combat' : 'skilling',
            subject: list[pick(rng, list.length)],
            level: minLevel + pick(rng, LEVEL_VALUES),
        });
    }
    return { cols, cells };
}

/** Critical values at a 0.001 false-alarm rate: drift withdraws advice, so it has to be plain */
const CHI_SQUARE_DF1 = 10.828;
const CHI_SQUARE_DF20 = 45.315;

/** Fewest rooms each chi-square is run on: the level test needs 5 expected in each of its 21 bins */
const MIN_KIND_ROOMS = 30;
const MIN_LEVEL_ROOMS = 5 * LEVEL_VALUES;

const chiSquareEven = (counts) => {
    const expected = counts.reduce((a, b) => a + b, 0) / counts.length;
    return counts.reduce((sum, seen) => sum + (seen - expected) ** 2 / expected, 0);
};

/**
 * Whether the rooms a player has seen still look like the model.
 *
 * The tally is keyed by floor number. Every field is optional:
 *
 * ```
 * { floors: { '6': {
 *     cols: [8],          // distinct grid sides seen
 *     chests: [6],        // distinct `totalTreasureRooms` values seen, never a count of chests in sight
 *     combat: 30,         // fight rooms seen
 *     skilling: 28,       // skilling rooms seen
 *     other: 0,           // rooms of any other kind (not fight, skilling, chest or exit)
 *     levels: { '0': 3 }, // fight and skilling rooms by level minus 20 x floor
 * } } }
 * ```
 *
 * Grid side, chest count, level band and room kinds are checked exactly; the split of fights against skilling and the
 * spread of levels by chi-square, pooled over floors. Floors deeper than the trusted one are left out.
 *
 * @param {Object|null|undefined} tally
 * @returns {{ok: boolean, reason: string, checked: {layout: boolean, kind: boolean, level: boolean}}} `ok` false only
 *   on a disagreement; `checked` says which tests had anything to judge, so an empty tally is `ok` with none checked
 */
export function floorTallyDrift(tally) {
    const problems = [];
    const checked = { layout: false, kind: false, level: false };
    let combat = 0;
    let skilling = 0;
    const levels = new Array(LEVEL_VALUES).fill(0);
    let skipped = 0;

    for (const [key, seen] of Object.entries(tally?.floors ?? {})) {
        const floor = Number(key);
        if (!Number.isInteger(floor) || floor < 1 || !seen) continue;
        if (floor > DEEPEST_TRUSTED_FLOOR) {
            skipped++;
            continue;
        }
        const side = labyrinthGridSize(floor);
        for (const cols of seen.cols ?? []) {
            checked.layout = true;
            if (cols !== side) problems.push(`floor ${floor} is ${cols} wide, not ${side}`);
        }
        const chestCount = Math.min(floor, MAX_CHESTS);
        for (const chests of seen.chests ?? []) {
            checked.layout = true;
            if (chests !== chestCount) problems.push(`floor ${floor} has ${chests} chests, not ${chestCount}`);
        }
        if (seen.other > 0) problems.push(`floor ${floor} has a room of a kind never seen before`);
        combat += seen.combat || 0;
        skilling += seen.skilling || 0;
        for (const [offsetKey, n] of Object.entries(seen.levels ?? {})) {
            if (!(n > 0)) continue;
            const offset = Number(offsetKey);
            if (!Number.isInteger(offset) || offset < 0 || offset >= LEVEL_VALUES) {
                problems.push(`floor ${floor} has a room level outside its band`);
                continue;
            }
            levels[offset] += n;
        }
    }

    if (combat + skilling >= MIN_KIND_ROOMS) {
        checked.kind = true;
        if (chiSquareEven([combat, skilling]) > CHI_SQUARE_DF1) {
            problems.push('fights and skilling rooms are no longer half each');
        }
    }
    if (levels.reduce((a, b) => a + b, 0) >= MIN_LEVEL_ROOMS) {
        checked.level = true;
        if (chiSquareEven(levels) > CHI_SQUARE_DF20) problems.push('room levels are no longer even over the band');
    }

    let reason = problems.join('; ');
    if (!reason) {
        if (checked.layout || checked.kind || checked.level) reason = 'agrees with the model';
        else reason = skipped ? 'only floors deeper than the trusted one' : 'too few rooms to judge';
    }
    return { ok: problems.length === 0, reason, checked };
}
