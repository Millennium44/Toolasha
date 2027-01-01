/**
 * Consumable Tooltips Feature
 * Adds HP/MP restoration stats to food/drink tooltips
 */

import config from '../../core/config.js';
import marketAPI from '../../api/marketplace.js';
import dataManager from '../../core/data-manager.js';
import { numberFormatter } from '../../utils/formatters.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import dom from '../../utils/dom.js';
import tooltipObserver from '../../core/tooltip-observer.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';

/**
 * TooltipConsumables class handles injecting consumable stats into item tooltips
 */
class TooltipConsumables {
    constructor() {
        this.unregisterObserver = null;
        this.isActive = false;
        this.isInitialized = false;
        this.itemNameToHridCache = null; // Lazy-loaded reverse lookup cache
        this.itemNameToHridCacheSource = null; // Track source for invalidation
    }

    /**
     * Initialize the consumable tooltips feature
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('showConsumTips')) {
            return;
        }

        this.isInitialized = true;

        // Wait for market data to load (needed for cost calculations)
        if (!marketAPI.isLoaded()) {
            // Joins the startup fetch the entrypoint already began (or the cache)
            await marketAPI.fetch();
            // Switched off while the prices loaded: subscribing now would outlive disable()
            if (!this.isInitialized) return;
        }

        // Add CSS to prevent tooltip cutoff (if not already added)
        this.addTooltipStyles();

        // Register with centralized DOM observer
        this.setupObserver();
    }

    /**
     * Add CSS styles to prevent tooltip cutoff
     *
     * CRITICAL: CSS alone is not enough! MUI uses JavaScript to position tooltips
     * with transform3d(), which can place them off-screen. We need both:
     * 1. CSS: Enables scrolling when tooltip is taller than viewport
     * 2. JavaScript: Repositions tooltip when it extends beyond viewport (see fixTooltipOverflow)
     */
    addTooltipStyles() {
        // Check if styles already exist (might be added by tooltip-prices)
        if (document.getElementById('mwi-tooltip-fixes')) {
            return; // Already added
        }

        const css = `
            /* Ensure tooltip content is scrollable if too tall */
            .MuiTooltip-tooltip {
                max-height: calc(100vh - 20px) !important;
                overflow-y: auto !important;
            }

            /* Also target the popper container */
            .MuiTooltip-popper {
                max-height: 100vh !important;
            }

            /* Add subtle scrollbar styling */
            .MuiTooltip-tooltip::-webkit-scrollbar {
                width: 6px;
            }

            .MuiTooltip-tooltip::-webkit-scrollbar-track {
                background: rgba(0, 0, 0, 0.2);
            }

            .MuiTooltip-tooltip::-webkit-scrollbar-thumb {
                background: rgba(255, 255, 255, 0.3);
                border-radius: 3px;
            }

            .MuiTooltip-tooltip::-webkit-scrollbar-thumb:hover {
                background: rgba(255, 255, 255, 0.5);
            }
        `;

        dom.addStyles(css, 'mwi-tooltip-fixes');
    }

    /**
     * Set up observer to watch for tooltip elements
     */
    setupObserver() {
        // Subscribe to the shared tooltip observer, which classifies each
        // popper once and hands every tooltip feature the result
        tooltipObserver.subscribe('TooltipConsumables', (tooltipElement, eventType, info) => {
            if (eventType !== 'opened' || !info?.isTooltipPopper) return;
            this.handleTooltip(tooltipElement, info);
        });
        this.unregisterObserver = () => tooltipObserver.unsubscribe('TooltipConsumables');

        this.isActive = true;
    }

    /**
     * Handle a tooltip element
     * @param {Element} tooltipElement - The tooltip popper element
     * @param {import('../../core/tooltip-observer.js').TooltipInfo} [info] - Its classification
     *   (probed here when a caller has none)
     */
    async handleTooltip(tooltipElement, info = tooltipObserver.classify(tooltipElement)) {
        // Check if it's an item tooltip
        if (!info.isItemTooltip) {
            return; // Not an item tooltip
        }

        const itemName = info.itemName;

        // Guard against duplicate processing, keyed on the item name so a reused
        // MUI popper showing a different item is re-processed (mirrors tooltip-prices)
        if (tooltipElement.dataset.consumablesProcessedItem === itemName) {
            return;
        }

        // Item changed (or first visit) — remove stale injected content from the previous item
        if (tooltipElement.dataset.consumablesProcessedItem) {
            tooltipElement.querySelector('.consumable-stats-injected')?.remove();
        }

        tooltipElement.dataset.consumablesProcessedItem = itemName;

        // Get the item HRID from the tooltip
        const itemHrid = this.extractItemHrid(tooltipElement, info);

        if (!itemHrid) {
            return;
        }

        // Get item details
        const itemDetails = dataManager.getItemDetails(itemHrid);

        if (!itemDetails || !itemDetails.consumableDetail) {
            return; // Not a consumable
        }

        // Calculate consumable stats
        const consumableStats = this.calculateConsumableStats(itemHrid, itemDetails);

        if (!consumableStats) {
            return; // No stats to show
        }

        // Inject consumable display
        this.injectConsumableDisplay(tooltipElement, consumableStats);

        // Fix tooltip overflow (ensure it stays in viewport)
        dom.fixTooltipOverflow(tooltipElement);
    }

    /**
     * Extract item HRID from tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @param {import('../../core/tooltip-observer.js').TooltipInfo} [info] - Its classification
     * @returns {string|null} Item HRID or null
     */
    extractItemHrid(tooltipElement, info = tooltipObserver.classify(tooltipElement)) {
        if (!info.isItemTooltip) {
            return null;
        }

        const itemName = info.itemName;

        const initData = dataManager.getInitClientData();
        if (!initData || !initData.itemDetailMap) {
            return null;
        }

        // The sprite or item link first: a translated client's displayed name does not match the
        // item data's English name. The name is the fallback for tooltips that carry neither
        if (info.itemHrid && initData.itemDetailMap[info.itemHrid]) {
            return info.itemHrid;
        }

        // Return cached map if source data hasn't changed (handles character switch)
        if (this.itemNameToHridCache && this.itemNameToHridCacheSource === initData.itemDetailMap) {
            return this.itemNameToHridCache.get(itemName) || null;
        }

        // Build itemName -> HRID map
        const map = new Map();
        for (const [hrid, item] of Object.entries(initData.itemDetailMap)) {
            map.set(item.name, hrid);
        }

        // Only cache if we got actual entries (avoid poisoning with empty map)
        if (map.size > 0) {
            this.itemNameToHridCache = map;
            this.itemNameToHridCacheSource = initData.itemDetailMap;
        }

        // Return result from newly built map
        return map.get(itemName) || null;
    }

    /**
     * Calculate consumable stats
     * @param {string} itemHrid - Item HRID
     * @param {Object} itemDetails - Item details from game data
     * @returns {Object|null} Consumable stats or null
     */
    calculateConsumableStats(itemHrid, itemDetails) {
        const consumable = itemDetails.consumableDetail;

        if (!consumable) {
            return null;
        }

        // Get the restoration type and amount
        let restoreType = null;
        let restoreAmount = 0;

        // Check for HP restoration
        if (consumable.hitpointRestore) {
            restoreType = 'HP';
            restoreAmount = consumable.hitpointRestore;
        }
        // Check for MP restoration
        else if (consumable.manapointRestore) {
            restoreType = 'MP';
            restoreAmount = consumable.manapointRestore;
        }

        if (!restoreType || restoreAmount === 0) {
            return null; // No restoration stats
        }

        // Track BOTH durations separately
        const recoveryDuration = consumable.recoveryDuration ? consumable.recoveryDuration / 1e9 : 0;
        const cooldownDuration = consumable.cooldownDuration ? consumable.cooldownDuration / 1e9 : 0;

        // Restore per second (for over-time items)
        const restorePerSecond = recoveryDuration > 0 ? restoreAmount / recoveryDuration : 0;

        // Market price for cost calculations: what the player pays, on their own Buy side (profit pricing
        // mode, patient tick, custom price, an Iron Cow character's own valuation), which also says when
        // the figure is a value-map stand-in rather than a listing
        const price = getItemPriceInfo(itemHrid, { context: 'profit', side: 'buy' });
        const buyPrice = price.price > 0 ? price.price : 0;
        const buyEstimated = buyPrice > 0 && price.estimated;

        // Cost per HP or MP
        const costPerPoint = buyPrice > 0 ? buyPrice / restoreAmount : 0;

        // Daily max based on COOLDOWN, not recovery duration
        const usesPerDay = cooldownDuration > 0 ? (24 * 60 * 60) / cooldownDuration : 0;
        const dailyMax = restoreAmount * usesPerDay;

        return {
            restoreType,
            restoreAmount,
            restorePerSecond,
            recoveryDuration, // How long healing takes
            cooldownDuration, // How often you can use it
            buyPrice,
            buyEstimated,
            costPerPoint,
            dailyMax,
            usesPerDay,
        };
    }

    /**
     * Inject consumable display into tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @param {Object} stats - Consumable stats
     */
    injectConsumableDisplay(tooltipElement, stats) {
        const tooltipText = tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText) {
            return;
        }

        if (tooltipText.querySelector('.consumable-stats-injected')) {
            return;
        }

        // Create consumable display container
        const consumableDiv = dom.createStyledDiv(
            { color: config.COLOR_TOOLTIP_INFO, marginTop: '8px' },
            '',
            'consumable-stats-injected'
        );

        // Build consumable display
        let html = '<div style="border-top: 1px solid rgba(255,255,255,0.2); padding-top: 8px;">';

        // CONSUMABLE STATS section
        html += '<div style="font-weight: bold; margin-bottom: 4px;">CONSUMABLE STATS</div>';
        html += '<div style="font-size: 0.9em; margin-left: 8px;">';

        // Restores line
        if (stats.recoveryDuration > 0) {
            html += `<div>Restores: ${numberFormatter(stats.restorePerSecond, 1)} ${stats.restoreType}/s</div>`;
        } else {
            html += `<div>Restores: ${numberFormatter(stats.restoreAmount)} ${stats.restoreType} (instant)</div>`;
        }

        // Cost efficiency line
        if (stats.costPerPoint > 0) {
            const mark = stats.buyEstimated ? '~' : '';
            const title = stats.buyEstimated ? ' title="Estimated from the game value map, not a live listing"' : '';
            const perPoint = `${mark}${numberFormatter(stats.costPerPoint, 1)} per ${stats.restoreType}`;
            html += `<div${title}>${cannotBuy() ? `Value: ${perPoint}` : `Cost: ${perPoint} (buy)`}</div>`;
        } else if (stats.buyPrice === 0) {
            html += `<div style="color: gray; font-style: italic;">Cost: No market data</div>`;
        }

        // Daily maximum line - ALWAYS show (based on cooldown)
        if (stats.dailyMax > 0) {
            html += `<div>Daily Max: ${numberFormatter(stats.dailyMax)} ${stats.restoreType}</div>`;
        }

        // Recovery duration line - ONLY for over-time items
        if (stats.recoveryDuration > 0) {
            html += `<div>Recovery Time: ${stats.recoveryDuration}s</div>`;
        }

        // Cooldown line - ALWAYS show
        if (stats.cooldownDuration > 0) {
            html += `<div>Cooldown: ${stats.cooldownDuration}s (${numberFormatter(stats.usesPerDay)} uses/day)</div>`;
        }

        html += '</div>';
        html += '</div>';

        consumableDiv.innerHTML = html;

        tooltipText.appendChild(consumableDiv);
    }

    /**
     * Disable the feature
     */
    disable() {
        try {
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            this.isActive = false;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Tooltip Consumables] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const tooltipConsumables = new TooltipConsumables();

export default tooltipConsumables;
