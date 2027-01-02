/** @vitest-environment happy-dom
 *
 * What the settings page is *for*, tested at the level somebody opening it sees.
 *
 * Three things here are not arithmetic and cannot be checked any other way:
 *
 * **What leads the page.** Presets are the answer to "make this script do the
 * thing I play", and they used to sit below several hundred switches with a
 * dedicated Iron Cow card in the slot a first-time reader looks at.
 *
 * **That a mode is not a preset.** Essentials and Combat are one-shots: they
 * flip switches and are then over. Iron Cow stays on, owns its settings while
 * it does, and composes with the one-shots — so its chip is pressed in, the
 * others never are, and no bulk write may move it.
 *
 * **Who a copy goes to.** "Copy Settings to IC Characters" writes a whole
 * settings map into other characters' storage. Sending it to the wrong slot is
 * silent and unrecoverable, so the target list is worth pinning.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    settingsMap: {},
    items: {},
    written: [],
    store: new Map(),
    characterId: 'char-1',
    characterName: 'Main',
    gameMode: 'standard',
    knownCharacters: [],
    synced: [],
    syncResult: { success: true, count: 0 },
    /** Ids the Copy Settings dialog asked to take off the roster, and what the call answers */
    removed: [],
    removeResult: true,
    /** Which panels the utility buttons asked to open or close */
    toggled: [],
    censusCalls: [],
    /** Callbacks registered for each per-character settings load */
    settingsLoaded: [],
    /** What the pointer looks like to auto-detection */
    coarsePointer: false,
    /** Held open to keep `loadSettings` in flight while the test moves the DOM */
    loadGate: null,
    /** What `askChoice` answers, for the flows that confirm first */
    choiceAnswer: null,
    /** Every `askChoice` the panel put up, so the wording can be read back */
    choiceCalls: [],
    /** What the reset flow actually cleared, in order */
    resets: [],
    /** Damaged records the backup had to leave out, and the names of the files saved */
    leftOut: [],
    downloads: [],
    /** What `importEverything` reports back to the restore flow */
    importResult: { restored: {}, expected: {}, failed: [], complete: true },
    /** The store lists handed to `syncManager.noteFullRestore`, in call order */
    restoreNotes: [],
    /** What `syncManager.holdForRestore` answers; none by default */
    syncHold: undefined,
    /** Set for an importer that returns without calling back */
    importSilent: false,
    noteRecorded: true,
    /** How many times the panel emptied config's settings map */
    cacheClears: 0,
    /** Times the command palette's own `open()` was called */
    paletteOpened: 0,
    /** What `overlayTabButton.isLauncherHidden()` currently answers */
    launcherHidden: false,
    /** Times `overlayTabButton.setLauncherHidden()` was called */
    launcherShowCalls: 0,
    /** setting key → callbacks registered through `config.onSettingChange` */
    listeners: {},
    /** Whether `navigator.storage` is faked as present for the persistence notice */
    persistenceApiPresent: true,
    /** What `storagePersistence.isPersisted()` currently answers */
    persisted: false,
    /** What `storagePersistence.isNoticeDismissed()` currently answers */
    noticeDismissed: false,
    /** Times `storagePersistence.requestPersistence()` was called */
    requestPersistenceCalls: 0,
    /** Whether the faked `requestPersistence()` call results in a grant */
    grantOnRequest: false,
    /** Times `storagePersistence.dismissNotice()` was called */
    dismissNoticeCalls: 0,
    /** What the undo-snapshot write resolves to ('throw' rejects) */
    snapshotWrite: true,
    /** Keys whose read fails, and the records storage knows to be damaged */
    unreadable: new Set(),
    damagedRecords: [],
    /** Held open to keep the settings save after a mode change in flight */
    settingsSaveGate: null,
    /** Held open to keep a snapshot read or write in flight across a character switch */
    snapshotGate: null,
    /** What `syncManager.gistLinkState()` answers for the Gist ID box */
    gistLink: { gistId: null, startNew: false, server: 'live' },
    /** What the Gist ID box handed `syncManager.useGist`, in order */
    usedGists: [],
    /** What `syncManager.useGist` answers */
    useGistResult: { ok: true, message: 'Linked.' },
    /** Listeners the Gist ID box registered through `syncManager.onLinkChange` */
    linkListeners: [],
}));

/**
 * Tell whoever is listening that a setting changed, as config does on a write.
 * @param {string} id - The setting key
 */
function fireSettingChange(id) {
    for (const callback of mocks.listeners[id] || []) callback();
}

/**
 * A write made somewhere other than this panel — the skill toolbar's own
 * dropdowns, say — landing in the settings and announcing itself.
 * @param {string} id - The setting key
 * @param {*} value - Its new value
 */
function writeFromElsewhere(id, value) {
    mocks.settingsMap[id] ||= { id };
    mocks.settingsMap[id].value = value;
    mocks.settingsMap[id].isTrue = value;
    fireSettingChange(id);
}

// Reached by the pricing dropdowns through patient-tick.js; nothing here prices anything
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    nextPriceUp: (price) => price + 1,
    nextPriceDown: (price) => price - 1,
    clampToBand: (price) => price,
}));

vi.mock('../../utils/mobile.js', () => ({
    hasCoarsePointer: () => mocks.coarsePointer,
    isMobileMode: () => mocks.coarsePointer,
    detectedModeLabel: () => (mocks.coarsePointer ? 'mobile' : 'desktop'),
}));

/** The smallest schema that still has an Iron Cow, a market pair and a non-market pair. */
const schema = {
    ironCow: {
        title: 'Iron Cow Mode',
        icon: '🐄',
        settings: {
            ironCow_enabled: {
                id: 'ironCow_enabled',
                label: 'Iron Cow Mode',
                type: 'checkbox',
                default: false,
                hidden: true,
                help: 'Disable all market and profit features for a no-marketplace playthrough.',
            },
        },
    },
    valuation: {
        title: 'Valuation',
        icon: '💰',
        settings: {
            profitCalc_ironCowValuation: {
                id: 'profitCalc_ironCowValuation',
                label: 'Iron Cow: value items at',
                type: 'select',
                default: 'market',
                ironCowOnly: true,
                options: [
                    { value: 'market', label: 'Market price (ask / bid)' },
                    { value: 'vendor', label: 'Vendor sell price' },
                    { value: 'best', label: 'Better of vendor price and coinify' },
                ],
            },
        },
    },
    general: {
        title: 'General',
        icon: '⚙️',
        settings: {
            actionBar_enabled: { id: 'actionBar_enabled', label: 'Action bar', type: 'checkbox', default: true },
            combatSim: { id: 'combatSim', label: 'Combat simulator', type: 'checkbox', default: true },
            // Two of the shared swatches, with real defaults, so the reset
            // dialog's count can be driven both ways. The uppercase default is
            // deliberate: a picker hands back lowercase, and an untouched
            // swatch must not read as customized because of the case alone.
            color_profit: { id: 'color_profit', label: 'Profit color', type: 'color', default: '#FFFFFF' },
            color_loss: { id: 'color_loss', label: 'Loss color', type: 'color', default: '#f87171' },
            dungeonTracker: { id: 'dungeonTracker', label: 'Dungeon tracker', type: 'checkbox', default: false },
            dungeonTrackerUI: {
                id: 'dungeonTrackerUI',
                label: 'Dungeon tracker panel',
                type: 'checkbox',
                default: true,
                requires: 'dungeonTracker',
            },
            dungeonPace: {
                id: 'dungeonPace',
                label: 'Dungeon pace chip',
                type: 'checkbox',
                default: true,
                requires: 'dungeonTrackerUI',
            },
            mobileMode: {
                id: 'mobileMode',
                label: 'Mobile mode',
                type: 'select',
                default: 'auto',
                options: [
                    { value: 'auto', label: 'Auto-detect' },
                    { value: 'on', label: 'On' },
                    { value: 'off', label: 'Off' },
                ],
            },
        },
    },
    enhanceBench: {
        title: 'Enhancement Bench',
        icon: '🔧',
        settings: {
            enhanceSim_autoDetect: {
                id: 'enhanceSim_autoDetect',
                label: 'Auto-detect bench',
                type: 'checkbox',
                default: false,
            },
            enhanceSim_resetProDefaults: {
                id: 'enhanceSim_resetProDefaults',
                label: 'Reset the bench below',
                type: 'button',
                buttonLabel: 'Reset to pro defaults',
            },
            actionPanel_craftingPlanGoldPerHour: {
                id: 'actionPanel_craftingPlanGoldPerHour',
                label: 'Gold rate',
                type: 'number',
                shorthand: true,
                default: 0,
                min: 0,
            },
            enhanceSim_enhancingLevel: {
                id: 'enhanceSim_enhancingLevel',
                label: 'Enhancing skill level',
                type: 'number',
                default: 140,
                min: 1,
                max: 200,
                disabledBy: 'enhanceSim_autoDetect',
            },
            enhanceSim_gear_enhancer: {
                id: 'enhanceSim_gear_enhancer',
                label: 'Enhancer tool',
                type: 'enhanceGear',
                default: { enabled: true, tier: 'celestial', level: 15 },
                tiers: [
                    { value: 'holy', label: 'Holy' },
                    { value: 'celestial', label: 'Celestial' },
                ],
                disabledBy: 'enhanceSim_autoDetect',
            },
            enhanceSim_gear_gloves: {
                id: 'enhanceSim_gear_gloves',
                label: 'Gloves slot',
                type: 'enhanceGear',
                default: { enabled: true, level: 12 },
                tiers: [
                    { value: '', label: 'Enchanted' },
                    { value: 'explorers', label: "Explorer's", itemHrid: '/items/explorers_gloves' },
                ],
                disabledBy: 'enhanceSim_autoDetect',
            },
        },
    },
    // The Buy/Sell pricing rows are a view over three stored keys, whose own
    // rows are hidden: the group has two rows and five schema entries
    pricingProfit: {
        title: 'Pricing & Profit',
        icon: '💹',
        settings: {
            profitCalc_pricingSideBuy: {
                id: 'profitCalc_pricingSideBuy',
                label: 'Buy pricing: instant, patient, or patient +1 tick',
                type: 'pricingSide',
                side: 'buy',
                help: 'Ask (instant buy) takes the ask; Bid +1 (patient buy) jumps the queue.',
            },
            profitCalc_pricingSideSell: {
                id: 'profitCalc_pricingSideSell',
                label: 'Sell pricing: instant, patient, or patient −1 tick',
                type: 'pricingSide',
                side: 'sell',
                help: 'Bid (instant sell) takes the bid; Ask −1 (patient sell) jumps the queue.',
            },
            profitCalc_pricingMode: {
                id: 'profitCalc_pricingMode',
                label: 'Profit calculation pricing mode',
                type: 'select',
                default: 'hybrid',
                hidden: true,
                options: [
                    { value: 'conservative', label: 'Buy: Ask / Sell: Bid' },
                    { value: 'hybrid', label: 'Buy: Ask / Sell: Ask' },
                    { value: 'optimistic', label: 'Buy: Bid / Sell: Ask' },
                    { value: 'patientBuy', label: 'Buy: Bid / Sell: Bid' },
                ],
            },
            profitCalc_patientTickBuy: {
                id: 'profitCalc_patientTickBuy',
                label: 'Patient buys: +1 tick',
                type: 'checkbox',
                default: false,
                hidden: true,
            },
            profitCalc_patientTickSell: {
                id: 'profitCalc_patientTickSell',
                label: 'Patient sells: −1 tick',
                type: 'checkbox',
                default: false,
                hidden: true,
            },
        },
    },
    market: {
        title: 'Market',
        icon: '💰',
        settings: {
            market_showOrderTotals: {
                id: 'market_showOrderTotals',
                label: 'Profit in tooltips',
                type: 'checkbox',
                default: true,
            },
            networth: {
                id: 'networth',
                label: 'Net worth',
                type: 'checkbox',
                default: true,
                help: 'Total value of your stash, counted across every character.',
            },
            // Both Iron-Cow-locked AND gated by a parent, the combination the two
            // painting passes used to fight over
            market_showQueueFillTime: {
                id: 'market_showQueueFillTime',
                label: 'Net worth breakdown',
                type: 'checkbox',
                default: true,
                requires: 'networth',
            },
            networth_historyChart: {
                id: 'networth_historyChart',
                label: 'Net worth history chart',
                type: 'checkbox',
                default: true,
                requires: 'networth',
            },
        },
    },
};

vi.mock('../../core/settings-schema.js', () => ({
    settingsGroups: schema,
    getSettingDefinition: (id) => {
        for (const group of Object.values(schema)) {
            if (group.settings[id]) return group.settings[id];
        }
        return null;
    },
    // whats-new (pulled in transitively) reads this on load.
    getAllSettingIds: () => Object.values(schema).flatMap((group) => Object.keys(group.settings)),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        get settingsMap() {
            return mocks.settingsMap;
        },
        getSetting: (id) => mocks.settingsMap[id]?.isTrue ?? false,
        getSettingEntry: (id) => mocks.settingsMap[id],
        readStoredSettings: async () => ({ map: mocks.settingsMap, storedIds: Object.keys(mocks.settingsMap) }),
        isSettingsReloading: () => false,
        isHoldingSharedSettings: () => false,
        saveSettings: async () => true,
        getKnownCharacterCount: async () => 1,
        readDeviceLivePrices: async () => mocks.deviceLivePrices,
        getSettingValue: (id, fallback = null) => mocks.settingsMap[id]?.value ?? fallback,
        setSetting: (id, value) => {
            mocks.written.push([id, value]);
            if (mocks.settingsMap[id]) {
                mocks.settingsMap[id].isTrue = value;
                // The pricing dropdowns read a tick through getSettingValue,
                // which the real config answers from the same stored entry
                mocks.settingsMap[id].value = value;
            }
            fireSettingChange(id);
        },
        setSettingValue: (id, value) => {
            mocks.written.push([id, value]);
            if (mocks.settingsMap[id]) mocks.settingsMap[id].value = value;
            fireSettingChange(id);
        },
        onSettingsLoaded: (callback) => {
            mocks.settingsLoaded.push(callback);
            return () => {};
        },
        onSettingChange: (key, callback) => {
            (mocks.listeners[key] ||= []).push(callback);
            return () => {
                mocks.listeners[key] = (mocks.listeners[key] || []).filter((cb) => cb !== callback);
            };
        },
        clearSettingsCache: () => {
            mocks.cacheClears += 1;
        },
        resetToDefaults: async () => {
            // The real one writes every key, which is what reaches the shared map
            mocks.resets.push('shared');
        },
        getKnownCharacters: async () => mocks.knownCharacters,
        removeKnownCharacter: async (id) => {
            mocks.removed.push(id);
            return mocks.removeResult;
        },
        syncSettingsToAllCharacters: async (ids, held, { goOnWithout } = {}) => {
            if (mocks.unkept && !(await goOnWithout(mocks.unkept))) {
                return { success: false, count: 0, cancelled: true, error: 'x' };
            }
            mocks.synced.push(ids);
            return { ...mocks.syncResult, count: mocks.syncResult.count || ids.length };
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => mocks.characterId,
        getCurrentCharacterName: () => mocks.characterName,
        getCurrentCharacterGameMode: () => mocks.gameMode,
        getInitClientData: () => ({ itemDetailMap: mocks.items }),
        on: () => {},
        off: () => {},
    },
}));

/** Who is listening for damaged saved records */
const damagedWatch = vi.hoisted(() => ({ listeners: new Set() }));
vi.mock('../../core/storage.js', () => ({
    default: {
        damagedRecords: () => mocks.damagedRecords,
        putIfDamaged: async (key, _store, value) => {
            mocks.unreadable.delete(key);
            mocks.store.set(key, value);
            return { written: true };
        },
        onDamagedRecord: (listener) => {
            damagedWatch.listeners.add(listener);
            return () => damagedWatch.listeners.delete(listener);
        },
        get: async (key, _store, fallback = null) => (mocks.store.has(key) ? mocks.store.get(key) : fallback),
        set: async (key, value) => {
            mocks.store.set(key, value);
            return true;
        },
        getJSON: async (key, _store, fallback = null) => {
            if (mocks.snapshotGate) await mocks.snapshotGate;
            if (mocks.unreadable.has(key)) return fallback;
            return mocks.store.has(key) ? mocks.store.get(key) : fallback;
        },
        tryGet: async (key) => {
            if (mocks.snapshotGate) await mocks.snapshotGate;
            if (mocks.unreadable.has(key)) return null;
            return mocks.store.has(key) ? { found: true, value: mocks.store.get(key) } : { found: false, value: null };
        },
        parseJSON: (raw, _key, fallback = null) => raw ?? fallback,
        setJSON: async (key, value) => {
            if (mocks.snapshotGate) await mocks.snapshotGate;
            if (mocks.snapshotWrite === 'throw') throw new Error('disk full');
            if (mocks.snapshotWrite === false) return false;
            mocks.store.set(key, value);
            return true;
        },
        update: async (key, mutate) => {
            if (mocks.snapshotWrite === 'throw') throw new Error('disk full');
            if (mocks.snapshotWrite === false) return null;
            const found = mocks.store.has(key);
            const next = mutate(mocks.store.get(key), found);
            if (next !== undefined) mocks.store.set(key, next);
            return { written: next !== undefined, value: mocks.store.get(key) };
        },
        updateMany: async (_store, keys, mutate) => {
            const values = Object.fromEntries(keys.map((key) => [key, mocks.store.get(key)]));
            const entries = mutate({ ...values });
            if (entries === undefined) return { values, written: [] };
            for (const [key, value] of Object.entries(entries)) mocks.store.set(key, value);
            return { values: { ...values, ...entries }, written: Object.keys(entries) };
        },
        delete: async (key) => {
            mocks.store.delete(key);
            return true;
        },
    },
}));

vi.mock('../../core/storage-persistence.js', () => ({
    default: {
        hasPersistenceApi: () => mocks.persistenceApiPresent,
        isPersisted: async () => mocks.persisted,
        isNoticeDismissed: async () => mocks.noticeDismissed,
        requestPersistence: async () => {
            mocks.requestPersistenceCalls += 1;
            if (mocks.grantOnRequest) mocks.persisted = true;
        },
        dismissNotice: async () => {
            mocks.dismissNoticeCalls += 1;
            mocks.noticeDismissed = true;
        },
    },
}));

const sharedRecord = vi.hoisted(() => ({ clears: 0, fail: false }));
vi.mock('../../core/settings-storage.js', () => ({
    default: {
        loadSettings: async () => {
            if (mocks.loadGate) await mocks.loadGate;
            return mocks.loadResult ?? mocks.settingsMap;
        },
        setSetting: async () => {},
        whenSaved: async () => {
            await mocks.settingsSaveGate;
        },
        clearSharedScopeConflicts: async () => {
            sharedRecord.clears += 1;
            if (sharedRecord.fail) throw new Error('storage closed');
        },
        reconcileKeyMigrationState: async () => {},
        backupSecretsNotice: async () => mocks.secretsNotice ?? '',
        exportSettings: async () => '{}',
        importSettings: async () => null,
        resetToDefaults: async () => {
            mocks.resets.push('character');
        },
        // The palette is device-wide now, and the reset dialog counts it
        sharedSettingIds: () => ['sync_token', 'color_profit', 'color_loss', 'formatting_precision'],
    },
}));

// Everything below is a neighbour the panel merely holds a button for
vi.mock('../../api/marketplace.js', () => ({ default: { clearCacheAndRefetch: async () => true } }));
vi.mock('../combat/scroll-simulator-ui.js', () => ({ default: { openDefaultsPopup: () => {} } }));
vi.mock('../dev/pformance-panel.js', () => ({
    default: {
        show: () => {},
        toggle: () => mocks.toggled.push('pformance'),
        joinTabCensus: () => mocks.censusCalls.push('join'),
        leaveTabCensus: () => mocks.censusCalls.push('leave'),
    },
}));
vi.mock('../inventory/treasure-tracker.js', () => ({
    default: { show: () => {}, toggle: () => mocks.toggled.push('treasure') },
}));
vi.mock('../ui/overlay-panel.js', () => ({ default: { toggle: () => {} } }));
vi.mock('../ui/command-palette.js', () => ({
    default: {
        open: () => {
            mocks.paletteOpened += 1;
        },
    },
}));
vi.mock('../ui/overlay-tab-button.js', () => ({
    default: {
        isLauncherHidden: () => mocks.launcherHidden,
        readLauncherHidden: async () => mocks.launcherHidden,
        setLauncherHidden: async (hidden) => {
            // Like the real one: the flag changes at once, the save may take a while
            mocks.launcherHidden = Boolean(hidden);
            mocks.launcherShowCalls += 1;
            if (mocks.slowSave) await mocks.slowSave;
        },
    },
}));
vi.mock('../sync/sync-manager.js', () => ({
    default: {
        initialize: async () => {},
        describeStatus: async () => 'Not linked.',
        gistLinkState: async () => mocks.gistLink,
        useGist: async (input) => {
            mocks.usedGists.push(input);
            return mocks.useGistResult;
        },
        startNewGist: async () => ({ ok: true, message: 'The next Push creates a new gist.' }),
        forgetGist: async () => ({ ok: true, message: 'Unlinked.' }),
        push: async () => ({ ok: true }),
        pull: async () => ({ ok: true }),
        onLinkChange: (listener) => {
            mocks.linkListeners.push(listener);
            return () => {
                mocks.linkListeners = mocks.linkListeners.filter((entry) => entry !== listener);
            };
        },
        prepareFullRestore: () => {},
        holdForRestore: async () => mocks.syncHold,
        noteFullRestore: async (_payload, stores) => {
            mocks.restoreNotes.push(stores);
            return mocks.noteRecorded;
        },
    },
    getSyncTrace: () => [],
    unlinkRewritesKey: () => false,
}));
vi.mock('./custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPriceOverrides: () => ({}),
    getCustomPriceOverridesAsync: async () => ({}),
    setCustomPriceOverride: async () => {},
    removeCustomPriceOverride: async () => {},
    initCustomPriceOverrides: async () => {},
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getDetectedGearSettings: () => ({}),
    getEnhancingParams: () => ({}),
}));
vi.mock('../../utils/full-backup.js', async (importOriginal) => ({
    leftOutText: (await importOriginal()).leftOutText,
    reconcileRepairedTombstones: async (_store, entries) => ({ entries, read: {} }),
    tombstoneCompanionKey: () => null,
    exportEverythingJSON: async ({ leftOut }) => {
        leftOut.push(...mocks.leftOut);
        return '{}';
    },
    importEverything: async (_payload, options) => {
        mocks.importOptions = options;
        if (!mocks.importSilent) await options.beforeDone(mocks.importResult);
        return mocks.importResult;
    },
}));
const reloadPrompts = vi.hoisted(() => []);
vi.mock('../../core/reload-log.js', () => ({
    recordReloadPrompt: (prompt) => {
        reloadPrompts.push(prompt);
        return { settle: () => {} };
    },
}));
vi.mock('../../utils/csv-export.js', () => ({ downloadFile: (name) => mocks.downloads.push(name) }));
vi.mock('../../utils/choice-dialog.js', () => ({
    askChoice: async (options) => {
        mocks.choiceCalls.push(options);
        return mocks.choiceAnswer;
    },
}));

const { default: settingsUI, SEARCH_DEBOUNCE_MS } = await import('./settings-ui.js');
const { IRON_COW_SETTINGS } = await import('./iron-cow-mode.js');
const { CHARACTER_MODES_KEY } = await import('./character-modes.js');

/** The market settings this cut-down schema shares with the real Iron Cow list. */
const LOCKED_IDS = ['market_showOrderTotals', 'market_showQueueFillTime'].filter((id) => IRON_COW_SETTINGS.has(id));

/**
 * Draw the panel into the document, the way the tab injection does.
 * @returns {HTMLElement} The card holding everything
 */
function drawPanel() {
    const panel = settingsUI.createTabPanel();
    panel.style.display = 'block';
    document.body.appendChild(panel);
    settingsUI.applyDisabledByState();
    return panel.querySelector('#toolasha-settings-content');
}

/**
 * Type into the search box and let the debounce elapse.
 * @param {string} text - What the box now contains
 * @returns {Promise<void>} Resolves once the filter has run
 */
async function typeSearch(text) {
    const search = document.querySelector('.toolasha-search-input');
    search.value = text;
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 20));
}

/** @returns {HTMLElement|null} The Iron Cow chip */
function chip() {
    return document.querySelector('.toolasha-mode-chip[data-mode-id="ironCow"]');
}

/**
 * @param {string} id - A setting id
 * @returns {HTMLElement|null} Its row
 */
function row(id) {
    return document.querySelector(`.toolasha-setting[data-setting-id="${id}"]`);
}

/**
 * @param {string} presetId - An id from SETTING_PRESETS
 * @returns {HTMLElement|null} Its button
 */
function presetButton(presetId) {
    return document.querySelector(`[data-preset-id="${presetId}"]`);
}

/**
 * Tick the combinable presets and press Apply ticked.
 * @param {...string} presetIds - Combinable preset ids
 */
function applyTicked(...presetIds) {
    for (const id of presetIds) presetButton(id).click();
    document.querySelector('[data-preset-apply]').click();
}

/** Let the click handlers' promises settle. @returns {Promise<void>} */
async function settle() {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
    mocks.written = [];
    mocks.store = new Map();
    mocks.characterId = 'char-1';
    mocks.characterName = 'Main';
    mocks.gameMode = 'standard';
    mocks.knownCharacters = [];
    mocks.synced = [];
    mocks.unkept = null;
    mocks.syncResult = { success: true, count: 0 };
    mocks.removed = [];
    mocks.removeResult = true;
    mocks.toggled = [];
    mocks.censusCalls = [];
    mocks.coarsePointer = false;
    mocks.loadGate = null;
    mocks.cacheClears = 0;
    mocks.paletteOpened = 0;
    mocks.launcherHidden = false;
    mocks.launcherShowCalls = 0;
    mocks.listeners = {};
    mocks.persistenceApiPresent = true;
    mocks.persisted = false;
    mocks.noticeDismissed = false;
    mocks.requestPersistenceCalls = 0;
    mocks.grantOnRequest = false;
    mocks.dismissNoticeCalls = 0;
    mocks.settingsMap = {};
    mocks.choiceCalls = [];
    mocks.resets = [];
    mocks.snapshotWrite = true;
    mocks.snapshotGate = null;
    mocks.unreadable = new Set();
    mocks.damagedRecords = [];
    mocks.settingsSaveGate = null;
    for (const group of Object.values(schema)) {
        for (const [id, definition] of Object.entries(group.settings)) {
            mocks.settingsMap[id] = { id, type: 'checkbox', isTrue: definition.default ?? false };
        }
    }

    settingsUI.currentSettings = mocks.settingsMap;
    settingsUI.collapsedGroups = new Set();
    settingsUI.restoreButton = null;

    globalThis.alert = vi.fn();
    globalThis.confirm = vi.fn(() => true);
    document.body.replaceChildren();
});

afterEach(() => {
    document.body.replaceChildren();
});

describe('what leads the page', () => {
    test('the presets block sits above the first group of settings', () => {
        const card = drawPanel();
        const blocks = [...card.children];
        const presets = card.querySelector('.toolasha-preset-buttons');
        const firstGroup = card.querySelector('.toolasha-settings-group');

        expect(presets).not.toBe(null);
        expect(blocks.indexOf(presets)).toBeLessThan(blocks.indexOf(firstGroup));
        // Only the search box gets to come first
        expect(blocks[0].className).toContain('toolasha-search-container');
        expect(blocks[1]).toBe(presets);
    });

    test('the presets block still says what it is', () => {
        const presets = drawPanel().querySelector('.toolasha-preset-buttons');
        expect(presets.textContent).toContain('Presets');
        expect(presets.textContent).toContain('Restore undoes the last one');
        expect(presetButton('essentials')).not.toBe(null);
        expect(presetButton('everything')).not.toBe(null);
    });

    test('the dedicated Iron Cow card is gone', () => {
        drawPanel();
        expect(document.getElementById('toolasha-iron-cow-toggle')).toBe(null);
        expect(typeof settingsUI.addIronCowToggle).toBe('undefined');
    });
});

describe('the Iron Cow chip', () => {
    test('it lives in the presets row, and one-shots have no pressed state', () => {
        drawPanel();
        const row = document.querySelector('.toolasha-preset-buttons .toolasha-utility-buttons');

        expect(row.contains(chip())).toBe(true);
        expect(chip().dataset.presetKind).toBe('mode');
        expect(chip().textContent).toContain('Iron Cow Mode');

        for (const button of row.querySelectorAll('[data-preset-id]')) {
            if (['combat', 'market', 'guild'].includes(button.dataset.presetId)) {
                expect(button.dataset.presetKind).toBe('toggle');
                expect(button.getAttribute('aria-pressed')).toBe('false');
                continue;
            }
            expect(button.dataset.presetKind).toBe('oneShot');
            expect(button.getAttribute('aria-pressed')).toBe(null);
        }
    });

    test('it carries the setting id, so the search and the palette can jump to it', () => {
        drawPanel();
        // The schema entry is hidden, so there is no row — the chip is the control
        expect(row('ironCow_enabled')).toBe(null);
        expect(chip().dataset.settingId).toBe('ironCow_enabled');
        expect(document.querySelector('[data-setting-id="ironCow_enabled"]')).toBe(chip());
    });

    test('searching for it points at the chip, since there is no row to find', async () => {
        const card = drawPanel();

        await typeSearch('iron cow');

        expect(chip().dataset.searchMatch).toBe('true');
        expect(chip().style.outline).toContain('2px');
        // Every ordinary group has been filtered away — the chip is all there is
        for (const group of card.querySelectorAll('.toolasha-settings-group')) {
            if (group.dataset.group === 'ironCow') continue;
            expect(group.style.display).toBe('none');
        }

        await typeSearch('action');
        expect(chip().dataset.searchMatch).toBe('false');
        expect(chip().style.outline).toBe('');
    });

    test('it is drawn pressed when the mode is already on', () => {
        mocks.settingsMap.ironCow_enabled.isTrue = true;
        drawPanel();

        expect(chip().getAttribute('aria-pressed')).toBe('true');
        expect(chip().dataset.active).toBe('true');
    });

    test('clicking it turns the mode on and locks the settings it owns', async () => {
        drawPanel();
        expect(chip().dataset.active).toBe('false');

        chip().click();
        await settle();

        expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(true);
        expect(chip().getAttribute('aria-pressed')).toBe('true');
        for (const id of LOCKED_IDS) {
            expect(mocks.settingsMap[id].isTrue, id).toBe(false);
            expect(row(id).dataset.ironCowLocked, id).toBe('true');
            expect(row(id).style.pointerEvents, id).toBe('none');
        }
        // Nothing outside the mode's own list was touched
        expect(mocks.settingsMap.actionBar_enabled.isTrue).toBe(true);
    });

    test('clicking it again turns the mode off and gives the settings back', async () => {
        drawPanel();
        chip().click();
        await settle();
        chip().click();
        await settle();

        expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(false);
        expect(chip().dataset.active).toBe('false');
        for (const id of LOCKED_IDS) {
            expect(mocks.settingsMap[id].isTrue, id).toBe(true);
            expect(row(id).dataset.ironCowLocked, id).toBe(undefined);
        }
    });

    describe('when the original settings cannot be read or saved', () => {
        const KEY = 'toolasha_ironCowSnapshot_char-1';

        /** Turn the mode on, then make its snapshot unreadable. */
        async function onWithUnreadableSnapshot() {
            drawPanel();
            chip().click();
            await settle();
            mocks.unreadable.add(KEY);
            chip().click();
            await settle();
        }

        /** @param {boolean} on - Whether the mode should be on, everywhere it shows */
        function expectMode(on) {
            expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(on);
            expect(chip().getAttribute('aria-pressed')).toBe(String(on));
            for (const id of LOCKED_IDS) {
                expect(mocks.settingsMap[id].isTrue, id).toBe(false);
                expect(row(id).dataset.ironCowLocked, id).toBe(on ? 'true' : undefined);
            }
        }

        test('an unreadable copy leaves the mode on, says so, and a later press restores', async () => {
            await onWithUnreadableSnapshot();
            expectMode(true);
            expect(globalThis.alert.mock.calls).toEqual([
                [
                    'Iron Cow mode was left on: your original settings could not be read, so they could not be put ' +
                        'back. Nothing was changed. Reload the page and try again.',
                ],
            ]);
            expect(globalThis.confirm).not.toHaveBeenCalled();

            mocks.unreadable.clear();
            chip().click();
            await settle();
            expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(false);
            for (const id of LOCKED_IDS) expect(mocks.settingsMap[id].isTrue, id).toBe(true);
        });

        test('a damaged copy offers to leave without it: declined stays on, accepted goes off', async () => {
            mocks.damagedRecords = [{ store: 'settings', key: KEY }];
            globalThis.confirm = vi.fn(() => false);
            await onWithUnreadableSnapshot();
            expect(globalThis.confirm.mock.calls[0][0]).toContain('damaged');
            expectMode(true);

            globalThis.confirm = vi.fn(() => true);
            chip().click();
            await settle();
            expectMode(false);
            expect(globalThis.alert).not.toHaveBeenCalled();
        });

        test('turning on over a damaged older copy replaces it', async () => {
            drawPanel();
            mocks.unreadable.add(KEY);
            mocks.damagedRecords = [{ store: 'settings', key: KEY }];
            chip().click();
            await settle();
            expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(true);
            expect(mocks.store.has(KEY)).toBe(true);
            expect(globalThis.alert).not.toHaveBeenCalled();
        });

        test('the chip shows off at once, and a remounted one cannot start another toggle meanwhile', async () => {
            drawPanel();
            chip().click();
            await settle();
            let land;
            mocks.settingsSaveGate = new Promise((resolve) => {
                land = resolve;
            });
            chip().click();
            await settle();
            expect(chip().getAttribute('aria-pressed')).toBe('false');
            expect(chip().style.opacity).toBe('0.5');

            document.body.replaceChildren();
            drawPanel();
            expect(chip().style.opacity).toBe('0.5');
            chip().click();
            await settle();
            expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(false);

            land();
            await settle();
            expect(chip().style.opacity).toBe('');
            expect(mocks.store.get(KEY)).toBeNull();
            chip().click();
            await settle();
            expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(true);
        });

        test.each([[false], ['throw']])('a failed save (%s) does not turn the mode on, and says so', async (write) => {
            drawPanel();
            const before = LOCKED_IDS.map((id) => mocks.settingsMap[id].isTrue);
            mocks.snapshotWrite = write;
            chip().click();
            await settle();
            expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(false);
            expect(chip().getAttribute('aria-pressed')).toBe('false');
            expect(LOCKED_IDS.map((id) => mocks.settingsMap[id].isTrue)).toEqual(before);
            expect(globalThis.alert.mock.calls[0][0]).toContain('was not turned on');
        });
    });
});

describe('presets combine', () => {
    test('Combat, Market and Guild are toggle chips beside an Apply ticked button', () => {
        drawPanel();
        for (const id of ['combat', 'market', 'guild']) {
            expect(presetButton(id).dataset.presetKind, id).toBe('toggle');
        }
        expect(document.querySelector('[data-preset-apply]')).not.toBe(null);
        expect(presetButton('guild')).not.toBe(null);
    });

    test('ticking a chip presses it, and ticking again releases it', () => {
        drawPanel();
        presetButton('combat').click();
        expect(presetButton('combat').getAttribute('aria-pressed')).toBe('true');
        presetButton('combat').click();
        expect(presetButton('combat').getAttribute('aria-pressed')).toBe('false');
    });

    test('a ticked chip looks different from an unticked one, and the ticks clear after Apply ticked', async () => {
        drawPanel();
        const plain = presetButton('combat').style.cssText;
        presetButton('combat').click();
        expect(presetButton('combat').dataset.ticked).toBe('true');
        expect(presetButton('combat').style.cssText).not.toBe(plain);
        expect(presetButton('market').style.cssText).toBe(plain);

        applyTicked();
        await settle();
        expect(mocks.settingsMap.combatSim.isTrue).toBe(true);
        expect(presetButton('combat').dataset.ticked).toBe('false');
        expect(presetButton('combat').getAttribute('aria-pressed')).toBe('false');
        expect(presetButton('combat').style.cssText).toBe(plain);
        // A second Apply ticked is now Essentials alone
        applyTicked();
        await settle();
        expect(mocks.settingsMap.combatSim.isTrue).toBe(false);
    });

    test('Apply ticked with Combat and Market ticked turns on both sides', async () => {
        mocks.settingsMap.combatSim.isTrue = false;
        drawPanel();
        applyTicked('combat', 'market');
        await settle();
        expect(mocks.settingsMap.combatSim.isTrue).toBe(true);
        expect(mocks.settingsMap.market_showOrderTotals.isTrue).toBe(true);
    });

    test('a Restore beside the presets appears after an apply and undoes it, hiding both Restores', async () => {
        mocks.settingsMap.combatSim.isTrue = true;
        drawPanel();
        const presetRestore = document.querySelector('.toolasha-preset-restore');
        expect(presetRestore.style.display).toBe('none');

        applyTicked();
        await settle();
        expect(mocks.settingsMap.combatSim.isTrue).toBe(false);
        expect(presetRestore.style.display).toBe('');
        expect(settingsUI.restoreButton.style.display).toBe('');

        presetRestore.click();
        await settle();
        expect(mocks.settingsMap.combatSim.isTrue).toBe(true);
        expect(presetRestore.style.display).toBe('none');
        expect(settingsUI.restoreButton.style.display).toBe('none');
    });

    test('a preset applied by First-time setup reveals both Restore buttons on the open panel', async () => {
        mocks.settingsMap.combatSim.isTrue = true;
        mocks.choiceAnswer = 'essentials';
        drawPanel();
        const presetRestore = document.querySelector('.toolasha-preset-restore');
        await settle();
        expect(presetRestore.style.display).toBe('none');

        [...document.querySelectorAll('button')].find((b) => b.textContent === 'First-time setup').click();
        await settle();

        expect(mocks.settingsMap.combatSim.isTrue).toBe(false);
        expect(presetRestore.style.display).toBe('');
        expect(settingsUI.restoreButton.style.display).toBe('');
    });

    test('Apply ticked with nothing ticked applies Essentials only', async () => {
        drawPanel();
        applyTicked();
        await settle();
        expect(mocks.settingsMap.combatSim.isTrue).toBe(false);
        expect(mocks.settingsMap.actionBar_enabled.isTrue).toBe(true);
    });
});

describe('a mode stacks with a preset', () => {
    test('applying a one-shot leaves the mode on and its chip pressed', async () => {
        drawPanel();
        chip().click();
        await settle();
        mocks.written = [];

        presetButton('essentials').click();
        await settle();

        expect(mocks.written.map(([id]) => id)).not.toContain('ironCow_enabled');
        expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(true);
        expect(chip().getAttribute('aria-pressed')).toBe('true');
        // And the settings the mode owns are still locked in the panel
        for (const id of LOCKED_IDS) {
            expect(row(id).dataset.ironCowLocked, id).toBe('true');
        }
    });

    test('the preset still does its own job while the mode is on', async () => {
        mocks.settingsMap.combatSim.isTrue = false;
        drawPanel();
        chip().click();
        await settle();

        applyTicked('combat');
        await settle();

        expect(mocks.settingsMap.combatSim.isTrue).toBe(true);
        expect(document.getElementById('combatSim').checked).toBe(true);
    });

    // Pinning today's division of labour rather than wishing for another one:
    // a bulk write owns the *values*, the mode owns the *panel*. A preset that
    // lists a market setting does write it, and the row stays locked and greyed
    // until the mode is next applied, which forces it off again.
    test('a market preset is immediately re-forced off by the mode, rows stay locked', async () => {
        drawPanel();
        chip().click();
        await settle();

        applyTicked('market');
        await settle();

        // The preset wrote true, and the mode's reapply put it straight back
        // off — Iron Cow wins now, not on its next enable
        expect(mocks.settingsMap.market_showOrderTotals.isTrue).toBe(false);
        expect(row('market_showOrderTotals').dataset.ironCowLocked).toBe('true');
        expect(chip().getAttribute('aria-pressed')).toBe('true');
    });

    test('All Off and Restore both leave the mode where it was', async () => {
        drawPanel();
        chip().click();
        await settle();
        mocks.written = [];

        await settingsUI.handleAllOff();
        expect(mocks.written.map(([id]) => id)).not.toContain('ironCow_enabled');
        expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(true);
        expect(chip().getAttribute('aria-pressed')).toBe('true');

        await settingsUI.handleRestore();
        expect(mocks.written.map(([id]) => id)).not.toContain('ironCow_enabled');
        expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(true);
        expect(chip().dataset.active).toBe('true');
    });
});

describe('bulk writes and their undo snapshot', () => {
    const snapshotKey = (characterId) => `toolasha_allOffSnapshot_${characterId}`;

    /** @returns {Object} A fresh settings map, as a character switch loads one */
    function freshMap() {
        const map = {};
        for (const group of Object.values(schema)) {
            for (const [id, definition] of Object.entries(group.settings)) {
                map[id] = { id, type: 'checkbox', isTrue: definition.default ?? false };
            }
        }
        return map;
    }

    /** Move the page to character B while A's operation is parked on storage. */
    function switchToB() {
        mocks.characterId = 'char-2';
        mocks.settingsMap = freshMap();
        mocks.settingsMap.combatSim.isTrue = false;
        settingsUI.currentSettings = mocks.settingsMap;
    }

    test('All Off writes nothing when its undo snapshot reports failure', async () => {
        mocks.settingsMap.combatSim.isTrue = true;
        mocks.snapshotWrite = false;
        await settingsUI.handleAllOff();
        expect(mocks.written).toEqual([]);
        expect(mocks.settingsMap.combatSim.isTrue).toBe(true);
        expect(globalThis.alert.mock.calls.at(-1)[0]).toBe(
            'All Off was not applied: the undo copy of your switches could not be read or saved. ' +
                'Reload the page and try again.'
        );
    });

    test('All Off writes nothing when its undo snapshot throws', async () => {
        mocks.settingsMap.combatSim.isTrue = true;
        mocks.snapshotWrite = 'throw';
        await settingsUI.handleAllOff();
        expect(mocks.written).toEqual([]);
    });

    test('All Off still works when the snapshot saves (control)', async () => {
        mocks.settingsMap.combatSim.isTrue = true;
        await settingsUI.handleAllOff();
        expect(mocks.settingsMap.combatSim.isTrue).toBe(false);
        expect(mocks.store.get(snapshotKey('char-1')).combatSim).toBe(true);
    });

    test('All Off does not turn off a character that arrived while the snapshot saved', async () => {
        let release;
        mocks.snapshotGate = new Promise((resolve) => (release = resolve));
        mocks.settingsMap.combatSim.isTrue = true;
        const pending = settingsUI.handleAllOff();
        switchToB();
        mocks.settingsMap.combatSim.isTrue = true;
        release();
        await pending;
        expect(mocks.written).toEqual([]);
        expect(mocks.settingsMap.combatSim.isTrue).toBe(true);
    });

    test('Restore neither writes to nor clears the snapshot of a character that arrived mid-read', async () => {
        mocks.store.set(snapshotKey('char-1'), { combatSim: true });
        mocks.store.set(snapshotKey('char-2'), { combatSim: false });
        let release;
        mocks.snapshotGate = new Promise((resolve) => (release = resolve));
        const pending = settingsUI.handleRestore();
        switchToB();
        release();
        await pending;
        expect(mocks.written).toEqual([]);
        expect(mocks.settingsMap.combatSim.isTrue).toBe(false);
        expect(mocks.store.get(snapshotKey('char-2'))).toEqual({ combatSim: false });
    });

    test('Restore puts back the snapshot and clears this character own key (control)', async () => {
        mocks.store.set(snapshotKey('char-1'), { combatSim: true });
        await settingsUI.handleRestore();
        expect(mocks.settingsMap.combatSim.isTrue).toBe(true);
        expect(mocks.store.get(snapshotKey('char-1'))).toBeNull();
    });
});

describe('copying settings to the iron cows', () => {
    beforeEach(() => {
        mocks.knownCharacters = [
            { id: 'char-1', name: 'Main' },
            { id: 'char-2', name: 'Bessie' },
            { id: 'char-3', name: 'Daisy' },
            { id: 'char-4', name: 'Alt' },
        ];
    });

    /** @returns {HTMLElement} The copy dialog's confirm button */
    function copyButton() {
        const dialog = document.querySelector('.toolasha-copy-settings-dialog');
        return [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Copy Settings');
    }

    test('the button is offered beside the copy-to-everyone one', () => {
        const card = drawPanel();
        const buttons = [...card.querySelectorAll('.toolasha-utility-button')].map((b) => b.textContent);
        expect(buttons).toContain('Copy Settings to All Characters');
        expect(buttons).toContain('Copy Settings to IC Characters');
    });

    test('it offers only the characters recorded as iron cows', async () => {
        mocks.store.set(CHARACTER_MODES_KEY, {
            'char-1': 'standard',
            'char-2': 'ironcow',
            'char-3': 'legacy_ironcow',
            'char-4': 'standard',
        });
        drawPanel();

        await settingsUI.handleSyncIronCow();

        const names = [...document.querySelectorAll('.toolasha-copy-settings-dialog span')].map((s) => s.textContent);
        expect(names).toContain('Bessie');
        expect(names).toContain('Daisy');
        expect(names).not.toContain('Alt');
        expect(names).not.toContain('Main');

        copyButton().click();
        await settle();
        expect(mocks.synced).toEqual([['char-2', 'char-3']]);
    });

    test('a character whose mode was never recorded is skipped and named', async () => {
        mocks.store.set(CHARACTER_MODES_KEY, { 'char-2': 'ironcow' });
        drawPanel();

        await settingsUI.handleSyncIronCow();
        expect(document.querySelector('.toolasha-copy-settings-note').textContent).toContain('Daisy');

        copyButton().click();
        await settle();

        expect(mocks.synced).toEqual([['char-2']]);
        const said = globalThis.alert.mock.calls.at(-1)[0];
        expect(said).toContain('1 iron cow character');
        expect(said).toContain('Daisy');
        expect(said).toContain('Alt');
    });

    test('a receiver whose settings could not be kept first is named, and Cancel copies nothing', async () => {
        mocks.store.set(CHARACTER_MODES_KEY, { 'char-2': 'ironcow', 'char-3': 'ironcow' });
        mocks.unkept = ['char-3'];
        drawPanel();
        const press = async (answer) => {
            mocks.choiceAnswer = answer;
            await settingsUI.handleSyncIronCow();
            globalThis.alert.mockClear();
            copyButton().click();
            await settle();
        };

        await press(null);
        const asked = mocks.choiceCalls.at(-1);
        expect(asked.message).toContain('the current settings of Daisy,');
        expect(asked.choices.map((choice) => choice.label)).toEqual(['Cancel', 'Copy anyway']);
        expect(mocks.synced).toEqual([]);
        expect(globalThis.alert).not.toHaveBeenCalled();

        await press('go');
        expect(mocks.synced).toEqual([['char-2', 'char-3']]);
    });

    test('no known iron cow says so rather than copying to everyone', async () => {
        drawPanel();
        await settingsUI.handleSyncIronCow();

        expect(document.querySelector('.toolasha-copy-settings-dialog')).toBe(null);
        expect(mocks.synced).toEqual([]);
        expect(globalThis.alert.mock.calls.at(-1)[0]).toContain('No character is known to be an iron cow yet');
    });

    test('the copy-to-everyone button is unchanged: everyone but you, counted', async () => {
        drawPanel();
        await settingsUI.handleSync();

        copyButton().click();
        await settle();

        expect(mocks.synced).toEqual([['char-2', 'char-3', 'char-4']]);
        expect(globalThis.alert.mock.calls.at(-1)[0]).toBe('Settings copied to 3 characters!');
    });
});

describe('removing a stale character from the Copy Settings dialog', () => {
    beforeEach(() => {
        mocks.knownCharacters = [
            { id: 'char-1', name: 'Main' },
            { id: 'char-2', name: 'Gone' },
            { id: 'char-3', name: 'Alt' },
        ];
    });

    /** @returns {HTMLElement} The copy dialog's confirm button */
    function copyButton() {
        const dialog = document.querySelector('.toolasha-copy-settings-dialog');
        return [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Copy Settings');
    }

    /** @param {string} id @returns {HTMLElement|null} That row's remove control */
    const removeButton = (id) => document.querySelector(`[data-remove-character="${id}"]`);
    const rowNames = () =>
        [...document.querySelectorAll('.toolasha-copy-settings-dialog label span')].map((span) => span.textContent);

    test('the character being played gets no row, so it cannot be removed', async () => {
        drawPanel();
        await settingsUI.handleSync();
        expect(removeButton('char-1')).toBe(null);
        expect(removeButton('char-2')).not.toBe(null);
    });

    test('the first press only asks; the second removes the row and leaves its box unticked', async () => {
        drawPanel();
        await settingsUI.handleSync();
        const button = removeButton('char-2');
        const box = button.closest('label').querySelector('input');

        button.click();
        await settle();
        expect(mocks.removed).toEqual([]);
        expect(button.textContent).toBe('Remove?');
        // The press stays off the label, which would otherwise untick the copy target
        expect(box.checked).toBe(true);

        button.click();
        await settle();
        expect(mocks.removed).toEqual(['char-2']);
        expect(rowNames()).toEqual(['Alt']);

        // A removed row is not copied to
        copyButton().click();
        await settle();
        expect(mocks.synced).toEqual([['char-3']]);
    });

    test('a refused or failed removal keeps the row and says so', async () => {
        mocks.removeResult = false;
        drawPanel();
        await settingsUI.handleSync();
        const button = removeButton('char-2');

        button.click();
        button.click();
        await settle();

        expect(mocks.removed).toEqual(['char-2']);
        expect(rowNames()).toEqual(['Gone', 'Alt']);
        expect(button.textContent).toBe('Not removed');
    });

    test('removing every row leaves a dialog that copies to nobody', async () => {
        drawPanel();
        await settingsUI.handleSync();
        for (const id of ['char-2', 'char-3']) {
            removeButton(id).click();
            removeButton(id).click();
            await settle();
        }
        expect(rowNames()).toEqual([]);

        copyButton().click();
        await settle();
        expect(mocks.synced).toEqual([]);
        expect(document.querySelector('.toolasha-copy-settings-dialog')).toBe(null);
    });
});

describe('the buttons that open a panel', () => {
    /**
     * @param {string} label - The button's text
     * @returns {HTMLElement} The utility button with that label
     */
    function utilityButton(label) {
        drawPanel();
        return [...document.querySelectorAll('.toolasha-utility-button')].find((b) => b.textContent === label);
    }

    test('Treasure closes the panel it opened, on the second press', () => {
        // It only ever called show(), so the second press raised a panel that
        // was already up — and on a phone the panel's own ✕ is the first thing
        // a too-narrow header pushes off the screen
        const button = utilityButton('Treasure');
        button.click();
        button.click();

        expect(mocks.toggled).toEqual(['treasure', 'treasure']);
    });

    test('PFormance does too', () => {
        utilityButton('Performance').click();

        expect(mocks.toggled).toEqual(['pformance']);
    });
});

/**
 * The persistent-storage notice, next to the backup controls.
 *
 * `storagePersistence.requestPersistence()` no longer fires unprompted at
 * startup (see `entrypoint.test.js`) — this is the only remaining way to
 * reach it, gated behind an explanation and a click. What matters here is
 * visibility (shown only when there is something worth asking) and that a
 * decline is recorded rather than silently forgotten.
 */
describe('the persistent-storage notice', () => {
    /** @returns {HTMLElement|null} The notice, if drawn */
    function notice() {
        return document.querySelector('.toolasha-persistence-notice');
    }

    /**
     * @param {HTMLElement} scope - The notice element
     * @param {string} label - The button's text
     * @returns {HTMLElement|undefined} That button
     */
    function noticeButton(scope, label) {
        return [...scope.querySelectorAll('button')].find((button) => button.textContent === label);
    }

    test('appears when the API exists and storage is not yet persisted', async () => {
        drawPanel();
        await settle();
        expect(notice()).not.toBe(null);
    });

    test('is absent when storage is already persisted', async () => {
        mocks.persisted = true;
        drawPanel();
        await settle();
        expect(notice()).toBe(null);
    });

    test('is absent when navigator.storage has no persistence API', async () => {
        mocks.persistenceApiPresent = false;
        drawPanel();
        await settle();
        expect(notice()).toBe(null);
    });

    test('is absent once the player has already dismissed it on this device', async () => {
        mocks.noticeDismissed = true;
        drawPanel();
        await settle();
        expect(notice()).toBe(null);
    });

    test('clicking the button calls the request exactly once', async () => {
        drawPanel();
        await settle();

        noticeButton(notice(), 'Ask the browser to persist storage').click();
        await settle();

        expect(mocks.requestPersistenceCalls).toBe(1);
    });

    test('a grant removes the notice, since storage is now persisted', async () => {
        mocks.grantOnRequest = true;
        drawPanel();
        await settle();

        noticeButton(notice(), 'Ask the browser to persist storage').click();
        await settle();

        expect(notice()).toBe(null);
    });

    test('a refusal leaves the notice up — nothing hides it on its own', async () => {
        mocks.grantOnRequest = false;
        drawPanel();
        await settle();

        noticeButton(notice(), 'Ask the browser to persist storage').click();
        await settle();

        expect(notice()).not.toBe(null);
        expect(mocks.dismissNoticeCalls).toBe(0);
    });

    test('dismissing records the decision and never asks the browser', async () => {
        drawPanel();
        await settle();

        noticeButton(notice(), 'Not now').click();
        await settle();

        expect(mocks.dismissNoticeCalls).toBe(1);
        expect(mocks.requestPersistenceCalls).toBe(0);
        expect(notice()).toBe(null);
    });
});

describe('opening the command palette on a phone', () => {
    test('the button is absent on desktop, where Ctrl/Cmd+K already works', () => {
        mocks.coarsePointer = false;
        drawPanel();

        expect(
            [...document.querySelectorAll('.toolasha-utility-button')].find((b) => b.textContent === 'Command Palette')
        ).toBeUndefined();
    });

    test('on a phone, the button opens the palette', () => {
        mocks.coarsePointer = true;
        drawPanel();

        const button = [...document.querySelectorAll('.toolasha-utility-button')].find(
            (b) => b.textContent === 'Command Palette'
        );
        expect(button).toBeTruthy();

        button.click();

        expect(mocks.paletteOpened).toBe(1);
    });
});

describe('the Overlay sidebar entry switch', () => {
    beforeEach(() => {
        mocks.settingsMap.overlayTabButton = { id: 'overlayTabButton', isTrue: true, value: true };
        mocks.settingsMap.overlayPanel = { id: 'overlayPanel', isTrue: true, value: true };
    });

    test.each(['overlayTabButton', 'overlayPanel'])('is disabled with a reason while %s is off', async (key) => {
        mocks.coarsePointer = true;
        mocks.settingsMap[key].isTrue = false;
        drawPanel();
        await settle();

        expect(launcherButton()).toBeUndefined();
        const btn = [...document.querySelectorAll('.toolasha-utility-button')].find((b) =>
            /Overlay sidebar entry unavailable/.test(b.textContent)
        );
        expect(btn.disabled).toBe(true);
        expect(btn.title).toMatch(/Turn on both/);
    });

    /** @returns {HTMLElement|undefined} The recovery button, once drawn */
    function launcherButton() {
        return [...document.querySelectorAll('.toolasha-utility-button')].find((b) =>
            /^(Show|Hide) the Overlay sidebar entry$/.test(b.textContent)
        );
    }

    test('is absent on desktop — there is no launcher there to recover', () => {
        mocks.coarsePointer = false;
        drawPanel();

        expect(launcherButton()).toBeUndefined();
    });

    test('on a phone with the entry hidden, offers to show it, and showing it relabels to Hide', async () => {
        mocks.coarsePointer = true;
        mocks.launcherHidden = true;
        drawPanel();
        await settle();

        expect(launcherButton().textContent).toBe('Show the Overlay sidebar entry');
        expect(launcherButton().disabled).toBe(false);

        launcherButton().click();
        await settle();

        expect(mocks.launcherShowCalls).toBe(1);
        expect(mocks.launcherHidden).toBe(false);
        expect(launcherButton().textContent).toBe('Hide the Overlay sidebar entry');
    });

    test('with the entry shown, offers to hide it, and hiding it relabels to Show', async () => {
        mocks.coarsePointer = true;
        mocks.launcherHidden = false;
        drawPanel();
        await settle();

        expect(launcherButton().textContent).toBe('Hide the Overlay sidebar entry');
        expect(launcherButton().disabled).toBe(false);

        launcherButton().click();
        await settle();

        expect(mocks.launcherHidden).toBe(true);
        expect(launcherButton().textContent).toBe('Show the Overlay sidebar entry');
    });

    test('relabels as soon as it is pressed, before the debounced save lands, so a second press undoes the first', async () => {
        mocks.coarsePointer = true;
        mocks.launcherHidden = false;
        let finishSave;
        mocks.slowSave = new Promise((resolve) => (finishSave = resolve));
        drawPanel();
        await settle();

        launcherButton().click();
        await settle();
        expect(mocks.launcherHidden).toBe(true);
        expect(launcherButton().textContent).toBe('Show the Overlay sidebar entry');

        launcherButton().click();
        await settle();
        expect(mocks.launcherHidden).toBe(false);
        expect(launcherButton().textContent).toBe('Hide the Overlay sidebar entry');

        finishSave();
        mocks.slowSave = null;
    });

    test("never writes a synced setting — only calls overlay-tab-button.js's own API", async () => {
        mocks.coarsePointer = true;
        mocks.launcherHidden = true;
        drawPanel();
        await settle();

        launcherButton().click();
        await settle();

        expect(mocks.written).toEqual([]);
        expect(mocks.store.size).toBe(0);
    });

    test('tearing the panel down removes the control along with everything else', async () => {
        mocks.coarsePointer = true;
        mocks.launcherHidden = true;
        drawPanel();
        await settle();
        expect(launcherButton()).toBeTruthy();

        settingsUI.cleanup();

        expect(launcherButton()).toBeUndefined();
    });
});

describe('what auto-detection is currently deciding', () => {
    /** @returns {HTMLOptionElement} The mobile mode select's auto option */
    function autoOption() {
        drawPanel();
        return document.querySelector('#mobileMode option[value="auto"]');
    }

    test('a touchscreen is said to be one', () => {
        mocks.coarsePointer = true;

        expect(autoOption().textContent).toContain('mobile');
    });

    test('and so is a cursor', () => {
        // Without this the setting reads "Auto-detect" on the one machine where
        // the detection is wrong, and looks exactly as correct as it does on
        // every machine where it is right
        expect(autoOption().textContent).toContain('desktop');
    });

    test('the schema label is kept, not replaced', () => {
        expect(autoOption().textContent).toContain('Auto-detect');
    });

    test('the other options are left alone', () => {
        drawPanel();

        expect(document.querySelector('#mobileMode option[value="on"]').textContent.trim()).toBe('On');
    });
});

describe('collapse all and expand all', () => {
    test('one press folds every group, the other opens them, and both are remembered', () => {
        const panel = drawPanel();
        const groups = [...panel.querySelectorAll('.toolasha-settings-group')];
        expect(groups.length).toBeGreaterThan(0);

        panel.querySelector('.toolasha-collapse-all').click();
        expect(groups.every((g) => g.classList.contains('collapsed'))).toBe(true);
        expect(settingsUI.collapsedGroups.size).toBe(groups.length);

        panel.querySelector('.toolasha-expand-all').click();
        expect(groups.some((g) => g.classList.contains('collapsed'))).toBe(false);
        expect(settingsUI.collapsedGroups.size).toBe(0);
    });
});

describe('the search box', () => {
    test('it is the first thing in the panel, ahead of everything else', () => {
        const card = drawPanel();
        expect(card.children[0].querySelector('.toolasha-search-input')).not.toBe(null);
    });

    test('typing narrows to the rows whose label matches', async () => {
        drawPanel();

        await typeSearch('net worth');

        expect(row('networth').style.display).toBe('flex');
        expect(row('actionBar_enabled').style.display).toBe('none');
        expect(row('market_showOrderTotals').style.display).toBe('none');
    });

    test('the match is case-insensitive and a substring, not a whole word', async () => {
        drawPanel();

        await typeSearch('OMBAT SIM');

        expect(row('combatSim').style.display).toBe('flex');
        expect(row('networth').style.display).toBe('none');
    });

    test('help text counts as searchable, not just the label', async () => {
        drawPanel();

        // "stash" appears only in the Net worth help line
        await typeSearch('stash');

        expect(row('networth').style.display).toBe('flex');
        expect(row('market_showOrderTotals').style.display).toBe('none');
    });

    test('a section heading matches, and takes its whole section with it', async () => {
        const card = drawPanel();

        await typeSearch('market');

        const market = card.querySelector('.toolasha-settings-group[data-group="market"]');
        expect(market.style.display).toBe('block');
        expect(row('networth').style.display).toBe('flex');
        expect(row('market_showOrderTotals').style.display).toBe('flex');
        expect(card.querySelector('.toolasha-settings-group[data-group="general"]').style.display).toBe('none');
    });

    test('a section with nothing matching is hidden, the one with a match stays up', async () => {
        const card = drawPanel();

        await typeSearch('net worth');

        expect(card.querySelector('.toolasha-settings-group[data-group="market"]').style.display).toBe('block');
        expect(card.querySelector('.toolasha-settings-group[data-group="general"]').style.display).toBe('none');
    });

    test('clearing puts every row and group back', async () => {
        const card = drawPanel();
        await typeSearch('net worth');
        expect(row('actionBar_enabled').style.display).toBe('none');

        card.querySelector('.toolasha-search-clear').click();

        for (const setting of card.querySelectorAll('.toolasha-setting')) {
            expect(setting.style.display).toBe('flex');
        }
        for (const group of card.querySelectorAll('.toolasha-settings-group')) {
            expect(group.style.display).toBe('block');
        }
        expect(card.querySelector('.toolasha-search-input').value).toBe('');
    });

    test('filtering only touches display — a toggle keeps the value it had', async () => {
        const card = drawPanel();
        const box = card.querySelector('#actionBar_enabled');
        const before = box.checked;

        await typeSearch('net worth');
        await typeSearch('');

        // The same element, not a redrawn one, still carrying its state
        expect(card.querySelector('#actionBar_enabled')).toBe(box);
        expect(box.checked).toBe(before);
    });

    test('Escape empties the box and restores the panel', async () => {
        const card = drawPanel();
        const search = card.querySelector('.toolasha-search-input');
        await typeSearch('net worth');
        expect(row('actionBar_enabled').style.display).toBe('none');

        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

        expect(search.value).toBe('');
        expect(row('actionBar_enabled').style.display).toBe('flex');
    });

    test('keys typed in the box never reach the game', () => {
        const card = drawPanel();
        const search = card.querySelector('.toolasha-search-input');
        const heard = [];
        document.addEventListener('keydown', (e) => heard.push(e.key));

        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

        expect(heard).toEqual([]);
    });

    test('a burst of keystrokes filters once, at the end', async () => {
        drawPanel();
        const search = document.querySelector('.toolasha-search-input');
        const applied = vi.spyOn(settingsUI, 'applySettingsFilter');

        for (const text of ['n', 'ne', 'net', 'net ', 'net w']) {
            search.value = text;
            search.dispatchEvent(new Event('input', { bubbles: true }));
        }
        expect(applied).not.toHaveBeenCalled();

        await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 20));
        expect(applied).toHaveBeenCalledTimes(1);
        expect(row('networth').style.display).toBe('flex');
        applied.mockRestore();
    });
});

describe('the device-wide live prices box', () => {
    function gameSettingsPanel() {
        const host = document.createElement('div');
        host.className = 'SettingsPanel_tabsComponentContainer__abc';
        const tabs = document.createElement('div');
        tabs.className = 'MuiTabs-flexContainer';
        const panels = document.createElement('div');
        panels.className = 'TabsComponent_tabPanelsContainer__def';
        host.append(tabs, panels);
        document.body.appendChild(host);
    }

    afterEach(() => {
        mocks.loadResult = null;
        mocks.deviceLivePrices = undefined;
    });

    test("shows the device copy the market reads, not this character's stale stored one", async () => {
        // Turned off from another character: the device copy says off, this character's record still says on
        mocks.loadResult = { pricing_useLivePrices: { id: 'pricing_useLivePrices', type: 'checkbox', isTrue: true } };
        mocks.deviceLivePrices = false;
        gameSettingsPanel();

        await settingsUI.injectSettingsTab();

        expect(settingsUI.currentSettings.pricing_useLivePrices.isTrue).toBe(false);
    });

    test('shows on when the device copy is on and the character record says off', async () => {
        mocks.loadResult = { pricing_useLivePrices: { id: 'pricing_useLivePrices', type: 'checkbox', isTrue: false } };
        mocks.deviceLivePrices = true;
        gameSettingsPanel();

        await settingsUI.injectSettingsTab();

        expect(settingsUI.currentSettings.pricing_useLivePrices.isTrue).toBe(true);
    });

    test('an unreadable device copy keeps what config is running with', async () => {
        mocks.loadResult = { pricing_useLivePrices: { id: 'pricing_useLivePrices', type: 'checkbox', isTrue: true } };
        mocks.deviceLivePrices = undefined;
        gameSettingsPanel();

        await settingsUI.injectSettingsTab();

        // config's own map (the mock's settingsMap) has no live-prices entry: it runs with off
        expect(settingsUI.currentSettings.pricing_useLivePrices.isTrue).toBe(false);
    });
});

describe('injecting the tab into a panel React may take away', () => {
    /**
     * The game's settings panel, as the selectors expect to find it.
     * @returns {{host: HTMLElement, tabs: HTMLElement, panels: HTMLElement}}
     */
    function gameSettingsPanel() {
        const host = document.createElement('div');
        host.className = 'SettingsPanel_tabsComponentContainer__abc';
        const tabs = document.createElement('div');
        tabs.className = 'MuiTabs-flexContainer';
        const panels = document.createElement('div');
        panels.className = 'TabsComponent_tabPanelsContainer__def';
        host.append(tabs, panels);
        document.body.appendChild(host);
        return { host, tabs, panels };
    }

    test('the settings are drawn when the tab is first pressed, and only once', async () => {
        const { tabs, panels } = gameSettingsPanel();

        await settingsUI.injectSettingsTab();

        expect(panels.querySelector('#toolasha-settings-content')).toBeNull();
        const tab = tabs.querySelector('#toolasha-settings-tab');
        tab.click();
        const card = panels.querySelector('#toolasha-settings-content');
        expect(card.querySelector('.toolasha-search-input')).not.toBeNull();
        tab.click();
        expect(panels.querySelectorAll('#toolasha-settings-content')).toHaveLength(1);
        expect(panels.querySelector('#toolasha-settings-content')).toBe(card);
    });

    test('the tab lands in the live panel', async () => {
        const { tabs, panels } = gameSettingsPanel();

        await settingsUI.injectSettingsTab();

        expect(tabs.querySelector('#toolasha-settings-tab')).not.toBeNull();
        expect(panels.children.length).toBeGreaterThan(0);
    });

    test('a remount while the settings load is in flight is not appended into', async () => {
        // The containers are captured before the await; React can replace the
        // whole panel while storage answers, and appending into the orphans
        // loses the tab until some later mutation happens to trigger another pass
        const first = gameSettingsPanel();

        let release;
        mocks.loadGate = new Promise((resolve) => {
            release = resolve;
        });

        const injecting = settingsUI.injectSettingsTab();

        first.host.remove();
        const second = gameSettingsPanel();

        release();
        await injecting;

        expect(first.tabs.querySelector('#toolasha-settings-tab')).toBeNull();
        expect(second.tabs.querySelector('#toolasha-settings-tab')).toBeNull();

        // And the next pass, against the live panel, works
        mocks.loadGate = null;
        await settingsUI.injectSettingsTab();

        expect(second.tabs.querySelector('#toolasha-settings-tab')).not.toBeNull();
    });
});

describe('a panel load that predates an Iron Cow reconcile', () => {
    test('takes the runtime value of a managed setting over the stale stored one', async () => {
        const id = 'itemTooltip_alchemyInsteadOfBuying';
        mocks.settingsMap[id] = { id, type: 'checkbox', isTrue: false, value: false };
        // The stored read was captured before the reconcile forced the setting off
        mocks.loadResult = { ...mocks.settingsMap, [id]: { id, type: 'checkbox', isTrue: true, value: true } };
        const host = document.createElement('div');
        host.className = 'SettingsPanel_tabsComponentContainer__abc';
        const tabs = document.createElement('div');
        tabs.className = 'MuiTabs-flexContainer';
        const panels = document.createElement('div');
        panels.className = 'TabsComponent_tabPanelsContainer__def';
        host.append(tabs, panels);
        document.body.appendChild(host);
        const { default: ironCowMode } = await import('./iron-cow-mode.js');
        const enabled = vi.spyOn(ironCowMode, 'isEnabled').mockReturnValue(true);
        try {
            await settingsUI.injectSettingsTab();
            expect(settingsUI.currentSettings[id].isTrue).toBe(false);
            // With the mode off the fresh stored read wins (another tab may have changed it)
            enabled.mockReturnValue(false);
            mocks.loadResult = { ...mocks.settingsMap, [id]: { id, type: 'checkbox', isTrue: true, value: true } };
            document.querySelector('#toolasha-settings-tab')?.remove();
            await settingsUI.injectSettingsTab();
            expect(settingsUI.currentSettings[id].isTrue).toBe(true);
        } finally {
            enabled.mockRestore();
            mocks.loadResult = null;
            delete mocks.settingsMap[id];
            document.body.innerHTML = '';
            settingsUI.currentSettings = {};
        }
    });
});

describe("switching tabs only touches this panel's own tab list", () => {
    /**
     * The game's settings panel, with one existing (non-Toolasha) tab already
     * selected, plus a matching panel so the click handler's index lookup
     * resolves.
     * @returns {{tabs: HTMLElement, panels: HTMLElement, existingTab: HTMLElement}}
     */
    function gameSettingsPanelWithExistingTab() {
        const host = document.createElement('div');
        host.className = 'SettingsPanel_tabsComponentContainer__abc';
        const tabs = document.createElement('div');
        tabs.className = 'MuiTabs-flexContainer';
        tabs.setAttribute('role', 'tablist');

        const existingTab = document.createElement('button');
        existingTab.setAttribute('role', 'tab');
        existingTab.setAttribute('aria-selected', 'true');
        existingTab.setAttribute('tabindex', '0');
        existingTab.classList.add('Mui-selected');
        existingTab.textContent = 'Inventory';
        tabs.appendChild(existingTab);

        const panels = document.createElement('div');
        panels.className = 'TabsComponent_tabPanelsContainer__def';
        const existingPanel = document.createElement('div');
        existingPanel.className = 'TabPanel_tabPanel__existing';
        panels.appendChild(existingPanel);

        host.append(tabs, panels);
        document.body.appendChild(host);
        return { tabs, panels, existingTab };
    }

    /** An unrelated MUI tab bar elsewhere on the page (e.g. a chat channel bar). */
    function unrelatedTabBar() {
        const bar = document.createElement('div');
        bar.className = 'MuiTabs-flexContainer';
        bar.setAttribute('role', 'tablist');

        const selectedTab = document.createElement('button');
        selectedTab.setAttribute('role', 'tab');
        selectedTab.setAttribute('aria-selected', 'true');
        selectedTab.setAttribute('tabindex', '0');
        selectedTab.classList.add('Mui-selected');
        selectedTab.textContent = 'General';
        bar.appendChild(selectedTab);

        document.body.appendChild(bar);
        return { bar, selectedTab };
    }

    test('clicking the Toolasha tab leaves other tab bars alone', async () => {
        const { tabs, existingTab } = gameSettingsPanelWithExistingTab();
        const { selectedTab } = unrelatedTabBar();

        await settingsUI.injectSettingsTab();

        const toolashaTab = tabs.querySelector('#toolasha-settings-tab');
        expect(toolashaTab).not.toBeNull();

        toolashaTab.click();

        // The settings panel's own tabs moved correctly.
        expect(toolashaTab.getAttribute('aria-selected')).toBe('true');
        expect(toolashaTab.classList.contains('Mui-selected')).toBe(true);
        expect(existingTab.getAttribute('aria-selected')).toBe('false');
        expect(existingTab.getAttribute('tabindex')).toBe('-1');
        expect(existingTab.classList.contains('Mui-selected')).toBe(false);

        // An unrelated tab bar elsewhere in the document (chat channels, the
        // top-right panel, ...) is untouched: its React state never changed,
        // so if this code stripped its class the tab would stay unpainted.
        expect(selectedTab.getAttribute('aria-selected')).toBe('true');
        expect(selectedTab.getAttribute('tabindex')).toBe('0');
        expect(selectedTab.classList.contains('Mui-selected')).toBe(true);
    });
});

describe('the device-wide settings carry-over record', () => {
    test('is cleared once per page, however often the panel initializes, and a failure never throws', async () => {
        sharedRecord.fail = true;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await settingsUI.initialize();
            await settingsUI.initialize();
            await new Promise((resolve) => setTimeout(resolve, 0));
            // The earlier describes may have initialized already; either way, never more than once in all
            expect(sharedRecord.clears).toBe(1);
        } finally {
            sharedRecord.fail = false;
            warn.mockRestore();
            settingsUI.cleanup();
        }
    });
});

describe('Iron Cow catches up with settings it came to manage later', () => {
    test('a later character settings load reconciles the mode again, hooked once', async () => {
        const { default: ironCowMode } = await import('./iron-cow-mode.js');
        const reconcile = vi.spyOn(ironCowMode, 'reconcile').mockResolvedValue();
        try {
            await settingsUI.initialize();
            await settingsUI.initialize();
            expect(reconcile).toHaveBeenCalled();
            const hooks = mocks.settingsLoaded.length;
            expect(hooks).toBe(1);
            reconcile.mockClear();
            // A character switch loads the arriving character's settings
            mocks.settingsLoaded[0]();
            expect(reconcile).toHaveBeenCalledTimes(1);
        } finally {
            reconcile.mockRestore();
            settingsUI.cleanup();
        }
    });
});

describe('an open panel follows an Iron Cow reconcile', () => {
    test('the working copy and the input take the value the reconcile forced', async () => {
        const { default: ironCowMode } = await import('./iron-cow-mode.js');
        const id = 'itemTooltip_alchemyInsteadOfBuying';
        mocks.settingsMap[id] = { id, type: 'checkbox', isTrue: true, value: true };
        settingsUI.currentSettings = { [id]: { isTrue: true } };
        document.body.innerHTML = `<div class="toolasha-setting" data-setting-id="${id}">
            <input type="checkbox" id="${id}" checked></div>`;
        const reconcile = vi.spyOn(ironCowMode, 'reconcile').mockImplementation(async () => {
            mocks.settingsMap[id].isTrue = false;
            mocks.settingsMap[id].value = false;
        });
        try {
            await settingsUI._reconcileIronCow();
            expect(settingsUI.currentSettings[id].isTrue).toBe(false);
            expect(document.getElementById(id).checked).toBe(false);
        } finally {
            reconcile.mockRestore();
            document.body.innerHTML = '';
            delete mocks.settingsMap[id];
            settingsUI.currentSettings = {};
        }
    });
});

describe('a reconciled slider or color keeps its second display in step', () => {
    test('the slider value label and the color text follow the forced value', async () => {
        const { default: ironCowMode } = await import('./iron-cow-mode.js');
        const slider = 'market_visibleItemCountOpacity';
        mocks.settingsMap[slider] = { id: slider, type: 'slider', value: 50 };
        settingsUI.currentSettings = { [slider]: { value: 50 } };
        document.body.innerHTML = `<div class="toolasha-setting" data-setting-id="${slider}">
            <input type="range" id="${slider}" value="50"><span id="${slider}_value">50</span></div>`;
        const reconcile = vi.spyOn(ironCowMode, 'reconcile').mockImplementation(async () => {
            mocks.settingsMap[slider].value = 20;
        });
        try {
            await settingsUI._reconcileIronCow();
            expect(document.getElementById(slider).value).toBe('20');
            expect(document.getElementById(`${slider}_value`).textContent).toBe('20');
        } finally {
            reconcile.mockRestore();
            document.body.innerHTML = '';
            delete mocks.settingsMap[slider];
            settingsUI.currentSettings = {};
        }
    });
});

describe('the tab census join does not depend on the command palette', () => {
    test('initialize() joins it and a full cleanup() leaves it', async () => {
        await settingsUI.initialize();
        expect(mocks.censusCalls).toEqual(['join']);
        settingsUI.cleanup();
        expect(mocks.censusCalls).toEqual(['join', 'leave']);
    });
});

describe('tearing the panel down leaves the settings alone', () => {
    // `cleanupDOM` runs on `character_initialized`, which a plain reconnect or
    // re-login to the same character fires with no switch events behind it —
    // nothing reloads config afterwards. Emptying the map there left every read
    // on the shipped default and every write in the queue that only a load
    // drains: switches moved, nothing was stored, a refresh showed none of it.
    test('cleanupDOM does not empty the config cache', () => {
        settingsUI.cleanupDOM();

        expect(mocks.cacheClears).toBe(0);
    });

    test('the full shutdown does not empty it either', () => {
        settingsUI.cleanup();

        expect(mocks.cacheClears).toBe(0);
    });
});

describe('restoring a backup says whether it worked', () => {
    /**
     * Drive `handleFullRestore` end to end: the file input it builds is
     * detached, so it is caught on the way out of `createElement` and handed a
     * file the way a picker would.
     * @param {Object} payload - The backup file's contents
     * @returns {Promise<void>}
     */
    async function restore(payload) {
        const created = [];
        const realCreate = document.createElement.bind(document);
        const spy = vi.spyOn(document, 'createElement').mockImplementation((tag) => {
            const element = realCreate(tag);
            if (tag === 'input') created.push(element);
            return element;
        });

        settingsUI.handleFullRestore();
        spy.mockRestore();

        const input = created.at(-1);
        Object.defineProperty(input, 'files', {
            configurable: true,
            value: [{ text: async () => JSON.stringify(payload) }],
        });
        input.dispatchEvent(new Event('change'));
        // Let the handler's awaits settle
        await new Promise((resolve) => setTimeout(resolve, 0));
    }

    beforeEach(() => {
        mocks.choiceAnswer = 'restore';
        mocks.importResult = { restored: {}, expected: {}, failed: [], complete: true };
        mocks.restoreNotes.length = 0;
        mocks.noteRecorded = true;
        globalThis.alert = vi.fn();
    });

    afterEach(() => {
        mocks.choiceAnswer = null;
        Object.assign(mocks, { syncHold: undefined, importSilent: false });
    });

    test('a store that took nothing is named, and the restore is not called done', async () => {
        // "Restored 0 entries across 1 stores" used to be the success message
        // for a restore that wrote nothing at all
        mocks.importResult = {
            restored: { xpHistory: 0 },
            expected: { xpHistory: 40 },
            failed: [{ store: 'xpHistory', expected: 40, written: 0 }],
            complete: false,
        };

        await restore({ formatVersion: 1, stores: { xpHistory: {} } });

        const said = globalThis.alert.mock.calls.at(-1)[0];
        expect(said).toContain('did not finish');
        expect(said).toContain('xpHistory (0/40)');
        expect(said).not.toContain('Reload');
    });

    test('syncs run again however the restore ends, one that never reports back included', async () => {
        const release = vi.fn(async () => {});
        mocks.syncHold = { ok: true, release };
        for (const silent of [false, true]) {
            mocks.importSilent = silent;
            mocks.importResult = { restored: {}, expected: {}, failed: [], complete: false };
            release.mockClear();
            await restore({ formatVersion: 1, stores: { xpHistory: {} } });
            expect(release).toHaveBeenCalled();
        }
        // Refused: said, and nothing restored
        mocks.syncHold = { ok: false, message: 'a sync is busy' };
        mocks.importOptions = null;
        await restore({ formatVersion: 1, stores: { xpHistory: {} } });
        expect(globalThis.alert.mock.calls.at(-1)[0]).toBe('Restoring the backup failed: a sync is busy');
        expect(mocks.importOptions).toBeNull();
    });

    test('a partial restore still tells the sync which stores landed, so its merge does not undo them', async () => {
        mocks.importResult = {
            restored: { settings: 12, xpHistory: 0, dungeonRuns: 3 },
            expected: { settings: 12, xpHistory: 40, dungeonRuns: 3 },
            failed: [{ store: 'xpHistory', expected: 40, written: 0 }],
            complete: false,
        };

        await restore({ formatVersion: 1, stores: { settings: {}, xpHistory: {}, dungeonRuns: {} } });

        expect(mocks.restoreNotes).toEqual([['settings', 'dungeonRuns']]);
    });

    test('a restore the sync could not record warns that the next pull may undo it', async () => {
        mocks.noteRecorded = false;
        mocks.importResult = {
            restored: { settings: 12 },
            expected: { settings: 12 },
            failed: [],
            complete: true,
        };

        await restore({ formatVersion: 1, stores: { settings: {} } });

        const said = globalThis.alert.mock.calls.at(-1)[0];
        expect(said).toContain('Reload now');
        expect(said).toContain('next sync may undo parts of it');
    });

    test('a recorded restore carries no sync warning', async () => {
        mocks.importResult = {
            restored: { settings: 12 },
            expected: { settings: 12 },
            failed: [],
            complete: true,
        };

        await restore({ formatVersion: 1, stores: { settings: {} } });

        expect(globalThis.alert.mock.calls.at(-1)[0]).not.toContain('Warning');
    });

    test('a clean restore asks for a reload, and says what a delayed one costs', async () => {
        mocks.importResult = {
            restored: { settings: 12 },
            expected: { settings: 12 },
            failed: [],
            complete: true,
        };

        await restore({ formatVersion: 1, stores: { settings: {} } });

        const said = globalThis.alert.mock.calls.at(-1)[0];
        expect(said).toContain('Restored 12 entries');
        expect(said).toContain('changes made before reloading will not be kept');
    });

    test('data this version has no place for is named, whether or not the rest finished', async () => {
        const skipped = [{ store: 'newerStore', entries: 7 }];
        mocks.importResult = {
            restored: { settings: 12 },
            expected: { settings: 12 },
            failed: [],
            complete: true,
            skipped,
        };
        await restore({ formatVersion: 1, stores: { settings: {}, newerStore: {} } });
        expect(globalThis.alert.mock.calls.at(-1)[0]).toContain('Not restored: newerStore (7)');

        mocks.importResult = {
            restored: { settings: 0 },
            expected: { settings: 12 },
            failed: [{ store: 'settings', expected: 12, written: 0 }],
            complete: false,
            skipped,
        };
        await restore({ formatVersion: 1, stores: { settings: {}, newerStore: {} } });
        expect(globalThis.alert.mock.calls.at(-1)[0]).toContain('Not restored: newerStore (7)');
    });

    test('a restore from the button asks to be marked until it finishes', async () => {
        mocks.importResult = { restored: { settings: 12 }, expected: { settings: 12 }, failed: [], complete: true };
        mocks.importOptions = null;
        await restore({ formatVersion: 1, stores: { settings: {} } });
        expect(mocks.importOptions).toMatchObject({ markUnfinished: true });
    });

    test('a backup saved without damaged records says so before and after the restore', async () => {
        mocks.importResult = { restored: { settings: 12 }, expected: { settings: 12 }, failed: [], complete: true };
        const leftOut = [{ store: 'xpHistory', records: 2, keys: ['a', 'b'] }];
        await restore({ formatVersion: 1, stores: { settings: {} }, leftOut });

        expect(mocks.choiceCalls.at(-1).message).toContain('not complete. Saved without: xpHistory (2 records)');
        expect(globalThis.alert.mock.calls.at(-1)[0]).toContain('xpHistory (2 records)');

        await restore({ formatVersion: 1, stores: { settings: {} } });
        expect(mocks.choiceCalls.at(-1).message).not.toContain('not complete');
        expect(globalThis.alert.mock.calls.at(-1)[0]).not.toContain('Not in this backup');
    });

    test('Back Up Everything names what it had to leave out, on screen and in the file name', async () => {
        const button = document.createElement('button');
        mocks.leftOut = [{ store: 'xpHistory', records: 1, keys: ['a'] }];
        try {
            await settingsUI.handleFullBackup(button);
        } finally {
            mocks.leftOut = [];
        }
        expect(button.textContent).toBe('Saved, incomplete');
        expect(mocks.downloads.at(-1)).toMatch(/-incomplete\.json$/);
        expect(globalThis.alert.mock.calls.at(-1)[0]).toContain('xpHistory (1 record)');
        expect(globalThis.alert.mock.calls.at(-1)[0]).toContain('needs this version of Toollennium or a newer one');

        globalThis.alert.mockClear();
        await settingsUI.handleFullBackup(button);
        expect(button.textContent).toBe('Saved ✓');
        expect(mocks.downloads.at(-1)).not.toContain('incomplete');
        expect(globalThis.alert).not.toHaveBeenCalled();
    });

    test('Back Up Everything says when the file holds a credential, before and after saving', async () => {
        const host = document.createElement('div');
        settingsUI.addUtilityButtons(host);
        const button = [...host.querySelectorAll('button')].find((el) => el.textContent.includes('Back Up Everything'));
        expect(button.title).toContain('GitHub token');
        document.body.innerHTML = '';
        await settingsUI.handleFullBackup(button);
        expect(document.body.textContent).not.toContain('plain text');
        mocks.secretsNotice = 'This file holds your token, in plain text.';
        try {
            await settingsUI.handleFullBackup(button);
        } finally {
            mocks.secretsNotice = '';
        }
        expect(document.body.textContent).toContain('This file holds your token, in plain text.');
    });

    test('a restore that latched stores is logged as a restore prompt naming them', async () => {
        reloadPrompts.length = 0;
        let promptsWhenAlertShown = null;
        globalThis.alert.mockImplementationOnce(() => {
            promptsWhenAlertShown = reloadPrompts.length;
        });
        mocks.importResult = {
            restored: { settings: 12, xpHistory: 3 },
            expected: { settings: 12, xpHistory: 3 },
            failed: [],
            complete: true,
        };

        await restore({ formatVersion: 1, stores: { settings: {}, xpHistory: {} } });

        // Recorded after the blocking alert closes, so an automatic countdown starts visible
        expect(promptsWhenAlertShown).toBe(0);
        expect(reloadPrompts).toHaveLength(1);
        expect(reloadPrompts[0]).toMatchObject({ source: 'restore', records: ['settings', 'xpHistory'] });
    });

    test('a restore that did not finish asks for no reload and logs nothing', async () => {
        reloadPrompts.length = 0;
        mocks.importResult = {
            restored: { settings: 0 },
            expected: { settings: 5 },
            failed: [{ store: 'settings', written: 0, expected: 5 }],
            complete: false,
        };

        await restore({ formatVersion: 1, stores: { settings: {} } });

        expect(reloadPrompts).toHaveLength(0);
    });
});

describe('the pro-defaults reset button', () => {
    /** @returns {HTMLElement} The reset button the schema's `button` row renders */
    function resetButton() {
        return document.querySelector('.toolasha-setting-action-btn[data-setting-id="enhanceSim_resetProDefaults"]');
    }

    /** @param {string} id @returns {{enabled: HTMLInputElement, tier: HTMLSelectElement|null, level: HTMLInputElement}} */
    function gearInputs(id) {
        return {
            enabled: document.getElementById(`${id}_enabled`),
            tier: document.getElementById(`${id}_tier`),
            level: document.getElementById(`${id}_level`),
        };
    }

    test('a button row renders a real button and stores nothing', () => {
        drawPanel();
        const button = resetButton();
        expect(button).not.toBe(null);
        expect(button.textContent.trim()).toBe('Reset to pro defaults');
        // Nothing was written just by drawing it
        expect(mocks.written.filter(([id]) => id === 'enhanceSim_resetProDefaults')).toEqual([]);
    });

    test('pressing it writes every governed default through the same stores a hand edit uses', async () => {
        drawPanel();
        document.getElementById('enhanceSim_enhancingLevel').value = '5';

        resetButton().click();
        await settle();

        expect(mocks.written).toContainEqual(['enhanceSim_enhancingLevel', 140]);
        expect(mocks.written).toContainEqual([
            'enhanceSim_gear_enhancer',
            { enabled: true, tier: 'celestial', level: 15 },
        ]);
        expect(mocks.written).toContainEqual(['enhanceSim_gear_gloves', { enabled: true, level: 12 }]);
        // The setting the button does not govern is untouched
        expect(mocks.written.map(([id]) => id)).not.toContain('enhanceSim_autoDetect');
        // And the visible inputs now show what was stored
        expect(document.getElementById('enhanceSim_enhancingLevel').value).toBe('140');
        const enhancer = gearInputs('enhanceSim_gear_enhancer');
        expect(enhancer.enabled.checked).toBe(true);
        expect(enhancer.tier.value).toBe('celestial');
        expect(enhancer.level.value).toBe('15');
    });

    test('a gear row a hand edit disabled comes back clickable, not greyed with its box checked', async () => {
        drawPanel();
        const enhancer = gearInputs('enhanceSim_gear_enhancer');

        // Uncheck through the real change path, which greys tier and level out
        enhancer.enabled.checked = false;
        enhancer.enabled.dispatchEvent(new Event('change', { bubbles: true }));
        await settle();
        expect(enhancer.tier.style.cssText).toContain('pointer-events');

        resetButton().click();
        await settle();

        expect(enhancer.enabled.checked).toBe(true);
        expect(enhancer.tier.style.cssText).not.toContain('pointer-events');
        expect(enhancer.level.style.cssText).not.toContain('pointer-events');
    });

    test('while auto-detect is on, the detected display is left alone and the saved values take the defaults', async () => {
        drawPanel();
        mocks.settingsMap['enhanceSim_autoDetect'].isTrue = true;

        // The screen is showing detected values, and the saved map holds what
        // toggling auto-detect off will put back
        const enhancer = gearInputs('enhanceSim_gear_enhancer');
        enhancer.enabled.checked = false;
        enhancer.tier.value = 'holy';
        enhancer.level.value = '3';
        settingsUI._enhanceSimSavedValues = {
            enhanceSim_gear_enhancer: { enabled: false, tier: 'holy', level: '1' },
            enhanceSim_enhancingLevel: '7',
        };

        resetButton().click();
        await settle();

        // Stored values reset all the same
        expect(mocks.written).toContainEqual([
            'enhanceSim_gear_enhancer',
            { enabled: true, tier: 'celestial', level: 15 },
        ]);
        // The detected display did not get clobbered
        expect(enhancer.enabled.checked).toBe(false);
        expect(enhancer.tier.value).toBe('holy');
        expect(enhancer.level.value).toBe('3');
        // But what toggling auto-detect off restores is now the defaults
        expect(settingsUI._enhanceSimSavedValues['enhanceSim_gear_enhancer']).toEqual({
            enabled: true,
            tier: 'celestial',
            level: '15',
        });
        expect(settingsUI._enhanceSimSavedValues['enhanceSim_enhancingLevel']).toBe('140');

        settingsUI._enhanceSimSavedValues = null;
    });
});

describe('editing a gear row', () => {
    test('a tierless row stores no tier key, so it can ever match its schema default again', async () => {
        drawPanel();
        const level = document.getElementById('enhanceSim_gear_gloves_level');
        level.value = '12';
        level.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));

        const stored = mocks.written.findLast(([id]) => id === 'enhanceSim_gear_gloves')[1];
        expect(stored).toEqual({ enabled: true, level: 12 });
        expect('tier' in stored).toBe(false);
    });

    test('a type is offered where the game has its item, and going back to the first one drops the key', async () => {
        drawPanel();
        const options = () => [...document.getElementById('enhanceSim_gear_gloves_tier').options].map((o) => o.text);
        expect(options()).toEqual(['Enchanted']);

        document.body.innerHTML = '';
        mocks.items = { '/items/explorers_gloves': {} };
        try {
            drawPanel();
            expect(options()).toEqual(['Enchanted', "Explorer's"]);
            const tier = document.getElementById('enhanceSim_gear_gloves_tier');
            const pick = async (value) => {
                tier.value = value;
                tier.dispatchEvent(new Event('change', { bubbles: true }));
                await new Promise((resolve) => setTimeout(resolve, 0));
                return mocks.written.findLast(([id]) => id === 'enhanceSim_gear_gloves')[1];
            };
            expect(await pick('explorers')).toEqual({ enabled: true, tier: 'explorers', level: 12 });
            expect(JSON.stringify(await pick(''))).toBe('{"enabled":true,"level":12}');
        } finally {
            mocks.items = {};
        }
    });

    test('a tiered row still stores its tier', async () => {
        drawPanel();
        const tier = document.getElementById('enhanceSim_gear_enhancer_tier');
        tier.value = 'holy';
        tier.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));

        const stored = mocks.written.findLast(([id]) => id === 'enhanceSim_gear_enhancer')[1];
        expect(stored).toEqual({ enabled: true, tier: 'holy', level: 15 });
    });
});

describe('the Buy and Sell pricing rows', () => {
    /**
     * @param {'buy'|'sell'} side - Transaction side
     * @returns {HTMLSelectElement|null} That side's dropdown in the panel
     */
    function pricingSelect(side) {
        const id = side === 'buy' ? 'profitCalc_pricingSideBuy' : 'profitCalc_pricingSideSell';
        return document.querySelector(`[data-pricing-side-row="${id}"]`);
    }

    /**
     * Pick an option the way a player does.
     * @param {'buy'|'sell'} side - Transaction side
     * @param {string} choice - 'instant' | 'patient' | 'patientTick'
     */
    function choose(side, choice) {
        const select = pricingSelect(side);
        select.value = choice;
        select.dispatchEvent(new Event('change', { bubbles: true }));
    }

    test('the group shows two dropdowns, and the three old rows are gone', () => {
        drawPanel();

        expect(row('profitCalc_pricingSideBuy')).not.toBe(null);
        expect(row('profitCalc_pricingSideSell')).not.toBe(null);
        for (const id of ['profitCalc_pricingMode', 'profitCalc_patientTickBuy', 'profitCalc_patientTickSell']) {
            expect(row(id), id).toBe(null);
        }
        expect(pricingSelect('buy').dataset.mwiPricingSide).toBe('buy');
        expect(pricingSelect('sell').dataset.mwiPricingSide).toBe('sell');
        // Not a setting of its own: an id would make the card's change handler
        // try to store the row
        expect(pricingSelect('buy').id).toBe('');
    });

    test('picking Bid +1 writes the mode and the buy tick together', () => {
        drawPanel();
        mocks.written = [];

        choose('buy', 'patientTick');

        expect(mocks.written).toEqual([
            ['profitCalc_pricingMode', 'optimistic'],
            ['profitCalc_patientTickBuy', true],
        ]);
        expect(pricingSelect('buy').value).toBe('patientTick');
        // The sell side was left where it was
        expect(pricingSelect('sell').value).toBe('patient');
    });

    test('choosing Instant clears that side’s tick and leaves the other alone', () => {
        drawPanel();
        choose('sell', 'patientTick');
        mocks.written = [];

        choose('sell', 'instant');

        expect(mocks.written).toEqual([
            ['profitCalc_pricingMode', 'conservative'],
            ['profitCalc_patientTickSell', false],
        ]);
        expect(pricingSelect('sell').value).toBe('instant');
    });

    test('a change made on another surface resyncs the rows', () => {
        drawPanel();
        expect(pricingSelect('buy').value).toBe('instant');

        // The skill toolbar's own dropdown, writing the same settings
        writeFromElsewhere('profitCalc_pricingMode', 'optimistic');
        writeFromElsewhere('profitCalc_patientTickBuy', true);

        expect(pricingSelect('buy').value).toBe('patientTick');
        expect(pricingSelect('sell').value).toBe('patient');
    });

    test('the naming checkbox retexts the options', () => {
        drawPanel();
        expect(Array.from(pricingSelect('buy').options).map((o) => o.textContent)).toEqual([
            'Buy: Ask (instant)',
            'Buy: Bid (patient)',
            'Buy: Bid +1 (patient)',
        ]);

        writeFromElsewhere('profitCalc_pricingNaming', true);

        expect(Array.from(pricingSelect('buy').options).map((o) => o.textContent)).toEqual([
            'Buy: Instant (ask)',
            'Buy: Patient (bid)',
            'Buy: Patient +1 (bid)',
        ]);
    });

    test('Iron Cow locks the rows and blocks a write', async () => {
        drawPanel();
        chip().click();
        await settle();

        for (const id of ['profitCalc_pricingSideBuy', 'profitCalc_pricingSideSell']) {
            expect(row(id).dataset.ironCowLocked, id).toBe('true');
            expect(row(id).style.pointerEvents, id).toBe('none');
        }

        mocks.written = [];
        choose('buy', 'patientTick');
        expect(mocks.written).toEqual([]);
        // and the dropdown is put back where the settings say it is
        expect(pricingSelect('buy').value).toBe('instant');
    });

    test('turning Iron Cow back off gives the rows back', async () => {
        drawPanel();
        chip().click();
        await settle();
        chip().click();
        await settle();

        for (const id of ['profitCalc_pricingSideBuy', 'profitCalc_pricingSideSell']) {
            expect(row(id).dataset.ironCowLocked, id).toBe(undefined);
            expect(row(id).style.pointerEvents, id).toBe('');
        }
        mocks.written = [];
        choose('buy', 'patient');
        expect(mocks.written).toEqual([['profitCalc_pricingMode', 'optimistic']]);
    });

    test('the old search terms still find them', async () => {
        drawPanel();

        await typeSearch('patient');
        expect(row('profitCalc_pricingSideBuy').style.display).toBe('flex');
        expect(row('profitCalc_pricingSideSell').style.display).toBe('flex');
        expect(row('networth').style.display).toBe('none');

        await typeSearch('+1 tick');
        expect(row('profitCalc_pricingSideBuy').style.display).toBe('flex');

        await typeSearch('ask');
        expect(row('profitCalc_pricingSideBuy').style.display).toBe('flex');
        expect(row('profitCalc_pricingSideSell').style.display).toBe('flex');
    });

    test('tearing the panel down drops the listeners that kept them in step', () => {
        drawPanel();
        settingsUI.cleanupDOM();

        expect(settingsUI.pricingRowUnsubscribes).toEqual([]);
        for (const callbacks of Object.values(mocks.listeners)) expect(callbacks).toEqual([]);
    });
});

describe('a sub-setting whose parent feature is off', () => {
    // `disabledBy` greys a row while its parent is ON (the enhancement bench
    // under auto-detect). A sub-feature is the opposite case: the row configures
    // something that is not running, and used to render as live as any other
    test('renders greyed and unclickable, and goes back to normal when the parent is switched on', () => {
        mocks.settingsMap['dungeonTracker'].isTrue = false;
        drawPanel();

        expect(row('dungeonTrackerUI').style.opacity).toBe('0.4');
        expect(row('dungeonTrackerUI').style.pointerEvents).toBe('none');

        mocks.settingsMap['dungeonTracker'].isTrue = true;
        settingsUI.applyDisabledByState();

        expect(row('dungeonTrackerUI').style.opacity).toBe('');
        expect(row('dungeonTrackerUI').style.pointerEvents).toBe('');
    });

    test('greying writes nothing — the child keeps the value it had', () => {
        mocks.settingsMap['dungeonTracker'].isTrue = false;
        drawPanel();

        expect(mocks.written).toEqual([]);
        expect(mocks.settingsMap['dungeonTrackerUI'].isTrue).toBe(true);
    });

    test('a grandchild greys with the grandparent even while its own parent is still ticked', () => {
        // Dungeon pace requires the panel, which requires the tracker. The panel's own box can stay
        // ticked under an off tracker, and the pace chip is exactly as dead as the panel
        mocks.settingsMap['dungeonTracker'].isTrue = false;
        mocks.settingsMap['dungeonTrackerUI'].isTrue = true;
        drawPanel();

        expect(row('dungeonPace').style.opacity).toBe('0.4');
        expect(row('dungeonPace').style.pointerEvents).toBe('none');

        mocks.settingsMap['dungeonTracker'].isTrue = true;
        settingsUI.applyDisabledByState();
        expect(row('dungeonPace').style.opacity).toBe('');

        mocks.settingsMap['dungeonTrackerUI'].isTrue = false;
        settingsUI.applyDisabledByState();
        expect(row('dungeonPace').style.opacity).toBe('0.4');
    });

    test('the parent being on leaves the row alone, so it is not greyed by accident', () => {
        mocks.settingsMap['dungeonTracker'].isTrue = true;
        drawPanel();

        expect(row('dungeonTrackerUI').style.opacity).toBe('');
    });
});

describe('a row Iron Cow locks that a parent also gates', () => {
    // Two passes paint the same two properties. The Iron Cow pass used to run
    // second, and its unlock branch clears them outright — so switching the mode
    // off un-greyed a row whose parent was still off. Real pairs:
    // `market_listingAgeFormat` under `market_listingAge`, `invSort_netOfTax`
    // under `inv_valueBadges` — the mode forces both parents to their off value.
    test('switching Iron Cow off leaves the row greyed while its parent is off', () => {
        mocks.settingsMap['ironCow_enabled'].isTrue = true;
        drawPanel();
        expect(row('market_showQueueFillTime').style.opacity).toBe('0.35');

        // The mode goes off and the snapshot restores a parent that was off
        mocks.settingsMap['ironCow_enabled'].isTrue = false;
        mocks.settingsMap['networth'].isTrue = false;
        settingsUI.applyDisabledByState();

        expect(row('market_showQueueFillTime').style.opacity).toBe('0.4');
        expect(row('market_showQueueFillTime').style.pointerEvents).toBe('none');
    });

    test('with the parent on, switching Iron Cow off returns the row to normal', () => {
        mocks.settingsMap['ironCow_enabled'].isTrue = true;
        drawPanel();

        mocks.settingsMap['ironCow_enabled'].isTrue = false;
        mocks.settingsMap['networth'].isTrue = true;
        settingsUI.applyDisabledByState();

        expect(row('market_showQueueFillTime').style.opacity).toBe('');
        expect(row('market_showQueueFillTime').style.pointerEvents).toBe('');
    });

    test('while the mode is on, its lock outranks the parent rather than being overwritten', () => {
        mocks.settingsMap['ironCow_enabled'].isTrue = true;
        mocks.settingsMap['networth'].isTrue = false;
        drawPanel();

        expect(row('market_showQueueFillTime').style.opacity).toBe('0.35');
    });
});

describe('resetting says what goes for every character', () => {
    /**
     * The reset ends in `window.location.reload()`, which happy-dom refuses to
     * run. Stubbed per test so the flow can be driven to the end.
     * @returns {Function} Restores what was there
     */
    function stubReload() {
        const original = Object.getOwnPropertyDescriptor(window, 'location');
        Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...window.location, reload: vi.fn() },
        });
        return () => (original ? Object.defineProperty(window, 'location', original) : undefined);
    }

    beforeEach(() => {
        globalThis.alert = vi.fn();
    });

    test('the dialog names what is lost across every character, not just "are you sure"', async () => {
        mocks.choiceAnswer = null;

        await settingsUI.handleReset();

        expect(mocks.choiceCalls).toHaveLength(1);
        const { message, choices } = mocks.choiceCalls[0];
        expect(message).toContain('every character on this device');
        // Each shared group is named, so nobody finds out by losing it
        expect(message).toMatch(/sync/i);
        expect(message).toMatch(/GitHub token/i);
        expect(message).toMatch(/colors/);
        expect(message).toMatch(/number format/i);
        expect(message).toMatch(/quiet hours/i);
        expect(choices.some((choice) => choice.tone === 'danger')).toBe(true);
    });

    test('a stock palette is not described as customized colors', async () => {
        mocks.choiceAnswer = null;
        // Both swatches sitting on their defaults — and color_profit's default
        // is written uppercase while the picker would hand back lowercase
        mocks.settingsMap.color_profit = { isTrue: '#ffffff' };
        mocks.settingsMap.color_loss = { isTrue: '#f87171' };

        await settingsUI.handleReset();

        const { message } = mocks.choiceCalls[0];
        expect(message).toContain('the shared colors');
        // The bug this replaced: every shareable swatch counted, so a player
        // who had picked none was warned about losing all of them
        expect(message).not.toMatch(/\d+ colors? you have customized/);
    });

    test('only the colors actually picked are counted', async () => {
        mocks.choiceAnswer = null;
        mocks.settingsMap.color_profit = { isTrue: '#123456' };
        mocks.settingsMap.color_loss = { isTrue: '#f87171' };

        await settingsUI.handleReset();

        const { message } = mocks.choiceCalls[0];
        expect(message).toContain('the 1 color you have customized');
    });

    test('declining does nothing at all', async () => {
        mocks.choiceAnswer = null;
        const restore = stubReload();

        await settingsUI.handleReset();

        expect(mocks.resets).toEqual([]);
        expect(globalThis.alert).not.toHaveBeenCalled();
        expect(window.location.reload).not.toHaveBeenCalled();
        restore();
    });

    test('accepting clears this character and the device-wide settings with it', async () => {
        mocks.choiceAnswer = 'reset';
        const restore = stubReload();

        await settingsUI.handleReset();

        // The character's own map first, then the whole-map write that reaches
        // the shared key — both, or the panel would show a token that is still
        // stored
        expect(mocks.resets).toEqual(['character', 'shared']);
        expect(window.location.reload).toHaveBeenCalled();
        restore();
    });
});

describe('the self-use keep list review', () => {
    /** The stored shape of a marks list: the stamped record */
    const rec = (items) => ({ v: 2, items });
    const rows = () => [...document.querySelectorAll('.toolasha-selfuse-keep-row')].map((row) => row.dataset.itemHrid);

    test("lists the current character's marked items, and Remove takes one off for good", async () => {
        mocks.store.set('selfUseWanted_char-1', rec(['/items/frenzy', '/items/puncture']));
        mocks.store.set('selfUseWanted_char-2', rec(['/items/fierce_aura']));
        const { default: selfUseWanted } = await import('../market/self-use-wanted.js');
        selfUseWanted._reset();

        await settingsUI.openSelfUseKeepList();
        expect(rows()).toEqual(['/items/frenzy', '/items/puncture']);

        document.querySelector('[data-item-hrid="/items/frenzy"] .toolasha-selfuse-keep-remove').click();
        await settle();
        expect(rows()).toEqual(['/items/puncture']);
        expect(mocks.store.get('selfUseWanted_char-1')).toMatchObject({ v: 3, items: ['/items/puncture'] });
        // Another character's list is not this panel's
        expect(mocks.store.get('selfUseWanted_char-2')).toEqual(rec(['/items/fierce_aura']));
    });

    test('the title and explanation follow the mark meaning', async () => {
        mocks.store.set('selfUseWanted_char-1', rec(['/items/frenzy']));
        const { default: selfUseWanted } = await import('../market/self-use-wanted.js');
        selfUseWanted._reset();

        await settingsUI.openSelfUseKeepList();
        const sellOverlay = document.querySelector('.toolasha-selfuse-keep-overlay');
        expect(sellOverlay.querySelector('h3').textContent).toBe('Marked to sell, not kept (1)');
        expect(sellOverlay.textContent).toContain('sell these outputs after tax');
        settingsUI.cleanupDOM();

        mocks.settingsMap.selfUse_markMeaning = { value: 'keep' };
        await settingsUI.openSelfUseKeepList();
        expect(document.querySelector('.toolasha-selfuse-keep-overlay h3').textContent).toBe('Kept for self-use (1)');
    });

    test('two quick presses draw one list, and cleanup leaves none', async () => {
        mocks.store.set('selfUseWanted_char-1', rec(['/items/frenzy']));
        const { default: selfUseWanted } = await import('../market/self-use-wanted.js');
        selfUseWanted._reset();

        await Promise.all([settingsUI.openSelfUseKeepList(), settingsUI.openSelfUseKeepList()]);
        expect(document.querySelectorAll('.toolasha-selfuse-keep-overlay')).toHaveLength(1);

        settingsUI.cleanupDOM();
        expect(document.querySelectorAll('.toolasha-selfuse-keep-overlay')).toHaveLength(0);
    });

    test('a character switch closes the list and stops it listening', async () => {
        mocks.store.set('selfUseWanted_char-1', rec(['/items/frenzy']));
        const { default: selfUseWanted } = await import('../market/self-use-wanted.js');
        selfUseWanted._reset();
        let renders = 0;
        await settingsUI.openSelfUseKeepList();
        const off = selfUseWanted.onChange(() => {
            renders = document.querySelectorAll('.toolasha-selfuse-keep-overlay').length;
        });

        mocks.characterId = 'char-2';
        settingsUI.handleCharacterSwitch();
        expect(document.querySelector('.toolasha-selfuse-keep-overlay')).toBe(null);

        // The new character's change draws no list back up
        await selfUseWanted.setKept('/items/puncture', true);
        await settle();
        expect(document.querySelector('.toolasha-selfuse-keep-overlay')).toBe(null);
        expect(renders).toBe(0);
        off();
    });

    test("a Remove pressed after a switch does not touch the newcomer's list", async () => {
        mocks.store.set('selfUseWanted_char-1', rec(['/items/frenzy']));
        mocks.store.set('selfUseWanted_char-2', rec(['/items/frenzy']));
        const { default: selfUseWanted } = await import('../market/self-use-wanted.js');
        selfUseWanted._reset();
        await settingsUI.openSelfUseKeepList();
        const remove = document.querySelector('[data-item-hrid="/items/frenzy"] .toolasha-selfuse-keep-remove');

        // Switched without the panel hearing it yet
        mocks.characterId = 'char-2';
        remove.click();
        await settle();

        expect(mocks.store.get('selfUseWanted_char-2')).toEqual(rec(['/items/frenzy']));
        expect(mocks.store.get('selfUseWanted_char-1')).toEqual(rec(['/items/frenzy']));
        expect(document.querySelector('.toolasha-selfuse-keep-overlay')).toBe(null);
    });

    test('Clear all empties the list and says nothing is marked', async () => {
        mocks.store.set('selfUseWanted_char-1', rec(['/items/frenzy']));
        const { default: selfUseWanted } = await import('../market/self-use-wanted.js');
        selfUseWanted._reset();

        await settingsUI.openSelfUseKeepList();
        document.querySelector('.toolasha-selfuse-keep-clear').click();
        await settle();
        expect(mocks.store.get('selfUseWanted_char-1')).toMatchObject({ v: 3, items: [] });
        expect(document.querySelector('.toolasha-selfuse-keep-empty')).not.toBe(null);
    });
});

describe('a shorthand number box (the alchemy gold rate)', () => {
    const ID = 'actionPanel_craftingPlanGoldPerHour';

    /**
     * Type into the box and fire the change the browser would.
     * @param {string} text - What was typed
     * @returns {Promise<HTMLInputElement>} The input afterwards
     */
    async function typeRate(text) {
        const input = document.getElementById(ID);
        input.value = text;
        await settingsUI.handleSettingChange({ target: input });
        return input;
    }

    beforeEach(() => {
        drawPanel();
        mocks.settingsMap[ID] = { id: ID, type: 'number', value: 1000 };
        mocks.written = [];
    });

    test('renders as a text box, not a number input that blanks 3m', () => {
        const input = document.getElementById(ID);
        expect(input.type).toBe('text');
    });

    test.each([
        ['3m', 3000000],
        ['1.5b', 1500000000],
        ['500k', 500000],
        ['3,000,000', 3000000],
        ['250000', 250000],
    ])('%s is saved as the number %d', async (text, expected) => {
        await typeRate(text);
        expect(mocks.written).toContainEqual([ID, expected]);
        expect(typeof mocks.settingsMap[ID].value).toBe('number');
        expect(mocks.settingsMap[ID].value).toBe(expected);
    });

    test('shows the parsed value back with digit groups', async () => {
        const input = await typeRate('3m');
        expect(input.value).toBe('3,000,000');
    });

    test('draws a stored amount with digit groups, and that text saves back unchanged', async () => {
        mocks.settingsMap[ID] = { id: ID, type: 'number', value: 3300000 };
        document.body.innerHTML = '';
        drawPanel();
        expect(document.getElementById(ID).value).toBe('3,300,000');
        const input = await typeRate(document.getElementById(ID).value);
        expect(mocks.settingsMap[ID].value).toBe(3300000);
        expect(input.value).toBe('3,300,000');
    });

    test('text that is not an amount is refused and the previous value kept', async () => {
        const input = await typeRate('abc');
        expect(mocks.written.map(([id]) => id)).not.toContain(ID);
        expect(mocks.settingsMap[ID].value).toBe(1000);
        expect(input.classList.contains('toolasha-input-invalid')).toBe(true);
        expect(input.title).toContain('K/M/B');
    });

    test('a valid entry after a bad one clears the mark', async () => {
        await typeRate('abc');
        const input = await typeRate('2k');
        expect(input.classList.contains('toolasha-input-invalid')).toBe(false);
        expect(mocks.settingsMap[ID].value).toBe(2000);
    });
});

describe('the Gist ID box', () => {
    const flush = async () => {
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
    };
    const build = async () => {
        const box = settingsUI.buildGistIdBox(async () => {});
        document.body.appendChild(box.element);
        await flush();
        return box.element;
    };
    const visible = (el) => el.style.display !== 'none';

    beforeEach(() => {
        mocks.gistLink = { gistId: null, startNew: false, server: 'live' };
        mocks.usedGists = [];
        mocks.useGistResult = { ok: true, message: 'Linked.' };
        mocks.choiceAnswer = null;
        mocks.choiceCalls = [];
    });

    test("shows this device's gist id, read-only until Change is pressed", async () => {
        mocks.gistLink = { gistId: 'a'.repeat(32), startNew: false, server: 'live' };
        const box = await build();
        expect(box.querySelector('.toolasha-sync-gist-id').textContent).toBe('a'.repeat(32));
        expect(visible(box.querySelector('.toolasha-sync-gist-input'))).toBe(false);

        box.querySelector('.toolasha-sync-gist-edit').click();
        const input = box.querySelector('.toolasha-sync-gist-input');
        expect(visible(input)).toBe(true);
        expect(input.value).toBe('a'.repeat(32));
    });

    test('says what the next push does with no id, and after Start a new gist', async () => {
        let box = await build();
        expect(box.querySelector('.toolasha-sync-gist-id').textContent).toContain('looks for this server');

        mocks.gistLink = { gistId: null, startNew: true, server: 'test' };
        box = await build();
        expect(box.querySelector('.toolasha-sync-gist-id').textContent).toContain('creates a new one (test server)');
    });

    test('a pasted link goes to useGist, and a refusal stays in the box with its message', async () => {
        const link = `https://gist.github.com/someone/${'b'.repeat(32)}`;
        const box = await build();
        box.querySelector('.toolasha-sync-gist-edit').click();
        const input = box.querySelector('.toolasha-sync-gist-input');
        input.value = link;
        mocks.useGistResult = { ok: false, reason: 'not-found', message: 'No gist with that id was found.' };
        box.querySelector('.toolasha-sync-gist-save').click();
        await flush();
        expect(mocks.usedGists).toEqual([link]);
        expect(box.querySelector('.toolasha-sync-gist-note').textContent).toBe('No gist with that id was found.');
        expect(visible(input)).toBe(true);

        mocks.useGistResult = { ok: true, message: 'Linked.' };
        mocks.gistLink = { gistId: 'b'.repeat(32), startNew: false, server: 'live' };
        box.querySelector('.toolasha-sync-gist-save').click();
        await flush();
        expect(visible(input)).toBe(false);
        expect(box.querySelector('.toolasha-sync-gist-id').textContent).toBe('b'.repeat(32));
    });

    test('a Push or Pull redraws the id, and so does the gist being forgotten elsewhere', async () => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        settingsUI.addSyncControls(container);
        await flush();
        const shown = () => container.querySelector('.toolasha-sync-gist-id').textContent;
        expect(shown()).toContain('none');

        // The push discovered or created a gist
        mocks.gistLink = { gistId: 'c'.repeat(32), startNew: false, server: 'live' };
        [...container.querySelectorAll('button')].find((button) => button.textContent.includes('Push')).click();
        await flush();
        expect(shown()).toBe('c'.repeat(32));

        // A sync elsewhere found the gist gone and forgot it
        mocks.gistLink = { gistId: null, startNew: false, server: 'live' };
        for (const listener of mocks.linkListeners) listener();
        await flush();
        expect(shown()).toContain('none');

        // Once the panel is gone, its listener goes too
        container.remove();
        for (const listener of [...mocks.linkListeners]) listener();
        expect(mocks.linkListeners).toHaveLength(0);
    });

    test('Start a new gist asks first, and does nothing when cancelled', async () => {
        const box = await build();
        box.querySelector('.toolasha-sync-gist-new').click();
        await flush();
        expect(mocks.choiceCalls.at(-1).title).toBe('Start a new gist');
        expect(box.querySelector('.toolasha-sync-gist-note').textContent).toBe('');

        mocks.choiceAnswer = 'new';
        box.querySelector('.toolasha-sync-gist-new').click();
        await flush();
        expect(box.querySelector('.toolasha-sync-gist-note').textContent).toContain('creates a new gist');
    });
});

describe('a tap on a switch row on a touch screen', () => {
    /** The change events the card's delegated handler received, with the real handler still running. */
    let changes;

    /**
     * @param {string} id - A checkbox setting
     * @returns {HTMLInputElement} Its box
     */
    function box(id) {
        return row(id).querySelector('input[type="checkbox"]');
    }

    /** Writes made for one setting. @param {string} id - A setting id @returns {Array} */
    function writesFor(id) {
        return mocks.written.filter(([written]) => written === id);
    }

    beforeEach(() => {
        document.body.innerHTML = '';
        mocks.coarsePointer = true;
        drawPanel();
        changes = vi.spyOn(settingsUI, 'handleSettingChange');
    });

    afterEach(() => {
        changes.mockRestore();
    });

    test('a tap on the label text toggles the box once and saves through the change handler once', async () => {
        const before = box('networth').checked;
        row('networth').querySelector('.toolasha-setting-label').click();
        await settle();

        expect(box('networth').checked).toBe(!before);
        expect(changes).toHaveBeenCalledTimes(1);
        expect(writesFor('networth')).toEqual([['networth', !before]]);
    });

    test('a tap on the help line or the empty part of the row counts as a tap on the label', async () => {
        const before = box('networth').checked;
        row('networth').querySelector('.toolasha-setting-help').click();
        await settle();
        expect(box('networth').checked).toBe(!before);

        row('networth').click();
        await settle();
        expect(box('networth').checked).toBe(before);
        expect(changes).toHaveBeenCalledTimes(2);
    });

    test('a tap on the box itself still toggles it exactly once', async () => {
        const before = box('networth').checked;
        box('networth').click();
        await settle();

        expect(box('networth').checked).toBe(!before);
        expect(changes).toHaveBeenCalledTimes(1);
        expect(writesFor('networth')).toHaveLength(1);
    });

    test('a link, a button or the refresh tag inside the label keeps its own tap', async () => {
        const label = row('networth').querySelector('.toolasha-setting-label');
        const link = document.createElement('a');
        link.href = '#docs';
        link.textContent = 'docs';
        const tag = document.createElement('span');
        tag.className = 'toolasha-refresh-tag';
        tag.title = 'This one only takes effect after you refresh the page';
        const button = document.createElement('button');
        label.append(link, tag, button);
        const before = box('networth').checked;

        // A link navigates; stop it so the test page does not
        link.addEventListener('click', (e) => e.preventDefault());
        for (const control of [link, tag, button]) control.click();
        await settle();

        expect(box('networth').checked).toBe(before);
        expect(changes).not.toHaveBeenCalled();
    });

    test('a fine pointer leaves the label inert, as before', async () => {
        mocks.coarsePointer = false;
        const before = box('networth').checked;
        row('networth').querySelector('.toolasha-setting-label').click();
        row('networth').click();
        await settle();

        expect(box('networth').checked).toBe(before);
        expect(changes).not.toHaveBeenCalled();
    });

    test('rows that are not plain switches do nothing from a label tap', async () => {
        row('mobileMode').querySelector('.toolasha-setting-label').click();
        row('enhanceSim_resetProDefaults').querySelector('.toolasha-setting-label').click();
        await settle();

        expect(changes).not.toHaveBeenCalled();
        expect(mocks.censusCalls).toHaveLength(0);
    });

    test('every plain switch row has exactly one box for the tap to find', () => {
        for (const switchRow of document.querySelectorAll('.toolasha-setting[data-type="checkbox"]')) {
            expect(switchRow.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
        }
    });
});

describe('the damaged saved record notice', () => {
    test('is watched once however often the panel initializes, and let go in cleanup', async () => {
        settingsUI.cleanup();
        expect(damagedWatch.listeners.size).toBe(0);
        try {
            await settingsUI.initialize();
            await settingsUI.initialize();
            expect(damagedWatch.listeners.size).toBe(1);
        } finally {
            settingsUI.cleanup();
        }
        expect(damagedWatch.listeners.size).toBe(0);
        try {
            await settingsUI.initialize();
            expect(damagedWatch.listeners.size).toBe(1);
        } finally {
            settingsUI.cleanup();
        }
    });
});

describe('the settings panel watcher', () => {
    /** Let the real MutationObserver deliver what was queued */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    test('game redraws outside the settings panel search nothing and run no callback', async () => {
        document.body.innerHTML = '<div class="GamePage_gamePanel__x"><div class="BattlePanel_x"></div></div>';
        const callback = vi.fn();
        settingsUI.settingsPanelCallbacks = [callback];
        const inject = vi.spyOn(settingsUI, 'injectSettingsTab').mockResolvedValue(undefined);
        settingsUI.observeSettingsPanel();
        const search = vi.spyOn(document, 'querySelector');
        try {
            const battle = document.querySelector('.BattlePanel_x');
            search.mockClear();
            for (let i = 0; i < 5; i++) {
                battle.appendChild(document.createElement('span'));
                battle.firstChild.remove();
                battle.appendChild(document.createTextNode(String(i)));
                await settle();
            }
            expect(search.mock.calls.filter(([sel]) => String(sel).includes('SettingsPanel'))).toHaveLength(0);
            expect(callback).not.toHaveBeenCalled();

            // The settings panel opening still adds our tab and runs every callback
            const panel = document.createElement('div');
            panel.className = 'SettingsPanel_settingsPanel__x';
            panel.innerHTML = '<div class="SettingsPanel_tabsComponentContainer__x"></div>';
            document.querySelector('.GamePage_gamePanel__x').appendChild(panel);
            await settle();
            expect(inject).toHaveBeenCalled();
            // At least once: watchers an earlier test started in this file run the same list
            expect(callback).toHaveBeenCalled();
            const opened = callback.mock.calls.length;

            // A redraw inside the open panel still reaches the callbacks
            panel.appendChild(document.createElement('div'));
            await settle();
            expect(callback.mock.calls.length).toBeGreaterThan(opened);
        } finally {
            search.mockRestore();
            inject.mockRestore();
            settingsUI.settingsObserverCleanup?.();
            settingsUI.settingsPanelCallbacks = [];
            document.body.innerHTML = '';
        }
    });
});

describe('the valuation question on turning Iron Cow Mode on', () => {
    const ID = 'profitCalc_ironCowValuation';
    const asked = () => mocks.choiceCalls.filter((call) => /valued/.test(call.title));
    /** The stored value, whatever the map was seeded with */
    const stored = () => mocks.settingsMap[ID]?.value;

    beforeEach(() => {
        mocks.settingsMap[ID] = { id: ID, value: 'market' };
    });

    test('a real Iron Cow is asked once, and the answer and the row follow', async () => {
        mocks.gameMode = 'ironcow';
        mocks.choiceAnswer = 'vendor';
        drawPanel();

        chip().click();
        await settle();

        expect(asked()).toHaveLength(1);
        expect(asked()[0].focus).toBe('market');
        expect(stored()).toBe('vendor');
        expect(document.getElementById(ID).value).toBe('vendor');
        expect(mocks.settingsMap.ironCow_enabled.isTrue).toBe(true);
    });

    test.each([
        ['for a normal character', { gameMode: 'standard' }],
        ['for a player already in the mode', { gameMode: 'ironcow', on: true, press: false }],
        ['when the mode is pressed off', { gameMode: 'ironcow', on: true }],
    ])('is not asked %s', async (_name, { gameMode, on = false, press = true }) => {
        mocks.gameMode = gameMode;
        mocks.settingsMap.ironCow_enabled.isTrue = on;
        mocks.choiceAnswer = 'vendor';
        drawPanel();

        if (press) chip().click();
        await settle();

        expect(asked()).toHaveLength(0);
        expect(stored()).toBe('market');
    });
});
