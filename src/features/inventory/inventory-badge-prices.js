/**
 * Inventory Badge Prices Module
 * Shows ask/bid price badges on inventory item icons
 * Works independently of inventory sorting feature
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import marketAPI from '../../api/marketplace.js';
import { pricesMoved } from '../../utils/price-change.js';
import { formatKMB } from '../../utils/formatters.js';
import dataManager from '../../core/data-manager.js';
import inventoryBadgeManager from './inventory-badge-manager.js';
import { BADGE_MODE_SETTING, showsItemPriceBadges } from './inventory-badge-mode.js';
import inventorySort from './inventory-sort.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { tileBadgeFontCSS, PAIRED_BADGE_ZOOM_CAP } from '../../utils/tile-badge-text.js';
import { setTextIfChanged } from '../../utils/text-if-changed.js';

/**
 * InventoryBadgePrices class manages price badge overlays on inventory items
 */
class InventoryBadgePrices {
    constructor() {
        this.unregisterHandlers = [];
        this.currentInventoryElem = null;
        this.warnedItems = new Set();
        this.isCalculating = false;
        this.isInitialized = false;
        this.itemsUpdatedHandler = null;
        this.itemsUpdatedDebounceTimer = null; // Debounce timer for items_updated events
        this.priceUpdateHandler = null; // Handler for market price updates
        this.priceUpdateDebounceTimer = null; // Debounce timer for price updates
        this.DEBOUNCE_DELAY = 300; // 300ms debounce for event handlers
        this.timerRegistry = createTimerRegistry();
    }

    /**
     * Setup setting change listener (always active, even when feature is disabled)
     */
    setupSettingListener() {
        // Listen for main toggle changes — one value of the shared badge setting
        config.onSettingChange(BADGE_MODE_SETTING, () => {
            if (showsItemPriceBadges()) {
                this.initialize();
            } else {
                this.disable();
            }
        });

        config.onSettingChange('color_invBadge_bid', () => {
            if (this.isInitialized) {
                this.refresh();
            }
        });

        config.onSettingChange('color_invBadge_ask', () => {
            if (this.isInitialized) {
                this.refresh();
            }
        });
    }

    /**
     * Initialize badge prices feature
     */
    initialize() {
        if (!showsItemPriceBadges()) {
            return;
        }

        if (this.isInitialized) {
            return;
        }

        this.isInitialized = true;

        // Check if inventory is already open. @run-at document-start: an inventory rendered
        // before the shared observer attaches to document.body is invisible to the class
        // watcher, so the catch-up waits for its actual-ready signal (immediate if attached).
        this.unregisterHandlers.push(
            domObserver.onReady('InventoryBadgePricesCatchUp', () => {
                const existingInv = document.querySelector('[class*="Inventory_items"]');
                if (existingInv) {
                    this.currentInventoryElem = existingInv;
                    this.updateBadges();
                }
            })
        );

        // Watch for inventory panel
        const unregister = domObserver.onClass('InventoryBadgePrices', 'Inventory_items', (elem) => {
            this.currentInventoryElem = elem;
            this.updateBadges();
        });
        this.unregisterHandlers.push(unregister);

        // Register with badge manager for coordinated rendering
        inventoryBadgeManager.registerProvider(
            'inventory-badge-prices',
            (itemElem) => this.renderBadgesForItem(itemElem),
            100 // Priority: render after stack prices
        );

        // Store handler reference for cleanup with debouncing
        this.itemsUpdatedHandler = () => {
            clearTimeout(this.itemsUpdatedDebounceTimer);
            this.itemsUpdatedDebounceTimer = setTimeout(() => {
                if (this.currentInventoryElem) {
                    inventoryBadgeManager.invalidateInventoryLookup();
                    this.updateBadges();
                }
            }, this.DEBOUNCE_DELAY);
        };

        // Listen for inventory changes to recalculate prices
        dataManager.on('items_updated', this.itemsUpdatedHandler);

        // Listen for market data updates
        this.setupMarketDataListener();
    }

    /**
     * Setup listener for market data updates
     */
    setupMarketDataListener() {
        // A moved price reprices the badges. With Inventory Sort on, its own price listener drives the
        // render and updateBadges() stands down; with it off, nothing else did, and the badges kept the
        // prices they were drawn with until the inventory itself changed.
        this.priceUpdateHandler = (change) => {
            if (!pricesMoved(change)) return;
            clearTimeout(this.priceUpdateDebounceTimer);
            this.priceUpdateDebounceTimer = setTimeout(() => {
                if (this.currentInventoryElem && this.isInitialized) {
                    this.updateBadges();
                }
            }, 500);
        };
        marketAPI.on(this.priceUpdateHandler);

        if (!marketAPI.isLoaded()) {
            let retryCount = 0;
            const maxRetries = 10;
            const retryInterval = 500;

            const retryCheck = setInterval(() => {
                retryCount++;

                if (marketAPI.isLoaded()) {
                    clearInterval(retryCheck);
                    if (this.currentInventoryElem) {
                        this.updateBadges();
                    }
                } else if (retryCount >= maxRetries) {
                    console.warn('[InventoryBadgePrices] Market data still not available after', maxRetries, 'retries');
                    clearInterval(retryCheck);
                }
            }, retryInterval);

            this.timerRegistry.registerInterval(retryCheck);
        }
    }

    /**
     * Update all price badges (delegates to badge manager)
     * Skips rendering if InventorySort is active (it already handles badge rendering)
     */
    async updateBadges() {
        // Skip if InventorySort is active - it already calls renderAllBadges() in applyCurrentSort()
        // This prevents duplicate calculations when both modules are enabled
        if (inventorySort.isInitialized && config.getSetting('invSort')) {
            return;
        }

        await inventoryBadgeManager.renderAllBadges();
    }

    /**
     * Render price badges for a single item (called by badge manager)
     * @param {Element} itemElem - Item container element
     */
    renderBadgesForItem(itemElem) {
        // Get per-item prices from dataset
        const bidPrice = parseFloat(itemElem.dataset.bidPrice) || 0;
        const askPrice = parseFloat(itemElem.dataset.askPrice) || 0;

        // Create or update bid badge
        const existingBid = itemElem.querySelector('.mwi-badge-price-bid');
        if (bidPrice > 0) {
            if (existingBid) {
                setTextIfChanged(existingBid, formatKMB(Math.round(bidPrice), 0));
            } else {
                this.renderPriceBadge(itemElem, bidPrice, 'bid');
            }
        } else if (existingBid) {
            existingBid.remove();
        }

        // Create or update ask badge
        const existingAsk = itemElem.querySelector('.mwi-badge-price-ask');
        if (askPrice > 0) {
            if (existingAsk) {
                setTextIfChanged(existingAsk, formatKMB(Math.round(askPrice), 0));
            } else {
                this.renderPriceBadge(itemElem, askPrice, 'ask');
            }
        } else if (existingAsk) {
            existingAsk.remove();
        }
    }

    /**
     * Render all badges (legacy method - now delegates to manager)
     */
    renderBadges() {
        inventoryBadgeManager.renderAllBadges();
    }

    /**
     * Render price badge on item
     * @param {Element} itemElem - Item container element
     * @param {number} price - Per-item price
     * @param {string} type - 'bid' or 'ask'
     */
    renderPriceBadge(itemElem, price, type) {
        itemElem.style.position = 'relative';

        const badge = document.createElement('div');
        badge.className = `mwi-badge-price-${type}`;

        // Position: vertically centered on left (ask) or right (bid)
        const isAsk = type === 'ask';
        const color = isAsk ? config.COLOR_INVBADGE_ASK : config.COLOR_INVBADGE_BID;

        badge.style.cssText = `
            position: absolute;
            top: 50%;
            transform: translateY(-50%);
            ${isAsk ? 'left: 2px;' : 'right: 2px;'}
            z-index: 1;
            color: ${color};
            ${tileBadgeFontCSS(0.7, PAIRED_BADGE_ZOOM_CAP)}
            font-weight: bold;
            text-align: ${isAsk ? 'left' : 'right'};
            pointer-events: none;
            text-shadow: -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000, 0 0 3px #000;
        `;
        badge.textContent = formatKMB(Math.round(price), 0);

        const itemInner = itemElem.querySelector('[class*="Item_item"]');
        if (itemInner) {
            itemInner.appendChild(badge);
        }
    }

    /**
     * Refresh badges (called when settings change)
     */
    refresh() {
        // Clear badge manager's processed tracking to force re-render
        inventoryBadgeManager.clearProcessedTracking();

        // Remove all existing badges so they can be recreated with new settings
        const badges = document.querySelectorAll('.mwi-badge-price-bid, .mwi-badge-price-ask');
        badges.forEach((badge) => badge.remove());

        // Trigger re-render
        this.updateBadges();
    }

    /**
     * Disable and cleanup
     */
    disable() {
        try {
            // Clear debounce timer
            clearTimeout(this.itemsUpdatedDebounceTimer);
            this.itemsUpdatedDebounceTimer = null;

            if (this.itemsUpdatedHandler) {
                dataManager.off('items_updated', this.itemsUpdatedHandler);
                this.itemsUpdatedHandler = null;
            }

            clearTimeout(this.priceUpdateDebounceTimer);
            this.priceUpdateDebounceTimer = null;
            if (this.priceUpdateHandler) {
                marketAPI.off(this.priceUpdateHandler);
                this.priceUpdateHandler = null;
            }

            inventoryBadgeManager.unregisterProvider('inventory-badge-prices');

            const badges = document.querySelectorAll('.mwi-badge-price-bid, .mwi-badge-price-ask');
            badges.forEach((badge) => badge.remove());

            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];

            this.timerRegistry.clearAll();

            this.currentInventoryElem = null;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Inventory Badge Prices] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const inventoryBadgePrices = new InventoryBadgePrices();

inventoryBadgePrices.setupSettingListener();

export default inventoryBadgePrices;
