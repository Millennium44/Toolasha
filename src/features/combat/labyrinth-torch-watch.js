/**
 * Whether a labyrinth run is burning too many torches to reach its usual depth: the arithmetic and the words.
 *
 * A torch goes on the first entry into a room, unless the torch's own chance keeps it. The game's automation clears
 * whole floors up to "Full automation up to floor" (floors up to "Rush for exit up to floor" are only crossed); above it
 * the player walks by hand. On a whole floor it takes the chests in reach, then the exit, then every room not over a skip
 * level, so for most of the floor the way down is open already and every further room is a choice.
 *
 * The question asked here: with every whole floor still ahead cleared, are fewer torches left than the character's own
 * past runs went on to use after their whole floors (the reserve)? When not, nothing is said. When so, the verdict names
 * the floor to stop on and the torch count to stop at.
 *
 * A wrong warning costs the player rooms they could have cleared, a late one costs a few torches, so:
 * - rooms the automation will skip, or cannot get to past the ones it skips, are not counted as torches to be spent;
 * - a floor ahead counts no more rooms than past runs went into there; without such a figure the shortfall must be larger;
 * - while the game may use shrouds by itself, each one held is taken to save a torch (what it does with them is not known);
 * - a shortfall must be a real one (`MIN_SHORT`, `SHORT_SHARE`) and one that ordinary luck would not close (`LUCK_Z`);
 * - "stop now" is said only once the torches held are down to what the rest needs: until then nothing is lost.
 *
 * No state is held here; the page side is `labyrinth-torch-warning.js`.
 */

import { labyrinthRunStamp } from '../../utils/labyrinth-session.js';
import { measuredRuns, roomsFullClear, roomsRush } from './labyrinth-run-ledger-math.js';

/** Past runs the reserve needs, and how many of the latest it reads */
export const MIN_RUNS = 2;
export const MAX_RUNS = 5;
/** A shortfall worth a warning: this many torches and this share of the reserve, whichever is more */
const MIN_SHORT = 5;
const SHORT_SHARE = 0.2;
/** How sure the shortfall must be before it is first shown: one-sided 95% of the luck still to come */
const LUCK_Z = 1.65;
/** How much larger the shortfall must be while a floor ahead has no past run to say how many of its rooms are entered */
const UNSEEN_FLOOR = 1.5;
/** Share of a floor's rooms cleared from which the floor counts as cleared whole (measured: 0.87 and up; by hand 0.43) */
const WHOLE_SHARE = 0.6;

const SKIPPABLE = new Set(['/labyrinth_room_types/combat', '/labyrinth_room_types/skilling']);

/** A chance to keep the torch that can be worked with; null and 1 are not */
const isKeepChance = (keep) => Number.isFinite(keep) && keep >= 0 && keep < 1;

const wholeNumber = (value) => Math.max(0, Math.floor(Number(value) || 0));

/**
 * The floors the game's automation crosses and clears, from its own settings. 0 is "Disabled" for both.
 * @param {Object|null|undefined} setting - `characterSetting`
 * @param {Object|null|undefined} info - `characterInfo`; the automation also stops at the upgrade's own level
 * @returns {{rush: number, full: number}} Floors up to `rush` are only crossed; from there up to `full` cleared whole
 */
export function automationFloors(setting, info) {
    const level = info?.labyrinthFullAutoLevel;
    const asked = wholeNumber(setting?.labyrinthFullAutoFloor);
    return {
        rush: wholeNumber(setting?.labyrinthRushForExitFloor),
        full: level === undefined || level === null ? asked : Math.min(asked, wholeNumber(level)),
    };
}

/**
 * Entries still to be paid for on the floor on screen. A room counts when the automation can get to it: a skipped room is
 * a wall, and what is only reached through it is never entered.
 * @param {Array<Array<Object|null>>|null|undefined} roomData - The grid as the game sends it
 * @param {function(Object): boolean} isSkipped - Whether the automation passes a fight or skilling room over
 * @param {number} skipShare - Share of the rooms not revealed yet that it will pass over, 0..1
 * @returns {{all: number, exit: number}|null} Every room left, and only those on the shortest way to the exit, which the
 *   player may walk by hand and so through skipped rooms too; null
 *   when there is no whole grid to read
 */
export function entriesLeft(roomData, isSkipped, skipShare) {
    if (!Array.isArray(roomData) || !roomData.length || !Array.isArray(roomData[0])) return null;
    const cols = roomData[0].length;
    if (!cols || roomData.some((row) => !Array.isArray(row) || row.length !== cols)) return null;
    const cells = roomData.flat();
    const last = cells.length - 1;
    const share = Math.min(1, Math.max(0, skipShare || 0));
    const paid = (cell) => cell?.isCleared === true || Number(cell?.entryCount) > 0;
    const isWall = (cell) => !!cell && !paid(cell) && SKIPPABLE.has(cell.roomType) && isSkipped(cell);
    // Fewest uncleared rooms from any cleared room to each other one
    const walk = (blocked) => {
        const steps = cells.map((cell) => (cell?.isCleared === true ? 0 : Infinity));
        let wave = steps.flatMap((n, i) => (n === 0 ? [i] : []));
        while (wave.length) {
            const next = [];
            for (const i of wave) {
                const x = i % cols;
                for (const to of [i - cols, i + cols, x > 0 ? i - 1 : -1, x < cols - 1 ? i + 1 : -1]) {
                    if (to < 0 || to > last || steps[to] <= steps[i] + 1 || blocked(cells[to])) continue;
                    steps[to] = steps[i] + 1;
                    next.push(to);
                }
            }
            wave = next;
        }
        return steps;
    };
    const reached = walk(isWall);
    let all = 0;
    cells.forEach((cell, i) => {
        if (paid(cell) || !Number.isFinite(reached[i])) return;
        all += cell || i === last ? 1 : 1 - share;
    });
    const steps = walk(() => false);
    return { all, exit: Number.isFinite(steps[last]) ? steps[last] : roomsRush(cols - 3) };
}

/**
 * What one past run spent after floor `after`, in room entries (so runs with another torch compare).
 * @param {Object} run - Ledger record of a measured run
 * @param {number} full - The whole floors now asked for
 * @param {number} keep - That run's torch's chance to be kept
 * @returns {number|null} Null when the record cannot say, or the run was played to another plan
 */
function entriesAfterWholeFloors(run, full, keep) {
    const total = Number(run?.spent?.torch);
    if (!Number.isFinite(total)) return null;
    const spentOn = (floor) => {
        const entry = run.floors?.[floor];
        const torch = entry?.partial === false ? Number(entry.gain?.torch) : NaN;
        return Number.isFinite(torch) ? torch : null;
    };
    let whole = 0;
    for (const key of Object.keys(run.floors || {})) {
        const floor = Number(key);
        const torch = spentOn(floor);
        if (torch === null) continue;
        const cleared = Number(run.floors[key].rooms?.cleared);
        const rooms = Number.isFinite(cleared) ? cleared : torch / (1 - keep);
        if (rooms >= WHOLE_SHARE * roomsFullClear(floor)) whole = Math.max(whole, floor);
    }
    // One floor off is the same plan: the last whole floor cut short, or the setting moved by one. Further off, the run
    // had torches this plan does not leave, and what it did with them says nothing about this one
    if (!whole || Math.abs(whole - full) > 1) return null;
    const after = Math.max(whole, full);
    if (!(Number(run.floor) > after)) return null;
    let before = 0;
    let unread = 0;
    for (let floor = 1; floor <= after; floor++) {
        const torch = spentOn(floor);
        // A floor a reload cut in two has no figure of its own. One is filled in as a whole clear, the most it can have
        // cost, so the reserve can only come out too low
        if (torch === null) unread++;
        before += torch ?? roomsFullClear(floor) * (1 - keep);
    }
    return unread > 1 ? null : Math.max(0, total - before) / (1 - keep);
}

/** The median */
function middle(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The torches the character's runs usually go on to use after their whole floors.
 * @param {Array<Object>} runs - Ledger records, newest first
 * @param {Object} plan
 * @param {number} plan.full - The last floor cleared whole
 * @param {number} plan.keep - The torch now carried's chance to be kept
 * @param {function(string): (number|null)} plan.keepOf - The same for a past run's torch; null when unknown
 * @param {string} [plan.current] - The run being walked, never its own yardstick
 * @returns {{torches: number, runs: number, entered: Object<number, number>}|null} `entered`: by floor, the share of its
 *   rooms those runs went into (the middle one), only for floors at least `MIN_RUNS` of them counted. Null with fewer
 *   than `MIN_RUNS` runs that can say
 */
export function usualReserve(runs, { full, keep, keepOf, current = '' }) {
    const found = [];
    const shares = {};
    for (const run of measuredRuns(runs)) {
        if (found.length === MAX_RUNS) break;
        if (current && labyrinthRunStamp(run.key) === current) continue;
        const chance = run.itemHrids?.torch ? keepOf(run.itemHrids.torch) : null;
        if (!isKeepChance(chance)) continue;
        const entries = entriesAfterWholeFloors(run, full, chance);
        if (entries === null) continue;
        found.push(entries);
        for (const [floor, entry] of Object.entries(run.floors)) {
            const share = entry?.partial === false ? Number(entry.rooms?.entered) / roomsFullClear(Number(floor)) : NaN;
            if (share >= WHOLE_SHARE) (shares[floor] ??= []).push(Math.min(1, share));
        }
    }
    if (found.length < MIN_RUNS) return null;
    const counted = Object.entries(shares).filter(([, seen]) => seen.length >= MIN_RUNS);
    return {
        torches: middle(found) * (1 - keep),
        runs: found.length,
        entered: Object.fromEntries(counted.map(([floor, seen]) => [floor, middle(seen)])),
    };
}

/**
 * Judge the run as it stands.
 * @param {Object} now
 * @param {number} now.held - Torches held
 * @param {number} now.keep - Chance a torch is kept, 0 up to 1
 * @param {number} now.floor - The floor being walked
 * @param {number} now.rush - Floors only crossed (`automationFloors`)
 * @param {number} now.full - Floors cleared whole (`automationFloors`)
 * @param {{all: number, exit: number}} now.left - `entriesLeft`
 * @param {function(number): number} now.skipShareOf - Share of a floor's rooms the automation passes over
 * @param {number} now.reserve - `usualReserve().torches`
 * @param {Object<number, number>} [now.entered] - `usualReserve().entered`
 * @param {number} [now.shrouds] - Shrouds the game may use by itself, each taken to save an entry
 * @param {boolean} [now.shown] - Whether the warning is up already: it then stays until half the shortfall is gone, so a
 *   lucky room does not blink it
 * @returns {{phase: 'now'|'later', floor: number, full: number, stopFloor: number, stopAt: number, held: number,
 *   after: number, reserve: number}|null} Null when there is nothing to warn of. `now`: stop here. `later`: clear on
 *   until `stopAt` torches are left on `stopFloor`
 */
export function judgeTorches({
    held,
    keep,
    floor,
    rush,
    full,
    left,
    skipShareOf,
    reserve,
    entered = {},
    shrouds = 0,
    shown = false,
}) {
    if (!Number.isFinite(held) || !isKeepChance(keep) || !(reserve > 0) || !left) return null;
    if (!(floor >= 1) || floor <= rush || floor > full) return null;
    const cost = 1 - keep;
    const rooms = (f) => (f === floor ? left.all : roomsFullClear(f) * Math.min(1 - skipShareOf(f), entered[f] ?? 1));
    let entries = -shrouds;
    let unseen = false;
    for (let f = floor; f <= full; f++) {
        entries += rooms(f);
        if (f > floor && entered[f] === undefined) unseen = true;
    }
    entries = Math.max(0, entries);
    const after = Math.max(0, held - entries * cost);
    const short = reserve - after;
    const enough = Math.max(MIN_SHORT, SHORT_SHARE * reserve) * (unseen ? UNSEEN_FLOOR : 1) * (shown ? 0.5 : 1);
    if (short < enough) return null;
    if (!shown && held - entries * cost + LUCK_Z * Math.sqrt(entries * keep * cost) >= reserve) return null;

    // Clear whole for as long as the rest can still be crossed with the reserve in hand
    const exit = Math.max(0, left.exit - shrouds);
    let arrive = held;
    let spare = shrouds;
    let stopFloor = full;
    let need = reserve;
    for (let f = floor; f <= full; f++) {
        let crossing = -shrouds;
        for (let on = f + 1; on <= full; on++) crossing += roomsRush(on);
        need = reserve + Math.max(0, crossing) * cost;
        stopFloor = f;
        const cleared = Math.max(0, rooms(f) - spare);
        if (arrive - cleared * cost < need) break;
        arrive -= cleared * cost;
        spare = Math.max(0, spare - rooms(f));
    }
    // On the way to the exit those torches are spent either way; the count told is the one to stop at once it is reached
    const stopAt = Math.round(need);
    const phase = stopFloor === floor && held <= Math.round(need + exit * cost) ? 'now' : 'later';
    if (phase === 'now') {
        // What stopping saves must be worth it: with a handful of rooms or torches left the floor may as well be finished
        const crossed = exit * cost + need - reserve;
        if (Math.min(held, entries * cost) - crossed < enough) return null;
    }
    return { phase, floor, full, stopFloor, stopAt, held, after: Math.round(after), reserve: Math.round(reserve) };
}

/** "Floor 10", "Floors 9 and 10", "Floors 8 to 10" */
function floorsText(from, to) {
    if (from === to) return `Floor ${from}`;
    return `Floors ${from} ${to - from === 1 ? 'and' : 'to'} ${to}`;
}

/**
 * The warning in words. Stopping is done by the player with the game's own "Rush for exit up to floor", which outlives the
 * run: whatever says to raise it says what to put it back to, or the next run would rush every floor.
 * @param {Object} verdict - From `judgeTorches`
 * @param {{rush: number}} settings - The rush floor now set
 * @returns {{text: string, short: string, how: string}} The whole warning, one that fits a phone, and where to do it
 */
export function torchWords(verdict, { rush }) {
    const { phase, floor, full, stopFloor, stopAt, held, after, reserve } = verdict;
    const back = `back to ${rush > 0 ? rush : 'Disabled'}`;
    const set = `set "Rush for exit up to floor" to ${full}, and ${back} before the next run.`;
    const forecast =
        `⚠ Torches: ${held} left. Clearing ${floorsText(floor, full)} leaves ${after > 0 ? `about ${after}` : 'none'}; ` +
        `your last floors usually need ${reserve}.`;
    const how = "It is in the Labyrinth's Automation tab. Or go down yourself once the exit is reached.";
    if (phase === 'now') {
        return {
            text: `${forecast} Stop clearing and head for the exit: ${set}`,
            short: `⚠ Rush to ${full} now, ${back} next run`,
            how,
        };
    }
    return {
        text: `${forecast} On Floor ${stopFloor}, at about ${stopAt} torches, head for the exit: ${set}`,
        short: `⚠ Torches short: stop at ${stopAt} on Floor ${stopFloor}`,
        how,
    };
}
