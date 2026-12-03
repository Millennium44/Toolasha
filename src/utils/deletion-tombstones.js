/**
 * Deletion tombstones for a synced curated record: a map of `id → when it was removed`.
 *
 * A record whose sync merge is a union cannot carry a removal on its own. With one device, every automatic
 * push folds this device's copy with the gist's, and the gist's is this device's own earlier upload: an entry
 * removed here is still in it, the union puts it back, and the next pull writes it here again. A tombstone
 * says the absence is a removal, so the merge drops the entry instead.
 *
 * **Clock-free and symmetric.** {@link pruneTombstones} reads no clock: it keeps tombstones by their own
 * stamps, against the newest stamp in the map, so a merge gives the same answer in either argument order
 * and a merge of this device's copy with its own earlier upload gives back this device's copy. Aging by
 * `Date.now()` inside a merge would drop this device's tombstones while the gist's older copy still carries
 * them, and the union would bring them back on every exchange.
 *
 * **Bounded.** At most `cap` tombstones are kept, newest first (ties by id, so every device keeps the same
 * ones), and none older than `maxAgeMs` before the newest. A tombstone that ages out lets a device that has
 * not synced since put the entry back, which costs a second click; the map never grows without bound.
 *
 * **Stamps that are not times are ignored**, so a mangled record removes nothing.
 */

import { serverNow } from '../core/server-clock.js';

/** How long before the newest removal a tombstone is still kept */
export const TOMBSTONE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * A tombstone's stamp, or null for one that is not a time.
 * @param {*} at - A stored stamp
 * @returns {number|null} The stamp
 */
export function tombstoneStamp(at) {
    const value = Number(at);
    return typeof at !== 'boolean' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * A stamp for a removal or an add that is later than every stamp it follows: now, or one past the latest.
 *
 * A merge settles a tie between an entry and its tombstone in the entry's favor, so a writer that removes
 * an entry in the millisecond it was added (or adds one back in the millisecond it was removed) must not
 * stamp the two alike, or the fold would read the later act as the earlier one. A clock behind a stamp
 * another device wrote is stepped past it the same way.
 * @param {Iterable<*>} stamps - The stamps this act follows; any that are not times are ignored
 * @param {number} [now] - The clock; the server's, so a device with a wrong clock still stamps in step with the others
 * @returns {number} The stamp
 */
export function stampAfter(stamps, now = serverNow()) {
    let at = now;
    for (const stamp of stamps) {
        const value = tombstoneStamp(stamp);
        if (value !== null && value >= at) at = value + 1;
    }
    return at;
}

/**
 * Two tombstone maps as one: per id, the later removal.
 * @param {Object<string, number>|*} a - One side's map
 * @param {Object<string, number>|*} b - The other's
 * @returns {Object<string, number>} The union, unpruned
 */
export function unionTombstones(a, b) {
    const out = {};
    for (const map of [a, b]) {
        if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
        for (const [id, at] of Object.entries(map)) {
            const stamp = tombstoneStamp(at);
            if (stamp !== null && !(out[id] >= stamp)) out[id] = stamp;
        }
    }
    return out;
}

/**
 * A tombstone map held to its bounds, by its own stamps only (see the module header).
 * @param {Object<string, number>|*} map - Tombstones
 * @param {{cap?: number, maxAgeMs?: number}} [options] - Bounds
 * @returns {Object<string, number>} A new map, keys in a fixed order (newest first, then by id)
 */
export function pruneTombstones(map, { cap = 500, maxAgeMs = TOMBSTONE_MAX_AGE_MS } = {}) {
    const entries = Object.entries(unionTombstones(map, null));
    if (entries.length === 0) return {};
    entries.sort(([idA, atA], [idB, atB]) => atB - atA || (idA < idB ? -1 : idA > idB ? 1 : 0));
    const floor = entries[0][1] - maxAgeMs;
    const out = {};
    for (const [id, at] of entries.slice(0, Math.max(0, cap))) {
        if (at < floor) break;
        out[id] = at;
    }
    return out;
}

export default { TOMBSTONE_MAX_AGE_MS, tombstoneStamp, stampAfter, unionTombstones, pruneTombstones };
