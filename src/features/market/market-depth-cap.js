/**
 * Market Depth Cap
 *
 * Live widget shown on the native marketplace order-book panel: given the last cost-per-action
 * and per-item output quantities computed by the Risk of Ruin calculator (dungeon chests, alchemy
 * Transmute — see risk-of-ruin-ui.js's getDepthCapContext()), estimates how many actions' worth
 * of the currently-viewed item the visible bid depth can absorb before the marginal sale price
 * drops below what that action costs to perform.
 *
 * Two hard limitations, both surfaced in the tooltip rather than hidden:
 * - This only ever sees the resting bid listings the game has already sent for whichever item's
 *   order book is currently open in-game — there is no on-demand fetch for an arbitrary item, so
 *   this widget is silent everywhere else.
 * - Per the 8/13/2026 marketplace update, items now trade within a tradable range (roughly
 *   +-10-20%) around an estimated market value, and no data anywhere in the game's WebSocket
 *   protocol exposes that range's actual floor. A large sell-off can hit that floor and start
 *   queuing with an estimated delay well before this estimate suggests — this widget has no way
 *   to detect or account for that, and never claims to.
 */

import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import { MARKET_TAX } from '../../utils/profit-constants.js';
import { calculatePriceAfterTax, outputTaxRate } from '../../utils/profit-helpers.js';
import { GAME } from '../../utils/selectors.js';
// Through the bridge, never a direct import: the panel lives in the ui bundle,
// and importing its module here shipped a second copy of it in the market
// bundle (see bundle-bridge.js `riskOfRuinUI`)
import { riskOfRuinUI } from '../../utils/bundle-bridge.js';

/**
 * How long order-book messages are gathered before the widget is redrawn.
 * Opening an item sends one message per enhancement level — about twenty in
 * a row; the book is stashed at once and the DOM pass waits for the last.
 */
const REPAINT_DEBOUNCE_MS = 50;

/**
 * Walk resting bid listings (sorted best-to-worst, as the game sends them) to find how many
 * actions' worth of one item's expected output the visible book can absorb before the marginal
 * unit's price drops below the threshold needed to still clear costPerAction, counting each unit's proceeds as the game
 * pays them (floored per unit after tax).
 * @param {Object} params
 * @param {Array<{price: number, quantity: number}>} params.bids
 * @param {number} params.costPerAction
 * @param {number} params.quantityPerAction - Expected units of this item per action.
 * @param {number} [params.marketTax]
 * @returns {{
 *   nstar: number,
 *   cumulativeQuantity: number,
 *   thresholdPrice: number|null,
 *   hitBookEnd: boolean,
 * }} hitBookEnd is true when every visible bid still cleared cost — the real cap may be higher
 *   than shown, since resting bids beyond the visible book aren't known.
 */
export function calculateDepthCap({ bids, costPerAction, quantityPerAction, marketTax = MARKET_TAX }) {
    if (!(quantityPerAction > 0) || !(costPerAction > 0) || !bids?.length) {
        return { nstar: 0, cumulativeQuantity: 0, thresholdPrice: null, hitBookEnd: false };
    }

    // The game pays each unit floor(price * (1 - tax)), so a cheap item nets less than the flat rate says:
    // a unit listed at 6 pays 5, not 5.76. A bid clears when its per-unit proceeds, times the expected
    // units per action, cover the cost; the break-even price is the lowest whole price that does.
    const clears = (price) => quantityPerAction * calculatePriceAfterTax(price, marketTax) >= costPerAction - 1e-9;
    // The search only climbs, so its start must use the rate actually charged: none on an Iron Cow
    const chargedRate = outputTaxRate(marketTax);
    let thresholdPrice = Math.max(1, Math.floor(costPerAction / ((1 - chargedRate) * quantityPerAction)) - 1);
    while (!clears(thresholdPrice) && thresholdPrice < Number.MAX_SAFE_INTEGER) thresholdPrice += 1;

    let cumulativeQuantity = 0;
    let hitBookEnd = true;
    for (const listing of bids) {
        if (!clears(listing.price)) {
            hitBookEnd = false;
            break;
        }
        cumulativeQuantity += listing.quantity;
    }

    return {
        nstar: Math.floor(cumulativeQuantity / quantityPerAction),
        cumulativeQuantity,
        thresholdPrice,
        hitBookEnd,
    };
}

class MarketDepthCap {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        this.orderBooksCache = {}; // itemHrid -> { data: marketItemOrderBooks, lastUpdated }
        this._repaintTimer = null;
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('market_depthCapEnabled')) return;

        this.isInitialized = true;
        this.setupWebSocketListener();
        this.setupObserver();
    }

    setupWebSocketListener() {
        const handler = (data) => {
            if (!data.marketItemOrderBooks) return;
            const itemHrid = data.marketItemOrderBooks.itemHrid;
            if (itemHrid) {
                this.orderBooksCache[itemHrid] = { data: data.marketItemOrderBooks, lastUpdated: Date.now() };
            }

            this.scheduleRepaint();
        };

        dataManager.on('market_item_order_books_updated', handler);
        // The data manager keeps the latest order-book push whether or not this feature was listening: a book
        // already open when the feature is switched on (or back on) draws now, not after the next push
        const lastBooks = dataManager.getLastOrderBooks?.();
        if (lastBooks) handler(lastBooks);
        this.cleanupRegistry.registerCleanup(() => {
            dataManager.off('market_item_order_books_updated', handler);
            clearTimeout(this._repaintTimer);
            this._repaintTimer = null;
        });
    }

    /**
     * Redraw the widget once the current run of order-book messages has ended.
     */
    scheduleRepaint() {
        if (this._repaintTimer) return;
        this._repaintTimer = setTimeout(() => {
            this._repaintTimer = null;
            this.repaint();
        }, REPAINT_DEBOUNCE_MS);
    }

    /**
     * Clear the processed flags and re-process every order book container on
     * the page with the books now in hand.
     */
    repaint() {
        // Other modules call this (e.g. when the Risk of Ruin context changes), including on a
        // character whose setting is off: a disabled widget must not be recreated from books
        // retained from before
        if (!config.getSetting('market_depthCapEnabled')) {
            this.clearDisplays();
            return;
        }
        document.querySelectorAll('.mwi-depth-cap-set').forEach((el) => el.classList.remove('mwi-depth-cap-set'));
        document
            .querySelectorAll('[class*="MarketplacePanel_orderBooksContainer"]')
            .forEach((container) => this.processOrderBook(container));
    }

    setupObserver() {
        const unregister = domObserver.onClass(
            'MarketDepthCap',
            'MarketplacePanel_orderBooksContainer',
            (container) => {
                this.processOrderBook(container);
            }
        );
        this.cleanupRegistry.registerCleanup(unregister);
    }

    /**
     * @param {HTMLElement} _container - Order book container (unused - we query directly, same
     *   as queue-length-estimator.js).
     */
    processOrderBook(_container) {
        if (!config.getSetting('market_depthCapEnabled')) return;
        const buttonContainer = document.querySelector(GAME.MARKETPLACE_NEW_LISTING_BUTTONS);
        if (!buttonContainer) return;
        if (buttonContainer.classList.contains('mwi-depth-cap-set')) return;

        // The button container is shared between items and enhancement levels —
        // that is why `repaint()` clears the processed flags rather than
        // trusting React to throw the row away. So every "nothing to say about
        // THIS item" path has to take the last item's widget down with it;
        // otherwise a "Sell depth: 4,000 actions" computed for the chest you
        // were just looking at stays on screen, now captioned by a different
        // item's order book.
        const forget = () => this.drawnLine(buttonContainer)?.remove();

        const itemHrid = this.getCurrentItemHrid();
        if (!itemHrid) {
            forget();
            return;
        }

        // The run's output is one specific enhancement variant (a +10 enhancing result is not the
        // +0 or +20 item), so the entry must match the displayed level as well as the item
        const enhancementLevel = this.getCurrentEnhancementLevel();
        const depthContext = riskOfRuinUI()?.getDepthCapContext?.() ?? null;
        const item = depthContext?.items.find(
            (i) => i.itemHrid === itemHrid && (i.enhancementLevel ?? 0) === enhancementLevel
        );
        const cached = this.orderBooksCache[itemHrid];
        if (!depthContext || !item || !cached) {
            forget();
            return;
        }

        const orderBookAtLevel = cached.data.orderBooks?.[enhancementLevel];
        const bids = orderBookAtLevel?.bids;
        if (!bids?.length) {
            forget();
            return;
        }

        buttonContainer.classList.add('mwi-depth-cap-set');

        const result = calculateDepthCap({
            bids,
            // A multi-output action (chest, transmute) charges each drop only its share of the
            // cost; single-output modes (enhancement) carry no share and use the whole cost
            costPerAction: item.costShare ?? depthContext.costPerAction,
            quantityPerAction: item.quantityPerAction,
        });

        this.renderDepthCap(buttonContainer, result, bids[0]?.price);
    }

    /**
     * @param {HTMLElement} buttonContainer - The new-listing button row
     * @returns {Element|null} The line drawn under that row, if any
     */
    drawnLine(buttonContainer) {
        return buttonContainer.parentElement?.querySelector(':scope > .mwi-depth-cap') ?? null;
    }

    renderDepthCap(buttonContainer, result, bestBidPrice) {
        this.drawnLine(buttonContainer)?.remove();

        // Nothing to say when there is no threshold, or when the best bid clears it but the book
        // is too thin to absorb one action (no "below break-even" claim to make there)
        const belowBreakEven = result.thresholdPrice != null && bestBidPrice < result.thresholdPrice;
        if (result.nstar <= 0 && !belowBreakEven) return;

        const el = document.createElement('div');
        el.classList.add('mwi-depth-cap');
        el.style.fontSize = '0.95rem';
        // The row's middle is under the item icon and its right side under the price history table, so the
        // line has its own row below the buttons and keeps to the left of the icon, wrapping as it needs
        el.style.textAlign = 'left';
        el.style.maxWidth = '45%';
        el.style.marginTop = '4px';

        if (result.nstar <= 0) {
            // Muted note rather than silence, so "this drop cannot recoup its cost share here" reads
            // differently from the feature being broken
            el.style.color = config.COLOR_TEXT_SECONDARY || '#888888';
            el.style.fontStyle = 'italic';
            el.textContent =
                `Sell depth: not applicable — best bid ${formatWithSeparator(Math.round(bestBidPrice))} is below ` +
                `the ${formatWithSeparator(Math.round(result.thresholdPrice))} break-even price`;
        } else {
            el.style.color = '#60a5fa';
            const prefix = result.hitBookEnd ? 'at least ' : '~';
            el.textContent = `Sell depth: ${prefix}${formatWithSeparator(result.nstar)} actions`;
            el.title =
                (result.hitBookEnd
                    ? 'Every visible resting bid still clears cost — the true cap may be higher than shown. '
                    : 'Estimated number of actions worth of this item the visible order book can absorb before the ' +
                      'marginal sale price drops below cost. ') +
                "Ignores the marketplace's tradable range floor (not exposed in game data), so a large sell-off " +
                'may hit that floor and queue with a delay before this estimate suggests.';
        }

        // Outside the row, so neither button moves
        buttonContainer.insertAdjacentElement('afterend', el);
    }

    /**
     * @returns {string|null} Item HRID currently open in the order book panel.
     */
    getCurrentItemHrid() {
        const currentItemElement = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        const useElement = currentItemElement?.querySelector('use');
        const href = useElement?.href?.baseVal;
        return href ? '/items/' + href.split('#')[1] : null;
    }

    /**
     * @returns {number} Enhancement level currently selected (0 for non-equipment).
     */
    getCurrentEnhancementLevel() {
        const currentItemElement = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        const enhancementElement = currentItemElement?.querySelector('[class*="Item_enhancementLevel"]');
        const match = enhancementElement?.textContent.match(/\+(\d+)/);
        return match ? parseInt(match[1], 10) : 0;
    }

    clearDisplays() {
        document.querySelectorAll('.mwi-depth-cap-set').forEach((el) => el.classList.remove('mwi-depth-cap-set'));
        document.querySelectorAll('.mwi-depth-cap').forEach((el) => el.remove());
    }

    disable() {
        this.clearDisplays();
        this.cleanupRegistry.cleanupAll();
        // Only this widget reads its own cache (the other order-book caches are separate objects),
        // and the next character must not be drawn from the last one's books
        this.orderBooksCache = {};
        this.isInitialized = false;
    }

    cleanup() {
        this.disable();
    }
}

const marketDepthCap = new MarketDepthCap();

export default marketDepthCap;
