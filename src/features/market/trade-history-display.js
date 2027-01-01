/**
 * Trade History Display Module
 * Shows your last buy/sell prices in the marketplace panel
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import tradeHistory from './trade-history.js';
import { formatKMB3Digits, formatRelativeTime } from '../../utils/formatters.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { allowNavRowToWrap } from '../../utils/market-nav-row.js';
import { GAME } from '../../utils/selectors.js';

/**
 * Explain when a personal price was observed, while keeping legacy histories useful.
 * @param {'buy'|'sell'} side - Trade side
 * @param {number|null|undefined} observedAt - Observation timestamp
 * @param {number} [now] - Clock for deterministic callers/tests
 * @returns {string} Tooltip text
 */
export function tradePriceTitle(side, observedAt, now = Date.now()) {
    const label = side === 'sell' ? 'sell' : 'buy';
    const at = Number(observedAt);
    if (!(Number.isFinite(at) && at > 0)) return `Your last ${label} price`;
    return `Your last ${label} price — recorded ${formatRelativeTime(Math.max(0, now - at)).toLowerCase()} ago`;
}

// What both forms of the chip share. The nav row is the game's own and may also carry another
// script's bar; whatever squeezes the row, an item Toolasha put there must hold its size rather
// than wrap.
const CHIP_CSS = `
    margin-left: 12px;
    font-size: 0.85rem;
    color: #888;
    background: rgba(0,0,0,0.8);
    border-radius: 4px;
    white-space: nowrap;
    flex-shrink: 0;
`;

/** How old a kept order book may be and still color the prices of an item the page comes back to */
const KEPT_BOOK_MAX_AGE_MS = 5 * 60 * 1000;

/** One row is the default; the stacked form is two rows, labels and prices each in a column */
const FORM_CSS = {
    row: `
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        padding: 6px 12px;
        ${CHIP_CSS}
    `,
    stack: `
        display: inline-grid;
        grid-template-columns: auto auto;
        align-content: center;
        column-gap: 8px;
        line-height: 1.3;
        padding: 4px 10px;
        ${CHIP_CSS}
    `,
};

/**
 * Put the chip in one of its forms, on the same node.
 * @param {HTMLElement} chip - The chip
 * @param {{row: string, stack: string|null}} html - Markup of each form
 * @param {'row'|'stack'} form - Which one
 */
function applyForm(chip, html, form) {
    if (chip.dataset.mwiForm === form) return;
    chip.dataset.mwiForm = form;
    chip.style.cssText = FORM_CSS[form];
    chip.innerHTML = html[form];
}

/**
 * Has the chip wrapped below the row's first line? The line is judged from the other items, which
 * may be centered on it at different heights: it runs on while the next item starts above the
 * lowest bottom so far.
 * @param {HTMLElement} row - The nav row
 * @param {HTMLElement} chip - The chip
 * @returns {boolean}
 */
function isBelowFirstLine(row, chip) {
    let bottom = null;
    for (const el of row.children) {
        if (el === chip) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const { position } = getComputedStyle(el);
        if (position === 'absolute' || position === 'fixed') continue;
        if (bottom !== null && rect.top >= bottom - 0.5) break;
        bottom = bottom === null ? rect.bottom : Math.max(bottom, rect.bottom);
    }
    return bottom !== null && chip.getBoundingClientRect().top >= bottom - 0.5;
}

/**
 * What decides where the row wraps: its width and the number and widths of the other items. Heights
 * are left out, since the chip changing form changes those itself.
 * @param {HTMLElement} row - The nav row
 * @param {HTMLElement} chip - The chip
 * @returns {string}
 */
function fitSignature(row, chip) {
    const widths = Array.from(row.children)
        .filter((el) => el !== chip)
        .map((el) => Math.round(el.getBoundingClientRect().width));
    return `${Math.round(row.getBoundingClientRect().width)}|${widths.join(',')}`;
}

class TradeHistoryDisplay {
    constructor() {
        this.isActive = false;
        this.unregisterObserver = null;
        this.unregisterWebSocket = null;
        this.currentItemHrid = null;
        this.currentEnhancementLevel = 0;
        this.currentOrderBookData = null;
        // itemHrid -> { books, at }: the last push of each item, for when the page moves to one without a new push
        this.booksByItem = new Map();
        // Stops the watch on the item card
        this.unwatchItem = null;
        // Whether this page has shown an item card: a page without one is then a page still being drawn
        this.itemCardSeen = false;
        // Last history the chip drew, kept so the container watcher can redraw it without
        // waiting on a fresh order-book push. See setupObserver().
        this.currentHistory = null;
        // The prices and history the chip on screen was drawn from
        this.drawnFrom = null;
        this.isInitialized = false;
        this.needsPriceDataRetry = false; // Track if we need to retry due to missing price data
        this.unregisterSettingChange = null;
        this.unregisterAdopted = null;
        // The wait for the history to be read, while there is one; see redrawWhenHistoryLoaded()
        this.historyWait = null;
        // The watch that picks the chip's form, while a chip that can stack is on screen
        this.fit = null;
        // Row width and form last measured: the first guess for a redrawn chip, so it does not jump
        this.lastFit = null;
    }

    /**
     * Initialize the display system
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('market_tradeHistory')) {
            return;
        }

        this.isInitialized = true;
        this.setupWebSocketListener();
        this.setupObserver();
        this.setupItemWatch();
        this.setupSettingListener();
        // A sync pull can change the prices on screen with no order-book push to follow
        this.unregisterAdopted = tradeHistory.onAdopted?.(() => {
            if (this.currentOrderBookData) this.drawFor(this.currentOrderBookData);
        });
        this.isActive = true;
        // Switched on with an order book already open: nothing will push another until Refresh is pressed
        this.drawForOpenOrderBook();
    }

    /**
     * Draw the box for the order book that is already open, from the last push the data manager kept.
     * Needed when the feature starts (or restarts after being switched off) mid-session, since its own
     * listener only hears pushes that arrive after it is registered.
     * @returns {void}
     */
    drawForOpenOrderBook() {
        try {
            this.handleOrderBooks(dataManager.getLastOrderBooks(), dataManager.getLastOrderBooksAt?.());
        } catch (error) {
            console.error('[Trade History Display] Drawing for the open order book failed:', error);
        }
    }

    /**
     * Draw the open item again once the history has been read. The recorder loads beside this display (and has
     * not started at all when the feature was off at login), so an order book can come first; it draws no box,
     * and nothing pushes it again. One wait at a time: it draws whatever item is open when it ends, and nothing
     * if the display was switched off meanwhile.
     * @returns {Promise<void>}
     */
    async redrawWhenHistoryLoaded() {
        if (this.historyWait) return;
        const wait = (this.historyWait = {});
        try {
            await tradeHistory.initialize();
            if (this.historyWait !== wait) return;
            this.historyWait = null;
            if (tradeHistory.isReady() && this.currentOrderBookData) {
                this.drawFor(this.currentOrderBookData);
            }
        } catch (error) {
            if (this.historyWait === wait) this.historyWait = null;
            console.error('[Trade History Display] Drawing after the history load failed:', error);
        }
    }

    /**
     * The player's own last prices for one item, once the history has been read.
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level
     * @returns {Object|null} Null for never traded, and while the history is still being read
     */
    historyOf(itemHrid, enhancementLevel) {
        return tradeHistory.isReady() ? tradeHistory.getHistory(itemHrid, enhancementLevel) : null;
    }

    /**
     * The item the page shows, from its icon.
     * @returns {string|null} Item HRID, or null when no item is open or its icon names none
     */
    getPageItemHrid() {
        return itemHridFromIcon(
            document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM),
            dataManager.getInitClientData?.()?.itemDetailMap
        );
    }

    /**
     * Take one order-book push. It draws the box only for the item on the page: a late push of the item before is
     * kept and nothing more, and one that is ahead of the page is drawn when the page shows its item. A page item
     * that cannot be read leaves the push's own item to be drawn.
     * @param {Object} data - A `market_item_order_books_updated` payload
     * @param {number} [at] - When it arrived, for one that was kept
     * @returns {void}
     */
    handleOrderBooks(data, at = Date.now()) {
        const books = data?.marketItemOrderBooks;
        if (!books) return;
        if (books.itemHrid) this.booksByItem.set(books.itemHrid, { books, at });
        const pageItem = this.getPageItemHrid();
        if (pageItem && pageItem !== books.itemHrid) this.followPageItem();
        else this.drawFor(books);
    }

    /**
     * Bring the box to the item and level on the page: drawn from the last order book of that item, or taken down
     * until one comes where there is none or, for another item than before, only an old one. Nothing changes when the
     * page item cannot be read.
     * @returns {void}
     */
    followPageItem() {
        const pageItem = this.getPageItemHrid();
        if (!pageItem) return;
        const kept = this.booksByItem.get(pageItem);
        if (kept && (pageItem === this.currentItemHrid || Date.now() - kept.at <= KEPT_BOOK_MAX_AGE_MS)) {
            this.drawFor(kept.books);
            return;
        }
        this.currentItemHrid = null;
        this.currentEnhancementLevel = 0;
        this.currentOrderBookData = null;
        this.currentHistory = null;
        this.updateDisplay(null, null);
    }

    /**
     * Draw the box for one item's order book, at the level the page shows.
     * @param {Object} books - A push's `marketItemOrderBooks`
     * @returns {void}
     */
    drawFor(books) {
        // Store order book data for current item
        this.currentOrderBookData = books;

        // Extract item info from WebSocket data
        const itemHrid = books.itemHrid;

        // Get enhancement level from DOM
        const enhancementLevel = this.getCurrentEnhancementLevel();

        // Check if this is the same item
        if (itemHrid === this.currentItemHrid && enhancementLevel === this.currentEnhancementLevel) {
            // Re-render if display was removed by React, or if the top prices or the player's own last
            // price moved since it was drawn; otherwise skip
            if (
                !this.needsPriceDataRetry &&
                document.querySelector('.mwi-trade-history') &&
                this.drawnFrom === this.drawInputs(this.historyOf(itemHrid, enhancementLevel))
            ) {
                return;
            }
        }

        // Update tracking
        this.currentItemHrid = itemHrid;
        this.currentEnhancementLevel = enhancementLevel;

        // Get trade history for this item
        const history = this.historyOf(itemHrid, enhancementLevel);
        // Cached for setupObserver()'s redraw when the container reappears without a
        // fresh push.
        this.currentHistory = history;

        // Update display (pass null for panel since we don't use it)
        this.updateDisplay(null, history);

        // No history yet is not "never traded": draw again when it has been read
        if (!tradeHistory.isReady()) this.redrawWhenHistoryLoaded();
    }

    /**
     * Redraw the chip when the game replaces the nav row without a new order-book push — e.g.
     * switching marketplace tabs and back, or any other React re-render that swaps the
     * container. queue-length-estimator.js and market-depth-cap.js pair their WebSocket cache
     * with exactly this class watcher for the same reason; without it, this chip only ever came
     * back on the item's next price update, which can be arbitrarily far off for a quiet book.
     * @returns {void}
     */
    setupObserver() {
        this.unregisterObserver = domObserver.onClass(
            'trade-history-display',
            'MarketplacePanel_marketNavButtonContainer',
            () => this.redrawForPage()
        );
    }

    /**
     * Bring the box to the item on the page and put it back where a new row of buttons has none. A row that comes
     * before its item card gets nothing yet: the item may be another one, and the card brings the line with it.
     * @returns {void}
     */
    redrawForPage() {
        if (this.itemCardSeen && !document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM)) return;
        this.followPageItem();
        if (!this.currentItemHrid || !this.currentHistory) return;
        if (document.querySelector('.mwi-trade-history')) return;
        this.updateDisplay(null, this.currentHistory);
    }

    /**
     * Follow the page to another item or level. The game puts in a new item card for some moves, which the shared
     * observer hears of, and changes the icon and the level text inside the card it has for others, which takes an
     * observer on that card (see `watchItemChanges` in market-volume-stats.js).
     * @returns {void}
     */
    setupItemWatch() {
        let card = null;
        let shown = null;
        const check = () => {
            const use = card.querySelector('svg use');
            const href = use?.getAttribute('href') || use?.getAttribute('xlink:href');
            const now = `${href}|${card.querySelector('[class*="Item_enhancementLevel"]')?.textContent ?? ''}`;
            if (now === shown) return;
            shown = now;
            this.redrawForPage();
        };
        const inCard = new MutationObserver(check);
        const attach = () => {
            const current = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
            if (!current || current === card) return;
            inCard.disconnect();
            card = current;
            this.itemCardSeen = true;
            shown = null;
            // No attributeFilter: it never matches a namespaced attribute, which an icon's `xlink:href` can be
            inCard.observe(card, { subtree: true, childList: true, attributes: true, characterData: true });
            check();
        };
        const unregister = domObserver.onClass('trade-history-display-item', 'MarketplacePanel_currentItem', attach);
        this.unwatchItem = () => {
            unregister();
            inCard.disconnect();
        };
        attach();
    }

    /**
     * Setup setting change listener to refresh display when comparison mode changes
     */
    setupSettingListener() {
        this.unregisterSettingChange = config.onSettingChange('market_tradeHistoryComparisonMode', () => {
            // Refresh display if currently viewing an item
            if (this.currentItemHrid) {
                const history = this.historyOf(this.currentItemHrid, this.currentEnhancementLevel);
                this.currentHistory = history;
                this.updateDisplay(null, history);
            }
        });
    }

    /**
     * Setup WebSocket listener for order book updates
     */
    setupWebSocketListener() {
        const orderBookHandler = (data) => this.handleOrderBooks(data);

        dataManager.on('market_item_order_books_updated', orderBookHandler);

        // Store unregister function for cleanup
        this.unregisterWebSocket = () => {
            dataManager.off('market_item_order_books_updated', orderBookHandler);
        };
    }

    /**
     * Get current enhancement level being viewed in order book
     * @returns {number} Enhancement level (0 for non-equipment)
     */
    getCurrentEnhancementLevel() {
        // Check for enhancement level indicator in the current item display
        const currentItemElement = document.querySelector('[class*="MarketplacePanel_currentItem"]');
        if (currentItemElement) {
            const enhancementElement = currentItemElement.querySelector('[class*="Item_enhancementLevel"]');
            if (enhancementElement) {
                const match = enhancementElement.textContent.match(/\+(\d+)/);
                if (match) {
                    return parseInt(match[1], 10);
                }
            }
        }

        // Default to enhancement level 0 (non-equipment or base equipment)
        return 0;
    }

    /**
     * What the chip is drawn from, as one comparable value.
     * @param {Object|null} history - The player's own last prices for the item on screen
     * @returns {string}
     */
    drawInputs(history) {
        return JSON.stringify([this.extractCurrentPrices(null), history]);
    }

    /**
     * Update trade history display
     * @param {HTMLElement} panel - Current item panel (unused, kept for signature compatibility)
     * @param {Object|null} history - Trade history { buy, buyAt, sell, sellAt } or null
     */
    updateDisplay(panel, history) {
        // Remove existing display
        this.stopFit();
        const existing = document.querySelectorAll('.mwi-trade-history');
        existing.forEach((el) => el.remove());

        // Don't show anything if no history
        if (!history || (!history.buy && !history.sell)) {
            return;
        }

        // Get current top order prices from the DOM
        const currentPrices = this.extractCurrentPrices(panel);

        // Don't show display if we don't have current prices yet
        if (!currentPrices) {
            this.needsPriceDataRetry = true;
            return;
        }

        // Get comparison mode setting
        const comparisonMode = config.getSettingValue('market_tradeHistoryComparisonMode', 'instant');

        // Find the button container - it's outside the currentItem panel
        // Search in the entire document since button container is at a higher level
        const buttonContainer = document.querySelector('[class*="MarketplacePanel_marketNavButtonContainer"]');
        if (!buttonContainer) {
            return;
        }

        // Create history display
        const historyDiv = document.createElement('div');
        historyDiv.className = 'mwi-trade-history';

        // Build content
        const cell = (color, side, at, text) =>
            `<span style="color: ${color}; font-weight: 600;" title="${tradePriceTitle(side, at)}">${text}</span>`;
        const parts = [];
        const cells = [];
        parts.push(`<span style="color: #aaa; font-weight: 500;">Last:</span>`);

        if (history.buy) {
            const buyColor = this.getBuyColor(history.buy, currentPrices, comparisonMode);
            const price = formatKMB3Digits(history.buy);
            parts.push(cell(buyColor, 'buy', history.buyAt, `Buy ${price}`));
            cells.push(cell(buyColor, 'buy', history.buyAt, 'Last Buy'));
            cells.push(cell(buyColor, 'buy', history.buyAt, price));
        }

        if (history.buy && history.sell) {
            parts.push(`<span style="color: #555;">|</span>`);
        }

        if (history.sell) {
            const sellColor = this.getSellColor(history.sell, currentPrices, comparisonMode);
            const price = formatKMB3Digits(history.sell);
            parts.push(cell(sellColor, 'sell', history.sellAt, `Sell ${price}`));
            cells.push(cell(sellColor, 'sell', history.sellAt, 'Last Sell'));
            cells.push(cell(sellColor, 'sell', history.sellAt, price));
        }

        // Two rows need both prices; with one there is only ever the one row
        const html = { row: parts.join(''), stack: history.buy && history.sell ? cells.join('') : null };
        const rowWidth = Math.round(buttonContainer.getBoundingClientRect().width);
        const guessStacked = html.stack && this.lastFit?.form === 'stack' && this.lastFit.width === rowWidth;
        applyForm(historyDiv, html, guessStacked ? 'stack' : 'row');

        // Lets the row wrap rather than squeeze the game's own buttons; see market-nav-row.js.
        allowNavRowToWrap();
        // Append to button container
        buttonContainer.appendChild(historyDiv);
        if (html.stack) this.startFit(buttonContainer, historyDiv, html);

        this.drawnFrom = this.drawInputs(history);
        // Clear retry flag since we successfully displayed
        this.needsPriceDataRetry = false;
    }

    /**
     * Keep the chip in one row while it fits on the nav row's first line, two stacked rows while only
     * that fits, and one row where neither does. Measured on an animation frame after the draw and
     * whenever the row's width or other items change.
     * @param {HTMLElement} row - The nav row
     * @param {HTMLElement} chip - The chip just appended to it
     * @param {{row: string, stack: string}} html - Markup of each form
     * @returns {void}
     */
    startFit(row, chip, html) {
        if (typeof requestAnimationFrame !== 'function') return;
        const fit = { frame: null, signature: null, resize: null, mutation: null };
        this.fit = fit;

        const schedule = () => {
            if (this.fit !== fit || fit.frame !== null) return;
            fit.frame = requestAnimationFrame(() => {
                fit.frame = null;
                if (this.fit !== fit) return;
                // The game replaced the row, or something else removed the chip
                if (!row.isConnected || !chip.isConnected) {
                    this.stopFit();
                    return;
                }
                this.measureFit(fit, row, chip, html);
            });
        };
        const observeSizes = () => {
            if (!fit.resize) return;
            fit.resize.disconnect();
            fit.resize.observe(row);
            for (const el of row.children) {
                if (el !== chip) fit.resize.observe(el);
            }
        };

        if (typeof ResizeObserver === 'function') fit.resize = new ResizeObserver(schedule);
        if (typeof MutationObserver === 'function') {
            fit.mutation = new MutationObserver(() => {
                observeSizes();
                schedule();
            });
            fit.mutation.observe(row, { childList: true });
        }
        observeSizes();
        schedule();
    }

    /**
     * Try one row, then two, within one frame, so nothing in between is painted.
     * @param {Object} fit - The running watch
     * @param {HTMLElement} row - The nav row
     * @param {HTMLElement} chip - The chip
     * @param {{row: string, stack: string}} html - Markup of each form
     * @returns {void}
     */
    measureFit(fit, row, chip, html) {
        const width = Math.round(row.getBoundingClientRect().width);
        // Hidden or not laid out: nothing to judge
        if (width <= 0 || fitSignature(row, chip) === fit.signature) return;

        applyForm(chip, html, 'row');
        if (isBelowFirstLine(row, chip)) {
            applyForm(chip, html, 'stack');
            if (isBelowFirstLine(row, chip)) applyForm(chip, html, 'row');
        }

        this.lastFit = { width, form: chip.dataset.mwiForm };
        fit.signature = fitSignature(row, chip);
    }

    /**
     * Drop the watch on the nav row and any measure it queued.
     * @returns {void}
     */
    stopFit() {
        const fit = this.fit;
        if (!fit) return;
        this.fit = null;
        if (fit.frame !== null) cancelAnimationFrame(fit.frame);
        fit.resize?.disconnect();
        fit.mutation?.disconnect();
    }

    /**
     * Extract current top order prices from WebSocket order book data
     * @param {HTMLElement} panel - Current item panel (unused, kept for signature compatibility)
     * @returns {Object|null} { ask, bid } or null
     */
    extractCurrentPrices(_panel) {
        // Use WebSocket order book data instead of DOM scraping
        if (!this.currentOrderBookData || !this.currentOrderBookData.orderBooks) {
            return null;
        }

        // Get current enhancement level to find correct order book
        const enhancementLevel = this.getCurrentEnhancementLevel();

        // orderBooks is an array indexed by enhancement level
        const orderBook = this.currentOrderBookData.orderBooks[enhancementLevel];
        if (!orderBook) {
            return null;
        }

        // Extract top ask (lowest sell price) and top bid (highest buy price)
        const topAsk = orderBook.asks?.[0]?.price || null;
        const topBid = orderBook.bids?.[0]?.price || null;

        // Return partial data — at least one side must exist
        if (!topAsk && !topBid) {
            return null;
        }

        return {
            ask: topAsk,
            bid: topBid,
        };
    }

    /**
     * Get color for buy price based on comparison mode
     * @param {number} lastBuy - Your last buy price
     * @param {Object|null} currentPrices - Current market prices { ask, bid }
     * @param {string} comparisonMode - 'instant' or 'listing'
     * @returns {string} Color code
     */
    getBuyColor(lastBuy, currentPrices, _comparisonMode) {
        if (!currentPrices) {
            return '#888'; // Grey if no market data
        }

        // Both modes compare to ask (what you'd pay to buy)
        const comparePrice = currentPrices.ask;

        if (!comparePrice || comparePrice === -1) {
            return '#888'; // Grey if no market data
        }

        // Both instant and listing modes use same logic:
        // "If I buy now, would I pay more or less than last time?"
        if (comparePrice > lastBuy) {
            return config.COLOR_LOSS; // Red - would pay more now (market worse)
        } else if (comparePrice < lastBuy) {
            return config.COLOR_PROFIT; // Green - would pay less now (market better)
        }

        return '#888'; // Grey - same price
    }

    /**
     * Get color for sell price based on comparison mode
     * @param {number} lastSell - Your last sell price
     * @param {Object|null} currentPrices - Current market prices { ask, bid }
     * @param {string} comparisonMode - 'instant' or 'listing'
     * @returns {string} Color code
     */
    getSellColor(lastSell, currentPrices, comparisonMode) {
        if (!currentPrices) {
            return '#888'; // Grey if no market data
        }

        // Choose comparison price based on mode
        const comparePrice = comparisonMode === 'instant' ? currentPrices.bid : currentPrices.ask;

        if (!comparePrice || comparePrice === -1) {
            return '#888'; // Grey if no market data
        }

        // Both modes use same logic: "If I sell now, would I get more or less than last time?"
        if (comparePrice > lastSell) {
            return config.COLOR_PROFIT; // Green - would get more now (market better)
        } else if (comparePrice < lastSell) {
            return config.COLOR_LOSS; // Red - would get less now (market worse)
        }

        return '#888'; // Grey - same price
    }

    /**
     * Disable the display
     */
    disable() {
        try {
            if (this.unregisterSettingChange) {
                this.unregisterSettingChange();
                this.unregisterSettingChange = null;
            }

            this.unregisterAdopted?.();
            this.unregisterAdopted = null;

            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            if (this.unwatchItem) {
                this.unwatchItem();
                this.unwatchItem = null;
            }
            this.itemCardSeen = false;

            if (this.unregisterWebSocket) {
                this.unregisterWebSocket();
                this.unregisterWebSocket = null;
            }

            this.stopFit();
            this.lastFit = null;

            // Remove all displays
            document.querySelectorAll('.mwi-trade-history').forEach((el) => el.remove());

            this.isActive = false;
            this.currentItemHrid = null;
            this.currentEnhancementLevel = 0;
            this.currentOrderBookData = null;
            this.currentHistory = null;
            this.booksByItem.clear();
            this.historyWait = null;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Trade History Display] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const tradeHistoryDisplay = new TradeHistoryDisplay();

export default tradeHistoryDisplay;
