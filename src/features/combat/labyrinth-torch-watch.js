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
 * - rooms the automation will skip are not counted as torches to be spent;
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
 * Entries still to be paid for on the floor on screen.
 * @param {Array<Array<Object|null>>|null|undefined} roomData - The grid as the game sends it
 * @param {function(Object): boolean} isSkipped - Whether the automation passes a fight or skilling room over
 * @param {number} skipShare - Share of the rooms not revealed yet that it will pass over, 0..1
 * @returns {{all: number, exit: number}|null} Every room left, and only those on the shortest way to the exit; null
 *   when there is no whole grid to read
 */
export function entriesLeft(roomData, isSkipped, skipShare) {
    if (!Array.isArray(roomData) || !roomData.length || !Array.isArray(roomData[0])) return null;
    const cols = roomData[0].length;
    if (!cols || roomData.some((row) => !Array.isArray(row) || row.length !== cols)) return null;
    const cells = roomData.flat();
    const last = cells.length - 1;
    const share = Math.min(1, Math.max(0, skipShare || 0));
    let all = 0;
    cells.forEach((cell, i) => {
        if (cell?.isCleared === true || Number(cell?.entryCount) > 0) return;
        if (!cell) all += i === last ? 1 : 1 - share;
        else if (!SKIPPABLE.has(cell.roomType) || !isSkipped(cell)) all += 1;
    });
    // Fewest uncleared rooms between any cleared room and the exit, itself included
    const steps = cells.map((cell) => (cell?.isCleared === true ? 0 : Infinity));
    let wave = steps.flatMap((n, i) => (n === 0 ? [i] : []));
    while (wave.length) {
        const next = [];
        for (const i of wave) {
            const x = i % cols;
            for (const to of [i - cols, i + cols, x > 0 ? i - 1 : -1, x < cols - 1 ? i + 1 : -1]) {
                if (to < 0 || to > last || steps[to] <= steps[i] + 1) continue;
                steps[to] = steps[i] + 1;
                next.push(to);
            }
        }
        wave = next;
    }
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

/**
 * The torches the character's runs usually go on to use after their whole floors.
 * @param {Array<Object>} runs - Ledger records, newest first
 * @param {Object} plan
 * @param {number} plan.full - The last floor cleared whole
 * @param {number} plan.keep - The torch now carried's chance to be kept
 * @param {function(string): (number|null)} plan.keepOf - The same for a past run's torch; null when unknown
 * @param {string} [plan.current] - The run being walked, never its own yardstick
 * @returns {{torches: number, runs: number}|null} Null with fewer than `MIN_RUNS` runs that can say
 */
export function usualReserve(runs, { full, keep, keepOf, current = '' }) {
    const found = [];
    for (const run of measuredRuns(runs)) {
        if (found.length === MAX_RUNS) break;
        if (current && labyrinthRunStamp(run.key) === current) continue;
        const chance = run.itemHrids?.torch ? keepOf(run.itemHrids.torch) : null;
        if (!isKeepChance(chance)) continue;
        const entries = entriesAfterWholeFloors(run, full, chance);
        if (entries !== null) found.push(entries);
    }
    if (found.length < MIN_RUNS) return null;
    found.sort((a, b) => a - b);
    const mid = found.length >> 1;
    const median = found.length % 2 ? found[mid] : (found[mid - 1] + found[mid]) / 2;
    return { torches: median * (1 - keep), runs: found.length };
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
 * @param {boolean} [now.shown] - Whether the warning is up already: it then stays until half the shortfall is gone, so a
 *   lucky room does not blink it
 * @returns {{phase: 'now'|'later', floor: number, full: number, stopFloor: number, stopAt: number, held: number,
 *   after: number, reserve: number}|null} Null when there is nothing to warn of. `now`: stop here. `later`: clear on
 *   until `stopAt` torches are left on `stopFloor`
 */
export function judgeTorches({ held, keep, floor, rush, full, left, skipShareOf, reserve, shown = false }) {
    if (!Number.isFinite(held) || !isKeepChance(keep) || !(reserve > 0) || !left) return null;
    if (!(floor >= 1) || floor <= rush || floor > full) return null;
    const cost = 1 - keep;
    const rooms = (f) => (f === floor ? left.all : roomsFullClear(f) * (1 - skipShareOf(f)));
    let entries = 0;
    for (let f = floor; f <= full; f++) entries += rooms(f);
    const after = Math.max(0, held - entries * cost);
    const short = reserve - after;
    const enough = Math.max(MIN_SHORT, SHORT_SHARE * reserve) * (shown ? 0.5 : 1);
    if (short < enough) return null;
    if (!shown && held - entries * cost + LUCK_Z * Math.sqrt(entries * keep * cost) >= reserve) return null;

    // Clear whole for as long as the rest can still be crossed with the reserve in hand
    let arrive = held;
    let stopFloor = full;
    let need = reserve;
    for (let f = floor; f <= full; f++) {
        need = reserve;
        for (let on = f + 1; on <= full; on++) need += roomsRush(on) * cost;
        stopFloor = f;
        if (arrive - rooms(f) * cost < need) break;
        arrive -= rooms(f) * cost;
    }
    // On the way to the exit those torches are spent either way; the count told is the one to stop at once it is reached
    const stopAt = Math.round(need);
    const phase = stopFloor === floor && held <= Math.round(need + left.exit * cost) ? 'now' : 'later';
    if (phase === 'now') {
        // What stopping saves must be worth it: with a handful of rooms or torches left the floor may as well be finished
        const crossed = left.exit * cost + need - reserve;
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
 * The warning in words.
 * @param {Object} verdict - From `judgeTorches`
 * @param {{rush: number}} settings - The rush floor now set, for the hint on how to stop
 * @returns {{text: string, short: string, how: string}} The whole line, one that fits a phone, and how to do it
 */
export function torchWords(verdict, { rush }) {
    const { phase, floor, full, stopFloor, stopAt, held, after, reserve } = verdict;
    const all = floorsText(floor, full);
    const forecast =
        `⚠ Torches: ${held} left. Clearing all of ${all} leaves ${after > 0 ? `about ${after}` : 'none'}; ` +
        `your last floors usually need ${reserve}.`;
    const setBack = rush > 0 ? `it is ${rush} now` : 'it is Disabled now';
    const how =
        `In the Labyrinth's Automation tab, set "Rush for exit up to floor" to ${full} (${setBack}; set it back before ` +
        'the next run), or go down yourself once the exit is reached.';
    if (phase === 'now') {
        return {
            text: `${forecast} Stop clearing everything and head for the exit.`,
            short: `⚠ Stop clearing: ${held} torches left`,
            how,
        };
    }
    const where = stopFloor === floor ? 'this floor' : `Floor ${stopFloor}`;
    return {
        text: `${forecast} On ${where}, stop at about ${stopAt} torches and head for the exit.`,
        short: `⚠ Stop at ${stopAt} torches on Floor ${stopFloor}`,
        how: `When it is time: ${how.charAt(0).toLowerCase()}${how.slice(1)}`,
    };
}
