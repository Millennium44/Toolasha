/**
 * Enhancing "E" button
 *
 * Idea from MWI Hourly Rate Show (wangchyan, MIT).
 *
 * Fills the enhancing panel's Repeat field with the number of enhance actions the run is
 * expected to take, from the item on the panel (its current level) to the panel's Target Level,
 * with the panel's own protection choice. With none set (an empty slot or a Protect From Level of 0) and
 * the "plan for the best protection" setting on, it counts the best plan, as the Missing Mats bill does. The figure comes from the same Markov calculator and
 * the same character parameters the panel's calculator and the item tooltip use, so the three
 * agree.
 *
 * The count is worked out again at the moment of the press from what the panel shows then, never
 * from what the button last drew: the panel's inputs change faster than the button is refreshed.
 *
 * Where the answer would not be trustworthy the button is disabled and its title says why:
 * no item, no readable Target Level, a target that is not above the current level, a
 * Philosopher's Mirror on a +0 item (the game never runs it), or a calculator failure. With a
 * mirror the count is one action per level.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { getEnhancingParams } from '../../utils/enhancement-config.js';
import { calculateEnhancement, protectionKeepChance } from '../../utils/enhancement-calculator.js';
import { calculateEnhancementWholeAttempts } from '../../utils/material-calculator.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { findActionInput } from '../../utils/action-panel-helper.js';
import {
    isProtectionUnset,
    resolveBestProtectionPlan,
    describeBestProtectionPlan,
    planNextStep,
    summarizeBestProtectionPlan,
} from './best-protection-plan.js';
import { publishedCopiesFor } from './plan-summary-box.js';
import {
    getProtectionItemFromUI,
    getProtectFromLevelFromUI,
    getTargetLevelFromUI,
    getCurrentEnhancementLevel,
} from './enhancement-display.js';

/** Class of the injected button */
export const EXPECTED_ACTIONS_BUTTON_CLASS = 'mwi-expected-actions-btn';

const COUNT_CONTAINER_SEL = '[class*="maxActionCountInput"]';
const MIRROR_HRID = '/items/philosophers_mirror';

/**
 * The expected number of enhance actions for what the panel shows right now.
 * @param {HTMLElement} panel - Enhancing panel
 * @param {string|null} itemHrid - The item on the panel
 * @returns {{ok: true, count: number, expected: number, current: number, target: number}
 *   | {ok: false, reason: string}} The count to fill, or why there is none
 */
export function computeExpectedActions(panel, itemHrid) {
    try {
        const itemDetails = itemHrid ? dataManager.getInitClientData()?.itemDetailMap?.[itemHrid] : null;
        if (!itemDetails) return { ok: false, reason: 'Select an item to enhance first' };

        const current = getCurrentEnhancementLevel(panel, itemHrid);
        if (current === null || current === undefined) return { ok: false, reason: 'Select an item to enhance first' };

        const target = getTargetLevelFromUI(panel);
        if (target === null) return { ok: false, reason: 'Set a Target Level from 1 to 20 first' };
        if (target <= current) {
            return { ok: false, reason: `Target +${target} is not above the item's current +${current}` };
        }

        const protectionItem = getProtectionItemFromUI(panel);
        if (protectionItem === MIRROR_HRID) {
            // One action per level: the mirror's success is certain from max(1, Protect From) up
            const protectFrom = getProtectFromLevelFromUI(panel);
            const count = calculateEnhancementWholeAttempts(itemHrid, current, target, protectFrom, MIRROR_HRID);
            if (!(count > 0)) {
                return {
                    ok: false,
                    reason: "A Philosopher's Mirror needs a copy one level lower, so it does not run on a +0 item",
                };
            }
            return {
                ok: true,
                count,
                expected: count,
                current,
                target,
                headline:
                    current < protectFrom
                        ? `${count} actions from +${current} to +${target} if none below +${protectFrom} fails`
                        : `${count} mirror actions from +${current} to +${target}`,
            };
        }
        // No protection set and the setting on: the best plan, counted the way the Missing Mats bill counts it
        // (the same whole attempts), so pressing E fills exactly what that bill plans for
        if (isProtectionUnset(protectionItem, protectionItem ? getProtectFromLevelFromUI(panel) : 0)) {
            const plan = resolveBestProtectionPlan(itemHrid, target, { startLevel: current });
            if (plan?.route === 'mirror') {
                // The attempts for the next copy to build (the first one held copies do not cover); with every
                // copy held, the mirror combines left, one action per mirror
                // The Copies the Missing Mats bill is for, so E, the box and the bill plan the same finished items
                const copies = publishedCopiesFor(panel, itemHrid, current, target, plan);
                const next = planNextStep(plan, undefined, copies);
                const count = next.kind === 'build' ? next.attempts : next.mirrors;
                if (!Number.isFinite(count) || count <= 0) {
                    return { ok: false, reason: 'The calculator could not work out an expected count' };
                }
                const summary = summarizeBestProtectionPlan(plan, undefined, { copies });
                return {
                    ok: true,
                    count: Math.max(1, count),
                    expected: count,
                    current,
                    target: next.kind === 'build' ? next.level : target,
                    headline:
                        next.kind === 'build'
                            ? `Expected ${count} actions to build the next +${next.level} copy`
                            : `${count} mirror combines left to reach +${target}`,
                    planNote: `${describeBestProtectionPlan(plan, !protectionItem, summary)}
${summary.lines[summary.lines.length - 1]}${
                        next.kind === 'build' ? `; set Target Level to +${next.level} to build it` : ''
                    }`,
                };
            }
            if (plan) {
                const count = calculateEnhancementWholeAttempts(itemHrid, current, target, plan.protectFrom);
                if (!Number.isFinite(count) || count <= 0) {
                    return { ok: false, reason: 'The calculator could not work out an expected count' };
                }
                return {
                    ok: true,
                    count: Math.max(1, count),
                    expected: count,
                    current,
                    target,
                    planNote: describeBestProtectionPlan(plan, !protectionItem),
                };
            }
        }
        // The panel's own calculator rule: no protection item means no protection, a Protect From Level
        // below 2 means never protect (even with an item), and a level above the target never fires.
        const protectFromInput = protectionItem ? getProtectFromLevelFromUI(panel) : 0;
        const protectFrom = protectFromInput >= 2 && protectFromInput <= target ? protectFromInput : 0;

        const params = getEnhancingParams();
        const result = calculateEnhancement({
            enhancingLevel: params.enhancingLevel,
            houseLevel: params.houseLevel,
            toolBonus: params.toolBonus,
            speedBonus: params.speedBonus,
            itemLevel: itemDetails.itemLevel || 1,
            startLevel: current,
            targetLevel: target,
            protectFrom,
            blessedTea: Boolean(params.teas?.blessed),
            guzzlingBonus: params.guzzlingBonus,
            blessedTeaBonus: params.blessedTeaBonus,
            conservation: protectionKeepChance(params.conservation, protectionItem),
        });
        // Rounded up with the bill's own tolerance (calculateEnhancementWholeAttempts), so float noise just above
        // a whole number does not make E fill one more attempt than the bill plans
        const expected = result?.attempts;
        if (!Number.isFinite(expected) || expected <= 0) {
            return { ok: false, reason: 'The calculator could not work out an expected count' };
        }
        return { ok: true, count: Math.max(1, Math.ceil(expected - 1e-9)), expected, current, target };
    } catch (error) {
        console.error('[Expected Actions Button] Calculation failed:', error);
        return { ok: false, reason: 'The calculator could not work out an expected count' };
    }
}

/**
 * Paint the button for a result.
 * @param {HTMLButtonElement} button
 * @param {ReturnType<typeof computeExpectedActions>} result
 * @returns {void}
 */
function paint(button, result) {
    if (result.ok) {
        button.disabled = false;
        button.title =
            (result.headline || `Expected ${result.count} actions from +${result.current} to +${result.target}`) +
            (result.planNote
                ? `
${result.planNote}`
                : '');
        button.style.opacity = '1';
        button.style.cursor = 'pointer';
    } else {
        button.disabled = true;
        button.title = result.reason;
        button.style.opacity = '0.5';
        button.style.cursor = 'not-allowed';
    }
}

/**
 * Take the button off a panel.
 * @param {HTMLElement} panel - Enhancing panel
 * @returns {void}
 */
export function removeExpectedActionsButton(panel) {
    panel?.querySelectorAll(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`).forEach((el) => el.remove());
}

/**
 * Draw (or refresh, or take down) the button on a panel to match the setting and the panel.
 * @param {HTMLElement} panel - Enhancing panel
 * @param {string|null} itemHrid - The item on the panel
 * @returns {void}
 */
export function syncExpectedActionsButton(panel, itemHrid) {
    if (!panel) return;
    const container = panel.querySelector(COUNT_CONTAINER_SEL);
    if (!config.getSetting('enhanceSim_expectedActionsButton') || !container) {
        removeExpectedActionsButton(panel);
        return;
    }

    // After the game's own count buttons (1 and the infinity one), before anything Toolasha adds
    const gameButtons = Array.from(container.querySelectorAll('button')).filter(
        (btn) => !btn.classList.contains(EXPECTED_ACTIONS_BUTTON_CLASS) && !/(^|\s)mwi-/.test(btn.className)
    );
    const anchor = gameButtons[gameButtons.length - 1] || container.querySelector('input')?.parentElement || null;

    let button = panel.querySelector(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`);
    if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.className = EXPECTED_ACTIONS_BUTTON_CLASS;
        button.textContent = 'E';
        button.style.cssText = `
            background-color: white;
            color: black;
            padding: 1px 6px;
            margin: 1px;
            border: 1px solid #ccc;
            border-radius: 3px;
            font-size: 0.9em;
            flex-shrink: 0;
        `;
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            // Worked out now, from the panel as it is now
            const fresh = computeExpectedActions(panel, panel.dataset.mwiItemHrid || itemHrid);
            paint(button, fresh);
            if (!fresh.ok) return;
            const input = findActionInput(panel);
            if (input) setReactInputValue(input, fresh.count);
        });
    }
    // Re-seat only when it is not already right after the anchor: moving a node mutates the panel
    if (anchor && button.previousElementSibling !== anchor) anchor.insertAdjacentElement('afterend', button);
    else if (!anchor && button.parentElement !== container) container.appendChild(button);

    paint(button, computeExpectedActions(panel, itemHrid));
}
