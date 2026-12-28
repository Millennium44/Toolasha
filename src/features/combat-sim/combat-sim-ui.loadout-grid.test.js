/** @vitest-environment happy-dom */

/**
 * Combat Sim panel: the loadouts by planets grid. The mocks are the ones `combat-sim-ui.compare-zones.test.js`
 * builds the panel with; `combat-sim-ui.test.js` is at its heap ceiling.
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
        getEquipment: () => mocks.wornEquipment ?? null,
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

vi.mock('./combat-sim-adapter.js', async (importOriginal) => {
    const real = await importOriginal();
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
        applyLoadoutSnapshotToDTO: (dto, snapshotName, gameData, options) => {
            if (mocks.realApplier) return real.applyLoadoutSnapshotToDTO(dto, snapshotName, gameData, options);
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
    isSimulationInFlight: () => false,
    runLabyrinthSimulation: async () => ({}),
    cancelSimulation: () => {},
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
    cancelAllZonesSimulation: () => mocks.onCancelZones?.(),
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
            return !mocks.editorLoading;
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

const { default: ui } = await import('./combat-sim-ui.js');
const { TEST_RULES_LABEL } = await import('./test-rules.js');
const { renderLoadoutGrid } = await import('./loadout-grid-view.js');

const HOUR_NS = 3600 * 1e9;
const COMBAT = '/action_types/combat';
const loadout = (id, name, extra = {}) => ({ id, name, actionTypeHrid: COMBAT, equipment: [], ...extra });

/**
 * The worst failure is a cell holding another loadout's figure, or an old run read as the new one. A missing
 * cell is the mild one.
 */
describe('loadouts by planets grid', () => {
    test('the planet column is pinned while the loadouts scroll', () => {
        const el = document.createElement('div');
        renderLoadoutGrid(el, {
            columns: [{ label: 'Stab' }],
            rows: [{ zone: { name: 'Eyes' }, cells: [{ kind: 'no-result' }] }],
            measure: 'xp',
            zoneHtml: (zone) => zone.name,
            markHtml: () => '',
            onShow: () => {},
            onOpen: () => {},
        });
        for (const cell of [el.querySelector('th'), el.querySelector('tbody td')]) {
            expect(cell.style.position).toBe('sticky');
            expect(cell.style.left).toMatch(/^0(px)?$/);
            expect(cell.style.background).not.toBe('');
        }
        expect(el.querySelectorAll('tbody td')[1].style.position).toBe('');
    });

    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const $ = (selector) => ui.panel.querySelector(selector);
    const $$ = (selector) => [...ui.panel.querySelectorAll(selector)];
    const status = () => $('#mwi-csim-status').textContent;
    const results = () => $('#mwi-csim-results');
    const tickBox = (selector, on = true) => {
        const box = $(selector);
        box.checked = on;
        box.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const tickLoadout = (id, on = true) => tickBox(`[data-grid-loadout="id:${id}"]`, on);
    const press = async () => {
        $('#mwi-csim-run').click();
        await settle();
    };
    const show = (measure) => {
        const select = $('#mwi-csim-grid-show');
        select.value = measure;
        select.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const heads = () => $$('[data-grid-wrap] thead th').map((th) => th.childNodes[0].textContent);
    const notes = () => $$('[data-grid-note]').map((note) => note.textContent);
    const cells = (zoneName) => [
        ...$$('[data-grid-wrap] tbody tr')
            .find((tr) => tr.cells[0].textContent.includes(zoneName))
            .querySelectorAll('td:not(:first-child)'),
    ];
    const texts = (zoneName) => cells(zoneName).map((td) => td.textContent.replace(/\s+/g, ' ').trim());
    const wornLoadout = (params) => params.playerDTOs[0].appliedLoadout;

    /** XP/hr each loadout (by id) earns per zone and tier; a missing entry is a tier with no result */
    let xpTable;
    const sim = (loadoutId, task) => {
        const xp = xpTable[loadoutId]?.[task.zoneHrid]?.[task.difficultyTier];
        if (xp === undefined) return null;
        return {
            tag: `${loadoutId}|${task.zoneHrid}|${task.difficultyTier}`,
            simulatedTime: 10 * HOUR_NS,
            experienceGained: { player1: { attack: xp * 10 } },
            deaths: {},
            encounters: 100,
            numberOfPlayers: 1,
        };
    };
    const sweep = (params) => params.zones.map((task) => sim(wornLoadout(params).id, task));

    /** The callback the panel registered for the pricing mode setting, as a change on the Settings page fires it */
    const pricingChanged = async () => {
        mocks.settingChangeCallbacks.get('profitCalc_pricingMode')('conservative');
        await settle();
    };

    const build = async () => {
        ui.buildPanel();
        await settle();
        tickBox('#mwi-csim-allzones-group');
    };

    beforeEach(async () => {
        mocks.characterId = 'char1';
        mocks.zones = [
            { hrid: '/actions/combat/eyes', name: 'Eyes', maxSpawnCount: 3, maxDifficulty: 1 },
            { hrid: '/actions/combat/swamp', name: 'Swamp', maxSpawnCount: 3, maxDifficulty: 1 },
        ];
        mocks.editedDTOs = { player1: { hrid: 'player1', equipment: {} } };
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Ann' };
        mocks.characterData = { characterItems: [] };
        // Two loadouts share a name: everything is keyed by id
        mocks.loadoutStore = { getAllSnapshots: () => [loadout(1, 'Stab'), loadout(2, 'Stab'), loadout(3, 'Mage')] };
        mocks.loadoutUpdateListeners = [];
        mocks.loadoutApplications = [];
        mocks.allZonesArgsLog.length = 0;
        mocks.allZonesResultFor = sweep;
        mocks.revenueFor = () => ({ netPerHour: 0, costPerHour: 0, revenuePerHour: 0 });
        mocks.onCancelZones = null;
        const eyes = '/actions/combat/eyes';
        const swamp = '/actions/combat/swamp';
        xpTable = {
            1: { [eyes]: [1000, 3000], [swamp]: [2000, 1500] },
            2: { [eyes]: [2000, 1000], [swamp]: [5000, 4000] },
            3: { [eyes]: [3000, 500], [swamp]: [0, 0] },
        };
        await build();
    });

    afterEach(() => {
        ui.destroy?.();
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.characterData = null;
        mocks.characterId = 'char1';
        mocks.loadoutStore = null;
        mocks.allZonesResultFor = null;
        mocks.revenueFor = null;
        mocks.onCancelZones = null;
        mocks.editorLoading = false;
        mocks.realApplier = false;
        mocks.wornEquipment = null;
        liquidity.throttleByItem = {};
    });

    test('one ticked loadout runs that loadout and draws a one-column grid with no best mark', async () => {
        tickLoadout(2);
        await press();
        expect(mocks.allZonesArgsLog.map((p) => wornLoadout(p)?.id)).toEqual([2]);
        expect(heads()).toEqual(['Planet', 'Stab (2)']);
        expect(texts('Swamp')).toEqual(['5.0K T0']);
        expect($('[data-grid-best]')).toBeNull();
        expect(results().textContent).not.toContain('best in that zone');
        expect(status()).toContain('1 of 1 loadout ·');
        expect(ui._minimizedSummary()).toBe('Last: loadout grid, 1 loadout');
    });

    test('one ticked loadout that was deleted shows as deleted and nothing is simmed', async () => {
        tickLoadout(2);
        mocks.loadoutStore = { getAllSnapshots: () => [loadout(1, 'Stab'), loadout(3, 'Mage')] };
        mocks.loadoutUpdateListeners.forEach((fn) => fn());
        await press();
        expect(mocks.allZonesArgsLog).toHaveLength(0);
        expect(heads()).toEqual(['Planet', 'Stab (2)']);
        expect(texts('Eyes')).toEqual(['deleted']);
    });

    test('with no tick the run is the usual one on the Configure build', async () => {
        mocks.allZonesResultFor = () => [];
        await press();
        expect(mocks.allZonesArgsLog).toHaveLength(1);
        expect(mocks.allZonesArgsLog[0].playerDTOs[0].appliedLoadout).toBeUndefined();
        expect($('[data-grid-wrap]')).toBeNull();
    });

    test('one saved loadout has no tick row, unless a tick on it is still in force', async () => {
        const row = () => $('#mwi-csim-grid-loadouts');
        const saved = (...list) => {
            mocks.loadoutStore = { getAllSnapshots: () => list };
            mocks.loadoutUpdateListeners.forEach((fn) => fn());
        };
        saved(loadout(1, 'Stab'));
        expect(row().style.display).toBe('none');
        saved(loadout(1, 'Stab'), loadout(3, 'Mage'));
        tickLoadout(1);
        saved(loadout(1, 'Stab'));
        expect(row().style.display).toBe('flex');
        tickLoadout(1, false);
        saved(loadout(1, 'Stab'));
        expect(row().style.display).toBe('none');
    });

    test('same-named loadouts are numbered by list order in the ticks and the columns, not by tick order', async () => {
        const labels = () => $$('#mwi-csim-grid-loadouts label').map((label) => label.textContent);
        expect(labels()).toEqual(['Stab (1)', 'Stab (2)', 'Mage']);
        tickLoadout(2);
        await press();
        expect(heads()).toEqual(['Planet', 'Stab (2)']);
        tickLoadout(1);
        await press();
        expect(heads()).toEqual(['Planet', 'Stab (2)', 'Stab (1)']);
        expect(texts('Swamp')).toEqual(['5.0K T0 ★', '2.0K T0']);
    });

    test('a tick with only dungeons to sweep says so instead of simming the Configure build', async () => {
        mocks.zones = [...mocks.zones, { hrid: '/actions/combat/den', name: 'Den', isDungeon: true, maxSpawnCount: 1 }];
        const spy = vi
            .spyOn(ui, '_getSelectedAllZones')
            .mockReturnValue([{ zoneHrid: '/actions/combat/den', difficultyTier: 0, name: 'Den' }]);
        tickLoadout(1);
        await press();
        spy.mockRestore();
        expect(mocks.allZonesArgsLog).toHaveLength(0);
        expect(status()).toContain('leaves dungeons out');
    });

    test('ticks and the run wait, with the reason in sight, until Configure has loaded', async () => {
        const hint = () => $('[data-grid-hint]').textContent;
        tickLoadout(1);
        mocks.editorLoading = true;
        mocks.editorOptions.onRender();
        expect($$('[data-grid-loadout]').every((box) => box.disabled)).toBe(true);
        expect(hint()).toContain('waiting for the Configure tab to load');
        await press();
        expect(mocks.allZonesArgsLog).toHaveLength(0);
        expect(status()).toContain('waiting for the Configure tab to load');
        mocks.editorLoading = false;
        mocks.editorOptions.onRender();
        expect($$('[data-grid-loadout]').every((box) => !box.disabled)).toBe(true);
        expect(hint()).toContain('Tick none for the usual All Zones table');
        await press();
        expect(mocks.allZonesArgsLog.map((p) => wornLoadout(p)?.id)).toEqual([1]);
    });

    test('Skip Worse Tiers is read at the press, not before each sweep', async () => {
        mocks.allZonesResultFor = (params) => {
            tickBox('#mwi-csim-earlyexit', false);
            return sweep(params);
        };
        tickLoadout(1);
        tickLoadout(2);
        await press();
        tickBox('#mwi-csim-earlyexit');
        expect(mocks.allZonesArgsLog.map((p) => p.useEarlyExit)).toEqual([true, true]);
    });

    test('a cell the market volume caps says the grid figure under Back, and follows a reprice', async () => {
        let price = 100;
        mocks.revenueFor = (simResult) => ({
            netPerHour: price,
            dropEntries: [
                { itemHrid: simResult.tag.startsWith('1|') ? '/items/thin' : '/items/thick', countPerHour: 1 },
            ],
        });
        liquidity.throttleByItem['/items/thin'] = 0.1;
        tickLoadout(1);
        tickLoadout(2);
        await press();
        show('profit');
        expect(texts('Eyes')[0]).toContain('240 T0');
        cells('Eyes')[0].querySelector('button').click();
        const line = () => $('[data-grid-capped]').textContent;
        expect(line()).toContain('240/day');
        expect(line()).toContain('limited by market volume');
        price = 200;
        await pricingChanged();
        expect(line()).toContain('480/day');
        $('#mwi-csim-grid-back').click();
        cells('Eyes')[1].querySelector('button').click();
        delete liquidity.throttleByItem['/items/thin'];
        expect($('#mwi-csim-grid-back')).not.toBeNull();
        expect($('[data-grid-capped]')).toBeNull();
    });

    test('the line under the grid says what each loadout brings and what stays', async () => {
        tickLoadout(1);
        await press();
        const foot = $('[data-grid-foot]').textContent;
        expect(foot).toContain('Gear, abilities, food, drinks and talismans: each loadout');
        expect(foot).toContain('ability levels are your current ones');
        expect(foot).toContain('Levels, house and buffs: Configure (community buffs: the game)');
        expect(foot).not.toContain('!');
        expect(foot).not.toContain('Dungeons');
    });

    test('a test-server-rules grid says so in the minimized summary', async () => {
        mocks.gameData = { itemDetailMap: {}, testRulesPreview: true };
        tickLoadout(1);
        await press();
        mocks.gameData = { itemDetailMap: {} };
        expect(ui._minimizedSummary()).toBe(`Last: ${TEST_RULES_LABEL} · loadout grid, 1 loadout`);
    });

    test('the real applier gives each sweep its own build, with nothing from Configure or the column before', async () => {
        const item = (hrid, type) => [hrid, { hrid, name: hrid, equipmentDetail: { type } }];
        mocks.gameData = {
            itemDetailMap: Object.fromEntries([
                item('/items/sword', '/equipment_types/main_hand'),
                item('/items/bow', '/equipment_types/two_hand'),
                item('/items/edited_sword', '/equipment_types/main_hand'),
                item('/items/iron_helmet', '/equipment_types/head'),
                item('/items/worn_helmet', '/equipment_types/head'),
                item('/items/edited_helmet', '/equipment_types/head'),
                ['/items/bread', { hrid: '/items/bread' }],
                ['/items/cake', { hrid: '/items/cake' }],
                ['/items/edited_pie', { hrid: '/items/edited_pie' }],
                ['/items/tea', { hrid: '/items/tea' }],
            ]),
            abilityDetailMap: {
                '/abilities/poke': {},
                '/abilities/scratch': {},
                '/abilities/smack': {},
                '/abilities/edited': {},
            },
        };
        mocks.editedDTOs = {
            player1: {
                hrid: 'player1',
                equipment: {
                    '/equipment_types/main_hand': { hrid: '/items/edited_sword', enhancementLevel: 9 },
                    '/equipment_types/head': { hrid: '/items/edited_helmet', enhancementLevel: 9 },
                },
                food: [{ hrid: '/items/edited_pie', triggers: null }, null, null],
                drinks: [{ hrid: '/items/tea', triggers: null }, null, null],
                abilities: [null, { hrid: '/abilities/edited', level: 99, triggers: null }, null, null, null],
            },
        };
        mocks.characterData = {
            characterItems: [],
            characterAbilities: [
                { abilityHrid: '/abilities/poke', level: 7 },
                { abilityHrid: '/abilities/scratch', level: 8 },
                { abilityHrid: '/abilities/smack', level: 9 },
            ],
        };
        mocks.wornEquipment = new Map([
            [
                '/item_locations/head',
                { itemLocationHrid: '/item_locations/head', itemHrid: '/items/worn_helmet', enhancementLevel: 3 },
            ],
        ]);
        const piece = (slot, itemHrid, enhancementLevel) => ({
            itemLocationHrid: `/item_locations/${slot}`,
            itemHrid,
            enhancementLevel,
        });
        const sword = loadout(1, 'Stab', {
            equipment: [piece('main_hand', '/items/sword', 5), piece('head', '/items/iron_helmet', 2)],
            food: [{ itemHrid: '/items/bread' }, { itemHrid: '/items/cake' }],
            abilities: [{ abilityHrid: '/abilities/poke' }, { abilityHrid: '/abilities/scratch' }],
        });
        const bow = loadout(3, 'Mage', {
            equipment: [piece('two_hand', '/items/bow', 4)],
            food: [{ itemHrid: '' }, { itemHrid: '/items/cake' }],
            abilities: [{ abilityHrid: '/abilities/smack' }],
        });
        mocks.loadoutStore = {
            getAllSnapshots: () => [sword, bow],
            resolveEquipment: (snapshot) => snapshot.equipment.map((equip) => ({ ...equip })),
        };
        const before = structuredClone(mocks.editedDTOs);
        const builds = [];
        mocks.allZonesResultFor = (params) => {
            builds.push(structuredClone(params.playerDTOs[0]));
            return [];
        };
        mocks.realApplier = true;
        tickLoadout(1);
        tickLoadout(3);
        await press();
        mocks.gameData = { itemDetailMap: {} };

        const ability = (hrid, level) => ({ hrid, level, triggers: null });
        const slot = (hrid) => ({ hrid, triggers: null });
        expect(builds).toHaveLength(2);
        expect(builds[0].equipment).toEqual({
            '/equipment_types/main_hand': { hrid: '/items/sword', enhancementLevel: 5 },
            '/equipment_types/head': { hrid: '/items/iron_helmet', enhancementLevel: 2 },
        });
        expect(builds[0].food).toEqual([slot('/items/bread'), slot('/items/cake'), null]);
        expect(builds[0].abilities).toEqual([
            null,
            ability('/abilities/poke', 7),
            ability('/abilities/scratch', 8),
            null,
            null,
        ]);
        // The head slot the second loadout leaves blank keeps what is worn, not Configure's or the first loadout's
        expect(builds[1].equipment).toEqual({
            '/equipment_types/two_hand': { hrid: '/items/bow', enhancementLevel: 4 },
            '/equipment_types/head': { hrid: '/items/worn_helmet', enhancementLevel: 3 },
        });
        expect(builds[1].food).toEqual([null, slot('/items/cake'), null]);
        expect(builds[1].abilities).toEqual([null, ability('/abilities/smack', 9), null, null, null]);
        expect(builds.map((dto) => dto.drinks)).toEqual([
            [null, null, null],
            [null, null, null],
        ]);
        expect(mocks.editedDTOs).toEqual(before);
    });

    test('one sweep per loadout, each cell from its own run, best tier and best loadout marked', async () => {
        tickLoadout(1);
        tickLoadout(2);
        tickLoadout(3);
        const meta = ui._allZonesSnapshotMeta;
        const stored = new Map(mocks.store);
        await press();

        expect(mocks.allZonesArgsLog.map((p) => wornLoadout(p).id)).toEqual([1, 2, 3]);
        expect(mocks.allZonesArgsLog.every((p) => p.useEarlyExit === ui._earlyExitEnabled)).toBe(true);
        expect(mocks.allZonesArgsLog.every((p) => p.playerHrid === 'player1')).toBe(true);
        expect(heads()).toEqual(['Planet', 'Stab (1)', 'Stab (2)', 'Mage']);
        // Eyes: 1 and 3 tie at 3,000 XP/hr
        expect(texts('Eyes')).toEqual(['3.0K T1 ★', '2.0K T0', '3.0K T0 ★']);
        // Swamp: a loadout earning nothing shows 0, not a blank
        expect(texts('Swamp')).toEqual(['2.0K T0', '5.0K T0 ★', '0 T0']);
        // Session only: the saved All Zones snapshot and its bookkeeping are untouched
        expect(ui._allZonesSnapshotMeta).toBe(meta);
        expect(mocks.store).toEqual(stored);
        expect(status()).toContain('3 of 3 loadouts');
    });

    test('a loadout deleted after ticking is not run on current gear; a renamed one is found by id', async () => {
        tickLoadout(1);
        tickLoadout(2);
        tickLoadout(3);
        mocks.loadoutStore = { getAllSnapshots: () => [loadout(1, 'Poke'), loadout(3, 'Mage')] };
        mocks.loadoutUpdateListeners.forEach((fn) => fn());
        expect($('#mwi-csim-grid-loadouts').textContent).toContain('Stab (deleted)');
        await press();
        expect(mocks.allZonesArgsLog.map((p) => wornLoadout(p).id)).toEqual([1, 3]);
        expect(heads()).toEqual(['Planet', 'Poke', 'Stab', 'Mage']);
        expect(texts('Eyes')[1]).toBe('deleted');
        expect(cells('Eyes')[1].querySelector('button')).toBeNull();
        expect(cells('Eyes')[1].title).toContain('deleted');
    });

    test('Stop keeps the finished loadouts and says the rest were not run', async () => {
        let reject;
        mocks.allZonesResultFor = (params) =>
            wornLoadout(params).id === 1 ? sweep(params) : new Promise((_, no) => (reject = no));
        mocks.onCancelZones = () => reject?.(new Error('Cancelled'));
        tickLoadout(1);
        tickLoadout(2);
        tickLoadout(3);
        await press();
        $('#mwi-csim-stop').click();
        await settle();
        expect(mocks.allZonesArgsLog).toHaveLength(2);
        expect(texts('Eyes')).toEqual(['3.0K T1', 'not run', 'not run']);
        expect(status()).toContain('cancelled');
        expect(status()).toContain('1 of 3');
        expect(ui.isRunning).toBe(false);
    });

    test('Stop before any loadout finished shows no grid, and not the last run’s grid either', async () => {
        tickLoadout(1);
        tickLoadout(2);
        await press();
        let reject;
        mocks.allZonesResultFor = () => new Promise((_, no) => (reject = no));
        mocks.onCancelZones = () => reject?.(new Error('Cancelled'));
        await press();
        $('#mwi-csim-stop').click();
        await settle();
        expect(results().style.display).toBe('none');
        expect(ui._gridRun).toBeNull();
        expect(status()).toBe('Simulation cancelled.');
    });

    test('failed zones are told apart from skipped tiers, and a failed sweep fails its column alone', async () => {
        const eyes = '/actions/combat/eyes';
        const swamp = '/actions/combat/swamp';
        xpTable[1] = { [eyes]: [1000], [swamp]: [] };
        mocks.allZonesResultFor = (params) => {
            if (wornLoadout(params).id === 3) throw new Error('worker died');
            const out = sweep(params);
            if (wornLoadout(params).id === 1) {
                out.failedZones = [
                    { zoneHrid: swamp, difficultyTier: 0 },
                    { zoneHrid: swamp, difficultyTier: 1 },
                ];
                out.failedReason = 'boom';
            }
            return out;
        };
        tickLoadout(1);
        tickLoadout(2);
        tickLoadout(3);
        await press();
        expect(texts('Swamp')).toEqual(['failed', '5.0K T0', 'failed']);
        expect(texts('Eyes')).toEqual(['1.0K T0', '2.0K T0 ★', 'failed']);
        expect(cells('Eyes')[0].querySelector('button').title).toContain('1 tier(s) skipped');
        expect(cells('Eyes')[2].title).toContain('worker died');
        expect(status()).toContain('2 zone/tier run(s) failed to simulate: boom');
    });

    test('a cell with a failed tier is marked, and the line under the grid says what the mark means', async () => {
        const eyes = '/actions/combat/eyes';
        xpTable[1] = { [eyes]: [1000] };
        mocks.allZonesResultFor = (params) => {
            const out = sweep(params);
            out.failedZones = [{ zoneHrid: eyes, difficultyTier: 1 }];
            return out;
        };
        tickLoadout(1);
        await press();
        expect(cells('Eyes')[0].querySelector('[data-grid-partial]')).not.toBeNull();
        expect($('[data-grid-foot]').textContent).toContain('! = a tier failed to simulate there');
    });

    test('a run that turns out not to be your own character alone is refused, not simmed', async () => {
        tickLoadout(1);
        mocks.editedDTOs = null;
        await press();
        expect(mocks.allZonesArgsLog).toHaveLength(0);
        expect(status()).toContain('only for your own character');
    });

    test('profit: least negative wins, unpriced is flagged, and no revenue is no figure', async () => {
        mocks.revenueFor = (simResult) => {
            const id = simResult.tag.split('|')[0];
            if (id === '3') throw new Error('no market data');
            return {
                netPerHour: id === '1' ? -100 : -50,
                unpricedDrops: id === '2' ? ['/items/x'] : [],
            };
        };
        xpTable[1]['/actions/combat/eyes'] = [1000];
        tickLoadout(1);
        tickLoadout(2);
        tickLoadout(3);
        await press();
        show('profit');
        const row = texts('Eyes');
        expect(row[0]).toContain('-2.4K T0');
        expect(row[0]).not.toContain('★');
        expect(row[1]).toContain('-1.2K T0 ★');
        expect(cells('Eyes')[1].querySelector('button').innerHTML).toContain('≥');
        expect(row[2]).toBe('no price');
    });

    test('a zone the build dies in is marked, and a loadout naming gear no longer owned says so', async () => {
        mocks.characterData = { characterItems: [{ itemHrid: '/items/kept', count: 1 }] };
        mocks.gameData = { itemDetailMap: { '/items/sold': { name: 'Sold Spear' } } };
        mocks.loadoutStore = {
            getAllSnapshots: () => [
                loadout(1, 'Stab', { equipment: [{ itemHrid: '/items/sold' }] }),
                loadout(3, 'Mage', { equipment: [{ itemHrid: '/items/kept' }] }),
            ],
        };
        mocks.allZonesResultFor = (params) =>
            sweep(params).map((r) => (r && wornLoadout(params).id === 1 ? { ...r, deaths: { player1: 5 } } : r));
        tickLoadout(1);
        tickLoadout(3);
        await press();
        mocks.gameData = { itemDetailMap: {} };
        expect(notes()).toEqual(['gear not owned: Sold Spear']);
        cells('Eyes')[0].querySelector('button').click();
        expect($('[data-grid-gear]').textContent).toBe('gear not owned: Sold Spear');
        $('#mwi-csim-grid-back').click();
        expect(texts('Eyes')[0]).toContain('dies 0.50/h');
        expect(texts('Eyes')[1]).not.toContain('dies');
    });

    test('a character switch mid-run publishes nothing', async () => {
        mocks.allZonesResultFor = (params) => {
            if (wornLoadout(params).id === 2) mocks.characterId = 'char2';
            return sweep(params);
        };
        tickLoadout(1);
        tickLoadout(2);
        tickLoadout(3);
        await press();
        expect(mocks.allZonesArgsLog).toHaveLength(2);
        expect(ui._gridRun).toBeNull();
        expect($('[data-grid-wrap]')).toBeNull();
    });

    test('closing and reopening the panel keeps the grid and the ticks', async () => {
        tickLoadout(1);
        tickLoadout(3);
        await press();
        $('#mwi-csim-close').click();
        ui.show();
        await settle();
        expect(heads()).toEqual(['Planet', 'Stab (1)', 'Mage']);
        expect($$('[data-grid-loadout]').map((box) => box.checked)).toEqual([true, false, true]);
    });

    test('a cell opens its own full results without becoming the latest run, and Back restores the grid', async () => {
        mocks.simResult = { experienceGained: {}, deaths: {}, encounters: 1, numberOfPlayers: 1 };
        // An earlier single run, with its history entry, that must not leak into the cell's view
        ui._simHistory = [{ label: 'Earlier run', simResult: mocks.simResult, hours: 3, gameData: mocks.gameData }];
        ui._activeDetailIndex = 0;
        ui._comparisonBaseline = 0;
        ui._lastSimResult = mocks.simResult;
        tickLoadout(1);
        tickLoadout(2);
        await press();
        const spy = vi.spyOn(ui, '_renderResultsSummary');
        show('profit');
        show('xp');
        cells('Swamp')[1].querySelector('button').click();

        expect($('[data-grid-title]').textContent).toBe('Stab (2) · Swamp T0');
        expect(spy.mock.calls.at(-1)[0].simResult.tag).toBe('2|/actions/combat/swamp|0');
        expect(spy.mock.calls.at(-1)[0].hours).toBe(mocks.allZonesArgsLog[0].hours);
        expect(results().textContent).not.toContain('Earlier run');
        expect($('#mwi-csim-history-clear')).toBeNull();
        expect($('#mwi-csim-baseline-select')).toBeNull();
        expect(ui._lastSimResult).toBe(mocks.simResult);
        expect(ui._simHistory).toHaveLength(1);
        expect(ui._activeDetailIndex).toBe(0);

        $('#mwi-csim-grid-back').click();
        expect(heads()).toEqual(['Planet', 'Stab (1)', 'Stab (2)']);
        expect($('#mwi-csim-grid-show').value).toBe('xp');
        spy.mockRestore();
    });

    test('a pricing change redraws the open cell at the new price, and the grid behind it', async () => {
        let price = 10;
        mocks.revenueFor = () => ({ netPerHour: price });
        tickLoadout(1);
        tickLoadout(2);
        await press();
        show('profit');
        cells('Swamp')[0].querySelector('button').click();
        price = 20;
        await pricingChanged();
        expect($('#mwi-csim-grid-back')).not.toBeNull();
        $('#mwi-csim-grid-back').click();
        expect(texts('Eyes')[0]).toContain('480');
        price = 30;
        await pricingChanged();
        expect(texts('Eyes')[0]).toContain('720');
    });

    test('an older All Zones table cannot redraw over the grid', async () => {
        tickLoadout(1);
        tickLoadout(2);
        await press();
        await ui._displayAllZonesResults([], 10, mocks.gameData, 'player1');
        expect($('[data-grid-wrap]')).not.toBeNull();
    });

    test('a later single run replaces the grid and its open cell', async () => {
        tickLoadout(1);
        tickLoadout(2);
        await press();
        cells('Eyes')[0].querySelector('button').click();
        tickBox('#mwi-csim-allzones-group', false);
        mocks.simResult = { experienceGained: {}, deaths: {}, encounters: 1, numberOfPlayers: 1 };
        const zone = $('#mwi-csim-zone');
        zone.innerHTML = '<option value="/actions/combat/eyes">Eyes</option>';
        zone.value = '/actions/combat/eyes';
        await press();
        expect(ui._gridRun).toBeNull();
        expect(ui._gridDetailEntry).toBeNull();
        expect($('#mwi-csim-grid-back')).toBeNull();
    });

    test('the ticks are grayed with a reason for dungeons, a party, or someone else’s build', async () => {
        const row = () => $('#mwi-csim-grid-loadouts');
        tickLoadout(1);
        tickLoadout(2);
        const expectOff = async (reason) => {
            expect(row().querySelector('[data-grid-hint]').textContent).toContain(reason);
            expect($$('[data-grid-loadout]').every((box) => box.disabled)).toBe(true);
            mocks.allZonesArgsLog.length = 0;
            mocks.allZonesResultFor = () => [];
            await press();
            expect(mocks.allZonesArgsLog.every((p) => !p.playerDTOs[0].appliedLoadout)).toBe(true);
            expect(ui._gridRun).toBeNull();
        };
        tickBox('#mwi-csim-allzones-dungeons');
        await expectOff('dungeons');
        tickBox('#mwi-csim-allzones-dungeons', false);

        mocks.editorSelfHrid = null;
        tickBox('#mwi-csim-allzones-solo');
        await expectOff('your own character');
        mocks.editorSelfHrid = 'player1';

        mocks.editedDTOs = { player1: { hrid: 'player1', equipment: {} }, player2: { hrid: 'player2' } };
        mocks.editorOptions.onRender();
        expect(row().textContent).toContain('party loaded');
    });

    test('the cell opens the tier it shows even if the volume cap has moved since it was drawn', async () => {
        // Tier 0 sells a throttled item, so the cap arriving later would re-pick tier 1
        mocks.revenueFor = (simResult) => {
            const tier = Number(simResult.tag.split('|')[2]);
            return {
                netPerHour: tier === 0 ? 100 : 60,
                dropEntries: [{ itemHrid: tier === 0 ? '/items/thin' : '/items/thick', countPerHour: 1 }],
            };
        };
        tickLoadout(1);
        tickLoadout(2);
        await press();
        show('profit');
        const button = cells('Eyes')[0].querySelector('button');
        liquidity.throttleByItem['/items/thin'] = 0.1;
        button.click();
        delete liquidity.throttleByItem['/items/thin'];
        expect($('[data-grid-title]').textContent).toBe('Stab (1) · Eyes T0');
    });

    test('every column is priced after the last sweep, so they share one set of prices', async () => {
        let price = 1;
        mocks.revenueFor = () => ({ netPerHour: price });
        mocks.allZonesResultFor = (params) => {
            price = wornLoadout(params).id * 10;
            return sweep(params);
        };
        tickLoadout(1);
        tickLoadout(2);
        await press();
        show('profit');
        expect(texts('Eyes')).toEqual(['480 T0 ★', '480 T0 ★']);
    });

    test('max-tier food substitutes into each loadout’s own food', async () => {
        const bread = { hrid: '/items/bread', triggers: null };
        const cake = { hrid: '/items/cake', triggers: null };
        mocks.gameData = {
            itemDetailMap: Object.fromEntries(
                [
                    ['/items/bread', 'Bread', 10, 50],
                    ['/items/cake', 'Cake', 70, 700],
                ].map(([hrid, name, level, hitpointRestore]) => [
                    hrid,
                    {
                        hrid,
                        name,
                        itemLevel: level,
                        categoryHrid: '/item_categories/food',
                        consumableDetail: { hitpointRestore, usableInActionTypeMap: { [COMBAT]: true } },
                    },
                ])
            ),
        };
        mocks.itemPrices = { '/items/bread': 100, '/items/cake': 400 };
        mocks.loadoutFood = { Stab: [bread], Mage: [cake] };
        ui._maxTierFoodEnabled = true;
        tickLoadout(1);
        tickLoadout(3);
        await press();
        mocks.gameData = { itemDetailMap: {} };
        mocks.loadoutFood = null;
        mocks.itemPrices = {};
        ui._maxTierFoodEnabled = false;
        expect(mocks.allZonesArgsLog.map((p) => p.playerDTOs[0].food.map((f) => f.hrid))).toEqual([
            ['/items/cake'],
            ['/items/cake'],
        ]);
        expect(results().textContent).toContain('max-tier food');
        expect($('[data-grid-foot]').textContent).toContain('max-tier food then swaps the food');
        cells('Eyes')[0].querySelector('button').click();
        expect($('[data-grid-food]').textContent).toBe('max-tier food: Bread → Cake');
        $('#mwi-csim-grid-back').click();
        cells('Eyes')[1].querySelector('button').click();
        expect($('[data-grid-food]').textContent).toContain('nothing to substitute');
    });

    test('a saved All Zones snapshot is not rewritten by a grid or a pricing change while it shows', async () => {
        mocks.allZonesResultFor = (params) => params.zones.map((task) => sim(1, task));
        await press();
        expect(ui._allZonesSnapshotMeta).not.toBeNull();
        const meta = { ...ui._allZonesSnapshotMeta };
        const stored = JSON.stringify([...mocks.store]);
        expect(stored).toContain('/actions/combat/eyes');
        mocks.revenueFor = () => ({ netPerHour: 999 });
        mocks.allZonesResultFor = sweep;
        tickLoadout(1);
        tickLoadout(2);
        await press();
        await pricingChanged();
        expect(JSON.stringify([...mocks.store])).toBe(stored);
        expect(ui._allZonesSnapshotMeta).toEqual(meta);
    });

    test('dungeons the Bestiary planner adds are left out of the grid', async () => {
        mocks.zones = [...mocks.zones, { hrid: '/actions/combat/den', name: 'Den', isDungeon: true, maxSpawnCount: 1 }];
        ui._includeDungeons = true;
        tickLoadout(1);
        tickLoadout(2);
        await press();
        ui._includeDungeons = false;
        expect(mocks.allZonesArgsLog[0].zones.map((z) => z.zoneHrid)).not.toContain('/actions/combat/den');
        expect($$('[data-grid-wrap] tbody tr')).toHaveLength(2);
        expect($('[data-grid-foot]').textContent).toContain('Dungeons are left out');
    });

    test('a character switch teardown forgets the ticks and the grid', async () => {
        tickLoadout(1);
        tickLoadout(2);
        await press();
        ui.destroy();
        expect(ui._gridRun).toBeNull();
        expect(ui._gridTicks.size).toBe(0);
    });
});

/** A queued single-zone run and the grid share one Results view; the worst failure is one drawn as the other */
describe('loadouts grid beside the run queue', () => {
    const $ = (selector) => ui.panel.querySelector(selector);
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const click = async (selector) => {
        $(selector).click();
        await settle();
    };
    const tickBox = (selector, on = true) => {
        const box = $(selector);
        box.checked = on;
        box.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const allZones = (on) => tickBox('#mwi-csim-allzones-group', on);
    const tickLoadouts = () => [1, 3].forEach((id) => tickBox(`[data-grid-loadout="id:${id}"]`));
    const statusOf = (number) => $(`[data-queue-entry="${number}"] [data-queue-status]`)?.textContent || '';
    const run = (xp) => ({
        simulatedTime: 10 * 3600 * 1e9,
        experienceGained: { player1: { attack: xp * 10 } },
        deaths: {},
        encounters: 100,
        numberOfPlayers: 1,
    });
    /** Held work: each call waits in `held` until the test lets it go */
    let held;
    const hold = (value) => new Promise((resolve, reject) => held.push({ resolve: () => resolve(value), reject }));
    const release = async () => {
        held.shift().resolve();
        await settle();
    };
    const addToQueue = async () => {
        allZones(false);
        $('#mwi-csim-zone').value = '/actions/combat/eyes';
        await click('#mwi-csim-queue-add');
        allZones(true);
    };

    beforeEach(async () => {
        held = [];
        mocks.characterId = 'char1';
        mocks.zones = [{ hrid: '/actions/combat/eyes', name: 'Eyes', maxSpawnCount: 3, maxDifficulty: 0 }];
        mocks.editedDTOs = { player1: { hrid: 'player1', equipment: {} } };
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Ann' };
        mocks.characterData = { characterItems: [] };
        mocks.loadoutStore = { getAllSnapshots: () => [loadout(1, 'Stab'), loadout(3, 'Mage')] };
        mocks.loadoutUpdateListeners = [];
        mocks.loadoutApplications = [];
        mocks.allZonesArgsLog.length = 0;
        mocks.allZonesResultFor = (params) => params.zones.map(() => run(1000));
        mocks.revenueFor = () => ({ netPerHour: 0, costPerHour: 0, revenuePerHour: 0 });
        mocks.onCancelZones = null;
        mocks.simRuns = 0;
        mocks.simResult = run(7000);
        // The panel is one object: boxes the tests above left ticked outlive `destroy`
        ui._allZonesMode = null;
        ui.buildPanel();
        await settle();
        allZones(true);
        $('#mwi-csim-zone').innerHTML = '<option value="/actions/combat/eyes">Eyes</option>';
    });

    afterEach(() => {
        allZones(false);
        ui.destroy?.();
        vi.useRealTimers();
        mocks.simResult = null;
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.characterData = null;
        mocks.loadoutStore = null;
        mocks.allZonesResultFor = null;
        mocks.revenueFor = null;
        mocks.onCancelZones = null;
    });

    test('a queued run finishing under the grid leaves the grid as drawn', async () => {
        await addToQueue();
        tickLoadouts();
        await click('#mwi-csim-run');
        const table = $('[data-grid-wrap]');
        const grid = ui._gridRun;
        await click('[data-queue-action="run"]');
        expect(statusOf(1)).toContain('done');
        expect($('[data-grid-wrap]')).toBe(table);
        expect(ui._gridRun).toBe(grid);
        expect(ui._minimizedSummary()).toBe('Last: loadout grid, 2 loadouts');
    });

    test('a queued run finishing under an open cell leaves the cell open', async () => {
        await addToQueue();
        tickLoadouts();
        await click('#mwi-csim-run');
        mocks.simResult = hold(run(7000));
        await click('[data-queue-action="run"]');
        await click('[data-grid-wrap] tbody td:not(:first-child) button');
        const back = $('#mwi-csim-grid-back');
        const title = $('[data-grid-title]').textContent;
        await release();
        expect(statusOf(1)).toContain('done');
        expect($('#mwi-csim-grid-back')).toBe(back);
        expect($('[data-grid-title]').textContent).toBe(title);
        await click('#mwi-csim-grid-back');
        expect($('[data-grid-wrap]')).not.toBeNull();
    });

    test('a queued run opened over the grid leads back to it, repriced, and the footer follows', async () => {
        await addToQueue();
        tickLoadouts();
        await click('#mwi-csim-run');
        await click('[data-queue-action="run"]');
        const grid = ui._gridRun;
        await click('[data-queue-action="open"]');
        expect(ui._activeResultKind).toBe('single');
        expect($('[data-grid-wrap]')).toBeNull();
        expect($('[data-grid-title]')).toBeNull();
        expect($('#mwi-csim-status').textContent).toMatch(/^Queue run 1 · Eyes/);
        // Prices move while the run is read: only the run is repriced then
        mocks.revenueFor = () => ({ netPerHour: 5000, costPerHour: 0, revenuePerHour: 5000 });
        ui._redisplayLastResults();
        await click('#mwi-csim-grid-back');
        expect(ui._gridRun).toBe(grid);
        expect(ui._activeResultKind).toBe('grid');
        expect($('#mwi-csim-status').textContent).toBe('Last: loadout grid, 2 loadouts');
        const show = $('#mwi-csim-grid-show');
        show.value = 'profit';
        show.dispatchEvent(new Event('change', { bubbles: true }));
        expect($('[data-grid-open]').textContent).toContain('120');
    });

    test('a run pressed with Simulate drops the grid, so nothing leads back to it', async () => {
        tickLoadouts();
        await click('#mwi-csim-run');
        allZones(false);
        $('#mwi-csim-zone').value = '/actions/combat/eyes';
        await click('#mwi-csim-run');
        expect(ui._activeResultKind).toBe('single');
        expect($('#mwi-csim-grid-back')).toBeNull();
    });

    test('Open on a queued run replaces an open grid cell with that run', async () => {
        await addToQueue();
        await click('[data-queue-action="run"]');
        tickLoadouts();
        await click('#mwi-csim-run');
        await click('[data-grid-wrap] tbody td:not(:first-child) button');
        expect($('#mwi-csim-grid-back')).not.toBeNull();
        await click('[data-queue-action="open"]');
        expect($('[data-grid-title]')).toBeNull();
        expect($('[data-grid-wrap]')).toBeNull();
        expect(ui._activeResultKind).toBe('single');
        expect(ui._gridDetailEntry).toBeNull();
    });

    test('Simulate is off during a queued run, so no sweep starts beside it', async () => {
        await addToQueue();
        tickLoadouts();
        mocks.simResult = hold(run(7000));
        await click('[data-queue-action="run"]');
        mocks.onCancelZones = () => held.shift().reject(new Error('Cancelled'));
        expect($('#mwi-csim-run').disabled).toBe(true);
        await click('#mwi-csim-run');
        expect(mocks.allZonesArgsLog).toHaveLength(0);
        await click('#mwi-csim-stop');
        expect(statusOf(1)).toBe('waiting');
    });

    test('a queued start waits through every loadout sweep, and Open waits too', async () => {
        await addToQueue();
        await click('[data-queue-action="run"]');
        await addToQueue();
        tickLoadouts();
        const reasons = [];
        mocks.allZonesResultFor = (params) => {
            reasons.push(ui._simStartBlock()?.reason);
            return hold(params.zones.map(() => run(1000)));
        };
        await click('#mwi-csim-run');
        vi.useFakeTimers();
        const tick = (ms) => vi.advanceTimersByTimeAsync(ms);
        const waiting = () => {
            expect(mocks.simRuns).toBe(1);
            expect(statusOf(2)).toBe('waiting');
            expect($('#mwi-csim-queue').textContent).toContain('A simulation is already running.');
        };
        $('[data-queue-action="run"]').click();
        await tick(0);
        waiting();
        $('[data-queue-action="open"]').click();
        await tick(0);
        expect(ui.panel.textContent).toContain('Open it once the running simulation ends.');
        held.shift().resolve();
        await tick(2000);
        waiting();
        // The second sweep was started by the first one's end, with the panel still marked running
        expect(reasons).toEqual(['A simulation is already running.', 'A simulation is already running.']);
        held.shift().resolve();
        await tick(0);
        const table = $('[data-grid-wrap]');
        await tick(2000);
        expect(mocks.simRuns).toBe(2);
        expect(statusOf(2)).toContain('done');
        expect($('[data-grid-wrap]')).toBe(table);
    });

    test('a grid stopped with nothing finished does not hide the next queued run', async () => {
        await addToQueue();
        tickLoadouts();
        mocks.allZonesResultFor = () => Promise.reject(new Error('Cancelled'));
        await click('#mwi-csim-run');
        expect(ui._gridRun).toBeNull();
        await click('[data-queue-action="run"]');
        expect($('#mwi-csim-results').style.display).toBe('block');
        expect(ui._activeResultKind).toBe('single');
    });
});
