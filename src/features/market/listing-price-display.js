/**
 * Market Listing Price Display Module
 *
 * Shows pricing information on individual market listings
 * - Top Order Price: Current best market price with competitive color coding
 * - Total Price: Total remaining value of the listing
 * Ported from Ranged Way Idle's showListingInfo feature
 */

import { syncListingScroll, releaseListingScroll } from './market-mobile-layout.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import marketAPI from '../../api/marketplace.js';
import estimatedListingAge from './estimated-listing-age.js';
import { showsMyListingsAge, formatListingTimestamp } from './listing-age-display.js';
import listingMarkers, { markerStateFor } from './listing-markers.js';
import { MARKET_TAX, COWBELL_BAG_HRID, COWBELL_BAG_TAX } from '../../utils/profit-constants.js';

/** Rows here are live orders, most of them still working. Markers are told so. */
const MY_LISTINGS_SURFACE = { surface: 'myListings' };
import { coinFormatter, formatKMB } from '../../utils/formatters.js';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { clampToBand } from '../../utils/market-values.js';
import { parseQuantityCell, quantityShownAs } from '../../utils/listing-quantity.js';
import { listingIdsByRow } from '../../utils/listing-row-ids.js';
import { gameOrderRows, isRowPinned, pinnedFirst } from '../../utils/listing-pin-mark.js';
import { buyRefund } from '../../utils/trade-ledger.js';
import { serverNow } from '../../core/server-clock.js';

const FILLED_STATUS = '/market_listing_status/filled';

/**
 * Create a styled table cell for the listings table.
 * @param {string|null} content - Text content for the span
 * @param {string} color - CSS color string for the span
 * @param {Object} [options={}] - Optional overrides
 * @param {string} [options.fontSize] - e.g. '0.9em'
 * @param {string} [options.title] - Tooltip title attribute
 * @returns {HTMLElement} <td> element with a styled <span> inside
 */
function createStyledCell(content, color, options = {}) {
    const cell = document.createElement('td');
    cell.classList.add('mwi-listing-price-cell');

    const span = document.createElement('span');
    span.classList.add('mwi-listing-price-value');

    if (content !== null && content !== undefined) {
        span.textContent = content;
    }

    span.style.color = color;

    if (options.fontSize) {
        span.style.fontSize = options.fontSize;
    }

    if (options.title) {
        span.title = options.title;
    }

    cell.appendChild(span);
    return cell;
}

class ListingPriceDisplay {
    constructor() {
        this.allListings = {}; // Maintained listing state
        // Expired listings, kept apart: nothing rests behind them, but the game may still draw their rows
        this.expiredListings = {};
        this.unregisterWebSocket = null;
        this.unregisterObserver = null;
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        this.activeRefreshes = new WeakSet(); // Track tables being refreshed (debouncing)
        this.tbodyObservers = new Map(); // Track MutationObservers per tbody (pruned when tbody disconnects)

        // Multi-column sort state
        this.activeSortColumn = null; // currently sorted column key, or null
        this.activeSortDirection = null; // 'asc' | 'desc' | 'sortIndex' (progress only)
        this.sortHeaders = new Map(); // colKey → <th> element
        this.sortHandlers = new WeakMap(); // <th> element → its click handler, so disable() can take it off
        this.originalRowOrder = []; // original row order for reset
    }

    /**
     * Initialize the listing price display
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('market_showListingPrices')) {
            return;
        }

        this.isInitialized = true;

        // Load initial listings from dataManager
        this.loadInitialListings();

        this.setupWebSocketListeners();
        this.setupObserver();

        // A companion script that registers its marker after this table was
        // built would otherwise not appear in it until the table happened to be
        // rebuilt, which looks like the marker simply not working
        this.unsubscribeMarkers = listingMarkers.onChange(() => {
            this.clearDisplays();
            document.querySelectorAll('[class*="MarketplacePanel_myListingsTable"]').forEach((table) => {
                this.scheduleTableRefresh(table);
            });
        });
        this.cleanupRegistry.registerCleanup(() => {
            this.unsubscribeMarkers?.();
            this.unsubscribeMarkers = null;
        });
    }

    /**
     * Load initial listings from dataManager (already received via init_character_data)
     */
    loadInitialListings() {
        const listings = dataManager.getMarketListings();

        for (const listing of listings) {
            this.handleListing(listing);
        }
    }

    /**
     * Setup WebSocket listeners for listing updates
     */
    setupWebSocketListeners() {
        // Handle initial character data
        const initHandler = (data) => {
            const characterId = data.character?.id;
            if (characterId && String(characterId) !== String(dataManager.getCurrentCharacterId())) return;
            if (data.myMarketListings) {
                // The full list, not an update: the game also sends it on a reconnect, and a listing
                // collected elsewhere meanwhile would keep the row count from ever matching again.
                // Read from the data manager, not the message: a listing update that arrived while the
                // login was still being processed is merged there and missing here
                this.allListings = {};
                this.expiredListings = {};
                this.loadInitialListings();
            }
        };

        // Handle listing updates
        const updateHandler = (data) => {
            if (data.endMarketListings) {
                for (const listing of data.endMarketListings) {
                    this.handleListing(listing);
                }
                // Clear existing displays to force refresh
                this.clearDisplays();

                // Wait for React to update DOM before re-processing
                // (DOM observer won't fire because table element didn't appear/disappear)
                const visibleTable = document.querySelector('[class*="MarketplacePanel_myListingsTable"]');
                if (visibleTable) {
                    this.scheduleTableRefresh(visibleTable);
                }
            }
        };

        dataManager.on('character_initialized', initHandler);
        dataManager.on('market_listings_updated', updateHandler);

        // Handle order book updates to re-render with populated cache (if Top Order Age enabled)
        let orderBookHandler = null;
        if (showsMyListingsAge()) {
            orderBookHandler = (data) => {
                if (data.marketItemOrderBooks) {
                    // Delay re-render to let estimatedListingAge populate cache first (race condition)
                    setTimeout(() => {
                        document.querySelectorAll('[class*="MarketplacePanel_myListingsTable"]').forEach((table) => {
                            table.classList.remove('mwi-listing-prices-set');
                            this.updateTable(table);
                        });
                    }, 10);
                }
            };
            dataManager.on('market_item_order_books_updated', orderBookHandler);
        }

        // Re-render when the market price data itself changes — a marketplace.json
        // snapshot refresh or an order-book price patch both call
        // marketAPI.notifyListeners(). The undercut alert already listens here,
        // which is why an undercut fired an alert but never moved the Top Order
        // Price column: this table was not a listener. Unconditional (not gated on
        // Top Order Age) so the price column refreshes even with the age column
        // off, and debounced because a snapshot refresh fires a burst.
        const marketPriceHandler = () => {
            clearTimeout(this._marketPriceRefreshTimer);
            this._marketPriceRefreshTimer = setTimeout(() => {
                document.querySelectorAll('[class*="MarketplacePanel_myListingsTable"]').forEach((table) => {
                    table.classList.remove('mwi-listing-prices-set');
                    this.updateTable(table);
                });
            }, 200);
        };
        marketAPI.on(marketPriceHandler);

        // Store for cleanup
        this.unregisterWebSocket = () => {
            dataManager.off('character_initialized', initHandler);
            dataManager.off('market_listings_updated', updateHandler);
            if (orderBookHandler) {
                dataManager.off('market_item_order_books_updated', orderBookHandler);
            }
            marketAPI.off(marketPriceHandler);
            clearTimeout(this._marketPriceRefreshTimer);
        };

        this.cleanupRegistry.registerCleanup(() => {
            if (this.unregisterWebSocket) {
                this.unregisterWebSocket();
                this.unregisterWebSocket = null;
            }
        });
    }

    /**
     * Setup DOM observer to watch for My Listings table
     */
    setupObserver() {
        this.unregisterObserver = domObserver.onClass(
            'ListingPriceDisplay',
            'MarketplacePanel_myListingsTable',
            (tableNode) => {
                this.scheduleTableRefresh(tableNode);
            }
        );

        this.cleanupRegistry.registerCleanup(() => {
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }
        });

        // Check for an existing table. @run-at document-start: a table rendered before the
        // shared observer attaches to document.body is invisible to the class watcher, so the
        // catch-up waits for its actual-ready signal (immediate if it is already attached).
        this.cleanupRegistry.registerCleanup(
            domObserver.onReady('ListingPriceDisplayCatchUp', () => {
                const existingTable = document.querySelector('[class*="MarketplacePanel_myListingsTable"]');
                if (existingTable) {
                    this.scheduleTableRefresh(existingTable);
                }
            })
        );
    }

    /**
     * Schedule a refresh to wait for React to populate table rows
     * Uses MutationObserver to detect when rows are added instead of polling
     * @param {HTMLElement} tableNode - The listings table element
     */
    scheduleTableRefresh(tableNode) {
        // Prune observers whose tbody React has discarded, so detached subtrees can be GC'd
        for (const [oldTbody, oldObserver] of this.tbodyObservers) {
            if (!oldTbody.isConnected) {
                oldObserver.disconnect();
                this.tbodyObservers.delete(oldTbody);
            }
        }

        // Debouncing: prevent multiple concurrent refreshes on same table
        if (this.activeRefreshes.has(tableNode)) {
            return;
        }

        const tbody = tableNode.querySelector('tbody');
        if (!tbody) {
            return;
        }

        this.activeRefreshes.add(tableNode);

        // Check if we should process immediately (rows already match)
        if (this._rowsReady(tbody)) {
            this.updateTable(tableNode);
            this.activeRefreshes.delete(tableNode);
            return;
        }

        // Otherwise, watch for row additions using MutationObserver
        let observer = this.tbodyObservers.get(tbody);

        if (!observer) {
            observer = new MutationObserver(() => {
                if (this._rowsReady(tbody)) {
                    // Rows match - process the table
                    this.updateTable(tableNode);
                    this.activeRefreshes.delete(tableNode);

                    // Disconnect observer until next refresh
                    observer.disconnect();
                }
            });

            this.tbodyObservers.set(tbody, observer);
        }

        // Start observing for row additions
        observer.observe(tbody, {
            childList: true,
            subtree: false,
        });

        // Safety timeout: if rows never match after 3 seconds, give up and process anyway.
        // Released from the registry when it fires: one runs per listing refresh, and spent
        // ids otherwise piled up for the whole session.
        let releaseSafetyTimeout = null;
        const safetyTimeoutId = setTimeout(() => {
            releaseSafetyTimeout?.();
            observer.disconnect();
            this.activeRefreshes.delete(tableNode);

            // Process with whatever rows are available
            if (tbody.querySelectorAll('tr').length > 0) {
                this.updateTable(tableNode);
            }
        }, 3000);

        releaseSafetyTimeout = this.cleanupRegistry.registerTimeout(safetyTimeoutId);
    }

    /**
     * Whether the table has one row for every listing that has not expired. Expired rows are left out
     * of the count, since the game may draw one or not. A row is told by its React key (the listing id),
     * or failing that by its status cell
     * @param {HTMLElement} tbody - Table body element
     * @returns {boolean}
     */
    _rowsReady(tbody) {
        const rows = Array.from(tbody.querySelectorAll('tr'));
        const idsByRow = listingIdsByRow(tbody);
        const live = rows.filter((row) => !this._isExpiredRow(row, idsByRow.get(row)));
        return rows.length > 0 && live.length === Object.keys(this.allListings).length;
    }

    /**
     * @param {HTMLElement} row - Table row element
     * @param {string|undefined} id - The row's listing id, when its React key was found
     * @returns {boolean}
     */
    _isExpiredRow(row, id) {
        if (this.expiredListings[id]) return true;
        if (this.allListings[id]) return false;
        return row.children[0]?.textContent.trim() === 'Expired';
    }

    /**
     * Handle listing data from WebSocket
     * @param {Object} listing - Listing data
     */
    handleListing(listing) {
        // Filter out cancelled and fully claimed listings
        if (
            listing.status === '/market_listing_status/cancelled' ||
            (listing.status === '/market_listing_status/filled' &&
                listing.unclaimedItemCount === 0 &&
                listing.unclaimedCoinCount === 0)
        ) {
            delete this.allListings[listing.id];
            delete this.expiredListings[listing.id];
            return;
        }

        // Store/update listing data. An expired listing is not a resting order, and the data manager drops
        // it on the next update, so it is held apart from the listings the table must have a row for
        const expired = listing.status === '/market_listing_status/expired';
        delete (expired ? this.allListings : this.expiredListings)[listing.id];
        (expired ? this.expiredListings : this.allListings)[listing.id] = {
            id: listing.id,
            isSell: listing.isSell,
            itemHrid: listing.itemHrid,
            enhancementLevel: listing.enhancementLevel,
            orderQuantity: listing.orderQuantity,
            filledQuantity: listing.filledQuantity,
            price: listing.price,
            createdTimestamp: listing.createdTimestamp,
            unclaimedCoinCount: listing.unclaimedCoinCount || 0,
            unclaimedItemCount: listing.unclaimedItemCount || 0,
        };
    }

    /**
     * Update the My Listings table with pricing columns
     * @param {HTMLElement} tableNode - The listings table element
     */
    updateTable(tableNode) {
        if (tableNode.classList.contains('mwi-listing-prices-set')) {
            return;
        }

        // Clear any existing price displays from this table before re-rendering
        tableNode.querySelectorAll('.mwi-listing-price-header').forEach((el) => el.remove());
        tableNode.querySelectorAll('.mwi-listing-price-cell').forEach((el) => el.remove());
        tableNode.querySelectorAll('.mwi-listing-marker-header').forEach((el) => el.remove());
        tableNode.querySelectorAll('.mwi-listing-marker-cell').forEach((el) => el.remove());

        // Wait until row count matches listing count
        const tbody = tableNode.querySelector('tbody');
        if (!tbody) {
            return;
        }

        // Drop sort state captured from a previous tbody (React re-created the table)
        if (this.originalRowOrder.length > 0 && this.originalRowOrder[0].parentElement !== tbody) {
            this.originalRowOrder = [];
            if (this.activeSortColumn) {
                this._updateHeaderIndicator(this.activeSortColumn, null);
                this.activeSortColumn = null;
                this.activeSortDirection = null;
            }
        }

        // An empty table with nothing held still gets its headers
        const empty = !tbody.querySelector('tr') && Object.keys(this.allListings).length === 0;
        if (!empty && !this._rowsReady(tbody)) {
            return; // Table not fully populated yet
        }

        // OPTIMIZATION: Pre-fetch all market prices in one batch
        const held = [...Object.values(this.allListings), ...Object.values(this.expiredListings)];
        const itemsToPrice = held.map((listing) => ({
            itemHrid: listing.itemHrid,
            enhancementLevel: listing.enhancementLevel,
        }));
        // Orders on the board to compare yours with, not values
        const priceCache = marketAPI.getPricesBatch(itemsToPrice, { quote: true });

        // Build set of user's own listing IDs so we can exclude them when
        // looking up the "top competing order" in the shared order book.
        const ownListingIds = new Set(Object.values(this.allListings).map((l) => l.id));

        // Add table headers
        this.addTableHeaders(tableNode);
        this.wireHeaderSorting(tableNode);
        // The injected headers were just rebuilt without the arrow. The sort itself still stands, and the
        // arrow is what tells the drag order and collectable-first features to leave the rows alone
        if (this.activeSortColumn) this._updateHeaderIndicator(this.activeSortColumn, this.activeSortDirection);

        // Add data to rows
        this.addDataToRows(tbody);

        // Add price displays to each row
        this.addPriceDisplays(tbody, priceCache, ownListingIds);

        // Markers go last, appended past the final column, so the index
        // arithmetic the price cells depend on is untouched by them
        this.addListingMarkers(tableNode, tbody);

        // Check if we should mark as fully processed
        let fullyProcessed = true;

        if (showsMyListingsAge()) {
            // Only mark as processed if cache has data for all listings
            for (const listing of Object.values(this.allListings)) {
                // The cache entry is `{data, lastUpdated}`; the book is one level
                // in. Reading `.orderBooks` off the entry was always undefined,
                // so this never became true and every order-book message (about
                // twenty-one per item opened) rebuilt the whole table and threw
                // away the sort the player had chosen. The `|| entry` fallback
                // matches the other four readers, for cache blobs of the old shape
                const cacheEntry = estimatedListingAge.orderBooksCache[listing.itemHrid];
                const orderBookData = cacheEntry ? cacheEntry.data || cacheEntry : null;
                if (!orderBookData || !orderBookData.orderBooks || orderBookData.orderBooks.length === 0) {
                    fullyProcessed = false;
                    break;
                }
            }
        }

        // Only mark as processed if fully complete
        if (fullyProcessed) {
            tableNode.classList.add('mwi-listing-prices-set');
        }
    }

    /**
     * Add column headers to table head
     * @param {HTMLElement} tableNode - The listings table
     */
    addTableHeaders(tableNode) {
        const thead = tableNode.querySelector('thead tr');
        if (!thead) return;

        // Skip if headers already added
        if (thead.querySelector('.mwi-listing-price-header')) {
            return;
        }

        // Create "Top Order Price" header
        const topOrderHeader = document.createElement('th');
        topOrderHeader.classList.add('mwi-listing-price-header');
        topOrderHeader.textContent = 'Top Order Price';

        // Create "Top Order Age" header (if setting enabled)
        let topOrderAgeHeader = null;
        if (showsMyListingsAge()) {
            topOrderAgeHeader = document.createElement('th');
            topOrderAgeHeader.classList.add('mwi-listing-price-header');
            topOrderAgeHeader.textContent = 'Top Order Age';
            topOrderAgeHeader.title = 'Estimated age of the top competing order';
        }

        // Create "Total Price" header
        const totalPriceHeader = document.createElement('th');
        totalPriceHeader.classList.add('mwi-listing-price-header');
        totalPriceHeader.textContent = 'Total Price';

        // Create "Listed" header (if setting enabled)
        let listedHeader = null;
        if (showsMyListingsAge()) {
            listedHeader = document.createElement('th');
            listedHeader.classList.add('mwi-listing-price-header');
            listedHeader.textContent = 'Listed';
        }

        // Insert headers (order: Top Order Price, Top Order Age, Total Price, Listed)
        let insertIndex = 4;
        thead.insertBefore(topOrderHeader, thead.children[insertIndex++]);
        if (topOrderAgeHeader) {
            thead.insertBefore(topOrderAgeHeader, thead.children[insertIndex++]);
        }
        thead.insertBefore(totalPriceHeader, thead.children[insertIndex++]);
        if (listedHeader) {
            thead.insertBefore(listedHeader, thead.children[insertIndex++]);
        }
    }

    /**
     * Wire click-to-sort on all sortable table headers
     * @param {HTMLElement} tableNode - The listings table
     */
    wireHeaderSorting(tableNode) {
        const thead = tableNode.querySelector('thead tr');
        if (!thead) return;

        const SKIP_COLS = new Set(['chat link', 'cancel']);

        for (const th of thead.querySelectorAll('th')) {
            const rawText = th.textContent
                .trim()
                .toLowerCase()
                .replace(/\s*[▲▼#]$/, '')
                .trim();
            if (SKIP_COLS.has(rawText)) continue;

            const colKey = this._textToColKey(rawText);
            if (!colKey) continue;

            // Always refresh sortHeaders map (headers may be re-created by React)
            this.sortHeaders.set(colKey, th);

            if (th.dataset.mwiSortable) continue;

            th.dataset.mwiSortable = 'true';
            th.style.cursor = 'pointer';
            th.style.userSelect = 'none';
            th.title = `Click to sort by ${rawText}`;

            const onClick = () => this._handleHeaderClick(colKey, tableNode);
            this.sortHandlers.set(th, onClick);
            th.addEventListener('click', onClick);
        }
    }

    /** Give the game's own headers back: no click-to-sort, pointer or title once the feature is off */
    unwireHeaderSorting() {
        for (const th of document.querySelectorAll('th[data-mwi-sortable]')) {
            const onClick = this.sortHandlers.get(th);
            if (!onClick) continue;
            th.removeEventListener('click', onClick);
            this.sortHandlers.delete(th);
            delete th.dataset.mwiSortable;
            th.style.cursor = '';
            th.style.userSelect = '';
            th.removeAttribute('title');
        }
    }

    /** @returns {string|null} */
    _textToColKey(text) {
        const map = {
            status: 'status',
            type: 'type',
            progress: 'progress',
            price: 'price',
            'top order price': 'topOrderPrice',
            'top order age': 'topOrderAge',
            'total price': 'totalPrice',
            listed: 'listed',
            collect: 'collect',
        };
        return map[text] ?? null;
    }

    /** @returns {string} */
    _colKeyToBaseText(colKey) {
        const map = {
            status: 'Status',
            type: 'Type',
            progress: 'Progress',
            price: 'Price',
            topOrderPrice: 'Top Order Price',
            topOrderAge: 'Top Order Age',
            totalPrice: 'Total Price',
            listed: 'Listed',
            collect: 'Collect',
        };
        return map[colKey] ?? colKey;
    }

    /**
     * Handle a sortable header click — cycle direction or switch column
     * @param {string} colKey
     * @param {HTMLElement} tableNode
     */
    _handleHeaderClick(colKey, tableNode) {
        const tbody = tableNode.querySelector('tbody');
        if (!tbody) return;

        const rows = Array.from(tbody.querySelectorAll('tr'));
        if (rows.length === 0) return;

        // Re-capture when the saved order belongs to a stale tbody (React re-created the table);
        // appending those detached rows would duplicate the table with dead React handlers
        if (this.originalRowOrder.length === 0 || this.originalRowOrder[0].parentElement !== tbody) {
            // Rows already lifted by a pin would be remembered up there, and stay after being unpinned
            this.originalRowOrder = (rows.some(isRowPinned) && gameOrderRows(tbody)) || rows.slice();
        }

        if (this.activeSortColumn === colKey) {
            this.activeSortDirection = this._nextDirection(colKey, this.activeSortDirection);
        } else {
            if (this.activeSortColumn) {
                this._updateHeaderIndicator(this.activeSortColumn, null);
            }
            this.activeSortColumn = colKey;
            this.activeSortDirection = 'asc';
        }

        this._updateHeaderIndicator(colKey, this.activeSortDirection);

        if (this.activeSortDirection === null) {
            this.activeSortColumn = null;
            for (const row of this.originalRowOrder) {
                // A listing gone since the sort began took its row with it: putting that row back would show it again
                if (row.parentElement === tbody) tbody.appendChild(row);
            }
            for (const row of pinnedFirst(Array.from(tbody.querySelectorAll('tr')))) tbody.appendChild(row);
        } else {
            this._sortTable(tableNode, colKey, this.activeSortDirection);
        }
    }

    /**
     * Sort again by the column in force, for a row that has just been unpinned
     * @param {HTMLElement} tableNode - The listings table
     * @returns {boolean} False when no column sort is active
     */
    reapplySort(tableNode) {
        if (!this.activeSortColumn) return false;
        this._sortTable(tableNode, this.activeSortColumn, this.activeSortDirection);
        return true;
    }

    /** @returns {string|null} */
    _nextDirection(colKey, current) {
        if (current === 'asc') return 'desc';
        if (current === 'desc') return colKey === 'progress' ? 'sortIndex' : null;
        if (current === 'sortIndex') return null;
        return 'asc';
    }

    /**
     * Update the sort indicator on a header element
     * @param {string} colKey
     * @param {string|null} direction
     */
    _updateHeaderIndicator(colKey, direction) {
        const th = this.sortHeaders.get(colKey);
        if (!th) return;

        const base = this._colKeyToBaseText(colKey);
        if (!direction) {
            th.textContent = base;
        } else if (direction === 'asc') {
            th.textContent = `${base} ▲`;
        } else if (direction === 'desc') {
            th.textContent = `${base} ▼`;
        } else if (direction === 'sortIndex') {
            th.textContent = `${base} #`;
        }
    }

    /**
     * Sort table rows by column
     * @param {HTMLElement} tableNode
     * @param {string} colKey
     * @param {string} direction - 'asc' | 'desc' | 'sortIndex'
     */
    _sortTable(tableNode, colKey, direction) {
        const tbody = tableNode.querySelector('tbody');
        if (!tbody) return;

        const rows = Array.from(tbody.querySelectorAll('tr'));

        const sorted = rows.slice().sort((a, b) => {
            if (direction === 'sortIndex') {
                return this.getItemSortIndex(a) - this.getItemSortIndex(b);
            }

            const valA = this._getSortValue(a, colKey);
            const valB = this._getSortValue(b, colKey);

            if (typeof valA === 'string' && typeof valB === 'string') {
                const cmp = valA.localeCompare(valB);
                return direction === 'desc' ? -cmp : cmp;
            }

            // Push +Infinity (missing/unknown) to end regardless of direction
            if (valA === Infinity && valB !== Infinity) return 1;
            if (valB === Infinity && valA !== Infinity) return -1;

            const cmp = valA - valB;
            return direction === 'desc' ? -cmp : cmp;
        });

        for (const row of pinnedFirst(sorted)) {
            tbody.appendChild(row);
        }
    }

    /**
     * Get the numeric or string sort value for a row's column
     * @param {HTMLElement} row
     * @param {string} colKey
     * @returns {string|number}
     */
    _getSortValue(row, colKey) {
        switch (colKey) {
            case 'status':
                return row.children[0]?.textContent.trim().toLowerCase() ?? '';
            case 'type':
                return row.dataset.isSell === 'true' ? 1 : row.dataset.isSell === 'false' ? 0 : Infinity;
            case 'progress': {
                const cat = this.getItemCategory(row);
                const name = this.getItemNameForRow(row);
                return `${cat}|${name}`;
            }
            case 'price': {
                const p = Number(row.dataset.price);
                return isNaN(p) ? Infinity : p;
            }
            case 'topOrderPrice': {
                if (!row.dataset.mwiTopOrderPrice) return Infinity;
                const v = Number(row.dataset.mwiTopOrderPrice);
                return isNaN(v) || v < 0 ? Infinity : v;
            }
            case 'topOrderAge': {
                if (!row.dataset.mwiTopOrderAgeMs) return Infinity;
                const v = Number(row.dataset.mwiTopOrderAgeMs);
                return isNaN(v) || v < 0 ? Infinity : v;
            }
            case 'totalPrice': {
                if (!row.dataset.mwiTotalPrice) return Infinity;
                const v = Number(row.dataset.mwiTotalPrice);
                return isNaN(v) ? Infinity : v;
            }
            case 'listed': {
                if (!row.dataset.createdTimestamp) return Infinity;
                const t = new Date(row.dataset.createdTimestamp).getTime();
                return isNaN(t) ? Infinity : t;
            }
            case 'collect': {
                const coins = Number(row.dataset.unclaimedCoinCount) || 0;
                const items = Number(row.dataset.unclaimedItemCount) || 0;
                const price = Number(row.dataset.price) || 0;
                return coins + items * price;
            }
            default:
                return '';
        }
    }

    /**
     * Add listing data to row datasets for matching
     * @param {HTMLElement} tbody - Table body element
     */
    addDataToRows(tbody) {
        const listings = [...Object.values(this.allListings), ...Object.values(this.expiredListings)];
        const used = new Set();
        const rows = Array.from(tbody.querySelectorAll('tr'));

        // The game keys each row by its listing id: claim those first, so two identical listings
        // each keep their own, then match the rest (no key found) by item, price and quantity.
        const keyed = new Map();
        const idsByRow = listingIdsByRow(tbody);
        for (const row of rows) {
            const keyedListing = this._listingById(idsByRow.get(row));
            if (!keyedListing || used.has(keyedListing.id)) continue;
            used.add(keyedListing.id);
            keyed.set(row, keyedListing);
        }

        for (const row of rows) {
            const rowInfo = this.extractRowInfo(row);
            // An expired row takes only an expired listing's figures, so an identical live one keeps its own
            const rowExpired = this._isExpiredRow(row, idsByRow.get(row));

            // Find matching listing with improved criteria
            const matchedListing =
                keyed.get(row) ||
                listings.find((listing) => {
                    if (used.has(listing.id)) return false;
                    if (Boolean(this.expiredListings[listing.id]) !== rowExpired) return false;

                    // Basic matching criteria
                    const itemMatch = listing.itemHrid === rowInfo.itemHrid;
                    const enhancementMatch = listing.enhancementLevel === rowInfo.enhancementLevel;
                    const typeMatch = listing.isSell === rowInfo.isSell;
                    const priceMatch = !rowInfo.price || Math.abs(listing.price - rowInfo.price) < 0.01;

                    if (!itemMatch || !enhancementMatch || !typeMatch || !priceMatch) {
                        return false;
                    }

                    // If quantity info is available from row, use it for precise matching
                    if (rowInfo.filledQuantity !== null && rowInfo.orderQuantity !== null) {
                        const filledMatch = quantityShownAs(
                            listing.filledQuantity,
                            rowInfo.filledQuantity,
                            rowInfo.filledSuffixMultiplier
                        );
                        const orderMatch = quantityShownAs(
                            listing.orderQuantity,
                            rowInfo.orderQuantity,
                            rowInfo.orderSuffixMultiplier
                        );
                        const quantityMatch = filledMatch && orderMatch;
                        return quantityMatch;
                    }

                    // Fallback to basic match if no quantity info
                    return true;
                });

            if (matchedListing) {
                used.add(matchedListing.id);
                // Store listing data in row dataset
                row.dataset.listingId = matchedListing.id;
                row.dataset.itemHrid = matchedListing.itemHrid;
                row.dataset.enhancementLevel = matchedListing.enhancementLevel;
                row.dataset.isSell = matchedListing.isSell;
                row.dataset.price = matchedListing.price;
                row.dataset.orderQuantity = matchedListing.orderQuantity;
                row.dataset.filledQuantity = matchedListing.filledQuantity;
                row.dataset.createdTimestamp = matchedListing.createdTimestamp;
                row.dataset.unclaimedCoinCount = matchedListing.unclaimedCoinCount;
                row.dataset.unclaimedItemCount = matchedListing.unclaimedItemCount;
            } else {
                // No match - leave row without dataset (placeholder cells will be added)
            }
        }
    }

    /**
     * @param {string|number|undefined} id - Listing id
     * @returns {Object|undefined} The held listing, expired or not
     */
    _listingById(id) {
        return this.allListings[id] || this.expiredListings[id];
    }

    /**
     * Extract listing info from table row for matching
     * @param {HTMLElement} row - Table row element
     * @returns {Object} Extracted row info
     */
    extractRowInfo(row) {
        // Extract itemHrid from SVG use element
        let itemHrid = null;
        const useElements = row.querySelectorAll('use');
        for (const use of useElements) {
            const href = use.href && use.href.baseVal ? use.href.baseVal : '';
            if (href.includes('#')) {
                const idPart = href.split('#')[1];
                if (idPart && !idPart.toLowerCase().includes('coin')) {
                    itemHrid = `/items/${idPart}`;
                    break;
                }
            }
        }

        // Extract enhancement level
        let enhancementLevel = 0;
        const enhNode = row.querySelector('[class*="enhancementLevel"]');
        if (enhNode && enhNode.textContent) {
            const match = enhNode.textContent.match(/\+\s*(\d+)/);
            if (match) {
                enhancementLevel = Number(match[1]);
            }
        }

        // Detect isSell from type cell (2nd cell)
        let isSell = null;
        const typeCell = row.children[1];
        if (typeCell) {
            const text = (typeCell.textContent || '').toLowerCase();
            if (text.includes('sell')) {
                isSell = true;
            } else if (text.includes('buy')) {
                isSell = false;
            }
        }

        // Extract quantity (3rd cell) - format: "+7 0 / 1" or "0 / 1" or "62075 / 405K"
        let filledQuantity = null;
        let orderQuantity = null;
        let filledSuffixMultiplier = 1;
        let orderSuffixMultiplier = 1;
        const quantityCell = row.children[2];
        if (quantityCell) {
            let text = quantityCell.textContent.trim();
            // Strip leading enhancement level prefix (e.g., "+7" from "+70 / 1")
            text = text.replace(/^\+\d+\s*/, '');
            const parsed = parseQuantityCell(text);
            if (parsed) {
                filledQuantity = parsed.filledQuantity;
                orderQuantity = parsed.orderQuantity;
                filledSuffixMultiplier = parsed.filledSuffixMultiplier;
                orderSuffixMultiplier = parsed.orderSuffixMultiplier;
            }
        }

        // Extract price (4th cell before our inserts)
        let price = NaN;
        const priceNode = row.querySelector('[class*="price"]') || row.children[3];
        if (priceNode) {
            let text =
                priceNode.firstChild && priceNode.firstChild.textContent
                    ? priceNode.firstChild.textContent
                    : priceNode.textContent;
            text = String(text).trim();

            // Handle K/M/B/T suffixes (e.g., "340K" = 340000, "1.5M" = 1500000, "24B" = 24000000000,
            // "1.2T" = 1200000000000). T is checked first so it isn't missed — post-rework the max
            // listing price is 1T (was 100B), and without this "1.2T" fell through to multiplier 1.
            let multiplier = 1;
            if (text.toUpperCase().includes('T')) {
                multiplier = 1000000000000;
                text = text.replace(/T/gi, '');
            } else if (text.toUpperCase().includes('B')) {
                multiplier = 1000000000;
                text = text.replace(/B/gi, '');
            } else if (text.toUpperCase().includes('M')) {
                multiplier = 1000000;
                text = text.replace(/M/gi, '');
            } else if (text.toUpperCase().includes('K')) {
                multiplier = 1000;
                text = text.replace(/K/gi, '');
            }

            // Parse number handling both locale formats:
            // US: "3,172" or "3,172.50" (comma = thousands, dot = decimal)
            // EU: "3.172" or "3.172,50" (dot = thousands, comma = decimal)
            // Strategy: Find last dot/comma (decimal separator), remove all others (thousand separators)
            const lastDotIndex = text.lastIndexOf('.');
            const lastCommaIndex = text.lastIndexOf(',');
            const lastSeparatorIndex = Math.max(lastDotIndex, lastCommaIndex);

            let numStr;
            if (lastSeparatorIndex === -1) {
                // No separators, just extract digits
                numStr = text.replace(/[^0-9]/g, '');
            } else {
                // Has separator - determine if it's decimal or thousand separator
                const beforeSeparator = text.substring(0, lastSeparatorIndex);
                const afterSeparator = text.substring(lastSeparatorIndex + 1);

                // If there are 1-2 digits after separator, it's likely a decimal point
                // If there are exactly 3 digits after separator, it could be either (ambiguous)
                // If there are more than 3 digits, it's definitely a decimal point
                const digitsAfter = afterSeparator.replace(/[^0-9]/g, '').length;

                if (digitsAfter <= 2 && digitsAfter > 0) {
                    // Decimal separator (e.g., "3,172.50" or "3.172,50")
                    numStr = beforeSeparator.replace(/[^0-9]/g, '') + '.' + afterSeparator.replace(/[^0-9]/g, '');
                } else {
                    // Thousand separator or no decimal (e.g., "3,172" or "3.172")
                    numStr = text.replace(/[^0-9]/g, '');
                }
            }

            price = numStr ? Number(numStr) * multiplier : NaN;
        }

        return {
            itemHrid,
            enhancementLevel,
            isSell,
            price,
            filledQuantity,
            orderQuantity,
            filledSuffixMultiplier,
            orderSuffixMultiplier,
        };
    }

    /**
     * Add price display cells to each row
     * @param {HTMLElement} tbody - Table body element
     * @param {Map} priceCache - Pre-fetched price cache
     * @param {Set<number>} ownListingIds - User's own listing IDs (excluded from "top competing order")
     */
    addPriceDisplays(tbody, priceCache, ownListingIds = new Set()) {
        for (const row of tbody.querySelectorAll('tr')) {
            // Skip if displays already added
            if (row.querySelector('.mwi-listing-price-cell')) {
                continue;
            }

            const dataset = row.dataset;
            const hasMatchedListing = !!dataset.listingId;

            // Insert at index 4 (same as headers) to maintain alignment
            const insertIndex = 4;
            const insertBeforeCell = row.children[insertIndex] || null;

            if (hasMatchedListing) {
                // Matched row - create cells with actual data
                const itemHrid = dataset.itemHrid;
                const enhancementLevel = Number(dataset.enhancementLevel);
                const isSell = dataset.isSell === 'true';
                const price = Number(dataset.price);
                const orderQuantity = Number(dataset.orderQuantity);
                const filledQuantity = Number(dataset.filledQuantity);
                const unclaimedCoinCount = Number(dataset.unclaimedCoinCount) || 0;
                const unclaimedItemCount = Number(dataset.unclaimedItemCount) || 0;

                // Create Top Order Price cell
                const topOrderCell = this.createTopOrderPriceCell(
                    itemHrid,
                    enhancementLevel,
                    isSell,
                    price,
                    priceCache,
                    ownListingIds
                );
                row.insertBefore(topOrderCell, insertBeforeCell);

                // Create Top Order Age cell (if setting enabled)
                if (showsMyListingsAge()) {
                    const topOrderAgeCell = this.createTopOrderAgeCell(
                        itemHrid,
                        enhancementLevel,
                        isSell,
                        ownListingIds,
                        price
                    );
                    row.insertBefore(topOrderAgeCell, row.children[insertIndex + 1]);
                }

                // Create Total Price cell
                const currentInsertIndex = insertIndex + (showsMyListingsAge() ? 2 : 1);
                const totalPriceCell = this.createTotalPriceCell(
                    itemHrid,
                    isSell,
                    price,
                    orderQuantity,
                    filledQuantity,
                    unclaimedCoinCount,
                    unclaimedItemCount
                );
                row.insertBefore(totalPriceCell, row.children[currentInsertIndex]);

                // Create Listed Age cell (if setting enabled)
                if (showsMyListingsAge() && dataset.createdTimestamp) {
                    const listedInsertIndex = currentInsertIndex + 1;
                    const listedAgeCell = this.createListedAgeCell(dataset.createdTimestamp);
                    row.insertBefore(listedAgeCell, row.children[listedInsertIndex]);
                }

                // Stamp numeric sort values for column sorting
                row.dataset.mwiTotalPrice = String(
                    this._computeTotalPrice(
                        itemHrid,
                        isSell,
                        price,
                        orderQuantity,
                        filledQuantity,
                        unclaimedCoinCount,
                        unclaimedItemCount
                    )
                );
                const topOrderPriceVal = this._getTopOrderPrice(
                    itemHrid,
                    enhancementLevel,
                    isSell,
                    priceCache,
                    ownListingIds,
                    price
                );
                row.dataset.mwiTopOrderPrice =
                    topOrderPriceVal !== null && topOrderPriceVal >= 0 ? String(topOrderPriceVal) : '';
                if (showsMyListingsAge()) {
                    const ageMs = this._getTopOrderAgeMs(itemHrid, enhancementLevel, isSell, ownListingIds, price);
                    row.dataset.mwiTopOrderAgeMs = ageMs !== null ? String(ageMs) : '';
                }
            } else {
                // Unmatched row - create placeholder cells to prevent column misalignment
                const topOrderCell = this.createPlaceholderCell();
                row.insertBefore(topOrderCell, insertBeforeCell);

                if (showsMyListingsAge()) {
                    const topOrderAgeCell = this.createPlaceholderCell();
                    row.insertBefore(topOrderAgeCell, row.children[insertIndex + 1]);
                }

                const currentInsertIndex = insertIndex + (showsMyListingsAge() ? 2 : 1);
                const totalPriceCell = this.createPlaceholderCell();
                row.insertBefore(totalPriceCell, row.children[currentInsertIndex]);

                if (showsMyListingsAge()) {
                    const listedInsertIndex = currentInsertIndex + 1;
                    const listedAgeCell = this.createPlaceholderCell();
                    row.insertBefore(listedAgeCell, row.children[listedInsertIndex]);
                }
            }
        }
        syncListingScroll(tbody.closest('table'));
    }

    /**
     * Compute the total price value for a listing (shared by cell display and sort)
     */
    _computeTotalPrice(itemHrid, isSell, price, orderQuantity, filledQuantity, unclaimedCoinCount, unclaimedItemCount) {
        if (filledQuantity === orderQuantity) {
            if (isSell) return unclaimedCoinCount;
            // A filled buy cost what it paid: a crossed ask is paid at its own price and the difference waits on
            // the listing as coins. Same refund rule as the trade ledger
            const gross = unclaimedItemCount * price;
            return gross - buyRefund({ status: FILLED_STATUS, unclaimedCoinCount }, gross);
        }
        const taxRate = isSell ? (itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX) : 0;
        return (orderQuantity - filledQuantity) * Math.floor(calculatePriceAfterTax(price, taxRate));
    }

    /**
     * The market snapshot's competing price when it shows you have been beaten and
     * is newer than the opened-book cache — the undercut a stale book hides.
     *
     * The opened order book can exclude your own orders but is only as fresh as
     * the last time you opened the item. The snapshot (`marketplace.json`, kept
     * current on a timer, plus any Mooket refresh patch) is a single price that
     * cannot tell your order from a rival's — but a price better than your own is
     * a rival's by definition, never your own order. So when the snapshot is
     * fresher than the book and shows a price that beats you, it is a real
     * undercut the stale book is hiding, and safe to surface without opening the
     * item. When it does not beat you, the book's own-excluding figure is kept,
     * so this never shows your own order and never downgrades a fresher book.
     *
     * @param {string} itemHrid - Item
     * @param {number} enhancementLevel - Enhancement level
     * @param {boolean} isSell - Whether the listing is a sell
     * @param {number|null} ownPrice - The listing's own price
     * @param {number|null} bookUpdated - When the opened book was last refreshed, or null
     * @returns {{price: number, timestamp: number|null}|null}
     */
    _freshMarketBeat(itemHrid, enhancementLevel, isSell, ownPrice, bookUpdated) {
        if (typeof ownPrice !== 'number' || !(ownPrice > 0)) return null;

        const market = marketAPI.getPrice(itemHrid, enhancementLevel, { quote: true });
        const marketPrice = market ? (isSell ? market.ask : market.bid) : null;
        if (typeof marketPrice !== 'number' || !(marketPrice > 0)) return null;

        const beatsYou = isSell ? marketPrice < ownPrice : marketPrice > ownPrice;
        if (!beatsYou) return null;
        // A price better than THIS listing's is a rival's only if it is not another of your own: the snapshot
        // and the order-book patch both include your resting orders, so with two listings of one item and side
        // the dearer one would read the cheaper one as an undercut
        if (this._isOwnRestingPrice(itemHrid, enhancementLevel, isSell, marketPrice)) return null;

        const timestamp = marketAPI.getPriceTimestamp(itemHrid, enhancementLevel);
        const fresher = bookUpdated === null || (typeof timestamp === 'number' && timestamp > bookUpdated);
        if (!fresher) return null;

        return { price: marketPrice, timestamp };
    }

    /**
     * Whether one of your own still-resting listings of this item, level and side sits at exactly this price.
     * @param {string} itemHrid - Item
     * @param {number} enhancementLevel - Enhancement level
     * @param {boolean} isSell - Which side
     * @param {number} price - The price to look for
     * @returns {boolean}
     */
    _isOwnRestingPrice(itemHrid, enhancementLevel, isSell, price) {
        // A live-server snapshot on a test client is a foreign quote: your listings are test-server ones, so
        // neither a price match nor the page server's band says anything about it
        if (marketAPI.liveSourced) return false;
        return Object.values(this.allListings || {}).some(
            (listing) =>
                listing &&
                Boolean(listing.isSell) === Boolean(isSell) &&
                listing.itemHrid === itemHrid &&
                (listing.enhancementLevel || 0) === (enhancementLevel || 0) &&
                // getPrice clamps the snapshot into the tradable band, while a listing keeps its raw price:
                // with asks at 90 and 100 and the band's top at 80 the snapshot reads 80, which neither
                // raw price equals. Clamp each candidate the same way before comparing
                clampToBand(listing.price, itemHrid, enhancementLevel || 0) === price &&
                (listing.orderQuantity || 0) > (listing.filledQuantity || 0)
        );
    }

    /**
     * Get the top competing order price for a listing (shared by cell display and sort)
     * @returns {number|null} Price or null if unavailable
     */
    _getTopOrderPrice(itemHrid, enhancementLevel, isSell, priceCache, ownListingIds, ownPrice = null) {
        return (
            this._getTopOrder(itemHrid, enhancementLevel, isSell, priceCache, ownListingIds, ownPrice)?.price ?? null
        );
    }

    /**
     * The top competing order for a listing, and whether it stands ahead of the listing's own price.
     * @returns {{price: number, beaten: boolean}|null} Null when no competing price is known
     */
    _getTopOrder(itemHrid, enhancementLevel, isSell, priceCache, ownListingIds, ownPrice = null) {
        const aheadOfYou = (price) => typeof ownPrice === 'number' && (isSell ? price < ownPrice : price > ownPrice);
        const cacheEntry = estimatedListingAge.orderBooksCache[itemHrid];
        let bookPrice = null;
        let bookBeaten = false;
        // The opened book was read and nobody but you is resting on this side
        let bookHasNoCompetitor = false;
        const bookUpdated = cacheEntry?.lastUpdated ?? null;
        if (cacheEntry) {
            const orderBookData = cacheEntry.data || cacheEntry;
            if (orderBookData?.orderBooks) {
                const orderBook = orderBookData.orderBooks[enhancementLevel] ?? null;
                if (orderBook) {
                    const topOrders = isSell ? orderBook.asks : orderBook.bids;
                    const topCompeting = topOrders?.find((o) => !ownListingIds.has(o.listingId));
                    // Banded: a days-stale cached book can quote a price the
                    // tradable range has since moved away from, and no order
                    // could reach it today. The other two sources come through
                    // marketAPI.getPrice, which already clamps.
                    if (topCompeting) {
                        bookPrice = clampToBand(topCompeting.price, itemHrid, enhancementLevel);
                        // Who is ahead is the raw prices' business: with your sell at 570, a rival's at 580
                        // and a range topping out at 555, the banded 555 would read as an undercut
                        bookBeaten = aheadOfYou(topCompeting.price);
                    } else {
                        bookHasNoCompetitor = true;
                    }
                }
            }
        }

        // A fresh undercut in the snapshot beats a staler book's reading
        const beat = this._freshMarketBeat(itemHrid, enhancementLevel, isSell, ownPrice, bookUpdated);
        if (beat) return { price: beat.price, beaten: true };
        if (bookPrice !== null) return { price: bookPrice, beaten: bookBeaten };
        // The snapshot cannot tell your order from a rival's, so with the book saying
        // you are alone on this side it would only echo your own price back — and
        // contradict the age cell beside it, which reads "None" for the same book
        if (bookHasNoCompetitor) return null;

        const key = `${itemHrid}:${enhancementLevel}`;
        const quote = priceCache.get(key);
        const price = quote ? (isSell ? quote.ask : quote.bid) : null;
        if (typeof price !== 'number') return null;
        const beaten = aheadOfYou(price);
        // A better price that is another listing of yours says nothing about a rival (see _freshMarketBeat)
        if (beaten && this._isOwnRestingPrice(itemHrid, enhancementLevel, isSell, price)) return null;
        return { price, beaten };
    }

    /**
     * Get the top competing order age in ms for a listing (shared by cell display and sort)
     * Returns -1 if no competing orders exist, null if data unavailable
     * @returns {number|null}
     */
    _getTopOrderAgeMs(itemHrid, enhancementLevel, isSell, ownListingIds, ownPrice = null) {
        const cacheEntry = estimatedListingAge.orderBooksCache[itemHrid];
        const bookUpdated = cacheEntry?.lastUpdated ?? null;

        // When a fresh snapshot undercut overrode the price, its age is the
        // snapshot's, not the stale book's — otherwise the column would read a
        // just-seen price beside a days-old age
        const beat = this._freshMarketBeat(itemHrid, enhancementLevel, isSell, ownPrice, bookUpdated);
        if (beat) return typeof beat.timestamp === 'number' ? Math.max(0, Date.now() - beat.timestamp) : null;

        if (!cacheEntry) return null;
        const orderBookData = cacheEntry.data || cacheEntry;
        if (!orderBookData || !orderBookData.orderBooks || orderBookData.orderBooks.length === 0) return null;

        const orderBook = orderBookData.orderBooks[enhancementLevel] ?? null;
        if (!orderBook) return null;

        const topOrders = isSell ? orderBook.asks : orderBook.bids;
        if (!topOrders || topOrders.length === 0) return -1;

        const topOrder = topOrders.find((o) => !ownListingIds.has(o.listingId));
        if (!topOrder) return -1;

        return serverNow() - estimatedListingAge.estimateTimestamp(topOrder.listingId);
    }

    /**
     * Create Top Order Price cell
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level
     * @param {boolean} isSell - Is sell order
     * @param {number} price - Listing price
     * @param {Map} priceCache - Pre-fetched price cache (fallback)
     * @param {Set<number>} ownListingIds - User's own listing IDs to exclude
     * @returns {HTMLElement} Table cell element
     */
    createTopOrderPriceCell(itemHrid, enhancementLevel, isSell, price, priceCache, ownListingIds = new Set()) {
        const topOrder = this._getTopOrder(itemHrid, enhancementLevel, isSell, priceCache, ownListingIds, price);
        const lastUpdated = estimatedListingAge.orderBooksCache[itemHrid]?.lastUpdated ?? null;

        if (!topOrder) {
            return createStyledCell(coinFormatter(null), '#004FFF');
        }

        const color = topOrder.beaten ? '#FF0000' : '#00FF00';
        const title = lastUpdated ? estimatedListingAge.getStalenessTooltip(lastUpdated) : undefined;

        return createStyledCell(
            formatKMB(topOrder.price, config.getSettingValue('market_listingPricePrecision', 1)),
            color,
            { title }
        );
    }

    /**
     * Create Top Order Age cell
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level
     * @param {boolean} isSell - Is sell order
     * @param {Set<number>} ownListingIds - User's own listing IDs to exclude
     * @returns {HTMLElement} Table cell element
     */
    createTopOrderAgeCell(itemHrid, enhancementLevel, isSell, ownListingIds = new Set(), price = null) {
        const cacheEntry = estimatedListingAge.orderBooksCache[itemHrid];
        if (!cacheEntry) return createStyledCell('N/A', config.COLOR_TEXT_SECONDARY, { fontSize: '0.9em' });

        const lastUpdated = cacheEntry.lastUpdated;
        const ageMs = this._getTopOrderAgeMs(itemHrid, enhancementLevel, isSell, ownListingIds, price);

        if (ageMs === null) return createStyledCell('N/A', config.COLOR_TEXT_SECONDARY, { fontSize: '0.9em' });
        if (ageMs === -1) return createStyledCell('None', '#00FF00', { fontSize: '0.9em' });

        // Written the way the listing-age format setting asks, like the "Listed"
        // column beside it and the order book's own age column. This one kept
        // formatting elapsed time whatever the format said, so choosing
        // Date/Time changed two of the three age displays and left this one.
        // The tilde stays either way: the age is an estimate, not a reading.
        const formatted = formatListingTimestamp(serverNow() - ageMs);
        return createStyledCell(`~${formatted}`, estimatedListingAge.getStalenessColor(lastUpdated), {
            fontSize: '0.9em',
            title: lastUpdated ? estimatedListingAge.getStalenessTooltip(lastUpdated) : undefined,
        });
    }

    /**
     * Create Total Price cell
     * @param {string} itemHrid - Item HRID
     * @param {boolean} isSell - Is sell order
     * @param {number} price - Unit price
     * @param {number} orderQuantity - Total quantity ordered
     * @param {number} filledQuantity - Quantity already filled
     * @param {number} unclaimedCoinCount - Unclaimed coins (for filled sell orders)
     * @param {number} unclaimedItemCount - Unclaimed items (for filled buy orders)
     * @returns {HTMLElement} Table cell element
     */
    createTotalPriceCell(
        itemHrid,
        isSell,
        price,
        orderQuantity,
        filledQuantity,
        unclaimedCoinCount,
        unclaimedItemCount
    ) {
        const totalPrice = this._computeTotalPrice(
            itemHrid,
            isSell,
            price,
            orderQuantity,
            filledQuantity,
            unclaimedCoinCount,
            unclaimedItemCount
        );
        return createStyledCell(
            formatKMB(totalPrice, config.getSettingValue('market_listingPricePrecision', 1)),
            this.getAmountColor(totalPrice)
        );
    }

    /**
     * Create Listed Age cell
     * @param {string} createdTimestamp - ISO timestamp when listing was created
     * @returns {HTMLElement} Table cell element
     */
    createListedAgeCell(createdTimestamp) {
        // Written the way the listing-age format setting asks — this column used
        // to format elapsed time unconditionally, so picking Date/Time did
        // nothing here while the order book honoured it
        const createdDate = new Date(createdTimestamp);
        return createStyledCell(formatListingTimestamp(createdDate.getTime()), config.COLOR_TEXT_SECONDARY);
    }

    /**
     * Create placeholder cell for unmatched rows
     * @returns {HTMLElement} Empty table cell element
     */
    createPlaceholderCell() {
        return createStyledCell('N/A', config.COLOR_TEXT_SECONDARY, { fontSize: '0.9em' });
    }

    /**
     * Get color for amount based on magnitude
     * @param {number} amount - Amount value
     * @returns {string} Color code
     */
    getAmountColor(amount) {
        if (amount >= 1000000) return config.COLOR_LISTING_PRICE_1M;
        if (amount >= 100000) return config.COLOR_LISTING_PRICE_100K;
        if (amount >= 10000) return config.COLOR_LISTING_PRICE_10K;
        return config.COLOR_LISTING_PRICE_LOW;
    }

    /**
     * Get item category for a row (for sorting)
     * @param {HTMLElement} row - Table row element
     * @returns {string} Category HRID
     */
    getItemCategory(row) {
        const itemHrid = row.dataset.itemHrid;
        if (itemHrid) {
            const details = dataManager.getItemDetails(itemHrid);
            if (details?.categoryHrid) return details.categoryHrid;
        }
        return '';
    }

    /**
     * Get item sortIndex for a row
     * @param {HTMLElement} row - Table row element
     * @returns {number} Sort index (defaults to Infinity for unknowns)
     */
    getItemSortIndex(row) {
        const itemHrid = row.dataset.itemHrid;
        if (itemHrid) {
            const details = dataManager.getItemDetails(itemHrid);
            if (details?.sortIndex !== undefined) return details.sortIndex;
        }
        return Infinity;
    }

    /**
     * Get display name for a row's item (for sorting)
     * @param {HTMLElement} row - Table row element
     * @returns {string} Item name (lowercase for consistent sorting)
     */
    getItemNameForRow(row) {
        const itemHrid = row.dataset.itemHrid;
        if (itemHrid) {
            const details = dataManager.getItemDetails(itemHrid);
            if (details?.name) return details.name.toLowerCase();
        }
        // Fallback: extract from SVG href
        const use = row.querySelector('use');
        if (use) {
            const href = use.href?.baseVal || '';
            const id = href.split('#')[1] || '';
            return id.replace(/_/g, ' ');
        }
        return '';
    }

    /**
     * Put other scripts' markers against each of your live listings.
     *
     * Market History can only offer a mark on a listing that has finished,
     * because adopting one still working would take the fills so far and stop
     * watching. This is the other half: an order that is still running is
     * exactly the one worth marking ahead of time, so whatever it fills is
     * counted as it happens rather than reconstructed afterwards.
     *
     * Appended past the last column rather than inserted among them — the price
     * cells are placed by index arithmetic, and a column inserted into the
     * middle of that would silently misalign them.
     *
     * No setting guards this. Nothing appears unless a script has registered a
     * marker, so a switch would only ever be turned on by someone who had
     * already installed the thing that draws it.
     *
     * @param {HTMLElement} tableNode - The listings table
     * @param {HTMLElement} tbody - Its body
     */
    addListingMarkers(tableNode, tbody) {
        const markers = listingMarkers.all();
        if (!markers.length) return;

        const thead = tableNode.querySelector('thead tr');
        if (thead && !thead.querySelector('.mwi-listing-marker-header')) {
            for (const _marker of markers) {
                const th = document.createElement('th');
                th.classList.add('mwi-listing-marker-header');
                // Unlabelled on purpose: the meaning belongs to whichever script
                // registered it, and this table has no business naming it
                th.textContent = '';
                thead.appendChild(th);
            }
        }

        for (const row of tbody.querySelectorAll('tr')) {
            if (row.querySelector('.mwi-listing-marker-cell')) continue;
            const listing = this._listingById(row.dataset.listingId);
            for (const marker of markers) {
                const cell = document.createElement('td');
                cell.classList.add('mwi-listing-marker-cell');
                cell.dataset.markerName = marker.name;
                cell.style.cssText = 'padding: 4px 4px; text-align: center;';
                // A row that could not be matched to a listing gets an empty
                // cell rather than none, so the columns still line up
                if (listing) this.fillMarkerCell(cell, marker, listing, tableNode);
                row.appendChild(cell);
            }
        }
    }

    /**
     * Draw one marker's toggle for one listing.
     * @param {HTMLElement} cell - The cell to fill
     * @param {Object} marker - Registered marker
     * @param {Object} listing - The listing this row shows
     * @param {HTMLElement} tableNode - The table, for redrawing after a toggle
     */
    fillMarkerCell(cell, marker, listing, tableNode) {
        cell.textContent = '';
        const state = markerStateFor(
            marker,
            listing,
            (name, error) => console.error(`[ListingPriceDisplay] Listing marker "${name}" failed:`, error),
            MY_LISTINGS_SURFACE
        );
        if (!state) return;

        const button = document.createElement('button');
        button.textContent = state.glyph;
        button.title = state.title;
        button.style.cssText =
            'background:none; border:none; cursor:pointer; font-size:14px; line-height:1; ' +
            `padding:2px 4px; color:${state.active ? state.color || '#ffc866' : '#555'};`;
        button.addEventListener('click', async (e) => {
            e.stopPropagation();
            try {
                await marker.onToggle(listing, MY_LISTINGS_SURFACE);
            } catch (error) {
                console.error(`[ListingPriceDisplay] Listing marker "${marker.name}" toggle failed:`, error);
            }
            // Marking one listing can change how others read — a decision is
            // about the item, not the row — so every marker cell is redrawn
            this.refreshMarkerCells(tableNode);
        });
        cell.appendChild(button);
    }

    /**
     * Redraw every marker toggle in the table from current state.
     * @param {HTMLElement} tableNode - The listings table
     */
    refreshMarkerCells(tableNode) {
        const byName = new Map(listingMarkers.all().map((marker) => [marker.name, marker]));
        for (const cell of tableNode.querySelectorAll('.mwi-listing-marker-cell')) {
            const marker = byName.get(cell.dataset.markerName);
            const listing = this._listingById(cell.parentElement?.dataset.listingId);
            if (marker && listing) this.fillMarkerCell(cell, marker, listing, tableNode);
        }
    }

    /**
     * Clear all injected displays
     */
    clearDisplays() {
        document.querySelectorAll('.mwi-listing-prices-set').forEach((table) => {
            table.classList.remove('mwi-listing-prices-set');
        });
        document.querySelectorAll('.mwi-listing-price-header').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-listing-price-cell').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-listing-marker-header').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-listing-marker-cell').forEach((el) => el.remove());
        releaseListingScroll(document.documentElement);
        for (const colKey of this.sortHeaders.keys()) {
            this._updateHeaderIndicator(colKey, null);
        }
        this.sortHeaders = new Map();
        this.activeSortColumn = null;
        this.activeSortDirection = null;
        this.originalRowOrder = [];
    }

    /**
     * Disable the listing price display
     */
    disable() {
        try {
            // Disconnect all per-tbody MutationObservers
            for (const observer of this.tbodyObservers.values()) {
                observer.disconnect();
            }
            this.tbodyObservers.clear();

            this.cleanupRegistry.cleanupAll();
            this.clearDisplays();
            this.unwireHeaderSorting();
            this.allListings = {};
            this.expiredListings = {};
            this.activeRefreshes = new WeakSet();
            this.isInitialized = false;
        } catch (error) {
            console.error('[Listing Price Display] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const listingPriceDisplay = new ListingPriceDisplay();

export default listingPriceDisplay;

export { parseQuantityCell };
