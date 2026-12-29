/**
 * Which alchemy action pays best for an item. One pick, shared by the Queue alchemy walk and the Alchemize button,
 * so the two cannot disagree. No state and no DOM.
 */

import dataManager from '../../core/data-manager.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import { ALCHEMY_ACTION_TYPES, alchemyActionHrid } from '../../utils/transmute-queue-items.js';

/**
 * The best alchemy action for an item, ranked as the item tooltip's Profits section ranks its rows: the figures are
 * `calculateAllProfits` under the equipped setup (following the personal-use sell-tax switch), a partial figure (an
 * unpriced output or tea) sorts after every complete one, then higher profit per hour first; a tie keeps the
 * Coinify, Decompose, Transmute order.
 *
 * `settled` says whether that pick holds whatever the missing prices turn out to be: the winner is complete or a
 * floor, and every other candidate is complete or a ceiling no higher than it.
 *
 * @param {string} hrid - The item
 * @param {Array<string>} candidates - The actions that may be used for it
 * @param {number} [enhancementLevel=0] - The copy's enhancement level
 * @returns {{action: string, perHour: number|null, partial: boolean, bound: string, loses: boolean,
 *   settled: boolean}|null} Null when no candidate
 *   has a figure
 */
export function rankAlchemyActions(hrid, candidates, enhancementLevel = 0) {
    let profits = null;
    try {
        profits =
            alchemyProfitCalculator.calculateAllProfits?.(hrid, enhancementLevel, { honorExcludeSellTax: true }) ||
            null;
    } catch (error) {
        console.error('[AlchemyBestAction] Profit figures failed:', error);
    }
    const missingOutput = (p) => (p.unpricedOutputs?.length ?? 0) > 0;
    const missingTea = (p) => Boolean(p.hasMissingPrices);
    const isPartial = (p) => missingTea(p) || missingOutput(p);
    // An unpriced output counts as 0 revenue, so the figure is a floor (the true profit is at least this)
    const isFloor = (p) => missingOutput(p) && !missingTea(p);
    const rows = ALCHEMY_ACTION_TYPES.filter((type) => candidates.includes(type) && profits?.[type])
        .map((type) => ({ type, profit: profits[type] }))
        .filter(({ profit }) => Number.isFinite(profit.profitPerHour));
    const byProfit = (a, b) => b.profit.profitPerHour - a.profit.profitPerHour;
    const complete = rows.filter(({ profit }) => !isPartial(profit)).sort(byProfit);
    const bestComplete = complete.length ? complete[0].profit.profitPerHour : -Infinity;
    // A floor above the best complete figure is certainly better, so it ranks first; any other partial is unknown
    // and ranks after every complete one
    const promoted = rows.filter(({ profit }) => isFloor(profit) && profit.profitPerHour > bestComplete).sort(byProfit);
    const rest = rows.filter((row) => !promoted.includes(row) && isPartial(row.profit)).sort(byProfit);
    const top = [...promoted, ...complete, ...rest][0];
    if (!top) return null;
    const partial = isPartial(top.profit);
    const bound = !partial ? '' : isFloor(top.profit) ? '≥' : missingOutput(top.profit) ? '~' : '≤';
    // A loss is claimed only when every candidate has a complete figure and each is negative
    const loses = candidates.every(
        (type) => profits?.[type] && !isPartial(profits[type]) && profits[type].profitPerHour < 0
    );
    const perHour = top.profit.profitPerHour;
    const settled =
        (bound === '' || bound === '≥') &&
        candidates.every((type) => {
            if (type === top.type) return true;
            const row = rows.find((entry) => entry.type === type);
            // Complete, or an unpriced tea alone (a ceiling)
            return Boolean(row) && !missingOutput(row.profit) && row.profit.profitPerHour <= perHour;
        });
    return { action: top.type, perHour, partial, bound, loses, settled };
}

/**
 * Why an item cannot be put through an alchemy action at this character's alchemy level, or '' when it can.
 * @param {string} type - coinify, decompose or transmute
 * @param {string} hrid
 * @returns {string}
 */
export function alchemyActionBlock(type, hrid) {
    const gameData = dataManager.getInitClientData?.();
    const requirement = gameData?.actionDetailMap?.[alchemyActionHrid(type)]?.levelRequirement;
    const level = dataManager.getSkills?.()?.find((skill) => skill.skillHrid === '/skills/alchemy')?.level || 1;
    if (requirement?.skillHrid === '/skills/alchemy' && level < (requirement.level || 1)) {
        return `needs Alchemy level ${requirement.level} to ${type}`;
    }
    try {
        const details = dataManager.getItemDetails?.(hrid);
        const base = alchemyProfitCalculator.baseSuccessRateFor?.(type, details) ?? null;
        const penalty = alchemyProfitCalculator.getUnderLevelPenalty?.(details?.itemLevel) ?? 0;
        const rate = alchemyProfitCalculator.calculateSuccessRateBreakdown?.(base, 0, null, penalty)?.total;
        if (base !== null && Number.isFinite(rate) && rate <= 0) return 'alchemy level too low to succeed';
    } catch (error) {
        console.error('[AlchemyBestAction] Level check failed:', error);
    }
    return '';
}
