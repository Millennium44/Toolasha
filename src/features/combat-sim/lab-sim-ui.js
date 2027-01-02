/**
 * Lab Sim UI
 * Floating panel for configuring and running labyrinth simulations.
 * Five tabs: Configure (editor + crate selectors), Single Sim, Upgrade, Skilling, Run (forecast of a whole run).
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';
import { runInBackground } from '../../utils/background-work.js';
import { resolveLoadoutTalismans, talismanIdsAfterLoadout, toSimTalismans } from '../../utils/talisman-bonuses.js';
import { resolveBeltHrid } from '../../utils/talisman-belt-aliases.js';
import { upgradeRequirementHtml } from '../../utils/item-requirements.js';
import { characterKey, readScoped, readScopedChecked, writeScoped } from '../../utils/character-key.js';
import { createStartupReader, DIRECT_READS } from '../../utils/startup-batch.js';
import { onSyncPullApplied } from '../../utils/sync-merge-registry.js';
import { SKILLING_LOADOUTS_KEY } from './lab-skilling-loadouts.js';
import { shortFigure, exactFiguresHtml, wireExactRows } from './lab-exact-figures.js';
import {
    UPGRADE_CARD_CSS,
    UPGRADE_CARD_STYLE_ID,
    buildUpgradeCards,
    upgradeCardsHtml,
    viewSwitchHtml,
    wireUpgradeCards,
    wireViewSwitch,
    UNKNOWN_TEXT,
    signTone,
    figure,
} from './upgrade-cards.js';
import {
    LAB_CARD_CSS,
    LAB_CARD_STYLE_ID,
    labCardEntries,
    dashToUnknown,
    isWorstFirst,
    singleFightHeaderSort,
    sortUpgradeRows,
    SINGLE_FIGHT_BEST_DIR,
    normalizeViewChoices,
    resolveCardView,
    withViewChoice,
} from './lab-upgrade-cards.js';
import { createPerformanceStrip } from './sim-performance-strip.js';
import { LabRunForecast } from './lab-run-forecast.js';
import { MARKET_MOBILE_QUERY } from '../market/market-mobile-layout.js';
import { addStyles } from '../../utils/dom.js';
import { calculateMaterialRequirements } from '../../utils/material-calculator.js';
import {
    nextMultipleLevel,
    abilityLevelBoxHints,
    levelBoxHints,
    SINGLE_STEPS_TITLE,
    ENHANCEMENT_STEPS_TITLE,
    levelStepsTitle,
    normalizeLevelSteps,
    stepLevels,
    MAX_LEVEL_STEPS,
    LEVEL_STEPS_TITLE,
} from '../../utils/ability-level-step.js';
import { LAB_SIM_KEYS, LAB_SIM_GLOBAL_KEYS, StoredValueMemo, pulledNames } from './sim-sync-keys.js';
import {
    buildGameDataPayload,
    buildAllPlayerDTOs,
    getCombatZones,
    getCommunityBuffs,
    getLabyrinthMonsters,
    getGuildBuffDetailMap,
    guildBuffMaxLevel,
} from './combat-sim-adapter.js';
import { runLabyrinthSimulation, cancelActiveSimulations } from './combat-sim-runner.js';
import { TASK_DAMAGE_OFF } from './engine/task-damage-mode.js';
import { wilsonInterval } from './engine/wilson.js';
import { findMaxLabyrinthLevel, defaultThreshold } from './labyrinth-level-finder.js';
import {
    runLabyrinthUpgradeAnalysis,
    runLabyrinthAllFightsAnalysis,
    computeSkillingClearRatesFromEditor,
    runSkillingUpgradeAnalysis,
    getStyleExcludedSkills,
    planWithinBudget,
    goldPerPercent,
    runLabyrinthCombinationCheck,
    SIGNIFICANCE_Z,
    generateCandidates,
    generateHouseCandidates,
    describeHouseScan,
    houseRoomMovesWinRate,
    MAX_GUILD_SHRINE_LEVEL,
    getGuildShrineMaxLevel,
    candidateAssignmentKey,
    COST_SOURCES,
} from './upgrade-advisor.js';
import {
    configureFightGroup,
    estimateLabTriggerRun,
    groupFightsForScope,
    runLabTriggerOptimization,
} from './lab-trigger-optimizer.js';
import {
    describeLabTriggerEstimate,
    labTriggerLoadoutsHtml,
    labTriggerOptionsHtml,
    countLabTriggerChanges,
    renderLabTriggerResultsHtml,
    summarizeLabTriggerRun,
    sanitizeLabTriggerChoices,
    verifyChipHtml,
    verifyAttemptsRange,
} from './lab-trigger-view.js';
import {
    VERIFY_DEFAULTS,
    canVerifyTriggerResult,
    isCloseCall,
    verifyLabCandidates,
    verifyTriggerChanges,
} from './verify-runner.js';
import {
    LAB_COMPARISON_BASELINE_KEY,
    LAB_COMPARISON_KEY,
    LabComparisonStore,
    makeLabRunEntry,
    renderLabComparisonPanel,
    wireLabComparisonPanel,
} from './lab-sim-comparison.js';
import {
    LAB_UPGRADE_DIMENSIONS,
    LAB_SCOPES,
    LAB_LEVEL_SOURCES,
    sanitizeLabUpgradeSelection,
    sanitizeLabLevelSource,
    resolveLabTargetLevel,
    labScopeTargetCount,
    labDimensionAvailability,
    estimateLabUpgradeSims,
    planLabUpgradeRun,
} from './lab-sim-upgrade-modes.js';
import {
    LAB_TOKEN_BUFF_GROUPS,
    MAX_LAB_TOKEN_LEVEL,
    readLiveTokenLevels,
    sanitizeTokenLevels,
    resolveTokenLevels,
    buildLabyrinthCombatBuffs,
    describeTokenOverrides,
} from './lab-token-buffs.js';
import { scopeEquipmentToSkill } from './skilling-gear-candidates.js';
import { collapseHeaderHtml, enhanceCollapsibles } from './collapsible-sections.js';
import { readHoursBox, readWholeNumberBox } from './sim-hours-input.js';
import {
    MAX_QUEUED_SWAPS,
    extractAbilityOrderSection,
    buildCombatAbilityOrderCandidates,
    buildQueuedCombatCandidates,
    checkedSwapKey,
    clampLevelFor,
    describeCheckedSwap,
    dropRowsCoveredByCheckedAbilities,
    evaluateSkillingSwaps,
    abilityOrderBar,
    groupFightsByLoadout,
    judgeAbilityOrders,
    mergeCheckedAbilityRows,
    resolveEquipmentHrid,
    resolveSwapHrid,
    sanitizeSwapOptions,
    sanitizeSwapQueues,
    searchAbilities,
    searchEquipmentItems,
} from './lab-swap-check.js';
import { prepareLabTalismanRows } from './lab-talisman-rows.js';
import { talismanRankingAvailable } from './talisman-line-ranking-ui.js';
import {
    isFreeTalismanRow,
    isTalismanCandidate,
    talismanCostSentence,
    talismanRowNote,
} from './talisman-upgrade-candidates.js';
import { generateSkillingCommunityBuffCandidates, MAX_COMMUNITY_BUFF_LEVEL } from './skilling-sim-helpers.js';
// The upgrade-row vocabulary — what a row would have you buy, and the handoff
// buttons for it — belongs to the combat sim panel; a labyrinth pick is the same
// candidate shape, so it gets the same two buttons rather than a second pair.
//
// Through the default export rather than as named imports: this file is reached
// by a bundle that does not own the combat sim panel, and a cross-bundle named
// import compiles to a property read off a global that carries only the default.
import combatSimUI from './combat-sim-ui.js';
import {
    budgetPartialCostText,
    compactCostLines,
    noBuyersSentence,
    partialCostMarkHtml,
    partialCostOf,
    sharedRouteText,
} from './cost-basis-text.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { makeDraggable } from '../../utils/floating-panel.js';
import {
    createMaterialTab,
    removeMaterialTabs,
    visibleTabsContainer,
    navigateToMarketplace,
    ensureClearAllTabsControl,
    insertTabInOrder,
    setupMarketplaceCleanupObserver,
    watchTabForAcquisition,
} from '../../utils/marketplace-tabs.js';
import { createAutofillManager } from '../../utils/marketplace-autofill.js';
import {
    ensureSimPhoneStyles,
    ensureSimUpgradePhoneStyles,
    rowActionsInlineHtml,
    rowActionsDetailHtml,
} from './sim-phone-layout.js';
import { restoreGeometry, saveGeometry, saveOpenState, reopenIfLeftOpen } from '../../utils/panel-geometry.js';
import { attachMinimize } from '../../utils/panel-minimize.js';
import { saveUpgradeResults, loadUpgradeResults, clearUpgradeResults } from './upgrade-results-store.js';
import { formatWithSeparator, formatKMB, parseKMB } from '../../utils/formatters.js';
import { createEtaTracker } from '../../utils/progress-eta.js';
import { toCsv, csvFilename, downloadCsv } from '../../utils/csv-export.js';
import { SimEditor } from './sim-editor.js';
import { simEntityLabelHtml, simSkillHrid } from './sim-entity-label.js';
import { watchSimIconRefresh } from './sim-icon-refresh.js';
import { populateSimEntitySelect } from './sim-entity-select.js';
import { simItemLabelHtml, simCandidateLabelHtml } from './sim-item-label.js';
import bundledLabyrinthClearRate from '../combat/labyrinth-clear-rate.js';
import { fillEmptySlotsFromWorn, labyrinthFloorClearLevel } from '../combat/labyrinth-formulas.js';
import { ROOM_LEVEL_SHORTLIST_SIZE, measureRoomLevelGains } from './labyrinth-upgrade-levels.js';
import {
    createRowLevelMeasure,
    createSetupLevelSearch,
    createSkillingEvaluator,
    goalLevelForFloor,
    includedSkills,
    planSkillingGoal,
    renderCombinationHtml,
    annotateRoomsReached,
    mergeMultiSkillGearRows,
    renderPlanHtml,
    applySkillingCandidate,
    renderSkillBreakdownHtml,
    skillBreakdown,
    shortlistSkillingForRoomLevels,
    simulateCombination,
    uniformRoomLevels,
} from './lab-skilling-goals.js';
import { labyrinthClearRate, loadoutSnapshot } from '../../utils/bundle-bridge.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { BUTTON_LOOK, GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';
import { maxLevel, maxEnhancementLevel, maxHouseRoomLevel } from '../../utils/game-maximums.js';
import { labyrinthCratesInForce } from '../../utils/labyrinth-session.js';

const PANEL_ID = 'mwi-lab-sim-panel';

/**
 * Where this panel was left, in the shared panel-geometry store.
 *
 * Geometry *and* the open flag. This deliberately went the other way once — the
 * argument being that a simulator is opened when you have a question, so
 * reopening it on every load would be in the way. In practice the question
 * outlives the page: a refresh mid-analysis, or the game reloading itself,
 * closed a panel that was being read and lost where you were in it. A panel you
 * left open is a panel you were using, and closing it says so.
 */
const GEOMETRY_KEY = 'labSimPanel';

/**
 * The Cards | Table pick for the upgrade results, `{wide, narrow}`: each null until the player picks on that form
 * factor. One global record (a display choice, not a fact about a character); synced like the Lab's other panel
 * choices (`sim-sync-keys.js`). An older build never reads it; a build with no record uses the defaults.
 */
const RESULTS_VIEW_KEY = 'labSimResultsView';

/**
 * Storage key for the last Upgrade-tab results, remembered across refreshes
 * (opt-in). The `-fullkit` suffix orphans results persisted before lab sims
 * defaulted to the monster's full ability kit — a baseline computed against a
 * tier-0 subset monster must not be re-shown beside full-kit runs.
 */
const LAB_UPGRADE_RESULTS_KEY = 'labSimUpgradeResults-fullkit';
/** The status line before anything has run, which Clear returns it to */
const LAB_IDLE_STATUS = 'Select a monster in Configure, then use Single Sim or Upgrade to simulate.';

/** Floor sizes the resize grips will not take the panel below. */
const MIN_PANEL_WIDTH = 400;
const MIN_PANEL_HEIGHT = 300;

/**
 * The swaps queued under "Check a swap", per tab: `{ combat: [{hrid, level}], skilling: [...] }`.
 * Per character, since what is worth checking depends on what that character wears.
 */
const CHECKED_SWAPS_KEY = 'labSimCheckedSwaps';
/** How long after a failed read of the queued swaps to try again, each once */
const SWAP_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];
const SWAPS_UNREAD_NOTE = 'Your saved swaps could not be read yet.';
const SWAPS_UNREAD_RUN_NOTE = 'Your saved swaps could not be read yet, so nothing was run. Try again.';
const SWAPS_UNREAD_UPGRADE_NOTE = 'Your saved swaps could not be read yet, so this Upgrade run leaves them out.';
/** The Tune triggers section's choices (open, include, precision, unticked loadouts), per character */
const TRIGGER_CHOICES_KEY = 'labSimTriggerChoices';

/** Which candidate sets the Upgrade tab has checked. */
const UPGRADE_DIMENSIONS_KEY = 'labSimUpgradeDimensions';

/** Which fights the Upgrade tab is weighing them for: `{ mode, monsters }`. */
const UPGRADE_SCOPE_KEY = 'labSimUpgradeScope';

/** Where the Configure-fight scope takes its room level from. */
const UPGRADE_LEVEL_SOURCE_KEY = 'labSimUpgradeLevelSource';

/**
 * Whether Ability Swaps is narrowed to the build guide's signature swaps.
 *
 * Remembered with the rest of the selection, and for the same reason: it is how
 * swaps should be ranked rather than something about one particular run, and an
 * unremembered narrowing means the next Analyze quietly costs several times as
 * much across a whole labyrinth.
 */
const UPGRADE_SWAP_AURA_KEY = 'labSimSwapAuraOnly';

/**
 * Whether the Guild Shrine set is capped to what the guild's own shrine
 * buildings can sell. Its own key, independent of Combat Sim's — the two
 * panels remember this choice separately. Defaults on: a shrine level the
 * guild cannot sell is not an upgrade anyone can buy.
 */
const SHRINE_CAP_GUILD_KEY = 'labSimShrineCapToGuild';

/**
 * Whether the Upgrade tab follows its win-rate pass with the room-level search.
 *
 * Off until asked for: the search is a binary search of simulations per
 * shortlisted candidate on top of what is already the panel's dearest run, and
 * the table it adds to is exactly today's while it is off.
 */
const UPGRADE_ROOM_LEVELS_KEY = 'labSimUpgradeRoomLevels';

/** The floor the room-level pass is aiming at, 0 for none. */
const UPGRADE_TARGET_FLOOR_KEY = 'labSimUpgradeTargetFloor';

/**
 * The Skilling tab's counterparts: whether its Analyze Upgrades follows up with
 * the room-level search, the clear-rate bar that search and the goal planner
 * aim at, and the floor they are trying to finish. Per character, with the rest
 * of the tab's inputs.
 */
const SKILLING_ROOM_LEVELS_KEY = 'labSimSkillingRoomLevels';
const SKILLING_TARGET_CLEAR_KEY = 'labSimSkillingTargetClear';
const SKILLING_TARGET_FLOOR_KEY = 'labSimSkillingTargetFloor';

/** The Ability level type select's options */
const ABILITY_LEVEL_TYPES = ['increment', 'target', 'next_multiple'];

/**
 * A remembered level box's text, if the box would take it today.
 * @param {*} value - What was stored
 * @param {number} max - The box's ceiling
 * @returns {string|null} The text to put in the box ('' for a blank one), or null to leave the box alone
 */
function restorableLevelText(value, max) {
    if (value === '') return '';
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const text = String(value);
    if (!/^\d+$/.test(text)) return null;
    const level = parseInt(text, 10);
    return level >= 1 && level <= max ? String(level) : null;
}

/** The Equipment Steps box's two readings, and the Combat Lv chip's two modes */
const EQUIPMENT_STEP_KINDS = ['breakpoints', 'levels'];
const COMBAT_LEVEL_TYPES = ['increment', 'next_multiple'];

/**
 * A remembered Steps box's text, if the box would take it today: a whole number from 1 to the box's max.
 * @param {*} value - What was stored
 * @returns {string|null} The text to put in the box, or null to leave the box alone
 */
function restorableStepsText(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const text = String(value);
    if (!/^\d+$/.test(text)) return null;
    const steps = parseInt(text, 10);
    return steps >= 1 && steps <= MAX_LEVEL_STEPS ? String(steps) : null;
}

/**
 * The Upgrade tab's remembered inputs, per character, as one record:
 * `{useSkip, abilityType, abilityLevel, house, shrine, community, equipKind, equipSteps, abilitySteps, combatType,
 * combatBoost, combatSteps, houseSteps, shrineSteps, budget}`. The Use Skip Levels box, the
 * Ability level type and number, the House, Shrine and Community Lv boxes, the Equipment kind, the Combat Lv type
 * and number and the five Steps boxes (each as the box's text), and the
 * Lab budget text. A field a record lacks (an older build wrote none) leaves its box alone, and an older
 * build never reads the key. The Targets grids and the Player select are deliberately not kept.
 */
const UPGRADE_INPUTS_KEY = 'labSimUpgradeInputs';
/** The boxes `UPGRADE_INPUTS_KEY` keeps, by element id: a change to one of them while its read is out is the player's */
const UPGRADE_INPUT_IDS = new Set([
    'mwi-labsim-allfights-useskip',
    'mwi-labsim-upgrade-level-type',
    'mwi-labsim-upgrade-target-level',
    'mwi-labsim-house-target-level',
    'mwi-labsim-shrine-target-level',
    'mwi-labsim-community-target-level',
    'mwi-labsim-equip-step-kind',
    'mwi-labsim-equip-steps',
    'mwi-labsim-upgrade-steps',
    'mwi-labsim-combat-level-type',
    'mwi-labsim-combat-level-boost',
    'mwi-labsim-combat-level-steps',
    'mwi-labsim-house-steps',
    'mwi-labsim-shrine-steps',
]);

/**
 * The Skilling tab's remembered inputs, per character: `{useSkip, roomLevel, skill, community}`. Same rules
 * as the Upgrade tab's record.
 */
const SKILLING_INPUTS_KEY = 'labSimSkillingInputs';

/**
 * Labyrinth token levels the Configure tab is simulating under.
 *
 * Only the ones typed over the live run are stored, so a character who buys the
 * level they were exploring stops being told they differ from themselves — an
 * override equal to what is owned is simply an override that no longer shows.
 * Scoped per character alongside the rest of this tab's configuration, because
 * the tokens are a character's own and an alt has bought different ones.
 */
const TOKEN_BUFF_LEVELS_KEY = 'labSimTokenBuffLevels';

/**
 * The retired single `Mode` dropdown's value.
 *
 * Read once, on the way to the new keys, so anyone who had a mode remembered
 * lands on the equivalent dimension-and-scope selection instead of on the
 * defaults. Never written.
 */
const LEGACY_UPGRADE_MODE_KEY = 'labSimUpgradeMode';

/**
 * The fight budget a capped run stops at.
 *
 * Was two settings — one for Single Sim, one for Upgrade — both defaulting to
 * this number, and both describing the same standard budget the floor map and
 * the Automation tab take from `MAX_SIM_TRIALS` in `labyrinth-sim-cache.js`.
 * Kept as a local constant rather than imported from there: this panel is in a
 * different production bundle, and reaching across for one integer would pull
 * that module's whole sim graph in with it.
 */
const LAB_SIM_MAX_FIGHTS = 20000;
/** Schema default for `labyrinthSimMaxHours` */
const DEFAULT_LAB_SIM_MAX_HOURS = 24;

/** What a skilling upgrade row is actually paid for with, for the CSV column. */
const CSV_PAID_IN = {
    token: 'tokens',
    guild: 'credits + tokens',
    community: 'donated cowbells',
    gold: 'gold',
};

/** The skills the labyrinth runs a skilling room for, in the tab's own order. */
const SKILLING_SKILL_HRIDS = [
    '/skills/milking',
    '/skills/foraging',
    '/skills/woodcutting',
    '/skills/cheesesmithing',
    '/skills/crafting',
    '/skills/tailoring',
    '/skills/cooking',
    '/skills/brewing',
    '/skills/alchemy',
    '/skills/enhancing',
];

/**
 * The house-room option every labyrinth analysis passes.
 *
 * This tab ranks one number — the share of attempts that end in a clear — so the
 * rooms it can weigh are the rooms whose buffs can change a fight's outcome.
 * Every house room grants a global experience and rare-find buff for existing at
 * all, and admitting a room on those put all ten skilling rooms in a combat
 * table with nothing but the baseline's sampling noise to report.
 */
const HOUSE_WIN_RATE_ONLY = { winRateOnly: true };

/**
 * The level of an uncleared combat room for this monster in the labyrinth run in progress, read off the live
 * grid (`roomData`, rows of rooms), or 0 when no run is active or the monster has no such room. Treasure rooms
 * are skipped: they can carry a leftover monsterHrid. Use Skip Levels unticked asks for this, falling back to
 * the skip-derived level.
 * @param {Object} clearRate - The labyrinth clear-rate module
 * @param {string} monsterHrid
 * @returns {number}
 */
export function liveCombatRoomLevel(clearRate, monsterHrid) {
    const rows = Array.isArray(clearRate?.roomData) ? clearRate.roomData : [];
    for (const room of rows.flat()) {
        if (!room || room.isCleared || room.monsterHrid !== monsterHrid) continue;
        if (String(room.roomType || '').endsWith('/treasure')) continue;
        const level = Math.max(0, Math.floor(Number(room.recommendedLevel) || 0));
        if (level > 0) return level;
    }
    return 0;
}

/**
 * What to call an item, falling back to a readable form of its own hrid.
 * @param {string} hrid - Item hrid
 * @returns {string} Display name
 */
function itemName(hrid) {
    return (
        dataManager.getItemDetails?.(hrid)?.name ||
        String(hrid || '')
            .split('/')
            .pop()
            .replace(/_/g, ' ')
    );
}

/**
 * Make text safe to sit inside a double-quoted HTML attribute.
 * Item names come from game data, and one apostrophe would end the attribute.
 * @param {string} value - Raw text
 * @returns {string} Escaped text
 */
function escapeHtmlAttribute(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Why a forced labyrinth armor swap does not credit the resale of what it
 * replaces: the run wants every element available, so the replaced set is kept.
 * A setting exists because these two really are alternatives.
 */
const KEPT_REASON_LABYRINTH =
    'since the labyrinth needs every set. Turn off "Keep gear the forced armor swaps replace" in settings to ' +
    'price these as straight swaps.';

/**
 * Why a *skilling* piece does not credit it. Different answer, and deliberately
 * not a setting: the body slot holds a plate while you fight and an outfit while
 * you chop, and nobody sells the plate to buy the outfit — so there is no second
 * position to switch to.
 */
const KEPT_REASON_SKILLING =
    'since it is combat gear you keep in a loadout — selling it to fund skilling gear is not a trade anybody makes.';

/**
 * Why a hand-checked swap does not credit a piece: a loadout the swap does not
 * reach still wears it. No setting changes this — only checking "All loadouts".
 */
const KEPT_REASON_CHECKED = 'since a loadout this swap does not reach still wears it.';

/** The same for a checked skilling swap: a skill kit the swap does not reach still wears the piece. */
const KEPT_REASON_CHECKED_SKILLING = 'since a skill kit this swap does not reach still wears it.';

/**
 * The sentence about a kept piece's uncredited resale. A piece worth nothing has no
 * resale to disclaim, so it earns no sentence; one with no price at all says so.
 * @param {Array<{name: string, enhancementLevel: number, priced?: boolean}>} kept - Pieces kept
 * @param {number} keptValue - Their summed resale
 * @param {string} reason - Why it is not credited
 * @param {(value: number) => string} money - Formats a coin figure
 * @returns {string} The sentence without its Keeping prefix, empty for nothing to say
 */
function keptResaleText(kept, keptValue, reason, money) {
    const names = kept.map((k) => `${k.name} +${k.enhancementLevel}`).join(', ');
    if (Number.isFinite(keptValue) && keptValue > 0) {
        return `Keeping ${names} — resale of ${money(keptValue)} deliberately not credited, ${reason}`;
    }
    if (kept.some((k) => k.priced === false)) return `Keeping ${names} — resale not credited (no price), ${reason}`;
    return '';
}

/**
 * Why a skilling row's kept pieces are kept: combat armor goes back in its
 * loadout, and a checked swap leaves a piece another kit still wears.
 * @param {Object} [candidate] - The row's candidate
 * @returns {string} The reason, as the tail of a sentence
 */
function skillingKeptReason(candidate) {
    if (!candidate?.keptUnreached) return KEPT_REASON_SKILLING;
    if (!candidate.keptCombat) return KEPT_REASON_CHECKED_SKILLING;
    return 'since it is combat gear you keep in a loadout, or a skill kit this swap does not reach still wears it.';
}

/**
 * The Cost cell of a gold row, in the wording the all-fights table uses.
 *
 * Four different things used to render as the same em dash or as a bare
 * negative number: a price, a free row, a row funded by its own resale, and a
 * row nobody could price. `cost ? formatWithSeparator(cost) : '—'` blanked the
 * free ones and printed the credit-funded ones as "-17,700,000", which reads as
 * a cost rather than as money coming back.
 *
 * @param {number|null|undefined} cost - Net coin cost; negative is a credit
 * @param {Object} [detail] - The row's `costDetail`; a piece taken off that nobody is bidding on is said on hover
 * @returns {string} Cell HTML
 */
function goldCostCell(cost, detail) {
    let text = Number.isFinite(cost) ? `+${formatKMB(-cost)} back` : '—';
    if (cost > 0) text = shortFigure(cost);
    else if (cost === 0) text = 'free';
    const why = noBuyersSentence(detail);
    return why ? `<span title="${escapeHtmlAttribute(why)}">${text}</span>` : text;
}

/**
 * The exact Cost and Gold/1% of a gold row, for its expanded detail. A credit reads as the sum handed back,
 * and a row with no price or no gain has no exact figure to give (unknown stays unknown).
 * @param {number|null|undefined} cost - Net coin cost; negative is a credit
 * @param {number} goldPerPct - From `goldPerPercent`
 * @returns {string} HTML, empty when nothing is large
 */
function goldExactHtml(cost, goldPerPct) {
    return exactFiguresHtml([
        cost < 0
            ? { label: 'Handed back', value: -cost, unit: 'coins' }
            : { label: 'Cost', value: cost, unit: 'coins' },
        { label: 'Gold/1%', value: goldPerPct > 0 ? goldPerPct : null, unit: 'coins' },
    ]);
}

/**
 * The Gold/1% cell for a row, alongside the figure it sorts on.
 *
 * @param {number|null|undefined} cost - Net coin cost
 * @param {number} deltaPct - Improvement in percentage points
 * @returns {string} Cell text
 */
function goldPerPctCell(cost, deltaPct) {
    const value = goldPerPercent(cost, deltaPct);
    if (!Number.isFinite(value)) return '—';
    return value <= 0 ? 'pays for itself' : shortFigure(value);
}

/**
 * The CSV cell saying a row's cost columns are not the whole, exact price.
 * @param {Object} row - A result row
 * @returns {string} "floor: reason" or "assumed: reason", empty for a whole price
 */
function csvPartialCost(row) {
    const partial = partialCostOf(row);
    return partial ? `${partial.kind}: ${partial.reason}` : '';
}

/**
 * A figure built on a shrine's partial or guessed price, marked; a dash is no figure and stays bare.
 * @param {Object} row - A result row
 * @param {string} html - The cell as it would be drawn
 * @returns {string} HTML
 */
function markUnlessDash(row, html) {
    return html === '—' ? html : partialCostMarkHtml(row, html);
}

/**
 * Some text as one short line, for a collapsed section header.
 * @param {string} text - Any text
 * @param {number} [max=90] - Longest result
 * @returns {string}
 */
function oneLine(text, max = 90) {
    const flat = String(text || '')
        .replace(/\s+/g, ' ')
        .trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Orders shown per loadout before "Show all" in the Upgrade tab's Ability order section */
const LAB_ABILITY_ORDER_TOP = 5;

/**
 * The rows of one loadout's Ability order table in the order they are drawn: the orders plus the current-order
 * baseline, best saving first. The comparator is total: equal savings put the current row first, then keep the
 * orders' own order, so a tie never depends on the engine's sort. The Verify top button and Auto-verify take
 * their rows from this same list.
 * @param {Array<Object>} orders - A group's orders
 * @returns {Array<Object>} Order entries and one `{current: true}` baseline entry
 */
export function orderDisplayEntries(orders) {
    return [
        ...orders.map((order, index) => ({ order, index })),
        { order: { current: true, attemptsDelta: 0 }, index: -1 },
    ]
        .sort(
            (a, b) =>
                a.order.attemptsDelta - b.order.attemptsDelta ||
                (a.order.current ? 0 : 1) - (b.order.current ? 0 : 1) ||
                a.index - b.index
        )
        .map((entry) => entry.order);
}
const ACCENT = '#4a9eff';
// The window follows the game's plain look: the frame, dividers and selected states are neutral and the
// action buttons are the game's blue. ACCENT and the tinted ACCENT_BTN_* stay for chips, figures and the
// progress fill, which mark data rather than the frame.
const ACCENT_BORDER = GAME_COLORS.border;
const ACCENT_BG = 'rgba(255, 255, 255, 0.06)';
const ACCENT_BTN_BG = 'rgba(74, 158, 255, 0.2)';
const ACCENT_BTN_BORDER = 'rgba(74, 158, 255, 0.4)';
/** The game's blue button as inline CSS (and the hover swap) for buttons written as HTML strings */
const GAME_BTN_CSS = `background:${BUTTON_LOOK.primary.rest}; color:${GAME_COLORS.text}; border:none; border-radius:var(--radius-sm, 0.25rem); font-weight:600; cursor:pointer; font-family:inherit;`;
const GAME_BTN_HOVER = `onmouseover="this.style.background='${BUTTON_LOOK.primary.hover}'" onmouseout="this.style.background='${BUTTON_LOOK.primary.rest}'"`;

/** Shared styling for the small inputs and buttons inside an upgrade chip. */
const CHIP_INPUT_STYLE =
    'background:' +
    GAME_COLORS.inputBackground +
    '; color:#e0e0e0; border:1px solid ' +
    GAME_COLORS.inputBorder +
    '; border-radius:3px; padding:3px 5px; font-size:12px;';
const CHIP_BUTTON_STYLE =
    'background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; padding:3px 8px; border-radius:4px; ' +
    'font-size:11px; cursor:pointer; font-family:inherit;';

/** Help text for the Combat Lv Steps box */
const COMBAT_LEVEL_STEPS_TITLE = levelStepsTitle(
    'combat skill',
    'The Targets grid, while open, replaces the steps with one level per skill.'
);

/** A Steps box's markup: a small labeled number box, 1 by default (today's single candidate) */
const stepsBoxHtml = (groupId, inputId, title, stepsFor = '') => `
            <label id="${groupId}" title="${title}" style="display:inline-flex; align-items:center; gap:3px; color:#888; font-size:11px;">
                Steps
                <input id="${inputId}"${stepsFor ? ` data-steps-for="${stepsFor}"` : ''} type="number" min="1" max="${MAX_LEVEL_STEPS}" value="1" placeholder="1" style="
                    width:40px; text-align:center; ${CHIP_INPUT_STYLE}"
                    title="${title}">
            </label>`;

/**
 * Options that belong to one candidate set, drawn inside that set's chip.
 *
 * Same arrangement as the combat sim panel: an option sits with the checkbox it
 * modifies, so it is never ambiguous which box the +Levels box is about. They
 * stay in the DOM while their set is unchecked and are hidden by
 * `_onUpgradeSelectionChanged`.
 */
const LAB_MODE_OPTIONS = {
    get equipment() {
        return `
        <span id="mwi-labsim-equip-group" data-lab-mode-options="equipment" style="display:none; align-items:center; gap:4px;">
            <span style="color:${GAME_COLORS.border};">|</span>
            <select class="toolasha-select" id="mwi-labsim-equip-step-kind" title="${ENHANCEMENT_STEPS_TITLE}" style="${CHIP_INPUT_STYLE}">
                <option value="breakpoints">Breakpoints</option>
                <option value="levels">Levels</option>
            </select>${stepsBoxHtml('mwi-labsim-equip-steps-group', 'mwi-labsim-equip-steps', ENHANCEMENT_STEPS_TITLE)}
        </span>`;
    },
    get ability_level() {
        return `
        <span id="mwi-labsim-upgrade-level-group" data-lab-mode-options="ability_level" style="display:none; align-items:center; gap:4px;">
            <span style="color:${GAME_COLORS.border};">|</span>
            <select class="toolasha-select" id="mwi-labsim-upgrade-level-type" style="${CHIP_INPUT_STYLE}">
                <option value="increment">+Levels</option>
                <option value="target">Target Lv</option>
                <option value="next_multiple">Next mult. of</option>
            </select>
            <input id="mwi-labsim-upgrade-target-level" type="number" min="1" max="${maxLevel()}" value="5" style="
                width:55px; text-align:center; ${CHIP_INPUT_STYLE}"
                title="Number of levels to add to each ability">${stepsBoxHtml('mwi-labsim-upgrade-steps-group', 'mwi-labsim-upgrade-steps', LEVEL_STEPS_TITLE)}
            <button id="mwi-labsim-ability-targets-toggle" title="Set a desired target level per ability instead of a uniform boost" style="${CHIP_BUTTON_STYLE}">Targets</button>
        </span>`;
    },
    get ability_swap() {
        return `
        <span id="mwi-labsim-swap-group" data-lab-mode-options="ability_swap" style="display:none; align-items:center; gap:4px;">
            <span style="color:${GAME_COLORS.border};">|</span>
            <label id="mwi-labsim-swap-aura-label" title="Sim only the aura swap: the guide's aura group for the loadout's archetype, both sides of its OR — Critical Aura or Mystic Aura for magic, Critical Aura or Fierce Aura for melee/ranged, Invincible for a wark. Everything else in the guide's set is left out, which is most of the run. Across several fights each loadout is read for its own archetype, so a labyrinth mixing a melee and a magic loadout gets each build's own aura choice." style="display:flex; align-items:center; gap:4px; color:#888; font-size:12px; cursor:pointer;">
                <input type="checkbox" id="mwi-labsim-swap-aura-only" style="margin:0; cursor:pointer;">
                Aura only
            </label>
        </span>`;
    },
    get combat_level() {
        return `
        <span id="mwi-labsim-combat-group" data-lab-mode-options="combat_level" style="display:none; align-items:center; gap:4px;">
            <span style="color:${GAME_COLORS.border};">|</span>
            <select class="toolasha-select" id="mwi-labsim-combat-level-type" title="How far to raise each combat skill" style="${CHIP_INPUT_STYLE}">
                <option value="increment">+Levels</option>
                <option value="next_multiple">Next mult. of</option>
            </select>
            <input id="mwi-labsim-combat-level-boost" type="number" min="1" max="${maxLevel()}" value="5" placeholder="+5" style="
                width:55px; text-align:center; ${CHIP_INPUT_STYLE}"
                title="Number of levels to add to each combat skill">${stepsBoxHtml('mwi-labsim-combat-level-steps-group', 'mwi-labsim-combat-level-steps', COMBAT_LEVEL_STEPS_TITLE)}
            <button id="mwi-labsim-combat-targets-toggle" title="Set a desired target level per skill instead of a uniform boost" style="${CHIP_BUTTON_STYLE}">Targets</button>
        </span>`;
    },
    get house() {
        return `
        <span id="mwi-labsim-house-group" data-lab-mode-options="house" style="display:none; align-items:center; gap:4px;">
            <span style="color:${GAME_COLORS.border};">|</span>
            <input id="mwi-labsim-house-target-level" type="number" min="1" max="${maxHouseRoomLevel()}" placeholder="Lv" style="
                width:48px; text-align:center; ${CHIP_INPUT_STYLE}"
                title="Buy every room up to this level in one row — Lv2 → Lv5 is costed at levels 3, 4 and 5 together. Blank means one level up. Capped at ${maxHouseRoomLevel()}.">${stepsBoxHtml('mwi-labsim-house-steps-group', 'mwi-labsim-house-steps', SINGLE_STEPS_TITLE('room'), '#mwi-labsim-house-target-level')}
            <button id="mwi-labsim-house-targets-toggle" title="Set a target level per room instead of one number for all of them" style="${CHIP_BUTTON_STYLE}">Targets</button>
        </span>`;
    },
    get guild_shrine() {
        return `
        <span id="mwi-labsim-shrine-group" data-lab-mode-options="guild_shrine" style="display:none; align-items:center; gap:4px;">
            <span style="color:${GAME_COLORS.border};">|</span>
            <input id="mwi-labsim-shrine-target-level" type="number" min="1" max="${MAX_GUILD_SHRINE_LEVEL}" placeholder="Lv" style="
                width:48px; text-align:center; ${CHIP_INPUT_STYLE}"
                title="Buy every shrine buff up to this level in one row, costed at every level in between. Blank means one level up. Capped at each buff's own maximum.">${stepsBoxHtml('mwi-labsim-shrine-steps-group', 'mwi-labsim-shrine-steps', SINGLE_STEPS_TITLE('shrine'), '#mwi-labsim-shrine-target-level')}
            <button id="mwi-labsim-shrine-targets-toggle" title="Set a target level per shrine instead of one number for all of them" style="${CHIP_BUTTON_STYLE}">Targets</button>
            <label id="mwi-labsim-shrine-cap-label" title="Only rank shrine levels your guild's shrine buildings can actually sell you: a shrine the guild has not built is left out entirely, and one built to Lv4 stops at Lv4. Uncheck to plan against shrines the guild would have to upgrade first — those rows say so." style="display:flex; align-items:center; gap:4px; color:#888; font-size:12px; cursor:pointer;">
                <input type="checkbox" id="mwi-labsim-shrine-cap-guild" checked style="margin:0; cursor:pointer;">
                Guild-allowed only
            </label>
        </span>`;
    },
    get community_buff() {
        return `
        <span id="mwi-labsim-community-group" data-lab-mode-options="community_buff" style="display:none; align-items:center; gap:4px;">
            <span style="color:${GAME_COLORS.border};">|</span>
            <input id="mwi-labsim-community-target-level" type="number" min="1" max="${MAX_COMMUNITY_BUFF_LEVEL}" placeholder="Lv" style="
                width:48px; text-align:center; ${CHIP_INPUT_STYLE}"
                title="Sim the buff at this level rather than one level up — Lv3 → Lv8 in one row. Capped at ${MAX_COMMUNITY_BUFF_LEVEL}, which is what the game calls max. The cowbell figure is per minute of uptime either way; a level has no price of its own.">
        </span>`;
    },
};

/**
 * Display name for a guild shrine, from its hrid.
 *
 * The same reading `generateGuildShrineCandidates` gives its rows, so a target
 * input and the row it produces name the same shrine the same way.
 * @param {string} shrineHrid - e.g. `/guild_shrines/force`
 * @returns {string} e.g. `Force`
 */
function shrineDisplayName(shrineHrid) {
    const slug = String(shrineHrid || '')
        .split('/')
        .filter(Boolean)
        .pop();
    if (!slug) return 'Shrine';
    return slug
        .split('_')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');
}

/**
 * @param {number} seconds
 * @returns {string}
 */
function formatElapsed(seconds) {
    if (seconds < 60) return `${seconds.toFixed(1)}s`;
    const m = Math.floor(seconds / 60);
    const s = (seconds % 60).toFixed(0);
    return `${m}m ${s}s`;
}

/**
 * What the picks with something to craft first still need. A plan may be opened again after that craft was
 * done: the materials that went into it are not bought a second time. Each held copy counts for one pick only, and
 * first for the copies the trip buys for the targets' own recipes.
 * @param {Array<Object>} buys - Every pick's `upgradeRowPurchase`, in plan order
 * @returns {Map<Object, Array<Object>>} Such a pick's purchase to its lines to buy
 */
function craftedBaseLines(buys) {
    const crafted = buys.filter((buy) => {
        const plan = buy.routeMaterials && buy.routeCraft?.upgradeBaseAcquisition;
        return plan?.baseCrafts || plan?.inputCrafts;
    });
    const count = (buy, claimed = null) =>
        calculateMaterialRequirements(buy.routeCraft.actionHrid, 1, false, {
            upgradeBaseAcquisition: buy.routeCraft.upgradeBaseAcquisition,
            claimed,
        });
    const keyOf = (line) => (line.enhancementLevel > 0 ? `${line.itemHrid}@${line.enhancementLevel}` : line.itemHrid);
    const add = (map, line, units) => map.set(keyOf(line), (map.get(keyOf(line)) || 0) + units);
    // As in a route's own bill: a copy at its level, no coins, and no base the route already has
    const toLine = (line, units) => ({
        itemHrid: line.itemHrid,
        ...(line.enhancementLevel > 0 ? { enhancementLevel: line.enhancementLevel } : {}),
        count: units,
        name: line.enhancementLevel > 0 ? `${line.itemName} +${line.enhancementLevel}` : line.itemName,
    });
    const isBought = (line) =>
        !line.crafted && line.itemHrid !== '/items/coin' && !line.acquisition?.kind.startsWith('owned');

    // What each buys for the craft itself, whatever is held
    const direct = new Map();
    for (const buy of crafted) {
        const lines = count(buy)
            .filter(isBought)
            .map((line) => toLine(line, line.required - (line.baseRequired || 0)));
        if (lines.length) direct.set(buy, lines);
    }
    const taken = new Map();
    for (const item of purchasesOf(buys, direct)) add(taken, item, item.count);

    const result = new Map();
    for (const [buy, own] of direct) {
        const claimed = new Map(taken);
        for (const line of own) add(claimed, line, -line.count);
        const lines = count(buy, claimed);
        result.set(
            buy,
            lines.filter((line) => isBought(line) && line.required > 0).map((line) => toLine(line, line.required))
        );
        for (const line of lines.filter((row) => row.crafted)) {
            let units = line.required - line.missing;
            for (const { enhancementLevel, count: copies } of line.enhancedCopies || []) {
                add(taken, { ...line, enhancementLevel }, copies);
                units -= copies;
            }
            add(taken, line, units);
        }
    }
    return result;
}

/**
 * The purchases a budget plan comes to, deduplicated.
 *
 * Two picks can name the same item at the same enhancement — a plan covering
 * several loadouts often does — and a shopping list with the same tab twice is
 * a shopping list nobody trusts.
 *
 * @param {Array<Object>} picks - Picks from `planWithinBudget`
 * @returns {Array<Object>} From `upgradeRowPurchase`, in plan order
 */
export function planPurchases(picks) {
    const buys = (picks || []).map((pick) => combatSimUI.upgradeRowPurchase(pick)).filter(Boolean);
    return purchasesOf(buys, craftedBaseLines(buys));
}

/**
 * The picks' purchases as one list.
 * @param {Array<Object>} buys - From `upgradeRowPurchase`, in plan order
 * @param {Map<Object, Array<Object>>} linesOf - Lines that stand in for a purchase's own `routeMaterials`
 * @returns {Array<Object>}
 */
function purchasesOf(buys, linesOf) {
    const seen = new Set();
    const items = [];

    for (const buy of buys) {
        // A pick priced as a refine buys the refinement materials, never the ★ item (which is not listed at that
        // level). Checked before the self-enhance skip, since a refined cape is both. Two picks refining the same
        // ★ item to the same level are one refine; different refines that share a material need both counts
        if (buy.refineMaterials) {
            const refineKey = `refine:${buy.itemHrid}+${buy.enhancementLevel}`;
            if (seen.has(refineKey)) continue;
            seen.add(refineKey);
            for (const line of buy.refineMaterials) {
                const level = line.enhancementLevel || 0;
                const lineKey = `route:${line.itemHrid}+${level}`;
                const same = items.find((item) => item.routeKey === lineKey);
                if (same) same.count += line.count;
                else items.push({ ...line, enhancementLevel: level, routeKey: lineKey });
            }
            continue;
        }

        // A cape or quiver is enhanced at your own bench, never listed, so it
        // has no place on a marketplace trip; its row carries an Enhance button
        if (buy.selfEnhance) continue;

        // A pick priced by a Craft or Mirror route buys that route's inputs, not the item: each line is
        // a purchase, and two picks needing the same input need both counts
        if (buy.routeMaterials) {
            for (const line of linesOf.get(buy) || buy.routeMaterials) {
                const level = line.enhancementLevel || 0;
                const lineKey = `route:${line.itemHrid}+${level}`;
                const same = items.find((item) => item.routeKey === lineKey);
                if (same) same.count += line.count;
                else items.push({ ...line, enhancementLevel: level, routeKey: lineKey });
            }
            continue;
        }

        // Every book this level needs is already held: nothing to buy, not one
        if (buy.quantity === 0) continue;

        // An ability row buys a stack of books (`quantity`), which is the count the
        // tab asks for; gear is one. Two picks naming the same item need the larger
        // count, not the sum: both are the same purchase toward one level.
        const count = Math.max(1, Math.ceil(Number(buy.quantity) || 1));
        const key = `${buy.itemHrid}+${buy.enhancementLevel}`;
        if (seen.has(key)) {
            const same = items.find((item) => !item.routeKey && `${item.itemHrid}+${item.enhancementLevel}` === key);
            if (same && count > same.count) same.count = count;
            continue;
        }
        seen.add(key);
        items.push({ ...buy, count });
    }

    return items;
}

/**
 * Tabs `openPlanInMarketplace` has pinned to the marketplace, so the cleanup
 * observer below has something to watch. Cleared (not reassigned) whenever the
 * tabs themselves are cleared, so the observer's reference to this array stays
 * valid.
 */
const marketPlanTabs = [];

/**
 * This panel's owner id for the marketplace tabs it pins, passed to
 * `createMaterialTab` / `ensureClearAllTabsControl` and to
 * `removeMaterialTabs({ owner })`, so clearing a budget plan's tabs never
 * sweeps up another feature's pinned tabs.
 */
const TAB_OWNER = 'lab-sim';

/** Whether `setupMarketplaceCleanupObserver` has been started for `marketPlanTabs`. */
let marketPlanCleanupStarted = false;

/**
 * The buy-box autofill the plan's tabs arm, made on first use: it registers a
 * document-wide modal observer, which a player who never opens a plan should
 * not pay for.
 */
let marketPlanAutofill = null;

/** @returns {Object} The plan tabs' autofill manager, initialized once */
function planAutofill() {
    if (!marketPlanAutofill) {
        marketPlanAutofill = createAutofillManager('LabSimPlan-Market');
        marketPlanAutofill.initialize();
    }
    return marketPlanAutofill;
}

/**
 * Arm the buy box with what a plan tab still lacks. Read from the tab on every
 * modal, since the acquisition watch lowers it as books arrive, and tied to the
 * tab's item so it never fills a buy box for anything else.
 * @param {HTMLElement} tab - The plan tab
 * @param {string} itemHrid - Its item
 */
function armPlanTab(tab, itemHrid) {
    planAutofill().setPendingCalculation(() => parseInt(tab?.getAttribute('data-missing-quantity') || '0', 10), {
        itemHrid,
    });
}

/**
 * Drop every tab this panel pinned, and the bookkeeping array alongside them —
 * called both when the marketplace is closed out from under them and when the
 * user clears them by hand, so neither path leaves the other thinking tabs are
 * still live.
 */
function clearMarketPlanTabs() {
    removeMaterialTabs({ owner: TAB_OWNER });
    marketPlanTabs.length = 0;
    marketPlanAutofill?.clearQuantity();
}

/**
 * Wait for the marketplace's own tab bar to exist.
 *
 * Polled rather than observed: `handleGoToMarketplace` renders asynchronously
 * and the bar we want is whichever one is on screen, which only
 * `visibleTabsContainer` can decide — and it can only decide it once.
 *
 * @param {number} [attempts] - How many 100 ms tries before giving up
 * @returns {Promise<HTMLElement|null>} The visible tab bar, or null
 */
async function waitForMarketplaceTabs(attempts = 30) {
    for (let i = 0; i < attempts; i++) {
        const container = visibleTabsContainer();
        if (container) return container;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
}

/**
 * Put the whole budget plan on the marketplace as tabs.
 *
 * The same machinery the missing-materials list uses: open the market on the
 * first item so the tab bar exists, then clone one tab per purchase, each of
 * which jumps to its own item. A plan is a shopping trip, and a shopping trip
 * with eight items should not be eight round trips through this panel.
 *
 * @param {Array<Object>} picks - Picks from `planWithinBudget`
 * @returns {Promise<number>} How many tabs were added
 */
export async function openPlanInMarketplace(picks) {
    const items = planPurchases(picks);
    if (!items.length) return 0;

    navigateToMarketplace(items[0].itemHrid, items[0].enhancementLevel);

    const container = await waitForMarketplaceTabs();
    const reference = container
        ? Array.from(container.children).find((tab) => tab.textContent?.includes('My Listings'))
        : null;
    if (!reference) return 0;

    // Ours are the only custom tabs the market should be carrying
    clearMarketPlanTabs();
    container.style.flexWrap = 'wrap';

    for (const item of items) {
        const material = {
            // `count` from planPurchases: one for gear, the book stack for an
            // ability, the route's count for a route input
            itemHrid: item.itemHrid,
            itemName: item.name,
            missing: item.count || 1,
            required: item.count || 1,
            isTradeable: true,
            // Prices the missing line at this level's ask rather than the +0 item's
            enhancementLevel: item.enhancementLevel || 0,
        };
        const tab = createMaterialTab(
            material,
            reference,
            () => {
                armPlanTab(tab, item.itemHrid);
                navigateToMarketplace(item.itemHrid, item.enhancementLevel);
            },
            {
                owner: TAB_OWNER,
                onDismiss: () => {
                    const idx = marketPlanTabs.indexOf(tab);
                    if (idx !== -1) marketPlanTabs.splice(idx, 1);
                },
            }
        );
        insertTabInOrder(container, tab, 'material');
        marketPlanTabs.push(tab);
        // The market opened on the first item before any tab existed: arm it now,
        // as a click on its tab would have
        if (item === items[0]) armPlanTab(tab, item.itemHrid);

        // Retire the tab on its own once the item is in inventory, instead of
        // leaving "missing: 1" pinned forever — see watchTabForAcquisition for
        // the enhancement-level matching this relies on.
        watchTabForAcquisition(tab, {
            itemHrid: item.itemHrid,
            enhancementLevel: item.enhancementLevel,
            requiredCount: item.count || 1,
            gainsOnly: Boolean(item.quantityIsNet),
            itemName: item.name,
            onRetire: () => {
                const idx = marketPlanTabs.indexOf(tab);
                if (idx !== -1) marketPlanTabs.splice(idx, 1);
            },
        });
    }

    ensureClearAllTabsControl(
        container,
        reference,
        () => {
            marketPlanTabs.length = 0;
        },
        { owner: TAB_OWNER }
    );

    // Started once, lazily — it only acts once `marketPlanTabs` is non-empty, so
    // there is nothing to watch before the first plan is ever opened.
    if (!marketPlanCleanupStarted) {
        marketPlanCleanupStarted = true;
        setupMarketplaceCleanupObserver(clearMarketPlanTabs, marketPlanTabs);
    }

    return items.length;
}

/**
 * The room-level cells one result row contributes, or null when the pass was
 * not run.
 *
 * A measured row reads `+0` rather than a blank or a dash: "we looked and it
 * does nothing" is the answer for most upgrades and is the one thing a ranking
 * in room levels must not hide.
 *
 * "We did not look" is a different answer, and only the shortlist is looked at
 * — so an unmeasured row reads as a muted dash instead, the same mark this
 * table already uses for a cell with no number in it. Printing `+0` there made
 * the two indistinguishable at a glance, which quietly turned "unranked" into
 * "worthless". Both keep the tooltip that spells out which they are.
 *
 * @param {Object} result - One result row, annotated by `measureRoomLevelGains`
 * @param {Object} roomLevels - The analysis's `roomLevels` summary
 * @returns {{delta: number, deltaStr: string, deltaColor: string, floor: number,
 *   floorStr: string, title: string, reachesTarget: boolean}}
 */
function roomLevelCells(result, roomLevels) {
    const delta = Math.round(Number(result.roomLevelDelta) || 0);
    const measured = Boolean(result.roomLevelMeasured);
    const baselineFloor = roomLevels?.baselineFloor || 0;
    const floor = measured ? result.floorReached || 0 : baselineFloor;
    const targetFloor = Math.max(0, Math.floor(Number(roomLevels?.targetFloor) || 0));
    const level = measured ? result.maxRoomLevel : roomLevels?.baselineLevel || 0;
    return {
        delta,
        // `delta` above is still 0 for an unmeasured row, so the ranking is
        // unchanged; only what the cell says about it is.
        deltaStr: measured ? (delta >= 0 ? '+' : '') + delta : '—',
        deltaColor: !measured ? '#666' : delta > 0 ? '#4caf50' : delta < 0 ? '#f44336' : '#888',
        floor,
        floorStr: floor > 0 ? `F${floor}` : '\u2014',
        reachesTarget: targetFloor > 0 && floor >= targetFloor,
        title: measured
            ? `Clears room level ${level}, which finishes floor ${floor} (its exit room is level ` +
              `${labyrinthFloorClearLevel(floor)}).`
            : 'Not searched — this upgrade did not rank inside the measured shortlist, so it has no ' +
              'level figure at all. A dash here is not a measured zero.',
    };
}

/** True for a result row whose candidate is a combat level. */
function isLevelRow(row) {
    return row?.candidate?.type === 'combat_level';
}

/** What each candidate type is called in the CSV's Type column; anything not listed is a piece of gear. */
const CSV_KIND_BY_TYPE = {
    combat_level: 'combat level',
    ability_level: 'ability level',
    ability_swap: 'ability swap',
    ability_order: 'ability order',
    house: 'house room',
    guild_shrine: 'guild shrine',
    community_buff: 'community buff',
    labyrinth_buff: 'token buff',
    drink: 'consumable',
    scroll: 'consumable',
    talisman_swap: 'talisman swap',
    talisman_reroll: 'talisman reroll',
    talisman_belt: 'talisman belt',
};

/**
 * The short tag a talisman row wears beside its name (owned, floor, belt not owned), as in the Combat Sim.
 * @param {Object} candidate
 * @returns {string} HTML, empty for any other row
 */
function talismanTagHtml(candidate) {
    const note = talismanRowNote(candidate);
    return note
        ? ` <span data-talisman-tag title="${escapeHtmlAttribute(note.title)}" style="color:#8ab4f8; font-size:10px;">${note.text}</span>`
        : '';
}

/**
 * Why a run's talisman rows are missing, or how to read them.
 * @param {Object|null|undefined} analysis - An analysis result
 * @returns {string} HTML, empty when the run says nothing about talismans
 */
function talismanNoteHtml(analysis) {
    return analysis?.talismanNote
        ? `<div data-upgrade-talisman-note style="margin:0 0 8px; color:#8ab4f8; font-size:11px; white-space:normal; line-height:1.4;">${escapeHtmlAttribute(analysis.talismanNote)}</div>`
        : '';
}

/**
 * A coin figure for a spreadsheet: whole coins. Prices are sums and products of floats, so an exact price
 * arrives as 125320800.00000001. Export only: the table and the ranking keep the unrounded figure.
 * @param {*} value - A coin amount, or null
 * @returns {number|null} Whole coins, or null when there is no finite figure
 */
export function wholeCoins(value) {
    return Number.isFinite(value) ? Math.round(value) : null;
}

/**
 * The kind of change a result row is, for the CSV's Type column. Read off the candidate's own type (and the
 * row's currency for a token buff), never off its description text.
 * @param {Object} row - A result row
 * @returns {string} e.g. 'gear', 'ability level', 'house room', 'combat level', 'token buff'
 */
export function csvUpgradeKind(row) {
    if (row?.costType === 'token') return 'token buff';
    return CSV_KIND_BY_TYPE[row?.candidate?.type] || 'gear';
}

/**
 * The 95% range of a change in expected attempts: `SIGNIFICANCE_Z` standard errors, the bar a row's `significant`
 * flag is judged on, so a change shown grey is exactly one inside its printed ±. The Combat Sim prints the same.
 * Display only: `attemptsDeltaNoise` and `noise` stay one standard error wherever they are stored or read.
 * @param {number} se - One standard error of the change
 * @returns {number|null} Null when the error is not a finite number
 */
const attemptsRange = (se) => (Number.isFinite(se) ? SIGNIFICANCE_Z * se : null);

/** A ΔAttempts cell's ± suffix, empty for a row with no error to show */
const attemptsRangeHtml = (se) =>
    se > 0 ? ` <span style="color:${GAME_COLORS.textDim};">±${attemptsRange(se).toFixed(1)}</span>` : '';

const NO_ALL_FIGHTS_RESULTS = 'No results — check that combat skip levels and loadouts are set.';

/** The hover every Lab ΔAttempts header carries */
const ATTEMPTS_DELTA_TITLE =
    'Change in expected attempts vs baseline — negative is better. The ± is the 95% range of the simulation; ' +
    'a change inside it has not been measured, and is shown grey.';

/** The hover of the Ability order Noise column */
const ORDER_NOISE_TITLE =
    'The 95% range of the change in expected attempts for all the orders tried together, wider the more there ' +
    'are: a change inside it is within noise, and is shown grey';

/**
 * What the Combat levels table scores on: expected attempts saved and the average win-rate change, both higher
 * is better, counted equally. No grind time: a Labyrinth fight earns no combat experience in the sim, so there is
 * no rate to time a level by, and levels are trained elsewhere anyway. A row whose change is inside the sims'
 * noise has no figure in either, so a lucky sample cannot top the default sort; a row that saves nothing scores
 * nothing on attempts.
 */
const measuredOnly = (row, value) => (row?.significant === false ? null : value);
const LEVEL_SCORE_METRICS = [
    {
        key: 'attemptsSaved',
        label: 'Attempts saved',
        lowerIsBetter: false,
        value: (row) => measuredOnly(row, -row.attemptsDelta > 0 ? -row.attemptsDelta : null),
    },
    {
        key: 'avgWinDelta',
        label: 'Avg \u0394Win',
        lowerIsBetter: false,
        value: (row) => measuredOnly(row, row.avgWinDelta),
    },
];

/** What each Combat levels column sorts by, and which way is the good news. */
const LEVEL_SORTS = {
    skill: { get: (r) => r.candidate?.description || '', dir: 'asc' },
    attemptsDelta: { get: (r) => r.attemptsDelta, dir: 'asc' },
    rooms: { get: (r) => r.appliedFights ?? r.fights.length, dir: 'desc' },
    avgWinDelta: { get: (r) => r.avgWinDelta, dir: 'desc' },
    // A row that scored nothing has no figure, so it stays last either way
    score: { get: (r) => (r.score > 0 ? r.score : null), dir: 'desc' },
};
const LEVEL_SORT_DEFAULT = { key: 'score', dir: 'desc' };

/**
 * The skilling loadout a Skill Loadouts row names. The row offers skilling and All Skills loadouts only and
 * stores the name, so a combat loadout that shares the name must never answer: it sorts first by ordinal as
 * often as not, and the room would be simmed in combat gear.
 * @param {Array<Object>} snapshots - Every saved loadout
 * @param {string} name - The row's stored loadout name
 * @returns {Object|null}
 */
function skillingSnapshotNamed(snapshots, name) {
    return (snapshots || []).find((s) => s?.name === name && s.actionTypeHrid !== '/action_types/combat') ?? null;
}

class LabSimUI {
    constructor() {
        this.panel = null;
        this._stopIconRefresh = null;
        this._editor = null;
        this._skillingEditor = null;
        this.isRunning = false;
        this._runStarting = false;
        this._runStartToken = 0;
        this._detachDrag = null;
        this.elapsedTimer = null;
        this._activeTab = 'configure';
        this._maxLevel = null;
        // Monster hrid → the level its last Find Max search cleared at. Per
        // monster because a max level belongs to a fight, not to the panel.
        this._maxLevelByMonster = {};
        this._maxLevelSigByMonster = {};
        this._labyFindMaxMode = false;
        this._labyResults = null;
        this._upgradeAborted = false;
        // Guards _onUpgradeAnalyze against a second click landing while the
        // first is still in the async window before the Run button is hidden
        // (e.g. the editor isn't ready yet and buildAllPlayerDTOs is awaited) —
        // without it, two concurrent runs share _upgradeAborted and both write
        // resultsEl/saveUpgradeResults, so the loser's Stop silently no-ops and
        // its results vanish under the winner's.
        this._upgradeRunning = false;
        this._skillingAborted = false;
        this._skillingRunning = false;
        // The last Analyze Upgrades run, with everything the planner and the
        // combine button need to re-sim against it, and the rows ticked for
        // Sim together (indexes into its results, in the order they were ticked).
        this._skillingAnalysis = null;
        this._skillingChecked = [];
        this._skillingGoalKey = null;
        // The Skilling tab's remembered inputs: the character they were last put back for
        this._skillingInputsKey = null;
        // Input boxes the player changed while a restore's read was out, one set per restore in flight: the
        // restore puts the stored values on every other box and keeps these (see `_watchInputEdits`)
        this._inputWatches = [];
        // The "Check a swap" queues, one per tab, and the sort the checked combat
        // table is in (kept apart from the generated table's)
        this._checkedSwaps = { combat: [], skilling: [] };
        this._swapOptions = sanitizeSwapOptions(null);
        // The Upgrade tab's Ability order section (the Include option's last result), kept so Show all can redraw it
        this._upgradeOrderSection = null;
        // Verify verdicts, the live analyses they can run against, and a token that retires a run in flight
        this._verifyToken = 0;
        this._verify = this._freshVerify();
        this._verifyLive = { all: null, order: null, trigger: null };
        // The Tune triggers section's choices; read back from storage on each build
        this._triggerChoices = sanitizeLabTriggerChoices(null);
        // The fights the section last listed (the Upgrade tab's target scope applied), and a counter that
        // lets only the newest asynchronous refresh draw
        this._triggerTargets = { scopeMode: 'current', groups: [], note: '' };
        // What the last result found, shown on the Tune triggers header while it is collapsed
        this._triggerSummary = '';
        // Bumped by every scope change, so a tuning run can tell the scope moved while it ran
        this._triggerScopeGen = 0;
        // What the Configure editor's DTOs looked like when a tuning run started or last changed, and the
        // timer that checks them after an editor event
        this._editorEditSig = null;
        this._editorEditTimer = null;
        this._triggerRefreshSeq = 0;
        this._checkedSwapSort = null;
        this._skillingSwapSortHandler = null;
        this._skillLoadouts = {};
        /**
         * The scoped key `_skillLoadouts` was read from, i.e. whose loadout
         * assignments are in memory. Null until the Skilling tab first loads
         * them; every write goes back to this key rather than to whoever is
         * current at the moment of the write.
         * @type {string|null}
         */
        this._skillLoadoutsKey = null;
        this._loadoutsCollapsed = true;
        // The singleton lives for the page, so this is never unsubscribed
        onSyncPullApplied((written) => this._adoptPulledSkillLoadouts(written));
        // The rest of the panel's remembered choices, re-read when a pull brings them
        onSyncPullApplied((written) => this._adoptPulledSettings(written));
        // What the grouped saves last saw stored, so each writes only the key that changed
        this._storedValues = new StoredValueMemo();
        // Upgrade results as cards: the pick per form factor, what is open, which sections show everything, and
        // what each drawn card acts on. All in memory except the pick.
        this._viewChoices = normalizeViewChoices(null);
        this._viewEdits = 0;
        this._openCards = new Set();
        this._cardShowAll = new Set();
        this._openGlossaries = new Set();
        this._cardRegistry = new Map();
        this._cardSections = new Map();
        this._viewRedraws = new Map();
        this._viewRedrawOwed = false;
        this._orderViewDrawn = null;
        this._rememberedLabResults = null;
        this._rememberedOrderSection = null;
        this._narrowQuery = null;
        this._narrowListener = null;
        this._upgradeSortHandler = null;
        this._skillingSortHandler = null;
        // Recorded single-target runs, so a fight can be read against the last
        // time it was asked rather than only against itself
        this._comparison = new LabComparisonStore();
        // Which labyrinth fights the target picker was last built from
        this._upgradeTargetHrids = null;
        // Labyrinth token levels typed over the live run's, buffKey → level.
        // Only the ones deliberately set: an empty object is "simulate what this
        // character actually owns", which is where every panel starts.
        this._tokenBuffOverrides = {};
        // Whether the editor holds an imported build rather than this character
        this._importedBuild = false;
        // An imported build's levels, used in place of the typed-over ones and never saved; null for none
        this._importedLevels = null;
        // This character's own crate picks while an imported build's are on
        this._ownCratePicks = null;
        // Bumped by every save of the store it names. A restore captures it before its read and adopts nothing if
        // it moved: an edit made while the read was in flight is already saved, and the read holds the older value
        this._tokenBuffEdits = 0;
        this._swapEdits = 0;
        this._swapReads = 0;
        this._swapReadApplied = 0;
        // The newest edit whose save has landed
        this._swapSaveLanded = 0;
        this._swapRetryTimer = null;
        this._swapRetries = 0;
        // Whether this character's stored queues have been read back; until then an option toggle must not write
        this._swapsLoaded = false;
        // Option paths toggled before then, laid over the stored options once they arrive
        this._optionEdits = [];
    }

    // A run ending is when a view change made during it is paid. These two flags are how every run says so, at
    // each of the places that clear them, so the redraw owed is made from one spot.
    get _upgradeRunning() {
        return Boolean(this._upgradeRunningFlag);
    }

    set _upgradeRunning(value) {
        this._upgradeRunningFlag = value;
        if (!value) Promise.resolve().then(() => this._flushViewRedraw?.());
    }

    get isRunning() {
        return Boolean(this._isRunningFlag);
    }

    set isRunning(value) {
        this._isRunningFlag = value;
        if (!value) Promise.resolve().then(() => this._flushViewRedraw?.());
    }

    get _runStarting() {
        return Boolean(this._runStartingFlag);
    }

    set _runStarting(value) {
        this._runStartingFlag = value;
        if (!value) Promise.resolve().then(() => this._flushViewRedraw?.());
    }

    get _skillingRunning() {
        return Boolean(this._skillingRunningFlag);
    }

    set _skillingRunning(value) {
        this._skillingRunningFlag = value;
        if (!value) Promise.resolve().then(() => this._flushViewRedraw?.());
    }

    buildPanel() {
        if (this.panel) return;

        // Labyrinth tile right-clicks request a preconfigured open via this event
        this._openRequestHandler = (e) => {
            this.openPreconfigured(e.detail || {});
        };
        document.addEventListener('mwi-labsim-open', this._openRequestHandler);

        ensureSimPhoneStyles();
        ensureSimUpgradePhoneStyles();
        addStyles(UPGRADE_CARD_CSS, UPGRADE_CARD_STYLE_ID);
        addStyles(LAB_CARD_CSS, LAB_CARD_STYLE_ID);
        this.panel = document.createElement('div');
        this.panel.id = PANEL_ID;
        this.panel.style.cssText = `
            position: fixed;
            top: 60px;
            right: 60px;
            z-index: ${config.Z_FLOATING_PANEL};
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            width: min(900px, 96vw);
            height: min(700px, 84vh);
            min-width: min(400px, 92vw);
            min-height: 300px;
            max-width: 90vw;
            max-height: 90vh;
            display: none;
            flex-direction: column;
            font-family: 'Segoe UI', sans-serif;
            color: ${GAME_COLORS.text};
            font-size: 13px;
            box-shadow: ${GAME_FRAME.boxShadow};
        `;

        // Header
        const header = document.createElement('div');
        header.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 10px 14px;
            cursor: grab;
            border-bottom: 1px solid ${ACCENT_BORDER};
            flex-shrink: 0;
        `;
        header.innerHTML = `
            <span style="font-weight:700; font-size:14px; color:${GAME_COLORS.text}; flex:1;">Lab Simulator</span>
            <button id="mwi-labsim-close" style="
                background:none; border:none; color:${GAME_COLORS.text}; font-size:22px;
                cursor:pointer; padding:0; line-height:1;">\u00d7</button>
        `;
        this._setupDrag(header);

        // Tab bar
        const tabBar = document.createElement('div');
        tabBar.id = 'mwi-labsim-tabbar';
        tabBar.style.cssText = 'display:flex; gap:0; padding:0; flex-shrink:0; border-bottom:1px solid #222;';
        const tabStyle = (active) => `
            flex: 1;
            padding: 7px 0;
            text-align: center;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
            border: none;
            font-family: inherit;
            transition: all 0.1s;
            background: ${active ? ACCENT_BG : 'transparent'};
            color: ${active ? GAME_COLORS.text : GAME_COLORS.textDim};
            border-bottom: 2px solid ${active ? ACCENT : 'transparent'};
        `;
        tabBar.innerHTML = `
            <button id="mwi-labsim-tab-configure" style="${tabStyle(true)}">Configure</button>
            <button id="mwi-labsim-tab-maxlevel" style="${tabStyle(false)}">Single Sim</button>
            <button id="mwi-labsim-tab-upgrade" style="${tabStyle(false)}">Upgrade</button>
            <button id="mwi-labsim-tab-skilling" style="${tabStyle(false)}">Skilling</button>
            <button id="mwi-labsim-tab-forecast" style="${tabStyle(false)}">Run</button>
        `;

        const selectStyle =
            'background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; padding:3px 6px; font-size:12px; flex:1; min-width:0;';
        const inputStyle =
            'width:60px; background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; padding:3px 6px; font-size:12px; text-align:center;';

        // ── Configure tab ──
        const configureContent = document.createElement('div');
        configureContent.id = 'mwi-labsim-configure-content';
        // Each tab scrolls as a whole: no section is capped with a scroll of its own
        configureContent.style.cssText =
            'display:flex; flex-direction:column; flex:1; overflow-y:auto; overflow-x:hidden;';

        const configureControls = document.createElement('div');
        configureControls.style.cssText = `
            display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
            padding: 10px 14px; border-bottom: 1px solid #222; flex-shrink: 0;
        `;
        configureControls.innerHTML = `
            <label for="mwi-labsim-monster" style="color:#888; font-size:12px;">Monster</label>
            <select class="toolasha-select" id="mwi-labsim-monster" style="${selectStyle}"></select>
            <label style="color:#888; font-size:12px;">Level</label>
            <input id="mwi-labsim-level" type="number" min="1" max="1300" value="100" style="${inputStyle}">
        `;

        const crateRow = document.createElement('div');
        crateRow.id = 'mwi-labsim-crate-row';
        crateRow.style.cssText = `
            display: flex;
            align-items: center;
            gap: 10px;
            padding: 8px 14px;
            border-bottom: 1px solid #222;
            flex-shrink: 0;
            font-size: 12px;
        `;
        const crateSelectStyle =
            'background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; padding:3px 6px; font-size:12px;';
        crateRow.innerHTML = `
            <label style="color:#888;">Tea</label>
            <select class="toolasha-select" id="mwi-labsim-tea" style="${crateSelectStyle}">
                <option value="">None</option>
                <option value="/items/basic_tea_crate">Basic</option>
                <option value="/items/advanced_tea_crate">Advanced</option>
                <option value="/items/expert_tea_crate" selected>Expert</option>
            </select>
            <label style="color:#888;">Coffee</label>
            <select class="toolasha-select" id="mwi-labsim-coffee" style="${crateSelectStyle}">
                <option value="">None</option>
                <option value="/items/basic_coffee_crate">Basic</option>
                <option value="/items/advanced_coffee_crate">Advanced</option>
                <option value="/items/expert_coffee_crate" selected>Expert</option>
            </select>
            <label style="color:#888;">Food</label>
            <select class="toolasha-select" id="mwi-labsim-food" style="${crateSelectStyle}">
                <option value="">None</option>
                <option value="/items/basic_food_crate">Basic</option>
                <option value="/items/advanced_food_crate">Advanced</option>
                <option value="/items/expert_food_crate" selected>Expert</option>
            </select>
        `;

        const editorArea = document.createElement('div');
        editorArea.id = 'mwi-labsim-editor';
        editorArea.style.cssText = 'flex:0 0 auto; padding:10px 14px;';
        editorArea.innerHTML =
            '<div style="color:' +
            GAME_COLORS.textDim +
            '; font-size:12px; text-align:center; padding:20px 0;">Loading loadout...</div>';

        this._editor = new SimEditor({
            editorEl: editorArea,
            labMode: true,
            labyrinthSetup: () => ({ levels: this._resolvedTokenLevels(), crates: this.getSelectedCrates() }),
            onLabyrinthImport: (setup) => this._useImportedSetup(setup),
            onRender: () => {
                // However the imported build left (Reset to Me, removed), its crates and levels go with it
                if (this._importedBuild && (this._editor.getSelfHrid() || !this._editor.getPlayerInfo()?.length)) {
                    this._useImportedSetup(null);
                }
                this._scheduleEditorEditCheck();
            },
        });
        // Most of the editor's inputs write straight into its DTOs without redrawing, so the edits that
        // matter to the Configure-fight trigger tuning are caught as events bubbling out of the editor
        for (const type of ['change', 'input', 'click']) {
            editorArea.addEventListener(type, () => this._scheduleEditorEditCheck());
        }

        configureContent.appendChild(
            this._makeSection('configure-setup', 'Setup', [configureControls, crateRow], {
                empty: 'monster, level and crates',
                summary: () => {
                    const select = this.panel?.querySelector('#mwi-labsim-monster');
                    const name = select?.selectedOptions?.[0]?.textContent || '';
                    const level = this.panel?.querySelector('#mwi-labsim-level')?.value;
                    return name ? `${name} · L${level}` : '';
                },
            })
        );

        // Collapsible Labyrinth Buffs section
        const buffsSection = document.createElement('div');
        buffsSection.style.cssText = 'border-bottom:1px solid #222; flex-shrink:0;';

        const buffsHeader = document.createElement('div');
        buffsHeader.id = 'mwi-labsim-buffs-header';
        buffsHeader.style.cssText =
            'display:flex; align-items:center; justify-content:space-between; padding:6px 14px; cursor:pointer; color:#888; font-size:12px;';
        buffsHeader.innerHTML = `
            <span>Labyrinth Buffs</span>
            <span style="display:inline-flex; align-items:center; gap:8px;">
                <span id="mwi-labsim-buffs-note" style="color:#ffb74d; font-size:11px;"></span>
                <span id="mwi-labsim-buffs-toggle" style="font-size:10px;">\u25B6</span>
            </span>
        `;

        const buffsBody = document.createElement('div');
        buffsBody.id = 'mwi-labsim-buffs-body';
        buffsBody.style.cssText = 'display:none; padding:4px 14px 8px; font-size:11px;';

        buffsHeader.addEventListener('click', () => {
            const isOpen = buffsBody.style.display !== 'none';
            buffsBody.style.display = isOpen ? 'none' : 'block';
            this.panel.querySelector('#mwi-labsim-buffs-toggle').textContent = isOpen ? '\u25B6' : '\u25BC';
            if (!isOpen) this._renderBuffsSection();
        });

        buffsSection.appendChild(buffsHeader);
        buffsSection.appendChild(buffsBody);
        configureContent.appendChild(buffsSection);

        configureContent.appendChild(
            this._makeSection('configure-editor', 'Loadout editor', [editorArea], {
                empty: 'loadout, abilities and house',
                summary: () => 'loadout, abilities and house',
            })
        );

        // ── Max Level tab ──
        const maxLevelContent = document.createElement('div');
        maxLevelContent.id = 'mwi-labsim-maxlevel-content';
        maxLevelContent.style.cssText =
            'display:none; flex-direction:column; flex:1; overflow-y:auto; overflow-x:hidden;';

        const maxLevelControls = document.createElement('div');
        // Wraps on a phone: five controls in one row ran Max hrs and Uncapped off the screen edge
        maxLevelControls.style.cssText = `
            display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px;
            padding: 8px 14px; border-bottom: 1px solid #222; flex-shrink: 0; font-size: 12px;
        `;
        maxLevelControls.innerHTML = `
            <button id="mwi-labsim-run" style="
                ${GAME_BTN_CSS}
                padding: 5px 14px;
                font-size: 12px;" ${GAME_BTN_HOVER}>Simulate</button>
            <label style="display:flex; align-items:center; gap:4px; color:#888; cursor:pointer;" title="Binary search for highest beatable level at the specified win rate threshold">
                <input type="checkbox" id="mwi-labsim-findmax" style="margin:0; cursor:pointer;">
                Find Max \u2265
            </label>
            <input id="mwi-labsim-threshold" type="number" min="1" max="100" value="${config.getSettingValue('labyrinthRecommendTargetRate', 70)}" style="width:44px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; border-radius:4px; padding:3px 4px; font-size:12px; text-align:center;">
            <span style="color:#888; font-size:12px;">%</span>
            <span style="width:1px; height:16px; background:#333; margin:0 2px;"></span>
            <label style="display:flex; align-items:center; gap:4px; color:#888;" title="How tightly to pin each fight's win rate down before its sim stops, in percentage points. A settled fight reaches it in a few hundred trials; one near a coin toss needs thousands. Lower is more accurate but slower.">
                Precision ±
                <input id="mwi-labsim-precision" type="number" min="0.1" max="10" step="0.5" value="${Math.min(10, Math.max(0.1, Number(config.getSettingValue('labyrinthSimPrecision', 1))))}" style="width:48px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; border-radius:4px; padding:3px 4px; font-size:12px; text-align:center;">
                <span style="font-size:12px;">%</span>
            </label>
            <span style="width:1px; height:16px; background:#333; margin:0 2px;"></span>
            <label style="display:flex; align-items:center; gap:4px; color:#888;" title="Simulated-time ceiling for the run, in hours — the fight clock inside the sim, not how long you wait. Precision usually ends it first. Tick Uncapped to ignore it. Shared with every other labyrinth sim and with Settings.">
                Max hrs
                <input id="mwi-labsim-maxhours" type="number" min="1" step="1" value="${Math.max(1, parseInt(config.getSettingValue('labyrinthSimMaxHours', DEFAULT_LAB_SIM_MAX_HOURS)) || DEFAULT_LAB_SIM_MAX_HOURS)}" style="width:52px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; border-radius:4px; padding:3px 4px; font-size:12px; text-align:center;">
            </label>
            <label style="display:flex; align-items:center; gap:4px; color:#888; cursor:pointer;" title="Ignore the fight budget and the time ceiling and run until the precision target is met. One stopping rule for every labyrinth sim — the floor map and the Automation tab follow it too.">
                <input type="checkbox" id="mwi-labsim-uncapped" style="margin:0; cursor:pointer;"${config.getSettingValue('labyrinthSimCaps', 'capped') === 'precision' ? ' checked' : ''}>
                Uncapped
            </label>
        `;

        const maxLevelProgress = document.createElement('div');
        maxLevelProgress.id = 'mwi-labsim-progress';
        maxLevelProgress.style.cssText = 'display:none; padding:6px 14px; flex-shrink:0;';
        maxLevelProgress.innerHTML = `
            <div style="display:flex; align-items:center; gap:8px;">
                <div style="flex:1; background:${GAME_COLORS.raised}; border-radius:4px; height:18px; overflow:hidden; position:relative; border:1px solid ${GAME_COLORS.border};">
                    <div id="mwi-labsim-progress-fill" style="height:100%; width:0%; background:linear-gradient(90deg, ${ACCENT_BTN_BG}, ${ACCENT}); border-radius:3px; transition:width 0.2s ease;"></div>
                    <span id="mwi-labsim-progress-text" style="position:absolute; top:0; left:0; right:0; text-align:center; font-size:11px; line-height:18px; color:#e0e0e0; font-weight:600;">0%</span>
                </div>
                <button id="mwi-labsim-stop" style="
                    background:rgba(255,80,80,0.2); color:#f44; border:1px solid rgba(255,80,80,0.4);
                    border-radius:4px; padding:2px 10px; font-size:11px; cursor:pointer; font-weight:600;">Stop</button>
            </div>
        `;

        const maxLevelResults = document.createElement('div');
        maxLevelResults.id = 'mwi-labsim-results';
        maxLevelResults.style.cssText = 'flex:0 0 auto; padding:10px 14px;';

        maxLevelContent.appendChild(maxLevelControls);
        maxLevelContent.appendChild(maxLevelProgress);
        maxLevelContent.appendChild(
            this._makeSection('single-results', 'Results', [maxLevelResults], { empty: 'no results yet' })
        );

        // ── Upgrade tab ──
        const upgradeContent = document.createElement('div');
        upgradeContent.id = 'mwi-labsim-upgrade-content';
        // The tab scrolls as a whole: no results box is capped with a scroll of its own
        upgradeContent.style.cssText =
            'display:none; flex-direction:column; flex:1; overflow-y:auto; overflow-x:hidden;';

        const upgradeControls = document.createElement('div');
        upgradeControls.style.cssText = `
            display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px;
            padding: 10px 14px; border-bottom: 1px solid #222; flex-shrink: 0;
        `;
        // The shared select style is `flex:1; min-width:0`, which is right for a
        // row of two and wrong for this one: seven controls sharing the width
        // squeezed Player and Mode down to a caret and nothing else. These size
        // to their content with a floor, and the row wraps instead of crushing.
        const upgradeSelectStyle =
            'background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; ' +
            'padding:3px 6px; font-size:12px; flex:0 1 auto; min-width:150px; max-width:100%;';
        upgradeControls.innerHTML = `
            <label style="color:#888; font-size:12px;">Player</label>
            <select class="toolasha-select" id="mwi-labsim-upgrade-player" style="${upgradeSelectStyle}"></select>
            <label style="color:#888; font-size:12px;">Include</label>
            ${LAB_UPGRADE_DIMENSIONS.map(
                (dimension) => `
            <span data-lab-mode-chip="${dimension.key}" style="display:${dimension.hidden ? 'none' : 'inline-flex'}; align-items:center; gap:6px;
                padding:3px 8px; border:1px solid ${GAME_COLORS.border}; border-radius:6px;">
                <label data-lab-mode-label="${dimension.key}" title="${dimension.title.replace(/"/g, '&quot;')}"
                    style="display:flex; align-items:center; gap:4px; color:#888; font-size:12px; cursor:pointer;">
                    <input type="checkbox" data-lab-upgrade-dimension="${dimension.key}" style="margin:0; cursor:pointer;"${
                        dimension.defaultOn ? ' checked' : ''
                    }>
                    ${dimension.label}
                </label>
                ${LAB_MODE_OPTIONS[dimension.key] || ''}
            </span>`
            ).join('')}
            <label style="display:flex; align-items:center; gap:4px; color:#888;" title="How tightly to pin each comparison's win rate down before its baseline sim stops, in percentage points. Lower is more accurate but slower. Shared with the Single Sim tab and Settings.">
                Precision ±
                <input id="mwi-labsim-upgrade-precision" type="number" min="0.1" max="10" step="0.5" value="${Math.min(10, Math.max(0.1, Number(config.getSettingValue('labyrinthSimPrecision', 1))))}" style="width:48px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; border-radius:4px; padding:3px 4px; font-size:12px; text-align:center;">
                <span style="font-size:12px;">%</span>
            </label>
            <label style="display:flex; align-items:center; gap:4px; color:#888;" title="Simulated-time ceiling for each comparison sim, in hours — the fight clock inside the sim, not how long you wait. Precision usually ends it first. Tick Uncapped to ignore it. Shared with every other labyrinth sim and with Settings.">
                Max hrs
                <input id="mwi-labsim-upgrade-maxhours" type="number" min="1" step="1" value="${Math.max(1, parseInt(config.getSettingValue('labyrinthSimMaxHours', DEFAULT_LAB_SIM_MAX_HOURS)) || DEFAULT_LAB_SIM_MAX_HOURS)}" style="width:52px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; border-radius:4px; padding:3px 4px; font-size:12px; text-align:center;">
            </label>
            <label style="display:flex; align-items:center; gap:4px; color:#888; cursor:pointer;" title="Ignore the fight budget and the time ceiling and run each comparison's baseline to the precision target. One stopping rule for every labyrinth sim — the floor map and the Automation tab follow it too.">
                <input type="checkbox" id="mwi-labsim-upgrade-uncapped" style="margin:0; cursor:pointer;"${config.getSettingValue('labyrinthSimCaps', 'capped') === 'precision' ? ' checked' : ''}>
                Uncapped
            </label>
            <button id="mwi-labsim-upgrade-run" style="
                margin-left: auto; flex-shrink: 0;
                ${GAME_BTN_CSS}
                padding: 5px 14px;
                font-size: 12px;" ${GAME_BTN_HOVER}>Analyze</button>
            <button id="mwi-labsim-upgrade-stop" style="
                display:none;
                background:rgba(244, 67, 54, 0.2);
                border:1px solid rgba(244, 67, 54, 0.4);
                color:#f44336;
                border-radius:4px;
                padding:5px 10px;
                font-size:12px;
                font-weight:600;
                cursor:pointer;
                font-family:inherit;">Stop</button>
        `;

        // Which fights the checked candidate sets are weighed for. Orthogonal to
        // the sets themselves, which is why it is its own row rather than more
        // entries in a mode list.
        const upgradeScopeRow = document.createElement('div');
        upgradeScopeRow.style.cssText = `
            display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px;
            padding: 6px 14px; border-bottom: 1px solid #222; flex-shrink: 0;
        `;
        upgradeScopeRow.innerHTML = `
            <label style="color:#888; font-size:12px;">Targets</label>
            <select class="toolasha-select" id="mwi-labsim-upgrade-scope" style="${upgradeSelectStyle}">
                ${LAB_SCOPES.map(
                    (scope) =>
                        `<option value="${scope.key}" title="${scope.title.replace(/"/g, '&quot;')}">${scope.label}</option>`
                ).join('')}
            </select>
            <label id="mwi-labsim-allfights-useskip-label" style="display:none; align-items:center; gap:4px; color:#888; font-size:12px; cursor:pointer;"
                title="Sim each fight at its automation skip level (effective combat level + skip − 1) instead of the current run's live room levels">
                <input type="checkbox" id="mwi-labsim-allfights-useskip" checked style="margin:0; cursor:pointer;">
                Use Skip Levels
            </label>
            <label id="mwi-labsim-level-source-label" style="display:none; align-items:center; gap:4px; color:#888; font-size:12px;"
                title="Which level the Configure fight is analysed at. The other scopes take each fight's own room level from the automation table.">
                At
                <select class="toolasha-select" id="mwi-labsim-level-source" style="${upgradeSelectStyle}">
                    ${LAB_LEVEL_SOURCES.map(
                        (levelSource) =>
                            `<option value="${levelSource.key}" title="${levelSource.title.replace(/"/g, '&quot;')}">${levelSource.label}</option>`
                    ).join('')}
                </select>
                <span id="mwi-labsim-level-source-resolved" style="color:${GAME_COLORS.textDim}; font-size:11px; white-space:nowrap;"></span>
            </label>
            <label id="mwi-labsim-room-levels-label" style="display:flex; align-items:center; gap:4px; color:#888; font-size:12px; cursor:pointer;"
                title="After the win-rate pass, measure the top ${ROOM_LEVEL_SHORTLIST_SIZE} upgrades in room levels: how much deeper this character clears at the Target Win % bar, and which floor that reaches. Floor N runs levels 20N to 20N+20, and reaching a floor means clearing the TOP of its band — the exit sits in the far corner, so a floor you cannot finish is a floor you have not got. Configure-fight scope only, and it adds a binary search of sims per measured upgrade.">
                <input type="checkbox" id="mwi-labsim-upgrade-room-levels" style="margin:0; cursor:pointer;">
                Room levels
            </label>
            <label id="mwi-labsim-target-floor-label" style="display:none; align-items:center; gap:4px; color:#888; font-size:12px;"
                title="The floor you are trying to finish. Its requirement is the top of its own band — floor N needs room level 20N+20, the exit room — and the rows say which upgrades reach it.">
                Floor
                <input id="mwi-labsim-upgrade-target-floor" type="number" min="1" step="1" placeholder="—" style="
                    width:48px; text-align:center; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                    border-radius:4px; padding:3px 4px; font-size:12px;">
            </label>
            <span id="mwi-labsim-scope-summary" style="color:${GAME_COLORS.textDim}; font-size:11px;"></span>
        `;

        // The subset picker itself: one checkbox per labyrinth fight, filled in
        // when the tab is opened because game data is not loaded when the panel
        // is built
        const labTargetList = document.createElement('div');
        labTargetList.id = 'mwi-labsim-target-list';
        labTargetList.style.cssText =
            'display:none; padding:4px 14px 8px; flex-shrink:0; gap:6px 14px; flex-wrap:wrap; align-items:center; border-left:3px solid ' +
            ACCENT_BTN_BORDER +
            ';';

        // Per-ability target levels for Ability Levels / combined modes
        // (hidden until toggled; inputs built from equipped abilities on open)
        const labAbilityTargets = document.createElement('div');
        labAbilityTargets.id = 'mwi-labsim-ability-targets';
        labAbilityTargets.style.cssText =
            'display:none; padding:4px 14px 8px; flex-shrink:0; gap:8px 14px; flex-wrap:wrap; align-items:center;';

        // Per-skill target levels for the Combat Levels modes (hidden until toggled)
        const labCombatTargets = document.createElement('div');
        labCombatTargets.id = 'mwi-labsim-combat-targets';
        labCombatTargets.style.cssText =
            'display:none; padding:4px 14px 8px; flex-shrink:0; gap:8px 14px; flex-wrap:wrap; align-items:center;';
        labCombatTargets.innerHTML =
            '<span style="color:' +
            GAME_COLORS.textDim +
            '; font-size:11px; flex-basis:100%;">Target levels (blank or ≤ current level skips the skill; used instead of the +Levels boost while open):</span>' +
            [
                ['staminaLevel', 'Stamina'],
                ['intelligenceLevel', 'Int'],
                ['attackLevel', 'Attack'],
                ['meleeLevel', 'Melee'],
                ['defenseLevel', 'Defense'],
                ['rangedLevel', 'Ranged'],
                ['magicLevel', 'Magic'],
            ]
                .map(
                    ([key, label]) => `
                <span style="display:inline-flex; align-items:center; gap:4px;">
                    <label style="color:#888; font-size:11px;">${simEntityLabelHtml(simSkillHrid(key), label)}</label>
                    <input type="number" min="1" max="${maxLevel()}" data-lab-combat-target="${key}" style="
                        width:52px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                        border-radius:3px; padding:2px 4px; font-size:11px; text-align:center;">
                </span>`
                )
                .join('');

        // Per-room house target levels (hidden until toggled; built from the
        // rooms that can move a win rate when it is opened)
        const labHouseTargets = document.createElement('div');
        labHouseTargets.id = 'mwi-labsim-house-targets';
        labHouseTargets.style.cssText =
            'display:none; padding:4px 14px 8px; flex-shrink:0; gap:8px 14px; flex-wrap:wrap; align-items:center;';

        // Per-shrine target levels, on exactly the House grid's terms: a shrine
        // sitting at Lv2 and one sitting at Lv14 have no business sharing a
        // single Lv box, which is what the one spinner made them do
        const labShrineTargets = document.createElement('div');
        labShrineTargets.id = 'mwi-labsim-shrine-targets';
        labShrineTargets.style.cssText =
            'display:none; padding:4px 14px 8px; flex-shrink:0; gap:8px 14px; flex-wrap:wrap; align-items:center;';

        const upgradeProgress = document.createElement('div');
        upgradeProgress.id = 'mwi-labsim-upgrade-progress';
        upgradeProgress.style.cssText = 'display:none; padding:6px 14px; flex-shrink:0;';
        upgradeProgress.innerHTML = `
            <div style="display:flex; align-items:center; gap:8px;">
                <div style="flex:1; background:${GAME_COLORS.raised}; border-radius:4px; height:18px; overflow:hidden; position:relative; border:1px solid ${GAME_COLORS.border};">
                    <div id="mwi-labsim-upgrade-progress-fill" style="height:100%; width:0%; background:linear-gradient(90deg, ${ACCENT_BTN_BG}, ${ACCENT}); border-radius:3px; transition:width 0.2s ease;"></div>
                    <span id="mwi-labsim-upgrade-progress-text" style="position:absolute; top:0; left:0; right:0; text-align:center; font-size:11px; line-height:18px; color:#e0e0e0; font-weight:600;">0 / 0</span>
                </div>
            </div>
        `;

        // "Check a swap": a piece chosen by hand, run through the same analysis as
        // the generated rows. Its table sits above theirs and is not cleared by
        // an Analyze run, so a checked swap stays put while the generated list
        // is re-run beside it.
        const swapBarCombat = this._buildSwapBar('combat');
        const swapResultsCombat = document.createElement('div');
        swapResultsCombat.id = 'mwi-labsim-swap-results';
        swapResultsCombat.style.cssText = 'display:none; flex:0 0 auto; padding:10px 14px;';

        // Tune triggers: its results sit inside the section, below its controls, kept apart from both tables
        // so neither run clears the other
        const triggerBar = this._buildTriggerBar();

        const upgradeResults = document.createElement('div');
        upgradeResults.id = 'mwi-labsim-upgrade-results';
        upgradeResults.style.cssText = 'flex:1 0 auto; padding:10px 14px;';

        // The Ability order Include option's section: its own box, so a table redraw leaves it be
        const upgradeOrderResults = document.createElement('div');
        upgradeOrderResults.id = 'mwi-labsim-upgrade-order';
        upgradeOrderResults.style.cssText = 'display:none; flex:0 0 auto; padding:0 14px 10px;';

        upgradeContent.appendChild(upgradeControls);
        upgradeContent.appendChild(upgradeScopeRow);
        upgradeContent.appendChild(labTargetList);
        upgradeContent.appendChild(labAbilityTargets);
        upgradeContent.appendChild(labCombatTargets);
        upgradeContent.appendChild(labHouseTargets);
        upgradeContent.appendChild(labShrineTargets);
        upgradeContent.appendChild(swapBarCombat);
        upgradeContent.appendChild(triggerBar);
        upgradeContent.appendChild(upgradeProgress);
        upgradeContent.appendChild(swapResultsCombat);
        upgradeContent.appendChild(this._buildUpgradesHeader('combat'));
        upgradeContent.appendChild(upgradeResults);
        upgradeContent.appendChild(upgradeOrderResults);

        // ── Skilling tab ──
        const skillingContent = document.createElement('div');
        skillingContent.id = 'mwi-labsim-skilling-content';
        // The whole tab scrolls as one page so expanded sections (Player Setup,
        // loadouts) are never clipped by their own tiny scroll areas
        skillingContent.style.cssText = 'display:none; flex-direction:column; flex:1; overflow-y:auto;';

        const skillingControls = document.createElement('div');
        skillingControls.style.cssText = `
            display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
            padding: 10px 14px; border-bottom: 1px solid #222; flex-shrink: 0;
        `;
        skillingControls.innerHTML = `
            <label style="color:#888; font-size:12px;">Room Level</label>
            <input id="mwi-labsim-skilling-level" type="number" min="1" max="1300" value="100" disabled style="${inputStyle}">
            <label style="display:flex; align-items:center; gap:4px; color:#888; font-size:12px; cursor:pointer;"
                title="Use each skill's automation skip level to derive its room level (effective level + skip - 1)">
                <input type="checkbox" id="mwi-labsim-skilling-useskip" checked style="margin:0; cursor:pointer;">
                Use Skip Levels
            </label>
            <span style="display:inline-flex; align-items:center; gap:8px;">
            <label style="color:#888; font-size:12px;">Skill</label>
            <select class="toolasha-select" id="mwi-labsim-skilling-filter" title="Restrict calculations, upgrade analysis, and the loadout table to one skill" style="
                background:${GAME_COLORS.inputBackground};
                color:#e0e0e0;
                border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:4px;
                padding:4px 6px;
                font-size:11px;
                font-family:inherit;">
                <option value="">All Skills</option>
                <option value="/skills/woodcutting">Woodcutting</option>
                <option value="/skills/foraging">Foraging</option>
                <option value="/skills/milking">Milking</option>
                <option value="/skills/cooking">Cooking</option>
                <option value="/skills/brewing">Brewing</option>
                <option value="/skills/cheesesmithing">Cheesesmithing</option>
                <option value="/skills/crafting">Crafting</option>
                <option value="/skills/tailoring">Tailoring</option>
                <option value="/skills/alchemy">Alchemy</option>
                <option value="/skills/enhancing">Enhancing</option>
            </select>
            </span>
            <span style="display:inline-flex; align-items:center; gap:8px;">
            <label style="color:#888; font-size:12px;">Community Lv</label>
            <input id="mwi-labsim-skilling-community-level" type="number" min="1" max="${MAX_COMMUNITY_BUFF_LEVEL}"
                placeholder="Lv" title="Sim each community buff at this level rather than one level up — Lv3 → Lv8 in one row. Capped at ${MAX_COMMUNITY_BUFF_LEVEL}, which the game calls max. The cowbell figure is per minute of uptime either way; a level has no price of its own." style="
                width:52px; text-align:center; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:4px; padding:4px 6px; font-size:11px; font-family:inherit;">
            </span>
            <button id="mwi-labsim-skilling-calc" style="
                margin-left: auto;
                ${GAME_BTN_CSS}
                padding: 5px 14px;
                font-size: 12px;" ${GAME_BTN_HOVER}>Calculate</button>
            <button id="mwi-labsim-skilling-upgrade" title="Sims token upgrades one level up and each equipment piece at its next enhancement breakpoint — when a breakpoint doesn't move the clear rate, the target keeps ticking up one level at a time until it has a positive impact (which is why some rows show a higher level than the next breakpoint)" style="
                background: rgba(255,255,255,0.04);
                border: 1px solid #333;
                color: #aaa;
                border-radius: 6px;
                padding: 5px 10px;
                font-size: 12px;
                cursor: pointer;
                font-family: inherit;">Analyze Upgrades</button>
            <button id="mwi-labsim-skilling-stop" style="
                display:none;
                background:rgba(244, 67, 54, 0.2);
                border:1px solid rgba(244, 67, 54, 0.4);
                color:#f44336;
                border-radius:4px;
                padding:5px 10px;
                font-size:12px;
                font-weight:600;
                cursor:pointer;
                font-family:inherit;">Stop</button>
        `;

        // Room levels, the clear-rate bar, the floor, and the two actions that
        // work from them. The bar is the tab's own: it averages over several
        // rooms, which the Target Win % the combat tabs share does not mean.
        const skillingGoalRow = document.createElement('div');
        skillingGoalRow.style.cssText = `
            display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px;
            padding: 6px 14px; border-bottom: 1px solid #222; flex-shrink: 0;
        `;
        const goalInputStyle =
            'width:48px; text-align:center; background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; padding:3px 4px; font-size:12px;';
        const goalButtonStyle = `background:rgba(255,255,255,0.04); border:1px solid #333; color:#aaa; border-radius:6px; padding:4px 10px; font-size:12px; cursor:pointer; font-family:inherit;`;
        skillingGoalRow.innerHTML = `
            <label style="display:flex; align-items:center; gap:4px; color:#888; font-size:12px; cursor:pointer;"
                title="After Analyze Upgrades, measure the top ${ROOM_LEVEL_SHORTLIST_SIZE} upgrades in room levels: the deepest room that still clears at the Target clear % bar, and which floor that finishes. Floor N needs room level 20N+20, its exit room. A skilling room is cheap to simulate, so this adds little time.">
                <input type="checkbox" id="mwi-labsim-skilling-room-levels" style="margin:0; cursor:pointer;">
                Room levels
            </label>
            <label style="display:flex; align-items:center; gap:4px; color:#888; font-size:12px;"
                title="The average clear rate over the chosen skills that a room level, or the goal planner, has to reach. All Skills averages every skilling room, exactly like the baseline row; one skill measures just that skill.">
                Target clear
                <input id="mwi-labsim-skilling-target-clear" type="number" min="1" max="100" value="${Math.min(100, Math.max(1, Math.floor(Number(config.getSettingValue('labyrinthRecommendTargetRate', 70)) || 70)))}" style="${goalInputStyle}">
                <span>%</span>
            </label>
            <label style="display:flex; align-items:center; gap:4px; color:#888; font-size:12px;"
                title="The floor to finish. Floor N needs room level 20N+20, its exit room. Rows that reach it are marked, and Plan to goal buys toward it. Leave empty to plan for the Target clear % at the Room Level above.">
                Floor
                <input id="mwi-labsim-skilling-target-floor" type="number" min="1" step="1" placeholder="—" style="${goalInputStyle}">
            </label>
            <button id="mwi-labsim-skilling-plan" title="Needs Analyze Upgrades first. From today's setup, repeatedly takes the upgrade with the best cost per point of clear rate (simmed together with the ones already taken) until the goal is met or nothing helps." style="${goalButtonStyle}">Plan to goal</button>
            <button id="mwi-labsim-skilling-combine" title="Sims every checked row at once, one upgrade per slot (a later pick replaces an earlier one for the same slot)." style="${goalButtonStyle}">Sim together</button>
            <span id="mwi-labsim-skilling-checked-count" style="color:${GAME_COLORS.textDim}; font-size:11px;"></span>
        `;

        const skillingCrateRow = document.createElement('div');
        skillingCrateRow.id = 'mwi-labsim-skilling-crate-row';
        skillingCrateRow.style.cssText = `
            display: flex; align-items: center; gap: 10px;
            padding: 6px 14px; border-bottom: 1px solid #222; flex-shrink: 0; font-size: 12px;
        `;
        skillingCrateRow.innerHTML = `
            <label style="color:#888;">Tea</label>
            <select class="toolasha-select" id="mwi-labsim-skilling-tea" style="${crateSelectStyle}">
                <option value="">None</option>
                <option value="/items/basic_tea_crate">Basic</option>
                <option value="/items/advanced_tea_crate">Advanced</option>
                <option value="/items/expert_tea_crate" selected>Expert</option>
            </select>
            <span style="color:${GAME_COLORS.textDim};">Only the tea crate applies in skilling rooms</span>
        `;

        const skillingLoadoutArea = document.createElement('div');
        skillingLoadoutArea.id = 'mwi-labsim-skilling-loadouts';
        skillingLoadoutArea.style.cssText = 'padding:8px 14px; border-bottom:1px solid #222; flex-shrink:0;';

        // Player setup (skill levels, house rooms, token upgrades, community
        // buffs) is collapsed by default to keep the tab compact — it's only
        // needed when overriding the live character's values
        const skillingEditorSection = document.createElement('div');
        skillingEditorSection.style.cssText = 'border-bottom:1px solid #222; flex-shrink:0;';
        const skillingEditorHeader = document.createElement('div');
        skillingEditorHeader.style.cssText =
            'display:flex; align-items:center; justify-content:space-between; padding:6px 14px; cursor:pointer; color:#888; font-size:12px;';
        skillingEditorHeader.innerHTML = `
            <span>Player Setup</span>
            <span id="mwi-labsim-skilling-editor-toggle" style="font-size:10px;">▶</span>
        `;

        const skillingEditorArea = document.createElement('div');
        skillingEditorArea.id = 'mwi-labsim-skilling-editor';
        skillingEditorArea.style.cssText = 'display:none; padding:10px 14px; flex-shrink:0;';
        skillingEditorArea.innerHTML =
            '<div style="color:' +
            GAME_COLORS.textDim +
            '; font-size:12px; text-align:center; padding:20px 0;">Loading loadout...</div>';

        skillingEditorHeader.addEventListener('click', () => {
            const isOpen = skillingEditorArea.style.display !== 'none';
            skillingEditorArea.style.display = isOpen ? 'none' : 'block';
            skillingEditorHeader.querySelector('#mwi-labsim-skilling-editor-toggle').textContent = isOpen ? '▶' : '▼';
        });
        skillingEditorSection.appendChild(skillingEditorHeader);
        skillingEditorSection.appendChild(skillingEditorArea);

        this._skillingEditor = new SimEditor({ editorEl: skillingEditorArea, labMode: true, skillingMode: true });

        const skillingProgress = document.createElement('div');
        skillingProgress.id = 'mwi-labsim-skilling-progress';
        skillingProgress.style.cssText = 'display:none; padding:6px 14px; flex-shrink:0;';
        skillingProgress.innerHTML = `
            <div style="display:flex; align-items:center; gap:8px;">
                <div style="flex:1; background:${GAME_COLORS.raised}; border-radius:4px; height:18px; overflow:hidden; position:relative; border:1px solid ${GAME_COLORS.border};">
                    <div id="mwi-labsim-skilling-progress-fill" style="height:100%; width:0%; background:linear-gradient(90deg, ${ACCENT_BTN_BG}, ${ACCENT}); border-radius:3px; transition:width 0.2s ease;"></div>
                    <span id="mwi-labsim-skilling-progress-text" style="position:absolute; top:0; left:0; right:0; text-align:center; font-size:11px; line-height:18px; color:#e0e0e0; font-weight:600;">0 / 0</span>
                </div>
            </div>
        `;

        const swapBarSkilling = this._buildSwapBar('skilling');
        const swapResultsSkilling = document.createElement('div');
        swapResultsSkilling.id = 'mwi-labsim-skilling-swap-results';
        swapResultsSkilling.style.cssText = 'display:none; padding:10px 14px; flex-shrink:0;';

        const skillingResults = document.createElement('div');
        skillingResults.id = 'mwi-labsim-skilling-results';
        skillingResults.style.cssText = 'padding:10px 14px; flex-shrink:0;';
        // The planner's steps and the combined-upgrade result, kept apart from
        // the tables so a re-sort (which rebuilds them) does not wipe an answer
        const skillingGoalResults = document.createElement('div');
        skillingGoalResults.id = 'mwi-labsim-skilling-goal-results';
        skillingGoalResults.style.cssText = 'padding:0 14px 10px; flex-shrink:0;';

        skillingContent.appendChild(skillingControls);
        skillingContent.appendChild(skillingGoalRow);
        skillingContent.appendChild(skillingCrateRow);
        skillingContent.appendChild(skillingLoadoutArea);
        skillingContent.appendChild(skillingEditorSection);
        skillingContent.appendChild(swapBarSkilling);
        skillingContent.appendChild(skillingProgress);
        skillingContent.appendChild(swapResultsSkilling);
        skillingContent.appendChild(this._buildUpgradesHeader('skilling'));
        skillingContent.appendChild(skillingResults);
        skillingContent.appendChild(
            this._makeSection('skilling-goals', 'Room level goals', [skillingGoalResults], {
                empty: 'nothing planned yet',
            })
        );

        // Status bar
        const status = document.createElement('div');
        status.id = 'mwi-labsim-status';
        status.style.cssText =
            'padding:6px 14px; color:' +
            GAME_COLORS.textDim +
            '; font-size:11px; border-top:1px solid #1a1a1a; flex-shrink:0; text-align:center;';
        status.textContent = LAB_IDLE_STATUS;

        // Assemble
        this.panel.appendChild(header);
        this.panel.appendChild(tabBar);
        const perfStrip = createPerformanceStrip({ includeShorten: true, includeResim: false, idPrefix: 'mwi-labsim' });
        this.panel.appendChild(perfStrip);
        this.panel.appendChild(configureContent);
        this.panel.appendChild(maxLevelContent);
        this.panel.appendChild(upgradeContent);
        this.panel.appendChild(skillingContent);

        // ── Run tab (a forecast of a whole run); its content is built the first time it is opened ──
        const forecastContent = document.createElement('div');
        forecastContent.id = 'mwi-labsim-forecast-content';
        forecastContent.style.cssText =
            'display:none; flex-direction:column; flex:1; overflow-y:auto; padding:10px 14px;';
        this.panel.appendChild(forecastContent);
        this.panel.appendChild(status);

        // Both crate dropdown trios (combat + skilling) default to the character's
        // equipped labyrinth crates rather than a hardcoded Expert — see
        // _applyEquippedCratesTo. A manual pick opts that trio out, so "what if I
        // ran Expert" still works.
        for (const id of ['#mwi-labsim-skilling-tea']) {
            this.panel.querySelector(id)?.addEventListener('change', () => {
                this._skillingCratesUserSet = true;
            });
        }
        for (const id of ['#mwi-labsim-tea', '#mwi-labsim-coffee', '#mwi-labsim-food']) {
            this.panel.querySelector(id)?.addEventListener('change', () => {
                this._combatCratesUserSet = true;
            });
        }
        this._applyEquippedSkillingCrates();
        this._applyEquippedCombatCrates();

        // Both bottom corners: a panel docked against the right of the screen
        // can only be widened by dragging its left edge, and the right-hand grip
        // just pushes it off the screen
        const grip = (corner) => {
            const handle = document.createElement('div');
            handle.className = 'toolasha-resize-grip';
            const onLeft = corner === 'left';
            handle.style.cssText = `
                position: absolute;
                bottom: 0;
                ${onLeft ? 'left' : 'right'}: 0;
                width: 16px;
                height: 16px;
                cursor: ${onLeft ? 'nesw-resize' : 'nwse-resize'};
                background: linear-gradient(${onLeft ? '225deg' : '135deg'}, transparent 50%, rgba(74, 158, 255, 0.4) 50%);
                border-radius: ${onLeft ? '0 0 0 8px' : '0 0 8px 0'};
                z-index: 1;
            `;
            this.panel.appendChild(handle);
            this._setupResize(handle, corner);
        };
        grip('right');
        grip('left');

        document.body.appendChild(this.panel);
        registerFloatingPanel(this.panel);
        // Over the top-right default above, once storage answers
        this._restorePanelGeometry();

        // Minimize: fold the whole panel to its header, remembering the state.
        // Every non-header child is a content sibling to hide.
        this.minimizeCtl = attachMinimize({
            panel: this.panel,
            header,
            body: [
                tabBar,
                perfStrip,
                configureContent,
                maxLevelContent,
                upgradeContent,
                skillingContent,
                forecastContent,
                status,
            ],
            panelKey: GEOMETRY_KEY,
            beforeEl: header.querySelector('#mwi-labsim-close'),
            accent: '#aaa',
            summary: () => this._minimizedSummary(),
        });

        // Event listeners
        this.panel.querySelector('#mwi-labsim-close').addEventListener('click', () => this.hide());
        this.panel.addEventListener('mousedown', () => bringPanelToFront(this.panel));

        // Tab switching
        this.panel
            .querySelector('#mwi-labsim-tab-configure')
            .addEventListener('click', () => this._switchTab('configure'));
        this.panel
            .querySelector('#mwi-labsim-tab-maxlevel')
            .addEventListener('click', () => this._switchTab('maxlevel'));
        this.panel.querySelector('#mwi-labsim-tab-upgrade').addEventListener('click', () => this._switchTab('upgrade'));
        this.panel
            .querySelector('#mwi-labsim-tab-skilling')
            .addEventListener('click', () => this._switchTab('skilling'));
        this.panel
            .querySelector('#mwi-labsim-tab-forecast')
            .addEventListener('click', () => this._switchTab('forecast'));

        // Configure listeners
        this.panel.querySelector('#mwi-labsim-monster').addEventListener('change', (e) => {
            this._onMonsterChange(e.target.value);
            // Every level source is per monster, so the readout is stale the
            // moment the fight changes
            this._refreshLevelSourceReadout();
            // The Configure fight is the trigger tuning's fight under that scope
            this._onTriggerScopeChanged();
        });
        this.panel.querySelector('#mwi-labsim-level').addEventListener('change', () => {
            this._readRoomLevelBox();
            this._refreshLevelSourceReadout();
            this._onTriggerScopeChanged();
        });

        // Max Level listeners
        this.panel.querySelector('#mwi-labsim-run').addEventListener('click', () => this._onSimulate());
        this.panel.querySelector('#mwi-labsim-stop').addEventListener('click', () => {
            // Stops the run, keeps the warm workers - see the Combat Sim Stop
            cancelActiveSimulations();
            this.isRunning = false;
            this._setStatus('Labyrinth simulation cancelled.');
            this.panel.querySelector('#mwi-labsim-progress').style.display = 'none';
        });
        this.panel.querySelector('#mwi-labsim-findmax').addEventListener('change', (e) => {
            this._labyFindMaxMode = e.target.checked;
            const levelInput = this.panel.querySelector('#mwi-labsim-level');
            levelInput.disabled = e.target.checked;
            levelInput.style.opacity = e.target.checked ? '0.4' : '1';
        });
        // Precision is read live from the setting at sim time (see _onSimulate),
        // so persisting the input's value is all it takes for the next run — and
        // the same knob in Settings and the labyrinth tile calculator stays in
        // step, since all three read and write the one setting.
        this.panel.querySelector('#mwi-labsim-precision').addEventListener('change', (e) => {
            const n = Math.min(10, Math.max(0.1, Number(e.target.value) || 1));
            e.target.value = String(n);
            config.setSettingValue('labyrinthSimPrecision', n);
        });
        // Max hours / Uncapped are read live at sim time (see _onSimulate).
        // Persist so the choice survives a refresh — and both are shared with
        // every other labyrinth sim, so the twin box on the Upgrade tab is kept
        // in step the way the precision inputs already are.
        this.panel.querySelector('#mwi-labsim-maxhours').addEventListener('change', (e) => {
            const n = readHoursBox(e.target, { fallback: DEFAULT_LAB_SIM_MAX_HOURS });
            config.setSettingValue('labyrinthSimMaxHours', n);
            const twin = this.panel.querySelector('#mwi-labsim-upgrade-maxhours');
            if (twin) twin.value = String(n);
        });
        this.panel.querySelector('#mwi-labsim-uncapped').addEventListener('change', (e) => {
            config.setSettingValue('labyrinthSimCaps', e.target.checked ? 'precision' : 'capped');
            const twin = this.panel.querySelector('#mwi-labsim-upgrade-uncapped');
            if (twin) twin.checked = e.target.checked;
        });

        // Upgrade listeners
        this.panel.querySelector('#mwi-labsim-upgrade-run').addEventListener('click', () => this._onUpgradeAnalyze());
        // Remember the chosen player by name so a tab switch (which rebuilds the
        // dropdown) restores it instead of snapping back to the first entry.
        this.panel.querySelector('#mwi-labsim-upgrade-player').addEventListener('change', (e) => {
            const opt = e.target.selectedOptions?.[0];
            this._upgradePlayerName = opt?.dataset?.name || opt?.textContent || null;
            this._onTriggerScopeChanged();
        });
        this.panel.querySelector('#mwi-labsim-upgrade-precision').addEventListener('change', (e) => {
            const n = Math.min(10, Math.max(0.1, Number(e.target.value) || 1));
            e.target.value = String(n);
            config.setSettingValue('labyrinthSimPrecision', n);
            // Keep the Single Sim tab's precision box in step — they share one setting
            const twin = this.panel.querySelector('#mwi-labsim-precision');
            if (twin) twin.value = String(n);
        });
        this.panel.querySelector('#mwi-labsim-upgrade-maxhours').addEventListener('change', (e) => {
            const n = readHoursBox(e.target, { fallback: DEFAULT_LAB_SIM_MAX_HOURS });
            config.setSettingValue('labyrinthSimMaxHours', n);
            const twin = this.panel.querySelector('#mwi-labsim-maxhours');
            if (twin) twin.value = String(n);
        });
        this.panel.querySelector('#mwi-labsim-upgrade-uncapped').addEventListener('change', (e) => {
            config.setSettingValue('labyrinthSimCaps', e.target.checked ? 'precision' : 'capped');
            const twin = this.panel.querySelector('#mwi-labsim-uncapped');
            if (twin) twin.checked = e.target.checked;
        });
        this.panel.querySelectorAll('[data-lab-upgrade-dimension]').forEach((box) => {
            box.addEventListener('change', () => {
                try {
                    this._onUpgradeSelectionChanged();
                } finally {
                    // A redraw that throws must not leave the ticked set unsaved
                    void this._saveUpgradeSelection();
                }
            });
        });
        this.panel.querySelector('#mwi-labsim-upgrade-scope').addEventListener('change', () => {
            try {
                this._populateUpgradeTargets();
                this._onUpgradeSelectionChanged();
            } finally {
                // A redraw that throws must not leave the chosen scope unsaved
                void this._saveUpgradeSelection();
            }
            // The Tune triggers section tunes the fights this scope names
            this._onTriggerScopeChanged();
        });
        this.panel.querySelector('#mwi-labsim-allfights-useskip').addEventListener('change', () => {
            // Saved first: the redraws below read the box, none changes it, and one that throws must not
            // leave the player's tick unsaved (a reload then put the old tick back)
            void this._saveUpgradeInputs();
            this._populateUpgradeTargets(this._getChosenTargets());
            this._onUpgradeSelectionChanged();
            // The trigger tuning's fights take their room levels from the same box
            this._onTriggerScopeChanged();
        });
        for (const id of [
            'upgrade-target-level',
            'house-target-level',
            'shrine-target-level',
            'community-target-level',
        ]) {
            const box = this.panel.querySelector(`#mwi-labsim-${id}`);
            box?.addEventListener('change', () => void this._saveUpgradeInputs());
            // Saved as it is typed too: closing the page before leaving the box would lose it (storage debounces
            // the write and flushes it on teardown)
            box?.addEventListener('input', () => void this._saveUpgradeInputs());
        }
        this.panel.querySelector('#mwi-labsim-level-source').addEventListener('change', () => {
            // Saved first: the readout is drawn from the box and changes nothing in it, and one that throws must
            // not leave the player's choice unsaved
            void this._saveUpgradeSelection();
            this._refreshLevelSourceReadout();
            this._onTriggerScopeChanged();
        });
        this.panel.querySelector('#mwi-labsim-swap-aura-only')?.addEventListener('change', () => {
            void this._saveUpgradeSelection();
        });
        this.panel.querySelector('#mwi-labsim-shrine-cap-guild')?.addEventListener('change', () => {
            void this._saveUpgradeSelection();
        });
        this.panel.querySelector('#mwi-labsim-upgrade-room-levels')?.addEventListener('change', () => {
            this._refreshRoomLevelControls();
            void this._saveUpgradeSelection();
        });
        this.panel.querySelector('#mwi-labsim-upgrade-target-floor')?.addEventListener('change', (e) => {
            const floor = Math.max(0, parseInt(e.target.value, 10) || 0);
            e.target.value = floor ? String(floor) : '';
            void this._saveUpgradeSelection();
        });
        // Capture phase, so it sees every box's change before the box's own handler saves (see `_watchInputEdits`)
        this.panel.addEventListener(
            'change',
            (event) => {
                const id = event.target?.id;
                if (id) for (const watch of this._inputWatches) watch.ids.add(id);
            },
            true
        );
        // Typing counts as the player's change too (a box saved as it is typed is touched before it is left)
        this.panel.addEventListener(
            'input',
            (event) => {
                const id = event.target?.id;
                if (id) for (const watch of this._inputWatches) watch.ids.add(id);
            },
            true
        );
        // What the panel remembers is asked for on one transaction (a second for the records that must tell
        // an unreadable one from an absent one) instead of two dozen separate reads, each of which queued
        // behind every other feature's at startup
        const startupReads = createStartupReader({
            plain: [RESULTS_VIEW_KEY],
            scoped: [TOKEN_BUFF_LEVELS_KEY, LEGACY_UPGRADE_MODE_KEY],
            checked: [
                CHECKED_SWAPS_KEY,
                TRIGGER_CHOICES_KEY,
                UPGRADE_DIMENSIONS_KEY,
                UPGRADE_SCOPE_KEY,
                UPGRADE_LEVEL_SOURCE_KEY,
                UPGRADE_SWAP_AURA_KEY,
                SHRINE_CAP_GUILD_KEY,
                UPGRADE_ROOM_LEVELS_KEY,
                UPGRADE_TARGET_FLOOR_KEY,
                UPGRADE_INPUTS_KEY,
            ],
        });
        // What the player changes while a record's first read is out (see the restore of each)
        this._triggerBase = this._tokenBase = this._swapsBase = null;
        this._swapsLastRead = null;
        this._swapsUnread = null;
        this._swapsRetry = null;
        this._clearSwapRetryTimer();
        this._tokenReset = false;
        void this._restoreUpgradeSelection(startupReads);
        void this._restoreTokenBuffLevels(startupReads);
        void this._loadViewChoices(startupReads);
        this._watchNarrowWindow();
        // After feature startup rather than during the build: the saved results are a large record and the
        // panel is hidden until opened (the Combat Sim does the same). The restore already stands down when a
        // run or a pull has drawn a table by the time it lands and draws into the hidden Upgrade tab when it
        // does arrive; the panel and character are rechecked first because the key is built when the read
        // starts, not when it was asked for.
        const restorePanel = this.panel;
        const restoreOwner = dataManager.getCurrentCharacterId();
        void runInBackground('labSimUpgradeResults', async () => {
            if (!this.panel || this.panel !== restorePanel || !this._stillSameCharacter(restoreOwner)) return;
            await this._restoreUpgradeResults();
        });
        this._wireSwapBars();
        this._wireLabSections();
        void this._restoreCheckedSwaps({}, startupReads);
        this._wireTriggerBar();
        void this._restoreTriggerChoices(startupReads);
        this.panel.querySelector('#mwi-labsim-ability-targets-toggle').addEventListener('click', () => {
            const grid = this.panel.querySelector('#mwi-labsim-ability-targets');
            const opening = grid.style.display === 'none';
            grid.style.display = opening ? 'flex' : 'none';
            if (opening) {
                this._prefillAbilityTargets(
                    grid,
                    '#mwi-labsim-upgrade-player',
                    '#mwi-labsim-upgrade-target-level',
                    '#mwi-labsim-upgrade-level-type'
                );
            }
        });
        this.panel.querySelector('#mwi-labsim-upgrade-level-type')?.addEventListener('change', (e) => {
            try {
                this._syncAbilityLevelBox(e.target.value);
            } finally {
                void this._saveUpgradeInputs();
            }
        });
        this._wireUpgradeStepBoxes();
        this.panel.querySelector('#mwi-labsim-combat-targets-toggle').addEventListener('click', () => {
            const grid = this.panel.querySelector('#mwi-labsim-combat-targets');
            const opening = grid.style.display === 'none';
            grid.style.display = opening ? 'flex' : 'none';
            if (opening) {
                this._prefillLabCombatTargets();
            }
        });
        this.panel.querySelector('#mwi-labsim-house-targets-toggle')?.addEventListener('click', () => {
            const grid = this.panel.querySelector('#mwi-labsim-house-targets');
            const opening = grid.style.display === 'none';
            grid.style.display = opening ? 'flex' : 'none';
            if (opening) this._buildLabHouseTargets();
        });
        this.panel.querySelector('#mwi-labsim-shrine-targets-toggle')?.addEventListener('click', () => {
            const grid = this.panel.querySelector('#mwi-labsim-shrine-targets');
            const opening = grid.style.display === 'none';
            grid.style.display = opening ? 'flex' : 'none';
            if (opening) this._buildLabShrineTargets();
        });
        this.panel.querySelector('#mwi-labsim-upgrade-stop').addEventListener('click', () => {
            this._upgradeAborted = true;
            // The flag alone only ends the run BETWEEN sims: the analysis polls
            // `abortSignal` between one simulation and the next, so whatever is
            // already in flight still runs to completion. With Uncapped ticked
            // that sim has a million-hour budget and no trial cap, so Stop looked
            // dead — it had in fact been honoured and was waiting on a sim that
            // was never going to end. Terminating the workers is what actually
            // stops it, which is what the Single Sim and Skilling Stop buttons
            // have always done.
            cancelActiveSimulations();
            this.panel.querySelector('#mwi-labsim-upgrade-progress')?.style.setProperty('display', 'none');
            this._setStatus('Upgrade analysis cancelled.');
        });

        // Skilling listeners
        this.panel
            .querySelector('#mwi-labsim-skilling-calc')
            .addEventListener('click', () => this._onSkillingCalculate());
        this.panel
            .querySelector('#mwi-labsim-skilling-upgrade')
            .addEventListener('click', () => this._onSkillingUpgradeAnalyze());
        this.panel.querySelector('#mwi-labsim-skilling-useskip').addEventListener('change', (e) => {
            const levelInput = this.panel.querySelector('#mwi-labsim-skilling-level');
            if (levelInput) levelInput.disabled = e.target.checked;
            void this._saveSkillingInputs();
        });
        for (const id of ['level', 'community-level']) {
            this.panel
                .querySelector(`#mwi-labsim-skilling-${id}`)
                ?.addEventListener('change', () => void this._saveSkillingInputs());
            this.panel
                .querySelector(`#mwi-labsim-skilling-${id}`)
                ?.addEventListener('input', () => void this._saveSkillingInputs());
        }
        this.panel.querySelector('#mwi-labsim-skilling-stop').addEventListener('click', () => {
            this._skillingAborted = true;
        });
        this.panel.querySelector('#mwi-labsim-skilling-filter').addEventListener('change', () => {
            // Saved first: the table is drawn from the box and changes nothing in it
            void this._saveSkillingInputs();
            this._renderSkillLoadoutTable();
        });
        this.panel.querySelector('#mwi-labsim-skilling-plan').addEventListener('click', () => this._onSkillingPlan());
        this.panel
            .querySelector('#mwi-labsim-skilling-combine')
            .addEventListener('click', () => this._onSkillingCombine());
        for (const id of ['room-levels', 'target-clear', 'target-floor']) {
            this.panel
                .querySelector(`#mwi-labsim-skilling-${id}`)
                .addEventListener('change', () => this._onSkillingGoalInputsChanged());
        }

        this._populateMonsters();
        // Recorded runs outlive the session, so they are read back as the panel
        // is built rather than when the first one is added
        void this._comparison.load();
        // Here rather than at module scope, where the other panels ask: this one
        // is built by its feature module and only if the setting is on, so
        // asking any earlier would be asking about a panel that does not exist
        this._shown = false;
        this.restore();
    }

    /** @private */
    _populateMonsters() {
        const select = this.panel?.querySelector('#mwi-labsim-monster');
        if (!select) return;

        // Rebuilt on every open: the monster already chosen stays chosen
        const chosen = select.value;
        populateSimEntitySelect(select, getLabyrinthMonsters());
        if ([...select.options].some((option) => option.value === chosen)) select.value = chosen;
    }

    /** @private */
    _onMonsterChange(monsterHrid) {
        if (!monsterHrid || !this._editor?.isInitialized()) return;
        // Your saved loadout is not what an imported build wears
        if (this._importedBuild) return;
        const monsterId = monsterHrid.split('/').pop();
        const pascal = monsterId
            .split('_')
            .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
            .join('');
        const loadoutId = dataManager.characterData?.characterSetting?.[`labyrinthLoadout${pascal}`];
        if (!loadoutId) return;
        const snapshot = (loadoutSnapshot() || bundledLoadoutSnapshot).snapshots[loadoutId];
        if (!snapshot?.name) return;
        // The snapshot itself, not its name: two loadouts can share a name, and a name lookup applies the first
        this._editor.applyLoadoutByName(snapshot);
    }

    /** @private */
    _populateUpgradePlayerSelector() {
        const select = this.panel?.querySelector('#mwi-labsim-upgrade-player');
        if (!select) return;

        const playerInfo = this._editor?.getPlayerInfo() || [];
        select.innerHTML = '';
        playerInfo.forEach((p, i) => {
            const option = document.createElement('option');
            option.value = i;
            option.textContent = p.name || `Player ${i + 1}`;
            option.dataset.name = p.name || '';
            select.appendChild(option);
        });

        if (playerInfo.length === 0) {
            const option = document.createElement('option');
            option.value = 0;
            option.textContent = 'Player 1';
            select.appendChild(option);
            return;
        }

        // Restore the remembered pick (so switching tabs does not reset it),
        // else default to the local character rather than whichever party member
        // happens to be first, else the first entry.
        const nameIndex = (name) =>
            name ? playerInfo.findIndex((p) => (p.name || '').toLowerCase() === String(name).toLowerCase()) : -1;
        let index = nameIndex(this._upgradePlayerName);
        if (index < 0) index = nameIndex(dataManager.getCurrentCharacterName?.());
        if (index < 0) index = 0;
        select.value = String(index);
        // Pin what we landed on so the next rebuild keeps it.
        this._upgradePlayerName = playerInfo[index]?.name || null;
    }

    /**
     * The Single Sim room level: 1 to 1300, and the box is rewritten to the level that will run
     * (a blank or unreadable box runs 100, as it always has).
     * @returns {number}
     * @private
     */
    _readRoomLevelBox() {
        return readWholeNumberBox(this.panel?.querySelector('#mwi-labsim-level'), { fallback: 100, min: 1, max: 1300 });
    }

    /**
     * The Max hours box ("#id"), rewritten to the hours that will run; the twin box on the other tab shows the same.
     * @param {string} selector - '#mwi-labsim-maxhours' or '#mwi-labsim-upgrade-maxhours'
     * @returns {number}
     * @private
     */
    _readLabMaxHours(selector) {
        const hours = readHoursBox(this.panel?.querySelector(selector), { fallback: DEFAULT_LAB_SIM_MAX_HOURS });
        const twinSelector =
            selector === '#mwi-labsim-maxhours' ? '#mwi-labsim-upgrade-maxhours' : '#mwi-labsim-maxhours';
        const twin = this.panel?.querySelector(twinSelector);
        if (twin) twin.value = String(hours);
        return hours;
    }

    /**
     * What the Configure tab's Level box holds.
     * @returns {number} 0 when it holds nothing usable
     * @private
     */
    _configureLevel() {
        return Math.max(0, Math.floor(Number(this.panel?.querySelector('#mwi-labsim-level')?.value) || 0));
    }

    /**
     * The room level this monster's skip threshold sends the character to.
     *
     * A Recommend run's answer when there is one — that is the threshold with an
     * objective behind it, the highest one whose rooms still clear at the Target
     * Win % — and the threshold actually configured in the automation table
     * otherwise.
     * @param {string} monsterHrid - Labyrinth monster
     * @returns {number} 0 when neither resolves
     * @private
     */
    _skipRoomLevel(monsterHrid) {
        if (!monsterHrid) return 0;
        const recommended =
            (labyrinthClearRate() || bundledLabyrinthClearRate).getRecommendedCombatRoomLevel?.(monsterHrid) || 0;
        return (
            recommended || (labyrinthClearRate() || bundledLabyrinthClearRate).getCombatSkipRoomLevel(monsterHrid) || 0
        );
    }

    /**
     * Which level the Configure-fight scope is being analysed at, resolved.
     *
     * The Sim max figure is whatever the last Find Max run produced for this
     * monster, kept per monster for the life of the panel — it is a property of
     * the fight rather than of the panel, and the box it used to be written into
     * was overwritten by the next monster's search. It is not persisted: a max
     * level is a statement about the gear it was searched with, and gear changes
     * between sessions far more often than it does inside one.
     *
     * @param {string} [monsterHrid] - Defaults to the Configure tab's monster
     * @returns {{level: number, usedSource: string, label: string, fellBack: boolean}}
     * @private
     */
    _resolveTargetLevel(monsterHrid = this.panel?.querySelector('#mwi-labsim-monster')?.value || '') {
        return resolveLabTargetLevel({
            source: this._getLevelSource(),
            simMaxLevel: this._maxLevelFor(monsterHrid),
            skipLevel: this._skipRoomLevel(monsterHrid),
            configureLevel: this._configureLevel(),
        });
    }

    /**
     * Which of the three level sources the Configure-fight scope is set to.
     * @returns {string} A key from `LAB_LEVEL_SOURCES`
     * @private
     */
    _getLevelSource() {
        return this.panel?.querySelector('#mwi-labsim-level-source')?.value || 'configure';
    }

    /**
     * Show the level the current source comes to, beside the source itself.
     *
     * The whole point of the control is that the number it produces is visible
     * before Analyze is pressed — a scope that quietly ran at 100 because that
     * is what the Level box opens on is what it replaces.
     * @private
     */
    _refreshLevelSourceReadout() {
        const label = this.panel?.querySelector('#mwi-labsim-level-source-label');
        const readout = this.panel?.querySelector('#mwi-labsim-level-source-resolved');
        if (!label || !readout) return;

        label.style.display = this._getUpgradeScopeMode() === 'current' ? 'inline-flex' : 'none';

        const source = this._getLevelSource();
        const resolved = this._resolveTargetLevel();
        if (source === 'sim_max' && resolved.usedSource !== 'sim_max') {
            // Not "unavailable": Analyze runs the search itself. Saying which
            // level it would use instead would be a promise it does not keep.
            readout.textContent = 'not simmed yet — Analyze will search';
            readout.title = 'Find Max has not run for this monster this session. Analyze runs it before the analysis.';
            return;
        }
        readout.textContent = resolved.level ? `= L${resolved.level}` : 'no level resolves';
        readout.title = resolved.fellBack
            ? `${resolved.label} — the level you asked for has no value, so this is what will be used.`
            : resolved.label;
    }

    /**
     * The candidate sets currently checked on the Upgrade tab.
     * @returns {string[]}
     * @private
     */
    _getUpgradeDimensions() {
        return [...(this.panel?.querySelectorAll('[data-lab-upgrade-dimension]') || [])]
            .filter((box) => box.checked && !box.disabled)
            .map((box) => box.getAttribute('data-lab-upgrade-dimension'));
    }

    /**
     * The candidate sets to remember: the ones in use, and Talismans while its tick only waits for the game data.
     * @returns {string[]}
     * @private
     */
    _tickedDimensions() {
        const box = this.panel?.querySelector('[data-lab-upgrade-dimension="talisman"]');
        const waiting = box?.checked && box.disabled;
        return [...this._getUpgradeDimensions(), ...(waiting ? ['talisman'] : [])];
    }

    /**
     * Which fights the Upgrade tab is weighing them for.
     * @returns {string} `current` | `all` | `selected`
     * @private
     */
    _getUpgradeScopeMode() {
        return this.panel?.querySelector('#mwi-labsim-upgrade-scope')?.value || 'current';
    }

    /**
     * The monsters ticked in the subset picker.
     * @returns {string[]}
     * @private
     */
    _getChosenTargets() {
        return [...(this.panel?.querySelectorAll('[data-lab-target]') || [])]
            .filter((box) => box.checked)
            .map((box) => box.getAttribute('data-lab-target'));
    }

    /**
     * Every labyrinth fight the current Use Skip Levels setting can resolve.
     *
     * Served from what the picker was last built with rather than recollected:
     * collecting fights builds a player DTO per monster, and this is asked once
     * per checkbox click.
     * @returns {string[]} Monster hrids, in labyrinth order
     * @private
     */
    _allUpgradeTargets() {
        if (!this._upgradeTargetHrids) {
            const useSkipLevels = this.panel?.querySelector('#mwi-labsim-allfights-useskip')?.checked ?? true;
            this._upgradeTargetHrids = this._collectLabyrinthFights(useSkipLevels).map((fight) => fight.monsterHrid);
        }
        return this._upgradeTargetHrids;
    }

    /**
     * How many fights the current scope comes to — what the availability rules
     * and the summary line are both asking about.
     * @returns {number}
     * @private
     */
    _upgradeTargetCount() {
        return labScopeTargetCount(
            this._getUpgradeScopeMode(),
            this._allUpgradeTargets().length,
            this._getChosenTargets().length
        );
    }

    /**
     * Build the subset picker from the labyrinth's own fight list.
     *
     * Called on the way into the tab and whenever the scope changes, because
     * game data — and the player's skip thresholds — are not available when the
     * panel is built. Ticks are preserved across rebuilds; a fight that has
     * stopped resolving simply drops out.
     * @param {string[]} [preselect] - Monsters to tick, defaulting to whatever
     *   is ticked now
     * @private
     */
    _populateUpgradeTargets(preselect = null) {
        const grid = this.panel?.querySelector('#mwi-labsim-target-list');
        if (!grid) return;

        const previouslyChosen = new Set(preselect || this._getChosenTargets());
        const useSkipLevels = this.panel.querySelector('#mwi-labsim-allfights-useskip')?.checked ?? true;
        const fights = this._collectLabyrinthFights(useSkipLevels);
        this._upgradeTargetHrids = fights.map((fight) => fight.monsterHrid);

        if (!fights.length) {
            grid.innerHTML =
                '<span style="color:' +
                GAME_COLORS.textDim +
                '; font-size:11px;">No labyrinth fights resolve to a room level yet — ' +
                'set combat skip levels in the game, or enter the labyrinth.</span>';
            return;
        }

        grid.innerHTML =
            '<span style="color:' +
            GAME_COLORS.textDim +
            '; font-size:11px; flex-basis:100%;">Rooms to weigh — leave out the ones you ' +
            'already clear comfortably:</span>' +
            '<span style="display:inline-flex; gap:6px; flex-basis:100%; margin-bottom:2px;">' +
            `<button data-lab-target-all="1" style="${CHIP_BUTTON_STYLE}">All</button>` +
            `<button data-lab-target-none="1" style="${CHIP_BUTTON_STYLE}">None</button>` +
            '</span>' +
            fights
                .map(
                    (fight) => `
                <label style="display:inline-flex; align-items:center; gap:4px; color:#aaa; font-size:11px; cursor:pointer;"
                    title="${fight.loadoutName} · room level ${fight.roomLevel}">
                    <input type="checkbox" data-lab-target="${fight.monsterHrid}" style="margin:0; cursor:pointer;"${
                        previouslyChosen.has(fight.monsterHrid) ? ' checked' : ''
                    }>
                    ${simEntityLabelHtml(fight.monsterHrid, fight.monsterName)} <span style="color:${GAME_COLORS.textDim};">L${fight.roomLevel}</span>
                </label>`
                )
                .join('');

        grid.querySelectorAll('[data-lab-target]').forEach((box) => {
            box.addEventListener('change', () => {
                try {
                    this._onUpgradeSelectionChanged();
                } finally {
                    void this._saveUpgradeSelection();
                }
                this._onTriggerScopeChanged();
            });
        });
        const setAll = (checked) => {
            grid.querySelectorAll('[data-lab-target]').forEach((box) => {
                box.checked = checked;
            });
            try {
                this._onUpgradeSelectionChanged();
            } finally {
                void this._saveUpgradeSelection();
            }
            this._onTriggerScopeChanged();
        };
        grid.querySelector('[data-lab-target-all]')?.addEventListener('click', () => setAll(true));
        grid.querySelector('[data-lab-target-none]')?.addEventListener('click', () => setAll(false));
    }

    /**
     * Show only the controls the current selection actually uses, and grey out
     * the ones this target scope cannot answer.
     *
     * A checkbox that would be quietly ignored is worse than one that is
     * visibly unavailable and says why, so an unavailable dimension is
     * disabled with the reason on its tooltip rather than dropped at run time.
     * @private
     */
    _onUpgradeSelectionChanged() {
        if (!this.panel) return;

        const scopeMode = this._getUpgradeScopeMode();
        const targetCount = this._upgradeTargetCount();
        const availability = labDimensionAvailability(scopeMode, targetCount);
        // Hidden until the game data has talismans, and never run while hidden
        const talismans = talismanRankingAvailable();
        if (!talismans) availability.talisman = { enabled: false, reason: 'The talisman data has not loaded.' };
        const talismanChip = this.panel.querySelector('[data-lab-mode-chip="talisman"]');
        if (talismanChip) talismanChip.style.display = talismans ? 'inline-flex' : 'none';

        this.panel.querySelectorAll('[data-lab-upgrade-dimension]').forEach((box) => {
            const key = box.getAttribute('data-lab-upgrade-dimension');
            const state = availability[key] || { enabled: true, reason: '' };
            box.disabled = !state.enabled;
            const label = this.panel.querySelector(`[data-lab-mode-label="${key}"]`);
            // Restored rather than left behind when the reason no longer
            // applies: a set refused for one scope kept explaining itself in
            // every other scope, where the explanation was untrue
            if (label) {
                label.title = state.reason || LAB_UPGRADE_DIMENSIONS.find((d) => d.key === key)?.title || '';
            }
        });

        const dimensions = new Set(this._getUpgradeDimensions());
        const isLevelMode = dimensions.has('ability_level');
        const isCombatLevelMode = dimensions.has('combat_level');

        this.panel.querySelectorAll('[data-lab-mode-chip]').forEach((chip) => {
            const key = chip.getAttribute('data-lab-mode-chip');
            const on = dimensions.has(key);
            const usable = availability[key]?.enabled !== false;
            chip.style.borderColor = on ? ACCENT_BTN_BORDER : GAME_COLORS.border;
            chip.style.background = on ? ACCENT_BG : 'transparent';
            chip.style.opacity = usable ? '1' : '0.45';
            const label = chip.querySelector('label');
            if (label) label.style.color = on ? '#e0e0e0' : '#888';
        });
        this.panel.querySelectorAll('[data-lab-mode-options]').forEach((group) => {
            group.style.display = dimensions.has(group.getAttribute('data-lab-mode-options')) ? 'inline-flex' : 'none';
        });
        // The ceiling the game reports, once its data has loaded; the template carries the fallback
        const shrineBox = this.panel.querySelector('#mwi-labsim-shrine-target-level');
        if (shrineBox) shrineBox.max = String(getGuildShrineMaxLevel());

        // Combat Levels has its own mode, number and Steps now, as in the combat sim
        const levelGroup = this.panel.querySelector('#mwi-labsim-upgrade-level-group');
        if (levelGroup) levelGroup.style.display = isLevelMode ? 'inline-flex' : 'none';

        // Every type works at every scope: ability levels are character-wide, so each loadout carries the same
        // ones and a Target Lv or Next mult. of asks the same thing of all of them
        const levelType = this.panel.querySelector('#mwi-labsim-upgrade-level-type');
        if (levelType) levelType.style.display = isLevelMode ? '' : 'none';
        // The Steps box follows the type
        this._syncAbilityStepsBox();

        const abilityGrid = this.panel.querySelector('#mwi-labsim-ability-targets');
        if (!isLevelMode) abilityGrid.style.display = 'none';
        if (!isCombatLevelMode) this.panel.querySelector('#mwi-labsim-combat-targets').style.display = 'none';

        // The grid lists whatever the target scope covers, so a scope change is
        // a change to the list — leaving it showing one loadout's abilities
        // after the scope grew to ten fights is exactly the bug it had
        if (isLevelMode && abilityGrid.style.display !== 'none') {
            this._prefillAbilityTargets(
                abilityGrid,
                '#mwi-labsim-upgrade-player',
                '#mwi-labsim-upgrade-target-level',
                '#mwi-labsim-upgrade-level-type'
            );
        }

        // Scope row: the subset picker and the skip-level rule only mean
        // something once the analysis is walking the labyrinth's own fight list
        const targetList = this.panel.querySelector('#mwi-labsim-target-list');
        const useSkipLabel = this.panel.querySelector('#mwi-labsim-allfights-useskip-label');
        if (targetList) targetList.style.display = scopeMode === 'selected' ? 'flex' : 'none';
        if (useSkipLabel) useSkipLabel.style.display = scopeMode === 'current' ? 'none' : 'flex';

        this._refreshLevelSourceReadout();

        const summary = this.panel.querySelector('#mwi-labsim-scope-summary');
        if (summary) {
            summary.textContent =
                scopeMode === 'current'
                    ? 'One fight, from the Configure tab — the only scope that also ranks labyrinth token buffs.'
                    : targetCount === 0
                      ? 'No fights resolve to a room level yet.'
                      : `${targetCount} fight${targetCount === 1 ? '' : 's'}, each with its assigned loadout.`;
        }
    }

    /**
     * The analysis the Upgrade tab's controls currently describe.
     *
     * The whole point of splitting the old Mode dropdown in two is that the
     * combination is worked out rather than enumerated, so this is the one
     * place that reads the controls and the only thing Analyze consults.
     * @returns {Object} From `planLabUpgradeRun`
     * @private
     */
    _planFromControls() {
        return planLabUpgradeRun({
            dimensions: this._getUpgradeDimensions(),
            scopeMode: this._getUpgradeScopeMode(),
            chosenMonsters: this._getChosenTargets(),
            allMonsters: this._allUpgradeTargets(),
            configureMonsterHrid: this.panel?.querySelector('#mwi-labsim-monster')?.value || '',
        });
    }

    /**
     * Persist the checked sets and the target scope so the next Analyze starts
     * where the last one left off.
     * @private
     */
    async _saveUpgradeSelection() {
        try {
            // Issued together rather than awaited one after another. Each
            // `writeScoped` resolves its key as it is called, but a
            // non-immediate `storage.set` resolves only when its debounce fires
            // — seconds later — so awaiting between them let a character switch
            // land in the middle and split one selection across two characters:
            // the arriving character keeping their own checked sets while
            // inheriting the departing character's target scope, which is a
            // combination neither of them ever chose.
            // Only the keys whose value moved are written (see `_writeScopedIfChanged`).
            const values = this._upgradeSelectionValues();
            await Promise.all([
                this._writeScopedIfChanged(UPGRADE_DIMENSIONS_KEY, values[UPGRADE_DIMENSIONS_KEY]),
                this._writeScopedIfChanged(UPGRADE_SCOPE_KEY, values[UPGRADE_SCOPE_KEY]),
                this._writeScopedIfChanged(UPGRADE_LEVEL_SOURCE_KEY, values[UPGRADE_LEVEL_SOURCE_KEY]),
                this._writeScopedIfChanged(UPGRADE_SWAP_AURA_KEY, values[UPGRADE_SWAP_AURA_KEY]),
                this._writeScopedIfChanged(SHRINE_CAP_GUILD_KEY, values[SHRINE_CAP_GUILD_KEY]),
                this._writeScopedIfChanged(UPGRADE_ROOM_LEVELS_KEY, values[UPGRADE_ROOM_LEVELS_KEY]),
                this._writeScopedIfChanged(UPGRADE_TARGET_FLOOR_KEY, values[UPGRADE_TARGET_FLOOR_KEY]),
            ]);
        } catch (error) {
            console.error('[LabSimUI] Failed to save upgrade selection:', error);
        }
    }

    /**
     * What the Upgrade tab's controls hold, by the unscoped key each is saved under.
     * @returns {Record<string, *>}
     * @private
     */
    _upgradeSelectionValues() {
        return {
            [UPGRADE_DIMENSIONS_KEY]: this._tickedDimensions(),
            [UPGRADE_SCOPE_KEY]: { mode: this._getUpgradeScopeMode(), monsters: this._getChosenTargets() },
            [UPGRADE_LEVEL_SOURCE_KEY]: this._getLevelSource(),
            // The box's own state, not the gated answer below: unchecking
            // Ability Swaps would otherwise save a false over the tick and
            // lose it the moment the set is checked again
            [UPGRADE_SWAP_AURA_KEY]: Boolean(this.panel?.querySelector('#mwi-labsim-swap-aura-only')?.checked),
            // The box's own state too — gating it on whether Guild Shrine is
            // checked would save a stale true over an unchecking that happened
            // while the set itself was off
            [SHRINE_CAP_GUILD_KEY]: Boolean(this.panel?.querySelector('#mwi-labsim-shrine-cap-guild')?.checked),
            [UPGRADE_ROOM_LEVELS_KEY]: this._getRankByRoomLevels(),
            [UPGRADE_TARGET_FLOOR_KEY]: this._getTargetFloor(),
        };
    }

    /**
     * Note what the controls hold, just restored from storage, as what each key stores.
     *
     * The controls are the stored values as read — or the defaults a missing or retired value
     * reads as, which is the same thing to every reader — so a save after this writes only
     * what the player then changes, and never a default over a value a sync pull brings.
     * @param {Record<string, *>} values - From `_upgradeSelectionValues` or `_skillingGoalValues`
     * @param {Record<string, string>} keys - Unscoped key → the scoped key it was read from
     * @private
     */
    _rememberRestored(values, keys) {
        for (const [base, value] of Object.entries(values)) {
            if (keys[base]) this._storedValues.remember(keys[base], value);
        }
    }

    /**
     * Write one key of a grouped save, if its value differs from what this page last saw stored.
     *
     * A group save reads every control, so writing them all put this page's copy of every
     * other key back over one a sync pull had just changed. Only the key the player changed
     * differs from what was last read or written, so only it is written. The key is resolved
     * as this is called, so the calls of one save, made together, cannot split across a
     * character switch.
     * @param {string} base - Unscoped key
     * @param {*} value - The value the controls hold
     * @returns {Promise<*>} The write, or nothing when there is none
     * @private
     */
    _writeScopedIfChanged(base, value) {
        const scopedKey = characterKey(base);
        // Not a key this page has read: it may hold a record nobody here has seen, and what the controls show
        // is only the template's defaults until the read is applied. The restore saves what the player changed.
        if (!this._storedValues.observed(scopedKey)) return Promise.resolve();
        if (!this._storedValues.differs(scopedKey, value)) return Promise.resolve();
        // Noted as stored only while the write holds: one that fails is tried again by the next save
        return this._storedValues.track(scopedKey, value, writeScoped(base, value, 'settings'));
    }

    /**
     * What the Upgrade tab's remembered inputs hold now (see `UPGRADE_INPUTS_KEY`).
     * @returns {Object}
     * @private
     */
    _upgradeInputsValues() {
        const read = (id) => this.panel?.querySelector(id)?.value ?? '';
        const budgetText = this._allFightsBudgetText;
        return {
            useSkip: this.panel?.querySelector('#mwi-labsim-allfights-useskip')?.checked ?? true,
            abilityType: read('#mwi-labsim-upgrade-level-type') || 'increment',
            abilityLevel: read('#mwi-labsim-upgrade-target-level'),
            house: read('#mwi-labsim-house-target-level'),
            shrine: read('#mwi-labsim-shrine-target-level'),
            community: read('#mwi-labsim-community-target-level'),
            equipKind: read('#mwi-labsim-equip-step-kind') || 'breakpoints',
            equipSteps: read('#mwi-labsim-equip-steps'),
            abilitySteps: read('#mwi-labsim-upgrade-steps'),
            combatType: read('#mwi-labsim-combat-level-type') || 'increment',
            combatBoost: read('#mwi-labsim-combat-level-boost'),
            combatSteps: read('#mwi-labsim-combat-level-steps'),
            houseSteps: read('#mwi-labsim-house-steps'),
            shrineSteps: read('#mwi-labsim-shrine-steps'),
            // Only a budget the plan can use: the text of one the player pressed Plan on
            budget: typeof budgetText === 'string' && Number.isFinite(parseKMB(budgetText)) ? budgetText : '',
        };
    }

    /**
     * Remember the Upgrade tab's inputs. Called from the player's own changes, and by a restore that found a
     * box changed while its read was out. Nothing is written until the record has been read (see `_writeScopedIfChanged`).
     * @private
     */
    async _saveUpgradeInputs() {
        try {
            await this._writeScopedIfChanged(UPGRADE_INPUTS_KEY, this._upgradeInputsValues());
        } catch (error) {
            console.error('[LabSimUI] Failed to save upgrade inputs:', error);
        }
    }

    /**
     * Wire the Steps boxes and the selects beside them: each Steps box takes a whole number from 1 to the max,
     * the House and Shrine ones set their Lv box aside above 1, the Combat Lv type rewrites its number box, and
     * every one of them is remembered with the Upgrade tab's other inputs.
     * @private
     */
    _wireUpgradeStepBoxes() {
        const q = (id) => this.panel?.querySelector(id);
        const save = () => void this._saveUpgradeInputs();
        const stepIds = [
            '#mwi-labsim-equip-steps',
            '#mwi-labsim-upgrade-steps',
            '#mwi-labsim-combat-level-steps',
            '#mwi-labsim-house-steps',
            '#mwi-labsim-shrine-steps',
        ];
        for (const id of ['#mwi-labsim-equip-steps', '#mwi-labsim-upgrade-steps', '#mwi-labsim-combat-level-steps']) {
            q(id)?.addEventListener('change', (e) => {
                e.target.value = String(normalizeLevelSteps(e.target.value));
                save();
            });
        }
        for (const id of ['#mwi-labsim-house-steps', '#mwi-labsim-shrine-steps']) {
            q(id)?.addEventListener('change', (e) => {
                e.target.value = String(normalizeLevelSteps(e.target.value));
                // Saved before the Lv box is set aside: that changes nothing the record holds
                save();
                this._syncSingleStepsBox(e.target);
            });
        }
        // Saved as typed as well (the change above then tidies the number and saves it again)
        for (const id of [...stepIds, '#mwi-labsim-combat-level-boost']) q(id)?.addEventListener('input', save);
        q('#mwi-labsim-equip-step-kind')?.addEventListener('change', save);
        q('#mwi-labsim-combat-level-type')?.addEventListener('change', (e) => {
            try {
                this._syncCombatLevelBox(e.target.value);
            } finally {
                save();
            }
        });
        q('#mwi-labsim-combat-level-boost')?.addEventListener('change', (e) => {
            const val = parseInt(e.target.value, 10);
            if (val > maxLevel()) e.target.value = maxLevel();
            if (val < 1 && e.target.value !== '') e.target.value = 1;
            save();
        });
    }

    /**
     * More than one House or Shrine step sets the Lv box aside, so it is shown as unused.
     * @param {HTMLInputElement} stepsBox - The Steps box (its `data-steps-for` names the Lv box)
     * @private
     */
    _syncSingleStepsBox(stepsBox) {
        const lvBox = stepsBox?.dataset?.stepsFor ? this.panel?.querySelector(stepsBox.dataset.stepsFor) : null;
        if (lvBox) lvBox.disabled = Number(stepsBox.value) > 1;
    }

    /**
     * The Ability Steps box applies to +Levels and Next mult. of, not to an absolute Target Lv.
     * @private
     */
    _syncAbilityStepsBox() {
        const group = this.panel?.querySelector('#mwi-labsim-upgrade-steps-group');
        const type = this.panel?.querySelector('#mwi-labsim-upgrade-level-type')?.value;
        if (group) group.style.display = type === 'target' ? 'none' : 'inline-flex';
    }

    /**
     * Put the Combat Lv number box's value, placeholder and hint in line with its type.
     * @param {string} type - 'increment' | 'next_multiple'
     * @private
     */
    _syncCombatLevelBox(type) {
        const input = this.panel?.querySelector('#mwi-labsim-combat-level-boost');
        if (!input) return;
        const hints = levelBoxHints(type, 'combat skill');
        input.value = hints.value;
        input.placeholder = hints.placeholder;
        input.title = hints.title;
    }

    /**
     * What the Steps boxes ask for, as the options the candidate generator takes. A box whose set is not
     * checked reads as 1 step (today's single candidate), and the Ability Steps box means nothing to an
     * absolute Target Lv.
     * @param {Set<string>} dimensions - The checked sets, `combined` already split into its two
     * @returns {{abilitySteps: number, enhancementSteps: number, enhancementStepKind: string,
     *   combatLevelType: string, combatLevelBoost: number, combatLevelSteps: number, houseSteps: number,
     *   guildShrineSteps: number}}
     * @private
     */
    _readUpgradeSteps(dimensions) {
        const q = (id) => this.panel?.querySelector(id);
        const has = (key) => dimensions.has(key);
        const abilityType = q('#mwi-labsim-upgrade-level-type')?.value || 'increment';
        const combat = has('combat_level');
        return {
            abilitySteps:
                has('ability_level') && abilityType !== 'target'
                    ? normalizeLevelSteps(q('#mwi-labsim-upgrade-steps')?.value)
                    : 1,
            enhancementSteps: has('equipment') ? normalizeLevelSteps(q('#mwi-labsim-equip-steps')?.value) : 1,
            enhancementStepKind: q('#mwi-labsim-equip-step-kind')?.value === 'levels' ? 'levels' : 'breakpoints',
            // The Combat Lv chip's own mode, number (blank means 5, as +Levels has always read it) and Steps
            combatLevelType:
                combat && q('#mwi-labsim-combat-level-type')?.value === 'next_multiple' ? 'next_multiple' : 'increment',
            combatLevelBoost: combat
                ? Math.min(maxLevel(), parseInt(q('#mwi-labsim-combat-level-boost')?.value, 10) || 5)
                : 5,
            combatLevelSteps: combat ? normalizeLevelSteps(q('#mwi-labsim-combat-level-steps')?.value) : 1,
            houseSteps: has('house') ? normalizeLevelSteps(q('#mwi-labsim-house-steps')?.value) : 1,
            guildShrineSteps: has('guild_shrine') ? normalizeLevelSteps(q('#mwi-labsim-shrine-steps')?.value) : 1,
        };
    }

    /**
     * Put the Ability level box's value, placeholder and hint in line with its type — the one rewrite the
     * type select's own change makes.
     * @param {string} type - 'increment' | 'target' | 'next_multiple'
     * @private
     */
    _syncAbilityLevelBox(type) {
        const input = this.panel?.querySelector('#mwi-labsim-upgrade-target-level');
        if (!input) return;
        const hints = abilityLevelBoxHints(type);
        input.value = hints.value;
        input.placeholder = hints.placeholder;
        input.title = hints.title;
        this._syncAbilityStepsBox();
    }

    /**
     * Start noting which input boxes the player changes, until `_stopWatchingInputEdits`.
     * @returns {{ids: Set<string>, budgetText: *}} `ids` fills with the boxes changed from now on; `budgetText`
     *   is the budget as it stood at the start (the Plan button is not a box change)
     * @private
     */
    _watchInputEdits() {
        const watch = { ids: new Set(), budgetText: this._allFightsBudgetText };
        this._inputWatches.push(watch);
        return watch;
    }

    /**
     * Stop noting changes for a set from `_watchInputEdits`.
     * @param {{ids: Set<string>, budgetText: *}} watch - What it returned
     * @private
     */
    _stopWatchingInputEdits(watch) {
        this._inputWatches = this._inputWatches.filter((w) => w !== watch);
    }

    /**
     * Run a restore's apply step and then put back, on the boxes the player changed while the read was out,
     * the values they hold now: the stored record fills every other box, never the player's own change.
     * @param {{ids: Set<string>, budgetText: *}} watch - From `_watchInputEdits`
     * @param {() => void} apply - Puts the stored record on the boxes
     * @private
     */
    _applyKeepingTouched(watch, apply) {
        const kept = [...watch.ids]
            .map((id) => ({ el: this.panel?.querySelector(`[id="${id}"]`), id }))
            .filter(({ el }) => el)
            .map(({ el }) => ({ el, value: el.value, checked: el.checked }));
        const budget = { text: this._allFightsBudgetText, value: this._allFightsBudget };
        apply();
        for (const { el, value, checked } of kept) {
            if (el.type === 'checkbox') el.checked = checked;
            else el.value = value;
        }
        if (budget.text !== watch.budgetText) {
            this._allFightsBudgetText = budget.text;
            this._allFightsBudget = budget.value;
        }
        // The Steps boxes' side effects follow the values they now hold
        this._syncAbilityStepsBox();
        for (const id of ['#mwi-labsim-house-steps', '#mwi-labsim-shrine-steps']) {
            const box = this.panel?.querySelector(id);
            if (box) this._syncSingleStepsBox(box);
        }
    }

    /**
     * Put a remembered record of the Upgrade tab's inputs on the boxes. A missing record, a missing field
     * or a value the box would not take today leaves that box as it is. Through the boxes' own side effects
     * (the type select's rewrite of the number box), and without a save: nothing here is the player's change.
     * @param {*} saved - The stored record
     * @returns {boolean} Whether the Use Skip Levels box moved
     * @private
     */
    _applyUpgradeInputs(saved) {
        if (!this.panel || !saved || typeof saved !== 'object' || Array.isArray(saved)) return false;
        const q = (id) => this.panel.querySelector(id);
        let skipMoved = false;
        const skipBox = q('#mwi-labsim-allfights-useskip');
        if (skipBox && typeof saved.useSkip === 'boolean') {
            skipMoved = skipBox.checked !== saved.useSkip;
            skipBox.checked = saved.useSkip;
        }
        const typeSelect = q('#mwi-labsim-upgrade-level-type');
        if (typeSelect && ABILITY_LEVEL_TYPES.includes(saved.abilityType)) {
            typeSelect.value = saved.abilityType;
            this._syncAbilityLevelBox(saved.abilityType);
        }
        // The equipment kind, and the Combat Lv type (which rewrites its number box, so it goes first)
        const kindSelect = q('#mwi-labsim-equip-step-kind');
        if (kindSelect && EQUIPMENT_STEP_KINDS.includes(saved.equipKind)) kindSelect.value = saved.equipKind;
        const combatSelect = q('#mwi-labsim-combat-level-type');
        if (combatSelect && COMBAT_LEVEL_TYPES.includes(saved.combatType)) {
            combatSelect.value = saved.combatType;
            this._syncCombatLevelBox(saved.combatType);
        }
        const boxes = [
            ['#mwi-labsim-combat-level-boost', saved.combatBoost, maxLevel()],
            ['#mwi-labsim-upgrade-target-level', saved.abilityLevel, maxLevel()],
            ['#mwi-labsim-house-target-level', saved.house, maxHouseRoomLevel()],
            ['#mwi-labsim-shrine-target-level', saved.shrine, getGuildShrineMaxLevel()],
            ['#mwi-labsim-community-target-level', saved.community, MAX_COMMUNITY_BUFF_LEVEL],
        ];
        for (const [id, value, max] of boxes) {
            const text = restorableLevelText(value, max);
            const box = q(id);
            if (box && text !== null) box.value = text;
        }
        // Steps boxes: a whole number from 1 to the max, as the boxes take it; House and Shrine set their Lv aside
        const stepBoxes = [
            ['#mwi-labsim-equip-steps', saved.equipSteps],
            ['#mwi-labsim-upgrade-steps', saved.abilitySteps],
            ['#mwi-labsim-combat-level-steps', saved.combatSteps],
            ['#mwi-labsim-house-steps', saved.houseSteps],
            ['#mwi-labsim-shrine-steps', saved.shrineSteps],
        ];
        for (const [id, value] of stepBoxes) {
            const text = restorableStepsText(value);
            const box = q(id);
            if (!box || text === null) continue;
            box.value = text;
            this._syncSingleStepsBox(box);
        }
        this._syncAbilityStepsBox();
        // The text and the budget the plan uses move together: the plan reads the number, the box the text
        if (typeof saved.budget === 'string' && Number.isFinite(parseKMB(saved.budget))) {
            this._allFightsBudgetText = saved.budget;
            this._allFightsBudget = parseKMB(saved.budget);
        }
        return skipMoved;
    }

    /**
     * What the Skilling tab's remembered inputs hold now (see `SKILLING_INPUTS_KEY`).
     * @returns {Object}
     * @private
     */
    _skillingInputsValues() {
        const read = (id) => this.panel?.querySelector(id)?.value ?? '';
        return {
            useSkip: this.panel?.querySelector('#mwi-labsim-skilling-useskip')?.checked ?? true,
            roomLevel: read('#mwi-labsim-skilling-level'),
            skill: read('#mwi-labsim-skilling-filter'),
            community: read('#mwi-labsim-skilling-community-level'),
        };
    }

    /**
     * Remember the Skilling tab's inputs; nothing is written until the record has been read.
     * @private
     */
    async _saveSkillingInputs() {
        try {
            await this._writeScopedIfChanged(SKILLING_INPUTS_KEY, this._skillingInputsValues());
        } catch (error) {
            console.error('[LabSimUI] Failed to save skilling inputs:', error);
        }
    }

    /**
     * Put the remembered Use Skip Levels / Room Level / Skill / Community Lv back, once per character.
     * Each goes through the box's own handling: the Room Level box follows the skip box's disabled state and
     * a different Skill redraws the loadout table. A skill the filter no longer lists, or a number out of
     * range, is ignored, and so is the whole record if the player changed a box while it was being read.
     * @private
     */
    async _restoreSkillingInputs() {
        const key = characterKey(SKILLING_INPUTS_KEY);
        if (this._skillingInputsKey === key) return;
        this._skillingInputsKey = key;
        // Captured before the first await — see `_stillSameCharacter`
        const ownerId = dataManager.getCurrentCharacterId();
        // The boxes the player changes while the read is out keep their value; the stored one goes on the rest
        const watch = this._watchInputEdits();
        let read;
        try {
            read = await readScopedChecked(SKILLING_INPUTS_KEY, 'settings');
        } catch (error) {
            console.error('[LabSimUI] Failed to restore skilling inputs:', error);
            read = { ok: false, value: null };
        } finally {
            this._stopWatchingInputEdits(watch);
        }
        if (!this.panel || this._skillingInputsKey !== key || !this._stillSameCharacter(ownerId)) return;
        if (!read.ok) {
            // Unknown, not absent: nothing is noted as stored, so nothing is written over the record, and the
            // next showing of the tab reads it again
            this._skillingInputsKey = null;
            return;
        }
        const saved = read.value;
        const touched = watch.ids;
        const changed = () => touched.size > 0;
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
            this._storedValues.markAbsent(key);
            if (changed()) void this._saveSkillingInputs();
            return;
        }
        const q = (id) => this.panel.querySelector(id);
        const skip = (id) => touched.has(id);
        const skipBox = q('#mwi-labsim-skilling-useskip');
        if (skipBox && !skip('mwi-labsim-skilling-useskip') && typeof saved.useSkip === 'boolean') {
            skipBox.checked = saved.useSkip;
            const levelInput = q('#mwi-labsim-skilling-level');
            if (levelInput) levelInput.disabled = skipBox.checked;
        }
        const roomLevel = restorableLevelText(saved.roomLevel, 1300);
        const levelBox = q('#mwi-labsim-skilling-level');
        if (levelBox && !skip('mwi-labsim-skilling-level') && roomLevel !== null) levelBox.value = roomLevel;
        const community = restorableLevelText(saved.community, MAX_COMMUNITY_BUFF_LEVEL);
        const communityBox = q('#mwi-labsim-skilling-community-level');
        if (communityBox && !skip('mwi-labsim-skilling-community-level') && community !== null) {
            communityBox.value = community;
        }
        const filter = q('#mwi-labsim-skilling-filter');
        const skillListed =
            typeof saved.skill === 'string' &&
            filter &&
            Array.from(filter.options).some((o) => o.value === saved.skill);
        if (skillListed && !skip('mwi-labsim-skilling-filter') && filter.value !== saved.skill) {
            filter.value = saved.skill;
            void this._renderSkillLoadoutTable();
        }
        // What was stored, as the boxes now show it; a box the player changed differs from it, so the one
        // save below writes the stored values with the player's change on top
        if (changed()) {
            this._storedValues.remember(key, saved);
            void this._saveSkillingInputs();
        } else {
            this._rememberRestored(
                { [SKILLING_INPUTS_KEY]: this._skillingInputsValues() },
                { [SKILLING_INPUTS_KEY]: key }
            );
        }
    }

    /**
     * Re-read whatever of this panel's remembered choices a sync pull wrote, for the
     * character on screen, into memory and the controls. The keys are registered live-safe
     * in `sim-sync-keys.js`; without this the page would keep showing — and the next save
     * would write back — the copy from before the pull.
     * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
     * @returns {Promise<void>}
     * @private
     */
    async _adoptPulledSettings(written) {
        if (!this.panel) return;
        try {
            const settings = pulledNames(written, 'settings', {
                ...Object.fromEntries(Object.entries(LAB_SIM_KEYS).map(([name, base]) => [name, characterKey(base)])),
                comparisonRuns: characterKey(LAB_COMPARISON_KEY),
                comparisonBaseline: characterKey(LAB_COMPARISON_BASELINE_KEY),
                // Global: the key is its own name, not scoped to a character
                ...LAB_SIM_GLOBAL_KEYS,
            });
            const results = pulledNames(written, 'combatExport', {
                upgradeResults: characterKey(LAB_UPGRADE_RESULTS_KEY),
            });
            const has = (...names) => names.some((name) => settings.has(name));
            const work = [];
            if (
                has(
                    'upgradeDimensions',
                    'upgradeScope',
                    'upgradeLevelSource',
                    'swapAuraOnly',
                    'shrineCapToGuild',
                    'upgradeRoomLevels',
                    'upgradeTargetFloor',
                    'upgradeInputs',
                    'legacyUpgradeMode'
                )
            ) {
                work.push(this._restoreUpgradeSelection());
            }
            // Only once the Skilling tab has put them on screen; until then its first showing reads them
            if (
                has('skillingRoomLevels', 'skillingTargetClear', 'skillingTargetFloor') &&
                this._skillingGoalKey === characterKey(SKILLING_ROOM_LEVELS_KEY)
            ) {
                this._skillingGoalKey = null;
                work.push(this._restoreSkillingGoalInputs());
            }
            // Likewise only once the Skilling tab has put them on screen
            if (has('skillingInputs') && this._skillingInputsKey === characterKey(SKILLING_INPUTS_KEY)) {
                this._skillingInputsKey = null;
                work.push(this._restoreSkillingInputs());
            }
            if (has('tokenBuffLevels')) work.push(this._restoreTokenBuffLevels());
            if (has('resultsView')) work.push(this._loadViewChoices());
            if (has('checkedSwaps')) work.push(this._restoreCheckedSwaps({ replace: true }));
            if (has('triggerChoices')) work.push(this._restoreTriggerChoices());
            if (has('comparisonRuns', 'comparisonBaseline')) {
                work.push(
                    (async () => {
                        await this._comparison.reload();
                        // Drawn only where a table already is: the section appears with a run
                        if (this.panel?.querySelector('#mwi-labsim-comparison')?.childElementCount) {
                            this._renderComparisonSection();
                        }
                    })()
                );
            }
            // A table on screen here is a restored one, so the pulled set (or a pulled clear) takes its place.
            // Never while a run is going or once one has run here: the remembered set would land in its place
            if (results.has('upgradeResults') && !this._upgradeRunning && !this._upgradeRunStarted) {
                work.push(this._restoreUpgradeResults({ replace: true }));
            }
            await Promise.all(work);
        } catch (error) {
            console.error('[LabSimUI] Adopting pulled settings failed:', error);
        }
    }

    /**
     * Whether Ability Swaps is narrowed to the guide's signature swaps.
     *
     * False whenever the set itself is unchecked: the flag only ever qualifies
     * swaps, and a remembered tick sitting behind an unchecked box should not
     * read as an instruction to anything.
     * @returns {boolean}
     * @private
     */
    _getAuraSwapsOnly() {
        if (!this._getUpgradeDimensions().includes('ability_swap')) return false;
        return Boolean(this.panel?.querySelector('#mwi-labsim-swap-aura-only')?.checked);
    }

    /**
     * Whether the Upgrade tab should measure room levels after ranking win rates.
     * @returns {boolean}
     * @private
     */
    _getRankByRoomLevels() {
        return Boolean(this.panel?.querySelector('#mwi-labsim-upgrade-room-levels')?.checked);
    }

    /**
     * The floor the room-level pass is aiming at, 0 when none is set.
     * @returns {number}
     * @private
     */
    _getTargetFloor() {
        return Math.max(0, parseInt(this.panel?.querySelector('#mwi-labsim-upgrade-target-floor')?.value, 10) || 0);
    }

    /**
     * Show the target-floor box only while the room-level pass is on — the floor
     * is read off that measurement and means nothing without it.
     * @private
     */
    _refreshRoomLevelControls() {
        const label = this.panel?.querySelector('#mwi-labsim-target-floor-label');
        if (label) label.style.display = this._getRankByRoomLevels() ? 'flex' : 'none';
    }

    /**
     * Restore the remembered selection, migrating anyone still carrying the
     * retired single-mode value.
     * @private
     */
    async _restoreUpgradeSelection(reads = DIRECT_READS) {
        let selection;
        let savedLevelSource = null;
        let savedAuraOnly = false;
        // Defaults on: a shrine level the guild's shrine building cannot sell
        // is not an upgrade the character can buy, however well it would rank
        let savedShrineCapGuild = true;
        let savedRoomLevels = false;
        let savedTargetFloor = 0;
        let readOk = false;
        let savedInputs = null;
        // Captured before the first await — see `_stillSameCharacter`
        const ownerId = dataManager.getCurrentCharacterId();
        // The input boxes the player changes while this read is out: the remembered inputs go on every other box
        const watch = this._watchInputEdits();
        // The scoped keys this restore reads, resolved before the first await
        const keys = Object.fromEntries(
            [
                UPGRADE_INPUTS_KEY,
                UPGRADE_DIMENSIONS_KEY,
                UPGRADE_SCOPE_KEY,
                UPGRADE_LEVEL_SOURCE_KEY,
                UPGRADE_SWAP_AURA_KEY,
                SHRINE_CAP_GUILD_KEY,
                UPGRADE_ROOM_LEVELS_KEY,
                UPGRADE_TARGET_FLOOR_KEY,
            ].map((base) => [base, characterKey(base)])
        );
        try {
            // Every key resolved before the first await, for the same reason
            // the save issues its writes together: read one at a time, a switch
            // between two of them restored half of one character's selection
            // over half of another's — and the next change to any box saved
            // that mixture back over whichever character was current.
            let savedDimensions;
            let savedScope;
            [
                savedDimensions,
                savedScope,
                savedLevelSource,
                savedAuraOnly,
                savedShrineCapGuild,
                savedRoomLevels,
                savedTargetFloor,
                savedInputs,
            ] = (
                await Promise.all(
                    [
                        UPGRADE_DIMENSIONS_KEY,
                        UPGRADE_SCOPE_KEY,
                        UPGRADE_LEVEL_SOURCE_KEY,
                        UPGRADE_SWAP_AURA_KEY,
                        SHRINE_CAP_GUILD_KEY,
                        UPGRADE_ROOM_LEVELS_KEY,
                        UPGRADE_TARGET_FLOOR_KEY,
                        UPGRADE_INPUTS_KEY,
                    ].map((base) => reads.checked(base, 'settings'))
                )
            ).map((read, index) => {
                // A read that failed is not a record that is absent: nothing is noted as stored, so nothing
                // is written over it (see `_writeScopedIfChanged`)
                if (!read.ok) throw new Error('unreadable');
                const defaults = [null, null, null, false, true, false, 0, null];
                return read.value ?? defaults[index];
            });
            savedAuraOnly = Boolean(savedAuraOnly);
            savedShrineCapGuild = Boolean(savedShrineCapGuild);
            const legacyMode =
                savedDimensions === null && savedScope === null
                    ? await reads.scoped(LEGACY_UPGRADE_MODE_KEY, 'settings', null)
                    : null;
            selection = sanitizeLabUpgradeSelection(savedDimensions ?? legacyMode, savedScope);
            readOk = true;
        } catch (error) {
            console.error('[LabSimUI] Failed to restore upgrade selection:', error);
            selection = sanitizeLabUpgradeSelection(null, null);
        }
        this._stopWatchingInputEdits(watch);

        // A switch during the read rebuilt the panel for the arriving character, whose own restore fills it:
        // the departing character's selection put on its controls would be saved under the arriving one
        if (!this.panel || !this._stillSameCharacter(ownerId)) return;
        const wanted = new Set(selection.dimensions);
        const appliedDimensions = [];
        this.panel.querySelectorAll('[data-lab-upgrade-dimension]').forEach((box) => {
            const dimension = box.getAttribute('data-lab-upgrade-dimension');
            box.checked = wanted.has(dimension);
            if (box.checked) appliedDimensions.push(dimension);
        });
        const scopeSelect = this.panel.querySelector('#mwi-labsim-upgrade-scope');
        if (scopeSelect) scopeSelect.value = selection.scopeMode;
        // Nothing saved falls to the rule rather than to a fixed option: a Level
        // box left on its default means Sim max, a Level box that was typed into
        // means the number that was typed
        const levelSource = sanitizeLabLevelSource(savedLevelSource, this._configureLevel());
        const levelSourceSelect = this.panel.querySelector('#mwi-labsim-level-source');
        if (levelSourceSelect) levelSourceSelect.value = levelSource;
        const signatureBox = this.panel.querySelector('#mwi-labsim-swap-aura-only');
        if (signatureBox) signatureBox.checked = savedAuraOnly;
        const shrineCapBox = this.panel.querySelector('#mwi-labsim-shrine-cap-guild');
        if (shrineCapBox) shrineCapBox.checked = savedShrineCapGuild;
        const roomLevelsBox = this.panel.querySelector('#mwi-labsim-upgrade-room-levels');
        if (roomLevelsBox) roomLevelsBox.checked = Boolean(savedRoomLevels);
        const floor = Math.max(0, Math.floor(Number(savedTargetFloor) || 0));
        const targetFloorInput = this.panel.querySelector('#mwi-labsim-upgrade-target-floor');
        if (targetFloorInput) targetFloorInput.value = floor ? String(floor) : '';
        this._refreshRoomLevelControls();
        // Before the targets are drawn: they take their room levels from the Use Skip Levels box
        const inputsRecord = savedInputs && typeof savedInputs === 'object' && !Array.isArray(savedInputs);
        let skipMoved = false;
        if (readOk && inputsRecord) {
            this._applyKeepingTouched(watch, () => {
                skipMoved = this._applyUpgradeInputs(savedInputs);
            });
        }
        this._populateUpgradeTargets(selection.monsters);
        this._onUpgradeSelectionChanged();
        // The trigger tuning's fights take their room levels from the same box
        if (skipMoved) this._onTriggerScopeChanged();
        // What this restore read and put on the controls — the stored values, or the defaults a missing or
        // retired value reads as — is noted as what each key stores. The targets are the ones the grid just
        // drawn from the read selection offers. A failed read noted nothing, so the next save writes the
        // whole group as it always did
        if (readOk) {
            this._rememberRestored(
                {
                    [UPGRADE_DIMENSIONS_KEY]: appliedDimensions,
                    [UPGRADE_SCOPE_KEY]: { mode: selection.scopeMode, monsters: this._getChosenTargets() },
                    [UPGRADE_LEVEL_SOURCE_KEY]: levelSource,
                    [UPGRADE_SWAP_AURA_KEY]: savedAuraOnly,
                    [SHRINE_CAP_GUILD_KEY]: savedShrineCapGuild,
                    [UPGRADE_ROOM_LEVELS_KEY]: Boolean(savedRoomLevels),
                    [UPGRADE_TARGET_FLOOR_KEY]: floor,
                },
                keys
            );
            // The inputs record: what was stored, as the boxes now show it. A box changed while the read was out
            // differs from it, so the one save below writes the stored values with the player's change on top
            const touchedInputs =
                [...watch.ids].some((id) => UPGRADE_INPUT_IDS.has(id)) ||
                watch.budgetText !== this._allFightsBudgetText;
            if (!inputsRecord) this._storedValues.markAbsent(keys[UPGRADE_INPUTS_KEY]);
            else if (touchedInputs) this._storedValues.remember(keys[UPGRADE_INPUTS_KEY], savedInputs);
            else this._rememberRestored({ [UPGRADE_INPUTS_KEY]: this._upgradeInputsValues() }, keys);
            if (touchedInputs) void this._saveUpgradeInputs();
            if (inputsRecord) {
                // A budget box already on screen (a remembered table drew first) shows the restored one
                const budgetInput = this.panel.querySelector('#mwi-labsim-budget-input');
                if (budgetInput && typeof this._allFightsBudgetText === 'string' && this._allFightsBudgetText) {
                    budgetInput.value = this._allFightsBudgetText;
                    this.panel.querySelector('#mwi-labsim-budget-plan')?.click();
                }
            }
        }
    }

    /**
     * The token levels the live run has bought.
     * @returns {Object} buffKey → level
     * @private
     */
    _liveTokenLevels() {
        return readLiveTokenLevels(dataManager.characterData?.characterInfo);
    }

    /**
     * The token levels every simulation this panel runs should use: the live
     * ones, with whatever the Configure tab has been set to on top.
     *
     * Null when nothing is known and nothing has been set, which is not the
     * same answer as "every token at level 0": the Token Upgrades rows read
     * this, and a character the client cannot read would be offered nine
     * purchases off levels nobody has established.
     * @returns {Object|null} buffKey → level
     * @private
     */
    _resolvedTokenLevels() {
        const info = dataManager.characterData?.characterInfo;
        const overrides = this._levelOverrides();
        if (!info && !Object.keys(overrides || {}).length) return null;
        return resolveTokenLevels(info, overrides);
    }

    /**
     * The levels laid over the live ones: an imported build's while one is loaded, else the typed ones.
     * @returns {Object} buffKey → level
     * @private
     */
    _levelOverrides() {
        return this._importedLevels ?? this._tokenBuffOverrides;
    }

    /**
     * Whether an imported build stops a run over the saved loadouts: those are this character's own, and would be
     * simmed under somebody else's crates and levels. Says so when it does.
     * @returns {boolean}
     * @private
     */
    _importedBuildBlocks() {
        if (!this._importedBuild || this._getUpgradeScopeMode() === 'current') return false;
        this._setStatus(
            'These fights use your saved loadouts, and an imported build is loaded. Pick the Configure fight, or press Reset to Me first.'
        );
        return true;
    }

    /**
     * The combat level rooms are offered at for the build being simmed: an imported build's own, else the live one.
     * @param {Object|null} playerDTO - The build
     * @param {string[]|null} crates - The crates it runs with
     * @returns {number|null}
     * @private
     */
    _simmedCombatLevel(playerDTO, crates) {
        const clearRate = labyrinthClearRate() || bundledLabyrinthClearRate;
        return this._importedBuild && playerDTO
            ? clearRate.getPlayerEffectiveCombatLevel(playerDTO, crates || [])
            : clearRate.getPlayerEffectiveCombatLevel();
    }

    /**
     * Run under an imported build's crates and token levels, or go back to this character's own.
     * @param {{levels: Object|null, crates: Array<string>|null}|null} setup - Null for this character's own; a null
     *   part is one the export did not state, and keeps this character's
     * @private
     */
    _useImportedSetup(setup) {
        const selects = ['tea', 'coffee', 'food'].map((kind) => [
            kind,
            this.panel?.querySelector(`#mwi-labsim-${kind}`),
        ]);
        if (this._ownCratePicks) {
            for (const [kind, select] of selects) if (select) select.value = this._ownCratePicks.values[kind];
            this._combatCratesUserSet = this._ownCratePicks.userSet;
            this._ownCratePicks = null;
        }
        if (setup?.crates) {
            this._applyEquippedCombatCrates();
            this._ownCratePicks = {
                values: Object.fromEntries(selects.map(([kind, select]) => [kind, select?.value ?? ''])),
                userSet: this._combatCratesUserSet,
            };
            for (const [kind, select] of selects) {
                if (select) select.value = setup.crates.find((hrid) => hrid.endsWith(`_${kind}_crate`)) ?? '';
            }
            this._combatCratesUserSet = true;
        }
        this._importedBuild = Boolean(setup);
        // Always a map of its own: a level typed for an import must not reach this character's saved ones
        this._importedLevels = setup ? { ...(setup.levels ?? this._tokenBuffOverrides) } : null;
        this._renderBuffsSection();
        this._refreshBuffsHeaderNote();
    }

    /**
     * The labyrinth combat buff array to hand a simulation.
     *
     * Every lab-sim path reads this rather than `labyrinthClearRate`: the live
     * getter answers "what is this run carrying", which is the right question
     * for a tile badge and the wrong one for a simulator being asked what a
     * different set of tokens would do.
     * @returns {Array<Object>}
     * @private
     */
    _labyrinthCombatBuffs() {
        return buildLabyrinthCombatBuffs(this._resolvedTokenLevels() || {});
    }

    /**
     * Draw the Labyrinth Buffs section: the live levels, and the ones being
     * simulated where those differ.
     *
     * Only the Combat four take an input. They are the tokens the combat engine
     * reads — the rest are levels no fight simulation consults, and an input
     * that silently changes nothing is worse than a readout that admits it is
     * one. The Skilling tab's Player Setup edits the skilling levels, which is
     * where they do change an answer.
     * @private
     */
    _renderBuffsSection() {
        const container = this.panel?.querySelector('#mwi-labsim-buffs-body');
        if (!container) return;

        const info = dataManager.characterData?.characterInfo;
        if (!info) {
            container.innerHTML = '<div style="color:' + GAME_COLORS.textDim + ';">No character data available.</div>';
            return;
        }

        const live = this._liveTokenLevels();
        const simulated = this._resolvedTokenLevels();

        let html =
            '<div style="color:' +
            GAME_COLORS.textDim +
            '; padding:2px 0 4px;">Combat levels are what the sims run under — change one ' +
            'to ask what those tokens would do. Blank restores the live level.</div>';

        for (const group of LAB_TOKEN_BUFF_GROUPS) {
            html += `<div style="color:${GAME_COLORS.textDim}; font-weight:600; font-size:10px; text-transform:uppercase; margin-top:4px; margin-bottom:2px;">${group.label}</div>`;
            html += '<div style="display:grid; grid-template-columns:1fr 1fr; gap:1px 16px;">';
            for (const buff of group.buffs) {
                if (buff.infoField) {
                    const value = info[buff.infoField];
                    html += `<div style="display:flex; justify-content:space-between; align-items:center; padding:1px 0;">
                        <span style="color:#aaa;">${buff.name}</span>
                        <span style="color:#e0e0e0;">${Number.isFinite(value) ? `${value}${buff.unit || ''}` : '—'}</span>
                    </div>`;
                    continue;
                }
                const liveLevel = live[buff.key];
                const isMaxed = liveLevel >= MAX_LAB_TOKEN_LEVEL;
                if (!buff.uniqueKey) {
                    const color = isMaxed ? '#4caf50' : '#e0e0e0';
                    html += `<div style="display:flex; justify-content:space-between; align-items:center; padding:1px 0;">
                        <span style="color:#aaa;">${buff.name}</span>
                        <span style="color:${color}; font-weight:${isMaxed ? '600' : '400'};">${liveLevel}/${MAX_LAB_TOKEN_LEVEL}</span>
                    </div>`;
                    continue;
                }
                const chosen = simulated[buff.key];
                const differs = chosen !== liveLevel;
                html += `<div style="display:flex; justify-content:space-between; align-items:center; gap:6px; padding:1px 0;">
                    <span style="color:#aaa;">${buff.name}</span>
                    <span style="display:inline-flex; align-items:center; gap:4px;">
                        <input type="number" min="0" max="${MAX_LAB_TOKEN_LEVEL}" value="${chosen}"
                            data-lab-token-buff="${buff.key}"
                            title="Level to simulate. Live: ${liveLevel}/${MAX_LAB_TOKEN_LEVEL}."
                            style="width:44px; text-align:center; background:${GAME_COLORS.inputBackground};
                            color:${differs ? '#ffb74d' : '#e0e0e0'};
                            border:1px solid ${differs ? '#ffb74d' : GAME_COLORS.inputBorder};
                            border-radius:3px; padding:1px 3px; font-size:11px;">
                        <span style="color:${differs ? '#ffb74d' : '#666'}; min-width:56px;">${
                            differs ? `live ${liveLevel}` : `/${MAX_LAB_TOKEN_LEVEL}`
                        }</span>
                    </span>
                </div>`;
            }
            html += '</div>';
        }

        html +=
            '<div style="display:flex; align-items:center; gap:8px; margin-top:6px;">' +
            `<button id="mwi-labsim-buffs-reset" style="${CHIP_BUTTON_STYLE}">Reset to live</button>` +
            '<span id="mwi-labsim-buffs-body-note" style="color:#ffb74d;"></span>' +
            '</div>';

        container.innerHTML = html;

        container.querySelectorAll('[data-lab-token-buff]').forEach((input) => {
            input.addEventListener('change', () => {
                const key = input.dataset.labTokenBuff;
                const raw = input.value.trim();
                if (raw === '') {
                    delete this._levelOverrides()[key];
                } else {
                    const level = Math.min(MAX_LAB_TOKEN_LEVEL, Math.max(0, parseInt(raw, 10) || 0));
                    this._levelOverrides()[key] = level;
                }
                if (!this._importedLevels) void this._saveTokenBuffLevels();
                this._renderBuffsSection();
            });
        });
        container.querySelector('#mwi-labsim-buffs-reset')?.addEventListener('click', () => {
            if (this._importedLevels) {
                // Nothing is typed over the live levels for an imported build, and the saved ones are not its to clear
                this._importedLevels = {};
            } else {
                if (this._tokenBase) this._tokenReset = true;
                this._tokenBuffOverrides = {};
                void this._saveTokenBuffLevels();
            }
            this._renderBuffsSection();
        });

        const note = container.querySelector('#mwi-labsim-buffs-body-note');
        const summary = describeTokenOverrides(info, this._levelOverrides());
        if (note) note.textContent = summary ? `Simulating ${summary}` : '';
        this._refreshBuffsHeaderNote();
    }

    /**
     * Say on the collapsed header that the sims are not running on the live
     * tokens — the section is shut by default, and a silent override is a run
     * reported as the live character that never was.
     * @private
     */
    _refreshBuffsHeaderNote() {
        const note = this.panel?.querySelector('#mwi-labsim-buffs-note');
        if (!note) return;
        const summary = describeTokenOverrides(dataManager.characterData?.characterInfo, this._levelOverrides());
        note.textContent = summary ? `simulating ${summary}` : '';
    }

    /**
     * Persist the token levels being simulated, per character.
     * @private
     */
    async _saveTokenBuffLevels() {
        try {
            this._tokenBuffOverrides = sanitizeTokenLevels(this._tokenBuffOverrides);
            // Until the record is read the map lacks the stored levels; the restore saves what the player changed
            if (this._tokenBase) return;
            await writeScoped(TOKEN_BUFF_LEVELS_KEY, this._tokenBuffOverrides, 'settings');
        } catch (error) {
            console.error('[LabSimUI] Failed to save labyrinth token levels:', error);
        }
    }

    /**
     * Read the remembered token levels back.
     * @private
     */
    async _restoreTokenBuffLevels(reads = DIRECT_READS) {
        // Captured before the first await — see `_stillSameCharacter`
        const ownerId = dataManager.getCurrentCharacterId();
        const base = (this._tokenBase ||= { ...this._tokenBuffOverrides });
        let levels;
        try {
            levels = sanitizeTokenLevels(await reads.scoped(TOKEN_BUFF_LEVELS_KEY, 'settings', null));
        } catch (error) {
            console.error('[LabSimUI] Failed to restore labyrinth token levels:', error);
            return;
        }
        // A switch mid-read must not adopt the departing character's levels
        // into the arriving character's panel: the arriving character's own
        // restore (issued by its own buildPanel()) already raced this one and
        // would otherwise be overwritten by whichever read resolves last.
        if (!this._stillSameCharacter(ownerId)) return;
        // A level typed (or Reset) while the read was out goes on top of the stored record
        const now = this._tokenBuffOverrides;
        const reset = Boolean(this._tokenReset);
        const merged = reset ? {} : levels;
        let changed = reset;
        for (const key of Object.keys({ ...base, ...now })) {
            if (now[key] === base[key]) continue;
            if (now[key] === undefined) delete merged[key];
            else merged[key] = now[key];
            changed = true;
        }
        this._tokenBuffOverrides = merged;
        this._tokenReset = false;
        if (this._tokenBase === base) this._tokenBase = null;
        if (changed) void this._saveTokenBuffLevels();
        this._refreshBuffsHeaderNote();
        const body = this.panel?.querySelector('#mwi-labsim-buffs-body');
        if (body && body.style.display !== 'none') this._renderBuffsSection();
    }

    /**
     * Get selected crate HRIDs from the Configure tab.
     * @returns {string[]}
     */
    getSelectedCrates() {
        // Default the combat crates to what the character has equipped, in case
        // the panel was built before data loaded; a manual pick has opted out.
        this._applyEquippedCombatCrates();
        const crates = [];
        const teaHrid = this.panel?.querySelector('#mwi-labsim-tea')?.value;
        const coffeeHrid = this.panel?.querySelector('#mwi-labsim-coffee')?.value;
        const foodHrid = this.panel?.querySelector('#mwi-labsim-food')?.value;
        if (teaHrid) crates.push(teaHrid);
        if (coffeeHrid) crates.push(coffeeHrid);
        if (foodHrid) crates.push(foodHrid);
        return crates;
    }

    /** @private */
    _switchTab(tab) {
        this._activeTab = tab;
        const configureContent = this.panel.querySelector('#mwi-labsim-configure-content');
        const maxLevelContent = this.panel.querySelector('#mwi-labsim-maxlevel-content');
        const upgradeContent = this.panel.querySelector('#mwi-labsim-upgrade-content');
        const skillingContent = this.panel.querySelector('#mwi-labsim-skilling-content');
        const tabConfigure = this.panel.querySelector('#mwi-labsim-tab-configure');
        const tabMaxLevel = this.panel.querySelector('#mwi-labsim-tab-maxlevel');
        const tabUpgrade = this.panel.querySelector('#mwi-labsim-tab-upgrade');
        const tabSkilling = this.panel.querySelector('#mwi-labsim-tab-skilling');
        const forecastContent = this.panel.querySelector('#mwi-labsim-forecast-content');
        const tabForecast = this.panel.querySelector('#mwi-labsim-tab-forecast');

        const activeStyle = `flex:1; padding:7px 0; text-align:center; font-size:12px; font-weight:600; cursor:pointer; border:none; font-family:inherit; transition:all 0.1s; background:${ACCENT_BG}; color:${GAME_COLORS.text}; border-bottom:2px solid ${ACCENT};`;
        const inactiveStyle =
            'flex:1; padding:7px 0; text-align:center; font-size:12px; font-weight:600; cursor:pointer; border:none; font-family:inherit; transition:all 0.1s; background:transparent; color:' +
            GAME_COLORS.textDim +
            '; border-bottom:2px solid transparent;';

        configureContent.style.display = 'none';
        maxLevelContent.style.display = 'none';
        upgradeContent.style.display = 'none';
        skillingContent.style.display = 'none';
        forecastContent.style.display = 'none';
        tabForecast.style.cssText = inactiveStyle;
        tabConfigure.style.cssText = inactiveStyle;
        tabMaxLevel.style.cssText = inactiveStyle;
        tabUpgrade.style.cssText = inactiveStyle;
        tabSkilling.style.cssText = inactiveStyle;

        if (tab === 'configure') {
            configureContent.style.display = 'flex';
            tabConfigure.style.cssText = activeStyle;
        } else if (tab === 'maxlevel') {
            maxLevelContent.style.display = 'flex';
            tabMaxLevel.style.cssText = activeStyle;
        } else if (tab === 'upgrade') {
            upgradeContent.style.display = 'flex';
            tabUpgrade.style.cssText = activeStyle;
            this._populateUpgradePlayerSelector();
            // Redrawn on the way in rather than only when the panel opens: a
            // skip level that has moved on should not need a reload to be
            // noticed
            this._populateUpgradeTargets();
            // A section remembered as open would otherwise show the loadouts it
            // was last drawn with
            if (this._triggerChoices.open) void this._refreshTriggerLoadouts();
            this._onUpgradeSelectionChanged();
        } else if (tab === 'skilling') {
            skillingContent.style.display = 'flex';
            tabSkilling.style.cssText = activeStyle;
            void this._showSkillingTab();
        } else if (tab === 'forecast') {
            forecastContent.style.display = 'flex';
            tabForecast.style.cssText = activeStyle;
            this._showForecastTab(forecastContent);
        }
    }

    /** @private */
    _showForecastTab(content) {
        try {
            if (!this._forecast) {
                this._forecast = new LabRunForecast(content, {
                    busyElsewhere: () =>
                        Boolean(
                            this._upgradeRunning ||
                            this._skillingRunning ||
                            this._runStarting ||
                            this.isRunning ||
                            this._verify?.running
                        ),
                    // A redraw owed while the forecast ran is paid when it ends
                    onBusyChange: () => this._flushViewRedraw(),
                });
            }
            this._forecast.show();
        } catch (error) {
            console.error('[LabSimUI] Failed to show run tab:', error);
            this._setStatus('Failed to load run tab: ' + error.message);
        }
    }

    /** A run forecast is going: the other runs wait for it, as they do for each other @private */
    _forecastBlocks() {
        if (!this._forecast?.isBusy()) return false;
        this._setStatus('The run forecast is going. Wait for it, or stop it on the Run tab.');
        return true;
    }

    /** @private */
    async _showSkillingTab() {
        try {
            if (!this._skillingEditor.isInitialized()) {
                await this._skillingEditor.initEditor();
            }
            await this._renderSkillLoadoutTable();
            await this._restoreSkillingGoalInputs();
            await this._restoreSkillingInputs();
        } catch (error) {
            console.error('[LabSimUI] Failed to show skilling tab:', error);
            this._setStatus('Failed to load skilling tab: ' + error.message);
        }
    }

    /**
     * The one-line status shown in the header while the panel is folded: the progress of a run in flight, else
     * the status line the last run left ("Simulation complete ... win rate ..."). Reads what the panel already shows.
     * @returns {string|null}
     * @private
     */
    _minimizedSummary() {
        if (!this.panel) return null;
        const status = this.panel.querySelector('#mwi-labsim-status')?.textContent?.trim() || '';
        const forecast = this._forecast?.progressText();
        if (forecast) return `Running ${forecast}`;
        if (this.isRunning || this._upgradeRunning || this._skillingRunning || this._runStarting) {
            let progress = '';
            for (const id of ['progress', 'upgrade-progress', 'skilling-progress']) {
                const box = this.panel.querySelector(`#mwi-labsim-${id}`);
                if (!box || box.style.display === 'none') continue;
                const text = box.querySelector('span[id$="progress-text"]')?.textContent?.trim();
                if (text) {
                    progress = text.split('·')[0].trim();
                    break;
                }
            }
            return ['Running', progress, status ? `· ${status}` : ''].filter(Boolean).join(' ');
        }
        return status || 'No run yet';
    }

    /** @private */
    _setStatus(text) {
        const el = this.panel?.querySelector('#mwi-labsim-status');
        if (el) el.textContent = text;
    }

    /** @private */
    async _onSimulate() {
        if (this._runStarting) return;
        if (this.isRunning) {
            cancelActiveSimulations();
            this._setStatus('Labyrinth simulation cancelled.');
            return;
        }
        if (this._upgradeRunning || this._skillingRunning || this._forecastBlocks()) return;

        // Captured before the first await — see `_stillSameCharacter`
        const ownerId = dataManager.getCurrentCharacterId();

        const monsterHrid = this.panel.querySelector('#mwi-labsim-monster')?.value;
        const roomLevel = this._readRoomLevelBox();

        // Single Sim run caps. "Uncapped" ignores both numbers (they stay in the
        // fields) and runs to the precision target; otherwise the Max fights and
        // Max hrs inputs bound the run. When uncapped, fall back to a ceiling
        // high enough that only precision can end the run — a finite sentinel
        // keeps the engine's stop rule and the progress/ETA math well-defined.
        const uncapped = this.panel.querySelector('#mwi-labsim-uncapped')?.checked;
        const maxHoursCap = this._readLabMaxHours('#mwi-labsim-maxhours');
        const maxTrials = uncapped ? Number.MAX_SAFE_INTEGER : LAB_SIM_MAX_FIGHTS;
        const hours = uncapped ? 1e6 : maxHoursCap;

        if (!monsterHrid) {
            this._setStatus('Select a monster first.');
            return;
        }

        const gameData = buildGameDataPayload();
        if (!gameData) {
            this._setStatus('No game data available.');
            return;
        }

        const crates = this.getSelectedCrates();
        const labyrinthCombatBuffs = this._labyrinthCombatBuffs();

        // A live profile read yields before `isRunning` is set. Claim that
        // window so a rapid second click cannot start another worker run, and
        // use a generation token so a destroyed panel cannot resume into the
        // same character's newly rebuilt panel.
        this._runStarting = true;
        const startToken = ++this._runStartToken;
        let selfDTO;
        try {
            const editedDTOs = this._editor?.getEditedDTOs();
            if (editedDTOs) {
                const selfHrid = this._editor.getSelfHrid();
                // A copy: the editor follows the game's level-ups in place, and the run keeps the build it started with
                selfDTO = structuredClone(editedDTOs[selfHrid] || Object.values(editedDTOs)[0]);
            } else {
                const result = await buildAllPlayerDTOs();
                selfDTO = result.players.find((p) => p.hrid === result.selfHrid) || result.players[0];
            }
        } catch (error) {
            if (startToken !== this._runStartToken) return;
            this._runStarting = false;
            if (!this._stillSameCharacter(ownerId)) return;
            console.error('[LabSimUI] Failed to load player for simulation:', error);
            this._setStatus('Simulation failed: ' + error.message);
            return;
        }
        if (startToken !== this._runStartToken) return;
        this._runStarting = false;

        if (!this._stillSameCharacter(ownerId)) return;

        if (!selfDTO) {
            this._setStatus('No character data available.');
            return;
        }

        const playerDTOs = [selfDTO];
        // What this run is for: an import or an edit made while it runs must not take its result over
        const simmed = {
            signature: this._editorEditSignature(),
            referenceLevel: this._simmedCombatLevel(selfDTO, crates),
            experienceLevel: this._resolvedTokenLevels()?.labyrinthExperienceLevel ?? null,
        };

        const communityBuffs = getCommunityBuffs();
        const zones = getCombatZones();
        const zoneHrid = zones[0]?.hrid || '/actions/combat/fly';

        this.isRunning = true;
        const runBtn = this.panel.querySelector('#mwi-labsim-run');
        runBtn.disabled = true;
        runBtn.style.opacity = '0.5';
        runBtn.style.cursor = 'not-allowed';

        const progressContainer = this.panel.querySelector('#mwi-labsim-progress');
        const progressFill = this.panel.querySelector('#mwi-labsim-progress-fill');
        const progressText = this.panel.querySelector('#mwi-labsim-progress-text');
        progressContainer.style.display = 'block';
        progressFill.style.width = '0%';
        progressText.textContent = '0%';

        const simStartTime = Date.now();
        // What is left of the run, measured from the run itself — the only
        // source for it, since the same sim takes wildly different times by
        // hours, party size and machine
        const eta = createEtaTracker();
        // A teardown can rebuild this singleton for the same character before
        // the old worker's resolution or cancellation reaches this await.
        const isCurrentRun = () => startToken === this._runStartToken && this._stillSameCharacter(ownerId);

        try {
            if (this._labyFindMaxMode) {
                // Same bar the labyrinth panel's Recommend button uses when the
                // field is blank — a hardcoded 95 here meant the two features
                // disagreed about what "clears" means
                const entered = parseInt(this.panel.querySelector('#mwi-labsim-threshold')?.value, 10);
                const threshold =
                    Number.isFinite(entered) && entered > 0
                        ? Math.min(100, Math.max(1, entered)) / 100
                        : defaultThreshold();
                // The search window follows the character rather than a fixed
                // 20-300, so it covers every room the automation table could
                // send them to and nothing else
                const maxResult = await findMaxLabyrinthLevel(
                    {
                        gameData,
                        playerDTOs,
                        zoneHrid,
                        monsterHrid,
                        crates,
                        simHours: hours,
                        communityBuffs,
                        labyrinthCombatBuffs,
                        threshold,
                        referenceLevel: simmed.referenceLevel,
                    },
                    (progress) => {
                        if (!isCurrentRun()) return;
                        const percent = Math.round((progress.step / progress.totalSteps) * 100);
                        const { text: remaining } = eta.update(progress.step / progress.totalSteps);
                        progressFill.style.width = `${percent}%`;
                        progressText.textContent =
                            `Level ${progress.level} — ${(progress.winRate * 100).toFixed(0)}% ` +
                            `(step ${progress.step}/${progress.totalSteps})` +
                            (remaining ? ` · ${remaining}` : '');
                    }
                );

                if (!isCurrentRun()) return;
                this._maxLevel = maxResult.maxLevel;
                // Filed against the monster it was searched for, so the Upgrade
                // tab's "Sim max" can use it without re-searching and without
                // reading whichever fight happened to be searched last
                // A search that clears nothing is the newest answer too: keeping the
                // earlier clearing level would have the Upgrade tab analyse a room
                // this build no longer clears
                this._storeMaxLevel(monsterHrid, maxResult.cleared ? maxResult.maxLevel : 0, simmed.signature);
                const levelInput = this.panel.querySelector('#mwi-labsim-level');
                // Nothing cleared means there is no level to put in the box —
                // writing 0 would sim a room that does not exist
                if (levelInput && maxResult.cleared) levelInput.value = maxResult.maxLevel;
                this._refreshLevelSourceReadout();

                this._displayFindMaxResults(
                    maxResult,
                    monsterHrid,
                    simStartTime,
                    crates,
                    communityBuffs?.comExp,
                    selfDTO,
                    simmed
                );
            } else {
                const simResult = await runLabyrinthSimulation(
                    {
                        gameData,
                        playerDTOs,
                        zoneHrid,
                        monsterHrid,
                        roomLevel,
                        crates,
                        hours,
                        // Same rule as the tile badges: stop once the win rate
                        // is pinned down, with Max hrs as the time ceiling and
                        // Max fights as the trial cap (both 0 = unlimited above)
                        precision: {
                            targetHalfWidth:
                                Math.min(
                                    10,
                                    Math.max(0.1, Number(config.getSettingValue('labyrinthSimPrecision', 1)))
                                ) / 100,
                            minTrials: 100,
                            maxTrials,
                        },
                        communityBuffs,
                        labyrinthCombatBuffs,
                        // Build the monster with its full tier-gated kit (stun,
                        // defence shred, self-buffs), same as the tile badges and
                        // calibration replay — a bare auto-attacker over-predicts
                        // the clear, which was rosier here than the tile it sits on.
                        fullAbilities: true,
                        // Never a task fight. A labyrinth monster is not your
                        // combat task, so taskDamage pays nothing here — the
                        // panel used to offer a checkbox for it, which could
                        // only ever be ticked to get a wrong answer.
                        taskDamageMode: TASK_DAMAGE_OFF,
                    },
                    (percent) => {
                        if (!isCurrentRun()) return;
                        const { text: remaining } = eta.update(percent / 100);
                        progressFill.style.width = `${percent}%`;
                        progressText.textContent = remaining ? `${percent}% · ${remaining}` : `${percent}%`;
                    }
                );

                if (!isCurrentRun()) return;
                this._displaySimResults(simResult, monsterHrid, roomLevel, hours, simStartTime, playerDTOs[0].hrid);
                await this._recordSingleTargetRun(simResult, {
                    monsterHrid,
                    roomLevel,
                    hours,
                    crates,
                    playerHrid: playerDTOs[0].hrid,
                    ownerId,
                });
            }
        } catch (error) {
            if (!isCurrentRun()) return;
            if (error.message !== 'Cancelled') {
                console.error('[LabSimUI] Simulation failed:', error);
                this._setStatus('Simulation failed: ' + error.message);
            }
        } finally {
            if (isCurrentRun()) {
                this.isRunning = false;
                runBtn.disabled = false;
                runBtn.style.opacity = '1';
                runBtn.style.cursor = 'pointer';
                progressContainer.style.display = 'none';
                clearInterval(this.elapsedTimer);
                this.elapsedTimer = null;
            }
        }
    }

    /** @private */
    _displaySimResults(simResult, monsterHrid, roomLevel, hours, simStartTime, playerHrid) {
        const container = this.panel?.querySelector('#mwi-labsim-results');
        if (!container) return;

        const totalElapsed = formatElapsed((Date.now() - simStartTime) / 1000);
        const attempts = simResult.labyAttemptCount || 0;
        const encounters = simResult.encounters || 0;
        const deaths = simResult.deaths?.[playerHrid || 'player1'] || 0;
        const simHours = (simResult.simulatedTime || 0) / (3600 * 1e9) || hours;
        const winRate = attempts > 0 ? ((encounters / attempts) * 100).toFixed(2) : '0.00';
        // The win rate is a proportion off a sample, so the sample size and the
        // band around it are part of the answer rather than trivia
        const band = wilsonInterval(encounters, attempts);
        const bandText = Number.isFinite(band.halfWidth)
            ? `\u00b1${(band.halfWidth * 100).toFixed(2)}%${simResult.labyStoppedOnPrecision ? '' : ' (capped)'}`
            : 'not enough fights';

        const monsterName = monsterHrid
            .split('/')
            .pop()
            .replace(/_/g, ' ')
            .replace(/\b\w/g, (c) => c.toUpperCase());

        container.innerHTML = `
            <div style="margin-bottom:12px;">
                <div style="color:${ACCENT}; font-weight:700; font-size:13px; margin-bottom:6px;">
                    ${simEntityLabelHtml(monsterHrid, monsterName)} \u2014 Level ${roomLevel}
                </div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:4px 20px; font-size:12px;">
                    <div><span style="color:#888;">Win Rate:</span> <span style="color:${parseFloat(winRate) >= 95 ? '#4caf50' : parseFloat(winRate) >= 50 ? '#ff9800' : '#f44336'}; font-weight:600;">${winRate}%</span> <span style="color:#888;">${bandText}</span></div>
                    <div><span style="color:#888;">Encounters:</span> ${formatWithSeparator(attempts)}</div>
                    <div><span style="color:#888;">Deaths:</span> <span style="color:${deaths > 0 ? '#f44336' : '#4caf50'};">${formatWithSeparator(deaths)}</span></div>
                    <div><span style="color:#888;">Sim Time:</span> ${simHours.toFixed(1)}h</div>
                </div>
                <div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-top:6px;">Completed in ${totalElapsed}</div>
            </div>
            <div id="mwi-labsim-comparison"></div>
        `;

        this._renderComparisonSection();
        this._setStatus(`Simulation complete \u2014 ${winRate}% win rate at level ${roomLevel}.`);
    }

    /**
     * Whether the character a run was started for is still the one logged in.
     *
     * A labyrinth run takes minutes, and everything recorded after it — the
     * comparison entry, the remembered upgrade analysis — is filed under a key
     * resolved at the moment of the write. A switch inside that window recorded
     * the departing character's run against the arriving character's gear
     * history and overwrote the analysis the arriving character was keeping.
     *
     * Compared rather than merely required, so a run with no character on
     * either side records exactly as it always has.
     *
     * @param {string|null|undefined} ownerId - The id captured before the run's first await
     * @returns {boolean} True when the results still belong to whoever is current
     * @private
     */
    _stillSameCharacter(ownerId) {
        return dataManager.getCurrentCharacterId() === ownerId;
    }

    /**
     * Keep a finished single-target run so the next one has something to be
     * read against.
     *
     * Only fixed-level fights are recorded. A Find Max run answers a different
     * question with a different headline number, and putting the two in one
     * table would invite a comparison that does not mean anything.
     *
     * @param {Object} simResult - From `runLabyrinthSimulation`
     * @param {Object} context - `{ monsterHrid, roomLevel, hours, crates, playerHrid, ownerId }`
     * @returns {Promise<void>}
     * @private
     */
    async _recordSingleTargetRun(simResult, { monsterHrid, roomLevel, hours, crates, playerHrid, ownerId }) {
        const token = this._runStartToken;
        const comparison = this._comparison;
        const isCurrentRun = () => token === this._runStartToken && this._stillSameCharacter(ownerId);
        try {
            // The run measured the character it started under. Recorded after a
            // switch it would join the arriving character's comparison table,
            // where it reads as their own "before" and skews every delta.
            if (!isCurrentRun()) return;
            await comparison.load();
            if (!isCurrentRun()) return;
            await comparison.add(
                makeLabRunEntry({
                    monsterHrid,
                    monsterName: getLabyrinthMonsters().find((m) => m.hrid === monsterHrid)?.name,
                    roomLevel,
                    hours,
                    crates,
                    gearLabel: this._editor?.generateSimLabel?.() || '',
                    attempts: simResult.labyAttemptCount || 0,
                    encounters: simResult.encounters || 0,
                    deaths: simResult.deaths?.[playerHrid || 'player1'] || 0,
                    simHours: (simResult.simulatedTime || 0) / (3600 * 1e9) || hours,
                })
            );
            if (isCurrentRun()) this._renderComparisonSection();
        } catch (error) {
            if (!isCurrentRun()) return;
            console.error('[LabSimUI] Failed to record run for comparison:', error);
        }
    }

    /**
     * Draw the comparison table under the latest single-target result, and
     * attach its controls.
     * @private
     */
    _renderComparisonSection() {
        const host = this.panel?.querySelector('#mwi-labsim-comparison');
        if (!host) return;

        host.innerHTML = renderLabComparisonPanel(this._comparison.runs, this._comparison.baselineId);
        wireLabComparisonPanel(host, {
            onBaseline: async (id) => {
                await this._comparison.setBaseline(id);
                this._renderComparisonSection();
            },
            onDelete: async (id) => {
                await this._comparison.remove(id);
                this._renderComparisonSection();
            },
            onClear: async () => {
                await this._comparison.clear();
                this._renderComparisonSection();
            },
        });
    }

    /**
     * Render a Find Max result.
     *
     * The objective is unchanged and stays unchanged: the highest room level
     * that still clears at the target rate. Experience per hour is shown beside
     * it as information \u2014 what that level is worth once losses and the walk are
     * paid for \u2014 not as something the search optimised.
     *
     * Two cases the old version got wrong. Nothing clearing anywhere in the
     * window used to print `0 - combatLevel + 1`, a large negative "recommended
     * skip" that reads like advice; it now says so in words. And a character
     * whose combat level is not known yet cannot have a skip derived at all,
     * since skip is a level offset.
     * @private
     */
    _displayFindMaxResults(
        maxResult,
        monsterHrid,
        simStartTime,
        crates = null,
        communityLevel = null,
        playerDTO = null,
        simmed = null
    ) {
        const container = this.panel?.querySelector('#mwi-labsim-results');
        if (!container) return;

        const totalElapsed = formatElapsed((Date.now() - simStartTime) / 1000);
        const monsterName = monsterHrid
            .split('/')
            .pop()
            .replace(/_/g, ' ')
            .replace(/\b\w/g, (c) => c.toUpperCase());
        const barPct = ((maxResult.threshold ?? 0) * 100).toFixed(0);
        const effectiveCombatLevel = simmed ? simmed.referenceLevel : this._simmedCombatLevel(playerDTO, crates);

        let headline;
        let detail;
        if (!maxResult.cleared) {
            headline = `<div style="font-size:16px; font-weight:700; color:#f44336; margin-bottom:6px;">
                    Nothing clears at ${barPct}%
                </div>`;
            detail = `<div style="font-size:12px; color:#888;">
                    No room between level ${maxResult.minLevel} and ${maxResult.maxSearched} met the target.
                    Lower the target win %, or bring stronger gear.
                </div>`;
        } else {
            const xpPerHour = (labyrinthClearRate() || bundledLabyrinthClearRate).estimateCombatXpPerHour(
                maxResult.maxLevel,
                maxResult.avgFightSeconds,
                maxResult.winRate,
                // The crates, community level and build the search simmed with, not the live ones
                crates,
                communityLevel,
                playerDTO,
                simmed ? simmed.experienceLevel : (this._resolvedTokenLevels()?.labyrinthExperienceLevel ?? null)
            );
            // Skip is a level offset, so it only exists once there is a level
            // to offset from. It is signed: the game accepts -999..999, and a
            // cleared room below your own level is a negative offset
            const rawSkip = effectiveCombatLevel > 0 ? maxResult.maxLevel - Math.floor(effectiveCombatLevel) + 1 : null;
            const skipText =
                rawSkip === null
                    ? 'unavailable until your combat level is known'
                    : String(Math.max(-999, Math.min(999, rawSkip)));

            headline = `<div style="font-size:24px; font-weight:700; color:#4caf50; margin-bottom:6px;">
                    Level ${maxResult.maxLevel}${maxResult.atCeiling ? '+' : ''}
                </div>`;
            detail =
                `<div style="font-size:12px; color:#888;">
                    Win Rate: <span style="color:#e0e0e0; font-weight:600;">${(maxResult.winRate * 100).toFixed(1)}%</span>
                    at level ${maxResult.maxLevel} (target ${barPct}%)
                </div>` +
                (xpPerHour > 0
                    ? `<div style="font-size:12px; color:#888; margin-top:4px;"
                            title="Experience per hour at this level, once lost attempts and the walk to the room are paid for. Shown for information \u2014 the search still picks the highest level clearing at the target rate, not the best experience.">
                            XP/hr here: <span style="color:#e0e0e0; font-weight:600;">${formatKMB(xpPerHour)}</span>
                        </div>`
                    : '') +
                `<div style="font-size:12px; color:#888; margin-top:4px;">
                    Recommended skip: <span style="color:#e0e0e0; font-weight:600;">${skipText}</span>
                </div>` +
                (maxResult.atCeiling
                    ? `<div style="font-size:11px; color:#ff9800; margin-top:4px;">
                            Still clearing at the top of the searched range (${maxResult.maxSearched}) \u2014 the true maximum may be higher.
                        </div>`
                    : '');
        }

        container.innerHTML = `
            <div style="margin-bottom:12px;">
                <div style="color:${ACCENT}; font-weight:700; font-size:13px; margin-bottom:6px;">
                    ${simEntityLabelHtml(monsterHrid, monsterName)} \u2014 Find Max Result
                </div>
                ${headline}
                ${detail}
                <div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-top:6px;">Completed in ${totalElapsed} (${maxResult.steps} steps, levels ${maxResult.minLevel}\u2013${maxResult.maxSearched})</div>
            </div>
        `;

        this._setStatus(
            maxResult.cleared
                ? `Max beatable level: ${maxResult.maxLevel} (${(maxResult.winRate * 100).toFixed(1)}% win rate).`
                : `No room cleared at ${barPct}% between levels ${maxResult.minLevel} and ${maxResult.maxSearched}.`
        );
    }

    /**
     * The "Check a swap" row for one tab: an item box with suggestions, a level,
     * Add, Check, and the chips of what is queued.
     *
     * The same row on both tabs, told apart by the suffix on its ids.
     *
     * @param {'combat'|'skilling'} kind - Which tab
     * @returns {HTMLElement}
     * @private
     */
    _buildSwapBar(kind) {
        const bar = document.createElement('div');
        bar.id = `mwi-labsim-swap-bar-${kind}`;
        bar.style.cssText = 'padding:6px 14px; border-bottom:1px solid #222; flex-shrink:0;';
        const inputStyle =
            'background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; padding:3px 6px; font-size:12px;';
        const buttonStyle =
            'background:rgba(255,255,255,0.04); border:1px solid #333; color:#aaa; border-radius:6px; ' +
            'padding:4px 10px; font-size:12px; cursor:pointer; font-family:inherit;';
        const what =
            kind === 'combat'
                ? 'Put any piece of equipment, at the level you choose, into every fight loadout that uses its slot, ' +
                  'and see what it does. Owned or not. Add queues it; Check runs the queue on its own with this tab’s ' +
                  'precision, hours and target scope, and every Upgrade run also ranks the queue in its main table ' +
                  '(items only in a single-fight run). An ability works too (e.g. Critical Aura, level 7): it is ' +
                  'tried in place of each ability a loadout casts and in a free slot, and the best is shown per loadout.'
                : 'Put any piece of equipment, at the level you choose, into every skill kit that can feel it, and see ' +
                  'what it does to the clear rate. Owned or not. Add queues it; Check runs the queue.';
        bar.innerHTML = `
            <div id="mwi-labsim-swap-header-${kind}" style="display:flex; align-items:center; gap:6px; cursor:pointer; user-select:none;"
                title="${escapeHtmlAttribute(what)}">
                <span id="mwi-labsim-swap-toggle-${kind}" style="font-size:10px; color:#888;">▶</span>
                <span style="color:${ACCENT}; font-weight:700; font-size:12px;">Check a swap</span>
                <span id="mwi-labsim-swap-count-${kind}" style="color:${GAME_COLORS.textDim}; font-size:11px;"></span>
            </div>
            <div id="mwi-labsim-swap-body-${kind}" style="display:none; margin-top:4px;">
            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px 8px;">
                <input id="mwi-labsim-swap-item-${kind}" list="mwi-labsim-swap-items-${kind}" type="text" autocomplete="off"
                    placeholder="${kind === 'combat' ? 'Item or ability, e.g. Sinister Cape' : 'Item name, e.g. Sinister Cape'}" style="${inputStyle} width:210px; max-width:100%;">
                <datalist id="mwi-labsim-swap-items-${kind}"></datalist>
                <span style="color:#888; font-size:12px;">+</span>
                <input id="mwi-labsim-swap-level-${kind}" type="number" min="0" max="${kind === 'combat' ? maxLevel() : maxEnhancementLevel()}" step="1"
                    placeholder="Lv" title="${kind === 'combat' ? 'Enhancement level to check (the ability level, for an ability)' : 'Enhancement level to check'}" style="${inputStyle} width:46px; text-align:center;">
                <button id="mwi-labsim-swap-add-${kind}" style="${buttonStyle}" title="Queue this swap">Add</button>
                <button id="mwi-labsim-swap-check-${kind}" style="${buttonStyle}" title="${escapeHtmlAttribute(what)}">Check</button>
                <button id="mwi-labsim-swap-clear-${kind}" style="${buttonStyle}" title="Hide and empty the checked swaps table. The queue stays.">Clear</button>
                <label style="display:flex; align-items:center; gap:4px; color:#888; font-size:12px; cursor:pointer;"
                    title="${kind === 'combat' ? 'Put the item in every loadout that has the slot, even ones of another attack style. Without this, a ranged item skips melee loadouts and so on.' : 'Put the item in every skill kit in scope, not only the skills it is made for.'}">
                    <input type="checkbox" id="mwi-labsim-swap-all-${kind}" style="margin:0; cursor:pointer;">
                    All loadouts
                </label>
                <span id="mwi-labsim-swap-note-${kind}" style="color:${GAME_COLORS.textDim}; font-size:11px;"></span>
            </div>
            <div id="mwi-labsim-swap-chips-${kind}" style="display:flex; flex-wrap:wrap; gap:4px 6px; margin-top:4px;"></div>
            </div>
        `;
        return bar;
    }

    /**
     * The "Tune triggers" section: which loadouts, which rows, how precise, and the cost before it runs.
     * @returns {HTMLElement}
     * @private
     */
    _buildTriggerBar() {
        const bar = document.createElement('div');
        bar.id = 'mwi-labsim-trigger-bar';
        bar.style.cssText = 'padding:6px 14px; border-bottom:1px solid #222; flex-shrink:0;';
        const selectStyle =
            'background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; padding:3px 6px; font-size:12px;';
        const buttonStyle =
            'background:rgba(255,255,255,0.04); border:1px solid #333; color:#aaa; border-radius:6px; ' +
            'padding:4px 10px; font-size:12px; cursor:pointer; font-family:inherit;';
        const what =
            'Tune the numbers in each loadout’s ability trigger rows (how much enemy HP an ability waits for, how ' +
            'low your HP or MP gets before a heal fires) to need fewer attempts in the labyrinth fights the ' +
            'loadout is assigned to. The labyrinth allows no food or drink, so only abilities are tuned. Tunes the fights the Upgrade tab’s Targets scope names (the Configure fight, ' +
            'all targets, or the chosen ones). Only simulates: set any change in the game by hand.';
        bar.innerHTML = `
            <div id="mwi-labsim-trigger-header" style="display:flex; align-items:center; gap:6px; cursor:pointer; user-select:none;"
                title="${escapeHtmlAttribute(what)}">
                <span id="mwi-labsim-trigger-toggle" style="font-size:10px; color:#888;">▶</span>
                <span style="color:${ACCENT}; font-weight:700; font-size:12px;">Tune triggers</span>
                <span id="mwi-labsim-trigger-summary" style="display:none; color:#aaa; font-size:11px; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;"></span>
            </div>
            <div id="mwi-labsim-trigger-body" style="display:none; margin-top:4px;">
                <div id="mwi-labsim-trigger-loadouts" style="display:flex; flex-wrap:wrap; gap:4px 12px;"></div>
                <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px 8px; margin-top:4px;">
                    ${labTriggerOptionsHtml(this._triggerChoices, selectStyle)}
                    <button id="mwi-labsim-trigger-run" style="${buttonStyle}" title="${escapeHtmlAttribute(what)}">Tune</button>
                    <span id="mwi-labsim-trigger-estimate" style="color:${GAME_COLORS.textDim}; font-size:11px;"></span>
                </div>
                <div id="mwi-labsim-trigger-results" style="display:none; margin-top:8px;"></div>
            </div>
        `;
        return bar;
    }

    /**
     * Wire the Tune triggers section.
     * @private
     */
    _wireTriggerBar() {
        this.panel.querySelector('#mwi-labsim-trigger-header')?.addEventListener('click', () => {
            this._triggerChoices.open = !this._triggerChoices.open;
            this._applyTriggerSectionState();
            void this._saveTriggerChoices();
        });
        const body = this.panel.querySelector('#mwi-labsim-trigger-body');
        body?.addEventListener('change', (event) => {
            const target = event.target;
            if (target?.id === 'mwi-labsim-trigger-precision') this._triggerChoices.precision = target.value;
            else if (target?.id === 'mwi-labsim-trigger-conditions') this._triggerChoices.conditions = target.checked;
            else if (target?.dataset?.labTriggerGroup) {
                const skipped = new Set(this._triggerChoices.skipped);
                if (target.checked) skipped.delete(target.dataset.labTriggerGroup);
                else skipped.add(target.dataset.labTriggerGroup);
                this._triggerChoices.skipped = [...skipped];
            } else return;
            this._refreshTriggerEstimate();
            void this._saveTriggerChoices();
        });
        this.panel.querySelector('#mwi-labsim-trigger-run')?.addEventListener('click', () => this._onTuneTriggers());
    }

    /**
     * Draw the section open or closed, with its controls set from the remembered choices; opening it
     * lists the loadouts the labyrinth fights wear now.
     * @private
     */
    _applyTriggerSectionState() {
        const open = this._triggerChoices.open;
        const body = this.panel?.querySelector('#mwi-labsim-trigger-body');
        if (body) body.style.display = open ? 'block' : 'none';
        const toggle = this.panel?.querySelector('#mwi-labsim-trigger-toggle');
        if (toggle) toggle.textContent = open ? '▼' : '▶';
        const precision = this.panel?.querySelector('#mwi-labsim-trigger-precision');
        if (precision) precision.value = this._triggerChoices.precision;
        const conditions = this.panel?.querySelector('#mwi-labsim-trigger-conditions');
        if (conditions) conditions.checked = this._triggerChoices.conditions;
        this._applyTriggerSummary();
        if (open) void this._refreshTriggerLoadouts();
    }

    /**
     * Say what the last result found on the section's header while the section is collapsed (the result is
     * inside it, hidden with it). Nothing extra when there is no result yet, or while the section is open.
     * @private
     */
    _applyTriggerSummary() {
        const summary = this.panel?.querySelector('#mwi-labsim-trigger-summary');
        if (!summary) return;
        const text = this._triggerSummary || '';
        summary.textContent = text ? `— ${text}` : '';
        summary.style.display = !this._triggerChoices.open && text ? 'inline' : 'none';
    }

    /**
     * The fights the Tune triggers section works on, as the Upgrade tab's Targets scope names them:
     * `all` is every labyrinth fight, grouped by the loadout each wears, at the room levels the
     * whole-run analysis uses; `selected` is the ticked rooms' fights only; `current` is the
     * Configure tab's single fight. `note` says why the list is empty, when it is.
     * @param {Object} [options] - `{ forRun, gameData }`; `forRun` resolves the Configure level as Analyze does
     * @returns {Promise<{scopeMode: string, groups: Array<Object>, note: string}>}
     * @private
     */
    async _resolveTriggerTargets({ forRun = false, gameData = null } = {}) {
        const scopeMode = this._getUpgradeScopeMode();
        if (scopeMode === 'current') return this._configureTriggerTargets({ forRun, gameData });
        const useSkipLevels = this.panel?.querySelector('#mwi-labsim-allfights-useskip')?.checked ?? true;
        const fights = this._collectLabyrinthFights(useSkipLevels);
        if (!fights.length) {
            return {
                scopeMode,
                groups: [],
                note: 'No labyrinth fights resolve to a room level yet. Set combat skip levels in the game, or enter the labyrinth.',
            };
        }
        const chosen = this._getChosenTargets();
        const groups = groupFightsForScope(fights, scopeMode, chosen);
        if (scopeMode === 'selected' && !groups.length) {
            return {
                scopeMode,
                groups,
                note: 'No target is ticked in the Upgrade tab’s Chosen targets. Tick at least one room to tune.',
            };
        }
        return { scopeMode, groups, note: '' };
    }

    /**
     * The Configure-fight scope's one group, built the way the Upgrade tab's single-fight analysis
     * builds its fight: the Configure tab's monster at its resolved room level, in the selected player
     * as edited there (saved or not). `forRun` resolves the level the way Analyze does, which may run
     * the Find Max search; a refresh only reads what is already known.
     * @param {Object} [options] - `{ forRun, gameData }`
     * @returns {Promise<{scopeMode: string, groups: Array<Object>, note: string}>}
     * @private
     */
    async _configureTriggerTargets({ forRun = false, gameData = null } = {}) {
        const none = (note) => ({ scopeMode: 'current', groups: [], note });
        const monsterHrid = this.panel?.querySelector('#mwi-labsim-monster')?.value || '';
        if (!monsterHrid) return none('Select a monster in the Configure tab first.');
        const edited = this._editor?.getEditedDTOs();
        let playerDTOs;
        // A copy: the editor follows the game's level-ups in place, and the run keeps the build it started with
        if (edited) playerDTOs = structuredClone(Object.values(edited));
        else playerDTOs = (await buildAllPlayerDTOs()).players;
        const playerIndex = parseInt(this.panel?.querySelector('#mwi-labsim-upgrade-player')?.value) || 0;
        const dto = playerDTOs?.[playerIndex];
        if (!dto) return none('No player data available.');
        let roomLevel;
        if (forRun && gameData) {
            const uncapped = this.panel?.querySelector('#mwi-labsim-upgrade-uncapped')?.checked;
            const maxHours = this._readLabMaxHours('#mwi-labsim-upgrade-maxhours');
            roomLevel = await this._resolveUpgradeRoomLevel({
                monsterHrid,
                gameData,
                playerDTOs,
                playerIndex,
                crates: this.getSelectedCrates(),
                hours: uncapped ? 1e6 : maxHours,
                communityBuffs: getCommunityBuffs(),
                labyrinthCombatBuffs: this._labyrinthCombatBuffs(),
            });
        } else {
            roomLevel = this._resolveTargetLevel(monsterHrid).level;
        }
        if (!roomLevel) {
            return none(
                'No room level resolves for the Configure fight. Pick a level source with a value behind it, or put a level in the Configure tab.'
            );
        }
        const monster = getLabyrinthMonsters().find((entry) => entry.hrid === monsterHrid);
        const monsterName = monster?.name || monsterHrid.split('/').pop().replace(/_/g, ' ');
        return {
            scopeMode: 'current',
            // A copy: the group outlives this call (the list and the run hold it), and the DTO is the live
            // editor's, which keeps changing under the player's hands. Solo by design, as the Upgrade tab's
            // single-fight analysis is: the labyrinth sim runs `[playerDTOs[playerIndex]]`, never a party.
            groups: [configureFightGroup({ monsterHrid, monsterName, roomLevel, dto: structuredClone(dto) })],
            note: '',
        };
    }

    /**
     * Something the Tune triggers section's fights depend on changed (the Upgrade tab's target scope,
     * the ticked targets, the skip-level rule, the Configure fight): an earlier result described other
     * fights, so it is cleared, and the list and cost are redrawn.
     * @private
     */
    _onTriggerScopeChanged() {
        if (!this.panel) return;
        // A run in flight described the scope it started with; it checks this when it finishes
        this._triggerScopeGen++;
        const resultsEl = this.panel.querySelector('#mwi-labsim-trigger-results');
        // Cleared whatever else is running: `_upgradeRunning` is also set by the upgrade analysis, Check swaps
        // and the skilling run, none of which redraw this box, and the tune run itself cleared it at its start
        if (resultsEl) {
            resultsEl.innerHTML = '';
            resultsEl.style.display = 'none';
            this._triggerSummary = '';
            this._applyTriggerSummary();
        }
        // A Verify button on the old result must not run against it, and its verdicts described other fights.
        // Another section's verify in flight keeps its token: only the trigger state is dropped then
        if (!this._verify.running || this._verify.running.scope === 'trigger') {
            this._clearVerify(['trigger']);
        } else {
            this._verifyLive.trigger = null;
            this._verify.trigger = this._freshVerify().trigger;
        }
        if (this._triggerChoices.open) void this._refreshTriggerLoadouts();
    }

    /**
     * Remember a Find Max result together with the Configure build it was searched for.
     * @param {string} monsterHrid
     * @param {number} level - 0 forgets the monster's entry
     * @param {string|null} [signature] - The build it was searched for, taken when the search began
     * @private
     */
    _storeMaxLevel(monsterHrid, level, signature = this._editorEditSignature()) {
        if (level) {
            this._maxLevelByMonster[monsterHrid] = level;
            this._maxLevelSigByMonster[monsterHrid] = signature;
        } else {
            delete this._maxLevelByMonster[monsterHrid];
            delete this._maxLevelSigByMonster[monsterHrid];
        }
    }

    /**
     * A monster's Find Max level, or 0. Under the Configure scope an entry searched for an earlier
     * editor build is stale whatever scope the edit happened under; saved-loadout scopes keep it.
     * @param {string} monsterHrid
     * @returns {number}
     * @private
     */
    _maxLevelFor(monsterHrid) {
        const level = this._maxLevelByMonster[monsterHrid] || 0;
        if (!level) return 0;
        const sig = this._maxLevelSigByMonster?.[monsterHrid];
        if (this._getUpgradeScopeMode() === 'current' && sig !== undefined && sig !== this._editorEditSignature()) {
            return 0;
        }
        return level;
    }

    /**
     * What the Configure tab would run right now (the build, its crates and token levels), as a comparable string.
     * @returns {string|null}
     * @private
     */
    _editorEditSignature() {
        try {
            return JSON.stringify([
                this._editor?.getEditedDTOs() ?? null,
                this.getSelectedCrates(),
                this._resolvedTokenLevels(),
            ]);
        } catch {
            return null;
        }
    }

    /**
     * Check the editor shortly after an event from it: a burst of keystrokes costs one comparison.
     * @private
     */
    _scheduleEditorEditCheck() {
        if (this._editorEditTimer) clearTimeout(this._editorEditTimer);
        this._editorEditTimer = setTimeout(() => {
            this._editorEditTimer = null;
            this._checkEditorEdited();
        }, 150);
    }

    /**
     * The Configure editor changed (gear, ability levels, trigger values, food): under the Configure
     * fight scope a run's snapshot or a drawn result describes the old build, so it goes stale like any
     * other scope change. Under All or Selected targets the saved loadouts are the input and the
     * editor does not matter, so only the remembered signature moves.
     * @returns {boolean} True when the editor differs from the last look
     * @private
     */
    _checkEditorEdited() {
        const signature = this._editorEditSignature();
        // First look: nothing has run on an earlier state of the editor
        if (this._editorEditSig === null) {
            this._editorEditSig = signature;
            return false;
        }
        if (signature === this._editorEditSig) return false;
        this._editorEditSig = signature;
        // A Find Max level was searched for the build as it stood; only the Configure scope
        // reads the editor, so a saved-loadout scope keeps what it searched
        const configureScope = this._getUpgradeScopeMode() === 'current';
        if (configureScope && Object.keys(this._maxLevelByMonster).length) {
            this._maxLevelByMonster = {};
            this._maxLevelSigByMonster = {};
            this._refreshLevelSourceReadout();
        }
        if (configureScope) this._onTriggerScopeChanged();
        return true;
    }

    /**
     * List the loadout checkboxes and the cost line.
     * @private
     */
    async _refreshTriggerLoadouts() {
        const box = this.panel?.querySelector('#mwi-labsim-trigger-loadouts');
        if (!box) return;
        const seq = ++this._triggerRefreshSeq;
        const ownerId = dataManager.getCurrentCharacterId();
        let targets;
        try {
            targets = await this._resolveTriggerTargets();
        } catch (error) {
            console.error('[LabSimUI] Listing trigger loadouts failed:', error);
            targets = { scopeMode: this._getUpgradeScopeMode(), groups: [], note: '' };
        }
        // A newer refresh, a closed panel or another character owns the section now
        if (seq !== this._triggerRefreshSeq || !this.panel || !this._stillSameCharacter(ownerId)) return;
        this._triggerTargets = targets;
        try {
            box.innerHTML = labTriggerLoadoutsHtml(targets.groups, new Set(this._triggerChoices.skipped), targets.note);
        } catch (error) {
            console.error('[LabSimUI] Listing trigger loadouts failed:', error);
        }
        this._refreshTriggerEstimate();
    }

    /**
     * The groups a run would tune: the scope's groups with the unticked loadouts taken out (the
     * Configure fight has no tick).
     * @param {Array<Object>} groups - From `_resolveTriggerTargets`
     * @returns {Array<Object>}
     * @private
     */
    _chosenTriggerGroups(groups = this._triggerTargets.groups) {
        const skipped = new Set(this._triggerChoices.skipped);
        return groups.filter((group) => group.configure || !skipped.has(group.key));
    }

    /**
     * Say what a run would cost, before it is started.
     * @private
     */
    _refreshTriggerEstimate() {
        const el = this.panel?.querySelector('#mwi-labsim-trigger-estimate');
        if (!el) return;
        try {
            const gameData = buildGameDataPayload();
            // The list above already says why there is nothing to tune
            if (!this._triggerTargets.groups.length && this._triggerTargets.note) {
                el.textContent = '';
                return;
            }
            el.textContent = gameData
                ? describeLabTriggerEstimate(
                      estimateLabTriggerRun({
                          groups: this._chosenTriggerGroups(),
                          gameData,
                          precision: this._triggerChoices.precision,
                          searchConditions: this._triggerChoices.conditions,
                      })
                  )
                : '';
        } catch (error) {
            console.error('[LabSimUI] Estimating trigger tuning failed:', error);
            el.textContent = '';
        }
    }

    /**
     * Remember the section's choices for this character.
     * @private
     */
    async _saveTriggerChoices() {
        // Until the record is read the other choices are defaults; the restore saves what the player changed
        if (this._triggerBase) return;
        try {
            await writeScoped(TRIGGER_CHOICES_KEY, { ...this._triggerChoices }, 'settings');
        } catch (error) {
            console.error('[LabSimUI] Failed to save trigger tuning choices:', error);
        }
    }

    /**
     * Read this character's choices back, on a build and when a sync pull brings them.
     * @private
     */
    async _restoreTriggerChoices(reads = DIRECT_READS) {
        const ownerId = dataManager.getCurrentCharacterId();
        const base = (this._triggerBase ||= { ...this._triggerChoices, skipped: [...this._triggerChoices.skipped] });
        let saved = null;
        try {
            const read = await reads.checked(TRIGGER_CHOICES_KEY, 'settings');
            // Could not be read, which is not the same as not there: saves stay off
            if (!read.ok) return;
            saved = read.value;
        } catch (error) {
            console.error('[LabSimUI] Failed to restore trigger tuning choices:', error);
            return;
        }
        if (!this.panel || !this._stillSameCharacter(ownerId)) return;
        // What the player changed while the read was out goes on top of the stored record
        const now = this._triggerChoices;
        const merged = sanitizeLabTriggerChoices(saved);
        let changed = false;
        for (const field of ['open', 'precision', 'conditions']) {
            if (now[field] === base[field]) continue;
            merged[field] = now[field];
            changed = true;
        }
        const skipped = new Set(merged.skipped);
        for (const key of now.skipped.filter((k) => !base.skipped.includes(k))) {
            skipped.add(key);
            changed = true;
        }
        for (const key of base.skipped.filter((k) => !now.skipped.includes(k))) {
            skipped.delete(key);
            changed = true;
        }
        merged.skipped = [...skipped];
        this._triggerChoices = merged;
        if (this._triggerBase === base) this._triggerBase = null;
        this._applyTriggerSectionState();
        if (changed) void this._saveTriggerChoices();
    }

    /**
     * Tune the ticked loadouts' triggers against their labyrinth fights. Show-only: nothing is
     * written anywhere but the results box, and nothing reaches the game.
     * @private
     */
    async _onTuneTriggers() {
        if (this._upgradeRunning || this._skillingRunning || this._runStarting || this.isRunning) return;
        if (this._forecastBlocks()) return;
        if (this._importedBuildBlocks()) return;
        this._upgradeRunning = true;
        // A teardown (character switch) bumps the token, after which this run is stale
        const runToken = ++this._runStartToken;
        const ownerId = dataManager.getCurrentCharacterId();
        const isCurrent = () =>
            runToken === this._runStartToken && Boolean(this.panel) && this._stillSameCharacter(ownerId);
        const resultsEl = this.panel.querySelector('#mwi-labsim-trigger-results');
        const progressEl = this.panel.querySelector('#mwi-labsim-upgrade-progress');
        const runBtn = this.panel.querySelector('#mwi-labsim-upgrade-run');
        const stopBtn = this.panel.querySelector('#mwi-labsim-upgrade-stop');
        const tuneBtn = this.panel.querySelector('#mwi-labsim-trigger-run');
        const finish = () => {
            if (progressEl) progressEl.style.display = 'none';
            if (runBtn) runBtn.style.display = '';
            if (stopBtn) stopBtn.style.display = 'none';
            if (tuneBtn) tuneBtn.disabled = false;
            if (runToken === this._runStartToken) this._upgradeRunning = false;
        };

        try {
            const gameData = buildGameDataPayload();
            if (!gameData) {
                this._setStatus('No game data available.');
                return;
            }
            // The Configure level may need the Find Max search, which reports in the progress box
            this._upgradeAborted = false;
            if (this._getUpgradeScopeMode() === 'current') {
                if (progressEl) progressEl.style.display = 'block';
                if (stopBtn) stopBtn.style.display = 'inline-block';
                if (runBtn) runBtn.style.display = 'none';
            }
            const scopeGen = this._triggerScopeGen;
            this._editorEditSig = this._editorEditSignature();
            // Resolved again here: the DTOs and levels drawn in the list may be older than this press
            const targets = await this._resolveTriggerTargets({ forRun: true, gameData });
            if (!isCurrent()) return;
            if (this._upgradeAborted) {
                this._setStatus('Trigger tuning stopped.');
                return;
            }
            this._triggerTargets = targets;
            const groups = this._chosenTriggerGroups(targets.groups);
            if (!groups.length) {
                this._setStatus(
                    targets.note ||
                        'No loadout to tune. Tick one, or set combat skip levels in the game so fights have room levels.'
                );
                return;
            }
            const { precision, conditions: searchConditions } = this._triggerChoices;
            const estimate = estimateLabTriggerRun({ groups, gameData, precision, searchConditions });
            if (estimate.sims === 0 && !(estimate.conditionSims > 0)) {
                this._setStatus('No tunable trigger rows in the ticked loadouts.');
                return;
            }

            if (progressEl) progressEl.style.display = 'block';
            if (runBtn) runBtn.style.display = 'none';
            if (stopBtn) stopBtn.style.display = 'inline-block';
            if (tuneBtn) tuneBtn.disabled = true;
            if (resultsEl) {
                resultsEl.innerHTML = '';
                resultsEl.style.display = 'none';
            }
            this._clearVerify(['trigger']);
            this._upgradeAborted = false;
            this._setStatus(`Tuning triggers: ${describeLabTriggerEstimate(estimate)} Stop cancels at any point.`);

            const eta = createEtaTracker();
            const run = await runLabTriggerOptimization(
                {
                    gameData,
                    groups,
                    crates: this.getSelectedCrates(),
                    communityBuffs: getCommunityBuffs(),
                    labyrinthCombatBuffs: this._labyrinthCombatBuffs(),
                    precision,
                    searchConditions,
                },
                ({ current, total, description }) => {
                    if (!isCurrent() || this._upgradeAborted) return;
                    const fill = this.panel?.querySelector('#mwi-labsim-upgrade-progress-fill');
                    const text = this.panel?.querySelector('#mwi-labsim-upgrade-progress-text');
                    const { text: remaining } = eta.update(total > 0 ? current / total : 0);
                    if (fill) fill.style.width = `${Math.round((current / total) * 100)}%`;
                    if (text) {
                        text.textContent =
                            `${current} / ${total}` +
                            (remaining ? ` · ${remaining}` : '') +
                            (description ? `: ${description}` : '');
                    }
                },
                { abortSignal: () => !isCurrent() || this._upgradeAborted }
            );

            // A stopped run, or one that now belongs to another character, draws nothing
            if (!isCurrent()) return;
            if (this._upgradeAborted || run.stopped) {
                this._setStatus('Trigger tuning stopped.');
                return;
            }
            // An edit in the Configure editor whose event has not been checked yet counts as a scope move
            this._checkEditorEdited();
            // The scope (target mode, ticked rooms, skip rule, Configure fight) moved while this ran: the list
            // beside the results now names other fights, so the result would read as theirs
            if (scopeGen !== this._triggerScopeGen) {
                this._setStatus('The targets changed while tuning, so the result was not shown. Tune again.');
                return;
            }
            if (resultsEl) {
                this._verifyLive.trigger = { run, gameData, ownerId };
                this._drawTriggerResults();
                this._triggerSummary = summarizeLabTriggerRun(run);
                this._applyTriggerSummary();
            }
            const changes = countLabTriggerChanges(run);
            this._setStatus(
                changes > 0
                    ? `Trigger tuning complete: ${changes} change${changes === 1 ? '' : 's'} found. Set them in the game by hand.`
                    : 'Trigger tuning complete: nothing clearly better found.'
            );
        } catch (error) {
            if (isCurrent() && error.message !== 'Cancelled' && error.message !== 'Aborted') {
                console.error('[LabSimUI] Trigger tuning failed:', error);
                this._setStatus('Trigger tuning failed: ' + error.message);
            }
        } finally {
            finish();
        }
    }

    /**
     * Wire both "Check a swap" rows.
     * @private
     */
    _wireSwapBars() {
        for (const kind of ['combat', 'skilling']) {
            const item = this.panel.querySelector(`#mwi-labsim-swap-item-${kind}`);
            const level = this.panel.querySelector(`#mwi-labsim-swap-level-${kind}`);
            this.panel.querySelector(`#mwi-labsim-swap-header-${kind}`)?.addEventListener('click', () => {
                this._swapOptions.open[kind] = !this._isSwapSectionOpen(kind);
                this._applySwapSectionState(kind);
                this._swapOptionChanged(['open', kind]);
            });
            this.panel.querySelector(`#mwi-labsim-swap-all-${kind}`)?.addEventListener('change', (event) => {
                this._swapOptions.all[kind] = event.target.checked;
                this._swapOptionChanged(['all', kind]);
            });
            item?.addEventListener('input', () => this._fillSwapSuggestions(kind));
            for (const box of [item, level]) {
                box?.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter') this._onAddSwap(kind);
                });
            }
            this.panel
                .querySelector(`#mwi-labsim-swap-add-${kind}`)
                ?.addEventListener('click', () => this._onAddSwap(kind));
            this.panel
                .querySelector(`#mwi-labsim-swap-check-${kind}`)
                ?.addEventListener('click', () =>
                    kind === 'combat' ? this._onCheckSwapsCombat() : this._onCheckSwapsSkilling()
                );
            this.panel
                .querySelector(`#mwi-labsim-swap-clear-${kind}`)
                ?.addEventListener('click', () => this._onClearCheckedResults(kind));
            this.panel.querySelector(`#mwi-labsim-upgrades-header-${kind}`)?.addEventListener('click', () => {
                this._swapOptions.upgradesOpen[kind] = !this._swapOptions.upgradesOpen[kind];
                this._applySwapSectionState(kind);
                this._swapOptionChanged(['upgradesOpen', kind]);
            });
            this.panel.querySelector(`#mwi-labsim-swap-chips-${kind}`)?.addEventListener('click', (event) => {
                const remove = event.target.closest('[data-swap-remove]');
                if (!remove) return;
                this._checkedSwaps[kind] = this._checkedSwaps[kind].filter(
                    (swap) => checkedSwapKey(swap) !== remove.dataset.swapRemove
                );
                this._renderSwapChips(kind);
                void this._saveCheckedSwaps();
            });
        }
    }

    /**
     * Whether a tab's Check a swap section is open: what was last chosen, or open
     * when it has swaps queued and nothing was ever chosen.
     * @param {'combat'|'skilling'} kind - Which tab
     * @returns {boolean}
     * @private
     */
    _isSwapSectionOpen(kind) {
        const chosen = this._swapOptions.open[kind];
        return chosen === null ? this._checkedSwaps[kind].length > 0 : chosen;
    }

    /**
     * Draw a tab's section open or closed, its count and its All loadouts box.
     * @param {'combat'|'skilling'} kind - Which tab
     * @private
     */
    _applySwapSectionState(kind) {
        const open = this._isSwapSectionOpen(kind);
        const body = this.panel?.querySelector(`#mwi-labsim-swap-body-${kind}`);
        if (body) body.style.display = open ? 'block' : 'none';
        const toggle = this.panel?.querySelector(`#mwi-labsim-swap-toggle-${kind}`);
        if (toggle) toggle.textContent = open ? '▼' : '▶';
        const count = this.panel?.querySelector(`#mwi-labsim-swap-count-${kind}`);
        const n = this._checkedSwaps[kind].length;
        if (count) count.textContent = n ? `${n} queued` : '';
        const all = this.panel?.querySelector(`#mwi-labsim-swap-all-${kind}`);
        if (all) all.checked = this._swapOptions.all[kind];
        const upgradesOpen = this._swapOptions.upgradesOpen[kind];
        const upgradesToggle = this.panel?.querySelector(`#mwi-labsim-upgrades-toggle-${kind}`);
        if (upgradesToggle) upgradesToggle.textContent = upgradesOpen ? '▼' : '▶';
        const upgradesResults = this.panel?.querySelector(
            kind === 'combat' ? '#mwi-labsim-upgrade-results' : '#mwi-labsim-skilling-results'
        );
        if (upgradesResults) upgradesResults.style.display = upgradesOpen ? '' : 'none';
        this._applyCheckedCollapse(kind);
    }

    /**
     * The clickable "Checked swaps" heading above a tab's checked results.
     * @param {'combat'|'skilling'} kind - Which tab
     * @returns {string} HTML
     * @private
     */
    _checkedHeadingHtml(kind) {
        return (
            `<div id="mwi-labsim-checked-header-${kind}" data-checked-heading style="display:flex; align-items:center; ` +
            `gap:6px; cursor:pointer; user-select:none; margin-bottom:4px;">` +
            `<span data-checked-toggle style="font-size:10px; color:#888;">▼</span>` +
            `<span style="color:${ACCENT}; font-weight:700; font-size:12px;">Checked swaps</span></div>`
        );
    }

    /**
     * Draw a tab's checked results open or closed: everything after the heading
     * (baseline line, table, notes) is hidden while it is collapsed. Safe to call
     * after any render; does nothing while no checked results are drawn.
     * @param {'combat'|'skilling'} kind - Which tab
     * @param {HTMLElement} [results] - The results element; the tab's own when omitted
     * @private
     */
    _applyCheckedCollapse(kind, results) {
        const container =
            results ||
            this.panel?.querySelector(
                kind === 'combat' ? '#mwi-labsim-swap-results' : '#mwi-labsim-skilling-swap-results'
            );
        const header = container?.querySelector('[data-checked-heading]');
        if (!header) return;
        const open = this._swapOptions.checkedOpen[kind];
        const toggle = header.querySelector('[data-checked-toggle]');
        if (toggle) toggle.textContent = open ? '▼' : '▶';
        for (let el = header.nextElementSibling; el; el = el.nextElementSibling) {
            el.style.display = open ? '' : 'none';
        }
    }

    /**
     * Make a freshly drawn "Checked swaps" heading collapse the results, and apply
     * the remembered state to them. Called after every render of the checked results.
     * @param {'combat'|'skilling'} kind - Which tab
     * @param {HTMLElement} container - The element the results were drawn into
     * @private
     */
    _wireCheckedHeading(kind, container) {
        container.querySelector('[data-checked-heading]')?.addEventListener('click', () => {
            this._swapOptions.checkedOpen[kind] = !this._swapOptions.checkedOpen[kind];
            this._applyCheckedCollapse(kind, container);
            this._swapOptionChanged(['checkedOpen', kind]);
        });
        this._applyCheckedCollapse(kind, container);
    }

    /**
     * The clickable "Upgrades" header above a tab's generated results. Collapsing it
     * hides everything the generated run drew (budget row, baseline and table).
     * @param {'combat'|'skilling'} kind - Which tab
     * @returns {HTMLElement}
     * @private
     */
    _buildUpgradesHeader(kind) {
        const header = document.createElement('div');
        header.id = `mwi-labsim-upgrades-header-${kind}`;
        header.style.cssText =
            'display:flex; align-items:center; gap:6px; cursor:pointer; user-select:none; padding:6px 14px; ' +
            'border-bottom:1px solid #222; flex-shrink:0;';
        header.title = 'Show or hide the generated upgrade results.';
        header.innerHTML =
            `<span id="mwi-labsim-upgrades-toggle-${kind}" style="font-size:10px; color:#888;">▼</span>` +
            `<span style="color:${ACCENT}; font-weight:700; font-size:12px;">Upgrades</span>`;
        return header;
    }

    /**
     * Clear a tab's checked swaps table: hide and empty it, leaving the queued chips
     * alone. Does nothing while a run is going (the button is a no-op then, with a
     * note), so it never races a check that is about to draw into the same table.
     * Checked results are never stored, so there is nothing else to forget.
     * @param {'combat'|'skilling'} kind - Which tab
     * @private
     */
    _onClearCheckedResults(kind) {
        if (this._upgradeRunning || this._skillingRunning) {
            this._setSwapNote(kind, 'Stop the running check first.', true);
            return;
        }
        const resultsEl = this.panel?.querySelector(
            kind === 'combat' ? '#mwi-labsim-swap-results' : '#mwi-labsim-skilling-swap-results'
        );
        if (resultsEl) {
            resultsEl.innerHTML = '';
            resultsEl.style.display = 'none';
        }
        this._setSwapNote(kind, '');
    }

    /**
     * Say something beside a "Check a swap" row.
     * @param {'combat'|'skilling'} kind - Which tab
     * @param {string} text - The note, empty to clear it
     * @param {boolean} [isError=false] - Draw it as a problem
     * @private
     */
    _setSwapNote(kind, text, isError = false) {
        const note = this.panel?.querySelector(`#mwi-labsim-swap-note-${kind}`);
        if (!note) return;
        note.textContent = text;
        note.style.color = isError ? '#ff9800' : GAME_COLORS.textDim;
    }

    /**
     * Fill the item box's suggestion list from what has been typed.
     * @param {'combat'|'skilling'} kind - Which tab
     * @private
     */
    _fillSwapSuggestions(kind) {
        const list = this.panel?.querySelector(`#mwi-labsim-swap-items-${kind}`);
        const typed = this.panel?.querySelector(`#mwi-labsim-swap-item-${kind}`)?.value;
        if (!list) return;
        const gameData = buildGameDataPayload();
        const matches = gameData ? searchEquipmentItems(gameData, typed, 30) : [];
        // Abilities are only checked on the combat side; the skilling kits have no ability bar
        if (gameData && kind === 'combat') matches.push(...searchAbilities(gameData, typed, 15));
        // Value only: Firefox shows an option's label in place of its value, so a slot label
        // there listed "off hand", "hands"... instead of the item names
        list.innerHTML = matches.map((item) => `<option value="${escapeHtmlAttribute(item.name)}"></option>`).join('');
    }

    /**
     * Queue the typed swap.
     * @param {'combat'|'skilling'} kind - Which tab
     * @private
     */
    _onAddSwap(kind) {
        const itemBox = this.panel?.querySelector(`#mwi-labsim-swap-item-${kind}`);
        const levelBox = this.panel?.querySelector(`#mwi-labsim-swap-level-${kind}`);
        if (!itemBox) return;
        const gameData = buildGameDataPayload();
        const resolve = kind === 'combat' ? resolveSwapHrid : resolveEquipmentHrid;
        const hrid = gameData ? resolve(gameData, itemBox.value) : null;
        if (!hrid) {
            this._setSwapNote(
                kind,
                itemBox.value.trim()
                    ? kind === 'combat'
                        ? 'No single piece of equipment or ability matches. Pick one from the suggestions.'
                        : 'No single piece of equipment matches. Pick one from the suggestions.'
                    : 'Type an item name first.',
                true
            );
            return;
        }
        if (this._queueSwap(kind, { hrid, level: clampLevelFor(hrid, levelBox?.value) })) itemBox.value = '';
        this._fillSwapSuggestions(kind);
    }

    /**
     * Put a swap on a tab's queue, unless it is a repeat or the queue is full.
     * @param {'combat'|'skilling'} kind - Which tab
     * @param {{hrid: string, level: number}} swap - What to queue
     * @returns {boolean} Whether it was queued
     * @private
     */
    _queueSwap(kind, swap) {
        const queue = this._checkedSwaps[kind];
        if (queue.some((queued) => checkedSwapKey(queued) === checkedSwapKey(swap))) {
            this._setSwapNote(kind, 'Already queued.', true);
            return false;
        }
        if (queue.length >= MAX_QUEUED_SWAPS) {
            this._setSwapNote(kind, `At most ${MAX_QUEUED_SWAPS} swaps at a time. Remove one first.`, true);
            return false;
        }
        queue.push(swap);
        this._setSwapNote(kind, '');
        this._renderSwapChips(kind);
        void this._saveCheckedSwaps();
        return true;
    }

    /**
     * Draw the queued swaps as removable chips.
     * @param {'combat'|'skilling'} kind - Which tab
     * @private
     */
    _renderSwapChips(kind) {
        const box = this.panel?.querySelector(`#mwi-labsim-swap-chips-${kind}`);
        if (!box) return;
        this._applySwapSectionState(kind);
        const gameData = buildGameDataPayload();
        box.innerHTML = this._checkedSwaps[kind]
            .map(
                (swap) =>
                    `<span data-swap-chip="${escapeHtmlAttribute(checkedSwapKey(swap))}" style="display:inline-flex; ` +
                    `align-items:center; gap:4px; padding:1px 6px; border:1px solid ${ACCENT_BTN_BORDER}; ` +
                    `border-radius:10px; background:${ACCENT_BTN_BG}; color:${ACCENT}; font-size:11px;">` +
                    `${simEntityLabelHtml(swap.hrid, describeCheckedSwap(swap, gameData))}` +
                    `<button data-swap-remove="${escapeHtmlAttribute(checkedSwapKey(swap))}" title="Remove" ` +
                    `style="background:transparent; border:none; color:${ACCENT}; cursor:pointer; padding:0 2px; ` +
                    `font-size:12px; line-height:1;">×</button></span>`
            )
            .join('');
    }

    /**
     * An option (a section's open state, a toggle) changed. Once the stored queues are loaded this saves like
     * any edit; before then the save would write the still-empty queues over them, so the change is only
     * noted, laid over the stored options when they arrive, and flushed then. It is not a queue edit either
     * way, so it never makes the restore give up.
     * @param {Array<string>} [path] - Where in the options it changed; omitted when only a save is wanted
     * @param {boolean} [save=true] - False to note the path without saving (the caller saves right after)
     * @private
     */
    _swapOptionChanged(path, save = true) {
        if (this._swapsLoaded) {
            if (save) void this._saveCheckedSwaps();
            return;
        }
        if (path) this._optionEdits.push(path);
        if (save) void this._retryUnreadSwaps();
    }

    /**
     * Stop waiting to read an unread queue again, and forget how often it has been tried.
     * @private
     */
    _clearSwapRetryTimer() {
        clearTimeout(this._swapRetryTimer);
        this._swapRetryTimer = null;
        this._swapRetries = 0;
    }

    /**
     * Say that the saved swaps are unread, and try again shortly, a few times at most.
     * @private
     */
    _onSwapsUnread() {
        for (const kind of ['combat', 'skilling']) this._setSwapNote(kind, SWAPS_UNREAD_NOTE, true);
        if (this._swapRetryTimer || this._swapRetries >= SWAP_RETRY_DELAYS_MS.length) return;
        this._swapRetryTimer = setTimeout(() => {
            this._swapRetryTimer = null;
            void this._retryUnreadSwaps();
        }, SWAP_RETRY_DELAYS_MS[this._swapRetries++]);
    }

    /**
     * Read an unread queue before a run uses it.
     * @returns {Promise<boolean>} False when it still could not be read, so a run would check only part of it
     * @private
     */
    async _readSwapsForRun() {
        if (this._swapsUnread) await this._retryUnreadSwaps();
        return !this._swapsUnread;
    }

    /**
     * Read the queues again after a read that failed, so what was changed meanwhile can be merged and saved.
     * Does nothing while they are read, or for another character.
     * @returns {Promise<void>|undefined}
     * @private
     */
    _retryUnreadSwaps() {
        const owner = this._swapsUnread;
        if (owner === null || owner === undefined || !this._stillSameCharacter(owner)) return undefined;
        this._swapsRetry ||= this._restoreCheckedSwaps().finally(() => {
            this._swapsRetry = null;
        });
        return this._swapsRetry;
    }

    /**
     * Remember the queues for this character.
     * @private
     */
    async _saveCheckedSwaps() {
        this._swapEdits += 1;
        // Until the record is read the queues lack the stored swaps; the restore saves what the player changed
        if (this._swapsBase && !this._swapsLoaded) {
            // The last read failed: this change is the moment to try again
            void this._retryUnreadSwaps();
            return;
        }
        const ownerId = dataManager.getCurrentCharacterId();
        const saved = JSON.parse(JSON.stringify({ ...this._checkedSwaps, options: this._swapOptions }));
        const readsApplied = this._swapReadApplied;
        const saveNumber = this._swapEdits;
        // Storage holds this copy once the write lands, so a merge after a failed read starts from it: a swap saved
        // here and removed while unread would otherwise come back as one added elsewhere. Not when a read has been
        // applied since, or a later save has landed: those are newer than this copy
        const onLanded = () => {
            if (!this._stillSameCharacter(ownerId) || readsApplied !== this._swapReadApplied) return;
            if (saveNumber <= this._swapSaveLanded) return;
            this._swapSaveLanded = saveNumber;
            this._swapsLastRead = { combat: [...saved.combat], skilling: [...saved.skilling] };
            if (this._swapsBase) this._swapsBase = this._swapsLastRead;
        };
        try {
            await writeScoped(CHECKED_SWAPS_KEY, saved, 'settings', false, { onLanded });
        } catch (error) {
            console.error('[LabSimUI] Failed to save checked swaps:', error);
        }
    }

    /**
     * Bring this character's queues back, unless one has already been started by
     * hand while the read was in flight.
     * @param {{replace?: boolean}} [options] - `replace`: take the stored queues even over ones in memory, for a
     *   sync pull that brought them (the queues on screen are then the pre-pull copy)
     * @private
     */
    async _restoreCheckedSwaps({ replace = false } = {}, reads = DIRECT_READS) {
        const ownerId = dataManager.getCurrentCharacterId();
        const editsBefore = this._swapEdits;
        // Reads can overlap (startup, a retry, a sync pull): one older than a read that worked is out of date
        const readNumber = ++this._swapReads;
        // Only before the first read is applied: after it, memory already holds the stored queues
        if (!this._swapsLoaded) {
            this._swapsBase ||= {
                combat: [...this._checkedSwaps.combat],
                skilling: [...this._checkedSwaps.skilling],
            };
        }
        // The queues as they stood when the read began, to merge from should it fail
        const before = {
            combat: [...this._checkedSwaps.combat],
            skilling: [...this._checkedSwaps.skilling],
        };
        let read = null;
        try {
            read = await reads.checked(CHECKED_SWAPS_KEY, 'settings');
        } catch (error) {
            console.error('[LabSimUI] Failed to restore checked swaps:', error);
        }
        if (!this.panel || !this._stillSameCharacter(ownerId)) return;
        if (readNumber < this._swapReadApplied) return;
        if (!read?.ok) {
            // Unread is not empty: hold every write (see `_saveCheckedSwaps`) until a read works, and merge
            // what the player changes until then
            this._swapsUnread = ownerId;
            this._swapsLoaded = false;
            // What the last read that worked held, not what is in memory: an edit since then may still be waiting
            // to be written, and a re-read without it must not read that edit as undone elsewhere
            this._swapsBase ||= this._swapsLastRead || before;
            this._onSwapsUnread();
            return;
        }
        this._swapReadApplied = readNumber;
        // Judged now, not when the read began: another read may have loaded the queues or failed since
        const base = this._swapsLoaded ? null : this._swapsBase;
        const wasUnread = Boolean(this._swapsUnread);
        this._swapsUnread = null;
        this._clearSwapRetryTimer();
        if (wasUnread) {
            for (const kind of ['combat', 'skilling']) {
                const note = this.panel.querySelector(`#mwi-labsim-swap-note-${kind}`);
                if (note?.textContent === SWAPS_UNREAD_NOTE) this._setSwapNote(kind, '');
            }
        }
        const saved = read.value;
        const edited = this._swapEdits !== editsBefore;
        this._swapsBase = null;
        // A swap queued, removed or re-optioned while a pulled queue was read is saved and on screen; keep it
        if (edited && !base) {
            this._optionEdits = [];
            return;
        }
        const restored = sanitizeSwapQueues(saved);
        this._swapsLastRead = { combat: [...restored.combat], skilling: [...restored.skilling] };
        const previous = this._swapOptions;
        this._swapOptions = sanitizeSwapOptions(saved?.options);
        // Options toggled before the read came back win over the stored ones
        const toggled = this._optionEdits;
        for (const path of toggled) {
            let from = previous;
            let to = this._swapOptions;
            for (const key of path.slice(0, -1)) {
                from = from?.[key];
                if (to[key] === null || typeof to[key] !== 'object') to[key] = {};
                to = to[key];
            }
            const last = path[path.length - 1];
            if (from?.[last] === undefined) delete to[last];
            else to[last] = from[last];
        }
        this._optionEdits = [];
        this._swapsLoaded = true;
        for (const kind of ['combat', 'skilling']) {
            const now = this._checkedSwaps[kind];
            if (!base) {
                if (replace || !now.length) this._checkedSwaps[kind] = restored[kind];
            } else {
                // The stored queue, less what was removed and plus what was queued while the read was out
                const had = new Set(base[kind].map(checkedSwapKey));
                const has = new Set(now.map(checkedSwapKey));
                const queue = restored[kind].filter((swap) => {
                    const key = checkedSwapKey(swap);
                    return !had.has(key) || has.has(key);
                });
                const queued = new Set(queue.map(checkedSwapKey));
                const added = now.filter((swap) => {
                    const key = checkedSwapKey(swap);
                    return !had.has(key) && !queued.has(key);
                });
                // Past the limit it is stored swaps that give way, never one just added
                const room = MAX_QUEUED_SWAPS - added.length;
                const leftOut = queue.slice(room);
                this._checkedSwaps[kind] = [...queue.slice(0, room), ...added];
                if (leftOut.length) {
                    const gameData = buildGameDataPayload();
                    this._setSwapNote(
                        kind,
                        `At most ${MAX_QUEUED_SWAPS} swaps at a time. Left out: ` +
                            `${leftOut.map((swap) => describeCheckedSwap(swap, gameData)).join(', ')}.`,
                        true
                    );
                }
            }
            this._renderSwapChips(kind);
        }
        // The sections' collapsed state came back with the options
        this._applyLabSectionStates();
        if (toggled.length || edited || wasUnread) void this._saveCheckedSwaps();
    }

    /**
     * What an Upgrade run did with the queued swaps, for the status line: how many of them are rows in the table,
     * and which were left out (already equipped at that level or higher, in no loadout, abilities in a
     * single-fight run).
     * @param {{unreached: Array<Object>, alreadyEquipped: Array<Object>, skippedAbilities: Array<Object>}} queued
     * @param {Object} analysis - The result the run draws
     * @param {Object} gameData - Game data payload
     * @param {Array<Object>} [stoppedOut] - Queued abilities a stopped run left out of the table
     * @returns {{included: number, trailer: string}}
     * @private
     */
    _describeQueuedRun(queued, analysis, gameData, stoppedOut = []) {
        const describeAll = (list) => list.map((swap) => describeCheckedSwap(swap, gameData)).join(', ');
        const rows = (analysis?.results || []).filter(
            (row) => row.candidate?.checkedSwap || (row.candidate?.checkedAbilityKey && !row.candidate.abilityOrder)
        );
        const trailer = [
            queued.alreadyEquipped.length
                ? `Already equipped at that level or higher: ${describeAll(queued.alreadyEquipped)}.`
                : '',
            queued.unreached.length ? `Not in any loadout: ${describeAll(queued.unreached)}.` : '',
            queued.skippedAbilities.length
                ? `Queued abilities need an all-fights run, use Check for: ${describeAll(queued.skippedAbilities)}.`
                : '',
            stoppedOut.length ? `Left out because the run stopped, use Check for: ${describeAll(stoppedOut)}.` : '',
        ]
            .filter(Boolean)
            .join(' ');
        return { included: rows.length, trailer };
    }

    /**
     * The candidates the queued combat swaps become over some fights: the one builder Check and every Upgrade run
     * share, so a swap reaches the same loadouts and costs the same in either.
     * @param {Array<{hrid: string, level: number}>} queue - The queued swaps
     * @param {Array<Object>} fights - The run's fights, each with its loadout `dto`
     * @param {Object} gameData - Game data payload
     * @param {boolean} isSelf - Whether the loadouts are the live character's
     * @param {Array<Object>|null} ownershipDtos - Every loadout the character has, for owned / still-worn checks
     * @param {{equipmentOnly?: boolean}} [options] - Leave the abilities out (a single-fight analysis cannot fold them)
     * @returns {{candidates: Array<Object>, unreached: Array<Object>, alreadyEquipped: Array<Object>,
     *   skippedAbilities: Array<Object>}}
     * @private
     */
    _buildQueuedCombatCandidates(queue, fights, gameData, isSelf, ownershipDtos, options = {}) {
        return buildQueuedCombatCandidates(queue, fights, gameData, isSelf, {
            allLoadouts: this._swapOptions.all.combat,
            ownershipDtos,
            equipmentOnly: Boolean(options.equipmentOnly),
        });
    }

    /**
     * Check the queued swaps against the Upgrade tab's fights.
     *
     * The same analysis the generated rows go through, over the same fights (the
     * target scope the tab is set to), with the same precision, hours, crates and
     * community buffs; the only difference is that the candidates are the queued
     * swaps instead of generated ones, each reaching every loadout that has a use
     * for its slot.
     * @private
     */
    async _onCheckSwapsCombat() {
        // A queue that could not be read is read before it is called empty
        if (this._swapsUnread) await this._readSwapsForRun();
        if (this._upgradeRunning || this._skillingRunning || this._runStarting || this.isRunning) return;
        if (this._forecastBlocks()) return;
        if (this._importedBuildBlocks()) return;
        const queue = this._checkedSwaps.combat.slice();
        if (this._swapsUnread) {
            this._setSwapNote('combat', SWAPS_UNREAD_RUN_NOTE, true);
            return;
        }
        if (!queue.length) {
            this._setSwapNote('combat', 'Add a swap to check first.', true);
            return;
        }
        this._upgradeRunning = true;
        // A teardown (character switch) bumps the token, after which this run is
        // stale and must not clear a guard that now belongs to somebody else's run
        const runToken = ++this._runStartToken;
        const ownerId = dataManager.getCurrentCharacterId();
        // Whether this invocation is still the one the panel is running: a teardown
        // bumps the token even when the same character's panel is rebuilt
        const isCurrent = () =>
            runToken === this._runStartToken && Boolean(this.panel) && this._stillSameCharacter(ownerId);
        const resultsEl = this.panel.querySelector('#mwi-labsim-swap-results');
        const progressEl = this.panel.querySelector('#mwi-labsim-upgrade-progress');
        const runBtn = this.panel.querySelector('#mwi-labsim-upgrade-run');
        const stopBtn = this.panel.querySelector('#mwi-labsim-upgrade-stop');
        const checkBtn = this.panel.querySelector('#mwi-labsim-swap-check-combat');
        const finish = () => {
            if (progressEl) progressEl.style.display = 'none';
            if (runBtn) runBtn.style.display = '';
            if (stopBtn) stopBtn.style.display = 'none';
            if (checkBtn) checkBtn.disabled = false;
            if (runToken === this._runStartToken) this._upgradeRunning = false;
        };

        try {
            const gameData = buildGameDataPayload();
            if (!gameData) {
                this._setStatus('No game data available.');
                return;
            }

            // Stopping rules as the generated run reads them
            const uncapped = this.panel.querySelector('#mwi-labsim-upgrade-uncapped')?.checked;
            const maxHours = this._readLabMaxHours('#mwi-labsim-upgrade-maxhours');
            const hours = uncapped ? 1e6 : maxHours;
            const precision = {
                targetHalfWidth:
                    Math.min(10, Math.max(0.1, Number(config.getSettingValue('labyrinthSimPrecision', 1)))) / 100,
                minTrials: 100,
                maxTrials: uncapped ? Number.MAX_SAFE_INTEGER : LAB_SIM_MAX_FIGHTS,
            };
            const crates = this.getSelectedCrates();
            const communityBuffs = getCommunityBuffs();
            const labyrinthCombatBuffs = this._labyrinthCombatBuffs();

            if (progressEl) progressEl.style.display = 'block';
            if (runBtn) runBtn.style.display = 'none';
            if (stopBtn) stopBtn.style.display = 'inline-block';
            if (checkBtn) checkBtn.disabled = true;
            this._upgradeAborted = false;

            // The fights the tab's scope names. `equipment` is only asked of the
            // planner so it will name the fights; nothing is generated from it
            const plan = planLabUpgradeRun({
                dimensions: ['equipment'],
                scopeMode: this._getUpgradeScopeMode(),
                chosenMonsters: this._getChosenTargets(),
                allMonsters: this._allUpgradeTargets(),
                configureMonsterHrid: this.panel.querySelector('#mwi-labsim-monster')?.value || '',
            });
            if (plan.kind === 'none') {
                this._setStatus(plan.error);
                return;
            }
            let fights;
            // Every loadout the character has, for owned / still-worn checks; null = just the fights
            let ownershipDtos = null;
            let claimLoadouts = null;
            // Whose spare copies price the swap: the live character's, unless the
            // Configure fight is a party member's (as the single-fight analysis reads it)
            let isSelf = true;
            if (plan.kind === 'single') {
                // The Configure fight is the edited player at the resolved room
                // level, exactly as the single-fight analysis takes it, not the
                // monster's assigned labyrinth loadout
                const monsterHrid = plan.monsterHrids[0];
                const edited = this._editor?.getEditedDTOs();
                let playerDTOs;
                let selfHrid = null;
                if (edited) {
                    // A copy: the editor follows the game's level-ups in place, and the run keeps the build it started with
                    playerDTOs = structuredClone(Object.values(edited));
                    selfHrid = this._editor.getSelfHrid() ?? null;
                } else {
                    const loaded = await buildAllPlayerDTOs();
                    if (!isCurrent()) return;
                    playerDTOs = loaded.players;
                    selfHrid = loaded.selfHrid ?? null;
                }
                const playerIndex = parseInt(this.panel.querySelector('#mwi-labsim-upgrade-player')?.value) || 0;
                const dto = playerDTOs?.[playerIndex];
                if (!dto) {
                    this._setStatus('No player data available.');
                    return;
                }
                const roomLevel = await this._resolveUpgradeRoomLevel({
                    monsterHrid,
                    gameData,
                    playerDTOs,
                    playerIndex,
                    crates,
                    hours,
                    communityBuffs,
                    labyrinthCombatBuffs,
                });
                if (!isCurrent() || this._upgradeAborted) return;
                if (!roomLevel) {
                    this._setStatus(
                        'No room level resolves for this fight. Pick a level source with a value behind it, ' +
                            'or put a level in the Configure tab.'
                    );
                    return;
                }
                isSelf = selfHrid != null && dto.hrid === selfHrid;
                const monster = getLabyrinthMonsters().find((entry) => entry.hrid === monsterHrid);
                fights = [
                    {
                        monsterHrid,
                        monsterName: monster?.name || monsterHrid.split('/').pop().replace(/_/g, ' '),
                        roomLevel,
                        dto,
                        loadoutName: 'Configure fight',
                    },
                ];
                // The live character's own fight still owns what its saved loadouts hold; a party
                // member's DTO says nothing about the character's stock, so it keeps just itself
                if (isSelf) {
                    claimLoadouts = this._collectOwnedLoadouts(fights);
                    ownershipDtos = claimLoadouts.map((entry) => entry.dto);
                }
            } else {
                const useSkipLevels = this.panel.querySelector('#mwi-labsim-allfights-useskip')?.checked ?? true;
                const chosen = new Set(plan.monsterHrids);
                const everyFight = this._collectLabyrinthFights(useSkipLevels);
                fights = everyFight.filter((fight) => chosen.has(fight.monsterHrid));
                // What the character holds is every saved loadout, not only the chosen fights'
                ownershipDtos = this._ownershipDTOs(this._collectOwnedLoadouts(everyFight), everyFight, fights);
                claimLoadouts = this._collectOwnedLoadouts(everyFight);
            }
            if (!fights.length) {
                this._setStatus(
                    'No labyrinth fights found. Set combat skip levels in the game (or enter the labyrinth) so fights have room levels.'
                );
                return;
            }

            const { candidates, unreached, alreadyEquipped } = this._buildQueuedCombatCandidates(
                queue,
                fights,
                gameData,
                isSelf,
                ownershipDtos
            );
            const describeAll = (list) => list.map((swap) => describeCheckedSwap(swap, gameData)).join(', ');
            if (!candidates.length) {
                resultsEl.style.display = 'none';
                this._setStatus(
                    [
                        alreadyEquipped.length
                            ? `Already equipped at that level or higher: ${describeAll(alreadyEquipped)}.`
                            : '',
                        unreached.length ? `Not in any loadout: ${describeAll(unreached)}.` : '',
                    ]
                        .filter(Boolean)
                        .join(' ')
                );
                return;
            }

            const eta = createEtaTracker();
            // An ability is several candidates (one per slot option) but one swap
            const swapCount = new Set(candidates.map((candidate) => candidate.checkedAbilityKey || candidate)).size;
            this._setStatus(
                `Checking ${swapCount} swap${swapCount === 1 ? '' : 's'} across ${fights.length} fights. Stop cancels at any point.`
            );

            const rawAnalysis = await runLabyrinthAllFightsAnalysis(
                {
                    fights,
                    crates,
                    hours,
                    precision,
                    communityBuffs,
                    labyrinthCombatBuffs,
                    modes: [],
                    extraCandidates: candidates,
                    claimLoadouts,
                },
                ({ current, total, description }) => {
                    if (!isCurrent() || this._upgradeAborted) return;
                    const fill = this.panel?.querySelector('#mwi-labsim-upgrade-progress-fill');
                    const text = this.panel?.querySelector('#mwi-labsim-upgrade-progress-text');
                    const { text: remaining } = eta.update(total > 0 ? current / total : 0);
                    if (fill) fill.style.width = `${Math.round((current / total) * 100)}%`;
                    if (text) {
                        text.textContent =
                            `${current} / ${total}` + (remaining ? ` · ${remaining}` : '') + `: ${description}`;
                    }
                },
                { abortSignal: () => !isCurrent() || this._upgradeAborted }
            );

            if (!isCurrent() || this._upgradeAborted) return;
            const analysisResult = rawAnalysis?.baseline ? mergeCheckedAbilityRows(rawAnalysis, gameData) : rawAnalysis;
            if (!analysisResult?.baseline || !analysisResult.results?.length) {
                resultsEl.style.display = 'none';
                this._setStatus('Checking the swaps produced no results.');
                return;
            }
            resultsEl.style.display = 'block';
            this._renderAllFightsResults(analysisResult, resultsEl, { checked: true });
            const checkedCount = analysisResult.results.length;
            this._setStatus(
                `Checked ${checkedCount} swap${checkedCount === 1 ? '' : 's'} across ${fights.length} fights` +
                    (alreadyEquipped.length
                        ? `. Already equipped at that level or higher: ${describeAll(alreadyEquipped)}`
                        : '') +
                    (unreached.length ? `. Not in any loadout: ${describeAll(unreached)}` : '') +
                    '.'
            );
        } catch (error) {
            if (error.message !== 'Cancelled' && error.message !== 'Aborted') {
                console.error('[LabSimUI] Checking swaps failed:', error);
                this._setStatus('Checking swaps failed: ' + error.message);
            }
        } finally {
            finish();
        }
    }

    /**
     * Check the queued swaps on the Skilling tab: each one written into every
     * skill kit that can feel it, measured the way the generated rows are.
     * @private
     */
    async _onCheckSwapsSkilling() {
        // A queue that could not be read is read before it is called empty
        if (this._swapsUnread) await this._readSwapsForRun();
        if (this._skillingRunning || this._upgradeRunning || this._runStarting || this.isRunning) return;
        if (this._forecastBlocks()) return;
        const queue = this._checkedSwaps.skilling.slice();
        if (this._swapsUnread) {
            this._setSwapNote('skilling', SWAPS_UNREAD_RUN_NOTE, true);
            return;
        }
        if (!queue.length) {
            this._setSwapNote('skilling', 'Add a swap to check first.', true);
            return;
        }
        const roomLevel = this._getSkillingRoomLevels();
        const gameData = buildGameDataPayload();
        if (!gameData) {
            this._setStatus('No game data available.');
            return;
        }
        const editedDTOs = this._skillingEditor?.getEditedDTOs();
        if (!editedDTOs) {
            this._setStatus('No character data. Wait for editor to load.');
            return;
        }
        // A copy: the editor follows the game's level-ups in place, and the run keeps the build it started with
        const dto = structuredClone(editedDTOs[this._skillingEditor.getSelfHrid()] || Object.values(editedDTOs)[0]);
        if (!dto) {
            this._setStatus('No player data available.');
            return;
        }
        const targetSkill = this.panel.querySelector('#mwi-labsim-skilling-filter')?.value || null;
        const skillEquipmentMap = this._scopeSkillEquipmentMap(
            this._buildSkillEquipmentMap(gameData, dto.equipment),
            this._withSkillTalismans(dto),
            targetSkill,
            gameData
        );
        const context = this._buildSkillingContext({
            dto,
            roomLevel,
            crateHrids: this._getSkillingCrates(),
            skillEquipmentMap,
            targetSkill,
            gameData,
            analysisResult: null,
        });
        const resultsEl = this.panel.querySelector('#mwi-labsim-skilling-swap-results');

        let measured = null;
        let wasAborted = () => false;
        await this._runSkillingTask(async (onProgress, isAborted) => {
            wasAborted = isAborted;
            const abortSignal = isAborted;
            measured = await evaluateSkillingSwaps({
                swaps: queue,
                baseSetup: context.baseSetup,
                evaluate: context.evaluate,
                applySetup: (setup, candidate) => applySkillingCandidate(setup, candidate, targetSkill),
                roomLevel,
                skills: context.skills,
                gameData,
                abortSignal,
                onProgress,
                allLoadouts: this._swapOptions.all.skilling,
            });
            if (abortSignal()) return;
            await annotateRoomsReached({
                rows: measured.rows,
                baseSetup: context.baseSetup,
                evaluate: context.evaluate,
                roomLevel,
                targetSkill,
                abortSignal,
            });
        });
        if (!measured || wasAborted() || !resultsEl || !this.panel?.contains(resultsEl)) return;

        const unreached = measured.unreached.map((swap) => describeCheckedSwap(swap, gameData));
        if (!measured.rows.length) {
            resultsEl.style.display = 'none';
            this._setStatus(`Not in any kit: ${unreached.join(', ')}.`);
            return;
        }
        resultsEl.style.display = 'block';
        this._renderSkillingUpgradeResults({ baseline: measured.baseline, results: measured.rows }, resultsEl, {
            checked: true,
        });
        this._setStatus(
            `Checked ${measured.rows.length} swap${measured.rows.length === 1 ? '' : 's'}` +
                (unreached.length ? `. Not in any kit: ${unreached.join(', ')}` : '') +
                '.'
        );
    }

    /** @private */
    async _onUpgradeAnalyze() {
        // Checked synchronously, before any await below (buildAllPlayerDTOs in
        // particular): the Run button isn't hidden until well into this
        // function, so a second click landing in that window would otherwise
        // start a concurrent run sharing this._upgradeAborted and clobbering
        // the first run's results.
        if (this._upgradeRunning || this._skillingRunning || this._runStarting || this.isRunning) return;
        if (this._forecastBlocks()) return;
        if (this._importedBuildBlocks()) return;
        this._upgradeRunning = true;
        const startToken = ++this._runStartToken;

        // Captured before the first await — see `_stillSameCharacter`
        const ownerId = dataManager.getCurrentCharacterId();
        // Whether this invocation is still the one the panel is running: a teardown bumps the token (a
        // character switch, or the feature turned off and on for the same character), and after that the
        // run's results, its status line and the `_upgradeRunning` guard belong to the panel built since
        const isCurrent = () =>
            startToken === this._runStartToken && Boolean(this.panel) && this._stillSameCharacter(ownerId);
        // Released only by the run that holds it, so a stale run cannot unlock a newer run's guard
        const release = () => {
            if (startToken === this._runStartToken) this._upgradeRunning = false;
        };

        const playerIndex = parseInt(this.panel.querySelector('#mwi-labsim-upgrade-player')?.value) || 0;
        const monsterHrid = this.panel.querySelector('#mwi-labsim-monster')?.value;
        // "Uncapped" ignores the Max fights / Max hrs numbers (they stay in the
        // fields) and lets each comparison's baseline run to the precision
        // target; the finite sentinels keep progress/ETA math well-defined.
        const upgradeUncapped = this.panel.querySelector('#mwi-labsim-upgrade-uncapped')?.checked;
        const upgradeMaxHours = this._readLabMaxHours('#mwi-labsim-upgrade-maxhours');
        const upgradeMaxFights = LAB_SIM_MAX_FIGHTS;
        const hours = upgradeUncapped ? 1e6 : upgradeMaxHours;
        // Bounds the baseline sim each comparison is paired against: it stops at
        // the precision target, the fight cap, or the time ceiling — whichever
        // first. Candidates then inherit the baseline's fight count (paired).
        const precision = {
            targetHalfWidth:
                Math.min(10, Math.max(0.1, Number(config.getSettingValue('labyrinthSimPrecision', 1)))) / 100,
            minTrials: 100,
            maxTrials: upgradeUncapped ? Number.MAX_SAFE_INTEGER : upgradeMaxFights,
        };

        // The checked candidate sets and the chosen fights, resolved into the
        // one analysis they describe
        const useSkipLevels = this.panel.querySelector('#mwi-labsim-allfights-useskip')?.checked ?? true;
        const allFights = this._collectLabyrinthFights(useSkipLevels);
        this._upgradeTargetHrids = allFights.map((fight) => fight.monsterHrid);
        const plan = this._planFromControls();
        if (plan.kind === 'none') {
            this._setStatus(plan.error);
            this._upgradeRunning = false;
            return;
        }
        const isAllFights = plan.kind === 'allFights';

        // The queued swaps ride along, so an unread queue is read first, as Check does (an ability-order-only run
        // has no table for them). They are extra to it, so it still runs without them, and says so
        if (this._swapsUnread && !plan.orderOnly) {
            const read = await this._readSwapsForRun();
            if (!isCurrent()) return release();
            if (!read) this._setSwapNote('combat', SWAPS_UNREAD_UPGRADE_NOTE, true);
        }

        const crates = this.getSelectedCrates();

        const gameData = buildGameDataPayload();
        if (!gameData) {
            this._setStatus('No game data available.');
            this._upgradeRunning = false;
            return;
        }
        let playerDTOs;
        let selfHrid = null;
        try {
            const editedDTOs = this._editor?.getEditedDTOs();
            if (editedDTOs) {
                // A copy: the editor follows the game's level-ups in place, and the analysis keeps its starting build
                playerDTOs = structuredClone(Object.values(editedDTOs));
                selfHrid = this._editor.getSelfHrid() ?? null;
            } else {
                const result = await buildAllPlayerDTOs();
                playerDTOs = result.players;
                selfHrid = result.selfHrid ?? null;
            }
        } catch (error) {
            if (startToken !== this._runStartToken) return;
            this._upgradeRunning = false;
            if (!this._stillSameCharacter(ownerId)) return;
            console.error('[LabSimUI] Failed to load players for upgrade analysis:', error);
            this._setStatus('Upgrade analysis failed: ' + error.message);
            return;
        }

        if (startToken !== this._runStartToken) return;
        if (!this._stillSameCharacter(ownerId)) {
            this._upgradeRunning = false;
            return;
        }

        if (!playerDTOs?.length || !playerDTOs[playerIndex]) {
            this._setStatus('No player data available.');
            this._upgradeRunning = false;
            return;
        }
        // A remembered result a sync pull brings is no longer drawn over this panel's own runs. Set once the
        // run is really starting: a press that ran nothing (no sets ticked, a failed profile read) must not stop
        // a pull from repainting the table. While the profile loads, `_upgradeRunning` already holds it off
        const runStartedBefore = this._upgradeRunStarted;
        this._upgradeRunStarted = true;

        const communityBuffs = getCommunityBuffs();
        // Both halves of the same answer: the buff array the sims run under, and
        // the levels those buffs came from — a Token Upgrades row steps up from
        // the level being simulated, not from the level the live run owns
        const tokenLevels = this._resolvedTokenLevels();
        const labyrinthCombatBuffs = this._labyrinthCombatBuffs();

        const progressEl = this.panel.querySelector('#mwi-labsim-upgrade-progress');
        const resultsEl = this.panel.querySelector('#mwi-labsim-upgrade-results');
        const runBtn = this.panel.querySelector('#mwi-labsim-upgrade-run');
        const stopBtn = this.panel.querySelector('#mwi-labsim-upgrade-stop');
        progressEl.style.display = 'block';
        // What is on screen now, so a run that is stopped or fails before drawing a row can put it back
        const prevView = this._captureUpgradeView(resultsEl, runStartedBefore);
        // The view goes back only for the run that still owns the panel, and never over rows this run drew
        const putBack = (keepStatus) => {
            if (prevView && isCurrent()) this._putBackUpgradeView(prevView, resultsEl, { keepStatus });
        };
        resultsEl.innerHTML = '';
        this._upgradeOrderSection = null;
        this._clearVerify(['all', 'order']);
        this._drawUpgradeAbilityOrder();
        runBtn.style.display = 'none';
        stopBtn.style.display = 'inline-block';
        this._upgradeAborted = false;
        // One tracker per run: it starts its clock where it is made
        const eta = createEtaTracker();

        const selectedDimensions = new Set(isAllFights ? plan.modes : [plan.upgradeMode, ...plan.extraModes]);
        // `combined` is the single-fight analysis's name for equipment plus
        // ability levels, so the two it stands for are what the options below
        // should be read for
        if (selectedDimensions.delete('combined')) {
            selectedDimensions.add('equipment');
            selectedDimensions.add('ability_level');
        }
        const abilityLevelType = this.panel.querySelector('#mwi-labsim-upgrade-level-type')?.value || 'increment';
        const abilityTargetLevel = Math.min(
            maxLevel(),
            parseInt(this.panel.querySelector('#mwi-labsim-upgrade-target-level')?.value, 10) || 0
        );
        const isCombatLevelMode = selectedDimensions.has('combat_level');
        // The Steps boxes and the Combat Lv chip's own mode and number; a set that is off reads as one step
        const stepOptions = this._readUpgradeSteps(selectedDimensions);
        const combatLevelTargets = isCombatLevelMode ? this._getLabCombatLevelTargets() : null;
        const abilityTargets = selectedDimensions.has('ability_level')
            ? this._getAbilityTargets('#mwi-labsim-ability-targets')
            : null;
        // Blank boxes mean "one level up", which is what every generator does
        // with a zero, so an unopened option costs nothing to read
        const houseTargetLevel = selectedDimensions.has('house') ? this._getHouseTargetLevel() : 0;
        const houseTargets = selectedDimensions.has('house') ? this._getHouseTargets() : null;
        const guildShrineTargetLevel = selectedDimensions.has('guild_shrine') ? this._getShrineTargetLevel() : 0;
        const guildShrineTargets = selectedDimensions.has('guild_shrine') ? this._getShrineTargets() : null;
        // Default on: a shrine level the guild's shrine building cannot sell is
        // not an upgrade the character can buy, however well it would rank
        const guildShrineCapToGuild = selectedDimensions.has('guild_shrine')
            ? Boolean(this.panel.querySelector('#mwi-labsim-shrine-cap-guild')?.checked)
            : false;

        if (plan.dropped.length) {
            this._setStatus(
                `Skipped ${plan.dropped.join(', ')} — not available for this target scope. See the checkbox tooltip.`
            );
        }

        // Only worth a word when House Rooms is checked and the scan found
        // nothing to weigh; the rows speak for themselves when it did
        this._houseScanNote = selectedDimensions.has('house')
            ? this._describeHouseScan(playerDTOs[playerIndex], gameData)
            : '';

        // Which level the Configure fight is analysed at. Resolved from the
        // level source rather than read off the Level box, which opens on 100
        // and so quietly decided most of this panel's analyses. The whole-run
        // scopes never come through here — each of their fights carries its own
        // room level from the automation table.
        let roomLevel = 0;
        if (!isAllFights) {
            roomLevel = await this._resolveUpgradeRoomLevel({
                monsterHrid,
                gameData,
                playerDTOs,
                playerIndex,
                crates,
                hours,
                communityBuffs,
                labyrinthCombatBuffs,
            });
            if (!isCurrent()) {
                release();
                return;
            }
            if (!roomLevel || this._upgradeAborted) {
                if (!this._upgradeAborted) {
                    this._setStatus(
                        'No room level resolves for this fight. Pick a level source with a value behind it, ' +
                            'or put a level in the Configure tab.'
                    );
                }
                progressEl.style.display = 'none';
                runBtn.style.display = '';
                stopBtn.style.display = 'none';
                // A stop restores the footer too; "No room level resolves" is why nothing ran, so it stays
                putBack(!this._upgradeAborted);
                release();
                return;
            }
        }

        // How the run ended without a row: 'stopped' (a cancel with no Stop press), 'refused' or 'failed' (each
        // leaves its own footer line). A Stop press shows as `_upgradeAborted`
        let ending = null;
        // Whether this run drew a row of its own: those stay, a stopped run's partial table included
        let drewRows = false;
        // The record this run remembers, written once at the very end and never for a run Stop was pressed in
        let pendingSave = null;
        // Whether the table pass ran to its end (an empty result is then a result, whatever stops a later pass)
        let tableDone = false;
        const endedWithoutRows = () =>
            !drewRows && !tableDone && !this._upgradeOrderSection && (ending || this._upgradeAborted);

        if (isAllFights) {
            try {
                const chosen = new Set(plan.monsterHrids);
                const fights = allFights.filter((fight) => chosen.has(fight.monsterHrid));
                if (!fights.length) {
                    this._setStatus(
                        'No labyrinth fights found — set combat skip levels in the game (or enter the labyrinth) so fights have room levels.'
                    );
                    ending = 'refused';
                    return;
                }
                // Nothing is refused for being large any more, so the size is
                // said instead — first from the rough per-dimension estimate,
                // which needs nothing but the checkboxes, then replaced by the
                // analysis's own count the moment it has pooled its candidates.
                // Both land before the first simulation, while Stop still means
                // "I did not mean to ask for that".
                const estimate = estimateLabUpgradeSims(
                    [...plan.modes, ...(plan.includeAbilityOrder ? ['ability_order'] : [])],
                    fights.length,
                    {
                        equipment: stepOptions.enhancementSteps,
                        ability_level: stepOptions.abilitySteps,
                        combat_level: stepOptions.combatLevelSteps,
                        house: stepOptions.houseSteps,
                        guild_shrine: stepOptions.guildShrineSteps,
                    }
                );
                const queuedCount = plan.orderOnly ? 0 : this._checkedSwaps.combat.length;
                this._setStatus(
                    `Starting: ${estimate.text}` +
                        (queuedCount ? `, plus ${queuedCount} queued swap${queuedCount === 1 ? '' : 's'}` : '') +
                        '. Stop cancels at any point.'
                );
                // The table result a combined run saves again with the order section
                let allFightsAnalysis = null;
                if (!plan.orderOnly) {
                    // The queued swaps ride along: the same candidates Check builds, over this run's fights, ranked
                    // beside the generated rows. (An ability-order-only run has no table, so they do not run there.)
                    const claimLoadouts = this._collectOwnedLoadouts(allFights);
                    const queue = this._checkedSwaps.combat.slice();
                    const queued = queue.length
                        ? this._buildQueuedCombatCandidates(
                              queue,
                              fights,
                              gameData,
                              true,
                              this._ownershipDTOs(claimLoadouts, allFights, fights)
                          )
                        : null;
                    const talismans = plan.modes.includes('talisman')
                        ? this._talismanRows(
                              { fights, gameData, crates, hours, precision, communityBuffs, labyrinthCombatBuffs },
                              isCurrent
                          )
                        : null;
                    const rawResult = await runLabyrinthAllFightsAnalysis(
                        {
                            fights,
                            crates,
                            hours,
                            precision,
                            communityBuffs,
                            labyrinthCombatBuffs,
                            abilityTargetLevel,
                            abilityLevelType,
                            ...stepOptions,
                            combatLevelTargets,
                            abilityTargets,
                            modes: plan.modes,
                            auraSwapsOnly: this._getAuraSwapsOnly(),
                            houseTargetLevel,
                            houseTargets,
                            guildShrineTargetLevel,
                            guildShrineTargets,
                            guildShrineCapToGuild,
                            tokenLevels,
                            extraCandidates: queued?.candidates || [],
                            prepareCandidates: talismans?.prepare,
                            claimLoadouts,
                        },
                        ({ current, total, timeShare, description, plan: runPlan }) => {
                            if (this._upgradeAborted) return;
                            if (runPlan) this._setStatus(describeAllFightsPlan(runPlan));
                            const fill = this.panel.querySelector('#mwi-labsim-upgrade-progress-fill');
                            const text = this.panel.querySelector('#mwi-labsim-upgrade-progress-text');
                            const { text: remaining } = eta.update(timeShare ?? (total > 0 ? current / total : 0));
                            if (fill) fill.style.width = `${Math.round((current / total) * 100)}%`;
                            if (text) {
                                text.textContent =
                                    `${current} / ${total}` + (remaining ? ` · ${remaining}` : '') + `: ${description}`;
                            }
                        },
                        { abortSignal: () => this._upgradeAborted }
                    );

                    // A run torn down mid-analysis draws nothing on the panel built since
                    if (!isCurrent()) return;
                    // A queued ability is several candidates; fold them to one row each, as Check does, and drop
                    // the generated level-up rows the folded row already is
                    // A stopped run returns the options simulated so far with their baseline. Folding those would call
                    // the best of a few options the ability's best, and leaving them unfolded draws one row per option
                    // of the same ability, so, as Check does, a stopped run leaves the queued abilities out
                    const stoppedOut = new Map();
                    let drawn = rawResult;
                    if (queued && this._upgradeAborted && Array.isArray(rawResult?.results)) {
                        for (const candidate of queued.candidates) {
                            if (candidate.checkedAbilityKey && !candidate.abilityOrder) {
                                stoppedOut.set(candidate.checkedAbilityKey, {
                                    hrid: candidate.upgradeHrid,
                                    level: candidate.upgradeLevel,
                                });
                            }
                        }
                        drawn = {
                            ...rawResult,
                            results: rawResult.results.filter(
                                (row) => !(row.candidate?.checkedAbilityKey && !row.candidate.abilityOrder)
                            ),
                        };
                    }
                    const folded = queued
                        ? this._upgradeAborted
                            ? drawn
                            : dropRowsCoveredByCheckedAbilities(
                                  rawResult?.baseline ? mergeCheckedAbilityRows(rawResult, gameData) : rawResult
                              )
                        : rawResult;
                    // The note rides on the result, so a restored or redrawn copy of it still says what the queue did
                    const analysisResult =
                        queued && folded
                            ? {
                                  ...folded,
                                  queuedNote: this._describeQueuedRun(queued, folded, gameData, [
                                      ...stoppedOut.values(),
                                  ]),
                              }
                            : folded;
                    // On the result for the same reason
                    if (analysisResult && talismans?.note) analysisResult.talismanNote = talismans.note;
                    // A fresh run supersedes any restored set, so its banner goes
                    this._restoredUpgradeAt = null;
                    this._restoredUpgradeMeta = null;
                    this._registerVerifyLive('all', analysisResult, ownerId);
                    this._renderAllFightsResults(analysisResult, resultsEl);
                    drewRows = Boolean(analysisResult?.baseline && analysisResult.results?.length);
                    tableDone = !this._upgradeAborted;
                    // Marked, so a reload draws it with the all-fights renderer rather than the single-fight one
                    if (analysisResult?.results?.length) allFightsAnalysis = { ...analysisResult, allFights: true };
                    // Remembered when the run ends, unless the order pass follows, which hands back this table with
                    // its section. Unsaved, a reload brought back whichever older run was remembered instead
                    if (allFightsAnalysis && !plan.includeAbilityOrder) pendingSave = { analysis: allFightsAnalysis };
                }
                if (plan.includeAbilityOrder && startToken === this._runStartToken && !this._upgradeAborted) {
                    pendingSave = await this._runUpgradeAbilityOrder({
                        fights,
                        isSelf: true,
                        claimLoadouts: this._collectOwnedLoadouts(allFights),
                        gameData,
                        crates,
                        hours,
                        precision,
                        communityBuffs,
                        labyrinthCombatBuffs,
                        startToken,
                        ownerId,
                        orderOnly: plan.orderOnly,
                        savedAnalysis: allFightsAnalysis,
                    });
                }
                await this._autoVerifyCloseCalls({ startToken, ownerId });
                if (isCurrent()) this._commitUpgradeSave(pendingSave, ownerId);
            } catch (error) {
                if (error.message === 'Cancelled' || error.message === 'Aborted') {
                    ending = 'stopped';
                } else {
                    ending = 'failed';
                    if (isCurrent()) {
                        console.error('[LabSimUI] All-fights analysis failed:', error);
                        this._setStatus('All-fights analysis failed: ' + error.message);
                    }
                }
            } finally {
                progressEl.style.display = 'none';
                runBtn.style.display = '';
                stopBtn.style.display = 'none';
                if (endedWithoutRows()) putBack(ending === 'failed' || ending === 'refused');
                release();
            }
            return;
        }

        try {
            // The table result a combined run saves again with the order section
            let singleAnalysis = null;
            if (!plan.orderOnly) {
                // The queued swaps ride along, built as Check builds them for a single fight. Items only: an ability
                // is several candidates folded into one row afterwards, which the single-fight table cannot do
                const queue = this._checkedSwaps.combat.slice();
                const configureDTO = playerDTOs[playerIndex];
                const configureIsSelf = selfHrid != null && configureDTO.hrid === selfHrid;
                const configureFights = [{ monsterHrid, roomLevel, dto: configureDTO, loadoutName: 'Configure fight' }];
                const queued = queue.length
                    ? this._buildQueuedCombatCandidates(
                          queue,
                          configureFights,
                          gameData,
                          configureIsSelf,
                          configureIsSelf
                              ? this._collectOwnedLoadouts(configureFights).map((entry) => entry.dto)
                              : null,
                          { equipmentOnly: true }
                      )
                    : null;
                const talismans = selectedDimensions.has('talisman')
                    ? this._talismanRows(
                          {
                              fights: configureFights,
                              gameData,
                              crates,
                              hours,
                              precision,
                              communityBuffs,
                              labyrinthCombatBuffs,
                              isSelf: configureIsSelf,
                              // One build, so a row can name the slot
                              pool: false,
                          },
                          isCurrent
                      )
                    : null;
                const analysisResult = await runLabyrinthUpgradeAnalysis(
                    {
                        playerDTOs,
                        playerIndex,
                        selfHrid,
                        monsterHrid,
                        roomLevel,
                        crates,
                        hours,
                        precision,
                        communityBuffs,
                        labyrinthCombatBuffs,
                        upgradeMode: plan.upgradeMode,
                        abilityLevelType,
                        abilityTargetLevel,
                        ...stepOptions,
                        combatLevelTargets,
                        abilityTargets,
                        auraSwapsOnly: this._getAuraSwapsOnly(),
                        // The single-fight analysis takes one mode, and ranks
                        // anything else it is handed beside whatever that mode
                        // generated — which is how a multi-set selection lands in
                        // one table, against one baseline, at one shared seed
                        houseTargetLevel,
                        houseTargets,
                        guildShrineTargetLevel,
                        guildShrineTargets,
                        guildShrineCapToGuild,
                        tokenLevels,
                        // The second ranking pass, and the two numbers it needs:
                        // the window the level search runs over (the character's
                        // own level) and this tab's fight cap, so a search probe is
                        // bounded by the same Max fights every other sim here is.
                        rankByRoomLevels: this._getRankByRoomLevels(),
                        referenceLevel: this._simmedCombatLevel(playerDTOs[playerIndex], crates),
                        maxTrials: upgradeUncapped ? undefined : upgradeMaxFights,
                        prepareCandidates: talismans?.prepare,
                        extraCandidates: [
                            ...this._extraDimensionCandidates(plan.extraModes, playerDTOs[playerIndex], gameData, {
                                abilityTargetLevel,
                                abilityLevelType,
                                ...stepOptions,
                                combatLevelTargets,
                                abilityTargets,
                                auraSwapsOnly: this._getAuraSwapsOnly(),
                                houseTargetLevel,
                                houseTargets,
                                guildShrineTargetLevel,
                                guildShrineTargets,
                                guildShrineCapToGuild,
                                communityBuffs,
                                communityBuffTargetLevel: this._getCommunityTargetLevel(),
                                // The rule `runLabyrinthUpgradeAnalysis` reads `isSelf` by
                                isSelf: selfHrid != null && playerDTOs[playerIndex]?.hrid === selfHrid,
                            }),
                            // Last, so a queued item replaces a generated row for the same change
                            ...(queued?.candidates || []),
                        ],
                    },
                    ({ current, total, description }) => {
                        if (this._upgradeAborted) return;
                        const fill = this.panel.querySelector('#mwi-labsim-upgrade-progress-fill');
                        const text = this.panel.querySelector('#mwi-labsim-upgrade-progress-text');
                        const { text: remaining } = eta.update(total > 0 ? current / total : 0);
                        if (fill) fill.style.width = `${Math.round((current / total) * 100)}%`;
                        if (text) {
                            text.textContent =
                                `${current} / ${total}` + (remaining ? ` · ${remaining}` : '') + `: ${description}`;
                        }
                    },
                    { abortSignal: () => this._upgradeAborted }
                );

                // A run torn down mid-analysis draws and saves nothing: its result may be a stopped partial one,
                // and the panel and remembered set now belong to whoever the panel was rebuilt for
                if (!isCurrent()) return;
                // A fresh run supersedes any restored set — drop the "from a previous
                // run" note before drawing, and remember the new results (opt-in).
                this._restoredUpgradeAt = null;
                this._restoredUpgradeMeta = null;
                // Travels with the results rather than being read at draw time: a
                // restored set was measured against whatever floor was set then
                if (analysisResult && talismans?.note) analysisResult.talismanNote = talismans.note;
                if (analysisResult?.roomLevels) analysisResult.roomLevels.targetFloor = this._getTargetFloor();
                this._renderUpgradeResults(analysisResult, resultsEl);
                drewRows = Boolean(analysisResult?.results?.length);
                tableDone = !this._upgradeAborted;
                singleAnalysis = analysisResult;
                if (this._upgradeAborted && drewRows) {
                    const count = analysisResult.results.length;
                    this._setStatus(
                        `Upgrade analysis stopped: ${count} upgrade${count === 1 ? '' : 's'} analyzed before Stop.`
                    );
                }
                if (queued && !analysisResult?.results?.length) {
                    const note = this._describeQueuedRun(queued, analysisResult, gameData);
                    if (note.trailer)
                        this._setStatus(
                            `${this.panel.querySelector('#mwi-labsim-status')?.textContent || 'No upgrade candidates found.'} ${note.trailer}`
                        );
                } else if (queued) {
                    const note = this._describeQueuedRun(queued, analysisResult, gameData);
                    this._setStatus(
                        `Upgrade analysis ${this._upgradeAborted ? 'stopped' : 'complete'}: ${analysisResult.results.length} upgrades` +
                            (note.included
                                ? `, including ${note.included} queued swap${note.included === 1 ? '' : 's'}`
                                : '') +
                            '.' +
                            (note.trailer ? ` ${note.trailer}` : '')
                    );
                }
                const leftOut =
                    describeInertSkips(analysisResult?.skippedInert) +
                    (analysisResult?.unlearnableNote ? ` ${analysisResult.unlearnableNote}` : '') +
                    (analysisResult?.unappliedNote ? ` ${analysisResult.unappliedNote}` : '');
                if (leftOut) {
                    this._setStatus(`${this.panel.querySelector('#mwi-labsim-status')?.textContent || ''}${leftOut}`);
                }
                // The remembered set is per character and has no undo: writing this
                // run under the character who arrived mid-analysis would delete the
                // analysis they were keeping
                // Not a stopped run's partial rows: they would replace a complete remembered run
                // Written when the run ends, and only if Stop was not pressed in any pass (an order pass that follows
                // hands this table back with its section)
                if (analysisResult?.results?.length && !plan.includeAbilityOrder) {
                    pendingSave = { analysis: analysisResult };
                }
            }
            if (plan.includeAbilityOrder && startToken === this._runStartToken && !this._upgradeAborted) {
                // The Configure fight: the edited player at the resolved room level, as the single-fight
                // analysis takes it
                const dto = playerDTOs[playerIndex];
                const isSelf = selfHrid != null && dto.hrid === selfHrid;
                const monster = getLabyrinthMonsters().find((entry) => entry.hrid === monsterHrid);
                const orderFights = [
                    {
                        monsterHrid,
                        monsterName: monster?.name || monsterHrid.split('/').pop().replace(/_/g, ' '),
                        roomLevel,
                        dto,
                        loadoutName: 'Configure fight',
                    },
                ];
                pendingSave = await this._runUpgradeAbilityOrder({
                    fights: orderFights,
                    isSelf,
                    claimLoadouts: isSelf ? this._collectOwnedLoadouts(orderFights) : undefined,
                    gameData,
                    crates,
                    hours,
                    precision,
                    communityBuffs,
                    labyrinthCombatBuffs,
                    startToken,
                    ownerId,
                    orderOnly: plan.orderOnly,
                    savedAnalysis: singleAnalysis,
                });
            }
            await this._autoVerifyCloseCalls({ startToken, ownerId });
            if (isCurrent()) this._commitUpgradeSave(pendingSave, ownerId);
        } catch (error) {
            if (error.message === 'Cancelled' || error.message === 'Aborted') {
                ending = 'stopped';
            } else {
                ending = 'failed';
                if (isCurrent()) {
                    console.error('[LabSimUI] Upgrade analysis failed:', error);
                    this._setStatus('Upgrade analysis failed: ' + error.message);
                }
            }
        } finally {
            progressEl.style.display = 'none';
            runBtn.style.display = '';
            stopBtn.style.display = 'none';
            if (endedWithoutRows()) putBack(ending === 'failed' || ending === 'refused');
            release();
        }
    }

    /**
     * What the Upgrade tab shows right now, kept by reference so a run that is stopped or fails before it draws
     * a row can put it back: the table's own redraw (all-fights or single-fight), the Ability order section, the
     * remembered-run markers, the verify verdicts and the footer line. Nothing is read from or written to storage.
     * @param {HTMLElement} resultsEl - The Upgrade results container
     * @param {boolean} runStarted - `_upgradeRunStarted` as the run found it
     * @returns {Object|null} The view, or null when there is nothing on screen to put back
     * @private
     */
    _captureUpgradeView(resultsEl, runStarted) {
        let area = null;
        for (const [key, entry] of this._viewRedraws) {
            if ((key === 'combat' || key === 'single') && entry.container === resultsEl && this._isAreaLive(entry)) {
                area = { key, redraw: entry.redraw, allFights: key === 'combat' ? this._allFightsResult : null };
            }
        }
        const section = this._upgradeOrderSection;
        if (!area && !section) return null;
        return {
            area,
            section,
            restoredAt: this._restoredUpgradeAt,
            restoredMeta: this._restoredUpgradeMeta,
            houseScanNote: this._houseScanNote,
            runStarted,
            verify: { all: this._verify.all, order: this._verify.order, notes: { ...this._verify.notes } },
            verifyLive: { all: this._verifyLive.all, order: this._verifyLive.order },
            status: this.panel?.querySelector('#mwi-labsim-status')?.textContent ?? '',
        };
    }

    /**
     * Put back the view a run found, when the run drew nothing: stopped, failed or refused before its first row.
     * The same objects, redrawn from memory, so the remembered record on disk is exactly what it was. Not put
     * back when something has drawn since (rows in the container, an Ability order section) or the all-fights
     * result is no longer the one captured. The stale-build banner is worked out afresh by the redraw.
     * @param {Object} prev - From `_captureUpgradeView`
     * @param {HTMLElement} resultsEl - The Upgrade results container
     * @param {{keepStatus?: boolean}} [options] - `keepStatus`: leave the footer line the run set (a failure or a
     *   refusal says why nothing ran); a Stop restores the footer it found and says the run was cancelled
     * @returns {boolean} Whether the view was put back
     * @private
     */
    _putBackUpgradeView(prev, resultsEl, { keepStatus = false } = {}) {
        if (!this.panel || !resultsEl?.isConnected) return false;
        if (this._upgradeOrderSection || this._hasDrawnResults(resultsEl)) return false;
        if (prev.area?.key === 'combat' && this._allFightsResult !== prev.area.allFights) return false;
        this._restoredUpgradeAt = prev.restoredAt;
        this._restoredUpgradeMeta = prev.restoredMeta;
        this._houseScanNote = prev.houseScanNote;
        // The panel is back to what it showed before this run, so a pull or a Clear treats it as it did then: a
        // remembered table's Clear works again, and a pull may still replace a table that is itself remembered
        this._upgradeRunStarted = prev.runStarted;
        // The run's own clearing dropped the verdicts and their live analysis; they belong to what is back, and
        // the redraws below read them while drawing
        this._verify.all = prev.verify.all;
        this._verify.order = prev.verify.order;
        this._verify.notes = { ...prev.verify.notes };
        this._verifyLive.all = prev.verifyLive.all;
        this._verifyLive.order = prev.verifyLive.order;
        if (prev.area) prev.area.redraw();
        else resultsEl.innerHTML = '';
        this._upgradeOrderSection = prev.section;
        this._drawUpgradeAbilityOrder();
        // The restored footer, plus the word that the run was stopped
        // Once however many Stops in a row: a footer put back by an earlier Stop already ends with it
        const cancelled = 'Upgrade analysis cancelled.';
        if (!keepStatus)
            this._setStatus(prev.status.endsWith(cancelled) ? prev.status : `${prev.status} ${cancelled}`.trim());
        return true;
    }

    /**
     * The candidates for every checked set the single-fight analysis is not
     * generating itself.
     *
     * `runLabyrinthUpgradeAnalysis` takes one mode and generates from it, then
     * ranks any `extraCandidates` beside the result. Generating the rest here
     * with the same exported generator keeps a multi-set selection to a single
     * analysis — one baseline sim, one shared random seed, one ranked table —
     * rather than one run per checked box with a separate baseline each.
     *
     * @param {string[]} modes - Sets the analysis's own mode does not cover
     * @param {Object} playerDTO - The loadout being analyzed
     * @param {Object} gameData - From `buildGameDataPayload`
     * @param {Object} options - `{ abilityTargetLevel, abilityLevelType, combatLevelTargets, abilityTargets,
     *   auraSwapsOnly, houseTargetLevel, houseTargets, guildShrineTargetLevel, guildShrineTargets,
     *   guildShrineCapToGuild, isSelf, abilitySteps, enhancementSteps, enhancementStepKind, combatLevelType,
     *   combatLevelBoost, combatLevelSteps, houseSteps, guildShrineSteps }` (the Steps boxes, from
     *   `_readUpgradeSteps`; each defaults to the single candidate a set always offered)
     * @returns {Array<Object>} Candidates, deduplicated by the analysis itself
     * @private
     */
    _extraDimensionCandidates(modes, playerDTO, gameData, options = {}) {
        if (!modes?.length || !playerDTO || !gameData) return [];
        const {
            abilityTargetLevel,
            abilityLevelType,
            combatLevelTargets,
            abilityTargets,
            auraSwapsOnly = false,
            houseTargetLevel = 0,
            houseTargets = null,
            guildShrineTargetLevel = 0,
            guildShrineTargets = null,
            guildShrineCapToGuild = false,
            communityBuffs = null,
            communityBuffTargetLevel = 0,
            isSelf = true,
            abilitySteps = 1,
            enhancementSteps = 1,
            enhancementStepKind = 'breakpoints',
            combatLevelType = 'increment',
            combatLevelBoost,
            combatLevelSteps = 1,
            houseSteps = 1,
            guildShrineSteps = 1,
        } = options;
        try {
            return modes.flatMap((mode) =>
                generateCandidates(
                    playerDTO,
                    gameData,
                    mode,
                    abilityTargetLevel,
                    abilityLevelType,
                    false,
                    combatLevelTargets,
                    abilityTargets,
                    houseTargetLevel,
                    houseTargets,
                    communityBuffs,
                    guildShrineTargetLevel,
                    {
                        auraSwapsOnly,
                        houseWinRateOnly: true,
                        communityBuffTargetLevel,
                        guildShrineTargets,
                        guildShrineCapToGuild,
                        // As the analysis's own mode is generated: a party member's swaps are not levelled from
                        // the live character's ability books
                        isSelf,
                        abilitySteps,
                        enhancementSteps,
                        enhancementStepKind,
                        combatLevelType,
                        combatLevelBoost,
                        combatLevelSteps,
                        houseSteps,
                        guildShrineSteps,
                    }
                )
            );
        } catch (error) {
            console.error('[LabSimUI] Failed to generate candidates for', modes, error);
            return [];
        }
    }

    /**
     * The room level the Configure-fight analysis should run at.
     *
     * Everything but Sim max is already known and costs nothing to look up. Sim
     * max is a binary search over simulations, so it is run here — once per
     * monster per panel session, on the way into the analysis, with its progress
     * on the analysis's own bar. Doing it here rather than making the player run
     * Find Max first is the point of offering it as a default at all.
     *
     * A search that clears nothing leaves the source with no level, and the
     * resolver falls through to the skip level and then to the Configure box
     * rather than analysing a room that does not exist.
     *
     * @param {Object} params - `{ monsterHrid, gameData, playerDTOs, playerIndex,
     *   crates, hours, communityBuffs, labyrinthCombatBuffs }`
     * @returns {Promise<number>} Room level, 0 when nothing resolves
     * @private
     */
    async _resolveUpgradeRoomLevel({
        monsterHrid,
        gameData,
        playerDTOs,
        playerIndex,
        crates,
        hours,
        communityBuffs,
        labyrinthCombatBuffs,
    }) {
        if (this._getLevelSource() === 'sim_max' && monsterHrid && !this._maxLevelFor(monsterHrid)) {
            const signature = this._editorEditSignature();
            try {
                const text = this.panel?.querySelector('#mwi-labsim-upgrade-progress-text');
                const fill = this.panel?.querySelector('#mwi-labsim-upgrade-progress-fill');
                if (text) text.textContent = 'Finding the highest level this loadout clears…';

                const maxResult = await findMaxLabyrinthLevel(
                    {
                        gameData,
                        playerDTOs: [playerDTOs[playerIndex]],
                        zoneHrid: getCombatZones()[0]?.hrid || '/actions/combat/fly',
                        monsterHrid,
                        crates,
                        simHours: hours,
                        communityBuffs,
                        labyrinthCombatBuffs,
                        threshold: defaultThreshold(),
                        referenceLevel: this._simmedCombatLevel(playerDTOs[playerIndex], crates),
                    },
                    (progress) => {
                        // Stop cannot cut the search short — it has no abort of
                        // its own — but the flag is honoured the moment it ends
                        if (this._upgradeAborted) return;
                        if (fill) fill.style.width = `${Math.round((progress.step / progress.totalSteps) * 100)}%`;
                        if (text) {
                            text.textContent =
                                `Find Max: level ${progress.level} — ${(progress.winRate * 100).toFixed(0)}% ` +
                                `(step ${progress.step}/${progress.totalSteps})`;
                        }
                    }
                );

                if (maxResult) this._storeMaxLevel(monsterHrid, maxResult.cleared ? maxResult.maxLevel : 0, signature);
                this._refreshLevelSourceReadout();
                // The build on screen changed during the search: the analysis goes on with the build it started with
                if (maxResult?.cleared && signature !== this._editorEditSignature()) return maxResult.maxLevel;
            } catch (error) {
                if (error?.message !== 'Cancelled') {
                    console.error('[LabSimUI] Find Max for the upgrade level failed:', error);
                }
            }
        }

        return this._resolveTargetLevel(monsterHrid).level;
    }

    /**
     * What to say about house rooms when the set came back empty.
     *
     * House candidates ride along inside the shared analyses now — the applier
     * they build each candidate's character with has a branch for a room level,
     * so a room goes in the same table, against the same baseline, on the same
     * seed as every other row. What no table can say for itself is *why* it has
     * no house rows in it: every combat room already at the cap is a different
     * answer from a game with no combat-relevant rooms in it, and neither of
     * them reads as "nothing worth buying".
     *
     * Costs nothing to ask — it is a scan of the room map, not a simulation.
     *
     * @param {Object} playerDTO - The character being analyzed
     * @param {Object} gameData - From `buildGameDataPayload`
     * @returns {string} A phrase for the status line, empty when rooms were found
     * @private
     */
    _describeHouseScan(playerDTO, gameData) {
        try {
            if (!playerDTO || !gameData) return '';
            if (generateHouseCandidates(playerDTO, gameData, 0, null, HOUSE_WIN_RATE_ONLY).length) return '';
            const scan = describeHouseScan(playerDTO, gameData, HOUSE_WIN_RATE_ONLY);
            return scan.combatRelevant
                ? `all ${scan.combatRelevant} combat house rooms are already maxed`
                : 'no house rooms whose buffs can move a win rate';
        } catch (error) {
            console.error('[LabSimUI] House room scan failed:', error);
            return '';
        }
    }

    /**
     * Build the per-room target inputs, prefilled from the uniform Lv box.
     *
     * Only the rooms this tab can rank: the labyrinth reads one number off a
     * simulation and a room that cannot move it has no target worth setting.
     * Levels come from the edited loadout where there is one, so a room raised
     * in the Player Setup editor is offered from where the editor put it.
     * @private
     */
    _buildLabHouseTargets() {
        const grid = this.panel?.querySelector('#mwi-labsim-house-targets');
        if (!grid) return;

        const gameData = buildGameDataPayload();
        const roomMap = gameData?.houseRoomDetailMap || {};
        const playerIndex = parseInt(this.panel.querySelector('#mwi-labsim-upgrade-player')?.value) || 0;
        const editedDTOs = this._editor?.getEditedDTOs();
        const dto = editedDTOs ? Object.values(editedDTOs)[playerIndex] : null;
        const uniform = Math.min(maxHouseRoomLevel(), Math.max(0, parseInt(this._getHouseTargetLevelInput()) || 0));

        const rooms = Object.entries(roomMap)
            .filter(([, detail]) => houseRoomMovesWinRate(detail))
            .map(([hrid, detail]) => ({
                hrid,
                name: detail.name || hrid.split('/').pop().replace(/_/g, ' '),
                level: Math.max(0, Math.floor(Number(dto?.houseRooms?.[hrid]) || 0)),
            }))
            .sort((a, b) => a.name.localeCompare(b.name));

        if (!rooms.length) {
            grid.innerHTML =
                '<span style="color:' +
                GAME_COLORS.textDim +
                '; font-size:11px;">No house room in this game data carries a buff that could ' +
                'move a labyrinth win rate.</span>';
            return;
        }

        grid.innerHTML =
            '<span style="color:' +
            GAME_COLORS.textDim +
            '; font-size:11px; flex-basis:100%;"><b>House</b> target levels (blank or ≤ ' +
            'current level skips the room; used instead of the Lv box while open):</span>' +
            rooms
                .map(
                    (room) => `
                <span style="display:inline-flex; align-items:center; gap:4px;">
                    <label style="color:#888; font-size:11px;">${simEntityLabelHtml(room.hrid, room.name)} (${room.level})</label>
                    <input type="number" min="1" max="${maxHouseRoomLevel()}" data-lab-house-target="${room.hrid}"
                        value="${room.level >= maxHouseRoomLevel() ? '' : Math.min(maxHouseRoomLevel(), Math.max(uniform, room.level + 1))}"
                        ${room.level >= maxHouseRoomLevel() ? 'disabled title="Already at max level"' : ''} style="
                        width:48px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                        border-radius:3px; padding:2px 4px; font-size:11px; text-align:center;">
                </span>`
                )
                .join('');
    }

    /**
     * Build the per-shrine target inputs, prefilled from the uniform Lv box.
     *
     * The House grid's arrangement, for the same reason it exists there: one Lv
     * box across the board asks every shrine for the same absolute level, and
     * shrines are not at the same level as each other — a single 6 was a no-op
     * for everything already past 6 and a five-level purchase for everything
     * below it, in one undifferentiated row set.
     *
     * Combat shrines only, matching what `generateGuildShrineCandidates` is
     * asked for here: this tab ranks win rate, and a skilling shrine has no
     * column it could move.
     * @private
     */
    _buildLabShrineTargets() {
        const grid = this.panel?.querySelector('#mwi-labsim-shrine-targets');
        if (!grid) return;

        const detailMap = getGuildBuffDetailMap();
        const playerIndex = parseInt(this.panel.querySelector('#mwi-labsim-upgrade-player')?.value) || 0;
        const editedDTOs = this._editor?.getEditedDTOs();
        const dto = editedDTOs ? Object.values(editedDTOs)[playerIndex] : null;
        const uniform = Math.min(getGuildShrineMaxLevel(), Math.max(0, this._getShrineTargetLevel()));

        const shrines = Object.entries(detailMap)
            .filter(([, detail]) => Boolean(detail?.isCombat))
            .map(([buffHrid, detail]) => ({
                buffHrid,
                shrineHrid: detail.shrineHrid,
                name: shrineDisplayName(detail.shrineHrid || buffHrid),
                level: Math.max(0, Math.floor(Number(dto?.guildShrineLevels?.[buffHrid]) || 0)),
                maxLevel: Math.min(getGuildShrineMaxLevel(), guildBuffMaxLevel(detail) || getGuildShrineMaxLevel()),
            }))
            .sort((a, b) => a.name.localeCompare(b.name));

        if (!shrines.length) {
            grid.innerHTML =
                '<span style="color:' +
                GAME_COLORS.textDim +
                '; font-size:11px;">No combat guild shrine reached the client — join a ' +
                'guild, or open the shrine screen once, so the levels are known.</span>';
            return;
        }

        grid.innerHTML =
            '<span style="color:' +
            GAME_COLORS.textDim +
            '; font-size:11px; flex-basis:100%;"><b>Guild Shrine</b> target levels (blank ' +
            'evaluates one level up; <b>0 skips the shrine</b>, as does a level at or below the current one; ' +
            'used instead of the Lv box while open):</span>' +
            shrines
                .map(
                    (shrine) => `
                <span style="display:inline-flex; align-items:center; gap:4px;">
                    <label style="color:#888; font-size:11px;">${simEntityLabelHtml(shrine.shrineHrid, shrine.name)} (${shrine.level})</label>
                    <input type="number" min="0" max="${shrine.maxLevel}" data-lab-shrine-target="${shrine.buffHrid}"
                        value="${
                            shrine.level >= shrine.maxLevel
                                ? ''
                                : Math.min(shrine.maxLevel, Math.max(uniform, shrine.level + 1))
                        }"
                        ${shrine.level >= shrine.maxLevel ? 'disabled title="Already at max level"' : ''} style="
                        width:48px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                        border-radius:3px; padding:2px 4px; font-size:11px; text-align:center;">
                </span>`
                )
                .join('');
    }

    /**
     * Per-shrine target levels, or null when the grid is closed.
     *
     * Three readings, the same contract the combat sim's grid sends and
     * `generateGuildShrineCandidates` reads off `perBuffTargets`: a level buys
     * up to it, an explicit **0 drops that shrine** from the run, and a blank
     * box sends -1 for "one level up". This grid used to emit positives only
     * and leave a blank box out of the map, which the advisor reads as a skip —
     * so two grids in the same panel family disagreed about what an empty box
     * meant, and clearing one here quietly dropped the shrine instead of
     * stepping it once.
     *
     * A box disabled because the buff is already maxed is left out of the map
     * entirely, which the advisor also reads as a skip.
     *
     * @returns {Object|null} buffHrid → target level
     * @private
     */
    _getShrineTargets() {
        const grid = this.panel?.querySelector('#mwi-labsim-shrine-targets');
        if (!grid || grid.style.display === 'none') return null;
        const targets = {};
        grid.querySelectorAll('[data-lab-shrine-target]').forEach((input) => {
            if (input.disabled) return;
            const value = parseInt(input.value, 10);
            if (!Number.isFinite(value)) {
                targets[input.dataset.labShrineTarget] = -1;
            } else if (value <= 0) {
                targets[input.dataset.labShrineTarget] = 0;
            } else {
                targets[input.dataset.labShrineTarget] = Math.min(getGuildShrineMaxLevel(), value);
            }
        });
        return Object.keys(targets).length > 0 ? targets : null;
    }

    /**
     * Whether Analyze Upgrades follows its clear-rate pass with the room-level search.
     * @returns {boolean}
     * @private
     */
    _getSkillingRoomLevelsOn() {
        return Boolean(this.panel?.querySelector('#mwi-labsim-skilling-room-levels')?.checked);
    }

    /**
     * The average clear rate the room-level search and the planner aim at, 0-1.
     * An empty or nonsense box falls back to the shared Target Win % setting.
     * @returns {number}
     * @private
     */
    _getSkillingTargetClear() {
        const typed = parseInt(this.panel?.querySelector('#mwi-labsim-skilling-target-clear')?.value, 10);
        const fallback = Math.floor(Number(config.getSettingValue('labyrinthRecommendTargetRate', 70)) || 70);
        return Math.min(100, Math.max(1, Number.isFinite(typed) ? typed : fallback)) / 100;
    }

    /**
     * The floor the Skilling tab is aiming at, 0 when none is set.
     * @returns {number}
     * @private
     */
    _getSkillingTargetFloor() {
        return Math.max(0, parseInt(this.panel?.querySelector('#mwi-labsim-skilling-target-floor')?.value, 10) || 0);
    }

    /**
     * A goal input changed: remember it, and bring a table already on screen in
     * line with it. The Floor marks are re-drawn against the new floor. The level
     * figures were measured against the old Target clear %, so a different one
     * flags them stale rather than leaving a summary that quotes a bar no longer
     * in the box.
     * @private
     */
    _onSkillingGoalInputsChanged() {
        void this._saveSkillingGoalInputs();
        const context = this._skillingAnalysis;
        const roomLevels = context?.analysisResult?.roomLevels;
        const resultsEl = this.panel?.querySelector('#mwi-labsim-skilling-results');
        if (!roomLevels || !resultsEl || this._skillingRunning) return;
        roomLevels.targetFloor = this._getSkillingTargetFloor();
        roomLevels.stale = Math.abs((roomLevels.threshold || 0) - this._getSkillingTargetClear()) > 1e-9;
        this._renderSkillingUpgradeResults(context.analysisResult, resultsEl);
    }

    /** @private */
    async _saveSkillingGoalInputs() {
        try {
            // Issued together for the same reason the Upgrade tab's are: a
            // character switch landing between awaited writes would split one
            // selection across two characters. Only the changed one is written, so a
            // pulled value of the others is not put back (see `_writeScopedIfChanged`)
            const values = this._skillingGoalValues();
            await Promise.all([
                this._writeScopedIfChanged(SKILLING_ROOM_LEVELS_KEY, values[SKILLING_ROOM_LEVELS_KEY]),
                this._writeScopedIfChanged(SKILLING_TARGET_CLEAR_KEY, values[SKILLING_TARGET_CLEAR_KEY]),
                this._writeScopedIfChanged(SKILLING_TARGET_FLOOR_KEY, values[SKILLING_TARGET_FLOOR_KEY]),
            ]);
        } catch (error) {
            console.error('[LabSimUI] Failed to save skilling goal inputs:', error);
        }
    }

    /**
     * What the Skilling tab's goal inputs hold, by the unscoped key each is saved under.
     * @returns {Record<string, *>}
     * @private
     */
    _skillingGoalValues() {
        return {
            [SKILLING_ROOM_LEVELS_KEY]: this._getSkillingRoomLevelsOn(),
            [SKILLING_TARGET_CLEAR_KEY]: Math.round(this._getSkillingTargetClear() * 100),
            [SKILLING_TARGET_FLOOR_KEY]: this._getSkillingTargetFloor(),
        };
    }

    /**
     * Put the remembered Room levels / Target clear / Floor back, once per
     * character. A plain latch would keep the first character's goals for the
     * life of the page.
     * @private
     */
    async _restoreSkillingGoalInputs() {
        const key = characterKey(SKILLING_ROOM_LEVELS_KEY);
        if (this._skillingGoalKey === key) return;
        this._skillingGoalKey = key;
        const keys = Object.fromEntries(
            [SKILLING_ROOM_LEVELS_KEY, SKILLING_TARGET_CLEAR_KEY, SKILLING_TARGET_FLOOR_KEY].map((base) => [
                base,
                characterKey(base),
            ])
        );
        let saved;
        try {
            const reads = await Promise.all(
                [SKILLING_ROOM_LEVELS_KEY, SKILLING_TARGET_CLEAR_KEY, SKILLING_TARGET_FLOOR_KEY].map((base) =>
                    readScopedChecked(base, 'settings')
                )
            );
            // A read that failed is not a record that is absent: nothing is noted as stored, so nothing is
            // written over it, and the next showing of the tab reads again
            if (reads.some((read) => !read.ok)) throw new Error('unreadable');
            saved = [reads[0].value ?? false, reads[1].value, reads[2].value ?? 0];
        } catch (error) {
            console.error('[LabSimUI] Failed to restore skilling goal inputs:', error);
            if (this._skillingGoalKey === key) this._skillingGoalKey = null;
            return;
        }
        // A switch during the read means the arriving character's own restore is
        // the one that counts
        if (!this.panel || this._skillingGoalKey !== key) return;
        const [roomLevelsOn, targetClear, targetFloor] = saved;
        const roomLevelsBox = this.panel.querySelector('#mwi-labsim-skilling-room-levels');
        if (roomLevelsBox) roomLevelsBox.checked = Boolean(roomLevelsOn);
        const clearBox = this.panel.querySelector('#mwi-labsim-skilling-target-clear');
        const clear = Math.floor(Number(targetClear));
        if (clearBox && clear >= 1 && clear <= 100) clearBox.value = String(clear);
        const floorBox = this.panel.querySelector('#mwi-labsim-skilling-target-floor');
        const floor = Math.max(0, Math.floor(Number(targetFloor) || 0));
        if (floorBox) floorBox.value = floor ? String(floor) : '';
        // What this restore read and applied is noted as stored (see `_rememberRestored`). A missing or
        // out-of-range clear % leaves the box on what it shows, which is then what the key reads as
        const clearApplied = clear >= 1 && clear <= 100;
        this._rememberRestored(
            {
                [SKILLING_ROOM_LEVELS_KEY]: Boolean(roomLevelsOn),
                [SKILLING_TARGET_CLEAR_KEY]: clearApplied
                    ? clear
                    : this._skillingGoalValues()[SKILLING_TARGET_CLEAR_KEY],
                [SKILLING_TARGET_FLOOR_KEY]: floor,
            },
            keys
        );
    }

    /**
     * Everything a re-sim of the last analysis needs, gathered once so the
     * room-level search, the planner and Sim together all measure the same
     * thing the table did.
     * @private
     */
    _buildSkillingContext({
        dto,
        roomLevel,
        crateHrids,
        skillEquipmentMap,
        targetSkill,
        gameData,
        analysisResult,
        isSelf = false,
    }) {
        return {
            analysisResult,
            // Whether the live inventory says how many copies of a replaced piece there are to sell
            isSelf,
            roomLevel,
            targetSkill,
            gameData,
            baseSetup: { dto, skillEquipmentMap },
            evaluate: createSkillingEvaluator({
                computeRates: computeSkillingClearRatesFromEditor,
                gameData,
                crateHrids,
                targetSkill,
            }),
            skills: includedSkills({ roomLevel, targetSkill, allSkills: SKILLING_SKILL_HRIDS }),
        };
    }

    /**
     * Measure the shortlist's room levels and attach the summary to the analysis.
     * @param {Object} context - From `_buildSkillingContext`
     * @param {Function} onProgress - `({ current, total, description })`
     * @private
     */
    async _measureSkillingRoomLevels(context, onProgress, isAborted = () => this._skillingAborted) {
        const threshold = this._getSkillingTargetClear();
        const abortSignal = isAborted;
        const measure = createRowLevelMeasure({
            baseSetup: context.baseSetup,
            evaluate: context.evaluate,
            skills: context.skills,
            allSkills: SKILLING_SKILL_HRIDS,
            threshold,
            targetSkill: context.targetSkill,
            abortSignal,
        });
        const summary = await measureRoomLevelGains(context.analysisResult.results, {
            measure,
            select: shortlistSkillingForRoomLevels,
            shortlistSize: ROOM_LEVEL_SHORTLIST_SIZE,
            abortSignal,
            onProgress,
        });
        summary.threshold = threshold;
        summary.targetFloor = this._getSkillingTargetFloor();
        context.analysisResult.roomLevels = summary;
    }

    /**
     * A row ticked or unticked for Sim together.
     * @param {number} index - Index into the analysis's results
     * @param {boolean} checked
     * @private
     */
    _toggleSkillingPick(index, checked) {
        this._skillingChecked = this._skillingChecked.filter((i) => i !== index);
        if (checked) this._skillingChecked.push(index);
        this._updateSkillingCheckedCount();
    }

    /** @private */
    _updateSkillingCheckedCount() {
        const el = this.panel?.querySelector('#mwi-labsim-skilling-checked-count');
        if (!el) return;
        const n = this._skillingChecked.length;
        el.textContent = n ? `${n} checked` : '';
    }

    /**
     * Run a task on the Skilling tab's progress bar and Stop button, the way
     * Analyze Upgrades does.
     * @param {function(function({current: number, total: number, description: string}): void): Promise<void>} task
     * @private
     */
    async _runSkillingTask(task) {
        if (this._skillingRunning || this._upgradeRunning || this._runStarting || this.isRunning) return;
        if (this._forecastBlocks()) return;
        const panel = this.panel;
        const progressEl = panel.querySelector('#mwi-labsim-skilling-progress');
        const hidden = ['calc', 'upgrade'].map((id) => panel.querySelector(`#mwi-labsim-skilling-${id}`));
        const busy = ['plan', 'combine'].map((id) => panel.querySelector(`#mwi-labsim-skilling-${id}`));
        const stopBtn = panel.querySelector('#mwi-labsim-skilling-stop');
        progressEl.style.display = 'block';
        for (const button of hidden) button.style.display = 'none';
        for (const button of busy) button.disabled = true;
        stopBtn.style.display = 'inline-block';
        this._skillingAborted = false;
        this._skillingRunning = true;
        const runToken = ++this._runStartToken;
        // Stopped by the Stop button, or stale: a teardown bumps the token even when
        // the same character's panel is rebuilt, and a new task resets the flag
        const isAborted = () => this._skillingAborted || runToken !== this._runStartToken;
        const eta = createEtaTracker();
        try {
            await task(({ current, total, description, fraction }) => {
                if (isAborted() || !this.panel) return;
                const fill = this.panel.querySelector('#mwi-labsim-skilling-progress-fill');
                const text = this.panel.querySelector('#mwi-labsim-skilling-progress-text');
                if (typeof fraction === 'number') {
                    // A task that knows its whole-run progress (the plan): the bar follows it, and no ETA is
                    // shown because its total is not known ahead
                    if (fill) fill.style.width = `${Math.round(fraction * 100)}%`;
                    if (text) text.textContent = description;
                    return;
                }
                const { text: remaining } = eta.update(total > 0 ? current / total : 0);
                if (fill) fill.style.width = `${total > 0 ? Math.round((current / total) * 100) : 100}%`;
                if (text)
                    text.textContent =
                        `${current} / ${total}` + (remaining ? ` · ${remaining}` : '') + `: ${description}`;
            }, isAborted);
        } catch (error) {
            console.error('[LabSimUI] Skilling task failed:', error);
            if (runToken === this._runStartToken) this._setStatus('Skilling task failed: ' + error.message);
        } finally {
            if (runToken === this._runStartToken) this._skillingRunning = false;
            progressEl.style.display = 'none';
            for (const button of hidden) button.style.display = '';
            for (const button of busy) button.disabled = false;
            stopBtn.style.display = 'none';
        }
    }

    /**
     * Plan to goal: the cheapest sequence of the analyzed upgrades that reaches
     * the Target clear % (at the Floor's exit room when a floor is set).
     * @private
     */
    async _onSkillingPlan() {
        const context = this._skillingAnalysis;
        if (!context) {
            this._setStatus('Run Analyze Upgrades first: the plan chooses among its upgrades.');
            return;
        }
        const goalEl = this.panel.querySelector('#mwi-labsim-skilling-goal-results');
        const floor = this._getSkillingTargetFloor();
        const goalRate = this._getSkillingTargetClear();
        const goalLevel = floor > 0 ? goalLevelForFloor(floor) : 0;
        const showLevels = this._getSkillingRoomLevelsOn();
        const barText = `${Math.round(goalRate * 100)}% average clear`;
        const goalText =
            floor > 0
                ? `${barText} at floor ${floor}'s exit room (level ${goalLevel})`
                : `${barText} at the analyzed room level`;

        let plan = null;
        await this._runSkillingTask(async (onProgress, isAborted) => {
            const abortSignal = isAborted;
            plan = await planSkillingGoal({
                baseSetup: context.baseSetup,
                rows: context.analysisResult.results,
                evaluate: context.evaluate,
                goalRoomLevel:
                    floor > 0 ? uniformRoomLevels(goalLevel, context.skills, SKILLING_SKILL_HRIDS) : context.roomLevel,
                goalRate,
                targetSkill: context.targetSkill,
                inventory: context.isSelf ? dataManager.getInventory() : null,
                abortSignal,
                onProgress,
                measureMax: showLevels
                    ? createSetupLevelSearch({
                          evaluate: context.evaluate,
                          skills: context.skills,
                          allSkills: SKILLING_SKILL_HRIDS,
                          threshold: goalRate,
                          abortSignal,
                      })
                    : null,
            });
        });
        if (!plan || !goalEl || !this.panel?.contains(goalEl) || this._skillingAnalysis !== context) return;
        goalEl.innerHTML = renderPlanHtml(plan, { goalText, showLevels });
        wireExactRows(goalEl);
        this._setStatus(
            plan.aborted
                ? `Plan stopped early (${plan.steps.length} steps taken).`
                : plan.reached
                  ? `Plan reached the goal in ${plan.steps.length} steps.`
                  : `Goal not reached (${plan.steps.length} steps taken).`
        );
    }

    /**
     * Sim together: every ticked row applied at once, one per slot.
     * @private
     */
    async _onSkillingCombine() {
        const context = this._skillingAnalysis;
        if (!context) {
            this._setStatus('Run Analyze Upgrades first, then tick the rows to combine.');
            return;
        }
        const picks = this._skillingChecked.map((i) => context.analysisResult.results[i]).filter(Boolean);
        if (!picks.length) {
            this._setStatus('Tick at least one upgrade row to sim together.');
            return;
        }
        const goalEl = this.panel.querySelector('#mwi-labsim-skilling-goal-results');
        const showLevels = this._getSkillingRoomLevelsOn();
        let combo = null;
        await this._runSkillingTask(async (_onProgress, isAborted) => {
            const abortSignal = isAborted;
            combo = await simulateCombination({
                rows: picks,
                baseSetup: context.baseSetup,
                evaluate: context.evaluate,
                roomLevel: context.roomLevel,
                targetSkill: context.targetSkill,
                inventory: context.isSelf ? dataManager.getInventory() : null,
                measureMax: showLevels
                    ? createSetupLevelSearch({
                          evaluate: context.evaluate,
                          skills: context.skills,
                          allSkills: SKILLING_SKILL_HRIDS,
                          threshold: this._getSkillingTargetClear(),
                          abortSignal,
                      })
                    : undefined,
            });
        });
        if (!combo || !goalEl || !this.panel?.contains(goalEl) || this._skillingAnalysis !== context) return;
        goalEl.innerHTML = renderCombinationHtml(combo, { showLevels });
        wireExactRows(goalEl);
        this._setStatus(`${combo.kept.length} upgrades simmed together.`);
    }

    /**
     * The community buff level the Skilling tab should sim at, 0 when the box is
     * empty (one level up).
     * @returns {number}
     * @private
     */
    _getSkillingCommunityTargetLevel() {
        const value = parseInt(this.panel?.querySelector('#mwi-labsim-skilling-community-level')?.value, 10);
        return Number.isFinite(value) && value > 0 ? Math.min(MAX_COMMUNITY_BUFF_LEVEL, value) : 0;
    }

    /** @returns {string} Whatever the uniform house Lv box holds @private */
    _getHouseTargetLevelInput() {
        return this.panel?.querySelector('#mwi-labsim-house-target-level')?.value || '';
    }

    /**
     * The uniform house target level, 0 when the box is empty (one level up).
     * @returns {number}
     * @private
     */
    _getHouseTargetLevel() {
        const value = parseInt(this._getHouseTargetLevelInput(), 10);
        return Number.isFinite(value) && value > 0 ? Math.min(maxHouseRoomLevel(), value) : 0;
    }

    /**
     * Per-room house target levels, or null when the grid is closed.
     * @returns {Object|null} roomHrid → target level
     * @private
     */
    _getHouseTargets() {
        const grid = this.panel?.querySelector('#mwi-labsim-house-targets');
        if (!grid || grid.style.display === 'none') return null;
        const targets = {};
        grid.querySelectorAll('[data-lab-house-target]').forEach((input) => {
            const value = parseInt(input.value, 10);
            if (Number.isFinite(value) && value > 0) {
                targets[input.dataset.labHouseTarget] = Math.min(maxHouseRoomLevel(), value);
            }
        });
        return Object.keys(targets).length > 0 ? targets : null;
    }

    /**
     * The shrine level to buy up to, 0 when the box is empty (one level up).
     * @returns {number}
     * @private
     */
    _getShrineTargetLevel() {
        const value = parseInt(this.panel?.querySelector('#mwi-labsim-shrine-target-level')?.value, 10);
        return Number.isFinite(value) && value > 0 ? Math.min(getGuildShrineMaxLevel(), value) : 0;
    }

    /**
     * The community buff level to sim at, 0 when the box is empty (one level up).
     * @returns {number}
     * @private
     */
    _getCommunityTargetLevel() {
        const value = parseInt(this.panel?.querySelector('#mwi-labsim-community-target-level')?.value, 10);
        return Number.isFinite(value) && value > 0 ? Math.min(MAX_COMMUNITY_BUFF_LEVEL, value) : 0;
    }

    /**
     * Prefill the per-skill target inputs from the selected player's current
     * levels plus the +Levels boost. For a single fight, skills the weapon
     * style can't train are hidden; a multi-fight scope keeps every skill
     * visible, since assigned loadouts can differ in style.
     * @private
     */
    _prefillLabCombatTargets() {
        const playerIndex = parseInt(this.panel.querySelector('#mwi-labsim-upgrade-player')?.value) || 0;
        const editedDTOs = this._editor?.getEditedDTOs();
        const dto = editedDTOs ? Object.values(editedDTOs)[playerIndex] : null;
        const boost = parseInt(this.panel.querySelector('#mwi-labsim-combat-level-boost')?.value) || 5;
        const levelType = this.panel.querySelector('#mwi-labsim-combat-level-type')?.value || 'increment';
        const isAllFights = this._upgradeTargetCount() > 1;

        const gameData = buildGameDataPayload();
        const excluded = !isAllFights && dto && gameData ? getStyleExcludedSkills(dto, gameData) : new Set();

        this.panel.querySelectorAll('[data-lab-combat-target]').forEach((input) => {
            const isExcluded = excluded.has(input.dataset.labCombatTarget);
            const wrapper = input.closest('span');
            if (wrapper) wrapper.style.display = isExcluded ? 'none' : 'inline-flex';
            if (isExcluded) {
                input.value = '';
                return;
            }
            const current = Math.max(1, Math.floor(dto?.[input.dataset.labCombatTarget] || 1));
            // The first level the chip's mode would offer, as the advisor reads it (a skill at the max stays there)
            input.value = stepLevels(current, levelType, boost, 1, maxLevel())[0] ?? Math.min(maxLevel(), current);
        });
    }

    /**
     * Every ability the current target scope can level, deduplicated.
     *
     * For the Configure fight that is one loadout, which is what this grid
     * always showed. For a whole run — or a chosen subset — it is the *union*
     * across the loadouts those fights are assigned, which is what it showed
     * before and should have: ten fights across a melee and a magic loadout
     * offered targets for five magic abilities, and every melee ability in the
     * run had no way to be given one at all.
     *
     * An ability slotted in two loadouts is one entry, because a target is a
     * level on the ability itself and applies wherever it is equipped. The
     * loadouts it belongs to come with it, so the label can say so when they
     * are not all of them, and the levels come as a set, because the same
     * ability is often held at different levels in different loadouts.
     *
     * @param {string} [playerSelector] - Which player select the single-loadout
     *   fallback reads its index from
     * @returns {Array<Object>} `[{ hrid, name, levels, loadouts, shared }]`, by name
     * @private
     */
    _upgradeAbilityEntries(playerSelector = '#mwi-labsim-upgrade-player') {
        const gameData = buildGameDataPayload();
        const nameOf = (hrid) => gameData?.abilityDetailMap?.[hrid]?.name || hrid.split('/').pop();

        const scopeMode = this._getUpgradeScopeMode();
        if (scopeMode !== 'current') {
            const chosen = scopeMode === 'selected' ? new Set(this._getChosenTargets()) : null;
            const useSkipLevels = this.panel?.querySelector('#mwi-labsim-allfights-useskip')?.checked ?? true;
            const fights = this._collectLabyrinthFights(useSkipLevels).filter(
                (fight) => !chosen || chosen.has(fight.monsterHrid)
            );
            const loadoutCount = new Set(fights.map((fight) => fight.loadoutName)).size;
            const byHrid = new Map();
            for (const fight of fights) {
                for (const ability of fight.dto?.abilities || []) {
                    if (!ability?.hrid) continue;
                    let entry = byHrid.get(ability.hrid);
                    if (!entry) {
                        entry = { hrid: ability.hrid, levels: new Set(), loadouts: new Set() };
                        byHrid.set(ability.hrid, entry);
                    }
                    entry.levels.add(Math.max(1, Math.floor(Number(ability.level) || 1)));
                    entry.loadouts.add(fight.loadoutName);
                }
            }
            if (byHrid.size) {
                return [...byHrid.values()]
                    .map((entry) => ({
                        hrid: entry.hrid,
                        name: nameOf(entry.hrid),
                        levels: [...entry.levels].sort((a, b) => a - b),
                        loadouts: [...entry.loadouts],
                        // Unlabelled when every loadout in the set casts it —
                        // a label on all of them is noise on all of them
                        shared: entry.loadouts.size >= loadoutCount,
                    }))
                    .sort((a, b) => a.name.localeCompare(b.name));
            }
            // No fight resolves a loadout yet; the Configure loadout below is a
            // better answer than an empty grid
        }

        const playerIndex = parseInt(this.panel?.querySelector(playerSelector)?.value) || 0;
        const editedDTOs = this._editor?.getEditedDTOs();
        const dto = editedDTOs ? Object.values(editedDTOs)[playerIndex] : null;
        return (dto?.abilities || [])
            .filter((ability) => ability?.hrid)
            .map((ability) => ({
                hrid: ability.hrid,
                name: nameOf(ability.hrid),
                levels: [Math.max(1, Math.floor(Number(ability.level) || 1))],
                loadouts: [],
                shared: true,
            }));
    }

    /**
     * Rebuild and prefill the per-ability target inputs for whatever the target
     * scope covers (highest current level + the +Levels boost).
     *
     * Anything already typed survives the rebuild: the grid is redrawn whenever
     * the scope changes, and a target typed for Fireball should not be lost
     * because a second fight was ticked.
     * @private
     */
    _prefillAbilityTargets(grid, playerSelector, levelSelector, typeSelector) {
        const boost = parseInt(this.panel.querySelector(levelSelector)?.value) || 5;
        const levelType = this.panel.querySelector(typeSelector)?.value;
        const nextMultiple = levelType === 'next_multiple';
        // Target Lv is already an absolute level; added to the current one it would open every box near the cap
        const absoluteTarget = levelType === 'target';
        const typed = {};
        grid.querySelectorAll('[data-ability-target]').forEach((input) => {
            const value = parseInt(input.value, 10);
            if (Number.isFinite(value) && value > 0) typed[input.dataset.abilityTarget] = value;
        });

        const entries = this._upgradeAbilityEntries(playerSelector);
        if (!entries.length) {
            grid.innerHTML =
                '<span style="color:' +
                GAME_COLORS.textDim +
                '; font-size:11px;">No abilities equipped — configure a simulation first.</span>';
            return;
        }

        const multiLoadout = entries.some((entry) => entry.loadouts.length > 0);
        grid.innerHTML =
            '<span style="color:' +
            GAME_COLORS.textDim +
            '; font-size:11px; flex-basis:100%;">Target levels (blank or ≤ current level ' +
            'skips the ability; used instead of the +Levels boost while open)' +
            (multiLoadout ? ' — every ability across the checked fights, with the loadouts it is slotted in' : '') +
            ':</span>' +
            entries
                .map((entry) => {
                    const lowest = entry.levels[0];
                    const highest = entry.levels[entry.levels.length - 1];
                    const levelText = lowest === highest ? `${lowest}` : `${lowest}–${highest}`;
                    const loadoutText = entry.shared ? '' : ` [${entry.loadouts.join(', ')}]`;
                    // Off the highest of them, so the boost is a real boost in
                    // every loadout rather than a no-op in the ones already past it
                    const target = Math.min(
                        maxLevel(),
                        typed[entry.hrid] ||
                            (absoluteTarget
                                ? boost
                                : nextMultiple
                                  ? nextMultipleLevel(highest, boost, maxLevel())
                                  : highest + boost)
                    );
                    return `
                <span style="display:inline-flex; align-items:center; gap:4px;">
                    <label style="color:#888; font-size:11px;" title="${entry.loadouts.join(', ')}">${simEntityLabelHtml(entry.hrid, entry.name)} (${levelText})<span style="color:${GAME_COLORS.textDim};">${loadoutText}</span></label>
                    <input type="number" min="1" max="${maxLevel()}" data-ability-target="${entry.hrid}" value="${target}" style="
                        width:52px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                        border-radius:3px; padding:2px 4px; font-size:11px; text-align:center;">
                </span>`;
                })
                .join('');
    }

    /**
     * Read the per-ability target map when the grid is open.
     * @private
     * @returns {Object|null} {abilityHrid: targetLevel} or null when not in use
     */
    _getAbilityTargets(gridSelector) {
        const grid = this.panel.querySelector(gridSelector);
        if (!grid || grid.style.display === 'none') return null;
        const targets = {};
        grid.querySelectorAll('[data-ability-target]').forEach((input) => {
            const value = parseInt(input.value);
            if (Number.isFinite(value) && value > 0) {
                targets[input.dataset.abilityTarget] = Math.min(maxLevel(), value);
            }
        });
        return Object.keys(targets).length > 0 ? targets : null;
    }

    /**
     * Read the per-skill target map when the targets grid is open.
     * @private
     * @returns {Object|null} {skillKey: targetLevel} or null when not in use
     */
    _getLabCombatLevelTargets() {
        const grid = this.panel.querySelector('#mwi-labsim-combat-targets');
        if (!grid || grid.style.display === 'none') return null;
        const targets = {};
        grid.querySelectorAll('[data-lab-combat-target]').forEach((input) => {
            const value = parseInt(input.value);
            if (Number.isFinite(value) && value > 0) {
                targets[input.dataset.labCombatTarget] = Math.min(maxLevel(), value);
            }
        });
        return Object.keys(targets).length > 0 ? targets : null;
    }

    /**
     * The analysis's hook for the talisman rows of this run (`prepareCandidates`): their lines are ranked on its own
     * fights first (see `prepareLabTalismanRows`), inside the run's one count. Throws 'Cancelled' on Stop.
     * @private
     * @param {Object} args - `prepareLabTalismanRows`'s, without the signal, the count and the progress
     * @param {Function} isCurrent - Whether the run still owns the panel
     * @returns {{prepare: Function, note: string|null}} `note` is filled once the rows are prepared
     */
    _talismanRows(args, isCurrent) {
        const rows = { note: null, prepare: null };
        rows.prepare = async ({ sims, work, onProgress }) => {
            const prepared = await prepareLabTalismanRows({
                ...args,
                sims,
                work,
                onProgress,
                abortSignal: () => this._upgradeAborted || !isCurrent(),
            });
            rows.note = prepared.note;
            return prepared;
        };
        return rows;
    }

    /**
     * Every loadout the character owns gear in: the given fights plus each saved loadout no fight wears
     * (unassigned, or a monster with no resolvable room level). A bag copy such a loadout wears is not a
     * free spare, and a piece it wears is owned, so they must count whatever the fight list left out.
     * @private
     * @param {Array<{dto: Object, loadoutName: string, loadoutId: number}>} fights
     * @returns {Array<{dto: Object, loadoutName: string, loadoutId: number}>}
     */
    _collectOwnedLoadouts(fights) {
        const owned = fights.slice();
        const worn = new Set(fights.map((fight) => Number(fight.loadoutId) || 0));
        const snapshots = (loadoutSnapshot() || bundledLoadoutSnapshot).snapshots || {};
        for (const id of Object.keys(snapshots)) {
            const loadoutId = Number(id) || 0;
            if (!loadoutId || worn.has(loadoutId)) continue;
            const dto = (labyrinthClearRate() || bundledLabyrinthClearRate).buildLabyrinthPlayerDTO(loadoutId);
            if (!dto) continue;
            worn.add(loadoutId);
            owned.push({ dto, loadoutName: snapshots[id]?.name || `Loadout #${loadoutId}`, loadoutId });
        }
        // What is worn now is held even when every room has a saved loadout: it is never sold as spare
        const current = worn.has(0)
            ? null
            : (labyrinthClearRate() || bundledLabyrinthClearRate).buildLabyrinthPlayerDTO(0);
        if (current) owned.push({ dto: current, loadoutName: 'Current gear', loadoutId: 0 });
        return owned;
    }

    /**
     * The loadouts a queued swap reads "already owned" and "still worn elsewhere" from, for a run over some of the
     * fights. A fight left out that wears the same saved loadout as a chosen one is that loadout again, not another
     * place the old piece is worn.
     *
     * @private
     * @param {Array<Object>} owned - From {@link _collectOwnedLoadouts} over every fight
     * @param {Array<Object>} everyFight - Every fight
     * @param {Array<Object>} fights - The chosen ones, out of `everyFight`
     * @returns {Array<Object>} Player DTOs
     */
    _ownershipDTOs(owned, everyFight, fights) {
        const chosen = new Set(fights);
        const chosenLoadouts = new Set(fights.map((fight) => fight.loadoutId));
        const repeated = new Set(
            everyFight.filter((fight) => !chosen.has(fight) && chosenLoadouts.has(fight.loadoutId))
        );
        return owned.filter((entry) => !repeated.has(entry)).map((entry) => entry.dto);
    }

    /**
     * Collect every labyrinth combat fight: each monster with a resolvable
     * room level paired with the player DTO wearing its assigned labyrinth
     * loadout. Room levels come from the automation skip thresholds
     * (effective combat level + skip − 1) unless useSkipLevels is false, in
     * which case an active run's live room levels take precedence.
     * @private
     * @param {boolean} [useSkipLevels=true]
     * @returns {Array<{monsterHrid: string, monsterName: string, roomLevel: number, dto: Object, loadoutName: string,
     *   loadoutId: number}>}
     */
    _collectLabyrinthFights(useSkipLevels = true) {
        const fights = [];
        const clearRate = labyrinthClearRate() || bundledLabyrinthClearRate;
        for (const monster of getLabyrinthMonsters()) {
            const roomLevel = useSkipLevels
                ? clearRate.getCombatSkipRoomLevel(monster.hrid)
                : liveCombatRoomLevel(clearRate, monster.hrid) || clearRate.getCombatSkipRoomLevel(monster.hrid);
            if (!roomLevel) continue; // no skip threshold configured for this monster
            const loadoutId = (labyrinthClearRate() || bundledLabyrinthClearRate).getLabyrinthLoadoutId(monster.hrid);
            const dto = (labyrinthClearRate() || bundledLabyrinthClearRate).buildLabyrinthPlayerDTO(loadoutId);
            if (!dto) continue;
            const snapshot = (loadoutSnapshot() || bundledLoadoutSnapshot).snapshots[loadoutId];
            const loadoutName = snapshot?.name || (loadoutId ? `Loadout #${loadoutId}` : 'Current gear');
            fights.push({
                monsterHrid: monster.hrid,
                monsterName: monster.name,
                roomLevel,
                dto,
                loadoutName,
                // Which saved loadout the fight wears, 0 for the worn gear: an id the store does not hold
                // builds the worn gear too (`buildLabyrinthPlayerDTO`). Read by the trigger tuning's grouping.
                loadoutId: snapshot ? Number(loadoutId) || 0 : 0,
            });
        }
        return fights;
    }

    /**
     * Put an Export CSV button above a results table.
     *
     * A ranked table in a panel is read once and closed; the same numbers in a
     * spreadsheet can be sorted another way, kept beside last week's run, and
     * shown to someone else — which is most of what people do with an analysis
     * that took minutes to produce.
     *
     * The button is a sibling of the container rather than inside it: sorting a
     * column re-renders the container's whole innerHTML, and a button living in
     * there would vanish the first time anyone clicked a header.
     *
     * @param {HTMLElement} container - The results container
     * @param {string} stem - Filename stem, e.g. `labsim-upgrades`
     * @param {Function} build - Returns `{ rows, columns }` at click time, so the
     *   export is of what is on screen now rather than what was there at render
     * @private
     */
    _addCsvExport(container, stem, build) {
        const previous = container.previousElementSibling;
        if (previous?.dataset?.csvExport) previous.remove();

        const bar = document.createElement('div');
        bar.dataset.csvExport = stem;
        bar.style.cssText = 'display:flex; justify-content:flex-end; margin:0 0 6px 0;';

        const button = document.createElement('button');
        button.textContent = 'Export CSV';
        button.style.cssText =
            'background:' +
            GAME_COLORS.raised +
            '; color:#8ab4f8; border:1px solid ' +
            GAME_COLORS.border +
            '; border-radius:3px; ' +
            'padding:2px 8px; font-size:11px; cursor:pointer;';

        const flash = (text) => {
            button.textContent = text;
            clearTimeout(this._csvFlash);
            this._csvFlash = setTimeout(() => {
                button.textContent = 'Export CSV';
            }, 1600);
        };

        button.addEventListener('click', () => {
            try {
                const { rows, columns } = build();
                if (!rows?.length) {
                    flash('Nothing to export');
                    return;
                }
                flash(downloadCsv(csvFilename(stem), toCsv(rows, columns)) ? 'Saved \u2713' : 'Failed');
            } catch (error) {
                console.error('[LabSimUI] CSV export failed:', error);
                flash('Failed');
            }
        });

        // The generated results' button rides in their "Upgrades" header row, beside the title,
        // rather than taking a row of its own above the table
        const resultsRoot = container.closest?.('#mwi-labsim-upgrade-results, #mwi-labsim-skilling-results');
        const kind = resultsRoot?.id === 'mwi-labsim-skilling-results' ? 'skilling' : 'combat';
        const header = resultsRoot ? this.panel?.querySelector(`#mwi-labsim-upgrades-header-${kind}`) : null;
        if (header) {
            header.querySelector('[data-csv-export]')?.remove();
            button.dataset.csvExport = stem;
            button.style.marginLeft = 'auto';
            // A click on the button must not also collapse the section its header toggles
            button.addEventListener('click', (event) => event.stopPropagation());
            header.appendChild(button);
            return;
        }

        bar.appendChild(button);
        container.parentNode?.insertBefore(bar, container);
    }

    /**
     * The shopping list a budget buys, above the table it came from.
     *
     * The table answers "what is the best single thing"; nobody buys one thing.
     * This answers the question people actually have — "I have 500M, what should
     * I get" — by walking the table in value order and taking what fits, one
     * upgrade per slot, skipping anything whose gain is inside the simulation's
     * own error.
     *
     * @param {Array<Object>} results - Ranked results
     * @param {Object} baseline - Baseline metrics, for valuing room coverage
     * @returns {string} HTML
     * @private
     */
    _renderBudgetPlan(results, baseline) {
        const budget = this._allFightsBudget ?? 0;
        const baselineFights = baseline?.fights || [];
        const money = (value) => formatKMB(Math.round(value));
        const inputStyle =
            'width:90px; background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:3px; ' +
            'padding:2px 6px; font-size:11px;';
        const btnStyle =
            'background:' +
            GAME_COLORS.raised +
            '; color:#8ab4f8; border:1px solid ' +
            GAME_COLORS.border +
            '; border-radius:3px; ' +
            'padding:2px 8px; font-size:11px; cursor:pointer;';

        let body = '';
        // A typed 0 is a budget: free and refunding picks cost nothing. An empty or unreadable box
        // is not one (parseKMB answers NaN for it) and shows nothing.
        if (budget > 0 || Number.isFinite(parseKMB(this._allFightsBudgetText))) {
            const plan = planWithinBudget(results, budget, { baselineFights });
            if (!plan.picks.length) {
                // "Costs more" is true only of an upgrade skipped for being over budget; a row dropped as
                // noise, excluded or already covered says nothing about its price
                const overBudget = plan.skipped.some((s) => s.reason === 'over budget');
                const why = overBudget
                    ? ' — the cheapest measured upgrade costs more.'
                    : plan.skipped.length
                      ? ' — nothing listed fits the budget and improves the metric.'
                      : '.';
                body = `<div style="color:#888; font-size:11px;">Nothing in the list fits ${money(budget)}${why}</div>`;
            } else {
                const rows = plan.picks
                    .map((pick) => {
                        // The saving credited to this pick is what it adds
                        // *beyond the others* — a second piece for a slot is
                        // worth only the rooms it improves on the first
                        const rooms = pick.rooms ?? 0;
                        return `<div style="display:flex; justify-content:space-between; gap:10px; padding:1px 0;">
                                <span style="color:#e0e0e0;">${simCandidateLabelHtml(pick.candidate)}
                                    <span style="color:${GAME_COLORS.textDim};">· ${rooms} room${rooms === 1 ? '' : 's'}</span>
                                    ${combatSimUI.upgradeRowActionsHtml(pick)}</span>
                                <span style="white-space:nowrap; color:#aaa;">${partialCostMarkHtml(pick, goldCostCell(pick.cost, pick.costDetail))}
                                    <span style="color:#4caf50;">−${(pick.marginalAttemptsSaved ?? -pick.attemptsDelta).toFixed(1)} attempts</span></span>
                            </div>`;
                    })
                    .join('');
                const noise = plan.skipped.filter((s) => s.reason.startsWith('within the noise')).length;
                body =
                    rows +
                    `<div style="margin-top:4px; padding-top:4px; border-top:1px solid #222; color:#aaa; font-size:11px;">
                        ${plan.picks.length} upgrades ·
                        ${
                            // A plan whose resales outrun its purchases spends
                            // nothing at all — "−17.7M of 500M" reads as an
                            // outlay, and it is the opposite of one
                            plan.totalCost < 0
                                ? `${money(-plan.totalCost)} back, none of ${money(budget)} spent`
                                : `${money(plan.totalCost)} of ${money(budget)}`
                        }${
                            // A pick priced on part of its bill (shrine credits with no token rate) makes
                            // the total a floor, and one on a guessed rate makes it approximate: it says which
                            plan.partialCostPicks?.length
                                ? ` <span data-budget-partial-cost style="color:#ff9800;" title="${plan.partialCostPicks
                                      .join(', ')
                                      .replace(/"/g, '&quot;')}">${budgetPartialCostText(plan)}</span>`
                                : ''
                        } ·
                        <span style="color:#4caf50; font-weight:600;">−${plan.attemptsSaved.toFixed(1)} attempts</span>
                        <span style="color:${GAME_COLORS.textDim};"> if gains in different slots add up</span>
                        <button id="mwi-labsim-verify-combo" style="${btnStyle} margin-left:8px;"
                            title="Runs the whole run again with every pick installed at once — each loadout wearing all of the picks that apply to it, and the better one where two picks share a slot. Upgrades that fix the same failing room overlap, and the total above counts that room twice.">Verify together</button>
                        ${
                            planPurchases(plan.picks).length && !cannotBuy()
                                ? `<button id="mwi-labsim-budget-market" style="${btnStyle} margin-left:4px;"
                            title="Opens the marketplace with one tab per purchase in this plan, so the whole list is one trip.">Open all in marketplace</button>`
                                : ''
                        }
                    </div>` +
                    (noise
                        ? `<div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-top:2px;">${noise} skipped as within the simulation's own error</div>`
                        : '') +
                    `<div id="mwi-labsim-combo-result" style="margin-top:4px; font-size:11px;"></div>`;
            }
        }

        return `<div id="mwi-labsim-budget" style="margin-bottom:8px; padding:6px 8px; background:${GAME_COLORS.box};
            border:1px solid #222; border-radius:4px;">
            <div style="display:flex; align-items:center; gap:6px; font-size:11px; color:#888;">
                <span style="color:${ACCENT}; font-weight:700;">Budget</span>
                <input id="mwi-labsim-budget-input" type="text" inputmode="numeric" placeholder="e.g. 500m"
                    value="${this._allFightsBudgetText || ''}" style="${inputStyle}">
                <button id="mwi-labsim-budget-plan" style="${btnStyle}">Plan</button>
                <span style="color:${GAME_COLORS.textDim};">best set that fits — most rooms covered per coin, skipping gains inside the noise</span>
            </div>
            ${body ? `<div style="margin-top:6px;">${body}</div>` : ''}
        </div>`;
    }

    /**
     * Make the budget box work: parse what was typed, re-render on Plan, and run
     * the combination check on Verify.
     * @private
     */
    _wireBudgetPlan(container, results, baseline) {
        const input = container.querySelector('#mwi-labsim-budget-input');
        const plan = () => {
            this._allFightsBudgetText = input?.value || '';
            const typed = parseKMB(this._allFightsBudgetText);
            this._allFightsBudget = Number.isFinite(typed) ? typed : 0;
            void this._saveUpgradeInputs();
            this._renderAllFightsResults(this._allFightsResult, container);
        };
        container.querySelector('#mwi-labsim-budget-plan')?.addEventListener('click', plan);
        input?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') plan();
        });

        // "Save for this" and "Watch" on each pick
        combatSimUI.wireUpgradeRowActions(container, 'LabSimUI');

        container.querySelector('#mwi-labsim-budget-market')?.addEventListener('click', async (event) => {
            const button = event.currentTarget;
            const label = button.textContent;
            const picks = planWithinBudget(results, this._allFightsBudget ?? 0, {
                baselineFights: baseline?.fights || [],
            }).picks;

            button.disabled = true;
            button.textContent = 'Opening…';
            try {
                const opened = await openPlanInMarketplace(picks);
                button.textContent = opened ? `${opened} tab${opened === 1 ? '' : 's'} ✓` : 'Marketplace unavailable';
            } catch (error) {
                console.error('[LabSimUI] Opening the plan in the marketplace failed:', error);
                button.textContent = 'Failed';
            } finally {
                button.disabled = false;
                setTimeout(() => {
                    button.textContent = label;
                }, 1600);
            }
        });

        container.querySelector('#mwi-labsim-verify-combo')?.addEventListener('click', async (event) => {
            const button = event.currentTarget;
            const output = container.querySelector('#mwi-labsim-combo-result');
            const picks = planWithinBudget(results, this._allFightsBudget ?? 0, {
                baselineFights: baseline?.fights || [],
            }).picks;
            if (!picks.length || !output) return;

            button.disabled = true;
            button.textContent = 'Checking…';
            try {
                const check = await runLabyrinthCombinationCheck(
                    {
                        picks,
                        baseline,
                        pairing: this._allFightsResult?.pairing,
                        context: this._allFightsResult?.context,
                    },
                    ({ current, total, description }) => {
                        button.textContent = `${current} / ${total} ${description}`;
                    },
                    { abortSignal: () => this._upgradeAborted }
                );
                output.innerHTML = check ? this._renderComboCheck(check) : '';
            } catch (error) {
                console.error('[LabSimUI] Combination check failed:', error);
                output.innerHTML = '<span style="color:#f44336;">Combination check failed — see console.</span>';
            } finally {
                button.disabled = false;
                button.textContent = 'Verify together';
            }
        });
    }

    /**
     * What the set turned out to be worth, next to what the parts promised.
     * @private
     */
    _renderComboCheck(check) {
        const worn = check.fights?.length ? Math.max(...check.fights.map((f) => f.installed?.length || 0)) : 0;
        const promised = -check.summedDelta;
        const actual = -check.attemptsDelta;
        // Overlap is the usual outcome and not a fault: two upgrades that both
        // rescue the same failing room cannot both be the thing that rescued it
        const lost = promised - actual;
        const share = promised > 0 ? Math.round((lost / promised) * 100) : 0;
        // Overlap is called only outside the printed ±, the 95% range every other Lab figure is judged on
        const range = attemptsRange(check.noise);
        const overlaps = range !== null && lost > range;
        const color = overlaps ? '#ff9800' : '#4caf50';
        return `<span style="color:#e0e0e0;">Together: <b>−${actual.toFixed(1)}</b> attempts</span>
            <span style="color:${GAME_COLORS.textDim};">(each loadout wearing every pick that fits it, up to ${worn} at once)</span>
            <span style="color:#888;">vs −${promised.toFixed(1)} promised by the parts</span>
            <span style="color:${color};">${
                overlaps
                    ? `— ${share}% of it was double-counted (they overlap)`
                    : '— they do not overlap, the sum holds'
            }</span>
            <span style="color:${GAME_COLORS.textDim};" title="The 95% range of the simulation">±${
                range === null ? UNKNOWN_TEXT : range.toFixed(1)
            }</span>`;
    }

    /**
     * A minimizable tab section: a header (see `collapseHeaderHtml`) over a body holding the given elements.
     * The header is static and the body is what hides, so the elements inside can be redrawn and can set
     * their own `display` without touching the collapsed state, which lives in the saved swap options.
     * @param {string} key - Section id; the saved state is keyed `lab:<key>`
     * @param {string} title - Plain-text title
     * @param {Array<HTMLElement>} children - What the section holds
     * @param {Object} [options]
     * @param {string} [options.empty] - Summary shown when the body has nothing to say
     * @param {Function} [options.summary] - `(body) => string`, the collapsed one-liner; the body's own text by default
     * @returns {HTMLElement}
     * @private
     */
    _makeSection(key, title, children, { empty = '', summary = null } = {}) {
        const wrap = document.createElement('div');
        wrap.setAttribute('data-lab-section', key);
        wrap.style.cssText = 'flex:0 0 auto;';
        wrap.innerHTML = collapseHeaderHtml({
            key: `lab:${key}`,
            title: escapeHtmlAttribute(title),
            summary: empty,
            style: `padding:6px 14px; border-bottom:1px solid #222; color:${ACCENT}; font-size:12px; font-weight:700;`,
        });
        const body = document.createElement('div');
        body.setAttribute('data-lab-section-body', key);
        for (const child of children) body.appendChild(child);
        wrap.appendChild(body);
        const refresh = () => {
            const header = wrap.firstElementChild;
            const el = header?.querySelector('[data-collapse-summary]');
            if (!el) return;
            let text = '';
            try {
                text = oneLine(summary ? summary(body) : body.textContent);
            } catch {
                text = '';
            }
            el.textContent = text || empty;
            if (header.getAttribute('aria-expanded') === 'false') el.style.display = el.textContent ? 'inline' : 'none';
        };
        wrap._refreshSummary = refresh;
        if (typeof MutationObserver !== 'undefined') {
            new MutationObserver(refresh).observe(body, { childList: true, subtree: true, characterData: true });
        }
        return wrap;
    }

    /**
     * Make every section header made by `_makeSection` clickable. Their collapsed state is read from, and
     * written to, the saved swap options as they are at the moment, so a restore that replaces the options
     * needs only `_applyLabSectionStates`.
     * @private
     */
    _wireLabSections() {
        const owner = this;
        const state = () => owner._swapOptions.sectionsCollapsed;
        this._sectionMap = new Proxy(
            {},
            {
                get: (_target, key) => state()[key],
                set: (_target, key, value) => {
                    owner._swapOptionChanged(['sectionsCollapsed', key], false);
                    if (value) state()[key] = true;
                    else delete state()[key];
                    return true;
                },
                deleteProperty: (_target, key) => {
                    owner._swapOptionChanged(['sectionsCollapsed', key], false);
                    delete state()[key];
                    return true;
                },
            }
        );
        this._applyLabSectionStates(true);
    }

    /**
     * Draw each tab section open or closed from the saved options. Safe to call after any restore.
     * @param {boolean} [first=false] - Wire the headers too
     * @private
     */
    _applyLabSectionStates(first = false) {
        if (!this.panel || !this._sectionMap) return;
        for (const wrap of this.panel.querySelectorAll('[data-lab-section]')) {
            wrap._refreshSummary?.();
            enhanceCollapsibles(
                wrap,
                this._sectionMap,
                first
                    ? () => {
                          wrap._refreshSummary?.();
                          this._swapOptionChanged();
                      }
                    : undefined,
                first ? () => wrap._refreshSummary?.() : undefined
            );
        }
    }

    // ---- Upgrade results as cards ------------------------------------------------------------------
    //
    // The same rows the tables draw, in the same order, with the same cell text (see `lab-upgrade-cards.js`).
    // One Cards | Table pick covers every Lab results table. The pick is remembered per form factor, and only
    // once the player makes one: a phone defaults to Cards, a wide window to Table.

    /** @returns {boolean} Whether the window is at the phone breakpoint @private */
    _isNarrow() {
        try {
            const query = this._narrowQuery || window.matchMedia?.(MARKET_MOBILE_QUERY);
            return Boolean(query?.matches);
        } catch {
            return false;
        }
    }

    /**
     * Redraw the results when the window crosses the breakpoint and that changes the view. One listener, taken
     * off again in `destroy()`.
     * @private
     */
    _watchNarrowWindow() {
        if (this._narrowQuery || typeof window.matchMedia !== 'function') return;
        const query = window.matchMedia(MARKET_MOBILE_QUERY);
        if (!query || typeof query.addEventListener !== 'function') return;
        this._narrowQuery = query;
        this._narrowListener = () => this._redrawForViewChange();
        query.addEventListener('change', this._narrowListener);
    }

    /** @private */
    _unwatchNarrowWindow() {
        this._narrowQuery?.removeEventListener?.('change', this._narrowListener);
        this._narrowQuery = null;
        this._narrowListener = null;
    }

    /**
     * The view the upgrade results are drawn in: the pick for this form factor, else Cards on a phone and Table
     * on a wide window.
     * @returns {'cards'|'table'}
     * @private
     */
    _labView() {
        return resolveCardView(this._viewChoices, this._isNarrow());
    }

    /**
     * The player picked Cards or Table. Remembered for this form factor only.
     * @param {string} view - 'cards' or 'table'
     * @private
     */
    _pickLabView(view) {
        this._viewChoices = withViewChoice(this._viewChoices, this._isNarrow(), view);
        void this._persistViewChoices();
        // The tap shows at once even when the redraw has to wait for a run
        const shown = this._labView();
        this.panel?.querySelectorAll('[data-card-view]').forEach((button) => {
            button.setAttribute('aria-pressed', String(button.getAttribute('data-card-view') === shown));
        });
        this._redrawForViewChange();
    }

    /**
     * Whether any run is going: a results container is emptied under a run's progress bar, and a redraw then would
     * draw the analysis that is being replaced.
     * @returns {boolean}
     * @private
     */
    _isLabBusy() {
        return Boolean(
            this._upgradeRunning ||
            this._skillingRunning ||
            this._runStarting ||
            this.isRunning ||
            this._verify?.running ||
            this._forecast?.isBusy()
        );
    }

    /**
     * Remember how to draw a results container again, so a change of view redraws exactly what is on screen.
     * @param {string} key - The area ('combat', 'checked-combat', 'skilling', 'checked-skilling', 'single')
     * @param {HTMLElement} container - Where it is drawn
     * @param {Function} redraw - Draws the same analysis into the container again
     * @private
     */
    _registerViewRedraw(key, container, redraw) {
        // The last draw owns a container: an area of another kind drawn there earlier is no longer on screen
        for (const [other, entry] of this._viewRedraws) {
            if (other !== key && entry.container === container) this._viewRedraws.delete(other);
        }
        this._viewRedraws.set(key, { container, redraw, view: this._labView(), first: container.firstElementChild });
    }

    /**
     * Whether a registered area is still what its container shows: the container was not emptied or drawn into by
     * something else since (a redraw replaces its first element, and so does every other writer).
     * @param {{container: HTMLElement, first: Element|null}} entry - From `_registerViewRedraw`
     * @returns {boolean}
     * @private
     */
    _isAreaLive(entry) {
        return Boolean(entry.first) && entry.container.isConnected && entry.container.firstElementChild === entry.first;
    }

    /**
     * Whether the Upgrade tab's results container still shows a table or cards (so its own Cards | Table switch
     * is on screen).
     * @returns {boolean}
     * @private
     */
    _hasLiveUpgradeResults() {
        return [...this._viewRedraws.values()].some(
            (entry) => entry.container.id === 'mwi-labsim-upgrade-results' && this._isAreaLive(entry)
        );
    }

    /**
     * Whether a results container holds a drawn table or cards.
     * @param {HTMLElement|null} container - The results container
     * @returns {boolean}
     * @private
     */
    _hasDrawnResults(container) {
        return Boolean(container?.querySelector('table, [data-upgrade-cards]'));
    }

    /**
     * Draw every results area again when the view they should be in is not the one on screen. Never while a
     * run is going; the redraw is owed and made when the run ends. An area that no longer holds results (it was
     * emptied for a new run or an empty result) is dropped, never redrawn.
     * @private
     */
    _redrawForViewChange() {
        if (!this.panel) return;
        const view = this._labView();
        const stale = [...this._viewRedraws.entries()].filter(([, entry]) => entry.view !== view);
        const orderStale = Boolean(this._orderViewDrawn) && this._orderViewDrawn !== view;
        if (!stale.length && !orderStale) return;
        if (this._isLabBusy()) {
            this._viewRedrawOwed = true;
            return;
        }
        this._viewRedrawOwed = false;
        for (const [key, entry] of stale) {
            if (!this._isAreaLive(entry)) {
                this._viewRedraws.delete(key);
                continue;
            }
            entry.redraw();
        }
        if (orderStale) this._drawUpgradeAbilityOrder();
    }

    /** Pay a redraw owed to a run that has ended @private */
    _flushViewRedraw() {
        if (this._viewRedrawOwed && !this._isLabBusy()) this._redrawForViewChange();
    }

    /**
     * Whether these results are the remembered set restored from storage. Tied to the object, not to the
     * banner: Clear forgets the saved copy and hides the banner, but the table on screen is still the restored one.
     * A fresh Analyze builds a new object, so it is never remembered.
     * @param {Object|null} results - The analysis result
     * @returns {boolean}
     * @private
     */
    _isRememberedLab(results) {
        return Boolean(results) && (results === this._rememberedLabResults || results === this._rememberedOrderSection);
    }

    /** The Cards | Table switch, drawn once above a tab's results @private */
    _labViewSwitchHtml() {
        return viewSwitchHtml(this._labView(), this._isNarrow());
    }

    /**
     * Draw one section's rows as cards and remember what its controls act on.
     * @param {Object} spec
     * @param {string} spec.section - Section id, unique across the panel
     * @param {Array<Object>} spec.entries - From `labCardEntries`, in the table's order
     * @param {Object|null} [spec.rank] - `{options, state, bestDir, apply(key), bestFirst()}` for Rank by
     * @param {Function} spec.redraw - Draws this section's analysis again
     * @param {Object|null} [spec.results] - The analysis the rows belong to (Verify acts only on it)
     * @param {string} [spec.emptyText] - Said when there are no rows
     * @param {boolean} [spec.order] - The Ability order section: its Show all is the saved one
     * @returns {string} HTML
     * @private
     */
    _labCardsSection({ section, entries, rank = null, redraw, results = null, emptyText, order = false }) {
        const model = buildUpgradeCards({
            section,
            entries,
            top: order ? LAB_ABILITY_ORDER_TOP : undefined,
            showAll: order ? Boolean(this._swapOptions.orderShowAll) : this._cardShowAll.has(section),
            open: this._openCards,
            remembered: this._isRememberedLab(results),
        });
        for (const card of model.cards) this._cardRegistry.set(card.id, { section, row: card.row, results });
        this._cardSections.set(section, { rank, redraw });
        const options = rank?.options || [];
        return upgradeCardsHtml(model, {
            rankBy: rank
                ? { options, selected: options.some((o) => o.key === rank.state?.key) ? rank.state.key : '' }
                : null,
            worstFirst: Boolean(rank && isWorstFirst(rank.state, rank.bestDir)),
            emptyText,
            glossaryOpen: this._openGlossaries.has(section),
            toggle: !order,
        });
    }

    /**
     * Wire the cards and the Cards | Table switch under a freshly drawn container.
     * @param {HTMLElement} container - A results container
     * @private
     */
    _wireLabCards(container) {
        wireViewSwitch(container, (view) => this._pickLabView(view));
        wireUpgradeCards(container, {
            onToggle: (id, open) => {
                if (open) {
                    this._openCards.add(id);
                    this._fillCardBreakdown(container, id);
                } else this._openCards.delete(id);
            },
            onGlossary: (section, open) => {
                if (open) this._openGlossaries.add(section);
                else this._openGlossaries.delete(section);
            },
            onVerify: (id) => this._verifyFromLabCard(id),
            onShowAll: (section) => {
                if (this._cardShowAll.has(section)) this._cardShowAll.delete(section);
                else this._cardShowAll.add(section);
                this._cardSections.get(section)?.redraw?.();
            },
            onRank: (section, key) => {
                const entry = this._cardSections.get(section);
                if (!entry?.rank) return;
                entry.rank.apply(key);
                entry.redraw?.();
            },
            onBestFirst: (section) => {
                const entry = this._cardSections.get(section);
                if (!entry?.rank) return;
                entry.rank.bestFirst();
                entry.redraw?.();
            },
        });
        for (const id of this._openCards) this._fillCardBreakdown(container, id);
    }

    /**
     * Work out a skilling gear card's room breakdown the first time its Details open, as the table does for its
     * expanded row: it is a few room evaluations per row, which nobody pays for the cards they never open.
     * @param {HTMLElement} container - The results container the card is in
     * @param {string} id - The card's id
     * @private
     */
    _fillCardBreakdown(container, id) {
        const picked = this._cardRegistry.get(id);
        if (!picked?.row?.result || !picked.section.endsWith('-gold')) return;
        const card = [...container.querySelectorAll('[data-card-id]')].find(
            (el) => el.getAttribute('data-card-id') === id
        );
        const slot = card?.querySelector('[data-skill-breakdown]');
        if (slot && !slot.dataset.filled) {
            slot.dataset.filled = '1';
            slot.innerHTML = this._renderSkillBreakdown(picked.row.result);
        }
    }

    /**
     * A card's Verify: the all-fights pipeline for exactly that row. Refused (false, so the button is given
     * back) when the card is no longer a row of the analysis on screen, when that analysis is a remembered one or
     * not the live one, or when any run is going; a second tap while one is running is such a refusal.
     * @param {string} id - The card's id
     * @returns {boolean} Whether a verify started
     * @private
     */
    _verifyFromLabCard(id) {
        const picked = this._cardRegistry.get(id);
        const analysis = this._allFightsResult;
        if (
            picked?.section !== 'af-gold' ||
            !picked.row ||
            !analysis ||
            picked.results !== analysis ||
            !analysis.results.includes(picked.row) ||
            !this._isVerifyLive('all', analysis)
        ) {
            return false;
        }
        if (this._isLabBusy()) {
            this._setStatus('Wait for the current run to finish, then verify.');
            return false;
        }
        void this._runLabVerify({ scope: 'all', items: [{ key: this._allRowKey(picked.row), row: picked.row }] });
        return true;
    }

    /** Remember the pick, counting the edit so a read that was out does not overwrite it @private */
    async _persistViewChoices() {
        this._viewEdits = (this._viewEdits || 0) + 1;
        // The write is debounced and a read sees only what has landed: while one is out, memory is the newer copy
        this._viewWritesOut = (this._viewWritesOut || 0) + 1;
        try {
            await storage.set(RESULTS_VIEW_KEY, this._viewChoices, 'settings');
        } catch (error) {
            console.error('[LabSimUI] Failed to save the results view:', error);
        } finally {
            this._viewWritesOut -= 1;
        }
    }

    /**
     * Read the remembered pick. A pick made while the read was out is newer than what it read and stands.
     * @private
     */
    async _loadViewChoices(reads = DIRECT_READS) {
        const editsBefore = this._viewEdits || 0;
        // A pick still being written is newer than anything a read can return
        if (this._viewWritesOut > 0) return;
        try {
            const saved = await reads.get(RESULTS_VIEW_KEY, 'settings', null);
            if ((this._viewEdits || 0) !== editsBefore || this._viewWritesOut > 0) return;
            this._viewChoices = normalizeViewChoices(saved);
            this._redrawForViewChange();
        } catch (error) {
            console.error('[LabSimUI] Failed to read the results view:', error);
        }
    }

    // ---- Verify: re-measuring the winners on fresh paired seeds -----------------------------------

    /**
     * An empty verify record: verdicts by row key for each section, a note line for the two tables, and the run
     * in flight (`{ scope, keys }`) while there is one.
     * @returns {{all: Map, order: Map, trigger: Map, notes: {all: string, order: string}, running: Object|null}}
     * @private
     */
    _freshVerify() {
        return { all: new Map(), order: new Map(), trigger: new Map(), notes: { all: '', order: '' }, running: null };
    }

    /**
     * Drop the verdicts (and the live analysis they could run against) of some sections, and retire any verify
     * run in flight: its token no longer matches, so whatever it returns is discarded.
     * @param {Array<string>} [scopes] - Sections to clear; all three by default
     * @private
     */
    _clearVerify(scopes = ['all', 'order', 'trigger']) {
        this._verifyToken++;
        const fresh = this._freshVerify();
        for (const scope of scopes) {
            this._verify[scope] = fresh[scope];
            if (scope !== 'trigger') this._verify.notes[scope] = '';
            this._verifyLive[scope] = null;
        }
        this._verify.running = null;
    }

    /** @returns {boolean} Whether the Auto-verify close calls setting is on @private */
    _autoVerifyEnabled() {
        return config.getSettingValue('combatSim_autoVerifyCloseCalls', false) === true;
    }

    /**
     * Remember a fresh analysis as something a verify can run against. A remembered (restored) result is never
     * registered: it carries no simulation context, so its Verify controls stay off.
     * @param {'all'|'order'|'trigger'} scope - Section
     * @param {Object} source - The analysis (`all`), `{ raw, section }` (`order`) or `{ run, gameData }` (`trigger`)
     * @param {string|null} ownerId - Character the analysis ran for
     * @private
     */
    _registerVerifyLive(scope, source, ownerId) {
        this._verifyLive[scope] = null;
        if (scope === 'all') {
            if (!source?.context || !source?.pairing || !Array.isArray(source.results)) return;
            this._verifyLive.all = { analysis: source, context: source.context, pairing: source.pairing, ownerId };
        } else if (scope === 'order') {
            const { raw, section } = source;
            if (!raw?.context || !raw?.pairing || !raw?.baseline) return;
            const rows = (raw.results || []).filter(
                (row) => row.candidate?.checkedAbilityKey === 'ability_order' && !row.candidate.keepCurrent
            );
            // The section's groups are the baseline's loadout groups with two or more ordinary abilities, in order
            const groupIdx = [...groupFightsByLoadout(raw.baseline, raw.context.fights).values()].filter(
                (indexes) =>
                    (raw.context.fights?.[indexes[0]]?.dto?.abilities || []).slice(1).filter(Boolean).length >= 2
            );
            this._verifyLive.order = {
                section,
                context: raw.context,
                pairing: raw.pairing,
                rows,
                groupIdx,
                ownerId,
            };
        } else {
            this._verifyLive.trigger = { ...source, ownerId };
        }
    }

    /**
     * Whether a section's verify controls can act: its analysis is the live one and the character has not moved.
     * @param {'all'|'order'} scope - Section
     * @param {Object} subject - The analysis (`all`) or the order section (`order`) being drawn
     * @returns {boolean}
     * @private
     */
    _isVerifyLive(scope, subject) {
        const live = this._verifyLive[scope];
        if (!live || !this._stillSameCharacter(live.ownerId)) return false;
        return (scope === 'all' ? live.analysis : live.section) === subject;
    }

    /** The verdict key of an all-fights row @private */
    _allRowKey(row) {
        try {
            if (row?.candidate) return candidateAssignmentKey(row.candidate);
        } catch {
            // fall through to the description
        }
        return row?.candidate?.description ?? '';
    }

    /** The verdict key of one order in the Ability order section @private */
    _orderRowKey(groupIndex, order) {
        return `${groupIndex}|${(order.order || []).join('>')}`;
    }

    /**
     * The analysis row to hand the engine for an order of one loadout group: the raw row, narrowed to the fights
     * of that group so a verify measures the loadout the section ranked it in.
     * @param {number} groupIndex - Index into the section's groups
     * @param {Object} order - A section order
     * @returns {Object|null} Null when the raw row is gone
     * @private
     */
    _orderVerifyRow(groupIndex, order) {
        const live = this._verifyLive.order;
        const indexes = new Set(live?.groupIdx?.[groupIndex] || []);
        const wanted = (order.order || []).join('>');
        const row = (live?.rows || []).find(
            (candidate) =>
                (candidate.candidate.order || []).join('>') === wanted &&
                [...indexes].some((i) => candidate.fights?.[i]?.applied)
        );
        if (!row) return null;
        return {
            ...row,
            fights: row.fights.map((fight, i) => (indexes.has(i) ? fight : { ...fight, applied: false })),
        };
    }

    /**
     * The improving rows of one section worth verifying on their own: close calls the analysis did not call
     * significant, not yet verified. `score` is the improvement against its own noise (a row with no noise
     * figure scores 0), the order the auto-verify picks its three by across both sections.
     * @param {'all'|'order'} scope - Section
     * @returns {Array<{key: string, row: Object, delta: number, score: number, group?: number, position?: number}>}
     * @private
     */
    _closeCallItems(scope) {
        const live = this._verifyLive[scope];
        if (!live) return [];
        const found = [];
        const scoreOf = (source) => {
            const noise = source.attemptsDeltaNoise;
            return Number.isFinite(noise) && noise > 0 ? -source.attemptsDelta / noise : 0;
        };
        if (scope === 'all') {
            for (const row of live.analysis.results) {
                if (isLevelRow(row) || row.costType === 'token') continue;
                if (!(row.attemptsDelta < 0) || !isCloseCall(row)) continue;
                found.push({ key: this._allRowKey(row), row, delta: row.attemptsDelta, score: scoreOf(row) });
            }
        } else {
            (live.section.groups || []).forEach((group, gi) => {
                // In table order, so exact ties are picked top row first
                orderDisplayEntries(group.orders).forEach((order, position) => {
                    if (order.current || !(order.attemptsDelta < 0) || !isCloseCall(order)) return;
                    const row = this._orderVerifyRow(gi, order);
                    if (row) {
                        found.push({
                            key: this._orderRowKey(gi, order),
                            row,
                            delta: order.attemptsDelta,
                            score: scoreOf(order),
                            group: gi,
                            position,
                        });
                    }
                });
            });
        }
        return found.filter((item) => !this._verify[scope].has(item.key));
    }

    /**
     * After an analysis finishes: verify its close, improving winners when the Auto-verify setting is on. Never
     * after a stop, a character switch or a newer run, and never for a remembered result (those have no live
     * record to verify against).
     * @param {Object} params
     * @param {number} params.startToken - `_runStartToken` of the analysis
     * @param {string|null} params.ownerId - Character the analysis ran for
     * @returns {Promise<void>}
     * @private
     */
    async _autoVerifyCloseCalls({ startToken, ownerId }) {
        if (!this._autoVerifyEnabled()) return;
        const isCurrent = () =>
            startToken === this._runStartToken && Boolean(this.panel) && this._stillSameCharacter(ownerId);
        // At most three in all, the ones whose improvement is largest against its noise across both sections
        const candidates = [];
        for (const scope of ['all', 'order']) {
            const live = this._verifyLive[scope];
            if (!live || live.ownerId !== ownerId) continue;
            for (const item of this._closeCallItems(scope)) candidates.push({ ...item, scope });
        }
        const chosen = candidates
            .sort(
                (a, b) =>
                    b.score - a.score ||
                    a.delta - b.delta ||
                    // Exact ties inside one loadout's table go in the order the table draws them
                    (a.scope === 'order' && b.scope === 'order' && a.group === b.group ? a.position - b.position : 0)
            )
            .slice(0, VERIFY_DEFAULTS.top);
        for (const scope of ['all', 'order']) {
            if (!isCurrent() || this._upgradeAborted) return;
            const items = chosen.filter((item) => item.scope === scope);
            if (items.length) await this._runLabVerify({ scope, items, auto: true });
        }
    }

    /**
     * Set up the progress box and the guards a verify run needs, and hand back what it must check after each
     * await. A manual verify claims the Upgrade tab (so no analysis starts beside it); an auto-verify runs inside
     * the analysis that triggered it, which already holds it.
     * @param {string|null} ownerId - Character the verify is for
     * @param {boolean} auto - Whether an analysis is already holding the tab
     * @returns {{isCurrent: Function, onProgress: Function, finish: Function, token: number}}
     * @private
     */
    _beginVerify(ownerId, auto) {
        if (!auto) {
            this._upgradeRunning = true;
            this._upgradeAborted = false;
        }
        const startToken = this._runStartToken;
        const token = ++this._verifyToken;
        const isCurrent = () =>
            token === this._verifyToken &&
            startToken === this._runStartToken &&
            Boolean(this.panel) &&
            this._stillSameCharacter(ownerId);
        const progressEl = this.panel.querySelector('#mwi-labsim-upgrade-progress');
        const runBtn = this.panel.querySelector('#mwi-labsim-upgrade-run');
        const stopBtn = this.panel.querySelector('#mwi-labsim-upgrade-stop');
        if (progressEl) progressEl.style.display = 'block';
        if (runBtn) runBtn.style.display = 'none';
        if (stopBtn) stopBtn.style.display = 'inline-block';
        const eta = createEtaTracker();
        const onProgress = ({ current, total, description }) => {
            if (!isCurrent() || this._upgradeAborted) return;
            const fill = this.panel?.querySelector('#mwi-labsim-upgrade-progress-fill');
            const text = this.panel?.querySelector('#mwi-labsim-upgrade-progress-text');
            const { text: remaining } = eta.update(total > 0 ? current / total : 0);
            if (fill) fill.style.width = `${Math.round((current / total) * 100)}%`;
            if (text)
                text.textContent = `${current} / ${total}` + (remaining ? ` · ${remaining}` : '') + `: ${description}`;
        };
        const finish = () => {
            if (token === this._verifyToken) this._verify.running = null;
            if (auto) return;
            // The run that was torn down while this one ran owns the flags now
            if (startToken === this._runStartToken) this._upgradeRunning = false;
            const progress = this.panel?.querySelector('#mwi-labsim-upgrade-progress');
            const run = this.panel?.querySelector('#mwi-labsim-upgrade-run');
            const stop = this.panel?.querySelector('#mwi-labsim-upgrade-stop');
            if (progress) progress.style.display = 'none';
            if (run) run.style.display = '';
            if (stop) stop.style.display = 'none';
        };
        return { isCurrent, onProgress, finish, token };
    }

    /**
     * Verify rows of the all-fights table or the Ability order section: each is re-run on fresh paired seeds,
     * several times longer than the analysis, against the analysis' own fights, loadouts and buffs.
     * @param {Object} params
     * @param {'all'|'order'} params.scope - Section
     * @param {Array<{key: string, row: Object}>} params.items - Rows to verify, with their verdict keys
     * @param {boolean} [params.auto] - Started by the Auto-verify setting inside an analysis
     * @returns {Promise<void>}
     * @private
     */
    async _runLabVerify({ scope, items, auto = false }) {
        const live = this._verifyLive[scope];
        if (!live || !items.length || !this.panel) return;
        if (!auto && (this._upgradeRunning || this._skillingRunning || this._runStarting || this.isRunning)) {
            this._setStatus('Wait for the current run to finish, then verify.');
            return;
        }
        if (!this._stillSameCharacter(live.ownerId) || this._forecastBlocks()) return;
        const frame = this._beginVerify(live.ownerId, auto);
        const state = this._verify;
        state.running = { scope, keys: new Set(items.map((item) => item.key)) };
        state.notes[scope] = '';
        const noun = scope === 'order' ? 'ability order' : 'upgrade';
        this._setStatus(
            `${auto ? 'Auto-verifying' : 'Verifying'} ${items.length} ${noun}${items.length === 1 ? '' : 's'} on fresh seeds. Stop cancels at any point.`
        );
        let out = null;
        let error = null;
        try {
            // Inside the try: a draw that throws must still reach `frame.finish()` below, or the tab stays busy
            this._redrawVerify(scope);
            out = await verifyLabCandidates({
                context: live.context,
                pairing: live.pairing,
                rows: items.map((item) => item.row),
                seeds: VERIFY_DEFAULTS.seeds,
                hoursMultiplier: VERIFY_DEFAULTS.hoursMultiplier,
                abortSignal: () => !frame.isCurrent() || this._upgradeAborted,
                onProgress: frame.onProgress,
            });
        } catch (caught) {
            error = caught;
        }
        const current = frame.isCurrent();
        frame.finish();
        // A newer analysis, a character switch or a teardown owns the panel now: nothing of this run is kept
        if (!current) return;
        const label = auto ? 'Auto-verify' : 'Verify';
        if (error) {
            const cancelled = error.message === 'Cancelled' || error.message === 'Aborted';
            if (!cancelled) console.error('[LabSimUI] Verify failed:', error);
            state.notes[scope] = cancelled
                ? `${label} stopped before any result.`
                : `${label} failed: ${error.message}`;
        } else {
            state.notes[scope] = this._applyLabVerify(scope, items, out, label);
        }
        this._redrawVerify(scope);
        this._setStatus(state.notes[scope]);
    }

    /**
     * Keep a verify run's rows and word its outcome.
     * @param {'all'|'order'} scope - Section
     * @param {Array<{key: string}>} items - The rows asked for, parallel to `out.rows`
     * @param {Object} out - `verifyLabCandidates` result
     * @param {string} label - "Verify" or "Auto-verify"
     * @returns {string} The note for the section
     * @private
     */
    _applyLabVerify(scope, items, out, label) {
        if (out?.refused) {
            const reason = {
                seeds: 'too few seeds',
                rows: 'nothing to verify',
                context: 'the analysis record is incomplete',
            }[out.refused];
            return `${label} did not run: ${reason || out.refused}.`;
        }
        const map = this._verify[scope];
        const tally = { confirmed: 0, 'not-confirmed': 0, worse: 0, error: 0 };
        let unfinished = 0;
        (out?.rows || []).forEach((row, i) => {
            const key = items[i]?.key;
            if (key === undefined) return;
            // After a stop a row with no seed only means "did not finish" (a cancelled simulation is no error row)
            if (out.stopped && row.verdict !== 'error' && !(row.seeds > 0)) {
                unfinished++;
                return;
            }
            map.set(key, { ...row, partial: Boolean(out.stopped) && row.seeds < out.seeds });
            tally[row.verdict] = (tally[row.verdict] || 0) + 1;
        });
        if (out?.error && !map.size) return `${label} failed: ${out.error}`;
        const parts = [`${tally.confirmed} confirmed`, `${tally['not-confirmed']} not confirmed`];
        if (tally.worse) parts.push(`${tally.worse} worse`);
        if (tally.error) parts.push(`${tally.error} failed`);
        return (
            `${label}: ${parts.join(', ')} of ${items.length} ` +
            `(${out.seeds} fresh seeds, ${VERIFY_DEFAULTS.hoursMultiplier}x longer than the analysis).` +
            (out.stopped
                ? ` Stopped early${unfinished ? `: ${unfinished} unfinished and left unmarked` : ''}; partial results are marked.`
                : '')
        );
    }

    /**
     * Draw a section again after its verdicts moved, without touching the status line.
     * @param {'all'|'order'|'trigger'} scope - Section
     * @private
     */
    _redrawVerify(scope) {
        if (!this.panel) return;
        if (scope === 'all') {
            const live = this._verifyLive.all;
            const container = this._allFightsContainer;
            if (live && this._allFightsResult === live.analysis && container?.isConnected) {
                this._renderAllFightsResults(this._allFightsResult, container, { quiet: true });
            }
        } else if (scope === 'order') {
            this._drawUpgradeAbilityOrder();
        } else {
            this._drawTriggerResults();
        }
    }

    /**
     * The chip and the per-row Verify button for one table row.
     * @param {'all'|'order'} scope - Section
     * @param {string} key - Verdict key
     * @param {string} dataAttr - The data attribute name for the button, with the row's index as its value
     * @param {number} index - Row index the click handler maps back
     * @param {boolean} live - Whether Verify can act on this table
     * @returns {string} HTML
     * @private
     */
    _verifyRowHtml(scope, key, dataAttr, index, live) {
        const running = this._verify.running;
        if (running?.scope === scope && running.keys.has(key)) {
            return '<span data-verify-running style="color:#8ab4f8; font-size:10px; margin-left:6px;">verifying…</span>';
        }
        const verdict = this._verify[scope].get(key);
        let html = verdict ? verifyChipHtml(verdict, { partial: verdict.partial }) : '';
        if (live && !running) {
            html +=
                `<button ${dataAttr}="${index}" style="background:${GAME_COLORS.raised}; color:#8ab4f8; border:1px solid ${GAME_COLORS.border}; ` +
                `border-radius:3px; padding:0 5px; font-size:10px; cursor:pointer; font-family:inherit; margin-left:6px;">` +
                `${verdict ? 'verify again' : 'verify'}</button>`;
        }
        return html;
    }

    /**
     * The strip above the all-fights table: Verify top 3, the run's progress word, and the last outcome. A
     * remembered table says why it cannot be verified.
     * @param {Object} analysis - The result being drawn
     * @param {Array<Object>} picks - The rows Verify top 3 would take
     * @returns {string} HTML
     * @private
     */
    _allFightsVerifyBarHtml(analysis, picks) {
        const style = 'color:' + GAME_COLORS.textDim + '; font-size:11px; margin:0 0 8px;';
        if (!this._isVerifyLive('all', analysis)) {
            return (
                `<div data-verify-bar="all" style="${style}">Verify: re-run the analysis to verify. A remembered ` +
                `result carries no simulation to re-measure.</div>`
            );
        }
        const running = this._verify.running;
        const busy = Boolean(running);
        const note = this._verify.notes.all;
        const top = VERIFY_DEFAULTS.top;
        return (
            `<div data-verify-bar="all" style="${style}">` +
            `<button data-af-verify-top ${busy || !picks.length ? 'disabled' : ''} title="${
                picks.length
                    ? 'Re-run the best improving rows longer, on fresh paired seeds'
                    : 'No improving row to verify'
            }" style="background:${GAME_COLORS.raised}; color:#8ab4f8; border:1px solid ${GAME_COLORS.border}; border-radius:3px; padding:2px 8px; ` +
            `font-size:11px; cursor:${busy || !picks.length ? 'default' : 'pointer'}; font-family:inherit;">Verify top ${top}</button>` +
            `${running?.scope === 'all' ? ' <span>Verifying on fresh seeds… Stop cancels.</span>' : ''}` +
            `${note ? ` <span data-verify-note>${escapeHtmlAttribute(note)}</span>` : ''}</div>`
        );
    }

    /**
     * The orders of one loadout group the Verify top button hands the engine: the first improving rows in the
     * order the table draws them. An improving order whose raw row is gone is skipped and reported.
     * @param {number} groupIndex - Index into the section's groups
     * @param {Object} group - The section's group
     * @returns {{items: Array<{key: string, row: Object}>, skipped: Array<{key: string, reason: string}>}}
     * @private
     */
    _orderVerifyPicks(groupIndex, group) {
        const items = [];
        const skipped = [];
        for (const order of orderDisplayEntries(group.orders || [])) {
            if (items.length >= VERIFY_DEFAULTS.top) break;
            if (order.current || !(order.attemptsDelta < 0)) continue;
            const key = this._orderRowKey(groupIndex, order);
            const row = this._orderVerifyRow(groupIndex, order);
            if (row) items.push({ key, row });
            else skipped.push({ key, reason: 'no raw row' });
        }
        return { items, skipped };
    }

    /**
     * Verify one loadout group's best orders from the Ability order section.
     * @param {number} groupIndex - Index into the section's groups
     * @returns {Promise<void>}
     * @private
     */
    async _verifyOrderGroup(groupIndex) {
        const section = this._upgradeOrderSection;
        if (!this._isVerifyLive('order', section)) return;
        const group = section.groups?.[groupIndex];
        if (!group) return;
        const { items, skipped } = this._orderVerifyPicks(groupIndex, group);
        console.debug('[LabSim] Order verify picks', {
            group: groupIndex,
            picked: items.map((item) => item.key),
            skipped,
        });
        await this._runLabVerify({ scope: 'order', items });
    }

    /**
     * Draw the Tune triggers results box from the live run and the verify verdicts.
     * @private
     */
    _drawTriggerResults() {
        const live = this._verifyLive.trigger;
        const resultsEl = this.panel?.querySelector('#mwi-labsim-trigger-results');
        if (!live || !resultsEl) return;
        resultsEl.innerHTML = renderLabTriggerResultsHtml(live.run, live.gameData, {
            states: this._verify.trigger,
            busy: Boolean(this._verify.running),
        });
        resultsEl.style.display = 'block';
        resultsEl.querySelectorAll('[data-lab-trigger-verify]').forEach((button) => {
            button.addEventListener('click', () => this._verifyTriggerGroup(Number(button.dataset.labTriggerVerify)));
        });
    }

    /**
     * Verify one loadout's trigger recommendation on fresh seeds.
     * @param {number} index - Index into the live run's groups
     * @returns {Promise<void>}
     * @private
     */
    async _verifyTriggerGroup(index) {
        const live = this._verifyLive.trigger;
        const group = live?.run?.groups?.[index];
        if (!group || !canVerifyTriggerResult(group.result) || !this.panel) return;
        if (
            this._upgradeRunning ||
            this._skillingRunning ||
            this._runStarting ||
            this.isRunning ||
            this._verify.running
        ) {
            this._setStatus('Wait for the current run to finish, then verify.');
            return;
        }
        if (this._forecastBlocks()) return;
        if (!this._stillSameCharacter(live.ownerId)) return;
        const frame = this._beginVerify(live.ownerId, false);
        const state = this._verify;
        state.running = { scope: 'trigger', keys: new Set([group.key]) };
        state.trigger.set(group.key, { running: true });
        this._setStatus(`Verifying ${group.name}'s trigger changes on fresh seeds. Stop cancels at any point.`);
        let out = null;
        let error = null;
        try {
            this._drawTriggerResults();
            out = await verifyTriggerChanges({
                result: group.result,
                conditions: group.conditions ?? null,
                seeds: VERIFY_DEFAULTS.seeds,
                hoursMultiplier: VERIFY_DEFAULTS.hoursMultiplier,
                abortSignal: () => !frame.isCurrent() || this._upgradeAborted,
                onProgress: frame.onProgress,
            });
        } catch (caught) {
            error = caught;
        }
        const current = frame.isCurrent();
        frame.finish();
        if (!current) return;
        const row = out?.rows?.[0] || null;
        let status;
        if (error) {
            console.error('[LabSimUI] Trigger verify failed:', error);
            state.trigger.set(group.key, { error: error.message });
            status = `Verify failed: ${error.message}`;
        } else if (out.refused) {
            state.trigger.set(group.key, { refused: out.refused });
            status = `Nothing to verify (${out.refused}).`;
        } else if (out.stopped && (!row || (row.verdict !== 'error' && !(row.seeds > 0)))) {
            // With no seed finished there is nothing to show (a cancelled simulation is no error row)
            state.trigger.delete(group.key);
            status = 'Verify stopped before any seed finished.';
        } else if (row?.verdict === 'error') {
            state.trigger.set(group.key, { row, error: row.error || out.error || 'unknown error' });
            status = `Verify failed: ${row.error || out.error || 'unknown error'}`;
        } else {
            state.trigger.set(group.key, {
                row,
                basis: out.basis,
                stopped: Boolean(out.stopped) && row.seeds < out.seeds,
            });
            status =
                `Verify: ${row.verdict === 'confirmed' ? 'confirmed' : row.verdict === 'worse' ? 'worse than the current triggers' : 'not confirmed'} ` +
                `(${row.seeds} fresh seeds)` +
                (out.stopped ? '. Stopped early; the partial result is marked.' : '.');
        }
        this._drawTriggerResults();
        this._setStatus(status);
    }

    /**
     * The element the Ability order section draws into, below the Upgrade results.
     * @returns {HTMLElement|null}
     * @private
     */
    _abilityOrderContainer() {
        return this.panel?.querySelector('#mwi-labsim-upgrade-order') || null;
    }

    /**
     * Draw (or clear) the Ability order section from `_upgradeOrderSection`. Kept apart from the Upgrade
     * results so a sort or a redraw of the table neither loses it nor is lost by it.
     * @private
     */
    _drawUpgradeAbilityOrder() {
        const el = this._abilityOrderContainer();
        if (!el) return;
        const section = this._upgradeOrderSection;
        if (!section) {
            el.innerHTML = '';
            el.style.display = 'none';
            this._orderViewDrawn = null;
            return;
        }
        this._orderViewDrawn = this._labView();
        el.style.display = 'block';
        el.innerHTML = this._renderLabAbilityOrderSection(section);
        this._wireLabAbilityOrder(el, () => this._drawUpgradeAbilityOrder());
        this._wireLabCards(el);
    }

    /**
     * The Include option's Ability order pass: every order of each loadout's ordinary abilities, simulated
     * against the fights the Targets scope named (the same fights, precision, hours, crates and buffs as the
     * rest of the run) and drawn as its own section. Stopping draws nothing, as it does for the table.
     * @param {Object} params
     * @param {Array<Object>} params.fights - The run's fights, `{ monsterHrid, monsterName, roomLevel, dto, loadoutName }`
     * @param {boolean} params.isSelf - Whether the loadouts are the live character's
     * @param {Array<Object>} [params.claimLoadouts] - Passed through to the analysis
     * @param {Object} params.gameData - Game data payload
     * @param {Array} params.crates - Selected crates
     * @param {number} params.hours - Simulated-hours ceiling
     * @param {Object} params.precision - Stopping rule
     * @param {Object} params.communityBuffs - Community buffs
     * @param {Array} params.labyrinthCombatBuffs - Token buffs
     * @param {number} params.startToken - `_runStartToken` of the run
     * @param {string} params.ownerId - Character the run began for
     * @param {boolean} params.orderOnly - Nothing else was checked, so the status line is this pass's alone
     * @param {Object|null} [params.savedAnalysis] - The run's own table result, handed back with the section
     * @returns {Promise<{analysis: Object, orderSection: Object}|undefined>} What the run remembers, or nothing when it stopped
     * @private
     */
    async _runUpgradeAbilityOrder({
        fights,
        isSelf,
        claimLoadouts,
        gameData,
        crates,
        hours,
        precision,
        communityBuffs,
        labyrinthCombatBuffs,
        startToken,
        ownerId,
        orderOnly,
        savedAnalysis = null,
    }) {
        const isCurrent = () =>
            startToken === this._runStartToken && Boolean(this.panel) && this._stillSameCharacter(ownerId);
        const built = buildCombatAbilityOrderCandidates(
            fights.map((fight) => fight.dto),
            gameData,
            isSelf
        );
        let section;
        let rawOrder = null;
        if (!built.candidates.length) {
            // Fewer than two orderable abilities in every loadout: nothing to simulate
            section = { groups: [] };
        } else {
            const eta = createEtaTracker();
            this._setStatus(
                `Checking ability orders across ${fights.length} fight${fights.length === 1 ? '' : 's'}. Stop cancels at any point.`
            );
            const raw = await runLabyrinthAllFightsAnalysis(
                {
                    fights,
                    crates,
                    hours,
                    precision,
                    communityBuffs,
                    labyrinthCombatBuffs,
                    modes: [],
                    extraCandidates: built.candidates,
                    claimLoadouts,
                },
                ({ current, total, description }) => {
                    if (!isCurrent() || this._upgradeAborted) return;
                    const fill = this.panel?.querySelector('#mwi-labsim-upgrade-progress-fill');
                    const text = this.panel?.querySelector('#mwi-labsim-upgrade-progress-text');
                    const { text: remaining } = eta.update(total > 0 ? current / total : 0);
                    if (fill) fill.style.width = `${Math.round((current / total) * 100)}%`;
                    if (text) {
                        text.textContent =
                            `${current} / ${total}` + (remaining ? ` · ${remaining}` : '') + `: ${description}`;
                    }
                },
                { abortSignal: () => !isCurrent() || this._upgradeAborted }
            );
            if (!isCurrent() || this._upgradeAborted) return;
            section = raw?.baseline
                ? extractAbilityOrderSection(raw, gameData).section || { groups: [], noResult: true }
                : { groups: [], noResult: true };
            rawOrder = raw;
        }
        this._upgradeOrderSection = section;
        if (rawOrder?.baseline && section.groups?.length)
            this._registerVerifyLive('order', { raw: rawOrder, section }, ownerId);
        this._drawUpgradeAbilityOrder();
        // The pass sets its own ending whether or not other sets ran first, so "Checking ability orders"
        // never outlives it. A stop is worded by the Stop button and an error by the caller
        const orders = section.groups.reduce((sum, group) => sum + group.orders.length, 0);
        const outcome = section.noResult
            ? 'Checking ability orders produced no results.'
            : section.groups.length
              ? `Ranked ${orders} ability order${orders === 1 ? '' : 's'} across ${fights.length} fight${fights.length === 1 ? '' : 's'}.`
              : 'Nothing to reorder: no loadout has two or more ordinary abilities.';
        this._setStatus(orderOnly ? outcome : `Upgrade analysis finished. ${outcome}`);
        // Remembered with the table so a reload brings the section back. An order-only run has no table, so
        // it is saved as an empty result set beside the section
        // A completed run saves whatever it found, an empty section included ("Nothing to reorder"): the
        // record is replaced whole, so skipping it would bring an older run's section back on reload
        // Handed back, not written: the run writes it once it has ended without a Stop
        return { analysis: savedAnalysis || { results: [] }, orderSection: section };
    }

    /**
     * Remember what a run found. Called once, after every pass, and never for a run Stop was pressed in at any
     * point: the remembered record stays what it was, and a run that never finishes (the page closes) has written
     * nothing, so the older record cannot be lost.
     * @param {{analysis: Object, orderSection?: Object}|null} pending - From the run's passes
     * @param {string|null} ownerId - Character the run began for
     * @private
     */
    _commitUpgradeSave(pending, ownerId) {
        if (!pending || this._upgradeAborted || !this._stillSameCharacter(ownerId)) return;
        const playerIndex = parseInt(this.panel.querySelector('#mwi-labsim-upgrade-player')?.value) || 0;
        this._saveLabUpgradeResults(pending.analysis, {
            characterName: (this._editor?.getPlayerInfo?.() || [])[playerIndex]?.name || null,
            ...(pending.orderSection ? { orderSection: pending.orderSection } : {}),
        });
    }

    /**
     * The Ability order section of the Upgrade results (the Include option): every simulated order of a loadout's ordinary
     * abilities ranked by expected attempts saved, the Lab's own measure, with the current order as a baseline
     * row. One block per loadout, because each loadout's orders are permutations of its own abilities (one
     * table would interleave unrelated sets under a single ranking). Orders cost nothing, so there is no Cost
     * or Per 1M column. The collapsed state and Show-all live in the saved swap options.
     * @param {{groups: Array<Object>, noResult?: boolean}} section - From `extractAbilityOrderSection`
     * @returns {string} HTML
     * @private
     */
    _renderLabAbilityOrderSection(section) {
        const groups = section.groups || [];
        const orderCount = groups.reduce((sum, g) => sum + g.orders.length, 0);
        const showAll = Boolean(this._swapOptions.orderShowAll);
        const top = LAB_ABILITY_ORDER_TOP;
        const sign = (v) => (v > 0 ? '+' : v < 0 ? '−' : '');
        const attemptsText = (v) => `${sign(v)}${Math.abs(v).toFixed(1)}`;
        const clearText = (v) => `${sign(v)}${Math.abs(v * 100).toFixed(2)}%`;
        const td =
            'padding:3px 6px; border-bottom:1px solid ' +
            GAME_COLORS.raised +
            '; white-space:nowrap; text-align:right;';
        const th = 'padding:3px 6px; text-align:right; border-bottom:1px solid #333; color:#888; font-weight:600;';
        const noteStyle = 'font-size:9px; margin-left:4px; padding:0 3px; border-radius:2px; vertical-align:middle;';
        const note = (text, color = '#aaa') =>
            `<div style="color:${color}; font-size:11px; margin:4px 0;">${text}</div>`;
        // The ± printed is the bar `significant` is judged on
        const bar = abilityOrderBar(section);
        const noiseText = (se) => (Number.isFinite(se) ? `±${(bar * se).toFixed(1)}` : UNKNOWN_TEXT);

        const bestOrderOf = (list) => list.find((o) => o.attemptsDelta < 0 && o.significant) || list[0] || null;
        // Verify: one button per loadout group, because each group is its own ranking of its own permutations
        // (one overall top 3 would be three orders of whichever loadout happens to lead, and the section already
        // keeps every loadout's orders apart)
        const verifyLive = this._isVerifyLive('order', section);
        const verifyRunning = this._verify.running;
        const verdictOf = (gi, order) => this._verify.order.get(this._orderRowKey(gi, order)) || null;
        // The confirmed order with the largest verified saving, the one the section should lead with
        const confirmedOf = (gi, orders) =>
            orders
                .map((o) => ({ order: o, verdict: verdictOf(gi, o) }))
                .filter((x) => x.verdict?.verdict === 'confirmed')
                .sort((a, b) => a.verdict.mean - b.verdict.mean)[0] || null;
        const asCards = this._labView() === 'cards';
        // One loadout's orders as cards: the current order is an unranked baseline card, the rest are ranked in the
        // order the table draws them. No per-card Verify: an order's verdict is judged inside its loadout's top
        // set, so the button above it verifies that set and the verdicts show on the cards
        const orderCards = (gi, group, allEntries) => {
            const running = this._verify.running;
            const list = allEntries.map((e) => {
                if (e.current) {
                    return {
                        row: null,
                        key: `order-current-${gi}`,
                        name: group.currentName,
                        baseline: true,
                        lines: [[figure('', 'Your current order: every order here is compared with it.', 'muted')]],
                    };
                }
                const verdict = verdictOf(gi, e);
                const rowKey = this._orderRowKey(gi, e);
                return {
                    row: e,
                    key: rowKey,
                    name: e.name,
                    headline: figure(
                        '\u0394Expected attempts',
                        attemptsText(e.attemptsDelta),
                        !e.significant ? 'muted' : signTone(e.attemptsDelta, { lowerIsBetter: true }),
                        'Change in expected attempts to clear this loadout\u2019s fights; negative is better'
                    ),
                    within: !e.significant,
                    lines: [
                        [
                            figure(
                                '\u0394Clear chance',
                                clearText(e.runClearDelta),
                                !e.significant ? 'muted' : signTone(e.runClearDelta),
                                'Change in the chance of clearing this loadout\u2019s fights in one go'
                            ),
                            figure('Noise', noiseText(e.attemptsDeltaNoise), 'muted', ORDER_NOISE_TITLE),
                        ],
                    ],
                    verdict: verdict ? { ...verdict, stopped: Boolean(verdict.partial) } : null,
                    verdictHtml: verdict ? verifyChipHtml(verdict, { partial: verdict.partial }) : '',
                    pending: Boolean(running?.scope === 'order' && running.keys.has(rowKey)),
                    offerVerify: false,
                };
            });
            return this._labCardsSection({
                section: `order-${gi}`,
                entries: list,
                results: section,
                redraw: () => this._drawUpgradeAbilityOrder(),
                emptyText: 'No orders to show.',
                order: true,
            });
        };
        const blocks = groups.map((group, gi) => {
            const orders = group.orders;
            // Best significant improving order; a noisy top must not hide a significant later one
            const best = bestOrderOf(orders);
            const confirmed = confirmedOf(gi, orders);
            let verdict = '';
            if (confirmed) {
                verdict = note(
                    `Confirmed on fresh seeds: ${escapeHtmlAttribute(confirmed.order.name)} (` +
                        `${attemptsText(confirmed.verdict.mean)} ${verifyAttemptsRange(confirmed.verdict)}).`,
                    '#4caf50'
                );
            } else if (!orders.length) {
                verdict = note('No other order of these abilities was reached.', '#888');
            } else if (best.attemptsDelta >= 0) {
                verdict = note('Your current order is already the best measured.', '#9ab');
            } else if (!best.significant) {
                verdict = note(
                    'Every order is within noise of your current one: none is clearly better, so keep it.',
                    '#9ab'
                );
            }
            const entries = orderDisplayEntries(orders);
            let kept = 0;
            const shown = showAll ? entries : entries.filter((e) => e.current || ++kept <= top);
            let rows = '';
            for (const e of shown) {
                if (e.current) {
                    rows +=
                        `<tr data-order-current style="background:rgba(120,150,190,0.08);">` +
                        `<td style="${td} text-align:left; white-space:normal; color:#e0e0e0;">${escapeHtmlAttribute(group.currentName)}` +
                        `<span style="${noteStyle} background:rgba(120,150,190,0.25); color:#9ab;">current</span></td>` +
                        `<td style="${td} color:#888;">baseline</td><td style="${td} color:#888;">—</td>` +
                        `<td style="${td} color:#888;">—</td></tr>`;
                    continue;
                }
                const color = !e.significant ? '#888' : e.attemptsDelta < 0 ? '#4caf50' : '#f44336';
                const clearColor = !e.significant
                    ? '#888'
                    : e.runClearDelta > 0
                      ? '#4caf50'
                      : e.runClearDelta < 0
                        ? '#f44336'
                        : '#888';
                rows +=
                    `<tr data-order-row>` +
                    `<td style="${td} text-align:left; white-space:normal; color:#e0e0e0;">${escapeHtmlAttribute(e.name)}` +
                    (e.significant
                        ? ''
                        : `<span style="${noteStyle} background:rgba(150,150,150,0.2); color:#999;" title="The change is inside the simulation’s own error">within noise</span>`) +
                    (verifyRunning?.scope === 'order' && verifyRunning.keys.has(this._orderRowKey(gi, e))
                        ? '<span data-verify-running style="color:#8ab4f8; font-size:10px; margin-left:6px;">verifying…</span>'
                        : verdictOf(gi, e)
                          ? verifyChipHtml(verdictOf(gi, e), { partial: verdictOf(gi, e).partial })
                          : '') +
                    `</td><td style="${td} color:${color};">${attemptsText(e.attemptsDelta)}</td>` +
                    `<td style="${td} color:${clearColor};">${clearText(e.runClearDelta)}</td>` +
                    `<td style="${td} color:#888;">${noiseText(e.attemptsDeltaNoise)}</td></tr>`;
            }
            const title =
                groups.length > 1
                    ? `<div style="color:#aaa; font-size:11px; margin-top:6px;">${escapeHtmlAttribute(group.loadoutName)}</div>`
                    : '';
            const verifyPicks = verifyLive ? this._orderVerifyPicks(gi, group).items.length : 0;
            const verifyBusy = Boolean(verifyRunning);
            const verifyButton =
                verifyLive && verifyPicks
                    ? `<div style="margin:4px 0;"><button data-order-verify="${gi}" ${verifyBusy ? 'disabled' : ''} ` +
                      `title="Re-run this loadout's best improving orders longer, on fresh paired seeds" ` +
                      `style="background:${GAME_COLORS.raised}; color:#8ab4f8; border:1px solid ${GAME_COLORS.border}; border-radius:3px; ` +
                      `padding:2px 8px; font-size:11px; cursor:${verifyBusy ? 'default' : 'pointer'}; font-family:inherit;">` +
                      `Verify top ${verifyPicks}</button>` +
                      `${verifyRunning?.scope === 'order' ? ' <span style="color:#8ab4f8; font-size:11px;">Verifying on fresh seeds… Stop cancels.</span>' : ''}</div>`
                    : '';
            // The group's orders as cards when that is the view; the verdict line and Verify top N above stay
            const tableHtml =
                `<div class="mwi-utable-wrap"><table style="width:100%; border-collapse:collapse; font-size:11px;"><thead><tr>` +
                `<th style="${th} text-align:left;">Order</th>` +
                `<th style="${th}" title="Change in expected attempts to clear this loadout’s fights; negative is better">ΔExpected attempts</th>` +
                `<th style="${th}" title="Change in the chance of clearing this loadout’s fights in one go">ΔClear chance</th>` +
                `<th style="${th}" title="${ORDER_NOISE_TITLE}">Noise</th></tr></thead>` +
                `<tbody>${rows}</tbody></table></div>`;
            const cardsHtml = asCards ? orderCards(gi, group, entries, shown) : '';
            return title + verdict + verifyButton + (asCards ? cardsHtml : tableHtml);
        });

        const bests = groups.map((g) => bestOrderOf(g.orders)).filter(Boolean);
        const improving = bests.filter((b) => b.attemptsDelta < 0 && b.significant);
        let summary;
        // A confirmed order outranks a merely significant one: it survived a longer run on fresh seeds
        const confirmedBests = groups.map((g, gi) => confirmedOf(gi, g.orders)).filter(Boolean);
        if (section.noResult) summary = 'no order measured';
        else if (!groups.length) summary = 'nothing to reorder';
        else if (!bests.length) summary = 'no order reached';
        else if (confirmedBests.length) {
            const winner = confirmedBests.reduce((a, b) => (b.verdict.mean < a.verdict.mean ? b : a));
            summary = `best confirmed ${attemptsText(winner.verdict.mean)} attempts`;
        } else if (improving.length) {
            const winner = improving.reduce((a, b) => (b.attemptsDelta < a.attemptsDelta ? b : a));
            summary = `best ${attemptsText(winner.attemptsDelta)} attempts`;
        } else if (bests.some((b) => b.attemptsDelta < 0)) summary = 'all within noise';
        else summary = 'current order is best';

        const body = groups.length
            ? blocks.join('')
            : note(
                  section.noResult
                      ? 'No ability order could be measured: the simulation returned no baseline.'
                      : 'Nothing to reorder: no loadout has two or more ordinary abilities.',
                  '#888'
              );
        const improvable = groups.some((g) => g.orders.some((o) => o.attemptsDelta < 0));
        let verifyNote = '';
        if (this._verify.notes.order) {
            verifyNote = `<div data-verify-note style="color:#9ab; font-size:11px; margin:4px 0;">${escapeHtmlAttribute(this._verify.notes.order)}</div>`;
        } else if (!verifyLive && improvable) {
            verifyNote =
                '<div data-verify-note style="color:' +
                GAME_COLORS.textDim +
                '; font-size:11px; margin:4px 0;">Verify: re-run the analysis to ' +
                'verify. A remembered result carries no simulation to re-measure.</div>';
        }
        const needsToggle = groups.some((g) => g.orders.length > top);
        const toggle = needsToggle
            ? `<button data-order-showall style="background:${GAME_COLORS.raised}; color:#8ab4f8; border:1px solid ${GAME_COLORS.border}; border-radius:3px; ` +
              `padding:2px 8px; font-size:11px; cursor:pointer; font-family:inherit; margin-top:6px;">` +
              `${showAll ? `Show top ${top}` : `Show all ${orderCount}`}</button>`
            : '';
        return (
            `<div id="mwi-labsim-order-section" style="margin-top:14px; padding:8px 10px; background:${GAME_COLORS.box}; ` +
            `border:1px solid ${GAME_COLORS.border}; border-radius:6px;">` +
            collapseHeaderHtml({
                key: 'abilityOrder',
                title: 'Ability order',
                summary,
                style: `color:${ACCENT}; font-size:12px; font-weight:600; margin-bottom:2px;`,
            }) +
            `<div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-bottom:6px;">Every order of each loadout’s ordinary abilities, ` +
            `simulated and ranked by expected attempts saved. Free to apply: set it in the game.</div>` +
            // An order-only run has no table above to switch from, so the section brings the switch itself
            (this._hasLiveUpgradeResults() ? '' : this._labViewSwitchHtml()) +
            verifyNote +
            body +
            toggle +
            `</div>`
        );
    }

    /**
     * Wire the Ability order section's collapse header and Show-all toggle. The collapsed state is part of the
     * saved Check a swap options; Show-all redraws the results through `redraw`.
     * @param {HTMLElement} container - The results element
     * @param {Function} redraw - Draws the results again
     * @private
     */
    _wireLabAbilityOrder(container, redraw) {
        const map = this._swapOptions.orderCollapsed ? { abilityOrder: true } : {};
        enhanceCollapsibles(container, map, () => {
            this._swapOptions.orderCollapsed = Boolean(map.abilityOrder);
            this._swapOptionChanged(['orderCollapsed']);
        });
        container.querySelectorAll('[data-order-verify]').forEach((button) => {
            button.addEventListener('click', () => this._verifyOrderGroup(Number(button.dataset.orderVerify)));
        });
        container.querySelector('[data-order-showall]')?.addEventListener('click', () => {
            this._swapOptions.orderShowAll = !this._swapOptions.orderShowAll;
            this._swapOptionChanged(['orderShowAll']);
            redraw();
        });
    }

    /**
     * Render the all-fights combat level analysis: candidates ranked by how
     * many expected combat attempts they save across the whole run (retrying
     * failed rooms), with a per-fight breakdown on click.
     * @private
     */
    _renderAllFightsResults(analysisResult, container, options = {}) {
        // The "Checked swaps" table above the generated one: the same columns,
        // sorting and per-fight breakdown, but no budget plan, no token section
        // and no CSV or status line, which belong to the generated run
        const checked = Boolean(options.checked);
        const baseline = analysisResult?.baseline;
        const results = analysisResult?.results;
        if (!baseline || !results?.length) {
            // With a baseline the fights did run, so the skip levels are fine and the note says what was missing
            const talismanNote = talismanNoteHtml(analysisResult);
            const why = baseline && talismanNote ? 'No upgrade found.' : NO_ALL_FIGHTS_RESULTS;
            container.innerHTML = checked
                ? ''
                : `<div style="color:#888; font-size:12px; padding:20px 0; text-align:center;">${why}</div>${talismanNote}`;
            this._viewRedraws.delete(checked ? 'checked-combat' : 'combat');
            if (!checked) {
                const note = [
                    analysisResult?.queuedNote?.trailer,
                    analysisResult?.unlearnableNote,
                    analysisResult?.unappliedNote,
                    analysisResult?.talismanNote,
                ]
                    .filter(Boolean)
                    .join(' ');
                this._setStatus('All-fights analysis produced no results.' + (note ? ` ${note}` : ''));
            }
            return;
        }

        // Kept so a header click can re-render without re-running the analysis
        if (!checked) {
            this._allFightsResult = analysisResult;
            this._allFightsContainer = container;
        }

        // Two currencies, two sections — the same split the Configure fight's
        // table makes. A token buff has no coin price at all, so it cannot share
        // a Cost column, a Per 1M column or the budget planner with the gear.
        // And a third for combat levels: they are paid for in grind time, so the
        // gear table's Cost and Per 1M columns have nothing to say about them
        const tokenResults = results.filter((r) => r.costType === 'token');
        const levelResults = checked ? [] : results.filter((r) => r.candidate?.type === 'combat_level');
        const goldResults = results.filter((r) => r.costType !== 'token' && !levelResults.includes(r));
        const levelsOnly = levelResults.length > 0 && !goldResults.length;

        const asCards = this._labView() === 'cards';
        const pct = (v) => `${(v * 100).toFixed(1)}%`;
        const deltaPct = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%`;
        const deltaColor = (v) => (v > 0.0001 ? '#4caf50' : v < -0.0001 ? '#f44336' : '#888');
        // Fewer expected attempts = better, so the good direction is negative
        const attemptsDeltaColor = (v) => (v < -0.05 ? '#4caf50' : v > 0.05 ? '#f44336' : '#888');
        const fmtAttempts = (v) => v.toFixed(1);
        // Per-million values run small — two decimals would print most of them
        // as 0.00, which reads as "no value" rather than "a modest one"
        const fmtPerMillion = (v) => (v >= 1 ? v.toFixed(2) : v >= 0.01 ? v.toFixed(3) : v.toPrecision(2));
        const fmtAttemptsDelta = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}`;
        const expectedTries = (winRate) => 1 / Math.max(winRate, 0.001);
        // Sticky needs an opaque background or rows scroll through the header.
        // The offset is the results pane's own padding, so the header parks flush
        // with the top of the scroll area rather than floating below it.
        const thStyle =
            'padding:4px 6px; text-align:left; border-bottom:1px solid #333; color:#888; font-weight:600; ' +
            'white-space:nowrap; position:sticky; top:-10px; z-index:2; background:' +
            GAME_COLORS.raisedMore +
            ';';
        const tdStyle = 'padding:4px 6px; border-bottom:1px solid ' + GAME_COLORS.raised + '; white-space:nowrap;';
        // Only the Upgrade name reflows; a two-piece swap label is long enough
        // to push every measured column off the panel if it is kept to one line
        const tdNameStyle =
            'padding:4px 6px; border-bottom:1px solid ' +
            GAME_COLORS.raised +
            '; white-space:normal; ' +
            'overflow-wrap:anywhere; line-height:1.4;';
        const bestDelta = Math.min(...goldResults.map((r) => r.attemptsDelta));
        const sharedStyles = {
            thStyle,
            tdStyle,
            tdNameStyle,
            fmtAttempts,
            fmtAttemptsDelta,
            attemptsDeltaColor,
            asCards,
            analysisResult,
        };

        // What each column sorts by, and which way round is "good" — clicking
        // Cost wants the cheapest first, clicking Avg ΔWin the biggest gain
        const SORTS = {
            upgrade: { get: (r) => r.candidate?.description || '', dir: 'asc' },
            cost: { get: (r) => r.cost, dir: 'asc' },
            perMillion: { get: (r) => r.attemptsSavedPerMillion, dir: 'desc' },
            attempts: { get: (r) => r.expectedAttempts, dir: 'asc' },
            attemptsDelta: { get: (r) => r.attemptsDelta, dir: 'asc' },
            rooms: { get: (r) => r.appliedFights ?? r.fights.length, dir: 'desc' },
            avgWinDelta: { get: (r) => r.avgWinDelta, dir: 'desc' },
        };
        const sort = checked ? this._checkedSwapSort : this._allFightsSort;
        const sorted = goldResults.slice();
        if (sort && SORTS[sort.key]) {
            const { get } = SORTS[sort.key];
            const sign = sort.dir === 'asc' ? 1 : -1;
            sorted.sort((a, b) => {
                const av = get(a);
                const bv = get(b);
                // A candidate with no coin price sorts last either way rather
                // than pretending to be free or infinitely expensive
                if (av === null || av === undefined) return bv === null || bv === undefined ? 0 : 1;
                if (bv === null || bv === undefined) return -1;
                if (typeof av === 'string') return sign * av.localeCompare(bv);
                return sign * (av - bv);
            });
        }
        const arrow = (key) => (sort?.key === key ? (sort.dir === 'asc' ? ' \u25B2' : ' \u25BC') : '');
        const th = (key, label, title) =>
            `<th data-af-sort="${key}" style="${thStyle} cursor:pointer; user-select:none;" title="${title}">` +
            `${label}${arrow(key)}</th>`;

        let html = checked
            ? this._checkedHeadingHtml('combat')
            : levelsOnly
              ? ''
              : this._renderBudgetPlan(goldResults, baseline);
        // A remembered all-targets table says so, as the single-fight table does
        if (!checked && this._restoredUpgradeAt) {
            html = this._restoredUpgradeNote(this._restoredUpgradeAt, this._restoredUpgradeMeta) + html;
        }
        if (!checked) html += this._labViewSwitchHtml() + talismanNoteHtml(analysisResult);
        html += `
            <div style="margin-bottom:8px; font-size:12px; color:#888;">
                Baseline: <span style="color:#e0e0e0; font-weight:700;">${fmtAttempts(baseline.expectedAttempts)}</span>
                expected combat attempts to clear all ${baseline.fights.length} fights
                <span style="color:${GAME_COLORS.textDim}; font-size:10px; margin-left:6px;">Σ 1/win rate per fight, at its skip level with its assigned loadout — retries included</span>
            </div>
            `;
        // Verify top N: the first rows of this table, in the order it is showing, that the analysis found improving
        const verifyPicks = checked ? [] : sorted.filter((r) => r.attemptsDelta < 0).slice(0, VERIFY_DEFAULTS.top);
        const verifyLive = !checked && this._isVerifyLive('all', analysisResult);
        if (!checked && !levelsOnly) html += this._allFightsVerifyBarHtml(analysisResult, verifyPicks);
        // A run of nothing but combat levels has no gear to table
        if (!levelsOnly && !asCards)
            html += `<div class="mwi-utable-wrap"><table style="width:100%; border-collapse:collapse; font-size:11px;">
            <thead><tr>
                ${th('upgrade', 'Upgrade', 'Sort by name')}
                ${th('cost', 'Cost', 'What it would cost in coins. Combat levels cost experience, not gold.')}
                ${th('perMillion', 'Per 1M', 'Attempts saved across a whole run per million coins spent — the value figure. Blank where there is no coin price; "pays for itself" where selling the replaced piece covers the purchase.')}
                ${th('attempts', 'Attempts', 'Expected combat attempts to clear every fight once (retrying failed rooms)')}
                ${th('attemptsDelta', 'ΔAttempts', ATTEMPTS_DELTA_TITLE)}
                ${th('rooms', 'Rooms', 'How many fights this upgrade actually reaches. A combat level is every fight; a piece of gear only the loadouts that wear what it replaces.')}
                ${th('avgWinDelta', 'Avg ΔWin', 'Average win rate change across the rooms it reaches')}
            </tr></thead><tbody>`;

        // The per-fight breakdown under a row, the same for gear and combat levels
        const fightBreakdown = (r) => {
            // A win rate at or under the floor is a fight never won: its 1000
            // tries is the floor's ceiling, not a measurement
            const never = (winRate) => !(winRate > 0.001); // the floor expectedTries clamps at
            const triesText = (winRate) => {
                if (never(winRate)) return 'never won';
                const tries = expectedTries(winRate);
                return tries >= 10 ? String(Math.round(tries)) : tries.toFixed(1);
            };
            const changed = [];
            const unchanged = [];
            for (let f = 0; f < r.fights.length; f++) {
                const fight = r.fights[f];
                const base = baseline.fights[f];
                // Changed means it shows as a non-zero number of points at one decimal
                const isChanged = fight.applied !== false && Math.round((fight.winRateDelta || 0) * 1000) !== 0;
                if (isChanged) changed.push({ fight, base });
                else unchanged.push({ fight, base });
            }
            changed.sort((x, y) => (y.fight.winRateDelta || 0) - (x.fight.winRateDelta || 0));

            let fightRows = '';
            for (const { fight, base } of changed) {
                const delta = fight.winRateDelta || 0;
                const pts = `${delta >= 0 ? '+' : ''}${(delta * 100).toFixed(1)} pts`;
                const tries = `${triesText(base.winRate)} → ${triesText(fight.winRate)}${never(fight.winRate) ? '' : ' tries'}`;
                const outcome =
                    `${pct(base.winRate)} → ${pct(fight.winRate)}
                        <span style="color:${deltaColor(delta)};">${pts}</span>
                        <span style="color:${GAME_COLORS.textDim};">· ${tries}` +
                    `${fight.replaced ? `, over ${fight.replaced}` : ''}${fight.note ? `, ${fight.note}` : ''}</span>`;
                fightRows += `<div data-fight-changed class="mwi-lab-fight" style="display:flex; justify-content:space-between; gap:10px; padding:2px 0;">
                    <span style="color:#aaa;">${simEntityLabelHtml(fight.monsterHrid, fight.monsterName)} <span style="color:${GAME_COLORS.textDim};">(Lv ${fight.roomLevel}, "${fight.loadoutName}")</span></span>
                    <span style="white-space:nowrap;">${outcome}</span>
                </div>`;
            }

            // Untouched rooms are named rather than dropped: "this upgrade
            // does nothing here" is an answer, and a fight missing from the
            // list looks like a fight that was not run
            if (unchanged.length) {
                const entries = unchanged.map(({ fight, base }) => ({
                    name: simEntityLabelHtml(fight.monsterHrid, fight.monsterName),
                    notInLoadout: fight.applied === false,
                    status: fight.applied === false ? fight.skipReason || 'not in this loadout' : null,
                    neverWon: never(base.winRate),
                    rate: never(base.winRate) ? 'never won' : pct(base.winRate),
                }));
                const first = entries[0];
                const allNever = entries.every((e) => e.neverWon);
                const allSkipped = first.notInLoadout && entries.every((e) => e.status === first.status);
                let shared = '';
                let list;
                if (allNever && !entries.some((e) => e.notInLoadout)) {
                    shared = ' (never won)';
                    list = entries.map((e) => e.name).join(', ');
                } else if (allSkipped) {
                    shared = ` (${first.status})`;
                    list = entries.map((e) => `${e.name} ${e.rate}`).join(', ');
                } else {
                    list = entries.map((e) => `${e.name}${e.status ? ` (${e.status})` : ''} ${e.rate}`).join(', ');
                }
                fightRows += `<div data-fights-unchanged style="color:${GAME_COLORS.textDim}; padding:2px 0; white-space:normal; overflow-wrap:anywhere;">Unchanged in ${unchanged.length} ${unchanged.length === 1 ? 'fight' : 'fights'}${shared}: ${list}</div>`;
            }
            return fightRows;
        };
        sharedStyles.fightBreakdown = fightBreakdown;

        // Every cell of a gear row, worked out once: the table draws them in cells and the cards print the same text
        const cellsOf = (r) => {
            const isBest = r.attemptsDelta === bestDelta && bestDelta < -0.05;
            // A dash rather than a zero where there is no coin price: a combat
            // level is not free, it is paid for in experience, and a zero here
            // would read as "costs nothing" instead of "not a coin question"
            // Negative is real: a swap whose sold piece brings back more than
            // the new one costs is a credit, not a row with no price
            const cost =
                r.cost > 0
                    ? formatKMB(r.cost)
                    : r.cost === 0
                      ? 'free'
                      : Number.isFinite(r.cost)
                        ? `+${formatKMB(-r.cost)} back`
                        : '—';
            // How many rooms it reaches — a sword upgrade is only about the
            // loadouts carrying that sword, and a row that does not say so
            // reads as an upgrade to the whole run
            const reach = r.appliedFights ?? r.fights.length;
            const total = r.fights.length;
            const perGold =
                r.attemptsSavedPerMillion === null
                    ? '—'
                    : r.attemptsSavedPerMillion === Infinity
                      ? 'pays for itself'
                      : `${r.attemptsSavedPerMillion >= 0 ? '' : '−'}${fmtPerMillion(Math.abs(r.attemptsSavedPerMillion))}`;
            // A change smaller than the sampling error of the sims behind it has
            // not been measured — coloring it green sells an upgrade on noise
            const measured = r.significant !== false;
            const noise = attemptsRangeHtml(r.attemptsDeltaNoise);
            return { isBest, cost, reach, total, perGold, measured, noise };
        };

        if (!levelsOnly && !asCards)
            sorted.forEach((r, i) => {
                const { isBest, cost, reach, total, perGold, measured, noise } = cellsOf(r);
                const attemptsStyle = isBest ? 'color:#4caf50; font-weight:700;' : '';
                html += `<tr style="cursor:pointer; color:#e0e0e0;" data-allfights-row="${i}">
                <td style="${tdNameStyle}${measured ? '' : ' opacity:0.55;'}">${simCandidateLabelHtml(r.candidate)}${talismanTagHtml(r.candidate)}${upgradeRequirementHtml(r)}${rowActionsInlineHtml(combatSimUI.upgradeRowActionsHtml(r))}${
                    checked ? '' : this._verifyRowHtml('all', this._allRowKey(r), 'data-af-verify', i, verifyLive)
                }</td>
                <td style="${tdStyle} color:#aaa;">${cost}</td>
                <td style="${tdStyle} color:${measured && r.attemptsSavedPerMillion > 0 ? '#4caf50' : '#888'}; font-weight:600;">${perGold}</td>
                <td style="${tdStyle} ${attemptsStyle}">${fmtAttempts(r.expectedAttempts)}</td>
                <td style="${tdStyle} color:${measured ? attemptsDeltaColor(r.attemptsDelta) : '#666'}; ${isBest && measured ? 'font-weight:700;' : ''}"
                    title="${measured ? '' : 'Smaller than the simulation’s own error — not a measured gain'}">${fmtAttemptsDelta(r.attemptsDelta)}${noise}</td>
                <td style="${tdStyle} color:${reach === total ? '#888' : '#8ab4f8'};">${reach} / ${total}</td>
                <td style="${tdStyle} color:${deltaColor(r.avgWinDelta)};">${deltaPct(r.avgWinDelta)}</td>
            </tr>`;

                // Per-fight breakdown (hidden until the row is clicked)
                const fightRows = fightBreakdown(r);
                html += `<tr data-allfights-detail="${i}" style="display:none;">
                <td colspan="7" style="padding:6px 12px; background:${GAME_COLORS.raised}; border-bottom:1px solid #222; font-size:11px;">
                    ${rowActionsDetailHtml(combatSimUI.upgradeRowActionsHtml(r))}${goldExactHtml(r.cost, null)}${this._renderAllFightsCostExplanation(r)}${fightRows}${this._renderAllFightsNotes(r)}</td>
            </tr>`;
            });

        if (!levelsOnly && !asCards) html += '</tbody></table></div>';
        const levelSorted = checked ? [] : this._sortedLevelRows(levelResults);
        // The gear rows as cards, in the order the table sorted them
        const redrawAll = () =>
            this._renderAllFightsResults(checked ? analysisResult : this._allFightsResult, container, {
                ...options,
                quiet: true,
            });
        if (!levelsOnly && asCards) {
            html += this._allFightsGearCards({
                sorted,
                analysisResult,
                checked,
                sort,
                cellsOf,
                verifyLive,
                redraw: redrawAll,
                SORTS,
                fmtAttempts,
                fmtAttemptsDelta,
                deltaPct,
                fightBreakdown,
            });
        }
        sharedStyles.redraw = redrawAll;
        if (!checked) html += this._renderAllFightsLevelSection(levelSorted, sharedStyles);
        if (!checked) html += this._renderAllFightsTokenSection(tokenResults, sharedStyles);
        container.innerHTML = (combatSimUI.upgradeCostNoteHtml?.() ?? '') + html;
        this._registerViewRedraw(checked ? 'checked-combat' : 'combat', container, redrawAll);
        this._wireLabCards(container);
        if (checked) this._wireCheckedHeading('combat', container);
        else this._wireRememberedClear(container);

        if (!checked)
            this._addCsvExport(container, 'labsim-all-fights', () => ({
                columns: [
                    { key: 'upgrade', label: 'Upgrade' },
                    { key: 'type', label: 'Type' },
                    { key: 'cost', label: 'Cost' },
                    { key: 'perMillion', label: 'Attempts saved per 1M' },
                    { key: 'attempts', label: 'Expected attempts' },
                    { key: 'attemptsDelta', label: 'Change in attempts' },
                    { key: 'attemptsNoise', label: 'Change std error' },
                    { key: 'measured', label: 'Above noise' },
                    { key: 'roomsApplied', label: 'Rooms reached' },
                    { key: 'roomsTotal', label: 'Rooms total' },
                    { key: 'avgWinDelta', label: 'Avg win rate change' },
                    { key: 'tokenCost', label: 'Token cost' },
                    { key: 'levelScore', label: 'Combat levels score' },
                ],
                // Raw numbers rather than the formatted cells: a spreadsheet cannot
                // sort "1.2B" or sum "+0.32%". Both sections, since a spreadsheet
                // has no trouble holding two currencies in two columns.
                rows: [...sorted, ...levelSorted, ...tokenResults].map((r) => ({
                    upgrade: r.candidate?.description || '',
                    type: csvUpgradeKind(r),
                    cost: wholeCoins(r.cost),
                    // Infinity does not survive a spreadsheet; the credit-funded
                    // row's value figure is its (negative) cost column
                    perMillion: r.attemptsSavedPerMillion === Infinity ? null : (r.attemptsSavedPerMillion ?? null),
                    attempts: r.expectedAttempts,
                    attemptsDelta: r.attemptsDelta,
                    attemptsNoise: r.attemptsDeltaNoise ?? null,
                    measured: r.significant !== false,
                    roomsApplied: r.appliedFights ?? r.fights.length,
                    roomsTotal: r.fights.length,
                    avgWinDelta: r.avgWinDelta,
                    tokenCost: r.tokenCost ?? null,
                    levelScore: isLevelRow(r) && r.score > 0 ? r.score : null,
                })),
            }));

        container.querySelector('[data-af-verify-top]')?.addEventListener('click', () => {
            this._runLabVerify({
                scope: 'all',
                items: verifyPicks.map((row) => ({ key: this._allRowKey(row), row })),
            });
        });
        container.querySelectorAll('[data-af-verify]').forEach((button) => {
            button.addEventListener('click', (event) => {
                // The row itself toggles its per-fight breakdown
                event.stopPropagation();
                const row = sorted[Number(button.dataset.afVerify)];
                if (row) this._runLabVerify({ scope: 'all', items: [{ key: this._allRowKey(row), row }] });
            });
        });
        container.querySelectorAll('[data-allfights-row]').forEach((row) => {
            row.addEventListener('click', () => {
                const detail = container.querySelector(`[data-allfights-detail="${row.dataset.allfightsRow}"]`);
                if (detail) {
                    detail.style.display = detail.style.display === 'none' ? 'table-row' : 'none';
                }
            });
        });
        container.querySelectorAll('[data-allfights-level-row]').forEach((row) => {
            row.addEventListener('click', () => {
                const detail = container.querySelector(
                    `[data-allfights-level-detail="${row.dataset.allfightsLevelRow}"]`
                );
                if (detail) {
                    detail.style.display = detail.style.display === 'none' ? 'table-row' : 'none';
                }
            });
        });
        container.querySelectorAll('[data-af-level-sort]').forEach((header) => {
            header.addEventListener('click', () => {
                const key = header.dataset.afLevelSort;
                const standing = this._allFightsLevelSort || LEVEL_SORT_DEFAULT;
                this._allFightsLevelSort =
                    standing.key === key
                        ? { key, dir: standing.dir === 'asc' ? 'desc' : 'asc' }
                        : { key, dir: LEVEL_SORTS[key].dir };
                this._renderAllFightsResults(this._allFightsResult, container, options);
            });
        });
        container.querySelectorAll('[data-allfights-token-row]').forEach((row) => {
            row.addEventListener('click', () => {
                const detail = container.querySelector(
                    `[data-allfights-token-detail="${row.dataset.allfightsTokenRow}"]`
                );
                if (detail) {
                    detail.style.display = detail.style.display === 'none' ? 'table-row' : 'none';
                }
            });
        });

        if (checked) {
            combatSimUI.wireUpgradeRowActions(container, 'LabSimUI');
        } else {
            this._wireBudgetPlan(container, goldResults, baseline);
        }

        container.querySelectorAll('[data-af-sort]').forEach((header) => {
            header.addEventListener('click', () => {
                const key = header.dataset.afSort;
                // Second click on the same column reverses it; a new column
                // starts at whichever end of it is the good news
                const standing = checked ? this._checkedSwapSort : this._allFightsSort;
                const next =
                    standing?.key === key
                        ? { key, dir: standing.dir === 'asc' ? 'desc' : 'asc' }
                        : { key, dir: SORTS[key].dir };
                if (checked) this._checkedSwapSort = next;
                else this._allFightsSort = next;
                this._renderAllFightsResults(checked ? analysisResult : this._allFightsResult, container, options);
            });
        });

        // A redraw for a verdict leaves the status line to the verify run that caused it
        if (checked || options.quiet) return;
        const budget = analysisResult.budget;
        // Carried by the result itself (saved with it), so a restored or cloned redraw keeps it
        const queuedNote = analysisResult.queuedNote || null;
        this._setStatus(
            `All-fights analysis ${budget?.stopped ? 'stopped' : 'complete'}: ${results.length} upgrades across ${baseline.fights.length} fights` +
                (queuedNote?.included
                    ? `, including ${queuedNote.included} queued swap${queuedNote.included === 1 ? '' : 's'}`
                    : '') +
                (budget?.sims
                    ? `, ${budget.sims.toLocaleString()} simulations${budget.stopped ? ' run before Stop' : ''}`
                    : '') +
                (budget?.reduced
                    ? ` at ${Math.round(budget.trialScale * 100)}% of the ${budget.requestedHours}h per fight — every fight simulated, win rates noisier.`
                    : '.') +
                describeArchetypes(analysisResult.archetypes) +
                describeInertSkips(analysisResult.skippedInert) +
                (analysisResult.unlearnableNote ? ` ${analysisResult.unlearnableNote}` : '') +
                (analysisResult.unappliedNote ? ` ${analysisResult.unappliedNote}` : '') +
                (this._houseScanNote ? ` House rooms: ${this._houseScanNote}.` : '') +
                (queuedNote?.trailer ? ` ${queuedNote.trailer}` : '')
        );
    }

    /**
     * The combat-level rows of a whole-run table, scored and in the order the
     * Combat levels table sorts them. Scoring writes `score` onto the rows, so
     * the CSV export reads the same figure the table shows.
     *
     * @param {Array<Object>} levelResults - Rows whose candidate is a combat level
     * @returns {Array<Object>} The same rows, sorted
     * @private
     */
    _sortedLevelRows(levelResults) {
        if (!levelResults?.length) return [];
        combatSimUI.applyScoreScale(levelResults, combatSimUI.DEFAULT_LEVEL_SCORE_SCALE, {
            metrics: LEVEL_SCORE_METRICS,
            keys: LEVEL_SCORE_METRICS.map((metric) => metric.key),
        });
        const sort = this._allFightsLevelSort || LEVEL_SORT_DEFAULT;
        const { get } = LEVEL_SORTS[sort.key] || LEVEL_SORTS[LEVEL_SORT_DEFAULT.key];
        const sign = sort.dir === 'asc' ? 1 : -1;
        return levelResults.slice().sort((a, b) => {
            const av = get(a);
            const bv = get(b);
            // A row with no figure in the column sorts last whichever way round
            const aMissing = av === null || av === undefined || !(typeof av === 'string' || Number.isFinite(av));
            const bMissing = bv === null || bv === undefined || !(typeof bv === 'string' || Number.isFinite(bv));
            if (aMissing || bMissing) return aMissing === bMissing ? 0 : aMissing ? 1 : -1;
            if (typeof av === 'string') return sign * av.localeCompare(bv);
            return sign * (av - bv);
        });
    }

    /**
     * The combat levels of a whole-run table, as their own section.
     *
     * Levels are not bought, so the gear table's Cost and Per 1M columns have
     * nothing to say about them. They are paid for in grind time instead, and
     * the figure that ranks them is how many hours of that grind each expected
     * attempt saved costs. Modelled on the Combat Sim's Combat levels table.
     *
     * @param {Array<Object>} levelRows - Scored, sorted level rows (`_sortedLevelRows`)
     * @param {Object} styles - The shared cell styles and formatters
     * @returns {string} HTML, empty when the run ranked no combat levels
     * @private
     */
    _renderAllFightsLevelSection(levelRows, styles) {
        if (!levelRows?.length) return '';
        const { thStyle, tdStyle, tdNameStyle, fmtAttemptsDelta, attemptsDeltaColor, fightBreakdown } = styles;
        const sort = this._allFightsLevelSort || LEVEL_SORT_DEFAULT;
        const arrow = (key) => (sort.key === key ? (sort.dir === 'asc' ? ' \u25B2' : ' \u25BC') : '');
        const th = (key, label, title) =>
            `<th data-af-level-sort="${key}" style="${thStyle} cursor:pointer; user-select:none;" title="${title}">` +
            `${label}${arrow(key)}</th>`;
        const deltaPct = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%`;
        const deltaColor = (v) => (v > 0.0001 ? '#4caf50' : v < -0.0001 ? '#f44336' : '#888');
        const scoreTitle =
            combatSimUI.scoreScaleTitle(combatSimUI.DEFAULT_LEVEL_SCORE_SCALE, 'Attempts saved and Avg \u0394Win') +
            ' Both columns count equally.';
        const bestDelta = Math.min(...levelRows.map((r) => r.attemptsDelta));

        // Every cell of a level row, worked out once: the table draws them in cells and the cards print the same text
        const levelCellsOf = (r) => {
            const measured = r.significant !== false;
            const noise = attemptsRangeHtml(r.attemptsDeltaNoise);
            const reach = r.appliedFights ?? r.fights.length;
            const total = r.fights.length;
            const scoreColor = combatSimUI.scoreValueColor(r.score);
            const isBest = r.attemptsDelta === bestDelta && bestDelta < -0.05;
            return { measured, noise, reach, total, scoreColor, isBest };
        };

        const levelIntro = `<div style="color:${ACCENT}; font-size:12px; font-weight:600; margin-bottom:2px;">Combat levels</div>
            <div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-bottom:6px;">
                Levels can't be bought, so these are ranked by the attempts they save and the win rate they add, not
                against the gold costs above. Each row is one step on its own \u2014 they don't stack.
            </div>`;
        if (styles.asCards) {
            return (
                `<div style="margin-top:14px; padding:8px 10px; background:${GAME_COLORS.box}; border:1px solid ${GAME_COLORS.border}; border-radius:6px;">` +
                `${levelIntro}${this._allFightsLevelCards({ levelRows, levelCellsOf, styles, sort, deltaPct, scoreTitle })}</div>`
            );
        }

        let html = `<div style="margin-top:14px; padding:8px 10px; background:${GAME_COLORS.box}; border:1px solid ${GAME_COLORS.border}; border-radius:6px;">
            ${levelIntro}
            <div class="mwi-utable-wrap"><table style="width:100%; border-collapse:collapse; font-size:11px;">
            <thead><tr>
                ${th('skill', 'Skill', 'Sort by name')}
                ${th('attemptsDelta', '\u0394Attempts', ATTEMPTS_DELTA_TITLE)}
                ${th('rooms', 'Rooms', 'How many fights this reaches. A combat level is every fight.')}
                ${th('avgWinDelta', 'Avg \u0394Win', 'Average win rate change across the rooms it reaches')}
                <th data-af-level-sort="score" style="${thStyle} cursor:pointer; user-select:none; color:${ACCENT};" title="${scoreTitle}">Score<br>${combatSimUI.scoreDepthLabel(combatSimUI.DEFAULT_LEVEL_SCORE_SCALE)}${arrow('score')}</th>
            </tr></thead><tbody>`;

        levelRows.forEach((r, i) => {
            const { measured, noise, reach, total, scoreColor, isBest } = levelCellsOf(r);

            html += `<tr style="cursor:pointer; color:#e0e0e0;" data-allfights-level-row="${i}">
                <td style="${tdNameStyle}${measured ? '' : ' opacity:0.55;'}">${simCandidateLabelHtml(r.candidate)}</td>
                <td style="${tdStyle} color:${measured ? attemptsDeltaColor(r.attemptsDelta) : '#666'}; ${isBest && measured ? 'font-weight:700;' : ''}"
                    title="${measured ? '' : 'Smaller than the simulation\u2019s own error \u2014 not a measured gain'}">${fmtAttemptsDelta(r.attemptsDelta)}${noise}</td>
                <td style="${tdStyle} color:${reach === total ? '#888' : '#8ab4f8'};">${reach} / ${total}</td>
                <td style="${tdStyle} color:${deltaColor(r.avgWinDelta)};">${deltaPct(r.avgWinDelta)}</td>
                <td style="${tdStyle}${scoreColor ? ` color:${scoreColor};` : ''}" data-level-score>${combatSimUI.formatScore(r.score)}</td>
            </tr>
            <tr data-allfights-level-detail="${i}" style="display:none;">
                <td colspan="5" style="padding:6px 12px; background:${GAME_COLORS.raised}; border-bottom:1px solid #222; font-size:11px;">
                    ${this._renderAllFightsCostExplanation(r)}${fightBreakdown(r)}${this._renderAllFightsNotes(r)}</td>
            </tr>`;
        });
        return html + '</tbody></table></div></div>';
    }

    /**
     * The labyrinth token buffs, as their own section of a whole-run table.
     *
     * A section rather than more rows in the gear table, for the reason the
     * Configure fight has always split them: the two are paid for in different
     * currencies. A token buff has no coin price, so it cannot share a Cost
     * column, it cannot be ranked on attempts-per-million, and it cannot be
     * planned around by a budget in gold. What it can be ranked on is its own
     * currency, which is what the last column does.
     *
     * Unsorted by the table's own header clicks: those belong to the gear table
     * above, and four rows sorted by the analysis's own best-first order need no
     * affordance of their own.
     *
     * @param {Array<Object>} tokenResults - Rows with `costType === 'token'`
     * @param {Object} styles - The shared cell styles and formatters
     * @returns {string} HTML, empty when the run ranked no token buffs
     * @private
     */
    _renderAllFightsTokenSection(tokenResults, styles) {
        if (!tokenResults?.length) return '';
        const { thStyle, tdStyle, tdNameStyle, fmtAttempts, fmtAttemptsDelta, attemptsDeltaColor } = styles;
        const deltaPct = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%`;
        const perTokens = (v) =>
            v === null ? '—' : v >= 1 ? v.toFixed(2) : v >= 0.01 ? v.toFixed(3) : v.toPrecision(2);

        const tokenIntro = `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin:14px 0 4px;">Labyrinth Token Buffs</div>
            <div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-bottom:4px;">Bought once with labyrinth tokens and paid
                for in every room, so each is simulated against every fight and aggregated exactly like a combat
                level. Ranked in tokens rather than coins, and left out of the budget plan above, which is a plan
                in gold.</div>`;
        const fightRowsOf = (r) =>
            r.fights
                .map(
                    (fight) => `<div style="display:flex; justify-content:space-between; gap:10px; padding:2px 0;">
                        <span style="color:#aaa;">${simEntityLabelHtml(fight.monsterHrid, fight.monsterName)}
                            <span style="color:${GAME_COLORS.textDim};">(Lv ${fight.roomLevel}, "${fight.loadoutName}")</span></span>
                        <span style="white-space:nowrap; color:#888;">${(fight.winRate * 100).toFixed(1)}%
                            <span style="color:${fight.winRateDelta > 0.0001 ? '#4caf50' : fight.winRateDelta < -0.0001 ? '#f44336' : '#888'};">(${deltaPct(fight.winRateDelta || 0)})</span></span>
                    </div>`
                )
                .join('');
        if (styles.asCards) {
            return tokenIntro + this._allFightsTokenCards({ tokenResults, styles, perTokens, fightRowsOf, deltaPct });
        }

        let html = `${tokenIntro}
            <div class="mwi-utable-wrap"><table style="width:100%; border-collapse:collapse; font-size:11px;">
            <thead><tr>
                <th style="${thStyle}">Upgrade</th>
                <th style="${thStyle}" title="Labyrinth tokens for this level">Tokens</th>
                <th style="${thStyle}" title="Attempts saved across a whole run per 100 tokens spent — the value figure, in the currency these are actually bought with">Per 100</th>
                <th style="${thStyle}" title="Expected combat attempts to clear every fight once (retrying failed rooms)">Attempts</th>
                <th style="${thStyle}" title="${ATTEMPTS_DELTA_TITLE}">ΔAttempts</th>
                <th style="${thStyle}" title="Average win rate change across every fight — a token level reaches all of them">Avg ΔWin</th>
            </tr></thead><tbody>`;

        tokenResults.forEach((r, i) => {
            const measured = r.significant !== false;
            const noise = attemptsRangeHtml(r.attemptsDeltaNoise);
            html += `<tr style="cursor:pointer; color:#e0e0e0;" data-allfights-token-row="${i}">
                <td style="${tdNameStyle}${measured ? '' : ' opacity:0.55;'}">${simCandidateLabelHtml(r.candidate)}</td>
                <td style="${tdStyle} color:#aaa;">${Number.isFinite(r.tokenCost) ? shortFigure(r.tokenCost) : UNKNOWN_TEXT}</td>
                <td style="${tdStyle} color:${measured && r.attemptsSavedPerHundredTokens > 0 ? '#4caf50' : '#888'}; font-weight:600;">${perTokens(r.attemptsSavedPerHundredTokens ?? null)}</td>
                <td style="${tdStyle}">${fmtAttempts(r.expectedAttempts)}</td>
                <td style="${tdStyle} color:${measured ? attemptsDeltaColor(r.attemptsDelta) : '#666'};"
                    title="${measured ? '' : 'Smaller than the simulation’s own error — not a measured gain'}">${fmtAttemptsDelta(r.attemptsDelta)}${noise}</td>
                <td style="${tdStyle} color:${r.avgWinDelta > 0.0001 ? '#4caf50' : r.avgWinDelta < -0.0001 ? '#f44336' : '#888'};">${deltaPct(r.avgWinDelta)}</td>
            </tr>`;

            const fightRows = fightRowsOf(r);
            html += `<tr data-allfights-token-detail="${i}" style="display:none;">
                <td colspan="6" style="padding:6px 12px; background:${GAME_COLORS.raised}; border-bottom:1px solid #222; font-size:11px;">
                    ${exactFiguresHtml([{ label: 'Tokens', value: r.tokenCost, unit: 'tokens' }])}${fightRows}</td>
            </tr>`;
        });

        return html + '</tbody></table></div>';
    }

    /**
     * The notes a row's own numbers cannot carry.
     *
     * The forced armor swaps are priced without crediting the resale of what
     * they replace, because the labyrinth wants every element kept — a gross
     * price that reads as an overcharge unless the row says why. And a pooled
     * ability swap is measured at a different level in every loadout it reaches,
     * which the description no longer states now that it is one row for the
     * whole run.
     *
     * @param {Object} result - One all-fights result row
     * @returns {string} HTML, empty where there is nothing to add
     * @private
     */
    _renderAllFightsNotes(result) {
        const notes = [];
        const explanation = this._renderAllFightsCostExplanation(result);
        // The breakdown names what is kept rather than sold itself; the note below is for a row it could not draw
        const kept = explanation ? null : result.costDetail?.kept;
        if (kept?.length) {
            const text = keptResaleText(
                kept,
                result.costDetail.keptValue,
                result.candidate?.checkedSwap ? KEPT_REASON_CHECKED : KEPT_REASON_LABYRINTH,
                (value) => formatKMB(Math.round(value))
            );
            if (text) notes.push(text);
        }
        if (result.candidate?.caveat) notes.push(result.candidate.caveat);
        // How a hand-checked swap was priced: context, not a task caveat
        if (result.candidate?.pricingNote) notes.push(result.candidate.pricingNote);
        const noteHtml = notes
            .map(
                (note) =>
                    `<div style="color:#8ab4f8; margin-top:6px; white-space:normal; line-height:1.4;">${note}</div>`
            )
            .join('');
        return noteHtml;
    }

    /**
     * Where an all-fights row's Cost cell comes from: which basis priced it, the enhancement path or the
     * purchase and resale behind it, and the total. Drawn from the row's own `costDetail`, and only when
     * that detail lands on the same figure as the cell, because an explanation of a different number is
     * worse than none.
     * @param {Object} result - One all-fights result row
     * @returns {string} HTML, empty where the row has nothing to explain
     * @private
     */
    _renderAllFightsCostExplanation(result) {
        const candidate = result?.candidate;
        if (result?.costType === 'token') return '';
        const line = (text, color = '#aaa') => `<div style="color:${color}; font-size:11px;">${text}</div>`;
        if (isTalismanCandidate(candidate)) {
            return `<div data-cost-explanation style="margin-top:6px;">${this._talismanDetailHtml(result)}</div>`;
        }
        if (candidate?.noPurchase) {
            return `<div data-cost-explanation style="margin-top:6px;">${line(
                'Buys nothing: this uses what you already have, so the cost is 0.',
                '#888'
            )}</div>`;
        }
        const detail = result?.costDetail;
        if (!detail || detail.guild) return '';
        const cost = result.cost;
        const net = detail.net;
        const agrees =
            (net !== undefined && cost == null && net == null) ||
            (Number.isFinite(cost) && Number.isFinite(net) && Math.abs(cost - net) <= 1);
        if (!agrees) return '';

        const checkedSwap = Boolean(candidate?.checkedSwap);
        const keptReason = checkedSwap ? KEPT_REASON_CHECKED : KEPT_REASON_LABYRINTH;
        const lines = compactCostLines(detail, {
            showAcquisitionComparison: config.getSettingValue('upgradeAdvisor_compareRoutes', false),
            basisTitle: detail.sharedRoute?.applied ? undefined : COST_SOURCES[detail.source]?.title,
            keptWhy: checkedSwap
                ? 'a loadout this swap does not reach still wears it'
                : 'the labyrinth needs every set',
            keptTitle: `Resale is deliberately not credited ${keptReason}`,
            fromLevel: candidate?.currentLevel ?? 0,
            toLevel: candidate?.upgradeLevel,
            isEnhancement: candidate?.type === 'enhancement',
            kind: candidate?.type,
        });
        if (lines.length === 0) return '';
        const colors = { main: '#aaa', kept: '#8ab4f8', warn: '#ff9800' };
        const html = lines
            .map((entry) => {
                const tip = entry.title ? ` title="${escapeHtmlAttribute(entry.title)}"` : '';
                const text = entry.plainText ? escapeHtmlAttribute(entry.text) : entry.text;
                return `<div${tip} style="color:${colors[entry.tone] || '#aaa'}; font-size:11px; white-space:normal; line-height:1.4;">${text}</div>`;
            })
            .join('');
        return `<div data-cost-explanation style="margin-top:6px;">${html}</div>`;
    }

    /**
     * What a talisman row costs and how to read its gain.
     * @param {Object} result - A result row whose candidate is a talisman one
     * @returns {string} HTML
     * @private
     */
    _talismanDetailHtml(result) {
        const line = (text, color) =>
            `<div style="color:${color}; font-size:11px; white-space:normal; line-height:1.4;">${escapeHtmlAttribute(text)}</div>`;
        const note = talismanRowNote(result.candidate);
        return (
            line(talismanCostSentence(result.candidate, result.cost ?? null), '#aaa') +
            (note ? line(note.title, '#8ab4f8') : '')
        );
    }

    /**
     * The all-fights gear table as cards, in the order the table sorted its rows. Every figure is the table
     * cell's own text (`cellsOf`); Rank by writes the sort a header click would; Verify is the table's per-row
     * Verify, for the live generated table only.
     * @param {Object} ctx - Pieces of `_renderAllFightsResults`
     * @returns {string} HTML
     * @private
     */
    _allFightsGearCards({
        sorted,
        analysisResult,
        checked,
        sort,
        cellsOf,
        verifyLive,
        redraw,
        SORTS,
        fmtAttempts,
        fmtAttemptsDelta,
        deltaPct,
        fightBreakdown,
    }) {
        const bestDir = Object.fromEntries(Object.entries(SORTS).map(([key, value]) => [key, value.dir]));
        const running = this._verify.running;
        const lead = sort?.key;
        const columns = [
            {
                key: 'cost',
                label: 'Cost',
                band: 'face',
                html: (r) => dashToUnknown(cellsOf(r).cost),
                title: 'What it would cost in coins. Combat levels cost experience, not gold.',
            },
            {
                key: 'perMillion',
                label: 'Per 1M',
                band: 'face',
                html: (r) => dashToUnknown(cellsOf(r).perGold),
                tone: (r) => (cellsOf(r).measured && r.attemptsSavedPerMillion > 0 ? 'good' : 'muted'),
                title: 'Attempts saved across a whole run per million coins spent — the value figure. Unknown where there is no coin price; "pays for itself" where selling the replaced piece covers the purchase.',
            },
            {
                key: 'attempts',
                label: 'Attempts',
                band: 'face',
                html: (r) => fmtAttempts(r.expectedAttempts),
                tone: (r) => (cellsOf(r).isBest ? 'good' : 'neutral'),
                title: 'Expected combat attempts to clear every fight once (retrying failed rooms)',
            },
            {
                key: 'rooms',
                label: 'Rooms',
                band: 'face',
                html: (r) => `${cellsOf(r).reach} / ${cellsOf(r).total}`,
                tone: (r) => (cellsOf(r).reach === cellsOf(r).total ? 'muted' : 'neutral'),
                title: 'How many fights this upgrade actually reaches. A combat level is every fight; a piece of gear only the loadouts that wear what it replaces.',
            },
            {
                key: 'attemptsDelta',
                label: 'ΔAttempts',
                band: 'delta',
                html: (r) => `${fmtAttemptsDelta(r.attemptsDelta)}${cellsOf(r).noise}`,
                tone: (r) =>
                    cellsOf(r).measured ? signTone(r.attemptsDelta, { lowerIsBetter: true, epsilon: 0.05 }) : 'muted',
                title: ATTEMPTS_DELTA_TITLE,
            },
            {
                key: 'avgWinDelta',
                label: 'Avg ΔWin',
                band: 'delta',
                html: (r) => deltaPct(r.avgWinDelta),
                tone: (r) => signTone(r.avgWinDelta, { epsilon: 0.0001 }),
                title: 'Average win rate change across the rooms it reaches',
            },
        ];
        const entries = labCardEntries({
            rows: sorted,
            columns,
            headKey: lead,
            fallbackHead: 'attemptsDelta',
            nameOf: (r) => r.candidate.description,
            nameHtmlOf: (r) => simCandidateLabelHtml(r.candidate),
            keyOf: (r) => this._allRowKey(r),
            extra: (r) => {
                const rowKey = this._allRowKey(r);
                const verdict = checked ? null : this._verify.all.get(rowKey) || null;
                const cells = cellsOf(r);
                return {
                    notesHtml: talismanTagHtml(r.candidate) + upgradeRequirementHtml(r),
                    actionsHtml: combatSimUI.upgradeRowActionsHtml(r),
                    detailHtml: `${goldExactHtml(r.cost, null)}${this._renderAllFightsCostExplanation(r)}<div>${fightBreakdown(r)}</div>${this._renderAllFightsNotes(r)}`,
                    // The sampling-error note is about the attempts figures only
                    within: !cells.measured && (!lead || lead === 'attemptsDelta' || lead === 'perMillion'),
                    unpriced: !Number.isFinite(r.cost),
                    offerVerify: !checked,
                    canVerify: verifyLive,
                    verifyLabel: 'Attempts',
                    pending: Boolean(running?.scope === 'all' && running.keys.has(rowKey)),
                    verdict: verdict ? { ...verdict, stopped: Boolean(verdict.partial) } : null,
                    verdictHtml: verdict ? verifyChipHtml(verdict, { partial: verdict.partial }) : '',
                };
            },
        });
        const setSort = (next) => {
            if (checked) this._checkedSwapSort = next;
            else this._allFightsSort = next;
        };
        return this._labCardsSection({
            section: checked ? 'afc-gold' : 'af-gold',
            entries,
            results: analysisResult,
            redraw,
            emptyText: 'No upgrades to show.',
            rank: {
                options: [
                    // No sort in force: the analysis's own order, which no column header names
                    { key: '', label: 'Analysis order' },
                    { key: 'upgrade', label: 'Name' },
                    { key: 'cost', label: 'Cost' },
                    { key: 'perMillion', label: 'Per 1M' },
                    { key: 'attempts', label: 'Attempts' },
                    { key: 'attemptsDelta', label: 'ΔAttempts' },
                    { key: 'rooms', label: 'Rooms' },
                    { key: 'avgWinDelta', label: 'Avg ΔWin' },
                ],
                state: sort || null,
                bestDir,
                apply: (key) => setSort(SORTS[key] ? { key, dir: SORTS[key].dir } : null),
                bestFirst: () => {
                    if (sort?.key && SORTS[sort.key]) setSort({ key: sort.key, dir: SORTS[sort.key].dir });
                },
            },
        });
    }

    /**
     * The Combat levels rows as cards, in the order the level table sorted them.
     * @param {Object} ctx - Pieces of `_renderAllFightsLevelSection`
     * @returns {string} HTML
     * @private
     */
    _allFightsLevelCards({ levelRows, levelCellsOf, styles, sort, deltaPct, scoreTitle }) {
        const { fmtAttemptsDelta, redraw, analysisResult, fightBreakdown } = styles;
        const bestDir = Object.fromEntries(Object.entries(LEVEL_SORTS).map(([key, value]) => [key, value.dir]));
        const lead = sort.key;
        const columns = [
            {
                key: 'score',
                label: 'Score',
                band: 'face',
                html: (r) => combatSimUI.formatScore(r.score),
                title: scoreTitle,
            },
            {
                key: 'rooms',
                label: 'Rooms',
                band: 'face',
                html: (r) => `${levelCellsOf(r).reach} / ${levelCellsOf(r).total}`,
                tone: (r) => (levelCellsOf(r).reach === levelCellsOf(r).total ? 'muted' : 'neutral'),
                title: 'How many fights this reaches. A combat level is every fight.',
            },
            {
                key: 'attemptsDelta',
                label: 'ΔAttempts',
                band: 'delta',
                html: (r) => `${fmtAttemptsDelta(r.attemptsDelta)}${levelCellsOf(r).noise}`,
                tone: (r) =>
                    levelCellsOf(r).measured
                        ? signTone(r.attemptsDelta, { lowerIsBetter: true, epsilon: 0.05 })
                        : 'muted',
                title: ATTEMPTS_DELTA_TITLE,
            },
            {
                key: 'avgWinDelta',
                label: 'Avg ΔWin',
                band: 'delta',
                html: (r) => deltaPct(r.avgWinDelta),
                tone: (r) => signTone(r.avgWinDelta, { epsilon: 0.0001 }),
                title: 'Average win rate change across the rooms it reaches',
            },
        ];
        const entries = labCardEntries({
            rows: levelRows,
            columns,
            headKey: lead,
            fallbackHead: 'score',
            nameOf: (r) => r.candidate.description,
            nameHtmlOf: (r) => simCandidateLabelHtml(r.candidate),
            keyOf: (r) => `level:${r.candidate.description}`,
            extra: (r) => ({
                detailHtml: `${this._renderAllFightsCostExplanation(r)}<div>${fightBreakdown(r)}</div>${this._renderAllFightsNotes(r)}`,
                within: !levelCellsOf(r).measured && ['attemptsDelta', 'score'].includes(lead),
                offerVerify: false,
            }),
        });
        return this._labCardsSection({
            section: 'af-levels',
            entries,
            results: analysisResult,
            redraw,
            emptyText: 'No combat levels to show.',
            rank: {
                options: [
                    { key: 'skill', label: 'Skill name' },
                    { key: 'attemptsDelta', label: 'ΔAttempts' },
                    { key: 'rooms', label: 'Rooms' },
                    { key: 'avgWinDelta', label: 'Avg ΔWin' },
                    { key: 'score', label: 'Score' },
                ],
                state: sort,
                bestDir,
                apply: (key) => {
                    this._allFightsLevelSort = { key, dir: LEVEL_SORTS[key].dir };
                },
                bestFirst: () => {
                    if (LEVEL_SORTS[sort.key])
                        this._allFightsLevelSort = { key: sort.key, dir: LEVEL_SORTS[sort.key].dir };
                },
            },
        });
    }

    /**
     * The labyrinth token buffs as cards, in the order the analysis ranked them (the token table has no sort of
     * its own). Priced in tokens, never coins.
     * @param {Object} ctx - Pieces of `_renderAllFightsTokenSection`
     * @returns {string} HTML
     * @private
     */
    _allFightsTokenCards({ tokenResults, styles, perTokens, fightRowsOf, deltaPct }) {
        const { fmtAttempts, fmtAttemptsDelta, redraw, analysisResult } = styles;
        const measuredOf = (r) => r.significant !== false;
        const noiseOf = (r) => attemptsRangeHtml(r.attemptsDeltaNoise);
        const columns = [
            {
                key: 'tokens',
                label: 'Tokens',
                band: 'face',
                html: (r) => (Number.isFinite(r.tokenCost) ? shortFigure(r.tokenCost) : UNKNOWN_TEXT),
                title: 'Labyrinth tokens for this level, not coins.',
            },
            {
                key: 'per100',
                label: 'Per 100',
                band: 'face',
                html: (r) => dashToUnknown(perTokens(r.attemptsSavedPerHundredTokens ?? null)),
                tone: (r) => (measuredOf(r) && r.attemptsSavedPerHundredTokens > 0 ? 'good' : 'muted'),
                title: 'Attempts saved across a whole run per 100 tokens spent — the value figure, in the currency these are actually bought with',
            },
            {
                key: 'attempts',
                label: 'Attempts',
                band: 'face',
                html: (r) => fmtAttempts(r.expectedAttempts),
                title: 'Expected combat attempts to clear every fight once (retrying failed rooms)',
            },
            {
                key: 'attemptsDelta',
                label: 'ΔAttempts',
                band: 'delta',
                html: (r) => `${fmtAttemptsDelta(r.attemptsDelta)}${noiseOf(r)}`,
                tone: (r) =>
                    measuredOf(r) ? signTone(r.attemptsDelta, { lowerIsBetter: true, epsilon: 0.05 }) : 'muted',
                title: ATTEMPTS_DELTA_TITLE,
            },
            {
                key: 'avgWinDelta',
                label: 'Avg ΔWin',
                band: 'delta',
                html: (r) => deltaPct(r.avgWinDelta),
                tone: (r) => signTone(r.avgWinDelta, { epsilon: 0.0001 }),
                title: 'Average win rate change across every fight — a token level reaches all of them',
            },
        ];
        const entries = labCardEntries({
            rows: tokenResults,
            columns,
            headKey: 'attemptsDelta',
            fallbackHead: 'attemptsDelta',
            nameOf: (r) => r.candidate.description,
            nameHtmlOf: (r) => simCandidateLabelHtml(r.candidate),
            keyOf: (r) => `token:${r.candidate.description}`,
            extra: (r) => ({
                detailHtml: `${exactFiguresHtml([{ label: 'Tokens', value: r.tokenCost, unit: 'tokens' }])}<div>${fightRowsOf(r)}</div>`,
                within: !measuredOf(r),
                offerVerify: false,
            }),
        });
        return this._labCardsSection({
            section: 'af-tokens',
            entries,
            results: analysisResult,
            redraw,
            emptyText: 'No token buffs to show.',
        });
    }

    /** @private */
    /**
     * Restore the last Upgrade-tab results after a refresh, when the option is on
     * and a fresh run has not already drawn its own. Fire-and-forget from panel
     * open; draws into the (possibly hidden) Upgrade tab so the results are there
     * when the tab is next shown.
     *
     * `replace` is a sync pull's: the table on screen is itself a restored one (no analysis has
     * started on this panel), so it gives way to the pulled set, and a pulled clear empties it.
     * An analysis started while the read was out owns the panel, replace or not, and nothing is drawn.
     * @param {{replace?: boolean}} [options] - Replace a restored table already shown
     * @private
     */
    async _restoreUpgradeResults({ replace = false } = {}) {
        try {
            const panel = this.panel;
            const container = panel?.querySelector('#mwi-labsim-upgrade-results');
            if (!container || (this._hasDrawnResults(container) && !replace)) return;
            // The read is scoped to whoever is current now; captured so a switch while it is out is noticed
            const ownerId = dataManager.getCurrentCharacterId();
            const payload = await loadUpgradeResults(LAB_UPGRADE_RESULTS_KEY);
            // A teardown while the read was out (a character switch) rebuilt the panel: this payload is the
            // departing panel's, and its banner state and order section must not land on the new one
            if (this.panel !== panel || !this._stillSameCharacter(ownerId)) return;
            // Whatever the read's kind: an analysis (an order-only one draws no table to notice) that started
            // or finished while it was out owns the panel, and the older saved payload must not paint over it
            if (this._upgradeRunning || this._upgradeRunStarted) return;
            if (!payload) {
                if (replace && this.panel && (this._hasDrawnResults(container) || this._upgradeOrderSection)) {
                    this._restoredUpgradeAt = null;
                    this._restoredUpgradeMeta = null;
                    container.innerHTML = '';
                    this._upgradeOrderSection = null;
                    this._drawUpgradeAbilityOrder();
                }
                return;
            }
            if (!this.panel || (this._hasDrawnResults(container) && !replace)) return;
            this._restoredUpgradeAt = payload.savedAt || null;
            this._restoredUpgradeMeta = {
                characterName: payload.characterName || null,
                pricingLabel: payload.pricingLabel || null,
            };
            // An order-only run saved no table, only its section
            // A combined all-fights run saved its own table, marked, and draws with the renderer the run used
            // The object itself is what is remembered, so a fresh analysis (another object) never counts as it
            this._rememberedLabResults = payload.data?.results?.length ? payload.data : null;
            if (payload.data?.results?.length && payload.data.allFights) {
                this._renderAllFightsResults(payload.data, container);
            } else if (payload.data?.results?.length) this._renderUpgradeResults(payload.data, container);
            else container.innerHTML = '';
            // A payload from before the section was remembered carries none
            this._upgradeOrderSection = judgeAbilityOrders(payload.orderSection);
            this._rememberedOrderSection = this._upgradeOrderSection;
            this._drawUpgradeAbilityOrder();
        } catch (error) {
            console.error('[LabSimUI] Restoring upgrade results failed:', error);
        }
    }

    /**
     * A quiet banner saying the shown results are remembered from a previous run.
     * @param {number} savedAt - Epoch ms the results were saved
     * @returns {string} HTML
     * @private
     */
    _restoredUpgradeNote(savedAt, meta = null) {
        const when = savedAt ? new Date(savedAt).toLocaleString() : 'a previous session';
        // A payload from before the name was stored renders the old sentence.
        // No zone half here - the lab is the zone
        const who = meta?.characterName ? escapeHtmlAttribute(meta.characterName) : null;
        // Costs were read at the pricing the run was saved under; said when that is no longer the one set
        const pricedUnder = meta?.pricingLabel || null;
        const pricingNow = config.getPricingModeDisplayLabel?.() || null;
        const repriced =
            pricedUnder && pricingNow && pricedUnder !== pricingNow
                ? ` Costs were priced at ${escapeHtmlAttribute(pricedUnder)}; prices are now set to ` +
                  `${escapeHtmlAttribute(pricingNow)}.`
                : '';
        return (
            `<div style="margin:0 0 8px; padding:5px 8px; font-size:11px; color:#9ab; display:flex; ` +
            `align-items:center; justify-content:space-between; gap:8px; ` +
            `background:rgba(120,150,190,0.10); border:1px solid rgba(120,150,190,0.25); border-radius:5px;">` +
            `<span>Showing results remembered from ${when}${who ? ` — ${who}` : ''}. Run a new analysis to refresh them.${repriced}</span>` +
            `<button data-clear-remembered-upgrade title="Forget these remembered results. Does not affect a running analysis." ` +
            `style="flex:0 0 auto; background:transparent; color:#9ab; border:1px solid rgba(120,150,190,0.4); ` +
            `border-radius:3px; padding:1px 6px; font-size:10px; cursor:pointer; font-family:inherit;">Clear</button>` +
            `</div>`
        );
    }

    /**
     * Remember a Lab upgrade result for this character, stamped with the pricing its costs were read at.
     * @param {Object} analysis - The result set to save
     * @param {Object} meta - `{ characterName, orderSection? }`
     * @private
     */
    _saveLabUpgradeResults(analysis, meta) {
        saveUpgradeResults(LAB_UPGRADE_RESULTS_KEY, analysis, {
            ...meta,
            pricingLabel: config.getPricingModeDisplayLabel?.() || null,
        });
    }

    /**
     * Wire the remembered-run banner's Clear button. It forgets the saved run (a dated empty record, so a sync still
     * carries the clear) and takes the remembered table, banner and Ability order section off the screen. An
     * analysis that took the panel while the write was out is left as it is, and so is its save.
     * @param {HTMLElement} container - The results container the banner was drawn into
     * @private
     */
    _wireRememberedClear(container) {
        const clearBtn = container.querySelector('[data-clear-remembered-upgrade]');
        if (!clearBtn) return;
        clearBtn.addEventListener('click', async () => {
            clearBtn.disabled = true;
            // Who clicked, named before the write: a character switch while it is out rebuilds the panel, and
            // the arriving one's restored table is not this click's to clear
            const panel = this.panel;
            const ownerId = dataManager.getCurrentCharacterId();
            await clearUpgradeResults(LAB_UPGRADE_RESULTS_KEY);
            if (this.panel !== panel || !this._stillSameCharacter(ownerId)) return;
            if (this._upgradeRunning || this._upgradeRunStarted) return;
            this._restoredUpgradeAt = null;
            this._restoredUpgradeMeta = null;
            this._rememberedLabResults = null;
            this._rememberedOrderSection = null;
            this._upgradeOrderSection = null;
            container.innerHTML = '';
            this._viewRedraws.delete('single');
            this._viewRedraws.delete('combat');
            this._drawUpgradeAbilityOrder();
            // The footer still described the run that drew the table
            if (
                this._activeTab === 'upgrade' &&
                !(this.isRunning || this._runStarting || this._skillingRunning || this._upgradeRunning)
            ) {
                this._setStatus(LAB_IDLE_STATUS);
            }
        });
    }

    _renderUpgradeResults(analysisResult, container) {
        const results = analysisResult?.results;
        if (!results || !results.length) {
            // The house note matters most here: an empty table is exactly where
            // "every combat room is already at the cap" reads as "nothing to buy"
            const note = this._houseScanNote ? ` House rooms: ${this._houseScanNote}.` : '';
            container.innerHTML =
                '<div style="color:#888; font-size:12px; padding:20px 0; text-align:center;">No upgrade candidates found.' +
                (note
                    ? `<div style="margin-top:6px; color:${GAME_COLORS.textDim}; font-size:11px;">${note.trim()}</div>`
                    : '') +
                '</div>' +
                talismanNoteHtml(analysisResult);
            this._viewRedraws.delete('single');
            const talismanNote = analysisResult?.talismanNote ? ` ${analysisResult.talismanNote}` : '';
            this._setStatus(`No upgrade candidates found.${note}${talismanNote}`);
            return;
        }

        // The second ranking pass, when it was run. Its columns are added to the
        // token and gold tables; the community rows are ranked on experience and
        // never touched whether a room is cleared, so they get none.
        const roomLevels = analysisResult?.roomLevels || null;
        const targetFloor = Math.max(0, Math.floor(Number(roomLevels?.targetFloor) || 0));

        const tokenResults = results.filter((r) => r.costType === 'token');
        const goldResults = results.filter((r) => r.costType === 'gold');
        const communityResults = results.filter((r) => r.costType === 'community');
        const thStyle =
            'text-align:right; padding:4px; color:#888; border-bottom:1px solid #333; cursor:pointer; user-select:none;';
        const thLeftStyle =
            'text-align:left; padding:4px; color:#888; border-bottom:1px solid #333; cursor:pointer; user-select:none;';
        // Numbers right-align and never wrap; only the Upgrade name reflows —
        // the same division the combat sim's table makes, and what stops a
        // two-piece swap label ("Royal Nature Robe Top +7 + Royal Nature Robe
        // Bottoms +7 → …") from running off the edge of the panel on one line
        const tdStyle = 'padding:3px 4px; text-align:right; white-space:nowrap;';
        const tdNameStyle =
            'padding:3px 4px; color:#e0e0e0; text-align:left; white-space:normal; ' +
            'overflow-wrap:anywhere; line-height:1.4;';

        // Pre-compute row data for sorting
        const tokenRows = tokenResults.map((r) => {
            let rateVal, deltaVal, rateStr;

            if (r.metricType === 'clearRate') {
                rateVal = (r.clearRate || 0) * 100;
                deltaVal = (r.clearRateDelta || 0) * 100;
                rateStr = rateVal.toFixed(1) + '%';
            } else {
                rateVal = (r.winRate || 0) * 100;
                deltaVal = (r.winRateDelta || 0) * 100;
                rateStr = rateVal.toFixed(2) + '%';
            }

            const deltaColor = deltaVal > 0 ? '#4caf50' : deltaVal < 0 ? '#f44336' : '#888';
            const deltaStr = (deltaVal >= 0 ? '+' : '') + deltaVal.toFixed(2) + '%';

            const tokenCost = r.tokenCost || 0;
            const tokensPerPct = deltaVal > 0 ? Math.round(tokenCost / deltaVal) : Infinity;
            const tokensPerPctStr = deltaVal > 0 ? shortFigure(tokensPerPct) : '\u2014';

            const levels = roomLevels ? roomLevelCells(r, roomLevels) : null;

            return {
                ...(levels
                    ? {
                          roomLevelDelta: levels.delta,
                          roomLevelStr: levels.deltaStr,
                          roomLevelColor: levels.deltaColor,
                          floorVal: levels.floor,
                          floorStr: levels.floorStr,
                          levelTitle: levels.title,
                          reachesTarget: levels.reachesTarget,
                      }
                    : {}),
                desc: r.candidate?.description || '',
                candidate: r.candidate,
                // The column says "Rate"; which rate it is depends on how the row was measured
                rateLabel: r.metricType === 'clearRate' ? 'Clear rate' : 'Win rate',
                // Whatever handoff buttons the shared builder emits for this
                // row — never a hand-picked subset of them, so a button added
                // to the combat sim's rows turns up here without being asked for
                actions: combatSimUI.upgradeRowActionsHtml(r),
                tokenCost,
                // Short in the cell; the whole number is in the expanded row
                tokenCostStr: tokenCost ? shortFigure(tokenCost) : '—',
                exactHtml: exactFiguresHtml([
                    { label: 'Tokens', value: tokenCost, unit: 'tokens' },
                    { label: 'Tokens/1%', value: tokensPerPct, unit: 'tokens' },
                ]),
                rateVal,
                rateStr,
                deltaVal,
                deltaStr,
                deltaColor,
                tokensPerPct,
                tokensPerPctStr,
            };
        });

        const goldRows = goldResults.map((r) => {
            const delta = (r.winRateDelta || 0) * 100;
            const deltaColor = delta > 0 ? '#4caf50' : delta < 0 ? '#f44336' : '#888';
            const winRate = (r.winRate || 0) * 100;
            // A free talisman row ranks on value only when its gain cleared the sampling error
            const unmeasuredFree = isFreeTalismanRow(r.candidate, r.cost) && r.significant === false;
            const goldPerPct = unmeasuredFree ? Infinity : goldPerPercent(r.cost, delta);

            const levels = roomLevels ? roomLevelCells(r, roomLevels) : null;

            return {
                ...(levels
                    ? {
                          roomLevelDelta: levels.delta,
                          roomLevelStr: levels.deltaStr,
                          roomLevelColor: levels.deltaColor,
                          floorVal: levels.floor,
                          floorStr: levels.floorStr,
                          levelTitle: levels.title,
                          reachesTarget: levels.reachesTarget,
                      }
                    : {}),
                result: r,
                desc: r.candidate?.description || '',
                candidate: r.candidate,
                actions: combatSimUI.upgradeRowActionsHtml(r),
                // Unpriced sorts last rather than as the cheapest thing on the
                // table, which is where `r.cost || 0` put a combat level
                cost: Number.isFinite(r.cost) ? r.cost : Infinity,
                costKnown: Number.isFinite(r.cost),
                // A shrine row priced on part of its bill (tokens with no rate) or a guess at it says so
                costStr: partialCostMarkHtml(r, goldCostCell(r.cost, r.costDetail)),
                winRate,
                winRateStr: winRate.toFixed(2) + '%',
                deltaVal: delta,
                deltaStr: (delta >= 0 ? '+' : '') + delta.toFixed(2) + '%',
                deltaColor,
                goldPerPct,
                goldPerPctStr: unmeasuredFree ? '—' : markUnlessDash(r, goldPerPctCell(r.cost, delta)),
                // The cells print the short form; sorting above reads `cost` and `goldPerPct`, never these
                exactHtml: goldExactHtml(r.cost, goldPerPct),
            };
        });

        // Neither community buff a combat fight reads can change whether it is
        // won, so the clear-chance columns stay at the baseline and the row is
        // read on what it does move: experience per attempt. The same treatment
        // the Skilling tab gives the Experience token, for the same reason.
        const communityRows = communityResults.map((r) => {
            const xpDelta = r.xpPerRoomDelta || 0;
            return {
                desc: r.candidate?.description || '',
                candidate: r.candidate,
                cowbellCost: r.cowbellCost ?? Infinity,
                cowbellCostStr: r.cowbellCost == null ? '\u2014' : shortFigure(r.cowbellCost) + '/min',
                exactHtml: exactFiguresHtml([{ label: 'Cowbells', value: r.cowbellCost, unit: 'per minute' }]),
                xpPerRoom: r.xpPerRoom || 0,
                xpPerRoomStr: (r.xpPerRoom || 0).toFixed(1),
                xpDelta,
                xpDeltaStr: Math.abs(xpDelta) > 1e-9 ? (xpDelta >= 0 ? '+' : '') + xpDelta.toFixed(1) : '\u2014',
                xpDeltaColor: xpDelta > 0 ? '#4caf50' : '#888',
            };
        });

        // Sort state
        // With the room-level pass on, the table opens on the currency it was
        // asked for. The cost-efficiency columns are untouched and one click
        // away, so nothing that was on this table has changed meaning.
        const sortState = {
            token: roomLevels ? { key: 'roomLevelDelta', dir: 'desc' } : { key: 'tokensPerPct', dir: 'asc' },
            gold: roomLevels ? { key: 'roomLevelDelta', dir: 'desc' } : { key: 'goldPerPct', dir: 'asc' },
            community: { key: 'xpDelta', dir: 'desc' },
        };

        const arrow = (dir) => (dir === 'asc' ? ' \u25B2' : ' \u25BC');

        /**
         * The Levels and Floor cells, empty when the pass was not run.
         * @param {Object} row - A prepared token or gold row
         * @returns {string} HTML
         */
        const roomLevelCellsHtml = (row) => {
            if (!roomLevels) return '';
            const reached = row.reachesTarget ? ' font-weight:700;' : '';
            const floorColor = row.reachesTarget ? '#4caf50' : '#888';
            return (
                `<td style="${tdStyle} color:${row.roomLevelColor}; font-weight:600;" title="${escapeHtmlAttribute(row.levelTitle)}">${row.roomLevelStr}</td>` +
                `<td style="${tdStyle} color:${floorColor};${reached}" title="${escapeHtmlAttribute(row.levelTitle)}">${row.floorStr}</td>`
            );
        };

        const renderTokenTable = () => {
            const s = sortState.token;
            const th = (label, key, align) => {
                const style = align === 'left' ? thLeftStyle : thStyle;
                const ind = s.key === key ? arrow(s.dir) : '';
                return `<th data-sort-key="${key}" data-table="token" style="${style}">${label}${ind}</th>`;
            };

            let html = `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Token Upgrades</div>`;
            html +=
                '<div class="mwi-utable-wrap"><table style="width:100%; border-collapse:collapse; font-size:11px; margin-bottom:12px;">';
            html += `<thead><tr>
                ${th('Upgrade', 'desc', 'left')}
                ${th('Tokens', 'tokenCost', 'right')}
                ${th('Rate', 'rateVal', 'right')}
                ${th('Delta', 'deltaVal', 'right')}
                ${roomLevels ? th('Levels', 'roomLevelDelta', 'right') : ''}
                ${roomLevels ? th('Floor', 'floorVal', 'right') : ''}
                ${th('Tokens/1%', 'tokensPerPct', 'right')}
            </tr></thead><tbody>`;

            tokenRows.forEach((row, i) => {
                // A token row has no detail of its own: one with actions or a large figure gets a detail row
                // that holds only those, so the buttons leave the name cell and the whole number is one tap away
                const hasActions = Boolean(row.actions);
                const hasDetail = hasActions || Boolean(row.exactHtml);
                html += `<tr style="border-bottom:1px solid #1a1a1a;${hasDetail ? ' cursor:pointer;' : ''}"${
                    hasDetail ? ` class="mwi-ract-row" data-token-row="${i}"` : ''
                }>
                    <td style="${tdNameStyle}">${simCandidateLabelHtml(row.candidate)}${row.requirementHtml || ''}${rowActionsInlineHtml(row.actions)}</td>
                    <td style="${tdStyle} color:#ccc;">${row.tokenCostStr}</td>
                    <td style="${tdStyle} color:#ccc;">${row.rateStr}</td>
                    <td style="${tdStyle} color:${row.deltaColor}; font-weight:600;">${row.deltaStr}</td>
                    ${roomLevelCellsHtml(row)}
                    <td style="${tdStyle} color:#888;">${row.tokensPerPctStr}</td>
                </tr>`;
                if (hasDetail) {
                    // Not `mwi-ract-only`: that class keeps a row closed at wide widths, and the exact figures
                    // are wanted at every width
                    html += `<tr${row.exactHtml ? '' : ' class="mwi-ract-only"'} data-token-detail="${i}" style="display:none;">
                    <td colspan="${roomLevels ? 7 : 5}" style="padding:6px 10px; background:${GAME_COLORS.raised}; border-bottom:1px solid #222;">
                        ${rowActionsDetailHtml(row.actions)}${row.exactHtml}
                    </td>
                </tr>`;
                }
            });
            html += '</tbody></table></div>';
            return html;
        };

        const renderGoldTable = () => {
            const s = sortState.gold;
            const th = (label, key, align) => {
                const style = align === 'left' ? thLeftStyle : thStyle;
                const ind = s.key === key ? arrow(s.dir) : '';
                return `<th data-sort-key="${key}" data-table="gold" style="${style}">${label}${ind}</th>`;
            };

            let html = `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Gold Upgrades</div>`;
            html +=
                '<div class="mwi-utable-wrap"><table style="width:100%; border-collapse:collapse; font-size:11px;">';
            html += `<thead><tr>
                ${th('Upgrade', 'desc', 'left')}
                ${th('Cost', 'cost', 'right')}
                ${th('Win Rate', 'winRate', 'right')}
                ${th('Delta', 'deltaVal', 'right')}
                ${roomLevels ? th('Levels', 'roomLevelDelta', 'right') : ''}
                ${roomLevels ? th('Floor', 'floorVal', 'right') : ''}
                ${th('Gold/1%', 'goldPerPct', 'right')}
            </tr></thead><tbody>`;

            goldRows.forEach((row, i) => {
                html += `<tr data-gold-row="${i}" style="border-bottom:1px solid #1a1a1a; cursor:pointer;" title="Click for the cost breakdown">
                    <td style="${tdNameStyle}">${simCandidateLabelHtml(row.candidate)}${row.requirementHtml || ''}${rowActionsInlineHtml(row.actions)}</td>
                    <td style="${tdStyle} color:#ccc;">${row.costStr}</td>
                    <td style="${tdStyle} color:#ccc;">${row.winRateStr}</td>
                    <td style="${tdStyle} color:${row.deltaColor}; font-weight:600;">${row.deltaStr}</td>
                    ${roomLevelCellsHtml(row)}
                    <td style="${tdStyle} color:#888;">${row.goldPerPctStr}</td>
                </tr>
                <tr data-gold-detail="${i}" style="display:none;">
                    <td colspan="${roomLevels ? 7 : 5}" style="padding:6px 10px; background:${GAME_COLORS.raised}; border-bottom:1px solid #222;">
                        ${rowActionsDetailHtml(row.actions)}${row.exactHtml}${row.detailHtml}
                    </td>
                </tr>`;
            });
            html += '</tbody></table></div>';
            return html;
        };

        const renderCommunityTable = () => {
            const s = sortState.community;
            const th = (label, key, align) => {
                const style = align === 'left' ? thLeftStyle : thStyle;
                const ind = s.key === key ? arrow(s.dir) : '';
                return `<th data-sort-key="${key}" data-table="community" style="${style}">${label}${ind}</th>`;
            };

            let html = `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Community Buffs</div>`;
            html +=
                '<div class="mwi-utable-wrap"><table style="width:100%; border-collapse:collapse; font-size:11px; margin-bottom:4px;">';
            html += `<thead><tr>
                ${th('Upgrade', 'desc', 'left')}
                ${th('Cowbells', 'cowbellCost', 'right')}
                ${th('Win Rate', 'winRate', 'right')}
                ${th('Delta', 'deltaVal', 'right')}
                ${th('XP/Attempt', 'xpPerRoom', 'right')}
                ${th('ΔXP', 'xpDelta', 'right')}
            </tr></thead><tbody>`;

            communityRows.forEach((row, i) => {
                html += `<tr style="border-bottom:1px solid #1a1a1a;${row.exactHtml ? ' cursor:pointer;' : ''}"${
                    row.exactHtml ? ` data-community-row="${i}"` : ''
                }>
                    <td style="${tdNameStyle}">${simCandidateLabelHtml(row.candidate)}</td>
                    <td style="${tdStyle} color:#ccc;">${row.cowbellCostStr}</td>
                    <td style="${tdStyle} color:#666;">\u2014</td>
                    <td style="${tdStyle} color:#666;">\u2014</td>
                    <td style="${tdStyle} color:#ccc;">${row.xpPerRoomStr}</td>
                    <td style="${tdStyle} color:${row.xpDeltaColor}; font-weight:600;">${row.xpDeltaStr}</td>
                </tr>`;
                if (row.exactHtml) {
                    html += `<tr data-community-detail="${i}" style="display:none;">
                    <td colspan="6" style="padding:6px 10px; background:${GAME_COLORS.raised}; border-bottom:1px solid #222;">${row.exactHtml}</td>
                </tr>`;
                }
            });
            html += '</tbody></table></div>';
            html += `<div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-bottom:12px;">
                A community buff's level is what the whole server's donated minutes add up to, so there is no price
                for one more level to rank on — the cowbell figure is what the game charges per minute to keep the
                buff running. Neither of these can change whether a fight is won, so the win-rate columns are left
                blank rather than filled in with the simulation's own noise; they are read on experience instead.
                The Combat Drop buff is left out entirely — it moves what a win pays out, and this table does not
                price drops. Capped at Lv${MAX_COMMUNITY_BUFF_LEVEL} (max).
            </div>`;
            return html;
        };

        /**
         * What the room-level pass measured, above the tables it annotated.
         * @returns {string} HTML
         */
        const renderRoomLevelSummary = () => {
            const bar = `${Math.round((roomLevels.threshold || defaultThreshold()) * 100)}%`;
            const parts = [];
            if (roomLevels.baselineCleared) {
                parts.push(
                    `Today this loadout clears room level <b>${roomLevels.baselineLevel}</b> at ${bar} — ` +
                        `floor <b>${roomLevels.baselineFloor}</b> finished` +
                        (roomLevels.baselineFloor > 0
                            ? ` (its exit room is level ${labyrinthFloorClearLevel(roomLevels.baselineFloor)})`
                            : '') +
                        '.'
                );
                parts.push(
                    `Levels is what the top ${roomLevels.shortlistSize} upgrades move that by; every other row ` +
                        'reads +0 because it was not searched.'
                );
            } else {
                parts.push(`No room in this character’s range cleared at ${bar}, so there is no level to move.`);
            }
            if (targetFloor > 0) {
                const need = labyrinthFloorClearLevel(targetFloor);
                parts.push(
                    `Floor ${targetFloor} needs room level <b>${need}</b> — its exit room, not its average one — ` +
                        `which is ${need - roomLevels.baselineLevel > 0 ? `${need - roomLevels.baselineLevel} levels away` : 'already cleared'}.`
                );
            }
            if (roomLevels.aborted) parts.push('Stopped early: the rows below it were never searched.');
            return (
                `<div style="margin:0 0 8px; padding:5px 8px; font-size:11px; color:#9ab; line-height:1.5; ` +
                `background:rgba(120,150,190,0.10); border:1px solid rgba(120,150,190,0.25); border-radius:5px;">` +
                parts.join(' ') +
                `</div>`
            );
        };

        // The same three tables as cards. Each walks the table's own sorted rows and prints the table's own cell
        // text; Rank by writes the sort state a header click would
        const cardRank = (table, options) => ({
            options,
            state: sortState[table],
            bestDir: SINGLE_FIGHT_BEST_DIR,
            apply: (key) => Object.assign(sortState[table], singleFightHeaderSort(key)),
            bestFirst: () => {
                const best = SINGLE_FIGHT_BEST_DIR[sortState[table].key];
                if (best) sortState[table].dir = best;
            },
        });
        const levelColumns = roomLevels
            ? [
                  {
                      key: 'roomLevelDelta',
                      label: 'Levels',
                      band: 'delta',
                      html: (row) => row.roomLevelStr,
                      tone: (row) => (row.roomLevelStr === '\u2014' ? 'muted' : signTone(row.roomLevelDelta)),
                      title: (row) => row.levelTitle,
                  },
                  {
                      key: 'floorVal',
                      label: 'Floor',
                      band: 'delta',
                      html: (row) => row.floorStr,
                      tone: (row) => (row.reachesTarget ? 'good' : 'muted'),
                      title: (row) => row.levelTitle,
                  },
              ]
            : [];
        const levelOptions = roomLevels
            ? [
                  { key: 'roomLevelDelta', label: 'Levels' },
                  { key: 'floorVal', label: 'Floor' },
              ]
            : [];
        const rowExtra = (row) => ({
            notesHtml: row.requirementHtml || '',
            actionsHtml: row.actions || '',
            detailHtml: `${row.exactHtml || ''}${row.detailHtml || ''}`,
        });
        const renderTokenCards = () =>
            this._labCardsSection({
                section: 'sf-token',
                results: analysisResult,
                redraw: renderAll,
                emptyText: 'No token upgrades to show.',
                rank: cardRank('token', [
                    { key: 'desc', label: 'Name' },
                    { key: 'tokenCost', label: 'Tokens' },
                    { key: 'rateVal', label: 'Rate' },
                    { key: 'deltaVal', label: 'Delta' },
                    ...levelOptions,
                    { key: 'tokensPerPct', label: 'Tokens/1%' },
                ]),
                entries: labCardEntries({
                    rows: tokenRows,
                    headKey: sortState.token.key,
                    fallbackHead: 'deltaVal',
                    nameOf: (row) => row.desc,
                    nameHtmlOf: (row) => simCandidateLabelHtml(row.candidate),
                    keyOf: (row) => `token:${row.desc}`,
                    extra: rowExtra,
                    columns: [
                        {
                            key: 'tokenCost',
                            label: 'Tokens',
                            band: 'face',
                            html: (row) => dashToUnknown(row.tokenCostStr),
                            title: 'Labyrinth tokens this level costs, not coins.',
                        },
                        {
                            key: 'rateVal',
                            label: (row) => row.rateLabel,
                            band: 'face',
                            html: (row) => row.rateStr,
                            title: "The fight's rate with this upgrade: its win rate, or its clear rate on a row measured that way.",
                        },
                        {
                            key: 'tokensPerPct',
                            label: 'Tokens/1%',
                            band: 'face',
                            html: (row) => row.tokensPerPctStr,
                            title: 'Tokens per +1 percentage point of that rate; a dash where it gains nothing.',
                        },
                        {
                            key: 'deltaVal',
                            label: 'Delta',
                            band: 'delta',
                            html: (row) => row.deltaStr,
                            tone: (row) => signTone(row.deltaVal),
                            title: 'Change in that rate, in percentage points.',
                        },
                        ...levelColumns,
                    ],
                }),
            });
        const renderCommunityCards = () =>
            this._labCardsSection({
                section: 'sf-community',
                results: analysisResult,
                redraw: renderAll,
                emptyText: 'No community buffs to show.',
                rank: cardRank('community', [
                    { key: 'desc', label: 'Name' },
                    { key: 'cowbellCost', label: 'Cowbells' },
                    { key: 'xpPerRoom', label: 'XP/Attempt' },
                    { key: 'xpDelta', label: '\u0394XP' },
                ]),
                entries: labCardEntries({
                    rows: communityRows,
                    headKey: sortState.community.key,
                    fallbackHead: 'xpDelta',
                    nameOf: (row) => row.desc,
                    nameHtmlOf: (row) => simCandidateLabelHtml(row.candidate),
                    keyOf: (row) => `community:${row.desc}`,
                    extra: (row) => ({ detailHtml: row.exactHtml || '' }),
                    columns: [
                        {
                            key: 'cowbellCost',
                            label: 'Cowbells',
                            band: 'face',
                            html: (row) => dashToUnknown(row.cowbellCostStr),
                            title: 'Donated cowbells per minute the game charges to keep the buff running; not a price to buy a level.',
                        },
                        {
                            key: 'xpPerRoom',
                            label: 'XP/Attempt',
                            band: 'face',
                            html: (row) => row.xpPerRoomStr,
                            title: 'Experience per attempt with the buff.',
                        },
                        {
                            key: 'xpDelta',
                            label: '\u0394XP',
                            band: 'delta',
                            html: (row) => row.xpDeltaStr,
                            tone: (row) => signTone(row.xpDelta),
                            title: 'Change in experience per attempt.',
                        },
                        {
                            key: 'winRate',
                            label: 'Win rate',
                            band: 'fact',
                            html: () => '\u2014',
                            title: 'A community buff cannot change whether a fight is won, so the win-rate figures are left blank rather than filled with noise.',
                        },
                    ],
                }),
            });
        const renderGoldCards = () =>
            this._labCardsSection({
                section: 'sf-gold',
                results: analysisResult,
                redraw: renderAll,
                emptyText: 'No gold upgrades to show.',
                rank: cardRank('gold', [
                    { key: 'desc', label: 'Name' },
                    { key: 'cost', label: 'Cost' },
                    { key: 'winRate', label: 'Win rate' },
                    { key: 'deltaVal', label: 'Delta' },
                    ...levelOptions,
                    { key: 'goldPerPct', label: 'Gold/1%' },
                ]),
                entries: labCardEntries({
                    rows: goldRows,
                    headKey: sortState.gold.key,
                    fallbackHead: 'deltaVal',
                    nameOf: (row) => row.desc,
                    nameHtmlOf: (row) => simCandidateLabelHtml(row.candidate),
                    keyOf: (row) => `gold:${row.desc}`,
                    extra: (row) => ({ ...rowExtra(row), unpriced: !row.costKnown }),
                    columns: [
                        {
                            key: 'cost',
                            label: 'Cost',
                            band: 'face',
                            html: (row) => (row.costKnown ? row.costStr : UNKNOWN_TEXT),
                            title: 'Net coin cost. "free" costs nothing, "+X back" means the swap hands coins back, and unknown means part of it has no price.',
                        },
                        {
                            key: 'winRate',
                            label: 'Win rate',
                            band: 'face',
                            html: (row) => row.winRateStr,
                            title: "The fight's win rate with this upgrade.",
                        },
                        {
                            key: 'goldPerPct',
                            label: 'Gold/1%',
                            band: 'face',
                            html: (row) => (row.costKnown ? row.goldPerPctStr : UNKNOWN_TEXT),
                            title: 'Coins per +1 percentage point of win rate; "pays for itself" where the swap hands coins back, a dash where it gains nothing.',
                        },
                        {
                            key: 'deltaVal',
                            label: 'Delta',
                            band: 'delta',
                            html: (row) => row.deltaStr,
                            tone: (row) => signTone(row.deltaVal),
                            title: 'Change in win rate, in percentage points.',
                        },
                        ...levelColumns,
                    ],
                }),
            });

        const renderAll = () => {
            // Local levels and the route-comparison opt-in can change without a new analysis.
            // Refresh display-only fields for both views; keep the analyzed costs and scores.
            for (const row of goldRows) {
                row.requirementHtml = talismanTagHtml(row.candidate) + upgradeRequirementHtml(row.result);
                row.detailHtml = this._renderUpgradeCostDetail(row.result, analysisResult?.baseline);
            }
            sortUpgradeRows(tokenRows, sortState.token.key, sortState.token.dir);
            sortUpgradeRows(goldRows, sortState.gold.key, sortState.gold.dir);
            sortUpgradeRows(communityRows, sortState.community.key, sortState.community.dir);
            const asCards = this._labView() === 'cards';
            let html = '';
            if (this._restoredUpgradeAt) {
                html += this._restoredUpgradeNote(this._restoredUpgradeAt, this._restoredUpgradeMeta);
            }
            html += this._labViewSwitchHtml() + talismanNoteHtml(analysisResult);
            // The verify engine re-measures every fight an upgrade reaches; the single-fight analysis keeps
            // no such record, so there is nothing to offer here
            html +=
                '<div data-verify-single-note style="color:' +
                GAME_COLORS.textDim +
                '; font-size:10px; margin:0 0 6px;">' +
                'Verify needs the All or Chosen targets scope: this single-fight table cannot be re-measured.</div>';
            if (roomLevels) html += renderRoomLevelSummary();
            if (tokenResults.length > 0) html += asCards ? renderTokenCards() : renderTokenTable();
            if (communityResults.length > 0) html += asCards ? renderCommunityCards() : renderCommunityTable();
            if (goldResults.length > 0) html += asCards ? renderGoldCards() : renderGoldTable();
            container.innerHTML = (combatSimUI.upgradeCostNoteHtml?.() ?? '') + html;
            this._registerViewRedraw('single', container, renderAll);
            // Re-wired on every render: a sort rebuilds the table, and buttons
            // wired to the elements it threw away do nothing at all
            combatSimUI.wireUpgradeRowActions(container, 'LabSimUI');
            this._wireLabCards(container);

            this._wireRememberedClear(container);
        };

        renderAll();

        this._addCsvExport(container, 'labsim-upgrades', () => ({
            columns: [
                { key: 'upgrade', label: 'Upgrade' },
                { key: 'paidIn', label: 'Paid in' },
                { key: 'cost', label: 'Gold cost' },
                { key: 'tokenCost', label: 'Token cost' },
                { key: 'costPartial', label: 'Price left out or guessed' },
                { key: 'rate', label: 'Win rate' },
                { key: 'rateDelta', label: 'Win rate change' },
                { key: 'perPercent', label: 'Cost per +1%' },
            ],
            rows: results.map((r) => {
                const rate = r.winRate ?? r.clearRate ?? null;
                const delta = r.winRateDelta ?? r.clearRateDelta ?? null;
                const paid = r.costType === 'token' ? r.tokenCost : r.cost;
                const gain = (delta || 0) * 100;
                return {
                    upgrade: r.candidate?.description || '',
                    paidIn: CSV_PAID_IN[r.costType] || 'gold',
                    cost: r.costType === 'gold' ? wholeCoins(r.cost) : null,
                    // Shrine rows are paid in gold *and* guild tokens; the token
                    // half rides on the candidate rather than the result row
                    tokenCost: r.costType === 'token' ? (r.tokenCost ?? null) : (r.candidate?.guildTokenCost ?? null),
                    costPartial: csvPartialCost(r),
                    rate,
                    rateDelta: delta,
                    perPercent: gain > 0 && paid ? Math.round(paid / gain) : null,
                };
            }),
        }));

        // The container persists across Analyze runs — replace the previous
        // sort handler instead of stacking a new one each analysis
        if (this._upgradeSortHandler) {
            container.removeEventListener('click', this._upgradeSortHandler);
        }
        this._upgradeSortHandler = (e) => {
            // A token row opens only to show its actions (phone width); a wider window never shows that row
            const tokenRow = e.target.closest('tr[data-token-row]');
            if (tokenRow) {
                const detail = container.querySelector(`[data-token-detail="${tokenRow.dataset.tokenRow}"]`);
                if (detail) detail.style.display = detail.style.display === 'none' ? 'table-row' : 'none';
                return;
            }
            const communityRow = e.target.closest('tr[data-community-row]');
            if (communityRow) {
                const detail = container.querySelector(
                    `[data-community-detail="${communityRow.dataset.communityRow}"]`
                );
                if (detail) detail.style.display = detail.style.display === 'none' ? 'table-row' : 'none';
                return;
            }
            const expandable = e.target.closest('tr[data-gold-row]');
            if (expandable) {
                const detail = container.querySelector(`[data-gold-detail="${expandable.dataset.goldRow}"]`);
                if (detail) detail.style.display = detail.style.display === 'none' ? 'table-row' : 'none';
                return;
            }
            const th = e.target.closest('th[data-sort-key]');
            if (!th) return;
            const table = th.dataset.table;
            const key = th.dataset.sortKey;
            const state = sortState[table];
            if (state.key === key) {
                state.dir = state.dir === 'desc' ? 'asc' : 'desc';
            } else {
                state.key = key;
                state.dir = key === 'desc' ? 'asc' : 'desc';
            }
            renderAll();
        };
        container.addEventListener('click', this._upgradeSortHandler);

        this._setStatus(
            `${results.length} upgrade candidates analyzed.` +
                (this._houseScanNote ? ` House rooms: ${this._houseScanNote}.` : '')
        );
    }

    /**
     * Cost breakdown shown when a gold-upgrade row is expanded: what gets bought
     * at what price, what the swap credits or keeps, and — when the Cost column
     * reads as a dash — which item has no price behind it.
     * @param {Object} result - Analysis result row
     * @param {Object} [baseline] - Baseline metrics
     * @returns {string} HTML
     * @private
     */
    _renderUpgradeCostDetail(result, baseline) {
        const line = (text, color = '#aaa') => `<div style="color:${color}; font-size:11px;">${text}</div>`;

        const parts = [];

        const baseWinRate = baseline?.winRate != null ? (baseline.winRate * 100).toFixed(2) + '%' : null;
        parts.push(
            line(
                `Win rate ${((result.winRate || 0) * 100).toFixed(2)}%` +
                    (baseWinRate ? ` vs ${baseWinRate} baseline` : '') +
                    ` · ${(result.winRateDelta || 0) >= 0 ? '+' : ''}${((result.winRateDelta || 0) * 100).toFixed(2)}%`,
                '#ccc'
            )
        );

        // A room level is not a listing, so the breakdown says what it is: a
        // build cost, and a number measured against a baseline of its own
        if (result.candidate?.type === 'house') {
            parts.push(
                line(
                    `House room level ${result.candidate.currentLevel} → ${result.candidate.upgradeLevel}. ` +
                        'Cost is the build cost of that one level — coins at face value plus the materials at ' +
                        'their buy price.'
                )
            );
            parts.push(
                line(
                    'Weighed in a pass of its own, against its own baseline at its own seed, so the delta is ' +
                        'paired. The absolute win rate can sit a fraction of a percent off the rows above it.',
                    '#888'
                )
            );
        }

        if (isTalismanCandidate(result.candidate)) return parts.join('') + this._talismanDetailHtml(result);

        parts.push(
            this._renderCostBreakdown(result.costDetail, {
                keptReason: result.candidate?.checkedSwap ? KEPT_REASON_CHECKED : KEPT_REASON_LABYRINTH,
            })
        );
        return parts.join('');
    }

    /**
     * The same expansion, for a table ranked on clear rate rather than win rate.
     *
     * The Skilling tab's Gear Upgrades rows had a Cost column and no way to ask
     * what the number was made of — including the two cases where the number is
     * least self-explanatory: a dash, which means the market has no listing at
     * that enhancement rather than that the piece is free; and a cost that looks
     * far too high, which is a skilling piece priced without crediting the combat
     * armour it goes in place of, because that armour stays in its loadout.
     *
     * Everything below the header lines is the same breakdown the combat rows
     * draw. What differs is the header: the rate this table measures, and what
     * kind of purchase the row is, since "enhance what you wear" and "buy a piece
     * you do not own yet, at +5" are priced in completely different ways.
     *
     * @param {Object} result - Skilling analysis result row
     * @param {Object} [baseline] - `{ clearRate }` from the analysis
     * @returns {string} HTML
     * @private
     */
    _renderClearRateCostDetail(result, baseline) {
        const line = (text, color = '#aaa') => `<div style="color:${color}; font-size:11px;">${text}</div>`;
        const parts = [];
        const candidate = result.candidate || {};

        const baseRate = baseline?.clearRate != null ? (baseline.clearRate * 100).toFixed(2) + '%' : null;
        const delta = (result.clearRateDelta || 0) * 100;
        parts.push(
            line(
                `Avg clear rate ${((result.clearRate || 0) * 100).toFixed(2)}%` +
                    (baseRate ? ` vs ${baseRate} baseline` : '') +
                    ` · ${delta >= 0 ? '+' : ''}${delta.toFixed(2)}%`,
                '#ccc'
            )
        );

        if (candidate.type === 'enhancement') {
            parts.push(
                line(
                    `Enhancing a piece you already wear, +${candidate.currentLevel} → +${candidate.upgradeLevel}. ` +
                        'Cost is the cheapest priced way to reach that level — the piece itself is already yours, ' +
                        'so nothing is bought and nothing is sold back.'
                )
            );
        } else if (candidate.type === 'skilling_gear') {
            parts.push(
                line(
                    `A piece you do not own yet, priced and simulated at +${candidate.upgradeLevel}. Nobody buys ` +
                        'one of these and leaves it at +0, so costing it there would understate both the price ' +
                        'and the gain against every other row.'
                )
            );
            if (candidate.skillKey) {
                parts.push(
                    line(
                        `Applied to the ${String(candidate.skillKey).replace('/skills/', '')} kit only. A piece that ` +
                            'serves several skills’ rooms is listed once, with the rooms it covers in its name.',
                        '#888'
                    )
                );
            }
        }

        if (candidate.pricingNote) parts.push(line(candidate.pricingNote, '#8ab4f8'));
        parts.push(this._renderCostBreakdown(result.costDetail, { keptReason: skillingKeptReason(candidate) }));
        return parts.join('');
    }

    /**
     * Every room an analyzed upgrade was weighed against: before to after, or
     * "unaffected" where its stats do nothing in that room.
     * @param {Object|undefined} result - A skilling result row
     * @returns {string} HTML, empty when there is no analysis to measure against
     * @private
     */
    _renderSkillBreakdown(result) {
        const context = this._skillingAnalysis;
        if (result?.breakdownLines) return renderSkillBreakdownHtml(result.breakdownLines);
        if (!context || !result?.candidate) return '';
        try {
            return renderSkillBreakdownHtml(
                skillBreakdown({
                    baseSetup: context.baseSetup,
                    candidate: result.candidate,
                    evaluate: context.evaluate,
                    roomLevel: context.roomLevel,
                    targetSkill: context.targetSkill,
                })
            );
        } catch (error) {
            console.error('[LabSimUI] Skill breakdown failed:', error);
            return '';
        }
    }

    /**
     * What a cost is made of: bought, credited, kept, or missing a price.
     *
     * Shared by every expandable row in the panel, because the answer does not
     * depend on which rate the table above it is ranked on. Only the header lines
     * differ, and those belong to the renderers that call this.
     *
     * @param {Object|null} detail - `costDetail` from the analysis
     * @param {Object} [options] - `keptReason`: why an uncredited resale is uncredited,
     *   which is a different answer for the labyrinth's forced armor sets than for a
     *   skilling piece that goes in place of combat gear
     * @returns {string} HTML
     * @private
     */
    _renderCostBreakdown(detail, { keptReason = KEPT_REASON_LABYRINTH } = {}) {
        const money = (value) => formatWithSeparator(Math.round(value));
        const line = (text, color = '#aaa') => `<div style="color:${color}; font-size:11px;">${text}</div>`;
        const parts = [];

        if (!detail) {
            return line('No cost breakdown available for this candidate.', GAME_COLORS.textDim);
        }

        // Which route set the Cost: always for a route-priced row, the kept quote's reason only while on
        const route = sharedRouteText(detail, {
            showKept: config.getSettingValue('upgradeAdvisor_compareRoutes', false),
        });
        if (route) parts.push(line(escapeHtmlAttribute(route), detail.sharedRoute?.applied ? '#8ab4f8' : '#ff9800'));

        // A shrine level is bought with guild credits and guild tokens. Credits
        // have a gold value (the cheapest items that convert into them); tokens
        // are priced through the guild shop's token→credit exchange when a rate
        // is known — the note names which ranking applied
        if (detail.guild) {
            const guild = detail.guild;
            const tokenText =
                guild.tokenNote || `${formatWithSeparator(guild.tokens)} guild token${guild.tokens === 1 ? '' : 's'}`;
            parts.push(
                line(
                    `Costs ${tokenText} + ` +
                        `credits worth ${guild.creditGold == null ? 'no price' : money(guild.creditGold)}. ` +
                        (guild.rankedNote || '')
                )
            );
            for (const credit of guild.credits) {
                const each =
                    credit.goldEach === null ? '<span style="color:#ff9800;">no rate</span>' : money(credit.gold);
                parts.push(
                    line(
                        `${formatWithSeparator(credit.count)} × ${simItemLabelHtml(credit.itemHrid, credit.name)} — ${each}`,
                        '#888'
                    )
                );
            }
            if (guild.needsShrineLevel) {
                parts.push(
                    line(
                        `Your guild's ${guild.shrineName} shrine is level ${guild.shrineLevel}; buying level ` +
                            `${guild.needsShrineLevel} needs the shrine there first — a guild-wide upgrade this ` +
                            'cost does not include.',
                        '#ff9800'
                    )
                );
            } else if (!guild.shrineLevelKnown) {
                parts.push(
                    line(
                        "This guild's shrine buildings are not known (no guild data reached the client, or this player is in another guild, whose shrine levels the game does not send), so any cap on this level is unknown.",
                        '#888'
                    )
                );
            }
            return parts.join('');
        }

        // An ability is paid for in books, and nothing comes back — it is not an
        // item, so there is no listing at a level to buy and nothing to sell back
        if (detail.books) {
            const books = detail.books;
            const each =
                books.bookPrice === null
                    ? '<span style="color:#ff9800;">no price found</span>'
                    : `${money(books.bookPrice)} each`;
            parts.push(
                line(
                    `Buy ${formatWithSeparator(Math.ceil(books.books))} × ${simItemLabelHtml(books.bookHrid, books.bookName)} — ${each}`
                )
            );
            if (books.learnBook) {
                parts.push(line('Includes the one book that learns it, on top of the levels.', '#888'));
            }
            parts.push(line('Abilities cannot be sold back, so nothing is credited against this.', '#888'));
        }

        for (const buy of detail.buys || []) {
            const price = buy.price === null ? '<span style="color:#ff9800;">no price found</span>' : money(buy.price);
            // A held copy a route uses up is not bought: what it costs is the sale it gives up. A route-priced
            // row's own line is that route's: a craft is made and a mirror build is built, not bought
            const routeVerb =
                detail.sharedRoute?.applied && !buy.forgone
                    ? {
                          craft: 'Craft',
                          mirror: 'Build with mirrors',
                          enhance: detail.sharedRoute.lowerCopy?.owned ? 'Enhance to' : 'Buy lower and enhance to',
                      }[detail.sharedRoute.route]
                    : null;
            const verb = buy.forgone ? 'Use your' : routeVerb || 'Buy';
            const tail = buy.forgone ? `gives up ${price} of sale` : price;
            parts.push(line(`${verb} ${simItemLabelHtml(buy.hrid, buy.name)} +${buy.enhancementLevel} — ${tail}`));
        }

        // Nothing is listed at that enhancement, so half the figure above is a
        // simulated enhance path — and the same path costs different money on
        // different benches. Named in the words the enhancement tooltip's chip
        // uses, so one source reads identically wherever it turns up.
        if (detail.enhanceSource) {
            const rates = detail.enhanceSource;
            parts.push(line(`Enhance rates: ${rates.label}${rates.detail ? ` — ${rates.detail}` : ''}.`, '#888'));
        }

        if (detail.unpriced?.length > 0) {
            // "The measured delta is still accurate" rather than naming win rate:
            // the same breakdown is drawn under a table ranked on clear rate, and
            // the point holds either way — a missing listing costs the row its
            // price, not its measurement
            parts.push(
                line(
                    detail.books
                        ? `Cost shows as \u2014 because ${detail.unpriced.join(' and ')} has no market listing ` +
                              'right now. The measured delta is still accurate.'
                        : `Cost shows as \u2014 because ${detail.unpriced.join(' and ')} has no market listing at ` +
                              'that enhancement and no priced path to reach it. The measured delta is still accurate.',
                    '#ff9800'
                )
            );
        }

        const keptText = detail.kept?.length ? keptResaleText(detail.kept, detail.keptValue, keptReason, money) : '';
        if (keptText) parts.push(line(keptText, '#8ab4f8'));
        // A swap can keep one piece and sell another: each sale the Total takes off is listed either way
        if (detail.credits?.length > 0) {
            for (const credit of detail.credits) {
                parts.push(
                    credit.noSalePrice
                        ? line(
                              `Sell ${simItemLabelHtml(credit.hrid, credit.name)} +${credit.enhancementLevel} — ${credit.noBuyers ? 'no buyers, so nothing back' : 'no sale price, so nothing is credited back'}`,
                              '#ff9800'
                          )
                        : line(
                              `Sell ${simItemLabelHtml(credit.hrid, credit.name)} +${credit.enhancementLevel} — ${money(credit.price)} back`,
                              '#8bc34a'
                          )
                );
            }
            if (detail.creditCapped) {
                parts.push(
                    line(
                        `Resale credit capped at the purchase: the current item's after-tax resale of ${money(detail.rawCredit)} ` +
                            'looks out of line with the market.',
                        '#ff9800'
                    )
                );
            }
            if (detail.freedCreditCapped) {
                parts.push(
                    line(
                        `Resale credit capped at what the upgrade costs: the after-tax resale of ${money(detail.freedRawCredit)} ` +
                            'for what it frees looks out of line with the market.',
                        '#ff9800'
                    )
                );
            }
        }

        // A mirror that spends the worn piece instead of selling it: the sale given up is not a line of the
        // Total (it is the credit that is missing), so say what it is
        if (detail.forgone?.length && Number.isFinite(detail.gross)) {
            const given = detail.forgone.reduce((sum, entry) => sum + (entry.value || 0), 0);
            const used = detail.forgone
                .map((entry) => `+${entry.enhancementLevel} ${simItemLabelHtml(entry.hrid, entry.name)}`)
                .join(' and ');
            parts.push(
                line(
                    `Uses your ${used} in the mirror, giving up ${money(given)} of sale: ` +
                        `${money(detail.gross + given)} in all.`,
                    '#ff9800'
                )
            );
        }

        if (detail.gross !== null) {
            const net = detail.net;
            parts.push(
                line(
                    `Total ${money(detail.gross)}` + (net !== detail.gross ? ` \u2212 credit = ${money(net)}` : ''),
                    '#e0e0e0'
                )
            );
        }

        // Kits that read one owned piece at different levels: each copy is sold
        // once, at the level it is owned at, and the row says where they disagreed
        for (const note of detail.ownershipNotes || []) parts.push(line(note, '#ff9800'));

        return parts.join('');
    }

    /**
     * The labyrinth crates the character actually has equipped — the same source
     * the live clear-rate reader scores a room with (getCrateBuffs). Shared by
     * the skilling and combat crate dropdowns, which point at one equipped set.
     * @private
     */
    _equippedCrateHrids() {
        return labyrinthCratesInForce(dataManager.characterData);
    }

    /**
     * Point one crate dropdown trio at the equipped crates.
     *
     * The sim's room level already comes from the live equipped crate (via
     * getTargetRoomLevel → getEffectiveLevel for skilling, the effective combat
     * level for combat), so the success calc must use the same crates or the two
     * halves disagree — a room set from the equipped crate and a fight scored
     * against a hardcoded Expert crate the player may not own. That mismatch reads
     * a higher clear than the live tile / recommendation for the same threshold
     * (e.g. the Expert coffee crate's +15 combat levels). Skipped once the user
     * picks a crate by hand, so exploring a different crate still works.
     * @param {{tea:string,coffee:string,food:string}} ids - Select element ids
     * @param {string} userSetKey - The "user has overridden" flag to honour
     * @private
     */
    _applyEquippedCratesTo(ids, userSetKey) {
        if (this[userSetKey]) return;
        // Before character data loads there is nothing to read; leave the
        // dropdowns as they are rather than forcing them to None.
        if (!dataManager.characterData) return;
        const equipped = this._equippedCrateHrids();
        const set = (id, hrid) => {
            const select = this.panel?.querySelector(id);
            if (!select) return;
            if (!hrid) {
                select.value = '';
            } else if ([...select.options].some((option) => option.value === hrid)) {
                // Leave an unrecognised crate on its current value rather than blanking it
                select.value = hrid;
            }
        };
        set(ids.tea, equipped.tea);
        set(ids.coffee, equipped.coffee);
        set(ids.food, equipped.food);
    }

    /** @private */
    _applyEquippedSkillingCrates() {
        this._applyEquippedCratesTo(
            {
                tea: '#mwi-labsim-skilling-tea',
                coffee: '#mwi-labsim-skilling-coffee',
                food: '#mwi-labsim-skilling-food',
            },
            '_skillingCratesUserSet'
        );
    }

    /** @private */
    _applyEquippedCombatCrates() {
        this._applyEquippedCratesTo(
            { tea: '#mwi-labsim-tea', coffee: '#mwi-labsim-coffee', food: '#mwi-labsim-food' },
            '_combatCratesUserSet'
        );
    }

    /** @private */
    _getSkillingCrates() {
        // Re-point at the equipped crates in case the panel was built before
        // character data arrived; a manual pick has already opted out.
        this._applyEquippedSkillingCrates();
        const crates = [];
        // Only the tea crate reaches a skilling room (measured); the coffee and food crates are combat-only
        const tea = this.panel?.querySelector('#mwi-labsim-skilling-tea')?.value;
        if (tea) crates.push(tea);
        return crates;
    }

    /** @private */
    async _renderSkillLoadoutTable() {
        const container = this.panel?.querySelector('#mwi-labsim-skilling-loadouts');
        if (!container) return;

        const allSnapshots = (loadoutSnapshot() || bundledLoadoutSnapshot).getAllSnapshots();
        const nonCombatSnapshots = allSnapshots.filter(
            (s) => s.actionTypeHrid && s.actionTypeHrid !== '/action_types/combat'
        );
        const allSkillsSnapshots = allSnapshots.filter((s) => !s.actionTypeHrid);

        const skills = [
            { hrid: '/skills/woodcutting', label: 'Woodcutting', actionType: '/action_types/woodcutting' },
            { hrid: '/skills/foraging', label: 'Foraging', actionType: '/action_types/foraging' },
            { hrid: '/skills/milking', label: 'Milking', actionType: '/action_types/milking' },
            { hrid: '/skills/cooking', label: 'Cooking', actionType: '/action_types/cooking' },
            { hrid: '/skills/brewing', label: 'Brewing', actionType: '/action_types/brewing' },
            { hrid: '/skills/cheesesmithing', label: 'Cheesesmithing', actionType: '/action_types/cheesesmithing' },
            { hrid: '/skills/crafting', label: 'Crafting', actionType: '/action_types/crafting' },
            { hrid: '/skills/tailoring', label: 'Tailoring', actionType: '/action_types/tailoring' },
            { hrid: '/skills/alchemy', label: 'Alchemy', actionType: '/action_types/alchemy' },
            { hrid: '/skills/enhancing', label: 'Enhancing', actionType: '/action_types/enhancing' },
        ];

        // Load persisted overrides once per character. A plain latch kept the
        // first character's assignments in memory for the life of the page: the
        // table then offered the wrong character's loadouts, the auto-populate
        // below saw a full map and never filled from the arriving character's
        // own lab automation settings, and changing any row wrote that whole
        // stale map back — over assignments the arriving character had made.
        const loadoutsKey = characterKey(SKILLING_LOADOUTS_KEY);
        if (this._skillLoadoutsKey !== loadoutsKey) {
            this._skillLoadoutsKey = loadoutsKey;
            this._skillLoadouts = {};
            // Discard any legacy global value: loadout names resolve against
            // this character's snapshots, so another character's map is noise.
            const persisted = await readScoped(SKILLING_LOADOUTS_KEY, 'settings', null, { migrate: 'discard' });
            // A switch during the read means a later render is loading the
            // character who is actually here; this one's result is not theirs
            if (this._skillLoadoutsKey !== loadoutsKey) return;
            if (persisted && typeof persisted === 'object') {
                this._skillLoadouts = persisted;
            }
        }

        // Auto-populate from game's lab automation settings for any skill not already set
        if (Object.keys(this._skillLoadouts).length < skills.length) {
            const charSetting = dataManager.characterData?.characterSetting;
            const snapshots = (loadoutSnapshot() || bundledLoadoutSnapshot).snapshots || {};
            for (const skill of skills) {
                if (this._skillLoadouts[skill.hrid]) continue;
                const skillId = skill.hrid.replace('/skills/', '');
                const pascal = skillId.charAt(0).toUpperCase() + skillId.slice(1);
                const loadoutId = charSetting?.[`labyrinthLoadout${pascal}`];
                if (loadoutId && snapshots[loadoutId]?.name) {
                    this._skillLoadouts[skill.hrid] = snapshots[loadoutId].name;
                } else {
                    // Rooms are skilling: the game's pick (the skill's default, else the All Skills default)
                    const match = (loadoutSnapshot() || bundledLoadoutSnapshot).findSnapshotForSkill?.(
                        skill.actionType
                    );
                    if (match?.name) this._skillLoadouts[skill.hrid] = match.name;
                }
            }
        }

        const selectStyle =
            'background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:3px; padding:1px 4px; font-size:11px; width:100%;';

        const targetSkill = this.panel.querySelector('#mwi-labsim-skilling-filter')?.value || '';
        const visibleSkills = targetSkill ? skills.filter((s) => s.hrid === targetSkill) : skills;
        const collapsed = this._loadoutsCollapsed || false;

        const arrow = collapsed ? '&#9654;' : '&#9660;';
        let html = `<div id="mwi-labsim-loadout-toggle" style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px; cursor:pointer; user-select:none;">
            <span style="display:inline-block; width:14px; font-size:10px;">${arrow}</span> Skill Loadouts
        </div>`;
        html += `<div id="mwi-labsim-loadout-grid" style="display:${collapsed ? 'none' : 'grid'}; grid-template-columns:1fr 1fr; gap:3px 10px;">`;

        for (const skill of visibleSkills) {
            const current = this._skillLoadouts[skill.hrid] || '';
            html += `<div style="display:flex; align-items:center; gap:4px; font-size:11px;">`;
            html += `<span style="color:#888; width:85px; flex-shrink:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${skill.label}">${simEntityLabelHtml(skill.hrid, skill.label)}</span>`;
            html += `<select class="toolasha-select" data-skill-loadout="${skill.hrid}" style="${selectStyle}">`;
            html += `<option value=""${!current ? ' selected' : ''}>Current Gear</option>`;
            for (const snap of [...nonCombatSnapshots, ...allSkillsSnapshots]) {
                // Escaped: a loadout is named by the player, and a quote in the name cut the value short, so
                // picking it saved a name no loadout has and the room silently fell back to current gear
                const label = escapeHtmlAttribute(snap.name + (snap.actionTypeHrid ? '' : ' (All)'));
                const selected = current === snap.name ? ' selected' : '';
                html += `<option value="${escapeHtmlAttribute(snap.name)}"${selected}>${label}</option>`;
            }
            html += '</select></div>';
        }

        html += '</div>';
        container.innerHTML = html;

        container.querySelectorAll('[data-skill-loadout]').forEach((select) => {
            select.addEventListener('change', () => this._saveSkillLoadout(select.dataset.skillLoadout, select.value));
        });

        container.querySelector('#mwi-labsim-loadout-toggle')?.addEventListener('click', () => {
            this._loadoutsCollapsed = !this._loadoutsCollapsed;
            this._renderSkillLoadoutTable();
        });
    }

    /**
     * Record one skill's loadout choice and persist it.
     *
     * The stored map is folded under the in-memory one, so an assignment a sync
     * pull brought in since this page read it survives; only this change is
     * laid on top. Written to the key the map was read from, not whoever is
     * current: a table left on screen across a switch is still the departing
     * character's, and their edit belongs to them.
     * @param {string} skillHrid - The skill
     * @param {string} loadoutName - The loadout name, or '' for current gear
     * @returns {Promise<void>}
     * @private
     */
    async _saveSkillLoadout(skillHrid, loadoutName) {
        const key = this._skillLoadoutsKey;
        this._skillLoadouts[skillHrid] = loadoutName;
        // Folded in one transaction against the newest value, a queued write included, so two quick
        // edits or an edit racing a pull cannot put back what the other one changed
        const defaults = { ...this._skillLoadouts };
        try {
            const result = await storage.update(
                key,
                (stored) => ({
                    ...defaults,
                    ...(stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}),
                    [skillHrid]: loadoutName,
                }),
                'settings'
            );
            if (result?.value && this._skillLoadoutsKey === key) this._skillLoadouts = { ...result.value };
        } catch (error) {
            console.error('[LabSimUI] Could not save the skill loadout:', error);
        }
    }

    /**
     * Take a sync pull's copy of the loadout assignments into memory and redraw the table.
     * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
     * @returns {Promise<void>}
     * @private
     */
    async _adoptPulledSkillLoadouts(written) {
        const key = this._skillLoadoutsKey;
        if (!key || !written?.settings?.includes(key)) return;
        const stored = await storage.get(key, 'settings', null);
        if (this._skillLoadoutsKey !== key) return;
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return;
        this._skillLoadouts = { ...stored };
        await this._renderSkillLoadoutTable();
    }

    /**
     * Put each skill's assigned-loadout talismans on the editor player (`skillTalismans`), where the skilling
     * tiles read them next to the per-skill equipment map. A skill with no loadout reads the player's own.
     * @param {Object} dto - The editor's player (a copy the run owns)
     * @returns {Object} The same player
     */
    _withSkillTalismans(dto) {
        const perSkill = dto ? this._buildSkillTalismanMap() : null;
        if (perSkill && Object.keys(perSkill).length > 0) dto.skillTalismans = perSkill;
        return dto;
    }

    /**
     * The slotted talismans' noncombat stats of each skill's assigned loadout (see `_withSkillTalismans`).
     * @returns {Object} { '/skills/woodcutting': { woodcuttingSpeed: 0.05, ... }, ... }
     */
    _buildSkillTalismanMap() {
        const store = loadoutSnapshot() || bundledLoadoutSnapshot;
        const allSnapshots = store.getAllSnapshots();
        const talismanMap = {};
        for (const [skillHrid, loadoutName] of Object.entries(this._skillLoadouts)) {
            if (!loadoutName) continue;
            const snapshot = skillingSnapshotNamed(allSnapshots, loadoutName);
            if (!snapshot?.equipment?.length) continue;
            // Same loadouts as _buildSkillEquipmentMap; an empty set is an answer (this loadout has none)
            // Over the slotted ones, as the game puts a loadout on and the live tiles read it
            talismanMap[skillHrid] = toSimTalismans(
                resolveLoadoutTalismans(
                    talismanIdsAfterLoadout(snapshot.talismanIdMap, dataManager.getSlottedTalismans?.()),
                    dataManager.getCharacterTalismans?.()
                )
            );
        }
        return talismanMap;
    }

    /**
     * Build per-skill equipment map from loadout assignments.
     * A slot a loadout leaves empty keeps the worn item, as in the room itself.
     *
     * @param {Object} gameData
     * @param {Object} [worn] - The editor player's equipment
     * @returns {Object} { '/skills/woodcutting': { '/equipment_types/...': { hrid, enhancementLevel } }, ... }
     */
    _buildSkillEquipmentMap(gameData, worn = {}) {
        const itemDetailMap = gameData?.itemDetailMap || {};
        const allSnapshots = (loadoutSnapshot() || bundledLoadoutSnapshot).getAllSnapshots();
        const equipmentMap = {};

        for (const [skillHrid, loadoutName] of Object.entries(this._skillLoadouts)) {
            if (!loadoutName) continue;
            const snapshot = skillingSnapshotNamed(allSnapshots, loadoutName);
            if (!snapshot?.equipment?.length) continue;

            const equipment = {};
            // Levels from the loadout's own rule rather than the stored number:
            // a loadout in "highest owned" mode wears the best copy you have
            // now, and the previous fallback only looked at what was equipped
            // this moment — so every loadout except the active one reported the
            // enhancement it had when it was last saved, often +0
            for (const equip of (loadoutSnapshot() || bundledLoadoutSnapshot).resolveEquipment(snapshot)) {
                // A loadout saved before the belt rename names its belt by the old hrid
                const hrid = resolveBeltHrid(equip.itemHrid, itemDetailMap);
                const equipType = itemDetailMap[hrid]?.equipmentDetail?.type;
                if (!equipType) continue;
                equipment[equipType] = { hrid, enhancementLevel: equip.enhancementLevel };
            }
            equipmentMap[skillHrid] = fillEmptySlotsFromWorn(equipment, worn, skillHrid.replace('/skills/', ''));
        }

        return equipmentMap;
    }

    /** @private */
    /**
     * Room level(s) for skilling calculations: a per-skill map derived from
     * each skill's automation skip level when "Use Skip Levels" is checked,
     * otherwise the single manual room level.
     * @private
     */
    _getSkillingRoomLevels() {
        const useSkip = this.panel.querySelector('#mwi-labsim-skilling-useskip')?.checked;
        if (!useSkip) {
            return parseInt(this.panel.querySelector('#mwi-labsim-skilling-level')?.value, 10) || 100;
        }
        const skillHrids = [
            '/skills/milking',
            '/skills/foraging',
            '/skills/woodcutting',
            '/skills/cheesesmithing',
            '/skills/crafting',
            '/skills/tailoring',
            '/skills/cooking',
            '/skills/brewing',
            '/skills/alchemy',
            '/skills/enhancing',
        ];
        const levels = {};
        for (const skillHrid of skillHrids) {
            levels[skillHrid] = (labyrinthClearRate() || bundledLabyrinthClearRate).getTargetRoomLevel(skillHrid);
        }
        return levels;
    }

    _onSkillingCalculate() {
        if (this._skillingRunning) return;
        const roomLevel = this._getSkillingRoomLevels();
        const gameData = buildGameDataPayload();
        if (!gameData) {
            this._setStatus('No game data available.');
            return;
        }

        const editedDTOs = this._skillingEditor?.getEditedDTOs();
        if (!editedDTOs) {
            this._setStatus('No character data. Wait for editor to load.');
            return;
        }

        const selfHrid = this._skillingEditor.getSelfHrid();
        // A copy: the editor follows the game's level-ups in place, and the run keeps the build it started with
        const dto = structuredClone(editedDTOs[selfHrid] || Object.values(editedDTOs)[0]);
        if (!dto) {
            this._setStatus('No player data available.');
            return;
        }

        const crateHrids = this._getSkillingCrates();
        const skillEquipmentMap = this._buildSkillEquipmentMap(gameData, dto.equipment);
        this._withSkillTalismans(dto);
        const results = computeSkillingClearRatesFromEditor(roomLevel, dto, crateHrids, gameData, skillEquipmentMap);
        const targetSkill = this.panel.querySelector('#mwi-labsim-skilling-filter')?.value || null;
        const filtered = targetSkill ? results.filter((r) => r.skillHrid === targetSkill) : results;
        this._renderSkillingClearResults(filtered, roomLevel);
    }

    /** @private */
    /**
     * The success/clear working for one skilling row, as hover text. Spells out
     * how the room level is assigned (skip basis + trigger, from base + tea, the
     * way the game does it) versus the effective level the success rate uses
     * (base + every buff) — the two are different, which is what makes a skip
     * trigger read as one room here and another in the automation panel.
     * @private
     */
    _skillingRowBreakdown(r, usesSkipLevels, clearRate, crateSummary) {
        const room = r.roomLevel;
        const lines = [r.skillName];
        if (usesSkipLevels && r.skillHrid && clearRate) {
            const skip = clearRate.getSkipThreshold?.(r.skillHrid);
            const basis = clearRate.getEffectiveLevel?.(r.skillHrid);
            if (Number.isFinite(skip) && Number.isFinite(basis) && clearRate.hasSkillSkipSetting?.(r.skillHrid)) {
                // Explain the − 1: the trigger is the gap at which skipping starts,
                // so the hardest room you actually enter is one below it.
                lines.push(`Room ${room} — the hardest room you still fight`);
                lines.push(
                    `  trigger ${skip}: rooms ${basis + skip}+ (≥${skip} above you) are skipped, so ${room} is the top`
                );
            }
        }
        const bonus = Number(r.skillLevelBonus) || 0;
        lines.push(
            `Effective level ${r.effectiveLevel} = base ${r.baseLevel}${bonus ? ` + ${+bonus.toFixed(2)} buffs` : ''}`
        );
        const delta = Number.isFinite(r.levelDelta) ? r.levelDelta : r.effectiveLevel - room;
        lines.push(`Level gap: ${r.effectiveLevel} − ${room} = ${delta >= 0 ? '+' : ''}${delta}`);
        const lb = Number(r.levelBonus) || 0;
        const sb = Number(r.successBonus) || 0;
        const base = Number(r.successBase) || 0.8;
        lines.push(
            `Success = ${base} × (1 ${lb >= 0 ? '+' : '−'} ${Math.abs(lb * 100).toFixed(1)}%` +
                `${sb ? ` + ${(sb * 100).toFixed(1)}% gear` : ''}) = ${((r.successChance || 0) * 100).toFixed(1)}%`
        );
        if (Number.isFinite(r.doubleChance) && r.doubleChance > 0) {
            lines.push(`Double progress: ${(r.doubleChance * 100).toFixed(0)}%`);
        }
        if (Number.isFinite(r.workPower)) {
            lines.push(
                `Work power ${r.workPower.toFixed(1)} → ${r.progressPerSuccess}/success, room needs ${r.targetProgress}`
            );
        }
        lines.push(`Clear ${((r.clearChance || 0) * 100).toFixed(1)}% over ${r.attempts || 0} attempts`);
        if (crateSummary) lines.push(`Crates: ${crateSummary}`);
        return lines.join('\n');
    }

    /**
     * "Expert tea" from an /items/expert_tea_crate hrid, for the breakdown's
     * crate line so it is clear which crate tier drove the numbers.
     * @private
     */
    _crateTierLabel(hrid) {
        const match = /\/items\/(\w+?)_(tea|coffee|food)_crate/.exec(hrid || '');
        return match ? `${match[1].charAt(0).toUpperCase()}${match[1].slice(1)} ${match[2]}` : '';
    }

    _renderSkillingClearResults(results, roomLevel) {
        const container = this.panel?.querySelector('#mwi-labsim-skilling-results');
        if (!container) return;

        const usesSkipLevels = roomLevel && typeof roomLevel === 'object';
        const clearRate = labyrinthClearRate() || bundledLabyrinthClearRate;
        // The crate tiers behind every row's numbers, for the breakdown's crate line
        const crateSummary = this._getSkillingCrates()
            .map((h) => this._crateTierLabel(h))
            .filter(Boolean)
            .join(' · ');
        // Hover text carries newlines and the odd math symbol — encode for an attr
        const attr = (text) =>
            String(text)
                .replace(/&/g, '&amp;')
                .replace(/"/g, '&quot;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/\n/g, '&#10;');
        const activeResults = results.filter((r) => !r.skipped);
        const avgClearRate = activeResults.length
            ? activeResults.reduce((s, r) => s + (r.clearChance || 0), 0) / activeResults.length
            : 0;

        const thStyle = 'text-align:right; padding:4px; color:#888; border-bottom:1px solid #333; font-size:10px;';
        const thLeftStyle = 'text-align:left; padding:4px; color:#888; border-bottom:1px solid #333; font-size:10px;';
        const tdStyle = 'padding:3px 4px; text-align:right; font-size:11px;';

        const headerText = usesSkipLevels ? 'Skip-Level Rooms' : `Skilling Room Level ${roomLevel}`;
        let html = `<div style="color:${ACCENT}; font-weight:700; font-size:13px; margin-bottom:6px;">
            ${headerText}
            <span style="color:#888; font-weight:400; font-size:11px; margin-left:8px;">
                Avg Clear: <span style="color:${avgClearRate >= 0.95 ? '#4caf50' : avgClearRate >= 0.5 ? '#ff9800' : '#f44336'}; font-weight:600;">${(avgClearRate * 100).toFixed(1)}%</span>
                <span style="margin-left:8px; opacity:0.7;">· hover a row for the calculation</span>
            </span>
        </div>`;

        html += '<div class="mwi-utable-wrap"><table style="width:100%; border-collapse:collapse; font-size:11px;">';
        html += `<thead><tr>
            <th style="${thLeftStyle}">Skill</th>
            <th style="${thStyle}">Room</th>
            <th style="${thStyle}">Level</th>
            <th style="${thStyle}">Eff. Lvl</th>
            <th style="${thStyle}">Success</th>
            <th style="${thStyle}">Clear</th>
            <th style="${thStyle}">XP/Room</th>
            <th style="${thStyle}">Actions</th>
        </tr></thead><tbody>`;

        for (const r of results) {
            if (r.skipped) {
                html += `<tr style="border-bottom:1px solid #1a1a1a; opacity:0.55;">
                    <td style="padding:3px 4px; color:#e0e0e0;">${simEntityLabelHtml(r.skillHrid, r.skillName)}</td>
                    <td style="${tdStyle} color:#888;">Skip</td>
                    <td style="${tdStyle} color:#ccc;">${r.baseLevel}</td>
                    <td style="${tdStyle} color:#888;">—</td>
                    <td style="${tdStyle} color:#888;">—</td>
                    <td style="${tdStyle} color:#888;">—</td>
                    <td style="${tdStyle} color:#888;">—</td>
                    <td style="${tdStyle} color:#888;">—</td>
                </tr>`;
                continue;
            }
            const clearColor = r.clearChance >= 0.95 ? '#4caf50' : r.clearChance >= 0.5 ? '#ff9800' : '#f44336';
            const successPct = ((r.successChance || 0) * 100).toFixed(1);
            const clearPct = ((r.clearChance || 0) * 100).toFixed(1);
            const rowRoomLevel = r.roomLevel ?? roomLevel;
            const xpPerRoom = r.xpPerRoom > 0 ? formatKMB(r.xpPerRoom) : '—';
            const breakdown = attr(this._skillingRowBreakdown(r, usesSkipLevels, clearRate, crateSummary));

            html += `<tr style="border-bottom:1px solid #1a1a1a; cursor:help;" title="${breakdown}">
                <td style="padding:3px 4px; color:#e0e0e0;">${simEntityLabelHtml(r.skillHrid, r.skillName)}</td>
                <td style="${tdStyle} color:#ccc;">${rowRoomLevel}</td>
                <td style="${tdStyle} color:#ccc;">${r.baseLevel}</td>
                <td style="${tdStyle} color:#ccc;">${r.effectiveLevel}</td>
                <td style="${tdStyle} color:#ccc;">${successPct}%</td>
                <td style="${tdStyle} color:${clearColor}; font-weight:600;">${clearPct}%</td>
                <td style="${tdStyle} color:#ccc;">${xpPerRoom}</td>
                <td style="${tdStyle} color:#888;">${r.attempts || 0}</td>
            </tr>`;
        }

        html += '</tbody></table></div>';
        container.innerHTML = html;
        this._setStatus(
            usesSkipLevels
                ? 'Skilling clear rates calculated from automation skip levels.'
                : `Skilling clear rates calculated for level ${roomLevel}.`
        );
    }

    /** @private */
    async _onSkillingUpgradeAnalyze() {
        if (this._skillingRunning || this._upgradeRunning || this._runStarting || this.isRunning) return;
        if (this._forecastBlocks()) return;

        const roomLevel = this._getSkillingRoomLevels();
        const gameData = buildGameDataPayload();
        if (!gameData) {
            this._setStatus('No game data available.');
            return;
        }

        const editedDTOs = this._skillingEditor?.getEditedDTOs();
        if (!editedDTOs) {
            this._setStatus('No character data. Wait for editor to load.');
            return;
        }

        const selfHrid = this._skillingEditor.getSelfHrid();
        // A copy: the editor follows the game's level-ups in place, and the run keeps the build it started with
        const dto = structuredClone(editedDTOs[selfHrid] || Object.values(editedDTOs)[0]);
        if (!dto) {
            this._setStatus('No player data available.');
            return;
        }

        const crateHrids = this._getSkillingCrates();
        const targetSkill = this.panel.querySelector('#mwi-labsim-skilling-filter')?.value || null;
        const skillEquipmentMap = this._scopeSkillEquipmentMap(
            this._buildSkillEquipmentMap(gameData, dto.equipment),
            this._withSkillTalismans(dto),
            targetSkill,
            gameData
        );

        const progressEl = this.panel.querySelector('#mwi-labsim-skilling-progress');
        const resultsEl = this.panel.querySelector('#mwi-labsim-skilling-results');
        const calcBtn = this.panel.querySelector('#mwi-labsim-skilling-calc');
        const upgradeBtn = this.panel.querySelector('#mwi-labsim-skilling-upgrade');
        const stopBtn = this.panel.querySelector('#mwi-labsim-skilling-stop');
        progressEl.style.display = 'block';
        resultsEl.innerHTML = '';
        calcBtn.style.display = 'none';
        upgradeBtn.style.display = 'none';
        stopBtn.style.display = 'inline-block';
        this._skillingAborted = false;
        this._skillingRunning = true;
        // Stopped, or stale: a teardown bumps the token even when the same
        // character's panel is rebuilt, and the new run resets the flag
        const runToken = ++this._runStartToken;
        const isAborted = () => this._skillingAborted || runToken !== this._runStartToken;
        // The previous run's rows are about to be replaced, so ticks and answers
        // made against them mean nothing to the new table
        this._skillingAnalysis = null;
        this._skillingChecked = [];
        const goalResultsEl = this.panel.querySelector('#mwi-labsim-skilling-goal-results');
        if (goalResultsEl) goalResultsEl.innerHTML = '';
        this._updateSkillingCheckedCount();
        const eta = createEtaTracker();

        try {
            const analysisResult = await runSkillingUpgradeAnalysis(
                {
                    editorDTO: dto,
                    roomLevel,
                    crateHrids,
                    skillEquipmentMap,
                    targetSkill,
                    isSelf: Boolean(selfHrid) && dto.hrid === selfHrid,
                    // The Upgrade tab's "Guild-allowed only" box (default on), as the combat run reads it
                    guildShrineCapToGuild: this.panel.querySelector('#mwi-labsim-shrine-cap-guild')?.checked ?? true,
                },
                ({ current, total, description }) => {
                    if (isAborted()) return;
                    const fill = this.panel.querySelector('#mwi-labsim-skilling-progress-fill');
                    const text = this.panel.querySelector('#mwi-labsim-skilling-progress-text');
                    const { text: remaining } = eta.update(total > 0 ? current / total : 0);
                    if (fill) fill.style.width = `${Math.round((current / total) * 100)}%`;
                    if (text) {
                        text.textContent =
                            `${current} / ${total}` + (remaining ? ` · ${remaining}` : '') + `: ${description}`;
                    }
                },
                { abortSignal: isAborted }
            );

            // Community buffs are an argument to the skilling calculation rather
            // than anything on the character, so the shared analysis — which
            // works by applying a candidate to a DTO — has nowhere to put one.
            // They get a pass of their own, for the same reason house rooms do.
            await this._runSkillingCommunityPass({
                dto,
                roomLevel,
                crateHrids,
                skillEquipmentMap,
                targetSkill,
                gameData,
                analysisResult,
                isAborted,
                onProgress: ({ current, total, description }) => {
                    if (isAborted()) return;
                    const fill = this.panel.querySelector('#mwi-labsim-skilling-progress-fill');
                    const text = this.panel.querySelector('#mwi-labsim-skilling-progress-text');
                    if (fill) fill.style.width = `${total > 0 ? Math.round((current / total) * 100) : 100}%`;
                    if (text) text.textContent = `Community buffs ${current} / ${total}: ${description}`;
                },
            });

            // The results element this run started drawing into, still where it
            // was. A skilling analysis is not a worker run — it is a main-thread
            // loop that yields between candidates — so the `cancelSimulation()`
            // a feature teardown fires never reached it, and a run that outlived
            // a character switch came back to a panel that had been rebuilt for
            // somebody else. Drawn anyway, it replaced `_skillingSortHandler`
            // with one bound to the torn-down container, leaving the arriving
            // character's own sort handler orphaned on their table — every
            // later render stacked another, and sorting the skilling results
            // silently stopped working.
            if (this.panel?.contains(resultsEl)) {
                const context = this._buildSkillingContext({
                    dto,
                    roomLevel,
                    crateHrids,
                    skillEquipmentMap,
                    targetSkill,
                    gameData,
                    analysisResult,
                    isSelf: Boolean(selfHrid) && dto.hrid === selfHrid,
                });
                // One physical item that serves several rooms becomes one row,
                // before anything ranks or measures the per-skill halves of it
                if (analysisResult?.baseline && !isAborted()) {
                    mergeMultiSkillGearRows({
                        analysisResult,
                        baseSetup: context.baseSetup,
                        evaluate: context.evaluate,
                        roomLevel,
                        targetSkill,
                        gameData,
                        // An imported profile's single purchase is priced as its parts were: not from the live
                        // character's held copies
                        isSelf: Boolean(selfHrid) && dto.hrid === selfHrid,
                    });
                }
                if (analysisResult?.baseline && !isAborted()) {
                    await annotateRoomsReached({
                        rows: analysisResult.results,
                        baseSetup: context.baseSetup,
                        evaluate: context.evaluate,
                        roomLevel,
                        targetSkill,
                        abortSignal: isAborted,
                    });
                }
                if (analysisResult?.baseline && this._getSkillingRoomLevelsOn() && !isAborted()) {
                    await this._measureSkillingRoomLevels(
                        context,
                        ({ current, total, description }) => {
                            if (isAborted()) return;
                            const fill = this.panel?.querySelector('#mwi-labsim-skilling-progress-fill');
                            const text = this.panel?.querySelector('#mwi-labsim-skilling-progress-text');
                            if (fill) fill.style.width = `${total > 0 ? Math.round((current / total) * 100) : 100}%`;
                            if (text) text.textContent = `Room levels ${current} / ${total}: ${description}`;
                        },
                        isAborted
                    );
                }
                if (this.panel?.contains(resultsEl) && runToken === this._runStartToken) {
                    this._skillingAnalysis = analysisResult?.baseline ? context : null;
                    this._renderSkillingUpgradeResults(analysisResult, resultsEl);
                }
            }
        } catch (error) {
            console.error('[LabSimUI] Skilling upgrade analysis failed:', error);
            if (runToken === this._runStartToken) {
                this._setStatus('Skilling upgrade analysis failed: ' + error.message);
            }
        } finally {
            if (runToken === this._runStartToken) this._skillingRunning = false;
            progressEl.style.display = 'none';
            calcBtn.style.display = '';
            upgradeBtn.style.display = '';
            stopBtn.style.display = 'none';
        }
    }

    /**
     * The per-skill kits, with the pieces a single-skill run cannot feel removed.
     *
     * A skilling run over one skill used to weigh every noncombat piece the kit
     * had on — a Cooking run spent a full room evaluation on "Holy Chisel +5 →
     * +7", a crafting tool that cannot change a cooking room by any amount, and
     * then printed the +0.00% as though it were a finding. `scopeEquipmentToSkill`
     * decides what stays from the item's own stats, so it keeps up with the item
     * data rather than with a list kept here.
     *
     * Only for a single-skill run. Across every skill each kit is the kit some
     * room is actually wearing, and a chisel is exactly what the Crafting room
     * wants weighed.
     *
     * The kit is materialised for the target skill even when no loadout is
     * assigned to it, because the analysis falls back to the character's base
     * equipment when the map has no entry — and the base equipment is the
     * unscoped kit this is trying to avoid.
     *
     * @private
     * @param {Object} skillEquipmentMap - From `_buildSkillEquipmentMap`
     * @param {Object} dto - The editor's player
     * @param {string|null} targetSkill - The skill being simmed, when only one is
     * @param {Object} gameData - From `buildGameDataPayload`
     * @returns {Object} A per-skill equipment map
     */
    _scopeSkillEquipmentMap(skillEquipmentMap, dto, targetSkill, gameData) {
        if (!targetSkill) return skillEquipmentMap;
        const worn = skillEquipmentMap?.[targetSkill] || dto?.equipment || {};
        return {
            ...skillEquipmentMap,
            [targetSkill]: scopeEquipmentToSkill(worn, targetSkill, gameData?.itemDetailMap || {}),
        };
    }

    /**
     * Weigh one more level of each community buff the rooms being run can feel.
     *
     * The skilling tab could see the buffs — they have been part of the baseline
     * since the adapter started reading them — but never asked what another
     * level of one would do, which is the question a player who watches the
     * Gathering Quantity buff tick up actually has.
     *
     * Results are appended to the analysis the shared advisor returned, so one
     * table set covers the whole run. The XP baseline is filled in here when the
     * advisor did not need one: it only pays for the XP pass when something it
     * generated is ranked on XP, and the Experience buff is not something it
     * generates.
     *
     * @private
     * @param {Object} params - The run, plus `analysisResult` to append to
     * @returns {Promise<void>}
     */
    async _runSkillingCommunityPass({
        dto,
        roomLevel,
        crateHrids,
        skillEquipmentMap,
        targetSkill,
        gameData,
        analysisResult,
        onProgress,
        isAborted = () => this._skillingAborted,
    }) {
        if (!analysisResult || isAborted()) return;

        const skills = targetSkill ? [targetSkill] : SKILLING_SKILL_HRIDS;
        const actionTypes = skills.map((hrid) => hrid.replace('/skills/', '/action_types/'));
        const candidates = generateSkillingCommunityBuffCandidates(
            dto.communityBuffLevels,
            actionTypes,
            this._getSkillingCommunityTargetLevel()
        );
        if (!candidates.length) return;

        // The same average the advisor's own baseline is, computed from the same
        // per-skill results so a delta is a difference rather than a comparison
        // of two ways of measuring
        const average = (results, key) => {
            const active = results.filter((r) => !r.skipped && (!targetSkill || r.skillHrid === targetSkill));
            if (!active.length) return 0;
            return active.reduce((sum, r) => sum + (r[key] || 0), 0) / active.length;
        };
        const evaluate = (player) =>
            computeSkillingClearRatesFromEditor(roomLevel, player, crateHrids, gameData, skillEquipmentMap);

        const baselineResults = evaluate(dto);
        const baselineClearRate = average(baselineResults, 'clearChance');
        const baselineXpPerRoom = average(baselineResults, 'xpPerRoom');

        if (analysisResult.baseline && !analysisResult.baseline.xpPerRoom) {
            analysisResult.baseline.xpPerRoom = baselineXpPerRoom;
        }

        let current = 0;
        for (const candidate of candidates) {
            // Yield so a Stop click and the progress paint can land between runs
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (isAborted()) break;

            onProgress?.({ current, total: candidates.length, description: candidate.description });

            const modified = JSON.parse(JSON.stringify(dto));
            modified.communityBuffLevels = { ...(modified.communityBuffLevels || {}) };
            modified.communityBuffLevels[candidate.buffKey] = candidate.upgradeLevel;

            const results = evaluate(modified);
            const clearRate = average(results, 'clearChance');
            const xpPerRoom = average(results, 'xpPerRoom');

            analysisResult.results.push({
                candidate,
                // Neither gold nor tokens nor guild credits: donated cowbells,
                // and the level is the whole server's donations rather than a
                // purchase, so these rows are read on their delta
                costType: 'community',
                cost: null,
                cowbellCost: candidate.cowbellCost,
                clearRate,
                clearRateDelta: clearRate - baselineClearRate,
                xpPerRoom,
                xpPerRoomDelta: xpPerRoom - baselineXpPerRoom,
                metricType: candidate.metric,
            });

            current++;
            onProgress?.({ current, total: candidates.length, description: candidate.description });
        }
    }

    /** @private */
    _renderSkillingUpgradeResults(analysisResult, container, options = {}) {
        // The "Checked swaps" table above the generated one: the same columns and
        // breakdown, with no pick boxes (Sim together and the planner work from
        // the generated table's rows) and no status line of its own
        const checked = Boolean(options.checked);
        const results = analysisResult?.results;
        if (!results || !results.length) {
            container.innerHTML = checked
                ? ''
                : '<div style="color:#888; font-size:12px; padding:20px 0; text-align:center;">No upgrade candidates found.</div>';
            this._viewRedraws.delete(checked ? 'checked-skilling' : 'skilling');
            if (!checked) this._setStatus('No skilling upgrade candidates found.');
            return;
        }

        const baseline = analysisResult.baseline;
        // Present only when the room-level pass ran. Everything it adds is
        // behind this one value, so a run without it draws what it always did
        // apart from the pick checkboxes.
        const roomLevels = analysisResult.roomLevels || null;
        const targetFloor = Math.max(0, Math.floor(Number(roomLevels?.targetFloor) || 0));
        const extraFields = (r) => {
            const levels = roomLevels ? roomLevelCells(r, roomLevels) : null;
            return {
                result: r,
                pickIdx: results.indexOf(r),
                ...(levels
                    ? {
                          roomLevelDelta: levels.delta,
                          roomLevelStr: levels.deltaStr,
                          roomLevelColor: levels.deltaColor,
                          floorVal: levels.floor,
                          floorStr: levels.floorStr,
                          levelTitle: levels.title,
                          reachesTarget: levels.reachesTarget,
                      }
                    : {}),
            };
        };
        const tokenResults = results.filter((r) => r.costType === 'token');
        const goldResults = results.filter((r) => r.costType === 'gold');
        const guildResults = results.filter((r) => r.costType === 'guild');
        const communityResults = results.filter((r) => r.costType === 'community');
        const thStyle =
            'text-align:right; padding:4px; color:#888; border-bottom:1px solid #333; cursor:pointer; user-select:none;';
        const thLeftStyle =
            'text-align:left; padding:4px; color:#888; border-bottom:1px solid #333; cursor:pointer; user-select:none;';
        const tdStyle = 'padding:3px 4px; text-align:right;';
        // The same division the combat Upgrade tab makes: numbers right-aligned
        // and never wrapped, only the name column reflowing. A gear row's label
        // — "Maelstrom Plate Body ★ → Lumberjack's Top +5 (woodcutting)" — is
        // long enough to push every measured column off the panel on one line.
        const tdNameStyle =
            'padding:3px 4px; color:#e0e0e0; text-align:left; white-space:normal; ' +
            'overflow-wrap:anywhere; line-height:1.4;';

        const tokenRows = tokenResults.map((r) => {
            const clearRate = (r.clearRate || 0) * 100;
            const deltaVal = (r.clearRateDelta || 0) * 100;
            const deltaColor = deltaVal > 0 ? '#4caf50' : deltaVal < 0 ? '#f44336' : '#888';
            const tokenCost = r.tokenCost || 0;
            const tokensPerPct = deltaVal > 0 ? Math.round(tokenCost / deltaVal) : Infinity;
            // The Experience token buys XP, not clears, so its two columns are
            // the ones that carry its case; every other row leaves them blank
            const isXpRow = r.metricType === 'xpPerRoom';
            const xpDelta = r.xpPerRoomDelta || 0;
            const tokensPerXp = r.tokensPerXp ?? Infinity;

            return {
                ...extraFields(r),
                desc: r.candidate?.description || '',
                candidate: r.candidate,
                tokenCost,
                clearRate,
                clearRateStr: clearRate.toFixed(1) + '%',
                deltaVal,
                deltaStr: isXpRow ? '\u2014' : (deltaVal >= 0 ? '+' : '') + deltaVal.toFixed(2) + '%',
                deltaColor: isXpRow ? '#888' : deltaColor,
                tokensPerPct,
                tokenCostStr: tokenCost ? shortFigure(tokenCost) : '\u2014',
                exactHtml: exactFiguresHtml([
                    { label: 'Tokens', value: tokenCost, unit: 'tokens' },
                    { label: 'Tokens/1%', value: !isXpRow && deltaVal > 0 ? tokensPerPct : null, unit: 'tokens' },
                    { label: 'Tokens/XP', value: isXpRow ? tokensPerXp : null, unit: 'tokens' },
                ]),
                tokensPerPctStr: !isXpRow && deltaVal > 0 ? shortFigure(tokensPerPct) : '\u2014',
                xpDelta,
                xpDeltaStr: isXpRow ? (xpDelta >= 0 ? '+' : '') + xpDelta.toFixed(1) : '\u2014',
                xpDeltaColor: isXpRow && xpDelta > 0 ? '#4caf50' : '#888',
                tokensPerXp,
                tokensPerXpStr:
                    isXpRow && Number.isFinite(tokensPerXp) ? shortFigure(Math.round(tokensPerXp)) : '\u2014',
            };
        });

        const goldRows = goldResults.map((r) => {
            const clearRate = (r.clearRate || 0) * 100;
            const deltaVal = (r.clearRateDelta || 0) * 100;
            const deltaColor = deltaVal > 0 ? '#4caf50' : deltaVal < 0 ? '#f44336' : '#888';
            const goldPerPct = goldPerPercent(r.cost, deltaVal);
            // A skilling piece replacing combat armour is priced at the piece
            // alone — the plate goes back in the loadout, not on the market — and
            // a row whose cost is suspiciously *high* has to say why, the same
            // way the labyrinth's forced armor swaps do
            const kept = r.candidate?.keptItems || [];

            return {
                ...extraFields(r),
                desc: r.candidate?.description || '',
                candidate: r.candidate,
                cost: Number.isFinite(r.cost) ? r.cost : Infinity,
                costStr: goldCostCell(r.cost, r.costDetail),
                clearRate,
                clearRateStr: clearRate.toFixed(1) + '%',
                deltaVal,
                deltaStr: (deltaVal >= 0 ? '+' : '') + deltaVal.toFixed(2) + '%',
                deltaColor,
                goldPerPct,
                goldPerPctStr: goldPerPctCell(r.cost, deltaVal),
                // Whatever handoff buttons the shared builder emits — the same
                // ones the combat Upgrade tab's gear rows carry, since a
                // skilling tool is bought in exactly the same marketplace
                actions: combatSimUI.upgradeRowActionsHtml(r),
                roomsAffected: r.rooms?.affected ?? -1,
                roomsStr: r.rooms ? `${r.rooms.affected} / ${r.rooms.total}` : '\u2014',
                roomsTitle: r.rooms
                    ? `Moves ${r.rooms.affected} of the ${r.rooms.total} rooms in scope; the rest are unaffected.`
                    : '',
                tries: r.tries ?? Infinity,
                triesStr: Number.isFinite(r.tries) ? r.tries.toFixed(1) : '\u2014',
                triesDelta: r.triesDelta ?? 0,
                triesDeltaStr: Number.isFinite(r.triesDelta)
                    ? (r.triesDelta > 0 ? '+' : '') + r.triesDelta.toFixed(2)
                    : r.triesDelta === -Infinity
                      ? '-\u221e'
                      : '\u2014',
                triesDeltaColor: r.triesDelta < -1e-9 ? '#4caf50' : r.triesDelta > 1e-9 ? '#f44336' : '#888',
                keptNote: kept.length
                    ? r.candidate?.keptUnreached
                        ? `Costed as the new piece alone. ${kept
                              .map(
                                  (item) =>
                                      itemName(item.hrid) + (item.enhancementLevel ? ` +${item.enhancementLevel}` : '')
                              )
                              .join(', ')}: resale deliberately not credited, ${skillingKeptReason(r.candidate)}`
                        : `Costed as the new piece alone. ${kept
                              .map(
                                  (item) =>
                                      itemName(item.hrid) + (item.enhancementLevel ? ` +${item.enhancementLevel}` : '')
                              )
                              .join(
                                  ', '
                              )} is combat gear you keep in a loadout, so its resale is deliberately not credited — selling it to fund skilling gear is not a trade anybody makes.`
                    : '',
                exactHtml: goldExactHtml(r.cost, goldPerPct),
            };
        });

        // A shrine level is bought with guild credits and guild tokens at once \u2014
        // neither the token table nor the gold table can price it, so it gets its
        // own with both halves side by side
        const guildRows = guildResults.map((r) => {
            const clearRate = (r.clearRate || 0) * 100;
            const deltaVal = (r.clearRateDelta || 0) * 100;
            const deltaColor = deltaVal > 0 ? '#4caf50' : deltaVal < 0 ? '#f44336' : '#888';
            const goldPerPct = goldPerPercent(r.cost, deltaVal);
            const xpDelta = r.xpPerRoomDelta || 0;

            return {
                ...extraFields(r),
                desc: r.candidate?.description || '',
                candidate: r.candidate,
                actions: combatSimUI.upgradeRowActionsHtml(r),
                // Unpriced sorts last, as in the gear table: a missing price is not the cheapest shrine
                cost: Number.isFinite(r.cost) ? r.cost : Infinity,
                costStr: r.cost == null ? '\u2014' : partialCostMarkHtml(r, shortFigure(r.cost)),
                tokenCost: r.tokenCost || 0,
                tokenCostStr: shortFigure(r.tokenCost || 0),
                exactHtml: exactFiguresHtml([
                    {
                        label: partialCostOf(r) ? 'Cost (partial)' : 'Cost',
                        value: r.cost ?? null,
                        unit: 'coins',
                    },
                    { label: 'Tokens', value: r.tokenCost || 0, unit: 'guild tokens' },
                    { label: 'Gold/1%', value: goldPerPct > 0 ? goldPerPct : null, unit: 'coins' },
                ]),
                clearRate,
                clearRateStr: clearRate.toFixed(1) + '%',
                deltaVal,
                deltaStr: (deltaVal >= 0 ? '+' : '') + deltaVal.toFixed(2) + '%',
                deltaColor,
                goldPerPct,
                goldPerPctStr: markUnlessDash(r, goldPerPctCell(r.cost, deltaVal)),
                xpDelta,
                xpDeltaStr: Math.abs(xpDelta) > 1e-9 ? (xpDelta >= 0 ? '+' : '') + xpDelta.toFixed(1) : '\u2014',
                xpDeltaColor: xpDelta > 0 ? '#4caf50' : '#888',
                shrineNote: r.candidate?.needsShrineLevel
                    ? `Needs your guild's shrine at level ${r.candidate.needsShrineLevel} first`
                    : '',
            };
        });

        // A community buff level is not bought by anybody in particular — it is
        // what the server's donated minutes add up to — so there is no cost
        // column to rank on and the rows are read on their delta alone. The
        // cowbells-per-minute the game charges to keep the buff running is the
        // one real price there is, and it is shown as what it is.
        const communityRows = communityResults.map((r) => {
            const clearRate = (r.clearRate || 0) * 100;
            const deltaVal = (r.clearRateDelta || 0) * 100;
            const deltaColor = deltaVal > 0 ? '#4caf50' : deltaVal < 0 ? '#f44336' : '#888';
            const xpDelta = r.xpPerRoomDelta || 0;
            const isXpRow = r.metricType === 'xpPerRoom';

            return {
                ...extraFields(r),
                desc: r.candidate?.description || '',
                candidate: r.candidate,
                cowbellCost: r.cowbellCost ?? Infinity,
                cowbellCostStr: r.cowbellCost == null ? '—' : shortFigure(r.cowbellCost) + '/min',
                exactHtml: exactFiguresHtml([{ label: 'Cowbells', value: r.cowbellCost, unit: 'per minute' }]),
                clearRate,
                clearRateStr: clearRate.toFixed(1) + '%',
                deltaVal,
                deltaStr: isXpRow ? '—' : (deltaVal >= 0 ? '+' : '') + deltaVal.toFixed(2) + '%',
                deltaColor: isXpRow ? '#888' : deltaColor,
                xpDelta,
                xpDeltaStr: Math.abs(xpDelta) > 1e-9 ? (xpDelta >= 0 ? '+' : '') + xpDelta.toFixed(1) : '—',
                xpDeltaColor: xpDelta > 0 ? '#4caf50' : '#888',
            };
        });

        const sortState = {
            token: roomLevels ? { key: 'roomLevelDelta', dir: 'desc' } : { key: 'tokensPerPct', dir: 'asc' },
            gold: roomLevels ? { key: 'roomLevelDelta', dir: 'desc' } : { key: 'goldPerPct', dir: 'asc' },
            guild: roomLevels ? { key: 'roomLevelDelta', dir: 'desc' } : { key: 'goldPerPct', dir: 'asc' },
            community: { key: 'deltaVal', dir: 'desc' },
        };

        const arrow = (dir) => (dir === 'asc' ? ' \u25B2' : ' \u25BC');

        // A row with a large figure opens to show the whole number (the gold rows already open, for their
        // breakdown). Rows with nothing large stay plain.
        const exactRowAttrs = (table, i, row) =>
            ` style="border-bottom:1px solid #1a1a1a;${row.exactHtml ? ' cursor:pointer;' : ''}"` +
            (row.exactHtml ? ` data-skilling-exact-row="${table}-${i}"` : '');
        const exactDetailRow = (table, i, row, colspan) =>
            row.exactHtml
                ? `<tr data-skilling-exact-detail="${table}-${i}" style="display:none;">` +
                  `<td colspan="${colspan}" style="padding:6px 10px; background:${GAME_COLORS.raised}; border-bottom:1px solid #222;">${rowActionsDetailHtml(row.actions)}${row.exactHtml}</td></tr>`
                : '';
        const pickTh = '<th style="width:1%; border-bottom:1px solid #333;"></th>';
        const pickCellHtml = (row) =>
            checked
                ? '<td style="padding:3px 4px; width:1%;"></td>'
                : `<td style="padding:3px 4px; width:1%;"><input type="checkbox" data-skilling-pick="${row.pickIdx}"` +
                  `${this._skillingChecked.includes(row.pickIdx) ? ' checked' : ''} style="margin:0; cursor:pointer;" ` +
                  `title="Check to include in Sim together"></td>`;
        const roomLevelCellsHtml = (row) => {
            if (!roomLevels) return '';
            const floorColor = row.reachesTarget ? '#4caf50' : '#888';
            const reached = row.reachesTarget ? ' font-weight:700;' : '';
            return (
                `<td style="${tdStyle} color:${row.roomLevelColor}; font-weight:600;" title="${escapeHtmlAttribute(row.levelTitle)}">${row.roomLevelStr}</td>` +
                `<td data-reaches-target="${row.reachesTarget ? 1 : 0}" style="${tdStyle} color:${floorColor};${reached}" title="${escapeHtmlAttribute(row.levelTitle)}">${row.floorStr}</td>`
            );
        };
        const renderRoomLevelSummary = () => {
            const bar = `${Math.round((roomLevels.threshold || 0) * 100)}%`;
            const parts = [];
            if (roomLevels.baselineCleared) {
                parts.push(
                    `Today this setup clears room level <b>${roomLevels.baselineLevel}</b> at an average ${bar} — ` +
                        `floor <b>${roomLevels.baselineFloor}</b> finished` +
                        (roomLevels.baselineFloor > 0
                            ? ` (its exit room is level ${labyrinthFloorClearLevel(roomLevels.baselineFloor)})`
                            : '') +
                        '.'
                );
                parts.push(
                    `Levels is what the top ${roomLevels.shortlistSize} upgrades move that by; every other row ` +
                        'shows a dash because it was not searched.'
                );
            } else {
                parts.push(`No room level cleared at an average ${bar}, so there is no level to move.`);
            }
            if (targetFloor > 0) {
                const need = labyrinthFloorClearLevel(targetFloor);
                parts.push(
                    `Floor ${targetFloor} needs room level <b>${need}</b> — its exit room — ` +
                        `which is ${need - roomLevels.baselineLevel > 0 ? `${need - roomLevels.baselineLevel} levels away` : 'already cleared'}.`
                );
            }
            if (roomLevels.aborted) parts.push('Stopped early: the rows below it were never searched.');
            if (roomLevels.stale) {
                parts.push(
                    '<b>Target clear % has changed since these levels were measured: re-run Analyze Upgrades to re-measure.</b>'
                );
            }
            return (
                `<div data-skilling-room-level-summary style="margin:0 0 8px; padding:5px 8px; font-size:11px; color:#9ab; line-height:1.5; ` +
                `background:rgba(120,150,190,0.10); border:1px solid rgba(120,150,190,0.25); border-radius:5px;">` +
                parts.join(' ') +
                `</div>`
            );
        };

        const renderTokenTable = () => {
            const s = sortState.token;
            const th = (label, key, align) => {
                const style = align === 'left' ? thLeftStyle : thStyle;
                const ind = s.key === key ? arrow(s.dir) : '';
                return `<th data-sort-key="${key}" data-table="token" style="${style}">${label}${ind}</th>`;
            };

            let html = `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Token Upgrades</div>`;
            html +=
                '<div class="mwi-utable-wrap"><table class="mwi-utable-pick" style="width:100%; border-collapse:collapse; font-size:11px; margin-bottom:12px;">';
            html += `<thead><tr>
                ${pickTh}${th('Upgrade', 'desc', 'left')}
                ${th('Tokens', 'tokenCost', 'right')}
                ${th('Clear Rate', 'clearRate', 'right')}
                ${th('Delta', 'deltaVal', 'right')}${roomLevels ? th('Levels', 'roomLevelDelta', 'right') + th('Floor', 'floorVal', 'right') : ''}
                ${th('Tokens/1%', 'tokensPerPct', 'right')}
                ${th('XP/Room', 'xpDelta', 'right')}
                ${th('Tokens/XP', 'tokensPerXp', 'right')}
            </tr></thead><tbody>`;

            tokenRows.forEach((row, i) => {
                html += `<tr${exactRowAttrs('token', i, row)}>
                    ${pickCellHtml(row)}<td style="${tdNameStyle}">${simCandidateLabelHtml(row.candidate)}</td>
                    <td style="${tdStyle} color:#ccc;">${row.tokenCostStr}</td>
                    <td style="${tdStyle} color:#ccc;">${row.clearRateStr}</td>
                    <td style="${tdStyle} color:${row.deltaColor}; font-weight:600;">${row.deltaStr}</td>
                    ${roomLevelCellsHtml(row)}
                    <td style="${tdStyle} color:#888;">${row.tokensPerPctStr}</td>
                    <td style="${tdStyle} color:${row.xpDeltaColor}; font-weight:600;">${row.xpDeltaStr}</td>
                    <td style="${tdStyle} color:#888;">${row.tokensPerXpStr}</td>
                </tr>${exactDetailRow('token', i, row, 9 + (roomLevels ? 2 : 0))}`;
            });
            html += '</tbody></table></div>';
            return html;
        };

        const renderGuildTable = () => {
            const s = sortState.guild;
            const th = (label, key, align) => {
                const style = align === 'left' ? thLeftStyle : thStyle;
                const ind = s.key === key ? arrow(s.dir) : '';
                return `<th data-sort-key="${key}" data-table="guild" style="${style}">${label}${ind}</th>`;
            };

            let html = `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Guild Shrines</div>`;
            html +=
                '<div class="mwi-utable-wrap"><table class="mwi-utable-pick" style="width:100%; border-collapse:collapse; font-size:11px; margin-bottom:4px;">';
            html += `<thead><tr>
                ${pickTh}${th('Upgrade', 'desc', 'left')}
                ${th('Cost', 'cost', 'right')}
                ${th('Tokens', 'tokenCost', 'right')}
                ${th('Clear Rate', 'clearRate', 'right')}
                ${th('Delta', 'deltaVal', 'right')}${roomLevels ? th('Levels', 'roomLevelDelta', 'right') + th('Floor', 'floorVal', 'right') : ''}
                ${th('Gold/1%', 'goldPerPct', 'right')}
                ${th('XP/Room', 'xpDelta', 'right')}
            </tr></thead><tbody>`;

            guildRows.forEach((row, i) => {
                const note = row.shrineNote ? ` title="${row.shrineNote}"` : '';
                html += `<tr${exactRowAttrs('guild', i, row)}${note}>
                    ${pickCellHtml(row)}<td style="${tdNameStyle}">${simCandidateLabelHtml(row.candidate)}${row.shrineNote ? ' <span style="color:#ff9800;">*</span>' : ''}${rowActionsInlineHtml(row.actions)}</td>
                    <td style="${tdStyle} color:#ccc;">${row.costStr}</td>
                    <td style="${tdStyle} color:#ccc;">${row.tokenCostStr}</td>
                    <td style="${tdStyle} color:#ccc;">${row.clearRateStr}</td>
                    <td style="${tdStyle} color:${row.deltaColor}; font-weight:600;">${row.deltaStr}</td>
                    ${roomLevelCellsHtml(row)}
                    <td style="${tdStyle} color:#888;">${row.goldPerPctStr}</td>
                    <td style="${tdStyle} color:${row.xpDeltaColor}; font-weight:600;">${row.xpDeltaStr}</td>
                </tr>${exactDetailRow('guild', i, row, 9 + (roomLevels ? 2 : 0))}`;
            });
            html += '</tbody></table></div>';
            html += `<div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-bottom:12px;">
                Cost is in coins: the shrine credits at the cheapest items that convert into them, plus the guild
                tokens at the guild shop's exchange rate when one is known (with none, the credits alone). The
                tokens are also counted in their own column.${
                    guildRows.some((row) => row.shrineNote)
                        ? ' <span style="color:#ff9800;">*</span> needs a guild shrine upgrade first.'
                        : ''
                }
            </div>`;
            return html;
        };

        const renderCommunityTable = () => {
            const s = sortState.community;
            const th = (label, key, align) => {
                const style = align === 'left' ? thLeftStyle : thStyle;
                const ind = s.key === key ? arrow(s.dir) : '';
                return `<th data-sort-key="${key}" data-table="community" style="${style}">${label}${ind}</th>`;
            };

            let html = `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Community Buffs</div>`;
            html +=
                '<div class="mwi-utable-wrap"><table class="mwi-utable-pick" style="width:100%; border-collapse:collapse; font-size:11px; margin-bottom:4px;">';
            html += `<thead><tr>
                ${pickTh}${th('Upgrade', 'desc', 'left')}
                ${th('Cowbells', 'cowbellCost', 'right')}
                ${th('Clear Rate', 'clearRate', 'right')}
                ${th('Delta', 'deltaVal', 'right')}${roomLevels ? th('Levels', 'roomLevelDelta', 'right') + th('Floor', 'floorVal', 'right') : ''}
                ${th('XP/Room', 'xpDelta', 'right')}
            </tr></thead><tbody>`;

            communityRows.forEach((row, i) => {
                html += `<tr${exactRowAttrs('community', i, row)}>
                    ${pickCellHtml(row)}<td style="${tdNameStyle}">${simCandidateLabelHtml(row.candidate)}</td>
                    <td style="${tdStyle} color:#ccc;">${row.cowbellCostStr}</td>
                    <td style="${tdStyle} color:#ccc;">${row.clearRateStr}</td>
                    <td style="${tdStyle} color:${row.deltaColor}; font-weight:600;">${row.deltaStr}</td>
                    ${roomLevelCellsHtml(row)}
                    <td style="${tdStyle} color:${row.xpDeltaColor}; font-weight:600;">${row.xpDeltaStr}</td>
                </tr>${exactDetailRow('community', i, row, 7 + (roomLevels ? 2 : 0))}`;
            });
            html += '</tbody></table></div>';
            html += `<div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-bottom:12px;">
                A community buff's level is what the whole server's donated minutes add up to, so there is no price
                for one more level to rank on — the cowbell figure is what the game charges per minute to keep the
                buff running. A buff already at Lv${MAX_COMMUNITY_BUFF_LEVEL} (max) has no next level and is left out.
            </div>`;
            return html;
        };

        const renderGoldTable = () => {
            const s = sortState.gold;
            const th = (label, key, align) => {
                const style = align === 'left' ? thLeftStyle : thStyle;
                const ind = s.key === key ? arrow(s.dir) : '';
                return `<th data-sort-key="${key}" data-table="gold" style="${style}">${label}${ind}</th>`;
            };

            let html = checked
                ? this._checkedHeadingHtml('skilling')
                : `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Gear Upgrades</div>`;
            html +=
                '<div class="mwi-utable-wrap"><table class="mwi-utable-pick" style="width:100%; border-collapse:collapse; font-size:11px;">';
            html += `<thead><tr>
                ${pickTh}${th('Upgrade', 'desc', 'left')}
                ${th('Cost', 'cost', 'right')}
                ${th('Clear Rate', 'clearRate', 'right')}
                ${th('Delta', 'deltaVal', 'right')}${roomLevels ? th('Levels', 'roomLevelDelta', 'right') + th('Floor', 'floorVal', 'right') : ''}
                ${th('Gold/1%', 'goldPerPct', 'right')}
                ${th('Rooms', 'roomsAffected', 'right')}
                ${th('Tries', 'tries', 'right')}
                ${th('\u0394Tries', 'triesDelta', 'right')}
            </tr></thead><tbody>`;

            goldRows.forEach((row, i) => {
                const note = ` title="${escapeHtmlAttribute(row.keptNote || 'Click for the cost breakdown')}"`;
                html += `<tr data-skilling-gold-row="${i}" style="border-bottom:1px solid #1a1a1a; cursor:pointer;"${note}>
                    ${pickCellHtml(row)}<td style="${tdNameStyle}">${simCandidateLabelHtml(row.candidate)}${row.requirementHtml || ''}${rowActionsInlineHtml(row.actions)}${row.keptNote ? ' <span style="color:#ff9800;">*</span>' : ''}</td>
                    <td style="${tdStyle} color:#ccc;">${row.costStr}</td>
                    <td style="${tdStyle} color:#ccc;">${row.clearRateStr}</td>
                    <td style="${tdStyle} color:${row.deltaColor}; font-weight:600;">${row.deltaStr}</td>
                    ${roomLevelCellsHtml(row)}
                    <td style="${tdStyle} color:#888;">${row.goldPerPctStr}</td>
                    <td style="${tdStyle} color:${row.roomsAffected < 0 ? '#666' : '#8ab4f8'};" title="${escapeHtmlAttribute(row.roomsTitle)}">${row.roomsStr}</td>
                    <td style="${tdStyle} color:#ccc;">${row.triesStr}</td>
                    <td style="${tdStyle} color:${row.triesDeltaColor};">${row.triesDeltaStr}</td>
                </tr>
                <tr data-skilling-gold-detail="${i}" style="display:none;">
                    <td colspan="${9 + (roomLevels ? 2 : 0)}" style="padding:6px 10px; background:${GAME_COLORS.raised}; border-bottom:1px solid #222;">
                        ${rowActionsDetailHtml(row.actions)}
                        ${row.exactHtml}
                        <div data-skill-breakdown style="margin-bottom:4px; font-size:11px;"></div>
                        ${row.detailHtml}
                    </td>
                </tr>`;
            });
            html += '</tbody></table></div>';
            if (goldRows.some((row) => row.keptNote)) {
                html += `<div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-top:4px;">
                    <span style="color:#ff9800;">*</span> priced as the new piece alone: the combat gear it goes in
                    place of is kept for its loadout, so its resale is not credited against the purchase.
                </div>`;
            }
            return html;
        };

        // The same tables as cards. Each walks the table's own sorted rows and prints the table's own cell text;
        // Rank by writes the sort state a header click would; the pick box is the table's, with the same state
        const sectionPrefix = checked ? 'skc' : 'sk';
        const cardRank = (table, options) => ({
            options,
            state: sortState[table],
            bestDir: SINGLE_FIGHT_BEST_DIR,
            apply: (key) => Object.assign(sortState[table], singleFightHeaderSort(key)),
            bestFirst: () => {
                const best = SINGLE_FIGHT_BEST_DIR[sortState[table].key];
                if (best) sortState[table].dir = best;
            },
        });
        const levelColumns = roomLevels
            ? [
                  {
                      key: 'roomLevelDelta',
                      label: 'Levels',
                      band: 'delta',
                      html: (row) => row.roomLevelStr,
                      tone: (row) => (row.roomLevelStr === '\u2014' ? 'muted' : signTone(row.roomLevelDelta)),
                      title: (row) => row.levelTitle,
                  },
                  {
                      key: 'floorVal',
                      label: 'Floor',
                      band: 'delta',
                      html: (row) => row.floorStr,
                      tone: (row) => (row.reachesTarget ? 'good' : 'muted'),
                      title: (row) => row.levelTitle,
                  },
              ]
            : [];
        const levelOptions = roomLevels
            ? [
                  { key: 'roomLevelDelta', label: 'Levels' },
                  { key: 'floorVal', label: 'Floor' },
              ]
            : [];
        // The pick box rides beside the name, on the card's face: same attribute, same state, same click handler
        const pickHtml = (row) =>
            checked
                ? ''
                : `<label class="mwi-lab-pick"><input type="checkbox" data-skilling-pick="${row.pickIdx}"` +
                  `${this._skillingChecked.includes(row.pickIdx) ? ' checked' : ''}> Sim together</label>`;
        const clearRateColumn = {
            key: 'clearRate',
            label: 'Clear rate',
            band: 'face',
            html: (row) => row.clearRateStr,
            title: 'The average clear rate across the rooms in scope with this upgrade.',
        };
        const deltaColumn = {
            key: 'deltaVal',
            label: 'Delta',
            band: 'delta',
            html: (row) => row.deltaStr,
            tone: (row) => signTone(row.deltaVal),
            title: 'Change in clear rate, in percentage points. A dash on a row read on experience instead.',
        };
        const xpColumn = {
            key: 'xpDelta',
            label: 'XP/Room',
            band: 'delta',
            html: (row) => row.xpDeltaStr,
            tone: (row) => signTone(row.xpDelta),
            title: 'Change in experience per room.',
        };
        const skillSection = ({
            title,
            table,
            rows,
            columns,
            options,
            fallbackHead,
            extra,
            emptyText,
            noteHtml = '',
        }) =>
            title +
            this._labCardsSection({
                section: `${sectionPrefix}-${table}`,
                results: analysisResult,
                redraw: renderAll,
                emptyText,
                rank: cardRank(table, options),
                entries: labCardEntries({
                    rows,
                    columns,
                    headKey: sortState[table].key,
                    fallbackHead,
                    nameOf: (row) => row.desc,
                    nameHtmlOf: (row) => simCandidateLabelHtml(row.candidate),
                    keyOf: (row) => `${table}:${row.desc}`,
                    extra: (row) => ({ ...extra(row), notesHtml: pickHtml(row) + (row.requirementHtml || '') }),
                }),
            }) +
            noteHtml;
        const renderTokenCards = () =>
            skillSection({
                title: `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Token Upgrades</div>`,
                table: 'token',
                rows: tokenRows,
                fallbackHead: 'deltaVal',
                emptyText: 'No token upgrades to show.',
                options: [
                    { key: 'desc', label: 'Name' },
                    { key: 'tokenCost', label: 'Tokens' },
                    { key: 'clearRate', label: 'Clear rate' },
                    { key: 'deltaVal', label: 'Delta' },
                    ...levelOptions,
                    { key: 'tokensPerPct', label: 'Tokens/1%' },
                    { key: 'xpDelta', label: 'XP/Room' },
                    { key: 'tokensPerXp', label: 'Tokens/XP' },
                ],
                extra: (row) => ({ detailHtml: row.exactHtml || '' }),
                columns: [
                    {
                        key: 'tokenCost',
                        label: 'Tokens',
                        band: 'face',
                        html: (row) => dashToUnknown(row.tokenCostStr),
                        title: 'Labyrinth tokens this level costs, not coins.',
                    },
                    clearRateColumn,
                    {
                        key: 'tokensPerPct',
                        label: 'Tokens/1%',
                        band: 'face',
                        html: (row) => row.tokensPerPctStr,
                        title: 'Tokens per +1 percentage point of clear rate; a dash where it gains nothing or the row is read on experience.',
                    },
                    {
                        key: 'tokensPerXp',
                        label: 'Tokens/XP',
                        band: 'face',
                        html: (row) => row.tokensPerXpStr,
                        title: 'Tokens per +1 experience per room; only on the rows that buy experience.',
                    },
                    deltaColumn,
                    xpColumn,
                    ...levelColumns,
                ],
            });
        const renderGuildCards = () =>
            skillSection({
                title: `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Guild Shrines</div>`,
                table: 'guild',
                rows: guildRows,
                fallbackHead: 'deltaVal',
                emptyText: 'No guild shrines to show.',
                options: [
                    { key: 'desc', label: 'Name' },
                    { key: 'cost', label: 'Cost' },
                    { key: 'tokenCost', label: 'Tokens' },
                    { key: 'clearRate', label: 'Clear rate' },
                    { key: 'deltaVal', label: 'Delta' },
                    ...levelOptions,
                    { key: 'goldPerPct', label: 'Gold/1%' },
                    { key: 'xpDelta', label: 'XP/Room' },
                ],
                extra: (row) => ({
                    actionsHtml: row.actions || '',
                    unpriced: !Number.isFinite(row.cost),
                    detailHtml:
                        (row.exactHtml || '') +
                        (row.shrineNote
                            ? `<div style="color:#ff9800; margin-bottom:4px;">${row.shrineNote}</div>`
                            : ''),
                }),
                columns: [
                    {
                        key: 'cost',
                        label: 'Cost',
                        band: 'face',
                        html: (row) => dashToUnknown(row.costStr),
                        title: 'Coins: the shrine credits at the cheapest items that convert into them, plus the guild tokens at the exchange rate when one is known.',
                    },
                    {
                        key: 'tokenCost',
                        label: 'Tokens',
                        band: 'face',
                        html: (row) => row.tokenCostStr,
                        title: 'Guild tokens, counted not priced: nothing converts into them.',
                    },
                    clearRateColumn,
                    {
                        key: 'goldPerPct',
                        label: 'Gold/1%',
                        band: 'face',
                        html: (row) => (row.costStr === '\u2014' ? UNKNOWN_TEXT : row.goldPerPctStr),
                        title: 'Coins per +1 percentage point of clear rate, on the Cost above.',
                    },
                    deltaColumn,
                    xpColumn,
                    ...levelColumns,
                ],
            });
        const renderCommunityCards = () =>
            skillSection({
                title: `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Community Buffs</div>`,
                table: 'community',
                rows: communityRows,
                fallbackHead: 'deltaVal',
                emptyText: 'No community buffs to show.',
                options: [
                    { key: 'desc', label: 'Name' },
                    { key: 'cowbellCost', label: 'Cowbells' },
                    { key: 'clearRate', label: 'Clear rate' },
                    { key: 'deltaVal', label: 'Delta' },
                    ...levelOptions,
                    { key: 'xpDelta', label: 'XP/Room' },
                ],
                extra: (row) => ({ detailHtml: row.exactHtml || '' }),
                columns: [
                    {
                        key: 'cowbellCost',
                        label: 'Cowbells',
                        band: 'face',
                        html: (row) => dashToUnknown(row.cowbellCostStr),
                        title: 'Donated cowbells per minute the game charges to keep the buff running; not a price to buy a level.',
                    },
                    clearRateColumn,
                    deltaColumn,
                    xpColumn,
                    ...levelColumns,
                ],
            });
        const renderGoldCards = () =>
            skillSection({
                title: checked
                    ? this._checkedHeadingHtml('skilling')
                    : `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:4px;">Gear Upgrades</div>`,
                table: 'gold',
                rows: goldRows,
                fallbackHead: 'deltaVal',
                emptyText: 'No gear upgrades to show.',
                options: [
                    { key: 'desc', label: 'Name' },
                    { key: 'cost', label: 'Cost' },
                    { key: 'clearRate', label: 'Clear rate' },
                    { key: 'deltaVal', label: 'Delta' },
                    ...levelOptions,
                    { key: 'goldPerPct', label: 'Gold/1%' },
                    { key: 'roomsAffected', label: 'Rooms' },
                    { key: 'tries', label: 'Tries' },
                    { key: 'triesDelta', label: '\u0394Tries' },
                ],
                extra: (row) => ({
                    notesHtml: row.requirementHtml || '',
                    actionsHtml: row.actions || '',
                    unpriced: !Number.isFinite(row.cost),
                    detailHtml:
                        (row.keptNote
                            ? `<div style="color:#ff9800; margin-bottom:4px;">${escapeHtmlAttribute(row.keptNote)}</div>`
                            : '') +
                        (row.exactHtml || '') +
                        '<div data-skill-breakdown style="margin-bottom:4px; font-size:11px;"></div>' +
                        (row.detailHtml || ''),
                }),
                columns: [
                    {
                        key: 'cost',
                        label: 'Cost',
                        band: 'face',
                        html: (row) => (Number.isFinite(row.cost) ? row.costStr : UNKNOWN_TEXT),
                        title: 'Net coin cost. "free" costs nothing, "+X back" means the swap hands coins back, and unknown means part of it has no price.',
                    },
                    clearRateColumn,
                    {
                        key: 'goldPerPct',
                        label: 'Gold/1%',
                        band: 'face',
                        html: (row) => (Number.isFinite(row.cost) ? row.goldPerPctStr : UNKNOWN_TEXT),
                        title: 'Coins per +1 percentage point of clear rate; "pays for itself" where the swap hands coins back, a dash where it gains nothing.',
                    },
                    {
                        key: 'roomsAffected',
                        label: 'Rooms',
                        band: 'face',
                        html: (row) => row.roomsStr,
                        tone: (row) => (row.roomsAffected < 0 ? 'muted' : 'neutral'),
                        title: (row) => row.roomsTitle,
                    },
                    {
                        key: 'tries',
                        label: 'Tries',
                        band: 'face',
                        html: (row) => row.triesStr,
                        title: 'Expected attempts for a full pass over the rooms in scope.',
                    },
                    deltaColumn,
                    {
                        key: 'triesDelta',
                        label: '\u0394Tries',
                        band: 'delta',
                        html: (row) => row.triesDeltaStr,
                        tone: (row) =>
                            row.triesDelta === -Infinity ? 'good' : signTone(row.triesDelta, { lowerIsBetter: true }),
                        title: 'Change in those tries; negative is better.',
                    },
                    ...levelColumns,
                ],
            });

        const renderAll = () => {
            // Local levels and the route-comparison opt-in can change without a new analysis.
            // Refresh display-only fields for both views; keep the analyzed costs and scores.
            for (const row of goldRows) {
                row.requirementHtml = upgradeRequirementHtml(row.result);
                row.detailHtml = this._renderClearRateCostDetail(row.result, baseline);
            }
            sortUpgradeRows(tokenRows, sortState.token.key, sortState.token.dir);
            sortUpgradeRows(goldRows, sortState.gold.key, sortState.gold.dir);
            sortUpgradeRows(guildRows, sortState.guild.key, sortState.guild.dir);
            sortUpgradeRows(communityRows, sortState.community.key, sortState.community.dir);
            const asCards = this._labView() === 'cards';
            const baselineXp = baseline?.xpPerRoom || 0;
            let html = checked ? '' : this._labViewSwitchHtml();
            html += `<div style="color:#888; font-size:11px; margin-bottom:8px;">
                Baseline Avg Clear: <span style="color:#e0e0e0; font-weight:600;">${((baseline?.clearRate || 0) * 100).toFixed(1)}%</span>
                ${baselineXp > 0 ? ` · Avg XP/Room: <span style="color:#e0e0e0; font-weight:600;">${baselineXp.toFixed(1)}</span>` : ''}
            </div>`;
            if (roomLevels) html += renderRoomLevelSummary();
            if (tokenRows.length > 0) html += asCards ? renderTokenCards() : renderTokenTable();
            if (guildRows.length > 0) html += asCards ? renderGuildCards() : renderGuildTable();
            if (communityRows.length > 0) html += asCards ? renderCommunityCards() : renderCommunityTable();
            if (goldRows.length > 0) html += asCards ? renderGoldCards() : renderGoldTable();
            container.innerHTML = (combatSimUI.upgradeCostNoteHtml?.() ?? '') + html;
            this._registerViewRedraw(checked ? 'checked-skilling' : 'skilling', container, renderAll);
            // Re-wired on every render: a sort rebuilds the tables, and buttons
            // wired to the elements it threw away do nothing at all
            combatSimUI.wireUpgradeRowActions(container, 'LabSimUI');
            this._wireLabCards(container);
            if (checked) this._wireCheckedHeading('skilling', container);
        };

        renderAll();

        if (!checked)
            this._addCsvExport(container, 'labsim-skilling-upgrades', () => ({
                columns: [
                    { key: 'upgrade', label: 'Upgrade' },
                    { key: 'skill', label: 'Skill' },
                    { key: 'paidIn', label: 'Paid in' },
                    { key: 'cost', label: 'Gold cost' },
                    { key: 'tokenCost', label: 'Token cost' },
                    { key: 'costPartial', label: 'Price left out or guessed' },
                    { key: 'clearRate', label: 'Avg clear rate' },
                    { key: 'clearRateDelta', label: 'Clear rate change' },
                    { key: 'perPercent', label: 'Cost per +1%' },
                    { key: 'xpPerRoomDelta', label: 'XP/room change' },
                    { key: 'tokensPerXp', label: 'Tokens per +1 XP/room' },
                ],
                rows: results.map((r) => {
                    const paid = r.costType === 'token' ? r.tokenCost : r.cost;
                    const gain = (r.clearRateDelta || 0) * 100;
                    return {
                        upgrade: r.candidate?.description || '',
                        // Gear bought for one skill says which; an enhancement of
                        // something worn everywhere has no one skill to name
                        // a merged piece names every skill it serves
                        skill: (r.candidate?.skillKey ? [r.candidate.skillKey] : r.candidate?.skillKeys || [])
                            .map((key) => String(key).replace('/skills/', ''))
                            .join(', '),
                        paidIn: CSV_PAID_IN[r.costType] || 'gold',
                        cost: r.costType === 'token' ? null : wholeCoins(r.cost),
                        tokenCost: r.costType === 'gold' || r.costType === 'community' ? null : (r.tokenCost ?? null),
                        costPartial: csvPartialCost(r),
                        clearRate: r.clearRate ?? null,
                        clearRateDelta: r.clearRateDelta ?? null,
                        perPercent: gain > 0 && paid ? Math.round(paid / gain) : null,
                        xpPerRoomDelta: r.xpPerRoomDelta ?? null,
                        tokensPerXp: Number.isFinite(r.tokensPerXp) ? Math.round(r.tokensPerXp) : null,
                    };
                }),
            }));

        // The container persists across Analyze runs — replace the previous
        // sort handler instead of stacking a new one each analysis
        // (the checked-swaps table keeps its own handler, on its own container)
        const handlerField = checked ? '_skillingSwapSortHandler' : '_skillingSortHandler';
        if (this[handlerField]) {
            container.removeEventListener('click', this[handlerField]);
        }
        this[handlerField] = (e) => {
            // A pick box is a choice about the row, not a click on the row
            const pick = e.target.closest('input[data-skilling-pick]');
            if (pick) {
                this._toggleSkillingPick(Number(pick.dataset.skillingPick), pick.checked);
                return;
            }
            const exactRow = e.target.closest('tr[data-skilling-exact-row]');
            if (exactRow) {
                const detail = container.querySelector(
                    `[data-skilling-exact-detail="${exactRow.dataset.skillingExactRow}"]`
                );
                if (detail) detail.style.display = detail.style.display === 'none' ? 'table-row' : 'none';
                return;
            }
            // A row's own handoff buttons come first — a click on "Buy" is not a
            // request to unfold the row it sits in
            const expandable = e.target.closest('tr[data-skilling-gold-row]');
            if (expandable && !e.target.closest('[data-buy-action]')) {
                const detail = container.querySelector(
                    `[data-skilling-gold-detail="${expandable.dataset.skillingGoldRow}"]`
                );
                if (detail) {
                    detail.style.display = detail.style.display === 'none' ? 'table-row' : 'none';
                    // Worked out on first look: it is a few room evaluations per
                    // row, which nobody pays for the rows they never open
                    const slot = detail.querySelector('[data-skill-breakdown]');
                    if (slot && !slot.dataset.filled) {
                        slot.dataset.filled = '1';
                        slot.innerHTML = this._renderSkillBreakdown(
                            goldRows[Number(expandable.dataset.skillingGoldRow)]?.result
                        );
                    }
                }
                return;
            }
            const th = e.target.closest('th[data-sort-key]');
            if (!th) return;
            const table = th.dataset.table;
            const key = th.dataset.sortKey;
            const state = sortState[table];
            if (state.key === key) {
                state.dir = state.dir === 'desc' ? 'asc' : 'desc';
            } else {
                state.key = key;
                state.dir = key === 'desc' ? 'asc' : 'desc';
            }
            renderAll();
        };
        container.addEventListener('click', this[handlerField]);

        if (checked) return;
        this._updateSkillingCheckedCount();
        this._setStatus(`${results.length} skilling upgrade candidates analyzed.`);
    }

    /**
     * Open the panel.
     *
     * @param {Object} [options] - `remember: false` when reopening at start-up,
     *   so restoring a panel is not itself recorded as opening one
     */
    show({ remember = true } = {}) {
        if (!this.panel) return;
        if (remember) saveOpenState(GEOMETRY_KEY, true);
        this._shown = true;

        this.panel.style.display = 'flex';
        this._stopIconRefresh ||= watchSimIconRefresh(this.panel);
        bringPanelToFront(this.panel);
        this._populateMonsters();
        // The character may have changed while the panel was closed
        if (this._activeTab === 'forecast') this._forecast?.show();

        if (!this._editor.isInitialized()) {
            this._editor.initEditor();
            // The first monster in the list is selected but was never chosen,
            // so the handler that applies its labyrinth loadout never ran — the
            // default monster opened on whatever gear happened to be on, which
            // is the one case where the panel silently disagreed with every
            // other monster in the list.
            //
            // Only on the first initialization: reapplying on every open would
            // throw away gear changed by hand since.
            this._whenEditorReady().then(() => {
                const selected = this.panel?.querySelector('#mwi-labsim-monster')?.value;
                if (selected) this._onMonsterChange(selected);
            });
        }
    }

    /** Open the panel on the Run tab (the command palette) */
    showForecast() {
        if (!this.panel) return;
        if (this.panel.style.display === 'none') this.show();
        else bringPanelToFront(this.panel);
        this.minimizeCtl?.setCollapsed(false);
        this._switchTab('forecast');
    }

    /** @param {Object} [options] - `remember: false` to close without forgetting it was open */
    hide({ remember = true } = {}) {
        if (!this.panel) return;
        if (remember) saveOpenState(GEOMETRY_KEY, false);
        this.panel.style.display = 'none';
        this._stopIconRefresh?.();
        this._stopIconRefresh = null;
    }

    toggle() {
        if (!this.panel) return;
        if (this.panel.style.display !== 'none') this.hide();
        else this.show();
    }

    /**
     * Build the panel if the page was left with it up, before anything has asked for it. The build's own
     * `restore()` shows it.
     * @param {() => boolean} stillWanted - False once the feature has been switched off again
     */
    reopenWhenReady(stillWanted) {
        reopenIfLeftOpen(GEOMETRY_KEY, () => {
            if (stillWanted()) this.buildPanel();
        });
    }

    /**
     * Reopen if the page was left with this panel up.
     *
     * The waiting is `panel-geometry.js`'s: the answer lives in IndexedDB, which
     * is not open yet when the panel is built.
     */
    restore() {
        reopenIfLeftOpen(GEOMETRY_KEY, () => {
            // Already opened by whoever built it: showing again would undo what that open set up
            if (!this._shown) this.show({ remember: false });
        });
    }

    /**
     * Open the panel preconfigured from a labyrinth tile: combat tiles select
     * the monster (applying its assigned labyrinth loadout) at the tile's room
     * level; skilling tiles open the Skilling tab with the room level set and
     * the skill's loadout row filtered.
     * @param {Object} detail - { monsterHrid?, skillHrid?, roomLevel? }
     */
    async openPreconfigured(detail = {}) {
        if (!this.panel) return;
        if (this.panel.style.display === 'none') {
            this.show();
        } else {
            bringPanelToFront(this.panel);
        }
        // A minimized panel has its tab bar and every body hidden; switching a
        // tab on it would show one body under no tab bar. Unfold first so the
        // requested tab, switched to below, is what ends up visible.
        this.minimizeCtl?.setCollapsed(false);

        const roomLevel = Math.round(Number(detail.roomLevel) || 0);

        if (detail.monsterHrid) {
            this._switchTab('configure');
            const select = this.panel.querySelector('#mwi-labsim-monster');
            if (select) select.value = detail.monsterHrid;
            if (roomLevel > 0) {
                const levelInput = this.panel.querySelector('#mwi-labsim-level');
                if (levelInput) levelInput.value = roomLevel;
            }
            // Applying the assigned loadout needs the editor loaded
            await this._whenEditorReady();
            this._onMonsterChange(detail.monsterHrid);
        } else if (detail.skillHrid) {
            this._switchTab('skilling');
            if (roomLevel > 0) {
                const useSkip = this.panel.querySelector('#mwi-labsim-skilling-useskip');
                const levelInput = this.panel.querySelector('#mwi-labsim-skilling-level');
                if (useSkip) useSkip.checked = false;
                if (levelInput) {
                    levelInput.disabled = false;
                    levelInput.value = roomLevel;
                }
            }
            const filter = this.panel.querySelector('#mwi-labsim-skilling-filter');
            if (filter && [...filter.options].some((o) => o.value === detail.skillHrid)) {
                filter.value = detail.skillHrid;
                filter.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }
    }

    /**
     * Wait (up to ~10s) for the configure editor to finish initializing.
     * @private
     * @returns {Promise<boolean>} True when the editor is ready
     */
    async _whenEditorReady() {
        for (let i = 0; i < 40; i++) {
            if (this._editor?.isInitialized()) return true;
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        return this._editor?.isInitialized() || false;
    }

    destroy() {
        this._stopIconRefresh?.();
        this._stopIconRefresh = null;
        if (this._openRequestHandler) {
            document.removeEventListener('mwi-labsim-open', this._openRequestHandler);
            this._openRequestHandler = null;
        }
        if (this.elapsedTimer) {
            clearInterval(this.elapsedTimer);
            this.elapsedTimer = null;
        }
        this._detachDrag?.();
        this._detachDrag = null;
        this.minimizeCtl?.destroy();
        this.minimizeCtl = null;
        if (this.panel) {
            unregisterFloatingPanel(this.panel);
            this.panel.remove();
            this.panel = null;
        }
        this._forecast?.destroy();
        this._forecast = null;
        this.isRunning = false;
        this._runStartToken++;
        this._runStarting = false;
        this._upgradeRunning = false;
        this._upgradeAborted = true;
        this._skillingRunning = false;
        // A reading of one character's build and the ticks made on it
        this._skillingAnalysis = null;
        this._skillingChecked = [];
        this._skillingGoalKey = null;
        this._skillingInputsKey = null;
        // The budget typed for one character is not the arriving character's
        this._allFightsBudgetText = undefined;
        this._allFightsBudget = undefined;
        // The next build reads every grouped key back and notes it again
        this._storedValues.clear();
        this._upgradeRunStarted = false;
        // Queued swaps belong to the character being torn down; the arriving one
        // reads its own back from storage
        this._checkedSwaps = { combat: [], skilling: [] };
        this._swapOptions = sanitizeSwapOptions(null);
        this._swapsLoaded = false;
        this._swapsBase = null;
        this._swapsLastRead = null;
        this._swapsUnread = null;
        this._swapsRetry = null;
        this._clearSwapRetryTimer();
        this._optionEdits = [];
        this._upgradeOrderSection = null;
        this._clearVerify();
        this._triggerChoices = sanitizeLabTriggerChoices(null);
        this._triggerTargets = { scopeMode: 'current', groups: [], note: '' };
        // What the last result found, shown on the Tune triggers header while it is collapsed
        this._triggerSummary = '';
        this._triggerRefreshSeq++;
        clearTimeout(this._editorEditTimer);
        this._editorEditTimer = null;
        this._editorEditSig = null;
        if (this._editor) this._editor.reset();
        if (this._skillingEditor) this._skillingEditor.reset();
        this._maxLevel = null;
        // The Find Max box is rebuilt unticked, so the mode it set goes with the panel it belonged to
        this._labyFindMaxMode = false;
        this._labyResults = null;
        this._upgradeTargetHrids = null;
        // "I picked a crate by hand" is a choice about the panel that is being
        // torn down here, not a standing preference. destroy() runs on a
        // character switch (the feature is disabled and re-initialised around
        // it), so leaving these set means the arriving character's freshly
        // built dropdowns skip _applyEquippedCratesTo and sit on the markup's
        // hardcoded Expert — scoring their fight against crates they may not
        // own, silently, until they notice and touch the dropdown themselves.
        this._skillingCratesUserSet = false;
        this._combatCratesUserSet = false;
        // Typed-over token levels are per-panel state, not a standing
        // preference; the stored value is re-read by the next build's
        // _restoreTokenBuffLevels().
        this._tokenBuffOverrides = {};
        this._importedBuild = false;
        this._importedLevels = null;
        this._ownCratePicks = null;
        // Every sim behind this panel is a worker run, and the feature's
        // `disable()` rejects all of them through `cancelSimulation()` — except
        // the Skilling tab's upgrade analysis, which is main-thread arithmetic
        // that yields between candidates and stops only when this flag is set.
        // Nothing set it here, so a switch left it running against the
        // departing character's build: it kept burning CPU, and its progress
        // callbacks re-read `this.panel` on every tick, so once the arriving
        // character's panel was built it drove *their* progress bar and text
        // from a run that was never theirs — with the Stop button that could
        // have ended it torn down along with the panel it belonged to.
        this._skillingAborted = true;
        // Everything below is a reading of one character's build. None of it is
        // re-derived on the way back in — `_maxLevelByMonster` is consulted only
        // when a monster is missing from it, and the rest is simply redrawn — so
        // left standing it becomes the arriving character's answer.
        //
        // `_maxLevelByMonster` is the worst of them: the highest room level that
        // character could clear, fed straight into the next fight setup as
        // `simMaxLevel`.
        this._maxLevelByMonster = {};
        this._maxLevelSigByMonster = {};
        this._allFightsResult = null;
        this._unwatchNarrowWindow();
        this._openCards = new Set();
        this._cardShowAll = new Set();
        this._openGlossaries = new Set();
        this._cardRegistry = new Map();
        this._cardSections = new Map();
        this._viewRedraws = new Map();
        this._viewRedrawOwed = false;
        this._orderViewDrawn = null;
        this._rememberedLabResults = null;
        this._rememberedOrderSection = null;
        this._upgradePlayerName = null;
        this._houseScanNote = null;
        this._restoredUpgradeAt = null;
        this._restoredUpgradeMeta = null;
        // A fresh store rather than a cleared one: the runs live in storage, and
        // the next panel should read them back rather than start empty
        this._comparison = new LabComparisonStore();
    }

    /**
     * Let the panel be dragged by its header, remembering where it is dropped.
     *
     * The shared helper rather than a local copy: it carries the click-vs-drag
     * guard and the pointer/touch handling, and — the point of the change — a
     * drop that actually goes somewhere is written to the geometry store, so the
     * panel stops snapping back to the top-right corner on every reload.
     *
     * @param {HTMLElement} handle - The bar you grab
     * @private
     */
    _setupDrag(handle) {
        this._detachDrag?.();
        this._detachDrag = makeDraggable(this.panel, handle, (position) => {
            saveGeometry(GEOMETRY_KEY, { left: parseFloat(position.left), top: parseFloat(position.top) });
        });
    }

    /**
     * Remember how big the panel is, and where its left edge ended up.
     *
     * The left grip moves the left edge as it resizes, so a saved size without
     * the position it was reached at would put the panel back somewhere it never
     * was.
     *
     * @private
     */
    _persistPanelGeometry() {
        if (!this.panel) return;
        const rect = this.panel.getBoundingClientRect();
        saveGeometry(GEOMETRY_KEY, {
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            left: Math.round(rect.left),
            top: Math.round(rect.top),
        });
    }

    /**
     * Put the panel back where and how it was left.
     *
     * Clamping lives in `panel-geometry.js`, so geometry saved in a larger window
     * cannot open the panel off-screen or wider than it can be resized back from.
     *
     * @private
     */
    _restorePanelGeometry() {
        restoreGeometry(this.panel, GEOMETRY_KEY, { width: MIN_PANEL_WIDTH, height: MIN_PANEL_HEIGHT });
    }

    /**
     * The two bottom corner grips.
     *
     * Kept bespoke rather than moved to `makeResizable`, which only offers the
     * bottom-right corner — the left grip, which holds the right edge still while
     * the left one follows the cursor, is the whole reason a panel docked against
     * the right of the screen can be widened at all.
     *
     * @param {HTMLElement} handle - The grip
     * @param {'left'|'right'} [corner] - Which corner it sits in
     * @private
     */
    _setupResize(handle, corner = 'right') {
        handle.style.touchAction = 'none';
        handle.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const startX = e.clientX;
            const startY = e.clientY;
            const startWidth = this.panel.offsetWidth;
            const startHeight = this.panel.offsetHeight;
            // The panel opens anchored to the right of the window; growing it
            // leftwards means moving its left edge, so pin the position it is
            // at now and drive it from the left from here on
            const startLeft = this.panel.getBoundingClientRect().left;
            this.panel.style.left = `${startLeft}px`;
            this.panel.style.right = 'auto';
            bringPanelToFront(this.panel);

            // A press that drags nothing saves nothing: the rect may be where a small window holds the panel
            let moved = false;
            const onMove = (ev) => {
                moved = true;
                const dx = ev.clientX - startX;
                const newWidth = Math.max(MIN_PANEL_WIDTH, corner === 'left' ? startWidth - dx : startWidth + dx);
                const newHeight = Math.max(MIN_PANEL_HEIGHT, startHeight + (ev.clientY - startY));
                // Clamped at the minimum the left edge stops moving too, rather
                // than sliding the panel along while it refuses to shrink
                if (corner === 'left') this.panel.style.left = `${startLeft + (startWidth - newWidth)}px`;
                this.panel.style.width = `${newWidth}px`;
                this.panel.style.height = `${newHeight}px`;
            };
            const onUp = () => {
                document.removeEventListener('pointermove', onMove);
                document.removeEventListener('pointerup', onUp);
                document.removeEventListener('pointercancel', onUp);
                if (moved) this._persistPanelGeometry();
            };
            document.addEventListener('pointermove', onMove);
            document.addEventListener('pointerup', onUp);
            document.addEventListener('pointercancel', onUp);
        });
    }
}

/**
 * What a whole-run analysis has just committed to, in one sentence.
 *
 * Nothing about the Upgrade tab is refused for being large any more — ability
 * swaps across a full labyrinth used to be, and the refusal landed on the one
 * scope where the question is most worth asking. What replaces the refusal is
 * this: the count is put in front of the player before the first simulation,
 * while Stop still costs nothing, and if the run is large enough that each
 * simulation has been shortened to fit, the sentence says so rather than letting
 * a noisier table pass for the same table.
 *
 * @param {Object} plan - The `plan` an all-fights analysis reports up front
 * @returns {string} Status line text
 */
export function describeAllFightsPlan(plan) {
    if (!plan) return '';
    const head =
        `${plan.candidates.toLocaleString()} upgrades across ${plan.fights} fights — ` +
        `${plan.sims.toLocaleString()} simulations (each upgrade only in the rooms it reaches)`;
    if (!plan.reduced) return `${head}. Stop cancels at any point.`;
    return (
        `${head}. Big enough that each one runs ${Math.round(plan.trialScale * 100)}% of the ${plan.requestedHours}h ` +
        'asked for — every fight is still simulated, the win rates are just noisier ' +
        '(Sim settings: "Shorten above N sims"). Stop cancels at any point.'
    );
}

/**
 * Which build guide each loadout was read as playing, in one clause.
 *
 * The swap generator narrows a loadout to its archetype's own ability set when
 * it can name the archetype off the weapon, and falls back to offering every
 * style-compatible ability in the game when it cannot. Those are different
 * questions producing differently trustworthy tables, and after pooling the
 * results carry no trace of which loadout got which. A loadout that fell back is
 * the one a reader most needs to know about: its rows came out of a search wide
 * enough that the guide's own answer may not be in them at all.
 *
 * @param {Array<Object>} archetypes - `[{loadoutName, archetype, label}]` from the analysis
 * @returns {string} Status clause, empty when there is nothing to report
 */
export function describeArchetypes(archetypes) {
    if (!archetypes?.length) return '';
    const parts = archetypes.map((entry) => {
        const name = entry.loadoutName || 'Loadout';
        if (!entry.archetype) return `${name} → no archetype (all abilities offered)`;
        return `${name} → ${entry.label || entry.archetype}`;
    });
    return ` Swaps: ${parts.join(', ')}.`;
}

/**
 * The status clause for gear the analysis left out because every stat it changes is one a Labyrinth fight never
 * reads (experience, loot, task damage). Said out loud so the missing rows are not mistaken for a bug.
 *
 * @param {Array<{description: string, stats: string}>} skipped - `skippedInert` from the analysis
 * @returns {string} Status clause, empty when nothing was left out
 */
export function describeInertSkips(skipped) {
    if (!skipped?.length) return '';
    const shown = skipped
        .slice(0, 6)
        .map((entry) => entry.description)
        .join(', ');
    const more = skipped.length > 6 ? `, and ${skipped.length - 6} more` : '';
    return (
        ` Not simulated (they change only stats a Labyrinth fight never reads: experience, loot, task damage): ` +
        `${skipped.length} gear upgrade${skipped.length === 1 ? '' : 's'} — ${shown}${more}. ` +
        'A hand-checked swap is always simulated.'
    );
}

const labSimUI = new LabSimUI();
export default labSimUI;
