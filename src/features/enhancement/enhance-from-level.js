/**
 * "Buy a +N and enhance it" for the XP/hr calculator's "Enhance any item" box: what the run from +N to the
 * target costs on the cheapest plan, what it sells for, and how often it pays. No DOM here; the panel renders
 * the HTML this builds.
 */

import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import {
    blessedMirrorChance,
    calculateEnhancement,
    costExceedanceProbability,
    costStats,
    protectionKeepChance,
} from '../../utils/enhancement-calculator.js';
import { MIN_PROTECT_FROM, sweepProtectFrom } from '../../utils/enhancement-protect-sweep.js';
import { perAttemptMaterialCost, priceProtection } from '../../utils/enhancement-input-pricing.js';
import { ENHANCEMENT_SOLVER_MAX_LEVEL } from '../../utils/game-maximums.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import { capProfitRate, liquidityMarkerHtml } from '../../utils/liquidity-cap.js';
import { describeEnhancementSource } from './enhancement-params-source.js';
import { formatKMB, formatLargeNumber, parseKMB, timeReadable } from '../../utils/formatters.js';
import { escapeHtml } from '../../utils/html-escape.js';

/**
 * Read the "from +", "to +" and "paid" boxes.
 * @param {{from: string, to: string, paid: string}} raw - What is typed
 * @returns {{from: number, to?: number, paid?: number|null}|{error: string}} `from` 0 means the ordinary +0
 *   route, and nothing else is read
 */
export function readFromLevelInputs({ from, to, paid }) {
    const fromText = String(from ?? '').trim();
    if (fromText === '') return { from: 0 };
    const start = Number(fromText);
    if (!Number.isInteger(start) || start < 0)
        return { error: 'The "from +" level must be a whole number, 0 or more.' };
    if (start === 0) return { from: 0 };

    const wanted = parseInt(to, 10);
    if (!Number.isInteger(wanted) || wanted < 1) return { error: 'Enter a "to +" target level.' };
    const target = Math.min(ENHANCEMENT_SOLVER_MAX_LEVEL, wanted);
    if (start >= target) return { error: `The "from +" level must be below the target (+${target}).` };

    const paidText = String(paid ?? '').trim();
    if (paidText === '') return { from: start, to: target, paid: null };
    const price = parseKMB(paidText);
    if (!(price > 0)) return { error: 'The paid price is not a price. Try 12.5M, or leave it blank.' };
    return { from: start, to: target, paid: price };
}

/**
 * The chance of reaching the target without one failed attempt. Blessed Tea can turn a success into +2, so
 * this walks the levels instead of multiplying every rate.
 * @param {number[]} rates - Success chance (0..1) of the attempt made at level i
 * @param {number} from - Start level
 * @param {number} to - Target level
 * @param {number} blessedChance - Chance a success jumps two levels
 * @returns {number} Probability in [0, 1]
 */
export function noFailureChance(rates, from, to, blessedChance = 0) {
    const chance = new Array(to + 1).fill(0);
    chance[to] = 1;
    for (let level = to - 1; level >= from; level--) {
        const jump = chance[Math.min(level + 2, to)];
        chance[level] = rates[level] * ((1 - blessedChance) * chance[level + 1] + blessedChance * jump);
    }
    return chance[from];
}

/**
 * Cost, sale and odds of enhancing a bought +from item to +to.
 * @param {string} itemHrid - Item
 * @param {number} from - Start level, 1 or more
 * @param {number} to - Target level, above `from`
 * @param {Object} config - Enhancing parameters, from enhancementParamsFor()
 * @param {{paidPrice?: number|null}} [options] - What the player paid for the +from item; else the ask is used
 * @returns {Object|null} null when the item cannot be enhanced or the plan cannot be solved
 */
export function calculateFromLevel(itemHrid, from, to, config, { paidPrice = null } = {}) {
    const itemDetails = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid];
    if (!itemDetails?.enhancementCosts?.length) return null;

    // Only the typed price or a real ask at exactly this level: never a bid, an estimate or another level
    const quote = paidPrice > 0 ? null : marketAPI.getPrice(itemHrid, from);
    const ask = quote?.askEstimated ? null : quote?.ask;
    const startPrice = paidPrice > 0 ? paidPrice : ask > 0 ? ask : null;
    const startSource = paidPrice > 0 ? 'paid' : startPrice === null ? null : 'ask';

    const materials = perAttemptMaterialCost(itemDetails, { mode: 'ask' });
    const protection = priceProtection(itemHrid, { mode: 'ask' });
    const chain = {
        enhancingLevel: config.enhancingLevel,
        toolBonus: config.toolBonus || 0,
        speedBonus: config.speedBonus || 0,
        itemLevel: itemDetails.itemLevel || 1,
        blessedTea: config.teas.blessed,
        guzzlingBonus: config.guzzlingBonus,
        blessedTeaBonus: config.blessedTeaBonus,
        conservation: protectionKeepChance(config.conservation, null),
    };
    const fixedCost = startPrice || 0;
    const { rows, cheapestIndex } = sweepProtectFrom({
        chain,
        targetLevel: to,
        startLevel: from,
        materialCostPerAttempt: materials.cost,
        fixedCost,
        protectionOptions: protection.price > 0 ? [{ itemHrid: protection.itemHrid, price: protection.price }] : [],
    });
    const row = rows[cheapestIndex];
    if (!row) return null;

    const run = calculateEnhancement({ ...chain, targetLevel: to, startLevel: from, protectFrom: row.protectFrom });
    const protectionCost = row.protections * row.protectionPrice;
    const stats = costStats(run, {
        costPerAttempt: materials.cost + (run.attempts > 0 ? protectionCost / run.attempts : 0),
        fixedCost,
    });

    // A protect-from level is only ever used above the lowest one, so below that no protection price is needed
    const protectionUnpriced = !(protection.price > 0) && to > MIN_PROTECT_FROM;
    const floor = Boolean(
        materials.hasMissingPrices || materials.hasPartialPrices || (row.protections > 0 && protection.partial)
    );

    const sell = getItemPriceInfo(itemHrid, { enhancementLevel: to, context: 'profit', side: 'sell' });
    const sale =
        sell.price > 0
            ? {
                  price: sell.price,
                  afterTax: calculatePriceAfterTax(sell.price),
                  source: sell.source,
                  estimated: Boolean(sell.estimated),
              }
            : null;

    const whole = !floor && !protectionUnpriced && startPrice !== null && sale !== null;
    const profit = whole ? sale.afterTax - stats.expected : null;

    return {
        itemHrid,
        from,
        to,
        startPrice,
        startSource,
        protectFrom: row.protectFrom,
        protectionItemHrid: row.protectFrom > 0 ? row.itemHrid : null,
        protectionUnpriced,
        floor,
        attempts: row.attempts,
        protections: row.protections,
        time: row.time,
        enhancingCost: stats.expected - fixedCost,
        totalCost: startPrice === null ? null : stats.expected,
        sale,
        profit,
        profitPerHour: whole && row.time > 0 ? profit / (row.time / 3600) : null,
        profitChance: whole ? 1 - costExceedanceProbability(stats, sale.afterTax) : null,
        noFailureChance: noFailureChance(
            run.successRates.map((rate) => rate.actualRate / 100),
            from,
            to,
            blessedMirrorChance(config)
        ),
        paramsNote: describeEnhancementSource(config).detail,
    };
}

function percent(chance) {
    if (chance > 0 && chance < 0.001) return 'under 0.1%';
    if (chance < 1 && chance > 0.999) return 'over 99.9%';
    return `${(chance * 100).toFixed(1)}%`;
}

const SALE_SOURCES = {
    custom: 'your custom price',
    value: 'an estimate, nothing listed',
    vendor: 'vendor value',
    coinify: 'coinify value',
};

/**
 * Bound the profit per hour by how fast the target level sells, as the ranking table does, and, when the +from
 * item is bought at the ask, by how many of those trade: each run needs one. The profit per item and the chances
 * are left alone.
 * @param {Object} data - From {@link calculateFromLevel}
 * @returns {Promise<Object>} A copy carrying `hourly`: `{profitPerHour, limit, volumeUnknown}`
 */
export async function capFromLevelRate(data) {
    const hourly = { profitPerHour: data.profitPerHour, limit: null, volumeUnknown: false };
    if (data.profitPerHour > 0) {
        try {
            const capped = await capProfitRate({
                goldPerHour: data.profitPerHour,
                sells: [{ itemHrid: data.itemHrid, enhancementLevel: data.to, unitsPerHour: 3600 / data.time }],
                // A typed price is one the player already paid or names, so the market's supply says nothing of it
                buys:
                    data.startSource === 'ask'
                        ? [{ itemHrid: data.itemHrid, enhancementLevel: data.from, unitsPerHour: 3600 / data.time }]
                        : [],
            });
            if (capped.capped) Object.assign(hourly, { profitPerHour: capped.goldPerHour, limit: capped.limit });
            hourly.volumeUnknown = Boolean(capped.unmeasured?.length);
        } catch (error) {
            console.error('[XPHCalculator] Bounding profit by market volume failed:', error);
        }
    }
    return { ...data, hourly };
}

/** The hourly part of the profit line; a placeholder until {@link capFromLevelRate} has answered */
function hourlyHTML({ profitPerHour, hourly }) {
    if (profitPerHour === null) return '';
    if (!hourly) return ', checking market volume…';
    const rounded = Math.round(hourly.profitPerHour);
    const text = hourly.limit && rounded === 0 ? '~0' : formatKMB(rounded);
    const marker = hourly.limit ? ` · ${liquidityMarkerHtml(hourly.limit, { compact: true })}` : '';
    return `, ${text}/hr${marker}${hourly.volumeUnknown ? ' (volume unknown)' : ''}`;
}

/**
 * @param {Object} data - From {@link calculateFromLevel}
 * @param {Object} colors - { loss, profit } CSS colors
 * @returns {string} HTML, laid out like the +0 route's section
 */
export function buildFromLevelHTML(data, colors) {
    const items = dataManager.getInitClientData()?.itemDetailMap || {};
    const name = (hrid) => escapeHtml(items[hrid]?.name || hrid);
    const { from, to } = data;
    const warn = (text) => `<div style="color:${colors.loss};">${text}</div>`;
    const floorMark = data.floor ? 'at least ' : '';
    const lines = [];

    if (data.startSource === null) {
        lines.push(warn(`Nobody is selling a +${from}. Type what you would pay in the "paid" box.`));
    } else {
        const where = data.startSource === 'paid' ? 'your price' : 'lowest ask';
        lines.push(`<div>+${from} item: ${formatLargeNumber(Math.round(data.startPrice))} (${where})</div>`);
    }

    if (data.protectFrom === 0) {
        lines.push('<div>Cheapest expected cost: no protection</div>');
    } else {
        const item = data.protectionItemHrid ? name(data.protectionItemHrid) : 'protection';
        lines.push(`<div>Cheapest expected cost: protect from +${data.protectFrom} with ${item}</div>`);
    }
    lines.push(`<div>Expected Attempts: ${formatLargeNumber(data.attempts.toFixed(1))}</div>`);
    if (data.protectFrom > 0) {
        lines.push(`<div>Expected protections used: ${formatLargeNumber(data.protections.toFixed(1))}</div>`);
    }
    lines.push(`<div>Time: ~${timeReadable(data.time)}</div>`);
    lines.push(
        `<div>Enhancing cost: ${floorMark}${formatLargeNumber(Math.round(data.enhancingCost))}` +
            `${data.totalCost === null ? ` (without the +${from} item)` : ''}</div>`
    );
    if (data.totalCost !== null) {
        lines.push(
            `<div style="font-weight:bold;">Total with item: ${floorMark}` +
                `${formatLargeNumber(Math.round(data.totalCost))}</div>`
        );
    }
    if (data.floor) lines.push(warn('Some inputs have no price; costs are understated.'));
    if (data.protectionUnpriced) {
        lines.push(warn('No protection item has a price, so only the unprotected plan could be priced.'));
    }

    if (!data.sale) {
        lines.push(warn(`A +${to} has no price, so no profit can be shown.`));
    } else {
        const source = SALE_SOURCES[data.sale.source] || 'market, your Sell setting';
        lines.push(
            `<div style="margin-top:4px;">+${to} sale price: ${formatLargeNumber(Math.round(data.sale.price))} ` +
                `(${source}), ${formatLargeNumber(Math.round(data.sale.afterTax))} after tax</div>`
        );
    }
    if (data.profit !== null) {
        const color = data.profit >= 0 ? colors.profit : colors.loss;
        lines.push(
            `<div style="color:${color};">Expected profit: ${formatKMB(Math.round(data.profit))} per item` +
                hourlyHTML(data) +
                '</div>'
        );
        const odds = percent(data.profitChance);
        const about = /^\d/.test(odds) ? 'about ' : '';
        lines.push(`<div>Chance a run ends in profit: ${about}${odds}</div>`);
    }
    lines.push(`<div>${percent(data.noFailureChance)} chance of reaching +${to} with no failure</div>`);
    lines.push(`<div style="opacity:0.6; font-size:0.85em;">Philosopher's Mirror routes are not included.</div>`);
    if (data.paramsNote) {
        lines.push(`<div style="margin-top:4px; font-size:0.8em; opacity:0.6;">${escapeHtml(data.paramsNote)}</div>`);
    }

    return (
        '<div style="padding-top:4px;">' +
        `<div style="font-weight:bold; margin-bottom:4px;">ENHANCE A BOUGHT ITEM (+${from} → +${to})</div>` +
        `<div style="font-size:0.9em; margin-left:8px;">${lines.join('')}</div></div>`
    );
}
