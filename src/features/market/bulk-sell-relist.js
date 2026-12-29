/**
 * Bulk Sell and the player's own older listings: which of them another seller has gone under, which the new units can
 * join at no cost, what the game's answer to a cancel means, and which units have come back and are not posted again
 * yet.
 *
 * Nothing here sends anything, reads the page or keeps a clock. The assistant passes the listings, the book and the
 * bag count in, and every press stays there.
 */

import { formatWithSeparator } from '../../utils/formatters.js';

const ACTIVE = '/market_listing_status/active';
const CANCELED = '/market_listing_status/cancelled';
const EXPIRED = '/market_listing_status/expired';

/** The rows of one side that an order book shows. A side this long can go on out of sight */
const BOOK_ROWS = 20;

/** How long the units of a listing canceled to be joined are still posted at its price */
const JOIN_HOLD_MS = 5 * 60 * 1000;

const sameId = (a, b) => a !== undefined && a !== null && String(a) === String(b);

/** Units a listing still offers */
const openUnits = (listing) => Math.max(0, (listing.orderQuantity || 0) - (listing.filledQuantity || 0));

/**
 * The player's sell listings of one item at one level that are still on the market.
 * @param {Array<Object>} listings - Listing rows as the game sends them
 * @param {string} itemHrid
 * @param {number} [level=0]
 * @returns {Array<Object>}
 */
export function ownSellListings(listings, itemHrid, level = 0) {
    return (listings || []).filter(
        (listing) =>
            listing?.isSell === true &&
            listing.status === ACTIVE &&
            listing.itemHrid === itemHrid &&
            (listing.enhancementLevel || 0) === level &&
            openUnits(listing) > 0
    );
}

/**
 * Whether one of the player's own listings stands at a price of a book side, alone or beside other sellers.
 * @param {Array<{listingId: number, price: number}>} rows - One side of a book
 * @param {number} price
 * @param {Array<Object>} own - From {@link ownSellListings}
 * @returns {boolean}
 */
export function ownRowAt(rows, price, own) {
    return (
        price > 0 &&
        (rows || []).some((row) => row.price === price && own.some((listing) => sameId(listing.id, row.listingId)))
    );
}

/**
 * The player's listings that another seller is now cheaper than, dearest first. A seller at the same price is not
 * cheaper. A row that does not say whose it is counts for nothing, so it can only cost an offer.
 * @param {Object} from
 * @param {Array<Object>} from.own - From {@link ownSellListings}
 * @param {Object|null} from.book - The order book at the item's level
 * @param {number} from.newPrice - What the step would list at. A listing at or under it gains nothing from a cancel
 * @returns {Array<{id: number, units: number, price: number, cheaper: number}>} `cheaper` is the other seller's price
 */
export function undercutListings({ own, book, newPrice }) {
    const others = (book?.asks || []).filter(
        (row) =>
            row.listingId !== undefined &&
            row.listingId !== null &&
            row.price > 0 &&
            (row.quantity ?? 1) > 0 &&
            !own.some((listing) => sameId(listing.id, row.listingId))
    );
    if (!others.length || !(newPrice > 0)) return [];
    const cheaper = Math.min(...others.map((row) => row.price));
    return own
        .filter((listing) => cheaper < listing.price && newPrice < listing.price)
        .map((listing) => ({ id: listing.id, units: openUnits(listing), price: listing.price, cheaper }))
        .sort((a, b) => b.price - a.price || (a.id > b.id ? 1 : -1));
}

/**
 * The player's listings at exactly the price the step would list at that nobody stands behind: canceling one and
 * posting its units with the new ones takes one slot and costs no place in line.
 *
 * The game sends no order time, only a row's `listingId`. Another seller at the price counts as ahead only when the
 * row comes before the player's own and has the lower id; anything else, a row that does not say whose it is
 * included, counts as behind. Nothing is offered when the book does not show the listing as it stands now, or is cut
 * off at or under its price.
 * @param {Object} from
 * @param {Array<Object>} from.own - From {@link ownSellListings}
 * @param {Object|null} from.book - The order book at the item's level
 * @param {number} from.newPrice - What the step would list at
 * @returns {Array<{id: number, units: number, price: number, join: true}>}
 */
export function joinListings({ own, book, newPrice }) {
    const asks = book?.asks || [];
    if (!(newPrice > 0)) return [];
    // Taken from the book as the game sent it, before any row was left out of it
    const cutAt = book?.cutAt ?? (asks.length >= BOOK_ROWS ? asks[asks.length - 1].price : null);
    if (cutAt !== null && !(cutAt > newPrice)) return [];
    const isOwn = (row) => own.some((listing) => sameId(listing.id, row.listingId));
    return own
        .filter((listing) => {
            if (listing.price !== newPrice) return false;
            const at = asks.findIndex((row) => sameId(row.listingId, listing.id));
            // Not shown, or shown as it was before a sale: the book is older than the listing is now
            if (at < 0 || asks[at].price !== newPrice || asks[at].quantity !== openUnits(listing)) return false;
            const ahead = (row, index) =>
                index < at && row.listingId !== null && Number(row.listingId) < Number(listing.id);
            return asks.every(
                (row, index) => row.price !== newPrice || !((row.quantity ?? 1) > 0) || isOwn(row) || ahead(row, index)
            );
        })
        .map((listing) => ({ id: listing.id, units: openUnits(listing), price: listing.price, join: true }))
        .sort((a, b) => (a.id > b.id ? 1 : -1));
}

/**
 * The character's listing slots. Every listing the game still holds takes one, buys and sold out ones with coins to
 * collect included.
 * @param {number|undefined} cap - `characterInfo.marketListingCap`
 * @param {Array<Object>} listings - Every listing the character has
 * @returns {{cap: number, used: number}|null} Null while the limit is not known
 */
export function listingSlots(cap, listings) {
    if (!Number.isFinite(cap) || cap <= 0) return null;
    return { cap, used: new Set((listings || []).map((listing) => listing?.id)).size };
}

/**
 * What a listing row says about a cancel.
 * @param {Object} row - A row of `market_listings_updated`
 * @returns {{ended: boolean, units: number, toCollect: number}} `units` came back unsold, of which
 *   `toCollect` wait in My Listings
 */
export function readListingRow(row) {
    const toCollect = Math.max(0, row?.unclaimedItemCount || 0);
    if (row?.status === ACTIVE) return { ended: false, units: openUnits(row), toCollect: 0 };
    // Only a canceled listing gives its unsold units back; an expired one only what it says it holds
    const units = row?.status === CANCELED ? Math.max(openUnits(row), toCollect) : 0;
    return { ended: true, units: row?.status === EXPIRED ? toCollect : units, toCollect };
}

/**
 * Canceled sell listings of one item that hold units to collect.
 * @param {Array<Object>} listings
 * @param {string} itemHrid
 * @param {number} [level=0]
 * @returns {Array<{id: number, items: number, units: number, price: number}>}
 */
export function uncollectedListings(listings, itemHrid, level = 0) {
    return (listings || [])
        .filter(
            (row) =>
                row?.isSell === true &&
                row.status === CANCELED &&
                row.itemHrid === itemHrid &&
                (row.enhancementLevel || 0) === level
        )
        .map((row) => ({
            id: row.id,
            items: row.unclaimedItemCount || 0,
            units: readListingRow(row).units,
            price: row.price,
        }))
        .filter((held) => held.items > 0);
}

/**
 * An order book without the rows of listings that are known to be gone.
 * @param {Object|null} book
 * @param {(id: *) => boolean} gone
 * @returns {Object|null} The same object when it holds none of them. A copy of a side that was cut off keeps the
 *   price it was cut at in `cutAt`
 */
export function withoutListings(book, gone) {
    const asks = book?.asks || [];
    if (!asks.some((row) => gone(row.listingId))) return book;
    const cut = asks.length >= BOOK_ROWS ? { cutAt: asks[asks.length - 1].price } : {};
    return { ...cut, ...book, asks: asks.filter((row) => !gone(row.listingId)) };
}

/**
 * The units of canceled listings that are not posted again yet. It outlives the step, so Skip and Stop cannot lose
 * them. What it holds is for what the strip says and offers; how many are sold always comes from the bag.
 *
 * An entry's `stage`: `sent` (canceled, no answer yet), `unanswered` (the wait for one ran out), `uncollected` (they
 * wait in My Listings) or `bag`.
 */
export class CanceledUnits {
    /** @param {(itemHrid: string, level: number) => number} bagCount - Units of an item in the bag now */
    constructor(bagCount) {
        this._bagCount = bagCount;
        this._entries = new Map();
        /** Every listing seen to end, for rows a book still carries */
        this._ended = new Set();
        /** Every sell listing on the market when last looked, with the units it offered and its item */
        this._live = new Map();
    }

    get size() {
        return this._entries.size;
    }

    get(id) {
        return this._entries.get(String(id)) || null;
    }

    /** Whether a listing is known to be off the market */
    ended(id) {
        return this._ended.has(String(id));
    }

    clear() {
        this._entries.clear();
        this._ended.clear();
        this._live.clear();
    }

    /**
     * Keep up with the player's sell listings, of any item: one that sold out, expired or was canceled anywhere has
     * ended, and its row in an older book is not another seller's.
     * @param {Array<Object>} listings - Every listing the character has now
     * @param {Array<Object>} [rows] - Rows the game just sent, some of which the list no longer has
     * @returns {Array<{itemHrid: string, level: number}>} The item of each listing that ended or sold in part since
     *   last looked: an order book from before that is no longer the market's
     */
    follow(listings, rows = []) {
        // Ended without ever having been seen on the market; the others are found below
        const moved = rows.filter((row) => row?.isSell && row.status !== ACTIVE && !this.ended(row.id));
        const live = new Map();
        for (const row of [...rows, ...(listings || [])]) {
            if (!row?.isSell) continue;
            const id = String(row.id);
            if (row.status === ACTIVE && openUnits(row) > 0) {
                if (this.shrank(row)) moved.push(row);
                live.set(id, { units: openUnits(row), itemHrid: row.itemHrid, enhancementLevel: row.enhancementLevel });
            } else {
                live.delete(id);
                this._ended.add(id);
            }
        }
        // Gone with no row to say so, as after a reconnect
        for (const [id, row] of this._live) {
            if (live.has(id)) continue;
            this._ended.add(id);
            moved.push(row);
        }
        for (const id of live.keys()) this._ended.delete(id);
        this._live = live;
        return moved.map(({ itemHrid, enhancementLevel }) => ({ itemHrid, level: enhancementLevel || 0 }));
    }

    /** Whether a row says fewer units are on offer than when last looked: somebody bought, or it has ended */
    shrank(row) {
        const before = this._live.get(String(row?.id))?.units;
        return before !== undefined && (row.status !== ACTIVE || openUnits(row) < before);
    }

    drop(id) {
        this._entries.delete(String(id));
    }

    /**
     * A listing whose cancel is being sent, or that is found canceled.
     * @param {{id: number, itemHrid: string, level: number, name: string, units: number, price: number,
     *   joinedAt?: number}} listing - `joinedAt`: when it was canceled to be posted again at its own price
     * @param {number} [baseline] - The bag before anything of it came back
     * @returns {Object} The entry
     */
    add({ id, itemHrid, level, name, units, price, joinedAt }, baseline = this._bagCount(itemHrid, level)) {
        const entry = { id, itemHrid, level, name, units, price, baseline, stage: 'sent', arrived: false };
        if (joinedAt !== undefined) entry.joinedAt = joinedAt;
        this._entries.set(String(id), entry);
        return entry;
    }

    /**
     * Take in what the game says about a listing here.
     * @param {Object} entry
     * @param {Object} row - The listing's row
     * @returns {boolean} Whether the listing is off the market
     */
    answer(entry, row) {
        // Already in the bag: the same row sent again must not bring back units sold since
        if (entry.stage === 'bag') return true;
        const read = readListingRow(row);
        if (!read.ended) {
            entry.units = read.units;
            return false;
        }
        this._ended.add(String(entry.id));
        entry.units = read.units;
        entry.stage = read.toCollect > 0 ? 'uncollected' : 'bag';
        // Seen now: a sale made later would hide that they ever came
        this.hasArrived(entry);
        if (!entry.units) this.drop(entry.id);
        return true;
    }

    /** A listing that is gone with no row to say how: what came back is what the bag gained */
    vanished(entry) {
        this._ended.add(String(entry.id));
        const gained = this._bagCount(entry.itemHrid, entry.level) - entry.baseline;
        entry.units = Math.min(entry.units, Math.max(0, gained));
        entry.stage = 'bag';
        entry.arrived = true;
        if (!entry.units) this.drop(entry.id);
    }

    /** Whether the units of an entry have been seen in the bag */
    hasArrived(entry) {
        if (!entry.arrived && entry.stage === 'bag') {
            entry.arrived = this._bagCount(entry.itemHrid, entry.level) >= entry.baseline + entry.units;
        }
        return entry.arrived;
    }

    /** @returns {Array<Object>} The entries of one item at one level; those whose units have left the bag go */
    of(itemHrid, level = 0) {
        const mine = [...this._entries.values()].filter(
            (entry) => entry.itemHrid === itemHrid && entry.level === level
        );
        const left = this._bagCount(itemHrid, level);
        return mine.filter((entry) => {
            if (!this.hasArrived(entry) || left > 0) return true;
            this.drop(entry.id);
            return false;
        });
    }

    /**
     * Some of an item was sold: what is left of it is no more than what is left in the bag.
     * @param {string} itemHrid
     * @param {number} level
     * @param {number} left - Units that can still be sold
     */
    sold(itemHrid, level, left) {
        let room = left;
        for (const entry of this.of(itemHrid, level)) {
            if (!this.hasArrived(entry)) {
                // Not in the bag yet: they come on top of what the sale left
                entry.baseline = this._bagCount(itemHrid, level);
                continue;
            }
            entry.units = Math.min(entry.units, room);
            delete entry.joinedAt;
            room -= entry.units;
            if (!entry.units) this.drop(entry.id);
        }
    }

    /**
     * The price the newest join of an item still holds its units to.
     * @param {string} itemHrid
     * @param {number} level
     * @param {number} now - The time, in milliseconds
     * @returns {number} 0 with none, an old one, or one some of whose units have left the bag
     */
    joinPrice(itemHrid, level, now) {
        const joins = this.of(itemHrid, level).filter(
            (entry) => entry.joinedAt !== undefined && (entry.stage === 'sent' || entry.stage === 'bag')
        );
        for (const entry of joins) {
            const gone = this.hasArrived(entry) && this._bagCount(itemHrid, level) < entry.baseline + entry.units;
            if (gone) delete entry.joinedAt;
        }
        const [newest] = joins.filter((entry) => entry.joinedAt !== undefined).sort((a, b) => b.joinedAt - a.joinedAt);
        return newest && now - newest.joinedAt <= JOIN_HOLD_MS ? newest.price : 0;
    }

    /**
     * What there is to say about one item, or about all of them.
     * @param {{itemHrid?: string, level?: number, named?: boolean}} [only] - `named` says which item it is
     * @returns {string[]} Sentences
     */
    lines({ itemHrid, level = 0, named = false } = {}) {
        const keys = new Map();
        for (const entry of this._entries.values()) {
            if (itemHrid !== undefined && (entry.itemHrid !== itemHrid || entry.level !== level)) continue;
            keys.set(`${entry.itemHrid}+${entry.level}`, entry);
        }
        const out = [];
        for (const { itemHrid: hrid, level: at, name } of keys.values()) {
            const what = named ? ` ${name}${at > 0 ? ` +${at}` : ''}` : '';
            const say = (units, rest) => units > 0 && out.push(`${formatWithSeparator(units)}${what} ${rest}`);
            const entries = this.of(hrid, at);
            const total = (list) => list.reduce((sum, entry) => sum + entry.units, 0);
            const inBag = entries.filter((entry) => entry.stage === 'bag');
            const here = total(inBag.filter((entry) => this.hasArrived(entry)));
            say(Math.min(here, this._bagCount(hrid, at)), 'from the old listing are in your inventory.');
            say(
                total(inBag.filter((entry) => !this.hasArrived(entry))),
                'from the old listing are canceled but not in your inventory yet.'
            );
            say(
                total(entries.filter((entry) => entry.stage === 'uncollected')),
                'from the old listing are canceled and wait in My Listings to be collected.'
            );
            say(
                total(entries.filter((entry) => entry.stage === 'sent' || entry.stage === 'unanswered')),
                'on the old listing: the cancel was sent and the game has not answered. Check My Listings.'
            );
        }
        return out;
    }
}
