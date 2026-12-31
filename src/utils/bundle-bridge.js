/**
 * Bundle Bridge
 *
 * The one place cross-bundle reach-throughs live.
 *
 * The production build is several iife bundles that load in order and publish
 * their initialized singletons on `window.Toolasha.*`. A module that needs a
 * singleton from a bundle that loads after its own — or one whose import would
 * copy a second, uninitialized instance into its own bundle — cannot import it;
 * it has to read the namespace at call time. Those reads used to be ~80 bare
 * `window.Toolasha?...` expressions scattered across the codebase, invisible to
 * grep-by-intent and unmockable in tests.
 *
 * Every accessor here returns the live, initialized module the namespace holds
 * — or `null`, honestly, when the owning bundle has not loaded (or the code is
 * running off-page, as in tests and workers). No accessor caches anything: the
 * namespace is the state, this module has none, which is also why a copy of it
 * per bundle would be harmless.
 *
 * Callers keep their own fallbacks where they had them (`loadoutSnapshot() ||
 * bundledCopy` for the single-bundle dev build); the bridge only answers "what
 * does the namespace hold right now".
 */

/**
 * The published namespace itself, or null off-page.
 * @returns {Object|null} `window.Toolasha`, or null when there is no window or no namespace
 */
export function toolashaRoot() {
    return globalThis.window?.Toolasha || null;
}

/**
 * The running script's version, with the dev build stamp when there is one.
 *
 * The dev bundle shares its version number with the release it was cut from,
 * so a report saying "3.28.0" cannot tell a dev-loader tab from a GreasyFork
 * install — during the 2026-08-28 freeze hunt that ambiguity cost hours. The
 * dev build's outro stamps the namespace, and this reads it back.
 *
 * @returns {string|null} e.g. `3.28.0 (dev build 2026-08-29T03:15:01Z)`, the bare
 *   version, or null off-page like every other accessor here
 */
export function scriptBuildLabel() {
    const root = toolashaRoot();
    if (!root?.version) return null;
    return root.buildStamp ? `${root.version} (dev build ${root.buildStamp})` : root.version;
}

// ---------------------------------------------------------------------------
// Core (loads first; reached from later bundles whose own copy is uninstalled)
// ---------------------------------------------------------------------------

/**
 * The installed WebSocket hook. Only the Core bundle's instance has
 * `install()` called on it; a bundle-local copy hears nothing.
 * @returns {Object|null} The hook, or null before Core has loaded
 */
export function webSocketHook() {
    return toolashaRoot()?.Core?.webSocketHook || null;
}

/**
 * The initialized data manager, for the rare caller that cannot import it.
 * @returns {Object|null} The manager, or null before Core has loaded
 */
export function dataManager() {
    return toolashaRoot()?.Core?.dataManager || null;
}

/**
 * The feature registry (`getAllFeatures`, `evaluateGate`), for read-only summaries.
 * @returns {Object|null} The registry, or null before Core has loaded
 */
export function featureRegistry() {
    return toolashaRoot()?.Core?.featureRegistry || null;
}

/**
 * The storage module, for read-only diagnostics (`diagnostics()`).
 * @returns {Object|null} The module, or null before Core has loaded
 */
export function storageModule() {
    return toolashaRoot()?.Core?.storage || null;
}

/**
 * The performance monitor the startup timeline was recorded on.
 * @returns {Object|null} The monitor, or null before Core has loaded
 */
export function performanceMonitor() {
    return toolashaRoot()?.Core?.performanceMonitor || null;
}

/**
 * The script's error log (`getEntries`, `isInstalled`), which the Core bundle installs.
 * @returns {Object|null} The log module, or null before Core has loaded
 */
export function errorLog() {
    return toolashaRoot()?.Core?.errorLog || null;
}

// ---------------------------------------------------------------------------
// Utils
// ---------------------------------------------------------------------------

/**
 * The enhancement Markov-chain calculator module (namespace with
 * `calculateEnhancement`), read lazily by code that only sometimes needs it.
 * @returns {Object|null} The module, or null before the utils bundle has loaded
 */
export function enhancementCalculator() {
    return toolashaRoot()?.Utils?.enhancementCalculator || null;
}

/**
 * The enhancement config module (namespace with `getAutoDetectedParams`).
 * @returns {Object|null} The module, or null before the utils bundle has loaded
 */
export function enhancementConfig() {
    return toolashaRoot()?.Utils?.enhancementConfig || null;
}

// ---------------------------------------------------------------------------
// Market bundle singletons
// ---------------------------------------------------------------------------

/**
 * The treasure tracker's measured chest returns.
 * @returns {Object|null} The tracker, or null when the market bundle is absent
 */
export function treasureTracker() {
    return toolashaRoot()?.Market?.treasureTracker || null;
}

/**
 * The price history panel — the one copy holding this character's pins.
 *
 * Only the Market bundle's instance has `initialize()` called on it, so only
 * that one has a watchlist; a bundle-local copy would be an empty panel that
 * silently accepted pins nobody would ever see.
 *
 * @returns {Object|null} The panel, or null when the market bundle is absent
 *   or the price history feature is off
 */
export function marketHistoryPanel() {
    return toolashaRoot()?.Market?.marketHistoryPanel || null;
}

/**
 * The trade ledger store, for the sync pull report's repair line.
 *
 * Reached through the global because the store is a market bundle singleton and the sync panel that asks
 * lives in the ui bundle, which loads after it. `Toolasha.Market.tradeLedgerStore` is the singleton itself
 * (`libraries/market.js` binds the default export), not a registry record.
 * @returns {Object|null} The store, or null when the market bundle is absent
 */
export function tradeLedgerStore() {
    return toolashaRoot()?.Market?.tradeLedgerStore || null;
}

/**
 * The market undercut alerts — the initialized copy, whose Mooket sightings
 * are what let a price count as fresh.
 *
 * Only the UI bundle's instance is initialized; a copy compiled into another
 * bundle (the overbid panel lives in market) never fills its sightings.
 *
 * @returns {Object|null} The alerts singleton, or null when the UI bundle has not loaded
 */
export function marketUndercutAlerts() {
    return toolashaRoot()?.UI?.marketUndercutAlerts || null;
}

/**
 * The Risk of Ruin panel, for its last depth-cap context.
 *
 * Reached through the global rather than imported: the panel is a guild-bundle
 * feature, and importing its module from the market bundle bundled a SECOND
 * copy of the singleton there — whose module-level setting listener
 * initialized alongside the real one and injected a second "Risk of Ruin"
 * tab on every live (multi-bundle) install. Dev single-bundle builds never
 * showed it.
 * @returns {Object|null} The panel singleton, or null when the guild bundle is absent
 */
export function riskOfRuinUI() {
    return toolashaRoot()?.Guild?.riskOfRuinUI || null;
}

/**
 * The marketplace "Sell depth" widget, so a producer of its context can have it redraw (or take
 * its figure down) when that context is withdrawn.
 * @returns {Object|null} The widget singleton, or null when the market bundle is absent
 */
export function marketDepthCap() {
    return toolashaRoot()?.Market?.marketDepthCap || null;
}

/**
 * The order-book cache behind the queue-length estimator.
 * @returns {Object|null} The estimator, or null when the market bundle is absent
 */
export function queueLengthEstimator() {
    return toolashaRoot()?.Market?.queueLengthEstimator || null;
}

/**
 * The listing-age tracker, for its persisted order-book cache.
 *
 * The one cache of whole books that outlives the browsing session (a week, up
 * to 200 items), so a feature outside the marketplace panel — the guild credit
 * exchange advisor — can value a batch against real depth instead of the top
 * of the book. Reached through the global because the tracker is a market
 * bundle singleton and only that copy runs `initialize()`.
 *
 * @returns {Object|null} The tracker, or null when the market bundle is absent
 */
export function estimatedListingAge() {
    return toolashaRoot()?.Market?.estimatedListingAge || null;
}

/**
 * The market-order totals calculator (coins committed to listings).
 * @returns {Object|null} The module, or null when the market bundle is absent
 */
export function marketOrderTotals() {
    return toolashaRoot()?.Market?.marketOrderTotals || null;
}

/**
 * The expected-value calculator for openable containers — the one copy that ran
 * initialize() (its cache is empty and calculateExpectedValue() returns null
 * until then, which only the market bundle's copy does).
 * @returns {Object|null} The calculator, or null when the market bundle is absent
 */
export function expectedValueCalculator() {
    return toolashaRoot()?.Market?.expectedValueCalculator || null;
}

/**
 * The alchemy profit calculator — the market bundle's copy, the one whose caches the price
 * listeners keep current.
 * @returns {Object|null} The calculator, or null when the market bundle is absent
 */
export function alchemyProfitCalculator() {
    return toolashaRoot()?.Market?.alchemyProfitCalculator || null;
}

/**
 * The market history API (history source plus its fetch cache) — the market bundle's instance, so
 * every bundle shares one history cache and one source setting.
 * @returns {Object|null} The API, or null when the market bundle is absent
 */
export function marketHistoryAPI() {
    return toolashaRoot()?.Market?.marketHistoryAPI || null;
}

/**
 * The Philo Gamba calculator, for its `openModal()`.
 * @returns {Object|null} The calculator, or null when the market bundle is absent
 */
export function philoCalculator() {
    return toolashaRoot()?.Market?.philoCalculator || null;
}

/**
 * The gathering profit calculator (`calculateGatheringProfit`): the market
 * bundle's module, not a copy with caches of its own.
 *
 * Checked for the function it is asked for, so a key holding something other
 * than the module is refused here rather than called and thrown on, which would
 * show only in the split build.
 *
 * @returns {Object|null} The module namespace, or null when it is absent or lacks the calculator
 */
export function gatheringProfit() {
    const module = toolashaRoot()?.Market?.gatheringProfit;
    return typeof module?.calculateGatheringProfit === 'function' ? module : null;
}

/**
 * The production profit calculator (`calculateProductionProfit`), as above.
 * @returns {Object|null} The module namespace, or null when it is absent or lacks the calculator
 */
export function productionProfit() {
    const module = toolashaRoot()?.Market?.productionProfit;
    return typeof module?.calculateProductionProfit === 'function' ? module : null;
}

// ---------------------------------------------------------------------------
// UI bundle singletons read from the Actions bundle
// ---------------------------------------------------------------------------

/**
 * The Enhancing Calculator (`isAvailable`, `openForItem`), for Craft & Enhance's way into it.
 * @returns {Object|null} The calculator, or null when the UI bundle is absent
 */
export function xphCalculator() {
    return toolashaRoot()?.UI?.xphCalculator || null;
}

// ---------------------------------------------------------------------------
// Actions bundle singletons
// ---------------------------------------------------------------------------

/**
 * The planner's market-volume measurement — the one copy with the cache in it.
 * @returns {Object|null} The module, or null when the actions bundle is absent
 */
export function marketLiquidity() {
    return toolashaRoot()?.Actions?.marketLiquidity || null;
}

/**
 * The action-panel sort/pin singleton — the one copy the actions bundle fills
 * with per-action cachedStats and the persisted pinned-action set. Other
 * bundles' copies stay empty, and writing to them can clobber the shared store.
 * @returns {Object|null} The module, or null when the actions bundle is absent
 */
export function actionPanelSort() {
    return toolashaRoot()?.Actions?.actionPanelSort || null;
}

/**
 * The buy-versus-craft planner (namespace with `computeBestCraftingPlan`).
 * @returns {Object|null} The module, or null when the actions bundle is absent
 */
export function craftingPlanCalculator() {
    return toolashaRoot()?.Actions?.craftingPlanCalculator || null;
}

/**
 * The Craft & Enhance window (`suggestionsFor`, for the dungeon token tooltip).
 * @returns {Object|null} The window, or null when the actions bundle is absent
 */
export function craftEnhanceBoard() {
    return toolashaRoot()?.Actions?.craftEnhanceBoard || null;
}

/**
 * The action panel's missing-materials marketplace opener.
 * @returns {Object|null} The module, or null when the feature is off or absent
 */
export function missingMaterialsButton() {
    return toolashaRoot()?.Actions?.missingMaterialsButton || null;
}

/**
 * The transmute queue walk, started from a custom inventory tab's header.
 * @returns {Object|null} The walk, or null when the actions bundle is absent
 */
export function transmuteQueueWalk() {
    return toolashaRoot()?.Actions?.transmuteQueueWalk || null;
}

/**
 * The Open loot walk, for a custom inventory tab's "Open loot" button. It lives in the actions bundle beside the
 * alchemy queue walk; the tab header is in the market bundle.
 * @returns {Object|null} The walk, or null when the actions bundle is absent
 */
export function openLootWalk() {
    return toolashaRoot()?.Actions?.openLootWalk || null;
}

/**
 * The Read books walk, for a custom inventory tab's "Read books" button. It lives in the actions bundle beside the
 * Open loot walk, whose code it shares.
 * @returns {Object|null} The walk, or null when the actions bundle is absent
 */
export function readBooksWalk() {
    return toolashaRoot()?.Actions?.readBooksWalk || null;
}

/**
 * The Bulk Sell Assistant, for a custom inventory tab's "Bulk sell" button. It is in the same (market) bundle as
 * the tabs panel; it is reached here so the panel does not import the whole assistant.
 * @returns {Object|null} The assistant, or null when the market bundle is absent
 */
export function bulkSellAssistant() {
    return toolashaRoot()?.Market?.bulkSellAssistant || null;
}

/**
 * The action-time engine, for its queue-walk ledger (`buildInventoryLookup`,
 * `calculateSingleQueueActionTime`, `deductQueueActionMaterials`). Reached
 * through the global because the engine is an actions-bundle singleton with
 * observers of its own; importing it into the ui bundle would copy all of it.
 * @returns {Object|null} The engine, or null when the actions bundle is absent
 */
export function actionTimeDisplay() {
    return toolashaRoot()?.Actions?.actionTimeDisplay || null;
}

/**
 * The goal planner panel.
 * @returns {Object|null} The panel, or null when the actions bundle is absent
 */
export function goalPlanner() {
    return toolashaRoot()?.Actions?.goalPlanner || null;
}

// ---------------------------------------------------------------------------
// Combat bundle singletons
// ---------------------------------------------------------------------------

/**
 * The build score's talisman worth, so another bundle shows the same figure without a copy of the maths.
 * @returns {Function|null} `talismanCostToMake(talisman)`, or null when the combat bundle is absent
 */
export function talismanCostToMake() {
    return toolashaRoot()?.Combat?.talismanCostToMake || null;
}

/**
 * The initialized loadout snapshot store. Every other bundle's copy never
 * reads storage and answers "no loadout" to everything.
 * @returns {Object|null} The store, or null when the combat bundle is absent
 */
export function loadoutSnapshot() {
    return toolashaRoot()?.Combat?.loadoutSnapshot || null;
}

/**
 * The Switch weapon panel class and its zone helper (Combat Sim > Configure). They are compiled into the combat
 * bundle, not the sim bundle that draws the Configure tab.
 * @returns {{WeaponSwitchPanel: Function, sweepZonesFrom: Function}|null} The pair, or null when the combat bundle is absent
 */
export function weaponSwitch() {
    return toolashaRoot()?.Combat?.weaponSwitch || null;
}

/**
 * The dungeon run history store. The combat bundle's copy is the one the
 * tracker writes to; another bundle's would read an empty list.
 * @returns {Object|null} The store, or null when the combat bundle is absent
 */
export function dungeonTrackerStorage() {
    return toolashaRoot()?.Combat?.dungeonTrackerStorage || null;
}

/**
 * The dungeon tracker the websocket feeds. Its current run holds the party's
 * key counts, parsed from the game's own chat message; another bundle's copy
 * has never heard a message and holds nothing.
 * @returns {Object|null} The tracker, or null when the combat bundle is absent
 */
export function dungeonTracker() {
    return toolashaRoot()?.Combat?.dungeonTracker || null;
}

/**
 * The combat recorder the websocket actually feeds.
 * @returns {Object|null} The recorder, or null when the combat bundle is absent
 */
export function combatRecorder() {
    return toolashaRoot()?.Combat?.combatRecorder || null;
}

/**
 * The scroll simulator (per-loadout scroll/buff sets), loaded from storage by
 * the combat bundle's initialize(); other bundles' copies stay empty.
 * @returns {Object|null} The simulator, or null when the combat bundle is absent
 */
export function scrollSimulator() {
    return toolashaRoot()?.Combat?.scrollSimulator || null;
}

/**
 * The Scroll Planner itself (not its registry record, which `Market.scrollPlanner` holds). It
 * exists whether or not the planner's setting is on; ask `isRunning()` before offering a way in.
 * @returns {Object|null} The planner, or null when the market bundle is absent
 */
export function scrollPlannerInstance() {
    return toolashaRoot()?.Market?.scrollPlannerInstance || null;
}

/**
 * The labyrinth clear-rate singleton — its live-run roomData and recommendations
 * are fed by the websocket only in the combat bundle.
 * @returns {Object|null} The module, or null when the combat bundle is absent
 */
export function labyrinthClearRate() {
    return toolashaRoot()?.Combat?.labyrinthClearRate || null;
}

/**
 * The guild-trials singleton (guildName + record), fed by the websocket only in
 * the guild bundle.
 * @returns {Object|null} The store, or null when the guild bundle is absent
 */
export function guildTrialsStore() {
    return toolashaRoot()?.Guild?.guildTrialsStore || null;
}

/**
 * The guild XP tracker (own guild name + member history), guild-owned.
 * @returns {Object|null} The tracker, or null when the guild bundle is absent
 */
export function guildXpTracker() {
    // The live singleton; Guild.guildXPTracker is the feature registration record, which has none of
    // the tracker's readers (getMemberMeta, getMemberList, getCurrentWeekStartAt, onMetaChanged)
    return toolashaRoot()?.Guild?.guildXPTrackerInstance || null;
}

/**
 * Guild members' captured skill levels (`guild-member-skills.js`), guild-owned. Initialized only
 * while Guild Trials is on; check `initialized` before reading an empty store as "no levels".
 * @returns {Object|null} The store, or null when the guild bundle is absent
 */
export function guildMemberSkills() {
    return toolashaRoot()?.Guild?.guildMemberSkills || null;
}

/**
 * The shrine upgrade planner's hand-off (`isAvailable(buffHrid)`, `openFor(buffHrid, level)`), guild-owned.
 * @returns {Object|null} The hand-off, or null when the guild bundle is absent
 */
export function shrinePlanner() {
    return toolashaRoot()?.Guild?.shrinePlanner || null;
}

/**
 * The Craft Planner's hand-off for a shrine target (`isAvailable()`, `plan(buffHrid, level)`), guild-owned.
 * @returns {Object|null} The hand-off, or null when the guild bundle is absent
 */
export function craftPlannerHandoff() {
    return toolashaRoot()?.Guild?.craftPlannerHandoff || null;
}

/**
 * The guild-trial export builder module (buildTrialExport/downloadTrialExport);
 * its data-gathering reads the trial singletons live only in the guild bundle.
 * @returns {Object|null} The module namespace, or null when guild is absent
 */
export function guildTrialExport() {
    return toolashaRoot()?.Guild?.guildTrialExport || null;
}

/**
 * The party drop-luck panel.
 * @returns {Object|null} The panel, or null when the combat bundle is absent
 */
export function partyLuckPanel() {
    return toolashaRoot()?.Combat?.partyLuckPanel || null;
}

/**
 * The stateful combat-stats collector the websocket feeds.
 * @returns {Object|null} The collector, or null when the combat bundle is absent
 */
export function combatStatsDataCollector() {
    return toolashaRoot()?.Combat?.combatStatsDataCollector || null;
}

/**
 * The combat-stats calculator that reads the collector's data — shared with it
 * because the two are read together.
 * @returns {Object|null} The calculator module, or null when the combat bundle is absent
 */
export function combatStatsCalculator() {
    return toolashaRoot()?.Combat?.combatStatsCalculator || null;
}

/**
 * Whether the combat bundle nets its income of sale tax (the Combat Profit panel's Tax toggle). Read
 * through the bridge because the choice lives in that bundle's copy of the module.
 * @returns {boolean|null} The choice, or null when the combat bundle is absent
 */
export function combatSalesTaxNetted() {
    const read = toolashaRoot()?.Combat?.salesTaxView?.salesTaxNetted;
    return typeof read === 'function' ? Boolean(read()) : null;
}

/**
 * The gear-target writer on the market bundle's savings row — the copy whose
 * in-memory list the visible panel and the savings-goal alerts read. A
 * bundle-local `watchTarget` writes into a copy those never hear about, and
 * the next persist from the live copy silently drops the target.
 * @returns {Function|null} watchTarget, or null when the market bundle is absent
 */
export function marketWatchTarget() {
    return toolashaRoot()?.Market?.watchTarget || null;
}

/**
 * The pin writer on the market bundle's watchlist — same story as
 * {@link marketWatchTarget}: only that copy's memory backs the panel.
 * @returns {Function|null} watchItem, or null when the market bundle is absent
 */
export function marketWatchItem() {
    return toolashaRoot()?.Market?.watchItem || null;
}

/**
 * The task-completion tracker the websocket actually feeds (ui bundle). The
 * market bundle's inline copy never wires `character_switching`, so it serves
 * the previous character's completions after a switch and never refreshes
 * mid-session.
 * @returns {Object|null} The tracker, or null when the ui bundle is absent
 */
export function taskCompletionTracker() {
    return toolashaRoot()?.UI?.taskCompletionTracker || null;
}

/**
 * The loot-log history the loot-log recorder writes into (ui bundle); a
 * bundle-local copy is frozen at whatever storage held on its first read.
 * @returns {Object|null} The history, or null when the ui bundle is absent
 */
export function lootLogHistory() {
    return toolashaRoot()?.UI?.lootLogHistory || null;
}

/**
 * The enhancement session store whose memory the tracker writes through (ui
 * bundle) — reading it skips the debounce window a fresh storage read lags by.
 * @returns {Object|null} The storage module, or null when the ui bundle is absent
 */
export function enhancementSessionStore() {
    return toolashaRoot()?.UI?.enhancementStorage || null;
}

// ---------------------------------------------------------------------------
// Sim bundle singletons
// ---------------------------------------------------------------------------

/**
 * The combat simulator's panel instance.
 * @returns {Object|null} The panel, or null when the sim bundle is absent
 */
export function combatSimUI() {
    return toolashaRoot()?.Sim?.combatSimUI || null;
}

/**
 * The upgrade advisor's module, for a card in an earlier bundle that prices a route as the upgrade tables do.
 * @returns {Object|null} The module, or null when the sim bundle is absent
 */
export function upgradeAdvisorModule() {
    return toolashaRoot()?.Sim?.upgradeAdvisor || null;
}

// ---------------------------------------------------------------------------
// UI bundle singletons (the ui bundle loads last, so everything below is
// reached at call time — usually a panel behind an overlay tile)
// ---------------------------------------------------------------------------

/**
 * The DPS panel.
 * @returns {Object|null} The panel, or null when the ui bundle is absent
 */
export function dpsPanel() {
    return toolashaRoot()?.UI?.dpsPanel || null;
}

/**
 * The settings UI (namespace with `onSettingsPanelAppear`).
 * @returns {Object|null} The module, or null when the ui bundle is absent
 */
export function settingsUI() {
    return toolashaRoot()?.UI?.settingsUI || null;
}

/**
 * The profit panel's view function — maps raw stats to the reading the panel
 * itself would show, so tiles agree with the panel behind them.
 * @returns {Function|null} The view function, or null when the ui bundle is absent
 */
export function combatProfitView() {
    return toolashaRoot()?.UI?.combatProfitView || null;
}

/**
 * The combat profit panel.
 * @returns {Object|null} The panel, or null when the ui bundle is absent
 */
export function profitPanel() {
    return toolashaRoot()?.UI?.profitPanel || null;
}

/**
 * The combat level / experience panel.
 * @returns {Object|null} The panel, or null when the ui bundle is absent
 */
export function combatLevelPanel() {
    return toolashaRoot()?.UI?.combatLevelPanel || null;
}

/**
 * The deaths panel.
 * @returns {Object|null} The panel, or null when the ui bundle is absent
 */
export function deathsPanel() {
    return toolashaRoot()?.UI?.deathsPanel || null;
}

/**
 * The party loot panel.
 * @returns {Object|null} The panel, or null when the ui bundle is absent
 */
export function partyLootPanel() {
    return toolashaRoot()?.UI?.partyLootPanel || null;
}

/**
 * The consumables panel.
 * @returns {Object|null} The panel, or null when the ui bundle is absent
 */
export function consumablesPanel() {
    return toolashaRoot()?.UI?.consumablesPanel || null;
}

/**
 * The overlay panel that owns the tile rows' shared display options.
 * @returns {Object|null} The panel, or null when the ui bundle is absent
 */
export function overlayPanel() {
    return toolashaRoot()?.UI?.overlayPanel || null;
}

/**
 * The Time to Level row's module, for the one measurement window it keeps.
 *
 * The rolling skill-experience history lives in that module (ui bundle). A tile
 * in another bundle that wants the rate Time to Level divides by reads it here;
 * a copy imported into its own bundle would keep a window of its own, fed only
 * by its own tile, and quote a different number.
 *
 * @returns {Object|null} The module namespace (`runningSkillReading`), or null
 *   when the ui bundle is absent or the key does not carry the reader
 */
export function skillTtlRow() {
    const module = toolashaRoot()?.UI?.skillTtlRow;
    return typeof module?.runningSkillReading === 'function' ? module : null;
}

/**
 * The Iron Bell farming panel.
 * @returns {Object|null} The panel, or null when the guild bundle is absent
 */
export function ironCowFarmPanel() {
    return toolashaRoot()?.Guild?.ironCowFarmPanel || null;
}

/**
 * The PFormance panel (the script's own timings).
 * @returns {Object|null} The panel, or null when the ui bundle is absent
 */
export function pformancePanel() {
    return toolashaRoot()?.UI?.pformancePanel || null;
}

// ---------------------------------------------------------------------------
// Root-level singletons
// ---------------------------------------------------------------------------

/**
 * The guild trial damage scoreboard, published at the namespace root.
 * @returns {Object|null} The scoreboard, or null when the combat bundle is absent
 */
export function guildTrialScoreboard() {
    return toolashaRoot()?.guildTrialScoreboard || null;
}

/**
 * The sync summary the performance export carries (`getSyncDiagnostics`), owned by the ui bundle.
 * @returns {function(): Promise<Object>|null} The reader, or null when the ui bundle is absent
 */
export function syncDiagnostics() {
    return toolashaRoot()?.UI?.syncDiagnostics || null;
}
