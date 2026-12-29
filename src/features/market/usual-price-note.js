/**
 * The item tooltip's note under a profit line that rests on an output priced well above its usual price: how far
 * above, and what the line would read at usual prices.
 *
 * It is only a note. No figure, ranking or price changes, and nothing is looked up: the usual price is the one
 * `market-liquidity.js` reads off the history rows it already fetched for the item's traded volume.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { cachedItemVolume, liquidityCapEnabled } from '../../utils/liquidity-cap.js';
import { getItemPrice, getItemPriceInfo } from '../../utils/market-data.js';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import { retransmuteClockPlan, retransmutePlanSells } from '../../utils/retransmute-value.js';
import { formatKMB } from '../../utils/formatters.js';
import { escapeHtml } from '../../utils/html-escape.js';

/** How far over its usual price an output has to be priced to be called out */
export const USUAL_PREMIUM_MIN = 0.25;
/** How much of the profit per action has to go at usual prices (or all of it and more) for that to matter */
export const USUAL_PROFIT_DROP_MIN = 0.2;
/** A usual price measured longer ago than this says nothing: the volume cache lasts the whole session */
export const USUAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const COIN_HRID = '/items/coin';

/**
 * A check that the character a block was first drawn for is still the one loaded.
 * @returns {() => boolean}
 */
export function characterGuard() {
    const current = () => dataManager.getCurrentCharacterId?.() ?? null;
    const owner = current();
    return () => current() === owner;
}

/** No note without the volume cap (so for an Iron Cow) or with history off */
function notesOn() {
    return liquidityCapEnabled() && config.getSetting('market_pooledHistory') === true;
}

/**
 * Whether an item's sale is at a market price: never coins, an untradable or openable item, a price the player set
 * by hand (their own) or one estimated from the value map (no offer anyone made).
 */
function soldAtMarket(itemHrid) {
    const details = dataManager.getItemDetails(itemHrid);
    if (itemHrid === COIN_HRID || details?.isTradable !== true || details.isOpenable) return false;
    const { source, estimated } = getItemPriceInfo(itemHrid, { context: 'profit', side: 'sell' });
    return source !== 'custom' && !estimated;
}

/**
 * What the history says is usual for an item.
 * @param {string} itemHrid
 * @returns {{price: number|null}|null} Null when not measured, or measured too long ago; `price` is null for an
 *   item that was measured and trades too little to have a usual price
 */
function usualReading(itemHrid) {
    const measured = cachedItemVolume(itemHrid, 0);
    if (!(Date.now() - measured?.usualAt <= USUAL_MAX_AGE_MS)) return null;
    return { price: measured.usualPrice > 0 ? measured.usualPrice : null };
}

/**
 * The sales priced well above usual, one entry an item, the one that costs most at its usual price first.
 * @param {Array<{itemHrid: string, unitsPerHour: number, price: number}>} sales - `price` is before tax
 * @returns {Array<{itemHrid: string, usual: number, premium: number, loss: number}>|null} `loss` is the revenue an
 *   hour that goes at the usual price. Null when any market sale has no reading: it may be inflated too, and a
 *   figure "at usual prices" that left it as listed would read too high
 */
function inflatedSales(sales) {
    if (!notesOn()) return null;
    const found = new Map();
    for (const { itemHrid, unitsPerHour, price } of sales) {
        if (!(unitsPerHour > 0) || !(price > 0) || !soldAtMarket(itemHrid)) continue;
        const reading = usualReading(itemHrid);
        if (!reading) return null;
        const usual = reading.price;
        if (usual === null || price < usual * (1 + USUAL_PREMIUM_MIN)) continue;
        const loss = unitsPerHour * (calculatePriceAfterTax(price) - calculatePriceAfterTax(usual));
        const entry = found.get(itemHrid) ?? { itemHrid, usual, premium: price / usual - 1, loss: 0 };
        entry.loss += loss;
        found.set(itemHrid, entry);
    }
    return [...found.values()].filter((entry) => entry.loss > 0).sort((a, b) => b.loss - a.loss);
}

/** Whether a profit that reads `before` and would read `after` at usual prices is another answer */
function changesAnswer(before, after) {
    return before > 0 && Number.isFinite(after) && (after < 0 || before - after >= before * USUAL_PROFIT_DROP_MIN);
}

function noteHtml(inflated, after, unit) {
    const [worst] = inflated;
    const name = dataManager.getItemDetails(worst.itemHrid)?.name || worst.itemHrid.split('/').pop();
    const more = inflated.length > 1 ? `, +${inflated.length - 1} more` : '';
    const text =
        `${name} is priced ${Math.round(worst.premium * 100)}% above usual${more}. ` +
        `At usual prices: ${formatKMB(after)}/${unit}`;
    return (
        '<div class="mwi-usual-price-note" style="opacity: 0.7; font-size: 0.9em; margin-left: 10px;" ' +
        `title="Usual: the median price traded over the last 3 days. The figures above are unchanged.">` +
        `${escapeHtml(text)}</div>`
    );
}

/** A calculator result's sold outputs: never itself, an estimate, a shop value or an assumed cape */
function alchemySales(result) {
    const notSold = new Set([
        result.itemHrid,
        ...(result.estimatedOutputs ?? []),
        ...(result.assumedCapes ?? []).map((cape) => cape.itemHrid),
    ]);
    return (result.dropRevenues ?? [])
        .filter((drop) => !drop.isSelfReturn && !drop.isShopValued && !notSold.has(drop.itemHrid))
        .map((drop) => ({ itemHrid: drop.itemHrid, unitsPerHour: drop.dropsPerHour, price: drop.price }));
}

/** Whether a result's figure is whole and sells what it makes */
function sellsWhole(result) {
    return (
        Boolean(result) &&
        !result.excludeSellTax &&
        !result.hasMissingPrices &&
        !(result.unpricedOutputs?.length > 0) &&
        result.actionsPerHour > 0
    );
}

/** The usual-price note of one alchemy profit row, or '' */
export function alchemyUsualNote(result) {
    try {
        if (!sellsWhole(result)) return '';
        const inflated = inflatedSales(alchemySales(result));
        if (!inflated?.length) return '';
        const before = result.profitPerHour / result.actionsPerHour;
        const after = before - inflated.reduce((sum, entry) => sum + entry.loss, 0) / result.actionsPerHour;
        return changesAnswer(before, after) ? noteHtml(inflated, after, 'action') : '';
    } catch (error) {
        console.error('[UsualPriceNote] Alchemy note failed:', error);
        return '';
    }
}

/** The usual-price note of an "Instead of selling" transmute line, on its gain per unit held, or '' */
export function sellRouteUsualNote(route) {
    try {
        const result = route?.result;
        if (!result || route.partlyUnpriced || !(result.actionsPerHour > 0)) return '';
        // The route sells every output, whatever the personal-use switch says of the calculator's own figure
        const inflated = inflatedSales(alchemySales(result));
        if (!inflated?.length) return '';
        const bulk = result.requirementCosts?.[0]?.count || 1;
        const loss = inflated.reduce((sum, entry) => sum + entry.loss, 0) / result.actionsPerHour / bulk;
        const after = route.margin - loss;
        return changesAnswer(route.margin, after) ? noteHtml(inflated, after, 'unit') : '';
    } catch (error) {
        console.error('[UsualPriceNote] Instead-of-selling note failed:', error);
        return '';
    }
}

/** `result` with the sales of `caps`' items at those prices: revenue and profit come down, nothing else moves */
function atPrices(result, caps) {
    let loss = 0;
    let dropLoss = 0;
    const dropRevenues = result.dropRevenues.map((drop) => {
        const cap = caps.get(drop.itemHrid);
        if (!(cap > 0) || drop.isSelfReturn || !(drop.price > cap)) return drop;
        const off = drop.dropsPerHour * (calculatePriceAfterTax(drop.price) - calculatePriceAfterTax(cap));
        loss += off;
        if (!drop.isEssence && !drop.isRare) dropLoss += off;
        return { ...drop, price: cap, revenuePerHour: drop.revenuePerHour - off };
    });
    return {
        ...result,
        dropRevenues,
        profitPerHour: result.profitPerHour - loss,
        netProfitPerAttempt: result.netProfitPerAttempt - dropLoss / result.actionsPerHour,
    };
}

/**
 * The usual-price note of a Retransmute line, or ''. The plan is worked out again with every inflated book it reaches
 * held to its usual price, the ones it retransmutes too (at usual prices it may sell them instead), so what is worth
 * retransmuting is decided at those prices.
 * @param {Object|null} figure - `buildRetransmuteTooltipFigure`'s answer
 * @param {{key?: string, plan?: Object}} [solved] - The tooltip's own memory of that second solve, so a redraw with
 *   the same item, prices, plan and readings does not run it again. It goes with the tooltip
 */
export function retransmuteUsualNote(figure, solved = {}) {
    try {
        const plain = figure?.plain;
        if (!sellsWhole(plain) || figure.partial) return '';
        const listed = new Map(alchemySales(plain).map((sale) => [sale.itemHrid, sale.price]));
        const excluded = new Set([plain.itemHrid, ...(plain.estimatedOutputs ?? [])]);
        const priceOf = (itemHrid) =>
            listed.get(itemHrid) ?? getItemPrice(itemHrid, { context: 'profit', side: 'sell' });
        const planSales = (result, plan) =>
            (retransmutePlanSells(result, plan) ?? [])
                .filter((sold) => !excluded.has(sold.itemHrid))
                .map((sold) => ({ ...sold, price: priceOf(sold.itemHrid) }));
        const inflated = inflatedSales(planSales(plain, figure.plan));
        if (!inflated?.length) return '';
        const caps = new Map(inflated.map((entry) => [entry.itemHrid, entry.usual]));
        for (const { itemHrid, action } of figure.plan.policy ?? []) {
            // The hovered item's book is also its buy price, and a copy coming back is no sale: never held
            if (itemHrid === plain.itemHrid || !soldAtMarket(itemHrid)) continue;
            const reading = usualReading(itemHrid);
            // A book retransmuted at listed prices may be sold at usual ones: unmeasured, it could not be held
            if (!reading) {
                if (action === 'retransmute') return '';
                continue;
            }
            const usual = reading.price;
            if (usual !== null && priceOf(itemHrid) >= usual * (1 + USUAL_PREMIUM_MIN)) caps.set(itemHrid, usual);
        }
        const lowered = atPrices(plain, caps);
        const key = JSON.stringify([
            plain.itemHrid,
            plain.actionsPerHour,
            plain.profitPerHour,
            figure.perAction,
            plain.dropRevenues.map((drop) => [drop.itemHrid, drop.price, drop.dropsPerHour]),
            figure.plan.policy,
            [...caps],
        ]);
        if (solved.key !== key) {
            solved.plan = retransmuteClockPlan(lowered, {}, { sellCaps: caps });
            solved.key = key;
        }
        const plan = solved.plan;
        if (plan?.status !== 'ok' || plan.partial) return '';
        // What it sells only at usual prices has to be measured as well
        if (plan.differs && !inflatedSales(planSales(lowered, plan))) return '';
        const after = plan.differs ? plan.clockPerAction : lowered.profitPerHour / lowered.actionsPerHour;
        return changesAnswer(figure.perAction, after) ? noteHtml(inflated, after, 'action') : '';
    } catch (error) {
        console.error('[UsualPriceNote] Retransmute note failed:', error);
        return '';
    }
}

/**
 * The usual-price note of the craft profit line, or '', per hour like the line and held to the market as it is.
 * @param {Object} profitData
 * @param {(data: Object) => {profitPerHour: number}} shownHour - The line's own hourly figure for a result
 */
export function craftUsualNote(profitData, shownHour) {
    try {
        const data = profitData;
        // An estimated or missing output price, a partial figure or an enhanced output says nothing sure enough
        if (!data || data.excludeSellTax || data.hasMissingPrices || data.outputPriceMissing) return '';
        if (data.outputPriceEstimated || data.outputVariants?.length) return '';
        const repeats = data.efficiencyMultiplier > 0 ? data.efficiencyMultiplier : 1;
        const actions = data.actionsPerHour * repeats;
        if (!(actions > 0)) return '';
        const sales = [
            {
                itemHrid: data.itemHrid,
                unitsPerHour: (data.itemsPerHour || 0) + (data.gourmetBonusItems || 0),
                price: data.outputPrice,
            },
            ...(data.bonusRevenue?.bonusDrops ?? [])
                .filter((drop) => !drop.taxExempt)
                .map((drop) => ({
                    itemHrid: drop.itemHrid,
                    unitsPerHour: drop.dropsPerHour * repeats,
                    price: drop.priceEach,
                })),
        ];
        const inflated = inflatedSales(sales);
        if (!inflated?.length) return '';
        const before = data.profitPerHour / actions;
        const loss = inflated.reduce((sum, entry) => sum + entry.loss, 0);
        const after = before - loss / actions;
        if (!changesAnswer(before, after)) return '';
        // The cap's share does not depend on the price, so the line's own bound holds this figure the same way
        const hour = shownHour({ ...data, profitPerHour: data.profitPerHour - loss }).profitPerHour;
        return noteHtml(inflated, hour, 'hr');
    } catch (error) {
        console.error('[UsualPriceNote] Craft note failed:', error);
        return '';
    }
}
