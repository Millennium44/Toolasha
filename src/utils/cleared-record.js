/**
 * Records a Reset can empty, kept so the Reset survives a sync pull.
 *
 * A record that only ever gains entries folds by union, and a union cannot
 * express "the user threw this away". Emptying such a record locally is
 * therefore undone the moment anything merges: `sync-payload.js` hands the
 * fold the local copy and the remote one, only the pulling device merges, and
 * the peer's still-full copy wins — so an emptied record comes straight back,
 * and comes back to the device that emptied it on the next pull.
 *
 * Per-entry tombstones are the wrong shape for a button that clears the whole
 * record: there is nothing to name. What a whole-record clear has instead is a
 * moment. A single `clearedAt` epoch stored beside the entries, unioned as a
 * max, is enough for the fold to drop every entry recorded before it — and,
 * because it is compared against each entry's own timestamp, it leaves alone
 * the entries the other device recorded *after* the clear. That ordering
 * hazard is the reason the epoch is the right shape and a boolean is not.
 *
 * The stored shape is `{ clearedAt, entries }`. A bare array is what every one
 * of these records held before, and reads as an uncleared record.
 *
 * A Clear is stamped with {@link clearStamp}: the earlier of this device's clock and the server's, and an epoch more than
 * {@link CLEAR_FUTURE_TOLERANCE_MS} ahead of the server (a device whose clock ran fast, or an older build) is
 * clamped to the server's time the first time it is folded, as the dungeon run history does (`mergeClearEpochs`).
 * Otherwise a Clear made on a fast clock dropped every entry the other devices recorded until that time arrived,
 * and the later-wins fold could never lower it. Each device clamps a far-future epoch to the server time of its own
 * first sight of it, so two devices may hold the same Clear at slightly different instants, and keeps that instant
 * across reloads (a remembered clamp applies even once its raw epoch is in the past). Until this device's remembered
 * clamps are read no epoch drops anything: one already held here is kept as it is, one arriving is left out of what
 * the fold writes, so it is judged (with the mass-drop guard) by a later fold.
 */

import storage from '../core/storage.js';
import { serverNow, clockOffsetMs } from '../core/server-clock.js';

/** How far ahead of the server's clock a clear epoch may still be believed (as the dungeon history's) */
export const CLEAR_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

/** Where the far-future epochs already clamped are kept: device-local (the `toolasha_local_` prefix never syncs) */
export const CLEAR_CLAMP_KEY = 'toolasha_local_clearedRecordEpochClamps';

/** How many clamped epochs are remembered; the newest stay */
export const CLEAR_CLAMP_CAP = 8;

/**
 * The field of the {@link CLEAR_CLAMP_KEY} map that keeps this device's latest own Clear stamped before the server's
 * offset was known, so a reload floors entries from the moment the clamps are read (see {@link entryStamp}). Not a
 * number, so a build that predates it reads past it as an unusable epoch.
 */
const CLEAR_FLOOR_FIELD = 'floor';

/** Raw far-future epoch to the instant it was first clamped to */
const clearClamps = new Map();
let clampsLoaded = false;
let clampsLoading = null;
/** Clamps made here and not yet merged into the stored map; kept until a merge lands */
const unsavedClamps = new Map();
let clampsPersisting = false;
let clampRetryTimer = null;
/** An own Clear this page stamped on its own clock and has not yet merged into the stored map */
let unsavedFloor = 0;
/** How long a failed merge of the clamps waits before it is tried again */
const CLAMP_RETRY_MS = 5000;

/**
 * Put one clamp into a map; for an epoch already there the earlier instant stays. The clamp is the moment the epoch
 * is treated as, and a fold drops every entry up to it: the earlier of two keeps everything either tab kept, so a
 * merge can never be what deletes an entry another tab still shows.
 * @param {Map<number, number>} map
 * @param {number} raw - The epoch as stamped
 * @param {number} clamped - The instant it is treated as
 */
function mergeClamp(map, raw, clamped) {
    if (!(raw > 0) || !(clamped > 0)) return;
    const held = map.get(raw);
    if (held === undefined || clamped < held) map.set(raw, clamped);
}

/**
 * The newest {@link CLEAR_CLAMP_CAP} clamps of a map, by the instant they were made.
 * @param {Map<number, number>} map
 * @returns {Map<number, number>}
 */
function capClamps(map) {
    if (map.size <= CLEAR_CLAMP_CAP) return map;
    return new Map([...map].sort((a, b) => b[1] - a[1]).slice(0, CLEAR_CLAMP_CAP));
}

/** Fold a stored clamp map (any shape) into `into` */
function mergeStoredClamps(into, stored) {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return;
    for (const [raw, clamped] of Object.entries(stored)) {
        if (raw !== CLEAR_FLOOR_FIELD) mergeClamp(into, Number(raw), Number(clamped));
    }
}

/** The own-Clear floor a stored clamp map carries, 0 for none */
function storedFloor(stored) {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return 0;
    const floor = Number(stored[CLEAR_FLOOR_FIELD]);
    return floor > 0 ? floor : 0;
}

/** Replace the in-memory clamps with a capped copy of themselves */
function capMemory() {
    const capped = capClamps(clearClamps);
    if (capped === clearClamps) return;
    clearClamps.clear();
    for (const [raw, clamped] of capped) clearClamps.set(raw, clamped);
}

/**
 * Merge the clamps made here into the stored map in one transaction: another tab's clamps already there stay, and the
 * stored map is folded back into memory. Never this tab's snapshot over the stored map, which erased the clamps
 * another tab had made since this one read them. A merge that fails keeps the clamps in memory and is tried again.
 */
function persistClamps() {
    if (clampsPersisting || (unsavedClamps.size === 0 && unsavedFloor === 0)) return;
    clampsPersisting = true;
    const adding = new Map(unsavedClamps);
    const addingFloor = unsavedFloor;
    let merged = null;
    let mergedFloor = 0;
    const finish = (landed) => {
        clampsPersisting = false;
        if (landed) {
            for (const [raw, clamped] of adding) if (unsavedClamps.get(raw) === clamped) unsavedClamps.delete(raw);
            if (unsavedFloor === addingFloor) unsavedFloor = 0;
            // Another tab's own Clear, merged here, floors this tab's entries too
            if (mergedFloor > heldClear) heldClear = mergedFloor;
            for (const [raw, clamped] of merged) mergeClamp(clearClamps, raw, clamped);
            capMemory();
            persistClamps();
        } else if (!clampRetryTimer) {
            clampRetryTimer = setTimeout(() => {
                clampRetryTimer = null;
                persistClamps();
            }, CLAMP_RETRY_MS);
        }
    };
    Promise.resolve()
        .then(() => {
            if (typeof storage.update !== 'function') return null;
            return storage.update(
                CLEAR_CLAMP_KEY,
                (current) => {
                    const next = new Map();
                    mergeStoredClamps(next, current);
                    for (const [raw, clamped] of adding) mergeClamp(next, raw, clamped);
                    merged = capClamps(next);
                    mergedFloor = Math.max(storedFloor(current), addingFloor);
                    const out = Object.fromEntries(merged);
                    if (mergedFloor > 0) out[CLEAR_FLOOR_FIELD] = mergedFloor;
                    return out;
                },
                'settings'
            );
        })
        .then((result) => {
            if (!result || !merged) console.warn('[ClearedRecord] Could not keep the epoch clamp; trying again');
            finish(Boolean(result && merged));
        })
        .catch((error) => {
            console.warn('[ClearedRecord] Could not keep the epoch clamp:', error);
            finish(false);
        });
}

/**
 * Load the remembered clamps from this device, once per page. Started at module load, and awaited before every
 * clearable record's load ({@link withClearClamps}). Until they are read no epoch is judged: an epoch clamped before
 * a reload may have fallen behind the clock since, and read raw it would drop what was recorded after its clamp. So a
 * fold before the load drops nothing, keeps its own epoch and leaves the incoming one out (see {@link mergeClearable}).
 * @returns {Promise<void>}
 */
export function loadClearClamps() {
    if (clampsLoading) return clampsLoading;
    clampsLoading = (async () => {
        try {
            // Before storage is initialized `get` answers its default, which would pass for "nothing remembered"
            const probe =
                typeof storage.tryGet === 'function' ? await storage.tryGet(CLEAR_CLAMP_KEY, 'settings') : null;
            if (probe == null) {
                clampsLoading = null;
                return;
            }
            mergeStoredClamps(clearClamps, probe.found ? probe.value : null);
            capMemory();
            // A Clear stamped on this device's own clock before a reload: entries stamped from here on are held
            // above it, before any record carrying it has been read
            const floor = storedFloor(probe.found ? probe.value : null);
            if (floor > heldClear) heldClear = floor;
            clampsLoaded = true;
        } catch (error) {
            console.warn('[ClearedRecord] Could not read the remembered epoch clamps:', error);
            clampsLoading = null;
        }
    })();
    return clampsLoading;
}

/**
 * Forget the in-memory clamps (tests); `loaded: false` is the state before the stored ones are read.
 * @param {{loaded?: boolean}} [options]
 */
export function resetClearClamps({ loaded = true } = {}) {
    clearClamps.clear();
    unsavedClamps.clear();
    clearTimeout(clampRetryTimer);
    clampRetryTimer = null;
    clampsPersisting = false;
    unsavedFloor = 0;
    clampsLoaded = loaded;
    clampsLoading = loaded ? Promise.resolve() : null;
}

/**
 * Have a clearable record read the remembered clamps before every load, so the folds its load and its saves run
 * judge every epoch. A fold that still meets them unread (a sync pull first thing) is safe as well, only slower to
 * take a Clear.
 * @param {Object} record - From `createPersistedRecord`
 * @returns {Object} The same record
 */
export function withClearClamps(record) {
    const { load } = record;
    record.load = async (...args) => {
        if (!clampsLoaded) await loadClearClamps();
        return load(...args);
    };
    return record;
}

/** The latest Clear stamped on this device: entries recorded after it are never stamped before it, see `entryStamp` */
let lastOwnClear = 0;
/** The last stamp `entryStamp` held at a Clear, so the next one is later */
let lastHeld = 0;
/** The latest clear epoch any record read here carried: a Clear made before a reload, or in another tab */
let heldClear = 0;

/**
 * The moment to stamp a Clear with: the earlier of this device's clock and the server's. Entries are stamped with
 * {@link entryStamp} (the server's clock), so a Clear stamped ahead of the server (a fast device that has not learned
 * the offset yet) dropped every other device's entries until that time arrived. The earlier of the two does not drop
 * them; the price is mild: an entry another device recorded just before the Clear can come back.
 * @returns {number} Epoch milliseconds
 */
export function clearStamp() {
    const stamp = Math.min(Date.now(), serverNow());
    if (stamp > lastOwnClear) lastOwnClear = stamp;
    // Before the offset is known the stamp may be ahead of the server. Kept on this device, so a reload floors
    // entries from the moment the clamps are read, not only once a record carrying this Clear has been read
    if (clockOffsetMs() === null && stamp > unsavedFloor) {
        unsavedFloor = stamp;
        persistClamps();
    }
    return stamp;
}

/**
 * The moment to stamp an entry a Clear is compared against: the server's clock, and never before a Clear this device
 * stamped, any record it has read carries, or this device kept from an own Clear before a reload (so a reload, or another tab, keeps the floor). A device pressing Clear before it has learned the server's offset stamps it on its own, fast, clock;
 * once the offset is learned `serverNow()` is behind that Clear, and the entries recorded after it would be dropped by
 * it. Held at the Clear, they are kept. Only a Clear within {@link CLEAR_FUTURE_TOLERANCE_MS} of the server holds
 * entries up: a farther one is clamped to the server's time on its first fold, and pinning entries to it would put
 * them far ahead. The price is mild: such an entry survives a later Clear of another device by up to that long.
 * @param {number} [at] - The stamp to hold, default the server's now
 * @returns {number} Epoch milliseconds
 */
export function entryStamp(at = serverNow()) {
    const latest = Math.max(lastOwnClear, heldClear);
    const floor = latest > 0 && latest <= serverNow() + CLEAR_FUTURE_TOLERANCE_MS ? latest + 1 : 0;
    if (at >= floor) return at;
    // Held at the Clear: each stamp one past the last, so records keyed by their stamp (a room by run and start, a
    // check by its time) keep distinct entries, in order. Held across every record, since a Clear anywhere only
    // ever moves entries later, which is the mild side
    lastHeld = Math.max(floor, lastHeld + 1);
    return lastHeld;
}

/** Forget the Clear this device stamped (tests, and nothing else) */
export function resetOwnClear() {
    lastOwnClear = 0;
    lastHeld = 0;
    heldClear = 0;
}

/**
 * A clear epoch on the server's clock: as stored, unless it is further ahead of the server than the tolerance,
 * when it is the server's time it was first seen at (and always that same instant after).
 * @param {*} value - A stored or downloaded epoch
 * @returns {number} The epoch, 0 when unusable or not yet judged
 */
export function clampClearEpoch(value) {
    const epoch = Number(value) || 0;
    if (epoch <= 0) return 0;
    // Not yet read: any epoch may be one clamped before a reload, whose raw value is behind the clock by now
    if (!clampsLoaded) {
        loadClearClamps();
        return 0;
    }
    // Once clamped, always the same instant, even after its raw time has passed: re-clamping to a later "now", or
    // believing the raw value, would walk the clear over entries recorded since
    const seen = clearClamps.get(epoch);
    if (seen !== undefined) return seen;
    // Until the server's time is known a fast clock cannot be told from a recent clear: nothing is lowered
    if (clockOffsetMs() === null) return epoch;
    const now = serverNow();
    if (epoch <= now + CLEAR_FUTURE_TOLERANCE_MS) return epoch;
    clearClamps.set(epoch, now);
    capMemory();
    unsavedClamps.set(epoch, now);
    persistClamps();
    return now;
}

/**
 * How many entries one fold may drop on a clear the local side does not hold.
 *
 * The mass-delete refusal from `custom-tabs-data.js`, in epoch form: a fold
 * must never be the thing that empties a record the user did not just clear.
 * The clear arrives from a store or a peer that may be wrong about it, and a
 * hundred-odd sessions of history disappearing during a pull is worse than a
 * Reset that has to be pressed again on this device — the clear still stands
 * where it was pressed, because that side holds the epoch and is exempt.
 *
 * A hundred is above the whole capacity of the small ring-capped records this
 * wraps (the replay check keeps 24 observations and 8 checks), so for those the
 * refusal cannot fire and the clear always lands: those records are a handful
 * of rows about recent runs, and losing them to a button pressed on another
 * device is the outcome the user asked for. It is below the labyrinth fight
 * pool's cap of a thousand, which is the record worth protecting — it is
 * passively accumulated over many runs and cannot be rebuilt on demand.
 */
export const CLEAR_FOLD_LIMIT = 100;

/**
 * The entries of a record in either shape.
 * @param {*} value - A stored record, or the bare array it used to be
 * @returns {Array<Object>} The entries, empty when there are none
 */
export function entriesOf(value) {
    if (Array.isArray(value)) return value;
    return Array.isArray(value?.entries) ? value.entries : [];
}

/**
 * When a record was last cleared.
 * @param {*} value - A stored record, or the bare array it used to be
 * @returns {number} Epoch milliseconds, or 0 for a record no clear has touched
 */
export function clearedAtOf(value) {
    if (Array.isArray(value)) return 0;
    const at = Number(value?.clearedAt) || 0;
    // Every record read here (a load folds the stored one, a save folds again) tells the floor of `entryStamp` about
    // the Clear it carries: the floor must not live only in the page that pressed Clear
    if (at > heldClear) heldClear = at;
    return at;
}

/**
 * A record in the stored shape.
 * @param {Array<Object>} [entries] - The entries
 * @param {number} [clearedAt] - The clear epoch to carry
 * @returns {{clearedAt: number, entries: Array<Object>}}
 */
export function clearedRecord(entries = [], clearedAt = 0) {
    return { clearedAt: Number(clearedAt) || 0, entries: Array.isArray(entries) ? entries : [] };
}

/**
 * Wrap a list fold so a whole-record clear survives it.
 *
 * The union runs exactly as it did; what is new is that entries older than the
 * newer of the two clear epochs are dropped afterwards, and the epoch is
 * carried on the result so the next fold — on this device or another — knows
 * about the clear too.
 *
 * `base` must be **this device's** copy and `fresh` the other one. Both callers
 * are that way round: `persisted-record.js` folds the stored copy under memory,
 * and a sync pull folds the local base under the remote copy. It is what the
 * refusal tests — a clear the local side already holds is one this device made
 * or already took, and always applies.
 *
 * @param {Function} merge - The existing `(base, fresh) => Array` union
 * @param {Function} timeOf - `(entry) => number`, when the entry was recorded
 * @param {Object} [options]
 * @param {number} [options.limit] - See {@link CLEAR_FOLD_LIMIT}
 * @param {string} [options.label] - Named in the refusal warning
 * @returns {Function} `(base, fresh) => {clearedAt, entries}`
 */
export function mergeClearable(merge, timeOf, { limit = CLEAR_FOLD_LIMIT, label = 'record' } = {}) {
    return (base, fresh) => {
        // On the server's clock: a fast device's epoch is clamped (see the module header)
        const rawOurs = clearedAtOf(base);
        const rawTheirs = clearedAtOf(fresh);
        const ours = clampClearEpoch(rawOurs);
        const theirs = clampClearEpoch(rawTheirs);
        // An epoch not judged yet (the remembered clamps are still being read) drops nothing in this fold. Our own
        // is kept in what the fold writes, so a Clear held here is not erased: the next fold judges it. Theirs is
        // not admitted: kept, it would come back as ours next fold and skip the guard below against a clear this
        // device did not make. It is judged, guard and all, at the next fold that brings it after the clamps load
        const unjudged = (raw, clamped) => (clamped === 0 && raw > 0 ? raw : 0);
        const deferred = unjudged(rawOurs, ours);
        const merged = merge(entriesOf(base), entriesOf(fresh)) || [];

        const apply = (at) => (at > 0 ? merged.filter((entry) => (Number(timeOf(entry)) || 0) > at) : merged);
        const newest = Math.max(ours, theirs);
        const kept = apply(newest);

        // Held back rather than half-applied: the epoch is not carried either,
        // so the next fold does not silently finish what this one refused.
        if (ours < theirs && merged.length - kept.length > limit) {
            console.warn(
                `[ClearedRecord] Refusing a fold that would drop ${merged.length - kept.length} ${label} entries ` +
                    'at once on a clear this device did not make; every entry is kept. Reset here to clear them.'
            );
            return clearedRecord(apply(ours), Math.max(ours, unjudged(rawOurs, ours)));
        }
        return clearedRecord(kept, Math.max(newest, deferred));
    };
}

/**
 * Empty a persisted record and stamp the clear on it.
 *
 * What `record.clear()` does, plus the epoch — which is the whole difference
 * between a Reset that holds and one a peer restores on the next pull.
 *
 * @param {Object} record - From `createPersistedRecord`
 * @param {number} [clearedAt] - The moment to stamp; injectable for tests
 * @param {Function} [shape=clearedRecord] - How the owner shapes its stored
 *   value, `(entries, clearedAt) => value`. A store that stamps a format marker
 *   on every write has to stamp this one too, or a Reset leaves the pool
 *   unmarked until the next ordinary save.
 * @returns {Promise<boolean>} Whether the write landed
 */
export function clearRecord(record, clearedAt = clearStamp(), shape = clearedRecord) {
    record.set(shape([], clearedAt));
    return record.save({ overwrite: true });
}

// Read as early as possible, so a sync pull right after a reload finds them
loadClearClamps();
