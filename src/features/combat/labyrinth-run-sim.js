/**
 * Forecast of a labyrinth run: many made-up runs, floor by floor, on one setup.
 *
 * A run is played the way `labyrinth-run-walkers.js` says: the game's automation first, the Next button where it stands
 * still. Floors come from `labyrinth-floor-model.js` and clear chances from a table the caller brings
 * (`labyrinth-chance-table.js`). Everything else is measured: a torch goes on the first entry of a room and not on another
 * try, a shrouded room costs no torch and pays nothing, clearing a room shows its four neighbors. Nothing here acts on
 * the game.
 *
 * **What it does not know, it says.** A run that meets something nobody measured, or a room whose chance is not known, ends
 * there with that as its reason (`RUN_ENDS`, `cut: true`). The figures of such a run are what it had by then, so with
 * cut runs in it a range reads as "at least". It is never carried on with a guess.
 *
 * **Same seed, same result.** What a floor holds depends on the seed, the run and the floor number only, and every room's
 * luck is drawn with the floor, so two setups compared on one seed meet the same floors and the same luck however
 * differently they walk them.
 *
 * Hours are play time: attempts and the walk to each room. Time away from the game is not in them.
 */

import { yieldToEventLoop } from '../../utils/background-work.js';
import { floorModelFacts, generateFloor } from './labyrinth-floor-model.js';
import {
    ROOM_TRAVEL_SECONDS,
    labyrinthFloorLevelBand,
    labyrinthRoomRewards,
    shroudFailChance,
} from './labyrinth-formulas.js';
import { WALK_STOPS, autoStep, beaconRooms, walkStep } from './labyrinth-run-walkers.js';

/**
 * Every way a run can end. `cut` marks the ones where the forecast stops, not the player's run: what comes after is not
 * known. The names of the walkers' own stops are theirs (`WALK_STOPS`).
 */
export const RUN_ENDS = Object.freeze({
    noShroud: { text: 'no shroud left for the way down', cut: false },
    noTorch: { text: 'no torch left', cut: false },
    exitOutOfReach: { text: 'too few torches left to reach the exit', cut: false },
    hidden: { text: 'an unseen room is in the way and no beacon is left to show it', cut: false },
    unlit: { text: 'an unseen room is in the way and nothing shows it', cut: false },
    noRoute: { text: 'no way to the exit through rooms you are willing to enter', cut: false },
    notPathable: { text: 'the next room is not beside cleared ground', cut: false },
    nothingToDo: { text: 'nothing left to do', cut: false },
    nothingAllowed: { text: 'the automation stands still', cut: false },
    neverClears: { text: 'a room hardly any simulated try got through is in the way', cut: true },
    attemptsUsed: { text: 'Max Attempts per Room is used up in a room, and what follows is not known', cut: true },
    timeUp: { text: 'the hours are used up', cut: false },
    notMeasured: { text: 'the automation would meet something never measured', cut: true },
    chanceUnknown: { text: 'a room whose clear chance is not known has to be entered', cut: true },
    shroudFailed: { text: 'a shroud failed, and what that costs was never measured', cut: true },
    tableEdge: { text: 'the edge of what was simulated', cut: true },
    unmeasuredFloor: { text: 'a floor deeper than the rules are trusted to', cut: true },
    circles: { text: 'the forecast could not finish a floor', cut: true },
});

/**
 * Runs from which a range is steady. Measured on three made-up setups, 4,000 runs each: with 200 runs the depth range stays
 * within a floor and those of torches, tokens and hours within 10% of the middle in at least 97.5% of forecasts. With 100
 * runs that is 87% on the worst of the three, the one with the shortest runs.
 */
export const STEADY_RUNS = 200;

/** The range a forecast gives: one run in ten ends below it and one in ten above */
const RANGE = { low: 0.1, mid: 0.5, high: 0.9 };

/** Standard normal point of a two-sided 80% interval */
const Z80 = 1.2816;
/** A difference in depth smaller than this is not worth naming */
const CLEAR_FLOORS = 0.25;
/** Fewest pairs an interval is judged on, and the largest share of cut pairs it may leave out */
const MIN_PAIRS = 30;
const MAX_CUT_SHARE = 0.05;

/**
 * A fight probe can stop at 100 tries, so it cannot tell a chance under this from none. Without a limit on attempts a
 * run that has to clear such a room is not followed: nothing says how long it stands there.
 */
const LEAST_PROVABLE_CHANCE = 0.01;

/**
 * The smallest difference worth naming, by measure: an absolute figure and a share of the base's mean, whichever is
 * larger
 */
const SMALLEST = {
    depth: [CLEAR_FLOORS, 0],
    tokens: [10, 0.02],
    boxes: [1, 0.05],
    chests: [0.5, 0.05],
    purityRunes: [0.5, 0.05],
    torches: [3, 0.02],
    shrouds: [0.5, 0],
    beacons: [0.5, 0],
    hours: [0.2, 0.03],
    cost: [1000, 0.03],
};
/** How many times a table's own noise a difference between two tables has to be */
const NOISE_MARGIN = 2;
/** The fight probes' precision: the 95% half width they stop at, and the fewest and most tries */
const PROBE_HALF_WIDTH = 0.02;
const PROBE_TRIALS = [100, 2000];

/** How long the forecast works before it lets the page have a turn */
const SLICE_MS = 20;

const STOP_NAMES = Object.fromEntries(Object.entries(WALK_STOPS).map(([name, why]) => [why, name]));
const FIGHTABLE = new Set(['combat', 'skilling']);
const SUPPLIES = ['torch', 'shroud', 'beacon'];
/** What a room can pay, and with the torch, the tries and the shroud, everything a room needs luck for */
const REWARDS = { tokens: 'tokens', skillingBoxes: 'boxes', combatBoxes: 'boxes', refinementChests: 'chests' };
const REWARD_KEYS = [...Object.keys(REWARDS), 'purityRunes'];
const MEASURES = [
    'depth',
    'tokens',
    'boxes',
    'chests',
    'purityRunes',
    'torches',
    'shrouds',
    'beacons',
    'hours',
    'cost',
];

/**
 * @typedef {Object} RunSetup
 * @property {string[]} monsters - Monster hrids the labyrinth draws from
 * @property {string[]} skills - Skill hrids of its skilling rooms
 * @property {{torch: number, shroud: number, beacon: number}} supplies - Held at the door
 * @property {number} torchPreserve - Chance a torch is kept on use, 0 to 1 (`preserveChance` reads it off the item)
 * @property {'basic'|'advanced'|'expert'} shroudTier
 * @property {5|9|13} beaconReach - Rooms the carried beacon lights
 * @property {{explorerPatch?: boolean, purityRunes?: boolean}} [rewardRules] - `labyrinthRoomRewards`' options
 * @property {{torch?: number|null, shroud?: number|null, beacon?: number|null, crates?: number|null}} [prices] - Coins
 *   apiece, and for the crates of one entry together (0 when none are used). Null or left out is unknown, never 0
 */

/**
 * @typedef {Object} RunSettings - The walkers' `WalkSettings`, and:
 * @property {'both'|'automation'} [walk='both'] - Automation, then Next where it stands still; or the automation alone
 * @property {number|null} [hoursLimit] - Play time after which the player stops; none when it is not above 0
 * @property {number} [maxAttempts] - The game's Max Attempts per Room; none when it is not above 0. A room that takes
 *   more ends the run as a cut
 * @property {Object<number, Object>} [byFloor] - Settings that differ on a floor, by floor number
 *
 * Bring `pathCap` (the game's Max Path; left out is no limit), `skipLevels` for every subject and `usualBeacons`
 * as they are: the forecast fills none of them in.
 */

/**
 * @typedef {Object} Range
 * @property {number|null} low - 10% of runs are at or under it
 * @property {number|null} mid - The middle run
 * @property {number|null} high - 90% of runs are at or under it
 */

/** A stream of numbers in [0, 1) that depends on every part of its key */
function streamFor(...key) {
    let state = 0x9e3779b9;
    for (const part of key) {
        state = Math.imul(state ^ (part | 0), 0x85ebca6b);
        state = Math.imul(state ^ (state >>> 13), 0xc2b2ae35);
        state ^= state >>> 16;
    }
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Tries until a room is cleared, from one number in [0, 1) */
const triesFor = (chance, luck) => (chance >= 1 ? 1 : 1 + Math.floor(Math.log(1 - luck) / Math.log(1 - chance)));

/** An expected count as a whole one with the same average */
const wholeOf = (expected, luck) => Math.floor(expected) + (luck < expected - Math.floor(expected) ? 1 : 0);

const problem = (text) => new Error(`[LabyrinthRunSim] ${text}`);

/** Refuse a setup the forecast would have to guess at */
function checkSetup(setup, table) {
    if (!setup?.monsters?.length || !setup?.skills?.length) throw problem('a setup needs its monsters and skills');
    if (typeof table?.at !== 'function') throw problem('a chance table is needed');
    for (const kind of SUPPLIES) {
        const held = setup.supplies?.[kind];
        if (!Number.isInteger(held) || held < 0) throw problem(`the number of ${kind}s carried is not known`);
    }
    const keep = setup.torchPreserve;
    if (!(keep >= 0 && keep <= 1)) throw problem('the torch preserve chance is not known');
    if (shroudFailChance(setup.shroudTier, 0) === null) throw problem('the shroud tier is not known');
    if (!beaconRooms(0, 1, 1, setup.beaconReach)) throw problem('the rooms a beacon lights are not known');
}

/** Whether the table reaches the top of a floor's levels for anyone; a subject it knows nothing of does not count */
function tableCovers({ setup, table }, floor) {
    const { maxLevel } = labyrinthFloorLevelBand(floor);
    return (
        setup.monsters.some((hrid) => table.at('combat', hrid, maxLevel)) ||
        setup.skills.some((hrid) => table.at('skilling', hrid, maxLevel))
    );
}

/** A floor as the run comes down to it, every room's luck drawn */
function openFloor({ setup, table, seed }, run, floor) {
    const { cols, cells } = generateFloor(floor, streamFor(seed, run, floor, 1), setup);
    const luck = streamFor(seed, run, floor, 2);
    const board = cells.map((cell) => {
        const found = FIGHTABLE.has(cell.kind) ? table.at(cell.kind, cell.subject, cell.level) : null;
        const known = found && found.chance >= 0 && found.chance <= 1 && found.seconds >= 0;
        return {
            ...cell,
            revealed: false,
            cleared: false,
            entered: false,
            chance: known ? found.chance : null,
            // The walkers read the time to a clear, the table gives the time of one try
            seconds: known && found.chance > 0 ? found.seconds / found.chance : null,
            trySeconds: known ? found.seconds : null,
            luck: { torch: luck(), tries: luck(), shroud: luck(), pay: REWARD_KEYS.map(luck) },
        };
    });
    const { shroudTier } = setup;
    const state = { floor, cols, cells: board, held: null, shroudTier, queue: [], shroudsUsed: 0, notes: null };
    clearRoom(state, 0);
    return state;
}

const show = (state, center, reach) => {
    for (const idx of beaconRooms(center, state.cols, state.cells.length, reach)) state.cells[idx].revealed = true;
};

function clearRoom(state, idx) {
    state.cells[idx].cleared = true;
    show(state, idx, 5);
    state.queue = state.queue.filter((queued) => queued !== idx);
}

/** The number of things a floor can take before the walk must be going in circles */
const stepLimit = (state) => 4 * state.cells.length + state.held.beacon + 10;

/**
 * Walk one run to its end.
 * @returns {Promise<Object|null>} Null when the caller stopped it
 */
async function walkRun(job, run, pause) {
    const { setup, settings } = job;
    const held = { ...setup.supplies };
    const limit = settings?.hoursLimit > 0 ? settings.hoursLimit * 3600 : Infinity;
    const out = {
        run,
        depth: 0,
        end: null,
        seconds: 0,
        handover: null,
        lastShroud: null,
        floors: [],
        unjudged: new Set(),
    };
    for (const key of ['tokens', 'boxes', 'chests', 'purityRunes', 'unjudgedRooms']) out[key] = 0;

    /** Take time; false when it runs past the player's limit */
    const spend = (seconds) => {
        const over = out.seconds + seconds > limit;
        out.seconds = over ? limit : out.seconds + seconds;
        return !over;
    };

    /** Go into a room and stay until it is cleared; the name of the end when it is not */
    const enter = (state, row, idx) => {
        const cell = state.cells[idx];
        if (!cell.entered) {
            cell.entered = true;
            if (cell.luck.torch >= setup.torchPreserve) {
                held.torch--;
                row.torches++;
            }
        }
        let inRoom = 0;
        if (FIGHTABLE.has(cell.kind)) {
            if (cell.chance === null) return 'chanceUnknown';
            const most = settings?.maxAttempts > 0 ? settings.maxAttempts : Infinity;
            if (most === Infinity && cell.chance < LEAST_PROVABLE_CHANCE) return 'neverClears';
            const tries = cell.chance > 0 ? triesFor(cell.chance, cell.luck.tries) : Infinity;
            if (tries > most) {
                return spend(most * cell.trySeconds + ROOM_TRAVEL_SECONDS) ? 'attemptsUsed' : 'timeUp';
            }
            inRoom = tries * cell.trySeconds;
        }
        if (!spend(inRoom + ROOM_TRAVEL_SECONDS)) return 'timeUp';
        clearRoom(state, idx);
        row.cleared++;
        const pay = labyrinthRoomRewards(state.floor, cell.kind, setup.rewardRules);
        REWARD_KEYS.forEach((key, i) => (out[REWARDS[key] ?? key] += wholeOf(pay[key], cell.luck.pay[i])));
        return null;
    };

    /** Carry one step out; the name of the end when the run ends with it */
    const carryOut = (state, row, step) => {
        const { idx } = step;
        if (step.by === 'next') {
            out.handover ??= state.floor;
            row.next = true;
        }
        switch (step.action) {
            case 'enter':
                if (step.by === 'next' && !state.queue.includes(idx)) {
                    state.queue = [...state.queue, idx];
                    return null;
                }
                return enter(state, row, idx);
            case 'shroud':
                if (state.cells[idx].luck.shroud < shroudFailChance(setup.shroudTier, state.cells[idx].level)) {
                    return 'shroudFailed';
                }
                held.shroud--;
                row.shrouds++;
                state.shroudsUsed++;
                row.cleared++;
                clearRoom(state, idx);
                out.lastShroud = { floor: state.floor, torches: setup.supplies.torch - held.torch };
                return null;
            case 'beacon':
                held.beacon--;
                row.beacons++;
                show(state, idx, setup.beaconReach);
                return null;
            default:
                return STOP_NAMES[step.why] ?? 'circles';
        }
    };

    for (let floor = 1; !out.end; floor++) {
        if (await pause()) return null;
        out.depth = floor;
        if (floor > floorModelFacts.deepestTrustedFloor) out.end = 'unmeasuredFloor';
        else if (!job.covers(floor)) out.end = 'tableEdge';
        if (out.end) break;

        const state = openFloor(job, run, floor);
        const rules = { ...settings, ...settings?.byFloor?.[floor] };
        const step = rules.walk === 'automation' ? autoStep : walkStep;
        const row = { floor, torches: 0, shrouds: 0, beacons: 0, cleared: 0, seconds: 0, next: false, wayDown: false };
        out.floors.push(row);
        const from = out.seconds;
        state.held = held;
        for (let left = stepLimit(state); !out.end && !row.wayDown; left--) {
            // A long floor is many steps: the page gets its turn inside it too
            if (await pause(true)) return null;
            if (out.seconds >= limit) out.end = 'timeUp';
            else if (left <= 0) out.end = 'circles';
            else {
                const taken = step({ ...state, held: { ...held } }, rules);
                state.notes = taken.notes ?? null;
                if (taken.action === 'descend') row.wayDown = true;
                else out.end = carryOut(state, row, taken);
            }
        }
        row.seconds = out.seconds - from;
        for (const cell of state.cells) {
            if (!cell.revealed || !FIGHTABLE.has(cell.kind) || cell.chance !== null) continue;
            out.unjudgedRooms++;
            out.unjudged.add(cell.subject);
        }
    }
    return finishRun(out, held, setup);
}

/** The run's own totals */
function finishRun(out, held, { supplies, prices }) {
    const used = Object.fromEntries(SUPPLIES.map((kind) => [kind, supplies[kind] - held[kind]]));
    const { unjudged, seconds, ...rest } = out;
    // One of a kind without a price leaves the bill unknown, unless none of it was used
    const bill = SUPPLIES.map((kind) => (used[kind] === 0 ? 0 : priceOf(prices, kind) * used[kind]));
    const cost = bill.reduce((sum, part) => sum + part, priceOf(prices, 'crates'));
    return {
        ...rest,
        torches: used.torch,
        shrouds: used.shroud,
        beacons: used.beacon,
        hours: seconds / 3600,
        cost: Number.isFinite(cost) ? cost : null,
        cut: RUN_ENDS[out.end].cut,
        unjudged: [...unjudged],
    };
}

/** A price, or NaN when there is none */
const priceOf = (prices, kind) => {
    const price = prices?.[kind];
    return Number.isFinite(price) && price >= 0 ? price : NaN;
};

/** The point a share of the values lies at or under; null without values, or when any is not known */
function rangeOf(values) {
    if (!values.length || values.some((value) => value === null)) return { low: null, mid: null, high: null };
    const sorted = [...values].sort((a, b) => a - b);
    const at = (share) => sorted[Math.max(0, Math.ceil(share * sorted.length - 1e-9) - 1)];
    return { low: at(RANGE.low), mid: at(RANGE.mid), high: at(RANGE.high) };
}

/** How often each value comes up, as shares, the most frequent first */
function sharesOf(values) {
    const counts = new Map();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, share: count / values.length }));
}

const meanOf = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

function summarize(outcomes, { setup, seed }, stopped) {
    const floors = [];
    for (let floor = 1; ; floor++) {
        const rows = outcomes.map((out) => out.floors[floor - 1]).filter(Boolean);
        if (!rows.length) break;
        const mean = (key) => meanOf(rows.map((row) => row[key]));
        floors.push({
            floor,
            reached: rows.length / outcomes.length,
            wayDown: mean('wayDown'),
            next: mean('next'),
            torches: mean('torches'),
            shrouds: mean('shrouds'),
            beacons: mean('beacons'),
            cleared: mean('cleared'),
            hours: mean('seconds') / 3600,
        });
    }
    const handed = outcomes.filter((out) => out.handover !== null).map((out) => out.handover);
    const result = {};
    for (const key of MEASURES) result[key] = rangeOf(outcomes.map((out) => out[key]));
    return {
        ...result,
        depthShares: sharesOf(outcomes.map((out) => out.depth)),
        endedBy: Object.fromEntries(sharesOf(outcomes.map((out) => out.end)).map(({ value, share }) => [value, share])),
        cutShare: outcomes.length ? meanOf(outcomes.map((out) => Number(out.cut))) : null,
        unpriced: [...SUPPLIES, 'crates'].filter((kind) => Number.isNaN(priceOf(setup.prices, kind))),
        handover: { share: outcomes.length ? handed.length / outcomes.length : null, floor: rangeOf(handed) },
        unjudged: {
            rooms: outcomes.length ? meanOf(outcomes.map((out) => out.unjudgedRooms)) : null,
            subjects: [...new Set(outcomes.flatMap((out) => out.unjudged))].sort(),
        },
        perFloor: floors,
        runs: outcomes.length,
        steady: outcomes.length >= STEADY_RUNS,
        stopped,
        seed,
        outcomes,
    };
}

/**
 * Let the page have a turn when the slice is used up, and ask whether to go on. Inside a floor (`inside`) the caller
 * is asked only after a turn: there are many steps to a floor, and asking can cost more than a step.
 */
function pacer(shouldStop) {
    let since = Date.now();
    return async (inside = false) => {
        if (!inside && shouldStop?.()) return true;
        if (Date.now() - since < SLICE_MS) return false;
        await yieldToEventLoop();
        since = Date.now();
        return Boolean(shouldStop?.());
    };
}

/**
 * Play a setup's run many times.
 *
 * Every figure is a {@link Range} over the runs. Tokens, boxes and chests are drawn whole with the game's average; for the
 * boxes and chests of the exit only the average is known, so their range is the narrowest it can be. `cost` counts the
 * supplies used, not carried, and is unknown (nulls) while anything used has no price.
 *
 * @param {Object} options
 * @param {RunSetup} options.setup
 * @param {{at: (kind: string, subject: string, level: number) => ({chance: number, seconds: number}|null)}} options.table
 *   - `seconds` is the time of one try. A null is a chance that is not known
 * @param {RunSettings} options.settings
 * @param {number} [options.runs]
 * @param {number} [options.seed] - A whole number
 * @param {(progress: {done: number, total: number}) => void} [options.onProgress] - After every run
 * @param {() => boolean} [options.shouldStop] - Asked at every floor, and after every turn the page is given; the run it\n *   stops is left out
 * @returns {Promise<Object>} The ranges `depth`, `tokens`, `boxes`, `chests`, `purityRunes`, `torches`, `shrouds`,
 *   `beacons`, `hours`, `cost`; `depthShares` and `endedBy` (shares, most frequent first; the keys of `RUN_ENDS`);
 *   `cutShare`, the share of runs the forecast could not follow to their end, for which every figure is "at least";
 *   `unpriced`, the kinds without a price; `handover`, where Next first takes over; `unjudged`, the rooms seen without a
 *   known chance (a run) and whose they are; `perFloor`, means over the runs that got there; `runs`, `steady` (false
 *   under {@link STEADY_RUNS}), `stopped`, `seed`; and `outcomes`, every run
 * @throws {Error} When the setup leaves out something the forecast would have to guess
 */
export async function simulateRuns({
    setup,
    table,
    settings,
    runs = STEADY_RUNS,
    seed = 1,
    onProgress,
    shouldStop,
} = {}) {
    checkSetup(setup, table);
    const known = new Map();
    const job = { setup, table, settings: settings ?? {}, seed };
    job.covers = (floor) => {
        if (!known.has(floor)) known.set(floor, tableCovers(job, floor));
        return known.get(floor);
    };
    const pause = pacer(shouldStop);
    const total = Math.max(0, Math.floor(Number(runs) || 0));
    const outcomes = [];
    while (outcomes.length < total) {
        const out = await walkRun(job, outcomes.length, pause);
        if (!out) return summarize(outcomes, job, true);
        outcomes.push(out);
        onProgress?.({ done: outcomes.length, total });
    }
    return summarize(outcomes, job, false);
}

/** The mean of paired differences with its 80% interval; nulls without pairs or with a figure that is not known */
function differenceOf(pairs, key) {
    const none = { mean: null, low: null, high: null, clear: false };
    if (!pairs.length || pairs.some(([base, other]) => base[key] === null || other[key] === null)) return none;
    const gaps = pairs.map(([base, other]) => other[key] - base[key]);
    const mean = meanOf(gaps);
    if (gaps.length < 2) return { ...none, mean };
    const spread = Math.sqrt(gaps.reduce((sum, gap) => sum + (gap - mean) ** 2, 0) / (gaps.length - 1));
    const reach = (Z80 * spread) / Math.sqrt(gaps.length);
    const outside = mean - reach > 0 || mean + reach < 0;
    return { mean, low: mean - reach, high: mean + reach, clear: outside };
}

/**
 * A table as it might have come out on another simulation: every fight chance moved by one standard error of its probe,
 * up for every other monster and down for the rest (`sign` turns that around). Skilling chances are worked out, not
 * sampled, and stay.
 */
function shaken(table, monsters, sign) {
    const side = new Map([...monsters].sort().map((hrid, i) => [hrid, i % 2 ? sign : -sign]));
    return {
        at(kind, subject, level) {
            const found = table.at(kind, subject, level);
            if (!found || kind !== 'combat') return found;
            const p = found.chance;
            const variance = p * (1 - p);
            const wanted = (variance * 1.96 ** 2) / PROBE_HALF_WIDTH ** 2;
            const trials = Math.min(PROBE_TRIALS[1], Math.max(PROBE_TRIALS[0], wanted));
            const moved = p + side.get(subject) * Math.sqrt(variance / trials);
            return { ...found, chance: Math.min(1, Math.max(0, moved)) };
        },
    };
}

/** What a measure moves by when the base's own table is shaken; 0 where it cannot be told */
function noiseOf(up, down, key) {
    const pairs = up.outcomes.map((out, run) => [down.outcomes[run], out]).filter(([a, b]) => b && !a.cut && !b.cut);
    const found = differenceOf(pairs, key);
    return found.mean === null ? 0 : Math.abs(found.mean) / 2;
}

/** Whether a row's chances come from another simulation than the base's */
const simulatedApart = (base, table) =>
    Boolean(table) && table !== base && (table.fightKey === undefined || table.fightKey !== base.fightKey);

/**
 * Play changed setups on the same floors and the same luck as a base, and say what each change does.
 *
 * A difference is the mean over runs of "changed less base", run by run, and its interval is that of this mean (single
 * runs differ far more). It is `clear` when the interval leaves out zero and the difference is at least the smallest
 * worth naming (a quarter floor for depth). A row with a fight table simulated apart from the base's has to clear the
 * tables' own noise too: the base is played twice more with its chances moved by the probes' standard error, and the
 * difference must be twice what that moves. Give two tables with the same chances the same `fightKey`. Runs either side could not be followed to the end are left out of it; with more than one in twenty of those, or
 * under 30 pairs, nothing is clear (`judged` false): a change must not look worse only because less is known about it.
 *
 * @param {Object} base - `simulateRuns`' options
 * @param {Array<{label: string, setup?: RunSetup, table?: Object, settings?: RunSettings}>} variants - What to put in the
 *   base's place; the rest is the base's
 * @returns {Promise<{base: Object, rows: Array<{label: string, result: Object, differences: Object, pairs: number,
 *   cutShare: number|null, judged: boolean}>, stopped: boolean}>} `differences` by the names of the ranges, each
 *   `{mean, low, high, clear}`; a stop leaves the rows not begun out
 */
export async function compareRuns(base, variants = []) {
    const options = { runs: STEADY_RUNS, seed: 1, ...base };
    const each = Math.max(0, Math.floor(Number(options.runs) || 0));
    const shake = variants.some((variant) => simulatedApart(options.table, variant.table));
    const plays = variants.length + 1 + (shake ? 2 : 0);
    let played = 0;
    const play = async (change) => {
        const before = played++;
        return simulateRuns({
            ...options,
            ...change,
            onProgress: ({ done }) => options.onProgress?.({ done: before * each + done, total: plays * each }),
        });
    };
    const first = await play({});
    const rows = [];
    let { stopped } = first;
    let noise = null;
    if (shake && !stopped) {
        const up = await play({ table: shaken(options.table, options.setup.monsters, 1) });
        const down = await play({ table: shaken(options.table, options.setup.monsters, -1) });
        stopped = up.stopped || down.stopped;
        noise = Object.fromEntries(MEASURES.map((key) => [key, noiseOf(up, down, key)]));
    }
    for (const { label, setup, table, settings } of variants) {
        if (stopped) break;
        const change = Object.fromEntries(Object.entries({ setup, table, settings }).filter(([, value]) => value));
        const result = await play(change);
        ({ stopped } = result);
        const met = result.outcomes.map((out, run) => [first.outcomes[run], out]);
        const pairs = met.filter(([one, other]) => !one.cut && !other.cut);
        const cutShare = met.length ? 1 - pairs.length / met.length : null;
        const judged = pairs.length >= MIN_PAIRS && cutShare <= MAX_CUT_SHARE;
        const apart = simulatedApart(options.table, table);
        const differences = {};
        for (const key of MEASURES) {
            const found = differenceOf(pairs, key);
            const [least, share] = SMALLEST[key];
            const baseMean = pairs.length && found.mean !== null ? meanOf(pairs.map(([one]) => one[key])) : 0;
            const smallest = Math.max(least, share * Math.abs(baseMean), apart ? NOISE_MARGIN * noise[key] : 0);
            differences[key] = { ...found, clear: found.clear && judged && Math.abs(found.mean) >= smallest };
        }
        rows.push({ label, result, differences, pairs: pairs.length, cutShare, judged });
    }
    return { base: first, rows, stopped };
}
