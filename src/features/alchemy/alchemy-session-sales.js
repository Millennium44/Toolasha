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
 * Match sales to sessions, oldest goods first.
 *
 * @param {Object} input
 * @param {Array<Object>} input.sessions - Every session of the character, all kinds
 * @param {Array<Object>} input.records - Its trade ledger records
 * @param {Object<string, number>|null} input.ownedNow - What it owns now; null when that is not known
 * @returns {Map<string, Object<string, {made: number, sold: number, coins: number, gone: number, left: number,
 *   heldBefore: number|null}>>} Session id → item → counts; `coins` is after tax, `gone` left without a recorded sale,
 *   `heldBefore` is stock that was not from any earlier session (null when it is not known)
 */
export function matchSales({ sessions, records, ownedNow }) {
    const events = new Map();
    const add = (hrid, event) => {
        if (!events.has(hrid)) events.set(hrid, []);
        events.get(hrid).push(event);
    };
    const out = new Map();
    for (const session of sessions) {
        const goods = goodsOf(session);
        if (goods.length === 0) continue;
        const rows = {};
        for (const [hrid, count] of goods) {
            rows[hrid] = { made: count, sold: 0, coins: 0, gone: 0, left: count, heldBefore: null };
            add(hrid, { t: Number(session.startTime) || 0, order: 0, row: rows[hrid], held: session.promise?.held });
        }
        out.set(session.id, rows);
    }
    for (const record of records || []) {
        if (!events.has(record?.itemHrid) || record.enhancementLevel > 0 || !(record.quantity > 0)) continue;
        add(record.itemHrid, { t: Number(record.t) || 0, order: 1, record });
    }

    for (const [hrid, list] of events) {
        list.sort((a, b) => a.t - b.t || a.order - b.order);
        const lots = [];
        const size = () => lots.reduce((sum, lot) => sum + lot.count, 0);
        const lose = (owner, taken) => {
            if (!owner) return;
            owner.gone += taken;
            owner.left -= taken;
        };
        for (const { row, held, record } of list) {
            if (row) {
                if (held) {
                    const extra = (held[hrid] || 0) - size();
                    if (extra > 0) lots.unshift({ owner: null, count: extra });
                    else if (extra < 0) takeOldest(lots, -extra, lose);
                    row.heldBefore = lots.reduce((sum, lot) => sum + (lot.owner ? 0 : lot.count), 0);
                }
                lots.push({ owner: row, count: row.made });
            } else if (record.side === 'buy') {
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
        if (ownedNow) {
            const short = size() - (ownedNow[hrid] || 0);
            if (short > 0) takeOldest(lots, short, lose);
        }
    }
    return out;
}

/**
 * Read everything the matching needs for the character on screen, and match it.
 * @returns {Promise<{matches: Map|null, reason: string|null, unread: boolean, paused: boolean}|null>} `matches` null
 *   with the `reason` ('ledger') when the trade ledger has nothing to read; null when the character changed meanwhile
 */
export async function loadSessionSales() {
    const ledger = tradeLedgerStore();
    if (!ledger?.isReady?.()) return { matches: null, reason: 'ledger', unread: false, paused: false };
    const charId = dataManager.getCurrentCharacterId();
    const lists = await Promise.all(
        STORE_KEYS.map(async (key) =>
            mergeReloadSplitSessions(
                await createAlchemySessionStore(key, 'AlchemySales').load(charId ? String(charId) : NO_CHARACTER)
            )
        )
    );
    if (dataManager.getCurrentCharacterId() !== charId) return null;
    if (!ledger.isReady()) return { matches: null, reason: 'ledger', unread: false, paused: false };
    const sessions = lists.flat();
    const hrids = new Set(sessions.flatMap((session) => goodsOf(session).map(([hrid]) => hrid)));
    return {
        matches: matchSales({ sessions, records: ledger.getRecords(), ownedNow: ownedCounts(hrids) }),
        reason: null,
        unread: Boolean(ledger.hasUnreadRecords?.()),
        paused: ledger.isInitialized === false,
    };
}

export default { matchSales, loadSessionSales, goodsOf };
