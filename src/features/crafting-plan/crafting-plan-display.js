/**
 * Crafting Plan Display
 * Renders the buy-vs-craft decision tree in action panels.
 * Shows a summary comparison plus a shopping list of materials to buy.
 */

import { craftPlanEligibility } from '../../utils/craft-start-eligibility.js';
import config from '../../core/config.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { leafSource } from './leaf-source.js';
import dataManager from '../../core/data-manager.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { loadoutSnapshot } from '../../utils/bundle-bridge.js';
import { onBillClosed, openBillOwner, openMaterialsList } from '../actions/missing-materials-button.js';
import {
    computeBestCraftingPlan,
    collectMissingMaterials,
    invigorationTimeFactor,
} from './crafting-plan-calculator.js';
import craftingPlanWalk, { buildWalkSteps, planCraftActions, WALK_KEY_ATTRIBUTE } from './crafting-plan-walk.js';
import { normalizePlannedSurplus } from './crafting-plan-surplus.js';
import { createCollapsibleSection } from '../../utils/ui-components.js';
import { formatKMB, formatPercentage, formatWithSeparator, timeReadable } from '../../utils/formatters.js';
import {
    findActionInput,
    attachInputListeners,
    onActionPanelsRefresh,
    onDetailPanel,
    resolveDetailPanel,
} from '../../utils/action-panel-helper.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { pickedPanelContext, underPanelPick, watchPanelLoadout } from '../actions/panel-loadout-context.js';
import { calculateEfficiencyMultiplier } from '../../utils/efficiency.js';
import { calculateExpPerHour } from '../../utils/experience-calculator.js';
import { artisanTeaShortfall } from '../../utils/drink-calculator.js';
import { GAME_COLORS } from '../../utils/game-look.js';
import { nextPricingMode } from '../../utils/pricing-mode.js';
import { PRICING_SIDE_SETTING_KEYS } from '../../utils/pricing-side-select.js';
import { parseShorthandAmount } from '../../utils/number-parser.js';
import { IRONCOW_VALUATION_SETTING, cannotBuy } from '../../utils/ironcow-valuation.js';
import {
    effectiveInventoryRows,
    heldInInventory,
    onReservationsChanged,
    release,
    releaseMissing,
    reservationNote,
    reserve,
    reservationsEnabled,
    restate,
} from '../../utils/inventory-reservations.js';

const UI_ID = 'mwi-crafting-plan';

/**
 * How long after the last count-input event a debounced rebuild fires.
 * Typing "150" is three keystrokes; without this the plan (and its shopping
 * list, cost, time and XP) would be recomputed three times for one intent.
 */
const COUNT_REBUILD_DEBOUNCE_MS = 350;

/**
 * Owner-id prefix for a crafting plan's claim on the bag.
 *
 * Keyed by the item the panel is planning, which is the only stable identity a
 * panel-borne plan has. Its own prefix, matched by nothing else in the ledger —
 * the merged task walk deliberately claims under `taskWalk:` — because the
 * sweep below releases everything under it that is not currently on screen.
 */
const RESERVATION_OWNER_PREFIX = 'craftingPlan:';

/** Marks a rendered plan section with the owner id it plans under. */
const PLAN_OWNER_ATTRIBUTE = 'data-mwi-plan-owner';

/**
 * The owner id a panel's plan claims under.
 * @param {string} itemHrid - The item being planned
 * @returns {string} Owner id
 */
function planOwner(itemHrid) {
    return `${RESERVATION_OWNER_PREFIX}${itemHrid}`;
}

/**
 * The plan a guided walk is standing on, if one is running.
 *
 * A walk navigates away from the action panel that started it, so the panel is
 * gone long before the plan is: without this the sweep would release the claim
 * of the very plan being walked, on the first step.
 */
let walkingOwner = null;

/** The hook {@link walkingOwner}'s walk was started with: another surface's walk on the shared strip carries its own */
let walkingHook = null;

/** Restates the running walk's claim from the bag as it is now */
let restateWalk = null;

/** Owners a walk of this feature claimed for, until the claim is let go */
const walkClaims = new Set();

/** Whether the walk now running is the one {@link walkingOwner} was claimed for */
function walkIsLive() {
    return Boolean(walkingOwner && craftingPlanWalk.active && craftingPlanWalk.onStepAboutToRun === walkingHook);
}

/** Restate the running walk's claim, if it is this feature's walk that is running */
function restateLiveWalk() {
    if (walkIsLive()) restateWalk?.();
}

/** Let go the claim of every walk that has ended; a shopping trip still open for that plan keeps it */
function releaseEndedWalks() {
    const live = walkIsLive() ? walkingOwner : null;
    for (const owner of [...walkClaims]) {
        if (owner === live) continue;
        // Kept in the list while the trip is open, so the trip closing lets it go
        if (openBillOwner?.() === owner) continue;
        walkClaims.delete(owner);
        release(owner).catch((error) => console.error('[CraftingPlan] Releasing the walk claim failed:', error));
    }
}

/** Invalidates pending button clicks and walk callbacks across disable/re-enable, even for the same character. */
let planSession = 0;

/**
 * Every plan owner the player can still be said to hold.
 *
 * A plan section mounted on screen, the plan a walk is running, and the plan
 * behind an open marketplace bill — clicking Buy Missing Materials unmounts the
 * panel by navigating, and the shopping trip that click opened is the plan
 * still being acted on.
 *
 * @returns {Array<string>} Owner ids that must survive a sweep
 */
function livePlanOwners() {
    const live = new Set();
    if (typeof document !== 'undefined') {
        for (const section of document.querySelectorAll(`[${PLAN_OWNER_ATTRIBUTE}]`)) {
            const owner = section.getAttribute(PLAN_OWNER_ATTRIBUTE);
            if (owner) live.add(owner);
        }
    }
    if (walkIsLive()) {
        live.add(walkingOwner);
    }
    const bill = openBillOwner?.();
    if (typeof bill === 'string' && bill.startsWith(RESERVATION_OWNER_PREFIX)) live.add(bill);
    return [...live];
}

/**
 * Drop the claim of every plan that is no longer one of {@link livePlanOwners}.
 *
 * A crafting plan's claim lasts exactly as long as the plan does. Nothing used
 * to end one — the panel closing, the player moving to another item and the
 * script restarting all left the claim standing until the ledger's seven-day
 * sweep — so a player who had merely looked at a few plans accumulated owners
 * that held their bag back from every later plan, and the marketplace strip
 * reported materials "reserved" by plans that no longer existed.
 *
 * `releaseMissing` rather than a local delete: a release has to be an
 * observable deletion the sync carries (the ledger keeps tombstones for exactly
 * this), or the next pull from another device resurrects every claim just
 * dropped. It runs whether or not the ledger setting is on, as the ledger's own
 * release paths do — it can only ever remove a claim.
 *
 * @param {Array<string>} [live] - Owners to keep; defaults to what is on screen
 * @returns {Promise<number>} How many claims were dropped
 */
async function sweepPlanClaims(live = livePlanOwners()) {
    try {
        return await releaseMissing(RESERVATION_OWNER_PREFIX, live);
    } catch (error) {
        console.error('[CraftingPlan] Releasing stale plan claims failed:', error);
        return 0;
    }
}

/**
 * The reservation lines one plan claims: every material it spends, the ones it
 * is still short, the ones the bag already covers and the ones no market sells. A material bought in
 * full is still this plan's: leaving it out would promise it to the next plan too.
 *
 * Shared by the Buy button and the guided walk's start — both are commitments
 * to the same plan, and deriving the claim twice would risk the two paths
 * disagreeing about what "this plan's materials" means.
 *
 * @param {Object} fullPlan - Root plan node from `computeBestCraftingPlan`
 * @param {string} itemHrid - The item this panel is planning, for the exclude-owner read
 * @param {string} actionHrid - The panel's action: another claim held for this same craft is not in its way
 * @returns {{claim: Array<{itemHrid: string, count: number}>, short: Array<{itemHrid: string, count: number}>,
 *   unsold: boolean}} `claim` for `reserve()`; `short` only what the marketplace can still supply, for its tabs;
 *   `unsold` when something is missing that no market sells
 */
function planMaterialLines(fullPlan, itemHrid, actionHrid) {
    // What this plan may actually claim: the bag less every OTHER owner's
    // claim, never its own — a plan that deducted its own claim would grow a
    // shortfall every time it recomputed
    const inventory = effectiveInventoryRows(dataManager.getInventory() || [], {
        excludeOwner: planOwner(itemHrid),
        forAction: actionHrid,
    });
    const materials = collectMissingMaterials(fullPlan, inventory, { includeHeld: true });
    const buyable = materials.filter((material) => material.missing > 0 && material.isTradeable);
    const toLine = (material) => ({ itemHrid: material.itemHrid, count: material.required });
    const unsold = materials.some((material) => material.missing > 0 && !material.isTradeable);
    return { claim: materials.map(toLine), short: buyable.map(toLine), unsold };
}

/**
 * Say under Buy Missing Materials why a press opened no shopping trip; '' takes the line away.
 * @param {HTMLElement} button - The Buy Missing Materials button
 * @param {string} text - What to say
 */
function showBuyNote(button, text) {
    let note = button.nextElementSibling;
    if (!note?.classList.contains('mwi-crafting-plan-buy-note')) note = null;
    if (!text) {
        note?.remove();
        return;
    }
    if (!note) {
        note = document.createElement('div');
        note.className = 'mwi-crafting-plan-buy-note';
        note.setAttribute('role', 'status');
        note.style.cssText =
            'margin-top: 4px; font-size: 0.8em; text-align: center; color: var(--text-color-secondary, #e8a87c);';
        button.after(note);
    }
    note.textContent = text;
}

/**
 * What the last press of Buy Missing Materials said in each panel, and what it was said of. The press itself makes
 * the panel redraw (its claim changes the ledger), and the redrawn button would come without the line.
 */
const buyNotes = new WeakMap();

/**
 * Why a press would open no shopping trip, or '' when it would.
 * @param {{short: Array<Object>, unsold: boolean}} lines - From {@link planMaterialLines}
 * @returns {string}
 */
function nothingToBuy({ short, unsold }) {
    if (short.length > 0) return '';
    return unsold ? "Nothing to buy: what's missing isn't sold on the market" : 'Nothing to buy: you have it all';
}

/**
 * One line naming who took the stock the plan would otherwise have spent.
 *
 * Deliberately silent when the bag holds none of the item anyway: a player who
 * is simply short of logs needs no explanation, and a line that fires either
 * way explains nothing. Empty string when the ledger is off or nothing is
 * claimed, so the caller can ask unconditionally.
 *
 * It names the claim and no shortfall, because this section has no shortfall to
 * name: the list it is drawn from is the plan for ONE unit of output, while the
 * Buy button re-plans for the whole run the panel is set to. Quoting a "short"
 * figure here put a per-unit number beside the marketplace strip's whole-run
 * one — two different shortfalls on screen for the same materials, which is
 * exactly the "random number" players reported.
 *
 * @param {Array<{itemHrid: string, itemName: string, quantity: number}>} items - The shopping list
 * @param {string} outputHrid - What this panel is planning, for its own owner id
 * @param {string} actionHrid - The panel's action, whose own claims the list does not deduct
 * @returns {string} The line, or `''`
 */
function reservedShoppingNote(items, outputHrid, actionHrid) {
    if (!reservationsEnabled()) return '';

    const excludeOwner = planOwner(outputHrid);
    for (const item of items) {
        if (!item?.itemHrid) continue;
        // Nothing of it in the bag means nobody's claim is what makes the plan buy it
        if (heldInInventory(item.itemHrid) <= 0) continue;
        const note = reservationNote(item.itemHrid, 0, { excludeOwner, forAction: actionHrid });
        if (note) return `${item.itemName}: ${note}`;
    }
    return '';
}

const PRODUCTION_TYPES = [
    '/action_types/brewing',
    '/action_types/cooking',
    '/action_types/cheesesmithing',
    '/action_types/crafting',
    '/action_types/tailoring',
];

/**
 * Get the primary output item for an action.
 * @param {Object} actionDetail
 * @returns {{ itemHrid: string, count: number }|null}
 */
function getPrimaryOutput(actionDetail) {
    if (!actionDetail?.outputItems?.length) return null;
    return actionDetail.outputItems[0];
}

/**
 * Get the pricing mode from user settings.
 * @returns {string}
 */
function getPricingMode() {
    return config.getSettingValue('profitCalc_pricingMode', 'hybrid');
}

/**
 * The run size the panel's plan should be computed for.
 *
 * Reads the game's own Produce/count input, not a value cached from an
 * earlier render — the panel is meant to match the job Buy Missing Materials
 * would actually buy for, and that job is whatever the field says right now.
 * Missing, unreadable, zero or negative counts fall back to a single unit
 * rather than a plan for an amount the player never asked for; the caller
 * says so in the heading rather than pretending the run size is known.
 *
 * @param {HTMLElement|null} panel - The action detail panel, when already attached
 * @param {{itemHrid: string, count: number}} output - The action's primary output
 * @returns {{units: number, isFallback: boolean}} Total output units to plan for
 */
function resolveRunCount(panel, output) {
    const outputCount = output.count || 1;
    const inputField = panel ? findActionInput(panel) : null;
    const parsed = inputField ? parseInt(inputField.value, 10) : NaN;
    if (!inputField || !Number.isFinite(parsed) || parsed <= 0) {
        return { units: outputCount, isFallback: true };
    }
    return { units: parsed * outputCount, isFallback: false };
}

/**
 * Collect all leaf "buy" items from the plan tree into a flat shopping list.
 * Aggregates quantities for the same item across branches.
 * @param {Object} node - CraftingPlanNode
 * @param {Map} buyItems - Map of itemHrid → { itemName, quantity, unitCost, totalCost }
 */
function collectBuyItems(node, buyItems) {
    if (node.strategy === 'buy') {
        if (!(node.quantity > 0)) return;
        const existing = buyItems.get(node.itemHrid);
        if (existing) {
            existing.quantity += node.quantity;
            existing.totalCost += node.totalCost;
        } else {
            buyItems.set(node.itemHrid, {
                itemHrid: node.itemHrid,
                itemName: node.itemName,
                quantity: node.quantity,
                unitCost: node.unitCost,
                totalCost: node.totalCost,
            });
        }
        return;
    }

    for (const child of node.children) {
        collectBuyItems(child, buyItems);
    }
}

/**
 * Collect all "craft" steps from the plan tree.
 * @param {Object} node - CraftingPlanNode
 * @param {Array} craftSteps - Array to collect craft steps into. `actionsNeeded` is what to craft; `averageActions`
 *   is the share the plan's average cost covers (lower with Gourmet)
 * @param {Map} [byKey] - Steps already collected
 * @param {number} [share] - Set by the recursion
 */
function collectCraftSteps(node, craftSteps, byKey = new Map(), share = 1) {
    // The part of this step's actions the average item made is charged with: free Gourmet copies, here and in every
    // step this one feeds, spread the same work over more items
    const averageShare = share / (1 + (node.gourmetBonus || 0));
    const averageActions = (node.actionsNeeded || 0) * averageShare;

    // Depth-first: collect children first so deepest crafts appear first
    for (const child of node.children) {
        collectCraftSteps(child, craftSteps, byKey, averageShare);
    }

    if (node.strategy === 'craft' && node.actionHrid) {
        const outputCount = node.outputCount || 1;
        const key = `${node.actionHrid}:${node.itemHrid}`;
        const existing = byKey.get(key);
        if (existing) {
            existing.quantity += Math.ceil(node.quantity);
            // The normalized nodes already account for any earlier surplus
            // consumed by intervening buy or craft legs. Their action counts
            // cannot be reconstructed from the combined requested quantity.
            existing.actionsNeeded += node.actionsNeeded || 0;
            existing.averageActions += averageActions;
        } else {
            const step = {
                itemName: node.itemName,
                quantity: Math.ceil(node.quantity),
                actionsNeeded: node.actionsNeeded,
                averageActions,
                actionHrid: node.actionHrid,
                outputCount,
            };
            byKey.set(key, step);
            craftSteps.push(step);
        }
    }
}

/**
 * Create a styled row with left label and right value.
 * @param {string} leftText
 * @param {string} rightText
 * @param {Object} [options]
 * @returns {HTMLElement}
 */
function createRow(leftText, rightText, options = {}) {
    const row = document.createElement('div');
    row.style.cssText = `
        display: flex;
        justify-content: space-between;
        gap: 8px;
        padding: 2px 0;
    `;

    const left = document.createElement('span');
    left.style.cssText = 'overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
    left.textContent = leftText;
    if (options.leftColor) left.style.color = options.leftColor;

    const right = document.createElement('span');
    right.style.cssText = 'flex-shrink: 0; white-space: nowrap;';
    right.textContent = rightText;
    if (options.rightColor) right.style.color = options.rightColor;

    row.appendChild(left);
    row.appendChild(right);
    // The guided walk marks the row of the step it is standing on, and finds it
    // by this key rather than by position — the tree is rebuilt on every toggle.
    if (options.walkKey) row.setAttribute(WALK_KEY_ATTRIBUTE, options.walkKey);
    return row;
}

/** "no price for X, Y", naming the materials that leave a cost unknown */
function noPriceFor({ unpriced }) {
    if (!unpriced?.length) return 'an input has no price';
    const more = unpriced.length > 3 ? ` and ${unpriced.length - 3} more` : '';
    return `no price for ${unpriced.slice(0, 3).join(', ')}${more}`;
}

/**
 * How much crafting the plan's item saves compared with buying the same quantity from the market.
 * Uses the plan's own totals, so it follows the pricing mode (buy side), artisan mode and time cost.
 * A comparison needs both sides priced: a product with no buy price, or any input nobody sells, makes
 * the craft total infinite, and the block then says so rather than showing half a comparison.
 *
 * @param {Object} plan - Root CraftingPlanNode
 * @returns {{status: 'ok', buyTotal: number, craftTotal: number, saving: number, percent: number}
 *   |{status: 'unpriced', productUnpriced: boolean, inputsUnpriced: boolean}|null} null when the best
 *   plan is to buy (nothing to compare)
 */
export function calculateCraftingSavings(plan) {
    if (!plan || plan.strategy !== 'craft') return null;
    const productUnpriced = !(plan.buyPrice > 0);
    const inputsUnpriced = !Number.isFinite(plan.totalCost);
    if (productUnpriced || inputsUnpriced) {
        const unpriced = inputsUnpriced && plan.unpriced ? { unpriced: plan.unpriced } : {};
        return { status: 'unpriced', productUnpriced, inputsUnpriced, ...unpriced };
    }
    const buyTotal = plan.buyPrice * plan.quantity;
    const saving = buyTotal - plan.totalCost;
    return {
        status: 'ok',
        buyTotal,
        craftTotal: plan.totalCost,
        saving,
        percent: buyTotal > 0 ? saving / buyTotal : 0,
    };
}

/**
 * The saving expressed per hour of crafting, so plans of different sizes and speeds compare. It is the
 * same net figure as "You save": when the time cost is on, that cost is already inside it.
 * @param {number} saving - Total saving (negative for a loss)
 * @param {number} craftSeconds - Total time of every craft step in the plan
 * @returns {number|null} Coins per hour, null when there is no crafting time to divide by
 */
export function calculateSavingsPerHour(saving, craftSeconds) {
    if (!Number.isFinite(saving) || !Number.isFinite(craftSeconds) || craftSeconds <= 0) return null;
    return saving / (craftSeconds / 3600);
}

/**
 * Time and efficiency for one plan step: the gear the step's skill equips and the community buff,
 * the same setup the XP/hr beside it is worked out with.
 * @param {Object} actionDetails - Action details
 * @param {Array} skills - Character skills
 * @param {Object} itemDetailMap - Item details
 * @returns {Object} From calculateActionStats
 */
function calculateStepStats(actionDetails, skills, itemDetailMap) {
    return calculateActionStats(actionDetails, stepStatsOptions(actionDetails, skills, itemDetailMap));
}

/** What a step's `calculateActionStats` call is given */
function stepStatsOptions(actionDetails, skills, itemDetailMap) {
    const { equipment } = resolveActionContext(actionDetails.type);
    return { skills, equipment, itemDetailMap, includeCommunityBuff: true };
}

/**
 * Average crafting time behind a plan's cost, using the same per-step arithmetic as the Crafting Steps rows. The cost
 * spreads Gourmet's free copies over the items made, so the time it is divided by does too.
 * @param {Array<{actionHrid: string, averageActions: number}>} steps - From collectCraftSteps
 * @returns {number} Seconds
 */
function totalCraftSecondsOf(steps) {
    const gameData = dataManager.getInitClientData();
    const skills = dataManager.getSkills();
    let seconds = 0;
    for (const step of steps) {
        const actionDetails = step.actionHrid ? gameData?.actionDetailMap?.[step.actionHrid] : null;
        if (!actionDetails || !(step.averageActions > 0)) continue;
        const stats = calculateStepStats(actionDetails, skills, gameData.itemDetailMap);
        seconds +=
            ((stats.actionTime * step.averageActions) / calculateEfficiencyMultiplier(stats.totalEfficiency)) *
            invigorationTimeFactor(actionDetails, stepStatsOptions(actionDetails, skills, gameData.itemDetailMap));
    }
    return seconds;
}

/**
 * Build the "Savings vs buying" block shown at the bottom of the expanded plan.
 * @param {Object} savings - Result of {@link calculateCraftingSavings}, not null
 * @param {number} quantity - Items the totals cover
 * @param {boolean} timeCostEnabled - Whether the craft total includes the time cost
 * @param {number} craftSeconds - Total crafting time of the plan, for the per-hour row
 * @returns {HTMLElement}
 */
function buildSavingsSection(savings, quantity, timeCostEnabled, craftSeconds) {
    const container = document.createElement('div');
    container.className = 'mwi-crafting-plan-savings';

    const header = document.createElement('div');
    header.style.cssText = 'font-weight: 500; color: var(--text-color-primary, #fff); margin-bottom: 4px;';
    header.textContent = `Savings vs buying (×${formatWithSeparator(quantity)})`;
    container.appendChild(header);

    if (savings.status === 'unpriced') {
        const reasons = [];
        if (savings.productUnpriced) reasons.push('the product has no buy price');
        if (savings.inputsUnpriced) reasons.push(noPriceFor(savings));
        const note = document.createElement('div');
        note.style.cssText = 'font-size: 0.85em; line-height: 1.35; color: var(--text-color-secondary, #e8a87c);';
        note.textContent = `Cannot compare crafting with buying: ${reasons.join(' and ')}.`;
        container.appendChild(note);
        return container;
    }

    const timeCostTitle = timeCostEnabled ? 'Includes the time cost you set, so this is not materials alone.' : '';
    const withTitle = (row) => {
        if (timeCostTitle) row.title = timeCostTitle;
        return row;
    };

    container.appendChild(createRow('Buy it from the market', formatWithSeparator(Math.round(savings.buyTotal))));
    container.appendChild(
        withTitle(createRow('Craft it yourself', formatWithSeparator(Math.round(savings.craftTotal))))
    );

    const saved = savings.saving >= 0;
    const totalRow = createRow(
        saved ? 'You save' : 'You lose',
        `${saved ? '' : '-'}${formatWithSeparator(Math.abs(Math.round(savings.saving)))} (${formatPercentage(Math.abs(savings.percent))})`,
        { leftColor: 'var(--text-color-primary, #fff)', rightColor: saved ? '#4ade80' : '#f87171' }
    );
    totalRow.style.borderTop = '1px solid var(--border-color, #333)';
    totalRow.style.marginTop = '4px';
    totalRow.style.paddingTop = '4px';
    container.appendChild(withTitle(totalRow));

    const perHour = calculateSavingsPerHour(savings.saving, craftSeconds);
    if (perHour !== null) {
        container.appendChild(
            withTitle(
                createRow(
                    'Per hour of crafting',
                    `${perHour < 0 ? '-' : ''}${formatKMB(Math.abs(Math.round(perHour)))}/hr`,
                    {
                        leftColor: 'var(--text-color-primary, #fff)',
                        rightColor: perHour >= 0 ? '#4ade80' : '#f87171',
                    }
                )
            )
        );
    }

    return container;
}

/**
 * The materials list of a character that cannot buy: what to gather or get, and where from, with no prices.
 * @param {Array<{itemHrid: string, itemName: string, quantity: number}>} items - The plan's leaves still short
 * @param {string} outputHrid - What this panel is planning
 * @param {string} actionHrid - The panel's action
 * @returns {HTMLElement}
 */
function gatherList(items, outputHrid, actionHrid) {
    const container = document.createElement('div');
    container.style.cssText = 'border-top: 1px solid var(--border-color, #333); margin-top: 6px; padding-top: 6px;';
    const header = document.createElement('div');
    header.style.cssText = 'font-weight: 500; color: var(--text-color-primary, #fff); margin-bottom: 4px;';
    header.textContent = 'Materials to gather or get';
    container.appendChild(header);
    for (const item of items) {
        const { verb, where } = leafSource(item.itemHrid);
        container.appendChild(
            createRow(
                `${item.itemName} x${formatWithSeparator(Math.ceil(item.quantity))}`,
                where ? `${verb}: ${where}` : verb,
                { walkKey: `buy:${item.itemHrid}` }
            )
        );
    }
    const claimNote = reservedShoppingNote(items, outputHrid, actionHrid);
    if (claimNote) {
        const claimRow = document.createElement('div');
        claimRow.className = 'mwi-crafting-plan-reserved';
        claimRow.style.cssText = 'margin-top: 6px; font-size: 0.8em; line-height: 1.35;';
        claimRow.textContent = claimNote;
        container.appendChild(claimRow);
    }
    return container;
}

/**
 * Build the full crafting plan UI for an action.
 * @param {string} actionHrid
 * @param {Function} [onToggle] - Callback when buy-intermediates toggle changes
 * @param {boolean} [defaultOpen=false] - Whether the section should be open
 * @param {HTMLElement|null} [panel=null] - The action detail panel, so the plan can be
 *   sized to the run the player has actually entered rather than a single unit
 * @returns {HTMLElement|null}
 */
export function buildPlanUI(actionHrid, onToggle, defaultOpen = false, panel = null) {
    // Steps of the panel's own skill are planned and timed with the loadout picked there; other skills keep their
    // default, as their own panels have their own picker
    const actionType = dataManager.getInitClientData()?.actionDetailMap?.[actionHrid]?.type;
    return underPanelPick(panel, actionType, () => drawPlanUI(actionHrid, onToggle, defaultOpen, panel));
}

function drawPlanUI(actionHrid, onToggle, defaultOpen, panel) {
    const characterId = dataManager.getCurrentCharacterId?.();
    const session = planSession;
    const isCurrentPlan = () =>
        session === planSession &&
        characterId === dataManager.getCurrentCharacterId?.() &&
        config.getSetting('actionPanel_bestCraftingPlan') !== false;
    const gameData = dataManager.getInitClientData();
    const actionDetail = gameData?.actionDetailMap?.[actionHrid];
    if (!actionDetail) return null;

    // Only production actions
    if (!PRODUCTION_TYPES.includes(actionDetail.type)) return null;

    const output = getPrimaryOutput(actionDetail);
    if (!output) return null;

    const mode = getPricingMode();
    const buyIntermediates = config.getSetting('actionPanel_craftingPlanBuyIntermediates');
    const noProcessing = config.getSetting('actionPanel_craftingPlanNoProcessing');
    const taskMode = config.getSetting('actionPanel_craftingPlanTaskMode');
    const timeCostEnabled = config.getSetting('actionPanel_craftingPlanTimeCost');
    const goldPerHour = config.getSetting('actionPanel_craftingPlanGoldPerHour') || 0;
    const thinMarket = config.getSetting('actionPanel_craftingPlanThinMarket');
    // With nothing to buy, every recipe is crafted and no price choice applies
    const noMarket = cannotBuy();
    const runCount = resolveRunCount(panel, output);
    let plan;
    try {
        plan = computeBestCraftingPlan(
            output.itemHrid,
            runCount.units,
            mode,
            new Set(),
            new Map(),
            0,
            undefined,
            noMarket || buyIntermediates,
            taskMode,
            timeCostEnabled && !noMarket ? goldPerHour : 0,
            !noMarket && noProcessing,
            !noMarket && thinMarket
        );
    } catch (e) {
        console.error('[CraftingPlan] computeBestCraftingPlan error:', e);
        return null;
    }

    // Don't show if item has no production recipe (true raw material)
    if (plan.craftCost === null) return null;

    // Build content
    const content = document.createElement('div');

    // === Summary comparison ===
    const unitCostText = Number.isFinite(plan.unitCost)
        ? `${formatWithSeparator(Math.round(plan.unitCost))}/ea`
        : 'cost unknown';
    const buyText = plan.buyPrice !== null ? formatWithSeparator(Math.round(plan.buyPrice)) : 'N/A';
    const craftKnown = Number.isFinite(plan.craftCost);
    const craftText = craftKnown ? formatWithSeparator(Math.round(plan.craftCost)) : 'unknown';
    const strategyText = plan.strategy === 'buy' ? 'Buy from market' : 'Craft from materials';
    // Nothing is "optimal" when the craft side could not be compared
    const strategyLead = craftKnown ? 'Optimal: ' : '';

    const summary = document.createElement('div');
    summary.style.cssText = 'margin-bottom: 6px;';
    summary.innerHTML = `
        <div style="display: flex; justify-content: space-between; color: var(--text-color-primary, #fff);">
            <span>${strategyLead}<strong>${strategyText}</strong></span>
            <span>${unitCostText}</span>
        </div>
        <div style="display: flex; justify-content: space-between; color: var(--text-color-secondary, #888); font-size: 0.9em;">
            <span>Market buy: ${buyText}</span>
            <span>Craft cost: ${craftText}</span>
        </div>
    `;
    if (noMarket) summary.innerHTML = '<div><span><strong>Craft from materials</strong></span></div>';
    content.appendChild(summary);
    // The price notes and price options below are left off the panel when nothing can be bought
    const addPriced = (element) => {
        if (!noMarket) content.appendChild(element);
    };
    if (!craftKnown) {
        const unpricedNote = document.createElement('div');
        unpricedNote.className = 'mwi-crafting-plan-unpriced';
        unpricedNote.style.cssText =
            'margin-bottom: 6px; font-size: 0.85em; line-height: 1.35; color: var(--text-color-secondary, #e8a87c);';
        unpricedNote.textContent = `Craft cost is unknown: ${noPriceFor(plan)}.`;
        addPriced(unpricedNote);
    }
    if (plan.gourmetCounted) {
        const gourmetNote = document.createElement('div');
        gourmetNote.className = 'mwi-crafting-plan-gourmet';
        gourmetNote.style.cssText =
            'margin-bottom: 6px; font-size: 0.85em; line-height: 1.35; color: var(--text-color-secondary, #888);';
        gourmetNote.textContent =
            plan.strategy === 'craft'
                ? "Craft cost counts Gourmet's free copies on average. Amounts to buy and craft do not rely on them."
                : "Craft cost counts Gourmet's free copies on average.";
        addPriced(gourmetNote);
    }
    const eligibility = craftPlanEligibility(plan);
    if (plan.strategy === 'craft') {
        const warning = document.createElement('div');
        warning.dataset.craftAvailability = eligibility.status;
        warning.textContent = eligibility.message;
        warning.style.cssText = 'margin-bottom: 6px; white-space: normal;';
        summary.firstElementChild.firstElementChild.textContent =
            eligibility.status === 'blocked'
                ? 'Hypothetical craft (cannot start selected setup)'
                : `${noMarket ? '' : strategyLead}Craft from materials`;
        content.appendChild(warning);
    }

    // === Pricing mode toggle ===
    // Steps through PRICING_MODE_CYCLE/nextPricingMode. (The action-panel toolbar and the
    // alchemy Best Items modal have Buy/Sell dropdowns instead — utils/pricing-side-select.js.)
    const pricingRow = document.createElement('div');
    pricingRow.style.cssText = `
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 0.85em;
        color: var(--text-color-secondary, #888);
        margin-bottom: 4px;
    `;
    const pricingLabel = document.createElement('span');
    pricingLabel.textContent = 'Pricing:';
    const pricingBtn = document.createElement('button');
    pricingBtn.textContent = config.getPricingModeDisplayLabel(mode);
    pricingBtn.style.cssText = `
        font-size: 0.85em;
        padding: 1px 6px;
        background: var(--bg-color-tertiary, #1a1a1a);
        color: var(--text-color-secondary, #ccc);
        border: 1px solid var(--border-color, #444);
        border-radius: 3px;
        cursor: pointer;
    `;
    pricingBtn.addEventListener('click', () => {
        config.setSetting('profitCalc_pricingMode', nextPricingMode(mode));
        if (onToggle) onToggle();
    });
    pricingRow.appendChild(pricingLabel);
    pricingRow.appendChild(pricingBtn);
    addPriced(pricingRow);

    // === Buy intermediates toggle ===
    const toggleRow = document.createElement('label');
    toggleRow.style.cssText = `
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 0.85em;
        color: var(--text-color-secondary, #888);
        cursor: pointer;
        margin-bottom: 4px;
    `;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = buyIntermediates;
    checkbox.style.cssText = 'margin: 0; cursor: pointer;';
    checkbox.addEventListener('change', () => {
        config.setSetting('actionPanel_craftingPlanBuyIntermediates', checkbox.checked);
        if (onToggle) onToggle();
    });
    toggleRow.appendChild(checkbox);
    toggleRow.appendChild(document.createTextNode('Buy raw materials only'));
    addPriced(toggleRow);

    // === No processing toggle ===
    const noProcessingRow = document.createElement('label');
    noProcessingRow.style.cssText = `
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 0.85em;
        color: var(--text-color-secondary, #888);
        cursor: pointer;
        margin-bottom: 4px;
    `;
    const noProcessingCheckbox = document.createElement('input');
    noProcessingCheckbox.type = 'checkbox';
    noProcessingCheckbox.checked = noProcessing;
    noProcessingCheckbox.style.cssText = 'margin: 0; cursor: pointer;';
    noProcessingCheckbox.addEventListener('change', () => {
        config.setSetting('actionPanel_craftingPlanNoProcessing', noProcessingCheckbox.checked);
        if (onToggle) onToggle();
    });
    noProcessingRow.appendChild(noProcessingCheckbox);
    noProcessingRow.appendChild(document.createTextNode('No processing (buy intermediates)'));
    addPriced(noProcessingRow);

    // === Task mode toggle ===
    const taskToggleRow = document.createElement('label');
    taskToggleRow.style.cssText = `
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 0.85em;
        color: var(--text-color-secondary, #888);
        cursor: pointer;
        margin-bottom: 4px;
    `;
    const taskCheckbox = document.createElement('input');
    taskCheckbox.type = 'checkbox';
    taskCheckbox.checked = taskMode;
    taskCheckbox.style.cssText = 'margin: 0; cursor: pointer;';
    taskCheckbox.addEventListener('change', () => {
        config.setSetting('actionPanel_craftingPlanTaskMode', taskCheckbox.checked);
        if (onToggle) onToggle();
    });
    taskToggleRow.appendChild(taskCheckbox);
    taskToggleRow.appendChild(document.createTextNode('Task mode (force last step)'));
    addPriced(taskToggleRow);

    // === Time cost toggle ===
    const timeCostRow = document.createElement('label');
    timeCostRow.style.cssText = `
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 0.85em;
        color: var(--text-color-secondary, #888);
        cursor: pointer;
        margin-bottom: 4px;
    `;
    const timeCostCheckbox = document.createElement('input');
    timeCostCheckbox.type = 'checkbox';
    timeCostCheckbox.checked = timeCostEnabled;
    timeCostCheckbox.style.cssText = 'margin: 0; cursor: pointer;';
    timeCostRow.appendChild(timeCostCheckbox);
    timeCostRow.appendChild(document.createTextNode('Factor in time cost'));

    const goldInput = document.createElement('input');
    // Text, so 3m / 500k / 1.5b can be typed (the setting is shared with the alchemy routes)
    goldInput.type = 'text';
    goldInput.inputMode = 'decimal';
    goldInput.value = goldPerHour || '';
    // What the box was drawn with: anything else in it is still being typed (see hasUncommittedEdit)
    goldInput.dataset.drawnValue = goldInput.value;
    goldInput.dataset.drawnCount = (panel && findActionInput(panel)?.value) || '';
    goldInput.placeholder = '500000';
    goldInput.style.cssText = `
        width: 80px; margin-left: auto; padding: 2px 4px;
        background: var(--input-bg, ${GAME_COLORS.inputBackground}); border: 1px solid var(--border-color, ${GAME_COLORS.inputBorder});
        border-radius: 3px; color: var(--text-color-primary, #fff); font-size: 0.85em;
    `;
    goldInput.style.display = timeCostEnabled ? '' : 'none';
    const goldLabel = document.createElement('span');
    goldLabel.textContent = 'gold/hr';
    goldLabel.style.fontSize = '0.85em';
    goldLabel.style.display = timeCostEnabled ? '' : 'none';

    timeCostCheckbox.addEventListener('change', () => {
        config.setSetting('actionPanel_craftingPlanTimeCost', timeCostCheckbox.checked);
        goldInput.style.display = timeCostCheckbox.checked ? '' : 'none';
        goldLabel.style.display = timeCostCheckbox.checked ? '' : 'none';
        if (onToggle) onToggle();
    });
    goldInput.addEventListener('change', () => {
        const raw = goldInput.value.trim();
        const parsed = raw === '' ? 0 : parseShorthandAmount(raw);
        if (parsed === null) {
            goldInput.style.borderColor = '#e05252';
            goldInput.title = 'Use digits or K/M/B, e.g. 3m';
            return;
        }
        goldInput.style.borderColor = '';
        goldInput.title = '';
        goldInput.value = parsed || '';
        config.setSetting('actionPanel_craftingPlanGoldPerHour', parsed);
        if (onToggle) onToggle();
    });

    timeCostRow.appendChild(goldInput);
    timeCostRow.appendChild(goldLabel);
    addPriced(timeCostRow);

    // Only show breakdown if crafting is the optimal strategy
    let costText = Number.isFinite(plan.unitCost) ? `${formatKMB(Math.round(plan.unitCost))}/ea` : 'cost unknown';
    if (noMarket) costText = '';
    if (plan.strategy !== 'craft' || plan.children.length === 0) {
        const section = createCollapsibleSection('', 'Best Crafting Plan', costText, content, defaultOpen, 0);
        section.id = UI_ID;
        section.className = 'mwi-crafting-plan-section';
        // Marked even here, where no shopping list is drawn and so no claim can
        // be made: the mark is what says "a plan for this item is on screen",
        // and a plan the player is looking at must not have an older claim of
        // its own swept out from under it by the next panel to appear.
        section.setAttribute(PLAN_OWNER_ATTRIBUTE, planOwner(output.itemHrid));
        return section;
    }

    // === Shopping List (what to buy) ===
    const executionPlan = normalizePlannedSurplus(plan);
    const effectiveInventory = effectiveInventoryRows(dataManager.getInventory() || [], {
        excludeOwner: planOwner(output.itemHrid),
        forAction: actionHrid,
    });
    const craftExecutionPlan = normalizePlannedSurplus(plan, { inventory: effectiveInventory });
    // The list and its total are what is still to BUY: stock held (less other plans' claims) is credited, as
    // Crafting Steps and Buy Missing Materials credit it, so all four read the same bag
    const buyItems = new Map();
    collectBuyItems(craftExecutionPlan, buyItems);
    const fromScratchBuyItems = new Map();
    collectBuyItems(executionPlan, fromScratchBuyItems);

    if (buyItems.size === 0 && fromScratchBuyItems.size > 0) {
        // Everything the plan would buy is already held: say so rather than dropping the list without a word
        const divider = document.createElement('div');
        divider.style.cssText = 'border-top: 1px solid var(--border-color, #333); margin: 6px 0;';
        content.appendChild(divider);
        const heldHeader = document.createElement('div');
        heldHeader.style.cssText = 'font-weight: 500; color: var(--text-color-primary, #fff); margin-bottom: 4px;';
        heldHeader.textContent = noMarket ? 'Materials' : 'Shopping List';
        content.appendChild(heldHeader);
        content.appendChild(createRow(noMarket ? 'Nothing to get' : 'Nothing to buy', 'you hold every material'));
    }

    if (noMarket && buyItems.size > 0) {
        content.appendChild(gatherList([...buyItems.values()], output.itemHrid, actionHrid));
    } else if (buyItems.size > 0) {
        const divider = document.createElement('div');
        divider.style.cssText = 'border-top: 1px solid var(--border-color, #333); margin: 6px 0;';
        content.appendChild(divider);

        const shoppingHeader = document.createElement('div');
        shoppingHeader.style.cssText = `
            font-weight: 500;
            color: var(--text-color-primary, #fff);
            margin-bottom: 4px;
        `;
        // The list below is already sized to the whole run (see resolveRunCount)
        // — the same job the Buy button buys for — so no per-unit qualifier is
        // needed here. The one case that still needs a word said is the
        // fallback: the count could not be read, so this is quietly a plan for
        // one unit rather than the run the player actually asked for.
        const outputName = dataManager.getItemDetails(output.itemHrid)?.name || output.itemHrid.split('/').pop();
        shoppingHeader.textContent = runCount.isFallback
            ? `Shopping List (count unreadable — showing 1 ${outputName})`
            : 'Shopping List';
        content.appendChild(shoppingHeader);

        // Sort by total cost descending; a line nobody sells (no price at all) goes last, never as a number
        const isPriced = (item) => Number.isFinite(item.totalCost);
        const sortedItems = [...buyItems.entries()]
            .map(([itemHrid, item]) => ({ itemHrid, ...item }))
            .sort((a, b) => Number(isPriced(b)) - Number(isPriced(a)) || (isPriced(a) ? b.totalCost - a.totalCost : 0));

        for (const item of sortedItems) {
            const qty = Math.ceil(item.quantity);
            const priceText = isPriced(item)
                ? `${formatKMB(Math.round(item.totalCost))} (${formatWithSeparator(Math.round(item.unitCost))}/ea)`
                : 'no price';
            content.appendChild(
                createRow(`${item.itemName} x${formatWithSeparator(qty)}`, priceText, {
                    walkKey: `buy:${item.itemHrid}`,
                })
            );
        }

        // Total buy cost: the priced lines only, and said so when a line has no price
        const totalBuyCost = sortedItems.filter(isPriced).reduce((sum, item) => sum + item.totalCost, 0);
        const anyUnpriced = sortedItems.some((item) => !isPriced(item));
        // With no priced line at all there is no figure to show: "0" would read as free
        const totalText = sortedItems.some(isPriced)
            ? `${formatWithSeparator(Math.round(totalBuyCost))}${anyUnpriced ? ' + unpriced' : ''}`
            : 'unknown';
        const totalRow = createRow('Total still to buy', totalText, {
            leftColor: 'var(--text-color-primary, #fff)',
        });
        totalRow.style.borderTop = '1px solid var(--border-color, #333)';
        totalRow.style.marginTop = '4px';
        totalRow.style.paddingTop = '4px';
        content.appendChild(totalRow);

        // === Buy Missing Materials button ===
        const buyButton = document.createElement('button');
        buyButton.textContent = 'Buy Missing Materials';
        buyButton.style.cssText = `
            width: 100%; margin-top: 6px; padding: 6px;
            background: linear-gradient(135deg, #1e40af, #3b82f6);
            border: 1px solid #60a5fa; border-radius: 4px;
            color: white; cursor: pointer; font-size: 0.85em;
        `;
        const noteKey = ({ claim }) => JSON.stringify([session, characterId, actionHrid, claim]);
        buyButton.addEventListener('click', async () => {
            if (!isCurrentPlan()) return;
            // The plan this button buys for is exactly the one the section
            // above is rendering — no separate re-plan at click time, or the
            // two could disagree about what "this run" means the moment a
            // market price moved between render and click.
            const materials = planMaterialLines(plan, output.itemHrid, actionHrid);
            const { claim, short: lines } = materials;
            const why = nothingToBuy(materials);
            showBuyNote(buyButton, why);
            if (panel && why) buyNotes.set(panel, { why, of: noteKey(materials) });
            else if (panel) buyNotes.delete(panel);
            if (claim.length === 0) return;

            // The click is the commitment: from here the plan holds what it
            // needs against every other plan until it is replaced or expires
            await reserve(planOwner(output.itemHrid), claim, {
                label: `Crafting plan: ${dataManager.getItemDetails(output.itemHrid)?.name || output.itemHrid}`,
                actions: planCraftActions([plan]),
            });
            // A rejected reservation is normal when the ledger is off; only
            // the originating character/session decides whether to continue.
            // Claimed all the same when what is short cannot be bought: there is only no shopping trip
            if (!isCurrentPlan() || lines.length === 0) return;

            // Route through the shared missing-mats mechanism so the tabs get
            // live inventory tracking: buying a material lowers its badge and
            // turns the tab green/"Sufficient", and re-arms only what is still
            // short — the same path the "Missing Mats Marketplace" button uses.
            // It navigates to the marketplace and subtracts inventory itself, so
            // pass the REQUIRED totals (not the shortfall) and let it recompute.
            await openMaterialsList(
                lines,
                // The claim above is this plan's; the tabs must net against
                // everyone else's and not against it, or the plan's own
                // materials would read as taken the moment they were claimed
                { ownerId: planOwner(output.itemHrid), forAction: actionHrid }
            );
        });
        content.appendChild(buyButton);
        // Still true of the plan as it is now: said again. Anything else about the plan takes it away for good
        const said = panel && buyNotes.get(panel);
        if (said) {
            const materials = planMaterialLines(plan, output.itemHrid, actionHrid);
            if (said.of === noteKey(materials) && said.why === nothingToBuy(materials))
                showBuyNote(buyButton, said.why);
            else buyNotes.delete(panel);
        }

        // A shopping list that is longer than the bag explains is a mystery
        // unless the panel says who took the stock
        const claimNote = reservedShoppingNote(sortedItems, output.itemHrid, actionHrid);
        if (claimNote) {
            const claimRow = document.createElement('div');
            claimRow.className = 'mwi-crafting-plan-reserved';
            claimRow.style.cssText = `
                margin-top: 6px; font-size: 0.8em; line-height: 1.35;
                color: var(--text-color-secondary, #e8a87c);
            `;
            claimRow.textContent = claimNote;
            content.appendChild(claimRow);
        }
    }

    // === Crafting Steps (what to craft, in order) ===
    const craftSteps = [];
    collectCraftSteps(craftExecutionPlan, craftSteps);
    const actionableCraftSteps = craftSteps.filter((step) => step.actionsNeeded > 0);

    if (actionableCraftSteps.length > 0) {
        const divider2 = document.createElement('div');
        divider2.style.cssText = 'border-top: 1px solid var(--border-color, #333); margin: 6px 0;';
        content.appendChild(divider2);

        const stepsHeader = document.createElement('div');
        stepsHeader.style.cssText = `
            font-weight: 500;
            color: var(--text-color-primary, #fff);
            margin-bottom: 4px;
        `;
        stepsHeader.textContent = 'Crafting Steps';
        content.appendChild(stepsHeader);

        const gameData = dataManager.getInitClientData();
        const skills = dataManager.getSkills();
        let totalCraftSeconds = 0;
        let totalXP = 0;

        for (let i = 0; i < actionableCraftSteps.length; i++) {
            const step = actionableCraftSteps[i];
            const qty = formatWithSeparator(step.quantity);
            let timeStr = '';
            let xpStr = '';
            if (step.actionHrid) {
                const actionDetails = gameData?.actionDetailMap?.[step.actionHrid];
                if (actionDetails) {
                    const stats = calculateStepStats(actionDetails, skills, gameData.itemDetailMap);
                    const effMultiplier = calculateEfficiencyMultiplier(stats.totalEfficiency);
                    const totalSeconds = (stats.actionTime * step.actionsNeeded) / effMultiplier;
                    totalCraftSeconds += totalSeconds;
                    timeStr = ` (${timeReadable(totalSeconds)}`;
                }
                const expData = calculateExpPerHour(step.actionHrid);
                if (expData?.expPerHour > 0 && expData.actionsPerHour > 0) {
                    const xpPerAction = expData.expPerHour / expData.actionsPerHour;
                    totalXP += xpPerAction * step.actionsNeeded;
                    xpStr = ` · ${formatKMB(expData.expPerHour)} xp/hr`;
                }
                if (timeStr) {
                    timeStr += `${xpStr})`;
                } else if (xpStr) {
                    timeStr = ` (${xpStr.slice(3)})`;
                }
            }
            content.appendChild(
                createRow(`${i + 1}. ${step.itemName}`, `x${qty}${timeStr}`, {
                    walkKey: `craft:${step.actionHrid}`,
                })
            );
        }

        if (totalCraftSeconds > 0) {
            const totalTimeRow = createRow('Total craft time', timeReadable(totalCraftSeconds), {
                leftColor: 'var(--text-color-primary, #fff)',
            });
            totalTimeRow.style.borderTop = '1px solid var(--border-color, #333)';
            totalTimeRow.style.marginTop = '4px';
            totalTimeRow.style.paddingTop = '4px';
            content.appendChild(totalTimeRow);
        }

        if (totalXP > 0) {
            content.appendChild(
                createRow('Total XP', formatKMB(Math.round(totalXP)), {
                    leftColor: 'var(--text-color-primary, #fff)',
                })
            );
        }

        // Warn when a step's slotted Artisan Tea will run dry before that step's
        // own actionsNeeded finishes — the cost and time above assume its
        // discount for the whole step, but the last several crafts would not
        // actually get it.
        const artisanWarnings = [];
        const actionDetailMap = dataManager.getInitClientData()?.actionDetailMap;
        const planType = actionDetailMap?.[actionHrid]?.type;
        const pickId = pickedPanelContext(panel, planType)?.loadoutId ?? null;
        for (const step of actionableCraftSteps) {
            if (!step.actionHrid || !(step.actionsNeeded > 0)) continue;
            // Steps of the panel's own skill drink what is picked there, as they are planned (`buildPlanUI`)
            const own = actionDetailMap?.[step.actionHrid]?.type === planType;
            for (const shortfall of artisanTeaShortfall(step.actionHrid, step.actionsNeeded, own ? pickId : null)) {
                artisanWarnings.push(
                    `${shortfall.name} runs out after ~${formatWithSeparator(shortfall.craftsSustained)} of the ${step.itemName} crafts`
                );
            }
        }
        if (artisanWarnings.length > 0) {
            const artisanRow = document.createElement('div');
            artisanRow.className = 'mwi-crafting-plan-artisan-warning';
            artisanRow.style.cssText = `
                margin-top: 6px; font-size: 0.8em; line-height: 1.35;
                color: #f0a830;
            `;
            artisanRow.textContent = `⚠ ${artisanWarnings.join('; ')}`;
            content.appendChild(artisanRow);
        }

        if (config.getSetting('craftingPlan_guidedWalk')) {
            const walkButton = document.createElement('button');
            walkButton.textContent = 'Start guided walk';
            walkButton.style.cssText = `
                width: 100%; margin-top: 6px; padding: 6px;
                background: var(--bg-color-tertiary, ${GAME_COLORS.raised});
                border: 1px solid var(--border-color, #60a5fa); border-radius: 4px;
                color: var(--text-color-primary, #fff); cursor: pointer; font-size: 0.85em;
            `;
            if (hasCoarsePointer()) walkButton.style.minHeight = '32px';
            walkButton.addEventListener('click', async () => {
                if (!isCurrentPlan() || !config.getSetting('craftingPlan_guidedWalk')) return;
                // The walk steps the same plan the section above is showing —
                // already sized to the run — not a separate re-plan.
                const inventory = effectiveInventoryRows(dataManager.getInventory() || [], {
                    excludeOwner: planOwner(output.itemHrid),
                    forAction: actionHrid,
                });
                const steps = buildWalkSteps(plan, { inventory });
                if (steps.length === 0) return;
                if (craftingPlanWalk.refuseStart()) return;

                // Starting the walk is at least as much a commitment to the
                // plan as clicking Buy Missing Materials: claim the same
                // materials under the same owner so another plan sees this one's
                // materials as taken from the moment the walk begins, not
                // only once the player manually buys them. A no-op while the
                // ledger setting is off — `reserve()` itself gates on it.
                const reserveClaim = () =>
                    reserve(planOwner(output.itemHrid), planMaterialLines(plan, output.itemHrid, actionHrid).claim, {
                        label: `Crafting plan: ${dataManager.getItemDetails(output.itemHrid)?.name || output.itemHrid}`,
                        actions: planCraftActions([plan]),
                    });
                await reserveClaim();
                if (!isCurrentPlan() || !config.getSetting('craftingPlan_guidedWalk')) return;

                // Shrink the claim as the walk consumes it. `planMaterialLines`
                // is inventory-driven, not step-driven: `collectMissingMaterials`
                // credits a craft node against whatever of its item the bag
                // currently holds, so re-running it against `plan` after a
                // craft step has actually landed in the game (the intermediate
                // now held, the raw materials it took now gone) yields exactly
                // the requirement for what is left, with no separate
                // partial-progress bookkeeping needed. Re-running it after a buy
                // step would be redundant — a bought material is still on this
                // plan's shopping list, `reserve()` just now sees more of it held.
                let previousStep = null;
                craftingPlanWalk.onStepAboutToRun = (step) => {
                    if (!isCurrentPlan() || !config.getSetting('craftingPlan_guidedWalk')) return;
                    if (previousStep?.kind === 'craft') {
                        reserveClaim().catch((error) =>
                            console.error('[CraftingPlan] Re-reserving after a craft step failed:', error)
                        );
                    }
                    previousStep = step;
                };

                // A step is queued before its output lands, so the hook alone leaves the claim on the old bag
                restateWalk = () => {
                    if (!isCurrentPlan() || !config.getSetting('craftingPlan_guidedWalk')) return;
                    restate(planOwner(output.itemHrid), planMaterialLines(plan, output.itemHrid, actionHrid).claim, {
                        label: `Crafting plan: ${dataManager.getItemDetails(output.itemHrid)?.name || output.itemHrid}`,
                        actions: planCraftActions([plan]),
                    });
                };
                walkClaims.add(planOwner(output.itemHrid));

                // The walk outlives the panel that started it — it navigates
                // away from it on the first step — so the claim it just made
                // has to survive the sweep that panel's removal triggers
                walkingOwner = planOwner(output.itemHrid);
                walkingHook = craftingPlanWalk.onStepAboutToRun;
                craftingPlanWalk.start(steps);
            });
            content.appendChild(walkButton);
        }
    }

    // === Savings vs buying ===
    const savings = noMarket ? null : calculateCraftingSavings(plan);
    if (savings) {
        const divider3 = document.createElement('div');
        divider3.style.cssText = 'border-top: 1px solid var(--border-color, #333); margin: 6px 0;';
        content.appendChild(divider3);
        // Time over the same from-scratch plan the cost totals cover, not the inventory-credited steps above
        const savingsSteps = [];
        collectCraftSteps(executionPlan, savingsSteps);
        content.appendChild(
            buildSavingsSection(savings, plan.quantity, timeCostEnabled, totalCraftSecondsOf(savingsSteps))
        );
    }

    const section = createCollapsibleSection('', 'Best Crafting Plan', costText, content, defaultOpen, 0);
    section.id = UI_ID;
    section.className = 'mwi-crafting-plan-section';
    section.setAttribute(PLAN_OWNER_ATTRIBUTE, planOwner(output.itemHrid));

    return section;
}

/**
 * Whether the player is part-way through typing in a panel's gold/hr box. The box commits on `change`, so a
 * redraw asked for by the game (every action completion changes the items) would discard what was typed.
 * @param {HTMLElement} panel - Action detail panel
 * @returns {boolean}
 */
function hasUncommittedEdit(panel) {
    const input = panel.ownerDocument?.activeElement;
    const drawn = input?.dataset?.drawnValue;
    return drawn !== undefined && input.value !== drawn && panel.contains(input);
}

/**
 * Whether the player is in a panel's gold/hr box and the run count is still the one the section was drawn for.
 * The count listener also fires on any panel click, the click into that box included.
 * @param {HTMLElement} panel - Action detail panel
 * @param {string} count - The count field's value now
 * @returns {boolean}
 */
function isInGoldBoxWithSameCount(panel, count) {
    const input = panel.ownerDocument?.activeElement;
    return input?.dataset?.drawnCount === count && panel.contains(input);
}

class CraftingPlanDisplay {
    constructor() {
        this.isInitialized = false;
        this.unregisterHandlers = [];
        this.processedPanels = new WeakSet();
        this.panelObservers = new WeakMap();
        this.activeObservers = new Set();
        // The live rebuild function for each attached panel, so the shared
        // actions_updated refresh (which only has the panel element) can ask
        // for a re-render without keeping its own parallel bookkeeping.
        this.rebuildFns = new WeakMap();
        // Cleanup for the count-input listener attached to each panel. Kept in
        // both a WeakMap (to find one panel's on close) and a Set (to sweep
        // every one of them on a full teardown, which a WeakMap cannot iterate).
        this.inputListenerCleanups = new WeakMap();
        this.activeInputCleanups = new Set();
        // Panels currently carrying a plan, so a pricing-setting change can
        // rebuild every open one. `rebuildFns` is a WeakMap for the same reason
        // as `panelObservers` (no forced retention of a closed panel), but a
        // WeakMap cannot be iterated — this Set is what makes that possible.
        this.activePanels = new Set();
        // Set while a coalesced rebuild-all is queued for the next microtask —
        // see _scheduleRebuildAll().
        this._pendingPricingRebuild = null;
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('actionPanel_bestCraftingPlan')) return;

        this.isInitialized = true;

        // Nothing is on screen yet, so this drops every plan owner in the
        // ledger. That is the point: a claim lasts as long as the plan panel
        // does, and a claim that survived into a new session (or a character
        // switch, which re-runs this) belongs to a panel that closed long ago.
        // It is also what clears the backlog players are already carrying.
        sweepPlanClaims([]);

        const unregister = onDetailPanel((context) => this._processPanel(context));
        this.unregisterHandlers.push(unregister);

        // The dispatcher only reports panels that appear after this subscribes. Switched back on with a
        // detail panel already open, that panel would get no plan until it was closed and reopened.
        document
            .querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]')
            .forEach((panel) => this._processPanel({ ...resolveDetailPanel(panel), panel }));

        // The count field has its own listener (below, in `_attachToPanel`) for
        // the common case of the player typing. This shared refresh catches
        // the rest: the action queue changing underneath an open panel, and —
        // together with the re-resolve in `rebuild` — a panel node the game
        // reuses for a different action without any click landing inside it.
        const unregisterRefresh = onActionPanelsRefresh((panel) => {
            const rebuild = this.rebuildFns.get(panel);
            if (rebuild && !hasUncommittedEdit(panel)) rebuild();
        });
        this.unregisterHandlers.push(unregisterRefresh);

        const snapshots = loadoutSnapshot() || bundledLoadoutSnapshot;
        const refreshLoadout = () => this._scheduleRebuildAll();
        snapshots.onUpdate?.(refreshLoadout);
        this.unregisterHandlers.push(() => snapshots.offUpdate?.(refreshLoadout));
        this.unregisterHandlers.push(config.onSettingChange('loadoutSnapshot', refreshLoadout));

        this.unregisterHandlers.push(craftingPlanWalk.onEnd(releaseEndedWalks));
        this.unregisterHandlers.push(onBillClosed(releaseEndedWalks));

        for (const event of ['skills_updated', 'consumables_updated', 'items_updated', 'buffs_updated']) {
            const refresh = () => {
                // At once, not with the rebuild: a sell press may read the ledger before it
                if (event === 'items_updated') restateLiveWalk();
                this._scheduleRebuildAll();
            };
            dataManager.on?.(event, refresh);
            this.unregisterHandlers.push(() => dataManager.off?.(event, refresh));
        }

        // A claim made or let go elsewhere changes what the bag holds for an open plan. The last panel's own
        // claim is let go only after the next panel has drawn, so that panel would keep counting it
        this.unregisterHandlers.push(onReservationsChanged(() => this._scheduleRebuildAll()));

        // The pricing mode, its display naming, and either patient tick all
        // change the numbers (and the mode label) an open plan is showing —
        // and unlike the toolbar's own Mode button, a change made elsewhere
        // (Settings panel, alchemy Best Items, the skill toolbar dropdowns)
        // never touched this panel before. Coalesced the same way action-filter
        // does: several of these can change in one synchronous settings load.
        for (const key of [...PRICING_SIDE_SETTING_KEYS, IRONCOW_VALUATION_SETTING, 'ironCow_enabled']) {
            this.unregisterHandlers.push(config.onSettingChange(key, () => this._scheduleRebuildAll()));
        }
    }

    /**
     * Rebuild every currently open plan panel once, on the next microtask —
     * folding in every pricing-setting change made before that microtask runs.
     * @returns {Promise<void>}
     */
    _scheduleRebuildAll() {
        if (!this._pendingPricingRebuild) {
            this._pendingPricingRebuild = Promise.resolve()
                .then(() => {
                    for (const panel of this.activePanels) {
                        // Committing the edit redraws the panel itself
                        if (!hasUncommittedEdit(panel)) this.rebuildFns.get(panel)?.();
                    }
                })
                .finally(() => {
                    this._pendingPricingRebuild = null;
                });
        }
        return this._pendingPricingRebuild;
    }

    /**
     * Attach to one action panel, once
     * @param {import('../../utils/action-panel-helper.js').ActionPanelContext} context
     */
    _processPanel({ panel, actionHrid }) {
        if (this.processedPanels.has(panel)) return;
        if (!actionHrid) return;

        this.processedPanels.add(panel);
        this._attachToPanel(panel, actionHrid);
        // A new panel means the last one is on its way out (the game shows one
        // detail panel at a time), so the plan it held goes with it. Swept
        // after the attach, so this panel's own section is already mounted and
        // counts as live.
        sweepPlanClaims();
    }

    /**
     * Release the plan's claim once its panel has left the document.
     *
     * The panel's own subtree cannot report this — it is removed whole, and an
     * observer inside it never fires — so the watch is on the parent it was
     * removed from, childList only.
     * @param {HTMLElement} panel - The action detail panel
     */
    _watchForPanelClose(panel) {
        const parent = panel.parentNode;
        if (!parent) return;
        const obs = new MutationObserver(() => {
            if (panel.isConnected) return;
            obs.disconnect();
            this.activeObservers.delete(obs);
            this.rebuildFns.delete(panel);
            this.activePanels.delete(panel);
            const cleanup = this.inputListenerCleanups.get(panel);
            if (cleanup) {
                cleanup();
                this.inputListenerCleanups.delete(panel);
            }
            sweepPlanClaims();
        });
        obs.observe(parent, { childList: true });
        this.activeObservers.add(obs);
    }

    _attachToPanel(panel, actionHrid) {
        // The hrid this panel was last built for. Re-read on every rebuild
        // rather than trusted forever: the game can reuse this exact node for
        // a different action (see `resolveDetailPanel`'s own docs), and a
        // panel that only ever rebuilt for the hrid it was first attached
        // under would keep showing a previous item's plan — and holding that
        // item's claim — under a title that no longer names it.
        let currentActionHrid = actionHrid;
        let ui = null;

        const rebuild = () => {
            const resolved = resolveDetailPanel(panel).actionHrid || currentActionHrid;
            const hridChanged = resolved !== currentActionHrid;
            currentActionHrid = resolved;

            const existing = panel.querySelector(`#${UI_ID}`);
            const wasOpen = !hridChanged && existing?.querySelector('.mwi-section-header span')?.textContent === '▼';
            if (existing) existing.remove();

            const newUI = buildPlanUI(currentActionHrid, rebuild, wasOpen, panel);
            // What `position` puts back if the section is taken out: never an earlier action's
            ui = newUI;
            if (newUI) {
                const profitSection = panel.querySelector('[data-mwi-profit-display]');
                if (profitSection) {
                    profitSection.parentNode.insertBefore(newUI, profitSection);
                } else {
                    panel.appendChild(newUI);
                }
            }

            // The section just rebuilt (if any) is the only one now marked for
            // this panel; if the item changed, the old item's claim is no
            // longer live anywhere and would otherwise sit until some other
            // panel's own sweep happened to catch it.
            if (hridChanged) sweepPlanClaims();
        };
        this.rebuildFns.set(panel, rebuild);

        ui = buildPlanUI(currentActionHrid, rebuild, false, panel);
        if (!ui) {
            // Nothing to follow for this action. The game may switch this panel to one that has a plan,
            // which then attaches in full
            this.processedPanels.delete(panel);
            return;
        }

        this.activePanels.add(panel);

        // The Produce/count field has no listener of its own — only the
        // toggles above call `rebuild`. Debounce it so a typed multi-digit
        // count rebuilds once, not once per keystroke.
        const inputField = findActionInput(panel);
        if (inputField) {
            let debounceTimer = null;
            const debouncedRebuild = () => {
                if (debounceTimer) clearTimeout(debounceTimer);
                debounceTimer = setTimeout(() => {
                    debounceTimer = null;
                    if (!isInGoldBoxWithSameCount(panel, inputField.value)) rebuild();
                }, COUNT_REBUILD_DEBOUNCE_MS);
            };
            const removeListeners = attachInputListeners(panel, inputField, debouncedRebuild);
            const releasePick = watchPanelLoadout(panel, rebuild);
            const cleanupInputListener = () => {
                if (debounceTimer) clearTimeout(debounceTimer);
                removeListeners();
                releasePick();
                this.activeInputCleanups.delete(cleanupInputListener);
            };
            this.inputListenerCleanups.set(panel, cleanupInputListener);
            this.activeInputCleanups.add(cleanupInputListener);
        }

        const position = () => {
            if (!this.isInitialized) return;
            const existing = panel.querySelector(`#${UI_ID}`);
            // Insert before Profitability section
            const profitSection = panel.querySelector('[data-mwi-profit-display]');

            if (profitSection) {
                if (existing) {
                    if (existing.nextElementSibling !== profitSection) {
                        profitSection.parentNode.insertBefore(existing, profitSection);
                    }
                } else if (ui) {
                    profitSection.parentNode.insertBefore(ui, profitSection);
                }
                return;
            }

            // Fallback: append to panel
            if (!existing && ui) panel.appendChild(ui);
        };

        position();

        // Watch for profit section or crafting plan being added/removed
        const observeTarget = ui.parentNode || panel;
        const obs = new MutationObserver((mutations) => {
            const relevant = mutations.some((m) =>
                [...m.addedNodes, ...m.removedNodes].some(
                    (n) => n.id === UI_ID || (n.getAttribute && n.getAttribute('data-mwi-profit-display'))
                )
            );
            if (relevant) position();
        });
        obs.observe(observeTarget, { childList: true, subtree: true });
        this.panelObservers.set(panel, obs);
        this.activeObservers.add(obs);
        this._watchForPanelClose(panel);
    }

    /** Whether the walk now running was started from a plan panel, not by the merged task walk or another surface */
    ownsRunningWalk() {
        return walkIsLive();
    }

    disable() {
        planSession++;
        this.unregisterHandlers.forEach((fn) => fn());
        this.unregisterHandlers = [];

        // Disconnect panel observers BEFORE removing UI, so removal doesn't retrigger position()
        this.activeObservers.forEach((obs) => obs.disconnect());
        this.activeObservers.clear();
        this.isInitialized = false;

        document.querySelectorAll(`#${UI_ID}`).forEach((el) => el.remove());

        // Every plan panel is gone by this route as surely as by its own, and
        // the claims behind them go with it — including a walk's, because the
        // walk is torn down alongside this feature. Runs on a character switch
        // too, where it fires before the id moves, so it releases against the
        // character whose bag the claims were on.
        walkingOwner = null;
        walkingHook = null;
        sweepPlanClaims([]);

        this.panelObservers = new WeakMap();
        this.processedPanels = new WeakSet();
        this.rebuildFns = new WeakMap();
        this.activePanels.clear();
        this._pendingPricingRebuild = null;

        // Every count-input listener this feature attached, gone with it —
        // a character switch re-runs initialize() against a different bag,
        // and a listener left standing would keep rebuilding a panel this
        // instance no longer owns.
        this.activeInputCleanups.forEach((cleanup) => cleanup());
        this.activeInputCleanups.clear();
        this.inputListenerCleanups = new WeakMap();

        // The next session's sweep lets these claims go; a later walk ending must not take a new one for them
        walkClaims.clear();
        restateWalk = null;
    }
}

const craftingPlanDisplay = new CraftingPlanDisplay();
export default craftingPlanDisplay;
