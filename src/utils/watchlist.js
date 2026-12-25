/**
 * Watchlist
 *
 * A named set of items, what you hold of each, and what it is worth.
 *
 * The list itself is trivial. Two things about it are not, and they are the
 * reason this is a module with tests rather than a few lines inside a panel.
 *
 * ## Un-ticking a set must not take items another set still wants
 *
 * Items go on the list one at a time, or a whole zone's drop table at once, or a
 * whole chest's contents. Zones share drops — Aqua Planet and Jungle Planet have
 * items in common — so removing one set cannot simply remove everything it
 * contributed. Every row remembers which set put it there, and un-ticking a set
 * **re-homes** any of its rows that another still-enabled set also contains,
 * rather than deleting them. Get that wrong and un-ticking one zone silently
 * empties part of another, which reads as the list losing things at random.
 *
 * Rows added by hand have no set, and nothing automatic ever removes them.
 *
 * ## The vendor price is a floor, not a comparison
 *
 * The market bid can sit below what the vendor pays flat. When it does, the bid
 * is not the item's value — it is a number you would be a fool to accept, and
 * showing it as the value quietly advises the worse of two sales. So the row
 * reports the vendor price and says why. The same applies with more force to an
 * item that has no market at all: a bid of zero is the absence of a price, not a
 * value of nothing.
 *
 * ## An enhancement level is part of which item this is
 *
 * A drop table is +0s and a row put on by hand from the upgrade advisor may not
 * be: "Cheese Sword +5" is a different thing to buy, at a different price, from
 * the +0 of the same name. So a row may carry an `enhancementLevel`, and that
 * level is part of its identity — `watchlistKey` — rather than a label on it.
 * Without that, tracking the +5 of something already on the list at +0 does
 * nothing at all, and the row goes on quoting the +0 price for a target it is
 * not about.
 *
 * A row with no level, which is every row a set ever added and every row written
 * before this existed, keys as the bare hrid. That is what keeps the old stored
 * shape, the set algebra and the inventory dot all working unchanged.
 *
 * The model is NTally's, from MWI Combat Suite by Frotty (MIT) — see
 * `third-party/mwi-combat-suite/` and `docs/THIRD-PARTY-LICENSES.md`. The code is
 * Toolasha's own.
 */

import { serverNow } from '../core/server-clock.js';
import { pruneTombstones, tombstoneStamp, unionTombstones } from './deletion-tombstones.js';
import { registerSyncMerge } from './sync-merge-registry.js';
import { otherBeltHrid } from './talisman-belt-aliases.js';

/**
 * The unscoped key the list lives under; the real key carries the character id.
 *
 * Here rather than in the panel because the sync-merge registration below needs
 * it, and this module is the one the `ui` bundle can reach without dragging the
 * panel — and its DOM, its observers and its module-scope storage read — along
 * with it (`scripts/check-bundle-sharing.mjs` is what enforces that).
 */
export const WATCHLIST_KEY = 'watchlist';

/**
 * What tells one row from another.
 *
 * A +0 keys as the bare hrid, deliberately: every row that predates enhancement
 * levels is a +0, and a scheme that suffixed them all would make each one a new
 * row the next time anything compared keys.
 *
 * @param {string} hrid - The item
 * @param {number} [enhancementLevel] - Which enhancement of it
 * @returns {string} The row's identity
 */
export function watchlistKey(hrid, enhancementLevel = 0) {
    const level = Number(enhancementLevel) || 0;
    return level > 0 ? `${hrid}::${level}` : String(hrid);
}

/**
 * One row's identity.
 * @param {Object} entry - A row
 * @returns {string} From `watchlistKey`
 */
export function entryKey(entry) {
    return watchlistKey(entry?.hrid, entry?.enhancementLevel);
}

/** Most removals the list remembers (see `utils/deletion-tombstones.js`): a cleared list of a few hundred rows fits */
export const MAX_WATCHLIST_TOMBSTONES = 1000;

/**
 * The tombstone id of a ticked set: `zones:<id>` or `chests:<id>`. A row's is its {@link entryKey}, an item
 * hrid, which starts with `/` and so never collides with these.
 * @param {string} kind - `zones` or `chests`
 * @param {string} id - Which set
 * @returns {string} The tombstone id
 */
export function setTombstoneKey(kind, id) {
    return `${kind}:${id}`;
}

/** The set kinds a list ticks */
const SET_KINDS = ['zones', 'chests'];

/**
 * When a row or a tick was put on, or 0 when it does not say: rows and ticks written before tombstones
 * existed, or by an older build, carry no stamp (a tick is `true`).
 * @param {*} at - `addedAt`, or a tick's value
 * @returns {number} The stamp
 */
function liveStamp(at) {
    return tombstoneStamp(at) ?? 0;
}

/**
 * Two devices' watchlists as one.
 *
 * The list is a collection built a tick at a time — an item added on the phone
 * and a zone's drop table ticked on the desktop are two halves of one list, and
 * a whole-key sync write keeps whichever half the payload happened to carry. So
 * the union, keyed by {@link entryKey} rather than by hrid: the +0 and the +5 of
 * one item are two rows about two different purchases, and folding them
 * together would drop whichever was read second. That identity was re-keyed
 * when enhancement levels arrived, and a row with no level keys as the bare
 * hrid — which is every row a set ever added and every row written before that,
 * so a merge across an old device and a new one lines them up unchanged.
 *
 * The ticked-set maps (`zones`, `chests`) union by set key, and the display
 * preferences (`sortBy`, `direction`) are a setting rather than a collection:
 * one side has to win and the incoming copy does, on the registry's
 * `(local, incoming)` convention.
 *
 * **A removal is a tombstone.** `removed` maps a row's key, or a set's
 * {@link setTombstoneKey}, to when it was taken off. Without it a removal came
 * back from the union, with one device: every push folds this device's list with
 * its own earlier upload, which still has the row. A tombstone removes the same
 * key from the other side when it is later than that row's `addedAt` (or the
 * tick's stamp); a row or tick with no stamp loses to any tombstone, since it was
 * put on before the removal could have been recorded. One put back after the
 * removal carries a later stamp and stays, and the tombstone goes.
 *
 * A record that holds a row and its own tombstone at once was written by an
 * older build that put the row back: the row stands, against that removal from
 * either copy (see `readSide`). Tombstones are held to
 * {@link MAX_WATCHLIST_TOMBSTONES} and an age window by their own stamps, so the
 * fold reads no clock and `merge(L, L)` is `L`.
 *
 * An older build keeps the `removed` field (it spreads both copies) but writes no
 * tombstones and unions rows back, so a removal made there can still come back.
 *
 * @param {Object|*} local - This device's stored list
 * @param {Object|*} incoming - The downloaded list
 * @returns {Object} The union, `removed` only when it holds anything
 */
export function mergeWatchlists(local, incoming) {
    const theirs = local && typeof local === 'object' ? local : {};
    const ours = incoming && typeof incoming === 'object' ? incoming : {};
    const mine = readSide(theirs);
    const other = readSide(ours);

    const entries = [];
    const seen = new Map();
    for (const entry of [...mine.rows, ...other.rows]) {
        const key = entryKey(entry);
        const at = seen.get(key);
        if (at === undefined) {
            seen.set(key, entries.length);
            entries.push(entry);
            continue;
        }
        // The incoming row, keeping the later of the two stamps: a row put back here must not lose its stamp
        // to the gist's older copy, or a stale tombstone could take it out later
        const stamp = Math.max(liveStamp(entries[at].addedAt), liveStamp(entry.addedAt));
        entries[at] = stamp > liveStamp(entry.addedAt) ? { ...entry, addedAt: stamp } : entry;
    }

    const sets = {};
    for (const kind of SET_KINDS) {
        const held = mine.ticks[kind];
        const arrived = other.ticks[kind];
        const out = {};
        for (const id of new Set([...Object.keys(held), ...Object.keys(arrived)])) {
            // The later stamp; a tie, or two unstamped ticks, to the incoming copy as before
            if (Object.hasOwn(held, id) && Object.hasOwn(arrived, id)) {
                out[id] = liveStamp(held[id]) > liveStamp(arrived[id]) ? held[id] : arrived[id];
            } else out[id] = Object.hasOwn(arrived, id) ? arrived[id] : held[id];
        }
        sets[kind] = out;
    }

    // Every live key's stamp, so a tombstone it outdates is dropped before the bound is applied: one that
    // will not stand must not push out one that would
    const live = new Map();
    for (const entry of entries) live.set(entryKey(entry), liveStamp(entry.addedAt));
    for (const kind of SET_KINDS) {
        for (const [id, value] of Object.entries(sets[kind])) live.set(setTombstoneKey(kind, id), liveStamp(value));
    }
    const standing = unionTombstones(mine.tombstones, other.tombstones);
    for (const [key, at] of Object.entries(standing)) {
        if (live.has(key) && !(at > live.get(key))) delete standing[key];
    }
    const tombstones = pruneTombstones(standing, { cap: MAX_WATCHLIST_TOMBSTONES });

    for (const kind of SET_KINDS) {
        for (const id of Object.keys(sets[kind])) {
            if (Object.hasOwn(tombstones, setTombstoneKey(kind, id))) delete sets[kind][id];
        }
    }
    const kept = entries.filter((entry) => !Object.hasOwn(tombstones, entryKey(entry)));
    const merged = { ...theirs, ...ours, entries: kept, ...sets };
    if (Object.keys(tombstones).length > 0) merged.removed = tombstones;
    else delete merged.removed;
    return merged;
}

/**
 * One copy's rows, ticks and tombstones, as the fold reads them.
 *
 * A copy that holds a row (or a tick) and a tombstone for it at once was written by an older build that put
 * it back after the removal: it keeps no stamps, but it kept the `removed` field. That row is read as put on
 * at the removal's stamp, so it stands against that removal from any copy (a tie goes to the row) and falls
 * only to a later one; the tombstone itself goes.
 * @param {Object} side - A stored list
 * @returns {{rows: Array<Object>, ticks: Object<string, Object>, tombstones: Object<string, number>}} The copy
 */
function readSide(side) {
    const own = unionTombstones(side.removed, null);
    const rows = (Array.isArray(side.entries) ? side.entries : [])
        .filter((entry) => entry?.hrid)
        .map((entry) => {
            const at = own[entryKey(entry)];
            return at > liveStamp(entry.addedAt) ? { ...entry, addedAt: at } : entry;
        });
    const ticks = {};
    for (const kind of SET_KINDS) {
        const held = side[kind] && typeof side[kind] === 'object' ? side[kind] : {};
        ticks[kind] = {};
        for (const [id, value] of Object.entries(held)) {
            const at = own[setTombstoneKey(kind, id)];
            ticks[kind][id] = at > liveStamp(value) ? at : value;
        }
    }
    for (const entry of rows) delete own[entryKey(entry)];
    for (const kind of SET_KINDS) for (const id of Object.keys(ticks[kind])) delete own[setTombstoneKey(kind, id)];
    return { rows, ticks, tombstones: own };
}

/**
 * A list in the form a fold of it with itself gives: tombstones bounded, none for a key it holds. A writer
 * stores this, so that a merge with its own earlier upload hands back exactly what it stored.
 * @param {Object} list - A watchlist record
 * @returns {Object} The settled record
 */
export function settleWatchlist(list) {
    return mergeWatchlists(list, list);
}

/**
 * Record removals: each key's tombstone stamped `now`.
 * @param {Object<string, number>|undefined} removed - The list's tombstones
 * @param {Iterable<string>} keys - Row keys or {@link setTombstoneKey}s taken off
 * @param {number} [now] - When
 * @returns {Object<string, number>} A new tombstone map
 */
export function withRemovals(removed, keys, now = serverNow()) {
    const out = { ...(removed && typeof removed === 'object' ? removed : {}) };
    for (const key of keys) out[key] = now;
    return out;
}

/**
 * Forget removals of keys put back on.
 * @param {Object<string, number>|undefined} removed - The list's tombstones
 * @param {Iterable<string>} keys - Row keys or {@link setTombstoneKey}s put back
 * @returns {Object<string, number>} A new tombstone map
 */
export function withoutRemovals(removed, keys) {
    const out = { ...(removed && typeof removed === 'object' ? removed : {}) };
    for (const key of keys) delete out[key];
    return out;
}

/*
 * Registered so a cross-device sync PULL combines the list instead of
 * overwriting it. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: 'settings',
    // `watchlist` and `watchlist_<charId>`. The panel's geometry lives under
    // `watchlistPanel`, which carries no underscore and so is not matched.
    base: WATCHLIST_KEY,
    merge: mergeWatchlists,
    label: 'Watchlist',
});

/**
 * Put items on the list under a given set.
 *
 * Items already on the list are left where they are rather than moved, so
 * ticking a second set that shares a drop does not take that row's existing
 * home — which is the thing un-ticking relies on.
 *
 * @param {Array<{hrid: string, name: string, source: string|null}>} entries - The list
 * @param {Array<{hrid: string, name: string, enhancementLevel?: number}>} items - What to add
 * @param {string|null} source - The set adding them, or null when added by hand
 * @param {{addedAt?: number}} [options] - `addedAt` stamps each new row, so a removal recorded before it
 *   (a tombstone, see {@link mergeWatchlists}) cannot take it out
 * @returns {Array<Object>} A new list
 */
export function addToWatchlist(entries, items, source = null, { addedAt } = {}) {
    const known = new Set((entries || []).map(entryKey));
    const added = [];

    for (const item of items || []) {
        if (!item?.hrid) continue;
        const key = entryKey(item);
        if (known.has(key)) continue;
        const level = Number(item.enhancementLevel) || 0;
        // A belt already listed under its name from before the 2026-12-13 rename is the same row
        const alias = otherBeltHrid(item.hrid);
        if (alias && known.has(watchlistKey(alias, level))) continue;
        known.add(key);

        const row = { hrid: item.hrid, name: item.name || item.hrid, source };
        // Only when there is one: a `enhancementLevel: 0` on every row would be
        // a stored-shape change for every list that never asked for one
        if (level > 0) row.enhancementLevel = level;
        if (tombstoneStamp(addedAt) !== null) row.addedAt = addedAt;
        added.push(row);
    }
    return [...(entries || []), ...added];
}

/**
 * Take one item off, whoever put it there.
 *
 * The level is part of what is being removed: taking off the +5 must leave the
 * +0 of the same item where it is, since they are two rows about two purchases.
 *
 * @param {Array<Object>} entries - The list
 * @param {string} hrid - What to remove
 * @param {number} [enhancementLevel] - Which enhancement of it
 * @returns {Array<Object>} A new list
 */
export function removeFromWatchlist(entries, hrid, enhancementLevel = 0) {
    const key = watchlistKey(hrid, enhancementLevel);
    return (entries || []).filter((entry) => entryKey(entry) !== key);
}

/**
 * Un-tick a set, keeping what another still-enabled set also contains.
 *
 * @param {Array<Object>} entries - The list
 * @param {string} source - The set being turned off
 * @param {Array<{id: string, hrids: Iterable<string>}>} stillOn - Sets still enabled, in order
 * @returns {Array<Object>} A new list, with survivors re-homed
 */
export function removeSource(entries, source, stillOn = []) {
    const homes = (stillOn || []).map((set) => ({ id: set.id, hrids: new Set(set.hrids) }));

    return (entries || []).flatMap((entry) => {
        // Added by hand, or by a set that is not the one being turned off
        if (entry.source === null || entry.source === undefined || entry.source !== source) return [entry];

        // First in the given order, so the same list re-homes the same way every
        // time rather than shuffling as sets are toggled
        const home = homes.find((set) => set.hrids.has(entry.hrid));
        return home ? [{ ...entry, source: home.id }] : [];
    });
}

/**
 * The price a row should report, and whether that needs saying out loud.
 *
 * @param {number} bid - Current market bid
 * @param {number} vendor - What the vendor pays flat
 * @returns {{price: number, flag: string|null}} `flag` is `below-vendor`,
 *   `equals-vendor`, `no-market`, or null when the bid stands on its own
 */
export function vendorFloor(bid, vendor) {
    const market = Number(bid) || 0;
    const flat = Number(vendor) || 0;

    if (!(flat > 0)) return { price: market, flag: null };
    // No market at all: the vendor price is the only price, and zero would be a
    // claim that the item is worthless rather than that nobody is buying it
    if (!(market > 0)) return { price: flat, flag: 'no-market' };
    if (market < flat) return { price: flat, flag: 'below-vendor' };
    if (market === flat) return { price: flat, flag: 'equals-vendor' };

    return { price: market, flag: null };
}

/**
 * How many of an item are sitting in your own sell orders.
 *
 * A watchlist that counts only the inventory says you have none of something
 * you have two hundred of — they are just on the market rather than in the bag.
 * That is the difference between "I need to farm this" and "I need to wait", and
 * a collection checklist that cannot tell them apart is worse than no checklist.
 *
 * Unclaimed items from a filled **buy** order count too: they are yours, bought
 * and paid for, and only a click away from the inventory.
 *
 * Keyed by `watchlistKey`, so a listing of the +5 is counted against the +5 row
 * rather than against the +0 of the same name — they are separate books on the
 * market and separate rows here.
 *
 * @param {Array<Object>} listings - The game's `myMarketListings`
 * @returns {Object<string, {listed: number, unclaimed: number}>} By `watchlistKey`
 */
export function listedCounts(listings) {
    const counts = {};
    const bump = (hrid, level, field, amount) => {
        if (!hrid || !(amount > 0)) return;
        const key = watchlistKey(hrid, level);
        counts[key] = counts[key] || { listed: 0, unclaimed: 0 };
        counts[key][field] += amount;
    };

    for (const listing of listings || []) {
        // A listing the game has ended is no longer on the market: whatever it
        // did not sell has moved into `unclaimedItemCount`, so counting the
        // remainder as still listed would count the same items twice
        const ended = listing?.status && listing.status !== '/market_listing_status/active';
        const remaining = ended ? 0 : Math.max(0, (listing?.orderQuantity || 0) - (listing?.filledQuantity || 0));
        // Only a sell order is holding items; a buy order's remainder is coin
        if (listing?.isSell) bump(listing.itemHrid, listing.enhancementLevel, 'listed', remaining);
        bump(listing?.itemHrid, listing?.enhancementLevel, 'unclaimed', listing?.unclaimedItemCount || 0);
    }
    return counts;
}

/**
 * Price and count every row.
 *
 * The lookups are passed in rather than imported, so the awkward parts — the
 * vendor floor, the multiplication, the totals — are testable without a market.
 *
 * @param {Array<Object>} entries - The list
 * @param {Object} lookups - How to resolve a row
 * @param {Function} lookups.quantityOf - `(hrid, enhancementLevel) => number`
 * @param {Function} lookups.pricesFor - `(hrid, enhancementLevel) => {ask, bid, askEstimated, bidEstimated}|null`
 * @param {Function} [lookups.vendorOf] - `(hrid) => number`
 * @param {Function} [lookups.listedOf] - `(hrid, enhancementLevel) => {listed, unclaimed}`
 * @param {Function} [lookups.sellable] - `(hrid) => boolean`, whether the market trades it at all. One it does not
 *   is worth nothing there rather than unpriced. Defaults to true.
 * @param {Function} [lookups.afterTax] - `(price, hrid) => number`, what one unit sold on the
 *   market at `price` actually pays out (item-aware: the cowbell bag's own rate, per-unit floored). The vendor floor and `totalBid` use this net figure, since a
 *   bid is only worth what you keep of it; the vendor sale is untaxed. Defaults to
 *   the identity, which is a gross comparison.
 * @returns {Array<Object>} Rows with `held`, `listed`, `unclaimed`, `quantity`,
 *   `ask`, `bid`, `flag`, `totalAsk`, `totalBid`. `quantity` is everything you
 *   own of the item wherever it is sitting; `held` is only the bag. `askEstimated` and `bidEstimated` are set when
 *   the side shown is the game's market value with no order behind it, so never on a bid the vendor price replaced.
 */
export function valueWatchlist(entries, { quantityOf, pricesFor, vendorOf, listedOf, afterTax, sellable }) {
    return (entries || []).map((entry) => {
        // The level the row is about, which is what it must be counted and
        // priced at — a +5 row quoting the +0 ask is quoting a different item
        const level = Number(entry.enhancementLevel) || 0;
        const held = Number(quantityOf?.(entry.hrid, level)) || 0;
        const market = listedOf?.(entry.hrid, level) || {};
        const listed = Number(market.listed) || 0;
        const unclaimed = Number(market.unclaimed) || 0;
        // Everything you own of it, wherever it happens to be
        const quantity = held + listed + unclaimed;

        const prices = pricesFor?.(entry.hrid, level) || {};
        const ask = Number(prices.ask) || 0;
        // The bid is compared and totalled net of the market tax: a bid between
        // the vendor price and vendor / (1 - tax) pays less than the vendor does
        const grossBid = Number(prices.bid) || 0;
        const netBid = grossBid > 0 && afterTax ? Number(afterTax(grossBid, entry.hrid)) || 0 : grossBid;
        // The vendor takes only +0 items, so an enhanced row has no vendor floor
        const floor = vendorFloor(netBid, level > 0 ? 0 : vendorOf?.(entry.hrid));

        return {
            ...entry,
            held,
            listed,
            unclaimed,
            quantity,
            ask,
            // The unit column keeps showing the market bid itself when it stands;
            // when the vendor wins it shows the vendor price (as before)
            bid: floor.flag ? floor.price : grossBid,
            flag: floor.flag,
            totalAsk: ask * quantity,
            totalBid: floor.price * quantity,
            ...(prices.askEstimated === true && ask > 0 && { askEstimated: true }),
            ...(prices.bidEstimated === true && grossBid > 0 && !floor.flag && { bidEstimated: true }),
            ...(sellable?.(entry.hrid) === false && { unsellable: true }),
        };
    });
}

/**
 * What the whole list is worth.
 * @param {Array<Object>} rows - From `valueWatchlist`
 * @returns {{ask: number, bid: number, items: number, held: number, askMinimum: boolean, bidMinimum: boolean,
 *   askEstimated: boolean, bidEstimated: boolean}}
 *   A side is a minimum when something you hold that the market trades has no price on it, so it added nothing, and
 *   an estimate when something you hold counts at the game's market value
 */
export function watchlistTotals(rows) {
    return (rows || []).reduce(
        (totals, row) => ({
            ask: totals.ask + (row.totalAsk || 0),
            bid: totals.bid + (row.totalBid || 0),
            items: totals.items + 1,
            // How many of the tracked items you actually hold any of, which is
            // the "12 / 30" a collection checklist is for
            held: totals.held + (row.quantity > 0 ? 1 : 0),
            askMinimum: totals.askMinimum || (row.quantity > 0 && !row.unsellable && !(row.totalAsk > 0)),
            bidMinimum: totals.bidMinimum || (row.quantity > 0 && !row.unsellable && !(row.totalBid > 0)),
            askEstimated: totals.askEstimated || (row.quantity > 0 && row.askEstimated === true),
            bidEstimated: totals.bidEstimated || (row.quantity > 0 && row.bidEstimated === true),
        }),
        {
            ask: 0,
            bid: 0,
            items: 0,
            held: 0,
            askMinimum: false,
            bidMinimum: false,
            askEstimated: false,
            bidEstimated: false,
        }
    );
}

/**
 * Order the rows.
 *
 * By value means by what you hold, not by unit price — a stack of one cheap item
 * is not more valuable than a stack of a thousand. Ties break on name so the
 * order is stable rather than dependent on which sets were ticked first.
 *
 * @param {Array<Object>} rows - From `valueWatchlist`
 * @param {string} by - `name` or `value`
 * @param {string} direction - `asc` or `desc`
 * @returns {Array<Object>} A new array
 */
export function sortRows(rows, by = 'name', direction = 'asc') {
    const sign = direction === 'desc' ? -1 : 1;

    return [...(rows || [])].sort((a, b) => {
        if (by === 'value') {
            const difference = (a.totalAsk || 0) - (b.totalAsk || 0);
            if (difference) return sign * difference;
        }
        return sign * String(a.name).localeCompare(String(b.name));
    });
}
