/**
 * Networth Exclusions
 * Manages the list of assets to exclude from net worth calculation.
 * Persisted per character to IndexedDB (settings store).
 *
 * Exclusion types:
 *   assetType   - entire section ('houses', 'abilities', 'abilityBooks', 'guildShrines', 'listings', 'equipped')
 *   category    - all items in an inventory category ('/item_categories/food', etc.)
 *   item        - all stacks of a specific item type ('/items/...')
 *   houseRoom   - one specific house room ('/house_rooms/...')
 *   ability     - one specific ability ('/abilities/...')
 *   guildShrine - one specific guild shrine buff ('/guild_buffs/...')
 *   loadout     - all equipment items in a named loadout snapshot
 */

import storage from '../../core/storage.js';
import dataManager from '../../core/data-manager.js';
import { createOwedScopes } from '../../utils/owed-edits.js';
import { sameItemHrid } from '../../utils/talisman-belt-aliases.js';

const STORAGE_KEY_PREFIX = 'networth_exclusions';

// A read keeps the state object it started with. Switching character or clearing
// the list replaces the owner, so an old read cannot republish or save over it.
let state = null;

// Adds and removes whose write has not landed, per character's list key. They outlive the state object, which is
// replaced when another character is read, so a visit elsewhere does not forget them.
const owedByList = createOwedScopes();

// A rapid A -> B -> A switch can skip B's feature initialization entirely.
// Retire the old owner on teardown, not only when a getter notices a new ID.
dataManager.on?.('character_switching', () => {
    // Keep a loaded list: a failed pre-switch flush may still have its edits
    // queued, and a coalesced return must not reload older disk state over them.
    if (state) state = { ...state, loading: null };
});

/**
 * The current character id, `'default'` before login.
 * @returns {string}
 */
function currentCharId() {
    return dataManager.getCurrentCharacterId() || 'default';
}

/**
 * Keep the storage family explicit and derive it from the captured owner.
 * @param {string} charId
 * @returns {string}
 */
function storageKey(charId) {
    return `${STORAGE_KEY_PREFIX}_${charId}`;
}

/**
 * The current character's cache and any read already filling it.
 * @returns {{charId: string, list: Array|null, loading: Promise|null, failed: boolean}}
 */
function currentState() {
    const charId = currentCharId();
    if (!state || state.charId !== charId) {
        state = { charId, list: null, loading: null, failed: false, unsaved: owedByList.for(storageKey(charId)) };
    }
    return state;
}

/**
 * Save this tab's additions and removals, folded into whatever the list holds by the time the write runs, inside
 * the write's own transaction. The list was read once, so writing the whole copy would undo an exclusion another
 * tab (or a sync pull) saved since. A change stays in `owner.unsaved` until a write lands, so a refused write
 * goes out with the next.
 * @param {Object} owner - State returned by currentState()
 * @returns {Promise<void>}
 */
async function persist(owner) {
    // Nothing readable to fold into: this tab's whole list goes out, never its last change alone
    const save = owner.unsaved.take({
        shape: 'array',
        whole: owner.list,
        apply: (held, landing) => {
            const next = held.filter(
                (row) => !landing.has(rowId(row.type, row.value)) || landing.get(rowId(row.type, row.value)).added
            );
            for (const [id, change] of landing) {
                if (change.added && !next.some((row) => rowId(row.type, row.value) === id)) {
                    next.push({ type: change.type, value: change.value });
                }
            }
            return next;
        },
    });
    try {
        await storage.setJSON(storageKey(owner.charId), owner.list, 'settings', false, {
            fold: save.fold,
            onLanded: save.onLanded,
            retry: true,
        });
    } catch (error) {
        console.error('[NetworthExclusions] Saving exclusions failed:', error);
    }
}

/**
 * One exclusion's identity in the unsaved changes.
 * @param {string} type
 * @param {string} value
 * @returns {string}
 */
function rowId(type, value) {
    return `${type}\u0000${value}`;
}

/**
 * Load one owner's exclusions, sharing the read between concurrent callers.
 *
 * The returned list belongs to that owner even if a switch or clear happens
 * during the read. Mutations check that owner again before touching the list.
 * @param {Object} owner - State returned by currentState()
 * @returns {Promise<Array<{type: string, value: string}>|null>} Null when unreadable
 */
async function loadExclusions(owner = currentState()) {
    if (owner.list !== null) return owner.list;
    if (!owner.loading) {
        owner.loading = (async () => {
            try {
                // getJSON folds a failed read into its default. Treating that
                // default as an empty list would erase saved rows on the next edit.
                const key = storageKey(owner.charId);
                const probe = await storage.tryGet(key, 'settings');
                const list = probe ? (probe.found ? storage.parseJSON(probe.value, key, null) : []) : null;
                if (!Array.isArray(list)) {
                    console.warn('[NetworthExclusions] Exclusions could not be read; edits were not saved');
                    owner.failed = true;
                    return null;
                }
                owner.failed = false;
                // An edit made here whose write has not landed is still this tab's view of the list
                for (const [id, change] of owner.unsaved.entries()) {
                    const at = list.findIndex((row) => rowId(row?.type, row?.value) === id);
                    if (change.added && at === -1) list.push({ type: change.type, value: change.value });
                    else if (!change.added && at !== -1) list.splice(at, 1);
                }
                owner.list = list;
                return list;
            } finally {
                owner.loading = null;
            }
        })();
    }
    return owner.loading;
}

/**
 * Initialize exclusions — call at feature startup to warm the cache.
 * @returns {Promise<void>}
 */
export async function initExclusions() {
    await loadExclusions();
}

/**
 * Get all current exclusions synchronously (empty before initExclusions completes; see
 * `exclusionsStatus` to tell that from an empty list).
 * @returns {Array<{type: string, value: string}>}
 */
export function getExclusions() {
    return currentState().list ?? [];
}

/**
 * Where the current character's list stands: 'loaded', 'pending' (not read yet, or a read is under way) or
 * 'failed' (a read was attempted and the stored list is unreadable or corrupt). `getExclusions()` is `[]` for
 * all three, so a figure that must not count excluded items asks this. 'pending' is the only state that
 * resolves by waiting; call `initExclusions()` to retry a 'failed' one.
 * @returns {'loaded'|'pending'|'failed'}
 */
export function exclusionsStatus() {
    const owner = currentState();
    if (owner.list !== null) return 'loaded';
    return owner.failed && !owner.loading ? 'failed' : 'pending';
}

/**
 * Check whether a given type/value pair is currently excluded.
 * @param {string} type - 'assetType' | 'category' | 'item' | 'houseRoom' | 'ability' | 'guildShrine' | 'loadout'
 * @param {string} value - HRID or loadout name
 * @returns {boolean}
 */
export function isExcluded(type, value) {
    const list = getExclusions();
    // An item excluded under a belt's other hrid (the 2026-12-13 rename) is the same item
    if (type === 'item') return list.some((e) => e.type === type && sameItemHrid(e.value, value));
    return list.some((e) => e.type === type && e.value === value);
}

/**
 * Add an exclusion if it does not already exist. Persists to storage.
 * @param {string} type
 * @param {string} value
 * @returns {Promise<void>}
 */
export async function addExclusion(type, value) {
    const owner = currentState();
    const list = await loadExclusions(owner);
    if (owner !== currentState()) {
        console.warn('[NetworthExclusions] Exclusion not saved: the list was replaced while loading');
        return;
    }
    if (!list) return;
    // An item already excluded under a belt's other hrid is the same row (isExcluded and removeExclusion agree)
    const same = (e) => e.type === type && (type === 'item' ? sameItemHrid(e.value, value) : e.value === value);
    if (!list.some(same)) {
        list.push({ type, value });
        owner.unsaved.note(rowId(type, value), { type, value, added: true });
        // Fire-and-forget: persist in background so the UI updates instantly
        persist(owner);
    }
}

/**
 * Remove an exclusion. Persists to storage.
 * @param {string} type
 * @param {string} value
 * @returns {Promise<void>}
 */
export async function removeExclusion(type, value) {
    const owner = currentState();
    const list = await loadExclusions(owner);
    if (owner !== currentState()) {
        console.warn('[NetworthExclusions] Exclusion not removed: the list was replaced while loading');
        return;
    }
    if (!list) return;
    // An item matches under either belt name, as isExcluded does, so the toggle can clear a row saved under the
    // old name; each row keeps the name it was stored with in its removal note
    const matches = (e) => e.type === type && (type === 'item' ? sameItemHrid(e.value, value) : e.value === value);
    const removed = list.filter(matches);
    if (removed.length === 0) return;
    for (const row of removed) {
        list.splice(list.indexOf(row), 1);
        owner.unsaved.note(rowId(row.type, row.value), { type: row.type, value: row.value, added: false });
    }
    // Fire-and-forget: persist in background so the UI updates instantly
    persist(owner);
}

/**
 * Remove all exclusions. Persists to storage.
 * @returns {Promise<void>}
 */
export async function clearExclusions() {
    const owner = currentState();
    const key = storageKey(owner.charId);
    const rows = [...(owner.list ?? [])];
    // The clear replaces whatever was owed before it
    owedByList.drop(key);
    state = { charId: owner.charId, list: [], loading: null, failed: false, unsaved: owedByList.for(key) };
    const cleared = state;
    // Not awaited: the write is debounced. A refused clear is owed as a removal of each row it dropped, so the
    // rows do not come back on the next read
    (async () => {
        /** Removals owed for a clear that was reported as refused; a late commit makes every one of them moot */
        const owedRemovals = [];
        const landed = await storage.setJSON(key, cleared.list, 'settings', false, {
            onLanded: () => owedRemovals.forEach((done) => done()),
        });
        // A later clear took this one's place, and owes its own rows
        if (landed !== false || owedByList.for(key) !== cleared.unsaved) return;
        for (const row of rows) {
            const id = rowId(row.type, row.value);
            // Edited again since the clear, perhaps in the same refused write: the newer choice stands
            if (cleared.unsaved.has(id) || cleared.list.some((held) => rowId(held.type, held.value) === id)) continue;
            owedRemovals.push(cleared.unsaved.note(id, { ...row, added: false }));
        }
        if (cleared.unsaved.size > 0) persist(cleared);
    })();
}
