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
 * The count of an item target, or the level of a room or shrine one, can be changed: `edit: {value, at}` holds the newest
 * change, and `count` or `targetLevel` is rewritten from it. A target can be paused: `pause: {on, at}`; none reads as
 * not paused. Each value sits in one object with its stamp, so a build that knows neither carries the two together. A
 * done mark stands only for the count it was made at (`doneOf`, or what can be told from the copy that carries it), so a
 * raised count opens the target again. A target opened so starts past the copies a later "more" of the item finished on:
 * those up to `past.reached`, kept by the mark `past.of` for one that has since been removed.
 *
 * A shrine target is `{type: 'shrine', buffHrid, targetLevel, pays, paysAt}`: `pays` names, per credit, the item (or
 * `tokens`) that pays for it, and `paysAt` stamps each pick, so the newest one of each color wins a merge.
 *
 * Beside the targets, for the whole plan: `buys: {[itemHrid]: {on, at}}`, the items bought rather than made (one
 * switched back stays as `on: false`), and `countTime: {on, at}`, whether the player's time is part of what making
 * costs; the newest of each wins a merge. A build that knows neither carries each whole, from the copy it merges in:
 * a switch may go back to an older choice there, never a target.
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

/** The field an edit of a target's amount changes */
const amountKey = (target) => (target.type === 'item' ? 'count' : 'targetLevel');

/** The newest of the copies' stamped `edit` or `pause`; a tie goes the same way in both merge orders */
function newest(copies, field) {
    const [found] = copies
        .map((copy) => copy[field])
        .filter(isRecord)
        .sort((x, y) => (y.at || 0) - (x.at || 0) || JSON.stringify(y).localeCompare(JSON.stringify(x)));
    return found;
}

/**
 * How many a copy's done mark was made for; null when an edit made after it voids it. An older build writes no `doneOf`,
 * and its merge can put a newer count beside its mark.
 */
function madeFor(copy) {
    if (copy.doneOf !== undefined || !copy.edit) return copy.doneOf ?? copy.count;
    return copy.doneAt < copy.edit.at ? null : Math.min(copy.count, copy.reached - copy.start);
}

/**
 * The start of a "more" target whose done mark was just dropped: its own `made` copies end where the last "more" of the
 * item finished after it, or that one's copies would count here too. Null when its start is there already.
 */
function startPastLater(targets, id, target, { doneAt, made }) {
    const later = Object.entries(targets)
        .filter(([otherId, other]) => otherId !== id && other?.mode === 'more' && other.itemHrid === target.itemHrid)
        .map(([, other]) => (other.doneAt >= doneAt ? other.reached : 0));
    const kept = target.past?.of === doneAt ? target.past.reached : 0;
    const from = Math.max(kept, ...later) - made;
    return target.mode === 'more' && from > target.start ? from : null;
}

/** A done target keeping how far a "more" of the item finished after it got, for once that one is removed */
const withPast = (target, reached) => {
    const kept = target.past?.of === target.doneAt ? target.past.reached : 0;
    return { ...target, past: { of: target.doneAt, reached: Math.max(kept, reached) } };
};

/** Drop a done mark made for fewer than are asked for now */
function reopen(target) {
    if (!target.doneAt || !((target.doneOf ?? target.count) < target.count)) return;
    delete target.doneAt;
    delete target.reached;
    delete target.doneOf;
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
    const opened = [];
    for (const id of [...new Set([...Object.keys(a.targets || {}), ...Object.keys(b.targets || {})])].sort()) {
        const copies = [a.targets?.[id], b.targets?.[id]].filter(isRecord);
        copies.sort((x, y) => (x.posAt || 0) - (y.posAt || 0) || JSON.stringify(x).localeCompare(JSON.stringify(y)));
        if (!copies.length) continue;
        const addedAt = Math.max(...copies.map((copy) => Number(copy.addedAt) || 0));
        if (removed[id] >= addedAt) continue;
        targets[id] = Object.assign({}, ...copies, { addedAt });
        const edit = KNOWN_TYPES.has(targets[id].type) && newest(copies, 'edit');
        if (edit) Object.assign(targets[id], { edit, [amountKey(targets[id])]: edit.value });
        const pause = newest(copies, 'pause');
        if (pause) targets[id].pause = pause;
        // Done wins; of two done marks the first, so both merge orders agree. One made for a smaller count is void
        const marked = copies
            .filter((copy) => copy.doneAt)
            .sort((x, y) => x.doneAt - y.doneAt || x.reached - y.reached);
        const done = marked.find((copy) => madeFor(copy) !== null && !(madeFor(copy) < targets[id].count));
        if (done) {
            Object.assign(targets[id], { doneAt: done.doneAt, reached: done.reached, doneOf: madeFor(done) });
        } else if (marked.length) {
            delete targets[id].doneAt;
            delete targets[id].reached;
            delete targets[id].doneOf;
            const { doneAt, reached, start, doneOf } = marked.at(-1);
            opened.push({ id, doneAt, made: doneOf ?? reached - start });
        }
        // The newest change of the start wins, whichever copy moved last
        const [started] = copies
            .filter((copy) => copy.startAt)
            .sort((x, y) => y.startAt - x.startAt || x.start - y.start);
        if (started) Object.assign(targets[id], { start: started.start, startAt: started.startAt });
        Object.assign(targets[id], mergePicks(copies));
        const [past] = copies
            .map((copy) => copy.past)
            .filter(isRecord)
            .sort((x, y) => y.of - x.of || y.reached - x.reached);
        if (past) targets[id].past = past;
    }
    for (const { id, ...mark } of opened) {
        const target = targets[id];
        // An older build keeps its mark and brings it back at every sync: a start set since the edit is left alone, and
        // one already past what the mark reached has been moved before
        if ((target.startAt || 0) > (target.edit?.at || 0) || !(mark.made > 0)) continue;
        const start = startPastLater(targets, id, target, mark);
        // Stamped from the record alone, so both merge orders agree
        const startAt = Math.max(target.startAt || 0, target.edit?.at || 0) + 1;
        if (start !== null) targets[id] = { ...target, start, startAt };
    }
    const choices = {};
    const switches = [a.buys, b.buys].filter(isRecord);
    if (switches.length) {
        choices.buys = {};
        for (const itemHrid of [...new Set(switches.flatMap(Object.keys))].sort()) {
            const choice = newest(switches, itemHrid);
            if (choice) choices.buys[itemHrid] = choice;
        }
    }
    const countTime = newest([a, b], 'countTime');
    if (countTime) choices.countTime = countTime;
    return { ...a, ...b, ...choices, v: Math.max(a.v || 1, b.v || 1), targets, removed };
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

/** A target with its count (item) or level (room, shrine) changed; `start` and `startAt` are left as they are */
export function withAmount(target, value) {
    const next = { ...target, edit: { value, at: stampAfter([target.edit?.at]) } };
    // A done mark made before this one is for the count it replaces
    if (next.doneAt) next.doneOf ??= next.count;
    next[amountKey(next)] = value;
    reopen(next);
    return next;
}

/** Edit: change a target's amount */
export const setAmount = (id, value) => (record) => {
    const target = record.targets[id];
    if (!target || target[amountKey(target)] === value) return;
    let next = withAmount(target, value);
    if (target.doneAt && !next.doneAt) {
        const mark = { doneAt: target.doneAt, made: target.doneOf ?? target.count };
        const start = startPastLater(record.targets, id, next, mark);
        // Stamped after the edit, which tells a merge it is done
        if (start !== null) next = { ...next, start, startAt: stampAfter([target.startAt, next.edit.at]) };
    }
    record.targets[id] = next;
};

/** A target paused, or counted again */
export const withPause = (target, on) => ({ ...target, pause: { on, at: stampAfter([target.pause?.at]) } });

/** Edit: pause a target, or count it again */
export const setPaused = (id, on) => (record) => {
    const target = record.targets[id];
    if (target && Boolean(target.pause?.on) !== on) record.targets[id] = withPause(target, on);
};

/**
 * Whether a saved target already asks for what a new one would: an open "more" of the item (for a "have" ask, any
 * "have" of it too, as two would add up), or the room or shrine to that level or higher.
 * @param {Object} target - Saved
 * @param {Object} ask - `{type: 'item', itemHrid, mode}`, `{type: 'house', roomHrid, targetLevel}` or
 *   `{type: 'shrine', buffHrid, targetLevel}`
 * @param {Set<string>} [met] - Ids the plan reports met, which may not be marked yet
 * @returns {boolean}
 */
export function asksSame(target, ask, met = new Set()) {
    if (target?.type !== ask.type) return false;
    if (ask.type === 'house') return target.roomHrid === ask.roomHrid && target.targetLevel >= ask.targetLevel;
    if (ask.type === 'shrine') return target.buffHrid === ask.buffHrid && target.targetLevel >= ask.targetLevel;
    if (target.itemHrid !== ask.itemHrid) return false;
    if (target.mode === 'have') return ask.mode === 'have';
    return target.mode === 'more' && !target.doneAt && !met.has(target.id);
}

/** Edit: {@link addTarget}, unless what is stored asks the same already */
export const addTargetOnce = (target, met) => (record) => {
    if (!Object.values(record.targets).some((entry) => asksSame(entry, target, met))) addTarget(target)(record);
};

/** Edit: remove a target for good */
export const removeTarget = (id) => (record) => {
    const gone = record.targets[id];
    // An older build's done mark left no `past` on those done before it, and this is the last that can tell
    if (gone?.mode === 'more' && gone.doneAt) {
        for (const [otherId, other] of Object.entries(record.targets)) {
            if (otherId === id || other?.mode !== 'more' || other.itemHrid !== gone.itemHrid) continue;
            if (other.doneAt <= gone.doneAt) record.targets[otherId] = withPast(other, gone.reached);
        }
    }
    record.removed[id] = stampAfter([record.targets[id]?.addedAt, record.targets[id]?.posAt]);
    delete record.targets[id];
};

/** The items chosen to be bought, whatever they are now */
export const savedBuys = (record) =>
    Object.entries(isRecord(record?.buys) ? record.buys : {})
        .filter(([, choice]) => choice?.on === true)
        .map(([itemHrid]) => itemHrid);

/**
 * Edit: buy some items rather than make them, or make them again
 * @param {Iterable<[string, boolean]>} choices - Item hrid, and whether it is bought
 */
export const setBuys = (choices) => (record) => {
    const buys = isRecord(record.buys) ? record.buys : {};
    for (const [itemHrid, on] of choices) {
        if (Boolean(buys[itemHrid]?.on) !== on) buys[itemHrid] = { on, at: stampAfter([buys[itemHrid]?.at]) };
    }
    record.buys = buys;
};

/** Whether the player's time counts as a cost of making; it does until switched off */
export const countsTime = (record) => record?.countTime?.on !== false;

/** Edit: count the player's time as a cost of making, or not */
export const setCountTime = (on) => (record) => {
    record.countTime = { on, at: stampAfter([record.countTime?.at]) };
};

const withStart = (target, start) => ({ ...target, start, startAt: stampAfter([target.startAt]) });

/**
 * Edit: save that a "more" target was met, once. Nothing for one paused since, or whose number is no
 * longer the `count` it was met at: `reached` belongs to that number, and the next build works it out again
 */
export const markDone = (id, reached, count) => (record) => {
    const target = record.targets[id];
    if (!target || target.doneAt || target.pause?.on) return;
    if (count !== undefined && target.count !== count) return;
    // Past every target that was already there, which is what tells them from ones added afterwards
    const doneAt = stampAfter(Object.values(record.targets).map((entry) => entry?.madeAt));
    record.targets[id] = { ...target, doneAt, reached, doneOf: target.count };
    // The copies that met this one are not new copies for another "more" of the item
    for (const [otherId, other] of Object.entries(record.targets)) {
        if (otherId === id || other?.mode !== 'more' || other.itemHrid !== target.itemHrid) continue;
        // One done already keeps how far this one got, for when it is opened again after this one is removed
        if (other.doneAt) record.targets[otherId] = withPast(other, reached);
        else if (other.start < reached) record.targets[otherId] = withStart(other, reached);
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

/**
 * Keep an item in stock, decided against what is stored, in one transaction: `target`, a "have", is added when no
 * target of the item is open; the only open one, an unpaused "have" for fewer, is raised to its count. Nothing is
 * written otherwise.
 * @param {string} characterId
 * @param {Object} target - From {@link newTarget}
 * @param {Function} judge - Of the stored targets, a map by id of `{done, left}`: whether each is met, and how many an
 *   open "more" still asks for
 * @param {Function[]} [carried] - Edits to save first
 * @returns {Promise<{entry: Object, added: boolean, raised: boolean, left: number|undefined, record: Object}|null>}
 *   `entry`: the target that asks for the item now. Null when nothing could be read or saved
 */
export async function keepStockTarget(characterId, target, judge, carried = []) {
    let outcome = null;
    const result = await storage.update(
        `${CRAFT_TARGETS_KEY}_${characterId}`,
        (current) => {
            outcome = null;
            if (!isReadable(current)) return undefined;
            const next = mergeCraftTargets(current, null);
            for (const edit of carried) edit(next);
            const stored = shownTargets(next);
            const state = judge(stored);
            const met = new Set(stored.filter((entry) => state.get(entry.id)?.done).map((entry) => entry.id));
            const open = stored.filter((entry) => asksSame(entry, target, met));
            const [first] = open;
            const added = !first;
            const raised =
                open.length === 1 &&
                first.mode === 'have' &&
                !first.doneAt &&
                !first.pause?.on &&
                target.count > first.count;
            if (added) addTarget(target)(next);
            if (raised) next.targets[first.id] = withAmount(next.targets[first.id], target.count);
            const entry = next.targets[added ? target.id : first.id];
            outcome = { entry, added, raised, left: state.get(entry.id)?.left, record: next };
            return added || raised || carried.length ? next : undefined;
        },
        STORE
    );
    return result ? outcome : null;
}
