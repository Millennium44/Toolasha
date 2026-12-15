/**
 * Labyrinth run ledger - the pure arithmetic.
 *
 * Grid sizes, torch plans, preserve chances, observed burn and the sparkline,
 * split out of `labyrinth-run-ledger.js` so importers in other bundles can use
 * them directly. The ledger module constructs a stateful singleton that one
 * library owns; a bundle that loads after it reaches that INSTANCE through the
 * shared global, which has none of these functions. Nothing here holds state.
 */

import dataManager from '../../core/data-manager.js';
import { labyrinthRunStamp } from '../../utils/labyrinth-session.js';

/**
 * Whether a ledger record measured its run: watched from the door (its start
 * is the run's real start) and seen to end (its leftovers are the run's real
 * leftovers). A run joined part-way has a start of "wherever we came in"; one
 * closed by inference has leftovers of "wherever we last looked" — which, for a
 * run seen only at the door, is everything it carried in.
 * @param {Object} run - Ledger record
 * @returns {boolean}
 */
export function isMeasuredRun(run) {
    return run?.startTrusted === true && run?.endedByInference !== true;
}

/**
 * The ledger with each run once, in the order given.
 *
 * The ring is merged by the key text a run was first seen with, but the server
 * spells one run's `startedAt` at two precisions (the opening message at
 * nanoseconds, every later one at milliseconds). Before the append guard
 * compared stamps, a reload followed by the server's post-run re-send banked a
 * finished run a second time under the other spelling, on the restocked pile:
 * a twin "ending" with the whole carry left over. Those stored twins are not
 * rewritten; they are read past here. The earliest ending of a run stands — the
 * later one is the re-send, except that an ending closed by inference never outranks a measured one. Keys that are not timestamps are left alone.
 *
 * @param {Array<Object>} runs - Ledger records, newest first
 * @returns {Array<Object>}
 */
export function distinctRuns(runs) {
    const list = Array.isArray(runs) ? runs : [];
    const firstEnding = new Map();
    const stampOf = (run) => {
        const stamp = labyrinthRunStamp(run?.key);
        return stamp && /^\d+$/.test(stamp) ? stamp : null;
    };
    for (const run of list) {
        const stamp = stampOf(run);
        if (!stamp) continue;
        const kept = firstEnding.get(stamp);
        // A measured ending beats a phantom the old truncation filed (endedByInference, nothing spent) whatever
        // the order; between two of a kind the earliest stands
        const better =
            !kept ||
            (!!kept.endedByInference && !run?.endedByInference) ||
            (!!kept.endedByInference === !!run?.endedByInference &&
                (Number(run?.endedAt) || 0) < (Number(kept?.endedAt) || 0));
        if (better) firstEnding.set(stamp, run);
    }
    return list.filter((run) => {
        const stamp = stampOf(run);
        return !stamp || firstEnding.get(stamp) === run;
    });
}

/**
 * The runs whose figures are measurements: each run once, watched from the
 * door to the end, newest first. Every per-run reading (leftovers, burn,
 * torches per floor) reads this population, so a line never shows a run the
 * line beside it left out.
 * @param {Array<Object>} runs - Ledger records, newest first
 * @returns {Array<Object>}
 */
export function measuredRuns(runs) {
    return distinctRuns(runs).filter(isMeasuredRun);
}

/**
 * The grid width of a floor — 4×4 on floor 1, one wider per floor, 8×8 from
 * floor 5 on (the game guide's own table).
 * @param {number} floor - 1-based floor number
 * @returns {number}
 */
export function gridSize(floor) {
    const f = Math.max(1, Math.floor(Number(floor) || 1));
    return Math.min(3 + f, 8);
}

/**
 * Rooms a full clear of a floor enters — the whole grid but the entrance, which the game hands over
 * already cleared and which costs no torch (measured 2026-12-13: a 4x4 floor 1 starts with [0][0] cleared,
 * and the first room entered spends the first torch).
 */
export function roomsFullClear(floor) {
    const g = gridSize(floor);
    return g * g - 1;
}

/** Rooms a rush across a floor enters — the shortest corner-to-corner path, less the cleared entrance. */
export function roomsRush(floor) {
    const g = gridSize(floor);
    return 2 * g - 2;
}

/**
 * Rooms a run enters: floors at or under the rush floor are crossed by the
 * shortest path, floors above it are fully cleared.
 *
 * ("Rush for exit up to floor N" — the game's own setting — rushes the early
 * floors and clears the rest, which is the shape this sums.)
 *
 * @param {number} rushFloor - Floors 1..rushFloor are rushed; 0 rushes none
 * @param {number} deepestFloor - The last floor the run reaches
 * @returns {number} Rooms entered
 */
export function roomsForPlan(rushFloor, deepestFloor) {
    const deepest = Math.max(1, Math.floor(Number(deepestFloor) || 1));
    const rush = Math.max(0, Math.floor(Number(rushFloor) || 0));
    let rooms = 0;
    for (let floor = 1; floor <= deepest; floor++) {
        rooms += floor <= rush ? roomsRush(floor) : roomsFullClear(floor);
    }
    return rooms;
}

/**
 * The chance a torch is handed back on use, read off the item's own text.
 *
 * The game states it in the description — "20% chance to preserve" on an
 * expert torch — and nowhere else this codebase has found in the data, so the
 * description is parsed. A torch with no such sentence preserves nothing.
 *
 * @param {string} itemHrid - The torch
 * @param {Object} [itemDetailMap] - Game data; read from the client by default
 * @returns {number} 0..1
 */
export function preserveChance(itemHrid, itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap) {
    const text = String(itemDetailMap?.[itemHrid]?.description || '');
    const match = text.match(/(\d+(?:\.\d+)?)\s*%\s*chance\s+to\s+preserve/i);
    if (!match) return 0;
    const pct = Number(match[1]);
    return Number.isFinite(pct) ? Math.min(1, Math.max(0, pct / 100)) : 0;
}

/**
 * Torches a run costs: one per room entered, less the share the torch tier
 * hands back.
 *
 * @param {number} rushFloor - Floors 1..rushFloor are rushed; 0 rushes none
 * @param {number} deepestFloor - The last floor the run reaches
 * @param {number} [preserve=0] - Chance a use is preserved, 0..1
 * @returns {number} Expected torches spent, whole
 */
export function torchesForPlan(rushFloor, deepestFloor, preserve = 0) {
    const keep = Number.isFinite(preserve) ? Math.min(1, Math.max(0, preserve)) : 0;
    return Math.ceil(roomsForPlan(rushFloor, deepestFloor) * (1 - keep));
}

/**
 * The advisor's table: what a run to `deepestFloor` costs in torches at each
 * candidate rush floor, beside the capacity, so "can I rush less?" is a read
 * rather than a calculation.
 *
 * @param {number} deepestFloor - The floor runs actually reach
 * @param {number} torchCap - What a run can carry
 * @param {number} [preserve=0] - The torch tier's preserve chance, 0..1
 * @returns {Array<{rushFloor: number, torches: number, fits: boolean}>}
 */
export function rushFloorTable(deepestFloor, torchCap, preserve = 0) {
    const deepest = Math.max(1, Math.floor(Number(deepestFloor) || 1));
    const cap = Math.max(0, Math.floor(Number(torchCap) || 0));
    const rows = [];
    for (let rush = 0; rush <= deepest; rush++) {
        const torches = torchesForPlan(rush, deepest, preserve);
        rows.push({ rushFloor: rush, torches, fits: cap > 0 ? torches <= cap : false });
    }
    return rows;
}

/**
 * What recorded runs actually spent of one supply, for every run that knows
 * it. Newest first, as the ledger is.
 *
 * This is the figure the grid math only estimates — it has the real rush
 * floor, the rooms actually entered, and the preserves actually rolled in it.
 *
 * Prefers the run's `spent` figure — the sum of sighting-to-sighting
 * *decreases*, accumulated as the run was watched (see `foldSighting`) —
 * over `start - left`. The labyrinth shop sells more of all three supplies
 * for points earned mid-run, so `left` does not fall monotonically: a run
 * that buys back up partway through has `start - left` net against the
 * purchase, reading as spending less than it did, sometimes negative. `spent`
 * only counts falls, so a mid-run top-up cannot erase the drops that came
 * before it. Older records carry no `spent` field and fall back to
 * `start - left`, which is exactly `spent` would have been for a run that
 * never bought back in.
 *
 * @param {Array<Object>} runs - Ledger records
 * @param {string} kind - 'torch' | 'shroud' | 'beacon'
 * @returns {number[]}
 */
export function observedUse(runs, kind) {
    const out = [];
    for (const run of distinctRuns(runs)) {
        // A run first seen mid-way (a reload, a tab opened late) has its
        // "start" set to wherever it was seen, so its spend is a floor, not a
        // measurement — averaging those in is how 350-torch runs read as 106.
        // Only runs watched from the door count. Records from before the flag
        // existed cannot say which they were, so they do not count either. A
        // run closed by inference is excluded for the mirror-image reason: its
        // end was never seen, so its spend is a floor at the other end.
        if (run?.startTrusted !== true) continue;
        // A run closed by inference was never watched to its end, so its spend
        // is a lower bound in the same way an untrusted start is
        if (run?.endedByInference === true) continue;
        const spent = Number(run?.spent?.[kind]);
        if (Number.isFinite(spent)) {
            out.push(Math.max(0, spent));
            continue;
        }
        const start = Number(run?.start?.[kind]);
        const left = Number(run?.left?.[kind]);
        if (!Number.isFinite(start) || !Number.isFinite(left)) continue;
        out.push(Math.max(0, start - left));
    }
    return out;
}

/**
 * What the trusted runs burned of one supply, as one summary.
 *
 * `observedUse` already answers "what did each run spend"; this is the reading
 * a supply row wants beside it — how many runs are actually behind the average,
 * and the spread they cover. The average is what the panel plans at, and an
 * average over two runs and an average over twenty deserve to be told apart.
 *
 * Untrusted runs are excluded by `observedUse` itself, so a run joined mid-way
 * cannot drag the average down (a 350-torch run first seen on floor 3 reads as
 * 106, which is the mistake this whole flag exists to prevent).
 *
 * @param {Array<Object>} runs - Ledger records
 * @param {string} kind - 'torch' | 'shroud' | 'beacon'
 * @returns {{runs: number, total: number, average: number, min: number, max: number}|null}
 *   Null when no trusted run has anything to say about this supply
 */
export function burnSummary(runs, kind) {
    const used = observedUse(runs, kind);
    if (!used.length) return null;
    const total = used.reduce((sum, n) => sum + n, 0);
    return {
        runs: used.length,
        total,
        average: total / used.length,
        min: Math.min(...used),
        max: Math.max(...used),
    };
}

/**
 * Torches per floor, run by run — the trend that survives a change of plan.
 *
 * Raw torch spend is not comparable between runs: a run that stopped on floor 3
 * and a run that reached floor 7 spent wildly different amounts for exactly the
 * same play. Dividing by the deepest floor reached takes the run's length out
 * of the figure and leaves the thing worth watching — whether a floor is
 * getting cheaper or dearer to cross.
 *
 * Only runs watched from the door *and* seen to end count, for the reason
 * `observedUse` gives: a run first seen mid-way has a start of "wherever we
 * came in", and a run closed by inference has an end of "wherever we last
 * looked", so both its spend and its per-floor rate are floors rather than
 * measurements.
 *
 * @param {Array<Object>} runs - Ledger records, newest first as the ledger keeps them
 * @returns {Array<{perFloor: number, torches: number, floor: number, endedAt: number}>}
 *   Newest first, the ledger's own order
 */
export function torchesPerFloor(runs) {
    const out = [];
    for (const run of distinctRuns(runs)) {
        if (run?.startTrusted !== true) continue;
        if (run?.endedByInference === true) continue;
        const floor = Math.floor(Number(run?.floor) || 0);
        if (floor < 1) continue;
        const spent = Number(run?.spent?.torch);
        const start = Number(run?.start?.torch);
        const left = Number(run?.left?.torch);
        let torches = null;
        if (Number.isFinite(spent)) torches = Math.max(0, spent);
        else if (Number.isFinite(start) && Number.isFinite(left)) torches = Math.max(0, start - left);
        if (torches === null) continue;
        out.push({ perFloor: torches / floor, torches, floor, endedAt: Number(run?.endedAt) || 0 });
    }
    return out;
}

/** The eight heights a text sparkline can draw, lowest first */
const SPARK_BARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

/**
 * A series as one string of block characters.
 *
 * Text rather than an SVG or a canvas because of where it goes: one line in the
 * Consumables panel's supply block, beside numbers, at the panel's own font
 * size. A chart there would be a chart nobody asked for, and a charts library
 * for eight glyphs would be a dependency nobody asked for either.
 *
 * A flat series is drawn flat — every bar mid-height — rather than having its
 * noise magnified to full scale, which is the standard sparkline trap: a run
 * of 40, 40, 41 must not read as a doubling.
 *
 * @param {number[]} values - The series, in the order it should be drawn
 * @returns {string} One glyph per value; empty when there is nothing to draw
 */
export function sparkText(values) {
    const series = (values || []).map(Number).filter((n) => Number.isFinite(n));
    if (!series.length) return '';
    const low = Math.min(...series);
    const high = Math.max(...series);
    const span = high - low;
    // A flat line sits in the middle: it has a level but no shape
    if (span <= 0) return SPARK_BARS[3].repeat(series.length);
    return series
        .map(
            (value) =>
                SPARK_BARS[Math.min(SPARK_BARS.length - 1, Math.floor(((value - low) / span) * SPARK_BARS.length))]
        )
        .join('');
}

/**
 * Every floor the ledger watched from its first sighting to the descent, one entry per floor per run. A partial
 * floor (joined mid-floor, a gap in the messages, the floor a run ended on) is left out entirely: its figures are
 * floors, not measurements, and an average over them would read low. A record from before floors were kept has
 * none to give. Each run is read once (`distinctRuns`); the run's own trust does not matter, a floor's fullness is
 * its own.
 * @param {Array<Object>} runs - Ledger records
 * @returns {Array<{floor: number, shrouds: number, beacons: number}>}
 */
export function fullFloors(runs) {
    const out = [];
    for (const run of distinctRuns(runs)) {
        const floors = run?.floors;
        if (!floors || typeof floors !== 'object') continue;
        for (const [key, entry] of Object.entries(floors)) {
            const floor = Math.floor(Number(key));
            if (!(floor >= 1) || !entry || typeof entry !== 'object' || entry.partial !== false) continue;
            const shrouds = Number(entry.shrouds);
            const beacons = Number(entry.beacons);
            if (!Number.isFinite(shrouds) || shrouds < 0 || !Number.isFinite(beacons) || beacons < 0) continue;
            out.push({ floor, shrouds, beacons, gaveUp: entry.gaveUp === true });
        }
    }
    return out;
}

/** Floors a figure needs before it is quoted as an average or acted on */
export const MIN_FLOORS_FOR_DECISION = 3;

/**
 * What the full floors say about one floor number (or, with no number, about each floor).
 * `shroudAverage` reads every full floor; `freeAverage` only the ones where no beacon was placed. A floor cleared
 * with beacons lets the route avoid rooms it would otherwise shroud, so `shroudAverage` over lit floors is a lower
 * bound of what the floor needs without them: callers that act on it say how many floors were lit.
 * @param {Array<Object>} runs - Ledger records
 * @param {number} floor - Floor number
 * @param {number|null} [max] - The skip limit N, when the figure is for the skip rule
 * @returns {{floors: number, shroudAverage: number, beaconAverage: number, lit: number, free: number,
 *   freeAverage: number|null}|null} Null when no full floor is recorded at this number: "no data" is not zero
 */
export function floorSummary(runs, floor, max = null) {
    // A floor where the first beacon came after a shroud is one where walking was tried and given up: with a
    // limit in hand it counts as at least one more than the limit, and it stays in the beacon-free sample
    const need = (row) => (row.gaveUp && Number.isFinite(max) ? Math.max(row.shrouds, max + 1) : row.shrouds);
    const rows = fullFloors(runs).filter((row) => row.floor === floor);
    if (!rows.length) return null;
    const mean = (list, pick) => list.reduce((sum, row) => sum + pick(row), 0) / list.length;
    const free = rows.filter((row) => row.beacons === 0 || (row.gaveUp && Number.isFinite(max)));
    return {
        floors: rows.length,
        shroudAverage: mean(rows, need),
        beaconAverage: mean(rows, (row) => row.beacons),
        lit: rows.length - free.length,
        free: free.length,
        freeAverage: free.length ? mean(free, need) : null,
    };
}

/** The floor numbers that have at least one full floor, ascending */
export function recordedFloorNumbers(runs) {
    return [...new Set(fullFloors(runs).map((row) => row.floor))].sort((a, b) => a - b);
}

/**
 * The figure the skip-beacons rule judges a floor by: beacon-free floors once there are enough of them (they are
 * what skipping beacons would look like), otherwise every full floor, flagged when some were lit.
 * @param {Object|null} summary - From `floorSummary`
 * @returns {{average: number, floors: number, lit: number, basis: 'beacon-free'|'all'}|null} Null under
 *   MIN_FLOORS_FOR_DECISION floors
 */
export function decisionSample(summary) {
    if (!summary) return null;
    if (summary.free >= MIN_FLOORS_FOR_DECISION) {
        return { average: summary.freeAverage, floors: summary.free, lit: 0, basis: 'beacon-free' };
    }
    if (summary.floors >= MIN_FLOORS_FOR_DECISION) {
        return { average: summary.shroudAverage, floors: summary.floors, lit: summary.lit, basis: 'all' };
    }
    return null;
}
