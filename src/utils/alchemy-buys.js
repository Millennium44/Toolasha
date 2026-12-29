/**
 * What an alchemy action has to buy each hour, for the volume cap: the other half of the sells list
 * `sellsFromProfitData` gives. Best Items and the Skilling Optimizer both read it, so they hold a figure to the
 * same inputs.
 *
 * Left out: coins; a +0 item the NPC shop sells for coins (as much as wanted, at a fixed price); an untradable item
 * (there is no market to measure, as for an untradable output).
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import { effectiveInventory } from './inventory-reservations.js';
import { HELD_STOCK_HOURS } from './held-stock.js';
import { getShopCoinOnlyCost } from './game-lookups.js';

const TYPE_CATALYSTS = {
    coinify: '/items/catalyst_of_coinification',
    decompose: '/items/catalyst_of_decomposition',
    transmute: '/items/catalyst_of_transmutation',
};
const PRIME_CATALYST = '/items/prime_catalyst';

/**
 * Whether it is the catalyst that cannot be bought fast enough, so another choice of catalyst may earn more.
 * @param {Object|null} limit - A cap's `limit`
 * @returns {boolean}
 */
export function catalystBound(limit) {
    return (
        limit?.kind === 'buying' &&
        (limit.itemHrid === PRIME_CATALYST || Object.values(TYPE_CATALYSTS).includes(limit.itemHrid))
    );
}

/**
 * The choices to compare with the catalyst already assumed: the others this action takes, and none.
 * @param {string} actionType - 'coinify' | 'decompose' | 'transmute' | 'unrefine'
 * @param {string|null} used - The catalyst assumed, or null
 * @returns {Array<string|null>}
 */
export function otherCatalysts(actionType, used) {
    return [TYPE_CATALYSTS[actionType], PRIME_CATALYST, null].filter((hrid) => hrid !== undefined && hrid !== used);
}

/**
 * The catalysts to work a run out again with: the others, where the market's supply of the one assumed is what holds it
 * back. Best Items, the item tooltip and the Alchemy Lookup keep whichever then earns most.
 * @param {Object|null|undefined} limit - A cap's `limit`
 * @param {string} actionType
 * @param {string|null} used - The catalyst assumed, or null
 * @returns {Array<string|null>} Empty where the catalyst does not bind
 */
export function catalystRetries(limit, actionType, used) {
    return catalystBound(limit) ? otherCatalysts(actionType, used) : [];
}

/**
 * What an answer worked out from these buys has to be told of: how far the held stock of each reaches into a day of
 * its use, in tenths, so running an action does not move it at every attempt.
 * @param {Array<{itemHrid: string, enhancementLevel?: number, unitsPerHour: number, held: number}>} buys
 * @returns {Array<{itemHrid: string, level: number, perDay: number, tenths: number}>}
 */
export function watchBuys(buys) {
    return (buys || []).map(({ itemHrid, enhancementLevel = 0, unitsPerHour, held }) => {
        const perDay = unitsPerHour * HELD_STOCK_HOURS;
        return { itemHrid, level: enhancementLevel, perDay, tenths: heldTenths(held, perDay) };
    });
}

/**
 * @param {ReturnType<typeof watchBuys>|undefined} watch
 * @returns {boolean} Whether any watched stock has moved since
 */
export function watchedStockMoved(watch) {
    return (watch || []).some(
        ({ itemHrid, level, perDay, tenths }) => heldTenths(effectiveInventory(itemHrid, level), perDay) !== tenths
    );
}

function heldTenths(held, perDay) {
    return Math.min(10, Math.floor(((Number(held) || 0) / perDay) * 10));
}

/** Best Items' "Include shop prices" box */
export const SHOP_PRICES_SETTING = 'alchemy_bestItems_shopPrices';

/** Every catalyst and Alchemy tea a calculation can pick, so their volumes can be looked up ahead of one */
export const ALCHEMY_PICKS = [
    '/items/catalyst_of_coinification',
    '/items/catalyst_of_decomposition',
    '/items/catalyst_of_transmutation',
    '/items/prime_catalyst',
    '/items/alchemy_tea',
    '/items/super_alchemy_tea',
    '/items/ultra_alchemy_tea',
    '/items/catalytic_tea',
    '/items/efficiency_tea',
    '/items/wisdom_tea',
];

/**
 * @param {Object|null} profitData - An alchemy calculator result
 * @param {{extraHours?: number, extraCatalysts?: Array<{itemHrid: string, units: number}>,
 *   returnsRetransmuted?: boolean}|null} [plan] - A retransmute plan, per hour of first attempts. Its extra attempts
 *   take time of their own, use catalyst, and are drunk through; only the first attempts use the input
 * @returns {Array<{itemHrid: string, name: string|null, enhancementLevel?: number, unitsPerHour: number,
 *   held: number}>} The input, the catalyst and the teas, one entry per item and level
 */
export function buysFromProfitData(profitData, plan = null) {
    const actionsPerHour = Number(profitData?.actionsPerHour) || 0;
    const uses = new Map();
    const hours = 1 + (Number(plan?.extraHours) || 0);
    const add = (itemHrid, unitsPerHour, price, level = 0) => {
        if (!itemHrid || itemHrid === '/items/coin' || !(unitsPerHour > 0)) return;
        const key = `${itemHrid}:${level}`;
        const entry = uses.get(key) || { itemHrid, level, units: 0, price };
        entry.units += unitsPerHour;
        uses.set(key, entry);
    };

    for (const input of profitData?.requirementCosts || []) {
        const level = Number(input.enhancementLevel) || 0;
        // Copies the action hands back are not bought again
        const returned = (plan?.returnsRetransmuted ? [] : profitData.dropRevenues || [])
            .filter((drop) => drop.isSelfReturn && drop.itemHrid === input.itemHrid)
            .reduce((sum, drop) => sum + (Number(drop.dropsPerHour) || 0), 0);
        add(input.itemHrid, ((Number(input.count) || 0) * actionsPerHour - returned) / hours, input.price, level);
    }
    const catalyst = profitData?.catalystCost;
    if (catalyst?.price > 0) {
        add(catalyst.itemHrid, (Number(catalyst.costPerHour) || 0) / catalyst.price / hours, catalyst.price);
    }
    for (const extra of plan?.extraCatalysts || []) add(extra.itemHrid, (Number(extra.units) || 0) / hours);
    // Drinks run by the clock, so an hour of the plan drinks what any hour does
    for (const tea of profitData?.consumableCosts || []) add(tea.itemHrid, Number(tea.drinksPerHour) || 0, tea.price);

    const buys = [];
    for (const { itemHrid, level, units, price } of uses.values()) {
        const details = dataManager.getItemDetails(itemHrid);
        if (details?.isTradable === false) continue;
        // Bought at the shop, which never runs out. One priced from a cheaper market is bought there, and limited
        const shop = level ? null : getShopCoinOnlyCost(itemHrid);
        if (shop?.coins > 0 && price === shop.coins / (shop.units || 1)) continue;
        // Cheaper on the market than at the shop, which can still make up what the market cannot
        const shopExtra = shop?.coins > 0 ? (shop.coins / (shop.units || 1) - price) * units : 0;
        const shopBuys = shopExtra > 0 && config.getSettingValue(SHOP_PRICES_SETTING, true) !== false;
        buys.push({
            ...(shopBuys ? { shopExtraPerHour: shopExtra } : {}),
            itemHrid,
            name: details?.name || null,
            ...(level ? { enhancementLevel: level } : {}),
            unitsPerHour: units,
            held: effectiveInventory(itemHrid, level),
        });
    }
    return buys;
}
