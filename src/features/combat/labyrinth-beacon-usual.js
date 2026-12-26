/**
 * How many beacons the player normally places on one floor number, read off the run ledger. Pure.
 *
 * Which floors count: ones watched whole (`partial === false`), the floor a run ended on when beacons were placed
 * there, and the floor a run was first watched on when the run still held its full beacon stock then (the ledger
 * marks both partial). A beacon preserved before watching began leaves the stock full, so that figure can be low.
 * Left out: floors with no beacon placed (a skipped floor, or none held, says nothing about the count) and a run
 * closed unseen on its ending floor. A floor after which none were left may have been cut short by the stock, so
 * those are read only when the other floors are too few (usually the deepest floor of a player who spends all).
 */

import { distinctRuns } from './labyrinth-run-ledger-math.js';

/** Floors a usual needs before it is offered */
export const USUAL_MIN_FLOORS = 3;
/** The newest floors read, so a habit that changed takes over */
export const USUAL_RECENT_FLOORS = 5;
/** Runs on each side of one that say what a full beacon stock was around that time */
const STOCK_WINDOW = 5;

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
 * Whether the run had placed nothing when first seen, as far as its stock says. Full is the largest stock of the
 * nearby runs watched from the door; with none of those, the largest nearby stock, and only when a second run
 * reaches it. The amount brought can change over time, so older and newer runs are not compared.
 */
function heldFullStock(newest, age) {
    const run = newest[age];
    if (run.startTrusted) return true;
    const stock = run.start?.beacon;
    if (!Number.isFinite(stock)) return false;
    const others = newest
        .slice(Math.max(0, age - STOCK_WINDOW), age + STOCK_WINDOW + 1)
        .filter((other) => other !== run && Number.isFinite(other.start?.beacon));
    const trusted = others.filter((other) => other.startTrusted);
    if (trusted.length) return stock >= Math.max(...trusted.map((other) => other.start.beacon));
    const stocks = others.map((other) => other.start.beacon);
    return stocks.includes(stock) && stock >= Math.max(...stocks);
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
        if (entry.partial !== false) {
            // Floors only go down, so the lowest number is the one the run was first watched on
            if (floor === Math.min(...Object.keys(run.floors).map(Number))) {
                const unseenEnd = run.endedByInference && Number(run.floor) === floor;
                if (unseenEnd || !heldFullStock(newest, age)) continue;
            } else if (!endedHere) continue;
        }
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
