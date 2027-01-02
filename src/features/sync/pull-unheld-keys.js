/**
 * Synced keys with no merge of their own that a running page does not hold, so a pull may write them without
 * asking for a reload (see `registerPullUnheld`).
 *
 * Each is either a pre-character key that is only read at a login, to be adopted once, or another character's
 * record. Nothing in memory can be behind it or be written over it. The current character's own copies of these
 * records are not here: the page holds those and writes them whole.
 */

import dataManager from '../../core/data-manager.js';
import { registerPullUnheld } from '../../utils/sync-merge-registry.js';

/** @returns {string|null} The character on screen, or null before a login names one */
const currentId = () => {
    const id = dataManager.getCurrentCharacterId?.();
    return id === null || id === undefined ? null : String(id);
};

/** The collection filters' records, in the form written now (`_`) and the one a login renames (`:`) */
const COLLECTION_RE = /^(?:flags|favorites|collections|showUncollected|collectionsUpdatedAt)[:_](.+)$/;

/** Bare keys from before these records were per character */
const BARE_KEYS = {
    settings: ['dungeonTracker_uiState', 'taskIconFilters'],
    rerollSpending: ['taskRerollData'],
};

for (const [store, keys] of Object.entries(BARE_KEYS)) {
    registerPullUnheld(store, (key) => keys.includes(key) && currentId() !== null);
}
// What the listings looked like at the last login: read once at a login and replaced there, never kept
registerPullUnheld('settings', (key) => key.startsWith('sessionBriefingListings_') && currentId() !== null);
// The record of a page with no character named yet
registerPullUnheld('guildHistory', (key) => key === 'guildShrineLevels_default' && currentId() !== null);
registerPullUnheld('collections', (key) => {
    const owner = COLLECTION_RE.exec(key)?.[1];
    const current = currentId();
    return owner !== undefined && current !== null && owner !== current;
});
