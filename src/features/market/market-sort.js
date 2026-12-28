/**
 * Market Sort by Profitability
 * Adds ability to sort marketplace items by profit/hour or by alchemy profit
 *
 * ## The alchemy modes
 *
 * "What is this book worth if I buy it and transmute it?" is a marketplace
 * question, not an alchemy-panel one, so the two alchemy modes answer it on the
 * item grid. None of the arithmetic is here: every figure comes off
 * `alchemy-profit-calculator.js`, the same calculator the alchemy panel and the
 * Best Items table quote, asked once per alchemy action per item and the best
 * answer kept. That calculator already carries the success rate, the catalyst
 * choice, the tea costs and the coin fee, and re-deriving any of it here would
 * be a second opinion about the same number.
 *
 * The pricing is the player's own in every alchemy mode: the two alchemy-profit
 * modes quote the calculator under the profit pricing mode and patient ticks
 * (the Buy/Sell dropdowns), as the chain mode does, so the ranking is the one
 * the alchemy panel shows.
 *
 * The retransmute mode is the per-hour mode with one change: a transmute counts
 * at `retransmute-value.js`'s figure, the one the item tooltip and Best Items
 * show, which transmutes an output again where that beats selling it.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import marketAPI from '../../api/marketplace.js';
import { syncMarketFold } from './market-filter-fold.js';
import profitCalculator from './profit-calculator.js';
import alchemyProfitCalculator from './alchemy-profit-calculator.js';
import { calculateGatheringProfit } from '../actions/gathering-profit.js';
import { formatLargeNumber, formatKMB } from '../../utils/formatters.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import { decomposeChain, clearDecomposeChainCaches } from '../../utils/decompose-chain-value.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { CAPE_BASE_VALUE_SETTING } from '../../utils/untradable-cape.js';
import {
    GOLD_RATE_SETTING,
    describeRetransmutePolicy,
    retransmuteGoldRate,
    retransmuteClockPlan,
} from '../../utils/retransmute-value.js';
import { getCustomPriceVersion } from '../settings/custom-price-overrides.js';
import { isBetterGatheringSource } from '../../utils/gathering-source.js';

/**
 * The sort modes the button offers, in dropdown order.
 * `metric` is the field of an alchemy candidate a mode ranks by; production
 * profit has no candidates and leaves it null. `chain` marks the whole-chain
 * mode, whose figure comes from `selfUseDecomposeChain` rather than from a
 * single-action candidate. `retransmute` marks the mode whose transmutes count
 * their outputs transmuted again.
 */
export const SORT_MODES = [
    { value: 'profit', label: 'Profit', buttonLabel: 'Sort by Profit', metric: null },
    { value: 'alchemyProfit', label: 'Alchemy profit', buttonLabel: 'Sort by Alchemy', metric: 'profitPerAction' },
    {
        value: 'alchemyProfitPerHour',
        label: 'Alchemy profit/hr',
        buttonLabel: 'Sort by Alchemy/hr',
        metric: 'profitPerHour',
    },
    {
        value: 'alchemyRetransmutePerHour',
        label: 'Alchemy + retransmute/hr',
        buttonLabel: 'Sort by Retransmute/hr',
        metric: 'profitPerHour',
        retransmute: true,
    },
    {
        value: 'decomposeChainPerHour',
        label: 'Decompose chain/hr',
        buttonLabel: 'Sort by Chain/hr',
        metric: 'chainProfitPerHour',
        chain: true,
    },
];

const DEFAULT_SORT_MODE = 'profit';

/**
 * The three alchemy actions an item might go through, and how to price each.
 * Transmute takes no enhancement level — the item goes in as it is.
 */
const ALCHEMY_ACTIONS = [
    { action: 'coinify', method: 'calculateCoinifyProfit', withEnhancement: true },
    { action: 'decompose', method: 'calculateDecomposeProfit', withEnhancement: true },
    { action: 'transmute', method: 'calculateTransmuteProfit', withEnhancement: false },
];

const ALCHEMY_TOOLTIP =
    'Best alchemy action on this item, priced on your Buy and Sell sides (the Buy/Sell dropdowns) — includes ' +
    "catalyst cost if the engine's current catalyst setting uses one.";

const RETRANSMUTE_TOOLTIP =
    'Best alchemy action on this item per hour, where a transmute counts outputs transmuted again when that beats ' +
    'both selling them and your gold rate, the extra time counted in the hour. Priced on your Buy and Sell sides. ' +
    'A leading ≥ marks a figure with some output left out for want of a real sell order. Not capped by market volume.';

const NO_GOLD_RATE_NOTE =
    'You have no gold rate set, so retransmuting is not counted and this ranks the same as Alchemy profit/hr. ' +
    'Set "Your gold rate (gold/hr)" in Settings.';

const CHAIN_TOOLTIP =
    'Buy the item, decompose it, decompose the gear that yields, and so on down to items that cannot be ' +
    'decomposed, then sell what is left after market tax. Follows the Buy/Sell pricing settings: Instant buys at the ' +
    'ask and sells at the bid, Patient buys at the bid and sells at the ask (one tick better with +1 / −1). ' +
    'Ranked by gold per hour of alchemy time across the whole chain; each step uses the catalyst and tea setup ' +
    'that is best for the chain per hour, skipping setups that need an item with no real order to buy from. ' +
    'Outputs with no real order to sell into (estimated prices) are not sold: they count at zero and mark the ' +
    'figure a lower bound (≥).';

/**
 * The explanation for a mode's figure.
 * @param {string} value - Mode id
 * @returns {string} Tooltip text
 */
/**
 * The item a market tile shows, from its icon. Both attribute spellings: many item icons carry only
 * `xlink:href`, and a tile read as no item was left unranked and lost its place on reset.
 * @param {Element} tile - Market item tile
 * @returns {string|null} Item hrid, or null when the icon cannot be read
 */
function tileItemHrid(tile) {
    const use = tile.querySelector('use');
    const href = use?.getAttribute('href') || use?.getAttribute('xlink:href') || '';
    const name = href.split('#')[1];
    return name ? `/items/${name}` : null;
}

function modeTooltipText(value) {
    const mode = getSortMode(value);
    if (mode.retransmute) {
        return retransmuteGoldRate() > 0 ? RETRANSMUTE_TOOLTIP : `${NO_GOLD_RATE_NOTE}\n${RETRANSMUTE_TOOLTIP}`;
    }
    return mode.chain ? CHAIN_TOOLTIP : ALCHEMY_TOOLTIP;
}

/**
 * Look up a sort mode descriptor, falling back to the default for anything unknown.
 * @param {string} value - Mode id
 * @returns {Object} The mode descriptor
 */
export function getSortMode(value) {
    return SORT_MODES.find((mode) => mode.value === value) || SORT_MODES[0];
}

/**
 * Whether a mode is one of the alchemy modes.
 * @param {string} value - Mode id
 * @returns {boolean} True when the mode ranks by alchemy profit
 */
export function isAlchemyMode(value) {
    return getSortMode(value).metric !== null;
}

/** How long the sort computes before handing the browser a frame */
const SORT_SLICE_MS = 10;

const GATHERING_ACTION_TYPES = ['/action_types/foraging', '/action_types/woodcutting', '/action_types/milking'];

/** @type {WeakMap<Object, Map<string, string>>} actionDetailMap → drop item → the gathering action that yields the most of it */
const gatheringActionIndexes = new WeakMap();

/**
 * Which gathering action yields the most of each item (see gathering-source.js; map order settles ties). One pass per map object instead of
 * a scan of every action for every tile that is not craftable.
 * @param {Object} actionDetailMap - `initClientData.actionDetailMap`
 * @returns {Map<string, string>} item hrid → action hrid
 */
function gatheringActionIndex(actionDetailMap) {
    let index = gatheringActionIndexes.get(actionDetailMap);
    if (index) return index;
    index = new Map();
    for (const [actionHrid, action] of Object.entries(actionDetailMap)) {
        if (!GATHERING_ACTION_TYPES.includes(action.type) || !action.dropTable) continue;
        for (const drop of action.dropTable) {
            const held = index.get(drop.itemHrid);
            if (!held || isBetterGatheringSource(actionDetailMap[held], action, drop.itemHrid)) {
                index.set(drop.itemHrid, actionHrid);
            }
        }
    }
    gatheringActionIndexes.set(actionDetailMap, index);
    return index;
}

class MarketSort {
    constructor() {
        this.isActive = false;
        this.unregisterHandlers = [];
        this.isInitialized = false;

        // Profit cache for current session (cleared on navigation)
        this.profitCache = new Map();
        this.cacheRevision = 0;

        // Alchemy candidates per item, keyed by item hrid. One entry holds every
        // alchemy action that priced, so both alchemy modes read the same
        // computation and switching mode costs nothing.
        this.alchemyCache = new Map();

        // The market fetch the alchemy cache was computed against; a newer one
        // invalidates it, because every figure in it is a price.
        this.alchemyCacheStamp = null;

        // The custom-price version the caches were filled under (null before the first sort)
        this.customPriceVersion = null;

        // Original order storage (item HRIDs in original order)
        this.originalOrder = [];

        // Sort state
        this.sortDirection = 'desc'; // 'desc' = highest profit first
        this.sortMode = DEFAULT_SORT_MODE;
        this.isSorting = false;
        this.hasSorted = false;
        // Whether `originalOrder` holds the grid's own order. Separate from
        // `hasSorted` because changing mode restarts the direction toggle
        // without giving back the order the game shipped.
        this.hasCapturedOrder = false;
        this.sortButton = null;
        this.modeSelect = null;
    }

    /**
     * The idle label for the sort button under the current mode.
     * @param {boolean} [withArrow=false] - Whether to append the direction arrow
     * @returns {string} Button text
     */
    sortButtonLabel(withArrow = false) {
        const label = getSortMode(this.sortMode).buttonLabel;
        if (!withArrow) return label;
        return `${label} ${this.sortDirection === 'desc' ? '▼' : '▲'}`;
    }

    /**
     * Put the sort button back to its un-sorted label.
     * @returns {void}
     */
    resetSortButtonLabel() {
        if (this.sortButton) {
            this.sortButton.textContent = this.sortButtonLabel();
        }
    }

    /**
     * Forget every cached figure — for a tab change, a navigation or a mode change.
     * @returns {void}
     */
    clearCaches() {
        this.cacheRevision += 1;
        this.profitCache.clear();
        this.alchemyCache.clear();
        clearDecomposeChainCaches();
        this.alchemyCacheStamp = null;
    }

    /**
     * Initialize market sort
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('marketSort')) {
            return;
        }

        this.isInitialized = true;
        this.sortMode = getSortMode(config.getSettingValue('marketSort_mode', DEFAULT_SORT_MODE)).value;

        const onMarketPriceUpdate = () => this.clearCaches();
        marketAPI.on(onMarketPriceUpdate);
        this.unregisterHandlers.push(() => marketAPI.off(onMarketPriceUpdate));
        // Cowbells inside a decompose chain's bonus crates are valued by this setting
        const unsubscribeCowbells = config.onSettingChange?.('expectedValue_includeCowbells', onMarketPriceUpdate);
        if (typeof unsubscribeCowbells === 'function') this.unregisterHandlers.push(unsubscribeCowbells);
        // The chain follows the Buy/Sell pricing dropdowns, so a change to either side re-prices it
        // An Iron Cow valuation or an untradable cape's base value moves the figures the same way. A custom price
        // has no change event: invalidateOnPriceRefresh notices its version counter on the next sort.
        for (const key of [
            'profitCalc_pricingMode',
            ...PATIENT_TICK_SETTING_KEYS,
            IRONCOW_VALUATION_SETTING,
            CAPE_BASE_VALUE_SETTING,
        ]) {
            const unsubscribe = config.onSettingChange?.(key, () => this.handlePricingChange());
            if (typeof unsubscribe === 'function') this.unregisterHandlers.push(unsubscribe);
        }

        // The gold rate prices the time of every extra transmute, so it moves the retransmute mode alone
        const unsubscribeGoldRate = config.onSettingChange?.(GOLD_RATE_SETTING, () => this.handleGoldRateChange());
        if (typeof unsubscribeGoldRate === 'function') this.unregisterHandlers.push(unsubscribeGoldRate);

        // Register DOM observers for marketplace panel
        this.registerDOMObservers();

        this.isActive = true;
    }

    /**
     * Register DOM observers for marketplace panel
     */
    registerDOMObservers() {
        // Watch for marketplace panel appearing
        const unregister = domObserver.onClass(
            'market-sort-container',
            'MarketplacePanel_itemFilterContainer',
            (filterContainer) => {
                this.injectSortUI(filterContainer);
            }
        );

        this.unregisterHandlers.push(unregister);

        // Watch for tab changes within marketplace (items container gets replaced)
        const unregisterItems = domObserver.onClass('market-sort-items', 'MarketplacePanel_marketItems', () => {
            // Items container appeared/changed - reset sort state
            this.clearCaches();
            this.originalOrder = [];
            this.hasSorted = false;
            this.hasCapturedOrder = false;
            this.sortDirection = 'desc';
            this.resetSortButtonLabel();
            // Remove profit indicators from any stale elements
            document.querySelectorAll('.toolasha-profit-indicator').forEach((el) => el.remove());
        });

        this.unregisterHandlers.push(unregisterItems);

        // Cover a marketplace that is already open. @run-at document-start: a container
        // rendered before the shared observer attaches to document.body is invisible to the
        // class watcher, so the catch-up waits for its actual-ready signal (immediate if
        // it is already attached).
        this.unregisterHandlers.push(
            domObserver.onReady('market-sort-catch-up', () => {
                const existingFilterContainer = document.querySelector(
                    'div[class*="MarketplacePanel_itemFilterContainer"]'
                );
                if (existingFilterContainer) {
                    this.injectSortUI(existingFilterContainer);
                }
            })
        );
    }

    /**
     * Inject sort UI into marketplace panel
     * @param {HTMLElement} filterContainer - Filter container element
     */
    injectSortUI(filterContainer) {
        // Check if already injected
        if (document.querySelector('#toolasha-market-sort')) {
            // The game may have remounted the container under a row that survived
            syncMarketFold(filterContainer);
            return;
        }

        // Create sort container
        const sortDiv = document.createElement('div');
        sortDiv.id = 'toolasha-market-sort';
        sortDiv.style.cssText =
            'display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; align-items: center; min-width: 0; max-width: 100%;';

        // Create the mode dropdown
        const modeSelect = document.createElement('select');
        modeSelect.classList.add('toolasha-select');
        modeSelect.id = 'toolasha-market-sort-mode';
        modeSelect.style.cssText = `
            padding: 5px 6px;
            border-radius: 4px;
            background: rgba(0, 0, 0, 0.4);
            color: #fff;
            border: 1px solid rgba(91, 141, 239, 0.5);
            cursor: pointer;
            font-size: 12px;
        `;

        for (const mode of SORT_MODES) {
            const option = document.createElement('option');
            option.value = mode.value;
            option.textContent = this.modeOptionLabel(mode);
            modeSelect.appendChild(option);
        }

        modeSelect.value = this.sortMode;
        modeSelect.addEventListener('change', () => this.handleModeChange(modeSelect.value));

        this.modeSelect = modeSelect;
        sortDiv.appendChild(modeSelect);

        // Create sort button
        const sortButton = document.createElement('button');
        sortButton.id = 'toolasha-sort-profit-btn';
        sortButton.textContent = getSortMode(this.sortMode).buttonLabel;
        sortButton.style.cssText = `
            padding: 6px 12px;
            border-radius: 4px;
            background: rgba(91, 141, 239, 0.2);
            color: #fff;
            border: 1px solid rgba(91, 141, 239, 0.5);
            cursor: pointer;
            font-size: 12px;
            transition: background 0.2s;
        `;

        sortButton.addEventListener('mouseenter', () => {
            if (!this.isSorting) {
                sortButton.style.background = 'rgba(91, 141, 239, 0.4)';
            }
        });

        sortButton.addEventListener('mouseleave', () => {
            if (!this.isSorting) {
                sortButton.style.background = 'rgba(91, 141, 239, 0.2)';
            }
        });

        sortButton.addEventListener('click', () => this.handleSortClick());

        this.sortButton = sortButton;
        sortDiv.appendChild(sortButton);
        this.applyModeTooltip();

        // Create reset button
        const resetButton = document.createElement('button');
        resetButton.textContent = 'Reset Order';
        resetButton.style.cssText = `
            padding: 6px 12px;
            border-radius: 4px;
            background: rgba(100, 100, 100, 0.2);
            color: #fff;
            border: 1px solid rgba(100, 100, 100, 0.5);
            cursor: pointer;
            font-size: 12px;
            transition: background 0.2s;
        `;

        resetButton.addEventListener('mouseenter', () => {
            resetButton.style.background = 'rgba(100, 100, 100, 0.4)';
        });

        resetButton.addEventListener('mouseleave', () => {
            resetButton.style.background = 'rgba(100, 100, 100, 0.2)';
        });

        resetButton.addEventListener('click', () => this.resetOrder());

        sortDiv.appendChild(resetButton);

        // Insert after the filter container
        filterContainer.parentElement.insertBefore(sortDiv, filterContainer.nextSibling);
        syncMarketFold(filterContainer);
    }

    /**
     * Explain the current mode on both controls.
     *
     * The alchemy modes need saying out loud that they ignore the global
     * pricing mode — the figure is otherwise indistinguishable from one that
     * respects it, and a user who has set "optimistic" would read it wrong.
     *
     * @returns {void}
     */
    applyModeTooltip() {
        const tooltip = isAlchemyMode(this.sortMode)
            ? modeTooltipText(this.sortMode)
            : 'Profit per hour from producing or gathering this item.';
        if (this.sortButton) this.sortButton.title = tooltip;
        if (this.modeSelect) this.modeSelect.title = tooltip;
    }

    /**
     * The Buy/Sell pricing settings changed: every cached figure was priced under the old ones. The alchemy sorts
     * (the two profit modes and the chain) follow those settings, so the badges they drew are stale too; they come
     * off and the next click re-ranks.
     * @returns {void}
     */
    handlePricingChange() {
        this.clearCaches();
        if (!isAlchemyMode(this.sortMode) || !this.hasSorted) return;
        document.querySelectorAll('.toolasha-profit-indicator').forEach((el) => el.remove());
        this.hasSorted = false;
        this.sortDirection = 'desc';
        this.resetSortButtonLabel();
    }

    /**
     * A mode's dropdown text. The retransmute mode says when it has no gold rate to work with, since without one it
     * ranks exactly as Alchemy profit/hr does and a hover never shows on a phone.
     * @param {Object} mode - A SORT_MODES entry
     * @returns {string}
     */
    modeOptionLabel(mode) {
        return mode.retransmute && !(retransmuteGoldRate() > 0) ? `${mode.label} (set your gold rate)` : mode.label;
    }

    /**
     * The gold rate changed: the retransmute mode's option text and hover may change, and its figures are stale.
     * @returns {void}
     */
    handleGoldRateChange() {
        const mode = SORT_MODES.find((entry) => entry.retransmute);
        const option = [...(this.modeSelect?.options ?? [])].find((entry) => entry.value === mode.value);
        if (option) option.textContent = this.modeOptionLabel(mode);
        for (const key of [...this.profitCache.keys()]) {
            if (key.startsWith(`${mode.value}:`)) this.profitCache.delete(key);
        }
        if (this.sortMode !== mode.value) return;
        this.handlePricingChange();
        this.applyModeTooltip();
    }

    /**
     * Switch sort mode: persist it, drop the badges the old mode drew, and
     * re-sort from the top so the next click still means "descending".
     * @param {string} value - The newly selected mode id
     * @returns {void}
     */
    handleModeChange(value) {
        const mode = getSortMode(value);
        if (mode.value === this.sortMode) return;

        this.sortMode = mode.value;
        config.setSettingValue('marketSort_mode', mode.value);

        // The badges on screen are the previous mode's figures
        document.querySelectorAll('.toolasha-profit-indicator').forEach((el) => el.remove());
        this.hasSorted = false;
        this.sortDirection = 'desc';
        this.resetSortButtonLabel();
        this.applyModeTooltip();
    }

    /**
     * Handle sort button click
     */
    async handleSortClick() {
        if (this.isSorting) {
            return;
        }

        // Toggle direction only if we've already sorted once
        if (this.hasSorted) {
            this.sortDirection = this.sortDirection === 'desc' ? 'asc' : 'desc';
        }

        this.sortButton.textContent = this.sortDirection === 'desc' ? 'Sorting... ▼' : 'Sorting... ▲';
        this.sortButton.style.background = 'rgba(91, 141, 239, 0.6)';
        this.isSorting = true;

        try {
            await this.sortByProfitability();
        } finally {
            this.isSorting = false;
            // disable() can null the button while a yielding sort is still running
            if (this.sortButton) {
                this.sortButton.textContent = this.sortButtonLabel(true);
                this.sortButton.style.background = 'rgba(91, 141, 239, 0.2)';
            }
        }
    }

    /**
     * Sort marketplace items by profitability
     */
    async sortByProfitability() {
        const marketItemsContainer = document.querySelector('div[class*="MarketplacePanel_marketItems"]');
        if (!marketItemsContainer) {
            return;
        }

        const gameData = dataManager.getInitClientData();
        if (!gameData || !gameData.itemDetailMap) {
            return;
        }

        // A new market fetch makes every cached figure a quote against prices
        // that no longer exist. Cheaper to notice here than to re-derive.
        this.invalidateOnPriceRefresh();
        const cacheRevision = this.cacheRevision;
        // The sort now hands the browser a frame between tiles, so the user can change the mode (or reset)
        // while it runs; whichever happens, the figures being computed are for a sort nobody asked for
        const startedMode = this.sortMode;
        const superseded = () => this.cacheRevision !== cacheRevision || this.sortMode !== startedMode;

        // The alchemy modes cost every tile three calculator passes over the character's gear and teas;
        // that setup does not vary by tile, so it is resolved once for the sort
        const alchemyContext = this.resolveAlchemyContext();

        // Get all visible item divs
        const itemDivs = Array.from(marketItemsContainer.querySelectorAll('div[class*="Item_itemContainer"]'));
        const visibleItems = itemDivs.filter((div) => div.style.display !== 'none');

        // Store original order on first sort. Hidden (filtered out) tiles too: a reset has to know where
        // they sat, or clearing the filter shows them ahead of everything the sort moved
        if (!this.hasCapturedOrder) {
            this.originalOrder = itemDivs.map((div) => tileItemHrid(div) || '/items/');
            this.hasCapturedOrder = true;
        }
        this.hasSorted = true;

        // Calculate profits for all items (using cache when available)
        const itemsWithProfit = [];
        let sliceStart = performance.now();

        for (const itemDiv of visibleItems) {
            const itemHrid = tileItemHrid(itemDiv);
            if (!itemHrid) {
                itemsWithProfit.push({ element: itemDiv, profit: null, itemHrid: null });
                continue;
            }

            // Check cache first. Keyed by mode as well as item: the modes quote
            // different things about the same tile.
            const cacheKey = `${this.sortMode}:${itemHrid}`;
            if (this.profitCache.has(cacheKey)) {
                itemsWithProfit.push({ element: itemDiv, ...this.profitCache.get(cacheKey), itemHrid });
                continue;
            }

            // Calculate profit
            const result = await this.calculateItemProfit(itemHrid, gameData, alchemyContext);
            if (superseded()) {
                return;
            }
            this.profitCache.set(cacheKey, result);
            itemsWithProfit.push({ element: itemDiv, ...result, itemHrid });

            // ~900 tiles of synchronous calculator work are one long task however many awaits sit between
            // them (resolved promises never leave the microtask queue): hand the frame back on a clock
            if (performance.now() - sliceStart > SORT_SLICE_MS) {
                await yieldToBrowser();
                if (superseded()) {
                    return;
                }
                sliceStart = performance.now();
            }
        }

        // Sort items
        itemsWithProfit.sort((a, b) => {
            // Items without profit go to the end
            if (a.profit === null && b.profit === null) return 0;
            if (a.profit === null) return 1;
            if (b.profit === null) return -1;

            // Sort by profit
            return this.sortDirection === 'desc' ? b.profit - a.profit : a.profit - b.profit;
        });

        // The grid may have re-rendered during a yield (a filter or category change): never re-insert tiles the
        // game has dropped, nor draw into a container it replaced
        if (!marketItemsContainer.isConnected) return;

        // Which tiles a badge has to position itself against, all read before anything moves: a style read after
        // each move makes the browser restyle the page once per tile, ~900 times in one sort
        const unpositioned = new Set(
            itemsWithProfit
                .map((item) => item.element)
                .filter((element) => element.isConnected && getComputedStyle(element).position === 'static')
        );

        // Reorder DOM elements
        for (const item of itemsWithProfit) {
            if (!item.element.isConnected || item.element.parentElement !== marketItemsContainer) continue;
            marketItemsContainer.appendChild(item.element);

            // Add profit indicator
            this.addProfitIndicator(
                item.element,
                item.profit,
                item.detail,
                item.partial === true,
                item.partialItems,
                item.note,
                unpositioned.has(item.element)
            );
        }
    }

    /**
     * Calculate the figure the current mode ranks by.
     * @param {string} itemHrid - Item HRID
     * @param {Object} gameData - Game data
     * @param {Object|null} [alchemyContext] - The alchemy gear and drinks, resolved once by the caller
     * @returns {Promise<{profit: number|null, detail: string|null, partial?: boolean, partialItems?: string[], note?: string}>}
     *   The figure, what it describes, whether it is a lower bound (a decompose chain or a retransmute with an
     *   output or crate content that has no real order on the mode's sell side), the hrids counted at zero, and
     *   which outputs are retransmuted
     */
    async calculateItemProfit(itemHrid, gameData, alchemyContext = null) {
        const mode = getSortMode(this.sortMode);

        if (mode.chain) {
            const chain = this.decomposeChain(itemHrid);
            if (!chain || chain.netPerHour === null) return { profit: null, detail: null };
            return {
                profit: chain.netPerHour,
                detail: 'decompose chain',
                partial: chain.partial === true,
                partialItems: chain.partialItems ?? [],
            };
        }

        if (mode.metric) {
            const best = mode.retransmute
                ? this.bestRetransmuteCandidate(itemHrid, alchemyContext)
                : this.bestAlchemyCandidate(itemHrid, mode.metric, alchemyContext);
            if (!best) return { profit: null, detail: null };
            return {
                profit: best[mode.metric],
                detail: best.label ?? best.action,
                partial: best.partial === true,
                partialItems: best.partialItems ?? [],
                note: best.note,
            };
        }

        // Try production profit first (craftable items)
        const productionProfit = await profitCalculator.calculateProfit(itemHrid, { keepSellTax: true });
        if (productionProfit && productionProfit.profitPerHour !== undefined) {
            return { profit: productionProfit.hasMissingPrices ? null : productionProfit.profitPerHour, detail: null };
        }

        // Try gathering profit (find action that produces this item)
        const gatheringAction = this.findGatheringAction(itemHrid, gameData);
        if (gatheringAction) {
            const gatheringProfit = await calculateGatheringProfit(gatheringAction, { keepSellTax: true });
            if (gatheringProfit && gatheringProfit.profitPerHour !== undefined) {
                return {
                    profit: gatheringProfit.hasMissingPrices ? null : gatheringProfit.profitPerHour,
                    detail: null,
                };
            }
        }

        return { profit: null, detail: null };
    }

    /**
     * Drop every cached figure when the market data behind it has been replaced.
     *
     * Prices are the only input to these numbers that moves on its own, and the
     * market API stamps each fetch, so one comparison covers the lot.
     *
     * @returns {void}
     */
    invalidateOnPriceRefresh() {
        const stamp = marketAPI?.lastFetchTimestamp ?? null;
        if (this.alchemyCacheStamp !== null && this.alchemyCacheStamp !== stamp) {
            this.clearCaches();
        }
        this.alchemyCacheStamp = stamp;
        // A custom price emits no event, only a version: an edit since the last sort re-prices everything
        const customVersion = getCustomPriceVersion();
        if (this.customPriceVersion !== null && this.customPriceVersion !== customVersion) {
            this.clearCaches();
            this.alchemyCacheStamp = stamp;
        }
        this.customPriceVersion = customVersion;
    }

    /**
     * Every alchemy action that can be run on an item, priced.
     *
     * The whole calculation is the alchemy profit calculator's — coinify,
     * decompose and transmute each asked once, ineligible ones answering null
     * and dropping out. The pricing is the player's own profit pricing mode
     * (Buy side in, Sell side out, patient ticks included), as the alchemy
     * panel quotes it.
     *
     * Memoised per item until the prices behind it are refetched, because the
     * grid asks about hundreds of items and each answer is three calculator
     * passes over the character's gear, teas and efficiency.
     *
     * @param {string} itemHrid - Item HRID
     * @param {Object|null} [actionContext] - Gear and drinks to cost with, when the caller resolved them once
     * @returns {Array<{action: string, profitPerAction: number, profitPerHour: number, catalyst: string|null}>} Candidates, unsorted
     */
    alchemyCandidates(itemHrid, actionContext = null) {
        const cached = this.alchemyCache.get(itemHrid);
        if (cached) return cached;

        const candidates = [];
        try {
            for (const { action, method, withEnhancement } of ALCHEMY_ACTIONS) {
                let data;
                try {
                    data = withEnhancement
                        ? alchemyProfitCalculator[method](itemHrid, 0, false, null, actionContext)
                        : alchemyProfitCalculator[method](itemHrid, false, null, null, actionContext);
                } catch {
                    continue;
                }
                if (!data) continue;

                const profitPerAction = Number(data.profitPerAction);
                const profitPerHour = Number(data.profitPerHour);
                if (!Number.isFinite(profitPerAction) || !Number.isFinite(profitPerHour)) continue;

                candidates.push({
                    action,
                    profitPerAction,
                    profitPerHour,
                    catalyst: data.winningCatalystHrid || null,
                    // Only a transmute is valued again by the retransmute mode
                    plain: action === 'transmute' ? data : null,
                });
            }
        } catch (error) {
            console.error('[Market Sort] Alchemy pricing failed for', itemHrid, error);
        }

        this.alchemyCache.set(itemHrid, candidates);
        return candidates;
    }

    /**
     * The whole decompose chain of an item, on the sides the Buy/Sell pricing settings trade on, taxed on sale.
     *
     * The arithmetic and its per-snapshot caches are shared with the Alchemy
     * panel's Best Items tab, in `utils/decompose-chain-value.js`.
     *
     * @param {string} itemHrid - Item HRID
     * @returns {Object|null} The chain result, or null when the item cannot be decomposed
     */
    decomposeChain(itemHrid) {
        return decomposeChain(itemHrid);
    }

    /**
     * The alchemy action that pays best on an item under a given metric.
     * @param {string} itemHrid - Item HRID
     * @param {string} metric - 'profitPerAction' or 'profitPerHour'
     * @param {Object|null} [actionContext] - Gear and drinks to cost with, when the caller resolved them once
     * @returns {Object|null} The winning candidate, or null when nothing prices
     */
    bestAlchemyCandidate(itemHrid, metric, actionContext = null) {
        let best = null;
        for (const candidate of this.alchemyCandidates(itemHrid, actionContext)) {
            if (!best || candidate[metric] > best[metric]) best = candidate;
        }
        return best;
    }

    /**
     * The alchemy action that pays best per hour when a transmute's outputs are transmuted again wherever that beats
     * selling them. A transmute with no retransmute figure (no gold rate, no output with a real order, values that
     * never settle) keeps its plain one, so this is never below {@link bestAlchemyCandidate}'s answer.
     * @param {string} itemHrid - Item HRID
     * @param {Object|null} [actionContext] - Gear and drinks to cost with, when the caller resolved them once
     * @returns {Object|null} The winning candidate, or null when nothing prices
     */
    bestRetransmuteCandidate(itemHrid, actionContext = null) {
        let best = null;
        for (const candidate of this.alchemyCandidates(itemHrid, actionContext)) {
            const valued = candidate.plain ? this.withRetransmute(candidate) : candidate;
            if (!best || valued.profitPerHour > best.profitPerHour) best = valued;
        }
        return best;
    }

    /**
     * A transmute candidate at its retransmute figure per hour of the clock, the plain one where nothing is worth
     * transmuting again.
     * @param {Object} candidate - The transmute entry of {@link alchemyCandidates}
     * @returns {Object} A copy with the figure, or the candidate itself when there is none
     */
    withRetransmute(candidate) {
        try {
            const result = retransmuteClockPlan(candidate.plain);
            if (result?.status !== 'ok' || !Number.isFinite(result.clockPerHour)) return candidate;
            return {
                ...candidate,
                profitPerHour: result.differs ? result.clockPerHour : candidate.profitPerHour,
                label: result.differs ? 'transmute, then retransmute' : candidate.action,
                partial: result.partial === true || result.nodeCapHit === true,
                partialItems: result.partialItems ?? [],
                note: result.differs ? describeRetransmutePolicy(result) : undefined,
            };
        } catch (error) {
            console.error('[Market Sort] Retransmute figure failed:', error);
            return candidate;
        }
    }

    /**
     * Find gathering action that produces an item
     * @param {string} itemHrid - Item HRID
     * @param {Object} gameData - Game data
     * @returns {string|null} Action HRID or null
     */
    findGatheringAction(itemHrid, gameData) {
        const map = gameData?.actionDetailMap;
        if (!map || typeof map !== 'object') return null;
        return gatheringActionIndex(map).get(itemHrid) ?? null;
    }

    /**
     * The alchemy gear and drinks one sort costs every tile with, or null outside the alchemy modes.
     * A failure leaves the calculator to resolve its own per tile, as it always did.
     * @returns {Object|null}
     */
    resolveAlchemyContext() {
        const mode = getSortMode(this.sortMode);
        if (mode.metric === null || mode.chain) return null;
        try {
            return resolveActionContext('/action_types/alchemy');
        } catch {
            return null;
        }
    }

    /**
     * Add profit indicator to item element
     * @param {HTMLElement} itemDiv - Item container element
     * @param {number|null} profit - The current mode's figure, or null when it does not apply
     * @param {string|null} [detail=null] - The winning alchemy action, for the badge's tooltip
     * @param {boolean} [partial=false] - The figure is a lower bound: shown with "≥" and explained in the title
     * @param {string[]} [partialItems=[]] - Hrids counted at zero, named in the title
     * @param {string} [note=''] - Which outputs are retransmuted, added to the title
     * @param {boolean} [unpositioned=false] - The tile's computed position is static, so the badge needs it changed
     */
    addProfitIndicator(
        itemDiv,
        profit,
        detail = null,
        partial = false,
        partialItems = [],
        note = '',
        unpositioned = false
    ) {
        // Remove existing indicator
        const existing = itemDiv.querySelector('.toolasha-profit-indicator');
        if (existing) {
            existing.remove();
        }

        const alchemyMode = isAlchemyMode(this.sortMode);

        // An item with no alchemy action, or one whose inputs or outputs have no
        // price, has nothing to say — it sorts to the bottom and stays bare
        // rather than claiming a dash means zero.
        if (profit === null && alchemyMode) {
            return;
        }

        // Create indicator
        const indicator = document.createElement('div');
        indicator.className = 'toolasha-profit-indicator';

        const format = alchemyMode ? (value) => formatKMB(value) : (value) => formatLargeNumber(value, 0);

        let displayText;
        let color;

        if (profit === null) {
            displayText = '—';
            color = 'rgba(150, 150, 150, 0.8)';
        } else if (profit >= 0) {
            displayText = `${partial ? '≥' : '+'}${format(profit)}`;
            color = profit > 100000 ? '#4CAF50' : profit > 0 ? '#8BC34A' : 'rgba(150, 150, 150, 0.8)';
        } else {
            displayText = partial ? `≥${format(profit)}` : format(profit);
            color = '#F44336';
        }

        if (alchemyMode && detail) {
            indicator.title = `${detail} — ${modeTooltipText(this.sortMode)}`;
            if (partial) {
                const names = (partialItems ?? [])
                    .map((hrid) => dataManager.getItemDetails(hrid)?.name || hrid)
                    .join(', ');
                indicator.title += names
                    ? ` (lower bound: no real sell order on the side your pricing uses for ${names}, counted at zero)`
                    : ' (lower bound: some output or crate content has no real sell order on the side your pricing uses, counted at zero)';
            }
            if (note) indicator.title += `\n${note}`;
        }

        indicator.textContent = displayText;
        indicator.style.cssText = `
            position: absolute;
            top: 2px;
            left: 50%;
            transform: translateX(-50%);
            font-size: 9px;
            font-weight: 600;
            color: ${color};
            background: rgba(0, 0, 0, 0.7);
            padding: 1px 3px;
            border-radius: 2px;
            white-space: nowrap;
            pointer-events: ${indicator.title ? 'auto' : 'none'};
            z-index: 10;
        `;

        // Ensure parent has position relative for absolute positioning
        if (unpositioned) {
            itemDiv.style.position = 'relative';
        }

        itemDiv.appendChild(indicator);
    }

    /**
     * Reset item order to original
     */
    resetOrder() {
        const marketItemsContainer = document.querySelector('div[class*="MarketplacePanel_marketItems"]');
        if (!marketItemsContainer) {
            return;
        }

        // Remove all profit indicators
        document.querySelectorAll('.toolasha-profit-indicator').forEach((el) => el.remove());

        // Restore original order if we have it
        if (this.originalOrder.length > 0) {
            const itemDivs = Array.from(marketItemsContainer.querySelectorAll('div[class*="Item_itemContainer"]'));

            // Create a map of itemHrid -> element
            const elementMap = new Map();
            for (const div of itemDivs) {
                elementMap.set(tileItemHrid(div) || '/items/', div);
            }

            // Reorder based on original order
            for (const itemHrid of this.originalOrder) {
                const element = elementMap.get(itemHrid);
                if (element) {
                    marketItemsContainer.appendChild(element);
                }
            }
        }

        // Clear cache and reset state
        this.clearCaches();
        this.originalOrder = [];
        this.hasSorted = false;
        this.hasCapturedOrder = false;

        // Reset sort direction
        this.sortDirection = 'desc';
        this.resetSortButtonLabel();
    }

    /**
     * Cleanup on disable
     */
    disable() {
        try {
            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];

            // Remove sort UI
            const sortDiv = document.querySelector('#toolasha-market-sort');
            if (sortDiv) {
                sortDiv.remove();
            }
            // The fold stays while the filter row still needs it, and goes with the last row
            syncMarketFold();

            // Remove profit indicators
            document.querySelectorAll('.toolasha-profit-indicator').forEach((el) => el.remove());

            // Clear cache
            this.clearCaches();
            this.originalOrder = [];
            this.hasSorted = false;
            this.hasCapturedOrder = false;

            this.isActive = false;
            this.isInitialized = false;
            this.sortButton = null;
            this.modeSelect = null;
        } catch (error) {
            console.error('[Market Sort] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const marketSort = new MarketSort();

export default marketSort;
