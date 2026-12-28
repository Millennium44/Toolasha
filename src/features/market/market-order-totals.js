/**
 * Market Order Totals Module
 *
 * Displays market listing totals in the header area:
 * - Buy Orders (BO): Coins locked in buy orders
 * - Sell Orders (SO): Expected proceeds from sell orders
 * - Unclaimed (💰): Coins waiting to be collected
 *
 * Placement on phones: under Gold, one smaller line without colons that reaches left into the empty space
 * beside Gold, or the wrapping block of the column's own width where that line would cover something.
 *
 * Placement above the phone breakpoint: a short three-line
 * block is positioned absolutely to the left of the name column, so it takes no space and never enters
 * React's child order. The first of these that fits without adding height or covering anything wins:
 * beside the name, then beside Total Level and Gold, each first inside the right header and then reaching
 * into the empty space past the community buffs; then the same two in a smaller font with no colons.
 * Only when none fits does it go back under Gold, on one line (compact if need be), which may run right
 * under the avatar when the column itself is too narrow for it.
 */

import { MARKET_MOBILE_QUERY, ensureMarketMobileStyles, releaseMarketMobileStyles } from './market-mobile-layout.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { MARKET_TAX, COWBELL_BAG_HRID, COWBELL_BAG_TAX } from '../../utils/profit-constants.js';
import config from '../../core/config.js';
import { formatKMB } from '../../utils/formatters.js';

/** Clear space kept between the block and whatever is beside it, in px */
const GAP = 6;

/** How far the line's box may reach into a row above or below it, in px: the letters do not fill the box */
const LINE_SLACK = 2;

/** Set on phones while the totals fit on one line; the phone rules in market-mobile-layout.js read it */
const ONE_LINE_ATTR = 'data-mwi-one-line';

/** Where the block is tried, best first: the approved look, then lower, then smaller */
const PLACEMENTS = [false, true].flatMap((compact) =>
    [false, true].flatMap((low) => [false, true].map((reach) => ({ compact, low, reach })))
);

/** Elements that count as occupied space in the left header even though they have children */
const LEFT_HEADER_BLOCKS =
    '[class*="Header_communityBuffs"], [class*="QueuedActions_queuedActions"], #toolasha-equipment-mismatch';

/**
 * Classes whose arrival can take space the block reaches into: the game's two, and the "not equipped" pill
 * (by its text span; the pill itself carries only an id), which is the one thing of ours that can sit there
 */
const SPACE_TAKERS = ['Header_communityBuffs', 'QueuedActions_queuedActions', 'toolasha-equipment-mismatch-text'];

/**
 * The right edge of whatever the game (or anything else) draws in the left header.
 * Containers are skipped, since they stretch over the empty space being measured.
 * @param {Element|null|undefined} leftHeader - The game's left header
 * @param {{top: number, bottom: number}|null} [level] - Count only what reaches into these heights
 * @returns {number|null} Viewport x, or null when nothing there can be measured
 */
function occupiedRight(leftHeader, level = null) {
    let right = null;
    for (const node of leftHeader?.querySelectorAll('*') || []) {
        const hasText = [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim());
        if (node.children.length && !hasText && !node.matches(LEFT_HEADER_BLOCKS)) continue;
        const rect = node.getBoundingClientRect();
        if (level && (rect.bottom <= level.top || rect.top >= level.bottom)) continue;
        if (rect.width > 0 && rect.height > 0) right = Math.max(right ?? rect.right, rect.right);
    }
    return right;
}

class MarketOrderTotals {
    constructor() {
        this.unregisterWebSocket = null;
        this.unregisterObserver = null;
        this.unregisterReady = null;
        this.isInitialized = false;
        this.displayElement = null;
        this.renderedHtml = null;
        this.positionedInfo = null;
        this.headerObserver = null;
        this.observed = new Set();
        this.frame = null;
        this.unregisterObstacles = [];
        this.marketplaceClickHandler = (event) => {
            event.preventDefault();
            this.openMarketplace();
        };
    }

    /**
     * Initialize the market order totals feature
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('market_showOrderTotals')) {
            return;
        }

        this.isInitialized = true;

        // Setup data listeners for listing updates
        this.setupDataListeners();

        // Setup DOM observer for header
        this.setupObserver();
    }

    /**
     * Setup WebSocket listeners to detect listing changes
     */
    setupDataListeners() {
        const updateHandler = () => {
            this.updateDisplay();
        };

        dataManager.on('market_listings_updated', updateHandler);
        dataManager.on('character_initialized', updateHandler);

        this.unregisterWebSocket = () => {
            dataManager.off('market_listings_updated', updateHandler);
            dataManager.off('character_initialized', updateHandler);
        };
    }

    /**
     * Setup DOM observer for header area
     */
    setupObserver() {
        // 1. Watch for future additions (handles SPA navigation, page reloads)
        this.unregisterObserver = domObserver.onClass('MarketOrderTotals', 'Header_totalLevel', (totalLevelElem) => {
            this.injectDisplay(totalLevelElem);
        });

        // Something new in the left header can take the space the block reaches into
        this.unregisterObstacles = SPACE_TAKERS.map((className) =>
            domObserver.onClass('MarketOrderTotalsSpace', className, () => this.schedulePlacement())
        );

        // 2. Cover an element that already exists (handles late initialization). @run-at
        // document-start: a header rendered before the shared observer attaches to
        // document.body is invisible to the class watcher, so the catch-up waits for its
        // actual-ready signal (immediate if it is already attached).
        this.unregisterReady = domObserver.onReady('MarketOrderTotalsCatchUp', () => {
            const existingElem = document.querySelector('[class*="Header_totalLevel"]');
            if (existingElem) {
                this.injectDisplay(existingElem);
            }
        });
    }

    /**
     * Calculate market order totals from all listings
     * @returns {Object} Totals object with buyOrders, sellOrders, unclaimed
     */
    calculateTotals() {
        const listings = dataManager.getMarketListings();

        let buyOrders = 0;
        let sellOrders = 0;
        let unclaimed = 0;

        for (const listing of listings) {
            if (!listing) {
                continue;
            }

            // Unclaimed coins
            unclaimed += listing.unclaimedCoinCount || 0;

            // Skip cancelled or fully claimed listings
            if (
                listing.status === '/market_listing_status/cancelled' ||
                (listing.status === '/market_listing_status/filled' &&
                    (listing.unclaimedItemCount || 0) === 0 &&
                    (listing.unclaimedCoinCount || 0) === 0)
            ) {
                continue;
            }

            if (listing.isSell) {
                // Sell orders: Calculate expected proceeds after tax
                if (listing.status === '/market_listing_status/filled') {
                    continue;
                }

                const tax = listing.itemHrid === COWBELL_BAG_HRID ? 1 - COWBELL_BAG_TAX : 1 - MARKET_TAX;
                const remainingQuantity = Math.max(0, listing.orderQuantity - listing.filledQuantity);

                if (remainingQuantity > 0) {
                    sellOrders += remainingQuantity * Math.floor(listing.price * tax);
                }
            } else {
                // Buy orders: Prepaid coins locked in the order
                buyOrders += listing.coinsAvailable || 0;
            }
        }

        return {
            buyOrders,
            sellOrders,
            unclaimed,
        };
    }

    /**
     * Inject display element into header
     * @param {HTMLElement} totalLevelElem - Total level element
     */
    injectDisplay(totalLevelElem) {
        // Skip if already injected
        if (this.displayElement && document.body.contains(this.displayElement)) {
            return;
        }

        // A header the game redrew took the old block with it: let go of what was watched and styled there
        this.releaseHeader();
        ensureMarketMobileStyles();
        this.totalLevelElement = totalLevelElem;
        if (!this.resizeHandler) {
            this.resizeHandler = () => {
                this.fitHeaderWidth();
                this.schedulePlacement();
            };
            window.addEventListener('resize', this.resizeHandler);
        }

        // Create display container
        this.displayElement = document.createElement('div');
        this.displayElement.classList.add('mwi-market-order-totals');
        this.displayElement.style.cssText = `
            display: flex;
            flex-wrap: wrap;
            gap: 2px 12px;
            white-space: nowrap;
            font-size: 0.85em;
            color: #aaa;
            margin-top: 4px;
            padding: 2px 0;
        `;

        // Find the networth header (if it exists) and insert after it
        // Otherwise insert after total level
        const networthHeader = document.querySelector('.mwi-networth-header');
        if (networthHeader) {
            networthHeader.insertAdjacentElement('afterend', this.displayElement);
        } else {
            totalLevelElem.insertAdjacentElement('afterend', this.displayElement);
        }

        // Initial update
        this.updateDisplay();
    }

    /**
     * Update the display with current totals
     */
    updateDisplay() {
        if (!this.displayElement || !document.body.contains(this.displayElement)) {
            const headerElement = document.querySelector('[class*="Header_totalLevel"]');
            if (headerElement) {
                this.injectDisplay(headerElement);
            }

            if (!this.displayElement || !document.body.contains(this.displayElement)) {
                return;
            }
        }

        this.fitHeaderWidth();
        const totals = this.calculateTotals();

        // Check if we have no data yet (all zeros)
        const hasNoData = totals.buyOrders === 0 && totals.sellOrders === 0 && totals.unclaimed === 0;

        const html = hasNoData ? this.emptyMarkup() : this.totalsMarkup(totals);
        // Rewriting and re-measuring only when the text changes
        if (html === this.renderedHtml) return;
        this.renderedHtml = html;
        this.hasNoData = hasNoData;
        this.displayElement.innerHTML = html;

        const linkButton = this.displayElement.querySelector('.mwi-market-order-totals-link');
        if (linkButton) {
            linkButton.addEventListener('click', this.marketplaceClickHandler);
        }

        this.observeHeader();
        this.placeDisplay();
    }

    /**
     * The button shown when there is nothing to total.
     * @returns {string} HTML
     */
    emptyMarkup() {
        return `
                <button
                    type="button"
                    class="mwi-market-order-totals-link"
                    title="No market orders"
                    aria-label="No market orders"
                    style="background: none; border: none; padding: 0; cursor: pointer; display: flex; align-items: center;"
                >
                    ${this.getMarketplaceIcon()}
                </button>
            `;
    }

    /**
     * The three totals.
     * @param {{buyOrders: number, sellOrders: number, unclaimed: number}} totals - From calculateTotals
     * @returns {string} HTML
     */
    totalsMarkup(totals) {
        const colon = '<span class="mwi-market-order-totals-colon">:</span>';

        // Format values for display
        const boDisplay = `<span style="color: #ffd700;">${formatKMB(totals.buyOrders)}</span>`;
        const soDisplay = `<span style="color: #ffd700;">${formatKMB(totals.sellOrders)}</span>`;
        const unclaimedDisplay = `<span style="color: #ffd700;">${formatKMB(totals.unclaimed)}</span>`;

        return `
            <div style="display: flex; align-items: center; gap: 4px;" title="Buy Orders (coins locked in buy orders)">
                <span style="color: #888; font-weight: 500;">BO${colon}</span>
                ${boDisplay}
            </div>
            <div style="display: flex; align-items: center; gap: 4px;" title="Sell Orders (expected proceeds after tax)">
                <span style="color: #888; font-weight: 500;">SO${colon}</span>
                ${soDisplay}
            </div>
            <div style="display: flex; align-items: center; gap: 4px;" title="Unclaimed coins (waiting to be collected)">
                <span style="font-weight: 500;">💰${colon}</span>
                ${unclaimedDisplay}
            </div>
        `;
    }

    /**
     * Style the block as part of the header column: today's place under Gold.
     * @param {Object} [style] - Overrides
     */
    styleInColumn({ compact = false, wrap = true } = {}) {
        Object.assign(this.displayElement.style, {
            position: '',
            top: '',
            right: '',
            alignSelf: '',
            marginRight: '',
            flexDirection: '',
            alignItems: '',
            flexWrap: wrap ? 'wrap' : 'nowrap',
            gap: compact ? '2px 8px' : '2px 12px',
            fontSize: compact ? '0.72em' : '0.85em',
            lineHeight: '',
            marginTop: '4px',
            padding: '2px 0',
            justifyContent: this.hasNoData ? 'flex-end' : 'flex-start',
            width: this.hasNoData ? '100%' : '',
        });
        this.styleColons(compact);
    }

    /**
     * Style the block as the three-line column that floats beside the name column.
     * @param {boolean} compact - Smaller font, no colons
     */
    styleBeside(compact) {
        Object.assign(this.displayElement.style, {
            position: 'absolute',
            flexDirection: 'column',
            alignItems: 'flex-start',
            flexWrap: 'nowrap',
            gap: '0px',
            fontSize: compact ? '0.72em' : '0.85em',
            lineHeight: '1.15',
            marginTop: '0px',
            marginRight: '',
            alignSelf: '',
            padding: '0px',
            justifyContent: 'flex-start',
            width: 'max-content',
        });
        this.styleColons(compact);
    }

    /** @param {boolean} hidden - Whether the compact form drops the colons */
    styleColons(hidden) {
        for (const colon of this.displayElement.querySelectorAll('.mwi-market-order-totals-colon')) {
            colon.style.display = hidden ? 'none' : '';
        }
    }

    /**
     * Put the block in the best place that fits. Everything is measured with the block out of the
     * layout, so the answer does not depend on where it sat before.
     */
    placeDisplay() {
        const element = this.displayElement;
        if (!element?.isConnected) return;

        element.removeAttribute(ONE_LINE_ATTR);

        const info = element.parentElement;
        const characterInfo = info?.parentElement;
        const phone = typeof window.matchMedia === 'function' && window.matchMedia(MARKET_MOBILE_QUERY).matches;
        const inHeader = characterInfo?.matches('[class*="Header_characterInfo"]');
        if (phone && inHeader) {
            this.placeOnPhone(info, characterInfo);
            return;
        }
        if (phone || !inHeader) {
            this.releaseInfo();
            this.styleInColumn();
            return;
        }

        if (!this.positionedInfo) {
            this.positionedInfo = { node: info, position: info.style.position };
            info.style.position = 'relative';
        }
        this.styleBeside(false);

        const infoRect = info.getBoundingClientRect();
        const before = info.previousElementSibling?.getBoundingClientRect();
        const columnLeft = before?.width ? before.right + GAP : characterInfo.getBoundingClientRect().left;
        const rows = [...info.children]
            .filter((child) => child !== element)
            .map((child) => child.getBoundingClientRect())
            .filter((rect) => rect.width > 0 && rect.height > 0);
        if (!rows.length || infoRect.right - columnLeft <= 0) {
            this.releaseInfo();
            this.styleInColumn();
            return;
        }

        const avatar = characterInfo.querySelector('[class*="Header_avatar"]')?.getBoundingClientRect();
        // As low as the block may reach without making the header any taller
        const bottom = Math.max(avatar?.height || 0, ...rows.map((rect) => rect.bottom - infoRect.top));
        const totalLevel = info.querySelector('[class*="Header_totalLevel"]')?.getBoundingClientRect();
        const lowTop = totalLevel?.height ? totalLevel.top - infoRect.top : null;
        const occupied = occupiedRight(
            element.closest('[class*="Header_header"]')?.querySelector('[class*="Header_leftHeader"]')
        );
        const reachLeft = occupied === null ? null : occupied + GAP;

        for (const { compact, low, reach } of PLACEMENTS) {
            const top = low ? lowTop : 0;
            // Left-header content that runs under the right header narrows the column's own room too
            const limit = reach ? reachLeft : Math.max(columnLeft, reachLeft ?? columnLeft);
            if (top === null || limit === null) continue;

            this.styleBeside(compact);
            const { width, height } = element.getBoundingClientRect();
            if (!width || top + height > bottom) continue;

            const beside = rows.filter(
                (rect) => rect.top < infoRect.top + top + height && rect.bottom > infoRect.top + top
            );
            const edge = Math.min(infoRect.right, ...beside.map((rect) => rect.left));
            if (edge - GAP - width < limit) continue;

            element.style.top = `${top}px`;
            element.style.right = `${infoRect.right - edge + GAP}px`;
            return;
        }

        // Nothing beside the column fits: under Gold, on one line, which may run left into empty space.
        // Wrapping is left only for where even the compact line would cover something
        const room = infoRect.right - (reachLeft ?? columnLeft);
        const oneLineFits = (compact) => {
            this.styleInColumn({ compact, wrap: false });
            Object.assign(element.style, { position: 'absolute', width: 'max-content' });
            return element.getBoundingClientRect().width <= room;
        };
        const compact = !oneLineFits(false);
        const wrap = compact && !oneLineFits(true);
        this.releaseInfo();
        if (wrap && this.reachUnderAvatar(avatar, infoRect.right, reachLeft ?? columnLeft)) return;
        this.styleInColumn({ compact, wrap });
    }

    /**
     * Under Gold on a phone: one line reaching left past the column when that covers nothing, else wrapped.
     * The box itself stays as narrow as the header (the phone rules' max-width), so the line spills left
     * without widening the game's column or the page.
     * @param {HTMLElement} info - The game's info column
     * @param {HTMLElement} characterInfo - Its parent
     */
    placeOnPhone(info, characterInfo) {
        const element = this.displayElement;
        this.releaseInfo();
        // Without the header width the box could not be held to the column
        if (this.hasNoData || !element.style.getPropertyValue('--mwi-market-header-width')) {
            this.styleInColumn();
            return;
        }

        // Measured out of the flow and unclamped, so the answer does not depend on how it sat before
        element.setAttribute(ONE_LINE_ATTR, '');
        this.styleInColumn({ compact: true, wrap: false });
        Object.assign(element.style, { position: 'absolute', width: 'max-content', maxWidth: 'none' });
        const lineWidth = element.getBoundingClientRect().width;

        element.style.maxWidth = '';
        this.styleInColumn({ compact: true, wrap: false });

        // Measured as it will stand: one line instead of three moves the rest of the header too. A name or
        // a bar above or below the line is not in its way
        const line = element.getBoundingClientRect();
        const header = element.closest('[class*="Header_header"]');
        const occupied = occupiedRight(header?.querySelector('[class*="Header_leftHeader"]'), {
            top: line.top + LINE_SLACK,
            bottom: line.bottom - LINE_SLACK,
        });
        const before = info.previousElementSibling?.getBoundingClientRect();
        const limit = Math.max(
            occupied === null ? (header || characterInfo).getBoundingClientRect().left + GAP : occupied + GAP,
            before?.width ? before.right + GAP : -Infinity
        );
        if (lineWidth > 0 && line.right - lineWidth >= limit) return;

        element.removeAttribute(ONE_LINE_ATTR);
        this.styleInColumn();
    }

    /**
     * One line under Gold that runs right, under the avatar, for a column too narrow to hold it.
     * @param {DOMRect|undefined} avatar - The avatar's rectangle
     * @param {number} columnRight - The info column's right edge
     * @param {number} limit - The furthest left the line may start
     * @returns {boolean} Whether it was placed; full size is tried before compact
     */
    reachUnderAvatar(avatar, columnRight, limit) {
        const overhang = avatar?.width ? avatar.right - columnRight : 0;
        if (overhang <= 0) return false;

        return [false, true].some((compact) => {
            this.styleInColumn({ compact, wrap: false });
            Object.assign(this.displayElement.style, {
                alignSelf: 'flex-end',
                marginRight: `${-overhang}px`,
                width: 'max-content',
            });
            const rect = this.displayElement.getBoundingClientRect();
            // Never over the avatar, which has to stay clickable
            return rect.top >= avatar.bottom && rect.width <= avatar.right - limit;
        });
    }

    /** Give the game's info column its own positioning back */
    releaseInfo() {
        if (!this.positionedInfo) return;
        this.positionedInfo.node.style.position = this.positionedInfo.position;
        this.positionedInfo = null;
    }

    /** Watch the sizes the placement depends on; observing an element twice would report it again */
    observeHeader() {
        if (typeof ResizeObserver !== 'function' || !this.displayElement) return;
        const info = this.displayElement.parentElement;
        const header = this.displayElement.closest('[class*="Header_header"]');
        if (!info) return;
        this.headerObserver ||= new ResizeObserver(() => this.schedulePlacement());
        // The game replaces these (the queued actions box above all); let the old ones go
        for (const target of this.observed) {
            if (target.isConnected) continue;
            this.headerObserver.unobserve(target);
            this.observed.delete(target);
        }
        const targets = [
            info,
            info.parentElement,
            ...info.children,
            ...(header?.querySelectorAll('[class*="Header_leftHeader"], [class*="Header_myActions"]') || []),
            ...(header?.querySelectorAll(LEFT_HEADER_BLOCKS) || []),
        ];
        for (const target of targets) {
            if (!target || target === this.displayElement || this.observed.has(target)) continue;
            this.observed.add(target);
            this.headerObserver.observe(target);
        }
    }

    /** Place again on the next frame, once, however many changes asked for it */
    schedulePlacement() {
        if (this.frame !== null || !this.displayElement) return;
        this.frame = window.requestAnimationFrame(() => {
            this.frame = null;
            this.observeHeader();
            this.placeDisplay();
        });
    }

    /** Stop watching the header and undo what was set on the game's nodes */
    releaseHeader() {
        this.headerObserver?.disconnect();
        this.headerObserver = null;
        this.observed.clear();
        if (this.frame !== null) window.cancelAnimationFrame(this.frame);
        this.frame = null;
        this.releaseInfo();
        this.renderedHtml = null;
    }

    /** Limit mobile totals to the header's native width, not the totals' intrinsic width. */
    fitHeaderWidth() {
        if (!this.displayElement || !this.totalLevelElement?.isConnected) return;
        // Temporarily remove only our addition from layout before measuring. Otherwise
        // its unwrapped width feeds back into an intrinsically sized character header.
        const display = this.displayElement.style.display;
        this.displayElement.style.display = 'none';
        const width = this.totalLevelElement.getBoundingClientRect().width;
        this.displayElement.style.display = display;
        if (width > 0) this.displayElement.style.setProperty('--mwi-market-header-width', `${width}px`);
    }

    /**
     * Open the marketplace view
     */
    openMarketplace() {
        try {
            const navButtons = document.querySelectorAll('.NavigationBar_nav__3uuUl');
            const marketplaceButton = Array.from(navButtons).find((nav) => {
                const svg = nav.querySelector('svg[aria-label="navigationBar.marketplace"]');
                return svg !== null;
            });

            if (!marketplaceButton) {
                console.error('[MarketOrderTotals] Marketplace navbar button not found');
                return;
            }

            marketplaceButton.click();
        } catch (error) {
            console.error('[MarketOrderTotals] Failed to open marketplace:', error);
        }
    }

    /**
     * Build marketplace icon markup using navbar icon (fallback to emoji).
     * @returns {string} HTML string for icon
     */
    getMarketplaceIcon() {
        const navIcon = document.querySelector('svg[aria-label="navigationBar.marketplace"]');
        if (navIcon) {
            const clonedIcon = navIcon.cloneNode(true);
            clonedIcon.setAttribute('width', '16');
            clonedIcon.setAttribute('height', '16');
            clonedIcon.setAttribute('aria-hidden', 'true');
            return clonedIcon.outerHTML;
        }

        return '<span aria-hidden="true">🏪</span>';
    }

    /**
     * Clear all displays
     */
    clearDisplay() {
        if (this.displayElement) {
            this.displayElement.remove();
            this.displayElement = null;
        }
        if (this.resizeHandler) window.removeEventListener('resize', this.resizeHandler);
        this.resizeHandler = null;
        this.totalLevelElement = null;
        this.releaseHeader();
        releaseMarketMobileStyles();
    }

    /**
     * Disable the feature
     */
    disable() {
        try {
            if (this.unregisterWebSocket) {
                this.unregisterWebSocket();
                this.unregisterWebSocket = null;
            }

            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            if (this.unregisterReady) {
                this.unregisterReady();
                this.unregisterReady = null;
            }

            this.unregisterObstacles.forEach((unregister) => unregister());
            this.unregisterObstacles = [];

            this.clearDisplay();
            this.isInitialized = false;
        } catch (error) {
            console.error('[Market Order Totals] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const marketOrderTotals = new MarketOrderTotals();

export default marketOrderTotals;
