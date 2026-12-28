/**
 * Profit Display Functions
 *
 * Handles displaying profit calculations in action panels for:
 * - Gathering actions (Foraging, Woodcutting, Milking)
 * - Production actions (Brewing, Cooking, Crafting, Tailoring, Cheesesmithing)
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { calculateGatheringProfit } from './gathering-profit.js';
import { calculateProductionProfit } from './production-profit.js';
import { queuedUpgradeLevel } from '../../utils/upgrade-slot.js';
import { formatWithSeparator, formatPercentage, formatLargeNumber } from '../../utils/formatters.js';
import { createCollapsibleSection } from '../../utils/ui-components.js';
import { findActionInput, attachInputListeners, resolveDetailPanel } from '../../utils/action-panel-helper.js';
import {
    calculateProfitPerAction,
    calculateProductionActionTotalsFromBase,
    calculateGatheringActionTotalsFromBase,
} from '../../utils/profit-helpers.js';
import { MARKET_TAX, SELL_TAX_EXCLUDED_WARNING } from '../../utils/profit-constants.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { loadoutSnapshot } from '../../utils/bundle-bridge.js';
import { SCROLL_BUFF_ITEMS } from '../../utils/scroll-buff-values.js';
import { SCROLL_CHIPS_CLASS, getSimulatedScrollNames, watchForScrollChanges } from './scroll-chips.js';
import { getChosenScrolls } from './tile-scrolls.js';
import { isPriceOverridden, isPriceEstimated, getPriceAgeString } from '../../utils/market-data.js';
import { appendCalibrationBadge } from '../../utils/calibration-badge.js';
import {
    estimateUnlimitedAction,
    formatUnlimitedProfitText,
    formatRunningActionProfitText,
} from './unlimited-action-estimate.js';
import { pickedPanelContext, watchPanelLoadout } from './panel-loadout-context.js';

/**
 * The market tax rate to show and apply in these panels: zero for an Iron Cow character,
 * which has no market access to pay the marketplace fee on regardless of how its output
 * revenue was valued (vendor, coinify, or the market-price fallback).
 * @returns {number}
 */
function displayMarketTaxRate(profitData) {
    if (profitData?.excludeSellTax) return 0;
    return isIronCowCharacter() ? 0 : MARKET_TAX;
}

/**
 * The market tax per hour a panel deducts: what the calculator took off, so the line, the summary and the
 * profit it sits under are one figure. A calculator takes it unit by unit, as the game does, so the rate on a
 * revenue total would be a different number. Only profit data that carries none (an older cached result)
 * falls back to the rate.
 * @param {Object} profitData
 * @param {number} taxableRevenue - Gross revenue per hour with the already-net container revenue taken out
 * @returns {number}
 */
function displayMarketTaxPerHour(profitData, taxableRevenue) {
    if (profitData?.excludeSellTax) return 0;
    if (Number.isFinite(profitData?.marketTax)) return profitData.marketTax;
    return taxableRevenue * displayMarketTaxRate(profitData);
}

/**
 * Market Tax line text. Under the personal-use toggle the tax is not paid, so the line says
 * so outright rather than showing a 0% rate that reads like a glitch.
 * @param {Object} profitData
 * @param {string} label - Amount label, used when the tax applies
 * @returns {string}
 */
function marketTaxLineText(profitData, label) {
    if (profitData?.excludeSellTax) return `• Market Tax: Excluded (producing for personal use)`;
    return `• Market Tax: ${Math.round(displayMarketTaxRate(profitData) * 100)}% per unit, rounded down → ${label}`;
}

/** Market Tax section title; see {@link marketTaxLineText}. */
function marketTaxSectionTitle(profitData, label) {
    if (profitData?.excludeSellTax) return `Market Tax: Excluded`;
    return `Market Tax: ${label} (${Math.round(displayMarketTaxRate(profitData) * 100)}% per unit, rounded down)`;
}

/**
 * Compact marker for the collapsed Profitability summary: the full warning lives inside the
 * collapsed content, so the headline figure carries its own caveat.
 * @param {Object} profitData
 * @returns {string}
 */
function sellTaxSummaryMark(profitData) {
    return profitData?.excludeSellTax ? ' (no sell tax)' : '';
}

/**
 * Warning shown under Net Profit while the sell-tax exclusion is on, so the figure is not
 * mistaken for what selling the output would earn.
 * @returns {HTMLElement}
 */
function buildSellTaxExcludedWarning() {
    const warning = document.createElement('div');
    warning.className = 'mwi-sell-tax-excluded-warning';
    warning.style.cssText = `
        color: ${config.COLOR_WARNING};
        font-size: 0.85em;
        margin-bottom: 8px;
    `;
    warning.textContent = SELL_TAX_EXCLUDED_WARNING;
    return warning;
}

// The only gathering action type whose drop table is a set of mutually exclusive outcomes
// rather than a guaranteed haul — see the actionPanel_foragingTotal gate in renderGatheringProfit.
const FORAGING_ACTION_TYPE = '/action_types/foraging';

/**
 * The "Total profit" text for an action whose Repeat is set to unlimited (∞).
 *
 * An unlimited run is not actually unlimited: it stops when the materials do, and the queue row
 * for the same action already says exactly when. This asks that same calculator how many actions
 * the bag pays for, then prices that many through the panel's own totals helper, so the panel
 * figure and the queue figure can never be two different numbers for one action. The material
 * note (`mat: 85.4K`, with `~` when the limit rests on credited expected yield) is carried over
 * verbatim so the player recognises it.
 *
 * An action with no material cost at all — or one whose limit cannot be determined — really is
 * unbounded, and gets `∞` back rather than an invented figure.
 *
 * @param {string} actionHrid - The action the panel is showing
 * @param {(count: number) => {totalProfit: number}} totalsForCount - Panel's own totals helper
 * @returns {string} Formatted profit text, or '∞'
 */
export function buildUnlimitedProfitText(actionHrid, totalsForCount, actionContext = null) {
    return formatUnlimitedProfitText(estimateUnlimitedAction({ actionHrid, actionContext }), totalsForCount);
}

const getMissingPriceIndicator = (isMissing) => (isMissing ? ' ⚠' : '');
export const formatMissingLabel = (isMissing, value) => (isMissing ? '-- ⚠' : value);

// Superscript marker for figures priced from the user's own custom price override rather
// than the live market — kept as one helper so gathering and production stay consistent.
const OVERRIDE_TITLE = 'Uses your custom price override';
const getOverrideIndicatorHtml = (isOverridden) =>
    isOverridden ? `<sup title="${OVERRIDE_TITLE}" style="cursor: help;">✱</sup>` : '';

// Same idea for the other kind of not-quite-a-market-price: an
// item whose order book is empty is still priced, from the game's official value map. That is
// a real number and worth showing, but it is an estimate, not a quote anyone is standing behind.
const ESTIMATED_TITLE = 'Estimated from the game’s market value — no live listing';
const getEstimatedIndicatorHtml = (isEstimated) =>
    isEstimated ? `<sup title="${ESTIMATED_TITLE}" style="cursor: help;">≈</sup>` : '';

let _spriteUrl = null;
function itemsSpriteUrl() {
    if (_spriteUrl === null) {
        const el = document.querySelector('use[href*="items_sprite"]');
        _spriteUrl = el ? el.getAttribute('href').split('#')[0] : '';
    }
    return _spriteUrl;
}

function scrollSpriteHtml(buffTypeHrid, size = 14) {
    itemsSpriteUrl();
    const itemSuffix = SCROLL_BUFF_ITEMS[buffTypeHrid];
    if (!_spriteUrl || !itemSuffix) return '';
    return (
        `<svg width="${size}" height="${size}" style="vertical-align:middle;margin-right:3px">` +
        `<use href="${_spriteUrl}#${itemSuffix}"></use></svg>`
    );
}

/**
 * Say, under the Profitability header and so also while it is collapsed, that the figures assume
 * scrolls the player is not using. The chips row says it too, but the row can be absent (no room
 * on the panel, a failed draw), and a hypothetical profit must never pass for the real one.
 * @param {HTMLElement} profitSection - The section just built
 * @param {string} actionType - Armed action type (this runs inside the armed calculation)
 */
function noteSimulatedScrolls(profitSection, actionType) {
    const names = getSimulatedScrollNames(actionType);
    if (names.length === 0) return;
    const note = document.createElement('div');
    note.className = 'mwi-scroll-simulated-note';
    note.textContent = `Simulated, not active: ${names.join(', ')} ${names.length === 1 ? 'scroll' : 'scrolls'}`;
    note.style.cssText = `margin-left:16px;font-size:0.85em;color:${config.COLOR_ACCENT};`;
    const header = profitSection.querySelector('.mwi-section-header');
    const summary = header?.nextElementSibling;
    // After the summary line when there is one (it is found as the header's next sibling elsewhere)
    const anchor = summary && !summary.classList.contains('mwi-section-content') ? summary : header;
    anchor?.insertAdjacentElement('afterend', note);
}

export const getBonusDropPerHourTotals = (drop, efficiencyMultiplier = 1) => ({
    dropsPerHour: drop.dropsPerHour * efficiencyMultiplier,
    revenuePerHour: drop.revenuePerHour * efficiencyMultiplier,
});

export const getBonusDropTotalsForActions = (drop, actionsCount, actionsPerHour) => {
    const dropsPerAction = drop.dropsPerAction ?? drop.dropsPerHour / actionsPerHour;
    const revenuePerAction = drop.revenuePerAction ?? drop.revenuePerHour / actionsPerHour;

    return {
        totalDrops: dropsPerAction * actionsCount,
        totalRevenue: revenuePerAction * actionsCount,
    };
};
const formatRareFindBonusSummary = (bonusRevenue) => {
    const rareFindBonus = bonusRevenue?.rareFindBonus || 0;
    return `${rareFindBonus.toFixed(2)}% rare find`;
};

// Cleanup functions for input listeners attached per panel, invoked before re-attaching on refresh
// so listeners don't accumulate on the game's persistent panel/input elements
const panelInputListenerCleanups = new WeakMap();

function clearPanelInputListeners(panel) {
    const cleanups = panelInputListenerCleanups.get(panel);
    if (cleanups) {
        cleanups.forEach((cleanup) => cleanup());
        panelInputListenerCleanups.delete(panel);
    }
}

function trackPanelInputListener(panel, cleanup) {
    const cleanups = panelInputListenerCleanups.get(panel);
    if (cleanups) {
        cleanups.push(cleanup);
    } else {
        panelInputListenerCleanups.set(panel, [cleanup]);
    }
}

/**
 * Display gathering profit calculation in panel
 * @param {HTMLElement} panel - Action panel element
 * @param {string} actionHrid - Action HRID
 * @param {string} dropTableSelector - CSS selector for drop table element
 */
export async function displayGatheringProfit(panel, actionHrid, dropTableSelector) {
    // Check global hide setting
    if (!config.getSetting('actionPanel_showProfitDetail')) {
        return;
    }

    // Arm scroll simulation before calculations
    const gatheringActionType = dataManager.getActionDetails(actionHrid)?.type;
    dataManager.setScrollSimulation(gatheringActionType, getChosenScrolls(gatheringActionType));

    // finally guarantees the simulation is cleared on every exit path (early returns, exceptions),
    // so phantom scroll buffs never leak into later calculations
    try {
        await renderGatheringProfit(panel, actionHrid, dropTableSelector, gatheringActionType);
    } finally {
        dataManager.clearScrollSimulation(gatheringActionType);
    }
}

/**
 * Whether the game switched this panel to another action while its figures were being worked out.
 * @param {HTMLElement} panel
 * @param {string} actionHrid - The action the figures are for
 * @returns {boolean}
 */
function showsAnotherAction(panel, actionHrid) {
    const shown = resolveDetailPanel(panel).actionHrid;
    return Boolean(shown) && shown !== actionHrid;
}

async function renderGatheringProfit(panel, actionHrid, dropTableSelector, gatheringActionType) {
    // The loadout picked in the panel; with none to read, the calculator takes the skill's own default
    const picked = pickedPanelContext(panel, gatheringActionType);
    const actionContext = picked?.context ?? null;
    // Calculate profit
    const profitData = await calculateGatheringProfit(actionHrid, { actionContext });
    if (showsAnotherAction(panel, actionHrid)) return;
    if (!profitData) {
        console.error('❌ Gathering profit calculation failed for:', actionHrid);
        return;
    }

    // Check if we already added profit display
    const existingProfit = panel.querySelector('#mwi-foraging-profit');
    const openSectionTitles = new Set();
    if (existingProfit) {
        existingProfit.querySelectorAll('.mwi-section-header').forEach((header) => {
            const content = header.parentElement.querySelector('.mwi-section-content');
            if (content?.style.display === 'block') {
                const label = header.querySelector('span:last-child');
                if (label) openSectionTitles.add(label.textContent.trim());
            }
        });
        existingProfit.remove();
    }

    // The "overall profit" total only means something where an action can land on more
    // than one outcome — Foraging's maps, whose drop table is a set of mutually exclusive
    // rewards rather than a guaranteed haul. Woodcutting and Milking (and any single-outcome
    // Foraging spot) always show their profit section regardless of this setting; it exists
    // to let someone hide the aggregated total that only a multi-outcome foraging map draws.
    const isMultiOutcomeForaging = gatheringActionType === FORAGING_ACTION_TYPE && profitData.baseOutputs.length > 1;
    if (isMultiOutcomeForaging && !config.getSetting('actionPanel_foragingTotal', true)) {
        return;
    }

    // Create top-level summary
    const profit = Math.round(profitData.profitPerHour);
    const profitPerDay = Math.round(profitData.profitPerDay);
    const baseMissing = profitData.baseOutputs?.some((output) => output.missingPrice) || false;
    const gourmetMissing = profitData.gourmetBonuses?.some((output) => output.missingPrice) || false;
    const bonusMissing = profitData.bonusRevenue?.hasMissingPrices || false;
    const processingMissing = profitData.processingConversions?.some((conversion) => conversion.missingPrice) || false;
    const primaryMissing = baseMissing || gourmetMissing || processingMissing;
    const revenueMissing = primaryMissing || bonusMissing;
    const drinkCostsMissing = profitData.drinkCosts?.some((drink) => drink.missingPrice) || false;
    const costsMissing = drinkCostsMissing || revenueMissing;
    const marketTaxMissing = revenueMissing;
    const netMissing = profitData.hasMissingPrices;
    const efficiencyMultiplier = profitData.efficiencyMultiplier || 1;
    // Market outputs are gross; container bonus EV already includes contents tax.
    const revenue = Math.round(profitData.revenuePerHour);
    const netContainerRevenue = (profitData.bonusRevenue?.taxExemptBonusRevenue || 0) * efficiencyMultiplier;
    const marketTax = Math.round(displayMarketTaxPerHour(profitData, revenue - netContainerRevenue));
    const costs = Math.round(profitData.drinkCostPerHour + marketTax);
    // No "| Total profit: 0" here: whether the clause even appears, and what it says, is
    // decided below once we know if there is a Repeat input to read or a running action to
    // price instead — never a hardcoded figure that might outlive both.
    const summary = formatMissingLabel(
        netMissing,
        `${formatLargeNumber(profit)}/hr, ${formatLargeNumber(profitPerDay)}/day${sellTaxSummaryMark(profitData)}`
    );

    const detailsContent = document.createElement('div');

    // Revenue Section
    const revenueDiv = document.createElement('div');
    const revenueLabel = formatMissingLabel(revenueMissing, `${formatLargeNumber(revenue)}/hr`);
    revenueDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_PROFIT}; margin-bottom: 4px;">Revenue: ${revenueLabel}</div>`;

    // Primary Outputs subsection
    const primaryDropsContent = document.createElement('div');
    if (profitData.baseOutputs && profitData.baseOutputs.length > 0) {
        for (const output of profitData.baseOutputs) {
            const decimals = output.itemsPerHour < 1 ? 2 : 1;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(output.missingPrice);
            const overrideNote =
                getOverrideIndicatorHtml(isPriceOverridden(output.itemHrid, 0, 'sell')) +
                getEstimatedIndicatorHtml(isPriceEstimated(output.itemHrid, { context: 'profit', side: 'sell' }));
            line.innerHTML = `• ${output.name} (Base): ${output.itemsPerHour.toFixed(decimals)}/hr @ ${formatWithSeparator(output.priceEach)}${missingPriceNote}${overrideNote} each → ${formatLargeNumber(Math.round(output.revenuePerHour))}/hr`;
            primaryDropsContent.appendChild(line);
        }
    }

    if (profitData.gourmetBonuses && profitData.gourmetBonuses.length > 0) {
        for (const output of profitData.gourmetBonuses) {
            const decimals = output.itemsPerHour < 1 ? 2 : 1;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(output.missingPrice);
            line.textContent = `• ${output.name} (Gourmet ${formatPercentage(profitData.gourmetBonus || 0, 1)}): ${output.itemsPerHour.toFixed(decimals)}/hr @ ${formatWithSeparator(output.priceEach)}${missingPriceNote} each → ${formatLargeNumber(Math.round(output.revenuePerHour))}/hr`;
            primaryDropsContent.appendChild(line);
        }
    }

    if (profitData.processingConversions && profitData.processingConversions.length > 0) {
        const netProcessingValue = Math.round(profitData.processingRevenueBonus || 0);
        const netProcessingLabel = formatMissingLabel(
            processingMissing,
            `${netProcessingValue >= 0 ? '+' : '-'}${formatLargeNumber(Math.abs(netProcessingValue))}`
        );
        const processingContent = document.createElement('div');

        for (const conversion of profitData.processingConversions) {
            const consumedLine = document.createElement('div');
            consumedLine.style.marginLeft = '8px';
            const consumedMissingNote = getMissingPriceIndicator(conversion.missingPrice);
            const consumedRevenue = conversion.rawConsumedPerHour * conversion.rawPriceEach;
            consumedLine.textContent = `• ${conversion.rawItem} consumed: -${conversion.rawConsumedPerHour.toFixed(2)}/hr @ ${formatWithSeparator(conversion.rawPriceEach)}${consumedMissingNote} → -${formatLargeNumber(Math.round(consumedRevenue))}/hr`;
            processingContent.appendChild(consumedLine);

            const producedLine = document.createElement('div');
            producedLine.style.marginLeft = '8px';
            const producedMissingNote = getMissingPriceIndicator(conversion.missingPrice);
            const producedRevenue = conversion.conversionsPerHour * conversion.processedPriceEach;
            producedLine.textContent = `• ${conversion.processedItem} produced: ${conversion.conversionsPerHour.toFixed(2)}/hr @ ${formatWithSeparator(conversion.processedPriceEach)}${producedMissingNote} → ${formatLargeNumber(Math.round(producedRevenue))}/hr`;
            processingContent.appendChild(producedLine);
        }

        const processingSection = createCollapsibleSection(
            '',
            `• Processing (${formatPercentage(profitData.processingBonus || 0, 1)} proc): Net ${netProcessingLabel}/hr`,
            null,
            processingContent,
            false,
            1
        );
        primaryDropsContent.appendChild(processingSection);
    }

    const baseRevenue = profitData.baseOutputs?.reduce((sum, o) => sum + o.revenuePerHour, 0) || 0;
    const gourmetRevenue = profitData.gourmetRevenueBonus || 0;
    const processingRevenue = profitData.processingRevenueBonus || 0;
    const primaryRevenue = baseRevenue + gourmetRevenue + processingRevenue;
    const primaryRevenueLabel = formatMissingLabel(primaryMissing, formatLargeNumber(Math.round(primaryRevenue)));
    const outputItemCount =
        (profitData.baseOutputs?.length || 0) +
        (profitData.processingConversions && profitData.processingConversions.length > 0 ? 1 : 0);
    const primaryDropsSection = createCollapsibleSection(
        '',
        `Primary Outputs: ${primaryRevenueLabel}/hr (${outputItemCount} item${outputItemCount !== 1 ? 's' : ''})`,
        null,
        primaryDropsContent,
        false,
        1
    );

    // Bonus Drops subsections - split by type (bonus drops are base actions/hour)
    const bonusDrops = profitData.bonusRevenue?.bonusDrops || [];
    const essenceDrops = bonusDrops.filter((drop) => drop.type === 'essence');
    const rareFinds = bonusDrops.filter((drop) => drop.type === 'rare_find');

    // Essence Drops subsection
    let essenceSection = null;
    if (essenceDrops.length > 0) {
        const essenceContent = document.createElement('div');
        for (const drop of essenceDrops) {
            const { dropsPerHour, revenuePerHour } = getBonusDropPerHourTotals(drop, efficiencyMultiplier);
            const decimals = dropsPerHour < 1 ? 2 : 1;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${dropsPerHour.toFixed(decimals)}/hr (${dropRatePct}) → ${formatLargeNumber(Math.round(revenuePerHour))}/hr`;
            essenceContent.appendChild(line);
        }

        const essenceRevenue = essenceDrops.reduce(
            (sum, drop) => sum + getBonusDropPerHourTotals(drop, efficiencyMultiplier).revenuePerHour,
            0
        );
        const essenceRevenueLabel = formatMissingLabel(bonusMissing, formatLargeNumber(Math.round(essenceRevenue)));
        const essenceFindBonus = profitData.bonusRevenue?.essenceFindBonus || 0;
        essenceSection = createCollapsibleSection(
            '',
            `Essence Drops: ${essenceRevenueLabel}/hr (${essenceDrops.length} item${essenceDrops.length !== 1 ? 's' : ''}, ${essenceFindBonus.toFixed(2)}% essence find)`,
            null,
            essenceContent,
            false,
            1
        );
    }

    // Rare Finds subsection
    let rareFindSection = null;
    if (rareFinds.length > 0) {
        const rareFindContent = document.createElement('div');
        for (const drop of rareFinds) {
            const { dropsPerHour, revenuePerHour } = getBonusDropPerHourTotals(drop, efficiencyMultiplier);
            const decimals = dropsPerHour < 1 ? 2 : 1;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${dropsPerHour.toFixed(decimals)}/hr (${dropRatePct}) → ${formatLargeNumber(Math.round(revenuePerHour))}/hr`;
            rareFindContent.appendChild(line);
        }

        const rareFindRevenue = rareFinds.reduce(
            (sum, drop) => sum + getBonusDropPerHourTotals(drop, efficiencyMultiplier).revenuePerHour,
            0
        );
        const rareFindRevenueLabel = formatMissingLabel(bonusMissing, formatLargeNumber(Math.round(rareFindRevenue)));
        const rareFindSummary = formatRareFindBonusSummary(profitData.bonusRevenue);
        rareFindSection = createCollapsibleSection(
            '',
            `Rare Finds: ${rareFindRevenueLabel}/hr (${rareFinds.length} item${rareFinds.length !== 1 ? 's' : ''}, ${rareFindSummary})`,
            null,
            rareFindContent,
            false,
            1
        );
    }

    revenueDiv.appendChild(primaryDropsSection);
    if (essenceSection) {
        revenueDiv.appendChild(essenceSection);
    }
    if (rareFindSection) {
        revenueDiv.appendChild(rareFindSection);
    }

    // Costs Section
    const costsDiv = document.createElement('div');
    const costsLabel = formatMissingLabel(costsMissing, `${formatLargeNumber(costs)}/hr`);
    costsDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_LOSS}; margin-top: 12px; margin-bottom: 4px;">Costs: ${costsLabel}</div>`;

    // Drink Costs subsection
    const drinkCostsContent = document.createElement('div');
    if (profitData.drinkCosts && profitData.drinkCosts.length > 0) {
        for (const drink of profitData.drinkCosts) {
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(drink.missingPrice);
            line.textContent = `• ${drink.name}: ${drink.drinksPerHour.toFixed(2)}/hr @ ${formatWithSeparator(drink.priceEach)}${missingPriceNote} → ${formatLargeNumber(Math.round(drink.costPerHour))}/hr`;
            drinkCostsContent.appendChild(line);
        }
    }

    const drinkCount = profitData.drinkCosts?.length || 0;
    const drinkCostsLabel = drinkCostsMissing ? '-- ⚠' : formatLargeNumber(Math.round(profitData.drinkCostPerHour));
    const drinkCostsSection = createCollapsibleSection(
        '',
        `Drink Costs: ${drinkCostsLabel}/hr (${drinkCount} drink${drinkCount !== 1 ? 's' : ''})`,
        null,
        drinkCostsContent,
        false,
        1
    );

    costsDiv.appendChild(drinkCostsSection);

    // Market Tax subsection
    const marketTaxContent = document.createElement('div');
    const marketTaxLine = document.createElement('div');
    marketTaxLine.style.marginLeft = '8px';
    const marketTaxLabel = marketTaxMissing ? '-- ⚠' : `${formatLargeNumber(marketTax)}/hr`;
    marketTaxLine.textContent = marketTaxLineText(profitData, marketTaxLabel);
    marketTaxContent.appendChild(marketTaxLine);

    const marketTaxHeader = marketTaxMissing ? '-- ⚠' : `${formatLargeNumber(marketTax)}/hr`;
    const marketTaxSection = createCollapsibleSection(
        '',
        marketTaxSectionTitle(profitData, marketTaxHeader),
        null,
        marketTaxContent,
        false,
        1
    );

    costsDiv.appendChild(marketTaxSection);

    // Modifiers Section — collapsible, with each modifier as a nested collapsible
    const modifierSummaryParts = [];
    const modifierSubSections = [];

    // Helper: build a sub-collapsible for a modifier
    const makeModifierSection = (title, total, rows) => {
        const content = document.createElement('div');
        for (const row of rows) {
            const line = document.createElement('div');
            line.innerHTML = row;
            content.appendChild(line);
        }
        return createCollapsibleSection(null, `${title}: +${total}`, null, content, false, 1);
    };

    // Efficiency
    const effRows = [];
    if (profitData.details.levelEfficiency > 0) {
        effRows.push(`+${profitData.details.levelEfficiency.toFixed(2)}% Level advantage`);
    }
    if (profitData.details.houseEfficiency > 0) {
        effRows.push(`+${profitData.details.houseEfficiency.toFixed(2)}% House room`);
    }
    if (profitData.details.teaEfficiency > 0) {
        effRows.push(`+${profitData.details.teaEfficiency.toFixed(2)}% Tea`);
    }
    if ((profitData.details.equipmentEfficiencyItems || []).length > 0) {
        for (const item of profitData.details.equipmentEfficiencyItems) {
            const enh = item.enhancementLevel > 0 ? ` +${item.enhancementLevel}` : '';
            effRows.push(`+${item.value.toFixed(2)}% ${item.name}${enh}`);
        }
    } else if (profitData.details.equipmentEfficiency > 0) {
        effRows.push(`+${profitData.details.equipmentEfficiency.toFixed(2)}% Equipment`);
    }
    if (profitData.details.communityEfficiency > 0) {
        effRows.push(`+${profitData.details.communityEfficiency.toFixed(2)}% Community buff`);
    }
    if (profitData.details.achievementEfficiency > 0) {
        effRows.push(`+${profitData.details.achievementEfficiency.toFixed(2)}% Achievement`);
    }
    if (profitData.details.personalEfficiency > 0) {
        const icon = dataManager.isBuffBeingSimulated(gatheringActionType, '/buff_types/efficiency')
            ? scrollSpriteHtml('/buff_types/efficiency')
            : '';
        effRows.push(`${icon}+${profitData.details.personalEfficiency.toFixed(2)}% Scroll of Efficiency`);
    }
    if (effRows.length > 0) {
        modifierSummaryParts.push(`+${profitData.totalEfficiency.toFixed(2)}% eff`);
        modifierSubSections.push(
            makeModifierSection('Efficiency', `${profitData.totalEfficiency.toFixed(2)}%`, effRows)
        );
    }

    // Gathering Quantity
    if (profitData.gatheringQuantity > 0) {
        const gatherRows = [];
        if (profitData.details.communityBuffQuantity > 0) {
            gatherRows.push(`+${(profitData.details.communityBuffQuantity * 100).toFixed(2)}% Community buff`);
        }
        if (profitData.details.gatheringTeaBonus > 0) {
            gatherRows.push(`+${(profitData.details.gatheringTeaBonus * 100).toFixed(2)}% Tea`);
        }
        if (profitData.details.equipmentGathering > 0) {
            gatherRows.push(`+${(profitData.details.equipmentGathering * 100).toFixed(2)}% Equipment`);
        }
        if (profitData.details.achievementGathering > 0) {
            gatherRows.push(`+${(profitData.details.achievementGathering * 100).toFixed(2)}% Achievement`);
        }
        if (profitData.details.personalGathering > 0) {
            const icon = dataManager.isBuffBeingSimulated(gatheringActionType, '/buff_types/gathering')
                ? scrollSpriteHtml('/buff_types/gathering')
                : '';
            gatherRows.push(`${icon}+${(profitData.details.personalGathering * 100).toFixed(2)}% Scroll of Gathering`);
        }
        const gatherTotal = `${(profitData.gatheringQuantity * 100).toFixed(2)}%`;
        modifierSummaryParts.push(`+${(profitData.gatheringQuantity * 100).toFixed(2)}% gather`);
        modifierSubSections.push(makeModifierSection('Gathering Quantity', gatherTotal, gatherRows));
    }

    // Abundance (talisman Special line): a chance of three gathers in place of one, already in the figures above
    if (profitData.abundance > 0) {
        const abundanceTotal = `${(profitData.abundance * 100).toFixed(2)}%`;
        modifierSummaryParts.push(`+${abundanceTotal} abundance`);
        modifierSubSections.push(
            makeModifierSection('Abundance', abundanceTotal, [
                `${abundanceTotal} chance to gather three times (x${(1 + 2 * profitData.abundance).toFixed(2)} on average)`,
            ])
        );
    }

    // Rare Find
    const rareFindBonus = profitData.bonusRevenue?.rareFindBonus || 0;
    const rareFindBreakdown = profitData.bonusRevenue?.rareFindBreakdown || {};
    if (rareFindBonus > 0) {
        const rareRows = [];
        for (const item of rareFindBreakdown.equipmentItems || []) {
            const enh = item.enhancementLevel > 0 ? ` +${item.enhancementLevel}` : '';
            rareRows.push(`+${item.value.toFixed(2)}% ${item.name}${enh}`);
        }
        if (rareFindBreakdown.house > 0) {
            rareRows.push(`+${rareFindBreakdown.house.toFixed(2)}% House rooms`);
        }
        if (rareFindBreakdown.achievement > 0) {
            rareRows.push(`+${rareFindBreakdown.achievement.toFixed(2)}% Achievement`);
        }
        if (rareFindBreakdown.personal > 0) {
            const icon = dataManager.isBuffBeingSimulated(gatheringActionType, '/buff_types/rare_find')
                ? scrollSpriteHtml('/buff_types/rare_find')
                : '';
            rareRows.push(`${icon}+${rareFindBreakdown.personal.toFixed(2)}% Scroll of Rare Find`);
        }
        if (rareFindBreakdown.guild > 0) {
            rareRows.push(`+${rareFindBreakdown.guild.toFixed(2)}% Guild Shrine`);
        }
        modifierSummaryParts.push(`+${rareFindBonus.toFixed(2)}% rare`);
        modifierSubSections.push(makeModifierSection('Rare Find', `${rareFindBonus.toFixed(2)}%`, rareRows));
    }

    // Assemble Detailed Breakdown (WITHOUT net profit - that goes in top level)
    detailsContent.appendChild(revenueDiv);
    detailsContent.appendChild(costsDiv);

    if (modifierSubSections.length > 0) {
        const modifierContent = document.createElement('div');
        for (const sub of modifierSubSections) {
            modifierContent.appendChild(sub);
        }
        const modifiersSection = createCollapsibleSection(
            '⚙️',
            'Modifiers',
            modifierSummaryParts.join(' | '),
            modifierContent,
            false,
            0
        );
        detailsContent.appendChild(modifiersSection);
    }

    // Create "Detailed Breakdown" collapsible
    const topLevelContent = document.createElement('div');
    topLevelContent.innerHTML = `
        <div style="margin-bottom: 4px;">Actions: ${profitData.actionsPerHour.toFixed(2)}/hr | Efficiency: +${profitData.totalEfficiency.toFixed(2)}%</div>
    `;

    // Add Net Profit line at top level (always visible when Profitability is expanded)
    const profitColor = netMissing ? config.SCRIPT_COLOR_ALERT : profit >= 0 ? '#4ade80' : config.COLOR_LOSS; // green if positive, red if negative
    const netProfitLine = document.createElement('div');
    netProfitLine.style.cssText = `
        font-weight: 500;
        color: ${profitColor};
        margin-bottom: 8px;
    `;
    netProfitLine.textContent = netMissing
        ? 'Net Profit: -- ⚠'
        : `Net Profit: ${formatLargeNumber(profit)}/hr, ${formatLargeNumber(profitPerDay)}/day`;
    // How this forecast has fared against finished runs, when enough are measured
    if (!netMissing) appendCalibrationBadge(netProfitLine, gatheringActionType, { actionHrid });
    topLevelContent.appendChild(netProfitLine);
    if (profitData.excludeSellTax) topLevelContent.appendChild(buildSellTaxExcludedWarning());

    // Add pricing mode label
    const pricingMode = profitData.pricingMode || 'hybrid';
    const modeLabel = config.getPricingModeDisplayLabel(pricingMode);

    const modeDiv = document.createElement('div');
    modeDiv.style.cssText = `
        margin-bottom: 8px;
        color: #888;
        font-size: 0.85em;
    `;
    const gatheringSnapshotInfo =
        gatheringActionType && !picked
            ? (loadoutSnapshot() || bundledLoadoutSnapshot).getSnapshotInfoForSkill(gatheringActionType)
            : null;
    const gatheringLoadoutLabel = gatheringSnapshotInfo
        ? `${gatheringSnapshotInfo.name}${gatheringSnapshotInfo.isDefault ? ' (Default)' : ''}`
        : picked?.loadoutName || 'Equipped';
    const priceAge = getPriceAgeString();
    modeDiv.textContent = `Pricing Mode: ${modeLabel}  •  Loadout: ${gatheringLoadoutLabel}${priceAge ? `  •  ${priceAge}` : ''}`;
    topLevelContent.appendChild(modeDiv);

    const detailedBreakdownSection = createCollapsibleSection(
        '📊',
        'Per hour breakdown',
        null,
        detailsContent,
        false,
        0
    );

    topLevelContent.appendChild(detailedBreakdownSection);

    // Add per-action breakdown section
    const perActionBreakdown = buildGatheringPerActionBreakdown(profitData);
    topLevelContent.appendChild(perActionBreakdown);

    // Add X actions breakdown section (updates dynamically with input)
    // Remove listeners from previous renders first so they don't accumulate on the panel
    clearPanelInputListeners(panel);
    // The scroll chips live in their own row on the panel; a change to the selection redraws this section
    trackPanelInputListener(
        panel,
        watchForScrollChanges(topLevelContent, () => displayGatheringProfit(panel, actionHrid, dropTableSelector))
    );
    trackPanelInputListener(
        panel,
        watchPanelLoadout(
            panel,
            () => {
                if (topLevelContent.isConnected) displayGatheringProfit(panel, actionHrid, dropTableSelector);
            },
            picked?.loadoutId ?? null
        )
    );
    const inputField = findActionInput(panel);
    if (inputField) {
        const inputValue = parseInt(inputField.value) || 0;

        // Add initial X actions breakdown if input has value
        if (inputValue > 0) {
            const actionsBreakdown = buildGatheringActionsBreakdown(profitData, inputValue);
            topLevelContent.appendChild(actionsBreakdown);
        }

        // Set up input listener to update X actions breakdown dynamically
        const breakdownCleanup = attachInputListeners(panel, inputField, (typed) => {
            // parseInt, as the game reads this box: "10k" starts 10 actions
            const newValue = parseInt(typed) || 0;
            // Remove existing X actions breakdown
            const existingBreakdown = topLevelContent.querySelector('.mwi-actions-breakdown');
            if (existingBreakdown) {
                existingBreakdown.remove();
            }

            // Add new X actions breakdown if value > 0
            if (newValue > 0) {
                const actionsBreakdown = buildGatheringActionsBreakdown(profitData, newValue);
                topLevelContent.appendChild(actionsBreakdown);
            }
        });
        trackPanelInputListener(panel, breakdownCleanup);
    }

    // Create main profit section
    const profitSection = createCollapsibleSection('💰', 'Profitability', summary, topLevelContent, false, 0);
    profitSection.id = 'mwi-foraging-profit';
    profitSection.setAttribute('data-mwi-profit-display', 'true');
    profitSection.dataset.mwiActionHrid = actionHrid;
    profitSection.dataset.mwiActionType = 'gathering';

    // Get the summary div to update it dynamically
    const profitSummaryDiv = profitSection.querySelector('.mwi-section-header + div');
    noteSimulatedScrolls(profitSection, gatheringActionType);

    // Set up listener to update summary with total profit when input changes
    if (profitSummaryDiv) {
        const baseSummary = formatMissingLabel(
            netMissing,
            `${formatLargeNumber(profit)}/hr, ${formatLargeNumber(profitPerDay)}/day${sellTaxSummaryMark(profitData)}`
        );

        const gatheringTotalsForCount = (actionsCount) =>
            calculateGatheringActionTotalsFromBase({
                actionsCount,
                actionsPerHour: profitData.actionsPerHour,
                baseOutputs: profitData.baseOutputs,
                bonusDrops: profitData.bonusRevenue?.bonusDrops || [],
                processingRevenueBonusPerAction: profitData.processingRevenueBonusPerAction,
                processingConversions: profitData.processingConversions,
                gourmetRevenueBonusPerAction: profitData.gourmetRevenueBonusPerAction,
                drinkCostPerHour: profitData.drinkCostPerHour,
                efficiencyMultiplier: profitData.efficiencyMultiplier || 1,
                excludeSellTax: profitData.excludeSellTax,
            });

        if (inputField) {
            const updateSummary = (newValue) => {
                if (netMissing) {
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: -- ⚠`;
                    return;
                }
                const inputValue = inputField.value;

                // An empty box is "nothing entered yet", not "zero requested" — the literal
                // digit '0' still falls through to the genuine-zero branch below.
                if (inputValue.trim() === '') {
                    profitSummaryDiv.textContent = baseSummary;
                } else if (inputValue === '∞') {
                    const text = buildUnlimitedProfitText(actionHrid, gatheringTotalsForCount, actionContext);
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: ${text}`;
                } else if (newValue > 0) {
                    const totals = gatheringTotalsForCount(newValue);
                    const totalProfit = Math.round(totals.totalProfit);
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: ${formatLargeNumber(totalProfit)}`;
                } else {
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: 0`;
                }
            };

            // Update summary initially
            const initialValue = parseInt(inputField.value) || 0;
            updateSummary(initialValue);

            // Attach listener for future changes
            trackPanelInputListener(
                panel,
                attachInputListeners(panel, inputField, (typed) => updateSummary(parseInt(typed) || 0))
            );
        } else if (netMissing) {
            profitSummaryDiv.textContent = `${baseSummary} | Total profit: -- ⚠`;
        } else {
            // The Current Action tab: no Repeat box to read, but the action actually running
            // (Stop button, not a configure form) still has a real answer when its own queue
            // entry names one — see formatRunningActionProfitText's doc header.
            const text = formatRunningActionProfitText({ actionHrid }, gatheringTotalsForCount);
            profitSummaryDiv.textContent = text !== null ? `${baseSummary} | Total profit: ${text}` : baseSummary;
        }
    }

    // Find insertion point - look for existing collapsible sections or drop table
    let insertionPoint = panel.querySelector('.mwi-collapsible-section');
    if (insertionPoint) {
        // Insert after last collapsible section
        // The scroll chips row sits inside this run (under Level Progress), so the profit section
        // goes after it and the row stays above the section it belongs with
        while (
            insertionPoint.nextElementSibling &&
            (insertionPoint.nextElementSibling.className === 'mwi-collapsible-section' ||
                insertionPoint.nextElementSibling.classList.contains(SCROLL_CHIPS_CLASS))
        ) {
            insertionPoint = insertionPoint.nextElementSibling;
        }
        insertionPoint.insertAdjacentElement('afterend', profitSection);
    } else {
        // Fallback: insert after drop table
        const dropTableElement = panel.querySelector(dropTableSelector);
        if (dropTableElement) {
            dropTableElement.parentNode.insertBefore(profitSection, dropTableElement.nextSibling);
        } else {
            panel.appendChild(profitSection);
        }
    }

    // Restore any sections the user had previously opened
    if (openSectionTitles.size > 0) {
        profitSection.querySelectorAll('.mwi-section-header').forEach((header) => {
            const label = header.querySelector('span:last-child');
            const title = label?.textContent.trim();
            if (label && openSectionTitles.has(title)) {
                header.click();
            }
        });
    }
}

/**
 * Display production profit calculation in panel
 * @param {HTMLElement} panel - Action panel element
 * @param {string} actionHrid - Action HRID
 * @param {string} dropTableSelector - CSS selector for drop table element
 */
export async function displayProductionProfit(panel, actionHrid, dropTableSelector) {
    // Check global hide setting
    if (!config.getSetting('actionPanel_showProfitDetail')) {
        return;
    }

    // Arm scroll simulation before calculation
    const productionActionType = dataManager.getActionDetails(actionHrid)?.type;
    dataManager.setScrollSimulation(productionActionType, getChosenScrolls(productionActionType));

    // finally guarantees the simulation is cleared on every exit path (early returns, exceptions),
    // so phantom scroll buffs never leak into later calculations
    try {
        await renderProductionProfit(panel, actionHrid, dropTableSelector, productionActionType);
    } finally {
        dataManager.clearScrollSimulation(productionActionType);
    }
}

async function renderProductionProfit(panel, actionHrid, dropTableSelector, productionActionType) {
    // Calculate profit
    // The loadout picked in the panel; with none to read, the calculator takes the skill's own default
    const picked = pickedPanelContext(panel, productionActionType);
    const actionContext = picked?.context ?? null;
    const profitData = await calculateProductionProfit(actionHrid, {
        upgradeItemLevel: queuedUpgradeLevel(actionHrid),
        actionContext,
    });
    if (showsAnotherAction(panel, actionHrid)) return;
    if (!profitData) {
        console.error('❌ Production profit calculation failed for:', actionHrid);
        return;
    }

    // Validate required fields
    const requiredFields = [
        'profitPerHour',
        'profitPerDay',
        'itemsPerHour',
        'priceAfterTax',
        'gourmetBonusItems',
        'materialCostPerHour',
        'totalTeaCostPerHour',
        'actionsPerHour',
        'totalEfficiency',
        'levelEfficiency',
        'houseEfficiency',
        'teaEfficiency',
        'equipmentEfficiency',
        'artisanBonus',
        'gourmetBonus',
        'materialCosts',
        'teaCosts',
    ];

    const missingFields = requiredFields.filter((field) => profitData[field] === undefined);
    if (missingFields.length > 0) {
        console.error('❌ Production profit data missing required fields:', missingFields, 'for action:', actionHrid);
        console.error('Received profitData:', profitData);
        return;
    }

    // Check if we already added profit display
    const existingProfit = panel.querySelector('#mwi-production-profit');
    const openSectionTitles = new Set();
    if (existingProfit) {
        existingProfit.querySelectorAll('.mwi-section-header').forEach((header) => {
            const content = header.parentElement.querySelector('.mwi-section-content');
            if (content?.style.display === 'block') {
                const label = header.querySelector('span:last-child');
                if (label) openSectionTitles.add(label.textContent.trim());
            }
        });
        existingProfit.remove();
    }

    // Create top-level summary (bonus revenue now included in profitPerHour)
    const profit = Math.round(profitData.profitPerHour);
    const profitPerDay = Math.round(profitData.profitPerDay);
    const outputMissing = profitData.outputPriceMissing || false;
    const outputEstimated = profitData.outputPriceEstimated || false;
    const bonusMissing = profitData.bonusRevenue?.hasMissingPrices || false;
    const materialMissing = profitData.materialCosts?.some((material) => material.missingPrice) || false;
    const teaMissing = profitData.teaCosts?.some((tea) => tea.missingPrice) || false;
    const revenueMissing = (outputMissing && !outputEstimated) || bonusMissing;

    // Skip profit display entirely for untradable items (e.g. tailoring back slot items).
    // Action Speed & Time and Level Progress already cover these.
    const outputItemDetails = dataManager.getItemDetails(profitData.itemHrid);
    if (outputItemDetails && !outputItemDetails.isTradable) {
        return;
    }

    const revenueEstimated = outputEstimated && !revenueMissing;
    const costsMissing = materialMissing || teaMissing || revenueMissing;
    const costsEstimated = revenueEstimated && !costsMissing;
    const marketTaxMissing = revenueMissing;
    const marketTaxEstimated = revenueEstimated && !marketTaxMissing;
    const netMissing = profitData.hasMissingPrices;
    const netEstimated = (revenueEstimated || costsEstimated) && !netMissing;
    const bonusDrops = profitData.bonusRevenue?.bonusDrops || [];
    const bonusRevenueTotal = profitData.bonusRevenue?.totalBonusRevenue || 0;
    const efficiencyMultiplier = profitData.efficiencyMultiplier || 1;
    // Use outputPrice (pre-tax) for revenue display
    const revenue = Math.round(
        profitData.itemsPerHour * profitData.outputPrice +
            profitData.gourmetBonusItems * profitData.outputPrice +
            bonusRevenueTotal * efficiencyMultiplier
    );
    // Calculate market tax
    const netContainerRevenue = (profitData.bonusRevenue?.taxExemptBonusRevenue || 0) * efficiencyMultiplier;
    const marketTax = Math.round(displayMarketTaxPerHour(profitData, revenue - netContainerRevenue));
    const costs = Math.round(profitData.materialCostPerHour + profitData.totalTeaCostPerHour + marketTax);
    // No "| Total profit: 0" here: see the matching comment in renderGatheringProfit above.
    const summary = netMissing
        ? '-- ⚠'
        : `${formatLargeNumber(profit)}/hr, ${formatLargeNumber(profitPerDay)}/day${sellTaxSummaryMark(profitData)}`;

    const detailsContent = document.createElement('div');

    // Revenue Section
    const revenueDiv = document.createElement('div');
    const revenueLabel = revenueMissing
        ? '-- ⚠'
        : revenueEstimated
          ? `${formatLargeNumber(revenue)}/hr ⚠`
          : `${formatLargeNumber(revenue)}/hr`;
    revenueDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_PROFIT}; margin-bottom: 4px;">Revenue: ${revenueLabel}</div>`;

    // Primary Outputs subsection
    const primaryOutputContent = document.createElement('div');
    const baseOutputLine = document.createElement('div');
    baseOutputLine.style.marginLeft = '8px';
    const baseOutputMissingNote = getMissingPriceIndicator(
        profitData.outputPriceMissing || profitData.outputPriceEstimated
    );
    const baseOutputOverrideNote =
        getOverrideIndicatorHtml(isPriceOverridden(profitData.itemHrid, 0, 'sell')) +
        getEstimatedIndicatorHtml(isPriceEstimated(profitData.itemHrid, { context: 'profit', side: 'sell' }));
    baseOutputLine.innerHTML = `• ${profitData.itemName} (Base): ${profitData.itemsPerHour.toFixed(2)}/hr @ ${formatWithSeparator(Math.round(profitData.outputPrice))}${baseOutputMissingNote}${baseOutputOverrideNote} each → ${formatLargeNumber(Math.round(profitData.itemsPerHour * profitData.outputPrice))}/hr`;
    primaryOutputContent.appendChild(baseOutputLine);

    if (profitData.gourmetBonusItems > 0) {
        const gourmetLine = document.createElement('div');
        gourmetLine.style.marginLeft = '8px';
        gourmetLine.innerHTML = `• ${profitData.itemName} (Gourmet +${formatPercentage(profitData.gourmetBonus, 1)}): ${profitData.gourmetBonusItems.toFixed(2)}/hr @ ${formatWithSeparator(Math.round(profitData.outputPrice))}${baseOutputMissingNote}${baseOutputOverrideNote} each → ${formatLargeNumber(Math.round(profitData.gourmetBonusItems * profitData.outputPrice))}/hr`;
        primaryOutputContent.appendChild(gourmetLine);
    }

    const baseRevenue = profitData.itemsPerHour * profitData.outputPrice;
    const gourmetRevenue = profitData.gourmetBonusItems * profitData.outputPrice;
    const primaryRevenue = baseRevenue + gourmetRevenue;
    const primaryRevenueLabel = outputMissing ? '-- ⚠' : formatLargeNumber(Math.round(primaryRevenue));
    const gourmetLabel =
        profitData.gourmetBonus > 0 ? ` (${formatPercentage(profitData.gourmetBonus, 1)} gourmet)` : '';
    const primaryOutputSection = createCollapsibleSection(
        '',
        `Primary Outputs: ${primaryRevenueLabel}/hr${gourmetLabel}`,
        null,
        primaryOutputContent,
        false,
        1
    );

    revenueDiv.appendChild(primaryOutputSection);

    // Bonus Drops subsections - split by type
    const essenceDrops = bonusDrops.filter((drop) => drop.type === 'essence');
    const rareFinds = bonusDrops.filter((drop) => drop.type === 'rare_find');

    // Essence Drops subsection
    let essenceSection = null;
    if (essenceDrops.length > 0) {
        const essenceContent = document.createElement('div');
        for (const drop of essenceDrops) {
            const { dropsPerHour, revenuePerHour } = getBonusDropPerHourTotals(drop, efficiencyMultiplier);
            const decimals = dropsPerHour < 1 ? 2 : 1;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${dropsPerHour.toFixed(decimals)}/hr (${dropRatePct}) → ${formatLargeNumber(Math.round(revenuePerHour))}/hr`;
            essenceContent.appendChild(line);
        }

        const essenceRevenue = essenceDrops.reduce(
            (sum, drop) => sum + getBonusDropPerHourTotals(drop, efficiencyMultiplier).revenuePerHour,
            0
        );
        const essenceRevenueLabel = bonusMissing ? '-- ⚠' : formatLargeNumber(Math.round(essenceRevenue));
        const essenceFindBonus = profitData.bonusRevenue?.essenceFindBonus || 0;
        essenceSection = createCollapsibleSection(
            '',
            `Essence Drops: ${essenceRevenueLabel}/hr (${essenceDrops.length} item${essenceDrops.length !== 1 ? 's' : ''}, ${essenceFindBonus.toFixed(2)}% essence find)`,
            null,
            essenceContent,
            false,
            1
        );
    }

    // Rare Finds subsection
    let rareFindSection = null;
    if (rareFinds.length > 0) {
        const rareFindContent = document.createElement('div');
        for (const drop of rareFinds) {
            const { dropsPerHour, revenuePerHour } = getBonusDropPerHourTotals(drop, efficiencyMultiplier);
            const decimals = dropsPerHour < 1 ? 2 : 1;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${dropsPerHour.toFixed(decimals)}/hr (${dropRatePct}) → ${formatLargeNumber(Math.round(revenuePerHour))}/hr`;
            rareFindContent.appendChild(line);
        }

        const rareFindRevenue = rareFinds.reduce(
            (sum, drop) => sum + getBonusDropPerHourTotals(drop, efficiencyMultiplier).revenuePerHour,
            0
        );
        const rareFindRevenueLabel = bonusMissing ? '-- ⚠' : formatLargeNumber(Math.round(rareFindRevenue));
        const rareFindSummary = formatRareFindBonusSummary(profitData.bonusRevenue);
        rareFindSection = createCollapsibleSection(
            '',
            `Rare Finds: ${rareFindRevenueLabel}/hr (${rareFinds.length} item${rareFinds.length !== 1 ? 's' : ''}, ${rareFindSummary})`,
            null,
            rareFindContent,
            false,
            1
        );
    }

    if (essenceSection) {
        revenueDiv.appendChild(essenceSection);
    }
    if (rareFindSection) {
        revenueDiv.appendChild(rareFindSection);
    }

    // Costs Section
    const costsDiv = document.createElement('div');
    const costsLabel = costsMissing
        ? '-- ⚠'
        : costsEstimated
          ? `${formatLargeNumber(costs)}/hr ⚠`
          : `${formatLargeNumber(costs)}/hr`;
    costsDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_LOSS}; margin-top: 12px; margin-bottom: 4px;">Costs: ${costsLabel}</div>`;

    // Material Costs subsection
    const materialCostsContent = document.createElement('div');
    if (profitData.materialCosts && profitData.materialCosts.length > 0) {
        for (const material of profitData.materialCosts) {
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            // Material structure: { itemName, amount, askPrice, totalCost, baseAmount }
            const amountPerAction = material.amount || 0;
            const efficiencyMultiplier = profitData.efficiencyMultiplier;
            const amountPerHour = amountPerAction * profitData.actionsPerHour * efficiencyMultiplier;

            // Build material line with embedded Artisan information
            let materialText = `• ${material.itemName}: ${amountPerHour.toFixed(2)}/hr`;

            // Add Artisan reduction info if present (only show if actually reduced)
            if (profitData.artisanBonus > 0 && material.baseAmount && material.amount !== material.baseAmount) {
                const baseAmountPerHour = material.baseAmount * profitData.actionsPerHour * efficiencyMultiplier;
                materialText += ` (${baseAmountPerHour.toFixed(2)} base -${formatPercentage(profitData.artisanBonus, 1)} 🍵)`;
            }

            const missingPriceNote = getMissingPriceIndicator(material.missingPrice);
            const overrideNote =
                getOverrideIndicatorHtml(material.customPrice) + getEstimatedIndicatorHtml(material.estimatedPrice);
            materialText += ` @ ${formatWithSeparator(Math.round(material.askPrice))}${missingPriceNote}${overrideNote} → ${formatLargeNumber(Math.round(material.totalCost * profitData.actionsPerHour * efficiencyMultiplier))}/hr`;

            line.innerHTML = materialText;
            materialCostsContent.appendChild(line);
        }
    }

    const materialCostsLabel = formatMissingLabel(
        materialMissing,
        formatLargeNumber(Math.round(profitData.materialCostPerHour))
    );
    const materialCostsSection = createCollapsibleSection(
        '',
        `Material Costs: ${materialCostsLabel}/hr (${profitData.materialCosts?.length || 0} material${profitData.materialCosts?.length !== 1 ? 's' : ''})`,
        null,
        materialCostsContent,
        false,
        1
    );

    // Tea Costs subsection
    const teaCostsContent = document.createElement('div');
    if (profitData.teaCosts && profitData.teaCosts.length > 0) {
        for (const tea of profitData.teaCosts) {
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            // Tea structure: { itemHrid, itemName, pricePerDrink, drinksPerHour, totalCost }
            const missingPriceNote = getMissingPriceIndicator(tea.missingPrice);
            const overrideNote =
                getOverrideIndicatorHtml(isPriceOverridden(tea.itemHrid, 0, 'buy')) +
                getEstimatedIndicatorHtml(isPriceEstimated(tea.itemHrid, { context: 'profit', side: 'buy' }));
            line.innerHTML = `• ${tea.itemName}: ${tea.drinksPerHour.toFixed(2)}/hr @ ${formatWithSeparator(Math.round(tea.pricePerDrink))}${missingPriceNote}${overrideNote} → ${formatLargeNumber(Math.round(tea.totalCost))}/hr`;
            teaCostsContent.appendChild(line);
        }
    }

    const teaCount = profitData.teaCosts?.length || 0;
    const teaCostsLabel = formatMissingLabel(teaMissing, formatLargeNumber(Math.round(profitData.totalTeaCostPerHour)));
    const teaCostsSection = createCollapsibleSection(
        '',
        `Drink Costs: ${teaCostsLabel}/hr (${teaCount} drink${teaCount !== 1 ? 's' : ''})`,
        null,
        teaCostsContent,
        false,
        1
    );

    costsDiv.appendChild(materialCostsSection);
    costsDiv.appendChild(teaCostsSection);

    // Market Tax subsection
    const marketTaxContent = document.createElement('div');
    const marketTaxLine = document.createElement('div');
    marketTaxLine.style.marginLeft = '8px';
    const marketTaxLabel = marketTaxMissing
        ? '-- ⚠'
        : marketTaxEstimated
          ? `${formatLargeNumber(marketTax)}/hr ⚠`
          : `${formatLargeNumber(marketTax)}/hr`;
    marketTaxLine.textContent = marketTaxLineText(profitData, marketTaxLabel);
    marketTaxContent.appendChild(marketTaxLine);

    const marketTaxHeader = marketTaxLabel;
    const marketTaxSection = createCollapsibleSection(
        '',
        marketTaxSectionTitle(profitData, marketTaxHeader),
        null,
        marketTaxContent,
        false,
        1
    );

    costsDiv.appendChild(marketTaxSection);

    // Modifiers Section — collapsible, with each modifier as a nested collapsible
    const modifierSummaryParts = [];
    const modifierSubSections = [];

    // Helper reused from gathering section (defined per-function scope)
    const makeModifierSectionProd = (title, total, rows) => {
        const content = document.createElement('div');
        for (const row of rows) {
            const line = document.createElement('div');
            line.innerHTML = row;
            content.appendChild(line);
        }
        return createCollapsibleSection(null, `${title}: +${total}`, null, content, false, 1);
    };

    // Efficiency
    const effRows = [];
    if (profitData.levelEfficiency > 0) {
        effRows.push(`+${profitData.levelEfficiency.toFixed(2)}% Level advantage`);
    }
    if (profitData.houseEfficiency > 0) {
        effRows.push(`+${profitData.houseEfficiency.toFixed(2)}% House room`);
    }
    if (profitData.teaEfficiency > 0) {
        effRows.push(`+${profitData.teaEfficiency.toFixed(2)}% Tea`);
    }
    if ((profitData.equipmentEfficiencyItems || []).length > 0) {
        for (const item of profitData.equipmentEfficiencyItems) {
            const enh = item.enhancementLevel > 0 ? ` +${item.enhancementLevel}` : '';
            effRows.push(`+${item.value.toFixed(2)}% ${item.name}${enh}`);
        }
    } else if (profitData.equipmentEfficiency > 0) {
        effRows.push(`+${profitData.equipmentEfficiency.toFixed(2)}% Equipment`);
    }
    if (profitData.communityEfficiency > 0) {
        effRows.push(`+${profitData.communityEfficiency.toFixed(2)}% Community buff`);
    }
    if (profitData.achievementEfficiency > 0) {
        effRows.push(`+${profitData.achievementEfficiency.toFixed(2)}% Achievement`);
    }
    if (profitData.personalEfficiency > 0) {
        const simSprite = dataManager.isBuffBeingSimulated(productionActionType, '/buff_types/efficiency')
            ? scrollSpriteHtml('/buff_types/efficiency')
            : '';
        effRows.push(`${simSprite}+${profitData.personalEfficiency.toFixed(2)}% Scroll of Efficiency`);
    }
    if (effRows.length > 0) {
        modifierSummaryParts.push(`+${profitData.totalEfficiency.toFixed(2)}% eff`);
        modifierSubSections.push(
            makeModifierSectionProd('Efficiency', `${profitData.totalEfficiency.toFixed(2)}%`, effRows)
        );
    }

    // Rare Find
    const productionRareFindBonus = profitData.bonusRevenue?.rareFindBonus || 0;
    const productionRareFindBreakdown = profitData.bonusRevenue?.rareFindBreakdown || {};
    if (productionRareFindBonus > 0) {
        const rareRows = [];
        for (const item of productionRareFindBreakdown.equipmentItems || []) {
            const enh = item.enhancementLevel > 0 ? ` +${item.enhancementLevel}` : '';
            rareRows.push(`+${item.value.toFixed(2)}% ${item.name}${enh}`);
        }
        if (productionRareFindBreakdown.house > 0) {
            rareRows.push(`+${productionRareFindBreakdown.house.toFixed(2)}% House rooms`);
        }
        if (productionRareFindBreakdown.achievement > 0) {
            rareRows.push(`+${productionRareFindBreakdown.achievement.toFixed(2)}% Achievement`);
        }
        if (productionRareFindBreakdown.personal > 0) {
            const simSprite = dataManager.isBuffBeingSimulated(productionActionType, '/buff_types/rare_find')
                ? scrollSpriteHtml('/buff_types/rare_find')
                : '';
            rareRows.push(`${simSprite}+${productionRareFindBreakdown.personal.toFixed(2)}% Scroll of Rare Find`);
        }
        modifierSummaryParts.push(`+${productionRareFindBonus.toFixed(2)}% rare`);
        modifierSubSections.push(
            makeModifierSectionProd('Rare Find', `${productionRareFindBonus.toFixed(2)}%`, rareRows)
        );
    }

    // Artisan Bonus (no sub-breakdown needed — single source)
    if (profitData.artisanBonus > 0) {
        const artisanContent = document.createElement('div');
        artisanContent.textContent = `-${formatPercentage(profitData.artisanBonus, 1)} material requirement from Artisan Tea`;
        modifierSummaryParts.push(`-${formatPercentage(profitData.artisanBonus, 1)} artisan`);
        modifierSubSections.push(
            createCollapsibleSection(
                null,
                `Artisan: -${formatPercentage(profitData.artisanBonus, 1)}`,
                null,
                artisanContent,
                false,
                1
            )
        );
    }

    // Gourmet Bonus (no sub-breakdown needed — single source)
    if (profitData.gourmetBonus > 0) {
        const gourmetContent = document.createElement('div');
        gourmetContent.textContent = `+${formatPercentage(profitData.gourmetBonus, 1)} bonus items from Gourmet Tea`;
        modifierSummaryParts.push(`+${formatPercentage(profitData.gourmetBonus, 1)} gourmet`);
        modifierSubSections.push(
            createCollapsibleSection(
                null,
                `Gourmet: +${formatPercentage(profitData.gourmetBonus, 1)}`,
                null,
                gourmetContent,
                false,
                1
            )
        );
    }

    // Assemble Detailed Breakdown (WITHOUT net profit - that goes in top level)
    detailsContent.appendChild(revenueDiv);
    appendProsperityLine(detailsContent, profitData, `${formatLargeNumber(profitData.prosperityCoinsPerHour || 0)}/hr`);
    detailsContent.appendChild(costsDiv);

    if (modifierSubSections.length > 0) {
        const modifierContent = document.createElement('div');
        for (const sub of modifierSubSections) {
            modifierContent.appendChild(sub);
        }
        const modifiersSection = createCollapsibleSection(
            '⚙️',
            'Modifiers',
            modifierSummaryParts.join(' | '),
            modifierContent,
            false,
            0
        );
        detailsContent.appendChild(modifiersSection);
    }

    // Create "Detailed Breakdown" collapsible
    const topLevelContent = document.createElement('div');
    const effectiveActionsPerHour = profitData.actionsPerHour * profitData.efficiencyMultiplier;
    topLevelContent.innerHTML = `
        <div style="margin-bottom: 4px;">Actions: ${effectiveActionsPerHour.toFixed(2)}/hr</div>
    `;

    // Add Net Profit line at top level (always visible when Profitability is expanded)
    const profitColor = netMissing ? config.SCRIPT_COLOR_ALERT : profit >= 0 ? '#4ade80' : config.COLOR_LOSS; // green if positive, red if negative
    const netProfitLine = document.createElement('div');
    netProfitLine.style.cssText = `
        font-weight: 500;
        color: ${profitColor};
        margin-bottom: 8px;
    `;
    netProfitLine.textContent = netMissing
        ? 'Net Profit: -- ⚠'
        : netEstimated
          ? `Net Profit: ${formatLargeNumber(profit)}/hr ⚠, ${formatLargeNumber(profitPerDay)}/day ⚠`
          : `Net Profit: ${formatLargeNumber(profit)}/hr, ${formatLargeNumber(profitPerDay)}/day`;
    if (!netMissing) appendCalibrationBadge(netProfitLine, productionActionType, { actionHrid });
    topLevelContent.appendChild(netProfitLine);
    if (profitData.excludeSellTax) topLevelContent.appendChild(buildSellTaxExcludedWarning());

    // Add pricing mode label
    const pricingMode = profitData.pricingMode || 'hybrid';
    const modeLabel = config.getPricingModeDisplayLabel(pricingMode);

    const modeDiv = document.createElement('div');
    modeDiv.style.cssText = `
        margin-bottom: 8px;
        color: #888;
        font-size: 0.85em;
    `;
    const productionSnapshotInfo =
        productionActionType && !picked
            ? (loadoutSnapshot() || bundledLoadoutSnapshot).getSnapshotInfoForSkill(productionActionType)
            : null;
    const productionLoadoutLabel = productionSnapshotInfo
        ? `${productionSnapshotInfo.name}${productionSnapshotInfo.isDefault ? ' (Default)' : ''}`
        : picked?.loadoutName || 'Equipped';
    const priceAge = getPriceAgeString();
    modeDiv.textContent = `Pricing Mode: ${modeLabel}  •  Loadout: ${productionLoadoutLabel}${priceAge ? `  •  ${priceAge}` : ''}`;
    topLevelContent.appendChild(modeDiv);

    const detailedBreakdownSection = createCollapsibleSection(
        '📊',
        'Per hour breakdown',
        null,
        detailsContent,
        false,
        0
    );

    topLevelContent.appendChild(detailedBreakdownSection);

    // Add per-action breakdown section
    const perActionBreakdown = buildProductionPerActionBreakdown(profitData);
    topLevelContent.appendChild(perActionBreakdown);

    // Add X actions breakdown section (updates dynamically with input)
    // Remove listeners from previous renders first so they don't accumulate on the panel
    clearPanelInputListeners(panel);
    // The scroll chips live in their own row on the panel; a change to the selection redraws this section
    trackPanelInputListener(
        panel,
        watchForScrollChanges(topLevelContent, () => displayProductionProfit(panel, actionHrid, dropTableSelector))
    );
    trackPanelInputListener(
        panel,
        watchPanelLoadout(
            panel,
            () => {
                if (topLevelContent.isConnected) displayProductionProfit(panel, actionHrid, dropTableSelector);
            },
            picked?.loadoutId ?? null
        )
    );
    const inputField = findActionInput(panel);
    if (inputField) {
        const inputValue = parseInt(inputField.value) || 0;

        // Add initial X actions breakdown if input has value
        if (inputValue > 0) {
            const actionsBreakdown = buildProductionActionsBreakdown(profitData, inputValue);
            topLevelContent.appendChild(actionsBreakdown);
        }

        // Set up input listener to update X actions breakdown dynamically
        const breakdownCleanup = attachInputListeners(panel, inputField, (typed) => {
            // parseInt, as the game reads this box: "10k" starts 10 actions
            const newValue = parseInt(typed) || 0;
            // Remove existing X actions breakdown
            const existingBreakdown = topLevelContent.querySelector('.mwi-actions-breakdown');
            if (existingBreakdown) {
                existingBreakdown.remove();
            }

            // Add new X actions breakdown if value > 0
            if (newValue > 0) {
                const actionsBreakdown = buildProductionActionsBreakdown(profitData, newValue);
                topLevelContent.appendChild(actionsBreakdown);
            }
        });
        trackPanelInputListener(panel, breakdownCleanup);
    }

    // Create main profit section
    const profitSection = createCollapsibleSection('💰', 'Profitability', summary, topLevelContent, false, 0);
    profitSection.id = 'mwi-production-profit';
    profitSection.setAttribute('data-mwi-profit-display', 'true');
    profitSection.dataset.mwiActionHrid = actionHrid;
    profitSection.dataset.mwiActionType = 'production';
    const profitSummaryDiv = profitSection.querySelector('.mwi-section-header + div');
    noteSimulatedScrolls(profitSection, productionActionType);

    // Set up listener to update summary with total profit when input changes
    if (profitSummaryDiv) {
        const baseSummary = formatMissingLabel(
            netMissing,
            `${formatLargeNumber(profit)}/hr, ${formatLargeNumber(profitPerDay)}/day${sellTaxSummaryMark(profitData)}`
        );

        const productionTotalsForCount = (actionsCount) =>
            calculateProductionActionTotalsFromBase({
                actionsCount,
                actionsPerHour: profitData.actionsPerHour,
                outputAmount: profitData.outputAmount || 1,
                outputPrice: profitData.outputPrice,
                priceAfterTax: profitData.priceAfterTax,
                gourmetBonus: profitData.gourmetBonus || 0,
                bonusDrops: profitData.bonusRevenue?.bonusDrops || [],
                materialCosts: profitData.materialCosts,
                totalTeaCostPerHour: profitData.totalTeaCostPerHour,
                efficiencyMultiplier: profitData.efficiencyMultiplier || 1,
                excludeSellTax: profitData.excludeSellTax,
                prosperityCoinsPerAction: profitData.prosperityCoinsPerAction || 0,
            });

        if (inputField) {
            const updateSummary = (newValue) => {
                if (netMissing) {
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: -- ⚠`;
                    return;
                }
                const inputValue = inputField.value;

                // An empty box is "nothing entered yet", not "zero requested" — the literal
                // digit '0' still falls through to the genuine-zero branch below.
                if (inputValue.trim() === '') {
                    profitSummaryDiv.textContent = baseSummary;
                } else if (inputValue === '∞') {
                    const text = buildUnlimitedProfitText(actionHrid, productionTotalsForCount, actionContext);
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: ${text}`;
                } else if (newValue > 0) {
                    const totals = productionTotalsForCount(newValue);
                    const totalProfit = Math.round(totals.totalProfit);
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: ${formatLargeNumber(totalProfit)}`;
                } else {
                    profitSummaryDiv.textContent = `${baseSummary} | Total profit: 0`;
                }
            };

            // Update summary initially
            const initialValue = parseInt(inputField.value) || 0;
            updateSummary(initialValue);

            // Attach listener for future changes
            trackPanelInputListener(
                panel,
                attachInputListeners(panel, inputField, (typed) => updateSummary(parseInt(typed) || 0))
            );
        } else if (netMissing) {
            profitSummaryDiv.textContent = `${baseSummary} | Total profit: -- ⚠`;
        } else {
            // The Current Action tab: no Repeat box to read, but the action actually running
            // (Stop button, not a configure form) still has a real answer when its own queue
            // entry names one — see formatRunningActionProfitText's doc header.
            const text = formatRunningActionProfitText({ actionHrid }, productionTotalsForCount);
            profitSummaryDiv.textContent = text !== null ? `${baseSummary} | Total profit: ${text}` : baseSummary;
        }
    }

    // Find insertion point - look for existing collapsible sections or drop table
    let insertionPoint = panel.querySelector('.mwi-collapsible-section');
    if (insertionPoint) {
        // Insert after last collapsible section
        // The scroll chips row sits inside this run (under Level Progress), so the profit section
        // goes after it and the row stays above the section it belongs with
        while (
            insertionPoint.nextElementSibling &&
            (insertionPoint.nextElementSibling.className === 'mwi-collapsible-section' ||
                insertionPoint.nextElementSibling.classList.contains(SCROLL_CHIPS_CLASS))
        ) {
            insertionPoint = insertionPoint.nextElementSibling;
        }
        insertionPoint.insertAdjacentElement('afterend', profitSection);
    } else {
        // Fallback: insert after drop table
        const dropTableElement = panel.querySelector(dropTableSelector);
        if (dropTableElement) {
            dropTableElement.parentNode.insertBefore(profitSection, dropTableElement.nextSibling);
        } else {
            panel.appendChild(profitSection);
        }
    }

    // Restore any sections the user had previously opened
    if (openSectionTitles.size > 0) {
        profitSection.querySelectorAll('.mwi-section-header').forEach((header) => {
            const label = header.querySelector('span:last-child');
            if (label && openSectionTitles.has(label.textContent.trim())) {
                header.click();
            }
        });
    }
}

/**
 * Format a per-action value with appropriate decimal precision
 * @param {number} value - The per-action value
 * @returns {string} Formatted value
 */
/**
 * Talisman Prosperity coins as their own line beside Revenue: untaxed coins, not market revenue. Nothing at 0.
 * @param {HTMLElement} container
 * @param {Object} profitData - Production profit data
 * @param {string} amountText - The coins, formatted for the view's unit
 */
function appendProsperityLine(container, profitData, amountText) {
    if (!(profitData.prosperityCoinsPerHour > 0)) return;
    const line = document.createElement('div');
    line.style.cssText = 'font-weight: 500; margin-bottom: 4px;';
    line.textContent = `Prosperity coins (untaxed): ${amountText}`;
    container.appendChild(line);
}

function formatPerAction(value) {
    const abs = Math.abs(value);
    if (abs >= 1000) return formatLargeNumber(Math.round(value));
    if (abs >= 10) return value.toFixed(2);
    if (abs >= 1) return value.toFixed(2);
    if (abs === 0) return '0';
    return value.toFixed(2);
}

/**
 * Build "Per action breakdown" section for gathering actions
 *
 * "Per action" is one completed action — what the queue counts, efficiency
 * repeats included — so every figure here is the hourly one divided by
 * completions per hour. That is the unit `profitPerAction` and each output's
 * `itemsPerAction`/`revenuePerAction` already use, and the one
 * `buildGatheringActionsBreakdown` multiplies by the Repeat count. Dividing the
 * header, costs and bonus drops by time-consuming actions instead made
 * Revenue − Costs come out at `efficiencyMultiplier` times the Net Profit shown
 * under them.
 *
 * @param {Object} profitData - Profit calculation data
 * @returns {HTMLElement} Breakdown section element
 */
export function buildGatheringPerActionBreakdown(profitData) {
    // Completions per hour: the divisor for every per-action figure below. `??`,
    // not `||` — an efficiencyMultiplier of exactly 0 is not "missing", and
    // should not be read as 1 (whole actions per hour, not completions)
    const actionsPerHour = profitData.actionsPerHour * (profitData.efficiencyMultiplier ?? 1);
    const baseMissing = profitData.baseOutputs?.some((output) => output.missingPrice) || false;
    const gourmetMissing = profitData.gourmetBonuses?.some((output) => output.missingPrice) || false;
    const bonusMissing = profitData.bonusRevenue?.hasMissingPrices || false;
    const processingMissing = profitData.processingConversions?.some((conversion) => conversion.missingPrice) || false;
    const primaryMissing = baseMissing || gourmetMissing || processingMissing;
    const revenueMissing = primaryMissing || bonusMissing;
    const drinkCostsMissing = profitData.drinkCosts?.some((drink) => drink.missingPrice) || false;
    const costsMissing = drinkCostsMissing || revenueMissing;
    const marketTaxMissing = revenueMissing;
    const netMissing = profitData.hasMissingPrices;
    const efficiencyMultiplier = profitData.efficiencyMultiplier || 1;

    const revenuePerHour = profitData.revenuePerHour;
    const revenuePerAction = revenuePerHour / actionsPerHour;
    const netContainerRevenue = (profitData.bonusRevenue?.taxExemptBonusRevenue || 0) * efficiencyMultiplier;
    const marketTaxPerHour = displayMarketTaxPerHour(profitData, revenuePerHour - netContainerRevenue);
    const marketTaxPerAction = marketTaxPerHour / actionsPerHour;
    const drinkCostPerAction = profitData.drinkCostPerHour / actionsPerHour;
    const costsPerAction = drinkCostPerAction + marketTaxPerAction;
    const profitPerAction = profitData.profitPerAction;

    const detailsContent = document.createElement('div');

    // Revenue Section
    const revenueDiv = document.createElement('div');
    const revenueLabel = formatMissingLabel(revenueMissing, `${formatPerAction(revenuePerAction)}/action`);
    revenueDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_PROFIT}; margin-bottom: 4px;">Revenue: ${revenueLabel}</div>`;

    // Primary Outputs subsection
    const primaryDropsContent = document.createElement('div');
    if (profitData.baseOutputs && profitData.baseOutputs.length > 0) {
        for (const output of profitData.baseOutputs) {
            const itemsPerAction = output.itemsPerAction ?? output.itemsPerHour / actionsPerHour;
            const revPerAction = output.revenuePerAction ?? output.revenuePerHour / actionsPerHour;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(output.missingPrice);
            line.textContent = `• ${output.name} (Base): ${itemsPerAction.toFixed(2)}/action @ ${formatWithSeparator(output.priceEach)}${missingPriceNote} each → ${formatPerAction(revPerAction)}/action`;
            primaryDropsContent.appendChild(line);
        }
    }

    if (profitData.gourmetBonuses && profitData.gourmetBonuses.length > 0) {
        for (const output of profitData.gourmetBonuses) {
            const itemsPerAction = output.itemsPerAction ?? output.itemsPerHour / actionsPerHour;
            const revPerAction = output.revenuePerAction ?? output.revenuePerHour / actionsPerHour;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(output.missingPrice);
            line.textContent = `• ${output.name} (Gourmet ${formatPercentage(profitData.gourmetBonus || 0, 1)}): ${itemsPerAction.toFixed(2)}/action @ ${formatWithSeparator(output.priceEach)}${missingPriceNote} each → ${formatPerAction(revPerAction)}/action`;
            primaryDropsContent.appendChild(line);
        }
    }

    if (profitData.processingConversions && profitData.processingConversions.length > 0) {
        const netProcessingPerAction = (profitData.processingRevenueBonus || 0) / actionsPerHour;
        const netProcessingLabel = formatMissingLabel(
            processingMissing,
            `${netProcessingPerAction >= 0 ? '+' : '-'}${formatPerAction(Math.abs(netProcessingPerAction))}`
        );
        const processingContent = document.createElement('div');

        for (const conversion of profitData.processingConversions) {
            const rawConsumedPerAction =
                conversion.rawConsumedPerAction ?? conversion.rawConsumedPerHour / actionsPerHour;
            const conversionsPerAction =
                conversion.conversionsPerAction ?? conversion.conversionsPerHour / actionsPerHour;
            const consumedRevenuePerAction = rawConsumedPerAction * conversion.rawPriceEach;
            const producedRevenuePerAction = conversionsPerAction * conversion.processedPriceEach;
            const missingPriceNote = getMissingPriceIndicator(conversion.missingPrice);

            const consumedLine = document.createElement('div');
            consumedLine.style.marginLeft = '8px';
            consumedLine.textContent = `• ${conversion.rawItem} consumed: -${rawConsumedPerAction.toFixed(2)}/action @ ${formatWithSeparator(conversion.rawPriceEach)}${missingPriceNote} → -${formatPerAction(consumedRevenuePerAction)}/action`;
            processingContent.appendChild(consumedLine);

            const producedLine = document.createElement('div');
            producedLine.style.marginLeft = '8px';
            producedLine.textContent = `• ${conversion.processedItem} produced: ${conversionsPerAction.toFixed(2)}/action @ ${formatWithSeparator(conversion.processedPriceEach)}${missingPriceNote} → ${formatPerAction(producedRevenuePerAction)}/action`;
            processingContent.appendChild(producedLine);
        }

        const processingSection = createCollapsibleSection(
            '',
            `• Processing (${formatPercentage(profitData.processingBonus || 0, 1)} proc): Net ${netProcessingLabel}/action`,
            null,
            processingContent,
            false,
            1
        );
        primaryDropsContent.appendChild(processingSection);
    }

    const baseRevenuePerAction =
        profitData.baseOutputs?.reduce((sum, o) => {
            const rev = o.revenuePerAction ?? o.revenuePerHour / actionsPerHour;
            return sum + rev;
        }, 0) || 0;
    const gourmetRevenuePerAction = (profitData.gourmetRevenueBonus || 0) / actionsPerHour;
    const processingRevenuePerAction = (profitData.processingRevenueBonus || 0) / actionsPerHour;
    const primaryRevenuePerAction = baseRevenuePerAction + gourmetRevenuePerAction + processingRevenuePerAction;
    const primaryRevenueLabel = formatMissingLabel(
        primaryMissing,
        `${formatPerAction(primaryRevenuePerAction)}/action`
    );
    const outputItemCount =
        (profitData.baseOutputs?.length || 0) +
        (profitData.processingConversions && profitData.processingConversions.length > 0 ? 1 : 0);
    const primaryDropsSection = createCollapsibleSection(
        '',
        `Primary Outputs: ${primaryRevenueLabel} (${outputItemCount} item${outputItemCount !== 1 ? 's' : ''})`,
        null,
        primaryDropsContent,
        false,
        1
    );

    // Bonus Drops subsections
    const bonusDrops = profitData.bonusRevenue?.bonusDrops || [];
    const essenceDrops = bonusDrops.filter((drop) => drop.type === 'essence');
    const rareFinds = bonusDrops.filter((drop) => drop.type === 'rare_find');

    let essenceSection = null;
    if (essenceDrops.length > 0) {
        const essenceContent = document.createElement('div');
        for (const drop of essenceDrops) {
            const { dropsPerHour, revenuePerHour } = getBonusDropPerHourTotals(drop, efficiencyMultiplier);
            const dropsPA = dropsPerHour / actionsPerHour;
            const revenuePA = revenuePerHour / actionsPerHour;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${dropsPA.toFixed(4)}/action (${dropRatePct}) → ${formatPerAction(revenuePA)}/action`;
            essenceContent.appendChild(line);
        }

        const essenceRevenuePerAction = essenceDrops.reduce(
            (sum, drop) => sum + getBonusDropPerHourTotals(drop, efficiencyMultiplier).revenuePerHour / actionsPerHour,
            0
        );
        const essenceRevenueLabel = formatMissingLabel(
            bonusMissing,
            `${formatPerAction(essenceRevenuePerAction)}/action`
        );
        const essenceFindBonus = profitData.bonusRevenue?.essenceFindBonus || 0;
        essenceSection = createCollapsibleSection(
            '',
            `Essence Drops: ${essenceRevenueLabel} (${essenceDrops.length} item${essenceDrops.length !== 1 ? 's' : ''}, ${essenceFindBonus.toFixed(2)}% essence find)`,
            null,
            essenceContent,
            false,
            1
        );
    }

    let rareFindSection = null;
    if (rareFinds.length > 0) {
        const rareFindContent = document.createElement('div');
        for (const drop of rareFinds) {
            const { dropsPerHour, revenuePerHour } = getBonusDropPerHourTotals(drop, efficiencyMultiplier);
            const dropsPA = dropsPerHour / actionsPerHour;
            const revenuePA = revenuePerHour / actionsPerHour;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${dropsPA.toFixed(4)}/action (${dropRatePct}) → ${formatPerAction(revenuePA)}/action`;
            rareFindContent.appendChild(line);
        }

        const rareFindRevenuePerAction = rareFinds.reduce(
            (sum, drop) => sum + getBonusDropPerHourTotals(drop, efficiencyMultiplier).revenuePerHour / actionsPerHour,
            0
        );
        const rareFindRevenueLabel = formatMissingLabel(
            bonusMissing,
            `${formatPerAction(rareFindRevenuePerAction)}/action`
        );
        const rareFindSummary = formatRareFindBonusSummary(profitData.bonusRevenue);
        rareFindSection = createCollapsibleSection(
            '',
            `Rare Finds: ${rareFindRevenueLabel} (${rareFinds.length} item${rareFinds.length !== 1 ? 's' : ''}, ${rareFindSummary})`,
            null,
            rareFindContent,
            false,
            1
        );
    }

    revenueDiv.appendChild(primaryDropsSection);
    if (essenceSection) {
        revenueDiv.appendChild(essenceSection);
    }
    if (rareFindSection) {
        revenueDiv.appendChild(rareFindSection);
    }

    // Costs Section
    const costsDiv = document.createElement('div');
    const costsLabel = formatMissingLabel(costsMissing, `${formatPerAction(costsPerAction)}/action`);
    costsDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_LOSS}; margin-top: 12px; margin-bottom: 4px;">Costs: ${costsLabel}</div>`;

    // Drink Costs subsection
    const drinkCostsContent = document.createElement('div');
    if (profitData.drinkCosts && profitData.drinkCosts.length > 0) {
        for (const drink of profitData.drinkCosts) {
            const drinksPA = drink.drinksPerHour / actionsPerHour;
            const costPA = drink.costPerHour / actionsPerHour;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(drink.missingPrice);
            line.textContent = `• ${drink.name}: ${drinksPA.toFixed(2)}/action @ ${formatWithSeparator(drink.priceEach)}${missingPriceNote} each → ${formatPerAction(costPA)}/action`;
            drinkCostsContent.appendChild(line);
        }
    }

    const drinkCount = profitData.drinkCosts?.length || 0;
    const drinkCostsLabel = formatMissingLabel(drinkCostsMissing, `${formatPerAction(drinkCostPerAction)}/action`);
    const drinkCostsSection = createCollapsibleSection(
        '',
        `Drink Costs: ${drinkCostsLabel} (${drinkCount} drink${drinkCount !== 1 ? 's' : ''})`,
        null,
        drinkCostsContent,
        false,
        1
    );

    costsDiv.appendChild(drinkCostsSection);

    // Market Tax subsection
    const marketTaxContent = document.createElement('div');
    const marketTaxLine = document.createElement('div');
    marketTaxLine.style.marginLeft = '8px';
    const marketTaxLabel = formatMissingLabel(marketTaxMissing, `${formatPerAction(marketTaxPerAction)}/action`);
    marketTaxLine.textContent = marketTaxLineText(profitData, marketTaxLabel);
    marketTaxContent.appendChild(marketTaxLine);

    const marketTaxSection = createCollapsibleSection(
        '',
        marketTaxSectionTitle(profitData, marketTaxLabel),
        null,
        marketTaxContent,
        false,
        1
    );

    costsDiv.appendChild(marketTaxSection);

    // Assemble
    detailsContent.appendChild(revenueDiv);
    detailsContent.appendChild(costsDiv);

    // Top-level content with net profit
    const topLevelContent = document.createElement('div');
    const profitColor = netMissing ? config.SCRIPT_COLOR_ALERT : profitPerAction >= 0 ? '#4ade80' : config.COLOR_LOSS;
    const netProfitLine = document.createElement('div');
    netProfitLine.style.cssText = `
        font-weight: 500;
        color: ${profitColor};
        margin-bottom: 8px;
    `;
    netProfitLine.textContent = netMissing
        ? 'Net Profit: -- ⚠'
        : `Net Profit: ${formatPerAction(profitPerAction)}/action`;
    topLevelContent.appendChild(netProfitLine);
    if (profitData.excludeSellTax) topLevelContent.appendChild(buildSellTaxExcludedWarning());

    const summarySection = createCollapsibleSection(
        '',
        `Revenue: ${formatMissingLabel(revenueMissing, `${formatPerAction(revenuePerAction)}/action`)} | Costs: ${formatMissingLabel(costsMissing, `${formatPerAction(costsPerAction)}/action`)}`,
        null,
        detailsContent,
        false,
        1
    );
    topLevelContent.appendChild(summarySection);

    return createCollapsibleSection('🔢', 'Per action breakdown', null, topLevelContent, false, 0);
}

/**
 * Build "Per action breakdown" section for production actions
 * @param {Object} profitData - Profit calculation data
 * @returns {HTMLElement} Breakdown section element
 */
export function buildProductionPerActionBreakdown(profitData) {
    const actionsPerHour = profitData.actionsPerHour;
    const outputMissing = profitData.outputPriceMissing || false;
    const outputEstimated = profitData.outputPriceEstimated || false;
    const bonusMissing = profitData.bonusRevenue?.hasMissingPrices || false;
    const materialMissing = profitData.materialCosts?.some((material) => material.missingPrice) || false;
    const teaMissing = profitData.teaCosts?.some((tea) => tea.missingPrice) || false;
    const revenueMissing = (outputMissing && !outputEstimated) || bonusMissing;
    const revenueEstimated = outputEstimated && !revenueMissing;
    const costsMissing = materialMissing || teaMissing || revenueMissing;
    const costsEstimated = revenueEstimated && !costsMissing;
    const marketTaxMissing = revenueMissing;
    const marketTaxEstimated = revenueEstimated && !marketTaxMissing;
    const netMissing = profitData.hasMissingPrices;
    const netEstimated = (revenueEstimated || costsEstimated) && !netMissing;

    const bonusDrops = profitData.bonusRevenue?.bonusDrops || [];
    const bonusRevenueTotal = profitData.bonusRevenue?.totalBonusRevenue || 0;
    const outputAmount = profitData.outputAmount || 1;

    // Output, material and bonus-drop amounts are per completed action. Drink costs accrue
    // with time, so spread them over completions including efficiency repeats.
    const baseItemsPerAction = outputAmount;
    const baseRevenuePerAction = baseItemsPerAction * profitData.outputPrice;
    const gourmetItemsPerAction = baseItemsPerAction * (profitData.gourmetBonus || 0);
    const gourmetRevenuePerAction = gourmetItemsPerAction * profitData.outputPrice;
    const bonusRevenuePerAction = bonusRevenueTotal / actionsPerHour;
    const revenuePerAction = baseRevenuePerAction + gourmetRevenuePerAction + bonusRevenuePerAction;
    const netContainerRevenuePerAction = (profitData.bonusRevenue?.taxExemptBonusRevenue || 0) / actionsPerHour;
    const completedActionsPerHour = actionsPerHour * (profitData.efficiencyMultiplier ?? 1);
    // The calculator's hourly tax spread over the completed actions (efficiency repeats included)
    const marketTaxPerAction = Number.isFinite(profitData.marketTax)
        ? displayMarketTaxPerHour(profitData, 0) / completedActionsPerHour
        : (revenuePerAction - netContainerRevenuePerAction) * displayMarketTaxRate(profitData);
    const materialCostPerAction = profitData.totalMaterialCost; // per-action cost is fixed, unaffected by efficiency
    const teaCostPerAction = profitData.totalTeaCostPerHour / completedActionsPerHour;
    const costsPerAction = materialCostPerAction + teaCostPerAction + marketTaxPerAction;
    // Prosperity coins are paid, not sold: untaxed, and not part of the revenue the tax is charged on
    const profitPerAction = revenuePerAction + (profitData.prosperityCoinsPerAction || 0) - costsPerAction;

    const detailsContent = document.createElement('div');

    // Revenue Section
    const revenueDiv = document.createElement('div');
    const revenueLabel = revenueMissing
        ? '-- ⚠'
        : revenueEstimated
          ? `${formatPerAction(revenuePerAction)}/action ⚠`
          : `${formatPerAction(revenuePerAction)}/action`;
    revenueDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_PROFIT}; margin-bottom: 4px;">Revenue: ${revenueLabel}</div>`;

    // Primary Outputs subsection
    const primaryOutputContent = document.createElement('div');
    const baseOutputLine = document.createElement('div');
    baseOutputLine.style.marginLeft = '8px';
    const baseOutputMissingNote = getMissingPriceIndicator(
        profitData.outputPriceMissing || profitData.outputPriceEstimated
    );
    baseOutputLine.textContent = `• ${profitData.itemName} (Base): ${baseItemsPerAction.toFixed(2)}/action @ ${formatWithSeparator(Math.round(profitData.outputPrice))}${baseOutputMissingNote} each → ${formatPerAction(baseRevenuePerAction)}/action`;
    primaryOutputContent.appendChild(baseOutputLine);

    if (profitData.gourmetBonus > 0) {
        const gourmetLine = document.createElement('div');
        gourmetLine.style.marginLeft = '8px';
        gourmetLine.textContent = `• ${profitData.itemName} (Gourmet +${formatPercentage(profitData.gourmetBonus, 1)}): ${gourmetItemsPerAction.toFixed(2)}/action @ ${formatWithSeparator(Math.round(profitData.outputPrice))}${baseOutputMissingNote} each → ${formatPerAction(gourmetRevenuePerAction)}/action`;
        primaryOutputContent.appendChild(gourmetLine);
    }

    const primaryRevenuePerAction = baseRevenuePerAction + gourmetRevenuePerAction;
    const primaryOutputLabel =
        outputMissing && !outputEstimated
            ? '-- ⚠'
            : outputEstimated
              ? `${formatPerAction(primaryRevenuePerAction)}/action ⚠`
              : `${formatPerAction(primaryRevenuePerAction)}/action`;
    const gourmetLabel =
        profitData.gourmetBonus > 0 ? ` (${formatPercentage(profitData.gourmetBonus, 1)} gourmet)` : '';
    const primaryOutputSection = createCollapsibleSection(
        '',
        `Primary Outputs: ${primaryOutputLabel}${gourmetLabel}`,
        null,
        primaryOutputContent,
        false,
        1
    );

    revenueDiv.appendChild(primaryOutputSection);

    // Bonus Drops subsections
    const essenceDrops = bonusDrops.filter((drop) => drop.type === 'essence');
    const rareFinds = bonusDrops.filter((drop) => drop.type === 'rare_find');

    // No efficiency multiplier here either — these lines are itemized under a
    // header (bonusRevenuePerAction, above) that is deliberately the true cost
    // of one animation cycle, not one completion averaged over the instant
    // repeats efficiency adds for free. Scaling only the children by
    // efficiencyMultiplier made them sum to more than the header they sit
    // under whenever efficiency > 0.
    let essenceSection = null;
    if (essenceDrops.length > 0) {
        const essenceContent = document.createElement('div');
        for (const drop of essenceDrops) {
            const dropsPA = drop.dropsPerHour / actionsPerHour;
            const revenuePA = drop.revenuePerHour / actionsPerHour;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${dropsPA.toFixed(4)}/action (${dropRatePct}) → ${formatPerAction(revenuePA)}/action`;
            essenceContent.appendChild(line);
        }

        const essenceRevenuePerAction = essenceDrops.reduce(
            (sum, drop) => sum + drop.revenuePerHour / actionsPerHour,
            0
        );
        const essenceRevenueLabel = formatMissingLabel(
            bonusMissing,
            `${formatPerAction(essenceRevenuePerAction)}/action`
        );
        const essenceFindBonus = profitData.bonusRevenue?.essenceFindBonus || 0;
        essenceSection = createCollapsibleSection(
            '',
            `Essence Drops: ${essenceRevenueLabel} (${essenceDrops.length} item${essenceDrops.length !== 1 ? 's' : ''}, ${essenceFindBonus.toFixed(2)}% essence find)`,
            null,
            essenceContent,
            false,
            1
        );
    }

    let rareFindSection = null;
    if (rareFinds.length > 0) {
        const rareFindContent = document.createElement('div');
        for (const drop of rareFinds) {
            const dropsPA = drop.dropsPerHour / actionsPerHour;
            const revenuePA = drop.revenuePerHour / actionsPerHour;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${dropsPA.toFixed(4)}/action (${dropRatePct}) → ${formatPerAction(revenuePA)}/action`;
            rareFindContent.appendChild(line);
        }

        const rareFindRevenuePerAction = rareFinds.reduce((sum, drop) => sum + drop.revenuePerHour / actionsPerHour, 0);
        const rareFindRevenueLabel = formatMissingLabel(
            bonusMissing,
            `${formatPerAction(rareFindRevenuePerAction)}/action`
        );
        const rareFindSummary = formatRareFindBonusSummary(profitData.bonusRevenue);
        rareFindSection = createCollapsibleSection(
            '',
            `Rare Finds: ${rareFindRevenueLabel} (${rareFinds.length} item${rareFinds.length !== 1 ? 's' : ''}, ${rareFindSummary})`,
            null,
            rareFindContent,
            false,
            1
        );
    }

    if (essenceSection) {
        revenueDiv.appendChild(essenceSection);
    }
    if (rareFindSection) {
        revenueDiv.appendChild(rareFindSection);
    }

    // Costs Section
    const costsDiv = document.createElement('div');
    const costsLabel = costsMissing
        ? '-- ⚠'
        : costsEstimated
          ? `${formatPerAction(costsPerAction)}/action ⚠`
          : `${formatPerAction(costsPerAction)}/action`;
    costsDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_LOSS}; margin-top: 12px; margin-bottom: 4px;">Costs: ${costsLabel}</div>`;

    // Material Costs subsection
    const materialCostsContent = document.createElement('div');
    if (profitData.materialCosts && profitData.materialCosts.length > 0) {
        for (const material of profitData.materialCosts) {
            const amountPerAction = material.amount; // per-action quantity is fixed, unaffected by efficiency
            const costPerAction = material.totalCost; // per-action cost is fixed, unaffected by efficiency
            const line = document.createElement('div');
            line.style.marginLeft = '8px';

            let materialText = `• ${material.itemName}: ${amountPerAction.toFixed(2)}/action`;

            if (profitData.artisanBonus > 0 && material.baseAmount && material.amount !== material.baseAmount) {
                const baseAmountPerAction = material.baseAmount; // per-action quantity is fixed, unaffected by efficiency
                materialText += ` (${baseAmountPerAction.toFixed(2)} base -${formatPercentage(profitData.artisanBonus, 1)} 🍵)`;
            }

            const missingPriceNote = getMissingPriceIndicator(material.missingPrice);
            const customPriceNote = material.customPrice ? ' *' : '';
            materialText += ` @ ${formatWithSeparator(Math.round(material.askPrice))}${missingPriceNote}${customPriceNote} → ${formatPerAction(costPerAction)}/action`;

            line.textContent = materialText;
            materialCostsContent.appendChild(line);
        }
    }

    const materialCostsLabel = formatMissingLabel(materialMissing, `${formatPerAction(materialCostPerAction)}/action`);
    const materialCostsSection = createCollapsibleSection(
        '',
        `Material Costs: ${materialCostsLabel} (${profitData.materialCosts?.length || 0} material${profitData.materialCosts?.length !== 1 ? 's' : ''})`,
        null,
        materialCostsContent,
        false,
        1
    );

    // Tea Costs subsection
    const teaCostsContent = document.createElement('div');
    if (profitData.teaCosts && profitData.teaCosts.length > 0) {
        for (const tea of profitData.teaCosts) {
            const drinksPA = tea.drinksPerHour / completedActionsPerHour;
            const costPA = tea.totalCost / completedActionsPerHour;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(tea.missingPrice);
            line.textContent = `• ${tea.itemName}: ${drinksPA.toFixed(2)}/action @ ${formatWithSeparator(Math.round(tea.pricePerDrink))}${missingPriceNote} each → ${formatPerAction(costPA)}/action`;
            teaCostsContent.appendChild(line);
        }
    }

    const teaCount = profitData.teaCosts?.length || 0;
    const teaCostsLabel = formatMissingLabel(teaMissing, `${formatPerAction(teaCostPerAction)}/action`);
    const teaCostsSection = createCollapsibleSection(
        '',
        `Drink Costs: ${teaCostsLabel} (${teaCount} drink${teaCount !== 1 ? 's' : ''})`,
        null,
        teaCostsContent,
        false,
        1
    );

    costsDiv.appendChild(materialCostsSection);
    costsDiv.appendChild(teaCostsSection);

    // Market Tax subsection
    const marketTaxContent = document.createElement('div');
    const marketTaxLine = document.createElement('div');
    marketTaxLine.style.marginLeft = '8px';
    const marketTaxLabel = marketTaxMissing
        ? '-- ⚠'
        : marketTaxEstimated
          ? `${formatPerAction(marketTaxPerAction)}/action ⚠`
          : `${formatPerAction(marketTaxPerAction)}/action`;
    marketTaxLine.textContent = marketTaxLineText(profitData, marketTaxLabel);
    marketTaxContent.appendChild(marketTaxLine);

    const marketTaxSection = createCollapsibleSection(
        '',
        marketTaxSectionTitle(profitData, marketTaxLabel),
        null,
        marketTaxContent,
        false,
        1
    );

    costsDiv.appendChild(marketTaxSection);

    // Assemble
    detailsContent.appendChild(revenueDiv);
    appendProsperityLine(
        detailsContent,
        profitData,
        `${formatPerAction(profitData.prosperityCoinsPerAction || 0)}/action`
    );
    detailsContent.appendChild(costsDiv);

    // Top-level content with net profit
    const topLevelContent = document.createElement('div');
    const profitColor = netMissing ? config.SCRIPT_COLOR_ALERT : profitPerAction >= 0 ? '#4ade80' : config.COLOR_LOSS;
    const netProfitLine = document.createElement('div');
    netProfitLine.style.cssText = `
        font-weight: 500;
        color: ${profitColor};
        margin-bottom: 8px;
    `;
    netProfitLine.textContent = netMissing
        ? 'Net Profit: -- ⚠'
        : netEstimated
          ? `Net Profit: ${formatPerAction(profitPerAction)}/action ⚠`
          : `Net Profit: ${formatPerAction(profitPerAction)}/action`;
    topLevelContent.appendChild(netProfitLine);
    if (profitData.excludeSellTax) topLevelContent.appendChild(buildSellTaxExcludedWarning());

    const revenueSummaryLabel = revenueMissing
        ? '-- ⚠'
        : revenueEstimated
          ? `${formatPerAction(revenuePerAction)}/action ⚠`
          : `${formatPerAction(revenuePerAction)}/action`;
    const costsSummaryLabel = costsMissing
        ? '-- ⚠'
        : costsEstimated
          ? `${formatPerAction(costsPerAction)}/action ⚠`
          : `${formatPerAction(costsPerAction)}/action`;
    const summarySection = createCollapsibleSection(
        '',
        `Revenue: ${revenueSummaryLabel} | Costs: ${costsSummaryLabel}`,
        null,
        detailsContent,
        false,
        1
    );
    topLevelContent.appendChild(summarySection);

    return createCollapsibleSection('🔢', 'Per action breakdown', null, topLevelContent, false, 0);
}

/**
 * Build "X actions breakdown" section for gathering actions
 * @param {Object} profitData - Profit calculation data
 * @param {number} actionsCount - Number of actions from input field
 * @returns {HTMLElement} Breakdown section element
 */
function buildGatheringActionsBreakdown(profitData, actionsCount) {
    const totals = calculateGatheringActionTotalsFromBase({
        actionsCount,
        actionsPerHour: profitData.actionsPerHour,
        baseOutputs: profitData.baseOutputs,
        bonusDrops: profitData.bonusRevenue?.bonusDrops || [],
        processingRevenueBonusPerAction: profitData.processingRevenueBonusPerAction,
        processingConversions: profitData.processingConversions,
        gourmetRevenueBonusPerAction: profitData.gourmetRevenueBonusPerAction,
        drinkCostPerHour: profitData.drinkCostPerHour,
        efficiencyMultiplier: profitData.efficiencyMultiplier || 1,
        excludeSellTax: profitData.excludeSellTax,
    });
    const hoursNeeded = totals.hoursNeeded;

    // Calculate totals
    const baseMissing = profitData.baseOutputs?.some((output) => output.missingPrice) || false;
    const gourmetMissing = profitData.gourmetBonuses?.some((output) => output.missingPrice) || false;
    const bonusMissing = profitData.bonusRevenue?.hasMissingPrices || false;
    const processingMissing = profitData.processingConversions?.some((conversion) => conversion.missingPrice) || false;
    const primaryMissing = baseMissing || gourmetMissing || processingMissing;
    const revenueMissing = primaryMissing || bonusMissing;
    const drinkCostsMissing = profitData.drinkCosts?.some((drink) => drink.missingPrice) || false;
    const costsMissing = drinkCostsMissing || revenueMissing;
    const marketTaxMissing = revenueMissing;
    const netMissing = profitData.hasMissingPrices;
    const totalRevenue = Math.round(totals.totalRevenue);
    const totalMarketTax = Math.round(totals.totalMarketTax);
    const totalDrinkCosts = Math.round(totals.totalDrinkCost);
    const totalCosts = Math.round(totals.totalCosts);
    const totalProfit = Math.round(totals.totalProfit);

    const detailsContent = document.createElement('div');

    // Revenue Section
    const revenueDiv = document.createElement('div');
    const revenueLabel = formatMissingLabel(revenueMissing, formatLargeNumber(totalRevenue));
    revenueDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_PROFIT}; margin-bottom: 4px;">Revenue: ${revenueLabel}</div>`;

    // Primary Outputs subsection
    const primaryDropsContent = document.createElement('div');
    if (profitData.baseOutputs && profitData.baseOutputs.length > 0) {
        for (const output of profitData.baseOutputs) {
            const itemsPerAction = output.itemsPerAction ?? output.itemsPerHour / profitData.actionsPerHour;
            const revenuePerAction = output.revenuePerAction ?? output.revenuePerHour / profitData.actionsPerHour;
            const totalItems = itemsPerAction * actionsCount;
            const totalRevenueLine = revenuePerAction * actionsCount;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(output.missingPrice);
            line.textContent = `• ${output.name} (Base): ${totalItems.toFixed(2)} items @ ${formatWithSeparator(output.priceEach)}${missingPriceNote} each → ${formatLargeNumber(Math.round(totalRevenueLine))}`;
            primaryDropsContent.appendChild(line);
        }
    }

    if (profitData.gourmetBonuses && profitData.gourmetBonuses.length > 0) {
        for (const output of profitData.gourmetBonuses) {
            const itemsPerAction = output.itemsPerAction ?? output.itemsPerHour / profitData.actionsPerHour;
            const revenuePerAction = output.revenuePerAction ?? output.revenuePerHour / profitData.actionsPerHour;
            const totalItems = itemsPerAction * actionsCount;
            const totalRevenueLine = revenuePerAction * actionsCount;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(output.missingPrice);
            line.textContent = `• ${output.name} (Gourmet ${formatPercentage(profitData.gourmetBonus || 0, 1)}): ${totalItems.toFixed(2)} items @ ${formatWithSeparator(output.priceEach)}${missingPriceNote} each → ${formatLargeNumber(Math.round(totalRevenueLine))}`;
            primaryDropsContent.appendChild(line);
        }
    }

    if (profitData.processingConversions && profitData.processingConversions.length > 0) {
        const totalProcessingRevenue = totals.totalProcessingRevenue;
        const processingLabel = formatMissingLabel(
            processingMissing,
            `${totalProcessingRevenue >= 0 ? '+' : '-'}${formatLargeNumber(Math.abs(Math.round(totalProcessingRevenue)))}`
        );
        const processingContent = document.createElement('div');

        for (const conversion of profitData.processingConversions) {
            const conversionsPerAction =
                conversion.conversionsPerAction ?? conversion.conversionsPerHour / profitData.actionsPerHour;
            const rawConsumedPerAction =
                conversion.rawConsumedPerAction ?? conversion.rawConsumedPerHour / profitData.actionsPerHour;
            const totalConsumed = rawConsumedPerAction * actionsCount;
            const totalProduced = conversionsPerAction * actionsCount;
            const consumedRevenue = totalConsumed * conversion.rawPriceEach;
            const producedRevenue = totalProduced * conversion.processedPriceEach;
            const missingPriceNote = getMissingPriceIndicator(conversion.missingPrice);

            const consumedLine = document.createElement('div');
            consumedLine.style.marginLeft = '8px';
            consumedLine.textContent = `• ${conversion.rawItem} consumed: -${totalConsumed.toFixed(2)} items @ ${formatWithSeparator(conversion.rawPriceEach)}${missingPriceNote} → -${formatLargeNumber(Math.round(consumedRevenue))}`;
            processingContent.appendChild(consumedLine);

            const producedLine = document.createElement('div');
            producedLine.style.marginLeft = '8px';
            producedLine.textContent = `• ${conversion.processedItem} produced: ${totalProduced.toFixed(2)} items @ ${formatWithSeparator(conversion.processedPriceEach)}${missingPriceNote} → ${formatLargeNumber(Math.round(producedRevenue))}`;
            processingContent.appendChild(producedLine);
        }

        const processingSection = createCollapsibleSection(
            '',
            `• Processing (${formatPercentage(profitData.processingBonus || 0, 1)} proc): Net ${processingLabel}`,
            null,
            processingContent,
            false,
            1
        );
        primaryDropsContent.appendChild(processingSection);
    }

    const baseRevenue =
        profitData.baseOutputs?.reduce((sum, output) => {
            const revenuePerAction = output.revenuePerAction ?? output.revenuePerHour / profitData.actionsPerHour;
            return sum + revenuePerAction * actionsCount;
        }, 0) || 0;
    const gourmetRevenue = totals.totalGourmetRevenue;
    const processingRevenue = totals.totalProcessingRevenue;
    const primaryRevenue = baseRevenue + gourmetRevenue + processingRevenue;
    const primaryRevenueLabel = formatMissingLabel(primaryMissing, formatLargeNumber(Math.round(primaryRevenue)));
    const outputItemCount =
        (profitData.baseOutputs?.length || 0) +
        (profitData.processingConversions && profitData.processingConversions.length > 0 ? 1 : 0);
    const primaryDropsSection = createCollapsibleSection(
        '',
        `Primary Outputs: ${primaryRevenueLabel} (${outputItemCount} item${outputItemCount !== 1 ? 's' : ''})`,
        null,
        primaryDropsContent,
        false,
        1
    );

    // Bonus Drops subsections (bonus drops are per action)
    const bonusDrops = profitData.bonusRevenue?.bonusDrops || [];
    const essenceDrops = bonusDrops.filter((drop) => drop.type === 'essence');
    const rareFinds = bonusDrops.filter((drop) => drop.type === 'rare_find');

    // Essence Drops subsection
    let essenceSection = null;
    if (essenceDrops.length > 0) {
        const essenceContent = document.createElement('div');
        for (const drop of essenceDrops) {
            const { totalDrops, totalRevenue } = getBonusDropTotalsForActions(
                drop,
                actionsCount,
                profitData.actionsPerHour
            );
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${totalDrops.toFixed(2)} drops (${dropRatePct}) → ${formatLargeNumber(Math.round(totalRevenue))}`;
            essenceContent.appendChild(line);
        }

        const essenceRevenue = essenceDrops.reduce((sum, drop) => {
            return sum + getBonusDropTotalsForActions(drop, actionsCount, profitData.actionsPerHour).totalRevenue;
        }, 0);
        const essenceRevenueLabel = formatMissingLabel(bonusMissing, formatLargeNumber(Math.round(essenceRevenue)));
        const essenceFindBonus = profitData.bonusRevenue?.essenceFindBonus || 0;
        essenceSection = createCollapsibleSection(
            '',
            `Essence Drops: ${essenceRevenueLabel} (${essenceDrops.length} item${essenceDrops.length !== 1 ? 's' : ''}, ${essenceFindBonus.toFixed(2)}% essence find)`,
            null,
            essenceContent,
            false,
            1
        );
    }

    // Rare Finds subsection
    let rareFindSection = null;
    if (rareFinds.length > 0) {
        const rareFindContent = document.createElement('div');
        for (const drop of rareFinds) {
            const { totalDrops, totalRevenue } = getBonusDropTotalsForActions(
                drop,
                actionsCount,
                profitData.actionsPerHour
            );
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${totalDrops.toFixed(2)} drops (${dropRatePct}) → ${formatLargeNumber(Math.round(totalRevenue))}`;
            rareFindContent.appendChild(line);
        }

        const rareFindRevenue = rareFinds.reduce((sum, drop) => {
            return sum + getBonusDropTotalsForActions(drop, actionsCount, profitData.actionsPerHour).totalRevenue;
        }, 0);
        const rareFindRevenueLabel = formatMissingLabel(bonusMissing, formatLargeNumber(Math.round(rareFindRevenue)));
        const rareFindSummary = formatRareFindBonusSummary(profitData.bonusRevenue);
        rareFindSection = createCollapsibleSection(
            '',
            `Rare Finds: ${rareFindRevenueLabel} (${rareFinds.length} item${rareFinds.length !== 1 ? 's' : ''}, ${rareFindSummary})`,
            null,
            rareFindContent,
            false,
            1
        );
    }

    revenueDiv.appendChild(primaryDropsSection);
    if (essenceSection) {
        revenueDiv.appendChild(essenceSection);
    }
    if (rareFindSection) {
        revenueDiv.appendChild(rareFindSection);
    }

    // Costs Section
    const costsDiv = document.createElement('div');
    const costsLabel = costsMissing ? '-- ⚠' : formatLargeNumber(totalCosts);
    costsDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_LOSS}; margin-top: 12px; margin-bottom: 4px;">Costs: ${costsLabel}</div>`;

    // Drink Costs subsection
    const drinkCostsContent = document.createElement('div');
    if (profitData.drinkCosts && profitData.drinkCosts.length > 0) {
        for (const drink of profitData.drinkCosts) {
            const totalDrinks = drink.drinksPerHour * hoursNeeded;
            const totalCostLine = drink.costPerHour * hoursNeeded;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(drink.missingPrice);
            line.textContent = `• ${drink.name}: ${totalDrinks.toFixed(2)} drinks @ ${formatWithSeparator(drink.priceEach)}${missingPriceNote} → ${formatLargeNumber(Math.round(totalCostLine))}`;
            drinkCostsContent.appendChild(line);
        }
    }

    const drinkCount = profitData.drinkCosts?.length || 0;
    const drinkCostsLabel = drinkCostsMissing ? '-- ⚠' : formatLargeNumber(totalDrinkCosts);
    const drinkCostsSection = createCollapsibleSection(
        '',
        `Drink Costs: ${drinkCostsLabel} (${drinkCount} drink${drinkCount !== 1 ? 's' : ''})`,
        null,
        drinkCostsContent,
        false,
        1
    );

    costsDiv.appendChild(drinkCostsSection);

    // Market Tax subsection
    const marketTaxContent = document.createElement('div');
    const marketTaxLine = document.createElement('div');
    marketTaxLine.style.marginLeft = '8px';
    const marketTaxLabel = marketTaxMissing ? '-- ⚠' : formatLargeNumber(totalMarketTax);
    marketTaxLine.textContent = marketTaxLineText(profitData, marketTaxLabel);
    marketTaxContent.appendChild(marketTaxLine);

    const marketTaxHeader = marketTaxMissing ? '-- ⚠' : formatLargeNumber(totalMarketTax);
    const marketTaxSection = createCollapsibleSection(
        '',
        marketTaxSectionTitle(profitData, marketTaxHeader),
        null,
        marketTaxContent,
        false,
        1
    );

    costsDiv.appendChild(marketTaxSection);

    // Assemble breakdown
    detailsContent.appendChild(revenueDiv);
    detailsContent.appendChild(costsDiv);

    // Add Net Profit at top
    const topLevelContent = document.createElement('div');
    const profitColor = netMissing ? config.SCRIPT_COLOR_ALERT : totalProfit >= 0 ? '#4ade80' : config.COLOR_LOSS;
    const netProfitLine = document.createElement('div');
    netProfitLine.style.cssText = `
        font-weight: 500;
        color: ${profitColor};
        margin-bottom: 8px;
    `;
    netProfitLine.textContent = netMissing ? 'Net Profit: -- ⚠' : `Net Profit: ${formatLargeNumber(totalProfit)}`;
    topLevelContent.appendChild(netProfitLine);
    if (profitData.excludeSellTax) topLevelContent.appendChild(buildSellTaxExcludedWarning());

    const actionsSummary = `Revenue: ${formatMissingLabel(revenueMissing, formatLargeNumber(totalRevenue))} | Costs: ${formatMissingLabel(
        costsMissing,
        formatLargeNumber(totalCosts)
    )}`;
    const actionsBreakdownSection = createCollapsibleSection('', actionsSummary, null, detailsContent, false, 1);
    topLevelContent.appendChild(actionsBreakdownSection);

    const mainSection = createCollapsibleSection(
        '📋',
        `${formatWithSeparator(actionsCount)} actions breakdown`,
        null,
        topLevelContent,
        false,
        0
    );
    mainSection.className = 'mwi-collapsible-section mwi-actions-breakdown';

    return mainSection;
}

/**
 * Build "X actions breakdown" section for production actions
 * @param {Object} profitData - Profit calculation data
 * @param {number} actionsCount - Number of actions from input field
 * @returns {HTMLElement} Breakdown section element
 */
function buildProductionActionsBreakdown(profitData, actionsCount) {
    // Calculate queued actions breakdown
    const efficiencyMultiplier = profitData.efficiencyMultiplier || 1;
    const outputMissing = profitData.outputPriceMissing || false;
    const outputEstimated = profitData.outputPriceEstimated || false;
    const bonusMissing = profitData.bonusRevenue?.hasMissingPrices || false;
    const materialMissing = profitData.materialCosts?.some((material) => material.missingPrice) || false;
    const teaMissing = profitData.teaCosts?.some((tea) => tea.missingPrice) || false;
    const revenueMissing = (outputMissing && !outputEstimated) || bonusMissing;
    const revenueEstimated = outputEstimated && !revenueMissing;
    const costsMissing = materialMissing || teaMissing || revenueMissing;
    const costsEstimated = revenueEstimated && !costsMissing;
    const marketTaxMissing = revenueMissing;
    const marketTaxEstimated = revenueEstimated && !marketTaxMissing;
    const netMissing = profitData.hasMissingPrices;
    const netEstimated = (revenueEstimated || costsEstimated) && !netMissing;
    const bonusDrops = profitData.bonusRevenue?.bonusDrops || [];
    const totals = calculateProductionActionTotalsFromBase({
        actionsCount,
        actionsPerHour: profitData.actionsPerHour,
        outputAmount: profitData.outputAmount || 1,
        outputPrice: profitData.outputPrice,
        priceAfterTax: profitData.priceAfterTax,
        gourmetBonus: profitData.gourmetBonus || 0,
        bonusDrops,
        materialCosts: profitData.materialCosts,
        totalTeaCostPerHour: profitData.totalTeaCostPerHour,
        efficiencyMultiplier,
        excludeSellTax: profitData.excludeSellTax,
        prosperityCoinsPerAction: profitData.prosperityCoinsPerAction || 0,
    });
    const totalRevenue = Math.round(totals.totalRevenue);
    const totalMarketTax = Math.round(totals.totalMarketTax);
    const totalCosts = Math.round(totals.totalCosts);
    const totalProfit = Math.round(totals.totalProfit);

    const detailsContent = document.createElement('div');

    // Revenue Section
    const revenueDiv = document.createElement('div');
    const revenueLabel = revenueMissing
        ? '-- ⚠'
        : revenueEstimated
          ? `${formatLargeNumber(totalRevenue)} ⚠`
          : formatLargeNumber(totalRevenue);
    revenueDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_PROFIT}; margin-bottom: 4px;">Revenue: ${revenueLabel}</div>`;

    // Primary Outputs subsection
    const primaryOutputContent = document.createElement('div');
    const totalBaseItems = totals.totalBaseItems;
    const totalBaseRevenue = totals.totalBaseRevenue;
    const baseOutputLine = document.createElement('div');
    baseOutputLine.style.marginLeft = '8px';
    const baseOutputMissingNote = getMissingPriceIndicator(
        profitData.outputPriceMissing || profitData.outputPriceEstimated
    );
    baseOutputLine.textContent = `• ${profitData.itemName} (Base): ${totalBaseItems.toFixed(2)} items @ ${formatWithSeparator(Math.round(profitData.outputPrice))}${baseOutputMissingNote} each → ${formatLargeNumber(Math.round(totalBaseRevenue))}`;
    primaryOutputContent.appendChild(baseOutputLine);

    if (profitData.gourmetBonus > 0) {
        const totalGourmetItems = totals.totalGourmetItems;
        const totalGourmetRevenue = totals.totalGourmetRevenue;
        const gourmetLine = document.createElement('div');
        gourmetLine.style.marginLeft = '8px';
        gourmetLine.textContent = `• ${profitData.itemName} (Gourmet +${formatPercentage(profitData.gourmetBonus, 1)}): ${totalGourmetItems.toFixed(2)} items @ ${formatWithSeparator(Math.round(profitData.outputPrice))}${baseOutputMissingNote} each → ${formatLargeNumber(Math.round(totalGourmetRevenue))}`;
        primaryOutputContent.appendChild(gourmetLine);
    }

    const primaryRevenue = totals.totalBaseRevenue + totals.totalGourmetRevenue;
    const primaryOutputLabel =
        outputMissing && !outputEstimated
            ? '-- ⚠'
            : outputEstimated
              ? `${formatLargeNumber(Math.round(primaryRevenue))} ⚠`
              : formatLargeNumber(Math.round(primaryRevenue));
    const gourmetLabel =
        profitData.gourmetBonus > 0 ? ` (${formatPercentage(profitData.gourmetBonus, 1)} gourmet)` : '';
    const primaryOutputSection = createCollapsibleSection(
        '',
        `Primary Outputs: ${primaryOutputLabel}${gourmetLabel}`,
        null,
        primaryOutputContent,
        false,
        1
    );

    revenueDiv.appendChild(primaryOutputSection);

    // Bonus Drops subsections
    const essenceDrops = bonusDrops.filter((drop) => drop.type === 'essence');
    const rareFinds = bonusDrops.filter((drop) => drop.type === 'rare_find');

    // Essence Drops subsection
    let essenceSection = null;
    if (essenceDrops.length > 0) {
        const essenceContent = document.createElement('div');
        for (const drop of essenceDrops) {
            const dropsPerAction =
                drop.dropsPerAction ?? calculateProfitPerAction(drop.dropsPerHour, profitData.actionsPerHour);
            const revenuePerAction =
                drop.revenuePerAction ?? calculateProfitPerAction(drop.revenuePerHour, profitData.actionsPerHour);
            const totalDrops = dropsPerAction * actionsCount;
            const totalRevenueLine = revenuePerAction * actionsCount;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${totalDrops.toFixed(2)} drops (${dropRatePct}) → ${formatLargeNumber(Math.round(totalRevenueLine))}`;
            essenceContent.appendChild(line);
        }

        const essenceRevenue = essenceDrops.reduce((sum, drop) => {
            const revenuePerAction =
                drop.revenuePerAction ?? calculateProfitPerAction(drop.revenuePerHour, profitData.actionsPerHour);
            return sum + revenuePerAction * actionsCount;
        }, 0);
        const essenceRevenueLabel = formatMissingLabel(bonusMissing, formatLargeNumber(Math.round(essenceRevenue)));
        const essenceFindBonus = profitData.bonusRevenue?.essenceFindBonus || 0;
        essenceSection = createCollapsibleSection(
            '',
            `Essence Drops: ${essenceRevenueLabel} (${essenceDrops.length} item${essenceDrops.length !== 1 ? 's' : ''}, ${essenceFindBonus.toFixed(2)}% essence find)`,
            null,
            essenceContent,
            false,
            1
        );
    }

    // Rare Finds subsection
    let rareFindSection = null;
    if (rareFinds.length > 0) {
        const rareFindContent = document.createElement('div');
        for (const drop of rareFinds) {
            const dropsPerAction =
                drop.dropsPerAction ?? calculateProfitPerAction(drop.dropsPerHour, profitData.actionsPerHour);
            const revenuePerAction =
                drop.revenuePerAction ?? calculateProfitPerAction(drop.revenuePerHour, profitData.actionsPerHour);
            const totalDrops = dropsPerAction * actionsCount;
            const totalRevenueLine = revenuePerAction * actionsCount;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const dropRatePct = formatPercentage(drop.dropRate, drop.dropRate < 0.01 ? 3 : 2);
            line.textContent = `• ${drop.itemName}: ${totalDrops.toFixed(2)} drops (${dropRatePct}) → ${formatLargeNumber(Math.round(totalRevenueLine))}`;
            rareFindContent.appendChild(line);
        }

        const rareFindRevenue = rareFinds.reduce((sum, drop) => {
            const revenuePerAction =
                drop.revenuePerAction ?? calculateProfitPerAction(drop.revenuePerHour, profitData.actionsPerHour);
            return sum + revenuePerAction * actionsCount;
        }, 0);
        const rareFindRevenueLabel = formatMissingLabel(bonusMissing, formatLargeNumber(Math.round(rareFindRevenue)));
        const rareFindSummary = formatRareFindBonusSummary(profitData.bonusRevenue);
        rareFindSection = createCollapsibleSection(
            '',
            `Rare Finds: ${rareFindRevenueLabel} (${rareFinds.length} item${rareFinds.length !== 1 ? 's' : ''}, ${rareFindSummary})`,
            null,
            rareFindContent,
            false,
            1
        );
    }

    if (essenceSection) {
        revenueDiv.appendChild(essenceSection);
    }
    if (rareFindSection) {
        revenueDiv.appendChild(rareFindSection);
    }

    // Costs Section
    const costsDiv = document.createElement('div');
    const costsLabel = costsMissing
        ? '-- ⚠'
        : costsEstimated
          ? `${formatLargeNumber(totalCosts)} ⚠`
          : formatLargeNumber(totalCosts);
    costsDiv.innerHTML = `<div style="font-weight: 500; color: ${config.COLOR_TOOLTIP_LOSS}; margin-top: 12px; margin-bottom: 4px;">Costs: ${costsLabel}</div>`;

    // Material Costs subsection
    const materialCostsContent = document.createElement('div');
    if (profitData.materialCosts && profitData.materialCosts.length > 0) {
        for (const material of profitData.materialCosts) {
            const totalMaterial = material.amount * actionsCount;
            const totalMaterialCost = material.totalCost * actionsCount;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';

            let materialText = `• ${material.itemName}: ${totalMaterial.toFixed(2)} items`;

            // Add Artisan reduction info if present
            if (profitData.artisanBonus > 0 && material.baseAmount && material.amount !== material.baseAmount) {
                const baseTotalAmount = material.baseAmount * actionsCount;
                materialText += ` (${baseTotalAmount.toFixed(2)} base -${formatPercentage(profitData.artisanBonus, 1)} 🍵)`;
            }

            const missingPriceNote = getMissingPriceIndicator(material.missingPrice);
            const customPriceNote = material.customPrice ? ' *' : '';
            materialText += ` @ ${formatWithSeparator(Math.round(material.askPrice))}${missingPriceNote}${customPriceNote} → ${formatLargeNumber(Math.round(totalMaterialCost))}`;

            line.textContent = materialText;
            materialCostsContent.appendChild(line);
        }
    }

    const totalMaterialCost = totals.totalMaterialCost;
    const materialCostsLabel = formatMissingLabel(materialMissing, formatLargeNumber(Math.round(totalMaterialCost)));
    const materialCostsSection = createCollapsibleSection(
        '',
        `Material Costs: ${materialCostsLabel} (${profitData.materialCosts?.length || 0} material${profitData.materialCosts?.length !== 1 ? 's' : ''})`,
        null,
        materialCostsContent,
        false,
        1
    );

    // Tea Costs subsection
    const teaCostsContent = document.createElement('div');
    if (profitData.teaCosts && profitData.teaCosts.length > 0) {
        for (const tea of profitData.teaCosts) {
            const totalDrinks = tea.drinksPerHour * totals.hoursNeeded;
            const totalTeaCost = tea.totalCost * totals.hoursNeeded;
            const line = document.createElement('div');
            line.style.marginLeft = '8px';
            const missingPriceNote = getMissingPriceIndicator(tea.missingPrice);
            line.textContent = `• ${tea.itemName}: ${totalDrinks.toFixed(2)} drinks @ ${formatWithSeparator(Math.round(tea.pricePerDrink))}${missingPriceNote} → ${formatLargeNumber(Math.round(totalTeaCost))}`;
            teaCostsContent.appendChild(line);
        }
    }

    const totalTeaCost = totals.totalTeaCost;
    const teaCount = profitData.teaCosts?.length || 0;
    const teaCostsLabel = formatMissingLabel(teaMissing, formatLargeNumber(Math.round(totalTeaCost)));
    const teaCostsSection = createCollapsibleSection(
        '',
        `Drink Costs: ${teaCostsLabel} (${teaCount} drink${teaCount !== 1 ? 's' : ''})`,
        null,
        teaCostsContent,
        false,
        1
    );

    costsDiv.appendChild(materialCostsSection);
    costsDiv.appendChild(teaCostsSection);

    // Market Tax subsection
    const marketTaxContent = document.createElement('div');
    const marketTaxLine = document.createElement('div');
    marketTaxLine.style.marginLeft = '8px';
    const marketTaxLabel = marketTaxMissing
        ? '-- ⚠'
        : marketTaxEstimated
          ? `${formatLargeNumber(totalMarketTax)} ⚠`
          : formatLargeNumber(totalMarketTax);
    marketTaxLine.textContent = marketTaxLineText(profitData, marketTaxLabel);
    marketTaxContent.appendChild(marketTaxLine);

    const marketTaxHeader = marketTaxLabel;
    const marketTaxSection = createCollapsibleSection(
        '',
        marketTaxSectionTitle(profitData, marketTaxHeader),
        null,
        marketTaxContent,
        false,
        1
    );

    costsDiv.appendChild(marketTaxSection);

    // Assemble breakdown
    detailsContent.appendChild(revenueDiv);
    appendProsperityLine(detailsContent, profitData, formatLargeNumber(Math.round(totals.totalProsperityCoins)));
    detailsContent.appendChild(costsDiv);

    // Add Net Profit at top
    const topLevelContent = document.createElement('div');
    const profitColor = netMissing ? config.SCRIPT_COLOR_ALERT : totalProfit >= 0 ? '#4ade80' : config.COLOR_LOSS;
    const netProfitLine = document.createElement('div');
    netProfitLine.style.cssText = `
        font-weight: 500;
        color: ${profitColor};
        margin-bottom: 8px;
    `;
    netProfitLine.textContent = netMissing
        ? 'Net Profit: -- ⚠'
        : netEstimated
          ? `Net Profit: ${formatLargeNumber(totalProfit)} ⚠`
          : `Net Profit: ${formatLargeNumber(totalProfit)}`;
    topLevelContent.appendChild(netProfitLine);
    if (profitData.excludeSellTax) topLevelContent.appendChild(buildSellTaxExcludedWarning());

    const revenueDisplay = revenueMissing
        ? '-- ⚠'
        : revenueEstimated
          ? `${formatLargeNumber(totalRevenue)} ⚠`
          : formatLargeNumber(totalRevenue);
    const costsDisplay = costsMissing
        ? '-- ⚠'
        : costsEstimated
          ? `${formatLargeNumber(totalCosts)} ⚠`
          : formatLargeNumber(totalCosts);
    const actionsSummary = `Revenue: ${revenueDisplay} | Costs: ${costsDisplay}`;
    const actionsBreakdownSection = createCollapsibleSection('', actionsSummary, null, detailsContent, false, 1);
    topLevelContent.appendChild(actionsBreakdownSection);

    const mainSection = createCollapsibleSection(
        '📋',
        `${formatWithSeparator(actionsCount)} actions breakdown`,
        null,
        topLevelContent,
        false,
        0
    );
    mainSection.className = 'mwi-collapsible-section mwi-actions-breakdown';

    return mainSection;
}
