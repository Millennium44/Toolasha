import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import terser from '@rollup/plugin-terser';
import { rollup } from 'rollup';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join, normalize } from 'path';
import { sliceForkChangelog } from './scripts/changelog-slice.js';
import captureGlobalsPlugin from './scripts/capture-globals.js';
import './scripts/yield-to-game.mjs';
import { waitForTurn } from './scripts/heavy-queue.mjs';

// One heavy job at a time on this PC. Nothing waits when another program only reads this config
await waitForTurn('rollup');

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Read the userscript headers
const userscriptHeader = readFileSync(join(__dirname, 'userscript-header.txt'), 'utf-8');
const libraryHeaderCore = readFileSync(join(__dirname, 'library-headers/core.txt'), 'utf-8');
const libraryHeaderUtils = readFileSync(join(__dirname, 'library-headers/utils.txt'), 'utf-8');
const libraryHeaderMarket = readFileSync(join(__dirname, 'library-headers/market.txt'), 'utf-8');
const libraryHeaderActions = readFileSync(join(__dirname, 'library-headers/actions.txt'), 'utf-8');
const libraryHeaderSim = readFileSync(join(__dirname, 'library-headers/sim.txt'), 'utf-8');
const libraryHeaderSimUI = readFileSync(join(__dirname, 'library-headers/simui.txt'), 'utf-8');
const libraryHeaderTestRules = readFileSync(join(__dirname, 'library-headers/testrules.txt'), 'utf-8');
const libraryHeaderCombat = readFileSync(join(__dirname, 'library-headers/combat.txt'), 'utf-8');
const libraryHeaderGuild = readFileSync(join(__dirname, 'library-headers/guild.txt'), 'utf-8');
const libraryHeaderUI = readFileSync(join(__dirname, 'library-headers/ui.txt'), 'utf-8');
const entrypointHeader = readFileSync(join(__dirname, 'library-headers/entrypoint.txt'), 'utf-8');

const normalizeModuleId = (id) => (id ? normalize(id.split('?')[0]) : id);

const coreExternalGlobals = new Map([
    [normalize(join(__dirname, 'src/core/storage.js')), 'Toolasha.Core.storage'],
    [normalize(join(__dirname, 'src/core/config.js')), 'Toolasha.Core.config'],
    [normalize(join(__dirname, 'src/core/websocket.js')), 'Toolasha.Core.webSocketHook'],
    [normalize(join(__dirname, 'src/core/dom-observer.js')), 'Toolasha.Core.domObserver'],
    [normalize(join(__dirname, 'src/core/tooltip-observer.js')), 'Toolasha.Core.tooltipObserver'],
    [normalize(join(__dirname, 'src/core/data-manager.js')), 'Toolasha.Core.dataManager'],
    // One connection state machine: it registers its own socket open/close/error
    // listeners at construction, so a second copy is a second set of listeners
    // and a second `state` — and marketAPI (core) gating fetches on
    // isConnected() must agree with what Net Worth's pause logic (market) sees.
    [normalize(join(__dirname, 'src/core/connection-state.js')), 'Toolasha.Core.connectionState'],
    [normalize(join(__dirname, 'src/core/feature-registry.js')), 'Toolasha.Core.featureRegistry'],
    // One ring buffer: the core bundle installs the hooks, the ui bundle's
    // Diagnostics section reads what they caught
    [normalize(join(__dirname, 'src/core/error-log.js')), 'Toolasha.Core.errorLog'],
    [normalize(join(__dirname, 'src/core/reload-log.js')), 'Toolasha.Core.reloadLog'],
    // One clock estimate per page: the core bundle subscribes, every bundle that stamps a deletion reads it
    [normalize(join(__dirname, 'src/core/server-clock.js')), 'Toolasha.Core.serverClock'],
    [normalize(join(__dirname, 'src/core/settings-storage.js')), 'Toolasha.Core.settingsStorage'],
    // One mirror, one cadence throttle, one pair of timers: the core bundle
    // starts the periodic write, and the ui bundle's restore offer
    // (settings-mirror-restore.js) reads it back. A second copy would be a
    // second (never-started) throttle and, on the ui side, a mirror that
    // never gets written to at all.
    [normalize(join(__dirname, 'src/core/settings-mirror.js')), 'Toolasha.Core.settingsMirror'],
    // One day memo and one set of listeners: config (core) keeps the copies, the settings panel (ui) shows them
    [normalize(join(__dirname, 'src/core/settings-history.js')), 'Toolasha.Core.settingsHistory'],
    // One device-local "already asked / already declined" stamp. The ui
    // bundle's settings-panel notice (settings-ui.js) is now the only caller
    // of requestPersistence(); a bundle-local copy would read and write its
    // own never-initialized stamp instead of the one this module's own tests
    // and docs describe.
    [normalize(join(__dirname, 'src/core/storage-persistence.js')), 'Toolasha.Core.storagePersistence'],
    [normalize(join(__dirname, 'src/core/settings-schema.js')), 'Toolasha.Core'],
    [normalize(join(__dirname, 'src/core/profile-manager.js')), 'Toolasha.Core.profileManager'],
    [normalize(join(__dirname, 'src/api/marketplace.js')), 'Toolasha.Core.marketAPI'],
    // A utils path, but Core's module: feature-registry and dom-observer feed it,
    // so the initialized copy lives in the core bundle (which loads first and
    // cannot reference Toolasha.Utils.*). Mapping it here points every later
    // bundle at that copy — before this entry each of them default-imported the
    // Utils namespace object and called methods that were not on it.
    [normalize(join(__dirname, 'src/utils/performance-monitor.js')), 'Toolasha.Core.performanceMonitor'],
    // One set of GM traffic counters per tab: the core bundle's websocket hook and
    // settings mirror write through it, and the ui bundle's sync client and
    // PFormance panel read it. A copy each would be several partial tallies.
    [normalize(join(__dirname, 'src/utils/gm-traffic.js')), 'Toolasha.Core.gmTraffic'],
    // The edits made to a loadout tooltip's game lines: the core tooltip observer restores what the market
    // bundle wrote, so both must hold the same record.
    [normalize(join(__dirname, 'src/utils/loadout-tooltip-edits.js')), 'Toolasha.Core.loadoutTooltipEdits'],
    // A market path, but the core bundle's marketAPI is what calls show()/hide()
    // on it — with a copy each, the initialized one never showed and the showing
    // one was never initialized (two alert containers, one observer-less).
    [normalize(join(__dirname, 'src/features/market/network-alert.js')), 'Toolasha.Core.networkAlert'],
]);

const utilsExternalGlobals = new Map([
    [normalize(join(__dirname, 'src/utils/formatters.js')), 'Toolasha.Utils.formatters'],
    [normalize(join(__dirname, 'src/utils/liquidity-cap.js')), 'Toolasha.Utils.liquidityCap'],
    // Shop entries grouped by item, cached per shop map; read by token valuation (utils) and the
    // Craft & Enhance window (actions), so one copy keeps one cache
    [normalize(join(__dirname, 'src/utils/shop-index.js')), 'Toolasha.Utils.shopIndex'],
    [normalize(join(__dirname, 'src/utils/task-shop-value.js')), 'Toolasha.Utils.taskShopValue'],
    [normalize(join(__dirname, 'src/utils/upgrade-enhancement.js')), 'Toolasha.Utils.upgradeEnhancement'],
    // Combat-scroll definitions are consumed by both the actions and sim
    // bundles. Keep one shared copy so both surfaces use the same constants.
    [normalize(join(__dirname, 'src/utils/combat-scroll-buffs.js')), 'Toolasha.Utils.combatScrollBuffs'],
    // The fight-count confidence maths, reached from the sim bundle (the
    // bestiary plan) and the ui bundle (a combat task's Go)
    [normalize(join(__dirname, 'src/utils/fight-confidence.js')), 'Toolasha.Utils.fightConfidence'],
    // The calibration badges' ledger cache: one read of the ledger and one set
    // of memoised summaries, reached from the actions and sim bundles
    [normalize(join(__dirname, 'src/utils/calibration-badge.js')), 'Toolasha.Utils.calibrationBadge'],
    // The luck figures kept per action, reached from the badges and the ui bundle's panel
    [normalize(join(__dirname, 'src/utils/calibration-noise.js')), 'Toolasha.Utils.calibrationNoise'],
    [normalize(join(__dirname, 'src/utils/class-weapon.js')), 'Toolasha.Utils.classWeapon'],
    // Tracks the visible viewport — address bar and on-screen keyboard — and
    // publishes it as a CSS property. It holds the listener registration and
    // the subscriber list, and the chat bundle's pop-out starts a second
    // tracking session for its own window, so a second copy would be a second
    // set of listeners with no way to stop the first.
    [normalize(join(__dirname, 'src/utils/visual-viewport.js')), 'Toolasha.Utils.visualViewport'],
    // The one ledger of who has claimed what is in the bag. Five features in
    // three bundles read and write it, and a second copy would be a second
    // ledger — each plan invisible to the others, which is the bug the module
    // exists to fix.
    [normalize(join(__dirname, 'src/utils/inventory-reservations.js')), 'Toolasha.Utils.inventoryReservations'],
    // What an entry key costs bought against crafted: the ROI board (combat)
    // ranks dungeons with it and the consumables panel's readiness card (ui)
    // prices its key shortfall with it. One copy so the two cannot quote
    // different costs for the same key, and so its craft memo is shared.
    [normalize(join(__dirname, 'src/utils/key-cost.js')), 'Toolasha.Utils.keyCost'],
    // Chat stamps read as dates: the dungeon tracker (combat) and the chat
    // history's send-order sort (ui). One copy so both resolve the client's
    // month/day order once, from the same cache.
    [normalize(join(__dirname, 'src/utils/locale-date-order.js')), 'Toolasha.Utils.localeDateOrder'],
    // What a refined (★) item cost to obtain — the philo calculator (market)
    // and the alchemy history viewers (ui) price the same cape with it, and its
    // map of which action refines what is built once.
    [normalize(join(__dirname, 'src/utils/refined-item-cost.js')), 'Toolasha.Utils.refinedItemCost'],
    [normalize(join(__dirname, 'src/utils/damage-board.js')), 'Toolasha.Utils.damageBoard'],
    [normalize(join(__dirname, 'src/utils/efficiency.js')), 'Toolasha.Utils.efficiency'],
    [normalize(join(__dirname, 'src/utils/profit-helpers.js')), 'Toolasha.Utils.profitHelpers'],
    [normalize(join(__dirname, 'src/utils/profit-constants.js')), 'Toolasha.Utils.profitConstants'],
    [normalize(join(__dirname, 'src/utils/server-gate.js')), 'Toolasha.Utils.serverGate'],
    [normalize(join(__dirname, 'src/utils/script-version.js')), 'Toolasha.Utils.scriptVersion'],
    [normalize(join(__dirname, 'src/utils/dom.js')), 'Toolasha.Utils.dom'],
    [normalize(join(__dirname, 'src/utils/dom-observer-helpers.js')), 'Toolasha.Utils.domObserverHelpers'],
    [normalize(join(__dirname, 'src/utils/phone-compact-buttons.js')), 'Toolasha.Utils.phoneCompactButtons'],
    [normalize(join(__dirname, 'src/utils/timer-registry.js')), 'Toolasha.Utils.timerRegistry'],
    [normalize(join(__dirname, 'src/utils/bonus-revenue-calculator.js')), 'Toolasha.Utils.bonusRevenueCalculator'],
    [normalize(join(__dirname, 'src/utils/enhancement-multipliers.js')), 'Toolasha.Utils.enhancementMultipliers'],
    [normalize(join(__dirname, 'src/utils/game-maximums.js')), 'Toolasha.Utils.gameMaximums'],
    [normalize(join(__dirname, 'src/utils/experience-parser.js')), 'Toolasha.Utils.experienceParser'],
    [normalize(join(__dirname, 'src/utils/market-listings.js')), 'Toolasha.Utils.marketListings'],
    [normalize(join(__dirname, 'src/utils/action-calculator.js')), 'Toolasha.Utils.actionCalculator'],
    [normalize(join(__dirname, 'src/utils/action-panel-helper.js')), 'Toolasha.Utils.actionPanelHelper'],
    [normalize(join(__dirname, 'src/utils/tea-parser.js')), 'Toolasha.Utils.teaParser'],
    [normalize(join(__dirname, 'src/utils/buff-parser.js')), 'Toolasha.Utils.buffParser'],
    [normalize(join(__dirname, 'src/utils/selectors.js')), 'Toolasha.Utils.selectors'],
    [normalize(join(__dirname, 'src/utils/house-efficiency.js')), 'Toolasha.Utils.houseEfficiency'],
    [normalize(join(__dirname, 'src/utils/volume-cap-key.js')), 'Toolasha.Utils.volumeCapKey'],
    [normalize(join(__dirname, 'src/utils/community-buffs.js')), 'Toolasha.Utils.communityBuffs'],
    [normalize(join(__dirname, 'src/utils/experience-calculator.js')), 'Toolasha.Utils.experienceCalculator'],
    [normalize(join(__dirname, 'src/utils/market-data.js')), 'Toolasha.Utils.marketData'],
    [normalize(join(__dirname, 'src/utils/market-values.js')), 'Toolasha.Utils.marketValues'],
    [normalize(join(__dirname, 'src/utils/patient-tick.js')), 'Toolasha.Utils.patientTick'],
    [normalize(join(__dirname, 'src/utils/pricing-side-select.js')), 'Toolasha.Utils.pricingSideSelect'],
    [normalize(join(__dirname, 'src/utils/ability-cost-calculator.js')), 'Toolasha.Utils.abilityCalc'],
    [normalize(join(__dirname, 'src/utils/equipment-parser.js')), 'Toolasha.Utils.equipmentParser'],
    [normalize(join(__dirname, 'src/utils/ui-components.js')), 'Toolasha.Utils.uiComponents'],
    [normalize(join(__dirname, 'src/utils/enhancement-config.js')), 'Toolasha.Utils.enhancementConfig'],
    [normalize(join(__dirname, 'src/utils/enhancement-gear-detector.js')), 'Toolasha.Utils.enhancementGearDetector'],
    [normalize(join(__dirname, 'src/utils/react-input.js')), 'Toolasha.Utils.reactInput'],
    [normalize(join(__dirname, 'src/utils/material-calculator.js')), 'Toolasha.Utils.materialCalculator'],
    [normalize(join(__dirname, 'src/utils/artisan-material-mode.js')), 'Toolasha.Utils.artisanMaterialMode'],
    [normalize(join(__dirname, 'src/utils/token-valuation.js')), 'Toolasha.Utils.tokenValuation'],
    [normalize(join(__dirname, 'src/utils/cleanup-registry.js')), 'Toolasha.Utils.cleanupRegistry'],
    [normalize(join(__dirname, 'src/utils/house-cost-calculator.js')), 'Toolasha.Utils.houseCostCalculator'],
    [normalize(join(__dirname, 'src/utils/enhancement-calculator.js')), 'Toolasha.Utils.enhancementCalculator'],
    // The one enhancement pricing rule (materials, protection, base item, production
    // cost). Reached from the enhancement feature (utils bundle), the sim's upgrade
    // advisor (combat) and the inventory savings card (market); each used to carry its
    // own drifted copy, which is what this shares away.
    [normalize(join(__dirname, 'src/utils/enhancement-pricing.js')), 'Toolasha.Utils.enhancementPricing'],
    [normalize(join(__dirname, 'src/utils/enhancement-input-pricing.js')), 'Toolasha.Utils.enhancementInputPricing'],
    // The one protect-from sweep: the enhancing panel's column (actions) and the
    // savings card's single-run cost (market) are the same walk over the same chain.
    [normalize(join(__dirname, 'src/utils/enhancement-protect-sweep.js')), 'Toolasha.Utils.enhancementProtectSweep'],
    // Not under src/utils, but shared here so Settings' writes (ui bundle) and
    // price reads (market-data/profit-helpers, utils bundle) hit one cache
    [
        normalize(join(__dirname, 'src/features/settings/custom-price-overrides.js')),
        'Toolasha.Utils.customPriceOverrides',
    ],
    // Shared or the overlay's row list is duplicated per bundle and the panel renders nothing
    // Every src/utils module used by more than one bundle is declared here.
    // Anything omitted is silently copied into each bundle that imports it,
    // which is how the combat bundle grew to within 3 KB of its bundle-size ceiling (2.5 MiB in CI — a duplication guard, not a hosting limit).
    [normalize(join(__dirname, 'src/utils/drop-luck.js')), 'Toolasha.Utils.dropLuck'],
    [normalize(join(__dirname, 'src/utils/complex-fft.js')), 'Toolasha.Utils.complexFft'],
    [normalize(join(__dirname, 'src/utils/combat-drop-model.js')), 'Toolasha.Utils.combatDropModel'],
    [normalize(join(__dirname, 'src/utils/spawn-expectation.js')), 'Toolasha.Utils.spawnExpectation'],
    [normalize(join(__dirname, 'src/utils/chest-tally.js')), 'Toolasha.Utils.chestTally'],
    [normalize(join(__dirname, 'src/utils/floating-panel.js')), 'Toolasha.Utils.floatingPanel'],
    // The guided walks' shared control strip: bulk sell (market) and the reroll
    // walk plus the Consumables Buy-all (ui) all draw it
    [normalize(join(__dirname, 'src/utils/floating-widget.js')), 'Toolasha.Utils.floatingWidget'],
    [normalize(join(__dirname, 'src/utils/worker-pool.js')), 'Toolasha.Utils.workerPool'],
    [normalize(join(__dirname, 'src/utils/ev-worker-manager.js')), 'Toolasha.Utils.evWorkerManager'],
    [normalize(join(__dirname, 'src/utils/enhancement-worker-manager.js')), 'Toolasha.Utils.enhancementWorkerManager'],
    [normalize(join(__dirname, 'src/utils/networth-worker-manager.js')), 'Toolasha.Utils.networthWorkerManager'],
    // The talisman orb-cost worker's page side; the Talismans ranking runs in actions (Skilling Optimizer) and sim
    // (Combat Sim), and each copy would carry the whole bundled solver as its worker source
    [normalize(join(__dirname, 'src/utils/talisman-orb-worker.js')), 'Toolasha.Utils.talismanOrbWorker'],
    [normalize(join(__dirname, 'src/utils/panel-z-index.js')), 'Toolasha.Utils.panelZIndex'],
    [normalize(join(__dirname, 'src/utils/game-lookups.js')), 'Toolasha.Utils.gameLookups'],
    // One reverse index of outputItem → actions, cached on the action map's
    // identity; reached from market (profit calculator, tooltips) and actions
    // (crafting plan), so a copy each would build and hold the index twice
    [normalize(join(__dirname, 'src/utils/production-index.js')), 'Toolasha.Utils.productionIndex'],
    [normalize(join(__dirname, 'src/utils/item-navigation.js')), 'Toolasha.Utils.itemNavigation'],
    // The combat-task Go button, the all-zones table's ▶ button, and the
    // Bestiary plan's ▶ button all share this one "navigate, confirm the
    // zone, set the Difficulty combobox" seam — stateless, but bundled once
    // so check-bundle-sharing has a single owner to point at.
    [normalize(join(__dirname, 'src/utils/combat-zone-open.js')), 'Toolasha.Utils.combatZoneOpen'],
    // "Open Alchemy on this item": Missing Materials (actions) and the achievement finisher (market)
    [normalize(join(__dirname, 'src/utils/alchemy-navigation.js')), 'Toolasha.Utils.alchemyNavigation'],
    [normalize(join(__dirname, 'src/utils/marketplace-tabs.js')), 'Toolasha.Utils.marketplaceTabs'],
    [normalize(join(__dirname, 'src/utils/marketplace-autofill.js')), 'Toolasha.Utils.marketplaceAutofill'],
    // One marketplace tab bar, so one list watching it. The consumables panel is
    // in the ui bundle and the goal planner is in actions; a copy each meant two
    // `watchTimer`s tearing down each other's tabs for six seconds after an open.
    [normalize(join(__dirname, 'src/utils/shopping-list.js')), 'Toolasha.Utils.shoppingList'],
    // Shopping list (utils library) and the craft bill (actions) both read it; stateless, bundled once
    [normalize(join(__dirname, 'src/utils/order-credit.js')), 'Toolasha.Utils.orderCredit'],
    [normalize(join(__dirname, 'src/utils/scroll-buff-values.js')), 'Toolasha.Utils.scrollBuffValues'],
    [normalize(join(__dirname, 'src/utils/command-registry.js')), 'Toolasha.Utils.commandRegistry'],
    [normalize(join(__dirname, 'src/utils/overlay-rows.js')), 'Toolasha.Utils.overlayRows'],
    [normalize(join(__dirname, 'src/utils/overlay-flow.js')), 'Toolasha.Utils.overlayFlow'],
    [normalize(join(__dirname, 'src/utils/overlay-format.js')), 'Toolasha.Utils.overlayFormat'],
    [normalize(join(__dirname, 'src/utils/order-book.js')), 'Toolasha.Utils.orderBook'],
    [normalize(join(__dirname, 'src/utils/tradable-range.js')), 'Toolasha.Utils.tradableRange'],
    [normalize(join(__dirname, 'src/utils/combat-level.js')), 'Toolasha.Utils.combatLevel'],
    [normalize(join(__dirname, 'src/utils/opanel-config.js')), 'Toolasha.Utils.opanelConfig'],
    [normalize(join(__dirname, 'src/utils/skill-progress.js')), 'Toolasha.Utils.skillProgress'],
    // A factory rather than a singleton, so sharing it changes nothing about the
    // measurements — each caller still gets its own history. It is here because
    // two bundles want it and a second copy is only weight.
    [normalize(join(__dirname, 'src/utils/skill-history.js')), 'Toolasha.Utils.skillHistory'],
    [normalize(join(__dirname, 'src/utils/experience-parser.js')), 'Toolasha.Utils.experienceParser'],
    [normalize(join(__dirname, 'src/utils/ability-books.js')), 'Toolasha.Utils.abilityBooks'],
    [normalize(join(__dirname, 'src/utils/damage-attribution.js')), 'Toolasha.Utils.damageAttribution'],
    // Shared above all for its cache: a private copy per bundle means the overlay
    // and the Treasure panel each hold a stale map of every panel's geometry, and
    // whichever saves last wipes the other's entry
    [normalize(join(__dirname, 'src/utils/panel-geometry.js')), 'Toolasha.Utils.panelGeometry'],
    [normalize(join(__dirname, 'src/utils/choice-dialog.js')), 'Toolasha.Utils.choiceDialog'],
    // Stateless, but the dialogs, toasts and widgets in this library and the Treasure panel all draw with it,
    // so one copy keeps the game's look in one place
    [normalize(join(__dirname, 'src/utils/game-look.js')), 'Toolasha.Utils.gameLook'],
    [normalize(join(__dirname, 'src/utils/guild-credit-hrids.js')), 'Toolasha.Utils.guildCreditHrids'],
    // One stack for the whole script: a second copy in another bundle would put
    // up a second container, and two overlapping stacks in the same corner is
    // exactly the mess the shared toast replaced
    [normalize(join(__dirname, 'src/utils/toast.js')), 'Toolasha.Utils.toast'],
    [normalize(join(__dirname, 'src/utils/simple-panel.js')), 'Toolasha.Utils.simplePanel'],
    // One Escape stack for the whole script: a copy per bundle would close one
    // panel per bundle on a single keypress instead of the panel in front
    [normalize(join(__dirname, 'src/utils/panel-escape.js')), 'Toolasha.Utils.panelEscape'],
    // Holds the chosen target in memory, and the panel that sets it is in a
    // different bundle from the tile that colours against it. Two copies means
    // the tile never hears about a change and quietly keeps its own answer.
    [normalize(join(__dirname, 'src/utils/consumable-target.js')), 'Toolasha.Utils.consumableTarget'],
    // Everything below was found by scripts/check-bundle-sharing.mjs: each was
    // reachable from two or more production bundles and silently copied into
    // every one of them. The stateful ones were live bugs — adoption-consent's
    // consent cache, character-key's decision cache and equipment-savings'
    // goals record each existed once per bundle, so whichever bundle answered
    // last won. The stateless ones are here for weight: the combat and ui
    // bundles both sit near the bundle-size ceiling.
    [normalize(join(__dirname, 'src/utils/action-context.js')), 'Toolasha.Utils.actionContext'],
    // The account reading of the roadmap (actions) and of the combat route (simui)
    [normalize(join(__dirname, 'src/utils/account-state.js')), 'Toolasha.Utils.accountState'],
    [normalize(join(__dirname, 'src/utils/craft-start-eligibility.js')), 'Toolasha.Utils.craftStartEligibility'],
    [normalize(join(__dirname, 'src/utils/adoption-consent.js')), 'Toolasha.Utils.adoptionConsent'],
    [normalize(join(__dirname, 'src/utils/alchemy-fees.js')), 'Toolasha.Utils.alchemyFees'],
    [normalize(join(__dirname, 'src/utils/decompose-value.js')), 'Toolasha.Utils.decomposeValue'],
    [normalize(join(__dirname, 'src/utils/alchemy-shop-value.js')), 'Toolasha.Utils.alchemyShopValue'],
    [normalize(join(__dirname, 'src/utils/all-zones-snapshot.js')), 'Toolasha.Utils.allZonesSnapshot'],
    [normalize(join(__dirname, 'src/utils/asset-manifest.js')), 'Toolasha.Utils.assetManifest'],
    [normalize(join(__dirname, 'src/utils/background-work.js')), 'Toolasha.Utils.backgroundWork'],
    [normalize(join(__dirname, 'src/utils/battle-panel-monsters.js')), 'Toolasha.Utils.battlePanelMonsters'],
    [normalize(join(__dirname, 'src/utils/character-key.js')), 'Toolasha.Utils.characterKey'],
    [normalize(join(__dirname, 'src/utils/chest-import.js')), 'Toolasha.Utils.chestImport'],
    [normalize(join(__dirname, 'src/utils/chunked-history.js')), 'Toolasha.Utils.chunkedHistory'],
    // The skill checkpoints (ui bundle) and the ability checkpoints (market
    // bundle) both build one of these, and a `ChunkedHistory` registers its
    // sync merges at construction into a registry that must be the one
    // instance — a second copy of this module would register into whichever
    // registry its own bundle happened to import.
    [normalize(join(__dirname, 'src/utils/daily-checkpoints.js')), 'Toolasha.Utils.dailyCheckpoints'],
    [normalize(join(__dirname, 'src/utils/persisted-record.js')), 'Toolasha.Utils.persistedRecord'],
    // Combat clears the records, the consumables panel reads one of them, and
    // the sim bundle pulls it in transitively. Three copies would each hold
    // their own idea of what a Reset cleared.
    [normalize(join(__dirname, 'src/utils/cleared-record.js')), 'Toolasha.Utils.clearedRecord'],
    // The sync feature (ui bundle) asks it; market/guild/combat register into
    // it. One instance, or a pull would find an empty registry
    [normalize(join(__dirname, 'src/utils/sync-merge-registry.js')), 'Toolasha.Utils.syncMergeRegistry'],
    [normalize(join(__dirname, 'src/utils/react-click.js')), 'Toolasha.Utils.reactClick'],
    [normalize(join(__dirname, 'src/utils/consumable-forecast.js')), 'Toolasha.Utils.consumableForecast'],
    [normalize(join(__dirname, 'src/utils/csv-export.js')), 'Toolasha.Utils.csvExport'],
    [normalize(join(__dirname, 'src/utils/deferred-load.js')), 'Toolasha.Utils.deferredLoad'],
    [normalize(join(__dirname, 'src/utils/drop-sources.js')), 'Toolasha.Utils.dropSources'],
    [normalize(join(__dirname, 'src/utils/dungeon-key-forecast.js')), 'Toolasha.Utils.dungeonKeyForecast'],
    [normalize(join(__dirname, 'src/utils/dungeon-keys.js')), 'Toolasha.Utils.dungeonKeys'],
    // The party's key rows (yours from the bag, a member's from the key-count message): the
    // consumables panel (ui) and the overlay's Consumables tile (combat) draw the same ones
    [normalize(join(__dirname, 'src/utils/dungeon-party-keys.js')), 'Toolasha.Utils.dungeonPartyKeys'],
    [normalize(join(__dirname, 'src/utils/dungeon-level-gap.js')), 'Toolasha.Utils.dungeonLevelGap'],
    // The dungeon chest expectation and its refinement-chest split, reached
    // from the combat bundle (the ROI board) and the sim bundle (expected drops)
    // since they were made to share one level-gap reading
    [normalize(join(__dirname, 'src/utils/dungeon-chest-luck.js')), 'Toolasha.Utils.dungeonChestLuck'],
    [normalize(join(__dirname, 'src/utils/equipment-savings.js')), 'Toolasha.Utils.equipmentSavings'],
    [normalize(join(__dirname, 'src/utils/equipment-savings-lock.js')), 'Toolasha.Utils.equipmentSavingsLock'],
    [normalize(join(__dirname, 'src/utils/equipment-savings-claims.js')), 'Toolasha.Utils.equipmentSavingsClaims'],
    // Read by the market bundle only; it lives here to keep that one under the 2 MiB limit
    [normalize(join(__dirname, 'src/utils/market-volume-stats-math.js')), 'Toolasha.Utils.marketVolumeStatsMath'],
    // Pure helpers the market and actions bundles both read; here for the same reason
    [normalize(join(__dirname, 'src/utils/self-use-alchemy.js')), 'Toolasha.Utils.selfUseAlchemy'],
    [normalize(join(__dirname, 'src/utils/game-server.js')), 'Toolasha.Utils.gameServer'],
    [normalize(join(__dirname, 'src/utils/tester-shop.js')), 'Toolasha.Utils.testerShop'],
    // A party member's cached-profile age and gear check, read by the sim bundle (the in-game
    // sim) and the combat bundle (the external-sim exports)
    [normalize(join(__dirname, 'src/utils/shared-profile-status.js')), 'Toolasha.Utils.sharedProfileStatus'],
    [normalize(join(__dirname, 'src/utils/tester-shop-nav.js')), 'Toolasha.Utils.testerShopNav'],
    [normalize(join(__dirname, 'src/utils/bestiary.js')), 'Toolasha.Utils.bestiary'],
    // The planner (sim bundle) writes the target the alert (ui bundle) reads
    [normalize(join(__dirname, 'src/utils/bestiary-target.js')), 'Toolasha.Utils.bestiaryTarget'],
    // The game's Difficulty pick, read by the task cards and the Task Statistics rows
    [normalize(join(__dirname, 'src/utils/zone-tier-memory.js')), 'Toolasha.Utils.zoneTierMemory'],
    // The All Zones Score (sim bundle), which the task cards' Best Score tier search (ui bundle) ranks by
    [normalize(join(__dirname, 'src/utils/zone-score.js')), 'Toolasha.Utils.zoneScore'],
    [normalize(join(__dirname, 'src/utils/game-text.js')), 'Toolasha.Utils.gameText'],
    [normalize(join(__dirname, 'src/utils/guild-credit-pricing.js')), 'Toolasha.Utils.guildCreditPricing'],
    [normalize(join(__dirname, 'src/utils/item-icon.js')), 'Toolasha.Utils.itemIcon'],
    [normalize(join(__dirname, 'src/utils/key-ledger.js')), 'Toolasha.Utils.keyLedger'],
    // What an untradable cape is worth: read by the ui, market, actions and sim bundles through one setting
    [normalize(join(__dirname, 'src/utils/untradable-cape.js')), 'Toolasha.Utils.untradableCape'],
    [normalize(join(__dirname, 'src/utils/untradable-cape-cost.js')), 'Toolasha.Utils.untradableCapeCost'],
    [normalize(join(__dirname, 'src/utils/mobile.js')), 'Toolasha.Utils.mobile'],
    [normalize(join(__dirname, 'src/utils/number-parser.js')), 'Toolasha.Utils.numberParser'],
    [normalize(join(__dirname, 'src/utils/party-lint.js')), 'Toolasha.Utils.partyLint'],
    [normalize(join(__dirname, 'src/utils/profile-command.js')), 'Toolasha.Utils.profileCommand'],
    // One store of captured loadouts: the entrypoint starts the capture and the sim (and the
    // trial checker) read it, so a copy per bundle would read an empty store
    [normalize(join(__dirname, 'src/utils/view-loadout.js')), 'Toolasha.Utils.viewLoadout'],
    // The guild bundle records opened trial profiles and its Trial Sim consumes the same session store.
    // Utils loads before it, so the captures stay shared in production too.
    [
        normalize(join(__dirname, 'src/features/guild/guild-trial-simulation-inputs.js')),
        'Toolasha.Utils.guildTrialSimulationInputs',
    ],
    // Filled from the combat bundle (Statistics popup) and the ui bundle (loot log)
    // Reached from the combat bundle and, since the guild library split off it, the guild bundle. Each keeps
    // module state, so one copy here: the per-name class overrides and player colors (each a name-keyed store
    // loaded once), the open player menu, and the ability-effect index built from game data.
    [normalize(join(__dirname, 'src/utils/class-override.js')), 'Toolasha.Utils.classOverride'],
    [normalize(join(__dirname, 'src/utils/player-colors.js')), 'Toolasha.Utils.playerColors'],
    [normalize(join(__dirname, 'src/utils/player-menu.js')), 'Toolasha.Utils.playerMenu'],
    [normalize(join(__dirname, 'src/utils/ability-effects.js')), 'Toolasha.Utils.abilityEffects'],
    [normalize(join(__dirname, 'src/utils/chat-fill.js')), 'Toolasha.Utils.chatFill'],
    [normalize(join(__dirname, 'src/utils/progress-eta.js')), 'Toolasha.Utils.progressEta'],
    [normalize(join(__dirname, 'src/utils/room-skills.js')), 'Toolasha.Utils.roomSkills'],
    [normalize(join(__dirname, 'src/utils/table-columns.js')), 'Toolasha.Utils.tableColumns'],
    [normalize(join(__dirname, 'src/utils/watchlist.js')), 'Toolasha.Utils.watchlist'],
    // The runtime accessors over window.Toolasha itself (see part C of the
    // shared-state work). One shared copy keeps reach-throughs greppable at
    // runtime; core still carries its own inline copy because it loads first.
    [normalize(join(__dirname, 'src/utils/bundle-bridge.js')), 'Toolasha.Utils.bundleBridge'],
    // Risk of Ruin: the panel lives in ui, and market-depth-cap.js (market) reads the last
    // computed cost-per-action off it, so every module the panel pulls in is reachable from
    // both bundles. The worker manager holds the pool singleton — a second copy would spin up
    // a second set of workers.
    [normalize(join(__dirname, 'src/utils/risk-of-ruin-engine.js')), 'Toolasha.Utils.riskOfRuinEngine'],
    [normalize(join(__dirname, 'src/utils/risk-of-ruin-worker-manager.js')), 'Toolasha.Utils.riskOfRuinWorkerManager'],
    [normalize(join(__dirname, 'src/utils/optimal-bankroll-share.js')), 'Toolasha.Utils.optimalBankrollShare'],
    [
        normalize(join(__dirname, 'src/utils/risk-of-ruin-adapters/alchemy-adapter.js')),
        'Toolasha.Utils.riskOfRuinAlchemyAdapter',
    ],
    [
        normalize(join(__dirname, 'src/utils/risk-of-ruin-adapters/dungeon-chest-adapter.js')),
        'Toolasha.Utils.riskOfRuinDungeonChestAdapter',
    ],
    [
        normalize(join(__dirname, 'src/utils/risk-of-ruin-adapters/enhancement-adapter.js')),
        'Toolasha.Utils.riskOfRuinEnhancementAdapter',
    ],
]);

// The combat simulator engine, which is its own bundle.
// About a megabyte of source reached into by four features across three bundles;
// left inline it was copied into each of them, and both the combat and the UI
// bundle carried the same `Monster` class while sitting a few kilobytes under
// the bundle-size ceiling (2.5 MiB in CI — a duplication guard, not a hosting limit).
//
// The simulator is two libraries that both fill `window.Toolasha.Sim`, so no reader changes:
// - sim (`src/libraries/sim.js`): the engine, the adapter, the runners and the worker source, plus every shared
//   module the interface also reaches (`simUiCrossingGlobals`);
// - simui (`src/libraries/simui.js`), loaded right after it: the Combat Sim and Lab interfaces and everything only
//   they use (`simUiOwnedGlobals`). It reaches back into the sim library through the globals below.
// Split in two because the one library had grown to 99.7% of the @require ceiling, carrying the engine twice (as
// code and as the worker's source string).
// The modules the simui library owns: the interface panels the other bundles reach.
const simUiOwnedGlobals = new Map([
    [normalize(join(__dirname, 'src/features/combat-sim/combat-sim.js')), 'Toolasha.Sim.combatSim'],
    [normalize(join(__dirname, 'src/features/combat-sim/lab-sim.js')), 'Toolasha.Sim.labSim'],
    [normalize(join(__dirname, 'src/features/combat-sim/combat-sim-ui.js')), 'Toolasha.Sim.combatSimUI'],
]);

// The modules the sim library owns, which every later bundle (and the simui library) reaches through a global.
const simEngineGlobals = new Map([
    [normalize(join(__dirname, 'src/features/combat-sim/combat-sim-adapter.js')), 'Toolasha.Sim.combatSimAdapter'],
    [normalize(join(__dirname, 'src/features/combat-sim/combat-sim-runner.js')), 'Toolasha.Sim.combatSimRunner'],
    // The ability tooltip (combat bundle) needs it, and it pulls Player and the
    // adapter behind it — inline that is the whole engine copied into combat.
    [
        normalize(join(__dirname, 'src/features/combat-sim/ability-timing-calculator.js')),
        'Toolasha.Sim.abilityTimingCalculator',
    ],
    [normalize(join(__dirname, 'src/features/combat-sim/engine/wilson.js')), 'Toolasha.Sim.wilson'],
    [normalize(join(__dirname, 'src/features/combat-sim/engine/game-data.js')), 'Toolasha.Sim.gameData'],
    [normalize(join(__dirname, 'src/features/combat-sim/engine/monster.js')), 'Toolasha.Sim.monster'],
    // The Switch weapon panel lives in the combat bundle (the sim bundle sits at the @require ceiling) and reaches
    // these sim-side modules through the Sim globals rather than carrying a second copy of each.
    [normalize(join(__dirname, 'src/features/combat-sim/upgrade-advisor.js')), 'Toolasha.Sim.upgradeAdvisor'],
    [normalize(join(__dirname, 'src/features/combat-sim/food-optimizer.js')), 'Toolasha.Sim.foodOptimizer'],
    [normalize(join(__dirname, 'src/features/combat-sim/build-guide.js')), 'Toolasha.Sim.buildGuide'],
    [normalize(join(__dirname, 'src/features/combat-sim/self-enhance-ladder.js')), 'Toolasha.Sim.selfEnhanceLadder'],
    [
        normalize(join(__dirname, 'src/features/combat-sim/sim-performance-settings.js')),
        'Toolasha.Sim.simPerformanceSettings',
    ],
    [normalize(join(__dirname, 'src/features/combat-sim/engine/task-damage-mode.js')), 'Toolasha.Sim.taskDamageMode'],
    [normalize(join(__dirname, 'src/features/combat-sim/engine/rng.js')), 'Toolasha.Sim.rng'],
]);

/**
 * Modules that live in the sim library only because the simui library imports them: the two share them, and
 * the earlier library has to carry them. Only the simui build treats these as external (the later bundles keep
 * their own imports as before), and `src/libraries/sim.js` must publish each global as the whole module
 * namespace, since the simui library may read any export.
 * A module that holds state (`Toolasha.Sim.*` here) must stay a single copy, which is the point of listing it.
 */
export const simUiCrossingGlobals = new Map(
    [
        ['src/utils/patch-gate.js', 'patchGate'],
        ['src/utils/patch-markers.js', 'patchMarkers'],
        ['src/utils/yield-to-browser.js', 'yieldToBrowser'],
        ['src/utils/mirror-route.js', 'mirrorRoute'],
        ['src/utils/ironcow-valuation.js', 'ironcowValuation'],
        ['src/utils/ability-level-step.js', 'abilityLevelStep'],
        ['src/utils/achievement-combat-buffs.js', 'achievementCombatBuffs'],
        ['src/utils/talisman-bonuses.js', 'talismanBonuses'],
        ['src/utils/combat-actions.js', 'combatActions'],
        ['src/utils/talisman-line-sets.js', 'talismanLineSets'],
        ['src/utils/talisman-belt-aliases.js', 'talismanBeltAliases'],
        ['src/features/enhancement/enhancement-params-source.js', 'enhancementParamsSource'],
        ['src/features/guild/guild-token-value.js', 'guildTokenValue'],
        ['src/features/combat/labyrinth-formulas.js', 'labyrinthFormulas'],
        ['src/features/combat-sim/lab-token-buffs.js', 'labTokenBuffs'],
        ['src/features/combat-sim/all-zones-runner.js', 'allZonesRunner'],
        ['src/features/combat-sim/engine/extra-buffs.js', 'extraBuffs'],
        ['src/features/combat-sim/engine/sim-result.js', 'simResult'],
        ['src/features/combat-sim/same-fight.js', 'sameFight'],
        ['src/utils/loadout-equipment.js', 'loadoutEquipment'],
        ['src/features/combat-sim/upgrade-fold.js', 'upgradeFold'],
        ['src/features/combat-sim/early-stop.js', 'earlyStop'],
        ['src/features/combat-sim/trigger-tuning.js', 'triggerTuning'],
        ['src/features/combat-sim/upgrade-checkpoint.js', 'upgradeCheckpoint'],
        ['src/features/combat-sim/sim-talisman-edit.js', 'simTalismanEdit'],
        ['src/features/combat-sim/talisman-upgrade-candidates.js', 'talismanUpgradeCandidates'],
        ['src/features/combat-sim/ability-order.js', 'abilityOrder'],
        ['src/features/combat-sim/direct-enhancement-cost.js', 'directEnhancementCost'],
        ['src/features/combat-sim/labyrinth-level-finder.js', 'labyrinthLevelFinder'],
        ['src/features/combat-sim/skilling-sim-helpers.js', 'skillingSimHelpers'],
        ['src/features/combat-sim/skilling-gear-candidates.js', 'skillingGearCandidates'],
        ['src/features/combat-sim/labyrinth-upgrade-levels.js', 'labyrinthUpgradeLevels'],
        ['src/features/combat-sim/engine/player.js', 'enginePlayer'],
        ['src/features/combat-sim/engine/talisman-combat.js', 'engineTalismanCombat'],
    ].map(([path, name]) => [normalize(join(__dirname, path)), `Toolasha.Sim.${name}`])
);

// Every module a later bundle reaches through the Sim namespace.
const simExternalGlobals = new Map([...simEngineGlobals, ...simUiOwnedGlobals]);

/**
 * The modules the simui library owns, mapped to that library: their globals read `Toolasha.Sim.*`, which would
 * name the sim library as their owner.
 */
export const libraryOwnerOverrides = new Map([...simUiOwnedGlobals.keys()].map((path) => [path, 'simui']));

// Combat feature modules imported cross-library (by ui)
// Must be external so they reference the shared Combat.* globals instead of bundling duplicates
const combatFeatureExternals = new Map([
    // loadout-snapshot is accessed lazily at runtime via window.Toolasha.Combat.loadoutSnapshot
    // The collector is a stateful singleton fed by the websocket: a second copy in
    // another bundle would sit there receiving nothing, so it is shared rather
    // than duplicated. The calculator comes with it because they are read together.
    [
        normalize(join(__dirname, 'src/features/combat-stats/combat-stats-data-collector.js')),
        'Toolasha.Combat.combatStatsDataCollector',
    ],
    [
        normalize(join(__dirname, 'src/features/combat-stats/combat-stats-calculator.js')),
        'Toolasha.Combat.combatStatsCalculator',
    ],
    // Both are stateful singletons fed by the websocket, so a second copy in
    // another bundle would sit there receiving nothing and report zeroes
    [normalize(join(__dirname, 'src/features/combat/combat-dps.js')), 'Toolasha.Combat.combatDPS'],
    [normalize(join(__dirname, 'src/features/combat/combat-drop-luck.js')), 'Toolasha.Combat.combatDropLuck'],
    [normalize(join(__dirname, 'src/features/combat/damage-tracker.js')), 'Toolasha.Combat.damageTracker'],
    [normalize(join(__dirname, 'src/features/combat/damage-taken-tracker.js')), 'Toolasha.Combat.damageTakenTracker'],
    // The tax toggle's flag lives at module scope: with a ui-bundle copy the
    // toggle flipped one flag while the income calculator read the other, so
    // Tax On/Off did nothing until a reload.
    [normalize(join(__dirname, 'src/features/combat-stats/sales-tax-view.js')), 'Toolasha.Combat.salesTaxView'],
    // Its target-restore cache is per copy; two copies raced each other's
    // load-in-flight guard from the DPS and Sim Accuracy panels.
    [normalize(join(__dirname, 'src/features/combat/combat-record-control.js')), 'Toolasha.Combat.combatRecordControl'],
    // The defaults popup reads and REWRITES the simulator's per-loadout scroll
    // selections; the ui bundle's uninitialized copy showed everything blank
    // and saved that blankness over the real record.
    [normalize(join(__dirname, 'src/features/combat/scroll-simulator-ui.js')), 'Toolasha.Combat.scrollSimulatorUI'],
]);

// Combat modules the guild bundle reads, published as module namespaces because the guild modules
// import named helpers from them. Only the guild bundle loads them this way: it loads after combat,
// so the global already holds the live module when its iife runs.
const combatExternalsForGuild = new Map([
    // The saved meter history: index and body caches, load queues and list ui state at module scope.
    // The trial scoreboard and trial history write and draw the same history the DPS panel does, so a
    // second copy would be a second, stale cache of one store.
    [normalize(join(__dirname, 'src/features/combat/meter-history.js')), 'Toolasha.Combat.meterHistory'],
    // The boss-debuff strip borrows three helpers from the buff bars; compiled inline, the guild bundle
    // would also construct a second, never-initialized CombatUnitBuffBars.
    [
        normalize(join(__dirname, 'src/features/combat/combat-unit-buff-bars.js')),
        'Toolasha.Combat.combatUnitBuffBarsModule',
    ],
]);

// Guild feature modules imported cross-library (by ui)
// Imports of these five guild roots from the ui bundle would drag the ENTIRE guild
// feature graph into it as dead inline copies (~30 modules; the live ones all run
// in the guild bundle). Externalizing the roots prunes the whole subtree.
const guildFeatureExternals = new Map([
    [normalize(join(__dirname, 'src/features/guild/guild-token-value.js')), 'Toolasha.Guild.guildTokenValue'],
    [normalize(join(__dirname, 'src/features/guild/guild-trial-recorder.js')), 'Toolasha.Guild.guildTrialExport'],
    [normalize(join(__dirname, 'src/features/guild/guild-trials-store.js')), 'Toolasha.Guild.guildTrialStore'],
    [normalize(join(__dirname, 'src/features/guild/guild-xp-tracker.js')), 'Toolasha.Guild.guildXPTracker'],
    [normalize(join(__dirname, 'src/features/guild/guild-trials.js')), 'Toolasha.Guild.guildTrialsModule'],
]);

// Market modules imported cross-library (by combat, actions, ui)
// Must be external so they reference the shared Market.* globals instead of bundling duplicates
const marketExternalGlobals = new Map([
    [
        normalize(join(__dirname, 'src/features/market/expected-value-calculator.js')),
        'Toolasha.Market.expectedValueCalculator',
    ],
    [normalize(join(__dirname, 'src/features/market/profit-calculator.js')), 'Toolasha.Market.profitCalculator'],
    [
        normalize(join(__dirname, 'src/features/market/alchemy-profit-calculator.js')),
        'Toolasha.Market.alchemyProfitCalculator',
    ],
    // Not market features, but they live here because of load order. Both are
    // pure calculators reached by seven modules across the actions, combat and
    // ui bundles, and the market bundle already pulls them in through
    // market-sort and tooltip-prices — so market is the earliest @require that
    // has them, and the only bundle that can own them without a forward
    // reference. Left inline they were copied whole into every bundle that
    // imports them, which is ~29 KB of source each time and the largest single
    // contributor to the ui bundle sitting over its bundle-size ceiling (2.5 MiB in CI — a duplication guard, not a hosting limit).
    // The pooled market history: fetched by the mooket panel, read by the goal
    // planner in the actions bundle to bound a rate by how fast its output sells.
    // The API is a cache in front of a third-party server, so two copies means
    // two caches and twice the requests.
    [
        normalize(join(__dirname, 'src/features/market/mooket/market-history-api.js')),
        'Toolasha.Market.marketHistoryAPI',
    ],
    [
        normalize(join(__dirname, 'src/features/market/mooket/market-history-data.js')),
        'Toolasha.Market.marketHistoryData',
    ],
    // The decompose-chain arithmetic and its per-snapshot caches: the marketplace sort
    // (market bundle) and the Best Items tab (actions bundle) rank by it, and two copies
    // would be two sets of caches priced separately.
    [normalize(join(__dirname, 'src/utils/decompose-chain-value.js')), 'Toolasha.Market.decomposeChainValue'],
    // The retransmute figure and its per-snapshot caches: the Best Items tab (actions bundle) ranks by it, and the
    // Alchemy Lookup (market bundle) values an output by it, so two copies would be two sets of caches
    [normalize(join(__dirname, 'src/utils/retransmute-value.js')), 'Toolasha.Market.retransmuteValue'],
    [normalize(join(__dirname, 'src/features/actions/gathering-profit.js')), 'Toolasha.Market.gatheringProfit'],
    [normalize(join(__dirname, 'src/features/actions/production-profit.js')), 'Toolasha.Market.productionProfit'],
    // A stateful singleton holding the chest tally, reached by the settings
    // panel's Treasure button (ui bundle). Left inline, the ui bundle carried a
    // second, never-initialized tracker whose module-scope registerRow won the
    // overlay's 'treasure' row — so the tile and the panel it opened were blank
    // while the real ledger sat in the market bundle.
    [normalize(join(__dirname, 'src/features/inventory/treasure-tracker.js')), 'Toolasha.Market.treasureTracker'],
    // A stateful singleton that mirrors the inventory and folds in gathering/key/drink
    // movements as they happen, initialized once by networth/index.js. The actions bundle's
    // action-time-display.js reads it synchronously for the "so far this run" row and the ui
    // bundle's prediction-calibration.js awaits it for a live fallback; left inline, either
    // copy sits with isActive false forever and answers null, which is indistinguishable from
    // "nothing recorded" (the row read "started before recording" though the owner copy was
    // actively recording).
    [normalize(join(__dirname, 'src/features/networth/item-flow-recorder.js')), 'Toolasha.Market.itemFlowRecorder'],
    // The recorded net worth series, loaded once by networth/index.js. The roadmap (actions bundle) reads it for the
    // other income; an inline copy would never be initialized and would answer with no history at all
    [normalize(join(__dirname, 'src/features/networth/networth-history.js')), 'Toolasha.Market.networthHistory'],
    // The self-use keep list: cached per character, read by the item tooltip and edited from
    // the settings panel's review list (ui bundle). Left inline, the settings copy's removals
    // would land in a cache the tooltip never reads.
    [normalize(join(__dirname, 'src/features/market/self-use-wanted.js')), 'Toolasha.Market.selfUseWanted'],
    // The item tooltip's own-use pricing and decompose-chain walker, which the Best Items
    // own-stock sort (actions bundle) calls so its figure is the tooltip's. Left inline the
    // actions bundle carried a whole second tooltip module and its singleton.
    [normalize(join(__dirname, 'src/features/market/tooltip-prices.js')), 'Toolasha.Market.tooltipPrices'],
    // The Best Items Lookup tab's figures (actions bundle) share the "Instead of buying" lines'
    // calculator-run caches and price listeners. Left inline, the actions bundle would carry a
    // second instead-of-buying module with its own caches, priced and invalidated separately.
    [normalize(join(__dirname, 'src/features/market/alchemy-lookup.js')), 'Toolasha.Market.alchemyLookup'],
]);

const buildGlobals = (globalsMap) => Object.fromEntries(globalsMap.entries());
const buildExternal = (globalsMap) => (id) => globalsMap.has(normalizeModuleId(id));

// Custom plugin to import CSS as raw strings
/**
 * Embed the newest part of the fork-changelog section as a virtual module.
 *
 * The what's-new popup wants to show what changed, and CHANGELOG.md is where
 * that is already written — maintaining a second copy in code would drift by
 * the second release. The "## Unreleased" section is what a build's user is
 * actually receiving, but that heading is never rotated, so the section holds
 * every change since the fork diverged; what ships is its newest entries, whole,
 * as far back as the last few releases' markers reach and capped beyond that.
 * `sliceForkChangelog` owns that choice and is tested directly.
 *
 * What ships is exactly what the panel shows, which is also what its "Copy
 * changelog" button copies — including the line naming what was left out, so a
 * pasted copy is not silently partial.
 */
function changelogPlugin() {
    const id = 'virtual:fork-changelog';
    return {
        name: 'fork-changelog',
        resolveId(source) {
            return source === id ? `\0${id}` : null;
        },
        load(moduleId) {
            if (moduleId !== `\0${id}`) return null;
            let text = '';
            try {
                text = sliceForkChangelog(readFileSync('CHANGELOG.md', 'utf-8')).text;
            } catch {
                text = '';
            }
            return `export default ${JSON.stringify(text)};`;
        },
    };
}

/**
 * Embed the whole newcomer overview as a virtual module.
 *
 * The what's-new popup greets a fresh install — and someone arriving from
 * upstream Toolasha — with an at-a-glance tour of what this fork adds. That copy
 * lives in OVERVIEW.md so it can be edited as prose rather than buried in code;
 * the whole file ships, capped so it cannot balloon the bundle.
 */
function overviewPlugin() {
    const id = 'virtual:fork-overview';
    return {
        name: 'fork-overview',
        resolveId(source) {
            return source === id ? `\0${id}` : null;
        },
        load(moduleId) {
            if (moduleId !== `\0${id}`) return null;
            let text = '';
            try {
                text = readFileSync('OVERVIEW.md', 'utf-8');
            } catch {
                text = '';
            }
            return `export default ${JSON.stringify(text.slice(0, 20000))};`;
        },
    };
}

function cssRawPlugin() {
    const suffix = '?raw';
    return {
        name: 'css-raw',
        resolveId(source, importer) {
            if (source.endsWith(suffix)) {
                // Resolve relative to importer
                if (importer) {
                    const basePath = dirname(importer);
                    const cssPath = join(basePath, source.replace(suffix, ''));
                    return cssPath + suffix; // Keep marker for load phase
                }
            }
            return null;
        },
        load(id) {
            if (id.endsWith(suffix)) {
                const cssPath = id.replace(suffix, '');
                const css = readFileSync(cssPath, 'utf-8');
                return `export default ${JSON.stringify(css)};`;
            }
            return null;
        },
    };
}

/**
 * Custom plugin to bundle JS worker entry points into inline strings.
 * Import with '?worker' suffix: import code from './my-worker.js?worker';
 * The imported value is the bundled worker source as a string.
 *
 * The library's own terser pass cannot reach inside that string, so a release build minifies the
 * worker here, with the same settings. Left raw, the combat sim worker alone was ~430 KB of
 * comments and indentation inside toolasha-sim.js, which sat at 99% of the 2 MiB @require ceiling.
 * @param {{minify?: boolean}} [options] - `minify`: run terser over the worker source
 */
function workerBundlePlugin({ minify = false } = {}) {
    const suffix = '?worker';
    const cache = new Map();
    return {
        name: 'worker-bundle',
        resolveId(source, importer) {
            if (source.endsWith(suffix)) {
                if (importer) {
                    const basePath = dirname(importer);
                    const workerPath = join(basePath, source.replace(suffix, ''));
                    return workerPath + suffix;
                }
            }
            return null;
        },
        async load(id) {
            if (!id.endsWith(suffix)) return null;

            const entryPath = id.replace(suffix, '');

            // Cache to avoid re-bundling on watch rebuilds within same run
            if (cache.has(entryPath)) return cache.get(entryPath);

            // Bundle the worker entry with its own rollup build
            const bundle = await rollup({
                input: entryPath,
                plugins: [resolve({ browser: true, preferBuiltins: false }), commonjs()],
                // Suppress circular dependency warnings from heap-js
                onwarn(warning, warn) {
                    if (warning.code === 'CIRCULAR_DEPENDENCY') return;
                    warn(warning);
                },
            });

            const { output } = await bundle.generate({
                format: 'iife',
                name: 'CombatSimWorker',
                plugins: minify ? [terser(terserOptions())] : [],
            });

            const code = output[0].code;
            const result = `export default ${JSON.stringify(code)};`;
            cache.set(entryPath, result);
            return result;
        },
    };
}

// Check if we should build for production (multi-bundle)
const isProduction = process.env.BUILD_MODE === 'production';
const buildTarget = process.env.BUILD_TARGET || 'dev';
const devOutputFile = buildTarget === 'dev-standalone' ? 'dist/Toolasha-dev.user.js' : 'dist/Toolasha.user.js';

/**
 * When this build was made.
 *
 * The dev script and the published one carry the same @name and the same
 * @version, so Tampermonkey cannot tell them apart and neither can you — a stale
 * install looks exactly like a fresh one that is missing a feature. This stamp
 * is the difference: whatever the console prints is what is actually running.
 */
const buildStamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

/**
 * The @version the dev bundle installs under.
 *
 * The dev script and the published one share a @name and a @version, so once a
 * release ships its number (say 2.93.0) a dev build of the same number reads as
 * "already installed" — Tampermonkey will not replace 2.93.0 with 2.93.0, and a
 * fresh dev file silently keeps the old code. Appending the build stamp as a
 * fourth version segment (2.93.0.20260810213045) makes every dev build sort
 * newer than the release and newer than the last dev build, so a reinstall always
 * takes. A later real release (2.94.0) still supersedes it, comparing higher at
 * the minor segment. Only the standalone dev file is stamped; the published
 * header is left exactly as release-please wrote it.
 */
const devHeader =
    buildTarget === 'dev-standalone'
        ? userscriptHeader.replace(/(@version\s+)(\S+)/, `$1$2.${buildStamp.replace(/\D/g, '').slice(0, 14)}`)
        : userscriptHeader;

/**
 * Terser settings shared by every minified bundle. Keep the function and class
 * names — the codebase reads them at runtime (React-fiber traversal,
 * feature-registry lookups, error labels) — and let terser only strip
 * whitespace/comments and shorten the local scope.
 *
 * Comments: only `@license` / `@preserve` survive. The library banners carry an
 * `@license` line for that reason. A userscript header is a run of `//` lines,
 * each a comment of its own to terser, so one that is passed in as Rollup's
 * `banner` comes out as just its `@license` line; it goes in as terser's
 * `preamble` instead, which is emitted first and untouched.
 *
 * Output is ASCII (non-ASCII characters are escaped). Terser leaves a tagged template's raw text as written.
 * @param {string} [preamble] - Text to emit verbatim ahead of the minified code
 * @returns {Object} Options for @rollup/plugin-terser
 */
function terserOptions(preamble) {
    return {
        keep_classnames: true,
        keep_fnames: true,
        format: {
            comments: /@preserve|@license/,
            ascii_only: true,
            ...(preamble ? { preamble } : {}),
        },
    };
}

// Development build configuration (single bundle for local testing)
const devConfig = {
    input: 'src/dev-entrypoint.js',
    output: {
        file: devOutputFile,
        format: 'iife',
        name: 'Toolasha',
        // A minified dev build gets the header from terser's preamble instead
        ...(process.env.MINIFY ? {} : { banner: devHeader }),
        // The stamp lives on the namespace as well as in the console line: the
        // startup trace and health report print it, so a paste from a tab says
        // which dev build it was running instead of just the release number the
        // dev bundle shares with GreasyFork.
        outro:
            `console.log('[Toolasha] dev build ${buildStamp}');` +
            `if (typeof window !== 'undefined' && window.Toolasha) window.Toolasha.buildStamp = '${buildStamp}';`,
    },
    plugins: [
        cssRawPlugin(),
        changelogPlugin(),
        overviewPlugin(),
        workerBundlePlugin({ minify: Boolean(process.env.MINIFY) }),
        resolve({
            browser: true,
            preferBuiltins: false,
        }),
        commonjs(),
        // Opt-in: `MINIFY=1 npm run build:dev` produces a minified standalone,
        // the same terser settings the production bundles use, so the minified
        // code can be smoke-tested in-game before a release ships it. Off by
        // default so ordinary dev builds stay readable.
        ...(process.env.MINIFY ? [terser(terserOptions(devHeader))] : []),
        captureGlobalsPlugin(),
    ],
};

// Production build configuration (multi-bundle for Greasyfork)
const prodLibraries = [
    {
        key: 'core',
        input: 'src/libraries/core.js',
        output: {
            file: 'dist/libraries/toolasha-core.js',
            format: 'iife',
            name: 'ToolashaCore',
            banner: libraryHeaderCore,
        },
    },
    {
        key: 'utils',
        input: 'src/libraries/utils.js',
        output: {
            file: 'dist/libraries/toolasha-utils.js',
            format: 'iife',
            name: 'ToolashaUtils',
            banner: libraryHeaderUtils,
        },
    },
    {
        key: 'market',
        input: 'src/libraries/market.js',
        output: {
            file: 'dist/libraries/toolasha-market.js',
            format: 'iife',
            name: 'ToolashaMarket',
            banner: libraryHeaderMarket,
        },
    },
    {
        key: 'actions',
        input: 'src/libraries/actions.js',
        output: {
            file: 'dist/libraries/toolasha-actions.js',
            format: 'iife',
            name: 'ToolashaActions',
            banner: libraryHeaderActions,
        },
    },
    {
        key: 'sim',
        input: 'src/libraries/sim.js',
        output: {
            file: 'dist/libraries/toolasha-sim.js',
            format: 'iife',
            name: 'ToolashaSim',
            banner: libraryHeaderSim,
        },
    },
    {
        key: 'simui',
        input: 'src/libraries/simui.js',
        output: {
            file: 'dist/libraries/toolasha-simui.js',
            format: 'iife',
            name: 'ToolashaSimUI',
            banner: libraryHeaderSimUI,
        },
    },
    {
        key: 'combat',
        input: 'src/libraries/combat.js',
        output: {
            file: 'dist/libraries/toolasha-combat.js',
            format: 'iife',
            name: 'ToolashaCombat',
            banner: libraryHeaderCombat,
        },
    },
    {
        key: 'guild',
        input: 'src/libraries/guild.js',
        output: {
            file: 'dist/libraries/toolasha-guild.js',
            format: 'iife',
            name: 'ToolashaGuild',
            banner: libraryHeaderGuild,
        },
    },
    {
        key: 'ui',
        input: 'src/libraries/ui.js',
        output: {
            file: 'dist/libraries/toolasha-ui.js',
            format: 'iife',
            name: 'ToolashaUI',
            banner: libraryHeaderUI,
        },
    },
    {
        // Data only (the Combat Sim's test-server rules patch): imports nothing, so it needs no externals
        key: 'testrules',
        input: 'src/libraries/testrules.js',
        output: {
            file: 'dist/libraries/toolasha-testrules.js',
            format: 'iife',
            name: 'ToolashaTestRules',
            banner: libraryHeaderTestRules,
        },
    },
];

const prodEntrypoint = {
    input: 'src/entrypoint.js',
    output: {
        file: 'dist/Toolasha.user.js',
        format: 'iife',
        name: 'ToolashaEntrypoint',
    },
    // The entrypoint only uses window.Toolasha, so it needs no resolution
    // plugins — just the same minification as the libraries. Its userscript
    // header rides in as terser's preamble so the `// ==UserScript==` block
    // stays first and intact (see terserOptions).
    plugins: [terser(terserOptions(entrypointHeader)), captureGlobalsPlugin()],
};

/**
 * The @require order of the production libraries (library-headers/entrypoint.txt). A bundle can
 * reference another library's global only when that library loads BEFORE it: the reference is an
 * iife argument, read the moment the bundle loads.
 */
const LIBRARY_LOAD_ORDER = ['core', 'utils', 'sim', 'simui', 'market', 'actions', 'combat', 'guild', 'ui', 'testrules'];

/**
 * Stateful singletons that exactly one library owns, whichever bundle imports them.
 *
 * Each entry is a module that constructs a stateful singleton (listeners, caches, a loaded record)
 * and whose owner is the library its `global` names — the one that publishes it and runs its
 * initialize(). A bundle that imports one of these without being the owner must not compile a copy:
 * the copy is separately constructed, never initialized, and answers null/empty forever (PR #671).
 * How the import is routed depends on load order (see {@link singletonRouting}):
 * - the owner loads BEFORE the importing bundle: the module is external, an iife argument naming the
 *   owner's global;
 * - the owner loads AFTER it: the import resolves to a stand-in that reads the owner's instance
 *   lazily, on each access (an iife argument would throw at load).
 * The dev standalone is one bundle with a single copy, so it is not routed through here.
 *
 * `named` lists the owner's named exports that importers use when the global is the module namespace
 * rather than the default instance.
 *
 * scripts/check-bundle-sharing.mjs reads this map, so it can never drift from what the build does.
 *
 * @type {Map<string, {global: string, named?: string[]}>}
 */
export const singletonOwnership = new Map([
    // The market bundle's calculators and history cache, read directly by the utils and sim bundles that load
    // before it (they had been the "known debt" copies: a private, never-invalidated cache each)
    [
        normalize(join(__dirname, 'src/features/market/expected-value-calculator.js')),
        { global: 'Toolasha.Market.expectedValueCalculator' },
    ],
    [
        normalize(join(__dirname, 'src/features/market/alchemy-profit-calculator.js')),
        { global: 'Toolasha.Market.alchemyProfitCalculator' },
    ],
    [
        normalize(join(__dirname, 'src/features/market/mooket/market-history-api.js')),
        { global: 'Toolasha.Market.marketHistoryAPI' },
    ],
    [
        normalize(join(__dirname, 'src/features/actions/action-panel-sort.js')),
        { global: 'Toolasha.Actions.actionPanelSort' },
    ],
    [
        normalize(join(__dirname, 'src/features/crafting-plan/crafting-plan-walk.js')),
        { global: 'Toolasha.Actions.craftingPlanWalk' },
    ],
    [
        normalize(join(__dirname, 'src/features/market/mooket/market-price-store.js')),
        { global: 'Toolasha.Market.marketPriceStore' },
    ],
    [
        normalize(join(__dirname, 'src/features/combat/loadout-snapshot.js')),
        { global: 'Toolasha.Combat.loadoutSnapshot' },
    ],
    [
        normalize(join(__dirname, 'src/features/combat/scroll-simulator.js')),
        { global: 'Toolasha.Combat.scrollSimulator' },
    ],
    [
        normalize(join(__dirname, 'src/features/combat/labyrinth-run-ledger.js')),
        { global: 'Toolasha.Combat.labyrinthRunLedger' },
    ],
    [
        normalize(join(__dirname, 'src/features/combat/labyrinth-clear-rate.js')),
        { global: 'Toolasha.Combat.labyrinthClearRate' },
    ],
    // The Lab Sim's Run tab (simui) reaches the run forecast and the labyrinth records through this one object,
    // so none of them are compiled a second time into that library
    [
        normalize(join(__dirname, 'src/features/combat/labyrinth-run-engine.js')),
        { global: 'Toolasha.Combat.labyrinthRunEngine' },
    ],
    [
        normalize(join(__dirname, 'src/features/combat-stats/combat-stats-data-collector.js')),
        { global: 'Toolasha.Combat.combatStatsDataCollector' },
    ],
    // A namespace, not an instance: the importers use its named functions over the module's singleton
    [
        normalize(join(__dirname, 'src/features/profile/build-score-row.js')),
        {
            global: 'Toolasha.Combat.buildScoreRow',
            named: ['ensureOwnScore', 'scorePricingStamp', 'ownProfileData', 'buildFingerprint', 'readOwnScore'],
        },
    ],
    [
        normalize(join(__dirname, 'src/features/tasks/task-completion-tracker.js')),
        { global: 'Toolasha.UI.taskCompletionTracker' },
    ],
    [normalize(join(__dirname, 'src/features/actions/loot-log-history.js')), { global: 'Toolasha.UI.lootLogHistory' }],
    // Holds the player's protected-category list; the catalyst check asks it whether a press is its own. Both live
    // in the actions bundle now, so this routes nothing there; it stays so no later bundle compiles a second copy.
    // The global is the registration record, which carries `protectedCategoryFor` for this reason.
    [
        normalize(join(__dirname, 'src/features/alchemy/alchemy-action-protection.js')),
        { global: 'Toolasha.Actions.alchemyActionProtection' },
    ],
    // The alchemy history trackers: the calibration panel (ui) imports each registration record, which carries
    // `loadSessions` for this reason.
    [
        normalize(join(__dirname, 'src/features/alchemy/transmute-history-tracker.js')),
        { global: 'Toolasha.Actions.transmuteHistoryTracker' },
    ],
    [
        normalize(join(__dirname, 'src/features/alchemy/coinify-history-tracker.js')),
        { global: 'Toolasha.Actions.coinifyHistoryTracker' },
    ],
    [
        normalize(join(__dirname, 'src/features/alchemy/decompose-history-tracker.js')),
        { global: 'Toolasha.Actions.decomposeHistoryTracker' },
    ],
    [
        normalize(join(__dirname, 'src/features/notifications/market-undercut-alerts.js')),
        { global: 'Toolasha.UI.marketUndercutAlerts' },
    ],
    // The live guild trial stream. The combat bundle's unit badges and monster stat check read it, and the
    // guild bundle loads after combat, so combat gets the stand-in: `.active`/`.tier`/`.participants` read the
    // instance live, and `liveTrialSplit` is a method on the instance for this reason.
    [
        normalize(join(__dirname, 'src/features/guild/guild-trial-damage.js')),
        { global: 'Toolasha.Guild.guildTrialDamage', named: ['liveTrialSplit'] },
    ],
]);

/**
 * How one bundle reaches the singletons it does not own.
 * @param {string} bundleKey - Library key, e.g. 'actions'
 * @returns {{externals: Map<string, string>, standIns: Map<string, {global: string, named?: string[]}>}}
 *   `externals`: module path → owner global, for owners that load before the bundle;
 *   `standIns`: module path → entry, for owners that load after it
 */
export function singletonRouting(bundleKey) {
    const position = LIBRARY_LOAD_ORDER.indexOf(bundleKey);
    const externals = new Map();
    const standIns = new Map();
    for (const [modulePath, entry] of singletonOwnership) {
        const owner = entry.global.match(/^Toolasha\.([A-Za-z]+)\./)?.[1]?.toLowerCase();
        const ownerPosition = LIBRARY_LOAD_ORDER.indexOf(owner);
        if (ownerPosition === -1 || ownerPosition === position) continue;
        if (ownerPosition < position) externals.set(modulePath, entry.global);
        else standIns.set(modulePath, entry);
    }
    return { externals, standIns };
}

/**
 * Routes an import of a singleton whose owner loads AFTER this bundle to a stand-in that reads the
 * owner's live instance on each access.
 *
 * Most such importers already read `ownerAccessor() || bundledCopy`, importing the module only as the
 * fallback for the single-bundle dev build — and left alone, that import compiled a whole second copy
 * (and everything it drags in) into the release. The stand-in keeps the call sites unchanged: the
 * default export is a Proxy over `window.Toolasha.<Library>.<name>`, and any `named` exports forward
 * to the same object.
 *
 * @param {Map<string, {global: string, named?: string[]}>} standIns - From {@link singletonRouting}
 * @returns {import('rollup').Plugin} Rollup plugin
 */
export function singletonStandInPlugin(standIns) {
    const prefix = ' toolasha-stand-in:';
    return {
        name: 'singleton-stand-in',
        resolveId(source, importer) {
            if (!importer || !source.startsWith('.')) return null;
            const resolved = normalize(join(dirname(importer.split('?')[0]), source));
            return standIns.has(resolved) ? prefix + resolved : null;
        },
        load(id) {
            if (!id.startsWith(prefix)) return null;
            const entry = standIns.get(id.slice(prefix.length));
            const [, library, name] = entry.global.split('.');
            const named = (entry.named || [])
                .map(
                    (exportName) =>
                        `export const ${exportName} = (...args) => {
    const module = live();
    if (!module) throw new Error('[Toolasha] ${library}.${name} is not loaded yet');
    return module.${exportName}(...args);
};`
                )
                .join('\n');
            return `
const live = () => (typeof window !== 'undefined' ? window.Toolasha?.${library}?.${name} : null) || null;
export default new Proxy({}, {
    get(_target, key) {
        const module = live();
        const value = module ? module[key] : undefined;
        return typeof value === 'function' ? value.bind(module) : value;
    },
    set(_target, key, value) {
        const module = live();
        if (!module) return false;
        module[key] = value;
        return true;
    },
    has(_target, key) {
        const module = live();
        return module ? key in module : false;
    },
});
${named}
`;
        },
    };
}

const prodConfig = [
    ...prodLibraries.map((lib) => {
        const { key, ...libraryConfig } = lib;
        let external = null;
        let globals = null;
        // Owned singletons: the ones whose owner loads before this bundle are externals too, and the ones whose
        // owner loads after it are routed to stand-ins by a plugin below
        const { externals: ownedExternals, standIns } = singletonRouting(key);

        if (key === 'utils') {
            const utilsExternals = new Map([...coreExternalGlobals, ...ownedExternals]);
            external = buildExternal(utilsExternals);
            globals = buildGlobals(utilsExternals);
        } else if (key === 'sim') {
            // The engine is self-contained apart from core and utils; it must
            // NOT treat itself as external or the bundle would be empty
            const simExternals = new Map([...coreExternalGlobals, ...utilsExternalGlobals, ...ownedExternals]);
            external = buildExternal(simExternals);
            globals = buildGlobals(simExternals);
        } else if (key === 'simui') {
            // The interface reaches the engine, and the modules both share, through the earlier library's globals;
            // its own modules (simUiOwnedGlobals) must stay inline or the bundle would be empty
            const simUiExternals = new Map([
                ...coreExternalGlobals,
                ...utilsExternalGlobals,
                ...simEngineGlobals,
                ...simUiCrossingGlobals,
                ...ownedExternals,
            ]);
            external = buildExternal(simUiExternals);
            globals = buildGlobals(simUiExternals);
        } else if (key === 'market') {
            const marketExternals = new Map([
                ...coreExternalGlobals,
                ...utilsExternalGlobals,
                ...simExternalGlobals,
                ...ownedExternals,
            ]);
            external = buildExternal(marketExternals);
            globals = buildGlobals(marketExternals);
        } else if (key === 'testrules') {
            // Data only: nothing to route
        } else if (key !== 'core') {
            // actions, combat, guild, ui — need core + utils + sim + market externals
            const allExternals = new Map([
                ...coreExternalGlobals,
                ...utilsExternalGlobals,
                ...simExternalGlobals,
                ...marketExternalGlobals,
                ...ownedExternals,
            ]);
            // ui and actions also treat combat feature singletons as externals to avoid duplicate instances,
            // and so does guild, which loads after combat
            if (key === 'ui' || key === 'actions' || key === 'guild') {
                for (const [k, v] of combatFeatureExternals) allExternals.set(k, v);
            }
            if (key === 'guild') {
                for (const [k, v] of combatExternalsForGuild) allExternals.set(k, v);
            }
            // ui loads after guild, so the guild roots are globals there
            if (key === 'ui') {
                for (const [k, v] of guildFeatureExternals) allExternals.set(k, v);
            }
            external = buildExternal(allExternals);
            globals = buildGlobals(allExternals);
        }

        return {
            ...libraryConfig,
            external: external || undefined,
            output: {
                ...libraryConfig.output,
                ...(globals ? { globals } : {}),
            },
            plugins: [
                ...(standIns.size > 0 ? [singletonStandInPlugin(standIns)] : []),
                cssRawPlugin(),
                changelogPlugin(),
                overviewPlugin(),
                workerBundlePlugin({ minify: true }),
                resolve({
                    browser: true,
                    preferBuiltins: false,
                }),
                commonjs(),
                // Minify the @require library bundles. The Steam Extension
                // Manager refuses to fetch a single @require larger than ~2 MB,
                // which the unminified sim/combat/ui bundles exceeded. The
                // library's own banner survives on its @license line.
                terser(terserOptions()),
                captureGlobalsPlugin(),
            ],
        };
    }),
    prodEntrypoint,
];

export default isProduction ? prodConfig : devConfig;
