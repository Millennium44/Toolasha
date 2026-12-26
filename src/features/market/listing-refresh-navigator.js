/**
 * Listing Refresh Navigator
 *
 * Adds a "Refresh" button next to "Upgrade Capacity" on the My Listings page that starts a
 * cycling session through all listings. From there, listing-next-navigator.js exposes a
 * "Next"/"Back to My Listings" button on each listing's order-book page, so the rest of the
 * cycle never needs to come back through this table — opening a listing already refreshes it.
 *
 * Every navigation in a session is driven by a user click: starting one opens the first listing,
 * and nothing advances on its own afterwards.
 *
 * Reads the row.dataset.itemHrid / listingId that listing-price-display.js stamps, and falls back to the
 * game's row keys for rows it did not (its own setting may be off).
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { listingIdsByRow } from '../../utils/listing-row-ids.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';

const LISTING_COUNT_SEL = '[class*="MarketplacePanel_listingCount"]';
const TABLE_SEL = '[class*="MarketplacePanel_myListingsTable"]';
const BTN_CLASS = 'Button_button__1Fe9z Button_small__3fqC7';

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
            btn.className = BTN_CLASS;
            btn.textContent = 'Refresh';
            btn.addEventListener('click', () => this._startSession());

            const upgradeBtn = Array.from(countContainer.querySelectorAll('button')).find((b) =>
                b.textContent.includes('Upgrade Capacity')
            );

            if (upgradeBtn) {
                upgradeBtn.after(btn);
            } else {
                countContainer.appendChild(btn);
            }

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
        this._navigateToCurrent();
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

    _navigateToCurrent() {
        const item = this.session?.items[this.session.currentIndex];
        if (!item?.itemHrid) return;
        navigateToMarketplace(item.itemHrid, item.enhancementLevel);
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
        this.session = null;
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
            this.session = null;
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
