/**
 * Reading a saved hrid list when an unreadable one must not be taken for an empty one, and saving one that
 * another tab may have changed.
 */

import storage from '../../core/storage.js';
import { createOwedEdits, foldWantedList } from '../../utils/owed-edits.js';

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
 * @type {WeakMap<Set<string>, ReturnType<typeof createOwedEdits>>}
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
    if (!pendingByBaseline.has(baseline)) pendingByBaseline.set(baseline, createOwedEdits());
    const owed = pendingByBaseline.get(baseline);
    for (const hrid of whole) if (!baseline.has(hrid)) owed.note(hrid, true);
    for (const hrid of baseline) if (!list.has(hrid)) owed.note(hrid, false);
    baseline.clear();
    for (const hrid of whole) baseline.add(hrid);
    const save = owed.take({ shape: 'array', whole, apply: foldWantedList });
    return { whole, fold: save.fold, settle: save.settle };
}
