/**
 * Notice log
 *
 * Every notice the script has emitted, in order, per character.
 *
 * A notification is by construction a thing you were not there for. The toast
 * lasts ten seconds, the desktop bubble eight, and the tab title carries one
 * bit — so a player who was away for an afternoon, or who was looking at
 * another window, has no way at all to find out what they missed. Worse, the
 * two features either side of this one make that gap wider on purpose:
 * digesting replaces N toasts with one summary, and quiet hours suppress the
 * desktop channel outright. Both of those are only defensible because the
 * individual notices still land here.
 *
 * So this is the record of last resort, and it is written to *before* any
 * delivery decision is taken. A notice that was digested is in it. A notice
 * that arrived at three in the morning during quiet hours is in it. A notice
 * that reached no channel at all — permission refused, no DOM yet — is in it,
 * flagged as undelivered, which is the only way that failure is ever visible.
 *
 * ## Bounded, per character, one key
 *
 * Two hundred entries, oldest dropped. The bound is the feature: an unbounded
 * log in IndexedDB is a slow leak that nobody notices until the store is full,
 * and nobody has ever scrolled back past two hundred notifications. One storage
 * key per character rather than one per entry, because the whole log is read
 * and written as a unit and a key-per-entry store would spend the `settings`
 * key budget on it.
 *
 * ## Why the state is on `globalThis`
 *
 * Same reason as the notification service, which is the only thing that writes
 * here: the production build copies a `src/features/**` module into every
 * bundle that imports it, and three private logs would mean the panel showing a
 * third of what happened. See the service's module comment.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { clockOffsetMs, serverNow, serverTimeOf } from '../../core/server-clock.js';
import { registerSyncMerge, onSyncPullApplied } from '../../utils/sync-merge-registry.js';

/** Entries kept per character; the oldest fall off the end */
export const MAX_ENTRIES = 200;

/** A notice's text is truncated to this before it is stored */
export const MAX_TEXT_LENGTH = 200;

/** Storage key prefix, one key per character */
const KEY_PREFIX = 'noticeLog_';

/** Where the cross-bundle state lives; see the module comment */
const GLOBAL_STATE_KEY = '__toolashaNoticeLog';

/** Used when the game has not said who we are yet */
const UNKNOWN_CHARACTER = 'unknown';

/**
 * An independent record for one character, including any in-flight read.
 * @param {string|null} [characterId] - Owner, or no owner for the switching view
 * @returns {Object} Character log state
 */
function createState(characterId = null) {
    return {
        characterId,
        loadedFor: null,
        entries: [],
        seenAt: 0,
        clearedIds: [],
        clearedUpTo: 0,
        loading: null,
        dirty: false,
        generation: 0,
    };
}

/** @returns {Object} Shared character records and the log currently displayed */
function registry() {
    const host = typeof globalThis === 'undefined' ? {} : globalThis;
    if (!host[GLOBAL_STATE_KEY]) {
        host[GLOBAL_STATE_KEY] = { characters: new Map(), visible: createState(), hiddenFor: null };
    }
    return host[GLOBAL_STATE_KEY];
}

/** @returns {Object} The displayed log, empty during character teardown */
function state() {
    return registry().visible;
}

/** @returns {Object} Select the current character before any read or mutation */
function currentState() {
    const shared = registry();
    const characterId = currentCharacterId();
    if (!shared.characters.has(characterId)) shared.characters.set(characterId, createState(characterId));
    const character = shared.characters.get(characterId);
    // Cleanup listeners still observe the departing id until data-manager has
    // completed teardown. Their writes must not reveal its log again.
    if (shared.hiddenFor !== characterId) shared.visible = character;
    return character;
}

/**
 * Release a finished departing record so returning reloads any storage changes.
 * An unread, dirty record stays in memory until its saved history can be read.
 * @param {Object} character - Record whose pending work may have finished
 */
function releaseInactiveState(character) {
    const shared = registry();
    if (
        shared.visible !== character &&
        !character.loading &&
        !character.dirty &&
        shared.characters.get(character.characterId) === character
    ) {
        shared.characters.delete(character.characterId);
    }
}

/**
 * Who the log currently belongs to.
 * @returns {string} Character id, or a placeholder before the game has said
 */
function currentCharacterId() {
    try {
        return String(dataManager.getCurrentCharacterId?.() || UNKNOWN_CHARACTER);
    } catch (error) {
        console.error('[NoticeLog] Could not read the current character:', error);
        return UNKNOWN_CHARACTER;
    }
}

/**
 * The storage key for one character.
 * @param {string} characterId - Whose log
 * @returns {string} Key in the settings store
 */
export function noticeLogKey(characterId) {
    return `${KEY_PREFIX}${characterId}`;
}

/**
 * What makes two entries the same notice.
 * @param {Object} entry - A log entry
 * @returns {string} Identity
 */
function noticeId(entry) {
    return JSON.stringify([entry.at, entry.key, entry.subject, entry.text]);
}

/**
 * When the notice a cleared identity names was recorded.
 * @param {string} id - From {@link noticeId}
 * @returns {number} Epoch ms, 0 for an identity that cannot be read
 */
function clearedTime(id) {
    try {
        return Number(JSON.parse(id)?.[0]) || 0;
    } catch {
        return 0;
    }
}

/**
 * The identities of cleared notices, each once, capped to those of the newest notices. By notice time and not by
 * list order: a log another device still holds is its newest notices, so an older clear taking the places of a
 * later one would bring back the notices that one cleared. Oldest first, so builds up to 3.105.0, which keep the
 * end of the list, keep the newest too.
 * @param {...*} lists - Identity lists; anything else is skipped
 * @returns {string[]} At most `MAX_ENTRIES`
 */
function lastCleared(...lists) {
    return [...new Set(lists.flatMap((list) => (Array.isArray(list) ? list : [])))].slice(-MAX_ENTRIES);
}

/**
 * The mark a clear of these notices leaves: the server time of the newest one that was stamped with it. A notice
 * recorded before the server's clock was learned, or by an older build, moves no mark, since a fast device's own
 * time would drop other devices' later notices. Never past the server's now.
 * @param {number} held - The mark so far
 * @param {Array<Object>} cleared - The notices being cleared
 * @returns {number} Epoch ms, 0 for none
 */
function clearMark(held, cleared) {
    const newest = cleared.reduce((max, entry) => Math.max(max, Number(entry?.st) || 0), 0);
    return Math.max(held || 0, Math.min(newest, serverNow()));
}

/**
 * Whether a clear's mark covers a notice. Only one stamped with the server's time is judged by it: a device's own
 * clock may run slow, and a notice it has just recorded would read as older than the mark. The rest go by name.
 * @param {Object} entry - A log entry
 * @param {number} clearedUpTo - The mark
 * @returns {boolean} True when the notice is cleared
 */
function underMark(entry, clearedUpTo) {
    const st = Number(entry?.st) || 0;
    return st > 0 && st <= clearedUpTo;
}

/**
 * Two copies of one character's log, as the one log they are.
 *
 * Entries are unioned (an entry is the same notice when its time, event key, subject and text all match: two
 * different notices can share a millisecond and an event key), the read mark is the later
 * of the two, and a clear is two things. `clearedIds` names the cleared notices, the newest `MAX_ENTRIES` of them.
 * `clearedUpTo` is the mark from {@link clearMark}: any server-timed notice up to it is cleared too, so a copy from
 * before several clears cannot bring the first ones back after their names have fallen off the list. Builds up to
 * 3.105.0 read the names and drop the mark when they save; a newer build puts its own back when it next merges.
 * Trimmed to the newest `MAX_ENTRIES`.
 * @param {Object|null|undefined} local - One copy (`{entries, seenAt, clearedIds?, clearedUpTo?}`)
 * @param {Object|null|undefined} incoming - The other
 * @returns {Object} The merged log
 */
export function mergeNoticeLogs(local, incoming) {
    const clearedIds = lastCleared(local?.clearedIds, incoming?.clearedIds);
    const cleared = new Set(clearedIds);
    const clearedUpTo = Math.max(Number(local?.clearedUpTo) || 0, Number(incoming?.clearedUpTo) || 0);
    const seen = new Map();
    for (const entry of [
        ...(Array.isArray(local?.entries) ? local.entries : []),
        ...(Array.isArray(incoming?.entries) ? incoming.entries : []),
    ]) {
        if (!entry) continue;
        const id = noticeId(entry);
        if (cleared.has(id) || underMark(entry, clearedUpTo)) continue;
        seen.set(id, entry);
    }
    const entries = [...seen.values()].sort((a, b) => (a?.at || 0) - (b?.at || 0)).slice(-MAX_ENTRIES);
    const merged = { entries, seenAt: Math.max(Number(local?.seenAt) || 0, Number(incoming?.seenAt) || 0) };
    if (clearedIds.length > 0) merged.clearedIds = clearedIds;
    if (clearedUpTo > 0) merged.clearedUpTo = clearedUpTo;
    return merged;
}

// A pull folds another device's log under the running page: `persist` folds under what is stored when its
// write lands, and the listener below reads a pulled copy into memory
registerSyncMerge({
    store: 'settings',
    prefix: KEY_PREFIX,
    merge: mergeNoticeLogs,
    liveSafe: true,
    label: 'Notice log',
});

/**
 * Load this character's log from storage, once.
 *
 * Idempotent and re-entrant: the first caller starts the read and everyone
 * after it awaits the same promise, so the panel opening mid-load does not
 * produce two half-loaded copies.
 *
 * What it does *not* do is replace what is in memory. A notification can fire
 * before the feature that reads the log has initialised — the alert features
 * start when the websocket does, and this reads IndexedDB — so by the time the
 * read lands there may already be entries. Those are the newest ones there are;
 * dropping them to install the saved ones would lose exactly the notices the
 * player has not seen yet. The saved entries go *underneath* instead, and the
 * merge is by timestamp.
 *
 * Each character retains its own record, so a pending read can finish for its
 * owner after a switch without touching the displayed log. Returning to that
 * character reuses a pending read and preserves notices appended while it ran.
 * Settled departing records are released so later visits reread storage. A
 * failed read leaves live entries pending for a later retry rather than
 * overwriting saved history with a partial log.
 *
 * @returns {Promise<void>} Resolves once the entries are in memory
 */
export async function loadNoticeLog() {
    const shared = currentState();
    const { characterId, generation } = shared;

    if (shared.loading) return await shared.loading;
    if (shared.loadedFor === characterId) return;

    shared.loading = (async () => {
        let readSucceeded = false;
        try {
            const key = noticeLogKey(characterId);
            const probe = await storage.tryGet(key, 'settings');
            // getJSON folds an unreadable store and an absent key into the same
            // null. A read-merge-write log must distinguish those cases.
            if (!probe) return;
            const saved = probe.found ? storage.parseJSON(probe.value, key, null) : null;
            readSucceeded = true;
            // Clearing is authoritative, even if a saved log arrives later.
            if (shared.generation !== generation) return;
            if (saved && Array.isArray(saved.entries)) adoptSaved(shared, saved);
        } catch (error) {
            // Leave live entries in memory, but do not mark the log loaded or
            // write them over saved history we could not read. A later load or
            // append retries the read and merges the two before persisting.
            console.error('[NoticeLog] Could not read the notice log:', error);
        } finally {
            shared.loading = null;
            if (readSucceeded && shared.generation === generation) {
                shared.loadedFor = characterId;
                if (shared.dirty) await persist(shared);
            }
            releaseInactiveState(shared);
        }
    })();

    await shared.loading;
}

/**
 * Put a saved copy of the log underneath what is in memory.
 *
 * Trimmed on the way in as well as on the way out: a log written by a build with a larger bound must not stay
 * over it forever.
 * @param {Object} shared - The character record
 * @param {Object} saved - What storage holds
 */
function adoptSaved(shared, saved) {
    const merged = mergeNoticeLogs(
        {
            entries: shared.entries,
            seenAt: shared.seenAt,
            clearedIds: shared.clearedIds,
            clearedUpTo: shared.clearedUpTo,
        },
        saved
    );
    shared.entries = merged.entries;
    shared.seenAt = merged.seenAt;
    shared.clearedIds = merged.clearedIds || [];
    shared.clearedUpTo = merged.clearedUpTo || 0;
}

/**
 * Write the log back.
 *
 * Not immediate: `storage.set` debounces per key, and a burst of notices — the
 * exact case digesting exists for — would otherwise be a burst of IndexedDB
 * transactions for a record nobody is reading yet.
 *
 * @param {Object} shared - The character record that initiated the write
 * @param {Object} [options] - `clearing`: this write is a clear, so what the write finds stored is named in the
 *   clear too, whether or not this device had read it
 * @returns {Promise<void>} When the write has been handed to storage
 */
async function persist(shared, { clearing = false } = {}) {
    if (!shared.characterId) return;
    // Nothing is written before the saved log has been read back. A notice can
    // arrive first — the websocket is talking while IndexedDB is still
    // answering — and persisting one entry at that moment would overwrite two
    // hundred with it. The load merges and then writes.
    if (shared.loadedFor !== shared.characterId) return;

    try {
        const written = await storage.setJSON(
            noticeLogKey(shared.characterId),
            {
                entries: shared.entries,
                seenAt: shared.seenAt,
                ...(shared.clearedIds.length > 0 ? { clearedIds: shared.clearedIds } : {}),
                ...(shared.clearedUpTo > 0 ? { clearedUpTo: shared.clearedUpTo } : {}),
            },
            'settings',
            false,
            // Another device's notices may have been pulled in since this one was read: the write keeps them
            {
                fold: (stored, value) =>
                    mergeNoticeLogs(
                        stored,
                        clearing
                            ? {
                                  ...value,
                                  clearedIds: lastCleared(
                                      value.clearedIds,
                                      (Array.isArray(stored?.entries) ? stored.entries : [])
                                          .filter(Boolean)
                                          .map(noticeId)
                                  ),
                                  clearedUpTo: clearMark(
                                      value.clearedUpTo,
                                      Array.isArray(stored?.entries) ? stored.entries : []
                                  ),
                              }
                            : value
                    ),
            }
        );
        // A refused write answers false without throwing: the record stays dirty, so a character switch keeps it
        // in memory and the next save carries it
        if (written !== false) shared.dirty = false;
    } catch (error) {
        console.error('[NoticeLog] Could not save the notice log:', error);
    }
}

/**
 * Record one notice.
 *
 * Synchronous in the part that matters — the entry is in memory and countable
 * before this returns — with the write to storage left running. A notification
 * must never wait on IndexedDB to be shown.
 *
 * @param {Object} notice - What happened
 * @param {string} notice.key - The event key it was announced under
 * @param {string} notice.category - Category key from notice-policy
 * @param {string} notice.subject - What it was about, e.g. an item or buff name
 * @param {string} notice.text - The message the player would have read
 * @param {string} notice.urgency - `critical` or `normal`
 * @param {string[]} [notice.channels] - Where it actually went; empty means nowhere
 * @param {number} [notice.at] - Epoch ms, injectable for tests
 * @returns {Object} The entry as stored
 */
export function appendNotice({ key, category, subject, text, urgency, channels = [], at = Date.now() }) {
    const shared = currentState();

    const entry = {
        at,
        // Only once the server's clock is known: see `clearMark`
        ...(clockOffsetMs() === null ? {} : { st: serverTimeOf(at) }),
        key: String(key ?? ''),
        category: String(category ?? 'other'),
        subject: String(subject ?? ''),
        text: String(text ?? '').slice(0, MAX_TEXT_LENGTH),
        urgency: urgency === 'critical' ? 'critical' : 'normal',
        channels: Array.isArray(channels) ? [...channels] : [],
    };

    shared.entries.push(entry);
    if (shared.entries.length > MAX_ENTRIES) {
        shared.entries.splice(0, shared.entries.length - MAX_ENTRIES);
    }
    shared.dirty = true;

    // Deliberately not awaited: see the doc comment. The load is kicked off
    // from here as well as from the feature's `initialize`, so a script whose
    // panel never starts still ends up with a log that survives a reload
    if (shared.loadedFor !== shared.characterId && !shared.loading) loadNoticeLog();
    else persist(shared);
    return entry;
}

/**
 * The log, newest first.
 * @param {number} [limit] - How many at most
 * @returns {Array<Object>} Entries
 */
export function readNotices(limit = MAX_ENTRIES) {
    const entries = state().entries;
    return entries.slice(Math.max(0, entries.length - limit)).reverse();
}

/**
 * How many notices there are in total.
 * @returns {number} Entry count
 */
export function noticeCount() {
    return state().entries.length;
}

/**
 * How many notices have arrived since the log was last read.
 *
 * This is the number the session briefing puts on its "while you were away"
 * line, and the number the overlay tile shows. Read-marks rather than a session
 * boundary, because the question a returning player is asking is "what have I
 * not seen", and a page reload does not answer it.
 *
 * @returns {number} Unread entries
 */
export function unreadNoticeCount() {
    const shared = state();
    return shared.entries.filter((entry) => entry.at > shared.seenAt).length;
}

/**
 * How many notices arrived after a moment.
 * @param {number} since - Epoch ms
 * @returns {number} Entries newer than that
 */
export function noticesSince(since) {
    return state().entries.filter((entry) => entry.at > since).length;
}

/**
 * Mark everything as read.
 * @param {number} [at] - Epoch ms, injectable for tests
 * @returns {void}
 */
export function markNoticesSeen(at = Date.now()) {
    const shared = currentState();
    shared.seenAt = at;
    shared.dirty = true;
    persist(shared);
}

/**
 * Throw the log away, for this character.
 * @returns {Promise<void>} When the empty log has been written
 */
export async function clearNotices() {
    const shared = currentState();
    // Emptying it is authoritative: there is nothing left for a later load to
    // merge underneath, so the write is allowed even if the read never happened
    shared.loadedFor = shared.characterId;
    shared.generation += 1;
    // What is cleared is the notices held here, and (in the write's fold) whatever is stored
    const ids = shared.entries.filter(Boolean).map(noticeId);
    shared.clearedIds = newestCleared(shared.clearedIds, ids);
    shared.clearedUpTo = clearMark(shared.clearedUpTo, shared.entries);
    shared.entries = [];
    shared.seenAt = Date.now();
    await persist(shared, { clearing: true });
}

/**
 * Forget everything held in memory, without touching storage. For tests.
 * @returns {void}
 */
export function _resetNoticeLog() {
    const host = typeof globalThis === 'undefined' ? {} : globalThis;
    delete host[GLOBAL_STATE_KEY];
}

// Hide the departing log immediately. Its own record stays intact: flushAll()
// drains writes already queued, but an outstanding storage read can still
// merge and persist notices later. That work must retain its original owner.
dataManager.on?.('character_switching', () => {
    const shared = registry();
    const departing = shared.visible;
    shared.visible = createState();
    shared.hiddenFor = currentCharacterId();
    releaseInactiveState(departing);
});

/**
 * Read the stored copy under what memory holds, when something else wrote this character's log, so the panel shows
 * it (and a clear made elsewhere empties it) without a reload. Memory and storage are both folded, so nothing is
 * lost either way.
 * @param {Array<string>} keys - The settings keys written
 */
async function adoptWritten(keys) {
    const characterId = currentCharacterId();
    const key = noticeLogKey(characterId);
    if (!keys.includes(key)) return;
    const shared = registry().characters.get(characterId);
    // Not read yet: the load reads what the pull wrote
    if (!shared || shared.loadedFor !== characterId || shared.loading) return;
    const generation = shared.generation;
    const probe = await storage.tryGet(key, 'settings');
    if (!probe?.found || shared.generation !== generation || shared.loadedFor !== characterId) return;
    const saved = storage.parseJSON(probe.value, key, null);
    if (saved && Array.isArray(saved.entries)) adoptSaved(shared, saved);
}

// A sync pull
onSyncPullApplied(async (written) => {
    if (Array.isArray(written?.settings)) await adoptWritten(written.settings);
});

// Another open tab
storage.onWrite?.(({ storeName, keys, origin }) => {
    if (origin !== 'remote' || storeName !== 'settings' || !Array.isArray(keys)) return;
    adoptWritten(keys).catch((error) => console.error('[NoticeLog] Could not read another tab’s write:', error));
});
