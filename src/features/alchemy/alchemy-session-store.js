/**
 * Where the three alchemy trackers put their sessions.
 *
 * Transmute, decompose and coinify each recorded the same way and each had the
 * same problem: a completed action wrote *every session ever kept*, immediately,
 * through `storage.setJSON(key, sessions, store, true)`. An alchemy action takes
 * a couple of seconds, the array is never pruned, and the write was not even
 * debounced — so the cost of recording one attempt was the whole history, several
 * hundred times an hour, growing for as long as the account existed.
 *
 * The persistence was identical in all three files, so it is one file now, and
 * the sessions are stored one record per day. A day's record holds the runs
 * started that day — usually one or two — which is what a completed action now
 * writes.
 *
 * The write stays immediate, because that is what it was: a session is the
 * record of a run that may be interrupted by a closed tab, and per-day records
 * make an immediate write cheap enough that there is no reason to defer it.
 */

import { createChunkedHistory, timeChunkId } from '../../utils/chunked-history.js';
import { stableStringify } from '../../utils/stable-stringify.js';
import { onSyncPullApplied } from '../../utils/sync-merge-registry.js';
import { pickCosts } from './alchemy-cost-record.js';
import { hasMistakenRepair, withoutMistakenRepair } from './transmute-session-repair.js';

const STORAGE_STORE = 'alchemyHistory';

/**
 * Before login there is no character to scope to, and the pre-scoping trackers
 * wrote to the bare key. That value is adopted by this id so nothing recorded
 * under it is lost.
 */
export const NO_CHARACTER = 'default';

/**
 * A per-day session store for one alchemy tracker.
 *
 * @param {string} baseKey - The legacy single-array key, e.g. `transmuteSessions`
 * @param {string} label - Module name for log lines
 * @returns {Object} The store, as `createChunkedHistory` returns it
 */
export function createAlchemySessionStore(baseKey, label) {
    const store = createChunkedHistory({
        storeName: STORAGE_STORE,
        // `transmuteSessionsRec_` rather than `transmuteSessions_`, so a record
        // key can never be mistaken for the legacy key of a character whose id
        // happens to start with `Rec`
        prefix: `${baseKey}Rec`,
        legacyKey: (charId) => (charId === NO_CHARACTER ? baseKey : `${baseKey}_${charId}`),
        groupOf: (session) => timeChunkId(session?.startTime, 'day'),
        // Oldest first, which is the order the trackers appended in
        compare: (a, b) => (a?.startTime || 0) - (b?.startTime || 0),
        immediate: true,
        // A session is rewritten as its run goes on, so two copies of it are
        // two versions of one session, not two runs. Sessions are named when
        // they open; one with no name keeps the deep-equality identity
        identityOf: (session) => session?.id ?? JSON.stringify(session),
        mergeCopies: mergeSessionCopies,
        // A clear also deletes any copy no further along than the one cleared: an older snapshot of a live
        // session that a peer pushed before the clear. Attempts are how the store tells copies apart
        revisionOf: (session) => finite(session?.totalAttempts),
        // ...except a hand-corrected import made after the clear, which is not an older snapshot of what was cleared
        editedAtOf: (session) => finite(session?.editedAt),
        // Every holder re-reads before it writes: the trackers upsert into `loadStoredSessions()`, the viewers
        // reload before a delete or an import, and the resume check reads the stored copy. The open session
        // is upserted by id, so a pull lands under a running page
        liveSafe: true,
        label,
    });
    return withChangeSignal(store, `${baseKey}Rec_`);
}

/**
 * Give a store `onChanged`, which a history on screen follows: told after every save and clear, and after a sync
 * pull that wrote one of its records. It only tells; `onRefreshed` is not used, since having a listener there
 * changes what the store keeps as adopted.
 *
 * @param {Object} store - A chunked history
 * @param {string} prefix - Its record key prefix
 * @returns {Object} The same store
 */
function withChangeSignal(store, prefix) {
    const listeners = new Set();
    let unsubscribePull = null;
    const emit = () => {
        for (const listener of [...listeners]) {
            try {
                listener();
            } catch (error) {
                console.error('[AlchemySessionStore] A change listener threw:', error);
            }
        }
    };
    const emitAfter = async (write) => {
        try {
            await write;
        } catch {
            // The caller of the write handles its failure
        }
        emit();
    };
    for (const method of ['save', 'clear']) {
        const write = store?.[method]?.bind(store);
        if (!write) continue;
        store[method] = (...args) => {
            const result = write(...args);
            if (listeners.size > 0) emitAfter(result);
            return result;
        };
    }
    if (store) {
        store.onChanged = (listener) => {
            listeners.add(listener);
            unsubscribePull ??= onSyncPullApplied((written, deleted) => {
                const keys = [...(written?.[STORAGE_STORE] || []), ...(deleted?.[STORAGE_STORE] || [])];
                if (keys.some((key) => String(key).startsWith(prefix))) emit();
            });
            return () => {
                listeners.delete(listener);
                if (listeners.size > 0) return;
                unsubscribePull?.();
                unsubscribePull = null;
            };
        };
    }
    return store;
}

/**
 * Two copies of one session, as the one session it is.
 *
 * A session is rewritten on every completed action, and a sync brings two
 * versions of it together: the one a device pushed and the one it — or another
 * device that pulled it — kept recording into. Kept side by side, the gold
 * attribution and the totals tables counted the run twice.
 *
 * A hand-corrected import is the exception to "more attempts is newer": it can lower the count, and
 * it stamps the replacement `editedAt`. When the copies carry different stamps (an unstamped copy
 * counts as 0) the later edit wins whatever the attempts say, so a sync pull cannot revert a
 * correction, unless the other copy recorded attempts after that edit (its `lastActivityTime` is later);
 * when they carry the same stamp, or neither has one, the rule below decides.
 *
 * Two devices never record one session separately: its id is the moment it
 * opened on the device running it. So the copies are always an older and a
 * newer version, and the newer is the one with more attempts — the counter
 * every other figure in the session grows with. A tie prefers the copy the
 * transmute repair has stamped (the repair rewrites counts without adding
 * attempts, and an unstamped copy would only be repaired again), except on a
 * session that carries a tracker version: the bug that repair is for was fixed
 * before versions existed, so there the stamp is an older build's mistake, the
 * copy without it wins, and a stamped copy kept anyway has it undone where that
 * is exact (`withoutMistakenRepair`). Then the one
 * seen acting later, then the one whose resume point was dropped (its run is
 * over, which moves nothing else), then the one whose resume point moved later,
 * then the first copy, which in a fold is this device's.
 *
 * @param {Object} a - One copy (this device's, in a fold)
 * @param {Object} b - The other
 * @returns {Object} The copy to keep
 */
export function mergeSessionCopies(a, b) {
    const kept = keepOneCopy(a, b);
    if (!a || !b) return kept;
    // The copy kept whole may be the one recorded on a build that saves no costs, or the one that has seen
    // fewer of them; the copy covering more of the run supplies the field, and a reader prices whatever it
    // still leaves uncovered at today's market
    //
    // Not across edit revisions, though: copies with different `editedAt` stamps are not an older and a newer
    // version of one run but a session and its hand-corrected replacement, and the correction rescaled the
    // costs it kept. The kept copy's costs stand (the other's only when it has none); an unstamped copy counts
    // as stamp 0, so it is the one that loses to any edit and keeps its own costs if it outlived one.
    const costs =
        finite(a.editedAt) !== finite(b.editedAt)
            ? (kept.costs ?? (kept === a ? b : a).costs)
            : pickCosts(a.costs, b.costs);
    // The offline stretches likewise: a copy an older build resumed, or one pushed between the attempts landing and
    // the note, lacks them. Across edit revisions the kept copy's stand, whatever the other holds
    const gaps = finite(a.editedAt) !== finite(b.editedAt) ? kept.offlineGaps : pickGaps(a.offlineGaps, b.offlineGaps);
    const merged = { ...kept };
    if (costs) merged.costs = costs;
    // The forecast is written once, at the start, so any two copies that have one agree on it. A copy without it was
    // brought in by a build that did not know the field, and must not erase it from the other
    const promise = withDriftOf(kept, kept === a ? b : a);
    if (promise) merged.promise = promise;
    if (gaps) merged.offlineGaps = gaps;
    const same =
        merged.costs === kept.costs && merged.offlineGaps === kept.offlineGaps && merged.promise === kept.promise;
    return withoutMistakenRepair(same ? kept : merged);
}

/**
 * The forecast to keep when two copies of one session meet, with the notes of both. The notes only ever turn on, and
 * a device that took the run over cannot see a change made and undone on the other, so the kept copy may lack one.
 * Not across edit revisions or between two different forecasts: there the kept copy's own stands.
 * @param {Object} kept - The copy kept whole
 * @param {Object} other
 * @returns {Object|undefined} The kept copy's own object when the other adds nothing
 */
function withDriftOf(kept, other) {
    const mine = kept.promise;
    const theirs = other.promise;
    if (!mine || !theirs) return mine ?? theirs;
    if (finite(kept.editedAt) !== finite(other.editedAt) || mine.at !== theirs.at) return mine;
    const added = ['mode', 'rate'].filter((note) => theirs.drift?.[note] && !mine.drift?.[note]);
    if (added.length === 0) return mine;
    return { ...mine, drift: { ...mine.drift, ...Object.fromEntries(added.map((note) => [note, true])) } };
}

/**
 * The offline stretches to keep when two copies of one session meet: one copy's list whole, the one covering more
 * attempts. Never both lists together, since the same stretch under other bounds would be taken off twice. A tie is
 * broken by the lists' own text, so the answer does not depend on which copy comes first and two devices settle.
 * @param {Array<Object>|undefined} a
 * @param {Array<Object>|undefined} b
 * @returns {Array<Object>|undefined}
 */
function pickGaps(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return Array.isArray(b) ? b : a;
    const covered = (gaps) => gaps.reduce((sum, gap) => sum + finite(gap?.totalAttempts), 0);
    const more = covered(a) - covered(b);
    if (more !== 0) return more > 0 ? a : b;
    return stableStringify(a) >= stableStringify(b) ? a : b;
}

/**
 * @param {Object} a - One copy
 * @param {Object} b - The other
 * @returns {Object} The copy to keep whole
 */
function keepOneCopy(a, b) {
    if (!a) return b;
    if (!b) return a;
    const editedA = finite(a.editedAt);
    const editedB = finite(b.editedAt);
    if (editedA !== editedB) {
        // The later event wins: an edit, or attempts recorded after it. A device that kept recording past
        // someone else's import has outlived that edit
        const eventA = Math.max(editedA, finite(a.lastActivityTime));
        const eventB = Math.max(editedB, finite(b.lastActivityTime));
        if (eventA !== eventB) return eventB > eventA ? b : a;
        return editedB > editedA ? b : a;
    }
    const attemptsA = finite(a.totalAttempts);
    const attemptsB = finite(b.totalAttempts);
    if (attemptsA !== attemptsB) return attemptsB > attemptsA ? b : a;
    if (!a.repair !== !b.repair) {
        const [stamped, clean] = b.repair ? [b, a] : [a, b];
        return hasMistakenRepair(stamped) ? clean : stamped;
    }
    const seenA = finite(a.lastActivityTime);
    const seenB = finite(b.lastActivityTime);
    if (seenA !== seenB) return seenB > seenA ? b : a;
    if (!a.resumePoint !== !b.resumePoint) return a.resumePoint ? b : a;
    // A trade moves the point's stacks and nothing else, so the later move is the newer copy
    const pointAt = (session) => finite(session.resumePoint?.movedAt ?? session.resumePoint?.at);
    return pointAt(b) > pointAt(a) ? b : a;
}

/**
 * @param {*} value
 * @returns {number} The value, or 0 when it is not a finite number
 */
function finite(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

export default { createAlchemySessionStore, mergeSessionCopies, NO_CHARACTER };
