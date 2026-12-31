/**
 * Enhance-to-sell Profit/h column
 *
 * Adds a "Profit/h" column to both sides of the marketplace order book (the sell/ask table and the
 * buy/bid table) while an enhanced listing (+1 and up) is open. Each row answers: if I enhanced the
 * base item to this level myself and sold it at this row's price (an ask to undercut, or a bid to
 * sell into), what would I earn per hour of enhancing?
 *
 * - Revenue: the row's price after market tax, applied once.
 * - Cost and time: a route from +0 to the level, from the same calculator the enhancement tooltip
 *   uses (base item, materials × expected attempts, protection at some protect-from level,
 *   Philosopher's Mirror when it is cheaper), with this character's enhancing parameters.
 * - Route: every route that calculator weighs is held, and each row takes the one with the best
 *   profit per hour at that row's price. A dearer but faster route can win at a high price while the
 *   cheapest wins at a low one. When no route makes money at the price, the row shows the cheapest
 *   route (the least loss), never the slowest.
 *
 * The routes only depend on the item and level, so they are computed once per (item, level) and held
 * until market prices or the enhancing parameters change. Each row adds only its own revenue.
 *
 * Injection follows the order-book pattern of estimated-listing-age.js: the item comes from the
 * current-item sprite, the level from the enhancement badge, and the rows are matched to the
 * order book's asks (sell table) or bids (buy table) by position.
 *
 * Bid-side rates and per-price route choice follow MWI Hourly Rate Show (wangchyan, MIT).
 */

import { syncListingScroll, releaseListingScroll } from './market-mobile-layout.js';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import marketAPI from '../../api/marketplace.js';
import { pricesMoved } from '../../utils/price-change.js';
import { TESTER_SHOP_SETTING } from '../../utils/tester-shop.js';
import { enhancementRouteCandidates } from '../enhancement/tooltip-enhancement.js';
import { describeEnhancementSource, benchNote } from '../enhancement/enhancement-params-source.js';
import { PRO_BENCH_SETTING_KEYS } from '../enhancement/pro-sell-rate.js';
import { getEnhancingParams, getProRatesParams } from '../../utils/enhancement-config.js';
import { pricingStamp } from '../../utils/enhancement-input-pricing.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { formatKMB, formatWithSeparator, timeReadable } from '../../utils/formatters.js';
import { GAME } from '../../utils/selectors.js';
import { bindTapTitle, closeTapTitle } from '../../utils/tap-title.js';

export const ENHANCE_PROFIT_SETTING = 'market_enhanceProfitPerHour';

/**
 * Which bench the figures use: 'yours' (getEnhancingParams) or 'pro' (getProRatesParams). A view
 * switch for this browser only: the `toolasha_local_` prefix keeps it out of sync and backups.
 */
export const BENCH_STORAGE_KEY = 'toolasha_local_enhProfitBench';
export const BENCH_CHIP_CLASS = 'mwi-enh-bench-chip';

const HEADER_CLASS = 'mwi-enh-profit-header';
const CELL_CLASS = 'mwi-enh-profit-cell';
const STAMP_ATTR = 'data-mwi-enh-profit';

/** Order-book messages arrive one per level when an item opens; draw once after the run. */
const REPAINT_DEBOUNCE_MS = 50;

/** Held path quotes: a safety net beside the price/params invalidation. */
const QUOTE_TTL_MS = 5 * 60 * 1000;

const DASH = '—';

/**
 * The settings that move a route's input prices with no market message (the settings `pricingStamp` covers and the
 * profit context reads). The first is the Buy and Sell dropdowns.
 */
export const PRICING_SETTING_KEYS = Object.freeze([
    'profitCalc_pricingMode',
    ...PATIENT_TICK_SETTING_KEYS,
    'enhanceSim_baseItemCraftingCost',
    'untradableCapeBaseValue',
    'profitCalc_ironCowValuation',
    TESTER_SHOP_SETTING,
]);

/**
 * Run a callback when a setting that moves the input prices or the Pro bench changes. Held quotes need no clearing: their key
 * carries `pricingStamp`, so a redraw is enough.
 * @param {Function} callback
 * @returns {Function} Unsubscribe
 */
export function onPricingSettingChange(callback) {
    const unsubscribers = [...PRICING_SETTING_KEYS, ...PRO_BENCH_SETTING_KEYS].map((key) =>
        config.onSettingChange(key, () => callback())
    );
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe?.());
}

/**
 * Profit per hour of enhancing an item to a level and selling it at a given price.
 * @param {Object} params
 * @param {number} params.price - The row's price (an ask or a bid), before tax
 * @param {number} params.cost - Expected cost of reaching the level from +0, base item included
 * @param {number} params.hours - Expected enhancing hours to reach the level
 * @param {Function} [params.afterTax] - Tax rule, calculatePriceAfterTax by default
 * @returns {{revenue: number, profit: number, profitPerHour: number}|null} null when the inputs
 *   cannot produce a rate
 */
export function computeProfitPerHour({ price, cost, hours, afterTax = calculatePriceAfterTax }) {
    if (!(price > 0) || !Number.isFinite(cost) || !(cost > 0) || !(hours > 0)) return null;
    const revenue = afterTax(price);
    const profit = revenue - cost;
    return { revenue, profit, profitPerHour: profit / hours };
}

/**
 * Every priced route to a level, or why it cannot be quoted.
 * @param {string} itemHrid - Item being enhanced
 * @param {number} level - Target level
 * @param {Object} params - Enhancing parameters (getEnhancingParams())
 * @param {Function} [routesFn] - Route source, enhancementRouteCandidates by default
 * @returns {{ok: true, candidates: Array<Object>}|{ok: false, reason: string}} The routes
 */
export function buildLevelCandidates(itemHrid, level, params, routesFn = enhancementRouteCandidates) {
    if (!params) return { ok: false, reason: 'Enhancing stats are not known yet' };
    if (level > 20) return { ok: false, reason: `The enhancement calculator stops at +20` };

    let routes = null;
    try {
        routes = routesFn(itemHrid, level, params);
    } catch (error) {
        console.error('[EnhanceProfitColumn] Path calculation failed:', error);
        return { ok: false, reason: 'The enhancement path could not be calculated' };
    }

    if (!routes) return { ok: false, reason: 'No enhancement path for this item and level' };
    if (routes.pricesPartial) {
        return { ok: false, reason: 'The base item or an enhancing material has no market price' };
    }
    const candidates = (routes.candidates || []).filter(
        (route) => Number.isFinite(route.totalCost) && route.totalCost > 0 && route.hours > 0
    );
    if (candidates.length === 0) return { ok: false, reason: 'No enhancing route could be fully priced' };
    return { ok: true, candidates };
}

/**
 * The route to show at one sale price: the best profit per hour among the routes that make money, and
 * when none does, the cheapest (the least loss, which is what a slower route could only worsen).
 * @param {Array<Object>} candidates - Routes from {@link buildLevelCandidates}
 * @param {number} price - The row's price, before tax
 * @returns {{route: Object, result: Object}|null} null when the price or every route is unusable
 */
export function pickRoute(candidates, price) {
    let bestProfitable = null;
    let cheapest = null;
    for (const route of candidates) {
        const result = computeProfitPerHour({ price, cost: route.totalCost, hours: route.hours });
        if (!result) continue;
        const entry = { route, result };
        if (result.profit > 0) {
            if (
                !bestProfitable ||
                result.profitPerHour > bestProfitable.result.profitPerHour ||
                (result.profitPerHour === bestProfitable.result.profitPerHour &&
                    route.totalCost < bestProfitable.route.totalCost)
            ) {
                bestProfitable = entry;
            }
        }
        if (
            !cheapest ||
            route.totalCost < cheapest.route.totalCost ||
            (route.totalCost === cheapest.route.totalCost && route.hours < cheapest.route.hours)
        ) {
            cheapest = entry;
        }
    }
    return bestProfitable || cheapest;
}

/**
 * Items per hour on a route, with enough digits that a route of hundreds of hours does not read as 0.00.
 * @param {number} hours - Expected hours for one item
 * @returns {string} The rate
 */
function itemsPerHourText(hours) {
    const rate = 1 / hours;
    return rate >= 0.1 ? rate.toFixed(2) : rate.toPrecision(2);
}

/**
 * The tooltip for one row: the per-item figures behind the rate first, then the route.
 * @param {Object} route - The chosen route
 * @param {Object} result - {@link computeProfitPerHour}
 * @param {string|null} [bench=null] - benchNote() text when the figures use the pro bench
 * @param {number} [price] - The row's price before tax, which `result` came from
 * @param {boolean} [pro] - Whether the figures are the Pro bench's
 * @returns {string} Multi-line breakdown
 */
export function describeRow(route, result, bench = null, price = null, pro = Boolean(bench)) {
    const lines = [
        `Profit per item: ${result.profit > 0 ? '+' : ''}${formatKMB(result.profit, 2)}`,
        `Items per hour: ${itemsPerHourText(route.hours)}`,
        `Cost to make one: ${formatKMB(route.totalCost, 2)}`,
    ];
    if (price > 0) {
        lines.push(`Tax taken: ${formatKMB(price - result.revenue, 2)}`);
        lines.push(`Price: ${formatKMB(price, 2)} (${pro ? 'Pro' : 'Yours'})`);
    }
    if (result.profit < 0) lines.push('Each one loses coins, so a faster enhancer loses more per hour.');
    if (bench) lines.push(`Bench: ${bench}`);
    lines.push(
        `Revenue after tax: ${formatWithSeparator(Math.round(result.revenue))}`,
        `Expected time: ${timeReadable(route.hours * 3600)}`,
        `Expected attempts: ${formatWithSeparator(Math.round(route.attempts))}`,
        `Expected protections: ${formatWithSeparator(Math.round(route.protections))}`
    );
    if (route.kind === 'mirror') {
        lines.push(`Philosopher's Mirrors: ${Math.round(route.mirrors * 10) / 10}`);
        if (route.mirrorFromLevel) lines.push(`Mirror from: +${route.mirrorFromLevel} (switch level)`);
        const copies = Object.entries(route.copyProtectFroms || {}).map(
            ([level, from]) => `+${level} copies ${from > 0 ? `from +${from}` : 'never'}`
        );
        lines.push(`Protect from: ${copies.length > 0 ? copies.join(', ') : 'set per built level'}`);
    } else {
        lines.push(route.protectFrom > 0 ? `Protect from: +${route.protectFrom}` : 'Protect from: never');
    }
    if (route.expectedXp > 0 && route.hours > 0) {
        lines.push(`Exp/h: ${formatKMB(route.expectedXp / route.hours, 2)}`);
    }
    const routeNote =
        route.kind === 'mirror'
            ? `the Philosopher's Mirror plan${route.mirrorFromLevel ? ` switching at +${route.mirrorFromLevel}` : ''} (best profit per hour at this price)`
            : 'best route at this price';
    if (bench) {
        lines.push(`Pro bench; ${routeNote}`);
    } else {
        lines.push(`Your enhancing stats; ${routeNote}`);
    }
    return lines.join('\n');
}

/**
 * The figure one price gets, whether drawn in an order-book cell or in the "View All Enhancement
 * Levels" view's second line: both call this, so one item, level and price never show two numbers.
 * @param {Object} quote - {@link buildLevelCandidates} result for the level
 * @param {number} price - The ask or bid, before tax
 * @returns {{text: string, title: string, color: string, picked: {route: Object, result: Object}|null}}
 *   `picked` is null when the cell shows a dash
 */
export function cellFigure(quote, price) {
    if (!quote.ok) return { text: DASH, title: quote.reason, color: '#888', picked: null };
    const picked = pickRoute(quote.candidates, price);
    if (!picked) return { text: DASH, title: 'This row has no usable price', color: '#888', picked: null };
    const { route, result } = picked;
    return {
        text: formatKMB(result.profitPerHour, 2),
        title: describeRow(route, result, quote.benchNote || null, price, quote.bench === 'pro'),
        color: result.profitPerHour >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS,
        picked,
    };
}

/**
 * The hover text of a Y/P chip: what the current bench is and what a click does.
 * @param {'yours'|'pro'} bench - The bench in use
 * @returns {string} Title text
 */
export function benchChipTitle(bench) {
    if (bench === 'pro') {
        const pro = getProRatesParams();
        const detail = describeEnhancementSource(pro).detail || '';
        const whose = pro.proBench?.custom ? '' : " — a top-end enhancer's bench, not yours";
        return `Pro: ${detail.replace(/^Pro rates:\s*/, '')}${whose}. Click for yours.`;
    }
    const detail = describeEnhancementSource(getEnhancingParams()).detail;
    return `Yours: ${detail || 'your own enhancing stats'}. Click for Pro.`;
}

/**
 * The small Y/P switch: Y for the player's own stats, P (filled, warning color) for the pro bench.
 * @param {'yours'|'pro'} bench - The bench in use
 * @param {Function} onFlip - Called when the chip is pressed (click, Enter or Space)
 * @returns {HTMLElement} The chip
 */
export function buildBenchChip(bench, onFlip) {
    const isPro = bench === 'pro';
    const proColor = config.COLOR_TOOLTIP_WARNING || '#ffb020';
    const chip = document.createElement('span');
    chip.className = BENCH_CHIP_CLASS;
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');
    chip.dataset.bench = bench;
    chip.textContent = isPro ? 'P' : 'Y';
    chip.title = benchChipTitle(bench);
    chip.style.cssText =
        'cursor: pointer; margin-left: 4px; padding: 0 5px; border-radius: 8px; font-size: 0.8em; ' +
        'font-weight: 700; user-select: none; ' +
        (isPro
            ? `background: ${proColor}; color: #14181f; border: 1px solid ${proColor};`
            : 'background: rgba(255,255,255,0.10); color: inherit; border: 1px solid rgba(255,255,255,0.30);');
    chip.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onFlip();
    });
    chip.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();
        onFlip();
    });
    return chip;
}

class EnhanceProfitColumn {
    constructor() {
        this.isInitialized = false;
        this.cleanupRegistry = createCleanupRegistry();
        /** itemHrid -> marketItemOrderBooks payload (latest only per item) */
        this.orderBooks = new Map();
        /** `${itemHrid}|${level}` -> { quote, signature, at } */
        this.quoteCache = new Map();
        this._repaintTimer = null;
        this._containerObserver = null;
        this._observedContainer = null;
        /** Price column index seen last time a table had rows */
        this.lastPriceIndex = -1;
        /** 'yours' | 'pro': whose enhancing stats the figures use (this browser only) */
        this.bench = 'yours';
        this._benchLoad = null;
        this._benchTouched = false;
        this._benchListeners = new Set();
    }

    /**
     * Read the saved bench once. A press made before the read lands wins over the saved value.
     * @returns {Promise<void>} Settles when the saved choice has been applied
     */
    loadBench() {
        if (this._benchLoad) return this._benchLoad;
        this._benchLoad = (async () => {
            try {
                const saved = await storage.get(BENCH_STORAGE_KEY, 'settings', 'yours');
                if (this._benchTouched || (saved !== 'pro' && saved !== 'yours') || saved === this.bench) return;
                this.bench = saved;
                this._benchChanged();
            } catch (error) {
                console.error('[EnhanceProfitColumn] Could not read the saved bench:', error);
            }
        })();
        return this._benchLoad;
    }

    /**
     * Switch the bench, save it and redraw every view that follows it.
     * @param {'yours'|'pro'} next - The bench to use
     */
    setBench(next) {
        if ((next !== 'pro' && next !== 'yours') || next === this.bench) return;
        this.bench = next;
        this._benchTouched = true;
        this._persistBench(next);
        this._benchChanged();
    }

    flipBench() {
        this.setBench(this.bench === 'pro' ? 'yours' : 'pro');
    }

    async _persistBench(value) {
        try {
            await storage.set(BENCH_STORAGE_KEY, value, 'settings');
        } catch (error) {
            console.error('[EnhanceProfitColumn] Could not save the bench:', error);
        }
    }

    _benchChanged() {
        this.repaint();
        this._benchListeners.forEach((listener) => listener(this.bench));
    }

    /**
     * @param {Function} listener - Called with the new bench after it changes
     * @returns {Function} Unsubscribe
     */
    onBenchChange(listener) {
        this._benchListeners.add(listener);
        return () => this._benchListeners.delete(listener);
    }

    /** @returns {Object} Enhancing parameters for the bench in use */
    getBenchParams() {
        return this.bench === 'pro' ? getProRatesParams() : getEnhancingParams();
    }

    /** Whether the column should be shown at all for this character. */
    shouldShow() {
        if (!config.getSetting(ENHANCE_PROFIT_SETTING)) return false;
        if (config.getSetting('ironCow_enabled')) return false;
        return !isIronCowCharacter();
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting(ENHANCE_PROFIT_SETTING)) return;
        this.isInitialized = true;
        this.loadBench();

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
            // A burst that only re-confirmed prices already held moves no quote
            if (!pricesMoved(change)) return;
            this.quoteCache.clear();
            this.scheduleRepaint();
        };
        marketAPI.on(priceHandler);
        const unsubscribePricing = onPricingSettingChange(() => this.scheduleRepaint());

        // The enhancing parameters move with gear, skill levels and drinks
        const paramsHandler = () => this.scheduleRepaint();
        const paramEvents = ['items_updated', 'skills_updated', 'consumables_updated'];
        paramEvents.forEach((event) => dataManager.on(event, paramsHandler));

        const unregisterObserver = domObserver.onClass(
            'EnhanceProfitColumn',
            'MarketplacePanel_orderBooksContainer',
            (container) => this.processContainer(container)
        );

        this.cleanupRegistry.registerCleanup(() => {
            dataManager.off('market_item_order_books_updated', bookHandler);
            marketAPI.off(priceHandler);
            unsubscribePricing();
            paramEvents.forEach((event) => dataManager.off(event, paramsHandler));
            unregisterObserver();
            clearTimeout(this._repaintTimer);
            this._repaintTimer = null;
            this._disconnectContainer();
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
        document.querySelectorAll(GAME.MARKETPLACE_ORDER_BOOKS).forEach((c) => this.processContainer(c));
    }

    /**
     * Watch the order book for React redrawing its rows (a level switch, a refreshed book), so
     * the column follows without waiting for a websocket message.
     * @param {HTMLElement} container - Order book container
     */
    _watchContainer(container) {
        if (this._observedContainer === container) return;
        this._disconnectContainer();
        if (typeof MutationObserver === 'undefined') return;
        this._containerObserver = new MutationObserver(() => this.scheduleRepaint());
        this._containerObserver.observe(container, { childList: true, subtree: true });
        this._observedContainer = container;
    }

    _disconnectContainer() {
        this._containerObserver?.disconnect();
        this._containerObserver = null;
        this._observedContainer = null;
    }

    /**
     * @returns {string|null} Item open in the order book, from its icon sprite
     */
    getCurrentItemHrid() {
        const current = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        const use = current?.querySelector('use');
        const href = use?.href?.baseVal || use?.getAttribute?.('href') || use?.getAttribute?.('xlink:href');
        return href && href.includes('#') ? '/items/' + href.split('#')[1] : null;
    }

    /**
     * @returns {number} Enhancement level of the open listing (0 when none)
     */
    getCurrentEnhancementLevel() {
        const current = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        const badge = current?.querySelector('[class*="Item_enhancementLevel"]');
        const match = badge?.textContent.match(/\+(\d+)/);
        return match ? parseInt(match[1], 10) : 0;
    }

    /**
     * What a cached quote depends on besides the item and level.
     * @param {Object} params - Enhancing parameters
     * @returns {string} Signature
     */
    paramsSignature(params) {
        return JSON.stringify([
            dataManager.getCurrentCharacterId?.() ?? null,
            // The two benches can share every number below; the label and the choice tell them apart
            this.bench,
            params?.paramsSource ?? null,
            params?.enhancingLevel,
            params?.houseLevel,
            params?.toolBonus,
            params?.speedBonus,
            params?.guzzlingBonus,
            params?.blessedTeaBonus,
            params?.conservation,
            params?.epiphany,
            // Wisdom moves only the routes' expected exp (the Exp/h tooltip line)
            params?.experienceBonus,
            params?.teas,
            config.getSetting('enhanceSim_baseItemCraftingCost'),
            // The pricing modes, Iron Cow valuation, patient-buy tick and custom prices move every input
            // price without a market message to clear the held quotes
            pricingStamp(),
        ]);
    }

    /**
     * The priced routes (candidates) for one (item, level), computed once and held.
     * @param {string} itemHrid - Item
     * @param {number} level - Level
     * @returns {Object} {@link buildLevelCandidates} result
     */
    getQuote(itemHrid, level) {
        const params = this.getBenchParams();
        const signature = this.paramsSignature(params);
        const key = `${itemHrid}|${level}`;
        const held = this.quoteCache.get(key);
        if (held && held.signature === signature && Date.now() - held.at < QUOTE_TTL_MS) {
            return held.quote;
        }
        const quote = {
            ...buildLevelCandidates(itemHrid, level, params),
            bench: this.bench,
            benchNote: this.bench === 'pro' ? benchNote(params) : null,
        };
        this.quoteCache.set(key, { quote, signature, at: Date.now() });
        return quote;
    }

    /**
     * Remove the column from one table.
     * @param {Element} table - Order book table
     */
    removeFrom(table) {
        table.querySelectorAll(`.${HEADER_CLASS}, .${CELL_CLASS}`).forEach((el) => el.remove());
        table.removeAttribute(STAMP_ATTR);
        releaseListingScroll(table.parentElement || table);
    }

    /**
     * Draw (or take down) the column in one order-book container.
     * @param {HTMLElement} container - Order book container
     */
    processContainer(container) {
        if (!container?.isConnected) return;
        const tables = container.querySelectorAll('table');
        const sellTable = Array.from(tables).find((table) => this.isSellTable(table, container));

        const itemHrid = this.shouldShow() ? this.getCurrentItemHrid() : null;
        const level = itemHrid ? this.getCurrentEnhancementLevel() : 0;
        const book = itemHrid ? this.orderBooks.get(itemHrid)?.orderBooks?.[level] : null;
        const itemDetails = itemHrid ? dataManager.getItemDetails?.(itemHrid) : null;
        const enhanceable = Boolean(itemDetails?.enhancementCosts?.length);

        if (!this.shouldShow()) {
            tables.forEach((table) => this.removeFrom(table));
            this._disconnectContainer();
            return;
        }
        this._watchContainer(container);

        // Both sides, and only for an enhanced listing of an enhanceable item
        // Which side a table is hangs on finding the sell table; without it nothing is drawn
        const drawable = Boolean(sellTable && itemHrid && level >= 1 && enhanceable && book);
        tables.forEach((table) => {
            if (!drawable) {
                this.removeFrom(table);
                return;
            }
            const isSell = table === sellTable;
            this.drawColumn(table, itemHrid, level, (isSell ? book.asks : book.bids) || [], isSell ? 'ask' : 'bid');
        });
    }

    /**
     * @param {Element} table - A table in the container
     * @param {Element} container - The order book container
     * @returns {boolean} Whether it is the sell (ask) table
     */
    isSellTable(table, container) {
        const tableContainer = table.closest('[class*="orderBookTableContainer"]');
        if (tableContainer) return tableContainer === container.children[0];
        return container.querySelector('table') === table;
    }

    /**
     * Put the column into one order-book table, unless it is already there for this item, level and
     * set of rows.
     * @param {Element} table - The sell or the buy table
     * @param {string} itemHrid - Item
     * @param {number} level - Level
     * @param {Array<{price: number}>} listings - The book's asks (sell table) or bids (buy table) at
     *   this level, best first
     * @param {'ask'|'bid'} [side='ask'] - Which side the table is
     */
    drawColumn(table, itemHrid, level, listings, side = 'ask') {
        const asks = listings;
        const theadRow = table.querySelector('thead tr');
        const tbody = table.querySelector('tbody');
        if (!theadRow || !tbody) return;

        const rows = Array.from(tbody.querySelectorAll('tr'));
        const quote = this.getQuote(itemHrid, level);
        const askSignature = asks.map((ask) => ask?.price).join(',');
        const routesSignature = quote.ok
            ? JSON.stringify(
                  quote.candidates.map((c) => [
                      c.kind,
                      c.protectFrom,
                      c.totalCost,
                      c.hours,
                      c.expectedXp,
                      c.mirrorFromLevel,
                      c.attempts,
                      c.protections,
                      c.mirrors,
                  ])
              )
            : quote.reason;
        const stamp = `${this.bench}|${quote.benchNote}|${side}|${itemHrid}|${level}|${askSignature}|${routesSignature}`;
        const complete =
            table.getAttribute(STAMP_ATTR) === stamp &&
            theadRow.querySelectorAll(`.${HEADER_CLASS}`).length === 1 &&
            rows.every((row) => row.querySelectorAll(`.${CELL_CLASS}`).length === 1);
        if (complete) {
            syncListingScroll(table);
            return;
        }

        this.removeFrom(table);
        table.setAttribute(STAMP_ATTR, stamp);

        // Column position: right after the price column, as the game draws it
        const priceIndex = this.findPriceColumnIndex(table, theadRow);

        const header = document.createElement('th');
        header.className = HEADER_CLASS;
        header.textContent = 'Profit/h';
        header.title =
            'Profit per hour of enhancing the base item to this level yourself and selling it at this ' +
            `row's ${side === 'bid' ? 'bid' : 'ask'} (after tax), using ` +
            (this.bench === 'pro' ? "a pro enhancer's bench, not your stats" : 'your enhancing stats') +
            ' and the route with the best profit per hour at that price';
        header.style.whiteSpace = 'nowrap';
        header.appendChild(buildBenchChip(this.bench, () => this.flipBench()));
        insertAt(theadRow, header, priceIndex >= 0 ? priceIndex + 1 : -1);

        let index = 0;
        for (const row of rows) {
            const cell = document.createElement('td');
            cell.className = CELL_CLASS;
            cell.style.whiteSpace = 'nowrap';
            cell.style.fontSize = '0.9em';

            if (this.isSeparator(row)) {
                insertAt(row, cell, priceIndex >= 0 ? priceIndex + 1 : -1);
                continue;
            }

            const ask = index < asks.length ? asks[index] : null;
            index++;
            if (ask) {
                this.fillCell(cell, quote, ask.price);
                bindTapTitle(cell);
            }
            insertAt(row, cell, priceIndex >= 0 ? priceIndex + 1 : -1);
        }
        syncListingScroll(table);
    }

    /**
     * The price column's index in a table's rows, or -1 when the table has no data row.
     * @param {Element} table - An order book table
     * @returns {number} Index of the cell holding the price
     */
    priceIndexFromRows(table) {
        const rows = Array.from(table.querySelectorAll('tbody tr'));
        const firstDataRow = rows.find((row) => !this.isSeparator(row) && row.children.length > 1);
        const priceCell = firstDataRow?.querySelector('[class*="price"]')?.closest('td');
        return priceCell ? Array.prototype.indexOf.call(firstDataRow.children, priceCell) : -1;
    }

    /**
     * Where the price column is, found the same way whether or not the table has rows: from a
     * row's price cell, else from the other order-book table (same layout), else from the last
     * table that had rows, else just before the first column another feature appended. An empty
     * book used to append the header after those columns (after "~Age").
     * @param {Element} table - The sell table
     * @param {Element} theadRow - Its header row
     * @returns {number} Price column index, -1 when it cannot be placed
     */
    findPriceColumnIndex(table, theadRow) {
        const headerCount = theadRow.children.length;
        const usable = (index) => index >= 0 && index < headerCount;

        const own = this.priceIndexFromRows(table);
        if (usable(own)) {
            this.lastPriceIndex = own;
            return own;
        }

        const pricedHeader = Array.from(theadRow.children).findIndex(
            (th) => th.matches('[class*="price"]') || th.querySelector('[class*="price"]')
        );
        if (usable(pricedHeader)) return pricedHeader;

        const container = table.closest(GAME.MARKETPLACE_ORDER_BOOKS);
        for (const other of container?.querySelectorAll('table') || []) {
            if (other === table) continue;
            const index = this.priceIndexFromRows(other);
            if (usable(index)) {
                this.lastPriceIndex = index;
                return index;
            }
        }

        if (usable(this.lastPriceIndex)) return this.lastPriceIndex;

        const firstInjected = Array.from(theadRow.children).findIndex((th) =>
            Array.from(th.classList).some((name) => name.startsWith('mwi-'))
        );
        return firstInjected > 0 ? firstInjected - 1 : -1;
    }

    /**
     * @param {Element} row - A body row
     * @returns {boolean} Whether it is the game's "outside tradable range" grouping row
     */
    isSeparator(row) {
        return row.matches('[class*="MarketplacePanel_outsideRangeSeparator"]');
    }

    /**
     * Write one row's figure.
     * @param {HTMLElement} cell - The cell
     * @param {Object} quote - The level's quote
     * @param {number} askPrice - The row price (ask or bid)
     */
    fillCell(cell, quote, askPrice) {
        const figure = cellFigure(quote, askPrice);
        cell.textContent = figure.text;
        cell.title = figure.title;
        cell.style.color = figure.color;
    }

    clearDisplays() {
        document.querySelectorAll(`.${HEADER_CLASS}, .${CELL_CLASS}`).forEach((el) => el.remove());
        document.querySelectorAll(`[${STAMP_ATTR}]`).forEach((el) => el.removeAttribute(STAMP_ATTR));
        releaseListingScroll(document.documentElement);
    }

    disable() {
        closeTapTitle();
        this.cleanupRegistry.cleanupAll();
        this.clearDisplays();
        this.orderBooks.clear();
        this.quoteCache.clear();
        this._benchLoad = null;
        this._benchTouched = false;
        this.isInitialized = false;
    }

    cleanup() {
        this.disable();
    }
}

/**
 * Insert a child at an index, or append it when the index is unknown or past the end.
 * @param {Element} parent - Parent element
 * @param {Element} child - Element to insert
 * @param {number} index - Target index, -1 to append
 */
function insertAt(parent, child, index) {
    const reference = index >= 0 ? parent.children[index] || null : null;
    parent.insertBefore(child, reference);
}

const enhanceProfitColumn = new EnhanceProfitColumn();

// Follow the checkbox at once: off removes the column immediately
config.onSettingChange(ENHANCE_PROFIT_SETTING, (enabled) => {
    if (enabled) {
        enhanceProfitColumn.initialize();
    } else {
        enhanceProfitColumn.disable();
    }
});

export default enhanceProfitColumn;
