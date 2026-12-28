/**
 * Labyrinth Shop Prices
 * Injects ask/bid market prices on tradeable items in the Labyrinth Shop tab
 */

import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import marketAPI from '../../api/marketplace.js';
import { formatKMB } from '../../utils/formatters.js';
import { ironCowBook } from '../../utils/ironcow-valuation.js';

class LabyrinthShopPrices {
    constructor() {
        this.unregisterHandlers = [];
        this.isInitialized = false;
        this.shopClickHandler = null;
        this.shopButton = null;
        this.catchupTimer = null;
    }

    initialize() {
        if (!config.getSetting('labyrinthShopPrices')) {
            return;
        }

        if (this.isInitialized) {
            return;
        }

        // Watch for the Labyrinth tab bar to appear, then attach click listener to Shop tab
        const unregister = domObserver.onClass(
            'LabyrinthShopPrices',
            'LabyrinthPanel_tabsComponentContainer',
            (container) => this.attachShopClickListener(container)
        );
        this.unregisterHandlers.push(unregister);

        // Watch for the buyable grid to appear (tab switch renders it fresh)
        const unregisterGrid = domObserver.onClass(
            'LabyrinthShopPrices_buyableGrid',
            'LabyrinthPanel_buyableGrid',
            () => this.refreshAll()
        );
        this.unregisterHandlers.push(unregisterGrid);

        // Catch content already in the DOM. @run-at document-start: the settle delay starts from
        // the shared observer's actual-ready signal (immediate if it is already attached), not
        // module init, so content rendered during the readiness gap is not missed.
        this.unregisterHandlers.push(
            domObserver.onReady('LabyrinthShopPricesCatchUp', () => {
                this.catchupTimer = setTimeout(() => this.refreshAll(), 500);
            })
        );

        // An Iron Cow's valuation mode decides which figure ironCowBook returns, so a switch made while
        // the shop is open must reprice the tiles already drawn
        this.unregisterHandlers.push(config.onSettingChange('profitCalc_ironCowValuation', () => this.refreshAll()));

        this.isInitialized = true;
    }

    disable() {
        try {
            if (this.catchupTimer) {
                clearTimeout(this.catchupTimer);
                this.catchupTimer = null;
            }

            if (this.shopButton && this.shopClickHandler) {
                this.shopButton.removeEventListener('click', this.shopClickHandler);
                this.shopClickHandler = null;
                this.shopButton = null;
            }

            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];

            document.querySelectorAll('.mwi-labyrinth-shop-price').forEach((el) => el.remove());

            this.isInitialized = false;
        } catch (error) {
            console.error('[Labyrinth Shop Prices] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Find the Shop tab button and attach a click listener to it
     * @param {Element} container - The LabyrinthPanel_tabsComponentContainer element
     */
    attachShopClickListener(container) {
        const buttons = Array.from(container.querySelectorAll('button[role="tab"]'));
        const shopBtn = buttons.find((btn) => btn.textContent.trim().startsWith('Shop'));

        if (!shopBtn) {
            return;
        }

        // Remove previous listener if panel re-mounted
        if (this.shopButton && this.shopClickHandler) {
            this.shopButton.removeEventListener('click', this.shopClickHandler);
        }

        this.shopButton = shopBtn;
        this.shopClickHandler = () => {
            setTimeout(() => this.refreshAll(), 100);
        };
        shopBtn.addEventListener('click', this.shopClickHandler);

        // If Shop tab is already active, inject immediately
        if (shopBtn.getAttribute('aria-selected') === 'true') {
            setTimeout(() => this.refreshAll(), 100);
        }
    }

    /**
     * Extract item HRID from an item element's SVG use href
     * @param {Element} itemEl
     * @returns {string|null}
     */
    extractItemHrid(itemEl) {
        const useEl = itemEl.querySelector('use');
        if (!useEl) {
            return null;
        }

        const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href');
        if (!href) {
            return null;
        }

        const slug = href.split('#')[1];
        if (!slug) {
            return null;
        }

        return `/items/${slug}`;
    }

    /**
     * Inject or update the ask/bid price element inside an item
     * @param {Element} itemEl
     * @param {{ ask: number, bid: number, askEstimated?: boolean, bidEstimated?: boolean }} price
     */
    injectPrice(itemEl, price) {
        const existing = itemEl.querySelector('.mwi-labyrinth-shop-price');
        // "~": no offer near the usual price, so this is that price and not a quote
        const askText = `${price.askEstimated ? '~' : ''}${formatKMB(price.ask)}`;
        const bidText = `${price.bidEstimated ? '~' : ''}${formatKMB(price.bid)}`;

        if (existing) {
            existing.querySelector('.mwi-lsp-ask').textContent = askText;
            existing.querySelector('.mwi-lsp-bid').textContent = bidText;
            return;
        }

        const container = document.createElement('div');
        container.className = 'mwi-labyrinth-shop-price';
        container.style.cssText = `
            font-size: 0.7rem;
            text-align: center;
            margin-top: 2px;
            line-height: 1.3;
            pointer-events: none;
        `;

        const askSpan = document.createElement('span');
        askSpan.className = 'mwi-lsp-ask';
        askSpan.style.color = config.COLOR_INVBADGE_ASK;
        askSpan.textContent = askText;

        const sepSpan = document.createElement('span');
        sepSpan.style.color = '#888';
        sepSpan.textContent = ' / ';

        const bidSpan = document.createElement('span');
        bidSpan.className = 'mwi-lsp-bid';
        bidSpan.style.color = config.COLOR_INVBADGE_BID;
        bidSpan.textContent = bidText;

        container.appendChild(askSpan);
        container.appendChild(sepSpan);
        container.appendChild(bidSpan);
        itemEl.appendChild(container);
    }

    /**
     * Scan all visible shop items and inject prices for tradeable ones
     */
    refreshAll() {
        const items = document.querySelectorAll('[class*="LabyrinthPanel_buyableGrid"] [class*="LabyrinthPanel_item"]');
        items.forEach((itemEl) => {
            const itemHrid = this.extractItemHrid(itemEl);
            if (!itemHrid) {
                return;
            }

            // An Iron Cow character's own valuation first, as the item tooltip's ask/bid line and the shop token
            // values do: under Vendor or Best the book says nothing about what the item is worth to it
            const price = ironCowBook(itemHrid) ?? marketAPI.getPrice(itemHrid);
            if (!price) {
                // Not tradeable or no price data (now): a figure injected under an earlier valuation must not stay
                itemEl.querySelector('.mwi-labyrinth-shop-price')?.remove();
                return;
            }

            this.injectPrice(itemEl, price);
        });
    }
}

const labyrinthShopPrices = new LabyrinthShopPrices();
export default labyrinthShopPrices;
