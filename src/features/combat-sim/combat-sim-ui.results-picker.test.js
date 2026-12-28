/** @vitest-environment happy-dom */

/**
 * Combat Sim panel: the "Showing" picker on Results, and the one path every way of opening a saved run takes. Runs are
 * made with the real Simulate and queue buttons and every switch is a real control. The mocks are the ones
 * `combat-sim-ui.loadout-grid.test.js` builds the panel with.
 *
 * The worst failure is one run's figures shown as another's; a press that does nothing is mild.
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
        getZonesThatDropItem: () => mocks.seekZones || [],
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
const { SIM_PHONE_CSS } = await import('./sim-phone-layout.js');

const EYES = '/actions/combat/eyes';
const loadout = (id, name) => ({ id, name, actionTypeHrid: '/action_types/combat', equipment: [] });
const settle = async () => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const $ = (selector) => ui.panel.querySelector(selector);
const $$ = (selector) => [...ui.panel.querySelectorAll(selector)];
const click = async (target) => {
    const element = typeof target === 'string' ? $(target) : target;
    element.click();
    await settle();
};
const change = async (select, value) => {
    select.value = String(value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
};
const tickBox = (selector, on = true) => {
    const box = $(selector);
    box.checked = on;
    box.dispatchEvent(new Event('change', { bubbles: true }));
};

const results = () => $('#mwi-csim-results');
const picker = () => $('#mwi-csim-run-picker');
const select = () => $('select[data-run-picker]');
const prev = () => $('button[data-run-picker="prev"]');
const next = () => $('button[data-run-picker="next"]');
/** Encounters/hr as drawn: every run below has its own, so this says whose figures are on screen */
const shownEph = () =>
    [...results().querySelectorAll('span')]
        .find((span) => span.textContent === 'Encounters/hr')
        ?.nextElementSibling.firstChild.textContent.trim();
const revenueText = () => results().textContent;

/** The baseline delta beside Encounters/hr, from the two runs' real figures */
const ephDelta = () =>
    [...results().querySelectorAll('span')]
        .find((span) => span.textContent === 'Encounters/hr')
        ?.nextElementSibling.textContent.replace(shownEph(), '')
        .trim();
const footer = () => $('#mwi-csim-status').textContent;
/** Held work: each call waits in `held` until the test lets it go */
let held;
const hold = (value) => new Promise((resolve) => held.push(() => resolve(value)));
const release = async () => {
    held.shift()();
    await settle();
};

const result = (eph, players = 1, over = {}) => ({
    encounters: eph * 10,
    numberOfPlayers: players,
    simulatedTime: 10 * 3600 * 1e9,
    deaths: {},
    experienceGained: Object.fromEntries(
        Array.from({ length: players }, (_, i) => [`player${i + 1}`, { attack: 1000 * (i + 1) }])
    ),
    totalDamageDealt: {},
    consumablesUsed: {},
    ...over,
});
const simulate = async (eph, players = 1) => {
    mocks.simResult = result(eph, players);
    await click('#mwi-csim-run');
};
const threeRuns = async () => {
    for (const eph of [11, 22, 33]) await simulate(eph);
};
const party = (...names) => {
    mocks.editedDTOs = Object.fromEntries(
        names.map((_, i) => [`player${i + 1}`, { hrid: `player${i + 1}`, equipment: {} }])
    );
    mocks.playerNames = Object.fromEntries(names.map((name, i) => [`player${i + 1}`, name]));
};
const activeTabName = () =>
    $$('#mwi-csim-results [data-tab]').find((tab) => tab.style.fontWeight === '700')?.textContent;

describe('the Results "Showing" picker', () => {
    beforeEach(async () => {
        held = [];
        mocks.characterId = 'char1';
        mocks.zones = [{ hrid: EYES, name: 'Eyes', maxSpawnCount: 3, maxDifficulty: 0 }];
        party('Ann');
        mocks.editorSelfHrid = 'player1';
        mocks.editorActivePlayer = 'player1';
        mocks.editorSoloMode = false;
        mocks.editorLoadoutNameFor = {};
        mocks.characterData = { characterItems: [] };
        mocks.gameData = { itemDetailMap: {} };
        mocks.loadoutStore = { getAllSnapshots: () => [loadout(1, 'Stab'), loadout(3, 'Mage')] };
        mocks.loadoutUpdateListeners = [];
        mocks.loadoutApplications = [];
        mocks.allZonesArgsLog.length = 0;
        mocks.allZonesResultFor = (params) => params.zones.map(() => result(5));
        mocks.revenueFor = () => ({ netPerHour: 0, costPerHour: 0, revenuePerHour: 0 });
        mocks.drops = new Map([['/items/log', 1000]]);
        mocks.prices = { '/items/log': { bid: 10, ask: 20 } };
        mocks.pricingMode = 'hybrid';
        ui._allZonesMode = null;
        ui.buildPanel();
        await settle();
        $('#mwi-csim-zone').innerHTML = `<option value="${EYES}">Eyes</option>`;
        $('#mwi-csim-hours').value = '10';
    });

    afterEach(async () => {
        tickBox('#mwi-csim-allzones-group', false);
        ui.destroy();
        await settle();
        vi.useRealTimers();
        document.body.innerHTML = '';
        mocks.simResult = null;
        mocks.editedDTOs = null;
        mocks.loadoutStore = null;
        mocks.allZonesResultFor = null;
        mocks.revenueFor = null;
        mocks.drops = new Map();
        mocks.prices = {};
    });

    test('one saved run draws no row; the second draws it first, above Summary', async () => {
        await simulate(11);
        expect(picker()).toBeNull();
        await simulate(22);
        expect(results().firstElementChild).toBe(picker());
        expect(picker().textContent).toContain('Showing:');
        for (const [button, label] of [
            [prev(), 'Previous run'],
            [next(), 'Next run'],
        ]) {
            expect(button.title).toBe(label);
            expect(button.getAttribute('aria-label')).toBe(label);
        }
    });

    test('lists every run in saved order under the Baseline labels, queued and identical ones included', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-05-01T10:00:00Z'));
        await simulate(11);
        await simulate(22);
        await click('#mwi-csim-queue-add');
        await click('#mwi-csim-queue-add');
        mocks.simResult = result(33);
        await click('[data-queue-action="run"]');

        const labels = [...select().options].map((option) => option.textContent);
        expect(labels).toHaveLength(4);
        expect(labels[0]).toBe(labels[1]);
        expect(labels[2]).toContain('Queue 1');
        expect(labels).toEqual([...$('#mwi-csim-baseline-select').options].map((option) => option.textContent));
        expect(select().options[2].title).toBe(ui._historyEntryLabel(ui._simHistory[2]).title);
        expect(select().title).toBe(ui._historyEntryLabel(ui._simHistory[1]).title);
        // Identical labels still name different runs
        await change(select(), 0);
        expect(shownEph()).toBe('11');
    });

    test('choosing and the arrows show the run; the arrows stop at the ends', async () => {
        await threeRuns();
        expect(shownEph()).toBe('33');
        expect(next().disabled).toBe(true);
        expect(prev().disabled).toBe(false);

        await click(prev());
        expect(shownEph()).toBe('22');
        await click(prev());
        expect(shownEph()).toBe('11');
        expect(prev().disabled).toBe(true);
        await click(prev());
        expect(shownEph()).toBe('11');
        await click(next());
        expect(shownEph()).toBe('22');
        await change(select(), 2);
        expect(shownEph()).toBe('33');
        expect(select().value).toBe('2');
        expect(ui._lastSimResult).toBe(ui._simHistory[2].simResult);
    });

    test('baseline and comparison rows stay as they were and the deltas follow the shown run', async () => {
        await threeRuns();
        await click('[data-add-comparison="1"]');
        const rows = () => $$('tr[data-history-idx]').map((row) => row.dataset.historyIdx);
        const before = { rows: rows(), baseline: ui._comparisonBaseline, slots: [...ui._comparisonSlots] };
        await change(select(), 2);
        expect(ephDelta()).toBe('(+22)');
        await change(select(), 1);
        expect(ephDelta()).toBe('(+11)');
        await change(select(), 0);
        expect(ephDelta()).toBe('');
        expect({ rows: rows(), baseline: ui._comparisonBaseline, slots: ui._comparisonSlots }).toEqual(before);
        expect($('#mwi-csim-baseline-select').value).toBe('0');
    });

    test('a table row and an "Other runs" row open their run, repriced runs included', async () => {
        await threeRuns();
        const other = $('[data-other-run="1"]');
        expect(other.style.cursor).toBe('pointer');
        expect(other.title).toContain('Show');
        await click(other);
        expect(shownEph()).toBe('22');
        expect(ui._lastSimResult).toBe(ui._simHistory[1].simResult);
        expect(ui._comparisonSlots).toEqual([]);
        await click('tr[data-history-idx="0"]');
        expect(shownEph()).toBe('11');
        expect(ui._lastSimResult).toBe(ui._simHistory[0].simResult);
    });

    test('+ compare and delete on an "Other runs" row do not also open it', async () => {
        await threeRuns();
        const draws = vi.spyOn(ui, '_showHistoryRun');
        await click('[data-other-run="1"] [data-add-comparison]');
        expect(ui._comparisonSlots).toEqual([1]);
        await click('[data-other-run="2"] [data-delete-history]');
        expect(ui._simHistory).toHaveLength(2);
        expect(draws).not.toHaveBeenCalled();
        draws.mockRestore();
    });

    test('a price change after switching reprices the run on screen', async () => {
        await threeRuns();
        await change(select(), 0);
        const atAsk = revenueText();
        await change($('select[data-mwi-pricing-side="sell"]'), 'instant');
        expect(mocks.pricingMode).not.toBe('hybrid');
        expect(shownEph()).toBe('11');
        expect(select().value).toBe('0');
        expect(revenueText()).not.toBe(atAsk);
    });

    test('a run on test-server rules is labeled, shown and not compared', async () => {
        await simulate(11);
        mocks.gameData = { itemDetailMap: {}, testRulesPreview: { target: 'x' } };
        await simulate(22);
        await change(select(), 0);
        expect($('[data-baseline-other-rules]')).toBeNull();
        await click(next());
        expect(shownEph()).toBe('22');
        expect($('[data-baseline-other-rules]')).not.toBeNull();
        expect(select().selectedOptions[0].textContent).toContain(TEST_RULES_LABEL);
    });

    test('keeps the tab being read, by player, and reads a solo run for its own player', async () => {
        party('Ann', 'Bo');
        await simulate(11, 2);
        await simulate(22, 2);
        await click('#mwi-csim-results [data-tab="player2"]');
        await click(prev());
        expect(shownEph()).toBe('11');
        expect(activeTabName()).toBe('Bo');

        mocks.editorSoloMode = true;
        await simulate(33);
        expect(activeTabName()).toBeUndefined();
        await change(select(), 1);
        await click('#mwi-csim-results [data-tab="player2"]');
        await change(select(), 2);
        expect(ui._activePlayerTab).toBe('player1');
        expect(shownEph()).toBe('33');
        expect($$('#mwi-csim-results [data-tab]')).toEqual([]);
    });

    test('follows the player into another slot, and takes the run own player when they were not in it', async () => {
        party('Ann', 'Bo');
        await simulate(11, 2);
        party('Bo', 'Ann');
        await simulate(22, 2);
        party('Ann', 'Cy');
        await simulate(33, 2);
        await change(select(), 0);
        await click('#mwi-csim-results [data-tab="player2"]');
        await click(next());
        expect(activeTabName()).toBe('Bo');
        await click(next());
        expect(activeTabName()).toBe('Ann');
    });

    test('keeps the All view and the fold of Comparison', async () => {
        party('Ann', 'Bo');
        await simulate(11, 2);
        await simulate(22, 2);
        await click('#mwi-csim-results [data-tab-all]');
        await click('[data-toggle="history-section"]');
        await click(prev());
        expect($('[data-all-players]')).not.toBeNull();
        expect($('#mwi-csim-history-section').style.display).toBe('none');
    });

    test('focus stays on the control used, and moves to the select when its arrow reaches the end', async () => {
        await threeRuns();
        prev().focus();
        await click(prev());
        expect(document.activeElement).toBe(prev());
        await click(prev());
        expect(document.activeElement).toBe(select());
        await change(select(), 1);
        expect(document.activeElement).toBe(select());
        next().focus();
        await click(next());
        expect(document.activeElement).toBe(select());
    });

    test('a foreground run: the hidden picker is refused and the results stay hidden', async () => {
        await threeRuns();
        const hidden = select();
        mocks.simResult = hold(result(44));
        await click('#mwi-csim-run');
        expect(results().style.display).toBe('none');
        await change(hidden, 0);
        expect(hidden.value).toBe('2');
        expect(results().style.display).toBe('none');
        expect(ui._activeDetailIndex).toBe(2);
        expect(ui.panel.textContent).toContain('Open it once the running simulation ends.');
        await release();
        expect(shownEph()).toBe('44');
    });

    test('a queued batch in the background leaves the chosen run, and the focus, where they are', async () => {
        await threeRuns();
        await click('#mwi-csim-queue-add');
        mocks.simResult = hold(result(44));
        await click('[data-queue-action="run"]');
        prev().focus();
        await click(prev());
        expect(shownEph()).toBe('22');
        await release();
        expect(select().options).toHaveLength(4);
        expect(shownEph()).toBe('22');
        expect(document.activeElement).toBe(prev());
    });

    test('a control for a deleted run does nothing but say so', async () => {
        await threeRuns();
        const stale = select();
        await click('[data-delete-history="0"]');
        const shown = shownEph();
        await change(stale, 0);
        expect(stale.value).toBe('2');
        expect(shownEph()).toBe(shown);
        expect(ui.panel.textContent).toContain('no longer kept');
        // A run still kept is found although its place moved
        await change(stale, 1);
        expect(shownEph()).toBe('22');
    });

    test('a run pushed out after the draw is not replaced by its neighbor', async () => {
        for (let i = 1; i <= 10; i++) await simulate(i);
        const stale = select();
        await simulate(11);
        await change(stale, 0);
        expect(shownEph()).toBe('11');
        expect(ui.panel.textContent).toContain('no longer kept');
        await change(stale, 4);
        expect(shownEph()).toBe('5');
    });

    test('no row over an All Zones table', async () => {
        await threeRuns();
        expect(picker()).not.toBeNull();
        tickBox('#mwi-csim-allzones-group');
        await click('#mwi-csim-run');
        expect(ui._activeResultKind).toBe('allZones');
        expect(picker()).toBeNull();
    });

    test('no row over a loadout grid or an open cell; a kept run opened over the grid has one', async () => {
        await simulate(11);
        await simulate(22);
        await click('#mwi-csim-queue-add');
        tickBox('#mwi-csim-allzones-group');
        for (const id of [1, 3]) tickBox(`[data-grid-loadout="id:${id}"]`);
        mocks.simResult = result(33);
        await click('#mwi-csim-run');
        expect($('[data-grid-wrap]')).not.toBeNull();
        expect(picker()).toBeNull();

        await click('[data-grid-wrap] tbody td:not(:first-child) button');
        expect($('#mwi-csim-grid-back')).not.toBeNull();
        expect(picker()).toBeNull();
        await click('#mwi-csim-grid-back');

        await click('[data-queue-action="run"]');
        expect(picker()).toBeNull();
        await click('[data-queue-action="open"]');
        expect(picker()).not.toBeNull();
        await click(prev());
        expect(shownEph()).toBe('22');
        await click('#mwi-csim-grid-back');
        expect(picker()).toBeNull();
    });

    test('a name with markup and quotes is text, not markup', async () => {
        mocks.editorLoadoutNameFor = { player1: 'Mage <b>"x" & \'y\'' };
        await simulate(11);
        await simulate(22);
        expect(select().options).toHaveLength(2);
        expect(select().querySelector('b')).toBeNull();
        expect(select().options[0].textContent).toContain('Mage <b>"x" & \'y\'');
        expect(select().options[0].title).toContain('Mage <b>"x" & \'y\'');
        expect(select().title).toContain('Mage <b>"x" & \'y\'');
    });

    test('during a Seek a switch is refused and the box, rows included, keeps the run on screen', async () => {
        await threeRuns();
        mocks.seekZones = [{ zoneHrid: EYES, difficultyTier: 0, zoneName: 'Eyes' }];
        ui._seekSelectedItem = { itemHrid: '/items/log', name: 'Log' };
        $('#mwi-csim-seek-input').value = 'Log';
        mocks.allZonesResultFor = () => hold([result(5)]);
        await click('#mwi-csim-seek-run');
        expect(ui.isRunning).toBe(true);
        const box = select();
        await change(box, 0);
        expect(box.value).toBe('2');
        await click('[data-other-run="1"]');
        expect(shownEph()).toBe('33');
        expect(ui.panel.textContent).toContain('Open it once the running simulation ends.');
        await release();
        await change(select(), 0);
        expect(shownEph()).toBe('11');
        mocks.seekZones = null;
    });

    test('a tab chosen in a party run comes back after passing through a solo run', async () => {
        party('Ann', 'Bo', 'Carol');
        await simulate(11, 3);
        mocks.editorSoloMode = true;
        await simulate(22);
        mocks.editorSoloMode = false;
        await change(select(), 0);
        await click('#mwi-csim-results [data-tab="player3"]');
        await click(next());
        expect(activeTabName()).toBeUndefined();
        await click(prev());
        expect(activeTabName()).toBe('Carol');
    });

    test('the All view comes back after passing through a solo run, one reached by Simulate included', async () => {
        party('Ann', 'Bo');
        await simulate(11, 2);
        await click('#mwi-csim-results [data-tab-all]');
        mocks.editorSoloMode = true;
        await simulate(22);
        expect($('[data-all-players]')).toBeNull();
        await click(prev());
        expect($('[data-all-players]')).not.toBeNull();
        await click(next());
        await click(prev());
        expect($('[data-all-players]')).not.toBeNull();
    });

    test('the footer follows the shown run, missing members and current pricing included', async () => {
        mocks.missingMembers = ['Cy'];
        await simulate(11);
        mocks.missingMembers = null;
        mocks.simResult = result(22);
        $('#mwi-csim-hours').value = '20';
        await click('#mwi-csim-run');
        expect(footer()).toContain('20 hours');
        await change(select(), 0);
        expect(footer()).toMatch(/^Simulation complete in .*: 10 hours/);
        expect(footer()).toContain('Missing: Cy');
        await click(next());
        expect(footer()).toContain('20 hours');
        expect(footer()).not.toContain('Missing');
    });

    test('the footer of a queued run names its queue entry, and a running batch keeps its own line', async () => {
        await simulate(11);
        await click('#mwi-csim-queue-add');
        mocks.simResult = result(22);
        await click('[data-queue-action="run"]');
        await change(select(), 1);
        expect(footer()).toMatch(/^Queue run 1 · Eyes/);
        await change(select(), 0);
        expect(footer()).toMatch(/^Simulation complete/);
        await click('#mwi-csim-queue-add');
        mocks.simResult = hold(result(33));
        await click('[data-queue-action="run"]');
        const during = footer();
        await change(select(), 1);
        expect(footer()).toBe(during);
        await release();
    });

    test('loadout and player names are text in the Baseline list, both table cells, Other runs and the pills', async () => {
        const name = 'A </option><b>x';
        party(name, 'Bo');
        mocks.editorLoadoutNameFor = { player1: name };
        for (const eph of [11, 22, 33]) await simulate(eph, 2);
        await click('[data-add-comparison="1"]');
        const places = {
            baselineOption: $('#mwi-csim-baseline-select').options[0],
            baselineCell: $('tr[data-history-idx="0"] td'),
            comparedCell: $('tr[data-history-idx="1"] td'),
            otherRun: $('[data-other-run="2"] span'),
            pill: $('#mwi-csim-results [data-tab="player1"]'),
        };
        for (const [where, element] of Object.entries(places)) {
            expect(element.textContent, where).toContain(name);
            expect(element.querySelector('b'), where).toBeNull();
        }
    });

    test('on a phone the arrows are touch targets and the select shrinks', async () => {
        expect(SIM_PHONE_CSS).toMatch(/#mwi-csim-run-picker button \{ min-width: 34px !important;/);
        expect(SIM_PHONE_CSS).toMatch(/#mwi-csim-run-picker select \{ min-height: 34px !important; \}/);
        await simulate(11);
        await simulate(22);
        expect(select().style.minWidth).toMatch(/^0(px)?$/);
    });
});
