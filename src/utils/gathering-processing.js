/**
 * Expected processed items when Processing rolls once over all outputs of an action completion.
 *
 * The whole pooled stack converts at the recipe's ratio, and a leftover raw item is not kept: it becomes one
 * processed item with a chance of its share of the ratio (50% for one of two). So the expected count is the expected
 * stack over the ratio, whatever the stack sizes are. Before the 2026-12-23 game patch only whole pairs converted.
 * @param {Object} drop - One game drop-table row
 * @param {number} conversionRatio - Raw items consumed per processed item
 * @param {number} gatheringQuantity - Gathering bonus as a decimal
 * @param {number} efficiencyMultiplier - Expected gather rolls per completion
 * @returns {number} Expected processed items if Processing procs
 */
export function expectedProcessedItems(drop, conversionRatio, gatheringQuantity, efficiencyMultiplier) {
    const perRoll = drop.dropRate * ((drop.minCount + drop.maxCount) / 2) * (1 + gatheringQuantity);
    return (perRoll * efficiencyMultiplier) / conversionRatio;
}

/**
 * {@link expectedProcessedItems} with the talisman Abundance chance: with that chance the whole gathered stack is
 * tripled (after the gathering quantity).
 * @param {Object} drop - One game drop-table row
 * @param {number} conversionRatio - Raw items consumed per processed item
 * @param {number} gatheringQuantity - Gathering bonus as a decimal
 * @param {number} efficiencyMultiplier - Expected gather rolls per completion
 * @param {number} [abundance=0] - Chance the gathered stack is tripled, as a decimal
 * @returns {number} Expected processed items if Processing procs
 */
export function expectedProcessedItemsWithAbundance(
    drop,
    conversionRatio,
    gatheringQuantity,
    efficiencyMultiplier,
    abundance = 0
) {
    const chance = Math.min(1, Math.max(0, abundance || 0));
    const normal = expectedProcessedItems(drop, conversionRatio, gatheringQuantity, efficiencyMultiplier);
    if (!(chance > 0)) return normal;
    const tripled = expectedProcessedItems(
        drop,
        conversionRatio,
        3 * (1 + gatheringQuantity) - 1,
        efficiencyMultiplier
    );
    return (1 - chance) * normal + chance * tripled;
}

/** The skills whose recipes Processing performs: milk → cheese, logs → lumber, raw fibre → fabric */
const PROCESSING_ACTION_TYPES = ['/action_types/cheesesmithing', '/action_types/crafting', '/action_types/tailoring'];

/**
 * What Processing turns each gathered resource into, read off the game's own
 * recipes the same way `gathering-profit.js` reads them: the first input of a
 * cheesesmithing, crafting or tailoring recipe is the raw resource, its first
 * output the processed material, and the input count how many raw items one
 * processed item takes.
 * @param {Object<string, Object>} actionDetailMap - `initClientData.actionDetailMap`
 * @returns {Map<string, {outputItemHrid: string, conversionRatio: number}>} Keyed by raw item hrid
 */
export function processingConversions(actionDetailMap) {
    const conversions = new Map();
    for (const action of Object.values(actionDetailMap || {})) {
        if (!PROCESSING_ACTION_TYPES.includes(action?.type)) continue;
        const input = action.inputItems?.[0];
        const output = action.outputItems?.[0];
        if (!input?.itemHrid || !output?.itemHrid || !(input.count > 0)) continue;
        conversions.set(input.itemHrid, { outputItemHrid: output.itemHrid, conversionRatio: input.count });
    }
    return conversions;
}
