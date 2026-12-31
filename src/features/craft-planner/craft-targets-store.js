/**
 * The Craft Planner's saved targets: one record per character, `craftPlannerTargets_<characterId>`.
 *
 * `{v: 1, targets: {[id]: {id, type, addedAt, pos, posAt, ...}}, removed: {[id]: removedAt}}`
 *
 * Every change is one `storage.update` of the edit onto what is stored, so two tabs or devices keep each other's
 * targets, and a removal is a tombstone so no older copy brings the target back; only a target stamped as added after
 * the removal (a restored backup) outlives it. A target of a type this build does not know is carried along untouched.
 *
 * An item target is `{type: 'item', itemHrid, count, mode, madeAt}`. `mode: 'have'` is met while that many unenhanced
 * copies are held, in the bag or worn, and saves nothing more. `mode: 'more'` also holds `start`, the copies it counts
 * from: those held when it was added, lowered to any smaller count seen since and raised past the copies that finished
 * another "more" of the item. `startAt` stamps the last such change; `doneAt` and `reached` (the count held that met
 * it) are saved once.
 *
 * A shrine target is `{type: 'shrine', buffHrid, targetLevel, pays, paysAt}`: `pays` names, per credit, the item (or
 * `tokens`) that pays for it, and `paysAt` stamps each pick, so the newest one of each color wins a merge.
 */

import storage from '../../core/storage.js';
import { INVENTORY_LOCATION } from '../../utils/inventory-reservations.js';
import { pruneTombstones, stampAfter, unionTombstones } from '../../utils/deletion-tombstones.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';

export const CRAFT_TARGETS_KEY = 'craftPlannerTargets';
const STORE = 'settings';
const KNOWN_TYPES = new Set(['item', 'house', 'shrine']);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Whether a stored value can be read, and so safely written over */
const isReadable = (value) =>
    value === undefined ||
    value === null ||
    (isRecord(value) && (value.targets === undefined || isRecord(value.targets)));

/** Where the game keeps the stacks of a sell listing: neither the bag nor equipped */
const LISTED_LOCATIONS = new Set(['/item_locations/market_listing', '/item_locations/marketplace']);

/**
 * The unenhanced items in the bag, by hrid.
 * @param {Array<Object>} inventory - Character item rows
 * @param {{worn?: boolean}} [options] - `worn` adds the copies equipped on the character, never listed ones
 * @returns {Map<string, number>}
 */
export function unenhancedHeld(inventory, { worn = false } = {}) {
    const held = new Map();
    for (const row of inventory) {
        const elsewhere = row.itemLocationHrid && row.itemLocationHrid !== INVENTORY_LOCATION;
        if (row.enhancementLevel > 0 || (elsewhere && (!worn || LISTED_LOCATIONS.has(row.itemLocationHrid)))) continue;
        held.set(row.itemHrid, (held.get(row.itemHrid) || 0) + (row.count || 0));
    }
    return held;
}

/** Of two copies' picks, the newest for each color; null when neither has any */
function mergePicks(copies) {
    const picked = copies.flatMap((copy) =>
        Object.entries(copy.pays || {}).map(([creditHrid, pick]) => ({
            creditHrid,
            pick,
            at: copy.paysAt?.[creditHrid] || 0,
        }))
    );
    if (!picked.length) return null;
    picked.sort((a, b) => a.at - b.at || String(a.pick).localeCompare(String(b.pick)));
    return {
        pays: Object.fromEntries(picked.map((entry) => [entry.creditHrid, entry.pick])),
        paysAt: Object.fromEntries(picked.map((entry) => [entry.creditHrid, entry.at])),
    };
}

/**
 * Two copies of one character's targets as one: every target either has, less every one either removed. Of two
 * copies of a target the one moved last wins, field by field, and a done one stays done.
 * @param {Object|null} local
 * @param {Object|null} incoming
 * @returns {Object} The record; when one side cannot be read, the other; `local` when neither can
 */
export function mergeCraftTargets(local, incoming) {
    if (!isReadable(local)) return isReadable(incoming) && incoming ? mergeCraftTargets(incoming, null) : local;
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
        // The newest change of the start wins, whichever copy moved last
        const [started] = copies
            .filter((copy) => copy.startAt)
            .sort((x, y) => y.startAt - x.startAt || x.start - y.start);
        if (started) Object.assign(targets[id], { start: started.start, startAt: started.startAt });
        Object.assign(targets[id], mergePicks(copies));
    }
    return { ...a, ...b, v: Math.max(a.v || 1, b.v || 1), targets, removed };
}

registerSyncMerge({
    store: STORE,
    base: CRAFT_TARGETS_KEY,
    merge: mergeCraftTargets,
    // A pull leaves a local value it cannot read where it is, for whoever can repair it; an upload sends the gist's
    pull: (local, incoming) => (isReadable(local) ? mergeCraftTargets(local, incoming) : local),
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
 * @param {Object} fields - `{type: 'item', itemHrid, count, mode, start}`, `{type: 'house', roomHrid, targetLevel}` or
 *   `{type: 'shrine', buffHrid, targetLevel, pays}`
 * @returns {Object}
 */
export function newTarget(fields) {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const at = stampAfter([]);
    // `madeAt` is never restamped by a restore, unlike `addedAt`
    const stamps = fields.pays && { paysAt: Object.fromEntries(Object.keys(fields.pays).map((key) => [key, at])) };
    return { ...fields, ...stamps, id, addedAt: at, madeAt: at };
}

/** Edit: put a target at the bottom of the list */
export const addTarget = (target) => (record) => {
    if (record.targets[target.id] || record.removed[target.id]) return;
    const pos = Math.max(-1, ...Object.values(record.targets).map((entry) => entry?.pos ?? -1)) + 1;
    record.targets[target.id] = { ...target, pos, posAt: target.addedAt };
};

/** A shrine target with one color's pick changed */
export const withPick = (target, creditHrid, pick) => ({
    ...target,
    pays: { ...target.pays, [creditHrid]: pick },
    paysAt: { ...target.paysAt, [creditHrid]: stampAfter([target.paysAt?.[creditHrid]]) },
});

/** Edit: pick what pays for one credit color of a shrine target */
export const setPick = (id, creditHrid, pick) => (record) => {
    const target = record.targets[id];
    if (target?.type === 'shrine') record.targets[id] = withPick(target, creditHrid, pick);
};

/**
 * Whether a saved target already asks for what a new one would: an open "more" of the item, or the room or shrine to
 * that level or higher.
 * @param {Object} target - Saved
 * @param {Object} ask - `{type: 'item', itemHrid}`, `{type: 'house', roomHrid, targetLevel}` or
 *   `{type: 'shrine', buffHrid, targetLevel}`
 * @param {Set<string>} [met] - Ids the plan reports met, which may not be marked yet
 * @returns {boolean}
 */
export function asksSame(target, ask, met = new Set()) {
    if (target?.type !== ask.type) return false;
    if (ask.type === 'house') return target.roomHrid === ask.roomHrid && target.targetLevel >= ask.targetLevel;
    if (ask.type === 'shrine') return target.buffHrid === ask.buffHrid && target.targetLevel >= ask.targetLevel;
    return target.itemHrid === ask.itemHrid && target.mode === 'more' && !target.doneAt && !met.has(target.id);
}

/** Edit: {@link addTarget}, unless what is stored asks the same already */
export const addTargetOnce = (target, met) => (record) => {
    if (!Object.values(record.targets).some((entry) => asksSame(entry, target, met))) addTarget(target)(record);
};

/** Edit: remove a target for good */
export const removeTarget = (id) => (record) => {
    record.removed[id] = stampAfter([record.targets[id]?.addedAt, record.targets[id]?.posAt]);
    delete record.targets[id];
};

const withStart = (target, start) => ({ ...target, start, startAt: stampAfter([target.startAt]) });

/** Edit: save that a "more" target was met, once */
export const markDone = (id, reached) => (record) => {
    const target = record.targets[id];
    if (!target || target.doneAt) return;
    // Past every target that was already there, which is what tells them from ones added afterwards
    const doneAt = stampAfter(Object.values(record.targets).map((entry) => entry?.madeAt));
    record.targets[id] = { ...target, doneAt, reached };
    // The copies that met this one are not new copies for another "more" of the item
    for (const [otherId, other] of Object.entries(record.targets)) {
        if (otherId === id || other?.mode !== 'more' || other.doneAt || other.itemHrid !== target.itemHrid) continue;
        if (other.start < reached) record.targets[otherId] = withStart(other, reached);
    }
};

/**
 * The copies of an item the player still owns, by hrid: at any enhancement level, in the bag or worn, and in their own
 * sell listings (the unfilled rest of an open one, and returned items not yet collected). What a "more" target's start
 * is lowered by, so a copy away for a moment (enhanced, or listed and taken back) does not count as used.
 * @param {Array<Object>} inventory - Character item rows
 * @param {Array<Object>} listings - Own market listings
 * @returns {Map<string, number>}
 */
export function ownedCopies(inventory, listings) {
    const owned = new Map();
    const add = (itemHrid, units) => owned.set(itemHrid, (owned.get(itemHrid) || 0) + (Number(units) || 0));
    // A listed stack is counted once, from its listing
    for (const row of inventory) if (!LISTED_LOCATIONS.has(row.itemLocationHrid)) add(row.itemHrid, row.count);
    for (const listing of listings) {
        if (!listing?.isSell) continue;
        const open = ['active', 'paused'].some((status) => listing.status === `/market_listing_status/${status}`);
        if (open) add(listing.itemHrid, Math.max(0, listing.orderQuantity - (listing.filledQuantity || 0)));
        add(listing.itemHrid, listing.unclaimedItemCount);
    }
    return owned;
}

/**
 * Edit: fewer are held than an open "more" target counts from, so it counts from those. `startAt` is that of the start
 * the lower count was seen against: a start changed since (raised by a done mark) is left alone
 */
export const lowerStart = (id, held, startAt) => (record) => {
    const target = record.targets[id];
    if (target?.mode !== 'more' || target.doneAt || target.startAt !== startAt || !(target.start > held)) return;
    record.targets[id] = withStart(target, held);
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
