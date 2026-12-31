/**
 * Enhancement Tooltip Module
 *
 * Provides enhancement analysis for item tooltips.
 * Calculates optimal enhancement path and total costs for reaching current enhancement level.
 *
 * This module is part of Phase 2 of Option D (Hybrid Approach):
 * - Enhancement panel: Shows 20-level enhancement table
 * - Item tooltips: Shows optimal path to reach current enhancement level
 */

import {
    applyMirrorOptimization,
    blessedMirrorChance,
    calculateEnhancement,
    expandMirrorPlan,
    protectionKeepChance,
} from '../../utils/enhancement-calculator.js';
import config from '../../core/config.js';
const toolashaConfig = config;
import dataManager from '../../core/data-manager.js';
import { calculateSuccessXP, calculateFailureXP } from './enhancement-xp.js';
import {
    buildSourceChipHTML,
    describeEnhancementSource,
    enhancementParamsFor,
    sectionAttributes,
    toggleProRates,
    SECTION_ATTR,
    SOURCE_CHIP_CLASS,
} from './enhancement-params-source.js';
import {
    formatLargeNumber,
    numberFormatter,
    formatKMB,
    formatKMB3Digits,
    isAbbreviationEnabled,
} from '../../utils/formatters.js';
import { getItemPrices } from '../../utils/market-data.js';
import { sweepProtectFrom } from '../../utils/enhancement-protect-sweep.js';
import { describeActionContextSource } from '../../utils/action-context.js';
import { findProducingAction } from '../../utils/production-index.js';
import { getProductionCostDetailed } from '../../utils/enhancement-pricing.js';
import { actionStartEligibility } from '../../utils/craft-start-eligibility.js';
import { cheapestEnhancedBase, upgradeLandingText } from '../../utils/upgrade-enhancement.js';
import { escapeHtml } from '../../utils/html-escape.js';
import { parseItemCount } from '../../utils/number-parser.js';
import { MARKET_TAX } from '../../utils/profit-constants.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { PRO_BENCH_SETTING_KEYS, breakEvenBid, priceAtRate, proHourlyRate, proSellLineText } from './pro-sell-rate.js';
// The pricing rules moved to utils so the sim's advisor and the inventory savings card — each
// in a bundle that cannot reach this module — could stop carrying their own drifted copies.
// Re-exported below because this module's own callers import them from here.
// The profit-mode input rule (custom prices, shop floor, the player's pricing mode) shared with the
// panel, the advisor, the score and the net-worth map; the raw-book helpers stay in enhancement-pricing
import {
    getCheapestProtectionPrice,
    perAttemptMaterialCost,
    priceAtLevel,
    priceBase,
    priceGuarded,
    priceMaterial,
    priceMirror,
    priceProtection,
} from '../../utils/enhancement-input-pricing.js';

export { getCheapestProtectionPrice };
// Pass-through only: nothing in this module calls these two
export { getEnhancementMaterialPrice, getRealisticBaseItemPrice } from '../../utils/enhancement-input-pricing.js';
// Pass-through only: the raw-book cost walk lives in utils
export { getProductionCost } from '../../utils/enhancement-pricing.js';

/** What a mirror plan combines its leaves with */
const MIRROR_HRID = '/items/philosophers_mirror';

/**
 * Expected XP from one ordinary enhancement run.
 * @param {Object} run - Markov result from calculateEnhancement
 * @param {string} itemHrid - Item whose XP table applies to the run
 * @param {number} wisdom - Bench wisdom as a decimal
 * @returns {number} Expected XP for the run
 * @private
 */
function expectedXPFromRun(run, itemHrid, wisdom) {
    if (!run?.visitCounts) return 0;

    let totalXP = 0;
    for (let i = 0; i < run.visitCounts.length; i++) {
        const visits = run.visitCounts[i];
        if (!visits) continue;
        const successRate = run.successRates[i].actualRate / 100;
        const successXP = calculateSuccessXP(i, itemHrid, wisdom);
        const failXP = calculateFailureXP(i, itemHrid, wisdom);
        totalXP += visits * (successRate * successXP + (1 - successRate) * failXP);
    }
    return totalXP;
}

/**
 * The quicker ways to build the copies a mirror plan combines. Its copies are each built on the cheapest protect-from
 * plan of their level; a dearer plan can take far fewer attempts, and which mix has the best hour depends on the sale
 * price. Starting from the cheapest, each step moves one level to the plan that buys its time at the least gold per
 * second, so the mix with the best hour at any price is one of the steps.
 *
 * @param {Array<{level: number, quantity: number}>} leaves - The copies, from `expandMirrorPlan`
 * @param {(level: number) => Array<Object>} rowsAt - The usable strategies of a level
 * @returns {Array<{protectFroms: Object, cost: number, time: number, attempts: number, protections: number}>} Each step:
 *   the plan per level (`protectFroms`, by level) and what it adds to the whole plan's totals
 */
export function quickerCopyBuilds(leaves, rowsAt) {
    const levels = new Map();
    for (const { level, quantity } of leaves) {
        if (level > 0) levels.set(level, (levels.get(level) || 0) + quantity);
    }
    const builds = [...levels].map(([level, quantity]) => {
        const rows = rowsAt(level);
        const cheapest = rows.length ? rows.reduce((best, row) => (row.totalCost < best.totalCost ? row : best)) : null;
        return { level, quantity, rows, cheapest, row: cheapest };
    });
    if (builds.some((build) => !build.cheapest)) return [];
    const sum = (read) =>
        builds.reduce((total, build) => total + build.quantity * (read(build.row) - read(build.cheapest)), 0);
    const steps = [];
    for (;;) {
        let next = null;
        for (const build of builds) {
            for (const row of build.rows) {
                const faster = build.row.totalTime - row.totalTime;
                if (!(faster > 0)) continue;
                const slope = (row.totalCost - build.row.totalCost) / faster;
                if (!next || slope < next.slope || (slope === next.slope && faster > next.faster)) {
                    next = { build, row, slope, faster };
                }
            }
        }
        if (!next) return steps;
        next.build.row = next.row;
        steps.push({
            protectFroms: Object.fromEntries(builds.map(({ level, row }) => [level, row.protectFrom || 0])),
            cost: sum((row) => row.totalCost),
            time: sum((row) => row.totalTime),
            attempts: sum((row) => row.expectedAttempts || 0),
            protections: sum((row) => row.protectionCount || 0),
        });
    }
}

/**
 * Calculate optimal enhancement path for an item
 * Matches Enhancelator's algorithm exactly:
 * 1. Test all protection strategies for each level
 * 2. Pick minimum cost for each level (mixed strategies)
 * 3. Apply mirror optimization to mixed array
 *
 * @param {string} itemHrid - Item HRID (e.g., '/items/cheese_sword')
 * @param {number} currentEnhancementLevel - Current enhancement level (1-20)
 * @param {Object} config - Enhancement configuration from enhancement-config.js
 * @param {Object} [options] - Options
 * @param {'profit'|'networth'|'ask'} [options.priceContext='profit'] - How the inputs are priced:
 *   'profit' is the player's profit mode (no side named), 'networth' the net-worth mode, 'ask' the rule
 *   forced to the ask - what a surface that labels its columns Ask and Bid passes
 * @param {boolean} [options.mirrorAlternatives=false] - Also return `mirrorAlternatives`: the Philosopher's
 *   Mirror plans that switch to the mirror at each level from +3 up, whether or not they are the cheapest.
 *   Only what a caller weighing speed against cost reads; nothing else in the result changes
 * @returns {Object|null} Enhancement analysis or null if not enhanceable
 */
/**
 * The pricing options of a `priceContext`: 'ask' forces the ask, anything else names a context.
 * @param {'profit'|'networth'|'ask'} priceContext - See {@link calculateEnhancementPath}
 * @returns {{mode: string}|{context: string}}
 */
function pricingOf(priceContext) {
    return priceContext === 'ask' ? { mode: 'ask' } : { context: priceContext };
}

export function calculateEnhancementPath(
    itemHrid,
    currentEnhancementLevel,
    config,
    { priceContext = 'profit', mirrorAlternatives = false } = {}
) {
    // Validate inputs
    if (!itemHrid || currentEnhancementLevel < 1 || currentEnhancementLevel > 20) {
        return null;
    }

    // Get item details
    const gameData = dataManager.getInitClientData();
    if (!gameData) return null;

    const itemDetails = gameData.itemDetailMap[itemHrid];
    if (!itemDetails) return null;

    // Check if item is enhanceable
    if (!itemDetails.enhancementCosts || itemDetails.enhancementCosts.length === 0) {
        return null;
    }

    const itemLevel = itemDetails.itemLevel || 1;

    // Step 1: Build 2D matrix like Enhancelator (all_results)
    // For each target level (1 to currentEnhancementLevel)
    // Test all protection strategies (0, 2, 3, ..., targetLevel)
    // Result: allResults[targetLevel][protectFrom] = cost data

    // The prices are the same at every level — enhancementCosts is not level-indexed and the base
    // item is bought once — so they are read once and the sweep below only walks the chain.
    const prices = priceEnhancementInputs(itemHrid, itemDetails, priceContext);

    const allResults = [];

    for (let targetLevel = 1; targetLevel <= currentEnhancementLevel; targetLevel++) {
        allResults.push(sweepStrategiesForLevel(targetLevel, itemLevel, config, prices));
    }

    // Step 2: Build target_costs and target_times arrays (minimum cost/time for each level)
    // Like Enhancelator line 451-453
    const targetCosts = new Array(currentEnhancementLevel + 1);
    const targetTimes = new Array(currentEnhancementLevel + 1);
    const targetAttempts = new Array(currentEnhancementLevel + 1);
    // Kept alongside the attempts because a mirror plan's protection bill is the sum over the
    // levels it actually builds, and there is nowhere else that number survives
    const targetProtections = new Array(currentEnhancementLevel + 1);
    // The Protect From level each level's cheapest route uses: a mirror plan builds each bought copy with its own
    const targetProtectFroms = new Array(currentEnhancementLevel + 1).fill(0);
    targetCosts[0] = priceBase(itemHrid, pricingOf(priceContext)).price || 0; // Level 0: base item
    targetTimes[0] = 0; // Level 0: no time needed
    targetAttempts[0] = 0; // Level 0: no attempts needed
    targetProtections[0] = 0; // Level 0: nothing to protect

    for (let level = 1; level <= currentEnhancementLevel; level++) {
        const resultsForLevel = allResults[level - 1];
        // No strategy succeeded for this level (e.g. missing data) — cannot build a path
        if (resultsForLevel.length === 0) {
            return null;
        }
        // Find the result with minimum cost
        const minResult = resultsForLevel.reduce((best, curr) => (curr.totalCost < best.totalCost ? curr : best));
        targetCosts[level] = minResult.totalCost;
        targetTimes[level] = minResult.totalTime;
        targetAttempts[level] = minResult.expectedAttempts;
        targetProtections[level] = minResult.protectionCount || 0;
        targetProtectFroms[level] = minResult.protectFrom || 0;
    }

    // Snapshot the pre-mirror numbers before the mirror pass rewrites targetCosts in place.
    // These arrays used to be aliases of the same array, so the "traditional" cost of a level
    // silently became its mirror cost the moment the pass touched it.
    const traditionalCosts = [...targetCosts];
    const traditionalTimes = [...targetTimes];
    const traditionalAttempts = [...targetAttempts];
    const traditionalProtections = [...targetProtections];

    // Step 3: Apply Philosopher's Mirror optimization (single pass, in-place)
    // Like Enhancelator lines 456-465. The pass itself lives in the calculator so the networth
    // worker and the profile score run the identical sweep instead of three copies of it.
    const mirrorPrice = priceMirror(pricingOf(priceContext)).price || 0;
    const mirrorBlessedChance = blessedMirrorChance(config);
    // A refined piece consumes plain copies of its unrefined base, so the route is compared with the
    // copy's price already in place; pricing both required items as refined rejected routes that are
    // feasible with the cheap copy
    const mirrorCopyHrid = unrefinedBaseOf(itemHrid);
    // An untradable cape's copy on the cape setting's "nothing" is worth 0, not the refined cape's bill
    const mirrorCopy = mirrorCopyHrid ? priceBase(mirrorCopyHrid, pricingOf(priceContext)) : null;
    const mirrorCopyPrice = mirrorCopy?.price || 0;
    const copyCosts =
        mirrorCopyPrice > 0 || mirrorCopy?.assumed
            ? traditionalCosts.map((cost, level) =>
                  level === 0 ? mirrorCopyPrice : Math.max(0, cost - traditionalCosts[0]) + mirrorCopyPrice
              )
            : null;
    const usedMirror = applyMirrorOptimization(targetCosts, mirrorPrice, mirrorBlessedChance, copyCosts);

    // Step 4: Build final result with breakdown
    const _finalCost = targetCosts[currentEnhancementLevel];

    // Find which protection strategy was optimal for final level (before mirrors)
    const finalLevelResults = allResults[currentEnhancementLevel - 1];
    if (finalLevelResults.length === 0) {
        return null;
    }
    const optimalTraditional = finalLevelResults.reduce((best, curr) =>
        curr.totalCost < best.totalCost ? curr : best
    );

    // Which levels the finished plan actually mirrors is a question about the path back from
    // the target, not about the first level where mirroring happened to look cheap. A level
    // that mirrors but is never reached from the target contributes nothing.
    const mirrorPlan = expandMirrorPlan(currentEnhancementLevel, usedMirror, mirrorBlessedChance);

    // Which of the inputs a finished plan selected is a partial crafting bill. A level built the
    // traditional way is partial when its chosen strategy spends a protection that is; a level built
    // with the mirror is partial when the mirror is, or either level it stands on is. The base and the
    // materials are bought on every route.
    const mirrorPartial = Boolean(priceMirror(pricingOf(priceContext)).partial);
    const copyHrid = unrefinedBaseOf(itemHrid);
    const partialsOf = (flags, plan) => {
        const levelPartial = [];
        for (let level = 0; level <= currentEnhancementLevel; level++) {
            levelPartial[level] =
                level >= 3 && flags[level]
                    ? mirrorPartial || levelPartial[level - 1] || levelPartial[level - 2]
                    : traditionalProtections[level] > 0 && prices.protectionPartial;
        }
        const copyPartial =
            plan.mirrorCount > 0 && copyHrid ? Boolean(priceBase(copyHrid, pricingOf(priceContext)).partial) : false;
        const inputsPartial = Boolean(
            prices.basePartial || prices.materialsPartial || levelPartial[currentEnhancementLevel] || copyPartial
        );
        return { copyPartial, inputsPartial };
    };
    const { copyPartial, inputsPartial } = partialsOf(usedMirror, mirrorPlan);

    // The mirror-optimized result of one expanded plan, with what each bought copy is built with: the
    // route a planner has to follow, copy by copy
    const mirrorStrategyOf = (plan, costs) => {
        const strategy = buildMirrorOptimizedResult(
            itemHrid,
            currentEnhancementLevel,
            plan,
            traditionalCosts,
            traditionalTimes,
            traditionalAttempts,
            traditionalProtections,
            costs,
            optimalTraditional,
            mirrorPrice,
            priceContext
        );
        strategy.consumedItems = strategy.consumedItems.map((item) => ({
            ...item,
            protectFrom: targetProtectFroms[item.level] || 0,
            attempts: traditionalAttempts[item.level] || 0,
            protections: traditionalProtections[item.level] || 0,
        }));
        return strategy;
    };

    // The experience of one expanded mirror plan, before Epiphany. Throws when the XP tables give nothing
    const mirrorXpOf = (plan, protectFroms = targetProtectFroms) => {
        const benchWisdom = (config.experienceBonus || 0) / 100;
        const planCopyHrid = unrefinedBaseOf(itemHrid) || itemHrid;
        let xp = 0;
        // Each bought leaf follows the cheapest traditional route for its own level, unless told otherwise.
        for (const leaf of plan.leaves) {
            if (leaf.level <= 0) continue;
            const leafHrid = leaf.primary ? itemHrid : planCopyHrid;
            const leafItemLevel = gameData.itemDetailMap[leafHrid]?.itemLevel || itemLevel;
            const leafRun = calculateEnhancement({
                enhancingLevel: config.enhancingLevel,
                houseLevel: config.houseLevel,
                toolBonus: config.toolBonus || 0,
                speedBonus: config.speedBonus || 0,
                itemLevel: leafItemLevel,
                targetLevel: leaf.level,
                protectFrom: protectFroms[leaf.level] || 0,
                blessedTea: config.teas.blessed,
                guzzlingBonus: config.guzzlingBonus,
                blessedTeaBonus: config.blessedTeaBonus,
            });
            xp += leaf.quantity * expectedXPFromRun(leafRun, leafHrid, benchWisdom);
        }

        // The game guarantees mirror success and awards the usual success XP at that level.
        for (const operation of plan.mirrorOperations) {
            const operationHrid = operation.primary ? itemHrid : planCopyHrid;
            xp += operation.quantity * calculateSuccessXP(operation.level - 1, operationHrid, benchWisdom);
        }
        return xp;
    };

    let optimalStrategy;

    if (mirrorPlan.mirrorCount > 0) {
        // Mirror was used - build mirror-optimized result
        optimalStrategy = mirrorStrategyOf(mirrorPlan, targetCosts);
    } else {
        // No mirror used - return traditional result
        optimalStrategy = {
            protectFrom: optimalTraditional.protectFrom,
            label: optimalTraditional.protectFrom === 0 ? 'Never' : `+${optimalTraditional.protectFrom}`,
            expectedAttempts: optimalTraditional.expectedAttempts,
            totalTime: optimalTraditional.totalTime,
            baseCost: optimalTraditional.baseCost,
            baseAskPrice: optimalTraditional.baseAskPrice,
            baseBidPrice: optimalTraditional.baseBidPrice,
            baseAskIsCrafted: optimalTraditional.baseAskIsCrafted,
            baseBidIsCrafted: optimalTraditional.baseBidIsCrafted,
            materialCost: optimalTraditional.materialCost,
            materialBreakdown: optimalTraditional.materialBreakdown,
            protectionCost: optimalTraditional.protectionCost,
            protectionItemHrid: optimalTraditional.protectionItemHrid,
            protectionCount: optimalTraditional.protectionCount,
            protectionAskPrice: optimalTraditional.protectionAskPrice,
            protectionBidPrice: optimalTraditional.protectionBidPrice,
            totalCost: optimalTraditional.totalCost,
            usedMirror: false,
            mirrorStartLevel: null,
            materialBill: buildMaterialBill({
                materials: optimalTraditional.materialBreakdown,
                protectionItemHrid: optimalTraditional.protectionItemHrid,
                protectionCount: optimalTraditional.protectionCount,
                protectionUnitPrice: optimalTraditional.protectionAskPrice,
            }),
        };
    }

    // Calculate XP/hr for the selected route
    let xpPerHour = null;
    let totalExpectedXP = null;
    try {
        // The bench being quoted, Pro included, not whatever the character has on right now
        const benchWisdom = (config.experienceBonus || 0) / 100;
        let totalXP = 0;

        if (mirrorPlan.mirrorCount > 0) {
            totalXP = mirrorXpOf(mirrorPlan);
        } else {
            const xpCalc = calculateEnhancement({
                enhancingLevel: config.enhancingLevel,
                houseLevel: config.houseLevel,
                toolBonus: config.toolBonus || 0,
                speedBonus: config.speedBonus || 0,
                itemLevel,
                targetLevel: currentEnhancementLevel,
                protectFrom: optimalStrategy.protectFrom,
                blessedTea: config.teas.blessed,
                guzzlingBonus: config.guzzlingBonus,
                blessedTeaBonus: config.blessedTeaBonus,
            });
            totalXP = expectedXPFromRun(xpCalc, itemHrid, benchWisdom);
        }

        // Epiphany (talisman): a chance of double XP on an action, on every action of the route
        totalXP *= 1 + (config.epiphany || 0);

        if (optimalStrategy.totalTime > 0) {
            xpPerHour = Math.round((totalXP / optimalStrategy.totalTime) * 3600);
            totalExpectedXP = Math.round(totalXP);
        }
    } catch {
        // XP data is optional; don't let it break the tooltip
    }

    // The mirror plans that switch to the mirror at each level from +3 up, on the same cost model as the
    // chosen plan (the same sweep, expansion and strategy builder), for a caller that weighs speed. A plan
    // with a partial input, or any plan when the mirror has no price, is left out, never priced at 0.
    const alternatives = [];
    if (mirrorAlternatives && mirrorPrice > 0 && !prices.pricesPartial) {
        for (let switchLevel = 3; switchLevel <= currentEnhancementLevel; switchLevel++) {
            const costs = [...traditionalCosts];
            const flags = applyMirrorOptimization(costs, mirrorPrice, mirrorBlessedChance, copyCosts, switchLevel);
            const plan = expandMirrorPlan(currentEnhancementLevel, flags, mirrorBlessedChance);
            if (!(plan.mirrorCount > 0)) continue;
            if (partialsOf(flags, plan).inputsPartial) continue;
            const strategy = mirrorStrategyOf(plan, costs);
            const xpOf = (protectFroms) => {
                try {
                    const xp = mirrorXpOf(plan, protectFroms) * (1 + (config.epiphany || 0));
                    return Number.isFinite(xp) ? Math.round(xp) : null;
                } catch {
                    // XP data is optional
                    return null;
                }
            };
            alternatives.push({
                switchLevel,
                // The same plan as the chosen one: it is already a candidate
                isChosen: usedMirror.every((flag, level) => flag === flags[level]),
                strategy,
                totalExpectedXP: xpOf(targetProtectFroms),
                // The same plan with its copies built quicker for more gold. A protection that is only partly
                // priced is spent by none of them
                quickerBuilds: quickerCopyBuilds(plan.leaves, (level) =>
                    allResults[level - 1].filter((row) => !(row.protectionCount > 0 && prices.protectionPartial))
                ).map((build) => ({ ...build, totalExpectedXP: xpOf(build.protectFroms) })),
            });
        }
    }

    return {
        itemHrid,
        targetLevel: currentEnhancementLevel,
        itemLevel,
        ...(mirrorAlternatives ? { mirrorAlternatives: alternatives } : {}),
        // Whether anything the quote is built on could not be priced; the tooltip says so
        // rather than presenting a partial bill as a full one
        pricesPartial: prices.pricesPartial,
        // True when the only unpriced input is an untradable cape's base, valued at the cape setting's
        // 0: the figure is the cost of the run itself and a caller that can flag it may use it
        pricesPartialOnlyByAssumedBase: prices.onlyBaseAssumed === true,
        // Whether the inputs the plan SELECTED include a partial crafting bill; net worth flags its value
        inputsPartial,
        // Which priced input is a lower bound (a craft cost with an unpriced ingredient): a bill line
        // built from it must not read as a quote
        inputPartials: {
            base: Boolean(prices.basePartial),
            materials: Boolean(prices.materialsPartial),
            protection: Boolean(prices.protectionPartial),
            mirror: mirrorPartial,
            copy: copyPartial,
        },
        optimalStrategy,
        allStrategies: [optimalStrategy], // Only return optimal
        xpPerHour,
        totalExpectedXP,
        // Carried through so the tooltip can say whose stats these numbers describe: the
        // character's own, a hand-entered set, or the pro kit
        enhancementParams: config,
        paramsNote: describeEnhancementSource(config).detail,
    };
}

/**
 * What a player's own protection choice costs against the best plan, on one cost model: the protect-from sweep
 * the tooltip's strategies come from, priced at the ask (or the context's side), the base item included
 * when the run starts at +0 (an item already enhanced is held, so a run from a higher level pays no base).
 *
 * The best plan is the cheapest sweep row (any protect-from level, the cheapest protection item, or none) and,
 * from +0, the Philosopher's Mirror route when the path chose one. A figure is flagged `unpriced` when an input
 * it needs has no price and `estimated` when a priced input is itself a lower bound; neither is ever shown as a
 * whole price.
 *
 * @param {string} itemHrid - Item being enhanced
 * @param {number} targetLevel - Target level (1-20)
 * @param {Object} config - Enhancement configuration from enhancement-config.js
 * @param {{startLevel?: number, protectFrom: number, protectionItemHrid: string}} own - The player's choice
 * @param {{priceContext?: 'profit'|'networth'|'ask'}} [options] - Pricing side
 * @returns {{own: {cost: number|null, unpriced: boolean, estimated: boolean},
 *   best: {cost: number|null, kind: 'mirror'|'single', protectFrom: number, protectionItemHrid: string|null,
 *   unpriced: boolean, estimated: boolean}}|null} null when the item cannot be costed
 */
export function compareProtectionCosts(
    itemHrid,
    targetLevel,
    config,
    { startLevel = 0, protectFrom, protectionItemHrid },
    { priceContext = 'profit' } = {}
) {
    const gameData = dataManager.getInitClientData();
    const itemDetails = gameData?.itemDetailMap?.[itemHrid];
    if (!itemDetails?.enhancementCosts?.length || !(targetLevel >= 1) || targetLevel <= startLevel) return null;

    const prices = priceEnhancementInputs(itemHrid, itemDetails, priceContext);
    const ownPick =
        protectionItemHrid === itemHrid
            ? priceBase(itemHrid, pricingOf(priceContext))
            : priceGuarded(protectionItemHrid, pricingOf(priceContext));
    const ownPrice = ownPick.price || 0;
    const options = [...prices.protectionOptions];
    if (ownPrice > 0 && !options.some((option) => option.itemHrid === protectionItemHrid)) {
        options.push({ itemHrid: protectionItemHrid, price: ownPrice });
    }

    const { rows } = sweepProtectFrom({
        chain: {
            enhancingLevel: config.enhancingLevel,
            toolBonus: config.toolBonus || 0,
            speedBonus: config.speedBonus || 0,
            itemLevel: itemDetails.itemLevel || 1,
            blessedTea: config.teas.blessed,
            guzzlingBonus: config.guzzlingBonus,
            blessedTeaBonus: config.blessedTeaBonus,
            conservation: protectionKeepChance(config.conservation, null),
        },
        targetLevel,
        startLevel,
        materialCostPerAttempt: prices.materialCostPerAttempt,
        fixedCost: startLevel > 0 ? 0 : prices.baseCost,
        protectionOptions: options,
    });
    if (rows.length === 0) return null;

    // Inputs every route needs: an unpriced one makes every figure a floor, a partial one an estimate
    const commonUnpriced = Boolean(prices.pricesPartial);
    const commonEstimated = Boolean(prices.basePartial || prices.materialsPartial);

    const effective = protectFrom >= 2 && protectFrom <= targetLevel ? protectFrom : 0;
    const ownRow = rows.find((row) =>
        effective === 0 ? row.protectFrom === 0 : row.protectFrom === effective && row.itemHrid === protectionItemHrid
    );
    const ownUsesProtection = effective > 0 && (ownRow?.protections || 0) > 0;
    const ownResult = {
        cost: ownRow ? ownRow.expectedCost : null,
        unpriced: commonUnpriced || !ownRow || (effective > 0 && !(ownPrice > 0)),
        estimated: commonEstimated || (ownUsesProtection && Boolean(ownPick.partial)),
    };

    // Rows are priced with the cheapest option and the player's own; the player's pricier item is not "best"
    const cheapestOptionHrids = new Set(prices.protectionOptions.map((option) => option.itemHrid));
    const candidates = rows.filter((row) => row.protectFrom === 0 || cheapestOptionHrids.has(row.itemHrid));
    let bestRow = candidates[0];
    for (const row of candidates) if (row.expectedCost < bestRow.expectedCost) bestRow = row;
    let best = {
        cost: bestRow.expectedCost,
        kind: 'single',
        protectFrom: bestRow.protectFrom,
        protectionItemHrid: bestRow.protectFrom > 0 ? bestRow.itemHrid : null,
        unpriced: commonUnpriced,
        estimated: commonEstimated || (bestRow.protections > 0 && prices.protectionPartial),
    };

    if (startLevel === 0) {
        const path = calculateEnhancementPath(itemHrid, targetLevel, config, { priceContext });
        const strategy = path?.optimalStrategy;
        if (strategy?.usedMirror && strategy.totalCost < best.cost) {
            best = {
                cost: strategy.totalCost,
                kind: 'mirror',
                protectFrom: 0,
                protectionItemHrid: null,
                unpriced: Boolean(path.pricesPartial),
                estimated: Boolean(path.inputsPartial),
            };
        }
    }
    return { own: ownResult, best };
}

/**
 * Every route to one enhancement level that the minimum-cost picker of {@link calculateEnhancementPath}
 * weighs: each protect-from strategy of the target level, and the Philosopher's Mirror plans: the one the
 * path chose when it chose one, and one per switch level from +3 up (mirrors from that level to the target,
 * built on the same cost model, dearer or not), each also with its copies built quicker for more gold. The picker keeps only the cheapest; a caller that cares about speed too (a rate per
 * hour at a given sale price) takes the whole set. Nothing here changes what the path returns.
 *
 * A route with any unpriced input is left out: when the base item or a material has no price, or a
 * route's protection or mirror bill is partial, it is not a candidate, since a missing price would
 * read as a free input.
 *
 * @param {string} itemHrid - Item HRID
 * @param {number} level - Target level (1-20)
 * @param {Object} config - Enhancement configuration from enhancement-config.js
 * @returns {{candidates: Array<Object>, pricesPartial: boolean}|null} null when there is no path (not
 *   enhanceable, level out of range, or no strategy solved). `pricesPartial` is true when an input every
 *   route needs is unpriced (then `candidates` is empty). Each candidate carries `kind`
 *   ('protection'|'mirror'), `totalCost` (base item included), `totalTime` (seconds), `hours`,
 *   `attempts`, `protections`, `protectionItemHrid`, `protectFrom` (0 = never, null for a mirror
 *   plan, whose built levels each use their own), `mirrors`, `mirrorFromLevel`, `mirrorSwitchLevel`, `expectedXp`
 *   (null when the XP tables gave nothing) and, on a mirror plan whose copies are not all built the cheapest way,
 *   `copyProtectFroms` (the protect-from level by built level)
 */
export function enhancementRouteCandidates(itemHrid, level, config) {
    const path = calculateEnhancementPath(itemHrid, level, config, { mirrorAlternatives: true });
    if (!path) return null;
    if (path.pricesPartial) return { candidates: [], pricesPartial: true };

    const gameData = dataManager.getInitClientData();
    const itemDetails = gameData?.itemDetailMap?.[itemHrid];
    if (!itemDetails) return null;
    const itemLevel = itemDetails.itemLevel || 1;
    const prices = priceEnhancementInputs(itemHrid, itemDetails, 'profit');
    // An input every route buys, priced as a partial crafting bill: a lower bound, not a price
    if (prices.pricesPartial || prices.basePartial || prices.materialsPartial) {
        return { candidates: [], pricesPartial: true };
    }

    const benchWisdom = (config.experienceBonus || 0) / 100;
    const candidates = [];

    for (const row of sweepStrategiesForLevel(level, itemLevel, config, prices)) {
        if (!Number.isFinite(row.totalCost) || !(row.totalCost > 0) || !(row.totalTime > 0)) continue;
        // A route that spends a protection nobody can fully price is not a priced route
        if (row.protectionCount > 0 && prices.protectionPartial) continue;
        let expectedXp = null;
        try {
            const run = calculateEnhancement({
                enhancingLevel: config.enhancingLevel,
                houseLevel: config.houseLevel,
                toolBonus: config.toolBonus || 0,
                speedBonus: config.speedBonus || 0,
                itemLevel,
                targetLevel: level,
                protectFrom: row.protectFrom,
                blessedTea: config.teas.blessed,
                guzzlingBonus: config.guzzlingBonus,
                blessedTeaBonus: config.blessedTeaBonus,
            });
            expectedXp = expectedXPFromRun(run, itemHrid, benchWisdom) * (1 + (config.epiphany || 0));
        } catch {
            // XP data is optional
        }
        candidates.push({
            kind: 'protection',
            totalCost: row.totalCost,
            totalTime: row.totalTime,
            hours: row.totalTime / 3600,
            attempts: row.expectedAttempts || 0,
            protections: row.protectionCount || 0,
            protectionItemHrid: row.protectionItemHrid || null,
            protectFrom: row.protectFrom,
            mirrors: 0,
            mirrorFromLevel: null,
            expectedXp,
        });
    }

    // A mirror plan is one candidate per switch level, the one the path chose (when it chose one) first: a
    // dearer plan that switches earlier can be faster, which is what a rate per hour weighs. Each goes
    // through the same gate: a plan with a partial input is not a candidate.
    const mirrorCandidate = (strategy, expectedXp, switchLevel) => {
        if (!Number.isFinite(strategy.totalCost) || !(strategy.totalCost > 0) || !(strategy.totalTime > 0)) return null;
        const protection = (strategy.materialBill || []).find((entry) => entry.kind === 'protection');
        return {
            kind: 'mirror',
            totalCost: strategy.totalCost,
            totalTime: strategy.totalTime,
            hours: strategy.totalTime / 3600,
            attempts: strategy.expectedAttempts || 0,
            protections: protection?.count || 0,
            protectionItemHrid: protection?.itemHrid || null,
            protectFrom: null,
            mirrors: strategy.mirrorCount || 0,
            mirrorFromLevel: strategy.mirrorStartLevel ?? null,
            // The level the plan switches to the mirror at, whether or not its lowest mirrored level is it
            mirrorSwitchLevel: switchLevel,
            expectedXp: Number.isFinite(expectedXp) ? expectedXp : null,
        };
    };
    const chosen = path.optimalStrategy;
    if (chosen?.usedMirror && !path.inputsPartial) {
        const entry = mirrorCandidate(chosen, path.totalExpectedXP, chosen.mirrorStartLevel ?? null);
        if (entry) candidates.push(entry);
    }
    for (const alternative of path.mirrorAlternatives || []) {
        const entry = mirrorCandidate(alternative.strategy, alternative.totalExpectedXP, alternative.switchLevel);
        if (!entry) continue;
        if (!alternative.isChosen) candidates.push(entry);
        for (const build of alternative.quickerBuilds) {
            const protections = entry.protections + build.protections;
            candidates.push({
                ...entry,
                totalCost: entry.totalCost + build.cost,
                totalTime: entry.totalTime + build.time,
                hours: (entry.totalTime + build.time) / 3600,
                attempts: entry.attempts + build.attempts,
                protections,
                protectionItemHrid: protections > 0 ? (prices.protectionOptions[0]?.itemHrid ?? null) : null,
                copyProtectFroms: build.protectFroms,
                expectedXp: build.totalExpectedXP,
            });
        }
    }

    return { candidates, pricesPartial: false };
}

/**
 * The bench a sweep walks its chain on.
 * @param {number} itemLevel - The item's own level
 * @param {Object} config - Enhancement configuration
 * @returns {Object} `sweepProtectFrom`'s `chain`
 */
function enhancementChain(itemLevel, config) {
    return {
        enhancingLevel: config.enhancingLevel,
        toolBonus: config.toolBonus || 0,
        speedBonus: config.speedBonus || 0,
        itemLevel,
        blessedTea: config.teas.blessed,
        guzzlingBonus: config.guzzlingBonus,
        blessedTeaBonus: config.blessedTeaBonus,
        // Conservation keeps a protection item; the options priced here are never a Philosopher's Mirror
        conservation: protectionKeepChance(config.conservation, null),
    };
}

/**
 * Every protect-from strategy for one target level, priced.
 *
 * This used to be a loop here — protect-from 0, then 2 up to the target, one `calculateEnhancement`
 * apiece — and that loop was one of four copies of the same walk in the codebase. It is now the
 * shared engine's, which the enhancing panel's column, the sim's upgrade advisor and the inventory
 * savings card also run. What is left here is turning a row into the record the mirror pass and the
 * tooltip's breakdown want.
 *
 * One behaviour follows from the move and is a fix rather than a side effect: protection nobody can
 * price used to leave `protectionCost` at 0, which made every protected strategy free by
 * construction and win the minimum at every level. The engine has no protected rows at all when
 * there is no priced protection item, so the answer falls back to the unprotected run — which is
 * dearer, and true.
 *
 * @param {number} targetLevel - Level being priced
 * @param {number} itemLevel - The item's own level, which the chain keys on
 * @param {Object} config - Enhancement configuration
 * @param {Object} prices - Result of {@link priceEnhancementInputs}
 * @returns {Array<Object>} One record per strategy, cheapest not yet chosen
 */
function sweepStrategiesForLevel(targetLevel, itemLevel, config, prices) {
    try {
        const { rows } = sweepProtectFrom({
            chain: enhancementChain(itemLevel, config),
            targetLevel,
            materialCostPerAttempt: prices.materialCostPerAttempt,
            fixedCost: prices.baseCost,
            protectionOptions: prices.protectionOptions,
        });

        return rows.map((row) => ({
            protectFrom: row.protectFrom,
            expectedAttempts: row.attempts,
            totalTime: row.time,
            ...prices.base,
            materialCost: prices.materialCostPerAttempt * row.attempts,
            materialBreakdown: prices.materials.map((material) => ({
                ...material,
                totalQuantity: material.countPerAction * row.attempts,
                totalCost: material.unitPrice * material.countPerAction * row.attempts,
            })),
            protectionCost: row.protections * row.protectionPrice,
            protectionItemHrid: row.protections > 0 ? row.itemHrid : null,
            protectionCount: row.protections,
            protectionAskPrice: row.protections > 0 ? row.protectionPrice : 0,
            protectionBidPrice: row.protections > 0 ? prices.protectionBidPrice : 0,
            totalCost: row.expectedCost,
        }));
    } catch (error) {
        console.error('[Enhancement Tooltip] Strategy calculation error:', error);
        return [];
    }
}

/**
 * What the run's inputs cost, once.
 *
 * None of it varies with the target level: `enhancementCosts` is a flat per-attempt recipe, the
 * base item is bought once whatever level it ends at, and the protection item is whichever is
 * cheapest for this piece. Reading it once per path rather than once per (level, strategy) is why
 * the sweep above only has to walk the chain.
 *
 * @param {string} itemHrid - The item being enhanced
 * @param {Object} itemDetails - Its game data
 * @param {'profit'|'networth'|'ask'} [priceContext='profit'] - See {@link calculateEnhancementPath}
 * @returns {Object} Per-attempt material cost and breakdown, the base item's prices, and the
 *   protection options the sweep should price the protected rows with
 */
function priceEnhancementInputs(itemHrid, itemDetails, priceContext = 'profit') {
    const gameData = dataManager.getInitClientData();

    // Per-attempt materials, through the one shared pricing rule
    const materials = [];
    let materialCostPerAttempt = 0;
    // A material nobody can price contributes 0 to the bill, and a total that quietly leaves it
    // out is an under-quote, not a price — the same rule `perAttemptMaterialCost` states for the
    // XP/hr table and the enhancing panel. The tooltip colors its Total green against the
    // enhanced item's ask, so an unnoticed under-quote reads as "this is profitable".
    let pricesPartial = false;
    // Whether a material (not the base item) went unpriced
    let materialsUnpriced = false;
    // Whether a priced input is itself a partial crafting bill (a recipe input nothing prices)
    let materialsPartial = false;
    for (const material of itemDetails.enhancementCosts || []) {
        const materialDetail = gameData.itemDetailMap[material.itemHrid];
        const priced = priceMaterial(material.itemHrid, pricingOf(priceContext));
        const price = priced.price || 0;
        if (!(price > 0) && material.count > 0) {
            pricesPartial = true;
            materialsUnpriced = true;
        }
        if (price > 0 && priced.partial && material.count > 0) materialsPartial = true;
        materialCostPerAttempt += price * material.count;
        materials.push({
            itemHrid: material.itemHrid,
            // A figure valued through the Task Tokens it costs is an estimate, and the row says so
            name: (materialDetail?.name || material.itemHrid) + (priced.tokenValued ? ' (token value)' : ''),
            countPerAction: material.count,
            unitPrice: price,
            bidPrice: priceMaterial(material.itemHrid, { mode: 'bid' }).price || 0,
        });
    }

    // Protection: the cheapest thing that will absorb a failure. A null price means nothing that
    // could protect this item has one, and then there are no protected rows to price at all —
    // rather than a set of them priced at zero, which is what used to happen
    const protectionInfo = priceProtection(itemHrid, pricingOf(priceContext));
    const protectionOptions =
        protectionInfo.price > 0 ? [{ itemHrid: protectionInfo.itemHrid, price: protectionInfo.price }] : [];
    let protectionBidPrice = 0;
    if (protectionInfo.price > 0) {
        // A copy of the item itself follows the base-item rule on the bid side too
        const bidPick =
            protectionInfo.itemHrid === itemHrid
                ? priceBase(itemHrid, { mode: 'bid' })
                : priceGuarded(protectionInfo.itemHrid, { mode: 'bid' });
        protectionBidPrice = bidPick.price || protectionInfo.price;
    }

    // Base item cost (initial investment): the guarded profit-mode price, or the cheaper of that and
    // the craft cost per the setting; the bid column reads the same chain with the bid forced
    const askBase = priceBase(itemHrid, pricingOf(priceContext));
    const bidBase = priceBase(itemHrid, { mode: 'bid' });
    const askIsCrafted = askBase.crafted;
    const baseAskPrice = askBase.price || 0;
    const baseBidPrice = bidBase.price || baseAskPrice;

    // The base item is paid once whatever happens, so an unpriced one understates every level
    if (!(baseAskPrice > 0)) pricesPartial = true;
    // An untradable cape's base is an assumption (the cape setting), not an unpriced input: on the
    // "nothing" setting it is 0, and the run is then exactly its materials, flagged partial
    const onlyBaseAssumed = Boolean(askBase.assumed) && !(baseAskPrice > 0) && !materialsUnpriced;

    return {
        onlyBaseAssumed,
        materials,
        materialCostPerAttempt,
        protectionOptions,
        protectionBidPrice,
        pricesPartial,
        // Which of the chosen inputs is a partial crafting bill: the base (the crafting choice
        // included), the materials, and the protection item the protected rows use
        basePartial: Boolean(askBase.partial),
        materialsPartial,
        protectionPartial: Boolean(protectionInfo.partial),
        baseCost: baseAskPrice,
        base: {
            baseCost: baseAskPrice,
            baseAskPrice,
            baseBidPrice,
            baseAskIsCrafted: askIsCrafted,
            baseBidIsCrafted: bidBase.crafted,
        },
    };
}

/**
 * The unrefined item behind a refined one, when the data has it.
 * @param {string} itemHrid - e.g. `/items/griffin_bulwark_refined`
 * @returns {string|null} `/items/griffin_bulwark`, or null for anything else
 */
function unrefinedBaseOf(itemHrid) {
    if (!String(itemHrid || '').endsWith('_refined')) return null;
    const base = String(itemHrid).replace(/_refined$/, '');
    return dataManager.getInitClientData()?.itemDetailMap?.[base] ? base : null;
}

/**
 * What a chosen path expects to consume, item by item.
 *
 * The path optimiser has always returned totals — so many coins in materials —
 * which is enough to compare two strategies and not enough to go and buy them.
 * This is the same arithmetic said as a list, so anything holding a plan can put
 * it on the marketplace.
 *
 * **Every count is an expectation, not a bill.** Enhancing is a Markov chain:
 * the attempt counts these quantities are multiplied out from are the *expected*
 * number of attempts along the path, and a real run will take more or fewer.
 * Buying exactly this list is buying the mean, which is the right order of
 * magnitude and the wrong number to be surprised by.
 *
 * @param {Object} parts - The pieces of a strategy
 * @param {Array<Object>} [parts.materials] - `materialBreakdown` rows, already multiplied by attempts
 * @param {number} [parts.materialMultiplier=1] - Scales the rows, for a plan that runs the
 *   same per-attempt bill a different number of times (a mirror plan's leaves)
 * @param {string} [parts.protectionItemHrid] - What the plan protects with
 * @param {number} [parts.protectionCount=0] - Expected protections consumed
 * @param {number} [parts.protectionUnitPrice=0] - Price of one
 * @param {boolean} [parts.protectionPartial=false] - The price is a lower bound or missing, not a quote
 * @param {number} [parts.mirrorCount=0] - Philosopher's Mirrors the plan combines
 * @param {number} [parts.mirrorPrice=0] - Price of one
 * @param {string} [parts.baseItemHrid] - Base item, for a plan that consumes more than the one
 *   copy its owner is assumed to be holding
 * @param {number} [parts.baseCount=0] - How many base copies the plan consumes
 * @param {number} [parts.baseUnitPrice=0] - Price of one
 * @returns {Array<{itemHrid: string, name: string, count: number, unitPrice: number,
 *   totalCost: number, kind: string}>} The bill, materials first; `kind` is one of
 *   `material`, `protection`, `mirror`, `base`
 */
export function buildMaterialBill({
    materials = [],
    materialMultiplier = 1,
    protectionItemHrid = null,
    protectionCount = 0,
    protectionUnitPrice = 0,
    protectionPartial = false,
    mirrorCount = 0,
    mirrorPrice = 0,
    baseItemHrid = null,
    baseCount = 0,
    baseUnitPrice = 0,
    copyItemHrid = null,
    copyCount = 0,
    copyUnitPrice = 0,
} = {}) {
    const gameData = dataManager.getInitClientData();
    const nameOf = (hrid) => gameData?.itemDetailMap?.[hrid]?.name || hrid;

    const bill = [];

    for (const material of materials || []) {
        const count = (material.totalQuantity || 0) * materialMultiplier;
        if (!(count > 0)) continue;
        bill.push({
            itemHrid: material.itemHrid,
            name: material.name || nameOf(material.itemHrid),
            count,
            unitPrice: material.unitPrice || 0,
            totalCost: (material.unitPrice || 0) * count,
            kind: 'material',
        });
    }

    if (protectionItemHrid && protectionCount > 0) {
        bill.push({
            itemHrid: protectionItemHrid,
            name: nameOf(protectionItemHrid),
            count: protectionCount,
            unitPrice: protectionUnitPrice,
            totalCost: protectionUnitPrice * protectionCount,
            kind: 'protection',
            ...(protectionPartial ? { partial: true } : {}),
        });
    }

    if (mirrorCount > 0) {
        bill.push({
            itemHrid: MIRROR_HRID,
            name: nameOf(MIRROR_HRID),
            count: mirrorCount,
            unitPrice: mirrorPrice,
            totalCost: mirrorPrice * mirrorCount,
            kind: 'mirror',
        });
    }

    if (baseItemHrid && baseCount > 0) {
        bill.push({
            itemHrid: baseItemHrid,
            name: nameOf(baseItemHrid),
            count: baseCount,
            unitPrice: baseUnitPrice,
            totalCost: baseUnitPrice * baseCount,
            kind: 'base',
        });
    }

    // The plain copies a refined piece is mirrored with
    if (copyItemHrid && copyCount > 0) {
        bill.push({
            itemHrid: copyItemHrid,
            name: nameOf(copyItemHrid),
            count: copyCount,
            unitPrice: copyUnitPrice,
            totalCost: copyUnitPrice * copyCount,
            kind: 'base',
        });
    }

    return bill;
}

/**
 * Build mirror-optimized result from an expanded plan
 * @param {string} itemHrid - Item being enhanced
 * @param {number} targetLevel - Target enhancement level
 * @param {Object} plan - Result of expandMirrorPlan()
 * @param {number[]} traditionalCosts - Pre-mirror cost per level
 * @param {number[]} traditionalTimes - Pre-mirror time per level
 * @param {number[]} traditionalAttempts - Pre-mirror attempts per level
 * @param {number[]} traditionalProtections - Pre-mirror protections consumed per level
 * @param {number[]} targetCosts - Post-mirror cost per level
 * @param {Object} optimalTraditional - Best non-mirror strategy for the target level
 * @param {number} mirrorPrice - Price of one Philosopher's Mirror
 * @private
 */
function buildMirrorOptimizedResult(
    itemHrid,
    targetLevel,
    plan,
    traditionalCosts,
    traditionalTimes,
    traditionalAttempts,
    traditionalProtections,
    targetCosts,
    optimalTraditional,
    mirrorPrice,
    priceContext = 'profit'
) {
    const { leaves, mirrorCount, mirrorStartLevel } = plan;

    // A refined piece is mirrored with plain copies: the primary lineage is
    // the refined item, every consumed copy is the unrefined base at its
    // level — the same enhancement bill on a far cheaper +0
    const copyHrid = unrefinedBaseOf(itemHrid);
    const copyBase = copyHrid ? priceBase(copyHrid, pricingOf(priceContext)) : null;
    const copyBasePrice = copyBase ? copyBase.price || 0 : null;
    const costOf = (level, primary) => {
        if (primary || !copyHrid || !(copyBasePrice > 0 || copyBase.assumed)) return traditionalCosts[level];
        return Math.max(0, traditionalCosts[level] - traditionalCosts[0]) + copyBasePrice;
    };

    // Every leaf is a level the plan buys outright, so it is priced at its traditional cost
    const consumedItems = leaves.map(({ level, quantity, primary }) => ({
        level,
        quantity,
        itemHrid: primary || !copyHrid ? itemHrid : copyHrid,
        primary: Boolean(primary),
        costEach: costOf(level, primary),
        totalCost: quantity * costOf(level, primary),
    }));

    const consumedItemsCost = consumedItems.reduce((sum, item) => sum + item.totalCost, 0);
    const totalMirrorsCost = mirrorCount * mirrorPrice;

    // The leaves use ordinary enhancement attempts. Each mirror then completes one more
    // guaranteed Enhancing action, whose duration is the same per-action duration as the leaves.
    const leafTime = leaves.reduce((sum, { level, quantity }) => sum + quantity * traditionalTimes[level], 0);
    const leafAttempts = leaves.reduce((sum, { level, quantity }) => sum + quantity * traditionalAttempts[level], 0);
    const perActionTime = leafAttempts > 0 ? leafTime / leafAttempts : 0;
    const totalTime = leafTime + mirrorCount * perActionTime;
    const totalAttempts = leafAttempts + mirrorCount;
    const totalProtections = leaves.reduce(
        (sum, { level, quantity }) => sum + quantity * (traditionalProtections[level] || 0),
        0
    );

    // Every leaf starts from its own base copy — a mirror plan for +10 buys several items and
    // combines them, which is the fact a totals-only answer hides and a shopping list cannot.
    // For a refined piece the primary leaf is the refined base and the rest are plain copies
    const totalBaseItems = leaves.reduce((sum, { quantity }) => sum + quantity, 0);
    const primaryBaseItems = copyHrid
        ? leaves.filter((leaf) => leaf.primary).reduce((sum, { quantity }) => sum + quantity, 0)
        : totalBaseItems;
    const copyBaseItems = copyHrid ? totalBaseItems - primaryBaseItems : 0;

    // The per-attempt material bill is the same at every level. Mirror actions consume their
    // copy item instead of the ordinary enhancement recipe, so only leaf attempts scale it.
    const materialMultiplier =
        optimalTraditional.expectedAttempts > 0 ? leafAttempts / optimalTraditional.expectedAttempts : 0;

    // For mirror phase: ONLY consumed items + mirrors
    // The consumed item costs from targetCosts already include base/materials/protection
    // NO separate base/materials/protection for main item!

    // Only read when the optimiser's own strategy spent no protection to take a price from
    const fallbackProtection =
        optimalTraditional.protectionAskPrice && optimalTraditional.protectionItemHrid
            ? null
            : getCheapestProtectionPrice(itemHrid, pricingOf(priceContext));
    return {
        protectFrom: optimalTraditional.protectFrom,
        label: optimalTraditional.protectFrom === 0 ? 'Never' : `From +${optimalTraditional.protectFrom}`,
        expectedAttempts: totalAttempts,
        totalTime: totalTime,
        baseCost: 0, // Not applicable for mirror phase
        // The +0 price inside the primary leaf's cost. That leaf is always +1 or higher, so it is
        // the traditional rows' base price, which the bill's level-0 unit price need not equal
        primaryBaseCost: optimalTraditional.baseCost,
        materialCost: 0, // Not applicable for mirror phase
        protectionCost: 0, // Not applicable for mirror phase
        protectionItemHrid: null,
        protectionCount: 0,
        consumedItemsCost,
        philosopherMirrorCost: totalMirrorsCost,
        // The recursive formula, already priced with the plain copies a refined piece consumes
        totalCost: targetCosts[targetLevel],
        mirrorStartLevel: mirrorStartLevel,
        usedMirror: true,
        traditionalCost: optimalTraditional.totalCost,
        consumedItems: consumedItems,
        mirrorCount: mirrorCount,
        consumedItemHrid: itemHrid,
        copyItemHrid: copyHrid,
        materialBill: buildMaterialBill({
            materials: optimalTraditional.materialBreakdown,
            materialMultiplier,
            protectionItemHrid: optimalTraditional.protectionItemHrid || fallbackProtection?.itemHrid,
            protectionCount: totalProtections,
            protectionUnitPrice: optimalTraditional.protectionAskPrice || fallbackProtection?.price || 0,
            // The fallback quote can be a craft bill missing an input, or nothing at all: the row then
            // says so instead of passing a lower bound (or a zero) off as the price
            protectionPartial:
                !optimalTraditional.protectionAskPrice &&
                totalProtections > 0 &&
                (!(fallbackProtection?.price > 0) || Boolean(fallbackProtection?.partial)),
            mirrorCount,
            mirrorPrice,
            baseItemHrid: itemHrid,
            baseCount: primaryBaseItems,
            baseUnitPrice: traditionalCosts[0],
            copyItemHrid: copyHrid,
            copyCount: copyBaseItems,
            copyUnitPrice: copyBasePrice || 0,
        }),
    };
}

/**
 * Calculate the gold cost of a single enhancement attempt's consumed materials (ask-side
 * market price). Materials are consumed on every attempt regardless of success/failure, and
 * this cost is the same at every enhancement level (enhancementCosts is not level-indexed).
 *
 * Pricing goes through getEnhancementMaterialPrice(), so coins are taken at face value,
 * untradeable trainee charms at their fixed price, and a one-sided market quote is filled in
 * from whichever side exists.
 *
 * The tallying now lives in `utils/enhancement-pricing.js` as `perAttemptMaterialCost`, shared
 * with the sim's advisor and the savings card. This wrapper keeps the `costPartial` field name
 * its own callers (the XP/hr table and the risk-of-ruin adapter) already read.
 * @param {Object} itemDetails - Item details containing enhancementCosts.
 * @returns {{cost: number, hasCost: boolean, costPartial: boolean}}
 */
export function calculatePerAttemptMaterialCost(itemDetails) {
    const { cost, hasCost, hasMissingPrices, hasPartialPrices } = perAttemptMaterialCost(itemDetails);
    return { cost, hasCost, costPartial: Boolean(hasMissingPrices || hasPartialPrices) };
}

/**
 * Minimum sell price that covers the total cost plus a target hourly rate for the
 * time the enhancement takes, optionally grossed up for the marketplace seller tax.
 * @param {number} totalCost - Total cost to reach the level, on one side (ask or bid)
 * @param {number} totalTimeSeconds - Total enhancing time, in seconds
 * @param {number} hourlyRate - Target coins/hour for time spent
 * @param {boolean} includeTax - Whether to gross up for the marketplace seller tax
 * @returns {number} Minimum sell price
 */
export function calculateMinimumSellPrice(totalCost, totalTimeSeconds, hourlyRate, includeTax) {
    const breakeven = totalCost + hourlyRate * (totalTimeSeconds / 3600);
    // Nothing to gross up for an Iron Cow character: it has no market access to pay
    // the seller tax on in the first place.
    const taxRate = isIronCowCharacter() ? 0 : MARKET_TAX;
    if (!includeTax || !(taxRate > 0) || !(breakeven > 0) || !Number.isFinite(breakeven)) return breakeven;
    // The game pays floor(price * 0.96) for one listing, so the lowest price that nets the breakeven in whole coins
    return breakEvenBid(breakeven, taxRate);
}

/**
 * Whose teas a crafted base item was costed with, as a small line under its row's label.
 * @param {string} itemHrid - The base item
 * @returns {string} HTML, '' when nothing crafts the item
 */
function craftTeasNote(itemHrid) {
    const type = findProducingAction(itemHrid, { primaryOnly: true })?.action?.type;
    if (!type) return '';
    const { teas } = describeActionContextSource(type);
    return `<div style="font-size: 0.85em; opacity: 0.75;">${escapeHtml(teas)}</div>`;
}

/**
 * The craft from an enhanced copy of the recipe's base that undercuts a cost of making the item, if one does.
 *
 * Priced on the ask, like the section it is drawn in: the base's real listing at each level (never a lone bid
 * or an estimate), the craft's other inputs after Artisan, and the enhance from where the craft lands on the
 * section's own bench. Nothing is remembered here, so a moved price is read at once; the enhancing runs are
 * solved once by the calculator's memo.
 *
 * @param {string} itemHrid - Item HRID
 * @param {number} targetLevel - Level wanted
 * @param {Object} config - Enhancement configuration of the section
 * @param {number} below - The cost to beat, base item included
 * @returns {Object|null} From `cheapestEnhancedBase`, plus `baseHrid` and `baseName`; null when there is no such
 *   craft, the character cannot start it or has no market, or nothing priced beats `below`
 */
export function enhancedBaseCraft(itemHrid, targetLevel, config, below) {
    const items = dataManager.getInitClientData()?.itemDetailMap;
    const action = findProducingAction(itemHrid, { primaryOnly: true })?.action;
    const baseHrid = action?.upgradeItemHrid;
    if (!baseHrid || action.retainAllEnhancement || !items?.[baseHrid] || isIronCowCharacter()) return null;
    if (actionStartEligibility(action).status === 'blocked') return null;

    const inputs = getProductionCostDetailed(itemHrid, 'ask').direct;
    if (!inputs || inputs.partial) return null;

    const itemDetails = items[itemHrid];
    let run = null;
    const finishCost = (from) => {
        run ??= {
            materials: perAttemptMaterialCost(itemDetails, { mode: 'ask' }),
            protection: priceProtection(itemHrid, { mode: 'ask' }),
        };
        const { materials, protection } = run;
        if (materials.hasMissingPrices || materials.hasPartialPrices) return null;
        const { rows, cheapestIndex } = sweepProtectFrom({
            chain: enhancementChain(itemDetails.itemLevel || 1, config),
            targetLevel,
            startLevel: from,
            materialCostPerAttempt: materials.cost,
            protectionOptions: protection.price > 0 ? [{ itemHrid: protection.itemHrid, price: protection.price }] : [],
        });
        const row = rows[cheapestIndex];
        if (!row || !(row.expectedCost > 0) || (row.protections > 0 && protection.partial)) return null;
        return row.expectedCost;
    };
    const best = cheapestEnhancedBase({
        targetLevel,
        inputsCost: inputs.cost,
        basePrice: (level) => {
            const priced = priceAtLevel(baseHrid, level, { mode: 'ask' });
            return priced.price > 0 && !priced.bidOnly && !priced.estimated ? priced.price : null;
        },
        finishCost,
        below,
    });
    return best ? { ...best, baseHrid, baseName: items[baseHrid].name || baseHrid } : null;
}

/**
 * The line for {@link enhancedBaseCraft}, '' when there is nothing cheaper to say.
 * @param {string} itemHrid - Item HRID
 * @param {number} targetLevel - Level wanted
 * @param {Object} enhancementParams - The section's bench
 * @param {number} total - The section's cheapest total, base item included
 * @returns {string} HTML
 */
function enhancedBaseLine(itemHrid, targetLevel, enhancementParams, total) {
    try {
        const craft = enhancedBaseCraft(itemHrid, targetLevel, enhancementParams, total);
        if (!craft) return '';
        const title =
            `+${craft.baseLevel} base ${formatLargeNumber(craft.basePrice)}, other inputs ` +
            `${formatLargeNumber(craft.inputsCost)}, expected enhancing ${formatLargeNumber(craft.finish)}. ` +
            `If it lands on the lowest level: ${formatLargeNumber(craft.worstCost)}`;
        return (
            `<div class="mwi-enhanced-base-craft" title="${escapeHtml(title)}" ` +
            `style="margin-top: 4px; color: ${config.COLOR_TOOLTIP_PROFIT};">` +
            `Craft from ${escapeHtml(craft.baseName)} +${craft.baseLevel}: ${formatLargeNumber(craft.cost)}, ` +
            `${upgradeLandingText(craft)}</div>`
        );
    } catch (error) {
        console.error('[Enhancement Tooltip] Pricing the craft from an enhanced base failed:', error);
        return '';
    }
}

/**
 * Build HTML for enhancement tooltip section
 * @param {Object} enhancementData - Enhancement analysis from calculateEnhancementPath()
 * @returns {string} HTML string
 */
export function buildEnhancementTooltipHTML(enhancementData) {
    if (!enhancementData || !enhancementData.optimalStrategy) {
        return '';
    }

    const {
        itemHrid,
        targetLevel,
        optimalStrategy,
        xpPerHour,
        totalExpectedXP,
        paramsNote,
        enhancementParams,
        pricesPartial: someInputUnpriced,
        inputsPartial,
    } = enhancementData;
    // An input nobody prices, or a chosen input that is itself a partial crafting bill: either way the
    // total is an under-quote (the same two flags net worth and the inventory badges read together)
    const pricesPartial = someInputUnpriced === true || inputsPartial === true;

    // Validate required fields
    if (
        typeof optimalStrategy.expectedAttempts !== 'number' ||
        typeof optimalStrategy.totalTime !== 'number' ||
        typeof optimalStrategy.materialCost !== 'number' ||
        typeof optimalStrategy.totalCost !== 'number'
    ) {
        console.error('[Enhancement Tooltip] Missing required fields in optimal strategy:', optimalStrategy);
        return '';
    }

    let html =
        `<div ${sectionAttributes('path', itemHrid, targetLevel)} ` +
        'style="border-top: 1px solid rgba(255,255,255,0.2); margin-top: 8px; padding-top: 8px;">';
    html +=
        '<div style="font-weight: bold; margin-bottom: 4px;">ENHANCEMENT PATH (+0 → +' +
        targetLevel +
        ')' +
        buildSourceChipHTML(enhancementParams) +
        '</div>';
    html += '<div style="font-size: 0.9em; margin-left: 8px;">';

    // Optimal strategy
    if (optimalStrategy.protectFrom === 0) {
        html += '<div>No protection needed for +' + targetLevel + '</div>';
    } else {
        html += '<div>Protect from: ' + optimalStrategy.label + '</div>';
    }

    // Show Philosopher's Mirror usage if applicable
    if (optimalStrategy.usedMirror && optimalStrategy.mirrorStartLevel) {
        html +=
            '<div style="color: ' +
            config.COLOR_MIRROR +
            ';">Uses Philosopher\'s Mirror from +' +
            optimalStrategy.mirrorStartLevel +
            '</div>';
    }

    html += '<div>Expected Attempts: ' + formatLargeNumber(optimalStrategy.expectedAttempts.toFixed(1)) + '</div>';

    // Costs table
    html += '<div style="margin-top: 8px;">';
    html += `<table style="width: 100%; border-collapse: collapse; font-size: 0.85em; color: ${config.COLOR_TOOLTIP_INFO};">`;

    // Table header
    html += `<tr style="border-bottom: 1px solid ${config.COLOR_BORDER};">`;
    html += '<th style="padding: 2px 4px; text-align: left;">Material</th>';
    html += '<th style="padding: 2px 4px; text-align: center;">Count</th>';
    html += '<th style="padding: 2px 4px; text-align: right;">Ask</th>';
    html += '<th style="padding: 2px 4px; text-align: right;">Bid</th>';
    html += '</tr>';

    // Hoisted so both breakdowns populate them and the minimum-sell section below can read them
    let totalAsk = 0;
    let totalBid = 0;

    // Check if using mirror optimization
    if (optimalStrategy.usedMirror && optimalStrategy.consumedItems && optimalStrategy.consumedItems.length > 0) {
        // Mirror-optimized breakdown
        // Calculate totals for mirror path

        // Consumed items (enhanced items at specific levels)
        const sortedConsumed = [...optimalStrategy.consumedItems]
            .filter((item) => item.quantity > 0)
            .sort((a, b) => b.level - a.level);

        const gameData = dataManager.getInitClientData();
        const consumedHrid = optimalStrategy.consumedItemHrid ?? itemHrid;

        const consumedRows = sortedConsumed.map((item) => {
            // Each leaf names its own item: the refined primary, or the plain
            // copy a refined piece is mirrored with
            const hrid = item.itemHrid || consumedHrid;
            const name = gameData?.itemDetailMap?.[hrid]?.name || hrid;
            // The same rule as every other row of this table, with the side its column names
            // A lone bid is not an ask: a copy nobody lists costs what the plan makes it for
            const asked = priceAtLevel(hrid, item.level, { mode: 'ask' });
            const askPrice = (!asked.bidOnly && asked.price) || item.costEach;
            const bidPrice = priceAtLevel(hrid, item.level, { mode: 'bid' }).price || item.costEach;
            totalAsk += askPrice * item.quantity;
            totalBid += bidPrice * item.quantity;
            return { name: name + ' +' + item.level, count: item.quantity, askPrice, bidPrice };
        });

        // Philosopher's Mirror row
        if (optimalStrategy.philosopherMirrorCost > 0 && optimalStrategy.mirrorCount > 0) {
            // The same rule as the plan above, with the side each column names
            const mirrorAsk = priceMirror({ mode: 'ask' }).price || 0;
            const mirrorBid = priceMirror({ mode: 'bid' }).price || 0;
            totalAsk += mirrorAsk * optimalStrategy.mirrorCount;
            totalBid += mirrorBid * optimalStrategy.mirrorCount;
            consumedRows.push({
                name: "Philosopher's Mirror",
                count: optimalStrategy.mirrorCount,
                askPrice: mirrorAsk,
                bidPrice: mirrorBid,
            });
        }

        // Color total ask/bid by comparison to market price of enhanced item
        const enhancedPrices = getItemPrices(itemHrid, targetLevel);
        const totalAskColor =
            enhancedPrices?.ask > 0
                ? totalAsk < enhancedPrices.ask
                    ? config.COLOR_TOOLTIP_PROFIT
                    : config.COLOR_TOOLTIP_LOSS
                : '';
        const totalBidColor =
            enhancedPrices?.bid > 0
                ? totalBid < enhancedPrices.bid
                    ? config.COLOR_TOOLTIP_PROFIT
                    : config.COLOR_TOOLTIP_LOSS
                : '';

        // Total row
        html += `<tr style="border-bottom: 1px solid ${config.COLOR_BORDER};">`;
        html += '<td style="padding: 2px 4px; font-weight: bold;">Total</td>';
        html += '<td style="padding: 2px 4px; text-align: center;"></td>';
        html += `<td style="padding: 2px 4px; text-align: right; font-weight: bold;${totalAskColor ? ' color: ' + totalAskColor + ';' : ''}">${formatLargeNumber(totalAsk)}</td>`;
        html += `<td style="padding: 2px 4px; text-align: right; font-weight: bold;${totalBidColor ? ' color: ' + totalBidColor + ';' : ''}">${formatLargeNumber(totalBid)}</td>`;
        html += '</tr>';

        // Item rows
        for (const row of consumedRows) {
            html += '<tr>';
            html += `<td style="padding: 2px 4px;">${row.name}</td>`;
            html += `<td style="padding: 2px 4px; text-align: center;">${formatKMB(row.count)}</td>`;
            html += `<td style="padding: 2px 4px; text-align: right;">${formatLargeNumber(row.askPrice)}</td>`;
            html += `<td style="padding: 2px 4px; text-align: right;">${formatLargeNumber(row.bidPrice)}</td>`;
            html += '</tr>';
        }
    } else {
        // Traditional (non-mirror) breakdown
        // Calculate totals
        let totalCount = 1; // Base item counts as 1
        totalAsk = optimalStrategy.baseAskPrice || optimalStrategy.baseCost;
        totalBid = optimalStrategy.baseBidPrice || optimalStrategy.baseCost;

        const rows = [];

        // Base item row
        const baseItemLabel = optimalStrategy.baseAskIsCrafted ? `Craft Item${craftTeasNote(itemHrid)}` : 'Buy Item';
        rows.push({
            name: toolashaConfig.isFeatureEnabled('enhanceSim_baseItemCraftingCost') ? baseItemLabel : 'Base Item',
            count: 1,
            askPrice: optimalStrategy.baseAskPrice || optimalStrategy.baseCost,
            bidPrice: optimalStrategy.baseBidPrice || optimalStrategy.baseCost,
        });

        // Material rows
        if (optimalStrategy.materialBreakdown && optimalStrategy.materialBreakdown.length > 0) {
            for (const mat of optimalStrategy.materialBreakdown) {
                const count = mat.totalQuantity;
                const askPrice = mat.unitPrice;
                const bidPrice = mat.bidPrice || mat.unitPrice;
                // Coins are an amount, not items: their row shows no count and neither does the total
                if (mat.itemHrid !== '/items/coin') totalCount += count;
                totalAsk += askPrice * count;
                totalBid += bidPrice * count;
                rows.push({ name: mat.name, count, askPrice, bidPrice, isCoin: mat.itemHrid === '/items/coin' });
            }
        }

        // Protection row
        if (optimalStrategy.protectionCost > 0 && optimalStrategy.protectionCount > 0) {
            const count = optimalStrategy.protectionCount;
            const askPrice = optimalStrategy.protectionAskPrice || 0;
            const bidPrice = optimalStrategy.protectionBidPrice || askPrice;
            totalCount += count;
            totalAsk += askPrice * count;
            totalBid += bidPrice * count;

            let protName = 'Protection';
            if (optimalStrategy.protectionItemHrid) {
                const gameData = dataManager.getInitClientData();
                const protDetails = gameData?.itemDetailMap[optimalStrategy.protectionItemHrid];
                if (protDetails?.name) {
                    protName = protDetails.name;
                }
            }
            rows.push({ name: protName, count, askPrice, bidPrice });
        }

        // Color total ask/bid by comparison to market price of enhanced item
        const enhancedPrices = getItemPrices(itemHrid, targetLevel);
        const totalAskColor =
            enhancedPrices?.ask > 0
                ? totalAsk < enhancedPrices.ask
                    ? config.COLOR_TOOLTIP_PROFIT
                    : config.COLOR_TOOLTIP_LOSS
                : '';
        const totalBidColor =
            enhancedPrices?.bid > 0
                ? totalBid < enhancedPrices.bid
                    ? config.COLOR_TOOLTIP_PROFIT
                    : config.COLOR_TOOLTIP_LOSS
                : '';

        // Total row
        html += `<tr style="border-bottom: 1px solid ${config.COLOR_BORDER};">`;
        html += '<td style="padding: 2px 4px; font-weight: bold;">Total</td>';
        html += `<td style="padding: 2px 4px; text-align: center;">${formatKMB(totalCount)}</td>`;
        html += `<td style="padding: 2px 4px; text-align: right; font-weight: bold;${totalAskColor ? ' color: ' + totalAskColor + ';' : ''}">${formatLargeNumber(totalAsk)}</td>`;
        html += `<td style="padding: 2px 4px; text-align: right; font-weight: bold;${totalBidColor ? ' color: ' + totalBidColor + ';' : ''}">${formatLargeNumber(totalBid)}</td>`;
        html += '</tr>';

        // Item rows
        for (const row of rows) {
            html += '<tr>';
            html += `<td style="padding: 2px 4px;">${row.name}</td>`;
            if (row.isCoin) {
                html += '<td style="padding: 2px 4px; text-align: center;">—</td>';
                html += `<td style="padding: 2px 4px; text-align: right;">${formatLargeNumber(row.count)}</td>`;
                html += `<td style="padding: 2px 4px; text-align: right;">${formatLargeNumber(row.count)}</td>`;
            } else {
                html += `<td style="padding: 2px 4px; text-align: center;">${formatKMB(row.count)}</td>`;
                html += `<td style="padding: 2px 4px; text-align: right;">${formatLargeNumber(row.askPrice)}</td>`;
                html += `<td style="padding: 2px 4px; text-align: right;">${formatLargeNumber(row.bidPrice)}</td>`;
            }
            html += '</tr>';
        }
    }

    html += '</table>';
    if (pricesPartial) {
        // Same wording the enhancing panel uses for the same condition, so the two surfaces
        // never say different things about the same missing quote
        html += `<div style="margin-top: 4px; color: ${config.COLOR_TOOLTIP_LOSS};">Some inputs have no price; costs are understated.</div>`;
    }
    html += '</div>';
    // An unpriced input makes both figures a floor, and the line then has to undercut that floor
    html += enhancedBaseLine(
        itemHrid,
        targetLevel,
        enhancementParams,
        Math.min(optimalStrategy.totalCost, totalAsk || Infinity)
    );

    // Time estimate
    const totalSeconds = optimalStrategy.totalTime;

    if (totalSeconds < 60) {
        // Less than 1 minute: show seconds
        html += '<div>Time: ~' + Math.round(totalSeconds) + ' seconds</div>';
    } else if (totalSeconds < 3600) {
        // Less than 1 hour: show minutes
        const minutes = Math.round(totalSeconds / 60);
        html += '<div>Time: ~' + minutes + ' minutes</div>';
    } else if (totalSeconds < 86400) {
        // Less than 1 day: show hours
        const hours = (totalSeconds / 3600).toFixed(1);
        html += '<div>Time: ~' + hours + ' hours</div>';
    } else {
        // 1 day or more: show days
        const days = (totalSeconds / 86400).toFixed(1);
        html += '<div>Time: ~' + days + ' days</div>';
    }

    // On the Pro path only: what a pro would make selling at the item's market price, from this section's own
    // totals and time, so the player can see whether a price is one a pro would work for
    if (describeEnhancementSource(enhancementParams).kind === 'pro') {
        try {
            const line = proSellLineText({
                itemHrid,
                level: targetLevel,
                totalAsk,
                totalBid,
                seconds: totalSeconds,
                partial: pricesPartial,
            });
            html += `<div class="mwi-pro-sell-rate" style="margin-top: 4px;">${line}</div>`;
        } catch (error) {
            console.error('[Enhancement Tooltip] Pro sell rate failed:', error);
        }
    }

    if (xpPerHour !== null && xpPerHour > 0) {
        html += '<div style="margin-top: 4px;">XP/hr: ' + formatLargeNumber(xpPerHour) + '</div>';
    }
    if (totalExpectedXP !== null && totalExpectedXP > 0) {
        html += '<div>Total XP: ~' + formatLargeNumber(totalExpectedXP) + '</div>';
    }

    // Target hourly rate / minimum sell price — only when a rate is configured.
    // The rate is a text setting, so it is read with getSettingValue(); getSetting() only
    // ever answers with a boolean and would silently parse to 0 here.
    const hourlyRate = parseItemCount(config.getSettingValue('itemTooltip_enhancingHourlyRate', ''), 0);
    // On the Pro path a pro rate, when set, replaces the player's own target: a pro always pays the seller tax
    const isProPath = describeEnhancementSource(enhancementParams).kind === 'pro';
    const proRate = isProPath ? proHourlyRate() : 0;
    const priceColor = (price, minimum) =>
        price > 0 ? (price >= minimum ? config.COLOR_TOOLTIP_PROFIT : config.COLOR_TOOLTIP_LOSS) : '';
    const priceSpan = (price, minimum) => {
        const color = priceColor(price, minimum);
        return `<span${color ? ` style="color: ${color};"` : ''}>${formatKMB3Digits(minimum)}</span>`;
    };

    if (proRate > 0) {
        html += '<div style="margin-top: 4px;">Pro rate: ' + formatKMB3Digits(proRate) + '/hr</div>';
        const atAsk = priceAtRate(totalAsk, totalSeconds, proRate);
        const atBid = priceAtRate(totalBid, totalSeconds, proRate);
        if (pricesPartial) {
            html += '<div>Pro would sell at: some inputs have no price, so no figure</div>';
        } else if (atAsk !== null && atBid !== null) {
            const enhancedPrices = getItemPrices(itemHrid, targetLevel);
            html += `<div>Pro would sell at: ${priceSpan(enhancedPrices?.ask, atAsk)} (ask) / `;
            html += `${priceSpan(enhancedPrices?.bid, atBid)} (bid)</div>`;
        }
    } else if (hourlyRate > 0) {
        const includeTax = config.getSetting('itemTooltip_enhancingHourlyRateTax');
        const minSellAsk = calculateMinimumSellPrice(totalAsk, optimalStrategy.totalTime, hourlyRate, includeTax);
        const minSellBid = calculateMinimumSellPrice(totalBid, optimalStrategy.totalTime, hourlyRate, includeTax);

        const enhancedPrices = getItemPrices(itemHrid, targetLevel);

        html += '<div style="margin-top: 4px;">Your rate: ' + formatKMB3Digits(hourlyRate) + '/hr</div>';
        html += '<div>Minimum sell: ';
        html += `${priceSpan(enhancedPrices?.ask, minSellAsk)}(ask)/`;
        html += `${priceSpan(enhancedPrices?.bid, minSellBid)}(bid)`;
        html += '</div>';
    }

    // A quiet note, not a warning: these numbers are only as true as the stats behind them,
    // and a hand-entered stat is the one place they can quietly stop describing this character
    if (paramsNote) {
        html += `<div style="margin-top: 4px; font-size: 0.8em; opacity: 0.6;">${paramsNote}</div>`;
    }

    html += '</div>'; // Close margin-left div
    html += '</div>'; // Close main container

    return html;
}

/**
 * Redraw every enhancement section currently on screen with whatever source is now active.
 *
 * The sections are plain HTML inside a game tooltip, so the cheapest correct refresh is to
 * rebuild the same section from the same item and level and swap it in. Anything still open
 * therefore switches the moment the toggle flips, rather than showing the old kit's numbers
 * under the new kit's label until the next hover.
 */
export function rerenderOpenEnhancementSections() {
    if (typeof document === 'undefined') return;

    for (const section of document.querySelectorAll(`[${SECTION_ATTR}]`)) {
        try {
            const itemHrid = section.getAttribute('data-toolasha-enh-item');
            if (!itemHrid) continue;

            const kind = section.getAttribute(SECTION_ATTR);
            const params = enhancementParamsFor('tooltip', itemHrid);

            let html;
            if (kind === 'milestones') {
                html = buildEnhancementMilestonesHTML(itemHrid, params);
            } else {
                const level = parseInt(section.getAttribute('data-toolasha-enh-level'), 10);
                const data =
                    level > 0 ? calculateEnhancementPath(itemHrid, level, params, { priceContext: 'ask' }) : null;
                html = data ? buildEnhancementTooltipHTML(data) : '';
            }

            // An empty rebuild means the new params produced nothing to say; leaving the old
            // section up would label it with a source that did not produce it, so it goes
            section.outerHTML = html;
        } catch (error) {
            console.error('[Enhancement Tooltip] Failed to redraw section for new stats source:', error);
        }
    }
}

let _sourceToggleHandlers = null;

/**
 * Make the source chip live: clicking it, or pressing P while a section is on screen, switches
 * the prediction between the player's own stats and pro rates and redraws what is open.
 *
 * The key is what makes the toggle usable on a hover tooltip, which vanishes the moment the
 * pointer leaves the item it describes — there is no way to walk the cursor over to the chip.
 * The chip stays clickable for the tooltips that do stay open (item click popups).
 */
export function installEnhancementSourceToggle() {
    if (typeof document === 'undefined' || _sourceToggleHandlers) return;

    const flip = () => {
        toggleProRates();
        rerenderOpenEnhancementSections();
    };

    const onClick = (event) => {
        const chip = event.target?.closest?.(`.${SOURCE_CHIP_CLASS}`);
        if (!chip) return;
        event.preventDefault();
        event.stopPropagation();
        flip();
    };

    const onKeyDown = (event) => {
        if (event.key?.toLowerCase() !== 'p' || event.ctrlKey || event.altKey || event.metaKey) return;

        // Never steal a keystroke from chat, a price box or any other field being typed into
        const target = event.target;
        const tag = target?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;

        // Only meaningful while a prediction is actually on screen to be re-sourced
        if (!document.querySelector(`[${SECTION_ATTR}]`)) return;

        event.preventDefault();
        flip();
    };

    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    // A change to the Pro kit redraws what is open
    const unsubscribe = PRO_BENCH_SETTING_KEYS.map((key) =>
        config.onSettingChange?.(key, rerenderOpenEnhancementSections)
    );
    _sourceToggleHandlers = { onClick, onKeyDown, unsubscribe };
}

/**
 * Remove the source toggle's listeners.
 */
export function uninstallEnhancementSourceToggle() {
    if (typeof document === 'undefined' || !_sourceToggleHandlers) return;

    document.removeEventListener('click', _sourceToggleHandlers.onClick, true);
    document.removeEventListener('keydown', _sourceToggleHandlers.onKeyDown, true);
    _sourceToggleHandlers.unsubscribe.forEach((off) => off?.());
    _sourceToggleHandlers = null;
}

const MILESTONE_LEVELS = [5, 7, 10, 12];

/**
 * Build compact enhancement milestones HTML for unenhanced item tooltips
 * Shows expected cost and XP for +5, +7, +10, +12
 * @param {string} itemHrid - Item HRID
 * @param {Object} enhancementConfig - Enhancement configuration from getEnhancingParams()
 * @returns {string} HTML string, or empty string if item is not enhanceable
 */
export function buildEnhancementMilestonesHTML(itemHrid, enhancementConfig) {
    const gameData = dataManager.getInitClientData();
    if (!gameData) return '';

    const itemDetails = gameData.itemDetailMap[itemHrid];
    if (!itemDetails?.enhancementCosts?.length) return '';

    const showPrices = config.getSetting('itemTooltip_prices');
    const useKMB = isAbbreviationEnabled();
    const fmtXp = (n) =>
        n != null && n > 0 ? (useKMB ? formatLargeNumber(n, 0) : numberFormatter(Math.round(n))) : '—';
    // Costs and prices defer to the configured formatting precision (a fixed one rounds close ask/bid
    // values to the same string)
    const fmtCost = (n) =>
        n != null && n > 0 ? (useKMB ? formatLargeNumber(n) : numberFormatter(Math.round(n))) : '—';

    const rows = [];
    for (const level of MILESTONE_LEVELS) {
        const data = calculateEnhancementPath(itemHrid, level, enhancementConfig, { priceContext: 'ask' });
        if (!data) continue;

        // An input nobody prices counts as 0 in the total: a floor, which the full tooltip says in words and
        // this compact row says with a leading "≥"
        const partial = data.pricesPartial === true || data.inputsPartial === true;
        // With no figure at all (everything unpriced) there is no floor to name: the dash stands alone
        const total = fmtCost(data.optimalStrategy.totalCost);
        const cost = partial && total !== '—' ? `≥${total}` : total;
        const xp = data.totalExpectedXP !== null ? fmtXp(Math.round(data.totalExpectedXP)) : '—';

        let ask = '—';
        let bid = '—';
        if (showPrices) {
            const prices = getItemPrices(itemHrid, level);
            ask = fmtCost(prices?.ask);
            bid = fmtCost(prices?.bid);
        }

        rows.push({ level, cost, xp, ask, bid, partial });
    }

    if (rows.length === 0) return '';

    const tdStyle = (align = 'right', color = '') =>
        `style="padding: 1px 6px; text-align: ${align};${color ? ` color: ${color};` : ''}"`;
    const thStyle = (align = 'right') =>
        `style="padding: 1px 6px; text-align: ${align}; opacity: 0.6; font-weight: normal;"`;

    let html =
        `<div ${sectionAttributes('milestones', itemHrid, 0)} ` +
        'style="border-top: 1px solid rgba(255,255,255,0.2); margin-top: 8px; padding-top: 8px;">';
    html +=
        '<div style="font-weight: bold; margin-bottom: 4px;">Enhancement Milestones' +
        buildSourceChipHTML(enhancementConfig) +
        '</div>';
    html += '<table style="font-size: 0.9em; border-collapse: collapse; width: 100%;">';
    html += '<thead><tr>';
    html += `<th ${thStyle('left')}>Level</th>`;
    html += `<th ${thStyle()}>Cost</th>`;
    if (showPrices) html += `<th ${thStyle()}>Ask / Bid</th>`;
    html += `<th ${thStyle()}>XP</th>`;
    html += '</tr></thead><tbody>';

    for (const row of rows) {
        html += '<tr>';
        html += `<td ${tdStyle('left', config.COLOR_TOOLTIP_INFO)}>+${row.level}</td>`;
        const costTitle = row.partial ? ' title="Some inputs have no price; the cost is understated."' : '';
        html += `<td ${tdStyle('right', config.COLOR_TOOLTIP_INFO)}${costTitle}>${row.cost}</td>`;
        if (showPrices) {
            html += `<td ${tdStyle('right', config.COLOR_TOOLTIP_INFO)}>${row.ask} / ${row.bid}</td>`;
        }
        html += `<td ${tdStyle('right', config.COLOR_XP_RATE)}>${row.xp}</td>`;
        html += '</tr>';
    }

    html += '</tbody></table>';

    const paramsNote = describeEnhancementSource(enhancementConfig).detail;
    if (paramsNote) {
        html += `<div style="font-size: 0.8em; opacity: 0.6; margin-top: 2px;">${paramsNote}</div>`;
    }

    html += '</div>';

    return html;
}
