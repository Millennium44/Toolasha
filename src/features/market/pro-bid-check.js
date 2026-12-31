/**
 * Pro Bid Check
 *
 * One line under the price of a New Buy Listing for an enhanced item: what a pro enhancer (the Pro rates kit)
 * would make per hour building it and selling it to that bid, a short verdict, and the break-even bid. It tells
 * a player whether the price they are about to place is one a pro would work for.
 *
 * The figures are the order book's Profit/h column's own on its Pro bench: the same routes, with materials priced
 * on the side the player's Buy setting names, and the same pick (`pickRoute`) at the form's price, so the two never
 * disagree on one item, level and price. The break-even is the cheapest route's, the lowest bid any route covers.
 * The line only reads and says, it never fills, clicks or blocks anything. It rides the Show enhancement path
 * setting.
 *
 * The item is read from the dialog's icon sprite and the level from the one input that is neither the price nor
 * the quantity (so no displayed text decides either). The dialog is recognized by its title, so the line is
 * English-title only, like the other New Buy Listing lines.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import marketAPI from '../../api/marketplace.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { getProRatesParams } from '../../utils/enhancement-config.js';
import { pricingStamp } from '../../utils/enhancement-input-pricing.js';
import { getPricingMode } from '../../utils/market-data.js';
import { modalItemHrid } from '../../utils/marketplace-autofill.js';
import { enhancementRouteCandidates } from '../enhancement/tooltip-enhancement.js';
import { proBidLine } from '../enhancement/pro-sell-rate.js';
import { onPricingSettingChange, pickRoute } from './enhance-profit-column.js';
import { instantKind, modalPrice } from './instant-order-gap.js';

const SETTING = 'itemTooltip_enhancementPath';
const LINE_CLASS = 'mwi-pro-bid-check';
const SHOW_DELAY_MS = 150;

/**
 * The enhancement level the form is set to: the form's one input that is not the price or the quantity.
 * A form with no such input (an item that cannot be enhanced) is level 0.
 * @param {HTMLElement} modal - Modal container element
 * @returns {number}
 */
export function formLevel(modal) {
    const others = Array.from(modal.querySelectorAll('input')).filter(
        (input) =>
            !input.closest('div[class*="MarketplacePanel_priceInputs"]') &&
            !input.closest('div[class*="MarketplacePanel_quantityInputs"]')
    );
    if (others.length !== 1) return 0;
    return parseInt(String(others[0].value).replace(/[^0-9]/g, ''), 10) || 0;
}

class ProBidCheck {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        this.processedModals = new WeakSet();
        // modal -> { release, key, routes } where routes are the cached Pro routes for key (item, level, pricing)
        this.openModals = new Map();
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting(SETTING)) return;
        this.isInitialized = true;
        // A market feed update moves the routes' cost, so open dialogs redraw (and recompute: the cache key
        // carries the book's version). Released with everything else on cleanup
        const onPrices = () => {
            this.releaseClosedModals();
            for (const modal of [...this.openModals.keys()]) this.refresh(modal);
        };
        marketAPI.on(onPrices);
        this.cleanupRegistry.registerCleanup(() => marketAPI.off(onPrices));
        this.cleanupRegistry.registerCleanup(onPricingSettingChange(onPrices));
        const unregister = domObserver.onClass('pro-bid-check', 'Modal_modalContainer', (modal) => {
            this.handleModal(modal);
        });
        this.cleanupRegistry.registerCleanup(unregister);
    }

    /**
     * @param {HTMLElement} modal - Modal container element
     */
    handleModal(modal) {
        if (!this.isInitialized || this.processedModals.has(modal)) return;
        if (instantKind(modal) !== 'listing') return;
        this.processedModals.add(modal);
        this.releaseClosedModals();

        const onChange = () => this.refresh(modal);
        const releases = [
            this.cleanupRegistry.registerListener(modal, 'input', onChange, true),
            this.cleanupRegistry.registerListener(modal, 'change', onChange, true),
            this.cleanupRegistry.registerListener(modal, 'click', () => setTimeout(onChange, 0), true),
        ];
        // The price is text the Min / - / + / Max buttons rewrite, which fires no input event
        const priceRow = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
        if (priceRow && typeof MutationObserver !== 'undefined') {
            const observer = new MutationObserver(onChange);
            observer.observe(priceRow, { characterData: true, childList: true, subtree: true });
            releases.push(this.cleanupRegistry.registerObserver(observer));
        }
        const timer = this.cleanupRegistry.scheduleTimeout(onChange, SHOW_DELAY_MS);
        releases.push(() => this.cleanupRegistry.cancelTimeout(timer));
        this.openModals.set(modal, {
            release: () => releases.forEach((release) => release()),
            key: null,
            routes: null,
        });
    }

    /**
     * Let go of every dialog that has left the page.
     */
    releaseClosedModals() {
        for (const [modal, state] of [...this.openModals]) {
            if (modal.isConnected) continue;
            this.openModals.delete(modal);
            state.release();
        }
    }

    /**
     * The Pro routes to the form's item and level, worked out once per item, level and pricing while the dialog
     * is open. The player's Buy setting, patient-buy tick and custom prices move them without a feed update, so
     * the key carries `pricingStamp` beside the book's version.
     * @param {Object} state - The dialog's state entry
     * @param {string} itemHrid
     * @param {number} level
     * @returns {{candidates: Array<Object>, partial: boolean}|null} null when there is no path; `partial` when no
     *   route could be fully priced
     */
    routesFor(state, itemHrid, level) {
        const params = getProRatesParams();
        // The Pro kit's own settings and the house rooms behind it change the routes too
        const key = `${itemHrid}|${level}|${marketAPI.priceVersion}|${pricingStamp()}|${JSON.stringify(params)}`;
        if (state.key === key) return state.routes;
        let routes = null;
        try {
            const found = enhancementRouteCandidates(itemHrid, level, params);
            if (found) {
                const candidates = found.candidates || [];
                routes = { candidates, partial: found.pricesPartial === true || candidates.length === 0 };
            }
        } catch (error) {
            console.error('[ProBidCheck] Could not work out the Pro routes:', error);
        }
        state.key = key;
        state.routes = routes;
        return routes;
    }

    /**
     * Draw, update or remove the line for one dialog.
     * @param {HTMLElement} modal - Modal container element
     */
    refresh(modal) {
        if (!this.isInitialized) return;
        const state = this.openModals.get(modal);
        if (!modal.isConnected) {
            if (state) {
                state.release();
                this.openModals.delete(modal);
            }
            return;
        }
        const existing = modal.querySelector(`.${LINE_CLASS}`);
        const itemHrid = modalItemHrid(modal);
        const level = formLevel(modal);
        const bid = modalPrice(modal);
        const routes = state && itemHrid && level >= 1 ? this.routesFor(state, itemHrid, level) : null;
        if (!routes || !(bid > 0)) {
            existing?.remove();
            return;
        }
        const route = routes.partial ? null : pickRoute(routes.candidates, bid)?.route;
        const { text, kind, title } = proBidLine({
            bid,
            cost: route?.totalCost ?? null,
            seconds: route?.totalTime ?? null,
            cheapestCost: route ? Math.min(...routes.candidates.map((each) => each.totalCost)) : null,
            side: getPricingMode('profit', 'buy') === 'bid' ? 'bid' : 'ask',
            partial: routes.partial,
            routes: routes.candidates,
        });

        const el = existing || document.createElement('div');
        if (!existing) {
            el.className = LINE_CLASS;
            // Zero width with a full-width minimum, like the other form lines: it never widens the dialog
            el.style.cssText =
                'text-align: center; font-size: 13px; margin: 4px 0; width: 0; min-width: 100%; box-sizing: border-box; white-space: normal; overflow-wrap: anywhere;';
            const priceRow = modal.querySelector('div[class*="MarketplacePanel_priceInputs"]');
            if (priceRow) priceRow.insertAdjacentElement('afterend', el);
            else modal.appendChild(el);
        }
        el.style.color =
            kind === 'good' ? config.COLOR_PROFIT : kind === 'unknown' ? config.COLOR_INFO : config.COLOR_WARNING;
        el.textContent = text;
        el.title = title || '';
    }

    disable() {
        document.querySelectorAll(`.${LINE_CLASS}`).forEach((el) => el.remove());
        this.cleanupRegistry.cleanupAll();
        this.processedModals = new WeakSet();
        this.openModals = new Map();
        this.isInitialized = false;
    }

    cleanup() {
        this.disable();
    }
}

const proBidCheck = new ProBidCheck();

export default proBidCheck;
