/**
 * Task Profit Display
 * Shows profit calculation on task cards
 * Expandable breakdown on click
 */

import { savedCombatLoadout } from '../../utils/loadout-equipment.js';
import config from '../../core/config.js';
import { dockWhenNarrow } from '../../utils/responsive-dock.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import webSocketHook from '../../core/websocket.js';
import { getSettingDefinition } from '../../core/settings-schema.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { findActionInput, resolveDetailPanel, PANEL_SELECTOR } from '../../utils/action-panel-helper.js';
import { padFightCount } from '../../utils/fight-confidence.js';
import {
    ensureZoneAndTier,
    readDifficultyTier,
    characterIdentityChanged,
    runZoneOpenExclusive,
    openCombatZoneAtTierSequence,
} from '../../utils/combat-zone-open.js';
import { calculateTaskProfit, calculateTaskRewardValue, formatTokenFigure } from './task-profit-calculator.js';
import { computeZoneBottleneck, ZONE_SIM_HOURS } from './task-zone-bottleneck.js';
import {
    createMedianHint,
    formatPercentSuffix,
    getZoneEstimatePercent,
    paddedZoneFights,
    zoneBottleneckEstimate,
    zoneMonsterThresholds,
} from './task-zone-estimate-percentile.js';
import {
    isCardInConfirmState,
    isConfirmPendingFor,
    armConfirmSettleWatch,
    onConfirmFlowSettled,
    shouldSkipConfirmingCard,
    noteCardTaskDrawn,
} from './task-card-state.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { timeReadable, formatPercentage, formatKMB } from '../../utils/formatters.js';
import { GAME, TOOLASHA } from '../../utils/selectors.js';
import { calculateSecondsForActions, calculateActionsPerHour } from '../../utils/profit-helpers.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { debugEquipmentSpeedBonuses, parseEquipmentSpeedBonuses } from '../../utils/equipment-parser.js';
import { MIN_ACTION_TIME_SECONDS } from '../../utils/profit-constants.js';
import { readScoped, writeScoped } from '../../utils/character-key.js';
import { runSimulation } from '../combat-sim/combat-sim-runner.js';
import { partyForZone } from '../combat-sim/zone-party.js';
import { TASK_DAMAGE_PER_MONSTER } from '../combat-sim/engine/task-damage-mode.js';
import {
    buildAllPlayerDTOs,
    buildGameDataPayload,
    getCommunityBuffs,
    applyLoadoutSnapshotToDTO,
    calculateSimRevenue,
} from '../combat-sim/combat-sim-adapter.js';
// Lazy accessor: in production multi-bundle builds, the UI bundle loads after Combat.
// Resolve at runtime through the bundle bridge to share the initialized instance,
// with a fallback to the static import for dev single-bundle builds.
import loadoutSnapshotLocal from '../combat/loadout-snapshot.js';
import { loadoutSnapshot } from '../../utils/bundle-bridge.js';
import { runningAction } from '../../utils/combat-actions.js';
import { ladderScoreRows } from '../../utils/zone-score.js';
import { capProfitRateCached } from '../../utils/liquidity-cap.js';
import { resolveZoneTier, describeZoneTier, goTierMode, GO_TIER_BEST } from '../../utils/zone-tier-memory.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { stableStringify } from '../../utils/stable-stringify.js';
function getLoadoutSnapshot() {
    return loadoutSnapshot() || loadoutSnapshotLocal;
}

/**
 * Every setting that draws something on a task card through this module. Any one of them on keeps
 * the module running; the registry gate, initialize() and the teardown on a switch-off all read this
 * one list, so a setting added here cannot be left out of one of them.
 */
const TASK_DISPLAY_SETTING_KEYS = [
    'taskProfitCalculator',
    'taskGoMerge',
    'taskQueuedIndicator',
    'taskMaterialsIndicator',
    'taskEfficiencyRating',
    'taskCombatEstimate',
    'taskSpeedBreakdown',
];

// Compiled regex pattern (created once, reused for performance)
const REGEX_TASK_PROGRESS = /(\d+)\s*\/\s*(\d+)/;
const RATING_MODE_TOKENS = 'tokens';
const RATING_MODE_GOLD = 'gold';

/**
 * Solo/Zone, per character: which one is right depends on what that character
 * fights, and the iron cow does not want the market character's answer.
 */
const ESTIMATE_MODE_KEY = 'taskEstimateMode';

/**
 * The rating mode to use when the setting has not been stored yet.
 * Read from the settings schema so an unset setting behaves exactly as the
 * settings UI says it will, rather than silently rating in tokens.
 * @returns {string} Rating mode
 */
function getRatingMode() {
    const schemaDefault = getSettingDefinition('taskEfficiencyRatingMode')?.default || RATING_MODE_GOLD;
    const mode = config.getSettingValue('taskEfficiencyRatingMode', schemaDefault);
    return mode === RATING_MODE_TOKENS || mode === RATING_MODE_GOLD ? mode : schemaDefault;
}

// A median over one or two cards is not a board, so rules built on it stay
// quiet until enough cards carry a rating for "the board" to mean anything.
const MIN_RATED_CARDS_FOR_MEDIAN = 3;

/** How long a shared task sim result stands before it is re-run */
const ZONE_SIM_TTL_MS = 3 * 60 * 1000;

/** Marks a combat estimate container that is showing a result a progress change can redraw */
const COMBAT_ESTIMATE_RESULT_CLASS = 'mwi-combat-est-result';

/** How many times one estimate restarts because the zone's tier changed while it simulated */
const MAX_RETIER_RERUNS = 2;

/** How many attempts an automatic estimate gets when the player's own simulation cancels it */
const MAX_AUTOMATIC_ATTEMPTS = 3;

/**
 * Fallback tier for a combat task estimate when the zone is nowhere in the
 * player's own action queue — `lastUsedTierForZone` (`utils/combat-actions.js`)
 * found nothing, so there is no honest tier to simulate or to send Go to, and
 * this is the same T0 the card and Go have always fallen back to. See
 * `_resolveEstimateTier` and `_applyGoEstimate`.
 */
const GO_ESTIMATE_TIER = 0;

/**
 * Whether a combat action is a monster's own fight: one task monster per fight and nothing else, as the
 * game's Go opens for a Defeat task (`/actions/combat/black_bear`, `maxSpawnCount` 1 on the live client),
 * as opposed to the zone it also spawns in (`/actions/combat/bear_with_it`). There a kill is a fight.
 * @param {Object|undefined} action - The action's `actionDetailMap` entry
 * @param {string|undefined} monsterHrid
 * @returns {boolean}
 */
export function isMonsterOwnFight(action, monsterHrid) {
    if (!action || !monsterHrid) return false;
    const fightInfo = action.combatZoneInfo?.fightInfo;
    if (!fightInfo || action.combatZoneInfo?.isDungeon) return false;
    if ((fightInfo.bossSpawns || []).length > 0) return false;
    const spawnInfo = fightInfo.randomSpawnInfo;
    const spawns = spawnInfo?.spawns || [];
    if (spawns.length === 0 || !spawns.every((spawn) => spawn.combatMonsterHrid === monsterHrid)) return false;
    return Number(spawnInfo.maxSpawnCount) === 1;
}

/**
 * How long the coalesced card refresh waits for the rest of the panel to arrive.
 *
 * Cards land one at a time, and each used to schedule its own pass over every
 * card on screen — twenty cards, twenty full passes, all with the same answer.
 */
const CARD_REFRESH_MS = 150;

/**
 * Median of a list of numbers.
 * @param {number[]} values - Values (need not be sorted)
 * @returns {number|null} Median, or null for an empty list
 */
function medianOf(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Read back the efficiency ratings already rendered on the visible task cards.
 *
 * Reading the rendered values rather than recomputing keeps every rule that
 * compares tasks against each other on exactly the numbers the player can see,
 * and costs nothing — the ratings are already on the page.
 *
 * `hours` is the span the rating was computed over — the FULL task, which is
 * what makes a rate comparable between a fresh card and a nearly-finished one.
 * It is read off the rating line itself. The remaining-time host is only a
 * fallback for paint from before the rating carried its own basis; a caller
 * amortising anything over those hours would be setting a part-task cost
 * against whole-task rates.
 *
 * @param {Iterable<HTMLElement>} cards - Visible task cards
 * @returns {{ratingMode: string, median: number|null, entries: Map<HTMLElement, {value: number, hours: number|null}>}}
 */
function readVisibleTaskRatings(cards) {
    const ratingMode = getRatingMode();
    const entries = new Map();
    const values = [];

    for (const card of cards) {
        const ratingLine = card.querySelector?.('.mwi-task-profit-rating');
        if (!ratingLine || ratingLine.dataset.ratingMode !== ratingMode) continue;

        const value = Number.parseFloat(ratingLine.dataset.ratingValue ?? '');
        if (!Number.isFinite(value) || ratingLine.dataset.ratingPartial === 'true') continue;

        const ratedHours = Number.parseFloat(ratingLine.dataset.ratingHours ?? '');
        let hours = Number.isFinite(ratedHours) && ratedHours > 0 ? ratedHours : null;
        if (hours === null) {
            const secondsHost = card.querySelector('[data-completion-seconds]');
            const seconds = Number.parseFloat(secondsHost?.dataset.completionSeconds ?? '');
            hours = Number.isFinite(seconds) && seconds > 0 ? seconds / 3600 : null;
        }

        entries.set(card, { value, hours });
        values.push(value);
    }

    return {
        ratingMode,
        median: values.length >= MIN_RATED_CARDS_FOR_MEDIAN ? medianOf(values) : null,
        entries,
    };
}

const HOUSE_ROOM_MAP = {
    '/action_types/cheesesmithing': '/house_rooms/forge',
    '/action_types/cooking': '/house_rooms/kitchen',
    '/action_types/crafting': '/house_rooms/workshop',
    '/action_types/foraging': '/house_rooms/garden',
    '/action_types/milking': '/house_rooms/dairy_barn',
    '/action_types/tailoring': '/house_rooms/sewing_parlor',
    '/action_types/woodcutting': '/house_rooms/log_shed',
    '/action_types/brewing': '/house_rooms/brewery',
};

/**
 * Actions per hour once the task badge applies, kept under the game's 3 s floor.
 * The rate handed in is already floored at 3 s; the game divides the action time by task speed before that
 * floor, so the badge can shorten an action down to 3 s and no further. Capping the product restores that order
 * exactly. The calculator's own copy (task-profit-calculator.js `withTaskSpeed`) prices the same hours.
 * @param {number} actionsPerHour - Actions per hour without task speed
 * @returns {number} Actions per hour with task speed
 */
function taskSpeedActionsPerHour(actionsPerHour) {
    const multiplier = 1 + (dataManager.getTaskSpeedBonus() || 0) / 100;
    return Math.min(3600 / MIN_ACTION_TIME_SECONDS, actionsPerHour * multiplier);
}

/**
 * Calculate task completion time in seconds based on task progress and action rates
 * @param {Object} profitData - Profit calculation result
 * @returns {number|null} Completion time in seconds or null if unavailable
 */
function calculateTaskCompletionSeconds(profitData) {
    const actionsPerHour = profitData?.action?.details?.actionsPerHour;
    const totalQuantity = profitData?.taskInfo?.quantity;

    if (!actionsPerHour || !totalQuantity) {
        return null;
    }

    const currentProgress = profitData.taskInfo.currentProgress || 0;
    const remainingActions = Math.max(totalQuantity - currentProgress, 0);
    if (remainingActions <= 0) {
        return 0;
    }

    const efficiencyMultiplier = profitData.action.details.efficiencyMultiplier || 1;
    const baseActionsNeeded = Math.ceil(remainingActions / (efficiencyMultiplier > 0 ? efficiencyMultiplier : 1));

    const adjustedActionsPerHour = taskSpeedActionsPerHour(actionsPerHour);

    return calculateSecondsForActions(baseActionsNeeded, adjustedActionsPerHour);
}

/**
 * Calculate total task time in seconds (full quantity, ignoring progress)
 * Used for rate calculations (gold/hr) where we need the overall rate, not time remaining.
 * @param {Object} profitData - Profit calculation result
 * @returns {number|null} Total task time in seconds or null if unavailable
 */
function calculateTaskTotalSeconds(profitData) {
    const actionsPerHour = profitData?.action?.details?.actionsPerHour;
    const totalQuantity = profitData?.taskInfo?.quantity;

    if (!actionsPerHour || !totalQuantity) {
        return null;
    }

    const efficiencyMultiplier = profitData.action?.details?.efficiencyMultiplier || 1;
    const baseActionsNeeded = Math.ceil(totalQuantity / (efficiencyMultiplier > 0 ? efficiencyMultiplier : 1));

    const adjustedActionsPerHour = taskSpeedActionsPerHour(actionsPerHour);

    return calculateSecondsForActions(baseActionsNeeded, adjustedActionsPerHour);
}

/**
 * The marks in front of a figure that holds the task's token rewards: "≥" when some contents have no price, "~" when
 * some are priced only by the game's value map.
 * @param {boolean} [isPartial] - The figure is a floor
 * @param {boolean} [isEstimated] - The figure rests on an estimate
 * @returns {string} Prefix
 */
function rewardMark(isPartial, isEstimated) {
    return `${isPartial ? '≥ ' : ''}${isEstimated ? '~' : ''}`;
}

/**
 * The mark a figure carries when it rests on a crafted item nobody quotes (priced from its crafting cost),
 * the same one the action tile and the pinned page put after theirs.
 * @param {Object} profitData - Profit calculation result
 * @param {number} [quantity] - Actions the figure covers; with none left the sale price is not in it
 * @returns {string} ' ⚠' or ''
 */
function estimatedSaleMark(profitData, quantity = profitData.action?.breakdown?.quantity) {
    return profitData.action?.outputPriceEstimated && !profitData.hasMissingPrices && quantity !== 0 ? ' ⚠' : '';
}

/**
 * Calculate task efficiency rating data
 * @param {Object} profitData - Profit calculation result
 * @param {string} ratingMode - Rating mode (tokens or gold)
 * @returns {Object|null} Rating data or null if unavailable
 */
function calculateTaskEfficiencyRating(profitData, ratingMode) {
    const completionSeconds = calculateTaskTotalSeconds(profitData);
    if (!completionSeconds || completionSeconds <= 0) {
        return null;
    }

    const hours = completionSeconds / 3600;

    if (ratingMode === RATING_MODE_GOLD) {
        // The rate is over the whole task, so it is the whole task's profit that
        // divides the whole task's hours — the remaining-only figure the card
        // headlines would make a half-done task look half as good.
        const ratedProfit = profitData.fullTotalProfit ?? profitData.totalProfit;
        if (profitData.rewards?.error || ratedProfit === null || ratedProfit === undefined) {
            return {
                value: null,
                hours,
                unitLabel: 'gold/hr',
                error: profitData.rewards?.error || 'Missing price data',
            };
        }

        return {
            value: ratedProfit / hours,
            hours,
            unitLabel: 'gold/hr',
            isPartial: Boolean(profitData.isPartial),
            error: null,
        };
    }

    const tokensReceived = profitData.rewards?.breakdown?.tokensReceived ?? 0;
    return {
        value: tokensReceived / hours,
        hours,
        unitLabel: 'tokens/hr',
        error: null,
    };
}

/**
 * Build a materials availability badge for production tasks
 * Shows how many actions the player can complete with current inventory
 * @param {Object} profitData - Profit calculation result
 * @returns {HTMLElement|null} Badge element or null if not applicable
 */
/**
 * Build inventory lookup map (itemHrid → count) for inventory location only
 * @returns {Object} Map of itemHrid to count
 */
function buildInventoryMap() {
    const inventory = dataManager.getInventory();
    const invMap = {};
    if (inventory) {
        for (const item of inventory) {
            if (item.itemLocationHrid === '/item_locations/inventory') {
                invMap[item.itemHrid] = (invMap[item.itemHrid] || 0) + item.count;
            }
        }
    }
    return invMap;
}

/**
 * Calculate materials availability from material list and inventory map
 * @param {Array} materials - Array of { h: itemHrid, a: amountPerAction, n: name }
 * @param {number} remaining - Remaining actions needed
 * @param {Object} invMap - Inventory map (itemHrid → count)
 * @returns {Object} { craftable, details: [{ name, have, need, enough }] }
 */
function calcMaterialsAvailability(materials, remaining, invMap) {
    let craftable = Infinity;
    const details = [];
    for (const mat of materials) {
        const have = invMap[mat.h] || 0;
        const need = mat.a * remaining;
        const canDo = Math.floor(have / mat.a);
        if (canDo < craftable) craftable = canDo;
        details.push({ name: mat.n, have, need, enough: have >= need });
    }
    if (craftable === Infinity) craftable = 0;
    return { craftable, details };
}

function buildMaterialsBadge(profitData) {
    if (profitData.type !== 'production') return null;

    const materialCosts = profitData.action?.details?.materialCosts;
    if (!materialCosts || materialCosts.length === 0) return null;

    const remaining = Math.max((profitData.taskInfo?.quantity || 0) - (profitData.taskInfo?.currentProgress || 0), 0);
    if (remaining <= 0) return null;

    const invMap = buildInventoryMap();

    // Build materials data with names for display
    const materialsJson = [];
    for (const mat of materialCosts) {
        if (!mat.amount || mat.amount <= 0) continue;
        materialsJson.push({ h: mat.itemHrid, a: mat.amount, n: mat.itemName || mat.itemHrid });
    }
    if (materialsJson.length === 0) return null;

    const { craftable, details } = calcMaterialsAvailability(materialsJson, remaining, invMap);
    const enough = craftable >= remaining;

    // Container
    const container = document.createElement('div');
    container.className = 'mwi-task-materials';
    container.style.cssText = 'margin-top: 2px; font-size: 0.7rem;';

    // Store data for live inventory updates. The parsed list is kept on the
    // element too, so a refresh does not re-parse it for every card
    container.dataset.materials = JSON.stringify(materialsJson);
    container._mwiMaterials = materialsJson;
    container.dataset.remaining = remaining;

    // Clickable summary line
    const summary = document.createElement('div');
    summary.style.cssText = 'cursor: pointer; user-select: none;';
    summary.style.color = enough ? '#4ade80' : config.COLOR_WARNING;
    summary.textContent = `\u{1F4E6} ${craftable}/${remaining} \u25B8`;
    summary.setAttribute('data-materials-summary', 'true');
    summary.dataset.toggle = 'materials';
    container.appendChild(summary);

    // Expandable detail section (hidden by default)
    const detailSection = document.createElement('div');
    detailSection.setAttribute('data-materials-detail', 'true');
    detailSection.style.cssText =
        'display: none; margin-top: 4px; padding: 4px 6px; background: rgba(0,0,0,0.2); border-radius: 4px;';
    renderMaterialDetails(detailSection, details);
    container.appendChild(detailSection);

    // Toggle detail on click
    summary.addEventListener('click', (e) => {
        e.stopPropagation();
        const hidden = detailSection.style.display === 'none';
        // The list is not redrawn while closed, so the bag and the progress may have moved since it was drawn
        const left = parseInt(container.dataset.remaining, 10) || 0;
        if (hidden) {
            renderMaterialDetails(
                detailSection,
                calcMaterialsAvailability(materialsJson, left, buildInventoryMap()).details
            );
        }
        detailSection.style.display = hidden ? 'block' : 'none';
        const prefix = `\u{1F4E6} ${summary.dataset.craftable || craftable}/${left}`;
        summary.textContent = `${prefix} ${hidden ? '\u25BE' : '\u25B8'}`;
    });

    summary.dataset.craftable = craftable;

    return container;
}

/**
 * Render material detail lines into a container
 * @param {HTMLElement} container - Detail section element
 * @param {Array} details - Array of { name, have, need, enough }
 */
function renderMaterialDetails(container, details) {
    container.innerHTML = '';
    for (const d of details) {
        const line = document.createElement('div');
        line.style.color = d.enough ? '#4ade80' : config.COLOR_WARNING;
        line.textContent = `${d.name}: ${formatKMB(d.have)} / ${formatKMB(d.need)}`;
        container.appendChild(line);
    }
}

/**
 * Recalculate all visible materials badges using fresh inventory data
 */
function refreshMaterialsBadges() {
    const containers = document.querySelectorAll('.mwi-task-materials');
    if (containers.length === 0) return;

    const invMap = buildInventoryMap();

    for (const container of containers) {
        let materials = container._mwiMaterials;
        if (!materials) {
            try {
                materials = JSON.parse(container.dataset.materials);
                container._mwiMaterials = materials;
            } catch {
                continue;
            }
        }

        // Derive remaining live from the task card's progress text — the stored
        // dataset value is frozen at first render while progress keeps advancing.
        let remaining = parseInt(container.dataset.remaining, 10) || 0;
        const taskNode = container.closest('[class*="RandomTask_randomTask"]');
        if (taskNode) {
            for (const div of taskNode.querySelectorAll('div')) {
                const text = div.textContent.trim();
                if (text.startsWith('Progress:')) {
                    const match = text.match(REGEX_TASK_PROGRESS);
                    if (match) {
                        remaining = Math.max(parseInt(match[2], 10) - parseInt(match[1], 10), 0);
                        container.dataset.remaining = remaining;
                    }
                    break;
                }
            }
        }

        const { craftable, details } = calcMaterialsAvailability(materials, remaining, invMap);
        const enough = craftable >= remaining;

        // Update summary line
        const summary = container.querySelector('[data-materials-summary]');
        if (summary) {
            const detailSection = container.querySelector('[data-materials-detail]');
            const expanded = detailSection && detailSection.style.display !== 'none';
            summary.style.color = enough ? '#4ade80' : config.COLOR_WARNING;
            summary.textContent = `\u{1F4E6} ${craftable}/${remaining} ${expanded ? '\u25BE' : '\u25B8'}`;
            summary.dataset.craftable = craftable;
        }

        // Update detail section if visible
        const detailSection = container.querySelector('[data-materials-detail]');
        if (detailSection && detailSection.style.display !== 'none') {
            renderMaterialDetails(detailSection, details);
        }
    }
}

const HEX_COLOR_PATTERN = /^#?[0-9a-f]{6}$/i;

/**
 * Convert a hex color to RGB
 * @param {string} hex - Hex color string
 * @returns {Object|null} RGB values or null when invalid
 */
function parseHexColor(hex) {
    if (!hex || !HEX_COLOR_PATTERN.test(hex)) {
        return null;
    }

    const normalized = hex.startsWith('#') ? hex.slice(1) : hex;
    return {
        r: Number.parseInt(normalized.slice(0, 2), 16),
        g: Number.parseInt(normalized.slice(2, 4), 16),
        b: Number.parseInt(normalized.slice(4, 6), 16),
    };
}

/**
 * Convert RGB values to a CSS color string
 * @param {Object} rgb - RGB values
 * @returns {string} CSS rgb color string
 */
function formatRgbColor({ r, g, b }) {
    return `rgb(${r}, ${g}, ${b})`;
}

/**
 * Interpolate between two RGB colors
 * @param {Object} startColor - RGB start color
 * @param {Object} endColor - RGB end color
 * @param {number} ratio - Interpolation ratio
 * @returns {Object} RGB color
 */
function interpolateRgbColor(startColor, endColor, ratio) {
    return {
        r: Math.round(startColor.r + (endColor.r - startColor.r) * ratio),
        g: Math.round(startColor.g + (endColor.g - startColor.g) * ratio),
        b: Math.round(startColor.b + (endColor.b - startColor.b) * ratio),
    };
}

/**
 * Convert a rating value into a relative gradient color
 * @param {number} value - Rating value
 * @param {number} minValue - Minimum rating value
 * @param {number} maxValue - Maximum rating value
 * @param {string} minColor - CSS color for lowest value
 * @param {string} maxColor - CSS color for highest value
 * @param {string} fallbackColor - Color to use when value is invalid
 * @returns {string} CSS color value
 */
function getRelativeEfficiencyGradientColor(value, minValue, maxValue, minColor, maxColor, fallbackColor) {
    if (!Number.isFinite(value) || !Number.isFinite(minValue) || !Number.isFinite(maxValue) || maxValue <= minValue) {
        return fallbackColor;
    }

    const startColor = parseHexColor(minColor);
    const endColor = parseHexColor(maxColor);
    if (!startColor || !endColor) {
        return fallbackColor;
    }

    const normalized = (value - minValue) / (maxValue - minValue);
    const clamped = Math.min(Math.max(normalized, 0), 1);
    const blendedColor = interpolateRgbColor(startColor, endColor, clamped);
    return formatRgbColor(blendedColor);
}

/**
 * A simulated kill rate for the card: whole from 10 up, one decimal below that.
 *
 * @param {number} killsPerHour - Unrounded rate
 * @returns {string}
 */
function formatKillRate(killsPerHour) {
    if (killsPerHour >= 10 || killsPerHour <= 0) return formatKMB(Math.round(killsPerHour));
    if (killsPerHour < 0.05) return '&lt;0.1'; // goes into innerHTML
    return String(Number(killsPerHour.toFixed(1)));
}

/**
 * TaskProfitDisplay class manages task profit UI
 */
class TaskProfitDisplay {
    constructor() {
        this.isActive = false;
        this.unregisterHandlers = []; // Store unregister functions
        this.retryHandler = null; // Retry handler reference for cleanup
        this.marketDataRetryHandler = null; // Market data retry handler
        this.pendingTaskNodes = new Set(); // Track task nodes waiting for data
        this.eventListeners = new WeakMap(); // Store listeners for cleanup
        this._estimateLayouts = new Map();
        // One owner per estimate container, including queued work and tier retries. A newer
        // request or a return to config invalidates every await belonging to the previous owner.
        this._combatEstimateRequests = new WeakMap();
        this.isInitialized = false;
        this.timerRegistry = createTimerRegistry();
        // Shared per-zone task sims, keyed by character, zone, tier, loadout and
        // effective player/buff inputs. Ordinary Solo targets have separate entries
        // from full-zone sims and other monsters. Expired entries are pruned;
        // replaced game tables also invalidate a hit.
        this._zoneSimCache = new Map();
        // taskNode → { zoneHrid, predictedFights }, the last successfully completed
        // estimate for that card. Cleared the instant a new run starts (config
        // re-render or `_runCombatSimEstimate` itself) so a failed re-run, or one
        // still in flight, never leaves a stale zone/count behind for Go to use.
        this._cardEstimates = new WeakMap();
        // taskNode -> { zoneHrid, mode, monsterHrid, characterId }, what the last valid estimate named while
        // a tier-change redo of it is in flight (or waiting in the queue). A redo only changes the tier and
        // the count, never the zone, so Go keeps opening that zone meanwhile instead of falling to the
        // game's own default. Dropped by anything that makes the zone untrustworthy: a reroll, a player
        // re-run, a failure, the setting going off, and the redo finishing (the fresh estimate replaces it).
        this._staleGoEstimates = new WeakMap();
        this._estimateMode = 'solo'; // Last-used Solo/Zone choice (persisted)
        this.marketDataInitPromise = null; // Guard against duplicate market data inits
        // Bumped by disable() so an addProfitToTask() call already resumed from an await knows its
        // render is stale and must not touch the DOM — isInitialized alone misses a disable()
        // immediately followed by a re-initialize while the call is still suspended.
        this._renderGeneration = 0;
        this._simQueue = Promise.resolve();
        /** Automatic tier-change re-simulations waiting their turn, run one at a time */
        this._retierQueue = [];
        this._retierRunning = false;
        this._retierActive = null;
        this._retierActiveRequest = null;
        this._retierActiveForce = false;
        // One pending refresh per source, so a burst of messages runs it once
        this._questsTimer = null;
        this._actionsTimer = null;
        this._materialsTimer = null;
        /** The one pending "redraw the cards" pass, shared by every card that arrives */
        this._cardRefreshTimer = null;
    }

    /**
     * Setup settings listeners for feature toggle and color changes
     */
    setupSettingListener() {
        // Each of these starts the module when it is the first one on and stops it when it is the
        // last one off. The registry records the module as started once it has initialized it and
        // never starts it again, so after this module has stopped itself only this can restart it.
        for (const key of TASK_DISPLAY_SETTING_KEYS) {
            config.onSettingChange(key, (value) => this.applyDisplaySetting(key, value));
        }

        config.onSettingChange('taskEfficiencyRatingMode', () => {
            if (this.isInitialized) {
                this.updateTaskProfits(true);
            }
        });

        // Which tier an estimate uses changed: redo the open ones at the tier it now picks
        config.onSettingChange('taskCombatGoTier', () => this._retierOpenCombatEstimates({ all: true }));
        // Best tier scores each tier's volume-capped profit; the other modes do not read it
        config.onSettingChange('profitCalc_liquidityShare', () => {
            if (goTierMode() === GO_TIER_BEST) this._retierOpenCombatEstimates({ all: true });
        });

        // An open zone result's summary quotes this coverage; redraw it from
        // the cached sim, the same way a progress change does
        config.onSettingChange('taskCombatEstimatePercentile', () => {
            if (this.isInitialized) {
                this._refreshOpenCombatEstimates({ force: true });
            }
        });

        config.onSettingChange('taskEfficiencyGradient', () => {
            if (this.isInitialized) {
                this.updateEfficiencyGradientColors();
            }
        });

        config.onSettingChange('color_accent', () => {
            if (this.isInitialized) {
                this.refresh();
            }
        });

        // Pricing settings: task profit/reward figures are computed from the
        // shared pricing mode, +1 tick toggle and key pricing (dungeon tasks), so a change has to force a
        // rebuild the same way taskEfficiencyRatingMode already does.
        config.onSettingChange('profitCalc_pricingMode', () => {
            if (this.isInitialized) {
                this.updateTaskProfits(true);
            }
        });

        for (const key of [...PATIENT_TICK_SETTING_KEYS, IRONCOW_VALUATION_SETTING, 'profitCalc_keyPricingMode']) {
            config.onSettingChange(key, () => {
                if (this.isInitialized) {
                    this.updateTaskProfits(true);
                }
            });
        }
    }

    /**
     * Whether any task-card setting this module draws for is on — the registry's gate as well as
     * this module's own.
     * @returns {boolean}
     */
    shouldEnable() {
        return TASK_DISPLAY_SETTING_KEYS.some((key) => Boolean(config.getSetting(key)));
    }

    /**
     * Bring the module in line with one task-card setting after it changed: start it, stop it, or
     * redraw what the setting draws.
     * @param {string} key - One of TASK_DISPLAY_SETTING_KEYS
     * @param {*} value - Its new value
     */
    applyDisplaySetting(key, value) {
        if (!this.shouldEnable()) {
            this.disable();
            return;
        }
        if (!this.isInitialized) {
            this.initialize();
            return;
        }
        if (key === 'taskQueuedIndicator') {
            if (value) {
                this.updateQueuedIndicators();
            } else {
                document.querySelectorAll('.mwi-task-queued-indicator').forEach((el) => el.remove());
            }
            return;
        }
        if (key === 'taskCombatEstimate' && !value) {
            this._combatEstimateRequests = new WeakMap();
            this._cardEstimates = new WeakMap();
            this._staleGoEstimates = new WeakMap();
        }
        this.updateTaskProfits(true);
    }

    /**
     * Initialize task profit display
     */
    initialize() {
        // Guard FIRST (before feature check)
        if (this.isInitialized) {
            return;
        }

        // Restore the last-used Solo/Zone estimate mode (fire and forget —
        // worst case an early card renders with the default before this lands)
        this._loadEstimateMode();

        if (!this.shouldEnable()) {
            return;
        }

        // Set up retry handler for when game data loads
        if (!dataManager.getInitClientData()) {
            if (!this.retryHandler) {
                this.retryHandler = () => {
                    // Retry all pending task nodes
                    this.retryPendingTasks();
                };
                dataManager.on('character_initialized', this.retryHandler);
            }
        }

        // Set up retry handler for when market data loads
        if (!this.marketDataRetryHandler) {
            this.marketDataRetryHandler = () => {
                // Retry all pending task nodes when market data becomes available
                this.retryPendingTasks();
            };
            dataManager.on('expected_value_initialized', this.marketDataRetryHandler);
        }

        // Register WebSocket listener for task updates
        this.registerWebSocketListeners();

        // Register DOM observers for task panel appearance
        this.registerDOMObservers();

        // Initial update
        this.updateTaskProfits();
        this.updateQueuedIndicators();

        this.isActive = true;
        this.isInitialized = true;
    }

    /**
     * Register WebSocket message listeners
     */
    registerWebSocketListeners() {
        // A task's progress rides on action_completed; quests_updated brings claims and rerolls. A finished
        // action that moved no task sends an empty list or none
        const progressHandler = (data) => {
            // A pass already waiting is left to run: actions finishing fast would put it off forever
            if (!data.endCharacterQuests?.length || this._questsTimer) return;
            questsHandler(data);
        };

        const questsHandler = (data) => {
            if (!data.endCharacterQuests) return;

            // Wait for game to update DOM before recalculating profits; a
            // burst of updates reschedules rather than stacking passes
            if (this._questsTimer) clearTimeout(this._questsTimer);
            this._questsTimer = setTimeout(() => {
                this._questsTimer = null;
                this.updateTaskProfits();
                this._refreshOpenCombatEstimates();
            }, 250);
        };

        webSocketHook.on('quests_updated', questsHandler);
        webSocketHook.on('action_completed', progressHandler);

        this.unregisterHandlers.push(() => {
            webSocketHook.off('quests_updated', questsHandler);
            webSocketHook.off('action_completed', progressHandler);
            if (this._questsTimer) clearTimeout(this._questsTimer);
            this._questsTimer = null;
        });

        // Listen for action queue changes to update queued indicators
        const actionsHandler = () => {
            if (this._actionsTimer) clearTimeout(this._actionsTimer);
            this._actionsTimer = setTimeout(() => {
                this._actionsTimer = null;
                this.updateQueuedIndicators();
            }, 250);
        };

        dataManager.on('actions_updated', actionsHandler);

        this.unregisterHandlers.push(() => {
            dataManager.off('actions_updated', actionsHandler);
            if (this._actionsTimer) clearTimeout(this._actionsTimer);
            this._actionsTimer = null;
        });

        // Refresh materials badges when inventory changes. Inventory updates
        // arrive several to the second while crafting; one pass per burst.
        const materialsHandler = () => {
            if (this._materialsTimer) clearTimeout(this._materialsTimer);
            this._materialsTimer = setTimeout(() => {
                this._materialsTimer = null;
                refreshMaterialsBadges();
            }, 250);
        };

        dataManager.on('items_updated', materialsHandler);

        this.unregisterHandlers.push(() => {
            dataManager.off('items_updated', materialsHandler);
            if (this._materialsTimer) clearTimeout(this._materialsTimer);
            this._materialsTimer = null;
        });

        // Refresh combat estimate loadout dropdowns when snapshots arrive
        const loadoutsHandler = () => {
            document.querySelectorAll('.mwi-combat-est-loadout').forEach((select) => {
                const container = select.closest('.mwi-task-profit');
                const taskNode = container?.closest('[class*="RandomTask_randomTask"]');
                if (!taskNode) return;
                const taskData = this.parseTaskData(taskNode);
                if (taskData) this._renderCombatEstimateConfig(container, taskData);
            });
        };

        getLoadoutSnapshot().onUpdate(loadoutsHandler);

        this.unregisterHandlers.push(() => {
            getLoadoutSnapshot().offUpdate(loadoutsHandler);
        });
    }

    /** Drop every shared task sim result that has aged out */
    _pruneZoneSimCache() {
        const now = Date.now();
        for (const [key, entry] of this._zoneSimCache) {
            if (now - entry.t >= ZONE_SIM_TTL_MS) this._zoneSimCache.delete(key);
        }
    }

    /**
     * Redraw every card once, shortly.
     *
     * A trailing timer: whatever else arrives while it is pending joins the same
     * pass instead of booking another one.
     */
    _scheduleCardRefresh() {
        if (this._cardRefreshTimer) this.timerRegistry.cancelTimeout(this._cardRefreshTimer);
        this._cardRefreshTimer = this.timerRegistry.scheduleTimeout(() => {
            this._cardRefreshTimer = null;
            this.updateTaskProfits();
            this.updateQueuedIndicators();
        }, CARD_REFRESH_MS);
    }

    /**
     * Register DOM observers
     */
    registerDOMObservers() {
        // React reuses cards on reroll. Clear only rows whose task identity changed,
        // in the mutation microtask rather than after the socket's 250 ms redraw delay.
        let observedList = null;
        const identityObserver = new MutationObserver((mutations) => {
            if (!this.isInitialized) return;
            const cards = new Set();
            for (const mutation of mutations) {
                const target =
                    mutation.target.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target.parentElement;
                if (target?.closest(TOOLASHA.TASK_PROFIT)) continue;
                const card = target?.closest(GAME.TASK_INFO);
                if (card?.isConnected) cards.add(card);
            }
            for (const card of cards) {
                const marker = card.querySelector(`${TOOLASHA.TASK_PROFIT}[data-task-key]`);
                if (!marker) continue;
                const live = this.parseTaskData(card);
                if (live && marker.dataset.taskKey === `${live.description}|${live.quantity}`) continue;
                this._clearTaskProfit(card);
                this._scheduleCardRefresh();
            }
        });
        const observeList = (list) => {
            if (!list || list === observedList) return;
            identityObserver.disconnect();
            observedList = list;
            identityObserver.observe(list, { childList: true, characterData: true, subtree: true });
        };
        this.unregisterHandlers.push(() => identityObserver.disconnect());

        // Watch for task list appearing
        const unregisterTaskList = domObserver.onClass('TaskProfitDisplay-TaskList', 'TasksPanel_taskList', (list) => {
            observeList(list);
            this.updateTaskProfits();
            this.updateQueuedIndicators();
        });
        this.unregisterHandlers.push(unregisterTaskList);

        // Watch for individual tasks appearing
        const unregisterTask = domObserver.onClass('TaskProfitDisplay-Task', 'RandomTask_randomTask', (taskNode) => {
            this._setupTaskNode(taskNode);
        });
        this.unregisterHandlers.push(unregisterTask);

        // Initial scan for task nodes already in the DOM (handles the race where tasks render
        // before the observer registers). @run-at document-start: the scan itself waits for the
        // shared observer's actual-ready signal (immediate if it is already attached), so cards
        // rendered during the readiness gap are not missed either.
        this.unregisterHandlers.push(
            domObserver.onReady('TaskProfitDisplayCatchUp', () => {
                observeList(document.querySelector(GAME.TASK_LIST));
                const existingTaskNodes = document.querySelectorAll('[class*="RandomTask_randomTask"]');
                for (const taskNode of existingTaskNodes) {
                    this._setupTaskNode(taskNode);
                }
            })
        );

        // Nothing above fires when a reroll chooser closes — the game adds an
        // action row, not a card — so the rows a mid-flow pass declined to
        // touch are redrawn from here instead
        this.unregisterHandlers.push(
            onConfirmFlowSettled(() => {
                this.updateTaskProfits();
                this.updateQueuedIndicators();
            })
        );
    }

    /**
     * Set up a task node with profit display and Go button merge handler
     * @param {HTMLElement} taskNode
     */
    _setupTaskNode(taskNode) {
        // One pass for the whole panel, a moment after the last card lands —
        // not a pass over every card for each card that arrives
        this._scheduleCardRefresh();

        // Merge duplicate task Go buttons: sum goalCount - currentCount across all
        // in-progress tasks with the same actionHrid/monsterHrid and overwrite the input
        //
        // Only ever the card's own Go button. The reroll chooser and the discard
        // confirmation are drawn in the same slot and can carry the same success
        // styling, and merging quest counts off the back of a reroll click is
        // both wrong and confusing.
        if (isCardInConfirmState(taskNode)) return;

        const goBtn = taskNode.querySelector(GAME.TASK_GO_BUTTON);
        if (goBtn) {
            // Skip if already attached
            if (goBtn.dataset.mwiGoMerge) return;
            goBtn.dataset.mwiGoMerge = '1';

            goBtn.addEventListener(
                'click',
                () => {
                    if (!config.getSetting('taskGoMerge')) return;
                    // The button was the Go button when it was wired; if the
                    // card has since swapped it for a confirm step, this click
                    // is not a Go and nothing here applies to it
                    if (isConfirmPendingFor(goBtn)) return;
                    // A card with a usable estimate fills its own count (the estimate's Go click handler);
                    // this raw kill total would land after it and overwrite a fight count with kills
                    if (this._resolveGoEstimate(taskNode)) return;

                    // Extract the quest for this task card from the fiber tree
                    const rootEl = document.getElementById('root');
                    const rootFiber =
                        rootEl?._reactRootContainer?.current || rootEl?._reactRootContainer?._internalRoot?.current;
                    if (!rootFiber) return;

                    function walk(fiber, target) {
                        if (!fiber) return null;
                        if (fiber.stateNode === target) return fiber;
                        return walk(fiber.child, target) || walk(fiber.sibling, target);
                    }

                    const btnFiber = walk(rootFiber, goBtn);
                    if (!btnFiber) return;

                    let f = btnFiber.return;
                    let thisQuest = null;
                    while (f) {
                        if (f.memoizedProps?.characterQuest && f.memoizedProps?.rerollRandomTaskHandler) {
                            thisQuest = f.memoizedProps.characterQuest;
                            break;
                        }
                        f = f.return;
                    }
                    if (!thisQuest) return;

                    const hrid = thisQuest.actionHrid || thisQuest.monsterHrid;
                    if (!hrid) return;

                    const allQuests = dataManager.characterQuests || [];

                    const matchingQuests = allQuests.filter(
                        (q) =>
                            q.status === '/quest_status/in_progress' &&
                            q.category === '/quest_category/random_task' &&
                            (q.actionHrid === hrid || q.monsterHrid === hrid)
                    );

                    if (matchingQuests.length <= 1) {
                        return;
                    }

                    const total = matchingQuests.reduce((sum, q) => sum + (q.goalCount - q.currentCount), 0);
                    const isBoss = thisQuest.monsterHrid && dataManager.isBossMonster(thisQuest.monsterHrid);
                    const adjustedTotal = isBoss ? total * 10 : total;

                    // Wait for the game to navigate and render the input field
                    setTimeout(() => {
                        const inputEl = findActionInput(document);
                        if (inputEl) {
                            setReactInputValue(inputEl, adjustedTotal);
                        }
                    }, 300);
                },
                true
            );

            // Combat estimate → Go: open the zone the card's own estimate used
            // and pre-fill the predicted fight count, plus a buffer. Only ever
            // acts on an estimate this exact card completed — a card with no
            // estimate (or one whose estimate is currently stale, an errored
            // re-run, or still running) leaves Go exactly as it behaves today.
            goBtn.addEventListener(
                'click',
                () => {
                    if (isConfirmPendingFor(goBtn)) return;
                    const estimate = this._resolveGoEstimate(taskNode);
                    if (!estimate) return;

                    // Who pressed Go, captured at the press. Both waits below
                    // — the 300 ms settle AND the queue the fill is put on —
                    // are time a character switch can land in, so reading the
                    // character id when the fill finally runs would read
                    // whoever the player switched TO and find nothing amiss.
                    const characterId = dataManager.getCurrentCharacterId();

                    // Wait for the game to navigate, same delay as the merge
                    // fill above. Queued through the same lock a ▶ button's
                    // openCombatZoneAtTier uses (combat-zone-open.js) — Go and
                    // a ▶ sequence both read-then-write the one zone panel the
                    // game gives us, and firing while the other is mid-flight
                    // is exactly the interleave that corrupts it.
                    setTimeout(() => {
                        runZoneOpenExclusive(() => this._applyGoEstimate(estimate, characterId)).catch((error) => {
                            console.error('[TaskProfitDisplay] Go estimate fill failed:', error);
                        });
                    }, 300);
                },
                true
            );
        }
    }

    /**
     * The estimate (if any) a Go click on this card should act on — the seam
     * `_setupTaskNode`'s click handler defers to, kept separate so it can be
     * asked "what would Go do here" without a click, a timer, or a mounted
     * detail panel.
     *
     * Returns null (never a guess) when: no estimate has completed for this
     * card, that estimate's prediction is not a finite number (an unknown
     * prediction is never dressed up as a count), or taskGoMerge is about to
     * combine several in-progress tasks for this monster into one exact
     * count — that total does not come from simulated RNG and should not
     * race this card's own estimate to overwrite the same input.
     * @param {HTMLElement} taskNode
     * @returns {{zoneHrid: string, predictedFights: number, monsterHrid: (string|undefined),
     *   tier: (number|undefined), killsNeeded: (number|undefined), killsPerFight: (number|null|undefined)}|null}
     * @private
     */
    _resolveGoEstimate(taskNode) {
        // Checked here, not only when drawing: a simulation still in flight when the
        // setting went off stores its estimate after the redraw that cleared the rest
        if (!config.getSetting('taskCombatEstimate')) return null;
        // `_setupTaskNode` is handed the whole `RandomTask_randomTask` card, but every
        // estimate is stored under its `RandomTask_taskInfo` node (the one the
        // estimate container sits in). Looked up by the outer card it was never
        // found, so Go never reached `_applyGoEstimate` at all.
        const keyNode = this._estimateKeyNode(taskNode);
        let estimate = this._cardEstimates.get(keyNode);
        if (!estimate) {
            // A tier-change redo is in flight: the zone it was drawn for still stands, the tier is whatever
            // the zone is remembered at now, and there is no count to fill until the redo finishes
            const stale = this._staleGoEstimates.get(keyNode);
            if (stale?.zoneHrid && stale.characterId === dataManager.getCurrentCharacterId()) {
                estimate = {
                    zoneHrid: stale.zoneHrid,
                    mode: stale.mode,
                    monsterHrid: stale.monsterHrid,
                    tier: this._resolveEstimateTier(stale.zoneHrid, stale.monsterHrid, stale.mode).tier,
                    predictedFights: null,
                    countless: true,
                };
            }
        }
        if (!estimate || !estimate.zoneHrid) return null;
        if (!estimate.countless && !Number.isFinite(estimate.predictedFights)) return null;

        if (config.getSetting('taskGoMerge') && estimate.monsterHrid) {
            const allQuests = dataManager.characterQuests || [];
            const matchingQuests = allQuests.filter(
                (q) =>
                    q.status === '/quest_status/in_progress' &&
                    q.category === '/quest_category/random_task' &&
                    q.monsterHrid === estimate.monsterHrid
            );
            if (matchingQuests.length > 1) {
                // The merge handler's own fill stands down when an estimate resolves (see the click
                // handler above), so the zone, tier and count all come from here and nothing races.
                // `mergedKills` is kills, not fights; `_applyGoEstimate` converts it.
                const total = matchingQuests.reduce((sum, q) => sum + (q.goalCount - q.currentCount), 0);
                const isBoss = dataManager.isBossMonster(estimate.monsterHrid);
                return { ...estimate, mergedKills: total, mergedBoss: Boolean(isBoss) };
            }
        }

        return estimate;
    }

    /**
     * The node a card's estimate is stored under (`RandomTask_taskInfo`),
     * given the node a caller holds: that node, a descendant, or the
     * enclosing `RandomTask_randomTask` card.
     * @param {HTMLElement} taskNode
     * @returns {HTMLElement}
     * @private
     */
    _estimateKeyNode(taskNode) {
        if (!taskNode?.matches) return taskNode;
        if (taskNode.matches(GAME.TASK_INFO)) return taskNode;
        return taskNode.closest(GAME.TASK_INFO) || taskNode.querySelector(GAME.TASK_INFO) || taskNode;
    }

    /**
     * Navigate to the zone a combat task estimate used and pre-fill the
     * predicted fight count, padded so it is actually enough. Called after Go
     * has had time to navigate.
     *
     * The prediction is a median: fill it verbatim and you come up short about
     * half the time, which is the trip the pre-fill existed to save. The
     * padding is a confidence quantile on the binomial kill count rather than
     * a flat percent, because the spread that strands you shrinks as 1/sqrt(n)
     * — six more kills needs half again as many fights as the median, three
     * thousand needs two percent more. See `fight-confidence.js`.
     *
     * Never presses anything — only reads the currently open action detail
     * panel and its Difficulty combobox, exactly like a player checking the
     * zone and tier before typing a count themselves.
     *
     * The estimate simulates at whatever tier `_resolveEstimateTier` found for
     * this zone in the player's own queue (`estimate.tier`) — T0 only when
     * the zone was nowhere in it. Go must land on that same tier: filling the
     * predicted count against whatever tier the panel happened to already be
     * on (the original behavior, before either of these tracked a tier at
     * all) would fill the right number against the wrong fight.
     *
     * `estimate.tier` is read, never recomputed — the tier the card actually
     * simulated must be the tier Go opens, even if the player's queue has
     * since changed. A missing `tier` (an older/foreign estimate record)
     * falls back to {@link GO_ESTIMATE_TIER}, same as an unknown tier always
     * has.
     *
     * Refuses rather than guesses at every step: no zone name for the
     * estimate's `zoneHrid`, no detail panel open, the panel not resolving to
     * the estimate's own `zoneHrid`, or the Difficulty combobox not
     * confirming the estimate's tier all leave the input untouched.
     * @param {{zoneHrid: string, predictedFights: number, tier: (number|undefined),
     *   monsterHrid: (string|undefined), killsNeeded: (number|undefined),
     *   killsPerFight: (number|null|undefined)}} estimate
     * @param {string|null} [capturedCharacterId] - Who pressed Go, read by the
     *   click handler before the settle timer and the queue wait. Defaults to
     *   the current character for a direct call with nothing to straddle.
     * @returns {Promise<void>}
     * @private
     */
    async _applyGoEstimate(estimate, capturedCharacterId = dataManager.getCurrentCharacterId()) {
        const zoneName = dataManager.getInitClientData()?.actionDetailMap?.[estimate.zoneHrid]?.name;
        if (!zoneName) return;

        // A character switch landing mid-confirm leaves this panel now
        // belonging to someone else, and this estimate's tier/count were
        // never meant for them. See `characterIdentityChanged`'s doc-comment
        // (combat-zone-open.js).
        const characterId = capturedCharacterId;
        if (characterIdentityChanged(characterId)) return;

        const panel = document.querySelector(PANEL_SELECTOR);
        const tier = Number.isFinite(estimate.tier) ? estimate.tier : GO_ESTIMATE_TIER;
        // "Tier selected in the game": Go never writes the Difficulty box. It fills only when the box shows
        // the tier this count was simulated for; a pick changed since keeps, and the estimate is redone.
        // "Best Score" moves the box to the tier the search found. A redo in flight has no count and no
        // tier of its own, so it leaves the box alone in either mode.
        const keepTier = estimate.countless || goTierMode() !== GO_TIER_BEST;

        const bufferDefault = getSettingDefinition('taskCombatGoBuffer')?.default ?? 5;
        const bufferPercent = config.getSettingValue('taskCombatGoBuffer', bufferDefault);
        const confidenceDefault = getSettingDefinition('combatFightConfidence')?.default ?? 90;
        const confidencePercent = config.getSettingValue('combatFightConfidence', confidenceDefault);

        // A boss does not spawn out of the spawn table — it arrives on a fixed
        // wave — so its kill count is arithmetic, not luck, and padding it
        // pads for variance that does not exist. The multi-task merge above
        // has always known this (`isBoss ? total * 10 : total`); this path
        // used to apply the flat RNG buffer to bosses regardless, so the same
        // plugin treated boss spawns as deterministic in one place and random
        // in the other.
        const deterministic = Boolean(estimate.monsterHrid && dataManager.isBossMonster(estimate.monsterHrid));
        // An encounter fills up to `maxSpawnCount` monster slots, so a zone the
        // task monster dominates hands out more than one kill a fight. That is
        // still a random count, and quoting the slot count is what lets the
        // padding treat it as one instead of as arithmetic. Absent game data
        // leaves it null, which is "not known", not "one".
        const slotsPerFight =
            Number(
                dataManager.getInitClientData()?.actionDetailMap?.[estimate.zoneHrid]?.combatZoneInfo?.fightInfo
                    ?.randomSpawnInfo?.maxSpawnCount
            ) || null;
        // A redo in flight has no count
        const mergedKills = Number.isFinite(estimate.mergedKills) ? estimate.mergedKills : null;
        let fillsCount = !estimate.countless;
        const { fights: ownFights } = padFightCount({
            unpaddedFights: estimate.predictedFights,
            thresholds: Number.isFinite(estimate.killsPerFight)
                ? [
                      {
                          killsNeeded: estimate.killsNeeded,
                          killsPerFight: estimate.killsPerFight,
                          slotsPerFight,
                          deterministic,
                      },
                  ]
                : [],
            confidencePercent,
            // A boss stay gets no flat floor either — zero padding is the
            // whole point. Anything else keeps the flat buffer as a minimum,
            // so nobody's existing padding shrinks.
            floorPercent: deterministic ? 0 : bufferPercent,
        });
        // A zone-mode card that draws a zone summary quotes the fights to clear
        // EVERY open task in the zone. Go opens that zone, so it fills for the
        // whole zone rather than only this card's own kills, which would be a
        // fraction of what the summary tells the player to expect.
        let fights = ownFights;
        if (!estimate.countless && Number.isFinite(estimate.zoneFights) && estimate.zoneFights > 0) {
            // The quoted figure is a quantile at the zone-estimate setting (it can be the median), so Go
            // also pads the zone the way a Task Statistics row does, from the means, by the confidence
            // setting with the flat buffer as a floor — and fills the larger: never less than the card
            // says, nor less than the player's confidence setting asks.
            const padded = paddedZoneFights({
                thresholds: estimate.zoneThresholds || [],
                meanFloor: estimate.zoneMeanFights || 0,
                confidencePercent,
                bufferPercent,
            });
            fights = Math.max(Math.ceil(estimate.zoneFights), padded);
        }
        if (mergedKills !== null && fillsCount) {
            // Several tasks on one monster: the kill target is their sum, and a kill is not a fight
            // wherever the zone spawns other monsters too.
            const zoneInfo = dataManager.getInitClientData()?.actionDetailMap?.[estimate.zoneHrid]?.combatZoneInfo;
            const zoneMonsters = new Set(
                [
                    ...(zoneInfo?.fightInfo?.randomSpawnInfo?.spawns || []),
                    ...(zoneInfo?.fightInfo?.bossSpawns || []),
                ].map((m) => m.combatMonsterHrid)
            );
            if (Number.isFinite(estimate.zoneFights) && estimate.zoneFights > 0) {
                // The zone figure above already sums every open task, duplicates included, and covers the
                // whole zone; a boss total of kills x10 would replace it with a far smaller count
            } else if (estimate.mergedBoss) {
                // Boss waves are arithmetic: the merge's own rule, ten fights a boss
                fights = mergedKills * 10;
            } else if (zoneMonsters.size === 1) {
                fights = mergedKills;
            } else if (
                estimate.mode === 'zone' &&
                Number.isFinite(estimate.killsPerFight) &&
                estimate.killsPerFight > 0
            ) {
                // Only a Zone estimate simulated the whole spawn table, so only its kill rate is the zone's;
                // a Solo estimate's rate comes from a table narrowed to the target and would over-convert
                fights = padFightCount({
                    unpaddedFights: Math.ceil(mergedKills / estimate.killsPerFight),
                    thresholds: [
                        {
                            killsNeeded: mergedKills,
                            killsPerFight: estimate.killsPerFight,
                            slotsPerFight,
                            deterministic: false,
                        },
                    ],
                    confidencePercent,
                    floorPercent: bufferPercent,
                }).fights;
            } else {
                // No zone-wide kill rate to convert with: filling the raw kills would under-fill, so fill nothing
                fillsCount = false;
            }
        }
        // Solo: the game's Go opens the monster's own fight (Black Bear), not the zone the Solo estimate
        // simulated in (Bear With It). Every fight there is one of the task monster, so a kill is a fight:
        // several tasks fill their summed kills, and a single one keeps the game's own count, which is
        // already its remaining kills. Before this, the zone check below refused the landed panel, so
        // neither the tier nor the merged count was ever applied.
        const landedHrid = panel ? resolveDetailPanel(panel).actionHrid : null;
        const ownFight =
            estimate.mode !== 'zone' &&
            Boolean(landedHrid) &&
            landedHrid !== estimate.zoneHrid &&
            isMonsterOwnFight(dataManager.getInitClientData()?.actionDetailMap?.[landedHrid], estimate.monsterHrid);
        // (A redo in flight has no fight count, but the merged kills are exact and need none here.)
        if (ownFight) {
            fillsCount = mergedKills !== null;
            if (fillsCount) fights = mergedKills;
        }
        // Zone mode can pick a zone the game's own Go did not open: Go opens
        // the monster's own zone, while the estimate simulated the zone most
        // of the active tasks share. When the panel Go landed on is a
        // different zone, open the picked one at the estimate's tier and fill
        // there. Solo mode keeps the landed zone's behavior below.
        if (estimate.mode === 'zone' && panel && resolveDetailPanel(panel).actionHrid !== estimate.zoneHrid) {
            // Already inside runZoneOpenExclusive, so the unqueued sequence.
            const result = await openCombatZoneAtTierSequence(
                estimate.zoneHrid,
                tier,
                { ...(fillsCount ? { count: fights } : {}), keepTier },
                characterId
            );
            if (keepTier && result.opened && Number.isInteger(result.shownTier) && result.shownTier !== tier) {
                // The game showed another pick: kept, and the estimate is redone at it
                if (!estimate.countless) this._retierOpenCombatEstimates();
                return;
            }
            if (!result.filled && !characterIdentityChanged(characterId)) {
                console.warn(
                    '[TaskProfitDisplay] Go could not open the estimate zone; leaving the game landing as is:',
                    estimate.zoneHrid,
                    result
                );
            }
            return;
        }

        const targetHrid = ownFight ? landedHrid : estimate.zoneHrid;
        let tierConfirmed;
        if (keepTier) {
            if (!panel || resolveDetailPanel(panel).actionHrid !== targetHrid) return;
            const shown = readDifficultyTier(panel);
            tierConfirmed = shown === tier;
            if (!tierConfirmed && shown !== null && !estimate.countless) this._retierOpenCombatEstimates();
            // Summed kills on the monster's own fight are exact at any tier; a simulated count is not
            if (!tierConfirmed && !(ownFight && fillsCount)) return;
        } else {
            tierConfirmed = await ensureZoneAndTier(panel, targetHrid, tier, characterId);
            if (!tierConfirmed) return;
        }
        if (characterIdentityChanged(characterId)) return;

        if (!fillsCount) return;
        const inputEl = findActionInput(panel);
        if (!inputEl) return;
        setReactInputValue(inputEl, String(fights), { focus: false });
    }

    /**
     * Update all task profit displays
     */
    updateTaskProfits(forceRefresh = false) {
        // Guard against stray timeouts firing after disable()
        if (!this.isInitialized) return;

        const taskListNode = document.querySelector(GAME.TASK_LIST);
        if (!taskListNode) return;

        const taskNodes = taskListNode.querySelectorAll(GAME.TASK_INFO);
        for (const taskNode of taskNodes) {
            // The card is mid-flow: it is waiting on the player's second click,
            // and rebuilding the rows underneath that click is what used to make
            // the button look like it had not registered. So the pass leaves it
            // alone — unless the task itself has changed since these rows were
            // drawn, which is exactly what paying for a reroll does. The chooser
            // stays open afterwards, so a card skipped on that ground would keep
            // describing the task that was rerolled away until the player
            // pressed Back.
            if (shouldSkipConfirmingCard(taskNode, 'profit')) {
                armConfirmSettleWatch();
                continue;
            }

            // Get current task description to detect changes
            const taskData = this.parseTaskData(taskNode);
            if (!taskData) continue;

            const currentTaskKey = `${taskData.description}|${taskData.quantity}`;

            // Check if already processed
            const existingProfit = taskNode.querySelector(TOOLASHA.TASK_PROFIT);
            if (existingProfit) {
                // Check if task has changed (rerolled)
                const savedTaskKey = existingProfit.dataset.taskKey;
                if (!forceRefresh && savedTaskKey === currentTaskKey) {
                    // Same task: only its progress can have moved, which the time and profit left depend on
                    const drawnProgress = existingProfit.dataset.taskProgress;
                    if (drawnProgress !== undefined && drawnProgress !== `${taskData.currentProgress}`) {
                        this._redrawTaskProgress(taskNode, existingProfit, taskData);
                    }
                    continue;
                }

                this._clearTaskProfit(taskNode);
            }

            this.addProfitToTask(taskNode);
            noteCardTaskDrawn(taskNode, 'profit');
        }
    }

    /**
     * Redraw a skilling card whose progress moved, keeping whatever the player had expanded. The old rows
     * stay up until the new figures are ready.
     * @param {Element} taskNode - Task card DOM element
     * @param {Element} drawn - The container being replaced
     * @param {Object} taskData - The task as it stands
     * @private
     */
    async _redrawTaskProgress(taskNode, drawn, taskData) {
        const generation = this._renderGeneration;
        try {
            const profitData = await calculateTaskProfit(taskData);
            if (
                generation !== this._renderGeneration ||
                !drawn.isConnected ||
                !this._liveTaskData(taskNode, taskData) ||
                shouldSkipConfirmingCard(taskNode, 'profit') ||
                !profitData ||
                profitData.error ||
                profitData.rewards?.error
            ) {
                return;
            }

            const open = [...drawn.querySelectorAll('[data-toggle]')]
                .filter((toggle) => toggle.nextElementSibling?.style.display === 'block')
                .map((toggle) => toggle.dataset.toggle);
            this._clearTaskProfit(taskNode);
            this.displayTaskProfit(taskNode, profitData);
            for (const name of open) {
                taskNode.querySelector(`${TOOLASHA.TASK_PROFIT} [data-toggle="${name}"]`)?.click();
            }
        } catch (error) {
            console.error('[Task Profit Display] Redrawing a card after progress failed:', error);
        }
    }

    /** Remove a card's rows, owned layout, listeners and Go state together. */
    _clearTaskProfit(taskNode) {
        this._cardEstimates.delete(taskNode);
        this._staleGoEstimates.delete(taskNode);
        taskNode.querySelectorAll(TOOLASHA.TASK_PROFIT).forEach((element) => {
            this._combatEstimateRequests.delete(element);
            const listeners = this.eventListeners.get(element);
            listeners?.forEach((listener, target) => target.removeEventListener('click', listener));
            this.eventListeners.delete(element);
            this._estimateLayouts.get(element)?.();
            this._estimateLayouts.delete(element);
            element.remove();
        });
    }

    /**
     * Retry processing pending task nodes after data becomes available
     */
    retryPendingTasks() {
        if (!dataManager.getInitClientData()) {
            return; // Data still not ready
        }

        // Remove retry handler - we're ready now
        if (this.retryHandler) {
            dataManager.off('character_initialized', this.retryHandler);
            this.retryHandler = null;
        }

        // Process all pending tasks
        const pendingNodes = Array.from(this.pendingTaskNodes);
        this.pendingTaskNodes.clear();

        for (const taskNode of pendingNodes) {
            // Check if node still exists in DOM
            if (document.contains(taskNode)) {
                // The "Loading" row counts as a drawn card, so addProfitToTask would leave it there for good
                if (taskNode.querySelector('.mwi-task-profit-loading')) this._clearTaskProfit(taskNode);
                this.addProfitToTask(taskNode);
            }
        }
    }

    /**
     * Ensure expected value calculator is initialized when task profits need market data
     * @returns {Promise<boolean>} True if initialization completed
     */
    async ensureMarketDataInitialized() {
        if (expectedValueCalculator.isInitialized) {
            return true;
        }

        if (!this.marketDataInitPromise) {
            this.marketDataInitPromise = (async () => {
                try {
                    return await expectedValueCalculator.initialize();
                } catch (error) {
                    console.error('[Task Profit Display] Market data initialization failed:', error);
                    return false;
                } finally {
                    this.marketDataInitPromise = null;
                }
            })();
        }

        return this.marketDataInitPromise;
    }

    /**
     * Add profit display to a task card
     * @param {Element} taskNode - Task card DOM element
     */
    async addProfitToTask(taskNode) {
        for (const [element, detach] of this._estimateLayouts) {
            if (element.isConnected) continue;
            detach();
            this._estimateLayouts.delete(element);
        }
        // Captured before any await: if disable() bumps this while we are suspended, every render
        // below is stale and must not touch the DOM, even once a later initialize() has moved
        // isInitialized back to true for an unrelated, more recent render pass.
        const generation = this._renderGeneration;
        let taskData;
        const isStale = () =>
            generation !== this._renderGeneration || (taskData && !this._liveTaskData(taskNode, taskData));
        try {
            // Check if game data is ready
            if (!dataManager.getInitClientData()) {
                // Game data not ready - add to pending queue
                this.pendingTaskNodes.add(taskNode);
                return;
            }

            // Double-check we haven't already processed this task
            // (check again in case another async call beat us to it)
            if (taskNode.querySelector(TOOLASHA.TASK_PROFIT)) {
                return;
            }

            // Parse task data from DOM
            taskData = this.parseTaskData(taskNode);
            if (!taskData) {
                return;
            }

            if (!expectedValueCalculator.isInitialized) {
                const initialized = await this.ensureMarketDataInitialized();
                if (isStale()) {
                    return;
                }
                if (!initialized || !expectedValueCalculator.isInitialized) {
                    this.pendingTaskNodes.add(taskNode);
                    if (!taskNode.querySelector(TOOLASHA.TASK_PROFIT)) this.displayLoadingState(taskNode, taskData);
                    return;
                }
            }

            // Calculate profit
            const profitData = await calculateTaskProfit(taskData);
            if (isStale()) {
                return;
            }

            // Several passes can wait on the same market load; the first one to resume drew the card
            if (taskNode.querySelector(TOOLASHA.TASK_PROFIT)) {
                return;
            }

            // Show combat estimate UI for combat tasks
            if (profitData === null) {
                // Hidden marker for reroll detection (still needed)
                const combatMarker = document.createElement('div');
                combatMarker.className = 'mwi-task-profit';
                combatMarker.style.display = 'none';
                combatMarker.dataset.taskKey = `${taskData.description}|${taskData.quantity}`;

                const actionNode = taskNode.querySelector(GAME.TASK_ACTION);
                if (actionNode) {
                    actionNode.appendChild(combatMarker);
                }

                if (config.getSetting('taskCombatEstimate')) {
                    const estimateContainer = document.createElement('div');
                    estimateContainer.className = 'mwi-task-profit';
                    estimateContainer.style.cssText = 'margin-top: 4px; font-size: 0.75rem;';

                    if (config.getSetting('combatSim_autoEstimate')) {
                        this._simQueue = this._runQueuedAutoEstimate(this._simQueue, estimateContainer, taskData);
                    } else {
                        this._renderCombatEstimateConfig(estimateContainer, taskData);
                    }

                    if (actionNode) {
                        actionNode.appendChild(estimateContainer);
                        this._placeCombatEstimate(estimateContainer, actionNode, taskNode);
                    }
                }
                return;
            }

            // Handle market data not loaded - add to pending queue
            if (
                profitData.error === 'Market data not loaded' ||
                (profitData.rewards && profitData.rewards.error === 'Market data not loaded')
            ) {
                // Add to pending queue
                this.pendingTaskNodes.add(taskNode);

                // Show loading state instead of error
                this.displayLoadingState(taskNode, taskData);
                return;
            }

            // Display profit
            this.displayTaskProfit(taskNode, profitData);
        } catch (error) {
            // Rejections resume the old call too: do not add an error or clear a newer retry.
            if (isStale()) return;
            console.error('[Task Profit Display] Failed to calculate profit:', error);

            // Display error state in UI
            this.displayErrorState(taskNode, 'Unable to calculate profit');

            // Remove from pending queue if present
            this.pendingTaskNodes.delete(taskNode);
        }
    }

    /**
     * Parse task data from DOM
     * @param {Element} taskNode - Task card DOM element
     * @returns {Object|null} {description, coinReward, taskTokenReward, quantity}
     */
    parseTaskData(taskNode) {
        // Get task description
        const nameNode = taskNode.querySelector(GAME.TASK_NAME_DIV);
        if (!nameNode) return null;

        // Exclude zone-index spans injected by Toolasha (e.g. <span class="script_taskMapIndex">Z9</span>)
        // so they don't pollute the description with "Arcane LumberZ9"
        const zoneSpan = nameNode.querySelector('span.script_taskMapIndex');
        const description = zoneSpan
            ? nameNode.textContent.replace(zoneSpan.textContent, '').trim()
            : nameNode.textContent.trim();

        // Get quantity from progress (plain div with text "Progress: 0 / 1562")
        // Find all divs in taskInfo and look for the one containing "Progress:"
        let quantity = 0;
        let currentProgress = 0;
        const taskInfoDivs = taskNode.querySelectorAll('div');
        for (const div of taskInfoDivs) {
            const text = div.textContent.trim();
            if (text.startsWith('Progress:')) {
                const match = text.match(REGEX_TASK_PROGRESS);
                if (match) {
                    currentProgress = parseInt(match[1]); // Current progress
                    quantity = parseInt(match[2]); // Total quantity
                }
                break;
            }
        }

        // Get rewards
        const rewardsNode = taskNode.querySelector(GAME.TASK_REWARDS);
        if (!rewardsNode) return null;

        let coinReward = 0;
        let taskTokenReward = 0;

        const itemContainers = rewardsNode.querySelectorAll(GAME.ITEM_CONTAINER);

        for (const container of itemContainers) {
            const useElement = container.querySelector('use');
            if (!useElement) continue;

            const href = useElement.href.baseVal;

            if (href.includes('coin')) {
                const countNode = container.querySelector(GAME.ITEM_COUNT);
                if (countNode) {
                    coinReward = this.parseItemCount(countNode.textContent);
                }
            } else if (href.includes('task_token')) {
                const countNode = container.querySelector(GAME.ITEM_COUNT);
                if (countNode) {
                    taskTokenReward = this.parseItemCount(countNode.textContent);
                }
            }
        }

        const taskData = {
            description,
            coinReward,
            taskTokenReward,
            quantity,
            currentProgress,
        };

        return taskData;
    }

    /**
     * Parse item count from text (handles K/M suffixes)
     * @param {string} text - Count text (e.g., "1.5K")
     * @returns {number} Parsed count
     */
    parseItemCount(text) {
        text = text.trim();

        if (text.includes('K')) {
            return parseFloat(text.replace('K', '')) * 1000;
        } else if (text.includes('M')) {
            return parseFloat(text.replace('M', '')) * 1000000;
        }

        return parseFloat(text) || 0;
    }

    /**
     * Restore the persisted Solo/Zone estimate mode preference.
     * @private
     */
    async _loadEstimateMode() {
        try {
            // Back to the default first: this runs again after a character
            // switch, and the last character's choice is not this one's
            this._estimateMode = 'solo';
            const mode = await readScoped(ESTIMATE_MODE_KEY, 'settings', 'solo', { migrate: 'adopt' });
            if (mode === 'solo' || mode === 'zone') this._estimateMode = mode;
        } catch (error) {
            console.error('[TaskProfitDisplay] Failed to load estimate mode:', error);
        }
    }

    /**
     * Count active "Defeat" tasks per monster from the task list DOM.
     * @returns {Map<string, number>} monsterHrid → number of tasks
     * @private
     */
    _getActiveDefeatMonsters() {
        const map = new Map();
        const taskListNode = document.querySelector(GAME.TASK_LIST);
        const allTaskInfos = taskListNode ? taskListNode.querySelectorAll(GAME.TASK_INFO) : [];
        for (const node of allTaskInfos) {
            const td = this.parseTaskData(node);
            if (!td) continue;
            const m = td.description.match(/^Defeat\s*-\s*(.+)$/i);
            if (!m) continue;
            const hrid = dataManager.getMonsterHridFromName(m[1].trim());
            if (!hrid) continue;
            map.set(hrid, (map.get(hrid) || 0) + 1);
        }
        return map;
    }

    /**
     * Pick the estimate zone for a monster. When it spawns in several zones
     * (e.g. a dedicated boss action AND a planet), prefer the zone covering
     * the most active Defeat tasks, so cards for co-located tasks agree on
     * one farming spot.
     *
     * That scoring needs a task from a DIFFERENT zone-qualifying monster to
     * say anything: this monster's own task is present in `taskMonsters` and
     * is, by construction, a member of every candidate's `zoneMonsters` set
     * (that is how each became a candidate), so counting it contributes the
     * same amount to every candidate and never breaks a tie. That is exactly
     * "one monster from a zone as a task" — the one case this function is
     * asked to get right — and previously fell through to `candidates[0]`,
     * the first zone in `Object.entries(actionMap)` order. That order is
     * JSON key order from the API response, not the game's own zone order,
     * so it was effectively arbitrary; when it happened to land on a
     * different, smaller zone than the one the player farms, a "Zone"
     * estimate read like a solo one even though the toggle and the sim both
     * said Zone. The same empty-handed fallback also fires with the Tasks
     * panel closed, since `_getActiveDefeatMonsters` reads the task list off
     * the DOM and finds nothing there.
     *
     * A genuine tie (including a scoreless one) is broken by the zone's own
     * `sortIndex` — the same field `zone-indices.js` treats as the game's
     * canonical map ordering — so the pick is deterministic and tied to the
     * game's own zone order instead of an accident of object-key order.
     * @param {string} monsterHrid
     * @returns {string|null} Zone action HRID
     * @private
     */
    _pickZoneForMonster(monsterHrid) {
        const initClientData = dataManager.getInitClientData();
        const actionMap = initClientData?.actionDetailMap;
        if (!actionMap) return null;

        const candidates = [];
        for (const [zoneHrid, action] of Object.entries(actionMap)) {
            if (action.type !== '/action_types/combat' || action.combatZoneInfo?.isDungeon) continue;
            const spawns = action.combatZoneInfo?.fightInfo?.randomSpawnInfo?.spawns || [];
            const bosses = action.combatZoneInfo?.fightInfo?.bossSpawns || [];
            const zoneMonsters = [...spawns, ...bosses].map((s) => s.combatMonsterHrid);
            if (zoneMonsters.includes(monsterHrid)) {
                const sortIndex = initClientData.actionCategoryDetailMap?.[action.category]?.sortIndex;
                candidates.push({
                    zoneHrid,
                    zoneMonsters: new Set(zoneMonsters),
                    sortIndex: Number.isFinite(sortIndex) ? sortIndex : Number.MAX_SAFE_INTEGER,
                });
            }
        }
        if (candidates.length === 0) return null;
        if (candidates.length === 1) return candidates[0].zoneHrid;

        const taskMonsters = this._getActiveDefeatMonsters();
        let bestScore = -1;
        let tied = [];
        for (const c of candidates) {
            let score = 0;
            for (const [mHrid, count] of taskMonsters) {
                // Every candidate contains monsterHrid itself (that is how it
                // qualified), so counting it can never distinguish between
                // them — only OTHER tracked monsters that happen to share a
                // candidate zone are real signal.
                if (mHrid === monsterHrid) continue;
                if (c.zoneMonsters.has(mHrid)) score += count;
            }
            if (score > bestScore) {
                bestScore = score;
                tied = [c];
            } else if (score === bestScore) {
                tied.push(c);
            }
        }
        if (tied.length === 1) return tied[0].zoneHrid;

        // No other tracked task disambiguated the candidates. Zone mode means
        // the real multi-monster zone, so prefer the candidate with more
        // distinct monsters (a monster's own single-monster action, like
        // "Eyes" beside Planet Of The Eyes, must not win a tie). A single-
        // monster action can never score higher on shared tasks: it holds only
        // the card's own monster, which scoring skips. Then fall back to the
        // game's own zone ordering rather than map iteration order.
        return tied.reduce((a, b) => {
            if (b.zoneMonsters.size !== a.zoneMonsters.size) return b.zoneMonsters.size > a.zoneMonsters.size ? b : a;
            return b.sortIndex < a.sortIndex ? b : a;
        }).zoneHrid;
    }

    /**
     * The tier the game opens `zoneHrid` at: its own remembered Difficulty pick for the zone, or T0 for a
     * zone it has none for (`utils/zone-tier-memory.js`). A "Best Score" estimate searches the tiers
     * itself and uses this only as where the search starts its note from.
     * @param {string} zoneHrid
     * @returns {{tier: number, known: boolean, source: string, pending: boolean}}
     * @private
     */
    _resolveEstimateTier(zoneHrid, monsterHrid = null, mode = 'zone') {
        const { tier, known, source, pending } = resolveZoneTier(this._tierActionHrid(zoneHrid, monsterHrid, mode));
        return { tier, known, source, pending };
    }

    /**
     * Whose Difficulty pick a card's tier follows. A Solo card's Go lands on the monster's own fight
     * (Eye, not Planet Of The Eyes), and the game remembers a separate pick for it, so a Solo estimate
     * follows that fight's pick; Zone mode and a boss target follow the zone's.
     * @param {string} zoneHrid
     * @param {string|null} monsterHrid
     * @param {string} mode - 'solo' or 'zone'
     * @returns {string} An action hrid
     * @private
     */
    _tierActionHrid(zoneHrid, monsterHrid, mode) {
        if (mode === 'zone' || !monsterHrid) return zoneHrid;
        const actions = dataManager.getInitClientData()?.actionDetailMap || {};
        const bosses = actions[zoneHrid]?.combatZoneInfo?.fightInfo?.bossSpawns || [];
        if (bosses.some((spawn) => spawn.combatMonsterHrid === monsterHrid)) return zoneHrid;
        for (const [hrid, action] of Object.entries(actions)) {
            if (isMonsterOwnFight(action, monsterHrid)) return hrid;
        }
        return zoneHrid;
    }

    /** Give combat estimate controls a separate row on a narrow task card. */
    _placeCombatEstimate(container, actionNode, taskNode) {
        this._estimateLayouts.get(container)?.();
        this._estimateLayouts.set(
            container,
            dockWhenNarrow(container, {
                host: actionNode.parentElement,
                before: actionNode.nextSibling,
                // The Tasks panel, not the card: desktop boards lay cards out as ~430px tiles, which a
                // card-width breakpoint read as a phone and docked every combat estimate
                measure:
                    taskNode.closest('[class*="TasksPanel_tasksPanel"]') ||
                    taskNode.closest(GAME.TASK_LIST) ||
                    taskNode,
            })
        );
    }

    /**
     * Render the pre-run config state for the combat task estimate.
     * Shows a loadout dropdown and an "Estimate" button.
     * @param {Element} container - Container element to render into
     * @param {Object} taskData - Parsed task data
     * @private
     */
    _renderCombatEstimateConfig(container, taskData) {
        this._combatEstimateRequests.delete(container);
        // A waiting tier redo still has its old mode/loadout, and the card keeps Re-run available
        // until that redo starts. Opening config gives this card back to the player: the queued
        // redo must not replace their choices or a newer manual estimate when its turn arrives.
        this._retierQueue = this._retierQueue.filter((entry) => entry.container !== container);
        // Back to "no estimate for this card" the moment the config UI is
        // shown again (first render, or a Re-run) — Go must not fill a zone
        // or count computed for a task this card no longer describes.
        const cardTaskNode = container.closest(GAME.TASK_INFO);
        if (cardTaskNode) {
            this._cardEstimates.delete(cardTaskNode);
            this._staleGoEstimates.delete(cardTaskNode);
        }
        this._forgetCachedCombatEstimate(container);

        container.innerHTML = '';
        const snapshots = getLoadoutSnapshot()
            .getAllSnapshots()
            .filter((s) => s.actionTypeHrid === '/action_types/combat');

        const defaultLoadout = this._savedCombatLoadoutName(snapshots);

        let html =
            '<div class="mwi-combat-est-controls" style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0; max-width:100%;">';
        html +=
            '<select class="mwi-combat-est-loadout toolasha-select" aria-label="Combat estimate loadout" style="min-width:0; max-width:100%; flex:0 1 auto; font-size:11px; background:#1a1a1a; color:#ccc; border:1px solid #444; border-radius:3px; padding:2px 4px;">';
        html += `<option value=""${!defaultLoadout ? ' selected' : ''}>— Current Gear —</option>`;
        for (const s of snapshots) {
            const selected = s.name === defaultLoadout ? ' selected' : '';
            html += `<option value="${s.name}"${selected}>${s.name}</option>`;
        }
        html += '</select>';
        const startZone = this._estimateMode === 'zone';
        html += `<button class="mwi-combat-est-mode" data-mode="${startZone ? 'zone' : 'solo'}" title="Solo: simulate only target monster. Zone: simulate full zone spawn table." style="font-size:11px; padding:2px 6px; background:#1a1a1a; color:${startZone ? '#aaddff' : '#ccc'}; border:1px solid ${startZone ? '#4a9eff44' : '#444'}; border-radius:3px; cursor:pointer;">${startZone ? 'Zone' : 'Solo'}</button>`;
        html +=
            '<button class="mwi-combat-est-btn" style="font-size:11px; padding:2px 8px; background:#1a3a5c; color:#4a9eff; border:1px solid #4a9eff44; border-radius:3px; cursor:pointer;">⚔ Estimate</button>';
        html += '</div>';
        container.innerHTML = html;

        const modeBtn = container.querySelector('.mwi-combat-est-mode');
        modeBtn.addEventListener('click', () => {
            const current = modeBtn.dataset.mode;
            if (current === 'solo') {
                modeBtn.dataset.mode = 'zone';
                modeBtn.textContent = 'Zone';
                modeBtn.style.color = '#aaddff';
                modeBtn.style.borderColor = '#4a9eff44';
            } else {
                modeBtn.dataset.mode = 'solo';
                modeBtn.textContent = 'Solo';
                modeBtn.style.color = '#ccc';
                modeBtn.style.borderColor = '#444';
            }
            // Remember the choice for future cards and auto-estimates
            this._estimateMode = modeBtn.dataset.mode;
            writeScoped(ESTIMATE_MODE_KEY, this._estimateMode, 'settings');
        });

        container.querySelector('.mwi-combat-est-btn').addEventListener('click', () => {
            const loadoutName = container.querySelector('.mwi-combat-est-loadout').value;
            const mode = modeBtn.dataset.mode;
            this._runCombatSimEstimate(container, taskData, loadoutName, mode);
        });
    }

    /**
     * Run an auto-estimate after the preceding card, without interrupting a simulation the player
     * started. Recheck the card, character and settings when its turn arrives and between tiers. A
     * cancellation retries a bounded number of times, then returns the manual Estimate controls.
     * @param {Promise<void>} preceding - The preceding queued estimate
     * @param {Element} container - The card's estimate container
     * @param {Object} taskData - The task that was queued
     * @returns {Promise<void>}
     * @private
     */
    async _runQueuedAutoEstimate(preceding, container, taskData) {
        const request = {};
        this._combatEstimateRequests.set(container, request);
        const generation = this._renderGeneration;
        const characterId = dataManager.getCurrentCharacterId();
        const isStale = () =>
            this._combatEstimateRequests.get(container) !== request ||
            generation !== this._renderGeneration ||
            characterIdentityChanged(characterId) ||
            !container.isConnected ||
            !this._liveTaskData(container.closest(GAME.TASK_INFO), taskData);
        const shouldStop = () =>
            isStale() || !config.getSetting('taskCombatEstimate') || !config.getSetting('combatSim_autoEstimate');
        try {
            await preceding;
            if (isStale() || !config.getSetting('taskCombatEstimate')) return;
            const loadoutName = this._savedCombatLoadoutName();
            const mode = this._estimateMode;
            for (let attempt = 0; attempt < MAX_AUTOMATIC_ATTEMPTS; attempt++) {
                if (shouldStop()) break;
                const outcome = await this._runCombatSimEstimate(
                    container,
                    taskData,
                    loadoutName,
                    mode,
                    0,
                    true,
                    shouldStop,
                    request
                );
                if (shouldStop()) break;
                if (outcome !== 'cancelled') return;
            }
            // Switching auto-estimate off or repeatedly starting another sim must not leave a card
            // stuck on "Simulating". A manual Estimate remains available when the card is still valid.
            if (!isStale() && config.getSetting('taskCombatEstimate')) {
                this._renderCombatEstimateConfig(container, taskData);
            }
        } catch (error) {
            // Keep the queue alive: one rejected estimate must not poison later cards.
            console.error('[TaskProfitDisplay] Combat sim estimate failed:', error);
        }
    }

    /**
     * The saved "Combat Simulator: Default loadout" name, resolved at the point of use: a name that is not one of
     * the combat loadouts (an All Skills or skilling loadout saved earlier, or one since deleted) reads as Current
     * Gear, which is what the picker shows for it. Nothing stored is changed.
     * @param {Array<Object>} [snapshots] - Combat snapshots already read
     * @returns {string} A combat loadout name, or '' for Current Gear
     */
    _savedCombatLoadoutName(snapshots = null) {
        const saved = config.getSettingValue('combatSim_defaultLoadout', '');
        if (!saved) return '';
        const combat =
            snapshots ??
            getLoadoutSnapshot()
                .getAllSnapshots()
                .filter((s) => s.actionTypeHrid === '/action_types/combat');
        return savedCombatLoadout(combat, saved) ? saved : '';
    }

    /**
     * Run the combat sim to estimate task completion time.
     * @param {Element} container - Container element to render into
     * @param {Object} taskData - Parsed task data
     * @param {string} loadoutName - Loadout snapshot name (empty = current gear)
     * @param {string} mode - 'solo' (single monster) or 'zone' (full spawn table)
     * @param {number} [retierDepth] - How many times this run has already restarted because the zone's
     *   tier changed while it simulated (bounded, so a tier that keeps moving cannot loop)
     * @param {boolean} [automatic] - Started by Toolasha rather than the player (auto-estimate or tier redo): it
     *   does not preempt other simulations, and being cancelled by one is not a failure; the call
     *   resolves 'cancelled' (leaving the card on "Simulating...") for the caller to run it again
     * @param {function(): boolean} [shouldStop] - Whether the queued request is no longer wanted
     * @param {Object|null} [request] - Existing owner for a queued attempt or tier retry; null starts a new request
     * @returns {Promise<'cancelled'|undefined>}
     * @private
     */
    async _runCombatSimEstimate(
        container,
        taskData,
        loadoutName,
        mode = 'solo',
        retierDepth = 0,
        automatic = false,
        shouldStop = () => false,
        request = null
    ) {
        // Capture ownership before building player DTOs, which can await a party roster. A switch
        // during that await must not cache the old character's figures under the new character.
        const simCharacterId = dataManager.getCurrentCharacterId();
        const generation = this._renderGeneration;
        const cardTaskNode = container.closest(GAME.TASK_INFO);
        const owner = request || {};
        // A manual game-tier run needs the same ownership checks as automatic/Best Score runs.
        // Rerolls reuse the card node, while refreshes replace only its estimate container: an old
        // result must not re-prime Go after the replacement cleared or completed its own estimate.
        const isStale = () =>
            this._combatEstimateRequests.get(container) !== owner ||
            generation !== this._renderGeneration ||
            characterIdentityChanged(simCharacterId) ||
            shouldStop() ||
            !container.isConnected ||
            (cardTaskNode !== null && this._liveTaskData(cardTaskNode, taskData) === null);
        if (!request) {
            if (
                characterIdentityChanged(simCharacterId) ||
                shouldStop() ||
                !container.isConnected ||
                (cardTaskNode !== null && this._liveTaskData(cardTaskNode, taskData) === null)
            ) {
                return;
            }
            this._combatEstimateRequests.set(container, owner);
        }
        if (isStale()) return;
        // A new run starting invalidates whatever this card's Go button was
        // primed with — filled only from a currently-valid estimate, never a
        // stale one left over from before a re-run.
        if (cardTaskNode) {
            const prior = this._cardEstimates.get(cardTaskNode);
            this._cardEstimates.delete(cardTaskNode);
            if (!automatic) {
                // The player re-ran it: whatever the card said before is no longer something Go may use
                this._staleGoEstimates.delete(cardTaskNode);
            } else if (prior?.zoneHrid) {
                // A tier-change redo changes the tier and the count, not the zone: Go keeps the zone
                this._staleGoEstimates.set(cardTaskNode, {
                    zoneHrid: prior.zoneHrid,
                    mode: prior.mode,
                    monsterHrid: prior.monsterHrid,
                    characterId: dataManager.getCurrentCharacterId(),
                });
            }
        }
        this._forgetCachedCombatEstimate(container);

        // Extract monster name from "Defeat - Monster Name" description
        const match = taskData.description.match(/^Defeat\s*-\s*(.+)$/i);
        const monsterName = match?.[1]?.trim() || null;

        const initClientData = dataManager.getInitClientData();
        const monsterMap = initClientData?.combatMonsterDetailMap;
        const monsterHrid = monsterName ? dataManager.getMonsterHridFromName(monsterName) : null;

        if (!monsterHrid) {
            const knownNames = monsterMap
                ? Object.values(monsterMap)
                      .map((m) => m.name)
                      .sort()
                : null;
            console.warn('[TaskProfit] Could not identify monster', {
                description: taskData.description,
                extractedName: monsterName,
                initClientDataLoaded: !!initClientData,
                monsterMapSize: monsterMap ? Object.keys(monsterMap).length : 0,
                closeMatches: knownNames
                    ? knownNames.filter(
                          (n) => monsterName && n.toLowerCase().includes(monsterName.toLowerCase().split(' ')[0])
                      )
                    : [],
            });
            if (cardTaskNode) this._staleGoEstimates.delete(cardTaskNode);
            container.innerHTML = '<span style="color:#f87171; font-size:11px;">Could not identify monster.</span>';
            return;
        }

        const zoneHrid = this._pickZoneForMonster(monsterHrid) || dataManager.getCombatZoneForMonster(monsterHrid);
        if (!zoneHrid) {
            if (cardTaskNode) this._staleGoEstimates.delete(cardTaskNode);
            container.innerHTML = '<span style="color:#f87171; font-size:11px;">No zone found for monster.</span>';
            return;
        }

        // The tier this estimate simulates at, and the tier Go later opens the
        // zone at — see `_resolveEstimateTier`. Resolved once, up front, and
        // carried on the estimate record rather than re-read at Go time.
        let resolvedTier = this._resolveEstimateTier(zoneHrid, monsterHrid, mode);
        let estimateTier = resolvedTier.tier;
        // "Best Score" searches every tier of the zone instead (below)
        const searchTiers = goTierMode() === GO_TIER_BEST;

        container.innerHTML = '<span style="color:#888; font-size:11px;">⏳ Simulating…</span>';

        // An automatic run never preempts: it must not kill the run of another card
        // or of the player, and the player's own run is free to preempt it
        const simArgs = automatic ? [undefined, { preempt: false }] : [];

        try {
            const gameData = buildGameDataPayload();
            if (!gameData) throw new Error('No game data');

            const { players, selfHrid } = await buildAllPlayerDTOs();
            if (isStale()) return;
            if (!players.length) throw new Error('No player data');

            // The roster keeps party order, so the local character need not be first
            const selfDTO = players.find((p) => p?.hrid === selfHrid) || players[0];
            if (loadoutName) {
                // The picker lists combat loadouts by name. Applied by name, the adapter takes the first snapshot
                // of any kind with that name, and an All Skills or skilling loadout sharing it can sort first: the
                // combat one is handed over itself, and a name only non-combat loadouts answer to is not worn
                const named = getLoadoutSnapshot()
                    .getAllSnapshots()
                    .filter((snapshot) => snapshot?.name === loadoutName);
                const combat = named.find((snapshot) => snapshot.actionTypeHrid === '/action_types/combat');
                if (combat || !named.length) {
                    // `players[0]` stands in when the roster names no local player: it may be someone else
                    applyLoadoutSnapshotToDTO(selfDTO, combat || loadoutName, gameData, {
                        keepWorn: selfDTO?.hrid === selfHrid,
                    });
                }
            }

            // A zone too small for the loaded party is estimated for you alone
            const zoned = partyForZone(players, gameData, zoneHrid, selfDTO?.hrid);
            const roster = zoned.over ? [{ ...selfDTO, debuffOnLevelGap: 0 }] : zoned.playerDTOs;

            const zoneAction = gameData.actionDetailMap[zoneHrid];
            const allSpawns = zoneAction.combatZoneInfo?.fightInfo?.randomSpawnInfo?.spawns || [];
            const bossSpawns = zoneAction.combatZoneInfo?.fightInfo?.bossSpawns || [];
            const isBossTarget = bossSpawns.some((s) => s.combatMonsterHrid === monsterHrid);

            let simGameData;
            if (mode === 'zone' || isBossTarget) {
                // Zone mode or boss target: use full unfiltered spawn table
                // Bosses need the full zone (9 regular fights per boss spawn)
                simGameData = gameData;
            } else {
                // Solo mode: filter spawn table to only the target monster
                const monsterSpawn = allSpawns.find((s) => s.combatMonsterHrid === monsterHrid) || {
                    combatMonsterHrid: monsterHrid,
                    rate: 1,
                    strength: 1,
                    difficultyTier: 0,
                };
                simGameData = {
                    ...gameData,
                    actionDetailMap: {
                        ...gameData.actionDetailMap,
                        [zoneHrid]: {
                            ...zoneAction,
                            combatZoneInfo: {
                                ...zoneAction.combatZoneInfo,
                                fightInfo: {
                                    ...zoneAction.combatZoneInfo.fightInfo,
                                    randomSpawnInfo: {
                                        ...zoneAction.combatZoneInfo.fightInfo.randomSpawnInfo,
                                        spawns: [monsterSpawn],
                                    },
                                    bossSpawns: [],
                                },
                            },
                        },
                    },
                };
            }

            // The same span the Task Statistics zone rows simulate, so a card
            // and its zone row quote figures from equally long runs
            const SIM_HOURS = ZONE_SIM_HOURS;
            // Identical cards share each tier's simulation instead of repeating
            // the same work and drawing independent RNG samples. Solo filters the
            // spawn table, so its target is part of the identity; boss Solo keeps
            // the full table and can still share with Zone cards.
            const sharedZoneSim = mode === 'zone' || isBossTarget;
            const playerHrid = selfDTO?.hrid || 'player1';
            const simAtTier = async (tier) => {
                const communityBuffs = getCommunityBuffs();
                // A reroll, remaining kill count, edited snapshot or party change
                // can change the fight without changing the zone/loadout name.
                // Key the applied DTOs (including each player's own task damage
                // targets/counts) and buffs, preserving sharing for identical cards.
                const inputKey = stableStringify({
                    players: roster,
                    communityBuffs,
                    soloMonsterHrid: sharedZoneSim ? null : monsterHrid,
                });
                const cacheKey = `${simCharacterId || ''}|${zoneHrid}|${tier}|${loadoutName || ''}|${inputKey}`;
                const cached = this._zoneSimCache.get(cacheKey);
                if (cached && cached.clientData === initClientData && Date.now() - cached.t < ZONE_SIM_TTL_MS) {
                    return cached.promise;
                }
                this._pruneZoneSimCache();
                const promise = runSimulation(
                    {
                        gameData: simGameData,
                        playerDTOs: roster,
                        zoneHrid,
                        difficultyTier: tier,
                        hours: SIM_HOURS,
                        communityBuffs,
                        // Task estimates always model the gear worn for the board:
                        // the bonus pays only on each player's own task monsters.
                        // Solo has narrowed the spawns, but keeps this same rule.
                        taskDamageMode: TASK_DAMAGE_PER_MONSTER,
                    },
                    ...simArgs
                );
                this._zoneSimCache.set(cacheKey, { promise, t: Date.now(), clientData: initClientData });
                try {
                    return await promise;
                } catch (error) {
                    // A replacement may already be running after expiry or
                    // fresh game data. An older failure only owns its entry.
                    if (this._zoneSimCache.get(cacheKey)?.promise === promise) {
                        this._zoneSimCache.delete(cacheKey);
                    }
                    throw error;
                }
            };

            let simResult;
            if (searchTiers) {
                const best = await this._searchBestTier(
                    container,
                    zoneHrid,
                    monsterHrid,
                    simGameData,
                    playerHrid,
                    SIM_HOURS,
                    simAtTier,
                    // Stop between tiers when the request no longer owns this card.
                    isStale
                );
                if (!best) return;
                simResult = best.simResult;
                estimateTier = best.tier;
                resolvedTier = { tier: best.tier, known: true, source: 'best', pending: false };
            } else {
                simResult = await simAtTier(estimateTier);
            }
            if (isStale()) return;

            // The sim took a while, and the card may have progressed under it
            // (or been queued from an auto-estimate, or a Re-run, holding the
            // progress of when the card was first drawn). Remaining-time figures
            // read the card as it is now; the simulation models the board snapshot
            // captured at startup. A new estimate rebuilds that snapshot.
            // The remembered tiers (or the queue) can have moved while this simulated — the login case,
            // where the record arrives after the card drew. A card with no finished result is skipped by
            // `_retierOpenCombatEstimates`, so the check lives here: a different tier is a different
            // fight, so simulate again; the same tier only takes the latest note on where it came from.
            // The tier setting itself can change while this ran: the card would otherwise finish in the old
            // mode, since the setting's handler finds only cards with a finished result
            const modeChanged = (goTierMode() === GO_TIER_BEST) !== searchTiers;
            const latestTier = searchTiers ? resolvedTier : this._resolveEstimateTier(zoneHrid, monsterHrid, mode);
            if (modeChanged || latestTier.tier !== estimateTier) {
                if (retierDepth < MAX_RETIER_RERUNS) {
                    return this._runCombatSimEstimate(
                        container,
                        taskData,
                        loadoutName,
                        mode,
                        retierDepth + 1,
                        automatic,
                        shouldStop,
                        owner
                    );
                }
                console.warn('[TaskProfit] The zone tier kept changing while estimating; showing the tier simulated');
            } else {
                resolvedTier = latestTier;
            }

            const liveTaskData = this._liveTaskData(cardTaskNode, taskData) || taskData;
            const figures = this._deriveCombatEstimateFigures(simResult, monsterHrid, SIM_HOURS, liveTaskData);
            if (cardTaskNode) {
                this._storeCardEstimate(
                    cardTaskNode,
                    zoneHrid,
                    monsterHrid,
                    estimateTier,
                    figures,
                    mode,
                    this._zoneGoFigures(mode, zoneHrid, simResult, SIM_HOURS)
                );
            }

            const { netPerHour, dropEntries, consumableEntries, unpricedDrops, partialDrops, unpricedConsumables } =
                calculateSimRevenue(simResult, simGameData, playerHrid, SIM_HOURS);

            // Task completion rewards (one-time: coins + token value + Purple's Gift)
            const rewardValue = calculateTaskRewardValue(liveTaskData.coinReward, liveTaskData.taskTokenReward);

            // Keep the completed simulation and pricing snapshot so progress can
            // redraw remaining kills, time, totals, the zone summary and Go's count
            // without simulating again or dropping the chosen loadout and mode.
            const cached = {
                description: liveTaskData.description,
                monsterName,
                monsterHrid,
                loadoutName,
                netPerHour,
                rewardValue,
                dropEntries,
                consumableEntries,
                mode,
                simResult,
                simHours: SIM_HOURS,
                zoneHrid,
                estimateTier,
                estimateTierKnown: resolvedTier.known,
                estimateTierSource: resolvedTier.source,
                estimateTierPending: resolvedTier.pending,
                estimateTierNote: describeZoneTier(estimateTier, resolvedTier),
                unpriced: {
                    drops: [...(unpricedDrops || []), ...(partialDrops || [])],
                    consumables: unpricedConsumables || [],
                },
            };
            this._drawCachedCombatEstimate(container, cached, liveTaskData, figures);
        } catch (e) {
            if (isStale()) return;
            // Cancelled by a simulation the player started: not a failure, and the caller runs it again
            if (automatic && /cancel/i.test(String(e?.message || ''))) return 'cancelled';
            console.error('[TaskProfit] Combat estimate failed:', e);
            if (cardTaskNode) this._staleGoEstimates.delete(cardTaskNode);
            container.innerHTML = '<span style="color:#f87171; font-size:11px;">Estimate failed. </span>';
            const retry = document.createElement('span');
            retry.textContent = 'Retry';
            retry.style.cssText = 'color:#4a9eff; cursor:pointer; font-size:11px;';
            retry.addEventListener('click', () => this._renderCombatEstimateConfig(container, taskData));
            container.appendChild(retry);
        }
    }

    /**
     * "Best Score": simulate every tier of the zone, one after another, and keep the tier with the best
     * All Zones Score (ladder position in XP/hr and Profit/day, `utils/zone-score.js`). A tier where the
     * player died or the task monster was never killed cannot finish the task, so it is left out unless
     * every tier is. A tie on Score goes to the most task-monster kills per hour, then the lowest tier.
     * @param {Element} container - The card's estimate container, for progress text
     * @param {string} zoneHrid
     * @param {string} monsterHrid - The task monster
     * @param {Object} simGameData - The game data the runs simulate
     * @param {string} playerHrid - The player in the sim
     * @param {number} simHours - The span each run simulates
     * @param {function(number): Promise<Object>} simAtTier - Runs (or reuses) one tier's simulation
     * @param {function(): boolean} [isStale] - Checked between tiers; true stops the search
     * @returns {Promise<{tier: number, simResult: Object, rows: Array<Object>}|null>} Null when stopped
     * @private
     */
    async _searchBestTier(
        container,
        zoneHrid,
        monsterHrid,
        simGameData,
        playerHrid,
        simHours,
        simAtTier,
        isStale = () => false
    ) {
        const maxTier = Math.max(0, Math.floor(Number(simGameData.actionDetailMap?.[zoneHrid]?.maxDifficulty) || 0));
        const rows = [];
        for (let tier = 0; tier <= maxTier; tier++) {
            if (isStale()) return null;
            container.innerHTML = `<span style="color:#888; font-size:11px;">⏳ Simulating T${tier} of T0–T${maxTier}…</span>`;
            const simResult = await simAtTier(tier);
            if (isStale()) return null;
            // One time base for both figures: the span this run actually simulated
            const hours = (simResult.simulatedTime || 0) / (3600 * 1e9) || simHours;
            const xp = simResult.experienceGained?.[playerHrid] || {};
            const { netPerHour, dropEntries } = calculateSimRevenue(simResult, simGameData, playerHrid, hours);
            // Bounded by market volume the way the All Zones table bounds a row before its Score, from
            // volumes already cached (never a lookup per tier)
            let profitPerHour = Number(netPerHour) || 0;
            try {
                profitPerHour = capProfitRateCached({
                    goldPerHour: profitPerHour,
                    sells: (dropEntries || [])
                        .filter((entry) => entry?.itemHrid && Number(entry.countPerHour) > 0)
                        .map((entry) => ({ itemHrid: entry.itemHrid, unitsPerHour: entry.countPerHour })),
                }).goldPerHour;
            } catch (error) {
                console.error('[TaskProfit] Bounding a tier by market volume failed:', error);
            }
            rows.push({
                tier,
                simResult,
                totalXP: Object.values(xp).reduce((sum, v) => sum + v, 0) / hours,
                profitDay: profitPerHour * 24,
                finishes: !(simResult.deaths?.[playerHrid] > 0) && simResult.deaths?.[monsterHrid] > 0,
                killsPerHour: (Number(simResult.deaths?.[monsterHrid]) || 0) / hours,
            });
        }
        const finishing = rows.filter((row) => row.finishes);
        const pool = finishing.length > 0 ? finishing : rows;
        ladderScoreRows(pool);
        // XP and profit often pull opposite ways, so several tiers can share the top Score; the one that
        // finishes the task soonest wins those, then the lowest
        const best = pool.reduce((a, b) =>
            b.score > a.score || (b.score === a.score && b.killsPerHour > a.killsPerHour) ? b : a
        );
        return { tier: best.tier, simResult: best.simResult, rows };
    }

    /**
     * The card's task as it reads now, or null when the card no longer shows
     * the task `taskData` describes (rerolled, or not readable).
     * @param {Element|null} taskNode - The card
     * @param {Object} taskData - The task the caller started from
     * @returns {Object|null}
     * @private
     */
    _liveTaskData(taskNode, taskData) {
        if (!taskNode) return null;
        const live = this.parseTaskData(taskNode);
        if (!live || live.description !== taskData.description || live.quantity !== taskData.quantity) return null;
        return live;
    }

    /**
     * The figures of a combat estimate that move with the task's progress,
     * derived from a finished sim and the task as it stands.
     * @param {Object} simResult - The sim result
     * @param {string} monsterHrid - The task monster
     * @param {number} simHours - Hours the sim covered
     * @param {Object} taskData - Parsed task data
     * @returns {{killsPerHour: number, remaining: number, completionSeconds: number|null, timeEstimate: string,
     *   predictedFights: number|null, killsPerFight: number|null}}
     * @private
     */
    _deriveCombatEstimateFigures(simResult, monsterHrid, simHours, taskData) {
        const kills = simResult.deaths?.[monsterHrid] ?? 0;
        // Unrounded: a slow target at 2.4/hr rounded to 2 moves the time and the
        // fights Go fills by a fifth, and one under 0.5 would read as never
        const killsPerHour = kills / simHours;
        const remaining = Math.max((taskData.quantity ?? 0) - (taskData.currentProgress ?? 0), 0);
        const completionSeconds = killsPerHour > 0 ? Math.round((remaining / killsPerHour) * 3600) : null;
        const timeEstimate = completionSeconds !== null ? timeReadable(completionSeconds) : '???';

        // Fights (encounters) needed to land `remaining` kills of the task
        // monster — same ratio the zone-summary bottleneck uses, generalized
        // to every card so Go has something to fill even outside the
        // multi-task zone-summary case. A fight is not guaranteed to be
        // against the task monster (zone mode spawns the whole table), so this
        // is encounters-per-hour scaled by the target's kill rate, not just
        // `remaining` kills. Null — never 0 or a guess — when the sim recorded
        // no kills of the monster at all, so Go has nothing certain to
        // pre-fill with.
        const totalFightsPerHour =
            (simResult.encounters ?? 0) > 0
                ? simResult.encounters / simHours
                : Object.values(simResult.deaths || {}).reduce((s, v) => s + v, 0) / simHours;
        const predictedFights =
            killsPerHour > 0 && Number.isFinite(totalFightsPerHour)
                ? Math.ceil(remaining * (totalFightsPerHour / killsPerHour))
                : null;
        // The prediction is a ratio, and Go needs the two halves of it
        // separately to size a confidence interval: how many kills are still
        // wanted, and how often a fight produces one.
        const killsPerFight =
            killsPerHour > 0 && Number.isFinite(totalFightsPerHour) && totalFightsPerHour > 0
                ? killsPerHour / totalFightsPerHour
                : null;
        return { killsPerHour, remaining, completionSeconds, timeEstimate, predictedFights, killsPerFight };
    }

    /**
     * Prime the card's Go button with an estimate.
     *
     * `tier` travels with the estimate so Go (`_applyGoEstimate`) acts on the
     * tier this exact estimate simulated, never one recomputed at click time —
     * the same reason the zone itself is carried here rather than re-derived.
     * The kill figures are the card's current ones: a progress refresh calls
     * this again, so Go never fills the count of a task that has since moved.
     * @private
     */
    _storeCardEstimate(cardTaskNode, zoneHrid, monsterHrid, tier, figures, mode, zone = null) {
        this._staleGoEstimates.delete(cardTaskNode);
        this._cardEstimates.set(cardTaskNode, {
            zoneHrid,
            mode,
            zoneFights: zone?.fights ?? null,
            zoneMeanFights: zone?.meanFights ?? null,
            zoneThresholds: zone?.thresholds ?? null,
            predictedFights: figures.predictedFights,
            monsterHrid,
            tier,
            killsNeeded: figures.remaining,
            killsPerFight: figures.killsPerFight,
        });
    }

    /**
     * Draw a combat estimate result from its cached inputs and remember them on
     * the container, so `_refreshOpenCombatEstimates` can redraw it when the
     * task's progress changes.
     * @param {Element} container - The estimate container
     * @param {Object} cached - The progress-independent inputs (see `_runCombatSimEstimate`)
     * @param {Object} taskData - The task as it stands
     * @param {Object} figures - From `_deriveCombatEstimateFigures`
     * @private
     */
    _drawCachedCombatEstimate(container, cached, taskData, figures) {
        this._renderCombatEstimateResult(
            container,
            taskData,
            cached.monsterName,
            figures.killsPerHour,
            figures.timeEstimate,
            figures.completionSeconds,
            cached.loadoutName,
            cached.netPerHour,
            cached.rewardValue,
            cached.dropEntries,
            cached.consumableEntries,
            cached.mode,
            cached.simResult,
            cached.zoneHrid,
            cached.estimateTier,
            cached.estimateTierKnown,
            cached.unpriced,
            cached.simHours,
            cached.estimateTierNote
        );
        container._mwiCombatEstimate = cached;
        container.classList.add(COMBAT_ESTIMATE_RESULT_CLASS);
        container.dataset.progressSignature = this._combatEstimateProgressSignature(taskData, cached.mode);
    }

    /**
     * Drop a container's cached result: it is about to show the config UI or
     * a fresh run, and a progress refresh must not draw the old result over it.
     * @param {Element} container
     * @private
     */
    _forgetCachedCombatEstimate(container) {
        container._mwiCombatEstimate = null;
        container.classList.remove(COMBAT_ESTIMATE_RESULT_CLASS);
        delete container.dataset.progressSignature;
    }

    /**
     * What a drawn result depends on that can change without a re-run: the
     * card's own progress, and — for a zone-mode result, whose summary line
     * counts every combat task on the board — every card's progress.
     * @param {Object} taskData - The card's task
     * @param {string} mode - 'solo' or 'zone'
     * @returns {string}
     * @private
     */
    _combatEstimateProgressSignature(taskData, mode) {
        const own = `${taskData.currentProgress ?? 0}`;
        if (mode !== 'zone') return own;
        const taskListNode = document.querySelector(GAME.TASK_LIST);
        const nodes = taskListNode ? taskListNode.querySelectorAll(GAME.TASK_INFO) : [];
        const board = [];
        for (const node of nodes) {
            const td = this.parseTaskData(node);
            if (td) board.push(`${td.description}|${td.quantity}|${td.currentProgress}`);
        }
        return `${own}#${board.join(';')}`;
    }

    /**
     * Queue an open estimate for a tier-change redo. The redos run one at a time, in order, through a
     * single drain: started together they would be several runs in one zone with nothing to stop them
     * being cancelled by each other. A card already waiting (or being redone) is not queued twice, so a
     * second tier change while the queue runs adds to it rather than starting another.
     * @param {Element} container - The estimate container
     * @param {boolean} [force] - Redo it even if the game's tier still matches (the method changed)
     * @private
     */
    _enqueueRetier(container, force = false) {
        const currentRequest = this._combatEstimateRequests.get(container);
        // An older run can still be draining after a newer request has completed on this card.
        // Only work owned by that newer request may absorb its next tier change.
        const queued = this._retierQueue.find(
            (entry) => entry.container === container && entry.request === currentRequest
        );
        if (queued) {
            // A setting change asks for a redo whatever the tier; a waiting tier redo takes that on
            if (force) queued.force = true;
            return;
        }
        if (this._retierActive === container && this._retierActiveRequest === currentRequest) {
            // Being redone in the old mode right now: run it once more when it finishes
            if (force) this._retierActiveForce = true;
            return;
        }
        // What the redo needs, kept with the entry: a run that is cancelled has already cleared the
        // card's cached result, so a second attempt could not read it back from the card
        const cached = container._mwiCombatEstimate;
        const request = {};
        this._combatEstimateRequests.set(container, request);
        this._retierQueue.push({
            request,
            container,
            attempts: 0,
            characterId: dataManager.getCurrentCharacterId(),
            zoneHrid: cached?.zoneHrid,
            monsterHrid: cached?.monsterHrid ?? null,
            fromTier: cached?.estimateTier,
            description: cached?.description,
            loadoutName: cached?.loadoutName ?? '',
            mode: cached?.mode ?? 'solo',
            force,
        });
        if (this._retierRunning) return;
        this._retierRunning = true;
        this._drainRetierQueue()
            .catch((error) => console.error('[TaskProfit] Re-running estimates at the new tier failed:', error))
            .finally(() => {
                this._retierRunning = false;
                this._retierActive = null;
                this._retierActiveRequest = null;
            });
    }

    /**
     * Run the queued tier-change redos, one after another. An entry is dropped when its card has gone,
     * its task changed, it no longer needs a redo, or the character changed (which ends the queue). A
     * run cancelled by a simulation the player started goes to the back of the queue, up to
     * {@link MAX_AUTOMATIC_ATTEMPTS} times, and then reports a failure like any other.
     * @private
     */
    async _drainRetierQueue() {
        while (this._retierQueue.length > 0 && this.isInitialized) {
            const entry = this._retierQueue.shift();
            const { container } = entry;
            const isSuperseded = () => this._combatEstimateRequests.get(container) !== entry.request;
            if (isSuperseded()) continue;
            if (characterIdentityChanged(entry.characterId)) {
                this._retierQueue = [];
                return;
            }
            const taskNode = container.isConnected ? container.closest(GAME.TASK_INFO) : null;
            const taskData = taskNode ? this.parseTaskData(taskNode) : null;
            if (!entry.zoneHrid || !taskData || taskData.description !== entry.description) continue;
            if (
                !entry.force &&
                this._resolveEstimateTier(entry.zoneHrid, entry.monsterHrid, entry.mode).tier === entry.fromTier
            ) {
                continue;
            }

            this._retierActive = container;
            this._retierActiveRequest = entry.request;
            this._retierActiveForce = false;
            const outcome = await this._runCombatSimEstimate(
                container,
                taskData,
                entry.loadoutName,
                entry.mode,
                0,
                true,
                isSuperseded,
                entry.request
            );
            this._retierActive = null;
            this._retierActiveRequest = null;
            if (isSuperseded()) continue;
            if (this._retierActiveForce && outcome !== 'cancelled' && container.isConnected) {
                // The tier setting changed while this ran: it was simulated the old way
                this._retierActiveForce = false;
                this._retierQueue.push({ ...entry, attempts: 0, force: true });
                continue;
            }
            if (outcome !== 'cancelled') continue;
            if (characterIdentityChanged(entry.characterId) || !container.isConnected) continue;
            entry.attempts += 1;
            if (entry.attempts < MAX_AUTOMATIC_ATTEMPTS) {
                this._retierQueue.push(entry);
            } else {
                const failedNode = container.closest(GAME.TASK_INFO);
                if (failedNode) this._staleGoEstimates.delete(failedNode);
                container.innerHTML = '<span style="color:#f87171; font-size:11px;">Estimate failed. </span>';
                const retry = document.createElement('span');
                retry.textContent = 'Retry';
                retry.style.cssText = 'color:#4a9eff; cursor:pointer; font-size:11px;';
                retry.addEventListener('click', () => this._renderCombatEstimateConfig(container, taskData));
                container.appendChild(retry);
            }
        }
    }

    /**
     * Bring every open combat estimate to the tier it should now use (see `resolveZoneTier`). A different
     * tier is a different fight, so that estimate is simulated again with the loadout and mode it had; a
     * change only in where the same tier came from just redraws the note. Under "Best Score" the tier is
     * the search's, not the game's, so only `all` (the setting itself changed) redoes anything.
     * @param {{all?: boolean}} [options] - `all`: redo every open estimate, whatever its tier
     * @private
     */
    _retierOpenCombatEstimates({ all = false } = {}) {
        if (!this.isInitialized) return;
        if (!all && goTierMode() === GO_TIER_BEST) return;
        for (const container of document.querySelectorAll(`.${COMBAT_ESTIMATE_RESULT_CLASS}`)) {
            const cached = container._mwiCombatEstimate;
            if (!cached?.zoneHrid) continue;
            const taskNode = container.closest(GAME.TASK_INFO);
            if (!taskNode || shouldSkipConfirmingCard(taskNode, 'profit')) continue;
            const taskData = this.parseTaskData(taskNode);
            if (!taskData || taskData.description !== cached.description) continue;

            const now = this._resolveEstimateTier(cached.zoneHrid, cached.monsterHrid, cached.mode);
            if (all || now.tier !== cached.estimateTier) {
                this._enqueueRetier(container, all);
            } else if (now.source !== cached.estimateTierSource || now.pending !== cached.estimateTierPending) {
                container._mwiCombatEstimate = {
                    ...cached,
                    estimateTierKnown: now.known,
                    estimateTierSource: now.source,
                    estimateTierPending: now.pending,
                    estimateTierNote: describeZoneTier(now.tier, now),
                };
                delete container.dataset.progressSignature;
                this._refreshOpenCombatEstimates();
            }
        }
    }

    /**
     * Redraw every open combat estimate result whose task progress has moved
     * since it was drawn — remaining kills, time, totals, the zone summary and
     * Go's count — from the cached sim result. No sim runs, and the chosen
     * loadout, mode and expanded breakdown are kept.
     *
     * A card's estimate is otherwise keyed on `description|quantity`, which a
     * kill does not change, so without this an open estimate kept the figures
     * from when Estimate was clicked for as long as it stayed open.
     * @param {Object} [options]
     * @param {boolean} [options.force] - Redraw zone-mode results even if no progress moved
     *   (the zone estimate coverage setting changed)
     * @private
     */
    _refreshOpenCombatEstimates({ force = false } = {}) {
        if (!this.isInitialized) return;
        for (const container of document.querySelectorAll(`.${COMBAT_ESTIMATE_RESULT_CLASS}`)) {
            const cached = container._mwiCombatEstimate;
            if (!cached) continue;
            const taskNode = container.closest(GAME.TASK_INFO);
            if (!taskNode) continue;
            // A card waiting on the player's second click keeps its rows still
            if (shouldSkipConfirmingCard(taskNode, 'profit')) continue;
            const taskData = this.parseTaskData(taskNode);
            // A different task on the card is updateTaskProfits' to redraw
            if (!taskData || taskData.description !== cached.description) continue;

            const signature = this._combatEstimateProgressSignature(taskData, cached.mode);
            const forced = force && cached.mode === 'zone';
            if (!forced && signature === container.dataset.progressSignature) continue;

            const figures = this._deriveCombatEstimateFigures(
                cached.simResult,
                cached.monsterHrid,
                cached.simHours,
                taskData
            );
            this._storeCardEstimate(
                taskNode,
                cached.zoneHrid,
                cached.monsterHrid,
                cached.estimateTier,
                figures,
                cached.mode,
                this._zoneGoFigures(cached.mode, cached.zoneHrid, cached.simResult, cached.simHours)
            );

            const wasOpen = container.querySelector('.mwi-task-profit-breakdown')?.style.display === 'block' || false;
            this._drawCachedCombatEstimate(container, cached, taskData, figures);
            if (wasOpen) container.firstElementChild?.click();
        }
    }

    /**
     * Render the result state after a combat sim estimate completes.
     * @param {Element} container - Container element to render into
     * @param {Object} taskData - Parsed task data
     * @param {string} monsterName - Monster display name
     * @param {number} killsPerHour - Kills per hour from sim
     * @param {string} timeEstimate - Formatted time estimate string
     * @param {number|null} completionSeconds - Seconds to completion (for task sorter)
     * @param {string} loadoutName - Loadout name used (empty = current gear)
     * @param {number} netGoldPerHour - Net gold/hr (drops - consumable costs)
     * @param {Array} dropEntries - Array of {name, count, unitValue, totalValue} per drop
     * @param {Array} consumableEntries - Array of {name, count, unitCost, totalCost} per consumable
     * @param {number} estimateTier - The difficulty tier this estimate simulated at
     * @param {boolean} estimateTierKnown - Whether `estimateTier` came from the player's own
     *   queue (`_resolveEstimateTier`) rather than the no-recorded-tier T0 fallback
     * @param {{drops: Array, consumables: Array}} [unpriced] - Drops/consumables the market could not price
     * @param {number} [simHours] - Hours the sim covered
     * @param {string|null} [tierNote] - The tier and where it came from ("T3 (the tier you last ran here)")
     * @private
     */
    _renderCombatEstimateResult(
        container,
        taskData,
        monsterName,
        killsPerHour,
        timeEstimate,
        completionSeconds,
        loadoutName,
        netPerHour,
        rewardValue,
        dropEntries,
        consumableEntries,
        mode,
        simResult,
        zoneHrid,
        estimateTier,
        estimateTierKnown,
        unpriced = { drops: [], consumables: [] },
        simHours = ZONE_SIM_HOURS,
        tierNote = null
    ) {
        container.innerHTML = '';
        // An unpriced consumable was charged at zero, so the profit is overstated by an unknown
        // amount and no figure is honest; an unpriced drop was counted at zero, so the profit is
        // a floor. Said out loud, as the skilling cards say it, rather than drawn as a clean total.
        const hasUnpricedConsumable = (unpriced.consumables || []).length > 0;
        const hasUnpricedDrop = (unpriced.drops || []).length > 0;
        if (completionSeconds !== null) {
            container.dataset.completionSeconds = completionSeconds;
        }

        // Convert per-hour rates to totals for the task duration (matching skilling format)
        const completionHours = completionSeconds > 0 ? completionSeconds / 3600 : 0;
        const totalDropValue = dropEntries.reduce((s, d) => s + d.totalValue * completionHours, 0);
        const totalConsumableCost = consumableEntries.reduce((s, c) => s + c.totalCost * completionHours, 0);
        // No kills of the task monster in the sim means no completion time, so the drops and consumables
        // over that time are unknown too; rewards alone would read as the task's whole profit
        const totalProfit =
            rewardValue.error || hasUnpricedConsumable || completionSeconds === null
                ? null
                : Math.round(totalDropValue - totalConsumableCost + rewardValue.total);
        const profitIsPartial = Boolean(rewardValue.isPartial) || hasUnpricedDrop;
        const totalProfitLabel =
            totalProfit === null
                ? '-- ⚠'
                : `${rewardMark(profitIsPartial, rewardValue.isEstimated)}${formatKMB(totalProfit)}`;

        const profitColor =
            totalProfit === null ? config.COLOR_ACCENT : totalProfit >= 0 ? '#4ade80' : config.COLOR_LOSS;

        const mainLine = document.createElement('div');
        mainLine.style.cssText = `color: ${profitColor}; cursor: pointer; user-select: none;`;
        mainLine.innerHTML = `⚔ ${totalProfitLabel} | <span style="display:inline-block; margin-right:0.25em;">⏱</span> ${timeEstimate} ▸`;

        const breakdown = document.createElement('div');
        breakdown.className = 'mwi-task-profit-breakdown';
        breakdown.style.cssText = `
            display: none;
            margin-top: 6px;
            padding: 8px;
            background: rgba(0, 0, 0, 0.2);
            border-radius: 4px;
            font-size: 0.7rem;
            color: #ddd;
        `;

        const remaining = Math.max((taskData.quantity ?? 0) - (taskData.currentProgress ?? 0), 0);
        // The tier these numbers were simulated at — and the tier Go will
        // open the zone at. `known` false means the zone was nowhere in the
        // queue when the estimate ran, so this is the T0 fallback rather than
        // a tier the player actually chose, and the card says exactly that
        // instead of presenting T0 as if it were read off the player's play.
        const tierSuffix =
            tierNote ?? (estimateTierKnown ? `T${estimateTier}` : `T${estimateTier}, no recorded tier for this zone`);
        const lines = [];
        lines.push('<div style="font-weight: bold; margin-bottom: 4px;">Task Profit Breakdown</div>');
        lines.push('<div style="border-bottom: 1px solid #555; margin-bottom: 4px;"></div>');
        lines.push(
            `<div style="margin-bottom: 2px; color: #aaa;">Monster: ${monsterName} × ${remaining.toLocaleString()} kills (${formatKillRate(killsPerHour)}/hr, ${tierSuffix})</div>`
        );
        lines.push(`<div style="margin-bottom: 4px; color: #aaa;">Loadout: ${loadoutName || 'Current Gear'}</div>`);

        // Task Rewards — matching skilling section exactly
        lines.push('<div style="margin-bottom: 4px; color: #aaa;">Task Rewards:</div>');
        lines.push(`<div style="margin-left: 10px;">Coins: ${formatKMB(rewardValue.coins)}</div>`);
        if (!rewardValue.error) {
            const tokenPartial = {
                isPartial: rewardValue.tokenRewardIsPartial,
                partialDrops: rewardValue.tokenPartialDrops,
                isEstimated: rewardValue.tokenRewardIsEstimated,
            };
            const giftPartial = {
                isPartial: rewardValue.giftRewardIsPartial,
                partialDrops: rewardValue.giftPartialDrops,
                isEstimated: rewardValue.giftRewardIsEstimated,
            };
            lines.push(
                `<div style="margin-left: 10px;">Task Tokens: ${formatTokenFigure(rewardValue.taskTokens, tokenPartial, formatKMB)}</div>`
            );
            lines.push(
                `<div style="margin-left: 20px; font-size: 0.65rem; color: #888;">(${rewardValue.breakdown.tokensReceived} tokens @ ${formatKMB(Math.round(rewardValue.breakdown.tokenValue))} each)</div>`
            );
            lines.push(
                `<div style="margin-left: 10px;">Purple's Gift: ${formatTokenFigure(rewardValue.purpleGift, giftPartial, formatKMB)}</div>`
            );
            lines.push(
                `<div style="margin-left: 20px; font-size: 0.65rem; color: #888;">(${formatKMB(Math.round(rewardValue.breakdown.giftPerTaskPoint))} per Task Point)</div>`
            );
        } else {
            lines.push(
                '<div style="margin-left: 10px; color: #888; font-style: italic;">Task Tokens: Unavailable</div>'
            );
            lines.push(
                '<div style="margin-left: 10px; color: #888; font-style: italic;">Purple\'s Gift: Unavailable</div>'
            );
        }

        // Drops — total over task duration
        if (dropEntries.length > 0) {
            lines.push(
                `<div style="margin-top: 6px; margin-bottom: 4px; color: #aaa;">Drops: ${formatKMB(Math.round(totalDropValue))}</div>`
            );
            for (const d of dropEntries.slice(0, 8)) {
                const taskCount = d.countPerHour * completionHours;
                const taskTotal = d.totalValue * completionHours;
                lines.push(
                    `<div style="margin-left: 10px;">${d.name}: ${taskCount.toFixed(1)} @ ${formatKMB(Math.round(d.unitValue))} = ${formatKMB(Math.round(taskTotal))}</div>`
                );
            }
        }

        // Consumables — total over task duration
        if (consumableEntries.length > 0) {
            lines.push(
                `<div style="margin-top: 6px; margin-bottom: 4px; color: #aaa;">Consumables: -${formatKMB(Math.round(totalConsumableCost))}</div>`
            );
            for (const c of consumableEntries) {
                const taskCount = c.countPerHour * completionHours;
                const taskTotal = c.totalCost * completionHours;
                lines.push(
                    `<div style="margin-left: 10px;">${c.name}: ${taskCount.toFixed(1)} @ ${formatKMB(Math.round(c.unitCost))} = -${formatKMB(Math.round(taskTotal))}</div>`
                );
            }
        }

        breakdown.innerHTML = lines.join('');

        const rerunBtn = document.createElement('button');
        rerunBtn.textContent = 'Re-run';
        rerunBtn.style.cssText =
            'margin-top:6px; font-size:11px; padding:2px 8px; background:#1a3a5c; color:#4a9eff; border:1px solid #4a9eff44; border-radius:3px; cursor:pointer;';
        rerunBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._renderCombatEstimateConfig(container, taskData);
        });
        breakdown.appendChild(rerunBtn);

        mainLine.addEventListener('click', () => {
            const hidden = breakdown.style.display === 'none';
            breakdown.style.display = hidden ? 'block' : 'none';
            mainLine.innerHTML = `⚔ ${totalProfitLabel} | <span style="display:inline-block; margin-right:0.25em;">⏱</span> ${timeEstimate} ${hidden ? '▾' : '▸'}`;
        });

        container.appendChild(mainLine);

        // Efficiency rating (tokens/hr or gold/hr) — matching skilling task format
        // Use total task time (not remaining) so rate doesn't inflate as task progresses
        const totalKills = taskData.quantity ?? 0;
        const totalTaskSeconds = killsPerHour > 0 ? Math.round((totalKills / killsPerHour) * 3600) : 0;
        if (config.getSetting('taskEfficiencyRating') && totalTaskSeconds > 0) {
            const ratingMode = getRatingMode();
            const totalHours = totalTaskSeconds / 3600;
            const totalDropValueFull = dropEntries.reduce((s, d) => s + d.totalValue * totalHours, 0);
            const totalConsumableCostFull = consumableEntries.reduce((s, c) => s + c.totalCost * totalHours, 0);
            const totalProfitFull = Math.round(totalDropValueFull - totalConsumableCostFull + rewardValue.total);
            let ratingValue = null;
            let unitLabel;
            // A gold rating built on rewards the market could not price is a
            // confident wrong number, so say so instead — same warning the
            // skilling cards show.
            let ratingError =
                ratingMode === RATING_MODE_GOLD
                    ? rewardValue.error || (hasUnpricedConsumable ? 'Missing price data' : null)
                    : null;

            if (ratingMode === RATING_MODE_GOLD) {
                unitLabel = 'gold/hr';
                if (!ratingError && !Number.isFinite(totalProfitFull)) {
                    ratingError = 'Missing price data';
                }
                if (!ratingError) {
                    ratingValue = totalProfitFull / totalHours;
                }
            } else {
                unitLabel = 'tokens/hr';
                ratingValue = (rewardValue.breakdown?.tokensReceived ?? 0) / totalHours;
            }

            const ratingLine = document.createElement('div');
            ratingLine.className = 'mwi-task-profit-rating';
            ratingLine.style.cssText = 'margin-top: 2px; font-size: 0.7rem;';

            if (ratingValue === null) {
                ratingLine.style.color = config.COLOR_WARNING;
                ratingLine.title = ratingError || '';
                ratingLine.textContent = `⚡ -- ⚠ ${unitLabel}`;
            } else {
                const isPartialRating = ratingMode === RATING_MODE_GOLD && profitIsPartial;
                if (isPartialRating) {
                    ratingLine.dataset.ratingPartial = 'true';
                } else {
                    ratingLine.dataset.ratingValue = `${ratingValue}`;
                }
                ratingLine.dataset.ratingMode = ratingMode;
                // The span the rate was computed over, so anything amortising a
                // cost against it uses the same basis the rate has
                ratingLine.dataset.ratingHours = `${totalHours}`;
                ratingLine.style.color = config.COLOR_ACCENT;
                ratingLine.textContent = `⚡ ${rewardMark(isPartialRating, ratingMode === RATING_MODE_GOLD && rewardValue.isEstimated)}${formatKMB(ratingValue)} ${unitLabel}`;
            }
            container.appendChild(ratingLine);

            this.updateEfficiencyGradientColors();
        }

        container.appendChild(breakdown);

        // Zone summary: show aggregate time to clear all tasks in this zone
        const zoneSummary =
            mode === 'zone' && simResult && zoneHrid ? this._zoneSummary(zoneHrid, simResult, simHours) : null;
        if (zoneSummary) {
            const { bottleneck, estimate } = zoneSummary;
            const summary = document.createElement('div');
            summary.style.cssText =
                'margin-top: 4px; font-size: 0.7rem; color: #aaddff; border-top: 1px solid #333; padding-top: 4px;';
            const zoneName = dataManager.getInitClientData()?.actionDetailMap?.[zoneHrid]?.name || 'Zone';
            const bottleneckLabel =
                bottleneck.bottleneckTaskCount > 1
                    ? `${bottleneck.bottleneckName} ×${bottleneck.bottleneckTaskCount}`
                    : bottleneck.bottleneckName;
            if (estimate) {
                // Name the monster that sets the quoted figure, which need not be the mean bottleneck
                const limiting = estimate.limiting;
                const limitingLabel =
                    limiting.taskCount > 1 ? `${limiting.name} ×${limiting.taskCount}` : limiting.name;
                summary.textContent = `${zoneName}: ~${formatKMB(estimate.fightsNeeded)} fights${formatPercentSuffix(estimate.percent)} | ${timeReadable(Math.round(estimate.hoursNeeded * 3600))} (bottleneck: ${limitingLabel})`;
                // The figure is for one tier; Go opens the zone at that tier and fills this count
                summary.title = `Simulated at ${tierNote ?? (estimateTierKnown ? `T${estimateTier}` : `T${estimateTier}, no recorded tier for this zone`)}. Go opens the zone at that tier and fills this fight count.`;
                const medianHint = createMedianHint(estimate);
                if (medianHint) summary.appendChild(medianHint);
            } else {
                summary.textContent = `${zoneName}: ??? (no kills for ${bottleneckLabel} in sim)`;
            }
            container.appendChild(summary);
        }
    }

    /**
     * The zone-wide summary a zone-mode card draws under its estimate, and the
     * fight count Go fills for it. One computation for both, so the count Go
     * types is the figure the card quotes.
     *
     * Every open Defeat task on the board whose monster can be killed in the
     * zone counts; duplicate tasks for one monster sum, since each kill
     * progresses only one task at a time. Null when fewer than two such tasks
     * are open (no summary is drawn then). `estimate` is null when the
     * bottleneck monster has no kills in the sim (the card says "???").
     * @param {string} zoneHrid
     * @param {Object} simResult
     * @param {number} simHours
     * @returns {{bottleneck: Object, estimate: (Object|null), thresholds: Array<Object>}|null}
     * @private
     */
    _zoneSummary(zoneHrid, simResult, simHours) {
        const taskListNode = document.querySelector(GAME.TASK_LIST);
        const allTaskInfos = taskListNode ? taskListNode.querySelectorAll(GAME.TASK_INFO) : [];

        // A task belongs to this summary when its monster can be killed in
        // the simmed zone (regular or boss spawn) — not by first-match
        // zone lookup, which can pick a different zone for shared monsters
        const zoneAct = dataManager.getInitClientData()?.actionDetailMap?.[zoneHrid];
        const zoneMonsterHrids = new Set(
            [
                ...(zoneAct?.combatZoneInfo?.fightInfo?.randomSpawnInfo?.spawns || []),
                ...(zoneAct?.combatZoneInfo?.fightInfo?.bossSpawns || []),
            ].map((s) => s.combatMonsterHrid)
        );

        const perMonster = new Map();
        let zoneTaskCount = 0;

        for (const node of allTaskInfos) {
            const td = this.parseTaskData(node);
            if (!td) continue;
            const m = td.description.match(/^Defeat\s*-\s*(.+)$/i);
            if (!m) continue;
            const mName = m[1].trim();
            const mHrid = dataManager.getMonsterHridFromName(mName);
            if (!mHrid || !zoneMonsterHrids.has(mHrid)) continue;

            const rem = Math.max((td.quantity ?? 0) - (td.currentProgress ?? 0), 0);
            // A finished task has nothing left to clear, the way the Task
            // Statistics zone rows count it (groupCombatTasksByZone)
            if (rem <= 0) continue;
            const entry = perMonster.get(mHrid) || { name: mName, remaining: 0, taskCount: 0 };
            entry.remaining += rem;
            entry.taskCount += 1;
            perMonster.set(mHrid, entry);
            zoneTaskCount++;
        }
        if (zoneTaskCount <= 1) return null;

        const monsterEntries = [...perMonster].map(([hrid, entry]) => ({ hrid, ...entry }));
        const bottleneck = computeZoneBottleneck(monsterEntries, simResult, simHours);
        if (!Number.isFinite(bottleneck.hoursNeeded)) return { bottleneck, estimate: null, thresholds: [] };
        const slotsPerFight = Number(zoneAct?.combatZoneInfo?.fightInfo?.randomSpawnInfo?.maxSpawnCount) || null;
        const isBoss = (hrid) => Boolean(dataManager.isBossMonster?.(hrid));
        const thresholds = zoneMonsterThresholds({
            entries: monsterEntries,
            simResult,
            simHours,
            slotsPerFight,
            isBoss,
        });

        // The quoted figure is a quantile of the fights needed, not the mean
        // (see task-zone-estimate-percentile.js)
        const estimate = zoneBottleneckEstimate({
            monsterEntries,
            simResult,
            simHours,
            slotsPerFight,
            isBoss,
            percent: getZoneEstimatePercent(),
        });
        return { bottleneck, estimate, thresholds };
    }

    /**
     * What Go needs to fill a zone-mode card's zone: the fights its summary quotes, plus the per-monster
     * means to pad from (see `paddedZoneFights`). Null when the card draws no such figure (solo mode, a
     * single open task in the zone, or no kills of the bottleneck in the sim).
     * @param {string} mode
     * @param {string} zoneHrid
     * @param {Object} simResult
     * @param {number} simHours
     * @returns {{fights: number, meanFights: number, thresholds: Array<Object>}|null}
     * @private
     */
    _zoneGoFigures(mode, zoneHrid, simResult, simHours) {
        if (mode !== 'zone' || !simResult || !zoneHrid) return null;
        const summary = this._zoneSummary(zoneHrid, simResult, simHours);
        const fights = summary?.estimate?.fightsNeeded;
        if (!Number.isFinite(fights) || !(fights > 0)) return null;
        return {
            fights: Math.ceil(fights),
            meanFights: summary.bottleneck.fightsNeeded,
            thresholds: summary.thresholds,
        };
    }

    /**
     * Display profit on task card
     * @param {Element} taskNode - Task card DOM element
     * @param {Object} profitData - Profit calculation result
     */
    displayTaskProfit(taskNode, profitData) {
        const actionNode = taskNode.querySelector(GAME.TASK_ACTION);
        if (!actionNode) return;

        // Create profit container
        const profitContainer = document.createElement('div');
        profitContainer.className = 'mwi-task-profit';
        profitContainer.style.cssText = `
            margin-top: 4px;
            font-size: 0.75rem;
        `;

        // Store task key for reroll detection
        if (profitData.taskInfo) {
            const taskKey = `${profitData.taskInfo.description}|${profitData.taskInfo.quantity}`;
            profitContainer.dataset.taskKey = taskKey;
            profitContainer.dataset.taskProgress = `${profitData.taskInfo.currentProgress ?? 0}`;
        }

        // Check for error state
        if (profitData.error) {
            profitContainer.innerHTML = `
                <div style="color: ${config.SCRIPT_COLOR_ALERT};">
                    Unable to calculate profit
                </div>
            `;
            actionNode.appendChild(profitContainer);
            return;
        }

        // Calculate time estimate for task completion
        const completionSeconds = calculateTaskCompletionSeconds(profitData);
        const timeEstimate = completionSeconds !== null ? timeReadable(completionSeconds) : '???';

        // Store machine-readable value for task sorter
        if (completionSeconds !== null) {
            profitContainer.dataset.completionSeconds = completionSeconds;
        }

        const showProfit = config.getSetting('taskProfitCalculator');
        const listeners = new Map();

        if (showProfit) {
            const profitLine = document.createElement('div');
            profitLine.dataset.toggle = 'profit';
            const profitLineColor = profitData.hasMissingPrices
                ? config.COLOR_ACCENT
                : profitData.totalProfit >= 0
                  ? '#4ade80'
                  : config.COLOR_LOSS;
            profitLine.style.cssText = `
                color: ${profitLineColor};
                cursor: pointer;
                user-select: none;
            `;
            const totalProfitLabel = profitData.hasMissingPrices
                ? '-- ⚠'
                : `${rewardMark(profitData.isPartial, profitData.isEstimated)}${formatKMB(Math.round(profitData.totalProfit))}${estimatedSaleMark(profitData)}`;
            profitLine.innerHTML = `💰 ${totalProfitLabel} | <span style="display: inline-block; margin-right: 0.25em;">⏱</span> ${timeEstimate} ▸`;

            const breakdownSection = document.createElement('div');
            breakdownSection.className = 'mwi-task-profit-breakdown';
            breakdownSection.style.cssText = `
                display: none;
                margin-top: 6px;
                padding: 8px;
                background: rgba(0, 0, 0, 0.2);
                border-radius: 4px;
                font-size: 0.7rem;
                color: #ddd;
            `;
            breakdownSection.innerHTML = this.buildBreakdownHTML(profitData);

            breakdownSection.querySelectorAll('.mwi-expandable-header').forEach((header) => {
                header.dataset.toggle = `section-${header.dataset.section}`;
                const listener = (e) => {
                    e.stopPropagation();
                    const section = header.getAttribute('data-section');
                    const detailSection = breakdownSection.querySelector(
                        `.mwi-expandable-section[data-section="${section}"]`
                    );
                    if (detailSection) {
                        const isHidden = detailSection.style.display === 'none';
                        detailSection.style.display = isHidden ? 'block' : 'none';
                        const currentText = header.textContent;
                        header.textContent = currentText.replace(isHidden ? '▸' : '▾', isHidden ? '▾' : '▸');
                    }
                };
                header.addEventListener('click', listener);
                listeners.set(header, listener);
            });

            const profitLineListener = (e) => {
                e.stopPropagation();
                const isHidden = breakdownSection.style.display === 'none';
                breakdownSection.style.display = isHidden ? 'block' : 'none';
                const updatedProfitLabel = profitData.hasMissingPrices
                    ? '-- ⚠'
                    : `${rewardMark(profitData.isPartial, profitData.isEstimated)}${formatKMB(Math.round(profitData.totalProfit))}${estimatedSaleMark(profitData)}`;
                profitLine.innerHTML = `💰 ${updatedProfitLabel} | <span style="display: inline-block; margin-right: 0.25em;">⏱</span> ${timeEstimate} ${isHidden ? '▾' : '▸'}`;
            };
            profitLine.addEventListener('click', profitLineListener);
            listeners.set(profitLine, profitLineListener);

            profitContainer.appendChild(profitLine);
            profitContainer.appendChild(breakdownSection);
        } else if (completionSeconds !== null) {
            const showSpeedBreakdown = config.getSetting('taskSpeedBreakdown');
            const speedTimeHTML = showSpeedBreakdown ? this.buildSpeedTimeHTML(profitData) : '';
            const hasSpeedBreakdown = !!speedTimeHTML;

            const timeLine = document.createElement('div');
            if (hasSpeedBreakdown) timeLine.dataset.toggle = 'time';
            timeLine.style.cssText = `color: ${config.COLOR_ACCENT};${hasSpeedBreakdown ? ' cursor: pointer; user-select: none;' : ''}`;
            timeLine.innerHTML = `<span style="display: inline-block; margin-right: 0.25em;">⏱</span> ${timeEstimate}${hasSpeedBreakdown ? ' ▸' : ''}`;

            if (hasSpeedBreakdown) {
                const speedSection = document.createElement('div');
                speedSection.style.cssText = `
                    display: none;
                    margin-top: 6px;
                    padding: 8px;
                    background: rgba(0, 0, 0, 0.2);
                    border-radius: 4px;
                    font-size: 0.7rem;
                    color: #ddd;
                `;
                speedSection.innerHTML = speedTimeHTML;

                const timeLineListener = () => {
                    const isHidden = speedSection.style.display === 'none';
                    speedSection.style.display = isHidden ? 'block' : 'none';
                    timeLine.innerHTML = `<span style="display: inline-block; margin-right: 0.25em;">⏱</span> ${timeEstimate} ${isHidden ? '▾' : '▸'}`;
                };
                timeLine.addEventListener('click', timeLineListener);
                listeners.set(timeLine, timeLineListener);

                profitContainer.appendChild(timeLine);
                profitContainer.appendChild(speedSection);
            } else {
                profitContainer.appendChild(timeLine);
            }
        }

        this.eventListeners.set(profitContainer, listeners);

        if (config.getSetting('taskMaterialsIndicator')) {
            const materialsBadge = buildMaterialsBadge(profitData);
            if (materialsBadge) {
                profitContainer.appendChild(materialsBadge);
            }
        }

        if (config.getSetting('taskEfficiencyRating')) {
            const ratingMode = getRatingMode();
            const ratingData = calculateTaskEfficiencyRating(profitData, ratingMode);
            const ratingLine = document.createElement('div');
            ratingLine.className = 'mwi-task-profit-rating';
            ratingLine.style.cssText = 'margin-top: 2px; font-size: 0.7rem;';

            if (!ratingData || ratingData.value === null) {
                const warningText = ratingData?.error ? ' ⚠' : '';
                ratingLine.style.color = config.COLOR_WARNING;
                if (ratingData?.error) ratingLine.title = ratingData.error;
                ratingLine.textContent = `⚡ --${warningText} ${ratingData?.unitLabel || ''}`.trim();
            } else {
                const ratingValue = formatKMB(ratingData.value);
                if (ratingData.isPartial) {
                    // Auto-reroll ranks only complete rates; this remains visible
                    // to the player as a floor, not a firm comparison value.
                    ratingLine.dataset.ratingPartial = 'true';
                } else {
                    ratingLine.dataset.ratingValue = `${ratingData.value}`;
                }
                ratingLine.dataset.ratingMode = ratingMode;
                if (ratingData.hours > 0) ratingLine.dataset.ratingHours = `${ratingData.hours}`;
                ratingLine.style.color = config.COLOR_ACCENT;
                const estimated =
                    ratingMode === RATING_MODE_GOLD ? estimatedSaleMark(profitData, profitData.taskInfo?.quantity) : '';
                ratingLine.textContent = `⚡ ${rewardMark(ratingData.isPartial, ratingMode === RATING_MODE_GOLD && profitData.isEstimated)}${ratingValue} ${ratingData.unitLabel}${estimated}`;
            }

            profitContainer.appendChild(ratingLine);
        }
        actionNode.appendChild(profitContainer);

        this.updateEfficiencyGradientColors();
    }

    /**
     * Update efficiency rating colors based on relative performance
     */
    updateEfficiencyGradientColors() {
        const ratingMode = getRatingMode();
        const ratingLines = Array.from(document.querySelectorAll('.mwi-task-profit-rating')).filter((line) => {
            return (
                line.dataset.ratingMode === ratingMode &&
                line.dataset.ratingValue &&
                line.dataset.ratingPartial !== 'true'
            );
        });

        if (ratingLines.length === 0) {
            return;
        }

        const ratingValues = ratingLines
            .map((line) => Number.parseFloat(line.dataset.ratingValue))
            .filter((value) => Number.isFinite(value));

        if (ratingValues.length === 0) {
            return;
        }

        if (!config.getSetting('taskEfficiencyGradient')) {
            ratingLines.forEach((line) => {
                const value = Number.parseFloat(line.dataset.ratingValue);
                line.style.color = value < 0 ? config.COLOR_LOSS : config.COLOR_ACCENT;
            });
            return;
        }

        if (ratingValues.length === 1) {
            ratingLines.forEach((line) => {
                const value = Number.parseFloat(line.dataset.ratingValue);
                line.style.color = value < 0 ? config.COLOR_LOSS : config.COLOR_ACCENT;
            });
            return;
        }

        const sortedValues = [...ratingValues].sort((a, b) => a - b);
        const lastIndex = sortedValues.length - 1;
        const percentileLookup = new Map();
        const resolvedPercentile = (value) => {
            if (percentileLookup.has(value)) {
                return percentileLookup.get(value);
            }

            const firstIndex = sortedValues.indexOf(value);
            const lastValueIndex = sortedValues.lastIndexOf(value);
            const averageRank = (firstIndex + lastValueIndex) / 2;
            const percentile = lastIndex > 0 ? averageRank / lastIndex : 1;
            percentileLookup.set(value, percentile);
            return percentile;
        };

        ratingLines.forEach((line) => {
            const value = Number.parseFloat(line.dataset.ratingValue);
            const percentile = resolvedPercentile(value);
            line.style.color = getRelativeEfficiencyGradientColor(
                percentile,
                0,
                1,
                config.COLOR_LOSS,
                config.COLOR_ACCENT,
                config.COLOR_ACCENT
            );
        });
    }

    /**
     * Build breakdown HTML
     * @param {Object} profitData - Profit calculation result
     * @returns {string} HTML string
     */
    buildBreakdownHTML(profitData) {
        const lines = [];
        const showTotals = !profitData.hasMissingPrices;
        const formatTotalValue = (value) => (showTotals ? formatKMB(value) : '-- ⚠');
        const formatPerActionValue = (value) => (showTotals ? formatKMB(Math.round(value)) : '-- ⚠');

        lines.push('<div style="font-weight: bold; margin-bottom: 4px;">Task Profit Breakdown</div>');
        lines.push('<div style="border-bottom: 1px solid #555; margin-bottom: 4px;"></div>');

        // Show warning if market data unavailable
        if (profitData.rewards.error) {
            lines.push(
                `<div style="color: ${config.SCRIPT_COLOR_ALERT}; margin-bottom: 6px; font-style: italic;">⚠ ${profitData.rewards.error} - Token values unavailable</div>`
            );
        }

        // Task Rewards section
        lines.push('<div style="margin-bottom: 4px; color: #aaa;">Task Rewards:</div>');
        lines.push(`<div style="margin-left: 10px;">Coins: ${formatKMB(profitData.rewards.coins)}</div>`);

        if (!profitData.rewards.error) {
            const tokenPartial = {
                isPartial: profitData.rewards.tokenRewardIsPartial,
                partialDrops: profitData.rewards.tokenPartialDrops,
                isEstimated: profitData.rewards.tokenRewardIsEstimated,
            };
            const giftPartial = {
                isPartial: profitData.rewards.giftRewardIsPartial,
                partialDrops: profitData.rewards.giftPartialDrops,
                isEstimated: profitData.rewards.giftRewardIsEstimated,
            };
            lines.push(
                `<div style="margin-left: 10px;">Task Tokens: ${formatTokenFigure(profitData.rewards.taskTokens, tokenPartial, formatKMB)}</div>`
            );
            lines.push(
                `<div style="margin-left: 20px; font-size: 0.65rem; color: #888;">(${profitData.rewards.breakdown.tokensReceived} tokens @ ${formatKMB(Math.round(profitData.rewards.breakdown.tokenValue))} each)</div>`
            );
            lines.push(
                `<div style="margin-left: 10px;">Purple's Gift: ${formatTokenFigure(profitData.rewards.purpleGift, giftPartial, formatKMB)}</div>`
            );
            lines.push(
                `<div style="margin-left: 20px; font-size: 0.65rem; color: #888;">(${formatKMB(Math.round(profitData.rewards.breakdown.giftPerTaskPoint))} per Task Point)</div>`
            );
        } else {
            lines.push(
                `<div style="margin-left: 10px; color: #888; font-style: italic;">Task Tokens: Unavailable</div>`
            );
            lines.push(
                `<div style="margin-left: 10px; color: #888; font-style: italic;">Purple's Gift: Unavailable</div>`
            );
        }
        // Action profit section
        lines.push('<div style="margin-top: 6px; margin-bottom: 4px; color: #aaa;">Action Profit:</div>');

        if (profitData.type === 'gathering') {
            // Gathering Value (expandable)
            lines.push(
                `<div class="mwi-expandable-header" data-section="gathering" style="margin-left: 10px; cursor: pointer; user-select: none;">Gathering Value: ${formatTotalValue(profitData.action.totalValue)} ▸</div>`
            );
            lines.push(
                `<div class="mwi-expandable-section" data-section="gathering" style="display: none; margin-left: 20px; font-size: 0.65rem; color: #888; margin-top: 2px;">`
            );

            if (profitData.action.details) {
                const details = profitData.action.details;
                const quantity = profitData.action.breakdown.quantity;
                const actionsPerHour = details.actionsPerHour;

                // Primary output (base + gourmet + processing)
                if (details.baseOutputs && details.baseOutputs.length > 0) {
                    const baseRevenueTotal = details.baseOutputs.reduce((sum, output) => {
                        const revenuePerAction = output.revenuePerAction ?? output.revenuePerHour / actionsPerHour;
                        return sum + revenuePerAction * quantity;
                    }, 0);
                    const gourmetRevenueTotal = (details.gourmetRevenueBonusPerAction || 0) * quantity;
                    const processingRevenueTotal = (details.processingRevenueBonusPerAction || 0) * quantity;
                    const primaryOutputTotal = baseRevenueTotal + gourmetRevenueTotal + processingRevenueTotal;
                    lines.push(
                        `<div style="margin-top: 2px; color: #aaa;">Primary Outputs: ${formatTotalValue(Math.round(primaryOutputTotal))}</div>`
                    );
                    for (const output of details.baseOutputs) {
                        const itemsPerAction = output.itemsPerAction ?? output.itemsPerHour / actionsPerHour;
                        const revenuePerAction = output.revenuePerAction ?? output.revenuePerHour / actionsPerHour;
                        const itemsForTask = itemsPerAction * quantity;
                        const revenueForTask = revenuePerAction * quantity;
                        const dropRateText =
                            output.dropRate < 1.0 ? ` (${formatPercentage(output.dropRate, 1)} drop)` : '';
                        const missingPriceNote = output.missingPrice ? ' ⚠' : '';
                        lines.push(
                            `<div>• ${output.name} (Base): ${itemsForTask.toFixed(1)} items @ ${formatKMB(Math.round(output.priceEach))}${missingPriceNote} = ${formatKMB(Math.round(revenueForTask))}${dropRateText}</div>`
                        );
                    }
                }

                if (details.gourmetBonuses && details.gourmetBonuses.length > 0) {
                    for (const output of details.gourmetBonuses) {
                        const itemsPerAction = output.itemsPerAction ?? output.itemsPerHour / actionsPerHour;
                        const revenuePerAction = output.revenuePerAction ?? output.revenuePerHour / actionsPerHour;
                        const itemsForTask = itemsPerAction * quantity;
                        const revenueForTask = revenuePerAction * quantity;
                        const missingPriceNote = output.missingPrice ? ' ⚠' : '';
                        lines.push(
                            `<div>• ${output.name} (Gourmet ${formatPercentage(details.gourmetBonus || 0, 1)}): ${itemsForTask.toFixed(1)} items @ ${formatKMB(Math.round(output.priceEach))}${missingPriceNote} = ${formatKMB(Math.round(revenueForTask))}</div>`
                        );
                    }
                }

                if (details.processingConversions && details.processingConversions.length > 0) {
                    const processingBonusTotal = (details.processingRevenueBonusPerAction || 0) * quantity;
                    const processingLabel = `${processingBonusTotal >= 0 ? '+' : '-'}${formatKMB(Math.abs(Math.round(processingBonusTotal)))}`;
                    lines.push(
                        `<div>• Processing (${formatPercentage(details.processingBonus || 0, 1)} proc): Net ${processingLabel}</div>`
                    );

                    for (const conversion of details.processingConversions) {
                        const conversionsPerAction =
                            conversion.conversionsPerAction ?? conversion.conversionsPerHour / actionsPerHour;
                        const rawConsumedPerAction =
                            conversion.rawConsumedPerAction ?? conversion.rawConsumedPerHour / actionsPerHour;
                        const totalConsumed = rawConsumedPerAction * quantity;
                        const totalProduced = conversionsPerAction * quantity;
                        const consumedRevenue = totalConsumed * conversion.rawPriceEach;
                        const producedRevenue = totalProduced * conversion.processedPriceEach;
                        const missingPriceNote = conversion.missingPrice ? ' ⚠' : '';
                        lines.push(
                            `<div style="margin-left: 10px;">• ${conversion.rawItem} consumed: -${totalConsumed.toFixed(1)} items @ ${formatKMB(Math.round(conversion.rawPriceEach))}${missingPriceNote} = -${formatKMB(Math.round(consumedRevenue))}</div>`
                        );
                        lines.push(
                            `<div style="margin-left: 10px;">• ${conversion.processedItem} produced: ${totalProduced.toFixed(1)} items @ ${formatKMB(Math.round(conversion.processedPriceEach))}${missingPriceNote} = ${formatKMB(Math.round(producedRevenue))}</div>`
                        );
                    }
                }

                // Bonus Revenue (essence and rare finds)
                if (
                    details.bonusRevenue &&
                    details.bonusRevenue.bonusDrops &&
                    details.bonusRevenue.bonusDrops.length > 0
                ) {
                    const bonusRevenue = details.bonusRevenue;
                    const essenceDrops = bonusRevenue.bonusDrops.filter((d) => d.type === 'essence');
                    const rareFindDrops = bonusRevenue.bonusDrops.filter((d) => d.type === 'rare_find');

                    if (essenceDrops.length > 0) {
                        const totalEssenceRevenue = essenceDrops.reduce(
                            (sum, drop) => sum + (drop.revenuePerAction || 0) * quantity,
                            0
                        );
                        lines.push(
                            `<div style="margin-top: 4px; color: #aaa;">Essence Drops: ${formatTotalValue(Math.round(totalEssenceRevenue))}</div>`
                        );
                        for (const drop of essenceDrops) {
                            const dropsForTask = (drop.dropsPerAction || 0) * quantity;
                            const revenueForTask = (drop.revenuePerAction || 0) * quantity;
                            const missingPriceNote = drop.missingPrice ? ' ⚠' : '';
                            lines.push(
                                `<div>• ${drop.itemName}: ${dropsForTask.toFixed(2)} drops @ ${formatKMB(Math.round(drop.priceEach))}${missingPriceNote} = ${formatKMB(Math.round(revenueForTask))}</div>`
                            );
                        }
                    }

                    if (rareFindDrops.length > 0) {
                        const totalRareRevenue = rareFindDrops.reduce(
                            (sum, drop) => sum + (drop.revenuePerAction || 0) * quantity,
                            0
                        );
                        lines.push(
                            `<div style="margin-top: 4px; color: #aaa;">Rare Finds: ${formatTotalValue(Math.round(totalRareRevenue))}</div>`
                        );
                        for (const drop of rareFindDrops) {
                            const dropsForTask = (drop.dropsPerAction || 0) * quantity;
                            const revenueForTask = (drop.revenuePerAction || 0) * quantity;
                            const missingPriceNote = drop.missingPrice ? ' ⚠' : '';
                            lines.push(
                                `<div>• ${drop.itemName}: ${dropsForTask.toFixed(2)} drops @ ${formatKMB(Math.round(drop.priceEach))}${missingPriceNote} = ${formatKMB(Math.round(revenueForTask))}</div>`
                            );
                        }
                    }
                }
            }

            lines.push(`</div>`);
            lines.push(
                `<div style="margin-left: 20px; font-size: 0.65rem; color: #888;">(${profitData.action.breakdown.quantity}× @ ${formatPerActionValue(profitData.action.breakdown.perAction)} each)</div>`
            );
        } else if (profitData.type === 'production') {
            const details = profitData.action.details;
            const bonusDrops = details?.bonusRevenue?.bonusDrops || [];
            const netProductionValue = profitData.action.totalProfit;

            // Net Production (expandable)
            lines.push(
                `<div class="mwi-expandable-header" data-section="production" style="margin-left: 10px; cursor: pointer; user-select: none;">Net Production: ${formatTotalValue(netProductionValue)}${estimatedSaleMark(profitData)} ▸</div>`
            );
            lines.push(
                `<div class="mwi-expandable-section" data-section="production" style="display: none; margin-left: 20px; font-size: 0.65rem; color: #888; margin-top: 2px;">`
            );

            if (details) {
                const outputAmount = details.outputAmount || 1;
                const totalItems = outputAmount * profitData.action.breakdown.quantity;
                const outputPriceNote = details.outputPriceMissing ? ' ⚠' : '';
                const baseRevenueTotal = totalItems * details.priceEach;
                const gourmetRevenueTotal = details.gourmetBonus
                    ? outputAmount * details.gourmetBonus * profitData.action.breakdown.quantity * details.priceEach
                    : 0;
                const primaryOutputTotal = baseRevenueTotal + gourmetRevenueTotal;

                lines.push(
                    `<div style="margin-top: 2px; color: #aaa;">Primary Outputs: ${formatTotalValue(Math.round(primaryOutputTotal))}</div>`
                );

                lines.push(
                    `<div>• ${details.itemName} (Base): ${totalItems.toFixed(1)} items @ ${formatKMB(details.priceEach)}${outputPriceNote} = ${formatKMB(Math.round(totalItems * details.priceEach))}</div>`
                );

                if (details.gourmetBonus > 0) {
                    const bonusItems = outputAmount * details.gourmetBonus * profitData.action.breakdown.quantity;
                    lines.push(
                        `<div>• ${details.itemName} (Gourmet +${formatPercentage(details.gourmetBonus, 1)}): ${bonusItems.toFixed(1)} items @ ${formatKMB(details.priceEach)}${outputPriceNote} = ${formatKMB(Math.round(bonusItems * details.priceEach))}</div>`
                    );
                }
            }

            if (bonusDrops.length > 0) {
                const essenceDrops = bonusDrops.filter((d) => d.type === 'essence');
                const rareFindDrops = bonusDrops.filter((d) => d.type === 'rare_find');

                if (essenceDrops.length > 0) {
                    const totalEssenceRevenue = essenceDrops.reduce(
                        (sum, drop) => sum + (drop.revenuePerAction || 0) * profitData.action.breakdown.quantity,
                        0
                    );
                    lines.push(
                        `<div style="margin-top: 4px; color: #aaa;">Essence Drops: ${formatTotalValue(Math.round(totalEssenceRevenue))}</div>`
                    );
                    for (const drop of essenceDrops) {
                        const dropsForTask = (drop.dropsPerAction || 0) * profitData.action.breakdown.quantity;
                        const revenueForTask = (drop.revenuePerAction || 0) * profitData.action.breakdown.quantity;
                        const missingPriceNote = drop.missingPrice ? ' ⚠' : '';
                        lines.push(
                            `<div>• ${drop.itemName}: ${dropsForTask.toFixed(2)} drops @ ${formatKMB(Math.round(drop.priceEach))}${missingPriceNote} = ${formatKMB(Math.round(revenueForTask))}</div>`
                        );
                    }
                }

                if (rareFindDrops.length > 0) {
                    const totalRareRevenue = rareFindDrops.reduce(
                        (sum, drop) => sum + (drop.revenuePerAction || 0) * profitData.action.breakdown.quantity,
                        0
                    );
                    lines.push(
                        `<div style="margin-top: 4px; color: #aaa;">Rare Finds: ${formatTotalValue(Math.round(totalRareRevenue))}</div>`
                    );
                    for (const drop of rareFindDrops) {
                        const dropsForTask = (drop.dropsPerAction || 0) * profitData.action.breakdown.quantity;
                        const revenueForTask = (drop.revenuePerAction || 0) * profitData.action.breakdown.quantity;
                        const missingPriceNote = drop.missingPrice ? ' ⚠' : '';
                        lines.push(
                            `<div>• ${drop.itemName}: ${dropsForTask.toFixed(2)} drops @ ${formatKMB(Math.round(drop.priceEach))}${missingPriceNote} = ${formatKMB(Math.round(revenueForTask))}</div>`
                        );
                    }
                }
            }

            if (details?.materialCosts) {
                const actionsNeeded = profitData.action.breakdown.quantity;
                // The calculator's own hours, so the itemized drinks sum to the total's drink cost
                // (details.actionsPerHour is the base rate, without the task speed bonus)
                const hoursNeeded = profitData.action.hoursNeeded || 0;
                lines.push(
                    `<div style="margin-top: 4px; color: #aaa;">Material Costs: ${formatTotalValue(profitData.action.breakdown.materialCost)}</div>`
                );

                for (const mat of details.materialCosts) {
                    const totalAmount = mat.amount * actionsNeeded;
                    const totalCost = mat.totalCost * actionsNeeded;
                    // The action panel's "≈" for a material no order quotes
                    const missingPriceNote = mat.missingPrice
                        ? ' ⚠'
                        : mat.estimatedPrice
                          ? '<sup title="Estimated — no live listing" style="cursor: help;">≈</sup>'
                          : '';
                    lines.push(
                        `<div>• ${mat.itemName}: ${totalAmount.toFixed(1)} @ ${formatKMB(Math.round(mat.askPrice))}${missingPriceNote} = ${formatKMB(Math.round(totalCost))}</div>`
                    );
                }

                if (details.teaCosts && details.teaCosts.length > 0) {
                    for (const tea of details.teaCosts) {
                        const drinksNeeded = tea.drinksPerHour * hoursNeeded;
                        const totalCost = tea.totalCost * hoursNeeded;
                        const missingPriceNote = tea.missingPrice ? ' ⚠' : '';
                        lines.push(
                            `<div>• ${tea.itemName}: ${drinksNeeded.toFixed(1)} drinks @ ${formatKMB(Math.round(tea.pricePerDrink))}${missingPriceNote} = ${formatKMB(Math.round(totalCost))}</div>`
                        );
                    }
                }
            }

            lines.push(`</div>`);

            // Net Production now shown in header
            lines.push(
                `<div style="margin-left: 20px; font-size: 0.65rem; color: #888;">(${profitData.action.breakdown.quantity}× @ ${formatPerActionValue(profitData.action.breakdown.perAction)} each)</div>`
            );
        }

        // Action Speed & Time (expandable)
        if (config.getSetting('taskSpeedBreakdown')) {
            const speedTimeHTML = this.buildSpeedTimeHTML(profitData);
            if (speedTimeHTML) {
                lines.push(
                    `<div class="mwi-expandable-header" data-section="speedtime" style="margin-top: 6px; cursor: pointer; user-select: none; color: #aaa;">Action Speed & Time ▸</div>`
                );
                lines.push(
                    `<div class="mwi-expandable-section" data-section="speedtime" style="display: none; margin-left: 10px; font-size: 0.65rem; color: #888; margin-top: 2px;">`
                );
                lines.push(speedTimeHTML);
                lines.push('</div>');
            }
        }

        // Total
        lines.push('<div style="border-top: 1px solid #555; margin-top: 6px; padding-top: 4px;"></div>');
        const totalProfitColor = profitData.hasMissingPrices
            ? config.COLOR_ACCENT
            : profitData.totalProfit >= 0
              ? '#4ade80'
              : config.COLOR_LOSS;
        const totalProfitLabel = profitData.hasMissingPrices
            ? '-- ⚠'
            : `${rewardMark(profitData.isPartial, profitData.isEstimated)}${formatKMB(profitData.totalProfit)}${estimatedSaleMark(profitData)}`;
        lines.push(
            `<div style="font-weight: bold; color: ${totalProfitColor};">Total Profit: ${totalProfitLabel}</div>`
        );

        // Secondary figure: what the task is worth over spending the same hours
        // on the best alternative the player has priced. Clearly labelled and
        // kept below the gross total, which stays the headline.
        if (profitData.marginalProfit !== null && profitData.marginalProfit !== undefined) {
            const marginalColor = profitData.marginalProfit >= 0 ? '#4ade80' : config.COLOR_LOSS;
            const altPerHour = formatKMB(Math.round(profitData.bestAlternativePerHour || 0));
            lines.push(
                `<div style="color: ${marginalColor};" title="Total profit minus what the best alternative action you have priced (${altPerHour}/hr) would have earned over the same time">` +
                    `Marginal (vs best alternative): ${rewardMark(false, profitData.isEstimated)}${formatTotalValue(profitData.marginalProfit)}${estimatedSaleMark(profitData)}</div>`
            );
            lines.push(
                `<div style="color: #888; margin-left: 10px;">Opportunity cost: -${formatKMB(Math.round(profitData.opportunityCost || 0))} @ ${altPerHour}/hr</div>`
            );
        }

        return lines.join('');
    }

    /**
     * Build speed, efficiency, and timing breakdown HTML for the expandable section
     * @param {Object} profitData - Profit calculation result
     * @returns {string} HTML string or empty string if unavailable
     */
    buildSpeedTimeHTML(profitData) {
        const actionHrid = profitData.taskInfo?.actionHrid;
        if (!actionHrid) return '';

        const gameData = dataManager.getInitClientData();
        const actionDetails = gameData?.actionDetailMap?.[actionHrid];
        if (!actionDetails) return '';

        const skills = dataManager.getSkills();
        const equipment = dataManager.getEquipment();
        const itemDetailMap = gameData.itemDetailMap || {};

        const stats = calculateActionStats(actionDetails, {
            skills,
            equipment,
            itemDetailMap,
            actionHrid: null,
            includeCommunityBuff: true,
            includeBreakdown: true,
        });
        if (!stats) return '';

        const { actionTime: timeAfterEquip, totalEfficiency, efficiencyBreakdown: eb } = stats;
        const baseTime = actionDetails.baseTimeCost / 1e9;
        const speedBonus = parseEquipmentSpeedBonuses(equipment, actionDetails.type, itemDetailMap);
        const personalSpeedBonus = dataManager.getPersonalBuffFlatBoost(actionDetails.type, '/buff_types/action_speed');
        const displayTimeAfterEquip = Math.max(MIN_ACTION_TIME_SECONDS, timeAfterEquip);

        const isTaskAction = dataManager.isTaskAction(actionHrid);
        const taskSpeedBonus = isTaskAction ? dataManager.getTaskSpeedBonus() : 0;
        const finalActionTime =
            taskSpeedBonus > 0
                ? Math.max(MIN_ACTION_TIME_SECONDS, timeAfterEquip / (1 + taskSpeedBonus / 100))
                : displayTimeAfterEquip;

        const efficiencyMultiplier = 1 + totalEfficiency / 100;
        const actionsPerHour = calculateActionsPerHour(finalActionTime);
        const effectiveAPH = actionsPerHour * efficiencyMultiplier;

        const totalQuantity = profitData.taskInfo?.quantity || 0;
        const currentProgress = profitData.taskInfo?.currentProgress || 0;
        const remaining = Math.max(totalQuantity - currentProgress, 0);
        const baseActionsNeeded = remaining > 0 ? Math.ceil(remaining / efficiencyMultiplier) : 0;
        const completionSeconds = baseActionsNeeded * finalActionTime;

        const lines = [];

        // Speed
        lines.push(`<div>Base: ${baseTime.toFixed(2)}s → ${displayTimeAfterEquip.toFixed(2)}s</div>`);
        if (speedBonus + personalSpeedBonus > 0) {
            lines.push(
                `<div>Speed: +${formatPercentage(speedBonus + personalSpeedBonus, 1)} | ${calculateActionsPerHour(timeAfterEquip).toFixed(0)}/hr</div>`
            );
        } else {
            lines.push(`<div>${calculateActionsPerHour(timeAfterEquip).toFixed(0)}/hr</div>`);
        }

        const allSpeedBonuses = debugEquipmentSpeedBonuses(equipment, itemDetailMap);
        const skillName = actionDetails.type.replace('/action_types/', '');
        const skillSpecificSpeed = skillName + 'Speed';
        const relevantSpeeds = allSpeedBonuses.filter(
            (item) => item.speedType === skillSpecificSpeed || item.speedType === 'skillingSpeed'
        );
        for (const item of relevantSpeeds) {
            const enhText = item.enhancementLevel > 0 ? ` +${item.enhancementLevel}` : '';
            lines.push(
                `<div style="margin-left: 10px;">- ${item.itemName}${enhText}: +${formatPercentage(item.scaledBonus, 1)}</div>`
            );
        }
        if (personalSpeedBonus > 0) {
            lines.push(
                `<div style="margin-left: 10px;">- Scroll of Action Speed: +${formatPercentage(personalSpeedBonus, 1)}</div>`
            );
        }

        // Task Speed
        if (isTaskAction && taskSpeedBonus > 0) {
            lines.push(
                `<div style="margin-top: 4px; font-weight: 500; color: #ccc;">Task Speed (multiplicative): +${taskSpeedBonus.toFixed(2)}%</div>`
            );
            lines.push(
                `<div>${displayTimeAfterEquip.toFixed(2)}s → ${finalActionTime.toFixed(2)}s | ${actionsPerHour.toFixed(0)}/hr</div>`
            );
            const trinketSlot = equipment.get('/item_locations/trinket');
            if (trinketSlot?.itemHrid) {
                const badgeDetails = itemDetailMap[trinketSlot.itemHrid];
                if (badgeDetails) {
                    const enhText = trinketSlot.enhancementLevel > 0 ? ` +${trinketSlot.enhancementLevel}` : '';
                    const { base: baseTaskSpeed, enhancement: enhTotal } = dataManager.getTaskSpeedParts(
                        badgeDetails,
                        trinketSlot.enhancementLevel || 0
                    );
                    const detailText =
                        enhTotal > 0 ? ` (${(baseTaskSpeed * 100).toFixed(2)}% + ${(enhTotal * 100).toFixed(2)}%)` : '';
                    lines.push(
                        `<div style="margin-left: 10px;">- ${badgeDetails.name}${enhText}: +${taskSpeedBonus.toFixed(2)}%${detailText}</div>`
                    );
                }
            }
        }

        // Efficiency
        lines.push(
            `<div style="margin-top: 4px; font-weight: 500; color: #ccc;">Efficiency: +${totalEfficiency.toFixed(2)}% → Output: ×${efficiencyMultiplier.toFixed(2)} (${Math.round(effectiveAPH)}/hr)</div>`
        );
        if (eb.levelEfficiency > 0 || eb.actionLevelBreakdown?.length > 0) {
            lines.push(`<div style="margin-left: 10px;">- Level: +${eb.levelEfficiency.toFixed(2)}%</div>`);
            const rawLevelDelta = eb.skillLevel - eb.baseRequirement;
            lines.push(
                `<div style="margin-left: 20px;">- Raw level delta: +${rawLevelDelta.toFixed(2)}% (${eb.skillLevel} - ${eb.baseRequirement} base requirement)</div>`
            );
            if (eb.actionLevelBreakdown?.length > 0) {
                for (const tea of eb.actionLevelBreakdown) {
                    lines.push(
                        `<div style="margin-left: 20px;">- ${tea.name} impact: ${(-tea.baseActionLevel).toFixed(2)}% (raises requirement)</div>`
                    );
                    if (tea.dcContribution > 0) {
                        lines.push(
                            `<div style="margin-left: 30px;">- Drink Concentration: ${(-tea.dcContribution).toFixed(2)}%</div>`
                        );
                    }
                }
            }
        }
        if (eb.houseEfficiency > 0) {
            const roomHrid = HOUSE_ROOM_MAP[actionDetails.type];
            let roomLabel = 'Unknown Room';
            if (roomHrid) {
                const room = dataManager.getHouseRooms().get(roomHrid);
                const roomName = roomHrid
                    .split('/')
                    .pop()
                    .split('_')
                    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
                    .join(' ');
                roomLabel = `${roomName} level ${room?.level || 0}`;
            }
            lines.push(
                `<div style="margin-left: 10px;">- House: +${eb.houseEfficiency.toFixed(2)}% (${roomLabel})</div>`
            );
        }
        if (eb.equipmentEfficiency > 0) {
            lines.push(`<div style="margin-left: 10px;">- Equipment: +${eb.equipmentEfficiency.toFixed(2)}%</div>`);
        }
        if (eb.achievementEfficiency > 0) {
            lines.push(`<div style="margin-left: 10px;">- Achievement: +${eb.achievementEfficiency.toFixed(2)}%</div>`);
        }
        if (eb.teaBreakdown?.length > 0) {
            for (const tea of eb.teaBreakdown) {
                lines.push(`<div style="margin-left: 10px;">- ${tea.name}: +${tea.baseEfficiency.toFixed(2)}%</div>`);
                if (tea.dcContribution > 0) {
                    lines.push(
                        `<div style="margin-left: 20px;">- Drink Concentration: +${tea.dcContribution.toFixed(2)}%</div>`
                    );
                }
            }
        }
        if (eb.communityEfficiency > 0) {
            const communityBuffLevel = dataManager.getCommunityBuffLevel('/community_buff_types/production_efficiency');
            lines.push(
                `<div style="margin-left: 10px;">- Community: +${eb.communityEfficiency.toFixed(2)}% (Production Efficiency T${communityBuffLevel})</div>`
            );
        }
        if (eb.personalEfficiency > 0) {
            lines.push(`<div style="margin-left: 10px;">- Scroll: +${eb.personalEfficiency.toFixed(2)}%</div>`);
        }

        // Total time
        lines.push(
            `<div style="margin-top: 4px; font-weight: 500; color: ${config.COLOR_INFO};">Total time: ${timeReadable(completionSeconds)}</div>`
        );

        return lines.join('');
    }

    /**
     * Display error state when profit calculation fails
     * @param {Element} taskNode - Task card DOM element
     * @param {string} message - Error message to display
     */
    displayErrorState(taskNode, message) {
        const actionNode = taskNode.querySelector(GAME.TASK_ACTION);
        if (!actionNode) return;

        // Create error container
        const errorContainer = document.createElement('div');
        errorContainer.className = 'mwi-task-profit mwi-task-profit-error';
        errorContainer.style.cssText = `
            margin-top: 4px;
            font-size: 0.75rem;
            color: ${config.SCRIPT_COLOR_ALERT};
            font-style: italic;
        `;
        errorContainer.textContent = `⚠ ${message}`;

        actionNode.appendChild(errorContainer);
    }

    /**
     * Display loading state while waiting for market data
     * @param {Element} taskNode - Task card DOM element
     * @param {Object} taskData - Task data for reroll detection
     */
    displayLoadingState(taskNode, taskData) {
        const actionNode = taskNode.querySelector(GAME.TASK_ACTION);
        if (!actionNode) return;

        // Create loading container
        const loadingContainer = document.createElement('div');
        loadingContainer.className = 'mwi-task-profit mwi-task-profit-loading';
        loadingContainer.style.cssText = `
            margin-top: 4px;
            font-size: 0.75rem;
            color: #888;
            font-style: italic;
        `;
        loadingContainer.textContent = '⏳ Loading market data...';

        // Store task key for reroll detection
        const taskKey = `${taskData.description}|${taskData.quantity}`;
        loadingContainer.dataset.taskKey = taskKey;

        actionNode.appendChild(loadingContainer);
    }

    /**
     * Update queued/active indicators on all task cards
     * Compares task action HRIDs against the player's action queue
     */
    updateQueuedIndicators() {
        // Guard against stray timeouts firing after disable()
        if (!this.isInitialized) return;

        if (!config.getSetting('taskQueuedIndicator')) {
            document.querySelectorAll('.mwi-task-queued-indicator').forEach((el) => el.remove());
            return;
        }

        const taskListNode = document.querySelector(GAME.TASK_LIST);
        if (!taskListNode) return;

        // Build a Set of actionHrids in the queue, and track which is first (active)
        const currentActions = dataManager.getCurrentActions();
        const queuedActionHrids = new Set(currentActions.map((a) => a.actionHrid));
        // queue[0] is insertion order, not the action running; a repeating action
        // requeued to the front of the array is exactly what it mistook for active
        const activeActionHrid = runningAction(currentActions)?.actionHrid ?? null;

        // Get React fiber root for quest extraction
        const rootEl = document.getElementById('root');
        const rootFiber = rootEl?._reactRootContainer?.current || rootEl?._reactRootContainer?._internalRoot?.current;

        const taskCards = taskListNode.querySelectorAll(GAME.TASK_CARD);
        for (const taskCard of taskCards) {
            this._updateQueuedIndicatorForCard(taskCard, rootFiber, queuedActionHrids, activeActionHrid);
        }
    }

    /**
     * Update queued indicator for a single task card
     * @param {HTMLElement} taskCard - Task card DOM element
     * @param {Object|null} rootFiber - React fiber root
     * @param {Set<string>} queuedActionHrids - Set of action HRIDs in the queue
     * @param {string|null} activeActionHrid - The first (active) action HRID
     */
    _updateQueuedIndicatorForCard(taskCard, rootFiber, queuedActionHrids, activeActionHrid) {
        // Mid-flow the chooser has replaced the Go button the quest is read
        // from, so this pass would decide the card has no quest and strip the
        // badge out of the card the player is part-way through using. Booked to
        // run again once the chooser closes, since it can stay open for as long
        // as the player keeps rerolling.
        if (isCardInConfirmState(taskCard)) {
            armConfirmSettleWatch();
            return;
        }

        const existingIndicator = taskCard.querySelector('.mwi-task-queued-indicator');

        // Extract quest data from React fiber tree
        const quest = this._getQuestFromFiber(taskCard, rootFiber);
        if (!quest) {
            if (existingIndicator) existingIndicator.remove();
            return;
        }

        // Determine the actionHrid to match against the queue
        let matchActionHrid = quest.actionHrid || null;

        // For combat tasks, resolve monsterHrid to zone actionHrid
        if (!matchActionHrid && quest.monsterHrid) {
            matchActionHrid = dataManager.getCombatZoneForMonster(quest.monsterHrid);
        }

        if (!matchActionHrid || !queuedActionHrids.has(matchActionHrid)) {
            // Not in queue — remove indicator if present
            if (existingIndicator) existingIndicator.remove();
            return;
        }

        // Determine if active (first in queue) or queued
        const isActive = matchActionHrid === activeActionHrid;
        const label = isActive ? '▶ Active' : '⏸ Queued';
        const color = isActive ? config.COLOR_ACCENT : config.COLOR_TEXT_SECONDARY;

        if (existingIndicator) {
            // Update existing indicator's inner badge
            const badge = existingIndicator.querySelector('.mwi-task-queued-badge') || existingIndicator;
            badge.textContent = label;
            badge.style.color = color;
            return;
        }

        // Create wrapper for centering
        const wrapper = document.createElement('div');
        wrapper.className = 'mwi-task-queued-indicator';
        wrapper.style.cssText = `
            display: flex;
            justify-content: center;
            margin-top: 4px;
        `;

        // Create the label badge (shrink-to-fit)
        const badge = document.createElement('span');
        badge.className = 'mwi-task-queued-badge';
        badge.style.cssText = `
            font-size: 0.85rem;
            padding: 2px 8px;
            border-radius: 3px;
            background: rgba(0, 0, 0, 0.3);
        `;
        badge.style.color = color;
        badge.textContent = label;
        wrapper.appendChild(badge);

        // Insert after reroll cost display if present, otherwise as first child of content
        const taskContent = taskCard.querySelector(GAME.TASK_CONTENT);
        if (taskContent) {
            const rerollDisplay = taskCard.querySelector(TOOLASHA.REROLL_COST_DISPLAY);
            if (rerollDisplay && rerollDisplay.nextSibling) {
                taskContent.insertBefore(wrapper, rerollDisplay.nextSibling);
            } else if (rerollDisplay) {
                taskContent.appendChild(wrapper);
            } else {
                taskContent.insertBefore(wrapper, taskContent.firstChild);
            }
        }
    }

    /**
     * Extract quest data from a task card's React fiber tree
     * @param {HTMLElement} taskCard - Task card DOM element
     * @param {Object|null} rootFiber - React fiber root
     * @returns {Object|null} Quest object or null
     */
    _getQuestFromFiber(taskCard, rootFiber) {
        if (!rootFiber) return null;

        const goBtn = taskCard.querySelector(GAME.TASK_GO_BUTTON);
        if (!goBtn) return null;

        function walk(fiber, target) {
            if (!fiber) return null;
            if (fiber.stateNode === target) return fiber;
            return walk(fiber.child, target) || walk(fiber.sibling, target);
        }

        const btnFiber = walk(rootFiber, goBtn);
        if (!btnFiber) return null;

        let f = btnFiber.return;
        while (f) {
            if (f.memoizedProps?.characterQuest && f.memoizedProps?.rerollRandomTaskHandler) {
                return f.memoizedProps.characterQuest;
            }
            f = f.return;
        }
        return null;
    }

    /**
     * Refresh colors on existing task profit displays
     */
    refresh() {
        // Update all profit line colors
        const profitLines = document.querySelectorAll('.mwi-task-profit > div:first-child');
        profitLines.forEach((line) => {
            line.style.color = config.COLOR_ACCENT;
        });

        // Update all total profit colors in breakdowns
        const totalProfits = document.querySelectorAll('.mwi-task-profit-breakdown > div:last-child');
        totalProfits.forEach((total) => {
            total.style.color = config.COLOR_ACCENT;
        });
    }

    /**
     * Disable the feature
     */
    disable() {
        try {
            // Invalidate any addProfitToTask() call still suspended on a market-init or
            // calculateTaskProfit() await; it checks this after every await and bails instead of
            // appending a new .mwi-task-profit once every setting is off.
            this._renderGeneration++;
            this._combatEstimateRequests = new WeakMap();
            this._retierQueue = [];
            // Cancel pending timeouts so they cannot recreate UI after disable
            this.timerRegistry.clearAll();
            this._cardRefreshTimer = null;
            // Sim results belong to the character and the gear that were current;
            // nothing about them survives being switched off
            this._zoneSimCache.clear();

            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];

            if (this.retryHandler) {
                dataManager.off('character_initialized', this.retryHandler);
                this.retryHandler = null;
            }

            if (this.marketDataRetryHandler) {
                dataManager.off('expected_value_initialized', this.marketDataRetryHandler);
                this.marketDataRetryHandler = null;
            }

            // Clear pending tasks
            this.pendingTaskNodes.clear();

            for (const detach of this._estimateLayouts.values()) detach();
            this._estimateLayouts.clear();

            // Clean up event listeners before removing profit displays
            document.querySelectorAll(TOOLASHA.TASK_PROFIT).forEach((el) => {
                const listeners = this.eventListeners.get(el);
                if (listeners) {
                    listeners.forEach((listener, element) => {
                        element.removeEventListener('click', listener);
                    });
                    this.eventListeners.delete(el);
                }
                el.remove();
            });

            // Remove queued indicators
            document.querySelectorAll('.mwi-task-queued-indicator').forEach((el) => el.remove());

            this.isActive = false;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Task Profit Display] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const taskProfitDisplay = new TaskProfitDisplay();
taskProfitDisplay.setupSettingListener();

export {
    calculateTaskCompletionSeconds,
    calculateTaskEfficiencyRating,
    getRelativeEfficiencyGradientColor,
    getRatingMode,
    readVisibleTaskRatings,
};
export default taskProfitDisplay;
