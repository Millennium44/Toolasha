/**
 * Listing Refresh Navigator
 *
 * Adds a "Refresh" button at the start of the My Listings count row that starts a
 * cycling session through all listings. From there, listing-next-navigator.js exposes a
 * "Next"/"Back to My Listings" button on each listing's order-book page, so the rest of the
 * cycle never needs to come back through this table — opening a listing already refreshes it.
 *
 * Every navigation in a session is driven by a user click: starting one opens the first listing,
 * and nothing advances on its own afterwards. After a press the session waits for that listing to
 * open, and further presses are ignored (never queued) until it does, or the player goes elsewhere,
 * or a few seconds pass.
 *
 * Refresh and Next share one spot and one width, so a player can step through every listing without
 * moving the mouse; their look lives here (ensureListingButtonStyles). Both rows are the game's flex
 * rows, so the first place is held with CSS `order` and the node is appended: React's own children
 * and other features' inserts keep their DOM positions.
 *
 * Reads the row.dataset.itemHrid / listingId that listing-price-display.js stamps, and falls back to the
 * game's row keys for rows it did not (its own setting may be off).
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { listingIdsByRow } from '../../utils/listing-row-ids.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { addStyles, removeStyles } from '../../utils/dom.js';

const LISTING_COUNT_SEL = '[class*="MarketplacePanel_listingCount"]';
const TABLE_SEL = '[class*="MarketplacePanel_myListingsTable"]';
const BTN_CLASS = 'Button_button__1Fe9z Button_small__3fqC7';
const REFRESH_BTN_ID = 'mwi-listing-refresh-btn';
export const NEXT_BTN_ID = 'mwi-listing-next-btn';
export const LISTING_BTN_STYLE_ID = 'toolasha-listing-step-buttons';

/** How long a press may wait for its listing to open before the row goes back to normal */
export const OPEN_WAIT_MS = 4000;

/** How long Refresh ignores presses after "Back to My Listings", whose double-click lands on it */
export const RETURN_GUARD_MS = 400;

// Ids, to outrank the game's own button classes. The Next margin matches the side margin the game
// gives My Listings and not the order book's nav row, so the two left edges line up.
const LISTING_BTN_CSS = `
    #${REFRESH_BTN_ID}, #${NEXT_BTN_ID} {
        order: -1;
        flex-shrink: 0;
        width: 6rem;
        min-width: 6rem;
    }
    #${NEXT_BTN_ID} {
        margin-left: var(--spacing-xs, 0.25rem);
    }
    #${NEXT_BTN_ID}[data-mwi-two-line] {
        font-size: 0.6875rem;
        line-height: 1;
    }
    #${REFRESH_BTN_ID}:disabled, #${NEXT_BTN_ID}:disabled {
        opacity: 0.5;
        cursor: default;
    }
`;

/** Install the two buttons' shared stylesheet, once. */
export function ensureListingButtonStyles() {
    if (!document.getElementById(LISTING_BTN_STYLE_ID)) addStyles(LISTING_BTN_CSS, LISTING_BTN_STYLE_ID);
}

/**
 * Whether a batch of mutations added the listing count area, or something inside it.
 * @param {MutationRecord[]} mutations - Observer batch
 * @returns {boolean}
 */
function mutationsTouchListingCount(mutations) {
    for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
            if (node.nodeType !== Node.ELEMENT_NODE) continue;
            if (node.closest?.(LISTING_COUNT_SEL) || node.querySelector?.(LISTING_COUNT_SEL)) {
                return true;
            }
        }
    }
    return false;
}

class ListingRefreshNavigator {
    constructor() {
        this.isInitialized = false;
        this.watcher = null;
        this.refreshBtn = null;
        this.session = null; // { items: [{itemHrid, enhancementLevel, listingId}], currentIndex }
        this.wait = null; // { from: {itemHrid, enhancementLevel}|null, byRefresh, timer } while a press loads
        /** Set by listing-next-navigator.js: { openItem(), expired() } */
        this.waitHooks = null;
        this.returnedAt = null; // when "Back to My Listings" was pressed
    }

    /**
     * @returns {boolean} Whether the last press is still waiting for its listing to open
     */
    isWaiting() {
        return this.wait !== null;
    }

    /**
     * @returns {{itemHrid: string, enhancementLevel: number}|null} The item open when the waiting press was made
     */
    waitingFrom() {
        return this.wait?.from ?? null;
    }

    endWait() {
        if (!this.wait) return;
        clearTimeout(this.wait.timer);
        this.wait = null;
    }

    _beginWait(from, byRefresh) {
        this.endWait();
        const timer = setTimeout(() => {
            this.wait = null;
            this.waitHooks?.expired();
        }, OPEN_WAIT_MS);
        this.wait = { from, byRefresh, timer };
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('market_listingRefreshNavigator')) return;
        this.isInitialized = true;
        this._watch();
    }

    _watch() {
        const ensureButton = () => {
            const countContainer = document.querySelector(LISTING_COUNT_SEL);

            if (!countContainer) {
                if (this.refreshBtn && document.body.contains(this.refreshBtn)) {
                    this.refreshBtn.remove();
                    this.refreshBtn = null;
                }
                return;
            }

            if (this.refreshBtn && !document.body.contains(this.refreshBtn)) {
                this.refreshBtn = null;
            }

            if (this.refreshBtn) return;

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.id = REFRESH_BTN_ID;
            btn.className = BTN_CLASS;
            btn.textContent = 'Refresh';
            btn.addEventListener('click', () => {
                // Only its own wait holds it back: pressing it during a Next press means the player
                // came back to My Listings, which can stay mounted (so the row is not drawn again)
                if (!this.wait?.byRefresh && !this._justReturned()) this._startSession();
            });

            // A newly drawn count row means the player is back on My Listings, so nothing is loading
            this.endWait();
            ensureListingButtonStyles();
            // Last in the DOM and first on screen (CSS order), out of React's way
            countContainer.appendChild(btn);

            this.refreshBtn = btn;
        };

        if (!this.watcher) {
            // Only a change that adds the listing count area can bring the button back
            this.watcher = createMutationWatcher(
                document.body,
                (mutations) => {
                    if (!mutationsTouchListingCount(mutations)) return;
                    ensureButton();
                },
                {
                    childList: true,
                    subtree: true,
                }
            );
        }

        ensureButton();
    }

    _startSession() {
        const table = document.querySelector(TABLE_SEL);
        if (!table) return;

        const rows = Array.from(table.querySelectorAll('tbody tr'));
        if (rows.length === 0) return;

        const listingOf = this._unstampedLookup(table, rows);
        const items = rows
            .map((row) => {
                if (row.dataset.itemHrid) {
                    return {
                        itemHrid: row.dataset.itemHrid,
                        enhancementLevel: parseInt(row.dataset.enhancementLevel || '0', 10),
                        listingId: row.dataset.listingId || null,
                    };
                }
                const listing = listingOf(row);
                return {
                    itemHrid: listing?.itemHrid,
                    enhancementLevel: listing?.enhancementLevel || 0,
                    listingId: listing ? String(listing.id) : null,
                };
            })
            .filter((item) => Boolean(item.itemHrid));

        if (items.length === 0) return;

        // Resume where the previous session stopped, so a user who abandoned a cycle half-way
        // and came back picks up at the next listing rather than starting over.
        let startIndex = 0;
        const lastItem = this.session?.items[this.session.currentIndex];
        if (lastItem) {
            // Prefer listingId — it disambiguates a buy and a sell of the same item at the
            // same level — but a row that listing-price-display couldn't match to a listing
            // never gets one stamped, and every previous session then looked identical to a
            // fresh one and restarted at index 0, re-visiting listings already refreshed. Item
            // identity is always present, so it is the fallback rather than another dead end.
            let lastIdx =
                lastItem.listingId != null ? items.findIndex((item) => item.listingId === lastItem.listingId) : -1;
            if (lastIdx === -1) {
                lastIdx = items.findIndex(
                    (item) => item.itemHrid === lastItem.itemHrid && item.enhancementLevel === lastItem.enhancementLevel
                );
            }
            if (lastIdx !== -1) startIndex = (lastIdx + 1) % items.length;
        }

        this.session = { items, currentIndex: startIndex };
        this._navigateToCurrent(true);
    }

    /**
     * How to find the listing of a row listing-price-display did not stamp. With its setting off
     * (`market_showListingPrices`) no row is stamped, so the game's own row keys name the listing.
     * @param {HTMLElement} table - The My Listings table
     * @param {HTMLElement[]} rows - Its rows
     * @returns {(row: HTMLElement) => Object|undefined}
     */
    _unstampedLookup(table, rows) {
        if (rows.every((row) => row.dataset.itemHrid)) return () => undefined;
        const idsByRow = listingIdsByRow(table.querySelector('tbody'));
        const byId = new Map(dataManager.getMarketListings().map((listing) => [String(listing?.id), listing]));
        return (row) => byId.get(String(idsByRow.get(row)));
    }

    /** @param {boolean} [byRefresh] - Whether the Refresh button was pressed */
    _navigateToCurrent(byRefresh = false) {
        const item = this.session?.items[this.session.currentIndex];
        if (!item?.itemHrid) return;
        const from = this.waitHooks?.openItem() ?? null;
        if (navigateToMarketplace(item.itemHrid, item.enhancementLevel) === false) {
            this.endWait();
        } else {
            this._beginWait(from, byRefresh);
        }
    }

    /**
     * @returns {{current: {itemHrid: string, enhancementLevel: number, listingId: string|null},
     *   index: number, total: number, isLast: boolean}|null} Null when no session is active.
     */
    getSessionProgress() {
        if (!this.session) return null;
        const { items, currentIndex } = this.session;
        return {
            current: items[currentIndex],
            index: currentIndex,
            total: items.length,
            isLast: currentIndex >= items.length - 1,
        };
    }

    /**
     * Advance the active session to the next listing and navigate to it. Called only from a
     * user's click on the Next button.
     * @returns {boolean} True when advanced; false when there is no session or already at the end.
     */
    advanceSession() {
        if (!this.session || this.session.currentIndex >= this.session.items.length - 1) return false;
        this.session.currentIndex += 1;
        this._navigateToCurrent();
        return true;
    }

    endSession() {
        this.endWait();
        this.session = null;
    }

    /** End the session because the player pressed "Back to My Listings" */
    returnToListings() {
        this.endSession();
        this.returnedAt = Date.now();
    }

    /** @returns {boolean} Whether this press is the second half of a double-click on the way back */
    _justReturned() {
        if (this.returnedAt === null) return false;
        const since = Date.now() - this.returnedAt;
        return since >= 0 && since < RETURN_GUARD_MS;
    }

    cleanup() {
        try {
            if (this.watcher) {
                this.watcher();
                this.watcher = null;
            }
            if (this.refreshBtn) {
                this.refreshBtn.remove();
                this.refreshBtn = null;
            }
            this.endWait();
            removeStyles(LISTING_BTN_STYLE_ID);
            this.session = null;
            this.returnedAt = null;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Listing Refresh Navigator] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const listingRefreshNavigator = new ListingRefreshNavigator();
export default listingRefreshNavigator;
