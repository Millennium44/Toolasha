/**
 * Settings UI Module
 * Injects Toolasha settings tab into the game's settings panel
 * Based on MWITools Extended approach
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { settingsGroups } from '../../core/settings-schema.js';
import settingsStorage from '../../core/settings-storage.js';
import storage from '../../core/storage.js';
import storagePersistence from '../../core/storage-persistence.js';
import settingsCSS from './settings-styles.css?raw';
import marketAPI from '../../api/marketplace.js';
import { parseShorthandAmount } from '../../utils/number-parser.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import { IRONCOW_VALUATION_SETTING, isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import {
    PRICING_MODE_SETTING,
    PRICING_SELECT_BACKGROUND,
    PRICING_SIDE_SETTING_KEYS,
    PRICING_SIDE_TOOLTIP_SETTING_KEYS,
    applyPricingSideChoice,
    createPricingSideSelect,
    syncPricingSideSelect,
} from '../../utils/pricing-side-select.js';
import { detectedModeLabel, hasCoarsePointer, isMobileMode } from '../../utils/mobile.js';
import scrollSimulatorUI from '../combat/scroll-simulator-ui.js';
import whatsNew from './whats-new.js';
import ironCowMode, { IRON_COW_SETTINGS, pricingRowsLocked as isPricingRowsLocked } from './iron-cow-mode.js';
import { getDetectedGearSettings, getEnhancingParams } from '../../utils/enhancement-config.js';
import pformancePanel from '../dev/pformance-panel.js';
import treasureTracker from '../inventory/treasure-tracker.js';
// The market bundle's instance at runtime (rollup externals), so a removal here lands in the
// cache the item tooltip reads
import selfUseWanted from '../market/self-use-wanted.js';
import overlayPanel from '../ui/overlay-panel.js';
import overlayTabButton from '../ui/overlay-tab-button.js';
import commandPalette from '../ui/command-palette.js';
import syncManager from '../sync/sync-manager.js';
import { copySyncSetupToOtherCharacters } from '../sync/sync-setup-copy.js';
import {
    getCustomPriceOverrides,
    getCustomPriceOverridesAsync,
    setCustomPriceOverride,
    removeCustomPriceOverride,
    initCustomPriceOverrides,
} from './custom-price-overrides.js';
import {
    MODE_PRESETS,
    SETTING_PRESETS,
    COMBINABLE_PRESET_IDS,
    applyPresets,
    getPreset,
    presetTargetIds,
    saveBulkSnapshot,
    loadBulkSnapshot,
    recordBulkAfter,
    clearBulkSnapshot,
    captureBulkOwner,
    isBulkOwnerCurrent,
    writeCheckboxValues,
} from './setting-presets.js';
import settingsHistory from '../../core/settings-history.js';
import { closeSettingsHistory, describeMoment, openSettingsHistory, storedValues } from './settings-history-dialog.js';
import { isSettingRowChanged, refreshRequiredIds } from './settings-inspection.js';
import { startSettingsPullAdoption } from './settings-pull-adopt.js';
import {
    characterLabel,
    describeIronCowCopy,
    getCharacterGameModes,
    recordCurrentCharacterGameMode,
    selectIronCowTargets,
} from './character-modes.js';
import { createDiagnosticsSection } from './diagnostics-section.js';
import { cancelSupportGiftWait, createSupportGiftLine } from './support-gift.js';
import { watchDamagedRecords } from './damaged-records.js';
import { exportEverythingJSON, importEverything, leftOutText } from '../../utils/full-backup.js';
import { downloadFile } from '../../utils/csv-export.js';
import { askChoice } from '../../utils/choice-dialog.js';
import { showToast } from '../../utils/toast.js';
import { recordReloadPrompt } from '../../core/reload-log.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS } from '../../utils/game-look.js';

const COLLAPSED_GROUPS_KEY = 'toolasha_collapsedGroups';
/** The device-wide live-prices setting (see _overlayDeviceLivePrices) */
const LIVE_PRICES_SETTING_ID = 'pricing_useLivePrices';

/**
 * Normalize typed hex color text to lowercase #rrggbb.
 * Accepts an optional leading '#' and 3- or 6-digit forms.
 * @param {string} text - Raw user input
 * @returns {string|null} Normalized color, or null if invalid
 */
export function normalizeHexColor(text) {
    const hex = String(text ?? '')
        .trim()
        .replace(/^#/, '')
        .toLowerCase();
    if (/^[0-9a-f]{3}$/.test(hex)) {
        return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
    }
    if (/^[0-9a-f]{6}$/.test(hex)) {
        return `#${hex}`;
    }
    return null;
}

/**
 * A string as a double-quoted attribute value. `&` first: left alone, stored text such as "&quot;" rendered as
 * the character it names, and the next save kept that instead.
 * @param {*} value
 * @returns {string}
 */
function escapeAttribute(value) {
    return String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;');
}

/**
 * Clamp a number setting to the min/max declared on its input (empty/absent bounds are ignored).
 * @param {number} value
 * @param {string|number|null|undefined} min - The input's min attribute
 * @param {string|number|null|undefined} max - The input's max attribute
 * @returns {number}
 */
export function clampToInputRange(value, min, max) {
    const lower = min === '' || min == null ? NaN : Number(min);
    const upper = max === '' || max == null ? NaN : Number(max);
    let result = value;
    if (!Number.isNaN(lower) && result < lower) result = lower;
    if (!Number.isNaN(upper) && result > upper) result = upper;
    return result;
}

/**
 * How long the search box waits after the last keystroke before filtering.
 *
 * Every keystroke otherwise walks several hundred rows; a typist outruns that
 * long before they have typed a word worth matching.
 */
export const SEARCH_DEBOUNCE_MS = 100;

/** Game mode → the abbreviation the backup filename carries. */
const BACKUP_MODE_ABBR = { standard: 'MC', ironcow: 'IC', legacy_ironcow: 'LC' };

/**
 * `-<charname>-<MC|IC|LC>` for backup filenames, or '' before login.
 * @returns {string} Filename suffix identifying who the backup was taken from
 */
function backupCharacterSuffix() {
    const name = (dataManager.getCurrentCharacterName?.() || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (!name) return '';
    const mode = BACKUP_MODE_ABBR[dataManager.getCurrentCharacterGameMode?.()] || '';
    return `-${name}${mode ? `-${mode}` : ''}`;
}

/**
 * An option's label, with anything only the running page can know added to it.
 *
 * One case so far: mobile mode's `auto`. The schema cannot say what detection
 * currently decides — reading it there would close the circle
 * mobile → config → settings-schema — and "Auto-detect" on its own gives the
 * one person whose touchscreen laptop is detected wrong no way to tell a wrong
 * detection from a wrong setting.
 *
 * @param {string} settingId - Which setting the option belongs to
 * @param {string} optValue - The option's value
 * @param {string} optLabel - The label the schema gave it
 * @returns {string} What to show
 */
function liveOptionLabel(settingId, optValue, optLabel) {
    if (settingId === 'mobileMode' && optValue === 'auto') {
        return `${optLabel} (currently: ${detectedModeLabel()})`;
    }
    return optLabel;
}

/** Any part of the game's settings panel: the tabs container, and the panel the callbacks' buttons sit in */
const SETTINGS_PANEL_PART = '[class*="SettingsPanel"]';

/**
 * Whether a batch added an element in or as part of the game's settings panel.
 *
 * The settings watcher's work (our tab, the callbacks' buttons) only ever adds
 * to that panel, and only an addition there can bring it in or take something
 * of ours out in a redraw. Matches are element-local: no document search.
 * @param {MutationRecord[]} mutations - Observer batch
 * @returns {boolean}
 */
export function mutationsAddToSettingsPanel(mutations) {
    for (const mutation of mutations) {
        let addedElement = false;
        for (const node of mutation.addedNodes || []) {
            if (node.nodeType !== 1) continue;
            addedElement = true;
            if (node.matches?.(SETTINGS_PANEL_PART) || node.querySelector?.(SETTINGS_PANEL_PART)) return true;
        }
        if (addedElement && mutation.target?.closest?.(SETTINGS_PANEL_PART)) return true;
    }
    return false;
}

/**
 * What an amount box (a shorthand number setting) shows: digit groups, so 3300000 reads 3,300,000.
 * Commas always read back: the shorthand parser takes them in every game number format.
 * @param {*} value - The stored value
 * @returns {string}
 */
function shorthandDisplay(value) {
    const n = Number(value);
    return value !== '' && value !== null && Number.isFinite(n) ? n.toLocaleString('en-US') : String(value ?? '');
}

/**
 * Show a gear row's tier. A missing tier picks the row's '' choice when it has one (Enchanted gloves) and leaves
 * any other row as it was.
 * @param {HTMLSelectElement|null} tierEl
 * @param {string|undefined} tier
 */
function setGearTier(tierEl, tier) {
    if (!tierEl) return;
    const wanted = tier || '';
    if ([...tierEl.options].some((option) => option.value === wanted)) tierEl.value = wanted;
}

/** Whether a mode is being turned on or off */
let modeToggleBusy = false;

class SettingsUI {
    constructor() {
        this.config = config;
        this.settingsPanel = null;
        this.settingsObserver = null;
        this.settingsObserverCleanup = null;
        this.currentSettings = {};
        this.isInjecting = false; // Guard against concurrent injection
        this.characterSwitchHandler = null; // Store listener reference to prevent duplicates
        this.settingsPanelCallbacks = []; // Callbacks to run when settings panel appears
        this.timerRegistry = createTimerRegistry();
        this.collapsedGroups = new Set();
        this.panelStateReady = null; // Lazily started read of panel-only state (collapsed groups)
        this.searchQuery = '';
        this.changedOnly = false;
        this.searchFilterTimer = null; // Pending debounced search filter pass
        this.restoreButton = null;
        this.presetRestoreButton = null; // The same Restore, beside the preset chips that make it appear
        this.diagnosticsSection = null; // The Diagnostics group, built lazily on open
        this.pricingRowUnsubscribes = []; // Settings listeners keeping the Buy/Sell rows in step
    }

    /**
     * Initialize the settings UI
     */
    async initialize() {
        // A saved record the browser can no longer read is said once per record per page, whichever reader finds
        // it (a feature's own read, or a sync reading its store key by key). Here because this runs on every page;
        // registered before anything below can suspend, and let go in cleanup()
        if (!this._stopWatchingDamagedRecords) {
            this._stopWatchingDamagedRecords = watchDamagedRecords();
        }

        // Settings another script removed from the stored map are said once, with the way back
        this._stopWatchingSettingsLoss ??= settingsHistory.onLoss(
            (characterId, loss) => this._announceSettingsLoss(characterId, loss),
            dataManager.getCurrentCharacterId?.()
        );

        // Inject CSS styles (check if already injected)
        if (!document.getElementById('toolasha-settings-styles')) {
            this.injectStyles();
        }

        // Start the custom price overrides read first so it overlaps everything
        // below; it is awaited at the end because the profit features that
        // start next read the cache synchronously
        const overridesReady = initCustomPriceOverrides();

        // A setting the mode came to manage after it was switched on is forced now. Not awaited:
        // rows are painted only when the panel opens, and initialize() must not suspend here
        this._reconcileIronCow();
        // ...and again for every character's settings that load later, as a switch does
        if (!this._ironCowReconcileHooked) {
            this._ironCowReconcileHooked = true;
            config.onSettingsLoaded?.(() => this._reconcileIronCow());
        }

        // Current settings come from config's already-loaded map rather than a
        // third storage read of the same record; the entries are copied so the
        // panel's working copy stays its own, as a fresh load's would be
        this.currentSettings = this.snapshotSettings();

        // The one moment the game says which mode this character plays. Nothing
        // else on the account can be asked, so it is written down when heard —
        // "Copy Settings to IC Characters" has no other way to know
        recordCurrentCharacterGameMode();

        // Set up handler for character switching (ONLY if not already registered)
        if (!this.characterSwitchHandler) {
            this.characterSwitchHandler = () => {
                recordCurrentCharacterGameMode();
                this.handleCharacterSwitch();
            };
            dataManager.on('character_initialized', this.characterSwitchHandler);
        }

        // Cross-device sync starts here rather than from the feature registry:
        // its only entry points are the buttons in this panel and its own
        // schedule, and config has loaded this character's settings by now.
        // It no-ops unless sync_enabled and a token are both present. Its
        // initializer does not await anything, so nothing here waits on it.
        // A pull's settings are applied to this page as the pull is announced, not latched until a reload
        this._stopPullAdoption?.();
        this._stopPullAdoption = startSettingsPullAdoption();
        syncManager.initialize().catch((error) => {
            console.error('[SettingsUI] Starting cross-device sync failed:', error);
        });
        // The device-wide settings carry-over records the choices it had to make between characters. That
        // record was meant for a notice that never shipped, and it is too late to show now, so it is quietly
        // dropped, once per page. Best effort and not awaited: a failure only leaves it for the next load
        if (!this._sharedScopeConflictsCleared) {
            this._sharedScopeConflictsCleared = true;
            (async () => {
                try {
                    await settingsStorage.clearSharedScopeConflicts();
                } catch (error) {
                    console.warn('[SettingsUI] Clearing the settings carry-over record failed:', error);
                }
            })();
        }

        // Joins the tab census for the PFormance all-tabs list. Here rather than
        // in the panel's own initialize(), which only the command palette calls
        // and which returns early with that feature off.
        try {
            pformancePanel.joinTabCensus();
        } catch (error) {
            console.error('[SettingsUI] Joining the tab census failed:', error);
        }

        // Wait for game's settings panel to load
        this.observeSettingsPanel();

        await overridesReady;
    }

    /**
     * A working copy of config's loaded settings map — one object per entry,
     * so the panel can edit its copy without reaching into config's.
     * @returns {Object} settingId → entry
     */
    snapshotSettings() {
        const snapshot = {};
        for (const [id, entry] of Object.entries(config.settingsMap || {})) {
            // Through config's read, so the panel never shows a device-wide default sync is not running on
            const current = config.getSettingEntry?.(id) ?? entry;
            snapshot[id] = current && typeof current === 'object' ? { ...current } : current;
        }
        return snapshot;
    }

    /**
     * Load the state only the panel itself needs (which groups are collapsed),
     * the first time the panel is about to be drawn. The read is shared: a
     * second caller joins the one in flight.
     * @returns {Promise<void>}
     */
    loadPanelState() {
        if (!this.panelStateReady) {
            this.panelStateReady = (async () => {
                try {
                    const savedCollapsed = await storage.get(COLLAPSED_GROUPS_KEY, 'settings', []);
                    this.collapsedGroups = new Set(Array.isArray(savedCollapsed) ? savedCollapsed : []);
                } catch (error) {
                    console.error('[SettingsUI] Reading collapsed groups failed:', error);
                }
            })();
        }
        return this.panelStateReady;
    }

    /**
     * Register a callback to be called when settings panel appears
     * @param {Function} callback - Function to call when settings panel is detected
     */
    onSettingsPanelAppear(callback) {
        if (typeof callback === 'function') {
            this.settingsPanelCallbacks.push(callback);
        }
    }

    /**
     * Handle character switch
     * Clean up old observers and re-initialize for new character's settings panel
     */
    handleCharacterSwitch() {
        // Clean up old DOM references and observers (but keep listener registered)
        this.cleanupDOM();

        // Wait for settings panel to stabilize before re-observing
        this.timerRegistry.scheduleTimeout(() => {
            this.observeSettingsPanel();
        }, 500);
    }

    /**
     * Cleanup DOM elements and observers only (internal cleanup during character switch)
     */
    cleanupDOM() {
        this.timerRegistry.clearAll();

        // Stop observer
        if (this.settingsObserver) {
            this.settingsObserver.disconnect();
            this.settingsObserver = null;
        }

        if (this.settingsObserverCleanup) {
            this.settingsObserverCleanup();
            this.settingsObserverCleanup = null;
        }

        // Remove settings tab
        const tab = document.querySelector('#toolasha-settings-tab');
        if (tab) {
            tab.remove();
        }

        // Remove settings panel
        const panel = document.querySelector('#toolasha-settings');
        if (panel) {
            panel.remove();
        }

        this.diagnosticsSection?.destroy();
        this.diagnosticsSection = null;
        cancelSupportGiftWait();

        // The keep list shows one character's items; the next character must not edit from it.
        // An open still waiting on its load is called off too.
        this.selfUseKeepListOpening = (this.selfUseKeepListOpening || 0) + 1;
        this.closeSelfUseKeepList?.();

        this.unwatchPricingSideRows();
        this._stopGistLinkListener?.();
        this._stopGistLinkListener = null;

        // Clear state
        this.settingsPanel = null;
        this.currentSettings = {};
        this.isInjecting = false;

        // The config cache is deliberately NOT cleared here.
        //
        // Clearing it is half of a pair — feature-registry clears it on
        // `character_switching` and reloads it on `character_switched`, and only
        // that pairing is safe. This method has no reload to follow it, and it
        // runs on `character_initialized`, which fires on a plain reconnect or
        // re-login to the *same* character with no switch events at all. The map
        // was then emptied with nothing to refill it: every `getSetting` fell
        // through to the shipped schema default for the rest of the session, and
        // every `setSetting` went to the pending queue that only `loadSettings`
        // drains — so the panel's switches moved, nothing was stored, and a
        // refresh showed none of it. Tearing the panel's DOM down is not a
        // reason to throw away the settings the whole script is running on.
    }

    /**
     * Inject CSS styles into page
     */
    injectStyles() {
        const styleEl = document.createElement('style');
        styleEl.id = 'toolasha-settings-styles';
        styleEl.textContent = settingsCSS;
        document.head.appendChild(styleEl);
    }

    /**
     * Observe for game's settings panel
     * Uses MutationObserver to detect when settings panel appears
     */
    observeSettingsPanel() {
        // Wait for DOM to be ready before observing
        const startObserver = () => {
            if (!document.body) {
                this.timerRegistry.scheduleTimeout(startObserver, 10);
                return;
            }

            const onMutation = (mutations) => {
                // Only a batch that adds something to the game's settings panel can
                // need our tab or a callback's button put back. Everything else the
                // game redraws (a combat tick's health bars, several times a second)
                // used to pay a page-wide search and, with the panel mounted, every
                // callback, on each batch.
                if (!mutationsAddToSettingsPanel(mutations)) return;
                // Look for the settings tabs container
                const tabsContainer = document.querySelector('div[class*="SettingsPanel_tabsComponentContainer"]');

                if (tabsContainer) {
                    // Check if our tab already exists before injecting
                    if (!tabsContainer.querySelector('#toolasha-settings-tab')) {
                        this.injectSettingsTab();
                    }

                    // Call registered callbacks for other features
                    this.settingsPanelCallbacks.forEach((callback) => {
                        try {
                            callback();
                        } catch (error) {
                            console.error('[Toolasha Settings] Callback error:', error);
                        }
                    });

                    // Keep observer running - panel might be removed/re-added if user navigates away and back
                }
            };

            // Observe the main game panel for changes
            const gamePanel = document.querySelector('div[class*="GamePage_gamePanel"]');
            if (gamePanel) {
                this.settingsObserverCleanup = createMutationWatcher(gamePanel, onMutation, {
                    childList: true,
                    subtree: true,
                });
            } else {
                // Fallback: observe entire body if game panel not found (Firefox timing issue)
                console.warn('[Toolasha Settings] Could not find game panel, observing body instead');
                this.settingsObserverCleanup = createMutationWatcher(document.body, onMutation, {
                    childList: true,
                    subtree: true,
                });
            }

            // Store observer reference (for compatibility with existing cleanup path)
            this.settingsObserver = null;

            // Also check immediately in case settings is already open
            const existingTabsContainer = document.querySelector('div[class*="SettingsPanel_tabsComponentContainer"]');
            if (existingTabsContainer && !existingTabsContainer.querySelector('#toolasha-settings-tab')) {
                this.injectSettingsTab();

                // Call registered callbacks for other features
                this.settingsPanelCallbacks.forEach((callback) => {
                    try {
                        callback();
                    } catch (error) {
                        console.error('[Toolasha Settings] Callback error:', error);
                    }
                });
            }
        };

        startObserver();
    }

    /**
     * Inject Toolasha settings tab into game's settings panel
     */
    async injectSettingsTab() {
        // Guard against concurrent injection
        if (this.isInjecting) {
            return;
        }
        this.isInjecting = true;

        try {
            // Find tabs container (MWIt-E approach)
            const tabsComponentContainer = document.querySelector('div[class*="SettingsPanel_tabsComponentContainer"]');

            if (!tabsComponentContainer) {
                console.warn('[Toolasha Settings] Could not find tabsComponentContainer');
                return;
            }

            // Find the MUI tabs flexContainer
            const tabsContainer = tabsComponentContainer.querySelector('[class*="MuiTabs-flexContainer"]');
            const tabPanelsContainer = tabsComponentContainer.querySelector(
                '[class*="TabsComponent_tabPanelsContainer"]'
            );

            if (!tabsContainer || !tabPanelsContainer) {
                console.warn('[Toolasha Settings] Could not find tabs or panels container');
                return;
            }

            // Check if already injected
            if (tabsContainer.querySelector('#toolasha-settings-tab')) {
                return;
            }

            // Reload current settings from storage to ensure latest values,
            // alongside the panel-only state that is read on first open
            // rather than at startup
            const [currentSettings, , deviceLivePrices] = await Promise.all([
                settingsStorage.loadSettings(),
                this.loadPanelState(),
                config.readDeviceLivePrices?.(),
            ]);
            this.currentSettings = currentSettings;
            this._overlayDeviceLivePrices(deviceLivePrices);
            // The stored read can predate an Iron Cow reconcile that finished while it was in flight;
            // while the mode is on, its runtime values are the truth for the settings it manages. Off,
            // the fresh read wins: another tab may have changed one, and config does not hear that
            if (ironCowMode.isEnabled()) this._overlayIronCowValues();

            // React can remount the settings panel while that read is in flight,
            // and the two containers captured above are then orphaned nodes. The
            // tab would be appended into a tree nobody is looking at and stay
            // missing until the next mutation happened to trigger another pass.
            // Bailing leaves the observer to fire again against the live panel.
            if (!tabsContainer.isConnected || !tabPanelsContainer.isConnected) {
                return;
            }

            // Get existing tabs for reference
            const existingTabs = Array.from(tabsContainer.querySelectorAll('button[role="tab"]'));

            // Create new tab button
            const tabButton = this.createTabButton();

            // The panel stays empty until its tab is first pressed: most visits to the game's Settings are for
            // the game's own tabs, and several hundred rows were built for each of them
            const tabPanel = this.createTabPanelShell();

            // Setup tab switching
            this.setupTabSwitching(tabButton, tabPanel, existingTabs, tabPanelsContainer);
            tabButton.addEventListener('click', () => this.fillTabPanel(tabPanel));

            // Append to DOM
            tabsContainer.appendChild(tabButton);
            tabPanelsContainer.appendChild(tabPanel);

            // Store reference
            this.settingsPanel = tabPanel;
        } catch (error) {
            console.error('[Toolasha Settings] Error during tab injection:', error);
        } finally {
            // Always reset the guard flag
            this.isInjecting = false;
        }
    }

    /**
     * Create tab button
     * @returns {HTMLElement} Tab button element
     */
    createTabButton() {
        const button = document.createElement('button');
        button.id = 'toolasha-settings-tab';
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-selected', 'false');
        button.setAttribute('tabindex', '-1');
        button.className = 'MuiButtonBase-root MuiTab-root MuiTab-textColorPrimary';
        button.style.minWidth = '90px';

        const span = document.createElement('span');
        span.className = 'MuiTab-wrapper';
        span.textContent = 'Toollennium';

        button.appendChild(span);

        return button;
    }

    /**
     * Draw the settings into an injected tab panel, the first time it is shown. A panel already drawn is left
     * alone, so what the player typed, searched or folded survives switching tabs.
     * @param {HTMLElement} tabPanel - The panel, already in the document
     */
    fillTabPanel(tabPanel) {
        if (tabPanel.querySelector('#toolasha-settings-content')) return;
        try {
            this.buildTabPanelContent(tabPanel);

            // Apply disabled state now that elements are in the document
            this.applyDisabledByState();

            // Populate auto-detected values if auto-detect is already on
            this._showEnhanceSimValues();
        } catch (error) {
            console.error('[Toolasha Settings] Error while drawing the settings:', error);
        }
    }

    /**
     * Create tab panel with all settings
     * @returns {HTMLElement} Tab panel element
     */
    createTabPanel() {
        const panel = this.createTabPanelShell();
        this.buildTabPanelContent(panel);
        return panel;
    }

    /**
     * The tab panel with nothing drawn in it yet
     * @returns {HTMLElement} Tab panel element
     */
    createTabPanelShell() {
        const panel = document.createElement('div');
        panel.id = 'toolasha-settings';
        panel.className = 'TabPanel_tabPanel__tXMJF TabPanel_hidden__26UM3';
        panel.setAttribute('role', 'tabpanel');
        panel.style.display = 'none';
        return panel;
    }

    /**
     * Draw the settings card into a tab panel
     * @param {HTMLElement} panel - Tab panel element
     */
    buildTabPanelContent(panel) {
        // Create settings card
        const card = document.createElement('div');
        card.className = 'toolasha-settings-card';
        card.id = 'toolasha-settings-content';

        // Add search box at the top
        this.addSearchBox(card);

        // Presets lead the page: somebody opening this panel for the first time
        // wants "make it do the thing I play", not the first of four hundred
        // switches. Iron Cow rides along as a mode chip in the same row
        this.addPresetButtons(card);

        // Generate settings from config
        this.generateSettings(card);

        this.addUtilityButtons(card);

        // Add refresh notice
        this.addRefreshNotice(card);

        // The gift line is the last thing on the page; keep new sections above it
        const giftLine = createSupportGiftLine();
        if (giftLine) card.appendChild(giftLine);

        panel.appendChild(card);

        // Add change listener
        card.addEventListener('change', (e) => this.handleSettingChange(e));

        // The Buy/Sell pricing rows follow their settings wherever those are written
        this.watchPricingSideRows();

        // Add click listener for template edit buttons
        card.addEventListener('click', (e) => {
            this.handleSwitchRowTap(e);
            if (e.target.classList.contains('toolasha-template-edit-btn')) {
                const settingId = e.target.dataset.settingId;
                this.openTemplateEditor(settingId);
            }
            if (e.target.classList.contains('toolasha-text-vars-btn')) {
                const settingId = e.target.dataset.settingId;
                this.openTextVariablesHelper(settingId);
            }
            if (e.target.classList.contains('toolasha-custom-price-edit-btn')) {
                this.openCustomPriceOverridesEditor();
            }
            if (e.target.classList.contains('toolasha-scroll-defaults-btn')) {
                scrollSimulatorUI.openDefaultsPopup();
            }
            if (e.target.classList.contains('toolasha-setting-action-btn')) {
                if (e.target.dataset.settingId === 'enhanceSim_resetProDefaults') {
                    this.resetEnhanceSimToProDefaults(e.target);
                }
                if (e.target.dataset.settingId === 'itemTooltip_selfUseKeepList') {
                    this.openSelfUseKeepList();
                }
            }
        });
    }

    /**
     * On a touch screen a switch row toggles from a tap anywhere on the row, not only on the 24px box.
     *
     * The label is a plain span, so a tap on its text did nothing; this is the one delegated listener (the
     * card's click handler) rather than one per row. It clicks the checkbox itself, so the card's change
     * handler runs once exactly as for a tap on the box. Anything that is its own control (links, buttons,
     * fields, the reload tag's hover help, the box itself) keeps its own tap. A fine pointer is untouched.
     *
     * @param {MouseEvent} event - Click inside the card
     */
    handleSwitchRowTap(event) {
        const target = event.target;
        if (!(target instanceof Element) || event.defaultPrevented || !hasCoarsePointer()) return;
        const row = target.closest('.toolasha-setting[data-type="checkbox"]');
        if (!row) return;
        if (target.closest('a, button, input, select, textarea, label, .toolasha-refresh-tag')) return;
        const box = row.querySelector('input[type="checkbox"]');
        if (!box || box.disabled) return;
        box.click();
    }

    /**
     * Generate all settings UI from config
     * @param {HTMLElement} container - Container element
     */
    generateSettings(container) {
        for (const [groupKey, group] of Object.entries(settingsGroups)) {
            // Create collapsible group container
            const groupContainer = document.createElement('div');
            groupContainer.className = 'toolasha-settings-group';
            groupContainer.dataset.group = groupKey;
            // The search matches section headings too, and the header's own text
            // carries the collapse arrow and the icon with it
            groupContainer.dataset.groupTitle = group.title;

            // Add section header with collapse toggle
            const header = document.createElement('h3');
            header.className = 'toolasha-settings-group-header';
            header.innerHTML = `
                <span class="collapse-icon">▼</span>
                <span class="icon">${group.icon}</span>
                ${group.title}
            `;
            // Bind toggleGroup method to this instance
            header.addEventListener('click', this.toggleGroup.bind(this, groupContainer));

            // Create content container for this group
            const content = document.createElement('div');
            content.className = 'toolasha-settings-group-content';

            // Add computed stats summary for enhancement simulator group
            if (groupKey === 'enhancementSimulator') {
                const summary = document.createElement('div');
                summary.id = 'enhanceSim-stats-summary';
                summary.style.cssText =
                    'padding:8px 12px; margin-bottom:8px; background:rgba(255,255,255,0.03); border:1px solid var(--color-divider, #323450); border-radius:4px; font-size:12px; color:rgba(231,231,231,0.7); line-height:1.6;';
                summary.innerHTML = this.buildEnhanceSimSummaryHTML();
                content.appendChild(summary);
            }

            // Add settings in this group
            for (const [settingId, settingDef] of Object.entries(group.settings)) {
                if (settingDef.hidden) continue;
                // Rebuilt on every character change, so this reads the character on screen
                if (settingDef.ironCowOnly && !isIronCowCharacter()) continue;
                const settingEl = this.createSettingElement(settingId, settingDef);
                content.appendChild(settingEl);
            }

            // Push/pull are actions, not settings, and belong beside the
            // switches that configure them rather than in the global button row
            if (groupKey === 'sync') {
                this.addSyncControls(content);
            }

            // Skip groups with no visible settings (all hidden or group is empty)
            if (content.children.length === 0) continue;

            groupContainer.appendChild(header);
            groupContainer.appendChild(content);

            if (this.collapsedGroups.has(groupKey)) {
                groupContainer.classList.add('collapsed');
            }

            container.appendChild(groupContainer);
        }

        // Diagnostics last: not a setting, but the place to look when one of
        // the settings above stops doing anything. Starts collapsed and draws
        // nothing until opened.
        this.diagnosticsSection?.destroy();
        this.diagnosticsSection = createDiagnosticsSection();
        container.appendChild(this.diagnosticsSection.element);
    }

    /**
     * Whether a setting another row depends on is currently on.
     *
     * A checkbox parent is its own boolean. A select parent counts as on unless
     * it is sitting on its own off value, which is how the merged rows (listing
     * age, inventory value badges) say "nothing to show" — a child of one of
     * those is exactly as pointless as a child of an unticked checkbox.
     *
     * @param {string} parentId - The setting id named by `disabledBy`/`requires`
     * @returns {boolean}
     */
    _parentSettingIsOn(parentId) {
        const entry = this.config.settingsMap[parentId];
        if (!entry) return false;
        if (Object.hasOwn(entry, 'isTrue')) return Boolean(entry.isTrue);
        const value = entry.value;
        return Boolean(value) && value !== 'off' && value !== 'none' && value !== 'None';
    }

    /**
     * Whether a `requires` parent is on AND actually doing something: a parent
     * that itself `requires` another setting counts as off while that one is off,
     * so a grandchild greys with the grandparent (Dungeon pace under the panel
     * under the tracker). `disabledBy` is not followed: it only paints a lock.
     *
     * @param {string} parentId - The setting id named by `requires`
     * @returns {boolean}
     */
    _requiredSettingIsOn(parentId) {
        const seen = new Set();
        let id = parentId;
        while (id && !seen.has(id)) {
            if (!this._parentSettingIsOn(id)) return false;
            seen.add(id);
            let next = null;
            for (const group of Object.values(settingsGroups)) {
                if (group.settings[id]) {
                    next = group.settings[id].requires || null;
                    break;
                }
            }
            id = next;
        }
        return true;
    }

    /**
     * Apply disabled/greyed-out state for settings controlled by a parent setting.
     *
     * Two directions, and they are opposites. `disabledBy` greys a row while its
     * parent is ON — the enhancement bench under auto-detect, where the parent
     * takes the decision away. `requires` greys a row while its parent is OFF —
     * the dungeon-tracker and portrait-DPS sub-rows, which configure something
     * that is not running. Both only paint; neither writes a value.
     */
    applyDisabledByState() {
        // Iron Cow locking pass, FIRST. Both passes paint the same two
        // properties, so whichever runs last wins — and the unlock branch below
        // clears them outright. Running it after the dependency pass therefore
        // un-greyed a row that the dependency pass had just greyed, the moment
        // Iron Cow was switched off: `market_listingAgeFormat` and
        // `invSort_netOfTax` are both locked by the mode AND `requires` a parent
        // the mode had forced to its off value, so turning the mode off left
        // them looking live with nothing behind them.
        const ironCowActive = ironCowMode.isEnabled();
        const lockedIds = [...IRON_COW_SETTINGS];
        // A pricing row stores nothing, so the mode's list of keys cannot name
        // it; it is locked exactly when the keys it writes are
        if (IRON_COW_SETTINGS.has(PRICING_MODE_SETTING)) lockedIds.push(...this.pricingSideRowIds());
        // Every row read once: a query per setting searched the whole page hundreds of times over
        const rows = new Map();
        for (const row of document.querySelectorAll('.toolasha-setting[data-setting-id]')) {
            if (!rows.has(row.dataset.settingId)) rows.set(row.dataset.settingId, row);
        }
        for (const id of lockedIds) {
            const el = rows.get(id);
            if (!el) continue;
            if (ironCowActive) {
                el.style.opacity = '0.35';
                el.style.pointerEvents = 'none';
                el.dataset.ironCowLocked = 'true';
            } else if (el.dataset.ironCowLocked) {
                delete el.dataset.ironCowLocked;
                el.style.opacity = '';
                el.style.pointerEvents = '';
            }
        }

        for (const group of Object.values(settingsGroups)) {
            for (const [settingId, settingDef] of Object.entries(group.settings)) {
                if (!settingDef.disabledBy && !settingDef.requires) continue;

                // The bench under auto-detect stays editable while Pro rates read it
                const disabled = settingDef.disabledBy
                    ? this._parentSettingIsOn(settingDef.disabledBy) &&
                      !(
                          settingDef.disabledBy === 'enhanceSim_autoDetect' &&
                          this._parentSettingIsOn('enhanceSim_proCustom')
                      )
                    : !this._requiredSettingIsOn(settingDef.requires);
                const settingEl = rows.get(settingId);
                if (!settingEl) continue;

                // A locked row is already painted by the mode, which outranks a
                // parent's say: leave it exactly as the pass above left it
                if (settingEl.dataset.ironCowLocked) continue;

                if (disabled) {
                    settingEl.style.opacity = '0.4';
                    settingEl.style.pointerEvents = 'none';
                } else {
                    settingEl.style.opacity = '';
                    settingEl.style.pointerEvents = '';
                }
            }
        }
    }

    /**
     * Setup collapse icons for parent settings (settings that have dependents)
     * @param {HTMLElement} container - Settings container
     */
    /**
     * Toggle group collapse/expand
     * @param {HTMLElement} groupContainer - Group container element
     */
    toggleGroup(groupContainer) {
        groupContainer.classList.toggle('collapsed');
        const groupKey = groupContainer.dataset.group;
        if (groupContainer.classList.contains('collapsed')) {
            this.collapsedGroups.add(groupKey);
        } else {
            this.collapsedGroups.delete(groupKey);
        }
        storage.set(COLLAPSED_GROUPS_KEY, [...this.collapsedGroups], 'settings');
    }

    /**
     * Create a single setting UI element
     * @param {string} settingId - Setting ID
     * @param {Object} settingDef - Setting definition
     * @returns {HTMLElement} Setting element
     */
    createSettingElement(settingId, settingDef) {
        const div = document.createElement('div');
        div.className = 'toolasha-setting';
        div.dataset.settingId = settingId;
        div.dataset.type = settingDef.type || 'checkbox';

        // Add not-implemented class for red text
        if (settingDef.notImplemented) {
            div.classList.add('not-implemented');
        }

        // Create label container
        const labelContainer = document.createElement('div');
        labelContainer.className = 'toolasha-setting-label-container';
        labelContainer.style.display = 'flex';
        labelContainer.style.alignItems = 'center';
        labelContainer.style.flex = '1';
        labelContainer.style.gap = '6px';

        // Create label
        const label = document.createElement('span');
        label.className = 'toolasha-setting-label';
        label.textContent = settingDef.label;

        // Add help text if present
        if (settingDef.help) {
            const help = document.createElement('span');
            help.className = 'toolasha-setting-help';
            help.textContent = settingDef.help;
            label.appendChild(help);
        }

        labelContainer.appendChild(label);

        // A setting that only takes effect at startup says so on itself, rather
        // than the panel warning that "some settings" might
        if (settingDef.requiresRefresh) {
            const tag = document.createElement('span');
            tag.className = 'toolasha-refresh-tag';
            tag.textContent = 'applies after refresh';
            tag.title = 'This one only takes effect after you refresh the page';
            tag.style.cssText =
                'flex: 0 0 auto; font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; ' +
                'color: #ffa500; border: 1px solid rgba(255, 165, 0, 0.45); border-radius: 3px; ' +
                'padding: 1px 5px; line-height: 1.4;';
            labelContainer.appendChild(tag);
        }

        // Create input
        const inputHTML = this.generateSettingInput(settingId, settingDef);
        const inputContainer = document.createElement('div');
        inputContainer.className = 'toolasha-setting-input';
        inputContainer.innerHTML = inputHTML;

        // A pricing row's control is a live element rather than markup: it is
        // the same dropdown the skill toolbar and alchemy Best Items build, so
        // the three surfaces cannot drift apart
        if (settingDef.type === 'pricingSide') {
            inputContainer.appendChild(this.createPricingSideRowControl(settingDef));
        }

        div.appendChild(labelContainer);
        div.appendChild(inputContainer);

        return div;
    }

    /**
     * Every `pricingSide` row in the schema, in schema order.
     *
     * These rows store nothing of their own — they write the pricing mode and
     * the two per-side ticks — so anything that works from setting ids (the
     * Iron Cow lock below) has to find them by type.
     * @returns {string[]} Row ids
     */
    pricingSideRowIds() {
        const ids = [];
        for (const group of Object.values(settingsGroups)) {
            for (const [id, def] of Object.entries(group.settings)) {
                if (def.type === 'pricingSide') ids.push(id);
            }
        }
        return ids;
    }

    /**
     * Whether Iron Cow mode currently owns the pricing settings, so the Buy and
     * Sell rows must neither respond nor write. Delegates to iron-cow-mode.js,
     * the module that owns both the lock state and the set it is keyed
     * against, so this panel and What's New ask the same question.
     * @returns {boolean} True while the mode holds the pricing settings
     */
    pricingRowsLocked() {
        return isPricingRowsLocked();
    }

    /**
     * The Buy or Sell dropdown a `pricingSide` row shows.
     *
     * The dropdown carries no `id`: the card's delegated change handler keys off
     * one and would try to store the row as a setting, and this row is a view
     * over three keys rather than a fourth. A choice is written by
     * `applyPricingSideChoice`, which sets the mode and that side's tick
     * together, and both rows then resync.
     *
     * @param {Object} settingDef - The schema row ({id, side, ...})
     * @returns {HTMLSelectElement} The dropdown
     */
    createPricingSideRowControl(settingDef) {
        const side = settingDef.side === 'sell' ? 'sell' : 'buy';
        const select = createPricingSideSelect(side, {
            cssText:
                'padding: 4px 8px; border-radius: 4px; cursor: pointer; border: 1px solid #555; ' +
                `font-size: 13px; color: #fff; background-color: ${PRICING_SELECT_BACKGROUND};`,
            onChoose: (choice) => {
                // Pointer-events already stop a click while the mode holds
                // these, but a keyboard or a script can still reach the element
                if (!this.pricingRowsLocked()) applyPricingSideChoice(side, choice);
                this.syncPricingSideRows();
            },
        });
        select.dataset.pricingSideRow = settingDef.id;
        return select;
    }

    /**
     * Bring every Buy/Sell pricing dropdown in the panel back in step with the
     * settings — after this panel writes them, and after anything else does.
     */
    syncPricingSideRows() {
        for (const select of document.querySelectorAll('.toolasha-setting select[data-mwi-pricing-side]')) {
            syncPricingSideSelect(select);
        }
    }

    /**
     * Follow the settings the pricing rows show, whoever writes them: the skill
     * toolbar and alchemy Best Items carry the same dropdowns, the naming
     * checkbox in this very panel retexts their options, and the listing
     * auto-fill settings change their tooltips.
     */
    watchPricingSideRows() {
        this.unwatchPricingSideRows();
        const resync = () => this.syncPricingSideRows();
        for (const key of [...PRICING_SIDE_SETTING_KEYS, ...PRICING_SIDE_TOOLTIP_SETTING_KEYS]) {
            const off = this.config.onSettingChange?.(key, resync);
            if (typeof off === 'function') this.pricingRowUnsubscribes.push(off);
        }
    }

    /** Drop the pricing-row listeners; the rows they redraw are gone. */
    unwatchPricingSideRows() {
        for (const off of this.pricingRowUnsubscribes) {
            try {
                off();
            } catch (error) {
                console.error('[SettingsUI] Dropping a pricing row listener failed:', error);
            }
        }
        this.pricingRowUnsubscribes = [];
    }

    /**
     * Generate input HTML for a setting
     * @param {string} settingId - Setting ID
     * @param {Object} settingDef - Setting definition
     * @returns {string} Input HTML
     */
    generateSettingInput(settingId, settingDef) {
        const currentSetting = this.currentSettings[settingId];
        const type = settingDef.type || 'checkbox';

        switch (type) {
            case 'checkbox': {
                const checked = currentSetting?.isTrue ?? settingDef.default ?? false;
                return `
                    <input type="checkbox" id="${settingId}" ${checked ? 'checked' : ''} style="width:16px; height:16px; cursor:pointer; accent-color:var(--color-primary, #4357af);">
                `;
            }

            case 'text': {
                let value = currentSetting?.value ?? settingDef.default ?? '';
                // Migrate old template array format (previously type:'template') to plain string
                if (Array.isArray(value)) {
                    value = value.map((item) => (item.type === 'variable' ? item.key : (item.value ?? ''))).join('');
                } else if (typeof value === 'string' && value.startsWith('[')) {
                    try {
                        const arr = JSON.parse(value);
                        if (Array.isArray(arr)) {
                            value = arr
                                .map((item) => (item.type === 'variable' ? item.key : (item.value ?? '')))
                                .join('');
                        }
                    } catch {
                        /* leave as-is */
                    }
                }
                const hasVars = settingDef.templateVariables?.length > 0;
                const input = `
                    <input type="text"
                        id="${settingId}"
                        class="toolasha-text-input"
                        value="${escapeAttribute(value)}"
                        placeholder="${settingDef.placeholder || ''}">
                `;
                if (!hasVars) return input;
                return `
                    <div style="display:flex; gap:6px; align-items:center;">
                        ${input}
                        <button type="button"
                            class="toolasha-text-vars-btn"
                            data-setting-id="${settingId}"
                            style="
                                background: var(--color-primary, #4357af);
                                border: none;
                                border-radius: 4px;
                                padding: 6px 12px;
                                color: #e0e0e0;
                                cursor: pointer;
                                font-size: 13px;
                                white-space: nowrap;
                                flex-shrink: 0;
                            ">
                            Edit Template
                        </button>
                    </div>
                `;
            }

            // A secret, not a preference: rendered masked so it is not readable
            // over a shoulder or in a screenshot of the settings panel, which is
            // the single most common way this script's settings get shared.
            // `autocomplete="off"` keeps the browser's password manager from
            // offering to remember a GitHub token against milkywayidle.com.
            case 'password': {
                const value = currentSetting?.value ?? settingDef.default ?? '';
                return `
                    <input type="password"
                        id="${settingId}"
                        class="toolasha-text-input"
                        value="${escapeAttribute(value)}"
                        autocomplete="off"
                        spellcheck="false"
                        placeholder="${settingDef.placeholder || ''}">
                `;
            }

            case 'template': {
                const value = currentSetting?.value ?? settingDef.default ?? [];
                // Store as JSON string
                const jsonValue = JSON.stringify(value);
                const escapedValue = escapeAttribute(jsonValue);

                return `
                    <input type="hidden"
                        id="${settingId}"
                        value="${escapedValue}">
                    <button type="button"
                        class="toolasha-template-edit-btn"
                        data-setting-id="${settingId}"
                        style="
                            background: var(--color-primary, #4357af);
                            border: none;
                            border-radius: 4px;
                            padding: 6px 12px;
                            color: #e0e0e0;
                            cursor: pointer;
                            font-size: 13px;
                            white-space: nowrap;
                            transition: all 0.2s;
                        ">
                        Edit Template
                    </button>
                `;
            }

            case 'number': {
                const value = currentSetting?.value ?? settingDef.default ?? 0;
                if (settingDef.shorthand) {
                    // A box people type an amount into: 3m, 500k, 1.5b. A number input
                    // would blank those and the save would read 0
                    return `
                    <input type="text" inputmode="decimal"
                        id="${settingId}"
                        class="toolasha-number-input"
                        data-shorthand="true"
                        value="${shorthandDisplay(value)}"
                        title="Digits or K/M/B, e.g. 3m">
                `;
                }
                return `
                    <input type="number"
                        id="${settingId}"
                        class="toolasha-number-input"
                        value="${value}"
                        min="${settingDef.min ?? ''}"
                        max="${settingDef.max ?? ''}"
                        step="${settingDef.step ?? '1'}">
                `;
            }

            case 'select': {
                const value = currentSetting?.value ?? settingDef.default ?? '';
                const options =
                    typeof settingDef.options === 'function' ? settingDef.options() : settingDef.options || [];
                const optionsHTML = options
                    .map((option) => {
                        // Every select in the schema states {value, label}
                        const { value: optValue, label: optLabel } = option;
                        const selected = optValue === value ? 'selected' : '';
                        return `<option value="${optValue}" ${selected}>${liveOptionLabel(
                            settingId,
                            optValue,
                            optLabel
                        )}</option>`;
                    })
                    .join('');

                return `
                    <select id="${settingId}" class="toolasha-select-input toolasha-select">
                        ${optionsHTML}
                    </select>
                `;
            }

            case 'color': {
                const value = currentSetting?.value ?? settingDef.value ?? settingDef.default ?? '#000000';
                return `
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <input type="color"
                            id="${settingId}"
                            class="toolasha-color-input"
                            value="${value}">
                        <input type="text"
                            id="${settingId}_text"
                            class="toolasha-color-text-input"
                            value="${value}"
                            maxlength="7"
                            spellcheck="false"
                            style="width: 80px; padding: 4px; background: #2a2a2a; color: white; border: 1px solid #555; border-radius: 3px;">
                    </div>
                `;
            }

            case 'enhanceGear': {
                const val = currentSetting?.value ?? settingDef.default ?? { enabled: true, level: 0 };
                const enabled = val.enabled ?? true;
                const tier = val.tier || '';
                const level = val.level ?? 0;
                const hasTiers = settingDef.tiers && settingDef.tiers.length > 0;
                const checkedMeansAuto = settingDef.checkedMeansAuto || false;

                // Inputs disabled when: gear unchecked (not equipped) OR checkedMeansAuto and checked
                const inputsDisabled = checkedMeansAuto ? enabled : !enabled;
                const disabledStyle = inputsDisabled ? 'opacity:0.4; pointer-events:none;' : '';

                let tierHTML = '';
                if (hasTiers) {
                    // A tier that names its item is offered only where the game has that item (or it is the saved one)
                    const items = dataManager.getInitClientData?.()?.itemDetailMap;
                    const options = settingDef.tiers
                        .filter((t) => !t.itemHrid || t.value === tier || items?.[t.itemHrid])
                        .map(
                            (t) =>
                                `<option value="${t.value}" ${t.value === tier ? 'selected' : ''}>${t.label}</option>`
                        )
                        .join('');
                    tierHTML = `<select id="${settingId}_tier" class="toolasha-select-input toolasha-select" style="width:100px; font-size:12px; padding:2px 4px; ${disabledStyle}">${options}</select>`;
                }

                return `
                    <div style="display:flex; align-items:center; gap:6px;" data-checked-means-auto="${checkedMeansAuto}">
                        <input type="checkbox" id="${settingId}_enabled" ${enabled ? 'checked' : ''} style="width:16px; height:16px; cursor:pointer;">
                        ${tierHTML}
                        <input type="number" id="${settingId}_level" value="${level}" min="0" max="20" style="width:48px; background:rgba(255,255,255,0.05); color:#e0e0e0; border:1px solid #444; border-radius:3px; padding:2px 4px; font-size:12px; text-align:center; ${disabledStyle}">
                    </div>
                `;
            }

            case 'slider': {
                const value = currentSetting?.value ?? settingDef.default ?? 0;
                return `
                    <div style="display: flex; align-items: center; gap: 12px; width: 100%;">
                        <input type="range"
                            id="${settingId}"
                            class="toolasha-slider-input"
                            value="${value}"
                            min="${settingDef.min ?? 0}"
                            max="${settingDef.max ?? 1}"
                            step="${settingDef.step ?? 0.01}"
                            style="flex: 1;">
                        <span id="${settingId}_value" class="toolasha-slider-value" style="min-width: 50px; color: #aaa; font-size: 0.9em;">${value}</span>
                    </div>
                `;
            }

            case 'customPriceOverrides': {
                const overrides = getCustomPriceOverrides();
                const count = Object.keys(overrides).length;
                return `
                    <input type="hidden"
                        id="${settingId}"
                        value="">
                    <button type="button"
                        class="toolasha-custom-price-edit-btn"
                        data-setting-id="${settingId}"
                        style="
                            background: var(--color-primary, #4357af);
                            border: none;
                            border-radius: 4px;
                            padding: 6px 12px;
                            color: #e0e0e0;
                            cursor: pointer;
                            font-size: 13px;
                            white-space: nowrap;
                            transition: all 0.2s;
                        ">
                        Manage Overrides${count > 0 ? ` (${count})` : ''}
                    </button>
                `;
            }

            case 'checkboxWithButton': {
                const checkedCwb = currentSetting?.isTrue ?? settingDef.default ?? false;
                const btnLabel = settingDef.buttonLabel ?? 'Configure...';
                return `
                    <div style="display:flex; align-items:center; gap:8px;">
                        <button type="button"
                            class="toolasha-scroll-defaults-btn"
                            data-setting-id="${settingId}"
                            style="
                                background: var(--color-primary, #4357af);
                                border: none;
                                border-radius: 4px;
                                padding: 4px 10px;
                                color: #e0e0e0;
                                cursor: pointer;
                                font-size: 12px;
                                white-space: nowrap;
                            ">
                            ${btnLabel}
                        </button>
                        <input type="checkbox"
                            id="${settingId}"
                            ${checkedCwb ? 'checked' : ''}
                            style="width:18px; height:18px; cursor:pointer;">
                    </div>
                `;
            }

            // The dropdown is appended as an element by createSettingElement,
            // so the row's input container starts empty
            case 'pricingSide':
                return '';

            case 'button': {
                // A row that IS an action: nothing stored, nothing collected on
                // save — the delegated click handler dispatches on the id
                const label = settingDef.buttonLabel ?? settingDef.label ?? 'Run';
                return `
                    <button type="button"
                        class="toolasha-setting-action-btn"
                        data-setting-id="${settingId}"
                        style="
                            background: var(--color-primary, #4357af);
                            border: none;
                            border-radius: 4px;
                            padding: 4px 10px;
                            color: #e0e0e0;
                            cursor: pointer;
                            font-size: 12px;
                            white-space: nowrap;
                        ">
                        ${label}
                    </button>
                `;
            }

            default:
                return `<span style="color: red;">Unknown type: ${type}</span>`;
        }
    }

    /**
     * Add search box to filter settings
     * @param {HTMLElement} container - Container element
     */
    addSearchBox(container) {
        // A freshly built panel starts unfiltered: the controls below are new
        // elements, and leaving the old state on the instance would show an
        // inactive button over a filtered list
        this.searchQuery = '';
        this.changedOnly = false;
        this.cancelPendingSettingsFilter();

        const searchContainer = document.createElement('div');
        searchContainer.className = 'toolasha-search-container';
        searchContainer.style.cssText = `
            margin-bottom: 20px;
            display: flex;
            gap: 8px;
            align-items: center;
        `;

        // Search input
        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.className = 'toolasha-search-input';
        searchInput.placeholder = 'Search settings...';
        searchInput.style.cssText = `
            flex: 1;
            padding: 8px 12px;
            background: #2a2a2a;
            color: white;
            border: 1px solid var(--color-divider, #323450);
            border-radius: 4px;
            font-size: 14px;
        `;

        // Clear button
        const clearButton = document.createElement('button');
        clearButton.textContent = 'Clear';
        clearButton.className = 'toolasha-search-clear';
        clearButton.style.cssText = `
            padding: 8px 16px;
            background: var(--color-space-800, #273366);
            color: white;
            border: 1px solid transparent;
            border-radius: 4px;
            cursor: pointer;
            font-size: 14px;
        `;
        clearButton.style.display = 'none'; // Hidden by default

        // "Changed only" toggle. Several hundred switches is too many to scan
        // for the four you touched, and the schema already knows what it ships
        // with — so the difference is something the panel can simply show.
        const changedButton = document.createElement('button');
        changedButton.textContent = 'Changed only';
        changedButton.className = 'toolasha-changed-only-toggle';
        changedButton.title = 'Show only settings whose value differs from the default';
        changedButton.setAttribute('aria-pressed', 'false');
        changedButton.style.cssText = `
            padding: 8px 16px;
            background: var(--color-space-800, #273366);
            color: white;
            border: 1px solid transparent;
            border-radius: 4px;
            cursor: pointer;
            font-size: 14px;
            white-space: nowrap;
        `;
        this.changedOnlyButton = changedButton;

        // Collapse/expand all: with this many groups, folding them one header
        // at a time is busywork in both directions
        const buttonStyle = changedButton.style.cssText;
        const collapseAllButton = document.createElement('button');
        collapseAllButton.textContent = '⊟';
        collapseAllButton.setAttribute('aria-label', 'Collapse every settings group');
        collapseAllButton.className = 'toolasha-collapse-all';
        collapseAllButton.title = 'Collapse every settings group';
        collapseAllButton.style.cssText = buttonStyle;
        const expandAllButton = document.createElement('button');
        expandAllButton.textContent = '⊞';
        expandAllButton.setAttribute('aria-label', 'Expand every settings group');
        expandAllButton.className = 'toolasha-expand-all';
        expandAllButton.title = 'Expand every settings group';
        expandAllButton.style.cssText = buttonStyle;
        collapseAllButton.addEventListener('click', () => this.setAllGroupsCollapsed(container, true));
        expandAllButton.addEventListener('click', () => this.setAllGroupsCollapsed(container, false));

        /** Empty the box and put the panel back the way it was. */
        const clearSearch = () => {
            searchInput.value = '';
            clearButton.style.display = 'none';
            this.cancelPendingSettingsFilter();
            this.searchQuery = '';
            this.applySettingsFilter();
            searchInput.focus();
        };

        // Input event listener. The clear button follows the box immediately —
        // it is one element — while the filter itself waits out the typing.
        searchInput.addEventListener('input', (e) => {
            const value = e.target.value;
            clearButton.style.display = value.trim() ? 'block' : 'none';
            this.scheduleSettingsFilter(value);
        });

        // The game listens for bare keys as shortcuts, and a settings search is
        // the one place where every letter is meant for the box
        searchInput.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Escape') {
                e.preventDefault();
                clearSearch();
            }
        });

        // Clear button event listener
        clearButton.addEventListener('click', clearSearch);

        changedButton.addEventListener('click', () => {
            this.changedOnly = !this.changedOnly;
            this.updateChangedOnlyButton();
            this.applySettingsFilter();
        });

        searchContainer.appendChild(searchInput);
        searchContainer.appendChild(changedButton);
        searchContainer.appendChild(collapseAllButton);
        searchContainer.appendChild(expandAllButton);
        searchContainer.appendChild(clearButton);
        container.appendChild(searchContainer);
    }

    /**
     * Take a new search string and filter once the typing stops.
     * @param {string} value - The raw text now in the search box
     */
    scheduleSettingsFilter(value) {
        this.cancelPendingSettingsFilter();
        this.searchFilterTimer = setTimeout(() => {
            this.searchFilterTimer = null;
            this.searchQuery = value;
            this.applySettingsFilter();
        }, SEARCH_DEBOUNCE_MS);
    }

    /**
     * Drop a filter pass that has not run yet, so a clear is not undone by the
     * keystroke that preceded it.
     */
    cancelPendingSettingsFilter() {
        if (this.searchFilterTimer) {
            clearTimeout(this.searchFilterTimer);
            this.searchFilterTimer = null;
        }
    }

    /**
     * Collapse or expand every settings group at once, remembered the same way
     * the per-group toggles are.
     * @param {HTMLElement} container - The settings card holding the groups
     * @param {boolean} collapsed - Fold everything, or open everything
     */
    setAllGroupsCollapsed(container, collapsed) {
        for (const group of container.querySelectorAll('.toolasha-settings-group')) {
            group.classList.toggle('collapsed', collapsed);
            const key = group.dataset.group;
            if (!key) continue;
            if (collapsed) this.collapsedGroups.add(key);
            else this.collapsedGroups.delete(key);
        }
        // Diagnostics draws its body on first open, so expand-all has to open it
        // rather than merely un-collapse it
        if (!collapsed) this.diagnosticsSection?.open();
        storage.set(COLLAPSED_GROUPS_KEY, [...this.collapsedGroups], 'settings');
    }

    /**
     * Reflect the changed-only state on its button.
     */
    updateChangedOnlyButton() {
        const button = this.changedOnlyButton;
        if (!button) return;
        button.setAttribute('aria-pressed', String(this.changedOnly));
        button.style.background = this.changedOnly
            ? 'var(--color-primary, #4357af)'
            : 'var(--color-space-800, #273366)';
        button.style.borderColor = 'transparent';
    }

    /**
     * Show the settings that pass the search text and the changed-only toggle,
     * hiding groups that end up empty.
     *
     * One function for both filters rather than one each: two independent
     * passes over the same elements would fight, the second undoing whatever
     * the first hid.
     */
    applySettingsFilter() {
        const query = (this.searchQuery || '').toLowerCase().trim();
        const changedOnly = this.changedOnly;

        this._markMatchingModeChips(query);

        if (!query && !changedOnly) {
            document.querySelectorAll('.toolasha-setting').forEach((setting) => {
                setting.style.display = 'flex';
            });
            document.querySelectorAll('.toolasha-settings-group').forEach((group) => {
                group.style.display = 'block';
                // Fold again what the filter opened, unless it has been opened for good since
                if (group.dataset.filterOpened) {
                    delete group.dataset.filterOpened;
                    group.classList.toggle('collapsed', this.collapsedGroups.has(group.dataset.group));
                }
            });
            return;
        }

        document.querySelectorAll('.toolasha-settings-group').forEach((group) => {
            let visibleCount = 0;
            // Naming the section is a way of asking for everything in it — the
            // heading is how the panel is organised, not decoration on the rows
            const groupMatches = Boolean(query) && (group.dataset.groupTitle || '').toLowerCase().includes(query);

            group.querySelectorAll('.toolasha-setting').forEach((setting) => {
                let visible = true;

                if (query && !groupMatches) {
                    const label = setting.querySelector('.toolasha-setting-label')?.textContent || '';
                    const help = setting.querySelector('.toolasha-setting-help')?.textContent || '';
                    visible = (label + ' ' + help).toLowerCase().includes(query);
                }

                if (visible && changedOnly) {
                    const settingId = setting.dataset.settingId;
                    visible = isSettingRowChanged(this.findSettingDef(settingId), this.config.settingsMap);
                }

                setting.style.display = visible ? 'flex' : 'none';
                if (visible) visibleCount++;
            });

            // A section named by the search stays up even if it has no rows of
            // its own to show, so the search points somewhere rather than nowhere
            const keep = visibleCount > 0 || (groupMatches && !changedOnly);
            group.style.display = keep ? 'block' : 'none';
            // A match folded away is not shown. Opened without saving, so the fold comes back with the filter
            if (visibleCount > 0 && group.classList.contains('collapsed')) {
                group.classList.remove('collapsed');
                group.dataset.filterOpened = 'true';
            }
        });
    }

    /**
     * Ring the mode chips a search names.
     *
     * A mode's schema entry is hidden — the chip is its control — so a search
     * for "iron cow" would otherwise hide every row and point at nothing.
     *
     * @param {string} query - The lower-cased search text, empty to clear
     */
    _markMatchingModeChips(query) {
        for (const mode of MODE_PRESETS) {
            const chip = document.querySelector(`.toolasha-mode-chip[data-mode-id="${mode.id}"]`);
            if (!chip) continue;
            const matched = Boolean(query) && `${mode.label} ${mode.description}`.toLowerCase().includes(query);
            chip.dataset.searchMatch = String(matched);
            chip.style.outline = matched ? '2px solid rgba(231, 231, 231, 0.8)' : '';
            chip.style.outlineOffset = matched ? '2px' : '';
        }
    }

    /**
     * Add the preset bundles — a whole configuration in one button.
     * @param {HTMLElement} container - Container element
     */
    addPresetButtons(container) {
        const wrapper = document.createElement('div');
        wrapper.className = 'toolasha-preset-buttons';
        wrapper.style.cssText = 'margin: 0 0 16px 0;';

        const heading = document.createElement('div');
        heading.textContent = 'Presets';
        heading.style.cssText = 'font-size: 12px; color: #888; margin-bottom: 6px;';
        wrapper.appendChild(heading);

        const note = document.createElement('div');
        note.textContent =
            'A preset turns feature switches on and off in one go. Tick Combat, Market and Guild to combine them ' +
            '(Essentials is always included), then press Apply ticked. Numbers, dropdowns and colors are left alone, ' +
            'and Restore undoes the last one. A mode — the pressed-in chip — is not a one-off: it stays on ' +
            'alongside whichever preset you pick.';
        note.style.cssText =
            'font-size: 11px; color: ' + GAME_COLORS.textDim + '; margin-bottom: 8px; line-height: 1.4;';
        wrapper.appendChild(note);

        const row = document.createElement('div');
        row.className = 'toolasha-utility-buttons';

        this._tickedPresets = new Set();
        const combinable = new Set(COMBINABLE_PRESET_IDS);

        for (const preset of SETTING_PRESETS) {
            const button = document.createElement('button');
            button.textContent = preset.label;
            button.className = 'toolasha-utility-button toolasha-preset-chip';
            button.title = preset.description;
            button.dataset.presetId = preset.id;
            if (combinable.has(preset.id)) {
                // Combat, Market and Guild are ticked, then applied together on top of Essentials
                button.dataset.presetKind = 'toggle';
                button.setAttribute('aria-pressed', 'false');
                button.addEventListener('click', () => this._toggleTickedPreset(preset.id, button));
            } else {
                // A one-shot is an action, never a state: it has no pressed look and
                // says so, so the one chip that *is* a state reads as different
                button.dataset.presetKind = 'oneShot';
                button.addEventListener('click', () => this.handleApplyPresets([preset.id]));
            }
            row.appendChild(button);
        }

        const applyTicked = document.createElement('button');
        applyTicked.textContent = 'Apply ticked';
        applyTicked.className = 'toolasha-utility-button toolasha-preset-apply';
        applyTicked.dataset.presetApply = 'true';
        applyTicked.title =
            'Essentials plus every ticked preset (Combat, Market, Guild). Everything in none of them is switched off.';
        applyTicked.addEventListener('click', () => {
            const ids = COMBINABLE_PRESET_IDS.filter((id) => this._tickedPresets.has(id));
            this.handleApplyPresets(ids.length > 0 ? ids : ['essentials']);
        });
        row.appendChild(applyTicked);

        // The apply confirm promises Restore; the utility row's copy is a page further down, so one sits here too
        const presetRestore = document.createElement('button');
        presetRestore.textContent = 'Restore';
        presetRestore.className = 'toolasha-utility-button toolasha-preset-restore';
        presetRestore.title = 'Put back the switches from before the last preset or All Off.';
        presetRestore.style.display = 'none';
        presetRestore.addEventListener('click', () => this.handleRestore());
        this.presetRestoreButton = presetRestore;
        this._showRestoreIfSnapshot(presetRestore);
        row.appendChild(presetRestore);

        for (const mode of MODE_PRESETS) {
            row.appendChild(this.createModeChip(mode));
        }

        wrapper.appendChild(row);
        container.appendChild(wrapper);
    }

    /**
     * A chip for a persistent mode — pressed in while the mode is on.
     *
     * Carries `data-setting-id` so the settings search and the command palette
     * can find and jump to it exactly as they find an ordinary setting row: the
     * mode's schema entry is hidden, so this chip *is* its control.
     *
     * @param {Object} mode - Entry from MODE_PRESETS
     * @returns {HTMLButtonElement} The chip
     */
    createModeChip(mode) {
        const chip = document.createElement('button');
        chip.className = 'toolasha-utility-button toolasha-mode-chip';
        chip.dataset.modeId = mode.id;
        chip.dataset.presetKind = 'mode';
        chip.dataset.settingId = mode.settingId;
        chip.setAttribute('role', 'switch');
        chip.title = mode.description;
        chip.textContent = `${mode.icon} ${mode.label}`;

        chip.addEventListener('click', () => this.handleToggleMode(mode, chip));
        this._paintModeChip(chip, ironCowMode.isEnabled(), mode);
        return chip;
    }

    /**
     * Show whether a mode is currently on.
     * @param {HTMLElement} chip - The mode's chip
     * @param {boolean} enabled - Whether the mode is on
     * @param {Object} mode - Entry from MODE_PRESETS
     */
    _paintModeChip(chip, enabled, mode) {
        chip.setAttribute('aria-pressed', String(enabled));
        chip.dataset.active = String(enabled);
        chip.title = enabled ? `${mode.description} ${mode.activeNote}` : mode.description;
        chip.style.cssText = enabled
            ? 'background: linear-gradient(135deg, #7c5c20, #d4900a); border: 1px solid #ffc65c; ' +
              'box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.45); color: #fff9e8; font-weight: 700;'
            : 'background: linear-gradient(135deg, #2a2a2a, #3a3a3a); border: 1px dashed #7c5c20; color: #c0c0c0;';
        // Presses are ignored while a toggle is still saving, so the chip says so
        if (modeToggleBusy) chip.style.cssText += ' opacity: 0.5; cursor: progress;';
    }

    /**
     * Turn a mode on or off. Modes stack with presets, so nothing else is
     * touched — the force-disable machinery the mode owns does its own work.
     *
     * @param {Object} mode - Entry from MODE_PRESETS
     * @param {HTMLElement} chip - Its chip, repainted afterwards
     */
    async handleToggleMode(mode, chip) {
        // One at a time for the page, not per chip: a remounted panel draws a new chip while a toggle is under way
        if (modeToggleBusy) return;
        modeToggleBusy = true;
        this._paintModeChip(chip, ironCowMode.isEnabled(), mode);
        const repaint = () => {
            this._paintModeChip(chip, ironCowMode.isEnabled(), mode);
            this._refreshModeChips();
            this._syncIronCowSettingInputs();
            this.applyDisabledByState();
        };

        let turnedOn = false;
        try {
            // The mode sets its own switch, once the player's settings are safely stored or in hand
            if (ironCowMode.isEnabled()) {
                if ((await ironCowMode.disable({ onOff: repaint })) === false) this._ironCowLeftOn();
            } else {
                const result = await ironCowMode.enable();
                turnedOn = result === true;
                if (result === false) {
                    alert(
                        'Iron Cow mode was not turned on: your current settings could not be read or saved, so they ' +
                            'could not be put back later. Nothing was changed. Reload the page and try again.'
                    );
                }
            }
            repaint();
            // A leftover snapshot gives released settings back on turn-on
            if (turnedOn) this._syncPanelToIronCow(ironCowMode.givenBackOnEnable);
        } catch (error) {
            console.error('[SettingsUI] Toggling a mode failed:', error);
        } finally {
            modeToggleBusy = false;
            this._paintModeChip(chip, ironCowMode.isEnabled(), mode);
            this._refreshModeChips();
        }
        // After the toggle is done with, so closing the question leaves the mode on
        if (turnedOn && isIronCowCharacter()) await this._askIronCowValuation();
    }

    /**
     * Ask a real Iron Cow, who has just turned the mode on by hand, how items should be valued. Dismissing it, or
     * switching character, changes nothing.
     */
    async _askIronCowValuation() {
        const id = IRONCOW_VALUATION_SETTING;
        const who = dataManager.getCurrentCharacterId();
        const current = this.config.getSettingValue(id, 'market');
        const leaving = new AbortController();
        const close = () => leaving.abort();
        dataManager.on('character_switching', close);
        let value;
        try {
            value = await askChoice({
                title: 'Iron Cow: how should items be valued?',
                message: 'You can change this later in the "Iron Cow: value items at" setting.',
                choices: [
                    ['market', 'Market price: good for tracking net worth'],
                    ['vendor', 'Vendor price'],
                    ['best', 'Better of vendor price and coinify'],
                ].map(([choice, label]) => ({
                    value: choice,
                    label,
                    tone: choice === current ? 'primary' : undefined,
                })),
                focus: current,
                signal: leaving.signal,
            });
        } finally {
            dataManager.off('character_switching', close);
        }
        if (!value || value === current || dataManager.getCurrentCharacterId() !== who) return;

        this.config.setSettingValue(id, value, ...this._typedMark(id));
        if (this.currentSettings[id]) this.currentSettings[id].value = value;
        const select = document.getElementById(id);
        if (select) select.value = value;
    }

    /**
     * Say why Iron Cow mode is still on. Where the saved originals are damaged for good, offer to leave the mode
     * without them; a read that only failed for now is never offered that, since a reload may bring them back.
     */
    _ironCowLeftOn() {
        if (!ironCowMode.isSnapshotDamaged()) {
            alert(
                'Iron Cow mode was left on: your original settings could not be read, so they could not be put ' +
                    'back. Nothing was changed. Reload the page and try again.'
            );
            return;
        }
        const leave = confirm(
            'Iron Cow mode is still on: the saved copy of your original settings is damaged, so they cannot be put ' +
                'back.\n\nTurn the mode off anyway? The settings it turned off stay off, and you would have to turn ' +
                'them back on yourself. If you use sync, cancel and try repairing the damaged record in ' +
                'Settings → Diagnostics first.'
        );
        if (leave) ironCowMode.disableWithoutRestoring();
    }

    /**
     * Repaint every mode chip from the mode's own state.
     *
     * Run after any bulk write: a preset must never move a mode, and the chip
     * saying so is how somebody can see that it did not.
     */
    _refreshModeChips() {
        for (const mode of MODE_PRESETS) {
            const chip = document.querySelector(`.toolasha-mode-chip[data-mode-id="${mode.id}"]`);
            if (chip) this._paintModeChip(chip, ironCowMode.isEnabled(), mode);
        }
    }

    /**
     * Tick or untick a combinable preset chip.
     * @param {string} presetId - Combat, Market or Guild
     * @param {HTMLElement} button - Its chip
     */
    _toggleTickedPreset(presetId, button) {
        if (this._tickedPresets.has(presetId)) this._tickedPresets.delete(presetId);
        else this._tickedPresets.add(presetId);
        this._paintTickedChip(button, this._tickedPresets.has(presetId));
    }

    /**
     * Show whether a combinable preset chip is ticked: a filled, pressed-in chip against the plain one.
     * @param {HTMLElement} button - The chip
     * @param {boolean} ticked - Whether it is ticked
     */
    _paintTickedChip(button, ticked) {
        button.setAttribute('aria-pressed', String(ticked));
        button.dataset.ticked = String(ticked);
        button.style.cssText = ticked
            ? 'background: linear-gradient(135deg, #1f4d7a, #2f7bc4); border: 1px solid #8cc4f5; ' +
              'box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.45); color: #f2f8ff; font-weight: 700;'
            : '';
    }

    /** Untick every combinable preset chip, after a preset was applied. */
    _clearTickedPresets() {
        this._tickedPresets.clear();
        for (const id of COMBINABLE_PRESET_IDS) {
            const chip = document.querySelector(`.toolasha-preset-chip[data-preset-id="${id}"]`);
            if (chip) this._paintTickedChip(chip, false);
        }
    }

    /**
     * Apply one or several presets as one write, after asking — it rewrites a few hundred switches.
     * @param {string[]} presetIds - Ids from SETTING_PRESETS (Essentials is always the base of a combination)
     */
    async handleApplyPresets(presetIds) {
        const labels = presetIds.map((id) => getPreset(id)?.label || id).join(' + ');
        const descriptions = presetIds.map((id) => getPreset(id)?.description || '').join('\n\n');
        const confirmed = confirm(
            `Apply the "${labels}" preset?\n\n${descriptions}\n\n` +
                'Every feature switch in none of them is turned off. Numbers, dropdowns and colors are left alone, ' +
                'and Restore puts your current switches back.'
        );
        if (!confirmed) return;

        const owner = captureBulkOwner();
        const autoDetected = this._enhanceSimAutoDetectOn();
        const applied = await applyPresets(presetIds, owner, { record: false });
        // Applied for a character that is no longer on screen: applyPreset wrote nothing, so say nothing
        if (!isBulkOwnerCurrent(owner)) return;
        if (!applied) {
            alert('Applying the preset failed. See the console for details.');
            return;
        }

        for (const [id, value] of Object.entries(applied)) {
            if (this.currentSettings[id]) this.currentSettings[id].isTrue = value;
        }

        // The ticks were an instruction, and it has been carried out; a leftover tick would read as a state
        this._clearTickedPresets();

        // A preset writes stored values even for settings the mode locks;
        // re-force them so Iron Cow wins immediately, not on its next apply
        this._reapplyModes();
        // A preset is a one-shot and a mode is not: whichever modes were on
        // before are still on, and the chips have to keep saying so
        this._refreshModeChips();
        this._followEnhanceSimAutoDetect(autoDetected);
        this.applyDisabledByState();
        this.applySettingsFilter();
        this._setRestoreVisible(true);
        // After the mode re-apply, so a mode-forced switch does not read as a change made since
        await recordBulkAfter(owner);
    }

    /**
     * Show or hide every Restore button (the utility row's and the presets row's) as one.
     * @param {boolean} visible
     * @param {HTMLElement} [extra] - A button a caller passed in, if it is neither of the two
     */
    _setRestoreVisible(visible, extra = null) {
        for (const btn of new Set([this.restoreButton, this.presetRestoreButton, extra])) {
            if (btn) btn.style.display = visible ? '' : 'none';
        }
    }

    /**
     * Reveal a freshly built Restore button when an undo snapshot already exists from a prior bulk write.
     * @param {HTMLElement} btn
     */
    async _showRestoreIfSnapshot(btn) {
        try {
            const snap = await loadBulkSnapshot();
            if (snap) btn.style.display = '';
        } catch (error) {
            console.error('[SettingsUI] Failed to check bulk-write snapshot:', error);
        }
    }

    /**
     * The extra argument an edit of a bench field is saved with, so it counts as typed whatever it equals
     * @param {string} settingId
     * @returns {Array<{typed: boolean}>} Empty for any other setting
     */
    _typedMark(settingId) {
        return this.findSettingDef(settingId)?.disabledBy === 'enhanceSim_autoDetect' ? [{ typed: true }] : [];
    }

    /**
     * Draw one bench value into whatever inputs are on screen. Writes no setting.
     * @param {string} settingId
     * @param {Object} def - The schema entry
     * @param {*} value - The value to show
     */
    _writeEnhanceSimInputs(settingId, def, value) {
        if (def.type !== 'enhanceGear') {
            const input = document.getElementById(settingId);
            if (!input) return;
            if (def.type === 'checkbox') input.checked = !!value;
            else input.value = String(value);
            return;
        }
        const enabledEl = document.getElementById(`${settingId}_enabled`);
        const tierEl = document.getElementById(`${settingId}_tier`);
        const levelEl = document.getElementById(`${settingId}_level`);
        if (enabledEl) enabledEl.checked = value?.enabled ?? true;
        setGearTier(tierEl, value?.tier);
        if (levelEl) levelEl.value = String(value?.level ?? 0);

        // The sub-inputs' enabled/disabled look follows the checkbox (inverted for checkedMeansAuto rows), as a
        // hand edit keeps it in handleSettingChange; without it a flipped checkbox leaves tier/level unclickable
        const enabled = value?.enabled ?? true;
        const inputsDisabled = def.checkedMeansAuto ? enabled : !enabled;
        const style = inputsDisabled ? 'opacity:0.4; pointer-events:none;' : '';
        for (const el of [tierEl, levelEl]) {
            if (!el) continue;
            el.style.cssText = el.style.cssText.replace(/opacity:[^;]*;?\s*pointer-events:[^;]*;?/g, '') + style;
        }
    }

    /**
     * Lay what the bench inputs should show over them: the detected gear while auto-detect decides, else the stored
     * values, where "Pro rates use the settings below" shows a stored former default as the pro value it stands for.
     * Writes no setting.
     */
    _showEnhanceSimValues() {
        if (this._enhanceSimAutoDetectOn()) {
            this.populateEnhanceSimFromDetection();
            return;
        }
        const pro = this._parentSettingIsOn('enhanceSim_proCustom');
        const same = (a, b) =>
            typeof b === 'object'
                ? Object.keys(a || {}).length === Object.keys(b).length && Object.keys(b).every((k) => a[k] === b[k])
                : a === b;
        for (const [settingId, def] of Object.entries(settingsGroups.enhancementSimulator?.settings ?? {})) {
            if (!def.formerDefaults) continue;
            const stored = this.config.settingsMap[settingId]?.value ?? def.default;
            const former =
                !this.config.settingsMap?.[settingId]?.typed && def.formerDefaults.some((value) => same(stored, value));
            this._writeEnhanceSimInputs(settingId, def, pro && former ? def.default : stored);
        }
    }

    /**
     * Put the enhancement bench back to the shipped pro defaults.
     *
     * Resets exactly the settings the auto-detect switch governs (they carry
     * `disabledBy: 'enhanceSim_autoDetect'`) — the bench Pro rates quote —
     * writing each schema default through the same path a hand edit takes and
     * updating the visible inputs in place, so the panel needs no rebuild.
     *
     * @param {HTMLElement} [button] - The pressed button, for a moment's feedback
     */
    async resetEnhanceSimToProDefaults(button) {
        // While auto-detect is on, the on-screen inputs show *detected* values,
        // not the stored bench — writing defaults into them would make the
        // display lie about what was detected. The stored values still reset;
        // the saved-values map (what toggling auto-detect off restores to the
        // screen) is updated instead, so the panel shows the defaults then.
        const autoDetectOn = this._enhanceSimAutoDetectOn();
        const savedValues = autoDetectOn ? this._enhanceSimSavedValues : null;
        const owner = this._settingsOwner();

        for (const group of Object.values(settingsGroups)) {
            for (const [settingId, def] of Object.entries(group.settings)) {
                if (def.disabledBy !== 'enhanceSim_autoDetect') continue;
                const value = structuredClone(def.default);

                // Back at the default: no longer a value the player typed
                await settingsStorage.setSetting(settingId, value, { typed: false });
                if (!this._isSettingsOwner(owner)) return;
                if (!this.currentSettings[settingId]) this.currentSettings[settingId] = {};
                if (def.type === 'checkbox') {
                    this.currentSettings[settingId].isTrue = value;
                    this.config.setSetting(settingId, value, { typed: false });
                } else {
                    this.currentSettings[settingId].value = value;
                    this.config.setSettingValue(settingId, value, { typed: false });
                }

                if (savedValues) {
                    // Same shapes populateEnhanceSimFromDetection saves and
                    // restoreEnhanceSimSavedValues reads back
                    if (def.type === 'enhanceGear') {
                        savedValues[settingId] = {
                            enabled: value?.enabled ?? true,
                            tier: value?.tier || '',
                            level: String(value?.level ?? 0),
                        };
                    } else if (def.type === 'checkbox') {
                        savedValues[settingId] = !!value;
                    } else {
                        savedValues[settingId] = String(value);
                    }
                    continue;
                }

                // Mirror the stored value into whatever inputs are on screen
                this._writeEnhanceSimInputs(settingId, def, value);
            }
        }

        this.updateEnhanceSimSummary?.();
        if (button) {
            const label = button.textContent;
            button.textContent = 'Reset ✓';
            setTimeout(() => {
                if (button.isConnected) button.textContent = label;
            }, 1500);
        }
    }

    /**
     * Run the Iron Cow reconcile, then bring an open panel up to what it forced. The reconcile
     * writes through config only, so the panel's working copy and inputs would otherwise keep
     * painting the stale value until reopened (and a character switch can finish it after the
     * panel is rebuilt).
     * @returns {Promise<void>}
     */
    async _reconcileIronCow() {
        try {
            const restored = await ironCowMode.reconcile();
            this._syncPanelToIronCow(restored);
        } catch (error) {
            console.error('[SettingsUI] Iron Cow reconcile failed:', error);
        }
    }

    /**
     * Copy the Iron Cow-managed settings from config into the panel's working copy and any open
     * inputs, and re-run the disabled-by state.
     * @param {string[]} [restored] - Settings the mode gave back, to copy along with the locked ones
     */
    _syncPanelToIronCow(restored = []) {
        this._overlayIronCowValues(restored);
        this._syncIronCowSettingInputs(restored);
        this.applyDisabledByState();
    }

    /**
     * Live prices is device-wide: the market reads the device copy at load, and a character's stored copy is left
     * behind when another character changes it. Show the device copy, so the box never reads on while prices are
     * the test server's.
     * @param {boolean|null|undefined} deviceValue - What config.readDeviceLivePrices answered
     */
    _overlayDeviceLivePrices(deviceValue) {
        const own = this.currentSettings?.[LIVE_PRICES_SETTING_ID];
        if (!own) return;
        own.isTrue =
            typeof deviceValue === 'boolean' ? deviceValue : config.getSetting(LIVE_PRICES_SETTING_ID) === true;
    }

    /**
     * Copy the runtime value of every Iron Cow-managed setting into the panel's working copy.
     * @param {string[]} [also] - Further setting ids to copy
     */
    _overlayIronCowValues(also = []) {
        for (const id of [...IRON_COW_SETTINGS, ...also]) {
            const entry = config.settingsMap[id];
            const own = this.currentSettings?.[id];
            if (!entry || !own) continue;
            if (entry.type === 'checkbox') {
                own.isTrue = entry.isTrue;
            } else {
                own.value = entry.value;
            }
        }
    }

    /**
     * Re-force every active mode's managed settings after a bulk write.
     */
    _reapplyModes() {
        try {
            ironCowMode.reapply();
            for (const id of Object.keys(this.currentSettings)) {
                const entry = config.settingsMap[id];
                if (entry && this.currentSettings[id]) this.currentSettings[id].isTrue = entry.isTrue;
            }
        } catch (error) {
            console.error('[SettingsUI] Re-applying modes after a bulk write failed:', error);
        }
    }

    /**
     * Add utility buttons (Reset, Export, Import, Fetch Prices)
     * @param {HTMLElement} container - Container element
     */
    /**
     * Export every IndexedDB store — settings and all tracked history — as one
     * versioned JSON file. The filename carries which character and game mode
     * the backup was taken from — the payload is account-wide either way, but
     * a folder of dated backups is unreadable without it.
     * @param {HTMLElement} button - The button, for inline status feedback
     */
    async handleFullBackup(button) {
        const original = button.textContent;
        try {
            button.textContent = 'Exporting…';
            // Serialized store by store: the object form of a large database
            // plus its stringification is two copies of everything at once
            const leftOut = [];
            const json = await exportEverythingJSON({ leftOut });
            const missing = leftOutText(leftOut);
            const stamp = new Date().toISOString().slice(0, 10);
            downloadFile(
                `toolasha-backup-${stamp}${backupCharacterSuffix()}${missing ? '-incomplete' : ''}.json`,
                json,
                'application/json;charset=utf-8;'
            );
            button.textContent = missing ? 'Saved, incomplete' : 'Saved ✓';
            if (missing) {
                alert(
                    `This backup is not complete. Left out, because they are damaged on this device: ${missing}. ` +
                        'Everything else was saved. Keep any older backup that may still hold them; ' +
                        'Settings → Diagnostics names each one.\n\n' +
                        'Restoring this file needs this version of Toollennium or a newer one.'
                );
            }
            const secrets = await settingsStorage.backupSecretsNotice();
            if (secrets) showToast(secrets, { kind: 'warn', duration: 0 });
        } catch (error) {
            console.error('[SettingsUI] Full backup failed:', error);
            button.textContent = 'Failed';
        } finally {
            setTimeout(() => {
                button.textContent = original;
            }, 2000);
        }
    }

    /**
     * Restore a full backup file after an explicit confirmation. Overwrites the
     * stored keys the backup carries; a reload afterwards picks everything up.
     */
    async handleFullRestore() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.addEventListener('change', async () => {
            const file = input.files?.[0];
            if (!file) return;
            /** Lets syncs run again; held only while the restore writes, never while a message is up */
            let releaseSync = null;
            try {
                const payload = JSON.parse(await file.text());
                const stores = Object.keys(payload?.stores || {});
                if (!stores.length) {
                    alert('That file does not look like a Toollennium backup.');
                    return;
                }
                const missing = leftOutText(payload.leftOut);
                const when = payload.exportedAt ? new Date(payload.exportedAt).toLocaleString() : 'unknown date';
                const confirmed = await askChoice({
                    title: 'Restore backup',
                    message:
                        `Backup from ${when}, covering ${stores.length} data stores ` +
                        `(${stores.slice(0, 5).join(', ')}${stores.length > 5 ? ', …' : ''}). ` +
                        'Restoring overwrites the stored copies of everything it contains.' +
                        (missing
                            ? `\n\nThis backup is not complete. Saved without: ${missing}. Those records stay as ` +
                              'they are on this device.'
                            : ''),
                    choices: [
                        { value: 'restore', label: 'Restore', tone: 'danger' },
                        { value: null, label: 'Cancel' },
                    ],
                });
                if (confirmed !== 'restore') return;
                const hold = await syncManager.holdForRestore?.({
                    onWait: () => showToast('Waiting for a running sync before restoring the backup.'),
                });
                if (hold && !hold.ok) throw new Error(hold.message);
                releaseSync = hold?.release ?? null;
                const copies = await this._keepBeforeBackup(payload);
                if (!copies) {
                    await releaseSync?.();
                    return;
                }
                // A restore is a choice made now: its settings must not lose to
                // the sync gist's newer stamps, nor its other keys to the gist's
                // copies, at the next automatic merge
                syncManager.prepareFullRestore?.(payload);
                const timeouts = storage.writeTimeoutCount?.();
                let landed = [];
                let restoredMessage = '';
                // Run while the restore still counts as unfinished: a page closed before the sync note is written, or
                // before the player has seen what failed, says so at the next start
                const beforeDone = async ({ restored, failed, complete, skipped = [], writtenKeys }) => {
                    const total = Object.values(restored).reduce((sum, n) => sum + n, 0);
                    // The stores that landed are latched and restored whether or not
                    // the rest did; the sync merge must treat those as this device's
                    landed = Object.keys(restored).filter(
                        (store) => restored[store] > 0 && !failed.some((entry) => entry.store === store)
                    );
                    // False when the marker could not be recorded: the next merge may then take the gist's copy of a
                    // restored key the gist also changed. Said in the same alert, since the restore itself landed
                    const recorded = await syncManager.noteFullRestore?.(payload, landed, writtenKeys);
                    // A restored settings map whose record of applied upgrades did not come with it must not keep this
                    // device's: the upgrades it names would never run on the restored map
                    await settingsStorage.reconcileKeyMigrationState(writtenKeys?.settings ?? []);
                    await this._noteBackupLanded(copies, writtenKeys?.settings, timeouts);
                    await releaseSync?.();
                    const syncWarning =
                        landed.length > 0 && recorded === false
                            ? '\n\nWarning: this restore could not be recorded for cross-device sync, so the next sync ' +
                              'may undo parts of it. Check Settings after it runs.'
                            : '';

                    // A backup from a newer version can hold stores this one's database lacks
                    const skippedWarning = skipped.length
                        ? '\n\nNot restored: ' +
                          skipped.map((entry) => `${entry.store} (${entry.entries})`).join(', ') +
                          '. This version of Toollennium has no place for that data. Keep the backup file, update ' +
                          'Toollennium, then restore it again.'
                        : '';

                    // And one saved over damaged records never held them
                    const missingWarning = missing
                        ? `\n\nNot in this backup, damaged when it was saved: ${missing}. Those records were left as ` +
                          'they are on this device.'
                        : '';
                    const warnings = skippedWarning + missingWarning + syncWarning;

                    // "Restored 0 entries" used to be reported as success. A store
                    // whose transaction aborts writes nothing, and one bad key aborts
                    // the whole store — so the number that mattered was never the one
                    // shown. Say which stores did not land, and do not call it done.
                    if (!complete) {
                        const detail = failed
                            .map((entry) => `${entry.store} (${entry.written}/${entry.expected})`)
                            .join(', ');
                        alert(
                            `The restore did not finish. These stores did not take their data: ${detail}. ` +
                                `${total} entries were written elsewhere. ` +
                                (failed.some((entry) => entry.unsettled)
                                    ? 'At least one took too long to answer and may still be saving. Wait a minute, ' +
                                      'reload this page, then restore the same file again.'
                                    : 'The console has the detail; freeing disk space and restoring again is the ' +
                                      'usual fix.') +
                                (landed.length > 0 || failed.some((entry) => entry.unsettled)
                                    ? ' Until you reload this page, changes to what was restored are not kept and ' +
                                      'sync waits.'
                                    : '') +
                                warnings
                        );
                        return;
                    }
                    restoredMessage =
                        `Restored ${total} entries across ${Object.keys(restored).length} stores. ` +
                        'Reload now — changes made before reloading will not be kept.' +
                        warnings;
                };
                const { complete } = await importEverything(payload, { markUnfinished: true, beforeDone });
                await releaseSync?.();
                if (!complete) return;
                alert(restoredMessage);
                // Recorded after the alert closes, so an automatic reload's countdown starts when the
                // player can see it. Closing the alert is not an answer, so the entry ends as
                // reloaded, auto-reloaded or page-closed
                recordReloadPrompt({
                    source: 'restore',
                    message: restoredMessage,
                    records: landed,
                    characterId: dataManager.getCurrentCharacterId?.() ?? null,
                });
            } catch (error) {
                console.error('[SettingsUI] Restoring backup failed:', error);
                await releaseSync?.();
                alert('Restoring the backup failed: ' + error.message);
            }
        });
        input.click();
    }

    /**
     * Push / Pull / Unlink, the Gist ID box, plus a line saying where this device stands.
     *
     * Kept inside the Sync group rather than in the utility row at the bottom of
     * the panel: those buttons are all local operations, and a button that
     * uploads a year of history to the internet should not sit unlabelled next
     * to "Export Settings".
     *
     * @param {HTMLElement} container - The Sync group's content element
     */
    addSyncControls(container) {
        const wrapper = document.createElement('div');
        wrapper.className = 'toolasha-sync-controls';
        wrapper.style.cssText = 'display:flex; flex-direction:column; gap:8px; padding:8px 0 4px;';

        const status = document.createElement('div');
        status.id = 'toolasha-sync-status';
        status.style.cssText = 'font-size:12px; color:#aaa; line-height:1.5;';
        status.textContent = 'Checking sync status…';

        const refreshStatus = async () => {
            try {
                status.textContent = await syncManager.describeStatus();
            } catch (error) {
                console.error('[SettingsUI] Reading sync status failed:', error);
                status.textContent = 'Sync status unavailable.';
            }
        };
        refreshStatus();

        // Which gist this device syncs with, and the way to choose one
        const gistBox = this.buildGistIdBox(refreshStatus);

        const row = document.createElement('div');
        row.style.cssText = 'display:flex; flex-wrap:wrap; gap:8px;';

        /**
         * A button whose label reports what happened, then goes back to normal.
         * @param {string} label - Resting label
         * @param {string} busyLabel - Label while the work runs
         * @param {Function} run - Returns the sync manager's outcome object
         * @returns {HTMLButtonElement} The button
         */
        const makeButton = (label, busyLabel, run) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.className = 'toolasha-utility-button';
            button.addEventListener('click', async () => {
                if (button.disabled) return;
                button.disabled = true;
                button.textContent = busyLabel;
                try {
                    const result = await run();
                    // A sync that ended without changing anything (cancelled, nothing to push) says so
                    button.textContent = result?.ok ? (result.skipped ? 'No change' : 'Done ✓') : 'Failed';
                } catch (error) {
                    console.error('[SettingsUI] Sync action failed:', error);
                    button.textContent = 'Failed';
                } finally {
                    await refreshStatus();
                    // A push can discover or create the gist, and a failure can forget it
                    await gistBox.refresh();
                    this.timerRegistry.scheduleTimeout(() => {
                        button.textContent = label;
                        button.disabled = false;
                    }, 2000);
                }
            });
            return button;
        };

        row.appendChild(makeButton('⬆ Push to GitHub', 'Pushing…', () => syncManager.push()));
        row.appendChild(makeButton('⬇ Pull from GitHub', 'Pulling…', () => syncManager.pullKeepingSettings()));
        row.appendChild(
            makeButton('Unlink gist', 'Unlinking…', async () => {
                const answer = await askChoice({
                    title: 'Unlink the sync gist',
                    message:
                        'This device forgets which gist it was using and what it last synced. The gist itself is ' +
                        "left alone on GitHub — the next push looks for this server's gist again or makes a new " +
                        'one. To choose a gist yourself, use Gist ID instead.',
                    choices: [
                        { value: 'unlink', label: 'Unlink' },
                        { value: null, label: 'Cancel' },
                    ],
                });
                if (answer !== 'unlink') return { ok: false };
                const result = await syncManager.forgetGist();
                // Refused while a sync runs: the button says Failed, the box says why
                if (!result?.ok && result?.message) gistBox.say(result);
                return result;
            })
        );

        // The token and the switches above are stored per character, so a main
        // and an iron cow on one browser otherwise need the same token pasted
        // twice. Local write only — see sync-setup-copy.js.
        const copyRow = document.createElement('div');
        copyRow.style.cssText = 'display:flex; flex-wrap:wrap; gap:8px;';
        const copyBtn = makeButton(
            "Copy sync setup to this device's other characters",
            'Copying…',
            copySyncSetupToOtherCharacters
        );
        copyBtn.title =
            'Copies the settings in this section — token, passphrase, scope and switches — onto the other ' +
            "characters this device has settings for. Written to this browser's local database only; nothing " +
            'is uploaded.';
        copyRow.appendChild(copyBtn);

        wrapper.appendChild(row);
        wrapper.appendChild(gistBox.element);
        wrapper.appendChild(copyRow);
        wrapper.appendChild(status);
        container.appendChild(wrapper);
    }

    /**
     * The Gist ID box: which gist this device syncs with on this server, a way
     * to choose one by id or link, and "Start a new gist".
     *
     * Discovery picks this server's gist by its tag and refuses to guess between
     * several untagged ones; this is where the player settles it.
     *
     * @param {() => Promise<void>} refreshStatus - Redraws the sync status line
     * @returns {{element: HTMLElement, refresh: () => Promise<void>, say: (result: Object) => void}} The box, a
     *   redraw from storage, and a way to show an outcome's message in it
     */
    buildGistIdBox(refreshStatus) {
        const box = document.createElement('div');
        box.className = 'toolasha-sync-gist';
        box.style.cssText = 'display:flex; flex-direction:column; gap:4px;';

        const line = document.createElement('div');
        line.style.cssText = 'display:flex; flex-wrap:wrap; align-items:center; gap:8px; font-size:12px;';
        const label = document.createElement('span');
        label.textContent = 'Gist ID:';
        label.style.cssText = 'color:#ccc;';
        const shown = document.createElement('code');
        shown.className = 'toolasha-sync-gist-id';
        shown.style.cssText = 'color:#ddd; user-select:all; word-break:break-all;';
        shown.textContent = '…';

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'toolasha-sync-gist-input';
        input.placeholder = 'Gist id or gist.github.com link';
        input.spellcheck = false;
        input.style.cssText = 'display:none; flex:1 1 220px; min-width:0; font-size:12px; padding:2px 4px;';

        const smallButton = (text, className) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = text;
            button.className = `toolasha-utility-button ${className}`;
            return button;
        };
        const edit = smallButton('Change', 'toolasha-sync-gist-edit');
        const save = smallButton('Use this gist', 'toolasha-sync-gist-save');
        const cancel = smallButton('Cancel', 'toolasha-sync-gist-cancel');
        const startNew = smallButton('Start a new gist', 'toolasha-sync-gist-new');

        const note = document.createElement('div');
        note.className = 'toolasha-sync-gist-note';
        note.style.cssText = 'font-size:11px; color:#aaa; line-height:1.4;';

        const help = document.createElement('div');
        help.style.cssText = 'font-size:11px; color:#888; line-height:1.4;';
        help.textContent =
            'The gist this device syncs with. The live game and the test server keep separate gists: a gist ' +
            'marked for the other server is refused here, and by every sync except a pressed Push, which asks ' +
            'first. Paste a gist id or link to switch: this device forgets what it last synced, and automatic ' +
            'sync waits for your first exchange. Push and choose "Merge with the gist and push" to combine the ' +
            'two; Pull instead takes the gist’s values for settings and lists. "Start a new gist" makes the next ' +
            'Push create a fresh one for this server.';

        /** Whether the id is being typed */
        let isEditing = false;
        const showEditing = (on) => {
            isEditing = on;
            input.style.display = on ? '' : 'none';
            save.style.display = on ? '' : 'none';
            cancel.style.display = on ? '' : 'none';
            shown.style.display = on ? 'none' : '';
            edit.style.display = on ? 'none' : '';
        };
        showEditing(false);

        /** The stored id, or null; kept so "Change" starts from it */
        let currentId = null;
        const refresh = async () => {
            try {
                const state = await syncManager.gistLinkState();
                currentId = state.gistId;
                const where = state.server === 'test' ? 'test server' : 'live game';
                if (state.gistId) shown.textContent = state.gistId;
                else if (state.startNew) shown.textContent = `none — the next Push creates a new one (${where})`;
                else shown.textContent = `none — the next Push looks for this server’s (${where})`;
            } catch (error) {
                console.error('[SettingsUI] Reading the sync gist id failed:', error);
                shown.textContent = 'unavailable';
            }
        };

        const settle = async (result) => {
            note.textContent = result?.message || (result?.ok ? 'Done.' : 'That did not work.');
            note.style.color = result?.ok ? '#8c8' : '#e88';
            await refresh();
            await refreshStatus();
        };

        edit.addEventListener('click', () => {
            input.value = currentId || '';
            note.textContent = '';
            showEditing(true);
            input.focus();
        });
        cancel.addEventListener('click', () => showEditing(false));
        save.addEventListener('click', async () => {
            if (save.disabled) return;
            save.disabled = true;
            try {
                const result = await syncManager.useGist(input.value);
                if (result?.ok) showEditing(false);
                await settle(result);
            } catch (error) {
                console.error('[SettingsUI] Setting the sync gist failed:', error);
                await settle({ ok: false, message: 'Setting the gist failed; the console has the detail.' });
            } finally {
                save.disabled = false;
            }
        });
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && isEditing) save.click();
            if (event.key === 'Escape') showEditing(false);
        });
        startNew.addEventListener('click', async () => {
            if (startNew.disabled) return;
            const answer = await askChoice({
                title: 'Start a new gist',
                message:
                    'This device forgets the gist it was using and what it last synced, and the next Push creates ' +
                    'a new private gist for this server instead of looking for one. The old gist is left alone on ' +
                    'GitHub.',
                choices: [
                    { value: 'new', label: 'Start a new gist' },
                    { value: null, label: 'Cancel' },
                ],
            });
            if (answer !== 'new') return;
            startNew.disabled = true;
            try {
                const result = await syncManager.startNewGist();
                if (result?.ok) showEditing(false);
                await settle(result);
            } catch (error) {
                console.error('[SettingsUI] Starting a new sync gist failed:', error);
                await settle({ ok: false, message: 'That failed; the console has the detail.' });
            } finally {
                startNew.disabled = false;
            }
        });

        line.append(label, shown, input, edit, save, cancel, startNew);
        box.append(line, note, help);
        refresh();
        // A sync elsewhere can change the link (forget a gist that is gone, discover one); redraw while
        // the box is on screen, and stop listening once the panel has gone
        // One box listens at a time: a rebuilt panel lets the old one's listener go at once
        this._stopGistLinkListener?.();
        const stopListening = syncManager.onLinkChange(() => {
            if (!box.isConnected) {
                stopListening();
                return;
            }
            refresh();
        });
        this._stopGistLinkListener = stopListening;
        const say = (result) => {
            note.textContent = result?.message || '';
            note.style.color = result?.ok ? '#8c8' : '#e88';
        };
        return { element: box, refresh, say };
    }

    addUtilityButtons(container) {
        const buttonsDiv = document.createElement('div');
        buttonsDiv.className = 'toolasha-utility-buttons';

        // Sync button (at top - most important)
        const syncBtn = document.createElement('button');
        syncBtn.textContent = 'Copy Settings to All Characters';
        syncBtn.className = 'toolasha-utility-button toolasha-sync-button';
        syncBtn.addEventListener('click', () => this.handleSync());

        // The same copy, aimed only at the characters with no marketplace —
        // whose settings are a different configuration on purpose
        const syncIronCowBtn = document.createElement('button');
        syncIronCowBtn.textContent = 'Copy Settings to IC Characters';
        syncIronCowBtn.className = 'toolasha-utility-button toolasha-sync-button toolasha-sync-ironcow-button';
        syncIronCowBtn.title =
            'Copy these settings to the characters Toollennium has seen running an iron cow game mode';
        syncIronCowBtn.addEventListener('click', () => this.handleSyncIronCow());

        // Re-open the first-run setup — the one-shot welcome is easily dismissed
        // (a click outside counts), and this is the recoverable way back to it,
        // on this character or any alt. Offers presets and "copy from another
        // character".
        const setupBtn = document.createElement('button');
        setupBtn.textContent = 'First-time setup';
        setupBtn.className = 'toolasha-utility-button';
        setupBtn.title =
            'Re-open the welcome setup for this character — pick a preset or copy settings from another character';
        setupBtn.addEventListener('click', async () => {
            await whatsNew.promptSetup();
            // A preset picked there leaves an undo snapshot, and the Restore buttons on screen have not seen it
            const buttons = [this.restoreButton, this.presetRestoreButton];
            await Promise.all(buttons.filter(Boolean).map((button) => this._showRestoreIfSnapshot(button)));
        });

        // Reopen the after-update popup — the changelog and the update's new
        // settings — which is one-shot and easily dismissed by a stray click.
        const whatsNewBtn = document.createElement('button');
        whatsNewBtn.textContent = "What's new";
        whatsNewBtn.className = 'toolasha-utility-button';
        whatsNewBtn.title = 'Reopen the latest update notes — the changelog and any new settings';
        whatsNewBtn.addEventListener('click', () => whatsNew.reopen());

        // Fetch Latest Prices button
        const fetchPricesBtn = document.createElement('button');
        fetchPricesBtn.textContent = '🔄 Fetch Latest Prices';
        fetchPricesBtn.className = 'toolasha-utility-button toolasha-fetch-prices-button';
        fetchPricesBtn.addEventListener('click', () => this.handleFetchPrices(fetchPricesBtn));

        // Reset button
        const resetBtn = document.createElement('button');
        resetBtn.textContent = 'Reset to Defaults';
        resetBtn.className = 'toolasha-utility-button';
        resetBtn.addEventListener('click', () => this.handleReset());

        // Export button
        const exportBtn = document.createElement('button');
        exportBtn.textContent = 'Export Settings';
        exportBtn.className = 'toolasha-utility-button';
        exportBtn.addEventListener('click', () => this.handleExport());

        // Full backup: settings are one store of ~17 — the tracked histories
        // (dungeon runs, networth, loot logs, …) were unexportable before this
        const backupBtn = document.createElement('button');
        backupBtn.textContent = '💾 Back Up Everything';
        backupBtn.className = 'toolasha-utility-button';
        backupBtn.title =
            'Saves your settings and all tracked history to a file. With sync set up, the file holds your GitHub ' +
            'token and sync passphrase too: keep it to yourself.';
        backupBtn.addEventListener('click', () => this.handleFullBackup(backupBtn));

        const restoreBackupBtn = document.createElement('button');
        restoreBackupBtn.textContent = '📥 Restore Backup';
        restoreBackupBtn.className = 'toolasha-utility-button';
        restoreBackupBtn.addEventListener('click', () => this.handleFullRestore());

        // Import button
        const importBtn = document.createElement('button');
        importBtn.textContent = 'Import Settings';
        importBtn.className = 'toolasha-utility-button';
        importBtn.addEventListener('click', () => this.handleImport());

        // All Off button
        const allOffBtn = document.createElement('button');
        allOffBtn.textContent = 'All Off';
        allOffBtn.className = 'toolasha-utility-button';
        allOffBtn.addEventListener('click', () => this.handleAllOff(restoreBtn));

        // Restore button (only shown when an All Off snapshot exists)
        const restoreBtn = document.createElement('button');
        restoreBtn.textContent = 'Restore';
        restoreBtn.className = 'toolasha-utility-button';
        restoreBtn.style.display = 'none';
        restoreBtn.addEventListener('click', () => this.handleRestore(restoreBtn));
        this.restoreButton = restoreBtn;

        // Show restore immediately if a snapshot already exists from a prior bulk write
        this._showRestoreIfSnapshot(restoreBtn);

        buttonsDiv.appendChild(syncBtn);
        buttonsDiv.appendChild(syncIronCowBtn);
        buttonsDiv.appendChild(setupBtn);
        buttonsDiv.appendChild(whatsNewBtn);
        buttonsDiv.appendChild(fetchPricesBtn);
        buttonsDiv.appendChild(allOffBtn);
        buttonsDiv.appendChild(restoreBtn);

        // Always here, unlike Restore, which only undoes the last preset or All Off
        const historyBtn = document.createElement('button');
        historyBtn.textContent = 'Settings history';
        historyBtn.className = 'toolasha-utility-button';
        historyBtn.title =
            'Go back to your settings from an earlier day. A copy is kept on this device each day your settings differ';
        historyBtn.addEventListener('click', () => this.openHistory());
        buttonsDiv.appendChild(historyBtn);
        buttonsDiv.appendChild(resetBtn);
        buttonsDiv.appendChild(exportBtn);
        buttonsDiv.appendChild(importBtn);
        buttonsDiv.appendChild(backupBtn);
        buttonsDiv.appendChild(restoreBackupBtn);

        // Explains persistent storage and offers to ask for it, right beside
        // the backup controls it is the automatic cousin of. See its own docs
        // for why this is a notice-then-button instead of the unprompted
        // startup call it replaced.
        this.addPersistenceNotice(buttonsDiv);

        const overlayBtn = document.createElement('button');
        overlayBtn.textContent = 'Overlay';
        overlayBtn.className = 'toolasha-utility-button';
        overlayBtn.addEventListener('click', () => overlayPanel.toggle());
        buttonsDiv.appendChild(overlayBtn);

        const treasureBtn = document.createElement('button');
        treasureBtn.textContent = 'Treasure';
        treasureBtn.className = 'toolasha-utility-button';
        treasureBtn.addEventListener('click', () => treasureTracker.toggle());
        buttonsDiv.appendChild(treasureBtn);

        const pformanceBtn = document.createElement('button');
        pformanceBtn.textContent = 'Performance';
        pformanceBtn.className = 'toolasha-utility-button';
        pformanceBtn.addEventListener('click', () => pformancePanel.toggle());
        buttonsDiv.appendChild(pformanceBtn);

        // Mobile-only: a phone has no Ctrl/Cmd to press, so the palette's
        // hotkey is unreachable there. This tab is the one place Toolasha's
        // own UI is guaranteed to be on screen on a phone (it rides beside the
        // game's own Inventory tab, which is always present), so it is where
        // the palette's one other opener belongs. Desktop keeps the hotkey as
        // the only way in — a second button there would just be a slower
        // version of it sitting in a row of panel toggles.
        if (isMobileMode()) {
            const paletteBtn = document.createElement('button');
            paletteBtn.textContent = 'Command Palette';
            paletteBtn.className = 'toolasha-utility-button';
            paletteBtn.title =
                'Search every panel, overlay row, saved layout and setting by name — the same list Ctrl/Cmd+K ' +
                'opens on desktop, reachable here because a phone has no keyboard to press that with.';
            paletteBtn.addEventListener('click', () => commandPalette.open());
            buttonsDiv.appendChild(paletteBtn);
        }

        this.addOverlayLauncherRecovery(buttonsDiv);
        this.addPaletteNavEntryToggle(buttonsDiv);

        container.appendChild(buttonsDiv);
    }

    /**
     * "Hide/Show the Search sidebar entry" - flips the `commandPaletteNavEntry` setting, which the
     * palette's touch openers watch live. Mobile-only, like the entry itself. Unlike the Overlay
     * entry's device-local flag this is an ordinary synced checkbox (also in the settings list).
     *
     * @param {HTMLElement} buttonsDiv - The utility-button row to add it to
     */
    addPaletteNavEntryToggle(buttonsDiv) {
        if (!isMobileMode()) return;

        const btn = document.createElement('button');
        btn.className = 'toolasha-utility-button';
        if (!config.getSetting('commandPalette')) {
            btn.textContent = 'Search sidebar entry unavailable';
            btn.disabled = true;
            btn.title = 'Turn on the Command palette setting to use this.';
            buttonsDiv.appendChild(btn);
            return;
        }

        const syncLabel = () => {
            const shown = config.getSetting('commandPaletteNavEntry') !== false;
            btn.textContent = shown ? 'Hide the Search sidebar entry' : 'Show the Search sidebar entry';
            btn.setAttribute('aria-pressed', String(shown));
        };
        btn.title = 'Shows or hides the Search entry (opens the command palette) in the left navigation on this phone.';
        btn.addEventListener('click', () => {
            config.setSetting('commandPaletteNavEntry', config.getSetting('commandPaletteNavEntry') === false);
            syncLabel();
        });
        syncLabel();
        buttonsDiv.appendChild(btn);
    }

    /**
     * "Hide/Show the Overlay sidebar entry" — a two-way switch for the phone's sidebar Overlay entry.
     *
     * Mobile-only: the sidebar entry (`overlay-tab-button.js`) only exists in mobile
     * mode, so the control has nothing to recover on desktop.
     *
     * Deliberately not a `settings-schema.js` entry: whether the launcher is
     * hidden is device-local state (`toolasha_local_overlayLauncherHidden`,
     * excluded from sync by `DEVICE_LOCAL_KEY_PREFIXES` in
     * `core/settings-storage.js`) so that a phone which dismissed its launcher
     * and a desktop that never had one do not fight over one synced switch, and
     * a freshly-set-up phone gets its own launcher rather than inheriting
     * whatever the last phone decided. This button reads and clears that flag
     * only through `overlay-tab-button.js`'s own small API
     * (`isLauncherHidden()` / `showLauncher()`) — it never touches the storage
     * key itself, so there is exactly one place that owns that key's shape.
     *
     * A control that only appears once the launcher is already gone is the
     * thing that got this raised in the first place — nobody could find a way
     * back once it was dismissed — so with the flag unset this still shows,
     * just reporting that the button is already up.
     *
     * @param {HTMLElement} buttonsDiv - The utility-button row to add it to
     */
    addOverlayLauncherRecovery(buttonsDiv) {
        if (!isMobileMode()) return;

        const launcherBtn = document.createElement('button');
        launcherBtn.className = 'toolasha-utility-button';

        // The entry only exists while the overlay button and panel are both on; with either off there is
        // nothing to show or hide, so say why instead of offering a switch that does nothing
        if (!config.getSetting('overlayTabButton') || !config.getSetting('overlayPanel')) {
            launcherBtn.textContent = 'Overlay sidebar entry unavailable';
            launcherBtn.disabled = true;
            launcherBtn.title = 'Turn on both the Overlay panel and the Overlay tab button settings to use this.';
            buttonsDiv.appendChild(launcherBtn);
            return;
        }

        // A plain on/off switch: the sidebar entry is small, but a player who never uses the overlay
        // should be able to take it off their phone's navigation, and put it back the same way
        let hidden = false;
        const syncLabel = async () => {
            try {
                hidden = await overlayTabButton.readLauncherHidden();
            } catch (error) {
                console.error('[SettingsUI] Checking the overlay launcher flag failed:', error);
                hidden = false;
            }
            launcherBtn.textContent = hidden ? 'Show the Overlay sidebar entry' : 'Hide the Overlay sidebar entry';
            launcherBtn.setAttribute('aria-pressed', String(!hidden));
        };

        launcherBtn.title =
            'Shows or hides the ⧉ Overlay entry in the left navigation on this phone. ' +
            'Device-local — each phone remembers this on its own, separately from any synced setting.';
        launcherBtn.addEventListener('click', async () => {
            // The flag and the sidebar change at once; only the save is debounced (seconds). Relabel now,
            // not after the save, or a second press inside that window would repeat the first
            let pending;
            try {
                pending = overlayTabButton.setLauncherHidden(!hidden);
            } catch (error) {
                console.error('[SettingsUI] Changing the overlay launcher flag failed:', error);
            }
            await syncLabel();
            try {
                await pending;
            } catch (error) {
                console.error('[SettingsUI] Saving the overlay launcher flag failed:', error);
            }
        });

        syncLabel();
        buttonsDiv.appendChild(launcherBtn);
    }

    /**
     * A one-off notice explaining `navigator.storage.persist()` and offering
     * a button to ask for it, next to the backup controls.
     *
     * This replaces an unprompted call the same request used to make at every
     * startup (`storage-persistence.js`) — silent on Chrome, but a visible
     * permission doorhanger with no explanation on Firefox, and one that came
     * back every day on a refusal. Asking is now only reachable from here, on
     * a click, after the player has read why.
     *
     * Hidden entirely when there is nothing to ask about: no
     * `navigator.storage` API at all, storage already persisted, or the
     * player already dismissed this notice on this device
     * (`storagePersistence.isNoticeDismissed()`, a device-local flag that is
     * never synced — see its own docs). No background retry, ever; the button
     * stays available here for anyone who changes their mind, but nothing
     * asks the browser on its own again.
     *
     * @param {HTMLElement} container - The utility-button row to add it to
     */
    addPersistenceNotice(container) {
        (async () => {
            try {
                if (!storagePersistence.hasPersistenceApi()) return;
                if (await storagePersistence.isPersisted()) return;
                if (await storagePersistence.isNoticeDismissed()) return;

                const notice = document.createElement('div');
                notice.className = 'toolasha-persistence-notice';

                const text = document.createElement('p');
                text.textContent =
                    'On 2026-09-17, a browser crash that had nothing to do with Toollennium made Chrome discard this ' +
                    "site's entire saved data and recreate it empty — every character's settings and history, " +
                    "gone in the same moment. Persistent storage can't stop a crash or corruption, but it does " +
                    "exempt this site from the browser's least-recently-used cleanup, which is the more likely " +
                    'way data quietly disappears — no crash needed, just the browser deciding this site has gone ' +
                    'unused for a while.';
                notice.appendChild(text);

                const grantBtn = document.createElement('button');
                grantBtn.textContent = 'Ask the browser to persist storage';
                grantBtn.className = 'toolasha-utility-button';
                grantBtn.addEventListener('click', async () => {
                    grantBtn.disabled = true;
                    try {
                        await storagePersistence.requestPersistence();
                    } catch (error) {
                        console.error('[SettingsUI] Requesting persistent storage failed:', error);
                    }
                    if (await storagePersistence.isPersisted()) {
                        notice.remove();
                    } else {
                        grantBtn.disabled = false;
                    }
                });
                notice.appendChild(grantBtn);

                const dismissBtn = document.createElement('button');
                dismissBtn.textContent = 'Not now';
                dismissBtn.className = 'toolasha-utility-button';
                dismissBtn.title = "Dismisses this notice on this device. Toollennium won't ask again on its own.";
                dismissBtn.addEventListener('click', async () => {
                    try {
                        await storagePersistence.dismissNotice();
                    } catch (error) {
                        console.error('[SettingsUI] Dismissing the persistence notice failed:', error);
                    }
                    notice.remove();
                });
                notice.appendChild(dismissBtn);

                container.appendChild(notice);
            } catch (error) {
                console.error('[SettingsUI] Could not set up the persistent-storage notice:', error);
            }
        })();
    }

    /**
     * Add refresh notice
     * @param {HTMLElement} container - Container element
     */
    addRefreshNotice(container) {
        const notice = document.createElement('div');
        notice.className = 'toolasha-refresh-notice';

        // "Some settings require a refresh" was true of a handful and read as
        // true of all of them, which taught people to reload after every click.
        // The schema now marks the ones that mean it, so the notice can point
        // at them and promise the rest are live.
        const count = refreshRequiredIds().length;
        notice.textContent = count
            ? `Everything applies straight away except the ${count} settings tagged "applies after refresh" — those gate a feature ` +
              'at startup and need a page refresh.'
            : 'Every setting applies straight away — no refresh needed.';

        container.appendChild(notice);
    }

    /**
     * Setup tab switching functionality
     * @param {HTMLElement} tabButton - Toolasha tab button
     * @param {HTMLElement} tabPanel - Toolasha tab panel
     * @param {HTMLElement[]} existingTabs - Existing tab buttons
     * @param {HTMLElement} tabPanelsContainer - Tab panels container
     */
    setupTabSwitching(tabButton, tabPanel, existingTabs, tabPanelsContainer) {
        const switchToTab = (targetButton, targetPanel) => {
            // Hide all panels
            const allPanels = tabPanelsContainer.querySelectorAll('[class*="TabPanel_tabPanel"]');
            allPanels.forEach((panel) => {
                panel.style.display = 'none';
                panel.classList.add('TabPanel_hidden__26UM3');
            });

            // Deactivate only the buttons in this tab's own tab list. The game
            // renders several independent MUI tab bars at once (chat channels,
            // the top-right panel, the actions panel, ...); a document-wide
            // query here deselects all of them, but only this settings panel's
            // target gets re-selected below. Those other tab bars are
            // React-controlled and their React state never changed, so React
            // never repaints the class back in — the tab stays visibly
            // unselected until something unrelated remounts it. Deriving the
            // list from the target button's own tablist (rather than unioning
            // `existingTabs` with `tabButton`) also covers a tab the game adds
            // to this settings panel later, after this closure was created.
            const tabList = targetButton.closest('[role="tablist"]') || targetButton.parentElement;
            const allButtons = tabList.querySelectorAll('button[role="tab"]');
            allButtons.forEach((btn) => {
                btn.setAttribute('aria-selected', 'false');
                btn.setAttribute('tabindex', '-1');
                btn.classList.remove('Mui-selected');
            });

            // Activate target
            targetButton.setAttribute('aria-selected', 'true');
            targetButton.setAttribute('tabindex', '0');
            targetButton.classList.add('Mui-selected');
            targetPanel.style.display = 'block';
            targetPanel.classList.remove('TabPanel_hidden__26UM3');

            // Update title
            const titleEl = document.querySelector('[class*="SettingsPanel_title"]');
            if (titleEl) {
                if (targetButton.id === 'toolasha-settings-tab') {
                    const ver = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window).Toolasha?.version || '';
                    titleEl.textContent = `⚙️ Toollennium ${ver ? `v${ver} ` : ''}Settings (refresh to apply)`;
                } else {
                    titleEl.textContent = 'Settings';
                }
            }
        };

        // Click handler for Toolasha tab
        tabButton.addEventListener('click', () => {
            switchToTab(tabButton, tabPanel);
        });

        // Click handlers for existing tabs
        existingTabs.forEach((existingTab, index) => {
            existingTab.addEventListener('click', () => {
                const correspondingPanel = tabPanelsContainer.children[index];
                if (correspondingPanel) {
                    switchToTab(existingTab, correspondingPanel);
                }
            });
        });
    }

    /**
     * Whose settings a change belongs to, captured before its first await.
     * @returns {string|null} The character id in session
     * @private
     */
    _settingsOwner() {
        return dataManager.getCurrentCharacterId?.() ?? null;
    }

    /**
     * Whether the character a change was made for is still the one in session. Checked after every await
     * before the change reaches config, whose map by then may be the next character's.
     * @param {string|null} owner - From `_settingsOwner`
     * @returns {boolean} True when it is
     * @private
     */
    _isSettingsOwner(owner) {
        return this._settingsOwner() === owner;
    }

    /**
     * Handle setting change
     * @param {Event} event - Change event
     */
    async handleSettingChange(event) {
        let input = event.target;
        if (!input.id) return;

        // Typed hex box: validate, then route through the color picker so the normal color path saves it
        if (input.classList.contains('toolasha-color-text-input')) {
            const picker = document.getElementById(input.id.replace(/_text$/, ''));
            if (!picker) return;
            // A locked color must not show a typed value that was never saved
            if (ironCowMode.isEnabled() && IRON_COW_SETTINGS.has(picker.id)) {
                input.value = picker.value;
                return;
            }
            const normalized = normalizeHexColor(input.value);
            if (!normalized) {
                input.value = picker.value;
                return;
            }
            picker.value = normalized;
            input = picker;
        }

        let settingId = input.id;

        // Block changes to locked settings while Iron Cow mode is active
        if (ironCowMode.isEnabled() && IRON_COW_SETTINGS.has(settingId)) return;
        const settingEl = input.closest('.toolasha-setting');
        const type = settingEl?.dataset.type || 'checkbox';
        const isCheckboxType = type === 'checkbox' || type === 'checkboxWithButton';

        // Handle enhanceGear compound inputs
        if (type === 'enhanceGear') {
            // The real setting ID is on the container element
            settingId = settingEl?.dataset.settingId;
            if (!settingId) return;

            const enabledEl = document.getElementById(`${settingId}_enabled`);
            const tierEl = document.getElementById(`${settingId}_tier`);
            const levelEl = document.getElementById(`${settingId}_level`);

            // Built in the schema's key order, and `tier` only when the row has
            // a tier select with a named choice (Enchanted gloves are ''): the "Changed only" filter compares this object to
            // the schema default by JSON text, and a `tier: ''` a tierless
            // row's default never had would flag the row as changed forever
            const value = { enabled: enabledEl?.checked ?? true };
            if (tierEl?.value) value.tier = tierEl.value;
            // The box's min and max do not bind a typed value, and an emptied box is not a choice of +0
            const typedLevel = parseInt(levelEl?.value, 10);
            const keptLevel = this.currentSettings[settingId]?.value?.level ?? 0;
            value.level = clampToInputRange(
                Number.isFinite(typedLevel) ? typedLevel : keptLevel,
                levelEl?.min,
                levelEl?.max
            );
            if (levelEl) levelEl.value = String(value.level);

            // Update disabled state on sub-inputs
            const container = enabledEl?.parentElement;
            const checkedMeansAuto = container?.dataset.checkedMeansAuto === 'true';
            const inputsDisabled = checkedMeansAuto ? value.enabled : !value.enabled;
            const style = inputsDisabled ? 'opacity:0.4; pointer-events:none;' : '';
            if (tierEl)
                tierEl.style.cssText =
                    tierEl.style.cssText.replace(/opacity:[^;]*;?\s*pointer-events:[^;]*;?/g, '') + style;
            if (levelEl)
                levelEl.style.cssText =
                    levelEl.style.cssText.replace(/opacity:[^;]*;?\s*pointer-events:[^;]*;?/g, '') + style;

            const gearOwner = this._settingsOwner();
            const gearMark = this._typedMark(settingId);
            await settingsStorage.setSetting(settingId, value, ...gearMark);
            if (!this._isSettingsOwner(gearOwner)) return;
            if (!this.currentSettings[settingId]) this.currentSettings[settingId] = {};
            this.currentSettings[settingId].value = value;
            this.config.setSettingValue(settingId, value, ...gearMark);
            this.updateEnhanceSimSummary();
            return;
        }

        let value;

        // Get value based on type
        if (isCheckboxType) {
            value = input.checked;
        } else if (type === 'number' && input.dataset.shorthand === 'true') {
            const parsed = parseShorthandAmount(input.value);
            if (parsed === null) {
                // Refuse it: the stored value stays, and the box says why
                input.classList.add('toolasha-input-invalid');
                input.style.borderColor = '#e05252';
                input.title = 'Use digits or K/M/B, e.g. 3m';
                return;
            }
            const def = this.findSettingDef(settingId);
            value = parsed;
            if (def?.min !== undefined) value = Math.max(def.min, value);
            if (def?.max !== undefined) value = Math.min(def.max, value);
            input.classList.remove('toolasha-input-invalid');
            input.style.borderColor = '';
            input.title = `Digits or K/M/B, e.g. 3m (saved as ${value.toLocaleString('en-US')})`;
            input.value = shorthandDisplay(value);
        } else if (type === 'number' || type === 'slider') {
            const typed = parseFloat(input.value);
            if (!Number.isFinite(typed)) {
                // A cleared box, a lone "-" or a half-typed "1e" reads back as '' (or NaN). Saving that as 0
                // switched off any rule whose 0 means off, so keep the stored value and show it again
                const kept = this.currentSettings[settingId]?.value ?? this.config.getSettingValue?.(settingId);
                if (kept !== undefined && kept !== null && kept !== '') input.value = String(kept);
                return;
            }
            value = typed;
            if (type === 'number') {
                // Typed values bypass the input's min/max attributes, so enforce them here and
                // show the user the value that was actually saved.
                value = clampToInputRange(value, input.min, input.max);
                input.value = String(value);
            }
            // Update the slider value display if it's a slider
            if (type === 'slider') {
                const valueDisplay = document.getElementById(`${settingId}_value`);
                if (valueDisplay) {
                    valueDisplay.textContent = value;
                }
            }
        } else if (type === 'color') {
            value = input.value;
            // Update the text display
            const textInput = document.getElementById(`${settingId}_text`);
            if (textInput) {
                textInput.value = value;
            }
        } else {
            value = input.value;
        }

        // Save to storage
        const owner = this._settingsOwner();
        const mark = this._typedMark(settingId);
        await settingsStorage.setSetting(settingId, value, ...mark);
        // The character changed while that saved: storage refused the write for that reason, and config now holds
        // (or is about to load) the arriving character's map, so writing the edit there would change a setting
        // that character never touched. The panel is redrawn for the arriving character.
        if (!this._isSettingsOwner(owner)) return;

        // Update local cache immediately
        if (!this.currentSettings[settingId]) {
            this.currentSettings[settingId] = {};
        }
        if (isCheckboxType) {
            this.currentSettings[settingId].isTrue = value;
        } else {
            this.currentSettings[settingId].value = value;
        }

        // Update config module (for backward compatibility)
        if (isCheckboxType) {
            this.config.setSetting(settingId, value, ...mark);
        } else {
            this.config.setSettingValue(settingId, value, ...mark);
        }

        // Apply color settings immediately if this is a color setting
        if (type === 'color') {
            this.config.applyColorSettings();
        }

        // Update disabled state for dependent settings. A select can be a parent
        // too — the merged listing-age and value-badge rows both have children
        // that are pointless while the parent sits on its off value
        this.applyDisabledByState();

        if (isCheckboxType) {
            // Auto-detect and the Pro switch decide what the bench inputs show
            if (settingId === 'enhanceSim_autoDetect' || settingId === 'enhanceSim_proCustom') {
                this.restoreEnhanceSimSavedValues();
                this._showEnhanceSimValues();
                this.updateEnhanceSimSummary();
            }
        }

        // Update enhancement sim summary if any enhance setting changed
        if (settingId.startsWith('enhanceSim_')) {
            this.updateEnhanceSimSummary();
        }
    }

    /**
     * Populate enhancement sim gear inputs with auto-detected values from character data.
     * Saves current values first so they can be restored when toggling off.
     */
    populateEnhanceSimFromDetection() {
        const detected = getDetectedGearSettings();
        if (!detected) return;

        // Save current input values before overwriting
        this._enhanceSimSavedValues = {};

        for (const [settingId, value] of Object.entries(detected)) {
            if (value && typeof value === 'object' && 'enabled' in value) {
                // Compound gear setting
                const enabledEl = document.getElementById(`${settingId}_enabled`);
                const tierEl = document.getElementById(`${settingId}_tier`);
                const levelEl = document.getElementById(`${settingId}_level`);

                // Save current state
                this._enhanceSimSavedValues[settingId] = {
                    enabled: enabledEl?.checked ?? true,
                    tier: tierEl?.value || '',
                    level: levelEl?.value || '0',
                };

                // Apply detected values
                if (enabledEl) enabledEl.checked = value.enabled;
                setGearTier(tierEl, value.tier);
                if (levelEl) levelEl.value = value.level;
            } else {
                // Simple setting (checkbox or value)
                const el = document.getElementById(settingId);
                if (!el) continue;

                if (typeof value === 'boolean') {
                    this._enhanceSimSavedValues[settingId] = el.checked;
                    el.checked = value;
                } else {
                    this._enhanceSimSavedValues[settingId] = el.value;
                    el.value = value;
                }
            }
        }
    }

    /**
     * Restore previously saved enhancement sim values when auto-detect is toggled off.
     */
    restoreEnhanceSimSavedValues() {
        if (!this._enhanceSimSavedValues) return;

        for (const [settingId, saved] of Object.entries(this._enhanceSimSavedValues)) {
            if (saved && typeof saved === 'object' && 'enabled' in saved) {
                // Compound gear setting
                const enabledEl = document.getElementById(`${settingId}_enabled`);
                const tierEl = document.getElementById(`${settingId}_tier`);
                const levelEl = document.getElementById(`${settingId}_level`);

                if (enabledEl) enabledEl.checked = saved.enabled;
                if (tierEl) tierEl.value = saved.tier;
                if (levelEl) levelEl.value = saved.level;
            } else if (typeof saved === 'boolean') {
                const el = document.getElementById(settingId);
                if (el) el.checked = saved;
            } else {
                const el = document.getElementById(settingId);
                if (el) el.value = saved;
            }
        }

        this._enhanceSimSavedValues = null;
    }

    /**
     * Build HTML for the enhancement sim computed stats summary.
     * @returns {string} HTML string
     */
    buildEnhanceSimSummaryHTML() {
        try {
            const params = getEnhancingParams();
            const fmt = (v) => (typeof v === 'number' ? v.toFixed(2).replace(/\.?0+$/, '') : v);
            return `
                <span style="color:var(--color-text-dark-mode, #e7e7e7); font-weight:bold;">${
                    this.config.settingsMap.enhanceSim_proCustom?.isTrue
                        ? 'Your computed stats (not Pro rates)'
                        : 'Computed Stats'
                }</span><br>
                Effective Level: <span style="color:#e0e0e0;">${fmt(params.enhancingLevel)}</span> &nbsp;|&nbsp;
                Tool Success: <span style="color:#e0e0e0;">${fmt(params.toolBonus)}%</span> &nbsp;|&nbsp;
                Speed: <span style="color:#e0e0e0;">${fmt(params.speedBonus)}%</span><br>
                Drink Conc: <span style="color:#e0e0e0;">${fmt((params.guzzlingBonus - 1) * 100)}%</span> &nbsp;|&nbsp;
                Rare Find: <span style="color:#e0e0e0;">${fmt(params.rareFindBonus)}%</span> &nbsp;|&nbsp;
                Experience: <span style="color:#e0e0e0;">${fmt(params.experienceBonus)}%</span>
            `;
        } catch {
            return '<span style="color:#666;">Stats unavailable (game data not loaded)</span>';
        }
    }

    /**
     * Update the enhancement sim stats summary in place.
     */
    updateEnhanceSimSummary() {
        const el = document.getElementById('enhanceSim-stats-summary');
        if (el) {
            el.innerHTML = this.buildEnhanceSimSummaryHTML();
        }
    }

    /**
     * The characters this one could copy settings to.
     * @returns {Promise<Array<{id: string, name: string}>>}
     */
    async _otherKnownCharacters() {
        const knownCharacters = await this.config.getKnownCharacters();
        const currentId = this._currentCharacterId();
        return knownCharacters.filter((c) => c.id !== currentId);
    }

    /**
     * @returns {string} The character being played, as a string id
     */
    _currentCharacterId() {
        return String(dataManager.getCurrentCharacterId() || '');
    }

    /**
     * Handle sync settings to all characters
     */
    async handleSync() {
        const others = await this._otherKnownCharacters();

        if (others.length === 0) {
            alert('You only have one character. Settings are already saved for this character.');
            return;
        }

        this._openCopySettingsDialog({
            title: 'Copy Settings To',
            characters: others,
            describe: (count) => `Settings copied to ${count} character${count !== 1 ? 's' : ''}!`,
        });
    }

    /**
     * Copy this character's settings to the iron cows only.
     *
     * Same mechanics as the all-characters copy — same dialog, same per-character
     * checkboxes, the same whole-settings-map write — narrowed to the ids whose
     * *recorded* game mode says iron cow. A character whose mode was never
     * recorded is skipped and named rather than guessed at. The copy never moves
     * Iron Cow Mode itself, and where either side has it on, the target keeps its
     * own values for the settings the mode holds off.
     */
    async handleSyncIronCow() {
        const others = await this._otherKnownCharacters();
        const modes = await getCharacterGameModes();
        const { targets, unknown } = selectIronCowTargets(others, modes, this._currentCharacterId());

        if (targets.length === 0) {
            const names = unknown.map(characterLabel).join(', ');
            alert(
                unknown.length
                    ? 'No character is known to be an iron cow yet.\n\n' +
                          `Toollennium records a character's game mode when you play it, and has not seen ${names}. ` +
                          'Log in on each one once and try again.'
                    : 'No iron cow characters on this account.'
            );
            return;
        }

        this._openCopySettingsDialog({
            title: 'Copy Settings To Iron Cows',
            characters: targets,
            note: unknown.length
                ? `Skipped, game mode not recorded yet: ${unknown.map(characterLabel).join(', ')}`
                : '',
            describe: (count) => describeIronCowCopy(count, unknown),
        });
    }

    /**
     * A row's "remove from this list" control: the first press asks, a second press on "Remove?" removes.
     *
     * Only the roster entry goes (see `settingsStorage.removeKnownCharacter`); the character's saved settings
     * stay, and it is listed again the next time it is played. The press is kept off the row's `<label>`, which
     * would otherwise tick the checkbox.
     *
     * @param {{id: string, name: string}} char - The character on the row
     * @param {HTMLElement} row - The row, removed once the entry is
     * @returns {HTMLButtonElement}
     */
    _removeCharacterButton(char, row) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.removeCharacter = char.id;
        button.textContent = '×';
        button.title =
            'Remove from this list (for a character that no longer exists). Its saved settings are kept, ' +
            'and it comes back the next time you play it.';
        button.style.cssText =
            'margin-left:auto;background:transparent;border:none;color:#888;font-size:12px;cursor:pointer;padding:0 4px;';
        let armed = false;
        let busy = false;
        button.addEventListener('click', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (busy) return;
            if (!armed) {
                armed = true;
                button.textContent = 'Remove?';
                button.style.color = '#ff8a80';
                return;
            }
            busy = true;
            const removed = await this.config.removeKnownCharacter(char.id);
            busy = false;
            if (removed) {
                row.remove();
                return;
            }
            armed = false;
            button.textContent = 'Not removed';
            button.style.color = '#888';
            button.title =
                'This character could not be removed (it is the one being played, or the list could not be saved).';
        });
        return button;
    }

    /**
     * The pick-your-characters dialog both copy buttons share.
     *
     * @param {Object} options - What to draw
     * @param {string} options.title - Dialog heading
     * @param {Array<{id: string, name: string}>} options.characters - Offered as checkboxes, all pre-ticked
     * @param {string} [options.note] - A line under the list, for what was left out
     * @param {Function} options.describe - Given the copied count, the message to show
     */
    _openCopySettingsDialog({ title: titleText, characters, note = '', describe }) {
        // Build a small modal with checkboxes for each character
        const overlay = document.createElement('div');
        overlay.style.cssText = `position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:${PANEL_Z_CAP + 1};display:flex;align-items:center;justify-content:center;`;

        const dialog = document.createElement('div');
        dialog.className = 'toolasha-copy-settings-dialog';
        dialog.style.cssText = `background:rgb(19, 20, 25);border:1px solid var(--color-divider, #323450);border-radius:var(--radius-sm, 0.25rem);box-shadow:0 4px 12px rgba(0,0,0,0.4);padding:20px;min-width:280px;font-family:'Segoe UI',sans-serif;color:#e0e0e0;`;

        const title = document.createElement('div');
        title.style.cssText = `font-size:14px;font-weight:700;color:var(--color-text-dark-mode, #e7e7e7);margin-bottom:12px;`;
        title.textContent = titleText;
        dialog.appendChild(title);

        const checkboxes = characters.map((char) => {
            const row = document.createElement('label');
            row.style.cssText = `display:flex;align-items:center;gap:8px;padding:6px 0;cursor:pointer;`;
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = true;
            cb.value = char.id;
            const nameSpan = document.createElement('span');
            nameSpan.textContent = characterLabel(char);
            row.appendChild(cb);
            row.appendChild(nameSpan);
            row.appendChild(this._removeCharacterButton(char, row));
            dialog.appendChild(row);
            return cb;
        });

        if (note) {
            const noteEl = document.createElement('div');
            noteEl.className = 'toolasha-copy-settings-note';
            noteEl.style.cssText = 'font-size:11px;color:#aaa;margin-top:8px;line-height:1.4;max-width:320px;';
            noteEl.textContent = note;
            dialog.appendChild(noteEl);
        }

        const btnRow = document.createElement('div');
        btnRow.style.cssText = `display:flex;gap:8px;margin-top:16px;justify-content:flex-end;`;

        const cancelBtn = document.createElement('button');
        cancelBtn.textContent = 'Cancel';
        cancelBtn.style.cssText = `padding:6px 14px;border:1px solid #555;background:transparent;color:#aaa;border-radius:4px;cursor:pointer;`;

        const copyBtn = document.createElement('button');
        copyBtn.textContent = 'Copy Settings';
        copyBtn.style.cssText = `padding:6px 14px;background:var(--color-primary, #4357af);border:none;color:#fff;border-radius:4px;cursor:pointer;font-weight:600;`;

        btnRow.appendChild(cancelBtn);
        btnRow.appendChild(copyBtn);
        dialog.appendChild(btnRow);
        overlay.appendChild(dialog);
        markToolashaSurface(overlay, 'modal');
        document.body.appendChild(overlay);

        const close = () => overlay.remove();
        cancelBtn.addEventListener('click', close);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) close();
        });

        copyBtn.addEventListener('click', async () => {
            // A row taken off the list is no longer a target, whatever its box said
            const selected = checkboxes.filter((cb) => cb.isConnected && cb.checked).map((cb) => cb.value);
            if (selected.length === 0) {
                close();
                return;
            }
            close();
            const names = new Map(characters.map((char) => [String(char.id), characterLabel(char)]));
            const result = await this.config.syncSettingsToAllCharacters(selected, IRON_COW_SETTINGS, {
                goOnWithout: (ids) =>
                    this._goOnWithoutCopy(
                        'Copy anyway',
                        ids.map((id) => names.get(id) ?? id)
                    ),
            });
            if (result.cancelled) return;
            if (result.success) {
                alert(describe(result.count));
            } else {
                alert(`Failed to copy settings: ${result.error || 'Unknown error'}`);
            }
        });

        return overlay;
    }

    /**
     * Handle fetch latest prices
     * @param {HTMLElement} button - Button element for state updates
     */
    async handleFetchPrices(button) {
        // Disable button and show loading state
        const originalText = button.textContent;
        button.disabled = true;
        button.textContent = '⏳ Fetching...';

        try {
            // Clear cache and fetch fresh data
            const result = await marketAPI.clearCacheAndRefetch();

            if (result) {
                // Success - clear listing price display cache to force re-render
                document.querySelectorAll('.mwi-listing-prices-set').forEach((table) => {
                    table.classList.remove('mwi-listing-prices-set');
                });

                // Show success state
                button.textContent = '✅ Updated!';
                button.style.backgroundColor = '#00ff00';
                button.style.color = '#000';

                // Reset button after 2 seconds
                this.timerRegistry.scheduleTimeout(() => {
                    button.textContent = originalText;
                    button.style.backgroundColor = '';
                    button.style.color = '';
                    button.disabled = false;
                }, 2000);
            } else {
                // Failed - show error state; a 403/429 cooldown says when a retry is allowed
                const retryAt = (await marketAPI.getRateLimitRetryAt?.()) || 0;
                button.textContent = retryAt
                    ? `⏳ Rate-limited, retry after ${new Date(retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                    : '❌ Failed';
                button.style.backgroundColor = '#ff0000';

                // Reset button after 3 seconds
                this.timerRegistry.scheduleTimeout(() => {
                    button.textContent = originalText;
                    button.style.backgroundColor = '';
                    button.disabled = false;
                }, 3000);
            }
        } catch (error) {
            console.error('[SettingsUI] Fetch prices failed:', error);

            // Show error state
            button.textContent = '❌ Error';
            button.style.backgroundColor = '#ff0000';

            // Reset button after 3 seconds
            this.timerRegistry.scheduleTimeout(() => {
                button.textContent = originalText;
                button.style.backgroundColor = '';
                button.disabled = false;
            }, 3000);
        }
    }

    /**
     * Handle reset to defaults.
     *
     * The reset writes the whole map with SAVE_ALL_KEYS, which by design covers
     * the device-wide settings too — so pressing this on one character wipes the
     * GitHub token, the color palette, the number format, the quiet-hours
     * clock, the simulator thread limit, the update-check schedule and the
     * character-select status for *every* character on this browser, not just this one. That is
     * the intended behaviour (a token the panel shows as blank must actually be
     * blank), but it is not what "reset my settings" sounds like, so the dialog
     * has to say what goes rather than ask whether the player is sure.
     */
    async handleReset() {
        // Counted from the schema rather than written into the sentence, so a
        // swatch added later does not quietly make the warning a lie — and
        // counted against what was actually picked, not what could be. Naming
        // every shareable swatch told a player with a stock palette they were
        // about to lose 28 customised colors, none of which existed.
        const colorIds = settingsStorage.sharedSettingIds().filter((id) => id.startsWith('color_'));
        const changedColors = colorIds.filter((id) => {
            const stored = this.config.getSetting(id);
            const fallback = this.findSettingDef(id)?.default;
            // A picker always hands back lowercase, so a schema default written
            // #FFFFFF must not read as a change from the #ffffff on screen
            return String(stored).toLowerCase() !== String(fallback).toLowerCase();
        }).length;
        const colorPhrase =
            changedColors === 0
                ? 'the shared colors'
                : `the ${changedColors} color${changedColors === 1 ? '' : 's'} you have customized`;
        const owner = this._settingsOwner();
        const answer = await askChoice({
            title: 'Reset all settings',
            message:
                'Every setting on this character goes back to its default.\n\n' +
                'Some settings are shared by every character on this device, and resetting clears them for all ' +
                `of them: your cross-device sync setup (GitHub token and passphrase), ${colorPhrase}, the ` +
                'number format, your quiet hours, the simulator thread limit, the update check, and the activity ' +
                'status on character select. Your other characters keep their own settings for everything else.\n\n' +
                'Settings history keeps a copy from just before, without the token and passphrase, which cannot be ' +
                'brought back.',
            choices: [
                { value: 'reset', label: 'Reset everything', tone: 'danger' },
                { value: null, label: 'Cancel' },
            ],
        });
        if (answer !== 'reset') return;
        const before = await this._keepBefore('reset', 'Reset anyway', owner);
        if (!before) return;

        await settingsStorage.resetToDefaults();
        await this.config.resetToDefaults();
        await settingsHistory.commitBefore(owner, before.token);

        alert('Settings reset to defaults. Please refresh the page.');
        window.location.reload();
    }

    /**
     * Handle export settings
     */
    async handleExport() {
        const json = await settingsStorage.exportSettings();

        // Create download
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `toolasha-settings-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
    }

    /**
     * Handle import settings
     */
    async handleImport() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json';

        input.addEventListener('change', async (e) => {
            const file = e.target.files[0];
            if (!file) return;

            try {
                const owner = this._settingsOwner();
                const text = await file.text();
                if (!this._isSettingsOwner(owner)) return;
                let before = null;
                const result = await settingsStorage.importSettings(text, {
                    // Only for a file that will be imported: a refused one must not replace the last copy kept here
                    beforeWrite: async () => {
                        before = await this._keepBefore('import', 'Import anyway', owner);
                        return before !== null;
                    },
                });
                if (result?.cancelled) return;
                // Settings a file from an older version lacks were not removed by another script
                if (result && !result.unreadable) {
                    await settingsHistory.commitBefore(owner, before?.token ?? null, { replaced: true });
                }

                if (result?.unreadable) {
                    alert(
                        'Failed to import settings: the settings saved on this device could not be read. ' +
                            'Some settings may already have been imported. Reload the page and try again.'
                    );
                } else if (result) {
                    const msg =
                        `Settings imported successfully (${result.imported} keys imported` +
                        (result.skipped > 0 ? `, ${result.skipped} skipped from other characters` : '') +
                        '). Please refresh the page.' +
                        (result.ignoredCredentials
                            ? ' The GitHub token and passphrase in the file were ignored.'
                            : '') +
                        (result.keptSync ? ' Sync settings were left as they are.' : '');
                    alert(msg);
                    window.location.reload();
                } else {
                    alert('Failed to import settings. Please check the file format.');
                }
            } catch (error) {
                console.error('[Toolasha Settings] Import error:', error);
                alert('Failed to import settings.');
            }
        });

        input.click();
    }

    /**
     * Handle All Off — snapshots all checkbox values then sets them all to false.
     * @param {HTMLElement} [restoreBtn]
     */
    async handleAllOff(restoreBtn = this.restoreButton) {
        const owner = captureBulkOwner();
        let snapshot;
        try {
            snapshot = await saveBulkSnapshot(owner);
        } catch (error) {
            console.error('[SettingsUI] All Off: saving the undo snapshot failed:', error);
            if (isBulkOwnerCurrent(owner)) {
                alert(
                    'All Off was not applied: the undo copy of your switches could not be read or saved. ' +
                        'Reload the page and try again.'
                );
            }
            return;
        }
        // The character may have changed while the snapshot saved; its switches are not ours to turn off
        if (!isBulkOwnerCurrent(owner)) return;

        const autoDetected = this._enhanceSimAutoDetectOn();
        const off = {};
        for (const id of Object.keys(snapshot)) off[id] = false;
        writeCheckboxValues(off);
        for (const id of Object.keys(off)) {
            if (this.currentSettings[id]) this.currentSettings[id].isTrue = false;
        }

        this._reapplyModes();
        this._refreshModeChips();
        this._followEnhanceSimAutoDetect(autoDetected);
        this.applyDisabledByState();
        this.applySettingsFilter();
        this._setRestoreVisible(true, restoreBtn);
        await recordBulkAfter(owner);
    }

    /**
     * Handle Restore — puts back the values from before the last bulk write,
     * whether that was All Off or a preset.
     * @param {HTMLElement} [restoreBtn]
     */
    async handleRestore(restoreBtn = this.restoreButton) {
        const owner = captureBulkOwner();
        const snapshot = await loadBulkSnapshot(owner);
        if (!snapshot || !isBulkOwnerCurrent(owner)) return;

        const autoDetected = this._enhanceSimAutoDetectOn();
        writeCheckboxValues(snapshot);
        for (const [id, value] of Object.entries(snapshot)) {
            if (this.currentSettings[id]) this.currentSettings[id].isTrue = value;
        }
        await clearBulkSnapshot(owner);

        this._reapplyModes();
        // Restore undoes the last bulk write, which never included a mode
        this._refreshModeChips();
        this._followEnhanceSimAutoDetect(autoDetected);
        this.applyDisabledByState();
        this.applySettingsFilter();
        this._setRestoreVisible(false, restoreBtn);
    }

    /**
     * Open Settings history.
     * @param {number} [copyAt] - Go straight to the copy taken at this moment
     * @returns {Promise<void>}
     */
    openHistory(copyAt) {
        return openSettingsHistory({ copyAt, onReturned: (result) => this._afterHistoryReturn(result) });
    }

    /**
     * Settings were put back from a copy: re-force the modes, bring an open panel in step, and say what needs a reload.
     * @param {{changes: Array<{id: string, label: string}>, stored: boolean, moment: string, wasAutoDetect: boolean}} result
     */
    _afterHistoryReturn({ changes, stored, moment, wasAutoDetect }) {
        this._reapplyModes();
        this.config.applyColorSettings?.();
        this.currentSettings = this.snapshotSettings();
        this._refreshModeChips();
        this._followEnhanceSimAutoDetect(wasAutoDetect, () => {
            for (const { id } of changes) this._redrawSettingInput(id);
        });
        this.applyDisabledByState();
        this.applySettingsFilter();

        if (!stored) {
            showToast(
                `Not all of the settings from ${moment} could be saved. They are on now, but a reload may bring back ` +
                    'the ones from before. The copy is still in Settings history; free some disk space and try again.',
                { kind: 'error', duration: 0 }
            );
            return;
        }
        const refresh = new Set(refreshRequiredIds());
        const waiting = changes.filter(({ id }) => refresh.has(id)).map(({ label }) => label);
        const said = `Put back ${changes.length} setting${changes.length === 1 ? '' : 's'} from ${moment}.`;
        if (waiting.length === 0) {
            showToast(said);
            return;
        }
        const more = waiting.length > 3 ? ` and ${waiting.length - 3} more` : '';
        const names = `${waiting.slice(0, 3).join(', ')}${more}`;
        showToast(`${said} Reload the page for all of them to take effect: ${names}.`, {
            duration: 0,
            action: { label: 'Reload', onClick: () => window.location.reload() },
        });
    }

    /**
     * Draw one row's input again from the panel's working copy, if the panel is open.
     * @param {string} settingId
     */
    _redrawSettingInput(settingId) {
        const definition = this.findSettingDef(settingId);
        const holder = document.querySelector(
            `.toolasha-setting[data-setting-id="${settingId}"] .toolasha-setting-input`
        );
        if (holder && definition) holder.innerHTML = this.generateSettingInput(settingId, definition);
    }

    /**
     * Say, once, that another script removed settings from the stored map, and offer the copy that still has them.
     * @param {string|number} characterId
     * @param {{count: number, copyAt: number, at: number}} loss
     * @returns {Promise<void>}
     */
    async _announceSettingsLoss(characterId, loss) {
        const isCurrent = () => String(dataManager.getCurrentCharacterId?.() ?? '') === String(characterId);
        try {
            if (!isCurrent() || !(await settingsHistory.claimLoss(characterId, loss))) return;
            const name = isCurrent() ? dataManager.getCurrentCharacterName?.() : null;
            showToast(
                `Another version of this script ran in this browser and removed ${loss.count} of your settings` +
                    `${name ? ` on ${name}` : ''}, so they are back at their defaults. The copy from ` +
                    `${describeMoment(loss.copyAt)} still has them. Keep only one version turned on in your ` +
                    'userscript manager.',
                {
                    kind: 'warn',
                    duration: 0,
                    onClose: (reason) => {
                        if (reason === 'dismiss') settingsHistory.dismissLoss(characterId, loss);
                    },
                    action: {
                        label: 'Open Settings history',
                        onClick: () => {
                            if (isCurrent()) this.openHistory(loss.copyAt);
                            else showToast('Those settings belong to another character. Play it to open its history.');
                        },
                    },
                }
            );
        } catch (error) {
            console.error('[SettingsUI] Saying that settings were removed failed:', error);
        }
    }

    /**
     * Keep a copy of the settings before something replaces them all; when it cannot be kept, ask whether to go on.
     * @param {'import'|'reset'} kind
     * @param {string} label - The button that goes on without one
     * @param {string|null} owner - The character the player pressed the button for (see `_settingsOwner`)
     * @returns {Promise<{token: Object|null}|null>} The copy, for `settingsHistory.commitBefore`; null to stop
     */
    async _keepBefore(kind, label, owner) {
        if (!this._isSettingsOwner(owner)) return null;
        const values = await storedValues();
        const token =
            values && this._isSettingsOwner(owner) ? await settingsHistory.saveBefore(owner, kind, values) : null;
        if (!this._isSettingsOwner(owner)) {
            await config.settleBefore(owner, token);
            return null;
        }
        if (token) return { token };
        return (await this._goOnWithoutCopy(label)) && this._isSettingsOwner(owner) ? { token: null } : null;
    }

    /**
     * @param {string} label - The button that goes on
     * @param {string[]} [names] - The other characters whose settings are meant, instead of the player's own
     * @returns {Promise<boolean>} Whether to go on
     */
    async _goOnWithoutCopy(label, names) {
        const whose = names ? `the current settings of ${names.join(', ')}` : 'your current settings';
        const answer = await askChoice({
            title: names ? 'No copy of their current settings' : 'No copy of your current settings',
            message:
                `Settings history could not keep a copy of ${whose}, so there would be no way back to them. ` +
                'Go on without one?',
            choices: [
                { value: null, label: 'Cancel' },
                { value: 'go', label, tone: 'danger' },
            ],
        });
        return answer === 'go';
    }

    /**
     * The characters whose settings a set of stored keys changes. The device-wide map changes the one in session too.
     * @param {string[]} keys - Keys of the settings store
     * @returns {Set<string>}
     */
    _charactersOfMaps(keys) {
        const ids = new Set();
        const own = this._settingsOwner();
        for (const key of keys) {
            if (key === settingsStorage.SHARED_SETTINGS_KEY) {
                if (own) ids.add(String(own));
            } else if (key.startsWith('script_settingsMap_')) ids.add(key.slice('script_settingsMap_'.length));
        }
        return ids;
    }

    /**
     * Keep a copy of the settings of every character a backup would overwrite.
     * @param {Object} payload - The backup
     * @returns {Promise<Map<string, Object|null>|null>} Character → its copy (null when there was nothing to keep), for
     *   {@link _noteBackupLanded}; null to stop
     */
    async _keepBeforeBackup(payload) {
        const copies = new Map();
        let kept = true;
        for (const id of this._charactersOfMaps(Object.keys(payload?.stores?.settings || {}))) {
            // Another character's map is in no page's hand but its own
            const own = id === String(this._settingsOwner() ?? '');
            const now = own ? await config.readStoredSettings() : await settingsStorage.readStoredSettings(id);
            const token = now?.storedIds
                ? await settingsHistory.saveBefore(
                      id,
                      'backup',
                      settingsHistory.valuesOf((setting) => now.map[setting])
                  )
                : null;
            if (!now || (now.storedIds && !token)) kept = false;
            copies.set(id, token);
        }
        if (kept || (await this._goOnWithoutCopy('Restore anyway'))) return copies;
        for (const [id, token] of copies) await config.settleBefore(id, token);
        return null;
    }

    /**
     * A backup was restored: for each character whose settings it wrote, what they lack now was not removed by
     * another script. A copy kept for a character it did not write is taken out again once that is certain.
     * @param {Map<string, Object|null>} copies - From {@link _keepBeforeBackup}
     * @param {string[]} [writtenKeys] - The settings keys the restore wrote
     * @param {number} [timeouts] - See `config.settleBefore`
     * @returns {Promise<void>}
     */
    async _noteBackupLanded(copies, writtenKeys = [], timeouts) {
        const written = this._charactersOfMaps(writtenKeys);
        for (const [id, token] of copies) {
            if (written.has(id)) await settingsHistory.commitBefore(id, token, { replaced: true });
            else await config.settleBefore(id, token, { timeouts, replaced: true });
        }
    }

    /**
     * @returns {boolean} Whether the enhancement simulator is showing detected gear: auto-detect on, and the fields
     *   not being the pro setup
     */
    _enhanceSimAutoDetectOn() {
        const map = this.config.settingsMap;
        return Boolean(map.enhanceSim_autoDetect?.isTrue) && !map.enhanceSim_proCustom?.isTrue;
    }

    /**
     * After a bulk write, redraw the checkboxes, and the gear rows between stored and detected values. Stored
     * values go back first, so the redraw lands on them, and detection is laid over the result: the other order
     * showed a detected tick while the setting was stored off.
     * @param {boolean} wasOn - Auto-detect before the write
     * @param {() => void} [redraw] - Draws the other inputs the write changed, over the stored values
     */
    _followEnhanceSimAutoDetect(wasOn, redraw) {
        const on = this._enhanceSimAutoDetectOn();
        if (wasOn) this.restoreEnhanceSimSavedValues();
        redraw?.();
        this._syncAllCheckboxInputs();
        this._showEnhanceSimValues();
        if (on || wasOn) this.updateEnhanceSimSummary();
    }

    /**
     * Syncs all checkbox DOM inputs to match their current config values.
     * Used after bulk changes (presets / All Off / Restore).
     */
    _syncAllCheckboxInputs() {
        for (const id of presetTargetIds()) {
            const entry = this.config.settingsMap[id];
            if (!entry) continue;
            const input = document.querySelector(`.toolasha-setting[data-setting-id="${id}"] input[type="checkbox"]`);
            if (input) input.checked = entry.isTrue ?? false;
        }
    }

    /**
     * Open variable-helper popup for freeform text settings with templateVariables.
     * @param {string} settingId - Setting ID
     */
    openTextVariablesHelper(settingId) {
        const setting = this.findSettingDef(settingId);
        if (!setting?.templateVariables?.length) return;

        const textInput = document.getElementById(settingId);
        if (!textInput) return;

        const overlay = document.createElement('div');
        overlay.style.cssText = `
            position: fixed;
            top: 0; left: 0;
            width: 100%; height: 100%;
            background: rgba(0,0,0,0.8);
            z-index: ${PANEL_Z_CAP + 1};
            display: flex;
            align-items: center;
            justify-content: center;
        `;

        const modal = document.createElement('div');
        modal.style.cssText = `
            background: rgb(19, 20, 25);
            border: 1px solid var(--color-divider, #323450);
            border-radius: 8px;
            padding: 20px;
            max-width: 500px;
            width: 90%;
            color: #e0e0e0;
        `;

        const header = document.createElement('div');
        header.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 16px;
            border-bottom: 1px solid var(--color-divider, #323450);
            padding-bottom: 10px;
        `;
        header.innerHTML = `
            <h3 style="margin:0; color:#e0e0e0;">Edit Template</h3>
            <button style="background:none; border:none; color:#e0e0e0; font-size:32px; cursor:pointer; padding:0; line-height:1;">×</button>
        `;
        header.querySelector('button').onclick = () => overlay.remove();

        const textareaLabel = document.createElement('p');
        textareaLabel.style.cssText = 'margin: 0 0 8px; font-size:13px; color:#9ca3af;';
        textareaLabel.textContent = 'Message text:';

        const textarea = document.createElement('textarea');
        textarea.value = textInput.value;
        textarea.style.cssText = `
            width: 100%;
            box-sizing: border-box;
            background: #2a2a2a;
            border: 1px solid #4a4a4a;
            border-radius: 4px;
            color: #e0e0e0;
            font-size: 13px;
            padding: 8px;
            resize: vertical;
            min-height: 80px;
            margin-bottom: 16px;
            font-family: monospace;
        `;

        const varsLabel = document.createElement('p');
        varsLabel.style.cssText = 'margin: 0 0 8px; font-size:13px; color:#9ca3af;';
        varsLabel.textContent = 'Click a variable to insert it at the cursor:';

        const chipsRow = document.createElement('div');
        chipsRow.style.cssText = 'display:flex; flex-wrap:wrap; gap:8px; margin-bottom:20px;';

        for (const v of setting.templateVariables) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.style.cssText = `
                background: var(--color-space-800, #273366);
                border: none;
                border-radius: 4px;
                color: #e0e0e0;
                padding: 4px 10px;
                cursor: pointer;
                font-size: 13px;
            `;
            chip.title = v.description || '';
            chip.textContent = v.label;
            chip.onclick = () => {
                const start = textarea.selectionStart;
                const end = textarea.selectionEnd;
                const val = textarea.value;
                textarea.value = val.slice(0, start) + v.key + val.slice(end);
                textarea.selectionStart = textarea.selectionEnd = start + v.key.length;
                textarea.focus();
            };
            chipsRow.appendChild(chip);
        }

        const footer = document.createElement('div');
        footer.style.cssText = 'display:flex; justify-content:flex-end; gap:8px;';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.style.cssText = `
            background: var(--color-space-800, #273366); border: none;
            border-radius: 4px; color: #e0e0e0;
            padding: 8px 16px; cursor: pointer; font-size: 13px;
        `;
        cancelBtn.onclick = () => overlay.remove();

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.textContent = 'Save';
        saveBtn.style.cssText = `
            background: var(--color-primary, #4357af); border: none;
            border-radius: 4px; color: #e0e0e0;
            padding: 8px 16px; cursor: pointer; font-size: 13px;
        `;
        saveBtn.onclick = () => {
            textInput.value = textarea.value;
            textInput.dispatchEvent(new Event('change', { bubbles: true }));
            overlay.remove();
        };

        footer.appendChild(cancelBtn);
        footer.appendChild(saveBtn);
        modal.appendChild(header);
        modal.appendChild(textareaLabel);
        modal.appendChild(textarea);
        modal.appendChild(varsLabel);
        modal.appendChild(chipsRow);
        modal.appendChild(footer);
        overlay.appendChild(modal);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) overlay.remove();
        });
        markToolashaSurface(overlay, 'modal');
        document.body.appendChild(overlay);
        textarea.focus();
    }

    /**
     * Open template editor modal
     * @param {string} settingId - Setting ID
     */
    openTemplateEditor(settingId) {
        const setting = this.findSettingDef(settingId);
        if (!setting || !setting.templateVariables) {
            return;
        }

        const input = document.getElementById(settingId);
        let currentValue = setting.default;

        // Try to parse stored value
        if (input && input.value) {
            try {
                const parsed = JSON.parse(input.value);
                if (Array.isArray(parsed)) {
                    currentValue = parsed;
                }
            } catch (e) {
                console.error('[Settings] Failed to parse template value:', e);
            }
        }

        // Ensure currentValue is an array
        if (!Array.isArray(currentValue)) {
            currentValue = setting.default || [];
        }

        // Deep clone to avoid mutating original
        const templateItems = JSON.parse(JSON.stringify(currentValue));

        // Create overlay
        const overlay = document.createElement('div');
        overlay.className = 'toolasha-template-editor-overlay';
        overlay.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.8);
            z-index: ${PANEL_Z_CAP + 1};
            display: flex;
            align-items: center;
            justify-content: center;
        `;

        // Create modal
        const modal = document.createElement('div');
        modal.className = 'toolasha-template-editor-modal';
        modal.style.cssText = `
            background: rgb(19, 20, 25);
            border: 1px solid var(--color-divider, #323450);
            border-radius: 8px;
            padding: 20px;
            max-width: 700px;
            width: 90%;
            max-height: 90%;
            overflow-y: auto;
            color: #e0e0e0;
        `;

        // Header
        const header = document.createElement('div');
        header.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 20px;
            border-bottom: 1px solid var(--color-divider, #323450);
            padding-bottom: 10px;
        `;
        header.innerHTML = `
            <h3 style="margin: 0; color: #e0e0e0;">Edit Template</h3>
            <button class="toolasha-template-close-btn" style="
                background: none;
                border: none;
                color: #e0e0e0;
                font-size: 32px;
                cursor: pointer;
                padding: 0;
                line-height: 1;
            ">×</button>
        `;

        // Template list section
        const listSection = document.createElement('div');
        listSection.style.cssText = 'margin-bottom: 20px;';
        listSection.innerHTML =
            '<h4 style="margin: 0 0 10px 0; color: #e0e0e0;">Template Items (drag to reorder):</h4>';

        const listContainer = document.createElement('div');
        listContainer.className = 'toolasha-template-list';
        listContainer.style.cssText = `
            background: #2a2a2a;
            border: 1px solid #4a4a4a;
            border-radius: 4px;
            padding: 10px;
            min-height: 200px;
            max-height: 300px;
            overflow-y: auto;
        `;

        const renderList = () => {
            listContainer.innerHTML = '';
            templateItems.forEach((item, index) => {
                const itemEl = this.createTemplateListItem(item, index, templateItems, renderList);
                listContainer.appendChild(itemEl);
            });
        };

        renderList();
        listSection.appendChild(listContainer);

        // Available variables section
        const variablesSection = document.createElement('div');
        variablesSection.style.cssText = 'margin-bottom: 20px;';
        variablesSection.innerHTML = '<h4 style="margin: 0 0 10px 0; color: #e0e0e0;">Add Variable:</h4>';

        const variablesContainer = document.createElement('div');
        variablesContainer.style.cssText = `
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
        `;

        for (const variable of setting.templateVariables) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.textContent = '+  ' + variable.label;
            chip.title = variable.description;
            chip.style.cssText = `
                background: #2a2a2a;
                border: 1px solid #4a4a4a;
                border-radius: 4px;
                padding: 6px 12px;
                color: #e0e0e0;
                cursor: pointer;
                font-size: 13px;
                transition: all 0.2s;
            `;
            chip.onmouseover = () => {
                chip.style.background = '#3a3a3a';
                chip.style.borderColor = '#5a5a5a';
            };
            chip.onmouseout = () => {
                chip.style.background = '#2a2a2a';
                chip.style.borderColor = '#4a4a4a';
            };
            chip.onclick = () => {
                templateItems.push({
                    type: 'variable',
                    key: variable.key,
                    label: variable.label,
                });
                renderList();
            };
            variablesContainer.appendChild(chip);
        }

        // Add text button
        const addTextBtn = document.createElement('button');
        addTextBtn.type = 'button';
        addTextBtn.textContent = '+ Add Text';
        addTextBtn.style.cssText = `
            background: #2a2a2a;
            border: 1px solid #4a4a4a;
            border-radius: 4px;
            padding: 6px 12px;
            color: #e0e0e0;
            cursor: pointer;
            font-size: 13px;
            transition: all 0.2s;
        `;
        addTextBtn.onmouseover = () => {
            addTextBtn.style.background = '#3a3a3a';
            addTextBtn.style.borderColor = '#5a5a5a';
        };
        addTextBtn.onmouseout = () => {
            addTextBtn.style.background = '#2a2a2a';
            addTextBtn.style.borderColor = '#4a4a4a';
        };
        addTextBtn.onclick = () => {
            const text = prompt('Enter text:');
            if (text !== null && text !== '') {
                templateItems.push({
                    type: 'text',
                    value: text,
                });
                renderList();
            }
        };

        variablesContainer.appendChild(addTextBtn);
        variablesSection.appendChild(variablesContainer);

        // Buttons
        const buttonsSection = document.createElement('div');
        buttonsSection.style.cssText = `
            display: flex;
            gap: 10px;
            justify-content: space-between;
            margin-top: 20px;
        `;

        // Restore to Default button (left side)
        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.textContent = 'Restore to Default';
        restoreBtn.style.cssText = `
            background: #6b5b3a;
            border: 1px solid #8b7b5a;
            border-radius: 4px;
            padding: 8px 16px;
            color: #e0e0e0;
            cursor: pointer;
            font-size: 14px;
        `;
        restoreBtn.onclick = () => {
            if (confirm('Reset template to default? This will discard your current template.')) {
                // Reset to default
                templateItems.length = 0;
                const defaultTemplate = setting.default || [];
                templateItems.push(...JSON.parse(JSON.stringify(defaultTemplate)));
                renderList();
            }
        };

        // Right side buttons container
        const rightButtons = document.createElement('div');
        rightButtons.style.cssText = 'display: flex; gap: 10px;';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.style.cssText = `
            background: #2a2a2a;
            border: 1px solid #4a4a4a;
            border-radius: 4px;
            padding: 8px 16px;
            color: #e0e0e0;
            cursor: pointer;
            font-size: 14px;
        `;
        cancelBtn.onclick = () => overlay.remove();

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.textContent = 'Save';
        saveBtn.style.cssText = `
            background: var(--color-primary, #4357af);
            border: none;
            border-radius: 4px;
            padding: 8px 16px;
            color: #e0e0e0;
            cursor: pointer;
            font-size: 14px;
        `;
        saveBtn.onclick = () => {
            const input = document.getElementById(settingId);
            if (input) {
                input.value = JSON.stringify(templateItems);
                // Trigger change event
                input.dispatchEvent(new Event('change', { bubbles: true }));
            }
            overlay.remove();
        };

        rightButtons.appendChild(cancelBtn);
        rightButtons.appendChild(saveBtn);

        buttonsSection.appendChild(restoreBtn);
        buttonsSection.appendChild(rightButtons);

        // Assemble modal
        modal.appendChild(header);
        modal.appendChild(listSection);
        modal.appendChild(variablesSection);
        modal.appendChild(buttonsSection);
        overlay.appendChild(modal);

        // Close button handler
        header.querySelector('.toolasha-template-close-btn').onclick = () => overlay.remove();

        // Close on overlay click
        overlay.onclick = (e) => {
            if (e.target === overlay) {
                overlay.remove();
            }
        };

        // Add to page
        markToolashaSurface(overlay, 'modal');
        document.body.appendChild(overlay);
    }

    /**
     * Review the current character's self-use keep list: every marked item, each with a
     * Remove button, and Clear all. Marks are made from item tooltips, not here.
     * @returns {Promise<HTMLElement|null>} The overlay, null when it could not open
     */
    async openSelfUseKeepList() {
        try {
            this.closeSelfUseKeepList?.();
            // Only the latest open draws: two quick presses both await the load, and the
            // earlier one's modal would otherwise outlive every cleanup
            this.selfUseKeepListOpening = (this.selfUseKeepListOpening || 0) + 1;
            const opening = this.selfUseKeepListOpening;
            // Whose list this is: an action pressed after a switch must not edit the newcomer's
            const charId = dataManager.getCurrentCharacterId?.() || 'default';
            const sameCharacter = () => (dataManager.getCurrentCharacterId?.() || 'default') === charId;
            await selfUseWanted.load();
            if (opening !== this.selfUseKeepListOpening || !sameCharacter()) return null;
            this.closeSelfUseKeepList?.();

            const overlay = document.createElement('div');
            overlay.className = 'toolasha-selfuse-keep-overlay';
            overlay.style.cssText = `
                position: fixed; inset: 0; background: rgba(0, 0, 0, 0.8);
                z-index: ${PANEL_Z_CAP + 1}; display: flex; align-items: center; justify-content: center;
            `;
            const modal = document.createElement('div');
            modal.style.cssText = `
                background: rgb(19, 20, 25); border: 1px solid var(--color-divider, #323450); border-radius: 8px; padding: 16px;
                max-width: 420px; width: 90%; max-height: 80%; overflow-y: auto; color: #e0e0e0;
            `;
            overlay.appendChild(modal);

            const close = () => {
                unsubscribe();
                unwatchMeaning?.();
                overlay.remove();
                if (this.closeSelfUseKeepList === close) this.closeSelfUseKeepList = null;
            };
            this.closeSelfUseKeepList = close;
            /**
             * Run an edit only while the character the list was opened for is still current.
             * @param {() => Promise<*>} edit
             */
            const guarded = (edit) => {
                if (!sameCharacter()) {
                    close();
                    return;
                }
                edit();
            };
            const render = () => {
                if (!sameCharacter()) {
                    close();
                    return;
                }
                const list = selfUseWanted.getCached();
                modal.replaceChildren();

                const header = document.createElement('div');
                header.style.cssText =
                    'display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;';
                const title = document.createElement('h3');
                title.style.margin = '0';
                title.textContent =
                    selfUseWanted.getMarkMeaning() === 'sell'
                        ? `Marked to sell, not kept (${list.length})`
                        : `Kept for self-use (${list.length})`;
                const closeBtn = document.createElement('button');
                closeBtn.type = 'button';
                closeBtn.className = 'toolasha-selfuse-keep-close';
                closeBtn.textContent = '×';
                closeBtn.style.cssText =
                    'background:none; border:none; color:#e0e0e0; font-size:24px; cursor:pointer; line-height:1;';
                closeBtn.addEventListener('click', close);
                header.append(title, closeBtn);
                modal.appendChild(header);

                const help = document.createElement('div');
                help.style.cssText = 'color:#888; font-size:12px; margin-bottom:10px;';
                help.textContent =
                    selfUseWanted.getMarkMeaning() === 'sell'
                        ? 'Self-use alchemy lines sell these outputs after tax, and keep everything else at ' +
                          'what you would pay for it. Mark an item with K on its tooltip.'
                        : 'Self-use alchemy lines value these outputs at what you would pay for them, and sell ' +
                          'everything else after tax. Mark an item with K on its tooltip.';
                modal.appendChild(help);

                if (list.length === 0) {
                    const empty = document.createElement('div');
                    empty.className = 'toolasha-selfuse-keep-empty';
                    empty.style.cssText = 'color:#aaa; font-style:italic;';
                    empty.textContent =
                        selfUseWanted.getMarkMeaning() === 'sell'
                            ? 'Nothing marked: every output is valued as kept.'
                            : 'Nothing marked: every output is valued as sold.';
                    modal.appendChild(empty);
                    return;
                }

                const names = list
                    .map((hrid) => ({ hrid, name: dataManager.getItemDetails?.(hrid)?.name || hrid.split('/').pop() }))
                    .sort((a, b) => a.name.localeCompare(b.name));
                for (const { hrid, name } of names) {
                    const row = document.createElement('div');
                    row.className = 'toolasha-selfuse-keep-row';
                    row.dataset.itemHrid = hrid;
                    row.style.cssText =
                        'display:flex; justify-content:space-between; align-items:center; padding:3px 0;';
                    const label = document.createElement('span');
                    label.textContent = name;
                    const remove = document.createElement('button');
                    remove.type = 'button';
                    remove.className = 'toolasha-selfuse-keep-remove';
                    remove.textContent = 'Remove';
                    remove.style.cssText =
                        'background:#5a2a2a; border:1px solid #7a3a3a; border-radius:3px; color:#e0e0e0; ' +
                        'cursor:pointer; font-size:12px; padding:2px 8px;';
                    remove.addEventListener('click', () => guarded(() => selfUseWanted.setKept(hrid, false)));
                    row.append(label, remove);
                    modal.appendChild(row);
                }

                const clear = document.createElement('button');
                clear.type = 'button';
                clear.className = 'toolasha-selfuse-keep-clear';
                clear.textContent = 'Clear all';
                clear.style.cssText =
                    'margin-top:10px; background:#4a4a4a; border:1px solid #666; border-radius:4px; ' +
                    'color:#e0e0e0; cursor:pointer; padding:4px 12px;';
                clear.addEventListener('click', () => guarded(() => selfUseWanted.clear()));
                modal.appendChild(clear);
            };
            const unsubscribe = selfUseWanted.onChange(render);
            // The mark meaning changed with the list open: its title and explanation follow
            const unwatchMeaning =
                typeof config.onSettingChange === 'function'
                    ? config.onSettingChange(selfUseWanted.MARK_MEANING_SETTING, render)
                    : null;
            overlay.addEventListener('click', (event) => {
                if (event.target === overlay) close();
            });
            render();

            markToolashaSurface(overlay, 'modal');
            document.body.appendChild(overlay);
            return overlay;
        } catch (error) {
            console.error('[SettingsUI] Self-use keep list failed to open:', error);
            return null;
        }
    }

    /**
     * Open custom price overrides editor modal
     */
    async openCustomPriceOverridesEditor() {
        const overrides = await getCustomPriceOverridesAsync();
        const gameData = dataManager.getInitClientData();
        const itemDetailMap = gameData?.itemDetailMap || {};

        // Build item list for search
        const allItems = Object.entries(itemDetailMap).map(([hrid, detail]) => ({
            hrid,
            name: detail.name || hrid.replace('/items/', ''),
        }));

        // Get sprite URL for item icons
        const spriteEl = document.querySelector('use[href*="items_sprite"]');
        const itemsSpriteUrl = spriteEl ? spriteEl.getAttribute('href').split('#')[0] : null;

        const createItemIcon = (itemHrid, size = 20) => {
            if (!itemsSpriteUrl) return null;
            const iconName = itemHrid.split('/').pop();
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('width', String(size));
            svg.setAttribute('height', String(size));
            svg.style.flexShrink = '0';
            const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
            use.setAttribute('href', `${itemsSpriteUrl}#${iconName}`);
            svg.appendChild(use);
            return svg;
        };

        // Working copy of overrides
        const workingOverrides = JSON.parse(JSON.stringify(overrides));

        // Create overlay
        const overlay = document.createElement('div');
        overlay.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.8);
            z-index: ${PANEL_Z_CAP + 1};
            display: flex;
            align-items: center;
            justify-content: center;
        `;

        // Create modal
        const modal = document.createElement('div');
        modal.style.cssText = `
            background: rgb(19, 20, 25);
            border: 1px solid var(--color-divider, #323450);
            border-radius: 8px;
            padding: 20px;
            max-width: 700px;
            width: 90%;
            max-height: 90%;
            overflow-y: auto;
            color: #e0e0e0;
        `;

        // Header
        const header = document.createElement('div');
        header.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 20px;
            border-bottom: 1px solid var(--color-divider, #323450);
            padding-bottom: 10px;
        `;
        header.innerHTML = `
            <h3 style="margin: 0; color: #e0e0e0;">Custom Price Overrides</h3>
            <button class="toolasha-cpo-close-btn" style="
                background: none;
                border: none;
                color: #e0e0e0;
                font-size: 32px;
                cursor: pointer;
                padding: 0;
                line-height: 1;
            ">&times;</button>
        `;

        // Help text
        const helpText = document.createElement('div');
        helpText.style.cssText = `
            color: #888;
            font-size: 12px;
            margin-bottom: 16px;
            line-height: 1.4;
        `;
        helpText.textContent =
            'Set custom buy/sell prices for items. Leave a field blank to use the marketplace price. ' +
            'Overridden prices show * in profit displays.';

        // Search section
        const searchSection = document.createElement('div');
        searchSection.style.cssText = `
            display: flex;
            gap: 8px;
            margin-bottom: 16px;
            align-items: flex-end;
            position: relative;
        `;

        // Search input wrapper (for dropdown positioning)
        const searchWrapper = document.createElement('div');
        searchWrapper.style.cssText = 'flex: 1; position: relative;';

        const searchLabel = document.createElement('div');
        searchLabel.style.cssText = 'font-size: 11px; color: #888; margin-bottom: 4px;';
        searchLabel.textContent = 'Item';

        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.placeholder = 'Search items...';
        searchInput.style.cssText = `
            width: 100%;
            padding: 6px 10px;
            background: #2a2a2a;
            color: #e0e0e0;
            border: 1px solid #4a4a4a;
            border-radius: 4px;
            font-size: 13px;
            box-sizing: border-box;
        `;

        const dropdown = document.createElement('div');
        dropdown.style.cssText = `
            position: absolute;
            top: 100%;
            left: 0;
            right: 0;
            background: #2a2a2a;
            border: 1px solid #4a4a4a;
            border-radius: 0 0 4px 4px;
            max-height: 200px;
            overflow-y: auto;
            z-index: 10;
            display: none;
        `;

        searchWrapper.appendChild(searchLabel);
        searchWrapper.appendChild(searchInput);
        searchWrapper.appendChild(dropdown);

        // Enhancement level input
        const enhWrapper = document.createElement('div');
        const enhLabel = document.createElement('div');
        enhLabel.style.cssText = 'font-size: 11px; color: #888; margin-bottom: 4px;';
        enhLabel.textContent = 'Enh';

        const enhInput = document.createElement('input');
        enhInput.type = 'number';
        enhInput.min = '0';
        enhInput.max = '20';
        enhInput.value = '0';
        enhInput.style.cssText = `
            width: 50px;
            padding: 6px 6px;
            background: #2a2a2a;
            color: #e0e0e0;
            border: 1px solid #4a4a4a;
            border-radius: 4px;
            font-size: 13px;
            text-align: center;
        `;

        enhWrapper.appendChild(enhLabel);
        enhWrapper.appendChild(enhInput);

        // Add button
        const addBtnWrapper = document.createElement('div');
        addBtnWrapper.style.cssText = 'padding-top: 15px;';

        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.textContent = '+';
        addBtn.style.cssText = `
            background: var(--color-primary, #4357af);
            border: none;
            border-radius: 4px;
            padding: 6px 12px;
            color: #e0e0e0;
            cursor: pointer;
            font-size: 16px;
            font-weight: bold;
        `;

        addBtnWrapper.appendChild(addBtn);

        searchSection.appendChild(searchWrapper);
        searchSection.appendChild(enhWrapper);
        searchSection.appendChild(addBtnWrapper);

        // Selected item tracker (object to avoid no-loop-func lint warning)
        const selection = { itemHrid: null };

        // Search functionality
        searchInput.addEventListener('input', () => {
            const query = searchInput.value.toLowerCase().trim();
            if (query.length < 2) {
                dropdown.style.display = 'none';
                return;
            }

            const matches = allItems.filter((item) => item.name.toLowerCase().includes(query)).slice(0, 15);

            if (matches.length === 0) {
                dropdown.style.display = 'none';
                return;
            }

            dropdown.innerHTML = '';
            dropdown.style.display = 'block';

            for (const match of matches) {
                const option = document.createElement('div');
                option.style.cssText = `
                    padding: 6px 10px;
                    cursor: pointer;
                    font-size: 13px;
                    border-bottom: 1px solid #333;
                    display: flex;
                    align-items: center;
                    gap: 6px;
                `;
                const optIcon = createItemIcon(match.hrid, 16);
                if (optIcon) option.appendChild(optIcon);
                const optName = document.createElement('span');
                optName.textContent = match.name;
                option.appendChild(optName);
                option.dataset.hrid = match.hrid;
                option.addEventListener('mouseover', () => {
                    option.style.background = '#3a3a3a';
                });
                option.addEventListener('mouseout', () => {
                    option.style.background = 'transparent';
                });
                option.addEventListener('click', (e) => {
                    const clickedOption = e.currentTarget;
                    searchInput.value = clickedOption.querySelector('span').textContent;
                    selection.itemHrid = clickedOption.dataset.hrid;
                    dropdown.style.display = 'none';
                });
                dropdown.appendChild(option);
            }
        });

        // Hide dropdown when clicking outside
        modal.addEventListener('click', (e) => {
            if (!searchWrapper.contains(e.target)) {
                dropdown.style.display = 'none';
            }
        });

        // Override table
        const tableContainer = document.createElement('div');
        tableContainer.style.cssText = `
            background: #2a2a2a;
            border: 1px solid #4a4a4a;
            border-radius: 4px;
            min-height: 60px;
            max-height: 350px;
            overflow-y: auto;
        `;

        const renderTable = () => {
            tableContainer.innerHTML = '';

            const entries = Object.entries(workingOverrides);
            if (entries.length === 0) {
                const empty = document.createElement('div');
                empty.style.cssText = 'padding: 20px; text-align: center; color: #666; font-size: 13px;';
                empty.textContent = 'No custom price overrides. Use the search bar above to add items.';
                tableContainer.appendChild(empty);
                return;
            }

            // Table header
            const headerRow = document.createElement('div');
            headerRow.style.cssText = `
                display: flex;
                align-items: center;
                padding: 8px 10px;
                border-bottom: 1px solid #4a4a4a;
                font-size: 11px;
                color: #888;
                font-weight: 600;
                gap: 8px;
            `;
            headerRow.innerHTML = `
                <div style="flex: 1;">Item</div>
                <div style="width: 80px; text-align: center;">Buy Price</div>
                <div style="width: 80px; text-align: center;">Sell Price</div>
                <div style="width: 28px;"></div>
            `;
            tableContainer.appendChild(headerRow);

            for (const [key, override] of entries) {
                const [itemHrid, enhLevel] = key.split(':');
                const enhNum = parseInt(enhLevel) || 0;
                const itemDetail = itemDetailMap[itemHrid];
                const itemName = itemDetail?.name || itemHrid.replace('/items/', '');
                const enhSuffix = enhNum > 0 ? ` +${enhNum}` : '';

                const row = document.createElement('div');
                row.style.cssText = `
                    display: flex;
                    align-items: center;
                    padding: 6px 10px;
                    border-bottom: 1px solid #333;
                    font-size: 13px;
                    gap: 8px;
                `;

                // Item name with icon
                const nameDiv = document.createElement('div');
                nameDiv.style.cssText =
                    'flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: flex; align-items: center; gap: 6px;';
                const icon = createItemIcon(itemHrid);
                if (icon) nameDiv.appendChild(icon);
                const nameSpan = document.createElement('span');
                nameSpan.textContent = itemName + enhSuffix;
                nameDiv.appendChild(nameSpan);

                // Buy price input
                const buyInput = document.createElement('input');
                buyInput.type = 'number';
                buyInput.min = '0';
                buyInput.placeholder = '--';
                buyInput.value = override.buy ?? '';
                buyInput.style.cssText = `
                    width: 80px;
                    padding: 4px 6px;
                    background: #1a1a1a;
                    color: #e0e0e0;
                    border: 1px solid #4a4a4a;
                    border-radius: 3px;
                    font-size: 13px;
                    text-align: right;
                `;
                buyInput.addEventListener('change', () => {
                    const val = buyInput.value.trim();
                    // Text the box cannot read ("1,5") reads as empty, which would clear the price
                    if (buyInput.validity?.badInput || Number(val) < 0) {
                        buyInput.value = workingOverrides[key].buy ?? '';
                        return;
                    }
                    if (val === '') {
                        delete workingOverrides[key].buy;
                    } else {
                        workingOverrides[key].buy = Number(val);
                    }
                    // If both empty, remove the entry (0 is a valid override, not "unset")
                    if (workingOverrides[key].buy === undefined && workingOverrides[key].sell === undefined) {
                        delete workingOverrides[key];
                        renderTable();
                    }
                });

                // Sell price input
                const sellInput = document.createElement('input');
                sellInput.type = 'number';
                sellInput.min = '0';
                sellInput.placeholder = '--';
                sellInput.value = override.sell ?? '';
                sellInput.style.cssText = `
                    width: 80px;
                    padding: 4px 6px;
                    background: #1a1a1a;
                    color: #e0e0e0;
                    border: 1px solid #4a4a4a;
                    border-radius: 3px;
                    font-size: 13px;
                    text-align: right;
                `;
                sellInput.addEventListener('change', () => {
                    const val = sellInput.value.trim();
                    if (sellInput.validity?.badInput || Number(val) < 0) {
                        sellInput.value = workingOverrides[key].sell ?? '';
                        return;
                    }
                    if (val === '') {
                        delete workingOverrides[key].sell;
                    } else {
                        workingOverrides[key].sell = Number(val);
                    }
                    // 0 is a valid override, not "unset"
                    if (workingOverrides[key].buy === undefined && workingOverrides[key].sell === undefined) {
                        delete workingOverrides[key];
                        renderTable();
                    }
                });

                // Remove button
                const removeBtn = document.createElement('button');
                removeBtn.type = 'button';
                removeBtn.textContent = '\u00d7';
                removeBtn.style.cssText = `
                    background: none;
                    border: none;
                    color: #888;
                    font-size: 18px;
                    cursor: pointer;
                    padding: 0 4px;
                    line-height: 1;
                `;
                removeBtn.addEventListener('mouseover', () => {
                    removeBtn.style.color = '#ff6b6b';
                });
                removeBtn.addEventListener('mouseout', () => {
                    removeBtn.style.color = '#888';
                });
                removeBtn.addEventListener('click', () => {
                    delete workingOverrides[key];
                    renderTable();
                });

                row.appendChild(nameDiv);
                row.appendChild(buyInput);
                row.appendChild(sellInput);
                row.appendChild(removeBtn);
                tableContainer.appendChild(row);
            }
        };

        renderTable();

        // Add button handler
        addBtn.addEventListener('click', () => {
            if (!selection.itemHrid) {
                // Try exact match from search text
                const searchText = searchInput.value.toLowerCase().trim();
                const exactMatch = allItems.find((item) => item.name.toLowerCase() === searchText);
                if (exactMatch) {
                    selection.itemHrid = exactMatch.hrid;
                } else {
                    return;
                }
            }

            const enhLevel = Math.min(20, Math.max(0, parseInt(enhInput.value) || 0));
            const key = `${selection.itemHrid}:${enhLevel}`;

            if (!workingOverrides[key]) {
                workingOverrides[key] = {};
            }

            // Reset search
            searchInput.value = '';
            enhInput.value = '0';
            selection.itemHrid = null;
            dropdown.style.display = 'none';

            renderTable();
        });

        // Buttons section
        const buttonsSection = document.createElement('div');
        buttonsSection.style.cssText = `
            display: flex;
            gap: 10px;
            justify-content: space-between;
            margin-top: 20px;
        `;

        const clearAllBtn = document.createElement('button');
        clearAllBtn.type = 'button';
        clearAllBtn.textContent = 'Clear All';
        clearAllBtn.style.cssText = `
            background: #6b3a3a;
            border: 1px solid #8b5a5a;
            border-radius: 4px;
            padding: 8px 16px;
            color: #e0e0e0;
            cursor: pointer;
            font-size: 14px;
        `;
        clearAllBtn.addEventListener('click', () => {
            if (Object.keys(workingOverrides).length === 0) return;
            if (!confirm('Remove all custom price overrides?')) return;
            for (const key of Object.keys(workingOverrides)) {
                delete workingOverrides[key];
            }
            renderTable();
        });

        const rightButtons = document.createElement('div');
        rightButtons.style.cssText = 'display: flex; gap: 10px;';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.style.cssText = `
            background: #2a2a2a;
            border: 1px solid #4a4a4a;
            border-radius: 4px;
            padding: 8px 16px;
            color: #e0e0e0;
            cursor: pointer;
            font-size: 14px;
        `;
        cancelBtn.addEventListener('click', () => overlay.remove());

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.textContent = 'Save';
        saveBtn.style.cssText = `
            background: var(--color-primary, #4357af);
            border: none;
            border-radius: 4px;
            padding: 8px 16px;
            color: #e0e0e0;
            cursor: pointer;
            font-size: 14px;
        `;
        saveBtn.addEventListener('click', async () => {
            // Determine what to add, update, and remove
            const currentOverrides = getCustomPriceOverrides();

            // Remove overrides that are no longer in working copy
            for (const key of Object.keys(currentOverrides)) {
                if (!workingOverrides[key]) {
                    const [itemHrid, enhLevel] = key.split(':');
                    await removeCustomPriceOverride(itemHrid, parseInt(enhLevel) || 0);
                }
            }

            // Add/update overrides
            for (const [key, override] of Object.entries(workingOverrides)) {
                const [itemHrid, enhLevel] = key.split(':');
                await setCustomPriceOverride(
                    itemHrid,
                    parseInt(enhLevel) || 0,
                    override.buy ?? null,
                    override.sell ?? null
                );
            }

            // Update the button text
            const btn = document.querySelector('.toolasha-custom-price-edit-btn');
            if (btn) {
                const count = Object.keys(workingOverrides).length;
                btn.textContent = `Manage Overrides${count > 0 ? ` (${count})` : ''}`;
            }

            overlay.remove();
        });

        rightButtons.appendChild(cancelBtn);
        rightButtons.appendChild(saveBtn);

        buttonsSection.appendChild(clearAllBtn);
        buttonsSection.appendChild(rightButtons);

        // Assemble modal
        modal.appendChild(header);
        modal.appendChild(helpText);
        modal.appendChild(searchSection);
        modal.appendChild(tableContainer);
        modal.appendChild(buttonsSection);
        overlay.appendChild(modal);

        // Close handlers
        header.querySelector('.toolasha-cpo-close-btn').addEventListener('click', () => overlay.remove());
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) {
                overlay.remove();
            }
        });

        markToolashaSurface(overlay, 'modal');
        document.body.appendChild(overlay);
    }

    /**
     * @param {Object} item - Template item
     * @param {number} index - Item index
     * @param {Array} items - All items
     * @param {Function} renderList - Callback to re-render list
     * @returns {HTMLElement} List item element
     */
    createTemplateListItem(item, index, items, renderList) {
        const itemEl = document.createElement('div');
        itemEl.draggable = true;
        itemEl.dataset.index = index;
        itemEl.style.cssText = `
            background: #1a1a1a;
            border: 1px solid #4a4a4a;
            border-radius: 4px;
            padding: 8px;
            margin-bottom: 6px;
            display: flex;
            align-items: center;
            gap: 8px;
            cursor: move;
            transition: all 0.2s;
        `;

        // Drag handle
        const dragHandle = document.createElement('span');
        dragHandle.textContent = '⋮⋮';
        dragHandle.style.cssText = `
            color: ${GAME_COLORS.textDim};
            font-size: 16px;
            cursor: move;
        `;

        // Content
        const content = document.createElement('div');
        content.style.cssText = 'flex: 1; color: #e0e0e0; font-size: 13px;';

        if (item.type === 'variable') {
            content.innerHTML = `<strong style="color: var(--color-text-dark-mode, #e7e7e7);">${item.label}</strong> <span style="color: ${GAME_COLORS.textDim}; font-family: monospace;">${item.key}</span>`;
        } else {
            // Editable text
            const textInput = document.createElement('input');
            textInput.type = 'text';
            textInput.value = item.value;
            textInput.style.cssText = `
                background: #2a2a2a;
                border: 1px solid #4a4a4a;
                border-radius: 3px;
                padding: 4px 8px;
                color: #e0e0e0;
                font-size: 13px;
                width: 100%;
            `;
            textInput.onchange = () => {
                items[index].value = textInput.value;
            };
            content.appendChild(textInput);
        }

        // Delete button
        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.textContent = '×';
        deleteBtn.title = 'Remove';
        deleteBtn.style.cssText = `
            background: #8b0000;
            border: 1px solid #a00000;
            border-radius: 3px;
            color: #e0e0e0;
            cursor: pointer;
            font-size: 18px;
            line-height: 1;
            padding: 4px 8px;
            transition: all 0.2s;
        `;
        deleteBtn.onmouseover = () => {
            deleteBtn.style.background = '#a00000';
        };
        deleteBtn.onmouseout = () => {
            deleteBtn.style.background = '#8b0000';
        };
        deleteBtn.onclick = () => {
            items.splice(index, 1);
            renderList();
        };

        // Drag events
        itemEl.ondragstart = (e) => {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', index);
            itemEl.style.opacity = '0.5';
        };

        itemEl.ondragend = () => {
            itemEl.style.opacity = '1';
        };

        itemEl.ondragover = (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            itemEl.style.borderColor = 'rgba(231, 231, 231, 0.6)';
        };

        itemEl.ondragleave = () => {
            itemEl.style.borderColor = '#4a4a4a';
        };

        itemEl.ondrop = (e) => {
            e.preventDefault();
            itemEl.style.borderColor = '#4a4a4a';

            const dragIndex = parseInt(e.dataTransfer.getData('text/plain'));
            const dropIndex = index;

            if (dragIndex !== dropIndex) {
                // Remove from old position
                const [movedItem] = items.splice(dragIndex, 1);
                // Insert at new position
                items.splice(dropIndex, 0, movedItem);
                renderList();
            }
        };

        itemEl.appendChild(dragHandle);
        itemEl.appendChild(content);
        itemEl.appendChild(deleteBtn);

        return itemEl;
    }

    /**
     * Sync all Iron Cow-locked setting DOM inputs to match their current config values.
     * Called after enabling or disabling Iron Cow so the UI reflects forced values.
     * @param {string[]} [also] - Further setting ids to sync
     */
    _syncIronCowSettingInputs(also = []) {
        for (const id of [...IRON_COW_SETTINGS, ...also]) {
            const entry = config.settingsMap[id];
            if (!entry) continue;
            const input = document.getElementById(id);
            if (!input) continue;
            if (entry.type === 'checkbox') {
                input.checked = entry.isTrue ?? false;
            } else {
                input.value = entry.value ?? '';
                // The second display handleSettingChange keeps beside a slider or a color picker
                const valueDisplay = document.getElementById(`${id}_value`);
                if (valueDisplay) valueDisplay.textContent = entry.value ?? '';
                const textInput = document.getElementById(`${id}_text`);
                if (textInput) textInput.value = entry.value ?? '';
            }
        }
    }

    /**
     * Find setting definition by ID
     * @param {string} settingId - Setting ID
     * @returns {Object|null} Setting definition
     */
    findSettingDef(settingId) {
        for (const group of Object.values(settingsGroups)) {
            if (group.settings[settingId]) {
                return group.settings[settingId];
            }
        }
        return null;
    }

    /**
     * Cleanup for full shutdown (not character switching)
     * Unregisters event listeners and removes all DOM elements
     */
    cleanup() {
        // Clean up DOM elements first
        this.cleanupDOM();

        this.cancelPendingSettingsFilter();

        if (this.characterSwitchHandler) {
            dataManager.off('character_initialized', this.characterSwitchHandler);
            this.characterSwitchHandler = null;
        }

        pformancePanel.leaveTabCensus();

        this._stopWatchingDamagedRecords?.();
        this._stopWatchingDamagedRecords = null;
        this._stopWatchingSettingsLoss?.();
        this._stopWatchingSettingsLoss = null;
        closeSettingsHistory();

        this.timerRegistry.clearAll();
    }
}

const settingsUI = new SettingsUI();

export default settingsUI;
