/**
 * One alchemy hourly figure, held to what the market trades. The item tooltip's rows and the Alchemy Lookup both read
 * it, so one item reads the same in both.
 *
 * Nothing here is a rule of its own: the item being alchemized is bounded by {@link sourceSupply} (the "Instead of
 * buying" and Lookup limit, held stock counted), and the outputs, catalyst and teas by the shared display cap, from
 * the volumes already cached. Nothing is looked up and no result is mutated.
 */

import { capProfitRateCached, sellsFromProfitData, liquidityCapEnabled } from '../../utils/liquidity-cap.js';
import { buysFromProfitData } from '../../utils/alchemy-buys.js';
import { retransmutePlanSells } from '../../utils/retransmute-value.js';
import { bookPrice, liveSellRoutes, sourceSupply } from './alchemy-instead-of-buying.js';
import { alchemyBeatsSellingText } from './transmute-beats-selling.js';
import { effectiveInventory } from '../../utils/inventory-reservations.js';
import { HELD_STOCK_HOURS } from '../../utils/held-stock.js';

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

/** The hover's words where an hour charges copies bought beyond your own */
export const BOUGHT_COPIES_NOTE = 'Your own copies count for a day of running; the rest are charged at your buy price.';

/**
 * {@link boundAlchemyHour} for a figure that values the input as one of your own copies: the copies your stock does
 * not give an hour (held, spread over a day) are charged `premium` on top, what buying one costs over that value.
 * @param {Object} figure - As {@link boundAlchemyHour}, with the figure as `full` per hour at full speed
 * @param {number} figure.full - The figure at full speed, every copy valued as held
 * @param {number} [figure.premium=0] - Buy price less the value a held copy is charged at
 * @param {number} [figure.copies] - Copies an hour at full speed takes; `used` when absent
 * @returns {{perHour: number|null, supply: Object|null, buysCopies: boolean}}
 */
export function boundHeldHour({ full, premium = 0, copies, held, ...figure }) {
    const stock = held === undefined ? effectiveInventory(figure.itemHrid, figure.level ?? 0) : held;
    const taken = copies ?? figure.used ?? 0;
    const boughtAt = (pace) => Math.max(0, taken * pace - stock / HELD_STOCK_HOURS);
    // With the cap off (or for an Iron Cow) nothing is assumed bought
    const charged = liquidityCapEnabled() ? premium : 0;
    const bound = boundAlchemyHour({
        ...figure,
        held: stock,
        perHourAt: (pace) => full * pace - charged * boughtAt(pace),
    });
    return { ...bound, buysCopies: charged > 0 && boughtAt(bound.supply?.pace ?? 1) > 0 };
}

/** What buying a +0 copy costs over `value`; 0 where there is no buy price or value to compare */
export function copyPremium(itemHrid, value) {
    const ask = bookPrice(itemHrid, 'buy');
    return ask !== null && value > 0 ? ask - value : 0;
}

/**
 * One "Instead of selling" alchemy route's hourly gain: the copies bought beyond your own at the buy price, held to
 * what can be had of the item and what the outputs sell. The tooltip, the inventory dot and the Bulk Sell hint all
 * read it. Cached volumes only.
 * @param {string} itemHrid
 * @param {Object} route - One of `liveSellRoutes(...).routes`
 * @returns {{perHour: number|null, supply: Object|null, buysCopies: boolean, pace: number}} `perHour` is over the
 *   gold rate, null for a rarely sold item or a route with no rate; `pace` is the share of full speed it runs at
 */
export function boundSellRouteHour(itemHrid, route) {
    const full = route?.secondsPerUnit > 0 ? (route.margin * 3600) / route.secondsPerUnit : null;
    const open = { perHour: full, supply: null, buysCopies: false, pace: 1 };
    if (!(full > 0)) return open;
    try {
        const traded = route.result ? tradedByResult(route.result) : { used: 0, sells: [], buys: [] };
        const bound = boundHeldHour({
            full,
            itemHrid,
            used: traded.used,
            copies: traded.used || 3600 / route.secondsPerUnit,
            sells: traded.sells,
            buys: traded.buys.filter((bought) => bought.itemHrid !== itemHrid),
            premium: copyPremium(itemHrid, route.sellValue),
        });
        return { ...bound, pace: bound.supply && !bound.supply.rare ? bound.supply.pace : 1 };
    } catch (error) {
        console.error('[AlchemyHourBound] Bounding the selling route failed for', itemHrid, error);
        return open;
    }
}

/** A hover's figure as printed: null when there is nothing to hold back or change */
function shownHour(bound, full) {
    if (!bound.supply && bound.perHour === full) return null;
    const perHour = bound.perHour > 0 ? bound.perHour : null;
    return { perHour, label: bound.supply?.label ?? '' };
}

/**
 * The inventory dot's and Bulk Sell's line for a win from `alchemyBeatsSelling`, its hourly figure the tooltip's.
 * Which items win is decided there and is not changed here. A rarely sold item gets no figure.
 * @param {string} itemHrid
 * @param {{gainPerHour: number, actionType: string}} win
 * @returns {string}
 */
export function beatsSellingHourText(itemHrid, win) {
    let shown = null;
    try {
        const route = (liveSellRoutes(itemHrid)?.routes || []).find(
            (one) => one.actionType === win.actionType && one.margin === win.gainPerUnit
        );
        if (route) shown = shownHour(boundSellRouteHour(itemHrid, route), win.gainPerHour);
    } catch (error) {
        console.error('[AlchemyHourBound] Bounding the hint failed for', itemHrid, error);
    }
    return shown
        ? alchemyBeatsSellingText(shown.perHour, win.actionType, shown.label)
        : alchemyBeatsSellingText(win.gainPerHour, win.actionType);
}

/**
 * A craft or enhance dot route's gain per hour, held to what can be had of the held item and what the product
 * sells. Cached volumes only.
 * @param {string} itemHrid - The held item
 * @param {Object} route - From `settleCraftDotRoutes`
 * @param {number} gainPerHour - `craftRouteGainPerHour(route)`
 * @returns {{perHour: number|null, label: string}} `perHour` is null for a rarely sold item
 */
export function boundCraftRouteHour(itemHrid, route, gainPerHour) {
    try {
        const products = 3600 / route.secondsPerProduct;
        const bound = boundAlchemyHour({
            perHourAt: (pace) => gainPerHour * pace,
            itemHrid,
            used: (route.heldUnitsPerProduct ?? 1) * products,
            sells: [
                {
                    itemHrid: route.productHrid,
                    enhancementLevel: route.level || 0,
                    unitsPerHour: products,
                    revenuePerHour: (route.productSale || 0) * products,
                },
            ],
        });
        return { perHour: bound.perHour, label: bound.supply?.label ?? '' };
    } catch (error) {
        console.error('[AlchemyHourBound] Bounding the craft route failed for', itemHrid, error);
        return { perHour: gainPerHour, label: '' };
    }
}
