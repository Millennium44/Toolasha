/**
 * The arithmetic of "enhance it, then decompose it": what one piece costs, what it is worth taken apart, and what an
 * hour of doing that brings. Every price comes in as an argument; `enhance-decompose.js` supplies them.
 *
 * One piece is one cycle: it is bought or made, enhanced to +N, then put through one Decompose. The cycle's seconds
 * are all of those steps', so a figure an hour is never one skill's hour alone.
 *
 * A piece can be come by in several ways, enhanced on several protection plans and decomposed with several
 * catalyst and drink choices. Which one is best depends on the other two, so every combination is rated and the ones
 * another beats on gold, time, XP and copies bought are dropped. What is left are the level's `variants`.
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

/** How much dearer than the cheapest XP a losing choice may be and still win by being quicker */
const NEAR_CHEAPEST = 1.05;

/**
 * Gold lost for each XP of both skills. The pace cancels out, so it is the same before and after the market volume.
 * @param {Object} variant - From {@link rateDecomposeLevel}
 * @returns {number} 0 or less when it does not lose; Infinity when it loses and teaches nothing
 */
export function costPerXp({ netPerUnit, xpPerUnit }) {
    if (netPerUnit >= 0) return netPerUnit === 0 ? 0 : -netPerUnit / (xpPerUnit || 1);
    return xpPerUnit > 0 ? -netPerUnit / xpPerUnit : Infinity;
}

/**
 * The choice to show, between ways to do one level and between levels alike.
 *
 * A gain beats every loss, by net an hour. When all lose, the XP is what is being bought: the ones within 5% of the
 * cheapest XP are kept and the one with the most XP an hour wins. It is worked out over the whole set and not pair by
 * pair, since "within 5%" of a neighbor would let the order decide.
 *
 * @param {Array<Object>} choices - From {@link paceVariant}
 * @returns {Object|null}
 */
function pickBest(choices) {
    const top = (list, better) => list.reduce((best, next) => (best && !better(next, best) ? best : next), null);
    const gains = choices.filter((choice) => choice.variant.netPerUnit > 0);
    if (gains.length) return top(gains, (a, b) => a.netPerHour > b.netPerHour);
    const xp = (choice) => choice.enhanceXpPerHour + choice.alchemyXpPerHour;
    const cost = (choice) => costPerXp(choice.variant);
    // One the market brings to a standstill teaches nothing, however cheap its XP would be
    const moving = choices.filter((choice) => xp(choice) > 0);
    const losses = moving.length ? moving : choices;
    const near = Math.min(...losses.map(cost)) * NEAR_CHEAPEST;
    return top(
        losses.filter((choice) => cost(choice) <= near),
        (a, b) => xp(a) > xp(b) || (xp(a) === xp(b) && cost(a) < cost(b))
    );
}

/**
 * The same run with its protection copies bought at the coin shop, which never runs out of them.
 * @param {Object} run - An enhancement run
 * @param {string} itemHrid - The item
 * @param {number|null} shopPrice - What the shop asks for one; null when it does not sell it
 * @returns {Array<Object>} The runs to rate: the shop's, and the market's too when a copy is cheaper there
 */
export function withShopCopies(run, itemHrid, shopPrice) {
    const copies = protectionCopiesBought(run, itemHrid);
    if (shopPrice === null || !(copies > 0) || !Number.isFinite(run.protectionPrice)) return [run];
    const cost = run.cost + copies * (shopPrice - run.protectionPrice);
    const scale = run.cost > 0 ? cost / run.cost : 1;
    const shop = {
        ...run,
        cost,
        shopCopies: true,
        ...(Number.isFinite(run.costStdDev)
            ? { costStdDev: run.costStdDev * scale, costMinimum: run.costMinimum * scale }
            : {}),
    };
    return run.protectionPrice < shopPrice ? [run, shop] : [shop];
}

/** @returns {number} Copies of the item a run spends as protection that are bought, not made */
function protectionCopiesBought(run, itemHrid) {
    if (!(run.protectFrom > 0) || run.protectionItemHrid !== itemHrid) return 0;
    return Math.max(0, (Number(run.protections) || 0) - (Number(run.selfCopyCrafts) || 0));
}

/**
 * How many copies of the item one piece takes off the market: itself when bought, and its bought protection
 * copies. What the coin shop sells is not taken off the market.
 * @param {Piece} piece - How it is come by
 * @param {Object} run - Its enhancement run
 * @param {string} itemHrid - The item
 * @returns {number}
 */
function copiesBought(piece, run, itemHrid) {
    return (piece.via === 'buy' ? 1 : 0) + (run.shopCopies ? 0 : protectionCopiesBought(run, itemHrid));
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
                    xpPerUnit: run.xp + decompose.xp,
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
        // Sorted by gold: one already kept that is no slower, teaches no less and buys no more copies is better in every way
        const beaten = variants.some(
            (kept) =>
                kept.secondsPerUnit <= variant.secondsPerUnit &&
                kept.copies <= variant.copies &&
                kept.xpPerUnit >= variant.xpPerUnit
        );
        if (!beaten) variants.push(variant);
    }
    const best = pickBest(variants.map((variant) => paceVariant(variant, undefined))).variant;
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
    // Already picked when it was rated; the order of the table asks this of every row on every redraw
    if (!volume && entry?.best) return paceVariant(entry.best, volume);
    return pickBest((entry?.variants ?? []).map((variant) => paceVariant(variant, volume)));
}

/**
 * The best ticked level once each is held to the market.
 * @param {Object} row - A ranking row
 * @param {number[]} levels - The ticked levels
 * @param {Object|undefined} volume - What trades of the item at +0
 * @returns {{level: number, paced: Object}|null}
 */
export function bestTickedLevel(row, levels, volume) {
    const byLevel = levels
        .map((level) => ({ level, paced: bestPaced(entryAt(row, level), volume) }))
        .filter(({ paced }) => paced);
    const paced = pickBest(byLevel.map((choice) => choice.paced));
    return byLevel.find((choice) => choice.paced === paced) ?? null;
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
    // Gains are free XP: ahead of every loss, the best hour first
    xpCost: (best) => (best.netPerUnit >= 0 ? -best.netPerHour : costPerXp(best)),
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
            const [left, right] = [read(a.best), read(b.best)];
            if (left === right) return compareNames(a.row, b.row);
            return left < right === descending ? 1 : -1;
        })
        .map(({ row }) => row);
}

const compareNames = (a, b) => a.itemName.localeCompare(b.itemName);
