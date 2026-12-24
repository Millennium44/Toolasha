/**
 * A measurement tally that is added to across page loads.
 *
 * A read that failed is not an empty tally: written back, the session's few samples would replace everything
 * gathered before. Until a read works, folds are kept and nothing may be written; the read that works puts
 * them on top of what was stored.
 */

import storage from '../../core/storage.js';

/** Most folds held while the stored tally cannot be read; the oldest go first */
export const MAX_HELD_FOLDS = 5000;

/**
 * @param {Object} options
 * @param {string} options.key - Storage key
 * @param {string} options.storeName - Object store
 * @param {Function} options.empty - A fresh tally
 * @param {Function} options.adopt - Stored value to tally, or null when it is nothing usable
 * @param {Function} options.current - The tally in memory
 * @param {Function} options.replace - Puts a tally in memory
 * @returns {{read: Function, fold: Function, readable: Function, cleared: Function}}
 */
export function createHeldTally({ key, storeName, empty, adopt, current, replace }) {
    let everRead = false;
    let held = [];
    let reading = null;
    let generation = 0;

    const read = () => {
        reading ??= (async () => {
            const asked = generation;
            const probed = await storage.tryGet(key, storeName);
            if (!probed) return false;
            const stored = probed.found ? adopt(probed.value) : null;
            // Cleared while the read was out: what it found is what the player threw away
            if (asked !== generation) return true;
            const base = stored ?? (everRead ? current() : empty());
            for (const fold of held) fold(base);
            held = [];
            everRead = true;
            replace(base);
            return true;
        })().finally(() => {
            reading = null;
        });
        return reading;
    };

    return {
        read,
        /** Add to the tally in memory, remembering it for the stored one when that has not been read */
        fold(change) {
            change(current());
            if (everRead) return;
            held.push(change);
            if (held.length > MAX_HELD_FOLDS) held.shift();
        },
        /** @returns {boolean} Whether the tally in memory holds what is stored, so it may be written */
        readable: () => everRead,
        /** The player threw the tally away: what is stored no longer matters */
        cleared() {
            everRead = true;
            held = [];
            generation += 1;
        },
    };
}
