/**
 * Foundation Utils Library
 * All utility modules
 *
 * Exports to: window.Toolasha.Utils
 */

// All utils
import * as formatters from '../utils/formatters.js';
import * as efficiency from '../utils/efficiency.js';
import * as profitHelpers from '../utils/profit-helpers.js';
import * as profitConstants from '../utils/profit-constants.js';
import * as serverGate from '../utils/server-gate.js';
import * as scriptVersion from '../utils/script-version.js';
import * as dom from '../utils/dom.js';
import * as mobile from '../utils/mobile.js';
import * as visualViewport from '../utils/visual-viewport.js';
import * as domObserverHelpers from '../utils/dom-observer-helpers.js';
import * as phoneCompactButtons from '../utils/phone-compact-buttons.js';
import * as timerRegistry from '../utils/timer-registry.js';
import * as bonusRevenueCalculator from '../utils/bonus-revenue-calculator.js';
import * as enhancementMultipliers from '../utils/enhancement-multipliers.js';
import * as gameMaximums from '../utils/game-maximums.js';
import * as experienceParser from '../utils/experience-parser.js';
import * as marketListings from '../utils/market-listings.js';
import * as actionCalculator from '../utils/action-calculator.js';
import * as actionPanelHelper from '../utils/action-panel-helper.js';
import * as teaParser from '../utils/tea-parser.js';
import * as buffParser from '../utils/buff-parser.js';
import * as selectors from '../utils/selectors.js';
import * as houseEfficiency from '../utils/house-efficiency.js';
import * as communityBuffs from '../utils/community-buffs.js';
import * as experienceCalculator from '../utils/experience-calculator.js';
import * as marketData from '../utils/market-data.js';
import * as marketValues from '../utils/market-values.js';
import * as patientTick from '../utils/patient-tick.js';
import * as pricingSideSelect from '../utils/pricing-side-select.js';
import * as abilityCalc from '../utils/ability-cost-calculator.js';
import * as equipmentParser from '../utils/equipment-parser.js';
import * as uiComponents from '../utils/ui-components.js';
import * as enhancementConfig from '../utils/enhancement-config.js';
import * as enhancementGearDetector from '../utils/enhancement-gear-detector.js';
import * as reactInput from '../utils/react-input.js';
import * as materialCalculator from '../utils/material-calculator.js';
import * as equipmentSavingsLock from '../utils/equipment-savings-lock.js';
import * as equipmentSavingsClaims from '../utils/equipment-savings-claims.js';
import * as marketVolumeStatsMath from '../utils/market-volume-stats-math.js';
import * as selfUseAlchemy from '../utils/self-use-alchemy.js';
// Artisan rounding for every shopping list: material-calculator (utils) and the
// crafting plan (actions) both size runs with it
import * as artisanMaterialMode from '../utils/artisan-material-mode.js';
import * as tokenValuation from '../utils/token-valuation.js';
import * as cleanupRegistry from '../utils/cleanup-registry.js';
// Owned here so the ui bundle's Settings writes and the utils bundle's price
// reads share one overridesCache (otherwise overrides don't apply until reload)
import * as customPriceOverrides from '../features/settings/custom-price-overrides.js';
import * as houseCostCalculator from '../utils/house-cost-calculator.js';
import * as enhancementCalculator from '../utils/enhancement-calculator.js';
import * as enhancementPricing from '../utils/enhancement-pricing.js';
import * as enhancementInputPricing from '../utils/enhancement-input-pricing.js';
import * as enhancementProtectSweep from '../utils/enhancement-protect-sweep.js';
import * as commandRegistry from '../utils/command-registry.js';
import * as overlayRows from '../utils/overlay-rows.js';
import * as overlayFlow from '../utils/overlay-flow.js';
import * as overlayFormat from '../utils/overlay-format.js';
import * as orderBook from '../utils/order-book.js';
import * as tradableRange from '../utils/tradable-range.js';
import * as combatLevel from '../utils/combat-level.js';
import * as opanelConfig from '../utils/opanel-config.js';
import * as skillProgress from '../utils/skill-progress.js';
import * as skillHistory from '../utils/skill-history.js';
import * as abilityBooks from '../utils/ability-books.js';
import * as damageAttribution from '../utils/damage-attribution.js';
import * as panelGeometry from '../utils/panel-geometry.js';
import * as choiceDialog from '../utils/choice-dialog.js';
import * as simplePanel from '../utils/simple-panel.js';
import * as panelEscape from '../utils/panel-escape.js';
import * as consumableTarget from '../utils/consumable-target.js';
import * as dropLuck from '../utils/drop-luck.js';
import * as complexFft from '../utils/complex-fft.js';
import * as combatDropModel from '../utils/combat-drop-model.js';
import * as spawnExpectation from '../utils/spawn-expectation.js';
import * as chestTally from '../utils/chest-tally.js';
import * as floatingPanel from '../utils/floating-panel.js';
import * as floatingWidget from '../utils/floating-widget.js';
import * as workerPool from '../utils/worker-pool.js';
import * as evWorkerManager from '../utils/ev-worker-manager.js';
import * as enhancementWorkerManager from '../utils/enhancement-worker-manager.js';
import * as networthWorkerManager from '../utils/networth-worker-manager.js';
// The talisman orb-cost worker: its bundled solver source rides here once, not in actions and sim each
import * as talismanOrbWorker from '../utils/talisman-orb-worker.js';
import * as panelZIndex from '../utils/panel-z-index.js';
// performance-monitor is deliberately absent: the initialized copy lives in the
// core bundle (which loads first) and is shared as Toolasha.Core.performanceMonitor.
import * as gameLook from '../utils/game-look.js';
import * as gameLookups from '../utils/game-lookups.js';
import * as guildCreditHrids from '../utils/guild-credit-hrids.js';
import * as productionIndex from '../utils/production-index.js';
import * as itemNavigation from '../utils/item-navigation.js';
// The shared "open a combat zone at a tier" helper — see the matching
// utilsExternalGlobals entry in rollup.config.js.
import * as combatZoneOpen from '../utils/combat-zone-open.js';
// "Open Alchemy on this item", shared by Missing Materials (actions) and the
// achievement finisher (market). Needs a matching utilsExternalGlobals entry.
import * as alchemyNavigation from '../utils/alchemy-navigation.js';
import * as marketplaceTabs from '../utils/marketplace-tabs.js';
import * as marketplaceAutofill from '../utils/marketplace-autofill.js';
import * as shoppingList from '../utils/shopping-list.js';
import * as orderCredit from '../utils/order-credit.js';
import * as scrollBuffValues from '../utils/scroll-buff-values.js';
import * as toast from '../utils/toast.js';
// The display-side market-volume cap, shared so the actions and sim bundles
// apply the same bound (see utils/liquidity-cap.js). Needs a matching
// utilsExternalGlobals entry in rollup.config.js to be deduplicated.
import * as liquidityCap from '../utils/liquidity-cap.js';
// Shop entries grouped by item, shared by token valuation and the Craft & Enhance window.
// Needs a matching utilsExternalGlobals entry in rollup.config.js.
import * as shopIndex from '../utils/shop-index.js';
// The tooltip's V key for the volume cap, shared with the market bundle's tooltip
import * as volumeCapKey from '../utils/volume-cap-key.js';
// The Task Shop's gold per token, shared by enhancing input pricing (utils), the task
// profit figures and the token tooltips. Needs a matching utilsExternalGlobals entry.
import * as taskShopValue from '../utils/task-shop-value.js';
// The upgrade-craft output level rule, shared by the actions queue ledger and the
// market bundle. Needs a matching utilsExternalGlobals entry in rollup.config.js.
import * as upgradeEnhancement from '../utils/upgrade-enhancement.js';
// Chat stamps read as dates, shared by the dungeon tracker (combat) and the
// chat history (ui). Needs a matching utilsExternalGlobals entry in rollup.config.js.
import * as localeDateOrder from '../utils/locale-date-order.js';
// Combat-scroll definitions shared by the actions and simulator bundles.
// Needs a matching utilsExternalGlobals entry in rollup.config.js.
import * as combatScrollBuffs from '../utils/combat-scroll-buffs.js';
// The fight-count confidence maths, shared so the bestiary plan (sim) and a
// combat task's Go (ui) size a pre-fill the same way. Needs a matching
// utilsExternalGlobals entry in rollup.config.js to be deduplicated.
import * as fightConfidence from '../utils/fight-confidence.js';
// One reservation ledger for the whole script: two copies would be two
// ledgers, and every plan invisible to the plans in the other bundle
import * as inventoryReservations from '../utils/inventory-reservations.js';
// The calibration badges beside the forecasts, shared so the actions and sim
// bundles read one cached ledger (see utils/calibration-badge.js).
import * as calibrationBadge from '../utils/calibration-badge.js';
import * as calibrationNoise from '../utils/calibration-noise.js';
// The buy-versus-craft costing for dungeon keys, shared so the ROI board
// (combat) and the readiness card (ui) quote one figure for the same key.
import * as keyCost from '../utils/key-cost.js';
// What a refined (★) item cost to obtain, shared so the philo calculator
// (market) and the alchemy history viewers (ui) agree on the figure and on the
// one cached map of which action refines what.
import * as refinedItemCost from '../utils/refined-item-cost.js';
// Everything below was surfaced by scripts/check-bundle-sharing.mjs: reachable
// from two or more production bundles, so it must be exported here (and mapped
// in utilsExternalGlobals) or every bundle silently carries its own copy.
import * as actionContext from '../utils/action-context.js';
// The account reading shared by the roadmap (actions) and the combat route (simui). Needs a matching
// utilsExternalGlobals entry in rollup.config.js.
import * as accountState from '../utils/account-state.js';
import * as craftStartEligibility from '../utils/craft-start-eligibility.js';
import * as adoptionConsent from '../utils/adoption-consent.js';
import * as alchemyFees from '../utils/alchemy-fees.js';
import * as alchemyShopValue from '../utils/alchemy-shop-value.js';
import * as decomposeValue from '../utils/decompose-value.js';
import * as allZonesSnapshot from '../utils/all-zones-snapshot.js';
// Default import on purpose: every consumer default-imports this module, and a
// default import of an external resolves to the global itself — so the global
// must be the default export, not the module namespace.
import assetManifest from '../utils/asset-manifest.js';
import * as backgroundWork from '../utils/background-work.js';
import * as battlePanelMonsters from '../utils/battle-panel-monsters.js';
import * as characterKey from '../utils/character-key.js';
import * as chestImport from '../utils/chest-import.js';
import * as chunkedHistory from '../utils/chunked-history.js';
import * as dailyCheckpoints from '../utils/daily-checkpoints.js';
import * as classWeapon from '../utils/class-weapon.js';
import * as damageBoard from '../utils/damage-board.js';
import * as persistedRecord from '../utils/persisted-record.js';
import * as clearedRecord from '../utils/cleared-record.js';
import * as syncMergeRegistry from '../utils/sync-merge-registry.js';
import * as reactClick from '../utils/react-click.js';
import * as consumableForecast from '../utils/consumable-forecast.js';
import * as csvExport from '../utils/csv-export.js';
import * as deferredLoad from '../utils/deferred-load.js';
import * as dropSources from '../utils/drop-sources.js';
import * as dungeonKeyForecast from '../utils/dungeon-key-forecast.js';
import * as dungeonKeys from '../utils/dungeon-keys.js';
import * as dungeonPartyKeys from '../utils/dungeon-party-keys.js';
import * as dungeonChestLuck from '../utils/dungeon-chest-luck.js';
import * as dungeonLevelGap from '../utils/dungeon-level-gap.js';
import * as equipmentSavings from '../utils/equipment-savings.js';
import * as gameServer from '../utils/game-server.js';
import * as testerShop from '../utils/tester-shop.js';
import * as sharedProfileStatus from '../utils/shared-profile-status.js';
import * as testerShopNav from '../utils/tester-shop-nav.js';
import * as bestiary from '../utils/bestiary.js';
import * as bestiaryTarget from '../utils/bestiary-target.js';
import * as zoneTierMemory from '../utils/zone-tier-memory.js';
import * as zoneScore from '../utils/zone-score.js';
import * as gameText from '../utils/game-text.js';
import * as guildCreditPricing from '../utils/guild-credit-pricing.js';
import * as itemIcon from '../utils/item-icon.js';
import * as untradableCape from '../utils/untradable-cape.js';
import * as untradableCapeCost from '../utils/untradable-cape-cost.js';
import * as keyLedger from '../utils/key-ledger.js';
import * as numberParser from '../utils/number-parser.js';
import * as partyLint from '../utils/party-lint.js';
import * as profileCommand from '../utils/profile-command.js';
import * as viewLoadout from '../utils/view-loadout.js';
import * as guildTrialSimulationInputs from '../features/guild/guild-trial-simulation-inputs.js';
// Shared by the combat and guild bundles; each keeps module state (see rollup.config.js)
import * as classOverride from '../utils/class-override.js';
import * as playerColors from '../utils/player-colors.js';
import * as playerMenu from '../utils/player-menu.js';
import * as abilityEffects from '../utils/ability-effects.js';
import * as chatFill from '../utils/chat-fill.js';
import * as progressEta from '../utils/progress-eta.js';
// Risk of Ruin: the panel is in the ui bundle and market-depth-cap.js (market) reads its last
// result, so the engine, the worker-pool manager and the three adapters are reachable from two
// bundles. The worker manager owns the pool singleton — one copy, or two pools spin up.
import * as riskOfRuinEngine from '../utils/risk-of-ruin-engine.js';
import * as riskOfRuinWorkerManager from '../utils/risk-of-ruin-worker-manager.js';
import * as optimalBankrollShare from '../utils/optimal-bankroll-share.js';
import * as riskOfRuinAlchemyAdapter from '../utils/risk-of-ruin-adapters/alchemy-adapter.js';
import * as riskOfRuinDungeonChestAdapter from '../utils/risk-of-ruin-adapters/dungeon-chest-adapter.js';
import * as riskOfRuinEnhancementAdapter from '../utils/risk-of-ruin-adapters/enhancement-adapter.js';
import * as roomSkills from '../utils/room-skills.js';
import * as tableColumns from '../utils/table-columns.js';
import * as watchlist from '../utils/watchlist.js';
import * as bundleBridge from '../utils/bundle-bridge.js';

// Export to global namespace
const toolashaRoot = window.Toolasha || {};
window.Toolasha = toolashaRoot;

if (typeof unsafeWindow !== 'undefined') {
    unsafeWindow.Toolasha = toolashaRoot;
}

toolashaRoot.Utils = {
    formatters,
    efficiency,
    communityBuffs,
    profitHelpers,
    profitConstants,
    serverGate,
    scriptVersion,
    dom,
    mobile,
    visualViewport,
    domObserverHelpers,
    phoneCompactButtons,
    timerRegistry,
    bonusRevenueCalculator,
    enhancementMultipliers,
    gameMaximums,
    experienceParser,
    marketListings,
    actionCalculator,
    actionPanelHelper,
    teaParser,
    buffParser,
    selectors,
    houseEfficiency,
    experienceCalculator,
    marketData,
    marketValues,
    patientTick,
    pricingSideSelect,
    abilityCalc,
    equipmentParser,
    uiComponents,
    enhancementConfig,
    enhancementGearDetector,
    reactInput,
    materialCalculator,
    equipmentSavingsLock,
    equipmentSavingsClaims,
    marketVolumeStatsMath,
    selfUseAlchemy,
    artisanMaterialMode,
    tokenValuation,
    cleanupRegistry,
    customPriceOverrides,
    houseCostCalculator,
    // The protect-from level list (protectFromLevels, MIN_PROTECT_FROM) rides
    // on the calculator namespace, beside calculateEnhancement/costStats/
    // costPercentiles/costExceedanceProbability, rather than only under its
    // own enhancementProtectSweep key below: a companion script's bridge reads
    // this one namespace for the whole protect-from question — which levels
    // are legal and what one of them costs — and a second namespace it would
    // also have to know to check is exactly the kind of drift this guards
    // against. `sweepProtectFrom` itself stays out: it takes this module's own
    // chain parameters and solves internally, which does not fit a caller with
    // its own budget-limited, memoised solve loop.
    enhancementCalculator: {
        ...enhancementCalculator,
        protectFromLevels: enhancementProtectSweep.protectFromLevels,
        MIN_PROTECT_FROM: enhancementProtectSweep.MIN_PROTECT_FROM,
    },
    enhancementPricing,
    enhancementInputPricing,
    enhancementProtectSweep,
    commandRegistry,
    overlayRows,
    overlayFlow,
    overlayFormat,
    orderBook,
    tradableRange,
    combatLevel,
    opanelConfig,
    skillProgress,
    skillHistory,
    abilityBooks,
    damageAttribution,
    panelGeometry,
    choiceDialog,
    simplePanel,
    panelEscape,
    consumableTarget,
    dropLuck,
    complexFft,
    combatDropModel,
    spawnExpectation,
    chestTally,
    floatingPanel,
    floatingWidget,
    workerPool,
    evWorkerManager,
    enhancementWorkerManager,
    networthWorkerManager,
    talismanOrbWorker,
    panelZIndex,
    gameLook,
    gameLookups,
    guildCreditHrids,
    productionIndex,
    itemNavigation,
    combatZoneOpen,
    alchemyNavigation,
    marketplaceTabs,
    marketplaceAutofill,
    shoppingList,
    orderCredit,
    scrollBuffValues,
    toast,
    liquidityCap,
    volumeCapKey,
    shopIndex,
    taskShopValue,
    upgradeEnhancement,
    localeDateOrder,
    combatScrollBuffs,
    fightConfidence,
    inventoryReservations,
    calibrationBadge,
    calibrationNoise,
    keyCost,
    refinedItemCost,
    actionContext,
    accountState,
    craftStartEligibility,
    adoptionConsent,
    alchemyFees,
    alchemyShopValue,
    decomposeValue,
    allZonesSnapshot,
    assetManifest,
    backgroundWork,
    battlePanelMonsters,
    characterKey,
    chestImport,
    chunkedHistory,
    dailyCheckpoints,
    classWeapon,
    damageBoard,
    persistedRecord,
    clearedRecord,
    syncMergeRegistry,
    reactClick,
    consumableForecast,
    csvExport,
    deferredLoad,
    dropSources,
    dungeonKeyForecast,
    dungeonKeys,
    dungeonPartyKeys,
    dungeonChestLuck,
    dungeonLevelGap,
    equipmentSavings,
    gameServer,
    testerShop,
    sharedProfileStatus,
    testerShopNav,
    bestiary,
    bestiaryTarget,
    zoneTierMemory,
    zoneScore,
    gameText,
    guildCreditPricing,
    itemIcon,
    untradableCape,
    untradableCapeCost,
    keyLedger,
    numberParser,
    partyLint,
    profileCommand,
    viewLoadout,
    guildTrialSimulationInputs,
    classOverride,
    playerColors,
    playerMenu,
    abilityEffects,
    chatFill,
    progressEta,
    optimalBankrollShare,
    riskOfRuinAlchemyAdapter,
    riskOfRuinDungeonChestAdapter,
    riskOfRuinEngine,
    riskOfRuinEnhancementAdapter,
    riskOfRuinWorkerManager,
    roomSkills,
    tableColumns,
    watchlist,
    bundleBridge,
};

console.log('[Toolasha] Utils library loaded');
