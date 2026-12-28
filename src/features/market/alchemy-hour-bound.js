/**
 * One alchemy hourly figure, held to what the market trades. The item tooltip's rows and the Alchemy Lookup both read
 * it, so one item reads the same in both.
 *
 * Nothing here is a rule of its own: the item being alchemized is bounded by {@link sourceSupply} (the "Instead of
 * buying" and Lookup limit, held stock counted), and the outputs, catalyst and teas by the shared display cap, from
 * the volumes already cached. Nothing is looked up and no result is mutated.
 */

import { capProfitRateCached, sellsFromProfitData } from '../../utils/liquidity-cap.js';
import { buysFromProfitData } from '../../utils/alchemy-buys.js';
import { retransmutePlanSells } from '../../utils/retransmute-value.js';
import { sourceSupply } from './alchemy-instead-of-buying.js';

/**
 * A figure held by the supply of its input and by the market for the rest.
 * @param {Object} figure
 * @param {(pace: number) => number} figure.perHourAt - The hourly figure when the run goes at `pace` of full speed
 * @param {string} figure.itemHrid - The item alchemized
 * @param {number} [figure.level=0] - Its enhancement level
 * @param {number} [figure.used] - Copies an hour at full speed uses up; 0 or absent leaves the input unbounded
 * @param {number} [figure.held] - Copies held; the unclaimed stock at that level when absent
 * @param {Array<Object>} [figure.sells] - What an hour at full speed sells
 * @param {Array<Object>} [figure.buys] - What else it has to buy (catalyst, teas), from `buysFromProfitData`
 * @param {Function} [figure.supplyOf] - {@link sourceSupply}
 * @returns {{perHour: number|null, supply: {pace: number, rare: boolean, label: string, detail: string}|null}}
 *   `perHour` is null for a rarely sold input. `supply` is null where nothing holds the figure back.
 */
export function boundAlchemyHour({
    perHourAt,
    itemHrid,
    level = 0,
    used = 0,
    held,
    sells = [],
    buys = [],
    supplyOf = sourceSupply,
}) {
    const full = perHourAt(1);
    let supply = (used > 0 ? supplyOf?.(itemHrid, used, held, level) : null) ?? null;
    // One quiet hour is no measure of a day: until a daily volume is in, the input is unbounded and says so,
    // as the shared cap treats an unmeasured item. "Instead of buying" keeps its own last-hour reading
    if (supply?.lastHour) {
        supply = {
            pace: 1,
            rare: false,
            label: 'volume not known yet',
            detail: 'Not held to supply until a daily traded volume has been measured',
        };
    }
    const pace = supply?.pace ?? 1;
    // Nothing to bound in a loss. A figure that is one only at full speed (copies bought beyond your own) still is
    if (!(full > 0) && !(supply && perHourAt(pace) > 0)) return { perHour: full, supply: null };
    if (supply?.rare) return { perHour: null, supply };
    const paced = perHourAt(pace);
    const atPace = (entry) => ({
        ...entry,
        unitsPerHour: entry.unitsPerHour * pace,
        ...(entry.revenuePerHour === undefined ? {} : { revenuePerHour: entry.revenuePerHour * pace }),
    });
    const capped = capProfitRateCached({ goldPerHour: paced, sells: sells.map(atPace), buys: buys.map(atPace) });
    if (!capped.capped) return { perHour: paced, supply };
    const { kind, note, detail, throttle } = capped.limit;
    const own = `${note}: ${detail}`;
    return {
        perHour: capped.goldPerHour,
        supply: {
            pace: pace * throttle,
            rare: false,
            label: kind === 'volume' ? 'vol-capped' : 'buy-capped',
            detail: supply ? `${supply.detail}\n${own}` : own,
        },
    };
}

/**
 * What a calculator result (or its retransmute plan) sells and buys in an hour, for the bound.
 * @param {Object} result - An alchemy calculator result
 * @param {Object|null} [plan] - `retransmuteClockPlan`'s answer for it
 * @returns {{itemHrid: string|undefined, level: number, used: number, sells: Array<Object>, buys: Array<Object>}}
 */
export function tradedByResult(result, plan = null) {
    const input = result?.requirementCosts?.[0];
    const level = Number(input?.enhancementLevel) || 0;
    const all = buysFromProfitData(result, plan);
    const isInput = (bought) => bought.itemHrid === input?.itemHrid && (bought.enhancementLevel || 0) === level;
    const hours = 1 + (Number(plan?.extraHours) || 0);
    let sells;
    // Personal use sells nothing, as the shared cap has it
    if (result?.excludeSellTax) sells = [];
    else if (plan) {
        sells = (retransmutePlanSells(result, plan) ?? []).map((sold) => ({
            ...sold,
            revenuePerHour: sold.revenuePerHour / hours,
        }));
    } else sells = sellsFromProfitData(result);
    return {
        itemHrid: input?.itemHrid,
        level,
        used: all.find(isInput)?.unitsPerHour ?? 0,
        sells,
        buys: all.filter((bought) => !isInput(bought)),
    };
}

/**
 * A calculator result's hourly figure as the market lets it run. The result is left as it is.
 * @param {Object} result
 * @param {Object} [options]
 * @param {Object|null} [options.plan] - A retransmute plan; its clock figure is the one bounded
 * @param {number} [options.perHour] - The figure to bound instead of the result's own
 * @returns {{perHour: number|null, supply: Object|null}}
 */
export function boundResultHour(result, { plan = null, perHour } = {}) {
    const raw = perHour ?? (plan ? plan.clockPerHour : result?.profitPerHour);
    try {
        return boundAlchemyHour({ perHourAt: (pace) => raw * pace, ...tradedByResult(result, plan) });
    } catch (error) {
        console.error('[AlchemyHourBound] Bounding an hourly figure failed:', error);
        return { perHour: raw, supply: null };
    }
}

/**
 * The items a bound on these figures reads a volume for, to be measured ahead of a redraw.
 * @param {Array<{result: Object, plan?: Object|null}>} figures
 * @returns {Array<{itemHrid: string, enhancementLevel: number}>}
 */
export function volumeItemsOf(figures) {
    const items = [];
    for (const { result, plan = null } of figures) {
        if (!result) continue;
        try {
            const { itemHrid, level, sells, buys } = tradedByResult(result, plan);
            if (itemHrid) items.push({ itemHrid, enhancementLevel: level });
            for (const entry of [...sells, ...buys]) {
                items.push({ itemHrid: entry.itemHrid, enhancementLevel: entry.enhancementLevel || 0 });
            }
        } catch (error) {
            console.error('[AlchemyHourBound] Listing the traded items failed:', error);
        }
    }
    return items;
}
