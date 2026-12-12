/**
 * Reading a saved hrid list when an unreadable one must not be taken for an empty one.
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
