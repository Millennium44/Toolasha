/**
 * Simulated-hours boxes.
 *
 * Every hours box in the sims answers the same way: whatever is in the box is the number of hours that will run, and
 * the box is rewritten to say so. A blank box, "abc" or a value below the minimum never quietly runs some other
 * number, and "1e3" reads as the 1000 it spells (parseInt read it as 1).
 */

/**
 * The whole hours a box's text stands for, held to its limits.
 * @param {*} raw - The box's value
 * @param {{fallback: number, min?: number, max?: number}} limits - fallback is used for a blank or unreadable box
 * @returns {number}
 */
export function resolveHours(raw, { fallback, min = 1, max = Infinity }) {
    const text = String(raw ?? '').trim();
    const parsed = text === '' ? NaN : Number(text);
    const base = Number.isFinite(parsed) ? Math.floor(parsed) : Math.floor(Number(fallback));
    const safe = Number.isFinite(base) ? base : min;
    return Math.min(max, Math.max(min, safe));
}

/**
 * Read an hours box and rewrite it to the value that will run.
 * @param {HTMLInputElement|null|undefined} input
 * @param {{fallback: number, min?: number, max?: number}} limits
 * @returns {number}
 */
export function readHoursBox(input, limits) {
    const hours = resolveHours(input?.value, limits);
    if (input && input.value !== String(hours)) input.value = String(hours);
    return hours;
}

/** The same reading for any whole-number box with limits (the Lab Single Sim room level uses it) */
export const readWholeNumberBox = readHoursBox;
