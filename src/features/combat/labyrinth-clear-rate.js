/**
 * Labyrinth Clear Rate Calculator
 * Shows expected clear time and success rate on labyrinth skilling and combat room tiles.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import dataManager from '../../core/data-manager.js';
import { blockHeldKey } from '../../utils/action-press.js';
import { clockOffsetMs, localTimeOf } from '../../core/server-clock.js';
import {
    createPathStepper,
    findLabyrinthPanel,
    findNextFloorTile,
    findRoomCell,
    installPointerShield,
    parseGamePath,
} from './labyrinth-path-stepper.js';
import webSocketHook from '../../core/websocket.js';
import marketAPI from '../../api/marketplace.js';
import {
    buildPlayerDTO,
    buildGameDataPayload,
    applyLoadoutSnapshotToDTO,
    getLabyrinthMonsters,
    getCommunityBuffs,
    getGuildBuffDetailMap,
    applyGuildBuffLevel,
} from '../combat-sim/combat-sim-adapter.js';
import { runLabyrinthSimulation, getMaxWorkers } from '../combat-sim/combat-sim-runner.js';
import { buildCommunityBuffsForSkill } from '../combat-sim/skilling-sim-helpers.js';
import { wilsonInterval } from '../combat-sim/engine/wilson.js';
import Monster from '../combat-sim/engine/monster.js';
import { setGameData } from '../combat-sim/engine/game-data.js';
import loadoutSnapshot from './loadout-snapshot.js';
import { talismanBonusesOf } from '../../utils/talisman-bonuses.js';
import { multipliesActionExperience } from '../../utils/action-experience.js';
import {
    SKILLING_CHALLENGE_BASE_RATE,
    challengeSuccessFromTotals,
    challengeDoubleProgressFromTotals,
} from '../../utils/skilling-success.js';
import { parseEquipmentChallengeSuccess, parseEquipmentChallengeDoubleProgress } from '../../utils/equipment-parser.js';
import { LOADOUT_ONLY_ABILITIES } from './labyrinth-fingerprint.js';
import { hasCoarsePointer, isMobileMode } from '../../utils/mobile.js';
import { formatRelativeTime, formatKMB } from '../../utils/formatters.js';
import { combatLevel as computeCombatLevel, COMBAT_SKILLS } from '../../utils/combat-level.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import labyrinthRoomLogs from './labyrinth-room-logs.js';
import { isFromActiveSocket, isLabyrinthFightActive } from './labyrinth-activity.js';
import { getAnnotationContainer, pruneEmptyAnnotationContainers } from './labyrinth-annotations.js';
import {
    estimateLiveClearChance,
    fightStartedAt,
    FIGHT_TIMEOUT_SECONDS,
    MIN_ELAPSED_SECONDS,
} from './labyrinth-live-combat.js';
import { isFreshLabyrinthFight } from './labyrinth-fight-log.js';

import { judgeRoom } from './labyrinth-outcome-log.js';
import {
    ROOM_DURATION,
    BASE_SKILLING_TIME,
    BASE_ENHANCING_TIME,
    enhancingLevelSpeed,
    fillEmptySlotsFromWorn,
    roomActionMs,
    roomAttempts,
    UPGRADE_STEP,
    UPGRADE_SUCCESS_STEP,
    UPGRADE_MAX_LEVEL,
    SKIP_THRESHOLD_RANGE,
    clampSuccessChance,
    roomXpPerHour,
    skillingRoomXp,
    labyrinthGridSize,
    hasExplorerPatch,
    hasExitPurityRunes,
    labyrinthRoomRewards,
} from './labyrinth-formulas.js';
import {
    BEACON_RADIUS,
    LABYRINTH_ENTRANCE,
    isRoomRevealed,
    computeLabyrinthPath,
    computeLabyrinthPathWithin,
    computeApproachPath,
    orderRouteFromStart,
    plannedShrouds,
    countDisjointRoutes,
    computeBeaconPlan,
    stageBeaconPlan,
    beaconsUsedOnFloor,
    orderBeaconsPathFirst,
    beaconOptionsKey,
    BEACON_PLAN_FOR_MAX,
} from './labyrinth-pathing.js';
import { parseLabyrinthActionName, monsterHridByName, liveClearDisplay } from './labyrinth-live-readout.js';
import {
    resolveSupplyHrids,
    readSupplyCounts,
    readRunSupplyCounts,
    readSupplyRowCounts,
    isLabyrinthRunActive,
    chooseSupplyCounts,
    bestOwnedTier,
    worstOwnedTier,
    clampToOwned,
    describeSupplyNeed,
    estimateRestockCost,
    restockCandidates,
    remainingWord,
    isBeaconReveal,
    entrySupplyCounts,
    labCapacity,
} from './labyrinth-supplies.js';
import { hiddenSimMethods } from './labyrinth-hidden-sims.js';
import { outcomeMethods } from './labyrinth-outcomes.js';
import { pastFightMethods } from './labyrinth-past-fights.js';
import { leftOutTotal } from './labyrinth-rules.js';
import {
    simCacheMethods,
    DEFAULT_SIM_PRECISION_PCT,
    UNCAPPED_MAX_SIM_TRIALS,
    gearChangedSince,
    GEAR_CHANGED_MARK,
    GEAR_CHANGED_DETAIL,
} from './labyrinth-sim-cache.js';
import { recommendationMethods, RECOMMEND_CLASS, RECOMMEND_CONTROLS_CLASS } from './labyrinth-recommendation.js';
import {
    toggleRoomDistribution,
    refreshRoomDistribution,
    destroyRoomDistribution,
} from './labyrinth-room-distribution.js';
import { createScaleControl } from './labyrinth-grid-scale.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { labyrinthCratesInForce, labyrinthRunStamp } from '../../utils/labyrinth-session.js';
import { readScopedChecked } from '../../utils/character-key.js';
import { getLiveFloor, isLedgerRecording } from './labyrinth-live-floor.js';
import { judgeSkip, SKIP_BEACONS_MAX_DEFAULT } from './labyrinth-skip-beacons.js';
import { usualBeacons } from './labyrinth-beacon-usual.js';

/**
 * Re-exported from the modules they now live in, so importers that have always
 * reached for them here keep working.
 */
export { SKIP_THRESHOLD_RANGE, labyrinthGridSize, labyrinthRoomRewards };
export { computeLabyrinthPath, computeApproachPath, countDisjointRoutes, computeBeaconPlan };

const BADGE_CLASS = 'mwi-labyrinth-clear';
const LIVE_PROGRESS_CLASS = 'mwi-labyrinth-live-progress';
const LIVE_PROGRESS_STALE_MS = 5000;
/** How far past a full room length a `timeoutAt` may sit before it is not trusted (clock skew, wrong room) */
const ROOM_DEADLINE_SLACK_MS = 5000;
const PREVIEW_ID = 'mwi-labyrinth-preview';
/**
 * DataManager events after which a tile badge's inputs may have changed. Teas,
 * drinks and food are deliberately absent: only crates supply consumable
 * effects in the labyrinth, and `_computeSkillingMetrics` reads none of them.
 */
const BUFF_INPUT_EVENTS = [
    'community_buffs_updated',
    'guild_buffs_updated',
    'house_rooms_updated',
    'achievement_buffs_updated',
    'moo_pass_buffs_updated',
    'equipment_buffs_updated',
    'skills_updated',
    // A no-loadout room fights with the worn ability kit and its triggers
    'abilities_updated',
    'combat_triggers_updated',
    'all_combat_triggers_updated',
    // A loadout that leaves a talisman slot blank fights with the talisman slotted there
    'talismans_updated',
];
/** How often the orphan check runs — slow on purpose, see `_previewWatchdogTick` */
const PREVIEW_WATCHDOG_MS = 500;
const TILE_BADGE_CLASS = 'mwi-labyrinth-tile-badge';

/**
 * Longest corner-badge reading, in characters, that fits a desktop tile: "100% 99s" and "99% 999+" (7) fit,
 * "100% 102s" and "100% 999+" (8) do not. Decided from the text, never measured.
 */
const CORNER_BADGE_MAX_CHARS = 7;

/**
 * Whether a clear badge must take the full-width strip form ("100|102s", no percent sign) rather than the
 * corner badge ("100% 102s"), because the corner form would run past its tile.
 * @param {number} pct - Whole-number clear percent
 * @param {string} etaText - The time reading, e.g. "102s" or "999+"
 * @returns {boolean}
 */
export function badgeNeedsStrip(pct, etaText) {
    return `${pct}%`.length + String(etaText).length > CORNER_BADGE_MAX_CHARS;
}
const ATTEMPT_BADGE_CLASS = 'mwi-labyrinth-attempt-badge';
const LIVE_COMBAT_CLASS = 'mwi-labyrinth-live-combat';
// inline-block + never-shrinking min-width so the readout keeps a stable
// footprint: the clear band flipping between "75–100%?" and "100%" (and the
// seconds ticking down) otherwise changes this element's width every second
// and reflows the whole centered header — most visibly on mobile.
// tabular-nums so the ticking digits themselves hold their width.
const LIVE_COMBAT_CSS =
    'color:#fff; font-size:0.875rem; display:inline-block; text-align:left; white-space:nowrap; ' +
    'font-variant-numeric:tabular-nums;';
const LIVE_PROGRESS_CSS = 'color:#fff; font-size:0.875rem;';
/** Combat ticks arrive ~3/s, so this only expires once the fight is over */
const LIVE_COMBAT_STALE_MS = 5000;
/** A player past this many swings was fighting before the first tick seen */
const OPENING_SWINGS = 2;
/** Ticks are far faster than anyone reads; the readout is drawn at this rate */
const LIVE_COMBAT_REDRAW_MS = 1000;
/** Replays per conditional estimate — each is only the seconds the fight has left */
const LIVE_SIM_TRIALS = 400;
/** How often a fight is replayed; between replays the extrapolation shows */
const LIVE_SIM_REFRESH_MS = 4000;
/**
 * A replay of the current fight owns the readout until the fight ends or it is
 * this old. Deliberately far longer than LIVE_SIM_REFRESH_MS: a replay that
 * runs slow (the grid's own path sims compete for the CPU) must not hand the
 * header back to an extrapolation that disagrees with it. The ceiling only
 * stops a broken replay path from freezing the figure.
 */
const LIVE_SIM_MAX_AGE_MS = 30000;
const TILE_CONTROLS_CLASS = 'mwi-labyrinth-tile-controls';

/** The beacon planner settings, editable from the toolbar's gear panel and the Settings page */
const BEACON_PLANNER_SETTINGS = [
    'labyrinthBeaconPriority',
    'labyrinthBeaconRoutes',
    'labyrinthBeaconNearExit',
    'labyrinthBeaconPathFirst',
];
/**
 * What the player chooses about the route, editable from the gear panel and the Settings page: the control's class
 * suffix, the setting, and its values with the default first
 */
const PATH_CHOICES = [
    {
        suffix: 'path-tie-break',
        settingId: 'labyrinthPathTieBreak',
        title:
            'What Path prefers between routes with the same shrouds and chests: fewer torches and then less ' +
            'expected fighting, or more hidden rooms uncovered, which can cost extra torches',
        choices: [
            ['time', 'Route: Faster'],
            ['reveals', 'Route: More reveals'],
        ],
    },
    {
        suffix: 'path-chests',
        settingId: 'labyrinthPathChests',
        title:
            'Which treasure rooms Path goes for: all that need no extra shroud, only those that add at most 2 rooms ' +
            'besides the chest, or none. One on the way out is always opened. In a run short on torches, extra shrouds ' +
            'may be spent on them',
        choices: [
            ['all', 'Chests: All'],
            ['near', 'Chests: Near the route'],
            ['none', 'Chests: None'],
        ],
    },
    {
        suffix: 'path-order',
        settingId: 'labyrinthPathOrder',
        title:
            'What Next takes first on the drawn route: the way to the exit and then the chests, or the nearest chests ' +
            'and then the rest of the way out. The route itself stays the same. Short of shrouds, the way out goes ' +
            'first when the torches may run out',
        choices: [
            ['exit', 'Order: Way out first'],
            ['chests', 'Order: Chests first'],
        ],
    },
];
/** A path choice's setting; the default when what is stored is none of its values */
const pathChoiceValue = ({ settingId, choices }) => {
    const stored = config.getSettingValue(settingId, choices[0][0]);
    return choices.some(([value]) => value === stored) ? stored : choices[0][0];
};
const PATH_OVERLAY_CLASS = 'mwi-labyrinth-path-overlay';
/** Wait after a beacon reveal before re-pathing, so the reveal's burst of updates (and the auto-calc it schedules) lands first */
const AUTO_PATH_DELAY_MS = 900;
/** A step hold that has outlasted this gives the buttons back, whatever the re-path is doing */
const STEP_HOLD_MAX_MS = 120000;

/** The room tooltips' headline row: one label, so the combat and skilling cards match */
const CLEAR_CHANCE_LABEL = 'Clear Chance';
const BEACON_OVERLAY_CLASS = 'mwi-labyrinth-beacon-overlay';
/** The light on the room the Next or Beacon step button acts on next */
const STEP_TARGET_CLASS = 'mwi-labyrinth-step-target';
/** Put on the game's row holding "N / M Entries" and "Max Path", so the two always sit one under the other */
const HEADER_STACK_CLASS = 'mwi-labyrinth-header-stack';
/** Put on the game's header row, so it stays one non-wrapping row: a grid with the stack and the Next Entry readout in column 1 and our toolbar in column 2 */
const HEADER_ROW_CLASS = 'mwi-labyrinth-header-row';
/** Put on the game's Next Entry readout in that row, so it sits as the third row under the stack */
const HEADER_NEXT_CLASS = 'mwi-labyrinth-header-next';
/** Room kept between the board and whatever it was pulled up beside */
const BOARD_LIFT_GAP_PX = 4;
const BEACON_COUNT_TITLE =
    'Beacons to place on this floor. Each new floor starts at your usual count there, or automatic (the fewest ' +
    'that cover a path to the exit) when too few runs are recorded. Type 0 for automatic on this floor.';
/** Width of the step buttons, so a changing label never moves the controls beside them */
const STEP_BUTTON_WIDTH_PX = 140; // longest: "Next ▸ shroud 12,12", "Use beacon ▸ 12,12", "Beacon room 12,12"
/** Fixed widths of the toolbar's other buttons whose label changes, for the same reason (bold 11 px text) */
const PATH_BUTTON_WIDTH_PX = 126; // "Path (waiting...)"
const CALC_BUTTON_WIDTH_PX = 96; // "Cancel 64/64"
const TOGGLE_BUTTON_WIDTH_PX = 88; // "▸ Labyrinth" / "▾ Labyrinth"
/** Held by every fixed-width button: the label is cut with an ellipsis, never wrapped or grown */
const FIXED_BUTTON_STYLE = 'box-sizing:border-box; overflow:hidden; text-overflow:ellipsis; text-align:center; ';
/** The Next button's background by the step it will press */
const NEXT_STEP_COLORS = {
    route: '#2e8b57',
    shroud: '#c0392b',
    beacon: '#16806a',
    'plan-beacons': '#16806a',
    // The game's own Next Floor tile is orange
    descend: '#d9822b',
    none: '#2e8b57',
};
/** How long after a labyrinth_updated the step buttons re-read the game panel, by then re-rendered */
const STEP_REFRESH_AFTER_UPDATE_MS = 200;
/** How often an armed step button re-reads whether the game still has the supply armed */
const STEP_ARMED_POLL_MS = 300;
/** The corner dot a covered room carries so a beacon's reach reads through a path tile's own border */
const BEACON_DOT_ATTR = 'data-beacon-dot';

class LabyrinthClearRate {
    constructor() {
        this.isInitialized = false;
        this.unregisterHandlers = [];
        // Settle-delay timers armed once the shared observer reports ready.
        // Held so `disable()` can cancel them: unregistering the ready handler
        // stops it firing again, but does nothing about a timer already armed.
        this.catchUpTimers = [];
        this.roomData = null;
        this.wsHandler = null;
        this.combatCache = new Map();
        // Bookkeeping the Map itself doesn't carry: when each entry was computed
        // and under which gear, so it can be written back out to the 'labyrinth'
        // store. Keyed the same as combatCache.
        this._combatCacheMeta = new Map();
        this._combatCacheLoaded = false;
        this.simQueue = [];
        this.simRunning = false;
        this.recommendations = new Map();
        this.recommendRunning = false;
        this._recommendTargetPct = 70;
        this._recommendBasis = 'winRate';
        this.liveProgressHandler = null;
        this.liveProgressTimeout = null;
        this.snapshotUpdateHandler = null;
        this._settingsFingerprint = null;
        this._snapshotFingerprint = null;
        this._keptGearBaseline = null;
        this._pathData = null;
        this._labyrinth = null;
        /** `floorStamp()` of the last floor whose path ran short on torches: it is planned so until the floor is left */
        this._shortFloor = null;
        this._outcomes = {};
        this._outcomesSeen = {};
        this._outcomesLoaded = false;
        /** Bumped by `forgetOutcomes()`; see there */
        this._outcomeGeneration = 0;
        this._fight = null;
        this._liveCombatTimeout = null;
        this._liveCombatDrawnAt = 0;
        this._liveNodeMaxWidth = 0;
        /** Set once the combat readout node is placed, cleared by `clearLiveCombat` */
        this._liveCombatNodePlaced = false;
        // Last text each header readout showed, keyed by node class, so a node
        // the game's own rerender discarded is restored with what it said
        this._headerReadoutText = {};
        this._replay = null;
        this._replayRunning = false;
        this.battleHandler = null;
        this.newBattleHandler = null;
        this._previewAnchor = null;
        this._previewWatchdog = null;
        this._previewScrollHandler = null;
    }

    /**
     * Start whichever halves of the feature have their setting on.
     *
     * The room-tile calculator (badges, recommendations, the Path) and the live
     * clear chance in the action bar are separate settings, and the live readout
     * is on by default while the calculator can be switched off — so each half
     * wires itself on its own toggle. Each half is idempotent, which is what lets
     * the registry call this again when the second setting is switched on
     * mid-session (see `isRunning`).
     */
    initialize() {
        this.watchHalfSettings();
        this.initializeClearRate();
        this.initializeLiveProgress();
    }

    /**
     * Take each half down when its own setting is switched off. The registry's
     * gate is the two settings OR'd and the entry is not `liveStop`, so it never
     * stops the module for one half closing — and the calculator's handlers,
     * observers and badges would otherwise keep running behind the live half.
     * Only closing is handled here: opening is the registry's (`isRunning`).
     * Dropped again by `disable()`.
     */
    watchHalfSettings() {
        if (this._settingUnsubs) return;
        this._settingUnsubs = [
            config.onSettingChange('labyrinthClearRate', (value) => {
                if (value) return;
                // The calculator half is most of what `_teardown` removes; take
                // everything down and bring the live half back if it is on
                this._teardown();
                this.initializeLiveProgress();
            }),
            config.onSettingChange('labyrinthLiveProgress', (value) => {
                if (value) return;
                this.disableLiveProgress();
            }),
            // Editable from the Settings page as well as the panel button
            config.onSettingChange('labyrinthAutoPathOnReveal', (value) => {
                if (!value) this.withdrawRevealAutoPath();
                // The step hold follows both Auto-path switches: let go of it the moment either goes off
                this.settleStepHold();
            }),
            config.onSettingChange('labyrinthAutoPath', () => this.settleStepHold()),
            config.onSettingChange('labyrinthSimHiddenRooms', (value) => {
                if (value) this.scheduleAutoTileCalc();
                else this.dropHiddenSims({ held: false });
            }),
            // Editable from the Settings page too: dots follow the setting, no replan
            config.onSettingChange('labyrinthBeaconDots', () => {
                this.syncBeaconDots();
                this.syncBeaconDotsButton();
            }),
            // The stepper is built with the toolbar, which stays up while the setting flips
            config.onSettingChange('labyrinthGridScaleControl', () => this.syncGridSizeControl()),
            config.onSettingChange('labyrinthPathStepper', () => {
                this.syncStepButtons();
                this.syncStepButtonsSwitch();
            }),
            // Editable from the Settings page too: the gear panel and the Next hover follow
            ...['labyrinthSkipBeacons', 'labyrinthSkipBeaconsMax'].map((key) =>
                config.onSettingChange(key, () => {
                    this.resetSkipLatch();
                    this.syncSkipBeaconsControls();
                    this.refreshStepButtons();
                })
            ),
            // The four beacon planner settings are also editable from the Settings
            // page, which does not go through the toolbar's handlers
            ...BEACON_PLANNER_SETTINGS.map((key) =>
                config.onSettingChange(key, () => this.onBeaconPlannerSettingChanged())
            ),
            // The same for the choices about the route
            ...PATH_CHOICES.map((choice) =>
                config.onSettingChange(choice.settingId, () => this.onPathChoiceChanged(choice))
            ),
        ];
    }

    /** A choice about the route changed outside the gear panel, whose own handler writes and redraws by itself */
    onPathChoiceChanged(choice) {
        if (this._pathChoiceWrite) return;
        const select = document.querySelector(`.${TILE_CONTROLS_CLASS}-${choice.suffix}`);
        if (select) select.value = pathChoiceValue(choice);
        this.rerunPathIfShown();
    }

    /** What the player chose about the route, as the planner takes it */
    readPathChoices() {
        const [tieBreak, chests, order] = PATH_CHOICES.map(pathChoiceValue);
        return { tieBreak, chests, order };
    }

    /**
     * Plan the route again for a changed choice, when one was planned for this floor and not cleared since. What was
     * planned is read off the supplies it was planned against (`markPlanSupplies`): the steps Next follows are missing
     * where no route could be drawn and while the step buttons are off.
     *
     * A path on its way (running, waiting behind a room calculation or about to start) reads the choice when it plans,
     * and with the map off the screen there is nothing to draw on. The route of the old choice is dropped then, so
     * that Next does not follow it.
     */
    rerunPathIfShown() {
        const planned = this._planSupplyMark;
        if (!planned || !this.roomData) return;
        if (planned.floor !== this.currentFloor) return;
        if (planned.characterId !== (dataManager.getCurrentCharacterId() ?? null)) return;
        const total = this.roomData.flat().length;
        if (this.repathPending() || this.findRoomGridCells(total).length !== total) {
            const status = document.querySelector(`.${TILE_CONTROLS_CLASS}-status`);
            if (this._pathStatus && status?.textContent === this._pathStatus.text) this.setTileStatus('');
            this.clearPathOverlays();
            return;
        }
        void this.runPathCalculation();
    }

    /**
     * A beacon planner setting changed. The toolbar's own handlers write inside
     * `writeBeaconPlannerSetting` (they sync their control and replan themselves),
     * so this only acts on a change made from elsewhere: put the toolbar controls
     * on the new values and redraw a plan that is on the map.
     */
    onBeaconPlannerSettingChanged() {
        if (this._beaconToolbarWrite) return;
        this.syncBeaconPlannerControls();
        this.rerunBeaconPlanIfShown();
    }

    /** Run a toolbar write of a planner setting, marked as the toolbar's own */
    writeBeaconPlannerSetting(write) {
        this._beaconToolbarWrite = true;
        try {
            write();
        } finally {
            this._beaconToolbarWrite = false;
        }
    }

    /** Put the toolbar's planner controls on the stored settings */
    syncBeaconPlannerControls() {
        for (const [suffix, settingId, fallback] of [
            ['beacon-priority', 'labyrinthBeaconPriority', 'rooms'],
            ['beacon-routes', 'labyrinthBeaconRoutes', '2'],
        ]) {
            const select = document.querySelector(`.${TILE_CONTROLS_CLASS}-${suffix}`);
            if (!select) continue;
            select.value = String(config.getSettingValue(settingId, fallback));
            if (!select.value) select.value = fallback;
        }
        for (const suffix of ['beacon-near-exit', 'beacon-path-first']) {
            document.querySelector(`.${TILE_CONTROLS_CLASS}-${suffix}`)?.syncFromSetting?.();
        }
    }

    /** Unwire the live clear chance: its handlers and every readout it drew */
    disableLiveProgress() {
        if (this.liveProgressHandler) {
            webSocketHook.off('labyrinth_room_progress', this.liveProgressHandler);
            this.liveProgressHandler = null;
        }
        if (this.battleHandler) {
            webSocketHook.off('battle_updated', this.battleHandler);
            this.battleHandler = null;
        }
        if (this.newBattleHandler) {
            webSocketHook.off('new_battle', this.newBattleHandler);
            this.newBattleHandler = null;
        }
        this.clearLiveProgress();
        this.clearLiveCombat();
        this._fight = null;
    }

    /**
     * Whether every half whose setting is on is wired. Read by the registry,
     * which otherwise remembers only that it started the module once — and so
     * would never start the second half when its setting is switched on after
     * the first half already brought the module up.
     * @returns {boolean}
     */
    isRunning() {
        if (config.getSetting('labyrinthClearRate') && !this.isInitialized) return false;
        if (config.getSetting('labyrinthLiveProgress') && !this.liveProgressHandler) return false;
        return true;
    }

    /**
     * The live clear chance: skilling and enhancing rooms from
     * `labyrinth_room_progress`, combat rooms from `battle_updated`/`new_battle`.
     * Each handler also checks the setting per message, so switching it off
     * mid-session takes the readout down without a teardown.
     *
     * Without the calculator half, `roomData` is never filled: the attempt count
     * is left off the skilling readout and the combat replay finds its room from
     * the action bar rather than the grid (`liveRoomContext`).
     */
    initializeLiveProgress() {
        if (!config.getSetting('labyrinthLiveProgress')) return;
        if (this.liveProgressHandler) return;

        this.liveProgressHandler = (data, context) => {
            if (isFromActiveSocket(context)) this.onLiveProgress(data);
        };
        webSocketHook.on('labyrinth_room_progress', this.liveProgressHandler);

        this.battleHandler = (data, context) => {
            if (isFromActiveSocket(context)) this.onBattleUpdated(data);
        };
        webSocketHook.on('battle_updated', this.battleHandler);

        this.newBattleHandler = (data, context) => {
            if (isFromActiveSocket(context)) this.onNewBattle(data);
        };
        webSocketHook.on('new_battle', this.newBattleHandler);
    }

    /** The room-tile calculator: badges, recommendations, the Path, the room log's sim source */
    initializeClearRate() {
        if (!config.getSetting('labyrinthClearRate')) {
            return;
        }

        if (this.isInitialized) {
            return;
        }

        this.wsHandler = (data, context) => {
            if (isFromActiveSocket(context)) this.onLabyrinthUpdated(data);
        };
        webSocketHook.on('labyrinth_updated', this.wsHandler);
        this.seedOutcomeSupplies();

        // Settings fire for every character-setting change — including editing a
        // skip threshold in the automation panel itself — so recommendations are
        // only dropped when something they depend on actually changed (loadout
        // assignments, crates, or loadout contents). The combat cache never needs
        // clearing here: its key already includes the loadout, room level, crates and precision (hours are only a ceiling, tracked through _tileSimCap).
        this.settingHandler = () => {
            this._invalidateIfInputsChanged();
            this.injectOverlays();
        };
        webSocketHook.on('setting_updated', this.settingHandler);

        this.loadoutsHandler = () => {
            this._invalidateIfInputsChanged();
            this.injectOverlays();
        };
        webSocketHook.on('loadouts_updated', this.loadoutsHandler);

        // Snapshot content is not part of buildCombatCacheKey, so sims must be
        // invalidated when loadout gear actually changes — but snapshots also
        // re-broadcast unchanged (e.g. when the lab equips the next room's
        // loadout), so verify content really differs before wiping anything
        // Redrawn as well as invalidated, the way the two handlers above do:
        // the snapshots arriving (or changing) is exactly the event that makes
        // a placeholder or a stale badge answerable, and without a redraw those
        // badges sat as they were until some unrelated DOM mutation happened by.
        this.snapshotUpdateHandler = () => {
            this._invalidateIfInputsChanged();
            this.injectOverlays();
        };
        loadoutSnapshot.onUpdate(this.snapshotUpdateHandler);

        // The buffs a tile badge is scored under move without any labyrinth or
        // settings message: a community buff starting, a guild shrine, a house
        // room, an achievement, MooPass, a skill level. A floor left
        // open for a day kept the badge it was drawn with (5%) while the Path,
        // which scores afresh, quoted 16%. Each of these schedules the auto pass;
        // its per-tile inputs check then re-sims only the tiles whose recorded
        // inputs actually changed, and a no-op change costs one fingerprint scan.
        this._buffInputsHandler = () => this._onBuffInputsChanged();
        for (const event of BUFF_INPUT_EVENTS) dataManager.on(event, this._buffInputsHandler);
        // A loadout room borrows worn items, and the equipment-buffs message can land before the items one
        this._wornSignature = this._wornGearSignature();
        this.watchFightBegins();
        this._wornGearHandler = (data) => this._onWornItemsMaybeChanged(data);
        dataManager.on('items_updated', this._wornGearHandler);
        // A level reached by skilling arrives only on `action_completed` (it
        // updates the skill list and emits no `skills_updated`), which fires every
        // few seconds, so it schedules a pass only when a level actually moved
        this._skillLevelSig = this._skillLevelSignature();
        this._actionCompletedHandler = () => {
            const sig = this._skillLevelSignature();
            if (sig === this._skillLevelSig) return;
            this._skillLevelSig = sig;
            this._onBuffInputsChanged();
        };
        dataManager.on('action_completed', this._actionCompletedHandler);

        // The room log shows fights beside the rate that was predicted for them,
        // and owns none of that: the sims and the fight record both live here.
        // Handing it accessors rather than importing this module keeps the
        // dependency one-way — this module already imports the log.
        labyrinthRoomLogs.useSimSource({
            forecast: (hrid, level, kind) => this.roomForecast(hrid, level, kind),
            record: (result) => this.recordRoomResult(result),
            // Dropped by the room log after its final report on a character switch
            forget: () => this.forgetOutcomes(),
            accuracy: (options) => this.accuracySnapshot(options),
            reset: () => {
                // The Accuracy tab shows the clear-chance tallies and the recorded
                // fights together, and Reset has always said it throws away "every
                // recorded fight" — so it clears both, not just the tallies.
                this.clearRecordedFights();
                return this.resetOutcomes();
            },
            markBaseline: () => this.markOutcomeBaseline(),
            clearBaseline: () => this.clearOutcomeBaseline(),
            pastFights: () => this.pastFights(),
            simPastFights: () => this.simPastFights(),
            stopPastFights: () => this.stopPastFights(),
            watchPastFights: (listener) => this.watchPastFights(listener),
            recompute: (uncapped) => this.recomputeCombatSims(uncapped),
            replay: () => this.replayRecordedFights(),
            // Which recorded cohorts a Replay press spends its simulations on.
            // The cap on how many run is the cache's; this only picks which.
            replayCohorts: () => this.replayCohortOptions(),
            setReplayCohorts: (keys) => this.setReplayCohortSelection(keys),
            replayInputs: () => this.captureReplayInputs(),
            // The exact game data in use, so a finished room can say it was entered under it
            rulesSighting: () => this.rulesSighting(),
            // The gear a recorded fight was fought in, so the pool keeps fights on
            // different gear apart and the replay compares like with like
            fingerprint: () => this._snapshotContentFingerprint(),
            // What a sim of a room would read now, so a fight takes only the odds of what it was fought with
            fightInputs: (hrid, level) => this._hiddenInputs(hrid, level),
            // Whether the outcome record judged the entry a fight now seen to begin belongs to
            fightBegan: (message) => this.fightBegan(message),
        });

        // The Recompute button is inside the Room Logs panel, behind the
        // Labyrinth tab, on a tab strip the button itself injects — so the one
        // action a player wants after changing gear is four clicks and a piece
        // of knowledge deep. This is the same call the button makes.
        registerCommand({
            name: 'Recompute lab sims',
            hint: 'Re-sim rooms whose results were computed under other gear',
            kind: 'verb',
            run: async () => {
                const queued = await this.recomputeStaleCombatSims(false);
                if (!queued) return 'nothing stale';
                return `${queued} stale room${queued === 1 ? '' : 's'} queued`;
            },
        });

        // Debounced like the tile watcher below: the panel inserts one skip-threshold element per skill at once
        // (~20), and each call redrew every overlay - ~580 ms per Labyrinth visit, measured live
        const unregister = domObserver.onClass(
            'LabyrinthClearRate',
            'LabyrinthPanel_skipThreshold',
            () => this.injectOverlays(),
            { debounce: true, debounceDelay: 50, debounceMaxWait: 500 }
        );
        this.unregisterHandlers.push(unregister);

        // Debounced: the handler ignores the cell it is handed and rescans the
        // whole grid, and a grid render inserts every room cell at once — up to
        // 64 of them, each a separate call doing document-wide queries and
        // computed-style reads. Collapsed to one call per burst of re-renders.
        const unregisterTiles = domObserver.onClass(
            'LabyrinthTileCalc',
            'LabyrinthPanel_roomCell',
            () => {
                this.seedFromCharacterData();
                this.injectTileControls();
                this.refreshAttemptBadges();
                this.pruneClearedTileBadges();
                this.pruneClearedPathOverlays();
                this.pruneUsedBeaconOverlays();
                this.scheduleAutoTileCalc();
            },
            { debounce: true, debounceDelay: 150, debounceMaxWait: 1000 }
        );
        this.unregisterHandlers.push(unregisterTiles);
        // @run-at document-start: both settle delays start from the shared observer's
        // actual-ready signal (immediate if it is already attached), not module init, so
        // labyrinth DOM rendered during the readiness gap is not missed.
        // Tracked, because unregistering the ready handler cannot cancel a timer
        // it has already armed. A character switch inside the settle window used
        // to let these fire on a torn-down feature: re-injecting controls and
        // badges nothing is left to remove, and — worse — running
        // `_seedCombatCache` during the switch, which reads the departing
        // character's persisted sims and latches the cache as loaded, so the
        // arriving character never loads their own.
        this.unregisterHandlers.push(
            domObserver.onReady('LabyrinthClearRateCatchUp', () => {
                this.catchUpTimers.push(
                    setTimeout(() => {
                        this.seedFromCharacterData();
                        this.injectTileControls();
                        this.scheduleAutoTileCalc();
                    }, 500),
                    setTimeout(() => {
                        // The overlay pass fires immediately for skilling/enhancing badges
                        // (which never touch combatCache); combat rooms get a placeholder
                        // and are redrawn once the cache is in.
                        this.injectOverlays();
                        this._seedCombatCache();
                    }, 500)
                );
            })
        );

        // Skip-threshold cells wrap so the shared annotation line (clear rate,
        // recommendation, best level) sits below the native value/buttons
        // instead of squeezing them into wrapping mid-value
        this.styleEl = document.createElement('style');
        this.styleEl.id = 'mwi-labyrinth-clear-style';
        this.styleEl.textContent = `
            [class*="LabyrinthPanel_automationContent"] { max-width: 36rem !important; }
            [class*="LabyrinthPanel_skipThreshold"] { display: flex; align-items: center; flex-wrap: wrap; }
            .${BADGE_CLASS} { order: 1; }
            .${RECOMMEND_CLASS} { order: 2; }
            .${HEADER_STACK_CLASS} { display: flex !important; flex-direction: column !important; flex-wrap: nowrap !important; align-items: flex-start !important; flex: 0 0 auto !important; }
            .${HEADER_ROW_CLASS} { display: grid !important; grid-template-columns: auto minmax(0, 1fr) !important; column-gap: 8px !important; align-items: start !important; justify-content: start !important; }
            .${HEADER_ROW_CLASS} > .${HEADER_STACK_CLASS} { grid-column: 1 !important; grid-row: 1 !important; }
            .${HEADER_ROW_CLASS} > .${HEADER_NEXT_CLASS} { grid-column: 1 !important; grid-row: 2 !important; justify-self: start !important; margin: 0 !important; text-align: left !important; }
            .${HEADER_ROW_CLASS} > .${TILE_CONTROLS_CLASS} { grid-column: 2 !important; grid-row: 1 / span 2 !important; align-self: start !important; }
        `;
        document.head.appendChild(this.styleEl);

        // Prefill the game's skip-threshold edit input with the current value
        this._editClickHandler = (e) => this.onSkipEditClick(e);
        document.addEventListener('click', this._editClickHandler, true);

        // The preview follows the cursor via mousemove, which scrolling does
        // not fire — without this a scroll leaves it pinned over content it
        // no longer points at. Capture phase so it fires even when the
        // labyrinth panel's own inner area is what scrolled, not the window.
        this._previewScrollHandler = () => this.hidePreview();
        window.addEventListener('scroll', this._previewScrollHandler, { capture: true, passive: true });

        // The orphan watchdog (`_previewWatchdogTick`) is started by
        // showPreview() and stopped by hidePreview(), so it only ticks while
        // there is a preview on screen to orphan.

        this.isInitialized = true;
    }

    /**
     * Seed the invalidation baselines and bring in whatever combat sims
     * survived the reload, once the loadout snapshots have arrived.
     *
     * Both steps wait on the snapshot store, and the wait is the point. The
     * gear fingerprint hashes the snapshot contents, so seeding it against a
     * store still loading from IndexedDB records the hash of `{}` — and every
     * persisted entry, hashed under the real gear, is then thrown away as a
     * mismatch. That happened on *every* reload, so the cache never survived
     * one and every combat badge was re-simmed from cold, which is the race the
     * 0% badges came out of.
     *
     * The cache load is gated on the fingerprint the seeding establishes, so it
     * has to run after it, not merely alongside it.
     * @private
     */
    async _seedCombatCache() {
        await loadoutSnapshot.whenReady();
        this._invalidateIfInputsChanged();
        await this._loadCombatCache();
        // Combat badges the load just filled, drawn from the cache this time
        this.injectOverlays();
    }

    /**
     * When the game's Edit button on a skip-threshold row is clicked, fill the
     * number input with the recommended threshold (falling back to the row's
     * current value when no recommendation has been computed), replacing
     * whatever the input holds. Gated behind the labyrinthSkipEditAutofill
     * setting (off by default).
     * @param {MouseEvent} event
     */
    onSkipEditClick(event) {
        if (!config.getSetting('labyrinthSkipEditAutofill')) return;
        const button = event.target?.closest?.('button');
        const cell = button?.closest('[class*="LabyrinthPanel_skipThreshold"]');
        if (!cell) return;
        // The label follows the client's language (the Chinese client says 编辑), so a game button pressed while
        // the row has no input open counts too. Save and Cancel only exist beside an input.
        const labelled = ['Edit', '编辑'].includes(button.textContent.trim());
        const own = /(^|\s)mwi-/.test(button.className || '') || (button.id || '').startsWith('mwi-');
        if (own || (!labelled && cell.querySelector('input'))) return;
        const roomHrid = this.extractRoomHrid(cell);
        if (!roomHrid) return;

        const rec = this.getCurrentRecommendation(roomHrid);
        // A time recommendation that only found the closest miss is not a level
        // worth filling into the field
        const recommended = rec?.qualifies === false ? null : rec?.threshold;
        const isSkill = roomHrid.startsWith('/skills/');
        const current = isSkill ? this.getSkipThreshold(roomHrid) : this.getCombatSkipThreshold(roomHrid);
        const currentKey = isSkill ? `labyrinthSkip${this._skillSuffix(roomHrid)}` : this._combatSkipKey(roomHrid);
        // Thresholds are signed and 0 is a real value. A recommendation fills as it is; the saved
        // value fills only when the key is present, since the reader also returns 0 for a setting
        // that was never saved.
        const useRecommended = Number.isFinite(recommended);
        const value = useRecommended ? recommended : current;
        if (!Number.isFinite(value) || (!useRecommended && !this._hasSkipSetting(currentKey))) return;

        // React renders the input a beat after the click; retry briefly
        let attempts = 0;
        const tryFill = () => {
            const input = cell.querySelector('input');
            if (input) {
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
                if (setter) {
                    setter.call(input, String(value));
                } else {
                    input.value = String(value);
                }
                input.dispatchEvent(new Event('input', { bubbles: true }));
                return;
            }
            if (++attempts < 10) setTimeout(tryFill, 50);
        };
        setTimeout(tryFill, 0);
    }

    disable() {
        if (this._settingUnsubs) {
            for (const unsub of this._settingUnsubs) unsub();
            this._settingUnsubs = null;
        }
        // A character switch: the registry disables this module before Room Logs,
        // whose own `disable()` still has the departing character's last room to
        // report through the source. Detaching here would drop that room, so the
        // detach is left to Room Logs, after its flush.
        this._teardown({ retireSourceLater: true });
    }

    /**
     * Everything `disable()` removes except the two per-half setting watchers
     *
     * @param {Object} [options]
     * @param {boolean} [options.retireSourceLater] - Leave the room log's sim source for its own `disable()` to drop
     */
    _teardown({ retireSourceLater = false } = {}) {
        // Work started before this teardown and still out (a storage read) checks it before acting
        this._teardownGen = (this._teardownGen || 0) + 1;
        try {
            if (this.wsHandler) {
                webSocketHook.off('labyrinth_updated', this.wsHandler);
                this.wsHandler = null;
            }

            if (this.settingHandler) {
                webSocketHook.off('setting_updated', this.settingHandler);
                this.settingHandler = null;
            }

            if (this.loadoutsHandler) {
                webSocketHook.off('loadouts_updated', this.loadoutsHandler);
                this.loadoutsHandler = null;
            }

            this.disableLiveProgress();

            // The room log's forecast, record and recompute hooks are this calculator's. Left
            // registered, a closed calculator (or the arriving character's, off) still has
            // recorded fights folded in with no forecast beside them.
            if (retireSourceLater) labyrinthRoomLogs.retireSimSource?.();
            else labyrinthRoomLogs.useSimSource?.(null);

            if (this._buffInputsHandler) {
                for (const event of BUFF_INPUT_EVENTS) dataManager.off(event, this._buffInputsHandler);
                this.watchFightBegins(false);
                dataManager.off('items_updated', this._wornGearHandler);
                this._wornGearHandler = null;
                this._buffInputsHandler = null;
            }

            if (this._actionCompletedHandler) {
                dataManager.off('action_completed', this._actionCompletedHandler);
                this._actionCompletedHandler = null;
            }

            this._supplySig = null;
            this._planSupplyMark = null;
            this._shortFloor = null;

            if (this.snapshotUpdateHandler) {
                loadoutSnapshot.offUpdate(this.snapshotUpdateHandler);
                this.snapshotUpdateHandler = null;
            }

            this.hidePreview();
            document.getElementById(PREVIEW_ID)?.remove();
            if (this._previewWatchdog) {
                clearInterval(this._previewWatchdog);
                this._previewWatchdog = null;
            }
            if (this._previewScrollHandler) {
                window.removeEventListener('scroll', this._previewScrollHandler, { capture: true });
                this._previewScrollHandler = null;
            }
            document.querySelectorAll(`.${TILE_BADGE_CLASS}`).forEach((el) => this.removeTileBadge(el));
            document.querySelectorAll(`.${ATTEMPT_BADGE_CLASS}`).forEach((el) => el.remove());
            this._detachTileControlsLayout?.();
            this._detachTileControlsLayout = null;
            this.closeTileSettings();
            document.querySelectorAll(`.${TILE_CONTROLS_CLASS}`).forEach((el) => el.remove());
            if (this.autoTileTimer) {
                clearTimeout(this.autoTileTimer);
                this.autoTileTimer = null;
            }
            if (this.pruneTileTimer) {
                clearTimeout(this.pruneTileTimer);
                this.pruneTileTimer = null;
            }
            for (const timer of this.catchUpTimers) clearTimeout(timer);
            this.catchUpTimers = [];
            this.calculatedTileKeys?.clear();
            this._calculatedTileInputs?.clear();

            unregisterCommand('Recompute lab sims');

            this.unregisterHandlers.forEach((fn) => fn());
            this.unregisterHandlers = [];

            document.querySelectorAll(`.${BADGE_CLASS}`).forEach((el) => el.remove());
            document.querySelectorAll(`.${RECOMMEND_CLASS}`).forEach((el) => el.remove());
            document.querySelectorAll(`.${RECOMMEND_CONTROLS_CLASS}`).forEach((el) => el.remove());
            document.querySelectorAll(`.${LIVE_PROGRESS_CLASS}`).forEach((el) => el.remove());
            this.clearPathOverlays();
            this.clearBeaconOverlays();
            this.disposeStepper();
            this.cancelAutoPath();
            this.pathCalcRunning = false;
            this._pathQueued = false;
            this._pathQueuedAuto = false;
            pruneEmptyAnnotationContainers();

            if (this._editClickHandler) {
                document.removeEventListener('click', this._editClickHandler, true);
                this._editClickHandler = null;
            }
            if (this.styleEl) {
                this.styleEl.remove();
                this.styleEl = null;
            }

            this.roomData = null;
            // The grid's three companions, dropped with it. `currentLabyrinthState()`
            // prefers `_labyrinth` over `dataManager.characterData` because a live
            // message is the freshest thing there is — which stops being true the
            // moment the character it described is gone. And `seedFromCharacterData()`
            // only fills `_pathData` when it is null, so one left standing blocks the
            // arriving character's own path from ever being seeded.
            this._labyrinth = null;
            this._pathData = null;
            this.currentFloor = 0;
            // The run the last message named is the departing character's. Left standing, the arriving character's
            // first message reads as a new run and wipes the route, results and tile sims made on its seeded grid
            this._runStamp = null;
            // The floor's beacon record (plan, used count) is this character's
            this._stagedBeaconPlan = null;
            // And so are the skip-beacons history and the verdict latched for the floor
            this._skipHistory = null;
            this._skipHistoryFailed = null;
            this._skipLatch = null;
            this._beaconMinChosen = null;
            this.combatCache.clear();
            this._combatCacheMeta.clear();
            this._combatCacheLoaded = false;
            // The pending flush has to go with them. `_flushCombatCache`
            // rebuilds the stored list from whatever the meta map holds and
            // writes it through `writeScoped`, which resolves the key when the
            // write runs — so a timer armed a moment before this teardown fired
            // a second later, found the map emptied above and the dirty flag
            // still set, and wrote `entries: []` over the ARRIVING character's
            // persisted sim cache. `_clearPersistedCombatCache` cancels it for
            // exactly this reason; disable() did not.
            if (this._combatCacheFlushTimer) {
                clearTimeout(this._combatCacheFlushTimer);
                this._combatCacheFlushTimer = null;
            }
            this._combatCacheDirty = false;
            // The fight record is one character's; dropping it here is what makes
            // the next load read it back under whichever character is then current
            this.forgetOutcomes();
            // Teardown has to reach the work already in flight, not just the
            // work queued behind it. `cancelRunningSims` terminates the sim
            // running right now (its promise rejects with 'Cancelled') and
            // disarms the pending badge retry; `endSimEpoch` fences whatever is
            // still unwinding, so a loop resuming after this point cannot clear
            // the arriving character's flags, re-arm the flush or retry timers,
            // or draw a badge onto the board that replaced this one.
            this.cancelRunningSims();
            this.endSimEpoch();
            this.simQueue = [];
            this.simRunning = false;
            this._hiddenRunning = false;
            // Left true, its own re-entrancy guard refuses every later press of
            // the Calculate button — the button silently does nothing until a
            // page reload.
            this.tileCalcRunning = false;
            this.recommendations.clear();
            this.recommendRunning = false;
            this._settingsFingerprint = null;
            this._snapshotFingerprint = null;
            this._keptGearBaseline = null;
            // One character's sim results and the fingerprint that says they
            // are still current. Nothing reuses them across a switch today —
            // the fingerprint folds in the gear snapshot, which differs — but
            // that is incidental, and it is what stands between a stale
            // `_autoCalcFingerprint` and an auto pass drawing the departing
            // character's clear chances onto the arriving character's grid from
            // `restoreTileBadgesFromCache()`. Safety should not rest on two
            // characters happening to be geared differently.
            this._tileResults?.clear();
            destroyRoomDistribution();
            this._autoCalcFingerprint = null;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Labyrinth Clear Rate] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    // -------------------------------------------------------------------------
    // Room attempts
    //
    // A room you fail to clear is one you come back to, and the map gives no
    // sign of it: the tile looks identical on your fourth try and your first.
    // The server counts them for us — every room carries an entryCount — so
    // nothing here is inferred, and nothing needs storing between sessions.
    // -------------------------------------------------------------------------

    /**
     * The room the path head is standing in.
     * @returns {Object|null} roomData entry, or null when not in a run
     */
    currentRoom() {
        return this._pathRoom(0);
    }

    /** The room at one place of the queued route; see `currentRoom` */
    _pathRoom(place) {
        const spot = this._pathSpot(place);
        return (spot && this.roomData?.[spot.y]?.[spot.x]) || null;
    }

    /** The square at one place of the queued route: { x, y }, or null */
    _pathSpot(place) {
        if (!Array.isArray(this.roomData)) return null;
        let path = this._pathData;
        if (typeof path === 'string' && path) {
            try {
                path = JSON.parse(path);
            } catch {
                return null;
            }
        }
        if (!Array.isArray(path) || path.length <= place) return null;
        // pathData is the queued route, not the trail behind you: [0] is the
        // room being run and the rest are what you lined up after it
        const head = path[place];
        return head && Number.isInteger(head.x) && Number.isInteger(head.y) ? head : null;
    }

    /**
     * The room queued after the one being run.
     * @returns {Object|null} roomData entry, or null when nothing is queued
     */
    queuedRoom() {
        return this._pathRoom(1);
    }

    /**
     * Where the path head is standing, as a flat grid index.
     *
     * The same reading as `currentRoom`, in the form the planners work in.
     * Falls back to -1 rather than to the entrance: "not in a run" and "at the
     * entrance" are different answers, and only the caller knows which default
     * it wants.
     *
     * @param {number} cols - Grid width
     * @returns {number} Flat index, or -1 when the game has not said
     */
    currentRoomIndex(cols) {
        if (!cols || !Array.isArray(this.roomData)) return -1;
        let path = this._pathData;
        if (typeof path === 'string' && path) {
            try {
                path = JSON.parse(path);
            } catch {
                return -1;
            }
        }
        const head = Array.isArray(path) && path.length ? path[0] : null;
        if (!head || !Number.isInteger(head.x) || !Number.isInteger(head.y)) return -1;
        if (head.x < 0 || head.x >= cols || head.y < 0) return -1;
        const idx = head.y * cols + head.x;
        return idx < this.roomData.flat().length ? idx : -1;
    }

    /** Times the room being run now has been entered, 0 when unknown */
    currentRoomAttempts() {
        return Math.max(0, Math.floor(Number(this.currentRoom()?.entryCount) || 0));
    }

    /**
     * Mark every room entered more than once. A first entry is the normal case
     * and carries no information, so only repeats are drawn.
     */
    refreshAttemptBadges() {
        document.querySelectorAll(`.${ATTEMPT_BADGE_CLASS}`).forEach((el) => el.remove());
        if (!this.roomData) return;
        const flat = this.roomData.flat();
        const cells = this.findRoomGridCells(flat.length);
        if (cells.length !== flat.length) return;

        // Every position read first, then every write: a read after a write forces a layout per cell
        const repeats = [];
        for (let i = 0; i < flat.length; i++) {
            const entries = Math.floor(Number(flat[i]?.entryCount) || 0);
            const cell = cells[i];
            if (entries < 2 || !cell) continue;
            repeats.push({ cell, entries, isStatic: window.getComputedStyle(cell).position === 'static' });
        }

        for (const { cell, entries, isStatic } of repeats) {
            if (isStatic) cell.style.position = 'relative';

            const badge = document.createElement('div');
            badge.className = ATTEMPT_BADGE_CLASS;
            badge.title = `Entered ${entries} times`;
            badge.textContent = String(entries);
            // Middle of the left edge: the tile's own corners are taken — level
            // top, clear chance and ETA bottom — and the bottom-left slot put
            // this straight over the ETA
            badge.style.cssText =
                'position:absolute; left:1px; top:50%; transform:translateY(-50%); z-index:9; padding:0 3px; ' +
                'border-radius:3px; background:rgba(0,0,0,0.7); color:#ffc866; font-size:8px; font-weight:700; ' +
                'line-height:1.4; pointer-events:none;';
            cell.appendChild(badge);
        }
    }

    /**
     * The floor the room-distribution panel reads. Null once the run has ended:
     * that update keeps the floor number it ended on and sends an empty grid
     * (measured live 2026-12-12: `isActive` false, `currentFloor` 3, `roomData` []).
     * @returns {{rooms: Array, results: Map, floor: number}|null}
     */
    roomDistributionFloor() {
        if (!this.currentFloor || !this.roomData?.length) return null;
        return { rooms: this.roomData, results: this._tileResults, floor: this.currentFloor };
    }

    onLabyrinthUpdated(data) {
        // Whatever badge a preview is anchored to belongs to the grid this
        // message is about to rebuild (or has just left behind, if the run
        // ended) — same reasoning as `injectOverlays`, for the update that
        // carries no roomData and so never reaches it
        this.hidePreview();
        // What the floor looked like before this message, for telling a beacon
        // reveal (rooms revealed, a beacon spent) from any other update
        const before = this.roomData ? this.revealSnapshot(this.roomData, this._labyrinth) : null;
        // Kept whole, not just the grid: the run's supply stock rides this
        // message, and the readout has to be able to look for it
        this._labyrinth = data.labyrinth ?? null;
        this._stepper?.notifyUpdated();
        this._pathData = data.labyrinth?.pathData ?? null;
        this.recordOutcomes(data.labyrinth);
        const previousFloor = this.currentFloor;
        this.currentFloor = Math.max(0, Math.floor(Number(data.labyrinth?.currentFloor) || 0));
        // A new run starts on floor 1, and the ending message of a run keeps the floor it ended on, so a run that
        // ended on floor 1 is followed by one that looks like the same floor. The run's start time tells them
        // apart; what belongs to the floor (plans, results, overlays) belongs to the run as well.
        const runStamp = labyrinthRunStamp(data.labyrinth?.startedAt);
        const newRun = Boolean(runStamp && this._runStamp && runStamp !== this._runStamp);
        if (runStamp) this._runStamp = runStamp;
        // The ending itself leaves the floor too: its grid is gone, so a route still drawn and a Next still armed
        // would stand over the Enter Labyrinth page. Only the message that ends it, not a later one repeating that.
        const runEnded = data.labyrinth?.isActive === false && Boolean(this.roomData?.length);
        const floorChanged = previousFloor !== this.currentFloor || newRun || runEnded;
        const roomData = data.labyrinth?.roomData;
        if (roomData) {
            this.roomData = roomData;
            // Found once for this message and shared by every step below; dropped before the handler returns
            this._gridMemo = null;
            const gridTotal = roomData.flat().length;
            this._gridMemo = { total: gridTotal, parent: this.findRoomGridParent(gridTotal) };
            try {
                this.injectOverlays();
                this.pruneClearedPathOverlays();
                this.pruneUsedBeaconOverlays();
                this.refreshStepButtons();
                // The step buttons read the game panel's own props, which React updates after this handler
                // returns: a room queued or unqueued by hand on the map shows up there a moment later
                this.refreshStepButtonsSoon();
                // Not on a floor change: the overlays are about to be wiped with the old floor
                if (!floorChanged) this.refreshRevealedPathOverlays();
                if (floorChanged) {
                    this.clearPathOverlays();
                    // The toolbar outlives the grid, and so would the ended route's "Path: 5 rooms…" line
                    if (runEnded) this.setTileStatus('');
                    this.clearBeaconOverlays();
                    this._exitBeaconsTried = null;
                    this._exitStage = null;
                    this._stagedBeaconPlan = null;
                    // A run without a start time has the same `floorStamp()` as the last one on this floor
                    this._shortFloor = null;
                    this.cancelAutoPath();
                    // A beacon count was chosen for the floor that just ended; the
                    // next one starts back on the automatic minimum
                    this.resetBeaconCountToAuto();
                    document.querySelectorAll(`.${TILE_BADGE_CLASS}`).forEach((el) => this.removeTileBadge(el));
                    this.calculatedTileKeys?.clear();
                    this._calculatedTileInputs?.clear();
                    // The fingerprint omits the floor, so a new floor whose rooms match
                    // the last one would take the restore path over the emptied results
                    this._autoCalcFingerprint = null;
                    // A pass still awaiting a sim belongs to the floor just left; its
                    // cells stay connected until React repaints, so without a fence it
                    // resumes and writes the old floor's result under a coordinate the
                    // new floor reuses. The fence is the pass's own generation, never
                    // the shared sim epoch or the global cancel: Automation Recommend
                    // and the badge queue run on that epoch and their `finally` blocks
                    // skip cleanup on a mismatch, which would strand their running
                    // flags. The in-flight sim finishes and is discarded; the pass
                    // restores nothing once fenced, so hand back the flag and button
                    // here.
                    this._tileGen = (this._tileGen || 0) + 1;
                    this._autoCalcDeferred = false;
                    // The same hand-back for a Path still simulating on the floor just left: the new
                    // floor's presses must not be refused as "already running". The old run is
                    // fenced by the same generation (it neither draws nor clears a newer run's flag).
                    if (this.pathCalcRunning) {
                        this.pathCalcRunning = false;
                        this.setPathButtonRunning(false);
                    }
                    if (this.tileCalcRunning) {
                        this.tileCalcRunning = false;
                        this._pathQueued = false;
                        this._pathQueuedAuto = false;
                        this.setPathButtonRunning(false);
                        this.syncTileCalcButton();
                    }
                    // The last floor's results are keyed by coordinate too, and would
                    // otherwise stand in for the new floor's rooms at the same spots
                    this._tileResults?.clear();
                    // An open distribution panel reads that cleared source; redraw it
                    // now rather than show the previous floor until the next calc
                    refreshRoomDistribution();
                }
                this.injectTileControls();
                // A toolbar already in place is no longer re-stacked on every message, which re-measured the board
                // lift as a side effect: a new floor changes the board, so measure it once here
                if (floorChanged) this._syncBoardLift?.();
                this.pruneClearedTileBadges();
                this.refreshAttemptBadges();
                // Re-run after React repaints the cleared tile (the WS message
                // usually arrives before the DOM updates)
                if (this.pruneTileTimer) clearTimeout(this.pruneTileTimer);
                this.pruneTileTimer = setTimeout(() => {
                    this.pruneTileTimer = null;
                    this.pruneClearedTileBadges();
                }, 400);

                // Auto-calc newly revealed tiles when enabled (off by default)
                this.scheduleAutoTileCalc();
                if (before && !floorChanged) {
                    const after = this.revealSnapshot(roomData, data.labyrinth);
                    if (isBeaconReveal(before, after)) {
                        this.scheduleAutoPath('beacon');
                    } else if (after.revealed > before.revealed) {
                        // Rooms lit with no beacon spent: a room clear opened its neighbors
                        this.scheduleAutoPath('reveal');
                    }
                }
                // The run's own stock rides this message: a count the plan on screen no longer fits
                this.onSupplyCountsMaybeChanged();
            } finally {
                this._gridMemo = null;
            }
        } else {
            // No grid in this message (a run ending): an open distribution panel
            // must redraw from the no-floor state rather than keep the last floor
            refreshRoomDistribution();
        }
    }

    /**
     * Get labyrinth upgrade levels from characterInfo
     */
    getLabyrinthUpgrades() {
        const info = dataManager.characterData?.characterInfo;
        if (!info) return { speed: 0, efficiency: 0, success: 0, doubleProgress: 0, experience: 0 };

        return {
            speed: Math.max(0, Math.floor(Number(info.labyrinthSkillActionSpeedLevel) || 0)),
            efficiency: Math.max(0, Math.floor(Number(info.labyrinthSkillingEfficiencyLevel) || 0)),
            success: Math.max(0, Math.floor(Number(info.labyrinthSkillingSuccessLevel) || 0)),
            doubleProgress: Math.max(0, Math.floor(Number(info.labyrinthSkillingDoubleProgressLevel) || 0)),
            experience: Math.max(0, Math.floor(Number(info.labyrinthExperienceLevel) || 0)),
        };
    }

    /**
     * Get crate buffs for skilling and enhancing rooms (tea crate only).
     *
     * Measured on the test server: with expert tea and expert coffee crates both
     * carrying 0.15 wisdom, a level-39 room paid 2.2984x its base experience, not
     * 2.4484x. Only the tea crate's wisdom reaches skilling experience, so the
     * coffee and food crates stay out of the skilling metrics.
     */
    getCrateBuffs() {
        const inForce = labyrinthCratesInForce(dataManager.characterData);
        const gameData = dataManager.getInitClientData();
        if (!gameData?.labyrinthCrateDetailMap) return [];

        const crateHrids = [inForce.tea];

        const allBuffs = [];
        for (const hrid of crateHrids) {
            if (!hrid) continue;
            const buffs = gameData.labyrinthCrateDetailMap[hrid];
            if (Array.isArray(buffs)) {
                allBuffs.push(...buffs);
            }
        }
        return allBuffs;
    }

    /**
     * Get crate buffs for combat rooms (coffee + food only, no tea)
     */
    getCombatCrateBuffs() {
        const inForce = labyrinthCratesInForce(dataManager.characterData);
        const gameData = dataManager.getInitClientData();
        if (!gameData?.labyrinthCrateDetailMap) return [];

        const crateHrids = [inForce.coffee, inForce.food];

        const allBuffs = [];
        for (const hrid of crateHrids) {
            if (!hrid) continue;
            const buffs = gameData.labyrinthCrateDetailMap[hrid];
            if (Array.isArray(buffs)) {
                allBuffs.push(...buffs);
            }
        }
        return allBuffs;
    }

    /**
     * The community buff levels the server is currently running, by the key the
     * skilling helpers name them with.
     *
     * Read through `getCommunityBuffLevel` rather than off
     * `communityActionTypeBuffsMap`, and that is the whole point of the method.
     * The map used to be written only from the `init_character_data` payload, so
     * a room scored off it was scored against the buff levels as they stood when
     * the page was loaded — drifting every time anybody on the server donated,
     * and disagreeing with the Lab Sim panel (whose DTO has always read the live
     * levels) for the rest of the session. The map is mirrored live now, but this
     * stays the levels route: the Lab Sim's skilling tab builds its buffs from
     * levels through the same helper, so the tile and the panel cannot disagree
     * about what a community buff is worth.
     *
     * @returns {{productionEfficiency: number, enhancingSpeed: number, gatheringQuantity: number, experience: number}}
     */
    getLiveCommunityBuffLevels() {
        const level = (hrid) => Math.max(0, Math.floor(Number(dataManager.getCommunityBuffLevel?.(hrid)) || 0));
        return {
            productionEfficiency: level('/community_buff_types/production_efficiency'),
            enhancingSpeed: level('/community_buff_types/enhancing_speed'),
            gatheringQuantity: level('/community_buff_types/gathering_quantity'),
            experience: level('/community_buff_types/experience'),
        };
    }

    /**
     * What the Experience community buff is worth right now, as a ratio.
     *
     * The numbers come from `communityBuffTypeDetailMap` when it has loaded and
     * from the same fallbacks the rest of the script carries when it has not —
     * `flatBoost + (level − 1) × flatBoostLevelBonus`, which is the formula the
     * combat sim's own `buildExtraBuffs` uses for this exact buff.
     *
     * It is read separately from the skilling helper because that one answers a
     * question about a *skill* — it filters on `usableInActionTypeMap` for a
     * skilling action type and drops everything that cannot move a skilling
     * metric. A labyrinth fight is not one of those action types, and the award
     * being raised here is the room's completion experience rather than a
     * skilling metric.
     *
     * @returns {number} Ratio, 0 when the buff is not running
     */
    getCommunityExperienceBonus(levelOverride = null) {
        const level = Math.max(
            0,
            Math.floor(
                Number(levelOverride ?? dataManager.getCommunityBuffLevel?.('/community_buff_types/experience')) || 0
            )
        );
        if (level <= 0) return 0;

        const buff =
            dataManager.getInitClientData?.()?.communityBuffTypeDetailMap?.['/community_buff_types/experience']?.buff;
        const num = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
        const flat = num(buff?.flatBoost, 0.2) + (level - 1) * num(buff?.flatBoostLevelBonus, 0.005);
        const ratio = num(buff?.ratioBoost, 0) + (level - 1) * num(buff?.ratioBoostLevelBonus, 0);
        return flat + ratio;
    }

    /**
     * The run's share of how much more experience a labyrinth fight pays than its base award.
     *
     * The labyrinth experience upgrade, any wisdom the run's crates carry, and
     * the Experience community buff. What the build itself adds (gear, house,
     * guild, achievements, Moo Pass, a charm's skill experience) comes on top in
     * `combatRoomXpMultiplier`, which is what a room's award is worked out from.
     *
     * That last one was missing, and only from here: a skilling room's award is
     * `roomLevel × 50 × (1 + experienceBonus) × (1 + actionExperienceBonus)` with the bonuses built by
     * `getSkillingMetrics`, which reads the community buffs among its sources —
     * so the same server-wide buff was worth up to a fifth more experience in a
     * Milking room and exactly nothing in a fight. The two rooms pay on the same
     * formula and the buff applies to both.
     *
     * @param {string[]|null} [crateHrids] - Crates to count instead of the ones equipped (a simulated
     *   context, such as Lab Sim's picks); null reads the live crates
     * @param {number|null} [communityLevel] - Experience community buff level to count instead of the
     *   live one; null reads the live level
     * @param {number|null} [experienceLevel] - Labyrinth Experience upgrade level to count instead of the
     *   live one; null reads the live level
     * @returns {number} Ratio, 0 when nothing applies
     */
    getCombatExperienceBonus(crateHrids = null, communityLevel = null, experienceLevel = null) {
        let bonus = (experienceLevel ?? this.getLabyrinthUpgrades().experience) * UPGRADE_STEP;
        const crateBuffs = Array.isArray(crateHrids)
            ? this._combatCrateBuffsOf(crateHrids)
            : this.getCombatCrateBuffs();
        for (const buff of crateBuffs) {
            if (buff?.typeHrid !== '/buff_types/wisdom') continue;
            bonus += (Number(buff.flatBoost) || 0) + (Number(buff.ratioBoost) || 0);
        }
        return bonus + this.getCommunityExperienceBonus(communityLevel);
    }

    /**
     * The buffs a fight counts from a list of crates. The tea crate belongs to skilling rooms; a fight counts
     * coffee and food only, as `getCombatCrateBuffs` does for the live crates.
     * @param {string[]} crateHrids
     * @returns {Array<Object>}
     * @private
     */
    _combatCrateBuffsOf(crateHrids) {
        const detail = dataManager.getInitClientData()?.labyrinthCrateDetailMap;
        return crateHrids
            .filter((hrid) => !/_tea_crate$/.test(String(hrid)))
            .flatMap((hrid) => (Array.isArray(detail?.[hrid]) ? detail[hrid] : []));
    }

    /**
     * Get crate buffs for tea crate only (used for room-assignment effective level)
     */
    getTeaCrateBuffs() {
        const inForce = labyrinthCratesInForce(dataManager.characterData);
        const gameData = dataManager.getInitClientData();
        if (!gameData?.labyrinthCrateDetailMap) return [];

        const teaHrid = inForce.tea;
        if (!teaHrid) return [];

        const buffs = gameData.labyrinthCrateDetailMap[teaHrid];
        return Array.isArray(buffs) ? buffs : [];
    }

    /**
     * Get the labyrinth loadout ID for a skill from characterSetting
     */
    getSkillingLoadoutId(skillHrid) {
        const charSetting = dataManager.characterData?.characterSetting;
        if (!charSetting) return 0;

        const skillId = skillHrid.replace('/skills/', '');
        const pascal = skillId.charAt(0).toUpperCase() + skillId.slice(1);
        return Number(charSetting[`labyrinthLoadout${pascal}`]) || 0;
    }

    /**
     * Compute equipment noncombat stat buffs from a loadout snapshot's equipment.
     * Replicates the reference's buildLoadoutNoncombatStatTotals + buildSkillingEquipmentBuffsFromTotals.
     * @param {number} loadoutId - Loadout ID
     * @param {string} skillId - e.g. "milking"
     * @param {Object} [options]
     * @param {boolean} [options.skillSuccessStat=true] - Count the gear's `<skill>Success` stat beside Challenge
     *   Success. A guild trial's figure takes Challenge Success alone
     * @returns {Array} Array of buff-like objects with typeHrid and flatBoost/ratioBoost. A loadout with every slot
     *   blank wears what is worn now
     */
    getLoadoutEquipmentBuffs(loadoutId, skillId, { skillSuccessStat = true } = {}) {
        const snapshot = loadoutSnapshot.snapshots[loadoutId];
        if (!snapshot) return [];

        const gameData = dataManager.getInitClientData();
        if (!gameData?.itemDetailMap) return [];

        const enhTable = gameData.enhancementLevelTotalBonusMultiplierTable || {};
        // What the loadout itself wears. An item with no equipment detail fills no slot.
        // Resolved, not stored: a "highest owned" loadout wears the best copy
        // owned now, and the stored level is only what it was at last save
        const toolSlot = `/item_locations/${skillId}_tool`;
        const own = {};
        for (const equip of loadoutSnapshot.resolveEquipment(snapshot)) {
            if (!equip.itemHrid || !equip.itemLocationHrid) continue;
            // Filter tool slots: only include the tool slot matching this skill
            if (equip.itemLocationHrid.endsWith('_tool') && equip.itemLocationHrid !== toolSlot) continue;
            if (!gameData.itemDetailMap[equip.itemHrid]?.equipmentDetail) continue;
            own[equip.itemLocationHrid] = equip;
        }
        // Every slot the loadout leaves empty keeps the worn item
        const worn = dataManager.getEquipment?.();
        const kit = fillEmptySlotsFromWorn(own, Object.fromEntries(worn || []), skillId);

        const totals = {};
        for (const equip of Object.values(kit)) {
            const equipDetail = gameData.itemDetailMap[equip?.itemHrid]?.equipmentDetail;
            if (!equipDetail) continue;

            const baseStats = equipDetail.noncombatStats || {};
            const enhStats = equipDetail.noncombatEnhancementBonuses || {};
            const enhLevel = equip.enhancementLevel || 0;
            const enhMultiplier = enhTable[enhLevel] ?? enhLevel;

            for (const [key, value] of Object.entries(baseStats)) {
                if (!Number.isFinite(value)) continue;
                totals[key] = (totals[key] || 0) + value;
            }
            for (const [key, value] of Object.entries(enhStats)) {
                if (!Number.isFinite(value)) continue;
                totals[key] = (totals[key] || 0) + value * enhMultiplier;
            }
        }

        // The talismans slotted once the loadout is on, under the belt it ends up with
        const talismans = talismanBonusesOf(loadoutSnapshot.equipmentMapOf?.(snapshot)).noncombat;
        for (const [key, value] of Object.entries(talismans)) {
            if (Number.isFinite(value)) totals[key] = (totals[key] || 0) + value;
        }

        // Convert totals to buff array matching the format expected by applyBuff
        const buffs = [];
        const actionSpeed = (totals[`${skillId}Speed`] || 0) + (totals.skillingSpeed || 0);
        const efficiency = (totals[`${skillId}Efficiency`] || 0) + (totals.skillingEfficiency || 0);
        // Challenge Success (gear and slotted talismans): counts in these rooms
        const success =
            (skillSuccessStat ? totals[`${skillId}Success`] || 0 : 0) + challengeSuccessFromTotals(totals, skillId);
        const doubleProgress = challengeDoubleProgressFromTotals(totals);
        const gathering = totals.gatheringQuantity || 0;
        // Wisdom and the skill's own experience stat combine by the rule in utils/action-experience.js: additive on
        // live, and on the test server `skillingExperience` stays in Wisdom while `<skill>Experience` becomes its
        // own Action Experience factor (the game's calcActionExperienceMultiplier). Without this term at all the
        // loadout's equipment buffs replaced the live map with a list that had no experience in it, so a
        // Philosopher's necklace worn only in a labyrinth loadout never reached xpPerRoom.
        const skillExperience = totals[`${skillId}Experience`] || 0;
        const multiplies = multipliesActionExperience(`/action_types/${skillId}`);
        const experience = (totals.skillingExperience || 0) + (multiplies ? 0 : skillExperience);

        if (actionSpeed) buffs.push({ typeHrid: '/buff_types/action_speed', flatBoost: actionSpeed, ratioBoost: 0 });
        if (efficiency) buffs.push({ typeHrid: '/buff_types/efficiency', flatBoost: efficiency, ratioBoost: 0 });
        if (success) buffs.push({ typeHrid: `/buff_types/${skillId}_success`, flatBoost: 0, ratioBoost: success });
        if (doubleProgress) {
            buffs.push({ typeHrid: '/buff_types/labyrinth_double_progress', flatBoost: doubleProgress, ratioBoost: 0 });
        }
        if (gathering) buffs.push({ typeHrid: '/buff_types/gathering', flatBoost: gathering, ratioBoost: 0 });
        if (experience) buffs.push({ typeHrid: '/buff_types/wisdom', flatBoost: experience, ratioBoost: 0 });
        if (multiplies && skillExperience) {
            buffs.push({ typeHrid: '/buff_types/action_experience', flatBoost: 0, ratioBoost: skillExperience });
        }

        return buffs;
    }

    /**
     * Aggregate all buff sources into skilling metrics for a given skill
     * @param {string} skillId - e.g. "woodcutting"
     * @param {string} actionTypeHrid - e.g. "/action_types/woodcutting"
     */
    getSkillingMetrics(skillId, actionTypeHrid) {
        // A pass that scores thousands of rooms (the Accuracy tab's snapshot)
        // holds one memo for its duration: every input below is per skill, not
        // per room, and the loadout's resolved equipment rescans the whole
        // inventory each time it is read. A copy is handed out so no caller can
        // edit another's metrics.
        const memo = this._skillingMetricsMemo;
        const memoKey = `${skillId}|${actionTypeHrid}`;
        if (memo?.has(memoKey)) return { ...memo.get(memoKey) };
        const metrics = this._computeSkillingMetrics(skillId, actionTypeHrid);
        if (memo) memo.set(memoKey, { ...metrics });
        return metrics;
    }

    /**
     * {@link getSkillingMetrics} without the per-pass memo.
     * @private
     */
    _computeSkillingMetrics(skillId, actionTypeHrid) {
        const metrics = {
            skillLevelBonus: 0,
            efficiencyBonus: 0,
            actionSpeedBonus: 0,
            successBonus: 0,
            doubleProgressBonus: 0,
            gatheringBonus: 0,
            experienceBonus: 0,
            actionExperienceBonus: 0,
        };
        const charData = dataManager.characterData;
        if (!charData) return metrics;

        const skillLevelType = `/buff_types/${skillId}_level`;
        const skillSuccessType = `/buff_types/${skillId}_success`;

        // Equipment buffs come from the labyrinth loadout when it has gear; otherwise the worn gear
        const loadoutId = this.getSkillingLoadoutId(`/skills/${skillId}`);
        // A loadout that is gone (deleted, never saved) or holds no equipment
        // has nothing to contribute: the worn gear stands in, exactly as for a
        // room with no loadout assigned. `[]` is truthy, so this cannot be left
        // to an `||` on the buff list.
        const loadoutHasGear = Boolean(loadoutId && loadoutSnapshot.snapshots[loadoutId]?.equipment?.length);
        const loadoutEquipBuffs = loadoutHasGear ? this.getLoadoutEquipmentBuffs(loadoutId, skillId) : null;

        const buffSources = [
            loadoutEquipBuffs || charData.equipmentActionTypeBuffsMap?.[actionTypeHrid],
            // Built from the levels the server is running now, by the same helper
            // the Lab Sim's skilling tab uses, so the tile and the panel cannot
            // disagree about what a community buff is worth — see
            // `getLiveCommunityBuffLevels`.
            buildCommunityBuffsForSkill(this.getLiveCommunityBuffLevels(), actionTypeHrid),
            charData.houseActionTypeBuffsMap?.[actionTypeHrid],
            charData.guildActionTypeBuffsMap?.[actionTypeHrid],
            charData.achievementActionTypeBuffsMap?.[actionTypeHrid],
            charData.mooPassActionTypeBuffsMap?.[actionTypeHrid],
        ];

        for (const buffs of buffSources) {
            if (!Array.isArray(buffs)) continue;
            for (const buff of buffs) {
                if (!buff?.typeHrid) continue;
                const amount = (buff.flatBoost || 0) + (buff.ratioBoost || 0);
                if (amount === 0) continue;
                this.applyBuff(metrics, buff.typeHrid, amount, skillLevelType, skillSuccessType, skillId);
            }
        }

        // The worn gear's Challenge Success and Challenge Double Progress (and its slotted talismans'). A loadout's
        // own gear is summed in getLoadoutEquipmentBuffs; 0 on live, where neither stat exists.
        if (!loadoutHasGear) {
            metrics.successBonus += parseEquipmentChallengeSuccess(
                dataManager.getEquipment?.(),
                actionTypeHrid,
                dataManager.getInitClientData?.()?.itemDetailMap
            );
            metrics.doubleProgressBonus += parseEquipmentChallengeDoubleProgress(
                dataManager.getEquipment?.(),
                dataManager.getInitClientData?.()?.itemDetailMap
            );
        }

        const crateBuffs = this.getCrateBuffs();
        for (const buff of crateBuffs) {
            if (!buff?.typeHrid) continue;
            const amount = (buff.flatBoost || 0) + (buff.ratioBoost || 0);
            if (amount === 0) continue;
            this.applyBuff(metrics, buff.typeHrid, amount, skillLevelType, skillSuccessType, skillId);
        }

        const upgrades = this.getLabyrinthUpgrades();
        metrics.actionSpeedBonus += upgrades.speed * UPGRADE_STEP;
        metrics.efficiencyBonus += upgrades.efficiency * UPGRADE_STEP;
        metrics.successBonus += upgrades.success * UPGRADE_SUCCESS_STEP;
        metrics.doubleProgressBonus += upgrades.doubleProgress * UPGRADE_STEP;
        metrics.experienceBonus += upgrades.experience * UPGRADE_STEP;

        return metrics;
    }

    /**
     * The guild buffs to score a skilling room with.
     *
     * Normally the server's own array for that action type — it is authoritative
     * and needs no help. A caller exploring shrine levels (the upgrade advisor,
     * or an edited sim loadout) passes the levels it wants instead, and only the
     * shrines whose level actually differs are rebuilt on top of that array. That
     * keeps every untouched shrine at the server's exact numbers, so a delta
     * measures the one level that changed rather than the gap between the game's
     * arithmetic and ours.
     *
     * @param {string} actionTypeHrid - e.g. '/action_types/milking'
     * @param {Object} [shrineLevels] - buffHrid → level being explored
     * @returns {Array} Buff objects
     */
    resolveGuildBuffs(actionTypeHrid, shrineLevels) {
        const live = dataManager.characterData?.guildActionTypeBuffsMap?.[actionTypeHrid] || [];
        if (!shrineLevels) return live;

        const detailMap = getGuildBuffDetailMap();
        let buffs = live;
        for (const [buffHrid, level] of Object.entries(shrineLevels)) {
            const detail = detailMap[buffHrid];
            // Combat shrines never appear in a skilling action type's array
            if (!detail || detail.isCombat) continue;
            const owned = dataManager.getCharacterGuildBuffLevel?.(buffHrid) || 0;
            if (level === owned) continue;
            buffs = applyGuildBuffLevel(buffs, detail, level);
        }
        return buffs;
    }

    /**
     * Apply a single buff to metrics based on its type
     */
    applyBuff(metrics, typeHrid, amount, skillLevelType, skillSuccessType, skillId) {
        if (typeHrid === skillLevelType) {
            metrics.skillLevelBonus += amount;
        } else if (typeHrid === '/buff_types/efficiency') {
            metrics.efficiencyBonus += amount;
        } else if (typeHrid === '/buff_types/action_speed') {
            metrics.actionSpeedBonus += amount;
        } else if (typeHrid === '/buff_types/labyrinth_double_progress') {
            metrics.doubleProgressBonus += amount;
        } else if (typeHrid === '/buff_types/success_rate' || typeHrid === skillSuccessType) {
            metrics.successBonus += amount;
        } else if (typeHrid === '/buff_types/wisdom') {
            metrics.experienceBonus += amount;
        } else if (typeHrid === '/buff_types/action_experience') {
            metrics.actionExperienceBonus += amount;
        } else if (
            typeHrid === '/buff_types/gathering' &&
            (skillId === 'milking' || skillId === 'foraging' || skillId === 'woodcutting')
        ) {
            // Official formula: DoubleProgress = Crate + Gathering (the three
            // gathering skills only) + Upgrade — gourmet does not apply in the lab
            metrics.gatheringBonus += amount;
        }
    }

    /**
     * Compute clear stats for a non-enhancing skilling room
     */
    computeSkillingClear(skillHrid, roomLevel) {
        const skillId = skillHrid.replace('/skills/', '');
        const actionTypeHrid = `/action_types/${skillId}`;
        const metrics = this.getSkillingMetrics(skillId, actionTypeHrid);

        const skills = dataManager.getSkills();
        const skill = skills?.find((s) => s.skillHrid === skillHrid);
        const baseLevel = skill?.level || 1;

        const effectiveLevel = baseLevel + metrics.skillLevelBonus;
        const levelDelta = effectiveLevel - roomLevel;
        const levelBonus = levelDelta >= 0 ? levelDelta * 0.005 : levelDelta * 0.01;
        const successChance = clampSuccessChance(
            SKILLING_CHALLENGE_BASE_RATE * (1 + levelBonus + metrics.successBonus)
        );
        const doubleChance = Math.min(1, Math.max(0, metrics.doubleProgressBonus + (metrics.gatheringBonus || 0)));

        const workPower = effectiveLevel * (1 + metrics.efficiencyBonus);
        const progressPerSuccess = Math.max(0, Math.floor(workPower));
        const targetProgress = roomLevel * 10;

        const actionTimeMs = roomActionMs(false, metrics.actionSpeedBonus);
        const actionSeconds = actionTimeMs / 1000;
        const attempts = roomAttempts(actionTimeMs);

        const clearStats = this.computeNonEnhancingClearStats(
            attempts,
            successChance,
            doubleChance,
            progressPerSuccess,
            targetProgress
        );
        const result = this.buildResult(clearStats, actionSeconds);
        result.type = 'skilling';
        result.effectiveLevel = effectiveLevel;
        result.baseLevel = baseLevel;
        result.successChance = successChance;
        // The terms successChance is built from, for the hover text that spells them out
        result.skillLevelBonus = metrics.skillLevelBonus;
        result.levelBonus = levelBonus;
        result.successBonus = metrics.successBonus;
        result.successBase = SKILLING_CHALLENGE_BASE_RATE;
        result.doubleChance = doubleChance;
        result.attempts = attempts;
        result.actionTimeMs = actionTimeMs;
        result.actionSeconds = actionSeconds;
        result.workPower = workPower;
        result.progressPerSuccess = progressPerSuccess;
        result.targetProgress = targetProgress;
        result.roomLevel = roomLevel;
        result.xpPerRoom = skillingRoomXp(roomLevel, metrics);
        result.skillHrid = skillHrid;
        this.attachSkillingWhatIfs(result, metrics, {
            attempts,
            successChance,
            doubleChance,
            levelBonus,
            effectiveLevel,
            progressPerSuccess,
            targetProgress,
            roomLevel,
        });
        return result;
    }

    /**
     * Attach what-if clear chances (level up, efficiency/speed tiers, labyrinth
     * upgrades) and XP/hour to a skilling result for the hover preview.
     */
    attachSkillingWhatIfs(result, metrics, params) {
        const {
            attempts,
            successChance,
            doubleChance,
            levelBonus,
            effectiveLevel,
            progressPerSuccess,
            targetProgress,
        } = params;
        const clampChance = (v) => Math.min(1, Math.max(0, v));
        const upgrades = this.getLabyrinthUpgrades();

        // +1 effective skill level (improves both success chance and work power)
        const nextLevel = effectiveLevel + 1;
        const nextLevelDelta = nextLevel - params.roomLevel;
        const nextLevelBonus = nextLevelDelta >= 0 ? nextLevelDelta * 0.005 : nextLevelDelta * 0.01;
        result.nextLevelClearChance = this.computeNonEnhancingClearStats(
            attempts,
            clampSuccessChance(SKILLING_CHALLENGE_BASE_RATE * (1 + nextLevelBonus + metrics.successBonus)),
            doubleChance,
            Math.max(0, Math.floor(nextLevel * (1 + metrics.efficiencyBonus))),
            targetProgress
        ).clearChance;

        // Efficiency needed to require one fewer progress unit
        result.efficiencyDelta = null;
        result.efficiencyTierClearChance = null;
        const neededUnits = progressPerSuccess > 0 ? Math.ceil(targetProgress / progressPerSuccess - 1e-9) : 0;
        if (neededUnits > 1 && effectiveLevel > 0) {
            const requiredPerSuccess = Math.ceil(targetProgress / (neededUnits - 1) - 1e-9);
            const requiredEfficiency = requiredPerSuccess / effectiveLevel - 1;
            if (Number.isFinite(requiredEfficiency)) {
                result.efficiencyDelta = Math.max(0, requiredEfficiency - metrics.efficiencyBonus);
                result.efficiencyTierClearChance = this.computeNonEnhancingClearStats(
                    attempts,
                    successChance,
                    doubleChance,
                    requiredPerSuccess,
                    targetProgress
                ).clearChance;
            }
        }

        // Action speed needed to fit one more attempt into the room
        result.speedDelta = Math.max(
            0,
            (BASE_SKILLING_TIME * (attempts + 1)) / ROOM_DURATION - 1 - metrics.actionSpeedBonus
        );
        result.speedTierClearChance = this.computeNonEnhancingClearStats(
            attempts + 1,
            successChance,
            doubleChance,
            progressPerSuccess,
            targetProgress
        ).clearChance;

        // Next labyrinth upgrade tiers (null when already maxed)
        result.nextSuccessUpgradeClearChance =
            upgrades.success < UPGRADE_MAX_LEVEL
                ? this.computeNonEnhancingClearStats(
                      attempts,
                      clampSuccessChance(
                          SKILLING_CHALLENGE_BASE_RATE * (1 + levelBonus + metrics.successBonus + UPGRADE_SUCCESS_STEP)
                      ),
                      doubleChance,
                      progressPerSuccess,
                      targetProgress
                  ).clearChance
                : null;
        result.nextDoubleUpgradeClearChance =
            upgrades.doubleProgress < UPGRADE_MAX_LEVEL
                ? this.computeNonEnhancingClearStats(
                      attempts,
                      successChance,
                      clampChance(doubleChance + UPGRADE_STEP),
                      progressPerSuccess,
                      targetProgress
                  ).clearChance
                : null;

        result.xpPerHour = roomXpPerHour(result.xpPerRoom, result.expectedSeconds, result.clearChance);
    }

    /**
     * Compute clear stats for an enhancing room
     */
    computeEnhancingClear(roomLevel) {
        const skillId = 'enhancing';
        const actionTypeHrid = '/action_types/enhancing';
        const metrics = this.getSkillingMetrics(skillId, actionTypeHrid);

        const skills = dataManager.getSkills();
        const skill = skills?.find((s) => s.skillHrid === '/skills/enhancing');
        const baseLevel = skill?.level || 1;

        const effectiveLevel = baseLevel + metrics.skillLevelBonus;
        const levelDelta = effectiveLevel - roomLevel;
        const levelBonus = levelDelta >= 0 ? levelDelta * 0.005 : levelDelta * 0.01;
        const successChance = clampSuccessChance(
            SKILLING_CHALLENGE_BASE_RATE * (1 + levelBonus + metrics.successBonus)
        );
        const doubleChance = Math.min(1, Math.max(0, metrics.doubleProgressBonus));

        const actionTimeMs = roomActionMs(true, metrics.actionSpeedBonus, levelDelta);
        const actionSeconds = actionTimeMs / 1000;
        const attempts = roomAttempts(actionTimeMs);
        const targetLevel = 5;

        const clearStats = this.computeEnhancingClearStats(attempts, successChance, doubleChance, targetLevel);
        const result = this.buildResult(clearStats, actionSeconds);
        result.type = 'enhancing';
        result.effectiveLevel = effectiveLevel;
        result.baseLevel = baseLevel;
        result.successChance = successChance;
        // The two terms successChance is built from, for the hover text that spells them out
        result.levelBonus = levelBonus;
        result.successBonus = metrics.successBonus;
        result.successBase = SKILLING_CHALLENGE_BASE_RATE;
        result.doubleChance = doubleChance;
        result.attempts = attempts;
        result.actionTimeMs = actionTimeMs;
        result.actionSeconds = actionSeconds;
        result.targetLevel = targetLevel;
        result.roomLevel = roomLevel;
        result.xpPerRoom = skillingRoomXp(roomLevel, metrics);
        result.skillHrid = '/skills/enhancing';
        this.attachEnhancingWhatIfs(result, metrics, {
            attempts,
            successChance,
            doubleChance,
            levelBonus,
            effectiveLevel,
            targetLevel,
            roomLevel,
        });
        return result;
    }

    /**
     * Attach what-if clear chances and XP/hour to an enhancing result.
     */
    attachEnhancingWhatIfs(result, metrics, params) {
        const { attempts, successChance, doubleChance, levelBonus, effectiveLevel, targetLevel } = params;
        const clampChance = (v) => Math.min(1, Math.max(0, v));
        const upgrades = this.getLabyrinthUpgrades();

        const nextLevelDelta = effectiveLevel + 1 - params.roomLevel;
        const nextLevelBonus = nextLevelDelta >= 0 ? nextLevelDelta * 0.005 : nextLevelDelta * 0.01;
        // A level above the room also speeds the attempts up
        result.nextLevelClearChance = this.computeEnhancingClearStats(
            roomAttempts(roomActionMs(true, metrics.actionSpeedBonus, nextLevelDelta)),
            clampSuccessChance(SKILLING_CHALLENGE_BASE_RATE * (1 + nextLevelBonus + metrics.successBonus)),
            doubleChance,
            targetLevel
        ).clearChance;

        result.speedDelta = Math.max(
            0,
            (BASE_ENHANCING_TIME * (attempts + 1)) / ROOM_DURATION -
                1 -
                metrics.actionSpeedBonus -
                enhancingLevelSpeed(effectiveLevel - params.roomLevel)
        );
        result.speedTierClearChance = this.computeEnhancingClearStats(
            attempts + 1,
            successChance,
            doubleChance,
            targetLevel
        ).clearChance;

        result.nextSuccessUpgradeClearChance =
            upgrades.success < UPGRADE_MAX_LEVEL
                ? this.computeEnhancingClearStats(
                      attempts,
                      clampSuccessChance(
                          SKILLING_CHALLENGE_BASE_RATE * (1 + levelBonus + metrics.successBonus + UPGRADE_SUCCESS_STEP)
                      ),
                      doubleChance,
                      targetLevel
                  ).clearChance
                : null;
        result.nextDoubleUpgradeClearChance =
            upgrades.doubleProgress < UPGRADE_MAX_LEVEL
                ? this.computeEnhancingClearStats(
                      attempts,
                      successChance,
                      clampChance(doubleChance + UPGRADE_STEP),
                      targetLevel
                  ).clearChance
                : null;

        result.xpPerHour = roomXpPerHour(result.xpPerRoom, result.expectedSeconds, result.clearChance);
    }

    buildResult(clearStats, actionSeconds) {
        const { clearChance, expectedAttemptsOnClear } = clearStats;
        if (clearChance <= 0) {
            return { clearChance: 0, expectedSeconds: Infinity };
        }
        const expectedSecondsOnSuccess = expectedAttemptsOnClear * actionSeconds;
        const expectedSeconds =
            (clearChance * expectedSecondsOnSuccess + (1 - clearChance) * ROOM_DURATION) / clearChance;
        return { clearChance, expectedSeconds };
    }

    /**
     * State machine for non-enhancing rooms.
     * Tracks probability distribution over progress units.
     */
    computeNonEnhancingClearStats(attempts, successChance, doubleChance, progressPerSuccess, targetProgress) {
        if (targetProgress <= 0) return { clearChance: 1, expectedAttemptsOnClear: 0 };
        if (attempts <= 0 || progressPerSuccess <= 0) return { clearChance: 0, expectedAttemptsOnClear: null };
        if (successChance <= 0) return { clearChance: 0, expectedAttemptsOnClear: null };

        const neededUnits = Math.ceil(targetProgress / progressPerSuccess - 1e-9);
        if (neededUnits <= 0) return { clearChance: 1, expectedAttemptsOnClear: 0 };
        if (neededUnits > attempts * 2) return { clearChance: 0, expectedAttemptsOnClear: null };

        const q0 = 1 - successChance;
        const q1 = successChance * (1 - doubleChance);
        const q2 = successChance * doubleChance;

        let stateDist = new Float64Array(neededUnits + 1);
        stateDist[0] = 1;
        let expectedAttemptsNumerator = 0;

        for (let attempt = 1; attempt <= attempts; attempt++) {
            const nextDist = new Float64Array(neededUnits + 1);

            for (let units = 0; units <= neededUnits; units++) {
                const prob = stateDist[units];
                if (prob <= 0) continue;

                if (units === neededUnits) {
                    nextDist[neededUnits] += prob;
                    continue;
                }

                nextDist[units] += prob * q0;
                nextDist[Math.min(neededUnits, units + 1)] += prob * q1;
                nextDist[Math.min(neededUnits, units + 2)] += prob * q2;
            }

            const reachedNow = nextDist[neededUnits] - stateDist[neededUnits];
            if (reachedNow > 0) {
                expectedAttemptsNumerator += attempt * reachedNow;
            }

            stateDist = nextDist;
        }

        const clearChance = Math.min(1, Math.max(0, stateDist[neededUnits]));
        const expectedAttemptsOnClear = clearChance > 0 ? expectedAttemptsNumerator / clearChance : null;
        return { clearChance, expectedAttemptsOnClear };
    }

    /**
     * State machine for enhancing rooms.
     * States are enhancement levels 0..targetLevel.
     * Fail: drop to max(0, level-1). Success: +1. Double: +2.
     */
    computeEnhancingClearStats(attempts, successChance, doubleChance, targetLevel, startLevel = 0) {
        if (targetLevel <= 0) return { clearChance: 1, expectedAttemptsOnClear: 0 };
        if (attempts <= 0) return { clearChance: 0, expectedAttemptsOnClear: null };
        if (successChance <= 0) return { clearChance: 0, expectedAttemptsOnClear: null };

        const failChance = 1 - successChance;
        const singleChance = successChance * (1 - doubleChance);
        const doubleSuccessChance = successChance * doubleChance;

        let stateDist = new Float64Array(targetLevel + 1);
        stateDist[Math.min(startLevel, targetLevel)] = 1;
        let expectedAttemptsNumerator = 0;

        for (let attempt = 1; attempt <= attempts; attempt++) {
            const nextDist = new Float64Array(targetLevel + 1);

            for (let level = 0; level <= targetLevel; level++) {
                const prob = stateDist[level];
                if (prob <= 0) continue;

                if (level === targetLevel) {
                    nextDist[targetLevel] += prob;
                    continue;
                }

                nextDist[Math.max(0, level - 1)] += prob * failChance;
                nextDist[Math.min(targetLevel, level + 1)] += prob * singleChance;
                nextDist[Math.min(targetLevel, level + 2)] += prob * doubleSuccessChance;
            }

            const reachedNow = nextDist[targetLevel] - stateDist[targetLevel];
            if (reachedNow > 0) {
                expectedAttemptsNumerator += attempt * reachedNow;
            }

            stateDist = nextDist;
        }

        const clearChance = Math.min(1, Math.max(0, stateDist[targetLevel]));
        const expectedAttemptsOnClear = clearChance > 0 ? expectedAttemptsNumerator / clearChance : null;
        return { clearChance, expectedAttemptsOnClear };
    }

    /**
     * Get the signed skip threshold for a skill from characterSetting.
     *
     * Native MWI persists thresholds across -999..999 and a negative one is a real
     * setting, not an unset sentinel: it skips rooms that far *below* the character's
     * effective level. The recommendation search here spans the same signed range, so
     * clamping the reader to zero made a saved -22 unreadable. Only the derived room
     * level is clamped (see getTargetRoomLevel), never the threshold.
     *
     * @param {string} skillHrid
     * @returns {number} Signed threshold, 0 when unset
     */
    getSkipThreshold(skillHrid) {
        const charSetting = dataManager.characterData?.characterSetting;
        if (!charSetting) return 0;

        const skillId = skillHrid.replace('/skills/', '');
        const key = `labyrinthSkip${skillId.charAt(0).toUpperCase()}${skillId.slice(1)}`;
        return Math.floor(Number(charSetting[key]) || 0);
    }

    /**
     * Get effective level for room assignment (base + tea crate only).
     * The game uses this to determine what room level a skip threshold maps to.
     */
    getEffectiveLevel(skillHrid) {
        const skillId = skillHrid.replace('/skills/', '');

        const skills = dataManager.getSkills();
        const skill = skills?.find((s) => s.skillHrid === skillHrid);
        const baseLevel = skill?.level || 1;

        const teaCrateBuffs = this.getTeaCrateBuffs();
        const skillLevelType = `/buff_types/${skillId}_level`;
        let teaLevelBonus = 0;
        for (const buff of teaCrateBuffs) {
            if (!buff?.typeHrid) continue;
            if (buff.typeHrid === skillLevelType) {
                teaLevelBonus += (buff.flatBoost || 0) + (buff.ratioBoost || 0);
            }
        }

        return baseLevel + teaLevelBonus;
    }

    /**
     * The character's combat skill levels, keyed the way `utils/combat-level.js`
     * wants them. Null when there are no skills to read yet.
     * @private
     * @returns {Object|null} skill name → level
     */
    _combatSkillLevels() {
        const skills = dataManager.getSkills?.();
        if (!Array.isArray(skills) || skills.length === 0) return null;

        const levels = {};
        let found = 0;
        for (const name of COMBAT_SKILLS) {
            const skill = skills.find((entry) => entry.skillHrid === `/skills/${name}`);
            if (!skill) continue;
            levels[name] = Number(skill.level) || 0;
            found++;
        }
        return found > 0 ? levels : null;
    }

    /**
     * The learned level of every ability any labyrinth loadout names.
     *
     * A room with a loadout assigned does not sim the equipped kit:
     * `applyLoadoutSnapshotToDTO` takes the ability *set* from the snapshot and
     * each one's *level* from `characterData.characterAbilities`. The snapshot
     * carries no level, so without this a levelled ability would change every
     * loadout room's sim and change nothing in the fingerprint. Restricted to
     * the abilities loadouts actually name — the full learned book would drop
     * the whole combat cache when an ability nothing equips went up.
     * @private
     * @returns {Object} abilityHrid → learned level
     */
    _loadoutAbilityLevels() {
        const named = new Set();
        for (const snapshot of Object.values(loadoutSnapshot.snapshots || {})) {
            for (const ability of snapshot?.abilities || []) {
                if (ability?.abilityHrid) named.add(ability.abilityHrid);
            }
        }
        if (named.size === 0) return {};

        const levels = {};
        for (const ability of dataManager.characterData?.characterAbilities || []) {
            if (ability?.abilityHrid && named.has(ability.abilityHrid)) {
                levels[ability.abilityHrid] = Number(ability.level) || 1;
            }
        }
        return levels;
    }

    /**
     * Whether every labyrinth combat room sims a saved loadout, so the worn
     * ability kit reaches none of them.
     *
     * `buildLabyrinthPlayerDTO` replaces the abilities wholesale from the
     * loadout snapshot, and only keeps the worn kit for a room with no
     * assignment or whose assigned loadout the store does not hold. The lab
     * swaps loadouts between rooms, so hashing the worn kit while every room
     * has its own loadout threw the cache away on each swap. False (kit is an
     * input) when the monster list is unreadable, as nothing can be ruled out.
     * @private
     * @returns {boolean}
     */
    _everyCombatRoomHasLoadout() {
        const monsters = getLabyrinthMonsters();
        if (!monsters.length) return false;
        return monsters.every((monster) => {
            const loadoutId = this.getLabyrinthLoadoutId(monster.hrid);
            return loadoutId > 0 && Boolean(loadoutSnapshot.snapshots?.[loadoutId]);
        });
    }

    /**
     * The gear and talismans the combat rooms' loadouts keep on in their blank slots, as one comparable string.
     * @private
     * @returns {string}
     */
    _keptGearSignature() {
        const loadouts = new Set(getLabyrinthMonsters().map((monster) => this.getLabyrinthLoadoutId(monster.hrid)));
        return [...loadouts].map((id) => `${id}${this._keptGearPart(id)}`).join('|');
    }

    /**
     * The ability kit and house rooms the sim would run, read off the DTO
     * builder rather than re-derived.
     *
     * Going through `buildPlayerDTO` is the point: it is the only thing that
     * decides which ability lands in which slot and what a house room's level
     * reads as, and a second copy of that logic here would drift and silently
     * stop matching the build being simulated. Null when there is nothing to
     * read yet — `buildPlayerDTO` logs and returns null without character or
     * client data, so both are checked first rather than provoking it.
     *
     * With a saved loadout on every combat room no labyrinth sim reads the worn
     * kit, so by default `equipped` is {@link LOADOUT_ONLY_ABILITIES} and a worn
     * ability change is invisible. That reduction is for labyrinth consumers
     * only: a zone-context sim (`probeSetup` with a zone) fights with the worn
     * abilities, so it passes `wornKit` and gets the real slots.
     * @private
     * @param {{wornKit?: boolean}} [options] - `wornKit` keeps the worn abilities in the result
     * @returns {{abilities: Object, houseRooms: Object}|null}
     */
    _simBuildInputs({ wornKit = false } = {}) {
        if (!dataManager.characterData || !dataManager.getInitClientData?.()) return null;
        const dto = buildPlayerDTO();
        if (!dto) return null;
        return {
            abilities: {
                equipped: !wornKit && this._everyCombatRoomHasLoadout() ? LOADOUT_ONLY_ABILITIES : dto.abilities,
                learned: this._loadoutAbilityLevels(),
            },
            houseRooms: dto.houseRooms,
        };
    }

    /**
     * Get the player's effective combat level (used as base for skip threshold
     * calculations). The game computes room level as:
     * playerEffectiveCombatLevel + skipThreshold - 1.
     *
     * The server's own figure is preferred when it is there. When it is not —
     * before the first character update lands — the level is computed from the
     * combat skills with the game's formula rather than guessed: a hardcoded
     * 100 silently moved every recommendation by however far the character was
     * from it, and a level-40 character was told to skip sixty levels too high.
     *
     * @param {Object|null} [playerDTO] - A build to read instead of the live character (one imported into the Lab)
     * @param {string[]} [crateHrids] - The crates that build runs with
     * @returns {number|null} Effective combat level, or null when there is no
     *   character data to derive one from — callers must not invent one
     */
    getPlayerEffectiveCombatLevel(playerDTO = null, crateHrids = []) {
        if (playerDTO) {
            const built = Object.fromEntries(
                COMBAT_SKILLS.map((name) => [name, Number(playerDTO[`${name}Level`]) || 0])
            );
            return (
                computeCombatLevel(built).level +
                this._getCrateCombatLevelBonus(built, this._combatCrateBuffsOf(crateHrids))
            );
        }
        const serverLevel = dataManager.characterData?.combatUnit?.combatDetails?.combatLevel;
        const levels = this._combatSkillLevels();

        let baseCombatLevel = null;
        if (Number.isFinite(serverLevel) && serverLevel > 0) {
            baseCombatLevel = Math.floor(serverLevel);
        } else if (levels) {
            baseCombatLevel = computeCombatLevel(levels).level;
        }
        if (!(baseCombatLevel > 0)) return null;

        return baseCombatLevel + this._getCrateCombatLevelBonus(levels);
    }

    /**
     * Combat level bonus from the equipped labyrinth crates.
     *
     * `/buff_types/combat_level` and `/buff_types/action_level` move the level
     * directly. Per-skill level buffs do not: combat level is a weighted
     * average, so ten levels of Melee and ten of Stamina are worth different
     * amounts, and which is worth more depends on the rest of the build. They
     * used to be averaged, which is the one thing the formula never does.
     * Instead the skills are bumped and the formula re-run — the same
     * measure-don't-tabulate trick `combatValueOf` uses — so an offensive
     * skill that carries the doubled term is credited at 0.6 per level and a
     * skill that carries nothing at 0.1.
     *
     * @private
     * @param {Object|null} levels - Combat skill levels, from _combatSkillLevels()
     * @param {Array<Object>} [crateBuffs] - The crate buffs to count; the live crates' by default
     * @returns {number} Levels of combat gained, 0 when nothing applies
     */
    _getCrateCombatLevelBonus(levels, crateBuffs = this.getCombatCrateBuffs()) {
        if (crateBuffs.length === 0) return 0;

        let directLevelBonus = 0;
        const skillBumps = {};
        let bumped = false;

        for (const buff of crateBuffs) {
            if (!buff?.typeHrid) continue;
            const amount = (buff.flatBoost || 0) + (buff.ratioBoost || 0);
            if (!Number.isFinite(amount) || amount === 0) continue;

            if (buff.typeHrid === '/buff_types/combat_level' || buff.typeHrid === '/buff_types/action_level') {
                directLevelBonus += amount;
                continue;
            }
            const match = /^\/buff_types\/(\w+)_level$/.exec(buff.typeHrid);
            const skill = match?.[1];
            if (!skill || !COMBAT_SKILLS.includes(skill)) continue;
            skillBumps[skill] = (skillBumps[skill] || 0) + amount;
            bumped = true;
        }

        // Without the character's levels there is no way to know which skill
        // carries the doubled term, so the per-skill buffs are left out rather
        // than folded in at a made-up weight
        if (!bumped || !levels) return Math.max(0, directLevelBonus);

        const boosted = { ...levels };
        for (const [skill, amount] of Object.entries(skillBumps)) {
            boosted[skill] = (boosted[skill] || 0) + amount;
        }
        const gain = computeCombatLevel(boosted).exact - computeCombatLevel(levels).exact;
        return Math.max(0, directLevelBonus + gain);
    }

    /**
     * Compute target room level from effective level + signed skip threshold.
     * Matches native MWI's boundary: floor(effectiveLevel + skipThreshold - 1).
     * The clamp belongs here, on the derived level, not on the threshold.
     *
     * @param {string} skillHrid
     * @returns {number} Room level, 0 when unset or when the threshold puts it below room 1
     */
    getTargetRoomLevel(skillHrid) {
        const skipThreshold = this.getSkipThreshold(skillHrid);
        // Unset means the key is absent from characterSetting, not that it holds 0: the game
        // ships every threshold at 100 and a saved 0 is a real value (skip rooms from your own
        // level up). The automation panel reads a room level of 0 as "no skip configured, draw
        // no badge", so only an absent key may report it.
        if (skipThreshold === 0 && !this._hasSkipSetting(`labyrinthSkip${this._skillSuffix(skillHrid)}`)) return 0;
        const effectiveLevel = this.getEffectiveLevel(skillHrid);
        return Math.max(0, Math.floor(effectiveLevel + skipThreshold - 1));
    }

    /**
     * Get the signed skip threshold for a combat room from characterSetting.
     * Native MWI uses the same -999..999 setting domain for combat and skilling rooms.
     *
     * @param {string} monsterHrid
     * @returns {number} Signed threshold, 0 when unset
     */
    getCombatSkipThreshold(monsterHrid) {
        const charSetting = dataManager.characterData?.characterSetting;
        if (!charSetting) return 0;

        return Math.floor(Number(charSetting[this._combatSkipKey(monsterHrid)]) || 0);
    }

    /** @private characterSetting key of a combat room's skip threshold */
    _combatSkipKey(monsterHrid) {
        const pascal = monsterHrid
            .replace('/monsters/', '')
            .split('_')
            .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
            .join('');
        return `labyrinthSkip${pascal}`;
    }

    /** @private Capitalized skill id used in a skill room's skip key */
    _skillSuffix(skillHrid) {
        const skillId = skillHrid.replace('/skills/', '');
        return `${skillId.charAt(0).toUpperCase()}${skillId.slice(1)}`;
    }

    /**
     * Whether the character has a saved skip threshold under this key. A saved 0 counts; only an
     * absent (or non-numeric) value does not.
     * @private
     */
    _hasSkipSetting(key) {
        const value = dataManager.characterData?.characterSetting?.[key];
        return value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value));
    }

    /**
     * Whether the character has a saved skip threshold for a skilling room. A saved 0 counts.
     * @param {string} skillHrid
     * @returns {boolean}
     */
    hasSkillSkipSetting(skillHrid) {
        return this._hasSkipSetting(`labyrinthSkip${this._skillSuffix(skillHrid)}`);
    }

    /**
     * Room level a combat room would be fought at per the automation skip
     * threshold (effective combat level + skip − 1), ignoring any live run.
     */
    getCombatSkipRoomLevel(monsterHrid) {
        const skipThreshold = this.getCombatSkipThreshold(monsterHrid);
        // Unset means an absent key, not a saved 0 — see getTargetRoomLevel
        if (skipThreshold === 0 && !this._hasSkipSetting(this._combatSkipKey(monsterHrid))) return 0;
        const effectiveCombatLevel = this.getPlayerEffectiveCombatLevel();
        if (!(effectiveCombatLevel > 0)) return 0;
        return Math.max(0, Math.floor(effectiveCombatLevel + skipThreshold - 1));
    }

    /**
     * Get the labyrinth loadout ID for a monster from characterSetting
     */
    getLabyrinthLoadoutId(monsterHrid) {
        const charSetting = dataManager.characterData?.characterSetting;
        if (!charSetting) return 0;

        const monsterName = monsterHrid.replace('/monsters/', '');
        const pascal = monsterName
            .split('_')
            .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
            .join('');
        return Number(charSetting[`labyrinthLoadout${pascal}`]) || 0;
    }

    /**
     * Build a player DTO with the labyrinth loadout applied.
     *
     * Null means "not simmable right now", and a configured loadout the
     * snapshot store has not loaded yet is exactly that: the store fills from
     * IndexedDB asynchronously, so early in a session `snapshots` is empty for
     * a character whose loadouts are perfectly well saved. Falling through to
     * the worn gear there sims the wrong build and returns a legitimate-looking
     * number — the 0% badges this guard exists to prevent.
     *
     * Once the store IS loaded, a loadout id it does not hold is a deleted or
     * never-saved loadout, not a race, and the long-standing worn-gear fallback
     * stands: those rooms keep answering rather than being bricked forever.
     * @param {number} loadoutId - 0 when no loadout is assigned
     * @returns {Object|null}
     */
    buildLabyrinthPlayerDTO(loadoutId) {
        const dto = buildPlayerDTO();
        if (!dto) return null;

        // Combat scrolls are not effective inside the labyrinth; the live
        // scroll list `buildPlayerDTO` read is dropped here, and the worker's
        // labyrinth branch strips it again for sims that bypass this builder
        dto.scrollBuffs = [];

        // A configured loadout with the store still loading: not yet simmable
        if (Number(loadoutId) > 0 && !loadoutSnapshot.snapshotsReady) return null;

        const snapshot = loadoutSnapshot.snapshots[loadoutId];
        if (snapshot) {
            const gameData = buildGameDataPayload();
            // The snapshot itself, never its name: the adapter resolves a name
            // with a first-match search, so two loadouts sharing a name sent
            // every room configured for the second one through the first one's
            // gear — a skilling outfit, say, simmed as the fighting build. A
            // nameless loadout fell back to whatever was worn the same way.
            // It is this character's own, so a slot the loadout leaves blank keeps the worn piece, as the game does.
            // Which pieces those are is in the room's cache key (`_keptGearPart`)
            applyLoadoutSnapshotToDTO(dto, snapshot, gameData, { keepWorn: true });
        }
        return dto;
    }

    /**
     * Build labyrinth combat upgrade buffs from characterInfo
     */
    getLabyrinthCombatBuffs() {
        const info = dataManager.characterData?.characterInfo;
        if (!info) return [];

        const buffs = [];
        const defs = [
            ['labyrinthCombatDamageLevel', 'combat_damage', '/buff_types/damage', 'ratioBoost'],
            ['labyrinthAttackSpeedLevel', 'attack_speed', '/buff_types/attack_speed', 'ratioBoost'],
            ['labyrinthCastSpeedLevel', 'cast_speed', '/buff_types/cast_speed', 'flatBoost'],
            ['labyrinthCriticalRateLevel', 'critical_rate', '/buff_types/critical_rate', 'flatBoost'],
        ];
        for (const [infoKey, uniqueKey, typeHrid, valueKey] of defs) {
            const level = Math.max(0, Math.floor(Number(info[infoKey]) || 0));
            if (level <= 0) continue;
            const buff = {
                uniqueHrid: `/buff_uniques/labyrinth_upgrade_${uniqueKey}`,
                typeHrid,
                ratioBoost: 0,
                ratioBoostLevelBonus: 0,
                flatBoost: 0,
                flatBoostLevelBonus: 0,
                startTime: '0001-01-01T00:00:00Z',
                duration: 0,
            };
            buff[valueKey] = level * UPGRADE_STEP;
            buffs.push(buff);
        }
        return buffs;
    }

    /**
     * Handle incoming labyrinth_room_progress WS message
     */
    onLiveProgress(data) {
        if (!config.getSetting('labyrinthLiveProgress')) {
            // As the combat readout does: switched off mid-room, it comes down
            // now rather than when the stale timer gets round to it
            this.clearLiveProgress();
            return;
        }
        this.refreshLiveProgress(data);
    }

    // -------------------------------------------------------------------------
    // Live clear chance for combat rooms
    //
    // Skilling rooms get a live number from labyrinth_room_progress, which
    // carries everything the closed-form math needs. Combat rooms carry no such
    // message — the tile badge's win rate comes from simulating the fight
    // beforehand, and once you are in it, it says nothing about how this one is
    // going. battle_updated is the missing input: it pushes both sides' current
    // and maximum hitpoints about three times a second.
    // -------------------------------------------------------------------------

    /**
     * Whether the header is showing a labyrinth fight. Read from the title
     * rather than from run state, following the battle counter: a labyrinth run
     * stays active while you fight regular zones, so the flags mislabel it.
     * @returns {boolean}
     */
    inLabyrinthFight() {
        return isLabyrinthFightActive();
    }

    /**
     * Track a labyrinth fight and show the odds of clearing it.
     *
     * battle_updated is a sparse delta — around a fifth of real ticks carry
     * only one side. A missing unit means unchanged, never fight over: each
     * tick is merged into the last-known unit state, and the readout only
     * comes down on a real boundary (fight left, ticks gone stale, a new
     * battle, the setting turned off) — a thin tick must not remove it.
     *
     * @param {Object} data - battle_updated payload
     */
    onBattleUpdated(data) {
        if (!config.getSetting('labyrinthLiveProgress')) {
            // Turned off mid-fight, the readout comes down now — not whenever
            // the stale timer would have got round to it
            if (!this._liveCombatIdle()) this.clearLiveCombat();
            return;
        }
        if (!this.inLabyrinthFight()) {
            // Every tick of every ordinary fight lands here. Clearing what is
            // already clear cost a second labyrinth check and a page-wide search
            // for a readout that is not there, so only a readout that is up, or
            // a fight, timer or remembered text that could bring it back, is cleared.
            if (!this._liveCombatIdle()) this.clearLiveCombat();
            return;
        }

        const fight = this._fight;
        const tickPlayer = data?.pMap?.['0'];
        const tickMonster = data?.mMap?.['0'];
        const player = tickPlayer ? { ...fight?.lastPlayer, ...tickPlayer } : fight?.lastPlayer || null;
        const monster = tickMonster ? { ...fight?.lastMonster, ...tickMonster } : fight?.lastMonster || null;

        // A tick the merge cannot make a whole fight out of cannot open one —
        // and must not close one either. For an open fight it is still a
        // heartbeat: the stale timer refreshes and the node stays put.
        if (!player || !monster || !(monster.mHP > 0) || !(player.mHP > 0)) {
            if (fight) {
                this._armLiveCombatStaleTimer();
                this._ensureLiveCombatNode();
            }
            return;
        }

        // battleId stays put across labyrinth attempts, so a retry needs another
        // signal: an attack counter that reset, a monster maximum that changed,
        // or the monster's health leaping back to full. That last one counts only
        // the spawn's jump from low to full, not the bump a self-healing monster
        // gives itself mid-fight — see isFreshLabyrinthFight. new_battle is the
        // announced boundary (onNewBattle); this heuristic covers fights joined
        // mid-stream and whatever the socket never announced.
        const isNewFight = isFreshLabyrinthFight(fight, {
            battleId: data.battleId ?? fight?.battleId,
            monsterMaxHp: monster.mHP,
            monsterHp: monster.cHP,
            atkCounter: Number(player.atkCounter) || 0,
        });

        if (isNewFight) {
            this._fight = this._openFight(data.battleId ?? fight?.battleId, player, monster, !fight);
        }
        this._fight.lastPlayer = player;
        this._fight.lastMonster = monster;
        this._fight.lastMonsterHp = monster.cHP;
        this._fight.lastAtkCounter = Number(player.atkCounter) || 0;

        const started = this._fight;
        const observedSeconds = (Date.now() - started.startedAt) / 1000;
        const monsterHpFraction = monster.cHP / monster.mHP;
        const playerHpFraction = player.cHP / player.mHP;

        const prior = this._livePrior(started, observedSeconds);
        const estimate = estimateLiveClearChance({
            monsterHpFraction,
            playerHpFraction,
            observedSeconds,
            monsterLostFraction: started.firstMonsterFraction - monsterHpFraction,
            playerLostFraction: started.firstPlayerFraction - playerHpFraction,
            remainingSeconds: started.caughtStart ? Math.max(0, FIGHT_TIMEOUT_SECONDS - observedSeconds) : null,
            prior,
        });
        // The replayed figure is the better answer once one has landed for this
        // fight, and it keeps the header until the fight ends — a slow replay
        // does not hand it back to an extrapolation that disagrees. The
        // extrapolation covers only the seconds before the first replay lands,
        // and the whole fight if the setting is off or the replay path has gone
        // quiet past the ceiling.
        const replay = this._replay;
        const fresh =
            !!replay &&
            replay.fightStartedAt === started.startedAt &&
            Date.now() - replay.at < LIVE_SIM_MAX_AGE_MS &&
            !!config.getSetting('labyrinthLiveCombatSim');
        const replayAgeSeconds = fresh ? Math.round((Date.now() - replay.at) / 1000) : 0;
        // An extrapolation the fight has not yet earned is shown as a band
        // rather than as a figure. The arithmetic behind it is untouched — this
        // is only a refusal to quote a number to a precision the evidence does
        // not support, which is what read as the readout swinging wildly.
        const display = liveClearDisplay({
            estimate,
            replay: fresh ? replay : null,
            previousBand: started.band || null,
            previousSmoothed: started.smoothed ?? null,
        });
        started.band = display.band;
        started.smoothed = display.smoothed;
        const text = display.text;
        // Without its clock the replay would be given a full timer, and read high
        if (started.caughtStart) {
            this.maybeReplayFight(started, {
                monsterHpFraction,
                playerHpFraction,
                // Guarded on the denominator it divides by, not on health: `player`
                // is a sparse battle_updated delta merged over the last one, so a
                // field the server has never sent is undefined. mHP is validated
                // above for exactly that reason; mMP has to be too, or a fight whose
                // mana was never carried hands the replay Infinity or NaN.
                playerMpFraction: player.mMP > 0 && Number.isFinite(player.cMP) ? player.cMP / player.mMP : 1,
                observedSeconds,
                elapsedSeconds: observedSeconds,
            });
        }

        // battle_updated stops arriving the moment the fight ends, and nothing
        // else would take the readout down — so it expires itself. Refreshed
        // before the redraw throttle, because a tick we chose not to draw is
        // still the fight telling us it is alive.
        this._armLiveCombatStaleTimer();

        // Ticks arrive several times a second and the estimate moves on every
        // one of them, which reads as flicker rather than as information. Nobody
        // is deciding anything on the difference between two readings a third of
        // a second apart, so only one per second is drawn. A skipped draw still
        // re-seats the node: the game re-rendering the header takes the span
        // with it, and the next tick is the repair.
        const now = Date.now();
        if (this._liveCombatDrawnAt && now - this._liveCombatDrawnAt < LIVE_COMBAT_REDRAW_MS) {
            this._ensureLiveCombatNode();
            return;
        }
        this._liveCombatDrawnAt = now;

        const clock = estimate?.timerKnown ? ` | ${Math.round(estimate.remainingSeconds)}s left` : '';
        if (!text) {
            // Before MIN_ELAPSED_SECONDS there is no chance worth quoting. A
            // placeholder holds the slot instead of blinking the node in and
            // out at every fight's start.
            this.renderLiveNode(` [Clear …${clock}]`, [
                started.caughtStart
                    ? 'Sizing up this fight — too early to quote a chance'
                    : 'Joined this fight in progress and its room timer is unknown, so no chance is quoted',
            ]);
            return;
        }
        this.renderLiveNode(
            ` [${text}${clock}]`,
            [
                `You ${player.cHP}/${player.mHP} · ${monster.cHP}/${monster.mHP} monster`,
                Number.isFinite(estimate?.killSeconds)
                    ? `Kill in ~${Math.round(estimate.killSeconds)}s`
                    : 'Not killing it',
                Number.isFinite(estimate?.deathSeconds)
                    ? `Dead in ~${Math.round(estimate.deathSeconds)}s`
                    : 'Taking no damage',
                fresh
                    ? `Replayed this fight ${replay.trials} times from here — ±${(replay.halfWidth * 100).toFixed(1)}% (${replayAgeSeconds}s ago)`
                    : `${estimate.reason}${estimate.confident ? '' : ' — early, so shown as a range'}`,
                display.source === 'provisional'
                    ? `Latest reading ${(estimate.clearChance * 100).toFixed(0)}%, averaged to ` +
                      `${(display.smoothed * 100).toFixed(0)}% — health arrives in lumps, so a single reading swings`
                    : '',
                fresh && Number.isFinite(estimate?.clearChance)
                    ? `Extrapolated from health lost: ${(estimate.clearChance * 100).toFixed(0)}%`
                    : '',
                prior !== null
                    ? `The room was simulated at ${(prior * 100).toFixed(0)}% beforehand, which counts for less as the fight goes on`
                    : '',
                estimate?.timerKnown
                    ? `${Math.round(estimate.remainingSeconds)}s left on the room timer`
                    : 'Joined this fight in progress, so the room timer is unknown: too little time left even at the most it could be',
                fresh
                    ? 'Approximate: the replay restores health, mana and the clock, but cooldowns, buffs and DoTs start fresh — so it reads a fight with spent cooldowns slightly high'
                    : 'Extrapolated from the health lost so far; abilities and procs are not modelled',
            ].filter(Boolean)
        );
    }

    /**
     * Replay this fight from where it stands, many times over, and count how
     * often it ends in a clear.
     *
     * The extrapolated figure races two rates of health loss and knows nothing
     * about abilities, procs, healing or what the monster does at low health.
     * This runs the actual combat engine instead, with both sides rewound to
     * their current health and the room timer already part-spent — so every
     * replay is an independent continuation of the fight on screen, and the win
     * rate over them is the answer to the question being asked.
     *
     * What it still cannot see is anything the socket does not send: buff
     * timers, ability cooldowns, how many bites of food are left. Each replay
     * starts those fresh, which flatters a fight whose cooldowns are actually
     * spent. That error shrinks as a fight goes on and the remaining window
     * gets shorter.
     *
     * @param {Object} state - { monsterHpFraction, playerHpFraction, playerMpFraction, elapsedSeconds }
     * @returns {Promise<Object|null>} { clearChance, trials, halfWidth } or null
     */
    /**
     * Which monster, at what level, the fight in progress is against.
     *
     * The grid is asked first — it is the authority, and carries the room's own
     * recommended level. The action bar is the fallback, and the reason there
     * is one: before a `labyrinth_updated` message has landed this session the
     * grid knows nothing, and without an answer here the live readout has no
     * sim to run and falls back to extrapolating off two health bars. That
     * fallback is legitimate but noisy, and it was being used far more often
     * than it needed to be.
     *
     * @returns {{monsterHrid: string, roomLevel: number, source: string}|null}
     */
    liveRoomContext() {
        const room = this.currentRoom();
        const gridLevel = Math.max(0, Math.floor(Number(room?.recommendedLevel) || 0));
        if (room?.monsterHrid && gridLevel > 0) {
            return { monsterHrid: room.monsterHrid, roomLevel: gridLevel, source: 'grid' };
        }

        // Is this a labyrinth fight at all: the running action says so, whatever language the
        // header is in
        if (!this.inLabyrinthFight()) return null;
        // The room's level exists only in the header text (the battle carries no labyrinth level),
        // read by position — the last number — not by an English label
        const header = document.querySelector("div[class*='Header_actionName']");
        const parsed = parseLabyrinthActionName(header?.textContent, { assumeLabyrinth: true });
        if (!parsed || !(parsed.level > 0)) return null;
        // The monster comes from the battle in progress; its display name is the fallback
        const monsterMap = dataManager.getInitClientData()?.combatMonsterDetailMap;
        const battleMonsters = dataManager.battleData?.monsters;
        const battleHrid = (Array.isArray(battleMonsters) ? battleMonsters : Object.values(battleMonsters || {}))[0]
            ?.hrid;
        const monsterHrid =
            battleHrid && monsterMap?.[battleHrid] ? battleHrid : monsterHridByName(parsed.name, monsterMap);
        if (!monsterHrid) return null;
        return { monsterHrid, roomLevel: parsed.level, source: 'header' };
    }

    async simulateFromHere(state) {
        const context = this.liveRoomContext();
        if (!context) return null;
        const { monsterHrid, roomLevel } = context;

        const loadoutId = this.getLabyrinthLoadoutId(monsterHrid);
        const dto = this.buildLabyrinthPlayerDTO(loadoutId);
        if (!dto) return null;

        const simResult = await runLabyrinthSimulation({
            gameData: buildGameDataPayload(),
            playerDTOs: [dto],
            zoneHrid: '/actions/combat/fly',
            monsterHrid,
            roomLevel,
            crates: this.getCrateHrids(),
            // Each replay is only the seconds this fight has left, so even a
            // few hundred of them cost a fraction of a tile badge's sim
            hours: 1,
            precision: { minTrials: LIVE_SIM_TRIALS, maxTrials: LIVE_SIM_TRIALS },
            liveState: {
                monsterHpFraction: state.monsterHpFraction,
                playerHpFraction: state.playerHpFraction,
                playerMpFraction: state.playerMpFraction,
                elapsedNs: Math.max(0, state.elapsedSeconds) * 1e9,
            },
            // The character's own, so the replay behind the live readout is
            // running the same character the tile badges and the Lab Sim are.
            // Neither buff the engine models changes a win rate, so this does
            // not move the number on the attempt bar today — it stops the live
            // path being the one place that says the buffs are off.
            communityBuffs: getCommunityBuffs(),
            labyrinthCombatBuffs: this.getLabyrinthCombatBuffs(),
        });

        const trials = simResult.labyAttemptCount || 0;
        if (trials <= 0) return null;
        const wins = simResult.encounters || 0;
        return { clearChance: wins / trials, trials, halfWidth: wilsonInterval(wins, trials).halfWidth };
    }

    /**
     * Kick off a replay when the last one is stale, at most one at a time.
     * @param {Object} fight - The tracked fight record
     * @param {Object} state - Live fight state
     */
    maybeReplayFight(fight, state) {
        if (!config.getSetting('labyrinthLiveCombatSim')) return;
        if (this._replayRunning) return;
        if (state.observedSeconds < MIN_ELAPSED_SECONDS) return;
        if (
            this._replay?.fightStartedAt === fight.startedAt &&
            Date.now() - this._replay.landedAt < LIVE_SIM_REFRESH_MS
        ) {
            return;
        }

        // `at` is when the fight state was sampled, which is what the replay describes: a slow replay
        // lands already that much out of date. The refresh cadence runs from when it landed.
        const sampledAt = Date.now();
        this._replayRunning = true;
        this.simulateFromHere(state)
            .then((result) => {
                // A replay that landed after its fight ended describes a moment
                // that no longer exists, so it is tagged with the fight it came
                // from and discarded when that stops matching
                if (result) {
                    this._replay = { ...result, at: sampledAt, landedAt: Date.now(), fightStartedAt: fight.startedAt };
                }
            })
            .catch((error) => {
                if (error?.message !== 'Cancelled') {
                    console.error('[LabyrinthClearRate] Live fight replay failed:', error);
                }
            })
            .finally(() => {
                this._replayRunning = false;
            });
    }

    /**
     * A new battle is the boundary the socket announces outright, where the
     * tick heuristic only ever infers one. The old readout comes down and the
     * fight record restarts, seeded from the snapshot where it carries enough
     * to seed from — a battle announced at its start has a knowable clock.
     * @param {Object} data - new_battle payload
     */
    onNewBattle(data) {
        if (!config.getSetting('labyrinthLiveProgress')) return;
        this.clearLiveCombat();
        this._fight = null;
        if (!this.inLabyrinthFight()) return;

        const monsters = Array.isArray(data?.monsters) ? data.monsters : Object.values(data?.monsters || {});
        const monsterMaxHp = Number(monsters[0]?.maxHitpoints ?? monsters[0]?.combatDetails?.maxHitpoints);
        if (!(monsterMaxHp > 0)) return; // the first tick opens the fight instead
        this._fight = this._fightFromBattle(data, Date.now());
    }

    /**
     * A fight record from a `new_battle`, whether it opens the fight or repeats one under way.
     * @param {Object} data - new_battle payload
     * @param {number} arrivedAt - When it was received, ms
     * @returns {Object}
     */
    _fightFromBattle(data, arrivedAt) {
        const monster = Object.values(data?.monsters || {})[0];
        const player = Object.values(data?.players || {})[0];
        const share = (unit) => {
            const max = Number(unit?.maxHitpoints ?? unit?.combatDetails?.maxHitpoints);
            const hp = Number(unit?.currentHitpoints ?? unit?.combatDetails?.currentHitpoints);
            return max > 0 && hp > 0 ? Math.min(1, hp / max) : 1;
        };
        const monsterMaxHp = Number(monster?.maxHitpoints ?? monster?.combatDetails?.maxHitpoints);
        // Both sides open on their first swing with nothing landed
        const underway =
            share(monster) < 1 ||
            monster?.damageSplatCounter > 0 ||
            player?.damageSplatCounter > 0 ||
            player?.attackAttemptCounter > 1;
        const startedAt = fightStartedAt({
            arrivedAt,
            spawnTime: monster?.spawnTime,
            loginTime: dataManager.characterData?.currentTimestamp,
            clockOffset: clockOffsetMs(),
            underway,
        });
        // With the start known the whole fight is measured, and both sides enter a room at full health
        const whole = underway && startedAt !== null;
        return {
            battleId: data?.battleId,
            monsterHrid: monster?.hrid || null,
            monsterMaxHp,
            startedAt: startedAt ?? arrivedAt,
            caughtStart: startedAt !== null,
            firstMonsterFraction: whole ? 1 : share(monster),
            firstPlayerFraction: whole ? 1 : share(player),
            lastMonsterHp: share(monster) * monsterMaxHp,
            lastAtkCounter: 0,
        };
    }

    /**
     * A fight record from a tick, when no `new_battle` opened one here. The battle dataManager
     * holds supplies the start when it is this one: the readout may be wired after it arrived.
     * @param {*} battleId - The tick's battle
     * @param {Object} player - Merged player unit
     * @param {Object} monster - Merged monster unit
     * @param {boolean} first - Nothing was being watched, so the held battle has not been used up by an earlier fight
     * @returns {Object}
     */
    _openFight(battleId, player, monster, first) {
        const held = first ? dataManager.battleData : null;
        const receivedAt = dataManager.battleDataReceivedAt;
        if (receivedAt > 0 && Object.values(held?.monsters || {})[0]?.maxHitpoints === monster.mHP) {
            const fight = this._fightFromBattle(held, receivedAt);
            const age = Date.now() - fight.startedAt;
            if (fight.caughtStart && age <= FIGHT_TIMEOUT_SECONDS * 1000) return { ...fight, battleId };
        }
        return {
            battleId,
            monsterMaxHp: monster.mHP,
            startedAt: Date.now(),
            // Full health alone does not say the fight just began: a monster can go a whole
            // room without being hit. Both sides' counters open at one swing and no blows.
            caughtStart:
                monster.cHP >= monster.mHP &&
                !(monster.dmgCounter > 0) &&
                !(player.dmgCounter > 0) &&
                !(player.atkCounter > OPENING_SWINGS),
            firstMonsterFraction: monster.cHP / monster.mHP,
            firstPlayerFraction: player.cHP / player.mHP,
        };
    }

    /**
     * The clear chance the calculator simulated for the room this fight is in, looked up once it is
     * needed and kept for the fight. Null while the room has not been simulated.
     * @param {Object} fight - The tracked fight record
     * @param {number} observedSeconds - Length of the watched window
     * @returns {number|null} 0..1
     */
    _livePrior(fight, observedSeconds) {
        if (Number.isFinite(fight.prior)) return fight.prior;
        if (!fight.caughtStart || observedSeconds < MIN_ELAPSED_SECONDS) return null;
        const now = Date.now();
        if (fight.priorCheckedAt && now - fight.priorCheckedAt < LIVE_COMBAT_REDRAW_MS) return null;
        fight.priorCheckedAt = now;
        const room = this.liveRoomContext();
        // The grid can still be on the room before this one
        if (!room || (fight.monsterHrid && fight.monsterHrid !== room.monsterHrid)) return null;
        const forecast = this.roomForecast(room.monsterHrid, room.roomLevel, 'combat');
        if (!forecast || forecast.failed || !Number.isFinite(forecast.clearChance)) return null;
        fight.prior = forecast.clearChance;
        return fight.prior;
    }

    /**
     * (Re)start the countdown that takes the combat readout down once ticks
     * stop arriving — every tick of an open fight is a heartbeat, whether or
     * not it carried anything worth drawing.
     */
    _armLiveCombatStaleTimer() {
        if (this._liveCombatTimeout) clearTimeout(this._liveCombatTimeout);
        this._liveCombatTimeout = setTimeout(() => this.clearLiveCombat(), LIVE_COMBAT_STALE_MS);
    }

    /**
     * Drop the combat readout and forget the fight it described. Only called
     * on real boundaries — fight left, stale timeout, new battle, the setting
     * turned off, teardown. A tick with nothing usable for an open fight takes
     * the soft path in onBattleUpdated instead, which keeps node and width.
     */
    /**
     * Whether the combat readout has nothing up and nothing that could put it
     * back: no fight, no stale timer, no drawn or placed node, no remembered text.
     * @returns {boolean}
     */
    _liveCombatIdle() {
        return (
            !this._fight &&
            !this._liveCombatTimeout &&
            !this._liveCombatDrawnAt &&
            !this._liveNodeMaxWidth &&
            !this._liveCombatNodePlaced &&
            !(LIVE_COMBAT_CLASS in this._headerReadoutText)
        );
    }

    clearLiveCombat() {
        if (this._liveCombatTimeout) {
            clearTimeout(this._liveCombatTimeout);
            this._liveCombatTimeout = null;
        }
        if (this._fight && !this.inLabyrinthFight()) this._fight = null;
        this._liveCombatDrawnAt = 0;
        // The next fight's readout starts sizing itself from scratch.
        this._liveNodeMaxWidth = 0;
        delete this._headerReadoutText[LIVE_COMBAT_CLASS];
        document.querySelectorAll(`.${LIVE_COMBAT_CLASS}`).forEach((el) => el.remove());
        this._liveCombatNodePlaced = false;
    }

    /**
     * The header slot beside the action name that both live readouts write
     * into, looked up and repaired in one place so the combat and skilling
     * paths cannot diverge. The game re-rendering the header silently discards
     * the span; re-creating it here restores the last text it showed, so the
     * repair does not wait for the next full redraw. Ensure-on-update, not a
     * MutationObserver — see _previewWatchdogTick for why this file asks
     * instead of watching.
     * @param {string} className - The readout's own class
     * @param {string} cssText - The readout's own style
     * @returns {HTMLElement|null} The attached node, or null without a header
     */
    _ensureHeaderReadout(className, cssText) {
        const host =
            document.querySelector("div[class*='Header_actionName'] div[class*='Header_displayName']") ||
            document.querySelector("div[class*='Header_actionName']");
        if (!host) return null;

        let node = host.querySelector(`.${className}`);
        if (!node) {
            node = document.createElement('span');
            node.className = className;
            node.style.cssText = cssText;
            const last = this._headerReadoutText[className];
            if (last) {
                node.textContent = last.text;
                node.title = last.title;
            }
            host.appendChild(node);
        }
        return node;
    }

    /** Write a readout and remember it, so _ensureHeaderReadout can restore it */
    _writeHeaderReadout(node, text, title) {
        node.textContent = text;
        node.title = title;
        this._headerReadoutText[node.className] = { text, title };
    }

    /**
     * Re-seat the combat readout without redrawing it, keeping the reserved
     * width the fight has earned so far.
     * @returns {HTMLElement|null} The attached node, or null without a header
     */
    _ensureLiveCombatNode() {
        const node = this._ensureHeaderReadout(LIVE_COMBAT_CLASS, LIVE_COMBAT_CSS);
        if (node) this._liveCombatNodePlaced = true;
        if (node && this._liveNodeMaxWidth > 0) node.style.minWidth = `${this._liveNodeMaxWidth}px`;
        return node;
    }

    /**
     * Write the combat readout into the header, beside the action name — the
     * same slot the skilling readout uses. Only one can ever be showing: a room
     * is a fight or it is not.
     * @param {string} text - Readout
     * @param {string[]} tooltipLines - Hover detail
     */
    renderLiveNode(text, tooltipLines) {
        const node = this._ensureLiveCombatNode();
        if (!node) return;
        this._writeHeaderReadout(node, text, tooltipLines.join('\n'));

        // Grow the reserved width to the widest content seen this fight, and
        // never shrink it — measured at min-width:0, then pinned to the max, so
        // a narrower reading leaves the layout where the widest one put it.
        node.style.minWidth = '0px';
        const widest = Math.max(this._liveNodeMaxWidth || 0, node.scrollWidth);
        this._liveNodeMaxWidth = widest;
        node.style.minWidth = `${widest}px`;
    }

    /**
     * Normalize a chance value that may arrive as a ratio (0-1) or percent (0-100)
     * @param {*} value - Raw chance value from the WS message
     * @returns {number} Chance clamped to 0-1
     */
    normalizeChance(value) {
        const n = Number(value) || 0;
        if (n > 1 && n <= 100) {
            return Math.min(1, n / 100);
        }
        return Math.min(1, Math.max(0, n));
    }

    /**
     * The attempts left before the server's own room deadline, when the message
     * carries one. `labyrinth_room_progress` has `timeoutAt` on auto runs only;
     * it names no room, so the deadline itself is the check that it belongs to
     * the room now running: a missing or unparsable value, a deadline already
     * past (a previous room's message), or one further out than a room can last
     * (a different run, or a client clock far off the server's) all return null
     * and the caller keeps the fixed room length.
     * @param {Object} progress - labyrinth_room_progress payload
     * @param {number} actionTimeMs - Milliseconds per action
     * @param {number} nowMs - Current time, epoch ms
     * @returns {number|null} Whole attempts that still fit, or null to use the fixed length
     */
    attemptsLeftBeforeDeadline(progress, actionTimeMs, nowMs) {
        if (typeof progress?.timeoutAt !== 'string') return null;
        const deadlineMs = Date.parse(progress.timeoutAt);
        if (!Number.isFinite(deadlineMs)) return null;
        const remainingMs = localTimeOf(deadlineMs) - nowMs;
        if (remainingMs <= 0 || remainingMs > ROOM_DURATION * 1000 + ROOM_DEADLINE_SLACK_MS) return null;
        return Math.floor(remainingMs / actionTimeMs);
    }

    /**
     * Compute live clear estimate from room progress data
     * @param {Object} progress - labyrinth_room_progress payload
     * @param {number} [nowMs] - Current time, epoch ms
     */
    computeLiveEstimate(progress, nowMs = Date.now()) {
        const isEnhancing = progress.targetLevel != null;
        const successChance = this.normalizeChance(progress.successRate);
        const doubleChance = this.normalizeChance(progress.doubleProgressChance);
        const fallbackMs = (isEnhancing ? BASE_ENHANCING_TIME : BASE_SKILLING_TIME) * 1000;
        const actionTimeMs = Math.max(1, Number(progress.actionTimeMs) || fallbackMs);
        const actionCounter = Math.max(0, Math.floor(Number(progress.actionCounter) || 0));
        const deadlineAttempts = this.attemptsLeftBeforeDeadline(progress, actionTimeMs, nowMs);
        const fixedTotal = Math.max(0, Math.floor((ROOM_DURATION * 1000) / actionTimeMs));
        const attemptsLeft = deadlineAttempts ?? Math.max(0, fixedTotal - actionCounter);
        const totalAttempts = deadlineAttempts == null ? fixedTotal : actionCounter + deadlineAttempts;

        if (isEnhancing) {
            const targetLevel = Math.max(0, Math.floor(Number(progress.targetLevel) || 0));
            if (targetLevel <= 0) return null;
            const currentLevel = Math.max(0, Math.floor(Number(progress.currentEnhLevel) || 0));
            const clearStats = this.computeEnhancingClearStats(
                attemptsLeft,
                successChance,
                doubleChance,
                targetLevel,
                currentLevel
            );
            return {
                isEnhancing: true,
                clearChance: Math.min(1, Math.max(0, clearStats.clearChance || 0)),
                attemptsLeft,
                actionCounter,
                totalAttempts,
                successChance,
                doubleChance,
                currentLevel,
                targetLevel,
            };
        }

        const progressPerAction = Math.max(0, Number(progress.progressPerAction) || 0);
        const progressPerSuccess = Math.max(0, Math.floor(progressPerAction));
        const targetWorkValue = Math.max(0, Number(progress.targetWorkValue) || 0);
        if (targetWorkValue <= 0) return null;

        let currentWorkValue = Math.max(0, Number(progress.currentWorkValue) || 0);
        if (currentWorkValue <= 0) {
            const ratio = Math.min(1, Math.max(0, Number(progress.currentProgress) || 0));
            if (ratio > 0) currentWorkValue = targetWorkValue * ratio;
        }

        const remainingWork = Math.max(0, targetWorkValue - currentWorkValue);
        const clearStats = this.computeNonEnhancingClearStats(
            attemptsLeft,
            successChance,
            doubleChance,
            progressPerSuccess,
            remainingWork
        );
        return {
            isEnhancing: false,
            clearChance: Math.min(1, Math.max(0, clearStats.clearChance || 0)),
            attemptsLeft,
            actionCounter,
            totalAttempts,
            successChance,
            doubleChance,
            currentWorkValue: Math.round(currentWorkValue),
            targetWorkValue: Math.round(targetWorkValue),
        };
    }

    /**
     * Update or create the live progress overlay
     */
    refreshLiveProgress(progress) {
        if (this.liveProgressTimeout) {
            clearTimeout(this.liveProgressTimeout);
        }
        // Progress messages arrive once per action (~8-10s base) — the stale timeout
        // must outlive the action interval or the display flickers away between actions
        const actionTimeMs = Math.max(1, Number(progress?.actionTimeMs) || BASE_SKILLING_TIME * 1000);
        const staleMs = Math.max(LIVE_PROGRESS_STALE_MS, actionTimeMs * 2 + 2000);
        this.liveProgressTimeout = setTimeout(() => this.clearLiveProgress(), staleMs);

        // Seated before the estimate guard: a game rerender that swallowed the
        // node is repaired — with the last text it showed — even by a progress
        // message the math cannot use.
        const node = this._ensureHeaderReadout(LIVE_PROGRESS_CLASS, LIVE_PROGRESS_CSS);
        if (!node) return;

        const estimate = this.computeLiveEstimate(progress);
        if (!estimate) return;

        const chancePct = (estimate.clearChance * 100).toFixed(1);
        const actionText = estimate.actionCounter > 0 ? ` | #${estimate.actionCounter}` : '';
        // Only past the first, since every room is on its first try until it is not
        const tries = this.currentRoomAttempts();
        const tryText = tries > 1 ? ` | Attempt #${tries}` : '';
        const text = estimate.isEnhancing
            ? ` [Clear ${chancePct}% | +${estimate.currentLevel}/+${estimate.targetLevel} | ${estimate.attemptsLeft} left${actionText}${tryText}]`
            : ` [Clear ${chancePct}% | ${estimate.attemptsLeft} left${actionText}${tryText}]`;

        const tooltipLines = [
            `Success: ${(estimate.successChance * 100).toFixed(1)}% | Double: ${(estimate.doubleChance * 100).toFixed(1)}%`,
            `Actions: ${estimate.actionCounter}/${estimate.totalAttempts}`,
        ];
        if (tries > 1) tooltipLines.push(`Attempt ${tries} at this room`);
        if (estimate.isEnhancing) {
            tooltipLines.push(`Enhance: +${estimate.currentLevel}/+${estimate.targetLevel}`);
        } else {
            tooltipLines.push(`Progress: ${estimate.currentWorkValue}/${estimate.targetWorkValue}`);
        }
        this._writeHeaderReadout(node, text, tooltipLines.join('\n'));
    }

    /**
     * Remove live progress overlay and clear timeout
     */
    clearLiveProgress() {
        if (this.liveProgressTimeout) {
            clearTimeout(this.liveProgressTimeout);
            this.liveProgressTimeout = null;
        }
        delete this._headerReadoutText[LIVE_PROGRESS_CLASS];
        document.querySelectorAll(`.${LIVE_PROGRESS_CLASS}`).forEach((el) => el.remove());
    }

    // -------------------------------------------------------------------------
    // Per-tile clear chances on the active run grid
    // -------------------------------------------------------------------------

    /**
     * Find the grid container holding exactly all room cells of the active run
     */
    findRoomGridParent(totalCells) {
        // One message's handler asks for the grid a dozen times; it is looked up once per message
        const memo = this._gridMemo;
        if (memo && memo.total === totalCells && (!memo.parent || memo.parent.isConnected)) return memo.parent;
        const allCells = Array.from(document.querySelectorAll('div[class*="LabyrinthPanel_roomCell"]'));
        if (!allCells.length) return null;

        const parentCount = new Map();
        for (const cell of allCells) {
            const parent = cell.parentElement;
            if (!parent) continue;
            parentCount.set(parent, (parentCount.get(parent) || 0) + 1);
        }
        for (const [parent, count] of parentCount.entries()) {
            if (count === totalCells) return parent;
        }
        return null;
    }

    /**
     * Get the room cells of the active run in grid order
     */
    findRoomGridCells(totalCells) {
        const parent = this.findRoomGridParent(totalCells);
        if (!parent) return [];
        return Array.from(parent.children).filter((el) =>
            String(el.className || '').includes('LabyrinthPanel_roomCell')
        );
    }

    /**
     * Seed labyrinth state right after a page refresh, before any
     * labyrinth_updated message arrives. Tries the init character data first,
     * then falls back to reading the client's React state (the init payload
     * does not always carry the room grid, but the client state does).
     */
    seedFromCharacterData() {
        // pathData is seeded even when the grid already is. It only ever
        // arrived on a `labyrinth_updated` message, so a page reloaded in the
        // middle of a fight had no idea which room it was standing in until the
        // next room was entered — and `currentRoom()` returning null is what
        // silently demoted the live readout to the health extrapolation.
        if (this.roomData && this._pathData) return;

        let labyrinth = dataManager.characterData?.labyrinth;
        let roomData = this.parseRoomData(labyrinth?.roomData);
        if (!roomData) {
            labyrinth = this.getLabyrinthFromReactState();
            roomData = this.parseRoomData(labyrinth?.roomData);
        }
        if (!roomData) return;

        if (this._pathData == null && labyrinth?.pathData != null) this._pathData = labyrinth.pathData;
        if (this.roomData) return;

        this.roomData = roomData;
        this.currentFloor = Math.max(0, Math.floor(Number(labyrinth.currentFloor) || 0));
    }

    /**
     * Normalize roomData that may arrive as an array or a JSON string
     */
    parseRoomData(raw) {
        if (Array.isArray(raw) && raw.length) return raw;
        if (typeof raw === 'string' && raw) {
            try {
                const parsed = JSON.parse(raw);
                return Array.isArray(parsed) && parsed.length ? parsed : null;
            } catch {
                return null;
            }
        }
        return null;
    }

    /**
     * Read characterLabyrinth from the game's React component state
     * (same approach as the reference script - the client always holds the
     * current labyrinth grid even when no WS update has arrived yet)
     */
    getLabyrinthFromReactState() {
        try {
            const rootEl = document.getElementById('root');
            const rootFiber =
                rootEl?._reactRootContainer?.current || rootEl?._reactRootContainer?._internalRoot?.current;
            if (!rootFiber) return null;

            const queue = [rootFiber];
            let steps = 0;
            while (queue.length && steps < 20000) {
                const fiber = queue.shift();
                if (!fiber || typeof fiber !== 'object') continue;
                steps++;

                const state = fiber.stateNode?.state;
                if (state && typeof state === 'object' && state.characterLabyrinth) {
                    return state.characterLabyrinth;
                }

                if (fiber.child) queue.push(fiber.child);
                if (fiber.sibling) queue.push(fiber.sibling);
            }
        } catch {
            return null;
        }
        return null;
    }

    /**
     * Re-sync the room grid from the game's live client state.
     *
     * `this.roomData` is only refreshed when a `labyrinth_updated` message
     * arrives with `roomData`; a dropped message — common on a throttled or
     * backgrounded mobile tab — leaves a since-cleared tile still reading
     * uncleared, so the planned route re-enters a room already finished. The
     * React state always holds the current grid (see `getLabyrinthFromReactState`),
     * so read cleared status from there before pathing. No-op when the live grid
     * is unavailable, so it can only make the cached data fresher, never blank it.
     *
     * The reverse race exists too: shrouding a tile is a server round-trip, so a
     * resim fired before the `labyrinth_updated` lands reads the tile still
     * uncleared and routes back through it. Clears are monotonic within a floor,
     * so `carryClearsForward` keeps any cleared flag the old grid held (guarded to
     * the same floor — descending resets the grid).
     */
    refreshRoomDataFromLive() {
        try {
            const labyrinth = this.getLabyrinthFromReactState();
            const live = this.parseRoomData(labyrinth?.roomData);
            if (!live) return;
            const floor = Math.floor(Number(labyrinth?.currentFloor));
            const sameFloor = Number.isFinite(floor) && floor === this.currentFloor;
            if (sameFloor && Array.isArray(this.roomData)) this.carryClearsForward(this.roomData, live);
            this.roomData = live;
            if (this._pathData == null && labyrinth?.pathData != null) this._pathData = labyrinth.pathData;
            if (Number.isFinite(floor) && floor >= 0) this.currentFloor = floor;
        } catch (error) {
            console.error('[LabyrinthClearRate] Live room-data refresh failed:', error);
        }
    }

    /**
     * Union the cleared flags of a previous grid into a fresh one, in place on
     * `next`. A tile the old grid knew was cleared stays cleared even if the
     * fresh read hasn't caught up (the shroud round-trip race). Same-floor only;
     * the caller guards that. Never un-clears — it can only add clears.
     * @param {Array<Array<Object|null>>} prev - The grid before the refresh
     * @param {Array<Array<Object|null>>} next - The fresh grid, mutated in place
     */
    carryClearsForward(prev, next) {
        for (let y = 0; y < next.length; y++) {
            const prevRow = prev[y];
            const nextRow = next[y];
            if (!Array.isArray(prevRow) || !Array.isArray(nextRow)) continue;
            for (let x = 0; x < nextRow.length; x++) {
                if (prevRow[x]?.isCleared === true && nextRow[x] && nextRow[x].isCleared !== true) {
                    nextRow[x].isCleared = true;
                }
            }
        }
    }

    /**
     * Every skill's level as one string — a cheap snapshot to tell whether a
     * level moved between `action_completed` events.
     * @private
     * @returns {string}
     */
    _skillLevelSignature() {
        try {
            const skills = dataManager.getSkills() || [];
            return skills.map((skill) => `${skill.skillHrid}:${skill.level}`).join(',');
        } catch {
            return '';
        }
    }

    /**
     * A buff, consumable or skill level the tile badges are scored under changed.
     * Schedules the auto pass (a no-op with Auto-calc off or no floor shown).
     * Coalesces rather than debounces: several of these stream during play, and
     * resetting the timer on each would starve the pass.
     * @returns {Promise<void>} Settles once the skilling recommendations are current
     */
    async _onBuffInputsChanged() {
        // A build change also drops the combat sims cached under the old build: house rooms
        // reach the sim but not the cache key, so a pass would otherwise re-badge the old sim
        // The badges of the recommendations it dropped go with them; nothing else redraws them here
        const kept = this._keptGearBaseline;
        const dropped = this._invalidateIfInputsChanged();
        // The clear badges of the automation table too, when a loadout's blank slots now hold other gear
        if (kept != null && kept !== this._keptGearBaseline) this.injectOverlays();
        else if (dropped) this.injectRecommendationBadges();
        if (config.getSetting('labyrinthAutoCalcTiles') && this.roomData && !this.autoTileTimer) {
            this.scheduleAutoTileCalc();
        }
        try {
            await this._refreshSkillingRecommendations();
        } catch (error) {
            console.error('[LabyrinthClearRate] Refreshing the skilling recommendations failed:', error);
        }
    }

    /**
     * The worn gear as one comparable string.
     * @private
     * @returns {string}
     */
    _wornGearSignature() {
        const worn = dataManager.getEquipment?.();
        return Array.from(worn || [], ([slot, item]) => `${slot}:${item?.itemHrid}+${item?.enhancementLevel || 0}`)
            .sort()
            .join('|');
    }

    /**
     * Redo what reads the worn gear when an items message changed it. Items arrive on every action, so only a
     * message carrying a slot row is compared.
     * @private
     * @param {Object} data - items_updated payload
     */
    _onWornItemsMaybeChanged(data) {
        if (!data?.endCharacterItems?.some((item) => item.itemLocationHrid !== '/item_locations/inventory')) return;
        const signature = this._wornGearSignature();
        if (signature === this._wornSignature) return;
        this._wornSignature = signature;
        this._onBuffInputsChanged();
    }

    /**
     * Debounced auto tile calculation (no-op unless the setting is enabled)
     */
    scheduleAutoTileCalc() {
        if (!config.getSetting('labyrinthAutoCalcTiles')) return;
        if (this.autoTileTimer) clearTimeout(this.autoTileTimer);
        this.autoTileTimer = setTimeout(() => {
            this.autoTileTimer = null;
            this.runTileCalculation({ auto: true });
        }, 800);
    }

    /**
     * A stable signature of everything a tile's clear badge is computed from:
     * each room's position, target and level, whether it is cleared, the sim
     * precision, and the gear/enhancement fingerprint. Two floors with the same
     * signature produce the same badges, so an auto pass whose signature matches
     * the last settled one has nothing new to compute.
     * @private
     * @returns {string|null}
     */
    _tileCalcFingerprint() {
        if (!this.roomData) return null;
        const flat = this.roomData.flat();
        const parts = [];
        const inputsOf = this._tileInputsReader();
        for (let i = 0; i < flat.length; i++) {
            const room = flat[i];
            if (!room) continue;
            const target = room.skillHrid || room.monsterHrid || '';
            const level = Math.max(0, Math.floor(Number(room.recommendedLevel) || 0));
            // A cleared room has no badge to keep current, so only its identity
            // counts; an open one carries everything its badge is computed from
            const inputs = room.isCleared || !target || level <= 0 ? '' : inputsOf(room, level);
            parts.push(`${i}:${target}:${level}:${room.isCleared ? 1 : 0}:${inputs}`);
        }
        // This gates auto passes only, and an auto pass is always capped, so the
        // cap it would run under is the configured hours ceiling — never the
        // strip's Uncapped toggle, which only a manual pass obeys
        return `${this.getSimPrecisionPct()}|${this._snapshotContentFingerprint()}|${this._tileSimCap(false)}|${parts.join(';')}`;
    }

    /**
     * A reader for what one tile's badge is computed from, for one pass.
     *
     * A combat room's is its combat cache key — monster, level, assigned
     * loadout, precision, crates, the full-ability rule and the labyrinth combat
     * upgrades — plus the saved loadouts' contents, which the key leaves to the
     * cache invalidation. A skilling room's is the skill level and the metrics
     * `computeSkillingClear` reads: gear, buffs, crates and labyrinth upgrades.
     *
     * Only standing state — nothing that moves tick to tick — so a static floor
     * keeps one signature and a settled pass is not re-run. Skilling metrics
     * are worked out once per skill per reader.
     *
     * @private
     * @returns {function(Object, number): string} (room, roomLevel) => signature
     */
    _tileInputsReader() {
        const build = this._snapshotContentFingerprint();
        const bySkill = new Map();
        const skillInputs = (skillHrid) => {
            if (bySkill.has(skillHrid)) return bySkill.get(skillHrid);
            let value = '';
            try {
                const skillId = skillHrid.replace('/skills/', '');
                const metrics = this.getSkillingMetrics(skillId, `/action_types/${skillId}`);
                const level = dataManager.getSkills()?.find((skill) => skill.skillHrid === skillHrid)?.level || 1;
                value = `${level}|${JSON.stringify(metrics)}|${JSON.stringify(this.getLabyrinthUpgrades())}`;
            } catch (error) {
                console.error('[LabyrinthClearRate] Reading a skilling tile signature failed:', error);
                value = 'unreadable';
            }
            bySkill.set(skillHrid, value);
            return value;
        };
        return (room, roomLevel) =>
            room.skillHrid
                ? `${room.skillHrid}|${roomLevel}|${skillInputs(room.skillHrid)}`
                : `${this.buildCombatCacheKey(room.monsterHrid, roomLevel)}|${build}`;
    }

    /**
     * The fight ceiling a combat tile is simmed under, as recorded beside its
     * settled inputs: 'uncapped', or the hours ceiling a capped run stops at.
     *
     * Taken from the cap the pass actually runs with. An auto pass is always
     * capped whatever the Uncapped toggle says, so reading the toggle here
     * recorded 'uncapped' for capped auto runs, and a later change to the hours
     * ceiling never re-simmed them.
     * @private
     * @param {boolean} uncapped - Whether the pass lifts the ceilings
     * @returns {string}
     */
    _tileSimCap(uncapped) {
        if (uncapped) return 'uncapped';
        try {
            return `h${this.getSimHours()}`;
        } catch {
            return 'unreadable';
        }
    }

    /**
     * Redraw any tile badges a game re-render wiped, from the last pass's cached
     * results — no sims, no progress bar. Used by an auto pass whose inputs are
     * unchanged, so a static floor stops re-running the whole calculation (and
     * re-filling the bar) every time the game repaints the grid.
     */
    restoreTileBadgesFromCache() {
        if (!this._tileResults || !this._tileResults.size || !this.roomData) return;
        const flatRooms = this.roomData.flat();
        const cols = Array.isArray(this.roomData[0]) ? this.roomData[0].length : labyrinthGridSize(this.currentFloor);
        if (!cols) return;
        const cells = this.findRoomGridCells(flatRooms.length);
        if (cells.length !== flatRooms.length) return;

        for (let i = 0; i < flatRooms.length; i++) {
            const room = flatRooms[i];
            const cell = cells[i];
            if (!room || !cell || room.isCleared) continue;
            // Same chest gate as runTileCalculation: a cached result keyed by
            // grid position can survive under a treasure room (e.g. a stale
            // key left behind by a floor change), which must never be
            // repainted onto a chest as a combat badge.
            if (String(room.roomType || '').endsWith('/treasure')) continue;
            if (cell.querySelector(`.${TILE_BADGE_CLASS}`)) continue;
            const tileKey = `${i % cols},${Math.floor(i / cols)}`;
            const result = this._tileResults.get(tileKey);
            if (!result) continue;
            this.appendTileBadge(cell, result);
            this.calculatedTileKeys?.add(tileKey);
        }
        refreshRoomDistribution();
    }

    /**
     * Remove clear-chance badges from rooms that have been cleared
     */
    pruneClearedTileBadges() {
        if (!this.roomData) return;
        const flatRooms = this.roomData.flat();
        const cols = Array.isArray(this.roomData[0]) ? this.roomData[0].length : 0;
        if (!cols || !flatRooms.length) return;
        const cells = this.findRoomGridCells(flatRooms.length);
        if (cells.length !== flatRooms.length) return;

        for (let i = 0; i < flatRooms.length; i++) {
            if (!flatRooms[i]?.isCleared) continue;
            const pruneBadge = cells[i]?.querySelector(`.${TILE_BADGE_CLASS}`);
            if (pruneBadge) this.removeTileBadge(pruneBadge);
        }
    }

    /**
     * Inject the calculate control bar (top-left entries row when available)
     */
    injectTileControls() {
        if (!this.roomData) return;
        const flatRooms = this.roomData.flat();
        if (!flatRooms.length) return;

        const gridParent = this.findRoomGridParent(flatRooms.length);
        if (!gridParent || !gridParent.parentElement) return;

        // The toolbar is always its own row at the top of the Labyrinth tab, above the game's header (Entries, Max Path,
        // Next Entry) whatever the width, so the header never rearranges around it
        const panelRoot = gridParent.closest('[class*="LabyrinthPanel_labyrinthPanel"]');
        // Beside the Entries / Max Path stack, in the header row, when that stack can be found
        const stack = this.findStackRow(gridParent);
        // The fallback host search scans every div and span of the panel: only when there is no stack to sit beside
        const top = stack ? null : this.findHeaderTop(panelRoot, this.findEntriesRowHost(gridParent));
        // Every copy, not just the first. `querySelector` inspected only the
        // one it happened to find: if that one was placed correctly it returned
        // and left any other copy standing, and a stale copy the game's grid
        // re-render had orphaned kept its own buttons — including a calculate
        // button built while auto-calc was off, which is how two of them ended
        // up on screen at once. Keep at most one correctly-placed bar and drop
        // the rest, so any number of re-injections settles on a single strip.
        const placedCorrectly = (el) =>
            el.isConnected &&
            (stack
                ? el.previousElementSibling === stack && el.parentElement === stack.parentElement
                : top
                  ? el.nextElementSibling === top && el.parentElement === top.parentElement
                  : el.nextElementSibling === gridParent);
        const copies = Array.from(document.querySelectorAll(`.${TILE_CONTROLS_CLASS}`));
        const keep = copies.find(placedCorrectly) || null;
        for (const copy of copies) {
            if (copy !== keep) copy.remove();
        }
        if (keep) {
            // Already there and in the right place — only the auto-calc-driven
            // visibility can have gone stale under it. The header layout is redone only when it is not
            // still what was stacked (new ResizeObserver and listener each time otherwise)
            if (!stack || !this.headerRowsStacked(gridParent, stack)) this.stackHeaderRows(gridParent);
            this.syncTileCalcButton();
            return;
        }

        this._detachTileControlsLayout?.();
        this._detachTileControlsLayout = null;
        // A panel left open on the bar being replaced goes with it
        this.closeTileSettings();
        const container = document.createElement('div');
        container.className = TILE_CONTROLS_CLASS;
        container.style.cssText =
            'display:flex; flex-wrap:wrap; align-items:center; column-gap:6px; row-gap:3px; ' +
            'width:fit-content; max-width:100%; box-sizing:border-box; padding:4px 7px; margin:0 0 6px 0; ' +
            'border-radius:6px; background:rgba(0,0,0,0.62); color:#f0f4ff; box-shadow:0 2px 8px rgba(0,0,0,0.28); user-select:none;';

        // Keep each control's pieces together as one unit: a label and its input,
        // or a button and its field, live in a nowrap group so the row wraps
        // between controls, not through the middle of one. On a wide panel it is
        // one line; on a narrow one (mobile) it wraps into tidy rows instead of
        // orphaning labels from their inputs.
        const group = (...els) => {
            const g = document.createElement('span');
            g.style.cssText =
                'display:inline-flex; align-items:center; gap:4px; flex-wrap:wrap; min-width:0; max-width:100%;';
            els.forEach((el) => g.appendChild(el));
            groupParent.appendChild(g);
            return g;
        };
        // Related controls sit together in clusters with a thin divider before
        // each: [Labyrinth] {Path, Clear >=, ? mode} {Beacons, count, plan for,
        // reset} {Clear} [gear]. A cluster wraps as a unit where it can and
        // inside itself where it has to. The less-used controls (precision,
        // Uncapped, grid size, the auto toggles, Spread) live in the gear's panel.
        const settingsPanel = document.createElement('div');
        settingsPanel.className = `${TILE_CONTROLS_CLASS}-settings-panel`;
        settingsPanel.setAttribute('role', 'dialog');
        settingsPanel.setAttribute('aria-label', 'Labyrinth settings');
        settingsPanel.style.cssText =
            'display:none; position:fixed; z-index:' +
            config.Z_FLOATING_PANEL +
            '; flex-direction:column; align-items:flex-start; gap:6px; padding:8px; ' +
            'max-width:calc(100vw - 16px); box-sizing:border-box; border-radius:6px; ' +
            'background:rgba(14,20,32,0.97); color:#f0f4ff; box-shadow:0 4px 14px rgba(0,0,0,0.45); ' +
            'border:1px solid rgba(150,190,255,0.3);';
        let groupParent = settingsPanel;
        const cluster = () => {
            const c = document.createElement('span');
            c.className = `${TILE_CONTROLS_CLASS}-cluster`;
            c.style.cssText =
                'display:inline-flex; align-items:center; gap:4px 6px; flex-wrap:wrap; min-width:0; max-width:100%; ' +
                'padding-left:6px; border-left:1px solid rgba(255,255,255,0.22);';
            container.appendChild(c);
            groupParent = c;
            return c;
        };

        const precisionLabel = document.createElement('span');
        precisionLabel.style.cssText = 'font-size:11px; opacity:0.92; white-space:nowrap;';
        precisionLabel.textContent = 'Precision ±';
        precisionLabel.title =
            'How tightly to pin each room down before its sim stops, in percentage points. ' +
            'A settled room reaches it in a few hundred fights; one near a coin toss needs thousands, ' +
            'so the work goes where the answer is still in doubt.';
        const precisionInput = document.createElement('input');
        precisionInput.className = `${TILE_CONTROLS_CLASS}-precision`;
        precisionInput.type = 'number';
        precisionInput.min = '0.1';
        precisionInput.max = '10';
        precisionInput.step = '0.5';
        precisionInput.value = String(this.getSimPrecisionPct());
        precisionInput.title = precisionLabel.title;
        precisionInput.style.cssText =
            'width:52px; height:20px; box-sizing:border-box; border:1px solid rgba(150,190,255,0.45); border-radius:4px; ' +
            'background:rgba(20,28,42,0.9); color:#fff; font-size:11px; font-weight:700; text-align:center; outline:none;';
        precisionInput.addEventListener('change', () => {
            const n = Math.min(10, Math.max(0.1, Number(precisionInput.value) || DEFAULT_SIM_PRECISION_PCT));
            precisionInput.value = String(n);
            config.setSettingValue('labyrinthSimPrecision', n);
            // Nothing to clear: the precision is part of buildCombatCacheKey, so
            // sims run at the old setting live in different slots and are never
            // read back under the new one. Clearing the Map here also emptied
            // the persisted mirror the next time anything was written, which
            // cost a session of sims for a knob that was already accounted for.
        });
        // Beside the precision it modifies: the number says how tight an answer
        // to hold out for, this says whether the fight budget is allowed to end
        // the run before that answer arrives.
        const uncappedButton = document.createElement('button');
        uncappedButton.className = `${TILE_CONTROLS_CLASS}-uncapped`;
        uncappedButton.textContent = 'Uncapped';
        uncappedButton.title =
            'Off: a room stops after the standard fight budget even if its clear chance is still ' +
            'loose, and the tooltip marks the result "(capped)". On: a manual calculation keeps ' +
            'simulating until the precision above is met. A safety backstop of 100× the normal ' +
            `budget (${(UNCAPPED_MAX_SIM_TRIALS / 1000).toLocaleString()}K fights) still ends a ` +
            'run that can never converge. Cancel stops one at any time.';
        uncappedButton.style.cssText =
            'flex:0 0 auto; padding:0 8px; height:20px; border:0; border-radius:5px; ' +
            'color:#fff; font-size:11px; font-weight:700; line-height:1; white-space:nowrap; cursor:pointer;';
        const syncUncapped = () => {
            const on = this.tileCalcUncapped();
            uncappedButton.style.background = on ? 'rgba(60,180,120,0.85)' : 'rgba(120,134,160,0.85)';
            uncappedButton.setAttribute('aria-pressed', on ? 'true' : 'false');
        };
        uncappedButton.addEventListener('click', () => {
            // One stopping rule for every labyrinth sim — this button is a view
            // onto it, not a setting of its own, so the Automation tab and the
            // Lab Sim panel follow the press immediately
            config.setSettingValue('labyrinthSimCaps', this.tileCalcUncapped() ? 'capped' : 'precision');
            syncUncapped();
        });
        syncUncapped();
        group(precisionLabel, precisionInput, uncappedButton);

        const pathButton = document.createElement('button');
        pathButton.className = `${TILE_CONTROLS_CLASS}-path-button`;
        pathButton.textContent = 'Path';
        pathButton.title =
            'Highlight the best route to the floor exit: fewest shrouds, then most treasure rooms, then fewest torches. ' +
            'In a run short on torches: most treasure rooms, then fewest rooms, with spare shrouds saving torches. ' +
            'Which treasure rooms count, and whether uncovering rooms goes before saving torches, are set in the ⚙ menu';
        pathButton.style.cssText =
            // Idle, running and waiting labels differ ("Path", "Pathing...", "Path (waiting...)"): one width for all
            `width:${PATH_BUTTON_WIDTH_PX}px; flex:0 0 auto; ${FIXED_BUTTON_STYLE}padding:0 6px; height:20px; border:0; ` +
            'border-radius:5px; background:#8e5bd8; ' +
            'color:#fff; font-size:11px; font-weight:700; line-height:1; white-space:nowrap; cursor:pointer;';
        pathButton.addEventListener('click', () => this.runPathCalculation());

        const pathLabel = document.createElement('span');
        pathLabel.style.cssText = 'font-size:11px; opacity:0.92; white-space:nowrap;';
        pathLabel.textContent = 'Clear ≥';
        pathLabel.title = 'Tiles below this clear chance (%) count as unclearable and cost a shroud on the path';

        const pathInput = document.createElement('input');
        pathInput.className = `${TILE_CONTROLS_CLASS}-path-threshold`;
        pathInput.type = 'number';
        pathInput.min = '1';
        pathInput.max = '100';
        pathInput.step = '1';
        pathInput.value = String(config.getSettingValue('labyrinthPathClearThreshold', 70));
        pathInput.title = pathLabel.title;
        pathInput.style.cssText = precisionInput.style.cssText;
        pathInput.addEventListener('change', () => {
            const n = Math.min(100, Math.max(1, Math.floor(Number(pathInput.value) || 70)));
            pathInput.value = String(n);
            config.setSettingValue('labyrinthPathClearThreshold', n);
        });

        const unknownSelect = document.createElement('select');
        unknownSelect.className = `${TILE_CONTROLS_CLASS}-path-unknown`;
        unknownSelect.classList.add('toolasha-select');
        unknownSelect.title = 'How the path treats unrevealed rooms';
        unknownSelect.style.cssText =
            'height:20px; box-sizing:border-box; border:1px solid rgba(150,190,255,0.45); border-radius:4px; ' +
            'background:rgba(20,28,42,0.9); color:#fff; font-size:11px; font-weight:700; outline:none; cursor:pointer;';
        for (const [value, label] of [
            ['clearable', '? Clear'],
            ['shroud', '? Shroud'],
            ['avoid', '? Avoid'],
        ]) {
            const opt = document.createElement('option');
            opt.value = value;
            opt.textContent = label;
            unknownSelect.appendChild(opt);
        }
        unknownSelect.value = config.getSettingValue('labyrinthPathUnknownMode', 'shroud');
        unknownSelect.addEventListener('change', () => {
            config.setSettingValue('labyrinthPathUnknownMode', unknownSelect.value);
        });
        cluster();
        group(pathButton, pathLabel, pathInput, unknownSelect);

        const beaconButton = document.createElement('button');
        beaconButton.className = `${TILE_CONTROLS_CLASS}-beacon-button`;
        beaconButton.textContent = 'Beacons';
        beaconButton.title =
            'Plan beacon placements: cover a path to the exit first, a second independent route next, ' +
            'then reveal as many rooms as the count allows. 0 uses the fewest beacons that cover a path.';
        beaconButton.style.cssText =
            'min-width:54px; padding:0 10px; height:20px; border:0; border-radius:5px; background:#1d9e83; ' +
            'color:#fff; font-size:11px; font-weight:700; line-height:1; white-space:nowrap; cursor:pointer;';
        beaconButton.addEventListener('click', () => this.runBeaconCalculation());

        const beaconInput = document.createElement('input');
        beaconInput.className = `${TILE_CONTROLS_CLASS}-beacon-count`;
        beaconInput.type = 'number';
        beaconInput.min = '0';
        beaconInput.max = '20';
        beaconInput.step = '1';
        beaconInput.value = String(config.getSettingValue('labyrinthBeaconCount', 0));
        beaconInput.title = BEACON_COUNT_TITLE;
        beaconInput.style.cssText = precisionInput.style.cssText;
        beaconInput.addEventListener('change', () => {
            // Still showing the automatic count: the setting stays automatic (0)
            if (this.beaconCountIsAuto(beaconInput)) return;
            const n = Math.min(20, Math.max(0, Math.floor(Number(beaconInput.value) || 0)));
            beaconInput.value = String(n);
            config.setSettingValue('labyrinthBeaconCount', n);
            this._beaconMinChosen =
                n === 0
                    ? {
                          floor: this.currentFloor,
                          run: this.beaconRunStamp(),
                          characterId: dataManager.getCurrentCharacterId() ?? null,
                      }
                    : null;
            this.markBeaconCountManual(beaconInput);
        });
        beaconInput.addEventListener('input', () => {
            beaconInput.style.fontStyle = this.beaconCountIsAuto(beaconInput) ? 'italic' : '';
        });
        // A toolbar rebuilt mid-floor shows the automatic count again, not a bare 0
        const shown = this._beaconAutoShown;
        if (
            shown &&
            shown.floor === this.currentFloor &&
            shown.characterId === (dataManager.getCurrentCharacterId() ?? null) &&
            Number(beaconInput.value) === 0
        ) {
            this.showAutoBeaconCount(shown.value, shown.used, beaconInput);
        }
        this.applyBeaconUsual({ input: beaconInput });

        // One click back to the automatic count, rather than spinning the field
        // down to zero a step at a time
        const beaconAutoButton = document.createElement('button');
        beaconAutoButton.className = `${TILE_CONTROLS_CLASS}-beacon-auto`;
        beaconAutoButton.textContent = '⟲';
        beaconAutoButton.title =
            'Back to your usual count on this floor, or the fewest beacons that cover a path when none is recorded';
        beaconAutoButton.style.cssText =
            'width:20px; height:20px; padding:0; border:0; border-radius:5px; background:rgba(29,158,131,0.6); ' +
            'color:#fff; font-size:12px; font-weight:700; line-height:1; cursor:pointer;';
        beaconAutoButton.addEventListener('click', () => this.resetBeaconCountToAuto(true));

        // How many beacons the floor gets in all, when only some go down now:
        // the plan is made for this many and ordered so the first ones placed
        // are the best start toward it. A standing habit, so a new floor keeps it.
        const planForLabel = document.createElement('span');
        planForLabel.style.cssText = 'font-size:11px; opacity:0.92; white-space:nowrap;';
        planForLabel.textContent = 'of';
        const planForInput = document.createElement('input');
        planForInput.className = `${TILE_CONTROLS_CLASS}-beacon-plan-for`;
        planForInput.type = 'number';
        planForInput.min = '0';
        planForInput.max = String(BEACON_PLAN_FOR_MAX);
        planForInput.step = '1';
        planForInput.value = String(config.getSettingValue('labyrinthBeaconPlanFor', 0));
        planForInput.title = planForLabel.title =
            'Plan for this many beacons on the floor in all, and place the best start toward them now — ' +
            'the rest are drawn dashed as "later". 0 plans only the beacons placed now.';
        planForInput.style.cssText = precisionInput.style.cssText;
        planForInput.addEventListener('change', () => {
            let n = Math.min(BEACON_PLAN_FOR_MAX, Math.max(0, Math.floor(Number(planForInput.value) || 0)));
            // Never fewer than the beacons placed now; that would just be the ordinary plan
            const placing = Math.max(0, Math.floor(Number(beaconInput.value) || 0));
            if (n > 0 && n < placing) n = placing;
            planForInput.value = String(n);
            config.setSettingValue('labyrinthBeaconPlanFor', n);
            // A plan on the map was made for the old total; redraw it for the
            // new one so the labels and the status agree with the field
            this.rerunBeaconPlanIfShown();
        });
        cluster();
        group(beaconButton, beaconInput, planForLabel, planForInput, beaconAutoButton);

        let spreadButton = null;
        if (config.getSetting('labyrinthRoomDistribution')) {
            const distributionButton = document.createElement('button');
            distributionButton.className = `-distribution-button`;
            distributionButton.textContent = 'Spread';
            distributionButton.title =
                'Histogram of the clear chances calculated for the rooms on this floor, with rooms not yet judged counted apart';
            distributionButton.style.cssText =
                'min-width:48px; padding:0 10px; height:20px; border:0; border-radius:5px; background:#3d7bd8; ' +
                'color:#fff; font-size:11px; font-weight:700; line-height:1; white-space:nowrap; cursor:pointer;';
            distributionButton.addEventListener('click', () =>
                toggleRoomDistribution(() => this.roomDistributionFloor())
            );
            // An action rather than a setting, so it closes the gear panel's list
            spreadButton = distributionButton;
        }

        const clearButton = document.createElement('button');
        clearButton.className = `${TILE_CONTROLS_CLASS}-clear-button`;
        clearButton.textContent = 'Clear';
        clearButton.title = 'Remove the path highlight and the beacon plan from the map';
        clearButton.style.cssText =
            'min-width:44px; padding:0 10px; height:20px; border:0; border-radius:5px; background:rgba(120,134,160,0.85); ' +
            'color:#fff; font-size:11px; font-weight:700; line-height:1; white-space:nowrap; cursor:pointer;';
        clearButton.addEventListener('click', () => this.clearRecommendations());
        cluster().appendChild(clearButton);

        // The gear: opens the panel of less-used controls under it
        const settingsButton = document.createElement('button');
        settingsButton.type = 'button';
        settingsButton.className = `${TILE_CONTROLS_CLASS}-settings-button`;
        settingsButton.textContent = '⚙';
        settingsButton.title =
            'Labyrinth settings: Path choices (route, chests, order), precision, grid size, auto-calc, auto-path, spread';
        settingsButton.setAttribute('aria-label', 'Labyrinth settings');
        settingsButton.setAttribute('aria-haspopup', 'dialog');
        settingsButton.setAttribute('aria-expanded', 'false');
        settingsButton.style.cssText =
            'width:22px; height:20px; padding:0; border:0; border-radius:5px; background:rgba(120,134,160,0.85); ' +
            'color:#fff; font-size:13px; line-height:1; cursor:pointer;';
        settingsButton.addEventListener('click', () => this.toggleTileSettings());
        const gear = cluster();
        gear.append(settingsButton, settingsPanel);

        // The latest summary (the path's rooms and shrouds, a beacon plan) has its own line under the
        // controls, as wide as they are (width:0 keeps its text out of the bar's own width). Beside the gear
        // it made the bar as wide as its text: a long summary pushed the whole row onto the next line and a
        // short one pulled it back, so every button moved between two presses. On a desktop the line is
        // always there, one line high, cut with an ellipsis and whole in its hover; on a phone, which cannot
        // hover, it wraps and takes no room while empty.
        const status = document.createElement('span');
        status.className = `${TILE_CONTROLS_CLASS}-status`;
        status.style.cssText =
            'display:none; flex:1 1 100%; width:0; min-width:100%; height:13px; line-height:13px; ' +
            'font-size:10px; color:#9ab0d8; box-sizing:border-box; white-space:nowrap; overflow:hidden; ' +
            'text-overflow:ellipsis;';
        // One line high in every state, so a longer summary never wraps or moves the map. The whole text is in the
        // hover; a phone cannot hover, so a tap opens it out to its full height and a second tap folds it back.
        status.dataset.reserve = '1';
        status.addEventListener('click', () => {
            if (!isMobileMode()) return;
            const open = status.dataset.open !== '1';
            status.dataset.open = open ? '1' : '';
            status.style.whiteSpace = open ? 'normal' : 'nowrap';
            status.style.height = open ? 'auto' : '13px';
            status.style.overflowWrap = open ? 'anywhere' : '';
        });
        container.appendChild(status);

        const track = document.createElement('div');
        track.style.cssText =
            'flex:1 1 100%; width:100%; height:5px; border-radius:999px; background:rgba(255,255,255,0.2); overflow:hidden;';
        const bar = document.createElement('div');
        bar.className = `${TILE_CONTROLS_CLASS}-bar`;
        bar.style.cssText =
            'width:0%; height:100%; background:linear-gradient(90deg, #57d08a 0%, #8ed447 100%); transition:width 0.08s linear;';
        track.appendChild(bar);
        container.appendChild(track);

        // Collapsible: wrapped across several rows the control bar is tall, and on
        // a phone that eats most of the labyrinth panel. Fold every control behind
        // a toggle — the body keeps `display:contents` so the pieces still flow in
        // the container's flex row when open, and folds to nothing when closed.
        // Default collapsed on mobile, open on desktop; the choice sticks across
        // redraws within the session.
        const body = document.createElement('span');
        body.style.cssText = 'display:contents;';
        Array.from(container.children).forEach((child) => body.appendChild(child));

        const toggle = document.createElement('button');
        toggle.className = `${TILE_CONTROLS_CLASS}-toggle`;
        toggle.style.cssText =
            `width:${TOGGLE_BUTTON_WIDTH_PX}px; flex:0 0 auto; ${FIXED_BUTTON_STYLE}padding:0 8px; height:20px; border:0; ` +
            'border-radius:5px; background:rgba(120,134,160,0.85); ' +
            'color:#fff; font-size:11px; font-weight:700; line-height:1; white-space:nowrap; cursor:pointer;';
        if (this._tileControlsCollapsed === undefined) this._tileControlsCollapsed = isMobileMode();

        // The one calculate button. There used to be two — a full-width
        // "Calculate Labyrinth" inside the collapsible body and this one beside
        // the toggle for a folded bar on a phone — and with the body open both
        // were on screen doing the same thing. One button, always reachable
        // (it sits outside the collapsible body), which also gives cancellation
        // somewhere unambiguous to live. Hidden entirely while auto-calc is on:
        // the floor recomputes itself, so a manual press is noise.
        const autoCalcOn = () => !!config.getSetting('labyrinthAutoCalcTiles');
        const calcButton = document.createElement('button');
        calcButton.className = `${TILE_CONTROLS_CLASS}-button`;
        calcButton.style.cssText =
            `width:${CALC_BUTTON_WIDTH_PX}px; flex:0 0 auto; ${FIXED_BUTTON_STYLE}padding:0 8px; height:20px; border:0; ` +
            'border-radius:5px; background:#3a88ff; ' +
            'color:#fff; font-size:11px; font-weight:700; line-height:1; white-space:nowrap; cursor:pointer;';
        // Mid-run the same button is the Cancel, so the press that started a
        // long uncapped calculation is the press that stops it
        calcButton.addEventListener('click', () => {
            if (this.tileCalcRunning) this.cancelTileCalculation();
            else this.runTileCalculation();
        });

        const applyCollapsed = () => {
            const collapsed = this._tileControlsCollapsed;
            if (collapsed) this.closeTileSettings();
            body.style.display = collapsed ? 'none' : 'contents';
            toggle.textContent = collapsed ? '▸ Labyrinth' : '▾ Labyrinth';
            toggle.title = collapsed ? 'Show labyrinth controls' : 'Hide labyrinth controls';
            this.syncTileStatusRoom();
            this.syncTileCalcButton();
        };
        toggle.addEventListener('click', () => {
            this._tileControlsCollapsed = !this._tileControlsCollapsed;
            applyCollapsed();
        });

        // In the expanded controls: flip auto-calc on, and the quick button
        // steps aside. Reflects the current setting so it reads right on open.
        const autoButton = document.createElement('button');
        autoButton.className = `${TILE_CONTROLS_CLASS}-auto-toggle`;
        autoButton.style.cssText =
            'flex:0 0 auto; padding:0 8px; height:20px; border:0; border-radius:5px; ' +
            'color:#fff; font-size:11px; font-weight:700; line-height:1; white-space:nowrap; cursor:pointer;';
        const syncAuto = () => {
            const on = autoCalcOn();
            autoButton.textContent = on ? 'Auto-calc: on' : 'Enable auto-calc';
            autoButton.style.background = on ? 'rgba(60,180,120,0.85)' : 'rgba(120,134,160,0.85)';
            this.syncTileCalcButton();
        };
        autoButton.addEventListener('click', () => {
            const next = !autoCalcOn();
            // A checkbox setting is stored as `isTrue`, which is what `getSetting`
            // reads — so it must be written with `setSetting`, not `setSettingValue`
            // (that writes `.value`, which the read ignores, so the toggle did
            // nothing). The number inputs above genuinely use `setSettingValue`.
            config.setSetting('labyrinthAutoCalcTiles', next);
            syncAuto();
            if (next) this.runTileCalculation({ auto: true });
        });
        settingsPanel.appendChild(autoButton);
        syncAuto();

        // Path on its own when a beacon reveals rooms
        const autoPathOn = () => !!config.getSetting('labyrinthAutoPath');
        const autoPathButton = document.createElement('button');
        autoPathButton.className = `${TILE_CONTROLS_CLASS}-auto-path-toggle`;
        autoPathButton.style.cssText = autoButton.style.cssText;
        autoPathButton.title =
            'Works out the path after a beacon reveals rooms on this floor, once per beacon, after any room calculation it sets off';
        const syncAutoPath = () => {
            const on = autoPathOn();
            autoPathButton.textContent = on ? 'Auto-path: on' : 'Enable auto-path';
            autoPathButton.style.background = on ? 'rgba(60,180,120,0.85)' : 'rgba(120,134,160,0.85)';
        };
        autoPathButton.addEventListener('click', () => {
            const next = !autoPathOn();
            // A checkbox setting, written the way the auto-calc toggle's is
            config.setSetting('labyrinthAutoPath', next);
            if (!next) this.cancelAutoPath();
            syncAutoPath();
        });
        settingsPanel.appendChild(autoPathButton);
        syncAutoPath();

        // Whether Auto-path also reacts to a room clear lighting up a new room (no beacon spent)
        const revealPathOn = () => !!config.getSetting('labyrinthAutoPathOnReveal');
        const revealPathButton = document.createElement('button');
        revealPathButton.className = `${TILE_CONTROLS_CLASS}-auto-path-reveal-toggle`;
        revealPathButton.style.cssText = autoButton.style.cssText;
        revealPathButton.title =
            'Also works out the path when clearing a room reveals a new room beside it, not only after a beacon. Needs Auto-path on';
        const syncRevealPath = () => {
            const on = revealPathOn();
            revealPathButton.textContent = on ? 'Path on reveal: on' : 'Path on reveal: off';
            revealPathButton.style.background = on ? 'rgba(60,180,120,0.85)' : 'rgba(120,134,160,0.85)';
        };
        revealPathButton.addEventListener('click', () => {
            config.setSetting('labyrinthAutoPathOnReveal', !revealPathOn());
            // A reveal-triggered path already pending is dropped; a beacon's stays
            if (!revealPathOn()) this.withdrawRevealAutoPath();
            syncRevealPath();
        });
        settingsPanel.appendChild(revealPathButton);
        syncRevealPath();

        // Corner dots on every room a beacon reveals; a display switch, so it never replans
        const beaconDotsButton = document.createElement('button');
        beaconDotsButton.type = 'button';
        beaconDotsButton.className = `${TILE_CONTROLS_CLASS}-beacon-dots`;
        beaconDotsButton.style.cssText = autoButton.style.cssText;
        beaconDotsButton.title =
            'A small dot in the corner of every room a beacon will reveal, so it still shows under a path tile. ' +
            'Filled for a beacon placed now, a ring for one planned for later';
        beaconDotsButton.addEventListener('click', () => {
            config.setSetting('labyrinthBeaconDots', !this.beaconDotsOn());
            this.syncBeaconDots();
            this.syncBeaconDotsButton();
        });
        settingsPanel.appendChild(beaconDotsButton);
        this.syncBeaconDotsButton(beaconDotsButton);

        // The Next ▸ / Beacon ▸ step buttons beside Path and Beacons; the same setting as the Settings page
        const stepButtonsButton = document.createElement('button');
        stepButtonsButton.type = 'button';
        stepButtonsButton.className = `${TILE_CONTROLS_CLASS}-step-buttons`;
        stepButtonsButton.style.cssText = autoButton.style.cssText;
        stepButtonsButton.title =
            'The Next ▸ and Beacon ▸ buttons beside Path and Beacons, which carry out the plan one game action ' +
            'per press: Next places the beacons that light the way to the exit first, then re-runs Path, then queues ' +
            'rooms and shrouds. Never presses on its own';
        stepButtonsButton.addEventListener('click', () => {
            config.setSetting('labyrinthPathStepper', !config.getSetting('labyrinthPathStepper'));
            this.syncStepButtons();
            this.syncStepButtonsSwitch();
        });
        settingsPanel.appendChild(stepButtonsButton);
        this.syncStepButtonsSwitch(stepButtonsButton);

        // Skip beacons: the switch and its shroud limit, beside the step buttons they change
        const skipRow = document.createElement('div');
        skipRow.className = `${TILE_CONTROLS_CLASS}-skip-beacons-row`;
        skipRow.style.cssText = 'display:flex; align-items:center; gap:4px 6px; flex-wrap:wrap;';
        const skipButton = document.createElement('button');
        skipButton.type = 'button';
        skipButton.className = `${TILE_CONTROLS_CLASS}-skip-beacons`;
        skipButton.style.cssText = autoButton.style.cssText;
        skipButton.title =
            'Skip the lighting beacons on a floor that usually needs only a few shrouds. Next walks, lets rooms ' +
            'reveal as they clear and shrouds only when blocked. It needs three whole floors recorded at that floor ' +
            'number by the run ledger, and goes back to beacons when the floor passes the limit or shrouds run low';
        skipButton.addEventListener('click', () => {
            config.setSetting('labyrinthSkipBeacons', config.getSettingValue('labyrinthSkipBeacons', false) !== true);
            this.resetSkipLatch();
            this.syncSkipBeaconsControls();
            this.refreshStepButtons();
        });
        const skipLimit = document.createElement('input');
        skipLimit.type = 'number';
        skipLimit.className = `${TILE_CONTROLS_CLASS}-skip-beacons-max`;
        skipLimit.min = '0';
        skipLimit.max = '10';
        skipLimit.step = '1';
        skipLimit.style.cssText = precisionInput.style.cssText;
        skipLimit.title = 'Shrouds a floor may use before Next goes back to beacons (0 to 10)';
        skipLimit.addEventListener('change', () => {
            const n = Math.min(10, Math.max(0, Math.floor(Number(skipLimit.value))));
            config.setSettingValue('labyrinthSkipBeaconsMax', Number.isFinite(n) ? n : SKIP_BEACONS_MAX_DEFAULT);
            this.resetSkipLatch();
            this.syncSkipBeaconsControls();
            this.refreshStepButtons();
        });
        const skipUnit = document.createElement('span');
        skipUnit.textContent = 'shrouds or fewer';
        skipUnit.title = skipLimit.title;
        skipRow.append(skipButton, skipLimit, skipUnit);
        settingsPanel.appendChild(skipRow);
        // The panel is not in the document yet, so the controls are handed over rather than looked up
        this.syncSkipBeaconsControls(skipButton, skipLimit);

        const panelGroup = (suffix, title) => {
            const box = document.createElement('div');
            box.className = `${TILE_CONTROLS_CLASS}-${suffix}`;
            box.style.cssText =
                'display:flex; flex-wrap:wrap; align-items:center; gap:4px 6px; max-width:100%; ' +
                'padding-top:6px; border-top:1px solid rgba(255,255,255,0.18);';
            const heading = document.createElement('span');
            heading.textContent = title;
            heading.style.cssText = 'flex-basis:100%; font-size:11px; font-weight:700; opacity:0.85;';
            box.appendChild(heading);
            return box;
        };
        const bareSelect = (suffix, title, choices) => {
            const select = document.createElement('select');
            select.className = `${TILE_CONTROLS_CLASS}-${suffix}`;
            select.classList.add('toolasha-select');
            select.title = title;
            select.style.cssText = `${unknownSelect.style.cssText} max-width:100%;`;
            for (const [value, label] of choices) {
                const opt = document.createElement('option');
                opt.value = value;
                opt.textContent = label;
                select.appendChild(opt);
            }
            return select;
        };

        // What Path goes for and in which order; any change redraws a route on the map
        const pathGroup = panelGroup('path-settings', 'Path');
        for (const choice of PATH_CHOICES) {
            const select = bareSelect(choice.suffix, choice.title, choice.choices);
            select.value = pathChoiceValue(choice);
            select.addEventListener('change', () => {
                this._pathChoiceWrite = true;
                try {
                    config.setSettingValue(choice.settingId, select.value);
                } finally {
                    this._pathChoiceWrite = false;
                }
                this.rerunPathIfShown();
            });
            pathGroup.appendChild(select);
        }
        settingsPanel.appendChild(pathGroup);

        // How the beacon planner ranks placements; any change redraws a plan on the map
        const beaconGroup = panelGroup('beacon-settings', 'Beacons');
        const panelSelect = (suffix, settingId, fallback, title, choices) => {
            const select = bareSelect(suffix, title, choices);
            select.value = String(config.getSettingValue(settingId, fallback));
            if (!select.value) select.value = fallback;
            select.addEventListener('change', () => {
                this.writeBeaconPlannerSetting(() => config.setSettingValue(settingId, select.value));
                this.rerunBeaconPlanIfShown();
            });
            beaconGroup.appendChild(select);
            return select;
        };
        panelSelect(
            'beacon-priority',
            'labyrinthBeaconPriority',
            'rooms',
            'What the beacon plan ranks on once the way out and its routes are covered: the most rooms revealed, ' +
                'or the fewest dark pockets left walled in between lit rooms (then rooms)',
            [
                ['rooms', 'Most rooms'],
                ['holes', 'Fewest holes'],
            ]
        );
        panelSelect(
            'beacon-routes',
            'labyrinthBeaconRoutes',
            '2',
            'Independent covered routes to the exit the beacon plan aims for: two means no single room can block ' +
                'the way out, one frees beacons for rooms',
            [
                ['1', '1 route'],
                ['2', '2 routes'],
            ]
        );
        const panelToggle = (suffix, settingId, onText, offText, title) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `${TILE_CONTROLS_CLASS}-${suffix}`;
            button.style.cssText = autoButton.style.cssText;
            button.title = title;
            const sync = () => {
                const on = !!config.getSetting(settingId);
                button.textContent = on ? onText : offText;
                button.style.background = on ? 'rgba(60,180,120,0.85)' : 'rgba(120,134,160,0.85)';
                button.setAttribute('aria-pressed', on ? 'true' : 'false');
            };
            button.addEventListener('click', () => {
                // Checkbox settings, written the way the auto toggles are
                this.writeBeaconPlannerSetting(() => config.setSetting(settingId, !config.getSetting(settingId)));
                sync();
                this.rerunBeaconPlanIfShown();
            });
            button.syncFromSetting = sync;
            sync();
            beaconGroup.appendChild(button);
            return button;
        };
        panelToggle(
            'beacon-near-exit',
            'labyrinthBeaconNearExit',
            'Near way out: on',
            'Near way out: off',
            'Prefer rooms close to the straight line from the entrance to the exit over rooms out in the corners, ' +
                'once the way out and its routes are covered'
        );
        panelToggle(
            'beacon-path-first',
            'labyrinthBeaconPathFirst',
            'Path first: on',
            'Path first: off',
            'Number the beacons the way out depends on first (B1, B2...) and the ones only there for rooms last, ' +
                'so the first ones placed open the route'
        );
        settingsPanel.appendChild(beaconGroup);

        // The room grid's size stepper, which used to sit in the game's header
        // row; the grid scale module still owns the setting and the zoom
        this.syncGridSizeControl(settingsPanel);
        if (spreadButton) settingsPanel.appendChild(spreadButton);

        // Toggle and calculate share one nowrap line — a flex item of their own,
        // so a narrow phone bar keeps them together instead of stacking them.
        const header = document.createElement('span');
        header.style.cssText = 'display:inline-flex; align-items:center; gap:4px; flex:0 0 auto;';
        header.appendChild(toggle);
        header.appendChild(calcButton);
        container.appendChild(header);
        container.appendChild(body);
        applyCollapsed();

        if (stack) {
            stack.after(container);
            // Part of the header row: it takes what room is left, and its controls wrap inside it
            Object.assign(container.style, { flex: '1 1 auto', minWidth: '0', width: 'auto', margin: '0' });
        } else if (top) {
            top.before(container);
        } else {
            gridParent.parentElement.insertBefore(container, gridParent);
        }
        this.stackHeaderRows(gridParent);
        // After the bar is in the page: both look their buttons up in the
        // document, and a bar rebuilt mid-calculation must show a queued or
        // running path rather than an idle button whose press cancels the wait
        this.syncTileCalcButton();
        this.syncTileStatusRoom();
        this.setPathButtonRunning(!!this.pathCalcRunning);
        this.syncStepButtons();
    }

    /**
     * Keep the rooms the Shroud step carries out. The one place the plan is written: the Path press (manual or
     * auto) draws it, and a reveal that re-judges a guessed room amends it through here too.
     * @param {number} cols - Grid width the indexes are in
     * @param {number[]} indexes - Route rooms that cost a shroud
     * @param {number[]} [route] - Every room of the route, in walking order
     * @param {number|null} [exit] - The floor exit's index, when it is on the route
     */
    storeShroudStepPlan(cols, indexes, route = indexes, exit = null) {
        this._shroudStepPlan = {
            order: new Map([...route].map((idx, n) => [idx, n])),
            // Every room of the route in walking order: what the Route step queues, one room per press. Unless the
            // player wants the chests first, it already takes the exit as soon as it can (clearing it does not leave
            // the floor, so the chests can follow it; maintainer 2026-12-05).
            route: [...route],
            // The game sends no room data for the exit until it is reached; it is still a known room
            exit: Number.isInteger(exit) ? exit : null,
            floor: this.currentFloor,
            characterId: dataManager.getCurrentCharacterId() ?? null,
            cols,
            targets: indexes.map((idx) => ({ idx })),
        };
        this.refreshStepButtons();
    }

    /** The drawn beacon plan; setting it (or clearing it) redraws the step buttons */
    get _beaconPlanCells() {
        return this._beaconPlanCellsValue ?? null;
    }

    set _beaconPlanCells(value) {
        this._beaconPlanCellsValue = value;
        this.refreshStepButtons();
    }

    /** The stepper behind the Next and Beacon step buttons, made on first use */
    getStepper() {
        if (!this._stepper) {
            this._stepper = createPathStepper({
                // The Route step reads the same plan as the Shroud step: its rooms and which of them need a shroud
                getPlan: (kind) => {
                    if (kind === 'beacon') return this.currentBeaconStepPlan();
                    // Held for the re-path a reveal set off: a press already under way finds no plan and stops
                    return this.stepHoldActive() ? null : this._shroudStepPlan || null;
                },
                getCharacterId: () => dataManager.getCurrentCharacterId() ?? null,
                setStatus: (text, warn) => this.setTileStatus(text, !!warn),
                clearStatus: (text) => {
                    const status = document.querySelector(`.${TILE_CONTROLS_CLASS}-status`);
                    if (status?.textContent === text) this.setTileStatus('');
                },
                onChange: () => this.refreshStepButtons(),
            });
        }
        return this._stepper;
    }

    /** Drop the stepper and its plans; run on teardown and when the setting goes off */
    disposeStepper() {
        this._stepper?.dispose();
        this._stepper = null;
        this._stepShieldOff?.();
        this._stepShieldOff = null;
        this._shroudStepPlan = null;
        this._beaconStepPlan = null;
        this._revealBeaconPlan = null;
        this._exitBeaconsTried = null;
        this._exitStage = null;
        this.clearStepHold();
        this.clearStepTarget();
        document
            .querySelectorAll(
                '.mwi-labyrinth-step-next, .mwi-labyrinth-step-beacon, .mwi-labyrinth-step-shroud, .mwi-labyrinth-step-route'
            )
            .forEach((el) => el.remove());
    }

    /** Take the step-target light off the map and forget which button was pointed at */
    clearStepTarget() {
        this._stepPointed = null;
        if (this._stepRefreshTimer) clearTimeout(this._stepRefreshTimer);
        this._stepRefreshTimer = null;
        this.watchArmedStep(null);
        document.querySelectorAll(`.${STEP_TARGET_CLASS}`).forEach((el) => el.remove());
    }

    /**
     * While a supply is armed, notice the game disarming it on its own (its X button, a press outside the
     * grid): that changes only the panel's client state, which nothing announces, and would leave a step
     * button saying "room" and its light on. Runs only between the two presses of a step.
     * @param {string|null} mode - The armed supply ('shroud' or 'beacon'), or null to stop watching
     */
    watchArmedStep(mode) {
        if (!mode) {
            if (this._stepArmedTimer) clearInterval(this._stepArmedTimer);
            this._stepArmedTimer = null;
            return;
        }
        this._stepArmedMode = mode;
        if (this._stepArmedTimer) return;
        this._stepArmedTimer = setInterval(() => {
            if ((findLabyrinthPanel()?.state?.supplyMode ?? null) === this._stepArmedMode) return;
            // "ready: press again" is no longer true; a finished press writes its own result over this
            const status = document.querySelector(`.${TILE_CONTROLS_CLASS}-status`);
            if (/ ready: press again /.test(status?.textContent || '')) this.setTileStatus('');
            this.refreshStepButtons();
        }, STEP_ARMED_POLL_MS);
    }

    /**
     * Light the room the next step press acts on: the pointed-at button's, or with no button pointed at the
     * armed supply's (so a phone, which never hovers, sees it between the two presses). The room comes from the
     * stepper's own reading of the next step, never from a second calculation.
     */
    syncStepTarget() {
        // A toolbar rebuild removes a button without a mouseleave
        if (this._stepPointed && !this._stepPointed.btn.isConnected) this._stepPointed = null;
        let want = null;
        if (config.getSetting('labyrinthPathStepper')) {
            // The Next button stands for the route, shroud and beacon steps; the Beacon button for the beacon step
            const buttons = this._stepPointed ? [this._stepPointed.kind] : ['next', 'beacon'];
            for (const button of buttons) {
                if (!document.querySelector(`.mwi-labyrinth-step-${button}`)) continue;
                const step = button === 'next' ? this.describeNextStep() : this.getStepper().describe('beacon');
                const kind = button === 'next' ? step.kind || 'route' : 'beacon';
                // A Next step that cannot go yet still names its room (the one needing a shroud, the one the
                // game will not take), and pointing at the button shows which
                const held = button === 'next' && Number.isInteger(step.x);
                if ((step.action === 'none' && !held) || !Number.isInteger(step.x)) continue;
                if (!this._stepPointed && step.action !== 'room') continue;
                const cell = findRoomCell(step.x, step.y);
                if (cell) want = { kind, cell };
                break;
            }
        }
        for (const el of document.querySelectorAll(`.${STEP_TARGET_CLASS}`)) {
            if (want && el.parentElement === want.cell && el.dataset.stepKind === want.kind) want = null;
            else el.remove();
        }
        if (!want) return;
        const color = { shroud: '#ff5252', beacon: '#26d0aa', route: '#57d08a', descend: '#ff9f43' }[want.kind];
        if (window.getComputedStyle(want.cell).position === 'static') want.cell.style.position = 'relative';
        const light = document.createElement('div');
        light.className = STEP_TARGET_CLASS;
        light.dataset.stepKind = want.kind;
        light.style.cssText =
            'position:absolute; inset:-3px; border:3px solid #fff; border-radius:8px; pointer-events:none; ' +
            `z-index:12; box-sizing:border-box; background:${color}40; box-shadow:0 0 10px 4px ${color};`;
        want.cell.appendChild(light);
        light.animate?.([{ opacity: 1 }, { opacity: 0.45 }, { opacity: 1 }], { duration: 900, iterations: Infinity });
    }

    /**
     * The beacon plan the Beacon step button carries out: the centers drawn on the map that are for now
     * (not "later") and not yet revealed. One object per drawn plan, so beacons already pressed stay marked.
     * @returns {Object|null}
     */
    currentBeaconStepPlan() {
        const drawn = this.drawnBeaconStepPlan();
        const need = this.shroudRevealNeed();
        if (need === null) {
            this._revealBeaconPlan = null;
            return drawn;
        }
        const cols = this._shroudStepPlan.cols;
        if (drawn && !drawn.exhausted) {
            const covers = (c) => c.idx === need || (c.watch || []).includes(need);
            const open = (c) => covers(c) && !drawn.placed?.has(c.idx);
            // The beacon that reveals it goes first and says what it is for, so the Next button can press it
            // and no unrelated beacon has to be placed ahead of it. A beacon already due now needs no more.
            const due = drawn.targets.find(open);
            if (due) {
                drawn.targets = [{ ...due, forShroud: need }, ...drawn.targets.filter((c) => c !== due)];
                return drawn;
            }
            // A beacon drawn for later reveals it: that one is due now
            const promoted = drawn.later.find(open);
            if (promoted) {
                drawn.targets = [{ ...promoted, later: false, forShroud: need }, ...drawn.targets];
                drawn.later = drawn.later.filter((c) => c !== promoted);
                return drawn;
            }
        }
        // No drawn beacon reveals it: place one for it. Among the rooms within reach of the hidden room, take the
        // one whose beacon reveals the most hidden rooms, the route's other hidden shroud rooms counting double,
        // and the nearest to the hidden room on a tie. One object per waiting room, so the stepper sees the same
        // plan between its two presses.
        let plan = this._revealBeaconPlan;
        const characterId = dataManager.getCurrentCharacterId() ?? null;
        if (!plan || plan.need !== need || plan.floor !== this.currentFloor || plan.characterId !== characterId) {
            plan = this._revealBeaconPlan = {
                need,
                source: null,
                floor: this.currentFloor,
                characterId,
                cols,
                targets: [],
                later: [],
                planned: 1,
                placed: new Set(),
            };
        }
        const lab = findLabyrinthPanel()?.props?.characterLabyrinth;
        const size = labyrinthGridSize(this.currentFloor);
        const far = (a, b) => Math.abs((a % cols) - (b % cols)) + Math.abs(Math.floor(a / cols) - Math.floor(b / cols));
        const hidden = [];
        // The entrance and the exit are known from where they are: lighting them is worth nothing to a beacon
        const known = (idx) => idx === LABYRINTH_ENTRANCE || idx === size * cols - 1;
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const idx = y * cols + x;
                if (!known(idx) && !isRoomRevealed(lab?.roomData?.[y]?.[x])) hidden.push(idx);
            }
        }
        const shroudRooms = new Set(this._shroudStepPlan.targets.map((t) => t.idx));
        let best = null;
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const center = y * cols + x;
                if (far(center, need) > BEACON_RADIUS) continue;
                const watch = hidden.filter((idx) => far(idx, center) <= BEACON_RADIUS);
                const score = watch.reduce((sum, idx) => sum + (shroudRooms.has(idx) ? 2 : 1), 0);
                const near = far(center, need);
                if (!best || score > best.score || (score === best.score && near < best.near)) {
                    best = { center, watch, score, near };
                }
            }
        }
        plan.targets = [{ idx: best.center, label: 'reveal', later: false, watch: best.watch, forShroud: need }];
        return plan;
    }

    /**
     * The unrevealed room the route is waiting on a shroud for, or null. That is the route's next room (the
     * first that is neither cleared nor in the game's path) when the planner counted it as a shroud and the
     * game has not revealed it: a shroud cannot be used on a room that is not revealed, so the Shroud step is
     * blocked there and only a beacon, or entering a room beside it, moves the plan on. A hidden shroud room
     * further down the route is not a need yet: walking toward it may reveal it for free.
     * @returns {number|null} The room's flat index
     */
    shroudRevealNeed() {
        const plan = this._shroudStepPlan;
        if (!plan || !Array.isArray(plan.route)) return null;
        const lab = findLabyrinthPanel()?.props?.characterLabyrinth;
        if (!lab?.roomData || plan.floor !== lab.currentFloor) return null;
        if (plan.characterId !== (dataManager.getCurrentCharacterId() ?? null)) return null;
        const cols = plan.cols;
        const roomAt = (idx) => lab.roomData?.[Math.floor(idx / cols)]?.[idx % cols];
        const path = parseGamePath(lab.pathData);
        if (!path) return null;
        const queued = new Set(path.map((r) => r.y * cols + r.x));
        const next = plan.route.find((idx) => idx !== 0 && !roomAt(idx)?.isCleared && !queued.has(idx));
        if (next === undefined || !plan.targets.some((t) => t.idx === next)) return null;
        return isRoomRevealed(roomAt(next)) ? null : next;
    }

    /**
     * The drawn beacon plan as the stepper reads it, before any beacon is brought forward for a shroud.
     * @returns {Object|null}
     */
    drawnBeaconStepPlan() {
        const source = this._beaconPlanCells;
        let plan = this._beaconStepPlan;
        if (!source) {
            if (!plan || plan.floor !== this.currentFloor) return null;
            plan.targets = [];
            plan.later = [];
            return plan;
        }
        if (!plan || plan.source !== source) {
            const cols = Array.isArray(this.roomData?.[0])
                ? this.roomData[0].length
                : labyrinthGridSize(this.currentFloor);
            plan = this._beaconStepPlan = {
                source,
                floor: this.currentFloor,
                characterId: dataManager.getCurrentCharacterId() ?? null,
                cols,
                targets: [],
                later: [],
                planned: source.centers.length,
                placed: new Set(),
            };
        }
        const named = source.centers.map((c, i) => ({
            idx: c.idx,
            label: c.label || `B${i + 1}`,
            later: !!c.later,
            watch: c.watch || [],
        }));
        plan.targets = named.filter((c) => !c.later);
        plan.later = named.filter((c) => c.later);
        return plan;
    }

    /**
     * Whether the drawn route still crosses a room that is neither revealed nor cleared, read from the live panel.
     * @returns {boolean}
     */
    routeCrossesHiddenRooms() {
        const plan = this._shroudStepPlan;
        if (!plan || !Array.isArray(plan.route) || !plan.route.length) return false;
        const lab = findLabyrinthPanel()?.props?.characterLabyrinth;
        if (!lab?.roomData || plan.floor !== lab.currentFloor) return false;
        if (plan.characterId !== (dataManager.getCurrentCharacterId() ?? null)) return false;
        const cols = plan.cols;
        return plan.route.some((idx) => {
            // The exit's place is known though the game holds no room data for it: not a room to light up
            if (idx === 0 || idx === plan.exit) return false;
            const room = lab.roomData?.[Math.floor(idx / cols)]?.[idx % cols];
            return !room?.isCleared && !isRoomRevealed(room);
        });
    }

    /**
     * The step Next takes before it queues rooms while the route still crosses hidden rooms: place the drawn
     * Beacons plan's "now" beacons (the fewest that cover a path to the exit), or, with no plan drawn on this
     * floor, work the plan out once. Pure: it never plans or writes; the press does. Null when there is nothing
     * pressable, so Next falls through to its queue / shroud logic.
     * @returns {Object|null}
     */
    exitBeaconStep() {
        // While the Next step is held for a re-path the stored route is out of date, so what it crosses says
        // nothing: the drawn plan's own beacons still left are the answer, and only those (see `heldBeaconStep`)
        const held = this.stepHoldActive();
        if (!held && !this.routeCrossesHiddenRooms()) return null;
        // A supply already armed is the armed-pick branch's; a second arm would fight it
        if (findLabyrinthPanel()?.state?.supplyMode) return null;
        const stepper = this.getStepper();
        // Only the drawn Beacons plan belongs to this stage. The one-beacon plan made up for a hidden shroud room
        // (`_revealBeaconPlan`) is thrown away the moment its room is revealed, so its placement is never recorded
        // and no re-run would follow; that beacon stays with the shroud branch below, after the exit beacons.
        const drawn = this.drawnBeaconStepPlan();
        if (drawn && this.currentBeaconStepPlan() !== drawn) return null;
        // Held: a new plan is never drawn, only the current drawn one is carried on
        if (held && !drawn) return null;
        const b = drawn ? stepper.describe('beacon') : { action: 'none', code: 'no-plan' };
        if (b.action === 'use' || b.action === 'room') {
            const label = `Next ▸ beacon ${b.x + 1},${b.y + 1}`;
            return {
                ...b,
                kind: 'beacon',
                stage: 'exit-beacons',
                label,
                reason: `${b.reason}. Beacons come first: they light the way to the exit before rooms are queued.`,
            };
        }
        if (held || b.code !== 'no-plan') return null;
        const characterId = dataManager.getCurrentCharacterId() ?? null;
        const tried = this._exitBeaconsTried;
        // A new run can start on the same floor number, so the run's start time is part of what was tried. Compared
        // as the run's stamp: the game spells one run's start at two precisions (the opening message in nanoseconds,
        // every later one in milliseconds), and a raw compare took the next message for another run
        const run = labyrinthRunStamp(findLabyrinthPanel()?.props?.characterLabyrinth?.startedAt);
        if (
            tried &&
            tried.floor === this.currentFloor &&
            tried.characterId === characterId &&
            labyrinthRunStamp(tried.run) === run
        ) {
            return null;
        }
        const supplies = this.getSupplyCounts();
        if (supplies.known && !(supplies.beacon > 0)) return null;
        return {
            action: 'plan',
            code: 'plan-beacons',
            kind: 'plan-beacons',
            stage: 'exit-beacons',
            label: 'Next ▸ beacons',
            reason:
                'The route crosses rooms that are not revealed. Press to work out the beacons that light the way to ' +
                'the exit and arm the first one; Path then re-runs on the revealed rooms.',
        };
    }

    /**
     * The Next press on the beacon stage with no plan drawn: work the Beacons plan out once for this floor (the
     * same planner and drawing as the Beacons button), then arm its first beacon in the same press.
     */
    planExitBeacons() {
        this._exitBeaconsTried = {
            floor: this.currentFloor,
            characterId: dataManager.getCurrentCharacterId() ?? null,
            run: findLabyrinthPanel()?.props?.characterLabyrinth?.startedAt ?? null,
        };
        this.runBeaconCalculation();
        const step = this.exitBeaconStep();
        if (step?.kind === 'beacon') void this.pressNextStep();
        else this.refreshStepButtons();
    }

    /** One Next press: carry out `describeNextStep()` and, on the beacon stage, re-run Path once the beacons are in */
    async pressNextStep() {
        // A failed history read is tried again on a press, never in a loop
        this._skipHistoryFailed = null;
        const stepper = this.getStepper();
        const d = this.describeNextStep();
        // Held for the re-path a reveal set off: the stored plan is from before the reveal, so nothing is queued.
        // Only a beacon step comes through (see `heldBeaconStep`); the step is read once, here, so a hold that
        // began after the button was drawn cannot press a route step
        if (this.stepHoldActive() && d.kind !== 'beacon') {
            this.refreshStepButtons();
            return;
        }
        if (d.kind === 'descend') {
            await stepper.pressDescent(() => this.describeNextStep());
            return;
        }
        if (d.kind === 'plan-beacons') {
            this.planExitBeacons();
            return;
        }
        if (!d.kind && ['no-plan', 'stale'].includes(d.code)) {
            // No usable route yet: draw it, exactly as the Path button does (same function, same settings). The
            // press ends there, so the player sees the route before the next press acts on it. When pathing finds
            // no route its own status line says so.
            const teardownGen = this._teardownGen || 0;
            await this.runPathCalculation();
            // Torn down while it pathed: a redraw now would build a stepper nothing disposes
            if ((this._teardownGen || 0) === teardownGen) this.refreshStepButtons();
            return;
        }
        if (!d.kind) {
            this.setTileStatus(d.reason, !['done', 'queued', 'nothing-needed'].includes(d.code));
            return;
        }
        const floor = this.currentFloor;
        const characterId = dataManager.getCurrentCharacterId() ?? null;
        if (d.kind === 'beacon' && d.stage === 'exit-beacons' && d.action === 'use') {
            this._exitStage = { floor, characterId, pathRun: this._pathRunId || 0 };
        }
        const plan = d.kind === 'beacon' ? this.currentBeaconStepPlan() : null;
        if (d.pressOptions) await stepper.press(d.kind, d.pressOptions);
        else await stepper.press(d.kind);
        if (d.kind === 'beacon' && d.action === 'room')
            this.repathAfterExitBeacon({ stepper, floor, characterId, plan, idx: d.idx });
    }

    /**
     * After a beacon picked on Next's exit stage landed and no "now" beacon is left to place, run Path once on
     * the newly revealed rooms. Hooked on the Next press itself (it resolves once the game has answered), so a
     * beacon placed with the Beacon button never triggers it. Skipped while a supply is armed, a path or room
     * calculation is running or waiting, or a path has started since the stage armed (Auto-path got there first).
     */
    repathAfterExitBeacon({ stepper, floor, characterId, plan, idx }) {
        const stage = this._exitStage;
        if (!stage) return;
        const now = dataManager.getCurrentCharacterId() ?? null;
        if (this.currentFloor !== floor || now !== characterId || stage.floor !== floor || stage.characterId !== now) {
            this._exitStage = null;
            return;
        }
        if (this._stepper !== stepper || !config.getSetting('labyrinthPathStepper')) return;
        if (!plan?.placed?.has(idx)) return;
        if (findLabyrinthPanel()?.state?.supplyMode) return;
        if (this.exitBeaconStep()?.kind === 'beacon') return;
        this._exitStage = null;
        // A path already running, waiting or about to start (Auto-path), or run since the stage armed, is the re-run
        if (this.pathCalcRunning || this.autoPathTimer || this._pathQueued) return;
        if ((this._pathRunId || 0) !== stage.pathRun) return;
        // The reveal's own room calculation (Auto-calc) may be running or scheduled: the re-run waits its turn
        // behind it as a pressed Path does, and `runTileCalculation` starts it once the rooms settle
        if (this.tileCalcRunning || this.autoTileTimer) {
            this._pathQueued = true;
            this._pathQueuedAuto = false;
            this.setPathButtonRunning(false);
            return;
        }
        void this.runPathCalculation();
    }

    /**
     * Whether a re-path set off by a reveal is on its way (a timer pending, a run in flight, or a path waiting
     * behind a room calculation).
     * @returns {boolean}
     */
    repathPending() {
        return !!(this.autoPathTimer || this.pathCalcRunning || this._pathQueued);
    }

    /**
     * Whether the Next step is held until the re-path after a reveal finishes. True only while a mark from
     * `markStepPlanStale` is on the floor and character it was made for, both Auto-path switches are on and a
     * re-path really is coming, so nothing here can outlive the wait it stands for.
     * @returns {boolean}
     */
    stepHoldActive() {
        const stale = this._stepPlanStale;
        if (!stale) return false;
        if (!config.getSetting('labyrinthAutoPath') || !config.getSetting('labyrinthAutoPathOnReveal')) return false;
        if (stale.floor !== this.currentFloor) return false;
        if (stale.characterId !== (dataManager.getCurrentCharacterId() ?? null)) return false;
        return this.repathPending();
    }

    /** The Next step while held: greyed, pressing it does nothing */
    heldNextStep() {
        return {
            kind: null,
            action: 'none',
            code: 'pathing',
            label: 'Next (pathing…)',
            reason: 'Waiting for the path to finish after the reveal; the route drawn before it is out of date.',
        };
    }

    /**
     * The one kind of step that does not wait for the re-path: a beacon. An armed beacon only needs its room
     * picked (the pick never reads the route), and the drawn Beacons plan, while it is still the current one,
     * carries on with its next beacon. A new plan is not drawn, and a route, shroud, skip or stale step all wait.
     * The skip-beacons option still decides: with it skipping, only an armed beacon goes through.
     * @returns {Object|null} Null when the step stays held
     */
    heldBeaconStep() {
        const mode = findLabyrinthPanel()?.state?.supplyMode;
        const note = ' The route is being redrawn after the reveal; this beacon does not depend on it.';
        if (mode === 'beacon') {
            const armed = this.getStepper().describe('beacon');
            if (armed.action !== 'room') return null;
            return {
                ...armed,
                kind: 'beacon',
                label: `Next ▸ pick ${armed.x + 1},${armed.y + 1}`,
                reason: `${armed.reason}.${note}`,
            };
        }
        if (mode || this.skipDecision().mode === 'skip') return null;
        const exit = this.exitBeaconStep();
        return exit ? { ...exit, reason: `${exit.reason}${note}` } : null;
    }

    /** A reveal changed the floor and a re-path is coming: hold the Next step until it ends */
    markStepPlanStale() {
        const mark = { floor: this.currentFloor, characterId: dataManager.getCurrentCharacterId() ?? null };
        const gaveUp = this._stepHoldExpired;
        // A wait that already timed out stays given up until its re-path really ends
        if (gaveUp && gaveUp.floor === mark.floor && gaveUp.characterId === mark.characterId) return;
        const prior = this._stepPlanStale;
        const sameWait = prior && prior.floor === mark.floor && prior.characterId === mark.characterId;
        this._stepPlanStale = mark;
        // A wait that somehow never ends gives the buttons back rather than leaving them held. A later reveal
        // or a rescheduled path joins the same wait: the limit counts from the first mark, never restarts
        if (!sameWait || !this._stepHoldTimer) {
            if (this._stepHoldTimer) clearTimeout(this._stepHoldTimer);
            this._stepHoldTimer = setTimeout(() => {
                this._stepHoldTimer = null;
                this._stepHoldExpired = this._stepPlanStale;
                this._stepPlanStale = null;
                this.refreshStepButtons();
            }, STEP_HOLD_MAX_MS);
        }
        this.refreshStepButtons();
    }

    /** Drop the mark when nothing is coming to clear it (re-path done, withdrawn, failed, floor or switch changed) */
    settleStepHold() {
        if (this._stepHoldExpired && !this.repathPending()) this._stepHoldExpired = null;
        if (!this._stepPlanStale || this.stepHoldActive()) return;
        this.clearStepHold();
        this.refreshStepButtons();
    }

    /** Forget the mark and its time limit without repainting */
    clearStepHold() {
        this._stepPlanStale = null;
        this._stepHoldExpired = null;
        if (this._stepHoldTimer) clearTimeout(this._stepHoldTimer);
        this._stepHoldTimer = null;
    }

    /** Whether the "skip beacons when a floor usually needs few shrouds" option is on */
    skipOptionOn() {
        // Next only exists with the step buttons; without them Path must not change either
        return (
            !!config.getSetting('labyrinthPathStepper') &&
            config.getSettingValue('labyrinthSkipBeacons', false) === true
        );
    }

    /** Forget the verdict latched for the floor; the next reading decides again (and relatches if it must) */
    resetSkipLatch() {
        this._skipLatch = null;
    }

    /** The shroud limit N of the skip-beacons option, whole, 0-10 */
    skipMax() {
        const n = Math.floor(Number(config.getSettingValue('labyrinthSkipBeaconsMax', SKIP_BEACONS_MAX_DEFAULT)));
        return Number.isFinite(n) ? Math.min(10, Math.max(0, n)) : SKIP_BEACONS_MAX_DEFAULT;
    }

    /**
     * How a "?" room is costed by Path: the toolbar's choice, else the setting. The skip-beacons option may
     * override a "shroud" choice for one drawing (never the saved setting); see `skipDecision`.
     * @returns {string}
     */
    playerUnknownMode() {
        const select = document.querySelector(`.${TILE_CONTROLS_CLASS}-path-unknown`);
        return select?.value || config.getSettingValue('labyrinthPathUnknownMode', 'shroud');
    }

    /**
     * Read the run ledger for the skip-beacons history, once per character and run. A result that arrives after
     * the character or run changed is dropped. Never writes.
     * @param {*} characterId - Captured before the read
     * @param {string} run - The run stamp captured before the read
     */
    loadSkipHistory(characterId, run) {
        const pending = this._skipHistoryLoading;
        if (pending && pending.characterId === characterId && pending.run === run) return;
        this._skipHistoryLoading = { characterId, run };
        const teardownGen = this._teardownGen || 0;
        void readScopedChecked('labyrinthRunLedger', 'labyrinth')
            .catch(() => ({ ok: false, value: null }))
            .then((read) => {
                const runs = read?.ok ? (Array.isArray(read.value) ? read.value : []) : null;
                if (this._skipHistoryLoading?.characterId === characterId && this._skipHistoryLoading.run === run) {
                    this._skipHistoryLoading = null;
                }
                // Torn down while the read was out: the redraw would build a stepper (and an armed-supply poll)
                // that nothing disposes
                if ((this._teardownGen || 0) !== teardownGen) return;
                if ((dataManager.getCurrentCharacterId() ?? null) !== characterId) return;
                const now = labyrinthRunStamp(findLabyrinthPanel()?.props?.characterLabyrinth?.startedAt);
                if (now !== run) return;
                // A read that failed is "could not be read", never an empty history; the next press tries once more
                this._skipHistory = runs ? { characterId, run, runs } : null;
                this._skipHistoryFailed = runs ? null : { characterId, run };
                this.applyBeaconUsual({ replan: true });
                this.refreshStepButtons();
            });
    }

    /**
     * Whether Next skips the lighting beacons on this floor, and why (see labyrinth-skip-beacons.js for the
     * rules). A verdict that goes back to beacons is kept for the floor of this run, so Next cannot flip between
     * presses. Option off: `{ mode: 'off' }` and nothing is read.
     * @returns {{mode: 'off'|'skip'|'beacons'|'pending', latch?: boolean, code?: string, text?: string}}
     */
    skipDecision() {
        if (!this.skipOptionOn()) return { mode: 'off' };
        const lab = findLabyrinthPanel()?.props?.characterLabyrinth;
        const floor = Math.floor(Number(lab?.currentFloor) || 0);
        const run = labyrinthRunStamp(lab?.startedAt);
        if (!lab || floor < 1 || !run) return { mode: 'off' };
        const characterId = dataManager.getCurrentCharacterId() ?? null;
        const latched = this._skipLatch;
        if (latched && latched.characterId === characterId && latched.run === run && latched.floor === floor) {
            return latched.verdict;
        }
        const history = this._skipHistory;
        const known = history && history.characterId === characterId && history.run === run;
        const failed = this._skipHistoryFailed;
        const readFailed = !known && !!failed && failed.characterId === characterId && failed.run === run;
        if (!known && !readFailed) this.loadSkipHistory(characterId, run);
        const live = getLiveFloor();
        const mine = live && live.characterId === characterId && live.runKey === run && live.floor === floor;
        const supplies = this.getSupplyCounts();
        const verdict = judgeSkip({
            max: this.skipMax(),
            floor,
            runs: known ? history.runs : null,
            live: mine ? live : null,
            held: supplies.known && Number.isFinite(supplies.shroud) ? supplies.shroud : null,
            ledgerOn: !!config.getSetting('labyrinthRunLedger'),
            recording: isLedgerRecording(),
            readFailed,
        });
        if (verdict.latch) this._skipLatch = { characterId, run, floor, verdict };
        return verdict;
    }

    /**
     * Go back to beacons for the rest of this floor of this run, for a reason only the route knows (the next
     * room is hidden and nothing can reveal it, the next shroud would pass the limit).
     * @param {string} code
     * @param {string} text - The hover line
     */
    latchSkipFallback(code, text) {
        const lab = findLabyrinthPanel()?.props?.characterLabyrinth;
        this._skipLatch = {
            characterId: dataManager.getCurrentCharacterId() ?? null,
            run: labyrinthRunStamp(lab?.startedAt),
            floor: Math.floor(Number(lab?.currentFloor) || 0),
            verdict: { mode: 'beacons', latch: true, code, text },
        };
    }

    /**
     * The step while the route in hand was drawn for the other posture: with skip on, hidden rooms are costed as
     * clearable instead of as shrouds (only when the player's "?" choice is Shroud), and back again after a
     * fallback. Pressing it draws the route again.
     * @param {boolean} skipping
     * @returns {Object|null}
     */
    skipPlanStaleStep(skipping) {
        const plan = this._shroudStepPlan;
        if (!plan || this.playerUnknownMode() !== 'shroud' || !!plan.drawnForSkip === skipping) return null;
        // No map or another floor: the stepper's own "draw it again" answers
        const lab = findLabyrinthPanel()?.props?.characterLabyrinth;
        if (!lab?.roomData?.length || plan.floor !== lab.currentFloor) return null;
        return {
            kind: null,
            action: 'none',
            code: 'stale',
            label: 'Next ▸ path',
            reason: skipping
                ? 'The route is drawn again first, counting rooms you have not seen as clearable.'
                : 'The route is drawn again first, with your unrevealed-room setting.',
        };
    }

    /**
     * Skip mode's checks on the route's next room, before it is queued or shrouded.
     * @param {Object} r - The stepper's route step
     * @param {function(Object): string} at - "x,y" of a step
     * @returns {Object|null} A step to show instead, or null to carry on as normal
     */
    skipRouteStep(r, at) {
        const lab = findLabyrinthPanel()?.props?.characterLabyrinth;
        const plan = this._shroudStepPlan;
        // A run that has ended keeps its panel with an empty grid: nothing to judge, nothing to latch
        if (!lab?.roomData?.length || !plan || !Number.isInteger(r.idx)) return null;
        // The exit is known without being seen, so there is nothing to wait for and nothing a beacon could tell:
        // whether it can be queued is the game's own answer, as it is without the option
        const hidden = r.idx !== plan.exit && !isRoomRevealed(lab.roomData[r.y]?.[r.x]);
        const named = at(r);
        if (r.code === 'shroud-first') {
            if (hidden) {
                this.latchSkipFallback(
                    'hidden',
                    `Back to beacons: room ${named} needs a shroud but is not revealed, so a beacon has to reveal it.`
                );
                return this.describeNextStepBase();
            }
            const used = getLiveFloor()?.shrouds ?? 0;
            if (used >= this.skipMax()) {
                this.latchSkipFallback(
                    'count',
                    `Back to beacons: this floor has used ${used} shroud${used === 1 ? '' : 's'}, your limit, ` +
                        `and room ${named} needs another.`
                );
                return this.describeNextStepBase();
            }
            return null;
        }
        if (!['path', 'not-pathable', 'cap'].includes(r.code) && r.action !== 'path') return null;
        if (hidden) {
            // Nothing queued and nothing running means nothing will clear and reveal it: a beacon is the way
            const queued = (parseGamePath(lab.pathData) || []).some((q) => !lab.roomData?.[q.y]?.[q.x]?.isCleared);
            if (queued || isLabyrinthFightActive()) {
                return {
                    ...r,
                    kind: null,
                    action: 'none',
                    code: 'wait-reveal',
                    label: `Next ▸ wait for ${named}`,
                    reason:
                        `Room ${named} is not revealed yet. It is revealed once the room before it is cleared. ` +
                        "Press the game's Start if the run is standing still.",
                };
            }
            this.latchSkipFallback(
                'stuck',
                `Back to beacons: room ${named} is not revealed and no cleared room is left to reveal it.`
            );
            return this.describeNextStepBase();
        }
        if (plan.unknownIdx?.has(r.idx)) {
            // Revealed since the route was drawn: it was costed as clearable without being seen, so the route is
            // drawn again before the room is queued (it may be below the clear threshold)
            return {
                ...r,
                kind: null,
                action: 'none',
                code: 'stale',
                label: 'Next ▸ path',
                reason: `Room ${named} was not revealed when the route was drawn; the route is drawn again now it is.`,
            };
        }
        return null;
    }

    /**
     * The Next step, with the skip-beacons verdict in front of its hover when the option is on.
     * @returns {Object}
     */
    describeNextStep() {
        const step = this.describeNextStepBase();
        const skip = this.skipDecision();
        if (skip.mode === 'off' || !skip.text || typeof step?.reason !== 'string') return step;
        return { ...step, reason: `${skip.text} ${step.reason}` };
    }

    /**
     * The one step the Next button carries out: the underlying step plus the `kind` to press ('route', 'shroud'
     * or 'beacon'; null when nothing can be pressed) and its own `label`. A supply already armed finishes first.
     * @returns {Object}
     */
    describeNextStepBase() {
        if (this.stepHoldActive()) return this.heldBeaconStep() || this.heldNextStep();
        const stepper = this.getStepper();
        const at = (step) => `${step.x + 1},${step.y + 1}`;
        const mode = findLabyrinthPanel()?.state?.supplyMode;
        if (mode === 'shroud') {
            // Only the route's own next room is picked with an armed shroud (the route names it while a supply is
            // armed). A shroud armed with the game's own Use button for another room is the player's to finish:
            // Next says to use or cancel it rather than spend it on a room the route does not take next.
            const r = stepper.describe('route');
            if (Number.isInteger(r.idx)) {
                const only = { onlyIdx: r.idx };
                const armed = stepper.describe('shroud', only);
                if (armed.action === 'room') {
                    return { ...armed, kind: 'shroud', pressOptions: only, label: `Next ▸ pick ${at(armed)}` };
                }
            }
        } else if (mode === 'beacon') {
            // Beacon rooms are not route rooms: the Beacons plan's own order (exit beacons, the one revealing a
            // hidden shroud room) is the order Next places them in
            const armed = stepper.describe(mode);
            if (armed.action === 'room') return { ...armed, kind: mode, label: `Next ▸ pick ${at(armed)}` };
        }
        // Skip beacons (the option, off by default): walk and let the rooms reveal as they clear
        const skipping = this.skipDecision().mode === 'skip';
        if (skipping || this._shroudStepPlan?.drawnForSkip) {
            const stale = this.skipPlanStaleStep(skipping);
            if (stale) return stale;
        }
        // Light the way to the exit before rooms are queued: place the Beacons plan's "now" beacons first
        const exit = skipping ? null : this.exitBeaconStep();
        if (exit) return exit;
        const r = stepper.describe('route');
        if (skipping) {
            const held = this.skipRouteStep(r, at);
            if (held) return held;
        }
        if (r.action === 'path') return this.withDescentHint({ ...r, kind: 'route', label: `Next ▸ queue ${at(r)}` });
        if (r.code === 'shroud-first') {
            // Only the route's own next room is shrouded: a later planned shroud is never taken ahead of it, or a
            // reveal that changes the route would leave that shroud spent on a room the new route skips
            const only = { onlyIdx: r.idx };
            const s = stepper.describe('shroud', only);
            if (s.action !== 'none')
                return this.withDescentHint({
                    ...s,
                    kind: 'shroud',
                    pressOptions: only,
                    label: `Next ▸ shroud ${at(s)}`,
                });
            const b = stepper.describe('beacon');
            if (b.action !== 'none' && Number.isInteger(b.forShroud)) {
                return this.withDescentHint({ ...b, kind: 'beacon', label: `Next ▸ beacon ${at(b)}` });
            }
            const lab = findLabyrinthPanel()?.props?.characterLabyrinth;
            if (lab?.roomData && Number.isInteger(r.x) && !isRoomRevealed(lab.roomData[r.y]?.[r.x])) {
                return {
                    ...r,
                    kind: null,
                    action: 'none',
                    code: 'wait-reveal',
                    label: `Next ▸ wait for ${at(r)}`,
                    reason:
                        `Room ${at(r)} needs a shroud but is not revealed yet. It is revealed once the room before it ` +
                        'is cleared, then Next shrouds it.',
                };
            }
            return { ...r, kind: null, action: 'none', label: 'Next ▸ blocked', reason: s.reason };
        }
        // Nothing further for Next to queue and the exit is cleared: the floor is done, offer the descent. A route
        // still queued, blocked or full keeps its own label (there is something left to do).
        if (['done', 'nothing-needed'].includes(r.code)) {
            const descent = this.descentStep();
            if (descent) return descent;
        }
        let none = { ...r, kind: null, label: String(r.label ?? '').replace(/^Route ▸/, 'Next ▸') };
        if (['no-plan', 'stale'].includes(r.code)) {
            // Chests first: with no usable plan the chests were never worked out, so the descent is offered only
            // when the game says none are left; otherwise Path comes first and the hover names the early way down
            const lab = findLabyrinthPanel()?.props?.characterLabyrinth;
            if (lab?.remainingTreasureRooms === 0) {
                const descent = this.descentStep();
                if (descent) return descent;
            }
            // Next draws the route itself, so the hover says so rather than sending the player to Path
            none.reason = String(none.reason ?? '')
                .replace('Press Path first to draw a route', 'Press to draw the route first')
                .replace('press Path again', 'press to draw it again');
            none = this.withDescentHint(none);
        }
        return none;
    }

    /**
     * The live labyrinth state when the floor's exit is cleared and the game is showing its Next Floor tile, else
     * null. The exit is the bottom-right cell; once entered the game blanks its roomType, so it is told by
     * position and `isCleared`. With the game's own full automation on the tile may never be drawn: then no
     * descent is offered (Next follows what is on screen).
     * @returns {{ lab: Object, size: number }|null}
     */
    clearedExitView() {
        const panel = findLabyrinthPanel();
        const lab = panel?.props?.characterLabyrinth;
        if (!lab?.roomData || lab.isActive === false) return null;
        const size = labyrinthGridSize(lab.currentFloor);
        if (lab.roomData[size - 1]?.[size - 1]?.isCleared !== true) return null;
        if (!findNextFloorTile()) return null;
        return { lab, size, panel };
    }

    /** How many treasure rooms the game says are unvisited, as a sentence; '' when the game did not say */
    treasureLeftLine(lab) {
        const n = Number(lab?.remainingTreasureRooms);
        if (!Number.isInteger(n) || n < 0) return '';
        if (n === 0) return 'No treasure rooms are left on this floor.';
        return `${n} treasure room${n === 1 ? ' is' : 's are'} still unvisited and forfeited if you descend.`;
    }

    /** Add the early-descent note to a step that still has rooms to work, once the exit is cleared */
    withDescentHint(step) {
        const view = this.clearedExitView();
        if (!view) return step;
        return {
            ...step,
            reason: [
                step.reason.replace(/[.!?]?\s*$/, '.'),
                view.lab.remainingTreasureRooms > 0 ? this.treasureLeftLine(view.lab) : '',
                "The game's orange Next Floor tile descends early.",
            ]
                .filter(Boolean)
                .join(' '),
        };
    }

    /**
     * The descent step: the exit is cleared, the game shows its Next Floor tile and nothing is running, queued or
     * armed. Pressing it only opens the game's own confirmation; the player answers it.
     * @returns {Object|null}
     */
    descentStep() {
        const view = this.clearedExitView();
        if (!view) return null;
        const { lab, size, panel } = view;
        // A supply armed, a labyrinth action running or rooms queued in the game's path is still something to do
        if (panel.state?.supplyMode || isLabyrinthFightActive()) return null;
        const queued = parseGamePath(lab.pathData) || [];
        if (queued.some((r) => !lab.roomData?.[r.y]?.[r.x]?.isCleared)) return null;
        const base = {
            kind: 'descend',
            code: 'descend',
            floor: lab.currentFloor,
            x: size - 1,
            y: size - 1,
            label: 'Next ▸ next floor',
        };
        if (this.getStepper().isDescentDialogOpen()) {
            return { ...base, action: 'none', reason: "Answer the game's descent dialog first" };
        }
        return {
            ...base,
            action: 'descend',
            reason: (
                "Press to open the game's own Next Floor confirmation; you answer it, Toollennium never descends for you. " +
                this.treasureLeftLine(lab)
            ).trim(),
        };
    }

    /** Add or remove the Next and Beacon step buttons to match `labyrinthPathStepper`; redraw their labels */
    syncStepButtons() {
        const on = config.getSetting('labyrinthPathStepper');
        // The route and shroud buttons were folded into Next; drop any left from an older build
        document.querySelectorAll('.mwi-labyrinth-step-route, .mwi-labyrinth-step-shroud').forEach((el) => el.remove());
        for (const [kind, anchorClass, color] of [
            ['next', `${TILE_CONTROLS_CLASS}-path-button`, '#2e8b57'],
            ['beacon', `${TILE_CONTROLS_CLASS}-beacon-button`, '#16806a'],
        ]) {
            const cls = `mwi-labyrinth-step-${kind}`;
            const existing = document.querySelector(`.${cls}`);
            const anchor = document.querySelector(`.${anchorClass}`);
            if (!on || !anchor) {
                existing?.remove();
                continue;
            }
            if (existing) continue;
            const btn = document.createElement('button');
            btn.className = cls;
            btn.style.cssText =
                // One fixed width, sized to the longest label ("No beacons planned", 108 px of bold 11 px text):
                // a width that followed the label moved every control to its right between the two presses
                `width:${STEP_BUTTON_WIDTH_PX}px; flex:0 0 auto; box-sizing:border-box; min-height:20px; padding:0 8px; ` +
                `border:0; border-radius:5px; background:${color}; color:#fff; font-size:11px; font-weight:700; ` +
                'line-height:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; text-align:center; ' +
                'cursor:pointer;';
            // The stepper presses the game on its own next task, after this handler has returned
            blockHeldKey(btn);
            btn.addEventListener('click', () => {
                if (this.stepButtonOutOfDate(kind, btn)) return;
                if (kind === 'beacon') {
                    void this.getStepper().press('beacon');
                    return;
                }
                void this.pressNextStep();
            });
            // Pointing at (or tabbing to) the button lights the room its next press acts on
            const point = () => {
                this._stepPointed = { kind, btn };
                this.syncStepTarget();
            };
            const unpoint = () => {
                if (this._stepPointed?.btn === btn) this._stepPointed = null;
                this.syncStepTarget();
            };
            btn.addEventListener('mouseenter', point);
            btn.addEventListener('focus', point);
            btn.addEventListener('mouseleave', unpoint);
            btn.addEventListener('blur', unpoint);
            anchor.after(btn);
        }
        if (!on) {
            this._stepper?.dispose();
            this._stepper = null;
            this._stepShieldOff?.();
            this._stepShieldOff = null;
            this._shroudStepPlan = null;
            this._beaconStepPlan = null;
            this._revealBeaconPlan = null;
            this._exitBeaconsTried = null;
            this._exitStage = null;
            this.clearStepHold();
            this.clearStepTarget();
        } else if (!this._stepShieldOff) {
            this._stepShieldOff = installPointerShield();
        }
        this.refreshStepButtons();
    }

    /** What a step acts on: the kind of step and its room. Arming a supply and picking its room are one target */
    stepTargetKey(step) {
        if (!step || step.action === 'none') return '';
        const room = Number.isInteger(step.x) ? ` ${step.x},${step.y}` : '';
        return `${step.kind || 'beacon'}${room}`;
    }

    /**
     * Whether a step button names one step while its press would now carry out another. Most changes redraw the
     * buttons, but some announce nothing (a supply armed with the game's own Use button), and the press reads
     * the map afresh: a button saying "queue" would have placed a planned beacon. Such a press only redraws it.
     * @param {'next'|'beacon'} button
     * @param {HTMLElement} btn
     * @returns {boolean}
     */
    stepButtonOutOfDate(button, btn) {
        const shown = btn.dataset.stepTarget;
        const step = button === 'next' ? this.describeNextStep() : this.getStepper().describe('beacon');
        const now = this.stepTargetKey(step);
        if (!shown || !now || shown === now) return false;
        this.setTileStatus('The step changed since the button was drawn, press again', true);
        this.refreshStepButtons();
        return true;
    }

    /** Redraw the step buttons once the game has re-rendered its panel with the message just handled */
    refreshStepButtonsSoon() {
        if (this._stepRefreshTimer) clearTimeout(this._stepRefreshTimer);
        this._stepRefreshTimer = setTimeout(() => {
            this._stepRefreshTimer = null;
            this.refreshStepButtons();
        }, STEP_REFRESH_AFTER_UPDATE_MS);
    }

    /** Redraw the step buttons' labels from the live panel */
    refreshStepButtons() {
        if (!config.getSetting('labyrinthPathStepper')) return;
        let armed = null;
        const stepper = this.getStepper();
        const paint = (btn, step, color) => {
            btn.textContent = step.label;
            btn.title = step.reason;
            btn.setAttribute('aria-label', step.reason);
            btn.style.opacity = step.action === 'none' || stepper.isBusy() ? '0.6' : '1';
            btn.style.background = color;
            btn.dataset.stepAction = step.action;
            btn.dataset.stepTarget = this.stepTargetKey(step);
        };
        const nextBtn = document.querySelector('.mwi-labyrinth-step-next');
        if (nextBtn) {
            const step = this.describeNextStep();
            if (step.action === 'room') armed = step.kind;
            paint(nextBtn, step, NEXT_STEP_COLORS[step.kind] || NEXT_STEP_COLORS.none);
            nextBtn.dataset.stepKind = step.kind || '';
        }
        const beaconBtn = document.querySelector('.mwi-labyrinth-step-beacon');
        if (beaconBtn) {
            const step = stepper.describe('beacon');
            if (step.action === 'room') armed = 'beacon';
            paint(beaconBtn, step, '#16806a');
        }
        // A supply armed with no step picking it (a shroud for a room off the route) still leaves Next saying
        // "use or cancel": watch it too, so the game disarming it redraws the buttons
        this.watchArmedStep(armed || findLabyrinthPanel()?.state?.supplyMode || null);
        this.syncStepTarget();
    }

    /**
     * Put the room grid's size stepper in the toolbar's gear panel, or take it out, to match the
     * `labyrinthGridScaleControl` setting. Run when the panel is built and again when the setting changes,
     * because the toolbar is only rebuilt when the map is: a stepper switched back on would otherwise stay
     * missing until then. The grid scale module owns the setting and the zoom and keeps the readout current.
     * @param {Element|null} [panel] - The gear panel; looked up in the page when omitted
     */
    syncGridSizeControl(panel = document.querySelector(`.${TILE_CONTROLS_CLASS}-settings-panel`)) {
        if (!panel) return;
        const existing = panel.querySelector(`.${TILE_CONTROLS_CLASS}-grid-size`);
        if (!config.getSetting('labyrinthGridScaleControl')) {
            existing?.remove();
            return;
        }
        if (existing) return;

        const size = createScaleControl();
        size.classList.add(`${TILE_CONTROLS_CLASS}-grid-size`);
        size.style.fontSize = '11px';
        size.querySelectorAll('button').forEach((b) => {
            b.style.cssText =
                'min-width:22px; height:20px; padding:0 6px; border:0; border-radius:5px; ' +
                'background:rgba(120,134,160,0.85); color:#fff; font-size:12px; font-weight:700; cursor:pointer;';
        });
        // Ahead of the auto-calc toggle, where it was drawn when the toolbar was built
        const autoButton = panel.querySelector(`.${TILE_CONTROLS_CLASS}-auto-toggle`);
        panel.insertBefore(size, autoButton?.parentNode === panel ? autoButton : null);
    }

    /**
     * Open or close the gear's settings panel.
     */
    toggleTileSettings() {
        if (this._tileSettingsOpen) this.closeTileSettings();
        else this.openTileSettings();
    }

    /**
     * Open the gear's panel under its button, kept on screen, and listen for
     * the outside click, Esc, scroll and resize that close or move it.
     */
    openTileSettings() {
        const button = document.querySelector(`.${TILE_CONTROLS_CLASS}-settings-button`);
        const panel = document.querySelector(`.${TILE_CONTROLS_CLASS}-settings-panel`);
        if (!button || !panel) return;
        this.closeTileSettings();
        panel.style.display = 'flex';
        button.setAttribute('aria-expanded', 'true');
        const place = () => {
            const at = button.getBoundingClientRect();
            const width = panel.offsetWidth || 0;
            const gutter = 8;
            const left = Math.max(gutter, Math.min(at.right - width, window.innerWidth - width - gutter));
            panel.style.left = `${Math.round(left)}px`;
            panel.style.top = `${Math.round(at.bottom + 4)}px`;
        };
        place();
        const onPointer = (event) => {
            if (panel.contains(event.target) || button.contains(event.target)) return;
            this.closeTileSettings();
        };
        const onKey = (event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault(); // spent: a panel behind this stays open
            this.closeTileSettings();
            button.focus();
        };
        document.addEventListener('mousedown', onPointer, true);
        document.addEventListener('touchstart', onPointer, true);
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, true);
        this._tileSettingsOpen = () => {
            document.removeEventListener('mousedown', onPointer, true);
            document.removeEventListener('touchstart', onPointer, true);
            document.removeEventListener('keydown', onKey, true);
            window.removeEventListener('resize', place);
            window.removeEventListener('scroll', place, true);
            panel.style.display = 'none';
            button.setAttribute('aria-expanded', 'false');
        };
    }

    /** Close the gear's panel and drop its listeners; a no-op when it is shut */
    closeTileSettings() {
        const close = this._tileSettingsOpen;
        this._tileSettingsOpen = null;
        close?.();
    }

    /**
     * The child of the panel root that holds the game's header row (found by `findEntriesRowHost`): the toolbar
     * goes right before it. Null when there is no header to sit above, and the toolbar sits above the map instead.
     * @param {Element|null} panelRoot
     * @param {Element|null} host
     * @returns {Element|null}
     */
    findHeaderTop(panelRoot, host) {
        if (!panelRoot) return null;
        // The game's charge display (Entries, Max Path, Next Entry) sits inside the Labyrinth tab's content: the
        // toolbar goes right before it, so it shows on that tab only and never above the tab strip
        const display = panelRoot.querySelector('[class*="LabyrinthPanel_chargeDisplay__"]');
        if (display?.parentElement) return display;
        if (!host || host === panelRoot || !panelRoot.contains(host)) return null;
        // Fallback: the topmost ancestor of the header row that is still inside the tab's content
        const tabContent = /LabyrinthPanel_labyrinthTab|TabPanel_|TabsComponent_/;
        let node = host;
        while (
            node.parentElement &&
            node.parentElement !== panelRoot &&
            !tabContent.test(node.parentElement.className)
        ) {
            node = node.parentElement;
        }
        return node.parentElement ? node : null;
    }

    /**
     * The element holding "N / M Entries" over "Max Path": the game's charge-left block, else the lowest element
     * holding both (found by their text). A row that also holds the "Next Entry" readout is not returned, since
     * stacking it would stack that too. Null when it cannot be found.
     * @param {Element} gridParent
     * @returns {Element|null}
     */
    findStackRow(gridParent) {
        const panelRoot = gridParent.closest('[class*="LabyrinthPanel_labyrinthPanel"]');
        if (!panelRoot) return null;
        const byClass = panelRoot.querySelector('[class*="LabyrinthPanel_chargeLeft__"]');
        if (byClass?.parentElement) return /next entry/i.test(byClass.textContent || '') ? null : byClass;
        const own = (node) =>
            Array.from(node.childNodes)
                .filter((c) => c.nodeType === 3)
                .map((c) => c.textContent)
                .join('')
                .trim();
        let entries = null;
        let maxPath = null;
        for (const node of panelRoot.querySelectorAll('div, span')) {
            const text = own(node);
            if (!text || text.length >= 40) continue;
            if (!entries && /entries/i.test(text) && /\d/.test(text)) entries = node;
            if (!maxPath && /max path/i.test(text)) maxPath = node;
        }
        if (!entries || !maxPath) return null;
        let row = entries.contains(maxPath) ? entries : maxPath.contains(entries) ? maxPath : entries.parentElement;
        while (row && row !== panelRoot && !row.contains(maxPath)) row = row.parentElement;
        if (!row || row === panelRoot || row.classList.contains(TILE_CONTROLS_CLASS)) return null;
        if (/next entry/i.test(row.textContent || '')) return null;
        return row;
    }

    /**
     * Pull the map board up into the header's vertical space where it fits beside it. The board is moved up (a
     * negative top margin) as far as the header's top, but never past the bottom of anything of the header that
     * overlaps the board's horizontal span: the stack, the Next Entry readout, the toolbar with its summary line
     * and progress bar. Measured after layout and again on every resize and toolbar change; the margin is put back
     * to what it was on teardown.
     * @param {Element} gridParent - The tile board
     * @param {Element} row - The stack
     * @param {Element|null} header - The header row
     * @param {Element[]} others - The header's other game elements (Next Entry)
     * @returns {function(): void} Puts the board back and stops listening
     */
    attachBoardLift(gridParent, row, header, others) {
        const board = gridParent.closest('[class*="LabyrinthPanel_gridContainer"]') || gridParent.parentElement;
        if (!board || !header || board.contains(header) || header.contains(board)) return () => {};
        const original = board.style.marginTop;
        const update = () => {
            board.style.marginTop = original;
            const bar = document.querySelector(`.${TILE_CONTROLS_CLASS}`);
            if (!bar || !board.isConnected || !header.isConnected) return;
            const top = board.getBoundingClientRect().top;
            const span = gridParent.getBoundingClientRect();
            let floor = header.getBoundingClientRect().top;
            for (const el of [row, bar, ...others]) {
                const r = el.getBoundingClientRect();
                const beside = r.left < span.right && r.right > span.left;
                if (beside) floor = Math.max(floor, r.bottom + BOARD_LIFT_GAP_PX);
            }
            const lift = Math.max(0, Math.floor(top - floor));
            if (lift > 0) board.style.marginTop = `${-lift}px`;
        };
        const panelRoot = gridParent.closest('[class*="LabyrinthPanel_labyrinthPanel"]');
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
        for (const el of [panelRoot, header, row, document.querySelector(`.${TILE_CONTROLS_CLASS}`)]) {
            if (el) observer?.observe(el);
        }
        window.addEventListener('resize', update);
        this._syncBoardLift = update;
        update();
        return () => {
            observer?.disconnect();
            window.removeEventListener('resize', update);
            if (this._syncBoardLift === update) this._syncBoardLift = null;
            board.style.marginTop = original;
        };
    }

    /**
     * Keep "N / M Entries" and "Max Path" one under the other, always, and their header row one row that does not
     * wrap: classes of ours (rules in the style block) on the stack and on its parent. Releases the previous ones
     * first; undone on teardown.
     * @param {Element} gridParent
     */
    stackHeaderRows(gridParent) {
        this._detachTileControlsLayout?.();
        this._detachTileControlsLayout = null;
        this._stackedLayout = null;
        const row = this.findStackRow(gridParent);
        if (!row) return;
        const parent = row.parentElement;
        row.classList.add(HEADER_STACK_CLASS);
        parent?.classList.add(HEADER_ROW_CLASS);
        // Whatever else the game keeps in that row (the Next Entry readout) moves under the stack, by layout only
        const others = Array.from(parent?.children || []).filter(
            (el) => el !== row && !el.classList.contains(TILE_CONTROLS_CLASS)
        );
        others.forEach((el) => el.classList.add(HEADER_NEXT_CLASS));
        const releaseBoard = this.attachBoardLift(gridParent, row, parent, others);
        this._stackedLayout = { gridParent, row, parent, others };
        this._detachTileControlsLayout = () => {
            releaseBoard();
            row.classList.remove(HEADER_STACK_CLASS);
            parent?.classList.remove(HEADER_ROW_CLASS);
            others.forEach((el) => el.classList.remove(HEADER_NEXT_CLASS));
        };
    }

    /**
     * Whether the header is still stacked the way `stackHeaderRows` left it for this board and stack: same board,
     * same stack row and parent, our classes still on them, and every other child of the row still marked. When
     * true there is nothing to redo.
     * @param {Element} gridParent
     * @param {Element} stack - The stack row the toolbar was just placed against
     * @returns {boolean}
     */
    headerRowsStacked(gridParent, stack) {
        const layout = this._stackedLayout;
        if (!layout || !this._detachTileControlsLayout) return false;
        if (layout.gridParent !== gridParent || layout.row !== stack || !stack.isConnected) return false;
        if (stack.parentElement !== layout.parent) return false;
        if (!stack.classList.contains(HEADER_STACK_CLASS)) return false;
        if (!layout.parent?.classList.contains(HEADER_ROW_CLASS)) return false;
        const others = Array.from(layout.parent.children).filter(
            (el) => el !== stack && !el.classList.contains(TILE_CONTROLS_CLASS)
        );
        if (others.length !== layout.others.length) return false;
        return others.every((el, i) => el === layout.others[i] && el.classList.contains(HEADER_NEXT_CLASS));
    }

    /**
     * Find the "N / M Entries · Max Path" info row at the top-left of the
     * labyrinth panel so the control bar can live there like the reference UI
     */
    findEntriesRowHost(gridParent) {
        const panelRoot =
            gridParent.closest('[class*="LabyrinthPanel_labyrinthPanel"]') ||
            gridParent.closest('[class*="LabyrinthPanel"]') ||
            gridParent.parentElement;
        if (!panelRoot) return null;

        // Match the element that directly holds the "Max Path" text. The text may
        // share its element with child elements (e.g. the Upgrade button), so
        // check each element's own text nodes rather than only pure leaf nodes.
        let marker = null;
        for (const node of panelRoot.querySelectorAll('div, span')) {
            let ownText = '';
            for (const child of node.childNodes) {
                if (child.nodeType === 3) ownText += child.textContent;
            }
            ownText = ownText.trim();
            if (ownText && ownText.length < 40 && /max path/i.test(ownText)) {
                marker = node;
                break;
            }
        }
        if (!marker) return null;

        let current = marker;
        for (let depth = 0; depth < 3 && current; depth++) {
            if (window.getComputedStyle(current).display.includes('flex')) {
                return current;
            }
            current = current.parentElement;
        }
        return marker.parentElement;
    }

    /**
     * @param {string} message - Status text
     * @param {boolean} [warn=false] - Color it as a shortfall rather than a
     *   result. A plan you cannot afford is still a plan, so it is shown and
     *   flagged rather than suppressed.
     */
    setTileStatus(message, warn = false) {
        const status = document.querySelector(`.${TILE_CONTROLS_CLASS}-status`);
        if (!status) return;
        status.textContent = message || '';
        status.title = message || '';
        status.style.color = warn ? '#ff8a80' : '';
        this.syncTileStatusRoom();
        this._syncBoardLift?.();
    }

    /**
     * Show or hide the summary line. With text it always shows. Empty, it keeps its line on a desktop while
     * the controls are open, so the first summary does not push the map down; collapsed or on a phone it
     * takes no room.
     */
    syncTileStatusRoom() {
        const status = document.querySelector(`.${TILE_CONTROLS_CLASS}-status`);
        if (!status) return;
        const reserve = status.dataset.reserve === '1' && !this._tileControlsCollapsed;
        status.style.display = status.textContent || reserve ? '' : 'none';
    }

    setTileProgress(ratio) {
        const bar = document.querySelector(`.${TILE_CONTROLS_CLASS}-bar`);
        if (bar) bar.style.width = `${Math.min(100, Math.max(0, ratio * 100)).toFixed(1)}%`;
    }

    /**
     * Whether manual floor calculations ignore the fight ceiling and run to the
     * precision target (bounded by the backstop in labyrinth-sim-cache).
     * @returns {boolean}
     */
    tileCalcUncapped() {
        return this.getSimCapsUncapped();
    }

    /**
     * The single calculate button's whole state, in one place: whether it is on
     * screen at all (auto-calc hides it), what it says, and whether pressing it
     * starts or stops a run. Called from every path that can change any of
     * those — a re-render, the auto-calc toggle, the collapse toggle, and the
     * start/end of a calculation — so the three can never disagree.
     * @param {number|null} [progress] - Rooms done so far, for the running label
     * @param {number|null} [total] - Rooms in this run
     */
    syncTileCalcButton(progress = null, total = null) {
        const btn = document.querySelector(`.${TILE_CONTROLS_CLASS}-button`);
        if (!btn) return;
        const running = !!this.tileCalcRunning;
        // With auto-calc on there is nothing for a manual press to add, and a
        // cancelled auto pass would just be re-triggered by the next re-render
        // Hidden, not removed: the button comes and goes with every auto run, and its room stays so nothing moves
        btn.style.visibility = config.getSetting('labyrinthAutoCalcTiles') && !running ? 'hidden' : '';
        btn.disabled = false;
        btn.style.opacity = '1';
        if (running) {
            const hint = total > 0 ? ` ${Math.min(progress ?? 0, total)}/${total}` : '';
            btn.textContent = `Cancel${hint}`;
            btn.title = 'Stop this calculation. Rooms already simulated keep their results.';
            btn.style.background = '#c25151';
            return;
        }
        btn.textContent = this._tileControlsCollapsed ? 'C' : 'Calc';
        btn.title = 'Calculate this floor now';
        btn.style.background = '#3a88ff';
    }

    /**
     * Stop the floor calculation in progress: the fight in flight and the rooms
     * still queued behind it. Badges already drawn stay, and so does every
     * cached sim — cancelling gives up the rest of the work, not the work done.
     */
    cancelTileCalculation() {
        if (!this.tileCalcRunning) return;
        this.cancelRunningSims();
        // A cancel withdraws an automatic re-path waiting on this calculation too
        this.cancelAutoPath();
        this.setTileStatus('Cancelled');
        this.syncTileCalcButton();
    }

    /**
     * How many tile sims one pass runs at once: the sim worker cap, never below one.
     * @private
     * @returns {number}
     */
    _tileSimConcurrency() {
        const workers = Math.floor(Number(getMaxWorkers()));
        return Number.isFinite(workers) && workers > 1 ? workers : 1;
    }

    /**
     * Compute and overlay clear chances on every calculable tile of the run grid
     */
    async runTileCalculation(options = {}) {
        const auto = options.auto === true;
        // Lift the sim's fight and time ceilings for this run, so slow rooms
        // reach precision. Explicit for a caller that asks (Recompute); for a
        // manual press it is the strip's own Uncapped toggle. Never for an auto
        // pass — those fire off DOM re-renders and must stay bounded.
        const uncapped = options.uncapped === true || (!auto && this.tileCalcUncapped());
        if (this.tileCalcRunning) {
            // An auto trigger that lands mid-pass (a beacon or a delta revealing
            // rooms while sims are awaited) used to vanish here, and the pass in
            // flight only covers the rooms it gathered at its start. Remember it
            // so the pass hands over to one more auto run when it settles.
            if (auto) this._autoCalcDeferred = true;
            return;
        }
        // A pass that finds nothing to calculate still settles a path queued
        // while it was pending, or the wait would never be released
        const settledIdle = () => {
            if (!this._pathQueued || this.autoTileTimer) return;
            const withdrawn = this.revealQueueWithdrawn();
            this._pathQueued = false;
            this._pathQueuedAuto = false;
            this.setPathButtonRunning(false);
            if (!withdrawn) this.runPathCalculation();
        };
        if (!this.roomData) {
            if (!auto) this.setTileStatus('No labyrinth data');
            settledIdle();
            return;
        }

        // Auto runs fire off the room-cell DOM observer, which our own badge
        // draws — and the game's periodic re-renders of the grid — keep tripping.
        // When nothing that changes a result has changed since the last settled
        // calc, don't re-sim and don't run the bar; just restore any badges a
        // re-render wiped, from cache. That's what stops the progress bar filling
        // and refilling on a fully revealed, static floor.
        const fingerprint = this._tileCalcFingerprint();
        if (auto && fingerprint && fingerprint === this._autoCalcFingerprint) {
            this.restoreTileBadgesFromCache();
            settledIdle();
            return;
        }

        const rows = this.roomData;
        const flatRooms = rows.flat();
        // The live grid's own width is authoritative; the official
        // MIN(3 + Floor, 8) covers roomData arriving already flattened
        const cols = Array.isArray(rows[0]) ? rows[0].length : labyrinthGridSize(this.currentFloor);
        const cells = this.findRoomGridCells(flatRooms.length);
        if (!cols || cells.length !== flatRooms.length) {
            if (!auto) this.setTileStatus('Grid not found');
            settledIdle();
            // The map is not on screen: its pass has nothing to draw on, and the odds are still worth having
            if (auto) this.runHiddenSims();
            return;
        }

        if (!this.calculatedTileKeys) {
            this.calculatedTileKeys = new Set();
        }
        // What each calculated tile was calculated FROM. A tile counts as done
        // only while its own inputs (see _tileInputsReader) are the ones it
        // was judged under: a settled room
        // would otherwise keep its old badge through a gear or precision change
        // that the floor fingerprint correctly let a new pass run for.
        if (!this._calculatedTileInputs) {
            this._calculatedTileInputs = new Map();
        }
        const tileInputs = this._tileInputsReader();
        // A combat tile also records the ceiling it was simmed under. An
        // uncapped result answers a capped request too (the cache serves it the
        // same way, see peekCombatClear), so a manual uncapped pass is not
        // undone by the next capped auto pass, and the two never alternate.
        const passCap = this._tileSimCap(uncapped);
        const markCalculated = (target) => {
            this.calculatedTileKeys.add(target.tileKey);
            this._calculatedTileInputs.set(target.tileKey, {
                inputs: target.inputs,
                cap: target.room.skillHrid ? '' : passCap,
            });
        };
        const stillCurrent = (tileKey, room, inputs) => {
            const recorded = this._calculatedTileInputs.get(tileKey);
            if (!recorded || recorded.inputs !== inputs) return false;
            if (room.skillHrid) return true;
            return recorded.cap === passCap || recorded.cap === 'uncapped';
        };
        if (!this._tileResults) {
            this._tileResults = new Map();
        }
        // Manual runs recalculate everything; auto runs only touch new tiles
        if (!auto) {
            this.calculatedTileKeys.clear();
            this._calculatedTileInputs.clear();
            this._tileResults.clear();
            this.autoTileRetryCount = 0;
            document.querySelectorAll(`.${TILE_BADGE_CLASS}`).forEach((el) => this.removeTileBadge(el));
        }

        // Gather targets first so the progress bar has a stable total
        const skillingTargets = [];
        const combatTargets = [];
        // The bar's denominator is every calculable room on the floor and its
        // numerator starts at the rooms that need no sim (badged already, worked
        // out arithmetically, or cached), so it neither restarts from zero for
        // each pass nor jumps when a run of cache hits comes back at once.
        let eligible = 0;
        let doneUpFront = 0;
        for (let i = 0; i < flatRooms.length; i++) {
            const room = flatRooms[i];
            const cell = cells[i];
            if (!room || !cell || room.isCleared) continue;
            // A treasure (chest) room is directly openable — no fight, no
            // gathering. The room object can still carry a leftover
            // `monsterHrid`/`skillHrid` from the game (the same reason
            // combat-battle-counter.js and labyrinth-tracker.js key off
            // `roomType` instead of trusting those fields' mere presence),
            // so without this gate a chest tile got simmed and badged like
            // a monster room.
            if (String(room.roomType || '').endsWith('/treasure')) continue;

            const roomLevel = Math.max(0, Math.floor(Number(room.recommendedLevel) || 0));
            if (roomLevel <= 0) continue;

            const tileKey = `${i % cols},${Math.floor(i / cols)}`;
            if (!room.skillHrid && !room.monsterHrid) continue;
            eligible++;
            const inputs = tileInputs(room, roomLevel);
            if (auto && this.calculatedTileKeys.has(tileKey) && stillCurrent(tileKey, room, inputs)) {
                if (cell.querySelector(`.${TILE_BADGE_CLASS}`)) {
                    doneUpFront++;
                    continue;
                }
                // Settled by an earlier pass and wiped by a re-render: redraw it
                // from that pass rather than sim it again. This is what keeps a
                // settled 0% room from being re-simmed while passes still run for
                // some other room whose inputs were not ready.
                const settled = this._tileResults.get(tileKey);
                if (settled) {
                    this.appendTileBadge(cell, settled);
                    doneUpFront++;
                    continue;
                }
            }

            if (room.skillHrid) {
                skillingTargets.push({ room, cell, roomLevel, tileKey, inputs });
                // Worked out arithmetically in one burst, so never a step of the bar
                doneUpFront++;
            } else {
                const hit = this.peekCombatClear(room.monsterHrid, roomLevel, { uncapped });
                // Served from the cache, so finished before the first sim starts
                const cached = !!hit;
                combatTargets.push({ room, cell, roomLevel, tileKey, cached, inputs });
                if (cached) doneUpFront++;
            }
        }

        const total = skillingTargets.length + combatTargets.length;
        if (!total) {
            // Nothing left to run because every calculable room is already
            // badged and current (a pass still in flight returned at the top, and
            // a room that is unready or needs a retry becomes a target): that is
            // a settled floor. Record the fingerprint, or a changed setting the
            // results still satisfy (the hours ceiling after an uncapped pass)
            // repeats this whole scan on every repaint instead of the fast restore.
            if (auto && eligible > 0 && doneUpFront === eligible) this._autoCalcFingerprint = fingerprint;
            if (!auto) this.setTileStatus('No calculable tiles');
            settledIdle();
            return;
        }

        this.tileCalcRunning = true;
        const batch = this.beginSimBatch();
        const epoch = this.simEpoch();
        const tileGen = this._tileGen || 0;
        // Torn down (`disable()` epoch) or superseded by a floor change
        const epochGone = () => this.simEpoch() !== epoch;
        const floorGone = () => (this._tileGen || 0) !== tileGen;
        this.syncTileCalcButton(0, total);
        this.setTileStatus('');
        let completed = 0;
        let cancelled = false;
        // An auto pass that schedules a retry is not settled: a queued path waits for the retry
        let retryScheduled = false;
        let simmed = 0;
        let sawDisconnected = false;
        const barFraction = (failed = 0) => Math.min(1, Math.max(0, (doneUpFront + simmed - failed) / eligible));
        this.setTileProgress(barFraction());

        try {
            for (const target of skillingTargets) {
                const result = this.computeSkillingRoomClear(target.room.skillHrid, target.roomLevel);
                if (result) {
                    this.appendTileBadge(target.cell, result);
                    markCalculated(target);
                    this._tileResults.set(target.tileKey, result);
                }
                completed++;
            }

            let combatRetryNeeded = 0;
            // Rooms this pass could not judge at all (sim inputs not ready, or
            // the cell went away), apart from the genuine 0% rooms it did judge.
            // Only judged rooms may settle: readiness is not in the fingerprint,
            // so settling over an unjudged room left it unbadged until a manual
            // Calculate.
            let unjudged = 0;
            const judgedKeys = [];
            // Drawn once a room is judged, net of every room left for a retry: a
            // failed last room otherwise touched 100% and dropped back when the
            // retry was scheduled
            const step = () => this.setTileProgress(barFraction(combatRetryNeeded));
            // The rooms to sim, one entry per monster at a level: two rooms of the same
            // fight share one sim (the second used to be a cache hit behind the first),
            // and running them at once would sim it twice
            const groups = new Map();
            for (const target of combatTargets) {
                const key = `${target.room.monsterHrid}:${target.roomLevel}`;
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(target);
            }
            const queue = [...groups.values()];
            let nextGroup = 0;
            const settle = (target, result) => {
                completed++;
                // A cached room was counted done up front; only a sim advances the bar
                if (!target.cached) simmed++;
                this.syncTileCalcButton(completed, total);

                if (!result || result.failed) {
                    // Sim inputs not ready (e.g. loadout snapshots still loading) —
                    // leave the tile unbadged and unmarked so a retry picks it up
                    combatRetryNeeded++;
                    unjudged++;
                    step();
                    return;
                }
                if (!target.cell.isConnected) {
                    // The game repainted the grid under the pass. Keep the result
                    // so the restore below paints it onto the fresh cell instead
                    // of leaving the tile bare under a "settled" fingerprint.
                    this._tileResults.set(target.tileKey, result);
                    // Judged: settled under the inputs it was simmed with, so
                    // the restore's repaint is not mistaken for a stale tile
                    markCalculated(target);
                    sawDisconnected = true;
                    step();
                    return;
                }

                this.appendTileBadge(target.cell, result);
                this._tileResults.set(target.tileKey, result);
                judgedKeys.push(target);
                markCalculated(target);
                step();
            };
            // Up to the sim worker cap at once. Each sim has its own worker and labyrinth
            // sims never preempt each other (see runLabyrinthSimulation), so they overlap
            // safely; results are applied as they land, each one re-checking that the pass
            // is still wanted, so a cancel or a floor change writes nothing afterwards.
            const runLane = async () => {
                while (!cancelled) {
                    // Between rooms as well as during one: cancelling an uncapped
                    // batch has to stop the queue, not just the fights in flight
                    if (this.simCancelled(batch) || epochGone() || floorGone()) {
                        cancelled = true;
                        return;
                    }
                    const group = queue[nextGroup++];
                    if (!group) return;
                    const result = await this.computeCombatClear(group[0].room.monsterHrid, group[0].roomLevel, {
                        uncapped,
                    });
                    if (cancelled || result?.cancelled || this.simCancelled(batch) || epochGone() || floorGone()) {
                        cancelled = true;
                        return;
                    }
                    for (const target of group) settle(target, result);
                }
            };
            const lanes = Math.max(1, Math.min(this._tileSimConcurrency(), queue.length));
            const outcomes = await Promise.allSettled(Array.from({ length: lanes }, runLane));
            const crashed = outcomes.find((outcome) => outcome.status === 'rejected');
            if (crashed) {
                // Stop the other lanes writing under a pass that is about to report failure
                cancelled = true;
                throw crashed.reason;
            }

            if (sawDisconnected && !cancelled && !epochGone() && !floorGone()) this.restoreTileBadgesFromCache();

            if (cancelled) {
                // Torn down rather than stopped: the status line and the
                // fingerprint belong to a character already switched away from
                if (epochGone() || floorGone()) return;
                // A partial pass is not a settled one: leave the fingerprint
                // unset so the rooms that never ran are picked up next time,
                // and leave every badge already drawn exactly where it is.
                this._autoCalcFingerprint = null;
                // Net of the rooms that failed before the cancel, as every step was
                this.setTileProgress(barFraction(combatRetryNeeded));
                this.setTileStatus('Cancelled');
                return;
            }

            const retrying = auto && combatRetryNeeded > 0 && (this.autoTileRetryCount || 0) < 3;
            // A retry picks up the rooms that failed, so the bar rests short of
            // full for them instead of filling and then dropping when it starts
            this.setTileProgress(retrying ? barFraction(combatRetryNeeded) : 1);

            if (retrying) {
                retryScheduled = true;
                this.autoTileRetryCount = (this.autoTileRetryCount || 0) + 1;
                // Not settled — leave the fingerprint unset so the retry, and any
                // later auto pass, still run rather than being gated out.
                this._autoCalcFingerprint = null;
                if (this.autoTileTimer) clearTimeout(this.autoTileTimer);
                this.autoTileTimer = setTimeout(() => {
                    this.autoTileTimer = null;
                    this.runTileCalculation({ auto: true });
                }, 2500);
            } else if (combatRetryNeeded === 0 || auto) {
                // Retries spent (or none needed). A genuine 0% (cached like any
                // result, see computeCombatClear) is settled here: its tile is marked
                // calculated so no later auto pass sims it again. Without this a
                // floor holding a single 0% room re-simmed it, and refilled the
                // bar, on every grid re-render and every labyrinth_updated for as
                // long as the floor map was open.
                this.autoTileRetryCount = 0;
                for (const target of judgedKeys) markCalculated(target);
                // The floor as a whole settles only if every room was judged. A
                // room whose sim could not run leaves the fingerprint unset, so a
                // later trigger (once the loadouts have loaded, say) tries it
                // again, and skips the rooms settled above. A changed room, gear,
                // loadout or precision changes the fingerprint and runs a fresh
                // pass; a manual Calculate always re-sims everything.
                this._autoCalcFingerprint = unjudged === 0 ? fingerprint : null;
            }
        } catch (error) {
            console.error('[LabyrinthClearRate] Tile calculation failed:', error);
            this.setTileStatus('Failed');
        } finally {
            // A pass the feature was torn down under owns neither the flag nor
            // the button: `disable()` cleared the first, and the second belongs
            // to whatever floor is on screen now.
            if (floorGone() && !epochGone()) {
                // The floor change already handed back the flag and button, and
                // a newer pass may own them now
            } else if (!epochGone()) {
                this.tileCalcRunning = false;
                this.syncTileCalcButton();
                refreshRoomDistribution();
                // Cleared before it runs, so a calculation the path itself
                // triggers cannot queue it again. Cancelling the calculation
                // withdraws the wait too: the rooms it skipped are unjudged.
                // A pass that scheduled a retry keeps the wait: pathing now would
                // judge the rooms the retry is about to settle on assumptions.
                // A deferred auto trigger (rooms revealed mid-pass) is a pass about
                // to run, exactly like a scheduled retry, and keeps the wait too.
                // Only a pass that can actually be scheduled holds the wait: with
                // Auto-calc switched off mid-pass nothing would drain a queued Path.
                const deferred = this._autoCalcDeferred && Boolean(config.getSetting('labyrinthAutoCalcTiles'));
                this._autoCalcDeferred = false;
                const followUp = retryScheduled || (deferred && !cancelled);
                const wantsPath = this._pathQueued && !followUp && !this.revealQueueWithdrawn();
                if (!followUp || cancelled) {
                    this._pathQueued = false;
                    this._pathQueuedAuto = false;
                }
                this.setPathButtonRunning(false);
                if (wantsPath && !cancelled) this.runPathCalculation();
                // A retry already scheduled covers the new rooms; a user cancel
                // withdraws the request.
                if (deferred && !retryScheduled && !cancelled) this.scheduleAutoTileCalc();
            } else {
                this._pathQueued = false;
                this._pathQueuedAuto = false;
            }
        }
    }

    /**
     * Compute and highlight the optimal route to the floor exit.
     * Clear chances come from the same per-tile math as the badges; the
     * clearable threshold is its own setting, separate from the skip
     * recommendation target.
     */
    /**
     * The labyrinth state as last seen, whatever told us about it.
     *
     * The live message first, because it is the freshest; then the character
     * data and the client's own React state, which are what a page reloaded
     * mid-run has before any message arrives.
     *
     * @returns {Object|null}
     */
    currentLabyrinthState() {
        return this._labyrinth || dataManager.characterData?.labyrinth || this.getLabyrinthFromReactState();
    }

    /**
     * Torches, shrouds and beacons available right now, read fresh.
     *
     * Which pile that means depends on whether a run is going — see
     * `labyrinth-supplies.js`. Mid-run the bag is stale by construction, so the
     * run's own stock is read from the payload, or failing that off the game's
     * Supplies row; between runs the bag is the right answer and the only one.
     *
     * Never cached: supplies are spent as the run goes, and a plan drawn
     * against the count you had two floors ago is exactly the plan that told
     * the user to spend thirteen shrouds they did not have.
     *
     * @returns {Object} readSupplyCounts shape, plus `label`, `source`, `stale`,
     *   `runActive`, the hrids it was read with, and the raw `inventory`
     *   reading a plan for the *next* run has to be checked against
     */
    getSupplyCounts() {
        try {
            const hrids = resolveSupplyHrids(dataManager.getInitClientData()?.itemDetailMap);
            const labyrinth = this.currentLabyrinthState();
            // The grid being on screen is a run too — the state object can lag a
            // fresh entry, and a lagging flag would send the readout back to the
            // bag for exactly the moments this fix is about. Unless the server
            // has said outright that the run is over, in which case the grid
            // still in hand is the one it just finished and the bag is right
            // again.
            const runActive =
                isLabyrinthRunActive(labyrinth) || (labyrinth?.isActive !== false && Boolean(this.roomData?.length));

            const run = runActive ? readRunSupplyCounts(labyrinth, hrids) : null;
            const dom = runActive && !run?.known ? readSupplyRowCounts(document, hrids) : null;
            // Kept alongside the chosen reading, not just folded into it: a
            // mid-run plan is checked against the run's own stock, but a plan
            // for the *next* run — and the restock hint that names one — has to
            // be checked against the bag regardless of which pile is in view
            const inventory = readSupplyCounts(dataManager.getInventory(), hrids);

            const chosen = chooseSupplyCounts({ runActive, run, dom, inventory });
            if (runActive) return { ...chosen, hrids, inventory, runActive };
            // Between runs only the picked tier, up to the cap, goes in with the next entry
            const character = {
                setting: dataManager.characterData?.characterSetting,
                info: dataManager.characterData?.characterInfo,
            };
            const entry = entrySupplyCounts(inventory, character, hrids);
            return { ...entry, label: chosen.label, stale: false, hrids, inventory: entry, bag: inventory, runActive };
        } catch (error) {
            console.error('[LabyrinthClearRate] Reading labyrinth supplies failed:', error);
            const inventory = readSupplyCounts(null);
            return { ...inventory, label: 'held', hrids: resolveSupplyHrids(null), inventory, runActive: false };
        }
    }

    /**
     * Which tier a restock hint should quote: whichever tier is actually in
     * use, so the hint names something the user would recognise as theirs
     * rather than whatever happens to be cheapest.
     *
     * Tried against the pile in view first — this run's own stock, mid-run,
     * which is the closest thing to "what tier am I using right now" this
     * script can read — then against the bag, which still says something
     * when the run's stock of a kind has hit zero and can no longer name a
     * tier. Null when neither held anything of the kind, which sends the
     * caller back to cheapest-per-use.
     *
     * @param {Object} supplies - getSupplyCounts() result
     * @param {string} kind - 'torch' | 'shroud' | 'beacon'
     * @returns {string|null} Item hrid
     */
    preferredSupplyTier(supplies, kind) {
        return (
            supplies.picked?.[kind] ||
            bestOwnedTier(supplies, kind, supplies.hrids) ||
            bestOwnedTier(supplies.inventory, kind, supplies.hrids) ||
            null
        );
    }

    /**
     * What the entry-screen picks change about a count between runs: none picked, or a pick that could not be
     * read, leaving every tier added together.
     * @param {Object} supplies - getSupplyCounts() result
     * @param {string[]} kinds - The kinds the line in hand relies on
     * @returns {string} '' or e.g. 'shroud: none picked for the next run'
     */
    supplyPickNote(supplies, kinds) {
        const notes = [];
        const none = kinds.filter((kind) => supplies.notPicked?.includes(kind));
        if (none.length) notes.push(`${none.join(' and ')}: none picked for the next run`);
        const summed = kinds.filter((kind) => supplies.allTiers?.includes(kind) && supplies[kind] > 0);
        if (summed.length) notes.push(`${summed.join(' and ')} count is all tiers (pick not read)`);
        return notes.join(' · ');
    }

    /**
     * "and this is what it would cost you" — the price tag alone, no leading
     * separator, so callers can place it in or out of a sentence as needed.
     * @param {number} short - How many are missing
     * @param {string[]} hrids - Candidate item hrids, as `restockCandidates` ordered them
     * @returns {string}
     */
    restockNote(short, hrids) {
        const cost = estimateRestockCost(short, hrids, marketAPI);
        if (!cost) return '';
        const name = String(cost.itemHrid).replace('/items/', '').replace(/_/g, ' ');
        return `${short}× ${name} ≈ ${formatKMB(cost.total)} ${cost.estimated ? 'at the usual price (no offer near it)' : 'at ask'}`;
    }

    /**
     * The out-of-run restock note: a shortfall against the pile in view,
     * priced against whichever tier is actually in use. Never more than the next
     * entry can carry, and nothing where the bag holds some that are only not picked.
     * @param {Object} supplies - getSupplyCounts() result
     * @param {string} kind - 'torch' | 'shroud' | 'beacon'
     * @param {number} short - How many are missing
     * @returns {string} '' or e.g. '4× expert shroud ≈ 196.0K at ask'
     */
    shortfallRestockNote(supplies, kind, short) {
        if (supplies.notPicked?.includes(kind) && supplies.bag?.[kind] > 0) return '';
        const room =
            labCapacity(dataManager.characterData?.characterInfo, kind) -
            (supplies.inventory?.[kind] ?? supplies[kind] ?? 0);
        if (room <= 0) return '';
        const hrids = restockCandidates(supplies.hrids?.[kind], this.preferredSupplyTier(supplies, kind));
        return this.restockNote(Math.min(short, room), hrids);
    }

    /**
     * What the *next* run would still need to buy, once the bag is counted
     * toward it — the bag is exactly what a new run draws its starting stock
     * from, which is why this checks the shortfall against `supplies.inventory`
     * rather than the pile a mid-run plan uses.
     *
     * @param {Object} supplies - getSupplyCounts() result
     * @param {string} kind - 'torch' | 'shroud' | 'beacon'
     * @param {number} needed - What the current plan calls for
     * @param {string} noun - Singular noun, e.g. 'shroud'
     * @returns {string} '' or e.g. '4× expert shroud ≈ 196.0K at ask'
     */
    nextRunRestockNote(supplies, kind, needed, noun) {
        const invCount = supplies.inventory?.[kind] ?? 0;
        const invKnown = supplies.inventory?.known ?? false;
        const nextRun = describeSupplyNeed(needed, invCount, noun, invKnown);
        if (!nextRun.over) return '';
        return this.shortfallRestockNote(supplies, kind, nextRun.short);
    }

    /**
     * A skilling or enhancing room's clear result under the inputs standing
     * now. The floor badge pass and the Path planner both score skilling rooms
     * through this, so the two cannot reach a room by different routes.
     * @param {string} skillHrid - e.g. '/skills/woodcutting'
     * @param {number} roomLevel - Room level
     * @returns {Object|null} The clear result
     */
    computeSkillingRoomClear(skillHrid, roomLevel) {
        return skillHrid === '/skills/enhancing'
            ? this.computeEnhancingClear(roomLevel)
            : this.computeSkillingClear(skillHrid, roomLevel);
    }

    /**
     * Show the clear chances the Path just planned with on their rooms, as Calc's badges.
     *
     * Without it a red Shroud tag stood on a room with nothing saying how low its chance was, and a badge
     * reading 5% sat beside a plan that routed through the room at 15%: nothing redraws a badge when what it
     * was computed from changes, nor when a more precise sim replaces the cached result it came from. So a badge
     * stands only while it holds the chance and time the plan used. A fight whose inputs changed while the sims
     * ran is left as it was.
     *
     * @param {Array<Object|null>} flat - Flat room grid the plan was built on
     * @param {Array<HTMLElement>} cells - Grid cells, same order as `flat`
     * @param {number} cols - Grid width
     * @param {Map<string, Object>} skillingResults - `${skillHrid}:${roomLevel}` → result
     * @param {Map<string, {result: Object, inputs: string}>} [fightResults] - `${monsterHrid}:${roomLevel}` → result
     *   and the inputs it was worked out from
     */
    syncPathTileBadges(flat, cells, cols, skillingResults, fightResults = new Map()) {
        if (!(skillingResults.size || fightResults.size) || !cols) return;
        if (!this._tileResults) this._tileResults = new Map();
        if (!this._calculatedTileInputs) this._calculatedTileInputs = new Map();
        if (!this.calculatedTileKeys) this.calculatedTileKeys = new Set();
        const inputsOf = this._tileInputsReader();
        const cap = this._tileSimCap(false);
        const timeOf = (result) => result?.expectedSeconds ?? result?.avgFightSeconds;
        let changed = false;
        for (let i = 0; i < flat.length; i++) {
            const room = flat[i];
            const cell = cells[i];
            if (!(room?.skillHrid || room?.monsterHrid) || !cell || room.isCleared) continue;
            if (String(room.roomType || '').endsWith('/treasure')) continue;
            const roomLevel = Math.max(0, Math.floor(Number(room.recommendedLevel) || 0));
            const fight = room.skillHrid ? null : fightResults.get(`${room.monsterHrid}:${roomLevel}`);
            const result = fight ? fight.result : skillingResults.get(`${room.skillHrid}:${roomLevel}`);
            if (!result) continue;
            const inputs = inputsOf(room, roomLevel);
            if (fight && fight.inputs !== inputs) continue;
            const tileKey = `${i % cols},${Math.floor(i / cols)}`;
            const drawn = !!cell.querySelector(`.${TILE_BADGE_CLASS}`);
            const held = this._tileResults.get(tileKey);
            const sameTime = !fight || timeOf(held) === timeOf(result);
            if (
                held &&
                this._calculatedTileInputs.get(tileKey)?.inputs === inputs &&
                held.clearChance === result.clearChance &&
                sameTime
            ) {
                // A repaint of the grid wiped it: the same result goes back
                if (!drawn) this.appendTileBadge(cell, held);
                continue;
            }
            this.appendTileBadge(cell, result);
            this._tileResults.set(tileKey, result);
            this.calculatedTileKeys.add(tileKey);
            this._calculatedTileInputs.set(tileKey, { inputs, cap: fight ? cap : '' });
            changed = true;
        }
        if (changed) refreshRoomDistribution();
    }

    /**
     * Classify a floor's rooms for the route planner.
     *
     * Position is the reliable structural signal: the grid always starts
     * top-left and exits bottom-right, and unrevealed rooms carry an empty
     * roomType — the exit/treasure types only appear once a room is revealed.
     * Every cell is a room (the labyrinth has no walls), so an unrevealed room
     * is a passable unknown, never an obstacle.
     *
     * Rooms nothing can yet be said about — unrevealed, or revealed but not
     * judged because no clear chance has been worked out for them — all take
     * the same `?` posture, so a room does not become free merely by being
     * looked at before the sims caught up with it.
     *
     * Pure with respect to the board: hand it a grid and it answers about that
     * grid, which is what lets the planner classify twice — once to find the
     * fights worth simulating, once against the board as it stands when the
     * plan is actually drawn.
     *
     * @param {Array<Object|null>} flat - Flat room grid
     * @param {Object} options
     * @param {number} options.threshold - Clear chance below which a room costs a shroud
     * @param {string} options.unknownMode - 'clearable' | 'shroud' | 'avoid'
     * @param {Function} [options.secondsOf] - (room, roomLevel) => expected clear seconds, or null when
     *   there is none yet; settles routes that cost the same
     * @param {Function} options.chanceOf - (room, roomLevel) => clear chance, or
     *   null when the room has not been judged
     * @returns {{tiles: Array<Object|null>, unjudged: Array<Object>}}
     */
    buildPathTiles(flat, { threshold, unknownMode, chanceOf, secondsOf = null, unjudgedMode = unknownMode }) {
        const tiles = new Array(flat.length).fill(null);
        const unjudged = [];

        for (let i = 0; i < flat.length; i++) {
            const room = flat[i];
            const type = String(room?.roomType || '');
            const tile = {
                index: i,
                room,
                cleared: !!room?.isCleared,
                isEntrance: i === 0 || /\/(entrance|start)$/.test(type),
                isTreasure: type.endsWith('/treasure'),
                isExit: i === flat.length - 1 || /\/(descend|exit|finish|flag|victory)$/.test(type),
                isUnknown: !isRoomRevealed(room),
                unjudged: false,
                clearChance: 1,
                needsShroud: false,
            };
            // The game sends nothing for the exit until it is reached, but the last room is always the flag:
            // it is no more a guess than the entrance is
            if (tile.isEntrance || tile.isExit) tile.isUnknown = false;
            tiles[i] = tile;
            if (tile.cleared || tile.isEntrance || tile.isTreasure || tile.isExit || tile.isUnknown) continue;

            const roomLevel = Math.max(0, Math.floor(Number(room.recommendedLevel) || 0));
            const chance = chanceOf(room, roomLevel);
            if (chance === null || chance === undefined) {
                tile.unjudged = true;
                unjudged.push({ index: i, room, roomLevel });
                continue;
            }
            tile.clearChance = chance;
            const seconds = secondsOf?.(room, roomLevel);
            if (Number.isFinite(seconds) && seconds >= 0) tile.seconds = seconds;
            tile.needsShroud = chance < threshold;
        }

        // Unrevealed-room posture: optimistic (clearable, default), pessimistic
        // (each costs a shroud), or avoid (impassable — route through revealed
        // rooms only; entrance/exit always stay passable)
        for (let i = 0; i < tiles.length; i++) {
            const tile = tiles[i];
            if (!tile || tile.cleared || tile.isEntrance || tile.isExit) continue;
            if (!tile.isUnknown && !tile.unjudged) continue;
            // A revealed room the sims could not judge keeps the player's own choice even when skipping counts
            // unseen rooms as clearable
            const mode = tile.isUnknown ? unknownMode : unjudgedMode;
            if (mode === 'shroud') {
                tile.needsShroud = true;
            } else if (mode === 'avoid') {
                tiles[i] = null;
            }
        }

        return { tiles, unjudged };
    }

    async runPathCalculation() {
        if (this.pathCalcRunning) return;
        // Pathing on a floor still being calculated would sim the same rooms a
        // second time alongside the running pass, or judge them on partial
        // results. A press waits its turn instead, and a second press withdraws
        // the wait; `runTileCalculation` starts the queued path once it settles.
        // …including the gap before a scheduled auto retry, which is the same
        // calculation still settling
        if (this.tileCalcRunning || this.autoTileTimer) {
            if (this._pathQueuedAuto) {
                // Waiting on Auto-path's behalf: the press makes the wait its own
                // (so turning Auto-path off no longer withdraws it) rather than
                // reading as the second press that cancels a wait
                this._pathQueuedAuto = false;
            } else {
                this._pathQueued = !this._pathQueued;
            }
            this.setPathButtonRunning(false);
            return;
        }
        // Trust the live client grid over the last websocket snapshot, which may
        // have missed a tile's clear (dropped `labyrinth_updated`, common on
        // mobile) and would otherwise route back through a room already cleared.
        this.refreshRoomDataFromLive();
        if (!this.roomData) {
            this.setTileStatus('No labyrinth data');
            this.settleStepHold();
            return;
        }

        const rows = this.roomData;
        const flat = rows.flat();
        // The live grid's own width is authoritative; the official
        // MIN(3 + Floor, 8) covers roomData arriving already flattened
        const cols = Array.isArray(rows[0]) ? rows[0].length : labyrinthGridSize(this.currentFloor);
        // Looked up again after the sims, against whatever grid is on screen by
        // then; this is only to refuse the press when there is nothing to draw on
        if (!cols || this.findRoomGridCells(flat.length).length !== flat.length) {
            this.setTileStatus('Grid not found');
            this.settleStepHold();
            return;
        }

        const input = document.querySelector(`.${TILE_CONTROLS_CLASS}-path-threshold`);
        const thresholdPct = Math.min(
            100,
            Math.max(1, Math.floor(Number(input?.value) || config.getSettingValue('labyrinthPathClearThreshold', 70)))
        );
        if (input) input.value = String(thresholdPct);
        config.setSettingValue('labyrinthPathClearThreshold', thresholdPct);
        const threshold = thresholdPct / 100;

        // Skip beacons costs rooms nobody has seen as clearable, not as shrouds (which would make the route wait on
        // every hidden room); the saved "?" setting and the toolbar choice are left as they are
        const playerMode = this.playerUnknownMode();
        let unknownMode = playerMode;
        const skipOverride = unknownMode === 'shroud' && this.skipDecision().mode === 'skip';
        if (skipOverride) unknownMode = 'clearable';

        this.clearPathOverlays();
        this.pathCalcRunning = true;
        this.setPathButtonRunning(true);
        // What owns this run: a teardown (epoch), a floor change (tile generation) or a newer
        // run (id) each end it, and an ended run neither draws nor clears a newer run's flag
        const pathRunId = (this._pathRunId = (this._pathRunId || 0) + 1);
        const pathEpoch = this.simEpoch();
        const pathFloorGen = this._tileGen || 0;
        const pathEnded = () =>
            this._pathRunId !== pathRunId || this.simEpoch() !== pathEpoch || (this._tileGen || 0) !== pathFloorGen;

        try {
            // Clear chances, worked out once and keyed by what they are about
            // rather than by where the room sat: a chance belongs to a monster
            // at a level, so it survives the board moving underneath it.
            // Treasure rooms, the exit and the entrance are freely enterable
            // and are never asked about.
            const chances = new Map();
            // The expected clear time beside each chance, keyed the same way: the tile badge's seconds,
            // which only break ties between otherwise equal routes. A room without one is left unset.
            const seconds = new Map();
            const timeOf = (result) => result?.expectedSeconds ?? result?.avgFightSeconds;
            const secondsOf = (room, roomLevel) => {
                const kind = room.skillHrid || room.monsterHrid;
                return seconds.get(`${kind}:${roomLevel}`) ?? null;
            };
            // The whole result, not just its chance: the floor badges are
            // brought up to date from these same objects below, so a badge and
            // the plan drawn beside it can never quote two different figures
            const skillingResults = new Map();
            const fightResults = new Map();
            const chanceOf = (room, roomLevel) => {
                if (room.skillHrid && roomLevel > 0) {
                    const key = `${room.skillHrid}:${roomLevel}`;
                    if (!chances.has(key)) {
                        const result = this.computeSkillingRoomClear(room.skillHrid, roomLevel);
                        if (result) skillingResults.set(key, result);
                        chances.set(key, result ? result.clearChance : 1);
                        seconds.set(key, timeOf(result));
                    }
                    return chances.get(key);
                }
                if (room.monsterHrid && roomLevel > 0) {
                    const key = `${room.monsterHrid}:${roomLevel}`;
                    return chances.has(key) ? chances.get(key) : null;
                }
                // Nothing to fight and nothing to skill: freely enterable
                return 1;
            };

            // First pass, against the board as it was when the button went
            // down, only to find the fights worth simulating
            const scouted = this.buildPathTiles(flat, { threshold, unknownMode, chanceOf, unjudgedMode: playerMode });
            const combatToSim = [];
            const queued = new Set();
            const inputsOf = this._tileInputsReader();
            for (const { room, roomLevel } of scouted.unjudged) {
                const key = `${room.monsterHrid}:${roomLevel}`;
                if (queued.has(key)) continue;
                queued.add(key);
                combatToSim.push({ monsterHrid: room.monsterHrid, roomLevel, key, inputs: inputsOf(room, roomLevel) });
            }
            // A sim that could not run is not a room that cannot be cleared.
            // `computeCombatClear` reports `failed` when its inputs are not ready
            // — the loadout snapshots still coming back from IndexedDB, most
            // often, right after a reload — and filing that as a 0% clear chance
            // puts the room below any threshold and routes the plan around it, or
            // declares the exit unreachable, with nothing on screen saying why.
            // Leaving the key unset is what `chanceOf` reads as "not judged", so
            // the room keeps the ? posture the mode selector asks for, exactly as
            // the tile-badge pass already does with the same result.
            let unsimmed = 0;
            // Rooms already judged under these exact inputs come straight from the sim cache
            // (the same capped-precision slot the sim below reads, so a manual Uncapped result
            // in it is used too) and are not simmed or counted. The cache key carries every
            // input, which the tile results do not, so it is the one source consulted.
            const pending = [];
            for (const entry of combatToSim) {
                const hit = this.peekCombatClear(entry.monsterHrid, entry.roomLevel);
                if (hit && !hit.failed) {
                    chances.set(entry.key, hit.clearChance);
                    seconds.set(entry.key, timeOf(hit));
                    fightResults.set(entry.key, { result: hit, inputs: entry.inputs });
                } else pending.push(entry);
            }
            for (let i = 0; i < pending.length; i++) {
                const { monsterHrid, roomLevel, key, inputs } = pending[i];
                this.setTileStatus(`Pathing: fight sims ${i + 1}/${pending.length}`);
                const result = await this.computeCombatClear(monsterHrid, roomLevel);
                // A cancelled sim, a torn-down run or a different floor stops the whole pass: the
                // result is not an unsimmed fight and the route would be drawn for a board that
                // is gone
                if (result?.cancelled || pathEnded()) {
                    if (this._pathRunId === pathRunId && this.simEpoch() === pathEpoch) {
                        this.setTileStatus(
                            result?.cancelled
                                ? 'Path cancelled'
                                : 'The floor changed while the sims ran — press Path again'
                        );
                    }
                    return;
                }
                if (!result || result.failed) {
                    unsimmed++;
                    continue;
                }
                chances.set(key, result.clearChance);
                seconds.set(key, timeOf(result));
                fightResults.set(key, { result, inputs });
            }

            // Second pass, against the board as it stands now. The sims take
            // their time and the run does not stop while they run: a shroud
            // clears its room outright, and rooms cleared since the button was
            // pressed must not come back marked "Shroud" — that is a plan for a
            // floor that no longer exists. Re-reading here is also what makes a
            // second press on an unchanged board give the same answer as the
            // first, and one on a board you have since shrouded give a new one.
            this.refreshRoomDataFromLive();
            const fresh = Array.isArray(this.roomData) ? this.roomData.flat() : [];
            if (fresh.length !== flat.length) {
                this.setTileStatus('The floor changed while the sims ran — press Path again');
                return;
            }
            const cells = this.findRoomGridCells(fresh.length);
            if (cells.length !== fresh.length) {
                this.setTileStatus('Grid not found');
                return;
            }
            // Skilling scores are synchronous but were taken before the awaited
            // sims; a buff or level event during them leaves those figures stale,
            // and the badge sync below would overwrite a fresher auto-pass badge
            // with them and record the current inputs against it. Score them again.
            for (const key of skillingResults.keys()) {
                chances.delete(key);
                seconds.delete(key);
            }
            skillingResults.clear();
            const { tiles } = this.buildPathTiles(fresh, {
                threshold,
                unknownMode,
                chanceOf,
                secondsOf,
                unjudgedMode: playerMode,
            });
            this._pathThreshold = threshold;
            this.syncPathTileBadges(fresh, cells, cols, skillingResults, fightResults);

            // A room entered costs a torch; a shrouded one is cleared without entering, so it costs a shroud
            // instead. The route is planned within what is held (unchanged when that is enough or unknown).
            const supplies = this.getSupplyCounts();
            // The room being run now has had its torch spent on entry: the plan does not charge it again
            const held = { ...this.planningSupplies(supplies), paid: this.paidRoomIndex(cols) };
            if (supplies.runActive) {
                // What a run may still spend is locked in when it starts, so running short changes the plan
                held.floor = this.currentFloor;
                held.shroudTier = worstOwnedTier(supplies, 'shroud', supplies.hrids);
                held.queued = (parseGamePath(this._pathData) ?? []).map((r) => r.y * cols + r.x);
                held.stayShort = this._shortFloor === this.floorStamp();
            }
            const choices = this.readPathChoices();
            const path = computeLabyrinthPathWithin(tiles, cols, held, choices);
            if (!path) {
                this.setTileStatus(
                    unknownMode === 'avoid'
                        ? 'No route through revealed rooms — reveal more or change the ? mode'
                        : 'No route to the floor exit'
                );
                return;
            }
            if (path.budget?.short) this._shortFloor = this.floorStamp();
            // Whatever is shrouded, for want of a clear chance or to save a torch: the drawing, the Shroud step and the
            // status line all read this one
            const toShroud = plannedShrouds(path, tiles);
            // Chests left out because the player asked for that, told apart from those the torches do not reach
            const withAll =
                choices.chests === 'all' || path.budget?.allChests !== undefined
                    ? path
                    : computeLabyrinthPathWithin(tiles, cols, held, { ...choices, chests: 'all' });
            const wouldOpen = path.budget?.allChests ?? withAll?.chests.size ?? 0;
            const unasked = Math.max(0, wouldOpen - path.chests.size);
            const unaskedNote = unasked ? ` · ${unasked} chest${unasked === 1 ? '' : 's'} left out by choice` : '';
            const word = remainingWord(supplies.runActive);
            const tiers = this.supplyPickNote(supplies, ['torch', 'shroud']);
            const tiersNote = tiers ? ` · ${tiers}` : '';
            // Worded from a count passed in, so the line can be redrawn as the torches held change
            const torchesHeld = (n) => `${n} torch${n === 1 ? '' : 'es'} ${word}`;
            // The way out the torches held cannot reach, said once for both outcomes below
            const outOfReach = !path.budget?.exitOutOfReach
                ? ''
                : path.budget.queueInTheWay
                  ? 'queued rooms use the torches the exit needs'
                  : Number.isFinite(path.budget.exitTorches)
                    ? `the way out needs ${path.budget.exitTorches}`
                    : `no way out within ${supplies.shroud} shrouds`;
            if (path.budget?.exitOutOfReach && !path.route.size) {
                // Nothing drawn: no route the torches held can finish, and no chest within them either
                this.markPlanSupplies(held, true);
                const unsimmedText = unsimmed
                    ? ` · ${unsimmed} fight${unsimmed === 1 ? '' : 's'} could not be simmed — press Path again`
                    : '';
                this.showPathStatus(
                    (n) => ({
                        text: `No route to the exit with ${torchesHeld(n)} — ${outOfReach}${unaskedNote}${unsimmedText}${tiersNote}`,
                        warn: true,
                    }),
                    supplies.torch
                );
                return;
            }

            let unknownCount = 0;
            // Shrouds the route needs for rooms we have actually seen and
            // judged unclearable, as against ones assumed for a room whose
            // contents the server has not shown yet. With the ? mode set to
            // "Shroud" the second number is every unrevealed room on the route,
            // which is what turns a two-shroud floor into a thirteen-shroud
            // demand — worth separating before anyone goes shopping.
            let confirmedShrouds = 0;
            for (const idx of toShroud) {
                if (!tiles[idx].isUnknown && !tiles[idx].unjudged) confirmedShrouds++;
            }
            // The rooms leading up to the plan. A route only names rooms that
            // cost something, so on a floor already opened up it starts out at
            // the frontier with nothing drawn between here and there — the
            // approach is that gap, walked over ground already cleared. Drawn
            // first so a step marker always sits on top of it.
            const standingIn = this.currentRoomIndex(cols);
            const approach = computeApproachPath(
                tiles,
                cols,
                path.route,
                standingIn >= 0 ? standingIn : LABYRINTH_ENTRANCE
            );
            for (const idx of approach) {
                const cell = cells[idx];
                if (cell) this.appendPathOverlay(cell, '#57d08a', '', { approach: true });
            }

            for (const idx of path.route) {
                const tile = tiles[idx];
                const cell = cells[idx];
                if (!tile || tile.isEntrance || !cell) continue;
                // A cleared tile the route runs through is free ground walked
                // over to reach the rooms beyond it — a tile shrouded ahead of
                // the frontier, most often. Mark it walked with the same dashed
                // outline as the approach from where you stand, rather than
                // leaving it blank so the line looks like it skips a step.
                if (tile.cleared) {
                    this.appendPathOverlay(cell, '#57d08a', '', { approach: true });
                    continue;
                }
                let color;
                let label = '';
                if (tile.isExit) {
                    color = '#c792ff';
                    label = '⚑';
                } else if (tile.isTreasure) {
                    color = '#ffd54f';
                } else if (toShroud.has(idx)) {
                    color = '#ff5252';
                    label = tile.isUnknown || tile.unjudged ? 'Shroud?' : 'Shroud';
                } else if (tile.isUnknown || tile.unjudged) {
                    // Nothing known about it — routed as clearable; reveal to verify
                    color = '#8fb4d8';
                    label = '?';
                } else if (path.chestBranch?.has(idx)) {
                    // A room cleared only to reach a chest — an optional loot
                    // detour, not on the way out. Amber sets it apart from the
                    // green exit-critical rooms.
                    color = '#ff9800';
                } else {
                    color = '#57d08a';
                }
                if (tile.isUnknown) unknownCount++;
                // An unrevealed room's mark is a guess; onLabyrinthUpdated redraws it once the room is shown
                this.appendPathOverlay(cell, color, label, {
                    index: idx,
                    pending: tile.isUnknown && !tile.isTreasure,
                });
            }

            // The plan the Shroud step button carries out: exactly the rooms the planner counted as shrouds,
            // in the order Next queues them (the route set itself starts at the exit)
            // The way to the exit goes before the chest detours (the chest rooms and the rooms that only serve them),
            // unless the player wants the chests first and the torches are sure to last for both
            const detour = new Set([...path.route].filter((idx) => !path.exitRoute?.has(idx)));
            const outFirst = !!path.budget?.wayOutFirst;
            const walkOrder = orderRouteFromStart(
                tiles,
                cols,
                path.route,
                standingIn,
                detour,
                outFirst ? 'exit' : choices.order
            );
            const outFirstNote =
                outFirst && choices.order === 'chests' && detour.size
                    ? ` · way out first: ${path.budget.short ? 'shrouds' : 'torches'} may run out`
                    : '';
            this.storeShroudStepPlan(
                cols,
                walkOrder.filter((idx) => toShroud.has(idx)),
                walkOrder,
                path.target
            );
            if (this._shroudStepPlan) {
                // What posture drew it, and which route rooms nobody had seen: skip mode never queues one of those
                // before a new drawing has judged it
                this._shroudStepPlan.drawnForSkip = skipOverride;
                // Which of them only save a torch, and the torches the plan leaves over (`shroudKept`)
                this._shroudStepPlan.saving = path.budget?.short ? path.saving : null;
                const setAside = path.budget?.queuedElsewhere ?? 0;
                this._shroudStepPlan.torchesOver = supplies.torch - setAside - (path.torchBill ?? path.torches);
                this._shroudStepPlan.unknownIdx = new Set(
                    walkOrder.filter((idx) => tiles[idx]?.isUnknown && !tiles[idx].cleared)
                );
            }

            const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
            const unknownText = unknownCount ? ` · ${plural(unknownCount, 'unrevealed room')}` : '';

            // The route's length is `rooms`, its torch bill `torches` (less the room being run, already paid)
            const bill = path.torchBill ?? path.torches;
            // What is left of the bill when the line is redrawn with a later count: a torch spent since the
            // draw went on a planned room, so it comes off both sides (a run's torches are fixed at its start)
            const heldAtDraw = supplies.torch;
            const billAt = (n) =>
                Number.isFinite(heldAtDraw) && Number.isFinite(n)
                    ? Math.max(0, bill - Math.max(0, heldAtDraw - n))
                    : bill;
            const torchesOver = (n) => describeSupplyNeed(billAt(n), n, 'room', supplies.known).over;
            const shrouds = describeSupplyNeed(
                path.shrouds,
                supplies.shroud,
                'shroud',
                supplies.known,
                supplies.runActive
            );
            const assumed = path.shrouds - confirmedShrouds;
            const splitNote =
                shrouds.over && assumed > 0
                    ? ` (${confirmedShrouds} confirmed, ${assumed} assumed for unrevealed rooms — the ? mode)`
                    : '';
            // Mid-run, buying does not help the run you are in — the game only
            // hands a run its supplies at the moment it starts — so the number
            // that is short gets no price beside it, only a pointer at the run
            // it *would* help, and a next-run price counting what the bag
            // already has toward it. Out of a run, the bag can still be topped
            // up right now, so the price stands as it always has.
            let shroudNote = '';
            if (shrouds.over) {
                // Mid-run there is nothing to say: buying more cannot change
                // this run, and the next run's bag is the next run's business
                if (!supplies.runActive) {
                    const buyNote = this.shortfallRestockNote(supplies, 'shroud', shrouds.short);
                    shroudNote = buyNote ? ` · ${buyNote}` : '';
                }
            }
            const torchNote = (n) => (torchesOver(n) ? ` · only ${n} torches for ${billAt(n)} entries` : '');
            // A route planned down to the torches held says what it gave up for them
            const budget = path.budget;
            const given = [];
            if (budget?.droppedChests > 0) given.push(`${plural(budget.droppedChests, 'chest')} left out`);
            if (budget?.reshaped) given.push('way out reshaped');
            const shortNote = () => {
                const saving = budget.sparing ? `, ${budget.sparing} of them to save torches` : '';
                const left = given.length ? ` · ${given.join(', ')}` : '';
                const spent = supplies.shroud
                    ? `torches run out first: ${path.shrouds} of ${plural(supplies.shroud, 'shroud')}${saving}`
                    : 'torches are short, no shrouds left';
                return ` · ${spent}${left}`;
            };
            const budgetNote = (n) =>
                budget?.short
                    ? shortNote()
                    : budget?.limited
                      ? ` · fitted to ${torchesHeld(n)}${given.length ? `: ${given.join(', ')}` : ''}`
                      : '';

            // Rooms walked through cost nothing and are nothing to do, so they
            // are counted beside the plan's own rooms rather than inside them
            const walkedNote = approach.length ? ` (+${approach.length} walked)` : '';

            // Fights the sims could not judge are routed under the ? posture, not
            // as unclearable — so the plan is honest, but it is a weaker plan than
            // it looks and it says so rather than passing itself off as settled
            const unsimmedNote = unsimmed
                ? ` · ${plural(unsimmed, 'fight')} could not be simmed — press Path again`
                : '';

            // A plan for short torches that opens every chest gives nothing up; with more torches it would keep a shroud
            const cutShort = budget?.short ? budget.exitOutOfReach || budget.droppedChests > 0 : !!budget?.limited;
            // What the plan was drawn against, so a later count change re-paths only when it matters
            this.markPlanSupplies(
                held,
                cutShort || budget?.sparing > 0 || !!budget?.shroudsShort || shrouds.over || torchesOver(supplies.torch)
            );

            if (budget?.exitOutOfReach) {
                // The route drawn opens the chests the supplies held still reach; the exit is not on it
                this.showPathStatus(
                    (n) => ({
                        text:
                            `Exit out of reach this run (${torchesHeld(n)}, ${outOfReach}) · ` +
                            `chests only: ${plural(path.chests.size, 'chest')}, ${plural(path.rooms, 'room')}` +
                            `${unaskedNote}${walkedNote}${unsimmedNote}${tiersNote}`,
                        warn: true,
                    }),
                    supplies.torch
                );
                return;
            }

            this.showPathStatus(
                (n) => ({
                    text:
                        `Path: ${plural(path.rooms, 'room')}${walkedNote} · ` +
                        // The note on short torches names the shrouds
                        (budget?.short ? '' : `${shrouds.text}${shroudNote} · `) +
                        `${plural(path.chests.size, 'chest')}${unaskedNote}${outFirstNote}${unknownText}${splitNote}${torchNote(n)}` +
                        `${budgetNote(n)}${unsimmedNote}${tiersNote}` +
                        (skipOverride ? ' · skipping beacons: unrevealed rooms counted as clearable' : ''),
                    warn: shrouds.over || torchesOver(n) || unsimmed > 0 || cutShort,
                }),
                supplies.torch
            );
        } catch (error) {
            console.error('[LabyrinthClearRate] Path calculation failed:', error);
            this.setTileStatus('Path failed');
        } finally {
            // Only the run that still owns the flag releases it
            if (this._pathRunId === pathRunId) {
                this.pathCalcRunning = false;
                this.setPathButtonRunning(false);
            }
            // An ended run no longer owns the flag, but its end may still be the last thing the hold waited on
            this.settleStepHold();
        }
    }

    /**
     * Outline a run-grid tile as part of the computed route
     */
    appendPathOverlay(cell, color, label, { approach = false, index = null, pending = false } = {}) {
        const cellStyle = window.getComputedStyle(cell);
        if (cellStyle.position === 'static') {
            cell.style.position = 'relative';
        }
        const overlay = document.createElement('div');
        overlay.className = PATH_OVERLAY_CLASS;
        // An approach room is one to walk through, not one to do anything in,
        // so it reads as the same highlight turned down: dashed, faded, and
        // underneath the steps it leads to
        if (approach) overlay.dataset.approach = '1';
        if (index !== null) overlay.dataset.tileIndex = String(index);
        if (pending) overlay.dataset.pending = '1';
        overlay.style.cssText = approach
            ? `position:absolute; inset:0; border:2px dashed ${color}; border-radius:6px; opacity:0.45; ` +
              'pointer-events:none; z-index:7; box-sizing:border-box;'
            : `position:absolute; inset:0; border:2px solid ${color}; border-radius:6px; ` +
              'pointer-events:none; z-index:8; box-sizing:border-box;';
        if (label) {
            overlay.appendChild(this.buildPathTag(color, label));
        }
        cell.appendChild(overlay);
        this.placeBeaconTag(cell);
    }

    /**
     * The colored word on a path-marked room ("Shroud", "Shroud?", "?", the exit flag). One builder for the
     * first draw and the redraw after a reveal, so the two cannot drift apart.
     *
     * A room is 32 px wide on a phone at grid scale 1, and the overlay's 2 px border leaves 28 px inside it.
     * "Shroud?" at 8 px bold with 3 px padding is about 36 px, so neighbors overlapped. On a phone the tag
     * drops to the 6 px floor with 1 px padding (about 25 px for "Shroud?") and keeps its full text, so
     * "Shroud" and "Shroud?" stay distinct; nothing is clipped.
     * @param {string} color - Background color of the tag
     * @param {string} label - Text to show
     * @returns {HTMLDivElement}
     */
    buildPathTag(color, label) {
        const mobile = isMobileMode();
        const tag = document.createElement('div');
        // A shroud mark spans the top of the room, centered, so every shroud room reads alike; shorter marks
        // keep to the corner
        const fullWidth = /^Shroud/.test(String(label));
        tag.style.cssText =
            `position:absolute; top:1px; left:1px; ${fullWidth ? 'right:1px; text-align:center; ' : ''}` +
            `padding:${mobile ? '0 1px' : '0 3px'}; border-radius:3px; ` +
            `background:${color}; color:#000; font-size:${mobile ? 6 : 8}px; font-weight:700; line-height:1.4; ` +
            'white-space:nowrap;';
        tag.textContent = label;
        return tag;
    }

    clearPathOverlays() {
        this._shroudStepPlan = null;
        // The supplies a plan was drawn against go with it: a supply change re-paths only a plan on screen
        this._planSupplyMark = null;
        this._pathStatus = null;
        this.refreshStepButtons();
        document.querySelectorAll(`.${PATH_OVERLAY_CLASS}`).forEach((el) => el.remove());
    }

    /** This floor of this run and character, for what is remembered as long as the floor lasts */
    floorStamp() {
        return `${this.currentFloor}:${dataManager.getCurrentCharacterId() ?? null}:${this.beaconRunStamp()}`;
    }

    /** A room judged after being revealed joins the Shroud plan, or leaves it */
    amendShroudStepPlan(idx, needsShroud) {
        const plan = this._shroudStepPlan;
        if (!plan || !Number.isInteger(idx)) return;
        const has = plan.targets.some((t) => t.idx === idx);
        if (needsShroud && !has) {
            // In route order when the route is known
            const pos = (i) => plan.order?.get(i) ?? Infinity;
            const at = plan.targets.findIndex((t) => pos(t.idx) > pos(idx));
            plan.targets.splice(at < 0 ? plan.targets.length : at, 0, { idx });
        } else if (!needsShroud && has) plan.targets = plan.targets.filter((t) => t.idx !== idx);
        else return;
        this.refreshStepButtons();
    }

    /**
     * Whether a room of the plan turned out clearable is shrouded all the same, until the route is drawn again: a plan for
     * short torches wanted to save its torch, or has none left for it. A shroud only guessed for it is not kept, and the
     * torch it takes instead comes off those the plan leaves over.
     */
    shroudKept(idx) {
        const plan = this._shroudStepPlan;
        if (!plan?.saving || !plan.targets.some((t) => t.idx === idx)) return false;
        if (plan.saving.has(idx) || !(plan.torchesOver > 0)) return true;
        plan.torchesOver--;
        return false;
    }

    /**
     * Redraw the "Shroud?" / "?" marks of path rooms that a `labyrinth_updated` has since revealed.
     *
     * The route marks an unrevealed room as a guess (a shroud, or a presumed clear). A beacon or a room
     * clear then reveals it - its cell goes from `null` to `{ roomType, skillHrid|monsterHrid, ... }` -
     * but the mark stayed a guess until the Path was pressed again. A skilling room is judged on the spot;
     * a fight only from a clear chance already simulated (the next Path press sims the rest). A room that
     * cannot be judged yet keeps its guess.
     */
    refreshRevealedPathOverlays() {
        const threshold = this._pathThreshold;
        if (!this.roomData || !(threshold > 0)) return;
        const flat = this.roomData.flat();
        document.querySelectorAll(`.${PATH_OVERLAY_CLASS}[data-pending]`).forEach((overlay) => {
            const room = flat[Number(overlay.dataset.tileIndex)];
            if (!room || !isRoomRevealed(room)) return;
            if (room.isCleared) {
                const cell = overlay.parentElement;
                overlay.remove();
                if (cell) this.placeBeaconTag(cell);
                return;
            }
            const roomLevel = Math.max(0, Math.floor(Number(room.recommendedLevel) || 0));
            let chance;
            if (room.skillHrid && roomLevel > 0) {
                const result = this.computeSkillingRoomClear(room.skillHrid, roomLevel);
                chance = result ? result.clearChance : 1;
            } else if (room.monsterHrid && roomLevel > 0) {
                const cached = this.getCachedCombatResult(
                    room.monsterHrid,
                    roomLevel,
                    this.getAutomationSimPrecisionPct()
                );
                chance = cached ? cached.clearChance : null;
            } else {
                chance = 1;
            }
            if (chance === null || chance === undefined) return;
            const idx = Number(overlay.dataset.tileIndex);
            const needsShroud = chance < threshold || (!!(room.skillHrid || room.monsterHrid) && this.shroudKept(idx));
            this.amendShroudStepPlan(idx, needsShroud);
            const color = needsShroud ? '#ff5252' : '#57d08a';
            overlay.style.border = `2px solid ${color}`;
            overlay.querySelector('div')?.remove();
            if (needsShroud) {
                overlay.appendChild(this.buildPathTag(color, 'Shroud'));
            }
            delete overlay.dataset.pending;
            if (overlay.parentElement) this.placeBeaconTag(overlay.parentElement);
        });
    }

    /**
     * Whether the count field still shows the automatic count the planner last put there. Judged by value,
     * not by an event: a number typed over it, or stepped with the spinner, no longer matches and is a request.
     * @param {HTMLInputElement|null} input
     * @returns {boolean}
     */
    beaconCountIsAuto(input) {
        const shown = input?.dataset?.autoShown;
        return shown !== undefined && shown !== '' && String(input.value).trim() === shown;
    }

    /** The count field holds a number the player set (or a bare 0): drop the automatic marks */
    markBeaconCountManual(input) {
        if (!input) return;
        delete input.dataset.autoShown;
        input.style.fontStyle = '';
        input.title = BEACON_COUNT_TITLE;
    }

    /**
     * In automatic mode, show in the count field what the plan amounts to as a count for the floor: the
     * beacons already used here plus the ones to place now. That is the number that draws the same plan when
     * typed by hand, and one step up from it is one more beacon. The setting itself stays 0 (automatic).
     * @param {number} total - Used on this floor plus placed now
     * @param {number} used - Beacons already used on this floor
     * @param {HTMLInputElement|null} [input] - The field; looked up in the page when omitted
     */
    showAutoBeaconCount(total, used, input = document.querySelector(`.${TILE_CONTROLS_CLASS}-beacon-count`)) {
        const value = Math.max(0, Math.floor(Number(total) || 0));
        this._beaconAutoShown = {
            floor: this.currentFloor,
            characterId: dataManager.getCurrentCharacterId() ?? null,
            value,
            used,
        };
        if (!input) return;
        input.value = String(value);
        input.dataset.autoShown = String(value);
        input.style.fontStyle = 'italic';
        input.title =
            `Automatic: ${value} is the fewest beacons that cover a path to the exit on this floor` +
            (used > 0 ? ` (${used} already used)` : '') +
            '. Type a number to set your own; ⟲ goes back to automatic.';
    }

    /** The run the beacon count belongs to */
    beaconRunStamp() {
        return this._runStamp || labyrinthRunStamp(findLabyrinthPanel()?.props?.characterLabyrinth?.startedAt);
    }

    /** Whether the player typed 0 on this floor: the fewest that cover a path, not their usual */
    beaconMinChosen() {
        const chosen = this._beaconMinChosen;
        return (
            !!chosen &&
            chosen.floor === this.currentFloor &&
            chosen.run === this.beaconRunStamp() &&
            chosen.characterId === (dataManager.getCurrentCharacterId() ?? null)
        );
    }

    /**
     * The player's usual beacon count on the floor in view (see labyrinth-beacon-usual.js), from this character's
     * run ledger. Starts the read when it has not been made for this run and returns null until it lands.
     * @returns {{value: number, runs: number}|null}
     */
    beaconUsual() {
        if (!config.getSetting('labyrinthRunLedger') || !this.currentFloor || !this.roomData?.length) return null;
        const run = this.beaconRunStamp();
        if (!run) return null;
        const characterId = dataManager.getCurrentCharacterId() ?? null;
        const history = this._skipHistory;
        if (history && history.characterId === characterId && history.run === run) {
            return usualBeacons(history.runs, this.currentFloor);
        }
        const failed = this._skipHistoryFailed;
        if (!(failed && failed.characterId === characterId && failed.run === run)) {
            this.loadSkipHistory(characterId, run);
        }
        return null;
    }

    /**
     * Put the usual in the count field while the player has set nothing for this floor. The setting stays 0, so
     * the number is never taken for one they typed.
     * @param {Object} [options]
     * @param {boolean} [options.replan] - Redraw a plan already on the map (the history arrived after it)
     * @param {HTMLInputElement|null} [options.input] - The field; looked up in the page when omitted
     */
    applyBeaconUsual({ replan = false, input = document.querySelector(`.${TILE_CONTROLS_CLASS}-beacon-count`) } = {}) {
        if (Math.floor(Number(config.getSettingValue('labyrinthBeaconCount', 0)) || 0) > 0) return;
        if (this.beaconMinChosen()) return;
        // A number being typed is not in the setting yet
        if (input && !this.beaconCountIsAuto(input) && Number(input.value) !== 0) return;
        const usual = this.beaconUsual();
        if (!usual) return;
        const held = this.planningSupplies(this.getSupplyCounts()).beacon;
        if (held === 0) return;
        const staged = this._stagedBeaconPlan;
        const flat = this.roomData.flat();
        const mine =
            staged?.floor === this.currentFloor &&
            staged.n === flat.length &&
            staged.characterId === (dataManager.getCurrentCharacterId() ?? null);
        // Counted as the planner counts it: beacons placed since the last draw are included
        const revealed = flat.map((room, i) => i === 0 || isRoomRevealed(room));
        const used = beaconsUsedOnFloor(revealed, mine ? staged : null).placedBefore;
        const shown = Math.min(20, usual.value, held === null ? 20 : used + held);
        this.showUsualBeaconCount(shown, usual, input);
        if (replan) this.rerunBeaconPlanIfShown();
    }

    /**
     * Show a count that comes from the player's usual, and say where it comes from.
     * @param {number} value - The count shown
     * @param {{value: number, runs: number}} usual
     * @param {HTMLInputElement|null} input
     */
    showUsualBeaconCount(value, usual, input) {
        if (!input) return;
        input.value = String(value);
        input.dataset.autoShown = String(value);
        input.style.fontStyle = 'italic';
        const source = `your usual on this floor: ${usual.value}, from ${usual.runs} runs`;
        const why =
            value > usual.value
                ? `${value} here, the fewest that reach the exit (${source})`
                : value < usual.value
                  ? `${value} here, all you have (${source})`
                  : `Your${source.slice(4)}`;
        input.title = `${why}. Type a number to set your own; 0 uses the fewest that cover a path.`;
    }

    /**
     * Compute and highlight beacon placements — the fewest beacons, or the
     * count set for this floor, put where they cover a path to the exit first,
     * a second independent route next, and as many new rooms as what is left
     * over allows.
     */
    runBeaconCalculation() {
        if (!this.roomData) {
            this.setTileStatus('No labyrinth data');
            return;
        }

        const rows = this.roomData;
        const flat = rows.flat();
        // The live grid's own width is authoritative; the official
        // MIN(3 + Floor, 8) covers roomData arriving already flattened
        const cols = Array.isArray(rows[0]) ? rows[0].length : labyrinthGridSize(this.currentFloor);
        const cells = this.findRoomGridCells(flat.length);
        if (!cols || cells.length !== flat.length) {
            this.setTileStatus('Grid not found');
            return;
        }

        const countInput = document.querySelector(`.${TILE_CONTROLS_CLASS}-beacon-count`);
        // The automatic count shown in the field is the planner's answer, not a request
        const asked = this.beaconCountIsAuto(countInput)
            ? 0
            : Math.min(20, Math.max(0, Math.floor(Number(countInput?.value) || 0)));
        // The input keeps what was asked for — clamping the field itself would
        // lose the request the moment a beacon is spent, and it is the setting
        // the user chose, not a reading of the bag
        if (countInput && asked > 0) {
            countInput.value = String(asked);
            this.markBeaconCountManual(countInput);
        }
        config.setSettingValue('labyrinthBeaconCount', asked);

        // 0 means "the fewest that open a corridor", which is a question about
        // the floor rather than a number to be clamped; the answer is checked
        // against what is held once the plan comes back.
        const supplies = this.getSupplyCounts();
        const heldBeacons = this.planningSupplies(supplies).beacon;

        const revealed = flat.map((room, i) => i === 0 || isRoomRevealed(room));

        // A staged plan drawn earlier on this floor, so a re-plan can continue it
        // Owned by the character it was drawn for as well as the floor: a
        // switch to another character on the same floor number and grid size
        // must not inherit the beacons the first one used
        const characterId = dataManager.getCurrentCharacterId() ?? null;
        const priorStaged = this._stagedBeaconPlan;
        const prior =
            priorStaged &&
            priorStaged.floor === this.currentFloor &&
            priorStaged.n === flat.length &&
            priorStaged.characterId === characterId
                ? priorStaged
                : null;
        const usedBefore = beaconsUsedOnFloor(revealed, prior).placedBefore;
        const { options, pathFirst } = this.readBeaconPlanSettings();

        // With nothing set for this floor the player's usual there is the count: never fewer than the way out
        // needs, never more than is held. It is not a count they set, so nothing warns when it is cut.
        const usual = asked === 0 && !this.beaconMinChosen() && heldBeacons !== 0 ? this.beaconUsual() : null;
        let requested = asked;
        let cut = false;
        if (usual) {
            const needed = computeBeaconPlan(revealed, cols, 0, options)?.minNeeded;
            const wanted = Math.max(usual.value, Number.isFinite(needed) && needed > 0 ? usedBefore + needed : 0);
            requested = Math.min(20, wanted, heldBeacons === null ? 20 : usedBefore + heldBeacons);
            cut = requested < wanted;
        }
        const budget = usual
            ? { requested, effective: requested, owned: heldBeacons, clamped: false }
            : requested > 0
              ? clampToOwned(requested, supplies.beacon, supplies.known)
              : null;
        // What a count was clamped against, so a later change in the beacons held can re-plan it
        this._beaconDrawBudget =
            budget && heldBeacons !== null
                ? {
                      floor: this.currentFloor,
                      characterId: dataManager.getCurrentCharacterId() ?? null,
                      clamped: budget.clamped || cut,
                      owned: budget.owned,
                  }
                : null;
        const count = budget ? budget.effective : 0;
        if (usual) this.showUsualBeaconCount(requested, usual, countInput);
        this.clearBeaconOverlays();
        if (budget?.clamped && count === 0) {
            const word = remainingWord(supplies.runActive);
            const none = this.supplyPickNote(supplies, ['beacon']);
            this.setTileStatus(`No beacons ${word} — ${requested} set / 0 ${word}${none ? ` · ${none}` : ''}`, true);
            return;
        }
        const optionsKey = beaconOptionsKey(options, pathFirst);
        // A set count is the floor's own total, so the beacons already used on this floor come off
        // it before anything is drawn (the staged path does the same in stageBeaconPlan). Zero is
        // the automatic minimum, so an exhausted count is handled apart from a count of zero.
        const exhausted = requested > 0 && usedBefore >= requested;
        const planCount = count > 0 && !exhausted ? Math.min(count, requested - usedBefore) : count;
        const plan = computeBeaconPlan(revealed, cols, planCount, options);
        if (!plan) {
            this.setTileStatus('Beacon planning failed');
            return;
        }
        // An exhausted count is reported before an unreachable exit: with every set beacon spent there
        // is nothing to plan, whatever the planner makes of the floor
        const markExhausted = () => {
            // The step button reads "no beacons left" (or "not needed"), never "plan done"
            this._beaconStepPlan = {
                source: null,
                floor: this.currentFloor,
                characterId,
                cols,
                targets: [],
                later: [],
                planned: 0,
                placed: new Set(),
                exhausted: plan.feasible && plan.minNeeded === 0 ? 'not-needed' : 'spent',
            };
            this._beaconPlanCells = null;
            this._stagedBeaconPlan = {
                floor: this.currentFloor,
                n: flat.length,
                characterId,
                optionsKey,
                planFor: 0,
                placedBefore: usedBefore,
                all: [],
            };
            // Nothing needed is not "used up": say the way out is open, not that the count ran out
            this.setTileStatus(
                plan.feasible && plan.minNeeded === 0
                    ? 'Path to the exit is already revealed — no beacons needed'
                    : `All ${requested} beacons ${usual ? 'you usually place on' : 'set for'} this floor are used — ` +
                          'raise the count to plan more'
            );
        };
        if (!plan.feasible) {
            if (exhausted) {
                markExhausted();
                return;
            }
            this.setTileStatus('No beacon chain can reach the exit');
            return;
        }
        const planFor = this.readBeaconPlanFor();
        // Compared with the count as set, not as clamped to the bag: a plan-for
        // equal to the count is the ordinary plan even when fewer are held
        const staged =
            planFor > 0 && (requested === 0 || planFor > requested)
                ? stageBeaconPlan({
                      revealed,
                      cols,
                      count: requested,
                      held: requested > 0 && supplies.known ? supplies.beacon : null,
                      planFor,
                      basePlan: plan,
                      prior,
                      options,
                      pathFirst,
                  })
                : null;
        if (staged) {
            this.drawStagedBeaconPlan({
                staged,
                plan,
                cells,
                cols,
                flat,
                count,
                budget,
                supplies,
                planFor,
                optionsKey,
            });
            return;
        }
        if (exhausted) {
            markExhausted();
            return;
        }
        // Path first: the beacons the way out depends on take the first labels
        if (pathFirst && plan.beacons.length > 1) {
            plan.beacons = orderBeaconsPathFirst(revealed, cols, plan.beacons, options).beacons;
        }
        // Drawn as an ordinary plan: nothing staged is left to continue, but the
        // floor's used-beacon count is kept, and this plan's own centers join it
        // once used, so a plan-for raised later on this floor still counts them
        this._stagedBeaconPlan = {
            floor: this.currentFloor,
            n: flat.length,
            characterId,
            optionsKey,
            planFor: 0,
            placedBefore: beaconsUsedOnFloor(revealed, prior).placedBefore,
            all: [],
        };
        // Automatic: the field shows the floor total that plan amounts to, used beacons included
        if (requested === 0) this.showAutoBeaconCount(usedBefore + plan.beacons.length, usedBefore);
        if (!plan.beacons.length) {
            const routeNote = plan.routes >= 2 ? ` (${plan.routes} independent routes)` : '';
            this.setTileStatus(
                plan.minNeeded === 0
                    ? `Path to the exit is already revealed — no beacons needed${routeNote}`
                    : 'Nothing left for a beacon to reveal'
            );
            return;
        }

        for (const idx of plan.covered) {
            const cell = cells[idx];
            if (cell) this.appendBeaconOverlay(cell, false, '');
        }
        plan.beacons.forEach((idx, i) => {
            const cell = cells[idx];
            if (cell) this.appendBeaconOverlay(cell, true, `B${i + 1}`);
        });

        // Remember what each beacon was planned to reveal so its indicators
        // can be cleared once those rooms actually get revealed (beacon used)
        const dist = (a, b) =>
            Math.abs((a % cols) - (b % cols)) + Math.abs(Math.floor(a / cols) - Math.floor(b / cols));
        this._beaconPlanCells = {
            fills: [...plan.covered],
            centers: plan.beacons.map((idx) => ({
                idx,
                watch: [...plan.covered].filter((c) => dist(c, idx) <= BEACON_RADIUS),
            })),
        };
        this._stagedBeaconPlan.all = this._beaconPlanCells.centers.map((c, i) => ({
            ...c,
            label: `B${i + 1}`,
            watch: [...c.watch],
        }));

        const minNote = count === 0 ? ' (min)' : '';
        // A clamped run drew fewer beacons than were asked for, and says so
        // where the count is stated rather than in a footnote
        const ownedNote = budget?.clamped
            ? ` (${budget.requested} set / ${budget.owned} ${remainingWord(supplies.runActive)})`
            : '';
        const parts = [
            `Beacons: ${plan.beacons.length}${minNote}${ownedNote}`,
            `reveals ${plan.revealedNew} new rooms`,
            plan.routes >= 2 ? `${plan.routes} independent routes` : '1 route',
        ];
        // A plan only leaves the way out dark when the count was too small to
        // cover it, and then the honest thing is to say what it would take
        if (count > 0 && !plan.corridorOpen && Number.isFinite(plan.minNeeded)) {
            parts.push(`a covered path to the exit needs ${plan.minNeeded}`);
        }
        // The minimum-chain mode is not clamped on the way in, so the shortfall
        // only shows up here — an answer of "you need 5" is still the answer
        // when 3 are held, it just is not one you can act on yet
        const needed = describeSupplyNeed(
            plan.beacons.length,
            supplies.beacon,
            'beacon',
            supplies.known,
            supplies.runActive
        );
        if (needed.over) {
            parts.push(`${supplies.beacon} ${remainingWord(supplies.runActive)}`);
            // Same rule as the shroud shortfall in the path summary: mid-run, a
            // price beside the run's own shortfall would be a price for
            // something buying more cannot fix right now
            if (!supplies.runActive) {
                const buyNote = this.shortfallRestockNote(supplies, 'beacon', needed.short);
                if (buyNote) parts.push(buyNote);
            }
        }
        const tiers = this.supplyPickNote(supplies, ['beacon']);
        if (tiers) parts.push(tiers);
        this.setTileStatus(parts.join(' · '), needed.over || !!budget?.clamped);
    }

    /**
     * The beacon planner settings from the gear panel: what the placement is
     * ranked on after the way out, how many independent routes it wants, and
     * whether the route's beacons are numbered first.
     * @returns {{ options: {priority: string, routes: number, nearExit: boolean}, pathFirst: boolean }}
     */
    readBeaconPlanSettings() {
        const routes = Math.floor(Number(config.getSettingValue('labyrinthBeaconRoutes', '2')));
        return {
            options: {
                priority: config.getSettingValue('labyrinthBeaconPriority', 'rooms') === 'holes' ? 'holes' : 'rooms',
                // 1 or 2; anything else, a stored 3 included, is the default
                routes: routes === 1 ? 1 : 2,
                nearExit: !!config.getSetting('labyrinthBeaconNearExit'),
            },
            pathFirst: !!config.getSetting('labyrinthBeaconPathFirst'),
        };
    }

    /** Redraw the beacon plan for changed settings, when one is on the map for this floor */
    rerunBeaconPlanIfShown() {
        const staged = this._stagedBeaconPlan;
        if (this._beaconPlanCells || (staged?.floor === this.currentFloor && staged.all?.length)) {
            this.runBeaconCalculation();
        }
    }

    /**
     * The "plan for" count from the toolbar field (or its setting), clamped to
     * 0..BEACON_PLAN_FOR_MAX. 0 means "the same as the beacon count".
     * @returns {number}
     */
    readBeaconPlanFor() {
        const input = document.querySelector(`.${TILE_CONTROLS_CLASS}-beacon-plan-for`);
        const raw = input ? input.value : config.getSettingValue('labyrinthBeaconPlanFor', 0);
        const n = Math.min(BEACON_PLAN_FOR_MAX, Math.max(0, Math.floor(Number(raw) || 0)));
        if (input) input.value = String(n);
        config.setSettingValue('labyrinthBeaconPlanFor', n);
        return n;
    }

    /**
     * Draw a staged beacon plan (see stageBeaconPlan): the beacons placed now
     * exactly as an ordinary plan draws them, the rest dashed and dimmed as
     * "later", and a status line whose figures are for what goes down now,
     * with the whole plan's reveal beside it.
     */
    drawStagedBeaconPlan({ staged, plan, cells, cols, flat, count, budget, supplies, planFor, optionsKey }) {
        const { beacons, labels, nowCount, prefixes, total, placedBefore } = staged;
        if (count === 0 && !budget) this.showAutoBeaconCount(placedBefore + nowCount, placedBefore);
        const now = nowCount > 0 ? prefixes[nowCount - 1] : null;
        const all = prefixes[prefixes.length - 1];

        const nowFills = now ? now.covered : new Set();
        for (const idx of nowFills) {
            const cell = cells[idx];
            if (cell) this.appendBeaconOverlay(cell, false, '');
        }
        for (const idx of all.covered) {
            if (nowFills.has(idx)) continue;
            const cell = cells[idx];
            if (cell) this.appendBeaconOverlay(cell, false, '', { later: true });
        }
        beacons.forEach((idx, i) => {
            const cell = cells[idx];
            if (!cell) return;
            const later = i >= nowCount;
            this.appendBeaconOverlay(cell, true, labels[i], {
                later,
                title: later
                    ? `Later — ${labels[i]} of a ${total}-beacon plan; place it after the ones before it`
                    : `Place now — ${labels[i]} of a ${total}-beacon plan`,
            });
        });

        // What each center was planned to reveal, for pruning its marker once
        // used and for telling a re-plan which beacons have gone down
        const dist = (a, b) =>
            Math.abs((a % cols) - (b % cols)) + Math.abs(Math.floor(a / cols) - Math.floor(b / cols));
        const watchOf = (idx) => [...all.covered].filter((c) => dist(c, idx) <= BEACON_RADIUS);
        const centers = beacons.map((idx, i) => ({ idx, label: labels[i], later: i >= nowCount, watch: watchOf(idx) }));
        this._beaconPlanCells = {
            fills: [...all.covered],
            centers: centers.map((c) => ({ ...c, watch: [...c.watch] })),
        };
        this._stagedBeaconPlan = {
            floor: this.currentFloor,
            n: flat.length,
            characterId: dataManager.getCurrentCharacterId() ?? null,
            optionsKey,
            planFor,
            placedBefore,
            all: centers,
        };

        const word = remainingWord(supplies.runActive);
        const minNote = count === 0 ? ' (min)' : '';
        const ownedNote = budget?.clamped ? ` (${budget.requested} set / ${budget.owned} ${word})` : '';
        const laterCount = beacons.length - nowCount;
        const laterLabels =
            laterCount > 1
                ? `${labels[nowCount]}–${labels[labels.length - 1]}`
                : laterCount === 1
                  ? labels[nowCount]
                  : '';
        const parts = [];
        if (staged.continued && placedBefore > 0) {
            parts.push(`Continuing the ${total}-beacon plan (${placedBefore} used)`);
        }
        if (now) {
            parts.push(`Beacons: ${nowCount} now of ${total} planned${minNote}${ownedNote}`);
            parts.push(`reveals ${now.revealedNew} new rooms now, ${all.revealedNew} with all`);
            if (now.corridorOpen) parts.push(now.routes >= 2 ? `${now.routes} independent routes` : '1 route');
        } else {
            parts.push(
                plan.minNeeded === 0
                    ? 'Path to the exit is already revealed — no beacons needed now'
                    : `Beacons: 0 now of ${total} planned${ownedNote}`
            );
            parts.push(`${all.revealedNew} new rooms with all`);
        }
        if (laterLabels) parts.push(`${laterLabels} later`);
        if (now && !now.corridorOpen) {
            const at = prefixes.findIndex((p) => p.corridorOpen);
            parts.push(
                at >= 0
                    ? `a covered path to the exit from ${labels[at]}`
                    : `a covered path to the exit needs ${now.residual} more`
            );
        }
        // Supplies are checked against what goes down now — the later beacons
        // can still be bought or found before they are needed
        const needed = describeSupplyNeed(nowCount, supplies.beacon, 'beacon', supplies.known, supplies.runActive);
        if (needed.over) {
            parts.push(`${supplies.beacon} ${word}`);
            if (!supplies.runActive) {
                const buyNote = this.shortfallRestockNote(supplies, 'beacon', needed.short);
                if (buyNote) parts.push(buyNote);
            }
        }
        const tiers = this.supplyPickNote(supplies, ['beacon']);
        if (tiers) parts.push(tiers);
        this.setTileStatus(parts.join(' · '), needed.over || !!budget?.clamped);
    }

    /**
     * Put the beacon count back to the floor's default: the player's usual there,
     * or else the automatic "fewest that cover a path to the exit" mode.
     *
     * A count answers a question about the floor in front of you — how many
     * beacons this map is worth — so it is a per-floor override rather than a
     * standing preference. Both the button beside the field and arriving on a
     * new floor clear it.
     *
     * @param {boolean} [announce=false] - Say so in the status line
     * @returns {boolean} Whether a manual count was actually cleared
     */
    resetBeaconCountToAuto(announce = false) {
        const current = Math.max(0, Math.floor(Number(config.getSettingValue('labyrinthBeaconCount', 0)) || 0));
        const minChosen = this.beaconMinChosen();
        config.setSettingValue('labyrinthBeaconCount', 0);
        const countInput = document.querySelector(`.${TILE_CONTROLS_CLASS}-beacon-count`);
        this._beaconAutoShown = null;
        this._beaconMinChosen = null;
        if (countInput) {
            countInput.value = '0';
            this.markBeaconCountManual(countInput);
        }
        this.applyBeaconUsual({ input: countInput });
        if (announce) {
            const usual = this.beaconUsual();
            const changed = current > 0 || minChosen;
            this.setTileStatus(
                usual
                    ? `Beacon count ${changed ? 'back to' : 'already on'} your usual on this floor (${usual.value})`
                    : changed
                      ? 'Beacon count back to the fewest that cover a path (min)'
                      : 'Already on the fewest that cover a path (min)'
            );
        }
        return current > 0;
    }

    /**
     * Highlight a tile as beacon coverage (fill) or a beacon center (outline + label)
     */
    appendBeaconOverlay(cell, isCenter, label, { later = false, title = '' } = {}) {
        const cellStyle = window.getComputedStyle(cell);
        if (cellStyle.position === 'static') {
            cell.style.position = 'relative';
        }
        const overlay = document.createElement('div');
        overlay.className = BEACON_OVERLAY_CLASS;
        if (isCenter) overlay.dataset.beaconCenter = '1';
        if (later) overlay.dataset.beaconLater = '1';
        overlay.style.cssText = isCenter
            ? 'position:absolute; inset:0; border:2px solid #26d0aa; border-radius:6px; ' +
              'pointer-events:none; z-index:8; box-sizing:border-box;'
            : 'position:absolute; inset:0; background:rgba(38,166,154,0.22); border:1px solid rgba(38,166,154,0.45); ' +
              'border-radius:6px; pointer-events:none; z-index:7; box-sizing:border-box;';
        // A beacon planned for later in the floor: the same marker, dashed and dimmed
        if (later) {
            overlay.style.borderStyle = 'dashed';
            // Dimmer than a beacon for now, but still plainly green: 0.08 fill under 0.45 opacity was about 4%
            // green and read as an empty room
            overlay.style.opacity = '0.72';
            if (!isCenter) overlay.style.background = 'rgba(38,166,154,0.14)';
        }
        if (label) {
            const tag = document.createElement('div');
            tag.style.cssText =
                'position:absolute; top:1px; right:1px; padding:0 3px; border-radius:3px; background:#26d0aa; ' +
                'color:#04263f; font-size:8px; font-weight:700; line-height:1.4;';
            tag.textContent = label;
            tag.dataset.beaconTag = '1';
            // The overlay lets clicks through to the room; only the tag takes
            // the pointer so it can carry the now/later tooltip, and a click on
            // it still bubbles up to the room
            if (title) {
                tag.title = title;
                tag.style.pointerEvents = 'auto';
            }
            overlay.appendChild(tag);
        }
        if (!isCenter && this.beaconDotsOn()) overlay.appendChild(this.createBeaconDot(later));
        cell.appendChild(overlay);
        this.placeBeaconTag(cell);
    }

    /** Whether covered rooms carry a corner dot (the Beacon dots switch; on unless turned off) */
    beaconDotsOn() {
        return !!config.getSetting('labyrinthBeaconDots');
    }

    /**
     * The corner dot of a covered room: filled for a beacon placed now, a ring for a later one. It sits at the
     * bottom-left: the top corners hold the path tag and the beacon tag, and the clear badge (bottom-right, or
     * the full-width bottom strip) only exists on revealed rooms while coverage is drawn on unrevealed ones.
     * 6 px on a phone's 32 px tiles, 8 px on a desktop's 46 px tiles.
     * @param {boolean} later - A beacon planned for later in the floor
     * @returns {HTMLElement}
     */
    createBeaconDot(later) {
        const mobile = isMobileMode();
        const size = mobile ? 6 : 8;
        const inset = mobile ? 2 : 3;
        const ring = mobile ? 1.5 : 2;
        const dot = document.createElement('div');
        dot.setAttribute(BEACON_DOT_ATTR, later ? 'later' : 'now');
        dot.style.cssText =
            `position:absolute; left:${inset}px; bottom:${inset}px; width:${size}px; height:${size}px; ` +
            'border-radius:50%; z-index:9; pointer-events:none; box-sizing:border-box; ' +
            (later ? `border:${ring}px solid #26d0aa; background:transparent;` : 'background:#26d0aa;');
        return dot;
    }

    /** Put the dots on the map to match the Beacon dots switch: drawn again when on, removed when off. No replan */
    syncBeaconDots() {
        const on = this.beaconDotsOn();
        document.querySelectorAll(`.${BEACON_OVERLAY_CLASS}:not([data-beacon-center])`).forEach((overlay) => {
            const dot = overlay.querySelector(`[${BEACON_DOT_ATTR}]`);
            if (!on) dot?.remove();
            else if (!dot) overlay.appendChild(this.createBeaconDot(!!overlay.dataset.beaconLater));
        });
    }

    /** Label the settings panel's Step buttons switch to match `labyrinthPathStepper` */
    syncStepButtonsSwitch(button = document.querySelector(`.${TILE_CONTROLS_CLASS}-step-buttons`)) {
        if (!button) return;
        const on = !!config.getSetting('labyrinthPathStepper');
        button.textContent = on ? 'Step buttons: on' : 'Step buttons: off';
        button.style.background = on ? 'rgba(60,180,120,0.85)' : 'rgba(120,134,160,0.85)';
        button.setAttribute('aria-pressed', on ? 'true' : 'false');
    }

    /**
     * Label the gear panel's skip-beacons switch and limit to match their settings. The switch shows its own
     * setting, not whether it applies: with the step buttons off a press must still be seen to flip it
     */
    syncSkipBeaconsControls(
        button = document.querySelector(`.${TILE_CONTROLS_CLASS}-skip-beacons`),
        input = document.querySelector(`.${TILE_CONTROLS_CLASS}-skip-beacons-max`)
    ) {
        const on = config.getSettingValue('labyrinthSkipBeacons', false) === true;
        if (button) {
            button.textContent = on ? 'Skip beacons: on' : 'Skip beacons: off';
            button.style.background = on ? 'rgba(60,180,120,0.85)' : 'rgba(120,134,160,0.85)';
            button.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
        if (input) input.value = String(this.skipMax());
    }

    syncBeaconDotsButton(button = document.querySelector(`.${TILE_CONTROLS_CLASS}-beacon-dots`)) {
        if (!button) return;
        const on = this.beaconDotsOn();
        button.textContent = on ? 'Beacon dots: on' : 'Beacon dots: off';
        button.style.background = on ? 'rgba(60,180,120,0.85)' : 'rgba(120,134,160,0.85)';
        button.setAttribute('aria-pressed', on ? 'true' : 'false');
    }

    /**
     * Keep the beacon tag clear of a path tag. The path word ("Shroud?" is about 36 px) takes the top-left of a
     * 46 px room, so a beacon tag in the top-right corner sat under it; with a path tag present the beacon tag
     * moves to the right edge just below that row, and returns to the corner when there is none.
     * Called after either overlay is drawn, so the order they are drawn in does not matter.
     * @param {HTMLElement} cell - The room tile
     */
    placeBeaconTag(cell) {
        const beaconTag = cell.querySelector(`.${BEACON_OVERLAY_CLASS} [data-beacon-tag]`);
        if (!beaconTag) return;
        const pathTag = cell.querySelector(`.${PATH_OVERLAY_CLASS}:not([data-approach]) > div`);
        // One path-tag row: font size x 1.4 line height + 1 px inset, 8 px on desktop and 6 px on a phone
        const rowBelow = isMobileMode() ? 10 : 13;
        beaconTag.style.top = pathTag ? `${rowBelow}px` : '1px';
        beaconTag.style.right = '1px';
    }

    clearBeaconOverlays() {
        document.querySelectorAll(`.${BEACON_OVERLAY_CLASS}`).forEach((el) => el.remove());
        this._beaconStepPlan = null;
        this._beaconPlanCells = null;
    }

    /**
     * Wipe both recommendation overlays at once, so the bare map can be read
     * without re-running a calculation or switching floors to clear them.
     */
    clearRecommendations() {
        this.clearPathOverlays();
        this.clearBeaconOverlays();
        this._exitBeaconsTried = null;
        this._exitStage = null;
        // A calculation in flight owns the bar
        if (!this.tileCalcRunning) this.setTileProgress(0);
        this.setTileStatus('Path and beacons cleared');
    }

    /**
     * Remove beacon plan indicators once their rooms are revealed: coverage
     * fills clear room by room, and a numbered center marker clears when every
     * room it was planned to reveal is revealed — i.e. that beacon has been
     * used (or made redundant by torches/other beacons).
     */
    pruneUsedBeaconOverlays() {
        const state = this._beaconPlanCells;
        if (!state || !this.roomData) return;
        const flat = this.roomData.flat();
        if (!flat.length) return;
        const cells = this.findRoomGridCells(flat.length);
        if (cells.length !== flat.length) return;

        const isRevealed = (i) => isRoomRevealed(flat[i]);

        state.fills = state.fills.filter((i) => {
            if (!isRevealed(i)) return true;
            cells[i]
                ?.querySelectorAll(`.${BEACON_OVERLAY_CLASS}:not([data-beacon-center])`)
                .forEach((el) => el.remove());
            return false;
        });
        state.centers = state.centers.filter((center) => {
            if (center.watch.length > 0 && !center.watch.every(isRevealed)) return true;
            cells[center.idx]
                ?.querySelectorAll(`.${BEACON_OVERLAY_CLASS}[data-beacon-center]`)
                .forEach((el) => el.remove());
            return false;
        });
        if (!state.fills.length && !state.centers.length) {
            this._beaconPlanCells = null;
        }
    }

    /**
     * Remove path outlines from rooms that have been cleared since the route
     * was computed, so the highlight tracks remaining progress
     */
    pruneClearedPathOverlays() {
        if (!this.roomData) return;
        const flatRooms = this.roomData.flat();
        if (!flatRooms.length) return;
        const cells = this.findRoomGridCells(flatRooms.length);
        if (cells.length !== flatRooms.length) return;

        for (let i = 0; i < flatRooms.length; i++) {
            if (!flatRooms[i]?.isCleared) continue;
            // Every approach room is a cleared room — that is what makes it
            // free to walk — so clearing progress is no reason to rub one out
            cells[i]?.querySelector(`.${PATH_OVERLAY_CLASS}:not([data-approach])`)?.remove();
        }
    }

    /**
     * Revealed rooms and the run's beacon stock, for spotting a beacon reveal. The exit is not counted: what it
     * is was known before, so seeing it changes no route.
     * @param {Array} roomData - roomData rows
     * @param {Object|null} labyrinth - The labyrinth state the rows came with
     * @returns {{ revealed: number, beacons: number|null }}
     */
    revealSnapshot(roomData, labyrinth) {
        const flat = Array.isArray(roomData) ? roomData.flat() : [];
        const stock = readRunSupplyCounts(
            labyrinth,
            resolveSupplyHrids(dataManager.getInitClientData()?.itemDetailMap)
        );
        return {
            revealed: flat.filter((room, i) => i !== flat.length - 1 && isRoomRevealed(room)).length,
            beacons: stock.known ? stock.beacon : null,
        };
    }

    /**
     * Work out the path once a beacon has revealed rooms, whether or not one
     * is on the map yet: the reveal is what a path waits for. One run per
     * reveal burst: a pending run absorbs every reveal that lands before it
     * fires. Never once a calculation is cancelled, and behind a room
     * calculation in progress (it queues as a Path press would, without the
     * press's toggle).
     */
    scheduleAutoPath(reason = 'beacon') {
        if (!config.getSetting('labyrinthAutoPath')) return;
        // A room clear's reveal has its own switch, under the Auto-path one; a supply count change
        // (mostly the torch a room clear spends) follows the same switch
        if (reason !== 'beacon' && !config.getSetting('labyrinthAutoPathOnReveal')) return;
        if (this.autoPathTimer) {
            // A beacon landing on a pending reveal makes it a beacon's: the reveal switch no longer gates it
            if (reason === 'beacon') this._autoPathReason = 'beacon';
            this.markStepPlanStale();
            return;
        }
        this._autoPathReason = reason;
        const floor = this.currentFloor;
        const characterId = dataManager.getCurrentCharacterId();
        this.autoPathTimer = setTimeout(() => {
            this.autoPathTimer = null;
            const firedFor = this._autoPathReason || 'beacon';
            // Every way out below that starts no path gives the held step buttons back
            if (
                !config.getSetting('labyrinthAutoPath') ||
                (firedFor !== 'beacon' && !config.getSetting('labyrinthAutoPathOnReveal')) ||
                // The floor and the character still the ones the reveal was about
                this.currentFloor !== floor ||
                dataManager.getCurrentCharacterId() !== characterId ||
                !this.roomData
            ) {
                this.settleStepHold();
                return;
            }
            if (this.pathCalcRunning) {
                // The path in flight read the grid from before the reveal
                this.scheduleAutoPath(firedFor);
                return;
            }
            if (this.tileCalcRunning || this.autoTileTimer) {
                // The room calculation the reveal set off runs first; the path
                // follows it once, and a cancel of it withdraws this too. A
                // wait a Path press already queued stays that press's.
                if (!this._pathQueued) {
                    this._pathQueued = true;
                    this._pathQueuedAuto = true;
                    this._pathQueuedReason = firedFor;
                } else if (this._pathQueuedAuto && firedFor === 'beacon') {
                    // A beacon landing on a queued automatic path makes it a beacon's, as for a pending timer
                    this._pathQueuedReason = 'beacon';
                }
                this.setPathButtonRunning(false);
                return;
            }
            this.runPathCalculation();
        }, AUTO_PATH_DELAY_MS);
        this.markStepPlanStale();
    }

    /**
     * The counts a plan may be held to: only a reading of the run's own stock (or, between runs, the bag),
     * and only the kinds it actually saw. A bag standing in for a run's unread stock (`stale`) and a kind
     * the payload or Supplies row did not name come back null: not a limit, so the plan is today's and
     * only the warning speaks, as before.
     * @param {Object} supplies - getSupplyCounts() result
     * @returns {{known: boolean, torch: number|null, shroud: number|null, beacon: number|null}}
     */
    planningSupplies(supplies) {
        const known = !!supplies?.known && !supplies.stale;
        const pick = (kind) => (known && supplies.named?.[kind] !== false ? supplies[kind] : null);
        return { known, torch: pick('torch'), shroud: pick('shroud'), beacon: pick('beacon') };
    }

    /**
     * Torches and shrouds held beyond what the stored plan still needs (negative when short): the
     * plan's uncleared rooms, the Shroud step's rooms costing a shroud and the rest a torch.
     * Null when no plan for this floor and character is stored; a kind with no count is null.
     * @param {Object} supplies - planningSupplies() result
     * @returns {{torch: number|null, shroud: number|null}|null}
     */
    planSupplySlack(supplies) {
        const plan = this._shroudStepPlan;
        if (!plan || !this.roomData) return null;
        if (plan.floor !== this.currentFloor || plan.characterId !== (dataManager.getCurrentCharacterId() ?? null)) {
            return null;
        }
        const flat = this.roomData.flat();
        const shrouded = new Set(plan.targets.map((t) => t.idx));
        // The room being run now was paid for on entry: a torch spent there is not a torch short
        const paid = this.paidRoomIndex(plan.cols);
        let torch = 0;
        let shroud = 0;
        for (const idx of plan.route) {
            if (idx === LABYRINTH_ENTRANCE || flat[idx]?.isCleared) continue;
            if (idx === paid && !shrouded.has(idx)) continue;
            if (shrouded.has(idx)) shroud++;
            else torch++;
        }
        return {
            torch: supplies.torch === null ? null : supplies.torch - torch,
            shroud: supplies.shroud === null ? null : supplies.shroud - shroud,
        };
    }

    /**
     * The room being run now, while it is still uncleared: its torch was spent on entry, so neither the
     * plan nor the supply check charges it again. -1 when no room is being run.
     * @param {number} cols - Grid width
     * @returns {number}
     */
    paidRoomIndex(cols) {
        const idx = this.currentRoomIndex(cols);
        if (idx <= LABYRINTH_ENTRANCE) return -1;
        return this.roomData?.flat()[idx]?.isCleared ? -1 : idx;
    }

    /**
     * Show the Path's status line, worded for a torch count, and keep how to word it again: the count
     * changes as rooms are entered, and a line still on screen is redrawn with the count held now.
     * @param {Function} render - (torches held) => { text, warn }
     * @param {number} torches - The count held now
     */
    showPathStatus(render, torches) {
        const { text, warn } = render(torches);
        this.setTileStatus(text, warn);
        this._pathStatus = {
            render,
            text,
            floor: this.currentFloor,
            characterId: dataManager.getCurrentCharacterId() ?? null,
        };
    }

    /** Redraw the Path's status line with the torches held now, when it is still the line on screen */
    refreshPathStatus(torches) {
        const shown = this._pathStatus;
        if (!shown || shown.floor !== this.currentFloor) return;
        if (shown.characterId !== (dataManager.getCurrentCharacterId() ?? null)) return;
        const status = document.querySelector(`.${TILE_CONTROLS_CLASS}-status`);
        if (status?.textContent !== shown.text) return;
        this.showPathStatus(shown.render, torches);
    }

    /**
     * The held counts as one comparable value, and the floor and character they were read on.
     * @param {Object} supplies - planningSupplies() result
     * @returns {{key: string, sig: string}}
     */
    supplySignature(supplies) {
        return {
            key: `${this.currentFloor}:${dataManager.getCurrentCharacterId() ?? null}`,
            sig: `${!!supplies.known}:${supplies.torch}:${supplies.shroud}:${supplies.beacon}`,
            beacon: supplies.beacon,
        };
    }

    /**
     * Record what the plan just drawn was planned against.
     * @param {Object} supplies - planningSupplies() result the plan used
     * @param {boolean} limited - The plan was cut to, or falls short of, what is held
     */
    markPlanSupplies(supplies, limited) {
        // The counts the plan used are the baseline the next change is measured from
        this._supplySig = this.supplySignature(supplies);
        this._planSupplyMark = {
            floor: this.currentFloor,
            characterId: dataManager.getCurrentCharacterId() ?? null,
            known: !!supplies.known,
            torch: supplies.torch,
            shroud: supplies.shroud,
            limited,
            slack: supplies.known ? this.planSupplySlack(supplies) : null,
        };
    }

    /**
     * The held torches, shrouds or beacons may have changed (checked on every labyrinth message, which is
     * what carries the run's own stock): when they did, and the plan on this floor no longer fits what
     * is held, re-path as a reveal would. The bag is not watched: mid-run it only stands in for a stock
     * the payload did not carry (`stale`, never a limit), and between runs there is no floor to plan.
     *
     * The plan's own spending never re-paths: a room entered spends the torch the plan counted for it,
     * so what is held and what the plan still needs fall together. Only a change that moves the
     * difference re-paths — the plan can no longer be finished (and was not already that short), or
     * more is held than a plan cut down to the supplies had. A count first seen, a new floor or
     * character, a run that has ended and a floor with no plan drawn are only recorded.
     */
    onSupplyCountsMaybeChanged() {
        if (!this.currentFloor || !this.roomData) return;
        const reading = this.getSupplyCounts();
        if (!reading.runActive) return;
        const supplies = this.planningSupplies(reading);
        const characterId = dataManager.getCurrentCharacterId() ?? null;
        const now = this.supplySignature(supplies);
        const last = this._supplySig;
        this._supplySig = now;
        if (!last || last.key !== now.key || last.sig === now.sig) return;
        if (now.beacon !== last.beacon && this.beaconChangeMatters(supplies)) this.rerunBeaconPlanIfShown();
        const mark = this._planSupplyMark;
        if (mark && mark.floor === this.currentFloor && mark.characterId === characterId) {
            if (this.supplyChangeMatters(mark, supplies)) this.scheduleAutoPath('supply');
        }
        // No re-path coming: the plan stands, and its line says how many torches are held now
        if (!this.repathPending() && supplies.torch !== null) this.refreshPathStatus(supplies.torch);
    }

    /**
     * Whether a change in the beacons held makes the Beacons plan on screen out of date: a set count
     * was clamped to what was held and more is held now, or fewer are held than the plan still has to
     * place. A beacon placed as planned never re-plans: its marker goes as the count drops. Under the
     * same switches as the supply re-path.
     * @param {Object} supplies - planningSupplies() result now
     * @returns {boolean}
     */
    beaconChangeMatters(supplies) {
        if (!config.getSetting('labyrinthAutoPath') || !config.getSetting('labyrinthAutoPathOnReveal')) return false;
        const drawn = this._beaconDrawBudget;
        const cells = this._beaconPlanCells;
        if (!drawn || !cells || supplies.beacon === null) return false;
        if (drawn.floor !== this.currentFloor || drawn.characterId !== (dataManager.getCurrentCharacterId() ?? null)) {
            return false;
        }
        const toPlace = cells.centers.filter((c) => !c.later).length;
        return supplies.beacon < toPlace || (drawn.clamped && supplies.beacon > drawn.owned);
    }

    /**
     * Whether held counts that changed make the plan drawn against `mark` out of date.
     * @param {Object} mark - markPlanSupplies record
     * @param {Object} supplies - planningSupplies() result now
     * @returns {boolean}
     */
    supplyChangeMatters(mark, supplies) {
        if (!!supplies.known !== mark.known) return true;
        if (!supplies.known) return false;
        const slack = this.planSupplySlack(supplies);
        // A kind seen now and not before (or the reverse) changes what the plan may be held to
        for (const kind of ['torch', 'shroud']) {
            if ((supplies[kind] === null) !== (mark[kind] === null)) return true;
        }
        if (!slack || !mark.slack) {
            // Nothing drawn for the exit (out of reach): more held may now reach it
            const more = (kind) => supplies[kind] !== null && supplies[kind] > mark[kind];
            return mark.limited && (more('torch') || more('shroud'));
        }
        for (const kind of ['torch', 'shroud']) {
            if (slack[kind] === null || mark.slack[kind] === null) continue;
            if (slack[kind] < 0 && slack[kind] !== mark.slack[kind]) return true;
            if (mark.limited && slack[kind] > mark.slack[kind]) return true;
        }
        return false;
    }

    /**
     * Whether the path Auto-path queued behind a room calculation was a room-clear reveal's and that
     * option has been turned off since. A manual press's queue (`_pathQueuedAuto` false) and a
     * beacon's are never withdrawn by it.
     */
    revealQueueWithdrawn() {
        return (
            !!this._pathQueuedAuto &&
            this._pathQueuedReason !== 'beacon' &&
            !config.getSetting('labyrinthAutoPathOnReveal')
        );
    }

    /** The reveal option went off: drop a pending or queued reveal-triggered path, keep beacon and manual ones */
    withdrawRevealAutoPath() {
        // A supply change's re-path rides the same switch as a reveal's
        const pendingReveal = this.autoPathTimer && this._autoPathReason !== 'beacon';
        const queuedReveal = this._pathQueuedAuto && this._pathQueuedReason !== 'beacon';
        if (pendingReveal || queuedReveal) this.cancelAutoPath();
    }

    /** Drop a pending automatic re-path, and an automatic one queued behind a room calculation */
    cancelAutoPath() {
        if (this.autoPathTimer) clearTimeout(this.autoPathTimer);
        this.autoPathTimer = null;
        this._autoPathReason = null;
        // A path Auto-path queued behind a room calculation is withdrawn with
        // it; one a Path press queued is left to run
        if (this._pathQueuedAuto) {
            this._pathQueuedAuto = false;
            this._pathQueued = false;
            this.setPathButtonRunning(!!this.pathCalcRunning);
        }
        this.settleStepHold();
    }

    /**
     * The Path button's state: idle, running, or waiting behind a floor
     * calculation. A waiting button stays enabled, because pressing it again is
     * how the wait is withdrawn.
     * @param {boolean} running - Whether a path calculation is in flight
     */
    setPathButtonRunning(running) {
        const btn = document.querySelector(`.${TILE_CONTROLS_CLASS}-path-button`);
        if (btn) {
            const queued = !running && !!this._pathQueued;
            if (btn.dataset.baseTitle === undefined) btn.dataset.baseTitle = btn.title;
            btn.disabled = running;
            btn.textContent = running ? 'Pathing...' : queued ? 'Path (waiting...)' : 'Path';
            btn.title = queued
                ? 'Waiting for the room calculation to finish, then paths once. Press again to cancel.'
                : btn.dataset.baseTitle;
            btn.style.opacity = running || queued ? '0.75' : '1';
        }
        this.settleStepHold();
    }

    /**
     * Overlay a clear-chance badge in the corner of a run grid tile
     */
    /**
     * Remove a tile badge and drop its cell's preview binding so cleared or
     * reset tiles stop showing hover tooltips
     * @param {HTMLElement} badge - Badge element inside a tile cell
     */
    removeTileBadge(badge) {
        const cell = badge.parentElement;
        if (cell) cell.__mwiPreviewResult = null;
        badge.remove();
    }

    appendTileBadge(cell, result) {
        cell.querySelector(`.${TILE_BADGE_CLASS}`)?.remove();

        const chance = Math.min(1, Math.max(0, result.clearChance ?? 0));
        const pct = Math.round(chance * 100);

        // On a phone a room is 32 px wide at grid scale 1 and the browser inflates tiny fonts
        // (text-size-adjust), so pin the inflation off and drop the fonts a step. The box is capped at the
        // room's width, and on one line "100% 19s" (30 px of text) spilled out of its left side. An ellipsis
        // was tried and rejected (it cut the seconds down to a stray digit), and two rows were rejected as
        // untidy. So on a phone the badge is a strip across the room's full width, with the "%" sign
        // dropped and a "|" between the numbers, since at this size "100 7s" read as "1007s". The widest
        // reading, "100|999+", measured 30 px in the 32 px strip. The room's hover preview shows the full
        // "%" reading.
        //
        // Desktop keeps its corner badge with the "%" sign, until the text is too long for the tile. A tile is
        // 2.875rem (46 px) at grid scale 1, so the corner badge has 44 px less 6 px of padding, and "100% 102s" /
        // "100% 999+" (about 42 px of text at 9 px and 8 px) ran past both edges. The grid scale is a CSS zoom
        // over the tile and the badge together, so the ratio holds at 75% and every other scale and nothing
        // needs measuring. The length decides (see badgeNeedsStrip): a long reading takes the phone's strip
        // form, "100|102s" at the desktop fonts, about 36 px in the 46 px tile.
        const mobile = isMobileMode();
        const etaText = this.formatEtaSeconds(result.expectedSeconds ?? result.avgFightSeconds, pct);
        const strip = mobile || badgeNeedsStrip(pct, etaText);
        const badge = document.createElement('div');
        badge.className = TILE_BADGE_CLASS;
        badge.style.cssText =
            (strip
                ? 'position:absolute; left:0; right:0; bottom:0; z-index:9; width:100%; max-width:100%; padding:1px; ' +
                  'border-radius:0 0 3px 3px; box-sizing:border-box; display:flex; align-items:baseline; ' +
                  'justify-content:center; gap:1px; '
                : 'position:absolute; right:1px; bottom:1px; z-index:9; max-width:calc(100% - 2px); padding:1px 3px; ' +
                  'border-radius:3px; box-sizing:border-box; display:flex; align-items:baseline; ' +
                  'justify-content:flex-end; gap:2px; ') +
            'white-space:nowrap; color:#fff; text-shadow:0 1px 1px rgba(0,0,0,0.55); pointer-events:auto; ' +
            '-webkit-text-size-adjust:100%; text-size-adjust:100%; ' +
            `background:${this.getTileBadgeColor(chance)};`;

        const chanceSpan = document.createElement('span');
        chanceSpan.style.cssText = `font-size:${mobile ? 7 : 9}px; font-weight:700; line-height:1; flex:0 0 auto;`;
        chanceSpan.textContent = strip ? `${pct}` : `${pct}%`;

        const etaSpan = document.createElement('span');
        etaSpan.style.cssText = `font-size:${mobile ? 6 : 8}px; font-weight:600; line-height:1; opacity:0.95; flex:0 0 auto;`;
        etaSpan.textContent = etaText;

        badge.appendChild(chanceSpan);
        if (strip) {
            const separator = document.createElement('span');
            separator.style.cssText = 'font-size:6px; line-height:1; opacity:0.7; flex:0 0 auto;';
            separator.textContent = '|';
            badge.appendChild(separator);
        }
        badge.appendChild(etaSpan);

        // Rich preview for every tile type, triggered from anywhere in the tile
        this.bindPreview(cell, result);

        const cellStyle = window.getComputedStyle(cell);
        if (cellStyle.position === 'static') {
            cell.style.position = 'relative';
        }
        cell.appendChild(badge);
    }

    getTileBadgeColor(clearChance) {
        if (clearChance >= 0.95) return '#1fbf60';
        if (clearChance >= 0.8) return '#77b82a';
        if (clearChance >= 0.6) return '#d2ac19';
        if (clearChance >= 0.4) return '#d27a1f';
        return '#d84b4b';
    }

    formatEtaSeconds(expectedSeconds, pct) {
        if (pct === 0 || !Number.isFinite(expectedSeconds)) return '999+';
        const seconds = Math.max(0, Math.ceil(expectedSeconds));
        return seconds > 999 ? '999+' : `${seconds}s`;
    }

    findRoomByMonsterHrid(monsterHrid) {
        if (!this.roomData) return null;
        for (const row of this.roomData) {
            for (const cell of row) {
                if (cell && cell.monsterHrid === monsterHrid) {
                    return cell;
                }
            }
        }
        return null;
    }

    /**
     * Inject clear rate overlays onto visible labyrinth room cells
     */
    injectOverlays() {
        const cells = document.querySelectorAll('[class*="LabyrinthPanel_skipThreshold"]');
        // Whatever badge the preview is anchored to is about to be torn down
        // (or already has been, if this call is the one finding zero cells
        // left) — hide it before it can start showing over whatever replaced
        // the table, rather than leaving that to the watchdog's next tick
        this.hidePreview();
        if (!cells.length) return;

        document.querySelectorAll(`.${BADGE_CLASS}`).forEach((el) => el.remove());
        this.simQueue = [];

        for (const cell of cells) {
            const roomHrid = this.extractRoomHrid(cell);
            if (!roomHrid) continue;

            const isSkill = roomHrid.startsWith('/skills/');
            const isMonster = roomHrid.startsWith('/monsters/');
            if (!isSkill && !isMonster) continue;

            if (isSkill) {
                // The skip-threshold table is a skill-level plan — "what my
                // threshold clears" — not a readout of the run you happen to be
                // in. Always sim the level the threshold implies (effective level
                // + threshold − 1), never the live room's, or the badges swing to
                // whatever the current labyrinth rolled and stop answering the
                // question the table asks.
                const roomLevel = this.getTargetRoomLevel(roomHrid);
                if (!roomLevel || roomLevel <= 0) continue;

                const isEnhancing = roomHrid === '/skills/enhancing';
                const result = isEnhancing
                    ? this.computeEnhancingClear(roomLevel)
                    : this.computeSkillingClear(roomHrid, roomLevel);

                if (!result) continue;
                this.appendBadge(cell, result, roomLevel);
            } else {
                // Skill-level plan, not the live run — see the skilling branch.
                const roomLevel = this.getCombatSkipRoomLevel(roomHrid);
                if (!roomLevel || roomLevel <= 0) continue;

                // Under the Automation tab's own precision, which is what the
                // queue below sims and stores at. Looking up under the map's
                // instead missed every entry whenever the two settings differ,
                // so every redraw re-simmed every combat row from scratch.
                const cached = this.getCachedCombatResult(roomHrid, roomLevel, this.getAutomationSimPrecisionPct());
                if (cached) {
                    this.appendBadge(cell, cached, roomLevel);
                } else {
                    const badge = this.appendPlaceholderBadge(cell);
                    this.queueCombatSim(roomHrid, roomLevel, badge);
                }
            }
        }

        this.processSimQueue();
        this.injectRecommendControls();
        this.injectRecommendationBadges();
    }

    appendBadge(cell, result, roomLevel) {
        const badge = document.createElement('span');
        badge.className = BADGE_CLASS;
        badge.style.cssText = 'font-size:0.7rem; white-space:nowrap;';
        this.decorateBadge(badge, result, roomLevel);
        getAnnotationContainer(cell).appendChild(badge);
        return badge;
    }

    /**
     * Apply text (with max reachable floor), color, and hover preview to a badge
     */
    decorateBadge(badge, result, roomLevel) {
        badge.style.color = this.getBadgeColor(result.clearChance);
        const pct = Math.round(result.clearChance * 100);
        const timeText = this.formatTime(result.expectedSeconds);
        const maxFloor = Math.floor((roomLevel || 0) / 20);
        const floorText = maxFloor >= 1 ? `F${maxFloor} · ` : '';
        badge.textContent = pct >= 100 ? `${floorText}${timeText}` : `${floorText}${pct}% ${timeText}`;

        // Every room type gets the full card. Combat rows used to fall back to a
        // three-line title while the skilling rows beside them showed a dozen
        // figures — and a fight is the row where the detail is hardest to get at
        // any other way, since its numbers come out of a simulation rather than
        // off the screen.
        badge.removeAttribute('title');
        this.bindPreview(badge, result);
    }

    appendPlaceholderBadge(cell) {
        const badge = document.createElement('span');
        badge.className = BADGE_CLASS;
        badge.style.cssText = 'font-size:0.7rem; white-space:nowrap; color:#999;';
        badge.textContent = '...';
        badge.title = 'Simulating combat...';
        getAnnotationContainer(cell).appendChild(badge);
        return badge;
    }

    updateBadge(badge, result, roomLevel) {
        this.decorateBadge(badge, result, roomLevel);
    }

    /**
     * Extract skill HRID from a skip threshold cell's row
     */
    extractRoomHrid(cell) {
        try {
            const row = cell.closest('tr');
            if (!row) return null;

            const useEl = row.querySelector('[class*="LabyrinthPanel_roomLabel"] use');
            if (!useEl) return null;

            const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href');
            if (!href) return null;

            const slug = href.split('#')[1];
            if (!slug) return null;

            if (href.includes('skills_sprite')) {
                return `/skills/${slug}`;
            }
            return `/monsters/${slug}`;
        } catch {
            return null;
        }
    }

    /**
     * Bind hover preview events to a badge (result stored on the element so
     * updates replace content without re-binding listeners)
     */
    bindPreview(badge, result) {
        badge.__mwiPreviewResult = result;
        if (badge.__mwiPreviewBound) return;
        badge.__mwiPreviewBound = true;
        badge.style.cursor = 'help';
        const show = (e) => {
            const res = badge.__mwiPreviewResult;
            if (!res) return;
            this.showPreview(res, e.clientX, e.clientY, badge);
        };
        badge.addEventListener('mouseenter', show);
        badge.addEventListener('mousemove', show);
        badge.addEventListener('mouseleave', () => this.hidePreview());
        badge.addEventListener('contextmenu', (e) => {
            const res = badge.__mwiPreviewResult;
            if (!res) return;
            // A long press on a phone fires contextmenu. Treat the hold like a tap (the info preview, which
            // carries the "Open in sim" button) instead of opening the sim, and suppress the browser's own
            // long-press menu. The lifted finger raises no pointerdown, so _armPreviewDismiss keeps it open.
            if (hasCoarsePointer()) {
                e.preventDefault();
                this.showPreview(res, e.clientX, e.clientY, badge);
                this._armPreviewDismiss(badge);
                return;
            }
            if (!this.canOpenSim(res)) return;
            e.preventDefault();
            this.openSimFromPreview(res);
        });
        // A tap is the touch equivalent of hovering: no mouseenter ever fires,
        // so without this the preview simply does not exist on a phone. The
        // right-click path lives in the preview itself as a tappable action.
        badge.addEventListener('click', (e) => {
            if (!hasCoarsePointer()) return;
            const res = badge.__mwiPreviewResult;
            if (!res) return;
            e.preventDefault();
            e.stopPropagation();
            this.showPreview(res, e.clientX, e.clientY, badge);
            this._armPreviewDismiss(badge);
        });
    }

    /**
     * Whether a preview result carries enough to preconfigure the simulator
     * @param {Object} res - A preview result
     * @returns {boolean}
     */
    canOpenSim(res) {
        const hrid = res.type === 'combat' ? res.monsterHrid : res.skillHrid;
        return Boolean(hrid) && Boolean(document.querySelector('.toolasha-lab-sim-btn'));
    }

    /**
     * Open the lab simulator preconfigured from a preview result: combat tiles
     * select the monster (applying its assigned loadout) at the tile's room
     * level; skilling tiles open the Skilling tab at that level.
     * @param {Object} res - A preview result
     */
    openSimFromPreview(res) {
        const simButton = document.querySelector('.toolasha-lab-sim-btn');
        if (!simButton) return;
        const isCombat = res.type === 'combat';
        const panel = document.getElementById('mwi-lab-sim-panel');
        if (!panel || panel.style.display === 'none') {
            simButton.click();
        }
        document.dispatchEvent(
            new CustomEvent('mwi-labsim-open', {
                detail: isCombat
                    ? { monsterHrid: res.monsterHrid, roomLevel: res.roomLevel }
                    : { skillHrid: res.skillHrid, roomLevel: res.roomLevel },
            })
        );
        this.hidePreview();
    }

    /**
     * Hide the tap-opened preview when the next press lands outside it.
     * Hover previews need none of this — mouseleave does the job.
     * @param {HTMLElement} badge - The badge the preview belongs to
     */
    _armPreviewDismiss(badge) {
        if (this._previewDismiss) return;
        this._previewDismiss = (e) => {
            const el = document.getElementById(PREVIEW_ID);
            if ((el && el.contains(e.target)) || badge.contains(e.target)) return;
            this.hidePreview();
        };
        document.addEventListener('pointerdown', this._previewDismiss, true);
    }

    /**
     * Get or create the shared preview tooltip element
     */
    ensurePreviewEl() {
        let el = document.getElementById(PREVIEW_ID);
        if (!el) {
            el = document.createElement('div');
            el.id = PREVIEW_ID;
            el.style.cssText =
                'position:fixed; min-width:180px; max-width:260px; padding:6px 9px; border-radius:6px; ' +
                'border:1px solid rgba(128,170,255,0.45); background:rgba(12,16,24,0.96); color:#f2f7ff; ' +
                `font-size:11px; line-height:1.4; pointer-events:none; display:none; z-index:${config.Z_NOTIFICATION};`;
            markToolashaSurface(el, 'popover');
            document.body.appendChild(el);
        }
        return el;
    }

    /**
     * Show the rich preview for a skilling/enhancing result near the cursor
     *
     * @param {Object} result - What to render
     * @param {number} x - Cursor X
     * @param {number} y - Cursor Y
     * @param {HTMLElement} [anchor] - The badge or tile the preview is for,
     *   remembered so the watchdog can tell an orphaned preview from a live
     *   one — see `_previewWatchdogTick`
     */
    showPreview(result, x, y, anchor = null) {
        const el = this.ensurePreviewEl();
        if (this._previewFor !== result) {
            this.renderPreviewContent(el, result);
            this._appendTouchAction(el, result);
            this._previewFor = result;
        }
        this._previewAnchor = anchor || null;
        this._startPreviewWatchdog();
        // Interactive only on touch, where it holds the open-in-sim action; a
        // hover tooltip that catches the pointer would fire mouseleave on the
        // badge under it and dismiss itself
        el.style.pointerEvents = hasCoarsePointer() ? 'auto' : 'none';
        el.style.display = 'block';

        const offset = 12;
        const margin = 8;
        const width = el.offsetWidth || 200;
        const height = el.offsetHeight || 150;
        let left = x + offset;
        let top = y + offset;
        if (left + width + margin > window.innerWidth) {
            left = Math.max(margin, x - width - offset);
        }
        if (top + height + margin > window.innerHeight) {
            top = Math.max(margin, y - height - offset);
        }
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
    }

    hidePreview() {
        const el = document.getElementById(PREVIEW_ID);
        if (el) el.style.display = 'none';
        this._previewFor = null;
        this._previewAnchor = null;
        this._stopPreviewWatchdog();
        if (this._previewDismiss) {
            document.removeEventListener('pointerdown', this._previewDismiss, true);
            this._previewDismiss = null;
        }
    }

    /**
     * The orphan this whole mechanism exists to catch: a preview shown for a
     * badge that React then yanked out from under it — leaving the tab, a
     * floor changing, the panel switching — none of which fire `mouseleave`
     * on a node that is simply gone. `mouseleave` only ever fires for a
     * pointer that is still moving over a document the node is still part of;
     * a removed node gets no event at all, hover or otherwise.
     *
     * Cheap on purpose: this only ever does work while a preview is visible,
     * and the check itself is a single `isConnected` read — no querying, no
     * MutationObserver watching the whole subtree for a departure it could
     * instead just ask about on a slow, bounded interval.
     */
    _previewWatchdogTick() {
        const el = document.getElementById(PREVIEW_ID);
        if (!el || el.style.display === 'none') return;
        if (this._previewAnchor && !this._previewAnchor.isConnected) this.hidePreview();
    }

    /**
     * Catches what the direct hidePreview() calls cannot: the grid
     * disappearing with no further labyrinth_updated message to react to at
     * all, e.g. navigating from the grid to the Labyrinth info tab mid-run.
     * Runs only while a preview is showing — see `_previewWatchdogTick`.
     */
    _startPreviewWatchdog() {
        if (this._previewWatchdog) return;
        this._previewWatchdog = setInterval(() => this._previewWatchdogTick(), PREVIEW_WATCHDOG_MS);
    }

    _stopPreviewWatchdog() {
        if (!this._previewWatchdog) return;
        clearInterval(this._previewWatchdog);
        this._previewWatchdog = null;
    }

    /**
     * The tappable stand-in for right-click, appended after whichever branch
     * of renderPreviewContent built the rows.
     * @param {HTMLElement} el - The preview element
     * @param {Object} result - The preview result the button acts on
     */
    _appendTouchAction(el, result) {
        if (!hasCoarsePointer() || !this.canOpenSim(result)) return;
        const action = document.createElement('button');
        action.textContent = 'Open in sim →';
        action.style.cssText =
            'display:block; width:100%; margin-top:6px; padding:6px 8px; border-radius:4px; ' +
            'border:1px solid rgba(128,170,255,0.45); background:rgba(77,151,255,0.18); color:#9ec4ff; ' +
            'font-size:11px; font-weight:700; cursor:pointer;';
        action.addEventListener('click', (e) => {
            e.stopPropagation();
            this.openSimFromPreview(result);
        });
        el.appendChild(action);
    }

    /**
     * Build the preview tooltip content for a skilling/enhancing result
     */
    renderPreviewContent(el, result) {
        el.textContent = '';
        const pct = (v) => `${(Math.min(1, Math.max(0, v)) * 100).toFixed(1)}%`;
        const deltaPct = (v) => `+${(Math.max(0, v) * 100).toFixed(2)}%`;

        const titleText =
            result.type === 'combat'
                ? `${result.monsterName}`
                : `${result.type === 'enhancing' ? 'Enhancing' : 'Skilling'} Room Preview`;
        const title = document.createElement('div');
        title.style.cssText = 'margin-bottom:4px; font-weight:700; color:#9ec4ff;';
        title.textContent = titleText;
        el.appendChild(title);

        const addRow = (label, value, title) => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex; justify-content:space-between; gap:10px; white-space:nowrap;';
            if (title) row.title = title;
            const labelEl = document.createElement('span');
            labelEl.style.opacity = '0.75';
            labelEl.textContent = label;
            const valueEl = document.createElement('span');
            valueEl.style.fontWeight = '700';
            valueEl.textContent = value;
            row.appendChild(labelEl);
            row.appendChild(valueEl);
            el.appendChild(row);
        };

        if (result.type === 'combat') {
            this.renderCombatPreviewRows(addRow, result);
            this._appendCacheAgeNote(el, result);
            return;
        }

        // Laid out row for row against the combat tooltip: the clear chance
        // first, one room-specific row where combat counts its fights, then the
        // forecast pair, so the same figure sits on the same line of both
        addRow(
            CLEAR_CHANCE_LABEL,
            Number.isFinite(result.clearChance) ? `${(result.clearChance * 100).toFixed(1)}%` : '—'
        );
        if (result.type === 'enhancing') {
            addRow('Target Enhancement', `+${result.targetLevel}`);
        } else {
            const raw = result.workPower;
            const floored = result.progressPerSuccess;
            addRow(
                'Work Power',
                Math.abs(raw - floored) < 1e-9 ? raw.toFixed(2) : `${raw.toFixed(2)} \u2192 ${floored}`
            );
        }
        this.appendForecastRows(addRow, result);
        addRow('Success Rate', pct(result.successChance));
        addRow('Double Progress', pct(result.doubleChance));
        addRow('Actions in 2m', `${result.attempts}`);
        addRow('Action Duration', `${result.actionSeconds.toFixed(2)}s`);
        if (result.xpPerRoom) {
            addRow('EXP / Room', `${result.xpPerRoom.toFixed(1)}`);
        }
        if (result.xpPerHour > 0) {
            addRow('EXP / Hour', `${(result.xpPerHour / 1000).toFixed(1)}K`);
        }
        if (result.type !== 'enhancing') {
            addRow(
                'Efficiency for -1 Progress',
                result.efficiencyDelta === null ? 'Already optimal' : deltaPct(result.efficiencyDelta)
            );
        }
        if (Number.isFinite(result.speedDelta)) {
            addRow('Speed for +1 Action', deltaPct(result.speedDelta));
        }
        if (Number.isFinite(result.nextLevelClearChance)) {
            addRow('Next Level Clear %', pct(result.nextLevelClearChance));
        }
        if (result.type !== 'enhancing') {
            addRow(
                'Efficiency Tier Clear %',
                Number.isFinite(result.efficiencyTierClearChance)
                    ? pct(result.efficiencyTierClearChance)
                    : 'Already optimal'
            );
        }
        if (Number.isFinite(result.speedTierClearChance)) {
            addRow('Speed Tier Clear %', pct(result.speedTierClearChance));
        }
        if (Number.isFinite(result.nextSuccessUpgradeClearChance)) {
            addRow('Next Success Upgrade', pct(result.nextSuccessUpgradeClearChance));
        }
        if (Number.isFinite(result.nextDoubleUpgradeClearChance)) {
            addRow('Next Double Upgrade', pct(result.nextDoubleUpgradeClearChance));
        }

        this.appendExpectedRows(addRow, result);
        // On touch the instruction would be wrong — the tappable button
        // appended after this stands in for right-click there
        if (!hasCoarsePointer() && result.skillHrid && document.querySelector('.toolasha-lab-sim-btn')) {
            addRow('Action', 'Right-click to open simulator');
        }
    }

    /**
     * Render the rich combat tile preview: scaled monster stats, abilities,
     * rewards, loadout, and the sim-derived failure reason.
     * @param {Function} addRow - Row builder from renderPreviewContent
     * @param {Object} result - Combat clear result
     */
    renderCombatPreviewRows(addRow, result) {
        const styleName = (hrid) => {
            const tail =
                String(hrid || '')
                    .split('/')
                    .pop() || '';
            return tail.charAt(0).toUpperCase() + tail.slice(1);
        };

        const monster = this.buildScaledMonster(result.monsterHrid, result.roomLevel);
        const gameData = dataManager.getInitClientData();
        const monsterDetail = gameData?.combatMonsterDetailMap?.[result.monsterHrid];

        // What the badge's percentage is worth. Trials vary room to room now
        // that sims stop on precision, so the sample behind the figure is worth
        // stating rather than leaving to be assumed.
        if (Number.isFinite(result.halfWidth) && result.trials > 0) {
            const band = (result.halfWidth * 100).toFixed(1);
            addRow(
                CLEAR_CHANCE_LABEL,
                `${(result.clearChance * 100).toFixed(1)}% ±${band}${result.hitTarget ? '' : ' (capped)'}`
            );
            addRow('Fights Simulated', `${result.trials.toLocaleString()}`);
        }

        this.appendForecastRows(addRow, result);

        // Per entry rather than per clear. A fight earns experience by landing
        // hits, so a room you usually lose still pays — and quoting only what a
        // win is worth would make a room you clear 5% of the time look like it
        // returns nothing at all.
        if (result.xpPerRoom > 0) {
            addRow('EXP / Room', `${result.xpPerRoom.toFixed(1)}`);
        }
        if (result.xpPerHour > 0) {
            addRow('EXP / Hour', `${(result.xpPerHour / 1000).toFixed(1)}K`);
        }

        // How the fight has actually gone, which is the only thing that can
        // catch the sim being confidently wrong
        const observed = this.observedOutcome(result.monsterHrid, result.roomLevel);
        if (observed?.attempts > 0) {
            const pct = (won, of) => `${((won / of) * 100).toFixed(0)}%`;
            addRow(
                'Actually Cleared',
                `${observed.clears}/${observed.attempts} (${pct(observed.clears, observed.attempts)})`
            );
            // Judged by the odds those fights were fought at: today's gear may have moved the chance above
            const { judged, clears, expected, later } = observed.then;
            const unjudged = observed.attempts - judged;
            const told =
                'Your fights here are judged by the clear chance the sim gave at the time, not by the one above.' +
                (later > 0 ? ` ${later} had none then; theirs was worked out later from the saved gear.` : '') +
                (unjudged > 0 ? ` ${unjudged} had none and are not judged.` : '');
            if (judged > 0) {
                const check = judgeRoom(observed.then, wilsonInterval, true);
                const note = check.verdict === 'consistent' ? '' : ` — ${check.verdict}`;
                const share = unjudged > 0 ? `, got ${clears}/${judged}` : '';
                addRow('Predicted Then', `${pct(expected, judged)}${share}${note}`, told);
            } else {
                addRow('Predicted Then', 'none, not judged', told);
            }
        }
        const leftOut = leftOutTotal(observed?.leftOut);
        if (leftOut > 0) addRow('Older Fights', `${leftOut} not counted`, observed.leftOut.text);

        if (monster) {
            const stats = monster.combatDetails.combatStats;
            const styleHrid = stats.combatStyleHrid || stats.combatStyleHrids?.[0] || '';
            const styleKey = String(styleHrid).split('/').pop() || 'stab';
            const damageTypeHrid = stats.damageType || '/damage_types/physical';

            addRow('Combat Style', styleName(styleHrid));
            addRow('Damage Type', styleName(damageTypeHrid));
            addRow('Attack Interval', `${(stats.attackInterval / 1e9).toFixed(2)}s`);
            addRow('Cast Speed', `${Math.round((stats.castSpeed || 0) * 100)}%`);
            addRow(
                `${styleName(styleHrid)} Accuracy`,
                `${Math.round(monster.combatDetails[`${styleKey}AccuracyRating`] || 0)}`
            );
            addRow(
                `${styleName(styleHrid)} Damage`,
                `${Math.round(monster.combatDetails[`${styleKey}MaxDamage`] || 0)}`
            );
            addRow('Max HP', `${Math.round(monster.combatDetails.maxHitpoints || 0)}`);

            // Evasion vs the player's own combat style, mitigation vs their damage type
            const playerStats = dataManager.characterData?.combatUnit?.combatDetails?.combatStats;
            const playerStyleHrid = playerStats?.combatStyleHrids?.[0] || '/combat_styles/stab';
            const playerStyleKey = String(playerStyleHrid).split('/').pop();
            const playerDamageType = playerStats?.damageType || '/damage_types/physical';
            addRow(
                `${styleName(playerStyleHrid)} Evasion`,
                `${Math.round(monster.combatDetails[`${playerStyleKey}EvasionRating`] || 0)}`
            );
            if (playerDamageType === '/damage_types/physical') {
                addRow('Armor', `${Math.round(monster.combatDetails.totalArmor || 0)}`);
            } else {
                const resistKey = `total${styleName(playerDamageType)}Resistance`;
                addRow(
                    `${styleName(playerDamageType)} Resistance`,
                    `${Math.round(monster.combatDetails[resistKey] || 0)}`
                );
            }
        }

        // Ability list at labyrinth-scaled levels (same floor-scaling as the sim engine)
        if (Array.isArray(monsterDetail?.abilities)) {
            const scale = result.roomLevel > 0 ? result.roomLevel / 100 : 1;
            const abilityMap = gameData?.abilityDetailMap || {};
            for (const ability of monsterDetail.abilities) {
                if (!ability?.abilityHrid) continue;
                const level = Math.max(1, Math.floor((ability.level || 1) * scale));
                const name =
                    abilityMap[ability.abilityHrid]?.name || ability.abilityHrid.split('/').pop().replace(/_/g, ' ');
                addRow(`Lv.${level}`, name);
            }
        }

        this.appendExpectedRows(addRow, result);
        if (result.loadoutName) {
            addRow('Loadout', `"${result.loadoutName}"`);
        }
        addRow('Win Rate', `${(Math.min(1, Math.max(0, result.winRate)) * 100).toFixed(1)}%`);
        if (document.querySelector('.toolasha-lab-sim-btn')) {
            addRow('Action', 'Right-click to open simulator');
        }
        if (result.failureReason) {
            addRow('Failure Reason', result.failureReason);
        }
    }

    /**
     * A one-line, subdued note when a combat result survived from a previous
     * session rather than being simmed just now — otherwise the preview reads
     * as fresh whether it's a minute or a week old.
     * @param {HTMLElement} el - Preview element
     * @param {Object} result - Combat clear result
     */
    _appendCacheAgeNote(el, result) {
        // The gear mark is not conditional on the entry having survived a
        // reload. The case the Recompute button's own tooltip admits — "a plain
        // equip does not always refresh a sim" — happens inside one session, to
        // an entry simmed minutes ago, and that entry has no age worth showing
        // and every reason to be marked.
        if (this._markGearChanged(el, result)) return;
        if (!result.fromPersistedCache || !Number.isFinite(result.computedAt)) return;
        const note = document.createElement('div');
        note.style.cssText = 'margin-top:4px; opacity:0.6; font-style:italic; white-space:nowrap;';
        note.textContent = this.cacheAgeLabel(result.computedAt);
        el.appendChild(note);
    }

    /**
     * Mark a result that was simulated under gear other than what is worn now.
     *
     * An age is not the question a player is asking of a cached tile. "Cached
     * 2h ago" is true of a result that is still perfectly good and of one that
     * was invalidated by an equip ten minutes ago, and the tile reads the same
     * either way — so the only honest response to a floor of them was to press
     * Recompute and re-sim everything, including the rooms that had not changed.
     *
     * The comparison is the fingerprint the recommendation invalidation already
     * keeps ({@link FINGERPRINT_SPEC}): loadout snapshots, each worn item and
     * its enhancement level, the seven combat skill levels, the ability kit and
     * the house rooms. It sees nothing else — buffs and consumables are out —
     * and the marker says nothing else, see {@link GEAR_CHANGED_MARK}.
     *
     * When it marks, it marks *instead of* the age rather than beside it: a
     * result whose gear no longer holds is not stale-ish, and how long ago it
     * stopped being true is not the useful half of the sentence.
     *
     * @param {HTMLElement} el - Preview element
     * @param {Object} result - Combat clear result
     * @returns {boolean} Whether a mark was drawn
     */
    _markGearChanged(el, result) {
        // The five-second whenReady deadline can pass with nothing loaded, and
        // a fingerprint over an empty snapshot set matches no stored one — so
        // without this guard a reload marks every tile on the floor at once
        const ready = loadoutSnapshot.snapshotsReady === true;
        let current = null;
        try {
            current = ready ? this._snapshotContentFingerprint() : null;
        } catch (error) {
            console.error('[LabyrinthClearRate] Reading the current gear fingerprint failed:', error);
            return false;
        }
        if (!gearChangedSince(result?.snapshotFingerprint, current, ready) && !this._keptGearMoved(result))
            return false;

        const note = document.createElement('div');
        note.style.cssText = 'margin-top:4px; opacity:0.85; font-style:italic; color:#f0ad4e;';
        note.textContent = GEAR_CHANGED_MARK;
        note.title = GEAR_CHANGED_DETAIL;
        el.appendChild(note);
        return true;
    }

    /**
     * "cached 2h ago" — the age of a persisted sim result.
     * @param {number} computedAt - Date.now() from when the entry was written
     * @returns {string}
     */
    cacheAgeLabel(computedAt) {
        const rel = formatRelativeTime(Date.now() - computedAt);
        return rel === 'Just now' ? 'cached just now' : `cached ${rel} ago`;
    }

    /**
     * Build a labyrinth-scaled engine Monster for tooltip stats. Uses the same
     * scaling as the simulation so displayed numbers match simmed numbers.
     * @param {string} monsterHrid
     * @param {number} roomLevel
     * @returns {Monster|null}
     */
    buildScaledMonster(monsterHrid, roomLevel) {
        if (!monsterHrid) return null;
        const cacheKey = `${monsterHrid}|${roomLevel}`;
        if (!this._scaledMonsterCache) this._scaledMonsterCache = new Map();
        if (this._scaledMonsterCache.has(cacheKey)) return this._scaledMonsterCache.get(cacheKey);

        let monster = null;
        try {
            const payload = buildGameDataPayload();
            if (payload) {
                setGameData(payload);
                monster = new Monster(monsterHrid, 0, roomLevel);
                monster.updateCombatDetails();
            }
        } catch (error) {
            console.error('[LabyrinthClearRate] Failed to build scaled monster for preview:', error);
            monster = null;
        }
        this._scaledMonsterCache.set(cacheKey, monster);
        return monster;
    }

    /**
     * Append the expected token/box reward rows for the current floor.
     *
     * The rates are the game's own drop tables — see `labyrinthRoomRewards`
     * for the three schedules. A challenge room pays nothing at all unless it
     * is cleared, so the drop rate is not what you expect to receive from
     * entering it: the expectation is `rate × clearChance`. The unweighted
     * figure said a room you clear one time in five was worth as much as one
     * you always clear, which is the whole point of the badge next to it.
     * Treasure rooms and the floor exit ask for no clear, so they are shown
     * whole.
     *
     * @param {Function} addRow - Row builder from renderPreviewContent
     * @param {Object|string} [result] - Clear result (a bare type string is
     *   accepted for callers that have nothing else); `clearChance` weights the
     *   figures and `type` picks the reward schedule
     */
    appendExpectedRows(addRow, result) {
        const floor = Math.max(0, Math.floor(Number(this.currentFloor) || 0));
        if (floor < 1) return;

        const type = typeof result === 'string' ? result : result?.type;
        const explorerPatch = hasExplorerPatch(dataManager.getInitClientData?.());
        const purityRunes = hasExitPurityRunes(dataManager.getInitClientData?.());
        const rewards = labyrinthRoomRewards(floor, type, { explorerPatch, purityRunes });
        const needsClear = type !== 'treasure' && type !== 'exit';

        const clearChance = typeof result === 'object' && result ? Number(result.clearChance) : NaN;
        const rawWeight = Number.isFinite(clearChance) && clearChance >= 0 ? Math.min(1, clearChance) : 1;
        const weight = needsClear ? rawWeight : 1;

        const note =
            weight < 1
                ? `\nWeighted by this room's ${(weight * 100).toFixed(0)}% clear chance — an uncleared room pays nothing.`
                : '';
        const source =
            type === 'treasure'
                ? 'Treasure room: MIN(Floor, 10) tokens always, plus MIN(Floor × 5%, 50%) for one box of each type.'
                : type === 'exit'
                  ? `Floor exit: 5 × Floor tokens always; from floor 4 both box types; from floor 6 ${explorerPatch ? '5 × (Floor − 5) × (Floor − 4) / 2 bonus tokens and 1 + (Floor − 6) / 5 Refinement Chests on average' : 'a Refinement Chest'}${rewards.purityRunes > 0 ? '; from floor 8, 2% × (Floor − 7) Purity Runes' : ''}.`
                  : "Challenge room: MIN(Floor × 5%, 50%) for a token, MIN(Floor × 1%, 10%) for a Purdora's Box.";

        addRow('Token Expected', (rewards.tokens * weight).toFixed(2), `${source}${note}`);
        if (rewards.skillingBoxes > 0) {
            addRow('Skilling Box Expected', (rewards.skillingBoxes * weight).toFixed(2), `${source}${note}`);
        }
        if (rewards.combatBoxes > 0) {
            addRow('Combat Box Expected', (rewards.combatBoxes * weight).toFixed(2), `${source}${note}`);
        }
        if (rewards.refinementChests > 0) {
            addRow('Refinement Chest Expected', (rewards.refinementChests * weight).toFixed(2), `${source}${note}`);
        }
        if (rewards.purityRunes > 0) {
            addRow('Purity Rune Expected', (rewards.purityRunes * weight).toFixed(2), `${source}${note}`);
        }
    }

    getBadgeColor(clearChance) {
        if (clearChance >= 0.95) return '#00c896';
        if (clearChance >= 0.7) return '#f0ad4e';
        return '#d9534f';
    }

    /**
     * Compute skilling metrics from override buff arrays instead of live data.
     * @param {string} skillId - e.g. "woodcutting"
     * @param {string} actionTypeHrid - e.g. "/action_types/woodcutting"
     * @param {Object} overrides
     * @param {Array} [overrides.equipmentBuffs] - Equipment buff objects for this action type
     * @param {Array} [overrides.communityBuffs] - Community buff objects
     * @param {Array} [overrides.houseBuffs] - House room buff objects
     * @param {Array} [overrides.crateBuffs] - Crate buff objects
     * @param {Object} [overrides.tokenUpgrades] - {speed, efficiency, success, doubleProgress}
     * @param {Object} [overrides.guildShrineLevels] - buffHrid → level, for shrine levels being explored
     * @returns {Object} {skillLevelBonus, efficiencyBonus, actionSpeedBonus, successBonus, doubleProgressBonus}
     */
    getSkillingMetricsFromOverrides(skillId, actionTypeHrid, overrides) {
        const metrics = {
            skillLevelBonus: 0,
            efficiencyBonus: 0,
            actionSpeedBonus: 0,
            successBonus: 0,
            doubleProgressBonus: 0,
            gatheringBonus: 0,
            experienceBonus: 0,
            actionExperienceBonus: 0,
        };

        const skillLevelType = `/buff_types/${skillId}_level`;
        const skillSuccessType = `/buff_types/${skillId}_success`;

        const guildBuffs = this.resolveGuildBuffs(actionTypeHrid, overrides.guildShrineLevels);

        const buffSources = [
            overrides.equipmentBuffs,
            overrides.communityBuffs,
            overrides.houseBuffs,
            dataManager.characterData?.achievementActionTypeBuffsMap?.[actionTypeHrid],
            // Not editable and so not in the overrides, exactly like the
            // achievement buffs above — and, exactly like them, part of what the
            // live `getSkillingMetrics` scores a room with. Leaving it out made
            // the panel's baseline disagree with the tile's by the Moo Pass's
            // wisdom for every subscriber.
            dataManager.characterData?.mooPassActionTypeBuffsMap?.[actionTypeHrid],
            guildBuffs,
        ];

        for (const buffs of buffSources) {
            if (!Array.isArray(buffs)) continue;
            for (const buff of buffs) {
                if (!buff?.typeHrid) continue;
                const amount = (buff.flatBoost || 0) + (buff.ratioBoost || 0);
                if (amount === 0) continue;
                this.applyBuff(metrics, buff.typeHrid, amount, skillLevelType, skillSuccessType, skillId);
            }
        }

        for (const buff of overrides.crateBuffs || []) {
            if (!buff?.typeHrid) continue;
            const amount = (buff.flatBoost || 0) + (buff.ratioBoost || 0);
            if (amount === 0) continue;
            this.applyBuff(metrics, buff.typeHrid, amount, skillLevelType, skillSuccessType, skillId);
        }

        const upgrades = overrides.tokenUpgrades || {};
        metrics.actionSpeedBonus += (upgrades.speed || 0) * UPGRADE_STEP;
        metrics.efficiencyBonus += (upgrades.efficiency || 0) * UPGRADE_STEP;
        metrics.successBonus += (upgrades.success || 0) * UPGRADE_SUCCESS_STEP;
        metrics.doubleProgressBonus += (upgrades.doubleProgress || 0) * UPGRADE_STEP;
        // `experience` was missing from every caller's tokenUpgrades object, so
        // this line was adding NaN and the XP bonus silently read as zero
        metrics.experienceBonus += (upgrades.experience || 0) * UPGRADE_STEP;

        return metrics;
    }

    /**
     * Compute skilling clear from pre-built metrics and base level.
     * @param {Object} metrics - From getSkillingMetrics() or getSkillingMetricsFromOverrides()
     * @param {number} baseLevel - Character skill level
     * @param {number} roomLevel - Labyrinth room level
     * @returns {Object} Clear result with stats
     */
    computeSkillingClearWithParams(metrics, baseLevel, roomLevel) {
        const effectiveLevel = baseLevel + metrics.skillLevelBonus;
        const levelDelta = effectiveLevel - roomLevel;
        const levelBonus = levelDelta >= 0 ? levelDelta * 0.005 : levelDelta * 0.01;
        const successChance = clampSuccessChance(
            SKILLING_CHALLENGE_BASE_RATE * (1 + levelBonus + metrics.successBonus)
        );
        const doubleChance = Math.min(1, Math.max(0, metrics.doubleProgressBonus + (metrics.gatheringBonus || 0)));

        const workPower = effectiveLevel * (1 + metrics.efficiencyBonus);
        const progressPerSuccess = Math.max(0, Math.floor(workPower));
        const targetProgress = roomLevel * 10;

        const actionTimeMs = roomActionMs(false, metrics.actionSpeedBonus);
        const actionSeconds = actionTimeMs / 1000;
        const attempts = roomAttempts(actionTimeMs);

        const clearStats = this.computeNonEnhancingClearStats(
            attempts,
            successChance,
            doubleChance,
            progressPerSuccess,
            targetProgress
        );
        const result = this.buildResult(clearStats, actionSeconds);
        result.type = 'skilling';
        result.effectiveLevel = effectiveLevel;
        result.baseLevel = baseLevel;
        result.successChance = successChance;
        result.doubleChance = doubleChance;
        result.attempts = attempts;
        result.actionTimeMs = actionTimeMs;
        result.actionSeconds = actionSeconds;
        result.workPower = workPower;
        result.progressPerSuccess = progressPerSuccess;
        result.targetProgress = targetProgress;
        result.roomLevel = roomLevel;
        result.xpPerRoom = skillingRoomXp(roomLevel, metrics);
        // The pieces behind the success rate, so a caller can show its working:
        // effectiveLevel = baseLevel + skillLevelBonus, and success is
        // base × (1 + levelBonus + successBonus), base 0.8 (0.7 on the test server).
        result.skillLevelBonus = metrics.skillLevelBonus;
        result.levelDelta = levelDelta;
        result.levelBonus = levelBonus;
        result.successBonus = metrics.successBonus;
        result.successBase = SKILLING_CHALLENGE_BASE_RATE;
        return result;
    }

    /**
     * Compute enhancing clear from pre-built metrics and base level.
     *
     * Reports `xpPerRoom`/`xpPerHour` on the same footing as the skilling and
     * combat twins. A labyrinth room pays on completion rather than per action,
     * so the award is a property of the room — `roomLevel × 50`, raised by
     * whatever experience bonus applies — and enhancing rooms are no exception.
     * They were the one room type reporting nothing, which is why callers
     * averaging XP per room (`upgrade-advisor.js`'s
     * computeAverageSkillingXpPerRoomFromEditor) skip enhancing outright rather
     * than averaging in a spurious zero. That exclusion can now be dropped:
     * enhancing rooms carry a real figure, so including them is correct.
     *
     * @param {Object} metrics - From getSkillingMetrics() or getSkillingMetricsFromOverrides()
     * @param {number} baseLevel - Character enhancing level
     * @param {number} roomLevel - Labyrinth room level
     * @returns {Object} Clear result with stats, including xpPerRoom and xpPerHour
     */
    computeEnhancingClearWithParams(metrics, baseLevel, roomLevel) {
        const effectiveLevel = baseLevel + metrics.skillLevelBonus;
        const levelDelta = effectiveLevel - roomLevel;
        const levelBonus = levelDelta >= 0 ? levelDelta * 0.005 : levelDelta * 0.01;
        const successChance = clampSuccessChance(
            SKILLING_CHALLENGE_BASE_RATE * (1 + levelBonus + metrics.successBonus)
        );
        const doubleChance = Math.min(1, Math.max(0, metrics.doubleProgressBonus));

        const actionTimeMs = roomActionMs(true, metrics.actionSpeedBonus, levelDelta);
        const actionSeconds = actionTimeMs / 1000;
        const attempts = roomAttempts(actionTimeMs);
        const targetLevel = 5;

        const clearStats = this.computeEnhancingClearStats(attempts, successChance, doubleChance, targetLevel);
        const result = this.buildResult(clearStats, actionSeconds);
        result.type = 'enhancing';
        result.effectiveLevel = effectiveLevel;
        result.baseLevel = baseLevel;
        result.successChance = successChance;
        result.doubleChance = doubleChance;
        result.attempts = attempts;
        result.actionTimeMs = actionTimeMs;
        result.actionSeconds = actionSeconds;
        result.targetLevel = targetLevel;
        result.roomLevel = roomLevel;
        result.xpPerRoom = skillingRoomXp(roomLevel, metrics);
        result.xpPerHour = roomXpPerHour(result.xpPerRoom, result.expectedSeconds, result.clearChance);
        return result;
    }

    formatTime(seconds) {
        if (!Number.isFinite(seconds) || seconds <= 0) return '—';
        if (seconds >= 9999) return '∞';
        const s = Math.round(seconds);
        if (s < 60) return `~${s}s`;
        const m = Math.floor(s / 60);
        const rem = s % 60;
        return `~${m}:${rem.toString().padStart(2, '0')}`;
    }

    /**
     * Expected time to clear a room, in full — not capped at "999+" or "∞" the
     * way the tile badge is. The badge has to stay short, but on hover the real
     * figure is what tells you a room "clears" in twenty minutes, not two.
     * @param {number} seconds - Expected seconds per clear (losing attempts included)
     * @returns {string} e.g. "48s", "10m 55s", "1h 5m", or "—" when it never clears
     */
    /**
     * The two forecast rows both room tooltips lead with, in one place so they
     * cannot drift apart: how long a clear takes, and how many entries it takes.
     *
     * "Attempt" means one entry into the room — a fight on the combat side, a
     * two-minute skilling window on the other — which is exactly the unit
     * `Est. clear time` sums over, so the two rows say the same thing in
     * different currency. It is a geometric mean, 1 / clearChance, and it is
     * emphatically NOT the skilling tooltip's `attempts`, which counts actions
     * inside a single window and keeps its own "Actions in 2m" label.
     *
     * @param {Function} addRow - Row builder from renderPreviewContent
     * @param {Object} result - The room result being previewed
     */
    appendForecastRows(addRow, result) {
        // The full expected time to clear, uncapped — the tile badge caps at
        // "999+", which hides how long a slow room really takes
        if (Number.isFinite(result.expectedSeconds) && result.expectedSeconds > 0) {
            addRow('Est. clear time', this.fullClearTime(result.expectedSeconds));
        }
        // A room that never clears has no expected number of attempts at all;
        // the row is omitted rather than printing an infinity
        if (Number.isFinite(result.clearChance) && result.clearChance > 0) {
            addRow(
                'Est. room attempts',
                (1 / result.clearChance).toFixed(1),
                'Expected entries into this room before one clear, at the chance above.'
            );
        }
    }

    fullClearTime(seconds) {
        if (!Number.isFinite(seconds) || seconds <= 0) return '—';
        const s = Math.round(seconds);
        if (s < 60) return `${s}s`;
        const m = Math.floor(s / 60);
        if (m < 60) return `${m}m ${s % 60}s`;
        const h = Math.floor(m / 60);
        return `${h}h ${m % 60}m`;
    }
}

// Method groups that live in their own modules, mixed onto the prototype here.
// Order is immaterial — no name is defined twice — and this runs before the
// singleton below is constructed, so every instance sees the full surface.
Object.assign(
    LabyrinthClearRate.prototype,
    outcomeMethods,
    simCacheMethods,
    recommendationMethods,
    hiddenSimMethods,
    pastFightMethods
);

const labyrinthClearRate = new LabyrinthClearRate();
export default labyrinthClearRate;
