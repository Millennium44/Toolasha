/**
 * Restored curated lists, stamped as put on now.
 *
 * The goal list, the watchlist, the Craft Planner's targets and the overlay layouts keep deletion tombstones (see
 * `utils/deletion-tombstones.js`): a removal beats any goal, row, tick or layout stamped before it. A backup or
 * settings file restored after such a removal brings the entry back with its old stamp (or none), and the next
 * fold with the gist, which still carries the tombstone, removed it again: the restore the player just chose was
 * undone without a word. A restore IS the newest thing that happened to those entries, so every restored one is
 * stamped at least `now`, and past every tombstone the restored copy itself holds (the restoring device's clock
 * can be behind the one that wrote the backup). The same reasoning as `restored-tab-config.js`.
 *
 * Pure, and knows the four shapes itself rather than importing their owners, which register sync merges at
 * import time and live in other bundles.
 */

import { serverNow } from '../core/server-clock.js';
import { stampAfter } from './deletion-tombstones.js';

const GOALS_BASE = 'goalPlannerGoals';
const WATCHLIST_BASE = 'watchlist';
const LAYOUTS_KEY = 'overlayLayouts';
const CRAFT_BASE = 'craftPlannerTargets';

/**
 * Whether a key is the base or one of its per-character keys (`base_<id>`).
 * @param {string} key
 * @param {string} base
 * @returns {boolean}
 */
function isScoped(key, base) {
    return key === base || key.startsWith(`${base}_`);
}

/**
 * Which restored record a settings key holds, if any.
 * @param {string} key - A settings-store key
 * @returns {'goals'|'watchlist'|'layouts'|'craft'|null} The record
 */
function recordOf(key) {
    if (typeof key !== 'string') return null;
    if (isScoped(key, GOALS_BASE)) return 'goals';
    if (isScoped(key, WATCHLIST_BASE)) return 'watchlist';
    if (key === LAYOUTS_KEY) return 'layouts';
    if (isScoped(key, CRAFT_BASE)) return 'craft';
    return null;
}

/**
 * Whether a settings key holds a curated list a restore must re-stamp.
 * @param {string} key - A settings-store key
 * @returns {boolean}
 */
export function isRestampedRecordKey(key) {
    return recordOf(key) !== null;
}

/**
 * A stamp no lower than `floor`, keeping a higher one of its own.
 * @param {*} own - The entry's stamp
 * @param {number} floor
 * @returns {number}
 */
function atLeast(own, floor) {
    const value = Number(own);
    return typeof own !== 'boolean' && Number.isFinite(value) && value > floor ? value : floor;
}

/**
 * @param {Array} list - A stored goal list
 * @param {number} now
 * @returns {Array}
 */
function restampGoals(list, now) {
    if (!Array.isArray(list)) return list;
    // A tombstone is `{id, removedAt}` with no `type`
    const isTombstone = (element) => element && typeof element === 'object' && element.type === undefined;
    const floor = stampAfter(
        list.filter(isTombstone).map((element) => element.removedAt),
        now
    );
    // Stamped in the backup's own order, (createdAt, id) as the goal list sorts, each one past the last: one
    // shared stamp would leave the order to the ids, which group the goals by type, and the planner spends gold
    // and time down the list in that order
    const isGoal = (element) => element && typeof element === 'object' && !isTombstone(element);
    const own = (goal) => (Number.isFinite(Number(goal.createdAt)) ? Number(goal.createdAt) : 0);
    const ordered = list
        .filter(isGoal)
        .sort((a, b) => own(a) - own(b) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    const stamps = new Map();
    let last = floor - 1;
    for (const goal of ordered) {
        last = Math.max(atLeast(goal.createdAt, floor), last + 1);
        stamps.set(goal, last);
    }
    return list.map((element) => (isGoal(element) ? { ...element, createdAt: stamps.get(element) } : element));
}

/**
 * @param {Object} list - A stored watchlist
 * @param {number} now
 * @returns {Object}
 */
function restampWatchlist(list, now) {
    if (!list || typeof list !== 'object' || Array.isArray(list)) return list;
    const removed = list.removed && typeof list.removed === 'object' ? Object.values(list.removed) : [];
    const floor = stampAfter(removed, now);
    const out = { ...list };
    if (Array.isArray(list.entries)) {
        out.entries = list.entries.map((entry) =>
            entry && typeof entry === 'object' ? { ...entry, addedAt: atLeast(entry.addedAt, floor) } : entry
        );
    }
    for (const kind of ['zones', 'chests']) {
        const ticks = list[kind];
        if (!ticks || typeof ticks !== 'object') continue;
        out[kind] = Object.fromEntries(Object.entries(ticks).map(([id, at]) => [id, atLeast(at, floor)]));
    }
    return out;
}

/**
 * @param {Object} map - A stored layout map
 * @param {number} now
 * @returns {Object}
 */
function restampLayouts(map, now) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return map;
    const floor = stampAfter(
        Object.values(map).map((layout) => (layout && !layout.file ? layout.removedAt : null)),
        now
    );
    return Object.fromEntries(
        Object.entries(map).map(([name, layout]) => [
            name,
            layout?.file ? { ...layout, savedAt: atLeast(layout.savedAt, floor) } : layout,
        ])
    );
}

/** A Craft Planner target's amount and pause, stamped at least `floor` */
function restampCraftChoices(target, floor) {
    const own = target.type === 'item' ? target.count : target.targetLevel;
    // An older build's merge can hold the old number beside a newer edit
    const value = Number.isSafeInteger(target.edit?.value) ? target.edit.value : own;
    // The new stamp must not read as an edit made after a done mark that says no count of its own
    let doneOf;
    if (target.doneAt && target.doneOf === undefined) {
        if (!target.edit) doneOf = target.count;
        else if (target.doneAt >= target.edit.at) doneOf = Math.min(target.count, target.reached - target.start);
    }
    return {
        ...(doneOf === undefined ? {} : { doneOf }),
        ...(Number.isSafeInteger(value) ? { edit: { value, at: atLeast(target.edit?.at, floor) } } : {}),
        pause: { on: Boolean(target.pause?.on), at: atLeast(target.pause?.at, floor) },
    };
}

/**
 * @param {Object} record - Stored Craft Planner targets, `{targets, removed}`
 * @param {number} now
 * @returns {Object}
 */
function restampCraftTargets(record, now) {
    if (!record?.targets || typeof record.targets !== 'object') return record;
    const floor = stampAfter(Object.values(record.removed || {}), now);
    const targets = Object.fromEntries(
        Object.entries(record.targets).map(([id, target]) => [
            id,
            target && typeof target === 'object'
                ? {
                      ...target,
                      addedAt: atLeast(target.addedAt, floor),
                      // The backup's amount and pause, edited or not: one with no stamp would lose to any the gist has
                      ...restampCraftChoices(target, floor),
                      // The backup's start, not one the gist changed since
                      // One never changed has no stamp yet, and would lose to any the gist has
                      ...(target.start !== undefined ? { startAt: atLeast(target.startAt, floor) } : {}),
                      // A shrine target's picks too, each by its own stamp
                      ...(target.pays
                          ? {
                                paysAt: Object.fromEntries(
                                    Object.keys(target.pays).map((key) => [key, atLeast(target.paysAt?.[key], floor)])
                                ),
                            }
                          : {}),
                  }
                : target,
        ])
    );
    // Buy or make, and whether time counts: the backup's, over any switch the gist holds of the same item
    const stamped = (choice) =>
        choice && typeof choice === 'object' ? { ...choice, at: atLeast(choice.at, floor) } : choice;
    const buys = record.buys && typeof record.buys === 'object' && !Array.isArray(record.buys) ? record.buys : null;
    return {
        ...record,
        targets,
        ...(buys
            ? { buys: Object.fromEntries(Object.entries(buys).map(([hrid, choice]) => [hrid, stamped(choice)])) }
            : {}),
        ...(record.countTime ? { countTime: stamped(record.countTime) } : {}),
    };
}

/**
 * A restored goal list, watchlist or layout map with every entry stamped at least `now`. Any other key, or a
 * value that is not the record's shape, comes back as it was; a JSON string comes back as a string.
 * @param {string} key - The settings-store key
 * @param {*} value - The value as the backup holds it
 * @param {number} [now]
 * @returns {*} The value to write
 */
export function restampRestoredRecord(key, value, now = serverNow()) {
    const record = recordOf(key);
    if (!record) return value;
    let parsed = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value);
        } catch {
            return value;
        }
    }
    let out = parsed;
    if (record === 'goals') out = restampGoals(parsed, now);
    else if (record === 'watchlist') out = restampWatchlist(parsed, now);
    else if (record === 'craft') out = restampCraftTargets(parsed, now);
    else out = restampLayouts(parsed, now);
    return typeof value === 'string' ? JSON.stringify(out) : out;
}

export default { isRestampedRecordKey, restampRestoredRecord };
