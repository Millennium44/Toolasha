/**
 * Market Item Count Display Module
 *
 * Shows inventory count on market item tiles
 * Ported from Ranged Way Idle's visibleItemCountMarket feature
 */

import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';

/**
 * Key one item at one enhancement level in the count map.
 * @param {string} itemHrid
 * @param {number} [enhancementLevel=0]
 * @returns {string}
 */
/**
 * Add copies of an item to the count map, plain (+0) and enhanced kept apart.
 * @param {Object} map - itemHrid → {plain, enhanced}, mutated
 * @param {string} itemHrid
 * @param {number} enhancementLevel
 * @param {number} count
 */
function addCopies(map, itemHrid, enhancementLevel, count) {
    const entry = (map[itemHrid] ??= { plain: 0, enhanced: 0 });
    if (Number(enhancementLevel) > 0) entry.enhanced += count;
    else entry.plain += count;
}

class ItemCountDisplay {
    constructor() {
        this.unregisterObserver = null;
        this.unregisterReady = null;
        this.isInitialized = false;
        this.itemsUpdatedHandler = null;
    }

    /**
     * Initialize the item count display
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('market_visibleItemCount')) {
            return;
        }

        this.isInitialized = true;
        this.setupObserver();
        this.setupInventoryListener();
    }

    /**
     * Setup DOM observer to watch for market panels
     */
    setupObserver() {
        // Watch for market items container
        this.unregisterObserver = domObserver.onClass(
            'ItemCountDisplay',
            'MarketplacePanel_marketItems',
            (marketContainer) => {
                this.updateItemCounts(marketContainer);
            }
        );

        // Check for an existing market container. @run-at document-start: a container rendered
        // before the shared observer attaches to document.body is invisible to the class
        // watcher, so the catch-up waits for its actual-ready signal (immediate if attached).
        this.unregisterReady = domObserver.onReady('ItemCountDisplayCatchUp', () => {
            const existingContainer = document.querySelector('[class*="MarketplacePanel_marketItems"]');
            if (existingContainer) {
                this.updateItemCounts(existingContainer);
            }
        });
    }

    /**
     * Listen for inventory changes and refresh counts
     */
    setupInventoryListener() {
        let debounceTimer = null;
        const scheduleUpdate = () => {
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                const container = document.querySelector('[class*="MarketplacePanel_marketItems"]');
                if (container) {
                    this.updateItemCounts(container);
                }
            }, 250);
        };
        this.itemsUpdatedHandler = scheduleUpdate;
        dataManager.on('items_updated', this.itemsUpdatedHandler);

        // The marketplace panel is not tied to any one character, so a browser
        // running several characters (1 main + 3 ironcow, say) that keeps it
        // open across a character switch never gets a childList mutation or an
        // 'items_updated' out of the switch itself — the container is already
        // there, and `character_switched` fires before the new character's
        // inventory has even loaded. Without this, the tile counts kept
        // showing the previous character's inventory until some unrelated
        // items_updated happened to arrive for the new one. `character_initialized`
        // fires once the new character's data (characterItems included) is in.
        this.characterInitializedHandler = scheduleUpdate;
        dataManager.on('character_initialized', this.characterInitializedHandler);

        this._clearInventoryDebounce = () => {
            if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
            }
        };
    }

    /**
     * Update item counts for all items in market container
     * @param {HTMLElement} marketContainer - The market items container
     */
    updateItemCounts(marketContainer) {
        // Build item count map from inventory
        const itemCountMap = this.buildItemCountMap();

        // Find all clickable item tiles
        const itemTiles = marketContainer.querySelectorAll('[class*="Item_clickable"]');

        for (const itemTile of itemTiles) {
            this.updateSingleItem(itemTile, itemCountMap);
        }
    }

    /**
     * Build a map of itemHrid → count from inventory
     * @returns {Object} Map of itemHrid to {plain, enhanced} counts
     */
    buildItemCountMap() {
        const itemCountMap = {};
        const inventory = dataManager.getInventory();
        const includeEquipped = config.getSetting('market_visibleItemCountIncludeEquipped');

        if (!inventory) {
            return itemCountMap;
        }

        // Count inventory items only, plain and enhanced apart: a +5 sword is not read as a plain sword, but
        // market tiles cover every level of an item, so it still counts as held
        for (const item of inventory) {
            if (!item.itemHrid || item.itemLocationHrid !== '/item_locations/inventory') continue;
            addCopies(itemCountMap, item.itemHrid, item.enhancementLevel, item.count || 0);
        }

        // Optionally include equipped items
        if (includeEquipped) {
            const equipment = dataManager.getEquipment();
            if (equipment) {
                for (const slot of equipment.values()) {
                    if (slot && slot.itemHrid) {
                        addCopies(itemCountMap, slot.itemHrid, slot.enhancementLevel, 1);
                    }
                }
            }
        }

        return itemCountMap;
    }

    /**
     * Update a single item tile with count
     * @param {HTMLElement} itemTile - The item tile element
     * @param {Object} itemCountMap - Map from {@link buildItemCountMap}
     */
    updateSingleItem(itemTile, itemCountMap) {
        // Extract item HRID from SVG use element
        const useElement = itemTile.querySelector('use');
        if (!useElement || !useElement.href || !useElement.href.baseVal) {
            return;
        }

        // Extract item ID from href (e.g., "#iron_bar" -> "iron_bar")
        const itemId = useElement.href.baseVal.split('#')[1];
        if (!itemId) {
            return;
        }

        const itemHrid = `/items/${itemId}`;
        // A market tile covers every level of the item: plain copies are the number at the bottom right, as
        // before, and enhanced copies a small gold "+N" at the top right, so neither is read as the other
        const { plain, enhanced } = itemCountMap[itemHrid] || { plain: 0, enhanced: 0 };

        // Find or create count display element
        let countDiv = itemTile.querySelector('.mwi-item-count');
        if (!countDiv) {
            countDiv = document.createElement('div');
            countDiv.className = 'mwi-item-count';
            itemTile.appendChild(countDiv);

            // Set positioning (only on first creation)
            itemTile.style.position = 'relative';
            countDiv.style.position = 'absolute';
            countDiv.style.bottom = '-1px';
            countDiv.style.right = '2px';
            countDiv.style.textAlign = 'right';
            countDiv.style.fontSize = '0.85em';
            countDiv.style.fontWeight = 'bold';
            countDiv.style.pointerEvents = 'none';
        }
        let enhancedDiv = itemTile.querySelector('.mwi-item-count-enh');
        if (!enhancedDiv) {
            enhancedDiv = document.createElement('div');
            enhancedDiv.className = 'mwi-item-count-enh';
            itemTile.appendChild(enhancedDiv);
            enhancedDiv.style.position = 'absolute';
            enhancedDiv.style.top = '0px';
            enhancedDiv.style.right = '2px';
            enhancedDiv.style.fontSize = '0.75em';
            enhancedDiv.style.fontWeight = 'bold';
            enhancedDiv.style.color = '#f5c542';
            enhancedDiv.style.pointerEvents = 'none';
        }

        // Get opacity setting (use getSettingValue for non-boolean settings)
        const opacity = config.getSettingValue('market_visibleItemCountOpacity', 0.25);

        // Update display based on count
        // Dimmed only when no copy is held at any level
        itemTile.style.opacity = plain > 0 || enhanced > 0 ? '1.0' : opacity.toString();
        countDiv.textContent = plain > 0 ? String(plain) : '';
        enhancedDiv.textContent = enhanced > 0 ? `+${enhanced}` : '';
    }

    /**
     * Disable the item count display
     */
    disable() {
        try {
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            if (this.unregisterReady) {
                this.unregisterReady();
                this.unregisterReady = null;
            }

            if (this.itemsUpdatedHandler) {
                dataManager.off('items_updated', this.itemsUpdatedHandler);
                this.itemsUpdatedHandler = null;
            }

            if (this.characterInitializedHandler) {
                dataManager.off('character_initialized', this.characterInitializedHandler);
                this.characterInitializedHandler = null;
            }

            if (this._clearInventoryDebounce) {
                this._clearInventoryDebounce();
                this._clearInventoryDebounce = null;
            }

            // Remove all injected count displays and reset opacity
            // Only tiles this module counted carry its opacity; other features dim tiles of their own
            document.querySelectorAll('.mwi-item-count').forEach((el) => {
                if (el.parentElement) el.parentElement.style.opacity = '1.0';
            });
            document.querySelectorAll('.mwi-item-count, .mwi-item-count-enh').forEach((el) => el.remove());

            this.isInitialized = false;
        } catch (error) {
            console.error('[Item Count Display] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const itemCountDisplay = new ItemCountDisplay();

export default itemCountDisplay;
