/**
 * Shop Token Values
 *
 * Marks each entry of the Dungeon, Labyrinth and Task shops with what one token is worth in it
 * (the market value of what it buys, after market tax, divided by its token cost), and stars the
 * best entry of each currency. An untradable cape has no market price: it shows the untradable-cape
 * setting's value with an asterisk and never takes the star.
 *
 * Nothing here ever clicks or buys. A badge is a node appended to a shop tile; disable() removes
 * every one and every listener.
 *
 * The tile selectors and the cost element's layout are read from the live game DOM and are the part
 * most likely to need a touch-up after a game update: ShopPanel_shopItems / ShopPanel_shopItem__
 * for the Dungeon shop, LabyrinthPanel_buyableGrid / LabyrinthPanel_item for the Labyrinth shop,
 * TasksPanel_buyableGrid / TasksPanel_item for the Task shop.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import marketAPI from '../../api/marketplace.js';
import { pricesMoved } from '../../utils/price-change.js';
import { formatKMB } from '../../utils/formatters.js';
import { CAPE_BASE_VALUE_SETTING } from '../../utils/untradable-cape.js';
import { DUNGEON_TOKEN_HRIDS } from '../../utils/token-valuation.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import {
    badgeSide,
    badgedCurrencies,
    bestLine,
    shopLineValues,
    LABYRINTH_TOKEN_HRID,
    TASK_TOKEN_HRID,
} from './shop-token-values-logic.js';

const SETTING = 'shopTokenValues';
const BADGE_CLASS = 'mwi-shop-token-value';
const OBSERVER_NAME = 'ShopTokenValues';
const CATCHUP_DELAY_MS = 500;
const REFRESH_DEBOUNCE_MS = 100;

// Settings that move a badge: the book side, how an Iron Cow values what a token buys, and what a base
// cape is assumed to be worth
const WATCHED_SETTINGS = [
    'profitCalc_pricingMode',
    'expectedValue_respectPricingMode',
    ...PATIENT_TICK_SETTING_KEYS,
    IRONCOW_VALUATION_SETTING,
    CAPE_BASE_VALUE_SETTING,
];

const DUNGEON_TILE_SELECTOR = '[class*="ShopPanel_shopItems"] [class*="ShopPanel_shopItem__"]';
const LABYRINTH_TILE_SELECTOR = '[class*="LabyrinthPanel_buyableGrid"] [class*="LabyrinthPanel_item__"]';
const TASK_TILE_SELECTOR = '[class*="TasksPanel_buyableGrid"] [class*="TasksPanel_item__"]';
const COST_SELECTOR = '[class*="costs"], [class*="cost"]';

/**
 * The item a shop tile sells, from its icon sprite (locale independent). The tile also draws the
 * currency icon in its cost line, so icons inside the cost element are skipped.
 *
 * @param {Element} tile - A shop tile
 * @param {Object} itemDetailMap - Game item map, to validate a sprite against
 * @returns {string|null} Item HRID, or null when no icon resolves
 */
function tileItemHrid(tile, itemDetailMap) {
    const resolve = (use) => {
        const href = use.getAttribute('href') || use.getAttribute('xlink:href');
        const slug = href?.split('#')[1];
        return slug && itemDetailMap[`/items/${slug}`] ? `/items/${slug}` : null;
    };
    const uses = [...tile.querySelectorAll('svg use')];
    const insideCost = (use) => {
        const cost = use.closest(COST_SELECTOR);
        return Boolean(cost) && cost !== tile;
    };
    // The item icon first; if every icon sits in a cost-looking element, the layout is not what was
    // assumed and the first resolvable icon is the best remaining guess
    for (const use of uses.filter((u) => !insideCost(u))) {
        const hrid = resolve(use);
        if (hrid) return hrid;
    }
    for (const use of uses) {
        const hrid = resolve(use);
        if (hrid) return hrid;
    }
    return null;
}

/**
 * The currency and the token count a Dungeon tile asks for, read from its cost line: the currency
 * from its icon sprite, the count from the digits (locale independent).
 *
 * @param {Element} tile - A Dungeon shop tile
 * @param {Object} itemDetailMap - Game item map
 * @returns {{currencyHrid: string|null, cost: number|null}}
 */
function tileCost(tile, itemDetailMap) {
    const costEl = tile.querySelector('[class*="ShopPanel_costs"]');
    if (!costEl) return { currencyHrid: null, cost: null };
    const match = (costEl.textContent || '').match(/\d[\d,.\s]*/);
    const cost = match ? Number(match[0].replace(/[^\d]/g, '')) : NaN;
    return { currencyHrid: itemHridFromIcon(costEl, itemDetailMap), cost: cost > 0 ? cost : null };
}

/**
 * Every whole number an element shows, Toolasha's own badge left out. Read one text node at a time:
 * the element's whole text runs neighbors together ("x10" beside "4" reads as 104).
 *
 * @param {Element} element - A shop tile, or the cost element inside one
 * @returns {Set<number>}
 */
function shownNumbers(element) {
    const numbers = new Set();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.parentElement?.closest(`.${BADGE_CLASS}`)) continue;
        for (const run of (node.nodeValue || '').match(/\d[\d,.]*/g) || []) {
            numbers.add(Number(run.replace(/[^\d]/g, '')));
        }
    }
    return numbers;
}

/**
 * Which of several lines selling one item a tile is, from the token cost it shows. A number is matched
 * whole, never as part of a longer one (a cost of 5 is not the 5 in 50), and the tile's own badge is
 * not read: the per-token figure drawn on the last refresh holds digits of its own. The cost element's
 * numbers are tried before the rest of the tile's.
 *
 * @param {Element} tile - A Labyrinth or Task shop tile
 * @param {Array<{cost: number}>} candidates - The lines selling the tile's item
 * @returns {Object|undefined} The line, or undefined when the tile shows none of the costs
 */
function lineForTileCost(tile, candidates) {
    const costEl = tile.querySelector(COST_SELECTOR);
    const sources = costEl && costEl !== tile ? [costEl, tile] : [tile];
    for (const source of sources) {
        const numbers = shownNumbers(source);
        const line = candidates.find((entry) => numbers.has(entry.cost));
        if (line) return line;
    }
    return undefined;
}

class ShopTokenValues {
    constructor() {
        this.unregisterHandlers = [];
        this.timer = null;
        this.isInitialized = false;
        this.priceHandler = null;
        this.calculatorHandler = null;
    }

    initialize() {
        if (!config.getSetting(SETTING) || this.isInitialized) return;
        this.isInitialized = true;

        // Tiles are added when a tab opens (partial class match: a tile or the grid that holds them)
        for (const className of [
            'ShopPanel_shopItem',
            'LabyrinthPanel_buyableGrid',
            'LabyrinthPanel_item__',
            'TasksPanel_buyableGrid',
            'TasksPanel_item__',
        ]) {
            this.unregisterHandlers.push(
                domObserver.onClass(`${OBSERVER_NAME}_${className}`, className, () => this.scheduleRefresh())
            );
        }
        // Content already on the page when the feature starts (document-start: wait for the observer)
        this.unregisterHandlers.push(
            domObserver.onReady(`${OBSERVER_NAME}_catchUp`, () => this.scheduleRefresh(CATCHUP_DELAY_MS))
        );

        // A price tick or a setting that moves the numbers redraws the badges
        // A burst that only re-confirmed prices already held moves no token value
        this.priceHandler = (change) => {
            if (pricesMoved(change)) this.scheduleRefresh();
        };
        marketAPI.on(this.priceHandler);
        // Task shop chests are worth what the expected-value calculator says, and it recomputes after a price
        // or setting change on its own schedule: redraw when it finishes, not only when the trigger fires
        this.calculatorHandler = () => this.scheduleRefresh();
        dataManager.on('expected_value_initialized', this.calculatorHandler);
        for (const key of WATCHED_SETTINGS) {
            this.unregisterHandlers.push(config.onSettingChange(key, () => this.scheduleRefresh()));
        }
        // A settings load (a sync pull, an import, a copy from another character) swaps the whole map
        // without firing the per-key channel
        if (typeof config.onSettingsLoaded === 'function') {
            const offLoaded = config.onSettingsLoaded(() => this.scheduleRefresh());
            if (typeof offLoaded === 'function') this.unregisterHandlers.push(offLoaded);
        }
    }

    disable() {
        this.isInitialized = false;
        clearTimeout(this.timer);
        this.timer = null;
        for (const unregister of this.unregisterHandlers) unregister();
        this.unregisterHandlers = [];
        if (this.priceHandler) {
            marketAPI.off(this.priceHandler);
            this.priceHandler = null;
        }
        if (this.calculatorHandler) {
            dataManager.off('expected_value_initialized', this.calculatorHandler);
            this.calculatorHandler = null;
        }
        document.querySelectorAll(`.${BADGE_CLASS}`).forEach((el) => el.remove());
    }

    scheduleRefresh(delay = REFRESH_DEBOUNCE_MS) {
        if (!this.isInitialized) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = null;
            this.refreshAll();
        }, delay);
    }

    refreshAll() {
        if (!this.isInitialized) return;
        const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap;
        if (!itemDetailMap) return;

        const dungeonTiles = [...document.querySelectorAll(DUNGEON_TILE_SELECTOR)];
        const labyrinthTiles = [...document.querySelectorAll(LABYRINTH_TILE_SELECTOR)];
        const taskTiles = [...document.querySelectorAll(TASK_TILE_SELECTOR)];
        if (dungeonTiles.length === 0 && labyrinthTiles.length === 0 && taskTiles.length === 0) return;

        // Every line of each currency, and its best: the shop's, not just the tiles on screen
        const side = badgeSide();
        const linesByCurrency = new Map();
        for (const currencyHrid of badgedCurrencies()) {
            const lines = shopLineValues(currencyHrid, side);
            linesByCurrency.set(currencyHrid, { lines, best: bestLine(lines) });
        }

        for (const tile of dungeonTiles) {
            const itemHrid = tileItemHrid(tile, itemDetailMap);
            const { currencyHrid, cost } = tileCost(tile, itemDetailMap);
            let match = null;
            for (const tokenHrid of DUNGEON_TOKEN_HRIDS) {
                if (currencyHrid && currencyHrid !== tokenHrid) continue;
                const { lines, best } = linesByCurrency.get(tokenHrid);
                const line = lines.find((entry) => entry.itemHrid === itemHrid && entry.cost === cost);
                if (line) {
                    match = { line, best };
                    break;
                }
            }
            this.renderTile(tile, match);
        }

        // A shop that offers one item more than once: the tile's own numbers say which line
        const renderGrid = (tiles, currencyHrid) => {
            const shop = linesByCurrency.get(currencyHrid);
            for (const tile of tiles) {
                const itemHrid = tileItemHrid(tile, itemDetailMap);
                const candidates = shop.lines.filter((entry) => entry.itemHrid === itemHrid);
                const line = candidates.length <= 1 ? candidates[0] : lineForTileCost(tile, candidates);
                this.renderTile(tile, line ? { line, best: shop.best } : null);
            }
        };
        renderGrid(labyrinthTiles, LABYRINTH_TOKEN_HRID);
        // The Task shop upgrade tiles share the grid but have no shop line, so they match nothing and stay bare
        renderGrid(taskTiles, TASK_TOKEN_HRID);
    }

    /**
     * @param {Element} tile - A shop tile
     * @param {{line: Object, best: {itemHrid: string, cost: number}|null}|null} match - Its shop line, or null
     */
    renderTile(tile, match) {
        const existing = tile.querySelector(`.${BADGE_CLASS}`);
        if (!match) {
            existing?.remove();
            return;
        }
        const { line, best } = match;

        const element = existing || document.createElement('div');
        if (!existing) {
            element.className = BADGE_CLASS;
            element.style.cssText = 'font-size: 0.7rem; text-align: center; margin-top: 2px; line-height: 1.3;';
            tile.appendChild(element);
        }

        const isBest = !line.assumed && best?.itemHrid === line.itemHrid && best?.cost === line.cost;
        const value = line.perToken > 0 ? formatKMB(line.perToken) : '—';
        element.textContent = `${isBest ? '★ ' : ''}${value}/token${line.assumed ? '*' : ''}`;
        element.style.color = isBest ? '#4ade80' : '#aaa';
        element.style.fontWeight = isBest ? '600' : '400';
        element.dataset.mwiBest = isBest ? 'true' : 'false';
        element.dataset.mwiAssumed = line.assumed ? 'true' : 'false';
        element.title = line.isContainer
            ? 'Worth what opening it yields (expected value of its drops), which beats its market price or has none' +
              `${line.partial ? ', a floor: some drops have no price and count as nothing' : ''}.` +
              `${isBest ? ' Best value for this token.' : ''}`
            : line.assumed
              ? line.assumedValue > 0
                  ? `Not on the market. Assumed worth ${formatKMB(line.assumedValue)} from the untradable-cape setting` +
                    `${line.partial ? ' (a floor: the base cape counts as nothing)' : ''}, never taxed and never marked best.`
                  : 'Not on the market, and the untradable-cape setting values the base cape at nothing. Never marked best.'
              : isBest
                ? `Best value for this token: market value of what it buys, after market tax, per token (${badgeSide()} price).`
                : `Market value of what it buys, after market tax, per token (${badgeSide()} price).`;
    }
}

const shopTokenValues = new ShopTokenValues();

export { ShopTokenValues, shopTokenValues };

export default {
    name: 'Shop Token Values',
    initialize: async () => {
        shopTokenValues.initialize();
    },
    cleanup: () => {
        shopTokenValues.disable();
    },
    disable: () => {
        shopTokenValues.disable();
    },
};
