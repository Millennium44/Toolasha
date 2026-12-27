/**
 * Marketplace Badge Filter
 *
 * Quietens the Marketplace badge in the left sidebar so it only appears when a
 * listing has actually finished.
 *
 * The game badges the sidebar the moment anything is collectable, which
 * includes a buy order that has taken 30 of 200 units and is still working.
 * That order is not waiting on you — collecting the 30 does nothing except stop
 * the badge, and it will be back within the hour. A notification that fires on
 * something you cannot act on teaches you to ignore the notification.
 *
 * "Finished" means nothing more will fill: the order filled completely, or it
 * was cancelled and is holding a refund. Both are things you can close out. An
 * order still working is not, and is what this hides.
 *
 * The badge inside the Marketplace panel — on the My Listings tab — is left
 * alone deliberately. Once you are in the marketplace, knowing there is
 * something to collect is useful; it is only the sidebar nag that isn't.
 *
 * Hiding is a stylesheet, because a rule the game does not know about survives
 * every re-render. Showing a *different number* is not: the badge is the game's
 * own element, and a count printed in a pseudo-element is a bare digit sitting
 * where a styled badge should be. So the digits are rewritten in place and put
 * back whenever React writes its own over them, which leaves the badge exactly
 * the badge — same shape, same color, same position.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import notificationService from '../notifications/notification-service.js';
import { addStyles, removeStyles } from '../../utils/dom.js';
import { formatWithSeparator } from '../../utils/formatters.js';

const STYLE_ID = 'mwi-marketplace-badge-filter';

/** The sidebar item, found by its own icon label rather than by position */
const NAV = '[class*="NavigationBar_nav__"]:has(svg[aria-label="navigationBar.marketplace"])';

/**
 * The badge itself.
 *
 * `NavigationBar_badge__` with the trailing double underscore, which is where
 * the CSS-module hash begins — so this is the whole class name rather than a
 * prefix of it. Without those two characters it also matched the sidebar's
 * other badge-ish elements, and the count was written into both: the
 * Marketplace badge read "2 2". The ocean variant is excluded the way the other
 * badge features do.
 */
const BADGE = `${NAV} [class*="NavigationBar_badge__"]:not([class*="NavigationBar_ocean"])`;
/**
 * The badge, as a class the shared observer can filter on. `_attach` only ever
 * looks at `BADGE` above, and every rebuild of it — whether the badge alone or
 * the whole nav item around it — inserts a node carrying this class.
 * Unfiltered this handler ran for every element inserted anywhere on the page.
 */
export const BADGE_CLASSES = ['NavigationBar_badge__'];

/**
 * The element the number actually lives in.
 *
 * Usually the badge itself, but a badge that wraps its text in a span would put
 * the digits one level down — and writing over the badge instead would throw
 * that span away along with whatever styling it carries. Descends only through
 * only-children, which is as far as "the same box, drawn deeper" goes.
 *
 * @param {HTMLElement} badge - The badge element
 * @returns {HTMLElement} Where to write the count
 */
export function countHolder(badge) {
    let node = badge;
    while (node.childNodes.length === 1 && node.children.length === 1) node = node.children[0];
    return node;
}

/**
 * Whether a listing is done and holding something for you.
 *
 * Exported for tests: the DOM half of this feature cannot be tested here, but
 * the rule deciding when the badge is legitimate is the part worth pinning
 * down.
 *
 * @param {Object} listing - A market listing from the server
 * @returns {boolean} True when it has finished and has something unclaimed
 */
export function isFinishedWithSpoils(listing) {
    if (!listing) return false;

    const unclaimed =
        Math.max(0, Number(listing.unclaimedItemCount) || 0) + Math.max(0, Number(listing.unclaimedCoinCount) || 0);
    if (unclaimed <= 0) return false;

    // A cancelled order is holding a refund and will never fill again, so it is
    // as finished as a filled one
    if (listing.status === '/market_listing_status/cancelled') return true;

    const filled = Math.max(0, Number(listing.filledQuantity) || 0);
    const ordered = Math.max(0, Number(listing.orderQuantity) || 0);
    return ordered > 0 && filled >= ordered;
}

/** How many listings the notification spells out before summing up the rest */
const MAX_LISTING_LINES = 3;

/**
 * One line saying what a finished listing holds, e.g. "Sold 2 Wheat +7 at 5,000 — 9,600 coins to collect".
 *
 * @param {Object} listing - A finished listing (itemHrid, enhancementLevel, isSell, price, orderQuantity, ...)
 * @returns {string} The line
 */
export function describeFinishedListing(listing) {
    const hrid = String(listing.itemHrid || '');
    const name =
        dataManager.getItemDetails?.(hrid)?.name ||
        hrid
            .split('/')
            .pop()
            .split('_')
            .filter(Boolean)
            .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ') ||
        'item';
    const level = Number(listing.enhancementLevel) || 0;
    const item = level > 0 ? `${name} +${level}` : name;

    const ordered = Math.max(0, Number(listing.orderQuantity) || 0);
    const filled = Math.max(0, Number(listing.filledQuantity) || 0);
    const cancelled = listing.status === '/market_listing_status/cancelled';
    const quantity =
        cancelled && filled < ordered
            ? `${formatWithSeparator(filled)} of ${formatWithSeparator(ordered)}`
            : formatWithSeparator(ordered);
    const verb = listing.isSell ? 'Sold' : 'Bought';
    const prefix = cancelled ? 'Cancelled, ' + verb.toLowerCase() : verb;
    // A buy's price is its limit: it fills at the resting asks, and the difference comes back as coins,
    // so it is the most paid per unit, not what was paid
    const limitOnly = !listing.isSell;
    const price =
        Number(listing.price) > 0 ? ` ${limitOnly ? 'for up to' : 'at'} ${formatWithSeparator(listing.price)}` : '';

    const coins = Math.max(0, Number(listing.unclaimedCoinCount) || 0);
    const items = Math.max(0, Number(listing.unclaimedItemCount) || 0);
    let tail = 'ready to collect';
    if (listing.isSell && !cancelled && coins > 0) tail = `${formatWithSeparator(coins)} coins to collect`;
    else if (!listing.isSell && !cancelled && coins > 0)
        tail = `ready to collect, ${formatWithSeparator(coins)} coins back`;
    else if (cancelled) {
        const parts = [];
        if (coins > 0) parts.push(`${formatWithSeparator(coins)} coins`);
        if (items > 0) parts.push(`${formatWithSeparator(items)} ${items === 1 ? 'item' : 'items'}`);
        if (parts.length) tail = `${parts.join(' and ')} to collect`;
    }
    return `${prefix} ${quantity} ${item}${price} — ${tail}`;
}

/**
 * Whether any listing in the book warrants badging the sidebar.
 * @param {Array<Object>|Object} listings - The character's market listings
 * @returns {boolean}
 */
export function anyFinished(listings) {
    return Object.values(listings || {}).some(isFinishedWithSpoils);
}

class MarketplaceBadgeFilter {
    constructor() {
        this.hidden = false;
        /** How many finished listings the badge is currently claiming */
        this.showing = null;
        this.unregister = null;
        /** Last available listing payload, including an explicitly empty full book */
        this.lastSeen = null;
        /** Undoes the shared observer registration, when there is one */
        this.unwatchAdded = null;
        /** Watches the sidebar item's own text, since React rewrites it */
        this.textWatcher = null;
        this.watchedHolder = null;
        this.badge = null;
        /** What the game last wrote in the watched badge, put back when we stop writing into it */
        this.gameText = null;
        /**
         * Ids of the finished listings at the previous observation, for the notification; null until one has
         * been seen, so the first look never announces a backlog.
         *
         * Separate from `showing`, which is what the badge is *displaying* and
         * stays null while the filter itself is switched off — the notification
         * has to work in that case too.
         */
        this.knownFinished = null;
        /** Whether the listeners are already wired, so a retry does not double them */
        this.isInitialized = false;
    }

    initialize() {
        // The feature registry retries features that failed to start, and a
        // second run here would register a second handler pair and orphan the
        // first — `this.unregister` only ever remembers the newest
        if (this.isInitialized) return;

        // Two features now read the same listings: this filter, and the "a
        // listing finished" notification. Either being on is reason enough to
        // listen, and each decides for itself what to do with the count
        const wantsBadge = config.getSetting('market_badgeOnlyWhenFinished');
        const wantsNotification = config.getSetting('notifications_marketListingFilled');
        if (!wantsBadge && !wantsNotification) return;

        this.isInitialized = true;

        // The data manager emits its merged book alongside the wire delta. Keep even an empty
        // full book: collecting the final listing must clear the fallback and notification baseline.
        // A legacy delta alone is only a fallback; an empty delta says nothing was changed.
        const updateHandler = (data) => {
            if (Array.isArray(data?.myMarketListings)) this.lastSeen = data.myMarketListings;
            else if (Array.isArray(data?.endMarketListings) && data.endMarketListings.length) {
                this.lastSeen = data.endMarketListings;
            }
            this.refresh();
        };
        dataManager.on('character_initialized', updateHandler);
        dataManager.on('market_listings_updated', updateHandler);
        // The registry keeps this module running while either setting is on, so switching only the
        // badge one is not a start or a stop and has to be followed here
        const offBadgeSetting = config.onSettingChange('market_badgeOnlyWhenFinished', () => this.refresh());
        this.unregister = () => {
            offBadgeSetting?.();
            dataManager.off('character_initialized', updateHandler);
            dataManager.off('market_listings_updated', updateHandler);
        };

        // Read what is already known rather than waiting to be told.
        //
        // This is the whole of the bug it used to have. Features are initialized
        // from *inside* the `character_initialized` handler, so by the time this
        // runs that event has already fired and this listener will never see it.
        // The old code hid the badge here and then waited for a payload that had
        // already gone past — so a filled order sitting there through a reload
        // stayed unbadged until some unrelated listing happened to change.
        this.refresh();
    }

    /**
     * Re-decide from the listings as they currently stand.
     *
     * Read from the data manager rather than accumulated here. It already merges
     * each `market_listings_updated` into the character's book, and a private
     * copy could only drift from it — a listing that leaves the book would linger
     * in the copy at whatever state it was last seen, badging the sidebar for an
     * order that no longer exists.
     */
    refresh() {
        // The count, not just the presence. The game badges every listing with
        // anything collectable, so a filled order beside a buy order that has
        // taken 130 of 719 reads "2" — and collecting the 130 does nothing but
        // silence it. One of those is finished, so the badge should say one.
        const finished = this.book().filter(isFinishedWithSpoils);

        this.announce(finished);
        if (config.getSetting('market_badgeOnlyWhenFinished')) this.apply(finished.length);
        else this._release();
    }

    /**
     * Say what has newly finished.
     *
     * Deliberately not "the badge is showing something": the badge also shows
     * something the entire time you leave one uncollected, and a notification
     * for a state rather than an event is a notification you learn to ignore.
     * Only a listing id not seen finished before counts, so a listing is named once while it waits.
     *
     * @param {Array<Object>} finished - The listings that have finished now
     */
    announce(finished) {
        const ids = new Set(finished.map((listing) => listing.id));
        const previous = this.knownFinished;
        this.knownFinished = ids;

        // Still tracked while switched off, so turning it on mid-session
        // does not announce a backlog that was already sitting there
        if (!config.getSetting('notifications_marketListingFilled')) return;
        if (previous === null) return;

        const fresh = finished.filter((listing) => !previous.has(listing.id));
        if (!fresh.length) return;

        // No quiet spell: `previous` already holds each listing to one notice, and it has moved on, so a listing
        // the service held back would never be named
        const options = { setting: 'notifications_marketListingFilled', cooldownMs: 0 };
        if (fresh.length === 1) {
            notificationService.notify('market-listing-filled', describeFinishedListing(fresh[0]), options);
            return;
        }
        const lines = fresh.slice(0, MAX_LISTING_LINES).map(describeFinishedListing);
        if (fresh.length > MAX_LISTING_LINES) lines.push(`+${fresh.length - MAX_LISTING_LINES} more`);
        notificationService.notify(
            'market-listing-filled',
            [`${fresh.length} market listings have finished.`, ...lines].join('\n'),
            options
        );
    }

    /**
     * The current character's book, falling back only when it has not loaded.
     *
     * @returns {Array<Object>} Possibly empty
     */
    book() {
        const held = dataManager.characterData?.myMarketListings;
        if (Array.isArray(held)) return held;
        return this.lastSeen || [];
    }

    /**
     * Why the badge is or is not showing.
     *
     * The feature's only output is the absence of something, which is
     * indistinguishable from it being switched off, from the game not badging,
     * and from every listing genuinely still working. This says which.
     *
     * Console: `Toolasha.Debug.marketBadge()`
     *
     * @returns {Object} What it can see
     */
    describe() {
        const listings = this.book();
        const finished = listings.filter(isFinishedWithSpoils);

        const report = {
            settingOn: !!config.getSetting('market_badgeOnlyWhenFinished'),
            listening: !!this.unregister,
            fromCharacterData: Array.isArray(dataManager.characterData?.myMarketListings)
                ? dataManager.characterData.myMarketListings.length
                : 'absent',
            fromLastMessage: this.lastSeen ? this.lastSeen.length : 'none seen',
            finished: finished.length,
            hidingBadge: this.hidden,
            styleInDocument: !!document.getElementById(STYLE_ID),
            badgeOnScreen: !!document.querySelector(BADGE),
            badgeSays: document.querySelector(BADGE)?.textContent ?? 'no badge',
        };

        console.log('[Toolasha] Marketplace badge filter:', report);
        if (listings.length) {
            console.table(
                listings.map((listing) => ({
                    id: listing.id,
                    status: String(listing.status || '')
                        .split('/')
                        .pop(),
                    ordered: listing.orderQuantity,
                    filled: listing.filledQuantity,
                    unclaimedItems: listing.unclaimedItemCount,
                    unclaimedCoins: listing.unclaimedCoinCount,
                    countsAsFinished: isFinishedWithSpoils(listing),
                }))
            );
        }
        return report;
    }

    /**
     * @param {number} finished - How many listings have finished
     */
    apply(finished) {
        if (finished === this.showing) return;
        this.showing = finished;
        this.hidden = finished === 0;

        // Removed first: `addStyles` appends a new element every call, so
        // toggling without this leaves a stack of them and the oldest wins
        removeStyles(STYLE_ID);

        if (finished === 0) {
            this._stopWatching();
            addStyles(`${BADGE} { display: none !important; }`, STYLE_ID);
            return;
        }
        this._watch();
        this._paint();
    }

    /**
     * Write our count into the game's badge.
     *
     * Only when it differs, which is what keeps the observer that calls this
     * from feeding itself: our own write produces a mutation, that mutation
     * calls this again, and the text already says what it should.
     *
     * @returns {boolean} Whether there was a badge to write into
     */
    _paint() {
        const badge = this._badge();
        if (!badge || this.showing === null || this.showing === 0) return false;

        const holder = countHolder(badge);
        const text = String(this.showing);
        this._noteGameText(this.textWatcher?.takeRecords());
        if (holder.textContent !== text) {
            holder.textContent = text;
            // Our own write is not the game's: drop its record, so every record left is
            this.textWatcher?.takeRecords();
        }
        return true;
    }

    /**
     * Remember what the game wrote over our count.
     * @param {Array<MutationRecord>} [records] - What the text watcher saw
     */
    _noteGameText(records) {
        if (records?.length && this.watchedHolder) this.gameText = this.watchedHolder.textContent;
    }

    /**
     * Keep it written.
     *
     * Two different things undo it, so it takes two watchers. React rewrites the
     * digits in place, which is a `characterData` change and invisible to the
     * shared observer — that needs one scoped to the sidebar item. And the item
     * itself is torn down and rebuilt, which the shared observer is exactly for.
     */
    _watch() {
        if (!this.unwatchAdded) {
            this.unwatchAdded = domObserver.onClass('MarketplaceBadge', BADGE_CLASSES, () => this._attach(), {
                debounce: true,
            });
        }
        // @run-at document-start: a badge rendered before the shared observer attaches to
        // document.body is invisible to it, so the catch-up waits for the observer's
        // actual-ready signal (immediate if it is already attached).
        if (!this.unwatchReady) {
            this.unwatchReady = domObserver.onReady('MarketplaceBadgeCatchUp', () => this._attach());
        } else {
            this._attach();
        }
    }

    /**
     * The badge element, looked up once and kept until the sidebar rebuilds it.
     * @returns {HTMLElement|null}
     */
    _badge() {
        if (!this.badge?.isConnected) {
            this.badge = document.querySelector(BADGE);
        }
        return this.badge;
    }

    /** Point the scoped observer at the badge currently on screen */
    _attach() {
        const badge = this._badge();
        if (!badge) return;

        // Scoped to the badge's own box rather than the whole sidebar: every
        // other sidebar item's text churn would otherwise call `_paint`
        const holder = countHolder(badge);
        if (this.watchedHolder !== holder) {
            this.textWatcher?.disconnect();
            this.textWatcher = new MutationObserver((records) => {
                this._noteGameText(records);
                this._paint();
            });
            this.textWatcher.observe(holder, { childList: true, subtree: true, characterData: true });
            this.watchedHolder = holder;
            this.gameText = holder.textContent;
        }
        this._paint();
    }

    _stopWatching() {
        this.unwatchAdded?.();
        this.unwatchAdded = null;
        this.unwatchReady?.();
        this.unwatchReady = null;
        this._noteGameText(this.textWatcher?.takeRecords());
        this.textWatcher?.disconnect();
        this.textWatcher = null;
        // React only rewrites the digits when its own count changes, so ours would stay until then
        if (this.watchedHolder && this.gameText !== null && this.watchedHolder.textContent !== this.gameText) {
            this.watchedHolder.textContent = this.gameText;
        }
        this.gameText = null;
        this.watchedHolder = null;
        this.badge = null;
    }

    /** Give the badge back to the game: unhidden, its own count restored, and no longer written into */
    _release() {
        this._stopWatching();
        removeStyles(STYLE_ID);
        this.hidden = false;
        this.showing = null;
    }

    disable() {
        this.unregister?.();
        this.unregister = null;
        this._release();
        this.knownFinished = null;
        // The book is per-character. Left behind, the previous character's
        // listings are what `book()` falls back to while the new one's own copy
        // has not loaded — badging a sidebar for orders that are not theirs
        this.lastSeen = null;
        this.isInitialized = false;
    }
}

const marketplaceBadgeFilter = new MarketplaceBadgeFilter();
export default marketplaceBadgeFilter;
