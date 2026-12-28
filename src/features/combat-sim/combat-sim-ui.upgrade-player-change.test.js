/** @vitest-environment happy-dom */

/**
 * Combat Sim panel: the parts that are about state rather than arithmetic —
 * what survives a cancelled analysis, what the status line is allowed to say
 * while a run is in flight, and whether the budget planner's combat rows still
 * mean anything to a planner written for the labyrinth.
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
        getItemDetails: () => null,
        getSkills: () => [],
        getCurrentCharacterId: () => mocks.characterId,
        getCurrentCharacterName: () => mocks.characterName ?? 'Me',
        getCurrentCharacterGameMode: () => 'standard',
        getLearnedAbilities: () => mocks.learned || [],
        getInitClientData: () => ({
            levelExperienceTable: Array.from({ length: 201 }, (_, level) => 1000 * level),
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
        resolveContainerValue: (hrid) => mocks.openableValues?.[hrid] ?? null,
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
    getEnhancingParams: () => ({}),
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
vi.mock('../../utils/ability-cost-calculator.js', () => ({
    heldBookCount: () => 0,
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

function text() {
    return ui.panel?.textContent || '';
}

/** Give the Upgrade tab the zone and candidate set it refuses to run without. */
function selectZone() {
    const zone = ui.panel.querySelector('#mwi-csim-zone');
    zone.innerHTML = '<option value="/zones/a">A</option>';
    zone.value = '/zones/a';
    ui.panel.querySelector('[data-upgrade-mode="equipment"]').checked = true;
}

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
 * The Upgrade tab when the sim is handed a different player.
 *
 * The rows belong to the roster they were measured for. A profile, a party or a pasted roster replacing that
 * roster used to leave them on screen under an "analysis is out of date" banner, as if the other character's
 * numbers described the build now loaded. They are dropped; the remembered record stays the owner's.
 */
describe('Upgrade results when another player is loaded into the sim', () => {
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const milk = { hrid: 'player1', name: 'Milkman', equipment: { '/item_locations/body': { itemHrid: '/items/a' } } };
    const bessie = { hrid: 'player1', name: 'Bessie', equipment: { '/item_locations/body': { itemHrid: '/items/b' } } };
    const sameNamed = { ...bessie, name: 'Milkman' };
    const replaced = () => mocks.editorOptions.onScenarioReplaced();
    const rows = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const note = () => ui.panel.querySelector('#mwi-csim-analysis-note');
    const storedKeys = () => [...mocks.store.keys()].filter((k) => k.includes('combatSimUpgradeResults'));

    async function analyzeSelf() {
        ui.buildPanel();
        await settle();
        selectZone();
        mocks.editedDTOs = { player1: structuredClone(milk) };
        mocks.editorSelfHrid = 'player1';
        mocks.upgradeResult = {
            baseline: BASELINE,
            results: [row('Main gear')],
            food: null,
            context: { gameData: {} },
        };
        await ui._onUpgradeAnalyze();
        await settle();
    }

    beforeEach(async () => {
        const { default: config } = await import('../../core/config.js');
        vi.spyOn(config, 'getSetting').mockImplementation((key, fallback = false) =>
            key === 'combatSim_rememberUpgradeResults' ? true : fallback
        );
    });

    afterEach(() => {
        vi.restoreAllMocks();
        ui.destroy();
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        mocks.store.clear();
    });

    test('another character loaded: their rows are gone, no banner over a stranger', async () => {
        await analyzeSelf();
        expect(text()).toContain('Main gear');
        replaced();
        mocks.editedDTOs = { player1: structuredClone(bessie) };
        expect(ui._upgradeResultsData).toBeNull();
        expect(rows().textContent).not.toContain('Main gear');
        expect(note().style.display).toBe('none');
        expect(note().textContent).toBe('');
    });

    test('a same-named stranger is told apart by the load, not the name', async () => {
        await analyzeSelf();
        replaced();
        mocks.editedDTOs = { player1: structuredClone(sameNamed) };
        expect(ui._upgradeResultsData).toBeNull();
        expect(rows().textContent).not.toContain('Main gear');
    });

    test('the owner saved record is neither read nor rewritten by the drop', async () => {
        await analyzeSelf();
        const before = storedKeys().map((k) => [k, JSON.stringify(mocks.store.get(k))]);
        expect(before.length).toBeGreaterThan(0);
        replaced();
        await settle();
        expect(storedKeys().map((k) => [k, JSON.stringify(mocks.store.get(k))])).toEqual(before);
    });

    test('an in-place edit of the same player keeps the rows and shows the banner', async () => {
        await analyzeSelf();
        mocks.editedDTOs = { player1: { ...structuredClone(milk), equipment: {} } };
        ui._refreshAnalysisNote();
        expect(ui._upgradeResultsData).not.toBeNull();
        expect(text()).toContain('Main gear');
        expect(note().style.display).toBe('block');
        expect(note().textContent).toContain('measured before the build changed');
    });

    test('a run in progress is left alone', async () => {
        await analyzeSelf();
        ui._upgradeRunning = true;
        const html = rows().innerHTML;
        replaced();
        expect(rows().innerHTML).toBe(html);
        expect(ui._upgradeResultsData).not.toBeNull();
        ui._upgradeRunning = false;
    });

    test('nothing on screen: nothing to do, nothing thrown', async () => {
        ui.buildPanel();
        await settle();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(() => replaced()).not.toThrow();
        expect(errors).not.toHaveBeenCalled();
        expect(ui._upgradeResultsData).toBeNull();
    });

    test('an All players analysis is dropped whole, including its sections', async () => {
        await analyzeSelf();
        ui._allPlayersRun = { entries: [{ hrid: 'player1', results: ui._upgradeResultsData }], active: 'player1' };
        replaced();
        expect(ui._allPlayersRun).toBeNull();
        expect(ui._upgradeResultsData).toBeNull();
        expect(rows().innerHTML).toBe('');
    });

    test('a remembered table drawn after a restore is dropped too', async () => {
        await analyzeSelf();
        ui.destroy();
        ui.buildPanel();
        await settle();
        for (const job of mocks.bgJobs.splice(0)) await job();
        await settle();
        expect(ui._rememberedResults).not.toBeNull();
        replaced();
        await settle();
        expect(ui._rememberedResults).toBeNull();
        expect(ui._restoredUpgradeAt).toBeNull();
        expect(rows().textContent).not.toContain('Main gear');
    });

    test('a fresh analysis after the load draws again', async () => {
        await analyzeSelf();
        replaced();
        mocks.editedDTOs = { player1: structuredClone(bessie) };
        await ui._onUpgradeAnalyze();
        await settle();
        expect(ui._upgradeResultsData).not.toBeNull();
        expect(text()).toContain('Main gear');
    });
});

/**
 * Whose analysis is remembered, and whose rows are drawn.
 *
 * The remembered record is per logged-in character and has no undo. A run for an imported profile or a pasted
 * party used to replace it (and restored under the owner's name on the next reload), and Reset to Me left that
 * stranger's rows on screen.
 */
describe('Upgrade results and the remembered record across rosters', () => {
    const KEY = 'combatExport:combatSimUpgradeResults_char1';
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const rows = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const note = () => ui.panel.querySelector('#mwi-csim-analysis-note');
    const ownRecord = (extra = {}) => ({
        data: { baseline: BASELINE, results: [row('Owner gear')], ranFor: { hrid: 'player1', name: 'Me' } },
        savedAt: 5,
        characterName: 'Me',
        ...extra,
    });
    const stranger = {
        hrid: 'player1',
        name: 'NikuDango',
        equipment: { '/item_locations/body': { itemHrid: '/items/z' } },
    };
    const me = { hrid: 'player1', name: 'Me', equipment: { '/item_locations/body': { itemHrid: '/items/a' } } };

    /** The seeded owner record is still the owner's: the mock store returns the live object, which a draw annotates */
    const expectOwnerRecord = () => {
        const record = mocks.store.get(KEY);
        expect(record.savedAt).toBe(5);
        expect(record.characterName).toBe('Me');
        expect(record.data.results.map((r) => r.candidate.description)).toEqual(['Owner gear']);
    };

    async function analyze({ dtos = { player1: structuredClone(me) }, names, selfHrid, label = 'Fresh gear' }) {
        mocks.editedDTOs = dtos;
        mocks.playerNames = names || { player1: 'Me' };
        mocks.editorSelfHrid = selfHrid;
        mocks.upgradeResult = { baseline: BASELINE, results: [row(label)], food: null, context: { gameData: {} } };
        await ui._onUpgradeAnalyze();
        await settle();
    }
    async function openPanel() {
        ui.buildPanel();
        await settle();
        for (const job of mocks.bgJobs.splice(0)) await job();
        await settle();
        selectZone();
    }

    beforeEach(async () => {
        mocks.store.clear();
        mocks.characterId = 'char1';
        mocks.characterName = 'Me';
        const { default: config } = await import('../../core/config.js');
        vi.spyOn(config, 'getSetting').mockImplementation((key, fallback = false) =>
            key === 'combatSim_rememberUpgradeResults' ? true : fallback
        );
    });
    afterEach(() => {
        vi.restoreAllMocks();
        ui.destroy();
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.playerNames = null;
        mocks.characterName = undefined;
        mocks.onRun = null;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        mocks.store.clear();
    });

    test('own analysis: drawn, saved for the owner with their id', async () => {
        await openPanel();
        await analyze({ selfHrid: 'player1' });
        expect(rows().textContent).toContain('Fresh gear');
        const saved = mocks.store.get(KEY);
        expect(saved.data.results[0].candidate.description).toBe('Fresh gear');
        expect(saved.ownerId).toBe('char1');
    });

    test('party with the live character as player 1: a partner run is saved too', async () => {
        await openPanel();
        await analyze({
            dtos: { player1: structuredClone(me), player2: { ...structuredClone(stranger), hrid: 'player2' } },
            names: { player1: 'Me', player2: 'Partner' },
            selfHrid: 'player1',
        });
        expect(mocks.store.get(KEY).ownerId).toBe('char1');
    });

    test('external analysis: drawn, never saved, the owner record is byte-identical', async () => {
        mocks.store.set(KEY, ownRecord());
        await openPanel();
        await analyze({
            dtos: { player1: structuredClone(stranger) },
            names: { player1: 'NikuDango' },
            selfHrid: null,
        });
        expect(rows().textContent).toContain('Fresh gear');
        expectOwnerRecord();
    });

    test('pasted party (nobody is the live character): drawn, never saved', async () => {
        await openPanel();
        await analyze({
            dtos: { player1: structuredClone(stranger), player2: { ...structuredClone(me), hrid: 'player2' } },
            names: { player1: 'NikuDango', player2: 'Me' },
            selfHrid: null,
        });
        expect(mocks.store.has(KEY)).toBe(false);
    });

    test('external then Reset to Me: the stranger rows go and the owner record is drawn', async () => {
        mocks.store.set(KEY, ownRecord());
        await openPanel();
        await analyze({
            dtos: { player1: structuredClone(stranger) },
            names: { player1: 'NikuDango' },
            selfHrid: null,
        });
        expect(rows().textContent).toContain('Fresh gear');
        // The editor holds the live character again by the time it says so
        mocks.editedDTOs = { player1: structuredClone(me) };
        mocks.editorSelfHrid = 'player1';
        mocks.editorOptions.onRosterReloaded();
        await settle();
        expect(rows().textContent).not.toContain('Fresh gear');
        expect(rows().textContent).toContain('Owner gear');
        expect(note().style.display).toBe('none');
    });

    test('external then Reset to Me with nothing saved: an empty tab', async () => {
        await openPanel();
        await analyze({
            dtos: { player1: structuredClone(stranger) },
            names: { player1: 'NikuDango' },
            selfHrid: null,
        });
        mocks.editorOptions.onRosterReloaded();
        await settle();
        expect(ui._upgradeResultsData).toBeNull();
        expect(rows().textContent).toBe('');
    });

    test('own rows on screen: Fetch or Reset keeps rows and banner', async () => {
        await openPanel();
        await analyze({ selfHrid: 'player1' });
        mocks.editedDTOs = { player1: { ...structuredClone(me), equipment: {} } };
        mocks.editorOptions.onRosterReloaded();
        await settle();
        expect(rows().textContent).toContain('Fresh gear');
        ui._refreshAnalysisNote();
        expect(note().style.display).toBe('block');
    });

    test('external then reload: the owner record is what comes back', async () => {
        mocks.store.set(KEY, ownRecord());
        await openPanel();
        await analyze({
            dtos: { player1: structuredClone(stranger) },
            names: { player1: 'NikuDango' },
            selfHrid: null,
        });
        ui.destroy();
        // A reload starts with the live character in the editor
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        await openPanel();
        expect(rows().textContent).toContain('Owner gear');
        expect(rows().textContent).not.toContain('Fresh gear');
    });

    describe('a record already in storage', () => {
        const restoreWith = async (record) => {
            mocks.store.set(KEY, record);
            await openPanel();
            return rows().textContent;
        };

        test('overwritten before this fix (another character as player 1): not drawn, left in storage', async () => {
            const record = ownRecord({
                characterName: 'NikuDango',
                data: {
                    baseline: BASELINE,
                    results: [row('Stranger gear')],
                    ranFor: { hrid: 'player1', name: 'NikuDango' },
                },
            });
            expect(await restoreWith(record)).not.toContain('Stranger gear');
            expect(mocks.store.get(KEY)).toEqual(record);
        });

        test('a partner run from an older build (player 2) still restores for the owner', async () => {
            const record = ownRecord({
                characterName: 'Partner',
                data: {
                    baseline: BASELINE,
                    results: [row('Partner gear')],
                    ranFor: { hrid: 'player2', name: 'Partner' },
                },
            });
            expect(await restoreWith(record)).toContain('Partner gear');
        });

        test('an older record with no name or ranFor still restores', async () => {
            const record = { data: { baseline: BASELINE, results: [row('Plain gear')] }, savedAt: 1 };
            expect(await restoreWith(record)).toContain('Plain gear');
        });

        test('a same-named other character cannot be told apart: the record is shown', async () => {
            expect(await restoreWith(ownRecord())).toContain('Owner gear');
        });

        test('a record stamped for another character id is not drawn', async () => {
            expect(await restoreWith(ownRecord({ ownerId: 'char2' }))).not.toContain('Owner gear');
        });
    });

    describe('a run in progress while the roster is swapped', () => {
        test('owner roster, swapped to a stranger meanwhile: not drawn, still saved for the owner', async () => {
            mocks.store.set(KEY, ownRecord());
            await openPanel();
            mocks.onRun = () => {
                // A profile is opened: the editor now holds a stranger
                mocks.editedDTOs = { player1: structuredClone(stranger) };
                mocks.editorSelfHrid = null;
                mocks.editorOptions.onScenarioReplaced();
            };
            await analyze({ selfHrid: 'player1', label: 'Mid-run gear' });
            expect(rows().textContent).not.toContain('Mid-run gear');
            expect(ui._upgradeResultsData).toBeNull();
            expect(mocks.store.get(KEY).data.results[0].candidate.description).toBe('Mid-run gear');
            expect(mocks.store.get(KEY).ownerId).toBe('char1');
        });

        test('stranger roster, swapped back to the owner meanwhile: not drawn, not saved', async () => {
            mocks.store.set(KEY, ownRecord());
            await openPanel();
            mocks.onRun = () => mocks.editorOptions.onScenarioReplaced();
            await analyze({
                dtos: { player1: structuredClone(stranger) },
                names: { player1: 'NikuDango' },
                selfHrid: null,
                label: 'Mid-run gear',
            });
            expect(rows().textContent).not.toContain('Mid-run gear');
            expectOwnerRecord();
        });

        test('a run with no swap still draws', async () => {
            await openPanel();
            await analyze({ selfHrid: 'player1' });
            expect(rows().textContent).toContain('Fresh gear');
        });

        test('a character switch mid-run saves nothing under the arriving character', async () => {
            await openPanel();
            mocks.onRun = () => {
                mocks.characterId = 'char2';
            };
            await analyze({ selfHrid: 'player1' });
            expect(mocks.store.has(KEY)).toBe(false);
            expect(mocks.store.has('combatExport:combatSimUpgradeResults_char2')).toBe(false);
        });
    });

    test('All players rows are stamped by their roster, and a stranger roster is dropped on Reset', async () => {
        await openPanel();
        const results = { baseline: BASELINE, results: [row('Everyone gear')], food: null };
        ui._stampUpgradeResults(results, {
            buildSigs: new Map(),
            upgradeModes: ['equipment'],
            playerDTO: stranger,
            ranFor: { hrid: 'player1', name: 'NikuDango' },
            ownRoster: false,
        });
        ui._renderUpgradeResults(results);
        expect(rows().textContent).toContain('Everyone gear');
        mocks.editorOptions.onRosterReloaded();
        await settle();
        expect(rows().textContent).not.toContain('Everyone gear');
    });
});

/**
 * Review round: the callbacks the real paths fire. Reset to Me and Fetch fire `onRosterReloaded`, never
 * `onScenarioReplaced`; a profile or party load fires the latter.
 */
describe('Upgrade results, review round', () => {
    const KEY = 'combatExport:combatSimUpgradeResults_char1';
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const rows = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const me = { hrid: 'player1', equipment: {} };
    const stranger = { hrid: 'player1', equipment: { '/item_locations/body': { itemHrid: '/items/z' } } };
    const ownRecord = () => ({
        data: { baseline: BASELINE, results: [row('Owner gear')], ranFor: { hrid: 'player1', name: 'Me' } },
        savedAt: 5,
        characterName: 'Me',
        ownerId: 'char1',
    });
    const holdSelf = () => {
        mocks.editedDTOs = { player1: structuredClone(me) };
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Me' };
    };
    const holdStranger = () => {
        mocks.editedDTOs = { player1: structuredClone(stranger) };
        mocks.editorSelfHrid = null;
        mocks.playerNames = { player1: 'NikuDango' };
    };
    const runWith = async (label) => {
        mocks.upgradeResult = { baseline: BASELINE, results: [row(label)], food: null, context: { gameData: {} } };
        await ui._onUpgradeAnalyze();
        await settle();
    };
    const openPanel = async () => {
        ui.buildPanel();
        await settle();
        for (const job of mocks.bgJobs.splice(0)) await job();
        await settle();
        selectZone();
    };

    beforeEach(async () => {
        mocks.store.clear();
        mocks.characterId = 'char1';
        mocks.characterName = 'Me';
        const { default: config } = await import('../../core/config.js');
        vi.spyOn(config, 'getSetting').mockImplementation((key, fallback = false) =>
            key === 'combatSim_rememberUpgradeResults' ? true : fallback
        );
    });
    afterEach(() => {
        vi.restoreAllMocks();
        ui.destroy();
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.playerNames = null;
        mocks.characterName = undefined;
        mocks.onRun = null;
        mocks.upgradeResultFor = null;
        mocks.buildPlayerDTOs = null;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        mocks.store.clear();
    });

    test('1: a stranger run still going when Reset to Me is pressed is not drawn, and the owner record comes back', async () => {
        mocks.store.set(KEY, ownRecord());
        holdStranger();
        await openPanel();
        mocks.onRun = () => {
            holdSelf();
            mocks.editorOptions.onRosterReloaded();
        };
        await runWith('Mid-run gear');
        expect(rows().textContent).not.toContain('Mid-run gear');
        expect(rows().textContent).toContain('Owner gear');
        expect(mocks.store.get(KEY).data.results[0].candidate.description).toBe('Owner gear');
    });

    test('2: a restore that lands after a profile was opened does not draw the owner record over it', async () => {
        mocks.store.set(KEY, ownRecord());
        ui.buildPanel();
        await settle();
        holdStranger();
        mocks.editorOptions.onScenarioReplaced();
        for (const job of mocks.bgJobs.splice(0)) await job();
        await settle();
        expect(rows().textContent).not.toContain('Owner gear');
    });

    test('2: a sync pull with a profile loaded does not draw the owner record either', async () => {
        mocks.store.set(KEY, ownRecord());
        await openPanel();
        holdStranger();
        mocks.editorOptions.onScenarioReplaced();
        await ui._restoreUpgradeResults({ replace: true });
        expect(rows().textContent).not.toContain('Owner gear');
    });

    test('3: Reset to Me with no analysis made reads the owner record back', async () => {
        mocks.store.set(KEY, ownRecord());
        holdSelf();
        await openPanel();
        expect(rows().textContent).toContain('Owner gear');
        holdStranger();
        mocks.editorOptions.onScenarioReplaced();
        expect(rows().textContent).not.toContain('Owner gear');
        holdSelf();
        mocks.editorOptions.onRosterReloaded();
        await settle();
        expect(rows().textContent).toContain('Owner gear');
    });

    test('4: a record saved after a mid-run swap names the player the run was for', async () => {
        holdSelf();
        await openPanel();
        mocks.onRun = () => {
            holdStranger();
            mocks.editorOptions.onScenarioReplaced();
        };
        await runWith('Mid-run gear');
        const saved = mocks.store.get(KEY);
        expect(saved.characterName).toBe('Me');
        expect(saved.ownerId).toBe('char1');
    });

    test('5: a swap during the editor-not-ready load is seen by the run', async () => {
        mocks.editedDTOs = null;
        await openPanel();
        mocks.buildPlayerDTOs = () => {
            holdStranger();
            mocks.editorOptions.onScenarioReplaced();
            return { players: [structuredClone(me)], playerInfo: [], selfHrid: 'player1', missingMembers: [] };
        };
        await runWith('Late gear');
        expect(rows().textContent).not.toContain('Late gear');
    });

    test('the Player box follows the roster the editor holds, not the one the tab was last shown with', async () => {
        holdStranger();
        await openPanel();
        ui._populateUpgradePlayerSelector();
        const names = () => [...ui.panel.querySelectorAll('#mwi-csim-upgrade-player option')].map((o) => o.textContent);
        expect(names()).toEqual(['NikuDango']);
        holdSelf();
        mocks.editorOptions.onRender();
        expect(names()).toEqual(['Me']);
    });

    describe('All players', () => {
        const roster = () => ({
            player1: { hrid: 'player1', equipment: {} },
            player2: { hrid: 'player2', equipment: {} },
        });
        const chooseAll = () => {
            ui._populateUpgradePlayerSelector();
            const select = ui.panel.querySelector('#mwi-csim-upgrade-player');
            select.value = 'all';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const perPlayer = ({ playerDTOs, playerIndex }) => ({
            baseline: BASELINE,
            results: [row(`${playerDTOs[playerIndex].hrid} gear`)],
            candidateCount: 1,
            food: null,
            context: { playerHrid: playerDTOs[playerIndex].hrid, playerIndex, playerDTOs },
        });
        const prepare = async (selfHrid) => {
            await openPanel();
            mocks.editedDTOs = roster();
            mocks.editorSelfHrid = selfHrid;
            mocks.playerNames = { player1: 'Ann', player2: 'Bob' };
            mocks.upgradeResultFor = perPlayer;
            chooseAll();
        };

        test("6: the owner's All players run is not drawn over a profile loaded meanwhile", async () => {
            await prepare('player1');
            mocks.onRun = () => mocks.editorOptions.onScenarioReplaced();
            await ui._onUpgradeAnalyze();
            await settle();
            expect(rows().textContent).not.toContain('player1 gear');
            expect(ui._allPlayersRun).toBeNull();
        });

        test("6: a stranger's All players run is not drawn after Reset to Me meanwhile", async () => {
            await prepare(null);
            mocks.onRun = () => {
                mocks.editorSelfHrid = 'player1';
                mocks.editorOptions.onRosterReloaded();
            };
            await ui._onUpgradeAnalyze();
            await settle();
            expect(rows().textContent).not.toContain('player1 gear');
            expect(ui._allPlayersRun).toBeNull();
        });

        test('an All players run with no swap still draws, and a load keeps the Player box choice', async () => {
            await prepare('player1');
            await ui._onUpgradeAnalyze();
            await settle();
            expect(rows().textContent).toContain('player1 gear');
            ui._upgradeAllChosenFlag = true;
            mocks.editorOptions.onScenarioReplaced();
            expect(ui._upgradeAllChosenFlag).toBe(true);
        });
    });
});

describe('the Clear button on a remembered Upgrade table', () => {
    const KEY = 'combatExport:combatSimUpgradeResults_char1';
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const rows = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const clearBtn = () => ui.panel.querySelector('[data-clear-remembered-upgrade]');
    const record = () => ({
        data: { baseline: BASELINE, results: [row('Owner gear')], ranFor: { hrid: 'player1', name: 'Me' } },
        savedAt: 5,
        characterName: 'Me',
        ownerId: 'char1',
    });

    beforeEach(async () => {
        mocks.store.clear();
        mocks.characterId = 'char1';
        mocks.characterName = 'Me';
        const { default: config } = await import('../../core/config.js');
        vi.spyOn(config, 'getSetting').mockImplementation((key, fallback = false) =>
            key === 'combatSim_rememberUpgradeResults' ? true : fallback
        );
        mocks.store.set(KEY, record());
        ui.buildPanel();
        await settle();
        for (const job of mocks.bgJobs.splice(0)) await job();
        await settle();
        selectZone();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        ui.destroy();
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.playerNames = null;
        mocks.characterName = undefined;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        mocks.store.clear();
    });

    test('empties the table and the markers, writes the dated empty record, leaves the Player box choice', async () => {
        expect(rows().textContent).toContain('Owner gear');
        ui._upgradeAllChosenFlag = true;
        clearBtn().click();
        await settle();
        expect(rows().textContent).toBe('');
        expect(ui._upgradeResultsData).toBeNull();
        expect(ui._restoredUpgradeAt).toBeNull();
        expect(ui._rememberedResults).toBeNull();
        expect(ui._upgradeAllChosenFlag).toBe(true);
        const stored = mocks.store.get(KEY);
        expect(stored.cleared).toBe(true);
        expect(typeof stored.savedAt).toBe('number');
        expect(stored.savedAt).toBeGreaterThan(5);
        expect(stored.data).toBeUndefined();
    });

    test('the footer goes back to the idle text, not the old run progress', async () => {
        ui._switchTab('upgrade');
        ui._setStatus('MillenniumIC3 (3/3): 20 / 20');
        clearBtn().click();
        await settle();
        expect(ui.panel.querySelector('#mwi-csim-status').textContent).toBe('Select a player and click Analyze.');
    });

    test('Analyze still works afterwards', async () => {
        clearBtn().click();
        await settle();
        mocks.editedDTOs = { player1: { hrid: 'player1', equipment: {} } };
        mocks.editorSelfHrid = 'player1';
        mocks.upgradeResult = { baseline: BASELINE, results: [row('New gear')], food: null, context: { gameData: {} } };
        await ui._onUpgradeAnalyze();
        await settle();
        expect(rows().textContent).toContain('New gear');
    });

    test('a run that took the panel while the write was out keeps its table and its save', async () => {
        const shown = ui._upgradeResultsData;
        clearBtn().click();
        ui._upgradeRunning = true;
        const fresh = { baseline: BASELINE, results: [row('Fresh gear')], food: null };
        ui._upgradeResultsData = fresh;
        await settle();
        expect(ui._upgradeResultsData).toBe(fresh);
        expect(ui._upgradeResultsData).not.toBe(shown);
        ui._upgradeRunning = false;
        expect(mocks.store.get(KEY).cleared).toBe(true);
    });
});

describe('Upgrade results, pre-PR round', () => {
    const KEY = 'combatExport:combatSimUpgradeResults_char1';
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const rows = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const me = { hrid: 'player1', equipment: {} };
    const stranger = { hrid: 'player1', equipment: { '/item_locations/body': { itemHrid: '/items/z' } } };
    const ownRecord = () => ({
        data: { baseline: BASELINE, results: [row('Owner gear')], ranFor: { hrid: 'player1', name: 'Me' } },
        savedAt: 5,
        characterName: 'Me',
        ownerId: 'char1',
    });
    const holdSelf = () => {
        mocks.editedDTOs = { player1: structuredClone(me) };
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Me' };
    };
    const holdStranger = () => {
        mocks.editedDTOs = { player1: structuredClone(stranger) };
        mocks.editorSelfHrid = null;
        mocks.playerNames = { player1: 'NikuDango' };
    };
    const openPanel = async () => {
        ui.buildPanel();
        await settle();
        for (const job of mocks.bgJobs.splice(0)) await job();
        await settle();
        selectZone();
    };

    beforeEach(async () => {
        mocks.store.clear();
        mocks.characterId = 'char1';
        mocks.characterName = 'Me';
        const { default: config } = await import('../../core/config.js');
        vi.spyOn(config, 'getSetting').mockImplementation((key, fallback = false) =>
            key === 'combatSim_rememberUpgradeResults' ? true : fallback
        );
    });
    afterEach(() => {
        vi.restoreAllMocks();
        ui.destroy();
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.playerNames = null;
        mocks.characterName = undefined;
        mocks.onRun = null;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        mocks.store.clear();
    });

    test('3: an own run that drew nothing keeps the old record from coming back on Reset to Me', async () => {
        mocks.store.set(KEY, ownRecord());
        holdSelf();
        await openPanel();
        expect(rows().textContent).toContain('Owner gear');
        // An own run that fails: the table was emptied for it and the latch stays set on purpose
        mocks.onRun = () => {
            throw new Error('sim blew up');
        };
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await ui._onUpgradeAnalyze();
        await settle();
        // What was on screen before the run is put back; the view is then emptied some other way
        expect(rows().textContent).toContain('Owner gear');
        ui._clearUpgradeResultsView();
        expect(rows().textContent).toBe('');
        mocks.editorOptions.onRosterReloaded();
        await settle();
        expect(rows().textContent).toBe('');
        expect(ui._upgradeResultsData).toBeNull();
    });

    test('3: a stranger run that drew nothing does not hold the owner record back after Reset', async () => {
        mocks.store.set(KEY, ownRecord());
        holdStranger();
        await openPanel();
        mocks.onRun = () => {
            throw new Error('sim blew up');
        };
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await ui._onUpgradeAnalyze();
        await settle();
        ui._upgradeResultsData = null;
        holdSelf();
        mocks.editorOptions.onRosterReloaded();
        await settle();
        expect(rows().textContent).toContain('Owner gear');
    });

    test('3: with the owner state on screen, or deliberately empty and never run, a reload is a no-op', async () => {
        holdSelf();
        await openPanel();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.editorOptions.onRosterReloaded();
        await settle();
        expect(rows().textContent).toBe('');
        expect(errors).not.toHaveBeenCalled();
    });

    test('4: an own run swapped away says the table comes back from the remembered results', async () => {
        holdSelf();
        await openPanel();
        mocks.onRun = () => {
            holdStranger();
            mocks.editorOptions.onScenarioReplaced();
        };
        mocks.upgradeResult = { baseline: BASELINE, results: [row('Mid gear')], food: null, context: { gameData: {} } };
        await ui._onUpgradeAnalyze();
        await settle();
        expect(ui.panel.querySelector('#mwi-csim-status').textContent).toContain('shown again');
    });

    test("4: a stranger's run swapped away just says the table is not shown", async () => {
        holdStranger();
        await openPanel();
        mocks.onRun = () => mocks.editorOptions.onScenarioReplaced();
        mocks.upgradeResult = { baseline: BASELINE, results: [row('Mid gear')], food: null, context: { gameData: {} } };
        await ui._onUpgradeAnalyze();
        await settle();
        const status = ui.panel.querySelector('#mwi-csim-status').textContent;
        expect(status).toContain('so the table is not shown');
        expect(status).not.toContain('shown again');
    });
});

describe('Upgrade results: back on your own roster after a profile', () => {
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const rows = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const me = { hrid: 'player1', equipment: {} };
    const stranger = { hrid: 'player1', equipment: { '/item_locations/body': { itemHrid: '/items/z' } } };
    const holdSelf = () => {
        mocks.editedDTOs = { player1: structuredClone(me) };
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Me' };
    };
    const holdStranger = () => {
        mocks.editedDTOs = { player1: structuredClone(stranger) };
        mocks.editorSelfHrid = null;
        mocks.playerNames = { player1: 'NikuDango' };
    };
    const openProfile = () => {
        holdStranger();
        mocks.editorOptions.onScenarioReplaced();
    };
    const result = (label) => ({
        baseline: BASELINE,
        results: [row(label)],
        food: null,
        context: { gameData: {} },
    });
    let remember = true;

    beforeEach(async () => {
        remember = true;
        mocks.store.clear();
        mocks.characterId = 'char1';
        mocks.characterName = 'Me';
        const { default: config } = await import('../../core/config.js');
        vi.spyOn(config, 'getSetting').mockImplementation((key, fallback = false) =>
            key === 'combatSim_rememberUpgradeResults' ? remember : fallback
        );
        holdSelf();
        ui.buildPanel();
        await settle();
        for (const job of mocks.bgJobs.splice(0)) await job();
        await settle();
        selectZone();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        ui.destroy();
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.playerNames = null;
        mocks.characterName = undefined;
        mocks.onRun = null;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        mocks.store.clear();
    });

    const ownRun = async (label = 'Own gear') => {
        mocks.upgradeResult = result(label);
        await ui._onUpgradeAnalyze();
        await settle();
    };
    const back = async () => {
        holdSelf();
        mocks.editorOptions.onRosterReloaded();
        await settle();
    };

    test('own run drew a table, a profile was opened, no analysis of it: Reset brings the saved analysis back', async () => {
        await ownRun();
        expect(rows().textContent).toContain('Own gear');
        openProfile();
        expect(rows().textContent).not.toContain('Own gear');
        await back();
        expect(rows().textContent).toContain('Own gear');
    });

    test('own run, a profile, the stranger analyzed, Reset: the own analysis is back', async () => {
        await ownRun();
        openProfile();
        mocks.upgradeResult = result('Stranger gear');
        await ui._onUpgradeAnalyze();
        await settle();
        await back();
        expect(rows().textContent).toContain('Own gear');
        expect(rows().textContent).not.toContain('Stranger gear');
    });

    test('own run still going when the profile is opened, finishing undrawn and saved: Reset shows it', async () => {
        mocks.onRun = () => openProfile();
        await ownRun('Mid gear');
        expect(rows().textContent).not.toContain('Mid gear');
        await back();
        expect(rows().textContent).toContain('Mid gear');
    });

    test('own run that failed and drew nothing: Reset to Me does not bring an older record back', async () => {
        mocks.store.set('combatExport:combatSimUpgradeResults_char1', {
            data: { baseline: BASELINE, results: [row('Older gear')], ranFor: { hrid: 'player1', name: 'Me' } },
            savedAt: 5,
            characterName: 'Me',
            ownerId: 'char1',
        });
        mocks.onRun = () => {
            throw new Error('sim blew up');
        };
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await ui._onUpgradeAnalyze();
        await settle();
        ui._upgradeResultsData = null;
        await back();
        expect(rows().textContent).not.toContain('Older gear');
    });

    test('remembering turned off: nothing comes back', async () => {
        await ownRun();
        remember = false;
        openProfile();
        await back();
        expect(rows().textContent).not.toContain('Own gear');
    });

    test('a character switch forgets why the view was empty', async () => {
        await ownRun();
        openProfile();
        expect(ui._tableDroppedByRoster).toBe(true);
        ui.destroy();
        mocks.characterId = 'char2';
        ui.buildPanel();
        expect(ui._tableDroppedByRoster).toBe(false);
        mocks.characterId = 'char1';
    });
});

describe('Stop or failure before anything is drawn', () => {
    const KEY = 'combatExport:combatSimUpgradeResults_char1';
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const rows = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const note = () => ui.panel.querySelector('#mwi-csim-analysis-note');
    const me = { hrid: 'player1', equipment: {} };
    const stranger = { hrid: 'player1', equipment: { '/item_locations/body': { itemHrid: '/items/z' } } };
    const holdSelf = () => {
        mocks.editedDTOs = { player1: structuredClone(me) };
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Me' };
    };
    const holdStranger = () => {
        mocks.editedDTOs = { player1: structuredClone(stranger) };
        mocks.editorSelfHrid = null;
        mocks.playerNames = { player1: 'NikuDango' };
    };
    const result = (label) => ({ baseline: BASELINE, results: label ? [row(label)] : [], food: null, context: {} });
    const analyze = async (label) => {
        mocks.upgradeResult = result(label);
        await ui._onUpgradeAnalyze();
        await settle();
    };
    const record = () => ({
        data: { baseline: BASELINE, results: [row('Older gear')], ranFor: { hrid: 'player1', name: 'Me' } },
        savedAt: 5,
        characterName: 'Me',
        ownerId: 'char1',
    });
    const status = () => ui.panel.querySelector('#mwi-csim-status').textContent;

    beforeEach(async () => {
        mocks.store.clear();
        mocks.characterId = 'char1';
        mocks.characterName = 'Me';
        const { default: config } = await import('../../core/config.js');
        vi.spyOn(config, 'getSetting').mockImplementation((key, fallback = false) =>
            key === 'combatSim_rememberUpgradeResults' ? true : fallback
        );
    });
    afterEach(() => {
        vi.restoreAllMocks();
        ui.destroy();
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.playerNames = null;
        mocks.characterName = undefined;
        mocks.onRun = null;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        mocks.store.clear();
    });
    const open = async () => {
        ui.buildPanel();
        await settle();
        for (const job of mocks.bgJobs.splice(0)) await job();
        await settle();
        selectZone();
    };
    const stopImmediately = () => {
        mocks.onRun = () => {
            ui._upgradeAborted = true;
        };
    };

    test('stopped before anything was measured: the live table that was on screen comes back', async () => {
        holdSelf();
        await open();
        await analyze('Live gear');
        expect(rows().textContent).toContain('Live gear');
        stopImmediately();
        await analyze(null);
        expect(status()).toContain('Analysis cancelled.');
        expect(rows().textContent).toContain('Live gear');
    });

    test('stopped: the remembered record on screen comes back with its note, storage untouched', async () => {
        mocks.store.set(KEY, record());
        holdSelf();
        await open();
        expect(rows().textContent).toContain('Showing results remembered');
        stopImmediately();
        await analyze(null);
        expect(rows().textContent).toContain('Older gear');
        expect(rows().textContent).toContain('Showing results remembered');
        expect(mocks.store.get(KEY).savedAt).toBe(5);
        expect(mocks.store.get(KEY).data.results[0].candidate.description).toBe('Older gear');
    });

    test('stopped before any row: the table comes back with its verify verdicts and basket confirmation', async () => {
        holdSelf();
        await open();
        await analyze('Live gear');
        const verdicts = { profit: { someRow: { verdict: 'confirmed', mean: 1, se: 0, seeds: 3 } } };
        const confirm = { key: 'basket', status: 'done', result: { ok: true }, error: null };
        ui._upgradeResultsData.verifyVerdicts = verdicts;
        ui._budgetConfirm = confirm;
        const table = ui._upgradeResultsData;
        // A different object from the table on screen, as a real run returns
        mocks.upgradeResult = result(null);
        mocks.onRun = () => ui.panel.querySelector('#mwi-csim-upgrade-stop').click();
        ui.panel.querySelector('#mwi-csim-upgrade-run').click();
        await settle();
        expect(ui._upgradeResultsData).toBe(table);
        expect(table.verifyVerdicts).toBe(verdicts);
        expect(ui._budgetConfirm).toBe(confirm);
    });

    test('a run that fails puts the table back too', async () => {
        holdSelf();
        await open();
        await analyze('Live gear');
        mocks.onRun = () => {
            throw new Error('sim blew up');
        };
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await analyze('Never');
        expect(status()).toContain('Analysis failed');
        expect(rows().textContent).toContain('Live gear');
    });

    test('the build changed meanwhile: the table comes back under the stale banner', async () => {
        holdSelf();
        await open();
        await analyze('Live gear');
        mocks.onRun = () => {
            ui._upgradeAborted = true;
            mocks.editedDTOs = { player1: { ...structuredClone(me), equipment: { '/item_locations/body': {} } } };
        };
        await analyze(null);
        expect(rows().textContent).toContain('Live gear');
        expect(note().style.display).toBe('block');
    });

    // Presses the real buttons: Analyze starts the run, and Stop is pressed from inside it
    const pressAnalyze = async () => {
        ui.panel.querySelector('#mwi-csim-upgrade-run').click();
        await settle();
    };
    const pressStopDuringRun = () => {
        mocks.onRun = () => ui.panel.querySelector('#mwi-csim-upgrade-stop').click();
    };

    test('stopped with partial rows: the partial table is shown, the saved full record is not replaced', async () => {
        mocks.store.set(KEY, record());
        holdSelf();
        await open();
        pressStopDuringRun();
        mocks.upgradeResult = { ...result('Partial gear'), candidateCount: 5 };
        await pressAnalyze();
        expect(rows().textContent).toContain('Partial gear');
        expect(rows().textContent).not.toContain('Older gear');
        // Untouched: same stamp, same rows, no stopped marker
        const stored = mocks.store.get(KEY);
        expect(stored.savedAt).toBe(5);
        expect(stored.data.stopped).toBeUndefined();
        expect(stored.data.results[0].candidate.description).toBe('Older gear');
    });

    test('stopped with partial rows and a reload: the older full record is what comes back', async () => {
        mocks.store.set(KEY, record());
        holdSelf();
        await open();
        pressStopDuringRun();
        mocks.upgradeResult = { ...result('Partial gear'), candidateCount: 5 };
        await pressAnalyze();
        // A reload: the panel is built again for the same character
        ui.destroy();
        mocks.onRun = null;
        await open();
        expect(rows().textContent).toContain('Older gear');
        expect(rows().textContent).not.toContain('Partial gear');
        expect(rows().textContent).toContain('Showing results remembered');
    });

    test('stopped with partial rows and no saved record: nothing is saved', async () => {
        holdSelf();
        await open();
        pressStopDuringRun();
        mocks.upgradeResult = { ...result('Partial gear'), candidateCount: 5 };
        await pressAnalyze();
        expect(rows().textContent).toContain('Partial gear');
        expect(mocks.store.has(KEY)).toBe(false);
    });

    test('stopped after the roster was swapped meanwhile: a saved record is still not replaced', async () => {
        mocks.store.set(KEY, record());
        holdSelf();
        await open();
        mocks.onRun = () => {
            ui.panel.querySelector('#mwi-csim-upgrade-stop').click();
            mocks.editorOptions.onScenarioReplaced();
        };
        mocks.upgradeResult = { ...result('Partial gear'), candidateCount: 5 };
        await pressAnalyze();
        expect(mocks.store.get(KEY).savedAt).toBe(5);
        expect(mocks.store.get(KEY).data.results[0].candidate.description).toBe('Older gear');
    });

    test('stopped in the food search with every candidate measured: shown, not saved, record untouched', async () => {
        const full = record();
        full.data.food = { best: { description: 'Cheapest viable food' } };
        mocks.store.set(KEY, full);
        holdSelf();
        await open();
        // Read after the panel drew the record: drawing adds its own score fields to the stored object
        const before = JSON.stringify(mocks.store.get(KEY));
        ui.panel.querySelector('[data-upgrade-mode="food"]').checked = true;
        pressStopDuringRun();
        mocks.upgradeResult = { ...result('Whole gear'), candidateCount: 1 };
        await pressAnalyze();
        expect(rows().textContent).toContain('Whole gear');
        expect(status()).toContain('Analysis cancelled — showing 1 completed candidate.');
        expect(rows().textContent).not.toContain('Showing results remembered');
        expect(JSON.stringify(mocks.store.get(KEY))).toBe(before);
    });

    test('stopped in the Ability order pass with every candidate measured: shown, not saved', async () => {
        mocks.store.set(KEY, record());
        holdSelf();
        await open();
        // Read after the panel drew the record: drawing adds its own score fields to the stored object
        const before = JSON.stringify(mocks.store.get(KEY));
        ui.panel.querySelector('[data-upgrade-mode="ability_order"]').checked = true;
        pressStopDuringRun();
        mocks.upgradeResult = { ...result('Whole gear'), candidateCount: 1 };
        await pressAnalyze();
        expect(rows().textContent).toContain('Whole gear');
        expect(rows().textContent).not.toContain('Showing results remembered');
        expect(JSON.stringify(mocks.store.get(KEY))).toBe(before);
    });

    test('a run that finishes is saved as before', async () => {
        mocks.store.set(KEY, record());
        holdSelf();
        await open();
        mocks.upgradeResult = { ...result('Full gear'), candidateCount: 1 };
        await pressAnalyze();
        expect(rows().textContent).toContain('Full gear');
        const stored = mocks.store.get(KEY);
        expect(stored.savedAt).not.toBe(5);
        expect(stored.ownerId).toBe('char1');
        expect(stored.data.results[0].candidate.description).toBe('Full gear');
        expect(stored.data.stopped).toBeUndefined();
    });

    test('stopped after the roster was swapped meanwhile: nothing is put back over the new players', async () => {
        holdSelf();
        await open();
        await analyze('Live gear');
        mocks.onRun = () => {
            ui._upgradeAborted = true;
            holdStranger();
            mocks.editorOptions.onScenarioReplaced();
        };
        await analyze(null);
        expect(rows().textContent).not.toContain('Live gear');
    });

    test("stopped with a stranger loaded: the stranger's earlier table returns, nothing is saved", async () => {
        mocks.store.set(KEY, record());
        holdStranger();
        await open();
        await analyze('Stranger gear');
        stopImmediately();
        await analyze(null);
        expect(rows().textContent).toContain('Stranger gear');
        expect(mocks.store.get(KEY).savedAt).toBe(5);
    });

    test('nothing was on screen (cleared): a stopped run leaves the tab empty', async () => {
        mocks.store.set(KEY, record());
        holdSelf();
        await open();
        ui.panel.querySelector('[data-clear-remembered-upgrade]').click();
        await settle();
        stopImmediately();
        await analyze(null);
        expect(rows().textContent).toBe('');
    });

    describe('All players', () => {
        const roster = () => ({
            player1: { hrid: 'player1', equipment: {} },
            player2: { hrid: 'player2', equipment: {} },
        });
        const choose = (value) => {
            ui._populateUpgradePlayerSelector();
            const select = ui.panel.querySelector('#mwi-csim-upgrade-player');
            select.value = value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const perPlayer = ({ playerDTOs, playerIndex }) => ({
            baseline: BASELINE,
            results: [row(`${playerDTOs[playerIndex].hrid} gear`)],
            candidateCount: 1,
            food: null,
            context: { playerHrid: playerDTOs[playerIndex].hrid, playerIndex, playerDTOs },
        });
        const empty = ({ playerDTOs, playerIndex }) => ({
            baseline: BASELINE,
            results: [],
            candidateCount: 1,
            food: null,
            context: { playerHrid: playerDTOs[playerIndex].hrid, playerIndex, playerDTOs },
        });
        const press = async () => {
            ui.panel.querySelector('#mwi-csim-upgrade-run').click();
            await settle();
        };
        const stop = () => ui.panel.querySelector('#mwi-csim-upgrade-stop').click();

        beforeEach(async () => {
            mocks.editedDTOs = roster();
            mocks.editorSelfHrid = 'player1';
            mocks.playerNames = { player1: 'Ann', player2: 'Bob' };
            await open();
        });
        afterEach(() => {
            mocks.upgradeResultFor = null;
        });

        test('stopped before any row: the previous All players table comes back', async () => {
            choose('all');
            mocks.upgradeResultFor = perPlayer;
            await press();
            expect(rows().textContent).toContain('player1 gear');
            const prev = ui._allPlayersRun;
            mocks.onRun = stop;
            mocks.upgradeResultFor = empty;
            await press();
            expect(status()).toContain('Analysis cancelled');
            expect(ui._allPlayersRun).toBe(prev);
            expect(rows().textContent).toContain('player1 gear');
            expect(rows().querySelectorAll('[data-allp-head]').length).toBe(2);
        });

        test('stopped before any row: the previous table keeps its verify verdicts and basket confirmation', async () => {
            mocks.upgradeResultFor = perPlayer;
            await press();
            const verdicts = { profit: { someRow: { verdict: 'confirmed', mean: 1, se: 0, seeds: 3 } } };
            const confirm = { key: 'basket', status: 'done', result: { ok: true }, error: null };
            const table = ui._upgradeResultsData;
            table.verifyVerdicts = verdicts;
            ui._budgetConfirm = confirm;
            choose('all');
            mocks.onRun = stop;
            mocks.upgradeResultFor = empty;
            await press();
            expect(ui._upgradeResultsData).toBe(table);
            expect(table.verifyVerdicts).toBe(verdicts);
            expect(ui._budgetConfirm).toBe(confirm);
        });

        test('stopped before any row: the previous single-player table comes back', async () => {
            mocks.upgradeResultFor = perPlayer;
            await press();
            expect(rows().textContent).toContain('player1 gear');
            const prev = ui._upgradeResultsData;
            choose('all');
            mocks.onRun = stop;
            mocks.upgradeResultFor = empty;
            await press();
            expect(ui._allPlayersRun).toBeNull();
            expect(ui._upgradeResultsData).toBe(prev);
            expect(rows().textContent).toContain('player1 gear');
            expect(rows().querySelector('[data-allp-head]')).toBeNull();
        });

        test('the remembered table and its note come back when it was the one on screen', async () => {
            ui.destroy();
            mocks.store.set(KEY, record());
            await open();
            expect(rows().textContent).toContain('Showing results remembered');
            choose('all');
            mocks.onRun = stop;
            mocks.upgradeResultFor = empty;
            await press();
            expect(rows().textContent).toContain('Older gear');
            expect(rows().textContent).toContain('Showing results remembered');
            expect(mocks.store.get(KEY).savedAt).toBe(5);
        });

        test('every player failed: the previous table comes back', async () => {
            choose('all');
            mocks.upgradeResultFor = perPlayer;
            await press();
            const prev = ui._allPlayersRun;
            mocks.upgradeResultFor = null;
            mocks.onRun = () => {
                throw new Error('sim blew up');
            };
            vi.spyOn(console, 'error').mockImplementation(() => {});
            await press();
            expect(ui._allPlayersRun).toBe(prev);
            expect(rows().textContent).toContain('player2 gear');
        });

        test('stopped after one player drew rows: that player is shown, not the previous table', async () => {
            choose('all');
            mocks.upgradeResultFor = (args) => ({ ...perPlayer(args), results: [row(`${args.playerIndex} old`)] });
            await press();
            expect(rows().textContent).toContain('0 old');
            let calls = 0;
            mocks.onRun = () => {
                calls++;
                if (calls === 2) stop();
            };
            mocks.upgradeResultFor = (args) => (args.playerIndex === 0 ? perPlayer(args) : empty(args));
            await press();
            expect(rows().textContent).toContain('player1 gear');
            expect(rows().textContent).not.toContain('0 old');
            const states = ui._allPlayersRun.entries.map((e) => e.state);
            expect(states).toEqual(['done', 'notrun']);
        });

        test('no previous table: the empty All players view is shown as before', async () => {
            choose('all');
            mocks.onRun = stop;
            mocks.upgradeResultFor = empty;
            await press();
            expect(ui._upgradeResultsData).toBeNull();
            expect(ui._allPlayersRun.entries.map((e) => e.state)).toEqual(['notrun', 'notrun']);
            expect(rows().querySelectorAll('[data-allp-head]').length).toBe(2);
        });

        test('the panel is destroyed during the run: nothing is put back, the remembered record returns on reopen', async () => {
            ui.destroy();
            mocks.store.set(KEY, record());
            await open();
            expect(rows().textContent).toContain('Older gear');
            choose('all');
            mocks.onRun = () => ui.destroy();
            mocks.upgradeResultFor = empty;
            await press();
            expect(ui.panel).toBeNull();
            expect(ui._upgradeResultsData).toBeNull();
            mocks.onRun = null;
            await open();
            expect(rows().textContent).toContain('Older gear');
            expect(rows().textContent).toContain('Showing results remembered');
        });

        test('the roster was swapped during the stopped run: the old table is not put back', async () => {
            choose('all');
            mocks.upgradeResultFor = perPlayer;
            await press();
            mocks.onRun = () => {
                stop();
                mocks.editorOptions.onScenarioReplaced();
            };
            mocks.upgradeResultFor = empty;
            await press();
            expect(rows().textContent).not.toContain('player1 gear');
            expect(ui._upgradeResultsData).toBeNull();
        });
    });
});

describe('Upgrade rows when one slot is replaced by an import', () => {
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const rows = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const note = () => ui.panel.querySelector('#mwi-csim-analysis-note');
    const party = () => ({
        player1: { hrid: 'player1', equipment: {} },
        player2: { hrid: 'player2', equipment: {} },
    });
    const replaced = (hrid, wasSelf) => mocks.editorOptions.onPlayerReplaced(hrid, wasSelf);

    beforeEach(async () => {
        mocks.store.clear();
        mocks.characterId = 'char1';
        mocks.characterName = 'Me';
        mocks.editedDTOs = party();
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Me', player2: 'Partner' };
        ui.buildPanel();
        await settle();
        selectZone();
        ui._populateUpgradePlayerSelector();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        ui.destroy();
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.playerNames = null;
        mocks.characterName = undefined;
        mocks.onRun = null;
        mocks.upgradeResultFor = null;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        mocks.store.clear();
    });
    const analyzeIndex = async (index, label) => {
        ui.panel.querySelector('#mwi-csim-upgrade-player').value = String(index);
        mocks.upgradeResult = {
            baseline: BASELINE,
            results: [row(label)],
            food: null,
            context: { gameData: {} },
        };
        await ui._onUpgradeAnalyze();
        await settle();
    };

    test('the live character slot replaced: the rows of their analysis go', async () => {
        await analyzeIndex(0, 'My gear');
        expect(rows().textContent).toContain('My gear');
        replaced('player1', true);
        expect(rows().textContent).not.toContain('My gear');
        expect(ui._upgradeResultsData).toBeNull();
    });

    test('the live character slot replaced: a partner analysis goes too, the owner roster is gone', async () => {
        await analyzeIndex(1, 'Partner gear');
        replaced('player1', true);
        expect(rows().textContent).not.toContain('Partner gear');
    });

    test('the analyzed partner slot replaced: the rows belong to someone gone, and go', async () => {
        await analyzeIndex(1, 'Partner gear');
        replaced('player2', false);
        expect(rows().textContent).not.toContain('Partner gear');
    });

    test('an All players view with the replaced slot among its sections goes whole', async () => {
        await analyzeIndex(0, 'My gear');
        ui._allPlayersRun = {
            entries: [
                { hrid: 'player1', results: ui._upgradeResultsData },
                { hrid: 'player2', results: null },
            ],
            active: 'player1',
        };
        replaced('player2', false);
        expect(ui._allPlayersRun).toBeNull();
        expect(rows().textContent).not.toContain('My gear');
    });

    test('another partner replaced: rows stay under the stale banner', async () => {
        await analyzeIndex(0, 'My gear');
        mocks.editedDTOs = { ...party(), player2: { hrid: 'player2', equipment: { '/item_locations/body': {} } } };
        replaced('player2', false);
        ui._refreshAnalysisNote();
        expect(rows().textContent).toContain('My gear');
        expect(note().style.display).toBe('block');
    });

    test('a run in progress is only told when the live character slot went', async () => {
        await analyzeIndex(0, 'My gear');
        ui._upgradeRunning = true;
        const gen = ui._rosterSwapGen || 0;
        replaced('player2', false);
        expect(ui._rosterSwapGen || 0).toBe(gen);
        replaced('player1', true);
        expect(ui._rosterSwapGen).toBe(gen + 1);
        ui._upgradeRunning = false;
    });
});

describe('Stop or failure after the roster changed, and a slot replaced under a running run', () => {
    const KEY = 'combatExport:combatSimUpgradeResults_char1';
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const rows = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const party = () => ({
        player1: { hrid: 'player1', equipment: {} },
        player2: { hrid: 'player2', equipment: {} },
    });
    const result = (label) => ({ baseline: BASELINE, results: label ? [row(label)] : [], food: null, context: {} });
    const run = async (index, label) => {
        ui.panel.querySelector('#mwi-csim-upgrade-player').value = String(index);
        mocks.upgradeResult = result(label);
        await ui._onUpgradeAnalyze();
        await settle();
    };

    beforeEach(async () => {
        mocks.store.clear();
        mocks.characterId = 'char1';
        mocks.characterName = 'Me';
        const { default: config } = await import('../../core/config.js');
        vi.spyOn(config, 'getSetting').mockImplementation((key, fallback = false) =>
            key === 'combatSim_rememberUpgradeResults' ? true : fallback
        );
        mocks.editedDTOs = party();
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Me', player2: 'Partner' };
        ui.buildPanel();
        await settle();
        selectZone();
        ui._populateUpgradePlayerSelector();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        ui.destroy();
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.playerNames = null;
        mocks.characterName = undefined;
        mocks.onRun = null;
        mocks.upgradeResultFor = null;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        mocks.store.clear();
    });

    test('a run that throws after a profile was opened does not bring the old table back', async () => {
        await run(0, 'Live gear');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.onRun = () => {
            mocks.editedDTOs = { player1: { hrid: 'player1', equipment: { '/item_locations/body': {} } } };
            mocks.editorSelfHrid = null;
            mocks.editorOptions.onScenarioReplaced();
            throw new Error('sim blew up');
        };
        await run(0, 'Never');
        expect(rows().textContent).not.toContain('Live gear');
        expect(ui._upgradeResultsData).toBeNull();
    });

    test('a run that throws after the own slot was replaced does not bring the old table back', async () => {
        await run(0, 'Live gear');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.onRun = () => {
            mocks.editorOptions.onPlayerReplaced('player1', true);
            throw new Error('sim blew up');
        };
        await run(0, 'Never');
        expect(rows().textContent).not.toContain('Live gear');
    });

    test('a Stop after the own slot was replaced does not bring the old table back', async () => {
        await run(0, 'Live gear');
        mocks.onRun = () => {
            ui._upgradeAborted = true;
            // The editor no longer holds the live character
            mocks.editorSelfHrid = null;
            mocks.editorOptions.onPlayerReplaced('player1', true);
        };
        await run(0, null);
        expect(rows().textContent).not.toContain('Live gear');
    });

    test('the partner slot a running run measures is replaced: its table is not drawn, the saved record names who it was', async () => {
        mocks.onRun = () => mocks.editorOptions.onPlayerReplaced('player2', false);
        await run(1, 'Partner gear');
        // Not drawn live: the owner's roster is back in place, so the saved record is read back, labeled as remembered
        expect(ui._restoredUpgradeAt).not.toBeNull();
        expect(ui._restoredUpgradeMeta.characterName).toBe('Partner');
        const saved = mocks.store.get(KEY);
        expect(saved.characterName).toBe('Partner');
        expect(saved.data.ranFor.hrid).toBe('player2');
    });

    test('the slot the held table was measured for is replaced during a stopped run: it is not put back', async () => {
        await run(1, 'Partner gear');
        expect(rows().textContent).toContain('Partner gear');
        mocks.onRun = () => {
            ui._upgradeAborted = true;
            // Not the slot this run measures (player1), not the live character's: only the held table's
            mocks.editorOptions.onPlayerReplaced('player2', false);
        };
        await run(0, null);
        expect(rows().textContent).not.toContain('Partner gear');
        expect(ui._upgradeResultsData).toBeNull();
    });

    test('the held slot replaced during a stopped run: back on the owner roster the saved record shows again', async () => {
        // The first run is the owner's, so it is also what is saved
        await run(1, 'Partner gear');
        mocks.onRun = () => {
            ui._upgradeAborted = true;
            mocks.editorOptions.onPlayerReplaced('player2', false);
        };
        await run(0, null);
        expect(rows().textContent).toBe('');
        mocks.onRun = null;
        mocks.editorOptions.onRosterReloaded();
        await settle();
        expect(rows().textContent).toContain('Showing results remembered');
        expect(rows().textContent).toContain('Partner gear');
    });

    test('a different slot replaced during a stopped run: the held table still comes back', async () => {
        await run(0, 'My gear');
        mocks.onRun = () => {
            ui._upgradeAborted = true;
            mocks.editorOptions.onPlayerReplaced('player2', false);
        };
        await run(0, null);
        expect(rows().textContent).toContain('My gear');
    });

    test('another partner slot replaced under a running run leaves its table alone', async () => {
        mocks.onRun = () => mocks.editorOptions.onPlayerReplaced('player2', false);
        await run(0, 'My gear');
        expect(rows().textContent).toContain('My gear');
    });

    test('any slot replaced under a running All players run keeps its tables off the screen', async () => {
        mocks.upgradeResultFor = ({ playerDTOs, playerIndex }) => ({
            baseline: BASELINE,
            results: [row(`${playerDTOs[playerIndex].hrid} gear`)],
            candidateCount: 1,
            food: null,
            context: { playerHrid: playerDTOs[playerIndex].hrid, playerIndex, playerDTOs },
        });
        const select = ui.panel.querySelector('#mwi-csim-upgrade-player');
        select.value = 'all';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        mocks.onRun = () => mocks.editorOptions.onPlayerReplaced('player2', false);
        await ui._onUpgradeAnalyze();
        await settle();
        expect(rows().textContent).not.toContain('player1 gear');
        expect(ui._allPlayersRun).toBeNull();
    });

    test('Clear leaves the footer alone when another tab is showing or something else is running', async () => {
        mocks.store.set(KEY, {
            data: { baseline: BASELINE, results: [row('Older gear')], ranFor: { hrid: 'player1', name: 'Me' } },
            savedAt: 5,
            characterName: 'Me',
            ownerId: 'char1',
        });
        ui.destroy();
        ui.buildPanel();
        await settle();
        for (const job of mocks.bgJobs.splice(0)) await job();
        await settle();
        const btn = () => ui.panel.querySelector('[data-clear-remembered-upgrade]');
        expect(btn()).not.toBeNull();
        ui._switchTab('configure');
        ui._setStatus('Simulating the zone');
        btn().click();
        await settle();
        expect(ui.panel.querySelector('#mwi-csim-status').textContent).toBe('Simulating the zone');
    });
});

/**
 * #548: an interrupted analysis is offered for resume, through the panel's own Analyze path and its Resume button.
 * The worst outcome is a resumed table built on other inputs shown as current, so every changed input refuses.
 */
describe('resuming an interrupted upgrade analysis', () => {
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const CP_KEY = 'combatExport:combatSimUpgradeCheckpoint_char1';
    const me = { hrid: 'player1', name: 'Me', equipment: { '/item_locations/body': { itemHrid: '/items/a' } } };
    const banner = () => ui.panel.querySelector('#mwi-csim-upgrade-checkpoint');
    const button = (action) => ui.panel.querySelector(`[data-checkpoint-action="${action}"]`);
    const candidates = ['First', 'Second', 'Third'].map((d) => ({ description: d, slot: '/equipment_types/body' }));

    /** The advisor's side of a run: hooks fired as a real run fires them, stopping after `upTo` rows */
    function advisorRun({ upTo, stop = false, resumedRows } = {}) {
        mocks.onRun = (params, _progress, options) => {
            const cp = options.checkpoint;
            const saved = cp?.resume?.rows || [];
            cp?.onStart?.({
                seed: cp.resume?.seed ?? 77,
                priceEntries: cp.resume?.priceEntries ?? [['drop|/items/a', { unitValue: 3 }]],
                candidates,
                candidateKeys: candidates.map((c) => c.description),
                rows: saved,
                firstPassMs: 0,
            });
            cp?.onBaseline?.('base-digest');
            for (let i = saved.length; i < upTo; i++) cp?.onRow?.(i, row(candidates[i].description), i * 100);
            if (stop) ui._upgradeAborted = true;
        };
        mocks.upgradeResult = {
            baseline: BASELINE,
            results: candidates.slice(0, upTo).map((c) => row(c.description)),
            food: null,
            candidateCount: 3,
            ...(resumedRows ? { resumedRows } : {}),
            context: { gameData: {} },
        };
    }

    async function openPanel() {
        ui.buildPanel();
        await settle();
        selectZone();
        mocks.editedDTOs = { player1: structuredClone(me) };
        mocks.editorSelfHrid = 'player1';
    }

    async function stoppedRun() {
        await openPanel();
        advisorRun({ upTo: 2, stop: true });
        await ui._onUpgradeAnalyze();
        await settle();
    }

    afterEach(() => {
        ui.destroy();
        mocks.onRun = null;
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.upgradeResult = { baseline: null, results: [], food: null };
        mocks.store.clear();
    });

    test('Stop keeps what was measured and offers it back with Resume', async () => {
        await stoppedRun();
        const saved = mocks.store.get(CP_KEY);
        expect(saved.rows.map(([i]) => i)).toEqual([0, 1]);
        expect(saved.seed).toBe(77);
        expect(banner().textContent).toContain('2 of 3 upgrades measured');
        expect(button('resume')).not.toBeNull();
    });

    test('the Resume line counts the rows a resume takes over, and says the combat levels run again', async () => {
        await openPanel();
        candidates[1].type = 'combat_level';
        try {
            advisorRun({ upTo: 2, stop: true });
            await ui._onUpgradeAnalyze();
            await settle();
        } finally {
            delete candidates[1].type;
        }
        expect(banner().textContent).toContain('1 of 3 upgrades measured');
        expect(banner().textContent).toContain('and the 1 finished combat level again.');
    });

    test('close-call rounds have a bar and a count of their own', async () => {
        await openPanel();
        advisorRun({ upTo: 3 });
        const fill = () => ui.panel.querySelector('#mwi-csim-upgrade-progress-fill').style.width;
        const count = () => ui.panel.querySelector('#mwi-csim-upgrade-progress-text').textContent;
        const seen = [];
        const at = (progress, payload) => {
            progress({ description: 'x', remainingMs: 5000, ...payload });
            seen.push([fill(), count().split(' ·')[0]]);
        };
        const run = mocks.onRun;
        mocks.onRun = (...args) => {
            run(...args);
            const send = (payload) => at(args[1], payload);
            send({ current: 4, total: 4 });
            send({ current: 4, total: 8, round: { current: 0, total: 4, multiplier: 2 } });
            send({ current: 7, total: 8, round: { current: 3, total: 4, multiplier: 2 } });
            send({ current: 8, total: 11, round: { current: 0, total: 3, multiplier: 4 } });
            send({ current: 9, total: 11 });
        };
        await ui._onUpgradeAnalyze();
        expect(seen).toEqual([
            ['100%', '4 / 4'],
            ['0%', 'close calls to 2× hours: 0 / 4'],
            ['75%', 'close calls to 2× hours: 3 / 4'],
            ['0%', 'close calls to 4× hours: 0 / 3'],
            ['82%', '9 / 11'],
        ]);
    });

    test('Resume runs the same analysis with the saved rows, then clears the checkpoint', async () => {
        await stoppedRun();
        let handed = null;
        advisorRun({ upTo: 3, resumedRows: 2 });
        const run = mocks.onRun;
        mocks.onRun = (...args) => {
            handed = args[2].checkpoint.resume;
            run(...args);
        };
        button('resume').click();
        await settle();
        expect(handed).toMatchObject({ seed: 77, baselineDigest: 'base-digest' });
        expect(handed.rows.map(([i]) => i)).toEqual([0, 1]);
        expect(mocks.store.get(CP_KEY)).toMatchObject({ cleared: true });
        expect(ui._upgradeResultsData.pricesAsOf).toBeGreaterThan(0);
        expect(banner().textContent).toContain('Resumed analysis');
        expect(ui.panel.querySelector('#mwi-csim-status').textContent).toContain('2 came from the interrupted run');
    });

    test('a changed build refuses: nothing runs, the reason is named, Discard forgets it', async () => {
        await stoppedRun();
        const runs = mocks.upgradeRuns;
        mocks.editedDTOs = {
            player1: { ...structuredClone(me), equipment: { '/item_locations/body': { itemHrid: '/items/b' } } },
        };
        button('resume').click();
        await settle();
        expect(mocks.upgradeRuns).toBe(runs);
        expect(banner().textContent).toContain("Can't resume");
        expect(banner().textContent).toContain('equipment');
        // Said once, on the line: the status does not repeat it
        expect(ui.panel.querySelector('#mwi-csim-status').textContent).not.toContain('equipment');
        button('discard').click();
        await settle();
        expect(mocks.store.get(CP_KEY)).toMatchObject({ cleared: true });
        expect(banner().style.display).toBe('none');
    });

    test('a refused build put back resumes after all', async () => {
        await stoppedRun();
        const runs = mocks.upgradeRuns;
        mocks.editedDTOs = {
            player1: { ...structuredClone(me), equipment: { '/item_locations/body': { itemHrid: '/items/b' } } },
        };
        button('resume').click();
        await settle();
        expect(mocks.upgradeRuns).toBe(runs);
        mocks.editedDTOs = { player1: structuredClone(me) };
        advisorRun({ upTo: 3, resumedRows: 2 });
        button('resume').click();
        await settle();
        expect(mocks.upgradeRuns).toBe(runs + 1);
        expect(mocks.store.get(CP_KEY)).toMatchObject({ cleared: true });
    });

    test('a resume with no saved row yet still says its prices are the old ones', async () => {
        await openPanel();
        advisorRun({ upTo: 0, stop: true });
        await ui._onUpgradeAnalyze();
        await settle();
        expect(banner().textContent).toContain('0 of 3 upgrades measured');
        advisorRun({ upTo: 3 });
        button('resume').click();
        await settle();
        expect(ui._upgradeResultsData.pricesAsOf).toBeGreaterThan(0);
    });

    test("Discard on a stale line leaves another tab's newer run alone", async () => {
        await stoppedRun();
        const theirs = { ...mocks.store.get(CP_KEY), runId: 'other-tab-run' };
        mocks.store.set(CP_KEY, theirs);
        button('discard').click();
        await settle();
        expect(mocks.store.get(CP_KEY).runId).toBe('other-tab-run');
        expect(mocks.store.get(CP_KEY).cleared).toBeUndefined();
    });

    test('Resume goes back to the zone and tier the interrupted run was in', async () => {
        await stoppedRun();
        const { zoneHrid, difficultyTier } = mocks.store.get(CP_KEY).summary;
        const zone = ui.panel.querySelector('#mwi-csim-zone');
        const tier = ui.panel.querySelector('#mwi-csim-tier');
        const runs = mocks.upgradeRuns;
        zone.innerHTML += '<option value="/zones/b">B</option>';
        zone.value = '/zones/b';
        tier.value = '3';
        advisorRun({ upTo: 3, resumedRows: 2 });
        button('resume').click();
        await settle();
        expect(zone.value).toBe(zoneHrid);
        expect(Number(tier.value)).toBe(difficultyTier);
        expect(mocks.upgradeRuns).toBe(runs + 1);
        expect(banner().textContent).not.toContain('changed');
    });

    test('a zone that is no longer offered still refuses', async () => {
        await stoppedRun();
        const runs = mocks.upgradeRuns;
        const zone = ui.panel.querySelector('#mwi-csim-zone');
        zone.innerHTML = '<option value="/zones/b">B</option>';
        zone.value = '/zones/b';
        button('resume').click();
        await settle();
        expect(mocks.upgradeRuns).toBe(runs);
        expect(banner().textContent).toContain('zone');
    });

    test('the advisor refusing the saved rows shows nothing of them and says why', async () => {
        await stoppedRun();
        mocks.onRun = null;
        mocks.upgradeResult = { baseline: null, results: [], resumeRejected: 'baseline' };
        button('resume').click();
        await settle();
        expect(ui._upgradeResultsData?.resumedRows).toBeUndefined();
        expect(banner().textContent).toContain('the simulation itself');
        expect(button('resume')).toBeNull();
    });

    test('a fresh Analyze replaces the saved run; finishing clears it', async () => {
        await stoppedRun();
        advisorRun({ upTo: 3 });
        await ui._onUpgradeAnalyze();
        await settle();
        expect(mocks.store.get(CP_KEY)).toMatchObject({ cleared: true });
        expect(banner().style.display).toBe('none');
    });

    test("another player's roster is never checkpointed", async () => {
        await openPanel();
        mocks.editorSelfHrid = null;
        advisorRun({ upTo: 2, stop: true });
        let hooks = 'unset';
        const run = mocks.onRun;
        mocks.onRun = (...args) => {
            hooks = args[2].checkpoint;
            run(...args);
        };
        await ui._onUpgradeAnalyze();
        await settle();
        expect(hooks).toBeNull();
        expect(mocks.store.has(CP_KEY)).toBe(false);
    });

    test('after a reload the saved run is offered once the panel opens', async () => {
        await stoppedRun();
        ui.destroy();
        ui.buildPanel();
        await settle();
        for (const job of mocks.bgJobs.splice(0)) await job();
        await settle();
        expect(banner().textContent).toContain('2 of 3 upgrades measured');
    });
});
