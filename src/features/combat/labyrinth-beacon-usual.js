/**
 * How many beacons the player normally places on one floor number, read off the run ledger. Pure.
 *
 * Which floors count: ones watched whole (`partial === false`), and the floor a run ended on when beacons were
 * placed there (the ledger always marks that one partial, so its figure can be low if it was joined part-way).
 * Left out: floors with no beacon placed (a skipped floor, or none held, says nothing about the count) and a run
 * closed unseen on its ending floor. A floor after which none were left may have been cut short by the stock, so
 * those are read only when the other floors are too few (usually the deepest floor of a player who spends all).
 */

import { distinctRuns } from './labyrinth-run-ledger-math.js';

/** Floors a usual needs before it is offered */
export const USUAL_MIN_FLOORS = 3;
/** The newest floors read, so a habit that changed takes over */
export const USUAL_RECENT_FLOORS = 5;

const count = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);

/**
 * Whether the player held no beacon after this floor: what the run ended with, plus what later floors spent.
 * Shop purchases only raise the figure, so they cannot make a floor read as run out.
 */
function ranOut(run, floor) {
    const left = run.left?.beacon;
    if (!Number.isFinite(left)) return false;
    let after = left;
    for (const [key, entry] of Object.entries(run.floors)) {
        if (Number(key) > floor) after += count(entry?.spent?.beacon);
    }
    return after <= 0;
}

/**
 * @param {Array<Object>} runs - Ledger records, newest first
 * @param {number} floor - Floor number (used exactly: a deeper floor says nothing about this one)
 * @returns {{value: number, runs: number}|null} The median, halves rounded up; null under USUAL_MIN_FLOORS
 */
export function usualBeacons(runs, floor) {
    let placed = [];
    const short = [];
    const newest = [...distinctRuns(runs)].sort((a, b) => (Number(b?.endedAt) || 0) - (Number(a?.endedAt) || 0));
    for (const [age, run] of newest.entries()) {
        const entry = run?.floors?.[floor];
        if (!entry || !(Number(entry.beacons) > 0)) continue;
        const endedHere = Number(run.floor) === floor && !run.endedByInference;
        if (entry.partial !== false && !endedHere) continue;
        (ranOut(run, floor) ? short : placed).push({ age, beacons: Math.floor(Number(entry.beacons)) });
    }
    if (placed.length < USUAL_MIN_FLOORS) placed = [...placed, ...short].sort((a, b) => a.age - b.age);
    placed = placed.slice(0, USUAL_RECENT_FLOORS).map((row) => row.beacons);
    if (placed.length < USUAL_MIN_FLOORS) return null;
    placed.sort((a, b) => a - b);
    const mid = placed.length >> 1;
    const median = placed.length % 2 ? placed[mid] : Math.ceil((placed[mid - 1] + placed[mid]) / 2);
    return { value: median, runs: placed.length };
}
