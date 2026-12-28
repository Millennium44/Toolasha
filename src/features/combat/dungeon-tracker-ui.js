/**
 * Dungeon Tracker UI Core
 * Main orchestrator for dungeon tracker UI display
 * Coordinates state, chart, history, and interaction modules
 */

import dungeonTracker from './dungeon-tracker.js';
import { recordingAttempts } from './dungeon-run-attempt-setting.js';
import dungeonTrackerChatAnnotations from './dungeon-tracker-chat-annotations.js';
import { startReopenButton, stopReopenButton, syncReopenButton } from './dungeon-tracker-reopen-button.js';
import dungeonTrackerUIState from './dungeon-tracker-ui-state.js';
import DungeonTrackerUIChart from './dungeon-tracker-ui-chart.js';
import DungeonTrackerUIHistory from './dungeon-tracker-ui-history.js';
import DungeonTrackerUIInteractions from './dungeon-tracker-ui-interactions.js';
import DungeonRoiBoardUI from './dungeon-roi-board-ui.js';
import dungeonTrackerStorage, {
    filterRunsForCharacter,
    currentCharacter,
    minMaxOf,
} from './dungeon-tracker-storage.js';
import {
    historyAvgWaveMs,
    historyCumulativeProfile,
    limitToAverageWindow,
    normalizeAverageWindow,
    splitPacePercent,
    pacePercent,
    paceChip,
} from './dungeon-pace.js';
import { estimateKeyRunway, entryKeysPerClear } from './dungeon-key-runway.js';
import dataManager from '../../core/data-manager.js';
import config from '../../core/config.js';
import {
    ALL_ZONES_SNAPSHOT_KEY,
    ALL_ZONES_SNAPSHOT_STORE,
    ALL_ZONES_SNAPSHOT_SAVED_EVENT,
} from '../../utils/all-zones-snapshot.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { applyTouchTarget } from '../../utils/touch-target.js';
import { characterKey } from '../../utils/character-key.js';
import { onSyncPullApplied } from '../../utils/sync-merge-registry.js';
import { isClearRun, runLengthMs, summarizeAttempts, runsForDungeonTier } from '../../utils/dungeon-run-result.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { KEY_PRICING_SETTING } from '../../utils/key-cost.js';
import { timeReadable } from '../../utils/formatters.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { registerFloatingPanel, unregisterFloatingPanel } from '../../utils/panel-z-index.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';

/**
 * Settings the ROI board's numbers are priced under — not its naming, which
 * the board never displays (see dungeon-roi-board-ui.js's `livePricing`).
 */
const ROI_PRICING_SETTING_KEYS = Object.freeze([
    'profitCalc_pricingMode',
    ...PATIENT_TICK_SETTING_KEYS,
    IRONCOW_VALUATION_SETTING,
    KEY_PRICING_SETTING,
]);

class DungeonTrackerUI {
    constructor() {
        this.container = null;
        this.updateInterval = null;
        this.isInitialized = false; // Guard against multiple initializations
        this.timerRegistry = createTimerRegistry();

        // Module references (initialized in initialize())
        this.state = dungeonTrackerUIState;
        this.chart = null;
        this.history = null;
        this.interactions = null;
        this.roiBoard = null;

        // Callback references for cleanup
        this.dungeonUpdateHandler = null;
        this.characterSwitchingHandler = null;
        // Unregister functions for the ROI-pricing config listeners set up in
        // initialize()
        this.pricingChangeUnregisters = [];
        // The clears the key-runway estimate averages, read once per history refresh so the
        // 1 Hz tick can re-price the estimate against a changing key count without a storage read
        this.keyRunwayClears = null;
    }

    /**
     * Initialize UI
     */
    async initialize() {
        // Prevent multiple initializations (memory leak protection)
        if (this.isInitialized) {
            console.warn('[Toolasha Dungeon Tracker UI] Already initialized, skipping duplicate initialization');
            return;
        }
        this.isInitialized = true;

        registerCommand({
            name: 'Dungeon Tracker',
            hint: 'Runs, clear times and what they dropped',
            run: () => this.toggle(),
        });

        // Load saved state.
        //
        // `isInitialized` is set *before* this await, so a `character_switching`
        // teardown landing inside the read never made the re-initialise
        // early-return. Instead the resumed tail ran on top of a `cleanup()` that
        // had already nulled the handler fields: it built a second
        // `#mwi-dungeon-tracker` container and stored a fresh `onUpdate` handler
        // and a fresh 1 Hz interval into the very fields the teardown had just
        // cleared, so the previous pair could never be unregistered. One live
        // leak per switch, accumulating — the "removing all (memory leak
        // detected)" warning below is this being observed after the fact.
        const ticket = captureOwner(this);
        await this.state.load();
        // Guards the whole resumed tail, not just the next statement: everything
        // from here to the end of initialize() registers something.
        if (!stillOurs(ticket)) return;

        // Initialize modules with formatTime function
        this.chart = new DungeonTrackerUIChart(this.state, this.formatTime.bind(this));
        this.history = new DungeonTrackerUIHistory(this.state, this.formatTime.bind(this));
        this.interactions = new DungeonTrackerUIInteractions(this.state, this.chart, this.history);
        this.roiBoard = new DungeonRoiBoardUI(this.state);

        // The ROI board prices every row live (market prices, patient ticks);
        // updateRoiBoard() already no-ops while the section is collapsed, so
        // this only redraws when there is something on screen to go stale.
        for (const key of ROI_PRICING_SETTING_KEYS) {
            this.pricingChangeUnregisters.push(
                config.onSettingChange(key, () => {
                    // Every one but the key mode also has the chest values recomputed a moment later
                    if (key !== KEY_PRICING_SETTING) this.awaitingValues = true;
                    return this.updateRoiBoard();
                })
            );
        }

        // Chest and token values are recomputed a moment after a pricing change: draw again when that is done
        // (only the recompute a setting change asked for: market price moves recompute them too)
        const onValuesRecomputed = () => {
            if (!this.awaitingValues) return undefined;
            this.awaitingValues = false;
            return this.updateRoiBoard();
        };
        dataManager.on('expected_value_initialized', onValuesRecomputed);
        this.pricingChangeUnregisters.push(() => dataManager.off('expected_value_initialized', onValuesRecomputed));

        // The key runway averages the same clears as the header, so a changed
        // average window has to rebuild its cached clears, not wait for a completion.
        this.pricingChangeUnregisters.push(
            config.onSettingChange('dungeonTrackerAverageWindow', () => {
                if (!this.container) return;
                return this.refreshHistoryAndStats();
            })
        );

        // The board's sim clear time, food, XP and gold come from the all-zones
        // snapshot, read only when it draws. A sync pull that rewrites this
        // character's snapshot no longer forces a reload, so redraw an open board.
        this.pricingChangeUnregisters.push(
            onSyncPullApplied((written) => {
                const landed = written?.[ALL_ZONES_SNAPSHOT_STORE] || [];
                if (!landed.includes(characterKey(ALL_ZONES_SNAPSHOT_KEY))) return;
                return this.updateRoiBoard();
            })
        );

        // The same for a snapshot this page's own combat sim just stored: nothing else tells an open board
        // that a "Sim All Dungeons" pass finished, so it kept its dashes until it was collapsed and reopened.
        // updateRoiBoard() draws nothing while the section is collapsed, and cleanup() removes this listener.
        const onSnapshotSaved = () => this.updateRoiBoard();
        dataManager.on(ALL_ZONES_SNAPSHOT_SAVED_EVENT, onSnapshotSaved);
        this.pricingChangeUnregisters.push(() => dataManager.off(ALL_ZONES_SNAPSHOT_SAVED_EVENT, onSnapshotSaved));

        // Set up history delete/import callbacks — both change the stored
        // history out from under whatever is on screen, so both redraw it.
        //
        // Both callbacks close over `this` (the panel), not the `this.history`
        // instance that hands them out, so `this.history` below always reads
        // whatever cleanup() currently holds. A delete/import that started
        // before a character switch can still be resolving its own await when
        // cleanup() runs: it nulls `this.history` synchronously, but the old
        // history instance's in-flight call can still reach the end of its
        // method and fire the callback afterwards. `this.history.dispose()`
        // guards the import path against that on its own side (its stored
        // `this.disposed` flag), but the delete path fires straight off an
        // awaited `deleteRun()` with no such check — this null check is what
        // stops that callback from calling back into a torn-down panel, on
        // either path, regardless of which side of the call a future change
        // forgets to guard.
        this.history.onDelete(() => {
            if (!this.history) return;
            return this.refreshAfterStoredRunsChange();
        });
        this.history.onImport(() => {
            if (!this.history) return;
            return this.refreshAfterStoredRunsChange();
        });

        // Create UI elements
        this.createUI();

        // Hide UI initially - only show when dungeon is active
        this.hide();

        // Store callback reference for cleanup
        this.dungeonUpdateHandler = (currentRun, completedRun) => {
            syncReopenButton();
            if (completedRun) {
                // Dungeon completed - trigger chat annotation update regardless of UI setting
                this.timerRegistry.scheduleTimeout(() => dungeonTrackerChatAnnotations.annotateAllMessages(), 200);
            }

            // Check if UI is enabled before updating the panel. getSetting, not
            // isFeatureEnabled: this key is not in the legacy features map, so
            // isFeatureEnabled fell through to true and the checkbox did nothing
            if (!config.getSetting('dungeonTrackerUI')) {
                this.hide();
                return;
            }

            if (completedRun && !dungeonTracker.getPendingDungeon()?.betweenRuns) {
                // The dungeon action is over: its last run just finished
                this.dismissed = null;
                this.hide();
            } else if (currentRun) {
                // Dungeon in progress
                if (this.isDismissedFor(currentRun)) {
                    // Closed by the player: stay closed for this action, but keep
                    // the hidden panel drawn so Ctrl+K reopens it current
                    this.update(currentRun);
                    return;
                }
                this.show();
                this.update(currentRun);
            } else {
                // A dungeon may be running with no run to show for it yet — page
                // load part-way through, with nothing restorable saved. Say which
                // dungeon, provisionally, rather than showing an empty screen for
                // the thirty-odd seconds until the next wave starts.
                const pending = dungeonTracker.getPendingDungeon();
                if (pending) {
                    // Between two runs of a repeating dungeon is the same action:
                    // a dismissal holds through the gap
                    if (this.isDismissedFor(pending)) {
                        this.showPending(pending);
                        return;
                    }
                    this.show();
                    this.showPending(pending);
                } else {
                    this.dismissed = null;
                    this.hide();
                }
            }
        };

        // Register for dungeon tracker updates
        dungeonTracker.onUpdate(this.dungeonUpdateHandler);

        // The on-screen way back after the × (Ctrl+K's toggle), beside Per-player while a dungeon runs
        startReopenButton({
            shouldShow: () =>
                Boolean(config.getSetting('dungeonTrackerUI')) &&
                Boolean(dungeonTracker.getCurrentRun() || dungeonTracker.getPendingDungeon()),
            onPress: () => this.toggle(),
        });

        // Start update loop (updates current wave time every second)
        this.startUpdateLoop();

        // Store listener reference for cleanup
        this.characterSwitchingHandler = () => {
            this.cleanup();
        };

        dataManager.on('character_switching', this.characterSwitchingHandler);
    }

    /**
     * Create UI elements
     */
    createUI() {
        // Create container
        this.container = document.createElement('div');
        this.container.id = 'mwi-dungeon-tracker';

        // Apply saved position or default
        this.state.updatePosition(this.container);

        // Add HTML structure
        this.container.innerHTML = `
            <div id="mwi-dt-header" style="
                background: #2d3748;
                border-radius: 6px 6px 0 0;
                cursor: move;
                user-select: none;
            ">
                <!-- Header Line 1: Dungeon Name + Current Time + Wave -->
                <div style="
                    display: flex;
                    align-items: center;
                    padding: 6px 10px;
                ">
                    <div style="flex: 1;">
                        <span id="mwi-dt-dungeon-name" style="font-weight: bold; font-size: 14px; color: #4a9eff;">
                            Loading...
                        </span>
                    </div>
                    <div style="flex: 0; padding: 0 10px; white-space: nowrap;">
                        <span id="mwi-dt-time-label" style="font-size: 12px; color: #aaa;" title="Time since dungeon started">Elapsed: </span>
                        <span id="mwi-dt-current-time" style="font-size: 13px; color: #fff; font-weight: bold;">
                            00:00
                        </span>
                    </div>
                    <div style="flex: 1; display: flex; gap: 8px; align-items: center; justify-content: flex-end;">
                        <span id="mwi-dt-wave-counter" style="font-size: 13px; color: #aaa;">
                            Wave 1/50
                        </span>
                        <button id="mwi-dt-reset-position-btn" style="
                            background: none;
                            border: none;
                            color: #aaa;
                            cursor: pointer;
                            font-size: 13px;
                            padding: 0 4px;
                            line-height: 1;
                        " title="Reset panel position and size">⌖</button>
                        <button id="mwi-dt-collapse-btn" style="
                            background: none;
                            border: none;
                            color: #aaa;
                            cursor: pointer;
                            font-size: 16px;
                            padding: 0 4px;
                            line-height: 1;
                        " title="Collapse/Expand">▼</button>
                        <button id="mwi-dt-close-btn" style="
                            background: none;
                            border: none;
                            color: #aaa;
                            cursor: pointer;
                            font-size: 16px;
                            padding: 0 4px;
                            line-height: 1;
                            flex-shrink: 0;
                            min-width: 28px;
                            min-height: 28px;
                        " title="Close (reopen from Ctrl+K)">×</button>
                    </div>
                </div>

                <!-- Header Line 2: Stats (always visible) -->
                <div id="mwi-dt-header-stats" style="
                    display: flex;
                    justify-content: center;
                    align-items: center;
                    padding: 4px 10px 6px 10px;
                    font-size: 12px;
                    color: #ccc;
                    gap: 12px;
                ">
                    <span>Last Run: <span id="mwi-dt-header-last" style="color: #fff; font-weight: bold;">--:--</span></span>
                    <span>|</span>
                    <span>Avg Run: <span id="mwi-dt-header-avg" style="color: #fff; font-weight: bold;">--:--</span></span>
                    <span>|</span>
                    <span>Runs: <span id="mwi-dt-header-runs" style="color: #fff; font-weight: bold;">0</span></span>
                    <span>|</span>
                    <span>Keys: <span id="mwi-dt-header-keys" style="color: #fff; font-weight: bold;">0</span><span id="mwi-dt-header-keys-runway" style="color: #aaa;"></span></span>
                    <span id="mwi-dt-pace" style="display: none; font-weight: bold;"></span>
                    <span id="mwi-dt-filter-indicator" style="
                        display: none;
                        align-items: center;
                        gap: 3px;
                        background: rgba(255, 193, 7, 0.18);
                        color: #ffc107;
                        border: 1px solid rgba(255, 193, 7, 0.5);
                        border-radius: 10px;
                        padding: 1px 8px;
                        font-size: 10px;
                        font-weight: bold;
                        cursor: pointer;
                    " title="Run history filters are active — click to clear">&#x1F50D; Filtered</span>
                </div>
            </div>

            <div id="mwi-dt-content" style="padding: 12px 20px; display: flex; flex-direction: column; gap: 12px; flex: 1 1 auto; min-height: 0; overflow-y: auto;">
                <!-- Progress bar -->
                <div>
                    <div style="background: #333; border-radius: 4px; height: 20px; position: relative; overflow: hidden;">
                        <div id="mwi-dt-progress-bar" style="
                            background: linear-gradient(90deg, #4a9eff 0%, #6eb5ff 100%);
                            height: 100%;
                            width: 0%;
                            transition: width 0.3s ease;
                        "></div>
                        <div style="
                            position: absolute;
                            top: 0;
                            left: 0;
                            right: 0;
                            bottom: 0;
                            display: flex;
                            align-items: center;
                            justify-content: center;
                            font-size: 11px;
                            font-weight: bold;
                            text-shadow: 0 1px 2px rgba(0,0,0,0.8);
                        " id="mwi-dt-progress-text">0%</div>
                    </div>
                </div>

                <!-- Run-level stats (2x2 grid) -->
                <div style="display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; font-size: 11px; color: #ccc; padding-top: 4px; border-top: 1px solid #444;">
                    <div style="text-align: center;">
                        <div style="color: #aaa; font-size: 10px;">Avg Run</div>
                        <div id="mwi-dt-avg-time" style="color: #fff; font-weight: bold;">--:--</div>
                    </div>
                    <div style="text-align: center;">
                        <div style="color: #aaa; font-size: 10px;">Last Run</div>
                        <div id="mwi-dt-last-time" style="color: #fff; font-weight: bold;">--:--</div>
                    </div>
                    <div style="text-align: center;">
                        <div style="color: #aaa; font-size: 10px;">Fastest Run</div>
                        <div id="mwi-dt-fastest-time" style="color: #5fda5f; font-weight: bold;">--:--</div>
                    </div>
                    <div style="text-align: center;">
                        <div style="color: #aaa; font-size: 10px;">Slowest Run</div>
                        <div id="mwi-dt-slowest-time" style="color: #ff6b6b; font-weight: bold;">--:--</div>
                    </div>
                    <div class="mwi-dt-attempt-stat" style="text-align: center; display: none;" title="Failed runs out of clears plus fails. Canceled runs are not failures and are left out.">
                        <div style="color: #aaa; font-size: 10px;">Fail Rate</div>
                        <div id="mwi-dt-fail-rate" style="color: #ffb84d; font-weight: bold;">--</div>
                    </div>
                    <div class="mwi-dt-attempt-stat" style="text-align: center; display: none;" title="All the time spent, failed and canceled runs included, divided by the clears it bought. Avg Run stays clears only.">
                        <div style="color: #aaa; font-size: 10px;">Time per Clear</div>
                        <div id="mwi-dt-time-per-clear" style="color: #fff; font-weight: bold;">--:--</div>
                    </div>
                </div>

                <!-- Keys section (collapsible placeholder) -->
                <div id="mwi-dt-keys-section" style="padding-top: 8px; border-top: 1px solid #444;">
                    <div id="mwi-dt-keys-header" style="
                        display: flex;
                        justify-content: space-between;
                        align-items: center;
                        cursor: pointer;
                        padding: 4px 0;
                        font-size: 12px;
                        color: #ccc;
                    ">
                        <span>Keys: <span id="mwi-dt-character-name">Loading...</span> (<span id="mwi-dt-self-keys">0</span>)</span>
                        <span id="mwi-dt-keys-toggle" style="font-size: 10px;">▼</span>
                    </div>
                    <div id="mwi-dt-keys-list" style="
                        display: none;
                        padding: 8px 0;
                        font-size: 11px;
                        color: #ccc;
                    ">
                        <!-- Keys will be populated dynamically -->
                    </div>
                </div>

                <!-- Run history section (unified with grouping/filtering) -->
                <div style="padding-top: 8px; border-top: 1px solid #444;">
                    <div id="mwi-dt-run-history-header" style="
                        display: flex;
                        justify-content: space-between;
                        align-items: center;
                        cursor: pointer;
                        padding: 4px 0;
                        margin-bottom: 8px;
                    ">
                        <span style="font-size: 12px; font-weight: bold; color: #ccc;">Run History <span id="mwi-dt-run-history-toggle" style="font-size: 10px;">▼</span></span>
                        <div style="display: flex; gap: 4px;">
                            <button id="mwi-dt-backfill-btn" style="
                                background: none;
                                border: 1px solid #4a9eff;
                                color: #4a9eff;
                                cursor: pointer;
                                font-size: 11px;
                                padding: 2px 8px;
                                border-radius: 3px;
                                font-weight: bold;
                            " title="Scan party chat and import historical runs">⟳ Backfill</button>
                            <button id="mwi-dt-avg-reset" style="
                                background: none;
                                border: 1px solid #deb887;
                                color: #deb887;
                                cursor: pointer;
                                font-size: 11px;
                                padding: 2px 8px;
                                border-radius: 3px;
                                font-weight: bold;
                            " title="Start the party-chat average for this dungeon from here. Keeps every run and every run number — only the average changes.">⚑ Avg from here</button>
                            <button id="mwi-dt-clear-all" style="
                                background: none;
                                border: 1px solid #ff6b6b;
                                color: #ff6b6b;
                                cursor: pointer;
                                font-size: 11px;
                                padding: 2px 8px;
                                border-radius: 3px;
                                font-weight: bold;
                            " title="Delete all run history">🗑 Clear history</button>
                        </div>
                    </div>

                    <!-- Grouping and filtering controls -->
                    <div id="mwi-dt-controls" style="
                        display: none;
                        padding: 8px 0;
                        font-size: 11px;
                        color: #ccc;
                        border-bottom: 1px solid #444;
                        margin-bottom: 8px;
                    ">
                        <div style="margin-bottom: 6px;">
                            <label style="margin-right: 6px;">Group by:</label>
                            <select class="toolasha-select" id="mwi-dt-group-by" style="
                                background: #333;
                                color: #fff;
                                border: 1px solid #555;
                                border-radius: 3px;
                                padding: 2px 4px;
                                font-size: 11px;
                            ">
                                <option value="team">Team</option>
                                <option value="dungeon">Dungeon</option>
                            </select>
                        </div>
                        <div style="display: flex; flex-wrap: wrap; gap: 6px 12px;">
                            <div style="max-width: 100%;">
                                <label style="margin-right: 6px;">Dungeon:</label>
                                <select class="toolasha-select" id="mwi-dt-filter-dungeon" style="
                                    background: #333;
                                    color: #fff;
                                    border: 1px solid #555;
                                    border-radius: 3px;
                                    padding: 2px 4px;
                                    font-size: 11px;
                                    min-width: 100px;
                                    max-width: 100%;
                                ">
                                    <option value="all">All Dungeons</option>
                                </select>
                            </div>
                            <div style="max-width: 100%;">
                                <label style="margin-right: 6px;">Tier:</label>
                                <select class="toolasha-select" id="mwi-dt-filter-tier" style="
                                    background: #333;
                                    color: #fff;
                                    border: 1px solid #555;
                                    border-radius: 3px;
                                    padding: 2px 4px;
                                    font-size: 11px;
                                    min-width: 80px;
                                    max-width: 100%;
                                ">
                                    <option value="all">All Tiers</option>
                                </select>
                            </div>
                            <div style="max-width: 100%;">
                                <label style="margin-right: 6px;">Team:</label>
                                <select class="toolasha-select" id="mwi-dt-filter-team" style="
                                    background: #333;
                                    color: #fff;
                                    border: 1px solid #555;
                                    border-radius: 3px;
                                    padding: 2px 4px;
                                    font-size: 11px;
                                    min-width: 100px;
                                    max-width: 100%;
                                ">
                                    <option value="all">All Teams</option>
                                </select>
                            </div>
                            <div style="max-width: 100%;">
                                <label style="margin-right: 6px;">Character:</label>
                                <select class="toolasha-select" id="mwi-dt-filter-character" style="
                                    background: #333;
                                    color: #fff;
                                    border: 1px solid #555;
                                    border-radius: 3px;
                                    padding: 2px 4px;
                                    font-size: 11px;
                                    min-width: 100px;
                                    max-width: 100%;
                                ">
                                    <option value="mine">This character</option>
                                    <option value="all">All characters</option>
                                </select>
                            </div>
                        </div>
                    </div>

                    <div id="mwi-dt-run-list" style="
                        display: none;
                        max-height: 200px;
                        overflow-y: auto;
                        font-size: 11px;
                        color: #ccc;
                    ">
                        <!-- Run list populated dynamically -->
                        <div style="color: #888; font-style: italic; text-align: center; padding: 8px;">No runs yet</div>
                    </div>
                </div>

                <!-- ROI board section (collapsible): every dungeon × tier, in gold/hr -->
                <div style="padding-top: 8px; border-top: 1px solid #444;">
                    <div id="mwi-dt-roi-header" style="
                        display: flex;
                        justify-content: space-between;
                        align-items: center;
                        cursor: pointer;
                        padding: 4px 0;
                        margin-bottom: 8px;
                    " title="Every dungeon and tier side by side: measured clear times where you have runs, the combat sim where you do not, keys, tokens, chest EV and gold per hour">
                        <span style="font-size: 12px; font-weight: bold; color: #ccc;">💰 ROI Board <span id="mwi-dt-roi-toggle" style="font-size: 10px;">▶</span></span>
                    </div>
                    <div id="mwi-dt-roi-container" style="display: none; font-size: 11px; color: #ccc; overflow-x: auto;">
                        <!-- Board populated when opened -->
                    </div>
                </div>

                <!-- Run Chart section (collapsible) -->
                <div style="padding-top: 8px; border-top: 1px solid #444;">
                    <div id="mwi-dt-chart-header" style="
                        display: flex;
                        justify-content: space-between;
                        align-items: center;
                        cursor: pointer;
                        padding: 4px 0;
                        margin-bottom: 8px;
                    ">
                        <span style="font-size: 12px; font-weight: bold; color: #ccc;">📊 Run Chart <span id="mwi-dt-chart-toggle" style="font-size: 10px;">▼</span></span>
                        <button id="mwi-dt-chart-popout-btn" style="
                            background: none;
                            border: 1px solid #4a9eff;
                            color: #4a9eff;
                            cursor: pointer;
                            font-size: 11px;
                            padding: 2px 8px;
                            border-radius: 3px;
                            font-weight: bold;
                        " title="Pop out chart">⇱ Pop-out</button>
                    </div>
                    <div id="mwi-dt-chart-container" style="
                        display: block;
                        height: 300px;
                        position: relative;
                    ">
                        <canvas id="mwi-dt-chart-canvas"></canvas>
                    </div>
                </div>
            </div>
        `;

        // Under a finger these two are too small to hit; a tighter gap gives the dungeon name its room back
        const resetButton = this.container.querySelector('#mwi-dt-reset-position-btn');
        applyTouchTarget(resetButton, this.container.querySelector('#mwi-dt-collapse-btn'));
        if (resetButton && hasCoarsePointer()) resetButton.parentElement.style.gap = '2px';

        // Add to page
        document.body.appendChild(this.container);
        // Its own show() keeps it reachable, and a drag may leave it part way off on purpose
        registerFloatingPanel(this.container, { clampOnShow: false });

        // The × sits in the draggable header, so it must not start a drag (the
        // drag handler skips it by id) or reach the header's own handlers
        this.container.querySelector('#mwi-dt-close-btn')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.close();
        });

        // Setup all interactions with callbacks
        this.interactions.setupAll(this.container, {
            onUpdate: () => {
                const currentRun = dungeonTracker.getCurrentRun();
                if (currentRun) this.update(currentRun);
            },
            onUpdateChart: () => this.updateChart(),
            onUpdateHistory: () => this.refreshHistoryAndStats(),
            onUpdateRoi: () => this.updateRoiBoard(),
        });

        // Apply initial states
        this.interactions.applyInitialStates();
    }

    /**
     * Draw the provisional card for a dungeon that is running but not yet tracked.
     *
     * Name and tier only. Every figure that would need a run behind it — elapsed,
     * wave number, progress, pace — is blanked rather than guessed, and the note
     * in place of the wave counter says why.
     *
     * @param {{dungeonName: string, tier: number|null}} pending - From `getPendingDungeon`
     * @returns {Promise<void>}
     */
    async showPending(pending) {
        if (!this.container || !pending) return;

        if (pending.betweenRuns) {
            await this.showBetweenRuns(pending);
            return;
        }

        const ticket = captureOwner(this);
        const character = currentCharacter();

        // A dungeon in progress before tracking could see its first wave still
        // gets the header scoped to it, the same as a run being drawn live
        this.syncFilterScope(pending.dungeonName, pending.tier);

        const dungeonName = this.container.querySelector('#mwi-dt-dungeon-name');
        if (dungeonName) {
            dungeonName.textContent =
                pending.tier === null || pending.tier === undefined
                    ? pending.dungeonName
                    : `${pending.dungeonName} (T${pending.tier})`;
        }

        const waveCounter = this.container.querySelector('#mwi-dt-wave-counter');
        if (waveCounter) {
            waveCounter.textContent = 'waiting for next wave';
            waveCounter.title = 'This run was already under way when the page loaded';
        }

        const timeLabel = this.container.querySelector('#mwi-dt-time-label');
        if (timeLabel) {
            timeLabel.textContent = 'Elapsed: ';
            timeLabel.title = 'Not known yet — this run started before the page loaded';
        }

        const currentTime = this.container.querySelector('#mwi-dt-current-time');
        if (currentTime) currentTime.textContent = '--:--';

        const progressBar = this.container.querySelector('#mwi-dt-progress-bar');
        if (progressBar) progressBar.style.width = '0%';
        const progressText = this.container.querySelector('#mwi-dt-progress-text');
        if (progressText) progressText.textContent = '';

        const paceElement = this.container.querySelector('#mwi-dt-pace');
        if (paceElement) paceElement.style.display = 'none';

        // The card above is blanked for the run itself, but Last/Avg/Runs and the
        // history list are not: a panel opened mid-run (page load, or the panel
        // reopened) used to leave them at their pre-render placeholder ('--:--',
        // 0 runs, empty list) until the next 1 Hz tick redrew them.
        try {
            const drawn = await this.drawHistoryStats(ticket, character, pending);
            if (!drawn) return;
            await this.updateRunHistory(ticket, character);
            await this.updateRoiBoard();
        } catch (error) {
            console.error('[Toolasha Dungeon Tracker UI] Pending-run history failed to draw:', error);
        }
    }

    /**
     * Draw the gap between two runs of a repeating dungeon action.
     *
     * The run just finished is already in history, so Last/Avg/Runs are redrawn
     * to include it; the next run has not sent its wave 1, so there is no elapsed
     * time, wave or pace to show yet, and the card says the next run is starting
     * rather than blinking the panel off for those few seconds.
     *
     * @param {{dungeonName: string, tier: number|null}} pending - From `getPendingDungeon`
     * @returns {Promise<void>}
     */
    async showBetweenRuns(pending) {
        const ticket = captureOwner(this);
        const character = currentCharacter();

        // The next run is the same dungeon+tier as the one that just finished —
        // keep the header scoped to it through the gap
        this.syncFilterScope(pending.dungeonName, pending.tier);

        const dungeonName = this.container.querySelector('#mwi-dt-dungeon-name');
        if (dungeonName) {
            dungeonName.textContent =
                pending.tier === null || pending.tier === undefined
                    ? pending.dungeonName
                    : `${pending.dungeonName} (T${pending.tier})`;
        }

        const waveCounter = this.container.querySelector('#mwi-dt-wave-counter');
        if (waveCounter) {
            waveCounter.textContent = 'next run starting…';
            waveCounter.title = 'The last run finished; the next one begins with its first wave';
        }

        const timeLabel = this.container.querySelector('#mwi-dt-time-label');
        if (timeLabel) {
            timeLabel.textContent = 'Elapsed: ';
            timeLabel.title = '';
        }

        const currentTime = this.container.querySelector('#mwi-dt-current-time');
        if (currentTime) currentTime.textContent = '00:00';

        const progressBar = this.container.querySelector('#mwi-dt-progress-bar');
        if (progressBar) progressBar.style.width = '0%';
        const progressText = this.container.querySelector('#mwi-dt-progress-text');
        if (progressText) progressText.textContent = '';

        const paceElement = this.container.querySelector('#mwi-dt-pace');
        if (paceElement) paceElement.style.display = 'none';

        try {
            const drawn = await this.drawHistoryStats(ticket, character, pending);
            if (!drawn) return;
            await this.updateRunHistory(ticket, character);
            await this.updateRoiBoard();
        } catch (error) {
            console.error('[Toolasha Dungeon Tracker UI] Between-runs history failed to draw:', error);
        }
    }

    /**
     * Point the Dungeon/Tier/Team history filters at this run
     * (`state.autoScopeToRun` decides what a hand pick keeps), and sync the
     * change into the dropdowns, the "Filtered" chip and storage. Called from a
     * live run's 1 Hz tick, from the page-load "waiting for next wave" card and
     * from the gap between two runs of a repeating dungeon — everywhere the
     * panel is shown a dungeon+tier to point the header at.
     *
     * Idempotent: `autoScopeToRun` only reports a change the first time it sets
     * a value, so repeat calls for the same run do nothing.
     * @param {string|null|undefined} dungeonName - The run's dungeon name
     * @param {number|string|null|undefined} tier - The run's tier
     * @param {string|null} [teamKey] - The run's team; omitted by the pending and between-runs cards
     * @returns {boolean} True if a filter's value moved, so what is listed by it is out of date
     */
    syncFilterScope(dungeonName, tier, teamKey = null) {
        // 'Unknown' is the placeholder used before the dungeon is resolved — not
        // a dungeon to scope to
        if (!this.container || !dungeonName || dungeonName === 'Unknown') return false;
        const values = () => [this.state.filterDungeon, this.state.filterTier, this.state.filterTeam].join('|');
        const before = values();
        if (!this.state.autoScopeToRun(dungeonName, tier, teamKey)) return false;

        const ensureOptionAndSelect = (selectEl, value, label) => {
            if (!selectEl) return;
            if (![...selectEl.options].some((option) => option.value === value)) {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = label;
                selectEl.add(option);
            }
            selectEl.value = value;
        };
        ensureOptionAndSelect(
            this.container.querySelector('#mwi-dt-filter-dungeon'),
            this.state.filterDungeon,
            this.state.filterDungeon
        );
        ensureOptionAndSelect(
            this.container.querySelector('#mwi-dt-filter-tier'),
            this.state.filterTier,
            `T${this.state.filterTier}`
        );
        ensureOptionAndSelect(
            this.container.querySelector('#mwi-dt-filter-team'),
            this.state.filterTeam,
            this.state.filterTeam
        );

        this.state.save();
        this.interactions?.updateFilterIndicator?.();
        // Only the remembered run or a manual flag moved: nothing drawn depends on those
        if (values() === before) return false;
        // Mirror the dropdown listeners' manual-change path: the scope actually
        // moved, so the expanded chart (still showing the previous dungeon/tier)
        // needs the same redraw a hand-picked filter change gets.
        this.updateChart();
        return true;
    }

    /**
     * Update UI with current run data
     * @param {Object} run - Current run state
     * @param {boolean} refreshHistory - Also refresh stored-history stats and the run list (skip on 1 Hz tick)
     */
    async update(run, refreshHistory = true) {
        if (!run || !this.container) {
            return;
        }

        // Who this draw is for, settled before the first await rather than
        // after it. Everything below the `getAllRuns()` read — the narrowing,
        // the pace chip, the run list, the ROI board — is a claim about one
        // character, and a switch landing inside that read used to move the
        // answer out from under all four while the run being drawn stayed the
        // departing character's.
        const ticket = captureOwner(this);
        const character = currentCharacter();

        // Point the history filters at this run before drawing anything below
        const scopeMoved = this.syncFilterScope(run.dungeonName, run.tier, run.teamKey);

        // Update dungeon name and tier
        const dungeonName = this.container.querySelector('#mwi-dt-dungeon-name');
        if (dungeonName) {
            // A run picked up part-way through says so next to the name: its
            // figures cover the tail of the run, not the whole of it
            // ...unless the party's chat gave the run's real start back, in which
            // case it is a whole run again and says nothing special here.
            const partial =
                run.joinedMidRun && run.joinedAtWave && !run.startRecovered ? ` · joined W${run.joinedAtWave}` : '';
            if (run.dungeonName && run.tier !== null) {
                dungeonName.textContent = `${run.dungeonName} (T${run.tier})${partial}`;
            } else {
                dungeonName.textContent = 'Dungeon Loading...';
            }
        }

        // Update wave counter
        const waveCounter = this.container.querySelector('#mwi-dt-wave-counter');
        if (waveCounter) {
            if (run.maxWaves) {
                waveCounter.textContent = `Wave ${run.currentWave}/${run.maxWaves}`;
                waveCounter.title = '';
            } else {
                // maxWaves not known yet: clear any leftover gap text ("next run
                // starting…") rather than let it linger over the new run.
                waveCounter.textContent = '';
                waveCounter.title = '';
            }
        }

        // Update current elapsed time
        const currentTime = this.container.querySelector('#mwi-dt-current-time');
        if (currentTime && run.totalElapsed !== undefined) {
            currentTime.textContent = this.formatTime(run.totalElapsed);
        }

        // Update time label based on hibernation detection
        const timeLabel = this.container.querySelector('#mwi-dt-time-label');
        if (timeLabel) {
            // A run joined part-way has no known start, and this figure is only
            // how long we have been watching. Labelled as such — the alternative
            // was a wave-48 Pirate Cove claiming to be ninety seconds old.
            if (run.elapsedIsSinceNoticed) {
                timeLabel.textContent = 'Watched: ';
                timeLabel.title = run.joinedAtWave
                    ? `Time since Toollennium picked this run up at wave ${run.joinedAtWave} — not the run's duration`
                    : "Time since Toollennium picked this run up — not the run's duration";
            } else if (run.startRecovered) {
                // A whole run again, timed from the server's own timestamp for its
                // start. The tooltip says where that start came from; the label
                // does not, because the figure means what it always means.
                timeLabel.textContent = 'Elapsed: ';
                timeLabel.title = run.joinedAtWave
                    ? `Time since this run started — start recovered from the party chat log after joining at wave ${run.joinedAtWave}`
                    : 'Time since this run started — start recovered from the party chat log';
            } else if (run.hibernationDetected && run.elapsedFromPartyChat) {
                // Only when the figure really is a party chat timestamp's. A solo
                // run has no such timestamps, and saying otherwise is how an
                // eleven-minute run came to read "Chat: 92:39".
                timeLabel.textContent = 'Chat: ';
                timeLabel.title = 'Using party chat timestamps (computer sleep detected)';
            } else {
                timeLabel.textContent = 'Elapsed: ';
                timeLabel.title = 'Time since dungeon started';
            }
        }

        // Update progress bar
        const progressBar = this.container.querySelector('#mwi-dt-progress-bar');
        const progressText = this.container.querySelector('#mwi-dt-progress-text');
        if (progressBar && progressText && run.maxWaves) {
            const percent = Math.round((run.currentWave / run.maxWaves) * 100);
            progressBar.style.width = `${percent}%`;
            progressText.textContent = `${percent}%`;
        }

        // Get character name from dataManager
        let characterName = dataManager.characterData?.character?.name;

        if (!characterName && run.keyCountsMap) {
            // Fallback: use first player name from key counts
            const playerNames = Object.keys(run.keyCountsMap);
            if (playerNames.length > 0) {
                characterName = playerNames[0];
            }
        }

        if (!characterName) {
            characterName = 'You'; // Final fallback
        }

        // Update character name in Keys section
        const characterNameElement = this.container.querySelector('#mwi-dt-character-name');
        if (characterNameElement) {
            characterNameElement.textContent = characterName;
        }

        // Update header keys (always visible) - show current key count from current run
        const headerKeys = this.container.querySelector('#mwi-dt-header-keys');
        if (headerKeys) {
            const currentKeys = (run.keyCountsMap && run.keyCountsMap[characterName]) || 0;
            headerKeys.textContent = currentKeys.toLocaleString();
        }
        this.drawKeyRunway(run, characterName);

        // Update Keys section with party member key counts
        this.updateKeysDisplay(run.keyCountsMap || {}, characterName);

        // Stored history only changes on completion/backfill/delete/filter change, so skip
        // the IndexedDB read and run-list DOM rebuild on the 1 Hz tick
        if (!refreshHistory) {
            // The list is filtered by what just moved, and no tracker event may follow to redraw it
            if (scopeMoved) await this.updateRunHistory(ticket, character);
            return;
        }

        const drawn = await this.drawHistoryStats(ticket, character, run);
        if (!drawn) return;

        // Pace against stored history — always your own runs for this dungeon,
        // unfiltered by the panel's history filters, since "vs your avg" is a
        // claim about you and this dungeon whatever the list below is showing.
        //
        // The average window and the reset marker are not history filters
        // though: they are what "your avg" now means, the same redefinition the
        // chat line and the header above already honour, so pace honours them
        // too rather than measuring against a lifetime nobody else is quoting.
        this.updatePaceChip(run, drawn.allRuns, drawn.averageLimits, character);

        // Keys cost one clear each, so the runway reads the same stored clears
        this.keyRunwayClears = this.pickKeyRunwayClears(run, drawn.allRuns, drawn.averageLimits);
        this.drawKeyRunway(run, characterName);

        // Update run history list
        await this.updateRunHistory(ticket, character);

        // The board reads the same runs; a completed run moves its row
        await this.updateRoiBoard();
    }

    /**
     * Draw the stored-history figures: header Last/Avg/Runs and the stats grid.
     *
     * Shared by a live run's draw and the gap between two runs of a repeating
     * dungeon, where there is no run to draw but the one just finished has
     * already joined history.
     *
     * @param {Object} ticket - From `captureOwner`, taken before any await
     * @param {{id: string|null, name: string|null}} character - Whose history this is
     * @param {{dungeonName: string, tier: number|null}|null} [liveScope] - The dungeon+tier the
     *   panel is showing, when it is a run's. Defaults to the tracker's current or pending run.
     *   With one, Last/Avg/Runs and the stats grid are the player's own runs of that dungeon and
     *   tier whatever the Dungeon/Tier/Team filters say; without, the filters decide, except that
     *   only a hand-picked Team narrows these figures.
     * @returns {Promise<{allRuns: Array<Object>, averageLimits: Object}|null>} What was read,
     *   or null when a character switch tore the panel down mid-read
     */
    async drawHistoryStats(ticket, character, liveScope) {
        const live =
            liveScope === undefined
                ? dungeonTracker.getCurrentRun?.() || dungeonTracker.getPendingDungeon?.()
                : liveScope;
        const scope =
            live && live.dungeonName && live.dungeonName !== 'Unknown'
                ? { dungeonName: live.dungeonName, tier: live.tier ?? null }
                : null;
        // Fetch run statistics - respect ALL filters to match chart exactly
        let stats, lastRunTime;

        // Get all runs and apply filters (EXACT SAME LOGIC as chart)
        // Through the store's memory, which a run just completed has already
        // joined — the write behind it is debounced. Failed and canceled
        // attempts come too when they are being recorded, for the fail figures
        // alone: every other figure here is a clear's.
        const withAttempts = recordingAttempts();
        const readRuns = await dungeonTrackerStorage.getAllRunsOrNull({ includeAttempts: withAttempts });
        // null is a store that could not be read, which is not "no runs"
        const readFailed = readRuns === null;
        const storedRuns = readRuns ?? [];
        const allRuns = withAttempts ? storedRuns.filter(isClearRun) : storedRuns;
        // A switch landing inside that read has already torn the panel down —
        // `this.container`, `this.history` and `this.roiBoard` are null and the
        // figures below would be the departing character's run measured against
        // the arriving character's history. Leave what is on screen alone; the
        // arriving character's own initialize() draws its panel.
        if (!stillOurs(ticket)) return null;
        // The run store is shared across characters on purpose (see
        // dungeon-tracker-storage.js); this is where "how am I doing" narrows
        // it back to the character asking
        let attempts = filterRunsForCharacter(storedRuns, this.state.filterCharacter, character);

        if (scope) {
            // The run on screen: this player's runs of this dungeon and tier, by
            // the rule the pace chip uses (a dungeon whose runs are all untiered
            // is read untiered). Not the history filters, which with Dungeon on
            // 'All' averaged every dungeon together under one dungeon's name.
            attempts = runsForDungeonTier(filterRunsForCharacter(storedRuns, 'mine', character), scope);
        } else {
            // Apply dungeon filter
            if (this.state.filterDungeon !== 'all') {
                attempts = attempts.filter((r) => r.dungeonName === this.state.filterDungeon);
            }

            // Apply tier filter (a specific tier excludes untiered runs)
            if (this.state.filterTier !== 'all') {
                attempts = attempts.filter((r) => String(r.tier) === this.state.filterTier);
            }

            // A team the filters took from the last run narrows the list and chart, not these figures
            if (this.state.filterTeam !== 'all' && this.state.isTeamFilterManual) {
                attempts = attempts.filter((r) => r.teamKey === this.state.filterTeam);
            }
        }

        // Clears only from here on, but for the fail figures
        const runHistory = withAttempts ? attempts.filter(isClearRun) : attempts;

        // How far back an average may look, read from the one setting and the
        // one marker map the chat annotation reads — so the panel's average and
        // the chat line's cannot disagree about the same history. Both default
        // to "everything", which is what these figures have always been.
        const averageLimits = {
            windowSize: normalizeAverageWindow(config.getSetting('dungeonTrackerAverageWindow')),
            baselines: (await dungeonTrackerStorage.getAverageBaselines?.()) || null,
        };
        // Second suspension point, same teardown: every line below writes into
        // `this.container`, which cleanup() has nulled by now
        if (!stillOurs(ticket)) return null;

        // Calculate stats from filtered runs
        if (runHistory.length > 0) {
            // Sort by timestamp (descending for most recent first)
            runHistory.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

            // A record of no length is listed and counted, but is no time. Dropped before the window is cut, as
            // the chat line's average drops it
            const timed = runHistory.filter((r) => runLengthMs(r) !== null);
            const durations = timed.length > 0 ? timed.map(runLengthMs) : [0];

            // Only the average is windowed. The count, the fastest and the
            // slowest are claims about the whole list the panel is showing and
            // stay that way; "Avg Run" is the figure the chat line prints
            // beside every run, and the two have to agree.
            const averaged = limitToAverageWindow(timed, averageLimits).map(runLengthMs);
            const total = averaged.reduce((sum, d) => sum + d, 0);
            // minMaxOf, not a spread into Math.min/max — see its own doc for
            // why a large enough run history throws a RangeError instead of
            // answering
            const { min: fastestTime, max: slowestTime } = minMaxOf(durations);

            stats = {
                totalRuns: runHistory.length,
                // Nothing inside the window is no average at all, and the
                // header blanks to '--:--' rather than claiming a run took 0s
                avgTime: averaged.length > 0 ? Math.floor(total / averaged.length) : 0,
                fastestTime,
                slowestTime,
            };

            lastRunTime = durations[0]; // First run after sorting (most recent)
        } else {
            // No runs match filters
            stats = { totalRuns: 0, avgTime: 0, fastestTime: 0, slowestTime: 0 };
            lastRunTime = 0;
        }

        // Say what the three header figures count
        const headerStats = this.container.querySelector('#mwi-dt-header-stats');
        if (headerStats) {
            headerStats.title = scope
                ? `${scope.dungeonName}${scope.tier === null ? '' : ` T${scope.tier}`}, your runs`
                : '';
        }

        // Update header stats (always visible)
        const headerLast = this.container.querySelector('#mwi-dt-header-last');
        if (headerLast) {
            headerLast.textContent = lastRunTime > 0 ? this.formatTime(lastRunTime) : '--:--';
        }

        const headerAvg = this.container.querySelector('#mwi-dt-header-avg');
        if (headerAvg) {
            headerAvg.textContent = stats.avgTime > 0 ? this.formatTime(stats.avgTime) : '--:--';
        }

        const headerRuns = this.container.querySelector('#mwi-dt-header-runs');
        if (headerRuns) {
            headerRuns.textContent = readFailed ? '--' : stats.totalRuns.toString();
        }

        // Update run-level stats in content area (2x2 grid)
        const avgTime = this.container.querySelector('#mwi-dt-avg-time');
        if (avgTime) {
            avgTime.textContent = stats.avgTime > 0 ? this.formatTime(stats.avgTime) : '--:--';
        }

        const lastTime = this.container.querySelector('#mwi-dt-last-time');
        if (lastTime) {
            lastTime.textContent = lastRunTime > 0 ? this.formatTime(lastRunTime) : '--:--';
        }

        const fastestTime = this.container.querySelector('#mwi-dt-fastest-time');
        if (fastestTime) {
            fastestTime.textContent = stats.fastestTime > 0 ? this.formatTime(stats.fastestTime) : '--:--';
        }

        const slowestTime = this.container.querySelector('#mwi-dt-slowest-time');
        if (slowestTime) {
            slowestTime.textContent = stats.slowestTime > 0 ? this.formatTime(stats.slowestTime) : '--:--';
        }

        this.drawAttemptStats(withAttempts ? summarizeAttempts(attempts) : null);

        return { allRuns, averageLimits };
    }

    /**
     * Draw the fail rate and time per clear, or hide them when failed runs are
     * not being recorded.
     * @param {Object|null} summary - From `summarizeAttempts`, or null to hide
     */
    drawAttemptStats(summary) {
        for (const cell of this.container.querySelectorAll('.mwi-dt-attempt-stat')) {
            cell.style.display = summary ? '' : 'none';
        }
        if (!summary) return;

        const failRate = this.container.querySelector('#mwi-dt-fail-rate');
        if (failRate) {
            failRate.textContent =
                summary.failRate === null
                    ? '--'
                    : `${Math.round(summary.failRate * 100)}% (${summary.fails}/${summary.clears + summary.fails})`;
        }

        const timePerClear = this.container.querySelector('#mwi-dt-time-per-clear');
        if (timePerClear) {
            timePerClear.textContent = summary.timePerClearMs > 0 ? this.formatTime(summary.timePerClearMs) : '--:--';
        }
    }

    /**
     * Draw or hide the pace chip: this run's average wave time against the
     * stored average for the same dungeon. No history, or a run too young to
     * have a pace, draws nothing rather than a guess.
     *
     * @param {Object} run - Current run state, from `getCurrentRun`
     * @param {Array<Object>} allRuns - Every stored run, unfiltered
     * @param {Object} [averageLimits] - How far "your avg" may look back:
     *   `windowSize` runs, starting after the `baselines` marker
     * @param {{id: string|null, name: string|null}} [character] - Whose pace this is.
     *   Passed in rather than read here: update() settled it before its storage
     *   read, and this runs after it, so reading it again would measure the
     *   departing character's run against the arriving character's history.
     */
    updatePaceChip(run, allRuns, averageLimits = {}, character = currentCharacter()) {
        const paceElement = this.container?.querySelector('#mwi-dt-pace');
        if (!paceElement) return;

        let chip = null;
        // A partial run's wave count is not its position in the dungeon: two waves
        // timed at wave 50 would be compared against the first two of a whole run.
        if (config.getSetting('dungeonPace') && !run.joinedMidRun) {
            const mine = filterRunsForCharacter(allRuns, 'mine', character);
            const identity = {
                dungeonName: run.dungeonName,
                tier: run.tier,
                maxWaves: run.maxWaves,
                windowSize: averageLimits.windowSize,
                baselines: averageLimits.baselines,
            };

            // Split time first: cumulative so far against the stored cumulative
            // at this wave, honest at any point in a run. The plain per-wave
            // average compares the easy early waves against a whole-run figure
            // and read +50% at wave 10; it stays as the fallback until history
            // holds per-wave times (chat-backfilled runs never will).
            const profile = historyCumulativeProfile(mine, identity);
            let percent = splitPacePercent(run.waveTimes, profile, run.wavesCompleted);
            if (percent === null) {
                const history = historyAvgWaveMs(mine, identity);
                // Over the waves cleared, not the entries timed: a missed completion runs two
                // waves into one entry, and `run.avgWaveTime` would read slow for the whole run
                const timed = run.waveTimes?.length && run.wavesCompleted > 0;
                const liveAvg = timed
                    ? run.waveTimes.reduce((sum, t) => sum + t, 0) / run.wavesCompleted
                    : run.avgWaveTime;
                percent = pacePercent(liveAvg, history, run.wavesCompleted);
            }
            chip = paceChip(percent);
        }

        if (!chip) {
            paceElement.style.display = 'none';
            return;
        }

        paceElement.style.display = 'inline';
        paceElement.textContent = chip.text;
        paceElement.style.color = chip.tone === 'good' ? '#5fda5f' : chip.tone === 'bad' ? '#ff6b6b' : '#aaa';
        paceElement.title =
            "This run's average wave time against your stored average for this dungeon and tier. Green is faster than your history.";
    }

    /**
     * The stored clears the key-runway estimate averages: this dungeon and tier with this exact
     * team, whoever is looking at the panel. Failed and canceled attempts are excluded (a key is
     * spent by a clear). Runs timed by the client's own clock, which can include sleep, are used only
     * when the team has no server-timed clear (a solo player's whole history).
     * @param {Object} run - Current run state
     * @param {Array<Object>} allRuns - Every stored run
     * @param {Object} [averageLimits] - The header average's window and reset baselines; the
     *   runway averages the same clears the header does
     * @returns {{dungeonName: string, tier: *, teamKey: string, clears: Array<Object>}}
     */
    pickKeyRunwayClears(run, allRuns, averageLimits = {}) {
        const teamKey = dungeonTrackerStorage.getTeamKey([...Object.keys(run.keyCountsMap || {})]);
        const clears = allRuns.filter(
            (r) =>
                r.dungeonName === run.dungeonName &&
                (r.tier ?? null) === (run.tier ?? null) &&
                r.teamKey === teamKey &&
                isClearRun(r)
        );
        // Server-timed clears where there are any; a solo player's runs are all
        // client-timed (`validated: false`, no party timestamps to check) and are
        // fallen back to only when there is nothing better — the rule
        // `plausibleMaxRunMs` applies, so a solo player still gets a runway.
        const serverTimed = clears.filter((r) => r.validated !== false);
        return {
            dungeonName: run.dungeonName,
            tier: run.tier ?? null,
            teamKey,
            clears: limitToAverageWindow(serverTimed.length ? serverTimed : clears, averageLimits),
        };
    }

    /**
     * Write the "(~time)" estimate beside the Keys figure, or clear it. Cleared when the setting is
     * off, the character has no keys, the cached clears belong to a different dungeon, tier or
     * team, or there are too few clears to estimate from.
     * @param {Object} run - Current run state
     * @param {string} characterName - Whose key count to price
     */
    drawKeyRunway(run, characterName) {
        const runway = this.container?.querySelector('#mwi-dt-header-keys-runway');
        if (!runway) return;

        let estimate = null;
        const cache = this.keyRunwayClears;
        if (config.getSetting('dungeonKeyRunway') && cache) {
            const teamKey = dungeonTrackerStorage.getTeamKey([...Object.keys(run.keyCountsMap || {})]);
            const sameScope =
                cache.dungeonName === run.dungeonName && cache.tier === (run.tier ?? null) && cache.teamKey === teamKey;
            const keys = (run.keyCountsMap && run.keyCountsMap[characterName]) || 0;
            if (sameScope) {
                // Keys go one per regular chest, and a small party is paid more of them
                const keysPerClear = entryKeysPerClear(
                    run.dungeonHrid,
                    run.tier ?? null,
                    Object.keys(run.keyCountsMap || {}).length || 1
                );
                if (keysPerClear !== null) estimate = estimateKeyRunway(cache.clears, keys, keysPerClear);
            }
        }

        runway.textContent = estimate ? ` (~${timeReadable(Math.round(estimate.seconds))})` : '';
        runway.title = estimate
            ? `Estimated time until your keys run out, based on your last ${estimate.sampleSize} clears of this dungeon with this team. Assumes no new keys.`
            : '';
    }

    /**
     * Update Keys section display
     * @param {Object} keyCountsMap - Map of player names to key counts
     * @param {string} characterName - Current character name
     */
    updateKeysDisplay(keyCountsMap, characterName) {
        // Update self key count in header
        const selfKeyCount = keyCountsMap[characterName] || 0;
        const selfKeysElement = this.container.querySelector('#mwi-dt-self-keys');
        if (selfKeysElement) {
            selfKeysElement.textContent = selfKeyCount.toString();
        }

        // A collapsed list is invisible; rebuilding its rows every tick is DOM
        // work nobody sees. The next tick after expanding rebuilds it fresh.
        if (!this.state.isKeysExpanded) return;

        // Update expanded keys list
        const keysList = this.container.querySelector('#mwi-dt-keys-list');
        if (!keysList) return;

        // Clear existing content
        keysList.innerHTML = '';

        // Get all players sorted (current character first, then alphabetically)
        const playerNames = Object.keys(keyCountsMap).sort((a, b) => {
            if (a === characterName) return -1;
            if (b === characterName) return 1;
            return a.localeCompare(b);
        });

        if (playerNames.length === 0) {
            keysList.innerHTML =
                '<div style="color: #888; font-style: italic; text-align: center; padding: 8px;">No key data yet</div>';
            return;
        }

        // Build player list HTML
        playerNames.forEach((playerName) => {
            const keyCount = keyCountsMap[playerName];
            const isCurrentPlayer = playerName === characterName;

            const row = document.createElement('div');
            row.style.display = 'flex';
            row.style.justifyContent = 'space-between';
            row.style.alignItems = 'center';
            row.style.padding = '4px 8px';
            row.style.borderBottom = '1px solid #333';

            const nameSpan = document.createElement('span');
            nameSpan.textContent = playerName;
            nameSpan.style.color = isCurrentPlayer ? '#4a9eff' : '#ccc';
            nameSpan.style.fontWeight = isCurrentPlayer ? 'bold' : 'normal';

            const keyCountSpan = document.createElement('span');
            keyCountSpan.textContent = keyCount.toLocaleString();
            keyCountSpan.style.color = '#fff';
            keyCountSpan.style.fontWeight = 'bold';

            row.appendChild(nameSpan);
            row.appendChild(keyCountSpan);
            keysList.appendChild(row);
        });
    }

    /**
     * Update run history display
     *
     * @param {Object} [ticket] - From `captureOwner`, when the caller already
     *   holds one (the pending-card and between-runs draws do); a fresh one is
     *   taken otherwise
     * @param {{id: string|null, name: string|null}} [character] - Whose stats
     *   to redraw on a filter reset when there is no current run
     */
    async updateRunHistory(ticket = captureOwner(this), character = currentCharacter()) {
        await this.history.update(this.container);
        if (!stillOurs(ticket)) return;
        // A stale filter reset to 'all' while the list was built: everything else
        // that reads the filters was drawn before that, so bring it level and save
        if (!this.history.consumeFilterReset?.()) return;
        this.state.save();
        this.interactions?.updateFilterIndicator?.();
        this.updateChart();
        const run = dungeonTracker.getCurrentRun();
        if (run) {
            await this.update(run);
            return;
        }
        // No live run to redraw through update() — this is the pending card (a
        // dungeon running but not yet tracked) or the gap between two runs of a
        // repeating dungeon. Both draw Last/Avg/Runs through drawHistoryStats,
        // which the list rebuild above has not touched, so it is left showing
        // the stale filter's figures (often zeros) unless redrawn here too.
        await this.drawHistoryStats(ticket, character);
    }

    /**
     * Refresh the run list plus filter-dependent stats (full update when a run is active)
     */
    async refreshHistoryAndStats() {
        const currentRun = dungeonTracker.getCurrentRun();
        if (currentRun) {
            await this.update(currentRun);
        } else {
            await this.updateRunHistory();
        }
    }

    /**
     * Refresh after a delete or a JSON backup import: the run list, and —
     * unconditionally — the header's Last/Avg/Runs figures and an open chart.
     *
     * `refreshHistoryAndStats()` alone is not enough here. With a run active
     * it calls `update()`, which always redraws those; but with none active
     * it calls `updateRunHistory()`, which only redraws them when rebuilding
     * the list also reset a stale dungeon/tier/team filter — which a delete or
     * an import usually does not. Left to `refreshHistoryAndStats()` alone, the
     * list below would show the change while the header above and any open
     * chart kept showing whatever they held before it.
     * @returns {Promise<void>}
     */
    async refreshAfterStoredRunsChange() {
        await this.refreshHistoryAndStats();
        const ticket = captureOwner(this);
        if (!stillOurs(ticket)) return;
        await this.drawHistoryStats(ticket, currentCharacter());
        if (!stillOurs(ticket)) return;
        await this.updateChart();
    }

    /**
     * Redraw the ROI board, when it is open. A closed board is not drawn: it
     * prices four reward tables and costs eight keys each time, which is cheap
     * but not free on a one-second panel.
     */
    async updateRoiBoard() {
        if (!this.state.isRoiExpanded || !this.roiBoard || !this.container) return;
        try {
            await this.roiBoard.render(this.container);
        } catch (error) {
            console.error('[Toolasha Dungeon Tracker UI] ROI board failed to draw:', error);
        }
    }

    /**
     * Update chart display
     *
     * Covers the inline chart section and, independently, a popped-out modal
     * chart: `chart.render()` only ever touches `chartInstance`, so a scope
     * change (`syncFilterScope`) that fires this while the modal is open used
     * to leave the modal showing the previous dungeon/tier until it was closed
     * and reopened.
     */
    async updateChart() {
        if (this.state.isChartExpanded) {
            await this.chart.render(this.container);
        }
        if (this.chart?.closeModal) {
            const modalCanvas = document.getElementById('mwi-dt-chart-modal-canvas');
            if (modalCanvas) await this.chart.renderModalChart(modalCanvas);
        }
    }

    /**
     * Show the UI
     */
    show() {
        if (this.container) {
            const wasHidden = this.container.style.display === 'none';
            // Flex, not block: the panel is a column whose content area scrolls inside its height cap
            this.container.style.display = 'flex';
            // Hidden, it had no width to measure, so nothing before this could place it. Only then: this runs on
            // every update, and must not undo a drag
            if (wasHidden) this.interactions?.keepOnScreen({ fit: true });
        }
    }

    /**
     * Show it if it is hidden, hide it if it is up.
     *
     * The tracker shows itself when a dungeon starts and hides when one
     * ends, which is right for a tracker and leaves no way to go and look at
     * the last run's figures. This is that way, and it is a toggle rather
     * than a show because the same gesture is what you reach for to dismiss
     * what it summoned.
     */
    toggle() {
        if (!this.container) return;
        if (this.container.style.display !== 'none') {
            this.close();
            return;
        }
        // Asked for by hand: a dismissal no longer applies
        this.dismissed = null;
        this.show();
        // A dungeon running (or about to be tracked) is drawn by its own events
        // and 1 Hz tick; with none, nothing else will ever draw the panel
        if (dungeonTracker.getCurrentRun()) return;
        const pending = dungeonTracker.getPendingDungeon();
        if (pending) {
            this.showPending(pending);
            return;
        }
        this.showIdle();
    }

    /**
     * Draw the panel for a player who opened it with no dungeon running: the
     * card and Keys line read as idle rather than as the build-time
     * placeholders (or the last run's figures), and the header stats, run list
     * and its Export/Import bar come from stored history, which until now only
     * a live run or a filter change ever drew.
     *
     * The card is written before the first await so a run starting meanwhile
     * simply draws over it; what the awaits draw is stored history, true either way.
     *
     * @returns {Promise<void>}
     */
    async showIdle() {
        if (!this.container) return;
        const ticket = captureOwner(this);
        const character = currentCharacter();
        // No run is on screen, so a pick made now is not one made before its team was known
        this.state.runTeamUnknown = false;

        const setText = (selector, text) => {
            const element = this.container.querySelector(selector);
            if (element) element.textContent = text;
        };
        setText('#mwi-dt-dungeon-name', 'No dungeon running');
        setText('#mwi-dt-wave-counter', '');
        setText('#mwi-dt-time-label', 'Elapsed: ');
        setText('#mwi-dt-current-time', '--:--');
        setText('#mwi-dt-progress-text', '');
        const waveCounter = this.container.querySelector('#mwi-dt-wave-counter');
        if (waveCounter) waveCounter.title = '';
        const timeLabel = this.container.querySelector('#mwi-dt-time-label');
        if (timeLabel) timeLabel.title = '';
        const progressBar = this.container.querySelector('#mwi-dt-progress-bar');
        if (progressBar) progressBar.style.width = '0%';
        const paceElement = this.container.querySelector('#mwi-dt-pace');
        if (paceElement) paceElement.style.display = 'none';

        // Keys are only ever known from a run's party, so an idle panel claims none
        const characterName = dataManager.characterData?.character?.name || character?.name || 'You';
        setText('#mwi-dt-character-name', characterName);
        this.updateKeysDisplay({}, characterName);
        setText('#mwi-dt-self-keys', '--');
        setText('#mwi-dt-header-keys', '--');
        this.keyRunwayClears = null;
        this.drawKeyRunway({}, characterName);

        try {
            const drawn = await this.drawHistoryStats(ticket, character);
            if (!drawn) return;
            await this.updateRunHistory(ticket, character);
            if (!stillOurs(ticket)) return;
            await this.updateRoiBoard();
        } catch (error) {
            console.error('[Toolasha Dungeon Tracker UI] Idle history failed to draw:', error);
        }
    }

    /**
     * What a dismissal is keyed on: the dungeon and tier of the action running.
     * @param {{dungeonName?: string, tier?: number|null}} run - A run or the pending card
     * @returns {string}
     */
    dismissalKey(run) {
        return `${run?.dungeonName ?? ''}|${run?.tier ?? ''}`;
    }

    /**
     * Whether the player closed the panel for the action this run belongs to.
     * A different dungeon or tier is a new action and clears the dismissal.
     * @param {{dungeonName?: string, tier?: number|null}} run - A run or the pending card
     * @returns {boolean}
     */
    isDismissedFor(run) {
        if (!this.dismissed) return false;
        if (this.dismissed.key === this.dismissalKey(run)) return true;
        this.dismissed = null;
        return false;
    }

    /**
     * The player closing the panel (the × or Ctrl+K on an open panel). With a
     * dungeon running the panel stays closed until that action ends or the
     * player opens it again; recording is not the panel's and never stops.
     * Held in memory only: a reload or character switch starts fresh.
     */
    close() {
        const live = dungeonTracker.getCurrentRun() || dungeonTracker.getPendingDungeon();
        this.dismissed = live ? { key: this.dismissalKey(live) } : null;
        this.hide();
    }

    /**
     * Hide the UI
     */
    hide() {
        if (this.container) {
            this.container.style.display = 'none';
        }
    }

    /**
     * Start the update loop (updates current wave time every second)
     */
    startUpdateLoop() {
        // Clear existing interval
        if (this.updateInterval) {
            clearInterval(this.updateInterval);
        }

        // Update every second (light tick only — history/stats refresh on tracker events)
        this.updateInterval = setInterval(() => {
            if (document.hidden) return;
            const currentRun = dungeonTracker.getCurrentRun();
            if (currentRun) {
                this.update(currentRun, false);
            }
        }, 1000);

        this.timerRegistry.registerInterval(this.updateInterval);
    }

    /**
     * Cleanup for character switching
     */
    cleanup() {
        noteTeardown(this);
        try {
            unregisterCommand('Dungeon Tracker');
            stopReopenButton();
            this.keyRunwayClears = null;
            this.dismissed = null;
            // Immediately hide UI to prevent visual artifacts during character switch
            this.hide();

            if (this.dungeonUpdateHandler) {
                dungeonTracker.offUpdate(this.dungeonUpdateHandler);
                this.dungeonUpdateHandler = null;
            }

            if (this.characterSwitchingHandler) {
                dataManager.off('character_switching', this.characterSwitchingHandler);
                this.characterSwitchingHandler = null;
            }

            this.pricingChangeUnregisters.forEach((unregister) => unregister());
            this.pricingChangeUnregisters = [];

            // Clear update interval
            if (this.updateInterval) {
                clearInterval(this.updateInterval);
                this.updateInterval = null;
            }

            this.timerRegistry.clearAll();

            // Force remove ALL dungeon tracker containers (handles duplicates from memory leak)
            const allContainers = document.querySelectorAll('#mwi-dungeon-tracker');
            if (allContainers.length > 1) {
                console.warn(
                    `[Toolasha Dungeon Tracker UI] Found ${allContainers.length} UI containers, removing all (memory leak detected)`
                );
            }
            allContainers.forEach((container) => container.remove());

            if (this.container) {
                unregisterFloatingPanel(this.container);
            }

            if (this.interactions && this.interactions.cleanup) {
                this.interactions.cleanup();
            }

            // Clear instance reference
            this.container = null;

            // Clean up module references. The chart section is disposed rather
            // than just destroyed: a render still parked on its stored-run read
            // would otherwise resume and construct a fresh Chart.js instance
            // against the canvas of the panel just removed, on a section object
            // no one holds any more — a live rAF loop and resize observer that
            // nothing can ever destroy, one per switch that lands in the window.
            if (this.chart) {
                if (this.chart.dispose) this.chart.dispose();
                this.chart = null;
            }
            // Disposed for the same reason the chart section is above: it
            // owns a hidden file-input appended straight to document.body
            // (dungeon-tracker-ui-history.js#triggerImportBackup), which
            // nothing else on this teardown path ever removes.
            if (this.history) {
                if (this.history.dispose) this.history.dispose();
                this.history = null;
            }
            if (this.interactions) {
                this.interactions = null;
            }
            this.roiBoard = null;

            // Reset initialization flag
            this.isInitialized = false;
        } catch (error) {
            console.error('[Dungeon Tracker UI] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Format time in milliseconds to MM:SS
     * @param {number} ms - Time in milliseconds
     * @returns {string} Formatted time
     */
    formatTime(ms) {
        const totalSeconds = Math.floor(ms / 1000);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
}

const dungeonTrackerUI = new DungeonTrackerUI();

export default dungeonTrackerUI;
