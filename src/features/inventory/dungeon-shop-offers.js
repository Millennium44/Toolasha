/**
 * What the Shop's Dungeon tab sells for each dungeon token, and what each item
 * fetches on the market.
 *
 * One reading shared by the token tooltip's "Token Shop Value" table and the
 * spend planner, so the two cannot disagree about a cost or a price. Costs come
 * from `shopItemDetailMap` (the entry's first cost is the token); the value comes
 * from the pricer the caller passes. Tax is not applied here — the tooltip prints
 * the gross price, and the planner nets it.
 */

import dataManager from '../../core/data-manager.js';

/** The dungeon tokens, in the order the dungeons unlock */
export const DUNGEON_TOKEN_HRIDS = [
    '/items/chimerical_token',
    '/items/sinister_token',
    '/items/enchanted_token',
    '/items/pirate_token',
    '/items/constellation_token',
];

/**
 * The dungeon tokens this game build has: the list above, minus any the loaded item table lacks (the
 * Constellation token on a server the Temple has not reached). An unloaded table leaves the whole list.
 * @returns {string[]}
 */
export function availableDungeonTokens() {
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
    if (!itemDetailMap || Object.keys(itemDetailMap).length === 0) return DUNGEON_TOKEN_HRIDS;
    return DUNGEON_TOKEN_HRIDS.filter((hrid) => itemDetailMap[hrid]);
}

/**
 * Every Dungeon-shop item bought with one token.
 *
 * @param {string} tokenHrid - A dungeon token
 * @param {function(string): number|null} priceOf - Price of one unit, from `tokenPriceOf`, so a shop line is priced
 *   as the inventory badge prices it (custom prices and the patient-sell tick included)
 * @returns {Array<{itemHrid: string, name: string, cost: number, outputCount: number, askPrice: number|null,
 *   goldPerToken: number}>} In shop order. `cost` is tokens per purchase, `outputCount` units per purchase,
 *   `askPrice` per unit — null for an item the pricer has no price for (untradeable or an empty book), with `goldPerToken` 0.
 */
export function dungeonShopOffers(tokenHrid, priceOf) {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.shopItemDetailMap || !gameData?.itemDetailMap) return [];

    return (
        Object.values(gameData.shopItemDetailMap)
            // The token may sit anywhere in `costs`; a line that also asks for another
            // currency is left out, as `calculateDungeonTokenValue` does, since tokens
            // alone cannot price it
            .filter((shopItem) => {
                const costs = shopItem?.costs || [];
                const token = costs.find((cost) => cost?.itemHrid === tokenHrid);
                return token?.count > 0 && costs.length === 1;
            })
            .sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0))
            .map((shopItem) => {
                const cost = shopItem.costs[0].count;
                // One purchase can hand over several units; values and volume are per unit
                const outputCount = shopItem.outputCount > 0 ? shopItem.outputCount : 1;
                const price = priceOf(shopItem.itemHrid);
                const askPrice = price > 0 ? price : null;
                return {
                    itemHrid: shopItem.itemHrid,
                    name: gameData.itemDetailMap[shopItem.itemHrid]?.name || 'Unknown Item',
                    cost,
                    outputCount,
                    askPrice,
                    goldPerToken: askPrice ? (askPrice * outputCount) / cost : 0,
                };
            })
    );
}

/**
 * How many of a token the character holds, unenhanced and in the inventory.
 * @param {string} tokenHrid - A dungeon token
 * @returns {number}
 */
export function ownedTokenCount(tokenHrid) {
    const inventory = dataManager.getInventory?.() || [];
    let count = 0;
    for (const item of inventory) {
        if (item?.itemHrid !== tokenHrid) continue;
        if (item.itemLocationHrid && item.itemLocationHrid !== '/item_locations/inventory') continue;
        if (item.enhancementLevel) continue;
        count += Number(item.count) || 0;
    }
    return count;
}

export default { DUNGEON_TOKEN_HRIDS, availableDungeonTokens, dungeonShopOffers, ownedTokenCount };
