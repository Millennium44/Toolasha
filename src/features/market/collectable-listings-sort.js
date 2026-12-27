/**
 * Collectable Listings Sort
 *
 * Moves listings with something to collect to the top of the native "My Listings" table, so the
 * result of "Collect All" is visible without scrolling down or checking Market History.
 *
 * Detection uses the game's own rendered "Collect" button rather than reconstructing listing
 * status from tracked state, so this works independently of listing-price-display.js (which owns
 * its own manual column sort). A dragged order (listing-drag-order.js) puts the collectable rows on top
 * itself. A manually-selected column sort (shown via the ▲/▼/# indicator
 * listing-price-display.js renders in the header row) takes over until that sort is cleared.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { pinnedFirst } from '../../utils/listing-pin-mark.js';

const TABLE_CLASS = 'MarketplacePanel_myListingsTable';
const SORT_INDICATOR_PATTERN = /[▲▼#]/;

/**
 * The game draws a button in the row's claims cell only while there is something to collect. Its text
 * follows the game's language, so the cell is asked first.
 * @param {HTMLElement} row
 * @returns {boolean}
 */
export function isRowCollectable(row) {
    if (row.querySelector('[class*="MarketplacePanel_claimsContainer"] button')) return true;
    return Array.from(row.querySelectorAll('button')).some((btn) => btn.textContent.trim() === 'Collect');
}

class CollectableListingsSort {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        this.currentTbody = null;
        this.releaseCurrentObserver = null;
    }

    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('market_collectableListingsToTop')) {
            return;
        }

        this.isInitialized = true;

        const unregister = domObserver.onClass('CollectableListingsSort', TABLE_CLASS, (tableNode) => {
            this._watchTable(tableNode);
        });
        this.cleanupRegistry.registerCleanup(unregister);

        // @run-at document-start: a table rendered before the shared observer attaches to
        // document.body is invisible to the class watcher, so the catch-up waits for the
        // observer's actual-ready signal (immediate if it is already attached).
        this.cleanupRegistry.registerCleanup(
            domObserver.onReady('CollectableListingsSortCatchUp', () => {
                const existingTable = document.querySelector(`table[class*="${TABLE_CLASS}"]`);
                if (existingTable) {
                    this._watchTable(existingTable);
                }
            })
        );
    }

    /**
     * @param {HTMLElement} tableNode
     */
    _watchTable(tableNode) {
        // The class is matched by substring, so the table's container carries it too. It bears no
        // dragged-order mark, and sorting through it would ignore that order
        if (tableNode.tagName !== 'TABLE') {
            return;
        }

        const tbody = tableNode.querySelector('tbody');
        if (!tbody) {
            return;
        }

        if (tbody !== this.currentTbody) {
            // A new tbody means the game remounted the table (reopening the marketplace,
            // switching tabs). Only one My Listings table is ever on screen, so release the
            // previous mount's observer: its callback closes over the old table, and holding
            // it in the registry pinned every detached copy until the feature was disabled.
            this._releaseObserver();

            // subtree: true is required — React reuses the same <tr> when a listing's status
            // flips to Filled and just swaps in a Collect button inside it, rather than
            // replacing the row itself, so a childList-only watch on tbody never sees it.
            const observer = new MutationObserver(() => this._reorder(tableNode));
            observer.observe(tbody, { childList: true, subtree: true });
            this.currentTbody = tbody;
            this.releaseCurrentObserver = this.cleanupRegistry.registerObserver(observer);
        }

        this._reorder(tableNode);
    }

    /**
     * @param {HTMLElement} tableNode
     * @returns {boolean}
     */
    _hasManualSortActive(tableNode) {
        const thead = tableNode.querySelector('thead');
        return (
            tableNode.dataset.mwiManualListingOrder === 'true' ||
            (!!thead && SORT_INDICATOR_PATTERN.test(thead.textContent))
        );
    }

    /**
     * Sort again after another feature has moved the rows
     * @param {HTMLElement} tableNode
     */
    reapply(tableNode) {
        if (this.isInitialized) this._reorder(tableNode);
    }

    /**
     * @param {HTMLElement} tableNode
     */
    _reorder(tableNode) {
        if (this._hasManualSortActive(tableNode)) {
            return;
        }

        const tbody = tableNode.querySelector('tbody');
        if (!tbody) {
            return;
        }

        const rows = Array.from(tbody.querySelectorAll('tr'));
        if (rows.length === 0) {
            return;
        }

        const collectable = [];
        const rest = [];
        for (const row of rows) {
            (isRowCollectable(row) ? collectable : rest).push(row);
        }

        if (collectable.length === 0 || rest.length === 0) {
            return;
        }

        // Pinned rows (listing-pins.js) stay above collectable ones, or the two would move each other forever
        const desired = pinnedFirst([...collectable, ...rest]);
        const alreadySorted = desired.every((row, i) => row === rows[i]);
        if (alreadySorted) {
            return;
        }

        for (const row of desired) {
            tbody.appendChild(row);
        }
    }

    _releaseObserver() {
        if (this.releaseCurrentObserver) {
            this.releaseCurrentObserver();
        }
        this.releaseCurrentObserver = null;
        this.currentTbody = null;
    }

    cleanup() {
        this.cleanupRegistry.cleanupAll();
        this.releaseCurrentObserver = null;
        this.currentTbody = null;
        this.isInitialized = false;
    }
}

const collectableListingsSort = new CollectableListingsSort();
export default collectableListingsSort;
