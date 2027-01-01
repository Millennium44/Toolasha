/**
 * Setting presets — a whole configuration in one button.
 *
 * Toolasha ships several hundred switches. Somebody who has just installed it,
 * or who plays one part of the game and not the others, does not want to make
 * several hundred decisions before the script is useful; they want to say
 * "I fight things" and have the market machinery stay out of their way. A
 * preset is that sentence, written as data.
 *
 * ## Why only checkboxes
 *
 * A preset says which *features* are on. It deliberately does not touch
 * numbers, dropdowns, colors or the enhancement-simulator gear table: those
 * are tunings a person arrived at deliberately, and a bundle that reset a
 * carefully entered enhancing level because you clicked "Combat" would be a
 * trap. This is the same set of settings `All Off` writes, and the snapshot the
 * two share means `Restore` undoes either one.
 *
 * ## Why "Defaults" is the schema defaults, not every switch true
 *
 * Several switches are hides and warnings that start off on purpose, and
 * turning them all on would be a configuration nobody has ever run. "Defaults"
 * means the way the script behaves out of the box, which is what a person
 * dismissing the first-run question is asking to keep.
 */

import config from '../../core/config.js';
import { IRON_COW_ENABLED_SETTING, IRON_COW_RELEASED } from './iron-cow-mode.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { settingsGroups } from '../../core/settings-schema.js';

const SNAPSHOT_KEY_PREFIX = 'toolasha_allOffSnapshot';
/** Field in the snapshot record holding the switches the last bulk write left (never a setting id) */
const BULK_AFTER_FIELD = '__after';
/** Field naming which save wrote the copy, so a later after-record (any tab) can tell it was replaced or cleared */
const BULK_ID_FIELD = '__id';

/** Field of the saved copy listing the ids the player had typed (`entry.typed`). Older builds skip it as unknown */
const BULK_TYPED_FIELD = '__typed';

/**
 * Marks a copy whose values for the settings Iron Cow Mode released are the player's own. One without it may be from a
 * build that forced them off. An older build reads it as an unknown setting id and skips it.
 */
const BULK_OWN_FIELD = '__own';

/**
 * Settings a bulk write must never touch.
 *
 * Iron Cow mode is a mode, not a feature: it owns its own snapshot of every
 * market setting, and a preset flipping it would either strand that snapshot or
 * force-disable half of what the preset just enabled.
 *
 * `sync_splitGist` is chosen only by hand (settings-storage `CHOSEN_BY_HAND_ONLY`): a value written through
 * `config.setSetting` is stamped as the player's choice, and chosen on it writes the split layout over any gist,
 * locking out every device on a build older than 3.97.0. Defaults (which writes every schema default), All Off and
 * Restore all went through that path, so Defaults turned it on as a choice for an existing player kept off.
 */
export const PRESET_EXCLUDED_IDS = new Set(['ironCow_enabled', 'sync_splitGist', 'whatsNew_newDefaultsOff']);

/**
 * Whether a bulk write (preset, Defaults, All Off, Restore) must leave this setting alone: a mode, "New settings
 * start turned off", or any setting the schema hides (`hidden` is already evaluated for this host at schema build).
 * @param {string} id
 * @param {Object} [definition] - The schema definition, when the caller has it
 * @returns {boolean}
 */
function isBulkExcluded(id, definition) {
    return PRESET_EXCLUDED_IDS.has(id) || Boolean(definition?.hidden);
}

/** @returns {Set<string>} Ids of settings the schema hides on this host */
function hiddenSettingIds(groups = settingsGroups) {
    const ids = new Set();
    for (const group of Object.values(groups)) {
        for (const [id, definition] of Object.entries(group.settings)) {
            if (definition.hidden) ids.add(id);
        }
    }
    return ids;
}

/** @param {string[]} ids
 * @returns {string[]} */
function unique(ids) {
    return [...new Set(ids)];
}

/**
 * Core quality-of-life: the things that make the game easier to read without
 * calculating a price, simulating a fight or tracking a history.
 */
const ESSENTIALS = [
    // General
    'whatsNew_showPopup',
    'chatCommands',
    'chat_mentionTracker',
    'chat_partyBadgeSplit',
    'chat_profileLink',
    'chat_calculator',
    'profileGuildBackButton',
    'chatHistoryExtender',
    'altClickNavigation',
    'inventoryDoubleClickMarket',
    'collectionNavigation',
    // Action bar
    'actionBar_enabled',
    'actionBar_showQueueCount',
    'actionBar_showActionDuration',
    'actionBar_showRecycleTime',
    // Skill page & tiles
    'actionPanel_showFilter',
    'actionPanel_showSort',
    'actionPanel_showExpPerHour_gathering',
    'actionPanel_showExpPerHour_production',
    'inventoryCountDisplay',
    'actions_pinnedPage',
    // Action panel
    'actionPanel_totalTime_quickInputs',
    'actionPanel_outputTotals',
    'actionPanel_maxProduceable',
    'actionPanel_showLevelProgress',
    'actionPanel_showSpeedTime',
    'requiredMaterials',
    'actionPanel_enhanceMatLimitProtections',
    'market_refinedVersionToggle',
    'market_backButton',
    'market_navShortLabels',
    'market_listingPins',
    'enhanceSim_expectedActionsButton',
    'actionQueue',
    'craftPlanner',
    'actionQueue_compactRows',
    // Tooltips that describe the item rather than price it
    'showConsumTips',
    'itemTooltip_gathering',
    'itemTooltip_gatheringRareDrops',
    'itemTooltip_abilityStatus',
    // Inventory
    'invSort',
    'autoAllButton',
    'autoAllButton_excludeSeals',
    'inventoryTabs',
    'inventoryTabs_showUnorganized',
    'inventoryTabs_alchemyQueueRepeat',
    'inventoryTabs_topTabPriority',
    // Skills
    'xpTracker',
    'xpTracker_timeTillLevel',
    'skillRemainingXP',
    'skillRemainingXP_blackBorder',
    'skillbook',
    'drinkTimer',
    // UI
    'overlayPanel',
    'overlayTabButton',
    'draggableModals',
    'orderFormTopRow',
    'ui_externalLinks',
    'panelSizeMemory',
    'tabReorder',
    'expPercentage',
    'combatLevelProgress',
    'itemIconLevel',
    'showsKeyInfoInIcon',
    'mapIndex',
    'loadoutEnhancementDisplay',
    // Tasks — reading the board, not valuing it
    'taskMapIndex',
    'taskIcons',
    'taskQueuedIndicator',
    'taskMaterialsIndicator',
    'taskGoMerge',
    // Collections
    'collectionFilters',
    'collectionFavorites',
    'collectionFavoritesSection',
    'collectionFilters_skillingBadges',
    // Things that read the game rather than price it
    'chat_popOut',
    'tokenShopShortcuts',
    'characterSelect_activityStatus',
    'actionBar_showActionsPerHour',
    'shop_maxBuyButton',
    'invSort_collapseAll',
    'inventoryTabs_iconRowTab',
    'inventoryTooltipBeside',
    'itemTooltip_wheelScroll',
    'itemTooltip_loadoutMarks',
    'abilityTooltip_effectiveTiming',
    'enhancementItemPins',
    'actionPanelLayout',
    'alchemyItemPins',
    'alchemyItemSort',
    'alchemyCatalystMark',
    'alchemyItemDimming',
    'simulateScrollEffects',
    // Tasks
    'taskSpeedBreakdown',
    'taskSorter',
    'taskInventoryHighlighter',
    'taskStatistics',
    'taskClaimCollector',
    'taskRerollProtection',
    // Highlights tasks you marked for reroll; it never rerolls anything itself
    'taskAutoReroll',
    // Account-wide helpers
    'equipmentMismatchWarning',
    'accountView',
    'sessionBriefing',
    'commandPalette',
    'commandPaletteNavEntry',
    'commandPaletteSettingsButton',
    'leaderboardXPTracker',
    'leaderboardXPDisplay',
];

/** Everything the combat side of the game wants, on top of the essentials. */
const COMBAT_EXTRAS = [
    'patchChanges',
    'damageTracker',
    'damageTakenTracker',
    'combatScore',
    'combatStats',
    'combatBattleCounter',
    'combatBossEta',
    'combatSummary',
    'combatDropLuck',
    'combatDps',
    'abilitiesTriggers',
    'abilities_dictionaryButton',
    'characterCard',
    'characterCard_extraAuras',
    'loadoutSnapshot',
    'manaTracker',
    'lootLogStats',
    'lootLogHistory',
    'lootLogUnsavedCount',
    'treasureTracker',
    'treasureTracker_popup',
    'watchlist',
    'watchlist_inventoryDots',
    'dungeonTracker',
    'dungeonTrackerUI',
    'dungeonTrackerChatAnnotations',
    'labyrinthTracker',
    'labyrinthClearRate',
    'labyrinthLiveProgress',
    'labyrinthRoomLogs',
    // Simulators
    'combatSim',
    'labSim',
    // The queue's own simulator button: it needs combatSim, so it belongs with the simulators
    // rather than with the queue's reading settings in ESSENTIALS
    'actionQueue_zoneSimButton',
    'combatSim_sharedSeed',
    'combatSim_resumeUpgradeAnalysis',
    'combatSim_stopClearLosers',
    'labSim_keepReplacedGear',
    // Fight and party tools
    'combatSessionRestore',
    'partyLint_live',
    'replayCheck',
    'combatProfileButton',
    'combatDeathRecap',
    'combatPartyScrollBadges',
    'combatPlayerColors',
    'combatDpsGraph',
    'combatMeterHistory',
    'combatClassOverride',
    'dungeonPace',
    'dungeonKeyRunway',
    'combatSim_partyFinder',
    'combatSim_bestZone',
    'combatSim_bestiary',
    'eliteAchievementReminder',
    'taskCombatEstimate',
    // Labyrinth
    'labyrinthRunLedger',
    'labyrinthTorchWarning',
    'labyrinthPathStepper',
    'labyrinthGridScaleControl',
    'labyrinthBeaconPathFirst',
    'labyrinthRoomDistribution',
    'labyrinthAutoPath',
    'labyrinthAutoPathOnReveal',
    'labyrinthBeaconDots',
    // Buttons that open the marketplace for a combat player's supplies (Market has them too)
    'combatBuySuppliesButton',
    'labyrinthMissingSuppliesButton',
    'chestKeyMarketButton',
];

/** Everything that needs a price to be worth anything. */
const MARKET_EXTRAS = [
    // Marketplace screen
    'sellQueue',
    'networkAlert',
    'marketFilter',
    'marketSort',
    'fillMarketOrderPrice',
    'market_autoClickMax',
    'market_quickInputButtons',
    'market_multiplierButtons',
    'market_showOwnedInBuyModal',
    'market_instantOrderGap',
    'market_priceSlipCheck',
    'market_marketplaceShortcuts',
    'market_visibleItemCount',
    'market_visibleItemCountIncludeEquipped',
    'market_showListingPrices',
    'market_listingRefreshNavigator',
    'market_tradeHistory',
    'market_showOrderTotals',
    'market_showHistoryViewer',
    'market_showPhiloCalculator',
    'market_showQueueLength',
    'market_showQueueFillTime',
    // Pricing & profit
    'profitCalc_craftUpgradeItems',
    'actionPanel_showPricingMode',
    'actionPanel_showCraftToggle',
    'actionPanel_showProfitPerHour_gathering',
    'actionPanel_showProfitPerHour_production',
    'actionPanel_showProfitDetail',
    'actionPanel_foragingTotal',
    'actionQueue_showValue',
    // Priced tooltips
    'itemTooltip_prices',
    'itemTooltip_artisanPrices',
    'itemTooltip_profit',
    'itemTooltip_expectedValue',
    'expectedValue_respectPricingMode',
    'expectedValue_includeCowbells',
    'itemTooltip_enhancementPath',
    'dungeonTokenTooltips',
    'dungeonShopPlanner',
    'itemDictionary_transmuteRates',
    'itemDictionary_transmuteIncludeBaseRate',
    // Inventory value & net worth
    'networth',
    'networth_highEnhancementUseCost',
    'networth_includeTaskTokens',
    'networth_includeGuildCredits',
    'networth_historyChart',
    'invWorth',
    'invCategoryTotals',
    // Alchemy & crafting economics
    'alchemy_profitDisplay',
    'alchemy_retransmute',
    'alchemy_bestItems',
    'alchemy_openBestAction',
    'alchemy_transmuteHistory',
    'alchemy_coinifyHistory',
    'alchemy_decomposeHistory',
    'alchemy_actionProtection',
    'alchemyLossCheck',
    'actions_missingMaterialsButton',
    'enhanceSim_planBestProtection',
    'actions_budgetCalculator',
    'actions_costSummary',
    'actionPanel_bestCraftingPlan',
    // Tasks, valued
    'taskProfitCalculator',
    'taskEfficiencyRating',
    // Guild economy
    'guildCreditValue',
    'guildCreditExchangeAdvisor',
    // Prices and values
    'houseUpgradeCosts',
    'skillingOptimizer',
    'chestKeyMarketButton',
    'combatBuySuppliesButton',
    'skillingBuySuppliesButton',
    'labyrinthMissingSuppliesButton',
    'labyrinthShopPrices',
    'market_raiseBuyPriceToCoverQuantity',
    'market_itemHop',
    'market_collectableListingsToTop',
    'market_tradeLedger',
    'market_itemFinder',
    'patchChanges',
    'market_staleCapital',
    'market_overbidPanel',
    'market_depthCapEnabled',
    'market_enhanceProfitPerHour',
    'market_enhanceProfitAllLevels',
    'profitCalc_liquidityCap',
    'profitCalc_liquidityCapBuying',
    'offlineProgressEconomics',
    'networth_abilityBooksAsInventory',
    'networth_goldSources',
    'scrollPlanner',
    'skillTiles_simulatedScrolls',
    'consumables_idleLoadoutPlan',
    'market_consumableBuyOpenRecommended',
    'teaRecommendation_xpFloor',
    'alchemy_catalystWhatIf',
    'alchemy_bestItems_shopPrices',
    'alchemy_bestItems_volumeCap',
    'actions_arbitrageBoard',
    'actions_craftEnhance',
    'itemTooltip_ownUseCompare',
    'itemTooltip_heldCraftCompare',
    'itemTooltip_multiActionProfit',
    'itemTooltip_alchemyInsteadOfSelling',
    'itemTooltip_craftInsteadOfSelling',
    'inventory_transmuteDots',
    'inventory_craftDots',
    'dungeonTokenTooltips_crafts',
    'shopTokenValues',
    'upgradeAdvisor_compareRoutes',
    'enhanceSim',
    'enhanceSim_baseItemCraftingCost',
    'enhanceSim_protectionMarketplaceButton',
    'enhanceSim_achievement',
    'enhanceSim_blessedTea',
    'enhancementXPH',
    'goalPlanner',
    'insights_calibration',
    'insights_calibrationBadges',
    'taskRerollTracker',
    'taskRerollSpendBadge',
    'achievementFinisher',
    'lootLogDropLuck',
    // Values shown by trackers that Combat also carries
    'lootLogStats',
    'treasureTracker',
    'treasureTracker_popup',
    'watchlist',
    'watchlist_inventoryDots',
];

/**
 * Guild play: the guild panels and trials. Priced guild items (credit value, exchange advisor) are here because
 * a guild player who spends credits needs the prices; Guild is meant to be combined with Market or Combat.
 */
const GUILD_EXTRAS = [
    'guildXPTracker',
    'guildXPDisplay',
    'guildIdleDisplay',
    'guildIdleWeek',
    'guildTrialSignupDisplay',
    'guildTrialsInfo',
    'guildTrialTracking',
    'guildTrialBossDebuffs',
    'guildTrialPackUnits',
    'guildTrialAutoRecord',
    'guildMembersShowGameMode',
    'guildMembersShowJoined',
    'guildMembersShowLastXPH',
    'guildMembersShowLastDayXPH',
    'guildShrineUpgradePlanner',
    'guildTrialLedger',
    'guildRoster',
    'guildCreditValue',
    'guildCreditExchangeAdvisor',
];

/**
 * Visible switches that ship on and are in no preset, each with the reason. A new default-on switch must go in a
 * preset list or here: `setting-presets.test.js` fails otherwise, because a preset switches off everything it does
 * not list. Default-off switches need no entry (a preset leaves them off, which is what they ship as).
 *
 * @type {Object<string, string>}
 */
export const LEFT_OUT = {
    actions_missingMaterialsButton_countOrders: 'how a player shops around their own orders; a preset leaves it',
    inventory_queueDots: 'marks icons, so off until the player asks for it; no preset turns it on',
    ironCowFarm: 'a mode helper for Iron Cow; a preset must not decide it',
    notifications_trialGearGuard: 'needs TrialMaxxing, which the player may not run; a preset leaves it as it is',
    notifications_trialSignup: 'needs TrialMaxxing, which the player may not run; a preset leaves it as it is',
    notifications_communityBuff_experience: 'child of a default-off parent (community buff notices)',
    notifications_communityBuff_gatheringQuantity: 'child of a default-off parent (community buff notices)',
    notifications_communityBuff_productionEfficiency: 'child of a default-off parent (community buff notices)',
    notifications_communityBuff_enhancingSpeed: 'child of a default-off parent (community buff notices)',
    notifications_communityBuff_combatDropQuantity: 'child of a default-off parent (community buff notices)',
    market_historyBaseValue: 'child of the default-off price history panel (third-party opt-in)',
    market_volumeStats:
        'child of the default-off price history panel, which calls a third-party server and so needs its own opt-in',
    enhancementTracker_autoCombine: 'child of the default-off Enhancement Tracker',
    enhancementTracker_showOnlyOnEnhancingScreen: 'child of the default-off Enhancement Tracker',
    tasks_rerollWalkTrashAtLimit: 'child of the default-off reroll walk',
    combatDpsHitTape: 'child of the default-off per-player damage panel',
    combatUnitBuffBars_showAuras: 'child of the default-off buff bars',
    itemTooltip_craftCostSubMaterials: 'child of the default-off detailed profit table',
    market_bulkSellVendorCheck: 'child of the default-off Bulk Sell Assistant',
    market_bulkSellHoldFavorites: 'child of the default-off Bulk Sell Assistant',
    market_bulkSellTransmuteHint: 'child of the default-off Bulk Sell Assistant',
    skillingOptimizer_talismans: 'needs talismans the player may not have; a preset leaves it as it is',
    combatSim_talismanLineRanking: 'needs talismans the player may not have; a preset leaves it as it is',
    talismanTooltip: 'needs talismans the player may not have; a preset leaves it as it is',
    talismanWindowValues: 'needs talismans the player may not have; a preset leaves it as it is',
    talismanRollButtonNames: 'needs talismans the player may not have; a preset leaves it as it is',
    talismanRerollAdvisor: 'needs talismans the player may not have; a preset leaves it as it is',
    loadoutTalismanCheck: 'needs talismans the player may not have; a preset leaves it as it is',
    guildTrialTmAbilities: 'needs TrialMaxxing, which the player may not have; a preset leaves it as it is',
    guildTrialBestLoadout: 'needs TrialMaxxing, which the player may not have; a preset leaves it as it is',
    loadoutGearWarning: 'needs saved loadout snapshots, which Essentials does not turn on; a preset leaves it',
};

/** Presets that can be ticked together. Essentials is always the base of a combined apply. */
export const COMBINABLE_PRESET_IDS = ['combat', 'market', 'guild'];

/** The preset picked when somebody dismisses the question rather than answering it. */
export const DEFAULT_PRESET_ID = 'everything';

/**
 * The bundles, in the order they are offered.
 *
 * A preset either lists the settings it wants on — everything else goes off —
 * or sets `useDefaults`, meaning every switch returns to what the schema ships.
 *
 * @type {Array<{id: string, label: string, description: string, settings?: string[], useDefaults?: boolean}>}
 */
export const SETTING_PRESETS = [
    {
        id: 'essentials',
        label: 'Essentials',
        description:
            'Core quality of life only — action timers, XP rates, inventory sorting, tooltips that describe items. ' +
            'No market prices or fight simulators. The base of every combination.',
        settings: ESSENTIALS,
    },
    {
        id: 'combat',
        label: 'Combat',
        description:
            'The essentials plus the combat side: damage and drop tracking, dungeon and labyrinth tools, and the ' +
            'simulators, with the price-based loot trackers and supply buy buttons. Other market tools, guild and ' +
            'everything else are switched off unless you tick them too.',
        settings: unique([...ESSENTIALS, ...COMBAT_EXTRAS]),
    },
    {
        id: 'market',
        label: 'Market & trading',
        description:
            'The essentials plus everything that needs a price: profit calculators, listing tools, net worth, ' +
            'crafting economics. Combat, guild and everything else is switched off unless you tick it too.',
        settings: unique([...ESSENTIALS, ...MARKET_EXTRAS]),
    },
    {
        id: 'guild',
        label: 'Guild',
        description:
            'The essentials plus guild panels, trials and rosters, with guild credit prices. Everything else is ' +
            'switched off unless you tick it too.',
        settings: unique([...ESSENTIALS, ...GUILD_EXTRAS]),
    },
    {
        id: DEFAULT_PRESET_ID,
        label: 'Defaults',
        description: 'Every feature reset to its shipped default — how Toollennium behaves out of the box.',
        useDefaults: true,
    },
];

/**
 * The modes offered alongside the presets — and why they are a separate list.
 *
 * A preset is a sentence in the past tense: it flips a few hundred switches once
 * and is then over, which is why `Restore` can undo it. Iron Cow is a sentence
 * in the present tense: it stays on, keeps its own snapshot of every market
 * setting, and force-disables them for as long as it is on. The two compose —
 * you can be an Iron Cow *and* want the Combat bundle — so they sit in the same
 * row of the settings panel, but a mode is drawn as a pressed-in chip rather
 * than a button, because "on" is a thing it can be and a preset never is.
 *
 * Their ids live in `PRESET_EXCLUDED_IDS` for exactly that reason: a one-shot
 * sweep must not flip a mode on its way past.
 *
 * @type {Array<{id: string, kind: string, settingId: string, label: string, icon: string,
 *   description: string, activeNote: string}>}
 */
export const MODE_PRESETS = [
    {
        id: 'ironCow',
        kind: 'mode',
        settingId: 'ironCow_enabled',
        label: 'Iron Cow Mode',
        icon: '🐄',
        description:
            'Turns off marketplace tools, buy buttons and pricing modes for a no-marketplace playthrough; net worth, ' +
            'item values and profit figures keep your settings. Stays on until you turn it off.',
        activeNote: 'ACTIVE — marketplace tools locked.',
    },
];

/**
 * Find a preset by id.
 * @param {string} presetId
 * @returns {Object|null}
 */
export function getPreset(presetId) {
    return SETTING_PRESETS.find((preset) => preset.id === presetId) || null;
}

/**
 * Find a mode by id.
 * @param {string} modeId
 * @returns {Object|null}
 */
export function getModePreset(modeId) {
    return MODE_PRESETS.find((mode) => mode.id === modeId) || null;
}

/**
 * Whether a schema type is one a bulk write is allowed to touch.
 * @param {string} [type]
 * @returns {boolean}
 */
function isBulkWritable(type) {
    const kind = type || 'checkbox';
    return kind === 'checkbox' || kind === 'checkboxWithButton';
}

/**
 * Every setting id a preset (or All Off) may write, in schema order.
 *
 * The single definition of "which settings does a bulk write own" — presets,
 * All Off, Restore and the checkbox re-sync all read it, so the three can never
 * disagree about what they are writing.
 *
 * @param {Object} [groups] - Schema groups, injectable for tests
 * @returns {string[]}
 */
export function presetTargetIds(groups = settingsGroups) {
    const ids = [];
    for (const group of Object.values(groups)) {
        for (const [id, definition] of Object.entries(group.settings)) {
            if (!isBulkWritable(definition.type)) continue;
            if (isBulkExcluded(id, definition)) continue;
            ids.push(id);
        }
    }
    return ids;
}

/**
 * The schema defaults for every bulk-writable setting.
 * @param {Object} [groups] - Schema groups, injectable for tests
 * @returns {Object<string, boolean>}
 */
export function defaultCheckboxValues(groups = settingsGroups) {
    const values = {};
    for (const group of Object.values(groups)) {
        for (const [id, definition] of Object.entries(group.settings)) {
            if (!isBulkWritable(definition.type)) continue;
            if (isBulkExcluded(id, definition)) continue;
            values[id] = definition.default ?? false;
        }
    }
    return values;
}

/**
 * What a preset means, expressed as a value for every setting it owns.
 *
 * Switches on `LEFT_OUT` are not in the result of a combination: a preset leaves them as they are.
 *
 * Pure — no config, no storage — because "what does Combat mean" is the part
 * that has to stay right as the schema grows, and it is the part worth testing.
 *
 * @param {Object} preset - From `SETTING_PRESETS`
 * @param {Object} [groups] - Schema groups, injectable for tests
 * @returns {Object<string, boolean>} id → value
 */
export function resolvePresetValues(preset, groups = settingsGroups) {
    const presets = (Array.isArray(preset) ? preset : [preset]).filter(Boolean);
    if (presets.length === 0) return {};
    if (presets.length === 1 && presets[0].useDefaults) return defaultCheckboxValues(groups);

    // A union: listed by any chosen preset means on. A "defaults" preset has no list, so inside a combination it adds nothing.
    const wanted = new Set();
    for (const entry of presets) {
        for (const id of entry.settings || []) wanted.add(id);
    }
    const values = {};
    for (const id of presetTargetIds(groups)) {
        // A left-out switch is one no preset decides: it ships on as the opt-in child of a feature that ships off.
        // Writing it false here would silently drop it when the player later turns the parent on.
        if (Object.hasOwn(LEFT_OUT, id)) continue;
        values[id] = wanted.has(id);
    }
    return values;
}

/**
 * The presets a combined apply writes: Essentials as the base, then each chosen combinable preset once.
 * @param {string[]} presetIds
 * @returns {Object[]|null} Presets, or null when an id is unknown or Defaults is mixed with others
 */
export function presetsForSelection(presetIds) {
    const ids = [...new Set(presetIds || [])];
    if (ids.length === 0) return null;
    if (ids.includes(DEFAULT_PRESET_ID)) return ids.length === 1 ? [getPreset(DEFAULT_PRESET_ID)] : null;
    const chosen = ids.map((id) => getPreset(id));
    if (chosen.some((preset) => !preset || !preset.settings)) return null;
    return ids.includes('essentials') ? chosen : [getPreset('essentials'), ...chosen];
}

/**
 * The per-character key the bulk-write snapshot lives under.
 *
 * Shared with All Off deliberately: there is one "before the last bulk write"
 * state, and Restore should undo whichever bulk write happened last.
 *
 * @returns {string}
 */
export function bulkSnapshotKey(characterId = dataManager.getCurrentCharacterId?.()) {
    return characterId ? `${SNAPSHOT_KEY_PREFIX}_${characterId}` : SNAPSHOT_KEY_PREFIX;
}

/**
 * Who a bulk write belongs to, captured before its first await. Identity is
 * the character, not the settings map object: a reload or reset replaces the
 * map even for the same character, and writes go through the live
 * `config.settingsMap`, so continuing on the new map is correct there. An
 * A -> B -> A round trip is the same character again and may continue too.
 *
 * @returns {{characterId: (string|undefined), key: string}}
 */
export function captureBulkOwner() {
    const characterId = dataManager.getCurrentCharacterId?.();
    return { characterId, key: bulkSnapshotKey(characterId) };
}

/**
 * Whether the character a bulk write started on is still the live one. Check after every await, before touching config or a snapshot.
 *
 * @param {{characterId: (string|undefined)}} owner - From `captureBulkOwner`
 * @returns {boolean}
 */
export function isBulkOwnerCurrent(owner) {
    return dataManager.getCurrentCharacterId?.() === owner.characterId;
}

/**
 * Record every bulk-writable setting's current value, so Restore has something
 * to put back.
 * @param {{key: string}} [owner] - Captured owner; defaults to the current character
 * @returns {Promise<Object<string, boolean>>} The snapshot that was saved
 * @throws {Error} When storage refuses the write, or an older copy cannot be read — the
 *   caller must not go on to change anything it could not then undo
 */
export async function saveBulkSnapshot(owner = captureBulkOwner()) {
    const current = currentBulkValues();
    // A bulk write on top of an untouched one keeps the older way back: three presses of a preset must not leave
    // Restore able to reach only the first press's result. Any switch changed since (by hand, a sync) starts afresh.
    // An older copy that cannot be read is not an absent one: saving over it would lose the way back it holds.
    const key = bulkSnapshotKey(owner.characterId);
    const read = await storage.tryGet(key, 'settings');
    if (!read) throw new Error('The saved undo snapshot could not be read');
    const existing = asBulkRecord(read.found ? storage.parseJSON(read.value, key, null) : null);
    const after = existing?.[BULK_AFTER_FIELD];
    const untouched =
        after &&
        typeof after === 'object' &&
        Object.keys(after).length > 0 &&
        Object.entries(after).every(([id, value]) => !(id in current) || current[id] === value);
    // A kept copy is cut to today's switch list: one an older build owned may no longer be a checkbox
    const kept = untouched
        ? Object.fromEntries(Object.entries(withoutAfter(existing)).filter(([id]) => id in current))
        : {};
    const snapshot = { ...current, ...kept };
    // A kept copy from before the mark keeps lacking it
    const own = untouched && !existing[BULK_OWN_FIELD] ? {} : { [BULK_OWN_FIELD]: true };
    // The ticks the player typed, for Restore: Defaults clears those marks
    const marked = Object.keys(snapshot).filter((id) =>
        id in kept ? existing[BULK_TYPED_FIELD]?.includes(id) : config.settingsMap[id]?.typed === true
    );
    if (marked.length > 0) snapshot[BULK_TYPED_FIELD] = marked;
    // Stored in the record, so a later recordBulkAfter in any tab can tell this copy was not replaced or cleared
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const saved = await storage.setJSON(
        bulkSnapshotKey(owner.characterId),
        { ...snapshot, ...own, [BULK_ID_FIELD]: id },
        'settings',
        true
    );
    if (saved === false) throw new Error('The undo snapshot could not be saved');
    owner.bulkId = id;
    return snapshot;
}

/**
 * Note the switches a bulk write left, so the next bulk write can tell whether anything changed in between.
 * Call once the write (and any mode re-apply) is done, with no await in between: the values are read at the call,
 * so a sync pull or a click landing while this saves is never counted as part of the bulk write. Writes nothing
 * once the copy this owner saved has been replaced or cleared (a Restore pressed meanwhile), so a used-up
 * copy never comes back. A failure only costs the keep-the-older-copy rule.
 * @param {{characterId: (string|undefined), bulkId?: string}} owner - The owner saveBulkSnapshot stamped
 * @returns {Promise<void>}
 */
export async function recordBulkAfter(owner) {
    const after = currentBulkValues();
    const id = owner?.bulkId;
    if (!id || !isBulkOwnerCurrent(owner)) return;
    try {
        // Read and write in one readwrite transaction, which IndexedDB runs alone across every tab, and only
        // while the stored copy is still the one this owner saved: a Restore or another bulk write in any tab
        // changed or cleared it, and the record then writes nothing.
        await storage.update(bulkSnapshotKey(owner.characterId), (stored) => {
            const record = storage.parseJSON(stored, bulkSnapshotKey(owner.characterId), null);
            if (!record || typeof record !== 'object' || record[BULK_ID_FIELD] !== id) return undefined;
            return { ...record, [BULK_AFTER_FIELD]: after };
        });
    } catch (error) {
        console.error('[SettingPresets] Recording the bulk-write result failed:', error);
    }
}

/**
 * The saved snapshot, or null when no bulk write has happened.
 * @param {{key: string}} [owner] - Captured owner; defaults to the current character
 * @returns {Promise<Object<string, boolean>|null>}
 */
export async function loadBulkSnapshot(owner = captureBulkOwner()) {
    const record = await loadBulkRecord(owner);
    if (!record) return null;
    const before = withoutAfter(record);
    return record[BULK_OWN_FIELD] ? before : withoutForced(before);
}

/**
 * An unmarked copy without the released settings it may hold only as the mode forced them: those off in it, while the
 * mode is on or when every one of them is off. Restore then leaves them as they are.
 * @param {Object} values
 * @returns {Object}
 */
function withoutForced(values) {
    const released = Object.keys(values).filter((id) => IRON_COW_RELEASED.has(id));
    const off = released.filter((id) => values[id] === false);
    if (!config.getSetting?.(IRON_COW_ENABLED_SETTING) && off.length < released.length) return values;
    return Object.fromEntries(Object.entries(values).filter(([id]) => !off.includes(id)));
}

/**
 * The stored record as is, `after` field included. An older build reads that field as an unknown setting id
 * and skips it, so the shape is safe both ways.
 * @param {{characterId: (string|undefined)}} owner
 * @returns {Promise<Object|null>}
 */
async function loadBulkRecord(owner) {
    return asBulkRecord(await storage.getJSON(bulkSnapshotKey(owner.characterId), 'settings', null));
}

/**
 * @param {*} record - A stored value
 * @returns {Object|null} The record, or null for anything that is not one
 */
function asBulkRecord(record) {
    return record && typeof record === 'object' ? record : null;
}

/**
 * @param {Object} record
 * @returns {Object<string, boolean>} The before-values alone
 */
function withoutAfter(record) {
    const { [BULK_AFTER_FIELD]: _after, [BULK_ID_FIELD]: _id, [BULK_OWN_FIELD]: _own, ...before } = record;
    return before;
}

/** @returns {Object<string, boolean>} Every bulk-writable setting's current value */
function currentBulkValues() {
    const values = {};
    for (const id of presetTargetIds()) {
        const entry = config.getSettingEntry?.(id) ?? config.settingsMap[id];
        if (!entry) continue;
        values[id] = entry.isTrue ?? false;
    }
    return values;
}

/**
 * Forget the snapshot — after Restore has used it.
 * @param {{key: string}} [owner] - Captured owner; defaults to the current character
 * @returns {Promise<void>}
 */
export async function clearBulkSnapshot(owner = captureBulkOwner()) {
    // null, not a delete: sync carries whole keys, so a deleted snapshot comes back from the gist on the next pull
    // and the Restore button with it. A null is a newer value the whole-key rule carries; readers treat it as absent.
    await storage.set(bulkSnapshotKey(owner.characterId), null, 'settings', true);
}

/**
 * Write a map of setting values through config, firing the usual change
 * callbacks so live features react without a reload.
 *
 * Settings already holding the wanted value are skipped: every `setSetting`
 * persists the entire settings map, so writing three hundred of them at boot to
 * change none of them is three hundred pointless round trips through IndexedDB
 * — and "Defaults" on a fresh install is exactly that case.
 *
 * @param {Object<string, boolean>} values - id → value
 * @returns {string[]} The ids that were actually written
 */
export function writeCheckboxValues(values) {
    const written = [];
    // Also refuses hidden ids, so a Restore of a snapshot saved by an older build cannot write them
    const hidden = hiddenSettingIds();
    for (const [id, value] of Object.entries(values || {})) {
        if (PRESET_EXCLUDED_IDS.has(id) || hidden.has(id)) continue;
        const entry = config.getSettingEntry?.(id) ?? config.settingsMap[id];
        if (!entry) continue;
        if ((entry.isTrue ?? false) === value) continue;
        config.setSetting(id, value);
        written.push(id);
    }
    // A snapshot's marks. A copy saved without them leaves every mark as it is
    for (const id of values?.[BULK_TYPED_FIELD] || []) {
        const entry = config.settingsMap[id];
        if (entry && !entry.typed) config.setSetting(id, values[id], { typed: true });
    }
    return written;
}

/**
 * Apply one or several presets as a single write: one snapshot, one union of their lists (Essentials is always
 * the base), everything in none of them off. Restore undoes the whole combined apply.
 *
 * @param {string[]} presetIds - Ids from `SETTING_PRESETS`; Defaults only on its own
 * @param {{characterId: (string|undefined)}} [owner] - Captured owner; a caller that records the result again
 *   after its own mode re-apply passes its owner, so that record is checked against this write's copy
 * @param {{record?: boolean}} [options] - `record: false` leaves the after-record to that caller, which then makes it
 *   with no await between this write and its own read of the switches
 * @returns {Promise<Object<string, boolean>|null>} The values written, or null when an id is unknown, Defaults was
 *   mixed with others, the undo snapshot could not be saved, or the character changed mid-write (nothing is written)
 */
export async function applyPresets(presetIds, owner = captureBulkOwner(), { record = true } = {}) {
    try {
        const presets = presetsForSelection(presetIds);
        if (!presets) {
            console.error(`[SettingPresets] Unknown or uncombinable presets: ${(presetIds || []).join(', ')}`);
            return null;
        }

        const values = resolvePresetValues(presets);
        await saveBulkSnapshot(owner);
        if (!isBulkOwnerCurrent(owner)) {
            // The character changed while the snapshot was saving; these values were chosen for the old one
            console.warn('[SettingPresets] Character changed while applying a preset; nothing was written');
            return null;
        }
        writeCheckboxValues(values);
        // Defaults is a reset: the bench ticks it covers stop counting as typed by the player
        if (presets.some((preset) => preset.useDefaults)) {
            for (const [id, value] of Object.entries(values)) {
                if (config.settingsMap[id]?.typed) config.setSetting(id, value, { typed: false });
            }
        }
        if (record) await recordBulkAfter(owner);
        return values;
    } catch (error) {
        console.error('[SettingPresets] Applying a preset failed:', error);
        return null;
    }
}

/**
 * Apply a named preset.
 *
 * Snapshots first, so the Restore button can undo it exactly the way it undoes
 * All Off — a preset is a large change, and a large change a person cannot walk
 * back is one they will not risk making.
 *
 * @param {string} presetId - An id from `SETTING_PRESETS`
 * @returns {Promise<Object<string, boolean>|null>} See `applyPresets`
 */
export async function applyPreset(presetId) {
    return applyPresets([presetId]);
}
