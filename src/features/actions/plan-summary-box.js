/**
 * Plan summary box for the enhancing panel
 *
 * A small box at the top of the enhancing action panel that says what "plan for the best protection" is
 * planning: for a Philosopher's Mirror route the copies to build, what the bill still buys and the next copy
 * to build; for a single-item plan its protection and what the bill buys.
 *
 * It is shown only while the setting is on and the protection is unset, and it is removed the moment the
 * player fills the slot or Protect From, turns the setting off, or leaves the Enhance tab. It never writes
 * into the game's own nodes: it is its own element, a sibling placed right before the Missing Mats button
 * (right column, under the costs rows, full width of the button), so the two always sit together. With no
 * Missing Mats button on the panel there is nothing to sit beside and no box.
 *
 * When the player HAS set protection (an item that is not a Philosopher's Mirror and a Protect From of 2 or
 * more) the box is one compare line against the best plan, or absent when the player's plan is as cheap.
 *
 * The panel observer syncs it with the E button, on every trigger the button has (target, item, slot, inventory,
 * setting). For a single-item plan the buy list is the one the Missing Mats button published for the same panel
 * state, so the two cannot disagree; a mirror route's lines come from the same function the button calls.
 */

import config from '../../core/config.js';
import {
    PLAN_BEST_PROTECTION_SETTING,
    isProtectionUnset,
    resolveBestProtectionPlan,
    compareOwnProtection,
    summarizeBestProtectionPlan,
} from './best-protection-plan.js';
import {
    getProtectionItemFromUI,
    getProtectFromLevelFromUI,
    getTargetLevelFromUI,
    getCurrentEnhancementLevel,
} from './enhancement-display.js';

/** Id of the injected box */
export const PLAN_BOX_ID = 'mwi-plan-summary-box';

/** What the Missing Mats button last billed, per panel: {key, lines, copies} */
const publishedBills = new WeakMap();

/**
 * The identity of a plan's bill: what must match for a published bill to describe the box's plan.
 * @param {string} itemHrid - Item on the panel
 * @param {number} startLevel - Its level
 * @param {number} targetLevel - Target level
 * @param {Object} plan - Resolved plan
 * @returns {string} Key
 */
export function planBillKey(itemHrid, startLevel, targetLevel, plan) {
    return [itemHrid, startLevel, targetLevel, plan.route, plan.protectFrom, plan.protectionItemHrid || ''].join('|');
}

/**
 * Record the bill the Missing Mats button just drew for a panel.
 * @param {HTMLElement} panel - Enhancing panel
 * @param {{key: string, lines: Array<Object>, copies: number}} bill - The bill
 * @returns {void}
 */
export function publishPlanBill(panel, bill) {
    if (panel) publishedBills.set(panel, bill);
}

/**
 * The Copies the Missing Mats button is billing for on this panel, when its bill is for this plan.
 * The E button and the box read it so all three plan the same number of finished items.
 * @param {HTMLElement} panel - Enhancing panel
 * @param {string} itemHrid - Item on the panel
 * @param {number} startLevel - Its level
 * @param {number} targetLevel - Target level
 * @param {Object} plan - Resolved plan
 * @returns {number} Copies, 1 when no bill for this plan is published
 */
export function publishedCopiesFor(panel, itemHrid, startLevel, targetLevel, plan) {
    const published = publishedBills.get(panel);
    return published?.key === planBillKey(itemHrid, startLevel, targetLevel, plan) ? published.copies || 1 : 1;
}

/**
 * Take the box off a panel.
 * @param {HTMLElement} panel - Enhancing panel
 * @returns {void}
 */
export function removePlanSummaryBox(panel) {
    if (!panel) return;
    removeBox(panel);
    publishedBills.delete(panel);
}

function removeBox(panel) {
    panel.querySelectorAll(`#${PLAN_BOX_ID}`).forEach((el) => el.remove());
}

/**
 * Draw, refresh or take down the box to match the setting and the panel.
 * @param {HTMLElement} panel - Enhancing panel
 * @param {string|null} itemHrid - The item on the panel
 * @returns {void}
 */
export function syncPlanSummaryBox(panel, itemHrid) {
    if (!panel) return;
    try {
        const anchor = panel.querySelector('#mwi-missing-mats-button');
        const summary = anchor ? buildSummary(panel, itemHrid) : null;
        if (!summary) {
            // The published bill stays: the button is redrawn (and re-publishes) right after it is removed
            removeBox(panel);
            return;
        }
        let box = panel.querySelector(`#${PLAN_BOX_ID}`);
        if (!box) {
            box = document.createElement('div');
            box.id = PLAN_BOX_ID;
            box.style.cssText = `
                box-sizing: border-box;
                width: 100%;
                margin: 0 0 8px 0;
                padding: 6px 10px;
                font-size: 12px;
                line-height: 1.35;
                color: var(--text-color-secondary, #b8c0cc);
                border: 1px solid var(--border-color, rgba(91, 141, 239, 0.4));
                border-radius: 6px;
                background: rgba(91, 141, 239, 0.08);
                overflow-wrap: anywhere;
            `;
        }
        // Re-written only when the words change: a rewrite is a mutation the panel's watchers answer
        const text = summary.lines.join('\n');
        if (box.dataset.mwiPlanText !== text) {
            box.dataset.mwiPlanText = text;
            box.replaceChildren(
                ...summary.lines.map((line) => {
                    const row = document.createElement('div');
                    row.textContent = line;
                    return row;
                })
            );
        }
        // Re-seat only when it is not already right before the button: moving a node mutates the panel
        if (box.nextElementSibling !== anchor) anchor.parentNode.insertBefore(box, anchor);
    } catch (error) {
        console.error('[Plan Summary Box] Could not draw the box:', error);
        removeBox(panel);
    }
}

/**
 * The summary the box shows, or null when it has no business on screen.
 * @param {HTMLElement} panel - Enhancing panel
 * @param {string|null} itemHrid - The item on the panel
 * @returns {ReturnType<typeof summarizeBestProtectionPlan>|null} Summary
 */
function buildSummary(panel, itemHrid) {
    if (!config.getSetting(PLAN_BEST_PROTECTION_SETTING) || !itemHrid) return null;
    const protectionItem = getProtectionItemFromUI(panel);
    const protectFromInput = protectionItem ? getProtectFromLevelFromUI(panel) : 0;
    const current = getCurrentEnhancementLevel(panel, itemHrid) ?? 0;
    const target = getTargetLevelFromUI(panel);
    if (target === null || target <= current) return null;
    // The player's own protection: the box is one compare line against the best plan, or nothing
    if (!isProtectionUnset(protectionItem, protectFromInput)) {
        return compareOwnProtection(itemHrid, target, {
            startLevel: current,
            protectionItemHrid: protectionItem,
            protectFrom: protectFromInput,
        });
    }

    const plan = resolveBestProtectionPlan(itemHrid, target, { startLevel: current });
    if (!plan) return null;

    const published = publishedBills.get(panel);
    const matches = published?.key === planBillKey(itemHrid, current, target, plan);
    const copies = matches ? published.copies : 1;
    // A single-item plan's lines depend on the attempts the panel bills for, which only the button knows
    const requirements = plan.route === 'single' && matches ? published.lines : null;
    return summarizeBestProtectionPlan(plan, undefined, { requirements, copies });
}
