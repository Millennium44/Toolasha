/**
 * Carrying one alchemy run across a page reload.
 *
 * ## What a reload loses
 *
 * The game keeps acting while the client is away. A batch that completes
 * during the few seconds a reload takes is never delivered as an
 * `action_completed` — no socket is open to deliver it to — and the login
 * snapshot the new page starts from already contains it. Measured live on
 * coinify: the page before the reload recorded counts up to 18, the new page's
 * snapshot said 21, and the three attempts between were in nobody's record.
 * Starting a fresh session from the snapshot, as a queue start does, therefore
 * split the run in two and dropped the batch in the gap. The read-time merge
 * (`alchemy-session-merge.js`) rightly refused to rejoin the halves: a
 * completed action had hidden in the gap, which is exactly what its threshold
 * exists to catch.
 *
 * ## The resume point
 *
 * Every recorded message leaves a resume point on its session: the queue
 * action's id and `currentCount`, and the totals of every stack the tracker
 * measures, as the inventory stood once that message had been applied. After a
 * reload, if the same queue action is still running — the same id, its count
 * not gone backwards — the session is resumed rather than replaced, and the
 * gap is read as one more message: attempts from the counts, gains from the
 * stacks, against the stored point. The run stays one record and the batch in
 * the gap is counted exactly.
 *
 * ## When it is not safe
 *
 * The gap bridge credits every change to the measured stacks since the resume
 * point to this action. That holds across a reload, where nothing else can have
 * run, and stops holding the longer the tab was away — the player can trade or
 * play from another device meanwhile. So a session is resumed only when it is
 * the tracker's latest, its last activity is recent, and the queue action is
 * the same one; anything else starts a new session as before.
 *
 * "Recent" counts only the time the character could have been played unseen.
 * The login message says when the character last went offline, whichever
 * device it was on, and what every stack changed by while it was. A longer gap
 * is read only when that accounts for it exactly: each measured stack stood at
 * the resume point's total when the character went offline. The stamp alone is
 * not enough, since a tab that takes over from another device is sent the
 * stamp of the last real absence, hours old, with empty lists (measured
 * 2026-12-22). Without any of this, every attempt made while the game was
 * closed for more than ten minutes was missing from the history (321 of 359 in
 * the live check) with nothing to say so.
 *
 * The action must also have run throughout: a tracker drops the resume point of
 * a session whose action leaves the front of the queue, because the same id can
 * come back there after something else has played for hours.
 */

import { serverTimeOf } from '../../core/server-clock.js';

/** A session is not resumed when the character could have been played unseen for longer than this. */
export const MAX_RESUME_GAP_MS = 10 * 60 * 1000;

/** How far before the last recorded message the offline stamp may read and still be the end of that connection. */
const OFFLINE_STAMP_SLACK_MS = 5000;

/**
 * When the character went offline and came back, from the login message.
 * @param {Object|null} characterData - dataManager's cached `init_character_data`
 * @param {number|null} [offlineHourCap] - Hours the game keeps acting while offline
 * @param {Array<Object>|null} [inventory] - The inventory as it stood at that login
 * @returns {{offlineAt: number, loginAt: number, capMs: number, offlineItems: Array<Object>,
 *   inventory: Array<Object>}|null} Server times and stacks, or null when the character was not offline
 */
export function readOfflineSpan(characterData, offlineHourCap = null, inventory = null) {
    const offlineItems = characterData?.offlineItems;
    // Empty after a takeover, when the stamp is that of an older absence
    if (!Array.isArray(offlineItems) || offlineItems.length === 0) return null;
    const offlineAt = Date.parse(characterData?.character?.lastOfflineTime);
    const loginAt = Date.parse(characterData?.currentTimestamp);
    if (!Number.isFinite(offlineAt) || !Number.isFinite(loginAt) || loginAt < offlineAt) return null;
    return {
        offlineAt,
        loginAt,
        capMs: offlineHourCap > 0 ? offlineHourCap * 3600 * 1000 : Infinity,
        offlineItems,
        inventory: Array.isArray(inventory) ? inventory : [],
    };
}

/**
 * Whether the measured stacks went from the resume point to this login by offline changes alone.
 * @param {Object} point - The session's resume point
 * @param {{offlineItems: Array<Object>, inventory: Array<Object>}} span - From `readOfflineSpan`
 * @returns {boolean} False when anything else moved one of them
 */
function onlyOfflineChanges(point, span) {
    const hrids = new Set(point.hrids || []);
    const before = new Map((point.stacks || []).map((stack) => [stack.id, Number(stack.count)]));
    const atOffline = new Map();
    for (const row of span.inventory) {
        if (hrids.has(row?.itemHrid)) atOffline.set(row.id, Number(row.count) || 0);
    }
    for (const row of span.offlineItems) {
        if (!hrids.has(row?.itemHrid)) continue;
        atOffline.set(row.id, (Number(row.count) || 0) - (Number(row.offlineCount) || 0));
    }
    for (const id of new Set([...before.keys(), ...atOffline.keys()])) {
        if ((before.get(id) ?? 0) !== (atOffline.get(id) ?? 0)) return false;
    }
    return true;
}

/**
 * The most of a longer gap that may be unaccounted for. Another device can put a different action in front
 * without moving a measured stack; once a batch has landed the stacks differ and the gap is refused, so this
 * need only outlast one action.
 */
const MAX_UNSEEN_MS = 60 * 1000;

/**
 * How long the character could have been played unseen since a session's last message.
 * @param {number} lastSeen - The session's last activity, on this device's clock
 * @param {number} now - This device's clock
 * @param {{offlineAt: number, loginAt: number}|null} span - From `readOfflineSpan`
 * @returns {number} Milliseconds; the whole gap when the character is not known to have been offline
 */
function unseenMs(lastSeen, now, span) {
    if (!span) return now - lastSeen;
    const seenAt = serverTimeOf(lastSeen);
    // An older stamp than the last message is not about this gap: another device took the character over
    if (span.offlineAt < seenAt - OFFLINE_STAMP_SLACK_MS) return now - lastSeen;
    return Math.max(0, span.offlineAt - seenAt) + Math.max(0, serverTimeOf(now) - span.loginAt);
}

/**
 * Time inside a resumed gap when the game had stopped acting because the offline cap was reached.
 * @param {Object} session - The session being resumed, before its last activity is moved on
 * @param {{offlineAt: number, loginAt: number, capMs: number}|null} span - From `readOfflineSpan`
 * @returns {number} Milliseconds
 */
export function idleInGapMs(session, span) {
    const seenAt = serverTimeOf(Number(session?.lastActivityTime));
    if (!span || !(span.offlineAt >= seenAt - OFFLINE_STAMP_SLACK_MS)) return 0;
    return Math.max(0, span.loginAt - span.offlineAt - span.capMs);
}

/**
 * What a session has counted so far, to tell later what a resumed gap added.
 * @param {Object} session - A stored alchemy session
 * @returns {Object} A copy of its counters
 */
export function sessionCounters(session) {
    return structuredClone({
        totalAttempts: session?.totalAttempts,
        totalCoinsEarned: session?.totalCoinsEarned,
        results: session?.results,
        catalystsUsed: session?.catalystsUsed,
        resumePoint: session?.resumePoint,
    });
}

/**
 * Whether the login's own item changes hold everything a resumed gap added, and nothing made while the character
 * was played on another device before it went offline.
 * @param {Object} session - The resumed session, with the gap counted in
 * @param {Object} before - Its `sessionCounters` from before
 * @param {number} attempts - The attempts the gap added
 * @param {{offlineItems: Array<Object>, inventory: Array<Object>}} span - From `readOfflineSpan`
 * @returns {boolean}
 */
function gapIsTheLogins(session, before, attempts, span) {
    const point = before?.resumePoint;
    if (!point || !onlyOfflineChanges(point, span)) return false;
    // Where the point does not measure the input, attempts that failed on the other device moved none of its stacks
    if (point.hrids?.includes(session.inputItemHrid)) return true;
    let spent = 0;
    for (const row of span.offlineItems) {
        if (row?.itemHrid !== session.inputItemHrid) continue;
        if ((row.enhancementLevel || 0) === (session.enhancementLevel || 0)) spent -= Number(row.offlineCount) || 0;
    }
    return spent === attempts * (session.bulkMultiplier || 1);
}

/**
 * Note on a resumed session which part of it was made while the character was offline.
 *
 * The login's own item changes hold that part too, so a reader that counts both (gold sources) has to take
 * exactly it off the session. By its length alone a gap that got a rare output, or none, is counted wrong.
 * Kept as `offlineGaps`: `{from, to}` as the login names them and the counters the gap added. Nothing is noted when
 * part of the gap was played on another device: that part is in no login, and the gap is split by time instead.
 * @param {Object} session - The resumed session, with the gap counted in
 * @param {Object} before - Its `sessionCounters` from before
 * @param {Object|null} span - From `readOfflineSpan`; null when it was not offline
 * @returns {boolean} Whether anything was noted
 */
export function noteOfflineGap(session, before, span) {
    if (!session || !span || !(span.loginAt > span.offlineAt)) return false;
    const added = (field) => (Number(session[field]) || 0) - (Number(before?.[field]) || 0);
    if (!gapIsTheLogins(session, before, added('totalAttempts'), span)) return false;
    const results = {};
    for (const [hrid, result] of Object.entries(session.results || {})) {
        const was = before?.results?.[hrid];
        const count = (Number(result?.count) || 0) - (Number(was?.count) || 0);
        const totalValue = (Number(result?.totalValue) || 0) - (Number(was?.totalValue) || 0);
        if (count > 0) results[hrid] = { count, totalValue };
    }
    const catalystsUsed = {};
    for (const [hrid, count] of Object.entries(session.catalystsUsed || {})) {
        const used = (Number(count) || 0) - (Number(before?.catalystsUsed?.[hrid]) || 0);
        if (used > 0) catalystsUsed[hrid] = used;
    }
    const gap = {
        from: span.offlineAt,
        to: span.loginAt,
        totalAttempts: added('totalAttempts'),
        totalCoinsEarned: added('totalCoinsEarned'),
        results,
        catalystsUsed,
    };
    session.offlineGaps = [...(Array.isArray(session.offlineGaps) ? session.offlineGaps : []), gap];
    return true;
}

/**
 * Holds a tracker's messages while it reads the stored history to resume from.
 *
 * A message handled during that read opened a session of its own, with no
 * baseline and without the gap. Held messages are replayed in order against
 * the inventory and count taken before the read, which is also where a resumed
 * gap ends: the inventory after it mixes the action's output with anything
 * else a held message brought, such as a collected listing.
 *
 * @returns {{close: Function, open: Function, opened: Function, isClosed: Function}} The gate
 */
export function createResumeGate() {
    let waiting = null;
    let release = null;
    return {
        close() {
            if (waiting) return;
            waiting = new Promise((resolve) => {
                release = resolve;
            });
        },
        open() {
            release?.();
            waiting = null;
            release = null;
        },
        /** @returns {Promise<void>} Resolves once the gate opens */
        opened: () => waiting ?? Promise.resolve(),
        isClosed: () => waiting !== null,
    };
}

/**
 * Where a session stands after a message: enough to measure the next one against.
 *
 * Only sound when `inventory` already reflects the message — a tracker reading
 * `action_completed` after dataManager has applied it.
 *
 * @param {Array<Object>|null} inventory - dataManager's cached `characterItems`
 * @param {Iterable<string|null>} itemHrids - The items the tracker measures
 * @param {*} actionId - The queue action's id
 * @param {number} currentCount - The action's count after the message
 * @param {number} [now] - Clock
 * @returns {Object|null} The resume point, or null when it cannot be taken
 */
export function captureResumePoint(inventory, itemHrids, actionId, currentCount, now = Date.now()) {
    if (!Array.isArray(inventory) || actionId === undefined || actionId === null) return null;
    if (!Number.isFinite(Number(currentCount))) return null;

    const hrids = [...new Set([...(itemHrids || [])].filter(Boolean))];
    const wanted = new Set(hrids);
    const stacks = [];
    for (const row of inventory) {
        if (!row || !wanted.has(row.itemHrid) || row.id === undefined || row.id === null) continue;
        const count = Number(row.count);
        if (!Number.isFinite(count)) continue;
        stacks.push({ id: row.id, itemHrid: row.itemHrid, count });
    }

    return { actionId, currentCount: Number(currentCount), at: now, hrids, stacks };
}

/**
 * Move a resume point onto stacks something other than the action changed (a trade, a collected listing).
 *
 * Otherwise the page closing before the next message leaves the change inside
 * the gap, where it reads as the action's output.
 *
 * @param {Object|null} point - A resume point, changed in place
 * @param {Array<Object>} rows - `items_updated` rows
 * @param {number} [now] - Clock
 * @returns {boolean} Whether anything it records moved
 */
export function moveResumePoint(point, rows, now = Date.now()) {
    if (!point) return false;
    let moved = false;
    for (const row of rows || []) {
        const count = Number(row?.count);
        if (!point.hrids?.includes(row?.itemHrid) || !Number.isFinite(count)) continue;
        const stack = point.stacks.find((held) => held.id === row.id);
        if (stack?.count === count) continue;
        if (stack) stack.count = count;
        else point.stacks.push({ id: row.id, itemHrid: row.itemHrid, count });
        moved = true;
    }
    // Read when two copies of the session meet (`mergeSessionCopies`): nothing else in it says which is newer
    if (moved) point.movedAt = now;
    return moved;
}

/**
 * The stored session a fresh page should carry on, if any.
 *
 * @param {Array<Object>} sessions - This tracker's stored sessions for the character
 * @param {Object} running - What is running now
 * @param {*} running.actionId - The queue action's id
 * @param {number} running.currentCount - Its count now
 * @param {string} running.inputItemHrid - The item in its primary slot
 * @param {number} [running.enhancementLevel] - The item's level, for coinify and decompose
 * @param {number} [now] - Clock
 * @param {Object|null} [span] - From `readOfflineSpan`
 * @returns {Object|null} The session to resume, or null to start a new one
 */
export function findResumableSession(sessions, running, now = Date.now(), span = null) {
    const list = Array.isArray(sessions) ? sessions.filter(Boolean) : [];
    if (list.length === 0 || running?.actionId === undefined || running?.actionId === null) return null;

    // Only the latest: a later session means something else was recorded in between
    const latest = list.reduce((a, b) => ((Number(b.startTime) || 0) > (Number(a.startTime) || 0) ? b : a));
    const point = latest.resumePoint;
    if (!point || point.actionId !== running.actionId) return null;
    if (latest.inputItemHrid !== running.inputItemHrid) return null;
    if (running.enhancementLevel !== undefined && (latest.enhancementLevel ?? 0) !== running.enhancementLevel) {
        return null;
    }
    if (!(Number(running.currentCount) >= Number(point.currentCount))) return null;

    const lastSeen = Number(latest.lastActivityTime ?? point.at);
    if (!Number.isFinite(lastSeen) || now < lastSeen) return null;
    if (now - lastSeen > MAX_RESUME_GAP_MS) {
        if (unseenMs(lastSeen, now, span) > MAX_UNSEEN_MS || !onlyOfflineChanges(point, span)) return null;
    }

    return latest;
}

/**
 * The rows that read the gap since a resume point as one message.
 *
 * Every stack the point recorded is included at its total now — zero when it
 * has left the inventory — and every current stack of a measured item the point
 * did not know is included too, to be measured from zero.
 *
 * @param {Object} point - A resume point
 * @param {Array<Object>|null} inventory - dataManager's cached `characterItems`
 * @returns {Array<Object>} `endCharacterItems`-shaped rows
 */
export function gapRows(point, inventory) {
    const current = Array.isArray(inventory) ? inventory : [];
    const byId = new Map();
    for (const row of current) {
        if (row && row.id !== undefined && row.id !== null) byId.set(row.id, row);
    }

    const rows = [];
    const seen = new Set();
    for (const stack of point?.stacks || []) {
        const now = byId.get(stack.id);
        rows.push({ id: stack.id, itemHrid: stack.itemHrid, count: now ? Number(now.count) || 0 : 0 });
        seen.add(stack.id);
    }
    const hrids = new Set(point?.hrids || []);
    for (const row of current) {
        if (!row || seen.has(row.id) || !hrids.has(row.itemHrid)) continue;
        rows.push({ id: row.id, itemHrid: row.itemHrid, count: Number(row.count) || 0 });
    }
    return rows;
}

export default {
    MAX_RESUME_GAP_MS,
    captureResumePoint,
    createResumeGate,
    findResumableSession,
    gapRows,
    idleInGapMs,
    moveResumePoint,
    noteOfflineGap,
    readOfflineSpan,
    sessionCounters,
};
