/**
 * The gathering steps of the Craft Planner's walk: which actions to queue, and with what count.
 *
 * The count box of a gathering action counts drop-table rolls, efficiency repeats included (a queued row's
 * `currentCount` goes up by 2 for a doubled completion), so efficiency is not in the count.
 *
 * THE COUNT RULE. Yield is random, so a step asks for more than the average would: the count at which the raw
 * items kept fall short of the need in at most about 1 case of 20, and never less than one action more than the
 * average needs. Spread comes from the drop rate and count range, from Abundance (a completion's stack tripled) and
 * from Processing (a completion's whole stack processed, leaving no raw item of it; efficiency repeats are pooled
 * in that stack). Extra processed items are not counted on.
 */

/** One side of a normal curve: 1 case in 20 */
const Z = 1.645;
const SHORT_CHANCE = 0.05;
/** Above this many completions the normal curve covers Processing's all-or-nothing by itself */
const EXACT_COMPLETIONS = 50;

/**
 * Raw units of an item one count of a gathering action keeps: mean and variance.
 * @param {Object} action
 * @param {string} itemHrid
 * @param {{gathering: number, abundance: number, processing: number, repeats: number}} odds - Gathering quantity
 *   bonus, chances of Abundance and Processing, and rolls per completion
 * @returns {{mean: number, variance: number, completion: number, rolls: number}} `completion`: mean units of a
 *   completion of `rolls` counts that Processing leaves alone
 */
function keptPerCount(action, itemHrid, { gathering, abundance, processing, repeats }) {
    let mean = 0;
    let variance = 0;
    for (const drop of action.dropTable || []) {
        if (drop.itemHrid !== itemHrid) continue;
        const middle = (drop.minCount + drop.maxCount) / 2;
        const spread = ((drop.maxCount - drop.minCount + 1) ** 2 - 1) / 12;
        const scale = 1 + gathering;
        // The gathering bonus rounds up or down by chance, which adds at most a quarter to the variance
        const square = drop.dropRate * ((spread + middle ** 2) * scale ** 2 + (gathering > 0 ? 0.25 : 0));
        const own = drop.dropRate * middle * scale;
        mean += own;
        variance += square - own ** 2;
    }
    const rolls = Math.max(1, repeats || 1);
    const chance = Math.min(1, Math.max(0, abundance || 0));
    const processed = Math.min(1, Math.max(0, processing || 0));
    const stack = rolls * mean * (1 + 2 * chance);
    const stackSquare = (rolls * variance + (rolls * mean) ** 2) * (1 + 8 * chance);
    const kept = (1 - processed) * stack;
    return {
        mean: kept / rolls,
        variance: Math.max(0, (1 - processed) * stackSquare - kept ** 2) / rolls,
        completion: stack,
        rolls,
    };
}

/** The fewest completions of which at least `wanted` escape Processing, but for 1 case in 20 */
function completionsFor(wanted, processing) {
    for (let total = wanted; ; total++) {
        let term = processing ** total;
        let fewer = 0;
        for (let escaped = 0; escaped < wanted; escaped++) {
            fewer += term;
            term *= ((total - escaped) / (escaped + 1)) * ((1 - processing) / processing);
        }
        if (fewer <= SHORT_CHANCE) return total;
    }
}

/**
 * The count to type for a need, by the count rule above.
 * @returns {number} 0 when the action keeps none of the item
 */
export function gatherCount(action, itemHrid, need, odds) {
    const { mean, variance, completion, rolls } = keptPerCount(action, itemHrid, odds);
    if (!(mean > 0) || !(need > 0)) return 0;
    const spread = Z * Math.sqrt(variance);
    const root = (spread + Math.sqrt(spread ** 2 + 4 * mean * (need - 0.5))) / (2 * mean);
    let count = Math.max(Math.ceil(root ** 2), Math.ceil(need / mean) + 1);
    const wanted = Math.ceil(need / completion);
    if (odds.processing > 0 && wanted <= EXACT_COMPLETIONS) {
        count = Math.max(count, Math.ceil(completionsFor(wanted, odds.processing) * rolls));
    }
    return count;
}

/** The raw units a count of an action keeps on average, rounded down */
export const gatherYield = (action, itemHrid, count, odds) =>
    Math.floor(count * keptPerCount(action, itemHrid, odds).mean);

/**
 * The gathering the plan is short of and can be queued: one step an action, counted for the item that needs most.
 * A row whose level is too low or unknown, whose rate is unknown, or whose action already waits behind an endless
 * one or is queued with no count, is no step.
 * @param {Object} plan - From `buildCraftPlan`
 * @param {Object} gameData
 * @param {Set<string>} skip - Actions already visited
 * @returns {Array<{actionHrid: string, count: number, items: Array<{itemHrid: string, odds: Object}>}>}
 */
export function gatherSteps(plan, gameData, skip = new Set()) {
    const steps = new Map();
    for (const row of plan.gather) {
        const { actionHrid, itemHrid, odds, short } = row;
        if (!(short > 0) || row.level || row.levelUnknown || !odds) continue;
        if (skip.has(actionHrid) || plan.behind?.includes(actionHrid)) continue;
        // Already gathering with no count: it brings this, and a second row would wait behind it for good
        if (plan.endless?.includes(actionHrid)) continue;
        const count = gatherCount(gameData.actionDetailMap[actionHrid], itemHrid, short, odds);
        if (!count) continue;
        const step = steps.get(actionHrid) || { actionHrid, count: 0, items: [] };
        step.count = Math.max(step.count, count);
        step.items.push({ itemHrid, odds });
        steps.set(actionHrid, step);
    }
    return [...steps.values()];
}
