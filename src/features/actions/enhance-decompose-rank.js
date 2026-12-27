/**
 * The arithmetic of "enhance it, then decompose it": what one piece costs, what it is worth taken apart, and what an
 * hour of doing that brings. Every price comes in as an argument; `enhance-decompose.js` supplies them.
 *
 * One piece is one cycle: it is bought or made, enhanced to +N, then put through one Decompose. The cycle's seconds
 * are all of those steps', so a figure an hour is never one skill's hour alone.
 *
 * A piece can be come by in several ways, enhanced on several protection plans and decomposed with several
 * catalyst and drink choices. Which one is best depends on the other two, so every combination is rated and the ones
 * another beats on gold, time and copies bought are dropped. What is left are the level's `variants`.
 */

import { absorbablePerHour } from '../planner/market-liquidity.js';
import { costExceedanceProbability } from '../../utils/enhancement-calculator.js';

/**
 * @typedef {Object} Piece
 * @property {'buy'|'shop'|'make'} via - How the +0 piece is come by
 * @property {number} cost - What it costs
 * @property {number} [seconds] - Seconds spent making it
 * @property {number} [otherNet] - What making it also yields (essence, rare finds), after tax
 * @property {boolean} [estimated] - The cost rests on an estimate
 * @property {boolean} [partial] - Something it also yields has no price and is left out
 */

/**
 * @typedef {Object} Decompose
 * @property {number} successRate - Chance of success
 * @property {number} onSuccess - Worth of what one success gives, after tax
 * @property {number} bonus - Expected bonus drops of one action, after tax
 * @property {number} catalyst - Expected catalyst cost of one action
 * @property {number} overhead - Coins and drinks of one action
 * @property {number} seconds - Seconds of one action
 * @property {number} xp - Alchemy XP of one action
 * @property {string|null} catalystHrid - The catalyst used
 * @property {boolean} usesTea - Whether the alchemy drinks are used
 */

/** What rating a piece that is not enhanced uses for its run */
const NO_RUN = Object.freeze({ cost: 0, seconds: 0, xp: 0, protectFrom: 0 });

const byGold = (a, b) => b.netPerUnit - a.netPerUnit || a.secondsPerUnit - b.secondsPerUnit;

/**
 * Whether one figure is the better one to show: a gain beats a loss, two gains go by the hour and two losses by the
 * piece, since the smaller loss an hour is only the slower way to lose more.
 * @param {{net: number, hour: number}} a - Net per piece and per hour
 * @param {{net: number, hour: number}} b - The one to beat
 * @returns {boolean}
 */
function beats(a, b) {
    if (a.net > 0 !== b.net > 0) return a.net > 0;
    return a.net > 0 ? a.hour > b.hour : a.net > b.net;
}

/**
 * How many copies of the item one piece takes off the market: itself when bought, and its bought protection copies.
 * @param {Piece} piece - How it is come by
 * @param {Object} run - Its enhancement run
 * @param {string} itemHrid - The item
 * @returns {number}
 */
function copiesBought(piece, run, itemHrid) {
    const protection =
        run.protectFrom > 0 && run.protectionItemHrid === itemHrid
            ? Math.max(0, (Number(run.protections) || 0) - (Number(run.selfCopyCrafts) || 0))
            : 0;
    return (piece.via === 'buy' ? 1 : 0) + protection;
}

/**
 * One level of one item.
 *
 * @param {Object} args - Inputs
 * @param {string} args.itemHrid - The item
 * @param {number} args.level - The level it is enhanced to, 0 for none
 * @param {Piece[]} args.pieces - Ways to come by it; empty when none has a price
 * @param {Array<Object>} args.runs - Enhancement runs to the level; empty when none can be priced (ignored at 0)
 * @param {Decompose[]} args.decomposes - Catalyst and drink choices; empty when it cannot be rated
 * @param {string[]} [args.unpricedOutputs] - Outputs a success always gives that have no price
 * @returns {{level: number, status: 'ok'|'unpriced', reasons: string[], unpricedOutputs: string[],
 *   variants: Array<Object>, best: Object|null}} `best` is the best before the market volume is counted
 */
export function rateDecomposeLevel({ itemHrid, level, pieces, runs, decomposes, unpricedOutputs = [] }) {
    const usable = level > 0 ? runs : [NO_RUN];
    const reasons = [];
    if (!pieces.length) reasons.push('piece');
    if (!usable.length) reasons.push('enhance');
    if (unpricedOutputs.length) reasons.push('output');
    if (!decomposes.length) reasons.push('decompose');
    const result = { level, status: 'unpriced', reasons, unpricedOutputs, variants: [], best: null };
    if (reasons.length) return result;

    const all = [];
    for (const piece of pieces) {
        for (const run of usable) {
            for (const decompose of decomposes) {
                const cost = piece.cost + run.cost;
                const secondsPerUnit =
                    (piece.seconds || 0) + run.seconds + (Number(run.extraCraftSeconds) || 0) + decompose.seconds;
                const worth = decompose.onSuccess * decompose.successRate + decompose.bonus;
                const netPerUnit =
                    worth -
                    decompose.catalyst -
                    decompose.overhead -
                    cost +
                    (piece.otherNet || 0) +
                    (Number(run.extraCraftNet) || 0);
                if (!Number.isFinite(netPerUnit) || !(secondsPerUnit > 0)) continue;
                const unitsPerHour = 3600 / secondsPerUnit;
                all.push({
                    piece,
                    run,
                    decompose,
                    cost,
                    worth,
                    netPerUnit,
                    secondsPerUnit,
                    unitsPerHour,
                    netPerHour: netPerUnit * unitsPerHour,
                    enhanceXpPerHour: run.xp * unitsPerHour,
                    alchemyXpPerHour: decompose.xp * unitsPerHour,
                    copies: copiesBought(piece, run, itemHrid),
                });
            }
        }
    }
    if (!all.length) return { ...result, reasons: ['decompose'] };

    const variants = [];
    for (const variant of all.sort(byGold)) {
        // Sorted by gold: one already kept that is no slower and buys no more copies is better in every way
        const beaten = variants.some(
            (kept) => kept.secondsPerUnit <= variant.secondsPerUnit && kept.copies <= variant.copies
        );
        if (!beaten) variants.push(variant);
    }
    const best = variants.reduce((top, next) =>
        beats({ net: next.netPerUnit, hour: next.netPerHour }, { net: top.netPerUnit, hour: top.netPerHour })
            ? next
            : top
    );
    return { ...result, status: 'ok', reasons: [], variants, best };
}

/**
 * A variant's hourly figures at the pace the market lets it run: no more copies than the player's share of what trades.
 *
 * All four move together, a loss included, because they describe the same hour. A variant that buys no copy, and a
 * volume that is not known, are not held back; a measured 0 holds it at 0.
 *
 * @param {Object} variant - From {@link rateDecomposeLevel}
 * @param {{known?: boolean, unitsPerDay?: number}|undefined} volume - What trades of the item at +0
 * @returns {{variant: Object, capped: boolean, unitsPerHour: number, netPerHour: number, enhanceXpPerHour: number,
 *   alchemyXpPerHour: number}}
 */
export function paceVariant(variant, volume) {
    const limit = variant.copies > 0 && volume?.known ? absorbablePerHour(volume) / variant.copies : Infinity;
    const unitsPerHour = Math.min(variant.unitsPerHour, limit);
    const pace = unitsPerHour / variant.unitsPerHour;
    return {
        variant,
        capped: pace < 1,
        unitsPerHour,
        // A loss at a standstill is 0, not -0
        netPerHour: variant.netPerHour * pace || 0,
        enhanceXpPerHour: variant.enhanceXpPerHour * pace,
        alchemyXpPerHour: variant.alchemyXpPerHour * pace,
    };
}

/**
 * The best way to do one level once each is held to the market.
 * @param {Object} entry - From {@link rateDecomposeLevel}
 * @param {Object|undefined} volume - What trades of the item at +0
 * @returns {Object|null} From {@link paceVariant}; null when the level has no figure
 */
export function bestPaced(entry, volume) {
    let best = null;
    for (const variant of entry?.variants ?? []) {
        const paced = paceVariant(variant, volume);
        if (!best || beats(asFigure(paced), asFigure(best))) best = paced;
    }
    return best;
}

const asFigure = (paced) => ({ net: paced.variant.netPerUnit, hour: paced.netPerHour });

/**
 * The best ticked level once each is held to the market.
 * @param {Object} row - A ranking row
 * @param {number[]} levels - The ticked levels
 * @param {Object|undefined} volume - What trades of the item at +0
 * @returns {{level: number, paced: Object}|null}
 */
export function bestTickedLevel(row, levels, volume) {
    let best = null;
    for (const level of levels) {
        const paced = bestPaced(entryAt(row, level), volume);
        if (paced && (!best || beats(asFigure(paced), asFigure(best.paced)))) best = { level, paced };
    }
    return best;
}

/**
 * @param {Object} row - A ranking row
 * @param {number} level - A level
 * @returns {Object|null} The row's entry for it
 */
export const entryAt = (row, level) => row.entries.find((entry) => entry.level === level) ?? null;

/**
 * The chance that one piece loses money, over the spread of the enhancement run and of the Decompose succeeding.
 * Bonus drops are counted at their average.
 * @param {Object} variant - From {@link rateDecomposeLevel}
 * @returns {{chance: number, approximate: boolean}|null} Null when the run's spread is not known
 */
export function lossChance({ piece, run, decompose }) {
    if (run.cost > 0 && !Number.isFinite(run.costStdDev)) return null;
    const spread = {
        expected: run.cost,
        variance: (Number(run.costStdDev) || 0) ** 2,
        minimum: Number(run.costMinimum) || 0,
    };
    const fixed =
        piece.cost - (piece.otherNet || 0) - (Number(run.extraCraftNet) || 0) + decompose.overhead - decompose.bonus;
    const { successRate } = decompose;
    // A catalyst is only used up by a success
    const kept = decompose.onSuccess - (successRate > 0 ? decompose.catalyst / successRate : 0);
    const loses = (value) => costExceedanceProbability(spread, value - fixed);
    return {
        chance: successRate * loses(kept) + (1 - successRate) * loses(0),
        approximate: Boolean(run.spreadApprox),
    };
}

/** What the table can be sorted by, read off a row's best ticked level before the market volume is counted */
export const DECOMPOSE_SORTS = Object.freeze({
    net: (best) => best.netPerHour,
    unit: (best) => best.netPerUnit,
    cost: (best) => best.cost,
    enhanceXp: (best) => best.enhanceXpPerHour,
    alchemyXp: (best) => best.alchemyXpPerHour,
});

/**
 * Filter and order the rows. The order uses the figures before the market volume, so rows stay put as volumes arrive;
 * a row with no full figure at any ticked level is last whichever way it is sorted.
 * @param {Array<Object>} rows - Ranking rows
 * @param {Object} options - What the window shows
 * @param {number[]} options.levels - The ticked levels
 * @param {string} options.sort - A key of {@link DECOMPOSE_SORTS}
 * @param {boolean} options.descending - Highest first
 * @param {boolean} [options.profitableOnly] - Only rows that gain
 * @param {string|null} [options.skillHrid] - Only items made in this skill
 * @param {string} [options.query] - Only names with this in them
 * @returns {Array<Object>}
 */
export function arrangeDecomposeRows(
    rows,
    { levels, sort, descending, profitableOnly = false, skillHrid = null, query = '' }
) {
    const wanted = query.trim().toLowerCase();
    const read = DECOMPOSE_SORTS[sort] ?? DECOMPOSE_SORTS.net;
    return rows
        .filter(
            (row) =>
                (!skillHrid || row.skillHrid === skillHrid) && (!wanted || row.itemName.toLowerCase().includes(wanted))
        )
        .map((row) => ({ row, best: bestTickedLevel(row, levels, undefined)?.paced.variant ?? null }))
        .filter(({ best }) => !profitableOnly || best?.netPerUnit > 0)
        .sort((a, b) => {
            if (!a.best || !b.best) return (a.best ? 0 : 1) - (b.best ? 0 : 1) || compareNames(a.row, b.row);
            const difference = read(a.best) - read(b.best);
            return (descending ? -difference : difference) || compareNames(a.row, b.row);
        })
        .map(({ row }) => row);
}

const compareNames = (a, b) => a.itemName.localeCompare(b.itemName);
