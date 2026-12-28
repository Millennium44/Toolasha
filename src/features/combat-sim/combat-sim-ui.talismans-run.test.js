/** @vitest-environment happy-dom */

/**
 * Combat Sim panel: pressing Analyze with the Talismans chip ticked. What each kind of run hands the analysis
 * (`params.talismanInputs`): the live character's owned talismans and prepared reroll targets, nothing for another
 * seat or for All players, the same in every Compare zones zone, and what Stop during the preparation does. The mocks
 * are the ones `combat-sim-ui.compare-zones.test.js` builds the panel with.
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
    rerollProblem: null,
    ownedTalismans: [],
    prepareCalls: [],
    onPrepare: null,
    rerollsResult: { rerolls: [], rerollStatus: 'nothing', limited: false },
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
        getCharacterTalismans: () => mocks.ownedTalismans || [],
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
    // What a belt to try is quoted from: only the Dragon Belt has a listing
    getItemPriceInfo: (hrid) =>
        hrid === '/items/dragon_belt' ? { price: 30_000_000, source: 'book' } : { price: null, source: null },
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
        triedBeltFor(dto, selfHrid) {
            mocks.triedCalls.push([dto?.hrid ?? null, selfHrid]);
            return mocks.triedBelt;
        }
        rerollProblem() {
            return mocks.rerollProblem;
        }
        isAnalysisRun() {
            return Boolean(mocks.ranking);
        }
        stop() {}
        rankingBlocker() {
            return mocks.rankBlocker ?? null;
        }
        rankingSimEstimate() {
            return 50;
        }
        async rankForAnalysis(dto) {
            mocks.rankCalls.push(dto.hrid);
            mocks.ranking = true;
            try {
                if (mocks.onRank) await mocks.onRank();
                return mocks.rankResult;
            } finally {
                mocks.ranking = false;
            }
        }
        async prepareRerolls(dto) {
            mocks.prepareCalls.push(dto.hrid);
            if (mocks.onPrepare) await mocks.onPrepare();
            return mocks.rerollsResult;
        }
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

describe('Analyze with the Talismans chip', () => {
    const settle = async () => {
        for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const press = async () => {
        ui.panel.querySelector('#mwi-csim-upgrade-run').click();
        await settle();
    };
    const seen = [];
    const OWNED = [
        {
            id: 7,
            talismanTypeHrid: '/talisman_types/combat',
            iconHrid: null,
            marker: 1,
            modifiers: [{ hrid: '/talisman_modifiers/armor', grade: 2 }],
            slotIndex: 0,
        },
    ];

    beforeEach(async () => {
        mocks.characterId = 'char1';
        mocks.talismanAvailable = true;
        mocks.rerollProblem = null;
        mocks.prepareCalls.length = 0;
        mocks.rankCalls = [];
        mocks.onRank = null;
        mocks.rankResult = { set: null, why: 'no set in this test' };
        mocks.triedCalls = [];
        mocks.triedBelt = null;
        mocks.onPrepare = null;
        mocks.rerollsResult = {
            rerolls: [{ slot: 1, fromSig: 'x', to: [], orbs: 3, coins: 10 }],
            rerollStatus: 'ready',
            limited: false,
        };
        mocks.gameData = {
            itemDetailMap: {},
            talismanModifierDetailMap: {
                '/talisman_modifiers/armor': {
                    hrid: '/talisman_modifiers/armor',
                    talismanTypeHrid: '/talisman_types/combat',
                },
            },
        };
        mocks.editedDTOs = {
            player1: { hrid: 'player1', equipment: { '/equipment_types/belt': { hrid: '/items/dragon_belt' } } },
            player2: { hrid: 'player2', equipment: {} },
        };
        mocks.editorSelfHrid = 'player1';
        mocks.playerNames = { player1: 'Ann', player2: 'Bob' };
        mocks.zones = [
            { hrid: '/zones/a', name: 'Alpha', maxSpawnCount: 3 },
            { hrid: '/zones/b', name: 'Beta', maxSpawnCount: 3 },
        ];
        mocks.upgradeRuns = 0;
        seen.length = 0;
        mocks.upgradeResultFor = (params) => {
            seen.push(params);
            return {
                baseline: BASELINE,
                results: [row('Sword')],
                candidateCount: 1,
                food: null,
                context: { playerHrid: params.playerDTOs[params.playerIndex].hrid, playerDTOs: params.playerDTOs },
            };
        };
        ui.buildPanel();
        await settle();
        ui.panel.querySelector('#mwi-csim-zone').innerHTML = '<option value="/zones/a">Alpha</option>';
        ui.panel.querySelector('#mwi-csim-zone').value = '/zones/a';
        ui.panel.querySelectorAll('[data-upgrade-mode]').forEach((input) => (input.checked = false));
        ui._syncTalismanChip();
        ui.panel.querySelector('[data-upgrade-mode="talisman"]').checked = true;
        mocks.ownedTalismans = OWNED;
    });

    afterEach(() => {
        mocks.upgradeResultFor = null;
        mocks.editedDTOs = null;
        mocks.editorSelfHrid = null;
        mocks.talismanAvailable = false;
        mocks.onPrepare = null;
        vi.restoreAllMocks();
        ui.destroy();
    });

    test('the live character gets the owned combat talismans and the prepared reroll targets', async () => {
        await press();
        expect(mocks.prepareCalls).toEqual(['player1']);
        expect(seen).toHaveLength(1);
        expect(seen[0].upgradeModes).toEqual(['talisman']);
        expect(seen[0].talismanInputs.owned).toHaveLength(1);
        expect(seen[0].talismanInputs.owned[0].modifiers).toEqual(OWNED[0].modifiers);
        expect(seen[0].talismanInputs.rerolls).toHaveLength(1);
        expect(seen[0].talismanInputs.rerollStatus).toBe('ready');
    });

    test('another seat of the roster gets none, and nothing is prepared for it', async () => {
        vi.spyOn(ui, '_upgradePlayerIndex').mockReturnValue(1);
        await press();
        expect(seen[0].playerDTOs[seen[0].playerIndex].hrid).toBe('player2');
        expect(seen[0].talismanInputs ?? null).toBeNull();
        expect(mocks.prepareCalls).toEqual([]);
    });

    test('the chip off: nothing is prepared and no inputs are handed over', async () => {
        ui.panel.querySelector('[data-upgrade-mode="talisman"]').checked = false;
        ui.panel.querySelector('[data-upgrade-mode="equipment"]').checked = true;
        await press();
        expect(mocks.prepareCalls).toEqual([]);
        expect(seen[0].talismanInputs).toBeUndefined();
    });

    test('All players: every run is without talisman inputs', async () => {
        vi.spyOn(ui, '_upgradeAllChosen').mockReturnValue(true);
        await press();
        expect(seen.length).toBeGreaterThan(0);
        for (const params of seen) expect(params.talismanInputs ?? null).toBeNull();
        expect(mocks.prepareCalls).toEqual([]);
    });

    test('Stop while the targets are worked out cancels the analysis: nothing is simulated', async () => {
        mocks.onPrepare = async () => {
            ui.panel.querySelector('#mwi-csim-upgrade-stop').click();
        };
        await press();
        expect(seen).toEqual([]);
        expect(ui._upgradeRunning).toBe(false);
        expect(ui.panel.querySelector('#mwi-csim-status').textContent).toContain('cancelled');
    });

    describe('resuming a stopped run', () => {
        const CP_KEY = 'combatExport:combatSimUpgradeCheckpoint_char1';
        const candidates = ['First', 'Second'].map((description) => ({ description }));

        /** A run stopped after its first row, through the hooks a real run fires */
        const stopAfterOneRow = async () => {
            mocks.onRun = (_params, _progress, options) => {
                const cp = options.checkpoint;
                cp?.onStart?.({
                    seed: 77,
                    priceEntries: [],
                    candidates,
                    candidateKeys: candidates.map((c) => c.description),
                    rows: [],
                    firstPassMs: 0,
                });
                cp?.onBaseline?.('base-digest');
                cp?.onRow?.(0, row('First'), 0);
                ui._upgradeAborted = true;
            };
            await press();
            mocks.onRun = null;
        };
        const resume = async () => {
            seen.length = 0;
            mocks.prepareCalls.length = 0;
            await ui._onUpgradeAnalyze({ resume: true });
            await settle();
        };

        afterEach(() => {
            mocks.onRun = null;
            mocks.store.clear();
        });

        test('after a reload the ranking is empty: the run goes on with the targets it started with', async () => {
            await stopAfterOneRow();
            const started = structuredClone(seen[0].talismanInputs);
            expect(mocks.store.get(CP_KEY).rows).toHaveLength(1);
            mocks.rerollsResult = { rerolls: null, rerollStatus: 'no_ranking', limited: false };
            await resume();
            expect(seen).toHaveLength(1);
            expect(seen[0].talismanInputs).toEqual(started);
            expect(mocks.prepareCalls).toEqual([]);
        });

        test('a ranking run since does not swap the targets under the saved rows', async () => {
            await stopAfterOneRow();
            mocks.rerollsResult = {
                rerolls: [{ slot: 2, fromSig: 'y', to: [], orbs: 9, coins: 99 }],
                rerollStatus: 'ready',
                limited: false,
            };
            await resume();
            expect(seen[0].talismanInputs.rerolls[0]).toMatchObject({ slot: 1, fromSig: 'x', coins: 10 });
        });

        test('a run started without a ranking resumes without reroll rows, ranked since or not', async () => {
            const ranked = mocks.rerollsResult;
            mocks.rerollsResult = { rerolls: null, rerollStatus: 'no_ranking', limited: false };
            await stopAfterOneRow();
            mocks.rerollsResult = ranked;
            await resume();
            expect(seen[0].talismanInputs).toMatchObject({ rerolls: null, rerollStatus: 'no_ranking' });
        });

        test('a run made with a tried belt goes on with it, whatever is picked now', async () => {
            const tried = (hrid, price) => ({
                hrid,
                level: 0,
                label: hrid,
                slots: 1,
                cost: { kind: 'priced', price },
                needs: '',
            });
            mocks.editedDTOs.player1.equipment = {};
            mocks.triedBelt = tried('/items/talisman_belt', 10);
            await stopAfterOneRow();
            mocks.triedBelt = tried('/items/orions_belt', 99);
            await resume();
            expect(seen).toHaveLength(1);
            expect(seen[0].talismanInputs.triedBelt).toMatchObject({
                hrid: '/items/talisman_belt',
                cost: { price: 10 },
            });
        });

        test('a resume takes the saved new talismans and ranks nothing', async () => {
            const { CURRENT_BELT_ITEMS } = await import('../../__fixtures__/talisman-bonuses.js');
            const { TALISMAN_INFO } = await import('../../__fixtures__/talisman-reroll.js');
            const { FULL_MODIFIER_DETAILS } = await import('../../__fixtures__/talisman-full-modifiers.js');
            mocks.gameData = {
                talismansEnabled: true,
                talismanInfo: TALISMAN_INFO,
                talismanModifierDetailMap: FULL_MODIFIER_DETAILS,
                itemDetailMap: CURRENT_BELT_ITEMS,
            };
            mocks.ownedTalismans = [];
            mocks.editedDTOs.player1.equipment = {};
            mocks.triedBelt = {
                hrid: '/items/dragon_belt',
                level: 0,
                label: 'Dragon Belt',
                slots: 2,
                cost: { kind: 'priced', price: 10 },
                needs: '',
            };
            mocks.rankCalls = [];
            mocks.onRank = null;
            mocks.rankResult = {
                set: { talismans: [{ modifiers: [{ hrid: '/talisman_modifiers/critical_rate', grade: 4 }] }] },
            };
            await stopAfterOneRow();
            mocks.rankCalls = [];
            mocks.rankResult = { set: null, why: 'ranked again' };
            await resume();
            expect(mocks.rankCalls).toEqual([]);
            expect(seen[0].talismanInputs.newTalismans.aim.talismans).toHaveLength(1);
        });

        test('nothing to resume, or a run saved without Talismans: nothing is ranked', async () => {
            const { CURRENT_BELT_ITEMS } = await import('../../__fixtures__/talisman-bonuses.js');
            mocks.gameData = {
                talismansEnabled: true,
                talismanInfo: {},
                talismanModifierDetailMap: {},
                itemDetailMap: CURRENT_BELT_ITEMS,
            };
            mocks.editedDTOs.player1.equipment = {};
            mocks.triedBelt = { hrid: '/items/dragon_belt', level: 0, label: 'Dragon Belt', cost: {} };
            await resume();
            expect(mocks.rankCalls).toEqual([]);
            expect(mocks.prepareCalls).toEqual([]);
            expect(ui.panel.querySelector('#mwi-csim-status').textContent).toContain('no interrupted analysis');

            await stopAfterOneRow();
            const saved = mocks.store.get(CP_KEY);
            saved.summary.upgradeModes = ['equipment'];
            mocks.rankCalls = [];
            await resume();
            expect(mocks.rankCalls).toEqual([]);
            expect(seen).toEqual([]);
        });

        test('a spare talisman sold since still refuses the resume', async () => {
            await stopAfterOneRow();
            mocks.ownedTalismans = [];
            await resume();
            expect(seen).toEqual([]);
            expect(ui.panel.querySelector('#mwi-csim-status').textContent).toContain('Not resumed');
        });
    });

    describe('with no belt worn', () => {
        const TRIED = {
            hrid: '/items/dragon_belt',
            level: 3,
            label: 'Dragon Belt +3',
            slots: 2,
            cost: { kind: 'priced', price: 40_000_000 },
            needs: '',
        };
        beforeEach(() => {
            mocks.editedDTOs.player1.equipment = {};
        });

        test('Analyze hands over the belt picked in the section, and the build it measures stays beltless', async () => {
            mocks.triedBelt = TRIED;
            await press();
            expect(mocks.triedCalls).toContainEqual(['player1', 'player1']);
            expect(seen[0].talismanInputs.triedBelt).toMatchObject(TRIED);
            // No worn talisman to reroll: the ranking is not asked, though it has targets ready
            expect(mocks.prepareCalls).toEqual([]);
            expect(seen[0].talismanInputs).toMatchObject({ rerolls: null, rerollStatus: 'no_belt' });
            expect(seen[0].talismanInputs.triedBelt.costText).toMatch(/40\.0M coins to buy now/);
            expect(seen[0].playerDTOs.every((d) => !d.equipment['/equipment_types/belt'])).toBe(true);
            expect(mocks.editedDTOs.player1.equipment).toEqual({});
        });

        test('a belt worn: the section is not asked and the inputs have no new key', async () => {
            mocks.triedBelt = TRIED;
            mocks.editedDTOs.player1.equipment['/equipment_types/belt'] = {
                hrid: '/items/dragon_belt',
                enhancementLevel: 0,
            };
            await press();
            expect(mocks.triedCalls).toEqual([]);
            expect(Object.keys(seen[0].talismanInputs).sort()).toEqual([
                'owned',
                'rerollEstimate',
                'rerollLimited',
                'rerollStatus',
                'rerolls',
            ]);
        });

        test('a teammate gets none', async () => {
            mocks.triedBelt = TRIED;
            vi.spyOn(ui, '_upgradePlayerIndex').mockReturnValue(1);
            await press();
            expect(seen[0].talismanInputs ?? null).toBeNull();
        });

        test('the section off: the belt the character would start on, and no word of a picker', async () => {
            const { CURRENT_BELT_ITEMS } = await import('../../__fixtures__/talisman-bonuses.js');
            mocks.gameData.itemDetailMap = CURRENT_BELT_ITEMS;
            ui._talismanRanking = null;
            await press();
            expect(seen[0].talismanInputs).toMatchObject({
                beltPicker: false,
                rerollStatus: 'no_belt',
                triedBelt: { hrid: '/items/dragon_belt', level: 0, cost: { kind: 'priced', price: 30_000_000 } },
            });
        });

        describe('and too few talismans to fill it', () => {
            beforeEach(async () => {
                const { CURRENT_BELT_ITEMS } = await import('../../__fixtures__/talisman-bonuses.js');
                const { TALISMAN_INFO } = await import('../../__fixtures__/talisman-reroll.js');
                const { FULL_MODIFIER_DETAILS } = await import('../../__fixtures__/talisman-full-modifiers.js');
                mocks.gameData = {
                    talismansEnabled: true,
                    talismanInfo: TALISMAN_INFO,
                    talismanModifierDetailMap: FULL_MODIFIER_DETAILS,
                    itemDetailMap: CURRENT_BELT_ITEMS,
                };
                mocks.triedBelt = TRIED;
                mocks.rankCalls = [];
                mocks.onRank = null;
                mocks.rankResult = {
                    set: {
                        talismans: [
                            { slotIndex: 1, modifiers: [{ hrid: '/talisman_modifiers/critical_rate', grade: 4 }] },
                        ],
                    },
                };
            });

            test('Analyze ranks first and hands over both rows’ talismans', async () => {
                await press();
                expect(mocks.rankCalls).toEqual(['player1']);
                const { newTalismans } = seen[0].talismanInputs;
                expect(newTalismans.average.talismans).toHaveLength(2);
                expect(newTalismans.aim.talismans).toHaveLength(1);
                // No core is listed here, so neither row has a total
                expect(newTalismans.average.cost).toBeNull();
            });

            test('a ranking with no set leaves the average row and says why', async () => {
                mocks.rankResult = { set: null, why: 'The ranking stopped.' };
                await press();
                const { newTalismans } = seen[0].talismanInputs;
                expect(newTalismans.average).toBeTruthy();
                expect(newTalismans.aim).toBeNull();
                expect(newTalismans.why).toBe('The ranking stopped.');
            });

            test('Stop during the ranking stops the whole Analyze', async () => {
                mocks.onRank = () => ui.panel.querySelector('#mwi-csim-upgrade-stop').click();
                await press();
                expect(seen).toEqual([]);
                expect(ui.panel.querySelector('#mwi-csim-status').textContent).toContain('cancelled');
            });

            test('Compare zones: the average row only, with no ranking', async () => {
                const box = ui.panel.querySelector('#mwi-csim-upgrade-zones-on');
                box.checked = true;
                box.dispatchEvent(new Event('change', { bubbles: true }));
                ui.panel.querySelector('#mwi-csim-zone').innerHTML = mocks.zones
                    .map((z) => `<option value="${z.hrid}">${z.name}</option>`)
                    .join('');
                ui.panel.querySelector('#mwi-csim-zone').value = '/zones/a';
                await press();
                expect(mocks.rankCalls).toEqual([]);
                expect(seen).toHaveLength(2);
                expect(seen[0].talismanInputs.newTalismans).toMatchObject({ aim: null });
                expect(seen[0].talismanInputs.newTalismans.average.talismans).toHaveLength(2);
                expect(seen[1].talismanInputs).toEqual(seen[0].talismanInputs);
            });

            test('the rendered note follows the Re-sim and Compare zones boxes and a finished ranking', async () => {
                mocks.rerollProblem = 'no_ranking';
                const el = () => ui.panel.querySelector('#mwi-csim-upgrade-all-note').textContent;
                const flip = (id, checked) => {
                    const box = ui.panel.querySelector(id);
                    box.checked = checked;
                    box.dispatchEvent(new Event('change', { bubbles: true }));
                };
                flip('#mwi-csim-upgrade-resim', true);
                expect(el()).toContain('plus close-call re-sims');
                flip('#mwi-csim-upgrade-resim', false);
                expect(el()).toContain('runs first: up to 50');
                flip('#mwi-csim-upgrade-zones-on', true);
                expect(el()).toContain('are tried at average rolls.');
                flip('#mwi-csim-upgrade-zones-on', false);
                expect(el()).toContain('best set to aim for');
                mocks.rerollProblem = null;
                ui._afterRun();
                expect(el()).not.toContain('ranking runs first');
            });

            test('an Iron Cow’s Analyze hands over the parts and no coin total', async () => {
                const { default: dataManager } = await import('../../core/data-manager.js');
                const had = dataManager.getCurrentCharacterGameMode;
                dataManager.getCurrentCharacterGameMode = () => 'ironcow';
                try {
                    await press();
                } finally {
                    dataManager.getCurrentCharacterGameMode = had;
                }
                const { average } = seen[0].talismanInputs.newTalismans;
                expect(average).toMatchObject({ ironCow: true, cost: null });
                expect(average.unpriced[0]).toBe('Dragon Belt +3');
            });

            test('the note above the chips counts the ranking before the run', () => {
                mocks.rerollProblem = 'no_ranking';
                const note = ui._talismanNoteLines().join(' ');
                // The held talisman's own row, plus the two new ones and the ranking's sims; re-sims are on top
                expect(note).toContain('3 belt rows to try, about 53 simulations for them, plus close-call re-sims');
                expect(note).toContain('ranking runs first: about 50');
                expect(note).not.toContain('up to');
                ui.panel.querySelector('#mwi-csim-upgrade-resim').checked = false;
                expect(ui._talismanNoteLines().join(' ')).toContain('ranking runs first: up to 50');
            });

            test('the note promises no best-set row when only the average row will be made', () => {
                mocks.rerollProblem = 'no_ranking';
                const note = () => ui._talismanNoteLines().join(' ');
                expect(note()).toContain('as the best set to aim for');
                // A ranking that cannot start is not counted either
                mocks.rankBlocker = 'Enter a budget.';
                expect(note()).not.toContain('best set to aim for');
                expect(note()).not.toContain('ranking runs first');
                mocks.rankBlocker = null;
                const box = ui.panel.querySelector('#mwi-csim-upgrade-zones-on');
                box.checked = true;
                expect(note()).toContain('are tried at average rolls.');
                box.checked = false;
                ui._talismanRanking = null;
                expect(note()).toContain('are tried at average rolls.');
            });
        });

        test('Compare zones: every zone gets the same belt', async () => {
            mocks.triedBelt = TRIED;
            const box = ui.panel.querySelector('#mwi-csim-upgrade-zones-on');
            box.checked = true;
            box.dispatchEvent(new Event('change', { bubbles: true }));
            ui.panel.querySelector('#mwi-csim-zone').innerHTML = mocks.zones
                .map((z) => `<option value="${z.hrid}">${z.name}</option>`)
                .join('');
            ui.panel.querySelector('#mwi-csim-zone').value = '/zones/a';
            await press();
            expect(seen).toHaveLength(2);
            for (const params of seen) expect(params.talismanInputs.triedBelt).toMatchObject(TRIED);
        });
    });

    test('Compare zones: the same prepared inputs reach every zone, worked out once', async () => {
        const box = ui.panel.querySelector('#mwi-csim-upgrade-zones-on');
        box.checked = true;
        box.dispatchEvent(new Event('change', { bubbles: true }));
        ui.panel.querySelector('#mwi-csim-zone').innerHTML = mocks.zones
            .map((z) => `<option value="${z.hrid}">${z.name}</option>`)
            .join('');
        ui.panel.querySelector('#mwi-csim-zone').value = '/zones/a';
        await press();
        expect(seen.length).toBe(2);
        expect(new Set(seen.map((p) => p.zoneHrid)).size).toBe(2);
        expect(mocks.prepareCalls).toEqual(['player1']);
        expect(seen[0].talismanInputs).toEqual(seen[1].talismanInputs);
        expect(seen[0].talismanInputs.rerolls).toHaveLength(1);
    });
});
