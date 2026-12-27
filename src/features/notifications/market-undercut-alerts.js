/**
 * Market Undercut Alerts
 *
 * Says so when a sell listing of yours is no longer the best ask — someone has
 * posted cheaper, and your listing sits behind theirs until you reprice — and
 * symmetrically when a buy order of yours is no longer the best bid.
 *
 * ## Where the comparison comes from
 *
 * Your side is the game's own `myMarketListings`, kept current by the data
 * manager on every `market_listings_updated`; only listings the server calls
 * active are compared, because a filled or cancelled listing has no price to
 * defend. The market's side is the freshest of two figures: the marketplace API
 * cache — the API snapshot patched by any order book you have opened since — and,
 * when the price history panel is on, the newest sighting of the item in the
 * pooled Mooket dataset. That second source is what makes the alert work
 * passively: the game's `marketplace.json` refreshes only about once an hour, so
 * for an item you have not opened its snapshot is usually older than the fifteen
 * minutes a figure is allowed to be and still count — the undercut is real but
 * unprovable, and the alert stays silent. A Mooket sighting is typically minutes
 * old, so it clears that bar.
 *
 * Every message carries the true age of whichever figure it used, a figure older
 * than the fifteen-minute window proves nothing and fires nothing, and an item
 * neither source can price is unknown rather than undercut.
 *
 * ## Repeats
 *
 * One armed bit per listing (the `listingBeaten` predicate) makes each undercut
 * one event: the bit disarms on the first announcement and re-arms only when
 * the situation resolves — you reprice, or the undercutter's stock sells out
 * and your price is best again — or when you edit the listing, which resets its
 * state entirely. The event key carries the listing id, so the service's
 * cooldown throttles each listing separately and a noisy market cannot spend
 * one listing's silence on another's news.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import connectionState from '../../core/connection-state.js';
import marketAPI from '../../api/marketplace.js';
import marketHistoryAPI from '../market/mooket/market-history-api.js';
import { freshestSighting } from '../market/mooket/market-history-data.js';
import notificationService from './notification-service.js';
import { beatenByOwnListing, listingBeaten } from './notification-predicates.js';
import { formatKMB3Digits, formatRelativeTime } from '../../utils/formatters.js';
import { clampToBand } from '../../utils/market-values.js';
import { runPool } from '../../utils/async-pool.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';

/** Master switch; nothing below it is consulted while this is off */
export const MASTER_SETTING = 'notifications_marketListingUndercut';

/** The overbid table is a second consumer of the same figures; it needs them gathered, not the toasts */
const PANEL_SETTING = 'market_overbidPanel';

/**
 * Whether anything wants the price observations kept: the notification, or the overbid table.
 * Delivering a notification stays gated on {@link MASTER_SETTING} alone.
 * @returns {boolean}
 */
export function observationsWanted() {
    return Boolean(config.getSetting(MASTER_SETTING) || config.getSetting(PANEL_SETTING));
}

/** Reading the pooled dataset is what authorises the fresher Mooket lookups */
const POOLED_HISTORY_SETTING = 'market_pooledHistory';

/** The status HRID the server puts on a listing that is still on the board */
const ACTIVE_STATUS = '/market_listing_status/active';

/** Kept low so refreshing a long listing list does not burst the third-party server */
const MOOKET_CONCURRENCY = 4;

/**
 * How long a listing of yours that left the board is remembered. A market figure read before it left can show
 * it as the best price; the overbid table reads such figures for up to an hour or so past the alert's window.
 */
const DEPARTED_KEEP_MS = 2 * 60 * 60 * 1000;

/**
 * The band clamp `marketAPI.getPrice` puts the game's figures through when asked for a quote, so a listing's raw
 * price can be compared with them. Both pass prices through while the game has its price ranges off.
 * @param {number} price - A raw listing price
 * @param {string} itemHrid - Item
 * @param {number} enhancementLevel - Enhancement level
 * @returns {number|null}
 */
function bandClamp(price, itemHrid, enhancementLevel) {
    return clampToBand(price, itemHrid, enhancementLevel, { foreign: marketAPI.liveSourced });
}

class MarketUndercutAlerts {
    constructor() {
        /** listingId → {armed, price, generation, itemHrid, level, isSell}; price so an edit is a fresh start */
        this.listingStates = new Map();
        /** `listingId@price` → {itemHrid, level, isSell, price, at}: your prices that left the board, and when */
        this.departedListings = new Map();
        /** `itemHrid:level` → {ask, bid, timestamp}; the newest Mooket sighting held */
        this.mooketObservations = new Map();
        this.unregisterHandlers = [];
        this.characterSwitchingHandler = null;
        /** Holds the optional pooled-history refresh interval so cleanup can clear it */
        this.timers = createTimerRegistry();
        /** True while a Mooket refresh is in flight, so an overlapping tick is skipped */
        this.mooketRefreshInFlight = false;
        /** Invalidates pending refreshes when the feature or character is torn down */
        this.refreshGeneration = 0;
        /** Whether the listeners and the refresh timer are already up */
        this.isInitialized = false;
    }

    /**
     * Start watching listings and prices.
     * @returns {Promise<void>}
     */
    async initialize() {
        // The feature registry retries features that failed to start. A second
        // run here would add a second handler pair, a second 15-minute pooled-history refresh
        // timer, and a second stream of third-party Mooket requests — the last
        // of which is somebody else's rate limit being spent twice over.
        if (this.isInitialized) {
            return;
        }

        if (!observationsWanted()) {
            return;
        }

        this.isInitialized = true;

        const handler = () => {
            try {
                this.check();
            } catch (error) {
                console.error('[MarketUndercutAlerts] Checking listings failed:', error);
            }
        };

        // Both halves of the comparison can move: the listings on a market
        // message, the prices on an API refresh or an opened order book
        dataManager.on('character_initialized', handler);
        dataManager.on('market_listings_updated', handler);
        this.unregisterHandlers.push(() => {
            dataManager.off('character_initialized', handler);
            dataManager.off('market_listings_updated', handler);
        });

        // An undercut held back while offline (see evaluateListing) is re-evaluated on the reconnect's
        // character_initialized. Not on connection-state's 'reconnected', which fires before data-manager installs the
        // new listings: a listing filled during the drop was announced as undercut
        marketAPI.on(handler);
        this.unregisterHandlers.push(() => marketAPI.off(handler));

        this.characterSwitchingHandler = () => {
            this.disable();
        };
        dataManager.on('character_switching', this.characterSwitchingHandler);

        this.startActiveRefresh();
        // Seed the Mooket figures now rather than waiting a whole cache window,
        // so an item already undercut at login can be caught on the first look
        this.refreshMooketObservations();
    }

    /**
     * Refresh the optional pooled-history observations on their cache cadence.
     *
     * The always-on base snapshot refresh belongs to MarketAPI itself. Keeping a
     * second fetch timer here would make enabling this optional alert duplicate
     * cache checks and listener notifications. This timer only owns the pooled
     * history source that the alert conditionally enables.
     */
    startActiveRefresh() {
        const intervalId = setInterval(() => {
            this.refreshMooketObservations();
        }, marketAPI.CACHE_DURATION);
        this.timers.registerInterval(intervalId, 'marketUndercutAlerts:pooledHistory');
    }

    /**
     * Pull each active listing's newest Mooket sighting into the local cache.
     *
     * Only when the price history panel is on — that switch is what authorises
     * talking to the third-party pool at all. The lookups are the same cache in
     * front of the same server the history chart uses (a five-minute TTL), so a
     * fifteen-minute tick mostly reuses what is already held; the point is a price
     * fresh enough to clear the fifteen-minute evidence bar the game's hourly
     * snapshot cannot. Skips its own overlapping ticks, and re-runs the check once
     * with whatever it learned.
     *
     * @returns {Promise<void>}
     */
    async refreshMooketObservations() {
        if (!observationsWanted()) return;
        if (!config.getSetting(POOLED_HISTORY_SETTING)) return;
        if (this.mooketRefreshInFlight) return;

        const items = this.distinctActiveItems();
        if (!items.length) return;

        const generation = this.refreshGeneration;
        const isCurrent = () =>
            generation === this.refreshGeneration && observationsWanted() && config.getSetting(POOLED_HISTORY_SETTING);
        this.mooketRefreshInFlight = true;
        let learned = false;
        try {
            await runPool(items, MOOKET_CONCURRENCY, async (item) => {
                if (!isCurrent()) return;
                try {
                    const rows = await marketHistoryAPI.fetchHistory(item.itemHrid, item.enhancementLevel, 1, {
                        volume: false,
                    });
                    if (!isCurrent()) return;
                    const sighting = freshestSighting(rows);
                    if (!sighting || (sighting.ask === null && sighting.bid === null)) return;
                    this.mooketObservations.set(`${item.itemHrid}:${item.enhancementLevel}`, {
                        ask: sighting.ask,
                        bid: sighting.bid,
                        timestamp: sighting.time,
                    });
                    learned = true;
                } catch (error) {
                    console.error('[MarketUndercutAlerts] Mooket lookup failed:', item.itemHrid, error);
                }
            });
        } finally {
            // A newer session may already have started its own refresh.
            if (generation === this.refreshGeneration) this.mooketRefreshInFlight = false;
        }

        if (learned && isCurrent()) this.check();
    }

    /**
     * The distinct items behind your active listings.
     * @returns {Array<{itemHrid: string, enhancementLevel: number}>}
     */
    distinctActiveItems() {
        const byKey = new Map();
        for (const listing of dataManager.getMarketListings()) {
            if (listing?.status !== ACTIVE_STATUS || !listing.itemHrid) continue;
            const enhancementLevel = listing.enhancementLevel || 0;
            const key = `${listing.itemHrid}:${enhancementLevel}`;
            if (!byKey.has(key)) byKey.set(key, { itemHrid: listing.itemHrid, enhancementLevel });
        }
        return [...byKey.values()];
    }

    /**
     * The freshest dated figure for the one side of an item that matters, across
     * both sources.
     *
     * A sell listing is defended against the best ask, a buy order against the
     * best bid, so only that side is considered — and a source that does not quote
     * it (an empty book, a Mooket sighting with no bids) contributes nothing even
     * when it is the newest. Of the sources that do quote the side, the newest
     * wins, carrying its own true timestamp so the message's age stays honest.
     *
     * The game figure mirrors `getPrice`'s own choice between the API snapshot and
     * a fresher order-book patch, to recover the right timestamp for it. The
     * Mooket figure is the last sighting {@link refreshMooketObservations} pulled.
     *
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level
     * @param {boolean} isSell - Sell listing (best ask) rather than buy order (best bid)
     * @returns {{price: number, timestamp: number, clamped: boolean}|null} The figure, when it was true, and
     *   whether it went through the band clamp (the game's figures do; a pooled Mooket sighting is raw)
     */
    sideObservation(itemHrid, enhancementLevel, isSell) {
        const candidates = [];

        // The order on the board, not a value: held to past trades, a rival far below would read as one you beat
        const price = marketAPI.getPrice(itemHrid, enhancementLevel, { quote: true });
        if (price) {
            const patch = marketAPI.pricePatchs?.[`${itemHrid}:${enhancementLevel}`];
            const usedPatch =
                !!patch && typeof patch.timestamp === 'number' && patch.timestamp > marketAPI.lastFetchTimestamp;
            const timestamp = usedPatch ? patch.timestamp : marketAPI.lastFetchTimestamp;
            const sidePrice = isSell ? price.ask : price.bid;
            if (Number.isFinite(timestamp) && Number.isFinite(sidePrice)) {
                candidates.push({ price: sidePrice, timestamp, clamped: true });
            }
        }

        const mooket = this.mooketObservations.get(`${itemHrid}:${enhancementLevel}`);
        if (mooket) {
            const sidePrice = isSell ? mooket.ask : mooket.bid;
            if (Number.isFinite(mooket.timestamp) && Number.isFinite(sidePrice)) {
                candidates.push({ price: sidePrice, timestamp: mooket.timestamp, clamped: false });
            }
        }

        // A figure read before one of your listings left the board, at that listing's price, is that listing
        const level = enhancementLevel || 0;
        const ownBeforeLeaving = (candidate) =>
            [...this.departedListings.values()].some(
                (gone) =>
                    gone.itemHrid === itemHrid &&
                    gone.level === level &&
                    gone.isSell === isSell &&
                    candidate.timestamp < gone.at &&
                    (gone.price === candidate.price ||
                        (candidate.clamped && bandClamp(gone.price, itemHrid, level) === candidate.price))
            );
        const usable = this.departedListings.size ? candidates.filter((c) => !ownBeforeLeaving(c)) : candidates;

        if (!usable.length) return null;
        return usable.reduce((freshest, candidate) =>
            candidate.timestamp > freshest.timestamp ? candidate : freshest
        );
    }

    /**
     * Compare every active listing against the market, and say what changed.
     * The per-listing state is kept current even while notifications are off (the overbid table can be the only
     * consumer); only the delivery is gated on {@link MASTER_SETTING}.
     */
    check() {
        const listings = dataManager.getMarketListings().filter((listing) => listing?.status === ACTIVE_STATUS);
        const current = new Map();
        for (const listing of listings) {
            if (listing.id === undefined || listing.id === null) continue;
            current.set(listing.id, listing);
        }

        // Before anything is judged: a listing that left the board (filled, cancelled, expired) takes its state
        // with it, since the id will never be seen again, and a repriced one leaves its old price behind. Either
        // price is kept a while, because a market figure read before the change can still show it, and that is
        // your own order, not a rival's
        const now = Date.now();
        for (const [id, state] of this.listingStates) {
            const still = current.get(id);
            if (still && still.price === state.price) continue;
            if (!still) this.listingStates.delete(id);
            if (state.itemHrid && Number.isFinite(state.price)) {
                this.departedListings.set(`${id}@${state.price}`, {
                    itemHrid: state.itemHrid,
                    level: state.level,
                    isSell: state.isSell,
                    price: state.price,
                    at: now,
                });
            }
        }
        for (const [key, gone] of this.departedListings) {
            if (now - gone.at > DEPARTED_KEEP_MS) this.departedListings.delete(key);
        }

        for (const listing of current.values()) this.evaluateListing(listing, listings);
    }

    /**
     * Run one listing through the predicate and announce a firing.
     * @param {Object} listing - An active listing from `myMarketListings`
     * @param {Object[]} [active] - Every active listing, so a price that is your own order is not news
     */
    evaluateListing(listing, active = [listing]) {
        let state = this.listingStates.get(listing.id);
        if (!state || state.price !== listing.price) {
            // New to us, or repriced — either way the player has acted since
            // anything was last said, so a fresh undercut is fresh news. The
            // generation counter is folded into the notification's event key
            // below: the service's own cooldown is keyed on that string, and
            // without a change to it a reprice made seconds after an undercut
            // alert — chasing a falling market down — would raise `armed`
            // back to true only for the service's ten-minute cooldown on the
            // unchanged listing id to eat the very notification `armed` was
            // just reset to allow.
            const generation = (state?.generation || 0) + 1;
            state = {
                armed: true,
                price: listing.price,
                generation,
                itemHrid: listing.itemHrid,
                level: listing.enhancementLevel || 0,
                isSell: listing.isSell === true,
            };
            this.listingStates.set(listing.id, state);
        }

        const observation = this.sideObservation(
            listing.itemHrid,
            listing.enhancementLevel || 0,
            listing.isSell === true
        );
        const bestPrice = observation ? observation.price : null;
        const priceAgeMs = observation ? Date.now() - observation.timestamp : null;

        // The figure is your own order (another listing of yours, or this one read back at the band's edge):
        // nobody has undercut you, so it is a competitive reading, the way the overbid table settles it
        // Clamped matching only for a figure that went through the clamp: a raw sighting at the band's edge is a
        // real rival's price, not your own listing read back
        const clamp = observation?.clamped === true ? bandClamp : undefined;
        if (bestPrice !== null && beatenByOwnListing(listing, active, bestPrice, clamp)) {
            state.armed = true;
            return;
        }

        const { fire, armed } = listingBeaten({
            armed: state.armed,
            isSell: listing.isSell === true,
            listingPrice: listing.price,
            bestPrice,
            priceAgeMs,
            maxPriceAgeMs: marketAPI.CACHE_DURATION,
        });
        if (!fire) {
            state.armed = armed;
            return;
        }

        // The overbid table keeps this running with notifications off. The state must still follow the market, or
        // a listing that recovered and was beaten again meanwhile stays disarmed once notifications come back on
        if (!config.getSetting(MASTER_SETTING)) {
            state.armed = armed;
            return;
        }

        // Offline: say nothing and leave the armed bit alone, so the undercut still true after the reconnect is
        // announced once. The prices were last known before the connection dropped and prove nothing now.
        if (!connectionState.isConnected()) return;

        const result = notificationService.notify(
            `market-undercut-${listing.id}:${state.generation}`,
            this.buildMessage(listing, bestPrice, priceAgeMs),
            {
                title: listing.isSell ? 'Listing undercut' : 'Buy order outbid',
                setting: MASTER_SETTING,
                // Delivery metadata, not a change of mind about what is worth
                // saying: it is what lets a digest read "3 undercuts (Cheese, Milk,
                // Flax)" rather than just counting to three
                subject: this.itemLabel(listing),
            }
        );

        // Disarmed only once the notice actually reached the player. Disarming
        // on every crossing regardless of delivery — no toast host mounted yet,
        // most likely, right after a fresh load — left an undercut that fired
        // into no channel un-retried until the listing resolved and was beaten
        // again, which for a price that never recovers is never.
        if (result?.fired) state.armed = armed;
    }

    /**
     * The item a listing is for, named the way the player sees it.
     * @param {Object} listing - A market listing
     * @returns {string} Item name, carrying the enhancement level when there is one
     */
    itemLabel(listing) {
        const baseName = dataManager.getItemDetails(listing.itemHrid)?.name || listing.itemHrid;
        const level = listing.enhancementLevel || 0;
        return level > 0 ? `${baseName} +${level}` : baseName;
    }

    /**
     * The message, carrying both prices and the age of the market figure.
     *
     * The age is the honesty clause: the figure can be up to fifteen minutes
     * old, and "ask now 274K" without saying *when* would claim a precision the
     * cache does not have.
     *
     * @param {Object} listing - The beaten listing
     * @param {number} bestPrice - The price that beat it
     * @param {number} priceAgeMs - How old that figure is
     * @returns {string} What to tell the player
     */
    buildMessage(listing, bestPrice, priceAgeMs) {
        const itemName = this.itemLabel(listing);
        const age = priceAgeMs < 60000 ? 'as of just now' : `as of ~${formatRelativeTime(priceAgeMs)} ago`;
        const best = formatKMB3Digits(bestPrice);
        const yours = formatKMB3Digits(listing.price);

        if (listing.isSell) {
            return `${itemName} sell listing undercut: ask now ${best} (${age}), your listing ${yours}.`;
        }
        return `${itemName} buy order outbid: bid now ${best} (${age}), your order ${yours}.`;
    }

    /**
     * Cleanup
     */
    disable() {
        this.refreshGeneration += 1;
        if (this.characterSwitchingHandler) {
            dataManager.off('character_switching', this.characterSwitchingHandler);
            this.characterSwitchingHandler = null;
        }

        this.unregisterHandlers.forEach((unregister) => unregister());
        this.unregisterHandlers = [];
        this.listingStates.clear();
        this.departedListings.clear();
        this.mooketObservations.clear();
        this.timers.clearAll();
        this.mooketRefreshInFlight = false;
        this.isInitialized = false;
    }
}

const marketUndercutAlerts = new MarketUndercutAlerts();

export default marketUndercutAlerts;
