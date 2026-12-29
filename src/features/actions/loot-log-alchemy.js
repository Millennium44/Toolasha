/**
 * What an alchemy loot-log run used up, read from the entry itself.
 *
 * The entry names the input (`primaryItemHash`, with its level) and the slotted catalyst
 * (`secondaryItemHash`), `actionCount` is the number of attempts, and `drops` is everything gained,
 * copies of the input handed back included. So nothing has to be matched to another record:
 *
 *  - input used = attempts × bulk, less the copies that came back at the same level
 *  - coin fee = per attempt
 *  - catalysts = one per success (a catalyst is only spent on a success), and successes are read off the
 *    drops: each success yields one transmute row, every decompose row, or one coinify coin payment. A transmute
 *    row that is also an alchemy bonus drop mixes the two, so the count is then an estimate
 */

import { getAlchemyCoinCost, getAlchemyTypeFromActionHrid } from '../../utils/alchemy-fees.js';
import { COINIFY_COINS_PER_SELL_PRICE } from '../../utils/ironcow-valuation.js';
import { parseItemHash } from '../../utils/item-hash.js';

const COIN_HRID = '/items/coin';
const ENHANCING_ESSENCE_HRID = '/items/enhancing_essence';
/** What any alchemy action can drop on top of its own outputs */
const BONUS_DROPS = new Set([
    '/items/alchemy_essence',
    '/items/small_artisans_crate',
    '/items/medium_artisans_crate',
    '/items/large_artisans_crate',
]);

/**
 * Drop counts by item, levels folded together.
 * @param {Object} drops - `{ 'hrid::level': count }`
 * @returns {Map<string, number>}
 */
function dropsByItem(drops) {
    const totals = new Map();
    for (const [key, count] of Object.entries(drops || {})) {
        const hrid = key.replace(/::\d+$/, '');
        totals.set(hrid, (totals.get(hrid) || 0) + (Number(count) || 0));
    }
    return totals;
}

/**
 * Successes the drops show, or null when they cannot say. `estimated`: a transmute output is also a bonus drop,
 * so its count is taken from the other outputs by their share of the table, within what its drops allow.
 * @param {string} type - Alchemy type
 * @param {Object} details - Input item details
 * @param {Object} drops - The entry's drops
 * @param {{level: number, bulk: number, attempts: number}} run
 * @returns {{successes: number, estimated?: boolean}|null}
 */
function successesFromDrops(type, details, drops, { level, bulk, attempts }) {
    const totals = dropsByItem(drops);
    let successes = 0;
    if (type === 'coinify') {
        const coinsPerSuccess = (details.sellPrice || 0) * bulk * COINIFY_COINS_PER_SELL_PRICE;
        if (!(coinsPerSuccess > 0)) return null;
        successes = Math.round((totals.get(COIN_HRID) || 0) / coinsPerSuccess);
    } else if (type === 'transmute') {
        const perSuccess = new Map();
        for (const row of details.alchemyDetail?.transmuteDropTable || []) {
            const count = ((Number(row.minCount) || 0) + (Number(row.maxCount) || 0)) / 2 || 1;
            perSuccess.set(row.itemHrid, { each: bulk * count, rate: Number(row.dropRate) || 0 });
        }
        let rate = 0;
        let mixedRate = 0;
        let mixedRoom = 0;
        for (const [hrid, row] of perSuccess) {
            if (BONUS_DROPS.has(hrid)) {
                mixedRate += row.rate;
                mixedRoom += Math.floor((totals.get(hrid) || 0) / row.each);
            } else {
                rate += row.rate;
                successes += Math.round((totals.get(hrid) || 0) / row.each);
            }
        }
        const room = Math.min(mixedRoom, attempts - successes);
        if (room > 0) {
            const share = rate > 0 && mixedRate > 0 ? Math.round((successes * mixedRate) / rate) : room;
            return { successes: successes + Math.min(share, room), estimated: true };
        }
    } else {
        // Every decompose success yields every row, so each row is its own estimate of one count. An enhanced
        // input adds essence of its own, which the table knows nothing about
        const yields = new Map();
        for (const row of details.alchemyDetail?.decomposeItems || []) {
            if (level > 0 && row.itemHrid === ENHANCING_ESSENCE_HRID) continue;
            yields.set(row.itemHrid, (yields.get(row.itemHrid) || 0) + (row.count || 1));
        }
        if (yields.size === 0) return null;
        for (const [hrid, count] of yields) {
            successes = Math.max(successes, Math.round((totals.get(hrid) || 0) / (bulk * count)));
        }
    }
    return { successes: Math.min(successes, attempts) };
}

/**
 * What one alchemy run used.
 * @param {Object} logData - A loot log entry
 * @param {Function} getItemDetails - `(hrid) => item details`
 * @returns {{unknown: string}|{inputHrid: string, level: number, used: number, returned: number,
 *   returnedKey: string, coinFee: number, catalystHrid: string|null, catalysts: number,
 *   catalystsEstimated: boolean}} `unknown` says why the run cannot be costed
 */
export function readAlchemyRun(logData, getItemDetails) {
    const type = getAlchemyTypeFromActionHrid(logData?.actionHrid);
    const attempts = Number(logData?.actionCount) || 0;
    if (!type || !(attempts > 0)) return { unknown: 'No completed action to cost.' };

    const { itemHrid: inputHrid, level } = parseItemHash(logData.primaryItemHash);
    if (!inputHrid) return { unknown: 'This entry does not say which item was used.' };

    const details = getItemDetails(inputHrid);
    const alchemy = details?.alchemyDetail;
    const described = {
        coinify: alchemy?.isCoinifiable || details?.sellPrice > 0,
        decompose: alchemy?.decomposeItems,
        transmute: alchemy?.transmuteDropTable,
        unrefine: alchemy?.unrefineDetail,
    }[type];
    if (!alchemy || !described) return { unknown: 'The game data does not say how much of this item was used.' };

    const bulk = alchemy.bulkMultiplier || 1;
    const drops = logData.drops || {};

    // Only a transmute hands the input back, and only a copy at the input's own level is the same item
    let returned = 0;
    let returnedKey = `${inputHrid}::${level}`;
    if (type === 'transmute') {
        const row = (alchemy.transmuteDropTable || []).find((entry) => entry.itemHrid === inputHrid);
        if (row) {
            if (drops[returnedKey] === undefined && level === 0) returnedKey = inputHrid;
            const each = bulk * (((Number(row.minCount) || 0) + (Number(row.maxCount) || 0)) / 2 || 1);
            // Whole returns only: a loose bonus essence of the same kind stays revenue
            returned = Math.min(Math.floor((Number(drops[returnedKey]) || 0) / each) * each, attempts * bulk);
        }
    }

    const { itemHrid: catalystHrid } = parseItemHash(logData.secondaryItemHash);
    let catalysts = 0;
    let catalystsEstimated = false;
    if (catalystHrid && type !== 'unrefine') {
        const read = successesFromDrops(type, details, drops, { level, bulk, attempts });
        if (read === null) {
            return { unknown: 'The drops do not show how many actions succeeded, so catalysts used are unknown.' };
        }
        catalysts = read.successes;
        catalystsEstimated = Boolean(read.estimated);
    }

    return {
        inputHrid,
        level,
        used: attempts * bulk - returned,
        returned,
        returnedKey,
        coinFee: getAlchemyCoinCost(details, type) * attempts,
        catalystHrid: catalysts > 0 ? catalystHrid : null,
        catalysts,
        catalystsEstimated,
    };
}
