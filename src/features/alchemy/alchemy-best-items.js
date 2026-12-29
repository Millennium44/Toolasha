/**
 * Alchemy Best Items
 * Shows a ranked table of all eligible items by profit/hr or XP/hr
 * for the active alchemy type (Coinify, Decompose, Transmute).
 *
 * The ranking itself is not here. Walking `itemDetailMap`, deciding what each
 * alchemy action applies to and asking the profit calculator about every one of
 * them is exactly what the goal planner needs too, so it lives in
 * `alchemy-rankings.js` and this file is the table that draws it. What remains
 * here is presentation: which tab is open, the filters, the sort, the modal.
 */

import config from '../../core/config.js';
import { resolveActionContext } from '../../utils/action-context.js';
import dataManager from '../../core/data-manager.js';
import {
    buysFromProfitData,
    catalystBound,
    catalystRetries,
    SHOP_PRICES_SETTING,
    watchBuys,
} from '../../utils/alchemy-buys.js';
import { heldCoversBuy, HELD_STOCK_HOURS } from '../../utils/held-stock.js';
import storage from '../../core/storage.js';
import marketAPI from '../../api/marketplace.js';
import { netUnitPrice } from './alchemy-drop-price.js';
import { pricesMoved } from '../../utils/price-change.js';
import { formatKMB, formatWithSeparator, formatPercentage, timeReadable } from '../../utils/formatters.js';
import assetManifest from '../../utils/asset-manifest.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import {
    navigateToMarketplace,
    insertTabInOrder,
    removeMaterialTabs,
    setupMarketplaceCleanupObserver,
    visibleTabsContainer,
} from '../../utils/marketplace-tabs.js';
import { getGameObject } from '../../utils/item-navigation.js';
import { coveredByTransmuteCalculator } from '../../utils/book-transmute.js';
import { openAlchemyOnItem, selectAlchemyTab, fillAlchemyCount } from '../../utils/alchemy-navigation.js';
import { openShoppingList } from '../../utils/shopping-list.js';
import { showToast } from '../../utils/toast.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import {
    CAPE_BASE_VALUE_MIRROR,
    CAPE_BASE_VALUE_DECOMPOSE,
    CAPE_BASE_VALUE_SETTING,
    getCapeBaseValue,
    getCapeBaseValueMode,
    isRefinedCape,
    isUntradableCape,
} from '../../utils/untradable-cape.js';
import {
    capProfitRate,
    sellsFromProfitData,
    liquidityMarkerHtml,
    prefetchLiquidity,
    liquidityCapEnabled,
} from '../../utils/liquidity-cap.js';
import { appendCalibrationBadge } from '../../utils/calibration-badge.js';
import {
    applyPricingSideChoice,
    createPricingSideSelect,
    PRICING_SELECT_BACKGROUND,
    PRICING_SIDE_SETTING_KEYS,
    PRICING_SIDE_TOOLTIP_SETTING_KEYS,
    syncPricingSideSelect,
} from '../../utils/pricing-side-select.js';
import { IRONCOW_VALUATION_SETTING, isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { appendMeasuredRate } from './alchemy-measured-rate.js';
import { HIDDEN_KEY_PREFIX, EVENTS_FIELD, applyHiddenChange } from './alchemy-best-items-hidden.js';
import {
    ALCHEMY_TYPES,
    alchemyRankingKey,
    rankAlchemyType,
    rankAlchemyTypeSliced,
    getAlchemyBaseXP,
    calcXpPerAction,
    rowWithCatalyst,
} from './alchemy-rankings.js';
import { valueRowAsMaterials } from './alchemy-self-use-rows.js';
import { lookupMarketPricing } from '../market/alchemy-instead-of-buying.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import { findAlchemyTablist, getAlchemyTabElements, readAlchemyTabType } from './alchemy-tabs.js';
import { decomposeChain, clearDecomposeChainCaches, describeChainPricing } from '../../utils/decompose-chain-value.js';
import {
    RETRANSMUTE_SETTING,
    retransmutePlanSells,
    retransmuteClockPlan,
    clearRetransmuteCaches,
    describeRetransmutePolicy,
    retransmuteGoldRate,
} from '../../utils/retransmute-value.js';
import { effectiveInventory, onReservationsChanged } from '../../utils/inventory-reservations.js';
import tooltipPrices from '../market/tooltip-prices.js';
import selfUseWanted from '../market/self-use-wanted.js';
import { GAME_COLORS, GAME_FRAME, setButtonVariant, styleGameButton } from '../../utils/game-look.js';
import { mutationsTouchSelector } from '../../utils/mutation-filter.js';
import { AlchemyLookupPanel } from './alchemy-best-items-lookup.js';
import { AlchemyKeepListPanel, KEEPLIST_NARROW_CSS } from './alchemy-best-items-keeplist.js';
import { attachMinimize, foldModalBackdrop } from '../../utils/panel-minimize.js';
import {
    BUYERS_TITLE,
    buyersText,
    linesBacking,
    resaleLines,
    resultBacking,
    saleBuyers,
} from '../../utils/alchemy-buyers.js';

/** The setting that remembers which sort the table was last left on */
const SORT_MODE_SETTING = 'alchemy_bestItems_sortMode';

/** The setting for buying the input at the NPC shop's coin price when that beats the market (default on) */
export { SHOP_PRICES_SETTING };

/** The setting for hiding every Decompose row whose item is not gear (default off) */
export const GEAR_ONLY_SETTING = 'alchemy_bestItems_gearOnly';

/**
 * The share of a row's sale revenue that must come from items with no measured volume before the row is marked
 * "volume unknown". Under it (essence and rare-find bonus drops, typically) the figure barely rests on them.
 */
const UNKNOWN_VOLUME_SHARE = 0.1;

/**
 * When more than this share of the distinct items a whole ranking sells have no measured volume, the source is
 * not answering: that is said once under the table and no row is marked. Counted over items, not rows, because
 * every row sells the same few essence and rare finds, and one of those still cached must not stamp the table.
 */
const UNREAD_VOLUME_SHARE = 0.5;

/** How far down the ranking {@link AlchemyBestItems.topSellingItems} looks for a row whose volume could be checked */
const PICK_SEARCH_ROWS = 60;

/** Items named in a "volume unknown" hover before the rest are counted */
const UNKNOWN_VOLUME_NAMED = 3;

/**
 * What a capped row's sweep learned about the volume behind its figure. Coins are not sold, and an untradable
 * output (an assumed cape, a shop-valued token) has no market volume to know. Bought items count as well: an
 * unmeasured one bounds nothing, and marks the row however little it earns.
 * @param {Object} profitData - The row's calculator result
 * @param {Array<{itemHrid: string, revenuePerHour?: number}>} sells - What the cap was asked about
 * @param {Array<{itemHrid: string, enhancementLevel?: number}>} [unmeasured] - From capProfitRate
 * @param {Array<{itemHrid: string}>} [buys] - What the cap was asked about on the buying side
 * @returns {{items: string[], unknown: string[], marked: boolean}|null} Null when the row trades nothing on the
 *   market. `items`: the hrids it trades there. `unknown`: those with no measured volume, bought ones first, then
 *   sold ones biggest first.
 */
function volumeCheckOf(profitData, sells, unmeasured = [], buys = []) {
    const untradable = new Set([
        ...(profitData?.assumedCapes || []).map((cape) => cape?.itemHrid),
        ...(profitData?.shopValuedOutputs || []).map((output) => output?.itemHrid),
    ]);
    const marketSales = sells.filter(
        (sold) =>
            sold.itemHrid !== '/items/coin' &&
            !untradable.has(sold.itemHrid) &&
            dataManager.getItemDetails(sold.itemHrid)?.isTradable === true
    );
    if (!marketSales.length && !buys.length) return null;

    const keyOf = (sold) => `${sold.itemHrid}:${sold.enhancementLevel || 0}`;
    const unbought = unmeasured.filter((entry) => entry.bought);
    const missing = new Set(unmeasured.filter((entry) => !entry.bought).map(keyOf));
    const unknown = marketSales
        .filter((sold) => missing.has(keyOf(sold)))
        .sort((a, b) => (b.revenuePerHour || 0) - (a.revenuePerHour || 0));
    const total = sells.reduce((sum, sold) => sum + (sold.revenuePerHour || 0), 0);
    const unknownRevenue = unknown.reduce((sum, sold) => sum + (sold.revenuePerHour || 0), 0);
    // An item whose earnings are not stated cannot be shown to be small
    const marked =
        unbought.length > 0 ||
        unknown.some((sold) => sold.revenuePerHour === undefined) ||
        (total > 0 && unknownRevenue / total >= UNKNOWN_VOLUME_SHARE);
    return {
        items: [...new Set([...buys, ...marketSales].map((entry) => entry.itemHrid))],
        unknown: [...new Set([...unbought, ...unknown].map((entry) => entry.itemHrid))],
        marked,
    };
}

/**
 * @param {string[]} hrids - Items with no measured volume
 * @returns {string} The first few by name, then "+N more"
 */
function unknownVolumeNames(hrids) {
    const named = hrids
        .slice(0, UNKNOWN_VOLUME_NAMED)
        .map((hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop());
    const more = hrids.length - named.length;
    return `${named.join(', ')}${more > 0 ? ` +${more} more` : ''}`;
}

/**
 * The table's "volume unknown" rule for a figure worked out elsewhere (the Optimizer tab).
 * @param {Object} profitData - The calculator's result
 * @param {Array<{itemHrid: string, enhancementLevel?: number}>} unmeasured - From capProfitRate
 * @returns {string} Names of the items whose volume is unknown, or '' when they barely matter to the figure
 */
export function unknownVolumeItems(profitData, unmeasured) {
    const check = volumeCheckOf(
        profitData,
        sellsFromProfitData(profitData),
        unmeasured,
        buysFromProfitData(profitData)
    );
    return check?.marked ? unknownVolumeNames(check.unknown) : '';
}

/** Your gold per hour (the id the crafting plan and the retransmute figure share) */
const GOLD_RATE_SETTING = 'actionPanel_craftingPlanGoldPerHour';

/** The setting for counting retransmuting in the Transmute tab's Profit/hr (default off) */
export const INCLUDE_RETRANSMUTE_SETTING = 'alchemy_bestItems_retransmute';
/** The setting for valuing the Decompose and Transmute outputs as materials you keep, at buy price (default off) */
export const SELF_USE_SETTING = 'alchemy_bestItems_selfUse';
/** Bound this table's rows by market volume (on unless turned off); only while volume capping is on at all */
export const VOLUME_CAP_SETTING = 'alchemy_bestItems_volumeCap';

/** The display-wide volume cap's setting (liquidity-cap.js's), which this table's cap sits under */
const DISPLAY_CAP_SETTING = 'profitCalc_liquidityCap';

/** A sort older versions had in place of that setting; a saved one is read as the setting */
const OLD_RETRANSMUTE_SORT = 'retransmutePerHour';

/**
 * The table's sort modes, in button order. `decomposeOnly` modes rank the Decompose tab
 * alone: the whole chain only exists for a decompose, so on the other tabs the stored
 * choice is kept but the table falls back to profit.
 */
export const SORT_MODES = [
    { value: 'profit', label: 'Profit/hr' },
    { value: 'xp', label: 'XP/hr' },
    {
        value: 'decomposeChainPerHour',
        label: 'Decompose chain/hr',
        decomposeOnly: true,
        title:
            'Buy the item at its real order price, decompose it and everything it yields (each step on the ' +
            'catalyst/tea setup best for the chain per hour), and sell what is left after market tax. Follows the ' +
            'Buy/Sell price dropdowns: Instant buys at the ask and sells at the bid, Patient buys at the bid and ' +
            'sells at the ask (one tick better with +1 / −1). A price that is only an estimate is never used. ' +
            "Items with an unpriced step show no value and sort last. It differs from the item tooltip's Full " +
            "decompose chain line on purpose: both pick every setup for the whole chain's gold per hour, but the " +
            'tooltip values an item you hold (at its own-use cost, keeping what you mark), while this buys the ' +
            'item at market and sells every output. ' +
            'Chain/hr (own stock) matches the tooltip. A leading ≥ marks a figure with some output or bonus crate content ' +
            "unpriced, counted at zero. In this sort the Profit/hr column shows the chain's own first step.",
    },
    {
        value: 'chainOwnStock',
        label: 'Chain/hr (own stock)',
        decomposeOnly: true,
        title:
            'Only items you hold. Each is valued the way its item tooltip values it: the item at your own-use ' +
            'cost (the cheaper of making it and buying it, under your pricing mode), the chain it yields ' +
            'decomposed on the best setup, and the outputs at your own-use pricing. The figure matches the ' +
            "tooltip's Full decompose chain line. The count beside the name is the copies you hold, less any " +
            'claimed by a goal or plan.',
    },
];

/** The setting that decides whether a mark means keep or sell (self-use-wanted's MARK_MEANING_SETTING) */
const MARK_MEANING_KEY = 'selfUse_markMeaning';

/**
 * The tabs after the three ranked alchemy types: each draws its own panel in place of the ranking.
 * They are never saved as the last type chosen, so the stored choice stays a ranked type.
 */
export const PANEL_TABS = [
    { id: 'lookup', label: 'Lookup' },
    { id: 'keeplist', label: 'Keep list' },
];

/** How long inventory churn settles before the own-stock table redraws */
const INVENTORY_REDRAW_MS = 400;
/** Longest gap between writes of the market-volume sweep's count (also the delay before it first shows) */
const CHECK_PROGRESS_INTERVAL_MS = 250;
/** How long the own-stock sweep and the retransmute figures work before handing the browser a frame */
const WORK_SLICE_MS = 10;
/** Rows bounded between two looks at the clock */
const CAP_CHUNK_ROWS = 10;

/** The sort modes that rank by a whole decompose chain */
/** How long market updates are held before the open table re-ranks, so a burst is one re-rank */
const REPRICE_DEBOUNCE_MS = 1000;

const CHAIN_MODES = new Set(['decomposeChainPerHour', 'chainOwnStock']);

/**
 * A row's place before its profit decides: a profit somebody would pay, one nobody would, a loss.
 * @param {{profitPerHour: number, backed?: boolean}} row
 * @returns {number} Lower first
 */
const profitTier = (row) => (row.profitPerHour < 0 ? 2 : Number(row.backed === false));

/**
 * Look up a stored sort mode, falling back to profit for anything unknown.
 * @param {*} value - A stored or requested mode id
 * @returns {string} A known mode id
 */
export function normalizeSortMode(value) {
    return SORT_MODES.some((mode) => mode.value === value) ? value : 'profit';
}

// Re-exported because this module is where both helpers were first written and
// where other files still import them from.
export { getAlchemyBaseXP, calcXpPerAction };

/**
 * The same warning the action panel prints when an output could not be priced,
 * so a Best Items row does not read as a complete figure when it is a partial one.
 * @param {Object|null} profitData - The calculator's result for the row
 * @returns {string|null} The warning, or null when every output was priced
 */
export function unpricedOutputNote(profitData) {
    const unpriced = Array.isArray(profitData?.unpricedOutputs) ? profitData.unpricedOutputs : [];
    if (unpriced.length === 0) return null;
    const names = unpriced.map((hrid) => dataManager.getItemDetails(hrid)?.name || hrid).join(', ');
    if (profitData.selfUseOutputs) return `No buy price for ${names} — revenue and profit are understated.`;
    return `No market price for ${names} — revenue and profit are understated.`;
}

const CATALYST_LABELS = {
    '/items/catalyst_of_coinification': 'Coinify',
    '/items/catalyst_of_decomposition': 'Decompose',
    '/items/catalyst_of_transmutation': 'Transmute',
    '/items/prime_catalyst': 'Prime',
};

/**
 * The player's current Alchemy skill level, for the level-filter pre-fill and the lookahead.
 * @returns {number} Level, or 1 when skills are unavailable
 */
function getPlayerAlchemyLevel() {
    const alchemySkill = dataManager.getSkills()?.find((s) => s.skillHrid === '/skills/alchemy');
    return alchemySkill?.level || 1;
}

const PREFS_STORE = 'settings';
/** The alchemy type the player last chose inside the modal, per character */
const LAST_TYPE_KEY_PREFIX = 'alchemyBestItems_lastType_';
/** Owner of the marketplace "Return to Best Items" tab, so clearing it never sweeps another feature's tabs */
const RETURN_TAB_OWNER = 'alchemy-best-items';
/** How long after a return trip the table keeps putting the scroll spot back (the table paints more than once) */
const SCROLL_RESTORE_MS = 3000;

/**
 * Whose saved choices these are.
 * @returns {string} Character id, or `'default'` before login
 */
function currentOwner() {
    return dataManager.getCurrentCharacterId?.() || 'default';
}

/**
 * @param {*} type - A candidate alchemy type
 * @returns {boolean} Whether it is one of the tabs this modal ranks
 */
function isKnownType(type) {
    return typeof type === 'string' && ALCHEMY_TYPES.includes(type);
}

/** Phone header rules for the dialog; a media query, so desktop keeps the one-row header */
const BEST_ITEMS_PHONE_CSS = `
@media (max-width: 600px) {
    .mwi-best-hdr { flex-wrap: wrap; gap: 6px; }
    .mwi-best-hdr-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .mwi-best-hdr .toolasha-minimize-btn, .mwi-best-hdr-close { order: 1; flex: none; }
    .mwi-best-hdr-select { order: 2; flex: 1 1 45%; min-width: 0; margin-left: 0 !important; margin-right: 0 !important; }
}
`;

class AlchemyBestItems {
    constructor() {
        this.isInitialized = false;
        this.modal = null;
        this.alchemyTab = null;
        this.tabWatcher = null;
        this.cachedRankings = {}; // { coinify: [...], decompose: [...], transmute: [...] }
        /** What the buying limit read of the held stock at the last ranking (see heldSignature) */
        this.heldAtRanking = {};
        /** Rows worked out on another catalyst, kept across passes (see catalystPass) */
        this.catalystRows = null;
        // Per type, the eligible items the last ranking left out for want of a price
        this.unpricedEligible = {};
        // The item hrids each type's last ranking read a price of: `{hrids: Set, wide: boolean}` or null
        this.rankingReads = {};
        this.sortMode = 'profit'; // a SORT_MODES id
        /** A clicked column header's order, `{column, descending}`, over the sort mode's own; null for none. In memory only */
        this.columnSort = null;
        // Whole-chain figures by item hrid for the current rankings (null = unpriced)
        this.chainValues = new Map();
        this.chainTops = new Map();
        // Why a chain is partial or unpriced, by item hrid: {partial: string[], unpriced: string[]}
        this.chainNotes = new Map();
        // Everything the chain hover explains, by item hrid
        this.chainDetails = new Map();
        // The own-stock sort's figures, per item hrid: {value, top, note, detail, held}. Worked out
        // asynchronously through the item tooltip's own functions, so a missing key means "not yet"
        this.ownStock = new Map();
        this.ownStockSweep = 0;
        this.ownStockRunning = false;
        this.ownStockPromise = null;
        // The worn-gear signature the own-stock figures were worked out under; null before any sweep
        this.ownStockGear = null;
        this.inventoryTimer = null;
        this._onInventoryChange = () => this.handleInventoryChange();
        this.currentType = 'coinify';
        /** The panel tab shown instead of the ranking (a PANEL_TABS id), or null for the ranking */
        this.panel = null;
        /** The Lookup tab, built with the modal */
        this.lookupPanel = null;
        /** The Keep list tab, built with the modal */
        this.keepListPanel = null;
        /** The type the player last chose inside the modal; null until one is read or chosen */
        this.savedType = null;
        /** Hidden item hrids per alchemy type, for the character in {@link prefsOwner} */
        this.hidden = {};
        /** Whose saved choices are in memory; null until they have been read. Hidden is never written before this */
        this.prefsOwner = null;
        /** Bumped by every hide/unhide, so a read that was in flight when one happened does not undo it */
        this.prefsVersion = 0;
        /** Draw the hidden rows too (dimmed). In memory only */
        this.showHidden = false;
        /** Bumped by every openModal and by disable(), so an opening that was overtaken stops after its awaits */
        this.openToken = 0;
        /** The scroll spot to put back after a return trip: {type, top, until} */
        this.pendingScroll = null;
        /** The marketplace "Return to Best Items" tab, its cleanup observer and its wait token */
        this.returnTab = null;
        this.returnObserverStop = null;
        this.returnToken = 0;
        this.timers = createTimerRegistry();
        /** The trailing timer that coalesces a burst of market updates into one re-rank */
        this.repriceTimer = null;
        /** `type:itemHrid` of the row whose breakdown is open, so a redraw puts it back */
        this.openBreakdownKey = null;
        this.itemsSpriteUrl = null;
        this.profitableOnly = false;
        this.searchQuery = '';
        this.filterProfitMin = null;
        this.filterProfitMax = null;
        this.filterPriceMin = null;
        this.filterPriceMax = null;
        this.filterLevelMax = null;
        this.pricingUnsubscribers = [];
        this.profitFilterLabel = null;
        // A market refresh or order-book patch moves the asks and bids the chains were priced on
        // A burst that only re-confirmed prices already held moves no chain
        this._onMarketUpdate = (change) => {
            if (pricesMoved(change)) this.handleMarketUpdate(change);
        };
        // True while a header dropdown writes the pricing settings — see choosePricingSide
        this._applyingPricingChoice = false;
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('alchemy_bestItems')) return;

        this.isInitialized = true;
        this.adoptOldRetransmuteSort();
        this.sortMode = normalizeSortMode(config.getSettingValue(SORT_MODE_SETTING, 'profit'));
        this.addAlchemyTab();
        this.subscribePricingChanges();
        marketAPI.on(this._onMarketUpdate);
    }

    /**
     * Prices moved. The memoised chains drop at once and an open panel re-prices at once; the ranking table re-ranks once the burst has
     * settled, and only when the update touched an item the rankings price.
     * @param {Object} [change] - The market notification's change descriptor, when it carries one
     */
    handleMarketUpdate(change) {
        try {
            // Drop the memoised chains at once so no reader mixes old and new figures
            this.clearChainCaches();
            const open = this.modal && this.modal.style.display !== 'none';
            if (!open) return;
            if (this.panel) {
                this.refreshPanel();
                return;
            }
            if (!this.marketChangeReachesRankings(change)) return;
            // A burst of updates is one re-rank: each would restart a volume sweep and collapse the breakdown
            if (this.repriceTimer !== null) this.timers.cancelTimeout(this.repriceTimer);
            this.repriceTimer = this.timers.scheduleTimeout(() => {
                this.repriceTimer = null;
                this.repriceOpenRankings();
            }, REPRICE_DEBOUNCE_MS);
        } catch (error) {
            console.error('[AlchemyBestItems] Re-pricing after a market update failed:', error);
        }
    }

    /**
     * Re-rank the open table from current prices. Every row's profit/hr was priced when the ranking was
     * built, and the chain and retransmute figures build on it, so every sort needs it.
     */
    repriceOpenRankings() {
        try {
            const open = this.modal && this.modal.style.display !== 'none';
            if (!open || this.panel) return;
            this.invalidateCache();
            this.loadRankings(this.currentType);
        } catch (error) {
            console.error('[AlchemyBestItems] Re-pricing after a market update failed:', error);
        }
    }

    /**
     * Whether a market change can have moved a price the shown rankings read. The chain and retransmute
     * sorts read items beyond the rows' own breakdowns, and a change without a key list is wide: both
     * count as reaching.
     * @param {Object} [change] - The market notification's change descriptor
     * @returns {boolean}
     */
    marketChangeReachesRankings(change) {
        if (!change || change.full !== false || !(change.keys instanceof Set)) return true;
        // A self-use row also reads the contents of its bonus crates, which no row lists
        if (this.isChainMode() || this.retransmuteIncluded() || this.selfUseOn()) return true;
        const rows = this.cachedRankings[this.currentType];
        if (!rows) return true;
        const priced = new Set();
        let tokenShop = false;
        for (const row of rows) {
            priced.add(row.itemHrid);
            const data = row.profitData;
            if (!data) continue;
            for (const list of [data.requirementCosts, data.dropRevenues, data.consumableCosts]) {
                for (const entry of list || []) priced.add(entry.itemHrid);
            }
            if (data.catalystCost?.itemHrid) priced.add(data.catalystCost.itemHrid);
            // An output left out of the revenue for want of a price is in none of the lists above, and a quote
            // arriving for it is exactly the update that changes the row; a shop-valued output reads the
            // item its conversion is priced on
            for (const hrid of data.unpricedOutputs || []) priced.add(hrid);
            for (const shop of data.shopValuedOutputs || []) {
                if (shop?.sourceItemHrid) priced.add(shop.sourceItemHrid);
            }
            // Which shop item a token is worth most through, listed or to buyers, can be any of them
            if (data.shopValuedOutputs?.length) tokenShop = true;
        }
        if (tokenShop) {
            const shop = dataManager.getInitClientData?.()?.labyrinthShopItemDetailMap;
            for (const { itemHrid } of Object.values(shop || {})) priced.add(itemHrid);
        }
        // What the ranking itself read, beyond the rows' lists: a catalyst or tea it priced and rejected
        const reads = this.rankingReads?.[this.currentType];
        if (reads?.wide) return true;
        for (const hrid of reads?.hrids || []) priced.add(hrid);
        for (const key of change.keys) {
            const hrid = String(key).split(':')[0];
            if (priced.has(hrid)) return true;
            // An item the calculator could not cost (no price for the item itself) has no row at all, so none of
            // the sets above names it; the quote that prices it is what brings its row in
            if (this.unpricedEligible[this.currentType]?.has(hrid)) return true;
        }
        return false;
    }

    /**
     * Re-rank when anything that decides the prices changes, so the modal never
     * shows rows priced under a mode the dropdowns no longer name.
     */
    subscribePricingChanges() {
        this.unsubscribePricingChanges();
        const onPricingChange = () => {
            // A header dropdown's own write is handled once, by choosePricingSide
            if (this._applyingPricingChoice) return;
            this.handlePricingChange();
        };
        this.pricingUnsubscribers = [
            ...PRICING_SIDE_SETTING_KEYS.map((key) => config.onSettingChange(key, onPricingChange)),
            config.onSettingChange(IRONCOW_VALUATION_SETTING, onPricingChange),
            // What an untradable cape is assumed to be worth moves every cape row
            config.onSettingChange(CAPE_BASE_VALUE_SETTING, onPricingChange),
            // Cowbells inside a chain's bonus crates are valued by this setting
            config.onSettingChange('expectedValue_includeCowbells', () => this.handleMarketUpdate()),
            // The own-stock figures were priced under the keep list and its meaning
            selfUseWanted.onChange(() => this.handleKeepChange()),
            config.onSettingChange(MARK_MEANING_KEY, () => this.handleKeepChange()),
            // Held counts move as alchemy consumes and produces items
            (() => {
                dataManager.on('items_updated', this._onInventoryChange);
                return () => dataManager.off('items_updated', this._onInventoryChange);
            })(),
            // A claim made or released by a plan emits no items_updated, but changes the spare stock
            onReservationsChanged(() => this.handleInventoryChange()),
            // The auto-fill settings move only the dropdowns' tooltips: no re-rank
            ...PRICING_SIDE_TOOLTIP_SETTING_KEYS.map((key) =>
                config.onSettingChange(key, () => this.updatePricingSelects())
            ),
            config.onSettingsLoaded(onPricingChange),
            // The sort is a setting too: a change made in Settings applies to the open table
            config.onSettingChange(SORT_MODE_SETTING, () => this.handleSortSettingChange()),
            // Shop prices change what every row costs, so it re-ranks like a pricing change
            config.onSettingChange(SHOP_PRICES_SETTING, () => this.handlePricingChange()),
            // The box re-ranks like a pricing change; the figure behind it charges time at the gold rate
            config.onSettingChange(INCLUDE_RETRANSMUTE_SETTING, () => this.handlePricingChange()),
            // Self-use re-values every Decompose and Transmute row, so every held ranking is out of date
            config.onSettingChange(SELF_USE_SETTING, () => this.handlePricingChange()),
            config.onSettingChange(VOLUME_CAP_SETTING, () => this.handlePricingChange()),
            // The display-wide cap bounds these rows too, and can be changed behind a folded table
            config.onSettingChange(DISPLAY_CAP_SETTING, () => this.handlePricingChange()),
            config.onSettingChange('profitCalc_liquidityShare', () => this.handlePricingChange()),
            config.onSettingChange(RETRANSMUTE_SETTING, () => this.handleRetransmuteSettingChange()),
            config.onSettingChange(GOLD_RATE_SETTING, () => this.handleRetransmuteSettingChange()),
            // Gear only hides rows before any chain is worked out: a redraw is all it takes
            config.onSettingChange(GEAR_ONLY_SETTING, () => {
                if (this.modal && this.modal.style.display !== 'none') this.renderTable();
            }),
        ];
    }

    /**
     * The gold rate or the retransmute setting changed: forget the figures, re-rank a table that counts them, and
     * redraw the box either way (the setting hides it, the gold rate changes its note).
     */
    handleRetransmuteSettingChange() {
        try {
            // The Lookup tab charges time at the gold rate too
            if (this.modal && this.modal.style.display !== 'none' && this.panel) this.refreshPanel();
            clearRetransmuteCaches();
            const open = this.modal && this.modal.style.display !== 'none';
            // The rows carry the figure, so a held ranking of the type is out of date even while another tab is up
            if (config.getSetting(INCLUDE_RETRANSMUTE_SETTING)) delete this.cachedRankings.transmute;
            if (!open || this.panel || this.currentType !== 'transmute') return;
            if (config.getSetting(INCLUDE_RETRANSMUTE_SETTING)) this.loadRankings('transmute');
            else this.renderTable();
        } catch (error) {
            console.error('[AlchemyBestItems] Redrawing after a retransmute setting change failed:', error);
        }
    }

    /**
     * The Retransmute/hr sort became the "Include retransmuting" box: a saved one turns the box on and sorts by Profit/hr,
     * the same order as before.
     */
    adoptOldRetransmuteSort() {
        if (config.getSettingValue(SORT_MODE_SETTING, 'profit') !== OLD_RETRANSMUTE_SORT) return;
        config.setSettingValue(INCLUDE_RETRANSMUTE_SETTING, true);
        config.setSettingValue(SORT_MODE_SETTING, 'profit');
    }

    /**
     * Whether Profit/hr counts retransmuting: the Transmute tab, with the box and the retransmute figure both on.
     * @param {string} [alchemyType]
     * @returns {boolean}
     */
    retransmuteIncluded(alchemyType = this.currentType) {
        // Self-use keeps the outputs, so there is nothing to sell or transmute again: it wins when both are ticked
        return (
            alchemyType === 'transmute' &&
            !this.selfUseOn(alchemyType) &&
            Boolean(config.getSetting(RETRANSMUTE_SETTING)) &&
            Boolean(config.getSetting(INCLUDE_RETRANSMUTE_SETTING))
        );
    }

    /**
     * Whether a tab's figures value the outputs as materials you keep: the Decompose and Transmute tabs with the
     * box on. Read as an explicit true, so a missing value is off.
     * @param {string} [alchemyType]
     * @returns {boolean}
     */
    selfUseOn(alchemyType = this.currentType) {
        return (
            (alchemyType === 'decompose' || alchemyType === 'transmute') &&
            config.getSettingValue(SELF_USE_SETTING, false) === true
        );
    }

    /**
     * Follow a sort-mode change made outside the table (Settings). The table's own
     * choice has already set `sortMode`, so it is a no-op there.
     */
    handleSortSettingChange() {
        this.adoptOldRetransmuteSort();
        const next = normalizeSortMode(config.getSettingValue(SORT_MODE_SETTING, 'profit'));
        if (next === this.sortMode) return;
        this.sortMode = next;
        if (this.modal && this.modal.style.display !== 'none') {
            this.renderTable();
            this.refreshOwnStock();
        }
    }

    unsubscribePricingChanges() {
        for (const unsubscribe of this.pricingUnsubscribers) {
            if (typeof unsubscribe === 'function') unsubscribe();
        }
        this.pricingUnsubscribers = [];
        clearTimeout(this.inventoryTimer);
        this.inventoryTimer = null;
    }

    /**
     * The self-use keep list or its meaning changed: the own-stock figures were priced under the old
     * one, so drop them and re-sweep (the redraw finds the missing rows and starts it).
     */
    handleKeepChange() {
        try {
            if (this.modal && this.modal.style.display !== 'none' && this.panel) this.refreshPanel();
            if (this.ownStock.size === 0 && !this.ownStockRunning) return;
            this.ownStock.clear();
            this.ownStockSweep += 1;
            this.ownStockRunning = false;
            this.ownStockPromise = null;
            if (this.modal && this.modal.style.display !== 'none' && this.isOwnStockMode()) this.renderTable();
        } catch (error) {
            console.error('[AlchemyBestItems] Re-pricing after a keep-list change failed:', error);
        }
    }

    /**
     * The inventory moved: redraw the open own-stock table once the churn settles, so rows for used-up
     * stock leave and new stock arrives (the redraw starts a sweep for it). Other sorts do not read it.
     */
    handleInventoryChange() {
        // `items_updated` also fires on equip and unequip, which changes every chain's rates
        this.dropOwnStockIfGearChanged();
        if (!this.modal || this.modal.style.display === 'none') return;
        if (this.panel) {
            // The Lookup tab's held discounts and the Keep list's Owned column read the held counts
            clearTimeout(this.inventoryTimer);
            this.inventoryTimer = setTimeout(() => {
                this.inventoryTimer = null;
                if (this.modal && this.modal.style.display !== 'none' && this.panel) this.refreshPanel();
            }, INVENTORY_REDRAW_MS);
            return;
        }
        if (!this.isOwnStockMode() && !this.volumeCapOn()) return;
        clearTimeout(this.inventoryTimer);
        this.inventoryTimer = setTimeout(() => {
            this.inventoryTimer = null;
            if (!this.modal || this.modal.style.display === 'none' || this.panel) return;
            // Held stock lifts the buying limit, so stock bought or used up moves the figures themselves, on every
            // type already ranked
            const moved =
                this.volumeCapOn() &&
                Object.entries(this.cachedRankings).some(
                    ([type, rows]) => this.heldSignature(rows) !== this.heldAtRanking[type]
                );
            if (moved) {
                this.invalidateCache();
                this.loadRankings(this.currentType);
            } else if (this.isOwnStockMode()) this.renderTable();
        }, INVENTORY_REDRAW_MS);
    }

    /**
     * A signature of what is worn: slot, item and enhancement level, sorted. Plain inventory changes leave it
     * alone, so they do not cost a full re-sweep.
     * @returns {string} The signature
     */
    equipmentSignature() {
        const worn = dataManager.getEquipment?.();
        if (!worn) return '';
        // The buff state version stands for the talismans, which ride on the Map rather than its entries
        const version = dataManager.getBuffStateVersion?.() ?? 0;
        return (
            [...worn.entries()]
                .map(([slot, item]) => `${slot}:${item?.itemHrid ?? ''}:${item?.enhancementLevel ?? 0}`)
                .sort()
                .join('|') + `|v${version}`
        );
    }

    /**
     * Gear changed since the own-stock figures were worked out: they were computed with the old gear's
     * alchemy rates, so drop them and abandon any sweep in flight. The redraw that follows (or the next
     * switch into the sort) finds the rows missing and sweeps again.
     */
    dropOwnStockIfGearChanged() {
        try {
            if (this.ownStockGear === null || this.equipmentSignature() === this.ownStockGear) return;
            this.ownStockGear = null;
            this.ownStock.clear();
            this.ownStockSweep += 1;
            this.ownStockRunning = false;
            this.ownStockPromise = null;
        } catch (error) {
            console.error('[AlchemyBestItems] Re-pricing after a gear change failed:', error);
        }
    }

    /**
     * A pricing setting changed: resync the dropdowns, drop the stale rankings,
     * and re-rank the open tab.
     */
    handlePricingChange() {
        try {
            this.updatePricingSelects();
            this.invalidateCache();
            if (this.modal && this.modal.style.display !== 'none') {
                this.loadRankings(this.currentType);
            }
        } catch (error) {
            console.error('[AlchemyBestItems] Re-ranking after a pricing change failed:', error);
        }
    }

    /**
     * Bring the header's Buy/Sell dropdowns up to date with the pricing
     * settings: the chosen sides, the ticks, and the naming convention.
     */
    updatePricingSelects() {
        if (!this.modal) return;
        for (const select of this.modal.querySelectorAll('[data-mwi-pricing-side]')) {
            syncPricingSideSelect(select);
        }
    }

    /**
     * A header dropdown was changed: write the settings, then resync and
     * re-rank once. Writing the mode and a tick fires this module's listeners
     * once per setting written, which would re-rank twice; those are held
     * off while the write runs.
     * @param {'buy'|'sell'} side - Which dropdown
     * @param {'instant'|'patient'|'patientTick'} choice - The option chosen
     */
    choosePricingSide(side, choice) {
        this._applyingPricingChoice = true;
        try {
            applyPricingSideChoice(side, choice);
        } finally {
            this._applyingPricingChoice = false;
        }
        this.handlePricingChange();
    }

    disable() {
        try {
            this.unsubscribePricingChanges();
            marketAPI.off(this._onMarketUpdate);
            if (this.tabWatcher) {
                this.tabWatcher();
                this.tabWatcher = null;
            }
            if (this.alchemyTab?.parentNode) {
                this.alchemyTab.remove();
                this.alchemyTab = null;
            }
            this.endCheckProgress(null);
            this.unmountPanels();
            if (this.modal?.parentNode) this.modal.remove();
            this.minimizeCtl?.destroy();
            this.minimizeCtl = null;
            this.modal = null;
            this.cachedRankings = {};
            this.catalystRows = null;
            // An opening still waiting on storage must not draw into a modal that is gone
            this.openToken++;
            this.clearReturnControl();
            this.timers.clearAll();
            this.repriceTimer = null;
            this.openBreakdownKey = null;
            // The next login (or re-enable) reads the saved choices again, whoever it is for
            this.prefsOwner = null;
            this.savedType = null;
            this.hidden = {};
            this.showHidden = false;
            this.pendingScroll = null;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Alchemy Best Items] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Inject "Best Items" tab into the alchemy tab bar
     */
    addAlchemyTab() {
        const ensureTabExists = () => {
            // The panel's own strip first, so a translated client finds it too; the first tablist on the
            // page is the fallback for a strip whose container cannot be found
            const alchemyStrip = findAlchemyTablist();
            const tablist = alchemyStrip || document.querySelector('[role="tablist"]');
            if (!tablist) return;

            // Clone an existing tab for structure: the Coinify tab by its label, else (a translated client)
            // the game's first tab, which is Coinify
            const referenceTab =
                Array.from(tablist.children).find(
                    (btn) => btn.textContent.includes('Coinify') && !btn.dataset.mwiBestItemsTab
                ) || (alchemyStrip ? getAlchemyTabElements()[0] : null);
            // Verify this is the alchemy tablist
            if (!referenceTab || referenceTab.dataset.mwiBestItemsTab) return;

            // Already injected?
            if (tablist.querySelector('[data-mwi-best-items-tab="true"]')) return;

            const tab = referenceTab.cloneNode(true);
            tab.setAttribute('data-mwi-best-items-tab', 'true');
            tab.classList.remove('Mui-selected');
            tab.setAttribute('aria-selected', 'false');
            tab.setAttribute('tabindex', '-1');

            // Set label
            const badge = tab.querySelector('.TabsComponent_badge__1Du26');
            if (badge) {
                const badgeSpan = badge.querySelector('.MuiBadge-badge');
                badge.textContent = '';
                badge.appendChild(document.createTextNode('Best Items'));
                if (badgeSpan) badge.appendChild(badgeSpan);
            } else {
                tab.textContent = 'Best Items';
            }

            tab.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.openModal();
            });

            tablist.appendChild(tab);
            this.alchemyTab = tab;
        };

        // Watch for DOM changes that recreate the tablist
        if (!this.tabWatcher) {
            this.tabWatcher = createMutationWatcher(
                document.body,
                (mutations) => {
                    if (!mutationsTouchSelector(mutations, '[role="tablist"]')) return;
                    if (this.alchemyTab && !document.body.contains(this.alchemyTab)) {
                        this.alchemyTab = null;
                    }
                    ensureTabExists();
                },
                { childList: true, subtree: true }
            );
        }

        ensureTabExists();
    }

    /**
     * Detect which alchemy tab is active
     * @returns {string} 'coinify', 'decompose', or 'transmute'
     */
    detectAlchemyType() {
        const tabContainer = document.querySelector('[class*="AlchemyPanel_tabsComponentContainer"]');
        const selectedTab = tabContainer?.querySelector('[role="tab"][aria-selected="true"]');
        const text = selectedTab?.textContent?.trim()?.toLowerCase() || '';

        if (text.includes('decompose')) return 'decompose';
        if (text.includes('transmute')) return 'transmute';
        // A translated client has no English label to match: the tab's position says which it is
        if (!text.includes('coinify')) {
            const byPosition = readAlchemyTabType();
            if (byPosition === 'decompose' || byPosition === 'transmute') return byPosition;
        }
        return 'coinify';
    }

    /**
     * Calculate rankings for a given alchemy type
     *
     * Delegated whole to `alchemy-rankings.js` — the table and the goal planner
     * have to agree about what alchemy pays, and the only way to guarantee that
     * is for there to be one loop.
     *
     * @param {string} alchemyType - 'coinify', 'decompose', or 'transmute'
     * @returns {Array} Array of item results, in itemDetailMap order
     */
    calculateRankings(alchemyType) {
        // The eligible items left out for want of a price: a quote for one is what brings its row in
        const unpriced = new Set();
        const rows = rankAlchemyType(alchemyType, { shopPrices: this.shopPricesOn(), unpricedInto: unpriced });
        this.unpricedEligible[alchemyType] = unpriced;
        return this.withBuyers(this.selfUseOn(alchemyType) ? this.valueAsMaterials(rows, alchemyType) : rows);
    }

    /**
     * Every row told whether what it sells has real buyers near the price its profit is figured at (`backed`, and
     * `buyersPay` per input unit; `alchemy-buyers.js`). No figure changes. A retransmuting row is judged on what the
     * whole plan ends up selling, and kept outputs need no buyer.
     * @param {Array<Object>} rows - Ranking rows, of any stage
     * @returns {Array<Object>} The same rows
     */
    withBuyers(rows) {
        const buyers = saleBuyers();
        for (const row of rows) {
            let backing = { backed: true, buyersPay: null };
            if (buyers && !row.selfUse) {
                const plan = row.retransmute;
                const sells = plan ? retransmutePlanSells(row.profitData, plan) : null;
                if (sells) {
                    // The units are over the first attempts' hour and the extra attempts' time together
                    const actions = row.profitData.actionsPerHour / (1 + plan.extraHours);
                    const bulk = row.profitData.requirementCosts?.[0]?.count || 1;
                    const lines = resaleLines(sells, 1, (itemHrid) => {
                        const bonus = row.profitData.dropRevenues.find(
                            (drop) => drop.itemHrid === itemHrid && (drop.isRare || drop.isEssence)
                        );
                        return {
                            isRare: bonus?.isRare,
                            // What the plan credits a copy with, a usual price where nobody lists it
                            credited: bonus ? bonus.price : (buyers.creditOf(itemHrid) ?? 0),
                        };
                    });
                    backing = linesBacking(lines, buyers, actions * bulk);
                } else {
                    backing = resultBacking(row.profitData, buyers);
                }
            }
            row.backed = backing.backed;
            row.buyersPay = backing.buyersPay;
        }
        return rows;
    }

    /**
     * What buyers pay for a row whose Profit/hr rests on asking prices nobody meets.
     * @param {Object} item - A ranking row
     * @returns {string} Empty for one with real buyers, and where a chain sort shows another setup's step
     */
    buyersNote(item) {
        return this.differentChainStep(item) === null ? buyersText(item) : '';
    }

    /**
     * Every row of a ranking re-valued with its outputs kept (see alchemy-self-use-rows.js). A row that cannot be
     * valued that way is left out rather than shown at the seller's figure under a self-use heading.
     * @param {Array<Object>} rows - From rankAlchemyType
     * @param {'decompose'|'transmute'} alchemyType
     * @returns {Array<Object>}
     */
    valueAsMaterials(rows, alchemyType) {
        try {
            const { askOf, containerValue } = lookupMarketPricing();
            const valued = [];
            for (const row of rows) {
                const kept = valueRowAsMaterials(row, {
                    actionType: alchemyType,
                    details: dataManager.getItemDetails(row.itemHrid),
                    priceOf: askOf,
                    containerValue,
                });
                if (kept) valued.push(kept);
            }
            return valued;
        } catch (error) {
            console.error('[AlchemyBestItems] Valuing the outputs as materials failed:', error);
            return [];
        }
    }

    /**
     * A Transmute row with its profit counted with retransmuting, per hour of the clock, where that adds anything.
     * `retransmute` is the plan that figure belongs to; `profitData` stays the calculator's plain result. A row with no such figure (no gold rate, nothing worth transmuting again) is kept as is.
     * @param {Object} row - A ranking row
     * @returns {Object}
     */
    withRetransmute(row) {
        let outcome = null;
        try {
            outcome = row.profitData ? retransmuteClockPlan(row.profitData) : null;
        } catch (error) {
            console.error('[AlchemyBestItems] The retransmute figure failed:', error);
        }
        if (outcome?.status !== 'ok' || !outcome.differs || !Number.isFinite(outcome.clockPerHour)) return row;
        return {
            ...row,
            profitPerHour: outcome.clockPerHour,
            plainProfitPerHour: row.profitPerHour,
            retransmute: outcome,
        };
    }

    /**
     * {@link withRetransmute} over a whole ranking, a slice at a time: every row reads a dozen books' terms, so in one go
     * a full Transmute ranking freezes the page.
     * @param {Array<Object>} rows
     * @param {() => boolean} isCurrent - False once another ranking has replaced this one
     * @returns {Promise<Array<Object>>}
     */
    async withRetransmutes(rows, isCurrent) {
        const counted = [];
        let sliceStart = Date.now();
        for (const row of rows) {
            counted.push(this.withRetransmute(row));
            if (Date.now() - sliceStart < WORK_SLICE_MS) continue;
            await yieldToBrowser();
            if (!isCurrent()) return rows;
            sliceStart = Date.now();
        }
        return counted;
    }

    /**
     * What a row sells per hour, for the volume cap. With retransmuting, what the whole plan ends up selling over the
     * hour of first attempts and the extra attempts' own time, its earnings by the clock hour as Profit/hr is.
     * @param {Object} entry - A ranking row
     * @returns {Array<{itemHrid: string, unitsPerHour: number, revenuePerHour: number}>}
     */
    rowSells(entry) {
        if (!entry.retransmute) return sellsFromProfitData(entry.profitData);
        const hours = 1 + entry.retransmute.extraHours;
        return retransmutePlanSells(entry.profitData, entry.retransmute).map((sold) => ({
            ...sold,
            revenuePerHour: sold.revenuePerHour / hours,
        }));
    }

    /**
     * What a row has to buy per running hour, for the volume cap, its retransmute plan's extra attempts counted.
     * @param {Object} entry - A ranking row
     * @returns {ReturnType<typeof buysFromProfitData>}
     */
    rowBuys(entry) {
        return buysFromProfitData(entry.profitData, entry.retransmute);
    }

    /**
     * How far held stock reaches into a day of each bought item's use, in tenths: what an inventory change has to
     * move before the figures are worth working out again.
     * @param {Array<Object>} rows
     * @returns {string}
     */
    heldSignature(rows) {
        const parts = new Set();
        for (const row of rows || []) {
            // The plain hourly use, so the same row reads alike whether it has been given a retransmute plan yet
            const picks = [row.profitData, row.firstProfitData].filter(Boolean);
            for (const bought of picks.flatMap((data) => buysFromProfitData(data))) {
                const tenths = Math.floor((bought.held / (bought.unitsPerHour * HELD_STOCK_HOURS)) * 10);
                if (tenths > 0) parts.add(`${bought.itemHrid}:${bought.enhancementLevel || 0}:${Math.min(10, tenths)}`);
            }
        }
        return [...parts].sort().join(',');
    }

    /**
     * Where the catalyst is what cannot be bought, the other catalysts and none are held to the market too, and the
     * best is the answer: the catalyst was picked before any limit.
     * @param {Object} entry - A ranking row
     * @param {Object} first - `entry` as {@link capRowAsAssumed} answered it
     * @param {Object} pass - From {@link catalystPass}
     * @param {() => (Promise<void>|null)} breathe - Hands the page a turn when this stretch of work has run long
     * @returns {Promise<Object>}
     */
    async capRowOnOtherCatalysts(entry, first, pass, breathe) {
        let best = first;
        const used = entry.profitData?.winningCatalystHrid || null;
        for (const hrid of catalystRetries(first.liquidityLimit, entry.action, used)) {
            const pause = breathe();
            if (pause) await pause;
            const other = this.rowOnCatalyst(entry, hrid, pass);
            if (!other) continue;
            const held = await this.capRowAsAssumed(other);
            if (held.profitPerHour > best.profitPerHour) {
                // The first pick's figures stay, so stock of its catalyst still counts as a change
                best = { ...held, catalystInstead: first.liquidityLimit.itemHrid, firstProfitData: entry.profitData };
            }
        }
        return best;
    }

    /**
     * What one bounding pass shares between its rows' other catalysts: the gear and drinks, read once, and the rows
     * already worked out under the same prices and setup, so a repaint solves nothing twice.
     * @returns {{actionContext: Object|null, rows: Map<string, Object|null>}}
     */
    catalystPass() {
        let actionContext = null;
        try {
            actionContext = resolveActionContext('/action_types/alchemy');
        } catch {
            // The calculator resolves its own, as in the sweep
        }
        const stamp = [alchemyRankingKey(), marketAPI.priceVersion, retransmuteGoldRate(), this.shopPricesOn()].join(
            '|'
        );
        if (this.catalystRows?.stamp !== stamp) this.catalystRows = { stamp, rows: new Map() };
        return { actionContext, rows: this.catalystRows.rows };
    }

    /**
     * A row worked out again on another catalyst, valued the way the row was.
     * @param {Object} entry - A ranking row
     * @param {string|null} catalystHrid
     * @param {Object} pass - From {@link catalystPass}
     * @returns {Object|null}
     */
    rowOnCatalyst(entry, catalystHrid, pass) {
        const { retransmute, plainProfitPerHour: _plain, marketProfitPerHour: _market, selfUse, ...row } = entry;
        const level = entry.profitData?.enhancementLevel || 0;
        const key = [
            entry.action,
            entry.itemHrid,
            level,
            catalystHrid,
            Boolean(selfUse),
            Boolean(retransmute),
            entry.profitData?.profitPerHour,
            entry.profitPerHour,
        ].join('|');
        if (pass.rows.has(key)) return pass.rows.get(key);
        let other = rowWithCatalyst(row, catalystHrid, {
            shopPrices: this.shopPricesOn(),
            actionContext: pass.actionContext,
        });
        if (other && selfUse) other = this.valueAsMaterials([other], entry.action)[0] ?? null;
        if (other && retransmute) other = this.withRetransmute(other);
        pass.rows.set(key, other);
        return other;
    }

    /**
     * One row bounded by market volume, on the catalyst it already assumes. Retransmuting is the player's choice, so
     * where the volume left it worth less than selling every output, the row goes back to that.
     * @param {Object} entry - A ranking row
     * @returns {Promise<Object>}
     */
    async capRowAsAssumed(entry) {
        // Kept outputs are not sold, but what goes in still has to be bought
        const sells = entry.selfUse ? [] : this.rowSells(entry);
        const buys = this.rowBuys(entry);
        const capped = await capProfitRate({ goldPerHour: entry.profitPerHour, sells, buys });
        const limited = capped.capped
            ? {
                  ...entry,
                  profitPerHour: capped.goldPerHour,
                  uncappedProfitPerHour: entry.profitPerHour,
                  liquidityLimit: capped.limit,
              }
            : entry;
        // A rate that earns nothing is never checked
        const volumeCheck =
            entry.profitPerHour > 0 ? volumeCheckOf(entry.profitData, sells, capped.unmeasured, buys) : null;
        const bounded = volumeCheck ? { ...limited, volumeCheck } : limited;
        if (!entry.retransmute) return bounded;
        const { retransmute: _retransmute, plainProfitPerHour, ...row } = entry;
        const plain = await this.capRowAsAssumed({ ...row, profitPerHour: plainProfitPerHour });
        if (plain.profitPerHour >= bounded.profitPerHour) return { ...plain, retransmuteDeclined: true };
        return { ...bounded, plainProfitPerHour: plain.profitPerHour };
    }

    /**
     * Whether the NPC shop's coin price counts as a way to buy the input (the "Include shop prices" option).
     * @returns {boolean} True unless the player turned it off
     */
    shopPricesOn() {
        return config.getSettingValue(SHOP_PRICES_SETTING, true) !== false;
    }

    /**
     * Whether this table's rows are bounded by market volume: its own box, under the display-wide setting.
     * @returns {boolean}
     */
    volumeCapOn() {
        return liquidityCapEnabled() && config.getSettingValue(VOLUME_CAP_SETTING, true) !== false;
    }

    /**
     * Whether the Decompose tab hides every item that is not gear (the "Gear only" option).
     * @returns {boolean}
     */
    gearOnlyOn() {
        return config.getSettingValue(GEAR_ONLY_SETTING, false) === true;
    }

    /**
     * The same rankings, with each row's displayed pace bounded by how fast its
     * outputs actually trade.
     *
     * A decompose quoted at billions per hour on an essence that sells once a
     * week is a real margin at a fictional pace, and a ranking sorts by pace.
     * Rows are copied rather than edited — `rankAlchemyType`'s own results stay
     * raw for anything else that asks it — and a bounded row carries the raw
     * figure on `uncappedProfitPerHour` and the marker payload on
     * `liquidityLimit`, which `renderTable` must always draw.
     *
     * Every row's outputs are warmed into the shared volume cache
     * ({@link prefetchLiquidity}, one bounded queue) before any row is capped,
     * so a hundred rows asking about one item apiece queue onto the same
     * handful of concurrent slots instead of one row's fetch alone occupying a
     * slot while ninety-nine more wait their turn behind it. Every row is then
     * capped off that now-warm cache — no further network wait — so the order
     * work resolves in has no bearing on the order it is returned in: `bounded`
     * is written by index, matching the ranking `rankings` came in as.
     *
     * @param {Array<Object>} rankings - From {@link calculateRankings}
     * @param {(done: number, total: number) => void} [onProgress] - Distinct items looked up so far
     * @param {() => boolean} [isCurrent] - False once the answer is no longer wanted
     * @returns {Promise<Array<Object>>} The rows, bounded where the market binds
     */
    async withLiquidityCaps(rankings, onProgress, isCurrent = () => true) {
        const list = rankings || [];
        if (!this.volumeCapOn()) return [...list];
        const bounded = new Array(list.length);

        // With every volume in the cache nothing below waits on anything, so the page is handed its turns here
        let sliceStart = Date.now();
        const breathe = () => {
            if (Date.now() - sliceStart < WORK_SLICE_MS) return null;
            return yieldToBrowser().then(() => {
                sliceStart = Date.now();
            });
        };
        const items = [];
        for (const entry of list) {
            const pause = breathe();
            if (pause) await pause;
            // Kept outputs are not sold. A row that earns nothing is never bounded, so it asks nothing about buying
            const traded = entry.selfUse
                ? []
                : [...this.rowSells(entry), ...(entry.retransmute ? sellsFromProfitData(entry.profitData) : [])];
            if (entry.profitPerHour > 0) {
                traded.push(...this.rowBuys(entry).filter((bought) => !heldCoversBuy(bought)));
            }
            for (const item of traded) {
                items.push({ itemHrid: item.itemHrid, enhancementLevel: item.enhancementLevel || 0 });
            }
        }
        await prefetchLiquidity(items, onProgress);

        const failed = (index, error) => {
            console.error('[AlchemyBestItems] Bounding a row by market volume failed:', error);
            bounded[index] = list[index];
        };
        for (let next = 0; next < list.length && isCurrent(); next += CAP_CHUNK_ROWS) {
            await Promise.all(
                list.slice(next, next + CAP_CHUNK_ROWS).map(async (entry, offset) => {
                    try {
                        bounded[next + offset] = await this.capRowAsAssumed(entry);
                    } catch (error) {
                        failed(next + offset, error);
                    }
                })
            );
            const pause = breathe();
            if (pause) await pause;
        }

        let pass = null;
        for (let index = 0; index < list.length && isCurrent(); index++) {
            if (!catalystBound(bounded[index]?.liquidityLimit)) continue;
            try {
                pass ??= this.catalystPass();
                bounded[index] = await this.capRowOnOtherCatalysts(list[index], bounded[index], pass, breathe);
            } catch (error) {
                failed(index, error);
            }
        }

        return bounded;
    }

    /**
     * The bought items of a row whose held stock shaped its figure: stock held, or too little of it on sale.
     * @param {Object} row - A bounded row
     * @returns {ReturnType<typeof buysFromProfitData>}
     */
    stockRead(row) {
        if (!this.volumeCapOn()) return [];
        const left = buysFromProfitData(row.firstProfitData).filter((b) => b.itemHrid === row.catalystInstead);
        return [...this.rowBuys(row), ...left].filter(
            (b) =>
                b.held > 0 ||
                b.itemHrid === row.catalystInstead ||
                row.liquidityLimit?.shopItems?.includes(b.itemHrid) ||
                (row.liquidityLimit?.kind === 'buying' && b.itemHrid === row.liquidityLimit.itemHrid)
        );
    }

    /**
     * What {@link topSellingItems} depends on: the ranking's own inputs, and this table's options that change it.
     * @returns {string}
     */
    topItemsKey() {
        const hidden = ALCHEMY_TYPES.map((type) => (this.hidden[type] || []).join(','));
        return [
            alchemyRankingKey(),
            this.shopPricesOn(),
            this.volumeCapOn(),
            this.gearOnlyOn(),
            config.getSettingValue('profitCalc_liquidityShare', 25),
            this.prefsOwner,
            ...hidden,
        ].join('|');
    }

    /**
     * The most profitable items to run now across alchemy types, for a reader outside this table. The table's own
     * rows and rules: its pricing, shop prices, volume cap, hidden items and Gear only. Every figure is for selling the
     * outputs, so the self-use and retransmute boxes are not applied.
     *
     * A cap only ever lowers a figure, so rows are volume-checked from the top and the checking stops once enough of
     * them hold above everything unchecked: the same answer as checking the whole table, for a handful of lookups.
     *
     * A row whose main sales have no volume reading keeps its uncapped figure, often the biggest on the list just
     * because nobody trades it. It is still listed (marked, as in the table), but `pick` is the best row that was
     * checked, so nothing downstream leans on an unchecked one by default.
     *
     * @param {number} count - How many to return
     * @param {Object} [options]
     * @param {Array<string>} [options.types] - Alchemy types to rank
     * @param {() => boolean} [options.isCurrent] - False once the answer is no longer wanted
     * @returns {Promise<{rows: Array<Object>, pick: Object|null}|null>} `rows` earn gold, best first. `pick` is null
     *   when none does. Null when it was abandoned
     */
    async topSellingItems(count, { types = ALCHEMY_TYPES, isCurrent = () => true } = {}) {
        await this.loadPrefs();
        if (!isCurrent()) return null;

        let sliceStart = Date.now();
        const breathe = () => {
            if (Date.now() - sliceStart < WORK_SLICE_MS) return null;
            return yieldToBrowser().then(() => {
                sliceStart = Date.now();
            });
        };
        const rows = [];
        for (const type of types) {
            const ranked = await rankAlchemyTypeSliced(type, { shopPrices: this.shopPricesOn() }, breathe);
            if (!isCurrent()) return null;
            for (const row of ranked) {
                if (!(row.profitPerHour > 0) || this.isHidden(type, row.itemHrid)) continue;
                const gearOnly = type === 'decompose' && this.gearOnlyOn();
                if (gearOnly && !dataManager.getItemDetails(row.itemHrid)?.equipmentDetail) continue;
                rows.push(row);
            }
        }
        const byProfit = (a, b) => b.profitPerHour - a.profitPerHour || b.xpPerHour - a.xpPerHour;
        rows.sort(byProfit);

        let best = [];
        let pick = null;
        let anyMeasured = !this.volumeCapOn();
        /** The held stock the answer leaned on, by item and level */
        const watched = new Map();
        for (let next = 0; next < rows.length; next += count) {
            const beatsRest = (row) => Boolean(row) && row.profitPerHour >= rows[next].profitPerHour;
            // With nothing measured after two rounds the source is not answering, and asking on would find nothing
            const searching = next < (anyMeasured ? PICK_SEARCH_ROWS : 2 * count) && !beatsRest(pick);
            if (beatsRest(best[count - 1]) && !searching) break;
            const bounded = await this.withLiquidityCaps(rows.slice(next, next + count));
            if (!isCurrent()) return null;
            // Counted before the losers go: a row nothing can be bought or sold for is measured too
            // One entry per rate too: stock that already covers a light user may still bind a heavy one
            for (const bought of bounded.flatMap((row) => this.stockRead(row))) {
                watched.set(`${bought.itemHrid}:${bought.enhancementLevel || 0}:${bought.unitsPerHour}`, bought);
            }
            anyMeasured ||= bounded.some(({ volumeCheck: v }) => v && v.unknown.length < v.items.length);
            const checked = bounded.filter((row) => row.profitPerHour > 0);
            best = [...best, ...checked].sort(byProfit).slice(0, count);
            pick = [pick, ...checked].filter((row) => row && !row.volumeCheck?.marked).sort(byProfit)[0] ?? null;
        }
        // The one picked is offered too, in place of the last when it ranks below the list
        if (pick && !best.includes(pick)) best = [...best.slice(0, count - 1), pick];
        return {
            rows: best,
            pick: pick ?? best[0] ?? null,
            ...(watched.size ? { watch: watchBuys([...watched.values()]) } : {}),
        };
    }

    /**
     * Take ownership of the "Checking market volume…" line for one sweep, blanking any older count.
     * @param {Object} owner - The sweep's cached rows array (its identity)
     */
    startCheckProgress(owner) {
        this.endCheckProgress(this.checkProgressOwner);
        this.checkProgressOwner = owner;
    }

    /**
     * Record how far a sweep has got. Writes are throttled and never made at once, so a sweep that
     * finishes at once (every volume already known) never flashes a count.
     * @param {Object} owner - The sweep reporting
     * @param {number} done - Distinct items looked up
     * @param {number} total - Distinct items to look up
     */
    reportCheckProgress(owner, done, total) {
        if (this.checkProgressOwner !== owner) return;
        this.checkProgressLatest = { done, total };
        if (this.checkProgressTimer) return;
        this.checkProgressTimer = setTimeout(() => {
            this.checkProgressTimer = null;
            const latest = this.checkProgressLatest;
            const el = this.modal?.querySelector('[data-mwi-check-progress]');
            if (!latest || !el || this.checkProgressOwner !== owner) return;
            el.textContent = `Checking market volume… ${latest.done} / ${latest.total}`;
            el.style.display = '';
        }, CHECK_PROGRESS_INTERVAL_MS);
    }

    /**
     * Clear the count — only if `owner` still holds the line (null clears whoever does).
     * @param {Object|null} owner - The sweep that ended
     */
    endCheckProgress(owner) {
        if (owner && this.checkProgressOwner !== owner) return;
        clearTimeout(this.checkProgressTimer);
        this.checkProgressTimer = null;
        this.checkProgressOwner = null;
        this.checkProgressLatest = null;
        const el = this.modal?.querySelector('[data-mwi-check-progress]');
        if (el) {
            el.textContent = '';
            el.style.display = 'none';
        }
    }

    /**
     * Rank a type and paint it immediately, then bound it by market volume in
     * the background and repaint once that lands.
     *
     * `calculateRankings` is synchronous — nothing about it touches the
     * network — so there was never a reason the table had to sit blank until
     * every row's liquidity check had also answered. Rows paint now, each
     * carrying its true uncapped figure, retransmuting not yet counted (never a zero standing in for "not
     * known yet") and `capPending: true`; {@link withLiquidityCaps} then runs
     * in the background, and the table is redrawn once with the bounded
     * figures when it settles.
     *
     * @param {string} alchemyType - 'coinify', 'decompose', or 'transmute'
     * @returns {Promise<void>} Resolves once the background sweep has settled
     *   and repainted — callers are not required to await it, since the whole
     *   point is that the raw ranking is already on screen by the time this
     *   returns
     */
    loadRankings(alchemyType) {
        if (this.panel) {
            // A panel tab ranks nothing: it works its own figures out again
            this.renderPanel();
            this.refreshPanel();
            return Promise.resolve();
        }
        // Tea, gear and prices may have moved since the chains were last worked out
        this.clearChainCaches();
        // Every price the ranking reads, rejected catalyst and tea candidates included, so a market change to any
        // of them re-ranks (see marketChangeReachesRankings)
        const recorder = typeof marketAPI.recordPriceReads === 'function' ? marketAPI.recordPriceReads() : null;
        let raw;
        try {
            raw = this.calculateRankings(alchemyType);
        } finally {
            recorder?.stop();
        }
        this.rankingReads[alchemyType] = recorder
            ? { hrids: new Set([...recorder.keys].map((key) => String(key).split(':')[0])), wide: recorder.wide }
            : null;
        // What the buying limit is about to read, to tell a later inventory change that matters from one that does not
        this.heldAtRanking[alchemyType] = this.volumeCapOn() ? this.heldSignature(raw) : '';
        const pending = raw.map((entry) => ({ ...entry, capPending: true }));
        this.cachedRankings[alchemyType] = pending;
        this.renderTable();
        this.refreshOwnStock();

        // The sweep can take minutes on a big type: show how far it has got. `pending` is
        // this sweep's identity, so an older sweep can never write over a newer one's count.
        this.startCheckProgress(pending);

        const isCurrent = () => this.cachedRankings[alchemyType] === pending;
        const cap = (rows) =>
            this.withLiquidityCaps(rows, (done, total) => this.reportCheckProgress(pending, done, total), isCurrent);
        const sweep = this.retransmuteIncluded(alchemyType)
            ? this.withRetransmutes(raw, isCurrent).then((rows) => (isCurrent() ? cap(rows) : rows))
            : cap(raw);
        return sweep
            .then((bounded) => {
                // A tab switch, or a reopen, since this sweep started would have
                // replaced the cached array already — a sweep landing late has
                // nothing current left to write into.
                this.endCheckProgress(pending);
                if (this.cachedRankings[alchemyType] !== pending) return;
                // A row may now buy another catalyst than the ranking read. Stock that moved during the sweep is
                // left as a difference, so the next inventory change ranks again
                if (this.volumeCapOn() && this.heldSignature(raw) === this.heldAtRanking[alchemyType]) {
                    this.heldAtRanking[alchemyType] = this.heldSignature(bounded);
                }
                // The volume limit and retransmuting may have changed what a row sells
                this.cachedRankings[alchemyType] = this.withBuyers(bounded);
                if (this.modal && this.modal.style.display !== 'none' && this.currentType === alchemyType) {
                    this.renderTable();
                }
            })
            .catch((error) => {
                // withLiquidityCaps already catches every row's own failure;
                // this is a second net (the volume module failing to load, say)
                // so a rejection cannot leave the type stuck showing
                // "checking…" forever: the raw rows settle unbounded.
                console.error('[AlchemyBestItems] Bounding rankings by market volume failed:', error);
                this.endCheckProgress(pending);
                if (this.cachedRankings[alchemyType] !== pending) return;
                this.cachedRankings[alchemyType] = raw;
                if (this.modal && this.modal.style.display !== 'none' && this.currentType === alchemyType) {
                    this.renderTable();
                }
            });
    }

    /**
     * Open the modal with rankings for the current alchemy type
     */
    async openModal(options = {}) {
        const token = ++this.openToken;
        const owner = currentOwner();
        await this.loadPrefs();
        // Overtaken by a later opening or a disable, or the character changed while storage was read
        if (token !== this.openToken || owner !== currentOwner()) return;

        // An explicit type (the return trip) wins, then the last type chosen inside the modal, then the
        // alchemy tab the game is on
        // The return trip names a ranked type: it leaves any panel tab
        if (isKnownType(options.type)) this.leavePanel();
        if (isKnownType(options.type)) this.currentType = options.type;
        else if (isKnownType(this.savedType)) this.currentType = this.savedType;
        else this.currentType = this.detectAlchemyType();
        if (options.scrollTop > 0) {
            this.pendingScroll = {
                type: this.currentType,
                top: options.scrollTop,
                until: Date.now() + SCROLL_RESTORE_MS,
            };
        } else {
            this.pendingScroll = null;
        }

        // Ensure sprite URL is loaded for catalyst icons
        if (!this.itemsSpriteUrl) {
            this.itemsSpriteUrl = await assetManifest.getSpriteUrl('items');
            if (token !== this.openToken) return;
        }

        if (!this.modal) {
            this.createModal();
        } else if (config.getSetting('alchemyBestItems_prefillLevelFilter')) {
            // The modal is reused across openings; the prefill promises the level the
            // player has now, so a level gained since the last open moves the filter
            const playerLevel = getPlayerAlchemyLevel();
            const levelMax = this.modal.querySelector('[data-mwi-level-max]');
            if (levelMax) levelMax.value = String(playerLevel);
            this.filterLevelMax = playerLevel;
        }

        this.modal.style.display = 'flex';

        // Always recalculate on open so tea/gear changes are reflected
        this.loadRankings(this.currentType);
    }

    /**
     * Read this character's saved choices (last type, hidden items) into memory.
     *
     * The character is captured before the reads and checked after, so a read that resolves after a switch
     * never lands on the new character. A hide made while the read was in flight is kept: memory wins then.
     * A read that fails looks the same as nothing saved, so the hidden list is only ever written for an owner
     * whose read came back, and never from another character's memory.
     * @returns {Promise<void>}
     */
    async loadPrefs() {
        const owner = currentOwner();
        if (this.prefsOwner !== null && this.prefsOwner !== owner) {
            // Another character: nothing of the last one's carries over
            this.prefsOwner = null;
            this.savedType = null;
            this.hidden = {};
            this.showHidden = false;
        }
        const version = this.prefsVersion;
        try {
            // tryGet says null when the read itself failed, which `get` would report as "nothing saved"
            const [typeRead, hiddenRead] = await Promise.all([
                storage.tryGet(LAST_TYPE_KEY_PREFIX + owner, PREFS_STORE),
                storage.tryGet(HIDDEN_KEY_PREFIX + owner, PREFS_STORE),
            ]);
            if (owner !== currentOwner()) return;
            if (typeRead) this.savedType = isKnownType(typeRead.value) ? typeRead.value : null;
            // A failed hidden read leaves nothing loaded: hides are refused rather than written over the real list
            if (!hiddenRead) return;
            if (version === this.prefsVersion) {
                const stored = hiddenRead.found ? hiddenRead.value : null;
                const clean = {};
                // Every key is kept, known type or not: this build only reads its own types, but never drops
                // another build's lists from memory (the write folds into what is stored either way)
                if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
                    for (const [key, list] of Object.entries(stored)) {
                        if (Array.isArray(list)) clean[key] = list.filter((hrid) => typeof hrid === 'string');
                    }
                    // The hide/unhide times ride along so a write that has to fall back to this copy still carries them
                    if (stored[EVENTS_FIELD] && typeof stored[EVENTS_FIELD] === 'object') {
                        clean[EVENTS_FIELD] = stored[EVENTS_FIELD];
                    }
                }
                this.hidden = clean;
            }
            this.prefsOwner = owner;
        } catch (error) {
            console.error('[AlchemyBestItems] Loading saved choices failed:', error);
        }
    }

    /**
     * Whether an item is hidden in one alchemy type's table.
     * @param {string} type - Alchemy type
     * @param {string} itemHrid - Item hrid
     * @returns {boolean}
     */
    isHidden(type, itemHrid) {
        if (this.prefsOwner === null || this.prefsOwner !== currentOwner()) return false;
        return Array.isArray(this.hidden[type]) && this.hidden[type].includes(itemHrid);
    }

    /**
     * Hide or unhide an item in one alchemy type's table, save, and redraw. Other types are left alone.
     * Refused while the saved list is not the current character's (not read yet, or a switch happened).
     * @param {string} type - Alchemy type
     * @param {string} itemHrid - Item hrid
     * @param {boolean} hide - True to hide, false to bring back
     */
    setHidden(type, itemHrid, hide) {
        if (this.prefsOwner === null || this.prefsOwner !== currentOwner() || !isKnownType(type)) return;
        const list = (this.hidden[type] || []).filter((hrid) => hrid !== itemHrid);
        if (hide) list.push(itemHrid);
        this.hidden = { ...this.hidden, [type]: list };
        const myVersion = ++this.prefsVersion;
        const owner = this.prefsOwner;
        let folded = null;
        // Write only this change, folded into what is stored when the write lands, so a hide made in another
        // tab or brought by a sync pull (and lists for types this build does not know) survive
        const fold = (stored) => {
            folded = applyHiddenChange(stored, type, itemHrid, hide, Date.now());
            return folded;
        };
        this.renderTable();
        Promise.resolve(storage.set(HIDDEN_KEY_PREFIX + owner, this.hidden, PREFS_STORE, true, { fold })).then(
            (written) => {
                // Adopt what was really stored, unless the player has acted again or the character changed
                if (!written || !folded || owner !== this.prefsOwner || owner !== currentOwner()) return;
                if (this.prefsVersion !== myVersion) return;
                this.hidden = folded;
                this.renderTable();
            }
        );
    }

    /**
     * Remember the type the player picked inside the modal. Only a pick is saved, never the type the game's
     * own tab suggested, so "nothing chosen yet" still follows the game's tab.
     * @param {string} type - Alchemy type
     */
    saveChosenType(type) {
        if (!isKnownType(type)) return;
        this.savedType = type;
        storage.set(LAST_TYPE_KEY_PREFIX + currentOwner(), type, PREFS_STORE, true);
    }

    /**
     * An item name was clicked: go to its marketplace page and leave a way back.
     * @param {string} itemHrid - Item to open
     */
    goToMarketplace(itemHrid) {
        // Read before leaving: the scroll spot of the table the player was looking at
        const content = this.modal?.firstElementChild;
        const ctx = { type: this.currentType, scrollTop: content?.scrollTop || 0 };
        if (!navigateToMarketplace(itemHrid)) return;
        // Out of the way so the market page is in view; the return tab brings it back where it was
        this.closeModal();
        this.armReturnControl(ctx);
    }

    /**
     * A "how many?" link was clicked: open the Lookup tab on that output (every route to it, the transmute one with
     * the calculator's lines), keeping the Lookup's amount wanted, and bring it into view.
     * @param {string} itemHrid - The output
     * @returns {void}
     */
    showInLookup(itemHrid) {
        this.openPanel('lookup', { itemHrid });
        this.lookupPanel?.root?.scrollIntoView?.({ block: 'nearest' });
    }

    /**
     * Lookup "Set up": open Alchemy on a source item and tab, then fill the Repeat count. Navigates and fills
     * only; Start is never pressed and the catalyst slot is left as it is.
     * @param {{itemHrid: string, actionType: string, runs: number}} info
     * @returns {Promise<boolean>} Whether the count was filled
     */
    async setUpSource({ itemHrid, actionType, runs }) {
        const owner = currentOwner();
        const game = getGameObject();
        if (!game || !itemHrid) return false;
        const failed = () => {
            if (owner === currentOwner()) {
                const name = dataManager.getItemDetails(itemHrid)?.name || 'the item';
                showToast(`Couldn't select ${name} in Alchemy — pick it yourself`, { kind: 'warn' });
            }
            return false;
        };
        const stillWanted = () => owner === currentOwner() && this.isInitialized;
        const schedule = (fn, ms) => this.timers.scheduleTimeout(fn, ms);
        if (!openAlchemyOnItem(game, { itemHrid, actionType })) return failed();
        // Out of the way so the Alchemy panel is in view
        this.closeModal();
        await selectAlchemyTab(actionType, schedule, stillWanted);
        return (await fillAlchemyCount(itemHrid, runs, schedule, stillWanted)) || failed();
    }

    /**
     * Lookup "Buy": the shopping list on the marketplace for a shortfall.
     * @param {Array<{itemHrid: string, name: string, count: number}>} items
     * @param {string} heading
     */
    buyForLookup(items, heading) {
        openShoppingList(items, { heading });
        this.closeModal();
    }

    /**
     * Pin a "Return to Best Items" tab into the marketplace's tab strip, once the strip exists.
     * Replaces an earlier one. Removed when the player leaves the marketplace, presses it, or on disable().
     * @param {{type: string, scrollTop: number}} ctx - Where to come back to
     */
    async armReturnControl(ctx) {
        this.clearReturnControl();
        const token = ++this.returnToken;
        let container = visibleTabsContainer();
        for (let i = 0; i < 30 && !container; i++) {
            await new Promise((resolve) => {
                this.timers.scheduleTimeout(resolve, 100);
            });
            if (token !== this.returnToken) return;
            container = visibleTabsContainer();
        }
        if (token !== this.returnToken || !container) return;
        // "My Listings" by name first; any native tab on a client in another language, since only its look is copied
        const native = Array.from(container.children).filter((tab) => !tab.hasAttribute('data-mwi-custom-tab'));
        const reference = native.find((tab) => tab.textContent?.includes('My Listings')) || native[native.length - 1];
        if (!reference) return;

        const tab = reference.cloneNode(true);
        tab.setAttribute('data-mwi-custom-tab', 'true');
        tab.setAttribute('data-mwi-tab-owner', RETURN_TAB_OWNER);
        tab.setAttribute('data-mwi-best-items-return', 'true');
        tab.classList.remove('Mui-selected');
        tab.setAttribute('aria-selected', 'false');
        tab.setAttribute('tabindex', '-1');
        const label = tab.querySelector('[class*="TabsComponent_badge"]') || tab;
        label.textContent = '';
        const box = document.createElement('div');
        box.style.textAlign = 'center';
        const top = document.createElement('div');
        top.textContent = '↩ Return';
        const sub = document.createElement('div');
        sub.style.cssText = 'font-size: 0.75em; color: #60a5fa;';
        sub.textContent = `Best Items — ${ctx.type.charAt(0).toUpperCase()}${ctx.type.slice(1)}`;
        box.appendChild(top);
        box.appendChild(sub);
        label.appendChild(box);
        tab.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.returnToBestItems(ctx);
        });

        container.style.flexWrap = 'wrap';
        insertTabInOrder(container, tab, 'return');
        this.returnTab = tab;
        // Leaving the marketplace (or another feature's "clear all") retires the tab
        this.returnObserverStop = setupMarketplaceCleanupObserver(() => this.clearReturnControl(), [tab]);
    }

    /**
     * Remove the marketplace return tab and everything watching it.
     */
    clearReturnControl() {
        this.returnToken++;
        if (this.returnObserverStop) {
            this.returnObserverStop();
            this.returnObserverStop = null;
        }
        removeMaterialTabs({ owner: RETURN_TAB_OWNER });
        if (this.returnTab?.parentNode) this.returnTab.remove();
        this.returnTab = null;
    }

    /**
     * The return tab was pressed: open the Alchemy panel on the type the player was on, then the modal.
     * Navigation only; no game button that spends or sells is pressed.
     * @param {{type: string, scrollTop: number}} ctx - Where to come back to (copied before the tab goes)
     */
    async returnToBestItems(ctx) {
        const { type, scrollTop } = ctx;
        const owner = currentOwner();
        const game = getGameObject();
        this.clearReturnControl();
        if (game) {
            openAlchemyOnItem(game, { itemHrid: null, actionType: type });
            await selectAlchemyTab(
                type,
                (fn, ms) => this.timers.scheduleTimeout(fn, ms),
                () => owner === currentOwner() && this.isInitialized
            );
        }
        if (owner !== currentOwner() || !this.isInitialized) return;
        await this.openModal({ type, scrollTop });
    }

    /**
     * Show a panel tab in place of the ranking.
     * @param {string} id - A PANEL_TABS id
     * @param {Object} [options]
     * @param {string} [options.itemHrid] - Open the Lookup tab on this item
     */
    openPanel(id, options = {}) {
        if (!PANEL_TABS.some((tab) => tab.id === id) || !this.modal) return;
        const switched = this.panel !== id;
        if (switched) this.stopPanel(this.panel);
        this.panel = id;
        this.pendingScroll = null;
        // A ranking sweep's count belongs to the table that is going away
        this.endCheckProgress(null);
        this.renderPanel();
        if (id === 'lookup' && options.itemHrid) this.lookupPanel?.showItem(options.itemHrid);
        // Back on the Lookup tab: the keep list, prices or held counts may have moved while it was away,
        // and leaving it cancelled any lookup in flight
        else if (id === 'lookup' && switched) this.lookupPanel?.refresh();
    }

    /**
     * The folded header's line: the open tab and its key figure, read from what the tab last drew.
     * @returns {string|null}
     */
    minimizedSummary() {
        if (!this.modal || this.modal.style.display === 'none') return null;
        if (this.panel === 'lookup') return `Lookup: ${this.lookupPanel?.summaryText || 'no item chosen'}`;
        if (this.panel === 'keeplist') return `Keep list: ${this.keepListPanel?.summaryText || 'loading'}`;
        const typeLabel = this.currentType.charAt(0).toUpperCase() + this.currentType.slice(1);
        const top = this.topRow;
        if (!top || top.type !== this.currentType) return `${typeLabel}: no items`;
        const figure = `${top.unpriced ? '\u2265' : ''}${formatKMB(top.profitPerHour)}/hr`;
        const notes = [top.unpriced ? 'some outputs unpriced' : '', top.buyersNote].filter(Boolean).join(', ');
        return `${typeLabel}: ${top.name} \u00b7 ${figure}${notes ? ` (${notes})` : ''}`;
    }

    /**
     * Back to the ranking: stop whatever the panel was working on.
     */
    leavePanel() {
        if (!this.panel) return;
        this.stopPanel(this.panel);
        this.panel = null;
        const host = this.modal?.querySelector('[data-mwi-best-panel]');
        if (host) host.style.display = 'none';
    }

    /**
     * Stop one panel's work and listeners as it leaves the screen.
     * @param {string|null} id
     */
    stopPanel(id) {
        if (id === 'lookup') this.lookupPanel?.dispose();
        if (id === 'keeplist') this.keepListPanel?.hide();
    }

    /**
     * Show the ranking's controls and table (a panel tab hid them).
     */
    showRanking() {
        if (!this.modal) return;
        for (const node of this.modal.querySelectorAll('[data-mwi-ranking-only]')) {
            // Put back exactly what the panel replaced (a row's own `display: flex` included)
            if (node.dataset.mwiPanelHidden !== undefined) node.style.display = node.dataset.mwiPanelHidden;
            delete node.dataset.mwiPanelHidden;
        }
        const host = this.modal.querySelector('[data-mwi-best-panel]');
        if (host) host.style.display = 'none';
        for (const tab of this.modal.querySelectorAll('[data-mwi-panel-tab]')) setButtonVariant(tab, 'quiet');
    }

    /**
     * Draw the open panel tab: hide the ranking, build the panel once, mark the tabs.
     */
    renderPanel() {
        if (!this.modal || !this.panel) return;
        for (const node of this.modal.querySelectorAll('[data-mwi-ranking-only]')) {
            if (node.style.display !== 'none') {
                node.dataset.mwiPanelHidden = node.style.display;
                node.style.display = 'none';
            }
        }
        const host = this.modal.querySelector('[data-mwi-best-panel]');
        if (!host) return;
        host.style.display = '';
        const label = PANEL_TABS.find((tab) => tab.id === this.panel)?.label ?? '';
        const title = this.modal.querySelector('[data-mwi-best-title]');
        if (title) title.textContent = `Best Items \u2014 ${label}`;
        this.modal.querySelectorAll('[data-mwi-type-tab]').forEach((tab) => setButtonVariant(tab, 'quiet'));
        this.modal.querySelectorAll('[data-mwi-panel-tab]').forEach((tab) => {
            setButtonVariant(tab, tab.getAttribute('data-mwi-panel-tab') === this.panel ? 'primary' : 'quiet');
        });
        for (const child of host.children) child.style.display = 'none';
        if (this.panel === 'lookup') {
            if (!this.lookupPanel) {
                this.lookupPanel = new AlchemyLookupPanel({
                    heldOf: (hrid) => this.heldCount(hrid),
                    setUp: (info) => this.setUpSource(info),
                    buy: (items, heading) => this.buyForLookup(items, heading),
                    canBuy: () => !isIronCowCharacter(),
                    startProgress: (owner) => this.startCheckProgress(owner),
                    reportProgress: (owner, done, total) => this.reportCheckProgress(owner, done, total),
                    endProgress: (owner) => this.endCheckProgress(owner),
                });
            }
            if (!this.lookupPanel.root || !host.contains(this.lookupPanel.root)) this.lookupPanel.mount(host);
            this.lookupPanel.root.style.display = '';
            this.lookupPanel.arm();
        } else if (this.panel === 'keeplist') {
            if (!this.keepListPanel) {
                this.keepListPanel = new AlchemyKeepListPanel({ heldOf: (hrid) => this.heldCount(hrid) });
            }
            if (!this.keepListPanel.root || !host.contains(this.keepListPanel.root)) this.keepListPanel.mount(host);
            this.keepListPanel.root.style.display = '';
            // Shown just now: listen and load; already listening: a redraw is all it takes
            if (this.keepListPanel.unsubscribers.length === 0) this.keepListPanel.show();
            else this.keepListPanel.render();
        }
    }

    /**
     * Prices, pricing sides or the keep list moved: the open panel works its figures out again.
     */
    refreshPanel() {
        if (this.panel === 'lookup') this.lookupPanel?.refresh();
        if (this.panel === 'keeplist') this.keepListPanel?.render();
    }

    /**
     * The modal is going: drop every panel's DOM, listeners and work.
     */
    unmountPanels() {
        this.lookupPanel?.unmount();
        this.lookupPanel = null;
        this.keepListPanel?.unmount();
        this.keepListPanel = null;
        this.panel = null;
    }

    closeModal() {
        if (this.repriceTimer !== null) {
            this.timers.cancelTimeout(this.repriceTimer);
            this.repriceTimer = null;
        }
        this.endCheckProgress(null);
        // The next opening starts with every row closed, not the one open when this closed
        this.openBreakdownKey = null;
        this.lookupPanel?.dispose();
        // Stop hearing keep-list changes while nothing shows them; the next opening reloads
        this.keepListPanel?.hide();
        if (this.modal) {
            this.modal.style.display = 'none';
        }
    }

    /**
     * Invalidate cached rankings (call when prices update)
     */
    invalidateCache() {
        this.cachedRankings = {};
        this.endCheckProgress(null);
        this.clearChainCaches();
    }

    /**
     * Drop every memoised chain figure, in both chain sorts, and abandon any own-stock sweep in flight.
     */
    clearChainCaches() {
        this.chainValues.clear();
        clearRetransmuteCaches();
        this.chainTops.clear();
        this.chainNotes.clear();
        this.chainDetails.clear();
        this.ownStock.clear();
        this.ownStockSweep += 1;
        this.ownStockRunning = false;
        this.ownStockPromise = null;
        this.ownStockGear = null;
        clearDecomposeChainCaches();
    }

    /**
     * Whether the table is ranking by a whole decompose chain (either sort).
     * @returns {boolean}
     */
    isChainMode() {
        return CHAIN_MODES.has(this.effectiveSortMode());
    }

    /**
     * Whether the table is ranking only the stock the player holds.
     * @returns {boolean}
     */
    isOwnStockMode() {
        return this.effectiveSortMode() === 'chainOwnStock';
    }

    /**
     * Copies of an item the player may plan against: the bag, less claims by a goal or plan.
     * @param {string} itemHrid
     * @returns {number}
     */
    heldCount(itemHrid) {
        return effectiveInventory(itemHrid, 0);
    }

    /**
     * The mode the table is actually sorted by: a decompose-only mode falls back
     * to profit on the other tabs, without forgetting the stored choice.
     * @returns {string} A mode id
     */
    effectiveSortMode() {
        const mode = SORT_MODES.find((entry) => entry.value === this.sortMode);
        if (this.sortModeUnavailable(mode)) return 'profit';
        return mode ? mode.value : 'profit';
    }

    /**
     * Whether a sort mode cannot be used right now: it belongs to another tab.
     * @param {Object|undefined} mode - A SORT_MODES entry
     * @returns {boolean}
     */
    sortModeUnavailable(mode) {
        return Boolean(mode?.decomposeOnly) && this.currentType !== 'decompose';
    }

    /**
     * Why a row's Catalyst cell is a dash. A reason is given only where the figures behind the row show it.
     * @param {Object} item - A ranking row
     * @param {Object} setup - The setup the cell describes, from {@link chainView}
     * @returns {string} Empty when there is no success rate to speak of
     */
    noCatalystHover(item, setup) {
        if (setup === item && item.catalystInstead) return this.catalystNote(item);
        const rate = setup.profitData?.successRate;
        if (!Number.isFinite(rate)) return '';
        // A catalyst only adds success, so this holds whatever the setup was chosen on. A retransmute row's
        // catalyst and rate are the first transmute's alone
        if (rate >= 1 - 1e-9) {
            return `No catalyst: success is already 100%${item.retransmute ? ' for the first transmute' : ''}`;
        }
        const unpriced = setup.profitData.unpricedCatalysts || [];
        if (unpriced.length) {
            const names = unpriced.map((hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop());
            return `No catalyst: no price for ${names.join(' or ')}, so not every catalyst was compared`;
        }
        // "Costs more than it adds" is the single-step search's verdict on selling the outputs. A kept-output,
        // retransmute or other chain-step setup was weighed differently, and unpriced outputs understate what a
        // catalyst would add
        const otherBasis =
            item.selfUse ||
            item.retransmute ||
            (this.isOwnStockMode() && setup !== item) ||
            this.differentChainStep(item) !== null ||
            Boolean(item.profitData?.winningCatalystHrid) ||
            Boolean(unpricedOutputNote(setup.profitData));
        return otherBasis ? 'No catalyst on this setup' : 'No catalyst: one would cost more than it adds';
    }

    /**
     * Which catalyst a row assumes where the one that paid most cannot be bought fast enough.
     * @param {Object} item - A ranking row
     * @returns {string} Empty for a row on its first pick
     */
    catalystNote(item) {
        if (!item.catalystInstead) return '';
        const name = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
        const used = item.catalyst ? name(item.catalyst) : 'no catalyst';
        return `Assumes ${used}: not enough ${name(item.catalystInstead)} can be bought.`;
    }

    /**
     * The hover of a Profit/hr cell that counts retransmuting, or that could have.
     * @param {Object} item - A ranking row
     * @returns {string} Empty for a row retransmuting has nothing to do with
     */
    retransmuteHover(item) {
        if (item.selfUse) {
            return (
                'Outputs are valued as materials you keep, at what they would cost you to buy (the buy side of ' +
                'your pricing, no market tax). Nothing is sold' +
                (this.volumeCapOn() ? ', so only what it buys is capped by market volume.\n' : '.\n') +
                `Selling every output instead: ${formatKMB(Math.round(item.marketProfitPerHour))}/hr` +
                // Other rows' figures are volume capped; this one was never checked
                (this.volumeCapOn() ? ' (not capped by market volume)' : '')
            );
        }
        if (item.retransmute) {
            return (
                `Counts retransmuting. Selling every output instead: ${formatKMB(Math.round(item.plainProfitPerHour))}/hr\n` +
                describeRetransmutePolicy(item.retransmute, { volumeChecked: this.volumeCapOn() })
            );
        }
        return item.retransmuteDeclined
            ? 'Sells every output: retransmuting would make more of some books than the market takes.'
            : '';
    }

    /**
     * What a column sorts a row on: the figure its cell shows. Null (a dash in the cell) always sorts last.
     * @param {string} column - A column's heading
     * @param {Object} item - A ranking row
     * @returns {number|string|null}
     */
    columnValue(column, item) {
        switch (column) {
            case 'Item':
                return item.name;
            case 'Lvl':
                return item.itemLevel;
            case 'Catalyst': {
                const { catalyst } = this.chainView(item);
                return catalyst ? CATALYST_LABELS[catalyst] || catalyst : null;
            }
            case 'Chain/hr':
                return this.chainPerHour(item.itemHrid);
            case 'Profit/hr':
                return this.rowProfitPerHour(item);
            case 'Profit/action':
                return this.rowProfitPerAction(item);
            case 'XP/hr':
                return this.rowXpPerHour(item);
            default:
                return null;
        }
    }

    /**
     * The rows in the clicked column's order. Rows that tie keep the sort mode's order. In a profit column the rows
     * without real buyers stay under those with them, whichever way it is sorted, and highest first the losses go
     * under both.
     * @param {Array<Object>} rows - Rows in the sort mode's order
     * @param {{column: string, descending: boolean}} columnSort
     * @returns {Array<Object>}
     */
    orderByColumn(rows, { column, descending }) {
        const byProfit = column === 'Profit/hr' || column === 'Profit/action';
        const keyed = rows.map((item) => {
            const value = this.columnValue(column, item);
            const asked = byProfit && Boolean(this.buyersNote(item));
            // No figure goes last, after the losses
            const lost = byProfit && descending && (value === null || value < 0);
            return { item, value, tier: lost ? 2 : Number(asked) };
        });
        keyed.sort((a, b) => {
            if (a.tier !== b.tier) return a.tier - b.tier;
            if (a.value === null || b.value === null) return (a.value === null) - (b.value === null);
            const order = typeof a.value === 'string' ? a.value.localeCompare(b.value) : a.value - b.value;
            return descending ? -order : order;
        });
        return keyed.map(({ item }) => item);
    }

    /**
     * A column header was clicked: sort by it, or flip it when it is already the order. `#` goes back to the sort
     * mode's own ranking.
     * @param {string} column - The column's heading
     * @param {{column: string, descending: boolean}|null} shown - The order the table is in now
     */
    chooseColumnSort(column, shown) {
        if (column === '#') this.columnSort = null;
        else if (shown?.column === column) this.columnSort = { column, descending: !shown.descending };
        else this.columnSort = { column, descending: column !== 'Item' && column !== 'Catalyst' };
        this.renderTable();
    }

    /**
     * Choose a sort mode and remember it.
     * @param {string} value - A SORT_MODES id
     */
    chooseSortMode(value) {
        this.sortMode = normalizeSortMode(value);
        this.columnSort = null;
        config.setSettingValue(SORT_MODE_SETTING, this.sortMode);
        this.renderTable();
        this.refreshOwnStock();
    }

    /**
     * Work out the own-stock sort's figures: every held decompose item's chain through the item
     * tooltip's own functions (tooltipPrices.selfUseChainFor), so a row and a tooltip cannot
     * disagree. Asynchronous because the tooltip's own-use cost is; the table repaints when it lands.
     * A no-op outside the own-stock sort. A newer sweep (or a cache clear) abandons an older one.
     * @returns {Promise<void>}
     */
    refreshOwnStock() {
        if (!this.modal || !this.isOwnStockMode() || this.currentType !== 'decompose') return Promise.resolve();
        // One sweep at a time: a caller arriving mid-sweep shares it rather than superseding it
        if (this.ownStockRunning && this.ownStockPromise) return this.ownStockPromise;
        const sweep = ++this.ownStockSweep;
        this.ownStockRunning = true;
        this.ownStockPromise = this.runOwnStockSweep(sweep);
        return this.ownStockPromise;
    }

    /**
     * The body of one own-stock sweep; see {@link refreshOwnStock}.
     * @param {number} sweep - This sweep's number, to notice being superseded
     * @returns {Promise<void>}
     */
    async runOwnStockSweep(sweep) {
        try {
            this.ownStockGear = this.equipmentSignature();
            // Only what has no figure yet: every path that makes a figure stale (prices, gear, keep list,
            // a new ranking) clears ownStock and bumps the sweep, so the rest are still good
            const held = (this.cachedRankings.decompose || [])
                .map((row) => ({ row, count: this.heldCount(row.itemHrid) }))
                // A row whose chain could not be built (an error, or the chain not ready yet) is retried;
                // an unpriced-but-built chain is a real answer and is kept
                .filter(({ row, count }) => count > 0 && !this.ownStock.get(row.itemHrid)?.detail);
            const env = held.length > 0 ? await tooltipPrices.buildSelfUseEnv() : null;
            if (sweep !== this.ownStockSweep) return;
            let sliceStart = performance.now();
            for (const { row, count } of held) {
                const chain = await tooltipPrices.selfUseChainFor(row.itemHrid, env);
                if (sweep !== this.ownStockSweep) return;
                const value = chain && Number.isFinite(chain.netPerHour) ? chain.netPerHour : null;
                this.ownStock.set(row.itemHrid, {
                    value,
                    top: chain?.topStep ?? null,
                    note: { partial: chain?.partialItems ?? [], unpriced: chain?.unpriced ?? [] },
                    detail: chain,
                    held: count,
                });
                // The awaits above resolve as microtasks, so without a real yield the sweep is one long task
                if (performance.now() - sliceStart > WORK_SLICE_MS) {
                    await yieldToBrowser();
                    if (sweep !== this.ownStockSweep) return;
                    sliceStart = performance.now();
                }
            }
            if (sweep === this.ownStockSweep) {
                // Free the slot before drawing, so stock gained mid-sweep starts the next pass
                this.ownStockRunning = false;
                this.ownStockPromise = null;
                if (this.modal.style.display !== 'none') this.renderTable();
            }
        } catch (error) {
            console.error('[AlchemyBestItems] Own-stock chains failed:', error);
        } finally {
            if (sweep === this.ownStockSweep) {
                this.ownStockRunning = false;
                this.ownStockPromise = null;
            }
        }
    }

    /**
     * The row as the chain sort sees it: the catalyst and breakdown are the top step
     * the chain actually picked, not the single-step profit winner, so the table never
     * ranks by one setup and tells the player to run another.
     * @param {Object} item - A ranking row
     * @returns {Object} The row, with the chain's setup where there is one
     */
    chainView(item) {
        // A self-use row's setup and breakdown are its own: the chain's are priced as sales
        if (!this.isChainMode() || item.selfUse) return item;
        this.chainPerHour(item.itemHrid);
        const top = this.isOwnStockMode() ? this.ownStock.get(item.itemHrid)?.top : this.chainTops.get(item.itemHrid);
        if (!top) return item;
        return { ...item, catalyst: top.winningCatalystHrid || null, profitData: top };
    }

    /**
     * The chosen first step of an item's chain in the active chain sort.
     * @param {string} itemHrid - Item HRID
     * @returns {Object|null} The calculator result the chain's own step runs on, or null when there is none
     */
    chainTopFor(itemHrid) {
        return (this.isOwnStockMode() ? this.ownStock.get(itemHrid)?.top : this.chainTops.get(itemHrid)) ?? null;
    }

    /**
     * The chain's first step when it is a different setup from the row's own single-step winner and has a figure
     * of its own. When the chain kept the row's winner (same catalyst and consumables, or the same figure before
     * any volume cap) the row's own, possibly volume-capped, figure stands and this is null.
     * @param {Object} item - A ranking row
     * @returns {{figure: number}|null}
     */
    differentChainStep(item) {
        // The chain step is a market figure; beside a self-use figure it is on other terms, so the row's own shows
        if (!this.isChainMode() || item.selfUse) return null;
        this.chainPerHour(item.itemHrid);
        const top = this.chainTopFor(item.itemHrid);
        const figure = Number(top?.profitPerHour);
        if (!Number.isFinite(figure)) return null;
        const own = item.profitData;
        const hrids = (data) =>
            (data?.consumableCosts ?? [])
                .map((c) => c?.itemHrid)
                .filter(Boolean)
                .sort()
                .join(',');
        const sameSetup =
            Boolean(own) &&
            (own.winningCatalystHrid || null) === (top.winningCatalystHrid || null) &&
            hrids(own) === hrids(top);
        const rowFigure = item.uncappedProfitPerHour ?? item.profitPerHour;
        if (sameSetup || Math.abs(figure - rowFigure) <= 1e-9 * Math.max(1, Math.abs(rowFigure))) return null;
        return { figure };
    }

    /**
     * The profit per hour the Profit/hr column shows for a row. Outside the chain sorts, and in them when the chain
     * kept the row's own winner, it is the row's figure (volume cap included). When the chain picked another setup
     * the cell shows that step's own figure, the one the breakdown adds up to.
     * @param {Object} item - A ranking row
     * @returns {number}
     */
    rowProfitPerHour(item) {
        return this.differentChainStep(item)?.figure ?? item.profitPerHour;
    }

    /**
     * The XP per hour the XP/hr column shows: the row's own, or, where a chain sort shows another setup's first
     * step, that step's, so the Catalyst, Profit/hr and XP/hr cells all describe one setup.
     * @param {Object} item - A ranking row
     * @returns {number}
     */
    rowXpPerHour(item) {
        if (this.differentChainStep(item) === null) return item.xpPerHour;
        const top = this.chainTopFor(item.itemHrid);
        const actionsPerHour = Number(top?.actionsPerHour);
        if (!(actionsPerHour > 0)) return item.xpPerHour;
        const level = dataManager.getItemDetails(item.itemHrid)?.itemLevel || 0;
        return actionsPerHour * calcXpPerAction('decompose', level, top.successRate);
    }

    /**
     * The gold one action makes on average: the row's Profit/hr divided by the action rate it was worked out on
     * (efficiency included). A volume-capped row divides its uncapped figure, since the cap limits how many sales an
     * hour the market takes, not what each action earns. Null (a dash, sorted last) where
     * the shown figure is not over this row's own actions: a chain step's own setup, or a retransmute that counts
     * the extra attempts too. A row with no action rate has none either.
     * @param {Object} item - A ranking row
     * @returns {number|null}
     */
    rowProfitPerAction(item) {
        if (item.retransmute || this.differentChainStep(item) !== null) return null;
        const actionsPerHour = Number(item.profitData?.actionsPerHour);
        const perHour = item.liquidityLimit
            ? (item.uncappedProfitPerHour ?? this.rowProfitPerHour(item))
            : this.rowProfitPerHour(item);
        if (!(actionsPerHour > 0) || !Number.isFinite(perHour)) return null;
        return perHour / actionsPerHour;
    }

    /**
     * The hover of a Profit/action cell: what it is divided by, or why it has no figure.
     * @param {Object} item - A ranking row
     * @returns {string}
     */
    profitPerActionHover(item) {
        if (item.retransmute)
            return 'Profit/hr counts retransmuting, which spans more than one action, so it has no per-action figure.';
        if (this.differentChainStep(item) !== null)
            return "Profit/hr shows the chain's own first step, a different set of actions, so it has no per-action figure here.";
        const actionsPerHour = Number(item.profitData?.actionsPerHour);
        if (!(actionsPerHour > 0)) return 'No actions per hour for this row.';
        const rate = formatWithSeparator(Math.round(actionsPerHour * 10) / 10);
        return `Profit/hr ÷ ${rate} actions/hr${item.liquidityLimit ? ' (before the volume cap: each action earns this however much the market trades)' : ''}`;
    }

    /**
     * The whole-chain gold per hour of an item: bought and sold on the sides the Buy/Sell
     * dropdowns trade on, decomposed all the way down, sold after tax. Shares its arithmetic and per-snapshot
     * caches with the marketplace sort. Memoised for the current rankings.
     * @param {string} itemHrid - Item HRID
     * @returns {number|null} Gold per hour, or null when any step is unpriced
     */
    chainPerHour(itemHrid) {
        // The own-stock sort reads what the tooltip's functions produced; absent means not yet
        if (this.isOwnStockMode()) return this.ownStock.get(itemHrid)?.value ?? null;
        if (this.chainValues.has(itemHrid)) return this.chainValues.get(itemHrid);
        const chain = decomposeChain(itemHrid);
        this.chainDetails.set(itemHrid, chain);
        this.chainTops.set(itemHrid, chain?.topStep ?? null);
        this.chainNotes.set(itemHrid, { partial: chain?.partialItems ?? [], unpriced: chain?.unpriced ?? [] });
        const value = chain?.netPerHour;
        const figure = Number.isFinite(value) ? value : null;
        this.chainValues.set(itemHrid, figure);
        return figure;
    }

    /**
     * The partial/unpriced item lists behind an item's chain figure, in the active chain sort.
     * @param {string} itemHrid
     * @returns {{partial: string[], unpriced: string[]}|undefined}
     */
    chainNoteFor(itemHrid) {
        return this.isOwnStockMode() ? this.ownStock.get(itemHrid)?.note : this.chainNotes.get(itemHrid);
    }

    /**
     * What a Chain/hr cell says on hover: the maths behind the figure and what it assumes.
     * @param {string} itemHrid
     * @param {boolean} [shopPriced] - The row's single-step price is the NPC shop's (ask chain only)
     * @returns {string} Empty when there is no chain to explain
     */
    chainHover(itemHrid, shopPriced = false) {
        const own = this.isOwnStockMode();
        const chain = own ? this.ownStock.get(itemHrid)?.detail : this.chainDetails.get(itemHrid);
        if (!chain || !Number.isFinite(chain.net)) return '';
        const name = dataManager.getItemDetails(itemHrid)?.name || itemHrid;
        const money = (value) => formatKMB(Math.round(value));
        const lower = chain.partial ? '≥' : '';
        const keptOutputs = (Array.isArray(chain.kept) ? chain.kept : []).map(
            (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop()
        );
        const toolCost = chain.overheadCost > 0 ? `, plus ${money(chain.overheadCost)} of catalyst and tea` : '';
        const sides = describeChainPricing();
        const lines = own
            ? [
                  `${name}, valued as stock you hold (${formatWithSeparator(this.heldCount(itemHrid))}).`,
                  `Item: ${money(chain.ownUseCost ?? 0)} own-use cost (the cheaper of making it and buying it)${toolCost}.`,
                  keptOutputs.length > 0
                      ? `Outputs: ${lower}${money(chain.terminalValue)} (${keptOutputs.join(', ')} kept at what you ` +
                        'would pay, the rest at your sell pricing).'
                      : `Outputs: ${lower}${money(chain.terminalValue)} at your sell pricing.`,
              ]
            : [
                  `${name}, bought at the ${sides.buy} and decomposed all the way down.`,
                  `Bought at the ${sides.buy}: ${money(chain.ownUseCost ?? 0)}${toolCost}.`,
                  `Outputs: ${lower}${money(chain.terminalValue)}, sold at the ${sides.sell} after market tax.`,
              ];
        lines.push(
            `Net per item: ${lower}${money(chain.net)}, over ${timeReadable(chain.seconds)} per chain = ` +
                `${lower}${money(chain.netPerHour)}/hr.`
        );
        lines.push(
            own
                ? 'Matches the item tooltip. The other chain sort assumes you buy the item at the market price instead.'
                : `Follows your Buy/Sell dropdowns: buys at the ${sides.buy}, sells outputs at the ${sides.sell}. ` +
                      "Like the item tooltip it picks every step's setup for gold per hour, but it buys the item at " +
                      'the market price where the tooltip values an item you hold. For stock you hold, use Chain/hr (own stock).'
        );
        if (this.selfUseOn())
            lines.push(
                'Self-use materials does not apply to chains: this stays at market prices, outputs sold after tax.'
            );
        // The market chain never takes the shop's price: say so on the rows whose other figure did
        if (!own && shopPriced)
            lines.push("The row's shop price is not used here: the chain buys at the market price.");
        return lines.join('\n');
    }

    /**
     * Display names for a chain note's item list.
     * @param {string[]|undefined} hrids
     * @returns {string} Comma-joined names, empty when there are none
     */
    chainItemNames(hrids) {
        return (hrids ?? []).map((hrid) => dataManager.getItemDetails(hrid)?.name || hrid).join(', ');
    }

    createModal() {
        this.modal = document.createElement('div');
        this.modal.className = 'mwi-alchemy-best-items-modal';
        this.modal.style.cssText = `
            position: fixed;
            top: 0; left: 0;
            width: 100%; height: 100%;
            background: rgba(0,0,0,0.8);
            display: none;
            justify-content: center;
            align-items: center;
            z-index: 10000;
        `;

        // Close on backdrop click
        this.modal.addEventListener('click', (e) => {
            if (e.target === this.modal) this.closeModal();
        });

        const content = document.createElement('div');
        content.className = 'mwi-alchemy-best-items-content';
        // Width bounds leave room for the 20px padding and an 8px gutter a side. A bare
        // min-width: 500px beat max-width: 95vw on a phone, and the overlay's
        // align-items: center hung the dialog off both edges (left edge -75px at 390px
        // wide), where nothing can scroll to the clipped part. Desktop still gets 500px.
        content.style.cssText = `
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            padding: 20px;
            min-width: min(500px, calc(100% - 56px));
            max-width: min(95vw, calc(100% - 56px));
            max-height: 90%;
            overflow: auto;
            box-shadow: ${GAME_FRAME.boxShadow};
        `;

        // Header
        const header = document.createElement('div');
        header.style.cssText =
            'display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;';

        header.className = 'mwi-best-hdr';
        const title = document.createElement('h3');
        title.style.cssText = `margin: 0; color: ${GAME_COLORS.text};`;
        title.className = 'mwi-best-hdr-title';
        title.setAttribute('data-mwi-best-title', 'true');
        header.appendChild(title);

        // Buy / Sell pricing dropdowns — the action-panel toolbar that carries
        // them is not built on the Alchemy screen. Writing the settings is all a
        // change does: choosePricingSide resyncs them and re-ranks.
        const pricingSelectCss = `
            padding: 3px 8px; border-radius: 4px; cursor: pointer;
            border: 1px solid #555; font-size: 0.75rem; color: #fff;
            background-color: ${PRICING_SELECT_BACKGROUND}; margin-right: 12px;
        `;
        const buySelect = createPricingSideSelect('buy', {
            cssText: `${pricingSelectCss} margin-left: auto;`,
            onChoose: (choice) => this.choosePricingSide('buy', choice),
        });
        buySelect.classList.add('mwi-best-hdr-select');
        buySelect.setAttribute('data-mwi-best-pricing-buy', 'true');
        header.appendChild(buySelect);
        const sellSelect = createPricingSideSelect('sell', {
            cssText: pricingSelectCss,
            onChoose: (choice) => this.choosePricingSide('sell', choice),
        });
        sellSelect.classList.add('mwi-best-hdr-select');
        sellSelect.setAttribute('data-mwi-best-pricing-sell', 'true');
        header.appendChild(sellSelect);

        const closeBtn = document.createElement('button');
        closeBtn.textContent = '\u2715';
        closeBtn.className = 'mwi-best-hdr-close';
        styleGameButton(closeBtn, 'icon');
        closeBtn.style.fontSize = '20px';
        closeBtn.addEventListener('click', () => this.closeModal());
        header.appendChild(closeBtn);

        content.appendChild(header);

        // Controls row: alchemy type tabs + sort toggle
        const controls = document.createElement('div');
        controls.style.cssText = 'display: flex; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; align-items: center;';

        // Alchemy type tabs
        for (const type of ALCHEMY_TYPES) {
            const tab = document.createElement('button');
            tab.textContent = type.charAt(0).toUpperCase() + type.slice(1);
            tab.setAttribute('data-mwi-type-tab', type);
            styleGameButton(tab, 'quiet', true);
            tab.addEventListener('click', () => {
                this.leavePanel();
                if (type !== this.currentType) this.columnSort = null;
                this.currentType = type;
                this.pendingScroll = null;
                // A row opened under another type is not reopened when the player comes back to it
                this.openBreakdownKey = null;
                this.saveChosenType(type);
                this.loadRankings(type);
            });
            controls.appendChild(tab);
        }

        for (const { id, label } of PANEL_TABS) {
            const tab = document.createElement('button');
            tab.textContent = label;
            tab.setAttribute('data-mwi-panel-tab', id);
            styleGameButton(tab, 'quiet', true);
            tab.addEventListener('click', () => this.openPanel(id));
            controls.appendChild(tab);
        }

        // "Show hidden (N)" — drawn by renderTable only while this tab has hidden items
        const hiddenToggle = document.createElement('button');
        hiddenToggle.setAttribute('data-mwi-hidden-toggle', 'true');
        styleGameButton(hiddenToggle, 'quiet', true);
        hiddenToggle.style.display = 'none';
        hiddenToggle.addEventListener('click', () => {
            this.showHidden = !this.showHidden;
            this.renderTable();
            // Bring the first revealed row into view: it can be far below the top of a long table
            if (this.showHidden) {
                this.modal?.querySelector('[data-mwi-best-hidden-row]')?.scrollIntoView?.({ block: 'center' });
            }
        });
        controls.appendChild(hiddenToggle);

        // Spacer
        const spacer = document.createElement('div');
        spacer.style.flex = '1';
        controls.appendChild(spacer);

        // Sort toggle
        const sortLabel = document.createElement('span');
        sortLabel.style.cssText = 'color: #aaa; font-size: 0.75rem;';
        sortLabel.textContent = 'Sort by:';
        controls.appendChild(sortLabel);

        for (const { value: mode, label, title } of SORT_MODES) {
            const btn = document.createElement('button');
            btn.textContent = label;
            if (title) btn.title = title;
            btn.setAttribute('data-mwi-sort-btn', mode);
            styleGameButton(btn, 'quiet', true);
            btn.addEventListener('click', () => this.chooseSortMode(mode));
            controls.appendChild(btn);
        }

        // Profitable only toggle
        const profitToggle = document.createElement('button');
        profitToggle.setAttribute('data-mwi-profit-toggle', 'true');
        profitToggle.textContent = 'Profitable only';
        styleGameButton(profitToggle, 'quiet', true);
        profitToggle.style.marginLeft = '4px';
        profitToggle.addEventListener('click', () => {
            this.profitableOnly = !this.profitableOnly;
            this.renderTable();
        });
        controls.appendChild(profitToggle);

        // Include shop prices: persisted as a setting, so the Settings page and this box stay one switch
        const shopLabel = document.createElement('label');
        shopLabel.title =
            'Buy the item at the NPC shop price when that is below the market price, or when the market has ' +
            'none. Only shop offers paid in coins count, and only the buy side: the shop never buys it back.';
        shopLabel.style.cssText =
            'display: flex; align-items: center; gap: 3px; margin-left: 4px; font-size: 0.75rem; color: #ddd; cursor: pointer;';
        const shopBox = document.createElement('input');
        shopBox.type = 'checkbox';
        shopBox.setAttribute('data-mwi-shop-prices', 'true');
        shopBox.checked = this.shopPricesOn();
        shopBox.addEventListener('change', () => {
            // The setting listener re-ranks
            config.setSettingValue(SHOP_PRICES_SETTING, shopBox.checked);
        });
        shopLabel.appendChild(shopBox);
        shopLabel.appendChild(document.createTextNode('Include shop prices'));
        controls.appendChild(shopLabel);

        // Volume cap: persisted like the shop box, for this table alone
        const volumeLabel = document.createElement('label');
        volumeLabel.setAttribute('data-mwi-volume-cap-label', 'true');
        volumeLabel.title =
            'Count only what the market takes of each output and can supply of each bought input in a day (held ' +
            'stock counts in full), so Profit/hr is what you could really earn. Off shows the full figure.';
        volumeLabel.style.cssText = shopLabel.style.cssText;
        const volumeBox = document.createElement('input');
        volumeBox.type = 'checkbox';
        volumeBox.setAttribute('data-mwi-volume-cap', 'true');
        volumeBox.addEventListener('change', () => {
            // The setting listener re-ranks
            config.setSettingValue(VOLUME_CAP_SETTING, volumeBox.checked);
        });
        volumeLabel.append(volumeBox, document.createTextNode('Volume cap'));
        controls.appendChild(volumeLabel);

        // Include retransmuting: persisted like the shop box, on the Transmute tab alone
        const retransmuteLabel = document.createElement('label');
        retransmuteLabel.setAttribute('data-mwi-include-retransmute-label', 'true');
        retransmuteLabel.title =
            'Profit/hr counts transmuting the outputs again where that beats both selling them and your gold rate ' +
            '(Settings), the time of each extra attempt included in the hour. The Volume cap applies to it as to every ' +
            'other figure here.';
        retransmuteLabel.style.cssText = shopLabel.style.cssText;
        const retransmuteBox = document.createElement('input');
        retransmuteBox.type = 'checkbox';
        retransmuteBox.setAttribute('data-mwi-include-retransmute', 'true');
        retransmuteBox.addEventListener('change', () => {
            // The setting listener re-ranks
            config.setSettingValue(INCLUDE_RETRANSMUTE_SETTING, retransmuteBox.checked);
        });
        retransmuteLabel.append(retransmuteBox, document.createElement('span'));
        controls.appendChild(retransmuteLabel);

        // Self-use materials: persisted like the shop box, on the Decompose and Transmute tabs
        const selfUseLabel = document.createElement('label');
        selfUseLabel.setAttribute('data-mwi-self-use-label', 'true');
        selfUseLabel.title =
            'Value every output as a material you keep: what it would cost you to buy (the buy side of your pricing, ' +
            'no market tax). The input, catalyst and teas are priced as before. Nothing is sold, so the Volume cap ' +
            'applies only to what is bought, and Include retransmuting is off. The chain sorts stay at market prices.';
        selfUseLabel.style.cssText = shopLabel.style.cssText;
        const selfUseBox = document.createElement('input');
        selfUseBox.type = 'checkbox';
        selfUseBox.setAttribute('data-mwi-self-use', 'true');
        selfUseBox.addEventListener('change', () => {
            // The setting listener re-ranks
            config.setSettingValue(SELF_USE_SETTING, selfUseBox.checked);
        });
        selfUseLabel.append(selfUseBox, document.createTextNode('Self-use materials'));
        controls.appendChild(selfUseLabel);

        // Gear only: persisted like the shop box. Lumber, cheese, hides, teas, fibers and cores only yield
        // essences and bury the gear chains, so the Decompose tab can leave them out
        const gearLabel = document.createElement('label');
        gearLabel.setAttribute('data-mwi-gear-only-label', 'true');
        gearLabel.title =
            'Hide every item that is not gear. Lumber, cheese, hides, teas, fibers and cores only yield ' +
            'essences, so hiding them makes the gear worth decomposing easier to spot.';
        gearLabel.style.cssText =
            'display: flex; align-items: center; gap: 3px; margin-left: 4px; font-size: 0.75rem; color: #ddd; cursor: pointer;';
        const gearBox = document.createElement('input');
        gearBox.type = 'checkbox';
        gearBox.setAttribute('data-mwi-gear-only', 'true');
        gearBox.checked = this.gearOnlyOn();
        gearBox.addEventListener('change', () => {
            // The setting listener redraws
            config.setSettingValue(GEAR_ONLY_SETTING, gearBox.checked);
        });
        gearLabel.appendChild(gearBox);
        gearLabel.appendChild(document.createTextNode('Gear only'));
        controls.appendChild(gearLabel);

        content.appendChild(controls);

        // Everything after the tabs belongs to the ranking: a panel tab hides it
        let afterTabs = false;
        for (const child of controls.children) {
            if (child.hasAttribute('data-mwi-panel-tab')) {
                afterTabs = true;
                continue;
            }
            if (afterTabs) child.setAttribute('data-mwi-ranking-only', 'true');
        }

        // Search row
        const searchRow = document.createElement('div');
        searchRow.setAttribute('data-mwi-ranking-only', 'true');
        searchRow.style.cssText = 'display: flex; margin-bottom: 8px;';
        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.placeholder = 'Search items...';
        searchInput.setAttribute('data-mwi-best-search', 'true');
        searchInput.style.cssText = `
            flex: 1; padding: 5px 10px; border-radius: 4px;
            border: 1px solid ${GAME_COLORS.inputBorder}; background: ${GAME_COLORS.inputBackground}; color: #fff;
            font-size: 0.8rem; outline: none;
        `;
        searchInput.addEventListener('input', () => {
            this.searchQuery = searchInput.value.trim().toLowerCase();
            this.renderTable();
        });
        searchRow.appendChild(searchInput);
        content.appendChild(searchRow);

        // Filter row: profit/hr and item price ranges
        const filterRow = document.createElement('div');
        filterRow.setAttribute('data-mwi-ranking-only', 'true');
        filterRow.style.cssText =
            'display: flex; gap: 12px; margin-bottom: 8px; flex-wrap: wrap; align-items: center; font-size: 0.75rem; color: #aaa;';

        const filterInputStyle = `
            width: 70px; padding: 3px 6px; border-radius: 3px;
            border: 1px solid ${GAME_COLORS.inputBorder}; background: ${GAME_COLORS.inputBackground}; color: #fff;
            font-size: 0.75rem; outline: none;
        `;

        // Profit/hr filter
        const profitFilter = document.createElement('span');
        profitFilter.style.cssText = 'display: flex; align-items: center; gap: 4px;';
        profitFilter.innerHTML = '';
        const profitLabel = document.createElement('span');
        profitLabel.textContent = 'Profit/hr:';
        profitFilter.appendChild(profitLabel);
        this.profitFilterLabel = profitLabel;
        const profitMin = document.createElement('input');
        profitMin.type = 'text';
        profitMin.placeholder = 'Min';
        profitMin.style.cssText = filterInputStyle;
        const profitMax = document.createElement('input');
        profitMax.type = 'text';
        profitMax.placeholder = 'Max';
        profitMax.style.cssText = filterInputStyle;

        const parseFilterValue = (val) => {
            if (!val) return null;
            val = val.trim().toLowerCase();
            const multipliers = { k: 1e3, m: 1e6, b: 1e9 };
            const match = val.match(/^(-?[\d.]+)\s*([kmb])?$/);
            if (!match) return null;
            const num = parseFloat(match[1]);
            return isNaN(num) ? null : num * (multipliers[match[2]] || 1);
        };

        // Plain integer parse for level values - no k/m/b suffix.
        const parseLevelValue = (val) => {
            if (!val) return null;
            const num = parseInt(val.trim(), 10);
            return Number.isNaN(num) ? null : num;
        };

        const onFilterChange = () => {
            this.filterProfitMin = parseFilterValue(profitMin.value);
            this.filterProfitMax = parseFilterValue(profitMax.value);
            this.filterPriceMin = parseFilterValue(priceMin.value);
            this.filterPriceMax = parseFilterValue(priceMax.value);
            this.filterLevelMax = parseLevelValue(levelMax.value);
            this.renderTable();
        };

        profitMin.addEventListener('change', onFilterChange);
        profitMax.addEventListener('change', onFilterChange);
        profitFilter.appendChild(profitMin);
        profitFilter.appendChild(document.createTextNode('–'));
        profitFilter.appendChild(profitMax);
        filterRow.appendChild(profitFilter);

        // Item price filter
        const priceFilter = document.createElement('span');
        priceFilter.style.cssText = 'display: flex; align-items: center; gap: 4px;';
        priceFilter.innerHTML = 'Item price:';
        const priceMin = document.createElement('input');
        priceMin.type = 'text';
        priceMin.placeholder = 'Min';
        priceMin.style.cssText = filterInputStyle;
        const priceMax = document.createElement('input');
        priceMax.type = 'text';
        priceMax.placeholder = 'Max';
        priceMax.style.cssText = filterInputStyle;
        priceMin.addEventListener('change', onFilterChange);
        priceMax.addEventListener('change', onFilterChange);
        priceFilter.appendChild(priceMin);
        priceFilter.appendChild(document.createTextNode('–'));
        priceFilter.appendChild(priceMax);
        filterRow.appendChild(priceFilter);

        // Max item level filter. Alchemy has no hard level requirement (an under-leveled item only
        // carries a success-rate penalty the profit figure already includes), so it starts empty
        // unless the pre-fill setting is on.
        const levelFilter = document.createElement('span');
        levelFilter.style.cssText = 'display: flex; align-items: center; gap: 4px;';
        levelFilter.appendChild(document.createTextNode('Max level:'));
        const levelMax = document.createElement('input');
        levelMax.type = 'text';
        levelMax.placeholder = 'Max';
        levelMax.style.cssText = filterInputStyle;
        levelMax.setAttribute('data-mwi-level-max', 'true');
        this.filterLevelMax = null;
        // The inputs above start empty, so the fields that read them must too: a character switch or a
        // re-enable rebuilds the modal on this same object, and a leftover range would hide rows with blank boxes
        this.searchQuery = '';
        this.filterProfitMin = null;
        this.filterProfitMax = null;
        this.filterPriceMin = null;
        this.filterPriceMax = null;
        if (config.getSetting('alchemyBestItems_prefillLevelFilter')) {
            const playerLevel = getPlayerAlchemyLevel();
            levelMax.value = String(playerLevel);
            this.filterLevelMax = playerLevel;
        }
        levelMax.addEventListener('change', onFilterChange);
        levelFilter.appendChild(levelMax);
        filterRow.appendChild(levelFilter);

        // Preview levels ahead: a shortcut that raises the max level above the player's real
        // level. It only writes into the Max level box and reuses the same filter path; the Level
        // column colors still compare against the real level, so previewed rows read as locked.
        const lookaheadFilter = document.createElement('span');
        lookaheadFilter.style.cssText = 'display: flex; align-items: center; gap: 4px;';
        lookaheadFilter.appendChild(document.createTextNode('Preview levels ahead:'));
        const lookaheadInput = document.createElement('input');
        lookaheadInput.type = 'text';
        lookaheadInput.placeholder = '+N';
        lookaheadInput.style.cssText = filterInputStyle;
        lookaheadInput.setAttribute('data-mwi-lookahead', 'true');
        lookaheadInput.addEventListener('change', () => {
            const lookahead = parseLevelValue(lookaheadInput.value);
            if (lookahead === null) return;
            levelMax.value = String(getPlayerAlchemyLevel() + lookahead);
            onFilterChange();
        });
        lookaheadFilter.appendChild(lookaheadInput);
        filterRow.appendChild(lookaheadFilter);

        content.appendChild(filterRow);

        // Count of the market-volume sweep, shown only while one is running
        const checkProgress = document.createElement('div');
        checkProgress.setAttribute('data-mwi-check-progress', 'true');
        checkProgress.setAttribute('role', 'status');
        checkProgress.style.cssText = 'display: none; font-size: 0.75rem; color: #aaa; margin: 4px 0;';
        content.appendChild(checkProgress);

        // Table container
        const tableContainer = document.createElement('div');
        tableContainer.setAttribute('data-mwi-best-table', 'true');
        tableContainer.setAttribute('data-mwi-ranking-only', 'true');
        content.appendChild(tableContainer);

        // The panel tabs draw here, in place of the ranking
        const panelContainer = document.createElement('div');
        panelContainer.setAttribute('data-mwi-best-panel', 'true');
        panelContainer.style.display = 'none';
        content.appendChild(panelContainer);

        // Phone width: title, minimize and close share the first row (the title shrinks to an ellipsis), the
        // price dropdowns take the row under them. The header wraps rather than overflowing the dialog.
        const phoneStyle = document.createElement('style');
        phoneStyle.setAttribute('data-mwi-best-style', 'true');
        phoneStyle.textContent = BEST_ITEMS_PHONE_CSS + KEEPLIST_NARROW_CSS;
        // Inside the card, not beside it: the modal's first child is the card
        content.appendChild(phoneStyle);
        this.modal.appendChild(content);
        // Minimize folds the dialog to its header; the status line names the tab and its key figure
        this.minimizeCtl = attachMinimize({
            panel: content,
            header,
            body: [controls, searchRow, filterRow, checkProgress, tableContainer, panelContainer],
            panelKey: 'alchemyBestItemsModal',
            beforeEl: closeBtn,
            accent: GAME_COLORS.text,
            summary: () => this.minimizedSummary(),
            // Redraws skipped while folded are caught up on the way back
            onToggle: (collapsed) => {
                // A folded card must not keep the dark backdrop or swallow clicks meant for the game, and the
                // price dropdowns have no room beside the status line
                foldModalBackdrop(this.modal, content, collapsed);
                buySelect.style.display = collapsed ? 'none' : '';
                sellSelect.style.display = collapsed ? 'none' : '';
                if (!collapsed && this.modal) this.renderTable();
            },
        });
        // The status line reads straight after the title
        const statusLine = header.querySelector('.toolasha-minimize-summary');
        if (statusLine) title.after(statusLine);
        markToolashaSurface(this.modal, 'modal');
        document.body.appendChild(this.modal);
        this.updatePricingSelects();
    }

    renderTable() {
        if (!this.modal) return;
        // A folded dialog draws nothing (a redraw would unhide its body); unfolding redraws. The ranking is still
        // worked out so the folded line follows the prices, the filters and the character
        const folded = Boolean(this.minimizeCtl?.collapsed);
        if (this.panel) {
            if (!folded) this.renderPanel();
            return;
        }
        if (!folded) this.showRanking();

        const rankings = this.cachedRankings[this.currentType] || [];

        const sortMode = this.effectiveSortMode();
        const chainMode = CHAIN_MODES.has(sortMode);
        const ownMode = sortMode === 'chainOwnStock';
        // The range filters the figure the chain sort ranks on, so name it
        if (this.profitFilterLabel) this.profitFilterLabel.textContent = chainMode ? 'Chain/hr:' : 'Profit/hr:';
        // The figure the profit filters work on
        const profitOf = (r) => (chainMode ? this.chainPerHour(r.itemHrid) : r.profitPerHour);
        const passes = (value, test) => value !== null && test(value);

        // Filter
        let filtered = rankings;
        // Own stock ranks only what is held, spare after any claims on it
        if (ownMode) {
            filtered = filtered.filter((r) => this.heldCount(r.itemHrid) > 0);
            // Stock gained since the last sweep has no figure yet: fetch it (one sweep at a time)
            if (!this.ownStockRunning && filtered.some((r) => !this.ownStock.has(r.itemHrid))) {
                this.refreshOwnStock();
            }
        }
        if (this.searchQuery) {
            filtered = filtered.filter((r) => r.name.toLowerCase().includes(this.searchQuery));
        }
        if (this.filterPriceMin !== null) {
            filtered = filtered.filter((r) => r.itemPrice >= this.filterPriceMin);
        }
        if (this.filterPriceMax !== null) {
            filtered = filtered.filter((r) => r.itemPrice <= this.filterPriceMax);
        }
        if (this.filterLevelMax !== null) {
            filtered = filtered.filter((r) => r.itemLevel <= this.filterLevelMax);
        }
        // Gear only (Decompose tab): a plain lookup, so hidden rows never cost a chain walk
        if (this.currentType === 'decompose' && this.gearOnlyOn()) {
            filtered = filtered.filter((r) => Boolean(dataManager.getItemDetails(r.itemHrid)?.equipmentDetail));
        }
        // Chains are only worked out for rows still standing after the cheap filters
        if (this.profitableOnly) {
            filtered = filtered.filter((r) => passes(profitOf(r), (v) => v > 0));
        }
        if (this.filterProfitMin !== null) {
            filtered = filtered.filter((r) => passes(profitOf(r), (v) => v >= this.filterProfitMin));
        }
        if (this.filterProfitMax !== null) {
            filtered = filtered.filter((r) => passes(profitOf(r), (v) => v <= this.filterProfitMax));
        }

        // Sort — secondary sort is the other metric when primary values tie
        const byProfit = (a, b) => profitTier(a) - profitTier(b) || b.profitPerHour - a.profitPerHour;
        const sorted = [...filtered].sort((a, b) => {
            if (chainMode) {
                // An unpriced chain has no figure and sorts last
                const chainA = this.chainPerHour(a.itemHrid);
                const chainB = this.chainPerHour(b.itemHrid);
                if (chainA === null || chainB === null) {
                    if (chainA === chainB) return this.rowProfitPerHour(b) - this.rowProfitPerHour(a);
                    return chainA === null ? 1 : -1;
                }
                const primary = chainB - chainA;
                return primary !== 0 ? primary : this.rowProfitPerHour(b) - this.rowProfitPerHour(a);
            }
            if (sortMode === 'xp') {
                const primary = b.xpPerHour - a.xpPerHour;
                return primary !== 0 ? primary : byProfit(a, b);
            }
            return byProfit(a, b) || b.xpPerHour - a.xpPerHour;
        });

        // Hidden items sit out of the ranking: the rank counts only what is shown, and the cap applies to it.
        // They are drawn after it, unranked, only while "Show hidden" is on
        const visibleSorted = sorted.filter((r) => !this.isHidden(this.currentType, r.itemHrid));
        const hiddenSorted = sorted.filter((r) => this.isHidden(this.currentType, r.itemHrid));
        // Kept for the folded header's line
        const topItem = visibleSorted[0];
        this.topRow = topItem
            ? {
                  type: this.currentType,
                  name: topItem.name || dataManager.getItemDetails(topItem.itemHrid)?.name || topItem.itemHrid,
                  // The figure the table shows: a chain sort's own first step when it differs from the winner
                  profitPerHour: this.rowProfitPerHour(topItem),
                  buyersNote: this.buyersNote(topItem),
                  // The table marks a row whose outputs went unpriced: its profit is a floor
                  unpriced:
                      Boolean(topItem.retransmute?.partial) ||
                      Boolean(unpricedOutputNote(this.chainView(topItem)?.profitData)),
              }
            : null;
        if (folded) {
            this.minimizeCtl.refreshSummary();
            return;
        }
        if (hiddenSorted.length === 0) this.showHidden = false;
        const showHidden = this.showHidden;
        const hiddenToggle = this.modal.querySelector('[data-mwi-hidden-toggle]');
        if (hiddenToggle) {
            hiddenToggle.style.display = hiddenSorted.length > 0 ? '' : 'none';
            // The count is of hidden items the other filters let through; say so when more are saved than that
            const savedHidden = (this.hidden[this.currentType] || []).length;
            const countLabel =
                savedHidden > hiddenSorted.length
                    ? `${hiddenSorted.length} of ${savedHidden}`
                    : `${hiddenSorted.length}`;
            hiddenToggle.textContent = showHidden ? `Hide hidden (${countLabel})` : `Show hidden (${countLabel})`;
            hiddenToggle.title =
                savedHidden > hiddenSorted.length
                    ? `${savedHidden} items are hidden on this tab; ${hiddenSorted.length} match the current filters`
                    : '';
        }

        // Update title
        const title = this.modal.querySelector('[data-mwi-best-title]');
        if (title) {
            const typeLabel = this.currentType.charAt(0).toUpperCase() + this.currentType.slice(1);
            title.textContent = `Best Items \u2014 ${typeLabel}`;
        }

        // Update tab styling
        this.modal.querySelectorAll('[data-mwi-type-tab]').forEach((tab) => {
            const isActive = tab.getAttribute('data-mwi-type-tab') === this.currentType;
            setButtonVariant(tab, isActive ? 'primary' : 'quiet');
        });

        // Update sort button styling
        this.modal.querySelectorAll('[data-mwi-sort-btn]').forEach((btn) => {
            const isActive = btn.getAttribute('data-mwi-sort-btn') === sortMode;
            setButtonVariant(btn, isActive ? 'primary' : 'quiet');
            const buttonMode = SORT_MODES.find((m) => m.value === btn.getAttribute('data-mwi-sort-btn'));
            btn.style.display = this.sortModeUnavailable(buttonMode) ? 'none' : '';
        });

        const shopBox = this.modal.querySelector('[data-mwi-shop-prices]');
        if (shopBox) shopBox.checked = this.shopPricesOn();
        const volumeLabel = this.modal.querySelector('[data-mwi-volume-cap-label]');
        if (volumeLabel) {
            volumeLabel.style.display = liquidityCapEnabled() ? 'flex' : 'none';
            volumeLabel.querySelector('input').checked = this.volumeCapOn();
        }
        const selfUseLabel = this.modal.querySelector('[data-mwi-self-use-label]');
        if (selfUseLabel) {
            selfUseLabel.style.display =
                this.currentType === 'decompose' || this.currentType === 'transmute' ? 'flex' : 'none';
            selfUseLabel.querySelector('input').checked = config.getSettingValue(SELF_USE_SETTING, false) === true;
        }
        const retransmuteLabel = this.modal.querySelector('[data-mwi-include-retransmute-label]');
        if (retransmuteLabel) {
            const offered = this.currentType === 'transmute' && Boolean(config.getSetting(RETRANSMUTE_SETTING));
            const keeping = this.selfUseOn();
            retransmuteLabel.style.display = offered ? 'flex' : 'none';
            const retransmuteInput = retransmuteLabel.querySelector('input');
            retransmuteInput.checked = Boolean(config.getSetting(INCLUDE_RETRANSMUTE_SETTING));
            // Keeping the outputs sells nothing, so there is nothing to transmute again
            retransmuteInput.disabled = keeping;
            retransmuteLabel.querySelector('span').textContent = keeping
                ? 'Include retransmuting (off while Self-use materials is on)'
                : retransmuteGoldRate() > 0
                  ? 'Include retransmuting'
                  : 'Include retransmuting (set your gold rate)';
        }
        const gearBox = this.modal.querySelector('[data-mwi-gear-only]');
        if (gearBox) gearBox.checked = this.gearOnlyOn();
        // Only the Decompose tab has non-gear rows worth hiding
        const gearLabel = this.modal.querySelector('[data-mwi-gear-only-label]');
        if (gearLabel) gearLabel.style.display = this.currentType === 'decompose' ? 'flex' : 'none';

        // Update profitable toggle styling
        const profitToggle = this.modal.querySelector('[data-mwi-profit-toggle]');
        if (profitToggle) {
            setButtonVariant(profitToggle, this.profitableOnly ? 'primary' : 'quiet');
        }

        // Build table
        const container = this.modal.querySelector('[data-mwi-best-table]');
        if (!container) return;

        const table = document.createElement('table');
        table.style.cssText = 'width: 100%; border-collapse: collapse; font-size: 0.8rem;';

        const columns = ['#', 'Item', 'Lvl', 'Catalyst', 'Profit/hr', 'Profit/action', 'XP/hr'];
        if (chainMode) columns.splice(4, 0, 'Chain/hr');
        // A clicked header reorders the rows; one whose column is no longer drawn has nothing to sort on
        const columnSort = columns.includes(this.columnSort?.column) ? this.columnSort : null;
        const ordered = columnSort ? this.orderByColumn(sorted, columnSort) : sorted;
        const modeColumn = chainMode ? 'Chain/hr' : sortMode === 'xp' ? 'XP/hr' : 'Profit/hr';
        const shownOrder = columnSort ?? { column: modeColumn, descending: true };

        // Header row
        const thead = document.createElement('thead');
        const headerRow = document.createElement('tr');
        headerRow.style.cssText = 'border-bottom: 1px solid #555;';

        const narrow = Boolean(window.matchMedia?.('(max-width: 600px)')?.matches);
        for (const col of columns) {
            const th = document.createElement('th');
            // The column's id is its full name (a sort is kept by it); a phone shows it shortened
            th.textContent = col === 'Profit/action' && narrow ? 'Profit/act' : col;
            th.setAttribute('data-mwi-col', col);
            if (shownOrder.column === col) {
                const arrow = document.createElement('span');
                arrow.setAttribute('data-mwi-sort-arrow', shownOrder.descending ? 'desc' : 'asc');
                arrow.textContent = shownOrder.descending ? ' \u25bc' : ' \u25b2';
                th.appendChild(arrow);
                th.setAttribute('aria-sort', shownOrder.descending ? 'descending' : 'ascending');
            }
            th.addEventListener('click', () => this.chooseColumnSort(col, shownOrder));
            if (col === '#') th.title = "Back to the chosen sort's own order";
            if (col === 'Chain/hr') {
                th.title = SORT_MODES.find((m) => m.value === sortMode).title;
            }
            if (col === 'Item' && ownMode) {
                th.title = 'The number beside a name is the copies you hold, less any claimed by a plan';
            }
            th.style.cssText =
                'padding: 6px 8px; text-align: left; color: #aaa; font-weight: 500; cursor: pointer; user-select: none;';
            if (col === '#' || col === 'Lvl') th.style.textAlign = 'center';
            if (col === 'Profit/hr' || col === 'Profit/action' || col === 'XP/hr' || col === 'Chain/hr') {
                th.style.textAlign = 'right';
            }
            if (col === 'Profit/action') {
                th.title =
                    'Profit per action: the Profit/hr figure divided by the actions per hour it was worked out on';
            }
            // The ranking's track record against finished runs, once measured
            // Its record is of sold-output figures, so it says nothing about one that keeps the outputs
            if (col === 'Profit/hr' && !this.selfUseOn()) {
                appendCalibrationBadge(th, 'alchemy', {
                    actionHrid: `/actions/alchemy/${this.currentType}`,
                    label: `alchemy ${this.currentType} profit`,
                });
            }
            // Room for a seventh column on a phone
            if (narrow) th.style.padding = '6px 4px';
            headerRow.appendChild(th);
        }
        thead.appendChild(headerRow);
        table.appendChild(thead);

        // Body rows
        const tbody = document.createElement('tbody');
        const maxRows = 100;

        const playerAlchemyLevel = getPlayerAlchemyLevel();

        // Shown hidden rows sit where they would rank (dimmed, unranked) so they are never pushed past the cap
        const drawn = [];
        // Where the sweep could not read most of what the type sells (history off or not answering), that is said
        // once under the table rather than on every row. Read over the whole type, so filters cannot change it
        const checks = this.volumeCapOn()
            ? (this.cachedRankings[this.currentType] || []).map((r) => r.volumeCheck).filter(Boolean)
            : [];
        const soldItems = new Set(checks.flatMap((check) => check.items));
        const unknownItems = new Set(checks.flatMap((check) => check.unknown));
        const volumeUnread = unknownItems.size > soldItems.size * UNREAD_VOLUME_SHARE;
        const volumeReadable = checks.length > 0 && !volumeUnread;
        let rankedCount = 0;
        for (const item of ordered) {
            if (this.isHidden(this.currentType, item.itemHrid)) {
                if (showHidden) drawn.push({ item, isHidden: true, rank: 0 });
            } else if (rankedCount < maxRows) {
                rankedCount++;
                drawn.push({ item, isHidden: false, rank: rankedCount });
            }
        }

        for (let i = 0; i < drawn.length; i++) {
            const { item, isHidden, rank } = drawn[i];
            const row = document.createElement('tr');
            row.style.cssText = 'border-bottom: 1px solid #333;';
            if (isHidden) {
                row.setAttribute('data-mwi-best-hidden-row', 'true');
                row.style.opacity = '0.5';
            }

            // Hide / unhide control, then the rank (hidden rows have none)
            const rankTd = document.createElement('td');
            rankTd.style.cssText = 'padding: 4px 8px; text-align: center; color: #888; white-space: nowrap;';
            const hideBtn = document.createElement('span');
            hideBtn.setAttribute(isHidden ? 'data-mwi-best-unhide' : 'data-mwi-best-hide', 'true');
            hideBtn.textContent = isHidden ? '\u21ba' : '\u2715';
            hideBtn.title = isHidden ? 'Show this item in the table again' : 'Hide this item from the table';
            hideBtn.style.cssText = 'cursor: pointer; margin-right: 6px; color: #777;';
            const rowType = this.currentType;
            hideBtn.addEventListener('click', (e) => {
                // The row's own click opens its breakdown
                e.stopPropagation();
                this.setHidden(rowType, item.itemHrid, !isHidden);
            });
            rankTd.appendChild(hideBtn);
            const rankNumber = document.createElement('span');
            rankNumber.setAttribute('data-mwi-best-rank', 'true');
            rankNumber.textContent = isHidden ? '' : String(rank);
            rankTd.appendChild(rankNumber);
            row.appendChild(rankTd);

            // A profit without real buyers is drawn gray, and the note says what they pay
            const buyersNote = this.buyersNote(item);

            // Name (clickable → marketplace)
            const nameTd = document.createElement('td');
            nameTd.style.cssText = 'padding: 4px 8px;';
            const nameLink = document.createElement('span');
            nameLink.textContent = item.name;
            nameLink.style.cssText = `color: ${buyersNote ? '#888' : '#93c5fd'}; cursor: pointer; text-decoration: underline;`;
            nameLink.addEventListener('click', (e) => {
                e.stopPropagation();
                this.goToMarketplace(item.itemHrid);
            });
            nameTd.appendChild(nameLink);
            // The own-stock figure is the tooltip's own-use cost, not this row's single-step price
            if (item.shopPriced && !ownMode) {
                const tag = document.createElement('span');
                tag.textContent = 'shop';
                tag.setAttribute('data-mwi-shop-tag', 'true');
                tag.title =
                    item.marketPrice > 0
                        ? `Bought from the NPC shop at ${formatWithSeparator(Math.round(item.shopPrice))} coins, ` +
                          `below the market price of ${formatWithSeparator(Math.round(item.marketPrice))}.`
                        : `Bought from the NPC shop at ${formatWithSeparator(Math.round(item.shopPrice))} coins; ` +
                          'the market has no price for it.';
                tag.style.cssText =
                    'margin-left: 6px; padding: 0 4px; border-radius: 3px; font-size: 0.65rem; ' +
                    'background: #3b4a2f; color: #bef264;';
                nameTd.appendChild(tag);
            }
            // An untradable cape has no market price: its value in this row is an assumption
            if (isUntradableCape(item.itemHrid)) {
                const refined = isRefinedCape(item.itemHrid);
                const baseValue = getCapeBaseValue({ itemHrid: item.itemHrid });
                const marker = document.createElement('span');
                marker.textContent = '*';
                marker.setAttribute('data-mwi-assumed-value', 'true');
                marker.style.cssText = 'color: #fbbf24; margin-left: 2px; cursor: help;';
                marker.title =
                    'Not on the market, so its value here is an assumption: ' +
                    // Worded by the setting: a refined cape on "nothing" is complete, and a mirror setting whose mirror
                    // has no price is a floor on any cape, not a base that "counts as nothing"
                    (baseValue > 0
                        ? `the base cape counts as ${formatWithSeparator(Math.round(baseValue))} coins (the untradable-cape setting)`
                        : getCapeBaseValueMode() === CAPE_BASE_VALUE_MIRROR
                          ? 'the untradable-cape setting values the base cape as a Mirror of Protection, which has no price, so this is a floor'
                          : getCapeBaseValueMode() === CAPE_BASE_VALUE_DECOMPOSE
                            ? 'the untradable-cape setting values the base cape at what it decomposes into, and an output has no firm price (none, or only an estimate), so this is a floor'
                            : refined
                              ? 'the base cape counts as nothing (the untradable-cape setting)'
                              : 'the base cape counts as nothing (the untradable-cape setting), so this is a floor') +
                    ', plus refinement and your own enhancing cost. Never taxed.';
                nameTd.appendChild(marker);
            }
            if (ownMode) {
                const heldTag = document.createElement('span');
                heldTag.setAttribute('data-mwi-held', 'true');
                heldTag.textContent = ` \u00d7${formatWithSeparator(this.heldCount(item.itemHrid))}`;
                heldTag.style.cssText = 'color: #888; margin-left: 2px;';
                nameTd.appendChild(heldTag);
            }
            row.appendChild(nameTd);

            // Level
            const levelTd = document.createElement('td');
            levelTd.textContent = item.itemLevel;
            // Colored against the real Alchemy level, not the filter ceiling, so a row pulled in
            // by the lookahead still reads as not yet unlocked.
            const levelColor = item.itemLevel <= playerAlchemyLevel ? '#4ade80' : '#f87171';
            levelTd.style.cssText = `padding: 4px 8px; text-align: center; color: ${levelColor};`;
            row.appendChild(levelTd);

            // Catalyst
            const catTd = document.createElement('td');
            catTd.style.cssText = 'padding: 4px 8px; text-align: center;';
            const setup = this.chainView(item);
            if (setup.catalyst && this.itemsSpriteUrl) {
                const symbolId = setup.catalyst.replace('/items/', '');
                const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
                svg.setAttribute('width', '20');
                svg.setAttribute('height', '20');
                svg.setAttribute('viewBox', '0 0 1024 1024');
                svg.style.verticalAlign = 'middle';
                const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
                use.setAttribute('href', `${this.itemsSpriteUrl}#${symbolId}`);
                svg.appendChild(use);
                catTd.appendChild(svg);
                catTd.title = [CATALYST_LABELS[setup.catalyst] || symbolId, setup === item && this.catalystNote(item)]
                    .filter(Boolean)
                    .join('\n');
            } else {
                catTd.textContent = '\u2014';
                catTd.style.color = '#555';
                const reason = setup.catalyst ? '' : this.noCatalystHover(item, setup);
                if (reason) catTd.title = reason;
            }
            row.appendChild(catTd);

            // Chain/hr — the whole decompose chain, only while that is the sort
            if (chainMode) {
                const chainTd = document.createElement('td');
                const chainValue = this.chainPerHour(item.itemHrid);
                chainTd.setAttribute('data-mwi-chain', 'true');
                if (chainValue === null) {
                    const working = ownMode && !this.ownStock.has(item.itemHrid);
                    chainTd.textContent = working ? '\u2026' : '\u2014';
                    const unpricedNames = this.chainItemNames(this.chainNoteFor(item.itemHrid)?.unpriced);
                    if (working) chainTd.title = 'Working this out the way the item tooltip does';
                    else if (unpricedNames)
                        chainTd.title = `No figure: no real order on the side your pricing uses for ${unpricedNames}`;
                    else
                        chainTd.title =
                            'Part of this chain has no real order on the side your pricing uses, so it has no figure';
                    chainTd.style.cssText = 'padding: 4px 8px; text-align: right; color: #555;';
                } else {
                    const partialNames = this.chainItemNames(this.chainNoteFor(item.itemHrid)?.partial);
                    chainTd.textContent = `${partialNames ? '≥' : ''}${formatKMB(Math.round(chainValue))}`;
                    const hover = this.chainHover(item.itemHrid, item.shopPriced);
                    chainTd.title = partialNames
                        ? `${hover ? `${hover}\n` : ''}A lower bound: no real sell order on the side your pricing uses for ${partialNames}, counted at zero`
                        : hover;
                    chainTd.style.cssText = `padding: 4px 8px; text-align: right; color: ${chainValue >= 0 ? '#4ade80' : '#f87171'};`;
                }
                row.appendChild(chainTd);
            }

            // Profit/hr — the raw figure, always; a volume-bounded one always
            // says so, and one still awaiting its liquidity check says that too,
            // rather than silently showing a number that might still drop
            const profitTd = document.createElement('td');
            // A chain sort shows the chain's first step only when it is a different setup from the row's own
            // winner; the liquidity cap and its pending note belong to the winner
            const chainStep = this.differentChainStep(item);
            const chainStepShown = chainStep !== null;
            const profitVal = Math.round(chainStepShown ? chainStep.figure : item.profitPerHour);
            profitTd.textContent = `${item.retransmute?.partial ? '≥' : ''}${formatKMB(profitVal)}`;
            profitTd.title = [this.retransmuteHover(item), this.catalystNote(item)].filter(Boolean).join('\n');
            const profitColor = (value) => (buyersNote ? '#888' : value >= 0 ? '#4ade80' : '#f87171');
            profitTd.style.cssText = `padding: 4px 8px; text-align: right; color: ${profitColor(profitVal)};`;
            if (chainStepShown) {
                profitTd.title =
                    "The chain's setup for this one step, which differs from the best single-step setup. " +
                    'It was not volume-checked.';
            } else if (item.capPending) {
                profitTd.insertAdjacentHTML(
                    'beforeend',
                    '<span title="Checking how fast this sells before trusting this figure" ' +
                        'style="font-size:0.85em; margin-left:4px; color:#888;">checking…</span>'
                );
            } else if (item.liquidityLimit) {
                const unchecked = item.volumeCheck?.unknown.length
                    ? ` No market volume for ${unknownVolumeNames(item.volumeCheck.unknown)}, so that was not checked.`
                    : '';
                const limit = { ...item.liquidityLimit, detail: `${item.liquidityLimit.detail}${unchecked}` };
                profitTd.insertAdjacentHTML('beforeend', liquidityMarkerHtml(limit, { compact: true }));
            } else if (volumeReadable && item.volumeCheck?.marked) {
                const marker = document.createElement('span');
                marker.setAttribute('data-mwi-volume-unknown', 'true');
                marker.title =
                    `No market volume for ${unknownVolumeNames(item.volumeCheck.unknown)}, so this Profit/hr was not ` +
                    'checked against how much the market trades.';
                marker.textContent = 'volume unknown';
                marker.style.cssText = 'font-size:0.85em; margin-left:4px; color:#888; cursor:help;';
                profitTd.appendChild(marker);
            }
            const unpricedNote = unpricedOutputNote(setup.profitData);
            if (unpricedNote) {
                const marker = document.createElement('span');
                marker.setAttribute('data-mwi-unpriced', 'true');
                marker.title = unpricedNote;
                marker.textContent = 'unpriced';
                marker.style.cssText = 'font-size:0.85em; margin-left:4px; color:#fbbf24;';
                profitTd.appendChild(marker);
            }
            if (buyersNote) {
                const marker = document.createElement('span');
                marker.setAttribute('data-mwi-buyers-note', 'true');
                marker.title = BUYERS_TITLE;
                marker.textContent = buyersNote;
                marker.style.cssText = 'font-size:0.85em; margin-left:4px; color:#888; cursor:help;';
                profitTd.appendChild(marker);
            }
            row.appendChild(profitTd);

            // Profit/action — Profit/hr over this row's own actions an hour, a dash where those are not the same actions
            const perActionTd = document.createElement('td');
            perActionTd.setAttribute('data-mwi-profit-per-action', 'true');
            const perAction = this.rowProfitPerAction(item);
            perActionTd.title = this.profitPerActionHover(item);
            if (perAction === null) {
                perActionTd.textContent = '\u2014';
                perActionTd.style.cssText = 'padding: 4px 8px; text-align: right; color: #555;';
            } else {
                const rounded = Math.round(perAction);
                perActionTd.textContent = formatKMB(rounded);
                perActionTd.style.cssText = `padding: 4px 8px; text-align: right; color: ${profitColor(rounded)};`;
            }
            row.appendChild(perActionTd);

            // XP/hr
            const xpTd = document.createElement('td');
            xpTd.textContent = formatKMB(Math.round(this.rowXpPerHour(item)));
            xpTd.style.cssText = 'padding: 4px 8px; text-align: right; color: #93c5fd;';
            row.appendChild(xpTd);

            if (narrow) for (const cell of row.children) cell.style.padding = '4px';

            row.style.cursor = 'pointer';
            row.addEventListener('click', () => this.toggleBreakdown(row, item, tbody));

            tbody.appendChild(row);
            // A redraw (a re-rank after a price move) puts back the breakdown the player had open
            if (this.openBreakdownKey === `${this.currentType}:${item.itemHrid}`) {
                this.toggleBreakdown(row, item, tbody);
            }
        }

        table.appendChild(tbody);

        container.innerHTML = '';

        if (sorted.length === 0) {
            container.innerHTML =
                '<div style="color: #888; padding: 20px; text-align: center;">No eligible items found</div>';
        } else if (drawn.length === 0) {
            // Every match is hidden: say so, so the empty table is not mistaken for "nothing eligible"
            container.innerHTML =
                '<div style="color: #888; padding: 20px; text-align: center;">' +
                'Every matching item is hidden. Use "Show hidden" to bring some back.</div>';
        } else {
            container.appendChild(table);
            if (visibleSorted.length > maxRows) {
                const more = document.createElement('div');
                more.style.cssText = 'color: #888; text-align: center; padding: 8px; font-size: 0.75rem;';
                more.textContent = `Showing ${columnSort ? 'the first' : 'top'} ${maxRows} of ${visibleSorted.length} items`;
                container.appendChild(more);
            }
            if (volumeUnread) {
                const unread = document.createElement('div');
                unread.setAttribute('data-mwi-volume-unread', 'true');
                unread.style.cssText = 'color: #fbbf24; padding: 4px 8px; font-size: 0.75rem;';
                unread.textContent = config.getSetting('market_pooledHistory')
                    ? 'Market volume could not be read for most of what this table trades, so Profit/hr here may not be ' +
                      'checked against how much the market trades.'
                    : 'These Profit/hr figures are not volume-capped: the cap needs market history. Turn on ' +
                      '"Market: Price history panel" in settings to use it.';
                container.insertBefore(unread, table);
            }
        }
        this.restoreScroll();
    }

    /**
     * After a return trip, put the table back where the player left it. The table is drawn more than once
     * while it opens (the raw ranking, then the volume-capped one), so this runs on each draw for a few
     * seconds; a type switch or a new opening cancels it.
     */
    restoreScroll() {
        const pending = this.pendingScroll;
        if (!pending) return;
        const content = this.modal?.firstElementChild;
        if (pending.type !== this.currentType || Date.now() > pending.until || !content) {
            this.pendingScroll = null;
            return;
        }
        content.scrollTop = pending.top;
    }

    /**
     * Toggle breakdown expansion for a row
     */
    toggleBreakdown(row, item, tbody) {
        const existing = row.nextElementSibling;
        if (existing?.classList.contains('mwi-best-items-breakdown')) {
            existing.remove();
            this.openBreakdownKey = null;
            return;
        }
        this.openBreakdownKey = `${this.currentType}:${item.itemHrid}`;

        // Collapse any other open breakdown
        tbody.querySelectorAll('.mwi-best-items-breakdown').forEach((el) => el.remove());

        const expansionRow = document.createElement('tr');
        expansionRow.classList.add('mwi-best-items-breakdown');
        const td = document.createElement('td');
        // The chain sorts draw an eighth column, Chain/hr
        td.setAttribute('colspan', this.isChainMode() ? '8' : '7');
        td.style.cssText = 'padding: 8px 16px; background: #1e1e1e; font-size: 0.75rem;';
        if (item.selfUse) {
            const note = document.createElement('div');
            note.setAttribute('data-mwi-self-use-note', 'true');
            note.style.cssText = 'color: #888; margin-bottom: 4px;';
            note.textContent =
                'Self-use materials: the outputs below are valued as materials you keep, at what they would cost you to buy.';
            td.appendChild(note);
        }
        if (item.retransmute) {
            const note = document.createElement('div');
            note.setAttribute('data-mwi-retransmute-note', 'true');
            note.style.cssText = 'color: #888; margin-bottom: 4px;';
            note.textContent =
                'Profit/hr counts retransmuting (hover it for which books). Below is the transmute itself, every output sold.';
            td.appendChild(note);
        }
        td.appendChild(this.renderBreakdownContent(this.chainView(item)));
        expansionRow.appendChild(td);
        row.after(expansionRow);
    }

    /**
     * Create a clickable item name span that navigates to marketplace
     */
    _makeItemLink(name, itemHrid) {
        const link = document.createElement('span');
        link.textContent = name;
        link.style.cssText = 'color: #93c5fd; cursor: pointer; text-decoration: underline;';
        link.addEventListener('click', (e) => {
            e.stopPropagation();
            this.goToMarketplace(itemHrid);
        });
        return link;
    }

    /**
     * Render breakdown content for an expanded item row
     */
    renderBreakdownContent(item) {
        const container = document.createElement('div');
        const profitData = item.profitData;

        if (!profitData) {
            container.textContent = 'No breakdown data available';
            container.style.color = '#888';
            return container;
        }

        // Revenue section
        if (profitData.dropRevenues?.length > 0) {
            const revenueHeader = document.createElement('div');
            revenueHeader.style.cssText = 'color: #fff; font-weight: 500; margin-bottom: 2px;';
            const totalRevenue = profitData.dropRevenues
                .filter((d) => !d.isSelfReturn)
                .reduce((sum, d) => sum + d.revenuePerHour, 0);
            revenueHeader.textContent = `Revenue: ${formatKMB(Math.round(totalRevenue))}/hr`;
            container.appendChild(revenueHeader);

            const unpricedNote = unpricedOutputNote(profitData);
            if (unpricedNote) {
                const note = document.createElement('div');
                note.style.cssText = 'margin-left: 8px; color: #fbbf24;';
                note.textContent = `• ${unpricedNote}`;
                container.appendChild(note);
            }

            for (const drop of profitData.dropRevenues) {
                const itemDetails = dataManager.getItemDetails(drop.itemHrid);
                const itemName = itemDetails?.name || drop.itemHrid.split('/').pop();
                const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
                const dropsDisplay =
                    drop.dropsPerHour >= 10000
                        ? formatKMB(Math.round(drop.dropsPerHour))
                        : drop.dropsPerHour.toFixed(2);

                const line = document.createElement('div');
                line.style.cssText = 'margin-left: 8px; color: #aaa;';
                if (drop.isSelfReturn) {
                    line.style.textDecoration = 'line-through';
                    line.style.opacity = '0.6';
                }
                line.append(
                    `\u2022 `,
                    this._makeItemLink(itemName, drop.itemHrid),
                    `: ${dropsDisplay}/hr (${dropRatePct} \u00d7 ${formatPercentage(profitData.successRate, 1)} success) @ ${formatWithSeparator(Math.round(netUnitPrice(drop)))} \u2192 ${formatKMB(Math.round(drop.revenuePerHour))}/hr`
                );
                // An output some item transmutes into: the Lookup tab says what to transmute for it and how many
                if (
                    !drop.isSelfReturn &&
                    this.modal &&
                    coveredByTransmuteCalculator(drop.itemHrid, dataManager.getInitClientData()?.itemDetailMap)
                ) {
                    const how = document.createElement('span');
                    how.textContent = 'how many?';
                    how.setAttribute('data-mwi-transmute-calc', drop.itemHrid);
                    how.title = 'Open it in the Lookup tab: every route to it, what to transmute and how many to buy';
                    how.style.cssText =
                        'color: #93c5fd; cursor: pointer; text-decoration: underline; margin-left: 6px; font-size: 0.9em;';
                    how.addEventListener('click', (e) => {
                        e.stopPropagation();
                        this.showInLookup(drop.itemHrid);
                    });
                    line.append(how);
                }
                container.appendChild(line);
            }
        }

        // Costs section
        const totalCosts =
            (profitData.materialCostPerHour || 0) +
            (profitData.catalystCostPerHour || 0) +
            (profitData.totalTeaCostPerHour || 0);

        if (totalCosts > 0 || profitData.requirementCosts?.length > 0) {
            const costsHeader = document.createElement('div');
            costsHeader.style.cssText = 'color: #fff; font-weight: 500; margin-top: 6px; margin-bottom: 2px;';
            costsHeader.textContent = `Costs: ${formatKMB(Math.round(totalCosts))}/hr`;
            container.appendChild(costsHeader);

            // Input materials
            if (profitData.requirementCosts) {
                for (const req of profitData.requirementCosts) {
                    const itemDetails = dataManager.getItemDetails(req.itemHrid);
                    const itemName = itemDetails?.name || req.itemHrid.split('/').pop();
                    const line = document.createElement('div');
                    line.style.cssText = 'margin-left: 8px; color: #aaa;';
                    line.append(
                        `\u2022 `,
                        this._makeItemLink(itemName, req.itemHrid),
                        `: ${req.count}\u00d7 @ ${formatWithSeparator(Math.round(req.price))} \u2192 ${formatKMB(Math.round(req.costPerHour))}/hr`
                    );
                    container.appendChild(line);
                }
            }

            // Catalyst
            if (profitData.catalystCost?.itemHrid && profitData.catalystCostPerHour > 0) {
                const catDetails = dataManager.getItemDetails(profitData.catalystCost.itemHrid);
                const catName = catDetails?.name || profitData.catalystCost.itemHrid.split('/').pop();
                const line = document.createElement('div');
                line.style.cssText = 'margin-left: 8px; color: #aaa;';
                line.append(
                    `\u2022 `,
                    this._makeItemLink(catName, profitData.catalystCost.itemHrid),
                    ` @ ${formatWithSeparator(Math.round(profitData.catalystCost.price))} \u2192 ${formatKMB(Math.round(profitData.catalystCostPerHour))}/hr`
                );
                container.appendChild(line);
            }

            // Tea
            if (profitData.consumableCosts?.length > 0) {
                for (const tea of profitData.consumableCosts) {
                    const teaDetails = dataManager.getItemDetails(tea.itemHrid);
                    const teaName = teaDetails?.name || tea.itemHrid.split('/').pop();
                    const line = document.createElement('div');
                    line.style.cssText = 'margin-left: 8px; color: #aaa;';
                    line.append(
                        `\u2022 `,
                        this._makeItemLink(teaName, tea.itemHrid),
                        ` \u2192 ${formatKMB(Math.round(tea.costPerHour))}/hr`
                    );
                    container.appendChild(line);
                }
            }
        }

        // Stats line
        const statsLine = document.createElement('div');
        statsLine.style.cssText = 'color: #888; margin-top: 6px; font-size: 0.7rem;';
        const parts = [];
        if (profitData.actionsPerHour) parts.push(`${Math.round(profitData.actionsPerHour)}/hr`);
        if (profitData.successRate) parts.push(`${formatPercentage(profitData.successRate, 1)} success`);
        if (profitData.efficiency != null) parts.push(`${formatPercentage(profitData.efficiency, 1)} efficiency`);
        statsLine.textContent = parts.join(' | ');
        // What this item's own recorded attempts say about the success rate the
        // row above was ranked on. Beside the forecast, never inside it — the
        // ranking is computed from `profitData` alone, and `alchemy-measured-rate.js`
        // sets out why feeding a measurement back into a ranking that decides
        // what gets run is a trap rather than an improvement.
        appendMeasuredRate(
            statsLine,
            this.currentType,
            { inputItemHrid: item.itemHrid, catalystHrid: item.catalyst || null, enhancementLevel: 0 },
            { predicted: profitData.successRate }
        );
        container.appendChild(statsLine);

        return container;
    }
}

const alchemyBestItems = new AlchemyBestItems();

export default alchemyBestItems;
