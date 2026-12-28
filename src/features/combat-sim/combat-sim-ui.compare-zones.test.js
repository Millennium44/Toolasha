/** @vitest-environment happy-dom */

/**
 * Combat Sim panel: the Upgrade tab's Compare zones run (#547). The mocks are the ones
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
            if (key === 'combatSim_openWithSelf') return mocks.openWithSelf ?? fallback;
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
        getCurrentActions: () => mocks.actions ?? [],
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
        getCurrentCombatZone: () => mocks.loginZone ?? null,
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

const { default: ui, DEFAULT_SCORE_DEPTH } = await import('./combat-sim-ui.js');

/** A result row shaped like the upgrade advisor's output. */
function row(description, { slot = '/equipment_types/body', cost = 100, profitGain = 0, dps = 100, type } = {}) {
    return {
        candidate: { description, slot, type, upgradeHrid: `/items/${description}`, cost },
        cost,
        metrics: { dps, xpPerHour: 1000, profitPerHour: 1000 + profitGain, deathsPerHour: 0, encountersPerHour: 10 },
        deltas: { dps: 1, xp: 0, profit: 1, deaths: 0, encounters: 0 },
        goldPer: { dps: cost, xp: Infinity, profit: cost, deaths: Infinity, encounters: Infinity },
        economics: { profitGainPerHour: profitGain, paybackHours: 1, repayHours: 1, roiAnnualPct: 1 },
    };
}

const BASELINE = { dps: 100, xpPerHour: 1000, profitPerHour: 1000, deathsPerHour: 0, encountersPerHour: 10 };

// The panel is a singleton and its table preferences — which columns are
// hidden, what the Score is scored on, how each table is sorted — are
// deliberately remembered across a destroy and persisted to storage, which the
// in-memory storage mock keeps for the rest of the file. So a test that sorts a
// column or turns the Score gradient on hands the next one a panel that has
// been used, and tests written against a fresh panel read a table sorted and
// colored by something they never asked for. Every test starts from a panel
// nobody has opened before.
beforeEach(() => {
    mocks.store.clear();
    // Held background jobs are closures over the panel and its results; left queued they pile up for the whole file
    mocks.bgJobs.length = 0;
    ui._upgradeSort = null;
    ui._upgradeLevelSort = null;
    ui._unpricedSort = null;
    ui._upgradeHiddenColumns = null;
    ui._upgradeScoreKeys = null;
    ui._upgradeScoreDepth = DEFAULT_SCORE_DEPTH;
    ui._upgradeLevelScoreScale = undefined;
    ui._upgradeScoreGradient = false;
});

/**
 * Compare zones (#547): the same player's upgrade analysis in two or three zones, combined by share of play time.
 * Each zone is one `runUpgradeAnalysis` call; the weighted table is recomputed from those, never re-simulated, when
 * a weight or the objective changes. The worst failure is a weighted figure that counts an unfinished zone as no
 * gain, or rows measured for another roster; a zone simulated again when it could have been reused is the mild one.
 */
describe('Compare zones (#547)', () => {
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const results = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const combined = () => results().querySelector('[data-zones-combined]');
    const status = () => ui.panel.querySelector('#mwi-csim-status').textContent;
    const zonesOn = () => {
        const box = ui.panel.querySelector('#mwi-csim-upgrade-zones-on');
        box.checked = true;
        box.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const weight = (index, value) => {
        const input = ui.panel.querySelector(`[data-zone-weight="${index}"]`);
        input.value = String(value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const pickZone = (index, hrid) => {
        const select = ui.panel.querySelector(`[data-zone-hrid="${index}"]`);
        select.value = hrid;
        select.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const press = async () => {
        ui.panel.querySelector('#mwi-csim-upgrade-run').click();
        await settle();
    };
    const weightedOf = (name) =>
        [...combined().querySelectorAll('[data-zones-row]')]
            .find((tr) => tr.textContent.includes(name))
            ?.querySelector('[data-zones-weighted]')?.textContent;
    /** Each zone's own analysis: the sword gains `gains[zone]` gold/hr there */
    const gains = { '/zones/a': 100, '/zones/b': -200, '/zones/c': 40 };
    const perZone = ({ zoneHrid, playerDTOs, playerIndex }) => ({
        baseline: BASELINE,
        results: [row('Sword', { cost: 10_000_000, profitGain: gains[zoneHrid] ?? 0 })],
        candidateCount: 1,
        food: null,
        context: { playerHrid: playerDTOs[playerIndex].hrid, playerIndex, playerDTOs, zoneHrid },
    });
    const zonesRun = [];

    beforeEach(async () => {
        mocks.characterId = 'char1';
        mocks.zones = [
            { hrid: '/zones/a', name: 'Alpha', maxSpawnCount: 3 },
            { hrid: '/zones/b', name: 'Beta', maxSpawnCount: 3 },
            { hrid: '/zones/c', name: 'Gamma', maxSpawnCount: 3 },
        ];
        mocks.editedDTOs = { player1: { hrid: 'player1', equipment: {} } };
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Ann' };
        zonesRun.length = 0;
        mocks.upgradeResultFor = (params) => {
            zonesRun.push(`${params.zoneHrid}|${params.difficultyTier}`);
            return perZone(params);
        };
        ui._zoneExtras = [];
        ui._zoneFirstWeight = 75;
        ui._zoneObjective = null;
        ui.buildPanel();
        await settle();
        const zone = ui.panel.querySelector('#mwi-csim-zone');
        zone.innerHTML = mocks.zones.map((z) => `<option value="${z.hrid}">${z.name}</option>`).join('');
        zone.value = '/zones/a';
        ui.panel.querySelector('[data-upgrade-mode="equipment"]').checked = true;
        zonesOn();
        // The zone the box adds is the first one not listed: Beta
        weight(1, 25);
    });

    afterEach(() => {
        mocks.upgradeResultFor = null;
        mocks.onRun = null;
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.characterId = 'char1';
        ui._zoneRunCache = null;
        vi.restoreAllMocks();
        ui.destroy();
    });

    test('75/25 with +100 and -200 per hour reads +25 per hour, with the loss in Beta still shown', async () => {
        await press();
        expect(zonesRun).toEqual(['/zones/a|0', '/zones/b|0']);
        expect(weightedOf('Sword')).toBe('+25/h');
        expect(combined().textContent).toContain('loses in Beta T0');
        expect(combined().textContent).toContain('Alpha T0 75%');
        // The purchase is bought once: one cost, not one per zone
        expect(combined().textContent).toContain('10.0M');
        expect(combined().textContent).not.toContain('20.0M');
        // One section per zone below, each the ordinary analysis of that zone
        expect(results().querySelectorAll('[data-allp-head]').length).toBe(2);
        expect(status()).toContain('Analysis complete for 2 zones');
    });

    test('never stops an option early, whatever Stop clear losers says: the zones are ranked as one', async () => {
        const { default: config } = await import('../../core/config.js');
        const real = config.getSettingValue;
        let stop = true;
        vi.spyOn(config, 'getSettingValue').mockImplementation((key, fallback) =>
            key === 'combatSim_stopClearLosers' ? stop : real.call(config, key, fallback)
        );
        ui.panel.querySelector('#mwi-csim-upgrade-hours').value = '96';
        const passed = [];
        mocks.onRun = (_params, _progress, options) => passed.push(options.stopClearLosers);
        await press();
        expect(passed).toEqual([false, false]);

        // The note promises no quick runs, and the setting is no part of what a kept zone is kept under
        ui._refreshZonesNote();
        const note = ui.panel.querySelector('#mwi-csim-upgrade-zones-note').textContent;
        expect(note).toContain('Alpha T0 measured already');
        expect(note).not.toContain('quick first runs');
        stop = false;
        await press();
        expect(zonesRun).toHaveLength(2);
    });

    test('the # cell numbers a ranked row and says why a scroll is not ranked (#547 live)', async () => {
        mocks.upgradeResultFor = (params) => {
            zonesRun.push(`${params.zoneHrid}|${params.difficultyTier}`);
            const out = perZone(params);
            out.results = [
                row('Sword', { cost: 10_000_000, profitGain: 300 }),
                row('Scroll of Drop', { cost: null, profitGain: 5000, type: 'scroll' }),
            ];
            return out;
        };
        await press();
        const rankOf = (name) =>
            [...combined().querySelectorAll('[data-zones-row]')]
                .find((tr) => tr.textContent.includes(name))
                .querySelector('[data-zones-rank]');
        expect(rankOf('Sword').textContent).toBe('1');
        expect(rankOf('Scroll of Drop').textContent).toBe('–');
        expect(rankOf('Scroll of Drop').getAttribute('title')).toBe('Not ranked: no purchase price to rank on');
    });

    test('a Compare zones run is never checkpointed, Resume is refused, and a single-zone run still is (#548)', async () => {
        const hooks = [];
        mocks.onRun = (params, _progress, options) => hooks.push(options?.checkpoint ?? null);
        await press();
        expect(hooks).toEqual([null, null]);
        expect([...mocks.store.keys()].some((k) => /UpgradeCheckpoint/i.test(k))).toBe(false);
        const runs = mocks.upgradeRuns;
        await ui._onUpgradeAnalyze({ resume: true });
        await settle();
        expect(status()).toContain('The interrupted analysis was of one zone. Untick Compare zones, then Resume.');
        expect(mocks.upgradeRuns).toBe(runs);
        // Unticked, the same panel's single-zone Analyze gets the save-and-resume hooks again
        const box = ui.panel.querySelector('#mwi-csim-upgrade-zones-on');
        box.checked = false;
        box.dispatchEvent(new Event('change', { bubbles: true }));
        await press();
        expect(hooks).toHaveLength(3);
        expect(hooks[2]).toMatchObject({ onStart: expect.any(Function), onRow: expect.any(Function) });
    });

    test('a weight edit recomputes the weighted table without simulating again', async () => {
        await press();
        const runs = mocks.upgradeRuns;
        weight(0, 50);
        weight(1, 50);
        expect(weightedOf('Sword')).toBe('−50/h');
        expect(mocks.upgradeRuns).toBe(runs);
    });

    test('the EXP objective ranks on the xp/hr difference, from the same runs', async () => {
        await press();
        const runs = mocks.upgradeRuns;
        const select = combined().querySelector('[data-zones-objective]');
        select.value = 'xp';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        expect(weightedOf('Sword')).toBe('0/h');
        expect(mocks.upgradeRuns).toBe(runs);
    });

    test('Analyze again reuses each zone whose inputs match, and runs only the zone that changed', async () => {
        await press();
        await press();
        expect(zonesRun).toEqual(['/zones/a|0', '/zones/b|0']);
        expect(status()).toContain('Reused from an earlier run: Alpha T0, Beta T0');
        pickZone(0, '/zones/c');
        await press();
        expect(zonesRun).toEqual(['/zones/a|0', '/zones/b|0', '/zones/c|0']);
        // 75% of +100 and 25% of +40
        expect(weightedOf('Sword')).toBe('+85/h');
    });

    describe('the time left', () => {
        const left = () => ui.panel.querySelector('#mwi-csim-upgrade-progress-text').textContent;
        /** Runs the zones on a clock this test moves; `during` gets each zone's own progress callback */
        const timed = async (during) => {
            let ahead = 0;
            const real = Date.now;
            vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
            mocks.onRun = ({ zoneHrid }, progress) =>
                during(zoneHrid, (minutes, done, minutesLeft) => {
                    ahead += minutes * 60_000;
                    const payload = { current: done, total: 20, description: 'x', round: null };
                    progress({ ...payload, remainingMs: minutesLeft === null ? null : minutesLeft * 60_000 });
                });
            await press();
        };

        test('a reused zone takes no time, so it does not shorten what is left of the one running', async () => {
            await press();
            pickZone(0, '/zones/c');
            let shown = null;
            await timed((zone, step) => {
                // Half of the only zone run took ten minutes, so ten are left. Counted as the second of two it read 3m
                step(10, 10, 10);
                shown = left();
            });
            expect(zonesRun.slice(2)).toEqual(['/zones/c|0']);
            expect(shown).toContain('~10m left');
        });

        test('the zones still to come are counted at what a zone has taken, not at the first pass alone', async () => {
            const shown = [];
            await timed((zone, step) => {
                if (zone === '/zones/a') {
                    // The first pass is nearly done, and the close calls after it are not in done / total
                    step(10, 19, 20);
                    shown.push(left());
                    step(20, 20, 0);
                } else {
                    // Nothing measured in this zone yet: it is taken to last as long as the first did
                    step(0, 0, null);
                    shown.push(left());
                }
            });
            // 20 of Alpha's 30 minutes, then 30 for Beta
            expect(shown[0]).toContain('~50m left');
            expect(shown[1]).toMatch(/~(29|30)m left/);
        });
    });

    test('a changed build is measured again rather than reused', async () => {
        await press();
        mocks.editedDTOs = {
            player1: { hrid: 'player1', equipment: { '/item_locations/body': { itemHrid: '/items/x' } } },
        };
        await press();
        expect(zonesRun).toEqual(['/zones/a|0', '/zones/b|0', '/zones/a|0', '/zones/b|0']);
    });

    test('Stop during the second zone: no weighted figure, the finished zone kept', async () => {
        mocks.onRun = (params) => {
            if (params.zoneHrid === '/zones/b') ui.panel.querySelector('#mwi-csim-upgrade-stop').click();
        };
        await press();
        expect(weightedOf('Sword')).toBe('—');
        expect(combined().textContent).toContain('Beta T0 did not finish');
        // Every row says on screen why it has no rank, not only on hover
        const sword = [...combined().querySelectorAll('[data-zones-row]')].find((tr) =>
            tr.textContent.includes('Sword')
        );
        expect(sword.querySelector('[data-zones-rank]').textContent).toBe('–');
        expect(sword.textContent).toContain('not ranked: a zone with a share did not finish');
        expect(results().querySelectorAll('[data-allp-head]').length).toBe(2);
        // A stopped zone is never reused
        mocks.onRun = null;
        await press();
        expect(zonesRun.filter((z) => z === '/zones/b|0')).toHaveLength(2);
        expect(weightedOf('Sword')).toBe('+25/h');
    });

    test('a zone with share 0 that did not finish does not block the others', async () => {
        weight(1, 0);
        mocks.upgradeResultFor = (params) => {
            if (params.zoneHrid === '/zones/b') throw new Error('boom');
            return perZone(params);
        };
        await press();
        expect(weightedOf('Sword')).toBe('+100/h');
        expect(status()).toContain('Failed: Beta T0 (boom)');
    });

    test('refuses a zone listed twice, all-zero shares and fewer than two zones', async () => {
        const runs = mocks.upgradeRuns;
        pickZone(0, '/zones/a');
        await press();
        expect(status()).toContain('Alpha T0 is listed twice');
        pickZone(0, '/zones/b');
        weight(0, 0);
        weight(1, 0);
        await press();
        expect(status()).toContain('give at least one zone a share');
        ui.panel.querySelector('[data-zone-remove="0"]').click();
        await press();
        expect(status()).toContain('add a second zone');
        expect(mocks.upgradeRuns).toBe(runs);
    });

    test('a character switch during the run draws nothing', async () => {
        mocks.onRun = () => {
            mocks.characterId = 'char2';
        };
        await press();
        expect(combined()).toBeNull();
        expect(ui._allPlayersRun).toBeNull();
    });

    test('a roster swap during the run draws nothing and keeps nothing for reuse', async () => {
        mocks.onRun = () => {
            ui._rosterSwapGen = (ui._rosterSwapGen || 0) + 1;
        };
        await press();
        expect(combined()).toBeNull();
        expect(ui._zoneRunCache?.size || 0).toBe(0);
    });

    test('a price refresh, a changed inventory or Measure all again measures every zone again', async () => {
        const { default: marketAPI } = await import('../../api/marketplace.js');
        await press();
        expect(ui.panel.querySelector('#mwi-csim-upgrade-zones-note').textContent).toContain(
            'Alpha T0 measured already'
        );
        marketAPI.lastFetchTimestamp = 12345;
        await press();
        expect(zonesRun).toHaveLength(4);
        expect(status()).toContain('Measured again: Alpha T0 (prices changed); Beta T0 (prices changed).');
        mocks.itemDetailsByHrid = { '/items/sword': { equipmentDetail: { type: '/equipment_types/main_hand' } } };
        mocks.inventory = [{ itemHrid: '/items/sword', enhancementLevel: 12, count: 1 }];
        await press();
        expect(zonesRun).toHaveLength(6);
        expect(status()).toContain('Alpha T0 (held equipment changed)');
        const fresh = ui.panel.querySelector('#mwi-csim-upgrade-zones-fresh');
        fresh.checked = true;
        await press();
        expect(zonesRun).toHaveLength(8);
        fresh.checked = false;
        delete marketAPI.lastFetchTimestamp;
        mocks.inventory = null;
        mocks.itemDetailsByHrid = null;
    });

    test('drops and consumables used while fighting do not stop a zone being reused (#547 live)', async () => {
        mocks.itemDetailsByHrid = {
            '/items/sword': { equipmentDetail: { type: '/equipment_types/main_hand' } },
            '/items/apple': { consumableDetail: {} },
        };
        mocks.inventory = [
            { itemHrid: '/items/sword', enhancementLevel: 5, count: 1 },
            { itemHrid: '/items/apple', count: 900 },
            { itemHrid: '/items/fly_wing', count: 12 },
        ];
        await press();
        // A fight eats food and picks up drops between the two presses
        mocks.inventory = [
            { itemHrid: '/items/sword', enhancementLevel: 5, count: 1 },
            { itemHrid: '/items/apple', count: 871 },
            { itemHrid: '/items/fly_wing', count: 19 },
            { itemHrid: '/items/new_drop', count: 1 },
        ];
        await press();
        expect(zonesRun).toEqual(['/zones/a|0', '/zones/b|0']);
        expect(status()).toContain('Reused from an earlier run: Alpha T0, Beta T0');
        expect(status()).not.toContain('Measured again');
        mocks.inventory = null;
        mocks.itemDetailsByHrid = null;
    });

    test('a zone not kept because its prices moved says so when it is measured again', async () => {
        const { default: marketAPI } = await import('../../api/marketplace.js');
        mocks.onRun = (params) => {
            if (params.zoneHrid === '/zones/a') marketAPI.lastFetchTimestamp = 4242;
        };
        await press();
        mocks.onRun = null;
        await press();
        expect(status()).toContain('Measured again: Alpha T0 (its prices moved while it ran).');
        delete marketAPI.lastFetchTimestamp;
    });

    describe('inputs the advisor reads outside the build (#1305)', () => {
        const owned = (level, experience, hrid = '/abilities/fierce_aura') => [
            { abilityHrid: hrid, level, experience },
        ];
        const reusedBoth = () => status().includes('Reused from an earlier run: Alpha T0, Beta T0');
        afterEach(() => {
            mocks.characterData = null;
            mocks.guildBuildingLevels = null;
            mocks.tokenExchanges = null;
        });

        test('experience gained inside one book still reuses the zone, a whole book measures it again', async () => {
            mocks.characterData = { characterAbilities: owned(3, 3010) };
            await press();
            // Equipped abilities gain a fraction of a book on every fight: 3,010 to 3,240 is inside one 500 XP book
            mocks.characterData = { characterAbilities: owned(3, 3240) };
            await press();
            expect(zonesRun).toEqual(['/zones/a|0', '/zones/b|0']);
            expect(reusedBoth()).toBe(true);
            // 3,240 to 3,510 crosses a book boundary: fewer books are needed
            mocks.characterData = { characterAbilities: owned(3, 3510) };
            await press();
            expect(zonesRun).toHaveLength(4);
            expect(status()).toContain('Alpha T0 (ability books changed)');
        });

        test('a starter ability counts in 50 XP books, a level-up measures again', async () => {
            mocks.characterData = { characterAbilities: [...owned(3, 3010), ...owned(2, 2060, '/abilities/fireball')] };
            await press();
            mocks.characterData = { characterAbilities: [...owned(3, 3010), ...owned(2, 2090, '/abilities/fireball')] };
            await press();
            expect(zonesRun).toHaveLength(2);
            mocks.characterData = { characterAbilities: [...owned(3, 3010), ...owned(2, 2110, '/abilities/fireball')] };
            await press();
            expect(zonesRun).toHaveLength(4);
            // A level-up with the same book count of experience is still a different ability level
            mocks.characterData = { characterAbilities: [...owned(3, 3010), ...owned(3, 3110, '/abilities/fireball')] };
            await press();
            expect(zonesRun).toHaveLength(6);
        });

        test('at a high level a book of experience still reuses, a hundredth of the level measures again', async () => {
            // Level 100 to 101 takes about 1.4M XP in the game, so a starter's 50 XP book is nothing there
            mocks.levelExperienceTable = Array.from({ length: 201 }, (_, level) => 1_400_000 * level);
            const at = (gained) => ({ characterAbilities: owned(100, 140_000_000 + gained, '/abilities/entangle') });
            try {
                mocks.characterData = at(10);
                await press();
                mocks.characterData = at(13_900);
                await press();
                expect(zonesRun).toHaveLength(2);
                mocks.characterData = at(14_100);
                await press();
                expect(zonesRun).toHaveLength(4);
            } finally {
                mocks.levelExperienceTable = null;
            }
        });

        test('a guild shrine building level or a captured token rate measures every zone again', async () => {
            await press();
            mocks.guildBuildingLevels = { '/guild_buildings/combat_shrine': 4 };
            await press();
            expect(zonesRun).toHaveLength(4);
            expect(status()).toContain('guild shrine levels changed');
            mocks.tokenExchanges = [
                { creditItemHrid: '/items/green_guild_credit', creditsPerToken: 10, via: 'captured' },
            ];
            await press();
            expect(zonesRun).toHaveLength(6);
            expect(status()).toContain('guild shop token rates changed');
            // Unchanged readings reuse
            await press();
            expect(zonesRun).toHaveLength(6);
            expect(reusedBoth()).toBe(true);
        });
    });

    test('a changed enhancing bench measures every zone again (#1299 review)', async () => {
        await press();
        mocks.enhancingBench = { enhancingLevel: 120, toolBonus: 5 };
        await press();
        expect(zonesRun).toHaveLength(4);
        expect(status()).toContain('Alpha T0 (enhancing bench changed)');
        mocks.enhancingBench = null;
    });

    test('a single-zone run keeps the verdicts of a zone Compare zones holds for reuse (#1299 review)', async () => {
        await press();
        const held = ui._upgradeResultsData;
        expect(ui._zoneCacheHolds(held)).toBe(true);
        const verdicts = { profit: { 'Sword|x': { confirmed: false, refuted: true } } };
        held.verifyVerdicts = verdicts;
        // Unticked: an ordinary analysis replaces the table on screen
        const box = ui.panel.querySelector('#mwi-csim-upgrade-zones-on');
        box.checked = false;
        box.dispatchEvent(new Event('change', { bubbles: true }));
        await press();
        expect(held.verifyVerdicts).toBe(verdicts);
        // Ticked again: the zone comes back from the cache with its evidence
        box.checked = true;
        box.dispatchEvent(new Event('change', { bubbles: true }));
        await press();
        expect(status()).toContain('Reused from an earlier run: Alpha T0, Beta T0');
        expect(held.verifyVerdicts).toBe(verdicts);
    });

    test('an option change names the option that moved', async () => {
        await press();
        ui.panel.querySelector('[data-upgrade-mode="food"]').checked = true;
        await press();
        expect(status()).toMatch(/Measured again: Alpha T0 \(options \([^)]*upgradeModes/);
    });

    test('a pricing mode change measures every zone again', async () => {
        await press();
        const before = mocks.pricingMode;
        mocks.pricingMode = before === 'conservative' ? 'hybrid' : 'conservative';
        await press();
        mocks.pricingMode = before;
        expect(zonesRun).toHaveLength(4);
    });

    test('turning patient-tick buying on measures every zone again', async () => {
        const { default: config } = await import('../../core/config.js');
        const real = config.getSetting.bind(config);
        let tick = false;
        vi.spyOn(config, 'getSetting').mockImplementation((key, fallback) =>
            key === 'profitCalc_patientTickBuy' ? tick : real(key, fallback)
        );
        await press();
        tick = true;
        await press();
        expect(zonesRun).toHaveLength(4);
    });

    test('prices that move while a zone runs are flagged, and that zone is not kept', async () => {
        const { default: marketAPI } = await import('../../api/marketplace.js');
        mocks.onRun = (params) => {
            if (params.zoneHrid === '/zones/a') marketAPI.lastFetchTimestamp = 999;
        };
        await press();
        expect(combined().querySelector('[data-zones-prices-mixed]')).not.toBeNull();
        mocks.onRun = null;
        await press();
        // Beta ran after the move and is kept; Alpha ran across it and is measured again
        expect(zonesRun).toEqual(['/zones/a|0', '/zones/b|0', '/zones/a|0']);
        expect(combined().querySelector('[data-zones-prices-mixed]')).toBeNull();
        delete marketAPI.lastFetchTimestamp;
    });

    test('a share edited while the run is out is the one the table uses', async () => {
        mocks.onRun = (params) => {
            if (params.zoneHrid === '/zones/b') weight(0, 25);
        };
        await press();
        // 25/25 of +100 and -200
        expect(weightedOf('Sword')).toBe('−50/h');
    });

    test('a kept zone older than half an hour is measured again', async () => {
        await press();
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + 31 * 60 * 1000);
        // A control edit redraws the note, which asks the cache too: the age must survive that ask
        ui._refreshZonesNote();
        await press();
        expect(zonesRun).toHaveLength(4);
        // The reason is said, not lost with the expired entry (audit 2026-12-10)
        expect(status()).toContain('Alpha T0 (measured over 30 minutes ago)');
        expect(status()).toContain('Beta T0 (measured over 30 minutes ago)');
    });

    test('three zones combine with their shares', async () => {
        ui.panel.querySelector('[data-zone-add]').click();
        // Alpha 75, Beta 25, Gamma (added at 50): 50% / 17% / 33% of +100, -200, +40
        await press();
        expect(zonesRun).toEqual(['/zones/a|0', '/zones/b|0', '/zones/c|0']);
        expect(ui.panel.querySelector('[data-zone-add]')).toBeNull();
        const expected = (75 * 100 + 25 * -200 + 50 * 40) / 150;
        expect(weightedOf('Sword')).toBe(`+${Math.round(expected)}/h`);
        expect(results().querySelectorAll('[data-allp-head]').length).toBe(3);
    });

    test('a Verify in a zone section that does not confirm a row takes it out of the weighted ranking', async () => {
        const { candidateAssignmentKey } = await import('./upgrade-advisor.js');
        mocks.upgradeResultFor = (params) => {
            zonesRun.push(`${params.zoneHrid}|${params.difficultyTier}`);
            const r = row('Ring', { slot: '/equipment_types/ring', cost: 100, profitGain: 50 });
            r.deltas = { ...r.deltas, profit: 5 };
            r.noise = { dps: 1, xp: 1, profit: 5, encounters: 1, deaths: 1 };
            r.significantBy = { dps: false, xp: false, profit: false, encounters: false, deaths: false };
            return {
                baseline: BASELINE,
                results: [r],
                food: null,
                context: { gameData: { abilityDetailMap: {} }, playerDTOs: params.playerDTOs, playerIndex: 0 },
            };
        };
        mocks.verifyImpl = (params) => ({
            rows: params.rows.map((r) => ({
                key: candidateAssignmentKey(r.candidate),
                description: r.candidate.description,
                mean: -300,
                se: 120,
                seeds: 8,
                verdict: 'worse',
            })),
            metric: params.metric,
            unit: 'gold/hr',
            seeds: 8,
            hoursPerSeed: 1,
            stopped: false,
        });
        await press();
        const statusOf = () => combined().querySelector('[data-zones-row]').getAttribute('data-zones-status');
        expect(statusOf()).toBe('noise');
        results().querySelector('table [data-verify-row]').click();
        await settle();
        expect(mocks.verifyCalls.length).toBeGreaterThan(0);
        expect(statusOf()).toBe('refuted');
        mocks.verifyImpl = null;
    });

    test('auto-verify checks each zone measured, and a reused zone measured with it off (#1299 review)', async () => {
        const { default: config } = await import('../../core/config.js');
        const real = config.getSettingValue.bind(config);
        let auto = false;
        vi.spyOn(config, 'getSettingValue').mockImplementation((key, fallback) =>
            key === 'combatSim_autoVerifyCloseCalls' ? auto : real(key, fallback)
        );
        mocks.upgradeResultFor = (params) => {
            zonesRun.push(`${params.zoneHrid}|${params.difficultyTier}`);
            const r = row('Ring', { slot: '/equipment_types/ring', cost: 100, profitGain: 50 });
            r.deltas = { ...r.deltas, profit: 5 };
            r.noise = { dps: 1, xp: 1, profit: 5, encounters: 1, deaths: 1 };
            r.significantBy = { dps: false, xp: false, profit: false, encounters: false, deaths: false };
            return {
                baseline: BASELINE,
                results: [r],
                food: null,
                context: { gameData: { abilityDetailMap: {} }, playerDTOs: params.playerDTOs, playerIndex: 0 },
            };
        };
        const before = mocks.verifyCalls.length;
        // Measured with the setting off: no look yet
        await press();
        await settle();
        expect(mocks.verifyCalls.length - before).toBe(0);
        // Turned on and analyzed again: both zones are reused, and both still get their look
        auto = true;
        await press();
        await settle();
        // Both reused (no third run), and the verify status then replaces the reuse line
        expect(zonesRun).toEqual(['/zones/a|0', '/zones/b|0']);
        expect(mocks.verifyCalls.length - before).toBe(2);
    });

    test('a shrine cost with tokens left out is marked as a floor in the weighted table (#1299 review)', async () => {
        mocks.upgradeResultFor = (params) => {
            zonesRun.push(`${params.zoneHrid}|${params.difficultyTier}`);
            const out = perZone(params);
            out.results = [
                {
                    ...row('Shrine', { cost: 10_000_000, profitGain: 300 }),
                    costDetail: { partialCost: 'guild tokens not priced', partialCostKind: 'floor' },
                },
            ];
            return out;
        };
        await press();
        const tr = combined().querySelector('[data-zones-row]');
        const marked = [...tr.querySelectorAll('[data-cost-partial]')].map((el) => el.textContent);
        expect(marked).toContain('≥ 10.0M');
        expect(tr.querySelector('[data-zones-goldper] [data-cost-partial]')).not.toBeNull();
        expect(tr.querySelector('[data-zones-repay] [data-cost-partial]')).not.toBeNull();
    });

    test('Copy for chat names only the open zone’s upgrades, with that zone', async () => {
        await press();
        let owners = ui._chatUpgradeOwners();
        expect(owners).toHaveLength(1);
        expect(owners[0].zoneHrid).toBe('/zones/a');
        results().querySelectorAll('[data-allp-head]')[1].click();
        owners = ui._chatUpgradeOwners();
        expect(owners).toHaveLength(1);
        expect(owners[0].zoneHrid).toBe('/zones/b');
    });

    test('a section click opens that zone’s own table and leaves the weighted table as it was', async () => {
        await press();
        const before = weightedOf('Sword');
        results().querySelectorAll('[data-allp-head]')[1].click();
        expect(ui._allPlayersRun.active).toBe('/zones/b|0');
        expect(weightedOf('Sword')).toBe(before);
        expect(ui._upgradeResultsData.ranFor.zoneHrid).toBe('/zones/b');
    });
});

describe('open with only you, wired into the panel', () => {
    test('the editor is handed the setting, read when it is asked', async () => {
        mocks.openWithSelf = undefined;
        ui.buildPanel();
        try {
            expect(mocks.editorOptions.openWithSelf()).toBe(false);
            mocks.openWithSelf = true;
            expect(mocks.editorOptions.openWithSelf()).toBe(true);
        } finally {
            mocks.openWithSelf = undefined;
            // The panel's startup reads are still out; tearing it down under them is not what is tested here
            await new Promise((resolve) => setTimeout(resolve, 20));
            ui.destroy();
        }
    });
});

describe('the last picked zone and tier', () => {
    const KEY = 'settings:combatSimLastZone_char1';
    const ZONES = [
        { hrid: '/actions/combat/fly', name: 'Smelly Planet', maxSpawnCount: 3 },
        { hrid: '/actions/combat/swamp', name: 'Swamp Planet', maxSpawnCount: 3 },
        { hrid: '/actions/combat/den', name: 'Den', isDungeon: true, maxSpawnCount: 1 },
    ];
    const select = (id) => ui.panel.querySelector(id);
    const shown = () => `${select('#mwi-csim-zone').value}|${select('#mwi-csim-tier').value}`;
    const pick = (id, value) => {
        select(id).value = value;
        select(id).dispatchEvent(new Event('change', { bubbles: true }));
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const open = async () => {
        ui.buildPanel();
        await settle();
        ui.show();
    };

    beforeEach(() => {
        mocks.zones = ZONES;
        mocks.actions = [];
        mocks.loginZone = null;
        mocks.characterId = 'char1';
        mocks.editedDTOs = null;
        mocks.store.clear();
        ui._lastZonePick = null;
    });

    afterEach(async () => {
        await settle();
        vi.restoreAllMocks();
        ui.destroy();
        mocks.zones = [];
        mocks.actions = [];
        mocks.loginZone = null;
        mocks.characterId = 'char1';
    });

    test('a pick is kept for this character, and a new panel opens on it', async () => {
        await open();
        pick('#mwi-csim-zone', '/actions/combat/swamp');
        pick('#mwi-csim-tier', '3');
        expect(mocks.store.get(KEY)).toEqual({ zoneHrid: '/actions/combat/swamp', tier: 3 });

        ui.destroy();
        ui._lastZonePick = null;
        await open();

        expect(shown()).toBe('/actions/combat/swamp|3');
    });

    test('with nothing saved it opens as before, and opening saves nothing', async () => {
        await open();

        expect(shown()).toBe('/actions/combat/fly|0');
        expect(mocks.store.has(KEY)).toBe(false);
    });

    test('a fight running now beats the pick and does not replace it', async () => {
        mocks.store.set(KEY, { zoneHrid: '/actions/combat/swamp', tier: 3 });
        mocks.actions = [{ actionHrid: '/actions/combat/den', difficultyTier: 1, ordinal: 1 }];

        await open();

        expect(shown()).toBe('/actions/combat/den|1');
        expect(mocks.store.get(KEY)).toEqual({ zoneHrid: '/actions/combat/swamp', tier: 3 });
    });

    test('a zone only the login snapshot still names loses to the pick', async () => {
        mocks.store.set(KEY, { zoneHrid: '/actions/combat/swamp', tier: 2 });
        mocks.loginZone = { zoneHrid: '/actions/combat/den', difficultyTier: 1 };
        mocks.actions = [{ actionHrid: '/actions/milking/cow', ordinal: 1 }];

        await open();

        expect(shown()).toBe('/actions/combat/swamp|2');
    });

    test('a saved zone no longer offered is ignored', async () => {
        mocks.store.set(KEY, { zoneHrid: '/actions/combat/gone', tier: 3 });

        await open();

        expect(shown()).toBe('/actions/combat/fly|0');
    });

    test("a saved tier above the zone's top is clamped", async () => {
        mocks.store.set(KEY, { zoneHrid: '/actions/combat/den', tier: 5 });

        await open();

        expect(shown()).toBe('/actions/combat/den|2');
    });

    test('a read that lands after a pick does not overwrite it', async () => {
        mocks.store.set(KEY, { zoneHrid: '/actions/combat/den', tier: 1 });
        ui.buildPanel();
        pick('#mwi-csim-zone', '/actions/combat/swamp');
        await settle();

        expect(shown()).toBe('/actions/combat/swamp|0');
        expect(mocks.store.get(KEY)).toEqual({ zoneHrid: '/actions/combat/swamp', tier: 0 });
    });

    test("a read that lands after a character switch is dropped, and the other character's pick applies", async () => {
        mocks.store.set(KEY, { zoneHrid: '/actions/combat/den', tier: 1 });
        mocks.store.set('settings:combatSimLastZone_char2', { zoneHrid: '/actions/combat/swamp', tier: 4 });
        ui.buildPanel();
        mocks.characterId = 'char2';
        await settle();
        expect(shown()).toBe('/actions/combat/fly|0');

        ui.destroy();
        await open();

        expect(shown()).toBe('/actions/combat/swamp|4');
    });

    test('a pick made as one character is not shown to another', async () => {
        await open();
        pick('#mwi-csim-zone', '/actions/combat/swamp');
        ui.destroy();
        mocks.characterId = 'char2';

        await open();

        expect(shown()).toBe('/actions/combat/fly|0');
    });

    test("Reset to Party's zone and a result row's zone are picks", async () => {
        await open();

        mocks.editorOptions.onResetToParty({ zoneHrid: '/actions/combat/swamp', tier: 2 });
        expect(mocks.store.get(KEY)).toEqual({ zoneHrid: '/actions/combat/swamp', tier: 2 });

        ui._targetZoneFromResults('/actions/combat/den', 1);
        expect(mocks.store.get(KEY)).toEqual({ zoneHrid: '/actions/combat/den', tier: 1 });
    });
});
