/**
 * Configuration Module
 * Manages all script constants and user settings
 */

import settingsStorage from './settings-storage.js';
import settingsHistory, { valuesOf } from './settings-history.js';
import { settingsGroups } from './settings-schema.js';
import dataManager from './data-manager.js';
import storage from './storage.js';
import { gameOrigin } from '../utils/game-server.js';

/**
 * Every setting key in the schema mapped to its declared default.
 *
 * Built once at module load rather than rediscovered by scanning the groups on
 * each lookup — the schema is static, so the flattened map cannot go stale.
 */
const SCHEMA_DEFAULTS = (() => {
    const defaults = Object.create(null);
    for (const group of Object.values(settingsGroups)) {
        for (const [key, setting] of Object.entries(group.settings || {})) {
            defaults[key] = setting.default;
        }
    }
    return defaults;
})();

/**
 * How long an emptied settings map may stay empty before config reloads it
 * itself. Comfortably longer than the character-switch chain takes to reach its
 * own `loadSettings()` (a teardown of every feature plus a 50 ms settle), so
 * the watchdog normally fires only for a clear whose reload never came. A reload
 * still reading its storage by then (slow storage) is given another round.
 */
const RELOAD_WATCHDOG_MS = 15000;

/**
 * The one setting that has a reader which cannot wait for the settings store.
 *
 * Data-manager's startup recovery decides whether to reload the page about five
 * seconds into a load where the character payload never arrived. There is no
 * character then, so `loadSettings()` has populated nothing but schema defaults
 * and `getSetting()` would answer `true` for a player who had turned this off.
 * The value is therefore handed to data-manager whenever it is loaded or
 * changed, and data-manager mirrors it into unscoped browser storage that it
 * can read synchronously later. Config does not touch that storage itself: the
 * module that reads the mirror is the one that should define it, and reaching
 * for a named export of `data-manager.js` from here would break every test that
 * mocks it with a bare default.
 */
/** Mirrored to device storage for marketplace.js, whose startup fetch runs before settings load */
const LIVE_PRICES_SETTING_KEY = 'pricing_useLivePrices';
const LIVE_PRICES_MIRROR_KEY = 'Toolasha_marketAPI_livePrices';

const RELOAD_RECOVERY_SETTING_KEY = 'startupRecovery_autoReload';

/**
 * Config class manages all script configuration
 * - Constants (colors, URLs, formatters)
 * - User settings with persistence
 */
class Config {
    constructor() {
        // Number formatting separators (locale-aware)
        this.THOUSAND_SEPARATOR = new Intl.NumberFormat().format(1111).replaceAll('1', '').at(0) || '';
        this.DECIMAL_SEPARATOR = new Intl.NumberFormat().format(1.1).replaceAll('1', '').at(0);

        // Extended color palette (configurable)
        // Dark background colors (for UI elements on dark backgrounds)
        this.COLOR_PROFIT = '#10b981'; // Emerald green for positive values
        this.COLOR_LOSS = '#f87171'; // Red for negative values
        this.COLOR_WARNING = '#ffa500'; // Orange for warnings
        this.COLOR_INFO = '#60a5fa'; // Blue for informational
        this.COLOR_ESSENCE = '#c084fc'; // Purple for essences

        // Tooltip colors (for text on light/tooltip backgrounds)
        this.COLOR_TOOLTIP_PROFIT = '#047857'; // Green for tooltips
        this.COLOR_TOOLTIP_LOSS = '#dc2626'; // Darker red for tooltips
        this.COLOR_TOOLTIP_INFO = '#2563eb'; // Darker blue for tooltips
        this.COLOR_TOOLTIP_WARNING = '#ea580c'; // Darker orange for tooltips

        // General colors
        this.COLOR_TEXT_PRIMARY = '#ffffff'; // Primary text color
        this.COLOR_TEXT_SECONDARY = '#888888'; // Secondary text color
        this.COLOR_BORDER = '#444444'; // Border color
        this.COLOR_GOLD = '#ffa500'; // Gold/currency color
        this.COLOR_MIRROR = '#ffd700'; // Philosopher's Mirror highlight color
        this.COLOR_LISTING_PRICE_1M = '#ffd700'; // Listing total price 1M+
        this.COLOR_LISTING_PRICE_100K = '#22c55e'; // Listing total price 100K+
        this.COLOR_LISTING_PRICE_10K = '#ffffff'; // Listing total price 10K+
        this.COLOR_LISTING_PRICE_LOW = '#888888'; // Listing total price <10K
        this.COLOR_ACCENT = '#22c55e'; // Script accent color (green)
        this.COLOR_REMAINING_XP = '#FFFFFF'; // Remaining XP text color
        this.COLOR_XP_RATE = '#ffffff'; // XP/hr rate text color
        this.COLOR_HOURS_TO_LEVEL = '#ffffff'; // Hours to level text color
        this.COLOR_INV_COUNT = '#ffffff'; // Inventory count display color

        // Legacy color constants (mapped to COLOR_ACCENT)
        this.SCRIPT_COLOR_MAIN = this.COLOR_ACCENT;
        this.SCRIPT_COLOR_TOOLTIP = this.COLOR_ACCENT;
        this.SCRIPT_COLOR_ALERT = 'red';

        // Z-index tiers
        this.Z_HUD = 101; // In-game HUD overlays — above the game's cooldown numbers and loot chips (100), below its modals (200)
        this.Z_FLOATING_PANEL = 1100; // Persistent panels — above the game's own modals, which sit at 200
        this.Z_POPUP = 9000; // Contextual popups / short-lived overlays
        this.Z_MODAL = 9000; // Full-screen intentional modals
        this.Z_NOTIFICATION = 99999; // Transient notifications (above everything)

        // Market API URL
        this.MARKET_API_URL = `${gameOrigin()}/game_data/marketplace.json`;

        // Settings loaded from settings-schema via settings-storage.js
        this.settingsMap = {};
        /** Whose settings `settingsMap` holds — see loadSettings() */
        this.settingsOwner = null;
        /** The ids that map's stored copy held, null unless every part of it was read — see _noteNewDay() */
        this._historyStoredIds = null;

        // Map of setting keys to callback functions
        this.settingChangeCallbacks = {};

        // Callbacks fired whenever loadSettings() repopulates the map, regardless
        // of whether any individual value changed. A character switch clears the
        // cache and reloads it with previousMap empty, so the per-key change
        // callbacks above are all skipped — a persistent feature that never
        // re-initializes (the Action Filter) has no other signal that fresh
        // per-character settings have arrived. See onSettingsLoaded().
        this.settingsLoadedCallbacks = [];

        // Callbacks fired for a change to any key — see onAnySettingChange().
        this.anySettingChangeCallbacks = [];

        // Above zero while a change is being replayed or held rather than made:
        // a settings load's diff and held-write replay, or a write held while
        // the map is empty. The any-key channel stays quiet for those — see
        // onAnySettingChange().
        this._anySettingChangeHeld = 0;

        // Writes made while `settingsMap` is empty, applied once loadSettings()
        // refills it. A character switch clears the map and only reloads it
        // several awaits later; a settings-panel toggle in that window found no
        // entry to write to and was dropped without a save or a notify, leaving
        // the checkbox flipped over a value nothing had recorded. One entry per
        // key, last write winning. See _deferWriteDuringReload().
        this._pendingWrites = [];

        /**
         * The same queued writes keyed for reading, so `getSetting` answers a
         * write it has taken but not yet stored. Cleared with the queue.
         */
        this._pendingValues = Object.create(null);

        /**
         * Setting ids this client has changed and not yet written out.
         *
         * `settingsMap` is a snapshot taken at load; writing it whole reverts
         * every setting another client (a second tab, a second browser on the
         * same character) has changed since that load. So a save carries only
         * what this client actually touched, and every path that mutates
         * `settingsMap` and then saves has to record its keys here. See
         * `_markDirty()` and `saveSettings()`.
         */
        this._dirtyKeys = new Set();

        /** Pulled-settings adoptions run one at a time, each after the one before it (see adoptPulledSettings) */
        this._adoptQueue = Promise.resolve();
        /** While an adoption runs: the ids a setter changed meanwhile, which the reload must not overwrite */
        this._adoptEdits = null;
        /** The dirty-id sets of saves that are in flight, for an adoption that starts while one is out */
        this._inflightSaves = new Set();

        /** Timer that reloads a map left empty by a clear nobody followed — see _armReloadWatchdog() */
        this._reloadWatchdog = null;

        /**
         * Bumped by every `loadSettings()` entry and cache clear. A load whose generation has
         * moved by the time its read settles is stale and must not adopt its
         * result — see loadSettings().
         */
        this._loadGeneration = 0;
        /** Generation of the load whose storage reads are still out, or null */
        this._readingGeneration = null;

        /**
         * The device-wide settings as last read, kept while the map cannot answer for them.
         *
         * They belong to no character, so a character switch has no reason to forget them, but
         * `clearSettingsCache()` empties the map whole. For that window every reader got the schema default:
         * sync read no token, the "settings" scope and no passphrase. Null whenever the map itself answers.
         */
        this._heldSharedSettings = null;

        /** Whether the device-wide settings answered now are the stored ones. See areSharedSettingsKnown(). */
        this._sharedSettingsKnown = false;

        // Feature toggles with metadata for future UI
        this.features = {
            // Market Features
            tooltipPrices: {
                enabled: true,
                name: 'Market Prices in Tooltips',
                category: 'Market',
                description: 'Shows bid/ask prices in item tooltips',
                settingKey: 'itemTooltip_prices',
            },
            tooltipArtisanPrices: {
                enabled: true,
                name: 'Artisan-Adjusted Tooltip Prices',
                category: 'Market',
                description: 'Adjusts tooltip price totals for Artisan Tea material reduction',
                settingKey: 'itemTooltip_artisanPrices',
            },
            tooltipProfit: {
                enabled: true,
                name: 'Profit Calculator in Tooltips',
                category: 'Market',
                description: 'Shows production cost and profit in tooltips',
                settingKey: 'itemTooltip_profit',
            },
            tooltipConsumables: {
                enabled: true,
                name: 'Consumable Effects in Tooltips',
                category: 'Market',
                description: 'Shows buff effects and durations for food/drinks',
                settingKey: 'showConsumTips',
            },
            dungeonTokenTooltips: {
                enabled: true,
                name: 'Currency Token Tooltips',
                category: 'Inventory',
                description: 'Shows shop values for tokens, scrolls, and cowbells',
                settingKey: 'dungeonTokenTooltips',
            },
            itemTooltip_wheelScroll: {
                enabled: true,
                name: 'Scroll Tall Tooltips With the Wheel',
                category: 'Inventory',
                description:
                    'The mouse wheel over an item scrolls its tooltip when the tooltip is taller than the window',
                settingKey: 'itemTooltip_wheelScroll',
            },
            inventoryTooltipBeside: {
                enabled: true,
                name: 'Keep Item Tooltips Off the Item',
                category: 'Inventory',
                description: 'Moves an item tooltip that would cover the hovered item to its left or right side',
                settingKey: 'inventoryTooltipBeside',
            },
            expectedValueCalculator: {
                enabled: true,
                name: 'Expected Value Calculator',
                category: 'Market',
                description:
                    'Prices openable containers (crates, chests) for net worth, badges, combat stats and tasks; the tooltip row has its own setting',
                settingKey: 'itemTooltip_expectedValue',
            },
            market_showListingPrices: {
                enabled: true,
                name: 'Market Listing Price Display',
                category: 'Market',
                description: 'Shows top order price, total value, and listing age on My Listings',
                settingKey: 'market_showListingPrices',
            },
            market_collectableListingsToTop: {
                enabled: true,
                name: 'Collectable Listings to Top',
                category: 'Market',
                description: 'Moves listings with something to collect to the top of My Listings',
                settingKey: 'market_collectableListingsToTop',
            },
            market_listingDragOrder: {
                enabled: false,
                name: 'Listing Drag Order',
                category: 'Market',
                description: 'Adds drag handles for arranging My Listings per character',
                settingKey: 'market_listingDragOrder',
            },
            market_listingPins: {
                enabled: true,
                name: 'Listing Pins',
                category: 'Market',
                description: 'Adds a pin button that keeps chosen listings at the top of My Listings',
                settingKey: 'market_listingPins',
            },
            market_listingAge: {
                enabled: true,
                name: 'Estimated Listing Age',
                category: 'Market',
                description: 'Estimates creation time for all market listings using listing ID interpolation',
                settingKey: 'market_listingAge',
            },
            market_showOrderTotals: {
                enabled: true,
                name: 'Market Order Totals',
                category: 'Market',
                description: 'Shows buy orders, sell orders, and unclaimed coins in header',
                settingKey: 'market_showOrderTotals',
            },
            market_showHistoryViewer: {
                enabled: true,
                name: 'Market History Viewer',
                category: 'Market',
                description: 'View and export all market listing history',
                settingKey: 'market_showHistoryViewer',
            },
            market_listingRefreshNavigator: {
                enabled: true,
                name: 'Listing Refresh Navigator',
                category: 'Market',
                description: 'Refresh on My Listings, then Next/Back to My Listings on each order-book page',
                settingKey: 'market_listingRefreshNavigator',
            },
            // Keyed by the feature-registry key (see entrypoint.js), not the setting id, so the
            // registry's own enabled check finds it and routes through settingKey below.
            marketItemHop: {
                enabled: false,
                name: 'Market Item Hop',
                category: 'Market',
                description: 'Step to the previous/next marketplace item without returning to the item grid',
                settingKey: 'market_itemHop',
            },
            refinedVersionToggle: {
                enabled: false,
                name: 'Refined Version Toggle',
                category: 'Market',
                description: 'View Refined / Regular Version button in the marketplace nav row',
                settingKey: 'market_refinedVersionToggle',
            },
            marketBackButton: {
                enabled: false,
                name: 'Market Back Button',
                category: 'Market',
                description: 'Back button left of the Marketplace title for the item page opened before',
                settingKey: 'market_backButton',
            },
            marketNavShortLabels: {
                enabled: false,
                name: 'Market Nav Short Labels',
                category: 'Market',
                description: 'Shorter View All Items / View All Enhancement Levels labels in the marketplace nav row',
                settingKey: 'market_navShortLabels',
            },
            marketPricingControls: {
                enabled: false,
                name: 'Market Pricing Controls',
                category: 'Market',
                description: 'Buy/Sell pricing dropdowns and the Craft toggle beside the Marketplace title',
                settingKey: 'market_showPricingControls',
            },
            market_showPhiloCalculator: {
                enabled: true,
                name: 'Philo Gamba Calculator',
                category: 'Market',
                description: "Calculate expected value of transmuting items into Philosopher's Stones",
                settingKey: 'market_showPhiloCalculator',
            },
            market_volumeStats: {
                enabled: true,
                name: 'Market Volume Stats',
                category: 'Market',
                description: '1d/3d/5d average/median price, volume and estimated buy/sell split on the order book',
                settingKey: 'market_volumeStats',
            },

            // Action Features
            actionTimeDisplay: {
                enabled: true,
                name: 'Action Queue Time Display',
                category: 'Actions',
                description: 'Shows total time and completion time for queued actions',
                settingKey: 'actionBar_enabled',
            },
            actionCountdown: {
                enabled: true,
                name: 'Action Bar Countdown',
                category: 'Actions',
                description: 'Live countdown timer on the action progress bar',
            },
            actionTimingMonitor: {
                enabled: true,
                name: 'Action Timing Monitor',
                category: 'Actions',
                description: 'Diagnostic: records actions whose progress bar finishes early and then sits full',
                settingKey: 'actionTiming_monitor',
            },
            quickInputButtons: {
                enabled: true,
                name: 'Quick Input Buttons',
                category: 'Actions',
                description: 'Adds 1/10/100/1000 buttons to action inputs',
                settingKey: 'actionPanel_totalTime_quickInputs',
            },
            actionPanelProfit: {
                enabled: true,
                name: 'Action Profit Display',
                category: 'Actions',
                description: 'Shows profit/loss for gathering and production',
                settingKey: 'actionPanel_foragingTotal',
            },
            requiredMaterials: {
                enabled: true,
                name: 'Required Materials Display',
                category: 'Actions',
                description: 'Shows total required and missing materials for production actions',
                settingKey: 'requiredMaterials',
            },

            drinkTimer: {
                enabled: true,
                name: 'Drink Timer',
                category: 'Actions',
                description: 'Shows remaining drink supply time and queue coverage in skill panels',
                settingKey: 'drinkTimer',
            },

            // Combat Features
            abilityBookCalculator: {
                enabled: true,
                name: 'Ability Book Requirements',
                category: 'Combat',
                description: 'Shows books needed to reach target level',
                settingKey: 'skillbook',
            },
            zoneIndices: {
                enabled: true,
                name: 'Combat Zone Indices',
                category: 'Combat',
                description: 'Shows zone numbers in combat location list',
                settingKey: 'mapIndex',
            },
            taskZoneIndices: {
                enabled: true,
                name: 'Task Zone Indices',
                category: 'Tasks',
                description: 'Shows zone numbers on combat tasks',
                settingKey: 'taskMapIndex',
            },
            combatScore: {
                enabled: true,
                name: 'Profile Gear Score',
                category: 'Combat',
                description: 'Shows gear score on profile',
                settingKey: 'combatScore',
            },
            dungeonTracker: {
                enabled: true,
                name: 'Dungeon Tracker',
                category: 'Combat',
                description:
                    'Real-time dungeon progress tracking in top bar with wave times, statistics, and party chat completion messages',
                settingKey: 'dungeonTracker',
            },
            combatStats: {
                enabled: true,
                name: 'Combat Statistics',
                category: 'Combat',
                description: 'Tracks combat data and consumable usage; shows Statistics tab in Combat panel',
                settingKey: 'combatStats',
            },
            combatSimIntegration: {
                enabled: true,
                name: 'Combat Simulator Integration',
                category: 'Combat',
                description: 'Auto-import character/party data into the Shykai or szerra Combat Simulator',
                settingKey: null, // New feature, no legacy setting
            },
            enhancementSimulator: {
                enabled: true,
                name: 'Enhancement Simulator',
                category: 'Market',
                description: 'Shows enhancement cost calculations in item tooltips',
                settingKey: 'enhanceSim',
            },

            // UI Features
            equipmentLevelDisplay: {
                enabled: true,
                name: 'Equipment Level on Icons',
                category: 'UI',
                description: 'Shows item level number on equipment icons',
                settingKey: 'itemIconLevel',
            },
            alchemyItemDimming: {
                enabled: true,
                name: 'Alchemy Item Dimming',
                category: 'UI',
                description: 'Dims items requiring higher Alchemy level',
                settingKey: 'alchemyItemDimming',
            },
            skillExperiencePercentage: {
                enabled: true,
                name: 'Skill Experience Percentage',
                category: 'UI',
                description: 'Shows XP progress percentage in left sidebar',
                settingKey: 'expPercentage',
            },
            combatLevelProgress: {
                enabled: true,
                name: 'Decimal Combat Level',
                category: 'UI',
                description: 'Shows the unfloored Combat Level formula value in the left sidebar',
                settingKey: 'combatLevelProgress',
            },
            largeNumberFormatting: {
                enabled: true,
                name: 'Use K/M/B Number Formatting',
                category: 'UI',
                description: 'Display large numbers as 1.5M instead of 1,500,000',
                settingKey: 'formatting_useKMBFormat',
            },

            // Task Features
            taskProfitDisplay: {
                enabled: true,
                name: 'Task Profit Calculator',
                category: 'Tasks',
                description: 'Shows expected profit from task rewards',
                settingKey: 'taskProfitCalculator',
            },
            taskEfficiencyRating: {
                enabled: true,
                name: 'Task Efficiency Rating',
                category: 'Tasks',
                description: 'Shows tokens or profit per hour on task cards',
                settingKey: 'taskEfficiencyRating',
            },
            taskRerollTracker: {
                enabled: true,
                name: 'Task Reroll Tracker',
                category: 'Tasks',
                description: 'Tracks reroll costs and history',
                settingKey: 'taskRerollTracker',
            },
            taskSorter: {
                enabled: true,
                name: 'Task Sorting',
                category: 'Tasks',
                description: 'Adds button to sort tasks by skill type',
                settingKey: 'taskSorter',
            },
            taskIcons: {
                enabled: true,
                name: 'Task Icons',
                category: 'Tasks',
                description: 'Shows visual icons on task cards',
                settingKey: 'taskIcons',
            },
            taskIconsDungeons: {
                enabled: false,
                name: 'Task Icons - Dungeons',
                category: 'Tasks',
                description: 'Shows dungeon icons for combat tasks',
                settingKey: 'taskIconsDungeons',
                dependencies: ['taskIcons'],
            },

            // Skills Features
            skillRemainingXP: {
                enabled: true,
                name: 'Remaining XP Display',
                category: 'Skills',
                description: 'Shows remaining XP to next level on skill bars',
                settingKey: 'skillRemainingXP',
            },
            skillingOptimizer: {
                enabled: true,
                name: 'Skilling Simulator/Optimizer',
                category: 'Skills',
                description: 'Optimizer tab in the character panel',
                settingKey: 'skillingOptimizer',
            },

            // House Features
            houseCostDisplay: {
                enabled: true,
                name: 'House Upgrade Costs',
                category: 'House',
                description: 'Shows market value of upgrade materials',
                settingKey: 'houseUpgradeCosts',
            },

            // Economy Features
            networth: {
                enabled: true,
                name: 'Net Worth Calculator',
                category: 'Economy',
                description: 'Shows total asset value in header (Current Assets)',
                settingKey: 'networth',
            },
            inventorySummary: {
                enabled: true,
                name: 'Inventory Summary Panel',
                category: 'Economy',
                description: 'Shows detailed networth breakdown below inventory',
                settingKey: 'invWorth',
            },
            inventorySort: {
                enabled: true,
                name: 'Inventory Sort',
                category: 'Economy',
                description: 'Sorts inventory by Ask/Bid price',
                settingKey: 'invSort',
            },
            inventoryBadgePrices: {
                enabled: false,
                name: 'Inventory Value Badges',
                category: 'Economy',
                description: 'Shows stack value, or per-item ask/bid prices, on inventory items',
                settingKey: 'inv_valueBadges',
            },

            // Enhancement Features
            enhancementTracker: {
                enabled: false,
                name: 'Enhancement Tracker',
                category: 'Enhancement',
                description: 'Tracks enhancement attempts, costs, and statistics',
                settingKey: 'enhancementTracker',
            },

            // Notification Features
            notifiEmptyAction: {
                enabled: false,
                name: 'Empty Queue Notification',
                category: 'Notifications',
                description: 'Browser notification when action queue becomes empty',
                settingKey: 'notifiEmptyAction',
            },
        };

        // Note: loadSettings() must be called separately (async)
    }

    /**
     * Initialize config (async) - loads settings from storage
     * @returns {Promise<void>}
     */
    async initialize() {
        await this.loadSettings();
        this.applyColorSettings();
    }

    /**
     * Load settings from storage (async)
     * @param {{keep?: Set<string>}} [options] - `keep`: ids whose value in hand is the player's newer edit, laid
     *   over the loaded map before any listener runs, so none sees them reverted. Read when the map lands, so
     *   ids added while the read was out count.
     * @returns {Promise<void>}
     */
    async loadSettings({ keep } = {}) {
        const generation = ++this._loadGeneration;

        // Set character ID in settings storage for per-character settings
        const characterId = dataManager.getCurrentCharacterId();

        // Before character ID is known, only populate schema defaults (no storage access)
        // This prevents loading from the wrong storage key during early initialization
        if (!characterId) {
            this.settingsMap = settingsStorage.buildDefaults();
            this.characterSettingsLoaded = false;
            this._flushPendingWrites();
            return;
        }

        settingsStorage.setCharacterId(characterId, dataManager.getCurrentCharacterName());

        const previousMap = this.settingsMap;

        // Load settings from settings-storage (which uses settings-schema as source of truth)
        let loadedMap;
        let deviceLivePrices;
        this._readingGeneration = generation;
        try {
            loadedMap = await settingsStorage.loadSettings();
            // The live-prices setting is device-wide: the device copy, not this character's stored one, decides.
            deviceLivePrices = await this._readLivePricesMirror();
        } finally {
            if (this._readingGeneration === generation) this._readingGeneration = null;
        }

        // Captured before the read, checked after it. `settingsOwner` records
        // whose map is in hand but cannot arbitrate two loads in flight at
        // once: a switch A→B starts B's load while A's is still outstanding,
        // and if A's read settles second it overwrote both `settingsMap` and
        // `settingsOwner` with A's data — config then served character A's
        // settings to every reader while the player was on B. `setSetting`'s
        // key check catches the resulting cross-character *write*, but the
        // features initializing off this map and the panels drawing from it
        // read the wrong values with nothing to catch them.
        //
        // Stale means either: a later `loadSettings()` has since started (its
        // result is the one to keep, whether it has landed yet or not), or the
        // player has moved off the character this read was for. Discard rather
        // than adopt. The map may be left empty by that, which is why the
        // discard leaves `_pendingWrites` queued for the winning load to drain
        // and leaves the `clearSettingsCache()` watchdog armed to refill a map
        // no later load ever reaches.
        const stale = generation !== this._loadGeneration || dataManager.getCurrentCharacterId() !== characterId;
        if (stale) {
            console.warn('[Config] Settings load discarded: the character changed while they loaded');
            return;
        }

        // A character's map loaded around a device-wide read that failed holds defaults (or an old
        // per-character copy) for those settings, so what was read last goes on answering for them.
        const readability = settingsStorage.readabilityOf?.(loadedMap) ?? {
            character: settingsStorage.lastLoadReadable !== false,
            shared: settingsStorage.lastLoadReadable !== false,
        };
        if (readability.character && readability.shared) {
            this._heldSharedSettings = null;
            this._sharedSettingsKnown = true;
        } else {
            this._holdSharedSettings(previousMap);
        }

        if (!readability.character) {
            // The store could not be read, so what came back is schema defaults
            // standing in for the user's settings. Keep the map in hand when it
            // is this character's — it was read properly once — and take the
            // defaults only when there is nothing better; either way the map
            // does not count as loaded, so saveSettings() will not write it
            // whole over what is stored.
            const keep = this.characterSettingsLoaded && this.settingsOwner === characterId;
            console.warn(
                `[Config] Settings for this character could not be read; ${keep ? 'keeping the settings in hand' : 'using defaults until they can be'}`
            );
            if (!keep) {
                this.settingsMap = loadedMap;
                this.settingsOwner = characterId;
                this.characterSettingsLoaded = false;
                this._historyStoredIds = null;
            }
        } else {
            if (keep) {
                for (const id of keep) {
                    if (previousMap[id] && loadedMap[id]) {
                        this._writeSettingField(loadedMap[id], this._valueOf(previousMap[id]));
                        this._markTyped(loadedMap[id], { typed: previousMap[id].typed === true });
                    }
                }
            }
            this.settingsMap = loadedMap;
            this.settingsOwner = characterId;
            this.characterSettingsLoaded = true;
            // Only from the branch that actually read this character's settings.
            // Mirroring the other branch's map would write the schema default
            // over a stored `false` — the very substitution the mirror exists to
            // stop.
            this._mirrorReloadRecoverySetting(this.getSetting(RELOAD_RECOVERY_SETTING_KEY));
            this._adoptDeviceLivePrices(deviceLivePrices);
            // Before the replayed writes and the listeners below, which may change settings
            this._historyStoredIds = readability.storedIds ?? null;
            if (this._historyStoredIds) settingsHistory.noteLoad(characterId, this.settingsMap, this._historyStoredIds);
        }

        this._anySettingChangeHeld += 1;
        try {
            // Apply anything written while the map was empty, before either fan-out
            // below: the write is the newer intent, and a settings-loaded subscriber
            // reading the key must see the value the player just set rather than the
            // one that came off storage. Each replayed write saves and notifies for
            // itself.
            this._flushPendingWrites();

            // Fire change callbacks for settings that differ from what was previously loaded
            for (const key of Object.keys(this.settingChangeCallbacks)) {
                const prev = previousMap[key];
                const curr = this.settingsMap[key];
                if (!prev || !curr) continue;
                const prevVal = prev.hasOwnProperty('value') ? prev.value : prev.isTrue;
                const currVal = curr.hasOwnProperty('value') ? curr.value : curr.isTrue;
                if (prevVal !== currVal) {
                    this._notifySettingChange(key, currVal);
                }
            }
        } finally {
            this._anySettingChangeHeld -= 1;
        }

        // Fire the settings-loaded channel unconditionally: the map has just been
        // repopulated, which is the one signal a persistent feature can use to
        // resync after a character switch (when previousMap was empty and no
        // per-key change callback fired).
        for (const cb of this.settingsLoadedCallbacks) {
            try {
                cb();
            } catch (error) {
                console.error('[Config] settings-loaded callback failed:', error);
            }
        }
    }

    /**
     * Clear settings cache (for character switching)
     */
    clearSettingsCache() {
        // Teardown is awaited before data-manager moves the character id. A
        // read started before this clear can therefore finish while its owner
        // is still current; invalidate it now so it cannot refill the cache
        // with the departing character's map during that gap.
        this._loadGeneration++;
        this._holdSharedSettings(this.settingsMap);
        this.settingsMap = {};
        // The keys named a map that no longer exists. Keeping them would aim the
        // next save at the ARRIVING character's store (this fires on
        // `character_switching`) and write the departing character's values there.
        // A write made from here on is queued in `_pendingWrites` and marked dirty
        // when the load replays it through the setters.
        this._dirtyKeys = new Set();
        this.characterSettingsLoaded = false;
        this._historyStoredIds = null;
        this._armReloadWatchdog();
    }

    /**
     * Keep a settings-history copy before the first change made on a new day in a page left open past midnight:
     * no load comes then, and a copy taken at the next one would already hold the change.
     * Only from a map that was read whole for the character in session.
     * @returns {void}
     * @private
     */
    _noteNewDay() {
        if (!this._historyStoredIds || !this.characterSettingsLoaded || this._heldSharedSettings) return;
        const characterId = dataManager.getCurrentCharacterId();
        if (!characterId || this.settingsOwner !== characterId || settingsHistory.isDayNoted(characterId)) return;
        settingsHistory.noteNewDay(characterId, this.readStoredSettings());
    }

    /**
     * This character's settings as stored now, with what this page changed and has not saved laid over them: the
     * map in hand lacks what another tab changed since it was loaded.
     * @returns {Promise<{map: Object, storedIds: string[]|null}|null>} See `settingsStorage.readStoredSettings`;
     *   null also when no settings are in hand
     */
    async readStoredSettings() {
        const characterId = dataManager.getCurrentCharacterId();
        if (!characterId || !this.characterSettingsLoaded || this.settingsOwner !== characterId) return null;
        if (this._heldSharedSettings) return null;
        // The live-prices setting is kept outside the maps, and the one in hand is the device's
        const unsaved = new Set([...this._dirtyKeys, LIVE_PRICES_SETTING_KEY]);
        for (const inflight of this._inflightSaves) for (const id of inflight) unsaved.add(id);
        return (await settingsStorage.readStoredSettings?.(characterId, this.settingsMap, unsaved)) ?? null;
    }

    /**
     * The values stored now for any character, without credentials.
     * @param {string|number} characterId
     * @returns {Promise<Object|null>} Setting id → value; null when they could not be read
     */
    async storedValuesOf(characterId) {
        // Another character's map is in no page's hand but its own
        const own = String(dataManager.getCurrentCharacterId() ?? '') === String(characterId);
        const now = own ? await this.readStoredSettings() : await settingsStorage.readStoredSettings(characterId);
        return now ? valuesOf((id) => now.map[id]) : null;
    }

    /**
     * Take out a copy kept for a change that did not run, or keep it when what is stored now does not show that.
     * What is stored decides, not what the write answered: one reported as failed may have landed, or still land.
     * @param {string|number} characterId
     * @param {{at: number, reused: boolean}|null} token - From `settingsHistory.saveBefore`
     * @param {Object} [options]
     * @param {number} [options.timeouts] - `storage.writeTimeoutCount()` from right before the change wrote; left out
     *   when it wrote nothing
     * @param {boolean} [options.replaced] - See `settingsHistory.settleBefore`
     * @param {boolean} [options.learnAfter] - Take what is stored now for what the change left
     * @returns {Promise<void>}
     */
    async settleBefore(characterId, token, { timeouts, replaced = false, learnAfter = false } = {}) {
        if (!token) return;
        const unsure = timeouts !== undefined && storage.writeTimeoutCount?.() !== timeouts;
        try {
            const now = await this.storedValuesOf(characterId);
            // After a character switch the next load says what the change left
            const known = learnAfter && !unsure && dataManager.getCurrentCharacterId() === characterId;
            await settingsHistory.settleBefore(characterId, token, now, {
                unsure,
                replaced,
                after: (known && now) || undefined,
            });
        } catch (error) {
            console.error(`[Config] Settling the copy of ${characterId}'s settings failed:`, error);
        }
    }

    /**
     * Keep the device-wide settings of a map about to be replaced, for as long as nothing better can answer.
     *
     * An entry already held stays: a burst of switches clears an empty map, and a map that came from a failed
     * read holds defaults there. A setter removes the entry it writes, so that map's value is taken for it.
     * Nothing is kept until the settings have been read once, as defaults are not a value worth keeping.
     * @param {Object} map - The map being replaced
     * @returns {void}
     * @private
     */
    _holdSharedSettings(map) {
        if (!this._sharedSettingsKnown) return;
        const held = this._heldSharedSettings ?? Object.create(null);
        for (const id of settingsStorage.sharedSettingIds?.() ?? []) {
            if (!held[id] && map[id]) held[id] = map[id];
        }
        this._heldSharedSettings = held;
    }

    /**
     * Whether the device-wide settings answered now are the stored ones, rather than schema defaults
     * or an old per-character copy. False until they have been read, and after a read that failed with nothing
     * earlier to fall back on. Sync must not act on a guess: a default scope uploads less, and a default
     * passphrase uploads in the clear.
     * @returns {boolean} True when `getSetting` gives the real value for a device-wide setting
     */
    areSharedSettingsKnown() {
        return this._sharedSettingsKnown;
    }

    /**
     * A setting's stored entry, as `getSetting` would read it. For a reader that copies whole entries:
     * `settingsMap` has no device-wide entries while a switch has it empty.
     * @param {string} key - Setting key
     * @returns {Object|undefined} Its entry, if there is one in hand
     */
    getSettingEntry(key) {
        return this._heldSharedSettings?.[key] ?? this.settingsMap[key];
    }

    /**
     * Whether this character's own settings are not in hand: the character-switch window, from
     * `clearSettingsCache()` to the load that follows it, or a store that could not be read. Device-wide
     * settings still read correctly; a character's own read as schema defaults, so nothing that destroys data
     * may act on one of those now.
     * @returns {boolean} True until this character's settings have been read
     */
    isSettingsReloading() {
        return !this.characterSettingsLoaded;
    }

    /**
     * Whether device-wide settings are being answered from what was read earlier rather than the store.
     * Good enough to act on, and never to write back: another tab may have changed them since.
     * @returns {boolean} True while a hold is in place
     */
    isHoldingSharedSettings() {
        return Boolean(this._heldSharedSettings);
    }

    /**
     * Make sure an emptied map gets refilled even if the caller forgets.
     *
     * Clearing is only ever half of a pair — the character-switch chain clears
     * on the way down and reloads on the way up — but the reload is not
     * guaranteed by anything: the chain's re-init step returns early when a
     * newer switch is already in flight, and a `loadSettings()` that rejects
     * leaves the map empty with nothing else scheduled to try again. An empty
     * map is not a neutral state: every read falls through to the shipped schema
     * default (so settings the player turned off come back on) and every write
     * goes to `_pendingWrites`, which only a load drains — so nothing is stored
     * until one happens.
     *
     * Re-armed rather than cancelled by a load: the check is "is the map still
     * empty when the timer fires", which costs one no-op timer per character
     * switch and cannot be defeated by a load that starts and then throws. A
     * load still reading when it fires gets another round; storage reads are
     * bounded by their own timeout, so that cannot go on forever.
     * @returns {void}
     * @private
     */
    _armReloadWatchdog() {
        if (typeof setTimeout !== 'function') return;
        clearTimeout(this._reloadWatchdog);
        this._reloadWatchdog = setTimeout(() => {
            this._reloadWatchdog = null;
            if (Object.keys(this.settingsMap).length > 0) return;
            // A load for this map is still reading. Starting another would discard its result, and a character
            // switch waiting on it would start the features on an empty map: every setting at its default
            if (this._readingGeneration === this._loadGeneration) {
                this._armReloadWatchdog();
                return;
            }
            console.warn('[Config] Settings map has stayed empty since it was cleared; reloading it');
            this.loadSettings().catch((error) => {
                console.error('[Config] Watchdog reload of the settings failed:', error);
            });
        }, RELOAD_WATCHDOG_MS);
        // Node (the test runner) counts a pending timer as work keeping the
        // process alive; browsers have no unref and need none.
        this._reloadWatchdog?.unref?.();
    }

    /**
     * Save settings to storage (immediately).
     *
     * A map that was read back for this character is written whole, as it
     * always was. One that was not — the store could not be read, or no
     * character is known yet — is not: that map is schema defaults plus
     * whatever was changed this session, and writing it whole would put the
     * defaults over the user's settings. It goes through the merge-save
     * instead, which keeps each stored entry the session left at its default
     * and refuses when the store still cannot be read.
     * @returns {Promise<void|boolean>} Resolves when the write completes
     */
    async saveSettings() {
        if (!this.characterSettingsLoaded) return settingsStorage.saveSettingsKeepingStored(this.settingsMap);

        // Swapped for an empty set BEFORE the first await, not cleared after the
        // write lands: a setter running while this save is in flight marks its
        // key on the NEW set, so the landing save cannot clear a key it never
        // carried, and that write is picked up by the save the setter makes for
        // itself. On a failed write — thrown, or refused with `false` — the keys
        // are folded back in, since they are still unwritten and the next save
        // should carry them.
        const dirty = this._dirtyKeys;
        this._dirtyKeys = new Set();
        this._inflightSaves.add(dirty);
        // Only into the same character's set: a switch while the write was out emptied it for the next one
        const generation = this._loadGeneration;
        const restoreDirty = () => {
            if (generation !== this._loadGeneration) return;
            for (const key of dirty) this._dirtyKeys.add(key);
        };
        try {
            const saved = await settingsStorage.saveSettings(this.settingsMap, dirty);
            if (saved === false) {
                restoreDirty();
                // A refused save (the stored map could not be read first) is tried again by itself, so an edit
                // with no later edit behind it still lands rather than being lost at the next reload
                this._scheduleSaveRetry(generation);
            } else {
                this._saveRetryDelay = 0;
            }
            return saved;
        } catch (error) {
            restoreDirty();
            throw error;
        } finally {
            this._inflightSaves.delete(dirty);
        }
    }

    /**
     * Save again after a refused save, backing off from 2 s to a minute while the store stays unreadable.
     * One timer at a time; it stands down if the character changed or nothing is dirty any more.
     * @param {number} generation - The load generation the refused save belonged to
     * @returns {void}
     * @private
     */
    _scheduleSaveRetry(generation) {
        if (typeof setTimeout !== 'function') return;
        if (this._saveRetryTimer) {
            // A pending retry for this character already covers it; one left from a character since switched
            // away from would stand down when it fires, so it must not keep this character's retry out
            if (this._saveRetryGeneration === generation) return;
            clearTimeout(this._saveRetryTimer);
            this._saveRetryTimer = null;
            this._saveRetryDelay = 0;
        }
        this._saveRetryGeneration = generation;
        this._saveRetryDelay = Math.min(Math.max((this._saveRetryDelay || 0) * 2, 2000), 60_000);
        this._saveRetryTimer = setTimeout(() => {
            this._saveRetryTimer = null;
            if (generation !== this._loadGeneration || !this.characterSettingsLoaded) return;
            if (this._dirtyKeys.size === 0) return;
            this.saveSettings().catch((error) => console.error('[Config] Settings save retry failed:', error));
        }, this._saveRetryDelay);
        this._saveRetryTimer?.unref?.();
    }

    /**
     * Record that this client changed `key`, so the next save carries it.
     *
     * Every write into `settingsMap` that is followed by a save must call this;
     * a path that does not keeps the whole-map write's bug, silently reverting
     * other clients' changes for that one setting.
     * @param {string} key - Setting key that was written
     * @returns {void}
     * @private
     */
    _markDirty(key) {
        this._dirtyKeys.add(key);
        this._adoptEdits?.add(key);
    }

    /**
     * Take the settings a sync pull wrote into the running page: land this client's own unsaved edits, re-read
     * the stored maps (which fires each changed setting's `onSettingChange`), and put back any edit made while
     * that ran. A save always writes onto the stored map with only the ids it changed, so the pulled values
     * survive every save made meanwhile and a local edit is never undone by the re-read.
     *
     * Runs one at a time. Does nothing before this character's settings were read (the first load takes what
     * is stored) or when the character changed meanwhile.
     * @returns {Promise<string[]>} The ids whose value differs from before, local edits excepted
     */
    adoptPulledSettings() {
        const run = this._adoptQueue.then(() => this._adoptPulledSettings());
        this._adoptQueue = run.catch(() => {});
        return run;
    }

    /**
     * The body of {@link adoptPulledSettings}.
     * @returns {Promise<string[]>} The ids whose value changed
     * @private
     */
    async _adoptPulledSettings() {
        const characterId = dataManager.getCurrentCharacterId();
        if (!characterId || !this.characterSettingsLoaded || this.settingsOwner !== characterId) return [];
        this._noteNewDay();
        // Every id this client changed and has not seen stored yet is the player's newer value: the ones not yet
        // saved, and the ones in a save that is out now. Edits made from here on join the set as they happen
        const edits = new Set(this._dirtyKeys);
        for (const inflight of this._inflightSaves) for (const id of inflight) edits.add(id);
        this._adoptEdits = edits;
        try {
            const before = this.settingsMap;
            // Lands what is unsaved so the re-read shows it. A refused save is no reason to stop or to take the
            // stored copy: the ids stay dirty and are saved again by the retry, and `keep` lays them over the load
            if (this._dirtyKeys.size > 0) await this.saveSettings();
            await settingsStorage.whenSaved?.();
            if (dataManager.getCurrentCharacterId() !== characterId) return [];
            await this.loadSettings({ keep: edits });
            // The load starts a new generation, which ends a save retry armed for the old one; the ids a refused
            // save restored are still owed to storage, and only a retry gets them there
            if (this._dirtyKeys.size > 0 && this.characterSettingsLoaded) {
                this._scheduleSaveRetry(this._loadGeneration);
            }
            if (dataManager.getCurrentCharacterId() !== characterId || this.settingsMap === before) return [];
            const changed = [];
            for (const [id, entry] of Object.entries(this.settingsMap)) {
                if (edits.has(id) || !before[id]) continue;
                if (this._valueOf(before[id]) !== this._valueOf(entry)) changed.push(id);
            }
            return changed;
        } finally {
            this._adoptEdits = null;
        }
    }

    /**
     * The value a settings entry holds, whichever field it uses.
     * @param {Object} entry - A settings map entry
     * @returns {*} Its value
     * @private
     */
    _valueOf(entry) {
        return Object.hasOwn(entry, 'value') ? entry.value : entry.isTrue;
    }

    /**
     * Hand the startup-recovery preference to the one reader that cannot wait
     * for the settings store.
     *
     * Optional-chained: a test double standing in for data-manager has no such
     * method, and a settings save is not the place to throw over a mirror.
     * Whether the write lands is data-manager's business — a refused one leaves
     * the mirror unreadable there, which makes the recovery ask rather than
     * reload.
     * @param {boolean} value - The value to mirror
     * @returns {void}
     * @private
     */
    _mirrorReloadRecoverySetting(value) {
        try {
            dataManager.rememberAutoReloadPreference?.(value === true);
        } catch (error) {
            console.warn('[Config] Could not mirror the startup-recovery setting:', error);
        }
    }

    /**
     * Read the device-wide live-prices value.
     * @returns {Promise<boolean|null|undefined>} null when never set on this device, undefined when unreadable
     * @private
     */
    async _readLivePricesMirror() {
        try {
            const read = await storage.tryGet?.(LIVE_PRICES_MIRROR_KEY, 'settings');
            if (!read) return undefined;
            return read.found && typeof read.value === 'boolean' ? read.value : null;
        } catch (error) {
            console.warn('[Config] Could not read the live-prices device setting:', error);
            return undefined;
        }
    }

    /**
     * The device-wide live-prices value as stored now: what the market reads at the next load. The settings panel
     * shows this rather than a character's stored copy, which another character's change leaves behind.
     * @returns {Promise<boolean|null|undefined>} null when never set on this device, undefined when unreadable
     */
    readDeviceLivePrices() {
        return this._readLivePricesMirror();
    }

    /**
     * Make the in-memory setting follow the device copy. A character's stored value never overrides it;
     * it only seeds the device copy when none exists yet.
     * @param {boolean|null} deviceValue - What _readLivePricesMirror returned
     * @private
     */
    _adoptDeviceLivePrices(deviceValue) {
        const setting = this.settingsMap[LIVE_PRICES_SETTING_KEY];
        if (!setting || deviceValue === undefined) return; // unreadable: leave the device copy alone
        if (deviceValue === null) {
            this._mirrorLivePricesSetting(this.getSetting(LIVE_PRICES_SETTING_KEY));
        } else {
            this._writeSettingField(setting, deviceValue);
        }
    }

    /**
     * Mirror the live-prices setting to device storage, where marketplace.js reads it before
     * character settings have loaded. Device-wide: this copy is the source of truth.
     * @param {boolean} value - The value to mirror
     * @private
     */
    _mirrorLivePricesSetting(value) {
        try {
            storage.set?.(LIVE_PRICES_MIRROR_KEY, value === true, 'settings');
        } catch (error) {
            console.warn('[Config] Could not mirror the live-prices setting:', error);
        }
    }

    /**
     * Get a setting value.
     * Checkbox settings return their boolean; select/number/color settings return their stored value.
     * @param {string} key - Setting key
     * @param {*} [defaultValue=false] - Value returned when the setting is unknown
     * @returns {*} Setting value
     */
    getSetting(key, defaultValue = false) {
        // A write taken during the reload window is the newest intent for this
        // key and outranks anything the map or the schema says
        if (key in this._pendingValues) return this._pendingValues[key];

        // Check loaded settings first
        const setting = this._heldSharedSettings?.[key] ?? this.settingsMap[key];
        if (setting) {
            if (Object.hasOwn(setting, 'isTrue')) {
                return setting.isTrue ?? defaultValue;
            }
            if (Object.hasOwn(setting, 'value')) {
                return setting.value ?? defaultValue;
            }
        }

        // Fallback: the schema default (fixes a race condition on load).
        //
        // This used to walk every group's settings object on every miss, and a
        // miss is not rare: features read their settings before the character's
        // stored settings have loaded, and a handful of settings have no stored
        // value at all, so the scan ran on hot paths. SCHEMA_DEFAULTS flattens
        // the same lookup to one map read.
        if (Object.hasOwn(SCHEMA_DEFAULTS, key)) {
            return SCHEMA_DEFAULTS[key] ?? defaultValue;
        }

        // Ultimate fallback
        return defaultValue;
    }

    /**
     * Get the display label for a pricing mode key, respecting the naming convention setting.
     * @param {string} mode - Pricing mode key ('conservative', 'hybrid', 'optimistic', 'patientBuy')
     * @returns {string} Display label
     */
    getPricingModeLabel(mode) {
        const useInstant = this.getSetting('profitCalc_pricingNaming');
        const labels = useInstant
            ? {
                  conservative: 'Instant Buy / Instant Sell',
                  hybrid: 'Instant Buy / Patient Sell',
                  optimistic: 'Patient Buy / Patient Sell',
                  patientBuy: 'Patient Buy / Instant Sell',
              }
            : {
                  conservative: 'Buy: Ask / Sell: Bid',
                  hybrid: 'Buy: Ask / Sell: Ask',
                  optimistic: 'Buy: Bid / Sell: Ask',
                  patientBuy: 'Buy: Bid / Sell: Bid',
              };
        return labels[mode] || labels.hybrid;
    }

    /**
     * The pricing mode label with the patient ticks folded in, per side: a buy
     * at the bid carries " +1" when `profitCalc_patientTickBuy` is on, a sell at
     * the ask carries " −1" when `profitCalc_patientTickSell` is on — e.g.
     * "Patient Buy +1 / Instant Sell" or "Buy: Bid +1 / Sell: Ask −1". A tick on
     * an instant side has nothing to move, so it never shows, and a mode with no
     * tick in effect is exactly {@link getPricingModeLabel}.
     *
     * The keys are literals, not `PATIENT_TICK_SETTING_KEYS` from
     * `utils/patient-tick.js`: core loads before utils, so it cannot import it.
     * @param {string} [mode] - Pricing mode key; defaults to the current `profitCalc_pricingMode`
     * @returns {string} Display label
     */
    getPricingModeDisplayLabel(mode = this.getSettingValue('profitCalc_pricingMode', 'hybrid')) {
        // Mirrors getPricingMode's 'profit' branch in utils/market-data.js
        const MODE_SIDES = {
            conservative: { buy: 'ask', sell: 'bid' },
            hybrid: { buy: 'ask', sell: 'ask' },
            optimistic: { buy: 'bid', sell: 'ask' },
            patientBuy: { buy: 'bid', sell: 'bid' },
        };
        const sides = MODE_SIDES[mode];
        const buyTick = sides?.buy === 'bid' && this.getSetting('profitCalc_patientTickBuy') === true;
        const sellTick = sides?.sell === 'ask' && this.getSetting('profitCalc_patientTickSell') === true;
        if (!buyTick && !sellTick) return this.getPricingModeLabel(mode);

        const buyMark = buyTick ? ' +1' : '';
        const sellMark = sellTick ? ' −1' : '';
        if (this.getSetting('profitCalc_pricingNaming')) {
            const buyWord = sides.buy === 'ask' ? 'Instant' : 'Patient';
            const sellWord = sides.sell === 'bid' ? 'Instant' : 'Patient';
            return `${buyWord} Buy${buyMark} / ${sellWord} Sell${sellMark}`;
        }
        const bookWord = (basis) => (basis === 'ask' ? 'Ask' : 'Bid');
        return `Buy: ${bookWord(sides.buy)}${buyMark} / Sell: ${bookWord(sides.sell)}${sellMark}`;
    }

    /**
     * Get a setting value (for non-boolean settings)
     * @param {string} key - Setting key
     * @param {*} defaultValue - Default value if key doesn't exist
     * @returns {*} Setting value
     */
    /**
     * The setting IDs the previous build saved — see settingsStorage.
     * Exposed here because config already crosses the bundle boundary.
     * @returns {Promise<Array<string>|null>}
     */
    async storedSettingIds() {
        return settingsStorage.storedSettingIds();
    }

    /**
     * Stored setting ids with a flag for whether the read worked.
     * @returns {Promise<{readable: boolean, ids: Array<string>|null}>}
     */
    async tryStoredSettingIds() {
        return settingsStorage.tryStoredSettingIds();
    }

    /**
     * Setting ids a player has changed, with a flag for whether the read worked.
     * @returns {Promise<{readable: boolean, ids: Set<string>}>}
     */
    async tryPlayerChangedSettingIds() {
        return settingsStorage.tryPlayerChangedSettingIds();
    }

    getSettingValue(key, defaultValue = null) {
        if (key in this._pendingValues) return this._pendingValues[key];

        const setting = this._heldSharedSettings?.[key] ?? this.settingsMap[key];
        if (!setting) {
            return defaultValue;
        }
        // Handle both boolean (isTrue) and value-based settings
        if (setting.hasOwnProperty('value')) {
            let value = setting.value;

            // Parse JSON strings for template-type settings
            if (typeof value === 'string' && (value.startsWith('[') || value.startsWith('{'))) {
                try {
                    value = JSON.parse(value);
                } catch (e) {
                    console.warn(`[Config] Failed to parse JSON for setting '${key}':`, e);
                    // Return as-is if parsing fails
                }
            }

            return value;
        } else if (setting.hasOwnProperty('isTrue')) {
            return setting.isTrue;
        }
        return defaultValue;
    }

    /**
     * Write a value into the field the setting actually uses, and leave no other.
     *
     * A checkbox lives in `isTrue`; everything else lives in `value`. Writing the
     * wrong one does not throw and does not even look wrong at first, because
     * `getSettingValue` prefers `value` when it is present: the entry ends up
     * holding both, the freshly written `value` answers every read this session,
     * and the stale `isTrue` answers every read after the next reload, when the
     * entry is rebuilt from the schema shape and the stray field is gone. That is
     * the shape of the Lab Sim "Uncapped" box that could not be unticked -- it
     * unticked, saved `{isTrue: true, value: false}`, and came back ticked.
     *
     * So the other field is deleted rather than left: an entry carrying two
     * answers is one reload away from picking the wrong one.
     * @param {Object} setting - Entry from `settingsMap`
     * @param {*} value - The value to store
     * @private
     */
    _writeSettingField(setting, value) {
        const usesIsTrue = Object.hasOwn(setting, 'isTrue')
            ? true
            : Object.hasOwn(setting, 'value')
              ? false
              : typeof value === 'boolean';
        if (usesIsTrue) {
            setting.isTrue = value;
            delete setting.value;
        } else {
            setting.value = value;
            delete setting.isTrue;
        }
    }

    /**
     * Set a setting value (auto-saves)
     * Writes to the field the setting actually uses: isTrue for checkboxes, value otherwise.
     * @param {string} key - Setting key
     * @param {*} value - Setting value
     */
    setSetting(key, value, options) {
        if (this._deferWriteDuringReload('setSetting', key, value)) return;
        const setting = this.settingsMap[key];
        if (setting) {
            this._noteNewDay();
            this._writeSettingField(setting, value);
            this._markTyped(setting, options);
            if (this._heldSharedSettings) delete this._heldSharedSettings[key];
            this._markDirty(key);
            this.saveSettings();
            this._settingWritten(key, value);
        }
    }

    /**
     * What follows a setting's write into the map: the device mirrors, the colors and the listeners.
     * @param {string} key - Setting key
     * @param {*} value - The value written
     * @returns {void}
     * @private
     */
    _settingWritten(key, value) {
        if (key === RELOAD_RECOVERY_SETTING_KEY) {
            this._mirrorReloadRecoverySetting(value);
        }
        if (key === LIVE_PRICES_SETTING_KEY) {
            this._mirrorLivePricesSetting(value);
        }

        // Re-apply colors if color setting changed
        if (key === 'useOrangeAsMainColor' || key.startsWith('color_')) {
            this.applyColorSettings();
        }

        // Trigger registered callbacks for this setting
        this._notifySettingChange(key, value);
    }

    /**
     * Set several settings as one change of the player's, in one save that names them all.
     *
     * Set one by one, the first save fills every id the stored map lacks from the map in hand, which by then holds
     * the values set after it: they land as defaults filled in, and lose to any other device in a sync.
     * @param {Array<[string, *, {typed?: boolean}=]>} changes - Setting key, value and optionally `_markTyped`'s options
     * @returns {Promise<boolean>} Whether they were all stored; false with nothing changed while no map is in hand
     */
    async setSettings(changes) {
        const known = changes.filter(([key]) => this.settingsMap[key]);
        if (known.length === 0) return changes.length === 0;
        this._noteNewDay();
        for (const [key, value, options] of known) {
            this._writeSettingField(this.settingsMap[key], value);
            this._markTyped(this.settingsMap[key], options);
            if (this._heldSharedSettings) delete this._heldSharedSettings[key];
            this._markDirty(key);
        }
        const saving = this.saveSettings();
        for (const [key, value] of known) this._settingWritten(key, value);
        return (await saving) === true;
    }

    /**
     * Note on an entry that the player typed its value (true), or that it is back at the default (false). Kept on
     * the entry so it is exported, copied and synced with the value; a build that does not know it ignores it.
     * @param {Object} setting - A settings map entry
     * @param {{typed?: boolean}} [options] - Left out, the mark stays as it is
     * @private
     */
    _markTyped(setting, { typed } = {}) {
        if (typed === true) setting.typed = true;
        else if (typed === false) delete setting.typed;
    }

    /**
     * Set a setting value (for non-boolean settings, auto-saves)
     * @param {string} key - Setting key
     * @param {*} value - Setting value
     * @param {{typed?: boolean}} [options] - See `_markTyped`
     */
    setSettingValue(key, value, options) {
        if (this._deferWriteDuringReload('setSettingValue', key, value)) return;
        if (this.settingsMap[key]) {
            this._noteNewDay();
            this._writeSettingField(this.settingsMap[key], value);
            this._markTyped(this.settingsMap[key], options);
            if (this._heldSharedSettings) delete this._heldSharedSettings[key];
            this._markDirty(key);
            this.saveSettings();
            this._settingWritten(key, value);
        }
    }

    /**
     * Hold a write made while the settings map is empty.
     *
     * The map is empty only between `clearSettingsCache()` and the
     * `loadSettings()` that refills it — the character-switch window. Both
     * setters key off `settingsMap[key]`, so a write there used to fall out of
     * its `if` and vanish: nothing saved, no change callback, and a settings
     * panel left showing a state that was never recorded. Queued here instead
     * and replayed by `_flushPendingWrites()` at the end of the load, where the
     * entry exists and the normal save-and-notify path runs.
     *
     * Emptiness, not a missing key, is the test: a key the map genuinely does
     * not have (a typo, a setting dropped from the schema) must keep falling
     * through as before rather than queueing for a load that will never claim it.
     * @param {string} method - Setter to replay: 'setSetting' or 'setSettingValue'
     * @param {string} key - Setting key
     * @param {*} value - Value written
     * @returns {boolean} Whether the write was queued instead of applied
     * @private
     */
    _deferWriteDuringReload(method, key, value) {
        if (Object.keys(this.settingsMap).length > 0) return false;
        this._pendingWrites = this._pendingWrites.filter((write) => write.key !== key);
        // Stamped with whoever the write was made for. The reload window this
        // queue exists for is normally one character's own — but
        // `clearSettingsCache()` fires on `character_switching`, so the window
        // routinely spans a switch, and the load that drains the queue is then
        // the ARRIVING character's. Unstamped, a toggle flipped on the way out
        // of one character was replayed into the other's map and saved under
        // their key: a setting they never touched, changed for them, live.
        this._pendingWrites.push({ method, key, value, characterId: dataManager.getCurrentCharacterId() ?? null });
        // Queued for storage, but answered now. The read side never deferred:
        // with the map empty, getSetting answers every key from SCHEMA_DEFAULTS,
        // so a queued write left the reader on the shipped default while the
        // writer believed the value had changed — two switches on the Watchlist
        // dots saying "off" over a renderer still reading `true`, neither switch
        // able to move it. The window is meant to be short, but nothing forces
        // the load that closes it (settings-ui's destroy() clears the cache on
        // its own; a character switch that never settles leaves it cleared), so
        // read and write have to agree for as long as it lasts.
        this._pendingValues[key] = value;
        this._anySettingChangeHeld += 1;
        try {
            this._notifySettingChange(key, value);
        } finally {
            this._anySettingChangeHeld -= 1;
        }
        return true;
    }

    /**
     * Apply the writes held during the reload window, now that the map is back.
     *
     * Taken and cleared before replaying, so a setter that queues again (the
     * map is populated by now, so it should not) cannot loop.
     *
     * A key the refilled map has no entry for cannot be replayed: both setters
     * key off `settingsMap[key]` and fall out of their `if`. That is the right
     * outcome for a key the schema no longer has, but it is a write being
     * dropped after `getSetting` has been answering it since it was queued — so
     * it says so rather than going quiet, which is the whole failure mode the
     * queue exists to end.
     *
     * A sync pull's restore latch is the other way a replay cannot land. The
     * latch refuses every write to the settings store until the page reloads,
     * precisely so nothing from before the restore is put back on top of it —
     * and a write queued during the reload window is from before it. Replaying
     * it anyway changed the map, fired the change callbacks and then had the
     * save refused down in storage, leaving the running page showing a value
     * that was not stored and will not survive the reload. It is dropped here,
     * by name, instead.
     * @returns {void}
     * @private
     */
    _flushPendingWrites() {
        if (!this._pendingWrites.length) return;
        const pending = this._pendingWrites;
        this._pendingWrites = [];
        this._pendingValues = Object.create(null);
        const current = dataManager.getCurrentCharacterId() ?? null;
        const sharedIds = new Set(settingsStorage.sharedSettingIds?.() ?? []);
        for (const { method, key, value, characterId } of pending) {
            try {
                if (this._isWriteLatched(key, sharedIds)) {
                    console.warn(
                        `[Config] Held write of '${key}' dropped: a restore replaced the settings store and the ` +
                            'page has not reloaded yet. Reload and set it again.'
                    );
                    continue;
                }
                // A device-wide setting is nobody's to be dropped from: it reads the same on every character
                if (characterId !== null && characterId !== current && !sharedIds.has(key)) {
                    console.warn(
                        `[Config] Held write of '${key}' dropped: it was made on another character, ` +
                            'and replaying it here would change a setting this character never touched'
                    );
                    continue;
                }
                if (!this.settingsMap[key]) {
                    console.warn(
                        `[Config] Held write of '${key}' cannot be applied: the loaded settings have no such key`
                    );
                }
                this[method](key, value);
            } catch (error) {
                console.error(`[Config] Deferred write of '${key}' failed:`, error);
            }
        }
    }

    /**
     * Whether a restore has latched the map a write of this setting would land in: the character's own, or the
     * device-wide one for a shared id. A pull no longer latches either (`isLivePullSafeKey`), so an unrelated
     * latched settings-store key (a notice log) does not refuse a setting's write.
     * @param {string} key - Setting key
     * @param {Set<string>} sharedIds - The device-wide setting ids
     * @returns {boolean} True when the write would be refused
     * @private
     */
    _isWriteLatched(key, sharedIds) {
        if (typeof storage.isRestorePending !== 'function') return false;
        const mapKey = settingsStorage.getCharacterStorageKey?.();
        if (!mapKey) return storage.isRestorePending('settings') === true;
        if (storage.isRestorePending('settings', mapKey) === true) return true;
        return sharedIds.has(key) && storage.isRestorePending('settings', settingsStorage.SHARED_SETTINGS_KEY) === true;
    }

    /**
     * Hand a setting's new value to everyone watching that key.
     *
     * Each listener is isolated. The loop this replaces was unguarded, so one
     * feature's listener throwing took out every listener registered behind it for
     * that key, and the throw escaped `setSetting` into whichever toggle handler
     * made the change — which then did not finish either. Worst on the
     * `loadSettings` path, where the fan-out is the character-switch resync and a
     * single throw stopped the resync for every key after it. The two dispatch
     * sites in core that fan out to many subscribers (`domObserver`,
     * `webSocketHook`) already isolate each one; so does `settingsLoadedCallbacks`
     * a few lines above the first caller.
     * @param {string} key - Setting key that changed
     * @param {*} value - Its new value
     * @returns {void}
     * @private
     */
    _notifySettingChange(key, value) {
        const callbacks = this.settingChangeCallbacks[key];
        for (const cb of callbacks || []) {
            try {
                cb(value);
            } catch (error) {
                console.error(`[Config] Setting-change listener for '${key}' failed:`, error);
            }
        }

        if (this._anySettingChangeHeld > 0) return;
        for (const cb of this.anySettingChangeCallbacks) {
            try {
                cb(key, value);
            } catch (error) {
                console.error(`[Config] Any-setting-change listener failed for '${key}':`, error);
            }
        }
    }

    /**
     * Register a callback fired when any single setting is changed.
     *
     * Fires for a change made through `setSetting`/`setSettingValue` against a
     * loaded map. It does not fire for a settings load (its diff fan-out or the
     * replay of writes held while the map was empty) nor for a write held during
     * that window: those happen during a character switch or a reload, when the
     * map is being replaced wholesale and features are brought up from it anyway,
     * and a subscriber reading other keys mid-window would see schema defaults.
     * @param {Function} callback - Called with `(key, value)`
     * @returns {Function} Unregister function; safe to call more than once
     */
    onAnySettingChange(callback) {
        this.anySettingChangeCallbacks.push(callback);
        return () => {
            this.anySettingChangeCallbacks = this.anySettingChangeCallbacks.filter((cb) => cb !== callback);
        };
    }

    /**
     * Register a callback to be called when a specific setting changes.
     * Multiple callbacks per key are supported.
     *
     * Returns its own unregister function, like every other subscribe in core. A
     * feature that tears down and comes back — which is every feature, on every
     * character switch — otherwise has to remember both the key and the exact
     * callback reference to call `offSettingChange` with, and a caller that
     * assumed this shape (custom-tabs-ui pushes the return value onto its
     * teardown list, where `undefined` is silently skipped) accumulated a fresh
     * pair of listeners per switch, each firing into a torn-down panel.
     * @param {string} key - Setting key to watch
     * @param {Function} callback - Callback function to call when setting changes
     * @returns {Function} Unregister function; safe to call more than once
     */
    onSettingChange(key, callback) {
        if (!this.settingChangeCallbacks[key]) {
            this.settingChangeCallbacks[key] = [];
        }
        this.settingChangeCallbacks[key].push(callback);
        return () => this.offSettingChange(key, callback);
    }

    /**
     * Unregister a specific callback for a setting change
     * @param {string} key - Setting key to stop watching
     * @param {Function} callback - The exact callback reference to remove
     */
    offSettingChange(key, callback) {
        if (this.settingChangeCallbacks[key]) {
            this.settingChangeCallbacks[key] = this.settingChangeCallbacks[key].filter((cb) => cb !== callback);
        }
    }

    /**
     * Register a callback fired every time loadSettings() repopulates the map —
     * including a character switch, where per-key change callbacks are skipped
     * because the previous map was empty. For persistent features that never
     * re-initialize and so need to resync their UI to the new character's values.
     * @param {Function} callback - Called with no arguments after settings load
     * @returns {Function} Unregister function; safe to call more than once
     */
    onSettingsLoaded(callback) {
        this.settingsLoadedCallbacks.push(callback);
        return () => this.offSettingsLoaded(callback);
    }

    /**
     * Unregister a settings-loaded callback.
     * @param {Function} callback - The exact callback reference to remove
     */
    offSettingsLoaded(callback) {
        this.settingsLoadedCallbacks = this.settingsLoadedCallbacks.filter((cb) => cb !== callback);
    }

    /**
     * Toggle a setting (auto-saves)
     * @param {string} key - Setting key
     * @returns {boolean} New value
     */
    toggleSetting(key) {
        const newValue = !this.getSetting(key);
        this.setSetting(key, newValue);
        return newValue;
    }

    /**
     * Get all settings as an array (useful for UI)
     * @returns {Array} Array of setting objects
     */
    getAllSettings() {
        return Object.values(this.settingsMap);
    }

    /**
     * Reset all settings to defaults
     */
    async resetToDefaults() {
        this.settingsMap = settingsStorage.buildDefaults();
        this._heldSharedSettings = null;
        this._sharedSettingsKnown = true;
        // Says so explicitly: this map is not a snapshot with a few edits on it,
        // it is every setting deliberately put back to its default, so it must
        // land whole rather than through the dirty-key merge. Anything the dirty
        // set was holding is now moot — the reset covers those ids too.
        this._dirtyKeys = new Set();
        await settingsStorage.saveSettings(this.settingsMap, settingsStorage.SAVE_ALL_KEYS);
        // The reload-recovery copy is read before settings load, and in the very case it exists for
        // (the character data was missed) they never do, so a stale one would outlive the reset
        this._mirrorReloadRecoverySetting(this.getSetting(RELOAD_RECOVERY_SETTING_KEY));
        // The device copy decides on every load, so a reset that left it behind would flip the
        // switch back on at the next reload
        this._mirrorLivePricesSetting(this.getSetting(LIVE_PRICES_SETTING_KEY));
        this.applyColorSettings();
    }

    /**
     * Copy this character's settings onto other characters, each of whose settings are kept in its history first.
     * @param {string[]} [targetIds] - Who receives them; every other known character when omitted
     * @param {Iterable<string>} [modeManagedIds] - See `settingsStorage.syncSettingsToAllCharacters`
     * @param {{goOnWithout?: (ids: string[]) => Promise<boolean>}} [options] - Asked, before anything is written, when
     *   no copy could be kept for these characters; without it the answer is no
     * @returns {Promise<{success: boolean, count: number, cancelled?: boolean, error?: string}>} Result object
     */
    async syncSettingsToAllCharacters(targetIds, modeManagedIds, { goOnWithout } = {}) {
        // The map in hand is not this character's settings, or holds defaults for the device-wide ones
        const notInHand = () => this.isSettingsReloading() || this.isHoldingSharedSettings();
        const loading = { success: false, count: 0, error: 'Settings are still loading. Try again in a moment.' };
        if (notInHand()) return loading;
        /** Character → its copy */
        const copies = new Map();
        let timeouts;
        try {
            const characterId = dataManager.getCurrentCharacterId();
            if (!characterId) {
                return { success: false, count: 0, error: 'No character ID available' };
            }
            settingsStorage.setCharacterId(characterId, dataManager.getCurrentCharacterName());
            const listed = targetIds ?? (await settingsStorage.getKnownCharacters()).map((character) => character.id);
            const unkept = [];
            for (const id of new Set(listed.map(String))) {
                if (id === String(characterId)) continue;
                const now = await settingsStorage.readStoredSettings(id);
                // Nothing stored means nothing to come back to
                const token = now?.storedIds
                    ? await settingsHistory.saveBefore(
                          id,
                          'copy',
                          valuesOf((setting) => now.map[setting])
                      )
                    : null;
                if (token) copies.set(id, token);
                else if (!now || now.storedIds) unkept.push(id);
            }
            if (unkept.length > 0 && !(await goOnWithout?.(unkept))) {
                return {
                    success: false,
                    count: 0,
                    cancelled: Boolean(goOnWithout),
                    error: 'A copy of the settings being replaced could not be saved first.',
                };
            }
            // The storage below copies from whoever is current by then
            if (dataManager.getCurrentCharacterId() !== characterId) {
                return { success: false, count: 0, error: 'The character changed.' };
            }
            if (notInHand()) return loading;
            timeouts = storage.writeTimeoutCount?.();
            const syncedCount = await settingsStorage.syncSettingsToAllCharacters(
                this.settingsMap,
                targetIds,
                modeManagedIds
            );
            return { success: true, count: syncedCount };
        } catch (error) {
            console.error('[Config] Failed to sync settings:', error);
            return { success: false, count: 0, error: error.message };
        } finally {
            for (const [id, token] of copies) await this.settleBefore(id, token, { timeouts, replaced: true });
        }
    }

    /**
     * Copy another character's settings onto the current one and apply them live.
     * @param {string} sourceId - The character to copy from
     * @returns {Promise<{success: boolean, error?: string}>}
     */
    async copySettingsFromCharacter(sourceId, modeManagedIds, ownValues) {
        try {
            const characterId = dataManager.getCurrentCharacterId();
            if (!characterId) {
                return { success: false, error: 'No character ID available' };
            }
            settingsStorage.setCharacterId(characterId, dataManager.getCurrentCharacterName());
            this._noteNewDay();
            const now = await this.readStoredSettings();
            // Nothing stored means nothing to come back to
            const before = now?.storedIds
                ? await settingsHistory.saveBefore(
                      characterId,
                      'copy',
                      valuesOf((id) => now.map[id])
                  )
                : null;
            // The storage below answers to whoever is current by then
            if (dataManager.getCurrentCharacterId() !== characterId) {
                await this.settleBefore(characterId, before);
                return { success: false, error: 'The character changed' };
            }
            if (!now || (now.storedIds && !before)) {
                return {
                    success: false,
                    error:
                        'Nothing was copied: a copy of this character’s current settings could not be saved first. ' +
                        'Reload the page and try again.',
                    notKept: true,
                };
            }
            const timeouts = storage.writeTimeoutCount?.();
            let copied = false;
            try {
                copied = await settingsStorage.copySettingsFromCharacter(sourceId, modeManagedIds, ownValues);
            } finally {
                if (!copied) await this.settleBefore(characterId, before, { timeouts, replaced: true });
            }
            if (copied) {
                // Before the load, which would take settings the other map lacks for removed by another script
                await settingsHistory.commitBefore(characterId, before, { replaced: true });
                await this.loadSettings();
                this.applyColorSettings();
            }
            return { success: copied };
        } catch (error) {
            console.error('[Config] Failed to copy settings from character:', error);
            return { success: false, error: error.message };
        }
    }

    /**
     * The other characters that have settings worth copying from.
     * @returns {Promise<Array<{id: string, name: string}>>}
     */
    async charactersWithSettings() {
        try {
            return await settingsStorage.charactersWithSettings();
        } catch (error) {
            console.error('[Config] Failed to list characters with settings:', error);
            return [];
        }
    }

    /**
     * Get list of known characters as [{id, name}] objects.
     * @returns {Promise<Array<{id: string, name: string}>>}
     */
    async getKnownCharacters() {
        try {
            return await settingsStorage.getKnownCharacters();
        } catch (error) {
            console.error('[Config] Failed to get known characters:', error);
            return [];
        }
    }

    /**
     * Take a character off the known-characters roster; its saved settings are kept.
     * @param {string} characterId - The character to remove
     * @returns {Promise<boolean>} Whether an entry was removed
     */
    async removeKnownCharacter(characterId) {
        try {
            return await settingsStorage.removeKnownCharacter(characterId);
        } catch (error) {
            console.error('[Config] Failed to remove character:', error);
            return false;
        }
    }

    /**
     * Get number of known characters (including current)
     * @returns {Promise<number>} Number of characters
     */
    async getKnownCharacterCount() {
        try {
            const knownCharacters = await settingsStorage.getKnownCharacters();
            return knownCharacters.length;
        } catch (error) {
            console.error('[Config] Failed to get character count:', error);
            return 0;
        }
    }

    /**
     * Apply color settings to color constants
     */
    applyColorSettings() {
        // Apply extended color palette from settings
        this.COLOR_PROFIT = this.getSettingValue('color_profit', '#10b981');
        this.COLOR_LOSS = this.getSettingValue('color_loss', '#f87171');
        this.COLOR_WARNING = this.getSettingValue('color_warning', '#ffa500');
        this.COLOR_INFO = this.getSettingValue('color_info', '#60a5fa');
        this.COLOR_ESSENCE = this.getSettingValue('color_essence', '#c084fc');
        this.COLOR_TOOLTIP_PROFIT = this.getSettingValue('color_tooltip_profit', '#047857');
        this.COLOR_TOOLTIP_LOSS = this.getSettingValue('color_tooltip_loss', '#dc2626');
        this.COLOR_TOOLTIP_INFO = this.getSettingValue('color_tooltip_info', '#2563eb');
        this.COLOR_TOOLTIP_WARNING = this.getSettingValue('color_tooltip_warning', '#ea580c');
        this.COLOR_TEXT_PRIMARY = this.getSettingValue('color_text_primary', '#ffffff');
        this.COLOR_TEXT_SECONDARY = this.getSettingValue('color_text_secondary', '#888888');
        this.COLOR_BORDER = this.getSettingValue('color_border', '#444444');
        this.COLOR_GOLD = this.getSettingValue('color_gold', '#ffa500');
        this.COLOR_MIRROR = this.getSettingValue('color_mirror', '#ffd700');
        this.COLOR_LISTING_PRICE_1M = this.getSettingValue('color_listing_price_1m', '#ffd700');
        this.COLOR_LISTING_PRICE_100K = this.getSettingValue('color_listing_price_100k', '#22c55e');
        this.COLOR_LISTING_PRICE_10K = this.getSettingValue('color_listing_price_10k', '#ffffff');
        this.COLOR_LISTING_PRICE_LOW = this.getSettingValue('color_listing_price_low', '#888888');
        this.COLOR_ACCENT = this.getSettingValue('color_accent', '#22c55e');
        this.COLOR_REMAINING_XP = this.getSettingValue('color_remaining_xp', '#FFFFFF');
        this.COLOR_XP_RATE = this.getSettingValue('color_xp_rate', '#ffffff');
        this.COLOR_HOURS_TO_LEVEL = this.getSettingValue('color_hours_to_level', '#ffffff');
        this.COLOR_INV_COUNT = this.getSettingValue('color_inv_count', '#ffffff');
        this.COLOR_INVBADGE_ASK = this.getSettingValue('color_invBadge_ask', '#047857');
        this.COLOR_INVBADGE_BID = this.getSettingValue('color_invBadge_bid', '#60a5fa');
        this.COLOR_TRANSMUTE = this.getSettingValue('color_transmute', '#ffffff');

        // Set legacy SCRIPT_COLOR_MAIN to accent color
        this.SCRIPT_COLOR_MAIN = this.COLOR_ACCENT;
        this.SCRIPT_COLOR_TOOLTIP = this.COLOR_ACCENT; // Keep tooltip same as main
    }

    /**
     * Check if a feature is enabled
     * Uses legacy settingKey if available, otherwise uses feature.enabled
     *
     * A key the legacy `features` map has never heard of used to answer `true`
     * unconditionally, and the feature registry gates every registered feature
     * through here. Most registry keys are not in that map — they are schema
     * settings with a checkbox in the settings panel — so for eight of them
     * (`goalPlanner`, `damageTracker`, `damageTakenTracker`,
     * `taskInventoryHighlighter`, `sessionBriefing`, `ironCowFarm`,
     * `overlayTabButton`, `labyrinthMonsterStatCheck`) the checkbox did nothing
     * at all: nothing else read the key, so the feature started whatever the
     * player had chosen. The schema is the honest answer for any key it names,
     * and `getSetting` already falls back to the schema default for a setting
     * whose stored value has not loaded yet. A key in neither the map nor the
     * schema keeps the old permissive answer — it is a registry key with no
     * switch behind it, like the DOM canaries — but says so once, so a key that
     * loses its setting is findable rather than silently always-on.
     * @param {string} featureKey - Feature key (e.g., 'tooltipPrices')
     * @returns {boolean} Whether feature is enabled
     */
    isFeatureEnabled(featureKey) {
        const feature = this.features?.[featureKey];
        if (!feature) {
            if (Object.hasOwn(SCHEMA_DEFAULTS, featureKey)) {
                return Boolean(this.getSetting(featureKey, SCHEMA_DEFAULTS[featureKey]));
            }
            this._noteUnswitchedFeatureKey(featureKey);
            return true; // No switch anywhere: enabled, as before
        }

        // Check legacy setting first (for backward compatibility)
        if (feature.settingKey && this.settingsMap[feature.settingKey]) {
            return this.settingsMap[feature.settingKey].isTrue ?? true;
        }

        // Otherwise use feature.enabled
        return feature.enabled ?? true;
    }

    /**
     * Say — once per key, at debug level — that a feature key answered `true`
     * only because nothing anywhere can switch it off.
     *
     * Most such keys are deliberate (the DOM canaries, and features whose
     * switch is a sub-setting checked inside the module). The one that matters
     * is a key that used to have a setting and lost it in a rename: that used
     * to be invisible, and is now one filtered console line away.
     *
     * Startup asks about ~50 of the deliberate ones, and Firefox shows debug
     * lines by default, so the keys are gathered and reported together as one
     * line a moment after the last new one arrives, not one line apiece.
     * @param {string} featureKey - The key with no switch behind it
     * @returns {void}
     * @private
     */
    _noteUnswitchedFeatureKey(featureKey) {
        this._unswitchedFeatureKeys ??= new Set();
        if (this._unswitchedFeatureKeys.has(featureKey)) return;
        this._unswitchedFeatureKeys.add(featureKey);
        this._pendingUnswitchedKeys ??= [];
        this._pendingUnswitchedKeys.push(featureKey);
        clearTimeout(this._unswitchedReportTimer);
        this._unswitchedReportTimer = setTimeout(() => {
            const keys = this._pendingUnswitchedKeys || [];
            this._pendingUnswitchedKeys = [];
            this._unswitchedReportTimer = null;
            if (keys.length === 0) return;
            console.debug(
                `[Config] ${keys.length} feature key(s) are in neither the features map nor the settings schema — ` +
                    `treating them as enabled: ${keys.join(', ')}`
            );
        }, 3000);
    }

    /**
     * Enable or disable a feature
     * @param {string} featureKey - Feature key
     * @param {boolean} enabled - Enable state
     */
    async setFeatureEnabled(featureKey, enabled) {
        const feature = this.features?.[featureKey];
        if (!feature) {
            console.warn(`Feature '${featureKey}' not found`);
            return;
        }

        // Update legacy setting if it exists
        if (feature.settingKey && this.settingsMap[feature.settingKey]) {
            this.settingsMap[feature.settingKey].isTrue = enabled;
            this._markDirty(feature.settingKey);
        }

        // Update feature registry
        feature.enabled = enabled;

        await this.saveSettings();
    }

    /**
     * Toggle a feature
     * @param {string} featureKey - Feature key
     * @returns {boolean} New enabled state
     */
    async toggleFeature(featureKey) {
        const current = this.isFeatureEnabled(featureKey);
        await this.setFeatureEnabled(featureKey, !current);
        return !current;
    }

    /**
     * Get all features grouped by category
     * @returns {Object} Features grouped by category
     */
    getFeaturesByCategory() {
        const grouped = {};

        for (const [key, feature] of Object.entries(this.features)) {
            const category = feature.category || 'Other';
            if (!grouped[category]) {
                grouped[category] = [];
            }
            grouped[category].push({
                key,
                name: feature.name,
                description: feature.description,
                enabled: this.isFeatureEnabled(key),
            });
        }

        return grouped;
    }

    /**
     * Get all feature keys
     * @returns {string[]} Array of feature keys
     */
    getFeatureKeys() {
        return Object.keys(this.features || {});
    }

    /**
     * Get feature info
     * @param {string} featureKey - Feature key
     * @returns {Object|null} Feature info with current enabled state
     */
    getFeatureInfo(featureKey) {
        const feature = this.features?.[featureKey];
        if (!feature) {
            return null;
        }

        return {
            key: featureKey,
            name: feature.name,
            category: feature.category,
            description: feature.description,
            enabled: this.isFeatureEnabled(featureKey),
        };
    }
}

const config = new Config();

export default config;
