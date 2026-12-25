/**
 * Max Produceable Display Module
 *
 * Shows maximum craftable quantity on action panels based on current inventory.
 *
 * Example:
 * - Cheesy Sword requires: 10 Cheese, 5 Iron Bar
 * - Inventory: 120 Cheese, 65 Iron Bar
 * - Display: "Can produce: 12" (limited by 120/10 = 12)
 */

import dataManager from '../../core/data-manager.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import config from '../../core/config.js';
import { pricesMoved } from '../../utils/price-change.js';
import marketAPI from '../../api/marketplace.js';
import actionPanelSort from './action-panel-sort.js';
import actionFilter from './action-filter.js';
import { calculateGatheringProfit } from './gathering-profit.js';
import { calculateProductionProfit } from './production-profit.js';
import { formatKMB } from '../../utils/formatters.js';
import { calculateExpPerHour, includeUpgradeCrafts, upgradeCraftsNote } from '../../utils/experience-calculator.js';
import { artisanBonusFor } from '../../utils/artisan-bonus.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { onActionTile, resolveActionTile } from '../../utils/action-panel-helper.js';
import { affordableActions } from '../../utils/material-calculator.js';
import {
    affordableCraftsForMode,
    artisanPerCraftUnits,
    getArtisanMaterialMode,
} from '../../utils/artisan-material-mode.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { SELL_TAX_SETTING, profitTitleAttr, sellTaxMarker, sellTaxTitleAttr } from '../../utils/sell-tax-marker.js';
import { SELL_TAX_EXCLUDED_TOOLTIP } from '../../utils/profit-constants.js';
import {
    onTileScrollsChanged,
    paintTileScrollMark,
    runWithTileScrolls,
    runWithoutScrolls,
    tileScrollMarker,
} from './tile-scrolls.js';

/** The Craft toggle: a recipe's upgrade item is priced at its crafting cost when that is cheaper */
const CRAFT_UPGRADE_SETTING = 'profitCalc_craftUpgradeItems';

/**
 * Action type constants for classification
 */
const GATHERING_TYPES = ['/action_types/foraging', '/action_types/woodcutting', '/action_types/milking'];
const PRODUCTION_TYPES = [
    '/action_types/brewing',
    '/action_types/cooking',
    '/action_types/cheesesmithing',
    '/action_types/crafting',
    '/action_types/tailoring',
];

/**
 * Build inventory index map for O(1) lookups. Only unenhanced (+0) inventory stacks are
 * spendable as action inputs; an enhanced copy with the same item HRID must not replace one.
 * @param {Array} inventory - Inventory array from dataManager
 * @returns {Map} Map of itemHrid → inventory item
 */
function buildInventoryIndex(inventory) {
    const index = new Map();
    for (const item of inventory) {
        if (item.itemLocationHrid !== '/item_locations/inventory') continue;

        // The live DTO normally uses a numeric level, but the same data can cross a JSON/DOM
        // boundary as "0". Only an actual +0 row is spendable; malformed levels fail closed.
        const enhancementLevel = Number(item.enhancementLevel ?? 0);
        if (!Number.isFinite(enhancementLevel) || enhancementLevel !== 0) continue;

        // Character items are ordinarily consolidated, but websocket replacement/rerender
        // windows can briefly expose more than one row. Sum them so row order cannot discard
        // spendable stock, and clamp stale non-positive rows before they reach the display.
        const count = Number(item.count);
        if (!Number.isFinite(count) || count <= 0) continue;
        const existingCount = index.get(item.itemHrid)?.count || 0;
        index.set(item.itemHrid, { ...item, count: existingCount + count });
    }
    return index;
}

class MaxProduceable {
    constructor() {
        this.pendingFits = new WeakMap(); // displayElement → queued fit, one per tile (see fitLineFontSizes)
        this.pendingSyncs = new WeakSet(); // displayElements with a layout sync queued
        this.actionElements = new Map(); // actionPanel → {actionHrid, displayElement, pinElement}
        this.unregisterObserver = null;
        this.lastCrimsonMilkCount = null; // For debugging inventory updates
        this.itemsUpdatedHandler = null;
        this.actionCompletedHandler = null;
        this.characterSwitchingHandler = null; // Handler for character switch cleanup
        this.pricesUpdatedHandler = null; // Handler for market price changes
        this.pricingModeHandler = null; // Handler for pricing mode changes
        this.maxProduceableSettingHandler = null; // Handler for the maxProduceable toggle
        this.profitPerHourSettingHandler = null; // Handler for the profit/hr display toggle
        this.expPerHourSettingHandler = null; // Handler for the exp/hr display toggle
        this.pinnedPageSettingHandler = null; // Takes the pins off when pinned actions go off
        this.profitCalcTimeout = null; // Debounce timer for deferred profit calculations
        this.stopTileScrolls = null; // Undo for the scroll-selection listeners
        this.scrollsChangedTimer = null; // Debounce timer for scroll-selection redraws
        this.isInitialized = false;
        this.itemsUpdatedDebounceTimer = null; // Debounce timer for items_updated events
        this.DEBOUNCE_DELAY = 300; // 300ms debounce for event handlers
        this.timerRegistry = createTimerRegistry();
        this.resizeObserver = null;
        this.tabRevealObserver = null; // Watches the hidden skill tabs that hold tiles waiting to be drawn
    }

    /**
     * Initialize the max produceable display
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }

        this.isInitialized = true;

        // Initialize shared sort manager.
        //
        // `isInitialized` is set *before* this await (which reads the pins and
        // sort mode out of IndexedDB), so a `character_switching` teardown
        // landing inside it never made the re-initialise early-return. The
        // resumed tail instead ran on top of a `disable()` that had already
        // nulled the handler fields and dropped the tile observer, and re-stored
        // its own into them — leaving the previous `items_updated`,
        // `consumables_updated`, `character_switching` and setting listeners and
        // the previous `onActionTile` observer live with no handle left to
        // unregister them. One leak per switch, each one a full count/profit
        // recompute and a DOM pass over every visible tile on every inventory
        // change.
        const ticket = captureOwner(this);
        await actionPanelSort.initialize();
        // Guards the whole resumed tail — the observer and every listener below.
        if (!stillOurs(ticket)) return;

        this.setupObserver();

        // Store handler references for cleanup with debouncing
        this.itemsUpdatedHandler = () => {
            clearTimeout(this.itemsUpdatedDebounceTimer);
            this.itemsUpdatedDebounceTimer = setTimeout(() => {
                this.updateAllCounts();
            }, this.DEBOUNCE_DELAY);
        };
        this.consumablesUpdatedHandler = () => {
            clearTimeout(this.itemsUpdatedDebounceTimer);
            this.itemsUpdatedDebounceTimer = setTimeout(() => {
                this.updateAllCounts();
            }, this.DEBOUNCE_DELAY);
        };
        // House upgrades, seals, guild and achievement buffs change the counts; share the items timer
        this.buffsUpdatedHandler = () => {
            clearTimeout(this.itemsUpdatedDebounceTimer);
            this.itemsUpdatedDebounceTimer = setTimeout(() => {
                this.updateAllCounts();
            }, this.DEBOUNCE_DELAY);
        };
        this.characterSwitchingHandler = () => {
            this.clearAllReferences();
        };
        // A price refresh or a newly read order book changes profit/hr and the sort; share the items timer
        this.pricesUpdatedHandler = (change) => {
            if (pricesMoved(change)) this.itemsUpdatedHandler();
        };
        marketAPI.on?.(this.pricesUpdatedHandler);

        // Event-driven updates (no polling needed)
        dataManager.on('items_updated', this.itemsUpdatedHandler);
        dataManager.on('consumables_updated', this.consumablesUpdatedHandler);
        dataManager.on('buffs_updated', this.buffsUpdatedHandler);
        dataManager.on('character_switching', this.characterSwitchingHandler);

        this.pricingModeHandler = () => {
            this.updateAllCounts();
        };
        config.onSettingChange('profitCalc_pricingMode', this.pricingModeHandler);
        for (const key of [
            ...PATIENT_TICK_SETTING_KEYS,
            IRONCOW_VALUATION_SETTING,
            SELL_TAX_SETTING,
            CRAFT_UPGRADE_SETTING,
            'actions_artisanMaterialMode',
        ]) {
            config.onSettingChange(key, this.pricingModeHandler);
        }

        this.maxProduceableSettingHandler = () => this.updateAllCounts();
        this.profitPerHourSettingHandler = () => this.updateAllCounts();
        this.expPerHourSettingHandler = () => this.updateAllCounts();
        config.onSettingChange('actionPanel_maxProduceable', this.maxProduceableSettingHandler);
        config.onSettingChange('actionPanel_showProfitPerHour_production', this.profitPerHourSettingHandler);
        config.onSettingChange('actionPanel_showExpPerHour_production', this.expPerHourSettingHandler);
        config.onSettingChange('actionPanel_hideNegativeProfit', this.profitPerHourSettingHandler);

        // New tiles read this setting as they are drawn; the pins already out would stay, still working
        this.pinnedPageSettingHandler = (enabled) => {
            if (enabled) return;
            document.querySelectorAll('.mwi-action-pin').forEach((el) => el.remove());
            for (const data of this.actionElements.values()) data.pinElement = null;
        };
        config.onSettingChange('actions_pinnedPage', this.pinnedPageSettingHandler);

        // The chosen scrolls, the tile setting and the simulation switch change what the tiles show
        this.stopTileScrolls = onTileScrollsChanged(() => {
            clearTimeout(this.scrollsChangedTimer);
            this.scrollsChangedTimer = setTimeout(() => {
                this.scrollsChangedTimer = null;
                this.updateAllCounts();
            }, 50);
        });
    }

    /**
     * Setup DOM observer to watch for action panels
     */
    setupObserver() {
        // Watch for skill action panels (in skill screen, not detail modal)
        this.unregisterObserver = onActionTile((context) => {
            const actionPanel = context.panel;
            const isNew = !this.actionElements.has(actionPanel);
            this.injectMaxProduceable(actionPanel, context);

            // Only schedule a profit recalculation for genuinely new panels.
            // Panels that are already registered are being re-added by the sort
            // reorder (DocumentFragment move), not navigated to fresh — scheduling
            // updateAllCounts for them creates the sort→observer→updateAllCounts→sort
            // infinite loop that causes continuous flashing and CPU waste.
            if (!isNew) return;

            // Schedule profit calculation after panels settle
            // This prevents 20-50 simultaneous API calls during character switch
            this.timerRegistry.cancelTimeout(this.profitCalcTimeout);
            this.profitCalcTimeout = this.timerRegistry.scheduleTimeout(() => {
                this.updateAllCounts();
            }, 50); // Wait 50ms after last panel appears for better responsiveness
        });

        // Check for existing action panels that may already be open
        const existingPanels = document.querySelectorAll('[class*="SkillAction_skillAction"]');
        existingPanels.forEach((panel) => {
            this.injectMaxProduceable(panel);
        });

        // Calculate profits for existing panels after initial load
        if (existingPanels.length > 0) {
            this.timerRegistry.cancelTimeout(this.profitCalcTimeout);
            this.profitCalcTimeout = this.timerRegistry.scheduleTimeout(() => {
                this.updateAllCounts();
            }, 50); // Fast initial load for better responsiveness
        }
    }

    /**
     * Inject max produceable display and pin icon into an action panel
     * @param {HTMLElement} actionPanel - The action panel element
     * @param {import('../../utils/action-panel-helper.js').ActionPanelContext} [context] - The tile's
     *   resolved action, when the dispatcher supplies it; resolved here otherwise
     */
    injectMaxProduceable(actionPanel, context = resolveActionTile(actionPanel)) {
        const { actionHrid, actionDetails } = context;

        if (!actionHrid) {
            return;
        }

        if (!actionDetails) {
            return;
        }

        // Check if production action with inputs (for max produceable display)
        const isProductionAction = actionDetails.inputItems && actionDetails.inputItems.length > 0;

        // Check if already injected
        const existingDisplay = actionPanel.querySelector('.mwi-max-produceable');
        const existingPin = actionPanel.querySelector('.mwi-action-pin');
        if (existingPin) {
            // Re-register existing elements
            this.actionElements.set(actionPanel, {
                actionHrid: actionHrid,
                displayElement: existingDisplay || null,
                pinElement: existingPin,
            });
            // Update pin state
            this.updatePinIcon(existingPin, actionHrid);
            if (existingDisplay) {
                this.scheduleStatsLayoutSync(actionPanel, existingDisplay);
                this.getResizeObserver().observe(existingDisplay);
            }
            // Note: Profit update is deferred to updateAllCounts() in setupObserver()
            return;
        }

        // Pin feature is off (no pin element is ever created), but the display already
        // exists — this is a sort-triggered re-insertion, not a fresh panel. Re-register
        // and return without calling triggerSort() again; otherwise every re-insertion
        // appends a duplicate display and re-triggers the sort, looping forever.
        if (existingDisplay && !config.getSetting('actions_pinnedPage')) {
            this.actionElements.set(actionPanel, {
                actionHrid,
                displayElement: existingDisplay,
                pinElement: null,
            });
            this.scheduleStatsLayoutSync(actionPanel, existingDisplay);
            this.getResizeObserver().observe(existingDisplay);
            return;
        }

        // Make sure the action panel has relative positioning
        if (actionPanel.style.position !== 'relative' && actionPanel.style.position !== 'absolute') {
            actionPanel.style.position = 'relative';
        }

        let display = null;

        // Only create max produceable display for production actions
        if (isProductionAction) {
            actionPanel.style.alignSelf = 'flex-start';
            actionPanel.style.overflow = 'visible';

            display = document.createElement('div');
            display.className = 'mwi-max-produceable';
            display.style.cssText = `
                position: absolute;
                top: 100%;
                left: 0;
                right: 0;
                font-size: 11px;
                padding: 4px 8px;
                text-align: center;
                background: rgba(0, 0, 0, 0.7);
                border-top: 1px solid var(--border-color, ${config.COLOR_BORDER});
                z-index: 10;
                line-height: 1.3;
                overflow: hidden;
            `;

            actionPanel.appendChild(display);

            this.scheduleStatsLayoutSync(actionPanel, display);
            this.getResizeObserver().observe(display);
        }

        // Register production panels with sort manager regardless of pin feature state.
        // Gathering panels are registered by gathering-stats.js — skip them here to avoid
        // overwriting their profit data with null.
        if (isProductionAction) {
            actionPanelSort.registerPanel(actionPanel, actionHrid);
        }

        // Create pin icon only when the pinned page feature is enabled
        if (!config.getSetting('actions_pinnedPage')) {
            this.actionElements.set(actionPanel, {
                actionHrid,
                displayElement: display,
                pinElement: null,
            });
            if (display) {
                this.updateCount(actionPanel);
            }
            actionPanelSort.triggerSort();
            return;
        }

        // Create pin icon (for ALL actions - gathering and production)
        const pinIcon = document.createElement('div');
        pinIcon.className = 'mwi-action-pin';
        pinIcon.innerHTML = '📌'; // Pin emoji
        pinIcon.style.cssText = `
            position: absolute;
            bottom: 8px;
            right: 8px;
            font-size: 1.5em;
            cursor: pointer;
            transition: all 0.2s;
            z-index: 11;
            user-select: none;
            filter: grayscale(100%) brightness(0.7);
        `;
        pinIcon.title = 'Pin this action to keep it visible';

        // Pin hover effect
        pinIcon.addEventListener('mouseenter', () => {
            if (!actionPanelSort.isPinned(actionHrid)) {
                pinIcon.style.filter = 'grayscale(50%) brightness(1)';
            }
        });
        pinIcon.addEventListener('mouseleave', () => {
            this.updatePinIcon(pinIcon, actionHrid);
        });

        // Pin click handler
        pinIcon.addEventListener('click', (e) => {
            e.stopPropagation();
            this.togglePin(actionHrid, pinIcon);
        });

        // Set initial pin state
        this.updatePinIcon(pinIcon, actionHrid);

        actionPanel.appendChild(pinIcon);

        // Store reference
        this.actionElements.set(actionPanel, {
            actionHrid: actionHrid,
            displayElement: display,
            pinElement: pinIcon,
        });

        // Note: Profit calculation is deferred to updateAllCounts() in setupObserver()
        // This prevents 20-50 simultaneous API calls during character switch

        // Trigger debounced sort after panels are loaded
        actionPanelSort.triggerSort();
    }

    /**
     * Calculate max produceable count for an action
     * @param {string} actionHrid - The action HRID
     * @param {Map} inventoryIndex - Inventory index map (itemHrid → item)
     * @param {Object} gameData - Game data (optional, will fetch if not provided)
     * @returns {number|null} Max produceable count or null
     */
    calculateMaxProduceable(actionHrid, inventoryIndex = null, gameData = null) {
        const actionDetails = dataManager.getActionDetails(actionHrid);

        // Get inventory index if not provided
        if (!inventoryIndex) {
            const inventory = dataManager.getInventory();
            inventoryIndex = buildInventoryIndex(inventory);
        }

        if (!actionDetails || !inventoryIndex) {
            return null;
        }

        // Get Artisan Tea reduction if active (applies to input materials only, not upgrade items).
        // resolveActionContext drops a drink that is slotted but out of stock and no longer
        // buffed, matching the Missing Materials panel.
        const itemDetailMap = gameData?.itemDetailMap || dataManager.getInitClientData()?.itemDetailMap || {};
        const { equipment, drinks: activeDrinks } = resolveActionContext(actionDetails.type);
        // Invigoration (talisman): the reduction is the weighted mix of its two outcomes
        const artisanBonus = artisanBonusFor({
            equipment,
            drinks: activeDrinks,
            itemDetailMap,
            actionType: actionDetails.type,
        });

        // The Artisan requirement mode the player chose sizes a run the same way Missing Materials does:
        // worst-case bills each craft's rounded-up input, so the count never promises a craft the bag
        // cannot finish. The upgrade slot is never discounted, so it adds a whole +1 either way.
        return affordableCraftsForMode(getArtisanMaterialMode(), (worstCase) => {
            // Calculate max crafts per input (using O(1) Map lookup instead of O(n) array find)
            let upgradeAccountedFor = false;
            const maxCraftsPerInput = actionDetails.inputItems.map((input) => {
                const invItem = inventoryIndex.get(input.itemHrid);
                const invCount = invItem?.count || 0;

                // Materials consumed per action = base requirement × (1 - artisan bonus)
                let materialsPerAction = artisanPerCraftUnits(input.count, artisanBonus, worstCase);

                // If this input item is also the upgrade item, each craft consumes 1 additional
                // unit for the upgrade slot (not affected by Artisan Tea).
                if (actionDetails.upgradeItemHrid === input.itemHrid) {
                    materialsPerAction += 1;
                    upgradeAccountedFor = true;
                }

                // Not a plain floor: IEEE division under-reads exact multiples of a
                // fractional per-action cost (8880 / 8.88 → 999.999…), see the helper
                return affordableActions(invCount, materialsPerAction);
            });

            let minCrafts = Math.min(...maxCraftsPerInput);

            // Check upgrade item (e.g., Enhancement Stones)
            // NOTE: Upgrade items are NOT affected by Artisan Tea (only regular inputItems are)
            // Skip if the upgrade item was already counted as part of an input's per-craft cost.
            if (actionDetails.upgradeItemHrid && !upgradeAccountedFor) {
                const upgradeItem = inventoryIndex.get(actionDetails.upgradeItemHrid);
                const upgradeCount = upgradeItem?.count || 0;
                minCrafts = Math.min(minCrafts, upgradeCount);
            }

            return minCrafts;
        });
    }

    /**
     * Update display count for a single action panel
     * @param {HTMLElement} actionPanel - The action panel element
     * @param {Map} inventoryIndex - Inventory index map (optional)
     */
    async updateCount(actionPanel, inventoryIndex = null, { holdRedraw = false } = {}) {
        const data = this.actionElements.get(actionPanel);

        if (!data) {
            return;
        }

        // Only calculate max crafts for production actions with display element
        let maxCrafts = null;
        if (data.displayElement) {
            maxCrafts = this.calculateMaxProduceable(data.actionHrid, inventoryIndex, dataManager.getInitClientData());

            if (maxCrafts === null) {
                data.displayElement.style.display = 'none';
                data.maxCrafts = null;
                data.lastHtml = null; // Force the next render to rewrite and re-show the element
                this.syncStatsLayout(actionPanel, data.displayElement);
                return;
            }
        }

        // Feed the Craftable sort (null for gathering: no inputs to count)
        actionPanelSort.updateMaxProduceable(actionPanel, maxCrafts);

        // Calculate profit/hr (for both gathering and production)
        let profitPerHour = null;
        let hasMissingPrices = false;
        let outputPriceEstimated = false;
        let excludeSellTax = false;
        let productionData = null;
        const actionDetails = dataManager.getActionDetails(data.actionHrid);

        // The chosen scrolls apply when the tiles use them. The calculators (and the exp one below, started in
        // the same armed span) do their arithmetic before their first await, so the armed span ends first.
        const isGathering = Boolean(actionDetails) && GATHERING_TYPES.includes(actionDetails.type);
        const isProduction = Boolean(actionDetails) && PRODUCTION_TYPES.includes(actionDetails.type);
        const calculateProfit = (options) =>
            isGathering
                ? calculateGatheringProfit(data.actionHrid, options)
                : calculateProductionProfit(data.actionHrid, options);
        const { result: started, simulated } = runWithTileScrolls(actionDetails?.type, () => ({
            profit: isGathering || isProduction ? calculateProfit() : null,
            exp: data.displayElement ? calculateExpPerHour(data.actionHrid) : null,
        }));
        const isSimulated = simulated.length > 0;

        if (actionDetails) {
            if (isGathering) {
                const profitData = await started.profit;
                profitPerHour = profitData?.profitPerHour || null;
                hasMissingPrices = profitData?.hasMissingPrices || false;
                excludeSellTax = profitData?.excludeSellTax || false;
            } else if (isProduction) {
                const profitData = await started.profit;
                productionData = profitData;
                profitPerHour = profitData?.profitPerHour || null;
                hasMissingPrices = profitData?.hasMissingPrices || false;
                outputPriceEstimated = profitData?.outputPriceEstimated || false;
                excludeSellTax = profitData?.excludeSellTax || false;
            }
        }

        // The shared sort cache holds sale-valued, scroll-free rates (task cards read it), so the toggle's
        // untaxed tile figure and a scroll-assuming one each need a real taxed twin. Only paid for while one is on.
        let taxedProfitPerHour = null;
        let realProductionData = productionData;
        if ((excludeSellTax || isSimulated) && (isGathering || isProduction)) {
            const taxed = await runWithoutScrolls(actionDetails.type, () => calculateProfit({ keepSellTax: true }));
            if (isProduction) realProductionData = taxed;
            taxedProfitPerHour = taxed?.hasMissingPrices ? null : (taxed?.profitPerHour ?? null);
        }

        // Store profit value for sorting and update shared sort manager
        const resolvedProfitPerHour = hasMissingPrices ? null : profitPerHour;
        data.profitPerHour = resolvedProfitPerHour;
        data.excludeSellTax = excludeSellTax;
        data.simulatedScrolls = simulated;
        actionPanelSort.updateProfit(actionPanel, resolvedProfitPerHour, {
            excludeSellTax,
            taxedProfitPerHour,
            simulated: isSimulated,
        });

        // Exp/hr of the hour the profit describes: with the upgrade item's crafts in it when the profit has them
        const experience = includeUpgradeCrafts(started.exp, productionData);
        const expPerHour = experience?.expPerHour || null;

        // Stored before the hiding below: the best-action pass also compares tiles the text filter hides,
        // and one without these figures would leave no tile marked best
        if (data.displayElement) {
            const realExpPerHour = isSimulated
                ? includeUpgradeCrafts(
                      runWithoutScrolls(actionDetails.type, () => calculateExpPerHour(data.actionHrid)),
                      realProductionData
                  )?.expPerHour || null
                : expPerHour;
            data.maxCrafts = maxCrafts;
            data.expPerHour = expPerHour;
            data.expNote = upgradeCraftsNote(experience);
            data.hasMissingPrices = hasMissingPrices;
            data.outputPriceEstimated = outputPriceEstimated;
            actionPanelSort.updateExpPerHour(
                actionPanel,
                expPerHour,
                isSimulated ? { cachedExpPerHour: realExpPerHour } : {}
            );
            paintTileScrollMark(data.displayElement, simulated);
        }

        // Check if we should hide actions with negative profit (unless pinned)
        const hideNegativeProfit = config.getSetting('actionPanel_hideNegativeProfit');
        const isPinned = actionPanelSort.isPinned(data.actionHrid);
        const isFilterHidden = actionFilter.isFilterHidden(actionPanel);

        if (hideNegativeProfit && resolvedProfitPerHour !== null && resolvedProfitPerHour < 0 && !isPinned) {
            // Hide the entire action panel (unless it's pinned). Marked, so clearing or changing the text
            // filter does not bring back a tile whose stat lines still show the figures from before.
            actionPanel.dataset.mwiProfitHidden = 'true';
            actionPanel.style.display = 'none';
            return;
        }
        delete actionPanel.dataset.mwiProfitHidden;
        if (isFilterHidden) {
            // Hide the panel if filter doesn't match
            actionPanel.style.display = 'none';
            return;
        } else {
            // Show the action panel (in case it was previously hidden)
            actionPanel.style.display = '';
        }

        // Only update display element if it exists (production actions only)
        if (!data.displayElement) {
            return;
        }

        // A bulk pass rewrites the tiles already showing lines together, with their marks and blended Eff. XP
        if (holdRedraw && data.displayElement.firstElementChild) {
            data.held = true;
            return;
        }
        this.renderStats(actionPanel, data);
    }

    /**
     * Draw a production tile's stat lines from its stored figures and size them to fit. A tile in a hidden
     * tab is drawn when the tab is shown.
     * @param {HTMLElement} actionPanel - Action panel container
     * @param {Object} data - Stored action data
     */
    renderStats(actionPanel, data) {
        if (this.deferWhileHidden(actionPanel, data)) return;
        data.stale = false;

        const { maxCrafts, profitPerHour, expPerHour, hasMissingPrices, outputPriceEstimated, excludeSellTax } = data;

        // Color coding for "Can produce"
        let canProduceColor;
        if (maxCrafts === 0) {
            canProduceColor = config.COLOR_LOSS; // Red - can't craft
        } else if (maxCrafts < 5) {
            canProduceColor = config.COLOR_WARNING; // Orange/yellow - low materials
        } else {
            canProduceColor = config.COLOR_PROFIT; // Green - plenty of materials
        }

        // Build display HTML using .mwi-action-stat-line divs so fitLineFontSizes
        // can size each line immediately — avoids the multi-second flash of tiny
        // unsized text that occurred when sizing was deferred to addBestActionIndicators.
        const showMaxProduceable = config.getSetting('actionPanel_maxProduceable');
        const showProfit = config.getSetting('actionPanel_showProfitPerHour_production');
        const showExp = config.getSetting('actionPanel_showExpPerHour_production');

        const scrollMark = tileScrollMarker(data.simulatedScrolls);
        let html = '';

        if (showMaxProduceable) {
            html += `<div class="mwi-action-stat-line" style="white-space: nowrap;">`;
            html += `<span style="color: ${canProduceColor};">Can produce: ${maxCrafts.toLocaleString()}</span></div>`;
        }

        if (showProfit) {
            if (hasMissingPrices) {
                html += `<div class="mwi-action-stat-line" style="white-space: nowrap;">`;
                html += `<span data-stat="profit" style="color: ${config.SCRIPT_COLOR_ALERT};">Profit/hr: -- ⚠</span></div>`;
            } else if (profitPerHour !== null) {
                const profitColor = profitPerHour >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS;
                const profitSign = profitPerHour >= 0 ? '' : '-';
                const estimatedNote = outputPriceEstimated ? ' ⚠' : '';
                html += `<div class="mwi-action-stat-line" style="white-space: nowrap;">`;
                html += `<span data-stat="profit"${profitTitleAttr(excludeSellTax)} style="color: ${profitColor};">Profit/hr: ${profitSign}${formatKMB(Math.abs(profitPerHour))}${estimatedNote}${sellTaxMarker(excludeSellTax)}${scrollMark}</span></div>`;
            }
        }

        if (showExp && expPerHour !== null && expPerHour > 0) {
            html += `<div class="mwi-action-stat-line" style="white-space: nowrap;">`;
            html += `<span data-stat="exp"${data.expNote ? ` title="${data.expNote}"` : ''} style="color: #fff;">Exp/hr: ${formatKMB(expPerHour)}${scrollMark}</span></div>`;
        }

        if (
            showProfit &&
            showExp &&
            !hasMissingPrices &&
            profitPerHour !== null &&
            expPerHour !== null &&
            expPerHour > 0
        ) {
            html += `<div class="mwi-action-stat-line" style="white-space: nowrap;">`;
            html += `<span data-stat="overall"${sellTaxTitleAttr(excludeSellTax)} style="color: #fff;">Eff. XP/hr: ${formatKMB(expPerHour)}${sellTaxMarker(excludeSellTax)}${scrollMark}</span></div>`;
        }

        // Rewriting innerHTML inserts new elements every time, which wakes every DOM observer handler.
        // When the rendered lines are unchanged keep the existing elements (and their font fit).
        if (data.lastHtml === html && (!html || data.displayElement.firstElementChild)) {
            return;
        }
        data.lastHtml = html;
        const showing =
            Boolean(data.displayElement.firstElementChild) && data.displayElement.style.visibility !== 'hidden';
        data.displayElement.innerHTML = html;
        if (!html) {
            data.displayElement.style.display = 'none';
            return;
        }
        data.displayElement.style.display = 'block';
        // Only a first draw hides until sized: lines already showing are never blanked by a redraw
        if (!showing) data.displayElement.style.visibility = 'hidden';
        this.fitLineFontSizes(actionPanel, data.displayElement);
    }

    /**
     * Put off drawing a tile that sits in a hidden tab: its figures are kept, and the tab is watched so the
     * tile is drawn when it is shown. Asked of the class on the tab, so no layout is read.
     * @param {HTMLElement} actionPanel - Action panel container
     * @param {Object} data - Stored action data
     * @returns {boolean} True when the tile is hidden and must not be drawn now
     */
    deferWhileHidden(actionPanel, data) {
        const hiddenTab = actionPanel.closest('[class*="TabPanel_hidden"]');
        if (!hiddenTab) return false;
        data.stale = true;
        if (!this.tabRevealObserver) {
            this.tabRevealObserver = new MutationObserver((mutations) => this.drawRevealedTiles(mutations));
        }
        this.tabRevealObserver.observe(hiddenTab, { attributes: true, attributeFilter: ['class'] });
        return true;
    }

    /**
     * Draw the tiles of a tab that has just been shown. Runs from the MutationObserver, so before the next
     * paint: the tab never appears with the figures or the best marks it was hidden with.
     * @param {MutationRecord[]} mutations - Class changes on watched tabs
     */
    drawRevealedTiles(mutations) {
        const shown = mutations
            .map((mutation) => mutation.target)
            .filter((tab) => !tab.matches('[class*="TabPanel_hidden"]'));
        if (!shown.length) return;

        let drew = false;
        for (const [actionPanel, data] of this.actionElements.entries()) {
            // `maxCrafts` is absent until the tile's first figures are in (that update draws it), and null
            // when there is no count to show
            if (!data.stale || !data.displayElement || data.maxCrafts == null) continue;
            if (!shown.some((tab) => tab.contains(actionPanel))) continue;
            this.renderStats(actionPanel, data);
            drew = true;
        }
        // Now, not with the next update: the blended Eff. XP line and the marks come from this pass
        if (drew) this.addBestActionIndicators();
    }

    /**
     * Update all counts
     */
    async updateAllCounts() {
        // This prevents all 20+ calculations from triggering simultaneous fetches
        if (!marketAPI.isLoaded()) {
            await marketAPI.fetch();
        }

        // Get inventory once and build index for O(1) lookups
        const inventory = dataManager.getInventory();

        if (!inventory) {
            return;
        }

        // Build inventory index once (O(n) cost, but amortized across all panels)
        const inventoryIndex = buildInventoryIndex(inventory);

        // Clean up stale references and update valid ones. One panel at a
        // time with the frame handed back on a clock — fired as one burst,
        // twenty-plus tile updates and their layout were a 200ms stall on
        // every action completion (found by the pformance stall ledger,
        // 2026-08-29: `timeout:` at this debounce, 70ms of it measured here)
        let sliceStart = performance.now();
        for (const actionPanel of [...this.actionElements.keys()]) {
            if (document.body.contains(actionPanel)) {
                await this.updateCount(actionPanel, inventoryIndex, { holdRedraw: true });
                if (performance.now() - sliceStart > 10) {
                    await yieldToBrowser();
                    sliceStart = performance.now();
                }
            } else {
                // Panel no longer in DOM - remove injected elements BEFORE deleting from Map
                const data = this.actionElements.get(actionPanel);
                if (data) {
                    if (data.displayElement) {
                        data.displayElement.innerHTML = ''; // Clear innerHTML to break references
                        data.displayElement.remove();
                        data.displayElement = null; // Null out reference for GC
                    }
                    if (data.pinElement) {
                        data.pinElement.innerHTML = ''; // Clear innerHTML to break references
                        data.pinElement.remove();
                        data.pinElement = null; // Null out reference for GC
                    }
                }
                this.actionElements.delete(actionPanel);
                actionPanelSort.unregisterPanel(actionPanel);
            }
        }

        // Written and marked in one task, so no tile is painted with its own XP on the Eff. line meanwhile
        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (!data.held) continue;
            data.held = false;
            if (data.maxCrafts != null && document.body.contains(actionPanel)) this.renderStats(actionPanel, data);
        }

        // Find best actions and add indicators
        this.addBestActionIndicators();

        // Trigger sort via shared manager
        actionPanelSort.triggerSort();

        this.syncAllStatsLayouts();
    }

    /**
     * Find best actions and add visual indicators
     */
    addBestActionIndicators() {
        let bestProfit = null;
        let bestProfitExp = null;
        let bestProfitHrid = null;
        let bestExp = null;
        let bestOverall = null;
        let bestProfitPanels = [];
        let bestExpPanels = [];
        let bestOverallPanels = [];

        // First pass: find the best values
        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (!document.body.contains(actionPanel) || !data.displayElement) {
                continue;
            }
            // Hidden for its loss: a mark on it would be seen by nobody and missing from the tiles shown
            if (actionPanel.dataset.mwiProfitHidden) continue;

            const { profitPerHour, expPerHour, hasMissingPrices, outputPriceEstimated } = data;
            const unreliablePrice = hasMissingPrices || outputPriceEstimated;

            // Skip actions with missing or estimated prices for profit comparison
            if (!unreliablePrice && profitPerHour !== null && profitPerHour > 0) {
                if (bestProfit === null || profitPerHour > bestProfit) {
                    bestProfit = profitPerHour;
                    bestProfitExp = expPerHour;
                    bestProfitHrid = data.actionHrid;
                    bestProfitPanels = [actionPanel];
                } else if (profitPerHour === bestProfit) {
                    bestProfitPanels.push(actionPanel);
                }
            }

            // Find best exp/hr
            if (expPerHour !== null && expPerHour > 0) {
                if (bestExp === null || expPerHour > bestExp) {
                    bestExp = expPerHour;
                    bestExpPanels = [actionPanel];
                } else if (expPerHour === bestExp) {
                    bestExpPanels.push(actionPanel);
                }
            }
        }

        // Second pass: compute gold-neutral effective XP/hr and find best overall
        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (!document.body.contains(actionPanel) || !data.displayElement) {
                continue;
            }
            // Hidden for its loss: a mark on it would be seen by nobody and missing from the tiles shown
            if (actionPanel.dataset.mwiProfitHidden) continue;

            const { profitPerHour, expPerHour, hasMissingPrices, outputPriceEstimated } = data;
            const unreliablePrice = hasMissingPrices || outputPriceEstimated;
            if (unreliablePrice || profitPerHour === null || expPerHour === null || expPerHour <= 0) {
                data.effectiveXpPerHour = null;
                continue;
            }

            let effectiveXp;
            if (profitPerHour >= 0) {
                effectiveXp = expPerHour;
            } else if (bestProfit > 0) {
                const loss = Math.abs(profitPerHour);
                const recoveryRatio = loss / bestProfit;
                effectiveXp = (expPerHour + recoveryRatio * (bestProfitExp || 0)) / (1 + recoveryRatio);
            } else {
                // No profitable action to recover the loss with: there is no gold-neutral figure,
                // and the one from an earlier pass is no longer true
                data.effectiveXpPerHour = null;
                continue;
            }

            data.effectiveXpPerHour = effectiveXp;

            if (bestOverall === null || effectiveXp > bestOverall) {
                bestOverall = effectiveXp;
                bestOverallPanels = [actionPanel];
            } else if (effectiveXp === bestOverall) {
                bestOverallPanels.push(actionPanel);
            }
        }

        // Third pass: update emoji indicators in-place on existing spans.
        // Avoids rewriting innerHTML (which would cause a flash + re-size).
        const EMOJIS = [' 💰', ' 🧠', ' 🏆'];
        const stripEmoji = (text) => {
            let t = text;
            for (const e of EMOJIS) t = t.replace(e, '');
            return t;
        };

        const bestProfitName = bestProfitHrid
            ? dataManager.getActionDetails(bestProfitHrid)?.name || bestProfitHrid
            : null;

        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (!document.body.contains(actionPanel) || !data.displayElement) {
                continue;
            }

            const isBestProfit = bestProfitPanels.includes(actionPanel);
            const isBestExp = bestExpPanels.includes(actionPanel);
            const isBestOverall = bestOverallPanels.includes(actionPanel);

            // A tile in a hidden tab still counts towards the best above; it is drawn when the tab is shown
            if (this.deferWhileHidden(actionPanel, data)) continue;

            const profitSpan = data.displayElement.querySelector('[data-stat="profit"]');
            if (profitSpan) {
                profitSpan.textContent = stripEmoji(profitSpan.textContent) + (isBestProfit ? ' 💰' : '');
            }

            const expSpan = data.displayElement.querySelector('[data-stat="exp"]');
            if (expSpan) {
                expSpan.textContent = stripEmoji(expSpan.textContent) + (isBestExp ? ' 🧠' : '');
            }

            const overallSpan = data.displayElement.querySelector('[data-stat="overall"]');
            if (overallSpan) {
                const effXp = data.effectiveXpPerHour;
                // Without a blended figure the line is the action's own XP/hr, as it was first drawn
                const label = `Eff. XP/hr: ${formatKMB(effXp ?? data.expPerHour)}`;
                overallSpan.textContent =
                    label +
                    sellTaxMarker(data.excludeSellTax) +
                    tileScrollMarker(data.simulatedScrolls) +
                    (isBestOverall ? ' 🏆' : '');

                if (data.profitPerHour < 0 && bestProfit > 0 && effXp != null) {
                    const loss = Math.abs(data.profitPerHour);
                    const ratio = loss / bestProfit;
                    overallSpan.title =
                        `Gold-neutral XP rate\n` +
                        `This action: ${formatKMB(data.expPerHour)} XP/hr, -${formatKMB(loss)}/hr\n` +
                        `Recovery: ${bestProfitName} (+${formatKMB(bestProfit)}/hr, ${formatKMB(bestProfitExp || 0)} XP/hr)\n` +
                        `Ratio: ${ratio.toFixed(2)}hr recovery per 1hr action\n` +
                        `Blended: (${formatKMB(data.expPerHour)} + ${ratio.toFixed(2)} × ${formatKMB(bestProfitExp || 0)}) / ${(1 + ratio).toFixed(2)} = ${formatKMB(effXp)}`;
                } else {
                    overallSpan.title = '';
                }
                // The ratio and the ranking are built from untaxed profit under the toggle
                if (data.excludeSellTax) {
                    overallSpan.title = overallSpan.title
                        ? `${overallSpan.title}
${SELL_TAX_EXCLUDED_TOOLTIP}`
                        : SELL_TAX_EXCLUDED_TOOLTIP;
                }
            }

            // Re-fit font sizes now that emoji may have changed span widths.
            this.fitLineFontSizes(actionPanel, data.displayElement);
        }
    }

    /**
     * Fit each stat line to the action panel width
     * @param {HTMLElement} actionPanel - Action panel container
     * @param {HTMLElement} displayElement - Stats container
     */
    fitLineFontSizes(actionPanel, displayElement, retries = 4) {
        // One pending fit per tile. Every price or inventory update asks for a fit of every tile, and a
        // hidden tab runs no animation frames, so without this each update queued another frame per tile
        // and a tab left in the background for hours ran them all at once when it came back.
        const queued = this.pendingFits.get(displayElement);
        if (queued) {
            queued.actionPanel = actionPanel;
            queued.retries = Math.max(queued.retries, retries);
            return;
        }
        const job = { actionPanel, retries };
        this.pendingFits.set(displayElement, job);
        requestAnimationFrame(() => {
            this.pendingFits.delete(displayElement);
            this.fitLineFontSizesNow(job.actionPanel, displayElement, job.retries);
        });
    }

    /**
     * The fit itself, run from the frame {@link fitLineFontSizes} queued
     * @param {HTMLElement} actionPanel - Action panel container
     * @param {HTMLElement} displayElement - Stats container
     * @param {number} retries - Zero-width retries left
     */
    fitLineFontSizesNow(actionPanel, displayElement, retries) {
        // A tile that is gone or hidden (negative profit, the filter) has no width to fit to: waiting
        // for one only spent four retries per update. It is fitted again when it is drawn again.
        if (!actionPanel.isConnected || actionPanel.style.display === 'none') {
            displayElement.style.visibility = '';
            return;
        }
        const panelWidth = actionPanel.getBoundingClientRect().width;
        const fallbackWidth = displayElement.getBoundingClientRect().width;
        const rawWidth = panelWidth || fallbackWidth;
        const availableWidth = Math.max(0, rawWidth - 16);
        if (!availableWidth) {
            // Shown unsized while waiting: four retries are a quarter of a second of blank tile otherwise
            displayElement.style.visibility = '';
            if (retries > 0) {
                setTimeout(() => this.fitLineFontSizes(actionPanel, displayElement, retries - 1), 60);
            }
            return;
        }

        const baseFontSize = 11;
        const minFontSize = 5;
        const lines = displayElement.querySelectorAll('.mwi-action-stat-line');

        lines.forEach((line) => {
            const textSpan = line.querySelector('span');
            if (!textSpan) {
                return;
            }

            textSpan.style.setProperty('display', 'inline-block');
            textSpan.style.setProperty('transform-origin', 'left center');
            textSpan.style.setProperty('transform', 'scaleX(1)');

            let fontSize = baseFontSize;
            textSpan.style.setProperty('font-size', `${fontSize}px`, 'important');
            let textWidth = textSpan.getBoundingClientRect().width;
            let iterations = 0;

            while (textWidth > availableWidth && fontSize > minFontSize && iterations < 20) {
                fontSize -= 1;
                textSpan.style.setProperty('font-size', `${fontSize}px`, 'important');
                textWidth = textSpan.getBoundingClientRect().width;
                iterations += 1;
            }

            if (textWidth > availableWidth) {
                const scaleX = Math.max(0.6, availableWidth / textWidth);
                textSpan.style.setProperty('transform', `scaleX(${scaleX})`);
            }
        });

        // Reveal now that sizing is complete.
        displayElement.style.visibility = '';

        this.syncStatsLayout(actionPanel, displayElement);
        this.scheduleStatsLayoutSync(actionPanel, displayElement);
    }

    getResizeObserver() {
        if (!this.resizeObserver) {
            this.resizeObserver = new ResizeObserver((entries) => {
                for (const entry of entries) {
                    const displayElement = entry.target;
                    const actionPanel = displayElement.parentElement;
                    if (actionPanel) {
                        this.syncStatsLayout(actionPanel, displayElement);
                        this.scheduleStatsLayoutSync(actionPanel, displayElement);
                    }
                }
            });
        }
        return this.resizeObserver;
    }

    syncStatsLayout(actionPanel, displayElement) {
        if (!actionPanel || !displayElement) return;
        if (!document.body.contains(actionPanel) || !document.body.contains(displayElement)) return;

        actionPanel.style.alignSelf = 'flex-start';
        actionPanel.style.overflow = 'visible';

        if (actionPanel.style.position !== 'relative' && actionPanel.style.position !== 'absolute') {
            actionPanel.style.position = 'relative';
        }

        if (displayElement.style.display === 'none') {
            actionPanel.style.marginBottom = '';
            return;
        }

        const height = Math.ceil(displayElement.getBoundingClientRect().height || displayElement.offsetHeight || 0);

        if (height > 0) {
            actionPanel.style.marginBottom = `${height}px`;
        }
    }

    scheduleStatsLayoutSync(actionPanel, displayElement) {
        // One pending sync per tile, for the same reason as fitLineFontSizes
        if (this.pendingSyncs.has(displayElement)) return;
        this.pendingSyncs.add(displayElement);
        requestAnimationFrame(() => {
            this.pendingSyncs.delete(displayElement);
            this.syncStatsLayout(actionPanel, displayElement);
            requestAnimationFrame(() => {
                this.syncStatsLayout(actionPanel, displayElement);
            });
        });
    }

    syncAllStatsLayouts() {
        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (!document.body.contains(actionPanel) || !data.displayElement) continue;
            // No height to read in a hidden tab; the draw on reveal syncs it
            if (actionPanel.closest('[class*="TabPanel_hidden"]')) continue;
            this.scheduleStatsLayoutSync(actionPanel, data.displayElement);
        }
    }

    /**
     * Toggle pin state for an action
     * @param {string} actionHrid - Action HRID to toggle
     * @param {HTMLElement} pinIcon - Pin icon element
     */
    async togglePin(actionHrid, pinIcon) {
        await actionPanelSort.togglePin(actionHrid);

        // Update icon appearance
        this.updatePinIcon(pinIcon, actionHrid);

        // Re-sort and re-filter panels
        await this.updateAllCounts();
    }

    /**
     * Update pin icon appearance based on pinned state
     * @param {HTMLElement} pinIcon - Pin icon element
     * @param {string} actionHrid - Action HRID
     */
    updatePinIcon(pinIcon, actionHrid) {
        const isPinned = actionPanelSort.isPinned(actionHrid);
        if (isPinned) {
            // Pinned: Full color, bright, larger
            pinIcon.style.filter = 'grayscale(0%) brightness(1.2) drop-shadow(0 0 3px rgba(255, 100, 0, 0.8))';
            pinIcon.style.transform = 'scale(1.1)';
        } else {
            // Unpinned: Grayscale, dimmed, normal size
            pinIcon.style.filter = 'grayscale(100%) brightness(0.7)';
            pinIcon.style.transform = 'scale(1)';
        }
        pinIcon.title = isPinned ? 'Unpin this action' : 'Pin this action to keep it visible';
    }

    /**
     * Clear all DOM references to prevent memory leaks during character switch
     */
    clearAllReferences() {
        // Clear profit calculation timeout
        if (this.profitCalcTimeout) {
            clearTimeout(this.profitCalcTimeout);
            this.profitCalcTimeout = null;
        }

        this.timerRegistry.clearAll();

        if (this.resizeObserver) {
            this.resizeObserver.disconnect();
            this.resizeObserver = null;
        }
        this.tabRevealObserver?.disconnect();
        this.tabRevealObserver = null;

        // CRITICAL: Remove injected DOM elements BEFORE clearing Maps
        // This prevents detached SVG elements from accumulating
        // Note: .remove() is safe to call even if element is already detached
        for (const [actionPanel, data] of this.actionElements.entries()) {
            if (data.displayElement) {
                data.displayElement.innerHTML = ''; // Clear innerHTML to break event listener references
                data.displayElement.remove();
                data.displayElement = null; // Null out reference for GC
            }
            if (data.pinElement) {
                data.pinElement.innerHTML = ''; // Clear innerHTML to break event listener references
                data.pinElement.remove();
                data.pinElement = null; // Null out reference for GC
            }
            actionPanel.style.marginBottom = '';
            actionPanel.style.overflow = '';
        }

        // Clear all action element references (prevents detached DOM memory leak)
        this.actionElements.clear();

        // Clear shared sort manager's panel references
        actionPanelSort.clearAllPanels();
    }

    /**
     * Disable the max produceable display
     */
    disable() {
        noteTeardown(this);
        try {
            // Clear debounce timers
            clearTimeout(this.itemsUpdatedDebounceTimer);
            clearTimeout(this.actionCompletedDebounceTimer);
            this.itemsUpdatedDebounceTimer = null;
            this.actionCompletedDebounceTimer = null;
            clearTimeout(this.scrollsChangedTimer);
            this.scrollsChangedTimer = null;
            if (this.stopTileScrolls) {
                this.stopTileScrolls();
                this.stopTileScrolls = null;
            }

            if (this.itemsUpdatedHandler) {
                dataManager.off('items_updated', this.itemsUpdatedHandler);
                this.itemsUpdatedHandler = null;
            }

            if (this.consumablesUpdatedHandler) {
                dataManager.off('consumables_updated', this.consumablesUpdatedHandler);
                this.consumablesUpdatedHandler = null;
            }

            if (this.buffsUpdatedHandler) {
                dataManager.off('buffs_updated', this.buffsUpdatedHandler);
                this.buffsUpdatedHandler = null;
            }

            if (this.pricesUpdatedHandler) {
                marketAPI.off?.(this.pricesUpdatedHandler);
                this.pricesUpdatedHandler = null;
            }

            if (this.characterSwitchingHandler) {
                dataManager.off('character_switching', this.characterSwitchingHandler);
                this.characterSwitchingHandler = null;
            }

            if (this.pricingModeHandler) {
                config.offSettingChange('profitCalc_pricingMode', this.pricingModeHandler);
                for (const key of [
                    ...PATIENT_TICK_SETTING_KEYS,
                    IRONCOW_VALUATION_SETTING,
                    SELL_TAX_SETTING,
                    CRAFT_UPGRADE_SETTING,
                    'actions_artisanMaterialMode',
                ]) {
                    config.offSettingChange(key, this.pricingModeHandler);
                }
                this.pricingModeHandler = null;
            }

            if (this.maxProduceableSettingHandler) {
                config.offSettingChange('actionPanel_maxProduceable', this.maxProduceableSettingHandler);
                this.maxProduceableSettingHandler = null;
            }

            if (this.profitPerHourSettingHandler) {
                config.offSettingChange('actionPanel_showProfitPerHour_production', this.profitPerHourSettingHandler);
                config.offSettingChange('actionPanel_hideNegativeProfit', this.profitPerHourSettingHandler);
                this.profitPerHourSettingHandler = null;
            }

            if (this.expPerHourSettingHandler) {
                config.offSettingChange('actionPanel_showExpPerHour_production', this.expPerHourSettingHandler);
                this.expPerHourSettingHandler = null;
            }

            if (this.pinnedPageSettingHandler) {
                config.offSettingChange('actions_pinnedPage', this.pinnedPageSettingHandler);
                this.pinnedPageSettingHandler = null;
            }

            // Tiles this module hid for negative profit come back (a tile the filter hides stays hidden)
            for (const panel of this.actionElements.keys()) {
                delete panel.dataset.mwiProfitHidden;
                if (panel.style.display === 'none' && !actionFilter.isFilterHidden(panel)) panel.style.display = '';
            }

            // Clear all DOM references
            this.clearAllReferences();

            // Remove DOM observer
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            if (this.mutationObserver) {
                this.mutationObserver.disconnect();
                this.mutationObserver = null;
            }

            // Remove all injected elements
            document.querySelectorAll('.mwi-max-produceable').forEach((el) => el.remove());
            document.querySelectorAll('.mwi-action-pin').forEach((el) => el.remove());
            this.actionElements.clear();

            this.isInitialized = false;
        } catch (error) {
            console.error('[Max Produceable] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const maxProduceable = new MaxProduceable();

export default maxProduceable;
