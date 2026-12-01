/**
 * The best protection plan for an enhancing panel whose protection is not set.
 *
 * Both the Missing Mats bill and the "E" button resolve an empty protection slot (or a Protect From
 * Level of 0) through this one module, so the attempts one plans are the attempts the other fills.
 * The plan is the optimal strategy of `calculateEnhancementPath`. A Philosopher's Mirror plan builds
 * the item from several smaller ones and has no single protect-from level, so for it the plan is the
 * best route without mirrors: the path's traditional protect-from level with the cheapest protection item.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { calculateEnhancementPath, getCheapestProtectionPrice } from '../enhancement/tooltip-enhancement.js';
import { getEnhancingParams } from '../../utils/enhancement-config.js';

/** Setting id: plan for the best protection when none is set */
export const PLAN_BEST_PROTECTION_SETTING = 'enhanceSim_planBestProtection';

const MIRROR_HRID = '/items/philosophers_mirror';

/**
 * Whether the player's protection choice is missing, so the best plan stands in for it.
 * A Philosopher's Mirror in the slot is the player's own (different) route and is never replaced.
 * @param {string|null} protectionItemHrid - Item in the protection slot
 * @param {number} protectFromLevel - Protect From Level input (0 when empty)
 * @returns {boolean} True when the slot is empty or Protect From reads 0
 */
export function isProtectionUnset(protectionItemHrid, protectFromLevel) {
    if (protectionItemHrid === MIRROR_HRID) return false;
    return !protectionItemHrid || !protectFromLevel;
}

/**
 * @param {string} itemHrid - Item being enhanced
 * @param {number} targetLevel - Target level (1-20)
 * @returns {{protectFrom: number, protectionItemHrid: string|null, viaMirror: boolean}|null} The plan, or
 *   null when the setting is off or no plan with a usable protection item could be worked out
 */
export function resolveBestProtectionPlan(itemHrid, targetLevel) {
    if (!config.getSetting(PLAN_BEST_PROTECTION_SETTING)) return null;
    try {
        const strategy = calculateEnhancementPath(itemHrid, targetLevel, getEnhancingParams())?.optimalStrategy;
        if (!strategy) return null;
        const protectFrom = strategy.protectFrom >= 2 && strategy.protectFrom <= targetLevel ? strategy.protectFrom : 0;
        if (protectFrom === 0)
            return { protectFrom: 0, protectionItemHrid: null, viaMirror: Boolean(strategy.usedMirror) };
        // A mirror plan carries no protection item of its own; neither does a strategy that priced none
        const protectionItemHrid =
            strategy.protectionItemHrid || getCheapestProtectionPrice(itemHrid, { context: 'profit' })?.itemHrid;
        // Protecting with nothing to protect with would plan attempts the bill cannot buy for
        if (!protectionItemHrid || protectionItemHrid === MIRROR_HRID) return null;
        return { protectFrom, protectionItemHrid, viaMirror: Boolean(strategy.usedMirror) };
    } catch (error) {
        console.error('[Best Protection Plan] Could not work out the plan:', error);
        return null;
    }
}

/**
 * Hover text saying which plan a figure assumed.
 * @param {{protectFrom: number, protectionItemHrid: string|null, viaMirror: boolean}} plan - The plan
 * @param {boolean} slotEmpty - True when the slot is empty, false when only Protect From is 0
 * @returns {string} One or two sentences
 */
export function describeBestProtectionPlan(plan, slotEmpty) {
    const why = slotEmpty ? 'the slot is empty' : 'Protect From is 0';
    let text;
    if (plan.protectFrom === 0) {
        text = `Assumes no protection (best plan; ${why}).`;
    } else {
        const name =
            dataManager.getInitClientData()?.itemDetailMap?.[plan.protectionItemHrid]?.name ||
            plan.protectionItemHrid.split('/').pop().replace(/_/g, ' ');
        text = `Assumes protection from +${plan.protectFrom} with ${name} (best plan; ${why}).`;
    }
    if (plan.viaMirror)
        text += " The best overall plan uses Philosopher's Mirrors; this is the best route without them.";
    return text;
}
