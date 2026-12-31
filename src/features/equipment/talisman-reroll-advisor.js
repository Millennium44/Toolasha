/**
 * Talisman reroll advisor
 *
 * In the game's talisman window the player picks a target — up to ten wanted lines, each a
 * modifier type and a minimum grade, and how many of them are needed (all, or any K) — and the advisor shows the
 * next move (which orb, whether to lock a line with a Binding Orb, or whether to keep or use a pending roll) and how many of each orb the best strategy spends on
 * average from here. The strategy itself comes from utils/talisman-reroll-solver.js, which states its method and
 * limits.
 *
 * Orbs are compared on one scale: market prices when every orb has a live listing, otherwise the game's own item
 * value (`sellPrice`). A coin cost is shown only when every orb the strategy uses has a market price; the tester
 * shop's prices are never used.
 *
 * The window is found by the game's CSS module class names (TalismanModal_*), and the talisman by the `talisman`
 * prop of the window's React component (what the window itself shows), never from translated text.
 *
 * The advised game control is outlined, and "Do next step" presses it: one game action per click, through the
 * window's React handlers (talisman-step-controls.js), then nothing until the talisman changes or 5 s pass.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { isRemovedTalismanLine, talismanLineName } from '../../utils/talisman-bonuses.js';
import domObserver from '../../core/dom-observer.js';
import marketAPI from '../../api/marketplace.js';
import { blockHeldKey } from '../../utils/action-press.js';
import {
    advisedElements,
    clearMarks,
    confirmDialogOpen,
    findWindowComponent,
    inventoryCount,
    itemFor,
    markElements,
    performStep,
    pressReroll,
    rerollReady,
    scanControls,
} from './talisman-step-controls.js';
import { rollButtonName } from './talisman-roll-buttons.js';
import { onProfitPriceInputsChange } from '../../utils/market-data.js';
import { runningAction } from '../../utils/combat-actions.js';
import { planAnyKTarget } from '../../utils/talisman-line-sets.js';
import { ageText, describeRecord, loadRankingRecord, OLD_AFTER_MS } from '../../utils/talisman-ranking-record.js';
import { freshCores, freshTalismanCost, referenceOrb } from '../../utils/talisman-orb-costs.js';
import { coinCost, corePrices, orbWeights, roundWeights } from '../../utils/talisman-orb-weights.js';
import {
    advise,
    buildProblem,
    MAX_STATES,
    MAX_WANTED_LINES,
    meetsTarget,
    normalizeTarget,
    solveSteps,
    REROLL_MODES,
    targetStates,
    unpackSolution,
} from '../../utils/talisman-reroll-solver.js';
import { targetOptions, worthShowing } from '../../utils/talisman-target-options.js';
import { createOrbCostWorker } from '../../utils/talisman-orb-worker.js';
import { luckSummary, seedFrom, simulateLuck } from '../../utils/talisman-reroll-luck.js';

const MODAL_CLASS = 'TalismanModal_talismanModal';
const FOOTER_SELECTOR = '[class*="TalismanModal_footer"]';
const PANEL_CLASS = 'toolasha-reroll-advisor';
const RENDER_DEBOUNCE_MS = 80;
const SLICE_MS = 12;
const MAX_WANTED = MAX_WANTED_LINES;
/** Line rows on show before any are filled; from there on one empty row follows the last filled one */
const MIN_ROWS = 6;
const CACHE_LIMIT = 3;
/** An unused solve worker is let go after this long */
const WORKER_IDLE_MS = 60 * 1000;
/** Played-out strategies kept (one per talisman state: each press moves to a new one) */
const LUCK_CACHE_LIMIT = 8;

/** The assumptions a player should know about, shown in the panel's help */
export const ADVISOR_HELP = [
    'Measured on the test server: grade odds of Reforging, Reshaping and Mutation (1,288 lines; a cap cuts the ' +
        'same curve); type odds follow the game data weights (2,088 lines); Attunement 65/20/15 (81 rolls: G3 lines ' +
        'down 69 / same 19 / up 12); Focus ×5 (100 rolls focused on Armor gave Armor in 33%, 36.9% predicted, grades ' +
        'kept).',
    'Need any K: pick up to ten wanted lines and how many of them the talisman must hold at their minimum grades. ' +
        'The default is all of them; a smaller K is cheaper because any K of the pool ends the search. A type picked ' +
        'twice counts once. Tick "required" on a line the talisman must hold whatever else it holds: K counts the ' +
        'required lines too and cannot be lower than how many are ticked. Lines wanted at the ' +
        'same grade are planned together, so ten at one grade take about a second. Many different grades (or a mix ' +
        'of required lines and Specials) take longer, leave Mutation out, and past a point are refused.',
    'And at least J of them at a higher grade: any of the lines held for the pool may be the high ones, so it costs less ' +
        'than naming which line must be high. 0 leaves it out.',
    'Suggest fills the lines from your last finished talisman line ranking of this talisman type (Combat Sim Upgrade ' +
        'tab, or the Skilling Optimizer Talismans section; kept on this device, your own build only): the lines it ' +
        'found best at its recommended grade, as an "any K" pool with the sure ones marked required. The note says ' +
        'what it was measured for and how long ago. Nothing changes until you press it.',
    'Grade odds of a reroll up to G6, confirmed by the developer: 50.79 / 25.40 / 12.70 / 6.35 / 3.17 / 1.59% for ' +
        'G1 to G6 on each line, half as likely with every grade. A lower cap cuts the list there and scales the rest up.',
    'Luck: the advice is played out many times from this talisman with the odds above, each move chosen as the ' +
        'panel would choose it. "Half of players" is the middle spend, "9 in 10" the 90th percentile. The line is ' +
        'left out when the target is too large to track every grade, when Mutation was left out, when a core has ' +
        "no price, or when too many runs never finish within the simulation's bounds.",
    'The list under Suggest compares targets for this talisman. Gain is the average set of lines the target can end on, at ' +
        'the grades asked for, less what the talisman holds now, by that ranking; higher rolls come on top. Cost is ' +
        'what the panel would show for the target from here, cores for added lines included. A target that costs ' +
        'more for no more gain is left out. Aim puts a target in the rows above.',
    "Orbs you hold are the window's own inventory count; when it cannot be read, nothing is claimed.",
    'Binding Orb, measured: a lock costs one Binding Orb, moving the lock to another line costs one more, and ' +
        'unlocking is free. A locked line is not changed by any orb, Attunement included: to raise it, unlock it, ' +
        'roll, and lock it again with another Binding Orb.',
    'Approximations: junk types are lumped by their average weight, and the order in which Focus draws the lines ' +
        'is unknown. A talisman never holds one type twice (the game keys its lines by type).',
    'Exchange, measured: it shuffles the unlocked grades but never hands back the order they were in, so two ' +
        'unlocked lines always trade grades. Lines of equal grade can trade too, which looks like no change.',
    'Measured: lines from creating a talisman and from cores roll G1-G3 only, whatever the core (396 lines: 57 / 28 / ' +
        '15%, the Reforging curve cut at G3), types by weight among the types the talisman does not hold. A talisman ' +
        'with fewer than four lines may be told to add a line with cores first: when the cores have a market price ' +
        '(or your own) and every orb is priced, adding competes with rerolling on cost; otherwise the advice rerolls and says how ' +
        'many orbs adding first would save, or says the add is required when the target needs more lines. A locked ' +
        'line stays locked through an add (checked live), and Do ' +
        'next step never presses the add: do it in the game window. ' +
        'The Core advisor (Combat Sim Upgrade tab, Skilling Optimizer Talismans) values the next line of a worn talisman against its cores.',
    'Each orb and core is weighed at the cheaper of buying and crafting it (crafting beats a listing only when you ' +
        'have the level; your own price always wins). Buying follows your Buy price setting, but a buy offer under ' +
        'half of what buying or crafting costs right away is not used: the sell offer is. An ingredient nobody sells ' +
        'counts at its usual price. Orbs are weighed by the game item value when some orb has no price at all; a coin ' +
        'cost is shown only when every orb (and core) the strategy uses has a price. Cores are weighed only ' +
        'on the market scale.',
    'Do next step does one game action per click (choosing the orb in the picker first when needed) and then waits ' +
        'for the talisman to change; it never continues on its own.',
];

// The orb scale is shared with the Combat Sim's talisman line ranking (utils/talisman-orb-weights.js)
export { orbWeights, coinCost, roundWeights };

function option(text, value) {
    const el = document.createElement('option');
    el.textContent = text;
    el.value = value;
    return el;
}

function formatCount(value) {
    if (value >= 100) return String(Math.round(value));
    if (value >= 10) return value.toFixed(1).replace(/\.0$/, '');
    return value.toFixed(2).replace(/0$/, '').replace(/\.0$/, '');
}

/** Shown only when fewer than this share of rolls is worth keeping (worse than 1 in 5) */
const KEEP_ODDS_NOTE_BELOW = 0.2;

function formatOdds(value) {
    if (value >= 100) return String(Math.round(value / 10) * 10).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return String(Math.round(value));
}

function formatCoins(value) {
    if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
    if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
    if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
    return String(Math.round(value));
}

/** A gain or a percentage: enough digits to tell two targets apart */
function formatGain(value) {
    if (value >= 1000) return formatCoins(value);
    if (value >= 100) return String(Math.round(value));
    return value.toFixed(value >= 10 ? 1 : 2);
}

/** Items by count at their weights, or null when one of them has no weight */
function weighedSum(counts, weights) {
    let sum = 0;
    for (const [hrid, count] of Object.entries(counts)) {
        if (!(weights?.[hrid] > 0)) return null;
        sum += weights[hrid] * count;
    }
    return sum;
}

/**
 * What the player holds against what the plan expects to spend of one item, e.g. " (have 71)" or
 * " (have 3, ~6 short)". Nothing when the inventory could not be read: an unknown count is never taken as zero.
 * @param {number} expected - Expected count from here
 * @param {number|null|undefined} held - Inventory count, or null/undefined when unknown
 * @returns {string}
 */
export function heldNote(expected, held) {
    if (held === null || held === undefined || !Number.isFinite(Number(held))) return '';
    const have = Number(held);
    const short = expected - have;
    // Counts print to two places; a gap under a hundredth of an orb is no gap
    if (!(short > 0.005)) return ` (have ${formatHeld(have)})`;
    if (short < 0.5) return ` (have ${formatHeld(have)}, just short)`;
    return ` (have ${formatHeld(have)}, ~${Math.round(short)} short)`;
}

function formatHeld(value) {
    return String(Math.floor(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Which side of the market the coin figure stands on, and what in it is an estimate.
 * @param {Object} result - {crafted, estimated, belowAsk}
 * @param {Object<string, number>} counts - Expected orbs and cores by hrid
 * @param {Function} item - (hrid) => name
 * @returns {string[]}
 */
function priceNotes(result, counts, item) {
    const used = (list) => (list || []).filter((hrid) => counts[hrid] > 0);
    const notes = [];
    const below = used(result.belowAsk);
    const bought = Object.keys(counts).some((hrid) => counts[hrid] > 0 && !(result.crafted || []).includes(hrid));
    if (below.length > 0) {
        notes.push(
            `Prices follow your Buy setting. Under the sell offers, so your orders must wait to fill: ${below.map(item).join(', ')}.`
        );
    } else if (bought) notes.push('Market prices here are sell offers: what buying right away costs.');
    const guessed = used(result.estimated);
    if (guessed.length > 0) {
        notes.push(
            `Estimated, since nobody sells one of the ingredients: ${guessed.map(item).join(', ')} (usual price used).`
        );
    }
    return notes;
}

/**
 * The lines of text the panel shows for an advice (or a problem that could not be built).
 * @param {Object} result - {build, advice, scale, prices, crafted, estimated, belowAsk, mutationUsed}
 * @param {Object} names - {item(hrid), modifier(hrid), lineCount}
 * @returns {{move: string, detail: string[]}}
 */
export function describeAdvice(result, names) {
    const { build, advice } = result;
    const item = names.item;
    const mod = names.modifier;
    if (build.status === 'noTarget') return { move: 'Pick up to ten lines you want.', detail: [] };
    if (build.status === 'empty') return { move: 'This talisman has no lines yet.', detail: [] };
    if (build.status === 'noData') return { move: 'The game data for talismans has not loaded.', detail: [] };
    if (build.status === 'noOrbs') return { move: 'The game data lists no reroll orbs.', detail: [] };
    // A target too big to solve that the lines already meet carries its own advice (see update)
    if (build.status === 'impossible' && !advice) {
        const reasons = {
            requiredNotRollable:
                build.cause === 'gradeAboveCap'
                    ? `${mod(build.hrid)} is marked required, but grades only go up to G6.`
                    : `${mod(build.hrid)} is marked required, but it cannot roll on this talisman type.`,
            addsTooMany: 'Too many states to plan the lines this target needs added.',
            tooManyStates:
                `Too many different kinds of line to plan (${build.rollable} lines): give more of them the same grade, ` +
                `or drop a line${build.high ? `, or lower the G${build.high.grade} asked of some of them` : ''}.`,
            highGradeAboveCap: 'Grades only go up to G6.',
            poolTooLarge: `The pool has ${build.rollable} lines that can roll here; at most ${build.max} can be solved at once.`,
            tooFewRollable: `Only ${build.rollable} of the picked lines can roll on this talisman type at a grade the game offers, and you need ${build.need}.`,
            notInPool: `${mod(build.hrid)} cannot roll on this talisman type.`,
            gradeAboveCap: `${mod(build.hrid)}: grades only go up to G6.`,
            needsMoreLines:
                names.maxLines && build.need > names.maxLines
                    ? `The target needs ${build.need} lines; a talisman holds at most ${names.maxLines}. ${
                          build.required > names.maxLines
                              ? `Untick "required" on ${build.required - names.maxLines} or more.`
                              : `Lower "Need any" to ${names.maxLines} or less.`
                      }`
                    : `The talisman has ${names.lineCount} line(s), and the game data lists no core to add more.`,
        };
        return { move: `Not reachable. ${reasons[build.reason] || ''}`.trim(), detail: [] };
    }
    if (!advice) return { move: 'Working out the best strategy…', detail: [] };

    let move;
    switch (advice.status) {
        case 'met':
            move = 'Target met. Nothing to do.';
            break;
        case 'accept':
            move = `${rollButtonName('Use New Roll')}: it ${advice.met ? 'meets' : 'is closer to'} the target.`;
            break;
        case 'discard':
            move = `${rollButtonName('Keep Current')}: the new roll is not better.`;
            break;
        case 'move': {
            const next = advice.move;
            const needs = advice.addRequired?.need ?? build.problem?.need;
            const needsLines = needs > names.lineCount ? ` The target needs ${needs} lines.` : '';
            if (next.kind === 'lock') move = `Next: lock ${mod(next.modifierHrid)} with a ${item(next.itemHrid)}.`;
            else if (next.kind === 'unlock') move = 'Next: unlock the locked line (free).';
            else if (next.kind === 'add') {
                move = `Next: add line ${next.lineNumber} with ${next.count} ${item(next.itemHrid)}.${needsLines}`;
            } else {
                move = `Next: ${item(next.itemHrid)}.`;
                if (next.mode === REROLL_MODES.typesOnly && next.focusHrids?.length) {
                    move += ` Focus on ${next.focusHrids.map(mod).join(', ')}.`;
                }
            }
            break;
        }
        case 'unreachable':
            move = 'Not reachable from here with the orbs in the game data.';
            break;
        default:
            move = 'Could not read this talisman.';
    }

    const detail = [];
    // "cost 50% more" reads well; past 10x a percentage ("52845% more") does not, so say the multiple instead
    const more = (other) => {
        const ratio = other / advice.value;
        if (ratio > 11) return `about ${formatOdds(ratio)}× as much`;
        return `${Math.round((ratio - 1) * 100)}% more`;
    };
    if (advice.status === 'move' && advice.move.kind === 'unlock' && advice.stayLockedValue > advice.value) {
        // Infinity: with the lock kept no orb applies (a one-line talisman has nothing unlocked to roll)
        detail.push(
            Number.isFinite(advice.stayLockedValue)
                ? `Keeping the lock is expected to cost ${more(advice.stayLockedValue)}.`
                : 'With the lock kept, no orb can reach the target.'
        );
    }
    if (advice.status === 'move' && advice.lockFirst?.value > advice.value) {
        detail.push(
            `Locking ${mod(advice.lockFirst.modifierHrid)} first is expected to cost ${more(advice.lockFirst.value)}.`
        );
    }
    // Say so when most rolls of the advised orb are thrown away, so a long streak of discards is expected
    if (advice.status === 'move' && advice.move.kind === 'orb' && advice.move.keepChance > 0) {
        const chance = advice.move.keepChance;
        if (chance < KEEP_ODDS_NOTE_BELOW) {
            const named = advice.move.keepLineHrid ? ` (one with ${mod(advice.move.keepLineHrid)})` : '';
            detail.push(`About 1 roll in ${formatOdds(1 / chance)} is worth keeping${named}; the rest are discarded.`);
        }
    }
    const unpricedCores = advice.status === 'move' ? advice.addRequired?.unpricedCores || [] : [];
    if (unpricedCores.length > 0) {
        detail.push(
            `Lines are added only where the target needs them: ${unpricedCores.map(item).join(', ')} ` +
                "not priced on the orbs' scale (a market listing, a priced recipe or your own price, with every orb priced), so not " +
                'weighed against orbs.'
        );
    }
    if (advice.status === 'move' && advice.addSuggestion) {
        const sg = advice.addSuggestion;
        const unit = result.reference?.weight > 0 ? result.reference.weight : 0;
        const fewer =
            unit > 0
                ? ` about ${formatCount(sg.saving / unit)} fewer orbs expected (${item(result.reference.hrid)} equivalents)`
                : ' fewer orbs expected';
        detail.push(
            `Add a line first (${sg.move.count} ${item(sg.move.itemHrid)}):` +
                `${fewer}. The cores are not priced on the orbs' scale, so they are not weighed against the orbs.`
        );
    }
    const counts = advice.counts || {};
    const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    if (entries.length > 0 && advice.status !== 'met') {
        detail.push(
            `Expected from here: ${entries.map(([hrid, n]) => `${formatCount(n)} ${item(hrid)}${heldNote(n, names.have?.(hrid))}`).join(', ')}`
        );
        if (result.luck) {
            const { luck } = result;
            detail.push(
                luck.unit === 'coins'
                    ? `Luck: half of players finish within ${formatCoins(luck.half)}, 9 in 10 within ${formatCoins(luck.nine)} coins.`
                    : `Luck: half of players finish within ${formatCount(luck.half)}, 9 in 10 within ${formatCount(luck.nine)} ` +
                          `${result.reference ? item(result.reference.hrid) : 'orb'} equivalents.`
            );
        }
        const coins = coinCost(counts, result.prices);
        // Orbs cheaper to craft than to buy, or with no listing, are priced at crafting cost; name the ones used
        const craftedUsed = (result.crafted || []).filter((hrid) => counts[hrid] > 0);
        if (coins !== null && craftedUsed.length > 0) {
            detail.push(
                `About ${formatCoins(coins)} coins (${craftedUsed.map(item).join(', ')} at crafting cost, the rest at market prices).`
            );
        } else if (coins !== null) detail.push(`About ${formatCoins(coins)} coins at market prices.`);
        else if (entries.some(([hrid]) => names.isCore?.(hrid))) {
            detail.push('No coin cost: not every orb or core used has a market listing or a priced recipe.');
        } else detail.push('No coin cost: not every orb used has a market listing or a priced recipe.');
        if (coins !== null) detail.push(...priceNotes(result, counts, item));
        if (result.scale === 'market' && (result.crafted || []).length > 0) {
            detail.push(
                `Craft these rather than buy (cheaper, or not listed): ${result.crafted.map(item).join(', ')}.`
            );
        } else if (result.scale !== 'market') {
            detail.push(
                result.scale === 'itemValue'
                    ? 'Orbs weighed by the game item value.'
                    : 'Orbs weighed as one each (no prices or item values).'
            );
        }
    }
    // Solver notes only matter while there is something left to do
    const met = advice.status === 'met' || (advice.status === 'accept' && advice.met);
    if (met) return { move, detail };
    if (result.updating) detail.push('Updating for new prices…');
    if (result.mutationUsed === false) detail.push('Target too large to weigh the Mutation Orb; it is left out.');
    if (result.addLeftOut) {
        detail.push('Target too large to plan every line the cores could add; the largest line counts are left out.');
    }
    if (result.gradeClamped) {
        detail.push(
            `Target too large to track every grade: grades above G${result.clampGrade} count as G${result.clampGrade}, ` +
                'so Attunement may look dearer than it is.'
        );
    }
    return { move, detail };
}

/**
 * The `talisman` prop of the window's React component.
 * @param {Element} modal
 * @returns {Object|null}
 */
function talismanFromModal(modal) {
    return findWindowComponent(modal).talisman;
}

/** What identifies the talisman's lines, to tell when a press took effect */
function snapshotOf(talisman) {
    return JSON.stringify([talisman.modifiers, talisman.pendingModifiers, talisman.lockedModifierHrid]);
}

const PRESS_TIMEOUT_MS = 5000;
/** After the game's confirm dialog closes with no change, how long to wait for the server before calling it refused */
const CONFIRM_GRACE_MS = 3000;
const PRESS_TICK_MS = 250;
/** Frames to wait for the game to enable Reroll after the orb is chosen */
const REROLL_WAIT_TRIES = 10;
const REROLL_WAIT_MS = 50;
const CONFIRM_TEXT = "Confirm in the game's dialog";
const REFUSED_TEXT = 'No response — the game may have refused this (rerolls are blocked in combat)';
/** Adding a line is never pressed by Do next step (the press has not been tested live) */
export const ADD_MANUAL_TEXT = 'Add the line in the game window yourself: Do next step does not press this one.';

/**
 * Whether a ranking is for something the player is not doing: its zone (and tier) or action is nowhere in the queue
 * while something else runs. An empty queue says nothing, and a queued copy counts as doing it.
 * @returns {string} A sentence, or '' when the ranking fits (or cannot be compared)
 */
function staleNote(forWhat, queue, actionName) {
    const target = forWhat.kind === 'combat' ? forWhat.zoneHrid : forWhat.actionHrid;
    const live = (queue || []).filter((a) => a && !a.isDone && a.actionHrid);
    if (!target || live.length === 0) return '';
    const name = (hrid) => actionName?.(hrid) || hrid;
    const tierOf = (tier) => (Number.isFinite(tier) ? ` T${tier}` : '');
    const measured = `${forWhat.zoneName || forWhat.actionName || name(target)}${forWhat.kind === 'combat' ? tierOf(forWhat.tier) : ''}`;
    const same = live.filter((a) => a.actionHrid === target);
    if (same.length > 0) {
        if (forWhat.kind !== 'combat' || !Number.isFinite(forWhat.tier)) return '';
        // A tier is a number to compare, and tier 0 is a tier
        if (same.some((a) => !Number.isFinite(a.difficultyTier) || a.difficultyTier === forWhat.tier)) return '';
        return `It was measured for ${measured}; you are on ${name(target)}${tierOf(same[0].difficultyTier)} now.`;
    }
    const front = runningAction(live);
    if (!front) return '';
    // Only a fight has a tier: the queue carries difficultyTier 0 on a skilling action too
    const fighting = forWhat.kind === 'combat' && front.actionHrid.startsWith('/actions/combat/');
    return `It was measured for ${measured}; you are on ${name(front.actionHrid)}${
        fighting ? tierOf(front.difficultyTier) : ''
    } now.`;
}

const WHERE_TO_RANK = {
    '/talisman_types/combat': "the Combat Sim's Upgrade tab (Talisman lines)",
    '/talisman_types/skilling': "the Skilling Optimizer's Talismans section",
};

/**
 * What "Suggest" does with the last saved ranking for a talisman. Pure: the press loads the record and hands it here.
 * Every ending says something: no ranking yet, one that could not be read, nothing worth aiming for, or targets
 * (with a note on what they were measured for and how long ago, and whether that looks stale).
 * @param {{status: string, record?: Object}} load - From `loadRankingRecord`
 * @param {Object} params
 * @param {string} params.typeHrid - The talisman's type
 * @param {Array<string>} params.optionHrids - The lines the dropdowns offer for this talisman type
 * @param {number} params.lineCount - Lines on the talisman now (the target holds at most this many)
 * @param {number} params.maxGrade
 * @param {Object} params.modifierDetailMap - talismanModifierDetailMap
 * @param {number} [params.now]
 * @param {Array<{actionHrid?: string, difficultyTier?: number, isDone?: boolean, ordinal?: number}>} [params.queue] -
 *   The character's action queue, to tell a ranking for what the player is not doing
 * @param {function(string): string} [params.actionName] - Name of an action, for the stale note
 * @returns {{status: 'none'|'unreadable'|'empty'|'nothing'|'ok', note: string, targets?: Array<Object>, need?: number}}
 */
export function suggestTargets(
    load,
    { typeHrid, optionHrids, lineCount, maxGrade, modifierDetailMap, now = Date.now(), queue = [], actionName }
) {
    const where = WHERE_TO_RANK[typeHrid] || 'the Combat Sim or the Skilling Optimizer';
    if (load?.status === 'none') {
        return { status: 'none', note: `No ranking yet for this talisman type. Run one in ${where} first.` };
    }
    if (load?.status !== 'ok' || !load.record) {
        return {
            status: 'unreadable',
            note: `The saved ranking could not be read. Run the ranking again in ${where}.`,
        };
    }
    const { record } = load;
    const when = ageText(now - record.at);
    const what = `${describeRecord(record)}, ${when}`;
    if (!(lineCount >= 1)) return { status: 'empty', note: 'This talisman has no lines yet: add one first.' };
    const offered = new Set(optionHrids);
    const rows = (record.rows || []).filter((row) => offered.has(row.hrid));
    const grade = Math.min(maxGrade, Math.max(1, record.grade));
    const plan = planAnyKTarget(rows, {
        grade,
        k: lineCount,
        maxPool: MAX_WANTED,
        // The solver's state ceiling: a pool it would refuse is cut down here instead
        fits: (targets) => targetStates(lineCount, targets, modifierDetailMap, maxGrade).states <= MAX_STATES,
    });
    if (!plan || plan.targets.length === 0) {
        return { status: 'nothing', note: `The last ranking (${what}) found no line worth aiming for.` };
    }
    const sure = plan.targets.filter((t) => t.required).length;
    const parts = [
        `Suggested from your ranking for ${what}: any ${plan.need} of ${plan.poolSize}` +
            `${sure ? `, ${sure} required` : ''}.`,
    ];
    if (plan.leftOut) {
        parts.push(`${plan.leftOut} weaker line${plan.leftOut === 1 ? '' : 's'} left out to fit the solver.`);
    }
    const w = record.forWhat || {};
    if (now - record.at > OLD_AFTER_MS) parts.push('That ranking is old: run it again if your gear or prices changed.');
    const stale = staleNote(w, queue, actionName);
    if (stale) parts.push(stale);
    return { status: 'ok', note: parts.join(' '), targets: plan.targets, need: plan.need };
}

class TalismanRerollAdvisor {
    constructor() {
        this.initialized = false;
        this.unregisterObserver = null;
        this.modalObserver = null;
        this.watchedModal = null;
        this.renderTimer = null;
        /** The solve worker: undefined until first needed, null where none can run or it failed */
        this.solveWorker = undefined;
        this.sliceTimer = null;
        this.targets = new Map();
        this.needs = new Map();
        /** "At least J of them at grade H" per talisman; J may be 0 (off) */
        this.highs = new Map();
        this.solutions = new Map();
        this.latest = new Map();
        this.running = null;
        // The luck range: strategies played out per talisman state, and the one being played now
        this.luck = new Map();
        this.luckRunning = null;
        this.luckTimer = null;
        this.panel = null;
        this.panelTalismanKey = null;
        this._handlers = {};
        this._onPrices = null;
        this._offPriceInputs = null;
        // "Do next step": the context of the last drawn advice, the press in flight, and the status line
        this.stepContext = null;
        this.pressing = null;
        this.stepStatus = '';
        /** The list of targets under Suggest: {signature, stopped} while it is worked out or shown */
        this.targetList = null;
    }

    initialize() {
        if (this.initialized) return;
        if (!config.getSetting('talismanRerollAdvisor')) return;

        this._handlers = {
            talismans_updated: () => this.schedule(),
            // Bought or used orbs change what the step button can do
            items_updated: () => this.schedule(),
            // A level can open an orb's recipe, which changes its price
            skills_updated: () => this.onPriceInputs(),
            character_switching: () => this.clear(),
        };
        for (const [event, handler] of Object.entries(this._handlers)) dataManager.on(event, handler);
        // Market refreshes and custom price edits both arrive here (custom-price-overrides.js notifies it)
        this._onPrices = () => this.onPriceInputs();
        marketAPI.on(this._onPrices);
        // The pricing mode and the patient-tick settings change what every orb costs (and fire no market refresh)
        const offInputs = onProfitPriceInputsChange(this._onPrices);
        this._offPriceInputs = typeof offInputs === 'function' ? offInputs : null;
        this.unregisterObserver = domObserver.onClass('TalismanRerollAdvisor', MODAL_CLASS, (node) => this.watch(node));
        this.initialized = true;

        const open = document.querySelector(`[class*="${MODAL_CLASS}"]`);
        if (open) this.watch(open);
    }

    /**
     * Something the orb prices are read from moved. Only an open window is drawn again, and a new solve starts only
     * when a rounded weight changed; the rows the player set are left alone.
     */
    onPriceInputs() {
        if (this.watchedModal) this.schedule();
    }

    stopPriceWatch() {
        if (this._onPrices) marketAPI.off(this._onPrices);
        this._onPrices = null;
        if (this._offPriceInputs) this._offPriceInputs();
        this._offPriceInputs = null;
    }

    watch(modal) {
        if (!this.initialized || !modal) return;
        if (this.watchedModal === modal) {
            this.schedule();
            return;
        }
        this.unwatch();
        this.watchedModal = modal;
        this.modalObserver = new MutationObserver((mutations) => {
            // Changes inside our own panel are not a reason to draw again
            if (mutations.every((m) => this.panel && this.panel.contains(m.target))) return;
            this.schedule();
        });
        this.modalObserver.observe(modal, { childList: true, subtree: true, characterData: true });
        this.schedule();
    }

    /**
     * A closed window: stop watching it and stop the solve it asked for (solved results stay cached).
     * @returns {boolean} true when the watched window has left the document
     */
    dropClosedWindow() {
        if (!this.watchedModal || this.watchedModal.isConnected) return false;
        this.unwatch();
        this.cancelSolve();
        this.dropTargetList();
        this.cancelPress();
        clearMarks();
        this.stepContext = null;
        this.panel = null;
        this.panelTalismanKey = null;
        return true;
    }

    /** Forget a press in flight; nothing more is ever sent for it */
    cancelPress() {
        if (this.pressing?.timer) clearTimeout(this.pressing.timer);
        this.pressing = null;
    }

    cancelSolve() {
        if (this.sliceTimer) {
            clearTimeout(this.sliceTimer);
            this.sliceTimer = null;
        }
        this.running = null;
        this.cancelLuck();
    }

    /** Stop the luck simulation in progress; finished ones stay cached */
    cancelLuck() {
        if (this.luckTimer) {
            clearTimeout(this.luckTimer);
            this.luckTimer = null;
        }
        this.luckRunning = null;
    }

    unwatch() {
        if (this.modalObserver) {
            this.modalObserver.disconnect();
            this.modalObserver = null;
        }
        this.watchedModal = null;
    }

    schedule() {
        if (!this.initialized) return;
        if (this.dropClosedWindow()) return;
        if (this.renderTimer) clearTimeout(this.renderTimer);
        const characterId = dataManager.getCurrentCharacterId?.();
        this.renderTimer = setTimeout(() => {
            this.renderTimer = null;
            if (dataManager.getCurrentCharacterId?.() !== characterId) return;
            this.render();
        }, RENDER_DEBOUNCE_MS);
    }

    /**
     * The talisman in the open window: the window's own prop, so the advice always matches what the window shows
     * (a pending roll included), even if a talismans_updated message were missed.
     */
    currentTalisman(modal) {
        return talismanFromModal(modal);
    }

    targetKey(talisman) {
        return `${dataManager.getCurrentCharacterId?.() ?? ''}:${talisman.id}`;
    }

    /**
     * Aim the advisor at a target for one of the character's talismans, from outside the window (the Combat Sim's
     * "Aim for this"). The target shows when that talisman's window is next open, or at once if it is open now.
     * @param {number|string} talismanId
     * @param {Array<{hrid: string, minGrade: number}>} targets - The pool of wanted lines
     * @param {number|null} [need] - How many of the pool are needed (default: all of it)
     * @param {{count: number, grade: number}|null} [high] - How many of them at a higher grade (default: none)
     * @returns {boolean} false when the advisor is not running (off, or the game data has no talismans), or the talisman is not
     *   one of the current character's
     */
    aimAt(talismanId, targets, need, high) {
        if (!this.initialized || talismanId === undefined || talismanId === null) return false;
        // Only one of this character's own talismans: a target for anyone else's is never kept
        const owned = dataManager.getCharacterTalismans?.() || [];
        if (!owned.some((t) => String(t?.id) === String(talismanId))) return false;
        const talisman = { id: talismanId };
        // A panel already drawn for this talisman is built again, so its rows show the new target
        if (this.panelTalismanKey === this.targetKey(talisman)) {
            this.panel?.remove();
            this.panel = null;
            this.panelTalismanKey = null;
        }
        this.setTargets(
            talisman,
            (Array.isArray(targets) ? targets : []).map((t) => ({
                hrid: t?.hrid,
                minGrade: Math.floor(t?.minGrade) || 1,
                ...(t?.required === true ? { required: true } : {}),
            })),
            need ?? null,
            high ?? null
        );
        return true;
    }

    getTargets(talisman) {
        return this.targets.get(this.targetKey(talisman)) || [];
    }

    /** The chosen "need any K", or null while it follows the pool size (every line) */
    getNeed(talisman) {
        return this.needs.get(this.targetKey(talisman)) ?? null;
    }

    /** The chosen "at least J of them at grade H", or null */
    getHigh(talisman) {
        return this.highs.get(this.targetKey(talisman)) ?? null;
    }

    setHighValue(talisman, high) {
        if (high) this.highs.set(this.targetKey(talisman), { count: high.count, grade: high.grade });
        else this.highs.delete(this.targetKey(talisman));
    }

    /**
     * @param {Object} talisman
     * @param {Array<{hrid: string, minGrade: number}>} targets
     * @param {number|null} [need] - undefined keeps the chosen K; null goes back to every line
     * @param {{count: number, grade: number}|null} [high] - undefined keeps the chosen rule; null takes it off
     */
    setTargets(talisman, targets, need, high) {
        this.targets.set(this.targetKey(talisman), targets.filter((t) => t.hrid).slice(0, MAX_WANTED));
        if (need !== undefined) this.setNeedValue(talisman, need);
        if (high !== undefined) this.setHighValue(talisman, high);
        // A new target: a press in flight, and a luck simulation, belong to the old one
        this.cancelPress();
        this.cancelLuck();
        this.stepStatus = '';
        this.schedule();
    }

    setNeedValue(talisman, need) {
        const key = this.targetKey(talisman);
        const asked = Math.floor(Number(need));
        if (asked >= 1) this.needs.set(key, asked);
        else this.needs.delete(key);
    }

    /**
     * The row's choice of K: a whole number below the pool size is kept (never below the required lines); "all" (the
     * pool size) is stored as null
     */
    chooseNeed(talisman, value) {
        const { pool, requiredCount } = normalizeTarget(this.getTargets(talisman));
        const asked = Math.max(requiredCount, Math.floor(Number(value)));
        this.setNeedValue(talisman, asked >= 1 && asked < pool.length ? asked : null);
        this.noteSuggestion('');
        this.cancelPress();
        this.cancelLuck();
        this.stepStatus = '';
        this.schedule();
    }

    /** The line under the Suggest button that says which target the rows hold; '' when the player changed it */
    noteSuggestion(text) {
        const note = this.panel?.querySelector(`.${PANEL_CLASS}-suggest-note`);
        if (note) note.textContent = text;
    }

    /** The row's choice of J and H */
    chooseHigh(talisman, count, grade) {
        this.setHighValue(talisman, { count: Math.floor(Number(count)) || 0, grade: Math.floor(Number(grade)) || 0 });
        this.noteSuggestion('');
        this.cancelPress();
        this.cancelLuck();
        this.stepStatus = '';
        this.schedule();
    }

    /**
     * Keep the "at least J of them at grade H" row at 0..K and at the grades above the lowest minimum; hidden for a
     * pool of one or none (its own grade says it) and when every line is wanted at the top grade already
     */
    syncHighUi(talisman, maxGrade) {
        const row = this.panel?.querySelector(`.${PANEL_CLASS}-high-row`);
        const count = this.panel?.querySelector(`.${PANEL_CLASS}-high-count`);
        const grade = this.panel?.querySelector(`.${PANEL_CLASS}-high-grade`);
        if (!row || !count || !grade) return;
        const chosen = this.getHigh(talisman);
        const { pool, need, high } = normalizeTarget(this.getTargets(talisman), this.getNeed(talisman), chosen);
        const lowest = Math.min(...pool.map((t) => t.minGrade));
        const display = pool.length < 2 || lowest >= maxGrade ? 'none' : 'flex';
        if (row.style.display !== display) row.style.display = display;
        if (display === 'none') return;
        const refill = (select, values, text) => {
            if (select.options.length === values.length && select.options[0].value === String(values[0])) return;
            select.replaceChildren(...values.map((value) => option(text(value), String(value))));
        };
        refill(count, [...Array(need + 1).keys()], String);
        const grades = Array.from({ length: maxGrade - lowest }, (_, i) => lowest + 1 + i);
        refill(grade, grades, (g) => `G${g}+`);
        count.value = String(high?.count || 0);
        grade.value = String(grades.includes(chosen?.grade) ? chosen.grade : maxGrade);
    }

    /**
     * Keep the "need any" selector at (required lines, at least 1)..pool size, showing the K in force; hidden for a
     * pool of one or none, and when every line is required (K can only be all of them)
     */
    syncNeedUi(talisman) {
        const row = this.panel?.querySelector(`.${PANEL_CLASS}-need-row`);
        const select = this.panel?.querySelector(`.${PANEL_CLASS}-need`);
        if (!row || !select) return;
        const { pool, need, requiredCount } = normalizeTarget(this.getTargets(talisman), this.getNeed(talisman));
        const lowest = Math.max(1, requiredCount);
        const hidden = pool.length < 2 || lowest >= pool.length;
        if (row.style.display !== (hidden ? 'none' : 'flex')) row.style.display = hidden ? 'none' : 'flex';
        if (hidden) return;
        if (select.options.length !== pool.length - lowest + 1 || select.options[0].value !== String(lowest)) {
            select.replaceChildren();
            for (let k = lowest; k <= pool.length; k++) {
                select.appendChild(option(k === pool.length ? `${k} (all)` : String(k), String(k)));
            }
        }
        if (select.value !== String(need)) select.value = String(need);
    }

    render() {
        if (!this.initialized) return;
        const modal = this.watchedModal;
        if (!modal || this.dropClosedWindow()) {
            this.unwatch();
            return;
        }
        try {
            const component = findWindowComponent(modal);
            const talisman = component.talisman;
            const initData = dataManager.getInitClientData?.();
            if (!talisman || !initData?.talismanInfo || !initData.talismanModifierDetailMap) {
                this.panel?.remove();
                clearMarks();
                return;
            }
            this.ensurePanel(modal, talisman, initData);
            this.update(talisman, initData, { modal, instance: component.instance });
        } catch (error) {
            console.error('[TalismanRerollAdvisor] Drawing the advice failed:', error);
        }
    }

    ensurePanel(modal, talisman, initData) {
        const key = this.targetKey(talisman);
        if (this.panel && this.panel.isConnected && modal.contains(this.panel) && this.panelTalismanKey === key) return;
        if (this.panelTalismanKey !== key) {
            // Another talisman: a press in flight belongs to the old one
            this.cancelPress();
            this.stepStatus = '';
        }
        this.dropTargetList();
        this.panel?.remove();
        const panel = document.createElement('div');
        panel.className = PANEL_CLASS;
        panel.style.cssText =
            'margin:8px 0;padding:8px;border:1px solid rgba(255,255,255,0.2);border-radius:6px;font-size:13px;' +
            'box-sizing:border-box;max-width:100%;min-width:0;overflow-wrap:anywhere';
        const title = document.createElement('div');
        title.textContent = 'Reroll advisor (Toollennium)';
        title.style.fontWeight = 'bold';
        panel.appendChild(title);

        const typeOptions = Object.values(initData.talismanModifierDetailMap || {})
            .filter((d) => d.talismanTypeHrid === talisman.talismanTypeHrid)
            .sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0));
        const maxGrade = Number(initData.talismanInfo.maxGrade) || 6;
        const rows = [];
        const readRows = () =>
            rows.map(([typeSelect, gradeSelect, requiredBox]) => ({
                hrid: typeSelect.value,
                minGrade: Number(gradeSelect.value),
                ...(requiredBox.checked ? { required: true } : {}),
            }));
        const fillRows = (targets) => {
            rows.forEach(([typeSelect, gradeSelect, requiredBox], i) => {
                typeSelect.value = targets[i]?.hrid || '';
                gradeSelect.value = String(targets[i]?.minGrade || 1);
                requiredBox.checked = targets[i]?.required === true;
            });
            showRows();
        };
        // Ten rows fill a phone screen, so the last ones appear as they are needed (never hidden while filled)
        const showRows = () => {
            const filled = rows.reduce((last, [typeSelect], i) => (typeSelect.value ? i + 1 : last), 0);
            rows.forEach(([typeSelect], i) => {
                typeSelect.parentElement.style.display = i < Math.max(MIN_ROWS, filled + 1) ? 'flex' : 'none';
            });
        };
        for (let i = 0; i < MAX_WANTED; i++) {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;align-items:center';
            const typeSelect = document.createElement('select');
            typeSelect.className = `${PANEL_CLASS}-type`;
            typeSelect.style.cssText = 'flex:1 1 150px;min-width:0;max-width:100%';
            typeSelect.appendChild(option('(none)', ''));
            for (const detail of typeOptions) typeSelect.appendChild(option(detail.name || detail.hrid, detail.hrid));
            const gradeSelect = document.createElement('select');
            gradeSelect.className = `${PANEL_CLASS}-grade`;
            for (let g = 1; g <= maxGrade; g++) gradeSelect.appendChild(option(`G${g}+`, String(g)));
            const requiredLabel = document.createElement('label');
            requiredLabel.style.cssText = 'display:flex;gap:3px;align-items:center;white-space:nowrap';
            requiredLabel.title = 'The talisman must hold this line, whatever the rest of the pool does.';
            const requiredBox = document.createElement('input');
            requiredBox.type = 'checkbox';
            requiredBox.className = `${PANEL_CLASS}-required`;
            requiredLabel.append(requiredBox, 'required');
            const onChange = () => {
                // A picked line is the player's own again: the note about the suggestion no longer describes it
                const note = panel.querySelector(`.${PANEL_CLASS}-suggest-note`);
                if (note) note.textContent = '';
                showRows();
                this.setTargets(talisman, readRows());
            };
            typeSelect.addEventListener('change', onChange);
            gradeSelect.addEventListener('change', onChange);
            requiredBox.addEventListener('change', onChange);
            row.append(typeSelect, gradeSelect, requiredLabel);
            panel.appendChild(row);
            rows.push([typeSelect, gradeSelect, requiredBox]);
        }

        const needRow = document.createElement('div');
        needRow.className = `${PANEL_CLASS}-need-row`;
        needRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:4px';
        const needLabel = document.createElement('span');
        needLabel.textContent = 'Need any';
        const needSelect = document.createElement('select');
        needSelect.className = `${PANEL_CLASS}-need`;
        needSelect.addEventListener('change', () => this.chooseNeed(talisman, needSelect.value));
        const needTail = document.createElement('span');
        needTail.textContent = 'of these';
        needRow.append(needLabel, needSelect, needTail);
        panel.appendChild(needRow);

        const highRow = document.createElement('div');
        highRow.className = `${PANEL_CLASS}-high-row`;
        highRow.style.cssText = needRow.style.cssText;
        const highText = (text) => Object.assign(document.createElement('span'), { textContent: text });
        const highCount = document.createElement('select');
        highCount.className = `${PANEL_CLASS}-high-count`;
        const highGrade = document.createElement('select');
        highGrade.className = `${PANEL_CLASS}-high-grade`;
        for (const select of [highCount, highGrade]) {
            select.addEventListener('change', () => this.chooseHigh(talisman, highCount.value, highGrade.value));
        }
        highRow.append(highText('And at least'), highCount, highText('of them at'), highGrade);
        panel.appendChild(highRow);

        const buttons = document.createElement('div');
        buttons.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:6px';
        const useCurrent = document.createElement('button');
        useCurrent.type = 'button';
        useCurrent.className = `${PANEL_CLASS}-use-current`;
        useCurrent.textContent = 'Use current lines';
        useCurrent.addEventListener('click', () => {
            const latest = this.currentTalisman(modal) || talisman;
            // A line the game deleted has no effect, so it is never a target
            const gameLines = dataManager.getInitClientData?.()?.talismanModifierDetailMap;
            const targets = (latest.modifiers || [])
                .filter((mod) => !isRemovedTalismanLine(mod.hrid, gameLines))
                .slice(0, MAX_WANTED)
                .map((mod) => ({ hrid: mod.hrid, minGrade: mod.grade }));
            suggestNote.textContent = '';
            fillRows(targets);
            this.setTargets(talisman, targets, null, null);
        });
        const suggestButton = document.createElement('button');
        suggestButton.type = 'button';
        suggestButton.className = `${PANEL_CLASS}-suggest`;
        suggestButton.textContent = 'Suggest';
        suggestButton.title = 'Fill the lines with the best ones from your last talisman line ranking.';
        const suggestNote = document.createElement('div');
        suggestNote.className = `${PANEL_CLASS}-suggest-note`;
        suggestNote.style.cssText = 'margin-top:4px;font-size:12px;opacity:0.85';
        suggestButton.addEventListener('click', () =>
            this.suggest({ modal, talisman, panel, fillRows, button: suggestButton, noteEl: suggestNote })
        );
        const clearButton = document.createElement('button');
        clearButton.type = 'button';
        clearButton.className = `${PANEL_CLASS}-clear`;
        clearButton.textContent = 'Clear';
        clearButton.addEventListener('click', () => {
            suggestNote.textContent = '';
            fillRows([]);
            this.setTargets(talisman, [], null, null);
        });
        buttons.append(useCurrent, suggestButton, clearButton);
        const targetList = document.createElement('div');
        targetList.className = `${PANEL_CLASS}-targets`;
        targetList.style.cssText = 'margin-top:4px;font-size:12px;min-width:0';
        this.fillRows = fillRows;
        panel.append(buttons, suggestNote, targetList);

        const move = document.createElement('div');
        move.className = `${PANEL_CLASS}-move`;
        move.style.cssText = 'margin-top:6px;font-weight:bold';
        const detail = document.createElement('div');
        detail.className = `${PANEL_CLASS}-detail`;
        detail.style.cssText = 'opacity:0.85;white-space:pre-line;overflow-wrap:anywhere';
        panel.append(move, detail);

        const step = document.createElement('div');
        step.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px';
        const doButton = document.createElement('button');
        doButton.type = 'button';
        doButton.className = `${PANEL_CLASS}-do`;
        doButton.textContent = 'Do next step';
        doButton.style.display = 'none';
        blockHeldKey(doButton);
        doButton.addEventListener('click', () => this.doNextStep());
        const status = document.createElement('span');
        status.className = `${PANEL_CLASS}-status`;
        status.style.opacity = '0.85';
        step.append(doButton, status);
        panel.appendChild(step);

        const help = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'How this works';
        help.appendChild(summary);
        for (const line of ADVISOR_HELP) {
            const p = document.createElement('p');
            p.style.margin = '4px 0';
            p.textContent = line;
            help.appendChild(p);
        }
        panel.appendChild(help);

        fillRows(this.getTargets(talisman));
        const footer = modal.querySelector(FOOTER_SELECTOR);
        if (footer && footer.parentNode) footer.parentNode.insertBefore(panel, footer);
        else modal.appendChild(panel);
        this.panel = panel;
        this.panelTalismanKey = key;
    }

    /**
     * The scale every plan in the panel is priced on, so the advice and the list of targets can never disagree.
     * @returns {{weights: Object, coreWeights: Object, prices: Object, scale: string, coreHrids: Set<string>,
     *   crafted: string[], estimated: string[], belowAsk: string[]}}
     */
    planInputs(initData) {
        const info = initData.talismanInfo;
        const {
            weights: exactWeights,
            prices: orbPrices,
            scale,
            ...orbLists
        } = orbWeights(info, initData.itemDetailMap);
        // Cores weigh against orbs only on the coin scale, at the cheaper of buying and crafting or the player's own
        // price; any other core is unpriced (suggested, never weighed as free)
        const { prices: cores, ...coreLists } = corePrices(info);
        const both = (list) => [...orbLists[list], ...(scale === 'market' ? coreLists[list] : [])];
        return {
            // Two significant figures: a market tick does not start a new solve
            weights: roundWeights(exactWeights),
            coreWeights: scale === 'market' ? roundWeights(cores) : {},
            prices: { ...orbPrices, ...cores },
            scale,
            coreHrids: new Set(
                [
                    info.createInputItemHrid,
                    ...Object.values(info.addModifierInputMap || {}).map((i) => i?.itemHrid),
                ].filter(Boolean)
            ),
            crafted: both('crafted'),
            estimated: both('estimated'),
            belowAsk: both('belowAsk'),
        };
    }

    /** The solver problem for one target of a talisman */
    buildFor(talisman, { targets, need, high }, initData, { weights, coreWeights }) {
        return buildProblem({
            talismanTypeHrid: talisman.talismanTypeHrid,
            lineCount: (talisman.modifiers || []).length,
            targets,
            need,
            high,
            info: initData.talismanInfo,
            modifierDetailMap: initData.talismanModifierDetailMap,
            weights,
            addLine: { coreWeights },
        });
    }

    /** Work out (or look up) the advice and write it, touching the DOM only when the text changes */
    update(talisman, initData, window = {}) {
        const targets = this.getTargets(talisman);
        const need = this.getNeed(talisman);
        const high = this.getHigh(talisman);
        this.syncNeedUi(talisman);
        this.syncHighUi(talisman, Number(initData.talismanInfo.maxGrade) || 6);
        const info = initData.talismanInfo;
        const inputs = this.planInputs(initData);
        const { weights, scale, prices, coreHrids, coreWeights } = inputs;
        const build = this.buildFor(talisman, { targets, need, high }, initData, inputs);
        this.checkTargetList(talisman, inputs);
        // A clamp in any line count planned shows: the lowest grade levels of them
        const layers = build.status === 'ok' ? [build.problem, ...(build.problem.layers || [])] : [];
        const clamped = layers.filter((l) => l.gradeClamped);
        const result = {
            build,
            advice: null,
            scale,
            prices,
            crafted: inputs.crafted,
            estimated: inputs.estimated,
            belowAsk: inputs.belowAsk,
            reference: referenceOrb(info, weights),
            mutationUsed: true,
            gradeClamped: clamped.length > 0,
            clampGrade: clamped.length > 0 ? Math.min(...clamped.map((l) => l.G)) : layers[0]?.G || 0,
            addLeftOut: build.status === 'ok' && build.problem.addLeftOut === true,
        };

        // Hard rules first, on the raw lines, whatever the solver says. A target too big to solve can still be met
        // already, or by the pending roll: that is judged on the lines alone
        const judgeable = build.status === 'ok' || (build.status === 'impossible' && build.reason === 'tooManyStates');
        const pending = Array.isArray(talisman.pendingModifiers) && talisman.pendingModifiers.length > 0;
        if (judgeable && pending && meetsTarget(talisman.pendingModifiers, targets, need, high)) {
            result.advice = { status: 'accept', met: true, counts: {} };
        } else if (judgeable && meetsTarget(talisman.modifiers, targets, need, high)) {
            result.advice = pending ? { status: 'discard', counts: {} } : { status: 'met', counts: {} };
        } else if (build.status === 'ok') {
            // Which adds are weighed (priced) changes the moves the solution can name, so it is part of the shape
            const addShape = (build.problem.adds || []).map((a) => (a.weight > 0 ? 1 : 0));
            const shape = JSON.stringify([
                talisman.talismanTypeHrid,
                build.problem.n,
                targets,
                build.problem.need,
                build.problem.high || null,
                ...(addShape.length ? [addShape] : []),
            ]);
            const key = JSON.stringify([shape, weights, ...(addShape.length ? [coreWeights] : [])]);
            let solution = this.solutions.get(key) || this.solvedLayer(build.problem);
            if (solution && !this.solutions.has(key)) {
                // A layer of a cached solve (one line fewer, before the add): kept under its own key, which holds no
                // more memory while the solve it belongs to is cached
                this.remember(key, shape, solution);
            }
            if (!solution) {
                this.startSolve(key, shape, build.problem);
                // Until the new prices are solved, the last solution for this target stands, marked as updating
                solution = this.latest.get(shape);
                result.updating = !!solution;
            }
            if (solution) {
                result.advice = advise(solution, talisman, targets, need);
                result.mutationUsed = solution.mutationUsed;
                result.luck = this.luckFor({ key, solution, talisman, targets, need, result });
            }
        }

        const names = {
            item: (hrid) => initData.itemDetailMap?.[hrid]?.name || hrid,
            modifier: (hrid) => talismanLineName(hrid, initData.talismanModifierDetailMap),
            lineCount: (talisman.modifiers || []).length,
            maxLines: Number(info.maxModifierCount) || 4,
            isCore: (hrid) => coreHrids.has(hrid),
            // The window's own count of what the player holds; null while it cannot say (never read as zero)
            have: (hrid) => inventoryCount(window.instance, hrid),
        };
        const text = describeAdvice(result, names);
        const moveEl = this.panel?.querySelector(`.${PANEL_CLASS}-move`);
        const detailEl = this.panel?.querySelector(`.${PANEL_CLASS}-detail`);
        const detailText = text.detail.join('\n');
        if (moveEl && moveEl.textContent !== text.move) moveEl.textContent = text.move;
        if (detailEl && detailEl.textContent !== detailText) detailEl.textContent = detailText;
        this.updateStep(talisman, result.advice, names, window);
    }

    /**
     * The highlight and the "Do next step" button for the advice just drawn. A press in flight ends here when the
     * talisman it was made on has changed.
     */
    updateStep(talisman, advice, names, { modal = null, instance = null } = {}) {
        const key = this.targetKey(talisman);
        const snapshot = snapshotOf(talisman);
        const changed = this.lastSeen?.key === key && this.lastSeen.snapshot !== snapshot;
        this.lastSeen = { key, snapshot };
        if (this.pressing && this.pressing.key === key && this.pressing.snapshot !== snapshot) {
            this.stepStatus = this.pressing.label ? `Done — ${this.pressing.label}.` : '';
            this.cancelPress();
        } else if (changed) {
            // The talisman moved on (a manual press, another tab): an old step message no longer applies
            this.stepStatus = '';
        }
        const actionable =
            !!advice && (advice.status === 'move' || advice.status === 'accept' || advice.status === 'discard');
        this.stepContext = actionable ? { key, snapshot, advice, names, modal, instance } : null;

        // The highlight, redrawn from scratch every time
        if (actionable && modal && instance)
            markElements(advisedElements(advice, scanControls(modal, instance), instance));
        else clearMarks();
        this.refreshStepUi();
    }

    /** Button state and status line, from the current context and press */
    refreshStepUi() {
        const button = this.panel?.querySelector(`.${PANEL_CLASS}-do`);
        const status = this.panel?.querySelector(`.${PANEL_CLASS}-status`);
        if (!button || !status) return;
        const context = this.stepContext;
        let text = this.stepStatus;
        let disabled = !!this.pressing;
        if (!context) {
            button.style.display = 'none';
        } else {
            button.style.display = '';
            const item = itemFor(context.advice);
            const add =
                context.advice.status === 'move' && context.advice.move?.kind === 'add' ? context.advice.move : null;
            if (add) {
                // Nothing to press: say what to do, and whether the cores are there
                disabled = true;
                const have = inventoryCount(context.instance, add.itemHrid);
                text =
                    have !== null && have < add.count
                        ? `${ADD_MANUAL_TEXT} Needs ${add.count} ${context.names.item(add.itemHrid)}; you have ${have}.`
                        : ADD_MANUAL_TEXT;
            } else if (!this.pressing && item && inventoryCount(context.instance, item) === 0) {
                disabled = true;
                text = `No ${context.names.item(item)} in inventory`;
            }
            if (this.pressing) text = this.pressing.confirming ? CONFIRM_TEXT : 'Waiting for the game…';
        }
        if (button.disabled !== disabled) button.disabled = disabled;
        if (status.textContent !== text) status.textContent = text;
    }

    /** One press: exactly one game action, never repeated, never continued on its own */
    doNextStep() {
        if (this.pressing || !this.stepContext || !this.initialized) return;
        const context = this.stepContext;
        // Taken before anything is sent, so a second click in the same instant finds a press in flight
        const pressing = { key: context.key, snapshot: context.snapshot, label: '', timer: null };
        this.pressing = pressing;
        this.refreshStepUi();
        // Out of our own click's dispatch: the game's handlers (and any dialog they open) never see our click
        pressing.timer = setTimeout(() => this.settle(pressing, context, () => performStep(context)), 0);
    }

    /** Act on what a press attempt returned: wait for Reroll to enable, wait for the game, or report */
    settle(pressing, context, attempt, tries = 0) {
        if (this.pressing !== pressing) return; // dropped: target, talisman or window changed
        let outcome;
        try {
            outcome = attempt();
        } catch (error) {
            console.error('[TalismanRerollAdvisor] Doing the next step failed:', error);
            outcome = { status: 'notFound', message: 'Could not do this step; press the marked game button yourself.' };
        }
        if (outcome.status === 'awaitReroll') {
            const wait = pressing.rerollWait || { before: outcome.before ?? null, wasSelected: !!outcome.wasSelected };
            pressing.rerollWait = wait;
            if (tries >= REROLL_WAIT_TRIES) {
                // Enabled but the handler never changed: the game may keep one handler; press it anyway
                outcome = pressReroll(context);
                if (outcome.status !== 'sent') {
                    this.pressing = null;
                    this.stepStatus = outcome.message || '';
                    this.refreshStepUi();
                    return;
                }
            } else {
                pressing.timer = setTimeout(
                    () => this.settle(pressing, context, () => this.rerollAttempt(context, wait), tries + 1),
                    REROLL_WAIT_MS
                );
                this.refreshStepUi();
                return;
            }
        }
        if (outcome.status === 'sent') {
            pressing.label = outcome.label;
            pressing.sentAt = Date.now();
            this.stepStatus = '';
            this.watchPress(pressing, context);
        } else {
            this.pressing = null;
            this.stepStatus = outcome.message || '';
        }
        this.refreshStepUi();
    }

    /** A later look at the Reroll button: not yet re-rendered with the chosen orb waits another frame */
    rerollAttempt(context, wait) {
        const state = rerollReady(context, wait);
        if (state === 'waiting') return { status: 'awaitReroll' };
        // 'missing' and 'ready' alike: pressReroll re-finds the live button and says what it found
        return pressReroll(context);
    }

    /**
     * Wait for the game's answer. While the game's own confirm dialog is open there is no timeout; once it closes
     * (or if none opened) a press with no change to the talisman is reported as refused.
     */
    watchPress(pressing, { modal, instance }) {
        let quietSince = Date.now();
        // The window's own controls, once: a dialog holding one of them is the window's, not a game confirm
        const controls = modal && instance ? scanControls(modal, instance) : {};
        const own = [controls.reroll, controls.useNew, controls.keep, controls.unlock, controls.picker];
        const tick = () => {
            if (this.pressing !== pressing) return;
            const confirming = confirmDialogOpen(modal, own);
            if (confirming) {
                quietSince = Date.now();
                pressing.confirming = true;
            } else if (pressing.confirming) {
                pressing.confirming = false;
                quietSince = Date.now();
            }
            const limit = pressing.sawConfirm || confirming ? CONFIRM_GRACE_MS : PRESS_TIMEOUT_MS;
            if (confirming) pressing.sawConfirm = true;
            if (!confirming && Date.now() - quietSince >= limit) {
                this.pressing = null;
                this.stepStatus = REFUSED_TEXT;
                this.refreshStepUi();
                return;
            }
            this.refreshStepUi();
            pressing.timer = setTimeout(tick, PRESS_TICK_MS);
        };
        pressing.timer = setTimeout(tick, PRESS_TICK_MS);
    }

    /**
     * The layer of a cached solve that is exactly this problem: after an add, the line count above was already solved
     * as part of the plan. Exact means the same target, orbs, grade levels and adds above this line count.
     * @param {Object} problem
     * @returns {Object|null}
     */
    solvedLayer(problem) {
        const signature = (p, n) =>
            JSON.stringify([
                n,
                p.G,
                p.need,
                p.high || null,
                p.maxGrade,
                p.wanted,
                p.junkWeight,
                p.junkCount,
                p.orbs,
                p.binding,
                p.focusMult,
                (p.adds || []).filter((a) => a.line > n),
                (p.layers || []).filter((l) => l.n > n),
            ]);
        const wanted = signature(problem, problem.n);
        for (const cached of this.solutions.values()) {
            for (let layer = cached.upper; layer; layer = layer.upper) {
                if (layer.problem.n === problem.n && signature(layer.problem, problem.n) === wanted) return layer;
            }
        }
        return null;
    }

    /** Cache a solution (the oldest entries go past CACHE_LIMIT) */
    remember(key, shape, solution) {
        this.solutions.delete(key);
        if (this.solutions.size >= CACHE_LIMIT) this.solutions.delete(this.solutions.keys().next().value);
        this.solutions.set(key, solution);
        this.latest.delete(shape);
        if (this.latest.size >= CACHE_LIMIT) this.latest.delete(this.latest.keys().next().value);
        this.latest.set(shape, solution);
    }

    /**
     * "Suggest": fill the lines from the last saved ranking of this talisman type. The dropdowns change only here, on
     * the press, and only when there is something to aim for; every other ending says why in the note.
     */
    async suggest({ modal, talisman, panel, fillRows, button, noteEl }) {
        if (!this.initialized || button.disabled) return;
        const latest = this.currentTalisman(modal) || talisman;
        const characterId = dataManager.getCurrentCharacterId?.();
        const press = (this.suggestPress = (this.suggestPress || 0) + 1);
        button.disabled = true;
        noteEl.textContent = 'Looking for your last ranking…';
        let load;
        try {
            load = await loadRankingRecord(characterId, latest.talismanTypeHrid);
        } catch (error) {
            console.error('[TalismanRerollAdvisor] Reading the saved ranking failed:', error);
            load = { status: 'unreadable' };
        }
        // After the await: the window, the talisman and the character must be the ones the press was made on
        if (
            !this.initialized ||
            this.panel !== panel ||
            this.suggestPress !== press ||
            dataManager.getCurrentCharacterId?.() !== characterId
        ) {
            button.disabled = false;
            if (this.panel !== panel) noteEl.textContent = '';
            return;
        }
        button.disabled = false;
        try {
            const initData = dataManager.getInitClientData?.() || {};
            const now = this.currentTalisman(modal) || latest;
            const optionHrids = Object.values(initData.talismanModifierDetailMap || {})
                .filter((d) => d.talismanTypeHrid === now.talismanTypeHrid)
                .map((d) => d.hrid);
            const suggestion = suggestTargets(load, {
                typeHrid: now.talismanTypeHrid,
                optionHrids,
                modifierDetailMap: initData.talismanModifierDetailMap,
                lineCount: (now.modifiers || []).length,
                maxGrade: Number(initData.talismanInfo?.maxGrade) || 6,
                queue: dataManager.getCurrentActions?.() || [],
                actionName: (hrid) => initData.actionDetailMap?.[hrid]?.name,
            });
            if (suggestion.status === 'ok') {
                fillRows(suggestion.targets);
                this.setTargets(talisman, suggestion.targets, suggestion.need, null);
            }
            noteEl.textContent = suggestion.note;
            this.dropTargetList();
            if (suggestion.status !== 'ok') return;
            try {
                await this.listTargets(now, load.record, optionHrids, initData);
            } catch (error) {
                console.error('[TalismanRerollAdvisor] Listing targets failed:', error);
                if (this.panel === panel) this.dropTargetList('Could not work out the list of targets.');
            }
        } catch (error) {
            console.error('[TalismanRerollAdvisor] Suggesting lines failed:', error);
            noteEl.textContent = 'Could not work out a suggestion.';
        }
    }

    /** Stop working out the list of targets and take it off the panel */
    dropTargetList(note = '') {
        if (this.targetList) this.targetList.stopped = true;
        this.targetList = null;
        const el = this.panel?.querySelector(`.${PANEL_CLASS}-targets`);
        if (el && (note || el.firstChild)) el.replaceChildren(...(note ? [note] : []));
    }

    /** Everything the plans behind a list stand on: the talisman as it is and the rounded prices */
    targetListSignature(talisman, { weights, coreWeights }) {
        return JSON.stringify([this.targetKey(talisman), snapshotOf(talisman), weights, coreWeights]);
    }

    /**
     * A list for a talisman or prices that have moved on is taken away, never left with old costs. A price change too
     * small to change a plan only redraws the coins, as the panel does with its own figure.
     */
    checkTargetList(talisman, inputs) {
        const list = this.targetList;
        if (!list) return;
        if (list.signature === this.targetListSignature(talisman, inputs)) {
            const moved = JSON.stringify(list.inputs) !== JSON.stringify(inputs);
            list.inputs = inputs;
            if (moved) list.redraw?.();
            return;
        }
        this.dropTargetList('The talisman or the prices changed. Press Suggest for a new list of targets.');
    }

    /**
     * "Suggest", second half: what other targets from the same ranking would gain and cost from here, one solve each.
     * Runs beside the panel's own solve and keeps only the figures.
     */
    async listTargets(talisman, record, optionHrids, initData) {
        const el = this.panel?.querySelector(`.${PANEL_CLASS}-targets`);
        if (!el) return;
        const inputs = this.planInputs(initData);
        const list = { signature: this.targetListSignature(talisman, inputs), inputs, stopped: false };
        this.targetList = list;
        const info = initData.talismanInfo;
        const lineCount = (talisman.modifiers || []).length;
        const maxGrade = Number(info.maxGrade) || 6;
        const { options, unranked, unreal, ungraded } = targetOptions(record, {
            modifiers: talisman.modifiers,
            maxGrade,
            modifierDetailMap: initData.talismanModifierDetailMap,
            optionHrids,
            fits: (pool, high) =>
                targetStates(lineCount, pool, initData.talismanModifierDetailMap, maxGrade, high).states <= MAX_STATES,
        });
        if (options.length === 0) {
            el.textContent = ungraded
                ? 'That ranking does not say what each grade is worth. Run it again to compare targets.'
                : 'No target from that ranking beats what this talisman holds now.';
            return;
        }
        const freshCounts = freshCores(info, lineCount);
        const coreValue = weighedSum(freshCounts, inputs.coreWeights);
        const costed = [];
        let failed = 0;
        // The panel's own solve for the suggested target goes first: the worker takes one at a time, in order
        el.textContent = `Working out what each target costs: 1 of ${options.length}…`;
        await new Promise((resolve) => setTimeout(resolve, RENDER_DEBOUNCE_MS + 20));
        if (list.stopped) return;
        for (const [i, target] of options.entries()) {
            el.textContent = `Working out what each target costs: ${i + 1} of ${options.length}…`;
            const build = this.buildFor(talisman, target, initData, inputs);
            const solution = build.status === 'ok' ? await this.solveAside(build.problem, () => list.stopped) : null;
            if (list.stopped) return;
            const advice = solution ? advise(solution, talisman, target.targets, target.need) : null;
            if (!advice || !Number.isFinite(advice.value) || advice.addRequired) {
                failed++;
                continue;
            }
            if (advice.status === 'met') continue;
            const fresh = coreValue === null ? Infinity : coreValue + freshTalismanCost(solution).value;
            costed.push({
                ...target,
                value: advice.value,
                counts: advice.counts || {},
                // Grades cut short or Mutation left out: the true cost can only be lower
                upTo: solution.problem.gradeClamped === true || solution.mutationUsed === false,
                newIsCheaper: coreValue === null ? null : fresh < advice.value,
            });
        }
        const shown = {
            rows: worthShowing(costed),
            failed,
            unranked,
            unreal,
            freshCounts,
            reference: referenceOrb(info, inputs.weights),
            itemName: (hrid) => initData.itemDetailMap?.[hrid]?.name || hrid,
            lineName: (hrid) => talismanLineName(hrid, initData.talismanModifierDetailMap),
            metric: record.metricLabel || record.metricKey || '',
        };
        list.redraw = () => this.drawTargetList(el, talisman, shown, list.inputs);
        list.redraw();
    }

    /** One solve outside the panel's own: in the worker when there is one, else in slices here. Null when stopped */
    async solveAside(problem, stopped) {
        if (this.solveWorker === undefined) this.solveWorker = createOrbCostWorker({ idleMs: WORKER_IDLE_MS });
        if (this.solveWorker) {
            try {
                const reply = await this.solveWorker.request({ op: 'solve', problem }, stopped);
                if (stopped()) return null;
                if (reply.result) return unpackSolution(reply.result);
            } catch (error) {
                console.warn('[TalismanRerollAdvisor] Costing a target in the page, the worker failed:', error);
            }
        }
        const runner = solveSteps(problem);
        let started = Date.now();
        let step = runner.next();
        while (!step.done) {
            if (Date.now() - started >= SLICE_MS) {
                await new Promise((resolve) => setTimeout(resolve, 0));
                if (stopped()) return null;
                started = Date.now();
            }
            step = runner.next();
        }
        return step.value;
    }

    /** The finished list: target, gain, cost, gain per 1B and a button that aims at it */
    drawTargetList(el, talisman, shown, inputs) {
        const { failed, unranked, unreal, freshCounts, reference, itemName, lineName, metric } = shown;
        const rows = shown.rows.map((row) => ({ ...row, coins: coinCost(row.counts, inputs.prices) }));
        const coreCoins = coinCost(freshCounts, inputs.prices);
        if (rows.length === 0) {
            el.textContent =
                failed > 0
                    ? 'The targets from that ranking could not be costed.'
                    : 'Every target there is already met.';
            return;
        }
        const signed = (value) => (value < 0 ? '−' : '+') + formatGain(Math.abs(value));
        const gainText = (pct, raw) => (pct === null ? signed(raw) : `${signed(pct)}%`);
        const table = document.createElement('table');
        table.style.cssText = 'width:100%;border-collapse:collapse';
        const cell = (tag, text, left = false) => {
            const td = document.createElement(tag);
            td.textContent = text;
            td.style.cssText = `padding:2px 4px;text-align:${left ? 'left' : 'right'};font-weight:${tag === 'th' ? 'bold' : 'normal'}${left || tag === 'th' ? '' : ';white-space:nowrap'}`;
            return td;
        };
        const head = document.createElement('tr');
        head.append(
            cell('th', 'Target', true),
            cell('th', 'Gain'),
            cell('th', 'Cost'),
            cell('th', 'Gain per 1B'),
            cell('th', '')
        );
        table.appendChild(head);
        for (const row of rows) {
            const tr = document.createElement('tr');
            const name = cell('td', row.label, true);
            name.title = row.targets.map((t) => `${lineName(t.hrid)}${t.required ? ' (required)' : ''}`).join(', ');
            const gain = cell('td', gainText(row.gainPct, row.gain));
            gain.title = `At least ${gainText(row.leastPct, row.least)} with the poorest of these lines.`;
            const free = !(row.value > 0);
            const amount =
                row.coins !== null
                    ? formatCoins(row.coins)
                    : `${formatCount(row.value / (reference?.weight || 1))} ${reference ? itemName(reference.hrid) : ''}`;
            const cost = cell('td', free ? 'use new roll' : `${row.upTo ? 'up to ' : ''}${amount}`);
            const perBillion = !free && row.coins > 0 ? 1e9 / row.coins : null;
            const per = cell(
                'td',
                perBillion === null
                    ? '–'
                    : (row.upTo ? '≥' : '') +
                          gainText(row.gainPct === null ? null : row.gainPct * perBillion, row.gain * perBillion).slice(
                              1
                          )
            );
            const press = document.createElement('td');
            const aim = document.createElement('button');
            aim.type = 'button';
            aim.className = `${PANEL_CLASS}-aim`;
            aim.textContent = 'Aim';
            aim.style.whiteSpace = 'nowrap';
            aim.addEventListener('click', () => {
                this.fillRows?.(row.targets);
                this.setTargets(talisman, row.targets, row.need, row.high);
                // The note described the target just replaced
                this.noteSuggestion(`Aiming at: ${row.label}.`);
            });
            press.appendChild(aim);
            tr.append(name, gain, cost, per, press);
            table.appendChild(tr);
        }
        const notes = [];
        const cores = coreCoins === null ? '' : ` (${formatCoins(coreCoins)} in cores)`;
        const better = rows.filter((row) => row.newIsCheaper === true);
        if (rows.every((row) => row.newIsCheaper === false)) {
            notes.push(`Reroll this one: cheaper than a new talisman${cores}.`);
        } else if (better.length === rows.length) {
            notes.push(`A new talisman with as many lines${cores} is expected to cost less than rerolling this one.`);
        } else if (better.length > 0) {
            notes.push(
                `A new talisman${cores} is expected to cost less than rerolling this one for: ${better.map((row) => row.label).join('; ')}.`
            );
        }
        if (rows.some((row) => row.coins === null)) {
            notes.push('Not every orb has a price, so costs are in orbs and there is no gain per 1B.');
        }
        if (rows[0].gainPct === null && metric) notes.push(`Gains are in ${metric}.`);
        if (inputs.belowAsk.length > 0) notes.push('Prices follow your Buy setting, so your orders must wait to fill.');
        // The new talisman's cores count too: their price decides the comparison above
        const guessed = (inputs.estimated || []).filter(
            (hrid) => freshCounts?.[hrid] > 0 || rows.some((row) => row.counts?.[hrid] > 0)
        );
        if (guessed.length > 0) {
            notes.push(
                `Estimated, since nobody sells one of the ingredients: ${guessed.map(itemName).join(', ')} (usual price used).`
            );
        }
        if (unranked > 0) {
            notes.push(
                `${unranked} of this talisman's lines ${unranked === 1 ? 'is' : 'are'} not in the ranking and count${unranked === 1 ? 's' : ''} as nothing.`
            );
        }
        if (unreal > 0) {
            notes.push(
                `${unreal} of this talisman's lines ${unreal === 1 ? 'uses' : 'use'} an item with no price, so ${unreal === 1 ? 'its' : 'their'} gain counts as nothing and the gains here are too high.`
            );
        }
        if (failed > 0) notes.push(`${failed} target${failed === 1 ? '' : 's'} could not be costed.`);
        const noteEl = document.createElement('div');
        noteEl.style.cssText = 'margin-top:2px;opacity:0.85';
        noteEl.textContent = notes.join(' ');
        el.replaceChildren(table, noteEl);
    }

    /**
     * Solve in a worker, or in slices on the page where none can run; a newer request replaces an older one.
     */
    startSolve(key, shape, problem) {
        if (this.running?.key === key) return;
        // A new solve is for a new target or new prices: a luck simulation under way played the old one
        this.cancelLuck();
        if (this.sliceTimer) clearTimeout(this.sliceTimer);
        this.sliceTimer = null;
        const job = { key };
        this.running = job;
        if (this.solveWorker === undefined) this.solveWorker = createOrbCostWorker({ idleMs: WORKER_IDLE_MS });
        if (this.solveWorker) this.solveInWorker(job, shape, problem);
        else this.solveInPage(job, shape, problem);
    }

    /** One solve in the worker; a worker that fails is given up and the page solves instead */
    async solveInWorker(job, shape, problem) {
        const dropped = () => this.running !== job || !this.initialized;
        const worker = this.solveWorker;
        let reply;
        let solution = null;
        try {
            reply = await worker.request({ op: 'solve', problem }, dropped);
            if (reply.result && !dropped()) solution = unpackSolution(reply.result);
        } catch (error) {
            reply = { error: String(error?.message || error) };
        }
        if (reply.error) {
            console.warn('[TalismanRerollAdvisor] Solving in the page, the worker failed:', reply.error);
            worker.dispose();
            if (this.solveWorker === worker) this.solveWorker = null;
        }
        if (dropped()) return;
        if (!solution) {
            this.solveInPage(job, shape, problem);
            return;
        }
        this.running = null;
        this.remember(job.key, shape, solution);
        this.schedule();
    }

    /** One solve on the page's thread, in slices so the window stays responsive */
    solveInPage(job, shape, problem) {
        const runner = solveSteps(problem);
        const slice = () => {
            this.sliceTimer = null;
            if (this.running !== job || !this.initialized) return;
            const started = Date.now();
            try {
                let step = runner.next();
                while (!step.done && Date.now() - started < SLICE_MS) step = runner.next();
                if (step.done) {
                    this.running = null;
                    this.remember(job.key, shape, step.value);
                    this.schedule();
                    return;
                }
            } catch (error) {
                console.error('[TalismanRerollAdvisor] Solving failed:', error);
                this.running = null;
                return;
            }
            this.sliceTimer = setTimeout(slice, 0);
        };
        this.sliceTimer = setTimeout(slice, 0);
    }

    /**
     * The luck range for the advice just worked out: the cached played-out strategy, or a simulation started now (its
     * line appears when it finishes). Null while it runs and wherever the model cannot be followed: a grade range
     * clamped lower, Mutation left out, a stale solution, a move that is not an orb, or nothing left to do.
     */
    luckFor({ key, solution, talisman, targets, need, result }) {
        const advice = result.advice;
        if (result.updating || result.gradeClamped || result.mutationUsed === false) return null;
        if (!advice || !['move', 'accept', 'discard'].includes(advice.status)) return null;
        if ((advice.status === 'accept' && advice.met) || !(advice.value > 0) || !Number.isFinite(advice.value)) {
            return null;
        }
        // Everything that changes a run: the character and talisman, the solution (target, K, weights) and the lines
        // the run starts from, a pending roll and the lock included
        const luckKey = JSON.stringify([this.targetKey(talisman), key, snapshotOf(talisman)]);
        const played = this.luck.get(luckKey);
        if (!played) {
            this.startLuck(luckKey, { solution, talisman, targets, need });
            return null;
        }
        if (played.status !== 'ok') return null;
        const coinsShown = coinCost(advice.counts || {}, result.prices) !== null;
        return luckSummary(played, {
            prices: coinsShown ? result.prices : null,
            referenceWeight: result.reference?.weight > 0 ? result.reference.weight : 0,
        });
    }

    /** Play the strategy out in slices so the window stays responsive; a newer request replaces an older one */
    startLuck(luckKey, { solution, talisman, targets, need }) {
        if (this.luckRunning?.key === luckKey) return;
        // Not tried again after it ended without a range (one entry per state, so a press moves on to a new one)
        this.cancelLuck();
        const characterId = dataManager.getCurrentCharacterId?.();
        const runner = simulateLuck({
            solution,
            talisman: {
                modifiers: (talisman.modifiers || []).map((m) => ({ hrid: m.hrid, grade: m.grade })),
                pendingModifiers: (talisman.pendingModifiers || []).map((m) => ({ hrid: m.hrid, grade: m.grade })),
                lockedModifierHrid: talisman.lockedModifierHrid || '',
            },
            targets: targets.map((t) => ({ ...t })),
            need,
            seed: seedFrom(luckKey),
        });
        const job = { key: luckKey, runner };
        this.luckRunning = job;
        const slice = () => {
            this.luckTimer = null;
            if (this.luckRunning !== job || !this.initialized) return;
            // A character switch while it ran: nothing of it is kept
            if (dataManager.getCurrentCharacterId?.() !== characterId) {
                this.luckRunning = null;
                return;
            }
            const started = Date.now();
            try {
                let step = runner.next();
                while (!step.done && Date.now() - started < SLICE_MS) step = runner.next();
                if (step.done) {
                    this.luckRunning = null;
                    this.luck.delete(luckKey);
                    if (this.luck.size >= LUCK_CACHE_LIMIT) this.luck.delete(this.luck.keys().next().value);
                    this.luck.set(luckKey, step.value);
                    this.schedule();
                    return;
                }
            } catch (error) {
                console.error('[TalismanRerollAdvisor] Luck range failed:', error);
                this.luckRunning = null;
                this.luck.set(luckKey, { status: 'omitted', reason: 'error' });
                return;
            }
            this.luckTimer = setTimeout(slice, 0);
        };
        this.luckTimer = setTimeout(slice, 0);
    }

    /** Take the panel out and forget work in progress (targets are kept for the session) */
    clear() {
        if (this.renderTimer) {
            clearTimeout(this.renderTimer);
            this.renderTimer = null;
        }
        if (this.sliceTimer) {
            clearTimeout(this.sliceTimer);
            this.sliceTimer = null;
        }
        this.running = null;
        this.cancelLuck();
        this.dropTargetList();
        this.cancelPress();
        this.stepContext = null;
        this.lastSeen = null;
        this.stepStatus = '';
        clearMarks();
        for (const el of document.querySelectorAll(`.${PANEL_CLASS}`)) el.remove();
        this.panel = null;
        this.panelTalismanKey = null;
    }

    disable() {
        try {
            for (const [event, handler] of Object.entries(this._handlers)) dataManager.off(event, handler);
            this._handlers = {};
            this.stopPriceWatch();
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }
            this.unwatch();
            this.clear();
            this.solveWorker?.dispose();
            this.solveWorker = undefined;
        } catch (error) {
            console.error('[TalismanRerollAdvisor] Disable failed part-way:', error);
        } finally {
            this.solutions = new Map();
            this.latest = new Map();
            this.luck = new Map();
            // targets, needs and highs stay: they are keyed by character and talisman, so a switch that runs disable()
            // and then initializes again for the next character must not lose the first character's choices
            this.initialized = false;
        }
    }
}

const talismanRerollAdvisor = new TalismanRerollAdvisor();

/**
 * Hand the reroll advisor a target for a talisman (see {@link TalismanRerollAdvisor#aimAt}). Another bundle reaches
 * the same singleton through `Toolasha.Guild.talismanRerollAdvisor.aimAt`.
 * @param {number|string} talismanId
 * @param {Array<{hrid: string, minGrade: number}>} targets
 * @param {number|null} [need] - How many of the targets are needed (default: all of them)
 * @param {{count: number, grade: number}|null} [high] - How many of them at a higher grade (default: none)
 * @returns {boolean}
 */
export function setRerollTarget(talismanId, targets, need, high) {
    return talismanRerollAdvisor.aimAt(talismanId, targets, need, high);
}

export default talismanRerollAdvisor;
