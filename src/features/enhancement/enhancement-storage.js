/**
 * Enhancement Tracker Storage
 * Handles persistence of enhancement sessions using IndexedDB
 *
 * Sessions belong to the character that ran them: the iron cow's overnight
 * enhancing run has nothing to do with the market cow's, and a shared key put
 * both in the same list. Keys are therefore scoped per character and derived at
 * every read and write — the user switches characters without reloading the
 * page, so a key resolved once at module load would be the wrong one afterwards.
 * The legacy global value is adopted by the main character exactly once.
 *
 * The sessions map lives in a persisted record (see `utils/persisted-record.js`)
 * so a read that cannot be made does not come back as "no sessions" and get
 * written over the stored ones on the next attempt.
 *
 * Two game tabs on one character both write this map — every attempt saves —
 * so every save merges with what is stored, by session id, rather than writing
 * one tab's memory whole (which put back sessions the other tab had deleted or
 * merged away, and dropped the ones it had started):
 *
 * - a session only the other tab has is kept, and joins this tab's list;
 * - a session both have goes to the copy with more attempts of its own run (not
 *   counting sessions merged into it by hand, see {@link planCopies}), and on a
 *   tie the one with the later activity stamp; otherwise this tab's copy stands. Attempts
 *   first: a session only ever gains them, while a stale copy closed by a reload,
 *   or by a device whose clock runs fast, can carry the later stamp;
 * - a removal, from either tab, is a tombstone under its own key: the id, when
 *   it went and how far the removed copy was (`utils/session-marks.js`). A copy
 *   with more attempts than that outlives it. Tombstones are read fresh before every merge. One older than
 *   {@link TOMBSTONE_TTL_MS} is pruned by a sessions fold that reads the stored
 *   map without its id — never on age alone, since a stale writer (a closing
 *   tab, a departing character) can have put the session back meanwhile, and
 *   the tombstone is all that hides it. The fold drops graved ids from what it
 *   writes, so the stored copy goes first and the tombstone after.
 *
 * This tab's removals are the ids it has held — loaded, saved or adopted — and
 * no longer holds. The fold mutates the tracker's live map in place, so what
 * the tracker shows and what it saves next are the merged list.
 *
 * Both keys are `atomic` records: each fold runs inside its write's own
 * readwrite transaction, which IndexedDB serializes across tabs. A read and a
 * later write would let both tabs read the same old map and the second write
 * drop the first one's sessions.
 *
 * Two devices fold the same way (the sync merges at the end of this file): sessions
 * by id, less the ones the two sides' tombstones hide, the later act on each id
 * winning. A sync pull therefore clears no tombstone. A backup restore still does,
 * which is what tells every other device that the session was put back.
 */

import dataManager from '../../core/data-manager.js';
import { readScoped, writeScoped } from '../../utils/character-key.js';
import { createCuratedRecord } from '../../utils/persisted-record.js';
import { serverNow } from '../../core/server-clock.js';
import {
    activityOf,
    attemptsOf,
    deletionsOf,
    hides,
    mergeMarks,
    putMark,
    outlivedBy,
    ownAttemptsOf,
    partsOf,
    readMarks,
    resolveMarks,
    withDeletion,
    withoutOldParts,
    writeMarks,
} from '../../utils/session-marks.js';
import { stableStringify } from '../../utils/stable-stringify.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';

const STORAGE_KEY = 'enhancementTracker_sessions';
const TOMBSTONE_KEY = 'enhancementTracker_sessionTombstones';
const CURRENT_SESSION_KEY = 'enhancementTracker_currentSession';
const STORAGE_STORE = 'settings'; // Use existing 'settings' store

/** How long a removed session's id is remembered: far longer than any tab stays open unreloaded */
export const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Every session merged into this one, by id: the record it was merged with, or null when a build that kept none did it */
function mergedInto(session) {
    const all = new Map();
    const names = (record) => (Array.isArray(record?.mergedFrom) ? record.mergedFrom : []);
    const walk = (record) => {
        for (const id of names(record)) if (!all.has(id)) all.set(id, null);
        for (const part of partsOf(record)) {
            if (!all.get(part.id) || ownAttemptsOf(part) > ownAttemptsOf(all.get(part.id))) all.set(part.id, part);
            walk(part);
        }
    };
    walk(session);
    return all;
}

/**
 * Whether one copy of a session should replace the other: the one whose own run got further, whatever was merged into
 * either, then the one with more merged into it. Never both ways round, unless nothing here tells them apart.
 * @param {Object} stored
 * @param {Object} held
 * @param {(id: string) => Object|undefined} [rowOf] - A session either side still lists, for one merged in by a build
 *   that kept no record of it
 * @returns {boolean}
 */
function storedIsNewer(stored, held, rowOf = () => undefined) {
    const [theirs, mine] = [stored, held].map((copy) => {
        const merged = mergedInto(copy);
        const unrecorded = [...merged].filter(([id, part]) => !part && rowOf(id)).map(([id]) => rowOf(id));
        return {
            own: unrecorded.reduce((left, row) => left - ownAttemptsOf(row), ownAttemptsOf(copy)),
            merged: merged.size,
            total: attemptsOf(copy),
            active: activityOf(copy),
            names: [...merged.keys()].sort().join(),
        };
    });
    for (const by of ['own', 'merged', 'total', 'active', 'names']) {
        if (theirs[by] !== mine[by]) return theirs[by] > mine[by];
    }
    return false;
}

/** What a session says of itself, less what a fold joins from every copy anyway */
function ownContent(session) {
    const { gapAttempts, offlineGaps, keptOver, lastAttempt, ...rest } = session;
    const { gapThrough, ...last } = lastAttempt || {};
    return stableStringify([rest, last]) + stableStringify([gapAttempts, offlineGaps, keptOver, gapThrough]);
}

/**
 * {@link storedIsNewer} between devices: a tie is settled by what the copies say, so every device keeps the same one.
 * With each keeping its own, or the one that happens to come second, they would replace each other's upload for ever.
 */
function newerAnywhere(a, b, rowOf) {
    if (storedIsNewer(a, b, rowOf)) return true;
    return !storedIsNewer(b, a, rowOf) && ownContent(a) > ownContent(b);
}

/**
 * Which copy of every session a fold keeps.
 *
 * A session merged by hand into another lives on inside it, and only its deletion travels. So when the copy it went
 * into is not the one kept (the other device went on with that session, or deleted it, before it heard of the merge),
 * the merged session is a session of its own again: its attempts would be in no session otherwise. It comes back from
 * a list that still has it, or from the record the merge kept.
 * @param {[Object, Object]} maps - Both sides' sessions; not changed
 * @param {Array<Map<string, import('../../utils/session-marks.js').Mark>>} marks - The deletions each side's sessions are judged by
 * @param {typeof storedIsNewer} [isNewer] - {@link newerAnywhere} between devices
 * @returns {{kept: Map<string, {session: Object, copies: Object[]}>, revived: Set<string>}} In the order of the first
 *   map, then the second, then the ones neither lists. `copies` are the other lists' copies too
 */
function planCopies(maps, marks, isNewer = storedIsNewer) {
    /**
     * Whether what was merged into this copy was deleted with it, or later. A part says when it was merged; one that
     * does not is told by its stamp, which `bury` puts alike on a session and on everything merged into it.
     */
    const deletedToo = (side, id, session, partId, part) => {
        const known = marks.map((map) => map.get(partId)).filter(Boolean);
        // One that came back out of a further merge has parts from before it, whose deletions that merge moved up
        const since = Math.max(part?.mergedAt || 0, session.keptOver || 0);
        if (part?.mergedAt) return known.some((mark) => deletionsOf(mark, part).some((at) => at > since));
        const at = deletionsOf(marks[side]?.get(id), session);
        return known.some((mark) => [...mark.cuts.values()].some((when) => at.includes(when)));
    };
    const isRecord = (session) => session !== null && typeof session === 'object';
    const rows = new Map();
    maps.forEach((map, side) => {
        for (const [id, session] of Object.entries(isRecord(map) ? map : {})) {
            if (session == null) continue;
            if (!rows.has(id)) rows.set(id, []);
            rows.get(id).push({ side, session });
        }
    });
    const parts = new Map();
    const revived = new Set();
    const kept = new Map([...rows.keys()].map((id) => [id, null]));
    const rowOf = (id) => {
        const copies = (rows.get(id) || []).map((row) => row.session);
        return copies.reduce(
            (best, copy) => (best && ownAttemptsOf(best) >= ownAttemptsOf(copy) ? best : copy),
            undefined
        );
    };
    const waiting = [...rows.keys()];
    const bringBack = (id, part) => {
        if (part) {
            if (parts.get(id)?.includes(part)) return;
            parts.set(id, [...(parts.get(id) || []), part]);
        } else if (revived.has(id)) return;
        revived.add(id);
        waiting.push(id);
    };
    /** Bring back what was merged into a copy that is not kept, less what `elsewhere` has or was deleted */
    const release = (copy, copyId, side, elsewhere) => {
        const covered = (partId, part) => elsewhere(partId, part) || deletedToo(side, copyId, copy, partId, part);
        const recorded = new Set(mergedInto({ mergedParts: partsOf(copy) }).keys());
        const walk = (record) => {
            for (const part of partsOf(record)) {
                if (covered(part.id, part)) walk(part);
                else bringBack(part.id, part);
            }
        };
        walk(copy);
        for (const id of mergedInto(copy).keys()) {
            if (!recorded.has(id) && rows.has(id) && !covered(id, null)) bringBack(id, null);
        }
    };
    while (waiting.length > 0) {
        const id = waiting.shift();
        const held = rows.get(id) || [];
        const open = revived.has(id) || held.some(({ side, session }) => !hides(marks[side].get(id), session));
        if (!open) {
            for (const { side, session } of held) release(session, id, side, () => false);
            continue;
        }
        const listed = held.map((row) => row.session);
        const released = parts.get(id) || [];
        const copies = [...listed, ...released];
        // Nothing to tell two lists' copies apart: the second's, which is this tab's own
        const best = listed.length > 0 ? listed.reduce((a, b) => (isNewer(a, b, rowOf) ? a : b)) : released[0];
        // ...and one that is listed before a record of it
        const session = released.reduce(
            (a, b) => ((listed.includes(a) ? storedIsNewer : isNewer)(b, a, rowOf) ? b : a),
            best
        );
        kept.set(id, { session, copies });
        const inside = mergedInto(session);
        for (const copy of copies) {
            if (copy === session) continue;
            release(copy, id, 0, (partId, part) => {
                if (!inside.has(partId)) return false;
                const mine = inside.get(partId);
                return !mine || !part || ownAttemptsOf(mine) >= ownAttemptsOf(part);
            });
        }
    }
    for (const [id, entry] of kept) if (!entry) kept.delete(id);
    return { kept, revived };
}

/**
 * Expired tombstones a sessions fold has found nothing left to hide: `{id: removedAt}`.
 * The tombstone fold drops them on both sides — the other tab's copy included.
 */
let prunedGraves = {};

/**
 * Every tombstone this tab has seen stored, by id at its latest removal: read by a load or a fold, or put
 * down by one of this tab's own writes that committed. Only ever what was on disk, never what this tab
 * merely meant to write, so a write that failed cannot make its own tombstone look like one taken away.
 */
let seenGraves = {};

/**
 * The empty maps the record makes for itself (its memory, and what a load folds under memory when nothing
 * is stored). A load that found no key hands one of these to the merge, which must not read it as a
 * stored map that lost every tombstone.
 */
const madeEmpty = new WeakSet();

/** @returns {Object} An empty tombstone map, marked as not read from storage */
function emptyGraves() {
    const graves = {};
    madeEmpty.add(graves);
    return graves;
}

/**
 * Note a tombstone map as stored.
 * @param {Object} graves - `{id: removedAt}`, read from storage or committed to it
 */
function noteSeenGraves(graves) {
    for (const [id, { at }] of readMarks(graves)) {
        if (!(seenGraves[id] >= at)) seenGraves[id] = at;
    }
}

/**
 * The fold of {@link mergeTombstones} and {@link mergeDepartingTombstones}.
 * @param {Object|null} read - `stored`, or null when it is a map the record made itself
 * @param {Object} stored - Tombstones
 * @param {Object} memory - Tombstones
 * @param {Object} seen - `{id: at}` this tab has seen stored
 * @param {Object} [pruned] - `{id: at}` a sessions fold pruned
 * @returns {Object}
 */
function foldGraves(read, stored, memory, seen, pruned = {}) {
    const [theirs, mine] = [readMarks(stored), readMarks(memory)];
    if (read) {
        for (const [id, { at }] of mine) if (!theirs.has(id) && seen[id] >= at) mine.delete(id);
    }
    for (const side of [theirs, mine]) {
        for (const [id, { at }] of side) if (pruned[id] >= at) side.delete(id);
    }
    return writeMarks(mergeMarks(theirs, mine));
}

/**
 * Tombstones from both sides, each id at its latest removal, less the ones a
 * sessions fold pruned (see {@link settleGraves}). Age alone drops nothing.
 *
 * A tombstone this tab holds that the stored map no longer has, and that this
 * tab has seen stored at that removal or a later one, was taken off by someone
 * else: a sync pull or the gist repair in another tab, clearing it for a
 * session the gist brought back (`utils/full-backup.js`). It is dropped rather
 * than folded back, which would hide the restored session here and delete it
 * for every device on the next push. One this tab added and has not seen
 * stored (a removal not yet written, or a removal made again after the clear)
 * is newer than anything taken off, and stays.
 * @param {Object} stored - `{id: removedAt}`
 * @param {Object} memory - `{id: removedAt}`
 * @returns {Object}
 */
function mergeTombstones(stored, memory) {
    const read = stored && typeof stored === 'object' && !madeEmpty.has(stored) ? stored : null;
    const out = foldGraves(read, stored, memory, seenGraves, prunedGraves);
    if (read) noteSeenGraves(read);
    return out;
}

/** What this tab had seen stored of the departing character's tombstones, captured at the switch */
let departingSeen = {};

/**
 * {@link mergeTombstones} for the departing character's last write, which a switch overtook (or its
 * retry): the union, less what another tab cleared since this tab saw it stored, judged by what this tab
 * had seen of the departing character's map at the switch. Nothing of the arriving character's is read
 * or noted.
 * @param {Object} stored - `{id: removedAt}`
 * @param {Object} memory - `{id: removedAt}`
 * @returns {Object}
 */
function mergeDepartingTombstones(stored, memory) {
    const read = stored && typeof stored === 'object' && !madeEmpty.has(stored) ? stored : null;
    return foldGraves(read, stored, memory, departingSeen);
}

/**
 * The removed session ids. Curated with `keepMerging`, so both tabs' tombstones
 * are always folded together; written straight away, since a sessions write
 * landing before the tombstone that explains it would read as "the other tab
 * has not seen this one yet".
 */
const tombstoneRecord = createCuratedRecord({
    base: TOMBSTONE_KEY,
    store: STORAGE_STORE,
    empty: emptyGraves,
    merge: mergeTombstones,
    mergeAfterReset: mergeDepartingTombstones,
    onCommitted: noteSeenGraves,
    keepMerging: true,
    atomic: true,
    immediate: true,
    label: 'EnhancementStorage',
});

/** Sessions this tab has held since its last reset, by id: a held id that disappears was removed here */
let knownIds = new Map();

/** @returns {Map<string, Object>} A sessions map's sessions by id */
const heldIn = (sessions) => new Map(Object.entries(sessions || {}));

/**
 * Sessions this tab removed that storage may still hold: removed here, and not yet missing from a sessions map
 * this tab read or committed. Only these are dropped from the stored side by a departing write (see
 * {@link mergeDepartingSessions}).
 */
let unlandedRemovals = new Set();

/**
 * Forget the removals a sessions map shows have landed.
 * @param {*} sessions - A sessions map read from storage, or committed to it
 */
function noteLandedRemovals(sessions) {
    if (!sessions || typeof sessions !== 'object') return;
    for (const id of unlandedRemovals) {
        if (!Object.hasOwn(sessions, id)) unlandedRemovals.delete(id);
    }
    buryMerged(sessions);
}

/**
 * Sessions merged by hand into another whose merge has not landed yet, with when: their tombstones wait for it. A
 * tombstone is written at once and the sessions seconds later, so a page that dies in between would keep the merged
 * session's deletion and not the merge, and its attempts would be nowhere.
 */
const mergedAway = new Map();

/** The tombstones a fold here goes by: the ones put down, and those waiting for their merge to land */
function gravesHere() {
    if (mergedAway.size === 0) return tombstoneRecord.get();
    const graves = { ...tombstoneRecord.get() };
    for (const [id, { session, at }] of mergedAway) bury(id, session, at, {}, graves);
    return graves;
}

/** Put down the waiting tombstones: all, or those a sessions map shows have landed */
function buryMerged(landed = null) {
    let buried = false;
    for (const [id, { session, at }] of mergedAway) {
        if (landed && Object.hasOwn(landed, id)) continue;
        bury(id, session, at);
        mergedAway.delete(id);
        buried = true;
    }
    if (buried) tombstoneRecord.save();
}

/**
 * When a session this tab removes was deleted: later than any removal of it seen stored, so a removal made again after
 * another tab cleared that one is never read as the cleared one (see mergeTombstones), and one time for it and
 * everything merged into it.
 * @param {string} id
 * @param {Object} session - The copy removed
 * @param {number} now - Epoch ms
 * @returns {number}
 */
function removalTime(id, session, now) {
    const marks = readMarks(tombstoneRecord.get());
    const past = [[id, session], ...mergedInto(session)].flatMap(([key, copy]) => [
        seenGraves[key],
        marks.get(key)?.at,
        copy?.keptOver,
        copy?.mergedAt,
    ]);
    return Math.max(now, ...past.map((when) => (when || 0) + 1));
}

/**
 * Tombstone a session this tab removed, and what was merged into it: its own tombstone may be long pruned, and a device
 * without it would bring that part back (see {@link planCopies}).
 * @param {string} id
 * @param {Object} session - The copy removed
 * @param {number} at - From {@link removalTime}
 * @param {Object} [listed] - This tab's sessions: one merged into it that is listed too stays
 * @param {Object} [graves] - Mutated
 */
function bury(id, session, at, listed = {}, graves = tombstoneRecord.get()) {
    const marks = readMarks(graves);
    for (const [key, copy] of [[id, session], ...mergedInto(session)]) {
        if (key !== id && Object.hasOwn(listed, key)) continue;
        putMark(graves, key, withDeletion(marks.get(key), copy, at) ?? null);
    }
}

/** Note on every record a merge kept of a session, and of what was in it, when that was merged away */
function stampMerge(sessions, id, at) {
    const stamp = (part) => {
        part.mergedAt = at;
        for (const inner of partsOf(part)) stamp(inner);
    };
    const walk = (record) => {
        for (const part of partsOf(record)) {
            if (part.id === id) stamp(part);
            else walk(part);
        }
    };
    for (const session of Object.values(sessions)) walk(session);
}

/**
 * Tombstone every id this tab held and no longer holds, and save the tombstones.
 * @param {Object} sessions - This tab's sessions map
 */
function noteRemovals(sessions) {
    const now = serverNow();
    let removed = false;
    const inside = new Set(Object.values(sessions || {}).flatMap((session) => [...mergedInto(session).keys()]));
    for (const [id, session] of knownIds) {
        if (sessions && Object.hasOwn(sessions, id)) continue;
        knownIds.delete(id);
        unlandedRemovals.add(id);
        const at = removalTime(id, session, now);
        if (inside.has(id)) {
            stampMerge(sessions, id, at);
            mergedAway.set(id, { session: structuredClone(session), at });
            continue;
        }
        bury(id, session, at, sessions || {});
        // Deleted with it: nothing left to wait for
        for (const partId of mergedInto(session).keys()) mergedAway.delete(partId);
        removed = true;
    }
    if (removed) tombstoneRecord.save();
}

/** Attempts a stored session missed in gaps; 0 for one saved before the field */
function gapOf(session) {
    const n = session?.gapAttempts;
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Attempts in gaps for the copy kept: its own run's, as the copy that counted most of them says, and those of what was
 * merged into it. A gap one tab recorded is not lost to the other tab's newer copy.
 * @param {Object} kept
 * @param {Object[]} copies
 * @returns {number}
 */
function gapsFor(kept, copies) {
    const merged = (session) => partsOf(session).reduce((sum, part) => sum + gapOf(part), 0);
    return merged(kept) + Math.max(0, ...copies.map((copy) => gapOf(copy) - merged(copy)));
}

/** The login an offline gap ended with */
const loginOf = (gap) => `${gap?.from}|${gap?.to}`;

/**
 * Offline gaps of the copy kept: every copy's, one per login, the kept copy's entry where several have it. Less those
 * of a run merged into a copy that the kept one does not hold: they are that run's.
 * @param {Object} kept
 * @param {Object[]} copies
 * @returns {Array<Object>}
 */
function offlineGapsFor(kept, copies) {
    const listOf = (session) => (Array.isArray(session?.offlineGaps) ? session.offlineGaps : []);
    const inside = mergedInto(kept);
    const byLogin = new Map(listOf(kept).map((gap) => [loginOf(gap), gap]));
    for (const copy of copies) {
        const elsewhere = [...mergedInto(copy)].filter(([partId]) => !inside.has(partId));
        const theirs = new Set(elsewhere.flatMap(([, part]) => listOf(part).map(loginOf)));
        for (const gap of listOf(copy)) {
            const login = loginOf(gap);
            if (!byLogin.has(login) && !theirs.has(login)) byLogin.set(login, gap);
        }
    }
    return [...byLogin.values()];
}

/**
 * The furthest count a reload snapshot has counted as a gap, among the copies' last attempts
 * that are on the winner's queue action. A watermark from another action is never taken.
 * @param {Object|null} winner - The last attempt the merged session keeps
 * @param {...Object|null} copies - Every copy's last attempt
 * @returns {number|null}
 */
function gapWatermarkOf(winner, ...copies) {
    if (!winner || winner.actionId == null) return null;
    let best = null;
    for (const copy of copies) {
        if (!copy || copy.actionId !== winner.actionId || !Number.isFinite(copy.gapThrough)) continue;
        if (best === null || copy.gapThrough > best) best = copy.gapThrough;
    }
    return best;
}

/**
 * Replace a held session's contents with the stored copy, keeping the object:
 * the tracker compares the current session by identity across its awaits.
 * @param {Object} held
 * @param {Object} stored
 */
function adoptInPlace(held, stored) {
    for (const key of Object.keys(held)) {
        if (!Object.hasOwn(stored, key)) delete held[key];
    }
    Object.assign(held, stored);
}

/**
 * Fold the stored sessions into `held` by id, dropping the ones in `graves`.
 * Mutates and returns `held`.
 * @param {Object} stored - The stored sessions map
 * @param {Object} held - A tab's sessions map
 * @param {Object} graves - `{id: removedAt}`
 * @param {Object} [storedGraves] - The ones that hide a stored session, when not the same
 * @returns {Object} `held`
 */
function foldSessions(stored, held, graves, storedGraves = graves, isNewer = storedIsNewer) {
    const marks = [readMarks(storedGraves), readMarks(graves)];
    // Stored order first, then this tab's new ones — the order a plain map fold gives,
    // and the one the panel numbers sessions by
    const maps = [stored === held ? null : stored, held];
    const { kept, revived } = planCopies(maps, marks, isNewer);
    const merged = new Map();
    for (const [id, { session, copies }] of kept) {
        const mine = held[id];
        const isRow = mine === session || stored?.[id] === session;
        // One brought back out of another session is that session's own record of it
        const winner = isRow ? session : structuredClone(session);
        if (!isRow) delete winner.mergedAt;
        const out = mine !== null && typeof mine === 'object' ? mine : winner;
        // Read before this tab's own copy takes on what the other says
        const deleted = revived.has(id) ? marks.map((side) => side.get(id)?.at || 0) : [];
        const keptOver = Math.max(0, ...deleted, ...copies.map((copy) => copy?.keptOver || 0));
        if (copies.length > 1 && typeof out === 'object') {
            const gap = gapsFor(session, copies);
            const offline = offlineGapsFor(session, copies);
            const lasts = copies.map((copy) => copy.lastAttempt);
            if (out !== winner) adoptInPlace(out, winner);
            if (gap > 0) out.gapAttempts = gap;
            if (offline.length > 0) out.offlineGaps = offline;
            // ...nor the watermark that says how far it was counted: reconciliation moves
            // no stamp, so a stale copy could otherwise win and count those attempts again
            const through = gapWatermarkOf(out.lastAttempt, ...lasts);
            if (through !== null && !(out.lastAttempt.gapThrough >= through)) {
                out.lastAttempt = { ...out.lastAttempt, gapThrough: through };
            }
        }
        if (keptOver > 0) out.keptOver = keptOver;
        merged.set(id, out);
    }
    for (const id of Object.keys(held)) delete held[id];
    for (const [id, session] of merged) held[id] = session;
    return held;
}

/**
 * Fold the stored sessions into this tab's, by id (see the module header).
 * Mutates and returns `memory`, which is the tracker's live map.
 * @param {Object} stored - The stored sessions map
 * @param {Object} memory - This tab's sessions map
 * @returns {Object} `memory`
 */
function mergeSessions(stored, memory) {
    const held = memory && typeof memory === 'object' ? memory : {};
    noteRemovals(held);
    // Before the fold: what it read is what storage holds, whatever this fold goes on to write
    noteLandedRemovals(stored);
    foldSessions(stored, held, gravesHere());
    // A merge that did not hold (the session it went into was deleted in another tab) deletes nothing
    for (const id of mergedAway.keys()) if (Object.hasOwn(held, id)) mergedAway.delete(id);
    knownIds = heldIn(held);
    settleGraves(stored, held);
    return held;
}

/**
 * Prune the tombstones past {@link TOMBSTONE_TTL_MS} whose session the stored map,
 * as this fold read it, no longer holds. One it still holds — written back by a
 * stale tab after the removal — stays: this fold drops the session from what it
 * writes, and the next fold, finding it gone, prunes the tombstone. Also marks as
 * undone the deletion of a session the fold kept.
 * @param {Object} stored - The stored sessions map this fold read
 * @param {Object} held - What the fold came to
 */
function settleGraves(stored, held) {
    const now = serverNow();
    const graves = tombstoneRecord.get();
    let changed = false;
    for (const [id, mark] of readMarks(graves)) {
        if (mark.dead && Object.hasOwn(held, id)) {
            // A copy further along than the one deleted, or one whose attempts no other session has any more: it
            // lives, for older builds too
            putMark(graves, id, outlivedBy(mark, held[id]));
            changed = true;
            continue;
        }
        // An undone deletion is kept twice as long, so no device still holding the deletion outlasts it
        if (!(mark.at < now - TOMBSTONE_TTL_MS * (mark.dead ? 1 : 2))) continue;
        if (mark.dead && stored && typeof stored === 'object' && Object.hasOwn(stored, id)) continue;
        if (!(prunedGraves[id] >= mark.at)) prunedGraves[id] = mark.at;
        putMark(graves, id, null);
        changed = true;
    }
    if (changed) tombstoneRecord.save();
}

/**
 * @param {Object} graves - Tombstones
 * @param {Set<string>} ids
 * @returns {Object} The tombstones of those ids alone
 */
function marksOf(graves, ids) {
    return writeMarks(new Map([...readMarks(graves)].filter(([id]) => ids.has(id))));
}

/**
 * The fold for the write the page-close hook lands. It runs without `prepare`, so the tombstones in hand
 * may include one another tab has since cleared for a session the gist brought back: like the departing
 * fold, it drops from the stored side only the sessions this tab removed and storage may still hold. A
 * session put back under a tombstone that still stands is dropped again by the next fold.
 * @param {Object} stored
 * @param {Object} memory
 * @returns {Object} `memory`
 */
function mergeSessionsBeforeTeardown(stored, memory) {
    const held = memory && typeof memory === 'object' ? memory : {};
    noteRemovals(held);
    noteLandedRemovals(stored);
    buryMerged();
    const graves = tombstoneRecord.get();
    foldSessions(stored, held, graves, marksOf(graves, unlandedRemovals));
    knownIds = heldIn(held);
    return held;
}

/** The departing character's tombstones, captured when a switch resets the records */
let departingGraves = {};
/** Those of them for removals made here that storage may still hold, captured with them */
let departingRemovals = {};

/**
 * The fold for the departing character's last write, which a character switch
 * overtook: its held ids have been dropped for the arriving character's by then,
 * so this touches neither record. It still drops the sessions this tab removed
 * just before switching from the stored side, so one is not folded back out of
 * storage. Only those: an older tombstone in the snapshot may be one another
 * tab has since cleared for a session the gist brought back, which this write
 * would otherwise delete. A session put back under an older tombstone that
 * still stands is dropped again by the character's next fold.
 * @param {Object} stored
 * @param {Object} memory
 * @returns {Object}
 */
function mergeDepartingSessions(stored, memory) {
    return foldSessions(stored, memory && typeof memory === 'object' ? memory : {}, departingGraves, departingRemovals);
}

/**
 * The sessions, as held in memory and folded into storage.
 *
 * Every session update used to write all sessions as one immediate blob into
 * the settings store — an enhancement run is a write per attempt, of a document
 * containing every session ever kept. The record delays its save, which
 * coalesces a run into one write, at the cost of storage lagging memory; the
 * record's memory holds the truth in the meantime so a load during the lag
 * cannot read back a stale blob.
 */
const sessionsRecord = createCuratedRecord({
    base: STORAGE_KEY,
    store: STORAGE_STORE,
    empty: () => ({}),
    merge: mergeSessions,
    mergeAfterReset: mergeDepartingSessions,
    mergeBeforeTeardown: mergeSessionsBeforeTeardown,
    onCommitted: noteLandedRemovals,
    keepMerging: true,
    // The fold runs inside the write's own transaction, so a save from the other
    // tab cannot land between this tab's read and its write
    atomic: true,
    // The other tab's removals, read fresh before every fold; a save that cannot
    // read them is skipped rather than folded against a stale set
    prepare: () => tombstoneRecord.load(),
    label: 'EnhancementStorage',
});
/** Whether the record's memory has been handed sessions since the last reset */
let sessionsHeld = false;
let pendingCurrentSessionId;
let hasPendingCurrentSessionId = false;

/**
 * Save all sessions to storage.
 *
 * Queued rather than awaited: the delayed write's promise resolves when it has
 * run, so awaiting it would stall every caller for the delay. A hidden tab or a
 * closing page lands the last one (see `utils/persisted-record.js`). The write
 * is skipped, and memory kept, when the tombstones cannot be read first.
 * Sessions this tab held and the map no longer has are tombstoned here.
 * @param {Object} sessions - Sessions object (keyed by session ID)
 * @returns {Promise<void>}
 */
export async function saveSessions(sessions) {
    sessionsHeld = true;
    noteRemovals(sessions);
    // Held from here on, stored or not: one removed before any fold has run is still this tab's removal
    knownIds = heldIn(sessions);
    sessionsRecord.set(sessions);
    sessionsRecord.save();
}

/**
 * Load all sessions from storage.
 *
 * Hands back what was last saved when a save is in flight; otherwise reads
 * storage, keeping whatever is already in memory when the read cannot be made.
 * @returns {Promise<Object>} Sessions object (keyed by session ID)
 */
export async function loadSessions() {
    if (sessionsHeld) return sessionsRecord.get();
    await sessionsRecord.load();
    return sessionsRecord.get();
}

/**
 * Whether the sessions have been read back from storage since the last reset.
 * False after a load that could not be made — the list in hand is then not
 * the whole story, and nothing should be pruned against it.
 * @returns {boolean}
 */
export function sessionsLoaded() {
    return sessionsRecord.isLoaded();
}

/** @returns {Promise<void>} The pending session and tombstone writes, for tests and shutdown */
export async function flushSessionWrites() {
    await sessionsRecord.flushed();
    await tombstoneRecord.flushed();
}

/**
 * Save current session ID
 * @param {string|null} sessionId - Current session ID (null if no active session)
 * @returns {Promise<void>}
 */
export async function saveCurrentSessionId(sessionId) {
    pendingCurrentSessionId = sessionId;
    hasPendingCurrentSessionId = true;
    writeScoped(CURRENT_SESSION_KEY, sessionId, STORAGE_STORE);
}

/**
 * Load current session ID
 * @returns {Promise<string|null>} Current session ID or null
 */
export async function loadCurrentSessionId() {
    if (hasPendingCurrentSessionId) return pendingCurrentSessionId;
    try {
        return await readScoped(CURRENT_SESSION_KEY, STORAGE_STORE, null, { migrate: 'adopt' });
    } catch (error) {
        console.error('[EnhancementStorage] Failed to load current session ID:', error);
        return null;
    }
}

/**
 * Delete a session
 * @param {Object} sessions - Sessions object
 * @param {string} sessionId - Session ID to delete
 * @returns {Promise<void>}
 */
export async function deleteSession(sessions, sessionId) {
    if (sessions[sessionId]) {
        delete sessions[sessionId];
        await saveSessions(sessions);
    }
}

/**
 * Archive old completed sessions (keep only recent N sessions)
 * @param {Object} sessions - Sessions object
 * @param {number} maxSessions - Maximum sessions to keep (default: 50)
 * @returns {Promise<void>}
 */
export async function archiveOldSessions(sessions, maxSessions = 50) {
    const sessionArray = Object.entries(sessions);

    // Skip if under limit
    if (sessionArray.length <= maxSessions) {
        return;
    }

    // Sort by start time (oldest first)
    sessionArray.sort(([, a], [, b]) => a.startTime - b.startTime);

    // Keep only the newest sessions
    const sessionsToKeep = sessionArray.slice(-maxSessions);
    const newSessions = Object.fromEntries(sessionsToKeep);

    await saveSessions(newSessions);
}

/**
 * Export session data as JSON string
 * @param {Object} session - Session object
 * @returns {string} JSON string
 */
export function exportSession(session) {
    return JSON.stringify(session, null, 2);
}

/**
 * Import session data from JSON string
 * @param {string} jsonStr - JSON string
 * @returns {Object|null} Session object or null if invalid
 */
export function importSession(jsonStr) {
    try {
        const session = JSON.parse(jsonStr);

        // Basic validation
        if (!session.id || !session.itemHrid) {
            return null;
        }

        return session;
    } catch {
        return null;
    }
}

/**
 * Drop the in-memory mirror of the queued writes — for tests, and for anything
 * that needs the next load to come from storage.
 */
export function resetPendingSessionCache() {
    buryMerged();
    // Before the record drops them: a departing write still waiting folds with these
    departingGraves = { ...tombstoneRecord.get() };
    // Before the reset issues the departing tombstone write, whose fold reads it
    departingSeen = { ...seenGraves };
    departingRemovals = marksOf(departingGraves, unlandedRemovals);
    unlandedRemovals = new Set();
    sessionsRecord.reset();
    tombstoneRecord.reset();
    // Pruning is per character; one left unpruned is pruned again by its next fold
    prunedGraves = {};
    // As is what this tab has seen stored: the arriving character's map is another key
    seenGraves = {};
    knownIds = new Map();
    sessionsHeld = false;
    pendingCurrentSessionId = undefined;
    hasPendingCurrentSessionId = false;
}

// The mirror holds one character's sessions. Switching characters without a
// reload would otherwise serve the departing character's list to the arriving
// one — and, worse, write it back under the arriving character's key.
dataManager.on('character_switching', () => resetPendingSessionCache());

/**
 * One key's value on each side of a sync fold, this device's (or the older revision's) first.
 * @param {Object} context - The fold context
 * @param {string} base - The key wanted, unscoped
 * @param {string} from - The base of the key being folded
 * @returns {[*, *]}
 */
function sidesOf(context, base, from) {
    const key = base + context.key.slice(from.length);
    return context.sides.map((side) => side?.[key]);
}

/**
 * The fold context with the two values in hand put in their places: a pull folds again as it writes, by when another
 * tab may have saved a newer copy than the one `sides` was read with.
 * @param {*} local - The merge's first argument
 * @param {*} incoming - Its second
 * @param {Object} context
 * @returns {Object}
 */
function withArguments(local, incoming, context) {
    const [ours, theirs] = context.sides;
    const [mine, other] = theirs?.[context.key] === local ? [incoming, local] : [local, incoming];
    return {
        ...context,
        sides: [
            { ...ours, [context.key]: mine },
            { ...theirs, [context.key]: other },
        ],
    };
}

/**
 * Both sides' tombstones folded, judged against both sides' sessions.
 *
 * An expired tombstone of the other side is not news, and an upload carries none (as `chunked-history.js` ages
 * them): otherwise the gist would hand back for ever what every device has pruned. One that still hides a stored
 * copy is kept whatever its age, or that copy would come back. So is one both sides hold: a device prunes only the
 * character it plays, and an upload of the others' would look like a change for ever.
 * @param {Object} context - The fold context
 * @param {string} from - The base of the key being folded
 * @returns {Map<string, import('../../utils/session-marks.js').Mark>}
 */
function sharedMarks(context, from) {
    const now = serverNow();
    const sessions = sidesOf(context, STORAGE_KEY, from);
    const maps = sidesOf(context, TOMBSTONE_KEY, from);
    const known = maps.map(readMarks);
    if (context.forUpload) {
        const mine = [...known[0]].map(([id, mark]) => {
            const theirs = known[1].get(id);
            return [id, theirs ? withoutOldParts(mark, theirs, now - TOMBSTONE_TTL_MS) : mark];
        });
        maps[0] = writeMarks(new Map(mine));
    }
    const marks = resolveMarks(maps, sessions, (id, mark, side) => {
        if (side === 0 && !context.forUpload) return true;
        if (known[1 - side].has(id)) return true;
        if (mark.dead && sessions.some((map) => map?.[id])) return true;
        // Of an undone one, this device adds none past the first month: a build that knows nothing of them prunes
        // them then, and would take every one put back out again
        return !(mark.at < now - TOMBSTONE_TTL_MS * (mark.dead || side === 0 ? 1 : 2));
    });
    const { kept, revived } = planCopies(sessions, [marks, marks], newerAnywhere);
    for (const id of revived) {
        if (marks.has(id)) marks.set(id, outlivedBy(marks.get(id), kept.get(id).session));
    }
    return marks;
}

const isMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Two devices' sessions: every session either holds, less the deleted ones, each at its furthest copy with what
 * the other copy alone knows (see {@link foldSessions}). Neither argument is changed.
 * @param {Object|null} local
 * @param {Object|null} incoming
 * @param {Object} context - `sides` and `key`, see `utils/sync-merge-registry.js`
 * @returns {Object}
 */
function mergeSyncedSessions(local, incoming, context) {
    const graves = context?.sides ? writeMarks(sharedMarks(withArguments(local, incoming, context), STORAGE_KEY)) : {};
    const [base, held] = [local, incoming].map((value) => (isMap(value) ? structuredClone(value) : {}));
    const folded = foldSessions(base, held, graves, graves, newerAnywhere);
    // One order on every device, by when the session began (its id says): a payload that differs in order alone is
    // uploaded all the same, and each device's own order would be sent back and forth for ever
    return Object.fromEntries(
        Object.keys(folded)
            .sort()
            .map((id) => [id, folded[id]])
    );
}

/**
 * Which session is running, of the two sides' answers: one that is still there and not finished, the later active
 * one of two. A deleted or finished session is never named.
 * @param {string|null} local
 * @param {string|null} incoming
 * @param {Object} context
 * @returns {string|null}
 */
function mergeCurrentSession(local, incoming, context) {
    const maps = context?.sides ? sidesOf(context, STORAGE_KEY, CURRENT_SESSION_KEY).filter(isMap) : [];
    // Never by which side is the local one: two devices would each put their own back
    if (maps.length === 0) return context?.sides ? ([local, incoming].filter(Boolean).sort().pop() ?? null) : incoming;
    const marks = sharedMarks(context, CURRENT_SESSION_KEY);
    const furthest = (id) => {
        const copies = maps.map((map) => map[id]).filter((copy) => copy && !hides(marks.get(id), copy));
        return copies.reduce((best, copy) => (best && !newerAnywhere(copy, best) ? best : copy), null);
    };
    let best = null;
    for (const id of [incoming, local].sort().reverse()) {
        const session = id ? furthest(id) : null;
        if (!session || session.state === 'completed') continue;
        if (!best || activityOf(session) > activityOf(best.session)) best = { id, session };
    }
    return best?.id ?? null;
}

const COMPANIONS = [STORAGE_KEY, TOMBSTONE_KEY];
for (const [base, merge, label] of [
    [STORAGE_KEY, mergeSyncedSessions, 'Enhancement sessions'],
    [
        TOMBSTONE_KEY,
        (local, incoming, context) =>
            writeMarks(
                context?.sides
                    ? sharedMarks(withArguments(local, incoming, context), TOMBSTONE_KEY)
                    : mergeMarks(readMarks(local), readMarks(incoming))
            ),
        'Deleted enhancement sessions',
    ],
    [CURRENT_SESSION_KEY, mergeCurrentSession, 'Running enhancement session'],
]) {
    registerSyncMerge({
        store: STORAGE_STORE,
        base,
        label,
        merge,
        wantsContext: true,
        pull: merge,
        companions: (key) => COMPANIONS.map((companion) => companion + key.slice(base.length)),
    });
}
