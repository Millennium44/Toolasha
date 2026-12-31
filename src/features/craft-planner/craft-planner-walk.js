/**
 * The Craft Planner's walk: the crafts that can be queued now, one at a time, through the Crafting Plan's guided walk.
 *
 * The walk opens the action and types the count; the press that queues it is the player's. After each step is queued
 * or skipped the plan is built again from the real queue, leaving out every action already visited, so a skipped or
 * short step is never counted on and each action is offered once.
 */

import dataManager from '../../core/data-manager.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import craftingPlanWalk from '../crafting-plan/crafting-plan-walk.js';
import { buildCraftPlan, queueBlockerLine } from './craft-plan.js';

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

/**
 * The plan from what is queued now, with some actions left unqueued. Every plan of the walk is given `buys`: without
 * it the walk would make what the player chose to buy.
 * @param {Set<string>} buys - Items bought rather than made
 * @returns {Object} With no steps while the game is not loaded
 */
function planWithout(targets, visited, buys) {
    const skip = new Set(visited.map((step) => step.actionHrid));
    return buildCraftPlan(targets, undefined, { skip, buys });
}

/** What a queued step will make, as `30 Torch` */
const queuedName = ({ queuedCount, itemName: name, perCraft }) =>
    `${queuedCount === null ? '∞' : formatWithSeparator(queuedCount * perCraft)} ${name}`;

/** The crafts the walk did not finish, each with what it waits for. Skipped ones are named apart */
function stillWaiting(targets, steps, buys) {
    const gameData = dataManager.getInitClientData();
    const left = new Set(steps.filter((step) => step.skipped).map((step) => step.actionHrid));
    const plan = planWithout(targets, steps, buys);
    const toBuy = new Set(plan.buy.filter((row) => row.short > 0).map((row) => row.itemHrid));
    const partName = (itemHrid) => `${itemName(itemHrid)}${toBuy.has(itemHrid) ? ' (to buy)' : ''}`;
    return plan.steps
        .filter((step) => !left.has(step.actionHrid))
        .map((step) => {
            const name = itemName(step.itemHrid);
            if (step.level) {
                const skill = gameData.skillDetailMap?.[step.level.skillHrid]?.name || 'level';
                return `${name} needs ${skill} ${step.level.level}`;
            }
            if (step.behind) return `${name} is queued behind an endless action, so it will not start`;
            if (step.waitsFor.length) return `${name} waits for ${step.waitsFor.map(partName).join(' and ')}`;
            return `more ${name} can be queued`;
        });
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

/**
 * Walk the crafts the targets can queue now.
 * @param {() => Array<Object>} targetsNow - The saved targets, asked again at each step
 * @param {() => Set<string>} buysNow - The items bought rather than made, asked again at each step too
 * @returns {boolean} False when there was nothing to walk or another walk is in the way
 */
export function startCraftWalk(targetsNow, buysNow) {
    const first = walkableSteps(planWithout(targetsNow(), [], buysNow()));
    if (!first.length) return false;
    return craftingPlanWalk.start(first.map(walkStep), CRAFT_PLANNER_STARTER, {
        replan: (visited) => walkableSteps(planWithout(targetsNow(), visited, buysNow())).map(walkStep),
        endLine: (steps, warn) => endLine(targetsNow(), steps, warn, buysNow()),
        standing: queueBlockerLine,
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
