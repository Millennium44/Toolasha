/**
 * Best Items rows valued as materials you keep.
 *
 * The calculator's row is a seller's figure: every output sold at the sell side, minus market tax. A player
 * who decomposes or transmutes for materials they will use keeps the outputs, and a kept output is worth what
 * it would cost to buy it (buy side of their pricing mode, no tax). {@link valueRowAsMaterials} re-values one
 * ranking row that way, on the setup (catalyst and teas) the row already has, through the same
 * `alchemyRunValue` the Lookup tab and the item tooltip use, so the three cannot drift apart.
 *
 * Only the outputs move. The input item, the coin fee, the catalyst and the teas are priced exactly as the
 * calculator priced them (they are taken off its result), so the margin between a row and its self-use figure
 * is purely what the outputs are worth.
 *
 * An output with no buy price is left out of the revenue and listed in `unpricedOutputs`, never counted as 0
 * (even when it has a sell price), so the row shows the same "unpriced" flag a market row does.
 */

import { alchemyRunValue } from '../../utils/self-use-alchemy.js';

/**
 * One output line of the row's drop list, rebuilt from a self-use valuation line.
 * @param {Object} line - A line of `alchemyRunValue`'s `lines` (per action)
 * @param {Object|undefined} original - The calculator's entry for the same output, for the fields it alone knows
 * @param {number} actionsPerHour
 * @param {Object|null} details - The decomposed or transmuted item's details
 * @param {string} actionType - 'decompose' | 'transmute'
 * @returns {Object}
 */
function dropEntry(line, original, actionsPerHour, details, actionType) {
    const isSelf = line.role === 'self';
    const table =
        actionType === 'transmute'
            ? details?.alchemyDetail?.transmuteDropTable
            : details?.alchemyDetail?.decomposeItems;
    const fromTable = Array.isArray(table) ? table.find((entry) => entry?.itemHrid === line.itemHrid) : null;
    const dropRate = original?.dropRate ?? (actionType === 'transmute' ? Number(fromTable?.dropRate) || 0 : 1);
    return {
        ...(original || {}),
        itemHrid: line.itemHrid,
        count: original?.count ?? fromTable?.count ?? fromTable?.minCount ?? 1,
        dropRate,
        effectiveDropRate: dropRate,
        price: line.unit,
        isEssence: line.bonus ? Boolean(original?.isEssence) : false,
        isRare: line.bonus ? Boolean(original?.isRare) : false,
        isSelfReturn: isSelf,
        isShopValued: false,
        // A self-return is paid for through the input's cost, so it earns nothing here, as in the calculator
        revenuePerAttempt: isSelf ? 0 : line.value,
        revenuePerHour: isSelf ? 0 : line.value * actionsPerHour,
        dropsPerHour: line.units * actionsPerHour,
    };
}

/**
 * Re-value one Decompose or Transmute ranking row with every output kept, at what it would cost to buy.
 * @param {Object} row - A `rankAlchemyType` row (its `profitData` is the calculator's result)
 * @param {Object} deps
 * @param {'decompose'|'transmute'} deps.actionType
 * @param {Object|null} deps.details - The row item's game details
 * @param {(hrid: string) => number|null} deps.priceOf - The buy price of one unit: a real book ask, else null
 * @param {Function} [deps.containerValue] - A crate's opened value at those prices
 * @returns {Object|null} The row with its self-use figure (`selfUse: true`, the seller's figure on
 *   `marketProfitPerHour`), or null when the run cannot be valued (no action rate, no input price), so a row
 *   never falls back to a figure on other terms
 */
export function valueRowAsMaterials(row, { actionType, details, priceOf, containerValue }) {
    const data = row?.profitData;
    const inputPrice = Number(data?.requirementCosts?.[0]?.price);
    if (!data || !Number.isFinite(inputPrice) || inputPrice < 0 || !details) return null;
    const run = alchemyRunValue(data, details, { actionType, inputPrice, priceOf, containerValue });
    if (!run || !Number.isFinite(run.netPerHour)) return null;

    const originals = Array.isArray(data.dropRevenues) ? data.dropRevenues : [];
    const dropRevenues = [];
    for (const line of run.lines) {
        // No buy price: out of the revenue, and said so in `unpricedOutputs`
        if (line.unit === null || line.unit === undefined || line.role === 'target') continue;
        const original = originals.find(
            (drop) => drop?.itemHrid === line.itemHrid && Boolean(drop.isEssence || drop.isRare) === line.bonus
        );
        dropRevenues.push(dropEntry(line, original, run.actionsPerHour, details, actionType));
    }
    const unpricedOutputs = [...new Set(run.unpriced)];
    const revenuePerHour = dropRevenues.reduce((sum, drop) => sum + (drop.revenuePerHour || 0), 0);

    return {
        ...row,
        profitPerHour: run.netPerHour,
        marketProfitPerHour: row.profitPerHour,
        selfUse: true,
        profitData: {
            ...data,
            selfUseOutputs: true,
            profitPerHour: run.netPerHour,
            profitPerDay: run.netPerHour * 24,
            profitPerAction: run.netPerAction,
            revenuePerHour,
            dropRevenues,
            unpricedOutputs,
            // Nothing here is a sale: a shop conversion or an estimate is not a price you would pay
            estimatedOutputs: [],
            shopValuedOutputs: [],
            assumedCapes: (data.assumedCapes || []).filter((cape) => cape?.itemHrid === row.itemHrid),
        },
    };
}
