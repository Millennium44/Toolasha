/**
 * A record that lives in IndexedDB and cannot be wiped by a bad read.
 *
 * Most of this codebase keeps its history the same way: load the whole record
 * into memory at start-up, mutate it on events, write the whole thing back.
 * That shape has one failure that looks like nothing until the data is gone —
 * a read that could not be made (connection dropped, transaction failed) comes
 * back as the default value, the module takes that for an empty record, and
 * the next event writes the emptiness over everything that was stored. Two
 * tabs on the same character do a slower version of the same thing to each
 * other, each overwriting with its own memory.
 *
 * This helper owns the load/save discipline so a feature need not rediscover
 * it:
 *
 * - **Load** probes with `storage.tryGet`, which tells "absent" from "could
 *   not read". On an unreadable probe the in-memory record stands untouched;
 *   on a readable one the stored record is folded under memory (memory wins
 *   per key), so anything recorded before the load finished is kept.
 * - **Save** re-probes, folds stored under memory, writes the fold — and is
 *   skipped outright when the probe is unreadable. No blind overwrites.
 * - **Saves are serialized**, so two interleaved probe-merge-writes cannot
 *   each miss the other's entries — and coalesced: while one save is running
 *   and another already waits, further saves join the waiting one, which
 *   reads memory when it runs. A record written on every game event cannot
 *   build a backlog behind debounced writes.
 * - **Clear** is the one write allowed to lose entries, and says so.
 *
 * The merge is the record's own business: arrays of entries with ids, maps of
 * scalars, maps of sample series all fold differently. Three are provided
 * below and cover nearly every record in the codebase.
 *
 * Scoping: `scoped: true` (the default) keys the record per character through
 * `character-key.js`, including the one-time legacy adoption `readScoped`
 * performs; `scoped: false` uses the bare key for global records.
 *
 * `atomic: true` is for a record several tabs write. The probe-merge-write
 * above is two transactions: two tabs that both probe before either write
 * commits each write a fold that lacks the other's entries, and the later
 * write wins. An atomic record folds and writes inside one readwrite
 * transaction (`storage.update`), which IndexedDB serializes across every tab,
 * so each fold sees whatever the other tab committed. The coalescing window
 * `storage.set`'s debounce gave is kept by delaying the save itself
 * ({@link ATOMIC_DEFER_MS}, or the record's own `deferMs`): the fold runs when the write does, not when it
 * was asked for. Storage's flushes cannot see a delay that is not theirs, so a
 * hidden tab, a closing page, a sync flush and a character switch each land
 * the waiting save from here. A write that does not commit leaves the record
 * dirty and arms the delayed save again, backing off to
 * {@link ATOMIC_RETRY_MAX_MS} while the database keeps refusing.
 */

import storage from '../core/storage.js';
import { characterKey, readScoped } from './character-key.js';
import { onSyncPullApplied } from './sync-merge-registry.js';

/**
 * Record → handoff of its newest requested save, until that save has handed
 * its value to `storage.set()` (or given up). A handoff, not the whole save:
 * a debounced `set` settles only when its 3 s timer fires, and waiting on that
 * would hold every sync push for it — or indefinitely, while a restore holds
 * the timer.
 */
const pendingHandoffs = new Map();
/** Record → handoff of the save currently running, which waits on nothing else. */
const runningHandoffs = new Map();

/** How long an `atomic` record waits before it writes: the window `storage.set` debounces over */
const ATOMIC_DEFER_MS = 3000;
/** The longest an `atomic` record waits between retries of a write that did not commit */
const ATOMIC_RETRY_MAX_MS = 60_000;
/** How many times a departing character's failed write is tried again before it is given up */
const ATOMIC_DEPARTING_RETRIES = 5;

/**
 * Every `atomic` record. Their delay is their own rather than storage's, so
 * `storage.flushAll()` cannot see a save still waiting; the flushes that must
 * land one reach it through here.
 */
const atomicRecords = new Set();
let atomicLifecycleHooked = false;

/** Records that are not atomic and have a save asked for and not yet handed to storage */
const unhandedRecords = new Set();
let unhandedHooked = false;

/**
 * On a reload, Chromium lands nothing first opened at `pagehide`; what is opened at `beforeunload` does land. The
 * page may still stay (the unload can be called off), so only do here what a page that stays can live with.
 */
function onBeforeUnload(listener) {
    if (typeof window !== 'undefined') window.addEventListener?.('beforeunload', listener);
}

/**
 * A plain save waits its turn behind the one before it, which answers only when its debounced write lands, and a
 * page closed in that wait had never handed the newer save to storage. Write those as the page closes.
 */
function hookUnhanded() {
    if (unhandedHooked || typeof storage.onBeforeTeardown !== 'function') return;
    unhandedHooked = true;
    const write = () => {
        for (const record of unhandedRecords) record._writeUnhandedBeforeTeardown();
    };
    storage.onBeforeTeardown(write);
    onBeforeUnload(write);
}

/**
 * Every record that asked to be told of a sync pull (`onPulled`). One subscriber to the sync serves them
 * all; it is made when the first such record is created.
 */
const pulledRecords = new Set();
let pullHooked = false;

/** Subscribe to sync pulls once, on behalf of every record with an `onPulled`. */
function hookPulls() {
    if (pullHooked) return;
    pullHooked = true;
    onSyncPullApplied((written) => Promise.all([...pulledRecords].map((record) => record._pulled(written))));
}

/**
 * Land the waiting atomic saves when the tab is hidden (the last event a
 * discarded tab reliably gets, which is why the entrypoint flushes storage
 * then too) and when the page closes. The close is synchronous on purpose:
 * `storage.onBeforeTeardown` listeners run before the connection closes, and
 * only a transaction opened before their first `await` lands.
 */
function hookAtomicLifecycle() {
    if (atomicLifecycleHooked) return;
    atomicLifecycleHooked = true;
    if (typeof storage.onBeforeTeardown === 'function') {
        const write = () => {
            for (const record of atomicRecords) record._writeBeforeTeardown();
        };
        storage.onBeforeTeardown(write);
        // The close's own write, not `_releaseDeferred()`: that one awaits `prepare` before it opens its transaction
        onBeforeUnload(write);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState !== 'hidden') return;
            for (const record of atomicRecords) record._releaseDeferred();
        });
    }
}

/**
 * Wait until every persisted-record save requested so far has handed its
 * value to storage, so a following `storage.flushAll()` writes it.
 *
 * `storage.flushAll()` can only see a value after a record's read/merge step
 * has reached `storage.set()`. A sync fingerprint taken while that step is
 * still reading would omit the newest event entirely. Sync calls this first,
 * then drains storage's own debounce queue.
 *
 * A save queued behind another starts its read only once the one ahead has
 * written — it must see that write, or a clear followed by an add would read
 * the cleared rows back. So: wait for the running saves to hand off, land
 * them, then wait for the queued ones.
 *
 * @param {{countFailures?: boolean}} [options] - `countFailures: false` keeps the flush from spending
 *   storage's give-up budget on a value that cannot be written (a backup's flush)
 * @returns {Promise<void>}
 */
export async function flushPersistedRecords({ countFailures = true } = {}) {
    // An atomic record's delayed save has not asked storage for anything yet
    for (const record of atomicRecords) record._releaseDeferred();
    // A departing write waiting out a back-off (a character switch whose write failed) is in no record's
    // memory any more; a backup or sync taken now would miss that character's last write
    const departing = Array.from(atomicRecords, (record) => record._landDeparting());
    await Promise.allSettled(departing);
    if (pendingHandoffs.size === 0) return;
    await Promise.allSettled(Array.from(runningHandoffs.values()));
    await storage.flushAll?.({ countFailures });
    await Promise.allSettled(Array.from(pendingHandoffs.values()));
}

/** @returns {number} Pending record count; test-only diagnostic. */
export function _pendingRecordCountForTests() {
    return pendingHandoffs.size;
}

/**
 * Merge for arrays of entries that carry an identity: the union, keyed by
 * `idOf`, with memory's copy winning for an id both sides have. Order follows
 * `sort` when given, else stored-then-new.
 *
 * A caller that caps the merged pool by age — `slice(-N)` for oldest-first,
 * `slice(0, N)` for newest-first — MUST pass `sort`. Stored-then-new looks
 * age-ordered on one device and is not one across two: a device that has been
 * offline contributes entries older than everything stored, on the new side,
 * and an untimed cap then keeps those and evicts newer ones.
 * @param {(entry: *) => *} idOf - Identity of an entry; entries whose id is null/undefined are dropped
 * @param {(a: *, b: *) => number} [sort] - Final ordering; required when the caller caps by age
 * @returns {(stored: Array, memory: Array) => Array}
 */
export function mergeById(idOf, sort = null) {
    return (stored, memory) => {
        const byId = new Map();
        for (const entry of Array.isArray(stored) ? stored : []) {
            const id = entry == null ? null : idOf(entry);
            if (id !== null && id !== undefined) byId.set(id, entry);
        }
        for (const entry of Array.isArray(memory) ? memory : []) {
            const id = entry == null ? null : idOf(entry);
            if (id !== null && id !== undefined) byId.set(id, entry);
        }
        const merged = [...byId.values()];
        return sort ? merged.sort(sort) : merged;
    };
}

/**
 * Merge for a plain object of values: stored keys memory does not have are
 * kept, memory's value wins wherever both have the key.
 * @returns {(stored: Object, memory: Object) => Object}
 */
export function mergeMaps() {
    return (stored, memory) => ({
        ...(stored && typeof stored === 'object' ? stored : {}),
        ...(memory && typeof memory === 'object' ? memory : {}),
    });
}

/**
 * Merge for a map of sample series (`name → [sample, …]`): per name, the union
 * of samples keyed by `keyOf` (typically the timestamp), memory winning on a
 * clash, ordered by `sort` when given.
 * @param {(sample: *) => *} keyOf - Identity of one sample within a series
 * @param {(a: *, b: *) => number} [sort] - Ordering within a series
 * @returns {(stored: Object, memory: Object) => Object}
 */
export function mergeSeriesMaps(keyOf, sort = null) {
    const mergeSeries = mergeById(keyOf, sort);
    return (stored, memory) => {
        const out = {};
        const names = new Set([
            ...Object.keys(stored && typeof stored === 'object' ? stored : {}),
            ...Object.keys(memory && typeof memory === 'object' ? memory : {}),
        ]);
        for (const name of names) out[name] = mergeSeries(stored?.[name], memory?.[name]);
        return out;
    };
}

/** A plain object: not an array, a date, or null */
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

/**
 * Deep equality for stored values: plain objects, arrays, dates and scalars. A key whose value is
 * undefined counts as absent, as it does once the value has been stored.
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
function valuesEqual(a, b) {
    if (Object.is(a, b)) return true;
    if (a instanceof Date || b instanceof Date) {
        return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
    }
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => valuesEqual(v, b[i]));
    }
    const keysA = Object.keys(a).filter((key) => a[key] !== undefined);
    const keysB = Object.keys(b).filter((key) => b[key] !== undefined);
    return keysA.length === keysB.length && keysA.every((key) => valuesEqual(a[key], b[key]));
}

/**
 * A copy of a value that later edits cannot reach, boxed so a value that cannot be copied is told apart
 * from an absent one.
 * @param {*} value
 * @returns {{value: *}|null} null when the value cannot be copied
 */
function snapshotOf(value) {
    try {
        return { value: structuredClone(value) };
    } catch {
        return null;
    }
}

/**
 * Three-way merge of a stored value and this tab's held one, against the value both started from.
 *
 * What this tab changed since `base` is written; what it left alone is whatever is stored now — so
 * another tab's addition survives, and so does its removal. A removal this tab made stays removed even
 * if the stored copy still has the item. Where both changed the same thing, the held value wins. Objects
 * merge key by key. Arrays merge by element identity when `idOf` is given (an element only one side
 * changed follows that side; the held order is kept and the other tab's additions follow it; one side's
 * edit outlives the other's removal of that element, in either direction, because a row brought back
 * costs one click and a row lost is gone); without `idOf` an array both tabs changed is taken whole from
 * the held side, which can drop the other tab's edit to it.
 *
 * @param {*} base - What this tab's own view held the last time it read or saved
 * @param {*} stored - What is stored now
 * @param {*} held - What this tab holds
 * @param {Object} [options]
 * @param {(element: *) => *} [options.idOf] - Identity of an array element; null/undefined means none
 * @param {(path: string[]) => boolean} [options.unit] - Whether the object at `path` (the keys from the root)
 *   is one thing whose fields only make sense together (a goal's level and the cost worked out for it): a unit
 *   this tab changed is written whole, one it left alone follows what is stored, and its fields are never
 *   mixed from two tabs
 * @param {boolean} [options.keepUnidentified=true] - Whether a stored element with no identity is kept
 *   (unless the held side has an equal one). A list whose load gives every element an identity of its
 *   own, so that the held copy of a stored element is no longer equal to it, sets this false: the held
 *   copy stands for it, and keeping both would add one more on every save
 * @param {string[]} [path] - Where `held` sits in the record, for `options.unit`; callers leave it out
 * @returns {*} The merged value; undefined means the value should not exist
 */
export function mergeThreeWay(base, stored, held, options = {}, path = []) {
    if (valuesEqual(held, base)) return stored;
    if (valuesEqual(stored, base) || valuesEqual(stored, held)) return held;
    if (isPlainObject(held) && isPlainObject(stored)) {
        if (typeof options.unit === 'function' && options.unit(path)) return held;
        const from = isPlainObject(base) ? base : {};
        const out = {};
        for (const key of new Set([...Object.keys(from), ...Object.keys(stored), ...Object.keys(held)])) {
            const merged = mergeThreeWay(from[key], stored[key], held[key], options, [...path, key]);
            if (merged !== undefined) out[key] = merged;
        }
        return out;
    }
    if (Array.isArray(held) && Array.isArray(stored) && typeof options.idOf === 'function') {
        return mergeKeyedArrays(Array.isArray(base) ? base : [], stored, held, options);
    }
    return held;
}

/**
 * The array half of {@link mergeThreeWay}: elements matched by `idOf`, held order first.
 * @param {Array} base
 * @param {Array} stored
 * @param {Array} held
 * @param {{idOf: (element: *) => *}} options
 * @returns {Array}
 */
function mergeKeyedArrays(base, stored, held, options) {
    const index = (list) => {
        const byId = new Map();
        for (const element of list) {
            const id = element == null ? null : options.idOf(element);
            if (id !== null && id !== undefined && !byId.has(id)) byId.set(id, element);
        }
        return byId;
    };
    const baseById = index(base);
    const storedById = index(stored);
    const heldById = index(held);
    const out = [];
    for (const element of held) {
        const id = element == null ? null : options.idOf(element);
        if (id === null || id === undefined) {
            out.push(element);
            continue;
        }
        if (!baseById.has(id)) {
            // Added here, or added in both tabs
            out.push(storedById.has(id) ? mergeThreeWay(undefined, storedById.get(id), element, options) : element);
        } else if (!storedById.has(id)) {
            // The other tab removed it: that stands unless this tab changed it since
            if (!valuesEqual(element, baseById.get(id))) out.push(element);
        } else {
            out.push(mergeThreeWay(baseById.get(id), storedById.get(id), element, options));
        }
    }
    for (const element of stored) {
        const id = element == null ? null : options.idOf(element);
        if (id === null || id === undefined) {
            if (options.keepUnidentified !== false && !held.some((own) => valuesEqual(own, element))) out.push(element);
        } else if (!heldById.has(id) && (!baseById.has(id) || !valuesEqual(element, baseById.get(id)))) {
            // Added by the other tab, or changed there since. One this tab removed that nobody changed is in
            // base as it is here, and stays removed
            out.push(element);
        }
    }
    return out;
}

/**
 * Create a persisted record.
 *
 * @param {Object} options
 * @param {string} options.base - The storage key (scoped) or bare key (unscoped)
 * @param {string} [options.store='settings'] - Object store name
 * @param {() => *} options.empty - Produces a fresh empty record (`() => []`, `() => ({})`)
 * @param {(stored: *, memory: *) => *} options.merge - Folds the stored record under memory
 * @param {boolean} [options.scoped=true] - Per-character key via character-key.js
 * @param {'adopt'|'discard'} [options.migrate='adopt'] - Legacy-adoption mode for scoped reads
 * @param {boolean} [options.immediate=false] - Write without debouncing
 * @param {string} [options.label='PersistedRecord'] - Log prefix
 * @param {() => Promise<*>} [options.prepare] - Run after every readable probe and before the
 *   merge it feeds, for a merge that needs something else read fresh first (another key's
 *   tombstones, say). Resolving `false` says that read could not be made, and stands the load
 *   or save down exactly as an unreadable probe does; a reset during it does the same.
 * @param {boolean} [options.atomic=false] - Fold and write in one `storage.update` transaction,
 *   delayed by `deferMs` unless `immediate` (see the module header)
 * @param {number} [options.deferMs=3000] - Atomic records only: how long a save waits for others to join it,
 *   counted from the first (later ones do not restart it). A browser that dies without closing the page loses up
 *   to this much, so raise it only for a large record of small losses. Retries of a failed write do not use it
 * @param {(record: Object) => (void|Promise<void>)} [options.onPulled] - Called after a sync pull has
 *   written this record's key under a running page and the record has been loaded, so the owner can
 *   take the pulled data in. Not called for a pull of another character's key, nor before the first
 *   readable load (the load will read it). The owner does `set(derived)` then `load()` then adopts
 *   `get()` — a bare `load()` then `get()` drops unsaved in-memory changes, since the stored record is
 *   folded UNDER memory and `get()` hands back whichever copy the owner last `set` — and guards its own
 *   character and generation across the await. Never `load({authoritative: true})`: that prefers stored
 *   over what the page holds. A throw is logged and swallowed.
 * @param {(stored: *, memory: *) => *} [options.mergeAfterReset] - The fold for an atomic write a
 *   `reset()` overtook: it lands the departing record under the departing key, so it must not
 *   touch state the arriving record owns. Defaults to `merge`
 * @param {(value: *) => void} [options.onCommitted] - Atomic records only: called with a shallow copy of
 *   what an atomic write of the current generation put down, once its transaction has committed (its own
 *   keys as they were; nested objects are shared and may have moved on). Never for a write that failed or
 *   that a `reset()` overtook, so the owner can treat the value as what is stored
 * @param {(stored: *, memory: *) => *} [options.mergeBeforeTeardown] - The fold for the atomic write the
 *   page-close hook lands. It runs without `prepare` (nothing can be awaited then), so a merge that relies
 *   on what `prepare` reads names a fold that does without it. Defaults to `merge`
 * @returns {Object} The record handle — see methods below
 */
export function createPersistedRecord({
    base,
    store = 'settings',
    empty,
    merge,
    scoped = true,
    migrate = 'adopt',
    immediate = false,
    label = 'PersistedRecord',
    prepare = null,
    atomic = false,
    deferMs = ATOMIC_DEFER_MS,
    mergeAfterReset = null,
    onPulled = null,
    onCommitted = null,
    mergeBeforeTeardown = null,
}) {
    if (typeof empty !== 'function') throw new Error(`[${label}] createPersistedRecord needs an empty() factory`);
    if (typeof merge !== 'function') throw new Error(`[${label}] createPersistedRecord needs a merge(stored, memory)`);

    let memory = empty();
    let loaded = false;
    /**
     * Bumped every time something replaces the in-memory record. An
     * `authoritative` load compares it across its own probe to tell "nothing
     * touched this while I was reading" from "an edit landed mid-load".
     */
    let memoryVersion = 0;
    let saveChain = Promise.resolve();
    let saving = false;
    /** The merge-save waiting behind the running one, which later saves join */
    let waitingSave = null;
    /** What that waiting save was asked for: `{askedIn, key}`, so a save asked for after a switch never joins it */
    let waitingMeta = null;
    /**
     * Plain (not atomic, not overwrite) saves asked for and not yet handed to storage, each
     * `{askedIn, key, snapshot}`. A `reset()` copies memory into those of the departing generation, so a save that
     * runs after a character switch writes the departing character's record under the departing key.
     */
    const queuedSaves = new Set();
    /**
     * Bumped by `reset()`. A load or save that started before a reset finds
     * the number changed when its probe returns and stands down: otherwise a
     * save in flight across a character switch would fold the departing
     * character's stored record into the arriving one's memory and write it
     * under the arriving one's key.
     */
    let generation = 0;

    const key = () => (scoped ? characterKey(base) : base);

    /**
     * The stored record as `{found, value}`, or null when it could not be read.
     * @returns {Promise<{found: boolean, value: *}|null>}
     */
    const probe = () => storage.tryGet(key(), store);

    /**
     * Whether saves take the one-transaction path. A storage without `update`
     * (a test double) gets the probe-and-write path instead.
     * @returns {boolean}
     */
    const isAtomic = () => atomic && typeof storage.update === 'function';
    const saveDelay = atomic && !immediate ? deferMs : 0;
    /** The delayed save that every save asked for meanwhile joins: `{promise, resolve, timer}` */
    let deferred = null;
    /** An atomic save has been asked for and its transaction not yet opened */
    let unwritten = false;
    /** The key that unwritten save was asked for under, which a reset must still write to */
    let unwrittenKey = null;
    /** The last write opened outside the save chain (page close, reset), for `flushed()` */
    let directWrite = Promise.resolve(true);
    /** Atomic writes that have failed in a row since the last one committed, for the retry back-off */
    let failedWrites = 0;
    /** Departing writes waiting out a back-off, which a page close must land at once */
    const departingRetries = new Set();
    /** Departing writes in flight, for `flushed()` */
    const departingWrites = [];

    /**
     * Arm the delayed save: every save asked for before it fires joins it.
     * @param {number} delayMs
     * @returns {Promise<boolean>} The delayed save's outcome
     */
    const armDeferred = (delayMs) => {
        let resolve;
        const promise = new Promise((r) => {
            resolve = r;
        });
        deferred = { promise, resolve, timer: setTimeout(() => record._releaseDeferred(), delayMs) };
        return promise;
    };

    /**
     * An atomic write that did not commit — aborted, timed out, refused — leaves
     * the record dirty and asks for the write again, backing off while the
     * database keeps refusing. A save already waiting carries memory anyway, so
     * none is armed then. A write a `reset()` overtook carries a record that has
     * left memory, so it is retried on its own (see `retryDeparting`).
     * @param {boolean} written - Whether the write committed
     * @param {string} writeKey - The key it was for
     * @param {number} askedIn - The generation it belongs to
     * @param {*} held - The record the write carried
     */
    const noteWriteOutcome = (written, writeKey, askedIn, held) => {
        if (written) {
            if (askedIn === generation) failedWrites = 0;
            return;
        }
        if (askedIn !== generation) {
            retryDeparting(writeKey, held, 1);
            return;
        }
        if (!unwritten) {
            unwritten = true;
            unwrittenKey = writeKey;
        }
        failedWrites += 1;
        if (deferred || waitingSave) return;
        armDeferred(Math.min(ATOMIC_RETRY_MAX_MS, ATOMIC_DEFER_MS * 2 ** (failedWrites - 1)));
    };

    /**
     * Write a departing record again after its write failed: a character switch
     * had already taken it out of memory, so nothing else would. Folded with
     * `mergeAfterReset` under the key it was asked for, backing off, a bounded
     * number of times.
     * @param {string} writeKey
     * @param {*} held
     * @param {number} attempt - 1 for the first retry
     */
    const retryDeparting = (writeKey, held, attempt) => {
        if (attempt > ATOMIC_DEPARTING_RETRIES) {
            console.error(`[${label}] ${base}: the departing character's last write could not be saved`);
            return;
        }
        const delay = Math.min(ATOMIC_RETRY_MAX_MS, ATOMIC_DEFER_MS * 2 ** (attempt - 1));
        const entry = { writeKey, held, attempt, timer: null };
        entry.timer = setTimeout(() => landDeparting(entry), delay);
        departingRetries.add(entry);
    };

    /**
     * Write one waiting departing retry now: stop its timer and open the
     * transaction. Synchronous up to `storage.update`, so the page-close hook
     * can use it; a failure schedules the next attempt.
     * @param {{writeKey: string, held: *, attempt: number, timer: *}} entry
     * @returns {Promise<boolean>} Whether it committed
     */
    const landDeparting = (entry) => {
        clearTimeout(entry.timer);
        if (!departingRetries.delete(entry)) return Promise.resolve(true);
        let outcome;
        try {
            outcome = storage.update(
                entry.writeKey,
                (current, found) =>
                    !found || current == null ? entry.held : (mergeAfterReset || merge)(current, entry.held),
                store
            );
        } catch (error) {
            outcome = Promise.reject(error);
        }
        const settled = Promise.resolve(outcome)
            .then(
                (result) => Boolean(result?.written),
                () => false
            )
            .then((written) => {
                if (!written) retryDeparting(entry.writeKey, entry.held, entry.attempt + 1);
                return written;
            });
        departingWrites.push(settled);
        settled.finally(() => {
            const at = departingWrites.indexOf(settled);
            if (at !== -1) departingWrites.splice(at, 1);
        });
        directWrite = settled;
        return settled;
    };

    /**
     * Open the read-merge-write transaction for memory as it is now.
     *
     * Synchronous up to `storage.update`'s first `await`, which comes after it
     * has opened the transaction whenever the connection is up — what a
     * page-close listener needs. The fold runs inside the transaction, against
     * whatever another tab committed before it. A `reset()` in between makes it
     * the departing record's write: folded with `mergeAfterReset`, and kept out
     * of the arriving record's memory. One that does not commit is retried (see
     * `noteWriteOutcome`).
     * @param {string} writeKey - The key, resolved by the caller
     * @param {number} askedIn - The generation this write belongs to
     * @param {Function} [liveMerge] - The fold for a write of the current generation (`merge`, or the
     *   page-close fold)
     * @returns {Promise<boolean>} Whether a write committed
     */
    const issueUpdate = (writeKey, askedIn, liveMerge = merge) => {
        const held = memory;
        unwritten = false;
        /** A copy of what the transaction puts down, taken as it is decided: memory can move on before commit */
        let putDown;
        const noted = (value) => {
            if (typeof onCommitted !== 'function') return value;
            if (Array.isArray(value)) putDown = value.slice();
            else putDown = value && typeof value === 'object' ? { ...value } : value;
            return value;
        };
        let outcome;
        try {
            outcome = storage.update(
                writeKey,
                (current, found) => {
                    if (!found || current == null) return noted(held);
                    const live = askedIn === generation;
                    const folded = (live ? liveMerge : mergeAfterReset || merge)(current, held);
                    if (live && memory === held) {
                        memory = folded;
                        memoryVersion += 1;
                    }
                    return noted(folded);
                },
                store
            );
        } catch (error) {
            outcome = Promise.reject(error);
        }
        return Promise.resolve(outcome)
            .then(
                (result) => Boolean(result?.written),
                (error) => {
                    console.error(`[${label}] Saving ${base} failed:`, error);
                    return false;
                }
            )
            .then((written) => {
                noteWriteOutcome(written, writeKey, askedIn, held);
                if (written && putDown !== undefined && askedIn === generation) {
                    try {
                        onCommitted(putDown);
                    } catch (error) {
                        console.error(`[${label}] Noting the committed ${base} failed:`, error);
                    }
                }
                return written;
            });
    };

    const record = {
        /** @returns {*} The in-memory record (live reference) */
        get() {
            return memory;
        },

        /**
         * Replace the in-memory record. Saves still merge what is stored
         * under it, so this never by itself discards stored entries.
         * @param {*} value - The new record
         */
        set(value) {
            memory = value == null ? empty() : value;
            memoryVersion += 1;
        },

        /**
         * Tell the owner a sync pull has written keys, when one of them is this record's.
         * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
         * @returns {Promise<void>}
         */
        async _pulled(written) {
            const keys = written?.[store];
            if (!loaded || typeof onPulled !== 'function' || !Array.isArray(keys) || !keys.includes(key())) return;
            try {
                await onPulled(record);
            } catch (error) {
                console.error(`[${label}] Taking in a sync pull of ${base} failed:`, error);
            }
        },

        /**
         * Stop listening for sync pulls. For an owner that discards a record handle (one made per character)
         * so it is not held by the pull registry for the life of the page. The record still works.
         */
        release() {
            pulledRecords.delete(record);
        },

        /**
         * The plain saves of a key that this record's current generation did not ask for: a character switch
         * overtook them (or another handle of the same key made them), and they have not landed or failed. A
         * load of the key reads disk without them.
         * @param {string} [forKey] - The storage key, default the current one
         * @returns {Promise<void>|null} Settles when every such save has; null when there is none
         * @private
         */
        _departingSettled(forKey = key()) {
            const open = [];
            for (const meta of openSavesByKey.get(`${store}:${forKey}`) || []) {
                if (meta.owner !== record || meta.askedIn !== generation) open.push(meta.done);
            }
            return open.length ? Promise.all(open).then(() => {}) : null;
        },

        /**
         * Land the departing saves of the current key, so a read that follows sees them. Each round flushes
         * storage's debounce queue (the departing copy is queued behind it, and a save waiting its turn queues
         * its own write only once the one before has landed), then gives the chain a turn. A save that fails or
         * is dropped still settles, and a bound ends a wait nothing can finish (a restore holding the queue).
         * @returns {Promise<boolean>} Whether none is left
         * @private
         */
        async _awaitDeparting() {
            const forKey = key();
            const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
            const startedWaiting = clock();
            // Time as well as rounds: a hidden tab runs a timer once a second or less, and a load must not
            // sit out fifty of them
            for (
                let round = 0;
                round < DEPARTING_WAIT_ROUNDS && clock() - startedWaiting < DEPARTING_WAIT_MS;
                round += 1
            ) {
                const pending = record._departingSettled(forKey);
                if (!pending) return true;
                try {
                    // A failed write stays queued without spending its give-up budget: every owner loops here at
                    // once on a switch, and one transient failure must not be what drops another feature's value
                    if (typeof storage.flushAll === 'function') await storage.flushAll({ countFailures: false });
                } catch (error) {
                    console.warn(`[${label}] Flushing before reading ${base} failed:`, error);
                }
                await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 0))]);
            }
            return !record._departingSettled(forKey);
        },

        /** @returns {number} Bumped whenever something replaces the in-memory record */
        _memoryVersion() {
            return memoryVersion;
        },

        /** @returns {boolean} Whether a readable load has completed */
        isLoaded() {
            return loaded;
        },

        /**
         * Load from storage. An unreadable probe leaves memory as it is — the
         * whole point — and reports `false`; a readable one folds the stored
         * record under memory and reports `true`.
         *
         * `authoritative` is for a caller that wants what is STORED rather than
         * what is stored folded under what it happens to be holding — a
         * re-read of the whole record, as a character switch or a panel reopen
         * wants. The naive way to get that is to blank memory before starting
         * the load, and that is a hole: the record is shared, so between the
         * blanking and the probe returning, anything else that saves is folding
         * against an empty record. So the discarding happens HERE, after the
         * probe, and only when nothing replaced the record while the read was
         * in flight — an edit that landed mid-load is still folded in, exactly
         * as an ordinary load would.
         * @param {Object} [options]
         * @param {boolean} [options.authoritative=false] - Prefer stored over held
         * @returns {Promise<boolean>} Whether storage could be read
         */
        async load({ authoritative = false } = {}) {
            const started = generation;
            const startedVersion = memoryVersion;
            try {
                const probed = await probe();
                if (probed === null) {
                    console.warn(`[${label}] ${base} could not be read; keeping the in-memory record`);
                    return false;
                }
                if (started !== generation) return false;
                let stored;
                if (probed.found) {
                    stored = probed.value;
                } else if (scoped) {
                    // A trustworthy "absent" — let readScoped do its one-time
                    // legacy adoption, which is the only other place the value
                    // could be
                    stored = await readScoped(base, store, null, { migrate });
                    if (started !== generation) return false;
                } else {
                    stored = null;
                }
                if (prepare) {
                    if ((await prepare()) === false) {
                        console.warn(`[${label}] ${base} not loaded: what its merge needs could not be read`);
                        return false;
                    }
                    if (started !== generation) return false;
                }
                const under = authoritative && memoryVersion === startedVersion ? empty() : memory;
                memory = stored == null ? merge(empty(), under) : merge(stored, under);
                memoryVersion += 1;
                loaded = true;
                return true;
            } catch (error) {
                console.error(`[${label}] Loading ${base} failed; keeping the in-memory record:`, error);
                return false;
            }
        },

        /**
         * Save to storage: probe, fold stored under memory, write the fold.
         * Skipped — memory kept, `false` returned — when the probe is
         * unreadable, because a blind overwrite is the accident this exists to
         * prevent. Serialized with every other save of this record, and
         * coalesced: a save asked for while one runs and another waits
         * returns the waiting one, since that will fold in the memory of the
         * moment it runs.
         *
         * An `atomic` record's save waits `deferMs` first (not
         * when `immediate`), and every save asked for meanwhile joins it.
         * @param {Object} [options]
         * @param {boolean} [options.overwrite=false] - Write memory as-is; for
         *   intentional removals only
         * @param {() => void} [options.onLanded] - For an `overwrite`: called when it commits, as `storage.set`'s
         * @returns {Promise<boolean>} Whether a write landed
         */
        save({ overwrite = false, onLanded } = {}) {
            if (overwrite || !isAtomic()) return record._queueSave({ overwrite, onLanded });
            if (!unwritten) unwrittenKey = key();
            unwritten = true;
            if (saveDelay === 0) return record._queueSave({ overwrite: false });
            return deferred ? deferred.promise : armDeferred(saveDelay);
        },

        /**
         * Land the departing character's write now: any retry waiting out its back-off, and the writes
         * already in flight. The same step `flushed()` takes, for a caller that flushes every record.
         * @returns {Promise<Array<boolean>>} Each departing write's outcome
         */
        _landDeparting() {
            if (!atomic) return Promise.resolve([]);
            for (const entry of Array.from(departingRetries)) landDeparting(entry);
            return Promise.all(departingWrites);
        },

        /** Start the delayed atomic save now, if one is waiting. */
        _releaseDeferred() {
            const waiting = deferred;
            if (!waiting) return;
            deferred = null;
            clearTimeout(waiting.timer);
            waiting.resolve(record._queueSave({ overwrite: false }));
        },

        /**
         * The page is closing: open the transaction for an unwritten atomic
         * save before the connection goes. There is no awaiting `prepare` now,
         * so the fold uses what memory holds.
         */
        _writeBeforeTeardown() {
            if (!isAtomic()) return;
            for (const entry of Array.from(departingRetries)) landDeparting(entry);
            if (!unwritten || !isAtomic()) return;
            const waiting = deferred;
            deferred = null;
            if (waiting) clearTimeout(waiting.timer);
            // Under the key it was asked for: the character id can have moved with no `reset()` yet
            directWrite = issueUpdate(unwrittenKey ?? key(), generation, mergeBeforeTeardown || merge);
            waiting?.resolve(directWrite);
        },

        /**
         * The page is closing: write each save storage has not been handed, this character's from memory and a
         * departed one's from the copy `reset()` kept, in a transaction opened now. A record whose merge needs an
         * awaited `prepare` cannot, unless it names a fold that does without.
         */
        _writeUnhandedBeforeTeardown() {
            if (typeof storage.update !== 'function') return;
            const written = new Set();
            for (const meta of queuedSaves) {
                const departed = meta.askedIn !== generation;
                if (departed && !meta.snapshot) continue;
                const value = departed ? meta.snapshot.value : memory;
                const fold = departed ? mergeAfterReset || merge : mergeBeforeTeardown || merge;
                if (written.has(value) || (prepare && !(departed ? mergeAfterReset : mergeBeforeTeardown))) continue;
                written.add(value);
                storage.update(
                    departed ? meta.snapshot.key : meta.key,
                    (current, found) => (!found || current == null ? value : fold(current, value)),
                    store
                );
            }
        },

        /**
         * A save left `queuedSaves`: nothing more to write for it at a page close.
         * @param {Object} meta
         * @private
         */
        _handed(meta) {
            queuedSaves.delete(meta);
            if (queuedSaves.size === 0) unhandedRecords.delete(record);
        },

        /**
         * One probe-merge-write — or, atomic, one `storage.update` — queued
         * behind the saves already asked for. See `save`.
         * @param {Object} [options]
         * @param {boolean} [options.overwrite=false] - As `save`
         * @param {() => void} [options.onLanded] - As `save`
         * @returns {Promise<boolean>} Whether a write landed
         * @private
         */
        _queueSave({ overwrite = false, onLanded } = {}) {
            // The key the save is for, resolved when it is asked for, never when it runs: a character id can move
            // before an owner resets the record (some reset only on their next access), and a save run then
            // folded the departing record into the arriving character's key. An atomic save belongs to the key
            // its first unwritten request was made under (`save`)
            const askedKey = isAtomic() && unwritten && unwrittenKey ? unwrittenKey : key();
            if (
                !overwrite &&
                saving &&
                waitingSave &&
                waitingMeta?.askedIn === generation &&
                waitingMeta.key === askedKey
            ) {
                return waitingSave;
            }
            /**
             * The generation the save was ASKED FOR in, not the one its queued
             * run happens to start in. An `overwrite` write takes no probe, so
             * the check below is the only thing between it and storage — and
             * `clear()` is precisely the write that is meant to lose entries.
             * A clear asked for on one character while another save is in
             * flight starts running only once that save settles, by which time
             * a switch can have landed: `reset()` has emptied memory and moved
             * the key, so the run wrote an empty record over the *arriving*
             * character's stored one.
             */
            const askedIn = generation;
            // A character id can move before its deferred switch listener calls
            // reset(). An overwrite belongs to the key it was requested for,
            // even while the record generation has not observed that switch.
            const overwriteKey = overwrite ? key() : null;
            const meta = { askedIn, key: askedKey, snapshot: undefined };
            if (!overwrite && !isAtomic()) {
                queuedSaves.add(meta);
                unhandedRecords.add(record);
                hookUnhanded();
                meta.owner = record;
                meta.done = new Promise((resolve) => {
                    meta.finish = resolve;
                });
                const slot = `${store}:${askedKey}`;
                if (!openSavesByKey.has(slot)) openSavesByKey.set(slot, new Set());
                openSavesByKey.get(slot).add(meta);
                meta.slot = slot;
            }
            let handOff;
            const handedOff = new Promise((resolve) => {
                handOff = resolve;
            });
            const run = async () => {
                runningHandoffs.set(record, handedOff);
                saving = true;
                if (waitingSave === promise) {
                    waitingSave = null;
                    waitingMeta = null;
                }
                const started = generation;
                // One key for the probe and the write both: the one the save was asked for
                const writeKey = overwrite ? (scoped ? characterKey(base) : base) : askedKey;
                try {
                    if (overwrite && (askedIn !== generation || writeKey !== overwriteKey)) return false;
                    // A switch landed between the request and the run. An atomic record's `reset()` already wrote
                    // it; a plain one writes the departing record `reset()` kept, under the departing key
                    if (!overwrite && started !== askedIn) return isAtomic() ? false : await writeDeparting();
                    if (!overwrite && isAtomic()) {
                        if (prepare) {
                            if ((await prepare()) === false) {
                                console.warn(`[${label}] ${base} not saved: what its merge needs could not be read`);
                                // Still dirty, and its timer is spent: ask again, as for a write that failed
                                if (started === generation) noteWriteOutcome(false, writeKey, started, memory);
                                return false;
                            }
                            if (started !== generation) return false;
                        }
                        const written = await issueUpdate(writeKey, started);
                        handOff();
                        return written;
                    }
                    if (!overwrite) {
                        const probed = await storage.tryGet(writeKey, store);
                        if (probed === null) {
                            console.warn(`[${label}] ${base} not saved: storage could not be read first`);
                            return false;
                        }
                        if (started !== generation) return await writeDeparting();
                        if (prepare && probed.found) {
                            if ((await prepare()) === false) {
                                console.warn(`[${label}] ${base} not saved: what its merge needs could not be read`);
                                return false;
                            }
                            if (started !== generation) return await writeDeparting();
                        }
                        if (probed.found) {
                            memory = merge(probed.value, memory);
                            memoryVersion += 1;
                        }
                    }
                    record._handed(meta);
                    // Resolved before the call: `set` queues the value synchronously
                    // when the database is open, ahead of any flush this wakes.
                    handOff();
                    // The fold rides with the value: the probe above is only as fresh as the moment it ran, and
                    // a debounced write can be held for a sync restore's whole window (storage holds timers that
                    // fire mid-restore, then flushes them at its end). Folding again inside the transaction that
                    // lands the write keeps what the restore wrote; an overwrite (clear) states its value outright.
                    return await storage.set(
                        writeKey,
                        memory,
                        store,
                        immediate,
                        // A merge that needs an awaited `prepare` cannot run inside a transaction
                        overwrite || prepare
                            ? { onLanded: overwrite ? onLanded : undefined }
                            : {
                                  fold: (stored, held) => (stored === undefined ? held : merge(stored, held)),
                                  keepFailed: true,
                              }
                    );
                } catch (error) {
                    console.error(`[${label}] Saving ${base} failed:`, error);
                    return false;
                } finally {
                    record._handed(meta);
                    if (meta.slot) {
                        const open = openSavesByKey.get(meta.slot);
                        open?.delete(meta);
                        if (open?.size === 0) openSavesByKey.delete(meta.slot);
                    }
                    meta.finish?.();
                    handOff();
                    if (runningHandoffs.get(record) === handedOff) runningHandoffs.delete(record);
                    saving = false;
                }
            };
            /**
             * Land the departing record a `reset()` kept for this save, under the key it was asked for, folded into
             * what is stored there (`mergeAfterReset`, else `merge`). Never touches memory, which is the arriving
             * character's by now. A record whose merge needs an awaited `prepare` and names no `mergeAfterReset`
             * cannot fold without it, and stands down as before.
             * @returns {Promise<boolean>} Whether a write landed
             */
            const writeDeparting = async () => {
                record._handed(meta);
                const box = meta.snapshot;
                if (box === undefined || (prepare && !mergeAfterReset)) return false;
                handOff();
                // Every save of the departing generation shares one copy per key, written once
                if (!box.landing) {
                    const fold = mergeAfterReset || merge;
                    box.landing = storage.set(box.key, box.value, store, immediate, {
                        fold: (stored, held) => (stored === undefined ? held : fold(stored, held)),
                        keepFailed: true,
                    });
                }
                return await box.landing;
            };
            const promise = saveChain.then(run, run);
            if (!overwrite) {
                waitingSave = promise;
                waitingMeta = meta;
            }
            saveChain = promise;
            // Registered at request time, before `run` reaches its first await,
            // so a sync flush sees a save still waiting to read/merge. A newer
            // save owns the slot immediately; an older one handing off must not
            // unregister it.
            pendingHandoffs.set(record, handedOff);
            handedOff.then(() => {
                if (pendingHandoffs.get(record) === handedOff) pendingHandoffs.delete(record);
            });
            return promise;
        },

        /**
         * Mutate the in-memory record and save. `fn` may mutate in place, or
         * return a replacement record (an object or array). Scalar returns —
         * `Array.prototype.push`'s new length, say — are ignored, so a bare
         * `(log) => log.push(entry)` does what it looks like.
         * @param {(current: *) => *} fn - The mutation
         * @returns {Promise<boolean>} Whether the save landed
         */
        async update(fn) {
            const next = fn(memory);
            if (next !== null && typeof next === 'object') memory = next;
            return record.save();
        },

        /**
         * Empty the record, in memory and in storage — the one write that is
         * meant to lose entries.
         * @returns {Promise<boolean>} Whether the write landed
         */
        async clear() {
            memory = empty();
            memoryVersion += 1;
            return record.save({ overwrite: true });
        },

        /**
         * Forget the in-memory record without touching storage — for a
         * character switch, before the next load reads the other character's
         * key. Nothing is written — except by an `atomic` record holding a
         * save it has not written yet, which writes it now, under the key it
         * was asked for under, rather than lose the departing record's last
         * changes to its own delay. A plain record's save that was asked for
         * and has not reached storage yet keeps a copy of the departing record,
         * and writes it under the departing key when its turn comes.
         */
        reset() {
            if (unwritten && isAtomic()) {
                const waiting = deferred;
                deferred = null;
                if (waiting) clearTimeout(waiting.timer);
                directWrite = issueUpdate(unwrittenKey ?? key(), generation);
                waiting?.resolve(directWrite);
            }
            // A plain save asked for and not yet handed to storage keeps the departing record, as it stands now,
            // for its own key (`writeDeparting`): the switch must neither drop it nor file it under the arriving key
            /** key -> the one copy of the departing record every queued save for that key writes */
            const boxes = new Map();
            for (const meta of queuedSaves) {
                if (meta.askedIn !== generation || meta.snapshot !== undefined) continue;
                if (!boxes.has(meta.key)) {
                    const copy = snapshotOf(memory);
                    boxes.set(meta.key, { key: meta.key, value: copy ? copy.value : memory, landing: null });
                }
                meta.snapshot = boxes.get(meta.key);
            }
            memory = empty();
            memoryVersion += 1;
            loaded = false;
            generation += 1;
        },

        /**
         * Start a delayed save now, and wait for every write asked for so far.
         * @returns {Promise<*>} The pending saves, for tests and shutdown
         */
        flushed() {
            if (!atomic) return saveChain;
            record._releaseDeferred();
            for (const entry of Array.from(departingRetries)) landDeparting(entry);
            return Promise.all([saveChain, directWrite, ...departingWrites]).then(([chained]) => chained);
        },
    };

    if (typeof onPulled === 'function') {
        pulledRecords.add(record);
        hookPulls();
    }
    if (atomic) {
        atomicRecords.add(record);
        hookAtomicLifecycle();
    }
    return record;
}

/** Open plain saves by `store:key`, across every handle: a departing save is found by the load that follows it */
const openSavesByKey = new Map();

/** How many flush-and-wait rounds a load gives the departing saves of its key */
const DEPARTING_WAIT_ROUNDS = 50;

/** How long a load gives the departing saves of its key before it reads without them */
const DEPARTING_WAIT_MS = 1500;

/**
 * A persisted record for a user-curated list: a watchlist, a favourites map,
 * a checkbox state.
 *
 * The plain record folds stored under memory on every save, which is right
 * for a history — nothing recorded is meant to disappear — and wrong for a
 * list the user edits: an item they took off would come back from storage on
 * the next save. So here the merge is used only until a readable load has
 * completed (so an edit made before the load finished is not lost, and a
 * save before any load cannot erase what is stored); from then on memory is
 * the list, and saves write it as-is. The probe-and-refuse on an unreadable
 * store still applies, which is the protection that matters. `reset()` (a
 * character switch) goes back to merging until the next readable load.
 *
 * `keepMerging: true` opts out of trusting memory: every save folds through
 * `merge`, which must then carry removals itself (the enhancement sessions
 * keep tombstones). That is for a list two tabs edit at once, where memory
 * written whole puts back what the other tab removed and drops what it added.
 *
 * `threeWay` is the way to serve two tabs without tombstones or a change to
 * the stored shape: see {@link createThreeWayRecord}.
 *
 * @param {Object} options - As {@link createPersistedRecord}; `merge` defaults
 *   to {@link mergeMaps} and is only consulted before the first readable load
 *   unless `keepMerging` is set
 * @param {boolean} [options.keepMerging=false] - Merge on every save, not only before the first load
 * @param {boolean|{idOf?: (element: *) => *, keepUnidentified?: boolean, unit?: (path: string[]) => boolean,
 *   groups?: string[][]}} [options.threeWay=false] - Fold saves against the copy they were made from; `idOf`
 *   names an array element's identity and `unit` an object whose fields stay together (see
 *   {@link mergeThreeWay}); `groups` lists top-level keys that travel with their first one
 * @returns {Object} The record handle
 */
export function createCuratedRecord({ merge = mergeMaps(), keepMerging = false, threeWay = false, ...options }) {
    if (threeWay && !keepMerging) return createThreeWayRecord({ merge, threeWay, ...options });
    let trustMemory = false;
    /** Bumped by every load and reset, so a load that was overtaken leaves the trust flag to the newer one */
    let epoch = 0;
    /** Bumped by every reset: a load that waited across one is the departing character's */
    let resets = 0;
    const record = createPersistedRecord({
        ...options,
        merge: (stored, memory) => (trustMemory && !keepMerging ? memory : merge(stored, memory)),
        // A departing write (a switch overtook it) never trusts memory: `trustMemory` speaks for the arriving
        // load, and the departing copy written whole would drop what another tab stored since. A removal it
        // made can come back instead, which is the mild side. A record whose merge needs `prepare` keeps standing
        // down unless it names its own: an untrusting fold without that read is not one it can rely on
        mergeAfterReset:
            options.mergeAfterReset || (options.prepare ? null : (stored, memory) => merge(stored, memory)),
    });
    const { load, reset } = record;
    record.load = async (options) => {
        const mine = ++epoch;
        const switches = resets;
        trustMemory = false;
        // A switch away and back (A, B, A) within the write delay leaves A's departing copy unlanded. Reading the
        // disk before it lands, then trusting memory, wrote memory whole over what the copy lands, and the edits
        // it carries were lost. So the load lands it first and reads after: the owner adopts the full record
        // No yield when nothing departs: a load starts reading in the call that asked for it, as it always did,
        // so an edit made right after is still an edit made during the load
        const version = record._memoryVersion();
        if (record._departingSettled()) await record._awaitDeparting();
        // A switch landed during the wait: this load belongs to the character that left
        if (switches !== resets) return false;
        // An edit made while it waited is not something an authoritative load may discard
        const authoritative = options?.authoritative === true && record._memoryVersion() === version;
        const readable = await load({ ...options, authoritative });
        // Still unlanded (the wait was cut short): keep merging, which can only bring a removal back
        if (mine === epoch) trustMemory = readable && !record._departingSettled();
        return readable;
    };
    record.reset = () => {
        epoch += 1;
        resets += 1;
        trustMemory = false;
        reset();
    };
    return record;
}

/**
 * A curated record whose saves fold against the copy they were made from.
 *
 * What this tab changed is written; what it left alone follows whatever is stored now ({@link
 * mergeThreeWay}). So a stale tab neither drops what the other tab added nor brings back what the other
 * tab removed, and its own removal stays removed.
 *
 * Every load starts a `line`: the key it read and what that read gave. Every save is an `ask` on the
 * current line, carrying a copy of the view, and it folds against that line when it lands. Nothing after
 * the ask can change what it means: a load starts a new line and leaves this one alone, a reset drops the
 * record's hold on it, and it lands on the key its view was read from, so a save asked as one character
 * never folds against, or into, another's list. A line's `base` moves only when one of its own asks is
 * known to have landed, and to what that ask's view held: never to what the write put down, which can
 * hold what another tab added and this view has not got, so that its absence would read as a removal made
 * here. What says it landed is the commit itself (`onLanded`), however late that comes.
 *
 * An ask goes straight to `storage.set` rather than through the save chain, which would hold it behind the
 * one before for that one's whole debounce, out of reach of a flush. Storage's queue coalesces them: the
 * newest ask of a key replaces the one waiting, whose edits its view already carries or has undone.
 *
 * A load cannot see an ask that has not landed, and the owner adopts what the load gives, so the load folds
 * that ask over what it read and restates it on the new line. The view keeps this tab's own edits and
 * there is still one write waiting.
 *
 * Before the first readable load, and during one, there is no line to trust: an ask folds through `merge`,
 * which keeps everything on both sides. A write that fails moves nothing and its ask stays unlanded, so the
 * next save or load still carries it. A write that was rolled back changed nothing, so `base` is still right. One
 * that timed out may yet commit, and until storage says which, `base` may be behind what is stored and a re-added
 * item would read as one another tab removed: every ask of that line that folds meanwhile goes through `merge`,
 * which deletes nothing (a removal made in that window comes back at the next load). The answer, or a later ask
 * of the line landing, ends that.
 *
 * Once loaded, memory stays exactly what the owner last `set` or mutated: what another tab added reaches
 * this tab's view at its next load. An owner must adopt `get()` after a load.
 *
 * @param {Object} options - As {@link createCuratedRecord}, without `atomic` or `prepare`: the fold runs
 *   inside storage's own write
 * @returns {Object} The record handle
 */
function createThreeWayRecord({ merge, threeWay, ...options }) {
    const { base, store = 'settings', scoped = true, immediate = false, label = 'PersistedRecord' } = options;
    if (options.atomic || options.prepare) {
        throw new Error(`[${label}] a threeWay record folds inside storage's own write: no atomic, no prepare`);
    }
    const mergeOptions = typeof threeWay === 'object' ? threeWay : {};
    const keyNow = () => (scoped ? characterKey(base) : base);

    /**
     * Keys of the top-level object that travel together (`groups: [['mode', 'derivedSwitch']]`): the group
     * comes from the held value when this tab changed its first key, and from what is stored otherwise, so a
     * derived field is never paired with a lead another tab chose.
     * @param {*} from - What the held value started from
     * @param {*} stored - What is stored now
     * @param {*} held - What this tab holds
     * @param {*} merged - The key-by-key merge
     * @returns {*} `merged`, with each group settled
     */
    const withGroups = (from, stored, held, merged) => {
        if (!Array.isArray(mergeOptions.groups) || !isPlainObject(merged) || !isPlainObject(held)) return merged;
        if (!isPlainObject(stored)) return merged;
        const out = { ...merged };
        for (const group of mergeOptions.groups) {
            const lead = group[0];
            const source = isPlainObject(from) && valuesEqual(held[lead], from[lead]) ? stored : held;
            if (!isPlainObject(from) && !(lead in held)) continue;
            for (const key of group) {
                if (source[key] === undefined) delete out[key];
                else out[key] = source[key];
            }
        }
        return out;
    };

    let trustMemory = false;
    /**
     * The newest readable load's `{key, base, landed, untrusted, open}`: what it read, which ask last moved that
     * on, whether a clear of this line was reported as failed, and the asks whose fold ran in a transaction that
     * has not said how it ended. While either of those holds, `base` cannot be relied on (`isUnsure`)
     */
    let line = null;
    const isUnsure = (of) => of.untrusted || of.open.size > 0;
    /** A write stating `value` landed: what is stored was made from it, whatever became of older writes */
    const advance = (of, seq, value) => {
        for (const ask of of.open) if (ask.seq <= seq) of.open.delete(ask);
        if (seq <= of.landed) return;
        of.base = value;
        of.landed = seq;
        of.untrusted = false;
    };
    /** Bumped by every load and reset, so one that was overtaken does not speak for the record */
    let epoch = 0;
    let lastSeq = 0;
    /** The key the newest load reads */
    let readKey = null;
    /** The ask unlanded when that load began, as it stood then: it may land before the load gets to use it */
    let carried = null;
    /** Each key's newest ask that has not landed. Outlives a reset: it is still on its way to that key */
    const unlanded = new Map();
    let lastLanding = Promise.resolve(true);

    /**
     * What an ask puts down over a stored value. `under` is an older ask of another line, which its view
     * was not read over, so its edits are folded in first rather than replaced. Untrusted is read here, as
     * the fold runs, so an ask that is tried again is held to it as well.
     * @param {{value: *, line: ?{base: *, untrusted: boolean, open: Set}, under: ?Object}} ask
     * @param {*} stored - undefined when nothing is stored
     * @returns {*} The value to write
     */
    const foldAsk = (ask, stored) => {
        const beneath = ask.under ? foldAsk(ask.under, stored) : stored;
        if (beneath === undefined) return ask.value;
        if (!ask.line || isUnsure(ask.line)) return merge(beneath, ask.value);
        return withGroups(
            ask.line.base,
            beneath,
            ask.value,
            mergeThreeWay(ask.line.base, beneath, ask.value, mergeOptions)
        );
    };

    /**
     * Hand an ask to storage. Synchronous up to `storage.set`, which queues it at once when the database is
     * open, so every flush from here on reaches it.
     * @param {{key: string, value: *, line: ?Object, under: ?Object}} fields - What is asked (`view` is noted here)
     * @returns {Promise<boolean>} Whether a write that carries it landed
     */
    const land = (fields) => {
        const seq = ++lastSeq;
        const ask = { ...fields, seq, view: epoch, folded: false, refused: false };
        unlanded.set(ask.key, ask);
        const fold = (stored) => {
            ask.refused = false;
            if (stored !== undefined && ask.line && seq < ask.line.landed) {
                // A newer ask of this line got there first (writes waiting for a connection can run out of
                // order), and its view already carried or undid everything here
                ask.folded = true;
                return stored;
            }
            try {
                const next = foldAsk(ask, stored);
                ask.folded = true;
                ask.line?.open.add(ask);
                return next;
            } catch (error) {
                // The stored copy goes back as it was: writing the view whole could erase the other tab's edits
                console.error(`[${label}] Folding ${base} failed; leaving the stored copy:`, error);
                ask.refused = true;
                return stored;
            }
        };
        const onRolledBack = () => ask.line?.open.delete(ask);
        const onLanded = () => {
            // A refused fold wrote the stored copy back as it was, so `base` is no further behind than it was
            if (ask.refused || !ask.folded) return onRolledBack();
            if (unlanded.get(ask.key) === ask) unlanded.delete(ask.key);
            if (ask.line) advance(ask.line, seq, ask.value);
        };
        const writeOptions = { fold, onLanded, onRolledBack };
        const landing = (async () => {
            let written = false;
            try {
                written = await storage.set(ask.key, ask.value, store, immediate, writeOptions);
                // Answered for a write that was not this one: a flush in flight when this was queued shares its
                // callers with the slot, and a plain write can replace it. Still on its way, so ask again
                if (written && !ask.folded && !ask.refused && unlanded.get(ask.key) === ask) {
                    written = await storage.set(ask.key, ask.value, store, immediate, writeOptions);
                }
            } catch (error) {
                console.error(`[${label}] Saving ${base} failed:`, error);
            }
            if (!written || ask.refused) return false;
            // An ask a newer one replaced in the queue never ran: what landed is the newer one's business
            if (ask.folded) onLanded();
            return true;
        })();
        lastLanding = landing;
        return landing;
    };

    const record = createPersistedRecord({
        ...options,
        // Only a load reaches this: saves fold through their asks, and a clear states its value outright
        merge: (stored, memory) => {
            const read = snapshotOf(stored);
            const folded = merge(stored, memory);
            line = read ? { key: readKey, base: read.value, landed: 0, untrusted: false, open: new Set() } : null;
            const newest = unlanded.get(readKey);
            const ask = !newest || newest.seq === carried?.seq ? carried : newest;
            const rebased = ask ? snapshotOf(foldAsk(ask, folded)) : null;
            if (!rebased) return folded;
            land({ key: readKey, value: rebased.value, line, under: null });
            return structuredClone(rebased.value);
        },
    });

    const { load, reset, save, flushed } = record;
    record.load = async (loadOptions) => {
        trustMemory = false;
        epoch += 1;
        const asked = epoch;
        readKey = keyNow();
        const before = unlanded.get(readKey);
        const from = before?.line;
        // Its base as it stood, but whether it failed as it stands: that can come while this load is reading
        carried = before
            ? {
                  ...before,
                  line: from && {
                      base: from.base,
                      open: new Set(),
                      get untrusted() {
                          return isUnsure(from);
                      },
                  },
              }
            : null;
        const readable = await load(loadOptions);
        if (asked === epoch) trustMemory = readable;
        return readable;
    };
    record.reset = () => {
        trustMemory = false;
        line = null;
        carried = null;
        epoch += 1;
        reset();
    };
    /** A clear: its value is stated outright, over whatever was waiting */
    const overwrite = async (saveOptions) => {
        const copy = snapshotOf(record.get());
        const cleared = line;
        unlanded.delete(cleared ? cleared.key : keyNow());
        const seq = ++lastSeq;
        const onLanded = () => {
            if (copy && cleared) advance(cleared, seq, copy.value);
        };
        const written = await save({ ...saveOptions, onLanded });
        // Storage requeues a failed clear like any other write. Until it, or a later ask, lands there is no telling
        if (written) onLanded();
        else if (cleared && seq > cleared.landed) cleared.untrusted = true;
        return written;
    };
    record.save = (saveOptions = {}) => {
        if (saveOptions.overwrite) return overwrite(saveOptions);
        const copy = snapshotOf(record.get());
        const viewLine = trustMemory && copy ? line : null;
        const key = viewLine ? viewLine.key : keyNow();
        const waiting = unlanded.get(key);
        // An ask of this same view (same line, no load or reset since) is carried or undone by this value, but
        // what lies beneath it is not: that comes along. Any other ask goes beneath whole. Judged by the line
        // alone, two asks without one read as the same view across a switch away and back, and the second save
        // replaced the first in storage's queue, losing everything the first stood on
        const sameView = waiting && waiting.line === viewLine && waiting.view === epoch;
        return land({
            key,
            value: copy ? copy.value : record.get(),
            line: viewLine,
            under: !waiting ? null : sameView ? waiting.under : waiting,
        });
    };
    /** Whether an edit made here has yet to reach storage: waiting, or refused and not yet carried by a later write */
    record.waiting = () => unlanded.has(keyNow());
    record.flushed = async () => {
        const [, landed] = await Promise.all([flushed(), lastLanding]);
        return landed;
    };
    return record;
}

export default {
    createPersistedRecord,
    createCuratedRecord,
    _pendingRecordCountForTests,
    flushPersistedRecords,
    mergeById,
    mergeMaps,
    mergeSeriesMaps,
    mergeThreeWay,
};
