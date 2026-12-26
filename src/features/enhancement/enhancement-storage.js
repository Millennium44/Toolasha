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
 *   counting sessions merged into it by hand), and on a tie the one with the later
 *   activity stamp, then the finished one; otherwise this tab's copy stands. Attempts
 *   first: a session only ever gains them, while a stale copy closed by a reload,
 *   or by a device whose clock runs fast, can carry the later stamp;
 * - a session merged by hand into another is in that one, wherever another copy of either
 *   is, and nowhere else: each run once, at its furthest (see {@link planCopies});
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
    mergedAway,
    unrecordedRuns,
} from '../../utils/session-marks.js';
import { stableStringify } from '../../utils/stable-stringify.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { estimatedRun, getActiveSpans, setMergedRuns, takeOutRun } from './enhancement-session.js';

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

/** How often a session's own run was reopened: a stretch per resume or extension, the merged runs' own left out */
function reopenedOf(session) {
    const past = Array.isArray(session?.pastActiveSpans) ? session.pastActiveSpans.length : 0;
    return partsOf(session).reduce((left, part) => left - getActiveSpans(part).length, past);
}

/** What tells copies of one run apart, whatever was merged into them */
const OWN_RUN = ['own', 'recorded', 'reopened', 'active', 'finished'];

/** What {@link storedIsNewer} goes by, of one copy */
function standingOf(copy) {
    const merged = [...mergedInto(copy).keys()];
    return {
        own: ownAttemptsOf(copy),
        recorded: copy?.estimated !== true,
        reopened: reopenedOf(copy),
        active: activityOf(copy),
        finished: copy?.state === 'completed',
        merged: merged.length,
        total: attemptsOf(copy),
        names: merged.sort().join(),
    };
}

/**
 * Whether one copy of a session's own run should replace the other: the one that got further, then one recorded over
 * one made up from the session it was merged into (see {@link withRecords}), then the one reopened since, then the
 * later active one, then the finished one: a run closed at its last attempt carries that attempt's time, and an open
 * copy of it says less. What was merged into either decides last; {@link planCopies} settles that apart. Never both
 * ways round, unless nothing here tells them apart.
 * @param {Object} stored
 * @param {Object} held
 * @param {string[]} [fields] - {@link OWN_RUN} to leave what was merged into them aside
 * @param {typeof standingOf} [standing]
 * @returns {boolean}
 */
function storedIsNewer(stored, held, fields = undefined, standing = standingOf) {
    const [theirs, mine] = [standing(stored), standing(held)];
    for (const by of fields || Object.keys(mine)) if (theirs[by] !== mine[by]) return theirs[by] > mine[by];
    return false;
}

/** What a session says of itself, less what a fold joins from every copy anyway */
function ownContent(session) {
    const { gapAttempts, offlineGaps, keptOver, lastAttempt, mergedAt: _mergedAt, ...rest } = session;
    const { gapThrough, ...last } = lastAttempt || {};
    return stableStringify([rest, last]) + stableStringify([gapAttempts, offlineGaps, keptOver, gapThrough]);
}

/** Whether two values are the same down to the order of their fields: far cheaper than writing them out */
function identical(a, b) {
    if (a === b) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return Object.is(a, b);
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const [mine, theirs] = [Object.keys(a), Object.keys(b)];
    if (mine.length !== theirs.length) return false;
    for (let at = 0; at < mine.length; at += 1) {
        if (mine[at] !== theirs[at] || !identical(a[mine[at]], b[mine[at]])) return false;
    }
    return true;
}

/** `make` once for each object, for as long as the function handed back is about */
function once(make) {
    const made = new WeakMap();
    return (object) => {
        if (!isRecord(object)) return make(object);
        if (!made.has(object)) made.set(object, make(object));
        return made.get(object);
    };
}

const isRecord = (session) => session !== null && typeof session === 'object';

/** What {@link withRecords} made up nothing but estimates for -> the session itself, which is stored as it is */
const unsplit = new WeakMap();

/** Every run of a session with the attempts it made: its own, and those merged into it */
function attemptsByRun(session) {
    const runs = new Map([[session.id, ownAttemptsOf(session)]]);
    for (const part of partsOf(session)) for (const [id, n] of attemptsByRun(part)) runs.set(id, n);
    for (const [id, { attempts }] of unrecordedRuns(session)) runs.set(id, attempts);
    return runs;
}

/** Whether a session's counters hold at least those of a run */
function covers(session, run) {
    const count = (record, level) => {
        const { success = 0, fail = 0 } = record.attemptsPerLevel?.[level] || {};
        return [success, fail];
    };
    return (
        attemptsOf(session) >= attemptsOf(run) &&
        (session.totalCost || 0) + 1e-3 >= (run.totalCost || 0) &&
        Object.keys(run.attemptsPerLevel || {}).every((level) => {
            const [had, has] = [session, run].map((record) => count(record, level));
            return had[0] >= has[0] && had[1] >= has[1];
        })
    );
}

/**
 * A copy with a record of every run merged into it, for a merge made by a build that kept none (up to 3.105.0). Its
 * totals hold them already, as they were when merged. A copy of such a run elsewhere is that record only if the session
 * shows it had made as many attempts: one that went on since would take attempts out of the session that it never held.
 * Where there is none, the record is an estimate (`estimatedRun` in enhancement-session.js) of the run as merged.
 * @param {Object} session
 * @param {(id: string) => Object[]} [copiesOf] - The copies of a run anywhere
 * @param {(a: Object, b: Object) => boolean} [isNewer]
 * @returns {Object} `session` itself when nothing is missing
 */
function withRecords(session, copiesOf = () => [], isNewer = storedIsNewer) {
    const parts = partsOf(session);
    const recordedParts = parts.map((part) => withRecords(part, copiesOf, isNewer));
    const kept = recordedParts.every((part, at) => part === parts[at] || unsplit.has(part));
    const missing = unrecordedRuns(session);
    if (missing.size === 0) {
        if (recordedParts.every((part, at) => part === parts[at])) return session;
        const whole = { ...session, mergedParts: recordedParts };
        if (kept) unsplit.set(whole, session);
        return whole;
    }
    // What the session is without the runs that are recorded: the rest come out of this, one by one
    const left = structuredClone(session);
    const takeOut = (run) => {
        left.mergedParts = [...partsOf(left), run];
        takeOutRun(left, run);
    };
    for (const part of partsOf(left)) takeOutRun(left, part);

    const asMerged = (copy) => {
        const runs = attemptsByRun(copy);
        if (![...runs].every(([id, n]) => missing.get(id)?.attempts === n)) {
            // The attempts are an estimate: its stretches of time tell the copy as well
            const { exact, spans } = missing.get(copy.id);
            if (exact || spans.length === 0 || runs.size > 1) return false;
            const own = getActiveSpans(copy);
            const alike = (a, b) =>
                a.start === b.start && a.end === b.end && Math.abs((a.cost || 0) - (b.cost || 0)) < 1;
            if (own.length !== spans.length || !own.every((span, at) => alike(span, spans[at]))) return false;
        }
        return covers(left, copy);
    };
    const found = [];
    const placed = new Set();
    const candidates = [...missing.keys()]
        .flatMap((id) => copiesOf(id).filter((copy) => copy.estimated !== true && asMerged(copy)))
        .sort((a, b) => mergedInto(b).size - mergedInto(a).size || (isNewer(a, b) ? -1 : isNewer(b, a) ? 1 : 0));
    for (const copy of candidates) {
        const ids = [copy.id, ...mergedInto(copy).keys()];
        if (ids.some((id) => placed.has(id)) || !covers(left, copy)) continue;
        for (const id of ids) placed.add(id);
        const { mergedAt: _merged, ...plain } = copy;
        const run = withRecords(plain, copiesOf, isNewer);
        found.push(run);
        takeOut(run);
    }
    const recorded = found.length > 0;
    for (const [id, run] of missing) {
        if (placed.has(id)) continue;
        const made = estimatedRun(left, id, run);
        found.push(made);
        takeOut(made);
    }
    const whole = { ...session, mergedParts: [...recordedParts, ...found] };
    if (!recorded && kept) unsplit.set(whole, session);
    return whole;
}

/**
 * @typedef {Object} Reading
 * @property {Map<string, Array<{side: number, session: Object}>>} rows - The listed copies of each session
 * @property {Map<string, *>} odd - What is listed and is no session
 * @property {(session: Object) => Object} filled - {@link withRecords} of a listed copy
 * @property {(id: string) => boolean} alone - Whether no other listed session has anything to do with this one, and
 *   its copies say the same or have nothing merged into them
 * @property {typeof standingOf} standing
 * @property {(a: Object, b: Object) => boolean} isNewer - {@link storedIsNewer}, or between devices a rule that tells
 *   any two copies apart
 * @property {(a: Object, b: Object) => boolean} same - Whether two records of a run merged in are alike
 */

/**
 * Two sides' sessions, with what a fold asks of each copy worked out once, when first asked. It goes by the sessions
 * as they are: it is for one fold, and nothing may change them while it is about.
 *
 * Between devices a tie is settled by what the copies say, so every device keeps the same one. With each keeping its
 * own, or the one that happens to come second, they would replace each other's upload for ever.
 * @param {[Object, Object]} maps - Not changed
 * @param {boolean} [betweenDevices]
 * @returns {Reading}
 */
function readSides(maps, betweenDevices = false) {
    const rows = new Map();
    const odd = new Map();
    maps.forEach((map, side) => {
        for (const [id, session] of Object.entries(isRecord(map) ? map : {})) {
            if (session == null) continue;
            if (!isRecord(session)) odd.set(id, session);
            else if (rows.has(id)) rows.get(id).push({ side, session });
            else rows.set(id, [{ side, session }]);
        }
    });

    const standing = once(standingOf);
    const content = once(ownContent);
    const isNewer = (a, b) => {
        if (identical(a, b)) return false;
        if (storedIsNewer(a, b, undefined, standing)) return true;
        if (!betweenDevices || storedIsNewer(b, a, undefined, standing)) return false;
        const [one, two] = [content(a), content(b)];
        // Alike but for the order of its fields, which a payload shows
        return one === two ? JSON.stringify(a) > JSON.stringify(b) : one > two;
    };

    // When a run was merged is no part of an estimate: a side that has dropped the deletion does not know
    const plain = (run) => (run.estimated ? { ...run, mergedAt: undefined } : (unsplit.get(run) ?? run));
    const text = once((run) => stableStringify(plain(run)));
    const same = (a, b) =>
        a.id === b.id && (identical(unsplit.get(a) ?? a, unsplit.get(b) ?? b) || text(a) === text(b));

    /** Every copy of each run anywhere, for one merged in without a record */
    let known = null;
    const copiesAnywhere = (run) => {
        if (!known) {
            known = new Map();
            const note = (id, copy) => {
                if (!copy) return;
                if (known.has(id)) known.get(id).push(copy);
                else known.set(id, [copy]);
            };
            for (const [id, held] of rows) {
                for (const { session } of held) {
                    note(id, session);
                    for (const [partId, part] of mergedInto(session)) note(partId, part);
                }
            }
        }
        return known.get(run) || [];
    };

    /** run -> the one listed session it is in or is, or null for several */
    let places = null;
    const placed = () => {
        places = new Map();
        const claim = (run, id) => places.set(run, places.has(run) && places.get(run) !== id ? null : id);
        for (const [id, held] of rows) {
            claim(id, id);
            for (const { session } of held) for (const run of namedIn(session)) claim(run, id);
        }
        return places;
    };
    const alone = (id) => {
        const claims = places || placed();
        const [one, two] = rows.get(id).map(({ session }) => session);
        const named = namedIn(one);
        if (claims.get(id) === null || named.some((run) => claims.get(run) === null)) return false;
        if (named.length === 0 && (!two || namedIn(two).length === 0)) return true;
        return !named.includes(id) && one.id === id && (!two || identical(one, two)) && isTree(one);
    };
    return {
        rows,
        odd,
        filled: once((session) => withRecords(session, copiesAnywhere, isNewer)),
        alone: onceEach(alone),
        standing,
        isNewer,
        same,
    };
}

/** `make` once for each text */
function onceEach(make) {
    const made = new Map();
    return (key) => {
        if (!made.has(key)) made.set(key, make(key));
        return made.get(key);
    };
}

/** Every id a session has anything of: the runs it names and those it keeps a record of */
function namedIn(session) {
    if (!session.mergedParts && !session.mergedFrom) return [];
    return [...mergedInto(session).keys()];
}

/** Whether every run is in the session in one place only, each with its own missed attempts in the session's */
function isTree(session) {
    const seen = new Set([session.id]);
    const isNew = (id) => !seen.has(id) && Boolean(seen.add(id));
    const walk = (record) => {
        const parts = partsOf(record);
        return (
            parts.every((part) => isNew(part.id)) &&
            [...unrecordedRuns(record).keys()].every(isNew) &&
            gapOf(record) >= parts.reduce((sum, part) => sum + gapOf(part), 0) &&
            parts.every(walk)
        );
    };
    return walk(session);
}

/** Whether every record a session keeps says when it was merged, or no deletion could say it instead */
function mergesAreDated(session, marks) {
    return partsOf(session).every(
        (part) =>
            (part.mergedAt || part.estimated || marks.every((side) => !side.has(part.id))) &&
            mergesAreDated(part, marks)
    );
}

/**
 * Which sessions a fold keeps, each as it is to be stored.
 *
 * A session merged by hand into another lives on inside it as a run of its own (`mergedParts`). Every copy of a run
 * counts, listed or inside another session, and the fold keeps one of each: at its furthest copy, in one place.
 * - A merge stands: a run any copy says was merged into a session that is there is in that session, also when the copy
 *   of that session that got further had not heard of it. Of two merges of one run the later holds.
 * - A run whose session was deleted by a device that did not know it was in there is a session of its own again.
 * - One deleted after it was merged is not put into a copy that lacks it.
 *
 * Most sessions are touched by none of that: one no other has anything to do with, alike on both sides or with nothing
 * merged into it, is settled first, without looking into what is in it.
 * @param {Reading} reading
 * @param {Array<Map<string, import('../../utils/session-marks.js').Mark>>} marks - The deletions each side's sessions are judged by
 * @returns {{kept: Map<string, Object>, revived: Set<string>}} In the order of the first map, then the second, then the
 *   ones neither lists. A session nothing had to be added to is the listed object itself; `revived` are those no side
 *   shows
 */
function planCopies({ rows, odd, filled, alone, standing, isNewer, same }, marks) {
    const shown = new Set(
        [...rows]
            .filter(([id, held]) => held.some(({ side, session }) => !hides(marks[side].get(id), session)))
            .map(([id]) => id)
    );
    /** Sessions settled on their own: what to keep, or null for one deleted */
    const settled = new Map();
    for (const [id, held] of rows) {
        if (!alone(id)) continue;
        const copies = held.map(({ session }) => session);
        const merged = namedIn(copies[0]).length > 0;
        if (merged && !(shown.has(id) && mergesAreDated(copies[0], marks))) continue;
        const best = merged ? copies[copies.length - 1] : copies.reduce((a, b) => (isNewer(a, b) ? a : b));
        settled.set(id, shown.has(id) ? (merged ? best : withJoined(best, copies)) : null);
    }

    /** id -> every copy of the run: those inside other sessions first, then the listed ones, the second map's last */
    const runs = new Map();
    /** id of a session -> the merges into it that any copy tells of */
    const merges = new Map();
    /** id of a merged run -> when it was, as any copy tells: its deletions at those times are the merges' own */
    const mergeTimes = new Map();
    const collect = (id, copy, side, listed) => {
        if (!runs.has(id)) runs.set(id, { inside: [], listed: [] });
        runs.get(id)[listed ? 'listed' : 'inside'].push(copy);
        for (const part of partsOf(copy)) {
            const at = part.mergedAt || marks[side].get(part.id)?.at || 0;
            if (!merges.has(id)) merges.set(id, []);
            if (!mergeTimes.has(part.id)) mergeTimes.set(part.id, new Set());
            if (part.mergedAt) mergeTimes.get(part.id).add(part.mergedAt);
            merges.get(id).push({ child: part.id, into: id, at, part, holder: copy, side });
            collect(part.id, part, side, false);
        }
    };
    for (const [id, held] of rows) {
        if (!settled.has(id)) for (const { side, session } of held) collect(id, filled(session), side, true);
    }
    const copiesOf = (id) => [...runs.get(id).inside, ...runs.get(id).listed];
    const bests = new Map([...runs.keys()].map((id) => [id, copiesOf(id).reduce((a, b) => (isNewer(a, b) ? a : b))]));

    /**
     * Whether a run merged into a copy was deleted with it, or later. A part says when it was merged; one that does not
     * is told by its stamp, which `bury` puts alike on a session and on everything merged into it.
     */
    const deletedToo = ({ child, into, part, holder, side }) => {
        const cuts = marks.map((map) => map.get(child)).filter(Boolean);
        // A merge of the run, or of the session with it in, deletes neither
        const merges = (at) => [child, into].some((id) => mergeTimes.get(id)?.has(at));
        // One that came back out of a further merge has parts from before it, whose deletions that merge moved up
        const since = Math.max(part.mergedAt || 0, holder.keptOver || 0);
        if (part.mergedAt) {
            return cuts.some((mark) => deletionsOf(mark, part).some((at) => at > since && !merges(at)));
        }
        const at = deletionsOf(marks[side].get(into), holder).filter((when) => !merges(when));
        // An older build deletes a session with all in it and marks that session alone. A run no one has a copy of was
        // in no list of its own
        if (part.estimated && at.includes(marks[side].get(into)?.cuts.get(Infinity))) return true;
        return cuts.some((mark) => [...mark.cuts.values()].some((when) => at.includes(when)));
    };
    const stands = (merge) =>
        partsOf(bests.get(merge.into)).some((part) => part.id === merge.child) || !deletedToo(merge);

    // What is there: the sessions a side shows, and what was merged into them...
    const live = new Set();
    const bring = (first) => {
        const waiting = [first];
        while (waiting.length > 0) {
            const id = waiting.pop();
            if (live.has(id)) continue;
            live.add(id);
            for (const merge of merges.get(id) || []) if (stands(merge)) waiting.push(merge.child);
        }
    };
    for (const id of shown) if (!settled.has(id)) bring(id);
    // ...then what was in a deleted one and was not deleted itself
    const gone = new Set();
    const release = (id) => {
        if (live.has(id) || gone.has(id)) return;
        gone.add(id);
        for (const merge of merges.get(id) || []) {
            if (live.has(merge.child)) continue;
            if (deletedToo(merge)) release(merge.child);
            else bring(merge.child);
        }
    };
    for (const id of [...rows.keys(), ...runs.keys()]) if (!settled.has(id)) release(id);

    // One place for each: the latest merge that leads into no circle
    const into = new Map();
    const inside = new Map();
    const order = (a, b) => b.at - a.at || (a.into + a.child < b.into + b.child ? 1 : -1);
    const upheld = [...merges.values()]
        .flat()
        .filter((merge) => live.has(merge.into) && live.has(merge.child) && stands(merge));
    for (const merge of upheld.sort(order)) {
        if (into.has(merge.child)) continue;
        let above = merge.into;
        while (above !== undefined && above !== merge.child) above = into.get(above)?.into;
        if (above === merge.child) continue;
        into.set(merge.child, merge);
        inside.set(merge.into, [...(inside.get(merge.into) || []), merge.child]);
    }

    const compose = (id) => {
        const copies = copiesOf(id);
        const best = bests.get(id);

        const wanted = (inside.get(id) || []).map((child) => {
            const { mergedAt: _before, ...part } = compose(child);
            // A later merge that did not hold left its deletion behind, which this one must not be older than
            const at = Math.max(into.get(child).at, ...mergeTimes.get(child));
            return at > 0 ? { ...part, mergedAt: at } : part;
        });
        const holdsThem = (copy) => {
            const parts = partsOf(copy);
            return parts.length === wanted.length && parts.every((part) => wanted.some((run) => same(part, run)));
        };
        // Of copies as far as the best, one that is that session already: building it anew from another would
        // come out in another order, and two devices would each send the other theirs
        const ready = copies.filter((copy) => !storedIsNewer(best, copy, OWN_RUN, standing) && holdsThem(copy));
        if (ready.length > 0) {
            const pick = ready.reduce((a, b) => (isNewer(a, b) ? a : b));
            const joined = withJoined(pick, copies);
            const whole = unsplit.get(pick);
            if (!whole) return joined;
            if (joined === pick) return whole;
            const { mergedParts: _made, ...rest } = joined;
            return whole.mergedParts ? { ...rest, mergedParts: whole.mergedParts } : rest;
        }
        const session = structuredClone(withJoined(best, copies));
        setMergedRuns(session, structuredClone(wanted), same);
        return session;
    };
    const kept = new Map();
    for (const id of [...rows.keys(), ...runs.keys()]) {
        if (kept.has(id) || settled.get(id) === null) continue;
        if (!settled.has(id) && (!live.has(id) || into.has(id))) continue;
        let session = settled.get(id) ?? compose(id);
        if (session.mergedAt !== undefined) {
            const { mergedAt: _before, ...own } = session;
            session = own;
        }
        kept.set(id, session);
    }
    for (const [id, value] of odd) if (!kept.has(id) && marks.every((side) => !side.get(id)?.dead)) kept.set(id, value);
    return { kept, revived: new Set([...kept.keys()].filter((id) => !shown.has(id) && !odd.has(id))) };
}

/**
 * The furthest copy of a run with what the others alone know: a gap one of them counted, offline gaps, how far a
 * reload counted, and what it was kept over.
 * @param {Object} best
 * @param {Object[]} copies - `best` among them
 * @returns {Object} `best` itself when they add nothing
 */
function withJoined(best, copies) {
    if (copies.length < 2) return best;
    const joined = {};
    const gap = gapsFor(best, copies);
    if (gap > 0 && gap !== best.gapAttempts) joined.gapAttempts = gap;
    const offline = offlineGapsFor(best, copies);
    if (offline.length > (best.offlineGaps?.length || 0)) joined.offlineGaps = offline;
    // The watermark that says how far gaps were counted: reconciliation moves no stamp, so a stale copy could
    // otherwise win and count those attempts again
    const through = gapWatermarkOf(best.lastAttempt, ...copies.map((copy) => copy.lastAttempt));
    if (through !== null && !(best.lastAttempt.gapThrough >= through)) {
        joined.lastAttempt = { ...best.lastAttempt, gapThrough: through };
    }
    const keptOver = Math.max(0, ...copies.map((copy) => copy.keptOver || 0));
    if (keptOver > (best.keptOver || 0)) joined.keptOver = keptOver;
    return Object.keys(joined).length > 0 ? { ...best, ...joined } : best;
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
const waitingGraves = new Map();

/** The tombstones a fold here goes by: the ones put down, and those waiting for their merge to land */
function gravesHere() {
    if (waitingGraves.size === 0) return tombstoneRecord.get();
    const graves = { ...tombstoneRecord.get() };
    for (const [id, { session, at }] of waitingGraves) bury(id, session, at, {}, graves);
    return graves;
}

/** Put down the waiting tombstones: all, or those a sessions map shows have landed */
function buryMerged(landed = null) {
    let buried = false;
    for (const [id, { session, at }] of waitingGraves) {
        if (landed && Object.hasOwn(landed, id)) continue;
        bury(id, session, at);
        waitingGraves.delete(id);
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
    for (const [key, copy] of [[id, session], ...mergedInto(withRecords(session))]) {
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
            waitingGraves.set(id, { session: structuredClone(session), at });
            continue;
        }
        bury(id, session, at, sessions || {});
        // Deleted with it: nothing left to wait for
        for (const partId of mergedInto(session).keys()) waitingGraves.delete(partId);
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
 * What {@link planCopies} keeps, with what a session brought back was kept over.
 * @returns {Map<string, Object>} Sessions by id; none of the ones handed in is changed
 */
function foldedSessions({ kept: planned, revived }, marks) {
    const kept = new Map(planned);
    for (const id of revived) {
        const session = kept.get(id);
        const keptOver = Math.max(0, ...marks.map((side) => side.get(id)?.at || 0));
        if (keptOver > (session.keptOver || 0)) kept.set(id, { ...session, keptOver });
    }
    return kept;
}

/**
 * Fold the stored sessions into `held` by id, dropping the ones in `graves`.
 * Mutates and returns `held`, whose sessions stay the objects they are.
 * @param {Object} stored - The stored sessions map
 * @param {Object} held - A tab's sessions map
 * @param {Object} graves - `{id: removedAt}`
 * @param {Object} [storedGraves] - The ones that hide a stored session, when not the same
 * @returns {Object} `held`
 */
function foldSessions(stored, held, graves, storedGraves = graves) {
    // Stored order first, then this tab's new ones — the order a plain map fold gives,
    // and the one the panel numbers sessions by
    const maps = [stored === held ? null : stored, held];
    const marks = [readMarks(storedGraves), readMarks(graves)];
    const kept = foldedSessions(planCopies(readSides(maps), marks), marks);
    const mine = { ...held };
    for (const id of Object.keys(held)) delete held[id];
    for (const [id, session] of kept) {
        held[id] = session;
        if (session === mine[id] || !isRecord(session) || !isRecord(mine[id])) continue;
        adoptInPlace(mine[id], session);
        held[id] = mine[id];
    }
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
    for (const id of waitingGraves.keys()) if (Object.hasOwn(held, id)) waitingGraves.delete(id);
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
    if (markMergedAway(graves, Object.values(isMap(stored) ? stored : {}), held, now)) changed = true;
    if (changed) tombstoneRecord.save();
}

/**
 * Put down the tombstones of the runs merged into these sessions that are missing: a page that closed as the merge was
 * written left them out, and a merge between devices has no other. An older build lists such a run beside the session
 * holding it otherwise. None past {@link TOMBSTONE_TTL_MS}, which every device has pruned.
 * @param {Object} graves - Tombstones, mutated
 * @param {Object[]} sessions - As stored: a tombstone never goes ahead of the merge it is for
 * @param {Object} listed - The sessions that stay sessions of their own
 * @param {number} now - Epoch ms
 * @returns {boolean} Whether any was missing
 */
function markMergedAway(graves, sessions, listed, now) {
    const marks = readMarks(graves);
    let changed = false;
    for (const [id, part] of sessions.flatMap((session) => [...mergedInto(session)])) {
        if (!(part?.mergedAt >= now - TOMBSTONE_TTL_MS) || Object.hasOwn(listed, id)) continue;
        const mark = mergedAway(marks.get(id), part);
        const had = marks.get(id);
        if (!mark || (had && identical([...mark.cuts, mark.dead], [...had.cuts, had.dead]))) continue;
        marks.set(id, mark);
        putMark(graves, id, mark);
        changed = true;
    }
    return changed;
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
    // Their merges are not stored yet, and the tombstones would be first; the next fold that reads them puts them down
    waitingGraves.clear();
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
    // The very values the sides hold: the folds of one exchange can share what they work out from them
    if (ours && theirs && ours[context.key] === mine && theirs[context.key] === other) return context;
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
 * @returns {{marks: Map<string, import('../../utils/session-marks.js').Mark>,
 *   planOf: (maps: Array<*>) => ReturnType<typeof planCopies>}} Not to be changed, as the folds of the other two keys
 *   go by them too; `planOf` plans the two sessions maps by the marks
 */
function sharedMarks(context, from) {
    const sessions = sidesOf(context, STORAGE_KEY, from);
    const maps = sidesOf(context, TOMBSTONE_KEY, from);
    const forUpload = Boolean(context.forUpload);
    const inputs = [...sessions, ...maps, forUpload];
    const shared = exchanges.get(context.sides);
    if (shared && inputs.every((value, at) => value === shared.inputs[at])) return shared;
    const made = { inputs, ...foldMarks(sessions, maps, forUpload) };
    exchanges.set(context.sides, made);
    return made;
}

/**
 * The last {@link sharedMarks} of each exchange, by the `sides` the sync hands to the folds of all three keys: gone
 * with them, and used only for the very values it was made from.
 */
const exchanges = new WeakMap();

/** The body of {@link sharedMarks} */
function foldMarks(sessions, maps, forUpload) {
    const now = serverNow();
    const known = maps.map(readMarks);
    if (forUpload) {
        const mine = [...known[0]].map(([id, mark]) => {
            const theirs = known[1].get(id);
            return [id, theirs ? withoutOldParts(mark, theirs, now - TOMBSTONE_TTL_MS) : mark];
        });
        maps[0] = writeMarks(new Map(mine));
    }
    const marks = resolveMarks(maps, sessions, (id, mark, side) => {
        if (side === 0 && !forUpload) return true;
        if (known[1 - side].has(id)) return true;
        if (mark.dead && sessions.some((map) => map?.[id])) return true;
        // Of an undone one, this device adds none past the first month: a build that knows nothing of them prunes
        // them then, and would take every one put back out again
        return !(mark.at < now - TOMBSTONE_TTL_MS * (mark.dead || side === 0 ? 1 : 2));
    });
    const reading = readSides(sessions, true);
    let plan = planCopies(reading, [marks, marks]);
    const { kept, revived } = plan;
    const outlived = [...revived].filter((id) => marks.has(id));
    for (const id of outlived) marks.set(id, outlivedBy(marks.get(id), kept.get(id)));
    const graves = writeMarks(marks);
    const changed = markMergedAway(graves, [...kept.values()], Object.fromEntries(kept), now);
    const settled = changed ? readMarks(graves) : marks;
    // Planned by the marks as they were until just now
    if (changed || outlived.length > 0) plan = null;
    const planOf = (wanted) => {
        // Turned round where only this device moved, or without a side that holds no map
        if (!wanted.every((map, side) => map === sessions[side]) || wanted.length !== 2)
            return planCopies(readSides(wanted, true), [settled, settled]);
        plan ??= planCopies(reading, [settled, settled]);
        return plan;
    };
    return { marks: settled, planOf };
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
    const maps = [local, incoming].map((value) => (isMap(value) ? value : {}));
    const none = { marks: new Map(), planOf: (both) => planCopies(readSides(both, true), [new Map(), new Map()]) };
    const { marks, planOf } = context?.sides ? sharedMarks(withArguments(local, incoming, context), STORAGE_KEY) : none;
    const folded = Object.fromEntries(structuredClone(foldedSessions(planOf(maps), [marks, marks])));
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
    const { kept } = sharedMarks(context, CURRENT_SESSION_KEY).planOf(maps);
    let best = null;
    for (const id of [incoming, local].sort().reverse()) {
        const session = id ? kept.get(id) : null;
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
                    ? sharedMarks(withArguments(local, incoming, context), TOMBSTONE_KEY).marks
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
