/** @vitest-environment happy-dom */

/**
 * Combat Sim panel: the run queue on Configure. Every press goes through the real buttons. The mocks are the ones
 * `combat-sim-ui.talismans-run.test.js` builds the panel with, except that a run here stays out until the test ends it.
 *
 * The worst failure is a queued run that uses a setting changed after it was added, or a result under the wrong
 * label; a run that has to be added again is mild.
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
        getCommunityBuffs: () => ({ ...mocks.community }),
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
    // Each run waits for the test to end it; a shared cancel rejects the ones still out, as the runner does
    // As in the runner, a run that preempts cancels whatever else is out; `mocks.foreign` holds those
    runSimulation: (params, onProgress, options) =>
        new Promise((resolve, reject) => {
            if (options?.preempt !== false) {
                for (const chunk of mocks.foreign) chunk.cancelled = !chunk.done;
            }
            mocks.simOptions.push(options);
            mocks.simRuns++;
            const run = { params, onProgress, settled: false };
            run.finish = (result) => {
                run.settled = true;
                resolve(result);
            };
            run.fail = (message) => {
                run.settled = true;
                reject(new Error(message));
            };
            mocks.runs.push(run);
        }),
    runLabyrinthSimulation: async () => ({}),
    cancelSimulation: () => {},
    isSimulationInFlight: () =>
        mocks.runs.some((run) => !run.settled) || mocks.foreign.some((chunk) => !chunk.done && !chunk.cancelled),
    cancelActiveSimulations: () => {
        mocks.cancelActiveCalls++;
        for (const run of mocks.runs || []) if (!run.settled) run.fail('Cancelled');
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
            return mocks.simLabel || 'Current Gear';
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

const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
};

const $ = (selector) => ui.panel.querySelector(selector);
const addButton = () => $('#mwi-csim-queue-add');
const strip = () => $('#mwi-csim-queue');
const action = (name, number) =>
    strip().querySelector(`[data-queue-action="${name}"]${number ? `[data-queue-number="${number}"]` : ''}`);
const rowOf = (number) => strip().querySelector(`[data-queue-entry="${number}"]`);
const statusOf = (number) => rowOf(number)?.querySelector('[data-queue-status]').textContent;
const rows = () => [...strip().querySelectorAll('[data-queue-entry]')];
const press = async (element) => {
    element.click();
    await settle();
};

const ZONES = ['a', 'b', 'c'];
const pickZone = (letter, tier = 0, hours = 100) => {
    $('#mwi-csim-zone').value = `/zones/${letter}`;
    $('#mwi-csim-tier').innerHTML = `<option value="${tier}">T${tier}</option>`;
    $('#mwi-csim-hours').value = String(hours);
};
const add = async (letter = 'a', tier = 0, hours = 100) => {
    pickZone(letter, tier, hours);
    await press(addButton());
};

const lastRun = () => mocks.runs[mocks.runs.length - 1];
const simResult = (over = {}) => ({
    encounters: 100,
    numberOfPlayers: 1,
    simulatedTime: 3600e9,
    deaths: { player1: 0 },
    totalDamageDealt: { player1: 3600 },
    experienceGained: { player1: { defense: 900 } },
    consumablesUsed: { player1: {} },
    ...over,
});
const finish = async (result = {}) => {
    lastRun().finish(simResult(result));
    await settle();
};

const build = () => ({
    hrid: 'player1',
    equipment: { '/equipment_types/body': { hrid: '/items/robe', enhancementLevel: 7 } },
    abilities: [{ hrid: '/abilities/poke', level: 40, triggers: [{ value: 3 }] }],
    food: [{ hrid: '/items/donut', triggers: [{ value: 100 }] }],
    drinks: [],
    guildCombatBuffs: [{ typeHrid: '/buff_types/armor', flatBoost: 2 }],
});

beforeEach(async () => {
    mocks.store.clear();
    mocks.bgJobs.length = 0;
    mocks.characterId = 'char1';
    mocks.runs = [];
    mocks.foreign = [];
    mocks.simOptions = [];
    mocks.missingMembers = null;
    mocks.simRuns = 0;
    mocks.allZonesRuns = 0;
    mocks.community = { comExp: 3 };
    mocks.simLabel = null;
    mocks.buildPlayerDTOs = null;
    mocks.editedDTOs = { player1: build() };
    mocks.editorSelfHrid = 'player1';
    mocks.editorActivePlayer = 'player1';
    mocks.editorLoadoutNameFor = {};
    mocks.playerNames = { player1: 'Ann' };
    mocks.gameData = { itemDetailMap: {} };
    mocks.zones = ZONES.map((letter) => ({ hrid: `/zones/${letter}`, name: `Zone ${letter}`, maxSpawnCount: 3 }));
    ui.buildPanel();
    ui.show();
    await settle();
    $('#mwi-csim-zone').innerHTML = ZONES.map((l) => `<option value="/zones/${l}">Zone ${l}</option>`).join('');
});

afterEach(async () => {
    vi.useRealTimers();
    ui.destroy();
    await settle();
    document.body.innerHTML = '';
});

describe('what an entry holds', () => {
    test('nothing edited after Add to queue reaches the run', async () => {
        $('#mwi-csim-taskdamage').value = 'off';
        mocks.editorLoadoutNameFor = { player1: 'Mage' };
        mocks.simLabel = 'Mage';
        await add('a', 3, 50);

        const dto = mocks.editedDTOs.player1;
        dto.equipment['/equipment_types/body'].enhancementLevel = 20;
        dto.abilities[0].level = 90;
        dto.abilities[0].triggers[0].value = 9;
        dto.food[0].hrid = '/items/cake';
        dto.food[0].triggers[0].value = 999;
        dto.guildCombatBuffs[0].flatBoost = 50;
        mocks.community = { comExp: 20 };
        mocks.simLabel = 'Mage (+20 Robe)';
        mocks.editorLoadoutNameFor = { player1: 'Tank' };
        $('#mwi-csim-taskdamage').value = 'everyFight';
        pickZone('c', 5, 7);

        await press(action('run'));

        const params = lastRun().params;
        expect(params).toMatchObject({ zoneHrid: '/zones/a', difficultyTier: 3, hours: 50 });
        expect(params.playerDTOs[0]).toEqual(build());
        expect(params.communityBuffs).toEqual({ comExp: 3 });
        expect(params.taskDamageMode).toBe('off');
        await finish();
        expect(ui._simHistory[0]).toMatchObject({
            label: 'Mage',
            loadoutName: 'Mage',
            wasEdited: false,
            zoneName: 'Zone a',
            difficultyTier: 3,
            hours: 50,
        });
    });

    test('adding starts nothing and leaves the screen alone', async () => {
        expect(strip().style.display).toBe('none');
        await add('a');
        expect(mocks.simRuns).toBe(0);
        expect(ui._simHistory).toEqual([]);
        expect(strip().style.display).toBe('block');
        expect(statusOf(1)).toBe('waiting');
    });

    test('a setup Simulate would refuse is not added', async () => {
        mocks.gameData = { itemDetailMap: {}, actionDetailMap: { '/zones/a': { name: 'Zone a', maxPartySize: 3 } } };
        for (let i = 2; i <= 4; i++) mocks.editedDTOs[`player${i}`] = { ...build(), hrid: `player${i}` };
        await add('a');
        expect(rows()).toHaveLength(0);
        expect(ui.panel.textContent).toContain('at most 3 players');
    });

    test('a Sim All box turns Add to queue off and says why', async () => {
        const box = $('#mwi-csim-allzones-group');
        box.click();
        expect(addButton().disabled).toBe(true);
        expect(addButton().title).toContain('single-zone runs only');
        box.click();
        expect(addButton().disabled).toBe(false);
    });

    test('the queue holds 10, as many as Results keeps, and says when it is full', async () => {
        for (let i = 0; i < 11; i++) await add('a');
        expect(rows()).toHaveLength(10);
        expect(ui.panel.textContent).toContain('The queue is full (10)');
    });
});

describe('running the queue', () => {
    test('runs in order without leaving the tab, and Open shows the run its entry became', async () => {
        vi.spyOn(console, 'error');
        await add('a');
        await add('a');
        await add('b', 4);
        await press(action('run'));
        expect(statusOf(1)).toBe('running 0%');
        lastRun().onProgress(40);
        expect(statusOf(1)).toBe('running 40%');
        expect($('#mwi-csim-run').disabled).toBe(true);
        expect(ui._activeMainTab).toBe('configure');
        expect(action('run').disabled).toBe(true);
        action('run').click();
        expect(mocks.simRuns).toBe(1);

        await finish();
        await finish();
        expect(lastRun().params.zoneHrid).toBe('/zones/b');
        await finish();

        expect(mocks.simRuns).toBe(3);
        expect(ui._activeMainTab).toBe('configure');
        expect($('#mwi-csim-run').disabled).toBe(false);
        expect([1, 2, 3].map(statusOf)).toEqual(['done', 'done', 'done']);
        const labels = ui._simHistory.map((entry) => ui._historyEntryLabel(entry).title);
        expect(labels[0]).toContain('Queue 1 ·');
        expect(labels[1]).toContain('Queue 2 ·');
        // The first run stays the one being read; the others join the comparison
        expect(ui._activeDetailIndex).toBe(0);

        expect(console.error).not.toHaveBeenCalled();

        await press(action('open', 2));
        expect(ui._activeMainTab).toBe('results');
        expect(ui._activeDetailIndex).toBe(1);
        expect(ui._simHistory[ui._activeDetailIndex].queueNumber).toBe(2);
    });

    test('says before Run all which results it will push out, and Open still finds its own run', async () => {
        await add('a');
        await add('b');
        await press(action('run'));
        await finish();
        await finish();
        await press(action('clear'));
        for (let i = 0; i < 10; i++) await add(ZONES[i % 3], i);
        expect(strip().textContent).toContain('Run all will push the 2 oldest results out of Results');
        await press(action('run'));
        for (let i = 0; i < 10; i++) await finish();

        expect(ui._simHistory).toHaveLength(10);
        // Not one of this Run all's own results was dropped
        expect(rows().map((row) => Number(row.dataset.queueEntry))).toHaveLength(10);
        expect(strip().textContent).not.toContain('no longer kept');
        await press(action('open', 7));
        expect(ui._simHistory[ui._activeDetailIndex]).toMatchObject({ zoneHrid: '/zones/b', difficultyTier: 4 });
    });

    test('no push-out warning while everything fits', async () => {
        for (let i = 0; i < 10; i++) await add('a');
        expect(strip().textContent).not.toContain('push');
    });

    test('a deleted run is not opened as another', async () => {
        await add('a');
        await add('b');
        await press(action('run'));
        await finish();
        await finish();
        ui._deleteHistoryEntry(0);
        expect(statusOf(1)).toBe('done, no longer kept');
        expect(statusOf(2)).toBe('done');
    });

    test('a failed run says why and the next one still runs', async () => {
        await add('a');
        await add('b');
        await add('c');
        await press(action('run'));
        await finish();
        lastRun().fail('Worker ran out of memory');
        await settle();
        expect(statusOf(2)).toBe('failed: Worker ran out of memory');
        expect(lastRun().params.zoneHrid).toBe('/zones/c');
        await finish();
        expect([1, 3].map(statusOf)).toEqual(['done', 'done']);
        await press(action('remove', 2));
        expect(rows()).toHaveLength(2);
    });

    test('Stop puts the running one back to waiting and starts no other', async () => {
        await add('a');
        await add('b');
        await add('c');
        await press(action('run'));
        await press($('#mwi-csim-stop'));
        expect([1, 2, 3].map(statusOf)).toEqual(['waiting', 'waiting', 'waiting']);
        expect(mocks.simRuns).toBe(1);
        expect(ui.isRunning).toBe(false);
        expect(ui._simHistory).toEqual([]);

        await press(action('run'));
        expect(lastRun().params.zoneHrid).toBe('/zones/a');
    });

    test('a cancel from outside the panel stops the queue the same way', async () => {
        await add('a');
        await add('b');
        await press(action('run'));
        lastRun().fail('Cancelled');
        await settle();
        expect([1, 2].map(statusOf)).toEqual(['waiting', 'waiting']);
        expect(mocks.simRuns).toBe(1);
    });

    test('a waiting entry can be removed while another runs, and is not run', async () => {
        await add('a');
        await add('b');
        await add('c');
        await press(action('run'));
        expect(action('remove', 1)).toBeNull();
        await press(action('remove', 2));
        await finish();
        expect(lastRun().params.zoneHrid).toBe('/zones/c');
        // Numbers are not reused or shifted by a removal
        expect(rows().map((row) => row.dataset.queueEntry)).toEqual(['1', '3']);
    });

    test('Clear while running keeps the running one, which still lands', async () => {
        await add('a');
        await add('b');
        await add('c');
        await press(action('run'));
        await press(action('clear'));
        expect(rows().map((row) => row.dataset.queueEntry)).toEqual(['1']);
        await finish();
        expect(statusOf(1)).toBe('done');
        expect(mocks.simRuns).toBe(1);
        await press(action('clear'));
        expect(strip().style.display).toBe('none');
    });

    test('adding while an entry runs does not disturb it, and the new one runs after', async () => {
        await add('a');
        await press(action('run'));
        await add('b');
        await finish();
        expect(statusOf(1)).toBe('done');
        expect(lastRun().params.zoneHrid).toBe('/zones/b');
        await finish();
        expect(ui.isRunning).toBe(false);
    });

    test('while the queue runs, Simulate and Sim All start nothing and the panel reads as busy', async () => {
        await add('a');
        await press(action('run'));
        $('#mwi-csim-allzones-group').click();
        await press($('#mwi-csim-run'));
        expect(mocks.allZonesRuns).toBe(0);
        expect(mocks.simRuns).toBe(1);
        // What the Route, Party and Upgrade tabs ask before starting
        expect(ui._isBusy()).toBe(true);
        // The panel is a singleton that remembers the ticked box
        $('#mwi-csim-allzones-group').click();
    });

    test('an All Zones table on screen is left as it is, with the player it is read for', async () => {
        await add('a');
        ui._activeResultKind = 'allZones';
        ui._activePlayerTab = 'player3';
        await press(action('run'));
        await finish();
        expect(ui._activeResultKind).toBe('allZones');
        expect(ui._activePlayerTab).toBe('player3');
        await press(action('open', 1));
        expect(ui._activePlayerTab).toBe('player1');
        expect(ui._activeResultKind).toBe('single');
    });

    test('closing and reopening the panel keeps the queue going', async () => {
        await add('a');
        await add('b');
        await press(action('run'));
        ui.hide();
        await finish();
        ui.show();
        expect(statusOf(1)).toBe('done');
        expect(statusOf(2)).toBe('running 0%');
    });
});

/** One chunk of somebody else's simulation: a Lab Sim run, a batch of an analysis, a task estimate */
const foreignChunk = () => {
    const chunk = { done: false, cancelled: false };
    mocks.foreign.push(chunk);
    return chunk;
};

describe('other simulations', () => {
    test('a queued start waits for a chunked one, between its entries too, and cancels none of it', async () => {
        await add('a');
        await add('b');
        vi.useFakeTimers();
        const first = foreignChunk();
        await press(action('run'));
        expect(mocks.simRuns).toBe(0);
        expect(strip().textContent).toContain('Another simulation is running');
        first.done = true;
        const second = foreignChunk();
        await vi.advanceTimersByTimeAsync(2000);
        expect(mocks.simRuns).toBe(0);
        second.done = true;
        await vi.advanceTimersByTimeAsync(2000);
        expect(mocks.simRuns).toBe(1);

        // Started while entry 1 runs: entry 2 must neither cancel it nor start beside it
        const during = foreignChunk();
        lastRun().finish(simResult());
        await vi.advanceTimersByTimeAsync(10_000);
        expect(during.cancelled).toBe(false);
        expect(mocks.simRuns).toBe(1);
        expect([1, 2].map(statusOf)).toEqual(['done', 'waiting']);
        during.done = true;
        await vi.advanceTimersByTimeAsync(2000);
        expect(statusOf(2)).toBe('running 0%');
        expect(mocks.simOptions).toEqual([{ preempt: false }, { preempt: false }]);
    });

    test('a plain Simulate press still preempts', async () => {
        const chunk = foreignChunk();
        pickZone('a');
        await press($('#mwi-csim-run'));
        expect(chunk.cancelled).toBe(true);
    });

    test('a run cancelled from elsewhere says so and waits for Run all', async () => {
        await add('a');
        await add('b');
        await press(action('run'));
        vi.useFakeTimers();
        lastRun().fail('Cancelled');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mocks.simRuns).toBe(1);
        expect(strip().textContent).toContain('Another simulation stopped run 1. Run all continues.');
        await press(action('run'));
        expect(strip().textContent).not.toContain('Another simulation stopped');
    });

    test("the player's own Stop says nothing of another simulation", async () => {
        await add('a');
        await press(action('run'));
        await press($('#mwi-csim-stop'));
        expect(strip().textContent).not.toContain('Another simulation');
    });
});

describe('what the rows and the footer say', () => {
    test('missing party members are named at Add, on the row and with the opened result', async () => {
        mocks.missingMembers = ['Cyd'];
        mocks.editedDTOs.player2 = { ...build(), hrid: 'player2' };
        await add('a');
        const note = 'Missing: Cyd (open their profiles)';
        expect(ui.panel.textContent.split(note).length - 1).toBe(2);
        expect(rowOf(1).textContent).toContain(note);
        await press(action('run'));
        await finish({ numberOfPlayers: 1 });
        await press(action('open', 1));
        expect($('#mwi-csim-results').textContent).toContain(note);
        expect($('#mwi-csim-status').textContent).toContain(note);
    });

    test('a Solo run names its member and two edits of one build read differently', async () => {
        mocks.simLabel = 'Body +7\u2192+10';
        await add('a');
        mocks.simLabel = 'Body +7\u2192+12';
        await add('a');
        const text = (number) =>
            rowOf(number)
                .querySelector('span')
                .textContent.replace(/^\d+\. /, '');
        expect(text(1)).toContain('Solo (Ann)');
        expect(text(1)).toContain('Body +7\u2192+10 (edited)');
        expect(text(2)).not.toBe(text(1));
    });

    test("the elapsed timer leaves another tab's message alone", async () => {
        await add('a');
        vi.useFakeTimers();
        await press(action('run'));
        await vi.advanceTimersByTimeAsync(300);
        expect($('#mwi-csim-status').textContent).toMatch(/^Queue run 1: simulating/);
        ui._switchTab('seek');
        ui._setStatus('No item selected.');
        await vi.advanceTimersByTimeAsync(1000);
        expect($('#mwi-csim-status').textContent).toBe('No item selected.');
        lastRun().finish(simResult());
        await vi.advanceTimersByTimeAsync(0);
        expect($('#mwi-csim-status').textContent).toBe('No item selected.');
    });

    test('Clear is off with only the running entry left, and a done row can be removed', async () => {
        await add('a');
        await press(action('run'));
        expect(action('clear').disabled).toBe(true);
        expect(action('clear').title).toContain('Stop');
        await finish();
        await press(action('remove', 1));
        expect(rows()).toHaveLength(0);
        expect(ui._simHistory).toHaveLength(1);
    });

    test('why Add to queue is off is on screen, with an empty queue too', async () => {
        const box = $('#mwi-csim-allzones-group');
        box.click();
        expect(strip().style.display).toBe('block');
        expect(strip().textContent).toContain('single-zone runs only');
        box.click();
        expect(strip().style.display).toBe('none');
    });

    test('Add to queue and Simulate wrap as one, and a retry that changes nothing keeps the buttons', async () => {
        const pair = addButton().parentElement;
        expect(pair).toBe($('#mwi-csim-run').parentElement);
        expect(pair.style.flexWrap).toBe('nowrap');
        await add('a');
        vi.useFakeTimers();
        foreignChunk();
        await press(action('run'));
        const stop = action('stop');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(action('stop')).toBe(stop);
    });
});

describe('a refused start', () => {
    test('stays waiting with the reason, and starts once the other search ends', async () => {
        await add('a');
        await add('b');
        vi.useFakeTimers();
        const searching = vi.spyOn(ui._routeTab, 'isBusy').mockReturnValue(true);
        await press(action('run'));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mocks.simRuns).toBe(0);
        expect([1, 2].map(statusOf)).toEqual(['waiting', 'waiting']);
        expect(strip().textContent).toContain('A route search is running');

        searching.mockReturnValue(false);
        await vi.advanceTimersByTimeAsync(2000);
        expect(mocks.simRuns).toBe(1);
        expect(strip().textContent).not.toContain('Waiting:');
        searching.mockRestore();
    });

    test('a best build search holds the queue, and a Simulate press says so', async () => {
        await add('a');
        vi.useFakeTimers();
        const searching = vi.spyOn(ui._bestBuild, 'isBusy').mockReturnValue(true);
        ui._bestBuild._running = true;
        await press(action('run'));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mocks.simRuns).toBe(0);
        expect(statusOf(1)).toBe('waiting');
        expect(strip().textContent).toContain('A best build search is running');
        await press($('#mwi-csim-run'));
        expect(mocks.simRuns).toBe(0);
        expect(ui.panel.textContent).toContain('Stop it at the foot of');

        ui._bestBuild._running = false;
        searching.mockRestore();
        await vi.advanceTimersByTimeAsync(2000);
        expect(mocks.simRuns).toBe(1);
    });

    test('a search that starts between two entries holds the second one', async () => {
        await add('a');
        await add('b');
        await press(action('run'));
        vi.useFakeTimers();
        const upgrading = lastRun();
        ui._upgradeRunning = true;
        upgrading.finish(simResult());
        await vi.advanceTimersByTimeAsync(0);
        expect([1, 2].map(statusOf)).toEqual(['done', 'waiting']);
        expect(strip().textContent).toContain('An upgrade analysis is running');
        ui._upgradeRunning = false;
        await vi.advanceTimersByTimeAsync(2000);
        expect(statusOf(2)).toBe('running 0%');
    });

    test('Run all during a normal Simulate waits for it, and Stop waiting gives up', async () => {
        await add('a');
        pickZone('c');
        await press($('#mwi-csim-run'));
        vi.useFakeTimers();
        await press(action('run'));
        expect(strip().textContent).toContain('A simulation is already running');
        expect(mocks.simRuns).toBe(1);
        await press(action('stop'));
        await finish();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mocks.simRuns).toBe(1);
        expect(statusOf(1)).toBe('waiting');
        expect(vi.getTimerCount()).toBe(0);
    });

    test('pressing Stop on a normal run leaves the waiting queue armed', async () => {
        await add('a');
        pickZone('c');
        await press($('#mwi-csim-run'));
        vi.useFakeTimers();
        await press(action('run'));
        await press($('#mwi-csim-stop'));
        await vi.advanceTimersByTimeAsync(2000);
        expect(lastRun().params.zoneHrid).toBe('/zones/a');
    });

    test('Clear while waiting leaves no timer behind', async () => {
        await add('a');
        vi.useFakeTimers();
        ui._upgradeRunning = true;
        await press(action('run'));
        await press(action('clear'));
        expect(vi.getTimerCount()).toBe(0);
        ui._upgradeRunning = false;
    });
});

describe('character switch and teardown', () => {
    test('teardown mid-run drops the queue and the run changes nothing when it lands', async () => {
        await add('a');
        await add('b');
        await press(action('run'));
        ui.destroy();
        await settle();
        expect(mocks.simRuns).toBe(1);
        expect(ui._runQueue.entries).toEqual([]);
        expect(ui._simHistory).toEqual([]);
        expect(ui.isRunning).toBe(false);
    });

    test('another character never runs these setups', async () => {
        await add('a');
        mocks.characterId = 'char2';
        await press(action('run'));
        expect(mocks.simRuns).toBe(0);
        expect(rows()).toHaveLength(0);
    });

    test('a switch while a run is out keeps its result out of the history', async () => {
        await add('a');
        await add('b');
        await press(action('run'));
        mocks.characterId = 'char2';
        await finish();
        expect(ui._simHistory).toEqual([]);
        expect(ui._runQueue.entries).toEqual([]);
        expect(mocks.simRuns).toBe(1);
    });

    test('an Add still reading profiles when the panel is torn down adds nothing', async () => {
        mocks.editedDTOs = null;
        let answer;
        mocks.buildPlayerDTOs = () => new Promise((resolve) => (answer = resolve));
        await add('a');
        ui.destroy();
        answer({ players: [build()], playerInfo: [], selfHrid: 'player1', missingMembers: [] });
        await settle();
        expect(ui._runQueue.entries).toEqual([]);
    });
});
