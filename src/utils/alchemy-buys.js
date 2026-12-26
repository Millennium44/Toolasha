/**
 * What an alchemy action has to buy each hour, for the volume cap: the other half of the sells list
 * `sellsFromProfitData` gives. Best Items and the Skilling Optimizer both read it, so they hold a figure to the
 * same inputs.
 *
 * Left out: coins; a +0 item the NPC shop sells for coins (as much as wanted, at a fixed price); an untradable item
 * (there is no market to measure, as for an untradable output).
 */

import dataManager from '../core/data-manager.js';
import { effectiveInventory } from './inventory-reservations.js';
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
 * @param {number} [hours=1] - Hours the hourly uses are spread over (a retransmute plan's extra attempts take time)
 * @returns {Array<{itemHrid: string, name: string|null, enhancementLevel?: number, unitsPerHour: number,
 *   held: number}>} The input, the catalyst and the teas, one entry per item and level
 */
export function buysFromProfitData(profitData, hours = 1) {
    const actionsPerHour = Number(profitData?.actionsPerHour) || 0;
    const uses = new Map();
    const add = (itemHrid, unitsPerHour, level = 0) => {
        if (!itemHrid || itemHrid === '/items/coin' || !(unitsPerHour > 0)) return;
        const key = `${itemHrid}:${level}`;
        const entry = uses.get(key) || { itemHrid, level, units: 0 };
        entry.units += unitsPerHour;
        uses.set(key, entry);
    };

    for (const input of profitData?.requirementCosts || []) {
        const level = Number(input.enhancementLevel) || 0;
        // Copies the action hands back are not bought again
        const returned = (profitData.dropRevenues || [])
            .filter((drop) => drop.isSelfReturn && drop.itemHrid === input.itemHrid)
            .reduce((sum, drop) => sum + (Number(drop.dropsPerHour) || 0), 0);
        add(input.itemHrid, (Number(input.count) || 0) * actionsPerHour - returned, level);
    }
    const catalyst = profitData?.catalystCost;
    if (catalyst?.price > 0) add(catalyst.itemHrid, (Number(catalyst.costPerHour) || 0) / catalyst.price);
    for (const tea of profitData?.consumableCosts || []) add(tea.itemHrid, Number(tea.drinksPerHour) || 0);

    const buys = [];
    for (const { itemHrid, level, units } of uses.values()) {
        const details = dataManager.getItemDetails(itemHrid);
        if (details?.isTradable === false) continue;
        if (!level && getShopCoinOnlyCost(itemHrid).coins > 0) continue;
        buys.push({
            itemHrid,
            name: details?.name || null,
            ...(level ? { enhancementLevel: level } : {}),
            unitsPerHour: units / (hours > 0 ? hours : 1),
            held: effectiveInventory(itemHrid, level),
        });
    }
    return buys;
}
