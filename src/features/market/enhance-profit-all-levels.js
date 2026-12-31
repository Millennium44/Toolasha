/**
 * Enhance-to-sell profit on the "View All Enhancement Levels" marketplace view
 *
 * The summary table lists one row per level of an item with its best ask and best bid. This adds a
 * second line inside those two price cells:
 *
 * - Levels +1 to +20: `<profit/h>/h · <profit per item>` for enhancing the base item to that level
 *   yourself and selling at the cell's price (the ask to undercut, the bid to sell into). The figure
 *   comes from the same route candidates and the same route pick as the order-book column
 *   (enhance-profit-column.js), through the one shared `cellFigure`, so the same item, level and price
 *   show the same number in both places.
 * - The +0 row, ask cell only: what crafting the base item costs against the lowest ask, one step from
 *   its direct inputs and the best multi-step chain (Toolasha's craft-versus-buy production cost).
 *
 * The prices are the exact best ask and bid of the order-book message for the open item, never the
 * abbreviated text in the cell ("440K"). That text is only used to check the book still belongs to what
 * is on screen; when it does not agree, nothing is drawn for the cell rather than a figure for a price
 * the player is not looking at.
 *
 * Idea from MWI Hourly Rate Show (wangchyan, MIT).
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import marketAPI from '../../api/marketplace.js';
import { pricesMoved } from '../../utils/price-change.js';
import column, {
    ENHANCE_PROFIT_SETTING,
    cellFigure,
    buildBenchChip,
    BENCH_CHIP_CLASS,
    onPricingSettingChange,
} from './enhance-profit-column.js';
import { describeActionContextSource } from '../../utils/action-context.js';
import { getArtisanBonus } from '../../utils/artisan-bonus.js';
import { getProductionCostDetailed } from '../../utils/enhancement-pricing.js';
import { findProducingAction } from '../../utils/production-index.js';
import { getItemPrice, getPricingMode } from '../../utils/market-data.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { formatKMB } from '../../utils/formatters.js';
import { bindTapTitle, closeTapTitle } from '../../utils/tap-title.js';

export const ENHANCE_PROFIT_ALL_LEVELS_SETTING = 'market_enhanceProfitAllLevels';

const TABLE_SELECTOR = 'table[class*="MarketplacePanel_itemSummaryTable"]';
const LINES_CLASS = 'mwi-enh-all-lines';
const CHIP_HOST_SELECTOR = 'th[class*="MarketplacePanel_bestAskPrice"]';
const STAMP_ATTR = 'data-mwi-enh-all';
const REPAINT_DEBOUNCE_MS = 50;
const DASH = '—';
const NEUTRAL = '#888';

const SUFFIX = { '': 1, K: 1e3, M: 1e6, B: 1e9, T: 1e12, Q: 1e15 };

/**
 * Read an abbreviated price ("440K", "1.2M", "24.5M", "5,000") with the precision it was shown at, to
 * check an exact price against the cell it would be drawn in. Never a source of a figure.
 * @param {string} text - The cell's price text
 * @returns {{value: number, half: number}|null} The shown value and half of its last shown digit's unit
 *   (the rounding interval is value +/- half); null when it is not a price
 */
export function parseDisplayedPrice(text) {
    const match = String(text || '')
        .replace(/[\s,]/g, '')
        .match(/^(\d+)(?:\.(\d+))?([KMBTQ]?)$/i);
    if (!match) return null;
    const scale = SUFFIX[match[3].toUpperCase()];
    const value = parseFloat(`${match[1]}.${match[2] || '0'}`) * scale;
    if (!(value > 0)) return null;
    return { value, half: (scale * 10 ** -(match[2] || '').length) / 2 };
}

/**
 * Whether an exact price is the one a cell shows: it lies within the rounding interval of the shown text.
 * @param {number} exact - Price from the order book
 * @param {{value: number, half: number}|null} displayed - {@link parseDisplayedPrice} of the cell
 * @returns {boolean} true when the shown text could be this price rounded
 */
export function priceMatchesDisplay(exact, displayed) {
    if (!(exact > 0) || !displayed) return false;
    return Math.abs(exact - displayed.value) <= displayed.half * (1 + 1e-9);
}

/**
 * Cost of crafting one unit from its direct inputs, each bought at the market (never crafted), with
 * this character's Artisan bonus; the upgrade item is bought too.
 * @param {string} itemHrid - The item
 * @param {string} mode - Pricing mode ('ask'|'bid'|'average') for the inputs
 * @returns {{status: 'none'}|{status: 'unpriced', reason: string}|{status: 'ok', cost: number}} none when
 *   nothing crafts the item
 */
export function oneStepCraftCost(itemHrid, mode) {
    const producer = findProducingAction(itemHrid, { primaryOnly: true });
    if (!producer) return { status: 'none' };
    const { action, output } = producer;
    const artisan = getArtisanBonus(action.type) || 0;
    let total = 0;
    for (const input of action.inputItems || []) {
        if (input.itemHrid === '/items/coin') {
            total += input.count * (1 - artisan);
            continue;
        }
        const price = getItemPrice(input.itemHrid, { mode, side: 'buy' });
        if (!(price > 0)) return { status: 'unpriced', reason: 'An input has no market price' };
        total += price * input.count * (1 - artisan);
    }
    if (action.upgradeItemHrid) {
        const price = getItemPrice(action.upgradeItemHrid, { mode, side: 'buy' });
        if (!(price > 0)) return { status: 'unpriced', reason: 'The upgrade item has no market price' };
        total += price;
    }
    return { status: 'ok', cost: total / (output.count || 1) };
}

/**
 * Crafts in the best chain: the item's own, plus one for every input nothing prices (it is crafted) and
 * every upgrade item cheaper to craft than to buy, following the same rule as the production cost.
 * @param {string} itemHrid - The item
 * @param {string} mode - Pricing mode for the inputs
 * @param {Set<string>} [seen] - Items on the walk, to stop a recipe cycle
 * @returns {number} Number of crafts, 0 when nothing crafts the item
 */
export function countCraftSteps(itemHrid, mode, seen = new Set()) {
    if (seen.has(itemHrid)) return 0;
    const producer = findProducingAction(itemHrid, { primaryOnly: true });
    if (!producer) return 0;
    seen.add(itemHrid);
    const { action } = producer;
    let steps = 1;
    for (const input of action.inputItems || []) {
        if (input.itemHrid === '/items/coin') continue;
        if (!(getItemPrice(input.itemHrid, { mode, side: 'buy' }) > 0)) {
            steps += countCraftSteps(input.itemHrid, mode, seen);
        }
    }
    if (action.upgradeItemHrid) {
        const market = getItemPrice(action.upgradeItemHrid, { mode, side: 'buy' }) || 0;
        const craft = getProductionCostDetailed(action.upgradeItemHrid, mode, 'profit').cost;
        if (craft > 0 && (market === 0 || craft < market)) {
            steps += countCraftSteps(action.upgradeItemHrid, mode, seen);
        }
    }
    seen.delete(itemHrid);
    return steps;
}

/**
 * The lines for a +0 row's ask cell: crafting the base item against the lowest ask.
 * @param {string} itemHrid - The base item
 * @param {number} askPrice - Exact lowest ask
 * @returns {Array<{text: string, title: string, color: string}>} Empty when the item is not craftable
 */
export function craftLines(itemHrid, askPrice) {
    const mode = getPricingMode('profit', 'buy');
    const oneStep = oneStepCraftCost(itemHrid, mode);
    if (oneStep.status === 'none') return [];

    const colorFor = (cost) => (cost < askPrice ? config.COLOR_PROFIT : cost > askPrice ? config.COLOR_LOSS : NEUTRAL);
    const versus = (cost) =>
        `Lowest ask: ${formatKMB(askPrice, 2)}\n` +
        (cost < askPrice
            ? 'Crafting is cheaper than buying'
            : cost > askPrice
              ? 'Buying is cheaper than crafting'
              : '');

    // Teas change how many materials a craft takes, so the hover says whose were counted
    const producer = findProducingAction(itemHrid, { primaryOnly: true });
    const teas = describeActionContextSource(producer?.action?.type).teas;

    const lines = [];
    if (oneStep.status === 'ok') {
        lines.push({
            text: `craft ${formatKMB(oneStep.cost, 2)} (1 step)`,
            title: `Cost to craft from its direct inputs, bought, ${teas}\n${versus(oneStep.cost)}`,
            color: colorFor(oneStep.cost),
        });
    } else {
        lines.push({ text: `craft ${DASH}`, title: oneStep.reason, color: NEUTRAL });
    }

    const best = getProductionCostDetailed(itemHrid, mode, 'profit');
    const steps = countCraftSteps(itemHrid, mode);
    if (steps > 1) {
        if (best.partial || !(best.cost > 0)) {
            lines.push({
                text: `best ${DASH}`,
                title: 'An input in the craft chain has no market price',
                color: NEUTRAL,
            });
        } else {
            lines.push({
                text: `best ${formatKMB(best.cost, 2)} (${steps} steps)`,
                title: `Cost of the cheapest craft-or-buy chain, ${teas}\n${versus(best.cost)}`,
                color: colorFor(best.cost),
            });
        }
    }
    return lines;
}

/**
 * @param {Element} scope - Element holding an item sprite
 * @returns {string|null} Item hrid from the sprite (href or xlink:href), never from text
 */
function itemHridOf(scope) {
    const use = scope?.querySelector('use');
    const href = use?.href?.baseVal || use?.getAttribute?.('href') || use?.getAttribute?.('xlink:href');
    return href && href.includes('#') ? '/items/' + href.split('#')[1] : null;
}

/**
 * @param {Element} scope - Element that may hold an enhancement badge
 * @returns {number} Level from the badge, 0 without one
 */
function levelOf(scope) {
    const badge = scope?.querySelector('[class*="Item_enhancementLevel"]');
    const match = badge?.textContent.match(/\+(\d+)/);
    return match ? parseInt(match[1], 10) : 0;
}

class EnhanceProfitAllLevels {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        /** itemHrid -> marketItemOrderBooks payload */
        this.orderBooks = new Map();
        this._repaintTimer = null;
        this._tableObserver = null;
        this._observedTable = null;
    }

    shouldShow() {
        if (!config.getSetting(ENHANCE_PROFIT_SETTING) || !config.getSetting(ENHANCE_PROFIT_ALL_LEVELS_SETTING)) {
            return false;
        }
        if (config.getSetting('ironCow_enabled')) return false;
        return !isIronCowCharacter();
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting(ENHANCE_PROFIT_ALL_LEVELS_SETTING)) return;
        this.isInitialized = true;

        const bookHandler = (data) => {
            const books = data?.marketItemOrderBooks;
            if (!books?.itemHrid) return;
            this.orderBooks.set(books.itemHrid, books);
            this.scheduleRepaint();
        };
        dataManager.on('market_item_order_books_updated', bookHandler);
        // The data manager keeps the latest order-book push whether or not this feature was listening: a book
        // already open when the feature is switched on (or back on) draws now, not after the next push
        const lastBooks = dataManager.getLastOrderBooks?.();
        if (lastBooks) bookHandler(lastBooks);

        const priceHandler = (change) => {
            if (!pricesMoved(change)) return;
            this.scheduleRepaint();
        };
        marketAPI.on(priceHandler);
        const unsubscribePricing = onPricingSettingChange(() => this.scheduleRepaint());

        // The enhancing parameters move with gear, skill levels and drinks
        const paramsHandler = () => this.scheduleRepaint();
        const paramEvents = ['items_updated', 'skills_updated', 'consumables_updated'];
        paramEvents.forEach((event) => dataManager.on(event, paramsHandler));

        // The Y/P switch is shared with the order-book column: either one flips both views
        column.loadBench();
        const unsubscribeBench = column.onBenchChange(() => this.scheduleRepaint());

        const unregisterObserver = domObserver.onClass(
            'EnhanceProfitAllLevels',
            'MarketplacePanel_itemSummaryTable',
            () => this.repaint()
        );

        this.cleanupRegistry.registerCleanup(() => {
            dataManager.off('market_item_order_books_updated', bookHandler);
            marketAPI.off(priceHandler);
            unsubscribePricing();
            paramEvents.forEach((event) => dataManager.off(event, paramsHandler));
            unregisterObserver();
            unsubscribeBench();
            clearTimeout(this._repaintTimer);
            this._repaintTimer = null;
            this._disconnectTable();
        });

        this.repaint();
    }

    scheduleRepaint() {
        if (this._repaintTimer) return;
        this._repaintTimer = setTimeout(() => {
            this._repaintTimer = null;
            this.repaint();
        }, REPAINT_DEBOUNCE_MS);
    }

    repaint() {
        const tables = document.querySelectorAll(TABLE_SELECTOR);
        if (!this.shouldShow()) {
            tables.forEach((table) => this.removeFrom(table));
            this._disconnectTable();
            return;
        }
        tables.forEach((table) => this.processTable(table));
    }

    _watchTable(table) {
        if (this._observedTable === table) return;
        this._disconnectTable();
        if (typeof MutationObserver === 'undefined') return;
        this._tableObserver = new MutationObserver(() => this.scheduleRepaint());
        this._tableObserver.observe(table, { childList: true, subtree: true });
        this._observedTable = table;
    }

    _disconnectTable() {
        this._tableObserver?.disconnect();
        this._tableObserver = null;
        this._observedTable = null;
    }

    removeFrom(table) {
        table.querySelectorAll(`.${LINES_CLASS}, .${BENCH_CHIP_CLASS}`).forEach((el) => el.remove());
        table.removeAttribute(STAMP_ATTR);
    }

    /**
     * The lines one price cell gets, or null when it gets none.
     * @param {Element} cell - Ask or bid cell
     * @param {number|undefined} exact - The book's best price for the side
     * @param {Function} linesFor - (price) => lines
     */
    _cellPlan(cell, exact, linesFor) {
        if (!cell) return null;
        const shown = cell.querySelector('[class*="MarketplacePanel_price"]');
        if (!shown) return null; // an empty cell has no price: nothing to add
        const displayed = parseDisplayedPrice(shown.textContent);
        if (displayed === null) return null;
        if (!priceMatchesDisplay(exact, displayed)) {
            return [
                {
                    text: DASH,
                    title: 'The loaded order book does not match this price yet',
                    color: NEUTRAL,
                },
            ];
        }
        const lines = linesFor(exact);
        return lines.length ? lines : null;
    }

    /**
     * Plan every row of a table.
     * @param {Element} table - The summary table
     * @returns {Array<{row: Element, ask: Array|null, bid: Array|null}>} Lines per cell
     */
    _plan(table) {
        const plan = [];
        for (const row of table.querySelectorAll('tbody tr')) {
            const itemCell = row.querySelector('td[class*="MarketplacePanel_item"]');
            const askCell = row.querySelector('td[class*="MarketplacePanel_bestAskPrice"]');
            const bidCell = row.querySelector('td[class*="MarketplacePanel_bestBidPrice"]');
            const itemHrid = itemHridOf(itemCell);
            if (!itemHrid) continue;
            const level = levelOf(itemCell);
            const book = this.orderBooks.get(itemHrid)?.orderBooks?.[level];
            if (!book) continue;
            const details = dataManager.getItemDetails?.(itemHrid);

            if (level >= 1) {
                if (!details?.enhancementCosts?.length) continue;
                const quote = column.getQuote(itemHrid, level);
                const linesFor = (price) => {
                    const figure = cellFigure(quote, price);
                    if (!figure.picked) return [{ text: DASH, title: figure.title, color: figure.color }];
                    const { result } = figure.picked;
                    const net = `${result.profit > 0 ? '+' : ''}${formatKMB(result.profit, 2)}`;
                    const mark = quote.bench === 'pro' ? ' · P' : '';
                    return [{ text: `${figure.text}/h · ${net}${mark}`, title: figure.title, color: figure.color }];
                };
                plan.push({
                    enhanced: true,
                    row,
                    ask: this._cellPlan(askCell, book.asks?.[0]?.price, linesFor),
                    bid: this._cellPlan(bidCell, book.bids?.[0]?.price, linesFor),
                });
            } else {
                plan.push({
                    row,
                    ask: this._cellPlan(askCell, book.asks?.[0]?.price, (price) => craftLines(itemHrid, price)),
                    bid: null,
                });
            }
        }
        return plan;
    }

    processTable(table) {
        if (!table?.isConnected) return;
        if (!this.shouldShow()) {
            this.removeFrom(table);
            return;
        }
        this._watchTable(table);

        const plan = this._plan(table);
        const wantChip = plan.some(({ enhanced }) => enhanced);
        const stamp = JSON.stringify([column.bench, wantChip, plan.map(({ ask, bid }) => [ask, bid])]);
        const wanted = plan.reduce((n, { ask, bid }) => n + (ask ? 1 : 0) + (bid ? 1 : 0), 0);
        if (
            table.getAttribute(STAMP_ATTR) === stamp &&
            table.querySelectorAll(`.${LINES_CLASS}`).length === wanted &&
            table.querySelectorAll(`.${BENCH_CHIP_CLASS}`).length === (wantChip ? 1 : 0)
        ) {
            return;
        }

        // Taking our nodes out and putting them back is two mutations; the debounce folds them into one
        // more pass, which finds the stamp unchanged and stops.
        this.removeFrom(table);
        table.setAttribute(STAMP_ATTR, stamp);
        for (const { row, ask, bid } of plan) {
            this._draw(row.querySelector('td[class*="MarketplacePanel_bestAskPrice"]'), ask);
            this._draw(row.querySelector('td[class*="MarketplacePanel_bestBidPrice"]'), bid);
        }
        // The list has no header of its own for the switch: it goes in the Best Ask Price header
        const host = wantChip ? table.querySelector(CHIP_HOST_SELECTOR) : null;
        if (host) host.appendChild(buildBenchChip(column.bench, () => column.flipBench()));
    }

    _draw(cell, lines) {
        if (!cell || !lines) return;
        const wrapper = document.createElement('div');
        wrapper.className = LINES_CLASS;
        wrapper.style.whiteSpace = 'nowrap';
        wrapper.style.fontSize = '0.85em';
        for (const line of lines) {
            const el = document.createElement('div');
            el.textContent = line.text;
            el.title = line.title;
            el.style.color = line.color;
            bindTapTitle(el);
            wrapper.appendChild(el);
        }
        cell.appendChild(wrapper);
    }

    clearDisplays() {
        // Scoped to the summary tables: the order-book Profit/h headers carry the same chip class
        document.querySelectorAll(TABLE_SELECTOR).forEach((table) => this.removeFrom(table));
        document.querySelectorAll(`.${LINES_CLASS}`).forEach((el) => el.remove());
        document.querySelectorAll(`[${STAMP_ATTR}]`).forEach((el) => el.removeAttribute(STAMP_ATTR));
    }

    disable() {
        closeTapTitle();
        this.cleanupRegistry.cleanupAll();
        this.clearDisplays();
        this.orderBooks.clear();
        this.isInitialized = false;
    }

    cleanup() {
        this.disable();
    }
}

const enhanceProfitAllLevels = new EnhanceProfitAllLevels();

// Follow the checkboxes at once: off removes every line, on (re)starts the view
config.onSettingChange(ENHANCE_PROFIT_ALL_LEVELS_SETTING, (enabled) => {
    if (enabled) {
        enhanceProfitAllLevels.initialize();
    } else {
        enhanceProfitAllLevels.disable();
    }
});
// The parent switch also gates it
config.onSettingChange(ENHANCE_PROFIT_SETTING, () => {
    if (enhanceProfitAllLevels.isInitialized) enhanceProfitAllLevels.repaint();
});

export default enhanceProfitAllLevels;
