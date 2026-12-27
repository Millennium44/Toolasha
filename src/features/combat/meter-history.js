/**
 * Finished meter sessions, kept after the live board has moved on.
 *
 * The Per-player panel and the trial damage board both measure one session at
 * a time and forget it the moment the next begins: a zone change, a Reset, a
 * character switch or a new trial wipes the table somebody was about to read.
 * This keeps the finished ones — per character, a type each for ordinary
 * combat and guild trials — so either board can redraw one read-only.
 *
 * ## What is kept
 *
 * The last {@link MAX_RECENT} per type, plus up to {@link MAX_FAVOURITES}
 * starred ones that eviction never touches (KikiMeter's `HistoryStore`, by
 * ZhuLiMoon, MIT, has the same rule). A thirty-first star is refused rather than
 * silently pushing an older favourite out.
 *
 * ## How it is stored
 *
 * One index record per character and type — the summaries a list draws — and
 * one record per session body, so starring or renaming rewrites a few hundred
 * bytes rather than every saved session. Bodies are self-contained snapshots
 * whose shape belongs to the module that built them (`combat-history.js`,
 * `guild/trial-history.js`); this module only files them.
 *
 * ## Whose history it is
 *
 * Every read and write names the character explicitly, captured by the caller
 * at the moment the data was the character's — never re-read after an await,
 * because a character switch can land in between. The index cache is keyed by
 * that character too, so a load that finishes after a switch fills the old
 * character's cache and cannot be drawn under the new one.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { BOARD_COLORS, boardNoteHTML, escapeText } from '../../utils/damage-board.js';
import { formatDateTime, formatKMB } from '../../utils/formatters.js';
import { registerSyncMerge, registerSyncRetention } from '../../utils/sync-merge-registry.js';

/** The setting that turns saving and the History views on */
export const HISTORY_SETTING = 'combatMeterHistory';

/** Object store; combat exports already live here and it carries no key budget */
export const HISTORY_STORE = 'combatExport';

/** Unstarred sessions kept per character and type */
export const MAX_RECENT = 10;

/** Starred sessions kept per character and type */
export const MAX_FAVOURITES = 30;

/**
 * Largest serialized session body, in characters.
 *
 * A trial with sixty players and every ability row is the large case; this is
 * several times that, and exists so one malformed snapshot cannot write megabytes.
 */
export const MAX_ENTRY_CHARS = 400_000;

/** Longest user-given name */
export const MAX_NAME_LENGTH = 60;

/** The two kinds of history */
export const HISTORY_TYPES = ['combat', 'trial'];

/** @returns {boolean} Whether sessions are saved and the History views offered */
export function historyEnabled() {
    return config.getSetting(HISTORY_SETTING, true) === true;
}

/** @returns {string} The character logged in now, or `default` before login */
export function currentCharacterId() {
    return String(dataManager.getCurrentCharacterId?.() ?? 'default');
}

/**
 * @param {string} characterId - Whose
 * @param {string} type - `combat` or `trial`
 * @returns {string} The index record's key
 */
export function historyIndexKey(characterId, type) {
    return `meterHistoryIndex_${characterId}_${type}`;
}

/**
 * @param {string} characterId - Whose
 * @param {string} type - `combat` or `trial`
 * @param {string} id - The session's id
 * @returns {string} The body record's key
 */
export function historyEntryKey(characterId, type, id) {
    return `meterHistory_${characterId}_${type}_${id}`;
}

/**
 * A body key's character, type and id.
 *
 * Character ids are numeric (or `default`), so the first `_combat_` or
 * `_trial_` is the type's; the id after it is the summary's own.
 *
 * @param {string} key - A storage key
 * @returns {{characterId: string, type: string, id: string}|null} Null for a key that is not a body's
 */
export function parseHistoryEntryKey(key) {
    const match = /^meterHistory_(.+?)_(combat|trial)_(.+)$/.exec(String(key));
    return match ? { characterId: match[1], type: match[2], id: match[3] } : null;
}

/**
 * The ids an index names.
 * @param {*} value - A stored index
 * @returns {Array<string>|null} Null when the value is not an index
 */
export function indexIds(value) {
    return Array.isArray(value) ? value.map((summary) => summary?.id).filter(Boolean) : null;
}

// A body is kept exactly while its index lists it, so sync neither uploads one
// the index has dropped nor writes one back from the gist (`registerSyncRetention`)
registerSyncRetention({
    store: HISTORY_STORE,
    prefix: 'meterHistory_',
    parse: (key) => {
        const parsed = parseHistoryEntryKey(key);
        return parsed ? { group: `${parsed.characterId}_${parsed.type}`, id: parsed.id } : null;
    },
    index: {
        key: (group) => `meterHistoryIndex_${group}`,
        ids: indexIds,
    },
});

/**
 * Which summaries survive, newest first.
 *
 * Pure. Starred and unstarred sessions are counted separately, so ten new
 * sessions can never push out a favourite.
 *
 * @param {Array<Object>} index - Summaries, any order
 * @returns {{kept: Array<Object>, dropped: Array<Object>}}
 */
export function trimIndex(index) {
    const sorted = [...(index || [])].sort((a, b) => (Number(b?.endedAt) || 0) - (Number(a?.endedAt) || 0));
    const kept = [];
    const dropped = [];
    let recent = 0;
    let starred = 0;
    for (const summary of sorted) {
        if (summary?.favourite) {
            if (starred < MAX_FAVOURITES) {
                starred += 1;
                kept.push(summary);
            } else dropped.push(summary);
        } else if (recent < MAX_RECENT) {
            recent += 1;
            kept.push(summary);
        } else dropped.push(summary);
    }
    return { kept, dropped };
}

/** How long a deleted session's marker is kept, for a device that has not synced since to learn of it */
export const DELETION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * A stored index split into its summaries and its deletion markers.
 *
 * The index stays a bare array of summaries, the shape every build reads.
 * Deletions ride in it as one element with no `id` — `{deleted: {id: at}}` —
 * which an older build's read (`filter(summary => summary?.id)`) drops, so it
 * reads the summaries exactly as before.
 *
 * @param {*} value - A stored index
 * @returns {{summaries: Array<Object>, deleted: Record<string, number>}|null} Null when the value is not an index
 */
export function splitIndex(value) {
    if (!Array.isArray(value)) return null;
    const summaries = [];
    const deleted = {};
    for (const element of value) {
        if (element?.id) {
            summaries.push(element);
            continue;
        }
        if (!element?.deleted || typeof element.deleted !== 'object') continue;
        for (const [id, at] of Object.entries(element.deleted)) {
            const when = Number(at);
            if (Number.isFinite(when)) deleted[id] = Math.max(deleted[id] ?? 0, when);
        }
    }
    return { summaries, deleted };
}

/**
 * Deletion markers younger than {@link DELETION_TTL_MS}.
 * @param {Record<string, number>} deleted - id → when it was deleted
 * @param {number} [now] - Epoch ms
 * @param {number} [ageFactor] - Multiplies the age limit
 * @returns {Record<string, number>}
 */
function freshDeletions(deleted, now = Date.now(), ageFactor = 1) {
    const out = {};
    for (const [id, at] of Object.entries(deleted || {})) if (at >= now - DELETION_TTL_MS * ageFactor) out[id] = at;
    return out;
}

/**
 * An index as stored: its summaries, and its markers when it has any.
 * @param {Array<Object>} summaries - Summaries
 * @param {Record<string, number>} deleted - Markers
 * @returns {Array<Object>}
 */
function joinIndex(summaries, deleted) {
    return Object.keys(deleted || {}).length > 0 ? [...summaries, { deleted }] : summaries;
}

/**
 * One user-editable field of a session on both sides of a fold. Each edit
 * stamps its field (`favouriteAt`, `nameAt`), so an explicit unstar or cleared
 * name beats a stale copy: the later stamp wins. Only when neither side has a
 * stamp (data from before stamps) does `legacy` decide, as the fold always did.
 * A tie on one stamp goes to the incoming side.
 *
 * @param {Object} held - This device's summary
 * @param {Object} incoming - The other device's
 * @param {string} field - The field
 * @param {string} stampField - Its change stamp
 * @param {Function} legacy - `(heldValue, incomingValue) => value` for two unstamped sides
 * @returns {{value: *, at: number}}
 */
function foldStamped(held, incoming, field, stampField, legacy) {
    const heldAt = Number(held[stampField]) || 0;
    const incomingAt = Number(incoming[stampField]) || 0;
    if (!heldAt && !incomingAt) return { value: legacy(held[field], incoming[field]), at: 0 };
    return heldAt > incomingAt ? { value: held[field], at: heldAt } : { value: incoming[field], at: incomingAt };
}

/**
 * Whether the held copy of one saved session is the later save, by the `savedAt` each save stamps. A stamped
 * copy beats an unstamped one (the stamp is only written by a build that has it, after any save without);
 * two unstamped copies, or a tie, have no order and the incoming copy wins, as the fold always did.
 * @param {{savedAt?: number}} held - This side's copy (a summary or a body)
 * @param {{savedAt?: number}} incoming - The other side's
 * @returns {boolean} True when `held` is kept
 */
export function keepsHeldSave(held, incoming) {
    const heldSaved = Number(held?.savedAt) || 0;
    const incomingSaved = Number(incoming?.savedAt) || 0;
    return heldSaved > incomingSaved;
}

/**
 * Fold two devices' indexes of one character and type.
 *
 * The index is the list sync keeps bodies by (see the retention rule above),
 * so taking one side whole would drop the other device's sessions and then
 * their bodies with them. Instead: the union by id; one session on both sides
 * keeps a game-totals reading over a stream one (as a save does), and takes its
 * star and name from the side that changed them last ({@link foldStamped}); a session either side deleted, and has
 * not seen again since, is left out; then the owner's own cap ({@link trimIndex}).
 *
 * @param {*} local - One side's index
 * @param {*} incoming - The other's; it wins what the fold cannot combine
 * @param {number} [now] - Epoch ms, for ageing markers
 * @param {{forUpload?: boolean}} [context] - `forUpload`: the fold builds the gist's copy, so both sides' markers age
 * @returns {*} The folded index
 */
export function mergeHistoryIndex(local, incoming, now = Date.now(), context = null) {
    const forUpload = context?.forUpload === true;
    const mine = splitIndex(local);
    const theirs = splitIndex(incoming);
    if (!mine) return incoming;
    if (!theirs) return local;

    // A pull keeps this device's own markers as stored: they age out when its own index is written
    // ({@link writeIndex}), and ageing them here by the clock made a fold of its own earlier upload read as
    // a change. Only the other side's are judged by the clock; an expired one is not news. An upload ages
    // both sides, so the gist's markers still expire and the shared record cannot grow without bound.
    // (a pull allows its own twice the age, so a device that only pulls does not keep them for ever)
    const deleted = { ...freshDeletions(mine.deleted, now, forUpload ? 1 : 2) };
    for (const [id, at] of Object.entries(freshDeletions(theirs.deleted, now))) {
        deleted[id] = Math.max(deleted[id] ?? 0, at);
    }
    const markers = deleted;

    const byId = new Map();
    for (const summary of mine.summaries) byId.set(summary.id, summary);
    for (const summary of theirs.summaries) {
        const held = byId.get(summary.id);
        if (!held) {
            byId.set(summary.id, summary);
            continue;
        }
        // A game-totals reading beats a stream one; else the later save wins, whichever side holds it (a pull
        // folds the gist as the incoming side even when only this device moved)
        const winner = keepsHeldReading(held, summary) ? held : summary;
        const star = foldStamped(held, summary, 'favourite', 'favouriteAt', (a, b) => Boolean(a || b));
        const label = foldStamped(held, summary, 'name', 'nameAt', (a, b) => b ?? a ?? null);
        byId.set(summary.id, {
            ...winner,
            favourite: Boolean(star.value),
            name: label.value,
            ...(star.at ? { favouriteAt: star.at } : {}),
            ...(label.at ? { nameAt: label.at } : {}),
        });
    }
    const listed = [...byId.values()]
        .filter((summary) => !(summary.id in markers) || (Number(summary.endedAt) || 0) > markers[summary.id])
        .sort(
            (a, b) => (Number(b.endedAt) || 0) - (Number(a.endedAt) || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        );
    // The cap is the owner's own ({@link saveHistoryEntry}); a fold that took nothing from the other side leaves
    // this device's list as it is, since a star removed since the last save leaves more than the cap held
    // until the next save trims (see {@link setFavourite})
    const tookNew = theirs.summaries.some((summary) => !mine.summaries.some((held) => held.id === summary.id));
    return joinIndex(tookNew ? trimIndex(listed).kept : listed, markers);
}

registerSyncMerge({
    store: HISTORY_STORE,
    prefix: 'meterHistoryIndex_',
    merge: (local, incoming, context) => mergeHistoryIndex(local, incoming, Date.now(), context),
    wantsContext: true,
    // Its own pull fold, two arguments: a pull never reads as an upload, and the sync's swapped-roles branch is
    // only taken by a registration whose pull fold is its merge
    pull: (local, incoming) => mergeHistoryIndex(local, incoming),
    label: 'Saved meter sessions',
});

/**
 * Which of two readings of one session to keep, for the index summary and the body alike, so the two always come
 * from the same save: a game-totals reading beats a stream one, else the later save ({@link keepsHeldSave}).
 * @param {Object} held - This side's summary or body
 * @param {Object} incoming - The other side's
 * @returns {boolean} True to keep `held`
 */
export function keepsHeldReading(held, incoming) {
    const heldGame = held?.basis === 'game';
    if (heldGame !== (incoming?.basis === 'game')) return heldGame;
    return keepsHeldSave(held, incoming);
}

/**
 * Fold two copies of one saved session's body by the rule its index summary follows ({@link keepsHeldReading}),
 * whichever side holds it, so the body stays the one the index summary was written with.
 * @param {*} local - This side's body
 * @param {*} incoming - The other side's
 * @returns {*} The body kept
 */
export function mergeHistoryBody(local, incoming) {
    const isBody = (value) => value && typeof value === 'object' && !Array.isArray(value);
    if (!isBody(local)) return incoming;
    if (!isBody(incoming)) return local;
    return keepsHeldReading(local, incoming) ? local : incoming;
}

// Not live-safe, like the index: the body cache would keep serving the copy it read before a pull
registerSyncMerge({
    store: HISTORY_STORE,
    prefix: 'meterHistory_',
    merge: mergeHistoryBody,
    pull: (local, incoming) => mergeHistoryBody(local, incoming),
    label: 'Saved meter session bodies',
});

/**
 * Evenly thin an array to at most `limit` items, keeping the last.
 * @param {Array} items - Anything
 * @param {number} limit - Most kept
 * @returns {Array}
 */
function thinArray(items, limit) {
    if (!Array.isArray(items) || items.length <= limit) return items;
    const step = Math.ceil(items.length / limit);
    const out = items.filter((_, index) => index % step === 0);
    if (out[out.length - 1] !== items[items.length - 1]) out.push(items[items.length - 1]);
    return out;
}

/**
 * What goes first when a body is too large, least useful first. Each step
 * mutates the clone it is handed.
 */
const TRIM_STEPS = [
    [
        'per-enemy ability rows',
        (entry) => {
            for (const player of entry.dealt?.players || []) {
                for (const enemy of player.enemies || []) delete enemy.abilities;
            }
            for (const enemy of entry.dealt?.enemies || []) delete enemy.abilities;
        },
    ],
    [
        'graph detail',
        (entry) => {
            const graph = entry.graph;
            if (!graph) return;
            if (Array.isArray(graph.points)) graph.points = thinArray(graph.points, 60);
            if (Array.isArray(graph.xs) && graph.xs.length > 60) {
                const step = Math.ceil(graph.xs.length / 60);
                const pick = (values) => (values || []).filter((_, index) => index % step === 0);
                graph.xs = pick(graph.xs);
                graph.party = pick(graph.party);
                for (const name of Object.keys(graph.players || {})) graph.players[name] = pick(graph.players[name]);
            }
        },
    ],
    [
        'rotation history',
        (entry) => {
            if (entry.audit) delete entry.audit.history;
        },
    ],
    [
        'wave table',
        (entry) => {
            if (entry.taken) delete entry.taken.waves;
        },
    ],
    [
        'minor ability rows',
        (entry) => {
            const rows = [...(entry.dealt?.players || []), ...(entry.breakdown?.players || [])];
            for (const row of rows) if (Array.isArray(row.abilities)) row.abilities = row.abilities.slice(0, 6);
        },
    ],
    [
        'per-enemy split',
        (entry) => {
            for (const player of entry.dealt?.players || []) delete player.enemies;
        },
    ],
];

/**
 * A body cloned, and cut down to {@link MAX_ENTRY_CHARS} when it is larger.
 *
 * @param {Object} entry - A session body
 * @param {number} [max] - Size limit, in serialized characters
 * @returns {Object|null} The clone, with `trimmed` naming what was cut, or null when it cannot be made to fit
 */
export function fitEntry(entry, max = MAX_ENTRY_CHARS) {
    if (!entry || typeof entry !== 'object') return null;
    let text;
    try {
        text = JSON.stringify(entry);
    } catch (error) {
        console.error('[MeterHistory] A session could not be serialized:', error);
        return null;
    }
    const copy = JSON.parse(text);
    if (text.length <= max) return copy;

    const trimmed = [];
    for (const [name, step] of TRIM_STEPS) {
        step(copy);
        trimmed.push(name);
        if (JSON.stringify(copy).length <= max) return { ...copy, trimmed };
    }
    return null;
}

/**
 * The summary a list draws, off a body.
 * @param {Object} entry - A session body
 * @returns {Object}
 */
function summaryOf(entry) {
    return {
        id: entry.id,
        type: entry.type,
        startedAt: Number(entry.startedAt) || null,
        endedAt: Number(entry.endedAt) || Date.now(),
        // When this reading was saved: the later save of one session wins a fold, whichever device holds it
        savedAt: Number(entry.savedAt) || Date.now(),
        seconds: Number(entry.seconds) || 0,
        basis: entry.basis || 'stream',
        finished: entry.finished !== false,
        label: String(entry.summary?.label || (entry.type === 'trial' ? 'Guild trial' : 'Combat')),
        detail: entry.summary?.detail ? String(entry.summary.detail) : null,
        total: Number(entry.summary?.total) || 0,
        perSecond: Number.isFinite(entry.summary?.perSecond) ? entry.summary.perSecond : null,
        players: Number(entry.summary?.players) || 0,
        favourite: false,
        name: null,
    };
}

/** `characterId:type` → summaries, newest first */
const indexCache = new Map();
/** `characterId:type` → deletion markers carried with the index */
const deletionCache = new Map();
/** Cache keys with a read in flight */
const loading = new Set();
/** Index key → the write chain it is on */
const queues = new Map();
/** The last few bodies read, by entry key */
const bodyCache = new Map();
const BODY_CACHE_SIZE = 4;
/** `characterId:type` → body keys found without an index entry at the first read; swept at a later save */
const orphanCandidates = new Map();
/** Cache keys whose first read has looked for orphans */
const orphanChecked = new Set();

/**
 * Run a task after every earlier task on the same key, so a save and a rename
 * landing together cannot each write an index missing the other's change.
 * @param {string} key - What the tasks share
 * @param {Function} task - Async work
 * @returns {Promise<*>} The task's result
 */
async function runQueued(key, task) {
    const previous = queues.get(key);
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    queues.set(key, gate);
    try {
        if (previous) await previous;
        return await task();
    } finally {
        release();
        if (queues.get(key) === gate) queues.delete(key);
    }
}

/**
 * The stored index, through the cache.
 *
 * Throws when storage could not be read: an unreadable index taken for an empty
 * one would be written back by the next save, losing every session it listed.
 * @param {string} characterId - Whose
 * @param {string} type - Which
 * @returns {Promise<Array<Object>>}
 */
async function readIndex(characterId, type) {
    const cacheKey = `${characterId}:${type}`;
    if (indexCache.has(cacheKey)) return indexCache.get(cacheKey);
    const read = await storage.tryGet(historyIndexKey(characterId, type), HISTORY_STORE);
    // Not cached, so the next read asks again
    if (!read) throw new Error('the saved session list could not be read');
    const stored = splitIndex(read.found ? read.value : []);
    const index = stored ? stored.summaries : [];
    // A write queued behind this read may already have filled the cache
    if (!indexCache.has(cacheKey)) {
        indexCache.set(cacheKey, index);
        deletionCache.set(cacheKey, stored ? stored.deleted : {});
    }
    await findOrphans(characterId, type, index);
    return indexCache.get(cacheKey);
}

/**
 * The first half of the orphan sweep: note the bodies stored under a
 * character and type that its index does not list.
 *
 * Only noted. Another tab can have written a body and not yet its index, so a
 * body missing from the index now is not yet an orphan; a later save looks
 * again at the index as stored ({@link sweepOrphans}) and deletes what is
 * still missing. Bodies left behind this way came from sync writing back
 * bodies the index had dropped, and from deletes that never landed.
 *
 * @param {string} characterId - Whose
 * @param {string} type - Which
 * @param {Array<Object>} index - The index just read
 */
async function findOrphans(characterId, type, index) {
    const cacheKey = `${characterId}:${type}`;
    if (orphanChecked.has(cacheKey)) return;
    orphanChecked.add(cacheKey);
    try {
        const keys = await storage.tryGetAllKeys(HISTORY_STORE);
        if (!Array.isArray(keys)) return;
        const listed = new Set(indexIds(index));
        const prefix = historyEntryKey(characterId, type, '');
        const found = keys.filter((key) => {
            if (typeof key !== 'string' || !key.startsWith(prefix)) return false;
            const parsed = parseHistoryEntryKey(key);
            return parsed?.characterId === characterId && parsed.type === type && !listed.has(parsed.id);
        });
        if (found.length > 0) orphanCandidates.set(cacheKey, found);
    } catch (error) {
        console.warn('[MeterHistory] Looking for orphaned sessions failed:', error);
    }
}

/**
 * The second half: delete the noted bodies the stored index still does not
 * list. Run inside the index's write queue, reading storage rather than the
 * cache, so another tab's index write counts.
 *
 * @param {string} characterId - Whose
 * @param {string} type - Which
 * @param {Array<string>} candidates - Body keys noted by an earlier read
 */
async function sweepOrphans(characterId, type, candidates) {
    const cacheKey = `${characterId}:${type}`;
    try {
        const read = await storage.tryGet(historyIndexKey(characterId, type), HISTORY_STORE);
        // A read that failed says nothing about what is listed, and neither does an index never
        // written: its bodies came from somewhere (a pull) that will hand them back
        if (!read?.found) return;
        const ids = indexIds(read.value);
        if (!ids) return;
        const listed = new Set(ids);
        for (const key of candidates) {
            const parsed = parseHistoryEntryKey(key);
            if (!parsed || listed.has(parsed.id)) continue;
            bodyCache.delete(key);
            await storage.delete(key, HISTORY_STORE);
        }
        if (orphanCandidates.get(cacheKey) === candidates) orphanCandidates.delete(cacheKey);
    } catch (error) {
        console.warn('[MeterHistory] Deleting orphaned sessions failed:', error);
    }
}

/**
 * Write an index and the cache together.
 *
 * Folded into the stored index as it lands ({@link mergeHistoryIndex}): the cache is read once per page, and
 * a session another tab or a sync pull listed since would otherwise be dropped here, and its body swept with
 * the orphans. What the write put down, those sessions included, becomes the cache.
 * @param {string} characterId - Whose
 * @param {string} type - Which
 * @param {Array<Object>} index - Summaries
 * @param {Object} [options]
 * @param {Array<Object>} [options.deleted] - Summaries the player deleted: never folded back
 * @param {boolean} [options.trim] - Apply the cap ({@link trimIndex}) to what is written. Judged on the stored
 *   copies, since a session this page would let go of can have been starred in another tab since
 * @returns {Promise<{listed: Set<string>, unlisted: Array<string>}|null>} The ids written, and those that this
 *   page or storage listed before and the write does not: their bodies can go. Null when the write did not land
 */
async function writeIndex(characterId, type, index, { deleted: removed = [], trim = false } = {}) {
    const cacheKey = `${characterId}:${type}`;
    const before = new Set(indexIds([...(indexCache.get(cacheKey) || []), ...index]));
    indexCache.set(cacheKey, index);
    const deleted = freshDeletions(deletionCache.get(cacheKey));
    deletionCache.set(cacheKey, deleted);
    const gone = new Set(removed.map((summary) => summary.id));
    let folded = null;
    let stood = [];
    const wrote = await storage.set(
        historyIndexKey(characterId, type),
        joinIndex(index, deleted),
        HISTORY_STORE,
        true,
        {
            fold: (stored, held) => {
                folded = null;
                if (!Array.isArray(stored)) return held;
                const rest = stored.filter((element) => !gone.has(element?.id));
                // `forUpload` only ages the markers of both sides, as this write always did with its own
                const merged = mergeHistoryIndex(rest, held, Date.now(), { forUpload: true });
                if (trim) {
                    const parts = splitIndex(merged);
                    folded = joinIndex(trimIndex(parts.summaries).kept, parts.deleted);
                } else folded = merged;
                stood = indexIds(stored);
                return folded;
            },
        }
    );
    if (wrote === false) return null;
    // Nothing was stored to fold into: the index went down as given
    const landed = splitIndex(folded) || { summaries: index, deleted };
    indexCache.set(cacheKey, landed.summaries);
    deletionCache.set(cacheKey, landed.deleted);
    const listed = new Set(indexIds(landed.summaries));
    return { listed, unlisted: [...new Set([...before, ...stood])].filter((id) => !listed.has(id)) };
}

/**
 * A character's saved sessions of one type.
 * @param {string} type - `combat` or `trial`
 * @param {string} [characterId] - Whose; the character logged in now by default
 * @returns {Promise<Array<Object>>} Summaries, newest first
 */
export async function loadHistoryIndex(type, characterId = currentCharacterId()) {
    try {
        return trimIndex(await readIndex(String(characterId), type)).kept;
    } catch (error) {
        console.error('[MeterHistory] Reading saved sessions failed:', error);
        return [];
    }
}

/**
 * The saved sessions already in memory, without reading storage.
 * @param {string} type - `combat` or `trial`
 * @param {string} [characterId] - Whose
 * @returns {Array<Object>|null} Summaries newest first, or null when not read yet
 */
export function cachedHistoryIndex(type, characterId = currentCharacterId()) {
    const index = indexCache.get(`${characterId}:${type}`);
    return index ? trimIndex(index).kept : null;
}

/**
 * Read the list for the character logged in now, then redraw — unless the
 * character changed while it was being read.
 * @param {string} type - `combat` or `trial`
 * @param {Function} redraw - Called once the list is in memory
 */
export async function ensureHistoryLoaded(type, redraw) {
    const characterId = currentCharacterId();
    const cacheKey = `${characterId}:${type}`;
    if (indexCache.has(cacheKey) || loading.has(cacheKey)) return;
    loading.add(cacheKey);
    try {
        await loadHistoryIndex(type, characterId);
    } finally {
        loading.delete(cacheKey);
    }
    // Nothing to draw after a failed read, and redrawing would ask for the list again at once
    if (indexCache.has(cacheKey) && currentCharacterId() === characterId) redraw?.();
}

/**
 * File a finished session.
 *
 * A body with the id of one already saved replaces it and keeps its star and
 * name: the same session saved again is a fuller reading of it (the panel was
 * switched off and on, or a trial went quiet and resumed). A stream reading
 * never replaces one restated in the game's own totals.
 *
 * @param {Object} entry - A session body with `id`, `type`, `endedAt` and `summary`
 * @param {string} characterId - Whose session it was, captured when its data was read
 * @returns {Promise<Object|null>} The summary filed, or null when nothing was written
 */
export async function saveHistoryEntry(entry, characterId) {
    const type = entry?.type;
    if (!HISTORY_TYPES.includes(type) || !entry?.id) return null;
    const owner = String(characterId ?? 'default');

    const fitted = fitEntry(entry);
    if (!fitted) {
        console.warn('[MeterHistory] A finished session is too large to save:', entry.id);
        return null;
    }

    try {
        return await runQueued(historyIndexKey(owner, type), async () => {
            // Noted by an earlier read, never by this save's own: the gap
            // between the two is what lets another tab finish listing a body
            const orphans = orphanCandidates.get(`${owner}:${type}`) || null;
            // Before this save writes its index: what is read back is the
            // stored index as every tab has left it
            if (orphans) await sweepOrphans(owner, type, orphans);
            const index = await readIndex(owner, type);
            const existing = index.find((summary) => summary.id === fitted.id);
            if (existing?.basis === 'game' && fitted.basis !== 'game') return null;
            // Deleted and not fought since: the fold's own rule. An ended trial is read again after every reload
            const deletedAt = freshDeletions(deletionCache.get(`${owner}:${type}`))[fitted.id];
            if (deletedAt !== undefined && !((Number(fitted.endedAt) || 0) > deletedAt)) return null;

            // One stamp for the summary and the body, so a fold keeps the pair from the same save
            // Past the copy it replaces, whose stamp another device's clock can put ahead of this one
            fitted.savedAt = Math.max(Date.now(), (Number(existing?.savedAt) || 0) + 1);
            const summary = {
                ...summaryOf(fitted),
                favourite: Boolean(existing?.favourite),
                name: existing?.name ?? null,
                ...(existing?.favouriteAt ? { favouriteAt: existing.favouriteAt } : {}),
                ...(existing?.nameAt ? { nameAt: existing.nameAt } : {}),
            };
            const { kept } = trimIndex([summary, ...index.filter((held) => held.id !== summary.id)]);
            if (!kept.includes(summary)) return null;

            // By the rule the index write folds with, so the pair stays from one save
            const wrote = await storage.set(historyEntryKey(owner, type, summary.id), fitted, HISTORY_STORE, true, {
                fold: mergeHistoryBody,
            });
            if (wrote === false) return null;
            bodyCache.delete(historyEntryKey(owner, type, summary.id));
            const landed = await writeIndex(owner, type, kept, { trim: true });
            // The stored list may still name every session it did, so their bodies stay
            if (!landed) return summary;

            for (const id of landed.unlisted) {
                const key = historyEntryKey(owner, type, id);
                bodyCache.delete(key);
                await storage.delete(key, HISTORY_STORE);
            }
            // Deleted in another tab, or older than all the cap keeps there
            return landed.listed.has(summary.id) ? summary : null;
        });
    } catch (error) {
        console.error('[MeterHistory] Saving a finished session failed:', error);
        return null;
    }
}

/**
 * One saved session's body.
 * @param {string} type - `combat` or `trial`
 * @param {string} id - The session's id
 * @param {string} [characterId] - Whose
 * @returns {Promise<Object|null>}
 */
export async function getHistoryEntry(type, id, characterId = currentCharacterId()) {
    const key = historyEntryKey(String(characterId), type, id);
    if (bodyCache.has(key)) return bodyCache.get(key);
    try {
        const entry = await storage.get(key, HISTORY_STORE, null);
        if (!entry || typeof entry !== 'object') return null;
        bodyCache.set(key, entry);
        while (bodyCache.size > BODY_CACHE_SIZE) bodyCache.delete(bodyCache.keys().next().value);
        return entry;
    } catch (error) {
        console.error('[MeterHistory] Reading a saved session failed:', error);
        return null;
    }
}

/**
 * A saved session's body, for the character logged in now — or null when the
 * character changed while it was being read.
 * @param {string} type - `combat` or `trial`
 * @param {string} id - The session's id
 * @returns {Promise<Object|null>}
 */
export async function openHistoryEntry(type, id) {
    const characterId = currentCharacterId();
    const entry = await getHistoryEntry(type, id, characterId);
    return currentCharacterId() === characterId ? entry : null;
}

/**
 * Change one summary in place.
 * @param {string} type - Which
 * @param {string} id - Whose summary
 * @param {string} characterId - Whose history
 * @param {Function} change - `(summary, index) => {ok, reason}|undefined`, may mutate a copy it is given
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function updateSummary(type, id, characterId, change) {
    const owner = String(characterId);
    try {
        return await runQueued(historyIndexKey(owner, type), async () => {
            const index = await readIndex(owner, type);
            const held = index.find((summary) => summary.id === id);
            if (!held) return { ok: false, reason: 'missing' };
            const copy = { ...held };
            const verdict = change(copy, index);
            if (verdict && verdict.ok === false) return verdict;
            await writeIndex(
                owner,
                type,
                index.map((summary) => (summary.id === id ? copy : summary))
            );
            return { ok: true };
        });
    } catch (error) {
        console.error('[MeterHistory] Updating a saved session failed:', error);
        return { ok: false, reason: 'error' };
    }
}

/**
 * The stamp of an edit made now. Always past the one it replaces, which another device's clock can put ahead of
 * this one: the fold in {@link writeIndex} keeps the later stamp, and would drop the edit.
 * @param {number} [replaced] - The field's present stamp
 * @returns {number} Epoch ms
 */
function laterThan(replaced) {
    return Math.max(Date.now(), (Number(replaced) || 0) + 1);
}

/**
 * Star or unstar a saved session.
 *
 * Unstarring does not evict on the spot; the next save trims, so a session
 * unstarred by mistake can be starred again before it goes.
 *
 * @param {string} type - `combat` or `trial`
 * @param {string} id - The session's id
 * @param {boolean} on - Star it or not
 * @param {string} [characterId] - Whose
 * @returns {Promise<{ok: boolean, reason?: string}>} `reason: 'full'` when thirty are starred already
 */
export async function setFavourite(type, id, on, characterId = currentCharacterId()) {
    return updateSummary(type, id, characterId, (summary, index) => {
        if (on && !summary.favourite && index.filter((held) => held.favourite).length >= MAX_FAVOURITES) {
            return { ok: false, reason: 'full' };
        }
        summary.favourite = Boolean(on);
        summary.favouriteAt = laterThan(summary.favouriteAt);
        return undefined;
    });
}

/**
 * Name a saved session; an empty name goes back to the automatic label.
 * @param {string} type - `combat` or `trial`
 * @param {string} id - The session's id
 * @param {string} name - The new name
 * @param {string} [characterId] - Whose
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export async function renameEntry(type, id, name, characterId = currentCharacterId()) {
    const clean = String(name ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_NAME_LENGTH);
    return updateSummary(type, id, characterId, (summary) => {
        summary.name = clean || null;
        summary.nameAt = laterThan(summary.nameAt);
        return undefined;
    });
}

/**
 * Delete a saved session, starred or not.
 * @param {string} type - `combat` or `trial`
 * @param {string} id - The session's id
 * @param {string} [characterId] - Whose
 * @returns {Promise<boolean>} Whether it was there
 */
export async function deleteEntry(type, id, characterId = currentCharacterId()) {
    const owner = String(characterId);
    try {
        return await runQueued(historyIndexKey(owner, type), async () => {
            const index = await readIndex(owner, type);
            const held = index.find((summary) => summary.id === id);
            if (!held) return false;
            // Marked, so a sync pull of a copy that still lists it does not bring it back. Never before the session
            // ended, which another device's clock can put ahead of this one: every fold would read it as fought since
            const at = Math.max(Date.now(), Number(held.endedAt) || 0);
            const cacheKey = `${owner}:${type}`;
            deletionCache.set(cacheKey, { ...(deletionCache.get(cacheKey) || {}), [id]: at });
            await writeIndex(
                owner,
                type,
                index.filter((summary) => summary.id !== id),
                { deleted: [held] }
            );
            const key = historyEntryKey(owner, type, id);
            bodyCache.delete(key);
            await storage.delete(key, HISTORY_STORE);
            return true;
        });
    } catch (error) {
        console.error('[MeterHistory] Deleting a saved session failed:', error);
        return false;
    }
}

/**
 * A duration as a person reads it.
 * @param {number} seconds - Length
 * @returns {string} `45s`, `12m 05s`, `1h 02m`
 */
export function formatSessionDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const rest = total % 60;
    if (hours) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
    if (minutes) return `${minutes}m ${String(rest).padStart(2, '0')}s`;
    return `${rest}s`;
}

/**
 * When a session ended, in the user's own date and clock format.
 * @param {number} at - Epoch ms
 * @returns {string}
 */
export function formatSessionDate(at) {
    const date = new Date(Number(at) || 0);
    return formatDateTime(date, { includeSeconds: false });
}

/**
 * The name a session is listed under: the user's, or the automatic label.
 * @param {Object} summaryOrEntry - A summary, or a body with `summary`
 * @returns {string}
 */
export function sessionTitle(summaryOrEntry) {
    return String(summaryOrEntry?.name || summaryOrEntry?.label || summaryOrEntry?.summary?.label || 'Saved session');
}

/**
 * The first line of a copied saved session.
 * @param {Object} entry - A session body
 * @param {Object|null} [summary] - Its summary, for the user's name
 * @returns {string}
 */
export function entryHeading(entry, summary = null) {
    const title = summary?.name || entry?.summary?.label || 'Saved session';
    return (
        `Saved ${entry?.type === 'trial' ? 'trial' : 'session'} — ${title} — ` +
        `${formatSessionDate(entry?.endedAt)}, ${formatSessionDuration(entry?.seconds)}` +
        (entry?.basis === 'game' ? ' (game totals)' : '') +
        (entry?.finished === false ? ' (cut short)' : '')
    );
}

/** Per type: which row is being renamed or confirmed for deletion, and a one-off notice */
const uiState = {
    combat: { renaming: null, confirming: null, notice: null },
    trial: { renaming: null, confirming: null, notice: null },
};

/**
 * @param {string} type - `combat` or `trial`
 * @returns {{renaming: string|null, confirming: string|null, notice: string|null}} Live state, mutable
 */
export function historyUiState(type) {
    return uiState[type] || uiState.combat;
}

/**
 * A small text button for a history row.
 * @param {string} attr - Its data attribute
 * @param {string} id - The session id it acts on
 * @param {string} label - What it says
 * @param {string} title - Its tooltip
 * @param {string} [color] - Ink
 * @returns {string} HTML
 */
function rowButton(attr, id, label, title, color = BOARD_COLORS.dim) {
    return (
        `<button ${attr}="${escapeText(id)}" title="${escapeText(title)}" style="cursor:pointer; padding:0 5px;` +
        ` border-radius:3px; font-size:9.5px; line-height:1.5; color:${color}; background:transparent;` +
        ` border:1px solid ${color}55;">${escapeText(label)}</button>`
    );
}

/**
 * The saved-sessions list.
 *
 * @param {Array<Object>|null} index - Summaries newest first, or null while loading
 * @param {Object} options - What to draw
 * @param {string} options.type - `combat` or `trial`
 * @param {string|null} [options.renaming] - The row showing a name field
 * @param {string|null} [options.confirming] - The row asking to confirm deletion
 * @param {string|null} [options.notice] - A one-off line above the rows
 * @returns {string} HTML
 */
export function historyListHTML(index, { type, renaming = null, confirming = null, notice = null } = {}) {
    const { accent, dim, good, warn } = BOARD_COLORS;
    const what = type === 'trial' ? 'trials' : 'sessions';
    const intro =
        `<div data-history-list="${escapeText(type)}" style="color:${accent}; font-size:12px; font-weight:700;` +
        ` margin-bottom:2px;">Saved ${what}</div>` +
        boardNoteHTML(
            type === 'trial'
                ? `The last ${MAX_RECENT} finished trials for this character, plus up to ${MAX_FAVOURITES} starred. ` +
                      'A trial is saved once, when the game’s own totals arrive — or two minutes after it ends ' +
                      'without them. Click one to open it.'
                : `The last ${MAX_RECENT} finished sessions for this character, plus up to ${MAX_FAVOURITES} ` +
                      'starred. A session is saved when it ends — a zone or party change, Reset, a character ' +
                      'switch — if it lasted 30 seconds of fighting. Click one to open it.'
        );

    const noticeHTML = notice ? boardNoteHTML(escapeText(notice), { color: warn }) : '';
    if (index === null) return intro + noticeHTML + boardNoteHTML('Reading saved sessions…');
    if (!index.length) {
        return intro + noticeHTML + boardNoteHTML(`Nothing saved yet — finished ${what} appear here.`);
    }

    const rows = index
        .map((summary) => {
            const id = summary.id;
            const star = summary.favourite
                ? rowButton('data-history-star', id, '★', 'Starred: never evicted. Click to unstar.', warn)
                : rowButton('data-history-star', id, '☆', 'Star: keep this one past the last ten.');
            const title = sessionTitle(summary);
            const name =
                renaming === id
                    ? `<input data-history-label="${escapeText(id)}" maxlength="${MAX_NAME_LENGTH}" ` +
                      `value="${escapeText(summary.name || '')}" placeholder="${escapeText(summary.label)}" ` +
                      `style="flex:1; min-width:0; font-size:11px; padding:1px 4px; border-radius:3px;` +
                      ` border:1px solid ${accent}; background:rgba(0,0,0,0.3); color:#e8ecf5;">`
                    : `<span data-history-open="${escapeText(id)}" role="button" tabindex="0" ` +
                      `title="${escapeText(`Open ${title}`)}" style="flex:1; min-width:0; font-weight:600;` +
                      ` cursor:pointer; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">` +
                      `${escapeText(title)}</span>`;
            const figures =
                `${formatKMB(Math.round(summary.total))} ${type === 'trial' ? 'damage' : 'team damage'}` +
                (summary.perSecond === null ? '' : ` · ${formatKMB(Math.round(summary.perSecond))} dps`) +
                (summary.basis === 'game' ? ' · game totals' : '') +
                (summary.finished === false ? ' · cut short' : '');
            const confirm = confirming === id;
            return (
                `<div data-history-row="${escapeText(id)}" style="margin:3px 0; padding:4px 6px; border-radius:3px;` +
                ` background:rgba(255,255,255,0.04);">` +
                `<div style="display:flex; gap:6px; align-items:center;">${star}${name}` +
                `<span style="color:${dim}; font-size:10px; white-space:nowrap;">` +
                `${escapeText(formatSessionDuration(summary.seconds))}</span></div>` +
                `<div style="color:${dim}; font-size:10px; line-height:1.5;">` +
                `${escapeText(formatSessionDate(summary.endedAt))}` +
                (summary.name ? ` · ${escapeText(summary.label)}` : '') +
                (summary.detail ? ` · ${escapeText(summary.detail)}` : '') +
                `</div>` +
                `<div style="display:flex; gap:4px; align-items:center; color:${good}; font-size:10px;">` +
                `<span style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">` +
                `${escapeText(figures)}</span>` +
                rowButton('data-history-copy', id, 'Copy', 'Copy this session as text') +
                rowButton('data-history-rename', id, 'Rename', 'Give this session a name') +
                rowButton(
                    'data-history-delete',
                    id,
                    confirm ? 'Delete?' : 'Delete',
                    confirm ? 'Click again to delete it for good' : 'Delete this session',
                    confirm ? warn : dim
                ) +
                `</div></div>`
            );
        })
        .join('');

    return intro + noticeHTML + rows;
}

/**
 * The bar across the top of a board redrawn from a saved session.
 * @param {Object} entry - A session body
 * @param {Object|null} [summary] - Its summary, for the user's name
 * @returns {string} HTML carrying a `data-action="live"` button
 */
export function savedBannerHTML(entry, summary = null) {
    const { warn } = BOARD_COLORS;
    const title = summary?.name || entry?.summary?.label || 'a saved session';
    return (
        `<div data-history-banner style="display:flex; gap:6px; align-items:center; margin:0 0 6px; padding:4px 6px;` +
        ` border-radius:4px; border:1px solid ${warn}66; background:${warn}1a; color:${warn}; font-size:10.5px;` +
        ` line-height:1.4;">` +
        `<span style="flex:1; min-width:0;">Viewing saved ${entry?.type === 'trial' ? 'trial' : 'session'} from ` +
        `${escapeText(formatSessionDate(entry?.endedAt))} — ${escapeText(title)}, ` +
        `${escapeText(formatSessionDuration(entry?.seconds))}. Read-only.</span>` +
        `<button data-action="live" style="cursor:pointer; padding:1px 6px; border-radius:3px; font-size:10px;` +
        ` color:${warn}; background:transparent; border:1px solid ${warn}88; white-space:nowrap;">Back to live</button>` +
        `</div>`
    );
}

/**
 * Wire a drawn list's star, open, rename, copy and delete controls.
 *
 * Every action captures the character before it awaits and redraws only if
 * that character is still the one logged in.
 *
 * @param {HTMLElement} body - Where the list was drawn
 * @param {Object} handlers - What the panel does
 * @param {string} handlers.type - `combat` or `trial`
 * @param {Function} handlers.redraw - Draw the panel again
 * @param {Function} handlers.onOpen - `(entry, summary) => void`, with the body read
 * @param {Function} handlers.copyText - `(entry, summary) => string`
 */
export function wireHistoryList(body, { type, redraw, onOpen, copyText }) {
    const state = historyUiState(type);
    const summaryFor = (id) => (cachedHistoryIndex(type) || []).find((summary) => summary.id === id) || null;
    const guarded = async (work) => {
        const characterId = currentCharacterId();
        try {
            await work(characterId);
        } catch (error) {
            console.error('[MeterHistory] A history action failed:', error);
        }
        if (currentCharacterId() === characterId) redraw();
    };

    body.querySelectorAll('[data-history-star]').forEach((button) => {
        button.addEventListener('click', () => {
            const id = button.dataset.historyStar;
            guarded(async (characterId) => {
                const on = !summaryFor(id)?.favourite;
                const result = await setFavourite(type, id, on, characterId);
                state.notice =
                    result.ok || result.reason !== 'full'
                        ? null
                        : `${MAX_FAVOURITES} are starred already — unstar one before starring another.`;
            });
        });
    });

    body.querySelectorAll('[data-history-open]').forEach((element) => {
        const open = async () => {
            const id = element.dataset.historyOpen;
            const summary = summaryFor(id);
            const entry = await openHistoryEntry(type, id);
            if (!entry) {
                state.notice = 'That session could not be read back.';
                redraw();
                return;
            }
            state.notice = null;
            onOpen(entry, summary);
        };
        element.addEventListener('click', open);
        element.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            open();
        });
    });

    body.querySelectorAll('[data-history-copy]').forEach((button) => {
        button.addEventListener('click', async () => {
            const id = button.dataset.historyCopy;
            const entry = await openHistoryEntry(type, id);
            if (!entry) return;
            try {
                await navigator.clipboard?.writeText?.(copyText(entry, summaryFor(id)));
                button.textContent = 'Copied';
            } catch (error) {
                console.error('[MeterHistory] Copying a saved session failed:', error);
            }
        });
    });

    body.querySelectorAll('[data-history-rename]').forEach((button) => {
        button.addEventListener('click', () => {
            state.renaming = button.dataset.historyRename;
            state.confirming = null;
            redraw();
            body.querySelector('[data-history-label]')?.focus?.();
        });
    });

    body.querySelectorAll('[data-history-label]').forEach((input) => {
        const id = input.dataset.historyLabel;
        const commit = () => {
            if (state.renaming !== id) return;
            state.renaming = null;
            guarded((characterId) => renameEntry(type, id, input.value, characterId));
        };
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                commit();
            } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                state.renaming = null;
                redraw();
            }
        });
        input.addEventListener('blur', commit);
    });

    body.querySelectorAll('[data-history-delete]').forEach((button) => {
        button.addEventListener('click', () => {
            const id = button.dataset.historyDelete;
            if (state.confirming !== id) {
                state.confirming = id;
                redraw();
                return;
            }
            state.confirming = null;
            guarded((characterId) => deleteEntry(type, id, characterId));
        });
    });
}

/** Forget every cache and list state — for tests */
export function _resetMeterHistory() {
    indexCache.clear();
    loading.clear();
    queues.clear();
    bodyCache.clear();
    deletionCache.clear();
    orphanCandidates.clear();
    orphanChecked.clear();
    for (const state of Object.values(uiState)) {
        state.renaming = null;
        state.confirming = null;
        state.notice = null;
    }
}
