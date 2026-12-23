/**
 * One-time repair of transmute sessions recorded through the self-return
 * batching bug.
 *
 * ## What went wrong
 *
 * Until `foldStackRows` landed (see `alchemy-item-deltas.js`), a single
 * `action_completed` covering a batch of efficiency procs carried the input
 * stack several times — successive snapshots of one stack, not several gains —
 * and the transmute tracker read each of them as a separate self-return. A run
 * of 75 attempts and 64 successes was recorded as handing back 103 capes.
 *
 * That number is not merely too big; it is load-bearing.
 * `computeSessionProfit` takes `netConsumed = max(0, attempts × bulk −
 * selfReturned)`, so 103 against 75 clamps to zero and the session's entire
 * input cost disappears. The session then reads as pure profit.
 *
 * ## Deriving, not clamping
 *
 * Every successful transmute produces exactly one output of `bulkMultiplier`
 * items — a self-return is one of the drop table's entries, not an extra. So
 * the self-returned count is not a thing to be guessed at:
 *
 *     selfReturnCount = totalSuccesses × bulkMultiplier − (every other output)
 *
 * For the example above: 64 − 2 = 62, and `netConsumed` comes back to 13.
 * Clamping to `successes × bulk` would have written 64 — still wrong, and
 * wrong in the direction that understates the cost.
 *
 * ## Where the derivation is unsound, nothing is written
 *
 * `totalSuccesses` is itself counted by the same per-message batching that
 * produced this bug, and is not exempt from it. Where the subtraction above
 * goes negative or produces an answer the rest of the record contradicts, a
 * repaired session would be a confident wrong number wearing the same clothes
 * as an observed one. Those sessions are marked unreliable instead, and the
 * totals table declines to average them in.
 *
 * Where the derivation IS applied, it still trusts `totalSuccesses` at face
 * value, and that trust is not free: measured against the game's reported
 * success rate, pre-fix sessions' recorded `totalSuccesses` run several
 * standard deviations high (85.3% and 81.7% recorded against a true 65.32%,
 * on two sessions checked), while a post-fix session lands on the true rate.
 * So on a repaired session `derived` is very likely an overcount too, which
 * makes the derived self-return count too high and `netConsumed` — and
 * therefore input cost — too LOW. This runs opposite to what was assumed
 * when this repair was written: the expectation was that an undercounted
 * `totalSuccesses` would push cost the safe way (overstated). The evidence
 * says the reverse — a repaired session's input cost is likely understated,
 * not overstated. No second repair pass corrects for this here; see the `§`
 * legend and per-session tooltip in `transmute-history-viewer.js`, which say
 * so instead of guessing at a better number.
 *
 * ## Every touched session says so
 *
 * A repaired count is derived, not observed, and must never be mistaken for
 * something the wire reported. So the session carries a `repair` stamp naming
 * the original value, and the repaired result entry keeps `recordedCount`
 * alongside `countBasis: 'derived'`. The stamp is also what makes the repair
 * idempotent: a session that carries it is never repaired again (a stamp on a
 * versioned session is a mistake and is undone, see `withoutMistakenRepair`).
 *
 * ## Completion is recorded per session, in the write that makes the change
 *
 * `settings-storage.js` learned this the hard way — a rewrite that marked
 * itself done over a save the storage layer had refused stopped for good, and
 * the next load found the old value back. Here the "done" marker IS the stamp,
 * and it reaches disk in the same record as the repaired count, so the two
 * cannot diverge. The per-scope short-circuit below is only set once the save
 * has actually landed; a refused save leaves it unset and the next load tries
 * again.
 */

import { sessionTrackerVersion } from './alchemy-tracker-version.js';

/** Identifies this repair wherever it is recorded. */
export const REPAIR_ID = 'transmute-self-return-batching';

/** Scopes whose sessions have been repaired and successfully written this session. */
const repairedScopes = new Set();

/**
 * Forget which scopes have been repaired — for tests, and for a character
 * switch, where the next scope has to be examined on its own terms.
 * @returns {void}
 */
export function resetRepairState() {
    repairedScopes.clear();
}

/**
 * Whether a session already carries this repair's stamp.
 * @param {Object} session - A stored transmute session
 * @returns {boolean} True when it has been examined before
 */
function alreadyStamped(session) {
    return session?.repair?.id === REPAIR_ID;
}

/**
 * Whether this repair's stamp sits on a session it never applied to.
 *
 * The tracker began stamping its version after the batching bug was fixed, so a versioned session cannot hold
 * it. A build that did not check the version stamps one anyway (a drop of 800 star fragments outnumbers its
 * successes honestly), and a sync brings that copy here.
 * @param {Object} session - A stored transmute session
 * @returns {boolean} True when the stamp is to be ignored
 */
export function hasMistakenRepair(session) {
    return alreadyStamped(session) && sessionTrackerVersion(session) !== null;
}

/**
 * A session as it was before a build that did not check the version stamped it.
 *
 * An `unreliable` stamp changed no count, so removing it is exact. A `repaired` one lowered the self-returns from
 * `from` to `to`, so putting `from` back is exact while the count still reads `to`. Any other count is left whole,
 * stamp and all: it may hold attempts recorded since, or a correction made by hand in a backup file (which carries no
 * edit stamp when it was imported as a new session), and adding the difference to a corrected count would spoil it.
 * So is a hand edit made since, and a count merged from several parts.
 * @param {Object} session - A stored transmute session
 * @returns {Object} The same object when there is nothing to undo, otherwise a corrected copy
 */
export function withoutMistakenRepair(session) {
    if (!hasMistakenRepair(session)) return session;
    const { repair, ...rest } = session;
    const results = session.results || {};

    if (repair.outcome === 'unreliable') {
        // A lowered count under this stamp came from another part of a merged record
        return Object.values(results).some((result) => result?.countBasis === 'derived') ? session : rest;
    }

    const { itemHrid, from, to } = repair;
    const result = results[itemHrid];
    const asRepaired =
        repair.outcome === 'repaired' &&
        !(Number(session.editedAt) > repair.at) &&
        Number.isFinite(repair.at) &&
        Number.isFinite(from) &&
        Number.isFinite(to) &&
        from > to &&
        result?.isSelfReturn === true &&
        result.countBasis === 'derived' &&
        result.recordedCount === from &&
        result.count === to;
    if (!asRepaired) return session;

    const { recordedCount: _recordedCount, countBasis: _countBasis, ...observed } = result;
    return { ...rest, results: { ...results, [itemHrid]: { ...observed, count: from } } };
}

/**
 * Read a session's outputs into the two numbers the derivation needs.
 * @param {Object} session - A stored transmute session
 * @returns {{selfHrids: Array<string>, selfReturned: number, otherCount: number}} The split
 */
function splitResults(session) {
    const selfHrids = [];
    let selfReturned = 0;
    let otherCount = 0;

    for (const [itemHrid, result] of Object.entries(session?.results || {})) {
        const count = Number(result?.count) || 0;
        if (result?.isSelfReturn) {
            selfHrids.push(itemHrid);
            selfReturned += count;
        } else {
            otherCount += count;
        }
    }

    return { selfHrids, selfReturned, otherCount };
}

/**
 * Decide what, if anything, this session needs.
 *
 * Deliberately narrow: a session is only considered at all when its recorded
 * self-returns EXCEED what the successes could have produced. Everything else
 * — including a session that merely looks odd — is left exactly as recorded.
 *
 * @param {Object} session - A stored transmute session
 * @returns {{action: 'none'|'repair'|'flag', itemHrid?: string, from?: number,
 *   to?: number, reason?: string}} What to do with it
 */
export function planSessionRepair(session) {
    if (!session || alreadyStamped(session)) return { action: 'none' };
    // The tracker began stamping its version after the batching bug was fixed, so a stamped session cannot
    // hold it, and its outputs may honestly outnumber its successes (a drop of 800 star fragments)
    if (sessionTrackerVersion(session) !== null) return { action: 'none' };

    const bulkMultiplier = Number(session.bulkMultiplier) || 1;
    const attempts = Number(session.totalAttempts) || 0;
    const successes = Number(session.totalSuccesses) || 0;
    const { selfHrids, selfReturned, otherCount } = splitResults(session);

    if (selfHrids.length === 0 || selfReturned <= 0) return { action: 'none' };

    const derived = successes * bulkMultiplier - otherCount;

    // Recorded self-returns that fit inside what the successes produced are
    // consistent with the wire, whatever else is true of the session
    if (selfReturned <= derived) return { action: 'none' };

    if (successes <= 0) {
        return { action: 'flag', reason: 'self-returns recorded against no successes' };
    }
    if (successes > attempts) {
        return { action: 'flag', reason: 'more successes than attempts' };
    }
    if (derived < 0) {
        return { action: 'flag', reason: 'other outputs already exceed what the successes could produce' };
    }
    if (selfHrids.length > 1) {
        return { action: 'flag', reason: 'several self-return outputs — the derived total cannot be apportioned' };
    }

    return { action: 'repair', itemHrid: selfHrids[0], from: selfReturned, to: derived };
}

/**
 * Apply the plan to a COPY of the session — the stored object is never mutated,
 * so a save that does not land leaves the in-memory history exactly as the disk
 * still has it and the next load repairs afresh.
 *
 * @param {Object} session - A stored transmute session
 * @param {Object} plan - What {@link planSessionRepair} decided
 * @param {number} at - Timestamp for the stamp
 * @returns {Object} The repaired or flagged copy
 */
function applyPlan(session, plan, at) {
    if (plan.action === 'flag') {
        return {
            ...session,
            repair: {
                id: REPAIR_ID,
                at,
                outcome: 'unreliable',
                reason: plan.reason,
            },
        };
    }

    const result = session.results[plan.itemHrid];
    return {
        ...session,
        results: {
            ...session.results,
            [plan.itemHrid]: {
                ...result,
                count: plan.to,
                // The number the buggy tracker actually wrote, kept so the
                // repair can be seen rather than merely trusted
                recordedCount: plan.from,
                countBasis: 'derived',
            },
        },
        repair: {
            id: REPAIR_ID,
            at,
            outcome: 'repaired',
            basis: 'derived',
            itemHrid: plan.itemHrid,
            from: plan.from,
            to: plan.to,
        },
    };
}

/**
 * Repair a whole history, returning a new array when anything changed.
 *
 * @param {Array<Object>} sessions - Stored transmute sessions
 * @param {number} [at] - Timestamp for the stamps, for tests
 * @returns {{sessions: Array<Object>, repaired: number, flagged: number, undone: number, changed: boolean}} The
 *   outcome; `undone` counts mistaken stamps taken back off
 */
export function repairTransmuteSessions(sessions, at = Date.now()) {
    const list = Array.isArray(sessions) ? sessions : [];
    let repaired = 0;
    let flagged = 0;
    let undone = 0;

    const next = list.map((stored) => {
        const session = withoutMistakenRepair(stored);
        if (session !== stored) undone += 1;
        const plan = planSessionRepair(session);
        if (plan.action === 'none') return session;
        if (plan.action === 'repair') repaired += 1;
        else flagged += 1;
        return applyPlan(session, plan, at);
    });

    const changed = repaired + flagged + undone > 0;
    return { sessions: changed ? next : list, repaired, flagged, undone, changed };
}

/**
 * Run the repair over one character's history, once, persisting what it changed.
 *
 * The repaired array is handed back whether or not the write landed — showing
 * the honest numbers costs nothing — but the scope is only marked done on a
 * write that actually succeeded, so a refused save is retried on the next load.
 *
 * @param {string} scope - Character scope the sessions belong to
 * @param {Array<Object>} sessions - The history as loaded
 * @param {Function} save - `(sessions) => Promise<boolean>`; false means nothing was written
 * @returns {Promise<Array<Object>>} The sessions to use
 */
export async function ensureSessionsRepaired(scope, sessions, save) {
    if (!scope) return sessions;
    // A sync pull can bring a mistaken stamp after the scope was done, so that part is read past every time
    if (repairedScopes.has(scope)) return sessions.map(withoutMistakenRepair);

    try {
        const { sessions: next, repaired, flagged, undone, changed } = repairTransmuteSessions(sessions);
        if (!changed) {
            repairedScopes.add(scope);
            return sessions;
        }

        const written = await save(next);
        if (written === false) {
            console.warn(
                '[TransmuteSessionRepair] The repaired sessions could not be written; will try again on the next load'
            );
            return next;
        }

        repairedScopes.add(scope);
        console.info(
            `[TransmuteSessionRepair] Repaired ${repaired} session(s) and flagged ${flagged} as unreliable ` +
                `after the self-return batching bug; took a mistaken stamp off ${undone}`
        );
        return next;
    } catch (error) {
        // A failed repair must not cost the user their history, and an
        // unmarked scope tries again next load
        console.error('[TransmuteSessionRepair] Repair failed:', error);
        return sessions;
    }
}

export default {
    REPAIR_ID,
    repairTransmuteSessions,
    planSessionRepair,
    ensureSessionsRepaired,
    resetRepairState,
    hasMistakenRepair,
    withoutMistakenRepair,
};
