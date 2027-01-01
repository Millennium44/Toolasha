/**
 * Philosopher's Stone Transmutation Calculator
 *
 * Calculates expected value and ROI for transmuting items into Philosopher's Stones.
 * Shows a sortable table of all items that can transmute into philos with live market data.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import alchemyProfitCalculator from './alchemy-profit-calculator.js';
import { formatLargeNumber, formatPercentage, timeReadable } from '../../utils/formatters.js';
import { getEnhancementMultiplier } from '../../utils/enhancement-multipliers.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { SKILLING_SPECIAL_STATS, talismanStat } from '../../utils/talisman-bonuses.js';
import { SECONDS_PER_HOUR } from '../../utils/profit-constants.js';
import { getAlchemyCoinCost } from '../../utils/alchemy-fees.js';
import {
    calculateActionsPerHour,
    calculatePriceAfterTax,
    calculateValueAfterTax,
    calculateTeaCostsPerHour,
    resolveItemPrice,
} from '../../utils/profit-helpers.js';
import { createCuratedRecord, mergeMaps } from '../../utils/persisted-record.js';
import { settingsUI as sharedSettingsUI } from '../../utils/bundle-bridge.js';
import { parseShorthandAmount } from '../../utils/number-parser.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { patientTickPrice } from '../../utils/patient-tick.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { cannotBuy, ironCowBook } from '../../utils/ironcow-valuation.js';
import { getCustomPrice } from '../settings/custom-price-overrides.js';
import { getAlchemyOutputShopValue } from '../../utils/alchemy-shop-value.js';
import {
    computeRefinementCraftCost,
    findRefinementAction,
    isRefinedItem,
    resolveRefinedItemCost,
} from '../../utils/refined-item-cost.js';
import { PHILO_HRID } from '../alchemy/philosophers-stone-hrid.js';
import {
    CAPE_BASE_VALUE_ZERO,
    getCapeBaseValue,
    getCapeBaseValueMode,
    isRefinedCape,
    isUntradableCape,
} from '../../utils/untradable-cape.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { ensurePhoneCompactButtonStyles } from '../../utils/phone-compact-buttons.js';

const PRIME_CATALYST_HRID = '/items/prime_catalyst';
const TRANSMUTE_CATALYST_HRID = '/items/catalyst_of_transmutation';
/**
 * The catalysts a setup can slot. The success bonus of each is read from the alchemy calculator
 * (catalystSuccessBonus: a fraction, 0.25 = +25 points inside the additive success sum), which is where
 * the rest of Toolasha takes it from; the game data does not carry it.
 */
const SETUP_CATALYSTS = {
    none: { hrid: null, label: null },
    transmute: { hrid: TRANSMUTE_CATALYST_HRID, label: 'Transmute' },
    prime: { hrid: PRIME_CATALYST_HRID, label: 'Prime' },
};
const CATALYST_MODES = ['auto', 'none', 'transmute', 'prime'];
const TEA_MODES = ['auto', 'off', 'on'];
/** Profit/hr gaps smaller than this (relative) are a tie, and a tie goes to the setup with fewer consumables */
const SETUP_TIE_EPSILON = 1e-9;
const TRANSMUTE_ACTION_HRID = '/actions/alchemy/transmute';
const CATALYTIC_TEA_HRID = '/items/catalytic_tea';
const CATALYTIC_TEA_BUFF_TYPE = '/buff_types/alchemy_success';
// Only used when actionDetailMap is unavailable (offline/no init data) — the
// real time comes from actionDetails.baseTimeCost, scaled by speed/efficiency.
const FALLBACK_ACTION_TIME_SECONDS = 20;
/**
 * Which side of the book each pricing mode buys and sells at.
 * Mirrors the profitCalc_pricingMode options in settings-schema.js.
 */
const PRICING_MODES = {
    conservative: { buy: 'ask', sell: 'bid', label: 'Instant buy / Instant sell' },
    hybrid: { buy: 'ask', sell: 'ask', label: 'Instant buy / Patient sell' },
    optimistic: { buy: 'bid', sell: 'ask', label: 'Patient buy / Patient sell' },
    patientBuy: { buy: 'bid', sell: 'bid', label: 'Patient buy / Instant sell' },
};

// Philo gamba is a long-tail lottery: rows are only worth acting on if they
// still pay when every stone is dumped into a standing bid, so this table
// starts conservative even when the global profit setting is more generous.
const DEFAULT_PRICING_MODE = 'conservative';
const GLOBAL_PRICING_MODE = 'global';

/** The key the calculator's settings live under, per character */
const SETTINGS_KEY = 'philoCalculatorSettings';

/** Column-header note shown while "I own the inputs" is on, and which columns it touches */
const OWN_INPUTS_NOTE = 'Owned loot: costed at the sell-after-tax price given up, not the buy price.';
const OWN_INPUTS_COLUMNS = new Set([
    'cost',
    'transmuteCost',
    'ev',
    'profitPerPhiloInstant',
    'profitMargin',
    'profitPerHour',
    'revenuePerHour',
    'costPerHour',
]);

/** Column-header note shown while "Keep the Philo" is on, and which columns it touches */
const KEEP_PHILO_NOTE = 'Keeping the Philo: valued at full price, no market tax deducted.';
const KEEP_PHILO_COLUMNS = new Set(['ev', 'profitPerPhiloInstant', 'profitMargin', 'profitPerHour', 'revenuePerHour']);

/**
 * The result table's columns, in display order. Shared between the drawn
 * table and the Copy-as-text button so what gets copied always matches what
 * is on screen.
 */
const TABLE_COLUMNS = [
    { key: 'name', label: 'Item', align: 'left' },
    {
        key: 'setup',
        label: 'Setup',
        align: 'left',
        title: 'The catalyst and tea this row is costed with. On Auto it is whichever earns the most per hour for this item; hover a cell for every candidate.',
    },
    { key: 'cost', label: 'Cost' },
    { key: 'philoChance', label: 'Philo %' },
    { key: 'returnChance', label: 'Return %' },
    { key: 'transmuteChance', label: 'Base Xmute %' },
    { key: 'effectiveTransmuteChance', label: 'Eff. Xmute %' },
    { key: 'transmuteCost', label: 'Xmute Cost' },
    { key: 'ev', label: 'EV' },
    { key: 'itemsPerAction', label: 'Items/Act' },
    { key: 'actionsPerPhilo', label: 'Acts/Philo' },
    { key: 'itemsPerPhilo', label: 'Items/Philo' },
    {
        key: 'inputCostPerPhilo',
        label: 'Input Cost/Philo',
        title: 'Items/Philo × the item cost: what the items used up for one stone cost, to set beside the philo price. Catalyst, tea and coin fees are not in it.',
    },
    {
        key: 'profitPerPhiloInstant',
        label: 'Profit/Philo (instant | patient)',
        title: 'Left: stones sold into standing bids. Right: stones listed and waited out at ask. Sorts on instant.',
    },
    { key: 'profitMargin', label: 'Margin' },
    { key: 'timePerPhiloSeconds', label: 'Time/Philo' },
    { key: 'profitPerHour', label: 'Profit/Hr' },
    { key: 'revenuePerHour', label: 'Revenue/Hr' },
    { key: 'costPerHour', label: 'Cost/Hr' },
];

/** Shown where an unpriced row has no figure */
const BLANK = '\u2014';

/**
 * Plain-text value for one column of a row, formatted the same way the table
 * cell itself is (minus color/click behaviour, which text can't carry).
 * @param {string} key - Column key
 * @param {Object} row - Row data, as produced by calculateRow
 * @returns {string} The cell's text
 */
export function formatRowValue(key, row) {
    const value = row[key];
    if (key === 'name') return value;
    if (key === 'setup') return value ?? BLANK;
    if ((key === 'profitPerPhiloInstant' ? row.profitPerPhiloInstant : value) == null) return BLANK;
    switch (key) {
        case 'profitPerPhiloInstant':
            return (
                `${formatLargeNumber(Math.round(row.profitPerPhiloInstant))} | ` +
                `${formatLargeNumber(Math.round(row.profitPerPhiloPatient))}`
            );
        case 'philoChance':
        case 'returnChance':
        case 'transmuteChance':
        case 'effectiveTransmuteChance':
            return formatPercentage(value, 2);
        case 'profitMargin':
            return formatPercentage(value, 1);
        case 'timePerPhiloSeconds':
            return timeReadable(value);
        case 'itemsPerAction':
            return value.toFixed(2);
        default:
            return formatLargeNumber(Math.round(value));
    }
}

/**
 * The table, as tab-separated text: a header row of column labels, then one
 * row per item. Pastes cleanly into chat or a spreadsheet either way.
 * @param {Array<{key: string, label: string}>} columns - Columns, in order
 * @param {Array<Object>} rows - Row data, in display order
 * @returns {string} Tab-separated text, one line per row plus the header
 */
export function rowsToTsv(columns, rows) {
    const header = columns.map((col) => col.label).join('\t');
    const lines = rows.map((row) => columns.map((col) => formatRowValue(col.key, row)).join('\t'));
    return [header, ...lines].join('\n');
}

/**
 * Fold stored settings under the ones in memory — only consulted before this
 * character's settings have been read back (see `createCuratedRecord`): the
 * toggles key by key with memory winning, and the per-item cost overrides
 * likewise entry by entry, so a cost typed in before the read landed is kept
 * and none stored is dropped.
 * @param {Object} stored - The settings as read back
 * @param {Object} memory - The settings as held
 * @returns {Object} The merged settings
 */
function mergeSettings(stored, memory) {
    const theirs = stored && typeof stored === 'object' ? stored : {};
    const ours = memory && typeof memory === 'object' ? memory : {};
    const maps = mergeMaps();
    return { ...maps(theirs, ours), itemCostOverrides: maps(theirs.itemCostOverrides, ours.itemCostOverrides) };
}

/**
 * The settings as stored, per character. A curated record because the
 * per-item cost overrides are typed in by hand: a read that cannot be made
 * leaves the values in hand rather than blanking them, no write goes out over
 * a store that could not be read first, and once this character's settings
 * have been read back a cleared override stays cleared.
 */
const settingsRecord = createCuratedRecord({
    base: SETTINGS_KEY,
    store: 'settings',
    empty: () => ({}),
    merge: mergeSettings,
    migrate: 'adopt',
    // The calculator is read when it opens and saved on every change, so a second tab's cost override or toggle
    // saved since would be erased by this tab's whole copy. Each mode is stored beside the old switch derived
    // from it, which comes from the same tab as the mode.
    threeWay: {
        groups: [
            ['catalystMode', 'useCatalyst'],
            ['teaMode', 'useCatalyticTea'],
        ],
    },
    immediate: true,
    label: 'PhiloCalculator',
});

/** Whose settings the record holds, so a switch never shows one character the other's */
let settingsOwner = null;

/**
 * Read a price box: plain digits, grouping in the game's number format or en-US, and K/M/B shorthand ("1.5m").
 * An empty or unreadable box is not a price, so the figure already in use stays.
 * @param {string} text - What was typed
 * @returns {number|null} Whole coins, or null when the box holds no price
 */
function readPriceBox(text) {
    if (String(text ?? '').trim() === '') return null;
    const amount = parseShorthandAmount(text);
    if (amount !== null) return Math.round(amount);
    // The box is seeded with the browser's own grouping, which may not be the game's ("1.234.567" beside an en-US
    // game), so digits with separators and nothing else still read as the whole number they show
    return /^\d[\d.,\s\u00a0\u202f']*$/.test(String(text).trim()) ? Number(String(text).replace(/\D/g, '')) : null;
}

class PhiloCalculator {
    constructor() {
        this.isInitialized = false;
        this.modal = null;
        // Profit per hour is what the table is read for; cost was only ever a
        // stable default, not a useful one.
        this.sortColumn = 'profitPerHour';
        this.sortDirection = 'desc';

        // User-editable inputs
        this.philoPrice = 0;
        this.philoBid = 0;
        this.philoAsk = 0;
        // Prime Catalyst price (the "Catalyst Price" box) and the Catalyst of Transmutation's
        this.catalystPrice = 0;
        this.transmuteCatalystPrice = 0;
        // Which catalyst / tea each row is costed with: 'auto' lets every row pick its own best,
        // anything else forces that one on the whole table
        this.catalystMode = 'auto';
        this.teaMode = 'auto';
        this.catalyticTeaRatioBoost = 0;
        this.drinkConcentrationLevel = null; // 0-20; null = not saved yet (auto-detect from gear)
        this.hideNegativeProfitItems = true;
        this.filterText = '';
        this.pricingMode = DEFAULT_PRICING_MODE;
        // "I own the inputs": items being transmuted are loot already held, so
        // their cost is the sell-after-tax price given up, not the buy price.
        this.ownInputs = false;
        // "Capes from owned stones": a refined cape is its base cape (the Untradable capes setting) plus its
        // refinement stones at the sell-after-tax price, without switching any other input to owned. Implied
        // by ownInputs, which wins.
        this.capesFromOwnedStones = false;
        // "Keep the Philo": the stone is used, not sold, so it is valued at the
        // full price with no market tax taken off.
        this.keepPhilo = false;
        // Per-item manual cost basis, hrid → coins (the buy-side twin of the
        // philo price input)
        this.itemCostOverrides = {};
        this._manualPhiloPrice = false;
        this._manualCatalystPrice = false;
        this._manualTransmuteCatalystPrice = false;
        this._escHandler = null;
        // Bumped by every openModal() and by disable(), so an opening that an
        // await outlived knows it is no longer the one wanted
        this._openGeneration = 0;

        // Cached row data
        this.rows = [];
        // Per-pass caches, cleared on every recalculation
        this._actionStatsCache = new Map();
        this._bonusRevenueCache = new Map();
    }

    /**
     * Legacy switch, kept so older callers and saves read the same way: "Prime Catalyst forced on".
     * @returns {boolean} True when the table is forced to the Prime Catalyst
     */
    get useCatalyst() {
        return this.catalystMode === 'prime';
    }

    set useCatalyst(value) {
        this.catalystMode = value ? 'prime' : 'none';
    }

    /**
     * Legacy switch: "Catalytic Tea forced on".
     * @returns {boolean} True when the table is forced to use the tea
     */
    get useCatalyticTea() {
        return this.teaMode === 'on';
    }

    set useCatalyticTea(value) {
        this.teaMode = value ? 'on' : 'off';
    }

    /**
     * Initialize the feature
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('market_showPhiloCalculator')) {
            return;
        }

        this.isInitialized = true;
        this.addSettingsButton();

        // A `when` as well as a registration, because the calculator has no
        // toggle of its own to no-op when switched off: openModal() would
        // happily draw the modal for a feature the player has turned off,
        // and the setting can go off without disable() being run
        registerCommand({
            name: 'Philo Gamba',
            hint: 'Enhancing gamba profitability, costed against the market',
            run: () => this.openModal(),
            when: () => config.getSetting('market_showPhiloCalculator') === true,
        });
    }

    /**
     * Disable / cleanup the feature
     */
    disable() {
        // An openModal() still waiting on its settings read stands down
        this._openGeneration += 1;
        try {
            unregisterCommand('Philo Gamba');
            this.closeModal();
            this._ensureSettingsButton = null;
            document.querySelectorAll('.mwi-philo-calc-button').forEach((button) => button.remove());
            this.isInitialized = false;
        } catch (error) {
            console.error('[Philo Calculator] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Close the modal and remove its document-level listeners
     */
    closeModal() {
        // A price typed into the Philo or catalyst boxes lasts only while the panel is open: the next opening
        // quotes the market again
        this._manualPhiloPrice = false;
        this._manualCatalystPrice = false;
        this._manualTransmuteCatalystPrice = false;
        if (this.modal) {
            this.modal.remove();
            this.modal = null;
        }
        if (this._escHandler) {
            document.removeEventListener('keydown', this._escHandler);
            this._escHandler = null;
        }
    }

    /**
     * Add "Philo Gamba" button to settings panel
     */
    addSettingsButton() {
        const ensureButtonExists = () => {
            // The settings panel's callback list cannot drop an entry, so this is hooked once and reads the
            // current function: switched off, the hook does nothing and the button stays gone
            if (!this.isInitialized) return;
            const settingsPanel = document.querySelector('[class*="SettingsPanel"]');
            if (!settingsPanel) return;

            if (settingsPanel.querySelector('.mwi-philo-calc-button')) {
                return;
            }

            const button = document.createElement('button');
            button.className = 'mwi-philo-calc-button';
            button.textContent = 'Philo Gamba';
            styleGameButton(button, 'primary');
            button.style.margin = '10px';
            ensurePhoneCompactButtonStyles();

            button.addEventListener('click', () => {
                this.openModal();
            });

            // Insert after the market history button if it exists, otherwise at top
            const historyButton = settingsPanel.querySelector('.mwi-market-history-button');
            if (historyButton) {
                historyButton.after(button);
            } else {
                settingsPanel.insertBefore(button, settingsPanel.firstChild);
            }
        };

        this._ensureSettingsButton = ensureButtonExists;
        const settingsUI = sharedSettingsUI();
        if (!this._settingsPanelHooked && settingsUI && typeof settingsUI.onSettingsPanelAppear === 'function') {
            settingsUI.onSettingsPanelAppear(() => this._ensureSettingsButton?.());
            this._settingsPanelHooked = true;
        }

        ensureButtonExists();
    }

    /**
     * Get item name from game data
     * @param {string} itemHrid - Item HRID
     * @returns {string} Item name
     */
    getItemName(itemHrid) {
        const initData = dataManager.getInitClientData();
        const itemData = initData?.itemDetailMap?.[itemHrid];
        return itemData?.name || itemHrid.replace('/items/', '').replaceAll('_', ' ');
    }

    /**
     * Resolve the pricing mode this table is currently calculating with.
     * 'global' defers to the shared profitCalc_pricingMode setting; anything
     * unrecognised falls back to the conservative default.
     * @returns {string} A key of PRICING_MODES
     */
    resolvePricingMode() {
        if (this.pricingMode === GLOBAL_PRICING_MODE) {
            const globalMode = config.getSettingValue('profitCalc_pricingMode', 'hybrid');
            return PRICING_MODES[globalMode] ? globalMode : 'hybrid';
        }
        return PRICING_MODES[this.pricingMode] ? this.pricingMode : DEFAULT_PRICING_MODE;
    }

    /**
     * Which book side ('ask' or 'bid') the active pricing mode uses
     * @param {string} side - 'buy' or 'sell'
     * @returns {string} 'ask' or 'bid'
     */
    getPriceType(side) {
        return PRICING_MODES[this.resolvePricingMode()][side];
    }

    /**
     * Philo sale price for a given book side. A manually entered price wins
     * outright — the user has told us what they will actually get. A custom sell price from the
     * settings comes next, for both columns, as every other custom price here does.
     * @param {string} [sellType] - 'bid' or 'ask'; defaults to the active mode
     * @returns {number} Price before market tax
     */
    getPhiloPrice(sellType) {
        if (this._manualPhiloPrice) {
            return this.philoPrice || 0;
        }
        const custom = getCustomPrice(PHILO_HRID, 0, 'sell');
        if (custom !== null) return custom;
        const type = sellType || this.getPriceType('sell');
        const quote = (type === 'bid' ? this.philoBid : this.philoAsk) || 0;
        return this.patientQuote(quote, 'sell', type, { ask: this.philoAsk, bid: this.philoBid }, PHILO_HRID) || 0;
    }

    /**
     * The patient +1 tick, on a raw order-book quote, when this table follows
     * the global pricing mode. An explicitly chosen mode prices at exactly the
     * book side it names; a manual price or override never reaches here.
     * @param {number|null} price - Quote at `basis`
     * @param {'buy'|'sell'} side - Transaction side
     * @param {string} basis - 'ask' or 'bid'
     * @param {{ask: number|null, bid: number|null}} book - The item's book, for the no-crossing check
     * @param {string} itemHrid - Item HRID, for the band clamp
     * @param {number} [enhancementLevel=0] - Enhancement level
     * @returns {number|null} The ticked price, or `price` unchanged
     */
    patientQuote(price, side, basis, book, itemHrid, enhancementLevel = 0) {
        if (this.pricingMode !== GLOBAL_PRICING_MODE) return price;
        return patientTickPrice(price, side, basis, {
            ask: book?.ask ?? null,
            bid: book?.bid ?? null,
            itemHrid,
            enhancementLevel,
        });
    }

    /**
     * The book this table prices an item from. Iron Cow, option not 'market': no book to buy or sell against, so
     * both sides take the same Iron Cow value (as key-cost.js's buyPriceFor). A side the market API holds at the
     * usual price, because no offer stands near it, is no quote: it reads as an empty one, which every caller
     * already flags or falls back from.
     * @param {string} itemHrid - Item HRID
     * @param {number} [enhancementLevel=0] - Enhancement level
     * @returns {{ask: number|null, bid: number|null}|null} Null when the market has nothing
     */
    bookFor(itemHrid, enhancementLevel = 0) {
        const ironCow = ironCowBook(itemHrid, enhancementLevel);
        if (ironCow) return ironCow;
        const price = marketAPI.getPrice(itemHrid, enhancementLevel);
        if (!price?.askEstimated && !price?.bidEstimated) return price;
        return { ask: price.askEstimated ? null : price.ask, bid: price.bidEstimated ? null : price.bid };
    }

    /**
     * Load default prices from market data (respecting the active pricing mode)
     */
    loadDefaultPrices() {
        const philoPriceData = this.bookFor(PHILO_HRID);
        this.philoBid = philoPriceData?.bid > 0 ? philoPriceData.bid : 0;
        this.philoAsk = philoPriceData?.ask > 0 ? philoPriceData.ask : 0;
        if (!this._manualPhiloPrice) {
            this.philoPrice = this.getPhiloPrice();
        }

        if (!this._manualCatalystPrice) {
            this.catalystPrice = this.quoteCatalyst(PRIME_CATALYST_HRID);
        }
        if (!this._manualTransmuteCatalystPrice) {
            this.transmuteCatalystPrice = this.quoteCatalyst(TRANSMUTE_CATALYST_HRID);
        }
    }

    /**
     * A catalyst's market price on the table's buy side. An empty side is no quote: the other side's price is
     * not a stand-in (a bid is not what buying costs), so the catalyst stays unpriced and the row is flagged.
     * @param {string} hrid - Catalyst item HRID
     * @returns {number} Coins, 0 when nothing quotes the buy side
     */
    quoteCatalyst(hrid) {
        const custom = getCustomPrice(hrid, 0, 'buy');
        if (custom !== null) return custom;
        const catalystPriceData = this.bookFor(hrid);
        const buyType = this.getPriceType('buy');
        const preferred = catalystPriceData?.[buyType];
        const [price, basis] = preferred > 0 ? [preferred, buyType] : [0, null];
        return this.patientQuote(price, 'buy', basis, catalystPriceData, hrid);
    }

    /**
     * What one catalyst costs, or null when nothing prices it: no quote and no price typed in.
     * An unpriced catalyst is never free; a typed 0 ("I own them") is a price.
     * @param {'none'|'transmute'|'prime'} key - Catalyst choice
     * @returns {number|null} Coins per catalyst
     */
    catalystPriceFor(key) {
        if (key === 'none') return 0;
        const prime = key === 'prime';
        const price = prime ? this.catalystPrice : this.transmuteCatalystPrice;
        const manual = prime ? this._manualCatalystPrice : this._manualTransmuteCatalystPrice;
        // A custom 0 is a price too
        const hrid = prime ? PRIME_CATALYST_HRID : TRANSMUTE_CATALYST_HRID;
        return price > 0 || manual || getCustomPrice(hrid, 0, 'buy') !== null ? price || 0 : null;
    }

    /**
     * Calculate catalytic tea base bonus from game data (item definition)
     * @returns {number} Base ratioBoost from item definition
     */
    calculateCatalyticTeaRatioBoost() {
        try {
            const gameData = dataManager.getInitClientData();
            if (!gameData?.itemDetailMap) return 0;

            const teaItem = gameData.itemDetailMap['/items/catalytic_tea'];
            if (!teaItem?.consumableDetail?.buffs) return 0;

            // Find alchemy success buff
            for (const buff of teaItem.consumableDetail.buffs) {
                if (buff.typeHrid === CATALYTIC_TEA_BUFF_TYPE) {
                    return buff.ratioBoost || 0;
                }
            }

            return 0;
        } catch (error) {
            console.error('[PhiloCalculator] Failed to calculate catalytic tea ratio boost:', error);
            return 0;
        }
    }

    /**
     * What would be written: every setting the calculator keeps.
     * @returns {Object} The settings as held
     */
    settingsSnapshot() {
        return {
            catalystMode: this.catalystMode,
            teaMode: this.teaMode,
            // The old two-switch shape, written alongside so a build that predates the modes reads a
            // sensible table: the forced setup where there is one, its old default (Prime, no tea) on Auto
            useCatalyst: this.catalystMode === 'auto' ? true : this.catalystMode === 'prime',
            useCatalyticTea: this.teaMode === 'on',
            drinkConcentrationLevel: this.drinkConcentrationLevel,
            hideNegativeProfitItems: this.hideNegativeProfitItems,
            filterText: this.filterText,
            pricingMode: this.pricingMode,
            itemCostOverrides: this.itemCostOverrides,
            ownInputs: this.ownInputs,
            capesFromOwnedStones: this.capesFromOwnedStones,
            keepPhilo: this.keepPhilo,
        };
    }

    /**
     * Load settings from storage.
     *
     * Read every time the calculator is opened, so the key is the one
     * belonging to whoever is logged in now. A read that cannot be made leaves
     * the values in hand — unless they are another character's, which must
     * not stand in for this one's nor be folded into their record.
     */
    /** The calculator's per-character options at their constructor defaults */
    resetSettingsToDefaults() {
        this.catalystMode = 'auto';
        this.teaMode = 'auto';
        this.drinkConcentrationLevel = null;
        this.hideNegativeProfitItems = true;
        this.filterText = '';
        this.pricingMode = DEFAULT_PRICING_MODE;
        this.ownInputs = false;
        this.capesFromOwnedStones = false;
        this.keepPhilo = false;
        this.itemCostOverrides = {};
    }

    async loadSettings() {
        try {
            const who = dataManager.getCurrentCharacterId?.() || null;
            if (who !== settingsOwner) {
                settingsRecord.reset();
                settingsOwner = who;
                // Back to defaults before reading the new owner's record: when
                // it is empty or unreadable, the block below assigns nothing,
                // and the previous character's choices (own-use toggles, cost
                // overrides) would silently price this character's rows.
                this.resetSettingsToDefaults();
            }
            const previous = settingsRecord.get();
            settingsRecord.set({});
            const readable = await settingsRecord.load();
            // A switch inside the read overtook it: `previous` is the departed character's
            if ((dataManager.getCurrentCharacterId?.() || null) !== who) return;
            if (!readable) settingsRecord.set(previous);
            const saved = readable ? settingsRecord.get() : null;
            if (saved && Object.keys(saved).length > 0) {
                // A save from before the modes holds only the two switches: it keeps behaving as it did
                // (the matching forced setup). Only a player who never saved a choice starts on Auto
                // (the record always carries an empty itemCostOverrides, so "saved" alone says nothing).
                // A save from before the modes that still reads the old default (Prime on, tea off) was never a
                // choice: it starts on Auto like a new player (the maintainer's call). One that changed either
                // checkbox keeps the matching fixed setup.
                const untouchedOldDefault =
                    !('catalystMode' in saved) &&
                    !('teaMode' in saved) &&
                    saved.useCatalyst !== false &&
                    saved.useCatalyticTea !== true;
                const oldSwitches =
                    !untouchedOldDefault &&
                    (typeof saved.useCatalyst === 'boolean' || typeof saved.useCatalyticTea === 'boolean');
                // A saved mode wins only while the old switches beside it still say what it would write. An
                // older build keeps the mode it does not know (the record merges) but rewrites the switches,
                // so a mismatch means the older build changed the setting last, and its switches are taken.
                const catalystModeHolds =
                    CATALYST_MODES.includes(saved.catalystMode) &&
                    (typeof saved.useCatalyst !== 'boolean' ||
                        saved.useCatalyst === (saved.catalystMode === 'auto' || saved.catalystMode === 'prime'));
                if (catalystModeHolds) {
                    this.catalystMode = saved.catalystMode;
                } else if (oldSwitches) {
                    this.catalystMode = saved.useCatalyst === false ? 'none' : 'prime';
                }
                const teaModeHolds =
                    TEA_MODES.includes(saved.teaMode) &&
                    (typeof saved.useCatalyticTea !== 'boolean' || saved.useCatalyticTea === (saved.teaMode === 'on'));
                if (teaModeHolds) {
                    this.teaMode = saved.teaMode;
                } else if (oldSwitches) {
                    this.teaMode = saved.useCatalyticTea === true ? 'on' : 'off';
                }
                // ?? not || — an explicitly saved +0 must not fall back to auto-detect
                this.drinkConcentrationLevel = saved.drinkConcentrationLevel ?? null;
                this.hideNegativeProfitItems = saved.hideNegativeProfitItems !== false;
                this.filterText = saved.filterText || '';
                const savedMode = saved.pricingMode;
                this.pricingMode =
                    savedMode === GLOBAL_PRICING_MODE || PRICING_MODES[savedMode] ? savedMode : DEFAULT_PRICING_MODE;
                this.itemCostOverrides =
                    saved.itemCostOverrides && typeof saved.itemCostOverrides === 'object'
                        ? { ...saved.itemCostOverrides }
                        : {};
                this.ownInputs = saved.ownInputs || false;
                this.capesFromOwnedStones = saved.capesFromOwnedStones === true;
                this.keepPhilo = saved.keepPhilo || false;
            }
        } catch (error) {
            console.error('[PhiloCalculator] Failed to load settings:', error);
        }
    }

    /**
     * Save settings to storage
     */
    async saveSettings() {
        try {
            settingsRecord.set(this.settingsSnapshot());
            await settingsRecord.save();
        } catch (error) {
            console.error('[PhiloCalculator] Failed to save settings:', error);
        }
    }

    /**
     * Get drink concentration for a given enhancement level
     * @param {number} enhancementLevel - Enhancement level (0-20)
     * @returns {number} Drink concentration as decimal (e.g., 0.1032 for 10.32%)
     */
    getDrinkConcentrationForLevel(enhancementLevel) {
        try {
            const gameData = dataManager.getInitClientData();
            const equipment = dataManager.getEquipment();
            if (!equipment || !gameData?.itemDetailMap) return 0;

            let totalConcentration = 0;
            const baseConcentrationByLevel = new Map();

            // Scan equipment for drink concentration items and their base values
            for (const [_slotHrid, equippedItem] of equipment) {
                const itemDetails = gameData.itemDetailMap[equippedItem.itemHrid];
                if (!itemDetails?.equipmentDetail?.noncombatStats?.drinkConcentration) continue;

                const baseConcentration = itemDetails.equipmentDetail.noncombatStats.drinkConcentration;
                baseConcentrationByLevel.set(equippedItem.itemHrid, baseConcentration);
            }

            // If we have drink concentration items, apply the requested enhancement level
            for (const [itemHrid, baseConcentration] of baseConcentrationByLevel) {
                const itemDetails = gameData.itemDetailMap[itemHrid];
                const multiplier = getEnhancementMultiplier(itemDetails, enhancementLevel);
                totalConcentration += baseConcentration * multiplier;
            }

            return totalConcentration;
        } catch (error) {
            console.error('[PhiloCalculator] Failed to get drink concentration:', error);
            return 0;
        }
    }

    /**
     * Resolve the crafting cost of a refined item: the market cost of the
     * refinement materials its upgrade action consumes, plus the acquisition
     * cost of the base item being refined (market ask → shop → production
     * cost). Bases with no resolvable price (skilling capes, which the player
     * already owns) contribute nothing.
     * @param {string} itemHrid - Refined item HRID
     * @returns {number|null} Craft cost, or null when not resolvable
     */
    getRefinementCraftCost(itemHrid) {
        const result = computeRefinementCraftCost(itemHrid, this.craftCostOptions());
        if (!result) return null;
        this._craftBaseNotes = this._craftBaseNotes || {};
        this._craftBaseNotes[itemHrid] = result.baseNote;
        this._craftBreakdowns = this._craftBreakdowns || {};
        this._craftBreakdowns[itemHrid] = result.lines;
        return result.cost;
    }

    /**
     * This table's price injection for the shared refinement-cost utility: its
     * own pricing mode, its patient tick and its Iron Cow book, so the shared
     * arithmetic produces the numbers this table has always shown.
     * @returns {{priceMaterial: Function, priceBase: Function, getItemName: Function}} Injection
     */
    craftCostOptions() {
        const buyType = this.getPriceType('buy');
        return {
            priceMaterial: (hrid) => {
                const custom = getCustomPrice(hrid, 0, 'buy');
                if (custom !== null) return custom;
                const priceData = this.bookFor(hrid);
                const preferred = priceData?.[buyType];
                const ask = priceData?.ask;
                // An ask stands in for a missing bid: it can be bought at. A bid never stands in for a missing
                // ask (see quoteCatalyst): it is not what buying costs, so the craft stays unpriced.
                const [rawPrice, basis] = preferred > 0 ? [preferred, buyType] : ask > 0 ? [ask, 'ask'] : [null, null];
                if (rawPrice === null) return null;
                return this.patientQuote(rawPrice, 'buy', basis, priceData, hrid);
            },
            // The base item is bought on the same side as the materials above: this table's mode, its patient
            // tick on a plain book quote (a custom price, a shop floor or an estimate has no queue to jump)
            priceBase: (hrid) => {
                const base = resolveItemPrice(hrid, { side: 'buy', mode: buyType, context: 'profit' });
                if (base.missing || base.partial || !(base.price > 0)) return null;
                if (base.custom || base.estimated) return base.price;
                const book = this.bookFor(hrid);
                return base.price === book?.[buyType]
                    ? this.patientQuote(base.price, 'buy', buyType, book, hrid)
                    : base.price;
            },
            getItemName: (hrid) => this.getItemName(hrid),
        };
    }

    /**
     * Scan itemDetailMap for all items that can transmute into Philosopher's Stone
     * @returns {Array} Array of { itemHrid, itemDetails } objects
     */
    findPhiloTransmuteItems() {
        const gameData = dataManager.getInitClientData();
        if (!gameData?.itemDetailMap) return [];

        const results = [];

        for (const [itemHrid, itemDetails] of Object.entries(gameData.itemDetailMap)) {
            const alchemy = itemDetails?.alchemyDetail;
            if (!alchemy?.transmuteDropTable || !alchemy.transmuteSuccessRate) continue;

            const hasPhilo = alchemy.transmuteDropTable.some((drop) => drop.itemHrid === PHILO_HRID);
            if (hasPhilo) {
                results.push({ itemHrid, itemDetails });
            }
        }

        return results;
    }

    /**
     * Under-level transmute success penalty.
     * perLevel = 0.9 / itemLevel, applied only when below the item's level.
     *
     * Delegates to the canonical calculator instead of re-deriving the alchemy level, so an
     * Alchemy Tea in the live slots lifts this table's penalty the same way it lifts the
     * transmute panel's — reimplementing it here previously read only the base skill level.
     *
     * @param {number} itemLevel - Item level being transmuted
     * @returns {number} Negative penalty term, or 0 when at/above level
     */
    getLevelPenalty(itemLevel) {
        return alchemyProfitCalculator.getUnderLevelPenalty(itemLevel || 1);
    }

    /**
     * Action time and efficiency for transmuting an item of a given level.
     * Alchemy scales efficiency off the item's level rather than the action's
     * own requirement, so results are cached per item level.
     * @param {number} itemLevel - Item level being transmuted
     * @returns {{actionTime: number, efficiency: number, estimated: boolean}} Action stats
     */
    getActionStats(itemLevel) {
        const level = itemLevel || 1;
        if (this._actionStatsCache.has(level)) {
            return this._actionStatsCache.get(level);
        }

        let stats = {
            actionTime: FALLBACK_ACTION_TIME_SECONDS,
            efficiency: 0,
            estimated: true,
            conservation: 0,
            drinks: [],
        };
        try {
            const gameData = dataManager.getInitClientData();
            const actionDetails = gameData?.actionDetailMap?.[TRANSMUTE_ACTION_HRID];
            // Equipment and drinks from one context, as alchemy-profit-calculator.js reads them
            const actionContext = resolveActionContext('/action_types/alchemy');
            // Chance (talisman Conservation) a catalyst that would be used up is kept instead; an estimated row
            // still charges the catalyst, so it keeps the chance too
            const conservation = Math.min(
                1,
                Math.max(0, talismanStat(actionContext.equipment, SKILLING_SPECIAL_STATS.conservation))
            );
            stats.conservation = conservation;
            // Every drink in the context lifts this row's efficiency, speed or level, so each is also paid for
            // (Catalytic Tea is its own candidate setup and is charged only where that setup drinks it)
            stats.drinks = (actionContext.drinks || []).filter(
                (drink) => drink?.itemHrid && drink.itemHrid !== CATALYTIC_TEA_HRID
            );
            if (actionDetails?.baseTimeCost) {
                const actionStats = calculateActionStats(actionDetails, {
                    skills: dataManager.getSkills(),
                    equipment: actionContext.equipment,
                    actionContext,
                    itemDetailMap: gameData.itemDetailMap,
                    includeCommunityBuff: true,
                    levelRequirementOverride: level,
                });
                if (actionStats?.actionTime > 0) {
                    stats = {
                        actionTime: actionStats.actionTime,
                        efficiency: (actionStats.totalEfficiency || 0) / 100,
                        estimated: false,
                        conservation,
                        drinks: stats.drinks,
                    };
                }
            }
        } catch (error) {
            console.error('[PhiloCalculator] Failed to calculate action stats:', error);
        }

        this._actionStatsCache.set(level, stats);
        return stats;
    }

    /**
     * Drink cost charged against a single action, and whether the market prices every drink. Teas are
     * consumed on a clock, not per action, so the hourly burn is divided by the action rate the same
     * way calculateTeaCostsPerHour is consumed elsewhere.
     * @param {number} actionsPerHour - Effective actions per hour (with efficiency)
     * @param {Array<{itemHrid: string}>} [drinkSlots] - The drinks to price; Catalytic Tea alone by default
     * @returns {{perAction: number, missing: boolean}} Coins per action; missing when a drink has no price
     */
    getTeaCost(actionsPerHour, drinkSlots = [{ itemHrid: CATALYTIC_TEA_HRID }]) {
        if (!(actionsPerHour > 0) || drinkSlots.length === 0) {
            return { perAction: 0, missing: false };
        }

        try {
            const gameData = dataManager.getInitClientData();
            const buyType = this.getPriceType('buy');
            const teaCosts = calculateTeaCostsPerHour({
                drinkSlots,
                drinkConcentration: this.getDrinkConcentrationForLevel(this.drinkConcentrationLevel),
                itemDetailMap: gameData?.itemDetailMap || {},
                getItemPrice: (hrid) => {
                    // Following Global, no explicit mode: getItemPrice resolves the same buy
                    // side and applies the patient tick the catalyst and inputs already take
                    const mode = this.pricingMode === GLOBAL_PRICING_MODE ? undefined : buyType;
                    const resolved = resolveItemPrice(hrid, { side: 'buy', mode, context: 'profit' });
                    return resolved.missing || resolved.partial ? null : resolved.price;
                },
            });
            return { perAction: teaCosts.totalCostPerHour / actionsPerHour, missing: teaCosts.hasMissingPrices };
        } catch (error) {
            console.error('[PhiloCalculator] Failed to calculate tea cost:', error);
            return { perAction: 0, missing: true };
        }
    }

    /**
     * Alchemy essence and rare (artisan's crate) revenue for one transmute
     * attempt. The rates and prices come from the canonical alchemy calculator
     * rather than being re-derived here; a row whose input has no market data
     * there simply contributes no bonus revenue.
     * @param {string} itemHrid - Item being transmuted
     * @param {string} [sellType] - 'bid' or 'ask'; defaults to the active mode's sell side
     * @returns {number} Coins per action, after market tax
     */
    getBonusRevenuePerAction(itemHrid, sellType = this.getPriceType('sell')) {
        const cacheKey = `${itemHrid}|${sellType}`;
        if (this._bonusRevenueCache.has(cacheKey)) {
            return this._bonusRevenueCache.get(cacheKey);
        }

        let total = 0;
        try {
            const transmute = alchemyProfitCalculator.calculateTransmuteProfit(itemHrid);
            const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
            for (const drop of transmute?.dropRevenues || []) {
                if (!drop?.isEssence && !drop?.isRare) continue;
                // The canonical calculator prices a listed drop on the global mode (and its
                // tick); this table has its own mode, so a listed, non-openable drop is
                // re-quoted on that side. Openable crates stay at their expected value, and
                // a drop with no book keeps the calculator's value-map figure, and one with a custom sell
                // price keeps the calculator's, which already counts it.
                // The calculator's own figure is already after tax (a sold drop) or an expected value
                let revenue = drop.revenuePerAttempt || 0;
                const keepsFigure =
                    itemDetailMap[drop.itemHrid]?.isOpenable || getCustomPrice(drop.itemHrid, 0, 'sell') !== null;
                const book = keepsFigure ? null : this.bookFor(drop.itemHrid);
                const quote = book?.[sellType];
                if (quote > 0 && drop.dropRate > 0) {
                    // Re-quoted raw off the book, so the tax comes off here, once
                    revenue =
                        drop.dropRate *
                        calculatePriceAfterTax(this.patientQuote(quote, 'sell', sellType, book, drop.itemHrid));
                }
                total += revenue;
            }
        } catch (error) {
            console.error('[PhiloCalculator] Failed to resolve bonus drop revenue:', error);
            total = 0;
        }

        this._bonusRevenueCache.set(cacheKey, total);
        return total;
    }

    /**
     * What one already-owned unit of an item is worth: the sell-after-tax price
     * given up by feeding it to the transmuter instead of listing it. This is
     * the opportunity cost of loot you hold, so it bypasses the buy-side
     * quote/craft-cost comparison entirely — ownership makes how the item is
     * normally acquired irrelevant.
     * @param {string} itemHrid - Item HRID
     * @returns {number|null} Coins, after market tax, or null when unpriced on the sell side
     */
    resolveOwnedInputValue(itemHrid) {
        const custom = getCustomPrice(itemHrid, 0, 'sell');
        if (custom !== null) return calculatePriceAfterTax(custom);
        const sellType = this.getPriceType('sell');
        const otherSellType = sellType === 'ask' ? 'bid' : 'ask';
        const book = this.bookFor(itemHrid);
        const preferred = book?.[sellType];
        const other = book?.[otherSellType];
        const [rawValue, basis] =
            preferred > 0 ? [preferred, sellType] : other > 0 ? [other, otherSellType] : [0, null];
        if (!basis) return null;
        const quoted = this.patientQuote(rawValue, 'sell', basis, book, itemHrid);
        return calculatePriceAfterTax(quoted);
    }

    /**
     * What one refined item is worth when the player owns everything it is made from: the base item plus
     * every refinement stone, each at the sell-after-tax price given up (see resolveOwnedInputValue), the
     * coin fee at face value. Counts follow the Artisan reduction, as the craft estimate does. An
     * untradable base takes the Untradable capes setting, as the craft estimate does. Any term nothing
     * prices makes the whole cost a needs-price row: a missing price is never summed as 0.
     * @param {string} itemHrid - Refined item HRID
     * @returns {Object|null} Cost basis (a needs-price one when a term is unpriced), or null when the item has
     *   no refinement recipe
     */
    resolveOwnedRefinedCost(itemHrid) {
        const action = findRefinementAction(itemHrid);
        if (!action) return null;
        const owned = computeRefinementCraftCost(itemHrid, {
            priceMaterial: (hrid) => this.resolveOwnedInputValue(hrid),
            priceBase: (hrid) => this.resolveOwnedInputValue(hrid),
            getItemName: (hrid) => this.getItemName(hrid),
        });
        // An unpriced stone makes the computation answer null; a tradable base with no sell side is flagged
        if (!owned || owned.baseNote === 'unpriced') return this.needsPriceBasis();

        let cost = owned.cost;
        const lines = [...owned.lines];
        if (owned.baseNote === 'untradable') {
            const baseValue = this.capeBaseValue(action.upgradeItemHrid);
            if (baseValue > 0) {
                cost += baseValue;
                lines.push(
                    `Base item: untradable, ${formatLargeNumber(Math.round(baseValue))} (Untradable capes setting)`
                );
            } else if (getCapeBaseValueMode() === CAPE_BASE_VALUE_ZERO) {
                lines.push('Base item: untradable, counted as nothing (Untradable capes setting)');
            } else {
                return this.needsPriceBasis();
            }
        } else if (action.upgradeItemHrid) {
            const baseValue = this.resolveOwnedInputValue(action.upgradeItemHrid);
            lines.push(
                `${this.getItemName(action.upgradeItemHrid)}: ${formatLargeNumber(Math.round(baseValue))} (sell-after-tax)`
            );
        }
        this._ownedRefinedBreakdowns = this._ownedRefinedBreakdowns || {};
        this._ownedRefinedBreakdowns[itemHrid] = lines;
        return { itemCost: cost, selfReturnUnitValue: cost, source: 'owned', fallbackLevel: 0 };
    }

    /**
     * Resolve what one input item costs to acquire, and what a returned copy of
     * it is worth back.
     *
     * The book side follows the active pricing mode. Refined items compare the
     * +0 quote against crafting (base item + refinement materials) and take the
     * cheaper path; capes are often listed only at low enhancement levels, so
     * those are scanned as a last resort — and a row priced that way is flagged,
     * because a +3 listing is not a cost basis a +0 transmute can be run at.
     *
     * When "own the inputs" is on, none of that applies: the item is already in
     * hand, so it is costed at what selling it would fetch (after tax) rather
     * than what buying or crafting one would cost, and a self-return is valued
     * the same way — it is just as sellable as the input itself. That falls
     * back to the normal costing only when the item has no sell-side quote at
     * all, so an owned row is never dropped for want of a bid.
     *
     * An untradable item (the capes) has no listing to find. Its value comes from
     * the "Untradable capes: base value" setting when that yields a figure;
     * otherwise the row needs a price from the player (`needsPrice`, `itemCost`
     * null) rather than being costed at 0. A tradable item with no price is
     * still dropped.
     * @param {string} itemHrid - Item HRID
     * @param {Object} [itemDetails] - The item's game data; read from the item map when omitted
     * @returns {{itemCost: number|null, selfReturnUnitValue: number, source: string, fallbackLevel: number,
     *   needsPrice?: boolean}|null}
     */
    resolveItemCost(itemHrid, itemDetails) {
        this._ownedRefinedBreakdowns = this._ownedRefinedBreakdowns || {};
        delete this._ownedRefinedBreakdowns[itemHrid];
        const override = this.itemCostOverrides[itemHrid];
        if (typeof override === 'number' && override > 0) {
            return { itemCost: override, selfReturnUnitValue: override, source: 'override', fallbackLevel: 0 };
        }

        if (this.ownInputs) {
            // A refined cape is account bound, so a listing is no sale given up: it is always its base item
            // plus the refinement stones, each valued as owned
            if (isRefinedItem(itemHrid)) {
                const parts = this.resolveOwnedRefinedCost(itemHrid);
                if (parts) return parts;
            }
            const ownedValue = this.resolveOwnedInputValue(itemHrid);
            if (ownedValue !== null) {
                return { itemCost: ownedValue, selfReturnUnitValue: ownedValue, source: 'owned', fallbackLevel: 0 };
            }
        }

        // "Capes from owned stones" alone: only a refined untradable cape is costed as owned, every other input
        // keeps its normal costing. "I own the inputs" already did this above and wins.
        if (this.capesFromOwnedStones && isRefinedItem(itemHrid) && isUntradableCape(itemHrid)) {
            const parts = this.resolveOwnedRefinedCost(itemHrid);
            if (parts) return parts;
        }

        const buyType = this.getPriceType('buy');
        const quoteAt = (level) => {
            const custom = getCustomPrice(itemHrid, level, 'buy');
            if (custom !== null) return custom;
            const priceData = this.bookFor(itemHrid, level);
            if (!(priceData?.[buyType] > 0)) return null;
            return this.patientQuote(priceData[buyType], 'buy', buyType, priceData, itemHrid, level);
        };

        if (isRefinedItem(itemHrid)) {
            const resolved = resolveRefinedItemCost(itemHrid, {
                quoteAt,
                craft: this.craftCostOptions(),
                sellQuote: (hrid) => {
                    const custom = getCustomPrice(hrid, 0, 'sell');
                    if (custom !== null) return custom;
                    const sellType = this.getPriceType('sell');
                    const otherSellType = sellType === 'ask' ? 'bid' : 'ask';
                    const base = this.bookFor(hrid);
                    const preferred = base?.[sellType];
                    const other = base?.[otherSellType];
                    const [rawValue, basis] =
                        preferred > 0 ? [preferred, sellType] : other > 0 ? [other, otherSellType] : [0, null];
                    return basis ? this.patientQuote(rawValue, 'sell', basis, base, hrid) : 0;
                },
            });
            if (!resolved) return this.untradableCostBasis(itemHrid, itemDetails);
            // The craft breakdown the tooltip reads is a side effect of pricing
            // the craft path, and is recorded whether or not that path won
            if (resolved.craft) {
                this._craftBaseNotes = this._craftBaseNotes || {};
                this._craftBaseNotes[itemHrid] = resolved.baseNote;
                this._craftBreakdowns = this._craftBreakdowns || {};
                this._craftBreakdowns[itemHrid] = resolved.breakdown;
            }
            const { itemCost, selfReturnUnitValue, source, fallbackLevel } = resolved;
            // A craft whose base is an untradable cape leaves the cape itself out of the bill: add it at the
            // cape setting's value. On "nothing" that is the player's choice, so the stones alone are the
            // whole cost; a mirror setting with no mirror price is a missing term, which asks for a price.
            if (source === 'craft' && resolved.baseNote === 'untradable') {
                const baseValue = this.capeBaseValue(itemHrid);
                this._craftBaseNotes = this._craftBaseNotes || {};
                if (!(baseValue > 0)) {
                    if (getCapeBaseValueMode() === CAPE_BASE_VALUE_ZERO) {
                        this._craftBaseNotes[itemHrid] = 'capeZero';
                        return { itemCost, selfReturnUnitValue, source, fallbackLevel };
                    }
                    this._craftBaseNotes[itemHrid] = 'needsPrice';
                    return this.needsPriceBasis();
                }
                this._craftBaseNotes[itemHrid] = 'capeSetting';
                this._craftBaseValues = this._craftBaseValues || {};
                this._craftBaseValues[itemHrid] = baseValue;
                const market = quoteAt(0);
                const total = market > 0 ? Math.min(market, itemCost + baseValue) : itemCost + baseValue;
                return { itemCost: total, selfReturnUnitValue: total, source, fallbackLevel };
            }
            return { itemCost, selfReturnUnitValue, source, fallbackLevel };
        }

        const itemCost = quoteAt(0);
        if (itemCost === null || itemCost === undefined) return this.untradableCostBasis(itemHrid, itemDetails);
        return { itemCost, selfReturnUnitValue: itemCost, source: 'market', fallbackLevel: 0 };
    }

    /**
     * The cost basis of an item nothing priced: dropped when it is tradable (or unknown), a
     * `needsPrice` row when it is untradable. An untradable cape takes the cape setting's value first.
     * @param {string} itemHrid - Item HRID
     * @param {Object} [itemDetails] - The item's game data
     * @returns {Object|null} Cost basis, or null when the row should not be shown
     */
    untradableCostBasis(itemHrid, itemDetails) {
        const details = itemDetails ?? dataManager.getInitClientData()?.itemDetailMap?.[itemHrid];
        if (!details || details.isTradable === true) return null;
        // Only an unrefined cape takes the setting; an unresolved refined one is missing its stones'
        // price, so it stays a needs-price row
        if (isUntradableCape(itemHrid) && !isRefinedCape(itemHrid)) {
            const baseValue = this.capeBaseValue(itemHrid);
            if (baseValue > 0) {
                return { itemCost: baseValue, selfReturnUnitValue: baseValue, source: 'capeSetting', fallbackLevel: 0 };
            }
        }
        return this.needsPriceBasis();
    }

    /**
     * The Untradable capes setting's value, read on this table's buy side: its explicit mode when it
     * has one, the global pricing (and patient tick) only while it follows Global.
     * @param {string} [itemHrid] - The cape (or its refined version) being valued; the decompose option needs it
     * @returns {number} Value, or 0 when the setting yields none
     */
    capeBaseValue(itemHrid) {
        const mode = this.pricingMode === GLOBAL_PRICING_MODE ? undefined : this.getPriceType('buy');
        return getCapeBaseValue({ context: 'profit', mode, itemHrid });
    }

    /** @returns {Object} The cost basis of a row that waits for the player's price */
    needsPriceBasis() {
        return { itemCost: null, selfReturnUnitValue: 0, source: 'needsPrice', fallbackLevel: 0, needsPrice: true };
    }

    /**
     * The setups a row may be costed with, cheapest first (fewest consumables; the order is the tie-break).
     * A forced catalyst or tea narrows its half to that one choice; Auto leaves all of them.
     * @returns {Array<{catalyst: string, tea: boolean}>} Candidate setups
     */
    candidateSetups() {
        const catalysts = this.catalystMode === 'auto' ? ['none', 'transmute', 'prime'] : [this.catalystMode];
        const teas = this.teaMode === 'auto' ? [false, true] : [this.teaMode === 'on'];
        const setups = [];
        for (const tea of teas) {
            for (const catalyst of catalysts) setups.push({ catalyst, tea });
        }
        const consumables = (s) => (s.catalyst === 'none' ? 0 : 1) + (s.tea ? 1 : 0);
        return setups.sort((a, b) => consumables(a) - consumables(b));
    }

    /**
     * Short text for a setup: "Prime + Tea", "Transmute", "None".
     * @param {string} catalyst - 'none' | 'transmute' | 'prime'
     * @param {boolean} tea - Whether the Catalytic Tea is drunk
     * @returns {string} Label
     */
    setupLabel(catalyst, tea) {
        const parts = [SETUP_CATALYSTS[catalyst]?.label, tea ? 'Tea' : null].filter(Boolean);
        return parts.length ? parts.join(' + ') : 'None';
    }

    /**
     * Calculate all columns for a single item, costed with the best setup (catalyst x tea) for it, or
     * with the one setup the player forced.
     * @param {string} itemHrid - Item HRID
     * @param {Object} itemDetails - Item detail object
     * @returns {Object|null} Row data or null if price unavailable
     */
    calculateRow(itemHrid, itemDetails) {
        const alchemy = itemDetails.alchemyDetail;
        const baseTransmuteRate = alchemy.transmuteSuccessRate;

        // Find philo drop rate
        const philoDrop = alchemy.transmuteDropTable.find((d) => d.itemHrid === PHILO_HRID);
        if (!philoDrop) return null;

        const itemLevel = itemDetails.itemLevel || 1;
        const levelPenalty = this.getLevelPenalty(itemLevel);
        const bulkMultiplier = alchemy.bulkMultiplier || 1;
        const philoDropRate = philoDrop.dropRate;
        const avgPhiloCount = (philoDrop.minCount + philoDrop.maxCount) / 2;

        const costBasis = this.resolveItemCost(itemHrid, itemDetails);
        if (!costBasis) return null;
        const { selfReturnUnitValue, source: costSource, fallbackLevel } = costBasis;
        // Without a price the arithmetic runs on 0 so it stays finite, but nothing derived from that 0
        // is shown: it would read as a free item
        const needsPrice = costBasis.needsPrice === true;
        const itemCost = needsPrice ? 0 : costBasis.itemCost;

        // Transmute coin fee — see utils/alchemy-fees.js (bulkMultiplier already folded in)
        const coinCost = getAlchemyCoinCost(itemDetails, 'transmute');

        // Real action time and efficiency from game data
        const { actionTime, efficiency, estimated, conservation = 0, drinks = [] } = this.getActionStats(itemLevel);
        const actionsPerHour = calculateActionsPerHour(actionTime) * (1 + efficiency);

        // Each liquidation speed sells the essences on its own side of the book, like every other drop
        const bonusRevenueInstant = this.getBonusRevenuePerAction(itemHrid, 'bid');
        const bonusRevenuePatient = this.getBonusRevenuePerAction(itemHrid, 'ask');

        // Everything below the setup is the same whichever catalyst and tea the row uses: the value of one
        // successful transmute's drops on each book side. Only the success rate scales it.
        // Per book side: a drop with an ask and no bid leaves only the instant column a floor
        const unpricedBySide = { bid: new Set(), ask: new Set() };
        const valuePerSuccessFor = (sellType) => {
            let value = 0;
            for (const drop of alchemy.transmuteDropTable) {
                let dropValue;
                if (drop.itemHrid === itemHrid) {
                    dropValue = selfReturnUnitValue;
                } else if (drop.itemHrid === PHILO_HRID) {
                    // Kept, not sold: the full price, no market tax taken off.
                    const philoPrice = this.getPhiloPrice(sellType);
                    // No quote on this side and none typed in: the row leaves the stone out, so it is a floor
                    const chosen = this._manualPhiloPrice || getCustomPrice(PHILO_HRID, 0, 'sell') !== null;
                    if (!(philoPrice > 0) && !chosen) unpricedBySide[sellType].add(PHILO_HRID);
                    dropValue = this.keepPhilo ? philoPrice : calculatePriceAfterTax(philoPrice);
                } else {
                    const custom = getCustomPrice(drop.itemHrid, 0, 'sell');
                    const book = this.bookFor(drop.itemHrid);
                    const quote = book?.[sellType];
                    if (custom !== null) {
                        dropValue = calculatePriceAfterTax(custom);
                    } else if (quote > 0) {
                        // Only the patient column (a sale at the ask) can move
                        dropValue = calculatePriceAfterTax(
                            this.patientQuote(quote, 'sell', sellType, book, drop.itemHrid)
                        );
                    } else {
                        // No quote: a shop conversion prices it (taxed, since turning it into gold is a market sale),
                        // as in the alchemy calculator. Anything else nothing can price is left out and flagged,
                        // so the row reads as a floor, never as an unflagged 0
                        const shopValue = getAlchemyOutputShopValue(drop.itemHrid);
                        if (shopValue) {
                            dropValue = calculateValueAfterTax(shopValue.valuePerUnit);
                        } else {
                            unpricedBySide[sellType].add(drop.itemHrid);
                            continue;
                        }
                    }
                }

                const avgCount = (drop.minCount + drop.maxCount) / 2;
                value += drop.dropRate * avgCount * bulkMultiplier * dropValue;
            }
            return value;
        };
        const valuePerSuccessInstant = valuePerSuccessFor('bid');
        const valuePerSuccessPatient = valuePerSuccessFor('ask');
        const sellsInstant = this.getPriceType('sell') === 'bid';
        const bonusRevenuePerAction = sellsInstant ? bonusRevenueInstant : bonusRevenuePatient;

        // Net items consumed per action (input minus expected self-returns), both sides at bulk scale
        const selfDrop = alchemy.transmuteDropTable.find((d) => d.itemHrid === itemHrid);
        const selfDropRate = selfDrop ? selfDrop.dropRate : 0;
        const avgSelfCount = selfDrop ? (selfDrop.minCount + selfDrop.maxCount) / 2 : 0;

        // Revenue includes the self-return, valued at the item's cost: blank only when it has one
        const selfValued = (value) => (needsPrice && selfDropRate > 0 ? null : value);

        const drinkConcentration = this.getDrinkConcentrationForLevel(this.drinkConcentrationLevel);
        // The tea's price does not depend on the row's setup, so it is looked up once, and only if a candidate drinks
        let teaCost = null;
        // The drinks whose efficiency, speed or level the row takes are drunk in every setup: priced once
        let drinkCost = null;

        /**
         * The row as one setup would produce it.
         * @param {{catalyst: string, tea: boolean}} setup - Catalyst and tea
         * @returns {Object|null} { row, profit, unpriced: [labels with no price] }, null when it never succeeds
         */
        const buildFor = ({ catalyst, tea }) => {
            // Calculate additive bonuses. The under-level penalty is a negative
            // term in the same sum, matching the game's success formula:
            // min(1, base × (1 + catalyst + levelPenalty + tea))
            let totalBonus = levelPenalty;
            if (tea && this.catalyticTeaRatioBoost > 0) {
                totalBonus += this.catalyticTeaRatioBoost * (1 + drinkConcentration);
            }
            const catalystHrid = SETUP_CATALYSTS[catalyst].hrid;
            if (catalystHrid) {
                totalBonus += alchemyProfitCalculator.catalystSuccessBonus(catalystHrid);
            }

            const successRate = Math.max(0, Math.min(1.0, baseTransmuteRate * (1 + totalBonus)));
            if (!(successRate > 0)) return null; // Under-levelled into never succeeding

            // Philos actually produced per action — bulk transmutes roll the whole
            // drop table at bulk scale, the same scale the input cost is charged at
            const philosPerAction = successRate * philoDropRate * avgPhiloCount * bulkMultiplier;
            if (!(philosPerAction > 0)) return null;

            // A catalyst or tea nothing prices is never treated as free: it blanks the cost figures of a row
            // that was forced to it, and Auto does not consider it at all
            const unpriced = [];
            drinkCost ??= this.getTeaCost(actionsPerHour, drinks);
            if (drinkCost.missing) unpriced.push('Drinks');
            const catalystUnitPrice = this.catalystPriceFor(catalyst);
            if (catalystUnitPrice === null) unpriced.push(this.setupLabel(catalyst, false));
            if (tea) {
                teaCost ??= this.getTeaCost(actionsPerHour);
                if (teaCost.missing) unpriced.push('Tea');
            }
            const blank = needsPrice || unpriced.length > 0;
            const costDerived = (value) => (blank ? null : value);

            // Catalyst cost per action (consumed only on success, less the share Conservation keeps)
            const catalystCostPerAction = successRate * (catalystUnitPrice ?? 0) * (1 - conservation);
            // Teas are drunk on a clock, so the hourly burn is spread over this row's actions per hour
            const teaCostPerAction = (tea ? teaCost.perAction : 0) + drinkCost.perAction;

            // Total cost per transmute action
            const totalCostPerAction = itemCost * bulkMultiplier + catalystCostPerAction + coinCost + teaCostPerAction;

            const evInstant = successRate * valuePerSuccessInstant + bonusRevenueInstant;
            const evPatient = successRate * valuePerSuccessPatient + bonusRevenuePatient;
            const evPerAction = sellsInstant ? evInstant : evPatient;

            // Profit per action (EV now includes philo value)
            const profitPerAction = evPerAction - totalCostPerAction;

            // Actions and items needed per philo
            const actionsPerPhilo = 1 / philosPerAction;

            const returnChancePerAction = successRate * selfDropRate;
            const itemsPerAction = bulkMultiplier * (1 - returnChancePerAction * avgSelfCount);

            // Items needed per philo (net items consumed × actions needed)
            const itemsPerPhilo = actionsPerPhilo * itemsPerAction;

            // Profit per philo obtained, at both liquidation speeds
            const profitPerPhilo = profitPerAction * actionsPerPhilo;
            const profitPerPhiloInstant = (evInstant - totalCostPerAction) * actionsPerPhilo;
            const profitPerPhiloPatient = (evPatient - totalCostPerAction) * actionsPerPhilo;

            // Profit margin
            const profitMargin = profitPerAction / totalCostPerAction;

            // Time per philo (efficiency buys extra actions, not shorter ones)
            const timePerPhiloSeconds = actionsPerHour > 0 ? (actionsPerPhilo / actionsPerHour) * SECONDS_PER_HOUR : 0;

            const profitPerHour = profitPerAction * actionsPerHour;

            // Revenue and cost per hour
            const revenuePerHour = evPerAction * actionsPerHour;
            const costPerHour = totalCostPerAction * actionsPerHour;

            const row = {
                itemHrid,
                name: this.getItemName(itemHrid),
                cost: needsPrice ? null : itemCost,
                needsPrice,
                // Drops nothing could price on the side the shown figures use: left out of the revenue, so the row is a
                // floor. The paired Instant | Patient cell marks each of its halves by its own side
                unpricedOutputs: [...unpricedBySide[sellsInstant ? 'bid' : 'ask']],
                unpricedOutputsInstant: [...unpricedBySide.bid],
                unpricedOutputsPatient: [...unpricedBySide.ask],
                costSource,
                costFallbackLevel: fallbackLevel,
                // Displayed as the game shows them: conditional on a successful transmute
                philoChance: philoDropRate,
                returnChance: selfDropRate,
                transmuteChance: baseTransmuteRate,
                effectiveTransmuteChance: successRate,
                levelPenalty,
                transmuteCost: costDerived(totalCostPerAction),
                teaCostPerAction,
                bonusRevenuePerAction,
                ev: selfValued(evPerAction),
                evInstant: selfValued(evInstant),
                evPatient: selfValued(evPatient),
                itemsPerAction,
                actionsPerPhilo,
                itemsPerPhilo,
                // Net of the copies that come back, so it reads directly against the philo price
                inputCostPerPhilo: costDerived(itemsPerPhilo * itemCost),
                profitPerPhilo: costDerived(profitPerPhilo),
                profitPerPhiloInstant: costDerived(profitPerPhiloInstant),
                profitPerPhiloPatient: costDerived(profitPerPhiloPatient),
                profitMargin: costDerived(profitMargin),
                actionTime,
                efficiency,
                actionTimeEstimated: estimated,
                actionsPerHour,
                timePerPhiloSeconds,
                profitPerHour: costDerived(profitPerHour),
                revenuePerHour: selfValued(revenuePerHour),
                costPerHour: costDerived(costPerHour),
                pricingMode: this.resolvePricingMode(),
            };
            return { row, profit: row.profitPerHour, unpriced, catalyst, tea };
        };

        const candidates = this.candidateSetups().map(buildFor).filter(Boolean);
        if (candidates.length === 0) return null;

        // Only setups that can be priced compete; if the player forced an unpriced one, it is all there is
        const priced = candidates.filter((c) => c.unpriced.length === 0);
        const pool = priced.length > 0 ? priced : candidates;
        // Candidates arrive cheapest first, so a later one must beat the best so far by more than a tie
        let best = pool[0];
        for (const candidate of pool.slice(1)) {
            if (best.profit == null || candidate.profit == null) continue;
            if (candidate.profit > best.profit + SETUP_TIE_EPSILON * Math.max(1, Math.abs(best.profit))) {
                best = candidate;
            }
        }

        return {
            ...best.row,
            // Short text of what the row was costed with; a dash while the item itself has no price
            setup: needsPrice ? null : this.setupLabel(best.catalyst, best.tea),
            setupChoice: { catalyst: best.catalyst, tea: best.tea },
            setupForced: this.catalystMode !== 'auto' || this.teaMode !== 'auto',
            // Every setup considered and what it earned per hour (null: no price for it, or for the item)
            setupCandidates: candidates.map((c) => ({
                label: this.setupLabel(c.catalyst, c.tea),
                profitPerHour: c.profit,
                unpriced: c.unpriced,
                chosen: c === best,
            })),
            setupUnpriced: best.unpriced,
        };
    }

    /**
     * Calculate all rows
     */
    calculateAllRows() {
        const items = this.findPhiloTransmuteItems();
        this.rows = [];
        // Gear, teas and prices can all have moved since the last pass
        this._actionStatsCache.clear();
        this._bonusRevenueCache.clear();

        for (const { itemHrid, itemDetails } of items) {
            const row = this.calculateRow(itemHrid, itemDetails);
            if (row) {
                this.rows.push(row);
            }
        }

        this.sortRows();
    }

    /**
     * Sort rows by current sort column and direction
     */
    sortRows() {
        const col = this.sortColumn;
        const dir = this.sortDirection === 'asc' ? 1 : -1;

        this.rows.sort((a, b) => {
            const aVal = a[col];
            const bVal = b[col];

            // Blank (unpriced) values sort after priced ones in either direction
            if (aVal == null || bVal == null) return (aVal == null) - (bVal == null);
            if (typeof aVal === 'string') {
                return dir * aVal.localeCompare(bVal);
            }
            return dir * (aVal - bVal);
        });
    }

    /**
     * Handle column header click for sorting
     * @param {string} column - Column key to sort by
     */
    toggleSort(column) {
        if (this.sortColumn === column) {
            this.sortDirection = this.sortDirection === 'asc' ? 'desc' : 'asc';
        } else {
            this.sortColumn = column;
            this.sortDirection = 'desc';
        }
        this.sortRows();
        this.renderTable();
    }

    /**
     * Open the calculator modal
     */
    async openModal() {
        this.closeModal();

        // Who the modal is being opened for, and which opening this is. The
        // settings read below is an await, and a character switch (which tears
        // the feature down), a disable(), or a second open can all land inside
        // it. Drawing anyway would show the departed character's values, and
        // the first edit would save them under the arriving character's key.
        const who = dataManager.getCurrentCharacterId?.() || null;
        const opening = ++this._openGeneration;
        const stillCurrent = () =>
            opening === this._openGeneration && (dataManager.getCurrentCharacterId?.() || null) === who;

        // Load saved settings first
        await this.loadSettings();
        if (!stillCurrent()) return;

        this.loadDefaultPrices();
        this.catalyticTeaRatioBoost = this.calculateCatalyticTeaRatioBoost();

        // Set default drink concentration level (only if not previously saved)
        if (this.drinkConcentrationLevel === null) {
            let currentDrinkEnhancementLevel = 0;
            const gameData = dataManager.getInitClientData();
            const equipment = dataManager.getEquipment();
            if (equipment && gameData?.itemDetailMap) {
                for (const [_slotHrid, equippedItem] of equipment) {
                    const itemDetails = gameData.itemDetailMap[equippedItem.itemHrid];
                    if (itemDetails?.equipmentDetail?.noncombatStats?.drinkConcentration) {
                        currentDrinkEnhancementLevel = equippedItem.enhancementLevel || 0;
                        break;
                    }
                }
            }
            this.drinkConcentrationLevel = currentDrinkEnhancementLevel;
        }

        this.calculateAllRows();

        this.modal = document.createElement('div');
        this.modal.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.7);
            z-index: 10000;
            display: flex;
            align-items: center;
            justify-content: center;
        `;

        const dialog = document.createElement('div');
        dialog.style.cssText = `
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            color: ${GAME_COLORS.text};
            border-radius: ${GAME_FRAME.borderRadius};
            width: 95%;
            /* The table carries eighteen columns; 1200px clipped the last two
               (Time/Philo and Profit/Hr) on a wide screen while leaving the
               viewport unused, and a 1900px cap left empty space on wider
               screens. Use 95% of the window at every width. */
            max-width: 95vw;
            max-height: 90vh;
            display: flex;
            flex-direction: column;
            box-shadow: ${GAME_FRAME.boxShadow};
        `;

        // Header
        const header = document.createElement('div');
        header.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 16px 20px;
            border-bottom: 1px solid ${GAME_COLORS.border};
        `;
        header.innerHTML = `
            <span style="font-size: 18px; font-weight: bold;">Philosopher's Stone Calculator</span>
        `;

        const closeBtn = document.createElement('button');
        closeBtn.textContent = '\u00D7';
        closeBtn.style.cssText = `
            background: none;
            border: none;
            color: #fff;
            font-size: 24px;
            cursor: pointer;
            padding: 0 4px;
        `;
        closeBtn.addEventListener('click', () => {
            this.closeModal();
        });
        header.appendChild(closeBtn);

        // Controls
        const controls = this.createControls();

        // Table container
        const tableContainer = document.createElement('div');
        tableContainer.className = 'philo-calc-table-container';
        tableContainer.style.cssText = `
            overflow: auto;
            flex: 1;
            padding: 0 0 20px;
        `;

        dialog.appendChild(header);
        dialog.appendChild(controls);
        dialog.appendChild(tableContainer);
        this.modal.appendChild(dialog);

        // Close on backdrop click
        this.modal.addEventListener('click', (e) => {
            if (e.target === this.modal) {
                this.closeModal();
            }
        });

        // Close on Escape key (handler removed in closeModal to avoid accumulating listeners)
        this._escHandler = (e) => {
            if (e.key === 'Escape' && this.modal) {
                e.preventDefault(); // spent: a panel behind this stays open
                this.closeModal();
            }
        };
        document.addEventListener('keydown', this._escHandler);

        markToolashaSurface(this.modal, 'modal');
        document.body.appendChild(this.modal);
        this.renderTable();
    }

    /**
     * Create the input controls section (philo price, catalyst price, checkbox)
     * @returns {HTMLElement} Controls container
     */
    createControls() {
        const container = document.createElement('div');
        container.style.cssText = `
            padding: 12px 20px;
            display: flex;
            gap: 20px;
            align-items: center;
            flex-wrap: wrap;
            border-bottom: 1px solid #444;
        `;

        // Philo price input
        const philoLabel = document.createElement('label');
        philoLabel.style.cssText = 'display: flex; align-items: center; gap: 6px; font-size: 13px;';
        philoLabel.textContent = 'Philo Price: ';
        const philoInput = document.createElement('input');
        philoInput.type = 'text';
        philoInput.className = 'philo-calc-price-input';
        philoInput.value = this.philoPrice.toLocaleString();
        philoInput.style.cssText = `
            width: 130px;
            padding: 4px 8px;
            background: #1a1a1a;
            color: #fff;
            border: 1px solid #555;
            border-radius: 4px;
            font-size: 13px;
        `;
        philoInput.title = 'Sale price per Philosopher’s Stone. Overrides the market quote for every column.';
        philoInput.addEventListener('change', () => {
            const parsed = readPriceBox(philoInput.value);
            if (parsed !== null) {
                philoInput.value = parsed.toLocaleString();
                this.philoPrice = parsed;
                this._manualPhiloPrice = true;
                this.recalculate();
            }
        });
        philoLabel.appendChild(philoInput);

        // Catalyst price inputs: the Prime Catalyst's, then the Catalyst of Transmutation's
        const makeCatalystPriceLabel = (text, title, read, write) => {
            const label = document.createElement('label');
            label.style.cssText = 'display: flex; align-items: center; gap: 6px; font-size: 13px;';
            label.textContent = text;
            label.title = title;
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'philo-calc-price-input';
            input.value = read().toLocaleString();
            input.style.cssText = `
                width: 110px;
                padding: 4px 8px;
                background: #1a1a1a;
                color: #fff;
                border: 1px solid #555;
                border-radius: 4px;
                font-size: 13px;
            `;
            input.addEventListener('change', () => {
                const parsed = readPriceBox(input.value);
                if (parsed !== null) {
                    input.value = parsed.toLocaleString();
                    write(parsed);
                    this.recalculate();
                }
            });
            label.appendChild(input);
            return label;
        };
        const catLabel = makeCatalystPriceLabel(
            'Prime: ',
            'Prime Catalyst price per catalyst. Overrides the market quote.',
            () => this.catalystPrice,
            (value) => {
                this.catalystPrice = value;
                this._manualCatalystPrice = true;
            }
        );
        const transmuteCatLabel = makeCatalystPriceLabel(
            'Transmutation: ',
            'Catalyst of Transmutation price per catalyst. Overrides the market quote.',
            () => this.transmuteCatalystPrice,
            (value) => {
                this.transmuteCatalystPrice = value;
                this._manualTransmuteCatalystPrice = true;
            }
        );

        // Setup selects: Auto lets every row pick its own best catalyst / tea; the rest force one on the table
        const makeSetupSelect = (text, title, options, current, onChange) => {
            const label = document.createElement('label');
            label.style.cssText = 'display: flex; align-items: center; gap: 6px; font-size: 13px;';
            label.textContent = text;
            label.title = title;
            const select = document.createElement('select');
            select.classList.add('toolasha-select');
            select.style.cssText = `
                padding: 4px 8px;
                background: #1a1a1a;
                color: #fff;
                border: 1px solid #555;
                border-radius: 4px;
                font-size: 13px;
            `;
            for (const [value, optionText] of options) {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = optionText;
                option.selected = value === current;
                select.appendChild(option);
            }
            select.addEventListener('change', () => {
                onChange(select.value);
                this.recalculate();
                this.saveSettings();
            });
            label.appendChild(select);
            return label;
        };
        const catalystSelect = makeSetupSelect(
            'Catalyst: ',
            'Auto picks, for each item, the catalyst that earns the most per hour (a catalyst with no price is never ' +
                'picked). The others force one catalyst on every row.',
            [
                ['auto', 'Auto (best per item)'],
                ['none', 'None'],
                ['transmute', 'Transmutation'],
                ['prime', 'Prime'],
            ],
            this.catalystMode,
            (value) => {
                this.catalystMode = CATALYST_MODES.includes(value) ? value : 'auto';
            }
        );

        container.appendChild(philoLabel);
        container.appendChild(catLabel);
        container.appendChild(transmuteCatLabel);
        container.appendChild(catalystSelect);
        container.appendChild(this.createPricingModeControl());

        // Display base ratioBoost if available
        const boostText =
            this.catalyticTeaRatioBoost > 0
                ? ` (${formatPercentage(this.catalyticTeaRatioBoost, 1)})`
                : ' (unavailable)';
        container.appendChild(
            makeSetupSelect(
                'Catalytic Tea: ',
                'Auto drinks the tea only on the items where it earns more per hour than it costs. On / Off force ' +
                    'it for every row.' +
                    (this.catalyticTeaRatioBoost > 0 ? '' : ' The tea’s bonus is unavailable in the game data.'),
                [
                    ['auto', `Auto${boostText}`],
                    ['off', 'Off'],
                    ['on', `On${boostText}`],
                ],
                this.teaMode,
                (value) => {
                    this.teaMode = TEA_MODES.includes(value) ? value : 'auto';
                }
            )
        );

        // Drink Concentration Dropdown
        const drinkLabel = document.createElement('label');
        drinkLabel.style.cssText = 'display: flex; align-items: center; gap: 6px; font-size: 13px;';
        drinkLabel.textContent = 'Drink Concentration: ';
        const drinkSelect = document.createElement('select');
        drinkSelect.classList.add('toolasha-select');
        drinkSelect.style.cssText = `
            padding: 4px 8px;
            background: #1a1a1a;
            color: #fff;
            border: 1px solid #555;
            border-radius: 4px;
            font-size: 13px;
        `;

        // Populate dropdown with enhancement levels +0 through +20
        for (let level = 0; level <= 20; level++) {
            const concentration = this.getDrinkConcentrationForLevel(level);
            const option = document.createElement('option');
            option.value = level;
            option.textContent = `+${level} (${formatPercentage(concentration, 2)})`;
            if (level === this.drinkConcentrationLevel) {
                option.selected = true;
            }
            drinkSelect.appendChild(option);
        }

        drinkSelect.addEventListener('change', () => {
            this.drinkConcentrationLevel = parseInt(drinkSelect.value, 10);
            this.recalculate();
            this.saveSettings();
        });
        drinkLabel.appendChild(drinkSelect);
        container.appendChild(drinkLabel);

        // "I own the inputs" checkbox
        const ownInputsLabel = document.createElement('label');
        ownInputsLabel.style.cssText =
            'display: flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer;';
        let ownedStonesCheckbox = null;
        const ownInputsCheckbox = document.createElement('input');
        ownInputsCheckbox.type = 'checkbox';
        ownInputsCheckbox.checked = this.ownInputs;
        ownInputsCheckbox.style.cursor = 'pointer';
        ownInputsCheckbox.addEventListener('change', () => {
            this.ownInputs = ownInputsCheckbox.checked;
            if (ownedStonesCheckbox) {
                ownedStonesCheckbox.checked = this.capesFromOwnedStones || this.ownInputs;
                ownedStonesCheckbox.disabled = this.ownInputs;
                ownedStonesCheckbox.style.cursor = this.ownInputs ? 'default' : 'pointer';
            }
            this.recalculate();
            this.saveSettings();
        });
        ownInputsLabel.title =
            'The transmuted items are loot you already hold, not something you would buy. Cost is what you give ' +
            'up by not selling it instead: the sell-after-tax price. A refined cape counts as its base ' +
            'item plus its refinement stones, all valued the same way.';
        ownInputsLabel.appendChild(ownInputsCheckbox);
        ownInputsLabel.appendChild(document.createTextNode('I own the inputs'));
        container.appendChild(ownInputsLabel);

        // "Capes from owned stones" checkbox: moot while "I own the inputs" is on, which already does this
        const ownedStonesLabel = document.createElement('label');
        ownedStonesLabel.style.cssText =
            'display: flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer;';
        ownedStonesCheckbox = document.createElement('input');
        ownedStonesCheckbox.type = 'checkbox';
        ownedStonesCheckbox.checked = this.capesFromOwnedStones || this.ownInputs;
        ownedStonesCheckbox.disabled = this.ownInputs;
        ownedStonesCheckbox.style.cursor = this.ownInputs ? 'default' : 'pointer';
        ownedStonesCheckbox.addEventListener('change', () => {
            this.capesFromOwnedStones = ownedStonesCheckbox.checked;
            this.recalculate();
            this.saveSettings();
        });
        ownedStonesLabel.title =
            'A refined cape is priced as its base cape (the Untradable capes setting) plus its refinement stones ' +
            'valued as ones you own: the sell-after-tax price you give up by using them. Every other input keeps ' +
            'its normal buy cost. Always on while "I own the inputs" is checked.';
        ownedStonesLabel.appendChild(ownedStonesCheckbox);
        ownedStonesLabel.appendChild(document.createTextNode('Capes from owned stones'));
        container.appendChild(ownedStonesLabel);

        // "Keep the Philo" checkbox
        const keepPhiloLabel = document.createElement('label');
        keepPhiloLabel.style.cssText =
            'display: flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer;';
        const keepPhiloCheckbox = document.createElement('input');
        keepPhiloCheckbox.type = 'checkbox';
        keepPhiloCheckbox.checked = this.keepPhilo;
        keepPhiloCheckbox.style.cursor = 'pointer';
        keepPhiloCheckbox.addEventListener('change', () => {
            this.keepPhilo = keepPhiloCheckbox.checked;
            this.recalculate();
            this.saveSettings();
        });
        keepPhiloLabel.title =
            "You will use the Philosopher's Stone yourself rather than sell it. Valued at the full price — what " +
            'you would otherwise pay — with no market tax deducted.';
        keepPhiloLabel.appendChild(keepPhiloCheckbox);
        keepPhiloLabel.appendChild(document.createTextNode('Keep the Philo'));
        container.appendChild(keepPhiloLabel);

        // Hide negative profit checkbox
        const hideNegCheckLabel = document.createElement('label');
        hideNegCheckLabel.style.cssText =
            'display: flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer;';
        const hideNegCheckbox = document.createElement('input');
        hideNegCheckbox.type = 'checkbox';
        hideNegCheckbox.checked = this.hideNegativeProfitItems;
        hideNegCheckbox.style.cursor = 'pointer';
        hideNegCheckbox.addEventListener('change', () => {
            this.hideNegativeProfitItems = hideNegCheckbox.checked;
            this.renderTable();
            this.saveSettings();
        });
        hideNegCheckLabel.appendChild(hideNegCheckbox);
        hideNegCheckLabel.appendChild(document.createTextNode('Hide Negative Profit'));
        container.appendChild(hideNegCheckLabel);

        // Filter label
        const filterLabel = document.createElement('label');
        filterLabel.style.cssText = 'display: flex; align-items: center; gap: 6px; font-size: 13px;';
        filterLabel.textContent = 'Filter: ';
        const filterInput = document.createElement('input');
        filterInput.type = 'text';
        filterInput.placeholder = 'Item name...';
        filterInput.value = this.filterText;
        filterInput.style.cssText = `
            width: 140px;
            padding: 4px 8px;
            background: #1a1a1a;
            color: #fff;
            border: 1px solid #555;
            border-radius: 4px;
            font-size: 13px;
        `;
        filterInput.addEventListener('input', () => {
            this.filterText = filterInput.value;
            this.renderTable();
            this.saveSettings();
        });
        filterLabel.appendChild(filterInput);
        container.appendChild(filterLabel);

        // Refresh prices button
        const refreshBtn = document.createElement('button');
        refreshBtn.textContent = 'Refresh Prices';
        styleGameButton(refreshBtn, 'primary', true);
        refreshBtn.addEventListener('click', async () => {
            refreshBtn.disabled = true;
            refreshBtn.textContent = 'Refreshing...';
            refreshBtn.style.opacity = '0.6';
            try {
                await marketAPI.fetch(true);
                this.loadDefaultPrices();
                // Update the price inputs to reflect new data
                this.syncPriceInputs();
                this.recalculate();
            } catch (error) {
                console.error('[PhiloCalculator] Failed to refresh prices:', error);
            }
            refreshBtn.disabled = false;
            refreshBtn.textContent = 'Refresh Prices';
            refreshBtn.style.opacity = '1';
        });
        container.appendChild(refreshBtn);

        // Copy-as-text button
        const copyBtn = document.createElement('button');
        copyBtn.textContent = 'Copy Table';
        copyBtn.title = 'Copy the visible rows as tab-separated text.';
        styleGameButton(copyBtn, 'primary', true);
        copyBtn.addEventListener('click', async () => {
            const original = copyBtn.textContent;
            await this.copyTableAsText();
            copyBtn.textContent = 'Copied!';
            setTimeout(() => {
                copyBtn.textContent = original;
            }, 1200);
        });
        container.appendChild(copyBtn);

        return container;
    }

    /**
     * Pricing mode dropdown. Defaults to conservative rather than following the
     * global profit setting, and says so in its tooltip.
     * @returns {HTMLElement} Label wrapping the select
     */
    createPricingModeControl() {
        const label = document.createElement('label');
        label.style.cssText = 'display: flex; align-items: center; gap: 6px; font-size: 13px;';
        label.textContent = 'Pricing: ';

        const globalMode = config.getSettingValue('profitCalc_pricingMode', 'hybrid');
        // The global label carries "(+1 tick)" when the tick applies, since only
        // Global follows it; the explicit modes below price at their exact sides
        const globalLabel =
            config.getPricingModeDisplayLabel?.(globalMode) || PRICING_MODES[globalMode]?.label || globalMode;
        label.title =
            `Defaults to ${PRICING_MODES[DEFAULT_PRICING_MODE].label} regardless of the global profit ` +
            `pricing mode (currently ${globalLabel}): a philo hunt only pays if it still pays when the ` +
            'stones are sold into standing bids, so this table refuses to assume a patient sale. ' +
            'Choose Global to follow the shared setting instead.';

        const select = document.createElement('select');
        select.classList.add('toolasha-select');
        select.style.cssText = `
            padding: 4px 8px;
            background: #1a1a1a;
            color: #fff;
            border: 1px solid #555;
            border-radius: 4px;
            font-size: 13px;
        `;

        const options = [
            [GLOBAL_PRICING_MODE, `Global (${globalLabel})`],
            ...Object.entries(PRICING_MODES).map(([value, mode]) => [value, mode.label]),
        ];
        for (const [value, text] of options) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            if (value === this.pricingMode) {
                option.selected = true;
            }
            select.appendChild(option);
        }

        select.addEventListener('change', () => {
            this.pricingMode = select.value;
            // Un-pinned prices track whichever side of the book the new mode reads
            this.loadDefaultPrices();
            this.syncPriceInputs();
            this.recalculate();
            this.saveSettings();
        });

        label.appendChild(select);
        return label;
    }

    /**
     * Push the current philo/catalyst prices back into their inputs
     */
    syncPriceInputs() {
        const inputs = this.modal?.querySelectorAll('.philo-calc-price-input');
        if (!inputs) return;
        if (inputs[0]) inputs[0].value = this.philoPrice.toLocaleString();
        if (inputs[1]) inputs[1].value = this.catalystPrice.toLocaleString();
        if (inputs[2]) inputs[2].value = this.transmuteCatalystPrice.toLocaleString();
    }

    /**
     * Recalculate all rows and re-render
     */
    recalculate() {
        this.calculateAllRows();
        this.renderTable();
    }

    /**
     * Tooltip of a Setup cell: what every candidate setup earns per hour, so the player sees how close the
     * others were.
     * @param {Object} row - Row data
     * @returns {string} Multi-line text
     */
    setupTitle(row) {
        const fixed = [this.catalystMode !== 'auto' ? 'catalyst' : null, this.teaMode !== 'auto' ? 'tea' : null].filter(
            Boolean
        );
        const lines = [
            fixed.length === 2
                ? 'Setup fixed in the controls. Profit/hr of each candidate:'
                : fixed.length === 1
                  ? `Best of, by Profit/hr (${fixed[0]} fixed in the controls):`
                  : 'Best of, by Profit/hr:',
        ];
        for (const candidate of row.setupCandidates || []) {
            const figure =
                candidate.profitPerHour == null
                    ? candidate.unpriced.length > 0
                        ? `no price for ${candidate.unpriced.join(' + ')}`
                        : BLANK
                    : formatLargeNumber(Math.round(candidate.profitPerHour));
            lines.push(`${candidate.chosen ? '▶ ' : '   '}${candidate.label}: ${figure}`);
        }
        if (row.setupUnpriced?.length > 0) {
            const typeable = row.setupUnpriced.filter((label) => label !== 'Drinks');
            if (typeable.length > 0) {
                lines.push(`${typeable.join(' + ')} has no price: type one in above to cost this setup.`);
            }
            if (row.setupUnpriced.includes('Drinks')) {
                lines.push('A drink in your alchemy slots has no market price, so this row is left unpriced.');
            }
        }
        return lines.join('\n');
    }

    /**
     * Draw the cost cell: the resolved cost basis, a marker explaining where it
     * came from, and click-to-edit for a manual override.
     * @param {HTMLElement} td - Cell to fill
     * @param {Object} row - Row data
     */
    renderCostCell(td, row) {
        const markers = {
            craft: {
                glyph: ' ⚒',
                title: (r) => {
                    const parts = ['Refinement craft estimate, not a listing:'];
                    for (const line of philoCalculator._craftBreakdowns?.[r.itemHrid] || []) parts.push(line);
                    const note = philoCalculator._craftBaseNotes?.[r.itemHrid];
                    if (note === 'capeSetting') {
                        const value = philoCalculator._craftBaseValues?.[r.itemHrid] ?? 0;
                        parts.push(
                            `Base item: untradable — valued at ${formatLargeNumber(Math.round(value))} ` +
                                '(Untradable capes setting), included above.'
                        );
                    } else if (note === 'capeZero') {
                        parts.push(
                            'Base item: untradable — the Untradable capes setting counts it as nothing, ' +
                                'so this is the refinement stones alone.'
                        );
                    } else if (note === 'untradable') {
                        parts.push('Base item: untradable — you bring your own, no market cost.');
                    } else if (note === 'unpriced') {
                        parts.push('Base item: tradable but unlisted — the real cost is HIGHER than shown.');
                    } else {
                        parts.push('Base item priced at ask, included above.');
                    }
                    parts.push('Click to override this cost basis.');
                    return parts.join('\n');
                },
            },
            enhanced: {
                glyph: ` ⚠+${row.costFallbackLevel}`,
                title:
                    `No +0 listing — cost basis borrowed from the +${row.costFallbackLevel} ask, which is dearer ` +
                    'than a +0 item and is not a price this transmute can actually be run at. Self-returns are ' +
                    'credited at the base item price, so this row is a lower bound at best. Click to override.',
            },
            capeSetting: {
                glyph: ' *',
                title:
                    'Untradable, so valued from the Untradable capes setting rather than a listing. ' +
                    'Click to override this cost basis.',
            },
            override: { glyph: ' ✎', title: 'Manual cost override. Click to change, clear the field to remove.' },
            owned: {
                glyph: ' 📦',
                title: (r) => {
                    const lines = philoCalculator._ownedRefinedBreakdowns?.[r.itemHrid];
                    const head = 'Owned loot: valued at the sell-after-tax price given up, not the buy price.';
                    if (!lines) return `${head} Click to override this cost basis.`;
                    return [
                        head,
                        'A refined cape: its base item plus the refinement stones, all valued as owned:',
                        ...lines,
                        'Click to override this cost basis.',
                    ].join('\n');
                },
            },
        };

        if (row.needsPrice) {
            td.textContent = 'Set price';
            td.title =
                'Untradable, and the Untradable capes setting gives it no value, so there is no cost to show. ' +
                'Click to enter your own cost.';
            td.style.cursor = 'pointer';
            td.style.color = config.COLOR_WARNING;
            td.addEventListener('click', () => this.editCostOverride(td, row));
            return;
        }

        const marker = markers[row.costSource];
        td.textContent = formatLargeNumber(Math.round(row.cost)) + (marker?.glyph || '');
        const markerTitle = typeof marker?.title === 'function' ? marker.title(row) : marker?.title;
        td.title = markerTitle || 'Click to override this item’s cost basis.';
        td.style.cursor = 'pointer';
        if (row.costSource === 'enhanced') {
            td.style.color = config.COLOR_WARNING;
        }

        td.addEventListener('click', () => this.editCostOverride(td, row));
    }

    /**
     * Swap a cost cell for an input so the user can pin the item's cost basis,
     * the same way the philo price input pins the sell side.
     * @param {HTMLElement} td - Cost cell
     * @param {Object} row - Row data
     */
    editCostOverride(td, row) {
        if (td.querySelector('input')) return;

        const input = document.createElement('input');
        input.type = 'text';
        input.value = String(this.itemCostOverrides[row.itemHrid] ?? (row.needsPrice ? '' : Math.round(row.cost)));
        input.style.cssText = `
            width: 90px;
            padding: 2px 4px;
            background: #1a1a1a;
            color: #fff;
            border: 1px solid ${GAME_COLORS.text};
            border-radius: 3px;
            font-size: 12px;
            text-align: right;
        `;

        const seeded = input.value;
        const shown = td.textContent;
        let cancelled = false;
        const commit = () => {
            // Removing a focused input fires blur in some browsers, so Escape has to say it meant to cancel
            if (cancelled) return;
            // An untouched box is not an override: saving its seed would freeze the computed cost
            if (input.value === seeded) {
                td.textContent = shown;
                return;
            }
            // Read like the price boxes above ("500k", "1.5m", grouped digits); empty, unreadable or 0 clears it
            const parsed = readPriceBox(input.value);
            if (parsed === null || !(parsed > 0)) {
                delete this.itemCostOverrides[row.itemHrid];
            } else {
                this.itemCostOverrides[row.itemHrid] = parsed;
            }
            this.recalculate();
            this.saveSettings();
        };

        input.addEventListener('keydown', (e) => {
            e.stopPropagation(); // Escape belongs to the input, not the modal
            if (e.key === 'Enter') input.blur();
            if (e.key === 'Escape') {
                cancelled = true;
                this.renderTable();
            }
        });
        input.addEventListener('blur', commit);

        td.textContent = '';
        td.appendChild(input);
        input.focus();
        input.select();
    }

    /**
     * A column header's tooltip: its own static title, plus a note when the
     * currently-active own-use toggles change what that column means.
     * @param {{key: string, title?: string}} col - Column definition
     * @returns {string} Tooltip text, or '' when there is nothing to show
     */
    getColumnHeaderTitle(col) {
        const notes = [];
        if (this.ownInputs && OWN_INPUTS_COLUMNS.has(col.key)) notes.push(OWN_INPUTS_NOTE);
        if (this.keepPhilo && KEEP_PHILO_COLUMNS.has(col.key)) notes.push(KEEP_PHILO_NOTE);
        return [col.title, ...notes].filter(Boolean).join('\n');
    }

    /**
     * Draw the paired instant | patient profit cell
     * @param {HTMLElement} td - Cell to fill
     * @param {Object} row - Row data
     */
    renderPairedProfitCell(td, row) {
        const part = (value, unpriced) => {
            const span = document.createElement('span');
            span.textContent = formatLargeNumber(Math.round(value)) + (unpriced?.length ? ' †' : '');
            span.style.color = value >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS;
            return span;
        };

        const separator = document.createElement('span');
        separator.textContent = ' | ';
        separator.style.color = '#888';

        td.appendChild(part(row.profitPerPhiloInstant, row.unpricedOutputsInstant));
        td.appendChild(separator);
        td.appendChild(part(row.profitPerPhiloPatient, row.unpricedOutputsPatient));
        const unpriced = [...new Set([...(row.unpricedOutputsInstant ?? []), ...(row.unpricedOutputsPatient ?? [])])];
        td.title =
            'Instant: stones sold into standing bids. Patient: stones listed at ask and waited out.' +
            (unpriced.length
                ? `
† A floor on that side: ${unpriced.map((hrid) => this.getItemName(hrid)).join(', ')} ` +
                  'has no price there, so it is left out of the revenue.'
                : '');
    }

    /**
     * The rows currently on screen — name filter and hide-negative-profit
     * both applied, in the current sort order. Shared by the table draw and
     * the Copy-as-text button, so a copy always matches what is visible.
     * @returns {Array<Object>} Row data
     */
    getVisibleRows() {
        const filterLower = this.filterText.toLowerCase();
        let rows = filterLower ? this.rows.filter((row) => row.name.toLowerCase().includes(filterLower)) : this.rows;

        if (this.hideNegativeProfitItems) {
            // Unpriced rows stay visible so they can be priced
            rows = rows.filter((row) => row.needsPrice || row.profitPerPhilo >= 0);
        }

        return rows;
    }

    /**
     * Copy the visible table to the clipboard as tab-separated text.
     */
    async copyTableAsText() {
        const text = rowsToTsv(TABLE_COLUMNS, this.getVisibleRows());
        try {
            await navigator.clipboard.writeText(text);
        } catch (error) {
            console.error('[PhiloCalculator] Failed to copy table to clipboard:', error);
        }
    }

    /**
     * Render the results table
     */
    renderTable() {
        const container = this.modal?.querySelector('.philo-calc-table-container');
        if (!container) return;

        const columns = TABLE_COLUMNS;

        const table = document.createElement('table');
        table.style.cssText = `
            width: 100%;
            border-collapse: collapse;
            font-size: 12px;
        `;

        // Header
        const thead = document.createElement('thead');
        const headerRow = document.createElement('tr');

        for (const col of columns) {
            const th = document.createElement('th');
            th.style.cssText = `
                padding: 8px 6px;
                text-align: ${col.align || 'right'};
                border-bottom: 2px solid #555;
                cursor: pointer;
                user-select: none;
                white-space: nowrap;
                position: sticky;
                top: 0;
                background: #2a2a2a;
                z-index: 1;
            `;

            const arrow = this.sortColumn === col.key ? (this.sortDirection === 'asc' ? ' \u25B2' : ' \u25BC') : '';
            th.textContent = col.label + arrow;
            const headerTitle = this.getColumnHeaderTitle(col);
            if (headerTitle) {
                th.title = headerTitle;
            }

            th.addEventListener('click', () => this.toggleSort(col.key));
            headerRow.appendChild(th);
        }

        thead.appendChild(headerRow);
        table.appendChild(thead);

        // Body
        const tbody = document.createElement('tbody');

        // Apply item name filter
        const filteredRows = this.getVisibleRows();

        for (let i = 0; i < filteredRows.length; i++) {
            const row = filteredRows[i];
            const tr = document.createElement('tr');
            const bgColor = i % 2 === 0 ? '#2a2a2a' : '#252525';
            tr.style.cssText = `background: ${bgColor};`;

            for (const col of columns) {
                const td = document.createElement('td');
                td.style.cssText = `
                    padding: 6px;
                    text-align: ${col.align || 'right'};
                    white-space: nowrap;
                `;

                const value = row[col.key];

                // Cost-derived figures are blank until an unpriced item gets a price
                if (col.key !== 'name' && col.key !== 'cost' && formatRowValue(col.key, row) === BLANK) {
                    td.textContent = BLANK;
                    tr.appendChild(td);
                    continue;
                }

                // Format based on column type
                switch (col.key) {
                    case 'name':
                        td.textContent = row.unpricedOutputs?.length ? `${value} †` : value;
                        if (cannotBuy()) {
                            if (row.unpricedOutputs?.length) td.title = 'A floor: an output has no price.';
                            break;
                        }
                        // The rest of the modal is about this item; the name is
                        // the way to it. Same pattern as the ledger's rows.
                        td.style.cursor = 'pointer';
                        td.title = row.unpricedOutputs?.length
                            ? 'Open this item in the marketplace.\nA floor: ' +
                              row.unpricedOutputs.map((hrid) => this.getItemName(hrid)).join(', ') +
                              ' has no price, so it is left out of the revenue.'
                            : 'Open this item in the marketplace.';
                        td.addEventListener('mouseenter', () => (td.style.textDecoration = 'underline'));
                        td.addEventListener('mouseleave', () => (td.style.textDecoration = ''));
                        td.addEventListener('click', () => {
                            navigateToMarketplace(row.itemHrid, 0);
                            this.closeModal();
                        });
                        break;
                    case 'setup':
                        td.textContent = value;
                        td.title = this.setupTitle(row);
                        break;
                    case 'cost':
                        this.renderCostCell(td, row);
                        break;
                    case 'profitPerPhiloInstant':
                        this.renderPairedProfitCell(td, row);
                        break;
                    case 'philoChance':
                    case 'returnChance':
                    case 'transmuteChance':
                    case 'effectiveTransmuteChance':
                        td.textContent = formatPercentage(value, 2);
                        break;
                    case 'profitMargin':
                        td.textContent = formatPercentage(value, 1);
                        td.style.color = value >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS;
                        break;
                    case 'timePerPhiloSeconds':
                        td.textContent = timeReadable(value);
                        break;
                    case 'profitPerHour':
                        td.textContent = formatLargeNumber(Math.round(value));
                        td.style.color = value >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS;
                        break;
                    case 'revenuePerHour':
                    case 'costPerHour':
                        td.textContent = formatLargeNumber(Math.round(value));
                        break;
                    case 'actionsPerPhilo':
                    case 'itemsPerPhilo':
                        td.textContent = formatLargeNumber(Math.round(value));
                        break;
                    case 'itemsPerAction':
                        td.textContent = value.toFixed(2);
                        break;
                    default:
                        td.textContent = formatLargeNumber(Math.round(value));
                        break;
                }

                tr.appendChild(td);
            }

            tbody.appendChild(tr);
        }

        table.appendChild(tbody);

        // The table runs edge to edge so its rows and header band fill the panel; the outer columns keep
        // the 20px inset the controls above use, so the text still lines up with them
        for (const tableRow of table.rows) {
            const cells = tableRow.cells;
            if (!cells.length) continue;
            cells[0].style.paddingLeft = '20px';
            cells[cells.length - 1].style.paddingRight = '20px';
        }

        container.innerHTML = '';
        container.appendChild(table);
    }
}

const philoCalculator = new PhiloCalculator();

// Exported for tests, which need an instance whose settings no other test has touched
export { PhiloCalculator, PRICING_MODES };
export default philoCalculator;
