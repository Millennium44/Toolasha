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
 *
 * Two rules the other alchemy figures hold are held here too (`_judge`). An item whose profit real buyers do not
 * cover (`alchemy-buyers.js`) ranks after the covered ones and its badge is gray. An hourly figure is held to what
 * the market trades, by the item tooltip's helper (`alchemy-hour-bound.js`). Neither is cached: both are worked out
 * again from the cached calculator results on every sort, so held stock, offers, volumes and settings are never stale.
 *
 * A press draws at once on the volumes already known, an unchecked figure with a `?`. Only then are volumes looked
 * up, for the tiles that lead the order and no more than `MAX_VOLUME_LOOKUPS` a press, and the order is drawn once
 * more when they are in (`_lookUpLeaders`).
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
    retransmutePlanSells,
} from '../../utils/retransmute-value.js';
import {
    BUYERS_TITLE,
    buyersText,
    linesBacking,
    planBacking,
    profitToBuyers,
    resultBacking,
    saleBuyers,
} from '../../utils/alchemy-buyers.js';
import { LIQUIDITY_CAP_SETTING, liquidityCapEnabled, prefetchLiquidity } from '../../utils/liquidity-cap.js';
import {
    boundAlchemyHour,
    boundOnCatalysts,
    boundResultHour,
    catalystNote,
    volumeItemsOf,
    volumeUnknown,
} from './alchemy-hour-bound.js';
import { marketHistoryAPI } from '../../utils/bundle-bridge.js';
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
    "catalyst cost if the engine's current catalyst setting uses one. A profit nobody would pay near that price for " +
    'ranks after those with real buyers, in gray. Per hour figures are limited by what the market trades (Settings, ' +
    'Profit: Cap displayed rates by market volume).';

const RETRANSMUTE_TOOLTIP =
    'Best alchemy action on this item per hour, where a transmute counts outputs transmuted again when that beats ' +
    'both selling them and your gold rate, the extra time counted in the hour. Priced on your Buy and Sell sides. ' +
    'A leading ≥ marks a figure with some output left out for want of a real sell order. A profit nobody would pay ' +
    'near that price for ranks after those with real buyers, in gray. Limited by what the market trades (Settings, ' +
    'Profit: Cap displayed rates by market volume).';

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
    'figure a lower bound (≥). A profit nobody would pay near that price for ranks after those with real buyers, in ' +
    'gray. The item bought and what is sold are limited by what the market trades (Settings, Profit: Cap displayed ' +
    'rates by market volume); catalysts and teas are not.';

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

const volumeKeyOf = ({ itemHrid, enhancementLevel = 0 }) => `${itemHrid}:${enhancementLevel}`;

/**
 * Where a judged figure ranks before its size decides: a profit real buyers cover, one nobody would pay for, a loss,
 * no figure.
 * @param {{profit: number|null, backing?: {backed: boolean}|null}} row
 * @returns {number} Lower first
 */
function tierOf(row) {
    if (row.profit === null || row.profit === undefined) return 3;
    if (row.profit < 0) return 2;
    return row.backing?.backed === false ? 1 : 0;
}

/** How many of the leading covered tiles a press looks volumes up for */
const LEADING_TILES = 30;
/** An item this many of them trade is read ahead of the items of one tile */
const SHARED_BY_TILES = 3;
/** The most volume lookups one press makes */
export const MAX_VOLUME_LOOKUPS = 160;
/** Lookups handed over at once: the pool's own concurrency, so a cancel or a refusal stops the rest */
const LOOKUP_BATCH = 4;
/** How long an item whose volume the history could not tell is not asked again */
const UNANSWERED_MS = 5 * 60 * 1000;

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

        // The volume lookups that follow a draw: the current run (any change of it cancels), its promise, whether
        // the button is showing its count, and the items the history had no answer for
        this.lookupRun = 0;
        this.volumeRun = null;
        this.checkingVolume = false;
        this.unanswered = new Map();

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
        this.cancelLookups();
    }

    /**
     * Stop the volume lookups that follow a draw. What is drawn stays.
     * @returns {void}
     */
    cancelLookups() {
        this.lookupRun += 1;
        if (!this.checkingVolume) return;
        this.checkingVolume = false;
        if (this.sortButton) this.sortButton.textContent = this.sortButtonLabel(true);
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
            // What holds an hourly figure to the market
            LIQUIDITY_CAP_SETTING,
            'profitCalc_liquidityCapBuying',
            'profitCalc_liquidityShare',
            'market_pooledHistory',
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
        this.unanswered.clear();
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

        this.cancelLookups();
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

        this.cancelLookups();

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

        // Calculate profits for all items (using cache when available). The single-action alchemy modes only price
        // here: what a tile shows is judged below, once the volumes are in
        const mode = getSortMode(this.sortMode);
        const judged = mode.metric !== null;
        const itemsWithProfit = [];
        let sliceStart = performance.now();
        // Hands the frame back on a clock; true when the sort was superseded meanwhile
        const breathe = async () => {
            if (performance.now() - sliceStart <= SORT_SLICE_MS) return false;
            await yieldToBrowser();
            sliceStart = performance.now();
            return superseded();
        };

        for (const itemDiv of visibleItems) {
            const itemHrid = tileItemHrid(itemDiv);
            if (!itemHrid) {
                itemsWithProfit.push({ element: itemDiv, profit: null, itemHrid: null });
                continue;
            }

            if (judged && !mode.chain) {
                itemsWithProfit.push({
                    element: itemDiv,
                    itemHrid,
                    profit: null,
                    figures: this._figuresOf(itemHrid, mode, alchemyContext),
                });
            } else {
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
            }

            // ~900 tiles of synchronous calculator work are one long task however many awaits sit between
            // them (resolved promises never leave the microtask queue): hand the frame back on a clock
            if (await breathe()) return;
        }

        if (judged && !(await this._judgeAll(itemsWithProfit, mode, alchemyContext, breathe))) return;

        // The grid may have re-rendered during a yield (a filter or category change): never re-insert tiles the
        // game has dropped, nor draw into a container it replaced
        if (!marketItemsContainer.isConnected) return;

        // An ascending order leads with losses and the smallest figures, which no volume moves
        const hourly = judged && mode.metric !== 'profitPerAction';
        this._drawOrder(marketItemsContainer, itemsWithProfit, judged, { mode: hourly ? mode : null });
        if (!hourly || this.sortDirection !== 'desc') return;
        if (!liquidityCapEnabled() || config.getSetting('market_pooledHistory') !== true) return;
        this.volumeRun = this._lookUpLeaders({
            container: marketItemsContainer,
            items: itemsWithProfit,
            visible: visibleItems,
            mode,
            alchemyContext,
        }).catch((error) => console.error('[Market Sort] Looking up market volume failed:', error));
    }

    /**
     * Judge every tile on what is known now: a new read of the buy offers each time.
     * @private
     * @param {Array<Object>} items - The sort's tiles
     * @param {Object} mode - The sort mode
     * @param {Object|null} alchemyContext
     * @param {() => Promise<boolean>} breathe - True once the sort is no longer wanted
     * @returns {Promise<boolean>} False when abandoned part-way
     */
    async _judgeAll(items, mode, alchemyContext, breathe) {
        const buyers = saleBuyers();
        for (const item of items) {
            if (!item.itemHrid) continue;
            // A chain's own figure, so judging it again never holds it twice
            if (mode.chain && item.raw === undefined) item.raw = item.profit;
            Object.assign(item, this._judge(item, mode, buyers, alchemyContext));
            if (await breathe()) return false;
        }
        return true;
    }

    /**
     * The tiles in the order they are drawn.
     * @private
     * @param {Array<Object>} items
     * @param {boolean} judged - Buyers and volumes count
     * @param {boolean} [uncheckedLast=false] - Covered figures whose volume was never read go after the read ones
     * @returns {Array<Object>}
     */
    _rank(items, judged, uncheckedLast = false) {
        // Covered profits, then profits nobody would pay for, then losses, then no figure. Ascending, as the Best
        // Items column sort does it, only keeps the uncovered under the covered
        const descending = this.sortDirection === 'desc';
        const placeOf = descending
            ? (row) => tierOf(row) + (uncheckedLast && row.unchecked ? 0.5 : 0)
            : (row) => Number(row.backing?.backed === false);
        return [...items].sort((a, b) => {
            // Items without profit go to the end
            if (a.profit === null && b.profit === null) return 0;
            if (a.profit === null) return 1;
            if (b.profit === null) return -1;

            const tier = judged ? placeOf(a) - placeOf(b) : 0;
            return tier || (descending ? b.profit - a.profit : a.profit - b.profit);
        });
    }

    /**
     * Order the tiles and draw their badges.
     * @private
     * @param {HTMLElement} container
     * @param {Array<Object>} items
     * @param {boolean} judged
     * @param {{mode?: Object|null, uncheckedLast?: boolean}} [options] - `mode`: the hourly mode, whose covered
     *   figures say when their volume is still to be read
     */
    _drawOrder(container, items, judged, { mode = null, uncheckedLast = false } = {}) {
        for (const item of items) {
            item.unchecked = Boolean(mode && item.itemHrid && tierOf(item) === 0 && this._unread(item, mode).length);
        }
        const ranked = this._rank(items, judged, uncheckedLast);

        // Which tiles a badge has to position itself against, all read before anything moves: a style read after
        // each move makes the browser restyle the page once per tile, ~900 times in one sort
        const unpositioned = new Set(
            ranked
                .map((item) => item.element)
                .filter((element) => element.isConnected && getComputedStyle(element).position === 'static')
        );

        // Reorder DOM elements
        for (const item of ranked) {
            if (!item.element.isConnected || item.element.parentElement !== container) continue;
            container.appendChild(item.element);

            // Add profit indicator
            this.addProfitIndicator(
                item.element,
                item.profit,
                item.detail,
                item.partial === true,
                item.partialItems,
                item.note,
                unpositioned.has(item.element),
                item
            );
        }
    }

    /**
     * Look up the volumes the leading covered tiles are still missing, one item of each tile a round and its input
     * first: a rarely sold input settles a tile alone, and the tile that takes its place is asked about instead. The
     * order is drawn once, when the leaders miss none or the press has no lookups left; then the figures it never
     * got to go after the ones it did. A cancel, or a lookup the history fails or refuses, ends it and leaves what
     * is drawn.
     * @private
     * @param {Object} sorted - The drawn sort: `container`, `items`, `visible`, `mode`, `alchemyContext`
     * @returns {Promise<void>}
     */
    async _lookUpLeaders({ container, items, visible, mode, alchemyContext }) {
        const run = this.lookupRun;
        const characterId = dataManager.getCurrentCharacterId?.();
        const shown = new Set(visible);
        // A filter, the game's own included, changes which tiles are shown
        const sameTiles = () => {
            const now = [...container.querySelectorAll('div[class*="Item_itemContainer"]')].filter(
                (div) => div.style.display !== 'none'
            );
            return now.length === shown.size && now.every((div) => shown.has(div));
        };
        const stale = () =>
            this.lookupRun !== run ||
            this.sortMode !== mode.value ||
            dataManager.getCurrentCharacterId?.() !== characterId ||
            !container.isConnected ||
            !sameTiles();
        const started = Date.now();
        const failed = () => {
            const api = marketHistoryAPI();
            if (!api) return false;
            return (
                api.cooldownRemainingMs?.() > 0 || api.lastFailureAt >= started || api.lastVolumeFailureAt >= started
            );
        };

        // The draw, and the button's own label, come first
        await new Promise((resolve) => setTimeout(resolve, 0));
        const asked = new Set();
        let used = 0;
        try {
            while (!stale() && !failed()) {
                const { wanted, missing } = this._unreadAmongLeaders(this._rank(items, true), mode, asked);
                if (!wanted.length || used >= MAX_VOLUME_LOOKUPS) {
                    if (used) this._drawOrder(container, items, true, { mode, uncheckedLast: wanted.length > 0 });
                    return;
                }
                wanted.splice(MAX_VOLUME_LOOKUPS - used);
                const total = Math.min(MAX_VOLUME_LOOKUPS, used + missing);
                for (let next = 0; next < wanted.length; next += LOOKUP_BATCH) {
                    if (stale()) return;
                    this.checkingVolume = true;
                    if (this.sortButton) this.sortButton.textContent = `Checking volume ${used}/${total}`;
                    const batch = wanted.slice(next, next + LOOKUP_BATCH);
                    for (const entry of batch) asked.add(volumeKeyOf(entry));
                    await prefetchLiquidity(batch);
                    if (stale() || failed()) return;
                    used += batch.length;
                    for (const entry of batch) {
                        if (volumeUnknown(entry.itemHrid, entry.enhancementLevel)) {
                            this.unanswered.set(volumeKeyOf(entry), Date.now());
                        }
                    }
                }
                let sliceStart = performance.now();
                const breathe = async () => {
                    if (performance.now() - sliceStart <= SORT_SLICE_MS) return false;
                    await yieldToBrowser();
                    sliceStart = performance.now();
                    return stale();
                };
                if (!(await this._judgeAll(items, mode, alchemyContext, breathe)) || stale()) return;
            }
        } finally {
            if (this.lookupRun === run && this.checkingVolume) {
                this.checkingVolume = false;
                if (this.sortButton) this.sortButton.textContent = this.sortButtonLabel(true);
            }
        }
    }

    /**
     * The volumes a tile's figure trades on that nothing has read, its input first. One the history could not tell a
     * moment ago counts as read.
     * @private
     * @returns {Array<{itemHrid: string, enhancementLevel: number}>}
     */
    _unread(item, mode) {
        try {
            return this._tradedBy(item, mode)
                .map(({ itemHrid, enhancementLevel = 0 }) => ({ itemHrid, enhancementLevel }))
                .filter(
                    (entry) =>
                        !(Date.now() - this.unanswered.get(volumeKeyOf(entry)) < UNANSWERED_MS) &&
                        volumeUnknown(entry.itemHrid, entry.enhancementLevel)
                );
        } catch (error) {
            console.error('[Market Sort] Listing the volumes to read failed:', error);
            return [];
        }
    }

    /**
     * What to read next for the first covered tiles of an order: the items several of them share (catalysts, teas,
     * essences), which one read settles for all, then one item each, the leading tile's first.
     * @private
     * @returns {{wanted: Array<{itemHrid: string, enhancementLevel: number}>, missing: number}} `missing`: how many
     *   volumes those tiles miss in all
     */
    _unreadAmongLeaders(ranked, mode, asked) {
        const wanted = new Map();
        const missing = new Map();
        const leaders = ranked.filter((item) => item.itemHrid && tierOf(item) === 0).slice(0, LEADING_TILES);
        for (const item of leaders) {
            const unread = this._unread(item, mode).filter((entry) => !asked.has(volumeKeyOf(entry)));
            for (const [key, entry] of new Map(unread.map((entry) => [volumeKeyOf(entry), entry]))) {
                missing.set(key, { entry, tiles: (missing.get(key)?.tiles ?? 0) + 1 });
            }
            if (unread.length) wanted.set(volumeKeyOf(unread[0]), unread[0]);
        }
        const shared = [...missing].filter(([key, { tiles }]) => tiles >= SHARED_BY_TILES && !wanted.has(key));
        return { wanted: [...shared.map(([, { entry }]) => entry), ...wanted.values()], missing: missing.size };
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
                    data,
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
                note: result.differs
                    ? describeRetransmutePolicy(result, { volumeChecked: liquidityCapEnabled() })
                    : undefined,
                plan: result.differs ? result : null,
            };
        } catch (error) {
            console.error('[Market Sort] Retransmute figure failed:', error);
            return candidate;
        }
    }

    /**
     * What an item's tile can be judged from: one entry per alchemy action that priced, a transmute carrying its
     * retransmute plan in that mode.
     * @private
     * @returns {Array<Object>}
     */
    _figuresOf(itemHrid, mode, actionContext) {
        return this.alchemyCandidates(itemHrid, actionContext).map((candidate) =>
            mode.retransmute && candidate.plain ? this.withRetransmute(candidate) : candidate
        );
    }

    /**
     * The items the figure a tile shows trades.
     * @private
     * @returns {Array<{itemHrid: string, enhancementLevel?: number}>}
     */
    _tradedBy(item, mode) {
        let traded;
        if (mode.chain) {
            if (!(item.raw > 0)) return [];
            const terminals = this.decomposeChain(item.itemHrid)?.terminals ?? [];
            traded = [{ itemHrid: item.itemHrid }, ...terminals];
        } else {
            const figure = item.picked;
            if (!figure) return [];
            const figures = [{ result: figure.data }];
            if (figure.plan) figures.push({ result: figure.data, plan: figure.plan });
            traded = volumeItemsOf(figures);
        }
        return traded.filter((entry) => entry.itemHrid !== '/items/coin');
    }

    /**
     * What a tile shows: its best action once buyers, and for an hourly figure the market's trade, are counted.
     * A covered profit beats one nobody would pay for, which beats a loss. As in `rankAlchemyActions`, an uncovered
     * action still takes the tile when it earns more sold straight to buyers than the covered one does.
     * @private
     * @returns {Object} `profit`, `detail`, `partial`, `partialItems`, `note`, `backing`, `supply`, `swapped`, `picked`
     */
    _judge(item, mode, buyers, actionContext) {
        if (mode.chain) return this._judgeChain(item, buyers);

        const all = [];
        let best = null;
        for (const figure of item.figures) {
            let judged;
            try {
                judged =
                    mode.metric === 'profitPerAction'
                        ? {
                              figure,
                              profit: figure.profitPerAction,
                              backing: resultBacking(figure.data, buyers),
                          }
                        : this._judgeHour(item.itemHrid, figure, buyers, actionContext);
            } catch (error) {
                console.error('[Market Sort] Judging a figure failed for', item.itemHrid, error);
                judged = { figure, profit: figure[mode.metric], backing: null };
            }
            all.push(judged);
            const better =
                !best ||
                tierOf(judged) < tierOf(best) ||
                (tierOf(judged) === tierOf(best) && judged.profit > best.profit);
            if (better) best = judged;
        }
        if (!best) return { profit: null, detail: null };
        try {
            best = this._richerToBuyers(all, mode.metric, buyers) ?? best;
        } catch (error) {
            console.error('[Market Sort] Comparing what buyers pay failed for', item.itemHrid, error);
        }
        const { figure, ...shown } = best;
        return {
            ...shown,
            picked: figure,
            detail: figure.label ?? figure.action,
            partial: figure.partial === true,
            partialItems: figure.partialItems ?? [],
            note: figure.note,
        };
    }

    /**
     * The uncovered action that earns more sold straight to buyers than the covered one, or earns at all where the
     * covered one does not. Compared before the market's cap, so the tile names the action the custom tab sort does.
     * @private
     * @returns {Object|null} A judged entry of `all`
     */
    _richerToBuyers(all, metric, buyers) {
        const raw = ({ figure }) => figure[metric];
        const covered = all
            .filter((entry) => entry.backing?.backed !== false && entry.profit !== null)
            .sort((a, b) => raw(b) - raw(a))[0];
        const earns = covered && raw(covered) > 0;
        const sold = ({ figure }) => {
            const perHour = profitToBuyers(figure.data, buyers);
            if (perHour === null) return -Infinity;
            return metric === 'profitPerAction' ? perHour / figure.data.actionsPerHour : perHour;
        };
        const ahead = all
            .filter((entry) => entry.backing?.backed === false && entry.profit !== null)
            // A tea with no price leaves the figure a ceiling, which proves nothing
            .filter((entry) => !entry.figure.data.hasMissingPrices)
            // What buyers pay for the plain outputs says nothing of a plan that retransmutes them and sells others
            .filter((entry) => !entry.figure.plan)
            .map((entry) => ({ entry, value: sold(entry) }))
            .filter(({ value }) => (earns ? value >= raw(covered) : value > 0))
            .sort((a, b) => b.value - a.value)[0];
        return ahead?.entry ?? null;
    }

    /**
     * One action's hourly figure as the market lets it run (the item tooltip's rule, its other catalysts tried where
     * the one assumed cannot be bought), judged on the buyers of whatever it ends up selling. Retransmuting that the
     * market leaves no better than selling every output is dropped, as Best Items and the tooltip do.
     * @private
     * @returns {Object} `figure`, `profit` (null for a rarely sold item), `supply`, `swapped`, `backing`
     */
    _judgeHour(itemHrid, figure, buyers, actionContext) {
        const onCatalyst = (catalystHrid) =>
            this._resultOnCatalyst(itemHrid, figure.action, catalystHrid, actionContext);
        const plain = boundOnCatalysts({
            actionType: figure.action,
            first: figure.data,
            catalystOf: (result) => result.winningCatalystHrid || null,
            on: onCatalyst,
            boundOf: (result) => boundResultHour(result),
        });
        // On another catalyst the figure is that run's, so comparisons and lookups read what the tile shows
        const kept = (from, result) => {
            if (!result.instead) return from;
            const data = result.pick.plain ?? result.pick;
            const { profitPerHour, profitPerAction = profitPerHour / data.actionsPerHour } = data;
            const catalyst = data.winningCatalystHrid || null;
            const moved = { ...from, data, plain: from.plain && data, catalyst, profitPerHour, profitPerAction };
            return result.pick.plan ? this.withRetransmute(moved) : moved;
        };
        const answer = (from, result, backing) => ({
            figure: kept(from, result),
            profit: result.bound.perHour,
            supply: result.bound.supply,
            swapped: result.instead
                ? catalystNote((result.pick.plain ?? result.pick).winningCatalystHrid || null, result.instead)
                : '',
            backing,
        });

        if (figure.plan) {
            const looped = boundOnCatalysts({
                actionType: figure.action,
                first: { plain: figure.data, plan: figure.plan },
                catalystOf: (run) => run.plain.winningCatalystHrid || null,
                on: (catalystHrid) => {
                    const result = onCatalyst(catalystHrid);
                    const plan = result ? retransmuteClockPlan(result) : null;
                    return plan?.status === 'ok' && plan.differs ? { plain: result, plan } : null;
                },
                boundOf: (run) => boundResultHour(run.plain, { plan: run.plan }),
            });
            const held = looped.bound.supply || plain.bound.supply;
            if (!held || (looped.bound.perHour ?? -Infinity) > (plain.bound.perHour ?? -Infinity)) {
                const { plain: result, plan } = looped.pick;
                const sells = retransmutePlanSells(result, plan);
                return answer(figure, looped, planBacking(result, plan, sells, buyers));
            }
        }

        // A plan that was dropped leaves the plain transmute, with all of its own fields
        const selling = figure.plan
            ? {
                  ...figure,
                  profitPerHour: figure.data.profitPerHour,
                  plan: null,
                  label: undefined,
                  note: undefined,
                  partial: false,
                  partialItems: [],
              }
            : figure;
        return answer(selling, plain, resultBacking(plain.pick, buyers));
    }

    /**
     * The whole chain held to the supply of its input and what its end items trade, and judged on their buyers. The
     * chain does not say what catalysts and teas its steps use, so those are not held.
     * @private
     * @returns {Object} The tile's `profit`, `supply` and `backing`
     */
    _judgeChain(item, buyers) {
        if (item.raw === null) return {};
        try {
            const chain = this.decomposeChain(item.itemHrid);
            const terminals = chain?.terminals ?? [];
            const perHour = chain?.seconds > 0 ? 3600 / chain.seconds : 0;
            const bound = boundAlchemyHour({
                perHourAt: (pace) => item.raw * pace,
                itemHrid: item.itemHrid,
                used: perHour,
                sells: terminals.map((out) => ({
                    itemHrid: out.itemHrid,
                    unitsPerHour: out.expected * perHour,
                    revenuePerHour: (out.value ?? 0) * perHour,
                })),
            });
            const lines = terminals.map((out) => ({ itemHrid: out.itemHrid, units: out.expected, value: out.value }));
            return { profit: bound.perHour, supply: bound.supply, backing: linesBacking(lines, buyers) };
        } catch (error) {
            console.error('[Market Sort] Judging a decompose chain failed for', item.itemHrid, error);
            return {};
        }
    }

    /**
     * One action on another catalyst, with the sort's own gear and drinks.
     * @private
     * @returns {Object|null}
     */
    _resultOnCatalyst(itemHrid, action, catalystHrid, actionContext) {
        const { method, withEnhancement } = ALCHEMY_ACTIONS.find((entry) => entry.action === action);
        return alchemyProfitCalculator.restrictedToCatalyst(catalystHrid, () =>
            withEnhancement
                ? alchemyProfitCalculator[method](itemHrid, 0, false, null, actionContext)
                : alchemyProfitCalculator[method](itemHrid, false, null, null, actionContext)
        );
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
     * @param {{backing?: Object|null, supply?: Object|null, swapped?: string, unchecked?: boolean}} [held] - What
     *   holds the figure back; `unchecked`: the market's volume for it was never read
     */
    addProfitIndicator(
        itemDiv,
        profit,
        detail = null,
        partial = false,
        partialItems = [],
        note = '',
        unpositioned = false,
        { backing = null, supply = null, swapped = '', unchecked = false } = {}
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
        const rarely = supply?.rare === true;
        if (profit === null && alchemyMode && !rarely) {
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
        if (unchecked) displayText += '?';
        // Nobody would pay what the profit is figured at
        if (profit > 0 && backing?.backed === false) color = 'rgba(150, 150, 150, 0.8)';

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
            if (supply) indicator.title += `\n${supply.label}: ${supply.detail}`;
            if (swapped) indicator.title += `\n${swapped}`;
            if (backing?.backed === false) indicator.title += `\n${buyersText(backing)}. ${BUYERS_TITLE}`;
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
