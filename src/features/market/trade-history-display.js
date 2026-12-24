/**
 * Trade History Display Module
 * Shows your last buy/sell prices in the marketplace panel
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import tradeHistory from './trade-history.js';
import { formatKMB3Digits, formatRelativeTime } from '../../utils/formatters.js';
import { allowNavRowToWrap } from '../../utils/market-nav-row.js';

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

class TradeHistoryDisplay {
    constructor() {
        this.isActive = false;
        this.unregisterObserver = null;
        this.unregisterWebSocket = null;
        this.currentItemHrid = null;
        this.currentEnhancementLevel = 0;
        this.currentOrderBookData = null;
        // Last history the chip drew, kept so the container watcher can redraw it without
        // waiting on a fresh order-book push. See setupObserver().
        this.currentHistory = null;
        // The prices and history the chip on screen was drawn from
        this.drawnFrom = null;
        this.isInitialized = false;
        this.needsPriceDataRetry = false; // Track if we need to retry due to missing price data
        this.unregisterSettingChange = null;
        // The wait for the history to be read, while there is one; see redrawWhenHistoryLoaded()
        this.historyWait = null;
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
        this.setupSettingListener();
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
            this.handleOrderBooks(dataManager.getLastOrderBooks());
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
                this.handleOrderBooks({ marketItemOrderBooks: this.currentOrderBookData });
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
     * Take one order-book push: remember which item is open and draw its box.
     * @param {Object} data - A `market_item_order_books_updated` payload
     * @returns {void}
     */
    handleOrderBooks(data) {
        if (!data?.marketItemOrderBooks) return;
        // Store order book data for current item
        this.currentOrderBookData = data.marketItemOrderBooks;

        // Extract item info from WebSocket data
        const itemHrid = data.marketItemOrderBooks.itemHrid;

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
            () => {
                if (!this.currentItemHrid || !this.currentHistory) return;
                if (document.querySelector('.mwi-trade-history')) return;
                this.updateDisplay(null, this.currentHistory);
            }
        );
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

        // The nav row is the game's own and may also carry another script's bar; whatever
        // squeezes the row, an item Toolasha put there must hold its size rather than wrap.
        historyDiv.style.cssText = `
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 8px;
            margin-left: 12px;
            font-size: 0.85rem;
            color: #888;
            padding: 6px 12px;
            background: rgba(0,0,0,0.8);
            border-radius: 4px;
            white-space: nowrap;
            flex-shrink: 0;
        `;

        // Build content
        const parts = [];
        parts.push(`<span style="color: #aaa; font-weight: 500;">Last:</span>`);

        if (history.buy) {
            const buyColor = this.getBuyColor(history.buy, currentPrices, comparisonMode);
            parts.push(
                `<span style="color: ${buyColor}; font-weight: 600;" title="${tradePriceTitle('buy', history.buyAt)}">Buy ${formatKMB3Digits(history.buy)}</span>`
            );
        }

        if (history.buy && history.sell) {
            parts.push(`<span style="color: #555;">|</span>`);
        }

        if (history.sell) {
            const sellColor = this.getSellColor(history.sell, currentPrices, comparisonMode);
            parts.push(
                `<span style="color: ${sellColor}; font-weight: 600;" title="${tradePriceTitle('sell', history.sellAt)}">Sell ${formatKMB3Digits(history.sell)}</span>`
            );
        }

        historyDiv.innerHTML = parts.join('');

        // Lets the row wrap rather than squeeze the game's own buttons; see market-nav-row.js.
        allowNavRowToWrap();
        // Append to button container
        buttonContainer.appendChild(historyDiv);

        this.drawnFrom = this.drawInputs(history);
        // Clear retry flag since we successfully displayed
        this.needsPriceDataRetry = false;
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

            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            if (this.unregisterWebSocket) {
                this.unregisterWebSocket();
                this.unregisterWebSocket = null;
            }

            // Remove all displays
            document.querySelectorAll('.mwi-trade-history').forEach((el) => el.remove());

            this.isActive = false;
            this.currentItemHrid = null;
            this.currentEnhancementLevel = 0;
            this.currentOrderBookData = null;
            this.currentHistory = null;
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
