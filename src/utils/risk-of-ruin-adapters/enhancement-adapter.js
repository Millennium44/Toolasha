/**
 * Enhancement Risk-of-Ruin Adapter
 *
 * Walks the same per-level success-rate / failure-destination / blessed-tea-skip transition
 * model as calculateEnhancement()'s exact Markov chain (src/utils/enhancement-calculator.js),
 * but as a step-by-step Monte Carlo walk against a gold balance instead of a closed-form
 * expectation. Every attempt costs materials (calculatePerAttemptMaterialCost, same value at
 * every level) and its share of the hourly tea cost regardless of outcome, plus a protection-item cost specifically when a
 * protected attempt fails.
 *
 * Unlike chests/alchemy, enhancing has no monetary payout branch at all — every outcome is a
 * pure cost, there is no "success revenue" modeled here (the target level itself is the goal,
 * not a resale value). That means the expected per-attempt gold change is always negative, so
 * the Lundberg bound is never meaningful for this mode (findAdjustmentCoefficient always
 * returns null) — only the Monte Carlo estimate applies. This is the correct, expected
 * behavior of a pure-cost process, not a defect; callers must surface it as such rather than
 * treating a `meaningful: false` result as broken.
 */

import dataManager from '../../core/data-manager.js';
import { calculateEnhancement, protectionKeepChance, BLESSED_TEA_BASE_CHANCE } from '../enhancement-calculator.js';
import {
    calculatePerAttemptMaterialCost,
    getCheapestProtectionPrice,
} from '../../features/enhancement/tooltip-enhancement.js';
import { enhancingTeaSlots } from '../enhancement-gear-detector.js';
import { getItemPrice } from '../market-data.js';
import { calculateTeaCostsPerHour } from '../profit-helpers.js';
import { drawFromDistribution } from '../risk-of-ruin-engine.js';

/**
 * Build the per-level outcome list a single attempt at enhancement level `i` can produce,
 * mirroring calculateEnhancement()'s markov.set(...) transitions exactly.
 * @returns {Array<{prob: number, nextLevel: number, net: number}>}
 */
function buildLevelOutcomes({
    i,
    successChance,
    targetLevel,
    protectFrom,
    blessedTea,
    skipRatio,
    costPerAttempt,
    protectionCostOnFailure,
    keepChance = 0,
}) {
    const isProtected = protectFrom > 0 && i >= protectFrom;
    const failureDestination = isProtected ? i - 1 : 0;
    const failureNet = -(costPerAttempt + (isProtected ? protectionCostOnFailure : 0));

    // The consumed-protection failure (the plain failure when nothing is protected) always comes first
    const failureProb = 1 - successChance;
    const kept = isProtected ? failureProb * keepChance : 0;
    const outcomes = [{ prob: failureProb - kept, nextLevel: failureDestination, net: failureNet }];
    // Conservation: the protection item is kept, so that failure costs only the materials. The fall is the same
    if (kept > 0) outcomes.push({ prob: kept, nextLevel: failureDestination, net: -costPerAttempt });

    if (blessedTea) {
        const skipChance = successChance * skipRatio;
        const remainingSuccess = successChance - skipChance;
        const normalDestination = Math.min(targetLevel, i + 1);
        const skipDestination = Math.min(targetLevel, i + 2);

        if (normalDestination === skipDestination) {
            outcomes.push({ prob: successChance, nextLevel: normalDestination, net: -costPerAttempt });
        } else {
            outcomes.push({ prob: remainingSuccess, nextLevel: normalDestination, net: -costPerAttempt });
            outcomes.push({ prob: skipChance, nextLevel: skipDestination, net: -costPerAttempt });
        }
    } else {
        outcomes.push({ prob: successChance, nextLevel: Math.min(targetLevel, i + 1), net: -costPerAttempt });
    }

    return outcomes;
}

/**
 * Build the level-by-level risk-of-ruin model for enhancing one item to a target level.
 * @param {string} itemHrid - Item being enhanced.
 * @param {Object} params - Same shape as calculateEnhancement()'s params (enhancingLevel,
 *   toolBonus, itemLevel, targetLevel, startLevel, protectFrom, blessedTea, guzzlingBonus, ...), where
 *   `conservation` is the worn talisman's chance as a decimal (0 or missing: none), plus `teas`, the tea
 *   flags the bench was built with (getEnhancingParams().teas): each one is charged by the clock.
 * @returns {{
 *   costPerAttempt: number,
 *   teaCostPerAttempt: number,
 *   protectionCostOnFailure: number,
 *   maxSinglePossibleLoss: number,
 *   expectedAttempts: number,
 *   expectedProtectionCount: number,
 *   expectedTotalCost: number,
 *   perLevelOutcomeDistributions: Array<Array<{prob: number, net: number}>>,
 *   stepFn: function(state: Object, rng: function(): number): Object,
 *   isTargetReached: function(state: Object): boolean,
 *   initialState: {level: number},
 * }|{error: 'incomplete-prices'}|null} null if the item/params are invalid; a tagged error
 *   means a material, a tea or a reachable protection cost has no known price. costPerAttempt is
 *   materials plus teaCostPerAttempt. expectedTotalCost is
 *   the closed-form expected gold spend from startLevel to targetLevel (attempts * costPerAttempt
 *   + protectionCount * protectionCostOnFailure) — the natural costPerAction for a depth-cap
 *   check against the resulting item, since exactly one item at targetLevel is produced per
 *   completed run.
 */
export function buildEnhancementModel(itemHrid, params) {
    const itemDetails = dataManager.getItemDetails(itemHrid);
    if (!itemDetails?.enhancementCosts?.length) return null;

    const {
        targetLevel,
        startLevel = 0,
        protectFrom = 0,
        blessedTea = false,
        guzzlingBonus = 1.0,
        blessedTeaBonus = BLESSED_TEA_BASE_CHANCE,
    } = params;

    const perAttemptMaterial = calculatePerAttemptMaterialCost(itemDetails);
    if (perAttemptMaterial.costPartial) return { error: 'incomplete-prices' };

    // The teas the success rate and speed already assume, at the same drink concentration (`guzzlingBonus` is 1 + it).
    // Priced as the transmute model's are. An unpriced one is refused like a partial material, never free
    const teaCosts = calculateTeaCostsPerHour({
        drinkSlots: enhancingTeaSlots(params.teas),
        drinkConcentration: guzzlingBonus - 1,
        getItemPrice,
    });
    if (teaCosts.hasMissingPrices) return { error: 'incomplete-prices' };

    let protectionCostOnFailure = 0;
    // Conservation (the talisman's chance, a decimal) keeps the protection item some of the time; never a Mirror
    let keepChance = 0;
    if (protectFrom > 0 && protectFrom < targetLevel) {
        const protection = getCheapestProtectionPrice(itemHrid);
        // A protection whose own bill has an unpriced input is a lower bound: refused like a partial material
        if (!Number.isFinite(protection?.price) || protection.partial) return { error: 'incomplete-prices' };
        protectionCostOnFailure = protection.price;
        keepChance = protectionKeepChance(params.conservation, protection.itemHrid);
    }

    // The same keep chance the calculator thins its protection count with, so the expected figures agree
    let calc;
    try {
        calc = calculateEnhancement({ ...params, conservation: keepChance });
    } catch {
        return null;
    }
    if (!calc?.successRates?.length) return null;

    const teaCostPerAttempt = (teaCosts.totalCostPerHour * calc.perActionTime) / 3600;
    const costPerAttempt = perAttemptMaterial.cost + teaCostPerAttempt;

    // Same double-jump ratio buildEnhancementMarkov() applies: the item's own blessed-tea
    // flatBoost when the caller read one, otherwise the 1% base, scaled by guzzling.
    const skipRatio = blessedTea ? Math.max(0, Math.min(1, blessedTeaBonus * guzzlingBonus)) : 0;

    const perLevelOutcomeDistributions = calc.successRates.map(({ actualRate }, i) =>
        buildLevelOutcomes({
            i,
            successChance: Math.max(0, Math.min(1, actualRate / 100)),
            targetLevel,
            protectFrom,
            blessedTea,
            skipRatio,
            costPerAttempt,
            protectionCostOnFailure,
            keepChance,
        })
    );

    return {
        costPerAttempt,
        teaCostPerAttempt,
        protectionCostOnFailure,
        protectionKeepChance: keepChance,
        maxSinglePossibleLoss: costPerAttempt + protectionCostOnFailure,
        expectedAttempts: calc.attempts,
        expectedProtectionCount: calc.protectionCount,
        expectedTotalCost: calc.attempts * costPerAttempt + calc.protectionCount * protectionCostOnFailure,
        perLevelOutcomeDistributions,
        stepFn: (state, rng) => {
            const chosen = drawFromDistribution(perLevelOutcomeDistributions[state.level], rng);
            return { balance: state.balance + chosen.net, level: chosen.nextLevel };
        },
        isTargetReached: (state) => state.level >= targetLevel,
        initialState: { level: startLevel },
    };
}
