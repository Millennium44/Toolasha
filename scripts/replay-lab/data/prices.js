/**
 * A made-up `marketplace.json`: `marketData[itemHrid][level] = { a, b, p, v }` (ask, bid, average paid, volume),
 * -1 for a side with no offer, and `timestamp` in seconds.
 */
import { assertSize, SCENE_NOW } from './scene.js';
import { GEAR, NOT_ON_MARKET, RAW_ITEMS, stackedItems, UNPRICED } from './items.js';

/**
 * @param {string} hrid
 * @returns {number} A price that depends on the hrid alone
 */
function basePrice(hrid) {
    let hash = 0;
    for (const letter of hrid) hash = (hash * 31 + letter.charCodeAt(0)) % 100_000;
    return 10 + hash;
}

/**
 * @param {string} size - One of SIZES. `empty` has the normal market: an empty character still sees prices
 * @param {Object} [options]
 * @param {Object|null} [options.gameData] - `init_client_data`, to price every tradable item in it
 * @returns {{timestamp: number, marketData: Object}} The same for the same inputs
 */
export function buildPrices(size, { gameData = null } = {}) {
    assertSize(size);
    const hrids = new Set([...stackedItems(gameData), ...GEAR.map(([hrid]) => hrid)]);
    for (const [hrid, detail] of Object.entries(gameData?.itemDetailMap ?? {})) {
        // An untradable item has no `isTradable` key at all
        if (detail.isTradable) hrids.add(hrid);
        else hrids.delete(hrid);
    }
    for (const hrid of NOT_ON_MARKET) hrids.delete(hrid);
    hrids.delete('/items/coin');
    hrids.delete(UNPRICED.absent);
    // Held at +10 and never traded at that level
    const missingLevel = '/items/cheese_sword:10';

    const huge = size === 'huge';
    const quote = (ask) => ({ a: ask, b: Math.max(1, Math.floor(ask * 0.95)), p: ask, v: 250 });
    const marketData = {};
    for (const hrid of [...hrids].sort()) {
        let ask = basePrice(hrid);
        // Inputs far above outputs, so profit is negative at the size of the coins
        if (huge) ask = RAW_ITEMS.includes(hrid) ? 1e13 : 2;
        marketData[hrid] = { 0: quote(ask) };
    }
    for (const [hrid, level] of GEAR) {
        if (!level || !marketData[hrid] || `${hrid}:${level}` === missingLevel) continue;
        marketData[hrid][level] = quote(huge ? 1e13 : basePrice(hrid) * (level + 1) * 3);
    }
    marketData[UNPRICED.noOffers] = { 0: { a: -1, b: -1 } };
    marketData[UNPRICED.askOnly] = { 0: { a: 5000, b: -1 }, 1: { a: 7000, b: -1 } };

    return { timestamp: Math.floor(SCENE_NOW / 1000) - 600, marketData };
}
