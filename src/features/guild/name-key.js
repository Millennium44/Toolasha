/**
 * Maps keyed by a player's or a guild's name.
 *
 * A name is whatever its owner typed: `constructor` and `__proto__` are both legal, and on a plain object each
 * reads something that is already there instead of nothing.
 */

/**
 * The key a name is filed under in a map that is stored: trimmed and lowercased, and marked with a character no
 * name can hold where the plain key would be one every object already has. A stored map comes back as a plain
 * object, so the key itself has to be safe.
 *
 * @param {string} name - As seen
 * @returns {string} The key
 */
export function nameKey(name) {
    const key = String(name || '')
        .trim()
        .toLowerCase();
    // A fixed list, not what this runtime's Object.prototype happens to hold: the key is stored and synced
    return key === 'constructor' || key === '__proto__' ? `~${key}` : key;
}

/**
 * A map with nothing in it but what is put there, for one keyed by the names as they are spelled. It is stored
 * and sent in the same shape as a plain object.
 *
 * @param {Object} [source] - What it starts with
 * @returns {Object} A copy with no prototype
 */
export function nameMap(source) {
    return Object.assign(Object.create(null), source);
}
