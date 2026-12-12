/**
 * Reading a saved hrid list when an unreadable one must not be taken for an empty one, and saving one that
 * another tab may have changed.
 */

import storage from '../../core/storage.js';
import { createOwedScopes, foldWantedList } from '../../utils/owed-edits.js';

/**
 * Changes taken from a list whose write has not landed, by storage key: hrid → whether the list should hold it. A
 * save made while an earlier one is still in flight carries that one's changes too, since the earlier write may yet
 * fail. Kept past a reload of the list (a character switch, the feature turned off and on), so a change whose write
 * was refused is still owed when the list is read again.
 */
const owedByKey = createOwedScopes();

/** Test-only: forget every owed change */
export function _resetOwedLists() {
    owedByKey.clear();
}

/**
 * A list just read from storage, with this tab's own changes that have not landed there put back in. The caller uses
 * the result for its baseline too: the changes are already owed, and reading them as new ones would write them again
 * over what another tab chose after they landed.
 * @param {string} key - Settings key the list was read from
 * @param {Array<string>} stored - The list as read
 * @returns {Array<string>} The list as this tab should hold it
 */
export function withOwedChanges(key, stored) {
    return foldWantedList(stored, new Map(owedByKey.for(key).entries()));
}

/**
 * The list stored under a key, for a caller about to join it into its own and write over it. Rows this tab removed
 * in a write that has not landed are left out, so joining cannot bring them back.
 * @param {string} key - Settings key
 * @returns {Promise<Array<string>|null>} The list, empty when none was ever saved, or null when the database could
 *   not answer and the caller must not write
 */
export async function readStoredList(key) {
    const read = await storage.tryGet(key, 'settings');
    if (!read) return null;
    const stored = read.found ? storage.parseJSON(read.value, key, []) : [];
    const owed = owedByKey.for(key);
    return stored.filter((hrid) => owed.get(hrid) !== false);
}

/**
 * This tab's additions and removals, as a write that folds them into whatever the list holds by then. Writing the
 * whole copy instead would undo what a second tab changed since this one read it. The caller makes the write
 * itself, so the key it owns stays readable there.
 * @param {string} key - Settings key the caller writes, whose owed changes go out with this write
 * @param {Set<string>} list - The list as this tab now holds it
 * @param {Set<string>} baseline - The list as this tab last read or saved it; brought up to date in place
 * @returns {{whole: Array<string>, fold: (stored: *) => Array<string>, onLanded: () => void}} The value to
 *   write and the two options to hand `storage.set` with it: changes whose write never commits go out with the
 *   next save
 */
export function takeListChanges(key, list, baseline) {
    const whole = [...list];
    const owed = owedByKey.for(key);
    for (const hrid of whole) if (!baseline.has(hrid)) owed.note(hrid, true);
    for (const hrid of baseline) if (!list.has(hrid)) owed.note(hrid, false);
    baseline.clear();
    for (const hrid of whole) baseline.add(hrid);
    const save = owed.take({ shape: 'array', whole, apply: foldWantedList });
    return { whole, fold: save.fold, onLanded: save.onLanded };
}
