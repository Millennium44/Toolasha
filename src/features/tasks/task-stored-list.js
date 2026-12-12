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
 * Save this tab's additions and removals, folded into whatever the list holds by then inside the write's own
 * transaction. Writing the whole copy instead would undo what a second tab changed since this one read it.
 * @param {string} key - Settings key
 * @param {Set<string>} list - The list as this tab now holds it
 * @param {Set<string>} baseline - The list as this tab last read or saved it; brought up to date in place, and put
 *   back where the write does not land so the changes go out with the next save
 * @returns {Promise<void>}
 */
export async function saveListChanges(key, list, baseline) {
    const whole = [...list];
    const added = whole.filter((hrid) => !baseline.has(hrid));
    const removed = new Set([...baseline].filter((hrid) => !list.has(hrid)));
    for (const hrid of added) baseline.add(hrid);
    for (const hrid of removed) baseline.delete(hrid);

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
        return [...new Set([...held, ...added])].filter((hrid) => !removed.has(hrid));
    };
    const landed = await storage.setJSON(key, whole, 'settings', true, { fold });
    if (landed === false) {
        for (const hrid of added) baseline.delete(hrid);
        for (const hrid of removed) baseline.add(hrid);
    }
}
