/** @vitest-environment happy-dom */

/**
 * Combat Sim panel: the Upgrade tab's two budget baskets (#545). The mocks are the ones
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

const { candidateKey } = await import('./upgrade-advisor.js');
const { default: storage } = await import('../../core/storage.js');

/**
 * Two budget baskets per character (#545): slot A and slot B on one amount and axis, each with its own pins and
 * exclusions, its own "Confirm together" and its own saved figures, compared side by side.
 *
 * Storage: basket A stays in `combatSimBudgetConstraints` in the shape it always had, so an older build reads and
 * writes it unchanged; everything new is in `combatSimBudgetBaskets`. The worst failure is losing a basket or filing
 * one under the wrong character; a stale "saved ... changed since" line is the mild one.
 */
describe('budget baskets A and B (#545)', () => {
    const KEY_A = (id = 'char1') => `settings:combatSimBudgetConstraints_${id}`;
    const KEY_B = (id = 'char1') => `settings:combatSimBudgetBaskets_${id}`;
    const BASE = { ...BASELINE, costPerHour: 1000 };
    const contextFor = (baseline = BASE) => ({
        gameData: {},
        playerDTOs: [{ hrid: 'player1', equipment: {} }],
        playerIndex: 0,
        playerHrid: 'player1',
        zoneHrid: '/actions/combat/fly',
        difficultyTier: 0,
        hours: 1,
        communityBuffs: {},
        seed: 7,
        precision: null,
        baselineResult: {},
        baseline,
    });
    /** A drink swap: no one-time cost, a running cost of 85K/hr more than the baseline's */
    const coffee = () => {
        const r = row('Super Stamina Coffee', { cost: 0, type: 'drink', profitGain: 40 });
        r.candidate.upgradeHrid = '/items/super_stamina_coffee';
        r.metrics.costPerHour = BASE.costPerHour + 85_000;
        return r;
    };
    /** Two different purchases that share a name: a ring and a back piece both called "Twin" */
    const twin = (slot, cost, profitGain) => {
        const r = row('Twin', { slot, cost, profitGain });
        r.candidate.upgradeHrid = `/items/twin_${slot.split('/').pop()}`;
        return r;
    };
    const analysis = ({ withCoffee = false, id = 'an-1', extra = [] } = {}) => ({
        analysisId: id,
        baseline: BASE,
        results: [
            row('Ring', { slot: '/equipment_types/ring', cost: 100, profitGain: 50 }),
            row('Amulet', { slot: '/equipment_types/amulet', cost: 200, profitGain: 30 }),
            row('Cape', { slot: '/equipment_types/back', cost: 400, profitGain: 5 }),
            ...(withCoffee ? [coffee()] : []),
            ...extra,
        ],
        food: null,
        context: contextFor(),
    });
    const container = () => ui.panel.querySelector('#mwi-csim-upgrade-results');
    const budgetText = () => container().querySelector('#mwi-csim-upgrade-budget').textContent;
    const compare = () => container().querySelector('[data-budget-compare]');
    const compareRow = (slot) => container().querySelector(`[data-budget-compare-row="${slot}"]`);
    const diffLine = () => container().querySelector('[data-budget-compare-diff]').textContent.replace(/\s+/g, ' ');
    const tab = (slot) => container().querySelector(`[data-budget-basket="${slot}"]`);
    const idOf = (description, data = analysis()) =>
        candidateKey(data.results.find((r) => r.candidate.description === description));
    const picks = () => ui._lastBudgetPlan.picks.map((p) => p.candidate.description);
    const planOf = (slot) => ui._lastBudgetPlans[slot].picks.map((p) => p.candidate.description);
    // Through the rendered buttons, as a player presses them
    const click = (act, description) =>
        [...container().querySelectorAll(`[data-budget-act="${act}"]`)]
            .find((b) => b.getAttribute('data-budget-label') === description)
            .click();
    const clickId = (act, id) =>
        [...container().querySelectorAll(`[data-budget-act="${act}"]`)]
            .find((b) => b.getAttribute('data-budget-id') === id)
            .click();
    const addButton = () => container().querySelector('[data-budget-add-basket]');
    const openTab = (slot) => {
        if (!tab(slot)) addButton().click();
        tab(slot).click();
    };
    /** The second basket opened through its button, with A open again beside it */
    const secondBasket = () => {
        openTab('B');
        openTab('A');
    };
    const confirmOpen = () => container().querySelector('#mwi-csim-budget-confirm').click();
    const settle = async () => {
        for (let i = 0; i < 12; i++) await Promise.resolve();
    };
    /** A fresh panel, as after a reload: the amount and axis are set again, the stored keys are read */
    const rebuild = async () => {
        ui.destroy();
        ui.buildPanel();
        ui._upgradePlanMetric = 'profit';
        ui._upgradeBudget = 500;
        ui._upgradeBudgetText = '500';
        await settle();
    };
    const done = (profit = 1080, extra = {}) => ({
        ok: true,
        metrics: { dps: 100, xpPerHour: 1000, profitPerHour: profit, deathsPerHour: 0, encountersPerHour: 10 },
        deltas: {},
        economics: { profitGainPerHour: profit - 1000 },
        noise: {},
        totalCost: 300,
        ...extra,
    });

    beforeEach(async () => {
        mocks.characterId = 'char1';
        mocks.onConfirm = null;
        mocks.confirmResult = done();
        mocks.unreadable = false;
        ui.buildPanel();
        ui._upgradePlanMetric = 'profit';
        ui._upgradeBudget = 500;
        ui._upgradeBudgetText = '500';
        // The startup read of both keys lands; until it has, the tabs are disabled
        await settle();
    });

    afterEach(() => {
        ui._upgradeBudget = 0;
        ui._upgradeBudgetText = '';
        mocks.characterId = 'char1';
        mocks.unreadable = false;
        vi.restoreAllMocks();
        ui.destroy();
    });

    test('switching tabs keeps each basket its own pins, and each key holds its own basket', async () => {
        ui._renderUpgradeResults(analysis());
        click('pin', 'Cape');
        expect(picks()).toContain('Cape');

        openTab('B');
        expect(ui._activeBasket()).toBe('B');
        // B starts from the automatic plan: A's pin is not B's
        expect(picks()).not.toContain('Cape');
        click('exclude', 'Ring');
        click('pin', 'Amulet');

        openTab('A');
        expect(picks()).toContain('Cape');
        expect(planOf('B')).not.toContain('Ring');
        await settle();

        // Basket A, in exactly the shape an older build reads and writes
        expect(mocks.store.get(KEY_A())).toEqual({
            pins: [[idOf('Cape'), 'Cape']],
            excludes: [],
            budgetText: '500',
            metric: 'profit',
        });
        const stored = mocks.store.get(KEY_B());
        expect(stored.v).toBe(1);
        expect(stored.active).toBe('A');
        expect(stored.B).toEqual({ pins: [[idOf('Amulet'), 'Amulet']], excludes: [[idOf('Ring'), 'Ring']] });
    });

    test('a replan with basket B open still files basket A under the old key, never B', async () => {
        ui._renderUpgradeResults(analysis());
        openTab('B');
        click('pin', 'Cape');
        container().querySelector('#mwi-csim-budget-input').value = '600';
        container().querySelector('#mwi-csim-budget-plan').click();
        await settle();

        expect(mocks.store.get(KEY_A())).toEqual({ pins: [], excludes: [], budgetText: '600', metric: 'profit' });
        expect(mocks.store.get(KEY_B()).B.pins).toEqual([[idOf('Cape'), 'Cape']]);
    });

    test('an excluded candidate never comes back into its basket, whatever the amount; the other basket may buy it', () => {
        ui._renderUpgradeResults(analysis());
        openTab('B');
        click('exclude', 'Ring');
        for (const amount of ['1000', '100', '5b']) {
            container().querySelector('#mwi-csim-budget-input').value = amount;
            container().querySelector('#mwi-csim-budget-plan').click();
            expect(planOf('B')).not.toContain('Ring');
        }
        expect(planOf('A')).toContain('Ring');
    });

    test('Clear all empties only the open basket', () => {
        ui._renderUpgradeResults(analysis());
        click('pin', 'Cape');
        openTab('B');
        click('pin', 'Amulet');
        container().querySelector('[data-budget-clear-all]').click();

        expect(ui._budgetConstraints('B').pins.size).toBe(0);
        expect([...ui._budgetConstraints('A').pins.keys()]).toEqual([idOf('Cape')]);
    });

    test('renaming changes the label only: pins and saved figures stay, and the name is escaped', async () => {
        ui._renderUpgradeResults(analysis());
        click('pin', 'Cape');
        secondBasket();
        const savedBefore = ui._basketMeta().saved.A;
        expect(savedBefore).toBeTruthy();

        container().querySelector('[data-budget-rename="A"]').click();
        const field = container().querySelector('[data-budget-name-input="A"]');
        field.value = '<b>Safe</b> build';
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        await settle();

        expect(tab('A').textContent).toContain('A: <b>Safe</b> build');
        expect(tab('A').querySelector('b')).toBeNull();
        expect([...ui._budgetConstraints('A').pins.keys()]).toEqual([idOf('Cape')]);
        expect(ui._basketMeta().saved.A).toEqual(savedBefore);
        expect(mocks.store.get(KEY_B()).names.A).toBe('<b>Safe</b> build');
        // An empty name goes back to the default label
        container().querySelector('[data-budget-rename="A"]').click();
        container().querySelector('[data-budget-name-input="A"]').value = '   ';
        container()
            .querySelector('[data-budget-name-input="A"]')
            .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        expect(tab('A').textContent).toContain('A: Basket A');
    });

    test('editing basket A drops only A’s confirmation; a new analysis drops both', async () => {
        const data = analysis();
        ui._renderUpgradeResults(data);
        confirmOpen();
        await settle();
        openTab('B');
        confirmOpen();
        await settle();
        expect(ui._budgetConfirmSlots().A.status).toBe('done');
        expect(ui._budgetConfirmSlots().B.status).toBe('done');
        expect(compareRow('A').querySelector('[data-budget-together="A"]')).toBeTruthy();

        openTab('A');
        click('exclude', 'Amulet');
        expect(ui._budgetConfirmSlots().A.status).toBe('idle');
        expect(ui._budgetConfirmSlots().B.status).toBe('done');
        expect(compareRow('B').querySelector('[data-budget-together="B"]')).toBeTruthy();
        expect(compareRow('A').textContent).toContain('not confirmed');

        ui._renderUpgradeResults(analysis({ id: 'an-2' }));
        expect(ui._budgetConfirmSlots().B?.status ?? 'idle').toBe('idle');
        expect(compareRow('B').querySelector('[data-budget-together="B"]')).toBeNull();
    });

    test('one confirmation at a time, and a late one for a basket edited meanwhile is discarded', async () => {
        let land;
        mocks.confirmResult = new Promise((resolve) => (land = resolve));
        let calls = 0;
        mocks.onConfirm = () => calls++;
        ui._renderUpgradeResults(analysis());
        secondBasket();
        confirmOpen();
        expect(ui._budgetConfirmRunning()).toBe(true);

        // Confirm B from the comparison waits
        container().querySelector('[data-budget-confirm-slot="B"]').click();
        expect(calls).toBe(1);
        expect(ui.panel.textContent).toContain('Another run is going');

        click('exclude', 'Amulet');
        land(done());
        await settle();

        expect(ui._budgetConfirmSlots().A.status).toBe('idle');
        expect(ui._budgetConfirmRunning()).toBe(false);
        expect(ui._basketMeta().saved.A.together).toBeNull();
    });

    test('the compare sum of estimates counts the ability order each basket total counts (#1290)', () => {
        ui._renderUpgradeResults(analysis());
        openTab('B');
        click('exclude', 'Ring');
        openTab('A');
        // An order that rides along with the plan holding the Ring (basket A), as its open view adds it
        vi.spyOn(ui, '_planAbilityOrder').mockImplementation((plan) => ({
            html: '',
            gain: plan.picks.some((pick) => pick.candidate.description === 'Ring') ? 7 : 0,
            appended: true,
        }));
        ui._renderUpgradeResults(analysis());
        const plans = ui._lastBudgetPlans;
        const format = plans.A.metric.format;
        expect(compareRow('A').textContent).toContain(format(plans.A.gainTotal + 7));
        expect(compareRow('B').textContent).toContain(format(plans.B.gainTotal));
        expect(diffLine()).toContain(`sum of estimates ${format(plans.A.gainTotal + 7 - plans.B.gainTotal)}`);
    });

    test('a character switch lets the arriving character confirm while the old run is still out (#1290)', async () => {
        let land;
        mocks.confirmResult = new Promise((resolve) => (land = resolve));
        ui._renderUpgradeResults(analysis());
        confirmOpen();
        expect(ui._budgetConfirmRunning()).toBe(true);
        // The character changes while the run is out: the panel is torn down and built for the next one
        mocks.characterId = 'char2';
        ui.destroy();
        ui.buildPanel();
        await settle();
        expect(ui._budgetConfirmRunning()).toBe(false);
        // The old run's finish touches nothing of the arriving character's
        land(done());
        await settle();
        expect(ui._budgetConfirmSlots().A ?? null).toBeNull();
        expect(ui._budgetConfirmRunning()).toBe(false);
    });

    test('both baskets confirm on one price snapshot, and A − B is shown only then', async () => {
        const seen = [];
        mocks.onConfirm = (_picks, context) => seen.push(context.priceCache);
        const data = analysis();
        ui._renderUpgradeResults(data);
        openTab('B');
        click('exclude', 'Ring');
        expect(diffLine()).toContain('sum of estimates');
        expect(diffLine()).toContain('not measured');

        mocks.confirmResult = done(1050);
        confirmOpen();
        await settle();
        expect(diffLine()).toContain('not measured');
        mocks.confirmResult = done(1080);
        container().querySelector('[data-budget-confirm-slot="A"]').click();
        await settle();

        expect(seen).toHaveLength(2);
        expect(seen[0]).toBeInstanceOf(Map);
        expect(seen[1]).toBe(seen[0]);
        // A's +80 against B's +50, from mocked runs with no time chunks to pair
        expect(diffLine()).toContain('together 30/hr profit');
        expect(diffLine()).toContain('one run each on the same seed — not tested for noise');

        // A confirmation priced on another snapshot is never subtracted from this one
        ui._budgetConfirmSlots().B.priceCache = new Map();
        ui._renderUpgradeResults(data);
        expect(diffLine()).toContain('not priced on one snapshot');
        expect(diffLine()).not.toContain('together 30');
    });

    test('with time chunks to pair, A − B says which basket is ahead, or that it is within noise', async () => {
        const chunks = (scale) =>
            Array.from({ length: 12 }, (_, i) => ({
                t: 3600e9 / 12,
                damage: { player1: (100 + (i % 3) * 7) * scale },
                xp: { player1: 50 },
                encounters: 5,
                deaths: {},
            }));
        const run = (dps, scale) =>
            done(1000, {
                metrics: { dps, xpPerHour: 1000, profitPerHour: 1000, deathsPerHour: 0, encountersPerHour: 10 },
                simResult: { encounters: 60, deaths: {}, timeChunks: chunks(scale) },
            });
        ui._upgradePlanMetric = 'dps';
        const data = analysis();
        data.results.forEach((r, i) => (r.metrics.dps = 110 - i * 3));
        ui._renderUpgradeResults(data);
        mocks.confirmResult = run(110, 1.1);
        confirmOpen();
        await settle();
        openTab('B');
        click('exclude', 'Ring');
        mocks.confirmResult = run(100, 1);
        confirmOpen();
        await settle();
        expect(diffLine()).toContain('(A ahead)');

        // The same basket twice: the same run, no difference
        click('include', 'Ring');
        mocks.confirmResult = run(110, 1.1);
        confirmOpen();
        await settle();
        expect(diffLine()).toContain('(within noise)');
        ui._upgradePlanMetric = 'profit';
    });

    test('on the Score axis the comparison invents no confirmed score', async () => {
        ui._upgradePlanMetric = 'score';
        ui._renderUpgradeResults(analysis());
        secondBasket();
        confirmOpen();
        await settle();
        expect(compareRow('A').textContent).toContain('no confirmed score');
        expect(diffLine()).toContain('not compared on Score');
        ui._upgradePlanMetric = 'profit';
    });

    test('a pinned option that was ruled out early says so in the plan', () => {
        const loser = row('Loser', { slot: '/equipment_types/legs', cost: 50, profitGain: -20 });
        loser.stoppedEarly = { hours: 6 };
        ui._renderUpgradeResults(analysis({ extra: [loser] }));
        const marks = () => container().querySelectorAll('#mwi-csim-upgrade-budget [data-stopped-early]').length;
        expect(marks()).toBe(0);
        click('pin', 'Loser');
        expect(picks()).toContain('Loser');
        expect(marks()).toBe(1);
    });

    test('a drink pick shows its upkeep apart from the one-time cost and the budget left', () => {
        ui._renderUpgradeResults(analysis({ withCoffee: true }));
        secondBasket();
        expect(picks()).toContain('Super Stamina Coffee');
        const pickLine = [...container().querySelectorAll('[data-budget-upkeep]')].map((n) => n.textContent);
        expect(pickLine.join(' ')).toContain('upkeep +85.0K/hr');
        expect(container().querySelector('[data-budget-upkeep-total]').textContent).toContain('+85.0K/hr');
        // Ring + Amulet + the coffee: 300 one-time, 200 left; the coffee's upkeep is not taken from either
        const cells = [...compareRow('A').querySelectorAll('td')].map((td) => td.textContent.trim());
        expect(cells[1]).toBe('300');
        expect(cells[2]).toBe('200');
        expect(cells[3]).toBe('+85.0K/hr');
        expect(budgetText()).toContain('300 of 500');
    });

    test('an upkeep with an unpriced running cost is marked, never shown as complete', async () => {
        // On EXP/hr a row whose extra coffee nothing prices is still planned (only Profit and Score leave it out),
        // and its upkeep counts that coffee as free
        ui._upgradePlanMetric = 'xp';
        const unpricedCoffee = () => {
            const r = coffee();
            r.metrics.xpPerHour = 1200;
            r.costUnpriced = ['Mystery Coffee'];
            return r;
        };
        ui._renderUpgradeResults(analysis({ extra: [unpricedCoffee()] }));
        secondBasket();
        expect(picks()).toContain('Super Stamina Coffee');
        const pickChip = container().querySelector('[data-budget-upkeep][data-budget-upkeep-partial]');
        expect(pickChip?.textContent).toContain('≥ +85.0K/hr');
        expect(pickChip.getAttribute('title')).toContain('Mystery Coffee');
        const total = container().querySelector('[data-budget-upkeep-total]');
        expect(total.hasAttribute('data-budget-upkeep-partial')).toBe(true);
        expect(total.textContent).toContain('≥ +85.0K/hr');
        // The comparison marks it for both baskets, the open one and the one that is not
        expect(compareRow('A').querySelector('[data-budget-compare-upkeep-partial="A"]')?.textContent).toBe(
            '≥ +85.0K/hr'
        );
        openTab('B');
        expect(compareRow('A').querySelector('[data-budget-compare-upkeep-partial="A"]')).toBeTruthy();
        expect(compareRow('B').querySelector('[data-budget-compare-upkeep-partial="B"]')).toBeTruthy();

        // A confirmed basket whose run left the coffee unpriced: its upkeep note is marked too
        openTab('A');
        mocks.confirmResult = done(1080, {
            metrics: { ...done().metrics, xpPerHour: 1200, costPerHour: BASE.costPerHour + 85_000 },
            costUnpriced: ['Mystery Coffee'],
        });
        confirmOpen();
        await settle();
        const together = compareRow('A').querySelector('[data-budget-upkeep-partial]');
        expect(together?.textContent).toContain('≥ +85.0K/hr');
    });

    test('an unpriced coffee with no priced upkeep change is marked, not shown as 0 or left out', () => {
        // The usual shape: the coffee is the only new running cost, nothing prices it, so the priced change is 0
        ui._upgradePlanMetric = 'xp';
        const r = coffee();
        r.metrics.xpPerHour = 1200;
        r.metrics.costPerHour = BASE.costPerHour;
        r.costUnpriced = ['Mystery Coffee'];
        ui._renderUpgradeResults(analysis({ extra: [r] }));
        secondBasket();
        expect(picks()).toContain('Super Stamina Coffee');
        expect(container().querySelector('[data-budget-upkeep][data-budget-upkeep-partial]')?.textContent).toContain(
            '≥ +0/hr'
        );
        expect(container().querySelector('[data-budget-upkeep-total]')?.textContent).toContain('≥ +0/hr');
        expect(compareRow('A').querySelector('[data-budget-compare-upkeep-partial="A"]')?.textContent).toBe('≥ +0/hr');
    });

    test('an unpriced drink given up makes the upkeep approximate, not a floor', () => {
        ui._upgradePlanMetric = 'xp';
        const r = coffee();
        r.metrics.xpPerHour = 1200;
        r.metrics.costPerHour = BASE.costPerHour + 85_000;
        r.costUnpriced = ['Old Tea'];
        r.costUnpricedBaseline = ['Old Tea'];
        ui._renderUpgradeResults(analysis({ extra: [r] }));
        secondBasket();
        const cell = compareRow('A').querySelector('[data-budget-compare-upkeep-partial="A"]');
        expect(cell?.textContent).toBe('~+85.0K/hr');
        expect(cell.getAttribute('title')).toContain('Old Tea given up');
    });

    test('a blocked basket shows its reason in the comparison and keeps its pins', () => {
        ui._renderUpgradeResults(
            analysis({
                extra: [twin('/equipment_types/ring', 50, 10), twin('/equipment_types/back', 60, 12)],
            })
        );
        openTab('B');
        // Over the budget: three pins worth 700 of 500
        click('pin', 'Cape');
        click('pin', 'Amulet');
        click('pin', 'Ring');
        expect(compareRow('B').querySelector('[data-budget-blocked="over-budget"]')).toBeTruthy();
        expect(compareRow('B').textContent).toContain('blocked');
        expect(ui._budgetConstraints('B').pins.size).toBe(3);
        expect(diffLine()).toContain('basket B is blocked');

        // Two pieces for one slot: same-named candidates, told apart by id
        container().querySelector('[data-budget-clear-all]').click();
        const data = ui._upgradeResultsData;
        const ringTwin = candidateKey(data.results.find((r) => r.candidate.upgradeHrid === '/items/twin_ring'));
        const backTwin = candidateKey(data.results.find((r) => r.candidate.upgradeHrid === '/items/twin_back'));
        expect(ringTwin).not.toBe(backTwin);
        clickId('pin', ringTwin);
        click('pin', 'Ring');
        expect(compareRow('B').querySelector('[data-budget-blocked="conflict"]')).toBeTruthy();
        expect(ui._budgetConstraints('B').pins.size).toBe(2);
        // Basket A is untouched and still a plan
        expect(compareRow('A').querySelector('[data-budget-blocked]')).toBeNull();
    });

    test('an unpriced pin blocks only its basket, by name', () => {
        const unpriced = row('Pricey Charm', { slot: '/equipment_types/charm', cost: 50, profitGain: 9 });
        unpriced.costUnpriced = ['/items/mystery_key'];
        ui._renderUpgradeResults(analysis({ extra: [unpriced] }));
        openTab('B');
        click('pin', 'Pricey Charm');
        expect(compareRow('B').querySelector('[data-budget-blocked="cost-unpriced"]')).toBeTruthy();
        expect(compareRow('B').textContent).toContain('Pricey Charm');
        expect(compareRow('A').querySelector('[data-budget-blocked]')).toBeNull();
    });

    test('an emptied basket and an analysis with nothing to buy are compared without a confirm button', () => {
        ui._renderUpgradeResults(analysis());
        openTab('B');
        click('exclude', 'Ring');
        click('exclude', 'Amulet');
        click('exclude', 'Cape');
        expect(compareRow('B').textContent).toContain('nothing to buy');
        expect(compareRow('B').querySelector('[data-budget-confirm-slot]')).toBeNull();

        const nothing = {
            ...analysis({ id: 'an-none' }),
            results: [row('Dud', { slot: '/equipment_types/ring', cost: 100, profitGain: -5 })],
        };
        ui._renderUpgradeResults(nothing);
        expect(compare()).toBeTruthy();
        expect(compareRow('A').textContent).toContain('nothing to buy');
        expect(compareRow('B').textContent).toContain('nothing to buy');
        expect(container().querySelector('[data-budget-confirm-slot]')).toBeNull();
        expect(container().querySelector('#mwi-csim-budget-confirm')).toBeNull();
    });

    test('a failed save of the baskets says so and keeps basket B in memory', async () => {
        ui._renderUpgradeResults(analysis());
        vi.spyOn(storage, 'update').mockRejectedValue(new Error('disk full'));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        openTab('B');
        click('pin', 'Cape');
        await settle();

        expect([...ui._budgetConstraints('B').pins.keys()]).toEqual([idOf('Cape')]);
        expect(container().querySelector('[data-budget-save-failed]')).toBeTruthy();
    });

    test('a record that could not be read is never written over, and the panel says so', async () => {
        ui.destroy();
        mocks.store.set(KEY_B(), { v: 1, active: 'A', names: {}, B: { pins: [['x|y', 'Kept']], excludes: [] } });
        mocks.unreadable = true;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await rebuild();
        mocks.unreadable = false;
        ui._renderUpgradeResults(analysis());
        click('pin', 'Cape');
        await settle();

        expect(container().querySelector('[data-budget-baskets-unread]')).toBeTruthy();
        expect(mocks.store.get(KEY_B()).B.pins).toEqual([['x|y', 'Kept']]);
    });

    test('a record from a newer version is shown and never written', async () => {
        ui.destroy();
        const newer = {
            v: 2,
            active: 'B',
            names: { A: 'Safe', B: 'Push' },
            B: { pins: [[idOf('Amulet'), 'Amulet']], excludes: [] },
            future: { anything: true },
        };
        mocks.store.set(KEY_B(), newer);
        await rebuild();
        ui._renderUpgradeResults(analysis());

        expect(ui._activeBasket()).toBe('B');
        expect(tab('B').textContent).toContain('B: Push');
        expect(picks()).toContain('Amulet');
        click('pin', 'Cape');
        await settle();
        expect(mocks.store.get(KEY_B())).toBe(newer);
        expect(container().querySelector('[data-budget-baskets-newer]')).toBeTruthy();
    });

    test('an old-shape record alone loads as basket A, with B empty; fields a later v1 wrote are kept', async () => {
        ui.destroy();
        mocks.store.set(KEY_A(), {
            pins: [[idOf('Cape'), 'Cape']],
            excludes: [],
            budgetText: '500',
            metric: 'profit',
        });
        ui.buildPanel();
        await settle();
        ui._renderUpgradeResults(analysis());
        expect(ui._activeBasket()).toBe('A');
        expect(picks()).toContain('Cape');
        expect(ui._budgetConstraints('B').pins.size).toBe(0);
        expect(addButton()).toBeTruthy();

        mocks.store.set(KEY_B(), { v: 1, active: 'A', names: {}, B: { pins: [] }, laterField: 7 });
        await ui._restoreBudgetConstraints();
        openTab('B');
        await settle();
        expect(mocks.store.get(KEY_B()).laterField).toBe(7);
    });

    test('damaged basket fields read as defaults without throwing', async () => {
        ui.destroy();
        mocks.store.set(KEY_B(), {
            v: 1,
            active: 'Z',
            names: { A: 42, B: 'x'.repeat(80) },
            B: { pins: ['junk', [7, 'x'], [idOf('Ring'), 'Ring']], excludes: 'nope' },
            saved: { A: { at: 'yesterday' }, B: [] },
        });
        await rebuild();
        ui._renderUpgradeResults(analysis());

        expect(ui._activeBasket()).toBe('A');
        expect(ui._basketName('A')).toBe('Basket A');
        expect(ui._basketName('B')).toHaveLength(40);
        expect([...ui._budgetConstraints('B').pins.keys()]).toEqual([idOf('Ring')]);
        expect(ui._basketMeta().saved).toEqual({ A: null, B: null });
    });

    test('a restore that was out when the character changed lands on nobody', async () => {
        mocks.store.set(KEY_B('char1'), { v: 1, active: 'B', names: {}, B: { pins: [[idOf('Cape'), 'Cape']] } });
        const pending = ui._restoreBudgetConstraints();
        mocks.characterId = 'char2';
        ui._clearBudgetConstraints();
        await pending;

        expect(ui._budgetConstraints('B').pins.size).toBe(0);
        expect(ui._activeBasket()).toBe('A');
        // char2 has read nothing yet, so nothing is filed under its key either
        ui._saveBudgetConstraints();
        await settle();
        expect(mocks.store.has(KEY_B('char2'))).toBe(false);
        expect(mocks.store.get(KEY_B('char1')).B.pins).toEqual([[idOf('Cape'), 'Cape']]);
    });

    test('a restored basket whose picks changed says so and grays its old confirmed figure', async () => {
        const data = analysis();
        ui._renderUpgradeResults(data);
        mocks.store.set(KEY_B(), {
            v: 1,
            active: 'A',
            names: { A: '', B: 'DPS push' },
            B: { pins: [], excludes: [] },
            saved: {
                B: {
                    at: Date.UTC(2026, 11, 6),
                    analysis: 'an-1',
                    budgetText: '500',
                    metric: 'profit',
                    picks: [
                        [idOf('Ring'), 'Ring'],
                        ['equipment|/equipment_types/hands|/items/spiked||Spiked Gloves', 'Spiked Gloves'],
                    ],
                    totalCost: 470,
                    summed: 90,
                    together: 1_234_000,
                },
            },
        });
        await ui._restoreBudgetConstraints();

        const line = container().querySelector('[data-budget-provenance="B"]').textContent.replace(/\s+/g, ' ');
        expect(line).toContain('[B: DPS push] picks changed since');
        expect(line).toContain('(+Amulet, −Spiked Gloves)');
        expect(line).toContain('together (not current)');
        expect(line).not.toMatch(/greyed|grayed/);
        expect(line.match(/not current/g)).toHaveLength(1);
        const was = compareRow('B').querySelector('[data-budget-was]');
        expect(was.textContent).toContain('was 1.2M/hr profit together');
        expect(compareRow('B').querySelector('[data-budget-together="B"]')).toBeNull();
        expect(tab('B').querySelector('[data-budget-tab-stale]')).toBeTruthy();

        // The same figures on another analysis are "older", never current
        ui._renderUpgradeResults(analysis({ id: 'an-other' }));
        const older = container().querySelector('[data-budget-provenance="B"]').textContent;
        expect(older).toContain('from an earlier analysis');
        expect(older.match(/not current/g)).toHaveLength(1);
    });

    test('a confirmation writes the basket’s saved figures, which a reload shows as "was", not current', async () => {
        const data = analysis();
        ui._renderUpgradeResults(data);
        confirmOpen();
        await settle();
        const saved = mocks.store.get(KEY_B()).saved.A;
        expect(saved.analysis).toBe('an-1');
        expect(saved.together).toBe(80);
        expect(saved.picks.map(([, name]) => name).sort()).toEqual(['Amulet', 'Ring']);

        await rebuild();
        ui._renderUpgradeResults(analysis());
        secondBasket();
        expect(compareRow('A').querySelector('[data-budget-together="A"]')).toBeNull();
        expect(compareRow('A').querySelector('[data-budget-was]').textContent).toContain('was 80/hr profit together');
        expect(container().querySelector('#mwi-csim-budget-confirm')).toBeTruthy();
    });

    test('a test-rules table saves no basket figures, and shows none saved from the live rules beside it', async () => {
        // A live confirmation first: its figures are saved
        ui._renderUpgradeResults(analysis());
        confirmOpen();
        await settle();
        const live = JSON.stringify(mocks.store.get(KEY_B()).saved.A);
        expect(JSON.parse(live).together).toBe(80);

        // The same table on the test server's rules: confirmed together, nothing new is written, and the live "was"
        // figure is not read beside it
        const marked = { ...analysis({ id: 'an-test' }), testRules: 'test-rules:t@l' };
        ui._renderUpgradeResults(marked);
        expect(container().querySelector('[data-budget-was]')).toBeNull();
        expect(container().querySelector('[data-budget-provenance="A"]')).toBeNull();
        confirmOpen();
        await settle();
        expect(JSON.stringify(mocks.store.get(KEY_B()).saved.A)).toBe(live);
    });

    test('a fresh run is stamped with an id before it is remembered; an old record is named by its save time', () => {
        const fresh = { results: [] };
        const id = ui._analysisIdOf(fresh);
        expect(typeof id).toBe('string');
        expect(ui._analysisIdOf(fresh)).toBe(id);
        const old = { results: [] };
        ui._rememberedResults = old;
        ui._restoredUpgradeAt = 1234;
        expect(ui._analysisIdOf(old)).toBe('saved:1234');
        expect(old.analysisId).toBeUndefined();
        ui._rememberedResults = null;
        ui._restoredUpgradeAt = null;
    });

    test('two tabs on one character: a write from a tab that never saw the other tab’s pins keeps them', async () => {
        const other = new ui.constructor();
        try {
            other.buildPanel();
            other._upgradePlanMetric = 'profit';
            other._upgradeBudget = 500;
            other._upgradeBudgetText = '500';
            await settle();
            other._renderUpgradeResults(analysis());
            const otherBox = () => other.panel.querySelector('#mwi-csim-upgrade-results');
            const otherClick = (act, description) =>
                [...otherBox().querySelectorAll(`[data-budget-act="${act}"]`)]
                    .find((b) => b.getAttribute('data-budget-label') === description)
                    .click();

            // Tab 1 pins Cape into basket B
            ui._renderUpgradeResults(analysis());
            openTab('B');
            click('pin', 'Cape');
            await settle();
            expect(mocks.store.get(KEY_B()).B.pins).toEqual([[idOf('Cape'), 'Cape']]);

            // Tab 2, whose basket B is still empty in memory, pins into A, opens B and renames A
            otherClick('pin', 'Ring');
            otherBox().querySelector('[data-budget-add-basket]').click();
            otherBox().querySelector('[data-budget-rename="A"]').click();
            const field = otherBox().querySelector('[data-budget-name-input="A"]');
            field.value = 'Safe';
            field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
            await settle();

            const stored = mocks.store.get(KEY_B());
            expect(stored.B.pins).toEqual([[idOf('Cape'), 'Cape']]);
            expect(stored.names.A).toBe('Safe');
            // Tab 2 now shows the pin tab 1 made, from the merged write
            expect([...other._budgetConstraints('B').pins.keys()]).toEqual([idOf('Cape')]);

            // And tab 2 pinning into B adds to tab 1's pin rather than replacing it
            otherClick('pin', 'Amulet');
            await settle();
            expect(
                mocks.store
                    .get(KEY_B())
                    .B.pins.map(([id]) => id)
                    .sort()
            ).toEqual([idOf('Amulet'), idOf('Cape')].sort());
        } finally {
            other.destroy();
        }
    });

    test('a pin and a replan made before the first read lands never drop the stored pins', async () => {
        ui.destroy();
        mocks.store.set(KEY_A(), { pins: [[idOf('Cape'), 'Cape']], excludes: [], budgetText: '500', metric: 'profit' });
        mocks.store.set(KEY_B(), {
            v: 1,
            active: 'A',
            names: { B: 'Push' },
            B: { pins: [[idOf('Amulet'), 'Amulet']] },
        });
        ui.buildPanel();
        ui._upgradePlanMetric = 'profit';
        ui._upgradeBudget = 500;
        ui._upgradeBudgetText = '500';
        // Before the read has landed: no tabs and no second-basket button flash up, the plan and table buttons work
        ui._renderUpgradeResults(analysis());
        expect(tab('B')).toBeNull();
        expect(addButton()).toBeNull();
        click('exclude', 'Ring');
        container().querySelector('#mwi-csim-budget-input').value = '600';
        container().querySelector('#mwi-csim-budget-plan').click();
        await settle();
        await settle();

        expect([...ui._budgetConstraints('A').pins.keys()]).toEqual([idOf('Cape')]);
        expect([...ui._budgetConstraints('A').excludes.keys()]).toEqual([idOf('Ring')]);
        expect([...ui._budgetConstraints('B').pins.keys()]).toEqual([idOf('Amulet')]);
        expect(mocks.store.get(KEY_A())).toEqual({
            pins: [[idOf('Cape'), 'Cape']],
            excludes: [[idOf('Ring'), 'Ring']],
            budgetText: '600',
            metric: 'profit',
        });
        const stored = mocks.store.get(KEY_B());
        expect(stored.B.pins).toEqual([[idOf('Amulet'), 'Amulet']]);
        expect(stored.names.B).toBe('Push');
        // The replan's snapshots are their own part, written over nothing but the snapshots
        expect(stored.saved.A.budgetText).toBe('600');
    });

    test('basket B edits made after a failed read are kept and written once a later read works', async () => {
        ui.destroy();
        mocks.store.set(KEY_B(), { v: 1, active: 'A', names: {}, B: { pins: [['x|y', 'Kept']], excludes: [] } });
        mocks.unreadable = true;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await rebuild();
        mocks.unreadable = false;
        ui._renderUpgradeResults(analysis());
        openTab('B');
        click('pin', 'Cape');
        await settle();
        expect(mocks.store.get(KEY_B()).B.pins).toEqual([['x|y', 'Kept']]);

        // A sync pull's re-read, say, now works
        await ui._restoreBudgetConstraints();
        await settle();

        const both = ['x|y', idOf('Cape')].sort();
        expect([...ui._budgetConstraints('B').pins.keys()].sort()).toEqual(both);
        expect(
            mocks.store
                .get(KEY_B())
                .B.pins.map(([id]) => id)
                .sort()
        ).toEqual(both);
        expect(ui._activeBasket()).toBe('B');
        expect(container().querySelector('[data-budget-baskets-unread]')).toBeNull();
    });

    test('a restore that was out while a basket B save landed does not put the older record back', async () => {
        const old = { v: 1, active: 'A', names: {}, B: { pins: [], excludes: [] }, saved: {}, at: {} };
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        // A sync pull's re-read, say, held open while the player works
        const pending = ui._restoreBudgetConstraints({
            scoped: async () => mocks.store.get(KEY_A()) ?? null,
            checked: () => held,
        });
        ui._renderUpgradeResults(analysis());
        openTab('B');
        click('pin', 'Cape');
        await settle();
        expect(mocks.store.get(KEY_B()).B.pins).toEqual([[idOf('Cape'), 'Cape']]);

        release({ ok: true, value: old });
        await pending;
        await settle();

        expect([...ui._budgetConstraints('B').pins.keys()]).toEqual([idOf('Cape')]);
        expect(ui._activeBasket()).toBe('B');
        expect(mocks.store.get(KEY_B()).B.pins).toEqual([[idOf('Cape'), 'Cape']]);
        ui._renderUpgradeResults(analysis());
        expect(planOf('B')).toContain('Cape');
    });

    test('a basket with a partly priced shrine pick says so in the comparison, even when it is not open', () => {
        const shrine = row('Force Shrine Lv3 → Lv4', { slot: 'guild_shrine_force', cost: 300, profitGain: 60 });
        shrine.costDetail = { partialCost: 'guild tokens not priced', buys: [], credits: [], net: 300 };
        const data = analysis({ extra: [shrine] });
        ui._renderUpgradeResults(data);
        openTab('B');
        click('pin', 'Force Shrine Lv3 → Lv4');
        openTab('A');
        click('exclude', 'Force Shrine Lv3 → Lv4');

        expect(ui._activeBasket()).toBe('A');
        expect(planOf('B')).toContain('Force Shrine Lv3 → Lv4');
        const cells = [...compareRow('B').querySelectorAll('td')].map((cell) => cell.textContent.replace(/\s+/g, ' '));
        // One-time cost and what is left both carry the qualifier; what is left is an upper bound, never exact
        expect(cells[1]).toContain('+ guild tokens not priced');
        expect(cells[2]).toContain('+ guild tokens not priced');
        expect(cells[2].trim().startsWith('≤')).toBe(true);
        const marks = compareRow('B').querySelectorAll('[data-budget-compare-partial="B"]');
        expect(marks).toHaveLength(2);
        expect(marks[0].getAttribute('title')).toBe('Force Shrine Lv3 → Lv4');
        // Basket A has no such pick, and says nothing of the kind
        expect(compareRow('A').querySelector('[data-budget-compare-partial]')).toBeNull();
        expect(compareRow('A').textContent).not.toContain('≤');
    });

    test('two tabs on one character: basket A writes from copies that never saw each other both land (#1286)', async () => {
        const other = new ui.constructor();
        try {
            other.buildPanel();
            other._upgradePlanMetric = 'profit';
            other._upgradeBudget = 500;
            other._upgradeBudgetText = '500';
            await settle();
            other._renderUpgradeResults(analysis());
            ui._renderUpgradeResults(analysis());
            const otherBox = () => other.panel.querySelector('#mwi-csim-upgrade-results');

            // Both tabs edit basket A before either has adopted the other's write: tab 1 pins Cape, tab 2 pins
            // Ring and excludes Amulet, each from a copy of A that never saw the other's edit
            click('pin', 'Cape');
            [...otherBox().querySelectorAll('[data-budget-act="pin"]')]
                .find((b) => b.getAttribute('data-budget-label') === 'Ring')
                .click();
            [...otherBox().querySelectorAll('[data-budget-act="exclude"]')]
                .find((b) => b.getAttribute('data-budget-label') === 'Amulet')
                .click();
            await settle();
            await settle();

            const storedA = mocks.store.get(KEY_A());
            expect(storedA.pins.map(([id]) => id).sort()).toEqual([idOf('Cape'), idOf('Ring')].sort());
            expect(storedA.excludes.map(([id]) => id)).toEqual([idOf('Amulet')]);
            // Neither tab lost its own edit; the later writer already shows the other's
            expect([...ui._budgetConstraints('A').pins.keys()]).toContain(idOf('Cape'));
            expect([...other._budgetConstraints('A').pins.keys()].sort()).toEqual([idOf('Cape'), idOf('Ring')].sort());

            // Tab 1's next edit (a new budget) puts nothing of tab 2's back out
            container().querySelector('#mwi-csim-budget-input').value = '700';
            container().querySelector('#mwi-csim-budget-plan').click();
            await settle();
            const after = mocks.store.get(KEY_A());
            expect(after.budgetText).toBe('700');
            expect(after.pins.map(([id]) => id).sort()).toEqual([idOf('Cape'), idOf('Ring')].sort());
            expect(after.excludes.map(([id]) => id)).toEqual([idOf('Amulet')]);
        } finally {
            other.destroy();
        }
    });

    test('two tabs on one character: switching, renaming or editing B never puts back an old basket A', async () => {
        const other = new ui.constructor();
        try {
            other.buildPanel();
            other._upgradePlanMetric = 'profit';
            other._upgradeBudget = 500;
            other._upgradeBudgetText = '500';
            await settle();
            other._renderUpgradeResults(analysis());
            ui._renderUpgradeResults(analysis());
            const otherBox = () => other.panel.querySelector('#mwi-csim-upgrade-results');

            // Tab 2 pins Cape into basket A and changes the budget
            [...otherBox().querySelectorAll('[data-budget-act="pin"]')]
                .find((b) => b.getAttribute('data-budget-label') === 'Cape')
                .click();
            otherBox().querySelector('#mwi-csim-budget-input').value = '600';
            otherBox().querySelector('#mwi-csim-budget-plan').click();
            await settle();
            expect(mocks.store.get(KEY_A())).toMatchObject({ pins: [[idOf('Cape'), 'Cape']], budgetText: '600' });

            // Tab 1, which never saw that, switches baskets, renames B and edits B: none of it writes basket A
            const writesOfA = () =>
                [...storage.set.mock.calls, ...storage.update.mock.calls].filter(([key]) =>
                    String(key).startsWith('combatSimBudgetConstraints')
                ).length;
            vi.spyOn(storage, 'set');
            vi.spyOn(storage, 'update');
            openTab('B');
            container().querySelector('[data-budget-rename="B"]').click();
            const field = container().querySelector('[data-budget-name-input="B"]');
            field.value = 'Push';
            field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
            click('pin', 'Ring');
            await settle();

            expect(writesOfA()).toBe(0);
            expect(mocks.store.get(KEY_A())).toEqual({
                pins: [[idOf('Cape'), 'Cape']],
                excludes: [],
                budgetText: '600',
                metric: 'profit',
            });
            expect(mocks.store.get(KEY_B()).names.B).toBe('Push');

            // Tab 1 then pins Amulet into A: the write keeps tab 2's pin and budget, and tab 1 now shows both pins
            openTab('A');
            click('pin', 'Amulet');
            await settle();
            const storedA = mocks.store.get(KEY_A());
            expect(storedA.pins.map(([id]) => id).sort()).toEqual([idOf('Amulet'), idOf('Cape')].sort());
            expect(storedA.budgetText).toBe('600');
            expect([...ui._budgetConstraints('A').pins.keys()].sort()).toEqual([idOf('Amulet'), idOf('Cape')].sort());
        } finally {
            other.destroy();
        }
    });

    const tabsBox = () => container().querySelector('[data-budget-tabs]');
    const removeB = () => container().querySelector('[data-budget-remove-basket]');
    const replanTo = (amount) => {
        container().querySelector('#mwi-csim-budget-input').value = amount;
        container().querySelector('#mwi-csim-budget-plan').click();
    };

    test('a second basket nobody opened draws one button: no tabs, comparison, note or saved figures', async () => {
        ui._renderUpgradeResults(analysis());
        replanTo('600');
        await settle();
        expect(tab('A')).toBeNull();
        expect(tab('B')).toBeNull();
        expect(compare()).toBeNull();
        expect(addButton().textContent).toContain('+ Compare a second basket');
        expect(addButton().getAttribute('title')).toContain('Pin or exclude different upgrades');
        expect(mocks.store.get(KEY_B()).saved.B ?? null).toBeNull();

        // A replan's own snapshot of A is not something the player saved: a later analysis says nothing about it
        ui._renderUpgradeResults(analysis({ id: 'an-2' }));
        expect(budgetText()).not.toContain('earlier analysis');
        secondBasket();
        expect(tab('A').querySelector('[data-budget-tab-stale]')).toBeNull();
    });

    test('saved figures for B alone, as older builds wrote them, do not bring the tabs up', async () => {
        ui.destroy();
        const snap = { at: 1, analysis: 'old', budgetText: '500', metric: 'profit', picks: [] };
        mocks.store.set(KEY_B(), { v: 1, active: 'A', names: {}, saved: { A: snap, B: snap } });
        ui.buildPanel();
        ui._upgradeBudget = 500;
        ui._upgradeBudgetText = '500';
        ui._upgradePlanMetric = 'profit';
        await settle();
        ui._renderUpgradeResults(analysis());
        expect(tab('B')).toBeNull();
        expect(addButton()).toBeTruthy();
        expect(budgetText()).not.toContain('earlier analysis');
    });

    test('a basket with a pin says its figures are from an earlier analysis', async () => {
        ui._renderUpgradeResults(analysis());
        click('pin', 'Cape');
        ui._renderUpgradeResults(analysis({ id: 'an-2' }));
        expect(container().querySelector('[data-budget-provenance="A"]').textContent).toContain(
            'from an earlier analysis'
        );
        secondBasket();
        expect(tab('A').querySelector('[data-budget-tab-stale]').textContent).toContain(
            'figures from an earlier analysis'
        );
    });

    test('a named basket A alone keeps its name and rename button', async () => {
        ui._renderUpgradeResults(analysis());
        expect(container().querySelector('[data-budget-rename="A"]')).toBeNull();
        secondBasket();
        container().querySelector('[data-budget-rename="A"]').click();
        const field = container().querySelector('[data-budget-name-input="A"]');
        field.value = 'Safe';
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        removeB().click();
        expect(tab('A')).toBeNull();
        expect(tabsBox().textContent).toContain('Safe');
        expect(container().querySelector('[data-budget-rename="A"]')).toBeTruthy();
    });

    test('× clears basket B for good, and a fold with an older copy does not bring it back', async () => {
        const { mergeBudgetBaskets } = await import('./sim-sync-keys.js');
        ui._renderUpgradeResults(analysis());
        openTab('B');
        click('pin', 'Cape');
        click('exclude', 'Ring');
        container().querySelector('[data-budget-rename="B"]').click();
        const field = container().querySelector('[data-budget-name-input="B"]');
        field.value = 'Push';
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        await settle();
        const older = structuredClone(mocks.store.get(KEY_B()));
        expect(older.saved.B).toBeTruthy();
        // Another device's copy, holding a pin this tab never saw
        const other = ui.constructor._mergeBasketsRecord(
            older,
            { B: [{ act: 'pin', id: 'elsewhere', label: 'Elsewhere' }] },
            Date.now()
        );

        const asked = vi.fn(() => false);
        vi.stubGlobal('confirm', asked);
        removeB().click();
        expect(asked).toHaveBeenCalledTimes(1);
        expect(ui._budgetConstraints('B').pins.size).toBe(1);

        vi.stubGlobal('confirm', () => true);
        removeB().click();
        await settle();
        vi.unstubAllGlobals();
        expect(ui._activeBasket()).toBe('A');
        expect(tab('B')).toBeNull();
        expect(addButton()).toBeTruthy();
        const removed = mocks.store.get(KEY_B());
        expect(removed.B).toEqual({ pins: [], excludes: [] });
        expect(removed.names.B).toBe('');
        expect(removed.saved.B).toBeNull();
        expect(removed.active).toBe('A');

        for (const out of [mergeBudgetBaskets(removed, older), mergeBudgetBaskets(older, removed)]) {
            expect(out.B).toEqual({ pins: [], excludes: [] });
            expect(out.names.B).toBe('');
            expect(out.saved.B).toBeNull();
            expect(out.active).toBe('A');
        }
        for (const out of [mergeBudgetBaskets(removed, other), mergeBudgetBaskets(other, removed)]) {
            expect(out.B.pins.map(([id]) => id)).toEqual(['elsewhere']);
        }
    });

    describe('a stored open tab for basket B', () => {
        const storedB = (B = {}, names = {}) => ({
            v: 1,
            active: 'B',
            names: { A: '', B: '', ...names },
            B: { pins: [], excludes: [], ...B },
            saved: { A: null, B: null },
            at: {},
        });
        const reload = async (record) => {
            mocks.store.set(KEY_B(), record);
            await rebuild();
            ui._renderUpgradeResults(analysis());
        };

        test('empty and unnamed, shows one basket, and a pin goes to A', async () => {
            await reload(storedB());
            expect(tab('B')).toBeNull();
            expect(addButton()).not.toBeNull();
            click('pin', 'Cape');
            await settle();
            expect(mocks.store.get(KEY_A()).pins).toEqual([[idOf('Cape'), 'Cape']]);
            expect(mocks.store.get(KEY_B()).B.pins).toEqual([]);
            expect(tab('B')).toBeNull();
        });

        test('with a pin or a name, opens B as saved', async () => {
            await reload(storedB({ pins: [[idOf('Ring'), 'Ring']] }));
            expect(ui._activeBasket()).toBe('B');
            expect(tab('B')).not.toBeNull();
            expect(picks()).toContain('Ring');
            await reload(storedB({}, { B: 'Cheap' }));
            expect(ui._activeBasket()).toBe('B');
            expect(tab('B').textContent).toContain('Cheap');
        });

        test('unpinning its last item keeps the tabs and stays on B', async () => {
            await reload(storedB({ pins: [[idOf('Ring'), 'Ring']] }));
            click('unpin', 'Ring');
            expect(ui._activeBasket()).toBe('B');
            expect(tab('B')).not.toBeNull();
        });

        test('arriving mid-session: empty stays hidden, filled shows its tabs', async () => {
            ui._renderUpgradeResults(analysis());
            mocks.store.set(KEY_B(), storedB());
            await ui._restoreBudgetConstraints();
            ui._renderUpgradeResults(analysis());
            expect(tab('B')).toBeNull();
            expect(ui._activeBasket()).toBe('A');
            mocks.store.set(KEY_B(), storedB({ pins: [[idOf('Ring'), 'Ring']] }));
            await ui._restoreBudgetConstraints();
            ui._renderUpgradeResults(analysis());
            expect(tab('B')).not.toBeNull();
            expect(picks()).toContain('Ring');
        });
    });

    test('× is not offered while basket B is being confirmed', async () => {
        let land;
        mocks.confirmResult = new Promise((resolve) => (land = resolve));
        ui._renderUpgradeResults(analysis());
        openTab('B');
        confirmOpen();
        const remove = () => container().querySelector('[data-budget-remove-basket]');
        expect(remove().disabled).toBe(true);
        expect(remove().title).toContain('being confirmed');
        ui._removeSecondBasket();
        expect(tab('B')).not.toBeNull();
        land(done());
        await settle();
        expect(remove().disabled).toBe(false);
    });

    test('× asks nothing for an empty second basket, and is not offered where it could not be written', async () => {
        ui._renderUpgradeResults(analysis());
        openTab('B');
        const asked = vi.fn(() => true);
        vi.stubGlobal('confirm', asked);
        removeB().click();
        vi.unstubAllGlobals();
        expect(asked).not.toHaveBeenCalled();
        expect(tab('B')).toBeNull();
        openTab('B');
        ui._budgetBasketsRead = 'newer';
        ui._renderUpgradeResults(analysis());
        expect(removeB()).toBeNull();
    });
});

describe('upkeep priced from the market value (#1293)', () => {
    test('an estimated running cost marks the upkeep "~" with the item named, and joins the unpriced marks', async () => {
        const { budgetUpkeepGaps, budgetUpkeepMarked } = await import('./combat-sim-ui.js');
        const picks = [
            { costEstimated: ['/items/wisdom_coffee'] },
            { costEstimated: ['/items/wisdom_coffee', '/items/swiftness_coffee'] },
            {},
        ];
        const gaps = budgetUpkeepGaps(picks);
        expect(gaps.estimated).toEqual(['/items/wisdom_coffee', '/items/swiftness_coffee']);
        const marked = budgetUpkeepMarked(15_000_000, gaps);
        expect(marked.partial).toBe(true);
        expect(marked.text.startsWith('~')).toBe(true);
        expect(marked.title).toContain('market value');
        // An unpriced cost counted as free still makes it a floor, with both reasons in the title
        const both = budgetUpkeepMarked(15_000_000, { ...gaps, added: ['/items/x'] });
        expect(both.text.startsWith('≥')).toBe(true);
        expect(both.title).toContain('counted as free');
        expect(both.title).toContain('market value');
        // Nothing estimated or unpriced: the plain figure
        expect(budgetUpkeepMarked(1000, budgetUpkeepGaps([{}])).partial).toBe(false);
    });
});

describe('the budget baskets sync fold', () => {
    test('merges part by part on the later stamp, ties to the incoming side', async () => {
        const { mergeBudgetBaskets } = await import('./sim-sync-keys.js');
        const local = {
            v: 1,
            active: 'A',
            names: { A: 'Safe', B: '' },
            B: { pins: [['a', 'A']], excludes: [] },
            saved: { A: null, B: null },
            at: { nameA: 20, B: 5 },
        };
        const incoming = {
            v: 1,
            active: 'B',
            names: { A: '', B: 'Push' },
            B: { pins: [['b', 'B']], excludes: [] },
            saved: { A: null, B: null },
            at: { B: 30, nameB: 30, active: 30 },
        };
        const out = mergeBudgetBaskets(local, incoming);
        // The rename on this device and basket B from the other both survive
        expect(out.names).toEqual({ A: 'Safe', B: 'Push' });
        expect(out.B.pins).toEqual([['b', 'B']]);
        expect(out.active).toBe('B');
        expect(out.at).toMatchObject({ nameA: 20, B: 30, nameB: 30, active: 30 });
        // A later version's record wins whole; a side that is not a record is folded as before
        const newer = { v: 2, whatever: true };
        expect(mergeBudgetBaskets(local, newer)).toBe(newer);
        expect(mergeBudgetBaskets(newer, local)).toBe(newer);
        expect(mergeBudgetBaskets(local, null)).toBe(local);
    });

    test('the save stamps basket B id by id, so two devices’ pins and an unpin all survive the fold (#1288)', async () => {
        const { mergeBudgetBaskets } = await import('./sim-sync-keys.js');
        const save = (rec, ops, now) =>
            ui.constructor._mergeBasketsRecord(rec, { B: ops.map(([act, id]) => ({ act, id, label: id })) }, now);
        const base = save(null, [['pin', 'x']], 1);
        // Device 1 unpins x and pins z; device 2, not yet synced, pins y later
        const d1 = save(
            base,
            [
                ['unpin', 'x'],
                ['pin', 'z'],
            ],
            10
        );
        const d2 = save(base, [['pin', 'y']], 20);
        for (const out of [mergeBudgetBaskets(d1, d2), mergeBudgetBaskets(d2, d1)]) {
            expect(out.B.pins.map(([id]) => id).sort()).toEqual(['y', 'z']);
            expect(out.at.B).toBe(20);
        }
        // Names and the rest are untouched by the stamps
        expect(save(d2, [], 30).bStamps.ids).toEqual(d2.bStamps.ids);
        // An unpin over a pin stamped by a clock running ahead still wins the fold, either order
        const ahead = save(null, [['pin', 'x']], 1000);
        const unpinned = save(ahead, [['unpin', 'x']], 500);
        expect(mergeBudgetBaskets(unpinned, ahead).B.pins).toEqual([]);
        expect(mergeBudgetBaskets(ahead, unpinned).B.pins).toEqual([]);
    });

    test('a rename, tab switch or saved figure over a part stamped by a clock running ahead wins the fold', async () => {
        const { mergeBudgetBaskets } = await import('./sim-sync-keys.js');
        const save = (rec, parts, now) => ui.constructor._mergeBasketsRecord(rec, parts, now);
        // Another device, its clock an hour ahead, renamed both baskets, opened B and saved B's figures
        const ahead = save(
            null,
            { nameA: 'Old A', nameB: 'Old B', active: 'B', savedB: { total: 1 } },
            1_000_000 + 3_600_000
        );
        // This device pulled that, and later (by the real clock) renames A, opens A and saves new B figures
        const edited = save(ahead, { nameA: 'New A', active: 'A', savedB: { total: 2 } }, 1_000_000 + 60_000);
        for (const out of [mergeBudgetBaskets(edited, ahead), mergeBudgetBaskets(ahead, edited)]) {
            expect(out.names).toEqual({ A: 'New A', B: 'Old B' });
            expect(out.active).toBe('A');
            expect(out.saved.B).toEqual({ total: 2 });
        }
        // A part this save did not touch keeps its stamp
        expect(edited.at.nameB).toBe(ahead.at.nameB);
    });
});

describe('basket stamps once the server clock is known', () => {
    test('an edit over a part stamped by a clock an hour ahead still wins the fold', async () => {
        const { mergeBudgetBaskets } = await import('./sim-sync-keys.js');
        const clock = await import('../../core/server-clock.js');
        clock.resetServerClock();
        vi.setSystemTime(new Date(1_000_000_000));
        clock.learnServerClock(Date.now(), Date.now());
        const ui = (await import('./combat-sim-ui.js')).default;
        const save = (rec, parts, now) => ui.constructor._mergeBasketsRecord(rec, parts, now);
        const ahead = save(null, { nameA: 'Old A' }, Date.now() + 3_600_000);
        const edited = save(ahead, { nameA: 'New A' }, Date.now() + 60_000);
        for (const out of [mergeBudgetBaskets(edited, ahead), mergeBudgetBaskets(ahead, edited)]) {
            expect(out.names.A).toBe('New A');
        }
        clock.resetServerClock();
    });
});
