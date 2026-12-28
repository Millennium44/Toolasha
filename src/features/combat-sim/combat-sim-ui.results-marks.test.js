/** @vitest-environment happy-dom */

/**
 * Combat Sim panel: what a profit figure leaves out is marked (an unpriced drop, an unpriced running cost), and a
 * history row never shows figures for a player its run did not have. The mocks are the ones
 * `combat-sim-ui.upgrade-player-change.test.js` builds the panel with; `combat-sim-ui.test.js` is at its heap ceiling.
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
            if (key === 'combatSim_partyFinder') return mocks.partyFinder;
            if (key === 'combatSim_talismanLineRanking') return mocks.talismanRanking;
            return fallback;
        },
        // Real `setSetting`/`setSettingValue` fire the registered change callback
        // synchronously; the pricing quick-settings row (and the dropdowns it is
        // built from) depend on that to resync themselves after their own write.
        setSetting: (key, value) => {
            if (key === 'profitCalc_patientTickBuy' || key === 'profitCalc_patientTickSell') mocks.patientTick = value;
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

        buildGameDataPayload: () => mocks.gameData,
        // The Party tab reads the live build only when asked to (Copy my build, or simming as yourself)
        buildPlayerDTO: () => null,
        buildAllPlayerDTOs: async () =>
            mocks.buildPlayerDTOs
                ? mocks.buildPlayerDTOs()
                : { players: mocks.playerDTOs, playerInfo: [], selfHrid: 'player1', missingMembers: [] },
        getCombatZones: () => mocks.zones,
        getCurrentCombatZone: () => null,
        getCommunityBuffs: () => ({}),
        calculateExpectedDrops: () => mocks.drops,
        calculateDungeonKeyCosts: (_dropMap, getKeyPrice) => mocks.dungeonKeys?.(getKeyPrice) ?? [],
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

// No dungeon key has a price here
vi.mock('../../utils/key-cost.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getKeyUnitCost: () => null,
    getKeyCostInfo: () => ({ unitCost: null, estimated: false }),
}));

const { default: ui, profitGapMark, unpricedCostFloorMark, UPGRADE_PLAN_METRICS } = await import('./combat-sim-ui.js');

beforeEach(() => {
    mocks.store.clear();
    mocks.bgJobs.length = 0;
});

describe('profit marks', () => {
    test('a drop nothing prices is a floor, a running cost nothing prices a ceiling, both neither', () => {
        expect(profitGapMark({})).toBe('');
        expect(profitGapMark({ unpricedDrops: ['/items/blueberry'] })).toContain('data-unpriced-floor');
        const ceiling = profitGapMark({ unpricedCosts: ['/items/donut'] });
        expect(ceiling).toContain('data-unpriced-ceiling');
        expect(ceiling).toContain('≤');
        const both = profitGapMark({ unpricedDrops: ['/items/blueberry'], unpricedCosts: ['/items/donut'] });
        expect(both).toContain('data-unpriced-profit');
        expect(both).not.toContain('≥');
        // An estimate is the weakest mark: shown only when nothing is unpriced
        expect(profitGapMark({ estimated: ['/items/donut'] })).toContain('data-cost-estimated');
        expect(profitGapMark({ unpricedCosts: ['/items/donut'], estimated: ['/items/tea'] })).not.toContain(
            'data-cost-estimated'
        );
        expect(unpricedCostFloorMark([])).toBe('');
        expect(unpricedCostFloorMark(['/items/donut'])).toContain('data-unpriced-cost');
    });
});

describe('All Zones table: figures that counted an unpriced item as 0 are marked', () => {
    const HOUR_NS = 3600 * 1e9;
    const result = (name, revenue = {}) => ({
        zone: { name, difficultyTier: 0, zoneHrid: `/actions/combat/${name}` },
        simResult: {
            simulatedTime: HOUR_NS,
            encounters: 10,
            deaths: { player1: 0 },
            experienceGained: { player1: { defense: 900 } },
        },
        revenue: { netPerHour: 100, revenuePerHour: 150, costPerHour: 50, dropEntries: [], ...revenue },
    });
    const cell = (name, col) => {
        const tr = [...ui.panel.querySelectorAll('#mwi-csim-results tbody tr')].find((r) =>
            r.cells[0].textContent.includes(name)
        );
        const index = [...ui.panel.querySelectorAll('#mwi-csim-results th')].findIndex((th) => th.dataset.col === col);
        return tr.cells[index];
    };

    beforeEach(() => {
        ui.buildPanel();
        ui._allZonesSortCol = null;
    });

    afterEach(() => {
        ui.destroy();
    });

    test('an unpriced drop marks revenue and profit as a floor; a fully priced zone carries no mark', async () => {
        await ui._displayAllZonesResults(
            [result('Skunk', { unpricedDrops: ['/items/blueberry', '/items/blueberry_cake'] }), result('Fly')],
            1,
            {}
        );
        for (const col of ['revenue', 'profit', 'profitDay']) {
            expect(cell('Skunk', col).querySelector('[data-unpriced-floor]')).not.toBeNull();
            expect(cell('Fly', col).querySelector('[data-unpriced-floor]')).toBeNull();
        }
        expect(cell('Skunk', 'expenses').querySelector('[data-unpriced-cost]')).toBeNull();
        // The figure itself is unchanged
        expect(cell('Skunk', 'profit').textContent).toContain('100');
    });

    test('an unpriced consumable or dungeon key marks the cost a floor and the profit a ceiling', async () => {
        await ui._displayAllZonesResults(
            [
                result('Donut', { unpricedConsumables: ['/items/donut'] }),
                result('Keys', { unpricedKeys: ['/items/chimerical_entry_key'] }),
                result('Fly'),
            ],
            1,
            {}
        );
        for (const zone of ['Donut', 'Keys']) {
            expect(cell(zone, 'expenses').querySelector('[data-unpriced-cost]')).not.toBeNull();
            expect(cell(zone, 'profit').querySelector('[data-unpriced-ceiling]')).not.toBeNull();
            expect(cell(zone, 'profitDay').querySelector('[data-unpriced-ceiling]')).not.toBeNull();
            expect(cell(zone, 'revenue').querySelector('[data-unpriced-floor]')).toBeNull();
        }
        expect(cell('Fly', 'profit').querySelector('[data-unpriced-ceiling]')).toBeNull();
        expect(cell('Fly', 'expenses').querySelector('[data-unpriced-cost]')).toBeNull();
    });

    test('a zone with both an unpriced drop and an unpriced cost is called neither a floor nor a ceiling', async () => {
        await ui._displayAllZonesResults(
            [
                result('Both', { unpricedDrops: ['/items/blueberry'], unpricedConsumables: ['/items/donut'] }),
                result('Fly'),
            ],
            1,
            {}
        );
        const profit = cell('Both', 'profit');
        expect(profit.querySelector('[data-unpriced-profit]')).not.toBeNull();
        expect(profit.querySelector('[data-unpriced-floor]')).toBeNull();
        expect(profit.querySelector('[data-unpriced-ceiling]')).toBeNull();
    });

    test("the Best profit headline carries the winning zone's mark", async () => {
        await ui._displayAllZonesResults(
            [
                result('Skunk', { netPerHour: 900, unpricedDrops: ['/items/blueberry'] }),
                result('Fly', { netPerHour: 100 }),
            ],
            1,
            {}
        );
        const headline = [...ui.panel.querySelectorAll('#mwi-csim-results span')].find((el) =>
            el.textContent.includes('Best profit')
        ).parentElement;
        expect(headline.textContent).toContain('Skunk');
        expect(headline.querySelector('[data-unpriced-floor]')).not.toBeNull();
    });
});

describe('Comparison table: a run that did not have the open player shows no figures for them', () => {
    const HOUR_NS = 3600 * 1e9;
    const run = (hrids, xp) => ({
        simulatedTime: HOUR_NS,
        encounters: 10,
        numberOfPlayers: hrids.length,
        deaths: Object.fromEntries(hrids.map((hrid) => [hrid, 0])),
        totalDamageDealt: Object.fromEntries(hrids.map((hrid) => [hrid, 3600])),
        experienceGained: Object.fromEntries(hrids.map((hrid) => [hrid, { defense: xp }])),
        consumablesUsed: {},
    });
    const roster = (names) => names.map((name, i) => ({ hrid: `player${i + 1}`, name }));
    const entryOf = (label, names, xp) => ({
        label,
        partySize: names.length,
        playerHrid: 'player1',
        playerInfo: roster(names),
        simResult: run(
            names.map((_, i) => `player${i + 1}`),
            xp
        ),
        hours: 1,
        gameData: { itemDetailMap: {} },
        metrics: null,
        timestamp: 1,
    });
    const rows = () =>
        [...ui.panel.querySelectorAll('#mwi-csim-results tr[data-history-idx]')].map((tr) =>
            [...tr.cells].map((td) => td.textContent)
        );

    beforeEach(() => {
        ui.buildPanel();
        // Two runs of the same duo, then one with a third player added; the third's pill is open
        ui._simHistory = [
            entryOf('Duo', ['Ann', 'Bob'], 900),
            entryOf('Duo again', ['Ann', 'Bob'], 1200),
            entryOf('Trio', ['Ann', 'Bob', 'Cid'], 600),
        ];
        ui._comparisonBaseline = 0;
        ui._comparisonSlots = [1, 2];
        ui._activeDetailIndex = 2;
        ui._playerInfo = roster(['Ann', 'Bob', 'Cid']);
    });

    afterEach(() => {
        ui._simHistory = [];
        ui._comparisonSlots = [];
        ui._comparisonBaseline = null;
        ui._activeDetailIndex = null;
        ui.destroy();
    });

    test("the third player's pill: the duo rows read a dash for Profit and XP, never 0, and get no delta", () => {
        ui._activePlayerTab = 'player3';
        const trio = ui._simHistory[2];
        ui._displayResults(trio.simResult, trio.hours, trio.gameData);
        const [base, again, third] = rows();
        // Scenario, EPH, DPS, Profit/hr, XP/hr
        expect(base[3]).toBe('—');
        expect(base[4]).toBe('—');
        expect(again[3]).toBe('—');
        expect(again[4]).toBe('—');
        // The party figures of those runs are still shown
        expect(base[1]).not.toBe('—');
        expect(base[2]).not.toBe('—');
        // The run that had the player shows their figures, with no delta against a baseline that has none
        expect(third[4]).toBe('600');
    });

    test('a player every run had keeps figures and deltas in every row', () => {
        ui._activePlayerTab = 'player2';
        const trio = ui._simHistory[2];
        ui._displayResults(trio.simResult, trio.hours, trio.gameData);
        const [base, again, third] = rows();
        expect(base[4]).toBe('900');
        expect(again[4]).toContain('1.2K');
        expect(again[4]).toMatch(/\+/);
        expect(third[4]).toContain('600');
        expect(third[4]).toMatch(/[-−]/);
    });
});

describe('Solo zones + party dungeons loadout pickers', () => {
    const COMBAT = '/action_types/combat';
    // No server id on the first: its option value is the position and the name, quotes and all
    const options = [
        { name: 'Mage <AoE> & "DPS"', actionTypeHrid: COMBAT },
        { id: 7, name: '<b>Tank</b>', actionTypeHrid: COMBAT },
    ];

    beforeEach(() => {
        ui.buildPanel();
        vi.spyOn(ui, '_soloPartyLoadoutOptions').mockReturnValue(options);
        ui._allZonesMode = 'soloVsParty';
        ui._soloZonesLoadoutName = '';
        ui._dungeonsLoadoutName = '';
    });

    afterEach(() => {
        ui._allZonesMode = null;
        ui._soloZonesLoadoutName = null;
        ui._dungeonsLoadoutName = null;
        vi.restoreAllMocks();
        ui.destroy();
    });

    test('a loadout name with markup or quotes is listed as typed and still resolves to its loadout', () => {
        ui._updateSoloPartyLoadoutPickers();
        for (const id of ['#mwi-csim-soloparty-solo-loadout', '#mwi-csim-soloparty-dungeon-loadout']) {
            const select = ui.panel.querySelector(id);
            expect([...select.options].map((o) => o.textContent)).toEqual([
                '— Current Gear —',
                'Mage <AoE> & "DPS"',
                '<b>Tank</b>',
            ]);
            expect(select.querySelector('b')).toBeNull();
            expect(ui._resolveSoloPartyLoadout(select.options[1].value)).toBe(options[0]);
            expect(ui._resolveSoloPartyLoadout(select.options[2].value)).toBe(options[1]);
        }
    });
});

describe('Results: a running cost nothing prices is marked, never counted as free in silence', () => {
    const HOUR_NS = 3600 * 1e9;
    const entryOf = (label, consumablesUsed) => ({
        label,
        partySize: 1,
        playerHrid: 'player1',
        playerInfo: [{ hrid: 'player1', name: 'Ann' }],
        simResult: {
            simulatedTime: HOUR_NS,
            encounters: 10,
            numberOfPlayers: 1,
            deaths: { player1: 0 },
            totalDamageDealt: { player1: 3600 },
            experienceGained: { player1: { defense: 900 } },
            consumablesUsed: { player1: consumablesUsed },
        },
        hours: 1,
        gameData: { itemDetailMap: {} },
        metrics: null,
        timestamp: 1,
    });
    const profitCells = () =>
        [...ui.panel.querySelectorAll('#mwi-csim-results tr[data-history-idx]')].map((tr) => tr.cells[3]);

    beforeEach(() => {
        ui.buildPanel();
        mocks.prices = { '/items/donut': { bid: 90, ask: 100 } };
        // Donut has a price; Mystery Tea has none; three of each so a stack is not a special case
        ui._simHistory = [
            entryOf('Priced', { '/items/donut': 3 }),
            entryOf('Unpriced', { '/items/donut': 3, '/items/mystery_tea': 3 }),
            entryOf('Unused', { '/items/donut': 3, '/items/mystery_tea': 0 }),
        ];
        ui._comparisonBaseline = 0;
        ui._comparisonSlots = [1, 2];
        ui._activeDetailIndex = 1;
        ui._activePlayerTab = 'player1';
        ui._playerInfo = [{ hrid: 'player1', name: 'Ann' }];
    });

    afterEach(() => {
        mocks.prices = {};
        ui._simHistory = [];
        ui._comparisonSlots = [];
        ui._comparisonBaseline = null;
        ui._activeDetailIndex = null;
        ui.destroy();
    });

    test('metrics name the unpriced cost; a priced one and one never used are not named', () => {
        const metrics = (i) => {
            const entry = ui._simHistory[i];
            return ui._computeMetrics(entry.simResult, entry.hours, entry.gameData, 'player1');
        };
        expect(metrics(0).unpricedCosts).toEqual([]);
        expect(metrics(1).unpricedCosts).toEqual(['/items/mystery_tea']);
        expect(metrics(2).unpricedCosts).toEqual([]);
        // The figure is unchanged: the unpriced item still counts as 0
        expect(metrics(1).expensesPerHr).toBe(metrics(0).expensesPerHr);
    });

    test('the comparison row and the Net Profit and Total Expenses rows carry the mark', () => {
        const shown = ui._simHistory[1];
        ui._displayResults(shown.simResult, shown.hours, shown.gameData);
        const [priced, unpriced, unused] = profitCells();
        expect(priced.querySelector('[data-unpriced-ceiling]')).toBeNull();
        expect(unpriced.querySelector('[data-unpriced-ceiling]')).not.toBeNull();
        expect(unused.querySelector('[data-unpriced-ceiling]')).toBeNull();
        const results = ui.panel.querySelector('#mwi-csim-results');
        // The detail view of the unpriced run: its expenses are a floor, its profit a ceiling
        expect(results.querySelectorAll('[data-unpriced-cost]').length).toBeGreaterThan(0);
        expect(results.querySelectorAll('[data-unpriced-ceiling]').length).toBeGreaterThan(1);
    });

    test('every Total Key Costs figure carries the mark when a key has no price', () => {
        const shown = ui._simHistory[1];
        shown.simResult.isDungeon = true;
        shown.simResult.dungeonsCompleted = 3;
        shown.simResult.dungeonsFailed = 0;
        mocks.dungeonKeys = (getKeyPrice) => {
            const unitCost = getKeyPrice('/items/chimerical_chest_key');
            return [{ itemHrid: '/items/chimerical_chest_key', name: 'Key', count: 3, unitCost, totalCost: 0 }];
        };
        try {
            ui._displayResults(shown.simResult, shown.hours, shown.gameData);
        } finally {
            mocks.dungeonKeys = null;
        }
        const label = [...ui.panel.querySelectorAll('#mwi-csim-results span')].find(
            (el) => el.textContent === 'Total Key Costs'
        );
        const figures = [...label.parentElement.children].filter((el) => /\d/.test(el.textContent));
        expect(figures).toHaveLength(3);
        for (const figure of figures) expect(figure.querySelector('[data-unpriced-cost]')).not.toBeNull();
    });

    test('a fully priced run shows no unpriced mark anywhere in its detail view', () => {
        ui._simHistory = [ui._simHistory[0]];
        ui._comparisonSlots = [];
        ui._activeDetailIndex = 0;
        const shown = ui._simHistory[0];
        ui._displayResults(shown.simResult, shown.hours, shown.gameData);
        const results = ui.panel.querySelector('#mwi-csim-results');
        expect(results.querySelector('[data-unpriced-cost]')).toBeNull();
        expect(results.querySelector('[data-unpriced-ceiling]')).toBeNull();
    });
});

describe('folded header status line', () => {
    const line = () => ui.panel.querySelector('.toolasha-minimize-summary');

    beforeEach(() => {
        ui.buildPanel();
    });

    afterEach(() => {
        ui.destroy();
    });

    test('says No run yet before any run, and nothing while the panel is expanded', () => {
        expect(ui._minimizedSummary()).toBe('No run yet');
        expect(line().style.display).toBe('none');
        ui.minimizeCtl.setCollapsed(true);
        expect(line().textContent).toBe('No run yet');
        expect(line().style.display).not.toBe('none');
        ui.minimizeCtl.setCollapsed(false);
        expect(line().style.display).toBe('none');
        expect(ui.panel.textContent).not.toContain('could not be drawn');
    });

    test('a run in flight reads the visible progress bar and the status line', () => {
        ui.isRunning = true;
        const container = ui.panel.querySelector('#mwi-csim-progress-container');
        container.style.display = 'block';
        ui.panel.querySelector('#mwi-csim-progress-text').textContent = '42% · 3m left';
        ui._setStatus('Simulating Fly');
        expect(ui._minimizedSummary()).toBe('Running 42% · Simulating Fly');
        // An upgrade run reads its own bar
        container.style.display = 'none';
        ui.isRunning = false;
        ui._upgradeRunning = true;
        ui.panel.querySelector('#mwi-csim-upgrade-progress').style.display = 'block';
        ui.panel.querySelector('#mwi-csim-upgrade-progress-text').textContent = '3 / 8';
        ui._setStatus('');
        expect(ui._minimizedSummary()).toBe('Running 3 / 8');
        ui._upgradeRunning = false;
    });

    test('a run folded mid-flight still shows its percentage although folding hides the bar', () => {
        ui.isRunning = true;
        ui.panel.querySelector('#mwi-csim-progress-container').style.display = 'block';
        ui.panel.querySelector('#mwi-csim-progress-text').textContent = '42% · 3m left';
        ui._setStatus('Simulating Fly');
        ui.minimizeCtl.setCollapsed(true);
        expect(ui.panel.querySelector('#mwi-csim-progress-container').style.display).toBe('none');
        expect(line().textContent).toBe('Running 42% · Simulating Fly');
        ui.isRunning = false;
    });

    test('a run that has not written its own status never shows the idle prompt in the folded line', () => {
        ui.isRunning = true;
        ui.panel.querySelector('#mwi-csim-progress-container').style.display = 'block';
        ui.panel.querySelector('#mwi-csim-progress-text').textContent = '0%';
        ui._setStatus('Select a zone and click Simulate.');
        expect(ui._minimizedSummary()).toBe('Running 0%');
        ui._setStatus('Select a player and click Analyze.');
        expect(ui._minimizedSummary()).toBe('Running 0%');
        ui.isRunning = false;
    });

    test('a run finishing on its own leaves a folded panel folded, a switch for the player unfolds it', () => {
        ui.minimizeCtl.setCollapsed(true);
        ui._switchTab('results', { keepFolded: true });
        expect(ui.panel.dataset.minimized).toBe('true');
        expect(ui.panel.querySelector('#mwi-csim-results-content').style.display).toBe('none');
        // Unfolding shows the tab the finished run moved to
        ui.minimizeCtl.setCollapsed(false);
        expect(ui._activeMainTab).toBe('results');
        expect(ui.panel.querySelector('#mwi-csim-results-content').style.display).not.toBe('none');
        ui.minimizeCtl.setCollapsed(true);
        ui._switchTab('configure');
        expect(ui.panel.dataset.minimized).toBe('false');
    });

    test('the last result reads the newest history entry: DPS, profit a day, deaths an hour', () => {
        ui._simHistory = [
            {
                hours: 10,
                metricsTab: 'player1',
                metrics: { dps: 1600, profitPerHr: 2_000_000 },
                simResult: { deaths: { player1: 4 } },
            },
        ];
        expect(ui._minimizedSummary()).toBe('Last: 1.6K DPS · 48.0M/day · 0.4 deaths/h');
        ui._simHistory = [];
    });

    test('a profit figure the results mark as a floor carries the same mark when folded', () => {
        ui._simHistory = [
            {
                hours: 10,
                metricsTab: 'player1',
                metrics: { dps: 1600, profitPerHr: 2_000_000, unpricedDrops: ['/items/blueberry'] },
                simResult: { deaths: { player1: 4 } },
            },
        ];
        expect(ui._minimizedSummary()).toBe('Last: 1.6K DPS · \u226548.0M/day · 0.4 deaths/h');
        ui._simHistory[0].metrics = {
            ...ui._simHistory[0].metrics,
            unpricedDrops: [],
            unpricedCosts: ['/items/donut'],
        };
        expect(ui._minimizedSummary()).toContain('\u226448.0M/day');
        ui._simHistory = [];
    });

    test('a sweep run after a single fight is what the line names, not the older fight', () => {
        ui._simHistory = [{ hours: 10, metricsTab: 'player1', metrics: { dps: 1600 }, simResult: { deaths: {} } }];
        ui._allZonesResults = [{}, {}];
        ui._activeResultKind = 'allZones';
        expect(ui._minimizedSummary()).toBe('Last: all zones, 2 results');
        ui._activeResultKind = 'single';
        expect(ui._minimizedSummary()).toContain('1.6K DPS');
        ui._simHistory = [];
        ui._allZonesResults = null;
        ui._activeResultKind = null;
    });

    test('an All Zones sweep is named, and a throwing read shows nothing', () => {
        ui._allZonesResults = [{}, {}];
        expect(ui._minimizedSummary()).toBe('Last: all zones, 2 results');
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        ui._simHistory = null;
        ui.minimizeCtl.setCollapsed(true);
        expect(line().style.display).toBe('none');
        ui._simHistory = [];
        errors.mockRestore();
    });
});

describe('Ability order: the best of many orders is held to the bar for that many', () => {
    const BASE = { dps: 1000, xpPerHour: 1e6, profitPerHour: 1e6, encountersPerHour: 100, deathsPerHour: 0 };
    // One standard error is 1% on every metric; the row's own verdict was judged as a single comparison
    const orderRow = (name, dps) => ({
        candidate: { type: 'ability_order', abilityOrder: true, order: [name], description: `Order: ${name}` },
        cost: 0,
        deltas: { dps, xp: 0, profit: 0, encounters: 0, deaths: 0 },
        noise: { dps: 1, xp: 1, profit: 1, encounters: 1, deaths: 1 },
        significantBy: { dps: Math.abs(dps) > 1.96, xp: false, profit: false, encounters: false, deaths: false },
        metrics: { ...BASE, dps: 1000 * (1 + dps / 100) },
    });
    const table = (best) => [orderRow('best', best), ...Array.from({ length: 22 }, (_, i) => orderRow(`o${i}`, 0.1))];
    const render = (rows) => {
        ui._abilityOrderRank = 'dps';
        const holder = document.createElement('div');
        holder.innerHTML = ui._renderAbilityOrderSection(rows, {
            baseline: BASE,
            results: rows,
            abilityOrder: { ran: true, expected: rows.length, stopped: false },
        });
        return holder;
    };
    const plan = () => ({ metric: UPGRADE_PLAN_METRICS.find((metric) => metric.key === 'dps'), picks: [] });
    afterEach(() => {
        ui._abilityOrderRank = null;
    });

    test('2.5 errors out: a gain for one order tried, luck for the best of 23', () => {
        const alone = render(table(2.5).slice(0, 1));
        expect(alone.textContent).toContain('best +2.50% ');
        expect(alone.textContent).toContain('±1.96%');

        const many = render(table(2.5));
        expect(many.textContent).toContain('Every order is within noise of your current one');
        const row = [...many.querySelectorAll('[data-order-row]')].find((tr) => tr.textContent.includes('best'));
        expect(row.textContent).toContain('within noise');
        expect(row.textContent).toContain('±2.85%');
        // The DPS cell is grey with it
        expect(row.querySelectorAll('td')[3].getAttribute('style')).toContain('color:#888');
        expect(ui._planAbilityOrder(plan(), table(2.5), BASE).appended).toBe(false);
    });

    test('4 errors out is still named, in the section and in the budget plan', () => {
        const holder = render(table(4));
        expect(holder.textContent).toContain('best +4.00% ');
        expect(ui._planAbilityOrder(plan(), table(4), BASE).appended).toBe(true);
    });

    test('a gold row judged by the same ranking keeps the single-comparison bar', () => {
        const gold = table(2.5).map((row) => ({ ...row, candidate: { type: 'equipment', slot: 'head' } }));
        expect(ui._abilityOrderRanking(gold, BASE, 'dps')[0].within).toBe(false);
    });
});

describe('abilities left out because their book cannot be learned yet', () => {
    const NOTE = 'Not offered, the book needs a higher level to learn: Frenzy (Intelligence 60).';
    const draw = (over) => {
        const container = document.createElement('div');
        container.id = 'mwi-csim-upgrade-results';
        ui.panel = document.createElement('div');
        ui.panel.append(container);
        ui._renderUpgradeResults({ baseline: {}, results: [], unlearnableNote: NOTE, ...over });
        return container.textContent;
    };
    afterEach(() => {
        ui.panel = null;
        ui._upgradeResultsData = null;
    });

    test('an empty table gives them as the reason, not the equipment', () => {
        expect(draw()).toContain(`No upgrade candidates found. ${NOTE}`);
        expect(draw()).not.toContain('Ensure equipment');
        expect(draw({ unlearnableNote: null })).toContain('Ensure equipment is configured');
    });
});
