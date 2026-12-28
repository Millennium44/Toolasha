/** @vitest-environment happy-dom */

/**
 * Combat Sim panel under "Simulate with test-server rules". Worst failure: a test-rules figure stored or shown as
 * live (the all-zones snapshot, the consumable rates), or a run on the wrong rules. The mocks are the ones
 * `combat-sim-ui.results-marks.test.js` builds the panel with; `combat-sim-ui.test.js` is at its heap ceiling.
 * test-rules.js is real apart from where the panel asks for the current state (its own suite covers that).
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
vi.mock('../profile/build-score-row.js', () => ({
    readOwnScore: () => null,
    ensureOwnScore: async () => null,
    ownProfileData: () => null,
    buildFingerprint: () => null,
    scorePricingStamp: () => '',
}));
vi.mock('../profile/score-calculator.js', () => ({ calculateCombatScore: async () => null }));

const mocks = vi.hoisted(() => ({
    /** What the panel reads as the test-rules state: null is the setting off */
    testRules: null,
    /** `combatSim_rememberUpgradeResults` */
    remember: false,
    /** Every checkpoint fingerprint the panel computed, in order */
    fingerprints: [],
    /** Background work held back, as it is while features start; `mocks.runBackground()` lets it go */
    bgJobs: [],
    /** What the scroll table reads as the best gold/token; null means the shop prices nothing */
    scrollRate: null,
    upgradeResult: { baseline: null, results: [], food: null },
    onRun: null,
    /** Called inside the editor stub's applyTriggerValueChanges, to change the build the way a real apply does */
    onApply: null,
    /** Called inside the trigger optimizer mock, before it answers (may return a promise) */
    onTrigger: null,
    triggerEstimate: null,
    /** What `confirmUpgradeBudgetPlan` resolves with; null means "not called yet" */
    confirmResult: { ok: true, metrics: {}, deltas: {}, economics: {}, noise: {}, totalCost: 0 },
    /** Called with (picks, context) whenever the "Confirm together" button runs the basket */
    onConfirm: null,
    zones: [],
    saved: [],
    watched: [],
    /** Writes of the test-server rules setting, and a hook a test sets to act on one */
    testRulesWrites: [],
    onTestRulesSet: null,
    /** The price panel the bundle bridge answers with, null when the feature is off */
    bridgePricePanel: null,
    /** Pins the price panel was asked to seed, in order */
    seededTargets: [],
    /** Ability level goals handed to Equipment Savings */
    abilityGoals: [],
    /** Marketplace navigations a row asked for */
    marketOpened: [],
    /** Calls to `openCombatZoneAtTier`, in order — the ▶ buttons' only side effect */
    openZoneCalls: [],
    /** What `openCombatZoneAtTier` resolves with for the next call */
    openZoneResult: { opened: true, tierConfirmed: true, filled: false },
    /** What the buy-modal autofill manager was told, in order */
    autofill: [],
    /** Observer ids the panel registered autofill managers under */
    autofillObservers: [],
    /** The armed quantity function, as a buy modal opening would resolve it */
    autofillPending: null,
    store: new Map(),
    /** Whether the page was left with the panel up, and what it recorded since */
    wasOpen: false,
    openCalls: [],
    // What show() asked the editor to do: build one, or bring an existing one
    // up to date with the game
    editorCalls: [],
    /** itemHrid → count, what a run is said to have dropped */
    drops: new Map(),
    /** itemHrid → { bid, ask }; anything absent is unlisted, as most things are */
    prices: {},
    /** The `getItemPrice` mock's profit pricing mode, mirroring `profitCalc_pricingMode` */
    pricingMode: 'hybrid',
    /** The `getItemPrice` mock's patient-tick switch, standing in for both per-side tick settings at once */
    patientTick: false,
    /** What `buildGameDataPayload` and `buildAllPlayerDTOs` hand the panel */
    gameData: { itemDetailMap: {} },
    playerDTOs: [{ hrid: 'player1', equipment: {} }],
    /** Optional delayed/failed profile read used by run-start lifecycle tests */
    buildPlayerDTOs: null,
    /** buffHrid → detail, what `getGuildBuffDetailMap` hands the shrine grid */
    guildBuffDetailMap: {},
    /** hrid → detail, what `dataManager.getInitClientData().houseRoomDetailMap` hands the house grid */
    houseRoomDetailMap: {},
    /** hrid → level, what `dataManager.getHouseRoomLevel` answers with (the live character's own) */
    houseRoomLevels: {},
    /** The params the last all-zones run was started with */
    allZonesArgs: null,
    /** What `runAllZonesSimulation` resolves with — one entry per selected zone/tier */
    allZonesResult: [],
    /** Every all-zones run's params, in order — a Solo zones + party dungeons run makes two */
    allZonesArgsLog: [],
    /** Optional (params) → results, for a test whose sweeps must answer differently */
    allZonesResultFor: null,
    /** Optional (simResult, playerHrid) → revenue, standing in for calculateSimRevenue's answer */
    revenueFor: null,
    /** itemHrid → unit price, what `resolveItemPrice` answers with */
    itemPrices: {},
    /** The Bestiary as `getCharacterMonsters` hands it back; null until the tab has loaded it */
    monsters: null,
    /** Dungeon runs the bridge's run-history store answers with */
    dungeonRuns: [],
    /** What SimEditor#getEditedDTOs() hands back; null unless a test opts in */
    editedDTOs: null,
    /** The options the panel built the editor stub with (its onRender listener) */
    editorOptions: null,
    /** hrid -> the name the editor reports for it (the hrid itself when unset) */
    playerNames: null,
    /** Names of party members with no loaded profile */
    missingMembers: null,
    /** Builds the result of each `runUpgradeAnalysis` call from its args; unset answers `upgradeResult` */
    upgradeResultFor: null,
    /** What SimEditor#getSelfHrid() hands back */
    editorSelfHrid: null,
    /** What SimEditor#getActiveEditPlayer() hands back — the tab open in the editor */
    editorActivePlayer: null,
    /** What SimEditor#getSoloMode() hands back */
    editorSoloMode: false,
    /** What runSimulation() resolves with; null falls back to `{}` */
    simResult: null,
    /** The params object the last runSimulation() call was made with */
    simRunArgs: null,
    simRuns: 0,
    allZonesRuns: 0,
    /** playerHrid each calculateSimRevenue() call was made with, in order */
    revenueCalls: [],
    /** The options object each calculateSimRevenue() call was made with, in order */
    revenueOptions: [],
    /** The sale tax rate argument of each taxedDropValue() call, in order (null: the live rate) */
    taxedDropRates: [],
    /** How many upgrade-advisor runs and worker cancellations were requested */
    upgradeRuns: 0,
    cancelActiveCalls: 0,
    /** Who is logged in; a test moves it mid-run to stage a character switch */
    characterId: 'char1',
    /** Whether the House Upgrade target grid omits skilling-only rooms */
    skipSkillingRooms: false,
    /** `combatSim_partyFinder`: off unless a test turns the Party tab on */
    partyFinder: false,
    /** `combatSim_talismanLineRanking`, and whether the section may be drawn (test server + talisman tables) */
    talismanRanking: true,
    talismanAvailable: false,
    /** `isTestServer()` */
    testServer: true,
    settingChangeCallbacks: new Map(),
    /** The `getSettingValue` mock's `profitCalc_keyPricingMode`, for the pricing quick-settings row */
    keyPricingMode: 'ask',
    /** What `loadoutSnapshot()` (the bundle bridge) hands back; null means the store has not loaded */
    loadoutStore: null,
    /** What SimEditor#getSelectedLoadoutName() hands back */
    editorLoadoutName: '',
    /** What SimEditor#getLoadoutNameFor(hrid) hands back, keyed by hrid */
    editorLoadoutNameFor: {},
    editorLoadoutIdFor: {},
    /** What SimEditor#getOriginalDTO(hrid) hands back — the pre-loadout, current-gear
     *  DTO for that player — keyed by hrid */
    editorOriginalDTOs: {},
    /** Every `applyLoadoutSnapshotToDTO` call, in order: {hrid, snapshotName} */
    loadoutApplications: [],
    /** Optional snapshotName → food array, so a mocked loadout application can carry its own food */
    loadoutFood: null,
    /** Callbacks registered via the loadoutSnapshot() mock's onUpdate, so a test can fire one */
    loadoutUpdateListeners: [],
    /** What `runTriggerOptimization` resolves with, and every call it was made with */
    triggerResult: null,
    triggerRuns: [],
    /** Every list of changes handed to the editor's `applyTriggerValueChanges` */
    triggerApplied: [],
    /** When set, `runTriggerOptimization` throws it */
    triggerFail: null,
    /** When set, the SimEditor stub answers `applyTriggerValueChanges` with this */
    applyOutcome: null,
    /** Every list handed to the editor's `applyTriggerRowChanges`, and an optional outcome to answer it with */
    rowApplied: [],
    rowOutcome: null,
    /** The `combatSim_autoVerifyCloseCalls` setting */
    autoVerify: false,
    /** Every `verifyCombatCandidates` call's params, and an optional (params) => outcome standing in for it */
    verifyCalls: [],
    verifyImpl: null,
    /** Every `verifyTriggerChanges` call's params, and an optional (params) => outcome */
    triggerVerifyCalls: [],
    triggerVerifyImpl: null,
}));

vi.mock('./trigger-optimizer.js', () => ({
    STREAM_WIDTH: 64,
    concurrency: () => 1,
    createLimiter: () => (task) => task(),
    triggerUseFromResult: () => ({}),
    sampleFromResult: () => ({}),
    monsterMaxHpReader: () => () => 0,
    estimateTriggerRun: (params) =>
        mocks.triggerEstimate?.(params) ?? {
            tunables: [],
            wholeParty: false,
            condition: { slots: 0, counts: [], sims: 0 },
            thresholdSims: 0,
            total: 1,
        },
    runTriggerOptimization: async (params) => {
        mocks.triggerRuns.push(params);
        await mocks.onTrigger?.(params);
        if (mocks.triggerFail) throw mocks.triggerFail;
        return mocks.triggerResult;
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 100,
        // The pricing keys follow the `getItemPrice` mock's switches, so a cache stamped
        // on them sees the same change the prices do
        getSettingValue: (key, fallback) => {
            if (key === 'profitCalc_pricingMode') return mocks.pricingMode;
            if (key === 'profitCalc_patientTickBuy' || key === 'profitCalc_patientTickSell') return mocks.patientTick;
            if (key === 'profitCalc_keyPricingMode') return mocks.keyPricingMode;
            if (key === 'combatSim_autoVerifyCloseCalls') return mocks.autoVerify;
            return fallback;
        },
        getSetting: (key, fallback = false) => {
            if (key === 'combatSim_upgradeSkipSkillingRooms') return mocks.skipSkillingRooms;
            if (key === 'combatSim_rememberUpgradeResults') return mocks.remember;
            if (key === 'combatSim_partyFinder') return mocks.partyFinder;
            if (key === 'combatSim_talismanLineRanking') return mocks.talismanRanking;
            return fallback;
        },
        // Real `setSetting`/`setSettingValue` fire the registered change callback
        // synchronously; the pricing quick-settings row (and the dropdowns it is
        // built from) depend on that to resync themselves after their own write.
        setSetting: (key, value) => {
            if (key === 'profitCalc_patientTickBuy' || key === 'profitCalc_patientTickSell') mocks.patientTick = value;
            if (key === 'combatSim_testServerRules') mocks.testRulesWrites.push(value);
            if (key === 'combatSim_testServerRules') mocks.onTestRulesSet?.(value);
            mocks.settingChangeCallbacks.get(key)?.(key, value);
        },
        setSettingValue: (key, value) => {
            if (key === 'profitCalc_pricingMode') mocks.pricingMode = value;
            if (key === 'profitCalc_keyPricingMode') mocks.keyPricingMode = value;
            mocks.settingChangeCallbacks.get(key)?.(key, value);
        },
        onSettingChange: (key, callback) => {
            mocks.settingChangeCallbacks.set(key, callback);
            return () => mocks.settingChangeCallbacks.delete(key);
        },
        onSettingsLoaded: () => () => {},
        getPricingModeLabel: () => 'Hybrid',
        getPricingModeDisplayLabel: () => 'Hybrid',
    },
}));

// An in-memory stand-in rather than a stub returning the default, so a snapshot
// written by one call is there for the next one to read
vi.mock('../../core/storage.js', () => {
    const keyOf = (key, store) => `${store}:${key}`;
    return {
        default: {
            get: async (key, store, fallback) => {
                // A wedged database answers the default, as `storage.get` does
                if (mocks.unreadable) return fallback;
                const value = mocks.store.get(keyOf(key, store));
                return value === undefined ? fallback : value;
            },
            // A read that says whether it worked: `mocks.unreadable` makes every one fail, as a wedged database does
            tryGet: async (key, store) => {
                if (mocks.unreadable) return null;
                const value = mocks.store.get(keyOf(key, store));
                return value == null ? { found: false, value: null } : { found: true, value };
            },
            // One transaction, not through the per-key reads, so a spy on those sees only single reads. A
            // wedged database answers null per key, and tryGetMany is all or nothing
            getMany: async (keys, store) =>
                new Map(
                    keys.map((key) => {
                        const value = mocks.unreadable ? undefined : mocks.store.get(keyOf(key, store));
                        return [key, value === undefined ? null : value];
                    })
                ),
            tryGetMany: async (keys, store) => {
                if (mocks.unreadable) return null;
                return new Map(
                    keys.map((key) => {
                        const value = mocks.store.get(keyOf(key, store));
                        return [key, value == null ? { found: false, value: null } : { found: true, value }];
                    })
                );
            },
            set: async (key, value, store) => {
                mocks.setLog?.push(keyOf(key, store));
                mocks.store.set(keyOf(key, store), value);
                return true;
            },
            parseJSON: (raw, _key, fallback) => (raw === null ? fallback : raw),
            getJSON: async (key, store, fallback) => {
                const value = mocks.store.get(keyOf(key, store));
                return value === undefined ? fallback : value;
            },
            setJSON: async (key, value, store) => {
                mocks.store.set(keyOf(key, store), value);
                return true;
            },
            update: async (key, mutate, store) => {
                const next = mutate(mocks.store.get(keyOf(key, store)), mocks.store.has(keyOf(key, store)));
                if (next !== undefined) mocks.store.set(keyOf(key, store), next);
                return { written: next !== undefined, value: next };
            },
            updateMany: async (store, keys, mutate) => {
                const values = {};
                for (const key of keys) values[key] = mocks.store.get(keyOf(key, store));
                const entries = mutate({ ...values });
                const written = Object.keys(entries || {});
                for (const key of written) {
                    mocks.store.set(keyOf(key, store), entries[key]);
                    values[key] = entries[key];
                }
                return { values, written };
            },
            delete: async (key, store) => {
                mocks.store.delete(keyOf(key, store));
                return true;
            },
            getAllKeys: async () => [],
        },
    };
});

// Ability goals live beside the gear targets in Equipment Savings; this file is
// about what the row hands over, not about how the goal is stored
vi.mock('../../utils/equipment-savings.js', () => ({
    addAbilityGoal: async (goal) => {
        mocks.abilityGoals.push(goal);
    },
}));

vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: (itemHrid, enhancementLevel) => mocks.marketOpened.push({ itemHrid, enhancementLevel }),
}));

// The ▶ buttons in the all-zones table and the Bestiary plan both call
// through this — what matters here is what they asked it to do, not the DOM
// dance inside it (that lives in `combat-zone-open.test.js`).
vi.mock('../../utils/combat-zone-open.js', () => ({
    openCombatZoneAtTier: (zoneHrid, tier, options) => {
        mocks.openZoneCalls.push({ zoneHrid, tier, options });
        return Promise.resolve(mocks.openZoneResult);
    },
}));

// The autofill manager watches the document for buy modals, which this file has
// none of. What matters is what the row arms it with, so the stub records that
// and answers `armedQuantity()` the way the real modal handler would.
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: (observerId) => {
        mocks.autofillObservers.push(observerId);
        return {
            initialize: () => mocks.autofill.push({ event: 'initialize' }),
            cleanup: () => {
                mocks.autofill.push({ event: 'cleanup' });
                mocks.autofillPending = null;
            },
            setQuantity: (quantity, options) => {
                mocks.autofill.push({ event: 'setQuantity', quantity, options });
                mocks.autofillPending = () => quantity;
            },
            setPendingCalculation: (fn, options) => {
                mocks.autofill.push({ event: 'setPendingCalculation', options });
                mocks.autofillPending = fn;
            },
            clearQuantity: () => {
                mocks.autofill.push({ event: 'clearQuantity' });
                mocks.autofillPending = null;
            },
        };
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => mocks.itemDetailsByHrid?.[hrid] ?? null,
        getSkills: () => [],
        get characterData() {
            return mocks.characterData ?? null;
        },
        get guildBuildingLevelMap() {
            return mocks.guildBuildingLevels ?? {};
        },
        getCurrentCharacterId: () => mocks.characterId,
        getCurrentCharacterName: () => mocks.characterName ?? 'Me',
        getCurrentCharacterGameMode: () => 'standard',
        getLearnedAbilities: () => mocks.learned || [],
        getInitClientData: () => ({
            levelExperienceTable: mocks.levelExperienceTable || Array.from({ length: 201 }, (_, level) => 1000 * level),
            houseRoomDetailMap: mocks.houseRoomDetailMap || {},
            guildShrineDetailMap: mocks.guildShrineDetailMap,
            // Only the self-enhanced (cape) tests put items here; everything
            // else is unknown to the map and keeps the ordinary market path
            itemDetailMap: mocks.itemDetailMap || {},
            actionDetailMap: mocks.actionDetails || undefined,
        }),
        // `characterItems`, read by the Enhance button to pick a held copy
        getInventory: () => mocks.inventory ?? null,
        // The live character's own house room level — used only as a display
        // fallback before any DTO has loaded; a loaded DTO (self, imported, or a
        // party member's) must never fall through to this for a room it lacks
        getHouseRoomLevel: (hrid) => mocks.houseRoomLevels?.[hrid] || 0,
        getCharacterMonsters: () => mocks.monsters,
        getCharacterMonstersAt: () => mocks.monstersAt ?? null,
        getActionDetails: (hrid) => mocks.actionDetails?.[hrid] ?? null,
        // Kept so a test can fire an event the panel listens for
        on: (event, handler) => {
            mocks.dataListeners = mocks.dataListeners || new Map();
            mocks.dataListeners.set(event, handler);
        },
        off: (event) => mocks.dataListeners?.delete(event),
    },
}));

// The missing-materials tabs live in another bundle; reached through the bridge
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    expectedValueCalculator: () => null,
    missingMaterialsButton: () => mocks.bridgeMissingMats,
    dungeonTrackerStorage: () => ({ getAllRuns: async () => mocks.dungeonRuns }),
    marketHistoryPanel: () => mocks.bridgePricePanel,
    // The two handoff targets are module-scope panels of their own, and the sim
    // bundle reaches them only through the bridge — this file is about what the
    // sim panel hands over, not about their storage or their DOM
    marketWatchTarget: () => (itemHrid, enhancementLevel, quote) =>
        mocks.saved.push({ itemHrid, enhancementLevel, quote }),
    marketWatchItem: () => (itemHrid, name, enhancementLevel) => mocks.watched.push({ itemHrid, enhancementLevel }),
    // onUpdate/offUpdate default to no-ops so a test that only cares about
    // getAllSnapshots (most of them) doesn't also have to stub the update
    // subscription buildPanel()/destroy() now use; a test that does care
    // (the live-update tests) overrides them explicitly.
    // onUpdate/offUpdate default to a real (if minimal) subscription list —
    // most tests never touch it (they only care about getAllSnapshots), but
    // the live-update tests fire a captured listener to simulate the
    // snapshot store emitting a change while the sim panel is open.
    loadoutSnapshot: () =>
        mocks.loadoutStore
            ? {
                  onUpdate: (fn) => mocks.loadoutUpdateListeners.push(fn),
                  offUpdate: (fn) => {
                      mocks.loadoutUpdateListeners = mocks.loadoutUpdateListeners.filter((l) => l !== fn);
                  },
                  ...mocks.loadoutStore,
              }
            : null,
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: (hrid) => mocks.prices[hrid] || { bid: 0, ask: 0 } },
}));

vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        calculateExpectedValue: () => null,
        getCachedValue: () => null,
        calculateSingleContainer: (hrid) => mocks.openableValues?.[hrid] ?? null,
        calculateContainerValueAtTaxRate: () => null,
    },
}));

vi.mock('../../utils/background-work.js', () => ({
    runInBackground: (_name, work) =>
        new Promise((resolve) => {
            mocks.bgJobs.push(async () => resolve(await work()));
        }),
}));

vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));

// Geometry lives in IndexedDB and is never what these tests are about — the
// open flag beside it is, so that one records what it is told
vi.mock('../../utils/panel-geometry.js', () => ({
    restoreGeometry: async () => {},
    saveGeometry: async () => {},
    saveOpenState: async (panelKey, open) => {
        mocks.openCalls.push({ panelKey, open });
    },
    wasOpen: async () => mocks.wasOpen,
    reopenIfLeftOpen: async (panelKey, reopen) => {
        if (mocks.wasOpen) reopen();
    },
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
}));

vi.mock('./combat-sim-adapter.js', async () => {
    const { getItemPrice } = await import('../../utils/market-data.js');
    const evc = (await import('../market/expected-value-calculator.js')).default;
    // Faithful to the real one: coin untaxed, cowbell 18%, everything else the
    // 5% patch-live market rate the suite runs under; another player's explicit
    // rate (0 for an Iron Cow, bags included) when one is passed
    const taxedDropValue = (hrid, v, rate = null) => {
        mocks.taxedDropRates.push(rate);
        if (!(v > 0) || hrid === '/items/coin') return v;
        if (Number.isFinite(rate))
            return rate === 0 ? v : v * (1 - (hrid === '/items/bag_of_10_cowbells' ? 0.18 : rate));
        return v * (1 - (hrid === '/items/bag_of_10_cowbells' ? 0.18 : 0.05));
    };
    // The real dropUnitValue over the mocked price book and expected-value calculator
    const dropUnitValue = (hrid, rate = null) => {
        if (hrid === '/items/coin') return { priced: true, unitValue: 1 };
        const gross = getItemPrice(hrid, { context: 'profit', side: 'sell' });
        let unitValue = taxedDropValue(hrid, gross ?? 0, rate);
        if (unitValue === 0) {
            const ev = Number.isFinite(rate)
                ? evc.calculateContainerValueAtTaxRate(hrid, rate)
                : evc.getCachedValue(hrid) || evc.calculateSingleContainer(hrid);
            if (ev !== null && ev > 0) unitValue = ev;
        }
        return { priced: gross != null, unitValue };
    };
    return {
        seedSimPriceCache: (cache) => cache,

        // The real one copies the overlay's marker into the payload; the maps are the suite's
        buildGameDataPayload: (clientData) =>
            clientData?.testRulesPreview
                ? { ...mocks.gameData, testRulesPreview: clientData.testRulesPreview, dragonPlanetRules: true }
                : mocks.gameData,
        // The Party tab reads the live build only when asked to (Copy my build, or simming as yourself)
        buildPlayerDTO: () => null,
        buildAllPlayerDTOs: async () =>
            mocks.buildPlayerDTOs
                ? mocks.buildPlayerDTOs()
                : { players: mocks.playerDTOs, playerInfo: [], selfHrid: 'player1', missingMembers: [] },
        // The overlay adds a test-server zone, as the real one's actionDetailMap does
        getCombatZones: (clientData) =>
            clientData?.testRulesPreview
                ? [...mocks.zones, { hrid: '/actions/combat/dragon_planet', name: 'Dragon Planet', maxSpawnCount: 3 }]
                : mocks.zones,
        getCurrentCombatZone: () => null,
        getCommunityBuffs: () => ({}),
        calculateExpectedDrops: () => mocks.drops,
        calculateDungeonKeyCosts: () => [],
        calculateSimRevenue: (simResult, gameData, playerHrid, _hours, options) => {
            mocks.revenueCalls.push(playerHrid);
            mocks.revenueOptions.push(options);
            return mocks.revenueFor?.(simResult, playerHrid) || { netPerHour: 0, costPerHour: 0, revenuePerHour: 0 };
        },
        taxedDropValue,
        dropUnitValue,
        getZonesThatDropItem: () => [],
        getGuildBuffDetailMap: () => mocks.guildBuffDetailMap || {},
        guildBuffMaxLevel: (detail) => detail?.maxLevel ?? 20,
        parseShykaiImport: () => null,
        buildShykaiExportPlayer: () => ({}),
        recomputeLevelGapDebuffs: () => {},
        // Stands in for the real loadout-applying mutation: tags the DTO with
        // which loadout was "applied" (and records the call) rather than
        // resolving real equipment, which these tests have no game data for.
        applyLoadoutSnapshotToDTO: (dto, snapshotName) => {
            mocks.loadoutApplications.push({ hrid: dto?.hrid, snapshotName });
            dto.appliedLoadout = snapshotName;
            // Real applyLoadoutSnapshotToDTO overwrites food/drinks wholesale;
            // opted into per test via mocks.loadoutFood so the max-tier-food
            // ordering tests can prove the substitution sees the loadout's own
            // food, not whatever the DTO carried before the loadout ran.
            // Keyed by name either way: the per-sweep pickers now hand this the
            // actual snapshot object (see _resolveSoloPartyLoadout), not just its
            // name, so a plain string key would never match one.
            const foodKey = snapshotName && typeof snapshotName === 'object' ? snapshotName.name : snapshotName;
            if (mocks.loadoutFood?.[foodKey]) dto.food = mocks.loadoutFood[foodKey];
            return true;
        },
    };
});

vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: async (params) => {
        mocks.simRuns++;
        mocks.simRunArgs = params;
        return mocks.simResult || {};
    },
    runLabyrinthSimulation: async () => ({}),
    cancelSimulation: () => {},
    isSimulationInFlight: () => false,
    cancelActiveSimulations: () => {
        mocks.cancelActiveCalls++;
    },
    getMaxWorkers: () => 4,
    plannedWorkerCount: () => 1,
}));

// The upgrade advisor is kept real for `planWithinBudget`, which drags in the
// market and enhancement stack behind it — none of which this file is about
vi.mock('../combat/labyrinth-clear-rate.js', () => ({ default: {} }));
// The real one returns `{ price, source }`; the food substitution reads `.price`
// off it, so the stub has to be that shape rather than a bare number
vi.mock('../../utils/profit-helpers.js', () => ({
    // The 4% market sell tax a resale pays
    calculatePriceAfterTax: (price, rate = 0.04) => price * (1 - rate),
    outputTaxRate: (rate = 0.04) => rate,

    resolveItemPrice: (hrid) => ({ price: mocks.itemPrices[hrid] ?? 0 }),
}));
// A minimal stand-in for the real pricing-mode/patient-tick resolution: reads
// straight off `mocks.prices` (which already stands in for marketAPI.getPrice)
// so the Results detail view's `_getSellPrice`/`_getBuyPrice` — which now route
// through this instead of mapping ask/bid themselves — keep working, and the
// tick tests below can flip `mocks.patientTick` to prove they honour it.
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    // No price in these tests comes from the game's value map
    isPriceEstimated: () => false,
    getItemPrices: () => ({}),
    getItemPrice: (hrid, options = {}) => {
        const price = mocks.prices[hrid] || { bid: 0, ask: 0 };
        const side = options.side === 'buy' ? 'buy' : 'sell';
        let book;
        switch (mocks.pricingMode) {
            case 'conservative':
                book = side === 'buy' ? 'ask' : 'bid';
                break;
            case 'optimistic':
                book = side === 'buy' ? 'bid' : 'ask';
                break;
            case 'patientBuy':
                book = 'bid';
                break;
            default:
                book = 'ask';
        }
        const raw = price[book];
        if (!(raw > 0)) return null;
        // A buy priced at the bid moves up a tick, a sell priced at the ask
        // moves down one — the same patient leg `patientTickPrice` improves.
        const patientLeg = (side === 'buy' && book === 'bid') || (side === 'sell' && book === 'ask');
        if (mocks.patientTick && patientLeg) {
            return side === 'buy' ? raw + 1 : raw - 1;
        }
        return raw;
    },
}));
vi.mock('../../utils/enhancement-calculator.js', () => ({
    calculateEnhancement: () => ({}),
    blessedMirrorChance: () => 0,
    mirrorLandingOdds: (usedMirror) => usedMirror.map(() => 1),
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    // A test moves the bench to see a zone measured again
    getEnhancingParams: () => mocks.enhancingBench ?? {},
    getAutoDetectedParams: () => ({}),
    getProRatesParams: () => ({}),
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    getCheapestProtectionPrice: () => 0,
    getProductionCost: () => 0,
}));
vi.mock('../../utils/enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionCost: () => 0,
}));
vi.mock('../guild/guild-token-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    readTokenCreditExchange: () => ({ exchanges: mocks.tokenExchanges || [], source: 'client' }),
}));
vi.mock('../../utils/ability-cost-calculator.js', () => ({
    heldBookCount: () => 0,
    isStarterAbility: (hrid) => /fireball|poke/.test(hrid),
    // 1,000 XP a level, 500 XP a book — enough arithmetic for a book count
    explainAbilityLevelUpCost: (abilityHrid, level, xp, targetLevel) => ({
        books: (1000 * targetLevel - xp) / 500,
    }),
}));
vi.mock('./skilling-sim-helpers.js', () => ({ buildOverridesForSkill: () => ({}) }));
// The section itself is tested in talisman-line-ranking-ui.test.js; here only how the panel builds and drops it
vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => mocks.testServer,
}));
vi.mock('./talisman-line-ranking-ui.js', () => ({
    talismanRankingAvailable: () => mocks.talismanAvailable,
    TalismanLineRankingSection: class {
        constructor(host) {
            this.host = host;
            this.root = null;
            this.busy = false;
        }
        mount(container) {
            this.root = document.createElement('div');
            this.root.className = 'mwi-csim-talisman-rank-test';
            container.appendChild(this.root);
        }
        detach() {
            this.root?.remove();
            this.root = null;
        }
        isBusy() {
            return this.busy;
        }
        onShow() {}
    },
}));

vi.mock('./all-zones-runner.js', () => ({
    runAllZonesSimulation: async (params) => {
        mocks.allZonesRuns++;
        mocks.allZonesArgs = params;
        mocks.allZonesArgsLog.push(params);
        if (params.onProgress) params.onProgress(100);
        return mocks.allZonesResultFor ? mocks.allZonesResultFor(params) : mocks.allZonesResult;
    },
    cancelAllZonesSimulation: () => {},
}));

/**
 * The market-volume cap, as a per-item throttle map. Its arithmetic is
 * utils/liquidity-cap.js's tested business; this file proves the wiring — the
 * zones table ranks and scores the *capped* Profit/day, draws the marker, and
 * the snapshot keeps the raw claim.
 */
const liquidity = vi.hoisted(() => ({ throttleByItem: {}, calls: [] }));

vi.mock('../../utils/liquidity-cap.js', () => ({
    hasMeasuredVolume: () => false,
    itemDailyVolume: async (itemHrid) => ({ itemHrid, unitsPerDay: 0, days: 0, known: false }),
    // Synchronous, like the real cache-only variant — never starts a lookup,
    // so the wiring test can prove the table issues none of its own.
    capProfitRateCached: ({ goldPerHour, sells }) => {
        liquidity.calls.push({ type: 'cap', items: (sells || []).map((sold) => sold.itemHrid) });
        for (const sold of sells || []) {
            const throttle = liquidity.throttleByItem[sold.itemHrid];
            if (throttle !== undefined && throttle < 1) {
                return {
                    goldPerHour: goldPerHour * throttle,
                    capped: true,
                    limit: {
                        kind: 'volume',
                        note: 'limited by market volume (~1/week)',
                        detail: `${sold.name || sold.itemHrid} trades ~1/week, and you are not the only seller.`,
                        itemHrid: sold.itemHrid,
                        throttle,
                    },
                };
            }
        }
        return { goldPerHour, capped: false, limit: null };
    },
    liquidityMarkerHtml: (limit, { compact = false } = {}) =>
        limit ? `<span title="${limit.note} — ${limit.detail}">${compact ? 'vol-capped' : limit.note}</span>` : '',
}));

vi.mock('./sim-editor.js', () => ({
    SimEditor: class {
        constructor(options) {
            mocks.editorOptions = options;
        }
        getEditedDTOs() {
            return mocks.editedDTOs;
        }
        getSelfHrid() {
            return mocks.editorSelfHrid;
        }
        getActiveEditPlayer() {
            return mocks.editorActivePlayer;
        }
        getSoloMode() {
            return mocks.editorSoloMode;
        }
        setSoloMode(value) {
            mocks.editorSoloMode = value;
        }
        getSelectedLoadoutName() {
            return mocks.editorLoadoutName;
        }
        getLoadoutNameFor(playerHrid) {
            return mocks.editorLoadoutNameFor?.[playerHrid] || '';
        }
        getLoadoutIdFor(playerHrid) {
            return mocks.editorLoadoutIdFor?.[playerHrid] || '';
        }
        getOriginalDTO(playerHrid) {
            return mocks.editorOriginalDTOs?.[playerHrid] || null;
        }
        getPlayerInfo() {
            return mocks.editedDTOs
                ? Object.keys(mocks.editedDTOs).map((hrid) => ({ hrid, name: mocks.playerNames?.[hrid] ?? hrid }))
                : [];
        }
        getMissingMembers() {
            return mocks.missingMembers || [];
        }
        applyTriggerValueChanges(changes) {
            mocks.triggerApplied.push(changes);
            mocks.onApply?.(changes);
            return mocks.applyOutcome || { applied: changes.length, skipped: [] };
        }
        applyTriggerRowChanges(changes) {
            mocks.rowApplied.push(changes);
            return mocks.rowOutcome || { applied: changes.length, skipped: [], appliedChanges: changes };
        }
        isInitialized() {
            return true;
        }
        initEditor() {
            mocks.editorCalls.push('init');
        }
        refreshFromGame() {
            mocks.editorCalls.push('refresh');
            return false;
        }
        generateSimLabel(playerHrid) {
            mocks.labelPlayer = playerHrid;
            return 'Current Gear';
        }
        reset() {}
    },
}));

vi.mock('./scroll-pricing.js', async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, scrollTokenRate: () => mocks.scrollRate };
});
// The engine's classifiers stay real; the simulations behind them are the part that is stood in for
vi.mock('./verify-runner.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        verifyCombatCandidates: async (params) => {
            mocks.verifyCalls.push(params);
            return mocks.verifyImpl ? mocks.verifyImpl(params) : { rows: [], refused: 'rows' };
        },
        verifyTriggerChanges: async (params) => {
            mocks.triggerVerifyCalls.push(params);
            return mocks.triggerVerifyImpl ? mocks.triggerVerifyImpl(params) : { rows: [], refused: 'nothing' };
        },
    };
});
vi.mock('./upgrade-advisor.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        runUpgradeAnalysis: async (...args) => {
            mocks.upgradeRuns++;
            mocks.onRun?.(...args);
            // A distinct result per call, when a test needs to tell the players' runs apart
            if (mocks.upgradeResultFor) return mocks.upgradeResultFor(...args);
            return mocks.upgradeResult;
        },
        confirmUpgradeBudgetPlan: async (...args) => {
            mocks.onConfirm?.(...args);
            return mocks.confirmResult;
        },
    };
});

vi.mock('./upgrade-checkpoint.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        checkpointFingerprint: (...args) => {
            const fingerprint = actual.checkpointFingerprint(...args);
            mocks.fingerprints.push(fingerprint);
            return fingerprint;
        },
    };
});
vi.mock('./test-rules.js', async (importOriginal) => ({
    ...(await importOriginal()),
    testRulesRequested: () => mocks.testRules !== null,
    // Live unless a test says otherwise (the setting is not offered on the test server)
    testRulesOffered: () => mocks.testRulesOffered !== false,
    testRulesState: () => mocks.testRules || { on: false },
    exposeTestRulesDebug: () => true,
}));

const { default: ui } = await import('./combat-sim-ui.js');

beforeEach(() => {
    mocks.store.clear();
    mocks.bgJobs.length = 0;
});
const { describeCheckpointMismatch, createCheckpointWriter } = await import('./upgrade-checkpoint.js');
const { saveAllZonesSnapshot, loadAllZonesSnapshot, buildAllZonesSnapshot, triggerPricingStamp } =
    await import('./combat-sim-ui.js');

const HOUR_NS = 3600 * 1e9;
const OVERLAY = { testRulesPreview: { baseVersionTimestamp: 'live-1', targetVersionTimestamp: 'test-1' } };
const ON = { on: true, ok: true, clientData: OVERLAY };
const REFUSED = {
    on: true,
    ok: false,
    code: 'base-changed',
    message: 'Live data changed since this preview was built. It returns with a Toolasha update.',
};
const FLY = { hrid: '/actions/combat/fly', name: 'Fly', maxSpawnCount: 3, maxDifficulty: 0 };

const runResult = () => ({
    simulatedTime: HOUR_NS,
    zoneName: '/actions/combat/fly',
    difficultyTier: 0,
    encounters: 10,
    deaths: { player1: 0 },
    experienceGained: { player1: { defense: 100 } },
    consumablesUsed: { player1: { '/items/donut': 5 } },
});

function pickZone(hrid = '/actions/combat/fly') {
    const zone = ui.panel.querySelector('#mwi-csim-zone');
    zone.innerHTML = `<option value="${hrid}">Zone</option>`;
    zone.value = hrid;
}
const status = () => ui.panel.querySelector('#mwi-csim-status')?.textContent || '';
const zoneOptions = () => [...ui.panel.querySelectorAll('#mwi-csim-zone option')].map((option) => option.value);

describe('Simulate with test-server rules', () => {
    beforeEach(() => {
        mocks.testRules = null;
        mocks.simRuns = 0;
        mocks.allZonesRuns = 0;
        mocks.editedDTOs = null;
        mocks.zones = [FLY];
        mocks.simResult = runResult();
        mocks.allZonesResult = [];
        mocks.drops = new Map();
        ui.buildPanel();
        ui._allZonesMode = null;
        ui._simHistory = [];
    });

    afterEach(() => {
        mocks.testRules = null;
        ui.destroy();
        vi.restoreAllMocks();
        delete window.Toolasha;
    });

    test('Simulate runs on the overlay, marks the result and keeps its food use out of the live rates', async () => {
        mocks.testRules = ON;
        pickZone();
        const persist = vi.spyOn(ui, '_persistConsumableRates');

        await ui._onSimulate();

        expect(mocks.simRuns).toBe(1);
        expect(mocks.simRunArgs.gameData.testRulesPreview).toEqual(OVERLAY.testRulesPreview);
        expect(mocks.simRunArgs.gameData.dragonPlanetRules).toBe(true);
        expect(persist).not.toHaveBeenCalled();
        expect(ui.panel.querySelector('#mwi-csim-results [data-test-rules-badge]')).not.toBeNull();
        expect(ui._historyEntryLabel(ui._simHistory.at(-1)).title).toMatch(/^\[Test-server rules\] /);
        expect(status()).toContain('Test-server rules');
    });

    test('a run in a test-server zone, with drops and food live has never seen, draws in full', async () => {
        mocks.testRules = ON;
        pickZone('/actions/combat/dragon_planet');
        // Nothing in the live data manager knows these
        mocks.simResult = {
            ...runResult(),
            zoneName: '/actions/combat/dragon_planet',
            deaths: { player1: 0, '/monsters/star_dragon': 12 },
            consumablesUsed: { player1: { '/items/dragon_fruit_tart': 4 } },
            abilitiesUsed: { player1: { '/abilities/dragonbreath': 9 } },
        };
        mocks.drops = new Map([['/items/orions_star', 3]]);
        // The overlay names it; the live data manager does not know it
        const liveGameData = mocks.gameData;
        mocks.gameData = {
            ...liveGameData,
            itemDetailMap: { ...(liveGameData?.itemDetailMap || {}), '/items/orions_star': { name: "Orion's Star" } },
        };

        try {
            await ui._onSimulate();
        } finally {
            mocks.gameData = liveGameData;
        }

        expect(mocks.simRuns).toBe(1);
        const text = ui.panel.querySelector('#mwi-csim-results')?.textContent || '';
        expect(text).not.toContain('could not be drawn');
        expect(text).toContain("Orion's Star");
        expect(text).not.toContain('orions_star');
        expect(ui.panel.querySelector('#mwi-csim-results [data-test-rules-badge]')).not.toBeNull();
    });

    test('a baseline on the other rules draws no deltas, and one line says why', async () => {
        pickZone();
        mocks.testRules = ON;
        await ui._onSimulate();
        mocks.testRules = null;
        const deltas = vi.spyOn(ui, '_formatDelta');
        await ui._onSimulate();

        expect(ui._simHistory).toHaveLength(2);
        const results = ui.panel.querySelector('#mwi-csim-results');
        expect(results.querySelector('[data-baseline-other-rules]')?.textContent).toBe(
            'Baseline ran on other rules; no comparison.'
        );
        expect(deltas.mock.calls.length).toBeGreaterThan(0);
        expect(deltas.mock.calls.every(([, previous]) => previous === null || previous === undefined)).toBe(true);
        expect(results.textContent).not.toContain('could not be drawn');
        // The minimized line marks the newest run only when it was on test-server rules
        expect(ui._minimizedSummary()).not.toContain('Test-server rules');
    });

    test('the Comparison table and its CSV show a run on other rules without deltas, marked', async () => {
        pickZone();
        mocks.testRules = ON;
        await ui._onSimulate();
        mocks.testRules = null;
        // Far more XP: a delta would show if one were drawn
        mocks.simResult = { ...runResult(), experienceGained: { player1: { defense: 40000 } } };
        await ui._onSimulate();
        // The live run as the baseline, the test-rules run compared against it
        ui._comparisonBaseline = 1;
        ui._comparisonSlots = [0];
        ui._displayResults(ui._lastSimResult, ui._lastSimHours, ui._lastGameData);

        const row = ui.panel.querySelector('#mwi-csim-results tr[data-history-idx="0"]');
        expect(row?.querySelector('[data-other-rules]')?.textContent).toBe('(other rules)');
        expect(row.innerHTML).not.toMatch(/>\([+-]/);

        const blobs = [];
        vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
            blobs.push(blob);
            return 'blob:csv';
        });
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        ui.panel.querySelector('#mwi-csim-history-csv').click();
        const csv = await blobs[0].text();
        expect(csv).toContain('compared (other rules)');
    });

    test('two runs on the same rules compare as before', async () => {
        pickZone();
        await ui._onSimulate();
        const deltas = vi.spyOn(ui, '_formatDelta');
        mocks.simResult = { ...runResult(), experienceGained: { player1: { defense: 40000 } } };
        await ui._onSimulate();

        expect(ui.panel.querySelector('#mwi-csim-results [data-baseline-other-rules]')).toBeNull();
        expect(deltas.mock.calls.some(([, previous]) => previous !== null && previous !== undefined)).toBe(true);
        // In the Comparison table too
        ui._comparisonBaseline = 1;
        ui._comparisonSlots = [0];
        deltas.mockClear();
        ui._displayResults(ui._lastSimResult, ui._lastSimHours, ui._lastGameData);
        const row = ui.panel.querySelector('#mwi-csim-results tr[data-history-idx="0"]');
        expect(row.querySelector('[data-other-rules]')).toBeNull();
        expect(row.innerHTML).toMatch(/>\([+-]/);
    });

    test('the minimized line marks a test-server-rules run', async () => {
        pickZone();
        mocks.testRules = ON;
        mocks.revenueFor = () => ({ netPerHour: 1000, costPerHour: 0, revenuePerHour: 1000 });
        try {
            await ui._onSimulate();
        } finally {
            mocks.revenueFor = null;
        }
        expect(ui._minimizedSummary()).toMatch(/^Last: Test-server rules · /);
    });

    test('turning the setting while All Zones runs leaves its checklist alone; after, the ticks are kept', () => {
        mocks.zones = [FLY, { hrid: '/actions/combat/swamp', name: 'Swamp', maxSpawnCount: 3, maxDifficulty: 0 }];
        ui._allZonesMode = 'group';
        ui._updateAllZonesUI();
        const box = (hrid) => ui.panel.querySelector(`.mwi-csim-zone-cb[data-hrid="${hrid}"]`);
        box('/actions/combat/swamp').checked = false;

        ui.isRunning = true;
        mocks.testRules = ON;
        ui._onTestRulesChanged();
        expect(box('/actions/combat/dragon_planet')).toBeNull();
        ui.isRunning = false;

        ui._onTestRulesChanged();
        expect(box('/actions/combat/dragon_planet')?.checked).toBe(true);
        expect(box('/actions/combat/swamp').checked).toBe(false);
        expect(box('/actions/combat/fly').checked).toBe(true);
        expect(ui.panel.querySelector('#mwi-csim-checkall').checked).toBe(false);
    });

    test('with the setting off the run is live: no marker, no badge, the rates are kept', async () => {
        pickZone();
        const persist = vi.spyOn(ui, '_persistConsumableRates');

        await ui._onSimulate();

        expect(mocks.simRuns).toBe(1);
        expect(mocks.simRunArgs.gameData.testRulesPreview).toBeUndefined();
        expect(persist).toHaveBeenCalledTimes(1);
        expect(ui.panel.querySelector('[data-test-rules-badge]')).toBeNull();
        expect(ui._historyEntryLabel(ui._simHistory.at(-1)).title).not.toContain('Test-server rules');
    });

    test('refused (live data moved): says why and runs nothing', async () => {
        mocks.testRules = REFUSED;
        pickZone();

        await ui._onSimulate();

        expect(mocks.simRuns).toBe(0);
        expect(status()).toContain('Live data changed since this preview was built');
    });

    test('turned off mid-run: the result keeps the rules it ran on, and its rates stay out of storage', async () => {
        mocks.testRules = ON;
        pickZone();
        const persist = vi.spyOn(ui, '_persistConsumableRates');
        // The runner reads the result as the run ends: the setting goes off just then
        const result = runResult();
        Object.defineProperty(mocks, 'simResult', {
            configurable: true,
            get() {
                mocks.testRules = null;
                return result;
            },
        });
        try {
            await ui._onSimulate();
        } finally {
            Object.defineProperty(mocks, 'simResult', { configurable: true, writable: true, value: null });
        }

        expect(mocks.testRules).toBeNull();
        expect(persist).not.toHaveBeenCalled();
        expect(ui.panel.querySelector('[data-test-rules-badge]')).not.toBeNull();
        expect(ui._historyEntryLabel(ui._simHistory.at(-1)).title).toMatch(/^\[Test-server rules\] /);
    });

    test('a test-server zone left picked after the setting goes off is refused, not simmed on live data', async () => {
        window.Toolasha = {
            Testrules: {
                patchJson: JSON.stringify({
                    format: 1,
                    maps: { actionDetailMap: { set: { '/actions/combat/dragon_planet': {} } } },
                }),
            },
        };
        pickZone('/actions/combat/dragon_planet');

        await ui._onSimulate();

        expect(mocks.simRuns).toBe(0);
        expect(status()).toContain('/actions/combat/dragon_planet');
        expect(status()).toContain('Turn test-server rules back on');
    });

    test('All Zones under test rules shows the badge and never writes the saved snapshot', async () => {
        mocks.testRules = ON;
        mocks.allZonesResult = [
            { simulatedTime: HOUR_NS, encounters: 10, deaths: { player1: 0 }, experienceGained: {} },
        ];
        ui._allZonesMode = 'group';
        ui._updateAllZonesUI();
        await saveAllZonesSnapshot(buildAllZonesSnapshot([], { savedAt: 1700000000000, fingerprint: 'mine' }));
        const before = await loadAllZonesSnapshot();

        await ui._onSimulateAllZones();

        expect(mocks.allZonesRuns).toBe(1);
        expect(mocks.allZonesArgs.gameData.testRulesPreview).toEqual(OVERLAY.testRulesPreview);
        expect(ui.panel.querySelector('#mwi-csim-results [data-test-rules-badge]')).not.toBeNull();
        // Its CSV file is named apart from a live one
        expect(ui.panel.querySelector('#mwi-csim-results [data-csv-export]')?.dataset.csvExport).toBe(
            'combatsim-all-zones-test-rules'
        );
        expect(ui._allZonesSnapshotMeta).toBeNull();
        expect(await loadAllZonesSnapshot()).toEqual(before);
    });

    test('All Zones with the setting off writes the snapshot as before', async () => {
        mocks.allZonesResult = [
            { simulatedTime: HOUR_NS, encounters: 10, deaths: { player1: 0 }, experienceGained: {} },
        ];
        ui._allZonesMode = 'group';
        ui._updateAllZonesUI();
        await saveAllZonesSnapshot(buildAllZonesSnapshot([], { savedAt: 1700000000000, fingerprint: 'mine' }));
        const before = await loadAllZonesSnapshot();

        await ui._onSimulateAllZones();

        expect(mocks.allZonesRuns).toBe(1);
        expect(ui._allZonesSnapshotMeta).not.toBeNull();
        expect(await loadAllZonesSnapshot()).not.toEqual(before);
        expect(ui.panel.querySelector('#mwi-csim-results [data-csv-export]')?.dataset.csvExport).toBe(
            'combatsim-all-zones'
        );
    });

    test('the zone picker lists the test-server zones only while the rules apply, and follows the setting', () => {
        mocks.testRules = ON;
        ui.populateZones();
        expect(zoneOptions()).toContain('/actions/combat/dragon_planet');

        mocks.testRules = null;
        mocks.settingChangeCallbacks.get('combatSim_testServerRules')();
        expect(zoneOptions()).not.toContain('/actions/combat/dragon_planet');
        expect(ui.panel.querySelector('#mwi-csim-test-rules-banner').style.display).toBe('none');
    });

    test('the checkbox above the zone picker is the setting: ticking it writes it and the line follows', () => {
        const toggle = () => ui.panel.querySelector('#mwi-csim-test-rules-toggle');
        const text = () => ui.panel.querySelector('#mwi-csim-test-rules-text').textContent;
        mocks.testRulesWrites = [];
        mocks.onTestRulesSet = (value) => {
            mocks.testRules = value ? ON : null;
            mocks.settingChangeCallbacks.get('combatSim_testServerRules')();
        };
        try {
            expect(ui.panel.querySelector('#mwi-csim-test-rules-row').style.display).toBe('block');
            expect(toggle().checked).toBe(false);
            expect(text()).toContain('preview the next changes');

            toggle().checked = true;
            toggle().dispatchEvent(new Event('change'));
            expect(mocks.testRulesWrites).toEqual([true]);
            expect(text()).toBe(
                "Test-server rules: runs use the test server's game data (Simulate, All Zones and Upgrade analysis)."
            );
            expect(zoneOptions()).toContain('/actions/combat/dragon_planet');

            toggle().checked = false;
            toggle().dispatchEvent(new Event('change'));
            expect(mocks.testRulesWrites).toEqual([true, false]);
            expect(zoneOptions()).not.toContain('/actions/combat/dragon_planet');
        } finally {
            mocks.onTestRulesSet = null;
        }
    });

    test('the settings panel turning it on from outside ticks the checkbox', () => {
        mocks.testRules = ON;
        mocks.settingChangeCallbacks.get('combatSim_testServerRules')();
        expect(ui.panel.querySelector('#mwi-csim-test-rules-toggle').checked).toBe(true);
        mocks.testRules = null;
        mocks.settingChangeCallbacks.get('combatSim_testServerRules')();
        expect(ui.panel.querySelector('#mwi-csim-test-rules-toggle').checked).toBe(false);
    });

    test('where the setting is not offered (the test server) the checkbox is hidden', () => {
        mocks.testRulesOffered = false;
        try {
            ui.destroy();
            ui.buildPanel();
            expect(ui.panel.querySelector('#mwi-csim-test-rules-row').style.display).toBe('none');
        } finally {
            mocks.testRulesOffered = true;
        }
    });

    test('ticked but unable to apply, a line under the checkbox says why', () => {
        const banner = () => ui.panel.querySelector('#mwi-csim-test-rules-banner');
        mocks.testRules = REFUSED;
        mocks.settingChangeCallbacks.get('combatSim_testServerRules')();
        expect(ui.panel.querySelector('#mwi-csim-test-rules-toggle').checked).toBe(true);
        expect(banner().style.display).toBe('block');
        expect(banner().textContent).toContain('Cannot apply: Live data changed');
        // The editor shows live data then; the runs refuse
        expect(ui._panelClientData()).toBeUndefined();
        expect(zoneOptions()).not.toContain('/actions/combat/dragon_planet');
    });

    test('the editor is handed the overlay as its game data, and live data when the setting is off', () => {
        mocks.testRules = ON;
        expect(mocks.editorOptions.gameDataSource()).toBe(OVERLAY);
        mocks.testRules = null;
        expect(mocks.editorOptions.gameDataSource()).toBeUndefined();
    });

    test('Seek and Tune refuse under test rules and start nothing, pointing at the checkbox', async () => {
        mocks.testRules = ON;
        pickZone();
        ui._seekItems = [{ itemHrid: '/items/cheese', name: 'Cheese' }];
        ui._seekSelectedItem = { itemHrid: '/items/cheese', name: 'Cheese' };
        ui.panel.querySelector('#mwi-csim-seek-input').value = 'Cheese';

        for (const run of [() => ui._onSeek(), () => ui._onTuneTriggers()]) {
            ui._setStatus('');
            await run();
            expect(status()).toContain(
                'runs on live rules only. Untick Test-server rules on the Configure tab to use it.'
            );
            expect(status()).not.toContain('Combat Simulator settings');
        }
        expect(mocks.simRuns).toBe(0);
        expect(mocks.upgradeRuns).toBe(0);
        // Switch weapon and the Party search ask the panel the same question
        expect(ui._weaponSwitchContext('player1').error).toContain('Switch weapon runs on live rules only');
        expect(ui._testRulesRefusal('The Party search')).toContain('The Party search runs on live rules only');
        mocks.testRules = null;
        expect(ui._testRulesRefusal('The Party search')).toBeNull();
    });

    test('the trigger pricing stamp names the rules while they are asked for, and is unchanged otherwise', () => {
        expect(triggerPricingStamp()).not.toHaveProperty('testRules');
        mocks.testRules = ON;
        expect(triggerPricingStamp().testRules).toBe('test-rules:test-1@live-1');
        mocks.testRules = REFUSED;
        expect(triggerPricingStamp().testRules).toBe('refused');
    });
});

/**
 * The Upgrade tab on the test-server rules. Worst failure: a test-rules figure shown (or remembered) as a live one,
 * or a figure carried from one rules into the other (a resumed run, a kept zone). Mild: a row left unranked.
 * The advisor is the suite's stand-in here; its own suite (`upgrade-advisor.test-rules.test.js`) runs the real one.
 */
describe('Upgrade analysis under test-server rules', () => {
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const BASELINE = { dps: 100, xpPerHour: 1000, profitPerHour: 1000, deathsPerHour: 0, encountersPerHour: 10 };
    const upgradeRow = (description, cost) => ({
        candidate: { description, slot: '/equipment_types/body', type: 'tier', upgradeHrid: `/items/${description}` },
        cost,
        metrics: { dps: 101, xpPerHour: 1000, profitPerHour: 1000, deathsPerHour: 0, encountersPerHour: 10 },
        deltas: { dps: 1, xp: 0, profit: 0, deaths: 0, encounters: 0 },
        goldPer: { dps: cost ?? Infinity, xp: Infinity, profit: Infinity, deaths: Infinity, encounters: Infinity },
        economics: { profitGainPerHour: 0, paybackHours: 1, repayHours: 1, roiAnnualPct: 1 },
        ...(cost == null ? { costDetail: { unpriced: ['Taurus Slasher'], testRules: true } } : {}),
    });
    const resultsBox = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const badge = () => resultsBox().querySelector('[data-test-rules-badge]');
    const rememberedKeys = () => [...mocks.store.keys()].filter((key) => key.includes('combatSimUpgradeResults'));
    const press = async () => {
        ui.panel.querySelector('#mwi-csim-upgrade-run').click();
        await settle();
    };
    /** The rules of a result, as the advisor's own context carries them */
    const resultOn = (rules, rows) => ({
        baseline: BASELINE,
        results: rows,
        candidateCount: rows.length,
        food: null,
        context: { gameData: rules ? { testRulesPreview: rules.clientData.testRulesPreview } : { itemDetailMap: {} } },
    });
    const runs = [];

    beforeEach(async () => {
        mocks.testRules = null;
        mocks.remember = true;
        mocks.gameData = { itemDetailMap: {}, actionDetailMap: {} };
        mocks.upgradeRuns = 0;
        mocks.zones = [FLY];
        mocks.editedDTOs = { player1: { hrid: 'player1', equipment: {} } };
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Ann' };
        mocks.upgradeResultFor = null;
        runs.length = 0;
        mocks.onRun = (params, progress, options) => runs.push({ params, options });
        mocks.upgradeResult = resultOn(null, [upgradeRow('Regal Sword', 1_000_000)]);
        ui._zoneExtras = [];
        ui._zoneRunCache = null;
        ui.buildPanel();
        await settle();
        const zone = ui.panel.querySelector('#mwi-csim-zone');
        zone.innerHTML = '<option value="/actions/combat/fly">Fly</option>';
        zone.value = '/actions/combat/fly';
        ui.panel.querySelector('[data-upgrade-mode="equipment"]').checked = true;
    });

    afterEach(() => {
        mocks.testRules = null;
        mocks.remember = false;
        mocks.onRun = null;
        mocks.upgradeResultFor = null;
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.playerNames = null;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        ui._zoneRunCache = null;
        ui.destroy();
        vi.restoreAllMocks();
        delete window.Toolasha;
    });

    test('Analyze runs on the overlay: the whole run is handed it, the table is marked and the unpriced row says why', async () => {
        mocks.testRules = ON;
        mocks.upgradeResult = resultOn(ON, [upgradeRow('Regal Sword', 1_000_000), upgradeRow('Taurus Slasher', null)]);
        await press();

        expect(runs).toHaveLength(1);
        expect(runs[0].options.gameData.testRulesPreview).toEqual(OVERLAY.testRulesPreview);
        expect(runs[0].options.gameData.dragonPlanetRules).toBe(true);
        expect(badge()).toBeTruthy();
        expect(badge().textContent).toContain('Test-server rules');
        expect(badge().textContent).toContain('unpriced');
        expect(ui._upgradeResultsData.testRules).toBe('test-rules:test-1@live-1');
        expect(status()).toContain('Analysis complete');
        expect(status()).toContain('Run on Test-server rules; prices are live.');
        // The row the test server adds is listed beside the priced one, with the reason it has no price
        const unpriced = resultsBox().querySelector('[data-unpriced-reason]');
        expect(unpriced.textContent).toContain('Taurus Slasher differs on the test server');
    });

    test('a test-rules run is never remembered, and the live record from before is left as it was', async () => {
        await press();
        const live = rememberedKeys();
        expect(live).toHaveLength(1);
        const before = JSON.stringify(mocks.store.get(live[0]));
        expect(JSON.parse(before).data.testRules).toBeUndefined();

        mocks.testRules = ON;
        mocks.upgradeResult = resultOn(ON, [upgradeRow('Taurus Slasher', 5)]);
        await press();
        expect(badge()).toBeTruthy();
        expect(rememberedKeys()).toEqual(live);
        expect(JSON.stringify(mocks.store.get(live[0]))).toBe(before);
    });

    test('live rules are as before: live data to the advisor, no marker, remembered', async () => {
        await press();
        expect(runs[0].options.gameData).toBe(mocks.gameData);
        expect(badge()).toBeNull();
        expect(ui._upgradeResultsData.testRules).toBeUndefined();
        expect(rememberedKeys()).toHaveLength(1);
    });

    test('refused (live data moved): says why, runs nothing, touches no checkpoint, keeps the table', async () => {
        await press();
        const held = ui._upgradeResultsData;
        const stored = new Map(mocks.store);
        mocks.upgradeRuns = 0;
        mocks.testRules = REFUSED;

        for (const resume of [false, true]) {
            ui._setStatus('');
            await ui._onUpgradeAnalyze({ resume });
            expect(status()).toBe(`Test-server rules: ${REFUSED.message}`);
        }
        expect(mocks.upgradeRuns).toBe(0);
        expect(ui._upgradeRunning).toBeFalsy();
        expect(ui._upgradeResultsData).toBe(held);
        expect([...mocks.store.keys()]).toEqual([...stored.keys()]);
    });

    test('the setting turned off mid-run: the result keeps its rules and the marker, and is still not remembered', async () => {
        mocks.testRules = ON;
        mocks.upgradeResult = resultOn(ON, [upgradeRow('Regal Sword', 1_000_000)]);
        mocks.onRun = (...args) => {
            runs.push({ params: args[0], options: args[2] });
            mocks.testRules = null;
        };
        await press();
        expect(badge()).toBeTruthy();
        expect(ui._upgradeResultsData.testRules).toBe('test-rules:test-1@live-1');
        expect(rememberedKeys()).toEqual([]);
    });

    test('the checkpoint is fingerprinted by rules: a run on one never resumes on the other', async () => {
        mocks.fingerprints.length = 0;
        await press();
        mocks.testRules = ON;
        mocks.upgradeResult = resultOn(ON, [upgradeRow('Regal Sword', 1_000_000)]);
        await press();
        const [live, test] = mocks.fingerprints;
        expect(live.rules).toBeTruthy();
        expect(test.rules).toBeTruthy();
        expect(test.rules).not.toBe(live.rules);
        // Everything else is the same run: the rules alone tell them apart
        expect({ ...test, rules: null }).toEqual({ ...live, rules: null });
        expect(describeCheckpointMismatch(live, test)).toEqual(['the game rules (live or test-server)']);
    });

    test('a kept Compare zones run of one rules is not reused by the other', () => {
        const params = {
            playerDTOs: [{ hrid: 'player1', equipment: {} }],
            playerIndex: 0,
            selfHrid: 'player1',
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 10,
            upgradeModes: ['equipment'],
        };
        const live = ui._zoneRunSig(params, mocks.gameData);
        const test = ui._zoneRunSig(params, { ...mocks.gameData, testRulesPreview: OVERLAY.testRulesPreview });
        const otherPatch = ui._zoneRunSig(params, {
            ...mocks.gameData,
            testRulesPreview: { ...OVERLAY.testRulesPreview, targetVersionTimestamp: 'test-2' },
        });
        expect(new Set([live, test, otherPatch]).size).toBe(3);
        expect(ui._zoneRunSig(params, mocks.gameData)).toBe(live);
    });

    test('every candidate unpriced: marked, nothing ranked, no budget, each listed with its reason', async () => {
        mocks.testRules = ON;
        mocks.upgradeResult = resultOn(ON, [upgradeRow('Taurus Slasher', null), upgradeRow('Taurus Helm', null)]);
        await press();
        expect(badge()).toBeTruthy();
        expect(resultsBox().querySelectorAll('[data-unpriced-reason]')).toHaveLength(2);
        expect(resultsBox().querySelector('[data-upgrade-budget]')).toBeNull();
        expect(status()).toContain('Analysis complete');
    });

    test("nothing to do: the empty answer is still marked as the test server's", async () => {
        mocks.testRules = ON;
        mocks.upgradeResult = resultOn(ON, []);
        await press();
        expect(badge()).toBeTruthy();
        expect(rememberedKeys()).toEqual([]);
    });

    test('a run stopped under test rules keeps its marker and is not remembered', async () => {
        mocks.testRules = ON;
        mocks.upgradeResult = resultOn(ON, [upgradeRow('Regal Sword', 1_000_000)]);
        mocks.onRun = () => {
            ui._upgradeAborted = true;
        };
        await press();
        expect(ui._upgradeResultsData.testRules).toBe('test-rules:test-1@live-1');
        expect(badge()).toBeTruthy();
        expect(rememberedKeys()).toEqual([]);
    });

    test('a library that is missing refuses like a moved live base: says why, runs nothing', async () => {
        await press();
        mocks.upgradeRuns = 0;
        mocks.testRules = { on: true, ok: false, code: 'no-patch', message: 'The test-server rules are not loaded.' };
        await ui._onUpgradeAnalyze({ resume: false });
        expect(status()).toBe('Test-server rules: The test-server rules are not loaded.');
        expect(mocks.upgradeRuns).toBe(0);
    });

    test('a resume never crosses rules: a live record under the test rules runs nothing and names the rules', async () => {
        // An interrupted run of the live rules: its record, written by the real writer, with this panel's own
        // fingerprint for it
        mocks.fingerprints.length = 0;
        await press();
        const writer = createCheckpointWriter({
            key: 'combatSimUpgradeCheckpoint_char1',
            ownerId: 'char1',
            fingerprint: mocks.fingerprints.at(-1),
            summary: { zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 10, upgradeModes: ['equipment'] },
        });
        await writer.claim();
        writer.begin({
            seed: 1,
            priceEntries: [],
            candidates: [{ description: 'a' }],
            candidateKeys: ['k:a'],
            rows: [],
            firstPassMs: 0,
        });
        writer.baseline('digest-1');
        await writer.flush();
        const before = runs.length;
        mocks.upgradeRuns = 0;

        mocks.testRules = ON;
        ui._setStatus('');
        await ui._onUpgradeAnalyze({ resume: true });
        expect(runs).toHaveLength(before);
        expect(mocks.upgradeRuns).toBe(0);
        expect(status()).toBe('Not resumed: see the line above the results.');
        expect(ui._checkpointBlocked.reasons).toEqual(['the game rules (live or test-server)']);
        expect(ui._checkpointBlocked.final).toBe(false);
    });

    test('a row of the test server offers no Buy, Watch or goal buttons that would write its names', async () => {
        mocks.upgradeResult = resultOn(null, [upgradeRow('Regal Sword', 1_000_000)]);
        await press();
        const live = resultsBox().querySelectorAll('[data-buy-action]').length;
        mocks.testRules = ON;
        mocks.upgradeResult = resultOn(ON, [upgradeRow('Regal Sword', 1_000_000)]);
        await press();
        expect(live).toBeGreaterThan(0);
        expect(resultsBox().querySelectorAll('[data-buy-action]')).toHaveLength(0);
    });

    test('All players hands every player the one overlay and marks each section; nothing is remembered', async () => {
        mocks.editedDTOs = {
            player1: { hrid: 'player1', equipment: {} },
            player2: { hrid: 'player2', equipment: {} },
        };
        mocks.playerNames = { player1: 'Ann', player2: 'Bo' };
        const select = ui.panel.querySelector('#mwi-csim-upgrade-player');
        select.innerHTML += '<option value="all">All players</option>';
        select.value = 'all';
        mocks.testRules = ON;
        mocks.upgradeResult = resultOn(ON, [upgradeRow('Regal Sword', 1_000_000)]);
        await press();

        expect(runs).toHaveLength(2);
        for (const run of runs) expect(run.options.gameData.testRulesPreview).toEqual(OVERLAY.testRulesPreview);
        // One player's section is open at a time
        expect(resultsBox().querySelectorAll('[data-test-rules-badge]').length).toBeGreaterThanOrEqual(1);
        expect(ui._allPlayersRun.entries.every((entry) => entry.results.testRules)).toBe(true);
        expect(rememberedKeys()).toEqual([]);
    });

    test('Compare zones hands every zone the one overlay, and marks each section and the weighted table', async () => {
        mocks.zones = [
            { hrid: '/zones/a', name: 'Alpha', maxSpawnCount: 3 },
            { hrid: '/zones/b', name: 'Beta', maxSpawnCount: 3 },
        ];
        const zone = ui.panel.querySelector('#mwi-csim-zone');
        zone.innerHTML = mocks.zones.map((z) => `<option value="${z.hrid}">${z.name}</option>`).join('');
        zone.value = '/zones/a';
        const box = ui.panel.querySelector('#mwi-csim-upgrade-zones-on');
        box.checked = true;
        box.dispatchEvent(new Event('change', { bubbles: true }));
        mocks.testRules = ON;
        mocks.upgradeResultFor = ({ zoneHrid, playerDTOs, playerIndex }) => ({
            ...resultOn(ON, [upgradeRow('Regal Sword', 1_000_000)]),
            context: {
                gameData: { testRulesPreview: OVERLAY.testRulesPreview },
                playerHrid: playerDTOs[playerIndex].hrid,
                playerIndex,
                playerDTOs,
                zoneHrid,
            },
        });
        await press();

        expect(runs.length).toBeGreaterThanOrEqual(2);
        for (const run of runs) expect(run.options.gameData.testRulesPreview).toEqual(OVERLAY.testRulesPreview);
        expect(resultsBox().querySelectorAll('[data-test-rules-badge]').length).toBeGreaterThanOrEqual(2);
        expect(resultsBox().querySelector('[data-zones-combined] [data-test-rules-badge]')).toBeTruthy();
        expect(rememberedKeys()).toEqual([]);
    });
});
