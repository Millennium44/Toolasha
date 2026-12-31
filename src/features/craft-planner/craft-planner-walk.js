/**
 * The Craft Planner's walk: the gathering it is short of, then the crafts that can be queued, one at a time through
 * the Crafting Plan's guided walk.
 *
 * The walk opens the action and types the count; the press that queues it is the player's. After each step is queued
 * or skipped the plan is built again from the real queue, leaving out every action already visited, so a skipped or
 * short step is never counted on and each action is offered once. A gathering step is a craft step to the guided walk:
 * open the action, type the count, wait for the queued row.
 */

import dataManager from '../../core/data-manager.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import craftingPlanWalk from '../crafting-plan/crafting-plan-walk.js';
import { buildCraftPlan, queueBlockerLine, readCraftPlanState } from './craft-plan.js';
import { gatherSteps, gatherYield } from './craft-planner-gather.js';

export const CRAFT_PLANNER_STARTER = 'craft-planner';
/** Waiting crafts named in the end line before "and N more" */
const NAMED_WAITING = 3;

/** The end line left in the bar by the last walk of ours */
let lastLine = '';

/**
 * The plan's craft steps that can be queued now, in order.
 * @param {Object} plan - From `buildCraftPlan`
 * @returns {Array<Object>}
 */
export const walkableSteps = (plan) => plan.steps.filter((step) => step.queueable > 0);

const itemName = (itemHrid) => dataManager.getInitClientData()?.itemDetailMap?.[itemHrid]?.name || 'Unknown item';

/** A plan step as a step of the guided walk */
function walkStep({ itemHrid, actionHrid, queueable }) {
    const action = dataManager.getInitClientData().actionDetailMap[actionHrid];
    const perCraft = action.outputItems?.find((output) => output.itemHrid === itemHrid)?.count || 1;
    const name = itemName(itemHrid);
    const count = formatWithSeparator(queueable);
    return {
        key: `craft:${actionHrid}`,
        kind: 'craft',
        itemHrid,
        itemName: name,
        actionHrid,
        // Both are the count the box takes: `count` is what the queued row is checked against
        count: queueable,
        actions: queueable,
        verifyCount: true,
        upgradeItemHrid: action.upgradeItemHrid || null,
        perCraft,
        label:
            perCraft > 1
                ? `craft ${name}, count ${count} (makes ${formatWithSeparator(queueable * perCraft)})`
                : `craft ${count} ${name}`,
    };
}

/** `about 300 Egg and about 60 Wheat`: what a count of a gathering step is expected to keep */
function aboutYield(actionHrid, items, count) {
    const action = dataManager.getInitClientData().actionDetailMap[actionHrid];
    return items
        .map(({ itemHrid, odds }) => {
            const units = gatherYield(action, itemHrid, count, odds);
            return `about ${formatWithSeparator(units)} ${itemName(itemHrid)}`;
        })
        .join(' and ');
}

/** A gathering step of the guided walk */
function gatherWalkStep({ actionHrid, count, items }) {
    const name = dataManager.getInitClientData().actionDetailMap[actionHrid].name || 'Unknown action';
    return {
        key: `gather:${actionHrid}`,
        kind: 'craft',
        gather: items,
        itemName: items.map(({ itemHrid }) => itemName(itemHrid)).join(' and '),
        actionHrid,
        count,
        actions: count,
        verifyCount: true,
        // A count is not a number of items: a row kept with more is worded "count N"
        perCraft: Infinity,
        label: `gather at ${name}, count ${formatWithSeparator(count)} (${aboutYield(actionHrid, items, count)})`,
    };
}

/** A gathering step the game queued with no count: it never ends, so nothing after it gets a turn */
const endlessGather = (step) => step.gather && step.done && step.queuedCount === null;

/**
 * The steps to walk from what is queued now, with the actions already visited left unqueued: gathering first, then
 * the crafts that can be queued once it is. Every plan of the walk is given `buys`: without it the walk would make or
 * gather what the player chose to buy.
 * @param {Array<Object>} targets
 * @param {Array<Object>} [visited] - Steps of this walk already queued or skipped
 * @param {Object} [built] - The plan from what is queued now, when the caller has it already
 * @param {Set<string>} [buys] - Items bought rather than made
 * @returns {Array<Object>} Empty while the game is not loaded
 */
export function walkSteps(targets, visited = [], built = null, buys = new Set()) {
    if (visited.some(endlessGather)) return [];
    const skip = new Set(visited.map((step) => step.actionHrid));
    let plan = built || buildCraftPlan(targets, undefined, { skip, buys });
    const gameData = dataManager.getInitClientData();
    const gathers = gatherSteps(plan, gameData, skip);
    // Behind an endless row the gathering will bring nothing, so no craft is listed on the strength of it
    if (gathers.length && !plan.blockedLine) {
        const state = readCraftPlanState();
        const coming = new Map(state.coming);
        for (const { actionHrid, count, items } of gathers) {
            const action = gameData.actionDetailMap[actionHrid];
            for (const { itemHrid, odds } of items) {
                coming.set(itemHrid, (coming.get(itemHrid) || 0) + gatherYield(action, itemHrid, count, odds));
            }
        }
        plan = buildCraftPlan(targets, { ...state, coming }, { skip, buys });
    }
    return [...gathers.map(gatherWalkStep), ...walkableSteps(plan).map(walkStep)];
}

/** What a queued step will make, as `30 Torch` */
function queuedName({ gather, actionHrid, queuedCount, itemName: name, perCraft }) {
    if (queuedCount === null) return gather ? `${name} with no count` : `∞ ${name}`;
    if (gather) return aboutYield(actionHrid, gather, queuedCount);
    return `${formatWithSeparator(queuedCount * perCraft)} ${name}`;
}

/** What still keeps a material from being covered, '' for one the walk has said already */
function materialWaits(row, plan, visited) {
    const gameData = dataManager.getInitClientData();
    const name = itemName(row.itemHrid);
    const step = visited.find((done) => done.actionHrid === row.actionHrid);
    if (step?.skipped || (step && endlessGather(step))) return '';
    if (!row.actionHrid) return `${name} is still to get`;
    if (row.level) {
        const skill = gameData.skillDetailMap?.[row.level.skillHrid]?.name || 'level';
        return `${name} needs ${skill} ${row.level.level}`;
    }
    if (row.levelUnknown) return `${name} is still to gather, its level is unknown`;
    if (!row.odds) return `${name} is still to gather, its rate is unknown`;
    if (plan.behind?.includes(row.actionHrid))
        return `${name} is queued behind an endless action, so it will not start`;
    return step ? `more ${name} can be gathered` : `${name} is still to gather`;
}

/** What the walk did not finish, each with what it waits for. Skipped steps are named apart */
function stillWaiting(targets, steps, buys) {
    const gameData = dataManager.getInitClientData();
    const left = new Set(steps.filter((step) => step.skipped).map((step) => step.actionHrid));
    const plan = buildCraftPlan(targets, undefined, { skip: new Set(steps.map((step) => step.actionHrid)), buys });
    const toBuy = new Set(plan.buy.filter((row) => row.short > 0).map((row) => row.itemHrid));
    const named = new Set();
    const done = new Set(steps.filter((step) => step.done).map((step) => step.itemName));
    const partName = (itemHrid) => {
        if (!toBuy.has(itemHrid)) return itemName(itemHrid);
        named.add(itemHrid);
        return `${itemName(itemHrid)} (to buy)`;
    };
    const crafts = plan.steps
        .filter((step) => !left.has(step.actionHrid))
        .map((step) => {
            const name = itemName(step.itemHrid);
            if (step.level) {
                const skill = gameData.skillDetailMap?.[step.level.skillHrid]?.name || 'level';
                return `${name} needs ${skill} ${step.level.level}`;
            }
            if (step.behind) return `${name} is queued behind an endless action, so it will not start`;
            if (step.waitsFor.length) {
                const parts = step.waitsFor.map(partName).join(' and ');
                // A part this walk queued is still being made, and a craft cannot be queued before it is held
                const coming = step.waitsFor.every((hrid) => done.has(itemName(hrid)) && !toBuy.has(hrid));
                return coming ? `${name} can be queued once you have ${parts}` : `${name} waits for ${parts}`;
            }
            return `more ${name} can be queued`;
        });
    const materials = [...plan.gather, ...plan.other]
        .filter((row) => row.short > 0)
        .map((row) => materialWaits(row, plan, steps))
        .filter(Boolean);
    // One no craft waits for: a target asks for it itself
    const buying = [...toBuy].filter((hrid) => !named.has(hrid)).map((hrid) => `${itemName(hrid)} is still to buy`);
    return [...crafts, ...materials, ...buying];
}

/** One line: what was queued, what was skipped and what still waits for what */
function endLine(targets, steps, warn, buys) {
    const queued = steps.filter((step) => step.done);
    const skipped = steps.filter((step) => step.skipped);
    const parts = [queued.length ? `Queued ✓ ${queued.map(queuedName).join(', ')}.` : 'Nothing queued.'];
    if (skipped.length) parts.push(`Skipped: ${skipped.map((step) => step.itemName).join(', ')}.`);

    let waiting = [];
    try {
        waiting = stillWaiting(targets, steps, buys);
    } catch (error) {
        console.error('[CraftPlanner] What still waits could not be worked out:', error);
    }
    if (waiting.length) {
        const more = waiting.length - NAMED_WAITING;
        const said = `${waiting.slice(0, NAMED_WAITING).join('; ')}${more > 0 ? `; and ${more} more` : ''}.`;
        parts.push(said[0].toUpperCase() + said.slice(1));
    }
    const blocked = queued.length ? queueBlockerLine() : '';
    if (blocked) parts.push(`⚠ ${blocked}`);
    if (warn) parts.push(`⚠ ${warn}`);
    lastLine = parts.join(' ');
    return lastLine;
}

/** Why a step has no count any more, when that is a purchase: `Lumber is on Buy now: skip this step` */
function boughtLine({ gather, itemHrid }, buys) {
    const items = gather ? gather.map((entry) => entry.itemHrid) : [itemHrid];
    const names = items.filter((hrid) => buys.has(hrid)).map(itemName);
    return names.length ? `${names.join(' and ')} ${names.length > 1 ? 'are' : 'is'} on Buy now: skip this step` : '';
}

/** What became of a walk's steps, for whoever asked for the walk. A count is in actions; null means endless */
function outcome(steps, line) {
    const said = (step, count) => ({
        itemHrid: step.gather ? step.gather[0].itemHrid : step.itemHrid,
        actionHrid: step.actionHrid,
        count,
        gather: Boolean(step.gather),
    });
    return {
        queued: steps.filter((step) => step.done).map((step) => said(step, step.queuedCount)),
        skipped: steps.filter((step) => step.skipped).map((step) => said(step, step.count)),
        line,
    };
}

/** Whether the running walk is this feature's */
export const isCraftWalkRunning = () => craftingPlanWalk.active && craftingPlanWalk.starter === CRAFT_PLANNER_STARTER;

/** The targets or what is bought have changed: our running walk, if any, follows */
export function refreshCraftWalk() {
    if (isCraftWalkRunning()) craftingPlanWalk.refresh();
}

/**
 * Walk the gathering the targets are short of and the crafts behind it.
 * @param {() => Array<Object>} targetsNow - The saved targets, asked again at each step
 * @param {() => Set<string>} buysNow - The items bought rather than made, asked again at each step too
 * @param {{onEnd?: (result: {queued: Array<Object>, skipped: Array<Object>, line: string}) => void}} [options]
 * @returns {boolean} False when there was nothing to walk or another walk is in the way
 */
export function startCraftWalk(targetsNow, buysNow, { onEnd = null } = {}) {
    const first = walkSteps(targetsNow(), [], null, buysNow());
    if (!first.length) return false;
    return craftingPlanWalk.start(first, CRAFT_PLANNER_STARTER, {
        replan: (visited) => walkSteps(targetsNow(), visited, null, buysNow()),
        nothingLine: (step) => boughtLine(step, buysNow()),
        endLine: (steps, warn) => endLine(targetsNow(), steps, warn, buysNow()),
        standing: queueBlockerLine,
        onEnd: onEnd && ((steps, line) => onEnd(outcome(steps, line))),
    });
}

/** End this feature's walk and take its end line down; another surface's walk is left alone */
export function stopCraftWalk() {
    const ours = craftingPlanWalk.active
        ? craftingPlanWalk.starter === CRAFT_PLANNER_STARTER
        : lastLine && craftingPlanWalk.message === lastLine;
    if (ours) craftingPlanWalk.stop('');
    lastLine = '';
}
