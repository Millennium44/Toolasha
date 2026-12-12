/**
 * Reading a saved hrid list when an unreadable one must not be taken for an empty one, and saving one that
 * another tab may have changed.
 */

import storage from '../../core/storage.js';

/**
 * The list stored under a key, for a caller about to write over it.
 * @param {string} key - Settings key
 * @returns {Promise<Array<string>|null>} The list, empty when none was ever saved, or null when the database could
 *   not answer and the caller must not write
 */
export async function readStoredList(key) {
    const read = await storage.tryGet(key, 'settings');
    if (!read) return null;
    return read.found ? storage.parseJSON(read.value, key, []) : [];
}

/**
 * Changes taken from a list whose write has not landed, by the baseline they were taken against: hrid → whether the
 * list should hold it. A save made while an earlier one is still in flight carries that one's changes too, since
 * the earlier write may yet fail.
 * @type {WeakMap<Set<string>, Map<string, {wanted: boolean}>>}
 */
const pendingByBaseline = new WeakMap();

/**
 * This tab's additions and removals, as a write that folds them into whatever the list holds by then. Writing the
 * whole copy instead would undo what a second tab changed since this one read it. The caller makes the write
 * itself, so the key it owns stays readable there.
 * @param {Set<string>} list - The list as this tab now holds it
 * @param {Set<string>} baseline - The list as this tab last read or saved it; brought up to date in place
 * @returns {{whole: Array<string>, fold: (stored: *) => Array<string>, settle: (landed: *) => void}} The value and
 *   fold to write, and what to call with the write's answer: one that did not land leaves its changes to go out
 *   with the next save
 */
export function takeListChanges(list, baseline) {
    const whole = [...list];
    const pending = pendingByBaseline.get(baseline) || new Map();
    pendingByBaseline.set(baseline, pending);
    for (const hrid of whole) if (!baseline.has(hrid)) pending.set(hrid, { wanted: true });
    for (const hrid of baseline) if (!list.has(hrid)) pending.set(hrid, { wanted: false });
    baseline.clear();
    for (const hrid of whole) baseline.add(hrid);
    const landing = new Map(pending);

    const fold = (stored) => {
        let held = stored;
        if (typeof held === 'string') {
            try {
                held = JSON.parse(held);
            } catch {
                held = null;
            }
        }
        // Nothing readable to fold into: this tab's whole list goes out, never its last change alone
        if (!Array.isArray(held)) return whole;
        const next = new Set(held);
        for (const [hrid, change] of landing) {
            if (change.wanted) next.add(hrid);
            else next.delete(hrid);
        }
        return [...next];
    };
    const settle = (landed) => {
        if (landed === false) return;
        for (const [hrid, change] of landing) if (pending.get(hrid) === change) pending.delete(hrid);
    };
    return { whole, fold, settle };
}
