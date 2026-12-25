/**
 * Inventory Sort Module
 * Sorts inventory items by Ask/Bid price with optional stack value badges
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import marketAPI from '../../api/marketplace.js';
import { pricesMoved } from '../../utils/price-change.js';
import { formatKMB } from '../../utils/formatters.js';
import dataManager from '../../core/data-manager.js';
import inventoryBadgeManager from './inventory-badge-manager.js';
import { BADGE_MODE_SETTING, stackBadgeValueKey } from './inventory-badge-mode.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { readScoped, writeScoped } from '../../utils/character-key.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';
import { tileBadgeFontCSS } from '../../utils/tile-badge-text.js';
import { setTextIfChanged } from '../../utils/text-if-changed.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';

/**
 * Wait for `promise`, but never past `timeoutMs`.
 *
 * `applyCurrentSort()` holds its `isCalculating` guard across an await on
 * `inventoryBadgeManager.renderAllBadges()`, inside a try/finally most callers assume clears the
 * guard no matter what — but a finally block never runs while its function is suspended on an
 * await that never settles, so a wedged badge render left `isCalculating` stuck true forever and
 * with it every later sort request (measured live: 532 tiles, isCalculating never clearing across
 * 8 s of sampling, while a fresh renderAllBadges() call from the console resolved fine). Racing
 * the real promise against a timer guarantees the awaiting function is always resumed, whatever
 * the real promise ends up doing.
 * @param {Promise<*>} promise - What to wait for
 * @param {number} timeoutMs - How long to wait before giving up
 * @returns {Promise<*>} The promise's value, or undefined on timeout
 */
async function withBoundedWait(promise, timeoutMs) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((resolve) => {
                timer = setTimeout(resolve, timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * InventorySort class manages inventory sorting and price badges
 */
class InventorySort {
    constructor() {
        this.currentMode = 'none'; // 'ask', 'bid', 'none'
        this.modeChangeListeners = [];
        this.unregisterHandlers = [];
        this.currentInventoryElem = null;
        this.warnedItems = new Set(); // Track items we've already warned about
        this.isCalculating = false; // Guard flag to prevent recursive calls
        // A sort request that arrived while one was already running. Coalesced rather than
        // dropped: the in-flight run finishes (or times out — see withBoundedWait) and, if this
        // is set, runs exactly once more instead of leaving the newer request unanswered.
        this.rerunRequested = false;
        this.BADGE_RENDER_TIMEOUT_MS = 8000; // Bound on the badge-manager await; see withBoundedWait
        this.isInitialized = false;
        this.initPromise = null;
        this.itemsUpdatedHandler = null;
        this.itemsUpdatedDebounceTimer = null; // Debounce timer for items_updated events
        this.priceUpdateHandler = null; // Handler for market price updates
        this.priceUpdateDebounceTimer = null; // Debounce timer for price updates
        this.tabSwitchDebounceTimer = null; // Debounce timer for native-inventory-tab switches
        this.tabClickHandler = null; // Capture-phase click fallback for native tab switches
        this.DEBOUNCE_DELAY = 300; // 300ms debounce for event handlers
        this.timerRegistry = createTimerRegistry();
    }

    /**
     * Setup settings listeners for feature toggle and color changes
     */
    setupSettingListener() {
        config.onSettingChange('invSort', async (value) => {
            if (value) {
                await this.initialize();
            } else {
                this.disable();
            }
        });

        config.onSettingChange('color_accent', () => {
            if (this.isInitialized) {
                this.refresh();
            }
        });

        config.onSettingChange('invSort_collapseAll', (value) => {
            if (!this.isInitialized) return;
            document.querySelectorAll('.mwi-inventory-sort-controls').forEach((controls) => {
                controls.querySelector('.mwi-inventory-collapse-all')?.remove();
                const inventoryElem = controls.nextElementSibling;
                if (value && inventoryElem) controls.appendChild(this.createCollapseButton(inventoryElem));
            });
        });

        config.onSettingChange(BADGE_MODE_SETTING, () => {
            if (this.isInitialized) {
                this.refresh();
                // Force badge re-render so changing the setting adds/removes badges immediately
                inventoryBadgeManager.clearProcessedTracking();
                inventoryBadgeManager.renderAllBadges();
            }
        });
    }

    /**
     * Initialize inventory sort feature
     *
     * The re-entry guard (`unregisterHandlers`) only fills after the settings
     * read, so a second call inside that read — this module's own `invSort`
     * listener and the feature registry's live start both answer the same
     * switch-on — shares the first one's promise instead of registering again.
     * @returns {Promise<void>}
     */
    async initialize() {
        if (this.initPromise) return this.initPromise;
        const pending = this._initialize();
        this.initPromise = pending;
        try {
            await pending;
        } finally {
            if (this.initPromise === pending) this.initPromise = null;
        }
    }

    /**
     * The body of `initialize()`.
     * @returns {Promise<void>}
     * @private
     */
    async _initialize() {
        if (!config.getSetting('invSort')) {
            return;
        }

        if (this.unregisterHandlers.length > 0) {
            return;
        }

        // Taken before the read, checked after it. A `character_switching`
        // teardown landing inside `loadSettings()` has already emptied
        // `unregisterHandlers` and dropped the badge provider; carrying on here
        // registered a provider and two observers over that teardown and left
        // `unregisterHandlers` non-empty, which is the re-entry guard above — so
        // the switch's own re-initialise early-returned and the sort controls
        // and stack-price badges stayed gone until the page was reloaded.
        const ticket = captureOwner(this);
        // Load persisted settings
        const modeBefore = this.currentMode;
        await this.loadSettings();
        if (!stillOurs(ticket)) return;
        if (this.currentMode !== modeBefore) this._notifyModeChange();

        // Register with badge manager for coordinated rendering (MUST BE BEFORE checking existing inventory)
        inventoryBadgeManager.registerProvider(
            'inventory-stack-price',
            (itemElem) => this.renderBadgesForItem(itemElem),
            50 // Priority: render before bid/ask badges (lower = earlier)
        );

        // Check if inventory is already open. @run-at document-start: an inventory rendered
        // before the shared observer attaches to document.body is invisible to the class
        // watcher, so the catch-up waits for its actual-ready signal (immediate if attached).
        this.unregisterHandlers.push(
            domObserver.onReady('InventorySortCatchUp', () => {
                // The game can keep a hidden copy in the side panel and a visible one in the main
                // panel (depending on window width), so every copy gets its own controls
                const existingInventories = document.querySelectorAll('[class*="Inventory_items"]');
                if (existingInventories.length > 0) {
                    existingInventories.forEach((existingInv) => this.injectSortControls(existingInv));
                    this.applyCurrentSort();
                }
            })
        );

        // A forced reprice (value source change, the game's value refresh) rewrites the tiles' values
        // without any of the triggers below, so the order is redone once those values have landed
        this.unregisterHandlers.push(
            inventoryBadgeManager.onRepriced(() => {
                if (this.currentInventoryElem && !this.isCalculating) {
                    this._applyAllOrderPasses();
                }
            })
        );

        // Watch for inventory panel (for future opens/reloads)
        const unregister = domObserver.onClass('InventorySort', 'Inventory_items', (elem) => {
            this.currentInventoryElem = elem;
            this.injectSortControls(elem);
            this.applyCurrentSort();
        });
        this.unregisterHandlers.push(unregister);

        // Native inventory tabs (2026-09 patch) re-render the selected tab's category tiles
        // in place when the player switches tabs — Inventory_items itself is never re-inserted,
        // so the watcher above only fires once, on the first open. A category button landing
        // anywhere inside the still-mounted inventory means a panel just (re)rendered its tiles,
        // in both the old DOM (initial category mount) and the new one (every tab switch), so
        // reuse that signal to reapply sort and badges. Structural (a class match), never keyed
        // on hostname, since the old and new DOM shapes can both be live depending on the server.
        const unregisterTabSwitch = domObserver.onClass(
            'InventorySortTabSwitch',
            'Inventory_categoryButton',
            (elem) => {
                if (!this._inAnyInventory(elem)) return;
                this.scheduleApplyCurrentSort();
            }
        );
        this.unregisterHandlers.push(unregisterTabSwitch);

        // A second, independent trigger for the same reapply: switching to a single-category
        // native tab (e.g. "Resources") was measured live to produce no detectable mutation at
        // all — no fresh Inventory_categoryButton insertion, unlike the multi-category "All" tab,
        // which does re-render its category divs wholesale. Whatever the game does differently for
        // a single panel (React reusing/patching existing nodes instead of replacing them is the
        // likely cause, though it was not directly observable), a click on the tab strip itself is
        // a reliable signal regardless: capture-phase so it is seen even if the game's own handler
        // stops propagation, structural (role="tab", not a class name the game could rename), and
        // scoped to the current inventory so it ignores the character panel's own Inventory/
        // Equipment tab strip, which sits outside Inventory_items entirely.
        this.tabClickHandler = (event) => {
            const tab = event.target?.closest?.('[role="tab"]');
            if (!tab || !this._inAnyInventory(tab)) return;
            this.scheduleApplyCurrentSort();
        };
        document.addEventListener('click', this.tabClickHandler, true);
        this.unregisterHandlers.push(() => {
            document.removeEventListener('click', this.tabClickHandler, true);
            this.tabClickHandler = null;
        });

        // Store handler reference for cleanup with debouncing
        this.itemsUpdatedHandler = () => {
            clearTimeout(this.itemsUpdatedDebounceTimer);
            this.itemsUpdatedDebounceTimer = setTimeout(() => {
                if (this.currentInventoryElem) {
                    // The lookup only: a tile whose stack changed is repriced and redrawn by the pass itself
                    inventoryBadgeManager.invalidateInventoryLookup();
                    this.applyCurrentSort();
                }
            }, this.DEBOUNCE_DELAY);
        };

        // Listen for inventory changes to recalculate prices
        dataManager.on('items_updated', this.itemsUpdatedHandler);

        // Listen for market data updates to refresh badges
        this.setupMarketDataListener();

        this.isInitialized = true;
    }

    /**
     * Setup listener for market data updates
     */
    setupMarketDataListener() {
        // Listen for market price updates
        const priceUpdateHandler = (change) => {
            // A burst that only re-confirmed prices already held (a book re-opened with the same
            // top) cannot move a badge value
            if (!pricesMoved(change)) return;
            // Debounce price updates to avoid excessive recalculation
            clearTimeout(this.priceUpdateDebounceTimer);
            this.priceUpdateDebounceTimer = setTimeout(() => {
                if (this.currentInventoryElem && this.isInitialized) {
                    this.applyCurrentSort();
                }
            }, 500); // 500ms debounce for price updates
        };

        marketAPI.on(priceUpdateHandler);

        // Store handler for cleanup
        this.priceUpdateHandler = priceUpdateHandler;

        // If market data isn't loaded yet, retry periodically
        if (!marketAPI.isLoaded()) {
            let retryCount = 0;
            const maxRetries = 10;
            const retryInterval = 500; // 500ms between retries

            const retryCheck = setInterval(() => {
                retryCount++;

                if (marketAPI.isLoaded()) {
                    clearInterval(retryCheck);

                    // Refresh if inventory is still open
                    if (this.currentInventoryElem) {
                        this.applyCurrentSort();
                    }
                } else if (retryCount >= maxRetries) {
                    console.warn('[InventorySort] Market data still not available after', maxRetries, 'retries');
                    clearInterval(retryCheck);
                }
            }, retryInterval);

            this.timerRegistry.registerInterval(retryCheck);
        }
    }

    /**
     * Load settings from storage
     */
    async loadSettings() {
        try {
            // Read on initialize, and initialize runs again after a character
            // switch, so the key is always the current character's
            const settings = await readScoped('inventorySort', 'settings', null, { migrate: 'adopt' });
            if (settings && settings.mode) {
                this.currentMode = settings.mode;
            }
        } catch (error) {
            console.error('[InventorySort] Failed to load settings:', error);
        }
    }

    /**
     * Save settings to storage
     */
    saveSettings() {
        try {
            writeScoped(
                'inventorySort',
                {
                    mode: this.currentMode,
                },
                'settings',
                true // immediate write for user preference
            );
        } catch (error) {
            console.error('[InventorySort] Failed to save settings:', error);
        }
    }

    /**
     * Inject sort controls into inventory panel
     * @param {Element} inventoryElem - Inventory items container
     */
    injectSortControls(inventoryElem) {
        // Set current inventory element
        this.currentInventoryElem = inventoryElem;

        // Each inventory copy carries its own controls
        if (inventoryElem.previousElementSibling?.classList.contains('mwi-inventory-sort-controls')) {
            return;
        }

        // Create controls container
        const controlsContainer = document.createElement('div');
        controlsContainer.className = 'mwi-inventory-sort-controls';
        controlsContainer.style.cssText = `
            color: ${config.COLOR_ACCENT};
            font-size: 0.875rem;
            text-align: left;
            margin-top: -8px;
            margin-bottom: 0;
            display: flex;
            align-items: center;
            gap: 3px;
        `;

        // Sort label and buttons
        const sortLabel = document.createElement('span');
        sortLabel.textContent = 'Sort:';

        const askButton = this.createSortButton('Ask', 'ask');
        const bidButton = this.createSortButton('Bid', 'bid');
        const noneButton = this.createSortButton('None', 'none');

        // Assemble controls
        controlsContainer.appendChild(sortLabel);
        controlsContainer.appendChild(askButton);
        controlsContainer.appendChild(bidButton);
        controlsContainer.appendChild(noneButton);
        if (config.getSetting('invSort_collapseAll')) {
            controlsContainer.appendChild(this.createCollapseButton(inventoryElem));
        }

        // Insert before inventory
        inventoryElem.insertAdjacentElement('beforebegin', controlsContainer);

        // Update button states
        this.updateButtonStates();
    }

    /**
     * Create a sort button
     * @param {string} label - Button label
     * @param {string} mode - Sort mode
     * @returns {Element} Button element
     */
    createSortButton(label, mode) {
        const button = document.createElement('button');
        button.textContent = label;
        button.dataset.mode = mode;
        button.style.cssText = `
            border-radius: 4px;
            padding: 2px 8px;
            border: none;
            cursor: pointer;
            font-size: 12px;
            transition: all 0.2s;
        `;

        button.addEventListener('click', () => {
            this.setSortMode(mode);
        });

        return button;
    }

    /**
     * The game's own category headings in the tab being shown, split by whether they are folded. A folded
     * heading reads "+ Name (count)" in the game's own text. Headings that are hidden (Toolasha's flattened
     * custom-tab layout hides them) are left out, so folding never changes what that layout shows.
     * @param {Element} inventoryElem - Inventory items container
     * @returns {{expanded: Element[], collapsed: Element[]}}
     */
    getCategoryToggles(inventoryElem) {
        const headings = inventoryElem.querySelectorAll(
            '[class*="TabPanel_tabPanel"]:not([class*="TabPanel_hidden"]) [class*="Inventory_categoryButton"]'
        );
        const toggles = { expanded: [], collapsed: [] };
        for (const heading of headings) {
            if (window.getComputedStyle(heading).display === 'none') continue;
            // The "+ " is hard-coded in the game's client, not a translated string
            const isCollapsed = heading.textContent.trim().startsWith('+');
            (isCollapsed ? toggles.collapsed : toggles.expanded).push(heading);
        }
        return toggles;
    }

    /**
     * A button that folds every open category heading, or opens them all again once none is open. It clicks
     * the game's own headings, so the game keeps the folded state itself.
     * @param {Element} inventoryElem - Inventory items container
     * @returns {Element} Button element
     */
    createCollapseButton(inventoryElem) {
        const button = document.createElement('button');
        button.className = 'mwi-inventory-collapse-all';
        button.style.cssText = `
            border-radius: 4px;
            padding: 2px 8px;
            margin-left: 6px;
            border: none;
            cursor: pointer;
            font-size: 12px;
            background-color: #444;
            color: #aaa;
        `;

        const updateLabel = () => {
            const { expanded, collapsed } = this.getCategoryToggles(inventoryElem);
            const opens = expanded.length === 0 && collapsed.length > 0;
            button.textContent = opens ? 'Expand all' : 'Collapse all';
        };
        updateLabel();

        button.addEventListener('mouseenter', updateLabel);
        button.addEventListener('click', () => {
            const { expanded, collapsed } = this.getCategoryToggles(inventoryElem);
            const targets = expanded.length > 0 ? expanded : collapsed;
            targets.forEach((heading) => heading.click());
            // The game redraws the headings a moment after the clicks
            this.timerRegistry.registerTimeout(setTimeout(updateLabel, 100));
        });

        return button;
    }

    /**
     * Update button visual states based on current mode
     */
    updateButtonStates() {
        const buttons = document.querySelectorAll('.mwi-inventory-sort-controls button[data-mode]');
        buttons.forEach((button) => {
            const isActive = button.dataset.mode === this.currentMode;

            if (isActive) {
                button.style.backgroundColor = config.COLOR_ACCENT;
                button.style.color = 'black';
                button.style.fontWeight = 'bold';
            } else {
                button.style.backgroundColor = '#444';
                button.style.color = '#aaa';
                button.style.fontWeight = 'normal';
            }
        });
    }

    /**
     * Set sort mode and apply sorting
     * @param {string} mode - Sort mode ('ask', 'bid', 'none')
     */
    setSortMode(mode) {
        this.currentMode = mode;
        this.saveSettings();
        this.updateButtonStates();

        // Clear badge manager's processed tracking to force re-render with new mode
        inventoryBadgeManager.clearProcessedTracking();

        // Remove all existing stack price badges so they can be recreated with new settings
        const badges = document.querySelectorAll('.mwi-stack-price');
        badges.forEach((badge) => badge.remove());

        this._notifyModeChange();
        this.applyCurrentSort();
    }

    /**
     * Tell every reader of `currentMode` that it changed. Custom tabs lays out and totals by it, so any
     * path that changes the mode (a button, turning the setting off or on) goes through here.
     * @private
     */
    _notifyModeChange() {
        for (const fn of this.modeChangeListeners) {
            try {
                fn(this.currentMode);
            } catch (error) {
                console.error('[InventorySort] Mode listener failed:', error);
            }
        }
    }

    /**
     * Register a callback to be called when sort mode changes.
     * Returns an unregister function.
     * @param {Function} fn
     * @returns {Function}
     */
    onModeChange(fn) {
        this.modeChangeListeners.push(fn);
        return () => {
            this.modeChangeListeners = this.modeChangeListeners.filter((f) => f !== fn);
        };
    }

    /**
     * Debounced trigger for a native-tab switch: invalidates the badge cache and reapplies sort,
     * the same way a debounced `items_updated` does. Coalesces the several category-button
     * insertions a single tab switch produces into one reapply.
     */
    scheduleApplyCurrentSort() {
        clearTimeout(this.tabSwitchDebounceTimer);
        this.tabSwitchDebounceTimer = setTimeout(() => {
            if (this.currentInventoryElem) {
                inventoryBadgeManager.invalidateCache();
                this.applyCurrentSort();
            }
        }, this.DEBOUNCE_DELAY);
    }

    /**
     * Native-tab icon ids (from the selected tab's sprite `<use href="...#id">`) that must never
     * sort, mapped to `false`. `item_category_equipment` is handled separately, since it is
     * setting-gated rather than an outright never. Every id not listed here — including
     * `inventory_all`, `favorites_tab` (a mixed set, same as every other category that isn't
     * explicitly carved out — nothing suggests price sorting is any less useful there), and every
     * other `item_category_*` — defaults to sort. Keyed on the id itself, never on hostname or
     * DOM shape.
     */
    static NEVER_SORT_TAB_ICON_IDS = new Set(['item_category_loot']);

    /**
     * The selected native tab's icon id, if the inventory has a tab strip at all.
     *
     * Old DOM has no tabs, so this returns null there — harmless, since every grid in the old DOM
     * has its own category button and never needs this fallback (see `shouldSortCategory`).
     * @param {Element} inventoryElem - The Inventory_items element
     * @returns {string|null} The id after the `#` in the selected tab's sprite href, or null
     */
    selectedTabIconId(inventoryElem) {
        const selectedTab = inventoryElem.querySelector('[role="tab"][aria-selected="true"]');
        const use = selectedTab?.querySelector('use');
        const href = use?.getAttribute('href') || use?.getAttribute('xlink:href');
        return href?.match(/#(.+)$/)?.[1] ?? null;
    }

    /**
     * Whether a category's tiles should be price-sorted.
     *
     * Prefers the game's item category of the grid's tiles (from their sprites, so a translated
     * client is read right), then the category's own button text, as before (`Equipment` /
     * `Loots`) — but a single-category native tab's grid has neither an `Inventory_label` nor an
     * `Inventory_categoryButton` at all (checked live: `Resources`, 136 tiles), so a button-driven
     * search finds nothing for it and it never sorted. When there is no button, fall back to the
     * selected tab's icon id instead — see `NEVER_SORT_TAB_ICON_IDS`.
     * @param {Element|null} categoryButton - The grid's own `Inventory_categoryButton`, if any
     * @param {string|null} selectedTabIconId - `selectedTabIconId()` for the current inventory
     * @param {string|null} [gridCategoryHrid] - `gridCategoryHrid()` for the grid, if any
     * @returns {boolean}
     */
    shouldSortCategory(categoryButton, selectedTabIconId, gridCategoryHrid = null) {
        // The game's own category of the grid's tiles first: the heading is translated, so a
        // Chinese client's loot heading never read "Loots" and its loot tiles were price-sorted
        if (gridCategoryHrid === '/item_categories/loot') return false;
        if (gridCategoryHrid === '/item_categories/equipment') return config.getSetting('invSort_sortEquipment');
        if (categoryButton) {
            const categoryName = categoryButton.textContent.trim();
            if (categoryName === 'Loots') return false;
            if (categoryName === 'Equipment') return config.getSetting('invSort_sortEquipment');
            return true;
        }
        if (selectedTabIconId === 'item_category_equipment') return config.getSetting('invSort_sortEquipment');
        return !InventorySort.NEVER_SORT_TAB_ICON_IDS.has(selectedTabIconId);
    }

    /**
     * The game's item category shared by every tile of a category grid whose icon resolves, read
     * from the sprite rather than the translated heading. Null when no tile resolves or the tiles
     * disagree (a mixed grid is no single category).
     * @param {Element} grid - An Inventory_itemGrid
     * @returns {string|null} e.g. '/item_categories/loot'
     */
    gridCategoryHrid(grid) {
        let found = null;
        for (const tile of grid.querySelectorAll('[class*="Item_itemContainer"]')) {
            const itemHrid = itemHridFromIcon(tile);
            const categoryHrid = itemHrid ? dataManager.getItemDetails?.(itemHrid)?.categoryHrid : null;
            if (!categoryHrid) continue;
            if (found && found !== categoryHrid) return null;
            found = categoryHrid;
        }
        return found;
    }

    /**
     * Apply current sort mode to inventory.
     *
     * The category/order pass is synchronous and does not wait on the badge manager: live testing
     * measured 3–5 s for a re-sort with badge display OFF, because the old code awaited
     * `renderAllBadges()` — dominated by per-item price calculation, not by anything the order
     * pass itself needs beyond the `data-ask-value`/`data-bid-value` a tile already carries from
     * its last pricing pass — before touching a single tile's `order`. Pricing now runs in the
     * background (`_refreshPricesInBackground`) and corrects the order once real values land, so
     * the visible reorder is bounded by the debounce (~300 ms) instead of by pricing.
     *
     * `isCalculating` is only ever set/cleared synchronously around `_applyCategoryOrderPass()`,
     * which does no awaiting at all — so this method's `finally` always runs and the guard can
     * never stick. A call that arrives while one is already running is not dropped: it sets
     * `rerunRequested`, and the in-flight run performs one more pass before returning, so a
     * legitimate request made during that window is not lost.
     */
    async applyCurrentSort() {
        if (!this.currentInventoryElem) return;

        if (this.isCalculating) {
            this.rerunRequested = true;
            return;
        }
        this.isCalculating = true;

        const inventoryElem = this.currentInventoryElem;
        try {
            this._applyAllOrderPasses();
        } finally {
            this.isCalculating = false;
        }

        if (this.rerunRequested) {
            this.rerunRequested = false;
            await this.applyCurrentSort();
            return; // the rerun's own background refresh below covers this pass too
        }

        // Fire-and-forget: never awaited, so the visible reorder above is never held up by it.
        this._refreshPricesInBackground(inventoryElem);
    }

    /**
     * Refresh prices (and, if enabled, badges) in the background, then correct the order pass
     * once real values land. Not awaited by `applyCurrentSort()` — see there for why. Bounded by
     * `withBoundedWait`, and applied at most once per call (it does not re-schedule itself), so a
     * still-in-cooldown or no-op refresh cannot loop.
     * @param {Element} inventoryElem - The inventory element this refresh is for
     */
    async _refreshPricesInBackground(inventoryElem) {
        const reapply = () => {
            // Only reapply if nothing else moved on in the meantime: a different inventory is now
            // showing, or another pass is already in flight and will see the fresh values itself.
            if (this.currentInventoryElem === inventoryElem && !this.isCalculating) {
                this._applyAllOrderPasses();
            }
        };
        try {
            const render = Promise.resolve(inventoryBadgeManager.renderAllBadges());
            const finished = (async () => {
                await render;
                return true;
            })();
            const settled = await withBoundedWait(finished, this.BADGE_RENDER_TIMEOUT_MS);
            reapply();
            // The bound only releases this task; a render that legitimately ran past it is still
            // filling in values, so the order is corrected again when it does finish
            if (settled !== true) {
                (async () => {
                    try {
                        await render;
                        reapply();
                    } catch (error) {
                        console.error('[InventorySort] Late price refresh failed:', error);
                    }
                })();
            }
        } catch (error) {
            console.error('[InventorySort] Background price refresh failed:', error);
        }
    }

    /**
     * Every inventory copy in the page, plus the tracked one (which may not match the class query).
     * @returns {Element[]}
     * @private
     */
    _inventoryCopies() {
        const copies = new Set(document.querySelectorAll('[class*="Inventory_items"]'));
        if (this.currentInventoryElem) copies.add(this.currentInventoryElem);
        return [...copies];
    }

    /**
     * Whether a node sits inside any inventory copy
     * @param {Node} node
     * @returns {boolean}
     * @private
     */
    _inAnyInventory(node) {
        return this._inventoryCopies().some((copy) => copy.contains(node));
    }

    /**
     * Run the order pass on every inventory copy: the visible one is not always the one seen last.
     * @private
     */
    _applyAllOrderPasses() {
        for (const copy of this._inventoryCopies()) {
            this._applyCategoryOrderPass(copy);
        }
    }

    /**
     * The category/order pass: no awaiting, so it can never hold `isCalculating` open. Uses
     * whatever `data-ask-value`/`data-bid-value` each tile currently carries — freshly-mounted
     * tiles (e.g. right after a native tab switch) may not have those yet, in which case this
     * pass is a harmless no-op (ties keep DOM order) until `_refreshPricesInBackground` corrects
     * it once real values land.
     * @param {Element} inventoryElem - The Inventory_items element to sort
     * @private
     */
    _applyCategoryOrderPass(inventoryElem) {
        // Skip order assignments when custom tabs has taken over the layout —
        // badges are still refreshed in the background, but tile order is managed by custom tabs.
        if (inventoryElem.classList.contains('toolasha-ct-active')) {
            return;
        }

        // Process each category by its own Inventory_itemGrid — the grid is already the smallest
        // container that owns a category's label, button (when it has one) and tiles, in both DOM
        // shapes (see shouldSortCategory for why grids, not buttons: a single-category native
        // tab's grid has no button or label at all). A plain descendant search from inventoryElem
        // finds exactly the categories that are actually on screen, whichever shape is live: the
        // old DOM has grids as direct children of Inventory_items, the new native-inventory-tabs
        // DOM (2026-09 patch) nests them inside the selected TabsComponent panel instead, and only
        // that panel renders any tiles.
        const grids = inventoryElem.querySelectorAll('[class*="Inventory_itemGrid"]');
        // What a grid holds only matters to a sort. Unsorted (the default), reading every tile's icon to find out
        // was the most expensive part of a pass that runs twice per inventory change
        const sorting = this.currentMode !== 'none';
        const selectedTabIconId = sorting ? this.selectedTabIconId(inventoryElem) : null;

        for (const grid of grids) {
            const categoryButton = sorting ? grid.querySelector('[class*="Inventory_categoryButton"]') : null;
            const shouldSort =
                sorting &&
                this.shouldSortCategory(
                    categoryButton,
                    selectedTabIconId,
                    categoryButton ? this.gridCategoryHrid(grid) : null
                );

            // Ensure category label stays at top
            const label = grid.querySelector('[class*="Inventory_label"]');
            if (label) {
                label.style.order = Number.MIN_SAFE_INTEGER;
            }

            // Get all item elements
            const itemElems = grid.querySelectorAll('[class*="Item_itemContainer"]');

            if (shouldSort) {
                // Sort by price (prices already calculated by badge manager)
                this.sortItemsByPrice(itemElems, this.currentMode);
            } else {
                // Reset to default order. Removed rather than pinned at "0": every tile
                // already defaults to order 0, so leaving an inline "0" behind is inert but
                // leftover — clearing the property is the honest reset and does not shadow
                // an order another feature sets later.
                itemElems.forEach((itemElem) => {
                    itemElem.style.removeProperty('order');
                });
            }
        }
    }

    /**
     * Sort items by price (ask or bid)
     * @param {NodeList} itemElems - Item elements
     * @param {string} mode - 'ask' or 'bid'
     */
    sortItemsByPrice(itemElems, mode) {
        // Convert NodeList to array with values
        const items = Array.from(itemElems).map((elem) => ({
            elem,
            value: parseFloat(elem.dataset[mode + 'Value']) || 0,
        }));

        // Sort by value descending (highest first)
        items.sort((a, b) => b.value - a.value);

        // Assign sequential order values (0, 1, 2, 3...)
        // Write only when the value differs: a repeat pass over an unchanged grid then touches
        // no style at all, so the browser has nothing to restyle
        items.forEach((item, index) => {
            const next = String(index);
            if (item.elem.style.order !== next) {
                item.elem.style.order = next;
            }
        });
    }

    /**
     * Render stack price badge for a single item (called by badge manager)
     * @param {Element} itemElem - Item container element
     */
    renderBadgesForItem(itemElem) {
        // Determine if badges should be shown and which value to use
        let showBadges = false;
        let badgeValueKey = null;

        // One setting answers both sort states: whether a stack badge belongs
        // here at all, and which side it is priced on
        badgeValueKey = stackBadgeValueKey(this.currentMode);
        showBadges = badgeValueKey !== null;

        // Show badge if enabled
        if (showBadges && badgeValueKey) {
            const stackValue = parseFloat(itemElem.dataset[badgeValueKey]) || 0;
            const existingBadge = itemElem.querySelector('.mwi-stack-price');

            if (stackValue > 0) {
                if (existingBadge) {
                    setTextIfChanged(existingBadge, formatKMB(stackValue, 0));
                } else {
                    this.renderPriceBadge(itemElem, stackValue);
                }
            } else if (existingBadge) {
                existingBadge.remove();
            }
        } else {
            // Badges disabled — remove any leftover badge so it does not linger with stale values
            itemElem.querySelector('.mwi-stack-price')?.remove();
        }
    }

    /**
     * Update price badges on all items (legacy method - now delegates to manager)
     */
    updatePriceBadges() {
        inventoryBadgeManager.renderAllBadges();
    }

    /**
     * Render price badge on item
     * @param {Element} itemElem - Item container element
     * @param {number} stackValue - Total stack value
     */
    renderPriceBadge(itemElem, stackValue) {
        // Ensure item has relative positioning
        itemElem.style.position = 'relative';

        // Create badge element
        const badge = document.createElement('div');
        badge.className = 'mwi-stack-price';
        badge.style.cssText = `
            position: absolute;
            top: 2px;
            right: 2px;
            z-index: 1;
            color: ${config.COLOR_ACCENT};
            ${tileBadgeFontCSS(0.7)}
            font-weight: bold;
            text-align: right;
            pointer-events: none;
            text-shadow: -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000, 0 0 3px #000;
        `;
        // Whole units, as the update path writes: the chest-key zone label in the opposite corner
        // is sized for a four-character badge, and "43.00M" would run into it until a redraw.
        badge.textContent = formatKMB(stackValue, 0);

        // Insert into item
        const itemInner = itemElem.querySelector('[class*="Item_item"]');
        if (itemInner) {
            itemInner.appendChild(badge);
        }
    }

    /**
     * Refresh badges (called when badge setting changes)
     */
    refresh() {
        // Update controls container color
        document.querySelectorAll('.mwi-inventory-sort-controls').forEach((controls) => {
            controls.style.color = config.COLOR_ACCENT;
        });

        // Update button states (which includes colors)
        this.updateButtonStates();

        // Update all price badge colors
        document.querySelectorAll('.mwi-stack-price').forEach((badge) => {
            badge.style.color = config.COLOR_ACCENT;
        });
    }

    /**
     * Disable and cleanup
     */
    disable() {
        noteTeardown(this);
        this.initPromise = null;
        try {
            // Clear debounce timers
            clearTimeout(this.itemsUpdatedDebounceTimer);
            this.itemsUpdatedDebounceTimer = null;
            clearTimeout(this.priceUpdateDebounceTimer);
            this.priceUpdateDebounceTimer = null;
            clearTimeout(this.tabSwitchDebounceTimer);
            this.tabSwitchDebounceTimer = null;

            if (this.itemsUpdatedHandler) {
                dataManager.off('items_updated', this.itemsUpdatedHandler);
                this.itemsUpdatedHandler = null;
            }

            if (this.priceUpdateHandler) {
                marketAPI.off(this.priceUpdateHandler);
                this.priceUpdateHandler = null;
            }

            this.timerRegistry.clearAll();

            // Unregister from badge manager
            inventoryBadgeManager.unregisterProvider('inventory-stack-price');

            // Remove controls
            document.querySelectorAll('.mwi-inventory-sort-controls').forEach((controls) => controls.remove());

            // Remove all badges
            const badges = document.querySelectorAll('.mwi-stack-price');
            badges.forEach((badge) => badge.remove());

            // Put the tiles back in the game's own order: the inline `order` this module wrote would
            // otherwise keep them price-sorted (and frozen) after the feature is off. A layout managed
            // by custom tabs owns its own order and is left alone.
            for (const copy of this._inventoryCopies()) {
                if (copy.classList.contains('toolasha-ct-active')) continue;
                copy.querySelectorAll('[class*="Item_itemContainer"], [class*="Inventory_label"]').forEach((node) =>
                    node.style.removeProperty('order')
                );
            }

            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];

            // Clear caches and state. The mode is this character's saved choice, read back by the next
            // initialize(); left behind, another character without one would inherit it, and the badges
            // and category totals that read it would price on the wrong side.
            const modeCleared = this.currentMode !== 'none';
            this.currentMode = 'none';
            this.warnedItems.clear();
            this.currentInventoryElem = null;
            this.isInitialized = false;
            this.isCalculating = false;
            this.rerunRequested = false;
            // Last, with everything already torn down. Not saved: the stored choice stays the player's
            if (modeCleared) this._notifyModeChange();
        } catch (error) {
            console.error('[Inventory Sort] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const inventorySort = new InventorySort();
inventorySort.setupSettingListener();

export default inventorySort;
