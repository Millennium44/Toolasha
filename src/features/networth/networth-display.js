/**
 * Networth Display Components
 * Handles UI rendering for networth in two locations:
 * 1. Header (top right) - Gold: [amount]
 * 2. Inventory Panel - Detailed breakdown with collapsible sections
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { escapeHtml as escapeMarkup } from '../../utils/html-escape.js';
import { networthFormatter, formatKMB } from '../../utils/formatters.js';
import networthHistoryChart, { CHART_BUTTON_ID } from './networth-history-chart.js';
import goldSourcesPanel, { BUTTON_ID as GOLD_SOURCES_BUTTON_ID } from './gold-sources-panel.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { DUNGEON_CHEST_CHEST_KEYS } from '../../utils/dungeon-keys.js';
import { getKeyCostInfo } from '../../utils/key-cost.js';
import { withAbsurdAsksHeld } from '../../utils/market-values.js';
import { describeChestValue, GUESS_MARK } from '../../utils/chest-value-minimum.js';
import networthExclusionPopup from './networth-exclusion-popup.js';
import { removeExclusion } from './networth-exclusions.js';

/** Hover text on the token row: it is a view of the inventory, not added again */
const TOKENS_ROW_TITLE =
    'Tokens you hold, each at the best gold one token converts into at its shop, if converted and sold at ' +
    'the best rate. Already counted in Inventory value — shown here as a breakdown, not added again.';

/**
 * The token row's label.
 * @param {{value: number}} tokens - From `networthData.tokens`
 * @returns {string} Label text
 */
function tokensLabel(tokens) {
    return `Tokens (in inventory): ${networthFormatter(Math.round(tokens?.value || 0))}`;
}

/** Marks a figure that counts a crafting bill with an input nothing can price */
const PARTIAL_MARK = ' *';

/** Leads a figure holding a dungeon chest whose unpriced key was not taken off: it reads high */
const KEY_MARK = GUESS_MARK;
const KEY_TITLE = 'The chest key has no price, so it is not taken off: the real value is lower than this.';

/**
 * The net worth total as its labels show it, with both marks.
 * @param {Object} data - Net worth data from the calculator
 * @returns {string}
 */
function totalLabel(data) {
    const mark = data.keyUnpriced?.count > 0 ? KEY_MARK : '';
    const partial = data.partial?.count > 0 ? PARTIAL_MARK : '';
    return `${mark}${networthFormatter(Math.round(data.totalNetworth))}${partial}`;
}

/**
 * The line that explains the "~" on the total and on the chest rows.
 * @param {{count: number, names: string[]}} keyUnpriced - Summary from the calculator
 * @returns {string} HTML
 */
function keyUnpricedNote(keyUnpriced) {
    const shown = keyUnpriced.names.slice(0, 5).map(escapeHtml).join(', ');
    const more = keyUnpriced.names.length > 5 ? `, +${keyUnpriced.names.length - 5} more` : '';
    return `<div style="margin-top: 4px; font-size: 0.75rem; color: #999;">${KEY_MARK} A chest key with no price is not taken off ${shown}${more}, so the total reads high</div>`;
}

/**
 * The line that explains the asterisk: how many counted items rest on a partial crafting bill.
 * @param {{count: number, names: string[]}} partial - Partial summary from the calculator
 * @returns {string} HTML string
 */
function partialNetworthNote(partial) {
    const shown = partial.names.slice(0, 5).map(escapeHtml).join(', ');
    const more = partial.names.length > 5 ? `, +${partial.names.length - 5} more` : '';
    const noun = partial.count === 1 ? 'item is' : 'items are';
    return `<div style="margin-top: 4px; font-size: 0.75rem; color: #999;" title="${shown}${more}">* ${partial.count} ${noun} valued without a full price (an unpriced item, input, ability book, currency or shrine cost counts as nothing), so the total is a floor</div>`;
}

/**
 * Escape text for an HTML attribute or body.
 * @param {string} text - Raw text
 * @returns {string} Escaped text
 */
function escapeHtml(text) {
    return escapeMarkup(text ?? '');
}

/**
 * Header Display Component
 * Shows "Gold: [amount]" next to total level
 */
class NetworthHeaderDisplay {
    constructor() {
        this.container = null;
        this.unregisterHandlers = [];
        this.isInitialized = false;
        this.networthFeature = null; // Reference to parent feature for recalculation
    }

    /**
     * Set reference to parent networth feature
     * @param {Object} feature - NetworthFeature instance
     */
    setNetworthFeature(feature) {
        this.networthFeature = feature;
    }

    /**
     * Get the current items sprite URL from the DOM
     * @returns {string|null} Items sprite URL or null if not found
     */
    getItemsSpriteUrl() {
        const itemIcon = document.querySelector('use[href*="items_sprite"]');
        if (!itemIcon) {
            return null;
        }
        const href = itemIcon.getAttribute('href');
        return href ? href.split('#')[0] : null;
    }

    /**
     * Clone SVG symbol from DOM into defs
     * @param {string} symbolId - Symbol ID to clone
     * @param {SVGDefsElement} defsElement - Defs element to append to
     * @returns {boolean} True if symbol was found and cloned
     */
    cloneSymbolToDefs(symbolId, defsElement) {
        // Check if already cloned
        if (defsElement.querySelector(`symbol[id="${symbolId}"]`)) {
            return true;
        }

        // Find the symbol in the game's loaded sprites
        const symbol = document.querySelector(`symbol[id="${symbolId}"]`);
        if (!symbol) {
            console.warn('[NetworthHeaderDisplay] Symbol not found:', symbolId);
            return false;
        }

        // Clone and add to our defs
        const clonedSymbol = symbol.cloneNode(true);
        defsElement.appendChild(clonedSymbol);
        return true;
    }

    /**
     * Initialize header display
     */
    initialize() {
        // 1. Check if element already exists (handles late initialization)
        const existingElem = document.querySelector('[class*="Header_totalLevel"]');
        if (existingElem) {
            this.renderHeader(existingElem);
        }

        // 2. Watch for future additions (handles SPA navigation, page reloads)
        const unregister = domObserver.onClass('NetworthHeader', 'Header_totalLevel', (elem) => {
            this.renderHeader(elem);
        });
        this.unregisterHandlers.push(unregister);

        this.isInitialized = true;
    }

    /**
     * Render header display
     * @param {Element} totalLevelElem - Total level element
     */
    renderHeader(totalLevelElem) {
        // Check if already rendered
        if (this.container && document.body.contains(this.container)) {
            return;
        }

        // Remove any existing container
        if (this.container) {
            this.container.remove();
        }

        // Create container
        this.container = document.createElement('div');
        this.container.className = 'mwi-networth-header';
        this.container.style.cssText = `
            font-size: 0.875rem;
            font-weight: 500;
            color: ${config.COLOR_ACCENT};
            text-wrap: nowrap;
        `;

        // Insert after total level
        totalLevelElem.insertAdjacentElement('afterend', this.container);

        // Initial render with loading state
        this.renderGoldDisplay('Loading...');

        // Trigger recalculation immediately to update from "Loading..." to actual value
        if (this.networthFeature && typeof this.networthFeature.recalculate === 'function') {
            this.networthFeature.recalculate().catch((error) => {
                console.error('[NetworthHeaderDisplay] Immediate recalculation failed:', error);
            });
        }
    }

    /**
     * Render gold display with icon and value
     * @param {string} value - Formatted value text
     */
    renderGoldDisplay(value) {
        this.container.innerHTML = '';

        // Create wrapper for icon + text
        const wrapper = document.createElement('span');
        wrapper.style.cssText = `
            display: inline-flex;
            align-items: center;
            gap: 4px;
        `;

        // Get current items sprite URL from DOM
        const itemsSpriteUrl = this.getItemsSpriteUrl();

        // Create SVG icon using game's sprite
        if (itemsSpriteUrl) {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('width', '16');
            svg.setAttribute('height', '16');
            svg.style.cssText = `
                vertical-align: middle;
                fill: currentColor;
            `;

            // Create use element with external sprite reference
            const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
            use.setAttribute('href', `${itemsSpriteUrl}#coin`);
            svg.appendChild(use);

            wrapper.appendChild(svg);
        }

        // Create text span
        const textSpan = document.createElement('span');
        textSpan.textContent = `Gold: ${value}`;

        // Assemble
        wrapper.appendChild(textSpan);
        this.container.appendChild(wrapper);
    }

    /**
     * Update header with networth data
     * @param {Object} networthData - Networth data from calculator
     */
    update(networthData) {
        if (!this.container || !document.body.contains(this.container)) {
            return;
        }

        const valueFormatted = networthFormatter(Math.round(networthData.coins));

        this.renderGoldDisplay(valueFormatted);
    }

    /**
     * Refresh colors on existing header element
     */
    refresh() {
        if (this.container && document.body.contains(this.container)) {
            this.container.style.color = config.COLOR_ACCENT;
        }
    }

    /**
     * Disable and cleanup
     */
    disable() {
        if (this.container) {
            this.container.remove();
            this.container = null;
        }

        this.unregisterHandlers.forEach((unregister) => unregister());
        this.unregisterHandlers = [];
        this.isInitialized = false;
    }
}

/**
 * Inventory Panel Display Component
 * Shows detailed networth breakdown below inventory search bar
 */
class NetworthInventoryDisplay {
    constructor() {
        this.container = null;
        this.unregisterHandlers = [];
        this.currentData = null;
        this.isInitialized = false;
        this.networthFeature = null;
        // The newest figures, held back while the breakdown is collapsed (see update)
        this.deferredData = null;
        // The header buttons the last full render drew; a change to either needs a full render
        this.renderedButtonsKey = null;
    }

    /**
     * Set reference to parent networth feature for recalculation.
     * @param {Object} feature - NetworthFeature instance
     */
    setNetworthFeature(feature) {
        this.networthFeature = feature;
    }

    /**
     * Initialize inventory panel display
     */
    initialize() {
        // 1. Check if element already exists (handles late initialization)
        const existingElem = document.querySelector('[class*="Inventory_items"]');
        if (existingElem) {
            this.renderPanel(existingElem);
        }

        // 2. Watch for future additions (handles SPA navigation, inventory panel reloads)
        const unregister = domObserver.onClass('NetworthInv', 'Inventory_items', (elem) => {
            this.renderPanel(elem);
        });
        this.unregisterHandlers.push(unregister);

        this.isInitialized = true;
    }

    /**
     * Render inventory panel
     * @param {Element} inventoryElem - Inventory items element
     */
    renderPanel(inventoryElem) {
        // Check if already rendered
        if (this.container && document.body.contains(this.container)) {
            return;
        }

        // Remove any existing container
        if (this.container) {
            this.container.remove();
        }

        // Create container
        this.container = document.createElement('div');
        this.container.className = 'mwi-networth-panel';
        this.container.style.cssText = `
            text-align: left;
            color: ${config.COLOR_ACCENT};
            font-size: 0.875rem;
            margin-top: -10px;
            margin-bottom: 0;
        `;

        // Insert before inventory items
        inventoryElem.insertAdjacentElement('beforebegin', this.container);

        // Initial render with loading state or current data
        if (this.currentData) {
            this.update(this.currentData);
        } else {
            this.container.innerHTML = `
                <div style="font-weight: bold; cursor: pointer;">
                    Networth: Loading...
                </div>
            `;
        }
    }

    /**
     * Update panel with networth data
     * @param {Object} networthData - Networth data from calculator
     */
    update(networthData, { forceFull = false } = {}) {
        this.currentData = networthData;

        if (!this.container || !document.body.contains(this.container)) {
            return;
        }

        // A collapsed breakdown is not on screen: rebuilding its hundreds of rows and re-binding every toggle
        // every pass was the whole cost of this call. Only the always-visible header line is rewritten; the
        // newest figures wait in `deferredData` and the breakdown is built from them the moment it is opened.
        const buttonsKey = `${config.getSetting('networth_historyChart')}|${config.getSetting('networth_goldSources')}`;
        const details = this.container.querySelector('#mwi-networth-details');
        const headerToggle = this.container.querySelector('#mwi-networth-toggle');
        if (
            !forceFull &&
            details &&
            headerToggle &&
            details.style.display === 'none' &&
            this.renderedButtonsKey === buttonsKey
        ) {
            this.deferredData = networthData;
            headerToggle.textContent = `+ Net Worth: ${totalLabel(networthData)}`;
            return;
        }
        this.deferredData = null;
        this.renderedButtonsKey = buttonsKey;

        // Preserve expand/collapse states before updating
        const expandedStates = {};
        const sectionsToPreserve = [
            'mwi-networth-details',
            'mwi-current-assets-details',
            'mwi-equipment-breakdown',
            'mwi-inventory-breakdown',
            'mwi-listings-breakdown',
            'mwi-tokens-breakdown',
            'mwi-fixed-assets-details',
            'mwi-houses-breakdown',
            'mwi-abilities-details',
            'mwi-equipped-abilities-breakdown',
            'mwi-other-abilities-breakdown',
            'mwi-ability-books-breakdown',
            'mwi-guild-shrines-breakdown',
            'mwi-excluded-details',
        ];

        // Also preserve inventory category states
        const inventoryCategories = Object.keys(networthData.currentAssets.inventory.byCategory || {});
        inventoryCategories.forEach((categoryName) => {
            const categoryId = `mwi-inventory-${categoryName.toLowerCase().replace(/\s+/g, '-')}`;
            sectionsToPreserve.push(categoryId);
        });

        // Preserve chest item expand states
        const byCatForState = networthData.currentAssets.inventory.byCategory || {};
        for (const categoryData of Object.values(byCatForState)) {
            for (const item of categoryData.items) {
                if (item.isOpenable && item.itemHrid) {
                    const slug = item.itemHrid.split('/').pop();
                    sectionsToPreserve.push(`mwi-chest-${slug}-detail`);
                }
            }
        }

        sectionsToPreserve.forEach((id) => {
            const elem = this.container.querySelector(`#${id}`);
            if (elem) {
                expandedStates[id] = elem.style.display !== 'none';
            }
        });

        const partialCount = networthData.partial?.count ?? 0;
        const totalNetworth = totalLabel(networthData);
        const keyNote = networthData.keyUnpriced?.count > 0 ? keyUnpricedNote(networthData.keyUnpriced) : '';
        const partialNote = partialCount > 0 ? partialNetworthNote(networthData.partial) : '';
        const showChartBtn = config.getSetting('networth_historyChart');
        const showGoldSourcesBtn = config.getSetting('networth_goldSources');
        const ca = networthData.currentAssets;
        const fa = networthData.fixedAssets;
        const excl = networthData.excluded ?? { total: 0, items: [] };

        // Tokens held, already inside the inventory value: a view, not a second count
        const tokens = networthData.tokens ?? { value: 0, items: [] };
        const showTokens = (tokens.items?.length ?? 0) > 0;
        // Held tokens keep the section open even when none of them is counted
        const showCurrentAssets = ca.total > 0 || showTokens;
        const showEquipped = ca.equipped.value > 0;
        const showInventory = ca.inventory.value > 0;
        const showListings = ca.listings.value > 0;
        const showFixedAssets = fa.total > 0;
        const showHouses = fa.houses.totalCost > 0;
        const showAbilities = fa.abilities.totalCost > 0;
        // Shrine levels arrive on guild traffic and may never have been seen.
        // No row at all beats a row reading zero for something unknown.
        const guildShrines = fa.guildShrines ?? { totalCost: 0, tokens: 0, breakdown: [] };
        const showGuildShrines = (guildShrines.breakdown?.length ?? 0) > 0;
        const showExcluded = excl.total > 0;

        this.container.innerHTML = `
            <div style="display: flex; align-items: center; gap: 6px;">
                <div style="cursor: pointer; font-weight: bold; flex: 1;" id="mwi-networth-toggle">
                    + Net Worth: ${totalNetworth}
                </div>
                ${
                    showChartBtn
                        ? `<span id="${CHART_BUTTON_ID}" title="Net Worth History Chart (click again to close)" style="
                    cursor: pointer;
                    font-size: 14px;
                    opacity: 0.7;
                    padding: 2px 4px;
                    border-radius: 3px;
                    line-height: 1;
                ">&#x1F4C8;</span>`
                        : ''
                }
                ${
                    showGoldSourcesBtn
                        ? `<span id="${GOLD_SOURCES_BUTTON_ID}" title="Where the gold came from (click again to close)" style="
                    cursor: pointer;
                    font-size: 14px;
                    opacity: 0.7;
                    padding: 2px 4px;
                    border-radius: 3px;
                    line-height: 1;
                ">&#x1F4B0;</span>`
                        : ''
                }
                <span id="mwi-networth-exclusions-btn" title="Configure Net Worth Exclusions" style="
                    cursor: pointer;
                    font-size: 12px;
                    opacity: 0.6;
                    padding: 2px 4px;
                    border-radius: 3px;
                    line-height: 1;
                ">🔧</span>
            </div>
            <div id="mwi-networth-details" style="display: none; margin-left: 20px;">
                ${partialNote}
                ${keyNote}
                ${
                    showCurrentAssets
                        ? `
                <!-- Current Assets -->
                <div style="cursor: pointer; margin-top: 8px;" id="mwi-current-assets-toggle">
                    + Current Assets: ${networthFormatter(Math.round(ca.total))}
                </div>
                <div id="mwi-current-assets-details" style="display: none; margin-left: 20px;">
                    ${
                        showEquipped
                            ? `
                    <!-- Equipment Value -->
                    <div style="cursor: pointer; margin-top: 4px;" id="mwi-equipment-toggle">
                        + Equipment value: ${networthFormatter(Math.round(ca.equipped.value))}
                    </div>
                    <div id="mwi-equipment-breakdown" style="display: none; margin-left: 20px; font-size: 0.8rem; color: #bbb; white-space: pre-line;">${this.renderEquipmentBreakdown(ca.equipped.breakdown)}</div>
                    `
                            : ''
                    }

                    ${
                        showInventory
                            ? `
                    <!-- Inventory Value -->
                    <div style="cursor: pointer; margin-top: 4px;" id="mwi-inventory-toggle">
                        + Inventory value: ${networthFormatter(Math.round(ca.inventory.value))}
                    </div>
                    <div id="mwi-inventory-breakdown" style="display: none; margin-left: 20px;">
                        ${this.renderInventoryBreakdown(ca.inventory)}
                    </div>
                    `
                            : ''
                    }

                    ${
                        showListings
                            ? `
                    <!-- Market Listings -->
                    <div style="cursor: pointer; margin-top: 4px;" id="mwi-listings-toggle">
                        + Market listings: ${networthFormatter(Math.round(ca.listings.value))}
                    </div>
                    <div id="mwi-listings-breakdown" style="display: none; margin-left: 20px; font-size: 0.8rem; color: #bbb; white-space: pre-line;">${this.renderListingsBreakdown(ca.listings.breakdown)}</div>
                    `
                            : ''
                    }

                    ${
                        showTokens
                            ? `
                    <!-- Token worth (a view of the inventory value, not added again) -->
                    <div style="cursor: pointer; margin-top: 4px;" id="mwi-tokens-toggle" title="${TOKENS_ROW_TITLE}">
                        + ${tokensLabel(tokens)}
                    </div>
                    <div id="mwi-tokens-breakdown" style="display: none; margin-left: 20px; font-size: 0.8rem; color: #bbb;">${this.renderTokensBreakdown(tokens.items)}</div>
                    `
                            : ''
                    }
                </div>
                `
                        : ''
                }

                ${
                    showFixedAssets
                        ? `
                <!-- Fixed Assets -->
                <div style="cursor: pointer; margin-top: 8px;" id="mwi-fixed-assets-toggle">
                    + Fixed Assets: ${networthFormatter(Math.round(fa.total))}
                </div>
                <div id="mwi-fixed-assets-details" style="display: none; margin-left: 20px;">
                    ${
                        showHouses
                            ? `
                    <!-- Houses -->
                    <div style="cursor: pointer; margin-top: 4px;" id="mwi-houses-toggle">
                        + Houses: ${networthFormatter(Math.round(fa.houses.totalCost))}
                    </div>
                    <div id="mwi-houses-breakdown" style="display: none; margin-left: 20px; font-size: 0.8rem; color: #bbb; white-space: pre-line;">${this.renderHousesBreakdown(fa.houses.breakdown)}</div>
                    `
                            : ''
                    }

                    ${
                        showAbilities
                            ? `
                    <!-- Abilities -->
                    <div style="cursor: pointer; margin-top: 4px;" id="mwi-abilities-toggle">
                        + Abilities: ${networthFormatter(Math.round(fa.abilities.totalCost))}
                    </div>
                    <div id="mwi-abilities-details" style="display: none; margin-left: 20px;">
                        <!-- Equipped Abilities -->
                        <div style="cursor: pointer; margin-top: 4px;" id="mwi-equipped-abilities-toggle">
                            + Equipped (${fa.abilities.equippedBreakdown.length}): ${networthFormatter(Math.round(fa.abilities.equippedCost))}
                        </div>
                        <div id="mwi-equipped-abilities-breakdown" style="display: none; margin-left: 20px; font-size: 0.8rem; color: #bbb; white-space: pre-line;">${this.renderAbilitiesBreakdown(fa.abilities.equippedBreakdown)}</div>

                        ${
                            fa.abilities.otherBreakdown.length > 0
                                ? `
                            <div style="cursor: pointer; margin-top: 4px;" id="mwi-other-abilities-toggle">
                                + Other (${fa.abilities.otherBreakdown.length}): ${networthFormatter(Math.round(fa.abilities.totalCost - fa.abilities.equippedCost))}
                            </div>
                            <div id="mwi-other-abilities-breakdown" style="display: none; margin-left: 20px; font-size: 0.8rem; color: #bbb; white-space: pre-line;">${this.renderAbilitiesBreakdown(fa.abilities.otherBreakdown)}</div>
                        `
                                : ''
                        }
                    </div>
                    `
                            : ''
                    }

                    ${
                        fa.abilityBooks.breakdown.length > 0
                            ? `
                        <div style="cursor: pointer; margin-top: 4px;" id="mwi-ability-books-toggle">
                            + Ability Books (${fa.abilityBooks.breakdown.length}): ${networthFormatter(Math.round(fa.abilityBooks.totalCost))}
                        </div>
                        <div id="mwi-ability-books-breakdown" style="display: none; margin-left: 20px; font-size: 0.8rem; color: #bbb; white-space: pre-line;">${this.renderAbilityBooksBreakdown(fa.abilityBooks.breakdown)}</div>
                    `
                            : ''
                    }

                    ${
                        showGuildShrines
                            ? `
                        <!-- Guild Shrines -->
                        <div style="cursor: pointer; margin-top: 4px;" id="mwi-guild-shrines-toggle" title="Guild credits spent on every shrine level bought. ${formatKMB(guildShrines.tokens || 0)} guild tokens were also spent; they are valued like the guild tokens you hold (the best guild shop exchange).${guildShrines.tokensUnpriced ? ' No exchange rate has been read yet, so the spent tokens count as 0 and the total is a floor.' : ''}${guildShrines.unpriced?.length ? ` No item converts into ${guildShrines.unpriced.join(', ')} yet, so those credits count as 0 and the total is a floor.` : ''}">
                            + Guild Shrines: ${guildShrines.unpriced?.length || guildShrines.tokensUnpriced ? 'at least ' : ''}${networthFormatter(Math.round(guildShrines.totalCost))}
                        </div>
                        <div id="mwi-guild-shrines-breakdown" style="display: none; margin-left: 20px; font-size: 0.8rem; color: #bbb; white-space: pre-line;">${this.renderGuildShrinesBreakdown(guildShrines.breakdown)}</div>
                    `
                            : ''
                    }
                </div>
                `
                        : ''
                }

                ${
                    showExcluded
                        ? `
                <!-- Excluded -->
                <div style="cursor: pointer; margin-top: 8px; opacity: 0.6;" id="mwi-excluded-toggle">
                    + Excluded: ${networthFormatter(Math.round(excl.total))}
                </div>
                <div id="mwi-excluded-details" style="display: none; margin-left: 20px; font-size: 0.8rem;">
                    ${excl.items
                        .map(
                            (item) => `
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 3px; color: rgba(255,255,255,0.45);">
                            <span style="text-decoration: line-through;">${item.name}: ${networthFormatter(Math.round(item.amount))}</span>
                            <span class="mwi-excluded-remove" data-type="${item.type}" data-value="${item.value.replace(/"/g, '&quot;')}" style="cursor: pointer; color: rgba(255,100,100,0.7); margin-left: 8px; font-size: 0.75rem;" title="Remove exclusion">✕</span>
                        </div>
                    `
                        )
                        .join('')}
                </div>
                `
                        : ''
                }
            </div>
        `;

        // Restore expand/collapse states after updating
        sectionsToPreserve.forEach((id) => {
            const elem = this.container.querySelector(`#${id}`);
            if (elem && expandedStates[id]) {
                elem.style.display = 'block';

                // Derive the toggle button ID from the detail ID.
                // Fixed sections use suffixes like -details, -breakdown, -detail → strip and append -toggle.
                // Dynamic sections (e.g. inventory categories: mwi-inventory-loot) use id + '-toggle'.
                let toggleId = id
                    .replace('-details', '-toggle')
                    .replace('-breakdown', '-toggle')
                    .replace('-detail', '-toggle');
                if (toggleId === id) {
                    toggleId = id + '-toggle';
                }

                const toggleBtn = this.container.querySelector(`#${toggleId}`);
                if (toggleBtn) {
                    const currentText = toggleBtn.textContent;
                    toggleBtn.textContent = currentText.replace('+ ', '- ');
                }
            }
        });

        // Set up event listeners for all toggles
        this.setupToggleListeners(networthData);
    }

    /**
     * Render houses breakdown HTML
     * @param {Array} breakdown - Array of {name, level, cost}
     * @returns {string} HTML string
     */
    renderHousesBreakdown(breakdown) {
        if (breakdown.length === 0) {
            return '<div>No houses built</div>';
        }

        return breakdown
            .map((house) => {
                return `${house.name} ${house.level}: ${networthFormatter(Math.round(house.cost))}`;
            })
            .join('\n');
    }

    /**
     * Render abilities breakdown HTML
     * @param {Array} breakdown - Array of {name, cost, unpriced}
     * @returns {string} HTML string
     */
    renderAbilitiesBreakdown(breakdown) {
        if (breakdown.length === 0) {
            return '<div>No abilities</div>';
        }

        return breakdown
            .map((ability) => {
                // Nobody is selling the book, so the total below does not
                // include it — which is worth saying rather than drawing a 0
                if (ability.unpriced) return `${ability.name}: no price`;
                return `${ability.name}: ${networthFormatter(Math.round(ability.cost))}`;
            })
            .join('\n');
    }

    /**
     * Render ability books breakdown HTML
     * @param {Array} breakdown - Array of {name, value, count}
     * @returns {string} HTML string
     */
    renderAbilityBooksBreakdown(breakdown) {
        if (breakdown.length === 0) {
            return '<div>No ability books</div>';
        }

        return breakdown
            .map((book) => {
                return `${book.name} (${formatKMB(book.count)}): ${networthFormatter(Math.round(book.value))}`;
            })
            .join('\n');
    }

    /**
     * Render guild shrines breakdown HTML.
     *
     * Each line carries its token cost beside the gold one, because the gold
     * figure alone understates what a shrine level took to buy. The spent
     * tokens are shown as a count and never folded into the gold figure.
     *
     * @param {Array} breakdown - Array of {name, cost, tokens}
     * @returns {string} HTML string
     */
    renderGuildShrinesBreakdown(breakdown) {
        if (!breakdown || breakdown.length === 0) {
            return '<div>No shrine levels bought</div>';
        }

        return breakdown
            .map((shrine) => {
                // Tokens valued at the guild shop exchange are inside the figure; unvalued ones are only the count beside it
                const tokens =
                    shrine.tokens > 0
                        ? shrine.tokenGold > 0
                            ? ` (incl. ${formatKMB(shrine.tokens)} tokens)`
                            : ` (+${formatKMB(shrine.tokens)} tokens, not valued)`
                        : '';
                // A credit no item converts into is left out of the cost, so the figure is a floor
                const floor = shrine.unpriced?.length ? ` (at least; ${shrine.unpriced.join(', ')} unpriced)` : '';
                return `${shrine.name}: ${networthFormatter(Math.round(shrine.cost))}${floor}${tokens}`;
            })
            .join('\n');
    }

    /**
     * Render the token breakdown: one line per token held, as
     * amount × best gold per token = total, naming what the token is best
     * converted into. A token left out of net worth is greyed and marked.
     *
     * @param {Array} items - From `networthData.tokens.items`
     * @returns {string} HTML string
     */
    renderTokensBreakdown(items) {
        if (!items || items.length === 0) {
            return '<div>No tokens</div>';
        }

        return items
            .map((token) => {
                const via = token.bestItemName ? ` (${escapeHtml(token.bestItemName)})` : '';
                const figure = token.unpriced
                    ? `${token.name} x${formatKMB(token.count)}: no price${token.note ? ` (${escapeHtml(token.note)})` : ''}`
                    : `${token.name} x${formatKMB(token.count)} × ${formatKMB(token.rate)}${via} = ${networthFormatter(Math.round(token.value))}`;
                const title = token.unpriced
                    ? token.note
                        ? `Not counted: ${token.note}.`
                        : 'Nothing can price this token yet.'
                    : (token.kind === 'credit'
                          ? 'If sold at the cheapest gold per credit: ' +
                            `${formatKMB(token.count)} × ${formatKMB(token.rate)} gold/credit = ${formatKMB(token.value)}`
                          : `If converted ${token.bestItemName ? `into ${token.bestItemName} ` : ''}and sold at the best rate: ` +
                            `${formatKMB(token.count)} × ${formatKMB(token.rate)} gold/${token.unit === 'scroll' ? 'scroll' : 'token'} = ${formatKMB(token.value)}`) +
                      (token.note ? ` (${token.note})` : '') +
                      '.';
                const notCounted = token.counted ? '' : ' (not counted)';
                const why = token.counted
                    ? ''
                    : token.excludedBy === 'exclusion'
                      ? ' Not counted: excluded from net worth.'
                      : ' Not counted: turned off in the net worth settings.';
                const style = token.counted ? '' : ' style="opacity: 0.5;"';
                return `<div class="mwi-token-row"${style} title="${escapeHtml(title + why)}">${figure}${notCounted}</div>`;
            })
            .join('');
    }

    /**
     * Render equipment breakdown HTML
     * @param {Array} breakdown - Array of {name, value}
     * @returns {string} HTML string
     */
    renderEquipmentBreakdown(breakdown) {
        if (breakdown.length === 0) {
            return '<div>No equipment</div>';
        }

        return breakdown
            .map((item) => {
                return `${item.name}: ${networthFormatter(Math.round(item.value))}${item.partial ? PARTIAL_MARK : ''}`;
            })
            .join('\n');
    }

    /**
     * Render market listings breakdown HTML
     * @param {Array} breakdown - Array of listing objects
     * @returns {string} HTML string
     */
    renderListingsBreakdown(breakdown) {
        if (!breakdown || breakdown.length === 0) {
            return '<div>No market listings</div>';
        }

        return breakdown
            .map((listing) => {
                const typeLabel = listing.isSell ? 'Sell' : 'Buy';
                const figure = `${networthFormatter(Math.round(listing.value))}${listing.partial ? PARTIAL_MARK : ''}`;
                const marked = listing.keyUnpriced ? `<span title="${KEY_TITLE}">${KEY_MARK}${figure}</span>` : figure;
                return `${listing.name} (${typeLabel}): ${marked}`;
            })
            .join('\n');
    }

    /**
     * Render inventory breakdown HTML (grouped by category, with Coin as a top-level line item)
     * @param {Object} inventory - inventory object with byCategory and breakdown
     * @returns {string} HTML string
     */
    renderInventoryBreakdown(inventory) {
        const byCategory = inventory.byCategory ?? {};
        const coinItem = inventory.breakdown?.find((item) => item.itemHrid === '/items/coin') ?? null;

        if (Object.keys(byCategory).length === 0 && !coinItem) {
            return '<div>No inventory</div>';
        }

        // Sort categories by total value descending
        const sortedCategories = Object.entries(byCategory).sort((a, b) => b[1].totalValue - a[1].totalValue);

        const renderCategory = ([categoryName, categoryData]) => {
            const categoryId = `mwi-inventory-${categoryName.toLowerCase().replace(/\s+/g, '-')}`;
            const categoryToggleId = `${categoryId}-toggle`;

            const itemsHTML = categoryData.items
                .map((item) => {
                    if (item.isOpenable && item.itemHrid) {
                        return this.renderOpenableItemRow(item);
                    }
                    // Nothing can price it yet, so the total below does not
                    // include it — the same distinction the ability rows draw
                    if (item.unpriced) {
                        return `<div>${item.name} x${formatKMB(item.count)}: no price</div>`;
                    }
                    return `<div>${item.name} x${formatKMB(item.count)}: ${networthFormatter(Math.round(item.value))}${item.partial ? PARTIAL_MARK : ''}</div>`;
                })
                .join('');

            return `
                <div style="cursor: pointer; margin-top: 4px; font-size: 0.85rem;" id="${categoryToggleId}">
                    + ${categoryName}: ${networthFormatter(Math.round(categoryData.totalValue))}
                </div>
                <div id="${categoryId}" style="display: none; margin-left: 20px; font-size: 0.75rem; color: #999;">
                    ${itemsHTML}
                </div>
            `;
        };

        const coinHTML = coinItem
            ? `<div style="margin-top: 4px; font-size: 0.85rem;">Coin: ${networthFormatter(Math.round(coinItem.value))}</div>`
            : '';

        // Insert coin at the right position based on value (sorted descending with categories)
        let html = '';
        let coinInserted = !coinItem;
        for (const entry of sortedCategories) {
            if (!coinInserted && coinItem.value >= entry[1].totalValue) {
                html += coinHTML;
                coinInserted = true;
            }
            html += renderCategory(entry);
        }
        if (!coinInserted) {
            html += coinHTML;
        }

        return html;
    }

    /**
     * Set up toggle event listeners
     * @param {Object} networthData - Networth data
     */
    setupToggleListeners(networthData) {
        const ca = networthData.currentAssets;
        const fa = networthData.fixedAssets;
        const excl = networthData.excluded ?? { total: 0, items: [] };

        // Main networth toggle. While a collapsed panel holds newer figures back, opening it builds them first
        // and then replays the click on the fresh toggle, so the label and rows are the newest ones
        this.setupToggle(
            'mwi-networth-toggle',
            'mwi-networth-details',
            `Net Worth: ${totalLabel(networthData)}`,
            () => {
                if (!this.deferredData) return false;
                this.update(this.deferredData, { forceFull: true });
                this.container?.querySelector('#mwi-networth-toggle')?.click();
                return true;
            }
        );

        // Chart button
        const chartBtn = this.container.querySelector(`#${CHART_BUTTON_ID}`);
        if (chartBtn) {
            chartBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                networthHistoryChart.toggleModal();
            });
            chartBtn.addEventListener('mouseenter', () => {
                chartBtn.style.opacity = '1';
            });
            chartBtn.addEventListener('mouseleave', () => {
                chartBtn.style.opacity = '0.7';
            });
        }

        // Gold source attribution button
        const goldSourcesBtn = this.container.querySelector(`#${GOLD_SOURCES_BUTTON_ID}`);
        if (goldSourcesBtn) {
            goldSourcesBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                goldSourcesPanel.toggleModal();
            });
            goldSourcesBtn.addEventListener('mouseenter', () => {
                goldSourcesBtn.style.opacity = '1';
            });
            goldSourcesBtn.addEventListener('mouseleave', () => {
                goldSourcesBtn.style.opacity = '0.7';
            });
        }

        // Exclusions button
        const exclusionsBtn = this.container.querySelector('#mwi-networth-exclusions-btn');
        if (exclusionsBtn) {
            exclusionsBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                // The newest figures, not the ones this render was built from: a collapsed panel keeps its old rows
                networthExclusionPopup.open(this.currentData ?? networthData, () => {
                    if (this.networthFeature) this.networthFeature.recalculate();
                });
            });
            exclusionsBtn.addEventListener('mouseenter', () => {
                exclusionsBtn.style.opacity = '1';
            });
            exclusionsBtn.addEventListener('mouseleave', () => {
                exclusionsBtn.style.opacity = '0.6';
            });
        }

        // Current assets toggle — drawn for held tokens too, even when none is counted
        if (ca.total > 0 || (networthData.tokens?.items?.length ?? 0) > 0) {
            this.setupToggle(
                'mwi-current-assets-toggle',
                'mwi-current-assets-details',
                `Current Assets: ${networthFormatter(Math.round(ca.total))}`
            );
        }

        // Equipment toggle
        if (ca.equipped.value > 0) {
            this.setupToggle(
                'mwi-equipment-toggle',
                'mwi-equipment-breakdown',
                `Equipment value: ${networthFormatter(Math.round(ca.equipped.value))}`
            );
        }

        // Inventory toggle
        if (ca.inventory.value > 0) {
            this.setupToggle(
                'mwi-inventory-toggle',
                'mwi-inventory-breakdown',
                `Inventory value: ${networthFormatter(Math.round(ca.inventory.value))}`
            );

            // Inventory category toggles
            Object.entries(ca.inventory.byCategory || {}).forEach(([categoryName, categoryData]) => {
                const categoryId = `mwi-inventory-${categoryName.toLowerCase().replace(/\s+/g, '-')}`;
                const categoryToggleId = `${categoryId}-toggle`;
                this.setupToggle(
                    categoryToggleId,
                    categoryId,
                    `${categoryName}: ${networthFormatter(Math.round(categoryData.totalValue))}`
                );
            });

            // Per-chest item toggles (openable items)
            for (const categoryData of Object.values(ca.inventory.byCategory || {})) {
                for (const item of categoryData.items) {
                    if (item.isOpenable && item.itemHrid) {
                        const slug = item.itemHrid.split('/').pop();
                        this.setupToggle(
                            `mwi-chest-${slug}-toggle`,
                            `mwi-chest-${slug}-detail`,
                            this.chestRowLabel(item)
                        );
                    }
                }
            }
        }

        // Market Listings toggle
        if (ca.listings.value > 0) {
            this.setupToggle(
                'mwi-listings-toggle',
                'mwi-listings-breakdown',
                `Market listings: ${networthFormatter(Math.round(ca.listings.value))}`
            );
        }

        // Tokens toggle
        if ((networthData.tokens?.items?.length ?? 0) > 0) {
            this.setupToggle('mwi-tokens-toggle', 'mwi-tokens-breakdown', tokensLabel(networthData.tokens));
        }

        // Fixed assets toggle
        if (fa.total > 0) {
            this.setupToggle(
                'mwi-fixed-assets-toggle',
                'mwi-fixed-assets-details',
                `Fixed Assets: ${networthFormatter(Math.round(fa.total))}`
            );
        }

        // Houses toggle
        if (fa.houses.totalCost > 0) {
            this.setupToggle(
                'mwi-houses-toggle',
                'mwi-houses-breakdown',
                `Houses: ${networthFormatter(Math.round(fa.houses.totalCost))}`
            );
        }

        // Abilities toggle
        if (fa.abilities.totalCost > 0) {
            this.setupToggle(
                'mwi-abilities-toggle',
                'mwi-abilities-details',
                `Abilities: ${networthFormatter(Math.round(fa.abilities.totalCost))}`
            );

            // Equipped abilities toggle
            this.setupToggle(
                'mwi-equipped-abilities-toggle',
                'mwi-equipped-abilities-breakdown',
                `Equipped (${fa.abilities.equippedBreakdown.length}): ${networthFormatter(Math.round(fa.abilities.equippedCost))}`
            );

            // Other abilities toggle (if exists)
            if (fa.abilities.otherBreakdown.length > 0) {
                this.setupToggle(
                    'mwi-other-abilities-toggle',
                    'mwi-other-abilities-breakdown',
                    `Other (${fa.abilities.otherBreakdown.length}): ${networthFormatter(Math.round(fa.abilities.totalCost - fa.abilities.equippedCost))}`
                );
            }
        }

        // Ability books toggle (if exists)
        if (fa.abilityBooks.breakdown.length > 0) {
            this.setupToggle(
                'mwi-ability-books-toggle',
                'mwi-ability-books-breakdown',
                `Ability Books (${fa.abilityBooks.breakdown.length}): ${networthFormatter(Math.round(fa.abilityBooks.totalCost))}`
            );
        }

        // Guild shrines toggle (only when levels are actually known)
        if ((fa.guildShrines?.breakdown?.length ?? 0) > 0) {
            this.setupToggle(
                'mwi-guild-shrines-toggle',
                'mwi-guild-shrines-breakdown',
                `Guild Shrines: ${fa.guildShrines.unpriced?.length || fa.guildShrines.tokensUnpriced ? 'at least ' : ''}${networthFormatter(Math.round(fa.guildShrines.totalCost))}`
            );
        }

        // Excluded toggle
        if (excl.total > 0) {
            this.setupToggle(
                'mwi-excluded-toggle',
                'mwi-excluded-details',
                `Excluded: ${networthFormatter(Math.round(excl.total))}`
            );

            // ✕ remove buttons on excluded rows
            this.container.querySelectorAll('.mwi-excluded-remove').forEach((btn) => {
                btn.addEventListener('mouseenter', () => {
                    btn.style.color = 'rgba(255,100,100,1)';
                });
                btn.addEventListener('mouseleave', () => {
                    btn.style.color = 'rgba(255,100,100,0.7)';
                });
                btn.addEventListener('click', async () => {
                    const type = btn.dataset.type;
                    const value = btn.dataset.value;
                    await removeExclusion(type, value);
                    if (this.networthFeature) this.networthFeature.recalculate();
                });
            });
        }
    }

    /**
     * Render an expandable row for an openable item (chest, cache, crate)
     * @param {Object} item - Item data including itemHrid and isOpenable
     * @returns {string} HTML string
     */
    renderOpenableItemRow(item) {
        const slug = item.itemHrid.split('/').pop();
        const toggleId = `mwi-chest-${slug}-toggle`;
        const detailId = `mwi-chest-${slug}-detail`;

        // Read as the total above this row is: net worth's prices, absurd asks held
        const evData = expectedValueCalculator.isInitialized
            ? withAbsurdAsksHeld(() => expectedValueCalculator.calculateExpectedValue(item.itemHrid))
            : null;

        // The same figure the row is valued at: real-priced contents only, marked as a minimum
        const chest = withAbsurdAsksHeld(() =>
            describeChestValue(evData, () => expectedValueCalculator.calculateFirmContainerValue(item.itemHrid))
        );
        // A labyrinth scroll opens but holds no drops, and is counted at its own price: nothing to break down
        if (evData && !chest && !evData.drops.length) {
            return `<div>${item.name} x${formatKMB(item.count)}: ${networthFormatter(Math.round(item.value))}</div>`;
        }

        let detailsHTML = '';
        if (evData) {
            const chestKeyHrid = DUNGEON_CHEST_CHEST_KEYS[item.itemHrid];
            let keyPrice = 0;
            let keyName = null;
            let keyEstimated = false;
            let keyMissing = false;
            if (chestKeyHrid) {
                const keyInfo = withAbsurdAsksHeld(() => getKeyCostInfo(chestKeyHrid));
                keyMissing = keyInfo.unitCost === null;
                keyPrice = keyInfo.unitCost ?? 0;
                keyEstimated = keyInfo.estimated;
                keyName = dataManager.getItemDetails(chestKeyHrid)?.name;
            }
            detailsHTML = this.buildChestDropsHTML(evData, keyPrice, keyName, keyEstimated, chest, keyMissing);
        }

        return `
            <div id="${toggleId}" style="cursor: pointer; padding: 1px 0;"${item.keyUnpriced ? ` title="${KEY_TITLE}"` : ''}>
                + ${this.chestRowLabel(item)}
            </div>
            <div id="${detailId}" style="display: none; margin-left: 16px; color: #bbb; margin-bottom: 2px;">
                ${detailsHTML}
            </div>`;
    }

    /**
     * A chest row's text, kept in one place because opening the row rewrites it.
     * @param {Object} item - Inventory breakdown row
     * @returns {string}
     */
    chestRowLabel(item) {
        const mark = item.keyUnpriced ? KEY_MARK : '';
        return `${item.name} x${formatKMB(item.count)}: ${mark}${networthFormatter(Math.round(item.value))}`;
    }

    /**
     * Build the drop breakdown HTML for an expanded chest row
     * @param {Object} evData - Expected value data from expectedValueCalculator
     * @param {number} keyPrice - Chest key market price (0 for non-dungeon chests)
     * @param {string|null} keyName - Chest key item name
     * @param {boolean} [keyEstimated] - The key is costed from materials priced from the game's value map
     * @param {{value: number, minimum: boolean}|null} [chest] - What net worth counts the chest at before its key
     *   (`describeChestValue`); the plain expected value when absent
     * @param {boolean} [keyMissing] - A dungeon chest whose key nothing prices
     * @returns {string} HTML string
     */
    buildChestDropsHTML(evData, keyPrice, keyName, keyEstimated = false, chest = null, keyMissing = false) {
        const { value, minimum } = chest ?? { value: evData.expectedValue, minimum: false };
        const floor = minimum ? '\u2265 ' : '';
        const left = minimum && evData.estimatedCount > 0 ? ' (drops marked ~ not counted)' : '';
        let html = `<div>EV: ${floor}${networthFormatter(Math.round(value))}/chest${left}</div>`;
        if (keyMissing) {
            const label = keyName ? `Key (${keyName})` : 'Key Cost';
            html += `<div>\u2212 ${label}: no price, not taken off</div>`;
            html += `<div>Net: ${KEY_MARK}${networthFormatter(Math.round(value))}/chest</div>`;
        }
        if (keyPrice > 0) {
            const label = keyName ? `Key (${keyName})` : 'Key Cost';
            const guess = keyEstimated ? '~' : '';
            html += `<div>\u2212 ${label}: ${guess}${networthFormatter(Math.round(keyPrice))}</div>`;
            // Net worth never counts a held chest below zero, so neither does its breakdown
            const net = Math.max(0, value - keyPrice);
            html += `<div>Net: ${floor}${guess}${networthFormatter(Math.round(net))}/chest</div>`;
        }
        const pricedDrops = evData.drops.filter((d) => d.hasPriceData);
        if (pricedDrops.length > 0) {
            html += '<div style="margin-top: 3px;">';
            for (const drop of pricedDrops) {
                const pct = (drop.dropRate * 100).toFixed(1);
                const estimate = minimum && (drop.estimated || drop.estimatedCount > 0) ? '~' : '';
                html += `<div>\u2022 ${drop.itemName} (${pct}%): ${estimate}${networthFormatter(Math.round(drop.expectedValue))}</div>`;
            }
            html += '</div>';
        }
        return html;
    }

    /**
     * Set up a single toggle button
     * @param {string} toggleId - Toggle button element ID
     * @param {string} detailsId - Details element ID
     * @param {string} label - Label text (without +/- prefix)
     */
    setupToggle(toggleId, detailsId, label, beforeToggle = null) {
        const toggleBtn = this.container.querySelector(`#${toggleId}`);
        const details = this.container.querySelector(`#${detailsId}`);

        if (!toggleBtn || !details) return;

        toggleBtn.addEventListener('click', () => {
            // Returns true when it rebuilt the panel and replayed this click on the new toggle
            if (beforeToggle && beforeToggle()) return;
            const isCollapsed = details.style.display === 'none';
            details.style.display = isCollapsed ? 'block' : 'none';
            toggleBtn.textContent = (isCollapsed ? '- ' : '+ ') + label;
        });
    }

    /**
     * Refresh colors on existing panel
     */
    refresh() {
        if (!this.container || !document.body.contains(this.container)) {
            return;
        }

        // Update main container color
        this.container.style.color = config.COLOR_ACCENT;
    }

    /**
     * Disable and cleanup
     */
    disable() {
        if (this.container) {
            this.container.remove();
            this.container = null;
        }

        this.unregisterHandlers.forEach((unregister) => unregister());
        this.unregisterHandlers = [];
        this.currentData = null;
        this.deferredData = null;
        this.renderedButtonsKey = null;
        this.isInitialized = false;
    }
}

// Export both display components
export const networthHeaderDisplay = new NetworthHeaderDisplay();
export const networthInventoryDisplay = new NetworthInventoryDisplay();
