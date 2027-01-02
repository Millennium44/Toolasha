/**
 * Trade ledger arithmetic — fills from listing diffs, and realized profit from fills.
 *
 * The wire never says "you just sold 40 for 3,920 coins". What it says, via
 * `market_listings_updated`, is the new state of a listing: `filledQuantity`
 * went from 60 to 100. This module owns both halves of turning that into a
 * ledger: diffing successive listing states into fill records, and aggregating
 * those records into per-item and per-week realized profit.
 *
 * Honesty rules, enforced here rather than in the UI:
 * - A fill is only ever a *delta from an observed baseline*. The first sighting
 *   of a listing establishes state; a listing first seen at 60/100 filled
 *   contributes nothing until it moves.
 * - Sell proceeds are always net of the market tax (MARKET_TAX).
 * - Realized profit uses average-cost matching, and only against buys this
 *   ledger recorded. Sells with no recorded cost stay revenue, never profit.
 */

import { MARKET_TAX, COWBELL_BAG_HRID, COWBELL_BAG_TAX, floorPriceAfterTax } from './profit-constants.js';
import { currentBeltHrid, otherBeltHrid } from './talisman-belt-aliases.js';

/**
 * How many fill records are kept per character, oldest-out.
 *
 * Generous on purpose: a record is ~100 bytes, so this is a couple of MB at
 * worst, and an active flipper produces tens of fills a day, not thousands —
 * this is years of history before anything is evicted.
 */
export const LEDGER_RECORD_CAP = 20000;

/** Listing status HRIDs after which a listing can never fill again. */
const TERMINAL_STATUSES = new Set([
    '/market_listing_status/cancelled',
    '/market_listing_status/expired',
    '/market_listing_status/filled',
]);

/**
 * Coins a fill moved, from the taker's side of the tax.
 *
 * Buys spend the full `quantity × price` (the game taxes the seller, not the
 * buyer); sells receive `quantity × price` minus the market tax, rounded to
 * whole coins the way every other net-of-tax figure in this codebase is. Bags
 * of cowbells carry their own, higher tax.
 *
 * @param {boolean} isSell - Which side of the trade this fill is
 * @param {number} quantity - Units filled
 * @param {number} price - Coins per unit on the listing
 * @param {string} [itemHrid] - What was traded, for the item-specific tax rate
 * @returns {number} Coins received (sell, after tax) or spent (buy)
 */
export function fillCoins(isSell, quantity, price, itemHrid = null) {
    const gross = quantity * price;
    const tax = itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
    // The game pays qty * floor(price * (1 - tax)): the tax is floored per unit, not on the whole fill
    return isSell ? quantity * floorPriceAfterTax(price, tax) : gross;
}

/**
 * Coins a buy order got back for filling under its own price.
 *
 * A buy that crosses a cheaper sell offer pays that offer's price, and the game hands the difference back on the
 * listing as `unclaimedCoinCount` (a buy at 584 that took 4 at 574 carries 40). Only a buy holds coins there for
 * that reason in the captures: a cancel sent the unspent coins straight to the inventory. A cancelled or expired
 * order is still left at its limit, in case one ever parks unspent coins there. Read only for a fill counted from
 * zero, where every unit the refund belongs to is in the fill; a refund already collected just reads lower.
 * @param {Object} listing - Wire listing of a buy order
 * @param {number} gross - The fill at the listing's own price
 * @returns {number} Whole coins to take off `gross`; 0 when the field is absent or cannot be a refund of this fill
 */
export function buyRefund(listing, gross) {
    if (TERMINAL_STATUSES.has(listing.status) && listing.status !== '/market_listing_status/filled') return 0;
    const refund = listing.unclaimedCoinCount;
    return Number.isInteger(refund) && refund > 0 && refund < gross ? refund : 0;
}

/**
 * Whether a wire listing carries everything a diff needs.
 * @param {Object} listing - Listing object from `market_listings_updated`
 * @returns {boolean} True when it can be diffed
 */
function isDiffableListing(listing) {
    return Boolean(
        listing &&
        typeof listing.id === 'number' &&
        typeof listing.itemHrid === 'string' &&
        typeof listing.filledQuantity === 'number' &&
        typeof listing.price === 'number'
    );
}

/**
 * Diff a batch of wire listings against the previously observed states,
 * producing fill records and the next state map.
 *
 * The rule, verified against what the game actually sends: one listing object
 * per changed listing, with `filledQuantity` cumulative for the listing's
 * lifetime. So a fill is `filledQuantity - previouslyObserved.filledQuantity`
 * when positive; partial fills are just smaller deltas. A listing with no
 * previous state only establishes a baseline — even if it arrives already
 * partially filled, that history predates the ledger and is not invented.
 *
 * Listings whose status is terminal (cancelled / expired / filled) are diffed
 * one last time — a cancel after a partial fill still reports the fill — and
 * then replaced in the state map by a small `{done}` tombstone. The tombstone
 * is what lets a later event for the same listing (claiming its proceeds sends
 * one) be recognised as already counted; snapshot passes sweep them out along
 * with every other id no longer on the wire, which is what keeps the map
 * bounded.
 *
 * The one no-baseline case that IS recorded: a live (non-snapshot) event whose
 * listing arrives already terminal with fills on it. That is a listing that
 * filled the moment it was placed — priced at the market, the way loot gets
 * dumped — and this tab watched it happen; skipping it left every instant
 * sale out of the ledger. On a snapshot the same shape stays baseline-only,
 * because there it can be history from before the ledger was watching.
 *
 * The same holds for a listing placed and only partly filled at once — the
 * crossing part fills, the rest stays on the book — but a live listing that is
 * still active is only trusted to be new when the caller names it in
 * `changedIds` (the event's own `endMarketListings`). Every open listing gets a
 * baseline from the snapshot pass, so an unknown id the event itself reports
 * changed can only be one placed just now.
 *
 * @param {Object<string, Object>} prevStates - Listing id → last observed
 *   `{filledQuantity, itemHrid, enhancementLevel, price, isSell}` (JSON-safe)
 * @param {Array<Object>} listings - Listing objects from the wire
 * @param {Object} [options] - Diff options
 * @param {number} [options.now] - Timestamp stamped on fills (injectable for tests)
 * @param {boolean} [options.snapshot] - Treat `listings` as the complete set of
 *   open listings: state entries absent from it ended while we were not looking,
 *   and their final fills are unknowable — dropped without inventing anything
 * @param {Set<number|string>} [options.changedIds] - Ids this live event itself reported
 *   changed; an unknown active listing among them counts its fills from zero
 * @returns {{fills: Array<Object>, states: Object<string, Object>, changed: boolean}}
 *   Fill records `{t, itemHrid, enhancementLevel, side, quantity, price, coins,
 *   listingId}`, the next state map, and whether the state map differs from `prevStates`
 */
export function detectFills(prevStates, listings, options = {}) {
    const { now = Date.now(), snapshot = false, changedIds = null } = options;
    const states = { ...(prevStates || {}) };
    const fills = [];
    let changed = false;

    const seenIds = new Set();

    for (const listing of Array.isArray(listings) ? listings : []) {
        if (!isDiffableListing(listing)) {
            continue;
        }

        const key = String(listing.id);
        seenIds.add(key);
        const prev = states[key];

        // Already counted to its end — a claim or a re-send of a terminal
        // listing must not count it again
        if (prev?.done) {
            continue;
        }

        const terminal = TERMINAL_STATUSES.has(listing.status);
        // The baseline, or zero for a listing placed inside this one live event
        // (instantly filled, in full or in part)
        const placedNow = !snapshot && (terminal || Boolean(changedIds?.has(listing.id)));
        const basis = prev ? prev.filledQuantity : placedNow ? 0 : null;

        if (basis !== null && listing.filledQuantity > basis) {
            const quantity = listing.filledQuantity - basis;
            const isSell = Boolean(listing.isSell);
            const coins = fillCoins(isSell, quantity, listing.price, listing.itemHrid);
            fills.push({
                t: now,
                itemHrid: listing.itemHrid,
                enhancementLevel: listing.enhancementLevel || 0,
                side: isSell ? 'sell' : 'buy',
                quantity,
                price: listing.price,
                coins: prev || isSell ? coins : coins - buyRefund(listing, coins),
                listingId: listing.id,
            });
        }

        if (terminal) {
            states[key] = { done: true };
            changed = true;
        } else if (!prev || prev.filledQuantity !== listing.filledQuantity) {
            states[key] = {
                filledQuantity: listing.filledQuantity,
                itemHrid: listing.itemHrid,
                enhancementLevel: listing.enhancementLevel || 0,
                price: listing.price,
                isSell: Boolean(listing.isSell),
            };
            changed = true;
        }
    }

    if (snapshot) {
        for (const key of Object.keys(states)) {
            if (!seenIds.has(key)) {
                delete states[key];
                changed = true;
            }
        }
    }

    return { fills, states, changed };
}

/**
 * Keep the ledger under its cap, oldest-out.
 *
 * Records arrive in time order, so this is normally a cheap slice; the sort is
 * insurance against an imported or hand-edited store.
 *
 * @param {Array<Object>} records - Fill records
 * @param {number} [cap] - Maximum records to keep
 * @returns {Array<Object>} At most `cap` records, oldest dropped first
 */
export function trimLedger(records, cap = LEDGER_RECORD_CAP) {
    const safe = Array.isArray(records) ? [...records] : [];
    if (safe.length <= cap) {
        return safe;
    }
    safe.sort((a, b) => a.t - b.t);
    return safe.slice(safe.length - cap);
}

/**
 * A listing's rows with each trimmed row standing in for the rest of its millisecond: its original, back from another
 * device, and of several copies cut to different counts the highest.
 * @param {Array<Object>} rows - The listing's rows
 * @returns {Array<Object>} `rows` itself when none is trimmed, else the stand-ins, in input order
 */
function standInsOf(rows) {
    const highestTrim = new Map(); // millisecond → its largest trimmed row
    for (const row of rows) {
        if (row.trimmed && !(Number(highestTrim.get(row.t)?.quantity) >= Number(row.quantity))) {
            highestTrim.set(row.t, row);
        }
    }
    if (highestTrim.size === 0) return rows;
    return rows.filter((row) => !highestTrim.has(row.t) || row === highestTrim.get(row.t));
}

/**
 * @param {Array<Object>} rows - Fill records
 * @returns {number} Their units
 */
function unitsOf(rows) {
    return rows.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
}

/**
 * The rows of one over-recorded listing the cut walks through.
 *
 * The stand-ins (see {@link standInsOf}) are counted unless that leaves the listing short of its cap. Short means the
 * trim came from a count now known to be too low, so the originals are the better copy and the trimmed rows give way.
 * The cut stops at the cap either way, so this cannot let a doubling back.
 *
 * Short is only known when every row is in view. Rows the caller cannot promise (`elsewhere`) can never justify a trim,
 * since the fill would be gone if they failed to arrive and the cut only ever shrinks. If they would make up the
 * shortfall, the answer is null: the caller cannot judge this listing and must leave it alone.
 * @param {Array<Object>} rows - The listing's rows
 * @param {number} cap - The listing's final filled quantity
 * @param {Array<Object>} [elsewhere] - More rows of the listing that may or may not end up beside these
 * @returns {Array<Object>|null} The rows to walk, in input order, or null when they cannot be judged yet
 */
function rowsToCut(rows, cap, elsewhere = []) {
    const standIns = standInsOf(rows);
    if (standIns === rows || unitsOf(standIns) >= cap) return standIns;
    if (elsewhere.length > 0 && unitsOf(standInsOf([...rows, ...elsewhere])) >= cap) return null;
    const originals = new Set(rows.filter((row) => !row.trimmed).map((row) => row.t));
    // With no original left, two trims of one fill are still one fill: counted twice, they cut real rows after them
    const highest = new Set(standIns);
    return rows.filter((row) => !row.trimmed || (!originals.has(row.t) && highest.has(row)));
}

/**
 * Cut the fills recorded for a listing down to what the listing actually filled.
 *
 * A listing cannot fill more than its log row says it did, yet a stale baseline (see `mergeStates` in the
 * store) made the same fill be recorded again, at a later time, two to four times over. `caps` names, for
 * listings that have ended, the final `filledQuantity`; a listing whose recorded quantity exceeds it keeps its
 * earliest fills up to the cap and loses the rest. The fill the cap falls inside is trimmed, its coins in
 * proportion, so a price never changes, and carries `trimmed: true`. An untrimmed row at the same millisecond
 * as a trimmed row of its listing is that row's original, back from another device, and is dropped unless the
 * trim leaves the listing short of its cap (see {@link rowsToCut}); two untrimmed rows at one millisecond are both
 * kept, since two real partial fills can land together.
 *
 * Pure, idempotent, and only ever shrinks: a listing at or under its cap, or not named in `caps`, is returned
 * untouched, and the same input folded in again gives the same answer.
 * @param {Array<Object>} records - Fill records
 * @param {Map<number, number>} caps - Listing id → final filled quantity (positive) of an ended listing
 * @param {Map<number, Array<Object>>} [elsewhere] - Listing id → rows outside `records` that may or may not land. They
 *   are never kept, cut or counted against the cap; they only stop a listing being cut (see {@link rowsToCut})
 * @returns {{records: Array<Object>, repairedIds: Set<number>}} The repaired ledger (input order kept for
 *   untouched listings) and the listings that were cut
 */
export function repairOverRecorded(records, caps, elsewhere = null) {
    const list = Array.isArray(records) ? records : [];
    const repairedIds = new Set();
    if (!(caps instanceof Map) || caps.size === 0) return { records: list, repairedIds };

    const byListing = new Map();
    for (const record of list) {
        if (!record || !caps.has(record.listingId)) continue;
        const rows = byListing.get(record.listingId);
        if (rows) rows.push(record);
        else byListing.set(record.listingId, [record]);
    }

    const replaced = new Map(); // listing id → its repaired rows
    for (const [id, rows] of byListing) {
        const cap = caps.get(id);
        const total = rows.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
        if (!(cap > 0) || total <= cap) continue;

        const walk = rowsToCut(rows, cap, elsewhere?.get(id));
        if (!walk) continue;
        const ordered = walk
            .map((row, index) => ({ row, index }))
            .sort((x, y) => x.row.t - y.row.t || x.index - y.index)
            .map((x) => x.row);
        const kept = [];
        let remaining = cap;
        for (const row of ordered) {
            if (remaining <= 0) break;
            const quantity = Number(row.quantity) || 0;
            if (quantity <= 0) continue;
            if (quantity <= remaining) {
                kept.push(row);
                remaining -= quantity;
            } else {
                kept.push({
                    ...row,
                    trimmed: true,
                    quantity: remaining,
                    coins: Math.round(((row.coins || 0) * remaining) / quantity),
                });
                remaining = 0;
            }
        }
        replaced.set(id, kept);
        repairedIds.add(id);
    }
    if (repairedIds.size === 0) return { records: list, repairedIds };

    const out = list.filter((record) => !(record && repairedIds.has(record.listingId)));
    for (const kept of replaced.values()) out.push(...kept);
    out.sort((a, b) => a.t - b.t);
    return { records: out, repairedIds };
}

/**
 * Start of the local week (Monday 00:00) containing `t`.
 * @param {number} t - Timestamp in milliseconds
 * @returns {number} Timestamp of that week's Monday midnight, local time
 */
export function weekStartOf(t) {
    const date = new Date(t);
    date.setHours(0, 0, 0, 0);
    const daysSinceMonday = (date.getDay() + 6) % 7;
    date.setDate(date.getDate() - daysSinceMonday);
    return date.getTime();
}

/**
 * The hrid a grouped belt row exposes: the new name when the item map has it, else the old name when it has that
 * (the live server before the rename ships), else the hrid first seen.
 * @param {string} firstSeen
 * @param {Object|null} itemDetailMap
 * @returns {string}
 */
function exposedHrid(firstSeen, itemDetailMap) {
    const current = currentBeltHrid(firstSeen);
    if (!itemDetailMap) return firstSeen;
    if (itemDetailMap[current]) return current;
    const other = otherBeltHrid(current);
    return other && itemDetailMap[other] ? other : firstSeen;
}

/**
 * Aggregate fill records into per-item and per-week realized figures.
 *
 * Average-cost matching, chronological per item+enhancement: buys grow a pool
 * of quantity and cost; each sell is matched against the pool's current average
 * cost for up to the pooled quantity. The matched slice realizes
 * `netProceeds − averageCost × matched`; any unmatched remainder — the item was
 * never bought through this ledger — is reported as `unmatchedRevenue` and
 * never as profit, because calling untracked cost zero would fake a 100% margin.
 *
 * @param {Array<Object>} records - Fill records from {@link detectFills}
 * @returns {{
 *   items: Array<Object>,
 *   weeks: Array<Object>,
 *   totals: {boughtCoins: number, soldCoinsNet: number, realizedProfit: number, unmatchedRevenue: number}
 * }} `items` sorted by most recent activity; `weeks` sorted most recent first.
 *   Per item: `{itemHrid, enhancementLevel, boughtQty, boughtCoins, avgBuyPrice,
 *   soldQty, soldCoinsNet, avgSellNet, matchedQty, realizedProfit, unmatchedRevenue,
 *   lastActivity}` — `avgBuyPrice`/`avgSellNet` null with no fills on that side,
 *   `realizedProfit` null when no sell was ever matched against a recorded buy.
 *   Per week: `{weekStart, boughtQty, boughtCoins, soldQty, soldCoinsNet,
 *   matchedSellQty, realizedProfit, unmatchedRevenue}` with the same null rule.
 */
export function aggregateLedger(records, itemDetailMap = null) {
    const sorted = (Array.isArray(records) ? records.filter((record) => record && record.itemHrid) : []).sort(
        (a, b) => a.t - b.t
    );

    const items = new Map(); // itemHrid:enhancementLevel -> aggregate + cost pool
    const weeks = new Map(); // weekStart -> aggregate

    const itemFor = (record) => {
        // A belt filled before the 2026-12-13 rename groups with its fills after it, so a buy under the old name
        // is the cost a sell under the new one is matched against
        const key = `${currentBeltHrid(record.itemHrid)}:${record.enhancementLevel || 0}`;
        let item = items.get(key);
        if (!item) {
            item = {
                itemHrid: record.itemHrid, // first seen; the row exposes the name the item map knows (below)
                enhancementLevel: record.enhancementLevel || 0,
                boughtQty: 0,
                boughtCoins: 0,
                soldQty: 0,
                soldCoinsNet: 0,
                matchedQty: 0,
                realizedProfit: 0,
                unmatchedRevenue: 0,
                lastActivity: 0,
                _poolQty: 0,
                _poolCost: 0,
            };
            items.set(key, item);
        }
        return item;
    };

    const weekFor = (record) => {
        const weekStart = weekStartOf(record.t);
        let week = weeks.get(weekStart);
        if (!week) {
            week = {
                weekStart,
                boughtQty: 0,
                boughtCoins: 0,
                soldQty: 0,
                soldCoinsNet: 0,
                matchedSellQty: 0,
                realizedProfit: 0,
                unmatchedRevenue: 0,
            };
            weeks.set(weekStart, week);
        }
        return week;
    };

    for (const record of sorted) {
        const item = itemFor(record);
        const week = weekFor(record);
        const quantity = record.quantity || 0;
        const coins = record.coins || 0;
        item.lastActivity = Math.max(item.lastActivity, record.t);

        if (record.side === 'buy') {
            item.boughtQty += quantity;
            item.boughtCoins += coins;
            item._poolQty += quantity;
            item._poolCost += coins;
            week.boughtQty += quantity;
            week.boughtCoins += coins;
        } else if (record.side === 'sell') {
            item.soldQty += quantity;
            item.soldCoinsNet += coins;
            week.soldQty += quantity;
            week.soldCoinsNet += coins;

            const matched = Math.min(quantity, item._poolQty);
            if (matched > 0) {
                const avgCost = item._poolCost / item._poolQty;
                const costOut = avgCost * matched;
                const matchedProceeds = coins * (matched / quantity);
                const realized = matchedProceeds - costOut;
                item._poolQty -= matched;
                item._poolCost -= costOut;
                item.matchedQty += matched;
                item.realizedProfit += realized;
                week.matchedSellQty += matched;
                week.realizedProfit += realized;
            }
            const unmatchedRevenue = coins * ((quantity - matched) / quantity);
            item.unmatchedRevenue += unmatchedRevenue;
            week.unmatchedRevenue += unmatchedRevenue;
        }
    }

    const totals = { boughtCoins: 0, soldCoinsNet: 0, realizedProfit: 0, unmatchedRevenue: 0 };

    const itemRows = [...items.values()].map((item) => {
        totals.boughtCoins += item.boughtCoins;
        totals.soldCoinsNet += item.soldCoinsNet;
        totals.realizedProfit += item.matchedQty > 0 ? item.realizedProfit : 0;
        totals.unmatchedRevenue += item.unmatchedRevenue;
        return {
            itemHrid: exposedHrid(item.itemHrid, itemDetailMap),
            enhancementLevel: item.enhancementLevel,
            boughtQty: item.boughtQty,
            boughtCoins: item.boughtCoins,
            avgBuyPrice: item.boughtQty > 0 ? item.boughtCoins / item.boughtQty : null,
            soldQty: item.soldQty,
            soldCoinsNet: item.soldCoinsNet,
            avgSellNet: item.soldQty > 0 ? item.soldCoinsNet / item.soldQty : null,
            matchedQty: item.matchedQty,
            realizedProfit: item.matchedQty > 0 ? item.realizedProfit : null,
            unmatchedRevenue: item.unmatchedRevenue,
            lastActivity: item.lastActivity,
        };
    });
    itemRows.sort((a, b) => b.lastActivity - a.lastActivity);

    const weekRows = [...weeks.values()].map((week) => ({
        ...week,
        realizedProfit: week.matchedSellQty > 0 ? week.realizedProfit : null,
    }));
    weekRows.sort((a, b) => b.weekStart - a.weekStart);

    return { items: itemRows, weeks: weekRows, totals };
}
