/**
 * Currency Token Shop Tooltips
 * Adds shop item lists and valuations to currency token tooltips with market pricing.
 * Supports dungeon tokens, task tokens, labyrinth tokens, seals, and cowbells.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import tooltipObserver from '../../core/tooltip-observer.js';
import dom from '../../utils/dom.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { tokenPriceOf, tokenPricingSide } from '../../utils/token-valuation.js';
import { isPatientTickOn } from '../../utils/patient-tick.js';
import { parseItemCount } from '../../utils/number-parser.js';
import { heldTokensWorth } from '../../utils/token-worth.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { dungeonShopOffers, ownedTokenCount } from './dungeon-shop-offers.js';
import { GUESS_MARK, MINIMUM_MARK } from '../../utils/chest-value-minimum.js';
import { craftEnhanceBoard } from '../../utils/bundle-bridge.js';

/** The craft suggestions under a dungeon token's shop table */
export const TOKEN_CRAFTS_SETTING = 'dungeonTokenTooltips_crafts';
/** How often a block showing "Ranking crafts…" checks for the finished rows, and for how long */
const CRAFTS_RETRY_MS = 1000;
const CRAFTS_RETRY_LIMIT = 90;
const OWNED_MODE_WORDS = {
    market: 'held drops at sale value',
    buy: 'every input bought',
    sunk: 'held drops at 0',
};

/**
 * The craft suggestions block for a dungeon token, from the Craft & Enhance window's rows.
 * @param {Object|null} suggestions - From the window's `suggestionsFor`
 * @returns {string} HTML; empty when there is nothing to say (the window is off, or the token is unknown)
 */
export function craftSuggestionsHtml(suggestions) {
    const status = suggestions?.status;
    if (!status || status === 'off' || status === 'unknown') return '';
    const escape = (text) =>
        String(text).replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
    const note = (text) => `<div style="font-size: 11px; color: #888; margin-top: 2px;">${text}</div>`;
    const where = 'Full list: Craft &amp; Enhance (Ctrl+K, or the Crafting page), Dungeon filter';
    const html = `<div style="margin-top: 8px;"><strong>Crafts from ${escape(suggestions.dungeon)} inputs:</strong></div>`;
    if (status === 'error') return html + note('The Craft &amp; Enhance ranking failed; open the window to retry.');
    if (status === 'computing') return html + note('Ranking crafts… this fills in when it is done.');

    const list = (label, rows) => {
        if (!rows?.length) return '';
        let part = `<div style="margin-top: 2px;">${label}</div>`;
        for (const row of rows) {
            const level = row.levelMet === false ? ' <span style="color:#888;">(level too low)</span>' : '';
            part +=
                `<div style="margin-left: 8px; font-size: 12px;">${escape(row.itemName)}: ` +
                `<span style="color: ${config.COLOR_TOOLTIP_PROFIT};">+${formatKMB(row.profitPerUnit)}/item</span>${level}</div>`;
        }
        return part;
    };
    const body =
        list('Craft and sell:', suggestions.craft) +
        list(`Craft, enhance to +${suggestions.targetLevel} and sell:`, suggestions.enhance);
    const basis = `Profit per item after tax, ${OWNED_MODE_WORDS[suggestions.ownedMode] || 'held drops at sale value'}, your bench.`;
    if (!body) {
        const recipes = suggestions.recipes || 0;
        const unpriced = Math.min(suggestions.unpriced || 0, recipes);
        const priced = recipes - unpriced;
        // A recipe with a missing price has an unknown profit, not none
        let verdict;
        if (priced === 0) verdict = `Its ${recipes} recipes are missing a price, so their profit is unknown.`;
        else if (unpriced === 0) verdict = `None of its ${recipes} recipes is profitable right now.`;
        else
            verdict =
                `None of its ${priced} priced recipes is profitable right now; ` +
                `${unpriced} more ${unpriced === 1 ? 'is' : 'are'} missing a price.`;
        return html + note(`${verdict} ${basis}`) + note(where);
    }
    return html + body + note(basis) + note(where);
}

/**
 * Token types and their shop data sources
 */
const DUNGEON_TOKENS = new Set([
    '/items/chimerical_token',
    '/items/sinister_token',
    '/items/enchanted_token',
    '/items/pirate_token',
    '/items/constellation_token',
]);

const TASK_TOKEN = '/items/task_token';
const LABYRINTH_TOKEN = '/items/labyrinth_token';
const COWBELL = '/items/cowbell';
const BAG_OF_COWBELLS = '/items/bag_of_10_cowbells';

/**
 * All seal HRIDs (cost 30 labyrinth tokens each)
 */
const SEAL_HRIDS = new Set([
    '/items/seal_of_action_speed',
    '/items/seal_of_attack_speed',
    '/items/seal_of_cast_speed',
    '/items/seal_of_combat_drop',
    '/items/seal_of_critical_rate',
    '/items/seal_of_damage',
    '/items/seal_of_efficiency',
    '/items/seal_of_gathering',
    '/items/seal_of_gourmet',
    '/items/seal_of_processing',
    '/items/seal_of_rare_find',
    '/items/seal_of_wisdom',
]);

const SEAL_TOKEN_COST = 30;

/**
 * The side of the book every shop row here reads: the one the inventory badge uses for a token
 * (the profit pricing mode, pinned to the bid when expectedValue_respectPricingMode is off), so a
 * tooltip cannot disagree with the badge. An item the chosen side has no price for is left
 * unpriced rather than read off the other side.
 * @returns {'ask'|'bid'}
 */
function getPricingSide() {
    return tokenPricingSide('profitCalc_pricingMode', 'expectedValue_respectPricingMode');
}

/**
 * The pricer behind the inventory badge's token value: that side of the book, custom prices, and one tick
 * lower on a live ask when Sell: Patient −1 is chosen.
 * @returns {function(string): number|null}
 */
function shopPriceOf() {
    return tokenPriceOf('profitCalc_pricingMode', 'expectedValue_respectPricingMode');
}

/**
 * A shop-table Value cell. Below 1M it is the usual K/M figure; from 1M up it keeps the thousands
 * digits market prices are quoted in (8,360K rather than 8.4M), switching to whole millions from
 * 1B (5,140M).
 * @param {number} value - Gold value
 * @returns {string}
 */
function formatShopValue(value) {
    const abs = Math.abs(value);
    if (abs >= 1e9) return `${formatWithSeparator(Math.round(value / 1e6))}M`;
    if (abs >= 1e6) return `${formatWithSeparator(Math.round(value / 1e3))}K`;
    return formatKMB(value);
}

/**
 * DungeonTokenTooltips class handles injecting shop item lists into currency token tooltips
 */
class DungeonTokenTooltips {
    constructor() {
        this.unregisterObserver = null;
        this.isActive = false;
        this.isInitialized = false;
        this.itemNameToHridCache = null;
        this.itemNameToHridCacheSource = null;
        /** Timers filling in a "Ranking crafts…" block once the window's ranking finishes */
        this.craftTimers = new Set();
    }

    /**
     * Initialize the dungeon token tooltips feature
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.isFeatureEnabled('dungeonTokenTooltips')) {
            return;
        }

        this.isInitialized = true;
        this.setupObserver();
    }

    /**
     * Set up observer to watch for tooltip elements
     */
    setupObserver() {
        // Subscribe to the shared tooltip observer, which classifies each
        // popper once and hands every tooltip feature the result
        tooltipObserver.subscribe('DungeonTokenTooltips', (tooltipElement, eventType, info) => {
            if (eventType !== 'opened' || !info?.isTooltipPopper) return;
            this.handleTooltip(tooltipElement, info);
        });
        this.unregisterObserver = () => tooltipObserver.unsubscribe('DungeonTokenTooltips');

        this.isActive = true;
    }

    /**
     * Handle a tooltip element
     * @param {Element} tooltipElement - The tooltip popper element
     * @param {import('../../core/tooltip-observer.js').TooltipInfo} [info] - Its classification
     *   (probed here when a caller has none)
     */
    async handleTooltip(tooltipElement, info = tooltipObserver.classify(tooltipElement)) {
        if (!config.isFeatureEnabled('dungeonTokenTooltips')) {
            return;
        }

        const isCollectionTooltip = info.isCollectionTooltip;
        const isItemTooltip = info.isItemTooltip;

        if (!isCollectionTooltip && !isItemTooltip) {
            return;
        }

        let itemName;
        if (isCollectionTooltip) {
            const collectionNameElement = info.collectionNameEl;
            if (!collectionNameElement) {
                return;
            }
            itemName = collectionNameElement.textContent.trim();
        } else {
            itemName = info.itemName;
        }

        // Guard against duplicate processing, keyed on the item name (mirrors
        // tooltip-prices.js and tooltip-consumables.js). MUI reuses one popper DOM
        // element across sequential hovers, only swapping the content inside it, so a
        // guard keyed only on the element — as this used to be — never re-fires for a
        // later item shown in the same reused element: whatever was injected for the
        // first item hovered stayed on screen, mislabeled, under every item after it.
        if (tooltipElement.dataset.dungeonProcessedItem === itemName) {
            return;
        }

        // Item changed (or first visit) — remove any previously injected table/value
        // so stale data from the previous item doesn't bleed through.
        if (tooltipElement.dataset.dungeonProcessedItem) {
            tooltipElement.querySelector('.dungeon-token-shop-injected')?.remove();
        }
        tooltipElement.dataset.dungeonProcessedItem = itemName;

        const itemHrid = this.extractItemHridFromName(itemName);
        if (!itemHrid) {
            return;
        }

        // Route to appropriate handler
        if (DUNGEON_TOKENS.has(itemHrid)) {
            this._handleDungeonToken(tooltipElement, itemHrid, isCollectionTooltip);
        } else if (itemHrid === TASK_TOKEN) {
            this._handleTaskToken(tooltipElement, isCollectionTooltip);
        } else if (itemHrid === LABYRINTH_TOKEN) {
            this._handleLabyrinthToken(tooltipElement, isCollectionTooltip);
        } else if (SEAL_HRIDS.has(itemHrid)) {
            this._handleSeal(tooltipElement, isCollectionTooltip);
        } else if (itemHrid === COWBELL) {
            this._handleCowbell(tooltipElement, isCollectionTooltip);
        }
    }

    /**
     * Handle dungeon token tooltip — shop table from shopItemDetailMap
     */
    _handleDungeonToken(tooltipElement, tokenHrid, isCollectionTooltip) {
        const shopItems = this._getDungeonShopItems(tokenHrid);
        if (!shopItems || shopItems.length === 0) return;

        this._injectShopTable(
            tooltipElement,
            shopItems,
            'Token Shop Value:',
            'Gold/Token',
            isCollectionTooltip,
            tokenHrid
        );
        // A tooltip closes as the pointer leaves it, so the planner cannot be a
        // button here; the line says where the button is instead
        if (config.getSetting('dungeonShopPlanner', true)) {
            const injected = tooltipElement.querySelector('.dungeon-token-shop-injected');
            if (injected && !injected.querySelector('.dungeon-token-plan-hint')) {
                const hint = document.createElement('div');
                hint.className = 'dungeon-token-plan-hint';
                hint.style.cssText = 'font-size: 11px; color: #888; margin-top: 2px;';
                hint.textContent = 'Plan spend: Shop → Dungeon → Plan spend (volume-capped)';
                injected.appendChild(hint);
            }
        }
        // Inside the injected block, so the next item's cleanup takes it too
        if (config.getSetting(TOKEN_CRAFTS_SETTING, true)) {
            const injected = tooltipElement.querySelector('.dungeon-token-shop-injected');
            if (injected && !injected.querySelector('.dungeon-token-crafts')) {
                const suggestions = craftEnhanceBoard()?.suggestionsFor?.(tokenHrid) ?? null;
                const html = craftSuggestionsHtml(suggestions);
                if (html) {
                    const block = document.createElement('div');
                    block.className = 'dungeon-token-crafts';
                    block.innerHTML = html;
                    injected.appendChild(block);
                    // The game can reuse this popper for the same token, which is never processed twice, so a
                    // hover cannot be relied on to redraw a pending block: it fills itself in
                    if (suggestions?.status === 'computing') this._fillWhenRanked(tooltipElement, block, tokenHrid);
                }
            }
        }
        dom.fixTooltipOverflow(tooltipElement);
    }

    /**
     * Handle task token tooltip — shop table from taskShopItemDetailMap
     * Uses expected value for openable chests
     */
    _handleTaskToken(tooltipElement, isCollectionTooltip) {
        const shopItems = this._getTaskShopItems();
        if (!shopItems || shopItems.length === 0) return;

        this._injectShopTable(
            tooltipElement,
            shopItems,
            'Task Shop Value:',
            'Gold/Token',
            isCollectionTooltip,
            TASK_TOKEN
        );
        dom.fixTooltipOverflow(tooltipElement);
    }

    /**
     * Handle labyrinth token tooltip — shop table from labyrinthShopItemDetailMap
     */
    _handleLabyrinthToken(tooltipElement, isCollectionTooltip) {
        const shopItems = this._getLabyrinthShopItems();
        if (!shopItems || shopItems.length === 0) return;

        this._injectShopTable(
            tooltipElement,
            shopItems,
            'Labyrinth Shop Value:',
            'Gold/Token',
            isCollectionTooltip,
            LABYRINTH_TOKEN
        );
        dom.fixTooltipOverflow(tooltipElement);
    }

    /**
     * Handle seal tooltip — show value based on labyrinth token cost
     */
    _handleSeal(tooltipElement, isCollectionTooltip) {
        const labyrinthItems = this._getLabyrinthShopItems();
        if (!labyrinthItems || labyrinthItems.length === 0) return;

        // Best gold per labyrinth token
        const bestGoldPerToken = labyrinthItems[0].goldPerToken;
        const sealValue = Math.floor(SEAL_TOKEN_COST * bestGoldPerToken);

        if (sealValue <= 0) return;

        this._injectSimpleValue(
            tooltipElement,
            `Value: ${formatKMB(sealValue)} gold`,
            `= ${SEAL_TOKEN_COST} Labyrinth Tokens × ${formatKMB(Math.floor(bestGoldPerToken))} gold/token`,
            isCollectionTooltip
        );
        dom.fixTooltipOverflow(tooltipElement);
    }

    /**
     * Handle cowbell tooltip — show value based on bag of 10 cowbells market price, on the same side
     * of the book as every token line here (an empty side is left unpriced, not read off the other)
     */
    _handleCowbell(tooltipElement, isCollectionTooltip) {
        const bagPrice = shopPriceOf()(BAG_OF_COWBELLS);
        if (!(bagPrice > 0)) return;

        const cowbellValue = Math.floor(bagPrice / 10);

        this._injectSimpleValue(
            tooltipElement,
            `Value: ${formatKMB(cowbellValue)} gold`,
            `= Bag of 10 Cowbells (${formatKMB(bagPrice)}) ÷ 10`,
            isCollectionTooltip
        );
        dom.fixTooltipOverflow(tooltipElement);
    }

    /**
     * Extract item HRID from item name
     * @param {string} itemName - Item name from tooltip
     * @returns {string|null} Item HRID or null if not found
     */
    extractItemHridFromName(itemName) {
        const gameData = dataManager.getInitClientData();
        if (!gameData || !gameData.itemDetailMap) {
            return null;
        }

        if (this.itemNameToHridCache && this.itemNameToHridCacheSource === gameData.itemDetailMap) {
            return this.itemNameToHridCache.get(itemName) || null;
        }

        const map = new Map();
        for (const [hrid, item] of Object.entries(gameData.itemDetailMap)) {
            map.set(item.name, hrid);
        }

        if (map.size > 0) {
            this.itemNameToHridCache = map;
            this.itemNameToHridCacheSource = gameData.itemDetailMap;
        }

        return map.get(itemName) || null;
    }

    /**
     * Get shop items from shopItemDetailMap (dungeon tokens)
     * @param {string} tokenHrid - Dungeon token HRID
     * @returns {Array} Priced shop items, best gold/token first
     */
    _getDungeonShopItems(tokenHrid) {
        const side = getPricingSide();
        return (
            dungeonShopOffers(tokenHrid, shopPriceOf())
                .filter((offer) => offer.askPrice > 0)
                // The table's Value is what one purchase is worth: every unit it hands over
                .map((offer) => ({ ...offer, askPrice: offer.askPrice * (offer.outputCount || 1), priceSide: side }))
                .sort((a, b) => b.goldPerToken - a.goldPerToken)
        );
    }

    /**
     * Get shop items from taskShopItemDetailMap (task tokens)
     * Uses expected value for openable items, market price for tradeable items
     * @returns {Array} Shop items with pricing data
     */
    _getTaskShopItems() {
        const gameData = dataManager.getInitClientData();
        if (!gameData?.taskShopItemDetailMap || !gameData?.itemDetailMap) return [];

        const side = getPricingSide();
        const priceOf = shopPriceOf();
        return Object.values(gameData.taskShopItemDetailMap)
            .map((shopItem) => {
                const itemDetails = gameData.itemDetailMap[shopItem.itemHrid];
                const tokenCost = shopItem.cost?.count || 0;
                if (tokenCost <= 0) return null;

                let itemValue = 0;
                let valueSource = '';
                let isPartial = false;
                let isEstimated = false;

                // Try market price first (tradeable items like Task Crystal)
                const sidePrice = priceOf(shopItem.itemHrid);
                if (sidePrice > 0) {
                    itemValue = sidePrice;
                    valueSource = side;
                }

                // For openable items, use expected value if higher
                if (itemDetails?.isOpenable) {
                    const evData = expectedValueCalculator.calculateExpectedValue(shopItem.itemHrid);
                    if (evData?.expectedValue > 0) {
                        if (evData.expectedValue > itemValue) {
                            itemValue = evData.expectedValue;
                            valueSource = 'EV';
                            isPartial = Boolean(evData.isPartial);
                            isEstimated = evData.estimatedCount > 0;
                        }
                    }
                }

                if (itemValue <= 0) return null;

                // One purchase can hand over several units; the row's value is per purchase
                const outputCount = shopItem.outputCount > 0 ? shopItem.outputCount : 1;
                const purchaseValue = itemValue * outputCount;

                return {
                    name: itemDetails?.name || 'Unknown Item',
                    cost: tokenCost,
                    askPrice: purchaseValue,
                    goldPerToken: purchaseValue / tokenCost,
                    outputCount,
                    valueSource,
                    priceSide: side,
                    isPartial,
                    isEstimated,
                };
            })
            .filter(Boolean)
            .sort((a, b) => b.goldPerToken - a.goldPerToken);
    }

    /**
     * Re-read a pending craft block until the ranking has finished, then draw it. Stops once the block has left the
     * tooltip, the tooltip shows another item, the limit is reached, or the feature is cleaned up.
     * @param {Element} tooltipElement - The token's tooltip
     * @param {HTMLElement} block - The pending `.dungeon-token-crafts` block
     * @param {string} tokenHrid - The token it is for
     */
    _fillWhenRanked(tooltipElement, block, tokenHrid) {
        const item = tooltipElement.dataset.dungeonProcessedItem;
        let tries = 0;
        const check = () => {
            this.craftTimers.delete(timer);
            if (!block.isConnected || tooltipElement.dataset.dungeonProcessedItem !== item) return;
            const suggestions = craftEnhanceBoard()?.suggestionsFor?.(tokenHrid) ?? null;
            if (suggestions?.status === 'computing') {
                if (++tries < CRAFTS_RETRY_LIMIT) {
                    timer = setTimeout(check, CRAFTS_RETRY_MS);
                    this.craftTimers.add(timer);
                }
                return;
            }
            const html = craftSuggestionsHtml(suggestions);
            if (html) block.innerHTML = html;
            else block.remove();
            dom.fixTooltipOverflow(tooltipElement);
        };
        let timer = setTimeout(check, CRAFTS_RETRY_MS);
        this.craftTimers.add(timer);
    }

    /**
     * Get shop items from labyrinthShopItemDetailMap (labyrinth tokens)
     * Only includes items with market value (tradeable items)
     * Accounts for outputCount (e.g., 1 token → 10 essences)
     * @returns {Array} Shop items with pricing data
     */
    _getLabyrinthShopItems() {
        const gameData = dataManager.getInitClientData();
        if (!gameData?.labyrinthShopItemDetailMap || !gameData?.itemDetailMap) return [];

        const side = getPricingSide();
        const priceOf = shopPriceOf();
        return Object.values(gameData.labyrinthShopItemDetailMap)
            .map((shopItem) => {
                const itemDetails = gameData.itemDetailMap[shopItem.itemHrid];
                const tokenCost = shopItem.cost?.count || 0;
                const outputCount = shopItem.outputCount || 1;
                if (tokenCost <= 0) return null;

                const sidePrice = priceOf(shopItem.itemHrid);
                if (!(sidePrice > 0)) return null;

                // Total value = price on the pricing mode's side × output count
                const totalValue = sidePrice * outputCount;

                return {
                    name: itemDetails?.name || 'Unknown Item',
                    cost: tokenCost,
                    askPrice: totalValue,
                    goldPerToken: totalValue / tokenCost,
                    outputCount,
                    priceSide: side,
                };
            })
            .filter(Boolean)
            .sort((a, b) => b.goldPerToken - a.goldPerToken);
    }

    /**
     * Inject a shop table into tooltip
     * @param {Element} tooltipElement - Tooltip element
     * @param {Array} shopItems - Shop items with pricing data
     * @param {string} title - Table title
     * @param {string} efficiencyLabel - Label for the efficiency column
     * @param {boolean} isCollectionTooltip - True if collection tooltip
     * @param {string|null} [tokenHrid] - The token this tooltip is for, to read the held count from game state
     */
    _injectShopTable(tooltipElement, shopItems, title, efficiencyLabel, isCollectionTooltip = false, tokenHrid = null) {
        const tooltipText = isCollectionTooltip
            ? tooltipElement.querySelector('[class*="Collection_tooltipContent"]')
            : tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText || tooltipText.querySelector('.dungeon-token-shop-injected')) return;

        const shopDiv = dom.createStyledDiv({ color: config.COLOR_TOOLTIP_INFO }, '', 'dungeon-token-shop-injected');

        let html = `<div style="margin-top: 8px;"><strong>${title}</strong></div>`;
        html += '<table style="width: 100%; margin-top: 4px; font-size: 12px;">';
        html += '<tr style="border-bottom: 1px solid #444;">';
        html += '<th style="text-align: left; padding: 2px 4px;">Item</th>';
        html += '<th style="text-align: right; padding: 2px 4px;">Cost</th>';
        html += '<th style="text-align: right; padding: 2px 4px;">Value</th>';
        html += `<th style="text-align: right; padding: 2px 4px;">${efficiencyLabel}</th>`;
        html += '</tr>';

        const bestGoldPerToken = shopItems[0].goldPerToken;

        for (const item of shopItems) {
            const isBestValue = item.goldPerToken === bestGoldPerToken;
            const rowStyle = isBestValue ? 'background-color: rgba(4, 120, 87, 0.2);' : '';
            const fontWeight = isBestValue ? 'bold' : 'normal';

            // Show output count if > 1 (e.g., "×10")
            const nameDisplay = item.outputCount > 1 ? `${item.name} ×${item.outputCount}` : item.name;
            // Show EV tag for expected-value priced items. A chest short some contents reads as a floor, one
            // counting a value-map price as an estimate
            const mark = item.isPartial ? MINIMUM_MARK : item.isEstimated ? GUESS_MARK : '';
            const valueDisplay =
                item.valueSource === 'EV'
                    ? `${mark}${formatShopValue(item.askPrice)} <span style="color:#888; font-size:10px;">EV</span>`
                    : formatShopValue(item.askPrice);

            html += `<tr style="${rowStyle}">`;
            html += `<td style="padding: 2px 4px;">${nameDisplay}</td>`;
            html += `<td style="text-align: right; padding: 2px 4px;">${formatKMB(item.cost)}</td>`;
            html += `<td style="text-align: right; padding: 2px 4px;">${valueDisplay}</td>`;
            html += `<td style="text-align: right; padding: 2px 4px; font-weight: ${fontWeight};">${mark}${formatKMB(Math.floor(item.goldPerToken))}</td>`;
            html += '</tr>';
        }

        html += '</table>';

        // The stack the tooltip is about: its own "Amount:" line (read before this block is appended), which is
        // the linked count on an item someone linked in chat. The inventory covers a non-English client, whose
        // line the English pattern cannot read, and an abbreviated line ("29.2K") that matches it.
        const owned = tokenHrid ? ownedTokenCount(tokenHrid) : 0;
        const shown = this._heldAmount(tooltipText.textContent);
        const amount = shown.count && !(shown.abbreviated && owned) ? shown.count : owned || shown.count;
        const held = heldTokensWorth(amount, shopItems);
        if (held) {
            html += this._heldTotalHtml(amount, held, shopItems[0].priceSide, amount === owned);
        }

        shopDiv.innerHTML = html;
        tooltipText.appendChild(shopDiv);
    }

    /**
     * The "Your N tokens ≈ X" line under the table.
     * @param {number} amount - Tokens held
     * @param {Object} held - From {@link heldTokensWorth}
     * @param {'ask'|'bid'} priceSide - The book side the market-priced rows were read at
     * @param {boolean} [isOwn=true] - The amount is the player's own stack (false: someone's chat link)
     * @returns {string} HTML
     */
    _heldTotalHtml(amount, held, priceSide, isOwn = true) {
        // Say what the rows actually bought are priced from: a task row can be an openable's expected value
        const evParts = held.parts.filter((part) => part.valueSource === 'EV');
        const lowerBound = evParts.some((part) => part.isPartial) ? ' (a lower bound, some drops are unpriced)' : '';
        const estimated = evParts.some((part) => part.isEstimated)
            ? " (an estimate, some drops are priced from the game's value map)"
            : '';
        const tick = priceSide === 'ask' && isPatientTickOn('sell') ? ' (one tick lower)' : '';
        const marketBasis = `the ${priceSide} price${tick} before tax`;
        let basis = marketBasis;
        if (evParts.length === held.parts.length) {
            basis = `the expected value of its contents${lowerBound}${estimated}`;
        } else if (evParts.length) {
            basis = `${marketBasis}, and the expected value of contents for openable items${lowerBound}${estimated}`;
        }
        const title =
            `Whole shop purchases: the best row first, then what is left on the best row it can still afford. ` +
            `Valued at ${basis}. The shop may cap how many can be bought, and selling that many would move the ` +
            `market, so treat it as an upper bound. Net worth values tokens by its own rules and can differ.`;
        const [first, ...rest] = held.parts;
        // Items, not purchases: one purchase can hand over several (1 token -> 10 essences)
        const spent = (part) => `${formatWithSeparator(part.purchases * part.outputCount)} × ${part.name}`;
        const what = [first, ...rest].map(spent).join(' + ');
        const unspent = held.unspent > 0 ? ` (${formatWithSeparator(held.unspent)} unspent)` : '';
        return (
            `<div style="margin-top: 4px;" title="${title}">${isOwn ? 'Your ' : ''}${formatWithSeparator(amount)} tokens ` +
            `≈ <strong>${lowerBound ? MINIMUM_MARK : estimated ? GUESS_MARK : ''}${formatKMB(held.total)}</strong> as ${what}${unspent}</div>`
        );
    }

    /**
     * The token count in a tooltip's "Amount:" line.
     * @param {string} text - Tooltip text
     * @returns {{count: number, abbreviated: boolean}} count 0 when the tooltip has no amount line (a collection
     *   tooltip, a non-English client); abbreviated when the line was shortened ("29.2K")
     */
    _heldAmount(text) {
        const match = /amount:\s*[\d,.\s]*\d([kmb]?)/i.exec(text || '');
        return match
            ? { count: parseItemCount(match[0], 0), abbreviated: Boolean(match[1]) }
            : { count: 0, abbreviated: false };
    }

    /**
     * Inject a simple value line into tooltip (for seals and cowbells)
     * @param {Element} tooltipElement - Tooltip element
     * @param {string} valueLine - Main value text
     * @param {string} detailLine - Detail/explanation text
     * @param {boolean} isCollectionTooltip - True if collection tooltip
     */
    _injectSimpleValue(tooltipElement, valueLine, detailLine, isCollectionTooltip = false) {
        const tooltipText = isCollectionTooltip
            ? tooltipElement.querySelector('[class*="Collection_tooltipContent"]')
            : tooltipElement.querySelector('[class*="ItemTooltipText_itemTooltipText"]');

        if (!tooltipText || tooltipText.querySelector('.dungeon-token-shop-injected')) return;

        const valueDiv = dom.createStyledDiv({ color: config.COLOR_TOOLTIP_INFO }, '', 'dungeon-token-shop-injected');

        let html = `<div style="margin-top: 8px;"><strong>${valueLine}</strong></div>`;
        html += `<div style="font-size: 11px; color: #888; margin-top: 2px;">${detailLine}</div>`;

        valueDiv.innerHTML = html;
        tooltipText.appendChild(valueDiv);
    }

    /**
     * Cleanup
     */
    cleanup() {
        if (this.unregisterObserver) {
            this.unregisterObserver();
            this.unregisterObserver = null;
        }

        for (const timer of this.craftTimers) clearTimeout(timer);
        this.craftTimers.clear();
        this.isActive = false;
        this.isInitialized = false;
    }

    disable() {
        this.cleanup();
    }
}

const dungeonTokenTooltips = new DungeonTokenTooltips();

/** The instance, for tests */
export { dungeonTokenTooltips };

export default {
    name: 'Dungeon Token Tooltips',
    initialize: async () => {
        await dungeonTokenTooltips.initialize();
    },
    cleanup: () => {
        dungeonTokenTooltips.cleanup();
    },
    disable: () => {
        try {
            dungeonTokenTooltips.disable();
        } catch (error) {
            console.error('[Dungeon Token Tooltips] Disable failed part-way:', error);
        } finally {
            dungeonTokenTooltips.isInitialized = false;
        }
    },
};
