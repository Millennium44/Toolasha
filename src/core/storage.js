/**
 * Centralized IndexedDB Storage
 * Replaces GM storage with IndexedDB for better performance and Chromium compatibility
 * Provides debounced writes to reduce I/O operations
 */

import { RestoreTabs } from './restore-tabs.js';

/**
 * Soft per-store key-count budgets.
 *
 * Not a limit the database enforces — nothing here refuses a write. It is the
 * number above which a store has stopped being a rolling window and started
 * being a leak, which is a thing worth saying in a diagnostic report before the
 * quota says it for us. Only stores that grow with play are listed; anything
 * absent is unbudgeted and simply reported without a verdict.
 *
 * Three of these budgets were raised when their recorders stopped keeping their
 * history in one key and started keeping it in one record per time bucket (see
 * `utils/chunked-history.js`). The key count went up and the bytes written per
 * event went down by two or three orders of magnitude, which is the trade the
 * budget is here to permit rather than to flag — a store of many small records
 * is not the leak this number looks for.
 *
 * The budgets marked "Per character" below are sized for one character's worst
 * case, not the account's. `budgetReport()` compares them against a
 * per-character count for exactly those stores (see its `perCharacterCount`
 * parameter) — a flat count of every key in the store would add every
 * character's chunks together, tripping the budget for any multi-character
 * account well before any one of them is actually over it.
 */
const STORE_KEY_BUDGETS = {
    settings: 500,
    // Per character: ~25 item-level detail snapshots plus one series record per
    // calendar month, capped by a year of full retention beneath the thinning,
    // up to 100 day records of combat loot readings (combat-loot-recorder.js),
    // up to 100 day records of inventory movements (item-flow-recorder.js),
    // up to 44 per-reading item maps plus their index (networth-movers.js),
    // and up to 101 day records of price changes plus their state (networth-repriced.js)
    networthHistory: 650,
    // Per character: one record per hour of play, and the log keeps 2,000
    // entries (`MAX_ENTRIES` in loot-log-history.js). Typical play puts several
    // entries in an hour, so the real count is a few hundred; the budget matches
    // the cap because the worst case — one long run per hour — is one record per
    // entry, and a store must not be flagged for doing exactly what it is sized
    // to do
    lootLogHistory: 2000,
    // Mostly small: a ledger record per week (26 kept per guild), one record per
    // guild or character for trials, sessions, plans, loadouts and member
    // skills. The bulk is the opt-in diagnostic trace (`guildTrialDiagnosticTrace`):
    // it stores a trial's websocket stream as one gzipped chunk per ~500 events
    // under `trialTraceChunk_<seq>_<charId>`, so a single 50-player hour is
    // ~80 chunks and the trace's own 200,000-event cap (`MAX_EVENTS`) allows
    // ~400. The trace evicts its oldest chunks past that cap and deletes stale
    // ones on restore, so the count is bounded, not growing
    guildHistory: 600,
    leaderboardHistory: 80,
    // Per character: the XP tracker's one rolling week, plus two unbounded
    // daily-checkpoint series (skills and abilities) at one record per calendar
    // month each — twenty-four keys a year per character, kept forever
    xpHistory: 800,
    // Three trackers (transmute, decompose, coinify), one record per day each
    // has sessions on, per character
    alchemyHistory: 1500,
    dungeonRuns: 600,
    unifiedRuns: 600,
    teamRuns: 600,
    combatStats: 200,
    queueSnapshots: 80,
    // Account-wide, not per character: the order-book cache and the price
    // store. The trade ledger's per-character day records live here too and
    // are budgeted separately — see `CHARACTER_FAMILY_BUDGETS`.
    marketListings: 2000,
};

/**
 * Per-character budgets for one key family inside a store whose other keys are
 * account-wide.
 *
 * The four chunked-history stores above are per-character through and through,
 * so their `STORE_KEY_BUDGETS` entry *is* the per-character number and
 * `budgetReport` swaps the busiest character's count in for the store total.
 * `marketListings` is mixed: the trade ledger writes one
 * `tradeLedgerRec_<charId>_<YYYY-MM-DD>` record per character per trading day,
 * beside account-wide market caches that have nothing to do with a character.
 * Counting both against one flat number is the bug 882023aec fixed for the
 * chunked stores, latent here — a four-character account with a shared 2,000
 * trips the store budget while no single character is near its own — and
 * swapping the whole row to a per-character count would stop the account-wide
 * caches being watched at all. So the store keeps its flat row and gains a
 * second one for the family.
 *
 * `family` is the key prefix, and the count comes from the caller's
 * `perCharacterCount` — which is the maximum over every character-scoped
 * prefix registered for the store, so this is only exact while a store has one
 * such family. `marketListings` has the ledger's day records and, since the
 * listing archive, one record per month of archived listings (about sixty a
 * decade); the count adds them, which is well inside the budget.
 */
const CHARACTER_FAMILY_BUDGETS = {
    /*
     * A day record exists for each UTC day a character had at least one fill,
     * so the count is that character's trading days, not its fills. 1,200 is
     * about three and a half years of trading *every single day* — well past
     * any real history, and far short of the 20,000-fill cap
     * (`LEDGER_RECORD_CAP`) that is the only thing above it. Trading days are
     * what this must be sized in: a busy day is still one key.
     */
    marketListings: { family: 'tradeLedgerRec', budget: 1200 },
};

/**
 * How many consecutive failed flushes a single pending key gets before it is dropped.
 * A transient failure (a reconnect gap, a quota the user then frees) recovers well
 * inside this; a value the store will never accept stops coming back forever.
 */
/**
 * How long the quota flag stays up after a failed write before a committed write
 * may clear it. Bounds the retry rate when small writes succeed beside a bulky
 * one that still does not fit.
 */
const QUOTA_RECHECK_MS = 30_000;

const MAX_FLUSH_ATTEMPTS = 3;

/**
 * How long one IndexedDB read may take before the connection is called wedged.
 *
 * Every read in this module settles from an event on its own request or its
 * transaction — `success`, `error`, `abort`. That covers every way IndexedDB
 * reports a failure and none of the ways it reports nothing at all: a
 * transaction whose events never arrive leaves the promise pending for the life
 * of the page, and a page whose settings load sits behind such a read never
 * starts. That is what happened on 3.47.0 — startup stopped between
 * `settings:storageReady` and `features:start` with an empty error log, because
 * nothing had thrown; a read had simply never come back.
 *
 * Ten seconds because it must never fire on a healthy read and must still be a
 * hiccup rather than a hang. Whole feature-startup chains measured 4.0 s
 * (Chrome) and 4.7 s (Firefox) end to end; a single key read inside them is
 * milliseconds, so ten seconds is two orders of magnitude past normal and is
 * only ever reached by a connection that has stopped answering.
 */
const READ_TIMEOUT_MS = 10_000;

/** How many distinct unreadable keys the session keeps for the performance export */
const READ_FAILURE_CAP = 50;

/**
 * What a raced read resolves to when the timeout won.
 *
 * A sentinel rather than `null`/`undefined` so a read that legitimately
 * resolved to a falsy stored value is never mistaken for a wedge.
 */
const READ_WEDGED = Symbol('storage-read-wedged');

/**
 * A value written at or above this size is noted once per key per session (`largeWrites` in `diagnostics()`, and
 * a console warning), so a record that later turns out damaged on disk can be named with the size it was written
 * at. Firefox keeps large values in files of their own, and losing one of those files is what makes a record
 * unreadable (`NotReadableError`).
 */
const LARGE_WRITE_BYTES = 1024 * 1024;

/** How many values a size estimate walks; a bigger value is estimated from the part walked */
const SIZE_WALK_BUDGET = 20_000;

/** A key not noted as large is measured again at most this often, however often it is written */
const SIZE_RECHECK_MS = 60_000;

/** How many keys' last measurement times are kept before the list starts over */
const SIZE_CHECKED_CAP = 5_000;

/** How many large-write notes the session keeps */
const LARGE_WRITE_CAP = 50;

/** Keys per transaction while a store that could not be read whole is read key by key */
const SCAN_BATCH = 50;

/**
 * Walk one value, counting a string's length, a number 8 and anything else a little, until `limit` bytes or
 * `budget` values. Never pushes more than the budget left onto its stack.
 * @param {*} value - The value
 * @param {number} limit - Stop once past this many bytes
 * @param {number} budget - Most values to visit
 * @returns {{bytes: number, visited: number, done: boolean}} The count, the values visited, and whether it finished
 */
function walkBytes(value, limit, budget) {
    let bytes = 0;
    let visited = 0;
    const stack = [value];
    while (stack.length > 0) {
        if (bytes > limit || visited >= budget) return { bytes, visited, done: false };
        const next = stack.pop();
        visited += 1;
        if (typeof next === 'string') bytes += next.length;
        else if (typeof next === 'number') bytes += 8;
        else if (next && typeof next === 'object') {
            if (ArrayBuffer.isView(next) || next instanceof ArrayBuffer) bytes += next.byteLength;
            else if (Array.isArray(next)) {
                const room = Math.max(0, budget - visited - stack.length);
                if (next.length > room) {
                    for (let i = 0; i < room; i += 1) stack.push(next[i]);
                    return { bytes, visited, done: false };
                }
                for (const item of next) stack.push(item);
            } else {
                let room = Math.max(0, budget - visited - stack.length);
                for (const field in next) {
                    if (!Object.hasOwn(next, field)) continue;
                    if (room <= 0) return { bytes, visited, done: false };
                    room -= 1;
                    bytes += field.length;
                    stack.push(next[field]);
                }
            }
        } else bytes += 4;
    }
    return { bytes, visited, done: true };
}

/**
 * The approximate stored size of a value: a string counts its length, a number 8, anything else a little.
 *
 * Bounded: at most `budget` values are visited. A value with more parts than that is estimated from the top-level
 * entries walked so far (their average size times how many there are), and says so with `estimated: true`; a
 * value whose bulk sits in one deeply nested entry is then underestimated. Stops early once past `limit`, with the
 * count so far as a lower bound. Never throws.
 * @param {*} value - The value being written
 * @param {number} limit - Stop counting once past this many bytes
 * @param {number} budget - Most values to visit
 * @returns {{bytes: number, complete: boolean, estimated: boolean}} The size, whether every part was counted, and
 *   whether it was extrapolated
 */
export function approximateBytes(value, limit, budget) {
    try {
        const isArray = Array.isArray(value);
        const container =
            value &&
            typeof value === 'object' &&
            !ArrayBuffer.isView(value) &&
            !(value instanceof ArrayBuffer) &&
            (isArray || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
        if (!container) {
            const walked = walkBytes(value, limit, budget);
            return { bytes: walked.bytes, complete: walked.done, estimated: false };
        }
        const fields = isArray ? null : Object.keys(value);
        const count = isArray ? value.length : fields.length;
        let bytes = 0;
        let visited = 1;
        let walkedWhole = 0;
        let wholeBytes = 0;
        for (let i = 0; i < count; i += 1) {
            if (bytes > limit) return { bytes, complete: false, estimated: false };
            const keyBytes = isArray ? 0 : fields[i].length;
            const walked = walkBytes(isArray ? value[i] : value[fields[i]], limit - bytes, budget - visited);
            bytes += keyBytes + walked.bytes;
            visited += walked.visited;
            if (walked.done) {
                walkedWhole += 1;
                wholeBytes += keyBytes + walked.bytes;
                continue;
            }
            if (bytes > limit) return { bytes, complete: false, estimated: false };
            // Out of budget: the entries walked whole stand for the rest
            const average = walkedWhole > 0 ? wholeBytes / walkedWhole : bytes / (walkedWhole + 1);
            return { bytes: Math.max(bytes, Math.round(average * count)), complete: false, estimated: true };
        }
        return { bytes, complete: true, estimated: false };
    } catch {
        return { bytes: 0, complete: false, estimated: false };
    }
}

/**
 * Whether a read's error says the record itself is gone from disk, rather than the read being cut short.
 * `NotReadableError` is what Firefox answers when the file holding a large value is missing; an abort, a timeout or
 * a closed connection says nothing about the record.
 * @param {*} error - The request's or transaction's error
 * @returns {boolean} True for a damaged record
 */
function isDamagedRecordError(error) {
    if (error?.name === 'NotReadableError') return true;
    // Firefox's own wording for it, in case a build reports it under another name
    return /underlying storage containing the requested data could not be read/i.test(String(error?.message || ''));
}

/**
 * An error as one short line.
 * @param {*} error - Any error
 * @returns {string} `Name: message`, at most 200 characters
 */
function errorText(error) {
    if (!error) return 'unknown error';
    return `${error.name || 'Error'}: ${error.message || ''}`.slice(0, 200);
}

/**
 * Whether opening a transaction failed because the connection is gone, rather
 * than because the read itself cannot be made.
 *
 * The distinction decides what the caller is told. A store that does not exist
 * is a real answer and the caller's default is the right one. A connection that
 * was closed under the operation — `this.db` nulled mid-reopen (a `TypeError`
 * off `null.transaction`), or a handle already closing (`InvalidStateError`) —
 * is not an answer at all, and answering the default there is how a read of a
 * perfectly readable record came back as "nothing stored".
 * @param {*} error - Whatever `db.transaction()` threw
 * @returns {boolean} True when the connection, not the request, is the problem
 */
function isConnectionGone(error) {
    return error instanceof TypeError || error?.name === 'InvalidStateError';
}

/**
 * What a fold answers to say "this key should not exist any more".
 *
 * A writer that removes a whole record (a history chunk that lost its last
 * entry) folds the removal like any other write, so a copy another tab or a
 * sync pull put there in the meantime is judged rather than wiped: the fold
 * answers what is left, or this, and the transaction deletes the key.
 */
const FOLD_DELETE = Symbol('storage-fold-delete');

/**
 * The value a folding write puts down, from what is stored now.
 *
 * A fold is how a writer that keeps its record in memory says "combine with
 * whatever is on disk at the moment of writing" rather than "replace it". It
 * runs inside the write's own readwrite transaction, which IndexedDB serializes
 * across every tab on the origin, so a save another tab committed — or a sync
 * pull's merged copy — is in what it is handed. A fold that throws, or answers
 * `undefined`, writes the value as given: never worse than the plain write.
 * @param {Function} fold - `(stored, value) => next`; `stored` is undefined when nothing is stored
 * @param {string} key - Storage key, for the log line
 * @param {*} value - The value the caller asked to write
 * @param {*} stored - What the transaction read (undefined when absent)
 * @returns {*} The value to put
 */
function foldForWrite(fold, key, value, stored) {
    try {
        const next = fold(stored, value);
        return next === undefined ? value : next;
    } catch (error) {
        console.error(`[Storage] Folding ${key} into the stored copy failed; writing it as given:`, error);
        return value;
    }
}

/**
 * A stored value as text, to tell whether a record is still the one read before.
 * @param {*} stored - What a transaction read (undefined when absent)
 * @returns {string} The text
 */
function storedText(stored) {
    return stored === undefined ? 'absent' : `=${JSON.stringify(stored)}`;
}

/**
 * The first try of a `retry` write: folds as asked, and notes what was stored then for its later tries.
 * @param {{seen: ?string}} guard - The write's guard (see `_retryEntry`)
 * @param {Function} fold - The fold to run
 * @returns {Function} The fold to hand to the transaction
 */
function noteStoredFor(guard, fold) {
    return (stored, value) => {
        guard.seen = storedText(stored);
        return fold(stored, value);
    };
}

/**
 * What a writer asked to be told about its write (see `set`), or null when nothing was.
 * @param {{onLanded?: Function, onRolledBack?: Function}} [options]
 * @returns {{onLanded: ?Function, onRolledBack: ?Function}|null}
 */
function listenersOf(options) {
    const onLanded = typeof options?.onLanded === 'function' ? options.onLanded : null;
    const onRolledBack = typeof options?.onRolledBack === 'function' ? options.onRolledBack : null;
    return onLanded || onRolledBack ? { onLanded, onRolledBack } : null;
}

/**
 * Tell a writer how its transaction ended. Called only from a transaction's `oncomplete` or `onabort`, and never
 * allowed to throw into it: the write has landed, or not, whatever the listener does.
 * @param {{onLanded: ?Function, onRolledBack: ?Function}|null|undefined} listeners - See `listenersOf`
 * @param {'onLanded'|'onRolledBack'} what - How it ended
 * @param {string} key - Storage key, for the log
 * @returns {void}
 */
function tellWriter(listeners, what, key) {
    if (typeof listeners?.[what] !== 'function') return;
    try {
        listeners[what]();
    } catch (error) {
        console.error(`[Storage] The ${what} listener for ${key} failed:`, error);
    }
}

/**
 * Tell a queued write's writer that its transaction aborted, and the writer of a write it carried.
 * @param {Object} entry - A `pendingWrites` entry
 * @param {string} key - Storage key, for the log
 * @returns {void}
 */
function tellRolledBack(entry, key) {
    const carried = entry.part?.carried;
    if (carried && !carried.commit.landed) tellRolledBack(carried, key);
    tellWriter(entry.listeners, 'onRolledBack', key);
}

/**
 * Two queued values of a `keepFailed` record as one: the older one as if it had been stored, the newer folded over
 * it. A fold that throws leaves the newer value as it is.
 * @param {Function} fold - The newer write's fold
 * @param {string} key - Storage key, for the log
 * @param {*} older - The value whose write failed
 * @param {*} newer - The value queued now
 * @returns {*}
 */
function foldValues(fold, key, older, newer) {
    if (older === newer) return newer;
    const folded = foldForWrite(fold, key, newer, older);
    return folded === FOLD_DELETE || folded === undefined ? newer : folded;
}

/**
 * A queued write is handed to a transaction: it may land, and an earlier try's abort no longer says it cannot.
 * @param {{tried?: boolean, aborted?: boolean, attempt?: number}} commit - Its commit record
 * @returns {number} The number of this try
 */
function startAttempt(commit) {
    commit.tried = true;
    commit.aborted = false;
    commit.attempt = (commit.attempt || 0) + 1;
    return commit.attempt;
}

/**
 * What a queued `keepFailed` write still owes, as one value, once it can no longer land: its latest try aborted,
 * and every transaction opened before that one has finished, so whatever it stands on has either landed or never
 * will. Stops at anything that cannot be merged into a value (a queued clear, a retry, a composition made after
 * the fact), which stays underneath.
 * @param {string} key - Storage key, for the log
 * @param {Function} fold - The newer write's fold
 * @param {Object} entry - The queued write
 * @returns {{value: *, below: ?Object, writers: Array<Object>}|null} The value, what it still goes over, and who
 *   to tell when it lands; null when `entry` has to stay as it is
 */
function flatten(key, fold, entry) {
    const dead = (level) => level.keepFailed && level.fold && !level.part && !level.opaque;
    if (!entry.commit.aborted || entry.commit.landed || !dead(entry)) return null;
    const values = [];
    const writers = [];
    let level = entry;
    while (level && !level.commit.landed && dead(level)) {
        if (level.held) {
            const from = level.held.parts.findLastIndex((part) => part.commit.landed) + 1;
            values.unshift(...level.held.parts.slice(from).map((part) => part.value), level.held.own);
        } else {
            values.unshift(level.value);
        }
        writers.unshift(...(level.writers || (level.listeners ? [level.listeners] : [])));
        level = level.below;
    }
    return {
        value: values.reduce((older, newer) => foldValues(fold, key, older, newer)),
        below: level && !level.commit.landed ? level : null,
        writers,
    };
}

/**
 * @param {Array<Object>} writers - See `listenersOf`
 * @param {string} key - Storage key, for the log
 * @returns {Object|null} One set of listeners telling them all
 */
function allOf(writers, key) {
    if (writers.length < 2) return writers[0] || null;
    return {
        onLanded: () => writers.forEach((writer) => tellWriter(writer, 'onLanded', key)),
        onRolledBack: () => writers.forEach((writer) => tellWriter(writer, 'onRolledBack', key)),
    };
}

/**
 * Commit a transaction whose requests are all issued. A page that closes throws away a write transaction left to
 * commit by itself; one told to commit survives. Only for writes that wait on no read first.
 * @param {IDBTransaction} transaction - The transaction
 * @returns {void}
 */
function commitNow(transaction) {
    try {
        transaction.commit?.();
    } catch (error) {
        // Left to commit by itself, as before
        console.warn('[Storage] Could not commit early:', error);
    }
}

/**
 * The writes a queued write's fold takes in. Its landing puts them on disk, so none of them is written again.
 * @param {Object} entry - A `pendingWrites` entry
 * @returns {Array<{landed: boolean}>} Their commit records
 */
function commitsUnder(entry) {
    return [...(entry.over || []), ...(entry.held?.parts || []).map((part) => part.commit)];
}

/**
 * @param {Array<{landed: boolean}>} commits - From `commitsUnder`, of a write that committed
 * @returns {void}
 */
function markLanded(commits) {
    for (const commit of commits) commit.landed = true;
}

/**
 * What a queued write is made of, for a newer one holding it (see `holdingFold`).
 * @param {Object} entry - The queued write
 * @returns {Array<{commit: Object, value: *}>} Oldest first
 */
function partsOf(entry) {
    return [...(entry.held?.parts || []), { commit: entry.commit, value: entry.held ? entry.held.own : entry.value }];
}

/**
 * The fold of a queued write holding older ones that failed. What it writes is decided in its transaction: a part
 * that committed after all, late, is on disk with everything before it, and perhaps under another tab's newer
 * write, so it is left out.
 * @param {string} key - Storage key, for the log
 * @param {Function} fold - The writer's fold
 * @param {{parts: Array<{commit: Object, value: *}>, own: *}} held - The older values, and the newest one
 * @returns {Function} `fold(stored)`; the queued value it is passed is not used
 */
function holdingFold(key, fold, held) {
    return (stored) => {
        const from = held.parts.findLastIndex((part) => part.commit.landed) + 1;
        const values = [...held.parts.slice(from).map((part) => part.value), held.own];
        return fold(
            stored,
            values.reduce((older, newer) => foldValues(fold, key, older, newer))
        );
    };
}

/**
 * A fold asked for while a plain write of the key is queued. The plain write is a replacement (a reset, a purge)
 * that has not landed yet, so the fold goes into that value, not the disk, which would hand back exactly what it
 * took out. Unless the queued write turns out to have landed after all (it was queued again after a timeout, and
 * then committed): the disk holds it by then, and perhaps another tab's later change on top.
 * @param {Function} fold - The newer write's fold
 * @param {string} key - Storage key, for the log
 * @param {*} value - The newer write's value
 * @param {Object} existing - The queued entry it replaces
 * @returns {{fold: Function, over: Array<{landed: boolean}>}} The fold to queue, and the writes it stands on
 */
function foldOverQueued(fold, key, value, existing) {
    const over = [...(existing.over || []), existing.commit];
    return {
        over,
        below: existing,
        fold: (stored) => {
            // Only its own landing: an older one of `over` landing says nothing of what `existing` held (its
            // fold checks those)
            if (existing.commit.landed) return fold(stored, value);
            const beneath = existing.fold ? foldForWrite(existing.fold, key, existing.value, stored) : existing.value;
            return fold(beneath === FOLD_DELETE ? undefined : beneath, value);
        },
    };
}

/**
 * A `retry` write waiting to be tried again (see `_retryEntry`), alone or over a queued write asked for before it.
 *
 * Whether it stands down is judged on what the disk holds, never on what the write beneath makes of it, and the
 * write beneath goes out either way.
 * @param {string} key - Storage key, for the log
 * @param {Object} part - What was asked: `{value, fold, guard}`, and how its last try went: `stoodDown`, and
 *   `carried`, the write beneath if that try wrote it
 * @param {Object|null} beneath - The older entry it goes over
 * @returns {{fold: Function, over: Array<{landed: boolean}>|null, part: Object, beneath: ?Object}} Fields of its
 *   `pendingWrites` entry
 */
function retryOver(key, part, beneath) {
    const { guard } = part;
    const over = beneath ? [...(beneath.over || []), beneath.commit] : null;
    return {
        part,
        beneath,
        over,
        fold: (stored) => {
            part.stoodDown =
                guard.overtaken || (guard.seen === null ? !guard.audible : guard.seen !== storedText(stored));
            let base = stored;
            part.carried = beneath && !beneath.commit.landed ? beneath : null;
            if (part.carried) {
                base = beneath.fold ? foldForWrite(beneath.fold, key, beneath.value, stored) : beneath.value;
            }
            if (part.stoodDown) return base === undefined ? FOLD_DELETE : base;
            return part.fold(base === FOLD_DELETE ? undefined : base, part.value);
        },
    };
}

/**
 * The fields that put a queued folding entry over an older write, keeping a `retry` one's own checks.
 * @param {string} key - Storage key, for the log
 * @param {Object} entry - The newer entry; it has a fold
 * @param {Object} older - The entry to go beneath it
 * @returns {Object} Fields to assign to `entry` (or a copy)
 */
function entryOver(key, entry, older) {
    // What goes under it now may still be out: an abort of its own no longer says that all of it is dead
    if (entry.commit) entry.commit.aborted = false;
    if (!entry.part) {
        const composed = foldOverQueued(entry.fold, key, entry.value, older);
        // A fold already standing on something is no longer just its value over `older` (see `flatten`)
        return entry.over || entry.held ? { ...composed, opaque: true } : composed;
    }
    const { beneath } = entry;
    if (!beneath) return retryOver(key, entry.part, older);
    // The older write goes under what this one already stands on; a plain value there replaced it
    if (!beneath.fold) return retryOver(key, entry.part, beneath);
    return retryOver(key, entry.part, { ...beneath, ...entryOver(key, beneath, older) });
}

/**
 * What a new `retry` write must go over, of an older entry for its key. An older `retry` write is replaced, since
 * the new one carries its edits; anything that one stands on is another write, and still has to go out.
 * @param {Object|null|undefined} entry - The older entry, if any
 * @returns {Object|null}
 */
function beneathRetry(entry) {
    return (entry?.part ? entry.beneath : entry) || null;
}

/**
 * How long one IndexedDB write may take before it is reported as failed.
 *
 * Writes settle from the same events reads do — `success`, `error`, `abort` —
 * and so have the same hole: a transaction whose events never arrive leaves the
 * promise pending forever. A write is worse than a read when that happens,
 * because things wait on writes finishing. `flushAll()` awaits `_inFlightWrites`
 * before it snapshots the queue, and the character-switch drain awaits
 * `flushAll()`; one write that never settles stalls both for the life of the
 * page. And an outstanding readwrite transaction is not merely stuck — it holds
 * its object store against *every* connection on the origin, this page's and
 * every other tab's, because IndexedDB serialises readwrite transactions per
 * store. That is how one wedged settings write stops the script in every tab.
 *
 * Longer than the read timeout because a legitimate write can genuinely be
 * large: a restore or an import puts a whole store through one `putAll`
 * transaction, where a read is a single key. Fifteen seconds is still far past
 * anything measured and is only reached by a transaction that has stopped
 * reporting.
 */
const WRITE_TIMEOUT_MS = 15_000;

/**
 * What a raced write resolves to when the timeout won.
 *
 * A symbol for the same reason `READ_WEDGED` is one: `false` and `[]` are both
 * real answers a write can give, and neither may be confused with silence.
 */
const WRITE_WEDGED = Symbol('storage-write-wedged');

/**
 * Upper edges of the per-store duration histogram, in milliseconds.
 *
 * Powers of four rather than of two: the interesting span is from "a key read,
 * which is sub-millisecond" to "the watchdog fired", and eight buckets cross it
 * without making the panel a wall of numbers. Anything slower than the last
 * edge lands in the overflow bucket, which is the one worth reading.
 */
const OP_DURATION_BUCKETS_MS = [1, 4, 16, 64, 256, 1024, 4096, 16_384];

/**
 * How often the lost-tick heartbeat stamps the clock.
 *
 * One second is frequent enough to place a lost window against a timeout to
 * within a second, and rare enough that the cost is a timestamp subtraction per
 * second for the life of the page.
 */
const HEARTBEAT_INTERVAL_MS = 1000;

/**
 * How overdue a heartbeat must be before the page is called "not running".
 *
 * A timer on a busy main thread is routinely a few tens of milliseconds late,
 * and recording that as lost time would bury the signal. A quarter of a second
 * late is not scheduling jitter — it is the page failing to run.
 */
const HEARTBEAT_LOST_THRESHOLD_MS = 250;

/** How many timeouts, with their context, are kept for `diagnostics()` */
const TIMEOUT_EVENTS_KEPT = 20;

/** How many lost-time windows are kept for `diagnostics()` */
const LOST_WINDOWS_KEPT = 20;

/**
 * How long a single read or write must take before it is logged by key.
 *
 * The per-store histograms say a store was slow; they cannot say which key, or
 * what else was in flight. A startup wait of several seconds (the dual-install
 * check, 2026-11-07) was blamed on large writes nobody had measured by key.
 * A quarter of a second is far past a healthy key read, so the log stays short.
 */
const SLOW_OP_THRESHOLD_MS = 250;

/** How many slow operations, with their context, are kept for `diagnostics()` */
const SLOW_OPS_KEPT = 40;

/** How many distinct keys the write-rate census will track before it stops adding */
const WRITE_RATE_KEYS_TRACKED = 400;

/**
 * The channel every tab announces its committed writes on — see `onWrite()`.
 *
 * Origin-wide, like the database: every game tab of this script shares both.
 */
const WRITE_CHANNEL_NAME = 'toolasha-storage-writes';

/** A bulk write naming more keys than this is announced as "keys unknown" rather than listed */
const WRITE_CHANNEL_KEYS_MAX = 64;

class Storage {
    constructor() {
        this.db = null;
        this.available = false;
        this.dbName = 'ToolashaDB';
        // Kept in lockstep with the upstream script this fork shares its
        // database with. Upstream is at v20 (actionProgress v18,
        // characterActivityStatus v19, openableAnalytics v20); if it runs
        // once at a higher version than ours, our open() dies with a
        // VersionError and every read silently returns its default — so we
        // match its version and create its stores even before we use them.
        this.dbVersion = 20;
        this.saveDebounceTimers = new Map(); // Per-key debounce timers
        this.pendingWrites = new Map(); // Per-key pending write data: {value, storeName, resolvers, since, generation}
        this._writeGeneration = new Map(); // Per-key monotonic generation counter, for write ownership
        // Per-key consecutive flush failures. A value IndexedDB refuses to store at all
        // (un-cloneable, or bigger than the space that will ever be free) is requeued by
        // flushAll with no timer, so without a cap it comes back every flush forever.
        this._flushFailures = new Map();
        /**
         * Debounced writes whose timer has already fired and whose transaction
         * is still in flight.
         *
         * A firing timer takes its entry out of `pendingWrites` *before* it
         * awaits IndexedDB, so from that moment until the write settles the
         * value is in neither place. `flushAll()` snapshots `pendingWrites`, so
         * without this it returned while such a write was still travelling —
         * and every caller that treats `flushAll()` as "nothing of mine is
         * still in flight" (the character-switch drain in `data-manager.js`,
         * the handoff and on-switch sync pushes, `beginRestore`) was told a
         * lie. `flushAll` awaits these first, which also brings a failure's
         * requeue back into the queue in time to be part of the same flush.
         */
        this._inFlightWrites = new Set();
        /**
         * The same in-flight debounced writes, by `${storeName}:${key}`, holding the entry being written.
         *
         * A write that asks for a key while one of these travels (an `update`, a folding `set`) supersedes it:
         * the generation bump stops a failed one requeueing behind the newer write. A replacement is right to
         * drop it; a read-modify-write is not, since what it reads from disk lacks the value if the write then
         * fails. Those carry the entry instead, the way they carry one still queued (see `_foldBeneath`).
         * @type {Map<string, Object>}
         */
        this._inFlightEntries = new Map();
        /**
         * Writes still outstanding that carry an older queued or in-flight write of a key (an `update`, an
         * immediate folding `set`), by `${storeName}:${key}`: one token each, `{superseded: boolean}`.
         *
         * Such a write puts what it carried back in the queue if it fails, since the carried write was the newest
         * word on the key when it was asked for. A replacement asked for since (an immediate plain `set`, a
         * `delete`, a `setMany`) leaves nothing in `pendingWrites` for `_requeue` to see, so it marks these
         * instead, and the stale write is not put back behind it. A newer write that would build on the key (an
         * `update`, a fold) takes the carried entry over instead (`_absorbCarried`), since it is in neither
         * `pendingWrites` nor `_inFlightEntries` for that write to find.
         * @type {Map<string, Set<{superseded: boolean, entry: ?Object}>>}
         */
        this._carriers = new Map();
        /** Numbers writes in the order they were asked for, which is not always the order they are queued in */
        this._askedCount = 0;
        /**
         * The `retry` writes asked for that have not landed (see `_retryEntry`). A commit to the key of one marks
         * it `overtaken`, unless it is of a write this tab was asked for earlier. `number` is when it was asked, and
         * `replaced` that a later write of this tab stands for it (see `_replaceWaiting`).
         * @type {Set<{timerKey: string, number: number, audible: boolean, overtaken: boolean, replaced: boolean,
         *   seen: ?string}>}
         */
        this._retryGuards = new Set();
        this.SAVE_DEBOUNCE_DELAY = 3000; // 3 seconds
        /**
         * The longest a debounced write is put off by newer writes of its key. Without it a key written more often
         * than the debounce delay was never saved while the writes went on, and its callers never answered.
         */
        this.SAVE_MAX_WAIT = 30_000;
        /** A fold's answer for "delete the key" — see {@link FOLD_DELETE} */
        this.FOLD_DELETE = FOLD_DELETE;

        /**
         * Restore quiescing — see `beginRestore()`/`finishRestore()`.
         *
         * A restore (a manual "Restore Backup", or a sync pull) replaces whole
         * keys under a running page. Everything above this module is still
         * holding pre-restore values: a debounce timer that has not fired, a
         * write requeued after a failure, an in-memory array a recorder will
         * merge onto and write back. Any of those landing after the restore
         * silently undoes it, which is what these two counters exist to stop.
         */
        this._restoreGeneration = 0;
        /**
         * True from `beginRestore()` until `endRestore()`. A debounce timer
         * that fires inside this window would land its pre-restore value on a
         * store the restore has already rewritten but not yet latched — the
         * latch (`finishRestore`) only goes up after every store is written —
         * so firing timers hold their entry queued instead of writing, and
         * `endRestore()` flushes whatever survived the latch.
         */
        this._restoreInProgress = false;
        /** Number of active beginRestore/endRestore pairs; nested sync imports use two. */
        this._restoreDepth = 0;
        /** Store names whose writes are refused until the page reloads */
        this._restorePendingStores = new Set();
        /**
         * Per-key latches: store name -> keys a restore wrote there. Writes to
         * other keys of the same store go through, so a pull that replaced one
         * key does not freeze an unrelated writer sharing the store.
         * @type {Map<string, Set<string>>}
         */
        this._restorePendingKeys = new Map();
        /** What this page tells the other tabs of its restore, and hears of theirs */
        this.restoreTabs = new RestoreTabs(this);
        /** Since when this page has heard nothing of other tabs' restores, epoch ms; null while it hears them */
        this._deafSince = null;
        /** How many catch-ups with other tabs' restores were begun, and the last one (see `_catchUp`) */
        this._catchUps = 0;
        this._caughtUp = null;
        /** Writes made to wait while a restore writes over their keys (see `holdWrites`) */
        this._writeHolds = new Set();
        /** The waits of writes standing behind a hold (see `_waitOutHolds`) */
        this._heldWriters = new Set();
        /** Keys already warned about under the latch, so the console is not flooded */
        this._restoreWarned = new Set();
        this._reconnecting = false; // Guard against concurrent reconnection attempts
        this._dbNulledReason = null; // Track why db was last set to null
        /** @type {Array<{asked: number, deadline: number, resolve: Function}>} See `_awaitConnection` */
        this._connectionWaiters = [];
        this._lastReconnectFailureAt = 0; // When a reconnect last gave up, so waits do not pile up

        /**
         * Which connection is current, as a number that only goes up.
         *
         * A wedge does not strand one read, it strands every read in flight,
         * and they all time out within milliseconds of each other. Without
         * this, the second one to wake up closes the connection the first one
         * had just opened and nulled `this.db` under its retry — which then
         * threw inside `_runGet`, was swallowed, and answered the caller's
         * schema default as though the store had said so. (What that costs is
         * not log noise: the dungeon tracker's restore reading null starts a
         * fresh run over a live one.)
         *
         * An operation captures this before it starts and hands it to
         * `_recoverWedgedConnection`, which declines to close a connection
         * opened after that point — somebody else has already recovered, and
         * the right move is to use what they opened.
         */
        this._connectionGeneration = 0;
        /**
         * The recovery in flight, if any, so N stranded reads run one recovery
         * between them rather than N reopens racing each other.
         */
        this._recovering = null;

        /**
         * Longest one read may take before the connection is called wedged.
         *
         * An instance field rather than the constant directly so a test can
         * shrink it — see `READ_TIMEOUT_MS` for why it is as long as it is.
         */
        this.readTimeoutMs = READ_TIMEOUT_MS;
        /** Reads that hit `readTimeoutMs`, for `diagnostics()` */
        this._readTimeouts = 0;
        /** What the last wedged read was, so the diagnosis is not lost */
        this._lastReadTimeout = null;

        /**
         * Longest one write may take before it is reported as failed.
         *
         * An instance field for the same reason `readTimeoutMs` is one: a test
         * may not take fifteen seconds to watch a timeout happen.
         */
        this.writeTimeoutMs = WRITE_TIMEOUT_MS;
        /** Writes that hit `writeTimeoutMs`, for `diagnostics()` */
        this._writeTimeouts = 0;
        /** What the last wedged write was */
        this._lastWriteTimeout = null;

        /**
         * True from `closeForTeardown()` until `reopenAfterRestore()`.
         *
         * While it is up this page has said goodbye: the connection is closing
         * and must not be replaced, because a page that opens a fresh
         * connection on its way out is exactly the thing that can die holding a
         * store. `_awaitConnection` reads it and declines to reconnect.
         */
        this._closingForTeardown = false;

        /**
         * Whether a write has failed for want of space.
         *
         * The failure mode this exists to end is silent: a recorder appends to
         * an array, hands it to `set()`, the transaction aborts on quota, and
         * the feature goes on believing it is recording. Recorders read this
         * and stand down instead — see `isQuotaExceeded()`.
         */
        this.quotaExceeded = false;
        this._quotaExceededAt = null;
        this._quotaFailures = 0;
        this._roomSeenAfterFailures = null; // `_quotaFailures` when a write last committed inside the window
        this._quotaListenersNotified = false; // `onQuotaExceeded` listeners are told once per page
        this._lastQuotaTarget = null; // {key, storeName} of the write that failed
        this._quotaListeners = new Set();
        /**
         * Called synchronously at the top of `closeForTeardown()`, before its
         * flush snapshots the queue — see `onBeforeTeardown()`.
         * @type {Set<Function>}
         */
        this._teardownListeners = new Set();
        /** True while `closeForTeardown()` is calling those listeners. */
        this._runningTeardownListeners = false;
        this._lastEstimate = null; // Cached navigator.storage.estimate() result

        /**
         * Everything needed to say *why* an operation did not come back.
         *
         * The counters this sits beside can say that four stores timed out
         * within a second of each other; they cannot say whether IndexedDB was
         * slow or whether the page was not running, and those have different
         * fixes. Two independent signals separate them, and neither is
         * sufficient alone:
         *
         * - `visibilityState` and the time since the last visibility change. A
         *   backgrounded tab is throttled and, once frozen, runs nothing at
         *   all — neither the IndexedDB success event nor the watchdog's own
         *   timeout. On resume the expired timeout is among the first tasks to
         *   run and beats a perfectly healthy transaction to the finish.
         * - The lost-tick heartbeat. A *foreground* tab on a machine whose
         *   cores are saturated loses wall-clock time in exactly the same way
         *   while reporting `visible` throughout, so a "visible" reading
         *   exonerates nothing on its own. `lostMs` is how much wall time the
         *   page failed to account for while the operation was outstanding.
         *
         * Both are recorded against every timeout, so a future report is
         * readable off the panel without anyone having to remember whether the
         * tab was in front or what else the machine was doing. Timeouts inside
         * a lost-time window mean the page was not running; timeouts with the
         * page demonstrably running, clustered on one store, mean real
         * contention on that store.
         */
        this._timeoutEvents = [];
        /** What `document.visibilityState` last read, sampled on change */
        this._visibilityState = null;
        /** When the last `visibilitychange` fired, or null if none has this session */
        this._lastVisibilityChangeAt = null;
        /** How many `visibilitychange` events this session has seen */
        this._visibilityChanges = 0;
        /** The heartbeat's last stamp, on the monotonic clock */
        this._heartbeatAt = 0;
        this._heartbeatTimer = null;
        /** Windows the page failed to account for: `{at, perfAt, lostMs, visibilityState}` */
        this._lostWindows = [];
        /** Total wall time the page has failed to account for this session */
        this._lostMsTotal = 0;
        /** store → `{reads, writes, readCounts, writeCounts, readMaxMs, writeMaxMs}` */
        this._durations = new Map();
        /** Operations started and not yet settled, keyed by an id: the census */
        this._outstanding = new Map();
        this._nextOpId = 1;
        /** `store:key` → how many transactions that key has cost, for write amplification */
        this._writeCounts = new Map();
        /**
         * Keys whose reads failed this session (an errored request or an aborted transaction), as
         * `store:key` → `{store, key, count, lastAt, error}`. Bounded: a key that keeps failing only raises its
         * count, and past the cap the oldest entry makes room. Read through `diagnostics().readFailures`.
         */
        this._readFailures = new Map();
        /**
         * Records whose own read failed this session with `NotReadableError`: the value is gone from disk, not
         * merely slow. `store:key` → `{store, key, error, at, writtenBytes}`. Only a read of that key alone (its own
         * transaction) flags one, since every other read batched with a damaged record aborts beside it. A key
         * leaves the map when it is read, written or deleted successfully. Read through `damagedRecords()`.
         */
        this._damagedRecords = new Map();
        /** `store:key` of every record a read or write of succeeded this session (see `wasReadableThisSession`) */
        this._readableThisSession = new Set();
        /** @type {Set<Function>} Told once for each newly damaged record */
        this._damagedListeners = new Set();
        /** `store:key` → `{store, key, bytes, complete, at}`: values written at `LARGE_WRITE_BYTES` or more, once each */
        this._largeWrites = new Map();
        /** `store:key` → when its size was last measured without being noted large (see `SIZE_RECHECK_MS`) */
        this._sizeCheckedAt = new Map();
        /** `store:key` of every value noted large this session, kept past `LARGE_WRITE_CAP`'s eviction */
        this._largeWritesNoted = new Set();
        /** store → the key-by-key read in flight, so one failure starts one read however many readers ask */
        this._scansInFlight = new Map();
        /** `store:key` of batched reads that failed damage-shaped, waiting for a lone re-read to confirm */
        this._damageProbesPending = new Set();
        /** store → when a key-by-key scan for a damaged record last started, so a failing store is not rescanned per read */
        this._damageScanStartedAt = new Map();
        /** Reads and writes slower than `SLOW_OP_THRESHOLD_MS`, newest last: what, how long, and what else was in flight */
        this._slowOps = [];
        /** The quota reading taken the first time an operation timed out */
        this._estimateAtFirstTimeout = null;

        /**
         * Resolves once `initialize` has run, either way.
         *
         * Anything reading at module scope needs this. Features are initialized
         * long after the libraries load, so a module-scope read lands before the
         * database is open, gets the default back, and has no way to know the
         * difference between "not stored" and "not asked yet" — which is how
         * every remembered panel quietly forgot itself.
         */
        this.ready = new Promise((resolve) => {
            this._markReady = resolve;
        });

        /**
         * Who wants to hear about writes — see `onWrite()`.
         * @type {Set<Function>}
         */
        this._writeListeners = new Set();
        /**
         * The cross-tab write announcements: `undefined` until first needed,
         * `null` where a channel cannot be had, else the open BroadcastChannel.
         */
        this._writeChannel = undefined;
    }

    /**
     * Initialize the storage system
     * @returns {Promise<boolean>} Success status
     */
    async initialize() {
        const startedAt = Date.now();
        try {
            this.startInstrumentation();
            await this.openDatabase();
            this.available = true;
            this._markReady(true);
            if (!this._closingForTeardown) this.restoreTabs.listen();
            return true;
        } catch (error) {
            console.error('[Storage] Initialization failed:', error);
            // A connection can still come, from a later try or from these requests once the tab blocking them closes
            this._deafSince ??= startedAt;
            this.available = false;
            this._markReady(false);
            return false;
        }
    }

    /**
     * Open IndexedDB database
     * @returns {Promise<void>}
     */
    openDatabase() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(this.dbName, this.dbVersion);

            request.onerror = () => {
                // A VersionError means another script sharing this database
                // (the upstream Toolasha) has already upgraded it past our
                // version. Our stores are a subset of its, so the data is all
                // still there — reopen at whatever version the database is at
                // rather than going dark with every read returning defaults.
                if (request.error?.name === 'VersionError') {
                    console.warn(
                        '[Storage] ToolashaDB is at a newer version than this script expects — ' +
                            'another Toollennium install has upgraded it. Reopening at the current version.'
                    );
                    const reopen = indexedDB.open(this.dbName);
                    reopen.onerror = () => {
                        console.error('[Storage] Failed to reopen IndexedDB at its current version', reopen.error);
                        reject(reopen.error);
                    };
                    reopen.onsuccess = () => {
                        this._adoptConnection(reopen.result);
                        resolve();
                    };
                    return;
                }
                console.error('[Storage] Failed to open IndexedDB', request.error);
                reject(request.error);
            };

            request.onsuccess = () => {
                this._adoptConnection(request.result);
                resolve();
            };

            request.onblocked = () => {
                console.warn('[Storage] IndexedDB open blocked by existing connection — retrying after close');
                this._dbNulledReason = 'onblocked';
                // Attempt to close any stale connection and retry once
                if (this.db) {
                    this.db.close();
                    this.db = null;
                }
                const retry = indexedDB.open(this.dbName, this.dbVersion);
                retry.onerror = () => {
                    console.error('[Storage] Retry failed to open IndexedDB', retry.error);
                    reject(retry.error);
                };
                retry.onsuccess = () => {
                    this._adoptConnection(retry.result);
                    resolve();
                };
                retry.onupgradeneeded = request.onupgradeneeded;
                retry.onblocked = () => {
                    console.error('[Storage] IndexedDB still blocked after retry — DB unavailable');
                    reject(new Error('IndexedDB blocked'));
                };
            };

            request.onupgradeneeded = (event) => {
                const db = event.target.result;

                // Create settings store if it doesn't exist
                if (!db.objectStoreNames.contains('settings')) {
                    db.createObjectStore('settings');
                }

                // Create rerollSpending store if it doesn't exist (for task reroll tracker)
                if (!db.objectStoreNames.contains('rerollSpending')) {
                    db.createObjectStore('rerollSpending');
                }

                // Create dungeonRuns store if it doesn't exist (for dungeon tracker)
                if (!db.objectStoreNames.contains('dungeonRuns')) {
                    db.createObjectStore('dungeonRuns');
                }

                // Create teamRuns store if it doesn't exist (for team-based backfill)
                if (!db.objectStoreNames.contains('teamRuns')) {
                    db.createObjectStore('teamRuns');
                }

                // Create combatExport store if it doesn't exist (for combat sim/milkonomy exports)
                if (!db.objectStoreNames.contains('combatExport')) {
                    db.createObjectStore('combatExport');
                }

                // Create unifiedRuns store if it doesn't exist (for dungeon tracker unified storage)
                if (!db.objectStoreNames.contains('unifiedRuns')) {
                    db.createObjectStore('unifiedRuns');
                }

                // Create marketListings store if it doesn't exist (for estimated listing ages)
                if (!db.objectStoreNames.contains('marketListings')) {
                    db.createObjectStore('marketListings');
                }

                // Create combatStats store if it doesn't exist (for combat statistics feature)
                if (!db.objectStoreNames.contains('combatStats')) {
                    db.createObjectStore('combatStats');
                }

                // Create xpHistory store if it doesn't exist (for XP/hr tracker)
                if (!db.objectStoreNames.contains('xpHistory')) {
                    db.createObjectStore('xpHistory');
                }

                // Create alchemyHistory store if it doesn't exist (for transmute history tracker)
                if (!db.objectStoreNames.contains('alchemyHistory')) {
                    db.createObjectStore('alchemyHistory');
                }

                // Create labyrinth store if it doesn't exist (for labyrinth tracker)
                if (!db.objectStoreNames.contains('labyrinth')) {
                    db.createObjectStore('labyrinth');
                }

                // Create guildHistory store if it doesn't exist (for guild XP tracker)
                if (!db.objectStoreNames.contains('guildHistory')) {
                    db.createObjectStore('guildHistory');
                }

                // Create networthHistory store if it doesn't exist (for networth chart)
                if (!db.objectStoreNames.contains('networthHistory')) {
                    db.createObjectStore('networthHistory');
                }

                // Create collections store if it doesn't exist (for collection filters feature)
                if (!db.objectStoreNames.contains('collections')) {
                    db.createObjectStore('collections');
                }

                // Create queueSnapshots store if it doesn't exist (for cross-character queue monitor)
                if (!db.objectStoreNames.contains('queueSnapshots')) {
                    db.createObjectStore('queueSnapshots');
                }

                // Create lootLogHistory store if it doesn't exist (for extended loot log)
                if (!db.objectStoreNames.contains('lootLogHistory')) {
                    db.createObjectStore('lootLogHistory');
                }

                // Create leaderboardHistory store if it doesn't exist (for leaderboard XP tracker)
                if (!db.objectStoreNames.contains('leaderboardHistory')) {
                    db.createObjectStore('leaderboardHistory');
                }

                // The upstream script's v18-v20 stores, created here too even
                // though this fork does not use them (yet): the database is
                // shared, and matching its version without matching its
                // stores would leave upstream failing on every transaction
                // it opens against a store that should exist at v20.
                for (const shared of ['actionProgress', 'characterActivityStatus', 'openableAnalytics']) {
                    if (!db.objectStoreNames.contains(shared)) {
                        db.createObjectStore(shared);
                    }
                }
            };
        });
    }

    /**
     * Race one read against `readTimeoutMs`.
     * @param {Promise<*>} readPromise - The read, which settles from IndexedDB events
     * @returns {Promise<*>} The read's value, or `READ_WEDGED` if the clock won
     * @private
     */
    _raceReadTimeout(readPromise) {
        let timer;
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve(READ_WEDGED), this.readTimeoutMs);
        });
        return Promise.race([readPromise, timeout]).finally(() => clearTimeout(timer));
    }

    /**
     * Throw away a connection that has stopped answering and open a new one.
     *
     * The measurement that motivated this: on the wedged page every read
     * through this module hung forever while a transaction opened on a
     * *freshly* opened connection to the same database returned at once. The
     * database was healthy; the connection was not. Closing it and reopening is
     * therefore the recovery, and it is the same recovery `onclose`/
     * `onversionchange` already run — this just reaches it from the one signal
     * IndexedDB never sends, which is silence.
     *
     * Two things keep concurrent callers from undoing each other, because a
     * stall strands every read at once and they all arrive here together:
     *
     * - The generation check. A caller passes the generation its operation
     *   started on; if the connection has been replaced since, somebody else
     *   has already recovered and this caller must not close their new
     *   connection out from under its own retry.
     * - The single in-flight promise. Callers that do arrive on the same
     *   generation await one recovery between them rather than each closing
     *   and reopening, which would leave the last one's connection live and
     *   every earlier one's retry pointed at a closed handle.
     * @param {number} [genAtStart] - `_connectionGeneration` when the operation began
     * @returns {Promise<boolean>} Whether a connection is available afterwards
     * @private
     */
    async _recoverWedgedConnection(genAtStart) {
        if (typeof genAtStart === 'number' && genAtStart !== this._connectionGeneration) {
            // Somebody recovered while this caller was timing out. Their
            // connection is newer than the wedge and is the one to retry on.
            return this.db ? true : this._awaitConnection();
        }
        if (this._recovering) return this._recovering;

        const recovery = (async () => {
            if (this.db) {
                try {
                    this.db.close();
                } catch (error) {
                    console.warn('[Storage] Closing the wedged connection failed:', error);
                }
            }
            this.db = null;
            this._dbNulledReason = 'read-timeout';
            // A reconnect that failed in the last 30 s normally suppresses the wait.
            // This is new evidence, not a repeat of that outage, so it gets a turn.
            this._lastReconnectFailureAt = 0;
            return this._awaitConnection();
        })();

        this._recovering = recovery;
        try {
            return await recovery;
        } finally {
            if (this._recovering === recovery) this._recovering = null;
        }
    }

    /**
     * Run a read, and do not let it hang forever.
     *
     * Reads settle from IndexedDB events, so a connection that stops delivering
     * them leaves the promise pending with nothing logged — indistinguishable,
     * from outside, from a page that is still loading. Startup sits behind the
     * settings read, so that is the whole script.
     *
     * The read is given one retry on a freshly opened connection before it is
     * called unreadable, and that ordering matters: answering "unreadable"
     * straight away would hand a caller schema defaults for settings that are
     * on disk and readable, and the one thing worse than a hang is a startup
     * that quietly saves defaults over a character's settings. Only when the
     * new connection is silent too does the caller get the unreadable answer —
     * the same one an aborted transaction already produces, which every caller
     * here already handles (`settings-storage` sets `lastLoadReadable = false`
     * and config keeps the map it has rather than overwriting it).
     *
     * Both timeouts are reported through `console.error` with the key and the
     * store in the message, so the next occurrence lands in the error log
     * instead of looking like "still loading".
     * @param {string} op - Which read, e.g. `get`
     * @param {string} target - The key, or the store for a whole-store read
     * @param {string} storeName - Object store the read was against
     * @param {*} unreadable - What this read returns when it could not be made
     * @param {Function} run - Starts the read; called again for the retry
     * @returns {Promise<*>} The read's value, or `unreadable`
     * @private
     */
    async _guardedRead(op, target, storeName, unreadable, run) {
        // Captured before the read starts: whatever happens next, this caller
        // may only ever close *this* connection — see `_recoverWedgedConnection`.
        const generation = this._connectionGeneration;
        const started = Boolean(this.db);
        const opId = this._beginOp('read', op, target, storeName);
        const startedPerf = this._now();
        try {
            return await this._guardedReadBody(op, target, storeName, unreadable, run, generation, started);
        } finally {
            this._endOp(opId);
            this._noteIfSlow('read', op, target, storeName, startedPerf, opId);
        }
    }

    /**
     * Log one operation by key if it took longer than `SLOW_OP_THRESHOLD_MS`,
     * with the operations that were still in flight when it finished. An
     * operation queued behind a large write shows that write in `alongside`.
     * Called after `_endOp`, so the operation does not list itself.
     * @param {string} kind - 'read' or 'write'
     * @param {string} op - Which operation, e.g. `get`
     * @param {string} target - The key, or a description
     * @param {string} storeName - Object store
     * @param {number} startedPerf - `_now()` when it began
     * @param {number} opId - Its census id; operations begun before it are listed as started earlier
     * @private
     */
    _noteIfSlow(kind, op, target, storeName, startedPerf, opId) {
        const ms = this._now() - startedPerf;
        if (ms < SLOW_OP_THRESHOLD_MS) return;
        const alongside = [];
        for (const [id, entry] of this._outstanding) {
            if (alongside.length >= 5) break;
            alongside.push({
                kind: entry.kind,
                op: entry.op,
                target: entry.target,
                storeName: entry.storeName,
                startedEarlier: id < opId,
            });
        }
        this._slowOps.push({
            kind,
            op,
            target,
            storeName,
            ms: Math.round(ms),
            at: Date.now(),
            sincePageStartMs: Math.round(startedPerf),
            alongside,
        });
        if (this._slowOps.length > SLOW_OPS_KEPT) this._slowOps.shift();
    }

    /**
     * `_guardedRead`'s two attempts, with the census entry held open around them.
     * @param {string} op - Which read
     * @param {string} target - The key, or the store for a whole-store read
     * @param {string} storeName - Object store the read was against
     * @param {*} unreadable - What this read returns when it could not be made
     * @param {Function} run - Starts the read; called again for the retry
     * @param {number} generation - `_connectionGeneration` when the read began
     * @param {boolean} started - Whether there was a connection to start on
     * @returns {Promise<*>} The read's value, or `unreadable`
     * @private
     */
    async _guardedReadBody(op, target, storeName, unreadable, run, generation, started) {
        const firstStart = this._now();
        const first = started ? await this._raceReadTimeout(run()) : READ_WEDGED;
        if (started) this._recordDuration('read', storeName, this._now() - firstStart);
        if (first !== READ_WEDGED) return first;

        this._readTimeouts += 1;
        this._lastReadTimeout = { op, target, storeName, at: Date.now() };
        await this._recordTimeout({ kind: 'read', op, target, storeName, startedPerf: firstStart, started });
        console.error(
            started
                ? `[Storage] ${op}(${target}) on store ${storeName} did not complete within ${this.readTimeoutMs} ms — ` +
                      'the IndexedDB connection has stopped answering. Reopening it and retrying the read once.'
                : `[Storage] ${op}(${target}) on store ${storeName} could not be started — the connection is being ` +
                      'reopened. Waiting for it and retrying the read once, rather than answering with a default.'
        );

        if (await this._recoverWedgedConnection(generation)) {
            const secondStart = this._now();
            const retried = Boolean(this.db);
            const second = retried ? await this._raceReadTimeout(run()) : READ_WEDGED;
            if (retried) this._recordDuration('read', storeName, this._now() - secondStart);
            if (second !== READ_WEDGED) return second;
            this._readTimeouts += 1;
            await this._recordTimeout({
                kind: 'read',
                op,
                target,
                storeName,
                startedPerf: secondStart,
                started: retried,
            });
        }

        console.error(
            `[Storage] ${op}(${target}) on store ${storeName} could not be read on a reopened connection either — ` +
                'answering as unreadable. Settings and history reads will fall back rather than overwrite.'
        );
        return unreadable;
    }

    /**
     * Race one write against `writeTimeoutMs`.
     * @param {Promise<*>} writePromise - The write, which settles from IndexedDB events
     * @returns {Promise<*>} The write's result, or `WRITE_WEDGED` if the clock won
     * @private
     */
    _raceWriteTimeout(writePromise) {
        let timer;
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve(WRITE_WEDGED), this.writeTimeoutMs);
        });
        return Promise.race([writePromise, timeout]).finally(() => clearTimeout(timer));
    }

    /**
     * Run a write, and do not let it hang forever.
     *
     * What a timed-out write does *not* do is as deliberate as what it does.
     *
     * It is not dropped. The value stays in `pendingWrites` — that falls out of
     * answering `false`, which is the same answer an aborted transaction gives,
     * and both the debounced path and `flushAll` already requeue on it. Losing a
     * character's settings silently would be worse than the hang this replaces,
     * so nothing here throws the value away; `MAX_FLUSH_ATTEMPTS` is what keeps
     * the requeue from being forever.
     *
     * It is not retried here, and the connection is not reopened. This is where
     * writes part company with `_guardedRead`, which does both. A read has no
     * side effect, so re-running it on a new connection can only produce a
     * better answer. A write that timed out has an outstanding transaction that
     * may yet commit: a second transaction for the same key would then be two
     * writes of the same key committing in an order nobody controls, and on a
     * store that has stopped answering it is one more transaction queued behind
     * whatever is holding it. Reopening does not help either — the measurement
     * behind this whole change was that a *fresh* connection could not read the
     * `settings` store while the lock was held, because IndexedDB serialises a
     * store across every connection on the origin. Recovery by reconnect is the
     * read watchdog's job and it stays there; this one reports and answers.
     *
     * The connection-generation guard added to that watchdog does not reach
     * here for the same reason, and does not need to: a write that could not be
     * made answers `false`, which requeues the value, and a requeued value is a
     * whole write later — by then whichever reader was recovering has finished
     * and the next flush runs on whatever connection is current.
     * @param {string} op - Which write, e.g. `set`
     * @param {string} target - The key, or a description for a bulk write
     * @param {string} storeName - Object store the write was against
     * @param {*} unwritten - What this write returns when it did not report back
     * @param {Function} run - Starts the write
     * @returns {Promise<*>} The write's result, or `unwritten`
     * @private
     */
    async _guardedWrite(op, target, storeName, unwritten, run) {
        this._countWrite(storeName, target);
        const opId = this._beginOp('write', op, target, storeName);
        const startedPerf = this._now();
        let result;
        try {
            result = await this._raceWriteTimeout(run());
        } finally {
            this._recordDuration('write', storeName, this._now() - startedPerf);
            this._endOp(opId);
            this._noteIfSlow('write', op, target, storeName, startedPerf, opId);
        }
        if (result !== WRITE_WEDGED) return result;

        this._writeTimeouts += 1;
        this._lastWriteTimeout = { op, target, storeName, at: Date.now() };
        await this._recordTimeout({ kind: 'write', op, target, storeName, startedPerf });
        console.error(
            `[Storage] ${op}(${target}) on store ${storeName} did not complete within ${this.writeTimeoutMs} ms — ` +
                'the transaction is still outstanding and is holding that store against every tab. ' +
                'Reporting the write as failed; its value stays queued for the next flush.'
        );
        return unwritten;
    }

    /**
     * How many writes of this page were given up on. One counted between two calls was reported as failed and may
     * still land.
     * @returns {number}
     */
    writeTimeoutCount() {
        return this._writeTimeouts;
    }

    /**
     * The monotonic clock, where there is one.
     *
     * `performance.now()` because the measurement is of elapsed time and
     * `Date.now()` moves when the system clock does; the wall clock is still
     * recorded alongside, because "when" is what a person reads.
     * @returns {number} Milliseconds on a clock that only goes forward
     * @private
     */
    _now() {
        return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    }

    /**
     * Start the two signals that say whether the page was running.
     *
     * Called from `initialize()`. Idempotent, and safe with no `document` —
     * tests and any non-DOM consumer get the heartbeat and nothing else.
     *
     * The heartbeat is a one-second interval that stamps the clock and notices
     * when it comes back late. A page that is frozen, throttled or starved of
     * CPU runs no tasks, so the stamp does not happen on time and the shortfall
     * is wall time the page cannot account for. That is the only measurement
     * here that distinguishes "IndexedDB was slow" from "nothing was running" —
     * `pformance-panel.js` cannot see it, because it measures main-thread work
     * and an IndexedDB wait is off-thread.
     * @returns {void}
     */
    startInstrumentation() {
        if (this._heartbeatTimer) return;

        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            this._visibilityState = document.visibilityState ?? null;
            this._onVisibilityChange = () => {
                this._visibilityState = document.visibilityState;
                this._lastVisibilityChangeAt = Date.now();
                this._visibilityChanges += 1;
            };
            document.addEventListener('visibilitychange', this._onVisibilityChange);
        }

        this._heartbeatAt = this._now();
        this._heartbeatTimer = setInterval(() => this._beat(), HEARTBEAT_INTERVAL_MS);
        // Under Node a bare interval holds the process open; in a browser this
        // is not a function and the timer is a number.
        this._heartbeatTimer?.unref?.();
    }

    /**
     * Stop the heartbeat and the visibility listener.
     *
     * Not part of the page's lifecycle — a page that is ending takes its timers
     * with it, and a page frozen into the bfcache *wants* the heartbeat to come
     * back and report the freeze as lost time. This exists so a test can leave
     * no timer behind.
     * @returns {void}
     */
    stopInstrumentation() {
        if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
        this._heartbeatTimer = null;
        if (this._onVisibilityChange && typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', this._onVisibilityChange);
        }
        this._onVisibilityChange = null;
    }

    /**
     * One heartbeat: stamp the clock, and record whatever the page lost.
     * @private
     */
    _beat() {
        const now = this._now();
        const lost = now - this._heartbeatAt - HEARTBEAT_INTERVAL_MS;
        this._heartbeatAt = now;
        if (lost < HEARTBEAT_LOST_THRESHOLD_MS) return;

        this._lostMsTotal += lost;
        this._lostWindows.push({
            at: Date.now(),
            perfAt: now,
            lostMs: Math.round(lost),
            visibilityState: this._visibilityState,
        });
        if (this._lostWindows.length > LOST_WINDOWS_KEPT) this._lostWindows.shift();
    }

    /**
     * How much wall time the page failed to account for since a moment.
     *
     * Two parts, and the second is the one that matters on the path this was
     * built for. Recorded windows only exist once a heartbeat has run again; a
     * page that has just resumed from a stall runs the *expired* timeout first
     * as often as not, so at the instant a timeout is recorded the stall it sat
     * through may still be unreported. The overdue part of the current interval
     * is therefore measured directly rather than waited for.
     * @param {number} sincePerf - A `_now()` stamp to measure from
     * @returns {{lostMs: number, windows: number, overdueMs: number}} What was lost
     * @private
     */
    _lostSince(sincePerf) {
        let lostMs = 0;
        let windows = 0;
        for (const window of this._lostWindows) {
            if (window.perfAt > sincePerf) {
                lostMs += window.lostMs;
                windows += 1;
            }
        }
        const overdue = this._heartbeatTimer ? Math.max(0, this._now() - this._heartbeatAt - HEARTBEAT_INTERVAL_MS) : 0;
        const overdueMs = overdue >= HEARTBEAT_LOST_THRESHOLD_MS ? Math.round(overdue) : 0;
        return { lostMs: Math.round(lostMs) + overdueMs, windows, overdueMs };
    }

    /**
     * Note that an operation is outstanding, for the census.
     * @param {string} kind - 'read' or 'write'
     * @param {string} op - Which operation, e.g. `get`
     * @param {string} target - The key, or a description
     * @param {string} storeName - Object store
     * @returns {number} An id for `_endOp`
     * @private
     */
    _beginOp(kind, op, target, storeName) {
        const id = this._nextOpId;
        this._nextOpId += 1;
        this._outstanding.set(id, { kind, op, target, storeName, startedAt: Date.now(), startedPerf: this._now() });
        return id;
    }

    /**
     * Note that an operation settled.
     * @param {number} id - From `_beginOp`
     * @private
     */
    _endOp(id) {
        this._outstanding.delete(id);
    }

    /**
     * Add one operation's duration to its store's histogram.
     *
     * Per store because that is the shape of the hypothesis it has to answer: a
     * big periodic writer starving small reads is one store's story — the chat
     * history's up-to-256 KB record and every settings read live in `settings`
     * together — and a whole-database average hides it completely.
     * @param {string} kind - 'read' or 'write'
     * @param {string} storeName - Object store
     * @param {number} durationMs - How long it took
     * @private
     */
    _recordDuration(kind, storeName, durationMs) {
        let entry = this._durations.get(storeName);
        if (!entry) {
            entry = {
                reads: 0,
                writes: 0,
                readCounts: new Array(OP_DURATION_BUCKETS_MS.length + 1).fill(0),
                writeCounts: new Array(OP_DURATION_BUCKETS_MS.length + 1).fill(0),
                readMaxMs: 0,
                writeMaxMs: 0,
            };
            this._durations.set(storeName, entry);
        }
        let bucket = OP_DURATION_BUCKETS_MS.length;
        for (let index = 0; index < OP_DURATION_BUCKETS_MS.length; index += 1) {
            if (durationMs < OP_DURATION_BUCKETS_MS[index]) {
                bucket = index;
                break;
            }
        }
        if (kind === 'write') {
            entry.writes += 1;
            entry.writeCounts[bucket] += 1;
            if (durationMs > entry.writeMaxMs) entry.writeMaxMs = durationMs;
        } else {
            entry.reads += 1;
            entry.readCounts[bucket] += 1;
            if (durationMs > entry.readMaxMs) entry.readMaxMs = durationMs;
        }
    }

    /**
     * Count one transaction against its key.
     *
     * Transactions, not `set()` calls, because write amplification is about
     * what reaches IndexedDB: debouncing is meant to collapse many calls into
     * one write, and a key that shows up here hundreds of times is one where it
     * did not. The map stops growing at `WRITE_RATE_KEYS_TRACKED` so a caller
     * writing unbounded key names cannot turn diagnostics into a leak.
     * @param {string} storeName - Object store
     * @param {string} target - The key, or a description for a bulk write
     * @private
     */
    _countWrite(storeName, target) {
        const id = `${storeName}:${target}`;
        const seen = this._writeCounts.get(id);
        if (seen === undefined && this._writeCounts.size >= WRITE_RATE_KEYS_TRACKED) return;
        this._writeCounts.set(id, (seen || 0) + 1);
    }

    /**
     * Record a timeout together with everything needed to explain it.
     * @param {Object} event - The timeout
     * @param {string} event.kind - 'read' or 'write'
     * @param {string} event.op - Which operation
     * @param {string} event.target - The key, or a description
     * @param {string} event.storeName - Object store
     * @param {number} event.startedPerf - `_now()` when this attempt began
     * @param {boolean} [event.started] - False when the read never got a transaction
     * @returns {Promise<void>}
     * @private
     */
    async _recordTimeout({ kind, op, target, storeName, startedPerf, started = true }) {
        const at = Date.now();
        const lost = this._lostSince(startedPerf);
        const record = {
            kind,
            op,
            target,
            storeName,
            at,
            started,
            waitedMs: Math.round(this._now() - startedPerf),
            visibilityState: this._visibilityState,
            msSinceVisibilityChange: this._lastVisibilityChangeAt ? at - this._lastVisibilityChangeAt : null,
            lostMs: lost.lostMs,
            lostWindows: lost.windows,
            heartbeatOverdueMs: lost.overdueMs,
            outstanding: this._outstanding.size,
        };
        this._timeoutEvents.push(record);
        if (this._timeoutEvents.length > TIMEOUT_EVENTS_KEPT) this._timeoutEvents.shift();

        // Once per session: a quota that is nearly full is its own explanation
        // for slow writes, and taking it on every timeout would be one more
        // await on a path that is already in trouble.
        if (!this._estimateAtFirstTimeout) {
            this._estimateAtFirstTimeout = (await this.estimate()) || { unavailable: true, at };
        }
        record.estimate = this._estimateAtFirstTimeout;
    }

    /**
     * Remember that a key could not be read, for the performance export. Never throws.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @param {*} error - The request's or transaction's error
     * @private
     */
    _noteReadFailure(key, storeName, error) {
        try {
            const id = `${storeName}:${key}`;
            const known = this._readFailures.get(id);
            const text = error ? `${error.name || 'Error'}: ${error.message || ''}`.slice(0, 200) : 'unknown';
            if (known) {
                known.count += 1;
                known.lastAt = Date.now();
                known.error = text;
                return;
            }
            if (this._readFailures.size >= READ_FAILURE_CAP) {
                this._readFailures.delete(this._readFailures.keys().next().value);
            }
            this._readFailures.set(id, { store: storeName, key, count: 1, lastAt: Date.now(), error: text });
        } catch {
            // Bookkeeping for a diagnostic must never be what breaks a read
        }
    }

    /**
     * Get a value from storage
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name (default: 'settings')
     * @param {*} defaultValue - Default value if key doesn't exist
     * @returns {Promise<*>} The stored value or default
     */
    async get(key, storeName = 'settings', defaultValue = null) {
        if (!this.db && !(await this._awaitConnection())) {
            console.warn(`[Storage] Database not available, returning default for key: ${key}`);
            return defaultValue;
        }

        return this._guardedRead('get', key, storeName, defaultValue, () => this._runGet(key, storeName, defaultValue));
    }

    /**
     * The body of `get` — one transaction, settling from its events.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @param {*} defaultValue - Default value if the key is absent or unreadable
     * @returns {Promise<*>} The stored value or default
     * @private
     */
    _runGet(key, storeName, defaultValue) {
        return new Promise((resolve, _reject) => {
            try {
                const transaction = this.db.transaction([storeName], 'readonly');
                const store = transaction.objectStore(storeName);
                const request = store.get(key);

                request.onsuccess = () => {
                    this._noteReadable(key, storeName);
                    resolve(request.result != null ? request.result : defaultValue);
                };

                request.onerror = () => {
                    console.error(`[Storage] Failed to get key ${key}:`, request.error);
                    this._noteReadFailure(key, storeName, request.error);
                    this._noteDamagedRead(key, storeName, request.error);
                    resolve(defaultValue);
                };

                // A transaction that aborts (version change, quota, the tab
                // being frozen) can take the request's own events with it;
                // without this the promise never settles and every awaiting
                // caller hangs for the life of the page
                transaction.onabort = () => {
                    console.warn(`[Storage] Get transaction aborted for key ${key}:`, transaction.error);
                    this._noteReadFailure(key, storeName, transaction.error);
                    // This key's own transaction: an abort for a damaged record is still this record's
                    this._noteDamagedRead(key, storeName, transaction.error);
                    resolve(defaultValue);
                };
            } catch (error) {
                console.error(`[Storage] Get transaction failed for key ${key}:`, error);
                // A connection that went away mid-flight has said nothing about
                // this key; the watchdog reopens and retries rather than the
                // caller being handed a default it will happily write back.
                resolve(isConnectionGone(error) ? READ_WEDGED : defaultValue);
            }
        });
    }

    /**
     * Read several keys from one store in a single readonly transaction.
     *
     * A feature that needs a handful of its own records at startup used to
     * await them one after another, paying a round trip apiece; here every
     * get is issued on the same transaction and the result arrives together.
     * Semantics per key match `get` with a null default: a key that is absent,
     * stored as null, or could not be read maps to null.
     * @param {Array<string>} keys - Storage keys
     * @param {string} storeName - Object store name (default: 'settings')
     * @returns {Promise<Map<string, *>>} key → value, null where there was nothing to read
     */
    async getMany(keys, storeName = 'settings') {
        const result = new Map();
        for (const key of keys) result.set(key, null);
        if (keys.length === 0) return result;

        if (!this.db && !(await this._awaitConnection())) {
            console.warn(
                `[Storage] Database not available, returning defaults for ${keys.length} keys in ${storeName}`
            );
            return result;
        }

        return this._guardedRead('getMany', `${keys.length} keys`, storeName, result, () =>
            this._runGetMany(keys, storeName)
        );
    }

    /**
     * The body of `getMany` — one transaction carrying every key.
     * @param {Array<string>} keys - Storage keys
     * @param {string} storeName - Object store name
     * @returns {Promise<Map<string, *>>} key → value, null where there was nothing to read
     * @private
     */
    _runGetMany(keys, storeName) {
        const result = new Map();
        const unanswered = new Set();
        for (const key of keys) {
            result.set(key, null);
            unanswered.add(key);
        }

        return new Promise((resolve) => {
            let settled = false;
            // One record that cannot be read aborts the whole transaction, and with it the reads of the keys
            // beside it. Each key left without an answer is read again on its own transaction, so a healthy key
            // is never answered with the default because of its neighbor.
            const finish = async () => {
                if (settled) return;
                settled = true;
                const missed = [...unanswered];
                const reads = await Promise.all(missed.map((key) => this._runGet(key, storeName, null)));
                if (reads.includes(READ_WEDGED)) {
                    resolve(READ_WEDGED);
                    return;
                }
                missed.forEach((key, index) => result.set(key, reads[index]));
                resolve(result);
            };
            try {
                const transaction = this.db.transaction([storeName], 'readonly');
                const store = transaction.objectStore(storeName);
                let remaining = keys.length;
                const settleOne = () => {
                    remaining -= 1;
                    if (remaining === 0) finish();
                };
                // An aborted transaction may leave some requests without an event of their own
                transaction.onabort = finish;
                transaction.onerror = finish;

                for (const key of keys) {
                    const request = store.get(key);
                    request.onsuccess = () => {
                        unanswered.delete(key);
                        if (request.result != null) result.set(key, request.result);
                        settleOne();
                    };
                    request.onerror = () => {
                        this._confirmDamagedLater(key, storeName, request.error);
                        settleOne();
                    };
                }
            } catch (error) {
                console.error(`[Storage] getMany transaction failed for ${storeName}:`, error);
                resolve(isConnectionGone(error) ? READ_WEDGED : result);
            }
        });
    }

    /**
     * Read a key and say whether the read itself worked.
     *
     * `get` folds "the key is absent" and "the database could not be read"
     * into one default value, which is the right shape for a setting and the
     * wrong shape for a history: a writer that takes a failed read for an empty
     * record and writes it back has just erased the record. This returns
     * `null` when the read could not be trusted — database unavailable, a
     * transaction that failed — so a read-merge-write caller can decline to
     * write rather than write blind.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name (default: 'settings')
     * @returns {Promise<{found: boolean, value: *}|null>} The read, or null when it could not be made
     */
    async tryGet(key, storeName = 'settings') {
        if (!this.db && !(await this._awaitConnection())) {
            console.warn(`[Storage] Database not available, cannot read key: ${key}`);
            return null;
        }

        return this._guardedRead('tryGet', key, storeName, null, () => this._runTryGet(key, storeName));
    }

    /**
     * The body of `tryGet` — one transaction, settling from its events.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @returns {Promise<{found: boolean, value: *}|null>} The read, or null when it could not be made
     * @private
     */
    _runTryGet(key, storeName) {
        return new Promise((resolve) => {
            try {
                const transaction = this.db.transaction([storeName], 'readonly');
                const store = transaction.objectStore(storeName);
                const request = store.get(key);

                request.onsuccess = () => {
                    const value = request.result;
                    this._noteReadable(key, storeName);
                    resolve(value != null ? { found: true, value } : { found: false, value: null });
                };

                request.onerror = () => {
                    console.error(`[Storage] Failed to read key ${key}:`, request.error);
                    this._noteReadFailure(key, storeName, request.error);
                    this._noteDamagedRead(key, storeName, request.error);
                    resolve(null);
                };

                // An abort is exactly the "could not be trusted" case this
                // method exists to report, and it must not hang instead
                transaction.onabort = () => {
                    console.warn(`[Storage] Read transaction aborted for key ${key}:`, transaction.error);
                    this._noteReadFailure(key, storeName, transaction.error);
                    this._noteDamagedRead(key, storeName, transaction.error);
                    resolve(null);
                };
            } catch (error) {
                console.error(`[Storage] Read transaction failed for key ${key}:`, error);
                resolve(isConnectionGone(error) ? READ_WEDGED : null);
            }
        });
    }

    /**
     * `tryGet` for several keys of one store, on one readonly transaction.
     *
     * All or nothing: when any read fails, or the transaction aborts, the answer is `null` and not a
     * partial map, so a caller that must tell "absent" from "unreadable" per key re-reads them one by
     * one (`tryGet`) and learns exactly which.
     * @param {Array<string>} keys - Storage keys
     * @param {string} storeName - Object store name (default: 'settings')
     * @returns {Promise<Map<string, {found: boolean, value: *}>|null>} key → read, or null when the batch could
     *   not be trusted
     */
    async tryGetMany(keys, storeName = 'settings') {
        if (keys.length === 0) return new Map();
        if (!this.db && !(await this._awaitConnection())) {
            console.warn(`[Storage] Database not available, cannot read ${keys.length} keys in ${storeName}`);
            return null;
        }

        return this._guardedRead('tryGetMany', `${keys.length} keys`, storeName, null, () =>
            this._runTryGetMany(keys, storeName)
        );
    }

    /**
     * The body of `tryGetMany` — one transaction carrying every key.
     * @param {Array<string>} keys - Storage keys
     * @param {string} storeName - Object store name
     * @returns {Promise<Map<string, {found: boolean, value: *}>|null>} The reads, or null when any failed
     * @private
     */
    _runTryGetMany(keys, storeName) {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (value) => {
                if (settled) return;
                settled = true;
                resolve(value);
            };
            try {
                const transaction = this.db.transaction([storeName], 'readonly');
                const store = transaction.objectStore(storeName);
                const result = new Map();
                const pending = { count: keys.length };
                transaction.onabort = () => {
                    console.warn(`[Storage] tryGetMany transaction aborted for ${storeName}:`, transaction.error);
                    finish(null);
                };
                transaction.onerror = () => finish(null);
                for (const key of keys) {
                    const request = store.get(key);
                    request.onsuccess = () => {
                        const value = request.result;
                        result.set(key, value != null ? { found: true, value } : { found: false, value: null });
                        pending.count -= 1;
                        if (pending.count === 0) finish(result);
                    };
                    request.onerror = () => {
                        console.error(`[Storage] Failed to read key ${key}:`, request.error);
                        this._noteReadFailure(key, storeName, request.error);
                        this._confirmDamagedLater(key, storeName, request.error);
                        finish(null);
                    };
                }
            } catch (error) {
                console.error(`[Storage] tryGetMany transaction failed for ${storeName}:`, error);
                finish(isConnectionGone(error) ? READ_WEDGED : null);
            }
        });
    }

    /**
     * Set a value in storage (debounced by default)
     * @param {string} key - Storage key
     * @param {*} value - Value to store
     * @param {string} storeName - Object store name (default: 'settings')
     * @param {boolean} immediate - If true, save immediately without debouncing
     * @param {{fold?: (stored: *, value: *) => *, onLanded?: () => void, onRolledBack?: () => void, retry?: boolean,
     *   keepFailed?: boolean}} [options] - `fold` makes the write a
     *   read-fold-write in one transaction, run when the write actually lands (after the
     *   debounce): it is handed what is stored then and the value queued, and answers what to
     *   put. For a record several tabs (or a sync pull) write, kept in memory by one of them.
     *   The newest `set` of a key brings its own fold; a debounced value keeps the fold it came with.
     *   `onLanded` is called when a transaction holding this write commits, and only then. The promise cannot
     *   say that: it answers false for a write that is retried later or commits after its timeout, and true for
     *   one a newer write replaced. It travels with the queued value through every retry, and is dropped with it
     *   when a newer write takes the key, so a newer write must carry whatever the older one still owed.
     *   `onRolledBack` is called when a transaction that tried this write aborts; a write that was refused with
     *   no transaction, or that has not answered, calls neither.
     *   `retry` (with a `fold`) queues the write when an immediate try of it fails, or when no connection could be
     *   had, so the debounce timer, `flushAll()` and the page-close flush try it again. The promise still answers
     *   false at once. For a writer that keeps its unsaved edits until `onLanded` (`utils/owed-edits.js`): a newer
     *   `retry` write of the key replaces an older one, so it must carry what that one owed, and a retry stands
     *   down without `onLanded` when the key was written by anyone else since the first try (see `_retryEntry`).
     *   `keepFailed` (with a `fold` that merges two values of the record) says a newer value does not stand for one
     *   whose write failed: the failed value is folded under the newer one, once, so both go out. For a writer that
     *   forgets a value once it has handed it over (a record reset by a character switch and loaded from disk again).
     * @returns {Promise<boolean>} Success status
     */
    async set(key, value, storeName = 'settings', immediate = false, options = {}) {
        const fold = typeof options?.fold === 'function' ? options.fold : null;
        const listeners = listenersOf(options);
        const keepFailed = Boolean(fold) && options.keepFailed === true;
        if (this._refuseDuringRestore(key, storeName, 'save')) return false;
        // Told now, not at commit: a debounced value sits here for seconds
        // before IndexedDB sees it, and a listener asking "has anything been
        // written?" in that window must hear yes. The commit announces again.
        this._emitWrite(storeName, [key], 'local');

        // The page has said goodbye and the connection is closing (see
        // `closeForTeardown`), so this cannot be written now — but writers do
        // still run at that point: any `beforeunload`/`pagehide` listener
        // registered after the entrypoint's, and the character-activity
        // projection is one. Queue rather than refuse, and ignore `immediate`,
        // because there is no longer an immediate to be had: on a page being
        // destroyed the value is no worse off than it was, and on a page being
        // frozen into the bfcache the queue comes back with it and the next
        // flush writes it.
        const asked = ++this._askedCount;
        if (!fold || options.retry === true) this._replaceWaiting(`${storeName}:${key}`, asked);
        const queued = () =>
            immediate
                ? this._queueHeld(key, value, storeName, fold, listeners, asked, keepFailed)
                : this._debouncedSave(key, value, storeName, fold, listeners, true, asked, keepFailed);
        if (this._closingForTeardown) return queued();

        const retry =
            fold && options.retry === true ? this._retryEntry(key, value, storeName, fold, listeners, asked) : null;
        if (!this.db) {
            const connected = await this._awaitConnection({
                onClose: () => {
                    // From here the queue keeps it
                    if (retry) this._dropRetryGuard(retry.commit.guard);
                    return retry?.commit.guard.replaced ? false : queued();
                },
            });
            if (connected.queued !== undefined) return connected.queued;
            if (retry?.commit.guard.replaced) {
                this._dropRetryGuard(retry.commit.guard);
                return false;
            }
            if (!connected) {
                console.warn(`[Storage] Database not available, cannot save key: ${key}`);
                if (retry) this._queueRetry(key, retry);
                return false;
            }
        }

        // A restore can finish while this caller is waiting for a connection.
        if (this._refuseDuringRestore(key, storeName, 'save')) {
            if (retry) this._dropRetryGuard(retry.commit.guard);
            return false;
        }

        if (immediate && this._heldWrite(storeName, [key])) {
            // The queue keeps it in order with what is asked for meanwhile, and lands it when the restore is over
            if (retry) this._dropRetryGuard(retry.commit.guard);
            return this._queueHeld(key, value, storeName, fold, listeners, asked, keepFailed);
        }
        if (immediate) {
            return this._writeNow(key, value, storeName, fold, listeners, retry, asked, keepFailed);
        } else {
            // From here the queue keeps it, as it does any debounced write
            if (retry) this._dropRetryGuard(retry.commit.guard);
            return this._debouncedSave(key, value, storeName, fold, listeners, true, asked, keepFailed);
        }
    }

    /**
     * Queue an immediate write a restore is holding (see `holdWrites`). Waiting it out instead let a newer debounced
     * save be queued meanwhile, which the older one then took for a queued value to supersede.
     *
     * Written when asked for, it would have gone over what was queued, and later folds over it: so they do here.
     * @param {string} key - Storage key
     * @param {*} value - Value to store
     * @param {string} storeName - Object store name
     * @param {Function|null} fold - See `set`
     * @param {Object|null} listeners - See `listenersOf`
     * @param {number} asked - When it was asked for (see `_askedCount`)
     * @param {boolean} keepFailed - See `set`
     * @returns {Promise<boolean>} Whether it was written
     * @private
     */
    _queueHeld(key, value, storeName, fold, listeners, asked, keepFailed) {
        const timerKey = `${storeName}:${key}`;
        const older = this.pendingWrites.get(timerKey);
        // `over` is what marks a queued fold as one the next goes over instead of replacing (see `_foldBeneath`)
        if (older?.fold) older.over ??= [];
        const written = this._debouncedSave(key, value, storeName, fold, listeners, true, asked, keepFailed);
        if (fold) this.pendingWrites.get(timerKey).over ??= [];
        return written;
    }

    /**
     * Queue a replacement (a save of several keys, a delete) whose page closed while a restore was holding it, for a
     * page that comes back. It keeps its place: over what was asked for before it, under what was asked for since.
     * @param {string} key - Storage key
     * @param {*} value - Value to store
     * @param {string} storeName - Object store name
     * @param {Function|null} fold - The fold that deletes, or null for a plain value
     * @param {number} asked - When it was asked for (see `_askedCount`)
     * @returns {Promise<boolean>} Whether it was written, itself or under the newer save
     * @private
     */
    _queueWaited(key, value, storeName, fold, asked) {
        const timerKey = `${storeName}:${key}`;
        const newer = this.pendingWrites.get(timerKey);
        if (!newer || newer.commit.asked < asked) {
            const written = this._debouncedSave(key, value, storeName, fold, null, false, asked);
            // For a later fold to go over it instead of replacing it (see `_foldBeneath`)
            if (fold) this.pendingWrites.get(timerKey).over ??= [];
            return written;
        }
        // Of several under one save only the last counts, each replacing the one before
        if (newer.fold && !(newer.under?.asked > asked)) {
            const own = newer.under?.own ?? { fold: newer.fold, over: newer.over, opaque: newer.opaque };
            const entry = { value, fold, over: own.over, commit: { landed: false, asked } };
            // As `entryOver`: what it was already standing on is in its fold alone, not in its value
            const opaque = Boolean(own.opaque || own.over?.length || newer.held);
            newer.commit.aborted = false;
            Object.assign(newer, foldOverQueued(own.fold, key, newer.value, entry), { opaque, under: { own, asked } });
        }
        return new Promise((resolve) => newer.resolvers.push(resolve));
    }

    /**
     * An immediate write, superseding whatever the debounce queue holds for the key.
     *
     * Without the supersede, `set(key, v, store, true)` went straight to IndexedDB
     * and left an older value still armed on a 3 s timer for the same key — which
     * then landed on top of it. "Immediate" is not only about when the write
     * happens; it is a claim to be the current value of the key, and a queued
     * write to that key predates it by definition.
     * @param {string} key - Storage key
     * @param {*} value - Value to store
     * @param {string} storeName - Object store name
     * @param {Function|null} [fold] - See `set`
     * @param {Object|null} [listeners] - See `listenersOf`
     * @param {Object|null} [retry] - This write as `_retryEntry` made it, to queue if it fails
     * @param {number} [asked] - When it was asked for (see `_askedCount`)
     * @param {boolean} [keepFailed=false] - See `set`; a failure queues this value
     * @returns {Promise<boolean>} Success status
     * @private
     */
    async _writeNow(
        key,
        value,
        storeName,
        fold = null,
        listeners = null,
        retry = null,
        asked = ++this._askedCount,
        keepFailed = false
    ) {
        const timerKey = `${storeName}:${key}`;
        const superseded = this._supersedePending(timerKey);
        // A plain value is a replacement: nothing older may be carried or put back over it. A fold builds on
        // what an outstanding carrier holds, and takes it over from that carrier.
        if (!fold) this._replaceKey(timerKey);
        const queued = fold ? this._absorbCarried(key, timerKey, superseded) : superseded;
        // A carried entry this took over is folded beneath it whatever its kind: the carrier no longer keeps it
        const absorbed = queued && queued !== superseded;
        let beneath = absorbed ? queued : this._foldBeneath(timerKey, fold, queued, true, true);
        // What goes in the queue if this fails, and what a newer write of the key takes over meanwhile: this write
        // when it is to be retried, over the older one it folded over, else that older one alone
        let kept = beneath;
        if (retry) kept = { ...retry, ...retryOver(key, retry.part, beneathRetry(beneath)) };
        const commit = retry ? retry.commit : { landed: false, asked };
        // Refused levels are folded into one value, or a store that keeps refusing would stack one per save
        const flat = !retry && keepFailed && beneath ? flatten(key, fold, beneath) : null;
        let writers = listeners ? [listeners] : [];
        if (flat) {
            value = foldValues(fold, key, flat.value, value);
            beneath = flat.below;
            writers = [...flat.writers, ...writers];
            listeners = allOf(writers, key);
        }
        const composed = beneath ? foldOverQueued(fold, key, value, beneath) : null;
        // A `keepFailed` value is queued too if this fails, over whatever it was folded over (a queued clear
        // included, which is applied beneath it, never folded into it)
        if (!retry && keepFailed) {
            kept = { value, storeName, fold, listeners, commit, keepFailed, holdsFailed: true, writers };
            // Landing it later still lands, and tells the writer of, what it stands on
            if (composed) Object.assign(kept, composed, { listeners: this._carriedListeners(key, beneath, listeners) });
        } else if (flat) kept = beneath;
        const carry = kept ? this._carry(timerKey, kept) : null;
        if (retry && beneath) beneath.commit.tried = true;
        // What would be queued is marked landed by this very transaction, even one committing after the watchdog
        let told = listeners;
        if (retry) told = this._entryListeners(key, retry);
        else if (kept !== beneath) told = this._entryListeners(key, { storeName, commit, listeners, over: kept.over });
        const folded = composed ? composed.fold : fold;
        let success;
        try {
            success = await this._saveToIndexedDB(
                key,
                value,
                storeName,
                retry ? noteStoredFor(retry.commit.guard, folded) : folded,
                // Landing this transaction lands the write it folded over too, even after the watchdog gave up
                beneath ? this._carriedListeners(key, beneath, told) : told,
                commit
            );
        } finally {
            if (carry) this._releaseCarry(timerKey, carry);
        }
        // The coalesced callers were awaiting a write to this key; this is it.
        for (const resolve of superseded?.resolvers || []) resolve(success);
        // The write this one folded over was the newest word on the key until now; a failed one must not drop it
        // (as `update` does). Unless it commits after all, having only been slow: then it is on disk. Or a
        // replacement was asked for meanwhile: then it is the newest word, and the old write must not follow it.
        if (!success && kept && !kept.commit.landed && !carry.superseded) {
            if (retry) this._queueRetry(key, kept);
            else this._requeue(key, kept);
        }
        return success;
    }

    /**
     * A folding write as an entry that can be queued if it fails, and the guard that decides whether a later try
     * of it may still write.
     *
     * A retry can run seconds later (the timer) or hours later (a flush), and its fold says what the player wanted
     * then. Another tab, or a sync pull, may have stored a newer choice since, and nothing in the record says so.
     * So a retry writes only when nobody else is known to have written the key since the first try: no commit to
     * it was heard (one of a write this tab was asked for earlier aside, since this one is the newer choice), and the record is still what the first try read. A first try that
     * read nothing (no connection, a wedged store) has only the first test, and stands down when other tabs
     * cannot be heard. Standing down leaves the record as it is and does not call `onLanded`: the writer still
     * owes the edit, and its next save carries it.
     * @param {string} key - Storage key
     * @param {*} value - Value asked for
     * @param {string} storeName - Object store name
     * @param {Function} fold - See `set`
     * @param {Object|null} listeners - See `listenersOf`
     * @param {number} asked - When it was asked for (see `_askedCount`)
     * @returns {Object} An entry shaped like a `pendingWrites` one, for `_queueRetry`
     * @private
     */
    _retryEntry(key, value, storeName, fold, listeners, asked) {
        const guard = {
            timerKey: `${storeName}:${key}`,
            number: asked,
            // Listening from now on, so a commit made while this write is outstanding is heard
            audible: Boolean(this._listenForOtherTabs()?.onmessage),
            overtaken: false,
            replaced: false,
            seen: null,
        };
        this._retryGuards.add(guard);
        const part = { value, fold, guard, stoodDown: false, carried: null };
        return {
            value,
            storeName,
            commit: { landed: false, guard, asked },
            listeners: {
                onLanded: () => {
                    if (!part.stoodDown) tellWriter(listeners, 'onLanded', key);
                },
                onRolledBack: () => tellWriter(listeners, 'onRolledBack', key),
            },
            ...retryOver(key, part, null),
        };
    }

    /**
     * Queue a `retry` write that failed, on a fresh debounce timer. Whichever of it and a write already queued was
     * asked for later is the newer word: a later one stays (it carries this one's edits), an earlier one goes
     * beneath this, or is replaced when it is only an older retry.
     * @param {string} key - Storage key
     * @param {Object} entry - From `_retryEntry`, perhaps over another write
     * @returns {void}
     * @private
     */
    _queueRetry(key, entry) {
        const timerKey = `${entry.storeName}:${key}`;
        const queued = this.pendingWrites.get(timerKey);
        if (queued && queued.commit.asked > entry.commit.asked) {
            // The write this one went over is somebody else's, and still has to go out
            if (entry.beneath) this._requeue(key, entry);
            this._dropRetryGuard(entry.commit.guard);
            return;
        }
        const older = beneathRetry(queued);
        const next = older ? { ...entry, ...entryOver(key, entry, older) } : entry;
        this._debouncedSave(key, next.value, next.storeName, next.fold, next.listeners, false);
        const { over, commit, part, beneath } = next;
        Object.assign(this.pendingWrites.get(timerKey), { fold: next.fold, over, commit, part, beneath });
    }

    /**
     * Stop watching for other writers of a key on behalf of a `retry` write, and of the older ones it stands for,
     * which must not write any more: nothing would tell them of a newer choice.
     * @param {{timerKey: string, number: number}} guard - Its guard
     * @returns {void}
     * @private
     */
    _dropRetryGuard(guard) {
        for (const held of this._retryGuards) {
            if (held.timerKey !== guard.timerKey || held.number > guard.number) continue;
            if (held !== guard) held.overtaken = true;
            this._retryGuards.delete(held);
        }
    }

    /**
     * A write asked for now stands for every `retry` write of the key asked for earlier: a newer `retry` write
     * carries its edits, a plain one replaces the record. An earlier one still waiting for a connection notices only
     * up to a poll after the connection is back, when this one has already been written or queued, and would then
     * go over it.
     * @param {string} timerKey - `${storeName}:${key}`
     * @param {number} asked - When this write was asked for (see `_askedCount`)
     * @returns {void}
     * @private
     */
    _replaceWaiting(timerKey, asked) {
        for (const guard of this._retryGuards) {
            if (guard.timerKey === timerKey && guard.number < asked) guard.replaced = true;
        }
    }

    /**
     * Someone committed these keys: an outstanding `retry` write of one is no longer known to be the newest word.
     * @param {string|null} storeName - The store written, or null for "unknown"
     * @param {Array<string>|null} keys - The keys written, or null when not listed
     * @param {(key: string) => number} [askedOf] - When this tab was asked for the write that landed a key. A retry
     *   asked for later is still the newest word. Left out for another tab's write or a sync pull's: always newer
     * @returns {void}
     * @private
     */
    _markOvertaken(storeName, keys, askedOf = () => Infinity) {
        if (this._retryGuards.size === 0) return;
        for (const guard of this._retryGuards) {
            if (storeName !== null && !guard.timerKey.startsWith(`${storeName}:`)) continue;
            const key = storeName === null ? null : guard.timerKey.slice(storeName.length + 1);
            if (keys && !keys.includes(key)) continue;
            if (askedOf(key) <= guard.number) continue;
            guard.overtaken = true;
        }
    }

    /**
     * Drop the debounced write outstanding for a key, and hand back what was dropped.
     *
     * Used by the two paths that state a key's value outright — an immediate `set`
     * and a `delete`. Both are the newest word on the key, so a queued older value
     * must not survive them.
     *
     * The generation bump covers the narrower case a cancelled timer cannot: a timer
     * that has already fired and is awaiting its own transaction has taken its entry
     * out of the queue, so there is nothing here to cancel. It cannot be stopped, but
     * its transaction was opened before ours and so commits before ours; the bump is
     * what stops its *failure* path from requeueing the stale value behind us.
     * @param {string} timerKey - `${storeName}:${key}`
     * @returns {{value: *, storeName: string, resolvers: Array<Function>, generation: number}|null}
     *   The cancelled entry, or null when nothing was queued
     * @private
     */
    _supersedePending(timerKey) {
        const timer = this.saveDebounceTimers.get(timerKey);
        if (timer) clearTimeout(timer);
        this.saveDebounceTimers.delete(timerKey);

        const pending = this.pendingWrites.get(timerKey);
        const generation = this._writeGeneration.get(timerKey);
        if (generation !== undefined) this._writeGeneration.set(timerKey, generation + 1);
        if (!pending) return null;

        this.pendingWrites.delete(timerKey);
        this._flushFailures.delete(timerKey);
        return pending;
    }

    /**
     * A replacement of a key (an immediate plain `set`, a `delete`, a `setMany`) was asked for. The debounced
     * write still travelling is no longer something to carry, and an older write an outstanding `update` or
     * immediate fold carries is no longer something to put back if that fails (see `_carriers`).
     * @param {string} timerKey - `${storeName}:${key}`
     * @returns {void}
     * @private
     */
    _replaceKey(timerKey) {
        this._inFlightEntries.delete(timerKey);
        for (const token of this._carriers.get(timerKey) || []) token.superseded = true;
    }

    /**
     * Register a write that carries an older one of the key (see `_carriers`), and note that the older one has
     * been tried, so a later plain try of it checks first whether this one landed it (see `_runSave`).
     * @param {string} timerKey - `${storeName}:${key}`
     * @param {Object|null} entry - The write carried, if any
     * @returns {{superseded: boolean}} The token, for `_releaseCarry`
     * @private
     */
    _carry(timerKey, entry) {
        if (entry) startAttempt(entry.commit);
        const token = { superseded: false, entry: entry || null };
        const tokens = this._carriers.get(timerKey);
        if (tokens) tokens.add(token);
        else this._carriers.set(timerKey, new Set([token]));
        return token;
    }

    /**
     * @param {string} timerKey - `${storeName}:${key}`
     * @param {{superseded: boolean}} token - From `_carry`
     * @returns {void}
     * @private
     */
    _releaseCarry(timerKey, token) {
        const tokens = this._carriers.get(timerKey);
        if (!tokens) return;
        tokens.delete(token);
        if (tokens.size === 0) this._carriers.delete(timerKey);
    }

    /**
     * Take over the write an outstanding carrier holds for a key, for a newer write that builds on the key.
     *
     * The carrier stands down (it no longer puts the write back if it fails), and the newer write owns it: it
     * lands it, or puts it back when it fails itself. That is only safe because the newer write takes the
     * entry into the value it writes: the caller folds the returned entry beneath its own write, a queued fold
     * is composed over the carried entry (a fold over a fold included: repeating an idempotent merge is mild,
     * losing an edit is not), and only a queued plain value, a replacement, drops it.
     * @param {string} key - Storage key
     * @param {string} timerKey - `${storeName}:${key}`
     * @param {Object|null} queued - The entry the newer write took from the queue, if any
     * @returns {Object|null} The entry the newer write carries: `queued` (perhaps composed), or the carried one
     * @private
     */
    _absorbCarried(key, timerKey, queued) {
        let carried = null;
        for (const token of this._carriers.get(timerKey) || []) {
            // A token with no entry carries nothing: it only watches for the key being replaced
            if (token.superseded || !token.entry) continue;
            token.superseded = true;
            // A carrier that started later took over any earlier one's entry, so the last is the newest
            if (token.entry && !token.entry.commit.landed) carried = token.entry;
        }
        if (!carried) return queued;
        if (!queued) return carried;
        if (queued.fold && !queued.over?.includes(carried.commit)) {
            Object.assign(queued, entryOver(key, queued, carried));
        }
        return queued;
    }

    /**
     * What an immediate fold that folded over an older write reports to: its own writer, and the older write's,
     * which lands (or rolls back) with it, as a write `update` carries does.
     * @param {string} key - Storage key
     * @param {Object} entry - The write folded over
     * @param {Object|null} listeners - The immediate write's own (see `listenersOf`)
     * @returns {{onLanded: Function, onRolledBack: Function}}
     * @private
     */
    _carriedListeners(key, entry, listeners) {
        const under = commitsUnder(entry);
        return {
            onLanded: () => {
                // An in-flight write whose own transaction committed first has told its writer already
                if (!entry.commit.landed) this._noteCommitted(key, entry);
                tellWriter(listeners, 'onLanded', key);
                // Only now: whoever is under has been told first
                markLanded(under);
            },
            onRolledBack: () => {
                if (!entry.commit.landed) tellRolledBack(entry, key);
                tellWriter(listeners, 'onRolledBack', key);
            },
        };
    }

    /**
     * The write a new folding write of a key goes over, if it must: a plain write still queued, or one in flight.
     *
     * A plain write is a replacement (a reset, a purge) and a fold asked for after it folds into its value, not
     * the disk (see `foldOverQueued`). One whose timer already fired is out of the queue and travelling; the new
     * write's generation bump stops it requeueing if it fails, so the fold carries it too. `foldOverQueued` folds
     * over the disk instead once that write commits.
     * @param {string} timerKey - `${storeName}:${key}`
     * @param {Function|null} fold - The new write's fold
     * @param {Object|null} queued - The entry still queued for the key, if any
     * @param {boolean} [withInFlight=true] - False when requeueing the in-flight entry itself
     * @param {boolean} [anyKind=false] - Fold over a folding entry too. An immediate write stops the entry it
     *   supersedes retrying, so it takes it into its value whatever its kind, as `update` does; a debounced one
     *   keeps the queue's rule that the newest fold's value stands for the older one's
     * @returns {Object|null} The entry to fold over, or null to fold over the disk
     * @private
     */
    _foldBeneath(timerKey, fold, queued, withInFlight = true, anyKind = false) {
        if (!fold) return null;
        const beneath = queued || (withInFlight ? this._inFlightEntries.get(timerKey) : null) || null;
        return beneath && (anyKind || !beneath.fold || beneath.over) ? beneath : null;
    }

    /**
     * Internal: Save to IndexedDB (immediate)
     * @private
     */
    async _saveToIndexedDB(key, value, storeName, fold = null, listeners = null, commit = null) {
        // The debounced flush reaches here without `set`'s guard; a write that
        // lands in a reconnect gap waits it out the same way (a refused
        // debounced write is requeued by the caller, so this only shortens the
        // retry) — and `this.db` is then read inside the promise, not before
        // On its way again, though no transaction is open yet
        if (commit) commit.aborted = false;
        if (!this.db && !(await this._awaitConnection())) {
            console.warn(`[Storage] Database not available, cannot save key: ${key}`);
            return false;
        }
        if (this._heldWrite(storeName, [key])) await this._waitOutHolds(storeName, [key]);
        // Timer writes reach this path without set()'s post-reconnect check.
        if (this._refuseDuringRestore(key, storeName, 'save')) return false;
        return this._guardedWrite('set', key, storeName, false, () =>
            this._runSave(key, value, storeName, fold, listeners, commit)
        );
    }

    /**
     * Internal: the body of `_saveToIndexedDB`, without the watchdog.
     * @param {string} key - Storage key
     * @param {*} value - Value to store
     * @param {string} storeName - Object store name
     * @param {Function|null} [fold] - Read the key in the same transaction and write `fold(stored, value)`
     * @param {Object|null} [listeners] - See `listenersOf`; told even when the watchdog has given up by then
     * @param {{landed: boolean}|null} [commit] - The queued write's commit record. A folding write whose commit
     *   landed while it waited (a slow earlier try finished) is not folded a second time
     * @returns {Promise<boolean>} Whether the write landed
     * @private
     */
    _runSave(key, value, storeName, fold = null, listeners = null, commit = null) {
        const failuresAtStart = this._quotaFailures;
        return new Promise((resolve, _reject) => {
            let settled = false;
            let skipped = false;
            // A write tried before may have landed in that slow try, or with a write that carried it: a later try
            // checks before writing. Its first try writes at once.
            const recheck = Boolean(commit?.tried);
            const attempt = commit ? startAttempt(commit) : 0;
            /**
             * Resolve once, whichever of request/transaction reports first.
             * A quota failure fires both `request.onerror` and the transaction's
             * abort, and a promise that resolves twice hides the second one.
             * @param {boolean} success - Whether the write landed
             * @param {*} error - The error to classify, if it did not
             */
            const settle = (success, error) => {
                if (settled) return;
                settled = true;
                if (!success && this._isQuotaError(error)) {
                    this._handleQuotaExceeded(key, storeName, error);
                }
                resolve(success);
            };

            try {
                const transaction = this.db.transaction([storeName], 'readwrite');
                const store = transaction.objectStore(storeName);
                const put = (next) => {
                    if (next !== FOLD_DELETE) this._noteLargeWrite(key, storeName, next);
                    const request = next === FOLD_DELETE ? store.delete(key) : store.put(next, key);

                    // Not settled here: a request that succeeds can still be lost
                    // to a transaction that aborts at commit, and a caller acting
                    // on "written" (a snapshot that stops the next write, a fold
                    // that took entries into memory) would be acting on nothing
                    request.onerror = () => {
                        console.error(`[Storage] Failed to save key ${key}:`, request.error);
                        settle(false, request.error);
                    };
                };

                if (fold || recheck) {
                    // Read and written in this one transaction, so nothing another
                    // tab commits can land between the two
                    const read = store.get(key);
                    read.onsuccess = () => {
                        // Every earlier transaction on the store has finished by now: if one of them committed
                        // this write, the disk holds it, perhaps folded into a newer value. Folding it again would
                        // count it twice; writing a plain value again would undo what was folded over it.
                        if (commit?.landed) {
                            skipped = true;
                            return;
                        }
                        put(fold ? foldForWrite(fold, key, value, read.result) : value);
                    };
                    read.onerror = (event) => {
                        if (!fold) {
                            // The check read of a plain value: a record the read cannot return (damaged) is still
                            // written over, as a plain write always did. Handled, so the transaction carries on.
                            event?.preventDefault?.();
                            if (commit?.landed) skipped = true;
                            else put(value);
                            return;
                        }
                        console.error(`[Storage] Failed to read key ${key} before writing it:`, read.error);
                        settle(false, read.error);
                    };
                } else {
                    put(value);
                    commitNow(transaction);
                }

                // The commit, not the request, is what proves there was room
                transaction.oncomplete = () => {
                    if (skipped) {
                        settle(true, null);
                        return;
                    }
                    this._noteWriteCommitted(failuresAtStart);
                    this._announceCommit(storeName, [key], commit ? () => commit.asked : undefined);
                    // Written over (or deleted): whatever was damaged on disk is not what the key holds now
                    this._noteReadable(key, storeName);
                    tellWriter(listeners, 'onLanded', key);
                    settle(true, null);
                };
                transaction.onerror = () => {
                    console.error(`[Storage] Save transaction failed for key ${key}:`, transaction.error);
                    settle(false, transaction.error);
                };

                // A quota failure aborts the whole transaction; without this the
                // only signal is a request error the browser may not deliver
                transaction.onabort = () => {
                    console.error(`[Storage] Save transaction aborted for key ${key}:`, transaction.error);
                    // Says nothing once a later try is out
                    if (commit && commit.attempt === attempt) commit.aborted = true;
                    tellWriter(listeners, 'onRolledBack', key);
                    settle(false, transaction.error);
                };
            } catch (error) {
                console.error(`[Storage] Save transaction failed for key ${key}:`, error);
                settle(false, error);
            }
        });
    }

    /**
     * Read a key, compute its next value, and write it, in one readwrite transaction.
     *
     * For a record several tabs write. IndexedDB runs readwrite transactions over
     * the same store one at a time across every connection on the origin, so no
     * other tab's write can land between this read and this write — which a
     * `tryGet` followed by a `set` cannot promise: both tabs read, both write, and
     * the second write erases the first one's lines.
     *
     * The transaction is opened before the first `await` whenever the connection is
     * up, so a `storage.onBeforeTeardown` listener can call this and still land.
     * After the teardown close it answers null: a read-merge-write cannot be queued.
     *
     * `mutate` runs inside the transaction and must be synchronous; it is handed
     * the stored value (`undefined` when nothing is stored) and returns the value
     * to write, or `undefined` to write nothing. A value still queued by the
     * debounced `set` for the same key is newer than the disk, so it is what
     * `mutate` is handed, and the queued write is folded into this one.
     *
     * It answers when the transaction commits, not when its write request
     * succeeds: a transaction can still abort after that, and nothing is on disk.
     * @param {string} key - Storage key
     * @param {(current: *, found: boolean) => *} mutate - Next value from the current one
     * @param {string} storeName - Object store name (default: 'settings')
     * @param {{onLanded?: () => void}} [options] - `onLanded` as in `set`: called when a value was written and
     *   committed, even after this answered null for taking too long
     * @returns {Promise<{written: boolean, value: *}|null>} What is stored afterwards, or null when
     *   the read, the write or the commit failed (nothing was written)
     */
    async update(key, mutate, storeName = 'settings', options = {}) {
        if (typeof mutate !== 'function') return null;
        if (this._refuseDuringRestore(key, storeName, 'save')) return null;
        if (this._closingForTeardown) return null;
        const asked = ++this._askedCount;
        if (!this.db && !(await this._awaitConnection())) {
            console.warn(`[Storage] Database not available, cannot update key: ${key}`);
            return null;
        }
        if (this._refuseDuringRestore(key, storeName, 'save')) return null;

        this._emitWrite(storeName, [key], 'local');
        const timerKey = `${storeName}:${key}`;
        // Read before the supersede: a debounced write whose timer already fired is out of the queue and still
        // travelling. Its transaction was opened first, so it finishes before this one reads; if it failed, its
        // value is carried here, since the supersede below stops it requeueing itself.
        const inFlight = this._inFlightEntries.get(timerKey) || null;
        const superseded = this._supersedePending(timerKey);
        // A write an outstanding update or immediate fold carries is in neither place: taken over from it
        const queued = this._absorbCarried(key, timerKey, superseded);
        const beneath = queued || inFlight;
        const carry = this._carry(timerKey, beneath);
        let result = null;
        let refused = false;
        try {
            // With the queue taken over already: what is queued during the wait is newer, and lands after this
            if (this._heldWrite(storeName, [key])) {
                await this._waitOutHolds(storeName, [key]);
                refused = this._refuseDuringRestore(key, storeName, 'save');
            }
            if (!refused && !this._closingForTeardown) {
                result = await this._guardedWrite('update', key, storeName, null, () =>
                    this._runUpdate(key, mutate, storeName, queued, listenersOf(options), inFlight, asked)
                );
            }
        } finally {
            this._releaseCarry(timerKey, carry);
        }
        for (const resolve of superseded?.resolvers || []) resolve(Boolean(result));
        // The queued value was the newest word on the key; a failed update must not drop it.
        // Unless it commits after all, having only been slow: then it is on disk, and is dropped (`_noteCommitted`).
        // Or a replacement was asked for meanwhile: it is the newest word now, and the old value must not follow it.
        // Or a restore replaced the key: then it is as old as what the latch dropped from the queue.
        if (!result && !refused && beneath && !beneath.commit.landed && !carry.superseded) {
            // Its callers were just told it failed, so a later write goes over it rather than standing for it
            beneath.holdsFailed = beneath.keepFailed;
            this._requeue(key, beneath);
        }
        return result;
    }

    /**
     * The body of `update`, without the watchdog.
     * @param {string} key - Storage key
     * @param {Function} mutate - See `update`
     * @param {string} storeName - Object store name
     * @param {Object|null} queued - The entry of a debounced write `update` took over, if any; it lands with this
     *   transaction, so its writer is told too
     * @param {Object|null} [listeners] - See `listenersOf`
     * @param {Object|null} [inFlight] - The entry of a debounced write that was travelling when `update` was asked
     *   for; carried like `queued` when there is no queued entry and its own transaction did not commit
     * @param {number} [asked] - When it was asked for (see `_askedCount`)
     * @returns {Promise<{written: boolean, value: *}|null>} See `update`
     * @private
     */
    _runUpdate(key, mutate, storeName, queued, listeners = null, inFlight = null, asked = Infinity) {
        const failuresAtStart = this._quotaFailures;
        return new Promise((resolve) => {
            let settled = false;
            const settle = (outcome, error) => {
                if (settled) return;
                settled = true;
                if (!outcome && this._isQuotaError(error)) this._handleQuotaExceeded(key, storeName, error);
                resolve(outcome);
            };
            const NOT_WRITTEN = Symbol('not written');
            let written = NOT_WRITTEN;
            let unchanged = null;
            /** The queued or in-flight write this transaction lands, decided once the read shows what is on disk */
            let carried = null;
            /** The writes `carried` stands on, as its fold was when it was applied */
            let under = [];

            try {
                const transaction = this.db.transaction([storeName], 'readwrite');
                const store = transaction.objectStore(storeName);
                const read = store.get(key);

                read.onsuccess = () => {
                    let next;
                    // Readwrite transactions on a store run one at a time, so a write that was landing this entry
                    // (a flush, or the timer's own transaction) has finished by now. If it committed, the disk
                    // holds it and folding it again would apply it twice; if not, it is carried here.
                    if (queued) carried = queued.commit.landed ? null : queued;
                    else if (inFlight && !inFlight.commit.landed) carried = inFlight;
                    under = carried ? commitsUnder(carried) : [];
                    // A queued value that was to be folded as it landed is folded now
                    const folded = carried?.fold
                        ? foldForWrite(carried.fold, key, carried.value, read.result)
                        : carried?.value;
                    const held = folded === FOLD_DELETE ? undefined : folded;
                    try {
                        // A carried write whose fold deletes the key leaves nothing stored
                        const found = carried ? folded !== FOLD_DELETE : read.result !== undefined;
                        next = mutate(carried ? held : read.result, found);
                    } catch (error) {
                        console.error(`[Storage] Update of key ${key} failed while computing its value:`, error);
                        try {
                            transaction.abort();
                        } catch {
                            // Already finished; nothing was written either way.
                        }
                        settle(null, null);
                        return;
                    }
                    // Declining to change a value that was only queued still owes the queue its write,
                    // a delete included: its fold answered FOLD_DELETE, which `held` reads as nothing.
                    if (next === undefined && carried) next = folded;
                    if (next === undefined) {
                        unchanged = { written: false, value: read.result };
                        return;
                    }
                    const removal = next === FOLD_DELETE;
                    if (!removal) this._noteLargeWrite(key, storeName, next);
                    const write = removal ? store.delete(key) : store.put(next, key);
                    // Not settled here: a request that succeeds can still be lost
                    // to a transaction that aborts or fails at commit, and a caller
                    // that took this for written would drop its dirty state.
                    write.onsuccess = () => {
                        written = removal ? undefined : next;
                    };
                    write.onerror = () => {
                        console.error(`[Storage] Failed to update key ${key}:`, write.error);
                        settle(null, write.error);
                    };
                };

                read.onerror = () => {
                    console.error(`[Storage] Failed to read key ${key} for update:`, read.error);
                    settle(null, read.error);
                };

                // Only the commit says the value is on disk.
                transaction.oncomplete = () => {
                    // Read (and perhaps written) in a transaction that committed: the record is readable now
                    this._noteReadable(key, storeName);
                    if (written !== NOT_WRITTEN) {
                        this._noteWriteCommitted(failuresAtStart);
                        this._announceCommit(storeName, [key], () => asked);
                        if (carried) this._noteCommitted(key, carried);
                        markLanded(under);
                        tellWriter(listeners, 'onLanded', key);
                        settle({ written: true, value: written }, null);
                    } else if (unchanged) settle(unchanged, null);
                    else settle(null, null);
                };
                transaction.onerror = () => {
                    console.error(`[Storage] Update transaction failed for key ${key}:`, transaction.error);
                    settle(null, transaction.error);
                };
                transaction.onabort = () => {
                    console.error(`[Storage] Update transaction aborted for key ${key}:`, transaction.error);
                    // Not a queued write a flush already landed: its writer was told so, and this never carried it
                    const rolledBack = carried || (queued && !queued.commit.landed ? queued : null);
                    if (rolledBack) tellRolledBack(rolledBack, key);
                    tellWriter(listeners, 'onRolledBack', key);
                    settle(null, transaction.error);
                };
            } catch (error) {
                console.error(`[Storage] Update transaction failed for key ${key}:`, error);
                settle(null, error);
            }
        });
    }

    /**
     * Read related keys and commit their next values in one readwrite transaction.
     *
     * Unlike independent per-key folds, the synchronous callback sees one coherent
     * snapshot. It returns only the keys to change, or undefined for no change.
     * A failed read, callback, put or commit returns null and aborts every change.
     * There is no fallback write when the callback fails.
     *
     * This deliberately does not take over debounced writes: a pending value is
     * not a committed snapshot. Those writes keep their timers and dirty state,
     * and the caller can retry after they settle. Owners must serialize their
     * own writes while this operation runs, just as they do around `update`.
     * @param {string} storeName - Object store name
     * @param {Array<string>} keys - Every key the callback may read or change
     * @param {(values: Record<string, *>) => Record<string, *>|undefined} mutate - Synchronous update
     * @param {{bypassRestoreLatch?: boolean}} [options] - `bypassRestoreLatch` for restore bookkeeping that is
     *   not pre-restore state (as on `putAll`); a pending debounced write to any key still refuses
     * @returns {Promise<{values: Record<string, *>, written: Array<string>}|null>} Committed outcome, or null
     */
    async updateMany(storeName, keys, mutate, { bypassRestoreLatch = false } = {}) {
        if (!Array.isArray(keys) || keys.length === 0 || typeof mutate !== 'function') return null;
        keys = [...new Set(keys)];
        const refused = () =>
            this._closingForTeardown ||
            keys.some(
                (key) =>
                    (!bypassRestoreLatch && this._refuseDuringRestore(key, storeName, 'save')) ||
                    this.pendingWrites.has(`${storeName}:${key}`) ||
                    // Travelling, and requeued if it fails: it would then land over what this commits
                    this._inFlightEntries.has(`${storeName}:${key}`) ||
                    // Carried by an outstanding update or immediate fold, and requeued if that fails
                    this._carriers.has(`${storeName}:${key}`)
            );
        if (refused()) return null;
        if (!this.db && !(await this._awaitConnection())) return null;
        if (!bypassRestoreLatch && this._heldWrite(storeName, keys)) await this._waitOutHolds(storeName, keys);
        if (refused()) return null;
        this._emitWrite(storeName, keys, 'local');
        return this._guardedWrite('updateMany', `${keys.length} keys`, storeName, null, () =>
            this._runUpdateMany(storeName, keys, mutate)
        );
    }

    /**
     * @param {string} storeName - Object store name
     * @param {Array<string>} keys - Keys forming the coherent snapshot
     * @param {Function} mutate - See `updateMany`
     * @returns {Promise<object|null>} See `updateMany`
     * @private
     */
    _runUpdateMany(storeName, keys, mutate) {
        const failuresAtStart = this._quotaFailures;
        return new Promise((resolve) => {
            let transaction;
            let failed = false;
            let written = [];
            const values = Object.create(null);
            const fail = (error) => {
                if (failed) return;
                failed = true;
                console.warn(`[Storage] Atomic update failed for ${storeName}:`, error);
                if (this._isQuotaError(error)) this._handleQuotaExceeded(keys[0], storeName, error);
                // In particular, a synchronous put exception after earlier puts
                // must roll those requests back rather than let them commit.
                try {
                    transaction?.abort();
                } catch {
                    // Already aborted or no transaction was opened.
                }
                resolve(null);
            };
            try {
                transaction = this.db.transaction([storeName], 'readwrite');
                const store = transaction.objectStore(storeName);
                let remaining = keys.length;
                transaction.onabort = () => fail(transaction.error);
                transaction.onerror = () => fail(transaction.error);
                transaction.oncomplete = () => {
                    if (failed) return;
                    // Every key was read in a transaction that committed: none of them is damaged now
                    for (const key of keys) this._noteReadable(key, storeName);
                    if (written.length > 0) {
                        this._noteWriteCommitted(failuresAtStart);
                        this._announceCommit(storeName, written);
                    }
                    resolve({ values, written });
                };
                const readKey = (key) => {
                    const request = store.get(key);
                    request.onerror = () => fail(request.error);
                    request.onsuccess = () => {
                        if (failed) return;
                        values[key] = request.result;
                        if (--remaining > 0) return;
                        try {
                            const entries = mutate({ ...values });
                            if (entries === undefined) return;
                            if (!entries || typeof entries !== 'object' || typeof entries.then === 'function') {
                                throw new TypeError('Atomic update must return synchronous entries');
                            }
                            written = Object.keys(entries);
                            if (written.some((entryKey) => !keys.includes(entryKey))) {
                                throw new TypeError('Atomic update cannot write an unread key');
                            }
                            for (const entryKey of written) {
                                this._noteLargeWrite(entryKey, storeName, entries[entryKey]);
                                const write = store.put(entries[entryKey], entryKey);
                                write.onerror = () => fail(write.error);
                                values[entryKey] = entries[entryKey];
                            }
                        } catch (error) {
                            fail(error);
                        }
                    };
                };
                for (const key of keys) readKey(key);
            } catch (error) {
                fail(error);
            }
        });
    }

    /**
     * Whether an error is the browser saying "no room".
     *
     * Chromium throws `QuotaExceededError`, Firefox has historically used
     * `NS_ERROR_DOM_QUOTA_REACHED`, and legacy DOMException code 22 covers the
     * rest — all three mean the same thing to everything upstream of here.
     * @param {*} error - Error from a failed request or transaction
     * @returns {boolean} True when the failure was a space failure
     * @private
     */
    _isQuotaError(error) {
        if (!error) return false;
        const name = error.name || '';
        if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') return true;
        if (error.code === 22) return true;
        return /quota|storage is full|not enough space/i.test(error.message || '');
    }

    /**
     * Record that storage is full and tell anyone who asked to be told.
     * @param {string} key - The key whose write failed
     * @param {string} storeName - The store it was going to
     * @param {*} error - The originating error
     * @private
     */
    _handleQuotaExceeded(key, storeName, error) {
        this._quotaFailures += 1;
        this._lastQuotaTarget = { key, storeName };
        const firstTime = !this.quotaExceeded;
        this.quotaExceeded = true;
        this._quotaExceededAt = Date.now();

        console.error(`[Storage] Quota exceeded writing ${storeName}:${key} — recording will stand down:`, error);

        // Refresh the numbers so whatever shows this can say how full "full" is
        this.estimate();

        // Told once per page: a disk that recovers and fills again (the flag clears once the recheck window
        // passes) must not raise a fresh sticky warning every cycle
        if (!firstTime || this._quotaListenersNotified) return;
        this._quotaListenersNotified = true;
        for (const listener of this._quotaListeners) {
            try {
                listener({ key, storeName, at: this._quotaExceededAt, estimate: this._lastEstimate });
            } catch (listenerError) {
                console.error('[Storage] Quota listener failed:', listenerError);
            }
        }
    }

    /**
     * Whether writes are currently failing for want of space.
     *
     * Recorders of bulky history — loot log, networth snapshots, enhancement
     * sessions — check this before building a payload and skip the work when it
     * is true, so a full disk costs one failed write rather than one per event.
     * @returns {boolean} True while storage is known to be full
     */
    isQuotaExceeded() {
        // A write that committed inside the recheck window, with no failure since, proved there is room:
        // once the window has passed the flag clears on the next read, without waiting for another write
        if (
            this.quotaExceeded &&
            this._roomSeenAfterFailures === this._quotaFailures &&
            Date.now() - (this._quotaExceededAt ?? 0) >= QUOTA_RECHECK_MS
        ) {
            this.clearQuotaState();
        }
        return this.quotaExceeded;
    }

    /**
     * Be told, once, the first time a write fails for space.
     * @param {Function} listener - Called with {key, storeName, at, estimate}
     * @returns {Function} Unsubscribe
     */
    onQuotaExceeded(listener) {
        if (typeof listener !== 'function') return () => {};
        this._quotaListeners.add(listener);
        return () => this._quotaListeners.delete(listener);
    }

    /**
     * Forget that storage was full, so recorders resume.
     *
     * Called automatically after a successful delete, and after a committed write
     * once `QUOTA_RECHECK_MS` has passed since the last failure.
     */
    clearQuotaState() {
        this.quotaExceeded = false;
        this._lastQuotaTarget = null;
        this._roomSeenAfterFailures = null;
    }

    /**
     * A write committed: if storage was marked full, there is room again.
     *
     * Space can be freed without this script deleting anything (another tab, the
     * user clearing site data, the browser granting more), and a flag that only a
     * delete clears would leave every recorder stood down until reload. Two
     * guards keep a small write from making a recorder hammer a still-full disk
     * (small config writes succeed constantly while a bulky one keeps failing):
     * a write that began before the latest failure proves nothing about the
     * state after it, and the flag stays up for `QUOTA_RECHECK_MS` after a
     * failure so a flip-flop costs at most one failed bulky write per window.
     * A delete clears immediately, as before.
     * @param {number} failuresAtStart - `_quotaFailures` when the write began
     * @private
     */
    _noteWriteCommitted(failuresAtStart) {
        if (!this.quotaExceeded) return;
        if (this._quotaFailures !== failuresAtStart) return;
        if (Date.now() - (this._quotaExceededAt ?? 0) < QUOTA_RECHECK_MS) {
            // Too soon to clear, but not forgotten: `isQuotaExceeded()` clears once the window passes,
            // unless another failure lands first
            this._roomSeenAfterFailures = this._quotaFailures;
            return;
        }
        this.clearQuotaState();
    }

    /**
     * How much of the origin's storage is used, per the browser.
     *
     * `navigator.storage.estimate()` is an estimate in the literal sense —
     * padded, and quota is what the browser is willing to give rather than what
     * is free on disk. Good enough to tell "comfortable" from "about to fail",
     * which is the only distinction anything here draws.
     * @returns {Promise<{usage: number|null, quota: number|null, percent: number|null, at: number}|null>}
     *   The estimate, or null where the API is unavailable
     */
    async estimate() {
        try {
            if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null;
            const { usage, quota } = await navigator.storage.estimate();
            this._lastEstimate = {
                usage: usage ?? null,
                quota: quota ?? null,
                percent: usage != null && quota ? (usage / quota) * 100 : null,
                at: Date.now(),
            };
            return this._lastEstimate;
        } catch (error) {
            console.error('[Storage] Storage estimate failed:', error);
            return null;
        }
    }

    /**
     * The last estimate taken, without taking another.
     * @returns {Object|null} Cached estimate, or null if none has been taken
     */
    lastEstimate() {
        return this._lastEstimate;
    }

    /**
     * Key counts per store, against their soft budgets.
     *
     * Counting keys is one `tryGetAllKeys()` per store and never touches a
     * value, which is why this is affordable at all — a byte-accurate size
     * would mean reading and serializing the entire database.
     *
     * A store the browser could not list is reported as `keys: null,
     * unknown: true`, never as zero. `getAllKeys` answers an unmade listing
     * with an empty array, which here reads as "empty, comfortably under
     * budget" — the same false-empty this class's `tryGetAllKeys` exists to
     * undo on the write path, and a diagnostic that cannot tell "nothing
     * stored" from "could not look" is worse than one that admits it does not
     * know. An unknown row is never `over`: nothing was counted to compare.
     *
     * @param {Array<string>} [storeNames] - Restrict to these stores; defaults to all
     * @param {(storeName: string, keys: Array<string>) => number|null} [perCharacterCount] -
     *   For a store whose budget is meant per character (see the comment on
     *   `STORE_KEY_BUDGETS`), returns the busiest character's key count instead
     *   of the store's total; `null` (or omitting the parameter) falls back to
     *   the flat count. This module has no way to tell a per-character key
     *   apart from any other on its own — that knowledge lives with the
     *   recorders that build the keys — so the caller supplies it; see
     *   `utils/chunked-history.js`'s `maxRecordsPerCharacter`.
     * A store listed in `CHARACTER_FAMILY_BUDGETS` yields two rows: its flat
     * store-wide one, and a second carrying `family` for the per-character key
     * family inside it.
     * @returns {Promise<Array<{storeName: string, family?: string, keys: number|null,
     *   unknown: boolean, perCharacter: boolean, budget: number|null, over: boolean}>>}
     *   One row per store (two for a store with a per-character family), over-budget
     *   rows first, then the ones that could not be listed
     */
    async budgetReport(storeNames, perCharacterCount) {
        const names = storeNames ?? (await this.listStores());
        const rows = [];

        for (const storeName of names) {
            const keys = await this.tryGetAllKeys(storeName);
            const budget = STORE_KEY_BUDGETS[storeName] ?? null;
            if (keys === null) {
                rows.push({ storeName, keys: null, unknown: true, perCharacter: false, budget, over: false });
                continue;
            }
            const perCharacter = typeof perCharacterCount === 'function' ? perCharacterCount(storeName, keys) : null;
            const counted = perCharacter !== null && perCharacter !== undefined;
            const family = CHARACTER_FAMILY_BUDGETS[storeName];

            // A store with a per-character *family* keeps its flat row — the
            // account-wide keys beside the family are what that budget is
            // about — and the family gets a row of its own below.
            const count = counted && !family ? perCharacter : keys.length;
            rows.push({
                storeName,
                keys: count,
                unknown: false,
                perCharacter: counted && !family,
                budget,
                over: budget !== null && count > budget,
            });

            if (family && counted) {
                rows.push({
                    storeName,
                    family: family.family,
                    keys: perCharacter,
                    unknown: false,
                    perCharacter: true,
                    budget: family.budget,
                    over: perCharacter > family.budget,
                });
            }
        }

        // A store that could not be listed sorts with the problems, not with
        // the zero-key stores its count would otherwise put it among.
        rows.sort(
            (a, b) =>
                Number(b.over) - Number(a.over) ||
                Number(b.unknown) - Number(a.unknown) ||
                (b.keys ?? 0) - (a.keys ?? 0)
        );
        return rows;
    }

    /**
     * A queued write committed, perhaps after it was reported as failed and queued again. The copy still queued
     * is dropped: writing it once more could only undo what another tab wrote since.
     * @param {string} key - Storage key
     * @param {Object} entry - The `pendingWrites` entry whose write committed
     * @returns {void}
     * @private
     */
    _noteCommitted(key, entry) {
        entry.commit.landed = true;
        if (entry.commit.guard) this._dropRetryGuard(entry.commit.guard);
        const timerKey = `${entry.storeName}:${key}`;
        const queued = this.pendingWrites.get(timerKey);
        if (queued?.commit === entry.commit) {
            const timer = this.saveDebounceTimers.get(timerKey);
            if (timer) clearTimeout(timer);
            this.saveDebounceTimers.delete(timerKey);
            this.pendingWrites.delete(timerKey);
            this._writeGeneration.delete(timerKey);
            this._flushFailures.delete(timerKey);
            for (const resolve of queued.resolvers || []) resolve(true);
        }
        const carried = entry.part?.carried;
        if (carried && !carried.commit.landed) this._noteCommitted(key, carried);
        tellWriter(entry.listeners, 'onLanded', key);
    }

    /**
     * What a transaction carrying a queued write reports to (see `listenersOf`).
     * @param {string} key - Storage key
     * @param {Object} entry - The `pendingWrites` entry
     * @returns {{onLanded: Function, onRolledBack: Function}}
     * @private
     */
    _entryListeners(key, entry) {
        // Read now, with the fold the transaction is given: the entry may be composed over more while it is out
        const under = commitsUnder(entry);
        return {
            onLanded: () => {
                this._noteCommitted(key, entry);
                // Only now: a writer under it is told as it is noted
                markLanded(under);
            },
            onRolledBack: () => tellRolledBack(entry, key),
        };
    }

    /**
     * Put a queued write an `update` took over back in the queue, on a fresh timer, as the same write.
     * @param {string} key - Storage key
     * @param {Object} entry - The `pendingWrites` entry it was taken from
     * @returns {void}
     * @private
     */
    _requeue(key, entry) {
        const timerKey = `${entry.storeName}:${key}`;
        const newer = this.pendingWrites.get(timerKey);
        if (newer) {
            // Asked for while the update ran, so it is the newer word. A plain value replaces this write; a fold
            // goes over it, a fold included (see `_absorbCarried`), unless it already does
            if (newer.fold && !newer.over?.includes(entry.commit)) {
                Object.assign(newer, entryOver(key, newer, entry));
            }
            return;
        }
        this._debouncedSave(key, entry.value, entry.storeName, entry.fold || null, entry.listeners, false);
        const queued = this.pendingWrites.get(timerKey);
        queued.over = entry.over;
        queued.commit = entry.commit;
        queued.part = entry.part;
        queued.beneath = entry.beneath;
        queued.keepFailed = entry.keepFailed;
        queued.holdsFailed = entry.holdsFailed;
        queued.held = entry.held;
        queued.below = entry.below;
        queued.opaque = entry.opaque;
        queued.writers = entry.writers;
    }

    /**
     * Internal: Debounced save
     *
     * The entry is removed from pendingWrites only after a confirmed success, and
     * only if no newer write has claimed the slot in the meantime. A failed write —
     * a dropped connection, an aborted transaction, a full disk — requeues the value
     * without a timer, so the next flushAll() or the next write to the same key
     * retries it instead of the value being lost.
     *
     * Each write of a key restarts the delay, up to `SAVE_MAX_WAIT` after the first one still unsaved; from then
     * on the timer is due at once. It is the same timer either way, so what it writes (the newest value, or the
     * folds composed) and whom it answers do not depend on which limit set it.
     * @param {string} key - Storage key
     * @param {*} value - Value to store
     * @param {string} storeName - Object store name
     * @param {Function|null} [fold] - See `set`; travels with the value, so whichever path lands it folds
     * @param {Object|null} [listeners] - See `listenersOf`; travels with the value too
     * @param {boolean} [overInFlight=true] - See `_foldBeneath`; false when `_requeue` puts back the in-flight entry
     * @param {number} [asked] - When it was asked for (see `_askedCount`)
     * @param {boolean} [keepFailed=false] - See `set`
     * @returns {Promise<boolean>} Whether the write landed
     * @private
     */
    _debouncedSave(
        key,
        value,
        storeName,
        fold = null,
        listeners = null,
        overInFlight = true,
        asked = ++this._askedCount,
        keepFailed = false
    ) {
        const timerKey = `${storeName}:${key}`;

        // The restore generation this write was scheduled under. A restore that
        // lands before the timer fires makes this value pre-restore state, and
        // writing it would put the old copy back over the restored one.
        const restoreGeneration = this._restoreGeneration;

        const existing = this.pendingWrites.get(timerKey);
        const resolvers = existing?.resolvers || [];

        // One whose last try was refused is folded into this value with all it stood on (see `flatten`)
        const flat = keepFailed && existing ? flatten(key, fold, existing) : null;
        let writers = listeners ? [listeners] : [];
        if (flat) {
            value = foldValues(fold, key, flat.value, value);
            writers = [...flat.writers, ...writers];
            listeners = allOf(writers, key);
        }

        // A queued value holding a write that failed is not stood for by this one (see `set`)
        const holdsFailed =
            !flat && keepFailed && Boolean(existing?.keepFailed && existing.holdsFailed && !existing.over);
        let held = null;
        // One that committed after all is on disk: nothing of it is taken into this value
        if (holdsFailed && !existing.commit.landed) {
            // A value never handed to a transaction, or whose last one aborted, cannot land late: no part of its own
            if (existing.commit.tried && !existing.commit.aborted) {
                held = { parts: partsOf(existing), own: value };
            } else if (existing.held) {
                held = { parts: existing.held.parts, own: foldValues(fold, key, existing.held.own, value) };
            }
            value = foldValues(fold, key, existing.value, value);
        }

        // A retry of a failed value still travelling is dropped if it fails once this write is queued, so this one
        // goes over it too
        const travelling = !existing && overInFlight ? this._inFlightEntries.get(timerKey) : null;
        const beneath = flat
            ? flat.below
            : this._foldBeneath(timerKey, fold, existing, overInFlight) ||
              (keepFailed && travelling?.keepFailed && travelling.holdsFailed ? travelling : null);
        const composed = beneath ? foldOverQueued(fold, key, value, beneath) : null;

        // Carried only from an entry whose own timer is still waiting. One a failed write put back has none (a
        // store that refuses is then tried once per wait), and one a flush has taken over must not make this newer
        // value due at once
        const since = (this.saveDebounceTimers.has(timerKey) ? existing?.since : null) ?? this._now();
        // While the page closes, `flushAll` lands the queue; a timer due at once would only find no connection
        const delay = this._closingForTeardown
            ? this.SAVE_DEBOUNCE_DELAY
            : Math.max(0, Math.min(this.SAVE_DEBOUNCE_DELAY, since + this.SAVE_MAX_WAIT - this._now()));

        const generation = (this._writeGeneration.get(timerKey) || 0) + 1;
        this._writeGeneration.set(timerKey, generation);
        // A plain value replaces the key. Once its timer fires it is in neither `pendingWrites` nor the queue
        // `_requeue` looks at, so an outstanding carrier that then fails is told here not to put an older one back.
        if (!fold) for (const token of this._carriers.get(timerKey) || []) token.superseded = true;
        this.pendingWrites.set(timerKey, {
            value,
            storeName,
            resolvers,
            since,
            generation,
            fold: composed ? composed.fold : held ? holdingFold(key, fold, held) : fold,
            over: composed ? composed.over : null,
            below: composed ? beneath : null,
            writers,
            listeners,
            keepFailed,
            holdsFailed: holdsFailed || (keepFailed && Boolean(existing?.holdsFailed || beneath?.holdsFailed)),
            held,
            // Shared by every retry of this write, so a late commit is recognized whichever one is queued by then
            commit: { landed: false, asked },
        });

        if (this.saveDebounceTimers.has(timerKey)) {
            clearTimeout(this.saveDebounceTimers.get(timerKey));
        }

        return new Promise((resolve) => {
            resolvers.push(resolve);

            const timer = setTimeout(async () => {
                this.saveDebounceTimers.delete(timerKey);

                const pending = this.pendingWrites.get(timerKey);
                if (!pending || pending.generation !== generation) {
                    // A newer write owns this slot — its timer persists the value and
                    // resolves every caller coalesced into it, including ours.
                    return;
                }

                if (this._restoreInProgress) {
                    // A restore is writing stores right now, and the latch that
                    // would sort this write's store into "restored, refuse" or
                    // "untouched, fine" is not up yet. Writing would race the
                    // restore's own transaction; dropping would lose a write to
                    // a store the restore never touches. So the entry stays
                    // queued with no timer: `finishRestore` drops it if its
                    // store was restored, `endRestore` flushes it if not.
                    return;
                }

                if (this._restoreGeneration !== restoreGeneration && this.isRestorePending(storeName, key)) {
                    // A restore replaced this key while the timer was running.
                    // Only a key it latched: a restore that wrote other keys of
                    // the store (or other stores) left this one's value current.
                    // Standing down is the whole point: the value in hand is the
                    // pre-restore one, and the callers were told to reload.
                    console.warn(
                        `[Storage] Dropping a debounced write to ${storeName}/${key} — it predates a restore. ` +
                            'Reload the page; changes made before reloading are not kept.'
                    );
                    this.pendingWrites.delete(timerKey);
                    this._writeGeneration.delete(timerKey);
                    this._flushFailures.delete(timerKey);
                    for (const r of pending.resolvers) r(false);
                    return;
                }

                // Take ownership: remove from the queue before attempting the save so a
                // concurrent newer write can claim the slot cleanly.
                this.pendingWrites.delete(timerKey);
                // An outstanding carrier's older write would otherwise be put back behind this one if the carrier
                // fails; a fold that went over the disk is composed over it instead (see `_absorbCarried`)
                this._absorbCarried(key, timerKey, pending);

                // Tracked from here until it settles: between the delete above
                // and the await below this write exists nowhere a `flushAll()`
                // can see it (see `_inFlightWrites`).
                const inFlight = this._saveToIndexedDB(
                    key,
                    pending.value,
                    pending.storeName,
                    pending.fold,
                    this._entryListeners(key, pending),
                    pending.commit
                );
                this._inFlightWrites.add(inFlight);
                this._inFlightEntries.set(timerKey, pending);
                // Told if the key is replaced (a delete, a plain write) while this one is out
                const watch = this._carry(timerKey, null);
                let success;
                try {
                    success = await inFlight;
                } finally {
                    this._releaseCarry(timerKey, watch);
                    this._inFlightWrites.delete(inFlight);
                    if (this._inFlightEntries.get(timerKey) === pending) this._inFlightEntries.delete(timerKey);
                }

                if (!success) {
                    // A restore landed while this transaction was in flight, so
                    // the value in hand is pre-restore state. `finishRestore`
                    // purged the queue, but this entry was not in it to purge —
                    // it had already been taken out for the write. Requeueing
                    // now would put it back *behind* the latch, where
                    // `endRestore`'s own flush writes it straight over the
                    // restore, which is the one thing the latch exists to stop.
                    // Same reasoning as the pre-write check above; this is the
                    // other side of the same await.
                    // Only a key the restore latched: a failed write to any other
                    // key is requeued below like any failure, restore or not.
                    if (this.isRestorePending(storeName, key)) {
                        console.warn(
                            `[Storage] Dropping a failed write to ${storeName}/${key} — it predates a restore. ` +
                                'Reload the page; changes made before reloading are not kept.'
                        );
                        this._writeGeneration.delete(timerKey);
                        this._flushFailures.delete(timerKey);
                        for (const r of pending.resolvers) r(false);
                        return;
                    }

                    // A newer value queued while this one was out stands for it only if it lands. It failed, so the
                    // queued one goes over it, as `_requeue` would put it
                    const newer = this.pendingWrites.get(timerKey);
                    if (pending.keepFailed && newer?.keepFailed && !watch.superseded && !pending.commit.landed) {
                        newer.holdsFailed = true;
                        this._requeue(key, pending);
                    }

                    // `_writeGeneration` still naming this write is what says nothing
                    // newer has spoken for the key. An immediate set or a delete that
                    // landed while this transaction was in flight bumps it, and
                    // requeueing behind one of those would put the stale value back.
                    const stillCurrent = this._writeGeneration.get(timerKey) === pending.generation;
                    // Not one whose earlier try committed after all while this one was out: it is on disk
                    if (stillCurrent && !pending.commit.landed && !this.pendingWrites.has(timerKey)) {
                        // Requeue without a timer so the value survives for the next
                        // flushAll() or the next debounced write to this key. This is also
                        // what makes a quota failure recoverable: once space is freed, the
                        // retry writes the value that would otherwise have been dropped.
                        //
                        // The requeued entry carries no resolvers: two dozen callers await
                        // storage.set(), and holding their promises open until some later
                        // flush would hang them for the rest of the session. They are told
                        // the write failed now; the value is retried regardless.
                        this.pendingWrites.set(timerKey, {
                            value: pending.value,
                            storeName: pending.storeName,
                            resolvers: [],
                            generation: pending.generation,
                            fold: pending.fold,
                            over: pending.over,
                            part: pending.part,
                            beneath: pending.beneath,
                            listeners: pending.listeners,
                            commit: pending.commit,
                            keepFailed: pending.keepFailed,
                            holdsFailed: pending.keepFailed,
                            held: pending.held,
                            below: pending.below,
                            opaque: pending.opaque,
                            writers: pending.writers,
                        });
                    }

                    for (const r of pending.resolvers) {
                        r(false);
                    }
                    return;
                }

                // The generation counter only exists to tell a stale timer from
                // the live one; once the write has landed and nobody newer has
                // claimed the slot, the entry is dead weight. Left in place it
                // grows one entry per distinct key written for the life of the
                // page — history chunks and per-character records make that
                // unbounded. Dropping it restarts the counter at 1 for that
                // key, which is safe precisely because no timer is outstanding.
                if (this._writeGeneration.get(timerKey) === generation && !this.saveDebounceTimers.has(timerKey)) {
                    this._writeGeneration.delete(timerKey);
                }

                // The failure counter counts *consecutive* failures. Left standing
                // after a success, one transient early-session failure means the
                // next single failure hours later hits the cap and drops the value.
                this._flushFailures.delete(timerKey);

                for (const r of pending.resolvers) {
                    r(true);
                }
            }, delay);

            this.saveDebounceTimers.set(timerKey, timer);
        });
    }

    /**
     * Get a JSON object from storage
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name (default: 'settings')
     * @param {*} defaultValue - Default value if key doesn't exist
     * @returns {Promise<*>} The parsed object or default
     */
    async getJSON(key, storeName = 'settings', defaultValue = null) {
        const raw = await this.get(key, storeName, null);
        return this.parseJSON(raw, key, defaultValue);
    }

    /**
     * Parse a raw value already in hand — no storage round trip — the way
     * `getJSON` parses one it just read.
     *
     * Split out so a caller that already has the raw value (e.g. from
     * `tryGet`, which reads it anyway to tell "absent" from "could not be
     * read") does not have to pay a second IndexedDB transaction for the
     * same key just to get it JSON-parsed.
     * @param {*} raw - The value as read from a store (or `null`)
     * @param {string} key - Storage key, for error logging only
     * @param {*} defaultValue - Default value if `raw` is `null`
     * @returns {*} The parsed object or default
     */
    parseJSON(raw, key, defaultValue = null) {
        if (raw === null) {
            return defaultValue;
        }

        // If it's already an object, return it
        if (typeof raw === 'object') {
            return raw;
        }

        // Otherwise, try to parse as JSON string
        try {
            return JSON.parse(raw);
        } catch (error) {
            console.error(`[Storage] Error parsing JSON from storage (key: ${key}):`, error);
            return defaultValue;
        }
    }

    /**
     * Set a JSON object in storage
     * @param {string} key - Storage key
     * @param {*} value - Object to store
     * @param {string} storeName - Object store name (default: 'settings')
     * @param {boolean} immediate - If true, save immediately
     * @param {{fold?: Function}} [options] - As `set`
     * @returns {Promise<boolean>} Success status
     */
    async setJSON(key, value, storeName = 'settings', immediate = false, options = {}) {
        // IndexedDB can store objects directly, no need to stringify
        return this.set(key, value, storeName, immediate, options);
    }

    /**
     * Write several keys of one store in a single IndexedDB transaction: all of them land or none do.
     *
     * For a value and the bookkeeping that describes it (a settings map and its change stamps), where a
     * tab close or a sync read between two separate writes would leave one half behind. Like an immediate
     * `set`, each key supersedes whatever the debounce queue holds for it. A restore latch on any key
     * refuses the whole write, since a partial landing is the thing this exists to avoid. While the page
     * is closing the keys are queued together, and `flushAll` writes a store's queue in one transaction.
     * @param {Record<string, *>} entries - Map of key → value to write
     * @param {string} [storeName] - Object store name (default: 'settings')
     * @returns {Promise<boolean>} True when every key was written (or, at teardown, queued)
     */
    async setMany(entries, storeName = 'settings') {
        const keys = Object.keys(entries || {});
        if (keys.length === 0) return true;
        if (keys.some((key) => this._refuseDuringRestore(key, storeName, 'save'))) return false;
        this._emitWrite(storeName, keys.length > WRITE_CHANNEL_KEYS_MAX ? null : keys, 'local');

        const asked = ++this._askedCount;
        const allSaved = async (saves) => (await Promise.all(saves)).every((result) => result !== false);
        if (this._closingForTeardown) {
            return allSaved(
                keys.map((key) => this._debouncedSave(key, entries[key], storeName, null, null, true, asked))
            );
        }

        const queued = () => allSaved(keys.map((key) => this._queueWaited(key, entries[key], storeName, null, asked)));
        const connected = this.db ? true : await this._awaitConnection({ onClose: queued });
        if (connected.queued !== undefined) return connected.queued;
        if (keys.some((key) => this._refuseDuringRestore(key, storeName, 'save'))) return false;
        if (!connected) {
            console.warn(`[Storage] Database not available, cannot save keys: ${keys.join(', ')}`);
            return false;
        }

        // Before a restore's hold is waited out: what is queued after that is newer than this, and lands after it
        const superseded = keys.map((key) => this._supersedePending(`${storeName}:${key}`));
        for (const key of keys) this._replaceKey(`${storeName}:${key}`);
        if (this._heldWrite(storeName, keys)) {
            await this._waitOutHolds(storeName, keys);
        }
        const refused = keys.some((key) => this._refuseDuringRestore(key, storeName, 'save'));
        if (!refused && this._closingForTeardown) {
            for (const entry of superseded) for (const resolve of entry?.resolvers || []) resolve(false);
            return queued();
        }
        const written = refused ? [] : await this._putAllWritten(storeName, entries);
        const success = written.length === keys.length;
        for (const entry of superseded) for (const resolve of entry?.resolvers || []) resolve(success);
        return success;
    }

    /**
     * Delete a key from storage
     * @param {string} key - Storage key to delete
     * @param {string} storeName - Object store name (default: 'settings')
     * @param {{bypassRestoreLatch?: boolean}} [options] - `bypassRestoreLatch` for a delete that is part of
     *   the restore itself, never a pre-restore prune
     * @returns {Promise<boolean>} Success status
     */
    async delete(key, storeName = 'settings', options = {}) {
        // A restored store must not lose keys to a pre-restore prune either —
        // a rolling window that dropped its oldest chunk from *memory* would
        // otherwise delete the chunk the restore just put back
        const refused = () => !options.bypassRestoreLatch && this._refuseDuringRestore(key, storeName, 'delete');
        if (refused()) return false;
        const asked = ++this._askedCount;

        const queued = () => this._queueWaited(key, undefined, storeName, () => FOLD_DELETE, asked);
        const connected = this.db ? true : await this._awaitConnection({ onClose: queued });
        if (connected.queued !== undefined) return connected.queued;
        if (refused()) return false;
        if (!connected) {
            console.warn(`[Storage] Database not available, cannot delete key: ${key}`);
            return false;
        }

        // A queued debounced write to this key predates the delete, and used to
        // land three seconds after it — so a prune, or a "clear this character's
        // record", quietly undid itself. Its callers are told the write did not
        // happen, which is true: the key is being removed instead.
        const superseded = this._supersedePending(`${storeName}:${key}`);
        this._replaceKey(`${storeName}:${key}`);
        for (const resolve of superseded?.resolvers || []) resolve(false);

        // After the supersede: what is queued while a restore holds this is newer, and lands after it
        if (!options.bypassRestoreLatch && this._heldWrite(storeName, [key])) {
            await this._waitOutHolds(storeName, [key]);
            if (refused()) return false;
            if (this._closingForTeardown) return queued();
        }
        this._emitWrite(storeName, [key], 'local');
        return this._guardedWrite('delete', key, storeName, false, () => this._runDelete(key, storeName, asked));
    }

    /**
     * Internal: the body of `delete`, without the watchdog.
     *
     * A delete is a readwrite transaction like any other, so it can hold a store
     * open like any other — the prune a rolling-window recorder runs is on the
     * same footing as the write it follows.
     * @param {string} key - Storage key to delete
     * @param {string} storeName - Object store name
     * @param {number} [asked] - When it was asked for (see `_askedCount`)
     * @returns {Promise<boolean>} Success status
     * @private
     */
    _runDelete(key, storeName, asked = Infinity) {
        return new Promise((resolve, _reject) => {
            try {
                const transaction = this.db.transaction([storeName], 'readwrite');
                const store = transaction.objectStore(storeName);
                const request = store.delete(key);
                commitNow(transaction);

                // Settled at commit, as a save is: a delete request that succeeds
                // can still be rolled back by a transaction that aborts, and a
                // caller told "deleted" (a sync pull retiring a displaced snapshot)
                // would stop retrying a key that is still there
                transaction.oncomplete = () => {
                    this._announceCommit(storeName, [key], () => asked);
                    // Deleting is the one operation that makes "storage is full"
                    // untrue, so it is where standing-down recorders are let up
                    this.clearQuotaState();
                    this._noteReadable(key, storeName);
                    resolve(true);
                };

                request.onerror = () => {
                    console.error(`[Storage] Failed to delete key ${key}:`, request.error);
                    resolve(false);
                };

                transaction.onabort = () => {
                    console.warn(`[Storage] Delete transaction aborted for key ${key}:`, transaction.error);
                    resolve(false);
                };
            } catch (error) {
                console.error(`[Storage] Delete transaction failed for key ${key}:`, error);
                resolve(false);
            }
        });
    }

    /**
     * Check if a key exists in storage
     * @param {string} key - Storage key to check
     * @param {string} storeName - Object store name (default: 'settings')
     * @returns {Promise<boolean>} True if key exists
     */
    async has(key, storeName = 'settings') {
        if (!this.db && !(await this._awaitConnection())) {
            return false;
        }

        const value = await this.get(key, storeName, '__STORAGE_CHECK__');
        return value !== '__STORAGE_CHECK__';
    }

    /**
     * Get all keys from a store
     * @param {string} storeName - Object store name (default: 'settings')
     * @returns {Promise<Array<string>>} Array of keys
     */
    async getAllKeys(storeName = 'settings') {
        if (!this.db && !(await this._awaitConnection())) {
            console.warn(`[Storage] Database not available, cannot get keys from store: ${storeName}`);
            return [];
        }

        return this._guardedRead('getAllKeys', storeName, storeName, [], () => this._runGetAllKeys(storeName));
    }

    /**
     * The body of `getAllKeys` — one transaction, settling from its events.
     * @param {string} storeName - Object store name
     * @returns {Promise<Array<string>>} Array of keys
     * @private
     */
    _runGetAllKeys(storeName) {
        return new Promise((resolve, _reject) => {
            try {
                const transaction = this.db.transaction([storeName], 'readonly');
                const store = transaction.objectStore(storeName);
                const request = store.getAllKeys();

                request.onsuccess = () => {
                    resolve(request.result || []);
                };

                request.onerror = () => {
                    console.error(`[Storage] Failed to get all keys from ${storeName}:`, request.error);
                    resolve([]);
                };

                transaction.onabort = () => {
                    console.warn(`[Storage] GetAllKeys transaction aborted for ${storeName}:`, transaction.error);
                    resolve([]);
                };
            } catch (error) {
                console.error(`[Storage] GetAllKeys transaction failed for store ${storeName}:`, error);
                resolve(isConnectionGone(error) ? READ_WEDGED : []);
            }
        });
    }

    /**
     * List a store's keys and say whether the listing itself worked.
     *
     * `getAllKeys` folds "the store is empty" and "the store could not be
     * listed" into the same empty array — the same conflation `tryGet` exists
     * to undo for a single key, and it is worse here: a record kept as many
     * keys (`utils/chunked-history.js`) reads its whole history through this
     * listing, so an empty answer says the history does not exist. A caller
     * that then writes what it holds back writes it over the chunk the
     * listing failed to mention.
     *
     * Returns `null` when the listing could not be made — database
     * unavailable, a failed request, an aborted transaction — so such a caller
     * can decline to write rather than write blind.
     * @param {string} storeName - Object store name (default: 'settings')
     * @returns {Promise<Array<string>|null>} The keys, or null when they could not be listed
     */
    async tryGetAllKeys(storeName = 'settings') {
        if (!this.db && !(await this._awaitConnection())) {
            console.warn(`[Storage] Database not available, cannot list keys in store: ${storeName}`);
            return null;
        }

        return this._guardedRead('tryGetAllKeys', storeName, storeName, null, () => this._runTryGetAllKeys(storeName));
    }

    /**
     * The body of `tryGetAllKeys` — one transaction, settling from its events.
     * @param {string} storeName - Object store name
     * @returns {Promise<Array<string>|null>} The keys, or null when they could not be listed
     * @private
     */
    _runTryGetAllKeys(storeName) {
        return new Promise((resolve) => {
            try {
                const transaction = this.db.transaction([storeName], 'readonly');
                const store = transaction.objectStore(storeName);
                const request = store.getAllKeys();

                request.onsuccess = () => {
                    resolve(request.result || []);
                };

                request.onerror = () => {
                    console.error(`[Storage] Failed to list keys in ${storeName}:`, request.error);
                    resolve(null);
                };

                transaction.onabort = () => {
                    console.warn(`[Storage] Key listing aborted for ${storeName}:`, transaction.error);
                    resolve(null);
                };
            } catch (error) {
                console.error(`[Storage] Key listing failed for store ${storeName}:`, error);
                resolve(isConnectionGone(error) ? READ_WEDGED : null);
            }
        });
    }

    /**
     * Get all key-value pairs from an object store
     * @param {string} storeName - Object store name
     * @returns {Promise<Object>} Map of key → value
     */
    async getAll(storeName = 'settings') {
        if (!this.db && !(await this._awaitConnection())) {
            console.warn(`[Storage] Database not available, cannot get all from store: ${storeName}`);
            return {};
        }

        return this._guardedRead('getAll', storeName, storeName, {}, () => this._runGetAll(storeName));
    }

    /**
     * Read a whole object store and say whether the read was complete.
     *
     * `getAll` answers `{}` or the rows read before an abort when IndexedDB fails, which suits callers that
     * tolerate a short answer but lets a backup pass off a partial store as the whole of it. This answers
     * `{ ok: true, rows }` only when the cursor walked to its end; any error, abort, missing connection or
     * timed-out read is `{ ok: false, error }`. Used by the full backup and by sync's whole-store reads.
     * @param {string} storeName - Object store name
     * @returns {Promise<{ok: true, rows: Object}|{ok: false, error: string}>} The checked read
     */
    async getAllChecked(storeName = 'settings') {
        if (!this.db && !(await this._awaitConnection())) {
            return { ok: false, error: 'database not available' };
        }

        return this._guardedRead('getAllChecked', storeName, storeName, { ok: false, error: 'read timed out' }, () =>
            this._runGetAll(storeName, true)
        );
    }

    /**
     * The body of `getAll` — one cursor walk, settling from its events.
     * @param {string} storeName - Object store name
     * @param {boolean} [checked] - Settle as `{ok, rows|error}` and never hand back a partial walk
     * @returns {Promise<Object>} Map of key → value (or the checked result)
     * @private
     */
    _runGetAll(storeName, checked = false) {
        return new Promise((resolve, _reject) => {
            try {
                const transaction = this.db.transaction([storeName], 'readonly');
                const store = transaction.objectStore(storeName);
                const result = {};
                const cursorRequest = store.openCursor();

                cursorRequest.onsuccess = (event) => {
                    const cursor = event.target.result;
                    if (cursor) {
                        result[cursor.key] = cursor.value;
                        cursor.continue();
                    } else {
                        resolve(checked ? { ok: true, rows: result } : result);
                    }
                };

                cursorRequest.onerror = () => {
                    console.error(`[Storage] Failed to get all from ${storeName}:`, cursorRequest.error);
                    this._scanForDamageLater(storeName, cursorRequest.error);
                    resolve(checked ? { ok: false, error: String(cursorRequest.error || 'cursor error') } : {});
                };

                // A cursor walk aborted part way has read whatever it read;
                // hand that back rather than leaving the caller waiting
                transaction.onabort = () => {
                    console.warn(`[Storage] GetAll transaction aborted for ${storeName}:`, transaction.error);
                    resolve(
                        checked ? { ok: false, error: String(transaction.error || 'transaction aborted') } : result
                    );
                };
            } catch (error) {
                console.error(`[Storage] GetAll transaction failed for store ${storeName}:`, error);
                resolve(isConnectionGone(error) ? READ_WEDGED : checked ? { ok: false, error: String(error) } : {});
            }
        });
    }

    /**
     * List every object store name currently defined in the database.
     * @returns {Promise<Array<string>>} Array of store names
     */
    async listStores() {
        if (!this.db) {
            console.warn('[Storage] Database not available, cannot list stores');
            return [];
        }

        return Array.from(this.db.objectStoreNames);
    }

    /**
     * Write multiple key/value pairs to a store in a single immediate transaction.
     *
     * Bypasses debouncing entirely. Debounced `set()` schedules one timer per key,
     * so writing hundreds of keys serially through it would mean hundreds of pending
     * timers (or hundreds of sequential `immediate` writes). This does it in one
     * readwrite transaction instead — use it for bulk operations like restore/import.
     *
     * Latched by `finishRestore` like `set` and `delete`, and for the same
     * reason: the recorders that keep a store's contents in memory —
     * `chunked-history`, `trade-ledger-store`, `networth-history` — all flush
     * through here, so a blanket exemption let exactly the writer the latch
     * names put its pre-restore array back on top of the restore. The restore
     * itself, the sync bookkeeping that records it, and a row recorded after the
     * restore and folded into the stored copy (the trade ledger's new fills, with
     * the one baseline entry each accounts for, moved only from the value stored)
     * are the writers that genuinely are not pre-restore state, and they say so
     * with `bypassRestoreLatch`.
     * @param {string} storeName - Object store name
     * @param {Record<string, *>} entries - Map of key → value to write
     * @param {{bypassRestoreLatch?: boolean, folds?: Record<string, Function>}} [options] - `bypassRestoreLatch`
     *   for a writer that is not pre-restore state (above); `folds`, the keys folded into the stored copy (see `set`)
     * @param {boolean} [options.strictFolds] - Abort the store rather than replace a key when its fold fails
     * @param {{values: Object, failedFolds: Array<string>}} [options.writeReport] - Optional result sink;
     *   values are published only at commit, failed folds name keys that forced an abort
     * @param {{unsettled?: boolean}} [options.attempt] - Set `unsettled: true` when the write was given up on: it
     *   counts as 0 written and may still land
     * @returns {Promise<number>} Number of entries successfully written
     */
    async putAll(storeName, entries, options = {}) {
        if (!options.bypassRestoreLatch && this.isRestorePending(storeName)) {
            // One line per store, not per key: a recorder flushing a year of
            // chunks would otherwise fill the console with the same sentence
            entries = this._withoutLatchedKeys(storeName, entries);
        }
        const keys = Object.keys(entries || {});
        if (keys.length > 0) this._emitWrite(storeName, keys.length > WRITE_CHANNEL_KEYS_MAX ? null : keys, 'local');
        const written = await this._putAllWritten(storeName, entries, options);
        return written.length;
    }

    /**
     * Internal: the body of `putAll`, reporting *which* keys landed.
     *
     * `flushAll` needs per-key outcomes so it can resolve each caller's promise
     * and requeue only what failed, which a count cannot tell it.
     * @param {string} storeName - Object store name
     * @param {Record<string, *>} entries - Map of key → value to write
     * @param {{bypassRestoreLatch?: boolean, folds?: Record<string, Function>,
     *   commits?: Record<string, {landed: boolean}>}} [options] - Restore/bookkeeping write exemption, the keys whose
     *   value is folded into the stored copy (see `set`), and their queued writes' commit records (a folded key
     *   whose commit landed meanwhile is not folded again)
     * @param {{offline?: boolean, unsettled?: boolean}} [options.attempt] - Set `offline: true` when no connection let
     *   it try at all, `unsettled: true` when the write was given up on and may still land
     * @returns {Promise<Array<string>>} The keys that were written
     * @private
     */
    async _putAllWritten(storeName, entries, options = {}) {
        // Every other write path waits out a reconnect gap; this one used not to,
        // so a ~500ms dropped connection turned a whole store's restore into a
        // silent no-op that still reported "restored".
        if (!this.db && !(await this._awaitConnection())) {
            console.warn(`[Storage] Database not available, cannot bulk write to store: ${storeName}`);
            // Not a refusal of the values: `flushAll` must not spend their give-up budget on it
            if (options.attempt) options.attempt.offline = true;
            return [];
        }

        if (!options.bypassRestoreLatch && this._heldWrite(storeName, Object.keys(entries || {}))) {
            if (this._closingForTeardown) {
                // The page is ending and cannot wait: a value a restore is writing over right now is let go
                entries = Object.fromEntries(
                    Object.entries(entries).filter(([key]) => !this._heldWrite(storeName, [key]))
                );
            } else await this._waitOutHolds(storeName, Object.keys(entries));
        }

        // A flush only: what was taken out of the queue during the waits has been replaced or deleted since
        if (options.stillQueued) {
            entries = Object.fromEntries(Object.entries(entries).filter(([key]) => options.stillQueued(key)));
        }

        // Recheck after the connection wait, including flushAll's internal calls.
        if (!options.bypassRestoreLatch) entries = this._withoutLatchedKeys(storeName, entries);

        const keys = Object.keys(entries || {});
        if (keys.length === 0) {
            return [];
        }

        const unsettled = [];
        const written = await this._guardedWrite('putAll', `${keys.length} keys`, storeName, unsettled, () =>
            this._runPutAll(storeName, entries, keys, options.folds || null, options)
        );
        if (written === unsettled && options.attempt) options.attempt.unsettled = true;
        return written;
    }

    /**
     * Internal: the body of `_putAllWritten`, without the watchdog.
     * @param {string} storeName - Object store name
     * @param {Record<string, *>} entries - Map of key → value to write
     * @param {Array<string>} keys - `Object.keys(entries)`, already computed
     * @param {Record<string, Function>|null} [folds] - Keys read in the same transaction and written folded
     * @param {{strictFolds?: boolean, writeReport?: Object, listeners?: Record<string, Object>}} [options] - Sync
     *   failure policy, committed values, and who to tell how each key's write ended (see `listenersOf`)
     * @returns {Promise<Array<string>>} The keys that were written
     * @private
     */
    _runPutAll(
        storeName,
        entries,
        keys,
        folds = null,
        { strictFolds = false, writeReport = null, listeners = null, commits = null } = {}
    ) {
        const failuresAtStart = this._quotaFailures;
        return new Promise((resolve) => {
            try {
                const transaction = this.db.transaction([storeName], 'readwrite');
                const store = transaction.objectStore(storeName);
                const written = [];
                const values = {};
                /** Keys an earlier try already landed: counted as written, but nobody is told twice */
                const skipped = new Set();
                /** Whether any put waits on a read, so the transaction cannot be committed yet */
                let reads = false;

                const put = (key, value) => {
                    if (value !== FOLD_DELETE) this._noteLargeWrite(key, storeName, value);
                    const request = value === FOLD_DELETE ? store.delete(key) : store.put(value, key);
                    request.onsuccess = () => {
                        written.push(key);
                        values[key] = value;
                    };
                    request.onerror = () => {
                        console.error(`[Storage] Failed to bulk-write key ${key} to ${storeName}:`, request.error);
                        if (this._isQuotaError(request.error)) {
                            this._handleQuotaExceeded(key, storeName, request.error);
                        }
                    };
                };

                for (const key of keys) {
                    const fold = folds && typeof folds[key] === 'function' ? folds[key] : null;
                    // A queued write tried before (see `_runSave`) checks whether that try landed it first
                    const commit = commits?.[key] || null;
                    const recheck = Boolean(commit?.tried);
                    if (commit) startAttempt(commit);
                    if (!fold && !recheck) {
                        put(key, entries[key]);
                        continue;
                    }
                    // Read and written inside this same transaction, so nothing
                    // another tab commits can land between the two
                    reads = true;
                    const read = store.get(key);
                    read.onsuccess = () => {
                        // A slow earlier try of this write committed it, perhaps folded into a newer value: folding
                        // again would count it twice, and writing a plain value again would undo the newer one
                        if (commit?.landed) {
                            written.push(key);
                            skipped.add(key);
                            return;
                        }
                        if (!fold) {
                            put(key, entries[key]);
                            return;
                        }
                        if (!strictFolds) {
                            put(key, foldForWrite(fold, key, entries[key], read.result));
                            return;
                        }
                        try {
                            const next = fold(read.result, entries[key]);
                            if (next === undefined) throw new Error('The merge returned no value');
                            put(key, next);
                        } catch (error) {
                            // A sync pull must never replace unseen local data as a fallback. Abort the
                            // whole store, including any companion tombstones already queued beside it.
                            console.error(`[Storage] Folding ${key} failed; keeping the stored copy:`, error);
                            writeReport?.failedFolds.push(key);
                            transaction.abort();
                        }
                    };
                    read.onerror = (event) => {
                        if (!fold) {
                            // As in `_runSave`: a plain value is written over a record the check cannot read
                            event?.preventDefault?.();
                            if (commit?.landed) {
                                written.push(key);
                                skipped.add(key);
                            } else put(key, entries[key]);
                            return;
                        }
                        console.error(
                            `[Storage] Failed to read key ${key} in ${storeName} before writing it:`,
                            read.error
                        );
                    };
                }

                if (!reads) commitNow(transaction);

                transaction.oncomplete = () => {
                    if (writeReport) writeReport.values = values;
                    // Only at commit: an aborted transaction leaves a damaged record exactly as damaged
                    for (const key of written) this._noteReadable(key, storeName);
                    const landed = written.filter((key) => !skipped.has(key));
                    if (landed.length > 0) {
                        this._noteWriteCommitted(failuresAtStart);
                        this._announceCommit(storeName, landed, (key) => commits?.[key]?.asked ?? Infinity);
                    }
                    for (const key of landed) tellWriter(listeners?.[key], 'onLanded', key);
                    resolve(written);
                };
                // A quota abort fires `abort` and never `complete` or `error`;
                // without this the promise never settles and every awaiting
                // caller hangs for the life of the page
                transaction.onabort = () => {
                    console.warn(`[Storage] Bulk write transaction aborted for store ${storeName}:`, transaction.error);
                    if (this._isQuotaError(transaction.error)) {
                        this._handleQuotaExceeded(keys[0], storeName, transaction.error);
                    }
                    for (const key of keys) {
                        if (!skipped.has(key)) tellWriter(listeners?.[key], 'onRolledBack', key);
                    }
                    // Per-request `onsuccess` fires before commit, so `written` lists keys
                    // an abort has since rolled back. Reporting them as written would let
                    // flushAll drop them from pendingWrites and tell callers they landed.
                    resolve([]);
                };
                transaction.onerror = () => {
                    console.error(`[Storage] Bulk write transaction failed for store ${storeName}:`, transaction.error);
                    if (this._isQuotaError(transaction.error)) {
                        this._handleQuotaExceeded(keys[0], storeName, transaction.error);
                    }
                    resolve([]);
                };
            } catch (error) {
                console.error(`[Storage] Bulk write transaction failed for store ${storeName}:`, error);
                resolve([]);
            }
        });
    }

    /**
     * Force immediate save of all pending debounced writes.
     *
     * Called from `beforeunload`/`pagehide`, where the page may be torn down at
     * any moment: one transaction per pending key, awaited in turn, is the shape
     * most likely to be cut off half way. Instead every pending key is grouped by
     * store into a single `putAll` transaction, and the stores are issued
     * together rather than awaited one after another, so the whole flush is a
     * handful of transactions started in the same tick.
     * @param {{awaitInFlight?: boolean}} [options] - `awaitInFlight: false` snapshots the
     *   queue without first waiting out writes a timer already started; see `closeForTeardown`
     * @param {{countFailures?: boolean}} [options] - `countFailures: false` leaves the give-up budget
     *   (`MAX_FLUSH_ATTEMPTS`) alone: a failed write stays queued without counting, so a caller that
     *   flushes on a user's press (a backup) cannot be what drops a value
     * @param {{bypassRestoreHold?: boolean}} [options] - `bypassRestoreHold` flushes even while a restore is
     *   running; only `beginRestore`'s own drain and the page-teardown flush pass it
     * @returns {Promise<void>}
     */
    async flushAll({ awaitInFlight = true, countFailures = true, bypassRestoreHold = false } = {}) {
        // Held, not dropped, while a restore is running — the same hold a
        // debounce timer that fires in the window takes (see `_debouncedSave`).
        // Everything queued now was queued after `beginRestore`'s drain (or
        // failed in it), so it is pre-restore state for any key the restore is
        // about to write or has written and not yet latched: landing it here
        // (a hidden tab, a character switch, a version-sync reload) put the old
        // value back over the restored one, and took the entry out of the queue
        // where `finishRestore` would have dropped it. Every entry stays queued;
        // `finishRestore` drops the latched ones and `endRestore` lands the rest.
        if (this._restoreInProgress && !bypassRestoreHold) return;

        // Clear all timers first
        for (const timer of this.saveDebounceTimers.values()) {
            if (timer) {
                clearTimeout(timer);
            }
        }
        this.saveDebounceTimers.clear();

        // Then wait out the writes a timer already started. Their entries are
        // out of `pendingWrites` for the duration, so the snapshot below cannot
        // see them and this method would otherwise report "everything is
        // written" while they were still travelling — the guarantee the
        // character-switch drain, the handoff push and `beginRestore` all rest
        // on. Settled rather than resolved: a failure requeues its value, and
        // the requeue must be in the map before the snapshot is taken so this
        // same flush retries it. That ordering holds because the timer's own
        // `await` on the same promise was registered first and its continuation
        // runs to the requeue without another await, so it is ahead of this one
        // in the microtask queue.
        if (awaitInFlight && this._inFlightWrites.size > 0) {
            await Promise.allSettled(Array.from(this._inFlightWrites));
        }

        // A lost connection is waited for before the snapshot, not after it: a value asked for during that wait
        // would be written first, and the older one snapshotted here over it
        if (!this.db && this.pendingWrites.size > 0) await this._awaitConnection();

        // Snapshot the pending writes rather than clearing the map upfront: an entry is
        // only removed once its write is confirmed, so a failure here leaves the value
        // queued for the next flush instead of discarding it.
        const writes = Array.from(this.pendingWrites.entries());
        if (writes.length === 0) return;

        /** @type {Map<string, Array<{timerKey: string, key: string, pending: object, waiting: Array<Function>}>>} */
        const byStore = new Map();
        for (const [timerKey, pending] of writes) {
            // Skip if a newer write has already replaced this entry.
            if (this.pendingWrites.get(timerKey) !== pending) continue;

            const key = timerKey.substring(timerKey.indexOf(':') + 1);
            // As the timer does: an older write an immediate one has out is carried here too, since that one no
            // longer puts it back once this has been sent
            this._absorbCarried(key, timerKey, pending);
            if (pending.commit) pending.commit.aborted = false;
            // Who asked for the value written here. A write asked for while the flush runs joins the same list for a
            // newer value, and must not be told that this one landing saved it.
            const item = { timerKey, key, pending, waiting: [...(pending.resolvers || [])] };
            const bucket = byStore.get(pending.storeName);
            if (bucket) bucket.push(item);
            else byStore.set(pending.storeName, [item]);
        }

        const flushes = [];
        for (const [storeName, items] of byStore) {
            const entries = {};
            /** Keys whose queued value is folded into the stored copy as it lands */
            let folds = null;
            const queuedOf = new Map(items.map((item) => [item.key, item]));
            /** Whether the value taken here is still the one queued for the key */
            const stillQueued = (key) => {
                const { timerKey, pending } = queuedOf.get(key);
                return this.pendingWrites.get(timerKey) === pending;
            };
            /** Who to tell how each key's write ended */
            const listeners = {};
            /** The queued writes' commit records, so a fold already landed by a slow earlier try is not repeated */
            const commits = {};
            for (const item of items) {
                entries[item.key] = item.pending.value;
                commits[item.key] = item.pending.commit;
                listeners[item.key] = this._entryListeners(item.key, item.pending);
                if (item.pending.fold) {
                    folds = folds || {};
                    folds[item.key] = item.pending.fold;
                }
            }

            // Deliberately not awaited inside the loop: every store's
            // transaction is opened in this tick, and they run concurrently.
            flushes.push(
                (async () => {
                    // Whether the bulk transaction reported at all. A store that
                    // did not answer within the write timeout is a store
                    // something is holding, and the per-key retry below would
                    // add one more transaction per key to the queue behind it —
                    // each of which would sit out the same timeout. An abort is
                    // different: the store answered, one key was poison, and
                    // isolating it is exactly right.
                    const timeoutsBefore = this._writeTimeouts;
                    // Whether a transaction could be opened at all. `MAX_FLUSH_ATTEMPTS` is for a value the store
                    // refuses; with no connection nothing was refused, and every tab hide, unload and character
                    // switch flushes, so three of them in one outage dropped every queued value.
                    const bulkAttempt = {};
                    // The values that need no read first go in a transaction of their own, opened first: it can be
                    // committed here and now, which a closing page does not throw away (see `commitNow`)
                    const needsRead = (key) => Boolean(folds?.[key]) || Boolean(commits[key]?.tried);
                    const groups = [
                        Object.keys(entries).filter((key) => !needsRead(key)),
                        Object.keys(entries).filter(needsRead),
                    ].filter((keys) => keys.length > 0);
                    const written = await Promise.all(
                        groups.map(async (keys) => {
                            try {
                                return await this._putAllWritten(
                                    storeName,
                                    Object.fromEntries(keys.map((key) => [key, entries[key]])),
                                    { folds, listeners, commits, stillQueued, attempt: bulkAttempt }
                                );
                            } catch (error) {
                                console.error(`[Storage] Flush of store ${storeName} failed:`, error);
                                return [];
                            }
                        })
                    );
                    const writtenKeys = new Set(written.flat());
                    const wedged = this._writeTimeouts > timeoutsBefore;
                    /** Keys whose last try found no connection, and so were not tried */
                    const untried = new Set(bulkAttempt.offline ? items.map((item) => item.key) : []);

                    // One key the store refuses — an un-cloneable value, or the key whose
                    // size tipped the quota — aborts the whole transaction and takes every
                    // healthy key in the same store down with it. Retry whatever the bulk
                    // write did not cover one key at a time, so the poison is isolated and
                    // its neighbours drain. (The bulk transaction still reports nothing
                    // written on abort; this is a second pass, not a reinterpretation.)
                    //
                    // Each retry is its own one-key transaction through the same
                    // `_putAllWritten`, not `_saveToIndexedDB`: that path settles on
                    // whichever of request-success and abort arrives first, and a request
                    // succeeds before the commit that then rolls it back — so it would
                    // call an aborted key written.
                    // A key another write has claimed since the snapshot is not
                    // retried. The bulk transaction is opened in the same tick
                    // the values are snapshotted, so nothing can overtake it —
                    // but this second pass opens a *new* transaction after that
                    // one has finished, and an immediate `set` or a `delete` in
                    // between is the newest word on the key. Both go through
                    // `_supersedePending`, which takes the entry out of
                    // `pendingWrites` precisely so an older value cannot land on
                    // top of them; the debounced failure path already consults
                    // that, and this one used not to, so the retry put the stale
                    // value back over a fresh write or resurrected a deleted
                    // key. Identity rather than presence, so a newer *debounced*
                    // write — which replaces the entry rather than removing it,
                    // and lands the key itself when its timer fires — is skipped
                    // by the same test.
                    const stragglers = items.filter(
                        (item) => !writtenKeys.has(item.key) && this.pendingWrites.get(item.timerKey) === item.pending
                    );
                    if (!wedged && !bulkAttempt.offline && stragglers.length > 0) {
                        const attempts = stragglers.map(() => ({}));
                        const retried = await Promise.all(
                            stragglers.map((item, i) =>
                                this._putAllWritten(
                                    storeName,
                                    { [item.key]: item.pending.value },
                                    {
                                        folds: item.pending.fold ? { [item.key]: item.pending.fold } : null,
                                        listeners,
                                        commits,
                                        stillQueued,
                                        attempt: attempts[i],
                                    }
                                )
                            )
                        );
                        stragglers.forEach((item, i) => {
                            if (retried[i].length > 0) writtenKeys.add(item.key);
                            else if (attempts[i].offline) untried.add(item.key);
                        });
                    }

                    for (const { timerKey, key, pending, waiting } of items) {
                        const success = writtenKeys.has(key);
                        if (success && this.pendingWrites.get(timerKey) === pending) {
                            // Only remove if no newer write claimed the slot mid-flush.
                            this.pendingWrites.delete(timerKey);
                            // Same reasoning as the debounced path: with no timer
                            // outstanding the generation entry is dead weight, and
                            // visibilitychange flushes repeatedly over a session.
                            if (!this.saveDebounceTimers.has(timerKey)) {
                                this._writeGeneration.delete(timerKey);
                            }
                            this._flushFailures.delete(timerKey);
                        } else if (!success && countFailures && !untried.has(key) && stillQueued(key)) {
                            const failures = (this._flushFailures.get(timerKey) || 0) + 1;
                            if (failures >= MAX_FLUSH_ATTEMPTS) {
                                console.warn(
                                    `[Storage] Giving up on key ${key} in store ${storeName} after ${failures} failed flushes; the value is being dropped`
                                );
                                if (this.pendingWrites.get(timerKey) === pending) {
                                    this.pendingWrites.delete(timerKey);
                                    if (!this.saveDebounceTimers.has(timerKey)) {
                                        this._writeGeneration.delete(timerKey);
                                    }
                                }
                                this._flushFailures.delete(timerKey);
                            } else {
                                this._flushFailures.set(timerKey, failures);
                            }
                        }
                        for (const r of waiting) {
                            r(success);
                        }
                        // Same reasoning as the debounced failure path: the entry stays
                        // queued for a later retry, but holding these callers' promises
                        // open until that retry would hang them for the rest of the
                        // session. They have just been told the write failed.
                        if (!success) {
                            // One that joined while the flush ran has not been told (see `_queueWaited`)
                            pending.resolvers = (pending.resolvers || []).filter((r) => !waiting.includes(r));
                            pending.holdsFailed = pending.keepFailed;
                        }
                    }
                })()
            );
        }

        await Promise.all(flushes);
    }

    /**
     * Land the pending writes and give the connection back, because the page is going away.
     *
     * The failure this exists to prevent, measured live on 3.47.0: a tab was
     * refreshed twice in quick succession, and from then on every read of the
     * `settings` store hung — in that tab and in every other tab on the origin —
     * while reads of every other store on the same connection answered in
     * milliseconds. Reloading the broken tab changed nothing; reloading the
     * *other* tabs fixed it instantly. That is a readwrite transaction on
     * `settings` left outstanding by a torn-down page: IndexedDB serialises
     * transactions per object store across every connection on the origin, so
     * one orphan blocks that store everywhere until the connection holding it
     * goes away. Nothing in this module ever told a connection to go away.
     *
     * `close()` is the lever, and the shape matters more than the call:
     *
     * - The flush is started but **not** awaited, and `close()` is called in the
     *   same task. `flushAll()` opens its transactions synchronously when there
     *   is nothing in flight, so by the time `close()` runs they exist — and
     *   `close()` does not abort them. It sets the connection's close-pending
     *   flag: no *new* transaction may be started on it, and the browser
     *   finalises and releases it as soon as the outstanding ones finish.
     *   Awaiting the flush first would be tidier and would also be a promise
     *   this method cannot keep: on a real unload the page may not live long
     *   enough to resume from an `await`, which is precisely the case that left
     *   the orphan. Marking the connection close-pending is the part that has to
     *   happen synchronously, and it is the part that is worth having.
     * - The handlers are cleared first. `onclose` would otherwise call
     *   `_reconnect()` and open a fresh connection on a page that is leaving —
     *   the exact thing this is preventing. (A deliberate `close()` does not
     *   fire `onclose` in a compliant browser; this does not depend on that.)
     * - `_closingForTeardown` stops `_awaitConnection` reopening for the same
     *   reason. Writes that flushAll had not yet opened a transaction for are
     *   reported as failed and stay queued; on a page that is being destroyed
     *   that costs nothing, and on a page that comes back (see
     *   `reopenAfterRestore`) they are still in `pendingWrites` and are written
     *   by the next flush.
     *
     * This is the `pagehide` handler's business only. `beforeunload` may be
     * cancelled and `visibilitychange` says nothing about the page ending — see
     * the listener block in `entrypoint.js` for why each of the three differs.
     * @param {string} [reason='pagehide'] - Recorded for `diagnostics()`
     * @returns {Promise<void>} The flush, for tests and for a caller that has time
     */
    closeForTeardown(reason = 'pagehide') {
        if (this._closingForTeardown) return Promise.resolve();
        // A listener that closes storage itself is inside the teardown already
        // running; the outer call finishes it once the listeners are done.
        if (this._runningTeardownListeners) return Promise.resolve();
        // Before the flag goes up: a writer's `set(…, true)` in here still
        // opens its transaction now, on the open connection, and a debounced
        // one is in `pendingWrites` before `flushAll()` takes its snapshot.
        // Once the flag is up either would only be queued behind the close.
        this._runningTeardownListeners = true;
        try {
            for (const listener of Array.from(this._teardownListeners)) {
                try {
                    listener(reason);
                } catch (error) {
                    console.error('[Storage] A pre-teardown listener failed:', error);
                }
            }
        } finally {
            this._runningTeardownListeners = false;
        }
        this._closingForTeardown = true;
        this._deafSince ??= Date.now();
        // A catch-up still out was for before this close: it must not say the page has heard everything
        this._catchUps += 1;
        // A save still waiting for a connection joins the queue now: answered only once the page is back, it would
        // land over newer ones made in between
        const waiting = this._connectionWaiters;
        this._connectionWaiters = waiting.filter(({ onClose }) => !onClose);
        for (const { resolve, onClose } of waiting) if (onClose) resolve({ queued: onClose() });
        this._closeWriteChannel();

        // Deliberately not awaited — see above. Its rejection is not anyone's to
        // handle at this point, but an unhandled one would be logged as a script
        // error on the way out.
        //
        // Nor does it wait out writes a timer already started: their
        // transactions are open and survive the close, but waiting for them
        // first moved the snapshot past the close, so one write in flight (or
        // wedged on a held store) cost every other queued write on a page
        // being destroyed.
        //
        // Past a restore's hold too: the page is ending, so a held write that is
        // not landed now is lost, and most of them are to stores the restore
        // never touches. The restore itself is being cut off at this point and
        // never reaches its latch either way.
        const flush = this.flushAll({ awaitInFlight: false, bypassRestoreHold: true }).catch((error) => {
            console.error('[Storage] Flush during page teardown failed:', error);
        });
        // After the flush has opened its transactions, which leaves out what another tab is restoring over
        this.restoreTabs.close();

        const db = this.db;
        this.db = null;
        this.available = false;
        this._dbNulledReason = reason;
        if (db) {
            db.onversionchange = null;
            db.onclose = null;
            try {
                db.close();
            } catch (error) {
                console.warn('[Storage] Closing the connection on page teardown failed:', error);
            }
        }
        return flush;
    }

    /**
     * Be called synchronously when the page is going away, before the teardown
     * flush takes its snapshot and the connection is closed.
     *
     * For a writer that holds its own coalescing buffer: a `pagehide` listener
     * of its own runs after the entrypoint's, by which point `set()` can only
     * queue behind a closed connection and, on a page being destroyed, nothing
     * lands. Only what the listener does before its first `await` counts —
     * nothing after that runs before the close.
     * @param {(reason: string) => void} listener - Called with the teardown reason
     * @returns {Function} Unsubscribe
     */
    onBeforeTeardown(listener) {
        if (typeof listener !== 'function') return () => {};
        this._teardownListeners.add(listener);
        return () => this._teardownListeners.delete(listener);
    }

    /**
     * Hear about every write to the database — this tab's and, once committed,
     * every other tab's.
     *
     * For a reader that wants to know "has anything changed since I last
     * looked?" without reading everything to find out: the sync push, which
     * otherwise serializes and hashes every store each interval just to learn
     * that nothing moved. This tab's writes are reported when they are asked
     * for (`origin: 'local'`, before a debounced value reaches IndexedDB) and
     * again when they commit (`'commit'`). Other tabs' writes arrive over a
     * BroadcastChannel after they commit (`'remote'`) — never before, so a
     * listener that has heard nothing since it began a read of a store knows
     * the read saw every committed write.
     *
     * `storeName: null` means "something may have changed that was not
     * reported" — the page coming back from the bfcache, where it could not
     * hear the other tabs — and a counter must treat it as a write to every
     * store. `keys: null` means the keys are not listed (a bulk write).
     *
     * A listener cannot rely on hearing other tabs unless
     * {@link Storage#crossTabWritesVisible} says so.
     * @param {(write: {storeName: string|null, keys: Array<string>|null, origin: string}) => void} listener
     *   Called synchronously for each write
     * @returns {Function} Unsubscribe
     */
    onWrite(listener) {
        if (typeof listener !== 'function') return () => {};
        this._writeListeners.add(listener);
        this._listenForOtherTabs();
        return () => this._writeListeners.delete(listener);
    }

    /**
     * Whether other tabs' writes reach `onWrite` listeners in this tab.
     * @returns {boolean} True when a listener is registered and the channel is open and heard
     */
    crossTabWritesVisible() {
        if (this._writeListeners.size === 0) return false;
        return Boolean(this._listenForOtherTabs()?.onmessage);
    }

    /**
     * Open the cross-tab write channel, or learn it cannot be had.
     *
     * Every tab that commits a write opens it to post — a tab with sync off, or
     * not the one running the schedule, still writes records the scheduling tab
     * must hear about. Only a tab with an `onWrite` listener also listens on it
     * (see `_listenForOtherTabs`); one that merely posts carries no handler.
     * Closed while the page says goodbye (`closeForTeardown`) — an open channel
     * can keep a page out of the bfcache — and opened again on the next use.
     * @returns {BroadcastChannel|null} The channel, or null
     * @private
     */
    _openWriteChannel() {
        if (this._writeChannel !== undefined) return this._writeChannel;
        if (this._closingForTeardown) return null;
        this._writeChannel = this._createWriteChannel();
        return this._writeChannel;
    }

    /**
     * A new channel on the write announcements' name, or null where there can be none.
     * @returns {BroadcastChannel|null} The channel, or null
     * @private
     */
    _createWriteChannel() {
        // A page only: under the test runner there are no other tabs, and an
        // open channel would hold the process up
        if (typeof window === 'undefined' || typeof BroadcastChannel !== 'function') return null;
        try {
            const channel = new BroadcastChannel(WRITE_CHANNEL_NAME);
            // Node's channel (a DOM-emulating test) keeps the process alive unless told not to
            channel.unref?.();
            return channel;
        } catch (error) {
            console.warn('[Storage] Cross-tab write announcements are unavailable:', error);
            return null;
        }
    }

    /**
     * Open the write channel with a handler that passes other tabs' commits to
     * this tab's listeners.
     * @returns {BroadcastChannel|null} The channel, or null
     * @private
     */
    _listenForOtherTabs() {
        const channel = this._openWriteChannel();
        if (channel && !channel.onmessage) {
            channel.onmessage = (event) => {
                const data = event?.data;
                if (!data || typeof data.storeName !== 'string') return;
                this._emitWrite(data.storeName, Array.isArray(data.keys) ? data.keys : null, 'remote');
            };
        }
        return channel;
    }

    /**
     * Close the write channel for the page's goodbye. Its next use reopens it.
     * @private
     */
    _closeWriteChannel() {
        const channel = this._writeChannel;
        if (!channel) return;
        this._writeChannel = undefined;
        try {
            channel.onmessage = null;
            channel.close();
        } catch (error) {
            console.warn('[Storage] Closing the write channel failed:', error);
        }
    }

    /**
     * Tell this tab's write listeners about a write.
     * @param {string|null} storeName - The store written, or null for "unknown"
     * @param {Array<string>|null} keys - The keys written, or null when not listed
     * @param {string} origin - 'local', 'commit', 'remote' or 'resumed'
     * @private
     */
    _emitWrite(storeName, keys, origin) {
        // This tab's own commits are marked in `_announceCommit`, which knows when each was asked for
        if (origin === 'remote' || origin === 'resumed') this._markOvertaken(storeName, keys);
        if (this._writeListeners.size === 0) return;
        for (const listener of this._writeListeners) {
            try {
                listener({ storeName, keys, origin });
            } catch (error) {
                console.error('[Storage] A write listener failed:', error);
            }
        }
    }

    /**
     * A write committed: tell this tab's listeners, and every other tab.
     * @param {string} storeName - The store written
     * @param {Array<string>} keys - The keys that landed
     * @param {(key: string) => number} [askedOf] - See `_markOvertaken`
     * @private
     */
    _announceCommit(storeName, keys, askedOf) {
        this._markOvertaken(storeName, keys, askedOf);
        const listed = keys.length > WRITE_CHANNEL_KEYS_MAX ? null : keys;
        this._emitWrite(storeName, listed, 'commit');
        // The teardown flush's own commits land after the channel was closed.
        // They still go out, on a channel opened for the one message: a
        // message posted before close is delivered.
        const closing = this._closingForTeardown;
        const channel = closing ? this._createWriteChannel() : this._openWriteChannel();
        if (!channel) return;
        try {
            channel.postMessage({ storeName, keys: listed });
        } catch (error) {
            console.warn('[Storage] Could not announce a write to other tabs:', error);
        } finally {
            if (closing) channel.close?.();
        }
    }

    /**
     * Open a connection again after a page that said goodbye came back.
     *
     * `pagehide` fires for two different endings. One is the page being
     * destroyed, where nothing after `closeForTeardown()` ever runs. The other
     * is the bfcache: the page is frozen whole and may be restored and resumed,
     * and then it needs a working database again — everything above this module
     * still holds its state and will read and write as if nothing happened.
     * Nothing runs while a page is frozen, so there is no window in which a
     * read could find the closed connection; the first thing that runs on the
     * way back is `pageshow`, and this is what it calls.
     *
     * Closing for the bfcache is not a concession to the destroy case, it is
     * right in its own terms: a frozen page holding an IndexedDB connection is a
     * page that can hold a store for as long as the user leaves the tab in the
     * back-forward history, and browsers may evict it from the bfcache for
     * holding one at all.
     * @returns {Promise<boolean>} Whether a connection is available afterwards
     */
    async reopenAfterRestore() {
        if (!this._closingForTeardown) return Boolean(this.db);
        this._closingForTeardown = false;
        // Frozen, this page may have missed other tabs' write announcements;
        // anyone counting them is told it can no longer vouch for the count.
        this._emitWrite(null, null, 'resumed');
        if (this._writeListeners.size > 0) this._listenForOtherTabs();
        // A reconnect that gave up before the page was frozen says nothing about
        // now, and the wait it suppresses is the one this needs.
        this._lastReconnectFailureAt = 0;

        try {
            await this.openDatabase();
            this.available = Boolean(this.db);
            await this._caughtUp;
            return this.available;
        } catch (error) {
            console.error('[Storage] Reopening IndexedDB after a bfcache restore failed:', error);
            this.available = false;
            return false;
        }
    }

    /**
     * Hold every save, one made from here on included.
     * @returns {() => void} Lets them go
     * @private
     */
    _holdEverything() {
        this.holdQueue();
        const letGo = this.holdWrites(null);
        return () => {
            letGo();
            void this.endRestore();
        };
    }

    /**
     * Find out what other tabs restored, or are restoring, on a page that has not been hearing of it: one back from
     * the back-forward cache, or one whose first try at a connection failed. Every save is held until it is known.
     * @param {number} since - From when it heard nothing, epoch ms
     * @param {() => void} release - Lets the saves go
     * @returns {Promise<void>} Never rejects
     * @private
     */
    async _catchUp(since, release) {
        const mine = ++this._catchUps;
        try {
            await this.restoreTabs.catchUp(since);
            // One begun since, or a page closed again, has still to find out
            if (mine === this._catchUps && !this._closingForTeardown) this._deafSince = null;
        } catch (error) {
            console.error('[Storage] Looking for a backup restored in another tab failed:', error);
        } finally {
            release();
        }
    }

    /**
     * Quiesce live writers before a restore replaces whole keys.
     *
     * Everything already queued is pre-restore state by definition, so it is
     * landed *now*, before the restore overwrites it — a pending write flushed
     * after the restore would be the old value going back on top of the new one.
     * Flushing rather than dropping is deliberate: until the restore has
     * actually written, the queued values are still the truth.
     *
     * @returns {Promise<void>}
     */
    async beginRestore() {
        // Raised before the flush so a timer that fires while the flush's
        // transactions are in flight also holds — the flush below is already
        // writing its value if it was queued in time, and a later write to the
        // same key belongs after the restore's own transaction, not during it.
        this._restoreDepth += 1;
        this._restoreInProgress = true;
        try {
            // Only the outermost restore owns the initial drain. A nested
            // import is already inside the same quiesced window.
            if (this._restoreDepth === 1) await this.flushAll({ bypassRestoreHold: true });
        } catch (error) {
            this._restoreDepth -= 1;
            this._restoreInProgress = this._restoreDepth > 0;
            throw error;
        }
    }

    /**
     * The restore is done writing (or gave up): stop holding debounce timers.
     *
     * Idempotent, and safe to call twice on nested begin/end pairs — a sync
     * pull calls `beginRestore` itself before reading merge bases, and then
     * `importEverything` calls it again on the way in. Every entry a firing
     * timer left queued during the window is flushed now: whatever belonged to
     * a restored store was already dropped by `finishRestore`, so what remains
     * is writes to untouched stores, which must land rather than sit with no
     * timer until the unload flush.
     *
     * Callers pair it with `beginRestore` in a `finally` — a restore that
     * throws must not leave every debounced write in the script held forever.
     * @returns {Promise<void>}
     */
    async endRestore() {
        if (this._restoreDepth === 0) return;
        this._restoreDepth -= 1;
        if (this._restoreDepth > 0) return;
        this._restoreInProgress = false;
        // The writes that waited go first: what is queued was asked for after them. Each opens its transaction in the
        // turn its own wait ends, and began waiting on it before this does
        if (this._heldWriters.size > 0) await Promise.allSettled([...this._heldWriters]);
        await this.flushAll();
    }

    /**
     * How many writes are still on their way to disk: queued behind a debounce timer, or started and not yet
     * settled. A flush that was running while a new write was debounced leaves that write queued, so a caller
     * that needs "nothing of mine is outstanding" loops flush-until-zero (bounded: a write to a latched store
     * or a failing one stays queued by design).
     * @returns {number} Queued plus in-flight writes
     */
    pendingWriteCount() {
        return this.pendingWrites.size + this._inFlightWrites.size;
    }

    /**
     * Take back a `holdQueue()` without saving what it held: the page is closing, and what `closeForTeardown` left
     * out is being restored over. The entries stay queued for a page that comes back.
     * @returns {void}
     */
    dropHold() {
        if (this._restoreDepth === 0) return;
        this._restoreDepth -= 1;
        this._restoreInProgress = this._restoreDepth > 0;
    }

    /**
     * Whether a restore is between `beginRestore()` and `endRestore()`.
     *
     * A write committed in this window can still be written over: the restore worked out its copy of a key earlier,
     * and only a key it held a copy of is folded again as it lands.
     * @returns {boolean} True while a restore is running
     */
    isRestoreInProgress() {
        return this._restoreInProgress;
    }

    /**
     * Latch the stores a restore just replaced, so nothing pre-restore lands on
     * top of them before the reload the UI asks for.
     *
     * Three routes clobber a restored key, and all three are cut here:
     *
     * - a debounce timer scheduled before the restore, which stands down when
     *   it sees the generation has moved (see `_debouncedSave`);
     * - a write requeued after a failure, which has no timer at all and would
     *   be written by the next `flushAll()` — hours later, on unload;
     * - a recorder holding the store's contents in memory, which will merge its
     *   pre-restore array onto whatever it reads and write the result back.
     *
     * Only the first two are storage's to fix outright. The third is a module's
     * own memory, which this cannot reach into, so the honest answer is to
     * refuse its writes and say so: every `set`/`setJSON`/`delete` to a latched
     * store logs and does nothing until the page reloads. The pull toast and the
     * restore alert both say the same thing, because a silent drop would be a
     * worse bug than the one this replaces.
     *
     * @param {Iterable<string>|Map<string, Iterable<string>>} storeNames - Stores the restore wrote whole, or a
     *   Map of store -> keys written (latches those keys only; a null value latches the whole store)
     * @returns {void}
     */
    finishRestore(storeNames) {
        // A Map/object of store -> keys latches only those keys; names alone
        // (an array/Set/iterable of strings) latch whole stores, as before.
        const wholeStores = new Set();
        /** @type {Map<string, Set<string>>} */
        const keyed = new Map();
        const isKeyed =
            storeNames instanceof Map || (storeNames && typeof storeNames === 'object' && !storeNames[Symbol.iterator]);
        if (isKeyed) {
            const pairs = storeNames instanceof Map ? storeNames.entries() : Object.entries(storeNames);
            for (const [name, keys] of pairs) {
                if (keys === null || keys === undefined) wholeStores.add(name);
                else if ([...keys].length > 0) keyed.set(name, new Set(keys));
            }
        } else {
            for (const name of storeNames || []) wholeStores.add(name);
        }
        if (wholeStores.size === 0 && keyed.size === 0) return;

        this._restoreGeneration += 1;
        for (const name of wholeStores) this._restorePendingStores.add(name);
        for (const [name, keys] of keyed) {
            const have = this._restorePendingKeys.get(name) || new Set();
            for (const k of keys) have.add(k);
            this._restorePendingKeys.set(name, have);
        }

        // Anything still queued for an affected store/key predates the restore.
        // Dropping it is the point; its callers are resolved false so nothing
        // is left awaiting a write that will never happen. The queue is keyed
        // `${storeName}:${key}`, which is where the key comes from.
        for (const [timerKey, pending] of Array.from(this.pendingWrites.entries())) {
            const key = timerKey.slice(pending.storeName.length + 1);
            if (!wholeStores.has(pending.storeName) && !keyed.get(pending.storeName)?.has(key)) continue;
            const timer = this.saveDebounceTimers.get(timerKey);
            if (timer) clearTimeout(timer);
            this.saveDebounceTimers.delete(timerKey);
            this.pendingWrites.delete(timerKey);
            this._writeGeneration.delete(timerKey);
            this._flushFailures.delete(timerKey);
            for (const r of pending.resolvers || []) r(false);
        }

        const described = [
            ...wholeStores,
            ...Array.from(keyed, ([name, keys]) => `${name} (${keys.size} key${keys.size === 1 ? '' : 's'})`),
        ];
        console.warn(
            `[Storage] Restored ${described.length} store(s): ${described.join(', ')}. ` +
                'Writes to them are refused until the page reloads, so nothing from before the restore ' +
                'lands on top of it. Reload now — changes made before reloading will not be kept.'
        );
    }

    /**
     * Keep every queued write queued, landing nothing, until `endRestore`: `beginRestore` without its flush, for a
     * page whose queued values may already be older than what another tab restored.
     */
    holdQueue() {
        this._restoreDepth += 1;
        this._restoreInProgress = true;
    }

    /**
     * Make writes to some keys wait while a restore writes over them.
     *
     * The latch goes up only once the restore's transaction has committed. A write asked for while that transaction
     * runs is ordered behind it by IndexedDB, and landed on top of the restored value. Held, it goes ahead once the
     * restore says how its write ended: refused when the key is latched by then, written when the restore failed.
     * The restore's own writes (`bypassRestoreLatch`) never wait.
     * @param {Map<string, Iterable<string>|null>|null} target - Store to the keys held, null for the whole store; or
     *   null for every store
     * @returns {() => void} Lets the waiting writes go; call it after latching what landed. Safe to call twice
     */
    holdWrites(target) {
        const keys = target && new Map([...target].map(([name, held]) => [name, held === null ? null : new Set(held)]));
        const hold = { keys, done: null };
        let settle;
        hold.done = new Promise((resolve) => (settle = resolve));
        this._writeHolds.add(hold);
        return () => {
            this._writeHolds.delete(hold);
            settle();
        };
    }

    /**
     * The hold a write to any of these keys has to wait for.
     * @param {string} storeName - Object store name
     * @param {Array<string>} keys - Keys about to be written
     * @returns {{done: Promise<void>}|null} The hold, or null
     * @private
     */
    _heldWrite(storeName, keys) {
        for (const hold of this._writeHolds) {
            if (!hold.keys) return hold;
            if (!hold.keys.has(storeName)) continue;
            const held = hold.keys.get(storeName);
            if (held === null || keys.some((key) => held.has(key))) return hold;
        }
        return null;
    }

    /**
     * Wait until nothing holds these keys. Callers ask `_heldWrite` first, so an ordinary write opens its
     * transaction in the turn it was asked for, as before.
     * @param {string} storeName - Object store name
     * @param {Array<string>} keys - Keys about to be written
     * @returns {Promise<void>}
     * @private
     */
    _waitOutHolds(storeName, keys) {
        const ahead = [...this._heldWriters];
        const waiting = (async () => {
            try {
                for (let hold = this._heldWrite(storeName, keys); hold; hold = this._heldWrite(storeName, keys)) {
                    await hold.done;
                    // One that began under an earlier hold too wakes for each, and would fall behind this one
                    await Promise.allSettled(ahead);
                }
            } finally {
                this._heldWriters.delete(waiting);
            }
        })();
        this._heldWriters.add(waiting);
        return waiting;
    }

    /**
     * With a store and no key, true while ANY part of the store is latched
     * (whole-store or some keys); pass `key` to ask about that key alone.
     * @param {string} [storeName] - Ask about one store, or omit for any
     * @param {string} [key] - Ask about one key of the store
     * @returns {boolean} True while a restore is waiting for a reload
     */
    isRestorePending(storeName, key) {
        if (storeName === undefined) return this._restorePendingStores.size > 0 || this._restorePendingKeys.size > 0;
        if (this._restorePendingStores.has(storeName)) return true;
        const keys = this._restorePendingKeys.get(storeName);
        if (!keys) return false;
        return key === undefined ? keys.size > 0 : keys.has(key);
    }

    /** @returns {Array<string>} Stores a restore has latched */
    restorePendingStores() {
        return Array.from(new Set([...this._restorePendingStores, ...this._restorePendingKeys.keys()]));
    }

    /**
     * Drop the latched keys from a bulk-write map, warning once per key.
     * @param {string} storeName - Object store name
     * @param {Record<string, *>} entries - Map of key -> value
     * @returns {Record<string, *>} `entries`, or a copy without the refused keys
     * @private
     */
    _withoutLatchedKeys(storeName, entries) {
        if (!this.isRestorePending(storeName)) return entries;
        if (this._restorePendingStores.has(storeName)) {
            // One line per store, not per key (see putAll)
            this._refuseDuringRestore('(bulk write)', storeName, 'save');
            return {};
        }
        const out = {};
        for (const key of Object.keys(entries || {})) {
            if (this._refuseDuringRestore(key, storeName, 'save')) continue;
            out[key] = entries[key];
        }
        return out;
    }

    /**
     * Whether a write must be refused because a restore replaced its store.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @param {string} what - 'save' or 'delete', for the log line
     * @returns {boolean} True when the caller should do nothing
     * @private
     */
    _refuseDuringRestore(key, storeName, what) {
        if (!this.isRestorePending(storeName, key)) return false;
        const seen = `${storeName}:${key}`;
        if (!this._restoreWarned.has(seen)) {
            this._restoreWarned.add(seen);
            console.warn(
                `[Storage] Refusing to ${what} ${storeName}/${key}: a restore replaced this ${this._restorePendingStores.has(storeName) ? 'store' : 'key'} and the page ` +
                    'has not reloaded yet. Reload now — changes made before reloading will not be kept.'
            );
        }
        return true;
    }

    /**
     * Cleanup pending debounced writes without flushing
     */
    cleanupPendingWrites() {
        for (const timer of this.saveDebounceTimers.values()) {
            if (timer) {
                clearTimeout(timer);
            }
        }
        this.saveDebounceTimers.clear();

        // Resolve all pending Promises with false before clearing
        for (const pending of this.pendingWrites.values()) {
            for (const r of pending.resolvers || []) {
                r(false);
            }
        }
        this.pendingWrites.clear();
        this._writeGeneration.clear();
        this._flushFailures.clear();
    }

    /**
     * Take a freshly opened connection as the live one, closing whatever it replaces.
     *
     * Every `open` path used to assign `this.db` directly, which is fine while
     * exactly one open is ever in flight and silently leaks a connection when
     * two are — the `onblocked` retry racing its own original, or a second
     * `initialize()` starting before the first has resolved. A leaked
     * connection is not inert: it holds the database open, so it blocks the
     * next version upgrade (this database is shared with the upstream script,
     * which does upgrade it) and it keeps receiving events nobody reads.
     *
     * The superseded connection's handlers are cleared before it is closed so
     * its own teardown cannot null out the connection that replaced it.
     * @param {IDBDatabase} db - The newly opened connection
     * @private
     */
    _adoptConnection(db) {
        if (this._closingForTeardown) {
            // Asked for before the page closed: it must not hold one, and opens its own should it come back
            db.close?.();
            return;
        }
        const previous = this.db;
        if (previous && previous !== db) {
            previous.onversionchange = null;
            previous.onclose = null;
            try {
                previous.close();
            } catch (error) {
                console.warn('[Storage] Closing a superseded connection failed:', error);
            }
        }
        // From before anything can use the connection: a page that has heard nothing of other tabs' restores for a
        // while finds out first. Here, since a request given up on can still bring one, and one that never answers
        // must hold nothing up
        const release = this._deafSince === null ? null : this._holdEverything();
        this.db = db;
        this._dbNulledReason = null;
        // Now, before a caller that finds the connection back can write ahead of those still waiting for it
        this._answerConnectionWaiters();
        // Every adoption is a new generation, so an operation that started on
        // the old connection can tell that it must not close this one.
        this._connectionGeneration += 1;
        this._setupDbEventHandlers();
        if (release) this._caughtUp = this._catchUp(this._deafSince, release);
    }

    /**
     * Set up event handlers on the active DB connection.
     * @private
     */
    _setupDbEventHandlers() {
        if (!this.db) return;

        this.db.onversionchange = () => {
            console.warn('[Storage] DB connection lost: onversionchange fired (another tab/instance upgraded the DB)');
            this._dbNulledReason = 'onversionchange';
            this.db.close();
            this.db = null;
            this._reconnect();
        };

        this.db.onclose = () => {
            console.warn('[Storage] DB connection lost: onclose fired (connection dropped unexpectedly)');
            this._dbNulledReason = 'onclose';
            this.db = null;
            this._reconnect();
        };
    }

    /**
     * Attempt to reconnect to IndexedDB after the connection is lost.
     * @private
     */
    async _reconnect() {
        if (this._reconnecting) return;
        this._reconnecting = true;

        // Wait a brief moment for any version upgrade to complete
        await new Promise((r) => setTimeout(r, 500));

        try {
            await this.openDatabase();
            this.available = Boolean(this.db);
            console.log('[Storage] Successfully reconnected to IndexedDB');
        } catch (error) {
            console.error('[Storage] Reconnection failed:', error);
            this.available = false;
            this._lastReconnectFailureAt = Date.now();
        } finally {
            this._reconnecting = false;
        }
    }

    /**
     * Wait, briefly, for a lost connection to come back before an operation
     * proceeds without it.
     *
     * Chromium drops IndexedDB connections — another tab upgrading the schema,
     * memory pressure, an extension churning the database — and `_reconnect`
     * reopens it within a second or so. During that gap every read used to
     * answer with its default and every write was refused, which is how a
     * module that loads a record, finds it "empty", and writes it back erased
     * real history. A read that waits out the gap is just a slow read.
     *
     * Only a *lost* connection is waited on. Before the first open (nothing to
     * wait for) and after a reconnect has recently failed (waiting again would
     * stall every operation for the whole outage) this returns at once.
     * @param {{timeoutMs?: number, onClose?: Function}} [options] - `timeoutMs`: longest to wait (5000).
     *   `onClose`: called, instead of waiting on, if the page closes during the wait, in that very turn
     * @returns {Promise<boolean|{queued: *}>} Whether a connection is available now; or what `onClose` returned
     */
    async _awaitConnection({ timeoutMs = 5000, onClose = null } = {}) {
        if (this.db) return true;
        // A page that has said goodbye does not open a connection. `pagehide`
        // has already closed ours precisely so this origin holds none when the
        // page dies, and reconnecting here would hand the dying page a fresh
        // connection to leave a transaction on. A bfcache restore lifts this in
        // `reopenAfterRestore()`, which opens the connection itself.
        if (this._closingForTeardown) return false;
        const lost = Boolean(this._dbNulledReason) || this._reconnecting;
        if (!lost) return false;
        if (this._lastReconnectFailureAt && Date.now() - this._lastReconnectFailureAt < 30_000) return false;

        // One queue for everyone waiting, answered in the order they asked: each polling on its own timer let a
        // later caller go first, and its write was then overwritten by the older one
        const asked = Date.now();
        return new Promise((resolve) => {
            this._connectionWaiters.push({ asked, deadline: asked + timeoutMs, resolve, onClose });
            if (this._connectionWaiters.length === 1) this._pollConnection();
        });
    }

    /**
     * Keep a reconnection going while anyone is waiting for one.
     * @private
     */
    async _pollConnection() {
        while (this._connectionWaiters.length > 0) {
            if (!this.db && !this._reconnecting) {
                // Nobody is bringing it back; start, but do not await — the loop
                // below watches for the result and each waiter's deadline bounds it
                this._reconnect();
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
            this._answerConnectionWaiters();
        }
    }

    /**
     * Answer, in the order they asked, everyone whose wait is over: all of them once there is a connection, else
     * those whose time is up or whose wait has seen a reconnection fail.
     * @private
     */
    _answerConnectionWaiters() {
        const connected = Boolean(this.db);
        const now = Date.now();
        this._connectionWaiters = this._connectionWaiters.filter(({ asked, deadline, resolve }) => {
            const failed = this._lastReconnectFailureAt > asked;
            if (!connected && now < deadline && !failed) return true;
            resolve(connected);
            return false;
        });
    }

    /**
     * The per-store duration histograms, as something printable.
     * @returns {Array<Object>} One row per store, busiest first
     * @private
     */
    _durationRows() {
        const rows = [];
        for (const [storeName, entry] of this._durations) {
            rows.push({
                storeName,
                reads: entry.reads,
                writes: entry.writes,
                readCounts: entry.readCounts.slice(),
                writeCounts: entry.writeCounts.slice(),
                readMaxMs: Math.round(entry.readMaxMs),
                writeMaxMs: Math.round(entry.writeMaxMs),
            });
        }
        rows.sort((a, b) => b.reads + b.writes - (a.reads + a.writes));
        return rows;
    }

    /**
     * Remember a record whose own read failed with `NotReadableError`, and tell the listeners once. Never throws.
     *
     * Called only from reads of that one key in a transaction of its own (`get`, `tryGet`, the key-by-key scan),
     * since a read batched with a damaged record aborts beside it and is not itself damaged.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @param {*} error - The request's or transaction's error
     * @private
     */
    _noteDamagedRead(key, storeName, error) {
        try {
            if (!isDamagedRecordError(error)) return;
            const id = `${storeName}:${key}`;
            if (this._damagedRecords.has(id)) return;
            const entry = {
                store: storeName,
                key,
                error: errorText(error),
                at: Date.now(),
                writtenBytes: this._largeWrites.get(id)?.bytes ?? null,
            };
            this._damagedRecords.set(id, entry);
            console.error(`[Storage] Saved record ${key} in ${storeName} is damaged and cannot be read:`, entry.error);
            for (const listener of [...this._damagedListeners]) {
                try {
                    listener({ ...entry });
                } catch (listenerError) {
                    console.error('[Storage] A damaged-record listener failed:', listenerError);
                }
            }
        } catch {
            // Bookkeeping for a diagnostic must never be what breaks a read
        }
    }

    /**
     * Forget a damaged record once its key has been read, written or deleted successfully.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @private
     */
    _noteReadable(key, storeName) {
        this._readableThisSession.add(`${storeName}:${key}`);
        if (this._damagedRecords.size === 0) return;
        this._damagedRecords.delete(`${storeName}:${key}`);
    }

    /**
     * Whether this page read or wrote the key successfully at some point this session.
     *
     * A record that is damaged now but was readable earlier may be held in memory by a module that read it, with
     * edits not yet pushed: replacing it from the gist (and holding back this page's saves) would lose them. A
     * record that was never readable this session is one this page holds nothing of.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @returns {boolean} True when a read or write of it succeeded since the page loaded
     */
    wasReadableThisSession(key, storeName = 'settings') {
        return this._readableThisSession.has(`${storeName}:${key}`);
    }

    /**
     * Note a value written at `LARGE_WRITE_BYTES` or more, once per key per session. Never throws.
     *
     * Bounded per write: a key already noted is not measured again, one measured small is not measured again for
     * `SIZE_RECHECK_MS`, and a measurement visits at most `SIZE_WALK_BUDGET` values (beyond that the size is
     * estimated, and the warning says so). A key that grows past the limit between two measurements is noted up to
     * a minute late.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @param {*} value - What is being written
     * @private
     */
    _noteLargeWrite(key, storeName, value) {
        try {
            const id = `${storeName}:${key}`;
            if (this._largeWritesNoted.has(id)) return;
            const now = Date.now();
            const checkedAt = this._sizeCheckedAt.get(id);
            if (checkedAt !== undefined && now - checkedAt < SIZE_RECHECK_MS) return;
            const size = approximateBytes(value, Infinity, SIZE_WALK_BUDGET);
            if (size.bytes < LARGE_WRITE_BYTES) {
                if (this._sizeCheckedAt.size >= SIZE_CHECKED_CAP) this._sizeCheckedAt.clear();
                this._sizeCheckedAt.set(id, now);
                return;
            }
            this._sizeCheckedAt.delete(id);
            this._largeWritesNoted.add(id);
            if (this._largeWrites.size >= LARGE_WRITE_CAP) {
                this._largeWrites.delete(this._largeWrites.keys().next().value);
            }
            this._largeWrites.set(id, {
                store: storeName,
                key,
                bytes: size.bytes,
                complete: size.complete,
                estimated: size.estimated,
                at: now,
            });
            const mb = (size.bytes / (1024 * 1024)).toFixed(1);
            const how = size.estimated
                ? ` (estimated from its first ${SIZE_WALK_BUDGET.toLocaleString('en-US')} parts)`
                : '';
            console.warn(`[Storage] Large value written: ${key} in ${storeName}, about ${mb} MB${how}`);
        } catch {
            // A size note must never be what breaks a write
        }
    }

    /**
     * A batched read failed damage-shaped: re-read that key alone, after the batch has settled, so a damaged record
     * is named whichever reader met it, not only one that happened to read it alone. A key that merely aborted
     * beside the damaged one fails with `AbortError` and is never re-read. Never throws.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @param {*} error - The request's error
     * @private
     */
    _confirmDamagedLater(key, storeName, error) {
        try {
            if (!isDamagedRecordError(error)) return;
            const id = `${storeName}:${key}`;
            if (this._damagedRecords.has(id) || this._damageProbesPending.has(id)) return;
            this._damageProbesPending.add(id);
            setTimeout(async () => {
                try {
                    if (!this.db) return;
                    await this._guardedRead('probe', key, storeName, { ok: false, error: null }, () =>
                        this._runProbe(key, storeName)
                    );
                } catch {
                    // A confirmation that cannot run leaves the record for the next reader to find
                } finally {
                    this._damageProbesPending.delete(id);
                }
            }, 0);
        } catch {
            // Bookkeeping for a diagnostic must never be what breaks a read
        }
    }

    /**
     * A whole-store read failed damage-shaped: a cursor does not say which record, so read the store key by key in
     * the background to name it. At most once a minute per store. Never throws.
     * @param {string} storeName - Object store name
     * @param {*} error - The cursor's error
     * @private
     */
    _scanForDamageLater(storeName, error) {
        try {
            if (!isDamagedRecordError(error)) return;
            const last = this._damageScanStartedAt.get(storeName);
            if (this._scansInFlight.has(storeName)) return;
            if (last !== undefined && Date.now() - last < 60_000) return;
            const scheduledAt = Date.now();
            // Marked as scheduled now, so a second failure in the same moment does not schedule another
            this._damageScanStartedAt.set(storeName, scheduledAt - 1);
            setTimeout(async () => {
                try {
                    // A read started by another reader since (a sync's) has already named it, or is naming it
                    const started = this._damageScanStartedAt.get(storeName);
                    if (this._scansInFlight.has(storeName) || (started !== undefined && started >= scheduledAt)) return;
                    if (this.db) await this.readStoreKeyByKey(storeName);
                } catch {
                    // The next whole-store read that fails tries again
                }
            }, 0);
        } catch {
            // Bookkeeping for a diagnostic must never be what breaks a read
        }
    }

    /**
     * Delete a record only if it is damaged right now: read it and, in the same readwrite transaction, delete it
     * only when that read fails with `NotReadableError`.
     *
     * The damaged list is this tab's memory, and another tab (or this one) may have rewritten the record since it
     * was listed; a healthy record is never deleted by this. One transaction, so no write can land between the
     * read that found it damaged and the delete. A write still queued in this tab for the key refuses it too: that
     * write is about to replace the record anyway.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @returns {Promise<{deleted: boolean, reason?: string}>} Whether it was deleted, and why not
     */
    async deleteIfDamaged(key, storeName = 'settings') {
        if (this._refuseDuringRestore(key, storeName, 'delete')) return { deleted: false, reason: 'restoring' };
        if (!this.db && !(await this._awaitConnection())) return { deleted: false, reason: 'no-database' };
        if (this._heldWrite(storeName, [key])) await this._waitOutHolds(storeName, [key]);
        if (this._refuseDuringRestore(key, storeName, 'delete')) return { deleted: false, reason: 'restoring' };
        if (this.pendingWrites.has(`${storeName}:${key}`)) return { deleted: false, reason: 'write-pending' };
        return this._guardedWrite('deleteIfDamaged', key, storeName, { deleted: false, reason: 'timed-out' }, () =>
            this._runDeleteIfDamaged(key, storeName)
        );
    }

    /**
     * The body of `deleteIfDamaged`.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @returns {Promise<{deleted: boolean, reason?: string}>} The outcome
     * @private
     */
    _runDeleteIfDamaged(key, storeName) {
        return new Promise((resolve) => {
            let settled = false;
            let outcome = { deleted: false, reason: 'aborted' };
            const finish = (value) => {
                if (settled) return;
                settled = true;
                resolve(value);
            };
            try {
                const transaction = this.db.transaction([storeName], 'readwrite');
                const store = transaction.objectStore(storeName);
                const read = store.get(key);
                read.onsuccess = () => {
                    outcome = { deleted: false, reason: 'readable' };
                };
                read.onerror = (event) => {
                    if (!isDamagedRecordError(read.error)) {
                        outcome = { deleted: false, reason: 'unreadable' };
                        return;
                    }
                    // Handled: the transaction stays open for the delete instead of aborting
                    event?.preventDefault?.();
                    const removal = store.delete(key);
                    removal.onsuccess = () => {
                        outcome = { deleted: true };
                    };
                };
                transaction.oncomplete = () => {
                    this._noteReadable(key, storeName);
                    if (outcome.deleted) {
                        this._emitWrite(storeName, [key], 'local');
                        this._announceCommit(storeName, [key]);
                        this.clearQuotaState();
                    }
                    finish(outcome);
                };
                transaction.onabort = () => finish({ deleted: false, reason: 'aborted' });
            } catch (error) {
                console.error(`[Storage] Clearing damaged record ${key} failed:`, error);
                finish({ deleted: false, reason: 'error' });
            }
        });
    }

    /**
     * Write a value over a record only if it is damaged right now: read it and, in the same readwrite
     * transaction, `put` the value only when that read fails with `NotReadableError`.
     *
     * The sibling of `deleteIfDamaged`, for a record that has to exist (a registry a sync refuses to run without)
     * rather than be gone. The same guards: the damaged list is this tab's memory and the record may have been
     * rewritten since, so a readable record is never written over; a missing record is not created; a write still
     * queued in this tab for the key refuses it (that write is about to replace the record anyway).
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @param {*} value - What to store over the damaged record
     * @param {Record<string, *>} [companions] - Other records of the same store written in the same transaction,
     *   only when the damaged-read check passes: all land or none does
     * @param {{expect?: Record<string, *>}} [options] - `expect`: companions the caller built from a read of their
     *   own (`key -> the value it read`). Each is read again in the write's transaction, and nothing is written when
     *   one no longer holds that value (another tab wrote it since): reason `companion-changed`
     * @returns {Promise<{written: boolean, reason?: string}>} Whether it was written, and why not
     *   (`readable`, `missing`, `queued-write`, `companion-changed`, `timed-out`, `error`, ...)
     */
    async putIfDamaged(key, storeName, value, companions = null, options = {}) {
        if (value === undefined) return { written: false, reason: 'error' };
        if (this._refuseDuringRestore(key, storeName, 'save')) return { written: false, reason: 'restoring' };
        if (!this.db && !(await this._awaitConnection())) return { written: false, reason: 'no-database' };
        if (this._heldWrite(storeName, [key])) await this._waitOutHolds(storeName, [key]);
        if (this._refuseDuringRestore(key, storeName, 'save')) return { written: false, reason: 'restoring' };
        if (this.pendingWrites.has(`${storeName}:${key}`)) return { written: false, reason: 'queued-write' };
        return this._guardedWrite('putIfDamaged', key, storeName, { written: false, reason: 'timed-out' }, () =>
            this._runPutIfDamaged(key, storeName, value, companions, options?.expect || null)
        );
    }

    /**
     * The body of `putIfDamaged`.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @param {*} value - What to store
     * @param {Record<string, *>|null} companions - Records written in the same transaction
     * @param {Record<string, *>|null} expected - Companions that must still hold these values (see `putIfDamaged`)
     * @returns {Promise<{written: boolean, reason?: string}>} The outcome
     * @private
     */
    _runPutIfDamaged(key, storeName, value, companions, expected) {
        return new Promise((resolve) => {
            let settled = false;
            let outcome = { written: false, reason: 'aborted' };
            const finish = (result) => {
                if (settled) return;
                settled = true;
                resolve(result);
            };
            try {
                const transaction = this.db.transaction([storeName], 'readwrite');
                const store = transaction.objectStore(storeName);
                const read = store.get(key);
                read.onsuccess = () => {
                    outcome = { written: false, reason: read.result === undefined ? 'missing' : 'readable' };
                };
                read.onerror = (event) => {
                    if (!isDamagedRecordError(read.error)) {
                        outcome = { written: false, reason: 'unreadable' };
                        return;
                    }
                    // Handled: the transaction stays open for the put instead of aborting
                    event?.preventDefault?.();
                    const writeAll = () => {
                        const request = store.put(value, key);
                        request.onsuccess = () => {
                            outcome = { written: true };
                        };
                        // A companion that fails aborts the transaction, which takes the record's write with it
                        for (const [companionKey, companionValue] of Object.entries(companions || {})) {
                            store.put(companionValue, companionKey);
                        }
                    };
                    const checks = Object.entries(expected || {});
                    if (checks.length === 0) {
                        writeAll();
                        return;
                    }
                    // Read again here, in the write's own transaction: a companion another tab wrote since the
                    // caller's read is not overwritten with what was built from the older value
                    const tally = { left: checks.length, changed: false };
                    const settle = (same) => {
                        if (!same) tally.changed = true;
                        if (--tally.left > 0) return;
                        if (tally.changed) outcome = { written: false, reason: 'companion-changed' };
                        else writeAll();
                    };
                    for (const [companionKey, was] of checks) {
                        const check = store.get(companionKey);
                        check.onsuccess = () =>
                            settle(JSON.stringify(check.result) === JSON.stringify(was ?? undefined));
                        check.onerror = (checkEvent) => {
                            checkEvent?.preventDefault?.();
                            settle(false);
                        };
                    }
                };
                transaction.oncomplete = () => {
                    if (outcome.written) {
                        this._noteReadable(key, storeName);
                        const written = [key, ...Object.keys(companions || {})];
                        this._emitWrite(storeName, written, 'local');
                        this._announceCommit(storeName, written);
                        this.clearQuotaState();
                    } else if (outcome.reason === 'readable' || outcome.reason === 'missing') {
                        this._noteReadable(key, storeName);
                    }
                    finish(outcome);
                };
                transaction.onabort = () => finish({ written: false, reason: 'aborted' });
            } catch (error) {
                console.error(`[Storage] Repairing damaged record ${key} failed:`, error);
                finish({ written: false, reason: 'error' });
            }
        });
    }

    /**
     * Records found damaged this session (their own read failed with `NotReadableError`), oldest first.
     * @returns {Array<{store: string, key: string, error: string, at: number, writtenBytes: number|null}>} Copies
     */
    damagedRecords() {
        return Array.from(this._damagedRecords.values()).map((entry) => ({ ...entry }));
    }

    /**
     * Be told each time a record is newly found damaged.
     * @param {Function} listener - Called with `{store, key, error, at, writtenBytes}`
     * @returns {Function} Unsubscribe
     */
    onDamagedRecord(listener) {
        if (typeof listener !== 'function') return () => {};
        this._damagedListeners.add(listener);
        return () => this._damagedListeners.delete(listener);
    }

    /**
     * Values written at `LARGE_WRITE_BYTES` or more this session, one per key.
     * @returns {Array<{store: string, key: string, bytes: number, complete: boolean, at: number}>} Copies
     */
    largeWrites() {
        return Array.from(this._largeWrites.values()).map((entry) => ({ ...entry }));
    }

    /**
     * Read a store that could not be read whole, key by key, and say which records are damaged.
     *
     * One damaged record (`NotReadableError`) fails every read batched with it, the whole-store cursor included.
     * This lists the keys, reads them in batches, re-reads each key of a failed batch alone to find the record
     * whose own read fails, and then reads every other key in one transaction, so the rows are one consistent
     * picture of the store less the damaged records.
     *
     * Only a damaged record is ever left out. Any other failure — the keys could not be listed, a lone read timed
     * out or aborted, the final read failed — answers `ok: false`, because a store with rows silently missing is
     * exactly what a whole-store reader must never be handed.
     * @param {string} storeName - Object store name
     * @returns {Promise<{ok: true, rows: Object, damaged: Array<string>}|{ok: false, error: string}>} The rows less
     *   the damaged records, and those records' keys
     */
    readStoreKeyByKey(storeName = 'settings') {
        const inFlight = this._scansInFlight.get(storeName);
        if (inFlight) return inFlight;
        this._damageScanStartedAt.set(storeName, Date.now());
        const scan = this._readStoreKeyByKey(storeName);
        this._scansInFlight.set(storeName, scan);
        const done = () => {
            if (this._scansInFlight.get(storeName) === scan) this._scansInFlight.delete(storeName);
        };
        scan.then(done, done);
        return scan;
    }

    /**
     * `readStoreKeyByKey`'s body; the wrapper shares one read between every caller while it runs.
     * @param {string} storeName - Object store name
     * @returns {Promise<{ok: true, rows: Object, damaged: Array<string>}|{ok: false, error: string}>} As above
     * @private
     */
    async _readStoreKeyByKey(storeName) {
        if (!this.db && !(await this._awaitConnection())) {
            return { ok: false, error: 'database not available' };
        }
        const keys = await this.tryGetAllKeys(storeName);
        if (!Array.isArray(keys)) return { ok: false, error: 'the keys could not be listed' };

        const damaged = [];
        for (let index = 0; index < keys.length; index += SCAN_BATCH) {
            const chunk = keys.slice(index, index + SCAN_BATCH);
            const batch = await this.tryGetMany(chunk, storeName);
            if (batch instanceof Map) continue;
            for (const key of chunk) {
                const read = await this._guardedRead(
                    'probe',
                    key,
                    storeName,
                    { ok: false, error: { name: 'TimeoutError', message: 'read timed out' } },
                    () => this._runProbe(key, storeName)
                );
                if (read?.ok) continue;
                if (isDamagedRecordError(read?.error)) {
                    damaged.push(key);
                    continue;
                }
                return { ok: false, error: `${key} could not be read: ${errorText(read?.error)}` };
            }
        }

        const skip = new Set(damaged);
        const whole = await this._guardedRead(
            'readAllExcept',
            storeName,
            storeName,
            { ok: false, error: 'read timed out' },
            () => this._runReadAllExcept(storeName, skip)
        );
        if (!whole?.ok) return { ok: false, error: whole?.error || 'read failed' };
        // A record of this store that read this time is not damaged any more
        for (const [id, entry] of [...this._damagedRecords]) {
            if (entry.store === storeName && !skip.has(entry.key)) this._damagedRecords.delete(id);
        }
        return { ok: true, rows: whole.rows, damaged };
    }

    /**
     * One key read alone, answering the error rather than folding it into null.
     * @param {string} key - Storage key
     * @param {string} storeName - Object store name
     * @returns {Promise<{ok: true, found: boolean, value: *}|{ok: false, error: *}>} The read
     * @private
     */
    _runProbe(key, storeName) {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (value) => {
                if (settled) return;
                settled = true;
                resolve(value);
            };
            try {
                const transaction = this.db.transaction([storeName], 'readonly');
                const request = transaction.objectStore(storeName).get(key);
                request.onsuccess = () => {
                    this._noteReadable(key, storeName);
                    finish({ ok: true, found: request.result != null, value: request.result });
                };
                request.onerror = () => {
                    this._noteDamagedRead(key, storeName, request.error);
                    finish({ ok: false, error: request.error });
                };
                transaction.onabort = () => {
                    this._noteDamagedRead(key, storeName, transaction.error);
                    finish({ ok: false, error: transaction.error });
                };
            } catch (error) {
                finish(isConnectionGone(error) ? READ_WEDGED : { ok: false, error });
            }
        });
    }

    /**
     * Every key of a store but `skip`, listed and read in one transaction.
     * @param {string} storeName - Object store name
     * @param {Set<*>} skip - Keys left unread
     * @returns {Promise<{ok: true, rows: Object}|{ok: false, error: string}>} The rows
     * @private
     */
    _runReadAllExcept(storeName, skip) {
        return new Promise((resolve) => {
            let settled = false;
            const finish = (value) => {
                if (settled) return;
                settled = true;
                resolve(value);
            };
            try {
                const transaction = this.db.transaction([storeName], 'readonly');
                const store = transaction.objectStore(storeName);
                const rows = {};
                const listing = store.getAllKeys();
                listing.onsuccess = () => {
                    const keys = (listing.result || []).filter((key) => !skip.has(key));
                    const pending = { count: keys.length };
                    if (pending.count === 0) finish({ ok: true, rows });
                    for (const key of keys) {
                        const request = store.get(key);
                        request.onsuccess = () => {
                            if (request.result !== undefined) rows[key] = request.result;
                            pending.count -= 1;
                            if (pending.count === 0) finish({ ok: true, rows });
                        };
                        request.onerror = () => finish({ ok: false, error: `${key}: ${errorText(request.error)}` });
                    }
                };
                listing.onerror = () => finish({ ok: false, error: errorText(listing.error) });
                transaction.onabort = () => finish({ ok: false, error: errorText(transaction.error) });
            } catch (error) {
                finish(isConnectionGone(error) ? READ_WEDGED : { ok: false, error: errorText(error) });
            }
        });
    }

    /**
     * Return diagnostic info about current storage state.
     *
     * The second half of this — the timeout records, the lost-time windows, the
     * per-store histograms, the census and the write-rate top ten — exists to
     * settle one question from data rather than from anyone's memory of what
     * they were doing at the time: was the page running when an operation
     * failed to come back? See `_timeoutEvents` in the constructor.
     * @returns {Object}
     */
    diagnostics() {
        const now = Date.now();
        const writeRates = Array.from(this._writeCounts.entries())
            .map(([key, count]) => ({ key, count }))
            .sort((a, b) => b.count - a.count)
            .slice(0, 10);
        return {
            dbExists: this.db !== null,
            available: this.available,
            damagedRecords: this.damagedRecords(),
            largeWrites: this.largeWrites(),
            dbName: this.dbName,
            dbVersion: this.dbVersion,
            reconnecting: this._reconnecting,
            lastNullReason: this._dbNulledReason,
            readFailures: Array.from(this._readFailures.values()).map((entry) => ({ ...entry })),
            readTimeouts: this._readTimeouts,
            lastReadTimeout: this._lastReadTimeout,
            writeTimeouts: this._writeTimeouts,
            lastWriteTimeout: this._lastWriteTimeout,
            closingForTeardown: this._closingForTeardown,
            pendingWrites: this.pendingWrites.size,
            activeTimers: this.saveDebounceTimers.size,
            restorePendingStores: this.restorePendingStores(),
            quotaExceeded: this.isQuotaExceeded(),
            quotaExceededAt: this._quotaExceededAt,
            quotaFailures: this._quotaFailures,
            lastQuotaTarget: this._lastQuotaTarget,
            estimate: this._lastEstimate,
            visibility: {
                state: this._visibilityState,
                lastChangeAt: this._lastVisibilityChangeAt,
                msSinceChange: this._lastVisibilityChangeAt ? now - this._lastVisibilityChangeAt : null,
                changes: this._visibilityChanges,
            },
            lostTime: {
                running: Boolean(this._heartbeatTimer),
                totalMs: Math.round(this._lostMsTotal),
                windows: this._lostWindows.map((window) => ({ ...window })),
            },
            recentTimeouts: this._timeoutEvents.map((event) => ({ ...event })),
            durationBuckets: OP_DURATION_BUCKETS_MS.slice(),
            durations: this._durationRows(),
            outstanding: Array.from(this._outstanding.values()).map((entry) => ({
                kind: entry.kind,
                op: entry.op,
                target: entry.target,
                storeName: entry.storeName,
                ageMs: now - entry.startedAt,
            })),
            writeRates,
            slowOps: this._slowOps.map((entry) => ({
                ...entry,
                alongside: entry.alongside.map((other) => ({ ...other })),
            })),
        };
    }
}

const storage = new Storage();

export { STORE_KEY_BUDGETS, CHARACTER_FAMILY_BUDGETS };
export default storage;
