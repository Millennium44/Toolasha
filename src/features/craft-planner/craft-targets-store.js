/**
 * The Craft Planner's saved targets: one record per character, `craftPlannerTargets_<characterId>`.
 *
 * `{v: 1, targets: {[id]: {id, type, addedAt, pos, posAt, ...}}, removed: {[id]: removedAt}}`
 *
 * Every change is one `storage.update` of the edit onto what is stored, so two tabs or devices keep each other's
 * targets, and a removal is a tombstone so no older copy brings the target back; only a target stamped as added after
 * the removal (a restored backup) outlives it. A target of a type this build does not know is carried along untouched.
 *
 * An item target is `{type: 'item', itemHrid, count, mode, madeAt}`. `mode: 'have'` is met while the bag holds the
 * count and saves nothing more. `mode: 'more'` also holds `start`, the unenhanced count held when it was added, and
 * once met `doneAt` and `reached` (the count held that met it); neither `start` nor a done mark ever changes.
 */

import storage from '../../core/storage.js';
import { INVENTORY_LOCATION } from '../../utils/inventory-reservations.js';
import { pruneTombstones, stampAfter, unionTombstones } from '../../utils/deletion-tombstones.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';

export const CRAFT_TARGETS_KEY = 'craftPlannerTargets';
const STORE = 'settings';
const KNOWN_TYPES = new Set(['item', 'house']);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Whether a stored value can be read, and so safely written over */
const isReadable = (value) =>
    value === undefined ||
    value === null ||
    (isRecord(value) && (value.targets === undefined || isRecord(value.targets)));

/**
 * The unenhanced items in the bag, by hrid.
 * @param {Array<Object>} inventory - Character item rows
 * @returns {Map<string, number>}
 */
export function unenhancedHeld(inventory) {
    const held = new Map();
    for (const row of inventory) {
        if (row.enhancementLevel > 0 || (row.itemLocationHrid && row.itemLocationHrid !== INVENTORY_LOCATION)) continue;
        held.set(row.itemHrid, (held.get(row.itemHrid) || 0) + (row.count || 0));
    }
    return held;
}

/**
 * Two copies of one character's targets as one: every target either has, less every one either removed. Of two
 * copies of a target the one moved last wins, field by field, and a done one stays done.
 * @param {Object|null} local
 * @param {Object|null} incoming
 * @returns {Object} The record; a stored value that cannot be read is handed back as it is
 */
export function mergeCraftTargets(local, incoming) {
    if (!isReadable(local)) return local;
    if (!isReadable(incoming)) return local ? mergeCraftTargets(local, null) : incoming;
    const a = isRecord(local) ? local : {};
    const b = isRecord(incoming) ? incoming : {};
    const removed = pruneTombstones(unionTombstones(a.removed, b.removed));
    const targets = {};
    for (const id of [...new Set([...Object.keys(a.targets || {}), ...Object.keys(b.targets || {})])].sort()) {
        const copies = [a.targets?.[id], b.targets?.[id]].filter(isRecord);
        copies.sort((x, y) => (x.posAt || 0) - (y.posAt || 0) || JSON.stringify(x).localeCompare(JSON.stringify(y)));
        if (!copies.length) continue;
        const addedAt = Math.max(...copies.map((copy) => Number(copy.addedAt) || 0));
        if (removed[id] >= addedAt) continue;
        targets[id] = Object.assign({}, ...copies, { addedAt });
        // Done wins; of two done marks the first, so both merge orders agree
        const [done] = copies
            .filter((copy) => copy.doneAt)
            .sort((x, y) => x.doneAt - y.doneAt || x.reached - y.reached);
        if (done) Object.assign(targets[id], { doneAt: done.doneAt, reached: done.reached });
    }
    return { ...a, ...b, v: Math.max(a.v || 1, b.v || 1), targets, removed };
}

registerSyncMerge({
    store: STORE,
    base: CRAFT_TARGETS_KEY,
    merge: mergeCraftTargets,
    label: 'Craft Planner targets',
    // Nothing held in memory is ever written over storage: every write is an edit applied to what is there
    liveSafe: true,
});

/**
 * The targets this build can show, top first.
 * @param {Object|null} record
 * @returns {Array<Object>}
 */
export function shownTargets(record) {
    return Object.values(record?.targets || {})
        .filter((target) => KNOWN_TYPES.has(target?.type))
        .sort((a, b) => a.pos - b.pos || a.addedAt - b.addedAt || String(a.id).localeCompare(String(b.id)));
}

/**
 * A new target, to hand to {@link addTarget}.
 * @param {Object} fields - `{type: 'item', itemHrid, count, mode, start}` or `{type: 'house', roomHrid, targetLevel}`
 * @returns {Object}
 */
export function newTarget(fields) {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const at = stampAfter([]);
    // `madeAt` is never restamped by a restore, unlike `addedAt`
    return { ...fields, id, addedAt: at, madeAt: at };
}

/** Edit: put a target at the bottom of the list */
export const addTarget = (target) => (record) => {
    if (record.targets[target.id] || record.removed[target.id]) return;
    const pos = Math.max(-1, ...Object.values(record.targets).map((entry) => entry?.pos ?? -1)) + 1;
    record.targets[target.id] = { ...target, pos, posAt: target.addedAt };
};

/** Edit: remove a target for good */
export const removeTarget = (id) => (record) => {
    record.removed[id] = stampAfter([record.targets[id]?.addedAt, record.targets[id]?.posAt]);
    delete record.targets[id];
};

/** Edit: save that a "more" target was met, once */
export const markDone = (id, reached) => (record) => {
    const target = record.targets[id];
    if (!target || target.doneAt) return;
    // Past every target that was already there, which is what tells them from ones added afterwards
    const doneAt = stampAfter(Object.values(record.targets).map((entry) => entry?.madeAt));
    record.targets[id] = { ...target, doneAt, reached };
};

/** Edit: move a target one place up (`step` -1) or down (1) */
export const moveTarget = (id, step) => (record) => {
    const list = shownTargets(record);
    const from = list.findIndex((target) => target.id === id);
    const to = from + step;
    if (from < 0 || to < 0 || to >= list.length) return;
    [list[from], list[to]] = [list[to], list[from]];
    list.forEach((target, pos) => {
        if (target.pos !== pos) record.targets[target.id] = { ...target, pos, posAt: stampAfter([target.posAt]) };
    });
};

/**
 * Read a character's targets.
 * @param {string} characterId
 * @returns {Promise<Object|null>} The record, empty when nothing is saved; null when it could not be read
 */
export async function loadCraftTargets(characterId) {
    const read = await storage.tryGet(`${CRAFT_TARGETS_KEY}_${characterId}`, STORE);
    if (!read || (read.found && !isReadable(read.value))) return null;
    return mergeCraftTargets(read.found ? read.value : null, null);
}

/**
 * Apply an edit to what is stored, in one transaction.
 * @param {string} characterId
 * @param {...Function} edits - From {@link addTarget}, {@link removeTarget} and {@link moveTarget}
 * @returns {Promise<Object|null>} The record as stored; null when nothing was saved
 */
export async function changeCraftTargets(characterId, ...edits) {
    let next = null;
    const result = await storage.update(
        `${CRAFT_TARGETS_KEY}_${characterId}`,
        (current) => {
            next = null;
            if (!isReadable(current)) return undefined;
            next = mergeCraftTargets(current, null);
            for (const edit of edits) edit(next);
            return next;
        },
        STORE
    );
    return result ? next : null;
}
