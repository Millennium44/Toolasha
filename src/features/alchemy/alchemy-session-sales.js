/**
 * Which of a character's own recorded market sales belong to which alchemy session.
 *
 * The game does not say which copy of an item was sold, so this is a matching rule, not a record: the oldest goods
 * are sold first. Each recorded sale is used up once, over every session of all three kinds, whatever the history
 * window is filtered to, so two sessions can never claim the same sale.
 *
 * What was owned at a session's start (saved with its forecast) keeps the rule honest. More than the earlier
 * sessions left behind is stock from elsewhere, and goes in front of the queue; less means some of theirs was used
 * or given up without a recorded sale, and is taken out of it. What is owned now settles the end the same way. Items
 * won or crafted elsewhere in between cannot be seen, which is why every figure built on this is called "about".
 */

import dataManager from '../../core/data-manager.js';
import { tradeLedgerStore } from '../../utils/bundle-bridge.js';
import { createAlchemySessionStore, NO_CHARACTER } from './alchemy-session-store.js';
import { mergeReloadSplitSessions } from './alchemy-session-merge.js';
import { ownedCounts } from './alchemy-promise-stamp.js';

const COIN_ITEM_HRID = '/items/coin';

/** The trackers' stored keys. Read here rather than through the trackers: one that is switched off reads no one's */
const STORE_KEYS = ['transmuteSessions', 'decomposeSessions', 'coinifySessions'];

/**
 * The items a session made that can be sold.
 * @param {Object} session
 * @returns {Array<[string, number]>} `[hrid, count]`
 */
export function goodsOf(session) {
    return Object.entries(session?.results || {})
        .filter(([hrid, result]) => hrid !== COIN_ITEM_HRID && !result?.isSelfReturn && Number(result?.count) > 0)
        .map(([hrid, result]) => [hrid, Number(result.count)]);
}

/**
 * Take units off the front of a queue of lots.
 * @param {Array<{owner: Object|null, count: number}>} lots - Oldest first, changed in place
 * @param {number} count
 * @param {(owner: Object|null, taken: number) => void} give - Told what came from whom
 * @returns {void}
 */
function takeOldest(lots, count, give) {
    let left = count;
    while (left > 0 && lots.length > 0) {
        const lot = lots[0];
        const taken = Math.min(left, lot.count);
        lot.count -= taken;
        left -= taken;
        give(lot.owner, taken);
        if (lot.count <= 0) lots.shift();
    }
}

/**
 * How long after a session's start a trade may still be one the login found. Offline fills carry the moment the login
 * was read, with nothing on them to say so, and a run already going then opens its session about the same time.
 */
const LOGIN_READ_MS = 60_000;

/**
 * How many of an item a session can have made by a moment, its goods spread evenly over its run.
 * @param {{start: number, end: number, row: {made: number}}} run
 * @param {number} t
 * @returns {number}
 */
function madeBy({ start, end, row }, t) {
    if (t < start) return 0;
    if (t >= end) return row.made;
    return Math.floor((row.made * (t - start)) / (end - start));
}

/**
 * Where a trade belongs in the order of things. One stamped just after a run began, for more than that run can have
 * made by then, was found by the login the run was opened at: it is read before the run, whichever was saved first.
 * @param {number} t - The trade's stamp
 * @param {number} quantity
 * @param {Array<Object>} runs - The runs that made this item
 * @returns {number}
 */
function tradeTime(t, quantity, runs) {
    const opened = runs
        .filter((run) => t >= run.start && t < run.start + LOGIN_READ_MS && t < run.end && madeBy(run, t) < quantity)
        .map((run) => run.start);
    return Math.min(t, ...opened);
}

/**
 * Match sales to sessions, oldest goods first.
 *
 * A run's goods join the queue as it can have made them, so a sale never takes more than that. What a sale cannot
 * place stays unclaimed.
 *
 * @param {Object} input
 * @param {Array<Object>} input.sessions - Every session of the character, all kinds
 * @param {Array<Object>} input.records - Its trade ledger records
 * @param {Object<string, number>|null} input.ownedNow - What it owns now; null when that is not known
 * @returns {Map<string, Object<string, {made: number, sold: number, coins: number, gone: number, left: number,
 *   heldBefore: number|null}>>} Session id → item → counts; `coins` is after tax, `gone` left without a sale that
 *   could be matched, `heldBefore` is stock that was not from any earlier session (null when it is not known)
 */
export function matchSales({ sessions, records, ownedNow }) {
    const items = new Map();
    const out = new Map();
    for (const session of sessions) {
        const goods = goodsOf(session);
        if (goods.length === 0) continue;
        const rows = {};
        const start = Number(session.startTime) || 0;
        const end = Math.max(start, Number(session.lastActivityTime) || start);
        for (const [hrid, count] of goods) {
            rows[hrid] = { made: count, sold: 0, coins: 0, gone: 0, left: count, heldBefore: null };
            if (!items.has(hrid)) items.set(hrid, { runs: [], trades: [] });
            items.get(hrid).runs.push({ start, end, row: rows[hrid], held: session.promise?.held, queued: 0 });
        }
        out.set(session.id, rows);
    }
    for (const record of records || []) {
        if (record?.enhancementLevel > 0 || !(record?.quantity > 0)) continue;
        items.get(record.itemHrid)?.trades.push(record);
    }

    for (const [hrid, { runs, trades }] of items) {
        runs.sort((a, b) => a.start - b.start);
        const events = [
            ...trades.map((record) => {
                const stamped = Number(record.t) || 0;
                return { t: tradeTime(stamped, record.quantity, runs), stamped, order: 0, record };
            }),
            ...runs.map((run) => ({ t: run.start, stamped: run.start, order: 1, run })),
        ];
        // A trade moved to a run's start goes before it; one stamped at that very moment is part of the same login
        events.sort((a, b) => a.t - b.t || a.order - b.order || a.stamped - b.stamped);

        const lots = [];
        const size = () => lots.reduce((sum, lot) => sum + lot.count, 0);
        const lose = (owner, taken) => {
            if (!owner) return;
            owner.gone += taken;
            owner.left -= taken;
        };
        let open = [...runs];
        const makeUntil = (t, starting = null) => {
            for (const run of open) {
                if (run.start > t) break;
                const more = run === starting ? 0 : madeBy(run, t) - run.queued;
                if (!(more > 0)) continue;
                run.queued += more;
                lots.push({ owner: run.row, count: more });
            }
            open = open.filter((run) => run.queued < run.row.made);
        };
        // The stock before the trades that were read ahead of the next run, and when those were
        let before = null;
        for (const { t, stamped, record, run } of events) {
            makeUntil(t, run);
            if (run) {
                if (run.held) {
                    const held = run.held[hrid] || 0;
                    // Exactly the stock from before those trades: they came after the count, and explain themselves
                    const extra = before?.t === t && held === before.size ? 0 : held - size();
                    if (extra > 0) lots.unshift({ owner: null, count: extra });
                    else if (extra < 0) takeOldest(lots, -extra, lose);
                    run.row.heldBefore = lots.reduce((sum, lot) => sum + (lot.owner ? 0 : lot.count), 0);
                }
                continue;
            }
            if (stamped > t && before?.t !== t) before = { t, size: size() };
            if (record.side === 'buy') {
                lots.push({ owner: null, count: record.quantity });
            } else {
                takeOldest(lots, record.quantity, (owner, taken) => {
                    if (!owner) return;
                    owner.sold += taken;
                    owner.left -= taken;
                    owner.coins += (record.coins * taken) / record.quantity;
                });
            }
        }
        makeUntil(Infinity);
        if (ownedNow) {
            const short = size() - (ownedNow[hrid] || 0);
            if (short > 0) takeOldest(lots, short, lose);
        }
    }
    return out;
}

/**
 * The matches as the history windows list them: parts of one run stand on one row there, and each part was matched
 * on its own, with its own start and its own stock.
 * @param {Map<string, Object>} matches - From {@link matchSales}, by stored session
 * @param {Array<Object>} sessions - The stored sessions of one kind
 * @returns {void}
 */
function joinParts(matches, sessions) {
    for (const row of mergeReloadSplitSessions(sessions)) {
        if (!row.mergedFrom) continue;
        const joined = {};
        for (const id of new Set([row.id, ...row.mergedFrom])) {
            for (const [hrid, part] of Object.entries(matches.get(id) || {})) {
                // What was owned before is what the first part that made any found
                const sum = (joined[hrid] ||= {
                    made: 0,
                    sold: 0,
                    coins: 0,
                    gone: 0,
                    left: 0,
                    heldBefore: part.heldBefore,
                });
                for (const field of ['made', 'sold', 'coins', 'gone', 'left']) sum[field] += part[field];
            }
        }
        if (Object.keys(joined).length > 0) matches.set(row.id, joined);
    }
}

/**
 * One kind's stored sessions, through a store let go again: a live-safe one listens for sync pulls until then.
 * @param {string} key
 * @param {string} scope
 * @returns {Promise<Array<Object>|null>} Null when they could not be read, which is not the same as none
 */
async function readSessions(key, scope) {
    const store = createAlchemySessionStore(key, 'AlchemySales');
    try {
        const sessions = (await store.load(scope)) || [];
        return store.wasUnreadable?.(scope) ? null : sessions;
    } finally {
        store.dispose?.();
    }
}

/**
 * Read everything the matching needs for the character on screen, and match it.
 * @returns {Promise<{matches: Map|null, reason: string|null, unread: boolean, paused: boolean}|null>} `matches` null
 *   with the `reason`: 'ledger' when the trade ledger has nothing to read, 'sessions' when a kind of session could not
 *   be read (its sales would go to the others). Null when the character changed meanwhile
 */
export async function loadSessionSales() {
    const without = (reason) => ({ matches: null, reason, unread: false, paused: false });
    const ledger = tradeLedgerStore();
    if (!ledger?.isReady?.()) return without('ledger');
    const charId = dataManager.getCurrentCharacterId();
    const scope = charId ? String(charId) : NO_CHARACTER;
    const lists = await Promise.all(STORE_KEYS.map((key) => readSessions(key, scope)));
    if (dataManager.getCurrentCharacterId() !== charId) return null;
    if (!ledger.isReady()) return without('ledger');
    if (lists.includes(null)) return without('sessions');
    const sessions = lists.flat();
    const hrids = new Set(sessions.flatMap((session) => goodsOf(session).map(([hrid]) => hrid)));
    const matches = matchSales({ sessions, records: ledger.getRecords(), ownedNow: ownedCounts(hrids) });
    for (const list of lists) joinParts(matches, list);
    return {
        matches,
        reason: null,
        unread: Boolean(ledger.hasUnreadRecords?.()),
        paused: ledger.isInitialized === false,
    };
}

export default { matchSales, loadSessionSales, goodsOf };
