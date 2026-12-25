/**
 * What a character's combat figures leave out for want of a price, read on the same side the figures are
 * (`.value`): drops at the sell side, food at the buy side, keys by the key pricing setting.
 *
 * @param {Object} stats - From `calculatePlayerStats`
 * @returns {{drops: string, food: string, keys: string, list: string}} One phrase each, '' where nothing is left
 *   out; `list` joins the ones there are
 */
export function statsGaps(stats) {
    const count = (list, keep) => (list || []).filter(keep).length;
    const dropCount = count(stats?.incomeItems, (item) => item.unpriced?.value);
    const foodCount = count(stats?.consumableBreakdown, (item) => item.priceValue === null);
    const keyCount = stats?.unpricedKeys?.length || 0;
    const drops = dropCount ? `${dropCount} drop type${dropCount === 1 ? '' : 's'} not fully priced` : '';
    const food = foodCount ? `${foodCount} consumable${foodCount === 1 ? '' : 's'} with no price` : '';
    const keys = keyCount ? `${keyCount} key type${keyCount === 1 ? '' : 's'} with no price` : '';
    return { drops, food, keys, list: [drops, food, keys].filter(Boolean).join(', ') };
}
