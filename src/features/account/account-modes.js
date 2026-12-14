/**
 * Which game mode each character on the account plays, for the Account panel.
 *
 * The account totals must not add a Standard character's networth to an Iron
 * Cow's: the two economies do not mix, so one sum across both is a number with
 * no meaning. The game only says which mode the character being played is in
 * (`character.gameMode` in the init payload), so the mode is written down when
 * heard, one entry per character, each stamped with when it was heard.
 *
 * A separate key from `toolasha_characterGameModes` (`settings/character-modes.js`)
 * on purpose: that map holds bare strings, and every build that reads it treats a
 * value that is not a string as "not an iron cow". Changing its shape would have
 * older builds copy iron-cow settings decisions off a misread map. It is still
 * read here as the oldest evidence, since it too was recorded from the game.
 *
 * The stamp is what keeps a stale record from winning: a sync pull or another
 * tab carrying an older entry for the same character never replaces a newer one.
 */

import storage from '../../core/storage.js';
import dataManager from '../../core/data-manager.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { getCharacterGameModes, isIronCowGameMode } from '../settings/character-modes.js';

/** id → `{mode, at}`: the game mode and when it was heard */
export const ACCOUNT_MODES_KEY = 'accountCharacterModes';
const STORE = 'settings';

/** The groups the totals are split into; any other recorded mode is a group of its own */
export const MODE_STANDARD = 'standard';
export const MODE_IRONCOW = 'ironcow';
export const MODE_UNKNOWN = 'unknown';

/**
 * Whether a stored entry can be read.
 * @param {*} entry - One character's entry
 * @returns {boolean}
 */
function validEntry(entry) {
    return Boolean(
        entry && typeof entry === 'object' && typeof entry.mode === 'string' && entry.mode && Number.isFinite(entry.at)
    );
}

/**
 * Fold two copies of the map, per character: the newer stamp wins, a tie goes to
 * `incoming` (the sync registry's contract), an entry that cannot be read never
 * beats one that can, and no character on either side is dropped.
 * @param {*} local - This device's (or this tab's) copy
 * @param {*} incoming - The other copy
 * @returns {Object<string, {mode: string, at: number}>} The merged map
 */
export function mergeAccountModes(local, incoming) {
    const base = local && typeof local === 'object' && !Array.isArray(local) ? local : {};
    const fresh = incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : {};
    const merged = { ...base };
    for (const [id, entry] of Object.entries(fresh)) {
        const held = merged[id];
        if (!(id in merged) || !validEntry(held) || (validEntry(entry) && entry.at >= held.at)) merged[id] = entry;
    }
    return merged;
}

// Every reader re-reads storage on each account read and the writer folds with `storage.update`, so a
// pulled copy is adopted without a reload
registerSyncMerge({
    store: STORE,
    key: ACCOUNT_MODES_KEY,
    merge: mergeAccountModes,
    liveSafe: true,
    label: 'Account character modes',
});

/**
 * Write down the game mode of the character being played, if the game has said.
 *
 * One read-merge-write, touching only this character's entry, so two tabs
 * recording different characters at once both keep theirs. The live report is
 * the newest word on the logged-in character, so it replaces whatever is stored
 * for it whatever that entry's stamp says; an unchanged mode writes nothing.
 * @param {number} [now] - Clock, injectable for tests
 * @returns {Promise<{id: string, mode: string}|null>} What is recorded, or null
 */
export async function recordCurrentCharacterMode(now = Date.now()) {
    const rawId = dataManager.getCurrentCharacterId?.();
    const id = rawId == null || rawId === '' ? '' : String(rawId);
    const mode = dataManager.getCurrentCharacterGameMode?.() || '';
    if (!id || typeof mode !== 'string' || !mode) return null;

    try {
        const result = await storage.update(
            ACCOUNT_MODES_KEY,
            (current) => {
                const map = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
                const held = map[id];
                if (validEntry(held) && held.mode === mode) return undefined;
                // Stamped past a stored entry from a clock running ahead, so a later fold keeps the live word
                const at = validEntry(held) && held.at >= now ? held.at + 1 : now;
                return { ...map, [id]: { mode, at } };
            },
            STORE
        );
        return result ? { id, mode } : null;
    } catch (error) {
        console.error('[AccountModes] Recording the game mode failed:', error);
        return null;
    }
}

/**
 * Every character's known mode: the stamped map first, the older unstamped
 * map (`toolasha_characterGameModes`) for anyone the stamped one lacks.
 * @returns {Promise<Object<string, string>>} id → game mode string
 */
export async function readAccountModes() {
    const stamped = (await storage.get(ACCOUNT_MODES_KEY, STORE, null)) || {};
    const legacy = await getCharacterGameModes();
    const modes = {};
    for (const [id, mode] of Object.entries(legacy || {})) {
        if (typeof mode === 'string' && mode) modes[id] = mode;
    }
    if (stamped && typeof stamped === 'object') {
        for (const [id, entry] of Object.entries(stamped)) {
            if (validEntry(entry)) modes[id] = entry.mode;
        }
    }
    return modes;
}

/**
 * The group a game mode's totals go into.
 * @param {*} mode - A `character.gameMode` string, or nothing
 * @returns {string} `standard`, `ironcow`, `unknown`, or the mode itself for one not recognized
 */
export function modeGroup(mode) {
    if (typeof mode !== 'string' || !mode) return MODE_UNKNOWN;
    if (isIronCowGameMode(mode)) return MODE_IRONCOW;
    const bare = mode.split('/').pop().toLowerCase();
    if (bare === MODE_STANDARD) return MODE_STANDARD;
    return bare || MODE_UNKNOWN;
}

/**
 * A group's name as the panel shows it.
 * @param {string} group - From `modeGroup`
 * @returns {string}
 */
export function modeGroupLabel(group) {
    if (group === MODE_STANDARD) return 'Standard';
    if (group === MODE_IRONCOW) return 'Iron Cow';
    if (group === MODE_UNKNOWN) return 'Mode unknown';
    return `Mode: ${group}`;
}
