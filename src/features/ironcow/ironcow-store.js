/**
 * Where the Iron Bell Farming panel's own state lives.
 *
 * Two things, both per character: the manual ticks for the one plan stage
 * nothing can measure, and the last costed loop so the panel has a figure to
 * draw the instant it opens. Neither is ever read back as fact — the ticks can
 * only add to what the character's state already derived, and the snapshot is
 * replaced the moment a refresh finishes.
 *
 * Every key goes through {@link characterKey}'s helpers. An iron cow's plan is
 * not the main's plan, and a bare key would show each of them the other's.
 */

import storage from '../../core/storage.js';
import { characterKey, readScoped, writeScoped } from '../../utils/character-key.js';

// The panel's display name changed to "Iron Bell Farming", but these two keys
// are kept exactly as they were (ironCowFarmOverrides / ironCowFarmSnapshot) —
// renaming them would orphan the stage ticks and the last costed loop that
// existing users already have stored under them.

/** Unscoped key for the manual stage ticks; the real key carries the character id */
export const OVERRIDES_KEY = 'ironCowFarmOverrides';

/** Unscoped key for the last costed loop */
export const SNAPSHOT_KEY = 'ironCowFarmSnapshot';

/** Unscoped key for whether the plan section is shut */
export const PLAN_COLLAPSED_KEY = 'ironCowFarmPlanCollapsed';

/**
 * This character's manual stage ticks.
 * @returns {Promise<Object>} Stage id → true
 */
export async function loadOverrides() {
    try {
        // 'discard': there is no legacy global to inherit, and a tick made by
        // another character says nothing about this one's levels.
        const stored = await readScoped(OVERRIDES_KEY, 'settings', {}, { migrate: 'discard' });
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
        const clean = {};
        for (const [id, value] of Object.entries(stored)) {
            if (value === true) clean[id] = true;
        }
        return clean;
    } catch (error) {
        console.error('[IronCow] Loading the stage ticks failed:', error);
        return {};
    }
}

/**
 * Turn one stage's manual tick on or off.
 * @param {string} stageId - Which stage
 * @param {boolean} ticked - On or off
 * @returns {Promise<Object>} The new tick map
 */
export async function setOverride(stageId, ticked) {
    // The key is taken now, before any await: a character switch landing mid-write must not file this
    // character's tick under the arriving one's key. One read-change-write transaction, so a second tick
    // (this tab or another on the same character) can never write a map without this one over it.
    const key = characterKey(OVERRIDES_KEY);
    try {
        const result = await storage.update(
            key,
            (stored) => {
                const next = {};
                if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
                    for (const [id, value] of Object.entries(stored)) if (value === true) next[id] = true;
                }
                if (ticked) next[stageId] = true;
                else delete next[stageId];
                return next;
            },
            'settings'
        );
        if (result?.written) return result.value;
    } catch (error) {
        console.error('[IronCow] Saving the stage ticks failed:', error);
    }
    // Not saved: show what is stored, so a tick that did not land does not look ticked
    return loadOverrides();
}

/**
 * The last costed loop, for drawing before a refresh finishes.
 * @returns {Promise<Object|null>} The snapshot
 */
export async function loadSnapshot() {
    try {
        const stored = await readScoped(SNAPSHOT_KEY, 'settings', null, { migrate: 'discard' });
        return stored && typeof stored === 'object' ? stored : null;
    } catch (error) {
        console.error('[IronCow] Loading the last loop failed:', error);
        return null;
    }
}

/**
 * Remember the loop just costed.
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @returns {Promise<void>}
 */
export async function saveSnapshot(loop) {
    try {
        await writeScoped(SNAPSHOT_KEY, loop || null);
    } catch (error) {
        console.error('[IronCow] Saving the last loop failed:', error);
    }
}

/**
 * Whether this character has shut the plan section.
 *
 * Anything other than a stored `true` is open: the default has to be today's
 * appearance, so that upgrading to a version that can collapse the section does
 * not silently fold it up on everyone who never asked for that.
 *
 * @returns {Promise<boolean>} True when it is shut
 */
export async function loadPlanCollapsed() {
    try {
        // 'discard': one character having shut their plan says nothing about
        // another's, exactly as for the stage ticks.
        const stored = await readScoped(PLAN_COLLAPSED_KEY, 'settings', false, { migrate: 'discard' });
        return stored === true;
    } catch (error) {
        console.error('[IronCow] Loading the plan section state failed:', error);
        return false;
    }
}

/**
 * Shut the plan section, or open it.
 *
 * Nothing is read first — the new state is the caller's, not a mutation of the
 * stored one — so there is no gap for a character switch to land in: the key is
 * resolved inside `writeScoped`, against whoever is current at the write.
 *
 * @param {boolean} collapsed - True to shut it
 * @returns {Promise<void>}
 */
export async function setPlanCollapsed(collapsed) {
    try {
        await writeScoped(PLAN_COLLAPSED_KEY, collapsed === true, 'settings');
    } catch (error) {
        console.error('[IronCow] Saving the plan section state failed:', error);
    }
}

/** Unscoped key for whether Bells you can buy now also keeps cash back for the helper's next batch */
export const KEEP_BATCH_CASH_KEY = 'ironCowFarmKeepBatchCash';

/**
 * Whether this character keeps cash back for the queue helper's next batch.
 * Off unless a stored `true`: the default is today's number.
 * @returns {Promise<boolean>} True when on
 */
export async function loadKeepBatchCash() {
    try {
        const stored = await readScoped(KEEP_BATCH_CASH_KEY, 'settings', false, { migrate: 'discard' });
        return stored === true;
    } catch (error) {
        console.error('[IronCow] Loading the keep-cash switch failed:', error);
        return false;
    }
}

/**
 * Turn the keep-cash switch on or off. The key is resolved inside `writeScoped`, against whoever is
 * current at the write, as for the plan section.
 * @param {boolean} on - The new state
 * @returns {Promise<void>}
 */
export async function setKeepBatchCash(on) {
    try {
        await writeScoped(KEEP_BATCH_CASH_KEY, on === true, 'settings');
    } catch (error) {
        console.error('[IronCow] Saving the keep-cash switch failed:', error);
    }
}

export default {
    OVERRIDES_KEY,
    SNAPSHOT_KEY,
    PLAN_COLLAPSED_KEY,
    KEEP_BATCH_CASH_KEY,
    loadKeepBatchCash,
    setKeepBatchCash,
    loadOverrides,
    setOverride,
    loadSnapshot,
    saveSnapshot,
    loadPlanCollapsed,
    setPlanCollapsed,
};
