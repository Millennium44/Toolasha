/**
 * What the Craft & Enhance window remembers per character: the enhancement levels ticked, the items hidden, the
 * filters that are kept (the cost limits and whether refined items show), whether the window is pinned open and the
 * rows marked by hand.
 *
 * Per character, like the Alchemy Best Items hides it borrows its record from: what is worth making depends on the
 * character's levels and gear, so one character's list is not another's.
 *
 * ## Five records
 *
 * - `craftEnhance_hidden_<characterId>`: the Best Items hidden record (`{craft: [hrid], __events}`), with the same
 *   folding write and sync merge, so two tabs or devices that hid different items keep both.
 * - `craftEnhance_levels_<characterId>`: `{levels: [5, 7], target: 5}`. Separate, because every array in a hidden
 *   record is read as a list of hidden items. `target` is the Target level setting the ticks were made under: when
 *   the setting has moved since, its level is the ticked one again, so the setting keeps working.
 * - `craftEnhance_filters_<characterId>`: `{maxCost: '100m', minCost: '', refined: true}`, the amounts as typed. Its own record,
 *   since a tick rewrites the whole levels record and would drop a field added to it. A build that does not know
 *   the record ignores it. Each write folds only the fields changed here onto what is stored.
 * - `craftEnhance_pinned_<characterId>`: `true` when the window stays open on a press outside it. Its own record, so
 *   a build that does not know it neither reads nor rewrites it (its window never closed on an outside press anyway).
 * - `craftEnhance_marks_<characterId>`: `{marks: ['craft|<actionHrid>|<level>', …]}`, the rows highlighted by hand,
 *   oldest first and at most {@link MAX_MARKS}. A key names the table, the row and the level it showed, so a row
 *   that moves to another level is not lit. Each press is one `storage.update` setting that key on or off onto what
 *   is stored, so another tab's marks stay.
 *
 * The setting itself is never written from here, so a build that knows neither record opens on the level it always had.
 *
 * ## A failed read
 *
 * A list that could not be read is not an empty one: hides are refused until the hidden list has been read, ticks
 * until the ticked levels have, filters until theirs have and marks until theirs have, since writing over any could lose the real one. Each is
 * read again on its own.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { applyHiddenChange, listOf, mergeHiddenRecords } from '../alchemy/alchemy-best-items-hidden.js';

export const HIDDEN_KEY_PREFIX = 'craftEnhance_hidden_';
export const LEVELS_KEY_PREFIX = 'craftEnhance_levels_';
export const FILTERS_KEY_PREFIX = 'craftEnhance_filters_';
export const PINNED_KEY_PREFIX = 'craftEnhance_pinned_';
export const MARKS_KEY_PREFIX = 'craftEnhance_marks_';
/** Far above what anyone marks by hand; only stops the record growing for ever */
export const MAX_MARKS = 500;
const STORE = 'settings';

/** The levels offered to everyone; a ticked level or the setting's own is offered beside them */
export const LEVEL_CHOICES = Object.freeze([5, 7, 10, 12]);
export const MAX_LEVEL = 20;

/** @returns {string} The character the records belong to */
const currentOwner = () => String(dataManager.getCurrentCharacterId?.() ?? 'default');

/**
 * @param {*} value - Anything
 * @returns {number[]} The whole levels from 1 to 20 in it, ascending, no duplicates
 */
function cleanLevels(value) {
    const levels = Array.isArray(value) ? value : [];
    return [...new Set(levels.filter((level) => Number.isInteger(level) && level >= 1 && level <= MAX_LEVEL))].sort(
        (a, b) => a - b
    );
}

/**
 * @param {*} value - A stored filters record, or anything
 * @returns {{maxCost: string, minCost: string, refined: boolean}} The filters in it, each at its default where it
 *   holds none; refined items show unless a stored `false` says otherwise
 */
function cleanFilters(value) {
    const text = (entry) => (typeof entry === 'string' ? entry : '');
    return { maxCost: text(value?.maxCost), minCost: text(value?.minCost), refined: value?.refined !== false };
}

/**
 * @param {*} value - A stored list of marks, or anything
 * @returns {string[]} The mark keys in it, oldest first, no duplicates, the oldest dropped past the cap
 */
function cleanMarks(value) {
    const keys = Array.isArray(value) ? value.filter((key) => typeof key === 'string') : [];
    return [...new Set(keys)].slice(-MAX_MARKS);
}

/**
 * One character's choices at a time, held in memory for drawing.
 * @param {Object} options - Options
 * @param {Function} options.onChange - Called when a stored copy brought something the window has not drawn
 * @returns {Object} See the returned methods
 */
export function createCraftEnhancePrefs({ onChange }) {
    let owner = null;
    /** Null until the hidden list has been read for `owner` */
    let hidden = null;
    /** Whether the ticked levels have been read for `owner`; `ticks` stays null when none are saved */
    let ticksRead = false;
    let ticks = null;
    /** Null until the filters record has been read for `owner` */
    let kept = null;
    /** Null until whether the window is pinned has been read for `owner` */
    let pin = null;
    /** Null until the marked rows have been read for `owner` */
    let marked = null;
    /** Bumped by every mark, so an earlier write's answer cannot undo a later press */
    let markVersion = 0;
    /** Filter fields changed here that no write has put down yet */
    let owed = {};
    /** Bumped by every hide, so a write that lands late cannot undo a newer one in memory */
    let version = 0;

    const isMine = () => owner !== null && owner === currentOwner();

    /** Forget everything held */
    function clear() {
        owner = null;
        hidden = null;
        ticksRead = false;
        ticks = null;
        kept = null;
        pin = null;
        marked = null;
        markVersion++;
        owed = {};
        version++;
    }

    /**
     * Read this character's records. Safe to call again: it reads only what is not held yet.
     * @returns {Promise<void>}
     */
    async function load() {
        const reading = currentOwner();
        if (owner !== reading) {
            clear();
            owner = reading;
        }
        if (hidden !== null && ticksRead && kept !== null && pin !== null && marked !== null) return;
        try {
            // Null is a read that failed, apart from a record that is not there
            const [hiddenRead, levelsRead, filtersRead, pinRead, marksRead] = await Promise.all([
                hidden === null ? storage.tryGet(HIDDEN_KEY_PREFIX + reading, STORE) : null,
                ticksRead ? null : storage.tryGet(LEVELS_KEY_PREFIX + reading, STORE),
                kept !== null ? null : storage.tryGet(FILTERS_KEY_PREFIX + reading, STORE),
                pin !== null ? null : storage.tryGet(PINNED_KEY_PREFIX + reading, STORE),
                marked !== null ? null : storage.tryGet(MARKS_KEY_PREFIX + reading, STORE),
            ]);
            // A switch happened while it was read: this is another character's
            if (owner !== reading || reading !== currentOwner()) return;
            // Another load may have landed first, and a choice been made on what it read
            let brought = false;
            if (levelsRead && !ticksRead) {
                const saved = levelsRead.found ? cleanLevels(levelsRead.value?.levels) : [];
                if (saved.length > 0) ticks = { levels: saved, target: levelsRead.value.target };
                ticksRead = true;
                brought = true;
            }
            if (hiddenRead && hidden === null) {
                hidden = hiddenRead.found ? hiddenRead.value : {};
                brought = true;
            }
            if (filtersRead && kept === null) {
                kept = cleanFilters(filtersRead.found ? filtersRead.value : null);
                brought = true;
            }
            if (pinRead && pin === null) {
                pin = pinRead.found && pinRead.value === true;
                brought = true;
            }
            if (marksRead && marked === null) {
                marked = cleanMarks(marksRead.found ? marksRead.value?.marks : null);
                brought = true;
            }
            if (brought) onChange();
        } catch (error) {
            console.error('[CraftEnhance] Reading the saved choices failed:', error);
        }
    }

    /**
     * @param {number} target - The Target level setting now
     * @returns {number[]} The ticked levels, never empty
     */
    function levels(target) {
        return isMine() && ticks && ticks.target === target ? [...ticks.levels] : [target];
    }

    /**
     * Tick or untick a level and save. The last ticked level stays ticked, and nothing is until the saved ones are read.
     * @param {number} level - The level
     * @param {number} target - The Target level setting now
     * @returns {boolean} Whether anything changed
     */
    function toggleLevel(level, target) {
        if (!isMine() || !ticksRead) return false;
        const now = levels(target);
        const next = cleanLevels(now.includes(level) ? now.filter((entry) => entry !== level) : [...now, level]);
        if (next.length === 0) return false;
        ticks = { levels: next, target };
        void storage.set(LEVELS_KEY_PREFIX + owner, { levels: next, target }, STORE, true);
        return true;
    }

    /** @returns {{maxCost: string, minCost: string, refined: boolean}} The kept filters; defaults until read */
    function filters() {
        return isMine() && kept ? { ...kept } : cleanFilters(null);
    }

    /**
     * Change filters and save. Refused until the saved ones are read.
     * @param {{maxCost?: string, minCost?: string, refined?: boolean}} change - The fields to change
     * @returns {boolean} Whether they were taken
     */
    function setFilters(change) {
        if (!isMine() || kept === null) return false;
        kept = { ...kept, ...change };
        // A newer write replaces a queued one, so it carries every field still owed
        const mine = (owed = { ...owed, ...change });
        void storage.set(FILTERS_KEY_PREFIX + owner, { ...kept }, STORE, false, {
            fold: (stored) => ({ ...(stored && typeof stored === 'object' ? stored : {}), ...mine }),
            onLanded: () => {
                if (owed === mine) owed = {};
            },
        });
        return true;
    }

    /** @returns {boolean} Whether the window stays open on a press outside it; false until read */
    function pinned() {
        return isMine() && pin === true;
    }

    /**
     * Pin or unpin the window and save. Refused until the saved choice is read.
     * @param {boolean} next - Pinned
     * @returns {boolean} Whether it was taken
     */
    function setPinned(next) {
        if (!isMine() || pin === null) return false;
        pin = Boolean(next);
        void storage.set(PINNED_KEY_PREFIX + owner, pin, STORE, true);
        return true;
    }

    /**
     * Change the marked rows here and in storage. Refused until the saved ones are read.
     * @param {(marks: string[]) => string[]} change - Applied to the marks held, and again to the stored ones
     * @returns {boolean} Whether it was taken
     */
    function changeMarks(change) {
        if (!isMine() || marked === null) return false;
        const mine = owner;
        const at = ++markVersion;
        marked = cleanMarks(change(marked));
        void (async () => {
            try {
                const result = await storage.update(
                    MARKS_KEY_PREFIX + mine,
                    (stored) => {
                        const record = stored && typeof stored === 'object' ? stored : {};
                        return { ...record, marks: cleanMarks(change(cleanMarks(record.marks))) };
                    },
                    STORE
                );
                if (at !== markVersion || owner !== mine || mine !== currentOwner()) return;
                if (result) {
                    const stored = cleanMarks(result.value?.marks);
                    // Drawn again only when another tab's marks came with it
                    if (stored.join('\n') === marked.join('\n')) return;
                    marked = stored;
                } else {
                    // Not saved: show what is, not what was pressed
                    marked = null;
                    await load();
                }
                onChange();
            } catch (error) {
                console.error('[CraftEnhance] Saving the marked rows failed:', error);
            }
        })();
        return true;
    }

    /**
     * @param {string} view - The table the hide is for
     * @returns {string[]} Hidden items, in the order they were hidden
     */
    function hiddenItems(view) {
        return isMine() && hidden ? listOf(hidden, view) : [];
    }

    /**
     * Hide items or bring them back, and save.
     * @param {string} view - The table
     * @param {string[]} itemHrids - The items
     * @param {boolean} hide - False to bring them back
     * @returns {boolean} False when refused: the saved list has not been read for this character
     */
    function setHidden(view, itemHrids, hide) {
        if (!isMine() || hidden === null) return false;
        const mine = owner;
        const apply = (stored) =>
            itemHrids.reduce((record, hrid) => applyHiddenChange(record, view, hrid, hide, Date.now()), stored);
        hidden = apply(hidden);
        const held = hidden;
        const at = ++version;
        let folded = null;
        // Folded onto whatever is stored when the write lands, so another tab's hides survive, and carrying what this
        // tab holds, so a hide whose own write was replaced by this one is not lost with it
        const fold = (stored) => {
            folded = apply(mergeHiddenRecords(stored, held));
            return folded;
        };
        void (async () => {
            try {
                const written = await storage.set(HIDDEN_KEY_PREFIX + mine, hidden, STORE, true, { fold });
                if (!written || !folded || at !== version || owner !== mine || mine !== currentOwner()) return;
                hidden = folded;
                onChange();
            } catch (error) {
                console.error('[CraftEnhance] Saving the hidden items failed:', error);
            }
        })();
        return true;
    }

    return {
        load,
        clear,
        levels,
        toggleLevel,
        filters,
        setFilters,
        pinned,
        setPinned,
        /** @returns {string[]} The marked rows; none until read */
        marks: () => (isMine() && marked ? marked : []),
        /**
         * @param {string} key - `<table>|<row>|<level>`
         * @param {boolean} on - Marked
         * @returns {boolean} Whether it was taken
         */
        setMark: (key, on) =>
            changeMarks((marks) => {
                const others = marks.filter((entry) => entry !== key);
                return on ? [...others, key] : others;
            }),
        /** @returns {boolean} Whether all were taken off */
        clearMarks: () => changeMarks(() => []),
        /** @returns {boolean} Whether the marks were read, so one can be saved */
        canMark: () => isMine() && marked !== null,
        /** @returns {boolean} Whether the pin was read: until then the window is not closed for the player */
        canPin: () => isMine() && pin !== null,
        hiddenItems,
        setHidden,
        /** @returns {boolean} Whether the hidden list was read, so a hide can be saved */
        canHide: () => isMine() && hidden !== null,
        /** @returns {boolean} Whether the ticked levels were read, so a tick can be saved */
        canTick: () => isMine() && ticksRead,
        /** @returns {boolean} Whether the filters were read, so a change can be saved */
        canFilter: () => isMine() && kept !== null,
    };
}

registerSyncMerge({
    store: STORE,
    prefix: HIDDEN_KEY_PREFIX,
    merge: mergeHiddenRecords,
    label: 'Craft & Enhance hidden items',
});
