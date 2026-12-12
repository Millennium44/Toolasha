/**
 * Characters the player has hidden from Queue Monitor and the Account panel.
 *
 * Hiding never deletes anything: the record is one entry per character in the `settings` store,
 * `hiddenCharacters: { [characterId]: hiddenAtMs }`, and both panels read it. A hidden character is listed
 * again by itself once it has been played since, which is told by the character's OWN newest activity time
 * (a networth point, a queue snapshot time, or this device's last look at an unchanged queue) being later than `hiddenAt`. The time a sync pull or a legacy
 * migration wrote a row is never used, so a row another device wrote with old activity stays hidden.
 *
 * The record is device-local (see `sync-payload.js` LOCAL_ONLY_KEY_PREFIXES): it is a choice about this
 * screen. Nothing is kept in module memory, so every bundle holding a copy of this file reads the same record.
 * Several tabs may hide different characters at once, so a write is one `storage.update`.
 */

import storage from '../core/storage.js';

/** The key, in the `settings` store */
export const HIDDEN_CHARACTERS_KEY = 'hiddenCharacters';

/**
 * A record as a plain `{id: ms}` map, whatever was stored.
 * @param {*} value - Stored value
 * @returns {Object<string, number>}
 */
function clean(value) {
    const out = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
    for (const [id, at] of Object.entries(value)) {
        if (Number.isFinite(at)) out[String(id)] = at;
    }
    return out;
}

/**
 * Who is hidden. A read that fails answers nobody, so a broken read never hides a character.
 * @returns {Promise<Object<string, number>>} characterId → when it was hidden
 */
export async function readHiddenCharacters() {
    try {
        return clean(await storage.get(HIDDEN_CHARACTERS_KEY, 'settings', {}));
    } catch (error) {
        console.error('[HiddenCharacters] Read failed, showing every character:', error);
        return {};
    }
}

/**
 * Hide a character (or hide it again from now).
 * @param {string|number} characterId - The character
 * @param {number} [now] - Clock
 * @returns {Promise<boolean>} Whether the write landed; false changes nothing
 */
export async function hideCharacter(characterId, now = Date.now()) {
    const id = String(characterId ?? '');
    if (!id) return false;
    try {
        const result = await storage.update(
            HIDDEN_CHARACTERS_KEY,
            (current) => ({ ...clean(current), [id]: now }),
            'settings'
        );
        return Boolean(result?.written);
    } catch (error) {
        console.error('[HiddenCharacters] Hiding failed:', error);
        return false;
    }
}

/**
 * Bring every hidden character back.
 * @returns {Promise<boolean>} Whether the write landed
 */
export async function showAllCharacters() {
    try {
        const result = await storage.update(HIDDEN_CHARACTERS_KEY, () => ({}), 'settings');
        return Boolean(result?.written);
    } catch (error) {
        console.error('[HiddenCharacters] Showing failed:', error);
        return false;
    }
}

/**
 * Whether a character stays out of the lists: hidden, and not played since.
 * @param {Object<string, number>} hidden - From {@link readHiddenCharacters}
 * @param {string|number} characterId - The character
 * @param {number|null|undefined} activityAt - The character's own newest activity time
 * @returns {boolean}
 */
export function isHiddenNow(hidden, characterId, activityAt) {
    const at = hidden?.[String(characterId)];
    if (!Number.isFinite(at)) return false;
    return !(Number.isFinite(activityAt) && activityAt > at);
}
