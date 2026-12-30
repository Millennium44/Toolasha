/**
 * Cost Summary
 * Compact 4-line cost comparison block for production action panels.
 * Shows: direct recipe cost, missing direct mats cost, best crafting plan
 * cost, and the cost to buy the finished item, for the selected produce quantity. Every
 * line is a buy-side cost, so the block answers whether making is cheaper than buying.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import {
    findActionInput,
    attachInputListeners,
    performInitialUpdate,
    onActionPanelsRefresh,
    onDetailPanel,
    resolveDetailPanel,
} from '../../utils/action-panel-helper.js';
import { upgradeLevelForPanel, watchUpgradeSlot } from '../../utils/upgrade-slot.js';
import { upgradeOutputLevels } from '../../utils/upgrade-enhancement.js';
import { calculateMaterialRequirements } from '../../utils/material-calculator.js';
import { underPanelPick, watchPanelLoadout } from './panel-loadout-context.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { getItemPrice, getItemPriceInfo, formatPrice } from '../../utils/market-data.js';
import { computeBestCraftingPlan } from '../../features/crafting-plan/crafting-plan-calculator.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { loadoutSnapshot } from '../../utils/bundle-bridge.js';

const UI_ID = 'mwi-cost-summary';

const PRODUCTION_TYPES = [
    '/action_types/brewing',
    '/action_types/cooking',
    '/action_types/cheesesmithing',
    '/action_types/crafting',
    '/action_types/tailoring',
];

let domObserverUnregister = null;
let processedPanels = new WeakSet();
const pickWatches = new Map(); // panel -> stops watching its Loadout pick and upgrade slot
let unsubscribeRefresh = null;
let unsubscribeSetup = null;

export function initialize() {
    domObserverUnregister = onDetailPanel((context) => processActionPanel(context.panel));
    // The missing-mats cost reads the action queue; a finite queue change must
    // redraw a panel already on screen
    unsubscribeRefresh = onActionPanelsRefresh((panel, value) => updatePanel(panel, value));
    unsubscribeSetup = watchSetup();
    processActionPanels();
}

/**
 * Redraw the open panels when the drinks, a buff or a saved loadout changes: the plan line counts the teas.
 * @returns {Function} Unsubscribe
 */
function watchSetup() {
    let queued = false;
    let stopped = false;
    // One change can arrive as several events in a row
    const redraw = () => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
            queued = false;
            if (stopped) return;
            document.querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]').forEach((panel) => {
                const inputField = processedPanels.has(panel) ? findActionInput(panel) : null;
                if (inputField) updatePanel(panel, inputField.value);
            });
        });
    };
    const events = ['consumables_updated', 'buffs_updated'];
    for (const event of events) dataManager.on(event, redraw);
    const snapshots = loadoutSnapshot() || bundledLoadoutSnapshot;
    snapshots.onUpdate?.(redraw);
    return () => {
        stopped = true;
        for (const event of events) dataManager.off(event, redraw);
        snapshots.offUpdate?.(redraw);
    };
}

export function cleanup() {
    if (domObserverUnregister) {
        domObserverUnregister();
        domObserverUnregister = null;
    }
    if (unsubscribeRefresh) {
        unsubscribeRefresh();
        unsubscribeRefresh = null;
    }
    if (unsubscribeSetup) {
        unsubscribeSetup();
        unsubscribeSetup = null;
    }
    for (const release of pickWatches.values()) release();
    pickWatches.clear();
    document.querySelectorAll(`#${UI_ID}`).forEach((el) => el.remove());
    processedPanels = new WeakSet();
}

function processActionPanels() {
    const panels = document.querySelectorAll('[class*="SkillActionDetail_skillActionDetail"]');
    panels.forEach((panel) => processActionPanel(panel));
}

/**
 * Attach to one action panel, once
 * @param {HTMLElement} panel
 */
function processActionPanel(panel) {
    if (processedPanels.has(panel)) return;
    const inputField = findActionInput(panel);
    if (!inputField) return;
    processedPanels.add(panel);
    attachInputListeners(panel, inputField, (value) => updatePanel(panel, value));
    for (const [known, release] of pickWatches) {
        if (known.isConnected) continue;
        release();
        pickWatches.delete(known);
    }
    const redraw = () => {
        const input = findActionInput(panel);
        if (input) updatePanel(panel, input.value);
    };
    const releasePick = watchPanelLoadout(panel, redraw);
    const releaseSlot = watchUpgradeSlot(panel, redraw);
    pickWatches.set(panel, () => {
        releasePick();
        releaseSlot();
    });
    performInitialUpdate(inputField, (value) => updatePanel(panel, value));
}

function updatePanel(panel, value) {
    const existing = panel.querySelector(`#${UI_ID}`);
    if (existing) existing.remove();

    if (!config.getSetting('actions_costSummary')) return;

    const numActions = parseInt(value) || 0;
    if (numActions <= 0) return;

    const { actionHrid, actionDetails: actionDetail } = resolveDetailPanel(panel);
    if (!actionHrid) return;
    if (!actionDetail) return;
    if (!PRODUCTION_TYPES.includes(actionDetail.type)) return;
    if (!actionDetail.inputItems || actionDetail.inputItems.length === 0) return;

    const output = actionDetail.outputItems?.[0];
    const outputHrid = output?.itemHrid || null;
    const outputCount = (output?.count || 1) * numActions;

    const block = underPanelPick(panel, actionDetail.type, () =>
        buildBlock(
            actionHrid,
            numActions,
            outputHrid,
            outputCount,
            upgradeLevelForPanel(panel, actionDetail.upgradeItemHrid),
            Boolean(actionDetail.retainAllEnhancement)
        )
    );
    insertBlock(panel, block);
}

function insertBlock(panel, block) {
    const budgetCalc = panel.querySelector('#mwi-budget-calculator');
    const missingMatsBtn = panel.querySelector('#mwi-missing-mats-button');
    const itemRequirements = panel.querySelector('[class*="SkillActionDetail_itemRequirements"]');

    if (budgetCalc) {
        budgetCalc.parentNode.insertBefore(block, budgetCalc);
    } else if (missingMatsBtn) {
        missingMatsBtn.parentNode.insertBefore(block, missingMatsBtn.nextSibling);
    } else if (itemRequirements) {
        itemRequirements.parentNode.insertBefore(block, itemRequirements.nextSibling);
    } else {
        panel.appendChild(block);
    }
}

/**
 * Sum a material list into direct-cost and missing-cost totals.
 *
 * Coin is priced at exactly 1 whatever its own `isTradeable` flag says — it
 * has no market listing to look up (you cannot list currency on the
 * marketplace) and would otherwise fall through the "no price" branch and be
 * quietly dropped from the total. Some tier-0 recipes pay their upgrade slot
 * in coin outright, same as {@link module:profit-calculator} special-cases it,
 * and a recipe like that was undercounting its own direct cost by however much
 * coin it required, with no partial-data marker to say so.
 *
 * A non-tradable material (other than coin) has no price, so it marks the total partial the same way a
 * missing market price does.
 *
 * @param {Array<Object>} materials - From {@link calculateMaterialRequirements}
 * @returns {{directCost: number, missingCost: number, directComplete: boolean, missingComplete: boolean}}
 */
export function computeDirectCosts(materials) {
    let directCost = 0;
    let missingCost = 0;
    let directComplete = true;
    let missingComplete = true;

    for (const mat of materials) {
        if (mat.itemHrid === '/items/coin') {
            directCost += mat.required;
            missingCost += mat.missing;
            continue;
        }
        if (!mat.isTradeable) {
            // Not buyable, so not priceable: the total is a floor, never a complete-looking figure
            if (mat.required > 0) directComplete = false;
            if (mat.missing > 0) missingComplete = false;
            continue;
        }
        const unitPrice = getItemPrice(mat.itemHrid, {
            context: 'profit',
            side: 'buy',
            enhancementLevel: mat.enhancementLevel || 0,
        });
        if (unitPrice === null) {
            if (mat.required > 0) directComplete = false;
            if (mat.missing > 0) missingComplete = false;
            continue;
        }
        directCost += unitPrice * mat.required;
        missingCost += unitPrice * mat.missing;
    }

    return { directCost, missingCost, directComplete, missingComplete };
}

/**
 * What buying `count` of the finished item costs, at the buy side of the player's pricing mode.
 * Never the sell price, and never 0 for a missing one. An untradable item, or any item for an Iron Cow
 * character (no market access; its figures are vendor values), cannot be bought, so only the player's own
 * custom price gives it a figure.
 *
 * An enhanced upgrade item carries levels to the output, so the output is priced at the levels it can come out
 * at, averaged by their chance. One of them without a price leaves the whole without a figure.
 *
 * @param {string} itemHrid - The finished item
 * @param {number} count - How many
 * @param {Array<{level: number, weight: number}>} [levels] - From `upgradeOutputLevels`
 * @returns {{cost: number|null, estimated: boolean}} `estimated`: the buy side has no order, so a unit price is
 *   the game's value map
 */
export function computeBuyCost(itemHrid, count, levels = [{ level: 0, weight: 1 }]) {
    const none = { cost: null, estimated: false };
    const tradable = !isIronCowCharacter() && dataManager.getItemDetails(itemHrid)?.isTradable === true;
    let unit = 0;
    let estimated = false;
    for (const { level, weight } of levels) {
        const info = getItemPriceInfo(itemHrid, { context: 'profit', side: 'buy', enhancementLevel: level });
        if (!(tradable || info.source === 'custom') || !(info.price > 0)) return none;
        unit += info.price * weight;
        if (info.estimated) estimated = true;
    }
    return { cost: unit * count, estimated };
}

function buildBlock(actionHrid, numActions, outputHrid, outputCount, upgradeItemLevel = 0, retainAll = false) {
    const materials = calculateMaterialRequirements(actionHrid, numActions, true, { upgradeItemLevel });
    const { directCost, missingCost, directComplete, missingComplete } = computeDirectCosts(materials);

    let planCost = null;
    let planGourmet = false;
    if (outputHrid) {
        try {
            const pricingMode = config.getSetting('profitCalc_pricingMode') || 'hybrid';
            const plan = computeBestCraftingPlan(outputHrid, outputCount, pricingMode);
            if (plan && plan.totalCost !== Infinity && plan.totalCost !== null) {
                planCost = plan.totalCost;
                planGourmet = plan.strategy === 'craft' && Boolean(plan.gourmetCounted);
            }
        } catch (error) {
            console.error('[CostSummary] computeBestCraftingPlan error:', error);
        }
    }

    const levels = upgradeOutputLevels(upgradeItemLevel, { retainAll });
    const buy = outputHrid ? computeBuyCost(outputHrid, outputCount, levels) : { cost: null, estimated: false };

    const pricingMode = config.getSetting('profitCalc_pricingMode') || 'hybrid';
    const pricingLabel = config.getPricingModeLabel(pricingMode);

    return renderBlock({
        directCost,
        directComplete,
        missingCost,
        missingComplete,
        planCost,
        planGourmet,
        buyCost: buy.cost,
        buyEstimated: buy.estimated,
        buyLevels: levels.map(({ level }) => level),
        pricingLabel,
    });
}

function renderBlock({
    directCost,
    directComplete,
    missingCost,
    missingComplete,
    planCost,
    planGourmet,
    buyCost,
    buyEstimated,
    buyLevels,
    pricingLabel,
}) {
    const container = document.createElement('div');
    container.id = UI_ID;
    container.style.cssText = `
        margin: 8px 0 16px 0;
        padding: 10px 14px;
        /* Without this the padding and border are added to a full-width block,
           so the card renders thirty pixels wider than the column holding it —
           which is what put a horizontal scrollbar across the action panel */
        box-sizing: border-box;
        max-width: 100%;
        background: linear-gradient(180deg, rgba(91, 141, 239, 0.12) 0%, rgba(91, 141, 239, 0.05) 100%);
        border: 1px solid rgba(91, 141, 239, 0.3);
        border-radius: 8px;
        color: #ffffff;
        font-size: 13px;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.15);
    `;

    const header = document.createElement('div');
    header.textContent = 'Cost Summary';
    header.style.cssText = `
        font-size: 13px;
        font-weight: 600;
        margin-bottom: 6px;
        color: #93c5fd;
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
    `;
    container.appendChild(header);

    container.appendChild(renderLine('Direct recipe cost', directCost, !directComplete));
    container.appendChild(renderLine('Missing direct mats', missingCost, !missingComplete));
    const planLine = renderLine(planGourmet ? 'Best crafting plan (Gourmet)' : 'Best crafting plan', planCost);
    if (planGourmet) {
        planLine.title =
            "Average cost of this many items with Gourmet's free copies counted. " +
            'The direct recipe cost is the full bill for these crafts, without them.';
    }
    container.appendChild(planLine);
    container.appendChild(renderBuyLine(buyCost, buyEstimated, buyLevels));

    const footer = document.createElement('div');
    footer.textContent = `Pricing: ${pricingLabel}`;
    footer.style.cssText = `
        margin-top: 6px;
        padding-top: 6px;
        border-top: 1px solid rgba(91, 141, 239, 0.2);
        font-size: 11px;
        color: #94a3b8;
    `;
    container.appendChild(footer);

    return container;
}

/** The finished item's line, with its own hover: what the materials lines say about partial data is not its */
function renderBuyLine(cost, estimated, levels) {
    const suffix = levels.some((level) => level > 0) ? ` ${levels.map((level) => `+${level}`).join(' or ')}` : '';
    const row = renderLine(`Buy finished item${suffix}`, cost);
    const valueEl = row.lastChild;
    if (cost === null) {
        row.title = 'No price to buy the finished item at right now, so there is nothing to compare crafting with.';
    } else if (estimated) {
        valueEl.textContent = `~${valueEl.textContent}`;
        row.title =
            "No order on the side you buy from: this is an estimate from the game's value map, not a market price.";
    } else {
        row.title =
            'Cost to buy the finished item at your pricing mode. A lower crafting cost means making it is cheaper.';
    }
    return row;
}

function renderLine(label, value, partial = false) {
    const row = document.createElement('div');
    row.style.cssText = `
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        line-height: 1.5;
    `;
    const labelEl = document.createElement('span');
    labelEl.textContent = label;
    labelEl.style.color = '#cbd5e1';
    const valueEl = document.createElement('span');
    if (value === null || value === undefined || value === 0) {
        valueEl.textContent = '—';
        valueEl.style.color = '#64748b';
    } else {
        valueEl.textContent = formatPrice(value, { decimals: 1 }) + (partial ? '*' : '');
        valueEl.style.color = '#e2e8f0';
        valueEl.style.fontVariantNumeric = 'tabular-nums';
        if (partial) {
            valueEl.title = 'Partial — some materials have no market data';
        }
    }
    row.appendChild(labelEl);
    row.appendChild(valueEl);
    return row;
}

export default {
    initialize,
    cleanup,
};
